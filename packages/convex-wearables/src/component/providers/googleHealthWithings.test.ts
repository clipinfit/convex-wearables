import { afterEach, describe, expect, it, vi } from "vitest";
import {
  googleHealthProvider,
  normalizeGoogleHealthSeriesPoint,
  normalizeGoogleHealthSleep,
  normalizeGoogleHealthWorkout,
} from "./googleHealth";
import { buildAuthorizationUrl, exchangeCodeForTokens, isProviderApiError } from "./oauth";
import { getProvider } from "./registry";
import {
  normalizeWithingsMeasureGroup,
  normalizeWithingsSleep,
  normalizeWithingsWorkout,
  parseWithingsTokenEnvelope,
  withingsProvider,
} from "./withings";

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

describe("googleHealthProvider", () => {
  it("is registered separately from Health Connect and builds offline consent auth URL", () => {
    expect(getProvider("google_health")).toBe(googleHealthProvider);
    const config = googleHealthProvider.oauthConfig({ clientId: "g-cid", clientSecret: "g-sec" });
    const url = new URL(
      buildAuthorizationUrl({
        config,
        redirectUri: "https://app.example.com/oauth/google-health/callback",
        state: "state-1",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
  });

  it("normalizes workouts, sleep with stages, and series points with source provenance", () => {
    const workout = normalizeGoogleHealthWorkout({
      id: "ex-1",
      interval: {
        startTime: "2026-03-16T07:00:00Z",
        endTime: "2026-03-16T07:45:00Z",
      },
      dataSource: {
        application: { name: "Fitbit", packageName: "com.fitbit.FitbitMobile" },
        device: { model: "Pixel Watch 3", type: "WATCH" },
      },
      exercise: {
        exerciseType: "RUNNING",
        metricsSummary: {
          distanceMeters: 8200,
          activeCalories: 520,
          averageHeartRate: 152,
          maxHeartRate: 178,
        },
      },
    });
    expect(workout).toMatchObject({
      category: "workout",
      type: "running",
      source: "google_health",
      originalSourceName: "Fitbit",
      deviceModel: "Pixel Watch 3",
      deviceType: "watch",
      distance: 8200,
      energyBurned: 520,
    });

    const sleep = normalizeGoogleHealthSleep({
      id: "sl-1",
      interval: {
        startTime: "2026-03-15T23:00:00Z",
        endTime: "2026-03-16T07:00:00Z",
      },
      sleep: {
        state: "processed",
        metadata: { nap: false },
        summary: {
          minutesAsleep: 440,
          minutesAwake: 40,
          minutesInBed: 480,
          deepMinutes: 90,
          lightMinutes: 250,
          remMinutes: 100,
        },
        stages: [
          {
            stage: "DEEP",
            interval: {
              startTime: "2026-03-15T23:30:00Z",
              endTime: "2026-03-16T01:00:00Z",
            },
          },
        ],
      },
    });
    expect(sleep).toMatchObject({
      category: "sleep",
      type: "sleep_session",
      sleepTotalDurationMinutes: 440,
      sleepDeepMinutes: 90,
      isNap: false,
    });
    expect(sleep?.sleepStages).toHaveLength(1);

    const hrv = normalizeGoogleHealthSeriesPoint("heart-rate-variability", {
      id: "hrv-1",
      instantTime: "2026-03-16T06:00:00Z",
      heartRateVariability: { rootMeanSquareOfSuccessiveDifferencesMilliseconds: 61.5 },
    });
    expect(hrv).toMatchObject({
      seriesType: "heart_rate_variability_rmssd",
      value: 61.5,
    });

    const activeCal = normalizeGoogleHealthSeriesPoint("active-calories-burned", {
      id: "cal-1",
      instantTime: "2026-03-16T08:00:00Z",
      activeCaloriesBurned: { kcal: 320 },
    });
    expect(activeCal).toMatchObject({ seriesType: "active_energy", value: 320 });
  });

  it("deduplicates duplicate sleep sessions from Google Health API", async () => {
    const dupSleep = {
      id: "sl-dup",
      interval: {
        startTime: "2026-03-15T23:00:00Z",
        endTime: "2026-03-16T07:00:00Z",
      },
      sleep: { summary: { minutesAsleep: 450, minutesInBed: 480 } },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ dataPoints: [] }))
      .mockResolvedValueOnce(jsonResponse({ dataPoints: [dupSleep, dupSleep] }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const events = await googleHealthProvider.fetchEvents!(
      "gh-tok",
      Date.parse("2026-03-15T00:00:00Z"),
      Date.parse("2026-03-17T00:00:00Z"),
    );
    expect(events).toHaveLength(1);
  });
});

describe("withingsProvider", () => {
  it("unwraps Withings RPC token envelope and sends action=requesttoken", async () => {
    expect(getProvider("withings")).toBe(withingsProvider);
    const config = withingsProvider.oauthConfig({ clientId: "w-id", clientSecret: "w-sec" });

    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        status: 0,
        body: {
          userid: 123456,
          access_token: "withings-access",
          refresh_token: "withings-refresh",
          expires_in: 10800,
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const token = await exchangeCodeForTokens(
      config,
      "auth-code",
      "https://app.example.com/oauth/withings/callback",
    );
    expect(token.access_token).toBe("withings-access");
    expect(token.refresh_token).toBe("withings-refresh");
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain("action=requesttoken");

    const user = await withingsProvider.getUserInfo(token.access_token, token);
    expect(user).toEqual({ providerUserId: "123456", username: null });

    try {
      parseWithingsTokenEnvelope({ status: 401, error: "invalid_token" }, "token_refresh");
      expect.unreachable();
    } catch (error) {
      expect(isProviderApiError(error)).toBe(true);
      if (isProviderApiError(error)) {
        expect(error.status).toBe(401);
        expect(error.retryable).toBe(false);
      }
    }
  });

  it("normalizes Withings body measurements, sleep stage timelines, and workouts", () => {
    const measures = normalizeWithingsMeasureGroup({
      grpid: 901,
      date: 1_773_648_000,
      category: 1,
      measures: [
        { type: 1, value: 74250, unit: -3 }, // 74.25 kg
        { type: 6, value: 185, unit: -1 }, // 18.5 %
        { type: 88, value: 3200, unit: -3 }, // 3.2 kg bone mass
        { type: 10, value: 122, unit: 0 }, // systolic 122
        { type: 9, value: 78, unit: 0 }, // diastolic 78
        { type: 91, value: 64, unit: -1 }, // 6.4 m/s PWV
      ],
    });
    expect(measures).toEqual([
      expect.objectContaining({ seriesType: "weight", value: 74.25 }),
      expect.objectContaining({ seriesType: "body_fat_percentage", value: 18.5 }),
      expect.objectContaining({ seriesType: "bone_mass", value: 3.2 }),
      expect.objectContaining({ seriesType: "blood_pressure_systolic", value: 122 }),
      expect.objectContaining({ seriesType: "blood_pressure_diastolic", value: 78 }),
      expect.objectContaining({ seriesType: "withings_pulse_wave_velocity", value: 6.4 }),
    ]);

    const workout = normalizeWithingsWorkout({
      id: 42,
      category: 2,
      startdate: 1_773_648_000,
      enddate: 1_773_651_600,
      data: { calories: 480, distance: 9200, hr_average: 151 },
    });
    expect(workout).toMatchObject({
      category: "workout",
      type: "running",
      externalId: "withings-workout-42",
      energyBurned: 480,
      distance: 9200,
    });

    const sleep = normalizeWithingsSleep(
      {
        id: 77,
        date: "2026-03-16",
        startdate: 1_773_615_600,
        enddate: 1_773_644_400,
        data: {
          total_sleep_time: 26400,
          total_timeinbed: 28800,
          deepsleepduration: 6000,
          lightsleepduration: 15000,
          remsleepduration: 5400,
          wakeupduration: 2400,
          sleep_efficiency: 0.92,
        },
      },
      [
        { startdate: 1_773_615_600, enddate: 1_773_619_200, state: 1 },
        { startdate: 1_773_619_200, enddate: 1_773_622_800, state: 2 },
      ],
    );
    expect(sleep).toMatchObject({
      category: "sleep",
      sleepTotalDurationMinutes: 440,
      sleepEfficiencyScore: 92,
      deviceType: "sleep_monitor",
    });
    expect(sleep.sleepStages?.map((s) => s.stage)).toEqual(["light", "deep"]);
  });

  it("maps Withings measure types by the official type codes", () => {
    const measures = normalizeWithingsMeasureGroup({
      grpid: 902,
      date: 1_773_648_000,
      category: 1,
      measures: [
        { type: 155, value: 41, unit: 0 }, // vascular (cardiovascular) age
        { type: 227, value: 38, unit: 0 }, // metabolic age
        { type: 12, value: 215, unit: -1 }, // generic temperature, can be environmental
        { type: 71, value: 368, unit: -1 }, // body temperature
      ],
    });
    expect(measures.map((m) => [m.seriesType, m.value])).toEqual([
      ["cardiovascular_age", 41],
      ["withings_metabolic_age", 38],
      ["body_temperature", 36.8],
    ]);
  });

  it("maps Withings workout categories by the official category codes", () => {
    const workout = (category: number) =>
      normalizeWithingsWorkout({
        id: category,
        category,
        startdate: 1_773_648_000,
        enddate: 1_773_651_600,
      });
    expect(workout(15)?.type).toBe("badminton");
    expect(workout(16)?.type).toBe("strength_training");
    expect(workout(19)?.type).toBe("pilates");
    expect(workout(28)?.type).toBe("yoga");
    expect(workout(33)?.type).toBe("martial_arts");
    expect(workout(187)?.type).toBe("rowing");
    expect(workout(307)?.type).toBe("treadmill");
    expect(workout(498)?.type).toBe("trail_running");
    expect(workout(9999)?.type).toBe("other");
    expect(workout(128)).toBeNull();
  });

  it("keeps unstaged Withings sleep and does not use sleep_score as efficiency", () => {
    const sleep = normalizeWithingsSleep(
      {
        id: 78,
        startdate: 1_773_615_600,
        enddate: 1_773_626_400,
        data: { sleep_score: 81 },
      },
      [
        { startdate: 1_773_615_600, enddate: 1_773_619_200, state: 4 },
        { startdate: 1_773_619_200, enddate: 1_773_622_800, state: 5 },
        { startdate: 1_773_622_800, enddate: 1_773_626_400, state: 15 },
      ],
    );
    expect(sleep.sleepEfficiencyScore).toBeUndefined();
    expect(sleep.sleepStages?.map((s) => s.stage)).toEqual(["asleep", "asleep", "awake"]);
  });

  it("drops Withings no-activity workouts during pull sync", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (body.includes("action=getworkouts")) {
        return jsonResponse({
          status: 0,
          body: {
            series: [
              { id: 1, category: 128, startdate: 1_773_648_000, enddate: 1_773_651_600 },
              { id: 2, category: 28, startdate: 1_773_648_000, enddate: 1_773_651_600 },
            ],
          },
        });
      }
      return jsonResponse({ status: 0, body: { series: [] } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const events = await withingsProvider.fetchEvents?.(
      "token",
      1_773_600_000_000,
      1_773_700_000_000,
    );
    expect(events?.map((e) => [e.externalId, e.type])).toEqual([["withings-workout-2", "yoga"]]);
  });
});
