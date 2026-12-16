import { describe, expect, it } from "vitest";
import { computeReconnectBackfillWindow } from "./providerCapabilities.js";
import { inferNapFlags, isSleepSessionFinal } from "./sleepUtils.js";

describe("isSleepSessionFinal", () => {
  const end = Date.parse("2026-03-16T07:00:00Z");

  it("treats SDK providers as final immediately", () => {
    expect(isSleepSessionFinal({ provider: "apple", endDatetime: end, now: end })).toBe(true);
    expect(isSleepSessionFinal({ provider: "google", endDatetime: end, now: end })).toBe(true);
  });

  it("handles Garmin tentative vs final states and 12h fallback", () => {
    expect(
      isSleepSessionFinal({
        provider: "garmin",
        providerState: "AUTO_FINAL",
        endDatetime: end,
        now: end + 60_000,
      }),
    ).toBe(true);
    expect(
      isSleepSessionFinal({
        provider: "garmin",
        providerState: "AUTO_TENTATIVE",
        endDatetime: end,
        now: end + 6 * 3600_000,
      }),
    ).toBe(false);
    expect(
      isSleepSessionFinal({
        provider: "garmin",
        providerState: "AUTO_TENTATIVE",
        endDatetime: end,
        now: end + 12 * 3600_000,
      }),
    ).toBe(true);
  });

  it("handles WHOOP score states and 6h scored settling window", () => {
    expect(
      isSleepSessionFinal({
        provider: "whoop",
        providerState: "PENDING_SCORE",
        endDatetime: end,
        now: end + 10 * 3600_000,
      }),
    ).toBe(false);
    expect(
      isSleepSessionFinal({
        provider: "whoop",
        providerState: "UNSCORABLE",
        endDatetime: end,
        now: end + 1000,
      }),
    ).toBe(true);
    expect(
      isSleepSessionFinal({
        provider: "whoop",
        providerState: "SCORED",
        endDatetime: end,
        now: end + 2 * 3600_000,
      }),
    ).toBe(false);
    expect(
      isSleepSessionFinal({
        provider: "whoop",
        providerState: "SCORED",
        endDatetime: end,
        now: end + 6 * 3600_000,
      }),
    ).toBe(true);
  });
});

describe("inferNapFlags", () => {
  it("flags daytime short sleeps away from the main night sleep as naps", () => {
    const flags = inferNapFlags([
      {
        id: "night-1",
        startDatetime: Date.parse("2026-03-15T23:00:00Z"),
        endDatetime: Date.parse("2026-03-16T07:00:00Z"),
        sleepTotalDurationMinutes: 450,
        utcOffsetMinutes: 0,
      },
      {
        id: "nap-1",
        startDatetime: Date.parse("2026-03-16T14:00:00Z"),
        endDatetime: Date.parse("2026-03-16T14:45:00Z"),
        sleepTotalDurationMinutes: 40,
        utcOffsetMinutes: 0,
      },
      {
        id: "too-short",
        startDatetime: Date.parse("2026-03-16T16:00:00Z"),
        endDatetime: Date.parse("2026-03-16T16:10:00Z"),
        sleepTotalDurationMinutes: 10,
        utcOffsetMinutes: 0,
      },
    ]);

    expect(flags.get("night-1")).toBe(false);
    expect(flags.get("nap-1")).toBe(true);
    expect(flags.get("too-short")).toBe(false);
  });
});

describe("computeReconnectBackfillWindow", () => {
  it("backfills only the gap since lastSyncedAt and caps by maxHistoricalDays", () => {
    const now = Date.parse("2026-03-31T12:00:00Z");
    const recent = computeReconnectBackfillWindow({
      provider: "garmin",
      lastSyncedAt: now - 3 * 24 * 3600_000,
      now,
      overlapMs: 3600_000,
    });
    expect(recent.startDate).toBe(now - 3 * 24 * 3600_000 - 3600_000);
    expect(recent.endDate).toBe(now);

    const capped = computeReconnectBackfillWindow({
      provider: "garmin",
      lastSyncedAt: now - 90 * 24 * 3600_000,
      now,
    });
    expect(capped.startDate).toBe(now - 30 * 24 * 3600_000);
  });
});
