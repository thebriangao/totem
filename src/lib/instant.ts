// Moments in time as the tools take them: the forms AI apps actually write,
// read the way the person means them.
//
//   2026-11-20T08:00:00Z, 2026-11-20T08:00-08:00, 2026-11-20T08:00:30.5+0530
//       an exact moment (seconds optional, any offset)
//   2026-11-20T08:00, 2026-11-20 08:00:15
//       a time on the person's own clock, in their WHOOP timezone
//
// zod's ISO datetime refused the first two common forms ("08:00" without
// seconds, and any time without an offset), and its JSON Schema carries a
// date regex of about 500 characters per field into tools/list. A plain
// string checked here costs a dozen characters and accepts what people send.
import { z } from "zod";
import { parseOffsetInstantMs } from "./dates.js";
import { wallClockIso } from "./timezone.js";

const SHAPE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(:\d{2}(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/i;
const HINT = "a time like 2026-11-20T08:00 (on your clock) or 2026-11-20T08:00-08:00";

function parseInstantMs(value: string, tz?: string): number | null {
  const m = SHAPE.exec(value.trim());
  if (!m) return null;
  const [, date, h, mi, seconds = "", zone] = m;
  if (Number(h) > 23) return null;
  const offset = zone?.toUpperCase() ?? wallClockIso(date!, Number(h), Number(mi), tz).slice(19);
  return parseOffsetInstantMs(`${date}T${h}:${mi}${seconds}${offset}`);
}

export const instantInput = (): z.ZodString =>
  z.string().refine((s) => parseInstantMs(s) !== null, { message: `Expected ${HINT}` });

/** The moment as a UTC ISO string. A time without an offset is read in `tz` (the WHOOP timezone). Throws on anything else. */
export function toInstant(value: string, tz?: string, field = "time"): string {
  const ms = parseInstantMs(value, tz);
  if (ms === null) throw new Error(`${field}: expected ${HINT}, not "${value}".`);
  return new Date(ms).toISOString();
}

/** toInstant for an optional input. */
export const toInstantOpt = (value: string | undefined, field: string, tz?: string): string | undefined =>
  value === undefined ? undefined : toInstant(value, tz, field);
