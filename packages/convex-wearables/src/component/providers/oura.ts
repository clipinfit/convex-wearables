/**
 * Oura Ring API v2 provider adapter — OAuth 2.0, pull sync, and webhook helpers.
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

const OURA_API_BASE = "https://api.ouraring.com";
const OURA_AUTHORIZE_URL = "https://cloud.ouraring.com/oauth/authorize";
const OURA_TOKEN_URL = "https://api.ouraring.com/oauth/token";
const OURA_DEFAULT_SCOPE =
  "personal daily heartrate workout session spo2 ring_configuration heart_health";

interface OuraCollectionResponse<T> {
  data?: T[];
  next_token?: string | null;
}

export interface OuraWorkout {
  id: string;
  activity: string;
  calories?: number | null;
  day?: string;
  distance?: number | null;
  end_datetime: string;
  intensity?: string | null;
  label?: string | null;
  source?: string | null;
  start_datetime: string;
}

export interface OuraSleep {
  id: string;
  day: string;
  bedtime_start: string;
  bedtime_end: string;
  type?: string; // "long_sleep" | "late_nap" | "rest" | "deleted"
  total_sleep_duration?: number | null; // seconds
  time_in_bed?: number | null; // seconds
  deep_sleep_duration?: number | null; // seconds
  light_sleep_duration?: number | null; // seconds
  rem_sleep_duration?: number | null; // seconds
  awake_time?: number | null; // seconds
  efficiency?: number | null;
  average_heart_rate?: number | null;
  lowest_heart_rate?: number | null;
  average_hrv?: number | null;
  average_breath?: number | null;
  sleep_phase_5_min?: string | null; // "1"=deep, "2"=light, "3"=rem, "4"=awake
}

export interface OuraHeartRateSample {
  bpm: number;
  source?: string;
  timestamp: string;
}

export interface OuraDailyActivity {
  id?: string;
  day: string;
  score?: number | null;
  active_calories?: number | null;
  total_calories?: number | null;
  steps?: number | null;
  equivalent_walking_distance?: number | null;
  high_activity_time?: number | null; // seconds
  medium_activity_time?: number | null; // seconds
  low_activity_time?: number | null; // seconds
  met?: {
    interval?: number;
    items?: number[];
    timestamp?: string;
  };
}

export interface OuraDailyReadiness {
  id?: string;
  day: string;
  score?: number | null;
  temperature_deviation?: number | null;
  temperature_trend_deviation?: number | null;
}

export interface OuraDailySpo2 {
  id?: string;
  day: string;
  spo2_percentage?: { average?: number | null } | null;
  breathing_disturbance_index?: number | null;
}

export interface OuraDailySleep {
  id?: string;
  day: string;
  score?: number | null;
}

const OURA_WORKOUT_TYPE_MAP: Record<string, string> = {
  running: "running",
  trail_running: "trail_running",
  treadmill_running: "treadmill",
  walking: "walking",
  hiking: "hiking",
  cycling: "cycling",
  indoor_cycling: "indoor_cycling",
  mountain_biking: "mountain_biking",
  swimming: "swimming",
  strength_training: "strength_training",
  weight_training: "strength_training",
  yoga: "yoga",
  pilates: "pilates",
  stretching: "stretching",
  rowing: "rowing",
  indoor_rowing: "rowing_machine",
  elliptical: "elliptical",
  stair_climbing: "stair_climbing",
  hiit: "cardio_training",
  crossfit: "cardio_training",
  cardio: "cardio_training",
  aerobics: "aerobics",
  dancing: "dance",
  boxing: "boxing",
  martial_arts: "martial_arts",
  soccer: "soccer",
  basketball: "basketball",
  tennis: "tennis",
  padel: "padel",
  pickleball: "pickleball",
  badminton: "badminton",
  squash: "squash",
  table_tennis: "table_tennis",
  golf: "golf",
  skiing: "alpine_skiing",
  downhill_skiing: "alpine_skiing",
  cross_country_skiing: "cross_country_skiing",
  snowboarding: "snowboarding",
  ice_skating: "ice_skating",
  kayaking: "kayaking",
  canoeing: "canoeing",
  paddleboarding: "stand_up_paddleboarding",
  surfing: "surfing",
  sailing: "sailing",
  climbing: "rock_climbing",
  rock_climbing: "rock_climbing",
  triathlon: "triathlon",
  meditation: "meditation",
  other: "other",
};

function toIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function mapOuraWorkoutType(activity?: string): string {
  if (!activity) return "other";
  const key = activity.trim().toLowerCase().replace(/\s+/g, "_");
  return OURA_WORKOUT_TYPE_MAP[key] ?? "other";
}

function mapOuraPhaseChar(char: string): "deep" | "light" | "rem" | "awake" | null {
  switch (char) {
    case "1":
      return "deep";
    case "2":
      return "light";
    case "3":
      return "rem";
    case "4":
      return "awake";
    default:
      return null;
  }
}

export function normalizeOuraWorkout(workout: OuraWorkout): NormalizedEvent | null {
  const startDatetime = Date.parse(workout.start_datetime);
  const endDatetime = Date.parse(workout.end_datetime);
  if (Number.isNaN(startDatetime) || Number.isNaN(endDatetime)) return null;

  const durationSeconds = Math.max(Math.round((endDatetime - startDatetime) / 1000), 0);
  const sourceLabel = workout.source?.startsWith("live_")
    ? workout.source
    : (workout.source ?? "oura");

  return {
    category: "workout",
    type: mapOuraWorkoutType(workout.activity),
    sourceName: "Oura",
    source: sourceLabel,
    deviceModel: "Oura Ring",
    deviceType: "ring",
    durationSeconds: durationSeconds || undefined,
    startDatetime,
    endDatetime,
    externalId: `oura-workout-${workout.id}`,
    energyBurned: workout.calories ?? undefined,
    distance: workout.distance ?? undefined,
  };
}

export function normalizeOuraSleep(sleep: OuraSleep): NormalizedEvent | null {
  if (sleep.type === "deleted") return null;
  const startDatetime = Date.parse(sleep.bedtime_start);
  const endDatetime = Date.parse(sleep.bedtime_end);
  if (Number.isNaN(startDatetime) || Number.isNaN(endDatetime)) return null;

  const durationSeconds = Math.max(Math.round((endDatetime - startDatetime) / 1000), 0);
  const toMin = (sec: number | null | undefined): number | undefined =>
    sec != null && Number.isFinite(sec) ? Math.floor(sec / 60) : undefined;

  let sleepStages: Array<{ stage: string; startTime: number; endTime: number }> | undefined;
  if (sleep.sleep_phase_5_min && sleep.sleep_phase_5_min.length > 0) {
    const stepMs = 5 * 60_000;
    const merged: Array<{ stage: string; startTime: number; endTime: number }> = [];
    for (let i = 0; i < sleep.sleep_phase_5_min.length; i += 1) {
      const stage = mapOuraPhaseChar(sleep.sleep_phase_5_min[i]);
      if (!stage) continue;
      const segStart = startDatetime + i * stepMs;
      const segEnd = Math.min(segStart + stepMs, endDatetime);
      if (segEnd <= segStart) continue;
      const prev = merged[merged.length - 1];
      if (prev && prev.stage === stage && prev.endTime === segStart) {
        prev.endTime = segEnd;
      } else {
        merged.push({ stage, startTime: segStart, endTime: segEnd });
      }
    }
    if (merged.length > 0) sleepStages = merged;
  }

  return {
    category: "sleep",
    type: "sleep_session",
    sourceName: "Oura",
    source: "oura",
    deviceModel: "Oura Ring",
    deviceType: "ring",
    durationSeconds: durationSeconds || undefined,
    startDatetime,
    endDatetime,
    externalId: `oura-sleep-${sleep.id}`,
    sleepTotalDurationMinutes: toMin(sleep.total_sleep_duration),
    sleepTimeInBedMinutes: toMin(sleep.time_in_bed) ?? Math.floor(durationSeconds / 60),
    sleepEfficiencyScore: sleep.efficiency ?? undefined,
    sleepDeepMinutes: toMin(sleep.deep_sleep_duration),
    sleepLightMinutes: toMin(sleep.light_sleep_duration),
    sleepRemMinutes: toMin(sleep.rem_sleep_duration),
    sleepAwakeMinutes: toMin(sleep.awake_time),
    heartRateAvg: sleep.average_heart_rate ?? undefined,
    heartRateMin: sleep.lowest_heart_rate ?? undefined,
    isNap:
      sleep.type === "late_nap" || sleep.type === "rest"
        ? true
        : sleep.type === "long_sleep"
          ? false
          : undefined,
    sleepStages,
  };
}

export function normalizeOuraSleepDataPoints(sleep: OuraSleep): NormalizedDataPoint[] {
  if (sleep.type === "deleted") return [];
  const recordedAt = Date.parse(sleep.bedtime_end);
  if (Number.isNaN(recordedAt)) return [];
  const points: NormalizedDataPoint[] = [];

  if (sleep.average_hrv != null) {
    points.push({
      seriesType: "heart_rate_variability_rmssd",
      recordedAt,
      value: sleep.average_hrv,
      externalId: `oura-sleep-${sleep.id}:hrv`,
      source: "oura",
      deviceType: "ring",
    });
  }
  if (sleep.lowest_heart_rate != null) {
    points.push({
      seriesType: "resting_heart_rate",
      recordedAt,
      value: sleep.lowest_heart_rate,
      externalId: `oura-sleep-${sleep.id}:rhr`,
      source: "oura",
      deviceType: "ring",
    });
  }
  if (sleep.average_breath != null) {
    points.push({
      seriesType: "respiratory_rate",
      recordedAt,
      value: sleep.average_breath,
      externalId: `oura-sleep-${sleep.id}:breath`,
      source: "oura",
      deviceType: "ring",
    });
  }
  return points;
}

export function normalizeOuraActivityDataPoints(
  activity: OuraDailyActivity,
): NormalizedDataPoint[] {
  const recordedAt = Date.parse(`${activity.day}T00:00:00Z`);
  if (Number.isNaN(recordedAt)) return [];
  const points: NormalizedDataPoint[] = [];

  if (activity.steps != null) {
    points.push({
      seriesType: "steps",
      recordedAt,
      value: activity.steps,
      externalId: `oura-activity-${activity.day}:steps`,
      source: "oura",
      deviceType: "ring",
    });
  }
  if (activity.active_calories != null) {
    points.push({
      seriesType: "active_energy",
      recordedAt,
      value: activity.active_calories,
      externalId: `oura-activity-${activity.day}:active_energy`,
      source: "oura",
      deviceType: "ring",
    });
  }
  if (activity.total_calories != null) {
    points.push({
      seriesType: "total_energy",
      recordedAt,
      value: activity.total_calories,
      externalId: `oura-activity-${activity.day}:total_energy`,
      source: "oura",
      deviceType: "ring",
    });
  }
  if (activity.equivalent_walking_distance != null) {
    points.push({
      seriesType: "distance",
      recordedAt,
      value: activity.equivalent_walking_distance,
      externalId: `oura-activity-${activity.day}:distance`,
      source: "oura",
      deviceType: "ring",
    });
  }
  const exerciseSeconds = (activity.high_activity_time ?? 0) + (activity.medium_activity_time ?? 0);
  if (exerciseSeconds > 0) {
    points.push({
      seriesType: "exercise_time",
      recordedAt,
      value: Math.round(exerciseSeconds / 60),
      externalId: `oura-activity-${activity.day}:exercise_time`,
      source: "oura",
      deviceType: "ring",
    });
  }
  return points;
}

export function normalizeOuraReadinessDataPoints(
  readiness: OuraDailyReadiness,
): NormalizedDataPoint[] {
  const recordedAt = Date.parse(`${readiness.day}T00:00:00Z`);
  if (Number.isNaN(recordedAt)) return [];
  const points: NormalizedDataPoint[] = [];

  if (readiness.score != null) {
    points.push({
      seriesType: "recovery_score",
      recordedAt,
      value: readiness.score,
      externalId: `oura-readiness-${readiness.day}:score`,
      source: "oura",
      deviceType: "ring",
    });
  }
  if (readiness.temperature_deviation != null) {
    points.push({
      seriesType: "skin_temperature_deviation",
      recordedAt,
      value: readiness.temperature_deviation,
      externalId: `oura-readiness-${readiness.day}:temp_dev`,
      source: "oura",
      deviceType: "ring",
    });
  }
  if (readiness.temperature_trend_deviation != null) {
    points.push({
      seriesType: "skin_temperature_trend_deviation",
      recordedAt,
      value: readiness.temperature_trend_deviation,
      externalId: `oura-readiness-${readiness.day}:temp_trend`,
      source: "oura",
      deviceType: "ring",
    });
  }
  return points;
}

export function normalizeOuraSpo2DataPoints(spo2: OuraDailySpo2): NormalizedDataPoint[] {
  const recordedAt = Date.parse(`${spo2.day}T00:00:00Z`);
  if (Number.isNaN(recordedAt)) return [];
  const points: NormalizedDataPoint[] = [];

  if (spo2.spo2_percentage?.average != null) {
    points.push({
      seriesType: "oxygen_saturation",
      recordedAt,
      value: spo2.spo2_percentage.average,
      externalId: `oura-spo2-${spo2.day}:avg`,
      source: "oura",
      deviceType: "ring",
    });
  }
  if (spo2.breathing_disturbance_index != null) {
    points.push({
      seriesType: "breathing_disturbance_index",
      recordedAt,
      value: spo2.breathing_disturbance_index,
      externalId: `oura-spo2-${spo2.day}:bdi`,
      source: "oura",
      deviceType: "ring",
    });
  }
  return points;
}

async function fetchOuraPaged<T>(
  accessToken: string,
  endpoint: string,
  params: Record<string, string>,
): Promise<T[]> {
  const all: T[] = [];
  let nextToken: string | undefined;

  while (true) {
    const query: Record<string, string> = { ...params };
    if (nextToken) query.next_token = nextToken;
    const response = await makeAuthenticatedRequest<OuraCollectionResponse<T>>(
      OURA_API_BASE,
      endpoint,
      accessToken,
      { params: query },
    );
    if (Array.isArray(response?.data)) {
      all.push(...response.data);
    }
    if (!response?.next_token) break;
    nextToken = response.next_token;
  }

  return all;
}

export async function fetchOuraWorkoutById(
  accessToken: string,
  objectId: string,
): Promise<NormalizedEvent | null> {
  const workout = await makeAuthenticatedRequest<OuraWorkout>(
    OURA_API_BASE,
    `/v2/usercollection/workout/${encodeURIComponent(objectId)}`,
    accessToken,
  );
  return normalizeOuraWorkout(workout);
}

export async function fetchOuraSleepById(
  accessToken: string,
  objectId: string,
): Promise<NormalizedEvent | null> {
  const sleep = await makeAuthenticatedRequest<OuraSleep>(
    OURA_API_BASE,
    `/v2/usercollection/sleep/${encodeURIComponent(objectId)}`,
    accessToken,
  );
  return normalizeOuraSleep(sleep);
}

/**
 * Verify Oura v2 webhook signature (`x-oura-signature` = uppercase hex HMAC-SHA256
 * of `x-oura-timestamp + rawBody` using clientSecret).
 */
export async function verifyOuraWebhookSignature(
  rawBody: string,
  signature: string,
  timestamp: string,
  secret: string,
): Promise<boolean> {
  if (!signature || !timestamp || !secret) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}${rawBody}`));
  const computed = Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const provided = signature.trim().toUpperCase();
  if (computed.length !== provided.length) return false;
  let diff = 0;
  for (let i = 0; i < computed.length; i += 1) {
    diff |= computed.charCodeAt(i) ^ provided.charCodeAt(i);
  }
  return diff === 0;
}

export function ouraOAuthConfig(credentials: ProviderCredentials): OAuthProviderConfig {
  return {
    endpoints: {
      authorizeUrl: OURA_AUTHORIZE_URL,
      tokenUrl: OURA_TOKEN_URL,
      apiBaseUrl: OURA_API_BASE,
    },
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    defaultScope: OURA_DEFAULT_SCOPE,
    usePkce: false,
    authMethod: "body",
  };
}

export async function getOuraUserInfo(accessToken: string): Promise<ProviderUserInfo> {
  try {
    const info = await makeAuthenticatedRequest<{ id?: string; email?: string }>(
      OURA_API_BASE,
      "/v2/usercollection/personal_info",
      accessToken,
    );
    return {
      providerUserId: info.id != null ? String(info.id) : null,
      username: info.email ?? null,
    };
  } catch {
    return { providerUserId: null, username: null };
  }
}

export const ouraProvider: ProviderAdapter = {
  name: "oura",
  oauthConfig: ouraOAuthConfig,
  getUserInfo: async (accessToken) => getOuraUserInfo(accessToken),
  deregisterUser: async (accessToken) => {
    await makeDeregistrationRequest({
      url: `${OURA_API_BASE}/oauth/revoke?access_token=${encodeURIComponent(accessToken)}`,
      accessToken,
      method: "POST",
    });
  },
  fetchEvents: async (accessToken, startDate, endDate) => {
    const params = { start_date: toIsoDate(startDate), end_date: toIsoDate(endDate) };
    const [workouts, sleeps] = await Promise.all([
      fetchOuraPaged<OuraWorkout>(accessToken, "/v2/usercollection/workout", params),
      fetchOuraPaged<OuraSleep>(accessToken, "/v2/usercollection/sleep", params),
    ]);
    return [
      ...workouts.map(normalizeOuraWorkout).filter((e): e is NormalizedEvent => e !== null),
      ...sleeps.map(normalizeOuraSleep).filter((e): e is NormalizedEvent => e !== null),
    ];
  },
  fetchDataPoints: async (accessToken, startDate, endDate) => {
    const dateParams = { start_date: toIsoDate(startDate), end_date: toIsoDate(endDate) };
    const dtParams = {
      start_datetime: new Date(startDate).toISOString(),
      end_datetime: new Date(endDate).toISOString(),
    };

    const [hr, sleeps, activities, readiness, spo2] = await Promise.all([
      fetchOuraPaged<OuraHeartRateSample>(
        accessToken,
        "/v2/usercollection/heartrate",
        dtParams,
      ).catch(() => []),
      fetchOuraPaged<OuraSleep>(accessToken, "/v2/usercollection/sleep", dateParams).catch(
        () => [],
      ),
      fetchOuraPaged<OuraDailyActivity>(
        accessToken,
        "/v2/usercollection/daily_activity",
        dateParams,
      ).catch(() => []),
      fetchOuraPaged<OuraDailyReadiness>(
        accessToken,
        "/v2/usercollection/daily_readiness",
        dateParams,
      ).catch(() => []),
      fetchOuraPaged<OuraDailySpo2>(accessToken, "/v2/usercollection/daily_spo2", dateParams).catch(
        () => [],
      ),
    ]);

    const hrPoints: NormalizedDataPoint[] = [];
    for (const sample of hr) {
      const recordedAt = Date.parse(sample.timestamp);
      if (Number.isNaN(recordedAt) || !Number.isFinite(sample.bpm)) continue;
      hrPoints.push({
        seriesType: "heart_rate",
        recordedAt,
        value: sample.bpm,
        externalId: `oura-hr-${sample.timestamp}`,
        source: "oura",
        deviceType: "ring",
      });
    }

    return [
      ...hrPoints,
      ...sleeps.flatMap(normalizeOuraSleepDataPoints),
      ...activities.flatMap(normalizeOuraActivityDataPoints),
      ...readiness.flatMap(normalizeOuraReadinessDataPoints),
      ...spo2.flatMap(normalizeOuraSpo2DataPoints),
    ];
  },
  fetchDailySummaries: async (accessToken, startDate, endDate) => {
    const params = { start_date: toIsoDate(startDate), end_date: toIsoDate(endDate) };
    const [activities, readiness, spo2, sleeps] = await Promise.all([
      fetchOuraPaged<OuraDailyActivity>(
        accessToken,
        "/v2/usercollection/daily_activity",
        params,
      ).catch(() => []),
      fetchOuraPaged<OuraDailyReadiness>(
        accessToken,
        "/v2/usercollection/daily_readiness",
        params,
      ).catch(() => []),
      fetchOuraPaged<OuraDailySpo2>(accessToken, "/v2/usercollection/daily_spo2", params).catch(
        () => [],
      ),
      fetchOuraPaged<OuraSleep>(accessToken, "/v2/usercollection/sleep", params).catch(() => []),
    ]);

    const summaries: NormalizedDailySummary[] = [];

    for (const act of activities) {
      const activeSeconds = (act.high_activity_time ?? 0) + (act.medium_activity_time ?? 0);
      summaries.push({
        date: act.day,
        category: "activity",
        totalSteps: act.steps ?? undefined,
        activeCalories: act.active_calories ?? undefined,
        totalCalories: act.total_calories ?? undefined,
        totalDistance: act.equivalent_walking_distance ?? undefined,
        activeMinutes: activeSeconds > 0 ? Math.round(activeSeconds / 60) : undefined,
      });
    }

    const recoveryByDate = new Map<string, NormalizedDailySummary>();
    for (const r of readiness) {
      recoveryByDate.set(r.day, {
        date: r.day,
        category: "recovery",
        recoveryScore: r.score ?? undefined,
      });
    }
    for (const s of spo2) {
      const existing = recoveryByDate.get(s.day) ?? { date: s.day, category: "recovery" };
      if (s.spo2_percentage?.average != null) existing.spo2Avg = s.spo2_percentage.average;
      recoveryByDate.set(s.day, existing);
    }
    for (const sleep of sleeps) {
      const normalized = normalizeOuraSleep(sleep);
      if (!normalized) continue;
      summaries.push({
        date: sleep.day,
        category: "sleep",
        sleepDurationMinutes: normalized.sleepTotalDurationMinutes,
        sleepEfficiency: normalized.sleepEfficiencyScore,
        deepSleepMinutes: normalized.sleepDeepMinutes,
        remSleepMinutes: normalized.sleepRemMinutes,
        lightSleepMinutes: normalized.sleepLightMinutes,
        awakeDuringMinutes: normalized.sleepAwakeMinutes,
        timeInBedMinutes: normalized.sleepTimeInBedMinutes,
      });
      if (sleep.average_hrv != null || sleep.lowest_heart_rate != null) {
        const rec = recoveryByDate.get(sleep.day) ?? { date: sleep.day, category: "recovery" };
        if (sleep.average_hrv != null) rec.hrvRmssd = sleep.average_hrv;
        if (sleep.lowest_heart_rate != null) rec.restingHeartRate = sleep.lowest_heart_rate;
        recoveryByDate.set(sleep.day, rec);
      }
    }

    summaries.push(...recoveryByDate.values());
    return summaries;
  },
};
