// The memory limit of each worker on this machine, by the room there is, and no silent slowdown (issue #59). Every shift starts
// with MemoryHigh=4G (company-shift@.service): past it the kernel throttles the shift, without stopping it or telling anyone.
// On 25/12 a build beside its own Chrome stood 25 minutes that way, with 13GB free. Now, every 10 seconds:
//   limit  — a shift that nears 4GB may grow into the memory that is free over hq's reserve; when that is gone it grows no more,
//            and its limit follows what it frees back down to 4GB.
//   notice — a shift that is throttled anyway for NOTICE_AFTER_MS gets one message per incident, and shows in "משאבים".
// Why not only a higher number in the unit, with the slice's ceiling (65%) over all: measured, one hog that brings the slice to
// its ceiling throttles every shift in it (a neighbour's 15 seconds of work did not end in 60), so a hog has to meet its own
// limit first. The slice stays the ceiling over everything here, also while hq is down.
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { Hq } from './hq.ts';
import { LOCAL } from './nodes.ts';
import { memPressure } from './scheduler.ts';
import { shiftUnit, type ShiftRow } from './shifts.ts';

export const SWEEP_MS = 10_000;
/** MemoryHigh of company-shift@.service: what a shift starts with, and returns to. */
export const BASE_MB = 4096;
/** A shift that uses this much is about to need more than the base. */
const NEAR_MB = BASE_MB * 0.75;
/** Less room than this raises nobody. */
const MIN_ROOM_MB = 1024;
/** Part of the slice's ceiling that raises never hand out: what the other shifts grow into before the ceiling throttles them all. */
const NEIGHBOURS = 0.2;
/** Over what a shift holds when it may not grow: its kernel memory, so that holding still is not itself throttled. */
const SLACK_MB = 64;
/** `some avg60` of the shift's memory.pressure: part of the last minute something in it waited for memory. */
const THROTTLED_PCT = 20;
export const NOTICE_AFTER_MS = 60_000;
/** Calm this long ends the incident: a build that stalls on and off is one incident, not a message each time. */
export const CALM_AFTER_MS = 5 * 60_000;
const MB = 1024 ** 2;
const PREFIX = 'memory_limit.';

/** usedMb: anon + shmem, what the kernel cannot give back without swap. limitMb: null = `max`. psi60: null = no PSI here. */
export interface CgroupMem { usedMb: number; currentMb: number; limitMb: number | null; psi60: number | null }
export interface Throttled { shift: string; name: string; title: string | null; mem_mb: number; limit_mb: number | null; since_min: number }

/** since: this stretch over THROTTLED_PCT; null = calm now, from calmSince. told: the message of the incident went out. */
interface Incident { since: number | null; calmSince: number | null; told: boolean; usedMb: number; limitMb: number | null }

/** hq's own unit and the shifts' slice are siblings in app.slice. An hq that runs any other way (tests, a dev run) touches no shift. */
export function shiftsSlice(self = () => readFileSync('/proc/self/cgroup', 'utf8')): string | null {
  try {
    const m = /^0::(.*)\/agent-company-hq\.service$/m.exec(self());
    return m ? `/sys/fs/cgroup${m[1]}/app-shifts.slice` : null;
  } catch { return null; }
}

/** null = no such cgroup (it may go while it is read), or no memory controller in it. Any other failure throws: `loop.error`, and nothing is forgotten. */
export async function readCgroup(dir: string): Promise<CgroupMem | null> {
  try {
    const [high, current, stat, psi] = await Promise.all([
      readFile(`${dir}/memory.high`, 'utf8'), readFile(`${dir}/memory.current`, 'utf8'), readFile(`${dir}/memory.stat`, 'utf8'),
      readFile(`${dir}/memory.pressure`, 'utf8').catch(() => '')]);
    const bytes = (k: string) => Number(new RegExp(`^${k} (\\d+)$`, 'm').exec(stat)?.[1] ?? 0);
    const some = /^some .*\bavg60=([\d.]+)/m.exec(psi);
    return { usedMb: (bytes('anon') + bytes('shmem')) / MB, currentMb: Number(current) / MB,
      limitMb: high.trim() === 'max' ? null : Number(high) / MB, psi60: some ? Number(some[1]) : null };
  } catch (e) {
    if (['ENOENT', 'ENODEV'].includes((e as NodeJS.ErrnoException).code ?? '')) return null;
    throw e;
  }
}

const atLimit = (m: CgroupMem) => m.limitMb != null && m.currentMb >= m.limitMb * 0.95;

/** Needs more than the base: by what it holds, or (a build that reads many files) by page cache it stalls without. */
export const wantsMore = (m: CgroupMem): boolean => m.usedMb >= NEAR_MB
  || (m.limitMb != null && m.limitMb > BASE_MB ? m.currentMb > BASE_MB : atLimit(m) && (m.psi60 ?? 0) >= THROTTLED_PCT);

/**
 * What a shift's limit should be. `shareMb` is its part of the room, and the shares together are less than the room, so the shifts
 * cannot use up the reserve between two sweeps. With little room the limit only goes down, to what the shift holds: it cannot
 * grow, and it is not frozen for memory it already has (4GB at once stalled a 6GB process 90% of the time, its agent with it).
 */
export function nextLimit(m: CgroupMem, roomMb: number, shareMb: number): number {
  if (!wantsMore(m)) return BASE_MB;
  if (roomMb >= MIN_ROOM_MB) return Math.max(BASE_MB, Math.floor(m.usedMb + shareMb));
  return Math.min(m.limitMb ?? BASE_MB, Math.max(BASE_MB, Math.floor(m.usedMb + Math.max(SLACK_MB, shareMb))));
}

export class MemoryLimit {
  private hq: Hq;
  /** Where the shifts' cgroups are; null = not managed here. Replaced in tests. */
  slice: string | null = shiftsSlice();
  constructor(hq: Hq) { this.hq = hq; }

  private get store() { return this.hq.store; }

  async sweep(): Promise<void> {
    if (!this.slice) return;
    const shifts = this.hq.shifts.active().filter((s) => s.machine === LOCAL && s.kind !== 'foreign');
    const [slice, ...read] = await Promise.all([this.slice, ...shifts.map((s) => `${this.slice}/${s.unit ?? shiftUnit(s.id)}`)].map(readCgroup));
    const live = shifts.flatMap((s, i) => (read[i] ? [{ s, dir: `${this.slice}/${s.unit ?? shiftUnit(s.id)}`, m: read[i]! }] : []));
    await this.limits(live, this.room(slice ?? null));
    for (const { s, m } of live) this.notice(s, m);
    const keep = new Set(live.map(({ s }) => PREFIX + s.id));
    for (const { key } of this.incidents()) if (!keep.has(key)) this.forget(key);
  }

  /**
   * Free over hq's reserve, the leases' ceilings and what is kept for heavy runs, and under the slice's ceiling less the neighbours' part. Not memPressure's `stalled`: a throttled shift
   * is itself memory PSI of the whole machine, so it would hold back the very room that frees it.
   */
  private room(slice: CgroupMem | null): number {
    const mem = this.hq.scheduler.memInfo();
    const { scheduler } = this.hq;
    const free = mem.availableMb - memPressure(this.hq.cfg.capacity, mem).reserveMb - scheduler.heldMb() - scheduler.runsKeptMb(LOCAL);
    return slice?.limitMb == null ? 0 : Math.min(free, slice.limitMb * (1 - NEIGHBOURS) - slice.usedMb);
  }

  private async limits(live: { s: ShiftRow; dir: string; m: CgroupMem }[], roomMb: number): Promise<void> {
    const share = roomMb / (live.filter(({ m }) => wantsMore(m)).length + 1);
    await Promise.all(live.map(async ({ s, dir, m }) => {
      // Under the base or without a limit: someone set it by hand.
      if (m.limitMb == null || m.limitMb < BASE_MB) return;
      const to = nextLimit(m, roomMb, share);
      if ((to === BASE_MB ? m.limitMb === BASE_MB : Math.abs(to - m.limitMb) < SLACK_MB)) return;
      // Straight to the kernel, not `systemctl set-property`: that blocks the user's systemd while the kernel reclaims, and leaves
      // a drop-in behind. Async, for the same reason. A value systemd puts back is seen and raised again by the next sweep.
      try { await writeFile(`${dir}/memory.high`, `${to}M`); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.store.emit('loop.error', s.identity, { loop: 'memory-limit', shift: s.id, error: (e as Error).message });
        return;
      }
      if ((m.limitMb === BASE_MB) !== (to === BASE_MB)) this.store.emit('memory_limit.changed', s.identity, { shift: s.id, from_mb: m.limitMb, to_mb: to, used_mb: Math.round(m.usedMb) });
      m.limitMb = to;
    }));
  }

  private notice(s: ShiftRow, m: CgroupMem): void {
    const key = PREFIX + s.id;
    const now = this.store.now();
    const was = this.incident(key);
    const pct = m.psi60 ?? 0;
    const hot = pct >= THROTTLED_PCT;
    if (!was && !hot) return;
    const inc: Incident = { told: was?.told ?? false, since: hot ? (was?.since ?? now) : null, calmSince: hot ? null : (was?.calmSince ?? now),
      usedMb: Math.round(m.usedMb), limitMb: m.limitMb == null ? null : Math.round(m.limitMb) };
    if (inc.calmSince != null && now - inc.calmSince >= CALM_AFTER_MS) return this.forget(key);
    if (!inc.told && inc.since != null && now - inc.since >= NOTICE_AFTER_MS) {
      inc.told = true;
      this.hq.mailbox.tell({ msg_id: `memory-${s.id}-${inc.since}`, from: 'hq', to: s.identity, kind: 'system', priority: 'next', body: this.body(m, now - inc.since) });
      this.store.emit('memory_limit.throttled', s.identity, { shift: s.id, used_mb: inc.usedMb, limit_mb: inc.limitMb, psi60: pct });
    }
    this.store.setMeta(key, JSON.stringify(inc));
  }

  private body(m: CgroupMem, ms: number): string {
    const gb = (mb: number) => `${(mb / 1024).toFixed(1)}GB`;
    const why = atLimit(m) ? `התהליכים שלך מחזיקים ${gb(m.usedMb)} זיכרון, והמגבלה כרגע היא ${gb(m.limitMb!)}. אין בשרת מספיק מקום פנוי כדי להרים אותה.`
      : `הזיכרון בשרת או של כל העובדים יחד כמעט נגמר. התהליכים שלך מחזיקים ${gb(m.usedMb)}.`;
    const min = Math.round(ms / 60_000);
    return `העבודה שלך מואטת כבר ${min < 2 ? 'יותר מדקה' : `${min} דקות`} בגלל זיכרון. ${why} המערכת לא עוצרת תהליכים, רק מאטה אותם, ולכן בנייה או בדיקות יכולות להיראות תקועות.\n\n`
      + 'מה לעשות: לסגור דפדפן ותהליכים שהפעלת ולא צריך עכשיו. בנייה או בדיקות כבדות: לעצור ולהריץ דרך `company-run -- <הפקודה>`: הן מחכות לתור, ויש להן שם מגבלה משלהן.';
  }

  /** Who is slowed down now, for "משאבים". */
  throttled(): Throttled[] {
    const now = this.store.now();
    return this.incidents().flatMap(({ key, inc }) => {
      const s = this.hq.shifts.get(key.slice(PREFIX.length));
      if (!s || inc.since == null) return [];
      const title = s.task_id == null ? null : (this.store.db.prepare('SELECT title FROM tasks WHERE id = ?').get(s.task_id) as { title: string } | undefined)?.title ?? null;
      return [{ shift: s.id, name: this.hq.mailbox.label(s.identity), title, mem_mb: inc.usedMb, limit_mb: inc.limitMb, since_min: Math.round((now - inc.since) / 60_000) }];
    });
  }

  private incident(key: string): Incident | null {
    const v = this.store.getMeta(key);
    return v ? JSON.parse(v) as Incident : null;
  }

  private incidents(): { key: string; inc: Incident }[] {
    return (this.store.db.prepare(`SELECT key, value FROM meta WHERE key LIKE ?`).all(`${PREFIX}%`) as { key: string; value: string }[])
      .map((r) => ({ key: r.key, inc: JSON.parse(r.value) as Incident }));
  }

  private forget(key: string): void { this.store.db.prepare('DELETE FROM meta WHERE key = ?').run(key); }
}
