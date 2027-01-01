// hq's own event loop, frozen (#313): on 25/10 at 21:50 no event was written for 4 seconds, a host's reply lost to its
// own timeout, and two probes failed at 10 seconds. Nothing measured it. Now `monitorEventLoopDelay` does, and a
// freeze of STALL_MS or more is one `hq.event_loop_stall` event: how long, and what was running around it (the loops of
// `every()` and the API routes that began before it ended and had not finished before it began).
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type Database from 'better-sqlite3';

/** What check() reads: monitorEventLoopDelay's histogram (max in ns), or a test's (task 2292). */
type Delays = Pick<ReturnType<typeof monitorEventLoopDelay>, 'max' | 'reset'>;

/** A freeze this long is a stall: one second, well past a GC pause or a slow query, short of a 5s host timeout. */
export const STALL_MS = 1000;
/** How often the histogram is read. A stall is reported this soon after it ends. */
const CHECK_MS = 500;
/** What ran, kept for the report: enough for every loop and a burst of API calls. */
const RECENT_MAX = 64;
const SHOWN = 6;

/** Task 2287: the goal is no freeze over this, and a stall event starts at a second. The summary says how close we are. */
export const TARGET_MS = 200;
/** How often the summary (`hq.event_loop`) is written: a few rows an hour, not one per freeze. */
const SUMMARY_MS = 10 * 60_000;

/** A tick to time the freezes by: a freeze is how late it came. */
const TICK_MS = 50;

/** The loop over a window, ms: its worst delay, the 99th and 99.9th percentiles of the histogram's samples, the share
 *  of samples at TARGET_MS or more (`over_target_samples_pct`: one 26s freeze is one sample), and the time the loop
 *  was frozen past TARGET_MS, as ms and as a share of the window (`over_target_ms`, `over_target_time_pct`). */
export interface LoopSummary { window_ms: number; max: number; p99: number; p999: number; over_target_samples_pct: number; over_target_ms: number; over_target_time_pct: number }

/** From a histogram: the share (percent) of samples at TARGET_MS or more, read off its percentile map. */
export function overTargetPct(percentiles: Map<number, number>, targetNs = TARGET_MS * 1e6): number {
  let below = 0;
  for (const [p, v] of [...percentiles].sort((a, b) => a[0] - b[0])) {
    if (v >= targetNs) return Math.round((100 - below) * 1000) / 1000;
    below = p;
  }
  return 0;
}

/** The time the loop is frozen past TARGET_MS from now on, until the returned function is called: it stops the clock and answers in ms. */
export function watchFreezes(): () => number {
  let last = performance.now(), frozen = 0;
  const look = () => {
    const now = performance.now(), late = now - last - TICK_MS;
    last = now;
    if (late >= TARGET_MS) frozen += late;
  };
  const t = setInterval(look, TICK_MS);
  t.unref();
  // The last look too: what waited on the freeze may run before the interval does.
  return () => { clearInterval(t); look(); return Math.round(frozen); };
}

interface Activity { what: string; start: number; end: number | null }
export interface StallReport {
  ms: number;
  /** Overlapping the stall: the finished ones first (the likely cause is among them), longest first. `ms` is wall time
   *  (an async loop's includes its waits); `open`: still running, e.g. a loop awaiting a host. */
  ran: { what: string; ms: number; open: boolean }[];
  /** What held the loop (most stalls had no long loop or route beside them). `cpu_ms`: the main thread's own work since the
   *  check before the last, so up to a second from before the stall too; the rest it waited, for the disk or for a processor. `db_ms`: in statements
   *  of hq.db, and the longest of them in `sql`, summed by their text. */
  cpu_ms: number; db_ms: number; sql: { sql: string; ms: number; n: number }[];
  /** Handles alive in hq at the report (Timeout, TCPSocketWrap, …): process.getActiveResourcesInfo(), counted. */
  resources: Record<string, number>;
}

type Took = (sql: string, ms: number) => void;
const timed = new WeakMap<Database.Database, Took>();
let patched = false;
/** Every statement of `db` run by all, get or run says how long it held the loop. One patch of the driver's Statement, for the
 *  connections that asked: wrapping each prepared statement would cost at every one of hq's prepares. */
export function timeStatements(db: Database.Database, took: Took): void {
  timed.set(db, took);
  if (patched) return;
  patched = true;
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1')) as Record<string, (...a: unknown[]) => unknown>;
  for (const m of ['all', 'get', 'run']) {
    const real = proto[m]!;
    proto[m] = function (this: Database.Statement, ...a: unknown[]) {
      const t = timed.get(this.database);
      if (!t) return real.apply(this, a);
      const start = performance.now();
      try { return real.apply(this, a); } finally { t(this.source, performance.now() - start); }
    };
  }
}

const SQL_SHOWN = 4;
type Sums = Map<string, { ms: number; n: number }>;
/** The main thread's own work in µs; of the whole process on a Node from before 22.19, which can't tell them apart. */
const cpuUs = () => { const c = process.threadCpuUsage?.() ?? process.cpuUsage(); return c.user + c.system; };

export class LoopWatch {
  /** Since the last check, and between the two before it: a check that runs right after a stall may not see it in the histogram yet,
   *  and the next one reports it. */
  private took: Sums = new Map();
  private tookWas: Sums = new Map();
  private cpu = cpuUs();
  private cpuWas = this.cpu;
  private h: Delays | null = null;
  private real: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private recent: Activity[] = [];
  private readonly report: (r: StallReport) => void;
  private readonly stallMs: number;
  private readonly checkMs: number;
  private readonly onBegin: ((what: string) => void) | null;
  private readonly now: () => number;
  private win: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private winTimer: NodeJS.Timeout | null = null;
  private winStart = 0;
  private tick: NodeJS.Timeout | null = null;
  private frozenMs = 0;
  private readonly summary: ((s: LoopSummary) => void) | null;

  /** `delays` and `now` replace the event loop's histogram and performance.now(): a test sets the stall, and calls check(). */
  constructor(report: (r: StallReport) => void, opts: { stallMs?: number; checkMs?: number; onBegin?: (what: string) => void;
    summary?: (s: LoopSummary) => void; delays?: Delays; now?: () => number } = {}) {
    this.report = report;
    this.summary = opts.summary ?? null;
    this.h = opts.delays ?? null;
    this.now = opts.now ?? (() => performance.now());
    this.onBegin = opts.onBegin ?? null;
    this.stallMs = opts.stallMs ?? STALL_MS;
    this.checkMs = opts.checkMs ?? CHECK_MS;
  }

  /** A statement of hq.db ended (timeStatements). */
  statement(sql: string, ms: number): void {
    const t = this.took.get(sql);
    if (t) { t.ms += ms; t.n++; } else this.took.set(sql, { ms, n: 1 });
  }

  private nextWindow(): void {
    this.tookWas = this.took; this.took = new Map();
    this.cpuWas = this.cpu; this.cpu = cpuUs();
  }

  /** What ran on the main thread since the check before the last. */
  private held(): Pick<StallReport, 'cpu_ms' | 'db_ms' | 'sql'> {
    const us = cpuUs() - this.cpuWas;
    const all: Sums = new Map(this.tookWas);
    for (const [q, t] of this.took) { const w = all.get(q); all.set(q, w ? { ms: w.ms + t.ms, n: w.n + t.n } : t); }
    let db = 0;
    for (const t of all.values()) db += t.ms;
    const sql = [...all].sort((a, b) => b[1].ms - a[1].ms).slice(0, SQL_SHOWN).filter(([, t]) => t.ms >= 50)
      .map(([q, t]) => ({ sql: q.replace(/\s+/g, ' ').trim().slice(0, 160), ms: Math.round(t.ms), n: t.n }));
    // Told once: neither window is part of the next stall.
    this.nextWindow(); this.nextWindow();
    return { cpu_ms: Math.round(us / 1000), db_ms: Math.round(db), sql };
  }

  /** Marks the start of `what`; call the returned function when it ends. Cheap enough for every API call. */
  begin(what: string): () => void {
    const a: Activity = { what, start: this.now(), end: null };
    this.onBegin?.(what);
    this.recent.push(a);
    if (this.recent.length > RECENT_MAX) {
      // Finished ones go first; an open one (a loop awaiting) stays, it may be the one a stall lands on.
      const i = this.recent.findIndex((x) => x.end !== null);
      this.recent.splice(i < 0 ? 0 : i, 1);
    }
    return () => { a.end = this.now(); };
  }

  start(): void {
    if (this.timer) return;
    if (!this.h) {
      this.real = monitorEventLoopDelay({ resolution: 20 });
      this.real.enable();
      this.h = this.real;
    }
    this.nextWindow(); this.nextWindow();
    this.timer = setInterval(() => this.check(), this.checkMs);
    this.timer.unref();
    if (this.summary) {
      this.win = monitorEventLoopDelay({ resolution: 20 });
      this.win.enable();
      this.winStart = performance.now();
      this.winTimer = setInterval(() => this.summarize(), SUMMARY_MS);
      this.winTimer.unref();
      let last = performance.now();
      this.tick = setInterval(() => {
        const now = performance.now();
        const late = now - last - TICK_MS;
        last = now;
        if (late >= TARGET_MS) this.frozenMs += late;
      }, TICK_MS);
      this.tick.unref();
    }
  }

  /** The window's summary, then a new window. */
  summarize(): void {
    const h = this.win;
    if (!h || !h.count) return;
    const ms = (ns: number) => Math.round(ns / 1e6);
    const window = performance.now() - this.winStart;
    const s: LoopSummary = { window_ms: Math.round(window), max: ms(h.max), p99: ms(h.percentile(99)), p999: ms(h.percentile(99.9)),
      over_target_samples_pct: overTargetPct(h.percentiles), over_target_ms: Math.round(this.frozenMs),
      over_target_time_pct: Math.round((this.frozenMs / window) * 100_000) / 1000 };
    h.reset();
    this.frozenMs = 0;
    this.winStart = performance.now();
    try { this.summary?.(s); } catch { /* store closed (hq stopping) */ }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.winTimer) clearInterval(this.winTimer);
    this.winTimer = null;
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    this.win?.disable();
    this.win = null;
    if (this.real) { this.real.disable(); this.real = null; this.h = null; }
  }

  /** How many delays the real histogram has measured: it measures none in its first interval, so a block then is lost. */
  get samples(): number { return this.real?.count ?? 0; }

  /** Reads the delays once: a stall of stallMs or more is reported. Runs every checkMs once started. */
  check(): void {
    const h = this.h;
    if (!h) return;
    const ms = Math.round(h.max / 1e6);
    if (ms < this.stallMs) { this.nextWindow(); return; }
    // Only after a stall: a reset also forgets when the histogram's own timer last ran, so the delay it measures next
    // (a stall that ends right then) is not recorded. Resetting on every check lost every stall the check ran just before.
    h.reset();
    const now = this.now();
    const from = now - ms - this.checkMs; // the stall ended before this check, at most one interval ago
    const to = now - this.checkMs; // the stall's end, at the earliest: what began after it is not a suspect
    const ran = this.recent
      .filter((a) => a.start <= to && (a.end === null || a.end >= from))
      .map((a) => ({ what: a.what, ms: Math.round((a.end ?? now) - a.start), open: a.end === null }))
      .sort((a, b) => Number(a.open) - Number(b.open) || b.ms - a.ms)
      .slice(0, SHOWN);
    const resources: Record<string, number> = {};
    for (const r of process.getActiveResourcesInfo()) resources[r] = (resources[r] ?? 0) + 1;
    try { this.report({ ms, ...this.held(), ran, resources }); } catch { /* store closed (hq stopping) */ }
  }
}
