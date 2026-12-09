// Kadence: how often an account posts, makes stories and sends notes.

export const KADENCE_WINDOWS = ["30d", "90d", "365d", "all"] as const;
export type KadenceWindow = (typeof KADENCE_WINDOWS)[number];
export const KADENCE_WINDOW_DAYS: Record<KadenceWindow, number | null> = { "30d": 30, "90d": 90, "365d": 365, all: null };
export const KADENCE_MAX_AGE_DAYS = 90;

export interface KadenceStat {
  count: number;
  perWeek: number | null; // null when the window has no length (nothing tracked yet)
  avgGapDays: number | null; // null with fewer than 2 items
  lastAt: string | null; // newest item in the window
}

export type KadenceKind = "posts" | "stories" | "notes";
export type Kadence = Record<KadenceWindow, Record<KadenceKind, KadenceStat>>;

const DAY = 86_400_000;

/**
 * One kind's stat for one window. `trackedFrom` clamps the window start: before it
 * PRM saw nothing, so counting those days would understate the rate.
 */
export function kadenceStat(dates: Date[], now: Date, windowDays: number | null, trackedFrom: Date | null): KadenceStat {
  let start = windowDays == null ? null : new Date(now.getTime() - windowDays * DAY);
  if (trackedFrom && (!start || trackedFrom > start)) start = trackedFrom;
  const inWindow = dates
    .filter((d) => (!start || d >= start) && d <= now)
    .sort((a, b) => a.getTime() - b.getTime());
  // "all" with no clamp runs from the first item.
  const from = start ?? inWindow[0] ?? null;
  const spanDays = from ? (now.getTime() - from.getTime()) / DAY : 0;
  const n = inWindow.length;
  return {
    count: n,
    perWeek: spanDays > 0 ? round(n / (spanDays / 7)) : null,
    avgGapDays: n >= 2 ? round((inWindow[n - 1].getTime() - inWindow[0].getTime()) / DAY / (n - 1)) : null,
    lastAt: n ? inWindow[n - 1].toISOString() : null,
  };
}

export function buildKadence(
  input: Record<KadenceKind, { dates: Date[]; trackedFrom: Date | null }>,
  now: Date,
): Kadence {
  const out = {} as Kadence;
  for (const w of KADENCE_WINDOWS) {
    out[w] = {} as Record<KadenceKind, KadenceStat>;
    for (const kind of ["posts", "stories", "notes"] as const) {
      out[w][kind] = kadenceStat(input[kind].dates, now, KADENCE_WINDOW_DAYS[w], input[kind].trackedFrom);
    }
  }
  return out;
}

function round(v: number): number {
  return Math.round(v * 10) / 10;
}
