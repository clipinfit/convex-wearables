import type { ProviderName } from "./types.js";

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;

const SDK_PROVIDERS = new Set<ProviderName>(["apple", "google", "samsung"]);

export interface SleepFinalityInput {
  provider: ProviderName;
  /** Provider-specific state (e.g. Garmin `AUTO_TENTATIVE`/`AUTO_FINAL`, WHOOP `PENDING_SCORE`/`SCORED`, Google Health `processed`). */
  providerState?: string | null;
  /** Sleep end timestamp in unix ms. */
  endDatetime: number;
  /** Current wall-clock timestamp in unix ms (defaults to `Date.now()`). */
  now?: number;
  /** Optional timestamp of the provider's latest received data (steps, HR, workouts, or sleep). */
  latestProviderDataAt?: number;
}

/**
 * Determine whether a sleep session is considered final (no further updates
 * expected from the provider). Useful for deciding when morning sleep briefs
 * or recovery pipelines can treat a night as complete.
 */
export function isSleepSessionFinal(input: SleepFinalityInput): boolean {
  const now = input.now ?? Date.now();
  const state = input.providerState ?? undefined;

  if (SDK_PROVIDERS.has(input.provider)) {
    return true;
  }

  if (input.provider === "garmin") {
    if (state && !state.endsWith("_TENTATIVE")) {
      return true;
    }
    return now >= input.endDatetime + 12 * MS_PER_HOUR;
  }

  if (input.provider === "whoop") {
    if (state === "PENDING_SCORE") return false;
    if (state === "UNSCORABLE") return true;
    return now >= input.endDatetime + 6 * MS_PER_HOUR;
  }

  if (input.provider === ("google_health" as string)) {
    return state === "processed" || now >= input.endDatetime + 24 * MS_PER_HOUR;
  }

  if (input.latestProviderDataAt !== undefined) {
    return input.latestProviderDataAt >= input.endDatetime + 30 * MS_PER_MINUTE;
  }

  return now >= input.endDatetime + 6 * MS_PER_HOUR;
}

export interface NapInferenceSession {
  id: string;
  startDatetime: number;
  endDatetime: number;
  /** Asleep duration in minutes (falls back to `endDatetime - startDatetime`). */
  sleepTotalDurationMinutes?: number;
  /** Optional local UTC offset in minutes (e.g. `+120` for UTC+2). */
  utcOffsetMinutes?: number;
  /** Provider-supplied nap flag; when defined and `preserveExplicit` is true, kept as-is. */
  isNap?: boolean;
}

export interface NapInferenceOptions {
  /** Minimum asleep duration in minutes to count as a nap (default: 15). */
  minNapMinutes?: number;
  /** Maximum asleep duration in minutes (< max) to count as a nap (default: 180). */
  maxNapMinutes?: number;
  /** Minimum gap in minutes from a main sleep session when timezone is known (default: 60). */
  mergeGapMinutes?: number;
  /** Keep explicit provider-reported `isNap` values when present (default: true). */
  preserveExplicit?: boolean;
}

function localDayKey(timestampMs: number, offsetMinutes?: number): string {
  const shifted = timestampMs + (offsetMinutes ?? 0) * MS_PER_MINUTE;
  return new Date(shifted).toISOString().slice(0, 10);
}

function nextDayKey(dayIso: string): string {
  const ms = Date.parse(`${dayIso}T00:00:00Z`) + 24 * MS_PER_HOUR;
  return new Date(ms).toISOString().slice(0, 10);
}

function localStartHour(timestampMs: number, offsetMinutes: number): number {
  return new Date(timestampMs + offsetMinutes * MS_PER_MINUTE).getUTCHours();
}

function sessionGapMs(a: NapInferenceSession, b: NapInferenceSession): number {
  return Math.max(a.startDatetime - b.endDatetime, b.startDatetime - a.endDatetime, 0);
}

/**
 * Infer nap flags for sleep sessions from providers/SDKs that do not report `isNap`.
 *
 * A session is classified as a nap when:
 * - asleep duration is between `minNapMinutes` (15m) and `< maxNapMinutes` (180m);
 * - when timezone offset is known, it starts between 06:00 and 19:59 local time;
 * - it is not the longest (main) sleep of its wake day; and
 * - it is separated from its wake day's and the next day's main sleep by more than
 *   `mergeGapMinutes` (or 4 hours when timezone offset is unknown).
 */
export function inferNapFlags(
  sessions: NapInferenceSession[],
  options?: NapInferenceOptions,
): Map<string, boolean> {
  const minNapMin = options?.minNapMinutes ?? 15;
  const maxNapMin = options?.maxNapMinutes ?? 180;
  const mergeGapMs = (options?.mergeGapMinutes ?? 60) * MS_PER_MINUTE;
  const noZoneGapMs = Math.max(mergeGapMs, 4 * MS_PER_HOUR);
  const preserveExplicit = options?.preserveExplicit ?? true;

  const asleepMinutes = (session: NapInferenceSession): number =>
    session.sleepTotalDurationMinutes ??
    Math.max(0, Math.round((session.endDatetime - session.startDatetime) / MS_PER_MINUTE));

  const byDay = new Map<string, NapInferenceSession[]>();
  for (const session of sessions) {
    const day = localDayKey(session.endDatetime, session.utcOffsetMinutes);
    const list = byDay.get(day) ?? [];
    list.push(session);
    byDay.set(day, list);
  }

  const mains = new Map<string, NapInferenceSession>();
  for (const [day, group] of byDay) {
    const main = [...group].sort((a, b) => {
      const diff = asleepMinutes(b) - asleepMinutes(a);
      return diff !== 0 ? diff : a.startDatetime - b.startDatetime;
    })[0];
    if (main) mains.set(day, main);
  }

  const results = new Map<string, boolean>();
  for (const [day, group] of byDay) {
    const dayMain = mains.get(day);
    const nextMain = mains.get(nextDayKey(day));
    const nights = [dayMain, nextMain].filter(
      (item): item is NapInferenceSession => item !== undefined,
    );

    for (const session of group) {
      if (preserveExplicit && session.isNap !== undefined) {
        results.set(session.id, session.isNap);
        continue;
      }

      const asleep = asleepMinutes(session);
      const durationFits = asleep >= minNapMin && asleep < maxNapMin;
      const startHourFits =
        session.utcOffsetMinutes === undefined
          ? true
          : (() => {
              const hour = localStartHour(session.startDatetime, session.utcOffsetMinutes);
              return hour >= 6 && hour < 20;
            })();
      const gapLimit = session.utcOffsetMinutes !== undefined ? mergeGapMs : noZoneGapMs;
      const isNap =
        session !== dayMain &&
        durationFits &&
        startHourFits &&
        nights.every((night) => sessionGapMs(session, night) > gapLimit);

      results.set(session.id, isNap);
    }
  }

  return results;
}
