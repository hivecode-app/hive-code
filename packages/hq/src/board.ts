// Derived status (B.11): never stored, computed at read time from facts — live shift, last event,
// open ask, rate limit, task state. Precedence follows what he needs to see first.
import { hostname } from 'node:os';
import { STATUS_SYMBOL, type DerivedStatus, type Tone } from '@company/shared';
import type { Store } from './store.ts';
import type { IdentityRow } from './org.ts';
import { listIdentities } from './org.ts';
import type { ShiftRow } from './shifts.ts';
import { FALLBACK_TIME_ZONE, hhmm } from './timezone.ts';

export interface BoardEntry {
  id: string; name: string; title: string; symbol: string; team: string | null; team_kind: string | null; project: string | null;
  reports_to: string | null; lifecycle: string;
  /** Its team's tone (org.yaml), for a task worker its project's; null = none set, the app draws slate. */
  tone: Tone | null;
  status: DerivedStatus; status_symbol: string; blocked_on: string | null; live: boolean;
  /** Stuck: since when (ms), its last event or the last ping it answered; null otherwise. The app says "תקועה 40 דקות". */
  stuck_since: number | null;
  /** machine: where it runs, this machine's hostname or a node's name (nodes.ts). */
  shift: { id: string; state: string; started_at: number; last_event_at: number | null; in_turn: boolean; machine: string } | null;
  task: { id: number; ref: string | null; title: string; state: string } | null;
  /** The task it is on now (running, resting on a message, interrupted mid-way); null between tasks. */
  current_task: { id: number; ref: string | null; title: string; state: string } | null;
  /** Tasks handed to it that wait their turn (a standing worker takes one at a time). */
  queued: number;
  open_asks: number; queued_messages: number;
  /** When this status was derived and when the shift last proved alive — the board shows "updated X s ago" (bet 4). */
  derived_at: number; last_seen_at: number | null;
}

/** What the board reads of a shift: a row of every shift ever has 37 columns, read on every refresh (task 2331). */
type BoardShift = Pick<ShiftRow, 'id' | 'identity' | 'state' | 'started_at' | 'last_event_at' | 'in_turn' | 'machine'
  | 'rate_limited_until' | 'stuck_since' | 'last_ping_ok_at' | 'bg_tasks'>;

export function deriveStatus(i: IdentityRow, s: BoardShift | undefined, f: {
  openAsks: number; taskState: string | null; now: number; hadEarlierShift: boolean; unresponsiveAfterMs?: number; tz?: string; stuck?: { reason: string; at: number } | null;
}): { status: DerivedStatus; blocked_on: string | null; stuck_since?: number } {
  if (i.lifecycle === 'ephemeral' && f.taskState === 'done') return { status: 'done', blocked_on: null };
  if (f.openAsks > 0) return { status: 'waiting_for_you', blocked_on: null };
  if (s) {
    if (s.rate_limited_until && s.rate_limited_until > f.now) {
      return { status: 'blocked', blocked_on: `מכסה, חוזר ב-${hhmm(s.rate_limited_until, f.tz ?? FALLBACK_TIME_ZONE)}` };
    }
    // Stuck since its last sign of progress, not since the watchdog noticed (that is stuckAfterMs later).
    if (s.stuck_since) return { status: 'stuck', blocked_on: null, stuck_since: s.last_event_at ?? s.started_at };
    // Unresponsive ≠ dead (bet 4): claude stopped answering control pings. Shown as `warning` with the reason.
    const answered = Math.max(s.last_ping_ok_at ?? 0, s.started_at);
    if (s.state === 'live' && f.unresponsiveAfterMs && f.now - answered > f.unresponsiveAfterMs) {
      return { status: 'stuck', blocked_on: 'לא עונה', stuck_since: answered };
    }
    if (s.state === 'starting') return { status: f.hadEarlierShift ? 'restarting' : 'working', blocked_on: null };
    // Between turns but with background work of its own running (CI, a build): working, not "פנוי" (#175).
    if (s.in_turn || (s.bg_tasks ?? '[]') !== '[]') return { status: 'working', blocked_on: null };
    if (f.stuck) return { status: 'stuck', blocked_on: f.stuck.reason, stuck_since: f.stuck.at };
    // Live and idle: awake, answers right away (APP-SPEC §6.2 "פנוי"). Never "נח" while a shift is up.
    return { status: 'free', blocked_on: null };
  }
  if (f.taskState === 'parked' || f.taskState === 'needs_decision') return { status: 'blocked', blocked_on: 'מחכה להחלטה' };
  if (f.stuck) return { status: 'stuck', blocked_on: f.stuck.reason, stuck_since: f.stuck.at };
  return { status: 'resting', blocked_on: null };
}

export function board(store: Store, unresponsiveAfterMs?: number, tz?: string,
  tones: { teams: Map<string, Tone>; projects: Map<string, Tone> } = { teams: new Map(), projects: new Map() }): BoardEntry[] {
  const now = store.now();
  // Set-based, not per worker (task 2287): every task worker that ever ran stays an identity (1,600 on 19/11), and
  // seven queries per worker were 11,000 queries a board, read on every /api/board, /api/home and /api/tasks.
  const shifts = new Map<string, BoardShift[]>();
  for (const r of store.db.prepare(`SELECT id, identity, state, started_at, last_event_at, in_turn, machine, rate_limited_until, stuck_since,
    last_ping_ok_at, bg_tasks FROM shifts ORDER BY identity, shift_no DESC, started_at DESC`).all() as BoardShift[]) {
    const l = shifts.get(r.identity);
    if (!l) shifts.set(r.identity, [r]); else if (l.length < 2) l.push(r);
  }
  const counts = (sql: string) => new Map((store.db.prepare(sql).all() as { k: string; n: number }[]).map((r) => [r.k, r.n]));
  const asks = counts(`SELECT from_identity k, COUNT(*) n FROM asks WHERE state IN ('open','escalated') GROUP BY from_identity`);
  const queuedMsgs = counts(`SELECT to_identity k, COUNT(*) n FROM messages WHERE state = 'queued' GROUP BY to_identity`);
  const endedQ = store.db.prepare(`SELECT 1 FROM events WHERE type = 'shift.state' AND identity = ?
    AND json_extract(data, '$.state') IN ('ended', 'dead') LIMIT 1`);
  // Per worker: its task (running first, then the latest), what it is on now, how many wait for it, and whether one is stuck; as the
  // per-worker queries ordered them (running first, then updated_at DESC, then the row order).
  type T = { id: number; ref: string | null; title: string; state: string; identity: string; updated_at: number; started_at: number | null;
    stuck_reason: string | null; stuck_at: number | null };
  const byWorker = new Map<string, { task?: T; current?: T; queued: number; stuck?: { reason: string; at: number } }>();
  const first = (a: T | undefined, b: T) => !a || (b.state === 'running' ? 0 : 1) < (a.state === 'running' ? 0 : 1)
    || ((b.state === 'running') === (a.state === 'running') && b.updated_at > a.updated_at);
  for (const t of store.db.prepare(`SELECT id, ref, title, state, identity, updated_at, started_at, stuck_reason, stuck_at FROM tasks WHERE identity IS NOT NULL ORDER BY rowid`).all() as T[]) {
    let w = byWorker.get(t.identity);
    if (!w) byWorker.set(t.identity, w = { queued: 0 });
    if (first(w.task, t)) w.task = t;
    if ((t.state === 'running' || t.state === 'resting' || ((t.state === 'open' || t.state === 'interrupted') && t.started_at != null)) && first(w.current, t)) w.current = t;
    if (t.state === 'queued') w.queued++;
    if (t.stuck_reason != null && t.state !== 'done') w.stuck ??= { reason: t.stuck_reason, at: t.stuck_at! };
  }
  const here = hostname();
  const pick = (t: T | undefined) => (t ? { id: t.id, ref: t.ref, title: t.title, state: t.state } : undefined);
  return listIdentities(store).map((i) => {
    const [latest, older] = shifts.get(i.id) ?? [];
    const live = latest && (latest.state === 'starting' || latest.state === 'live') ? latest : undefined;
    // restarting (autorenew) = coming back: an earlier shift exists, or this same shift (resume) ended before.
    const hadEarlierShift = !!live && (older != null || endedQ.get(i.id) != null);
    const openAsks = asks.get(i.id) ?? 0;
    const w = byWorker.get(i.id);
    const task = pick(w?.task) as BoardEntry['task'] | undefined;
    const d = deriveStatus(i, live, { openAsks, taskState: task?.state ?? null, now, hadEarlierShift, unresponsiveAfterMs, tz, stuck: w?.stuck });
    return {
      id: i.id, name: i.name, title: i.title, symbol: i.symbol, team: i.team, team_kind: i.team_kind, project: i.project,
      reports_to: i.reports_to, lifecycle: i.lifecycle,
      tone: (i.team ? tones.teams.get(i.team) : undefined) ?? (i.project ? tones.projects.get(i.project) : undefined) ?? null,
      status: d.status, status_symbol: STATUS_SYMBOL[d.status], blocked_on: d.blocked_on, stuck_since: d.stuck_since ?? null,
      live: !!live,
      shift: latest ? { id: latest.id, state: latest.state, started_at: latest.started_at, last_event_at: latest.last_event_at, in_turn: latest.in_turn === 1, machine: !latest.machine || latest.machine === 'local' ? here : latest.machine } : null,
      task: task ?? null, current_task: (pick(w?.current) as BoardEntry['current_task'] | undefined) ?? null,
      queued: w?.queued ?? 0, open_asks: openAsks, queued_messages: queuedMsgs.get(i.id) ?? 0,
      derived_at: now, last_seen_at: latest ? Math.max(latest.last_ping_ok_at ?? 0, latest.last_event_at ?? 0) || null : null,
    };
  });
}
