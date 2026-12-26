// How much of what a worker sends the model comes from the prompt cache (task: cache and memory, 25/12). Per turn, the
// `usage` of engine.result: fresh input, cache reads, cache writes. Hit % = read / (input + read + write).
// A miss: a turn that wrote to the cache much more than it added to the context, so it wrote what was there before
// again. The first turn of a session is one by definition (everything after the CLI's own prefix is written). Its
// cause, when hq can tell: start (a new session), compact (a compaction since the last turn), account (another account
// than the last turn: another cache), idle (the cache expired since the last turn, also when the session was resumed
// after it), resume (a new run of the same session before that); otherwise unknown. A Codex turn
// comes in the same keys (codex-process.ts); Codex reports no cache writes so far, so its turns have a hit % and no misses.
import type { ShiftRow } from './shifts.ts';
import type { Store } from './store.ts';
import { workerTask } from './permission-mode.ts';

export const MISS_TOKENS = 10_000;
/** When a turn did not say: what every worker's turn reported so far (25/12, 363 turns). Claude Code goes down to 5 minutes in overage. */
export const CACHE_TTL_MS = 60 * 60_000;
/** The cache counts from the turn's last request, a little before the turn's end, and a message takes a moment to start one. */
export const CACHE_MARGIN_MS = 60_000;

export type MissReason = 'start' | 'resume' | 'compact' | 'account' | 'idle' | 'unknown';

interface Prev { seq: number; ts: number; account: string | null; context_tokens: number | null; ttl_ms: number | null; cost_total: number | null }

const num = (u: Record<string, unknown>, k: string) => (typeof u[k] === 'number' ? u[k] as number : 0);

/** How long what a turn wrote to the cache lives, as its usage says: the last request's, else the whole turn's. Null = it wrote nothing, or does not say. */
export function ttlOf(u: Record<string, unknown>): number | null {
  const last = Array.isArray(u.iterations) ? u.iterations.at(-1) as Record<string, unknown> | undefined : undefined;
  for (const from of [last, u]) {
    const c = (from?.cache_creation ?? {}) as Record<string, unknown>;
    if (num(c, 'ephemeral_5m_input_tokens') > 0) return 5 * 60_000;
    if (num(c, 'ephemeral_1h_input_tokens') > 0) return 60 * 60_000;
  }
  return null;
}

/**
 * Record one turn's cache use; `seq` is the shift log's, so a replayed result is not counted twice. `ts` is when the turn
 * ended by the host's clock (a replay after an hq restart keeps it), `durationMs` how long it ran.
 */
export function recordTurn(store: Store, row: ShiftRow, seq: number, ts: number, durationMs: number | undefined, usage: unknown,
  context: number | null, costTotal?: number): void {
  if (!usage || typeof usage !== 'object') return;
  const u = usage as Record<string, unknown>;
  const input = num(u, 'input_tokens');
  const read = num(u, 'cache_read_input_tokens');
  const write = num(u, 'cache_creation_input_tokens');
  if (input + read + write === 0) return;
  const db = store.db;
  const [prev, before] = db.prepare(`SELECT seq, ts, account, context_tokens, ttl_ms, cost_total FROM turn_cache WHERE shift = ? AND seq < ? ORDER BY seq DESC LIMIT 2`)
    .all(row.id, seq) as Prev[];
  // A manual compaction is a turn of its own with no context (shifts.ts): its cost shows in the turn after it.
  const since = !prev ? 0 : prev.context_tokens == null && before ? before.seq : prev.seq;
  const compacted = () => !!db.prepare(`SELECT 1 FROM events WHERE identity = ? AND type = 'engine.compact'
    AND json_extract(data, '$.shift') = ? AND json_extract(data, '$.seq') > ? LIMIT 1`).get(row.identity, row.id, since);
  // No turn recorded and no context: the session's first turn. Also when it compacted midway, which sets the context before
  // its result. Otherwise a context and no turn here is a shift from before v46.
  const first = !prev && (row.context_tokens == null || compacted());
  const prevContext = prev ? prev.context_tokens : row.context_tokens;
  const added = context != null && prevContext != null ? Math.max(0, context - prevContext) : 0;
  const missed = first ? write >= MISS_TOKENS : write - added >= MISS_TOKENS;
  let miss: MissReason | null = null;
  if (missed && first) miss = 'start';
  else if (missed && prev) {
    const newRun = row.run_start_seq != null && prev.seq < row.run_start_seq;
    miss = (prev.account ?? '') !== (row.account ?? '') ? 'account'
      : compacted() ? 'compact'
        : ts - (durationMs ?? 0) - prev.ts >= (prev.ttl_ms ?? CACHE_TTL_MS) ? 'idle'
          : newRun ? 'resume' : 'unknown';
  } else if (missed) miss = 'unknown';
  db.prepare(`INSERT OR IGNORE INTO turn_cache (shift, seq, identity, task_id, account, ts, input_tokens, cache_read_input_tokens,
      cache_creation_input_tokens, context_tokens, miss, output_tokens, ttl_ms, cost_total, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    // A conversation after the task closed is not the task's work (permission-mode.ts modeStats). A task worker that a
    // message woke into a fresh shift works on its task, though that shift does not name it (#56).
    .run(row.id, seq, row.identity, row.kind === 'chat' ? null : row.task_id ?? workerTask(store, row.identity, null)?.id ?? null,
      row.account, ts, input, read, write, context, miss, num(u, 'output_tokens'), ttlOf(u) ?? prev?.ttl_ms ?? null,
      costTotal ?? null, costTotal == null ? null : turnCost(costTotal, prev && (row.run_start_seq == null || prev.seq >= row.run_start_seq) ? prev.cost_total : null));
}

/** costUsd is the run's running total: a turn costs the step from the run's previous turn. A new run counts from zero again. */
function turnCost(total: number, before: number | null): number {
  return before != null && total >= before ? total - before : total;
}

/** What a turn wrote to the cache again, for the mark on its reply; null = no miss. A session's first turn is not one to him. */
export function turnMiss(store: Store, shift: string, seq: number): { reason: MissReason; tokens: number } | null {
  return store.db.prepare(`SELECT miss AS reason, cache_creation_input_tokens AS tokens FROM turn_cache
    WHERE shift = ? AND seq = ? AND miss IS NOT NULL AND miss != 'start'`).get(shift, seq) as { reason: MissReason; tokens: number } | undefined ?? null;
}

/** What a shift's next turn reads from the cache, and until when a message still finds it there; null = it expired, or no turn of it was measured. */
export function cacheLeft(store: Store, row: Pick<ShiftRow, 'id' | 'context_tokens'>): { tokens: number; until: number } | null {
  const t = store.db.prepare('SELECT ts, ttl_ms FROM turn_cache WHERE shift = ? ORDER BY seq DESC LIMIT 1').get(row.id) as Pick<Prev, 'ts' | 'ttl_ms'> | undefined;
  if (!t || row.context_tokens == null) return null;
  const until = t.ts + (t.ttl_ms ?? CACHE_TTL_MS) - CACHE_MARGIN_MS;
  return until > store.now() ? { tokens: row.context_tokens, until } : null;
}

export interface CacheTotals { turns: number; input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number;
  hit_pct: number | null; misses: number }
export interface CacheMiss { shift: string; identity: string; seq: number; ts: number; cache_creation_input_tokens: number; reason: MissReason }

const pct = (read: number, all: number) => (all > 0 ? Math.round((1000 * read) / all) / 10 : null);

const SUMS = `COUNT(*) turns, SUM(input_tokens) input_tokens, SUM(cache_read_input_tokens) cache_read_input_tokens,
  SUM(cache_creation_input_tokens) cache_creation_input_tokens, SUM(miss IS NOT NULL) misses`;

type SumRow = Omit<CacheTotals, 'hit_pct'>;
const withPct = <T extends SumRow>(r: T): T & { hit_pct: number | null } =>
  ({ ...r, hit_pct: pct(r.cache_read_input_tokens, r.input_tokens + r.cache_read_input_tokens + r.cache_creation_input_tokens) });

/** Cache use since `since`, per worker and per shift (lowest hit % first), and the misses with their cause, newest first. */
export function cacheUse(store: Store, since: number, identity?: string | null): {
  total: CacheTotals; workers: (CacheTotals & { identity: string })[]; shifts: (CacheTotals & { shift: string; identity: string })[];
  reasons: Partial<Record<MissReason, number>>; misses: CacheMiss[];
} {
  const db = store.db;
  const where = `ts >= ?${identity ? ' AND identity = ?' : ''}`;
  const args = identity ? [since, identity] : [since];
  const total = withPct(db.prepare(`SELECT ${SUMS} FROM turn_cache WHERE ${where}`).get(...args) as SumRow);
  for (const k of ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'misses'] as const) total[k] ??= 0;
  const byHit = <T extends CacheTotals>(a: T, b: T) => (a.hit_pct ?? 101) - (b.hit_pct ?? 101);
  const workers = (db.prepare(`SELECT identity, ${SUMS} FROM turn_cache WHERE ${where} GROUP BY identity`).all(...args) as (SumRow & { identity: string })[])
    .map(withPct).sort(byHit);
  const shifts = (db.prepare(`SELECT shift, identity, ${SUMS} FROM turn_cache WHERE ${where} GROUP BY shift`).all(...args) as (SumRow & { shift: string; identity: string })[])
    .map(withPct).sort(byHit);
  const reasons = Object.fromEntries((db.prepare(`SELECT miss, COUNT(*) n FROM turn_cache WHERE ${where} AND miss IS NOT NULL GROUP BY miss`)
    .all(...args) as { miss: MissReason; n: number }[]).map((r) => [r.miss, r.n]));
  const misses = db.prepare(`SELECT shift, identity, seq, ts, cache_creation_input_tokens, miss AS reason FROM turn_cache
    WHERE ${where} AND miss IS NOT NULL ORDER BY ts DESC LIMIT 50`).all(...args) as CacheMiss[];
  return { total, workers, shifts, reasons, misses };
}
