/**
 * Google Health API (v4) cloud provider adapter — OAuth 2.0 + REST pull.
 *
 * Kept distinct from the `"google"` provider identifier, which represents
 * mobile Health Connect SDK push ingestion.
 */

import { makeAuthenticatedRequest, makeDeregistrationRequest } from "./oauth";
import type {
  NormalizedDailySummary,
  NormalizedDataPoint,
  NormalizedEvent,
  OAuthProviderConfig,
  ProviderAdapter,
  ProviderCredentials,
  ProviderUserInfo,
} from "./types";

const GOOGLE_HEALTH_API_BASE = "https://health.googleapis.com";
const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";

const GOOGLE_HEALTH_DEFAULT_SCOPE = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
  "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
  "https://www.googleapis.com/auth/googlehealth.sleep.readonly",
  "https://www.googleapis.com/auth/googlehealth.settings.readonly",
].join(" ");

interface GoogleHealthInterval {
  startTime?: string;
  endTime?: string;
}

interface GoogleHealthDataSource {
  application?: { packageName?: string; name?: string };
  device?: { model?: string; manufacturer?: string; type?: string };
}

export interface GoogleHealthDataPoint {
  name?: string;
  id?: string;
  interval?: GoogleHealthInterval;
  instantTime?: string;
  dataSource?: GoogleHealthDataSource;
  exercise?: {
    exerciseType?: string;
    title?: string;
    activeDuration?: string;
    metricsSummary?: {
      distanceMeters?: number;
      calories?: number;
      activeCalories?: number;
      averageHeartRate?: number;
      maxHeartRate?: number;
      minHeartRate?: number;
      steps?: number;
      elevationGainMeters?: number;
    };
  };
  sleep?: {
    state?: string;
    metadata?: { nap?: boolean };
    summary?: {
      minutesAsleep?: number;
      minutesAwake?: number;
      minutesInBed?: number;
      efficiency?: number;
      deepMinutes?: number;
      lightMinutes?: number;
      remMinutes?: number;
    };
    stages?: Array<{
      stage?: string;
      interval?: GoogleHealthInterval;
    }>;
  };
  steps?: { count?: number };
  heartRate?: { beatsPerMinute?: number };
  restingHeartRate?: { beatsPerMinute?: number };
  heartRateVariability?: {
    rootMeanSquareOfSuccessiveDifferencesMilliseconds?: number;
    rmssd?: number;
  };
  oxygenSaturation?: { percentage?: number };
  respiratoryRate?: { breathsPerMinute?: number };
  activeCaloriesBurned?: { kcal?: number; calories?: number };
  basalCaloriesBurned?: { kcal?: number; calories?: number };
  skinTemperature?: { deltaCelsius?: number; celsius?: number };
  weight?: { grams?: number; kilograms?: number };
  bodyFat?: { percentage?: number };
}

interface GoogleHealthListResponse {
  dataPoints?: GoogleHealthDataPoint[];
  nextPageToken?: string;
}

const GOOGLE_EXERCISE_TYPE_MAP: Record<string, string> = {
  RUNNING: "running",
  RUNNING_TREADMILL: "treadmill",
  TRAIL_RUNNING: "trail_running",
  WALKING: "walking",
  HIKING: "hiking",
  BIKING: "cycling",
  BIKING_STATIONARY: "indoor_cycling",
  MOUNTAIN_BIKING: "mountain_biking",
  SWIMMING_POOL: "pool_swimming",
  SWIMMING_OPEN_WATER: "open_water_swimming",
  SWIMMING: "swimming",
  STRENGTH_TRAINING: "strength_training",
  WEIGHTLIFTING: "strength_training",
  YOGA: "yoga",
  PILATES: "pilates",
  STRETCHING: "stretching",
  ROWING: "rowing",
  ROWING_MACHINE: "rowing_machine",
  ELLIPTICAL: "elliptical",
  STAIR_CLIMBING: "stair_climbing",
  HIGH_INTENSITY_INTERVAL_TRAINING: "cardio_training",
  CALISTHENICS: "strength_training",
  BOXING: "boxing",
  MARTIAL_ARTS: "martial_arts",
  SOCCER: "soccer",
  BASKETBALL: "basketball",
  TENNIS: "tennis",
  BADMINTON: "badminton",
  SQUASH: "squash",
  TABLE_TENNIS: "table_tennis",
  GOLF: "golf",
  SKIING: "alpine_skiing",
  SNOWBOARDING: "snowboarding",
  ROCK_CLIMBING: "rock_climbing",
  DANCING: "dance",
  MEDITATION: "meditation",
  OTHER: "other",
};

function mapGoogleExerciseType(raw?: string): string {
  if (!raw) return "other";
  const key = raw.trim().toUpperCase().replace(/\s+/g, "_");
  return GOOGLE_EXERCISE_TYPE_MAP[key] ?? "other";
}

function mapGoogleSleepStage(raw?: string): "deep" | "light" | "rem" | "awake" | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase();
  if (upper.includes("DEEP")) return "deep";
  if (upper.includes("REM")) return "rem";
  if (upper.includes("LIGHT")) return "light";
  if (upper.includes("AWAKE") || upper.includes("WAKE")) return "awake";
  return null;
}

function extractSourceFields(ds?: GoogleHealthDataSource) {
  const originalSourceName = ds?.application?.name ?? ds?.application?.packageName;
  const deviceModel = ds?.device?.model;
  const deviceType = ds?.device?.type?.toLowerCase();
  return {
    source: "google_health",
    originalSourceName,
    deviceModel,
    deviceType,
  };
}

export function normalizeGoogleHealthWorkout(dp: GoogleHealthDataPoint): NormalizedEvent | null {
  const startDatetime = dp.interval?.startTime ? Date.parse(dp.interval.startTime) : Number.NaN;
  const endDatetime = dp.interval?.endTime ? Date.parse(dp.interval.endTime) : Number.NaN;
  if (Number.isNaN(startDatetime) || Number.isNaN(endDatetime)) return null;

  const durationSeconds = Math.max(Math.round((endDatetime - startDatetime) / 1000), 0);
  const metrics = dp.exercise?.metricsSummary;
  const src = extractSourceFields(dp.dataSource);
  const id = dp.id ?? dp.name ?? `${startDatetime}-${endDatetime}`;

  return {
    category: "workout",
    type: mapGoogleExerciseType(dp.exercise?.exerciseType),
    sourceName: src.originalSourceName ?? src.deviceModel ?? "Google Health",
    ...src,
    durationSeconds: durationSeconds || undefined,
    startDatetime,
    endDatetime,
    externalId: `google-health-workout-${id}`,
    distance: metrics?.distanceMeters,
    energyBurned: metrics?.activeCalories ?? metrics?.calories,
    heartRateAvg: metrics?.averageHeartRate,
    heartRateMax: metrics?.maxHeartRate,
    heartRateMin: metrics?.minHeartRate,
    stepsCount: metrics?.steps,
    totalElevationGain: metrics?.elevationGainMeters,
  };
}

export function normalizeGoogleHealthSleep(dp: GoogleHealthDataPoint): NormalizedEvent | null {
  const startDatetime = dp.interval?.startTime ? Date.parse(dp.interval.startTime) : Number.NaN;
  const endDatetime = dp.interval?.endTime ? Date.parse(dp.interval.endTime) : Number.NaN;
  if (Number.isNaN(startDatetime) || Number.isNaN(endDatetime) || endDatetime <= startDatetime) {
    return null;
  }

  const durationSeconds = Math.round((endDatetime - startDatetime) / 1000);
  const summary = dp.sleep?.summary;
  const src = extractSourceFields(dp.dataSource);
  const id = dp.id ?? dp.name ?? `${startDatetime}-${endDatetime}`;

  const stages: Array<{ stage: string; startTime: number; endTime: number }> = [];
  for (const s of dp.sleep?.stages ?? []) {
    const stage = mapGoogleSleepStage(s.stage);
    const segStart = s.interval?.startTime ? Date.parse(s.interval.startTime) : Number.NaN;
    const segEnd = s.interval?.endTime ? Date.parse(s.interval.endTime) : Number.NaN;
    if (!stage || Number.isNaN(segStart) || Number.isNaN(segEnd) || segEnd <= segStart) continue;
    stages.push({ stage, startTime: segStart, endTime: segEnd });
  }

  const timeInBed = summary?.minutesInBed ?? Math.floor(durationSeconds / 60);
  const totalSleep =
    summary?.minutesAsleep ??
    (summary?.deepMinutes != null || summary?.lightMinutes != null || summary?.remMinutes != null
      ? (summary.deepMinutes ?? 0) + (summary.lightMinutes ?? 0) + (summary.remMinutes ?? 0)
      : undefined);

  return {
    category: "sleep",
    type: "sleep_session",
    sourceName: src.originalSourceName ?? src.deviceModel ?? "Google Health",
    ...src,
    durationSeconds,
    startDatetime,
    endDatetime,
    externalId: `google-health-sleep-${id}`,
    sleepTotalDurationMinutes: totalSleep,
    sleepTimeInBedMinutes: timeInBed,
    sleepEfficiencyScore: summary?.efficiency,
    sleepDeepMinutes: summary?.deepMinutes,
    sleepLightMinutes: summary?.lightMinutes,
    sleepRemMinutes: summary?.remMinutes,
    sleepAwakeMinutes: summary?.minutesAwake,
    isNap: dp.sleep?.metadata?.nap,
    sleepStages: stages.length > 0 ? stages : undefined,
  };
}

export function normalizeGoogleHealthSeriesPoint(
  dataType: string,
  dp: GoogleHealthDataPoint,
): NormalizedDataPoint | null {
  const timeStr = dp.instantTime ?? dp.interval?.startTime;
  const recordedAt = timeStr ? Date.parse(timeStr) : Number.NaN;
  if (Number.isNaN(recordedAt)) return null;

  const src = extractSourceFields(dp.dataSource);
  const id = dp.id ?? dp.name;

  const make = (seriesType: string, value: number | undefined): NormalizedDataPoint | null => {
    if (value === undefined || !Number.isFinite(value)) return null;
    return {
      seriesType,
      recordedAt,
      value,
      externalId: id ? `google-health-${dataType}-${id}` : undefined,
      ...src,
    };
  };

  switch (dataType) {
    case "steps":
      return make("steps", dp.steps?.count);
    case "heart-rate":
      return make("heart_rate", dp.heartRate?.beatsPerMinute);
    case "resting-heart-rate":
      return make("resting_heart_rate", dp.restingHeartRate?.beatsPerMinute);
    case "heart-rate-variability":
      return make(
        "heart_rate_variability_rmssd",
        dp.heartRateVariability?.rootMeanSquareOfSuccessiveDifferencesMilliseconds ??
          dp.heartRateVariability?.rmssd,
      );
    case "oxygen-saturation":
      return make("oxygen_saturation", dp.oxygenSaturation?.percentage);
    case "respiratory-rate":
      return make("respiratory_rate", dp.respiratoryRate?.breathsPerMinute);
    case "active-calories-burned":
      return make(
        "active_energy",
        dp.activeCaloriesBurned?.kcal ?? dp.activeCaloriesBurned?.calories,
      );
    case "basal-calories-burned":
      return make("basal_energy", dp.basalCaloriesBurned?.kcal ?? dp.basalCaloriesBurned?.calories);
    case "skin-temperature":
      return dp.skinTemperature?.deltaCelsius !== undefined
        ? make("skin_temperature_deviation", dp.skinTemperature.deltaCelsius)
        : make("skin_temperature", dp.skinTemperature?.celsius);
    case "weight":
      return make(
        "weight",
        dp.weight?.kilograms ?? (dp.weight?.grams != null ? dp.weight.grams / 1000 : undefined),
      );
    case "body-fat":
      return make("body_fat_percentage", dp.bodyFat?.percentage);
    default:
      return null;
  }
}

async function fetchGoogleHealthDataType(
  accessToken: string,
  dataType: string,
  startDate: number,
  endDate: number,
): Promise<GoogleHealthDataPoint[]> {
  const all: GoogleHealthDataPoint[] = [];
  let pageToken: string | undefined;

  while (true) {
    const params: Record<string, string> = {
      "range.startTime": new Date(startDate).toISOString(),
      "range.endTime": new Date(endDate).toISOString(),
      pageSize: "500",
    };
    if (pageToken) params.pageToken = pageToken;
    const response = await makeAuthenticatedRequest<GoogleHealthListResponse>(
      GOOGLE_HEALTH_API_BASE,
      `/v4/users/me/dataTypes/${encodeURIComponent(dataType)}/dataPoints`,
      accessToken,
      { params },
    );
    if (Array.isArray(response?.dataPoints)) {
      all.push(...response.dataPoints);
    }
    if (!response?.nextPageToken) break;
    pageToken = response.nextPageToken;
  }

  return all;
}

const GOOGLE_HEALTH_SERIES_DATA_TYPES = [
  "steps",
  "heart-rate",
  "resting-heart-rate",
  "heart-rate-variability",
  "oxygen-saturation",
  "respiratory-rate",
  "active-calories-burned",
  "basal-calories-burned",
  "skin-temperature",
  "weight",
  "body-fat",
] as const;

export function googleHealthOAuthConfig(credentials: ProviderCredentials): OAuthProviderConfig {
  return {
    endpoints: {
      authorizeUrl: GOOGLE_AUTHORIZE_URL,
      tokenUrl: GOOGLE_TOKEN_URL,
      apiBaseUrl: GOOGLE_HEALTH_API_BASE,
    },
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    defaultScope: GOOGLE_HEALTH_DEFAULT_SCOPE,
    usePkce: false,
    authMethod: "body",
    extraAuthorizeParams: {
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    },
  };
}

export async function getGoogleHealthUserInfo(accessToken: string): Promise<ProviderUserInfo> {
  const [identity, userinfo] = await Promise.all([
    makeAuthenticatedRequest<{ healthUserId?: string }>(
      GOOGLE_HEALTH_API_BASE,
      "/v4/users/me/identity",
      accessToken,
    ).catch(() => null),
    fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    })
      .then((res) => (res.ok ? (res.json() as Promise<{ email?: string }>) : null))
      .catch(() => null),
  ]);

  return {
    providerUserId: identity?.healthUserId ? String(identity.healthUserId) : null,
    username: userinfo?.email ?? null,
  };
}

export const googleHealthProvider: ProviderAdapter = {
  name: "google_health",
  oauthConfig: googleHealthOAuthConfig,
  getUserInfo: async (accessToken) => getGoogleHealthUserInfo(accessToken),
  deregisterUser: async (accessToken) => {
    await makeDeregistrationRequest({
      url: GOOGLE_REVOKE_URL,
      accessToken,
      method: "POST",
      form: { token: accessToken },
    });
  },
  fetchEvents: async (accessToken, startDate, endDate) => {
    const [rawWorkouts, rawSleeps] = await Promise.all([
      fetchGoogleHealthDataType(accessToken, "exercise", startDate, endDate).catch(() => []),
      fetchGoogleHealthDataType(accessToken, "sleep", startDate, endDate).catch(() => []),
    ]);

    const workouts = rawWorkouts
      .map(normalizeGoogleHealthWorkout)
      .filter((e): e is NormalizedEvent => e !== null);

    // Deduplicate sleep sessions by externalId or identical start+end interval.
    const seenSleep = new Set<string>();
    const sleeps: NormalizedEvent[] = [];
    for (const raw of rawSleeps) {
      const normalized = normalizeGoogleHealthSleep(raw);
      if (!normalized) continue;
      const dedupKey =
        normalized.externalId ?? `${normalized.startDatetime}:${normalized.endDatetime}`;
      if (seenSleep.has(dedupKey)) continue;
      seenSleep.add(dedupKey);
      sleeps.push(normalized);
    }

    return [...workouts, ...sleeps];
  },
  fetchDataPoints: async (accessToken, startDate, endDate) => {
    const batches = await Promise.all(
      GOOGLE_HEALTH_SERIES_DATA_TYPES.map(async (dataType) => {
        const items = await fetchGoogleHealthDataType(
          accessToken,
          dataType,
          startDate,
          endDate,
        ).catch(() => []);
        return items
          .map((dp) => normalizeGoogleHealthSeriesPoint(dataType, dp))
          .filter((p): p is NormalizedDataPoint => p !== null);
      }),
    );
    return batches.flat();
  },
  fetchDailySummaries: async (accessToken, startDate, endDate) => {
    const [events, points] = await Promise.all([
      googleHealthProvider.fetchEvents?.(accessToken, startDate, endDate) ?? [],
      googleHealthProvider.fetchDataPoints?.(accessToken, startDate, endDate) ?? [],
    ]);

    const summaries: NormalizedDailySummary[] = [];
    const activityByDate = new Map<string, NormalizedDailySummary>();
    const recoveryByDate = new Map<string, NormalizedDailySummary>();
    const bodyByDate = new Map<string, NormalizedDailySummary>();

    for (const event of events) {
      if (event.category !== "sleep") continue;
      const date = new Date(event.endDatetime ?? event.startDatetime).toISOString().slice(0, 10);
      summaries.push({
        date,
        category: "sleep",
        sleepDurationMinutes: event.sleepTotalDurationMinutes,
        sleepEfficiency: event.sleepEfficiencyScore,
        deepSleepMinutes: event.sleepDeepMinutes,
        remSleepMinutes: event.sleepRemMinutes,
        lightSleepMinutes: event.sleepLightMinutes,
        awakeDuringMinutes: event.sleepAwakeMinutes,
        timeInBedMinutes: event.sleepTimeInBedMinutes,
      });
    }

    for (const point of points) {
      const date = new Date(point.recordedAt).toISOString().slice(0, 10);
      if (point.seriesType === "steps") {
        const cur = activityByDate.get(date) ?? { date, category: "activity" };
        cur.totalSteps = (cur.totalSteps ?? 0) + point.value;
        activityByDate.set(date, cur);
      } else if (point.seriesType === "active_energy") {
        const cur = activityByDate.get(date) ?? { date, category: "activity" };
        cur.activeCalories = (cur.activeCalories ?? 0) + point.value;
        activityByDate.set(date, cur);
      } else if (point.seriesType === "resting_heart_rate") {
        const cur = recoveryByDate.get(date) ?? { date, category: "recovery" };
        cur.restingHeartRate = point.value;
        recoveryByDate.set(date, cur);
      } else if (point.seriesType === "heart_rate_variability_rmssd") {
        const cur = recoveryByDate.get(date) ?? { date, category: "recovery" };
        cur.hrvRmssd = point.value;
        recoveryByDate.set(date, cur);
      } else if (point.seriesType === "oxygen_saturation") {
        const cur = recoveryByDate.get(date) ?? { date, category: "recovery" };
        cur.spo2Avg = point.value;
        recoveryByDate.set(date, cur);
      } else if (point.seriesType === "weight") {
        const cur = bodyByDate.get(date) ?? { date, category: "body" };
        cur.weight = point.value;
        bodyByDate.set(date, cur);
      } else if (point.seriesType === "body_fat_percentage") {
        const cur = bodyByDate.get(date) ?? { date, category: "body" };
        cur.bodyFatPercentage = point.value;
        bodyByDate.set(date, cur);
      }
    }

    return [
      ...summaries,
      ...activityByDate.values(),
      ...recoveryByDate.values(),
      ...bodyByDate.values(),
    ];
  },
};
