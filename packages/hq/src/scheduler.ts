import { setupMayRun } from './onboarding.ts';
// The scheduler is code, not an LLM (A.2(8), B.5, B.16). It:
//  - fills every free work slot from the queue immediately, in B.16 order, with no quota-percentage gate;
//  - counts a lead idle with no task outside the work slots, and rests it when a task waits for a slot (#128);
//  - escalates unanswered blocking asks to the manager (A.4: 10 min by day, immediately at night);
//  - lets night.ts (B.16) scope the queue, add the night note and measure empty slots after every fill.
import { loadNames, AUTO_MODE_MIN_VERSION, ENGINE_ROOT as ENGINE, g, OWNER, pre } from '@company/shared';
import { capacityFor, type HqConfig } from './config.ts';
import type { Store } from './store.ts';
import { pendingFor, waitingLine, type Mailbox } from './mailbox.ts';
import { lastHandoff } from './finished-brief.ts';
import { MODEL_FRESH, ShiftBusyError, type ShiftManager, type ShiftRow } from './shifts.ts';
import { ensureRuntimeIdentity, getIdentity, isStandingWorker, projectLead, taskWorkerName } from './org.ts';
import { HELPER_TEAM, LAST_HANDOFF, stepList, taskSteps } from './system-prompt.ts';
import { loadInfo, memInfoMb, type MemInfo } from './proc.ts';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { areaOwnerOf, BaseFetchFailed, NOT_LINKED, WORKTREE_MISSING, noWorkers, readCharter, Workspaces, WORKTREES_DOC, type CloseResult } from './workspace.ts';
import { codexOf } from './codex-quota.ts';
import { SUSPENDED, Suspensions } from './suspend.ts';
import { markStuck, type PermissionMode } from './permission-mode.ts';
import { checksNote, type Found } from './task-proof.ts';
import { noteOf } from './op-notes.ts';
import { LOCAL, NEEDS_LOCAL, NodeUnreachable, TASK_TMP_TIMEOUT_MS, nodeCanHost, PORTABLE_AWAY_MS, nodeToggle, RemoteWorkspaces, type Nodes, type RemoteNode } from './nodes.ts';
import type { TaskTmpResult } from '../../../scripts/disk-clean.mjs';
import type { SweepInput, WorktreeSweep } from './leftovers-gc.ts';
import { execFile } from './spawner.ts';
import { fileURLToPath } from 'node:url';

export interface TaskRow {
  id: number; ref: string | null; project: string | null; title: string; body: string; source: string; state: string;
  labels: string; priority: number; night_weight: number; worktree: string | null; carried_over: number;
  identity: string | null; shift_id: string | null; created_at: number; updated_at: number; started_at: number | null;
  /** One line in his words on what it did, written when it closed (status done / close_team); null = none given. */
  summary?: string | null; for_owner?: number; owner_done_at?: number | null;
  /** "מה לבדוק" (awaiting.ts): deploy | check | verify, with one line in his words; null = nothing waits. */
  awaiting?: string | null; awaiting_note?: string | null; awaiting_at?: number | null; pr?: string | null;
  /** Where its worktree and shifts are (nodes.ts): 'local' or a node's name; null = not placed yet. */
  machine?: string | null;
  /** Of a Claude task worker, from its first launch (permission-mode.ts). */
  permission_mode?: PermissionMode | null; stuck_reason?: string | null; stuck_at?: number | null;
}

/** Every column of tasks but `body`. */
const TASK_LIST_COLUMNS = `id, ref, project, title, source, state, labels, priority, night_weight, worktree, carried_over, identity, shift_id,
  created_at, updated_at, started_at, summary, awaiting, awaiting_note, awaiting_at, pr, machine, for_owner, owner_done_at, pr_repo`;

export interface NewTask {
  ref?: string; project?: string; title: string; body?: string; source?: 'store' | 'github'; state?: string;
  for_owner?: boolean; labels?: string[]; priority?: number; night_weight?: number; worktree?: string; identity?: string;
  permission_mode?: PermissionMode;
}

const runsReason = (min: number): string => `התור לבדיקות ולבניות ארוך, כ-${min} דקות`;

/** A shift this young is still growing to its working size. */
const RAMP_MS = 2 * 60_000;

/**
 * B.5: the slots follow the memory that is free now (MemAvailable already has every live shift, resident and idle lead
 * in it): free = floor((available − reserve − heldMb) / workerMb). `heldMb` is what is free now and already promised: to the
 * running shifts (growthMb), to the company-run leases (leases.ts heldMb) and to the heavy runs that did not ask yet
 * (runsKeptMb). maxSlots is only a safety stop.
 */
export function capacity(cfg: HqConfig, mem: MemInfo, running: number, heldMb = 0) {
  const { workerMb, maxSlots } = cfg.capacity;
  const { reserveMb, stalled } = memPressure(cfg.capacity, mem);
  const byAvailable = stalled ? 0 : Math.max(0, Math.floor((mem.availableMb - reserveMb - heldMb) / workerMb));
  const free = Math.max(0, Math.min(maxSlots - running, byAvailable));
  const total = Math.min(maxSlots, running + free);
  return { total, running, free };
}

/**
 * What the running shifts may still take of the memory that is free now, all together: they do not peak at one moment, so it
 * is one shared margin and not a peak for each. It is at least burstMb, also before the first starts, and more when these
 * shifts held more lately (`peakMb`, resources.ts shiftsMb) than they do now: what they needed once they may need again. A young shift counts for
 * what it did not take yet of workerMb.
 */
export function growthMb(cap: Pick<HqConfig['capacity'], 'workerMb' | 'burstMb'>, shifts: { usedMb?: number; young: boolean }[], peakMb = 0): number {
  const used = shifts.reduce((n, s) => n + (s.usedMb ?? 0), 0);
  return Math.max(cap.burstMb, peakMb - used) + shifts.reduce((n, s) => n + (s.young ? Math.max(0, cap.workerMb - (s.usedMb ?? 0)) : 0), 0);
}

/** Memory is free for one more shift, and it waits only because that memory is kept for what already runs. */
export function keptForOthers(cfg: HqConfig, slots: { availableMb: number; heldMb?: number; memWhy?: string }): boolean {
  return !slots.memWhy && !!slots.heldMb && slots.availableMb - cfg.capacity.reserveMb >= cfg.capacity.workerMb;
}

/**
 * How many may start now by CPU: the load average is a minute late, so each shift of the last RAMP_MS counts as cpuWork cores
 * on top of it. One may always start when none just did; over maxLoad the caller starts nothing.
 */
export function startRoom(cpuWork: number, maxLoad: number, load: { load1: number; cpus: number }, young: number): number {
  if (!(load.cpus > 0)) return Infinity;
  return Math.max(young ? 0 : 1, Math.floor((maxLoad * load.cpus - load.load1) / cpuWork) - young);
}

/**
 * Task 1547: what the memory says beyond MemAvailable, for a new shift here and a lease here (leases.ts). On 08/11 at 07:12
 * hq froze for 65 seconds with 0.4GB free, swap 4070 of 4095MB, 15 shifts and three unreserved builds (`go vet` and two
 * links of a Go test, 0.5–0.75GB each); at 01:50 the same, at load 107.
 *  - `stalled`: memory PSI `some avg10` at or over psiMaxPct (10). PSI is the kernel's own measure of time lost waiting for
 *    memory, so it sees thrashing that MemAvailable does not (page cache counted as free while it is being re-read). On a
 *    calm main server it is under 1; 10 means a tenth of every second some task is stuck on memory, which is where the API slows.
 *  - swap free under swapLowMb (512) while memory already stalls a little (PSI at least swapPsiPct, 1): swap is what absorbed
 *    a build's spike, and with it full the next spike lands on RAM and then on hq. The reserve grows by swapLowExtraMb (2048),
 *    the size of the burst that froze it (three builds together). Full swap alone is not pressure: cold pages sit there for
 *    days (one main server: 4GB full with 7–9GB available and PSI 0), and the extra reserve would be on for good, starving builds.
 *    A machine that does not report PSI gets the extra reserve on swap alone.
 * A machine that reports neither (a node's poll, an old kernel) gets the plain reserve.
 */
export function memPressure(cap: Pick<HqConfig['capacity'], 'reserveMb' | 'psiMaxPct' | 'swapLowMb' | 'swapLowExtraMb' | 'swapPsiPct'>, mem: MemInfo):
  { reserveMb: number; stalled: boolean; swapLow: boolean } {
  const swapLow = mem.swapTotalMb != null && mem.swapFreeMb != null && mem.swapTotalMb > 0 && mem.swapFreeMb < cap.swapLowMb
    && (mem.psiSome10 == null || mem.psiSome10 >= cap.swapPsiPct);
  const stalled = mem.psiSome10 != null && mem.psiSome10 >= cap.psiMaxPct;
  return { reserveMb: cap.reserveMb + (swapLow ? cap.swapLowExtraMb : 0), stalled, swapLow };
}

// B.16 queue order: priority first (a p0 that has not started goes before a p2 that came back interrupted), then within one
// priority: 1 open/interrupted with a worktree · 2 left over from last night · 3 `company:night` by priority then age ·
// 4 everything else without `needs-decision`, by priority, project night_weight, age.
const QUEUE_SQL = `
  SELECT t.*,
    CASE
      WHEN t.state IN ('open','interrupted') AND t.worktree IS NOT NULL THEN 1
      WHEN t.carried_over = 1 THEN 2
      WHEN EXISTS (SELECT 1 FROM json_each(t.labels) WHERE value = 'company:night') THEN 3
      ELSE 4
    END AS bucket
  FROM tasks t
  WHERE t.state IN ('queued','open','interrupted')
    AND NOT EXISTS (SELECT 1 FROM json_each(t.labels) WHERE value = 'needs-decision')
    AND (t.state = 'queued' OR t.worktree IS NOT NULL)
    AND (@scope IS NULL OR t.project IN (SELECT value FROM json_each(@scope)))
  ORDER BY t.priority, bucket, CASE WHEN bucket = 4 THEN -t.night_weight ELSE 0 END, t.created_at, t.id`;

/**
 * SQL over tasks t JOIN identities i: t is the task a standing worker (org.ts isStandingWorker) is on now. close_team
 * finds it by the worker's identity or name.
 */
const STANDING_TASK = `(i.source = 'org' AND i.active = 1 AND i.team_kind != 'task' AND i.lifecycle NOT IN ('lead','resident') AND i.id != @mgr
  AND (t.state IN ('running','resting') OR (t.state IN ('open','interrupted') AND t.started_at IS NOT NULL)))`;

/**
 * SQL over shifts s LEFT JOIN identities i: a shift of an identity from org.yaml that is not a task worker and not a
 * resident (a lead, a standing worker). Without a task and out of a turn it holds no work slot (#128).
 */
const STANDING_SHIFT = `(i.source = 'org' AND i.active = 1 AND COALESCE(i.team_kind, '') != 'task' AND i.lifecycle != 'resident' AND i.id != @mgr)`;

/**
 * Label on a task closed before it started (close_team on one still waiting): its state is `done` like any closed
 * task, so every query that skips done tasks keeps working, but it was cancelled or handed over, not finished.
 */
export const CANCELLED = 'cancelled';
export const CANCELLED_SQL = `labels LIKE '%"${CANCELLED}"%'`;
export function isCancelled(t: Pick<TaskRow, 'labels'>): boolean {
  try { return (JSON.parse(t.labels || '[]') as string[]).includes(CANCELLED); } catch { return false; }
}

/** Label on a standing worker's task that close_team is closing: the time it was asked for its handoff. */
const CLOSING = 'closing-at:';

/** End reason of a node's shift whose task moves here (fallbackLocal). */
const NODE_FALLBACK = 'node_fallback';

/** End reason of a shift stopped because it never took its task's brief (briefStale). */
const BRIEF_FAILED = 'brief_failed';

/** #224: briefs not taken (or launches failed) in a row before the monitoring lead hears of the task, once. */
const BRIEF_FAILS = 3;

/** #408: a p0 not started this long after it was opened: its opener and its lead hear why. */
export const LATE_START_MS = 10 * 60_000;

/** #224: a node's memory and load are read again before a start when the last read is older than this. */
const NODE_FRESH_MS = 15_000;

/** Label on a task that started on a node and came back to the queue (unpin), `moved-from:<node>:<path>`: its next brief says where its work is. */
const MOVED_FROM = 'moved-from:';

/** Label on a task that came back from a node whose worktree there could not be closed: `left-on:<node>:<path>`. */
const LEFT_ON = 'left-on:';

/** unpin waits this long for the node's worktree to close before the task comes back anyway (#224). */
const UNPIN_CLOSE_MS = 90_000;

/** #408: a p0 that never started: nothing of it is its standing worker's yet, so it does not wait for that worker. */
const p0NotStarted = (t: Pick<TaskRow, 'priority' | 'started_at' | 'worktree'>): boolean => t.priority === 0 && t.started_at == null && !t.worktree;

/**
 * Task 3602: a p0 that never started does not wait for a machine's load (on 22/12 task 3600 waited 32 minutes at load 17–34
 * on 8 cpus with memory free): a new shift is mostly waiting for the network. Memory and the rest still hold it, and
 * over the load they start one at a time (urgentRoom). Unlike p0NotStarted, one whose launch failed after its worktree was made counts.
 */
const p0PastLoad = (t: Pick<TaskRow, 'priority' | 'started_at'>): boolean => t.priority === 0 && t.started_at == null;

/** A machine over its load: the room for a p0 that has not started, 1 or 0, and what holds it at 0 (`turn`: another p0 has just started there). */
export interface UrgentRoom { urgentFree: number; urgentHeld: 'memory' | 'slots' | 'turn' | null }

/** A task's own view of slots(): what waitReason needs of it. */
type SlotsView = { free: number; pressure?: 'load' | 'memory' | null; ramp?: boolean } & Partial<UrgentRoom>;

/** A task's worktree is gone and its branch too (prepareWorktree). */
class WorktreeGone extends Error { override name = 'WorktreeGone'; }

/** A task that moved to another machine while its start made its worktree (prepareWorktree): that start stops. */
class TaskMoved extends Error { override name = 'TaskMoved'; }

/**
 * What worktreeOk found (task 1730). ok · restored: brought back from its branch or preserved ref now · none: the task
 * has no worktree · missing: gone, and nothing to bring it back from · not_worktree: there, and not a linked worktree ·
 * not_restored: brought back, and its worktree_setup failed (the tree went again) · restoring: a look in the background
 * (worktreeForSpawn) · unknown: could not tell (a node that did not answer, a charter that does not read): the caller goes
 * on as before, and `cause` is what was thrown.
 */
export interface WorktreeCheck {
  state: 'ok' | 'restored' | 'none' | 'missing' | 'not_worktree' | 'not_restored' | 'restoring' | 'unknown';
  path: string | null; error?: string; cause?: Error;
}

/** The worktrees of a machine; what only a node's has (RemoteWorkspaces) is optional. */
type MachineWorkspaces = Pick<Workspaces, 'checkout' | 'create' | 'ensure' | 'close'> & {
  removeTaskTmp?: (task: number, worktree: string) => Promise<TaskTmpResult>;
  sweep?: (input: SweepInput) => Promise<WorktreeSweep>;
};
const TASK_TMP_SCRIPT = fileURLToPath(new URL('../../../scripts/task-tmp-clean.mjs', import.meta.url));
/** retryCloses: a done task's worktree that does not close is tried this many times in all, then left to its owner. */
export const CLOSE_TRIES = 6;
/** The wait before the next try after the n-th failure: 10 minutes, doubling (10, 20, 40, 80, 160). */
export const closeBackoffMs = (n: number) => 10 * 60_000 * 2 ** Math.max(0, n - 1);
const CLOSE_META = (id: number) => `worktree_close.${id}`;
/** How often the open tasks' worktrees are looked at (checkOpenWorktrees). */
export const OPEN_CHECK_MS = 60 * 60_000;
/** worktreeForSpawn: a node's worktree checked this recently is not checked again; a lost one fails wakes this long with no new look. */
const CHECKED_FRESH_MS = 2 * 60_000;
const LOST_FRESH_MS = 10 * 60_000;
/** A task that ended: done, or closed (cancelled). Only its worktree is ever removed. */
const ended = (state: string) => state === 'done' || state === 'closed';

/** Task 1605: a task stopped mid-way that has not started again this long after is told of (stoppedTasks). */
export const STOPPED_NOTIFY_MS = 5 * 60_000;
const STOPPED_META = (id: number) => `task_stopped.${id}`;
/** Why a shift was stopped, in words for whoever is told (shifts' end reasons). */
const STOP_WORDS: Record<string, string> = {
  unresponsive: 'the watchdog stopped it, claude did not answer (often a server short of memory, or the shift at its own memory ceiling)',
  stuck: 'the watchdog stopped it, 10 minutes mid-turn with no progress',
  launch_failed: 'its shift failed to launch',
};

/** What the board and the queue say when the machine is too loaded to start a shift (#224). */
export const BUSY_REASON = 'השרת עמוס';

/** Nothing is short, but workers that just started have not shown their load yet (startRoom). */
export const RAMP_REASON = 'עובדים אחרים עולים עכשיו';
/** The safety stop, capacity.maxSlots. */
export const CAP_REASON = 'בשרת כבר רצים מספר העובדים המרבי';
const capReason = (machine: string): string => machine === LOCAL ? CAP_REASON : `ב-${machine} כבר רצים מספר העובדים המרבי`;

/** Over the load the p0s start one at a time (task 3602): this one waits for the one before it. */
export const TURN_REASON = 'השרת עמוס, ומשימה דחופה אחרת עולה עכשיו';
const turnReason = (machine: string): string => machine === LOCAL ? TURN_REASON : `${machine} עמוס, ומשימה דחופה אחרת עולה שם עכשיו`;

export const ASK_HANDOFF = `Before the task closes, write a \`handoff\`: ${LAST_HANDOFF}. Only that: no message to anyone, and no \`status\` again. The task closes by itself right after it.`;

export class Scheduler {
  /** Memory the company-run leases hold on this machine (hq sets it from the leases). */
  heldMb: (machine?: string) => number = () => 0;
  /** What the heavy runs of a machine hold of what is kept for them (leases.ts runsHeldMb), and how long a new one would wait there (queueMs). Wired by hq. */
  runsHeldMb: (machine: string) => number = () => 0;
  runsWaitMs: (machine: string) => number = () => 0;
  /** The last memory reading of each shift on a machine (resources.ts), wired by hq. */
  shiftsMb: (machine: string, ids: ReadonlySet<string>) => { now: ReadonlyMap<string, number>; peakMb: number } = () => ({ now: new Map(), peakMb: 0 });
  memInfo: () => MemInfo = memInfoMb;
  /** #224: load here (/proc/loadavg). Tests swap it. */
  loadInfo: () => { load1: number; cpus: number } = loadInfo;
  /** Reads a node's memory and load again (hq sets it, to keep its up/down notices); default: the plain poll. */
  pollNode: (n: RemoteNode) => Promise<unknown> = (n) => n.poll(this.store.now());
  /** Night mode (night.ts) plugs in here: the scope filter, a note for every task prompt, and a look after each fill. */
  scope: () => string[] | null = () => null;
  promptNote: () => string | null = () => null;
  /** What is around the task (task-context.ts), wired by hq: the last part of its message. */
  taskContext: (t: TaskRow) => Promise<string | null> = async () => null;
  /** What keeps a task from closing on its worker's word (task-proof.ts), wired by hq; null = nothing. */
  missingProof: (t: TaskRow) => Promise<string | null> = async () => null;
  /** The same look while the worker's `status` done still waits for its answer (ingest.ts). */
  proofAtCall: (t: TaskRow, op: string, a: Record<string, unknown>) => Promise<Found> = async () => ({ missing: [], unverified: [], unmet: [] });
  afterFill: () => void = () => {};
  /** spin-watch.ts: a run that took its task ended; and a worker whose task is parked, which nothing wakes until its lead writes. */
  onTaskRunEnded: ((t: TaskRow, reason: string, next: string, row?: { id: string; started_at: number }) => void) | null = null;
  parked: ((identity: string) => boolean) | null = null;
  /** Worktrees per task in the project's checkout (B.5). Tests swap in one over a temp repo. */
  workspaces = new Workspaces();
  /** Other machines that take task shifts (nodes.ts, set by hq); null = none. */
  nodes: Nodes | null = null;
  private remoteWs = new Map<string, MachineWorkspaces>();

  /** The worktrees of a machine: here, or a node's (the same Workspaces, run there). */
  workspacesFor(machine: string | null | undefined): MachineWorkspaces {
    if (!machine || machine === LOCAL) return this.workspaces;
    let w = this.remoteWs.get(machine);
    if (!w) {
      const n = this.nodes?.get(machine);
      if (!n) throw new Error(`task runs on ${machine}, which is not in hq.config.json nodes`);
      w = new RemoteWorkspaces(n, this.cfg.companyHome, ENGINE);
      this.remoteWs.set(machine, w);
    }
    return w;
  }

  private store: Store;
  private cfg: HqConfig;
  private shifts: ShiftManager;
  private mailbox: Mailbox;
  /** Running tasks a lead put aside for an urgent one (suspend_team). */
  readonly suspensions: Suspensions;
  constructor(store: Store, cfg: HqConfig, shifts: ShiftManager, mailbox: Mailbox) {
    this.store = store;
    this.cfg = cfg;
    this.shifts = shifts;
    this.mailbox = mailbox;
    this.suspensions = new Suspensions(this, store, cfg, shifts, mailbox);
    mailbox.suspended = (identity) => this.suspensions.heldFor(identity);
    mailbox.suspendedNote = (t) => this.suspensions.note(t);
    // A message stale on a node's shift that never took its task: the task moves here, no resurrection (fallbackLocal).
    mailbox.nodeFallback = async (identity) => {
      const t = this.store.db.prepare(`SELECT id FROM tasks WHERE identity = ? AND machine IS NOT NULL AND machine != 'local' AND state != 'done'
        ORDER BY id DESC LIMIT 1`).get(identity) as { id: number } | undefined;
      return t ? this.fallbackLocal(t.id, 'not accepted') : false;
    };
    mailbox.briefStale = (m) => this.briefStale(m);
    mailbox.startPending = (identity) => this.retrying(identity) || this.restoringFor(identity);
    // A slot frees the moment a shift ends: fill it now, don't wait for the next sweep.
    shifts.on('ended', (row, reason) => {
      if (reason === 'guard_missing' || reason === 'company_tools_missing' || reason === 'auto_mode_missing') this.guardMissing(row, reason);
      if (row.task_id != null) this.onTaskShiftEnded(row.task_id, reason, row.machine, row);
      // A failed launch frees nothing: refilling on it would spin (start → fail → ended → fill → …).
      if (row.kind === 'work' && !['launch_failed', 'account_switch', MODEL_FRESH, 'provider_change'].includes(reason)) this.store.bg(this.fill(), 'scheduler.fill');
    });
    // A resting task worker woken by a message is working on its task again. So is one whose shift was stopped (interrupted)
    // and came back on its task: a standing worker bound by shifts.request, or a task worker woken by a message (#521: on 08/11
    // task 1602 ran 10 minutes as `interrupted`, still in the queue, and pressure-watch told yoav it was waiting).
    shifts.on('live', (row) => {
      if (row.task_id == null) return;
      const t = this.task(row.task_id);
      if (t && (t.state === 'resting' || t.state === 'interrupted') && !this.suspensions.held(t.id)) this.setTaskState(t.id, 'running');
    });
  }

  addTask(t: NewTask): TaskRow {
    // project becomes part of identity ids, unit names and paths: keep it to a safe slug.
    if (t.project != null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(t.project)) throw new Error(`invalid project ${t.project}`);
    const now = this.store.now();
    if (t.ref) {
      const ex = this.store.db.prepare('SELECT * FROM tasks WHERE ref = ?').get(t.ref) as TaskRow | undefined;
      if (ex) return ex;
    }
    const r = this.store.db.prepare(`INSERT INTO tasks (ref, project, title, body, source, state, labels, priority, night_weight, worktree, identity, created_at, updated_at, for_owner, permission_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(t.ref ?? null, t.project ?? null, t.title, t.body ?? '', t.source ?? 'store',
      t.state ?? 'queued', JSON.stringify(t.labels ?? []), t.priority ?? 2, t.night_weight ?? 1, t.worktree ?? null, t.identity ?? null, now, now, t.for_owner ? 1 : 0, t.permission_mode ?? null);
    const task = this.task(Number(r.lastInsertRowid))!;
    this.store.emit('task.new', task.identity, task);
    // After the caller's transaction (ingest applies ops inside one), never inside it.
    queueMicrotask(() => this.store.bg(this.fill(), 'scheduler.fill'));
    return task;
  }

  task(id: number): TaskRow | undefined {
    return this.store.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  }

  /** The list /api/board and /api/tasks send: without `body` (task 2331), which no client reads from it and which was
   *  most of its 0.9MB, read and serialized on the loop on every refresh. A task's own page reads it (task()). */
  tasks(): Omit<TaskRow, 'body'>[] {
    return this.store.db.prepare(`SELECT ${TASK_LIST_COLUMNS} FROM tasks ORDER BY CASE WHEN state IN ('done') THEN 1 ELSE 0 END, updated_at DESC LIMIT 500`).all() as Omit<TaskRow, 'body'>[];
  }

  /** Runs at the end of every sweep (estimates.ts remind, wakes.ts sweep: no timer of their own, the state is in hq.db). */
  onSweep?: () => void;

  /** A task that ends (any way) cancels the estimates still open on it; the ones its worker closed with status done are already closed. */
  onTaskDone?: (id: number) => void;
  /** A task parked, suspended or marked needs-decision freezes the estimates open on it (estimates.ts freezeForTask); `by` = who did it. */
  onTaskFrozen?: (id: number, by: string) => void;
  /** The wakes' pass (wakes.ts sweep), first in every sweep and in its own try. */
  onWakes?: () => void;
  /** A task whose worker rested, with no one on it now: hq wakes it later (wakes.ts onRest). */
  onTaskRested?: (id: number) => void;
  /** Why a Codex task can't start now (codex-quota.ts blocked), wired by hq. */
  codexBlocked?: () => string | null;

  setTaskState(id: number, state: string, by = 'hq'): void {
    this.store.db.prepare('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?').run(state, this.store.now(), id);
    this.store.emit('task.state', null, { id, state });
    if (state === 'done' || state === 'closed') this.taskEnded(id);
    if (state === 'parked' || state === 'needs_decision') this.onTaskFrozen?.(id, by);
  }

  /** Every way a task ends comes here (close_team, status done, its shift's end, its issue closed): a new one must too. */
  private taskEnded(id: number): void {
    this.handOverOpenGos(this.task(id)!);
    this.mailbox.handOverAsks();
    this.onTaskDone?.(id);
  }

  queue(): (TaskRow & { bucket: number })[] {
    const scope = this.scope();
    return this.store.db.prepare(QUEUE_SQL).all({ scope: scope ? JSON.stringify(scope) : null }) as (TaskRow & { bucket: number })[];
  }

  /**
   * Slots here (B.5, #128); a node's are nodeSlots(). `running` is what holds a work slot: task shifts, starts under way, and a standing shift (a lead,
   * a standing worker between tasks) while it is in a turn. A standing shift that is up and idle with no task holds no
   * slot: it is counted like a resident (RSS_idle off the total), and rests when a task waits (restOnPressure).
   * `tasks` / `leads` say what is behind the numbers, for the board.
   */
  slots() {
    const db = this.store.db;
    const live = db.prepare(`SELECT s.id, s.identity, s.task_id, s.in_turn, s.state, s.started_at, ${STANDING_SHIFT} AS standing FROM shifts s
      LEFT JOIN identities i ON i.id = s.identity WHERE s.state IN ('starting','live') AND s.kind = 'work' AND s.machine = 'local'`)
      .all({ mgr: this.cfg.managerId }) as { id: string; identity: string; task_id: number | null; in_turn: number; state: string; started_at: number; standing: number }[];
    const leadShifts = live.filter((s) => s.standing && s.task_id == null);
    const idle = leadShifts.filter((s) => s.state === 'live' && !s.in_turn).length;
    const active = leadShifts.length - idle;
    const idleLeads = new Set(leadShifts.filter((s) => s.state === 'live' && !s.in_turn));
    const holds = live.filter((s) => !idleLeads.has(s));
    const { growth, young, starting } = this.taken(LOCAL, holds);
    // A task still in its worktree setup has no shift row yet, but its slot is taken.
    const tasks = live.length - leadShifts.length + starting;
    // Standing identities that ran before and are down now: rested (idle, pressure) or stopped by hand. A message wakes them.
    const resting = (db.prepare(`SELECT COUNT(*) n FROM identities i WHERE i.source = 'org' AND i.active = 1
      AND COALESCE(i.team_kind, '') != 'task' AND i.lifecycle != 'resident' AND i.id != @mgr
      AND EXISTS (SELECT 1 FROM shifts s WHERE s.identity = i.id AND s.kind = 'work')
      AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.identity = i.id AND s.state IN ('starting','live'))`)
      .get({ mgr: this.cfg.managerId }) as { n: number }).n;
    const mem = this.memInfo();
    const held = this.heldMb() + this.runsKeptMb(LOCAL) + growth;
    const mp = memPressure(this.cfg.capacity, mem);
    const c = capacity(this.cfg, mem, tasks + active, held);
    // #224: the machine itself, whatever loads it (a CI runner, a build outside the shifts): over the load or short of
    // memory for one more shift, nothing starts, and the queue says why.
    const { load1, cpus } = this.loadInfo();
    const load = cpus > 0 ? Math.round((load1 / cpus) * 100) / 100 : null;
    const overLoad = load != null && load > this.cfg.capacity.maxLoad;
    const shortMem = c.free === 0 && tasks + active < this.cfg.capacity.maxSlots;
    const pressure: 'load' | 'memory' | null = overLoad ? 'load' : shortMem ? 'memory' : null;
    // Why memory is short, for the queue's words (pressure-watch): stalling, swap gone, or just not enough free. Over the load too: a p0 waits for it.
    const awake = new Set(leadShifts.filter((s) => s.state !== 'live' || s.in_turn).map((s) => s.identity));
    const deciding = awake.size && c.free === 0 ? this.suspensions.deciding().filter((d) => awake.has(d.lead)) : [];
    const leads = new Set(deciding.map((d) => d.lead));
    const past = leads.size ? capacity(this.cfg, mem, tasks + active - leads.size, held - growth + this.taken(LOCAL, holds.filter((s) => !leads.has(s.identity))).growth).free : 0;
    const memWhy: 'stalled' | 'swap' | null = !shortMem ? null : mp.stalled ? 'stalled' : mp.swapLow ? 'swap' : null;
    const room = startRoom(this.cfg.capacity.cpuWork, this.cfg.capacity.maxLoad, { load1, cpus }, young + starting);
    const ramp = !overLoad && c.free > 0 && room <= 0;
    return { ...c, free: overLoad ? 0 : Math.min(c.free, Math.max(0, room)), pressure, load, availableMb: Math.round(mem.availableMb), tasks, leads: { active, idle, resting },
      ...(ramp ? { ramp } : {}), ...(shortMem ? { heldMb: Math.round(held) } : {}),
      ...(overLoad || ramp ? this.urgentRoom(LOCAL, c.free || past, shortMem) : {}),
      ...(past > 0 && !overLoad ? { decidedFor: { free: past, tasks: [...new Set(deciding.map((d) => d.task))] } } : {}),
      ...(memWhy ? { memWhy, psi: mem.psiSome10 ?? null, swapFreeMb: mem.swapFreeMb != null ? Math.round(mem.swapFreeMb) : null } : {}) };
  }

  /** What the shifts that hold a slot on a machine, and the starts with no shift yet, still take of it: memory and, for the young, load. */
  private taken(machine: string, live: { id: string; task_id: number | null; started_at: number }[]): { growth: number; young: number; starting: number } {
    const since = this.store.now() - RAMP_MS;
    const has = new Set(live.map((s) => s.task_id));
    const starting = [...this.starting].filter(([id, m]) => m === machine && !has.has(id)).length;
    const read = this.shiftsMb(machine, new Set(live.map((s) => s.id)));
    const shifts = live.map((s) => ({ usedMb: read.now.get(s.id), young: s.started_at > since }));
    return {
      growth: growthMb(this.sized(machine), [...shifts, ...Array.from({ length: starting }, () => ({ young: true }))], read.peakMb),
      young: shifts.filter((s) => s.young).length, starting,
    };
  }

  /** The capacity settings of a machine: a node's own, and for the rest what follows its size; here the config's. */
  private sized(machine: string): HqConfig['capacity'] {
    const n = machine === LOCAL ? undefined : this.nodes?.list.find((x) => x.def.name === machine);
    if (!n) return this.cfg.capacity;
    const size = capacityFor(n.status?.totalMb ?? 0, n.status?.cpus ?? 1);
    return { ...this.cfg.capacity, reserveMb: n.def.reserveMb ?? size.reserveMb, runsMb: n.def.runsMb ?? size.runsMb,
      burstMb: n.def.burstMb ?? size.burstMb, maxSlots: n.def.maxSlots ?? size.maxSlots };
  }

  /**
   * Memory workers never take, also while nothing runs: else they fill the machine, and the run one of them needs waits for
   * somebody to finish. What the leases have of it comes off (heldMb counts what they may still take).
   */
  runsKeptMb(machine: string): number {
    return Math.max(0, this.runsShareMb(machine) - this.runsHeldMb(machine));
  }

  /** All the memory a machine keeps for heavy runs, with what they hold of it. */
  runsShareMb(machine: string): number { return this.sized(machine).runsMb; }

  /** The machine is over its load (its load average per core), or a node's is not known. */
  overLoad(machine: string): boolean {
    const n = machine === LOCAL ? undefined : this.nodes?.get(machine);
    const { load1, cpus } = machine === LOCAL ? this.loadInfo() : n?.status ?? { load1: Infinity, cpus: 1 };
    return cpus > 0 && load1 / cpus > (n?.def.maxLoad ?? this.cfg.capacity.maxLoad);
  }

  /** The queue of heavy runs is long, and one more worker only makes it longer: a new task that is not urgent waits. In minutes, or null. */
  runsHold(t: Pick<TaskRow, 'priority' | 'started_at'>, machine: string): number | null {
    if (t.priority === 0 || t.started_at != null) return null;
    const ms = this.runsWaitMs(machine);
    return ms > this.cfg.capacity.runsWaitMaxMin * 60_000 ? Math.round(ms / 60_000) : null;
  }

  /**
   * The server cannot take even one more shift now, for the owner's message to a finished worker (mailbox.chatBusy). Less
   * strict than slots(): a short answer does not wait for memory that is only kept for the growth of others.
   */
  tooBusy(): boolean {
    const mem = this.memInfo(), cap = this.cfg.capacity, { load1, cpus } = this.loadInfo();
    const { reserveMb, stalled } = memPressure(cap, mem);
    return stalled || mem.availableMb - reserveMb < cap.workerMb || (cpus > 0 && load1 / cpus > cap.maxLoad);
  }

  /**
   * Task 3602: the room a machine over its load has for a p0 that has not started (p0PastLoad). `free` is its slots by memory
   * and maxSlots. One at a time: none while a p0 starts there, or tried to or began in the last RAMP_MS, so the load of one shows before the next.
   */
  private urgentRoom(machine: string, free: number, shortMem: boolean): UrgentRoom {
    if (free <= 0) return { urgentFree: 0, urgentHeld: shortMem ? 'memory' : 'slots' };
    const since = this.store.now() - RAMP_MS;
    const young = (this.p0Tried.get(machine)?.at ?? 0) > since || [...this.starting].some(([id, m]) => m === machine && this.task(id)?.priority === 0)
      || !!this.store.db.prepare(`SELECT 1 FROM shifts s JOIN tasks t ON t.id = s.task_id WHERE s.state IN ('starting','live')
        AND s.machine = ? AND t.priority = 0 AND t.started_at > ? LIMIT 1`).get(machine, since);
    return { urgentFree: young ? 0 : 1, urgentHeld: young ? 'turn' : null };
  }

  /** What holds back a task that waits for the main server: its memory, or its load. Over the load a p0 that has not started waits only for memory. */
  heldFor(t: TaskRow, slots: SlotsView): 'load' | 'memory' {
    return slots.pressure === 'load' && !(p0PastLoad(t) && slots.urgentHeld === 'memory') ? 'load' : 'memory';
  }

  /**
   * Task slots on each node (nodes.ts): the same formula as here (B.5, no residents there), with the settings in the node's own entry or by its size (sized), and none while its load per CPU is over maxLoad or it is down. The switch (`enabled`) stops new
   * tasks going there (placeFor); a task already there keeps its slots, its worktree and session are there.
   * Over maxLoad a p0 that has not started has room as here (urgentRoom), but not on battery or with the load unknown.
   */
  nodeSlots(): ({ name: string; enabled: boolean; up: boolean; error: string | null; load: number | null; total: number; running: number; free: number; busy: boolean; ramp?: boolean } & Partial<UrgentRoom>)[] {
    return (this.nodes?.list ?? []).map((n) => {
      const name = n.def.name;
      const live = this.store.db.prepare(`SELECT id, task_id, started_at FROM shifts WHERE state IN ('starting','live') AND machine = ?`).all(name) as { id: string; task_id: number | null; started_at: number }[];
      const { growth, young, starting } = this.taken(name, live);
      const running = live.length + starting;
      const st = n.status;
      const enabled = this.store.toggle(nodeToggle(name));
      const load = st?.up && st.cpus ? Math.round((st.load1 / st.cpus) * 100) / 100 : null;
      if (!st?.up) return { name, enabled, up: false, error: st?.error ?? null, load, total: 0, running, free: 0, busy: false };
      const cap = this.sized(name);
      const held = this.heldMb(name) + this.runsKeptMb(name) + growth;
      const c = capacity({ ...this.cfg, capacity: cap }, st, running, held);
      // A laptop on battery is about to close its lid: what runs there goes on, nothing new starts.
      const closed = load == null || (!!n.def.portable && st.onBattery === true);
      const overLoad = closed || load > n.def.maxLoad;
      const room = overLoad ? 0 : Math.max(0, startRoom(this.cfg.capacity.cpuWork, n.def.maxLoad, st, young + starting));
      const ramp = !overLoad && c.free > 0 && room <= 0;
      const free = Math.min(c.free, room);
      const shortMem = c.free === 0 && running < cap.maxSlots;
      const busy = overLoad || shortMem;
      return { name, enabled, up: true, error: null, load, total: c.total, running, free, busy, ...(ramp ? { ramp } : {}),
        ...((overLoad && !closed) || ramp ? this.urgentRoom(name, c.free, shortMem) : {}) };
    });
  }

  /**
   * Where a task that has no machine yet would go (nodes.ts): a node, when the task can run there (a task worker's
   * task of a project the node lists, whose needs the node has: nodeCanHost) and the node has a free slot and no long queue of runs; else here.
   * A task with a machine stays on it: its worktree and session are there.
   */
  placeFor(t: TaskRow, nodeFree: Map<string, number>): string {
    if (t.machine) return t.machine;
    if (!this.nodes || !this.mayLeave(t)) return LOCAL;
    const best = this.nodes.list.filter((n) => this.fits(t, n) && this.store.toggle(nodeToggle(n.def.name))
      && (nodeFree.get(n.def.name) ?? 0) > 0 && this.runsHold(t, n.def.name) == null)
      // A node with the keys first (a task may need them, and a worker there without them moves back), then the most room.
      .sort((a, b) => Number(!!b.def.keys) - Number(!!a.def.keys) || (nodeFree.get(b.def.name) ?? 0) - (nodeFree.get(a.def.name) ?? 0))[0];
    return best?.def.name ?? LOCAL;
  }

  /**
   * A task that has not started and may run on a node: a project task with no label that keeps it here, of a task
   * worker or of a standing worker (assignee), who works it in a worktree and a new session like a task worker (start()).
   * Task-288: it used to be task workers only, so every task handed to yael, ido or any other standing worker
   * waited for a slot here while the node was empty. A task handed to a lead or yoav has no worktree: it runs where they run, here.
   */
  private mayLeave(t: TaskRow): boolean {
    if (t.worktree || t.started_at != null || !t.project) return false;
    // Codex's ChatGPT login is here (codex-quota.ts): a Codex task runs here.
    if (codexOf(t.labels)) return false;
    if (!t.identity) return true;
    return getIdentity(this.store, t.identity)?.team_kind === 'task' || this.standing(t.identity);
  }

  /** The node lists the task's project and has what its labels need (nodes.ts nodeCanHost). */
  private fits(t: TaskRow, n: RemoteNode): boolean {
    return n.def.projects.includes(t.project!) && nodeCanHost(n.def, JSON.parse(t.labels || '[]') as string[]);
  }

  /** A node the task could run on, whether or not it has room now (waitReason). */
  private nodeCandidate(t: TaskRow): RemoteNode | undefined {
    if (t.machine) return this.nodes?.get(t.machine);
    const free = new Map((this.nodes?.list ?? []).map((n) => [n.def.name, 1]));
    return this.nodes?.get(this.placeFor(t, free));
  }

  /**
   * #128: a task waits for a slot and none is free → standing shifts (not residents, not yoav) idle with no task for
   * restOnPressureMs rest (session kept; a message wakes them as always). Returns the shifts it rested.
   */
  async restOnPressure(): Promise<string[]> {
    if (!this.store.toggle('scheduler')) return [];
    const slots = this.slots();
    const { free, total } = slots;
    // At the maxSlots cap a rested lead frees no slot: it would only wake slower. Over the load, resting one frees no
    // CPU; short of memory it does (heldFor: over the load, only a p0 waits for memory).
    if (free > 0 || total >= this.cfg.capacity.maxSlots) return [];
    if (!this.queue().some((t) => this.heldFor(t, slots) === 'memory' && [CAP_REASON, BUSY_REASON].includes(this.waitReason(t, slots)))) return [];
    const cutoff = this.store.now() - this.cfg.timers.restOnPressureMs;
    const rows = this.store.db.prepare(`SELECT s.id, s.identity, s.started_at FROM shifts s JOIN identities i ON i.id = s.identity
      WHERE s.state = 'live' AND s.kind = 'work' AND s.task_id IS NULL AND s.in_turn = 0 AND ${STANDING_SHIFT}
        AND (s.bg_tasks = '[]' OR COALESCE(s.last_event_at, s.started_at) <= @bgCutoff)
        AND COALESCE(s.last_event_at, s.started_at) <= @cutoff
        AND NOT ${pendingFor('s.identity')}
      ORDER BY COALESCE(s.last_event_at, s.started_at)`).all({ mgr: this.cfg.managerId, cutoff, bgCutoff: this.store.now() - this.cfg.timers.restBgMaxMs }) as { id: string; identity: string; started_at: number }[];
    const rested: string[] = [];
    for (const r of rows) {
      // A message may have come in, or started a turn, since the read (the stops before this one await): never cut one.
      const cur = this.shifts.get(r.id);
      if (!cur || cur.started_at !== r.started_at || cur.state !== 'live' || cur.in_turn || cur.task_id != null) continue;
      if (this.store.db.prepare(`SELECT 1 FROM shifts s WHERE s.id = ? AND ${pendingFor('s.identity')}`).get(r.id)) continue;
      await this.shifts.stop(r.id, 'rest', r.started_at);
      this.store.emit('scheduler.rest_on_pressure', r.identity, { shift: r.id });
      rested.push(r.id);
    }
    return rested;
  }

  private filling: Promise<number[]> | null = null;
  private refill = false;
  private lastStartAt = new Map<number, number>();
  /** The last launch error, for the empty-slot reason (B.16). Cleared by the next successful start. */
  lastStartError: string | null = null;

  /**
   * #224: briefs of a task its worker never took (claude died or never came up) and launches that failed, in a row.
   * Each one after the first doubles the task's backoff (taskRetryMs, ×2, ×4… up to ×16); the BRIEF_FAILS-th tells the monitoring lead once. A brief taken resets it.
   */
  private briefFails = new Map<number, { n: number; since: number; why: string; same: number }>();

  /** A task that just started (and crashed or failed to launch) waits taskRetryMs before the next try, longer after failures in a row. */
  inBackoff(id: number): boolean {
    const wait = this.cfg.timers.taskRetryMs * Math.min(16, 2 ** Math.max(0, (this.briefFails.get(id)?.n ?? 0) - 1));
    return this.store.now() - (this.lastStartAt.get(id) ?? -Infinity) < wait;
  }

  /** The error a task's start keeps failing with (BRIEF_FAILS in a row, the same one), else null (#562). */
  failingWith(id: number): string | null {
    const f = this.briefFails.get(id);
    return f && f.same >= BRIEF_FAILS ? f.why.slice(0, 200) : null;
  }

  /** A task worker between failed starts (#224): its start brings it up, nothing else wakes it (mailbox). */
  retrying(identity: string): boolean {
    const taskWorker = getIdentity(this.store, identity)?.team_kind === 'task';
    if ((taskWorker || this.standing(identity)) && this.parked?.(identity)) return !this.shifts.current(identity);
    // A standing worker is more than its task: a message to it wakes it as always.
    if (!taskWorker) return false;
    // Moving to the main server (moveLocal, fallbackLocal): its start here brings it up, not a wake there.
    const last = this.store.db.prepare('SELECT id FROM tasks WHERE identity = ? ORDER BY id DESC LIMIT 1').get(identity) as { id: number } | undefined;
    if (last && (this.movingLocal.has(last.id) || this.fallingBack.has(last.id)) && !this.shifts.current(identity)) return true;
    const t = this.store.db.prepare(`SELECT id FROM tasks WHERE identity = ? AND state IN ('queued','open','interrupted') ORDER BY id DESC LIMIT 1`)
      .get(identity) as { id: number } | undefined;
    return !!t && this.briefFails.has(t.id) && !this.shifts.current(identity);
  }

  /**
   * #224: a start that did not take (its brief never accepted, or the launch failed). Not his business: the task
   * waits a longer backoff and tries again, and after BRIEF_FAILS in a row the monitoring lead hears of it once.
   */
  private startFailed(taskId: number, why: string, what?: string): void {
    const t = this.task(taskId);
    if (!t || t.state === 'done') return;
    const now = this.store.now();
    const prev = this.briefFails.get(taskId);
    const f = { n: (prev?.n ?? 0) + 1, since: prev?.since ?? now, why, same: prev?.why === why ? prev.same + 1 : 1 };
    this.briefFails.set(taskId, f);
    this.lastStartAt.set(taskId, now);
    this.store.emit('task.start_not_taken', t.identity, { id: taskId, n: f.n, why });
    if (f.n !== BRIEF_FAILS) return;
    this.mailbox.tell({ msg_id: `hq-start-failing-t${taskId}-${f.since}`, from: 'hq', to: this.cfg.monitoringLeadId, kind: 'system', priority: 'next',
      body: [`Task ${t.ref ?? `#${taskId}`} (${t.title}) failed to start ${BRIEF_FAILS} times in a row: ${why.slice(0, 300)}.`,
        what ?? `The worker (\`${t.identity ?? '—'}\`) did not take the brief, or the shift did not come up. hq keeps trying with a longer wait. Check the server (load, memory) and the shift's log.`].join('\n') });
  }

  /** The brief of one run of a task's shift (start()'s prompt id). */
  private briefId(taskId: number, shift: { id: string; started_at: number }): string {
    return `task-${taskId}-${shift.id}-${shift.started_at}`;
  }

  /**
   * mailbox.sweep: a stale message that is a task's brief (its worker's shift is up but never took it). Instead of a
   * resurrection and a failure in his inbox, the brief is dropped, the shift stops and the task tries again (#224).
   * True when it was a brief and is handled here.
   */
  async briefStale(m: { id: string; to_identity: string; error: string | null }): Promise<boolean> {
    const id = Number(/^task-(\d+)-/.exec(m.id)?.[1]);
    if (!id || !m.id.startsWith(`task-${id}-${m.to_identity}-`) || this.mailbox.get(m.id)?.state !== 'queued') return false;
    const t = this.task(id);
    if (!t || t.identity !== m.to_identity || t.state === 'done') return false;
    // A lead's or a resident's shift is more than this task: it is resurrected as any (never stopped here).
    if (getIdentity(this.store, m.to_identity)?.team_kind !== 'task' && !this.standing(m.to_identity)) return false;
    // Every brief of the task still waiting (an older run's too): one failure, and none of them reaches the next run.
    this.mailbox.dropTaskPrompts(m.to_identity, id, 'brief not taken: the task starts again', `task-${id}-${m.to_identity}-`);
    this.startFailed(id, m.error ?? 'brief not taken');
    const cur = this.shifts.current(m.to_identity);
    if (cur && cur.kind !== 'foreign' && cur.task_id === id) await this.shifts.stop(cur.id, BRIEF_FAILED, cur.started_at).catch(() => {});
    return true;
  }

  /**
   * Tasks whose start is in flight (worktree, commands.worktree_setup, launch): never picked twice, and their
   * slot is taken (slots()), so a slow setup (`flutter pub get`) holds only its own task, not the queue. It
   * overlaps the new shift row briefly: never too many, and the pass after the starts settle fills what it hid.
   */
  private starting = new Map<number, string>(); // task → the machine it starts on
  /** Starts still making (or looking at) the task's worktree, before the launch: the task does not move machines now (task 2218). */
  private preparing = new Set<number>();
  /** The p0 that last went to start on a machine and when, also one whose start failed (urgentRoom). */
  private p0Tried = new Map<string, { id: number; at: number }>();
  /** A task placed on a portable node: since when that node has had no room for it (fill). */
  private noRoomSince = new Map<number, number>();

  /** A queued task whose start is under way (the night's empty-slot metric does not count it as waiting). */
  isStarting(id: number): boolean { return this.starting.has(id); }

  /** Its worker said done, or close_team is closing it: its slot frees without anyone's help. */
  isClosing(t: Pick<TaskRow, 'id' | 'labels'>): boolean { return this.finishing.has(t.id) || t.labels.includes(`"${CLOSING}`); }

  /** The slot `t` holds is one the queued task `f` could take. */
  roomHelps(f: TaskRow, t: Pick<TaskRow, 'machine'>): boolean {
    const m = t.machine ?? LOCAL;
    return f.machine ? f.machine === m : m === LOCAL || this.nodeCandidate(f)?.def.name === m;
  }

  /** A task in the queue that waits for a slot, memory or load, so a task that steps aside lets it start. */
  waitsForRoom(t: TaskRow, slots: SlotsView): boolean {
    const why = this.waitReason(t, slots);
    return why === CAP_REASON || why === BUSY_REASON || (!!t.machine && t.machine !== LOCAL && [capReason(t.machine), `${t.machine} עמוס`].includes(why));
  }

  /** A node it could go to is being read right now: where it runs is not known yet. */
  placePending(t: TaskRow): boolean { return [...this.reading.keys()].some((n) => this.couldGoTo(t, n)); }

  /**
   * Fill free slots from the queue. Starts run side by side. The caller that ran the pass gets the ids its
   * starts started (after they settle); a call that coalesced into a running pass gets the ids started so far.
   */
  async fill(): Promise<number[]> {
    if (this.cfg.codexLean) return [];
    if (!this.store.toggle('scheduler')) return [];
    if (this.filling) { this.refill = true; return this.filling; }
    const started: number[] = [];
    const starts: Promise<void>[] = [];
    let failed = false;
    const run = (async () => {
      let passes = 0;
      // #224: a node's memory and load as they are now, not as the last poll saw them (the machine may have choked since).
      // Read in the background: a task that could go to a node being read waits for the read (its end fills again);
      // everything else starts now.
      this.refreshNodes();
      do {
        this.refill = false;
        const here = this.slots();
        const nodes = this.nodeSlots();
        let free = here.free;
        const nodeFree = new Map(nodes.map((n) => [n.name, n.free]));
        // Task 3602: a machine over its load, for a p0 that has not started: 1 or 0 (urgentRoom).
        const urgentFree = new Map([[LOCAL, here.urgentFree ?? 0], ...nodes.map((n): [string, number] => [n.name, n.urgentFree ?? 0])]);
        // The lead awake over an urgent task does not hold the slot against it (suspend.ts deciding).
        let decided = here.decidedFor?.free ?? 0;
        const room = (t: TaskRow, m: string) => Math.max(m === LOCAL ? free : nodeFree.get(m) ?? 0, m === LOCAL && here.decidedFor?.tasks.includes(t.id) ? decided : 0, p0PastLoad(t) ? urgentFree.get(m) ?? 0 : 0);
        // A standing worker takes one task at a time: one starting in this fill holds it too.
        const busy = new Set([...this.starting.keys()].map((id) => this.task(id)?.identity).filter((x): x is string => !!x));
        let queue = this.queue();
        // One turn at a time over the load: a p0 that has not tried goes before one whose start failed, which would take every turn.
        if ([...urgentFree.values()].some((n) => n > 0)) {
          const tried = (t: TaskRow) => (p0PastLoad(t) ? this.lastStartAt.get(t.id) ?? 0 : 0);
          queue = [...queue.filter((t) => t.priority === 0).sort((a, b) => tried(a) - tried(b)), ...queue.filter((t) => t.priority !== 0)];
        }
        // A wait that is not in the queue now (closed, started, out of it) is over: back in it, it waits from the start.
        const queued = new Set(queue.map((t) => t.id));
        for (const id of this.noRoomSince.keys()) if (!queued.has(id)) this.noRoomSince.delete(id);
        for (let t of queue) {
          if (this.starting.has(t.id) || this.fallingBack.has(t.id) || this.suspensions.holds(t.id)) continue;
          // #224: placed on a node that is switched off now (or gone from the config): back to the queue, unplaced.
          if (t.machine && t.machine !== LOCAL && (!this.nodes?.get(t.machine) || !this.store.toggle(nodeToggle(t.machine)))) {
            this.store.bg(this.unpin(t, 'node switched off'), 'scheduler.unpin');
            continue;
          }
          // A laptop with no room for it (asleep, away, on battery, its memory his, or every slot taken by our other shifts)
          // past PORTABLE_AWAY_MS: it runs elsewhere, with its work fetched back from there (unpin) when the laptop answers.
          const portable = t.machine && t.machine !== LOCAL && this.nodes?.get(t.machine)?.def.portable;
          if (portable && room(t, t.machine!) <= 0 && !(t.identity && this.shifts.current(t.identity))) {
            const since = this.noRoomSince.get(t.id) ?? this.store.now();
            this.noRoomSince.set(t.id, since);
            if (this.store.now() - since >= PORTABLE_AWAY_MS) {
              this.noRoomSince.delete(t.id);
              this.store.bg(this.unpin(t, `no room on ${t.machine}`), 'scheduler.unpin');
            }
            continue;
          }
          this.noRoomSince.delete(t.id);
          if (this.reading.size && [...this.reading.keys()].some((n) => this.couldGoTo(t, n))) continue;
          // The queue is in the order of priority: past the p0s, the room over the load is nobody's.
          if (free <= 0 && decided <= 0 && ![...nodeFree.values()].some((n) => n > 0) && !(t.priority === 0 && [...urgentFree.values()].some((n) => n > 0))) break;
          let machine = this.placeFor(t, nodeFree);
          // No room here even past the load (memory, slots): a node that is only over its load takes it.
          if (machine === LOCAL && p0PastLoad(t) && room(t, LOCAL) <= 0) machine = this.placeFor(t, urgentFree);
          if (room(t, machine) <= 0 || this.runsHold(t, machine) != null) continue;
          try {
            // Its next task waits in its own queue; the slot goes on to the next task in line.
            const standing = !!t.identity && this.standing(t.identity);
            const held = standing && (busy.has(t.identity!) || this.workerBusy(t.identity!, t.id));
            // #408: a p0 does not wait behind its worker's other task (handed off below, once it can start).
            if (held && !p0NotStarted(t)) continue;
            if (standing && !held) busy.add(t.identity!);
            // A dormant project (charter status) gets no workers until it moves to the company (D phase 3).
            if (this.dormant(t.project)) continue;
            // Backoff: a task that just started (and crashed or failed to launch) waits before the next try.
            if (this.inBackoff(t.id)) continue;
            if (held) {
              // One that never started goes to a clean task worker now (dir-0012).
              const moved = this.handOffP0(t);
              if (!moved) continue;
              t = { ...t, ...moved };
            }
          } catch (e) {
            this.store.emit('scheduler.start_failed', t.identity, { task: t.id, error: (e as Error).message });
            continue;
          }
          this.lastStartAt.set(t.id, this.store.now());
          this.starting.set(t.id, machine);
          if (t.priority === 0) this.p0Tried.set(machine, { id: t.id, at: this.store.now() });
          if (machine === LOCAL) decided--;
          if ((machine === LOCAL ? free : nodeFree.get(machine) ?? 0) <= 0) urgentFree.set(machine, 0);
          else if (machine === LOCAL) free--; else nodeFree.set(machine, nodeFree.get(machine)! - 1);
          starts.push(this.start(t, machine).then((ok) => {
            if (ok) started.push(t.id); else failed = true; // closed during setup: its slot is free again
            if (!ok && this.p0Tried.get(machine)?.id === t.id) this.p0Tried.delete(machine); // nothing launched: the turn too
            this.lastStartError = null;
          }, (e: Error) => {
            failed = true;
            this.lastStartError = e.message;
            this.store.emit('scheduler.start_failed', t.identity, { task: t.id, error: e.message });
          }).finally(() => this.starting.delete(t.id)));
        }
        await Promise.resolve();
      } while (this.refill && ++passes < 3);
    })();
    // Cleared on settle, never inside the IIFE: a pass with no awaits would finish before the assignment.
    this.filling = run.then(() => started).finally(() => {
      this.filling = null;
      // A call that came in after the last pass looked at `refill`: run it now, not never.
      if (this.refill) { this.refill = false; this.store.bg(this.fill(), 'scheduler.refill'); }
    });
    await this.filling;
    try { this.suspensions.urgentWaits(); } catch (e) { this.store.emit('loop.error', null, { loop: 'suspend.urgentWaits', error: (e as Error).message }); }
    await Promise.all(starts);
    try { this.afterFill(); } catch (e) { this.store.emit('loop.error', null, { loop: 'scheduler.afterFill', error: (e as Error).message }); }
    // A start that failed held a slot it never used, and a pass during a launch saw that slot twice: one more
    // pass now (a failed task is in backoff, so this ends).
    if (failed || started.length) this.store.bg(this.fill(), 'scheduler.refill');
    return started;
  }

  /**
   * Why a task in the queue has not started, in his words (#128): what fill() would skip it for, else that every
   * slot is taken, that the machine is too loaded (#224), or that others are just starting. `slots` is slots(), read once by the caller for the whole list.
   */
  waitReason(t: TaskRow, slots: SlotsView): string {
    const { free } = slots;
    const p0 = p0PastLoad(t);
    // The turn over the load is taken by its own failed start: it waits for no other p0.
    const turn = (m: string) => (this.p0Tried.get(m)?.id === t.id ? 'ניסיון חוזר בעוד רגע' : turnReason(m));
    if (!this.store.toggle('scheduler')) return 'התור עצור';
    if (this.starting.has(t.id)) return 'מתחילה עכשיו';
    if (this.suspensions.holds(t.id)) return this.suspensions.reason(t.id) ?? 'מושעית';
    if (this.fallingBack.has(t.id) && t.machine && t.machine !== LOCAL) return `חוזרת מ-${t.machine}`;
    if (this.dormant(t.project)) return 'הפרויקט לא פעיל';
    if (t.identity && this.standing(t.identity) && this.workerBusy(t.identity, t.id) && !p0NotStarted(t)) {
      return `מחכה ${pre('ש', getIdentity(this.store, t.identity)?.name ?? t.identity)} יתפנה`;
    }
    // #562: the same failure BRIEF_FAILS times in a row is not "a moment": it is the reason, until a start takes.
    const failing = this.failingWith(t.id);
    if (failing) return `ההפעלה נכשלת שוב ושוב: ${failing}`;
    if (this.inBackoff(t.id)) return 'ניסיון חוזר בעוד רגע';
    const node = this.nodeCandidate(t);
    const there = node ? this.nodeSlots().find((n) => n.name === node.def.name) : undefined;
    if (t.machine && t.machine !== LOCAL) {
      // Switched off, or gone from the config: the next fill brings it back to the queue (unpin), once no shift of its is up.
      if (!this.nodes?.get(t.machine) || !this.store.toggle(nodeToggle(t.machine))) {
        return t.identity && this.shifts.current(t.identity) ? `${t.machine} כבוי` : 'מתחילה עכשיו';
      }
      if (!there?.up) return `מחכה ל-${t.machine}, שלא עונה`;
      const runs = there.free > 0 ? this.runsHold(t, t.machine) : null;
      if (runs != null) return runsReason(runs);
      if (there.free > 0 || (p0 && there.urgentFree)) return 'מתחילה עכשיו';
      if (p0 && there.urgentHeld === 'turn' && !there.ramp) return turn(t.machine);
      if (there.ramp) return RAMP_REASON;
      return there.busy && !(p0 && there.urgentHeld === 'slots') ? `${t.machine} עמוס` : capReason(t.machine);
    }
    const runs = free > 0 || (there?.free ?? 0) > 0 ? this.runsHold(t, (there?.free ?? 0) > 0 ? there!.name : LOCAL) : null;
    if (runs != null) return runsReason(runs);
    if (free > 0 || (there?.free ?? 0) > 0 || (p0 && (slots.urgentFree || there?.urgentFree))) return 'מתחילה עכשיו';
    if (p0 && slots.urgentHeld === 'turn' && !slots.ramp) return turn(LOCAL);
    if (slots.ramp) return RAMP_REASON;
    return slots.pressure && !(p0 && slots.urgentHeld === 'slots') ? BUSY_REASON : CAP_REASON;
  }

  /**
   * Task 3367: the machine a queued task waits for (leases.ts gates on it for a p0), and whether it is ready to start there:
   *  - held: its load or memory holds it back (waitReason: BUSY_REASON here, `<node> עמוס` on the node it is placed on), or it
   *    is over its load and another p0 starts there first (`turn`: it needs nobody's room);
   *  - ready: there is room and its start is under way or due in the next fill ("מתחילה עכשיו"). The room must still wait
   *    for it: a lease granted in between takes it back, and the task is held again.
   * Null when something else holds it (its worker, a retry, the queue stopped), or it waits for a slot, not the machine.
   */
  waitsForMachine(t: TaskRow, slots: SlotsView): { machine: string; ready: boolean; turn?: boolean } | null {
    const why = this.waitReason(t, slots);
    if (why === BUSY_REASON) return { machine: LOCAL, ready: false };
    if (why === turnReason(t.machine ?? LOCAL) || (why === RAMP_REASON && p0PastLoad(t))) return { machine: t.machine ?? LOCAL, ready: false, turn: true };
    if (t.machine && t.machine !== LOCAL && why === `${t.machine} עמוס`) return { machine: t.machine, ready: false };
    if (why !== 'מתחילה עכשיו') return null;
    const at = this.starting.get(t.id);
    if (at) return { machine: at, ready: true };
    if (t.machine) return { machine: t.machine, ready: true };
    const node = this.nodeCandidate(t);
    const there = node ? this.nodeSlots().find((n) => n.name === node.def.name) : undefined;
    // In fill()'s order: a node with room, here, here past the load, a node past its load.
    const onNode = there && (there.free > 0 || (slots.free <= 0 && !slots.urgentFree && !!there.urgentFree));
    return { machine: onNode ? there.name : LOCAL, ready: true };
  }

  /** Who opened a task (`opened-by:`), and the lead it escalates to: its project's lead, else the standing worker's, else the manager. */
  private openerAndLead(t: TaskRow, worker?: string | null): { opener: string | undefined; lead: string } {
    const opener = (JSON.parse(t.labels || '[]') as string[]).find((l) => l.startsWith('opened-by:'))?.slice('opened-by:'.length);
    const lead = (t.project ? projectLead(this.store, t.project) : undefined)
      ?? (worker ? getIdentity(this.store, worker)?.reports_to ?? undefined : undefined) ?? this.cfg.managerId;
    return { opener, lead };
  }

  /**
   * #408: a p0 handed to a standing worker that is on another task does not wait for it (on 02/11 the prod backup
   * waited 1.5 hours behind an open task, in silence). It never started, so nothing of it is the worker's yet: it
   * runs now in a clean task worker (dir-0012), like any task opened without an assignee. The opener, the lead and
   * the worker hear it; the task's brief says whose it was.
   */
  private handOffP0(t: TaskRow): TaskRow | null {
    const worker = t.identity!;
    const name = getIdentity(this.store, worker)?.name ?? worker;
    const other = this.store.db.prepare(`SELECT id, ref, title FROM tasks WHERE identity = ? AND id != ? AND state IN ('queued','running','resting','open','interrupted')
      AND (state != 'queued' OR started_at IS NOT NULL) ORDER BY started_at DESC LIMIT 1`).get(worker, t.id) as { id: number; ref: string | null; title: string } | undefined;
    const on = other ? `${other.ref ?? `#${other.id}`} (${other.title})` : 'another task';
    const labels = [...new Set([...(JSON.parse(t.labels || '[]') as string[]), `assigned-to:${worker}`])];
    const body = [`**הערת hq:** המשימה הוקצתה ${pre('ל', name)} (\`${worker}\`), שעסוק ב-${other ? on : 'משימה אחרת'}. היא ב-p0, ולכן עלתה מיד בעובד נקי ולא חיכתה לו. אם צריך ממנו ידע, שואלים אותו ב-\`tell\`.`, t.body].filter(Boolean).join('\n\n');
    const r = this.store.db.prepare(`UPDATE tasks SET identity = NULL, labels = ?, body = ?, updated_at = ? WHERE id = ? AND identity = ? AND started_at IS NULL`)
      .run(JSON.stringify(labels), body, this.store.now(), t.id, worker);
    if (!r.changes) return null;
    this.store.emit('task.p0_handed_off', worker, { id: t.id, from: worker, busy_with: other?.id ?? null });
    const { opener, lead } = this.openerAndLead(t, worker);
    const line = `Task ${t.ref ?? `#${t.id}`} (${t.title}) at p0 was assigned to ${name}, who is busy with ${on}. So it does not wait, it starts now in a clean worker.`;
    for (const to of new Set([opener, lead].filter((x): x is string => !!x && x !== worker))) {
      this.mailbox.tell({ msg_id: `task-${t.id}-p0-handoff-${to}`, from: 'hq', to, kind: 'system', priority: 'next', body: line });
    }
    this.mailbox.tell({ msg_id: `task-${t.id}-p0-handoff-${worker}`, from: 'hq', to: worker, kind: 'system', priority: 'next',
      body: `${line} If its worker asks you something, that is why.` });
    return { ...t, identity: null, labels: JSON.stringify(labels), body };
  }

  /**
   * #408: a p0 that has not started LATE_START_MS after it was opened is not silent (any other can wait): its opener, its lead and
   * the standing worker it waits for hear once why it waits (waitReason). Out of the queue on purpose (needs-decision)
   * or out of tonight's scope is not waiting: that was told, or was his call.
   */
  lateStarts(): number[] {
    if (!this.store.toggle('escalation')) return [];
    // Out of tonight's scope (night.ts) it is not meant to start: his scope is the command (dir-0003).
    const scope = this.scope();
    const rows = this.store.db.prepare(`SELECT * FROM tasks WHERE state = 'queued' AND started_at IS NULL AND priority = 0 AND created_at <= @cutoff
      AND NOT EXISTS (SELECT 1 FROM json_each(labels) WHERE value IN ('needs-decision', '${CANCELLED}'))
      AND (@scope IS NULL OR project IN (SELECT value FROM json_each(@scope)))`).all({ cutoff: this.store.now() - LATE_START_MS, scope: scope ? JSON.stringify(scope) : null }) as TaskRow[];
    const told: number[] = [];
    if (!rows.length) return told;
    const slots = this.slots();
    for (const t of rows) {
      if (this.starting.has(t.id)) continue;
      const { opener, lead } = this.openerAndLead(t, t.identity);
      // A standing worker it waits for hears it too: it may finish or hand over what holds it.
      const worker = t.identity && this.standing(t.identity) ? t.identity : undefined;
      const to = [...new Set([opener, lead].filter((x): x is string => !!x && x !== t.identity)), ...(worker ? [worker] : [])];
      const ids = to.map((id) => `task-${t.id}-late-start-${id}`);
      if (!ids.length || ids.every((id) => this.mailbox.get(id))) continue;
      const mins = Math.round((this.store.now() - t.created_at) / 60_000);
      const body = [`Task ${t.ref ?? `#${t.id}`} (${t.title}) at p${t.priority} has not started yet, ${mins} minutes after it was opened. Why: ${this.waitReason(t, slots)}.`,
        `If it cannot wait: suspend a less urgent running task for it (\`suspend_team\` with \`for: "t${t.id}"\`), free whoever it waits for, or close it and open it again without \`assignee\`.`].join('\n');
      const own = `Task ${t.ref ?? `#${t.id}`} (${t.title}) at p${t.priority}, assigned to you, has waited ${mins} minutes for you to be free. If the task you are on is only waiting, close or hand it over, or write to the opener that you will not get to it soon.`;
      to.forEach((id, i) => { if (!this.mailbox.get(ids[i]!)) this.mailbox.tell({ msg_id: ids[i]!, from: 'hq', to: id, kind: 'system', priority: 'next', body: id === worker ? own : body }); });
      this.store.emit('task.late_start', t.identity, { id: t.id, minutes: mins, to });
      told.push(t.id);
    }
    return told;
  }

  /**
   * Task 1605: a task whose shift was stopped mid-way (on 08/11 the watchdog stopped task 1599's as `unresponsive` while the
   * machine choked) goes back to the head of the queue and starts again by itself (fill). When it has not, STOPPED_NOTIFY_MS
   * later, its opener and the manager hear it once: which task, why it stopped, and why it is not up (waitReason). 1599 waited
   * 24 minutes in silence until yoav woke it by hand. And a task back on its feet (its shift live on it) that still reads
   * `interrupted` is running (#521; an hq restart can miss the `live`). Returns the tasks told of.
   */
  stoppedTasks(): number[] {
    const told: number[] = [];
    const now = this.store.now();
    const rows = this.store.db.prepare(`SELECT key, value FROM meta WHERE key LIKE 'task_stopped.%'`).all() as { key: string; value: string }[];
    const known = new Set(rows.map((r) => Number(r.key.slice('task_stopped.'.length))));
    for (const t of this.store.db.prepare(`SELECT * FROM tasks WHERE state = 'interrupted'`).all() as TaskRow[]) {
      const cur = t.identity ? this.shifts.current(t.identity) : undefined;
      if (cur && cur.task_id === t.id && cur.state === 'live') { if (!this.suspensions.held(t.id)) this.setTaskState(t.id, 'running'); }
      // Interrupted before this was deployed: its clock starts now (no burst of old notices at deploy), the reason unknown.
      else if (!known.has(t.id) && !this.suspensions.get(t.id)) { this.store.setMeta(STOPPED_META(t.id), JSON.stringify({ at: now, reason: null })); known.add(t.id); }
    }
    let slots: ReturnType<Scheduler['slots']> | undefined;
    // The queue switched off on purpose: nothing starts, and that is not news (its clocks keep, and tell once it is on).
    const quiet = !this.store.toggle('scheduler');
    // Out of the queue on purpose (needs-decision) or out of tonight's scope is not waiting: no notice for it.
    const queued = new Set(this.queue().map((q) => q.id));
    for (const r of this.store.db.prepare(`SELECT key, value FROM meta WHERE key LIKE 'task_stopped.%'`).all() as { key: string; value: string }[]) {
      const id = Number(r.key.slice('task_stopped.'.length));
      const t = this.task(id);
      // Started again (running, resting, done) or out of the queue on purpose: the stop is over.
      if (!t || !['interrupted', 'queued'].includes(t.state)) { this.store.db.prepare('DELETE FROM meta WHERE key = ?').run(r.key); continue; }
      let s: { at: number; reason: string | null; told?: boolean };
      try { s = JSON.parse(r.value); } catch { this.store.db.prepare('DELETE FROM meta WHERE key = ?').run(r.key); continue; }
      if (quiet || s.told || now - s.at < STOPPED_NOTIFY_MS || this.starting.has(id) || !queued.has(id)) continue;
      slots ??= this.slots();
      const { opener, lead } = this.openerAndLead(t, t.identity);
      const to = [...new Set([opener, this.cfg.managerId, lead].filter((x): x is string => !!x && x !== t.identity))];
      const mins = Math.round((now - s.at) / 60_000);
      const why = !s.reason ? 'its shift ended' : STOP_WORDS[s.reason] ?? (s.reason.startsWith('crash:') ? `its process died (${s.reason.slice(6).trim()})` : `its shift ended (\`${s.reason}\`)`);
      const body = [`Task ${t.ref ?? `#${t.id}`} (${t.title}), worker \`${t.identity ?? '—'}\`, stopped ${mins} minutes ago and has not started again. Why it stopped: ${why}.`,
        `Why it is not up: ${this.waitReason(t, slots)}.`,
        'hq starts it again by itself once it can. If it cannot wait: wake its worker with a `tell`, or free what holds the server.'].join('\n');
      for (const id2 of to) this.mailbox.tell({ msg_id: `task-${t.id}-stopped-${s.at}-${id2}`, from: 'hq', to: id2, kind: 'system', priority: 'next', body });
      this.store.setMeta(r.key, JSON.stringify({ ...s, told: true }));
      this.store.emit('task.stopped_not_resumed', t.identity, { id: t.id, minutes: mins, reason: s.reason, to });
      told.push(t.id);
    }
    return told;
  }

  private standing(identity: string): boolean {
    return isStandingWorker(getIdentity(this.store, identity), this.cfg.managerId);
  }

  /**
   * A standing worker is busy with another task (running, resting on a message, or interrupted mid-way), or is in
   * the middle of a conversation woken by a message between tasks. Its task waits; the conversation is not cut.
   */
  private workerBusy(identity: string, taskId: number): boolean {
    const other = this.store.db.prepare(`SELECT 1 FROM tasks WHERE identity = ? AND id != ? AND (state IN ('running','resting')
      OR (state IN ('open','interrupted') AND started_at IS NOT NULL)) LIMIT 1`).get(identity, taskId);
    if (other) return true;
    const cur = this.shifts.current(identity);
    return !!cur && cur.task_id !== taskId && (cur.task_id != null || this.shifts.midTurn(cur));
  }

  /**
   * Open a task worker under the project CEO (B.16) and hand it the task as its first prompt. False when the
   * task was closed while its worktree was being set up (no worker then).
   */
  private async start(t: TaskRow, machine: string = LOCAL): Promise<boolean> {
    const lead = t.project ? projectLead(this.store, t.project) : undefined;
    const OPENED_BY = 'opened-by:';
    const openedBy = (JSON.parse(t.labels || '[]') as string[]).find((l) => l.startsWith(OPENED_BY))?.slice(OPENED_BY.length);
    const identity = t.identity ?? `${t.project ?? 'company'}-t${t.id}`;
    // A Codex task (task 836) that has not started while the quota ran out (or reached the guard): out of the queue,
    // and the opener hears it. Never started on Claude instead: whoever opened it decides.
    const codexWhy = t.started_at == null && codexOf(t.labels) ? this.codexBlocked?.() : null;
    if (codexWhy) {
      const labels = [...new Set([...(JSON.parse(t.labels || '[]') as string[]), 'needs-decision'])];
      this.store.db.prepare('UPDATE tasks SET labels = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(labels), this.store.now(), t.id);
      this.onTaskFrozen?.(t.id, 'hq');
      this.store.emit('codex.task_refused', null, { task: t.id, why: codexWhy });
      this.mailbox.tell({ msg_id: `task-${t.id}-codex-quota-${this.store.now()}`, from: 'hq', to: openedBy ?? lead ?? this.cfg.managerId, priority: 'next',
        body: `Task ${t.ref ?? `#${t.id}`} (${t.title}) did not start on Codex: ${codexWhy}. It was marked needs-decision and left the queue, and did not move to Claude. `
          + 'To run it on Claude, close it (`close_team`) and open it again without `engine`.' });
      return false;
    }
    if (!t.identity) {
      const helper = !t.project && !!openedBy && getIdentity(this.store, openedBy)?.team === HELPER_TEAM;
      ensureRuntimeIdentity(this.store, { id: identity, ...taskWorkerName(this.store, t.id, helper), project: t.project,
        reports_to: openedBy ?? lead ?? this.cfg.managerId });
      this.store.db.prepare('UPDATE tasks SET identity = ? WHERE id = ?').run(identity, t.id);
    }
    // A task handed to a standing worker (open_team assignee) runs like a task worker's: its own worktree and a
    // new session. One handed to a lead or yoav runs where that identity runs: no worktree.
    const assigned = !!t.identity && this.standing(identity);
    const taskIdentity = !t.identity || assigned || (getIdentity(this.store, identity)?.team_kind === 'task');
    let ws: { path: string; note: string } | null = null;
    // Its worktree is being made (or looked at) where it was placed: it does not move to another machine now
    // (fallbackLocal, moveLocal; task 2218). Over before the launch, so a launch that fails there still moves it here.
    this.preparing.add(t.id);
    try {
      if (taskIdentity) {
        // Placed now, before the worktree: the worktree and every shift of the task follow it (shifts.taskMachine).
        if (!t.machine && machine !== LOCAL) {
          this.store.db.prepare('UPDATE tasks SET machine = ? WHERE id = ? AND machine IS NULL').run(machine, t.id);
          t = { ...t, machine };
        }
        try {
          ws = await this.prepareWorktree(t);
        } catch (e) {
          // Moved meanwhile: its start where it is now is the queue's (fill), not this one's.
          if (e instanceof TaskMoved) return false;
          // The node could not be reached: not a fault of the task. It goes back unplaced, and tries again (here, or
          // on a node that answers) after the backoff.
          if (e instanceof NodeUnreachable) {
            if (!t.worktree) this.store.db.prepare('UPDATE tasks SET machine = NULL WHERE id = ? AND worktree IS NULL').run(t.id);
            throw e;
          }
          // The base could not be fetched (origin/<default>): the task does not start from a local branch that may be
          // weeks behind. It waits and tries again after the backoff, unplaced (another machine may fetch), and
          // monitoring hears of it when it keeps failing.
          if (e instanceof BaseFetchFailed) {
            if (!t.worktree) this.store.db.prepare('UPDATE tasks SET machine = NULL WHERE id = ? AND worktree IS NULL').run(t.id);
            this.store.emit('task.base_fetch_failed', t.identity, { id: t.id, machine: t.machine ?? LOCAL, why: e.message.slice(0, 400) });
            this.startFailed(t.id, `fetch: ${e.message}`, `The worktree was not created: the \`git fetch\` of the main branch failed, and hq does not start a task from the local branch, which may be behind. hq keeps trying with a longer wait. Check the remote and the GitHub login on \`${t.machine ?? LOCAL}\`.`);
            throw e;
          }
          // #224: on a node, its worktree there is gone and its branch too: nothing there to go back to. It goes back to
          // the queue unplaced, not out of it. Any other failure there is what it is for a task here (below).
          if (e instanceof WorktreeGone && t.machine && t.machine !== LOCAL) {
            const cur = this.task(t.id);
            if (cur && await this.unpin(cur, e.message, false)) return false;
          }
          // Wrong machine, no repository, worktree and branch gone: retrying will not help. Out of the
          // queue (needs-decision) and the opener hears why.
          const labels = [...new Set([...(JSON.parse(t.labels || '[]') as string[]), 'needs-decision'])];
          this.store.db.prepare('UPDATE tasks SET labels = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(labels), this.store.now(), t.id);
          this.onTaskFrozen?.(t.id, 'hq');
          this.mailbox.tell({ msg_id: `task-${t.id}-worktree-failed-${this.store.now()}`, from: 'hq', to: openedBy ?? lead ?? this.cfg.managerId, priority: 'next',
            body: `Task ${t.ref ?? `#${t.id}`} (${t.title}) did not start: ${(e as Error).message}. It was marked needs-decision and left the queue.` });
          throw e;
        }
        // Closed (done, closed on GitHub…) during a long worktree_setup: no worker, and the worktree goes. Only a done
        // or closed task's: one that is not startable now for another reason keeps it (an open task's worktree is never removed).
        const now = this.task(t.id);
        if (!now || !['queued', 'open', 'interrupted'].includes(now.state)) {
          if (now && ended(now.state) && now.worktree) await this.closeWorktree(t.id);
          return false;
        }
        // Moved to another machine while its worktree was made or looked at there: its shift never spawns on the
        // machine it left, in a path that exists only there. Nothing moves a task while it is preparing (fallbackLocal,
        // moveLocal; fill skips a starting task): a guard for whatever path may yet.
        if ((now.machine ?? LOCAL) !== (t.machine ?? LOCAL) || (ws && now.worktree !== ws.path)) {
          this.store.emit('task.start_moved', t.identity ?? null, { id: t.id, machine: t.machine ?? LOCAL, now: now.machine ?? LOCAL });
          return false;
        }
      }
    } finally {
      this.preparing.delete(t.id);
    }
    // A standing worker starts each task clean: a new session, not its previous task's or a conversation's. A
    // restart of this same task (crash, stuck) follows the usual resume rules.
    const fresh = assigned && this.shifts.last(identity)?.task_id !== t.id;
    // Composed before the launch: between the running state and the message there is nothing to wait for.
    const context = await this.taskContext(t);
    const suspended = this.suspensions.comingBack(t.id);
    let row;
    try {
      // spareTurn: a message may have started a turn during the worktree setup. The task waits for it, no backoff.
      row = await this.shifts.request(identity, { kind: 'work', reason: 'task', taskId: t.id, cwd: ws?.path, forceNew: fresh, spareTurn: fresh });
    } catch (e) {
      this.suspensions.came(t.id, false);
      if (!(e instanceof ShiftBusyError)) {
        // #224: a launch that failed (spawn, systemd) tries again after a longer backoff; his inbox hears nothing.
        this.startFailed(t.id, `launch: ${(e as Error).message}`);
        throw e;
      }
      this.lastStartAt.delete(t.id);
      return false;
    }
    this.suspensions.came(t.id, true);
    // The identity already had a live shift (no new launch): bind the task to it so its end closes the loop.
    if (row.task_id !== t.id) this.shifts.setFields(row.id, { task_id: t.id });
    const set = this.store.db.prepare(`UPDATE tasks SET state = 'running', shift_id = ?, started_at = COALESCE(started_at, ?), updated_at = ?
      WHERE id = ? AND state != 'done'`).run(row.id, this.store.now(), this.store.now(), t.id);
    if (!set.changes) {
      // Closed while the shift was starting: a task worker's shift does not run (a standing identity's shift is its own).
      if (taskIdentity) await this.shifts.stop(row.id, 'task_done', row.started_at);
      return false;
    }
    this.store.emit('task.state', identity, { id: t.id, state: 'running', shift: row.id });
    // One prompt per run of the shift: a resumed run gets the task again (the old prompt id would be a no-op).
    // After a safeguards' stop it went on without the brief, which may be what was stopped (fresh-conversation.ts): not again here either, nor what quotes it: the conditions for the end, and why the task exists.
    const stopped = this.briefHeld(t.id);
    this.mailbox.tell({ msg_id: `task-${t.id}-${row.id}-${row.started_at}`, from: openedBy ?? lead ?? 'hq', to: identity, priority: 'next',
      body: [stopped ? `משימה ${t.id} ממשיכה מה-\`handoff\`. ההנחיה המקורית לא מצורפת בכוונה: מנגנון הבטיחות עצר בקשה בשיחה קודמת שלה. מה שנעצר נשאר סגור, ואם חסר משהו להמשך, שואלים את מי שפתח את המשימה.`
        : `Task ${t.ref ?? `#${t.id}`}: ${t.title}`, suspended, ws?.note, assigned ? this.standingNote(t, openedBy ?? lead) : null, stopped ? null : t.body, checksNote(this.store, t.id, { words: !stopped }), this.promptNote(), stepList(loadNames(this.cfg.companyDir, this.cfg.managerId)), stopped ? null : context]
        .filter(Boolean).join('\n\n') });
    return true;
  }

  /** A safeguards' stop took the task out of its conversation: what its brief says, and what quotes it, is not sent to the worker again. */
  briefHeld(id: number): boolean {
    return this.store.db.prepare('SELECT 1 FROM shifts WHERE task_id = ? AND end_reason = ? LIMIT 1').get(id, MODEL_FRESH) != null;
  }

  /** A standing worker has no task-worker prompt: how this task is done and closed comes with the task. */
  private standingNote(t: TaskRow, opener: string | undefined): string {
    return ['**How to close the task:**', ...taskSteps(t.project, this.cfg.companyDir, { standing: true, opener })].join('\n');
  }

  private invalidReported = new Map<string, number>();

  private dormant(project: string | null): boolean {
    if (!project) return false;
    const ch = readCharter(this.cfg.companyDir, project);
    if (ch?.status === 'invalid' && this.store.now() - (this.invalidReported.get(project) ?? -Infinity) > 60 * 60_000) {
      this.invalidReported.set(project, this.store.now());
      this.store.emit('charter.invalid', null, { project, error: ch.error });
    }
    return noWorkers(ch);
  }

  /** The charter checkout a stored worktree belongs to: <checkout>/<worktree_dir>/<name>, nothing else. */
  private checkoutOf(t: Pick<TaskRow, 'project' | 'worktree'>) {
    const ch = t.project ? readCharter(this.cfg.companyDir, t.project) : null;
    const c = ch?.checkouts.find((x) => dirname(t.worktree!) === join(x.path, ch.worktreeDir));
    return { ch, c };
  }

  /**
   * The task's worktree (B.5): created on first start in the charter's checkout, reused (or brought back
   * on its branch) on a resume. A project without a checkout in its charter runs in hq's default cwd.
   */
  async prepareWorktree(t: Pick<TaskRow, 'id' | 'project' | 'worktree' | 'labels' | 'started_at'> & { identity?: string | null; machine?: string | null }): Promise<{ path: string; note: string } | null> {
    const ch = t.project ? readCharter(this.cfg.companyDir, t.project) : null;
    const ws = this.workspacesFor(t.machine);
    if (t.worktree) {
      const ok = await this.checkWorktree(t, true);
      if (ok.state === 'missing') throw new WorktreeGone(`task ${t.id}: ${ok.error}`);
      if (ok.state === 'not_worktree') throw new Error(ok.error);
      if (ok.cause) throw ok.cause;
      return { path: t.worktree, note: worktreeNote(t.worktree, ch) + nodeNote(t.machine, this.mailbox.names.owner.name, !!(t.machine && this.nodes?.get(t.machine)?.def.keys)) + this.charterNote(t) };
    }
    // Started before hq made worktrees: its session and work live where it ran (hq's default cwd and
    // a worktree the worker made itself). Moving it would orphan both.
    if (t.started_at != null) return null;
    if (!ch) return null;
    const repoLabel = (JSON.parse(t.labels || '[]') as string[]).find((l) => l.startsWith('repo:'))?.slice(5);
    const c = ws.checkout(ch, repoLabel);
    if (!c) return null;
    const w = await ws.create(ch, c, `company-t${t.id}`);
    // Recorded only while the task is still where it was made: one that moved meanwhile (another machine, or another
    // worktree already) does not get a path that does not exist where it runs now. The one made here is no task's: it
    // closes here like any (preserved first), and the start stops (task 2218).
    const set = this.store.db.prepare(`UPDATE tasks SET worktree = ?, updated_at = ? WHERE id = ? AND worktree IS NULL AND COALESCE(machine, ?) = ?`)
      .run(w.path, this.store.now(), t.id, LOCAL, t.machine ?? LOCAL);
    if (!set.changes) {
      const now = this.task(t.id);
      this.store.emit('task.worktree_dropped', t.identity ?? null, { id: t.id, path: w.path, machine: t.machine ?? LOCAL, now: now?.machine ?? LOCAL });
      this.store.bg(ws.close(w.path, c.defaultBranch).then((r) => {
        if (r.error && r.error !== 'missing') this.store.emit('task.worktree_close_failed', t.identity ?? null, { id: t.id, path: w.path, machine: t.machine ?? LOCAL, error: r.error });
      }, (e: Error) => this.store.emit('task.worktree_close_failed', t.identity ?? null, { id: t.id, path: w.path, machine: t.machine ?? LOCAL, error: e.message })), 'task.worktree_dropped.close');
      throw new TaskMoved(`task ${t.id} moved from ${t.machine ?? LOCAL} while its worktree there was made`);
    }
    this.store.emit('task.worktree', null, { id: t.id, path: w.path, branch: w.branch, base: w.base });
    return { path: w.path, note: worktreeNote(w.path, ch, w.branch, w.base) + nodeNote(t.machine, this.mailbox.names.owner.name, !!(t.machine && this.nodes?.get(t.machine)?.def.keys)) + staleNote(w.stale) + this.charterNote(t) + movedNote(t) };
  }

  /**
   * The one check of a task's worktree (task 1730), before a shift is spawned in it and before it is closed. A
   * directory that is there and is a linked worktree of the checkout is fine. One that is gone comes back from its
   * branch, else from refs/company/preserved/<task> (restore; never for a close), and the task goes on. Nothing to
   * bring it back from: `missing`, and the caller fails with WORKTREE_MISSING, not with "claude not found".
   * On a node the same runs there (RemoteWorkspaces.ensure); a close there is refused by close() itself (NOT_LINKED).
   */
  async worktreeOk(id: number, opts: { restore?: boolean } = {}): Promise<WorktreeCheck> {
    const t = this.task(id);
    if (!t?.worktree) return { state: 'none', path: null };
    const ok = await this.checkWorktree(t, opts.restore ?? true);
    this.afterCheck(t, ok, opts.restore ?? true);
    return ok;
  }

  /** What a check leaves behind: a lost worktree told of once, a good one clears an old close count (a task reopened). */
  private afterCheck(t: TaskRow, ok: WorktreeCheck, restore: boolean): void {
    if (!restore || ended(t.state)) return;
    // The wake that waits for this takes it as it is, not another look (no loop of looks on a node that does not answer).
    this.lastCheck.set(t.id, { path: t.worktree!, at: this.store.now(), check: ok });
    if (ok.state === 'missing' || ok.state === 'not_worktree') this.worktreeLost(t, ok);
    if (ok.state === 'ok' || ok.state === 'restored') this.closeTriesReset(t.id);
  }

  /** Restores in flight, one per task: a wake, a start and the hourly look all wait for the same one, never two side by side. */
  private restoring = new Map<number, { identity: string | null; p: Promise<WorktreeCheck> }>();
  /** The last look per task: a spawn soon after takes it (CHECKED_FRESH_MS; a lost one LOST_FRESH_MS), with no ssh round per wake. */
  private lastCheck = new Map<number, { path: string; at: number; check: WorktreeCheck }>();

  /** A worktree of this identity's task is being brought back: its messages wait (mailbox.waitsForStart), not expire. */
  restoringFor(identity: string): boolean {
    for (const r of this.restoring.values()) if (r.identity === identity) return true;
    return false;
  }

  /**
   * Before a shift spawns in a task's worktree (shifts.ts). Here and there: answered at once (`ok`, or the lost check).
   * Anything that needs git work (a directory that is gone here, or any look on a node) runs in the background, and
   * this says `restoring`: the shift does not start now (ShiftBusyError), the message waits, and when the look is over
   * the task's queued messages are delivered again (a wake then finds it there, or lost and fails at once).
   * wait: the caller would rather wait for that look than not start (an account switch, whose shift is still running).
   */
  async worktreeForSpawn(id: number, opts: { wait?: boolean } = {}): Promise<WorktreeCheck> {
    const t = this.task(id);
    if (!t?.worktree) return { state: 'none', path: null };
    const local = !t.machine || t.machine === LOCAL;
    const now = this.store.now();
    if (!this.restoring.has(id)) {
      if (local && existsSync(t.worktree)) return this.worktreeOk(id);
      const last = this.lastCheck.get(id);
      const lost = !!last && ['missing', 'not_worktree', 'not_restored'].includes(last.check.state);
      // Here the directory is gone: a verdict on one that was there says nothing now. `unknown` is reused: a new look on
      // every redelivery would never end.
      const wasThere = local && !!last && ['ok', 'restored', 'not_worktree'].includes(last.check.state);
      if (last && last.path === t.worktree && !wasThere && now - last.at < (lost ? LOST_FRESH_MS : CHECKED_FRESH_MS)) return last.check;
    }
    const p = this.checkWorktree(t, true);
    this.store.bg(p.then(async (ok) => {
      this.afterCheck(t, ok, true);
      if (!t.identity) return;
      const queued = this.store.db.prepare(`SELECT id FROM messages WHERE to_identity = ? AND state = 'queued' ORDER BY created_at`).all(t.identity) as { id: string }[];
      for (const m of queued) await this.mailbox.deliver(m.id, true).catch(() => {});
    }), 'scheduler.worktree_restore');
    return opts.wait ? p : { state: 'restoring', path: t.worktree };
  }

  /** An open task whose worktree can't be brought back: an event and one message to the worktrees' owner, once per path. */
  private worktreeLost(t: TaskRow, ok: WorktreeCheck): void {
    const key = `worktree_missing.${t.id}`;
    if (this.store.getMeta(key) === t.worktree) return;
    this.store.setMeta(key, t.worktree!);
    this.store.emit('task.worktree_missing', t.identity, { id: t.id, path: t.worktree, state: ok.state, machine: t.machine ?? LOCAL, error: `${WORKTREE_MISSING}: ${ok.error}` });
    const why = ok.state === 'missing'
      ? `נמחק, יחד עם הענף \`${basename(t.worktree!)}\` ועם \`refs/company/preserved/${basename(t.worktree!)}\`, ואין ממה לשחזר אותו`
      : 'קיים, אבל אינו worktree מקושר של ה-checkout, ו-hq לא מריץ בו עובד';
    this.mailbox.tell({ msg_id: `task-${t.id}-worktree-missing-${this.store.now()}`, from: 'hq', to: this.worktreesOwner(), kind: 'system', priority: 'next',
      body: `משימה ${t.ref ?? `#${t.id}`} (${t.title}) פתוחה, וה-worktree שלה \`${t.worktree}\`${t.machine && t.machine !== LOCAL ? ` ב-\`${t.machine}\`` : ''} ${why}. `
        + 'הודעה שתעיר את העובד שלה תיכשל מיד עם `worktree_missing`. צריך להחליט: לסגור את המשימה, או לפתוח אותה מחדש.' });
  }

  /** restore: through `restoring`, one at a time per task. A close only looks (lookWorktree). */
  private checkWorktree(t: Pick<TaskRow, 'id' | 'project' | 'worktree'> & { identity?: string | null; machine?: string | null }, restore: boolean): Promise<WorktreeCheck> {
    if (!restore) return this.lookWorktree(t);
    const cur = this.restoring.get(t.id);
    if (cur) return cur.p;
    const p = this.restoreWorktree(t).finally(() => this.restoring.delete(t.id));
    this.restoring.set(t.id, { identity: t.identity ?? null, p });
    return p;
  }

  /** Before a close, here only: is it there, and a linked worktree (after repairGitFile). On a node, close() refuses one itself. */
  private async lookWorktree(t: Pick<TaskRow, 'project' | 'worktree'> & { machine?: string | null }): Promise<WorktreeCheck> {
    const path = t.worktree!;
    const { c } = this.checkoutOf(t);
    if (t.machine && t.machine !== LOCAL) return { state: 'unknown', path };
    if (!existsSync(path)) return { state: 'missing', path };
    const ws = this.workspaces;
    if (await ws.isLinkedWorktree(path) || (await ws.repairGitFile(path) && await ws.isLinkedWorktree(path))) return { state: 'ok', path };
    return { state: 'not_worktree', path, error: `${path} is ${NOT_LINKED}${c ? ` of ${c.path}` : ''}` };
  }

  private async restoreWorktree(t: Pick<TaskRow, 'id' | 'project' | 'worktree'> & { identity?: string | null; machine?: string | null }): Promise<WorktreeCheck> {
    const path = t.worktree!;
    const local = !t.machine || t.machine === LOCAL;
    const { ch, c } = this.checkoutOf(t);
    // An unreadable charter may be a passing typo: no verdict now.
    if (ch?.status === 'invalid') return { state: 'unknown', path };
    // A path put on the task by hand, outside every charter checkout's worktree_dir, that is there: not hq's to judge.
    if (!c && local && existsSync(path)) return { state: 'ok', path };
    try {
      // Not under a charter checkout's worktree_dir (a path put on the task by hand): <checkout>/<dir>/<task> is assumed, as always.
      const look = () => this.workspacesFor(t.machine).ensure(path, c?.path, ch ?? undefined);
      const there = local && existsSync(path);
      // Removed in the middle of the look: looked at once more, as one that is gone. Not by the close of its task.
      const r = await look().catch((e) => {
        const now = this.task(t.id);
        if (there && !existsSync(path) && now?.worktree === path && !ended(now.state)) return look();
        throw e;
      });
      if (!r) {
        return { state: 'missing', path, error: `the worktree ${path} is gone, and so are its branch ${basename(path)} and refs/company/preserved/${basename(path)}` };
      }
      if (r === 'restored') {
        this.store.emit('task.worktree_restored', t.identity ?? null, { id: t.id, path, machine: t.machine ?? LOCAL });
        this.store.db.prepare('DELETE FROM meta WHERE key = ?').run(`worktree_missing.${t.id}`);
        return { state: 'restored', path };
      }
      return { state: 'ok', path };
    } catch (e) {
      const error = (e as Error).message;
      if (error.includes(NOT_LINKED)) return { state: 'not_worktree', path, error };
      // Brought back and its worktree_setup failed (the tree went again, the branch stays): nothing to spawn in now.
      if (/worktree_setup failed/.test(error) || (local && !existsSync(path))) return { state: 'not_restored', path, error, cause: e as Error };
      return { state: 'unknown', path, error, cause: e as Error };
    }
  }

  /**
   * Every open task's worktree here, once an hour (task 1730): one that went missing comes back now, not when a message
   * finds it gone, and one that is there is locked (HQ_LOCK) if it is not yet. One with nothing to bring it back from is
   * told to the worktrees' owner, once per task. Tasks on a node are checked when a shift starts there (worktreeForSpawn).
   */
  async checkOpenWorktrees(): Promise<{ restored: number[]; missing: number[] }> {
    const out = { restored: [] as number[], missing: [] as number[] };
    const rows = this.store.db.prepare(`SELECT * FROM tasks WHERE state NOT IN ('done','closed') AND worktree IS NOT NULL AND (machine IS NULL OR machine = ?)`).all(LOCAL) as TaskRow[];
    for (const t of rows) {
      if (this.starting.has(t.id)) continue;
      if (existsSync(t.worktree!) && !this.restoring.has(t.id)) {
        // One from before the lock (task 1730) gets it here, not only on its next start.
        if (this.workspaces.lockReason(t.worktree!) == null && await this.workspaces.isLinkedWorktree(t.worktree!)) {
          await this.workspaces.lock(t.worktree!).catch(() => {});
        }
        continue;
      }
      const ok = await this.checkWorktree(t, true);
      this.afterCheck(t, ok, true);
      if (ok.state === 'restored') out.restored.push(t.id);
      if (ok.state === 'missing') out.missing.push(t.id);
    }
    return out;
  }

  /** Who hears of the worktrees' failures: the area's owner in the engine's charter, else the manager. */
  private worktreesOwner(): string {
    return areaOwnerOf(this.cfg.companyDir, WORKTREES_DOC) ?? this.cfg.managerId;
  }

  /**
   * A company-level worker (design's tom) on another project's task: its system prompt has no charter (it has
   * no project), so the task says where the charter is (skills, deviations, deploy).
   */
  private charterNote(t: { project: string | null; identity?: string | null }): string {
    if (!t.project || !t.identity) return '';
    const i = getIdentity(this.store, t.identity);
    if (!i || i.project === t.project) return '';
    return `\n**The charter:** the task is in the project \`${t.project}\`. Read its charter before you start: \`${join(this.cfg.companyDir, 'projects', `${t.project}.md`)}\`.`;
  }

  /**
   * The whole worktree path of a task, with no worker: create in the charter's checkout, look inside,
   * close (preserve + remove). Works on a dormant project too; that is what it is for.
   */
  async dryRunWorktree(project: string) {
    const ch = readCharter(this.cfg.companyDir, project);
    if (!ch) throw new Error(`no charter for ${project}`);
    const c = this.workspaces.checkout(ch);
    if (!c) throw new Error(`charter of ${project} names no checkout`);
    const w = await this.workspaces.create(ch, c, `company-dryrun-${this.store.now().toString(36)}`);
    let inside: Awaited<ReturnType<Workspaces['inspect']>> | { error: string };
    try { inside = await this.workspaces.inspect(w.path); } catch (e) { inside = { error: (e as Error).message }; }
    const closed = await this.workspaces.close(w.path, c.defaultBranch);
    const result = { project, status: ch.status, machine: ch.machine, checkout: c, worktree: w, inside, closed };
    this.store.emit('task.worktree_dry_run', null, result);
    return result;
  }

  /**
   * Task done: preserve and remove its worktree (B.5). Only a worktree inside a charter checkout's
   * worktree_dir is touched (never a path someone put on the task by hand). Failures are events, and
   * sweep() retries them; the task stays done.
   */
  private closeAttemptAt = new Map<number, number>();
  /** Closes under way: a conversation with the worker waits for it, or its directory goes from under it. */
  readonly closing = new Map<number, Promise<void>>();
  private closeWorktree(id: number): Promise<void> {
    const t = this.task(id);
    // Only an ended task's (done or closed): an open task's worktree is never removed.
    if (!t?.worktree || !ended(t.state)) return Promise.resolve();
    this.closeAttemptAt.set(id, this.store.now());
    const { ch, c } = this.checkoutOf(t);
    // An unreadable charter may be a passing typo: keep the path, retryCloses tries again later.
    if (!ch || ch.status === 'invalid') return Promise.resolve();
    if (!c) {
      this.store.emit('task.worktree_close_failed', t.identity, { id, path: t.worktree, error: 'not inside a charter checkout worktree_dir: left alone' });
      this.store.db.prepare('UPDATE tasks SET worktree = NULL WHERE id = ? AND worktree = ?').run(id, t.worktree);
      return Promise.resolve();
    }
    const run = (async () => {
      if (t.identity) await this.shifts.endRestCompaction(t.identity);
      // The worker may still be exiting: let its unit go first.
      const live = t.identity ? this.shifts.current(t.identity) : undefined;
      if (live && live.task_id === id) return;
      this.closeTaskTmp(t);
      // Through worktreeOk: a directory that is not a linked worktree is never handed to `git worktree remove`.
      const ok = await this.checkWorktree(t, false);
      if (ok.state === 'not_worktree') return this.notLinked(t, ok.error!);
      let r: CloseResult;
      try {
        r = await this.workspacesFor(t.machine).close(t.worktree!, c.defaultBranch);
      } catch (e) {
        // A node that is gone from the config, did not answer or timed out: a failed try like any, counted.
        const error = (e as Error).message;
        this.closeFailed(t, error);
        this.store.emit('task.worktree_close_failed', t.identity, { id, path: t.worktree, machine: t.machine ?? LOCAL, error });
        return;
      }
      if (r.error?.includes(NOT_LINKED)) return this.notLinked(t, r.error); // on a node: close() there refused it
      if (r.removed || r.error === 'missing') {
        this.store.db.prepare('UPDATE tasks SET worktree = NULL WHERE id = ? AND worktree = ?').run(id, t.worktree);
        this.closeAttemptAt.delete(id);
        this.closeTriesReset(id);
      } else this.closeFailed(t, r.error ?? 'not removed');
      this.store.emit(r.error && r.error !== 'missing' ? 'task.worktree_close_failed' : 'task.worktree_closed', t.identity, { id, ...r });
    })();
    this.closing.set(id, run);
    this.store.bg(run.finally(() => this.closing.delete(id)), 'task.worktree.close');
    return run;
  }

  /**
   * The task's TMPDIR (/tmp/t<N>, the number in its worktree's name, as shift-host tmp-dir.ts gave it) goes with its
   * worktree, on the machine it ran on (task 3209): before, it waited for disk-clean, hours to a day after close. Only
   * that directory, only when hq made it for this task (its mark), and only when nothing holds it (cleanTaskTmp in
   * scripts/disk-clean.mjs); otherwise it stays, and the event
   * names who holds it: disk-clean is the net for it, where the config lets it clean the whole machine. Always scripts/task-tmp-clean.mjs in a child process, here as on a
   * node, with a timeout: the /proc scan, du and rm of gigabytes never block hq. In the background, beside the worktree's
   * close, so a node that hangs does not hold up the closes after it. Once per task (a close may be retried); one that
   * threw, again with the next try.
   */
  private tmpTried = new Set<number>();
  private tmpRunning = new Set<number>();
  private closeTaskTmp(t: TaskRow): void {
    const n = Number(/\/company-t(\d+)(?:-[^/]*)?$/.exec(t.worktree ?? '')?.[1]);
    if (!n || this.tmpTried.has(t.id) || this.tmpRunning.has(t.id)) return;
    const machine = t.machine ?? LOCAL;
    const run = async () => {
      let r: TaskTmpResult;
      try {
        if (machine === LOCAL) r = await this.taskTmpHere(n, t.worktree!);
        else {
          const ws = this.workspacesFor(machine);
          if (!ws.removeTaskTmp) return;
          r = await ws.removeTaskTmp(n, t.worktree!);
        }
      } catch (e) {
        this.store.emit('task.tmp_remove_failed', t.identity, { id: t.id, machine, error: (e as Error).message.slice(0, 300) });
        return;
      }
      this.tmpTried.add(t.id);
      if (r.removed) this.store.emit('task.tmp_removed', t.identity, { id: t.id, machine, path: r.path, freed: r.freed });
      else if (r.held) this.store.emit('task.tmp_kept', t.identity, { id: t.id, machine, path: r.path, held: r.held });
      else if (r.error) this.store.emit('task.tmp_remove_failed', t.identity, { id: t.id, machine, path: r.path, error: r.error });
    };
    this.tmpRunning.add(t.id);
    this.store.bg(run().finally(() => this.tmpRunning.delete(t.id)), 'task.tmp.close');
  }

  /** scripts/task-tmp-clean.mjs here, in a child process (closeTaskTmp). */
  private taskTmpHere(n: number, worktree: string): Promise<TaskTmpResult> {
    const o = this.cfg.taskTmp ?? { dir: '/tmp' };
    const args = [TASK_TMP_SCRIPT, String(n), '--worktree', worktree, '--tmp', o.dir, ...(o.dockerBin ? ['--docker', o.dockerBin] : [])];
    return new Promise((res, rej) => execFile(process.execPath, args, { timeout: TASK_TMP_TIMEOUT_MS, maxBuffer: 1 << 20 }, (e, out) => {
      if (e) return rej(e);
      try { res(JSON.parse(String(out).trim().split('\n').pop() ?? '') as TaskTmpResult); } catch { rej(new Error(`task-tmp-clean: ${String(out).slice(-400)}`)); }
    }));
  }

  /**
   * A done task's directory that is not a linked worktree (577, 619 and 750: 856 failures in three loops): marked, and
   * not tried again. The task lets go of the path (`task.worktree_not_linked` keeps it); here, leftovers-gc reports the
   * directory (not_worktree). One on a node is told to the worktrees' owner at once too: a node that is down or portable is not swept.
   */
  private notLinked(t: TaskRow, error: string): void {
    this.store.db.prepare('UPDATE tasks SET worktree = NULL WHERE id = ? AND worktree = ?').run(t.id, t.worktree);
    this.closeAttemptAt.delete(t.id);
    this.closeTriesReset(t.id);
    this.store.emit('task.worktree_not_linked', t.identity, { id: t.id, path: t.worktree, machine: t.machine ?? LOCAL, error });
    if (t.machine && t.machine !== LOCAL) {
      this.mailbox.tell({ msg_id: `task-${t.id}-worktree-not-linked-${this.store.now()}`, from: 'hq', to: this.worktreesOwner(), kind: 'system', priority: 'next',
        body: `משימה ${t.ref ?? `#${t.id}`} נסגרה, והתיקייה שלה ב-\`${t.machine}\`, \`${t.worktree}\`, אינה worktree מקושר של ה-checkout. hq לא מסיר אותה ולא ינסה שוב. צריך לבדוק אותה שם ולהסיר ביד.` });
    }
  }

  private closeTriesReset(id: number): void {
    this.store.db.prepare('DELETE FROM meta WHERE key = ?').run(CLOSE_META(id));
  }

  /** A close that failed: counted (CLOSE_TRIES), and at the last one the worktrees' owner hears once, with the error. */
  private closeFailed(t: TaskRow, error: string): void {
    const prev = JSON.parse(this.store.getMeta(CLOSE_META(t.id)) ?? '{"n":0}') as { n: number; path?: string };
    const n = (prev.path && prev.path !== t.worktree ? 0 : prev.n) + 1; // another worktree than the one that failed: from 1
    this.store.setMeta(CLOSE_META(t.id), JSON.stringify({ n, at: this.store.now(), path: t.worktree }));
    if (n !== CLOSE_TRIES) return;
    this.store.emit('task.worktree_close_gave_up', t.identity, { id: t.id, path: t.worktree, machine: t.machine ?? LOCAL, tries: n, error });
    this.mailbox.tell({ msg_id: `task-${t.id}-worktree-close-gave-up-${this.store.now()}`, from: 'hq', to: this.worktreesOwner(), kind: 'system', priority: 'next',
      body: `ה-worktree של משימה ${t.ref ?? `#${t.id}`} שנסגרה, \`${t.worktree}\`${t.machine && t.machine !== LOCAL ? ` ב-\`${t.machine}\`` : ''}, לא הוסר אחרי ${n} ניסיונות, ו-hq הפסיק לנסות. `
        + `השגיאה האחרונה: ${error.slice(0, 300)}\nצריך לבדוק ולהסיר ביד (העבודה שלא קומטה נשמרת ב-\`refs/company/preserved/${basename(t.worktree!)}\` לפני הסרה).` });
  }

  /**
   * Done tasks whose worktree is still there (a close failed, or hq restarted mid-close): tried again with a growing
   * wait (closeBackoffMs), CLOSE_TRIES times in all, then left alone: the owner was told once, and no event is written
   * every round. One that gave up here and is gone since lets go of its path.
   */
  async retryCloses(): Promise<void> {
    const rows = this.store.db.prepare(`SELECT id, worktree, machine FROM tasks WHERE state = 'done' AND worktree IS NOT NULL`).all() as { id: number; worktree: string; machine: string | null }[];
    const now = this.store.now();
    for (const { id, worktree, machine } of rows) {
      if (now - (this.closeAttemptAt.get(id) ?? -Infinity) < 10 * 60_000) continue;
      const st = JSON.parse(this.store.getMeta(CLOSE_META(id)) ?? '{"n":0}') as { n: number; at?: number; path?: string };
      if (st.path && st.path !== worktree) st.n = 0; // another worktree than the one that failed
      if (st.n >= CLOSE_TRIES) {
        if ((!machine || machine === LOCAL) && !existsSync(worktree)) {
          this.store.db.prepare('UPDATE tasks SET worktree = NULL WHERE id = ? AND worktree = ?').run(id, worktree);
          this.closeTriesReset(id);
        }
        continue;
      }
      if (st.n && now - (st.at ?? 0) < closeBackoffMs(st.n)) continue;
      await this.closeWorktree(id).catch(() => {});
    }
  }

  /** A shift whose guard did not run, or that had no company tools (adapter codex-process.ts, claude-process.ts), stopped itself. Starting it again would only repeat it, so
   *  the task leaves the queue and the opener hears why. For a shift with no open task its project's lead is told, for a lead the manager, and for the manager the owner. */
  private guardMissing(row: ShiftRow, reason: 'guard_missing' | 'company_tools_missing' | 'auto_mode_missing'): void {
    const codex = row.account === 'codex', auto = reason === 'auto_mode_missing', tools = reason === 'company_tools_missing';
    this.store.emit(auto || tools ? `claude.${reason}` : codex ? 'codex.guard_missing' : 'claude.guard_missing', row.identity, { shift: row.id, task: row.task_id });
    const t = (row.task_id != null ? this.task(row.task_id)
      : this.store.db.prepare(`SELECT t.* FROM tasks t JOIN identities i ON i.id = t.identity
          WHERE t.identity = ? AND i.team_kind = 'task' ORDER BY t.updated_at DESC LIMIT 1`).get(row.identity)) as TaskRow | undefined;
    const engine = codex ? 'Codex' : 'Claude';
    const why = tools ? 'the company tools (`tell`, `status` and the rest) did not connect in its Claude session, so it could not report'
      : `the company's guard did not run in its ${engine} session, so nothing held it to the rules`;
    const logs = `Check the end of the log of shift \`${row.id}\`` + (tools ? '. To go back to the separate server, take the project out of `engine.hostMcp` in `hq.config.json`.'
      : ', and `hooks-errors.log` in the state directory.');
    if (!t || t.state === 'done') {
      const project = getIdentity(this.store, row.identity)?.project;
      const lead = project ? projectLead(this.store, project) : undefined;
      this.mailbox.tell({ msg_id: `shift-${row.id}-guard-missing-${row.started_at}`, from: 'hq', kind: 'system', priority: 'next',
        to: row.identity === this.cfg.managerId ? OWNER : lead && lead !== row.identity ? lead : this.cfg.managerId,
        body: `The shift of ${this.mailbox.label(row.identity)} was stopped: ${why}. ${logs}` });
      return;
    }
    const old = JSON.parse(t.labels || '[]') as string[];
    this.store.db.prepare('UPDATE tasks SET labels = ?, updated_at = ? WHERE id = ?').run(JSON.stringify([...new Set([...old, 'needs-decision'])]), this.store.now(), t.id);
    this.onTaskFrozen?.(t.id, 'hq');
    if (auto) markStuck(this.store, t.id, 'מצב ההרשאות האוטומטי לא נדלק');
    const openedBy = old.find((l) => l.startsWith('opened-by:'))?.slice('opened-by:'.length);
    this.mailbox.tell({ msg_id: `task-${t.id}-guard-missing-${row.started_at}`, from: 'hq', kind: 'system', priority: 'next',
      to: openedBy ?? (t.project ? projectLead(this.store, t.project) : undefined) ?? this.cfg.managerId,
      body: `Task ${t.ref ?? `#${t.id}`} (${t.title}) was stopped: ${auto ? 'it was to run in auto permission mode, and Claude Code did not turn it on (the model or the account may not support it, or Claude Code there is older than ' + AUTO_MODE_MIN_VERSION + '). '
        : `${why}. `}`
        + `It was marked needs-decision and left the queue${codex ? ', and did not move to Claude' : ''}. Its work stayed in the branch and the worktree. `
        + (auto ? 'To run it without auto mode, close it and open it again with `permission_mode: "bypassPermissions"`.' : logs) });
  }

  private onTaskShiftEnded(taskId: number, reason: string, machine: string = LOCAL, row?: { id: string; identity: string; started_at: number; account: string | null }): void {
    const t = this.task(taskId);
    // A deliberate provider switch parks work in place, including an unaccepted brief on a remote node.
    // It must not trigger failed-start retries, worktree cleanup or automatic node fallback.
    if (reason === 'provider_change') {
      if (t?.state === 'running') { this.setTaskState(taskId, 'resting'); this.onTaskRested?.(taskId); }
      return;
    }
    // On a node and its worker never took the task (did not come up, exited before accepting): it runs here instead.
    if (reason === NODE_FALLBACK) return; // fallbackLocal sets the task itself
    if (t && (machine ?? LOCAL) !== LOCAL && !['task_done', 'rest', 'account_switch', MODEL_FRESH, SUSPENDED].includes(reason) && this.neverTook(t)) {
      this.store.bg(this.fallbackLocal(taskId, reason), 'scheduler.node_fallback');
      return;
    }
    // #224: this run's brief: never taken (claude died or never came up) is a failed start, not his business; taken
    // ends a run of failures.
    const brief = t && row ? this.mailbox.get(this.briefId(taskId, row)) : undefined;
    let taken = true;
    if (brief && brief.to_identity === t?.identity) {
      if (brief.state === 'queued' && reason === SUSPENDED) this.mailbox.dropTaskPrompts(brief.to_identity, taskId, 'suspended before the brief was taken: its return sends one', `task-${taskId}-${brief.to_identity}-`);
      if (brief.state === 'queued' && !['task_done', 'rest', 'account_switch', MODEL_FRESH, 'resurrect', BRIEF_FAILED, SUSPENDED].includes(reason)) {
        this.mailbox.dropTaskPrompts(brief.to_identity, taskId, `brief not taken (${reason}): the task starts again`, `task-${taskId}-${brief.to_identity}-`);
        this.startFailed(taskId, brief.error ?? reason);
        taken = false;
      } else if (['delivered', 'seen', 'handled'].includes(brief.state)) this.briefFails.delete(taskId);
      // Taken in, never begun (invariant 3). A run that goes on in the same session (a rest, an account switch) gets no
      // brief of its own: this one is sorted like any other message. Any other end starts a run with a brief of its own.
      if (brief.state === 'delivered') {
        if (['rest', 'account_switch', MODEL_FRESH].includes(reason)) this.mailbox.settleBrief(row!, brief.id);
        else this.mailbox.dropBrief(brief.id, `the run ended (${reason}) before the worker began on its brief`);
      }
    }
    if (!t || t.state !== 'running') return;
    // B.7: the account manager resumes this same shift on another account right away; the task keeps running.
    // A new conversation after a safeguards' stop: it goes on from the handoff, with no brief (fresh-conversation.ts).
    if (reason === 'account_switch' || reason === MODEL_FRESH) return;
    // done: closed by the worker. rest: idle worker released its process, the task waits for its next
    // message (not re-queued, or it would restart forever). Anything else: back to the head of the queue.
    const aside = [SUSPENDED, 'rest'].includes(reason) && this.suspensions.get(taskId) != null;
    const next = reason === 'task_done' ? 'done' : reason === 'rest' && !aside ? 'resting' : t.worktree ? 'interrupted' : 'queued';
    this.store.db.prepare('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?').run(next, this.store.now(), taskId);
    this.store.emit('task.state', t.identity, { id: taskId, state: next, reason });
    if (taken) this.onTaskRunEnded?.(t, reason, next, row);
    // #175: no one is on it now; whatever it waited for told a process that is gone. hq wakes it (wakes.ts onRest).
    if (next === 'resting') this.onTaskRested?.(taskId);
    // Stopped mid-way (the watchdog, a crash): it goes back to the head of the queue, and stoppedTasks() tells if it does not come back.
    if (aside) this.suspensions.ended(t);
    else if (next === 'interrupted' || next === 'queued') this.store.setMeta(STOPPED_META(taskId), JSON.stringify({ at: this.store.now(), reason }));
    if (next === 'done') { this.closeWorktree(taskId); this.taskEnded(taskId); }
  }

  /** No message to the task's worker since the task was opened was accepted by its CLI: it never started on the task (a standing worker has older messages from before). */
  private neverTook(t: TaskRow): boolean {
    return !t.identity || !this.store.db.prepare(`SELECT 1 FROM messages WHERE to_identity = ? AND state IN ('delivered','seen','handled') AND created_at >= ? AND created_at > 0 LIMIT 1`).get(t.identity, t.created_at);
  }

  private fallingBack = new Set<number>();

  /**
   * A task placed on a node whose worker never took it there goes back to the queue, to run here (adi, 22/10/2026):
   * not a "message not delivered" for him, and not a resume loop on a session that never existed. Its prompt is
   * dropped (the start here sends its own), the worktree there closes like any (preserved), and `needs-local` keeps it
   * here. False when it does not apply (here already, done, or its worker did take it).
   */
  async fallbackLocal(taskId: number, why: string): Promise<boolean> {
    const t = this.task(taskId);
    if (!t || !t.machine || t.machine === LOCAL || t.state === 'done' || !this.neverTook(t)) return false;
    // Its start there is still making its worktree (and repo-sync), before the launch: it has not had the chance to take
    // anything. A launch that fails there is past this, and moves it as before. Its messages wait for that start, which delivers them; moving it now would leave the start spawning
    // here in the worktree it is making there (task 2218: nws 2214 and 2215, 18/11).
    if (this.fallingBack.has(taskId) || this.preparing.has(taskId)) return true;
    this.fallingBack.add(taskId);
    try {
      const db = this.store.db;
      // Its messages first: the prompt there is dropped, and the others wait for the shift here (mailbox waitsForStart:
      // nothing wakes or resurrects the worker until the start here brings it up, and its flush delivers them).
      if (t.identity) this.mailbox.dropTaskPrompts(t.identity, taskId, `not taken on ${t.machine}: the task runs here`);
      const cur = t.identity ? this.shifts.current(t.identity) : undefined;
      if (cur && cur.kind !== 'foreign') await this.shifts.stop(cur.id, NODE_FALLBACK, cur.started_at).catch(() => {});
      const labels = [...new Set([...(JSON.parse(t.labels || '[]') as string[]), NEEDS_LOCAL])];
      db.prepare(`UPDATE tasks SET machine = NULL, worktree = NULL, state = 'queued', shift_id = NULL, started_at = NULL, labels = ?, updated_at = ?
        WHERE id = ? AND state != 'done'`).run(JSON.stringify(labels), this.store.now(), taskId);
      this.lastStartAt.delete(taskId);
      this.store.emit('task.node_fallback', t.identity, { id: taskId, machine: t.machine, why });
      this.store.emit('task.state', t.identity, { id: taskId, state: 'queued', reason: NODE_FALLBACK });
      this.store.bg(this.closeThere(t), 'task.node_fallback.close');
    } finally {
      this.fallingBack.delete(taskId);
    }
    this.store.bg(this.fill(), 'scheduler.fill');
    return true;
  }

  /**
   * A worker on a node that took its task and found it needs what exists only here (status state `needs-local`):
   * after its turn, its shift there ends, the task goes back to the queue with `needs-local`, and the next start here
   * gets the work from there (unpin: the branch and the preserved ref are fetched back, and the brief says where).
   */
  async moveLocal(taskId: number, why: string): Promise<boolean> {
    const t = this.task(taskId);
    if (!t || !t.machine || t.machine === LOCAL || t.state === 'done' || this.fallingBack.has(taskId) || this.movingLocal.has(taskId)
      || this.preparing.has(taskId)) return false;
    this.movingLocal.add(taskId);
    let moved = false;
    try {
      const cur = t.identity ? this.shifts.current(t.identity) : undefined;
      if (cur && cur.kind !== 'foreign') await this.shifts.waitTurnEnd(cur.id, this.cfg.timers.turnEndWaitMs).catch(() => {});
      // Whatever shift it has there now (a crash may have brought up another run while the turn ended).
      const now = t.identity ? this.shifts.current(t.identity) : undefined;
      if (now && now.kind !== 'foreign') await this.shifts.stop(now.id, NODE_FALLBACK, now.started_at).catch(() => {});
      if (t.identity && this.shifts.current(t.identity)) return false;
      const fresh = this.task(taskId);
      if (!fresh || fresh.machine !== t.machine || fresh.state === 'done') return false;
      const labels = [...new Set([...(JSON.parse(fresh.labels || '[]') as string[]), NEEDS_LOCAL])];
      const r = this.store.db.prepare(`UPDATE tasks SET labels = ?, state = 'queued', updated_at = ? WHERE id = ? AND machine = ? AND state != 'done'`)
        .run(JSON.stringify(labels), this.store.now(), taskId, t.machine);
      if (!r.changes) return false;
      moved = !!(await this.unpin(this.task(taskId)!, `needs-local: ${why}`));
      // Not moved (it raced with something): back as it was, so it does not sit queued on the node.
      if (!moved) this.store.db.prepare(`UPDATE tasks SET state = ?, updated_at = ? WHERE id = ? AND machine = ? AND state = 'queued'`)
        .run(fresh.state, this.store.now(), taskId, t.machine);
      return moved;
    } finally {
      this.movingLocal.delete(taskId);
      this.store.emit('task.move_local', t.identity, { id: taskId, machine: t.machine, why, moved });
    }
  }

  private movingLocal = new Set<number>();

  /**
   * The worktree a task had on a node closes like any: uncommitted work preserved, and the preserved ref and a branch
   * with commits fetched back here (RemoteWorkspaces.close). fallbackLocal does not wait for it; unpin does.
   */
  private closeThere(t: TaskRow): Promise<string | null> {
    const { c } = t.worktree ? this.checkoutOf(t) : { c: undefined };
    if (!t.worktree || !c || !t.machine || !this.nodes?.get(t.machine)) return Promise.resolve(null);
    const failed = (error: string) => {
      this.store.emit('task.worktree_close_failed', t.identity, { id: t.id, path: t.worktree, machine: t.machine, error });
      return error;
    };
    return this.workspacesFor(t.machine).close(t.worktree, c.defaultBranch)
      .then((r) => (r.error && r.error !== 'missing' ? failed(r.error) : null), (e: Error) => failed(e.message));
  }

  /**
   * #224: a task in the queue placed on a node it cannot run on now (switched off, gone from the config, or its
   * worktree there is gone) goes back to the queue unplaced, with no session there to resume: it starts fresh where
   * fill() puts it. Its worktree there closes first (preserved, and its branch and preserved ref fetched back here), and
   * a task that had started there says so in its next brief (MOVED_FROM; not when its worktree there was gone,
   * `carried` false). Nothing moves while a shift of its worker is
   * up. Returns the task as it is now, or undefined when it was left alone.
   */
  private async unpin(t: TaskRow, why: string, carried = true): Promise<TaskRow | undefined> {
    if (!t.machine || t.machine === LOCAL || (t.identity && this.shifts.current(t.identity)) || this.fallingBack.has(t.id)) return undefined;
    this.fallingBack.add(t.id);
    try {
      // A choked or unreachable node does not hold the task for the close's own timeout: past UNPIN_CLOSE_MS the close
      // goes on in the background, and the brief says the work may still be there.
      let timer: NodeJS.Timeout | undefined;
      const closeError = await Promise.race([this.closeThere(t),
        new Promise<string>((res) => { timer = setTimeout(() => {
          const error = `no answer from ${t.machine} in ${UNPIN_CLOSE_MS / 1000}s (the close goes on there)`;
          this.store.emit('task.worktree_close_timeout', t.identity, { id: t.id, path: t.worktree, machine: t.machine });
          res(error);
        }, UNPIN_CLOSE_MS); })])
        .finally(() => clearTimeout(timer));
      const labels = (JSON.parse(t.labels || '[]') as string[]).filter((l) => !l.startsWith(MOVED_FROM) && !l.startsWith(LEFT_ON));
      // Where its work from there is now: fetched back here, or left there when the close failed.
      if (carried && t.started_at != null) labels.push(`${closeError ? LEFT_ON : MOVED_FROM}${t.machine}:${t.worktree}`);
      const r = this.store.db.prepare(`UPDATE tasks SET machine = NULL, worktree = NULL, state = 'queued', shift_id = NULL, started_at = NULL, labels = ?,
        updated_at = ? WHERE id = ? AND machine = ? AND state IN ('queued','open','interrupted')`).run(JSON.stringify(labels), this.store.now(), t.id, t.machine);
      if (!r.changes) return undefined;
      // Its prompts for the shift there are dropped: the start sends its own.
      if (t.identity) this.mailbox.dropTaskPrompts(t.identity, t.id, `unplaced from ${t.machine}: ${why}`);
      this.lastStartAt.delete(t.id);
      this.store.emit('task.unpinned', t.identity, { id: t.id, machine: t.machine, why });
      this.store.emit('task.state', t.identity, { id: t.id, state: 'queued', reason: 'unpinned' });
    } finally {
      this.fallingBack.delete(t.id);
    }
    this.store.bg(this.fill(), 'scheduler.fill');
    return this.task(t.id);
  }

  /** A task in the queue that could start on node `name` (pinned there, or a task of a project it lists that may leave here). */
  private couldGoTo(t: TaskRow, name: string): boolean {
    if (t.machine) return t.machine === name;
    const n = this.nodes?.get(name);
    return !!n && this.mayLeave(t) && this.fits(t, n);
  }

  /** Nodes being read right now (refreshNodes): their read is shared, and its end fills again. */
  private reading = new Map<string, Promise<unknown>>();

  /**
   * Nodes whose memory and load were read more than NODE_FRESH_MS ago are read again, in the background, when a task in
   * the queue could go there (switched-off ones are not). fill() holds only the tasks that could go to a node being
   * read (`reading`), and the read's end fills again. Nothing here waits on an ssh.
   */
  private refreshNodes(): void {
    if (!this.nodes?.list.length) return;
    const now = this.store.now();
    const stale = this.nodes.list.filter((n) => this.store.toggle(nodeToggle(n.def.name)) && (!n.status || now - n.status.at > NODE_FRESH_MS));
    if (!stale.length) return;
    const queue = this.queue();
    for (const n of stale) {
      const name = n.def.name;
      if (this.reading.has(name) || !queue.some((t) => this.couldGoTo(t, name))) continue;
      this.reading.set(name, this.pollNode(n).catch(() => {}).finally(() => {
        this.reading.delete(name);
        this.store.bg(this.fill(), 'scheduler.fill');
      }));
    }
  }

  /** Tasks whose worker's status done waits for its turn: the latest call's op and onClose win. */
  private finishing = new Map<number, { opId: string; doneAt: number; onClose?: () => void; held?: boolean }>();

  /** A newer `status` done was refused in its call: the one that waits for the turn does not close the task, or say the same again. */
  holdClose(id: number): void { const f = this.finishing.get(id); if (f) f.held = true; }

  /**
   * status done from the worker (#118). Its turn ends first: the text it is still writing may be his reply, and a stop
   * mid-turn loses it. Then, if he is still waiting for an answer from it, the task stays open and the worker hears
   * so; otherwise its handoff is written, [onClose] runs and the task completes. [doneAt]: when the worker said done (its
   * call, not when hq read it). Returns what happened.
   */
  async finishByWorker(id: number, identity: string, opId: string, onClose?: () => void, doneAt = this.store.now()): Promise<'done' | 'waiting' | 'skipped'> {
    const again = this.finishing.has(id);
    this.finishing.set(id, { opId, doneAt, onClose });
    if (again) return 'skipped';
    try {
      for (let asked = false; ; asked = true) {
        const cur = this.shifts.current(identity);
        if (cur && cur.kind !== 'foreign') await this.shifts.waitTurnEnd(cur.id, this.cfg.timers.turnEndWaitMs);
        // Read first: it asks GitHub, and what he wrote meanwhile is seen below.
        const before = this.task(id);
        const missing = before && before.state !== 'done' ? await this.missingProof(before) : null;
        const t = this.task(id);
        if (!t || t.state === 'done') return 'skipped';
        const waiting = this.mailbox.unanswered(identity, t.started_at ?? t.created_at);
        const last = this.finishing.get(id)!;
        if (last.held) return 'skipped';
        if (waiting.length) {
          this.mailbox.tell({ msg_id: `${last.opId}-waiting`, from: 'hq', to: identity, kind: 'system', priority: 'now', ref: waiting.at(-1)!.id,
            body: `The task was not closed: ${waitingLine(waiting.map((m) => (this.shifts.closedByStop(m.id) ? { body: m.id } : m)), this.mailbox.names.owner.name, true)}. Answer ${g(this.mailbox.names.owner, 'him', 'her')} with \`tell\` to \`owner\`, then \`status\` with \`state: "done"\` again.` });
          this.store.emit('task.close_waiting', identity, { id, messages: waiting.map((m) => m.id) });
          return 'waiting';
        }
        // A GO of its that he has not decided: the task stays, so his answer reaches the one who asked.
        const gos = this.mailbox.openGos(identity, t.started_at ?? t.created_at);
        if (gos.length) {
          this.mailbox.tell({ msg_id: `${last.opId}-go-open`, from: 'hq', to: identity, kind: 'system', priority: 'now', ref: `inbox-${gos[0]!.id}`,
            body: this.goOpen(gos[0]!) });
          this.store.emit('task.close_waiting', identity, { id, go: gos.map((x) => x!.id) });
          return 'waiting';
        }
        if (missing) {
          this.mailbox.tell({ msg_id: `${last.opId}-unproven`, from: 'hq', to: identity, kind: 'system', priority: 'now', body: missing });
          this.store.emit('task.close_unproven', identity, { id, missing });
          return 'waiting';
        }
        // Mail that reached it after it said done (his answer to its GO, a question): the worker never saw it when it chose
        // to close, and the CLI starts a turn on it as this one ends. Closing now would kill that turn, and the message with
        // it (24/11, task 2527: his GO came 3 seconds after its done and reached no one).
        const after = this.mailbox.sinceDone(identity, last.doneAt);
        if (after.length) {
          this.mailbox.tell({ msg_id: `${last.opId}-mail-after`, from: 'hq', to: identity, kind: 'system', priority: 'next', ref: after.at(-1)!.id,
            body: `The task was not closed: ${after.length === 1 ? `a message (${after[0]!.id}) reached you` : `${after.length} messages (${after.map((m) => m.id).join(', ')}) reached you`} after your \`status\` done. `
              + 'Act on it, then `status` with `state: "done"` again.' });
          this.store.emit('task.close_waiting', identity, { id, after: after.map((m) => m.id) });
          return 'waiting';
        }
        if (asked || !await this.askLastHandoff(id, identity, opId)) break;
      }
      this.finishing.get(id)!.onClose?.();
      await this.completeTask(id);
      return 'done';
    } finally { this.finishing.delete(id); }
  }

  /** Why a task does not close while its worker's GO request waits. */
  goOpen(go: NonNullable<ReturnType<Mailbox['openGos']>[number]>): string {
    return `The task was not closed: the GO request "${go.headline ?? go.title}" (inbox ${go.id}) is still open with ${this.mailbox.names.owner.name}. `
      + 'Wait for the answer (it reaches you as a message), act on it, then `status` with `state: "done"` again.';
  }

  /** The shift of a task worker that is about to close without a handoff, while its conversation is in the prompt cache; null = nothing to ask for. */
  owesHandoff(identity: string): ShiftRow | null {
    const cur = this.shifts.current(identity);
    if (getIdentity(this.store, identity)?.team_kind !== 'task') return null;
    if (cur?.kind !== 'work' || cur.state !== 'live' || cur.context_tokens == null || lastHandoff(this.store, identity, this.store.now())?.covers) return null;
    return cur;
  }

  /**
   * A task worker that closes without a handoff writes it now, while its conversation is in the prompt cache: later his
   * questions are answered from it (finished-brief.ts). Asked once per close, and the task closes with or without it.
   * True = asked, and it came or the wait is over.
   */
  private async askLastHandoff(id: number, identity: string, opId: string): Promise<boolean> {
    const cur = this.owesHandoff(identity);
    if (!cur) return false;
    // Its `status` was answered with this, and the turn ended without one: that was the one time.
    if (noteOf(this.store, opId, 'handoff') && !this.mailbox.get(`${opId}-handoff`)) {
      this.store.emit('task.no_handoff', identity, { id, shift: cur.id });
      return false;
    }
    await new Promise<void>((resolve) => {
      const over = () => { off(); this.shifts.off('ended', onEnded); clearTimeout(timer); resolve(); };
      const onEnded = (r: ShiftRow) => { if (r.id === cur.id) over(); };
      const off = this.store.onEvent((e) => { if (e.type === 'op.handoff' && e.identity === identity) over(); });
      const timer = setTimeout(() => { this.store.emit('task.no_handoff', identity, { id, shift: cur.id }); over(); }, this.cfg.timers.handoffGraceMs);
      timer.unref();
      this.shifts.on('ended', onEnded);
      this.mailbox.tell({ msg_id: `${opId}-handoff`, from: 'hq', to: identity, kind: 'system', priority: 'now',
        body: ASK_HANDOFF });
    });
    return true;
  }

  /**
   * task-1676: `status` with `task` from the worker the task is assigned to: it works on it in this shift, so the task
   * is bound to it (running, shift_id, shift.task_id) and fill() never opens another session for it. On 09/11 a
   * worker ran task-1672 in its standing session while hq still had it queued, and when a slot freed hq started it again
   * in a new one, which stopped the first mid-rollout. Only an explicit call binds: nothing is inferred from text or a path.
   * Returns the reason, in Hebrew, when it is refused.
   */
  claimTask(id: number, identity: string, shiftId: string | null | undefined): { ok: true; already?: boolean } | { ok: false; he: string } {
    const t = this.task(id);
    if (!t) return { ok: false, he: `אין משימה ${id}.` };
    if (t.identity !== identity) return { ok: false, he: `המשימה ${t.ref ?? `#${id}`} לא הוקצתה לך${t.identity ? ` אלא ל-\`${t.identity}\`` : ''}.` };
    if (t.state === 'done') return { ok: false, he: `המשימה ${t.ref ?? `#${id}`} כבר סגורה.` };
    // Held back on purpose (a proposal waiting for his start, needs-decision, parked): not the worker's to take.
    if (!['queued', 'open', 'interrupted', 'resting', 'running'].includes(t.state) || (JSON.parse(t.labels || '[]') as string[]).includes('needs-decision')) {
      return { ok: false, he: `המשימה ${t.ref ?? `#${id}`} מחכה להחלטה (${t.state}). מי שפתח אותה מחליט מתי היא מתחילה.` };
    }
    const shift = shiftId ? this.shifts.get(shiftId) : undefined;
    if (!shift || shift.identity !== identity || shift.kind === 'foreign' || !['starting', 'live'].includes(shift.state)) {
      return { ok: false, he: 'לא נמצאה משמרת חיה שלך לקשר אליה את המשימה.' };
    }
    if (t.shift_id === shift.id && shift.task_id === id && t.state === 'running') return { ok: true, already: true };
    if (this.suspensions.held(id)) return { ok: false, he: `המשימה ${t.ref ?? `#${id}`} מושעית. אם ${this.mailbox.names.owner.name} ביקש להמשיך עכשיו: \`suspend_team\` עם \`team: "t${id}"\` ו-\`resume: true\`.` };
    if (this.starting.has(id)) return { ok: false, he: `hq כבר פותח את המשימה ${t.ref ?? `#${id}`} בסשן חדש. היא תגיע אלייך שם.` };
    // Another task of its is starting: that start opens a new session (forceNew) and would stop this one, task and all.
    const other = [...this.starting.keys()].map((k) => this.task(k)).find((x) => x && x.id !== id && x.identity === identity);
    if (other) return { ok: false, he: `hq כבר פותח לך את המשימה ${other.ref ?? `#${other.id}`} בסשן חדש. ${t.ref ?? `#${id}`} מחכה בתור אחריה.` };
    if (shift.task_id != null && shift.task_id !== id) {
      const other = this.task(shift.task_id);
      if (other && other.state !== 'done') {
        return { ok: false, he: `המשמרת הזו כבר על משימה ${other.ref ?? `#${other.id}`}. קודם סוגרים אותה (\`status\` עם \`state: "done"\`), ואז לוקחים את ${t.ref ?? `#${id}`}.` };
      }
    }
    const now = this.store.now();
    // Its later shifts (a message after a rest) follow the machine this one runs on, unless hq already placed its worktree.
    const machine = (shift.machine ?? LOCAL) === LOCAL ? null : shift.machine;
    const r = this.store.db.prepare(`UPDATE tasks SET state = 'running', shift_id = ?, started_at = COALESCE(started_at, ?), updated_at = ?,
      machine = CASE WHEN worktree IS NULL THEN ? ELSE machine END WHERE id = ? AND identity = ? AND state != 'done'`).run(shift.id, now, now, machine, id, identity);
    if (!r.changes) return { ok: false, he: `המשימה ${t.ref ?? `#${id}`} לא נלקחה.` };
    this.shifts.setFields(shift.id, { task_id: id });
    this.store.db.prepare('DELETE FROM meta WHERE key = ?').run(STOPPED_META(id));
    this.store.emit('task.state', identity, { id, state: 'running', shift: shift.id, reason: 'claimed' });
    return { ok: true };
  }

  /** close_team on a task that never started: it ends as `done` with the `cancelled` label, so the board and the feed say "בוטלה". */
  markCancelled(id: number): void {
    const t = this.task(id);
    if (!t || t.state === 'done' || t.started_at != null) return;
    // started_at is cleared when a task goes back to the queue (moved between machines): ask the history instead. By the
    // task's own events (events_task_activity, which only a query naming its `type IN` uses): by `type` alone it read every
    // task.state there was, 23.7 seconds from disk on 19/11 (task 2335).
    if (this.store.db.prepare(`SELECT 1 FROM events WHERE type IN ('task.new','task.state','task.awaiting','task.labels','task.priority')
      AND json_extract(data, '$.id') = ? AND type = 'task.state' AND json_extract(data, '$.state') = 'running' LIMIT 1`).get(id)
      || this.store.db.prepare('SELECT 1 FROM shifts WHERE task_id = ? LIMIT 1').get(id)) return;
    const labels = JSON.parse(t.labels || '[]') as string[];
    if (labels.includes(CANCELLED)) return;
    this.store.db.prepare('UPDATE tasks SET labels = ? WHERE id = ?').run(JSON.stringify([...labels, CANCELLED]), id);
  }

  /**
   * status done from a standing worker with no task open (a lead or a worker between tasks, not the manager or a
   * resident): its shift rests now, session kept, and a message wakes it as always. Waits for its turn to end first
   * (the text it is still writing may be a reply), and does not rest it with mail on the way.
   */
  async restIdle(identity: string): Promise<boolean> {
    // Same set as STANDING_SHIFT: a lead or a standing worker; not a task worker, a resident or the manager.
    const me = getIdentity(this.store, identity);
    if (!me || me.source !== 'org' || !me.active || me.team_kind === 'task' || me.lifecycle === 'resident' || me.id === this.cfg.managerId) return false;
    const cur = this.shifts.current(identity);
    if (!cur || cur.kind !== 'work' || cur.task_id != null) return false;
    await this.shifts.waitTurnEnd(cur.id, this.cfg.timers.turnEndWaitMs);
    const now = this.shifts.get(cur.id);
    if (!now || now.state !== 'live' || now.in_turn || now.started_at !== cur.started_at || now.task_id != null || this.taskOf(identity)) return false;
    if (this.store.db.prepare(`SELECT 1 FROM shifts s WHERE s.id = ? AND ${pendingFor('s.identity')}`).get(cur.id)) return false;
    await this.shifts.stop(cur.id, 'rest', cur.started_at);
    this.store.emit('scheduler.rest_on_done', identity, { shift: cur.id });
    return true;
  }

  /** The task a standing worker is on now (running, resting, or started and interrupted), if any. */
  private taskOf(identity: string): { id: number } | undefined {
    return this.store.db.prepare(`SELECT t.id FROM tasks t JOIN identities i ON i.id = t.identity WHERE t.identity = @id AND ${STANDING_TASK} LIMIT 1`)
      .get({ id: identity, mgr: this.cfg.managerId }) as { id: number } | undefined;
  }

  /** The worker (status op state=done) or the owner closed the task: end its shift with task_done. */
  async completeTask(id: number): Promise<TaskRow | undefined> {
    const t = this.task(id);
    if (!t || t.state === 'done') return t;
    const since = this.store.now();
    // A task worker's identity exists only for its task: any shift of it goes (also one a message woke, task_id null).
    const owns = (s: { task_id: number | null }) => s.task_id === id || (s.task_id == null && getIdentity(this.store, t.identity!)?.team_kind === 'task');
    const cur = t.identity ? this.shifts.current(t.identity) : undefined;
    if (cur && owns(cur)) await this.shifts.stop(cur.id, 'task_done', cur.started_at);
    // A run that started while we were stopping (resurrect, a message) is stopped too, before the worktree goes.
    const late = t.identity ? this.shifts.current(t.identity) : undefined;
    if (late && late.kind !== 'foreign' && owns(late) && (late.id !== cur?.id || late.started_at !== cur.started_at)) {
      await this.shifts.stop(late.id, 'task_done', late.started_at);
    }
    if (this.task(id)!.state !== 'done') {
      this.setTaskState(id, 'done');
      this.closeWorktree(id);
    }
    // What reached it while its shift was stopping, or what its CLI still held: the worker never acts on it now.
    if (t.identity) this.mailbox.passOnUntaken(t.identity, since);
    // A standing worker's next task may be waiting for this one.
    queueMicrotask(() => this.store.bg(this.fill(), 'scheduler.fill'));
    return this.task(id);
  }

  /** The task closed with a GO of its still open (close_team with force, the owner): the one responsible hears it is theirs now. */
  private handOverOpenGos(t: TaskRow): void {
    if (!t.identity) return;
    const gos = this.mailbox.openGos(t.identity);
    const to = gos.length ? this.mailbox.responsibleFor(t.identity) : null;
    if (!to || to === t.identity) return;
    this.mailbox.tell({ msg_id: `task-${t.id}-go-handover`, from: 'hq', to, kind: 'system', priority: 'next',
      body: `${this.mailbox.label(t.identity)} was closed while its GO request is still open: ${gos.map((x) => `"${x!.headline ?? x!.title}" (inbox ${x!.id})`).join(', ')}. `
        + `${this.mailbox.names.owner.name}'s answer on it (and anything written to the closed worker) will reach you, and acting on it is yours.` });
  }

  /**
   * close_team on a standing worker's task: its next task starts from its handoff, so it gets handoffGraceMs to write
   * one (a message wakes it if it rests) and close with status done. Then the task is closed anyway (sweep). The
   * label keeps the deadline across an hq restart. Returns false when there is no one to ask (no standing worker, or
   * a task of its that has not started): the caller closes it at once.
   */
  closeWithHandoff(id: number, by: string, reason: string | undefined): boolean {
    const t = this.task(id);
    if (!t || t.state === 'done' || !t.identity || !this.standing(t.identity)) return false;
    // Only the task it is on: one still waiting in its queue has nothing to hand off, and closes at once.
    const onIt = ['running', 'resting'].includes(t.state) || (['open', 'interrupted'].includes(t.state) && t.started_at != null);
    if (!onIt) return false;
    const labels = JSON.parse(t.labels || '[]') as string[];
    if (!labels.some((l) => l.startsWith(CLOSING))) {
      labels.push(`${CLOSING}${this.store.now()}`);
      this.store.db.prepare('UPDATE tasks SET labels = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(labels), this.store.now(), id);
    }
    this.mailbox.tell({ msg_id: `task-${id}-closing`, from: by, to: t.identity, kind: 'system', priority: 'now',
      body: [`Task ${t.ref ?? `#${id}`} (${t.title}) is closing${reason ? `: ${reason}` : ''}.`,
        `Write a \`handoff\` now (what was done, what is left, what you learned), then \`status\` with \`state: "done"\`. In ${Math.round(this.cfg.timers.handoffGraceMs / 60_000)} minutes the shift stops in any case.`].join('\n') });
    return true;
  }

  /** Tasks close_team is closing whose grace is over: closed now. */
  async closeOverdue(): Promise<void> {
    const rows = this.store.db.prepare(`SELECT id, labels FROM tasks WHERE state != 'done' AND labels LIKE '%"${CLOSING}%'`).all() as { id: number; labels: string }[];
    for (const r of rows) {
      const at = Number((JSON.parse(r.labels) as string[]).find((l) => l.startsWith(CLOSING))!.slice(CLOSING.length));
      if (this.store.now() - at >= this.cfg.timers.handoffGraceMs) await this.completeTask(r.id);
    }
  }

  /**
   * close_team's `team` → its task: `t22` / `task-22` / `#22` / `22`, the task worker's identity (`app-t22`) or a
   * shift of it (`app-t22-2`), the task's ref, or the worker's display name; a standing worker's identity or name
   * finds its current task. An open task wins over a done one;
   * two open tasks behind one name are ambiguous (the caller says which).
   */
  findTeam(team: string): { task?: TaskRow; ambiguous?: TaskRow[] } {
    const db = this.store.db;
    const q = team.trim();
    const num = /^(?:t|task-|#)?(\d+)$/i.exec(q);
    if (num) { const t = this.task(Number(num[1])); return t ? { task: t } : {}; }
    const shiftTask = (db.prepare('SELECT task_id FROM shifts WHERE id = ?').get(q) as { task_id: number | null } | undefined)?.task_id ?? null;
    const rows = db.prepare(`SELECT t.* FROM tasks t LEFT JOIN identities i ON i.id = t.identity
      WHERE (t.identity = @q AND i.team_kind = 'task') OR (t.identity = @q AND ${STANDING_TASK}) OR t.ref = @q OR t.id = @shiftTask OR (i.name = @q AND (i.team_kind = 'task' OR ${STANDING_TASK}))
      ORDER BY CASE WHEN t.state = 'done' THEN 1 ELSE 0 END, t.id DESC`)
      .all({ q, shiftTask, mgr: this.cfg.managerId }) as TaskRow[];
    const open = rows.filter((t) => t.state !== 'done');
    if (open.length > 1) return { ambiguous: open };
    return rows[0] ? { task: rows[0] } : {};
  }

  /**
   * Who may close a task team: the worker it is assigned to (task-1676: yael's own done task was refused), whoever
   * opened it, that opener's manager, the worker's manager, or the company manager. The project's lead too when no one
   * opened it, and on a task already done (task 3020): closing it again only sets what it waits for (awaiting, summary),
   * and a lead cleaning "מחכה לפריסה" on a task another worker opened was refused.
   */
  canCloseTeam(t: TaskRow, by: string): boolean {
    if (by === this.cfg.managerId || (!!t.identity && by === t.identity)) return true;
    const openedBy = (JSON.parse(t.labels || '[]') as string[]).find((l) => l.startsWith('opened-by:'))?.slice('opened-by:'.length);
    const allowed = new Set<string>();
    if (openedBy) { allowed.add(openedBy); const m = getIdentity(this.store, openedBy)?.reports_to; if (m) allowed.add(m); }
    const workerMgr = t.identity ? getIdentity(this.store, t.identity)?.reports_to : undefined;
    if (workerMgr) allowed.add(workerMgr);
    if ((!openedBy || t.state === 'done') && t.project) { const lead = projectLead(this.store, t.project); if (lead) allowed.add(lead); }
    return allowed.has(by);
  }

  setTaskPriority(id: number, priority: number): TaskRow | undefined {
    if (!this.task(id)) return undefined;
    this.store.db.prepare('UPDATE tasks SET priority = ?, updated_at = ? WHERE id = ?').run(priority, this.store.now(), id);
    const t = this.task(id)!;
    this.store.emit('task.priority', t.identity, { id, priority });
    queueMicrotask(() => this.store.bg(this.fill(), 'scheduler.fill'));
    return t;
  }

  /** Adds and removes labels (PATCH /api/tasks/:id): a lead keeps a queued task here (`needs-local`) with no DB edit. */
  setTaskLabels(id: number, add: string[], remove: string[], by = 'hq'): TaskRow | undefined {
    const cur = this.task(id);
    if (!cur) return undefined;
    const labels = [...new Set([...(JSON.parse(cur.labels || '[]') as string[]), ...add])].filter((l) => !remove.includes(l));
    this.store.db.prepare('UPDATE tasks SET labels = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(labels), this.store.now(), id);
    const t = this.task(id)!;
    this.store.emit('task.labels', t.identity, { id, labels });
    if (add.includes('needs-decision')) this.onTaskFrozen?.(id, by);
    queueMicrotask(() => this.store.bg(this.fill(), 'scheduler.fill'));
    return t;
  }

  /** A.4: blocking ask → manager after N minutes (immediately at night, B.16). Non-blocking asks wait. */
  escalateAsks(): void {
    if (!this.store.toggle('escalation')) return;
    const night = this.store.toggle('night');
    const cutoff = this.store.now() - (night ? 0 : this.cfg.timers.escalateBlockingAskMs);
    for (const a of this.mailbox.openAsks()) {
      if (a.state !== 'open' || !a.blocking || a.created_at > cutoff) continue;
      this.mailbox.escalate(a, night ? 'מצב לילה' : `${Math.round(this.cfg.timers.escalateBlockingAskMs / 60000)} דקות בלי תשובה`);
    }
  }

  /** One sweep (B.16: every minute, and whenever a slot frees). Heartbeat reads `last_sweep_at`. */
  private residentTriedAt = new Map<string, number>();

  /** B.2: residents (יואב) always run, in their own pool. Keep them up; retry a failed launch every 5 min. */
  async ensureResidents(): Promise<string[]> {
    if (this.cfg.codexLean) return [];
    if (!this.store.toggle('residents')) return [];
    const now = this.store.now();
    const started: string[] = [];
    const rows = this.store.db.prepare(`SELECT id FROM identities WHERE lifecycle = 'resident' AND active = 1`).all() as { id: string }[];
    for (const { id } of rows) {
      if (this.shifts.current(id)) continue;
      if (now - (this.residentTriedAt.get(id) ?? 0) < 5 * 60_000) continue;
      this.residentTriedAt.set(id, now);
      try {
        await this.shifts.request(id, { reason: 'resident', kind: 'resident' });
        started.push(id);
      } catch (e) {
        this.store.emit('scheduler.resident_failed', id, { error: (e as Error).message });
      }
    }
    return started;
  }

  /**
   * #68: a lead (team head or project CEO) that is in org.yaml but never had a shift was only woken by the
   * first message someone happened to send it. hq wakes it once itself: a system message whose id is fixed
   * per identity, so a restart or a second call never sends it again. Returns the leads it woke.
   */
  wakeNewLeads(): string[] {
    if (!setupMayRun(this.store, this.cfg.companyDir)) return [];
    if (this.cfg.codexLean) return [];
    const rows = this.store.db.prepare(`SELECT id, name, title FROM identities i WHERE lifecycle = 'lead' AND active = 1
      AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.identity = i.id)`).all() as { id: string; name: string; title: string }[];
    const woke: string[] = [];
    for (const r of rows) {
      const msgId = `hq-lead-up-${r.id}`;
      if (this.mailbox.get(msgId)) continue;
      this.mailbox.tell({ msg_id: msgId, from: 'hq', to: r.id, kind: 'system', priority: 'next',
        body: [
          `You are up for the first time: you were added to \`org.yaml\` as ${r.title || 'team lead'}, and hq woke you once it loaded.`,
          `Write ${this.mailbox.names.owner.name} a sentence or two with \`tell\` (\`to: "owner"\`), in ${g(this.mailbox.names.owner, 'his', 'her')} language: that you are up, who you are and what your team does. Then carry on per your dossier.`,
        ].join('\n') });
      this.store.emit('scheduler.lead_woken', r.id, { msg: msgId });
      woke.push(r.id);
    }
    return woke;
  }

  async sweep(): Promise<void> {
    if (!setupMayRun(this.store, this.cfg.companyDir)) { this.store.setMeta('last_sweep_at', String(this.store.now())); return; }
    if (this.cfg.codexLean) { this.store.setMeta('last_sweep_at', String(this.store.now())); return; }
    const now = this.store.now();
    try { this.onWakes?.(); } catch (e) { this.store.emit('loop.error', null, { loop: 'wakes', error: (e as Error).message }); }
    this.escalateAsks();
    await this.ensureResidents();
    await this.closeOverdue();
    await this.restOnPressure();
    await this.suspensions.sweep();
    await this.fill();
    this.lateStarts();
    this.stoppedTasks();
    // Empty-slot measurement (metric.empty_slot) is night.ts: per interval, with its reason.
    await this.retryCloses();
    if (now - Number(this.store.getMeta('open_worktrees_at') ?? 0) >= OPEN_CHECK_MS) {
      this.store.setMeta('open_worktrees_at', String(now));
      // In the background: a restore runs worktree_setup (minutes), and the sweep (fill) does not wait for it.
      this.store.bg(this.checkOpenWorktrees(), 'scheduler.open_worktrees');
    }
    this.onSweep?.();
    this.store.setMeta('last_sweep_at', String(now));
  }
}

/** What the worker is told about where it works (first prompt of each run). */
function worktreeNote(path: string, ch: ReturnType<typeof readCharter>, branch?: string, base?: string): string {
  const cmds = Object.entries(ch?.commands ?? {}).map(([k, v]) => `${k}: \`${v}\``).join(' · ');
  return [
    `**Where you work:** hq opened a worktree for you at \`${path}\`${branch ? ` on the branch \`${branch}\` (from \`${base}\`)` : ''}. It is your cwd. Do not open another worktree and do not remove it: hq keeps it and removes it when the task closes.`,
    cmds ? `**Commands from the charter:** ${cmds}` : '',
    ch?.ciCheck ? `**CI:** merge only when the check \`${ch.ciCheck}\` is green on the PR.` : '',
  ].filter(Boolean).join('\n');
}

/** A task on a node: what is not there, and how it moves to the main server when it needs that (moveLocal). */
function nodeNote(machine?: string | null, owner = 'the owner', keys = false): string {
  if (!machine || machine === LOCAL) return '';
  if (!keys) return noKeysNote(machine, owner);
  return `\n**Running on the second server (\`${machine}\`).** It has what a task needs end to end: the checkouts and the toolchains (Go, Flutter with clang, docker), ssh to the clusters (\`kubectl\` runs there, like on the main server), the registry login (\`ghcr.io\`), the SOPS key and the projects' keys. Build, test, push an image, deploy to dev and read the clusters from here. `
    + '`request_access` is there too, for what is gated anyway: a change in production reaches ' + owner + ' as a card (carry on with what does not depend on it and come back with `request`), and `hq:query` reads hq.db. '
    + 'What stays on the main server only: an emulator (no KVM here), the browser, and the main server itself (an hq deploy, its state dir, a service that runs there). When the task needs one of them: first `commit` what you have (WIP too), then `status` with `state: "needs-local"` and a `note` that says what is missing. The shift here ends, and the task continues on the main server from your branch. '
    + 'Anything else that is missing here (a tool, a key, a file) is a gap in this server: say it in the note too, so it gets fixed and the next task does not move.';
}

/** A node that `node-install --keys` did not set up: the checkouts and the toolchains only, the rest through request_access. */
function noKeysNote(machine: string, owner: string): string {
  return `\n**Running on the second server (\`${machine}\`).** It has the checkouts and the toolchains. It has no ssh keys, \`.env\`, kubectl or the main server's secrets: what they give, ask hq for with \`request_access\`, and it runs it on your behalf and returns the output to you. `
    + 'Examples: `resource: "kube:<namespace>", argv: ["rollout","status","deploy/api"]` · `resource: "ssh:<host>"` with a command from the list · `resource: "hq:query", argv: ["select …"]`. The lists are closed: what is not on the list comes back with `unfit` and a suggestion, and a change in production reaches ' + owner + ' as a card every time (carry on with what does not depend on it and come back with `request`). '
    + 'What stays on the main server only: a browser, a simulator, flutter, a local file, and a secret kept in a file (`.env`). When the task needs one of them, or `request_access` says there is no alternative: first `commit` what you have (WIP too), then `status` with `state: "needs-local"` and a `note` that says what is missing. The shift here ends, and the task continues on the main server from your branch.';
}

/** Repos the worktree reads beside it (a sibling repo's server/) that stayed behind on the node (RemoteWorkspaces.create). */
function staleNote(stale?: string[]): string {
  if (!stale?.length) return '';
  return `\n**Repos that stayed behind on this server** (not at the same commit as on the main server): ${stale.map((l) => `\`${l}\``).join(' · ')}. `
    + 'If the task depends on them: `status` with `state: "needs-local"` and a `note`, and it continues on the main server.';
}

/** A task that started on a node and came back (unpin): where its work from there is now (fetched back on close). */
function movedNote(t: { id: number; labels: string }): string {
  const labels = JSON.parse(t.labels || '[]') as string[];
  const left = labels.find((l) => l.startsWith(LEFT_ON))?.slice(LEFT_ON.length);
  if (left) {
    const [node, ...rest] = left.split(':');
    const path = rest.join(':');
    const name = path.split('/').pop();
    return `\n**The task started on \`${node}\` and came back here, and the work from there may not have been fetched** (the close there failed or did not answer). If it is not here, it is on \`${node}\`: in the worktree \`${path}\`, or in the branch \`${name}\` and in \`refs/company/preserved/${name}\` there. First check whether the branch and the ref arrived here, and if you need the work from there, write to whoever sent the task before starting over.`;
  }
  const moved = labels.find((l) => l.startsWith(MOVED_FROM))?.slice(MOVED_FROM.length);
  if (!moved) return '';
  const [from, ...rest] = moved.split(':');
  const name = rest.join(':').split('/').pop() || `company-t${t.id}`;
  return `\n**The task started on \`${from}\` and came back here.** What was done there was fetched into this checkout: the branch \`${name}\` (if it had commits) and \`refs/company/preserved/${name}\` (uncommitted changes). Check them and continue from them, not from scratch.`;
}
