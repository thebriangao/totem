import { z } from "zod";
import { zonedParts } from "./timezone.js";

const MIN_ISO_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_ISO_MS = Date.parse("9999-12-31T23:59:59.999Z");
const isoDate = z.iso.date();

/** The output schemas use four-digit UTC years. */
export function isIsoEpochMs(ms: number): boolean {
  return ms >= MIN_ISO_MS && ms <= MAX_ISO_MS;
}

/** Without an offset, Date.parse uses the host's timezone. */
export function parseOffsetInstantMs(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return null;
  if (!isoDate.safeParse(value.slice(0, 10)).success) return null;
  const ms = Date.parse(value);
  return isIsoEpochMs(ms) ? ms : null;
}

/** WHOOP epoch milliseconds or offset timestamp → canonical UTC with millisecond precision. */
export function isoInstant(value: unknown): string | null {
  if (typeof value === "number") return isIsoEpochMs(value) ? new Date(value).toISOString() : null;
  if (typeof value !== "string") return null;
  const ms = parseOffsetInstantMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

export function isoDay(d: Date = new Date()): string {
  // YYYY-MM-DD in the USER's timezone, not the server's. On a UTC host (Fly,
  // Docker) `d.getDate()` returns the UTC calendar day — a day ahead of the
  // user's local day during their evening, so "today" queries broke. zonedParts
  // resolves the calendar day in the configured WHOOP_TIMEZONE / profile TZ.
  const { year, month, day } = zonedParts(d);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function todayIso(): string {
  return isoDay(new Date());
}

export interface PgRange {
  start: string;
  end: string | null;
}

export function parsePgRange(s: string): PgRange {
  // Closed-end: "['2026-05-23T07:35:46.220Z','2026-05-23T15:35:33.560Z')"
  // Open-end:   "['2026-05-23T07:35:46.220Z',)"
  const closed = s.match(/^[\[\(]'([^']+)','([^']+)'[\]\)]$/);
  if (closed) return { start: closed[1]!, end: closed[2]! };
  const open = s.match(/^[\[\(]'([^']+)',\)?[\]\)]?$/);
  if (open) return { start: open[1]!, end: null };
  throw new Error(`Invalid PG range string: ${s}`);
}

export function rangeFromDays(days: number, now: Date = new Date()): { start: string; end: string } {
  const end = now;
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** Canonical timestamp form required by several undocumented Whoop write APIs. */
export function canonicalUtc(iso: string | number | Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid timestamp; expected an ISO-8601 datetime with an offset.");
  return date.toISOString();
}

/**
 * Refuse times in the future. WHOOP accepts future activities and sleeps, then
 * leaves an empty cycle on that date that no API can delete (SPEC.md §7).
 * A small allowance covers clock skew between this host and WHOOP.
 */
export function assertNotFuture(iso: string, what = "time", now: number = Date.now(), skewMs = 2 * 60_000): void {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new Error(`Invalid ${what}: ${iso}`);
  if (t > now + skewMs) throw new Error(`The ${what} ${iso} is in the future. WHOOP accepts future entries but then leaves an undeletable empty day behind, so totem refuses them.`);
}
