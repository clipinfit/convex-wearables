import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { modules } from "./test.setup";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup(expired = true) {
  const t = convexTest(schema, modules);
  const connectionId: Id<"connections"> = await t.mutation(internal.connections.createConnection, {
    userId: "user",
    provider: "garmin",
    providerUserId: "garmin-user",
    accessToken: "old-token",
    refreshToken: "refresh-token",
    tokenExpiresAt: expired ? 1 : Date.now() + 3_600_000,
  });
  await t.mutation(internal.providerSettings.upsertCredentials, {
    provider: "garmin",
    clientId: "client",
    clientSecret: "secret",
  });
  return { t, connectionId };
}

describe("remote deregistration", () => {
  it("refreshes an expired token before remote deletion, then clears local tokens", async () => {
    const { t, connectionId } = await setup();
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push(init.method ?? "GET");
        if (init.method === "POST")
          return Response.json({
            access_token: "fresh-token",
            refresh_token: "rotated",
            expires_in: 3600,
          });
        expect(url).toBe("https://apis.garmin.com/partner-gateway/rest/user/registration");
        expect(init.headers).toMatchObject({ Authorization: "Bearer fresh-token" });
        return new Response(null, { status: 204 });
      }),
    );
    expect(
      await t.action(api.lifecycle.deregisterProvider, { userId: "user", provider: "garmin" }),
    ).toEqual({ connectionFound: true, status: "completed" });
    expect(calls).toEqual(["POST", "DELETE"]);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.status).toBe("inactive");
    expect(connection?.accessToken).toBeUndefined();
    expect(connection?.refreshToken).toBeUndefined();
    expect(connection?.tokenRefreshLease).toBeUndefined();
  });

  it("reports remote failure and preserves the deletion warning contract", async () => {
    const { t, connectionId } = await setup(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("private provider body", { status: 403 })),
    );
    expect(await t.action(internal.lifecycle.deregisterConnection, { connectionId })).toEqual({
      status: "failed",
      errorCode: "provider_http_403",
    });
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.status).toBe("active");
  });

  it("does not report success when refresh fails and does not send the expired token", async () => {
    const { t, connectionId } = await setup();
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      t.action(internal.lifecycle.deregisterConnection, { connectionId }),
    ).rejects.toThrow("Token refresh failed (503)");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.status).toBe("active");
  });

  it("does not disconnect a new grant created while the old grant is being deregistered", async () => {
    const { t, connectionId } = await setup(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await t.mutation(internal.connections.createConnection, {
          userId: "user",
          provider: "garmin",
          accessToken: "reconnected",
          tokenExpiresAt: Date.now() + 3_600_000,
        });
        return new Response(null, { status: 204 });
      }),
    );
    expect(
      (await t.action(api.lifecycle.deregisterProvider, { userId: "user", provider: "garmin" }))
        .status,
    ).toBe("completed");
    expect(await t.run((ctx) => ctx.db.get(connectionId))).toMatchObject({
      status: "active",
      accessToken: "reconnected",
    });
  });
});

describe("Garmin deregistration notifications", () => {
  it("ignores a stale ping when the current grant still identifies the same account", async () => {
    const { t, connectionId } = await setup(false);
    const fetchMock = vi.fn(async () => Response.json({ userId: "garmin-user" }));
    vi.stubGlobal("fetch", fetchMock);
    await t.action(api.garminWebhooks.processPushPayload, {
      garminClientId: "client",
      payload: { deregistrations: [{ userId: "garmin-user" }] },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://apis.garmin.com/wellness-api/rest/user/id",
      expect.anything(),
    );
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.status).toBe("active");
  });

  it("refreshes the current grant before accepting a delayed notification as stale", async () => {
    const { t, connectionId } = await setup();
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === "POST")
        return Response.json({ access_token: "fresh-token", expires_in: 3600 });
      expect(init.headers).toMatchObject({ Authorization: "Bearer fresh-token" });
      return Response.json({ userId: "garmin-user" });
    });
    vi.stubGlobal("fetch", fetchMock);
    await t.action(internal.garminWebhooks.processDeregistration, { connectionId });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.status).toBe("active");
  });

  it.each([400, 401])("revokes a rejected current refresh grant after HTTP %s", async (status) => {
    const { t, connectionId } = await setup();
    const fetchMock = vi.fn(async () => new Response("rejected", { status }));
    vi.stubGlobal("fetch", fetchMock);
    await t.action(internal.garminWebhooks.processDeregistration, { connectionId });
    await t.action(internal.garminWebhooks.processDeregistration, { connectionId });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.status).toBe("revoked");
  });

  it("defers verification on a provider outage and bounds retries", async () => {
    vi.useFakeTimers();
    const { t, connectionId } = await setup(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unavailable", { status: 503 })),
    );
    await t.action(internal.garminWebhooks.processDeregistration, { connectionId });
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.args[0]).toMatchObject({ connectionId, attempt: 1 });
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.status).toBe("active");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await t.action(internal.garminWebhooks.processDeregistration, { connectionId, attempt: 3 });
    expect(
      await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()),
    ).toHaveLength(1);
    warn.mockRestore();
  });

  it("does not revoke a reconnected grant when the old access-token check returns 401", async () => {
    const { t, connectionId } = await setup(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await t.mutation(internal.connections.createConnection, {
          userId: "user",
          provider: "garmin",
          providerUserId: "garmin-user",
          accessToken: "reconnected",
          tokenExpiresAt: Date.now() + 3_600_000,
        });
        return new Response("old grant revoked", { status: 401 });
      }),
    );
    await t.action(internal.garminWebhooks.processDeregistration, { connectionId });
    expect(await t.run((ctx) => ctx.db.get(connectionId))).toMatchObject({
      status: "active",
      accessToken: "reconnected",
    });
  });
});
