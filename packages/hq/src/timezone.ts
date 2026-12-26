// The company's one time zone: `timezone` in company/org.yaml (#121). Night mode, the home screen's morning,
// the hours hq writes in messages and the hours the app shows all read it from here, so moving him to another
// city is one line in org.yaml. Read live (cached by mtime): a merged change applies without a restart.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/** org.yaml without a valid `timezone` (the contract check refuses that, so only tests and broken files). */
export const FALLBACK_TIME_ZONE = 'UTC';

export function validTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const cache = new Map<string, { stamp: string; tz: string }>();

/** `timezone` from `<companyDir>/org.yaml`. */
export function readTimeZone(companyDir: string): string {
  const file = join(companyDir, 'org.yaml');
  try {
    if (!existsSync(file)) return FALLBACK_TIME_ZONE;
    const st = statSync(file);
    const stamp = `${st.mtimeMs}:${st.size}`;
    const hit = cache.get(file);
    if (hit?.stamp === stamp) return hit.tz;
    const raw = (parse(readFileSync(file, 'utf8')) as { timezone?: unknown } | null)?.timezone;
    const tz = validTimeZone(raw) ? raw : FALLBACK_TIME_ZONE;
    if (tz !== raw) console.warn(`[hq] ${file}: timezone ${JSON.stringify(raw)} is not an IANA zone; using ${FALLBACK_TIME_ZONE}`);
    cache.set(file, { stamp, tz });
    return tz;
  } catch (e) {
    console.warn(`[hq] ${file}: cannot read timezone (${(e as Error).message}); using ${FALLBACK_TIME_ZONE}`);
    return FALLBACK_TIME_ZONE;
  }
}

const formats = new Map<string, Intl.DateTimeFormat>();

/** Offset of `tz` from UTC at `ts`, in ms (DST-aware, through Intl). */
export function tzOffsetMs(ts: number, tz: string): number {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ts).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - Math.floor(ts / 1000) * 1000;
}

/** The instant whose wall clock in `tz` is `wall` (a wall-clock time written as if it were UTC). Uses the offset at the
 *  target, not at now: across a DST change the two differ by an hour. A time the spring change skips moves an hour on. */
export function wallToUtc(wall: number, tz: string): number {
  return wall - tzOffsetMs(wall - tzOffsetMs(wall, tz), tz);
}

/** The next time it is HH:MM in `tz`, after `now`. */
export function nextLocal(now: number, h: number, m: number, tz: string): number {
  const l = new Date(now + tzOffsetMs(now, tz));
  const at = (days: number) => wallToUtc(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() + days, h, m), tz);
  const t = at(0);
  return t > now ? t : at(1);
}

/** "07:05" in `tz`. */
export function hhmm(ts: number, tz: string): string {
  return new Intl.DateTimeFormat('he-IL', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ts);
}

const WEEKDAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];

/** "היום ב-14:59", "מחר ב-07:00", "יום ראשון 25/10 ב-14:59": a time ahead, in `tz`, as he says it. */
export function whenLocal(ts: number, now: number, tz: string): string {
  const local = (t: number) => new Date(t + tzOffsetMs(t, tz));
  const day = (t: number) => { const l = local(t); return Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate()); };
  const diff = Math.round((day(ts) - day(now)) / 86_400_000);
  const at = `ב-${hhmm(ts, tz)}`;
  if (diff === 0) return `היום ${at}`;
  if (diff === 1) return `מחר ${at}`;
  const l = local(ts);
  return `יום ${WEEKDAYS[l.getUTCDay()]} ${l.getUTCDate()}/${l.getUTCMonth() + 1} ${at}`;
}

/** One stretch of a zone's offset: `offset_min` from `from` (ms) until the next stretch. */
export interface OffsetFrom { from: number; offset_min: number }

/** Years of offsets the app gets around now, each way: every timestamp it shows (a chat from last winter, a wake next
 *  summer) falls inside. One before the window takes the first stretch's offset. */
const OFFSET_YEARS = 3;
/** The scan's step: no zone changes its offset twice within a week, so a week finds every change (a day costs 7×).
 *  Two changes inside one week would show as one, at the first, with the offset after the second. */
const STEP_MS = 7 * 86_400_000;
const offsetsCache = new Map<string, OffsetFrom[]>();

/** The offsets of `tz` from 1 January, OFFSET_YEARS before the year of `now`, to OFFSET_YEARS after it: the first stretch
 *  starts at the window, then one per change (daylight saving, or the zone's own history), to the second. */
export function offsetsAround(tz: string, now: number): OffsetFrom[] {
  const year = new Date(now).getUTCFullYear();
  const key = `${tz}:${year}`;
  const hit = offsetsCache.get(key);
  if (hit) return hit;
  const start = Date.UTC(year - OFFSET_YEARS, 0, 1), end = Date.UTC(year + OFFSET_YEARS, 0, 1);
  const min = (ms: number) => Math.round(ms / 60_000);
  const out: OffsetFrom[] = [{ from: start, offset_min: min(tzOffsetMs(start, tz)) }];
  for (let t = start; t < end; t += STEP_MS) {
    const a = tzOffsetMs(t, tz), b = tzOffsetMs(t + STEP_MS, tz);
    if (a === b) continue;
    // A change inside this week: the first second with the new offset.
    let lo = t, hi = t + STEP_MS;
    while (hi - lo > 1000) { const mid = lo + Math.floor((hi - lo) / 2000) * 1000; if (tzOffsetMs(mid, tz) === a) lo = mid; else hi = mid; }
    out.push({ from: hi, offset_min: min(b) });
  }
  offsetsCache.set(key, out);
  return out;
}

/** What the app gets in /api/org and /api/board: the zone, its offset now, and its offsets around now (the app has no
 *  tz database, and a time from before a daylight-saving change has another offset than now). */
export function clockOf(tz: string, now: number): { name: string; offset_min: number; offsets: OffsetFrom[] } {
  return { name: tz, offset_min: Math.round(tzOffsetMs(now, tz) / 60_000), offsets: offsetsAround(tz, now) };
}
