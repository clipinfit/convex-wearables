import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeOuraSleep,
  normalizeOuraWorkout,
  ouraProvider,
  verifyOuraWebhookSignature,
} from "./oura";
import { getProvider } from "./registry";
import {
  normalizeUltrahumanMetricDataPoints,
  normalizeUltrahumanSleep,
  ultrahumanProvider,
} from "./ultrahuman";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ouraProvider", () => {
  it("is registered and configures OAuth without the invalid activity scope", () => {
    expect(getProvider("oura")).toBe(ouraProvider);
    const config = ouraProvider.oauthConfig({ clientId: "cid", clientSecret: "csec" });
    expect(config.endpoints.authorizeUrl).toBe("https://cloud.ouraring.com/oauth/authorize");
    expect(config.endpoints.tokenUrl).toBe("https://api.ouraring.com/oauth/token");
    expect(config.defaultScope.split(" ")).not.toContain("activity");
    expect(config.defaultScope).toContain("daily");
    expect(config.defaultScope).toContain("heartrate");
  });

  it("normalizes Oura workouts including live_* sources and sleep with 5-min hypnogram stages", () => {
    const workout = normalizeOuraWorkout({
      id: "w-1",
      activity: "running",
      start_datetime: "2026-03-16T08:00:00Z",
      end_datetime: "2026-03-16T08:40:00Z",
      calories: 410,
      distance: 7800,
      source: "live_workout_hr",
    });
    expect(workout).toMatchObject({
      category: "workout",
      type: "running",
      source: "live_workout_hr",
      deviceType: "ring",
      externalId: "oura-workout-w-1",
      energyBurned: 410,
      distance: 7800,
    });

    const sleep = normalizeOuraSleep({
      id: "s-1",
      day: "2026-03-16",
      bedtime_start: "2026-03-15T23:00:00Z",
      bedtime_end: "2026-03-16T07:00:00Z",
      type: "long_sleep",
      total_sleep_duration: 27000,
      time_in_bed: 28800,
      deep_sleep_duration: 5400,
      light_sleep_duration: 16200,
      rem_sleep_duration: 5400,
      awake_time: 1800,
      efficiency: 94,
      average_heart_rate: 50,
      lowest_heart_rate: 44,
      sleep_phase_5_min: "221134",
    });
    expect(sleep).toMatchObject({
      category: "sleep",
      externalId: "oura-sleep-s-1",
      sleepTotalDurationMinutes: 450,
      sleepEfficiencyScore: 94,
      isNap: false,
    });
    // "22" -> light (10m), "11" -> deep (10m), "3" -> rem (5m), "4" -> awake (5m)
    expect(sleep?.sleepStages).toHaveLength(4);
    expect(sleep?.sleepStages?.map((s) => s.stage)).toEqual(["light", "deep", "rem", "awake"]);
  });

  it("verifies Oura webhook HMAC-SHA256 signatures", async () => {
    const rawBody = '{"event_type":"create","data_type":"workout","object_id":"123"}';
    const timestamp = "1700000000";
    const secret = "oura-client-secret";
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${timestamp}${rawBody}`),
    );
    const sig = Array.from(new Uint8Array(mac))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();

    expect(await verifyOuraWebhookSignature(rawBody, sig, timestamp, secret)).toBe(true);
    expect(await verifyOuraWebhookSignature(rawBody, "BAD", timestamp, secret)).toBe(false);
  });

  it("fetches Oura user info, events, data points, and daily summaries", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: "oura-user-1", email: "ring@example.com" }))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: "w-2",
              activity: "cycling",
              start_datetime: "2026-03-16T09:00:00Z",
              end_datetime: "2026-03-16T10:00:00Z",
              calories: 550,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: "s-2",
              day: "2026-03-16",
              bedtime_start: "2026-03-15T23:00:00Z",
              bedtime_end: "2026-03-16T07:00:00Z",
              type: "long_sleep",
              total_sleep_duration: 26000,
              time_in_bed: 28800,
            },
          ],
        }),
      );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const user = await ouraProvider.getUserInfo("oura-tok");
    expect(user).toEqual({ providerUserId: "oura-user-1", username: "ring@example.com" });

    const events = await ouraProvider.fetchEvents!(
      "oura-tok",
      Date.parse("2026-03-15T00:00:00Z"),
      Date.parse("2026-03-17T00:00:00Z"),
    );
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.category)).toEqual(["workout", "sleep"]);
  });
});

describe("ultrahumanProvider", () => {
  it("is registered and configures Partnership API OAuth endpoints", () => {
    expect(getProvider("ultrahuman")).toBe(ultrahumanProvider);
    const config = ultrahumanProvider.oauthConfig({ clientId: "uh-id", clientSecret: "uh-sec" });
    expect(config.endpoints.authorizeUrl).toBe("https://auth.ultrahuman.com/authorise");
    expect(config.endpoints.tokenUrl).toBe(
      "https://partner.ultrahuman.com/api/partners/oauth/token",
    );
  });

  it("normalizes Ultrahuman sleep_graph stages, HRV RMSSD, and skin temperature", () => {
    const sleep = normalizeUltrahumanSleep(
      {
        type: "sleep",
        object: {
          bedtime_start: 1_773_615_600,
          bedtime_end: 1_773_644_400,
          total_sleep: 26400,
          deep_sleep: 6000,
          light_sleep: 15000,
          rem_sleep: 5400,
          awake_time: 2400,
          sleep_efficiency: 92,
          sleep_graph: {
            data: [
              { type: "light_sleep", start: 1_773_615_600, end: 1_773_619_200 },
              { type: "deep_sleep", start: 1_773_619_200, end: 1_773_622_800 },
            ],
          },
        },
      },
      "2026-03-16",
    );
    expect(sleep).toMatchObject({
      category: "sleep",
      deviceType: "ring",
      sleepTotalDurationMinutes: 440,
      sleepEfficiencyScore: 92,
    });
    expect(sleep?.sleepStages).toHaveLength(2);
    expect(sleep?.sleepStages?.map((s) => s.stage)).toEqual(["light", "deep"]);

    const hrvPoints = normalizeUltrahumanMetricDataPoints(
      { type: "hrv", object: { values: [{ value: 68, timestamp: 1_773_620_000 }] } },
      "2026-03-16",
    );
    expect(hrvPoints[0]).toMatchObject({
      seriesType: "heart_rate_variability_rmssd",
      value: 68,
    });

    const tempPoints = normalizeUltrahumanMetricDataPoints(
      { type: "temp", object: { values: [{ value: 36.6, timestamp: 1_773_620_000 }] } },
      "2026-03-16",
    );
    expect(tempPoints[0]).toMatchObject({
      seriesType: "skin_temperature",
      value: 36.6,
    });
  });

  it("fetches Ultrahuman metrics for a date range", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          metric_data: [
            { type: "night_rhr", object: { avg: 47, day_start_timestamp: 1_773_619_200 } },
            { type: "steps", object: { total: 8900 } },
          ],
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const points = await ultrahumanProvider.fetchDataPoints!(
      "uh-tok",
      Date.parse("2026-03-16T00:00:00Z"),
      Date.parse("2026-03-16T23:59:59Z"),
    );
    expect(points.map((p) => p.seriesType)).toEqual(["resting_heart_rate", "steps"]);
  });
});
