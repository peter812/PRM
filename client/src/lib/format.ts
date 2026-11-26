import { format } from "date-fns";

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Formats a date/timestamp as e.g. "Nov 25, 2026, 11:30 AM", returning fallback if missing or invalid.
 */
export function formatDateTime(
  value: Date | string | null | undefined,
  fallback = "—",
): string {
  const date = toValidDate(value);
  if (!date) return fallback;
  return date.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

/**
 * Formats a date/timestamp with seconds as "MMM d, yyyy HH:mm:ss", returning fallback if missing or invalid.
 */
export function formatTimestampWithSeconds(
  value: Date | string | null | undefined,
  fallback = "—",
): string {
  const date = toValidDate(value);
  if (!date) return fallback;
  return format(date, "MMM d, yyyy HH:mm:ss");
}

/**
 * Formats a millisecond duration as "Xm Ys" for >= 60s or "Xs" for < 60s. Negative values clamp to 0s.
 */
export function formatDurationMs(ms: number): string {
  const clamped = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSeconds = Math.floor(clamped / 1000);
  if (totalSeconds >= 60) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
  }
  return `${totalSeconds}s`;
}

/**
 * Formats the elapsed duration between two timestamps, returning fallback if either is missing or invalid.
 */
export function formatDurationBetween(
  start: string | Date | null | undefined,
  end: string | Date | null | undefined,
  fallback = "—",
): string {
  const startDate = toValidDate(start);
  const endDate = toValidDate(end);
  if (!startDate || !endDate) return fallback;
  return formatDurationMs(Math.max(0, endDate.getTime() - startDate.getTime()));
}
