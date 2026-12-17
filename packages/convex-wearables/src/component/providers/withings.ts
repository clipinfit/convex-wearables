/**
 * Withings Public Health API provider adapter — OAuth 2.0 (RPC envelope),
 * body composition, vitals, sleep stages, workouts, and daily activity.
 */

import { ProviderApiError } from "./oauth";
import type {
  NormalizedDailySummary,
  NormalizedDataPoint,
  NormalizedEvent,
  OAuthProviderConfig,
  OAuthTokenResponse,
  ProviderAdapter,
  ProviderCredentials,
} from "./types";

const WITHINGS_API_BASE = "https://wbsapi.withings.net";
const WITHINGS_AUTHORIZE_URL = "https://account.withings.com/oauth2_user/authorize2";
const WITHINGS_TOKEN_URL = "https://wbsapi.withings.net/v2/oauth2";
const WITHINGS_DEFAULT_SCOPE = "user.info,user.metrics,user.activity";

// Withings RPC status codes that indicate OAuth token rejection vs rate limiting.
const WITHINGS_AUTH_ERROR_STATUSES = new Set([100, 101, 102, 250, 401, 503, 2554, 2555]);
const WITHINGS_RATE_LIMIT_STATUS = 601;

interface WithingsEnvelope<T> {
  status: number;
  body?: T;
  error?: string;
}

export interface WithingsMeasureGroup {
  grpid: number;
  date: number; // unix seconds
  category?: number; // 1 = real measurement, 2 = user objective
  deviceid?: string | null;
  measures?: Array<{
    value: number;
    type: number;
    unit: number;
  }>;
}

export interface WithingsWorkout {
  id: number;
  category: number;
  startdate: number; // unix seconds
  enddate: number; // unix seconds
  deviceid?: string | null;
  data?: {
    calories?: number;
    distance?: number;
    steps?: number;
    elevation?: number;
    hr_average?: number;
    hr_min?: number;
    hr_max?: number;
    effduration?: number;
  };
}

export interface WithingsSleepSummary {
  id?: number;
  date?: string;
  startdate: number; // unix seconds
  enddate: number; // unix seconds
  model?: number;
  data?: {
    deepsleepduration?: number;
    lightsleepduration?: number;
    remsleepduration?: number;
    wakeupduration?: number;
    total_sleep_time?: number;
    total_timeinbed?: number;
    sleep_efficiency?: number;
    sleep_score?: number;
    hr_average?: number;
    hr_min?: number;
    rr_average?: number;
    breathing_disturbances_intensity?: number;
  };
}

export interface WithingsSleepSegment {
  startdate: number; // unix seconds
  enddate: number; // unix seconds
  state: number; // 0=awake, 1=light, 2=deep, 3=rem
}

export interface WithingsDailyActivity {
  date: string;
  steps?: number;
  distance?: number;
  elevation?: number;
  calories?: number;
  totalcalories?: number;
  hr_average?: number;
  hr_min?: number;
  hr_max?: number;
  soft?: number;
  moderate?: number;
  intense?: number;
}

// Withings `getworkouts` categories from the Withings OpenAPI reference.
// Category 128 marks "no activity" and is not a workout; unknown
// categories map to "other".
const WITHINGS_WORKOUT_CATEGORY_MAP: Record<number, string> = {
  1: "walking",
  2: "running",
  3: "hiking",
  4: "skating",
  5: "bmx",
  6: "cycling",
  7: "swimming",
  8: "surfing",
  9: "kitesurfing",
  10: "windsurfing",
  11: "bodyboarding",
  12: "tennis",
  13: "table_tennis",
  14: "squash",
  15: "badminton",
  16: "strength_training",
  17: "fitness",
  18: "elliptical",
  19: "pilates",
  20: "basketball",
  21: "soccer",
  22: "american_football",
  23: "rugby",
  24: "volleyball",
  25: "water_polo",
  26: "horseback_riding",
  27: "golf",
  28: "yoga",
  29: "dance",
  30: "boxing",
  31: "fencing",
  32: "wrestling",
  33: "martial_arts",
  34: "alpine_skiing",
  35: "snowboarding",
  36: "other",
  187: "rowing",
  188: "zumba",
  191: "baseball",
  192: "handball",
  193: "hockey",
  194: "ice_hockey",
  195: "rock_climbing",
  196: "ice_skating",
  272: "multisport",
  306: "indoor_walking",
  307: "treadmill",
  308: "indoor_cycling",
  455: "stand_up_paddleboarding",
  456: "padel",
  457: "gaming",
  490: "beach_volleyball",
  491: "stair_climbing",
  492: "skateboarding",
  493: "parkour",
  494: "kayaking",
  495: "canoeing",
  496: "sailing",
  497: "fishing",
  498: "trail_running",
  499: "snowshoeing",
  500: "paintball",
  501: "archery",
  502: "diving",
  503: "baseball_training",
  504: "biathlon",
  505: "bocce",
  506: "petanque",
  507: "paragliding",
  508: "frisbee",
  509: "skydiving",
  510: "pickleball",
  511: "cornhole",
  512: "dodgeball",
  513: "ultimate_frisbee",
  514: "teqball",
  515: "wheelchair",
  516: "wheelchair",
  517: "athletics",
  518: "track_cycling",
  519: "pentathlon",
  520: "sport_shooting",
  521: "triathlon",
  522: "diving",
  523: "mountain_biking",
  524: "gravel_cycling",
  525: "e_biking",
  526: "e_mountain_biking",
  527: "handcycling",
  528: "velomobile",
  529: "backcountry_skiing",
  530: "cross_country_skiing",
  531: "roller_skiing",
  532: "racquetball",
  534: "dance",
  535: "muay_thai",
  536: "taekwondo",
  537: "judo",
  538: "trampoline",
  539: "standing_frame",
  540: "seated_strength_training",
  541: "seated_cardio_training",
  542: "walking",
  543: "walking",
  544: "dance",
  545: "chores",
  546: "crossfit",
  547: "indoor_cycling",
  548: "cricket",
  549: "dance",
  550: "cardio_training",
  551: "meditation",
  552: "stretching",
  553: "chores",
  554: "chores",
  555: "public_speaking",
  556: "spikeball",
  557: "lacrosse",
  558: "walking",
  559: "walking",
  560: "breathing_exercise",
  561: "balance_training",
  562: "walking",
  563: "walking",
  564: "bowling",
  565: "laser_tag",
  566: "nordic_walking",
  567: "sumo_wrestling",
  568: "chores",
};

const WITHINGS_NO_ACTIVITY_CATEGORY = 128;

const WITHINGS_MEASURE_TYPE_MAP: Record<
  number,
  { seriesType: string; scale?: (value: number) => number }
> = {
  1: { seriesType: "weight" },
  4: { seriesType: "height", scale: (meters) => meters * 100 },
  5: { seriesType: "lean_body_mass" },
  6: { seriesType: "body_fat_percentage" },
  8: { seriesType: "body_fat_mass" },
  9: { seriesType: "blood_pressure_diastolic" },
  10: { seriesType: "blood_pressure_systolic" },
  11: { seriesType: "heart_rate" },
  54: { seriesType: "oxygen_saturation" },
  71: { seriesType: "body_temperature" },
  73: { seriesType: "skin_temperature" },
  76: { seriesType: "skeletal_muscle_mass" },
  77: { seriesType: "body_water_mass" },
  88: { seriesType: "bone_mass" },
  91: { seriesType: "withings_pulse_wave_velocity" },
  123: { seriesType: "vo2_max" },
  155: { seriesType: "cardiovascular_age" },
  227: { seriesType: "withings_metabolic_age" },
};

// Sleep v2 `get` states. 4 and 5 are sleep without stage detail; 15 is awake.
function mapWithingsSleepState(
  state: number,
): "awake" | "light" | "deep" | "rem" | "asleep" | null {
  switch (state) {
    case 0:
    case 15:
      return "awake";
    case 1:
      return "light";
    case 2:
      return "deep";
    case 3:
      return "rem";
    case 4:
    case 5:
      return "asleep";
    default:
      return null;
  }
}

export function parseWithingsTokenEnvelope(
  raw: unknown,
  operation: "token_exchange" | "token_refresh",
): OAuthTokenResponse {
  if (!raw || typeof raw !== "object") {
    throw new ProviderApiError({
      message: "Invalid Withings token response",
      operation,
      status: 502,
      retryable: true,
    });
  }
  const envelope = raw as WithingsEnvelope<OAuthTokenResponse>;
  if (envelope.status !== 0 || !envelope.body) {
    const httpStatus =
      envelope.status === WITHINGS_RATE_LIMIT_STATUS
        ? 429
        : WITHINGS_AUTH_ERROR_STATUSES.has(envelope.status)
          ? 401
          : 502;
    throw new ProviderApiError({
      message: `Withings ${operation} failed with status ${envelope.status}`,
      operation,
      status: httpStatus,
      retryable: httpStatus === 429 || httpStatus >= 500,
    });
  }
  return envelope.body;
}

async function postWithingsAction<T>(
  accessToken: string,
  endpoint: string,
  params: Record<string, string>,
): Promise<T> {
  const form = new URLSearchParams(params);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${WITHINGS_API_BASE}${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    if (!response.ok) {
      throw new ProviderApiError({
        message: `Withings API error (${response.status})`,
        operation: "api_request",
        status: response.status,
      });
    }
    const envelope = (await response.json()) as WithingsEnvelope<T>;
    if (envelope.status === WITHINGS_RATE_LIMIT_STATUS) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      throw new ProviderApiError({
        message: "Withings API rate limited (status 601)",
        operation: "api_request",
        status: 429,
        retryable: true,
      });
    }
    if (envelope.status !== 0) {
      const status = WITHINGS_AUTH_ERROR_STATUSES.has(envelope.status) ? 401 : 502;
      throw new ProviderApiError({
        message: `Withings API error status ${envelope.status}`,
        operation: "api_request",
        status,
        retryable: status >= 500,
      });
    }
    return (envelope.body ?? {}) as T;
  }
  throw new ProviderApiError({
    message: "Withings API request exhausted retries",
    operation: "api_request",
    status: 429,
    retryable: true,
  });
}

export function normalizeWithingsMeasureGroup(group: WithingsMeasureGroup): NormalizedDataPoint[] {
  // category 1 = real measurement; ignore user goals (category 2).
  if (group.category != null && group.category !== 1) return [];
  const recordedAt = group.date * 1000;
  const points: NormalizedDataPoint[] = [];

  for (const measure of group.measures ?? []) {
    const mapping = WITHINGS_MEASURE_TYPE_MAP[measure.type];
    if (!mapping) continue;
    const rawValue = measure.value * 10 ** measure.unit;
    const value = mapping.scale ? mapping.scale(rawValue) : rawValue;
    if (!Number.isFinite(value)) continue;
    points.push({
      seriesType: mapping.seriesType,
      recordedAt,
      value: Math.round(value * 1000) / 1000,
      externalId: `withings-meas-${group.grpid}:${measure.type}`,
      source: "withings",
      deviceModel: group.deviceid ?? undefined,
    });
  }

  return points;
}

export function normalizeWithingsWorkout(workout: WithingsWorkout): NormalizedEvent | null {
  if (workout.category === WITHINGS_NO_ACTIVITY_CATEGORY) return null;
  const startDatetime = workout.startdate * 1000;
  const endDatetime = workout.enddate * 1000;
  const durationSeconds = Math.max(workout.enddate - workout.startdate, 0);
  const data = workout.data ?? {};

  return {
    category: "workout",
    type: WITHINGS_WORKOUT_CATEGORY_MAP[workout.category] ?? "other",
    sourceName: "Withings",
    source: "withings",
    deviceModel: workout.deviceid ?? undefined,
    durationSeconds: durationSeconds || undefined,
    startDatetime,
    endDatetime,
    externalId: `withings-workout-${workout.id}`,
    energyBurned: data.calories,
    distance: data.distance,
    stepsCount: data.steps,
    totalElevationGain: data.elevation,
    heartRateAvg: data.hr_average,
    heartRateMin: data.hr_min,
    heartRateMax: data.hr_max,
    movingTimeSeconds: data.effduration,
  };
}

export function normalizeWithingsSleep(
  summary: WithingsSleepSummary,
  segments?: WithingsSleepSegment[],
): NormalizedEvent {
  const startDatetime = summary.startdate * 1000;
  const endDatetime = summary.enddate * 1000;
  const durationSeconds = Math.max(summary.enddate - summary.startdate, 0);
  const data = summary.data ?? {};

  const toMin = (sec?: number) =>
    sec != null && Number.isFinite(sec) ? Math.floor(sec / 60) : undefined;

  const stageList: Array<{ stage: string; startTime: number; endTime: number }> = [];
  for (const seg of segments ?? []) {
    const stage = mapWithingsSleepState(seg.state);
    if (!stage || seg.enddate <= seg.startdate) continue;
    const segStart = seg.startdate * 1000;
    const segEnd = seg.enddate * 1000;
    if (segEnd < startDatetime || segStart > endDatetime) continue;
    stageList.push({ stage, startTime: segStart, endTime: segEnd });
  }

  return {
    category: "sleep",
    type: "sleep_session",
    sourceName: "Withings",
    source: "withings",
    deviceType: "sleep_monitor",
    durationSeconds: durationSeconds || undefined,
    startDatetime,
    endDatetime,
    externalId: `withings-sleep-${summary.id ?? `${summary.startdate}-${summary.enddate}`}`,
    sleepTotalDurationMinutes: toMin(data.total_sleep_time),
    sleepTimeInBedMinutes: toMin(data.total_timeinbed) ?? Math.floor(durationSeconds / 60),
    // sleep_efficiency is a 0–1 ratio. sleep_score is a different measure.
    sleepEfficiencyScore:
      data.sleep_efficiency != null
        ? data.sleep_efficiency <= 1
          ? Math.round(data.sleep_efficiency * 100)
          : data.sleep_efficiency
        : undefined,
    sleepDeepMinutes: toMin(data.deepsleepduration),
    sleepLightMinutes: toMin(data.lightsleepduration),
    sleepRemMinutes: toMin(data.remsleepduration),
    sleepAwakeMinutes: toMin(data.wakeupduration),
    heartRateAvg: data.hr_average,
    heartRateMin: data.hr_min,
    sleepStages: stageList.length > 0 ? stageList : undefined,
  };
}

export function normalizeWithingsActivityDataPoints(
  activity: WithingsDailyActivity,
): NormalizedDataPoint[] {
  const recordedAt = Date.parse(`${activity.date}T00:00:00Z`);
  if (Number.isNaN(recordedAt)) return [];
  const points: NormalizedDataPoint[] = [];

  if (activity.steps != null) {
    points.push({
      seriesType: "steps",
      recordedAt,
      value: activity.steps,
      externalId: `withings-activity-${activity.date}:steps`,
      source: "withings",
    });
  }
  if (activity.distance != null) {
    points.push({
      seriesType: "distance",
      recordedAt,
      value: activity.distance,
      externalId: `withings-activity-${activity.date}:distance`,
      source: "withings",
    });
  }
  if (activity.calories != null) {
    points.push({
      seriesType: "active_energy",
      recordedAt,
      value: activity.calories,
      externalId: `withings-activity-${activity.date}:active_energy`,
      source: "withings",
    });
  }
  if (activity.totalcalories != null) {
    points.push({
      seriesType: "total_energy",
      recordedAt,
      value: activity.totalcalories,
      externalId: `withings-activity-${activity.date}:total_energy`,
      source: "withings",
    });
  }
  if (activity.hr_min != null) {
    points.push({
      seriesType: "resting_heart_rate",
      recordedAt,
      value: activity.hr_min,
      externalId: `withings-activity-${activity.date}:rhr`,
      source: "withings",
    });
  }
  const exerciseSec = (activity.moderate ?? 0) + (activity.intense ?? 0);
  if (exerciseSec > 0) {
    points.push({
      seriesType: "exercise_time",
      recordedAt,
      value: Math.round(exerciseSec / 60),
      externalId: `withings-activity-${activity.date}:exercise_time`,
      source: "withings",
    });
  }
  return points;
}

function toIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function withingsOAuthConfig(credentials: ProviderCredentials): OAuthProviderConfig {
  return {
    endpoints: {
      authorizeUrl: WITHINGS_AUTHORIZE_URL,
      tokenUrl: WITHINGS_TOKEN_URL,
      apiBaseUrl: WITHINGS_API_BASE,
    },
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    defaultScope: WITHINGS_DEFAULT_SCOPE,
    usePkce: false,
    authMethod: "body",
    extraTokenParams: {
      action: "requesttoken",
    },
    parseTokenResponse: parseWithingsTokenEnvelope,
  };
}

export const withingsProvider: ProviderAdapter = {
  name: "withings",
  oauthConfig: withingsOAuthConfig,
  getUserInfo: async (_accessToken, tokenResponse) => ({
    providerUserId:
      tokenResponse && "userid" in tokenResponse && tokenResponse.userid != null
        ? String(tokenResponse.userid)
        : null,
    username: null,
  }),
  fetchEvents: async (accessToken, startDate, endDate) => {
    const startYmd = toIsoDate(startDate);
    const endYmd = toIsoDate(endDate);
    const startSec = String(Math.floor(startDate / 1000));
    const endSec = String(Math.floor(endDate / 1000));

    const [workoutBody, sleepSummaryBody, sleepStagesBody] = await Promise.all([
      postWithingsAction<{ series?: WithingsWorkout[] }>(accessToken, "/v2/measure", {
        action: "getworkouts",
        startdateymd: startYmd,
        enddateymd: endYmd,
      }).catch(() => ({ series: [] })),
      postWithingsAction<{ series?: WithingsSleepSummary[] }>(accessToken, "/v2/sleep", {
        action: "getsummary",
        startdateymd: startYmd,
        enddateymd: endYmd,
      }).catch(() => ({ series: [] })),
      postWithingsAction<{ series?: WithingsSleepSegment[] }>(accessToken, "/v2/sleep", {
        action: "get",
        startdate: startSec,
        enddate: endSec,
      }).catch(() => ({ series: [] })),
    ]);

    const workouts = (workoutBody.series ?? [])
      .map(normalizeWithingsWorkout)
      .filter((event): event is NormalizedEvent => event !== null);
    const segments = sleepStagesBody.series ?? [];
    const sleeps = (sleepSummaryBody.series ?? []).map((s) => normalizeWithingsSleep(s, segments));
    return [...workouts, ...sleeps];
  },
  fetchDataPoints: async (accessToken, startDate, endDate) => {
    const startSec = String(Math.floor(startDate / 1000));
    const endSec = String(Math.floor(endDate / 1000));
    const startYmd = toIsoDate(startDate);
    const endYmd = toIsoDate(endDate);

    const [measBody, actBody] = await Promise.all([
      postWithingsAction<{ measuregrps?: WithingsMeasureGroup[] }>(accessToken, "/measure", {
        action: "getmeas",
        startdate: startSec,
        enddate: endSec,
      }).catch(() => ({ measuregrps: [] })),
      postWithingsAction<{ activities?: WithingsDailyActivity[] }>(accessToken, "/v2/measure", {
        action: "getactivity",
        startdateymd: startYmd,
        enddateymd: endYmd,
      }).catch(() => ({ activities: [] })),
    ]);

    return [
      ...(measBody.measuregrps ?? []).flatMap(normalizeWithingsMeasureGroup),
      ...(actBody.activities ?? []).flatMap(normalizeWithingsActivityDataPoints),
    ];
  },
  fetchDailySummaries: async (accessToken, startDate, endDate) => {
    const startYmd = toIsoDate(startDate);
    const endYmd = toIsoDate(endDate);
    const startSec = String(Math.floor(startDate / 1000));
    const endSec = String(Math.floor(endDate / 1000));

    const [actBody, sleepBody, measBody] = await Promise.all([
      postWithingsAction<{ activities?: WithingsDailyActivity[] }>(accessToken, "/v2/measure", {
        action: "getactivity",
        startdateymd: startYmd,
        enddateymd: endYmd,
      }).catch(() => ({ activities: [] })),
      postWithingsAction<{ series?: WithingsSleepSummary[] }>(accessToken, "/v2/sleep", {
        action: "getsummary",
        startdateymd: startYmd,
        enddateymd: endYmd,
      }).catch(() => ({ series: [] })),
      postWithingsAction<{ measuregrps?: WithingsMeasureGroup[] }>(accessToken, "/measure", {
        action: "getmeas",
        startdate: startSec,
        enddate: endSec,
      }).catch(() => ({ measuregrps: [] })),
    ]);

    const summaries: NormalizedDailySummary[] = [];

    for (const act of actBody.activities ?? []) {
      const activeSec = (act.moderate ?? 0) + (act.intense ?? 0);
      summaries.push({
        date: act.date,
        category: "activity",
        totalSteps: act.steps,
        totalDistance: act.distance,
        activeCalories: act.calories,
        totalCalories: act.totalcalories,
        avgHeartRate: act.hr_average,
        minHeartRate: act.hr_min,
        maxHeartRate: act.hr_max,
        activeMinutes: activeSec > 0 ? Math.round(activeSec / 60) : undefined,
      });
    }

    for (const s of sleepBody.series ?? []) {
      const normalized = normalizeWithingsSleep(s);
      const date =
        s.date ??
        new Date(normalized.endDatetime ?? normalized.startDatetime).toISOString().slice(0, 10);
      summaries.push({
        date,
        category: "sleep",
        sleepDurationMinutes: normalized.sleepTotalDurationMinutes,
        sleepEfficiency: normalized.sleepEfficiencyScore,
        deepSleepMinutes: normalized.sleepDeepMinutes,
        remSleepMinutes: normalized.sleepRemMinutes,
        lightSleepMinutes: normalized.sleepLightMinutes,
        awakeDuringMinutes: normalized.sleepAwakeMinutes,
        timeInBedMinutes: normalized.sleepTimeInBedMinutes,
      });
    }

    const bodyByDate = new Map<string, NormalizedDailySummary>();
    for (const group of measBody.measuregrps ?? []) {
      const pts = normalizeWithingsMeasureGroup(group);
      const date = new Date(group.date * 1000).toISOString().slice(0, 10);
      for (const p of pts) {
        if (
          p.seriesType !== "weight" &&
          p.seriesType !== "body_fat_percentage" &&
          p.seriesType !== "lean_body_mass" &&
          p.seriesType !== "body_temperature"
        ) {
          continue;
        }
        const cur = bodyByDate.get(date) ?? { date, category: "body" };
        if (p.seriesType === "weight") cur.weight = p.value;
        if (p.seriesType === "body_fat_percentage") cur.bodyFatPercentage = p.value;
        if (p.seriesType === "lean_body_mass") cur.leanBodyMass = p.value;
        if (p.seriesType === "body_temperature") cur.bodyTemperature = p.value;
        bodyByDate.set(date, cur);
      }
    }

    summaries.push(...bodyByDate.values());
    return summaries;
  },
};
