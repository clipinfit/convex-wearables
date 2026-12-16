import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWhoopRecoveryById, normalizeWhoopRecovery, whoopProvider } from "./whoop";

afterEach(() => vi.unstubAllGlobals());

describe("WHOOP API contract", () => {
  it("uses developer API paths for profile, workouts, sleep, recovery, and body", async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        paths.push(path);
        expect(new URL(url).origin).toBe("https://api.prod.whoop.com");
        if (path === "/developer/v2/user/profile/basic") return Response.json({ user_id: 42 });
        if (path === "/developer/v2/user/measurement/body")
          return Response.json({ weight_kilogram: 70 });
        return Response.json({ records: [] });
      }),
    );
    expect(await whoopProvider.getUserInfo("token")).toMatchObject({ providerUserId: "42" });
    await whoopProvider.fetchEvents?.("token", 0, 1000);
    await whoopProvider.fetchDataPoints?.("token", 0, 1000);
    expect(paths).toEqual([
      "/developer/v2/user/profile/basic",
      "/developer/v2/activity/workout",
      "/developer/v2/activity/sleep",
      "/developer/v2/recovery",
      "/developer/v2/user/measurement/body",
      "/developer/v2/cycle",
    ]);
  });

  it("resolves the notification sleep ID to a cycle before fetching recovery", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "https://api.prod.whoop.com/developer/v2/activity/sleep/sleep-uuid")
        return Response.json({ cycle_id: 123 });
      expect(url).toBe("https://api.prod.whoop.com/developer/v2/cycle/123/recovery");
      return Response.json({
        sleep_id: "sleep-uuid",
        created_at: "2026-10-20T08:00:00Z",
        score_state: "SCORED",
        score: { recovery_score: 80 },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchWhoopRecoveryById("token", "sleep-uuid")).toEqual([
      {
        seriesType: "recovery_score",
        recordedAt: Date.parse("2026-10-20T08:00:00Z"),
        value: 80,
        externalId: "whoop-recovery-sleep-uuid-recovery_score",
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      normalizeWhoopRecovery({ sleep_id: "sleep-uuid", score: { recovery_score: 80 } })[0]
        ?.externalId,
    ).toBe("whoop-recovery-sleep-uuid-recovery_score");
  });

  it.each([
    {},
    { cycle_id: null },
    { cycle_id: "unexpected" },
    { cycle_id: -1 },
  ])("rejects a missing or invalid cycle instead of reporting successful ingestion", async (sleep) => {
    const fetchMock = vi.fn(async () => Response.json(sleep));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchWhoopRecoveryById("token", "sleep-uuid")).rejects.toThrow("cycle_id");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
