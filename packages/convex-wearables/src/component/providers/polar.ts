/**
 * Polar provider adapter — OAuth 2.0 + workout pull flow.
 */

import { makeAuthenticatedRequest, makeDeregistrationRequest } from "./oauth";
import type {
  NormalizedDailySummary,
  NormalizedDataPoint,
  NormalizedEvent,
  OAuthProviderConfig,
  ProviderAdapter,
  ProviderCredentials,
} from "./types";

const POLAR_API_BASE = "https://www.polaraccesslink.com";
const POLAR_AUTHORIZE_URL = "https://flow.polar.com/oauth2/authorization";
const POLAR_TOKEN_URL = "https://polarremote.com/v2/oauth2/token";
const POLAR_WORKOUT_SCOPE = "accesslink.read_all";

const POLAR_WORKOUT_TYPE_MAPPINGS: Array<[string, string | null, string]> = [
  ["RUNNING", null, "running"],
  ["RUNNING", "RUNNING_ROAD", "running"],
  ["RUNNING", "RUNNING_TRAIL", "trail_running"],
  ["RUNNING", "RUNNING_TREADMILL", "treadmill"],
  ["CYCLING", null, "cycling"],
  ["CYCLING", "CYCLING_ROAD", "cycling"],
  ["CYCLING", "CYCLING_MOUNTAIN", "mountain_biking"],
  ["CYCLING", "CYCLING_INDOOR", "indoor_cycling"],
  ["OTHER", "CYCLING_MOUNTAIN_BIKE", "mountain_biking"],
  ["OTHER", "CYCLING_CYCLOCROSS", "cyclocross"],
  ["SWIMMING", null, "swimming"],
  ["SWIMMING", "SWIMMING_POOL", "pool_swimming"],
  ["SWIMMING", "SWIMMING_OPEN_WATER", "open_water_swimming"],
  ["OTHER", "AQUATICS_SWIMMING", "swimming"],
  ["WALKING", null, "walking"],
  ["OTHER", "WALKING", "walking"],
  ["OTHER", "WALKING_NORDIC", "walking"],
  ["OTHER", "HIKING", "hiking"],
  ["OTHER", "MOUNTAINEERING", "mountaineering"],
  ["OTHER", "WINTERSPORTS_CROSS_COUNTRY_SKIING", "cross_country_skiing"],
  ["OTHER", "WINTERSPORTS_ALPINE_SKIING", "alpine_skiing"],
  ["OTHER", "WINTERSPORTS_BACKCOUNTRY_SKIING", "backcountry_skiing"],
  ["OTHER", "WINTERSPORTS_DOWNHILL_SKIING", "alpine_skiing"],
  ["OTHER", "WINTERSPORTS_SNOWBOARDING", "snowboarding"],
  ["OTHER", "WINTERSPORTS_SNOWSHOEING", "snowshoeing"],
  ["OTHER", "WINTERSPORTS_ICE_SKATING", "ice_skating"],
  ["STRENGTH_TRAINING", null, "strength_training"],
  ["OTHER", "FITNESS_CARDIO", "cardio_training"],
  ["OTHER", "FITNESS_ELLIPTICAL", "elliptical"],
  ["OTHER", "FITNESS_INDOOR_ROWING", "rowing"],
  ["OTHER", "FITNESS_STAIR_CLIMBING", "stair_climbing"],
  ["OTHER", "WATERSPORTS_ROWING", "rowing"],
  ["OTHER", "WATERSPORTS_KAYAKING", "kayaking"],
  ["OTHER", "WATERSPORTS_CANOEING", "canoeing"],
  ["OTHER", "WATERSPORTS_STAND_UP_PADDLING", "stand_up_paddleboarding"],
  ["OTHER", "WATERSPORTS_SURFING", "surfing"],
  ["OTHER", "WATERSPORTS_KITESURFING", "kitesurfing"],
  ["OTHER", "WATERSPORTS_WINDSURFING", "windsurfing"],
  ["OTHER", "WATERSPORTS_SAILING", "sailing"],
  ["OTHER", "WATERSPORTS_WATERSKI", "other"],
  ["BASKETBALL", null, "basketball"],
  ["SOCCER", null, "soccer"],
  ["OTHER", "TEAMSPORTS_SOCCER", "soccer"],
  ["OTHER", "TEAMSPORTS_FOOTBALL", "football"],
  ["OTHER", "TEAMSPORTS_AMERICAN_FOOTBALL", "american_football"],
  ["OTHER", "TEAMSPORTS_BASEBALL", "baseball"],
  ["OTHER", "TEAMSPORTS_BASKETBALL", "basketball"],
  ["OTHER", "TEAMSPORTS_VOLLEYBALL", "volleyball"],
  ["OTHER", "TEAMSPORTS_HANDBALL", "handball"],
  ["OTHER", "TEAMSPORTS_RUGBY", "rugby"],
  ["OTHER", "TEAMSPORTS_HOCKEY", "hockey"],
  ["OTHER", "TEAMSPORTS_FLOORBALL", "floorball"],
  ["TENNIS", null, "tennis"],
  ["OTHER", "RACKET_SPORTS_TENNIS", "tennis"],
  ["OTHER", "RACKET_SPORTS_BADMINTON", "badminton"],
  ["OTHER", "RACKET_SPORTS_SQUASH", "squash"],
  ["OTHER", "RACKET_SPORTS_TABLE_TENNIS", "table_tennis"],
  ["OTHER", "RACKET_SPORTS_PADEL", "padel"],
  ["OTHER", "RACKET_SPORTS_PICKLEBALL", "pickleball"],
  ["OTHER", "COMBAT_SPORTS_BOXING", "boxing"],
  ["OTHER", "COMBAT_SPORTS_MARTIAL_ARTS", "martial_arts"],
  ["OTHER", "OUTDOOR_CLIMBING", "rock_climbing"],
  ["OTHER", "INDOOR_CLIMBING", "rock_climbing"],
  ["OTHER", "SPORTS_GOLF", "golf"],
  ["MOTORSPORTS", null, "motorcycling"],
  ["OTHER", "MOTORSPORTS", "motorcycling"],
  ["OTHER", "DANCE", "dance"],
  ["OTHER", "AEROBICS", "aerobics"],
  ["OTHER", null, "other"],
];

export type PolarExercise = {
  id: string;
  device?: string;
  sport: string;
  detailed_sport_info?: string | null;
  start_time: string;
  start_time_utc_offset: number;
  duration: string;
  calories?: number | null;
  distance?: number | null;
  heart_rate?: {
    average?: number | null;
    maximum?: number | null;
  };
};

function resolvePolarWorkoutType(sport: string, detailed?: string | null): string {
  if (detailed) {
    const match = POLAR_WORKOUT_TYPE_MAPPINGS.find(
      ([s, detail]) => s === sport && detail === detailed,
    );
    if (match) {
      return match[2];
    }
  }
  const fallback = POLAR_WORKOUT_TYPE_MAPPINGS.find(
    ([s, detail]) => s === sport && detail === null,
  );
  if (fallback) {
    return fallback[2];
  }
  return "other";
}

function parsePolarDuration(duration: string): number {
  const regex = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/;
  const match = regex.exec(duration);
  if (!match) return 0;
  const [, hours = "0", minutes = "0", seconds = "0"] = match;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function parsePolarStartTime(startTime: string, utcOffsetMinutes: number): number {
  const trimmed = startTime.trim();
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    return Date.parse(trimmed);
  }
  const offsetMs = Number.isFinite(utcOffsetMinutes) ? utcOffsetMinutes * 60_000 : 0;
  return Date.parse(`${trimmed}Z`) - offsetMs;
}

export function normalizePolarExercise(exercise: PolarExercise): NormalizedEvent {
  const durationSeconds = parsePolarDuration(exercise.duration);
  const startDatetime = parsePolarStartTime(exercise.start_time, exercise.start_time_utc_offset);
  const endDatetime = startDatetime + durationSeconds * 1000;

  const heartRateAvg = exercise.heart_rate?.average ?? undefined;
  const heartRateMax = exercise.heart_rate?.maximum ?? undefined;

  return {
    category: "workout",
    type: resolvePolarWorkoutType(exercise.sport, exercise.detailed_sport_info),
    sourceName: exercise.device ?? "Polar",
    deviceModel: exercise.device,
    durationSeconds: durationSeconds || undefined,
    startDatetime,
    endDatetime,
    externalId: `polar-${exercise.id}`,
    heartRateAvg,
    heartRateMax,
    energyBurned: exercise.calories ?? undefined,
    distance: exercise.distance ?? undefined,
  };
}

function buildPolarOAuthConfig(credentials: ProviderCredentials): OAuthProviderConfig {
  return {
    endpoints: {
      authorizeUrl: POLAR_AUTHORIZE_URL,
      tokenUrl: POLAR_TOKEN_URL,
      apiBaseUrl: POLAR_API_BASE,
    },
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    defaultScope: POLAR_WORKOUT_SCOPE,
    usePkce: false,
    authMethod: "basic",
  };
}

async function registerMember(accessToken: string, appUserId: string): Promise<void> {
  try {
    await fetch(`${POLAR_API_BASE}/v3/users`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ "member-id": appUserId }),
    });
  } catch (error) {
    console.warn("Polar member registration failed", error);
  }
}

async function fetchPolarWorkouts(
  accessToken: string,
  startDate: number,
  endDate: number,
  _credentials?: ProviderCredentials,
): Promise<NormalizedEvent[]> {
  const exercises = await makeAuthenticatedRequest<PolarExercise[]>(
    POLAR_API_BASE,
    "/v3/exercises",
    accessToken,
  );

  const records = Array.isArray(exercises) ? exercises : [];
  return records
    .map(normalizePolarExercise)
    .filter((event) => event.startDatetime >= startDate && event.startDatetime <= endDate);
}

export async function fetchPolarExerciseById(
  accessToken: string,
  entityId: string,
): Promise<NormalizedEvent> {
  const exercise = await makeAuthenticatedRequest<PolarExercise>(
    POLAR_API_BASE,
    `/v3/exercises/${encodeURIComponent(entityId)}`,
    accessToken,
  );
  return normalizePolarExercise(exercise);
}

export type PolarSleep = {
  date: string;
  sleep_start_time: string;
  sleep_end_time: string;
  device_id?: string;
  continuity?: number;
  light_sleep?: number;
  deep_sleep?: number;
  rem_sleep?: number;
  unrecognized_sleep_stage?: number;
  total_interruption_duration?: number;
  sleep_score?: number;
  hypnogram?: Record<string, number>;
};

export type PolarNightlyRecharge = {
  date: string;
  heart_rate_avg?: number;
  beat_to_beat_avg?: number;
  heart_rate_variability_avg?: number;
  breathing_rate_avg?: number;
  ans_charge?: number;
  nightly_recharge_status?: number;
};

export type PolarActivity = {
  date?: string;
  start_time?: string;
  active_steps?: number;
  steps?: number;
  calories?: number;
  active_calories?: number;
  distance_from_steps?: number;
  active_duration?: string;
};

export type PolarContinuousHeartRate = {
  date: string;
  heart_rate_samples?: Array<{
    sample_time: string;
    heart_rate: number;
  }>;
};

function mapPolarHypnogramStage(code: number): "deep" | "light" | "rem" | "awake" | null {
  // Polar AccessLink hypnogram codes: 1=wake, 2=REM, 3=light, 4=deep
  switch (code) {
    case 1:
      return "awake";
    case 2:
      return "rem";
    case 3:
      return "light";
    case 4:
      return "deep";
    default:
      return null;
  }
}

export function normalizePolarSleep(sleep: PolarSleep): NormalizedEvent | null {
  const startDatetime = Date.parse(sleep.sleep_start_time);
  const endDatetime = Date.parse(sleep.sleep_end_time);
  if (Number.isNaN(startDatetime) || Number.isNaN(endDatetime) || endDatetime <= startDatetime) {
    return null;
  }

  const durationSeconds = Math.round((endDatetime - startDatetime) / 1000);
  const lightSec = sleep.light_sleep;
  const deepSec = sleep.deep_sleep;
  const remSec = sleep.rem_sleep;
  const awakeSec = sleep.total_interruption_duration;
  const hasStages = lightSec != null || deepSec != null || remSec != null;
  const asleepSec = hasStages
    ? (lightSec ?? 0) + (deepSec ?? 0) + (remSec ?? 0)
    : Math.max(0, durationSeconds - (awakeSec ?? 0));
  const timeInBedMin = Math.floor(durationSeconds / 60);
  const asleepMin = Math.floor(asleepSec / 60);
  const derivedEfficiency =
    sleep.sleep_score ??
    (durationSeconds > 0
      ? Math.min(100, Math.round((asleepSec / durationSeconds) * 100))
      : undefined);

  // Deduplicate repeated consecutive hypnogram intervals.
  let sleepStages: Array<{ stage: string; startTime: number; endTime: number }> | undefined;
  if (sleep.hypnogram && Object.keys(sleep.hypnogram).length > 0) {
    const startDayPrefix = sleep.sleep_start_time.slice(0, 10);
    const parsedEntries = Object.entries(sleep.hypnogram)
      .map(([hhmm, code]) => {
        const stage = mapPolarHypnogramStage(code);
        if (!stage) return null;
        let ts = Date.parse(`${startDayPrefix}T${hhmm}:00Z`);
        if (Number.isNaN(ts)) return null;
        if (ts < startDatetime - 6 * 3600_000) {
          ts += 24 * 3600_000;
        }
        return { ts, stage };
      })
      .filter(
        (entry): entry is { ts: number; stage: "deep" | "light" | "rem" | "awake" } =>
          entry !== null,
      )
      .sort((a, b) => a.ts - b.ts);

    const merged: Array<{ stage: string; startTime: number; endTime: number }> = [];
    for (let i = 0; i < parsedEntries.length; i += 1) {
      const current = parsedEntries[i];
      const nextTs = i + 1 < parsedEntries.length ? parsedEntries[i + 1].ts : endDatetime;
      if (nextTs <= current.ts) continue;
      const prev = merged[merged.length - 1];
      if (prev && prev.stage === current.stage && prev.endTime === current.ts) {
        prev.endTime = nextTs;
      } else {
        merged.push({ stage: current.stage, startTime: current.ts, endTime: nextTs });
      }
    }
    if (merged.length > 0) {
      sleepStages = merged;
    }
  }

  return {
    category: "sleep",
    type: "sleep_session",
    sourceName: sleep.device_id ?? "Polar",
    deviceModel: sleep.device_id,
    source: "polar",
    durationSeconds,
    startDatetime,
    endDatetime,
    externalId: `polar-sleep-${sleep.date}`,
    sleepTotalDurationMinutes: asleepMin,
    sleepTimeInBedMinutes: timeInBedMin,
    sleepEfficiencyScore: derivedEfficiency,
    sleepDeepMinutes: deepSec != null ? Math.floor(deepSec / 60) : undefined,
    sleepLightMinutes: lightSec != null ? Math.floor(lightSec / 60) : undefined,
    sleepRemMinutes: remSec != null ? Math.floor(remSec / 60) : undefined,
    sleepAwakeMinutes: awakeSec != null ? Math.floor(awakeSec / 60) : undefined,
    sleepStages,
  };
}

export function normalizePolarNightlyRechargeDataPoints(
  recharge: PolarNightlyRecharge,
): NormalizedDataPoint[] {
  const recordedAt = Date.parse(`${recharge.date}T00:00:00Z`);
  if (Number.isNaN(recordedAt)) return [];
  const points: NormalizedDataPoint[] = [];

  if (recharge.heart_rate_variability_avg != null) {
    points.push({
      seriesType: "heart_rate_variability_rmssd",
      recordedAt,
      value: recharge.heart_rate_variability_avg,
      externalId: `polar-nr-${recharge.date}:hrv`,
      source: "polar",
    });
  }
  if (recharge.breathing_rate_avg != null) {
    points.push({
      seriesType: "respiratory_rate",
      recordedAt,
      value: recharge.breathing_rate_avg,
      externalId: `polar-nr-${recharge.date}:breathing_rate`,
      source: "polar",
    });
  }
  if (recharge.heart_rate_avg != null) {
    points.push({
      seriesType: "resting_heart_rate",
      recordedAt,
      value: recharge.heart_rate_avg,
      externalId: `polar-nr-${recharge.date}:rhr`,
      source: "polar",
    });
  }
  return points;
}

export function normalizePolarContinuousHeartRate(
  record: PolarContinuousHeartRate,
): NormalizedDataPoint[] {
  const points: NormalizedDataPoint[] = [];
  for (const sample of record.heart_rate_samples ?? []) {
    if (!Number.isFinite(sample.heart_rate)) continue;
    const recordedAt = Date.parse(`${record.date}T${sample.sample_time}Z`);
    if (Number.isNaN(recordedAt)) continue;
    points.push({
      seriesType: "heart_rate",
      recordedAt,
      value: sample.heart_rate,
      externalId: `polar-chr-${record.date}-${sample.sample_time}`,
      source: "polar",
    });
  }
  return points;
}

export function normalizePolarActivityDataPoints(activity: PolarActivity): NormalizedDataPoint[] {
  const dateStr = activity.date ?? activity.start_time?.slice(0, 10);
  if (!dateStr) return [];
  const recordedAt = activity.start_time
    ? Date.parse(activity.start_time)
    : Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(recordedAt)) return [];

  const points: NormalizedDataPoint[] = [];
  const steps = activity.active_steps ?? activity.steps;
  if (steps != null) {
    points.push({
      seriesType: "steps",
      recordedAt,
      value: steps,
      externalId: `polar-activity-${dateStr}:steps`,
      source: "polar",
    });
  }
  if (activity.active_calories != null) {
    points.push({
      seriesType: "active_energy",
      recordedAt,
      value: activity.active_calories,
      externalId: `polar-activity-${dateStr}:active_energy`,
      source: "polar",
    });
  }
  if (activity.distance_from_steps != null) {
    points.push({
      seriesType: "distance",
      recordedAt,
      value: activity.distance_from_steps,
      externalId: `polar-activity-${dateStr}:distance`,
      source: "polar",
    });
  }
  return points;
}

async function fetchPolarSleep(
  accessToken: string,
  startDate: number,
  endDate: number,
): Promise<NormalizedEvent[]> {
  try {
    const response = await makeAuthenticatedRequest<{ nights?: PolarSleep[] } | PolarSleep[]>(
      POLAR_API_BASE,
      "/v3/users/sleep",
      accessToken,
    );
    const nights = Array.isArray(response)
      ? response
      : Array.isArray(response?.nights)
        ? response.nights
        : [];
    return nights
      .map(normalizePolarSleep)
      .filter(
        (event): event is NormalizedEvent =>
          event !== null && event.startDatetime >= startDate && event.startDatetime <= endDate,
      );
  } catch {
    return [];
  }
}

async function fetchPolarNightlyRecharge(
  accessToken: string,
  startDate: number,
  endDate: number,
): Promise<PolarNightlyRecharge[]> {
  try {
    const response = await makeAuthenticatedRequest<
      { recharges?: PolarNightlyRecharge[] } | PolarNightlyRecharge[]
    >(POLAR_API_BASE, "/v3/users/nightly-recharge", accessToken);
    const list = Array.isArray(response)
      ? response
      : Array.isArray(response?.recharges)
        ? response.recharges
        : [];
    return list.filter((item) => {
      const ts = Date.parse(`${item.date}T00:00:00Z`);
      return !Number.isNaN(ts) && ts >= startDate - 86_400_000 && ts <= endDate + 86_400_000;
    });
  } catch {
    return [];
  }
}

async function fetchPolarActivities(
  accessToken: string,
  startDate: number,
  endDate: number,
): Promise<PolarActivity[]> {
  try {
    const response = await makeAuthenticatedRequest<
      { activities?: PolarActivity[] } | PolarActivity[]
    >(POLAR_API_BASE, "/v3/users/activities", accessToken);
    const list = Array.isArray(response)
      ? response
      : Array.isArray(response?.activities)
        ? response.activities
        : [];
    return list.filter((item) => {
      const dateStr = item.date ?? item.start_time?.slice(0, 10);
      if (!dateStr) return false;
      const ts = Date.parse(`${dateStr}T00:00:00Z`);
      return !Number.isNaN(ts) && ts >= startDate - 86_400_000 && ts <= endDate + 86_400_000;
    });
  } catch {
    return [];
  }
}

export async function fetchPolarContinuousHeartRateForDate(
  accessToken: string,
  dateIso: string,
): Promise<NormalizedDataPoint[]> {
  try {
    const record = await makeAuthenticatedRequest<PolarContinuousHeartRate>(
      POLAR_API_BASE,
      `/v3/users/continuous-heart-rate/${encodeURIComponent(dateIso)}`,
      accessToken,
    );
    return normalizePolarContinuousHeartRate(record);
  } catch {
    return [];
  }
}

async function fetchPolarDataPoints(
  accessToken: string,
  startDate: number,
  endDate: number,
): Promise<NormalizedDataPoint[]> {
  const [recharges, activities] = await Promise.all([
    fetchPolarNightlyRecharge(accessToken, startDate, endDate),
    fetchPolarActivities(accessToken, startDate, endDate),
  ]);

  const points: NormalizedDataPoint[] = [
    ...recharges.flatMap(normalizePolarNightlyRechargeDataPoints),
    ...activities.flatMap(normalizePolarActivityDataPoints),
  ];

  // Fetch up to 7 most recent days of single-day continuous heart rate within range.
  const maxDays = 7;
  const endDayMs = Date.UTC(
    new Date(endDate).getUTCFullYear(),
    new Date(endDate).getUTCMonth(),
    new Date(endDate).getUTCDate(),
  );
  const startDayMs = Date.UTC(
    new Date(startDate).getUTCFullYear(),
    new Date(startDate).getUTCMonth(),
    new Date(startDate).getUTCDate(),
  );
  for (let i = 0; i < maxDays; i += 1) {
    const dayMs = endDayMs - i * 86_400_000;
    if (dayMs < startDayMs) break;
    const dateIso = new Date(dayMs).toISOString().slice(0, 10);
    const chrPoints = await fetchPolarContinuousHeartRateForDate(accessToken, dateIso);
    points.push(...chrPoints);
  }

  return points;
}

async function fetchPolarDailySummaries(
  accessToken: string,
  startDate: number,
  endDate: number,
): Promise<NormalizedDailySummary[]> {
  const [activities, recharges, sleeps] = await Promise.all([
    fetchPolarActivities(accessToken, startDate, endDate),
    fetchPolarNightlyRecharge(accessToken, startDate, endDate),
    fetchPolarSleep(accessToken, startDate, endDate),
  ]);

  const summaries: NormalizedDailySummary[] = [];

  for (const activity of activities) {
    const date = activity.date ?? activity.start_time?.slice(0, 10);
    if (!date) continue;
    const activeMinutes = activity.active_duration
      ? Math.round(parsePolarDuration(activity.active_duration) / 60)
      : undefined;
    summaries.push({
      date,
      category: "activity",
      totalSteps: activity.active_steps ?? activity.steps,
      totalCalories: activity.calories,
      activeCalories: activity.active_calories,
      totalDistance: activity.distance_from_steps,
      activeMinutes,
    });
  }

  for (const recharge of recharges) {
    summaries.push({
      date: recharge.date,
      category: "recovery",
      restingHeartRate: recharge.heart_rate_avg,
      hrvRmssd: recharge.heart_rate_variability_avg,
    });
  }

  for (const sleep of sleeps) {
    const date = new Date(sleep.endDatetime ?? sleep.startDatetime).toISOString().slice(0, 10);
    summaries.push({
      date,
      category: "sleep",
      sleepDurationMinutes: sleep.sleepTotalDurationMinutes,
      sleepEfficiency: sleep.sleepEfficiencyScore,
      deepSleepMinutes: sleep.sleepDeepMinutes,
      remSleepMinutes: sleep.sleepRemMinutes,
      lightSleepMinutes: sleep.sleepLightMinutes,
      awakeDuringMinutes: sleep.sleepAwakeMinutes,
      timeInBedMinutes: sleep.sleepTimeInBedMinutes,
    });
  }

  return summaries;
}

export const polarProvider: ProviderAdapter = {
  name: "polar",
  oauthConfig: buildPolarOAuthConfig,
  getUserInfo: async (_accessToken, tokenResponse) => ({
    providerUserId: tokenResponse?.x_user_id != null ? String(tokenResponse.x_user_id) : null,
    username: null,
  }),
  postConnect: async (accessToken, _tokenResponse, appUserId) => {
    if (appUserId) {
      await registerMember(accessToken, appUserId);
    }
  },
  deregisterUser: async (accessToken, providerUserId) => {
    if (!providerUserId) {
      throw new Error("Polar deregistration requires providerUserId");
    }
    await makeDeregistrationRequest({
      url: `${POLAR_API_BASE}/v3/users/${encodeURIComponent(providerUserId)}`,
      accessToken,
      method: "DELETE",
    });
  },
  fetchEvents: async (accessToken, startDate, endDate, credentials) => {
    const workouts = await fetchPolarWorkouts(accessToken, startDate, endDate, credentials);
    const sleeps = await fetchPolarSleep(accessToken, startDate, endDate);
    return [...workouts, ...sleeps];
  },
  fetchDataPoints: fetchPolarDataPoints,
  fetchDailySummaries: fetchPolarDailySummaries,
};
