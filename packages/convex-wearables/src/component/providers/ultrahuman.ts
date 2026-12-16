/**
 * Ultrahuman Partnership API provider adapter — OAuth 2.0 and daily metrics pull.
 */

import { isProviderApiError, makeAuthenticatedRequest, makeDeregistrationRequest } from "./oauth";
import type {
  NormalizedDailySummary,
  NormalizedDataPoint,
  NormalizedEvent,
  OAuthProviderConfig,
  ProviderAdapter,
  ProviderCredentials,
  ProviderUserInfo,
} from "./types";

const ULTRAHUMAN_API_BASE = "https://partner.ultrahuman.com/api/partners/v1";
const ULTRAHUMAN_AUTHORIZE_URL = "https://auth.ultrahuman.com/authorise";
const ULTRAHUMAN_TOKEN_URL = "https://partner.ultrahuman.com/api/partners/oauth/token";
const ULTRAHUMAN_REVOKE_URL = "https://partner.ultrahuman.com/api/partners/oauth/revoke";
const ULTRAHUMAN_DEFAULT_SCOPE = "ring_data cgm_data profile";
const MAX_DAYS_PER_PULL = 31;

export interface UltrahumanMetricItem {
  type: string;
  object?: Record<string, unknown>;
  date?: string;
}

interface UltrahumanMetricsResponse {
  data?: {
    metric_data?: UltrahumanMetricItem[];
  };
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "object" && value !== null && "value" in value) {
    const inner = (value as { value?: unknown }).value;
    if (typeof inner === "number" && Number.isFinite(inner)) return inner;
  }
  return undefined;
}

function toMs(ts: unknown): number | undefined {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return undefined;
  return ts < 1e12 ? ts * 1000 : ts;
}

function mapUltrahumanSleepStage(raw: unknown): "deep" | "light" | "rem" | "awake" | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower.includes("deep")) return "deep";
  if (lower.includes("rem")) return "rem";
  if (lower.includes("light")) return "light";
  if (lower.includes("awake") || lower.includes("wake")) return "awake";
  return null;
}

export function normalizeUltrahumanSleep(
  item: UltrahumanMetricItem,
  dateIso: string,
): NormalizedEvent | null {
  if (item.type !== "sleep" || !item.object) return null;
  const obj = item.object;
  const startDatetime = toMs(obj.bedtime_start);
  const endDatetime = toMs(obj.bedtime_end);
  if (!startDatetime || !endDatetime || endDatetime <= startDatetime) return null;

  const durationSeconds = Math.round((endDatetime - startDatetime) / 1000);
  const totalSleepSec = asNumber(obj.total_sleep) ?? asNumber(obj.sleep_duration);
  const deepSec = asNumber(obj.deep_sleep);
  const lightSec = asNumber(obj.light_sleep);
  const remSec = asNumber(obj.rem_sleep);
  const awakeSec = asNumber(obj.awake_time);
  const efficiency = asNumber(obj.sleep_efficiency);

  // Parse granular sleep_graph intervals when present.
  let sleepStages: Array<{ stage: string; startTime: number; endTime: number }> | undefined;
  const graph = obj.sleep_graph;
  const graphEntries = Array.isArray(graph)
    ? graph
    : graph &&
        typeof graph === "object" &&
        "data" in graph &&
        Array.isArray((graph as { data?: unknown }).data)
      ? (graph as { data: unknown[] }).data
      : [];

  if (graphEntries.length > 0) {
    const merged: Array<{ stage: string; startTime: number; endTime: number }> = [];
    for (const rawEntry of graphEntries) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const entry = rawEntry as Record<string, unknown>;
      const stage = mapUltrahumanSleepStage(entry.type ?? entry.stage);
      const segStart = toMs(entry.start);
      const segEnd = toMs(entry.end);
      if (!stage || !segStart || !segEnd || segEnd <= segStart) continue;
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
    sourceName: "Ultrahuman",
    source: "ultrahuman",
    deviceModel: "Ultrahuman Ring Air",
    deviceType: "ring",
    durationSeconds,
    startDatetime,
    endDatetime,
    externalId: `ultrahuman-sleep-${dateIso}-${startDatetime}`,
    sleepTotalDurationMinutes:
      totalSleepSec !== undefined ? Math.floor(totalSleepSec / 60) : undefined,
    sleepTimeInBedMinutes: Math.floor(durationSeconds / 60),
    sleepEfficiencyScore: efficiency,
    sleepDeepMinutes: deepSec !== undefined ? Math.floor(deepSec / 60) : undefined,
    sleepLightMinutes: lightSec !== undefined ? Math.floor(lightSec / 60) : undefined,
    sleepRemMinutes: remSec !== undefined ? Math.floor(remSec / 60) : undefined,
    sleepAwakeMinutes: awakeSec !== undefined ? Math.floor(awakeSec / 60) : undefined,
    heartRateAvg: asNumber(obj.average_heart_rate),
    heartRateMin: asNumber(obj.lowest_heart_rate),
    sleepStages,
  };
}

export function normalizeUltrahumanMetricDataPoints(
  item: UltrahumanMetricItem,
  dateIso: string,
): NormalizedDataPoint[] {
  const obj = item.object;
  if (!obj) return [];
  const points: NormalizedDataPoint[] = [];
  const dayMs = Date.parse(`${dateIso}T00:00:00Z`);

  const pushSeriesSamples = (seriesType: string, keyPrefix: string) => {
    const values = Array.isArray(obj.values) ? obj.values : [];
    for (const raw of values) {
      if (!raw || typeof raw !== "object") continue;
      const sample = raw as { value?: unknown; timestamp?: unknown };
      const value = asNumber(sample.value);
      const recordedAt = toMs(sample.timestamp);
      if (value === undefined || !recordedAt) continue;
      points.push({
        seriesType,
        recordedAt,
        value,
        externalId: `ultrahuman-${keyPrefix}-${recordedAt}`,
        source: "ultrahuman",
        deviceType: "ring",
      });
    }
  };

  switch (item.type) {
    case "hr":
      pushSeriesSamples("heart_rate", "hr");
      break;
    case "hrv":
      // Ultrahuman reports RMSSD HRV.
      pushSeriesSamples("heart_rate_variability_rmssd", "hrv");
      break;
    case "avg_sleep_hrv": {
      const val = asNumber(obj.value);
      if (val !== undefined && !Number.isNaN(dayMs)) {
        points.push({
          seriesType: "heart_rate_variability_rmssd",
          recordedAt: toMs(obj.day_start_timestamp) ?? dayMs,
          value: val,
          externalId: `ultrahuman-sleep-hrv-${dateIso}`,
          source: "ultrahuman",
          deviceType: "ring",
        });
      }
      break;
    }
    case "night_rhr": {
      const val = asNumber(obj.avg) ?? asNumber(obj.value);
      if (val !== undefined && !Number.isNaN(dayMs)) {
        points.push({
          seriesType: "resting_heart_rate",
          recordedAt: toMs(obj.day_start_timestamp) ?? dayMs,
          value: val,
          externalId: `ultrahuman-rhr-${dateIso}`,
          source: "ultrahuman",
          deviceType: "ring",
        });
      }
      break;
    }
    case "temp":
      // Ultrahuman ring reports skin temperature.
      pushSeriesSamples("skin_temperature", "skin_temp");
      break;
    case "steps": {
      pushSeriesSamples("steps", "steps");
      const total = asNumber(obj.total);
      if (points.length === 0 && total !== undefined && !Number.isNaN(dayMs)) {
        points.push({
          seriesType: "steps",
          recordedAt: dayMs,
          value: total,
          externalId: `ultrahuman-steps-total-${dateIso}`,
          source: "ultrahuman",
          deviceType: "ring",
        });
      }
      break;
    }
    case "spo2":
      pushSeriesSamples("oxygen_saturation", "spo2");
      break;
    case "glucose":
      pushSeriesSamples("blood_glucose", "glucose");
      break;
    case "recovery_index": {
      const val = asNumber(obj.value);
      if (val !== undefined && !Number.isNaN(dayMs)) {
        points.push({
          seriesType: "recovery_score",
          recordedAt: dayMs,
          value: val,
          externalId: `ultrahuman-recovery-${dateIso}`,
          source: "ultrahuman",
          deviceType: "ring",
        });
      }
      break;
    }
    case "vo2_max": {
      const val = asNumber(obj.value);
      if (val !== undefined && !Number.isNaN(dayMs)) {
        points.push({
          seriesType: "vo2_max",
          recordedAt: dayMs,
          value: val,
          externalId: `ultrahuman-vo2max-${dateIso}`,
          source: "ultrahuman",
          deviceType: "ring",
        });
      }
      break;
    }
  }

  return points;
}

function listDatesInRange(startDate: number, endDate: number): string[] {
  const dates: string[] = [];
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
  for (let i = 0; i < MAX_DAYS_PER_PULL; i += 1) {
    const dayMs = endDayMs - i * 86_400_000;
    if (dayMs < startDayMs) break;
    dates.push(new Date(dayMs).toISOString().slice(0, 10));
  }
  return dates.reverse();
}

async function fetchUltrahumanMetricsRange(
  accessToken: string,
  startDate: number,
  endDate: number,
): Promise<Array<{ date: string; items: UltrahumanMetricItem[] }>> {
  const dates = listDatesInRange(startDate, endDate);
  const results: Array<{ date: string; items: UltrahumanMetricItem[] }> = [];

  for (const date of dates) {
    try {
      const response = await makeAuthenticatedRequest<UltrahumanMetricsResponse>(
        ULTRAHUMAN_API_BASE,
        "/user_data/metrics",
        accessToken,
        { params: { date } },
      );
      const items = response?.data?.metric_data ?? [];
      results.push({ date, items });
    } catch (error) {
      if (isProviderApiError(error) && (error.status === 401 || error.status === 403)) {
        throw error;
      }
      // Recoverable per-day gap (404/5xx) continues remaining days.
    }
  }

  return results;
}

export function ultrahumanOAuthConfig(credentials: ProviderCredentials): OAuthProviderConfig {
  return {
    endpoints: {
      authorizeUrl: ULTRAHUMAN_AUTHORIZE_URL,
      tokenUrl: ULTRAHUMAN_TOKEN_URL,
      apiBaseUrl: ULTRAHUMAN_API_BASE,
    },
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    defaultScope: ULTRAHUMAN_DEFAULT_SCOPE,
    usePkce: false,
    authMethod: "body",
  };
}

export async function getUltrahumanUserInfo(accessToken: string): Promise<ProviderUserInfo> {
  try {
    const profile = await makeAuthenticatedRequest<{
      user_id?: string | number;
      username?: string;
      email?: string;
    }>(ULTRAHUMAN_API_BASE, "/user_data/user_info", accessToken);
    return {
      providerUserId: profile.user_id != null ? String(profile.user_id) : null,
      username: profile.username ?? profile.email ?? null,
    };
  } catch {
    return { providerUserId: null, username: null };
  }
}

export const ultrahumanProvider: ProviderAdapter = {
  name: "ultrahuman",
  oauthConfig: ultrahumanOAuthConfig,
  getUserInfo: async (accessToken) => getUltrahumanUserInfo(accessToken),
  deregisterUser: async (accessToken, _providerUserId, credentials) => {
    const form: Record<string, string> = { token: accessToken };
    if (credentials?.clientId) form.client_id = credentials.clientId;
    if (credentials?.clientSecret) form.client_secret = credentials.clientSecret;
    await makeDeregistrationRequest({
      url: ULTRAHUMAN_REVOKE_URL,
      accessToken,
      method: "POST",
      form,
    });
  },
  fetchEvents: async (accessToken, startDate, endDate) => {
    const days = await fetchUltrahumanMetricsRange(accessToken, startDate, endDate);
    const events: NormalizedEvent[] = [];
    for (const day of days) {
      for (const item of day.items) {
        const sleep = normalizeUltrahumanSleep(item, day.date);
        if (sleep) events.push(sleep);
      }
    }
    return events;
  },
  fetchDataPoints: async (accessToken, startDate, endDate) => {
    const days = await fetchUltrahumanMetricsRange(accessToken, startDate, endDate);
    const points: NormalizedDataPoint[] = [];
    for (const day of days) {
      for (const item of day.items) {
        points.push(...normalizeUltrahumanMetricDataPoints(item, day.date));
      }
    }
    return points;
  },
  fetchDailySummaries: async (accessToken, startDate, endDate) => {
    const days = await fetchUltrahumanMetricsRange(accessToken, startDate, endDate);
    const summaries: NormalizedDailySummary[] = [];

    for (const day of days) {
      let totalSteps: number | undefined;
      let restingHeartRate: number | undefined;
      let hrvRmssd: number | undefined;
      let recoveryScore: number | undefined;

      for (const item of day.items) {
        if (item.type === "sleep") {
          const sleep = normalizeUltrahumanSleep(item, day.date);
          if (sleep) {
            summaries.push({
              date: day.date,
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
        } else if (item.type === "steps" && item.object) {
          totalSteps = asNumber(item.object.total) ?? totalSteps;
        } else if (item.type === "night_rhr" && item.object) {
          restingHeartRate = asNumber(item.object.avg) ?? asNumber(item.object.value);
        } else if (item.type === "avg_sleep_hrv" && item.object) {
          hrvRmssd = asNumber(item.object.value);
        } else if (item.type === "recovery_index" && item.object) {
          recoveryScore = asNumber(item.object.value);
        }
      }

      if (totalSteps !== undefined) {
        summaries.push({ date: day.date, category: "activity", totalSteps });
      }
      if (restingHeartRate !== undefined || hrvRmssd !== undefined || recoveryScore !== undefined) {
        summaries.push({
          date: day.date,
          category: "recovery",
          restingHeartRate,
          hrvRmssd,
          recoveryScore,
        });
      }
    }

    return summaries;
  },
};
