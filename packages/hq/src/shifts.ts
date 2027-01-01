import { setupMayRun, workSettings } from './onboarding.ts';
// Shift lifecycle in hq (B.2, B.5): request (new or resume), connect to the shift-host socket,
// fold its logged frames into facts on the shift row, reconnect after hq restarts.
import { EventEmitter } from 'node:events';
import { execFile as spawnerExec } from './spawner.ts';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline';
import { statePaths, WAKE_HOOK_EVENT, shiftLogPath, shiftSocketPath, shiftDir, PRIME_BUDGETS, loadNames, ownerLanguageReminder, type EngineDelta, type LoggedFrame, type HostInfo, type PrimeFile, type MessageState } from '@company/shared';
import { projectSlug } from '@company/adapter';
import { HostClient, type HostConnection } from './host-client.ts';
import { procStart, sessionIdFor, safeCommand } from './proc.ts';
import type { Store } from './store.ts';
import type { AskFirstRules } from './decisions.ts';
import type { HqConfig } from './config.ts';
import { getIdentity, isStandingWorker, teamOf, type IdentityRow } from './org.ts';
import { domainOf } from './domains.ts';
import { buildSystemPrompt, writeSystemPrompt, type TaskDomain } from './system-prompt.ts';
import { createdPrFrom, createsPr, recordTaskPr } from './task-prs.ts';
import { prMergedFrom, recordPrMerged } from './merged.ts';
import { noWorkers, readCharter, Workspaces, WorktreeMissing } from './workspace.ts';
import { cacheLeft, recordTurn } from './cache-use.ts';
import { finishedBrief, handoffYaml, writeWorkLog } from './finished-brief.ts';
import { contextTokens } from './rotation.ts';
import { ASKER_WAITS } from './inbox.ts';
import { lowerModel } from './model-switch.ts';
import { codexOf } from './codex-quota.ts';
import { autoEnvironment, launchMode, recordDenial } from './permission-mode.ts';
import { foldSteps, stepsForNewShift, stepsTask } from './task-steps.ts';
import type { PrimeMemory } from './recall.ts';

/** `chat`: the owner talks to a task worker whose task is closed (RequestOpts.chat). */
export type ShiftKind = 'work' | 'resident' | 'foreign' | 'chat';

/** shifts.machine of this machine (nodes.ts LOCAL; not imported, nodes.ts imports this file). */
const LOCAL = 'local';
/** The account of a shift that runs on its node's own login: no row of `accounts`, so its quota is not counted as ours. */
const nodeAccount = (machine: string) => `node:${machine}`;
export const onNodeLogin = (account: string | null | undefined): boolean => !!account?.startsWith('node:');
/** How long a stop waits for the host's `exited` frame. The adapter gives claude up to 10 s (stdin, SIGTERM, SIGKILL). */
const STOP_WAIT_MS = 15_000;

export interface ShiftRow {
  id: string; identity: string; shift_no: number; session_id: string | null; state: string; kind: ShiftKind;
  host_pid: number | null; pid: number | null; proc_start: string | null; host_seq: number; host_log_id: string | null; spool_cursor: string | null;
  socket_path: string | null; unit: string | null; account: string | null; task_id: number | null; machine: string;
  started_at: number; ended_at: number | null; end_reason: string | null; last_event_at: number | null;
  in_turn: number; long_tool: number; rate_limited_until: number | null; stuck_since: number | null;
  nudged_at: number | null; interrupted_at: number | null; dead_signals: number; last_ping_ok_at: number | null;
  unit_released_at: number | null; run_start_seq: number | null; cwd: string | null;
  /** JSON [task_id]: background work of this run still going (bgTasks below). */
  bg_tasks: string;
  /** The session's context at its last turn's end (rotation.ts contextTokens); kept across resumes. */
  context_tokens: number | null;
  /** When hq began to compact this run's conversation while it rests (rotation.ts). */
  rest_compact_at: number | null;
  /** Auto mode: the last blocked action, until the worker reports it or its turn ends (permission-mode.ts). */
  denied: string | null;
  /** The model this run fell to after a safeguards' stop (model-switch.ts); null = on the one hq started it with. */
  lower_model: string | null;
  /** The Claude Code this run is on (its host's hello, then every init); null = not known yet. */
  cli_version: string | null;
}

export interface LaunchSpec {
  provider?: 'claude' | 'codex';
  codexModel?: string;
  /** `task`: a Codex task worker (task 836); absent = the codex/lean continuity. */
  codexMode?: 'task';
  /** The Claude model that reviews a Codex task's PR: the workers' own (config `engine.model`). */
  reviewModel?: string;
  /** --model (Claude only) and --effort (config `engine`). */
  model?: string | null;
  effort?: string | null;
  /** Claude: who answers PreToolUse (config `engine.hostGuard`); absent = the command hook. */
  guard?: 'host';
  /** The task is closed: the worker reads and answers, and the hook refuses the rest (shift-host --chat-only). */
  chatOnly?: boolean;
  /** Claude: who answers the `company` tools (config `engine.hostMcp`); absent = the stdio server. */
  companyMcp?: 'host';
  /** Claude: the shift has a task, so the agent's step list is on (task-steps.ts). */
  steps?: boolean;
  /** A task worker in Claude Code's auto mode: what its classifier is told about where it runs. Absent = bypassPermissions. */
  autoEnvironment?: string[];
  shiftId: string; identity: string; shiftNo: number; sessionId: string; resume: boolean;
  kind: ShiftKind; cwd: string; socketPath: string; taskId: number | null;
  /** systemd unit: company-shift@<shift>.service (the template instance). */
  unit: string;
  /** L0 + L1 (B.3), passed as --append-system-prompt-file. */
  systemPromptFile?: string;
  /** Account the shift runs on (B.7, #398): a row of `accounts`, on every machine. */
  account?: string | null;
  /** The account's token here (accounts.ts setToken), and its sha256: the shift runs on it (CLAUDE_CODE_OAUTH_TOKEN). A
   *  node gets it written there for every launch (nodes.ts RemoteLauncher). Absent: Codex, or an account on its login. */
  oauthTokenFile?: string | null;
  tokenSha?: string | null;
  /** An account on its login: its config dir here; null = the CLI's own ~/.claude. A node runs on its own login instead. */
  configDir?: string | null;
  /** Where it runs: 'local' (this machine) or a node's name (nodes.ts). */
  machine?: string;
}

/** Starts a shift-host process. Default: systemd-run --user (B.5); tests inject a fake. */
export interface Launcher {
  launch(spec: LaunchSpec): Promise<{ unit?: string }>;
  /** Stop a host we can't reach over its socket (still booting, or wedged). machine: where it runs (default here). */
  kill(shiftId: string, unit: string | null, machine?: string | null): Promise<void>;
}

/** remote: the socket is an ssh forward to a node (nodes.ts), connected only once the host answers. */
export type ConnectionFactory = (shiftId: string, socketPath: string, opts?: { remote?: boolean }) => HostConnection & { open(since: number, logId: string | null, timeoutMs?: number): Promise<void> };

/** What ShiftManager needs of the nodes (nodes.ts Nodes): the forward to a shift's socket there. */
export interface NodeLinks { forward(machine: string, socketPath: string): Promise<void> }

export interface RequestOpts {
  kind?: ShiftKind;
  reason: string;            // message | resurrect | task | manual | rotation
  forceNew?: boolean;        // new shift with handoff instead of resume
  taskId?: number | null;
  cwd?: string;
  /** Run on this account (B.7 switch); default: the account manager's pick. */
  account?: string;
  /** forceNew, but never over a turn in progress or a shift still starting: ShiftBusyError instead. */
  spareTurn?: boolean;
  /**
   * The owner wrote to a task worker whose task is closed: its last session goes on, to talk only (chatRefusal says when it
   * cannot). Everything the request to the model starts with stays as it was (system.md, model, tools, account, directory),
   * so within the cache's hour the conversation is read from the cache.
   */
  chat?: boolean;
}

/** Task 2287: a hook's payload as the log keeps it. A tool's whole output (a file read, a diff, a build log) went into
 *  every hook.PostToolUse row, 1.2GB of hq.db, and nothing reads it back: each long text keeps its head and its length,
 *  a long list its first items, and a payload still over HOOK_PAYLOAD_MAX (many short texts) only its top-level
 *  scalars (tool_name, session_id…). What acts on a hook (noteMerge, the wake hook) gets the payload whole. */
export const HOOK_TEXT_MAX = 2000;
export const HOOK_LIST_MAX = 50;
export const HOOK_PAYLOAD_MAX = 32_000;
export function forLog(v: unknown): unknown {
  const out = trimmed(v);
  const size = JSON.stringify(out)?.length ?? 0;
  if (size <= HOOK_PAYLOAD_MAX || !out || typeof out !== 'object' || Array.isArray(out)) return out;
  const top = Object.fromEntries(Object.entries(out).filter(([, x]) => x === null || typeof x !== 'object'));
  return { ...top, _trimmed: size };
}
function trimmed(v: unknown): unknown {
  if (typeof v === 'string') return v.length > HOOK_TEXT_MAX ? `${v.slice(0, HOOK_TEXT_MAX)}… [${v.length} תווים]` : v;
  if (Array.isArray(v)) return v.length > HOOK_LIST_MAX ? [...v.slice(0, HOOK_LIST_MAX).map(trimmed), `… [${v.length} פריטים]`] : v.map(trimmed);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimmed(x)]));
  return v;
}
/** Why he cannot talk to a finished worker itself, whatever the load (ShiftManager.chatRefusal). */
export type ChatRefusal = 'not_finished' | 'never_ran' | 'codex' | 'codex_only' | 'other_machine';

/** request({forceNew, spareTurn}) found the identity's current shift in the middle of something. */
export class ShiftBusyError extends Error {}
/**
 * Every Claude account is blocked (accounts.ts parkedUntil, invariant 17): no run starts until one reopens. A ShiftBusyError,
 * so the scheduler waits with no backoff; a message keeps its place (mailbox QUOTA_PARKED).
 */
export class QuotaParked extends ShiftBusyError {}

/** The account a new run goes to (B.7, #398): its token, on whatever machine it runs. */
export interface AccountChoice { name: string; tokenFile: string | null; tokenSha: string | null;
  /** Without a token: the managed config dir its login is in; null = the CLI's own ~/.claude. */
  configDir: string | null }

/** The token a node holds for a shift is not the one hq sent (nodes.ts RemoteLauncher): drift, the accounts' owner hears it. */
export class TokenDrift extends Error {
  readonly account: string;
  readonly machine: string;
  constructor(account: string, machine: string, msg: string) { super(msg); this.account = account; this.machine = machine; }
}

/**
 * A run's machine is no longer a node of hq.config.json (#562): not one that does not answer now (nodes.ts NodeUnreachable,
 * which is waited for), one that is gone. Nothing there can be stopped or reached again, so its run counts as dead.
 */
export class NodeGone extends Error {
  override name = 'NodeGone';
  readonly machine: string;
  constructor(machine: string) { super(`no node ${machine} in hq.config.json`); this.machine = machine; }
}

/** A conversation that was stopped by the safeguards ends, and a new one goes on from its handoff (fresh-conversation.ts). */
export const MODEL_FRESH = 'model_fresh';

const NEW_SHIFT_REASONS = new Set([MODEL_FRESH, 'rotation', 'task_done', 'role_change', 'machine_move', 'resume_rejected', 'stuck']);

/**
 * SQL on `messages`: read in a conversation that ended for MODEL_FRESH, or before it. It may be what the safeguards stopped, so
 * its text does not go into the prime of a later conversation. Not one that a later conversation took in.
 */
const STOPPED_BEFORE = `(state = 'seen' AND EXISTS (SELECT 1 FROM shifts f WHERE f.identity = messages.to_identity AND f.end_reason = '${MODEL_FRESH}'
  AND messages.created_at <= f.ended_at AND NOT EXISTS (SELECT 1 FROM shifts l WHERE l.id = messages.shift_id AND l.shift_no > f.shift_no)))`;

/** `systemctl --user` needs the user bus; a shell started outside the session may lack XDG_RUNTIME_DIR. */
function userBusEnv(): NodeJS.ProcessEnv {
  const uid = process.getuid?.();
  return process.env.XDG_RUNTIME_DIR || uid == null ? process.env : { ...process.env, XDG_RUNTIME_DIR: `/run/user/${uid}` };
}

/** Through the spawner (spawner.ts), not a fork of hq: four at a shift's start, two at its stop. */
function systemctl(args: string[]): Promise<{ code: number | null; err: string }> {
  return new Promise((resolve) => {
    spawnerExec('systemctl', ['--user', ...args], { env: userBusEnv() }, (e, _out, stderr) => {
      if (!e) return resolve({ code: 0, err: stderr.trim() });
      if (typeof e.code === 'number') return resolve({ code: e.code, err: stderr.trim() });
      // Killed by a signal: no exit code. A spawn error (ENOENT…): -1 with its message, as before.
      resolve(e.signal || e.killed ? { code: null, err: stderr.trim() || e.message } : { code: -1, err: e.message });
    });
  });
}

/** How Codex words a turn that ran out of quota ("You've hit your usage limit…", a 429). */
export const CODEX_LIMIT = /usage limit|rate limit reached|\b429\b.*too many requests/i;

/** The first program of a shell line, past a `cd`. Only its first line: what follows may be the text of a heredoc. */
const shellProgram = (line: string): string =>
  (line.trim().split('\n')[0] ?? '').split(/&&|\|\||[;|]/).map((c) => c.trim()).filter((c) => !/^(cd|export|set)\b/.test(c)).map((c) => safeCommand([c])).find(Boolean) ?? '';

/** Over the 15 seconds the adapter gives the agent, so that the adapter's answer, or its refusal, is the one that counts. */
const PING_WAIT_MS = 20_000;
/** Answers this close together are one write. */
const PING_WRITE_MS = 250;

export const shiftUnit = (shiftId: string) => `company-shift@${shiftId}.service`;

/** The flags hq passes to the shift-host (shift-host cli.ts --args-file). shift-no comes from the store. */
export function hostArgs(spec: LaunchSpec, stateDir: string): Record<string, string | boolean | string[]> {
  return {
    identity: spec.identity, shift: spec.shiftId, 'shift-no': String(spec.shiftNo), 'session-id': spec.sessionId,
    cwd: spec.cwd, 'state-dir': stateDir, resume: spec.resume,
    ...(spec.provider ? { provider: spec.provider } : {}),
    ...(spec.codexModel ? { 'codex-model': spec.codexModel } : {}),
    ...(spec.codexMode ? { 'codex-mode': spec.codexMode } : {}),
    ...(spec.reviewModel ? { 'review-model': spec.reviewModel } : {}),
    ...(spec.model && spec.provider !== 'codex' ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort } : {}),
    ...(spec.guard && spec.provider !== 'codex' ? { guard: spec.guard } : {}),
    ...(spec.chatOnly ? { 'chat-only': true } : {}),
    ...(spec.companyMcp && spec.provider !== 'codex' ? { 'company-mcp': spec.companyMcp } : {}),
    ...(spec.steps && spec.provider !== 'codex' ? { steps: true } : {}),
    ...(spec.autoEnvironment ? { 'permission-mode': 'auto', 'auto-environment': spec.autoEnvironment } : {}),
    ...(spec.systemPromptFile ? { 'append-system-prompt-file': spec.systemPromptFile } : {}),
    ...(spec.oauthTokenFile ? { 'oauth-token-file': spec.oauthTokenFile } : {}),
    ...(spec.configDir && !spec.oauthTokenFile ? { 'config-dir': spec.configDir } : {}),
  };
}

/**
 * Persistent template unit packages/shift-host/systemd/company-shift@.service (bet 3: transient units do
 * not survive a reboot). hq writes shifts/<shift>/host-args.json, then `enable --now`; enabled instances
 * come back at boot. An ended shift is `disable --now`d so it doesn't.
 */
export class TemplateLauncher implements Launcher {
  private stateDir: string;
  private templateFile: string;
  private linked = false;
  constructor(stateDir: string, templateFile: string) {
    // The template unit reads %h/.local/state/agent-company/shifts/%i/host-args.json: no other state dir.
    if (resolvePath(stateDir) !== resolvePath(join(homedir(), '.local', 'state', 'agent-company'))) {
      throw new Error(`the shift template only supports the default state dir, not ${stateDir}`);
    }
    this.stateDir = stateDir;
    this.templateFile = templateFile;
  }

  private async ensureTemplate(): Promise<void> {
    if (this.linked) return;
    const cat = await systemctl(['cat', 'company-shift@.service']);
    if (cat.code !== 0) {
      const r = await systemctl(['link', this.templateFile]);
      if (r.code !== 0) throw new Error(`systemctl link ${this.templateFile}: ${r.err}`);
    }
    this.linked = true;
  }

  async launch(spec: LaunchSpec): Promise<{ unit?: string }> {
    await this.ensureTemplate();
    const dir = shiftDir(statePaths('', this.stateDir), spec.shiftId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = `${dir}/host-args.json`;
    writeFileSync(`${file}.tmp`, JSON.stringify(hostArgs(spec, this.stateDir), null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    // StartLimitBurst would otherwise block a resume right after a few failed starts.
    await systemctl(['reset-failed', spec.unit]);
    const r = await systemctl(['enable', '--now', spec.unit]);
    if (r.code !== 0) throw new Error(`systemctl enable --now ${spec.unit}: ${r.err.slice(0, 300)}`);
    return { unit: spec.unit };
  }

  /** Stop and disable (waits until stopped). Unknown/inactive units are fine; one still active is an error. */
  async kill(shiftId: string, unit: string | null): Promise<void> {
    const u = unit ?? shiftUnit(shiftId);
    await systemctl(['disable', '--now', u]);
    const active = await systemctl(['is-active', '--quiet', u]);
    if (active.code === 0) throw new Error(`${u} is still active after disable --now`);
  }
}

export interface ShiftEvents {
  live: [ShiftRow];
  delta: [ShiftRow, EngineDelta];
  frame: [ShiftRow, LoggedFrame, boolean]; // live=false: replayed after a reconnect
  ended: [ShiftRow, string, string]; // the row, why, the state it ended from (`starting`: it never came up)
  unread: [ShiftRow]; // its process is gone and nothing more comes from it: what is still `delivered` there was never read
  launchFailed: [string, string, Error]; // identity, shiftId, error
  tokenDrift: [ShiftRow, TokenDrift];
  codexLimit: [ShiftRow, string]; // a Codex task worker's turn hit the usage limit: the error text
  deniedStop: [ShiftRow, string, number, string | null]; // auto mode: the turn ended after a block nobody heard of, or the process did (its end reason); the last seq
  wakeHook: [ShiftRow, Record<string, unknown>]; // a CronCreate/ScheduleWakeup the hook turned into a wake (WAKE_HOOK_EVENT)
}

export class ShiftManager extends EventEmitter<ShiftEvents> {
  suspendStarts = false;
  /** Shorter only in tests whose host never reports its exit. */
  stopWaitMs = STOP_WAIT_MS;
  readonly conns = new Map<string, HostConnection>();
  private connecting = new Set<string>();
  private readonly paths;

  private store: Store;
  private cfg: HqConfig;
  private launcher: Launcher;
  private factory: ConnectionFactory;
  constructor(store: Store, cfg: HqConfig, launcher: Launcher,
    factory: ConnectionFactory = (id, path, o) => new HostClient(id, path, { awaitHello: o?.remote })) {
    super();
    this.store = store;
    this.cfg = cfg;
    this.launcher = launcher;
    this.factory = factory;
    this.paths = statePaths('', cfg.stateDir);
    mkdirSync(this.paths.shiftsDir, { recursive: true, mode: 0o700 });
  }

  get(id: string): ShiftRow | undefined {
    return this.store.db.prepare('SELECT * FROM shifts WHERE id = ?').get(id) as ShiftRow | undefined;
  }

  current(identity: string): ShiftRow | undefined {
    return this.store.db.prepare(`SELECT * FROM shifts WHERE identity = ? AND state IN ('starting','live') ORDER BY shift_no DESC LIMIT 1`)
      .get(identity) as ShiftRow | undefined;
  }

  last(identity: string): ShiftRow | undefined {
    return this.store.db.prepare('SELECT * FROM shifts WHERE identity = ? ORDER BY shift_no DESC LIMIT 1').get(identity) as ShiftRow | undefined;
  }

  active(): ShiftRow[] {
    return this.store.db.prepare(`SELECT * FROM shifts WHERE state IN ('starting','live')`).all() as ShiftRow[];
  }

  connection(shiftId: string): HostConnection | undefined {
    const c = this.conns.get(shiftId);
    return c?.connected ? c : undefined;
  }

  private patch(id: string, fields: Partial<ShiftRow>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    this.store.db.prepare(`UPDATE shifts SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...fields, id });
  }

  /**
   * Make sure `identity` has a shift (B.2 "when a shift starts"). Resume the last session unless the
   * last shift ended for a reason that requires a fresh one (rotation, role change, rejected resume…).
   */
  private locks = new Map<string, Promise<unknown>>();

  /** Serialize lifecycle changes per identity so two callers never launch the same shift twice. */
  private locked<T>(identity: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(identity) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.locks.set(identity, next);
    void next.catch(() => {}).finally(() => { if (this.locks.get(identity) === next) this.locks.delete(identity); });
    return next;
  }

  request(identity: string, opts: RequestOpts): Promise<ShiftRow> {
    // Wanted now: a compaction of its resting conversation gives way, and the whole one goes on, its cache still warm.
    this.resting.get(identity)?.giveWay('wanted');
    return this.locked(identity, () => this.requestUnlocked(identity, opts));
  }

  /** A task worker (team_kind task) whose task ended (as in mailbox.ts taskClosed): no shift starts for it again except by hand. */
  private taskClosed(identity: string, taskId?: number | null): boolean {
    const r = (taskId != null
      ? this.store.db.prepare('SELECT state FROM tasks WHERE id = ?').get(taskId)
      : this.store.db.prepare(`SELECT t.state FROM tasks t JOIN identities i ON i.id = t.identity
          WHERE t.identity = ? AND i.team_kind = 'task' ORDER BY t.id DESC LIMIT 1`).get(identity)) as { state: string } | undefined;
    return r?.state === 'done' || r?.state === 'closed';
  }

  private async requestUnlocked(identity: string, opts: RequestOpts): Promise<ShiftRow> {
    if (!setupMayRun(this.store, this.cfg.companyDir)) throw new ShiftBusyError('Setup needs acknowledgement and project selection');
    if (this.suspendStarts) throw new ShiftBusyError('החלפת מצב מתבצעת');
    if (this.cfg.codexLean && !['message', 'manual', 'resurrect'].includes(opts.reason)) {
      throw new Error('מצב Codex רזה: עובד מתעורר רק מפנייה ישירה של הבעלים');
    }
    // Codex for the whole company (codex/lean, owner messages only), or for this one task (open_team engine codex, task 836).
    const codexTask = this.cfg.codexLean ? null : this.codexTask(opts.taskId ?? null, identity);
    const onCodex = !!this.cfg.codexLean || !!codexTask;
    const cur = this.current(identity);
    const providerChanged = !!cur && (cur.account === 'codex') !== onCodex;
    if (providerChanged) {
      if (this.midTurn(cur!)) throw new ShiftBusyError(`${identity}: the current turn must finish before changing provider`);
      opts = { ...opts, forceNew: true, reason: 'message' };
    }
    if (cur && !opts.forceNew) {
      if (!this.conns.get(cur.id)?.connected) this.store.bg(this.attach(cur), 'shift.attach');
      return cur;
    }
    if (cur && opts.forceNew && opts.spareTurn && this.midTurn(cur)) throw new ShiftBusyError(`${identity} is in the middle of a turn`);
    // Every account blocked: nothing starts, and a running shift is not stopped for a start that would only fail.
    const parked = onCodex ? null : this.quotaParked?.() ?? null;
    if (parked) throw new QuotaParked(parked);
    // A worktree that is lost does not cost the running shift: the check comes before the stop.
    if (cur && opts.forceNew && !opts.cwd) {
      const pre = this.taskCwd(opts.taskId ?? null, identity);
      if (pre) await this.checkTaskCwd(pre);
    }
    if (cur && opts.forceNew) await this.stopUnlocked(cur.id, opts.reason);
    // Checked under the identity's lock: a request queued before close_team/status done never launches a closed task.
    if (opts.chat) {
      const why = this.chatRefusal(identity);
      if (why) throw new Error(`no conversation with ${identity}: ${why}`);
      await this.worktreeClosing?.(this.last(identity)!.task_id);
    } else if (opts.reason !== 'manual' && this.taskClosed(identity, opts.taskId)) throw new Error(`task of ${identity} is done: not starting a shift for it`);

    const last = this.last(identity);
    // A standing worker woken with no task named (a message, the watchdog) while a task of its is under way works on
    // that task, in its worktree: never in the checkout beside it, and never in a conversation's session.
    const ownTask = opts.taskId == null ? this.standingTask(identity) : undefined;
    // A shift number whose session never ran (launch/stop failed before any frame) is reused as new.
    const neverRan = !!last && last.host_seq === 0 && last.run_start_seq == null;
    // A conversation goes on in the full session only while its prompt cache is warm; else a new one starts from the summary.
    const wouldResume = opts.chat ? !!this.chatCache(last!) : !!last && last.kind !== 'chat' && (last.account === 'codex') === onCodex && !neverRan && !opts.forceNew && !NEW_SHIFT_REASONS.has(last.end_reason ?? '')
      && !this.pastTask(identity, last.task_id) && (!ownTask || last.task_id === ownTask.id);
    let cwd = (opts.chat ? last!.cwd : null) ?? opts.cwd ?? this.taskCwd(opts.taskId ?? ownTask?.id ?? (wouldResume ? last!.task_id : null), identity) ?? this.projectCwd(identity) ?? this.cfg.defaultCwd;
    // A task placed on a node (nodes.ts) runs there, every run; everything else runs here.
    const taskMachine = this.taskMachine(opts.taskId ?? ownTask?.id ?? (wouldResume ? last!.task_id : null), identity);
    const remoteConversation = !!this.cfg.codexLean && taskMachine !== LOCAL;
    const machine = remoteConversation ? LOCAL : taskMachine;
    if (remoteConversation) cwd = this.cfg.defaultCwd; // Never silently edit another machine's worktree here.
    // An open task's worktree, through worktreeOk before anything is spawned in it (task 1730). The scheduler's start passes
    // a cwd it has just checked (prepareWorktree).
    if (!opts.cwd && !remoteConversation) await this.checkTaskCwd(cwd);
    // The session lives where it ran (Claude Code keeps sessions per cwd, per machine): elsewhere, a new shift. Rows
    // from before v7 have no cwd and resume as before (on hq-host defaultCwd is the agent-company checkout itself).
    const moved = (!!last?.cwd && last.cwd !== cwd) || (!!last && (last.machine ?? LOCAL) !== machine);
    const resume = wouldResume && !moved;
    const shiftNo = resume || (neverRan && !opts.forceNew && (last?.account === 'codex') === onCodex) ? last!.shift_no : (last?.shift_no ?? 0) + 1;
    const shiftId = `${identity}-${shiftNo}`;
    const socketPath = shiftSocketPath(this.paths, shiftId);
    const sessionId = sessionIdFor(identity, shiftNo);
    const now = this.store.now();
    const kind: ShiftKind = opts.chat ? 'chat' : opts.kind ?? (last?.kind === 'chat' ? 'work' : last?.kind) ?? (this.cfg.capacity.residents.includes(identity) ? 'resident' : 'work');
    const taskId = remoteConversation ? null : opts.taskId ?? ownTask?.id ?? (resume || opts.chat ? last!.task_id : null);
    this.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, session_id, state, kind, socket_path, task_id, started_at, last_event_at, cwd, machine)
        VALUES (?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state='starting', kind=excluded.kind, started_at=excluded.started_at, ended_at=NULL,
        end_reason=NULL, last_event_at=excluded.last_event_at, in_turn=0, long_tool=0, stuck_since=NULL, nudged_at=NULL,
        interrupted_at=NULL, dead_signals=0, pid=NULL, host_pid=NULL, proc_start=NULL, last_ping_ok_at=NULL,
        unit_released_at=NULL, run_start_seq=NULL, bg_tasks='[]', task_id=excluded.task_id, cwd=excluded.cwd, machine=excluded.machine,
        context_tokens=CASE WHEN ? THEN shifts.context_tokens END, rest_compact_at=NULL, lower_model=NULL, cli_version=NULL`)
      .run(shiftId, identity, shiftNo, sessionId, kind, socketPath, taskId, now, now, cwd, machine, resume ? 1 : 0);
    const row = this.get(shiftId)!;
    this.store.emit('shift.state', identity, { shift: shiftId, state: 'starting', resume, reason: opts.reason,
      ...(machine !== LOCAL ? { machine } : {}), ...(moved && wouldResume ? { moved_from: last!.cwd, cwd } : {}) });
    const unit = shiftUnit(shiftId);
    this.patch(shiftId, { unit });
    this.heldExits.delete(shiftId); // held exits belong to a previous connection/run
    let stage = 'stop_failed';
    try {
      // The previous run's host may still be up (it lingers 10 min after claude exits, and answers `stop`
      // before it is gone). Stop it and wait, so two hosts never serve one shift.
      // A run on a node gone from the config is dead (#562): nothing there to stop, and the launch goes on.
      if (last?.unit) await this.launcher.kill(last.id, last.unit, last.machine).catch((e: Error) => { if (e instanceof NodeGone) this.releaseGone(last, e); else throw e; });
      stage = 'launch_failed';
      await this.settleDead(identity, resume ? shiftId : null);
      // What an older host left in the dead CLI's queue: no start brings it back, a resume included (#26).
      this.store.db.prepare(`UPDATE messages SET state = 'queued', held_by_cli = 0, shift_id = NULL, resurrected = 0
        WHERE to_identity = ? AND state = 'delivered' AND held_by_cli = 1`).run(identity);
      const domain = opts.chat ? null : await this.taskDomain(taskId, identity);
      // The worktree is gone, and Claude Code finds a session by its directory: an empty one in its place (markEnded removes it).
      if (opts.chat) mkdirSync(cwd, { recursive: true });
      else await this.writePrime(shiftId, identity, !!domain);
      if (this.cfg.codexLean) this.writeContinuity(shiftId, identity, taskMachine);
      const auto = !onCodex && !opts.chat && launchMode(this.store, identity, taskId, workSettings(this.store, this.cfg).autoMode) === 'auto';
      const project = getIdentity(this.store, identity)?.project;
      const before = opts.chat && resume ? this.lastLaunch(shiftId, identity) : null;
      const systemPromptFile = before?.systemPromptFile ?? this.writeSystem(shiftId, identity, domain, auto, opts.chat ? await this.chatBrief(shiftId, identity) : undefined);
      // Every machine the same: the account with room, and its token, here or on a node. An account that never had a token
      // runs on its login here; on a node, on the node's own (nodeAccount: not this account's quota). A chat with a
      // finished worker stays on the account whose prompt cache it is in.
      const acct: AccountChoice | null = onCodex ? { name: 'codex', tokenFile: null, tokenSha: null, configDir: null }
        : this.chooseAccount ? this.chooseAccount(identity, opts.account ?? (opts.chat ? last!.account ?? undefined : undefined)) : null;
      if (!acct && this.chooseAccount) throw new Error('אין חשבון Claude עם טוקן מוכן להפעלה');
      const nodeLogin = !!acct && !onCodex && !acct.tokenFile && machine !== LOCAL;
      this.patch(shiftId, { account: nodeLogin ? nodeAccount(machine) : acct?.name ?? null });
      await this.launcher.launch({
        shiftId, identity, shiftNo, sessionId, resume, kind, socketPath, taskId, unit,
        cwd, systemPromptFile, account: nodeLogin ? nodeAccount(machine) : acct?.name ?? null, oauthTokenFile: acct?.tokenFile ?? null,
        tokenSha: acct?.tokenSha ?? null, configDir: nodeLogin ? null : acct?.configDir ?? null, machine,
        ...(this.cfg.codexLean ? { provider: 'codex' as const, codexModel: this.cfg.codexModel, effort: this.engineFor(identity).effort }
          : codexTask ? { provider: 'codex' as const, codexMode: 'task' as const, codexModel: codexTask.model ?? this.cfg.codexModel,
            effort: this.engineFor(identity).effort,
            ...(this.cfg.engine.model ? { reviewModel: this.cfg.engine.model } : {}) }
          : before ?? this.engineFor(identity)),
        ...(opts.chat ? { chatOnly: true } : stepsTask(this.store, identity, taskId) != null ? { steps: true } : {}),
        ...(auto ? { autoEnvironment: autoEnvironment(project ? readCharter(this.cfg.companyDir, project) : null, cwd, machine) } : {}),
      });
    } catch (e) {
      this.markEnded(shiftId, 'dead', stage);
      if (e instanceof TokenDrift) this.emit('tokenDrift', this.get(shiftId)!, e);
      this.emit('launchFailed', identity, shiftId, e as Error);
      throw e;
    }
    this.store.bg(this.attach(row), 'shift.attach');
    return this.get(shiftId)!;
  }

  /**
   * Why he cannot talk to this finished worker itself (his message goes to its team lead); null = he can. A worker on Codex
   * or on a node would need an engine or a login that is not its own here.
   */
  chatRefusal(identity: string): ChatRefusal | null {
    if (!this.taskClosed(identity)) return 'not_finished';
    const last = this.last(identity);
    return this.chatRefused(last ?? null, !!last && !!this.store.db.prepare('SELECT 1 FROM shifts WHERE identity = ? AND context_tokens IS NOT NULL LIMIT 1').get(identity));
  }

  /** The same, for a finished task worker whose last shift and whether it ever ran a turn were read already (mailbox.ts finished). */
  chatRefused(last: { account: string | null; machine: string | null } | null, ran: boolean): ChatRefusal | null {
    if (!last || !ran) return 'never_ran';
    if (last.account === 'codex') return 'codex';
    if (this.cfg.codexLean) return 'codex_only';
    if ((last.machine ?? LOCAL) !== LOCAL) return 'other_machine';
    return null;
  }

  /** The session a finished worker answers from in full: what of it the prompt cache still holds, and until when. Null = it answers from its summary. */
  chatCache(last: ShiftRow): { tokens: number; until: number } | null {
    if (last.end_reason === 'resume_rejected') return null;
    const left = cacheLeft(this.store, last);
    const file = left && this.transcript(last);
    return file && existsSync(file) ? left : null;
  }

  private transcript(s: Pick<ShiftRow, 'cwd' | 'session_id'>): string | null {
    return s.cwd && s.session_id ? join(this.cfg.claudeHome, 'projects', projectSlug(s.cwd), `${s.session_id}.jsonl`) : null;
  }

  /** What a finished worker's new conversation starts from (finished-brief.ts), with its transcripts beside it as a log to search. */
  private async chatBrief(shiftId: string, identity: string): Promise<string> {
    const dir = shiftDir(this.paths, shiftId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sessions = this.store.db.prepare(`SELECT cwd, session_id FROM shifts WHERE identity = ? AND id != ? ORDER BY shift_no`).all(identity, shiftId) as Pick<ShiftRow, 'cwd' | 'session_id'>[];
    const log = join(dir, 'work-log.md');
    const written = await writeWorkLog(sessions.map((s) => this.transcript(s)).filter((f) => f != null), log).catch((e: Error) => {
      this.store.emit('shift.work_log_failed', identity, { shift: shiftId, error: e.message });
      return false;
    });
    return finishedBrief(this.store, identity, written ? log : null);
  }

  /** What a shift's last run was launched with: its system prompt file as it is on disk, and the model, effort, permission mode and place of the company tools (while its project still has them there) of host-args.json. */
  private lastLaunch(shiftId: string, identity: string): Pick<LaunchSpec, 'systemPromptFile' | 'model' | 'effort' | 'companyMcp' | 'steps' | 'autoEnvironment'> {
    const dir = shiftDir(this.paths, shiftId);
    const file = join(dir, 'system.md');
    let args: Record<string, unknown> = {};
    try { args = JSON.parse(readFileSync(join(dir, 'host-args.json'), 'utf8')) as Record<string, unknown>; } catch { /* the CLI's defaults */ }
    return { ...(existsSync(file) ? { systemPromptFile: file } : {}),
      ...(typeof args.model === 'string' ? { model: args.model } : {}), ...(typeof args.effort === 'string' ? { effort: args.effort } : {}),
      ...(args['company-mcp'] === 'host' && this.engineFor(identity).companyMcp ? { companyMcp: 'host' as const } : {}),
      ...(args.steps === true ? { steps: true } : {}),
      ...(Array.isArray(args['auto-environment']) ? { autoEnvironment: args['auto-environment'] as string[] } : {}) };
  }

  /** The close of a task's worktree, if it is under way (set by hq: scheduler.ts). */
  worktreeClosing: ((taskId: number | null) => Promise<void> | undefined) | null = null;

  /** A standing worker's task that is under way (running, resting, or started and interrupted), if any. */
  private standingTask(identity: string): { id: number } | undefined {
    if (!isStandingWorker(getIdentity(this.store, identity), this.cfg.managerId)) return undefined;
    return this.store.db.prepare(`SELECT id FROM tasks WHERE identity = ? AND (state IN ('running','resting')
      OR (state IN ('open','interrupted') AND started_at IS NOT NULL)) ORDER BY updated_at DESC LIMIT 1`).get(identity) as { id: number } | undefined;
  }

  /** Its worker read it in a conversation the safeguards stopped (STOPPED_BEFORE): hq does not quote it to the one after. */
  closedByStop(msgId: string): boolean {
    return this.store.db.prepare(`SELECT 1 FROM messages WHERE id = ? AND ${STOPPED_BEFORE}`).get(msgId) != null;
  }

  /** In a turn or still starting (a message just woke it): stopping it now would cut an answer. */
  midTurn(s: ShiftRow): boolean {
    return s.in_turn === 1 || s.state === 'starting';
  }

  /**
   * The last run belonged to a task that is now done (closed while its standing worker rested): a message after
   * it wakes a new session in the project checkout, not the task's session in a worktree that is gone. A task
   * worker exists only for its task, so this never applies to one.
   */
  private pastTask(identity: string, taskId: number | null): boolean {
    if (taskId == null || !isStandingWorker(getIdentity(this.store, identity), this.cfg.managerId)) return false;
    return (this.store.db.prepare('SELECT state FROM tasks WHERE id = ?').get(taskId) as { state: string } | undefined)?.state === 'done';
  }

  /**
   * A task worker always runs in its task's worktree (B.5), also when a message or the watchdog wakes it:
   * a resume elsewhere would not find its session, and would work in the wrong tree.
   */
  private taskCwd(taskId: number | null, identity: string): string | undefined {
    // A fresh (not resumed) shift of a task identity carries no task id: the identity is the task's own.
    const r = (taskId != null
      ? this.store.db.prepare('SELECT worktree FROM tasks WHERE id = ?').get(taskId)
      : this.store.db.prepare(`SELECT t.worktree FROM tasks t JOIN identities i ON i.id = t.identity
          WHERE t.identity = ? AND i.team_kind = 'task' AND t.state != 'done' ORDER BY t.updated_at DESC LIMIT 1`).get(identity)
    ) as { worktree: string | null } | undefined;
    return r?.worktree ?? undefined;
  }

  /** A task whose worker runs on Codex (open_team engine codex): its model, found like taskCwd. Null = Claude. A task worker's
   *  task that is done counts too: a manual start of it stays on Codex, never on Claude by itself. */
  private codexTask(taskId: number | null, identity: string): { model: string | null } | null {
    const r = (taskId != null
      ? this.store.db.prepare('SELECT labels FROM tasks WHERE id = ?').get(taskId)
      : this.store.db.prepare(`SELECT t.labels FROM tasks t JOIN identities i ON i.id = t.identity
          WHERE t.identity = ? AND i.team_kind = 'task' ORDER BY t.updated_at DESC LIMIT 1`).get(identity)
    ) as { labels: string } | undefined;
    return codexOf(r?.labels);
  }

  /** The domain of a shift's task and its page, found like codexTask. A page that cannot be read never holds up the launch. */
  private async taskDomain(taskId: number | null, identity: string): Promise<TaskDomain | null> {
    const r = (taskId != null
      ? this.store.db.prepare('SELECT labels, project FROM tasks WHERE id = ?').get(taskId)
      : this.store.db.prepare(`SELECT t.labels, t.project FROM tasks t JOIN identities i ON i.id = t.identity
          WHERE t.identity = ? AND i.team_kind = 'task' ORDER BY t.updated_at DESC LIMIT 1`).get(identity)
    ) as { labels: string; project: string | null } | undefined;
    const domain = domainOf(r?.labels);
    if (!domain || !r?.project || !this.domainPage) return null;
    const page = await this.domainPage(r.project, domain).catch(() => null);
    if (page == null) this.store.emit('task.domain_page_missing', identity, { project: r.project, domain });
    return page == null ? null : { project: r.project, domain, page };
  }

  /** The machine a task's shifts run on: the task's (nodes.ts), else here. Found like taskCwd. */
  private taskMachine(taskId: number | null, identity: string): string {
    const r = (taskId != null
      ? this.store.db.prepare('SELECT machine FROM tasks WHERE id = ?').get(taskId)
      : this.store.db.prepare(`SELECT t.machine FROM tasks t JOIN identities i ON i.id = t.identity
          WHERE t.identity = ? AND i.team_kind = 'task' AND t.state != 'done' ORDER BY t.updated_at DESC LIMIT 1`).get(identity)
    ) as { machine: string | null } | undefined;
    return r?.machine ?? LOCAL;
  }

  /**
   * A standing identity of a project (its CEO…) runs in the project's first checkout (B.5), so the project's
   * own CLAUDE.md, hooks, skills and agents load. Task workers are not standing: they run in their worktree.
   * No checkout, a dormant project, another machine or a missing repository: hq's default cwd, and an event.
   */
  private projectCwd(identity: string): string | undefined {
    const i = getIdentity(this.store, identity);
    if (!i?.project || i.team_kind === 'task' || i.source === 'runtime') return undefined;
    const ch = readCharter(this.cfg.companyDir, i.project);
    if (!ch || noWorkers(ch)) return undefined;
    try {
      return this.workspaces.checkout(ch)?.path;
    } catch (e) {
      this.store.emit('shift.project_cwd_failed', identity, { project: i.project, error: (e as Error).message });
      return undefined;
    }
  }

  /** Checkout lookup for standing identities (the machine check uses this host's name). */
  workspaces = new Workspaces();

  /** The nodes (hq.ts); null = none, every shift is here. */
  nodes: NodeLinks | null = null;

  /** Connect (with retries while the host boots) and keep the connection. Safe to call repeatedly. */
  async attach(row: ShiftRow, tries = 20, delayMs = 250): Promise<boolean> {
    if (this.conns.get(row.id)?.connected || this.connecting.has(row.id)) return true;
    this.connecting.add(row.id);
    try {
      for (let i = 0; i < tries && !this.closed; i++) {
        const fresh = this.get(row.id);
        if (!fresh || (fresh.state !== 'starting' && fresh.state !== 'live')) return false;
        const path = fresh.socket_path ?? shiftSocketPath(this.paths, row.id);
        const remote = (fresh.machine ?? LOCAL) !== LOCAL;
        const c = this.factory(row.id, path, remote ? { remote } : undefined);
        this.wire(c);
        // Kept before open: a remote connection is up only once hello came, and `live` can come in the same read as
        // hello, before open's caller runs again. The flush on `live` must already find it (connection() checks it is up).
        this.conns.set(row.id, c);
        const drop = () => { c.removeAllListeners(); if (this.conns.get(row.id) === c) this.conns.delete(row.id); };
        try {
          // A node's shift: its socket there, forwarded to the same path here (again after an hq restart).
          if (remote) {
            if (!this.nodes) throw new Error(`shift ${row.id} runs on ${fresh.machine}, and no nodes are configured`);
            await this.nodes.forward(fresh.machine, path);
          }
          await c.open(fresh.host_seq, fresh.host_log_id);
          const now = this.get(row.id);
          // Raced with markEnded/a relaunch while connecting: drop this socket, it belongs to a dead host.
          if (this.closed || !now || now.started_at !== fresh.started_at || (now.state !== 'starting' && now.state !== 'live')) {
            drop(); c.close(); return false;
          }
          return true;
        } catch {
          drop();
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      return false;
    } finally {
      this.connecting.delete(row.id);
    }
  }

  private wire(c: HostConnection): void {
    const id = c.shiftId;
    c.on('hello', (info: HostInfo) => {
      if (this.closed) return;
      const row = this.get(id);
      this.openTools.set(id, new Set(info.activeTools));
      const fields: Partial<ShiftRow> = {
        host_pid: info.hostPid, pid: info.claudePid, host_log_id: info.logId,
        proc_start: info.claudeProcStart ?? (info.claudePid ? procStart(info.claudePid) : null),
        in_turn: info.state === 'busy' ? 1 : 0, long_tool: info.activeTools?.length ? 1 : 0,
        ...(info.claudeVersion ? { cli_version: info.claudeVersion } : {}),
      };
      // A different durable log (new host process) or one shorter than ours: the host replays from 0,
      // and we dedupe by (logId, seq) from scratch.
      if (row && (row.host_log_id !== info.logId || info.lastSeq < row.host_seq)) fields.host_seq = 0;
      this.patch(id, fields);
    });
    c.on('delta', (ev: EngineDelta) => {
      if (this.closed) return;
      const row = this.get(id);
      if (!row) return;
      // Deltas arrive per token: record progress at most every 5s so the watchdog sees it without a write per token.
      const now = this.store.now();
      if (now - (this.lastDeltaAt.get(id) ?? 0) >= 5000) {
        this.lastDeltaAt.set(id, now);
        this.patch(id, { last_event_at: now, stuck_since: null, nudged_at: null, interrupted_at: null, in_turn: 1 });
      }
      this.emit('delta', row, ev);
    });
    c.on('spoolReady', () => { if (!this.closed) this.store.bg(this.collectSpool(id), 'spool'); });
    c.on('live', () => {
      if (this.closed) return;
      // Replay is over: an `exited` replayed from the log counts only if no later `starting` followed it
      // (a host restarted by systemd or at boot logs exited → starting while hq wasn't looking).
      const held = this.heldExits.get(id) ?? [];
      this.heldExits.delete(id);
      for (const f of held) {
        const r = this.get(id);
        if (r && (r.run_start_seq == null || f.seq > r.run_start_seq)) this.markEnded(id, 'ended', this.stopping.get(id)?.reason ?? exitReason(f), r.started_at);
      }
      const row = this.get(id);
      if (!row || (row.state !== 'starting' && row.state !== 'live')) return;
      if (row.state === 'starting') {
        this.patch(id, { state: 'live', dead_signals: 0 });
        this.store.emit('shift.state', row.identity, { shift: id, state: 'live' });
      }
      this.emit('live', this.get(id)!);
    });
    c.on('frame', (f: LoggedFrame) => { if (!this.closed) this.onFrame(id, f, c.isLive); });
    c.on('close', () => {
      this.asked.delete(id); // an open question went with the connection: that says nothing about the agent
      if (this.closed) return;
      // An older connection of this shift closing after the next one is registered (attach keeps it before open): not ours.
      const cur = this.conns.get(id);
      if (cur && cur !== c) return;
      this.heldExits.delete(id); // never carried into the next connection
      this.conns.delete(id);
      const row = this.get(id);
      if (row && (row.state === 'live' || row.state === 'starting')) {
        this.store.emit('shift.disconnected', row.identity, { shift: id });
      }
    });
  }

  private heldExits = new Map<string, Extract<LoggedFrame, { t: 'lifecycle' }>[]>();
  /** Shifts whose turn compacted (rotation.ts): that turn's result does not set the context back to its pre-compaction size. */
  private compacted = new Set<string>();

  private onFrame(id: string, f: LoggedFrame, live = true): void {
    const row = this.get(id);
    if (!row) return;
    if (f.seq <= row.host_seq) return; // already folded (replay overlap)
    const now = this.store.now();
    // hq compacts its conversation while it rests (compactAtRest): what the run leaves behind is its cost and its new size.
    const at = this.resting.get(row.identity), atRest = !!at?.up && at.shift === id;
    const fields: Partial<ShiftRow> = { host_seq: f.seq };
    let deniedStop: string | null = null;
    // Progress = the engine doing something. Our own deliveries and their echoes are not progress (B.5 stuck).
    if ((f.t === 'event' && f.ev.kind !== 'user_echo') || f.t === 'lifecycle') {
      Object.assign(fields, { last_event_at: now, stuck_since: null, nudged_at: null, interrupted_at: null });
    }
    // A new run in the same log: the calls of the one before it ended with it.
    if (f.t === 'lifecycle' && f.state === 'starting') this.openOf(id).clear();
    if (f.t === 'event') {
      const ev = f.ev;
      const prKey = `${id}:${ev.kind === 'tool_use' || ev.kind === 'tool_result' ? ev.toolUseId : ''}`;
      if (ev.kind === 'tool_use' && ev.name === 'Bash') {
        const command = (ev.input as { command?: unknown } | null)?.command;
        if (typeof command === 'string' && createsPr(command)) this.prCreates.set(prKey, command);
      } else if (ev.kind === 'tool_result') {
        let command = this.prCreates.get(prKey);
        this.prCreates.delete(prKey);
        // An hq restart can occur between the tool call and its result. Recover only PR-shaped results.
        if (!command && !ev.isError && /https:\/\/github\.com\/[^\s]+\/pull\/\d+/.test(ev.preview)) {
          const prior = this.store.db.prepare(`SELECT data FROM events WHERE identity = ? AND type = 'engine.tool_use'
            AND json_extract(data, '$.shift') = ? AND json_extract(data, '$.ev.toolUseId') = ? ORDER BY seq DESC LIMIT 1`)
            .get(row.identity, id, ev.toolUseId) as { data: string } | undefined;
          const use = prior ? JSON.parse(prior.data).ev : null;
          if (use?.name === 'Bash') command = use.input?.command;
        }
        if (command && !ev.isError) {
          const url = createdPrFrom({ tool_name: 'Bash', tool_input: { command }, tool_response: ev.preview });
          if (url) recordTaskPr(this.store, row.task_id, row.identity, url, id, this.cfg.companyDir);
        }
      } else if (ev.kind === 'result') {
        for (const key of this.prCreates.keys()) if (key.startsWith(`${id}:`)) this.prCreates.delete(key);
      }
      if (ev.kind === 'steps' && row.kind !== 'chat') foldSteps(this.store, row, ev.change);
      if (row.denied && ev.kind === 'tool_result' && !ev.isError && this.reportedBlock(row, ev.toolUseId)) fields.denied = null;
      // A tool call in flight is not "stuck" (B.5): long builds and subagents legitimately stay quiet.
      if (ev.kind === 'tool_use') { fields.in_turn = 1; fields.long_tool = 1; this.openOf(id).add(ev.toolUseId); }
      else if (ev.kind === 'tool_result') { const open = this.openOf(id); open.delete(ev.toolUseId); fields.long_tool = open.size ? 1 : 0; }
      else if (ev.kind === 'text' || ev.kind === 'text_delta' || ev.kind === 'thinking_delta' || ev.kind === 'user_echo') fields.in_turn = 1;
      else if (ev.kind === 'result') {
        fields.in_turn = 0; fields.long_tool = 0; this.openOf(id).clear();
        if (row.denied) { fields.denied = null; deniedStop = row.denied; }
        const ctx = contextTokens(ev.usage);
        // A compaction's own result reports the summary call, which read the whole conversation: the boundary said what is left.
        const compacted = this.compacted.delete(id);
        if (ctx != null && !compacted) fields.context_tokens = ctx;
        try {
          const at = Date.parse(f.ts);
          recordTurn(this.store, row, f.seq, Number.isFinite(at) ? at : now, ev.durationMs, ev.usage, compacted ? null : ctx, ev.costUsd);
        } catch (e) {
          this.store.emit('cache.error', row.identity, { shift: id, seq: f.seq, error: (e as Error).message });
        }
        // A Codex task worker whose turn hit the ChatGPT usage limit: hq tells the opener (hq.ts), never moves it to Claude.
        // Also replayed after a reconnect: the seq filter above already drops what was seen, and the message id is fixed.
        if (row.account === 'codex' && !this.cfg.codexLean && ev.isError && CODEX_LIMIT.test(ev.text ?? '')) this.emit('codexLimit', row, ev.text ?? '');
      }
      else if (ev.kind === 'compact') {
        // A manual compaction (hq's `/compact`) is a turn of its own, and its result reports the summary call over the
        // whole conversation; the transcripts of 2.1.303 often carry no post_tokens for it: unknown until the next turn.
        // An automatic one mid-turn is followed by calls on the compacted context, which the result's last call reads.
        fields.context_tokens = typeof ev.postTokens === 'number' && ev.postTokens > 0 ? ev.postTokens : null;
        if (ev.trigger !== 'auto') this.compacted.add(id);
      }
      else if (ev.kind === 'init' && ev.sessionId && ev.sessionId !== row.session_id) fields.session_id = ev.sessionId;
      else if (ev.kind === 'rate_limit') {
        fields.rate_limited_until = ev.status === 'rejected' && ev.resetsAt ? ev.resetsAt * (ev.resetsAt < 1e12 ? 1000 : 1) : null;
      }
      else if (ev.kind === 'other' && ev.type === 'system' && (row.run_start_seq == null || f.seq >= row.run_start_seq)) {
        const bg = bgTasks(JSON.parse(row.bg_tasks || '[]') as string[], ev.subtype, ev.raw as Record<string, unknown>);
        if (bg) fields.bg_tasks = JSON.stringify(bg);
        if (ev.subtype === 'permission_denied') fields.denied = recordDenial(this.store, row, f.ts, ev.raw as Record<string, unknown>);
      }
      if (row.run_start_seq == null || f.seq >= row.run_start_seq) {
        const lower = lowerModel(row.lower_model, ev);
        if (lower !== undefined) fields.lower_model = lower;
        if (ev.kind === 'init' && ev.version) fields.cli_version = ev.version;
      }
      // Deltas are live-only (never persisted by hq); everything else is a fact in the event log.
      if (ev.kind === 'text_delta' || ev.kind === 'thinking_delta') this.emit('delta', row, ev);
      else if (ev.kind === 'steps') { /* said as task.steps */ }
      else if (!atRest || ev.kind === 'result' || ev.kind === 'compact') this.store.emit(`engine.${ev.kind}`, row.identity, { shift: id, seq: f.seq, ev, ...(atRest ? { at_rest: true } : {}) });
    } else if (f.t === 'lifecycle') {
      // A shift keeps one log across runs (resume, systemd restart, boot). The latest `starting` is the
      // current run; frames before it belong to older runs. Clock-independent.
      if (f.state === 'starting' && (row.run_start_seq == null || f.seq > row.run_start_seq)) fields.run_start_seq = f.seq;
      // Again from the same run when the whole log is replayed: what follows it in the log puts its own deliveries back.
      const runSeq = fields.run_start_seq ?? row.run_start_seq;
      const ours = runSeq == null || f.seq >= runSeq;
      if (ours && f.state === 'busy') fields.in_turn = 1;
      if (ours && f.state === 'idle') fields.in_turn = 0;
      // A new run (resume, restart) or an exit: the old process's background work died with it. A new one is on hq's model.
      if (fields.run_start_seq != null || (ours && f.state === 'exited')) fields.bg_tasks = '[]';
      if (fields.run_start_seq != null) { fields.lower_model = null; fields.cli_version = null; }
      if (atRest) stillResting(fields);
      this.noteTurnStart(row, fields);
      this.patch(id, fields);
      // Only from a host older than `resend` (shift-protocol.ts): sent again at the next start.
      if (f.heldByCli?.length) {
        const mark = this.store.db.prepare(`UPDATE messages SET held_by_cli = 1 WHERE id = ?`);
        for (const m of f.heldByCli) mark.run(m);
      }
      if (f.state === 'exited' && ours) {
        if (live) this.markEnded(id, 'ended', this.stopping.get(id)?.reason ?? exitReason(f), row.started_at);
        else this.heldExits.set(id, [...(this.heldExits.get(id) ?? []), f]); // decided at `live`
      }
      this.emit('frame', this.get(id)!, f, live);
      return;
    }
    if (atRest) stillResting(fields);
    this.noteTurnStart(row, fields);
    this.patch(id, fields);
    this.emit('frame', this.get(id)!, f, live);
    if (deniedStop) this.emit('deniedStop', row, deniedStop, f.seq, null);
  }

  /** The worker goes on: the task is no longer shown as stopped. The host says `busy` before the turn's first event. */
  private noteTurnStart(row: ShiftRow, fields: Partial<ShiftRow>): void {
    if (fields.in_turn === 1 && !row.in_turn) this.store.db.prepare('UPDATE tasks SET stuck_reason = NULL WHERE identity = ? AND stuck_reason IS NOT NULL').run(row.identity);
  }

  /** This call told someone who can act on the block (its opener, the manager or the owner) or ended the task, and nothing
   *  was blocked after it was sent. Read from the event log, so an hq restart in between loses nothing. */
  private reportedBlock(row: ShiftRow, toolUseId: string): boolean {
    const use = this.store.db.prepare(`SELECT seq, json_extract(data, '$.ev.name') name, json_extract(data, '$.ev.input') input FROM events
      WHERE identity = ? AND type = 'engine.tool_use' AND json_extract(data, '$.shift') = ? AND json_extract(data, '$.ev.toolUseId') = ? ORDER BY seq DESC LIMIT 1`)
      .get(row.identity, row.id, toolUseId) as { seq: number; name: string; input: string | null } | undefined;
    if (!use?.name.startsWith('mcp__company__')) return false;
    if (this.store.db.prepare(`SELECT 1 FROM events WHERE identity = ? AND type = 'engine.other' AND seq > ? AND json_extract(data, '$.shift') = ?
      AND json_extract(data, '$.ev.subtype') = 'permission_denied' LIMIT 1`).get(row.identity, use.seq, row.id)) return false;
    const op = use.name.slice('mcp__company__'.length), a = JSON.parse(use.input ?? '{}') as { to?: unknown; state?: unknown };
    if (op === 'tell') return ['owner', this.cfg.managerId, getIdentity(this.store, row.identity)?.reports_to].includes(a.to as string);
    return op === 'ask' || op === 'request_go' || (op === 'status' && (a.state === 'done' || a.state === 'task_done'));
  }

  /** `startedAt` guards against ending a newer run of the same shift id (a resume) by a stale caller. */
  markEnded(id: string, state: 'ended' | 'dead', reason: string, startedAt?: number): void {
    const row = this.get(id);
    if (!row || row.state === 'ended' || row.state === 'dead') return;
    if (startedAt != null && row.started_at !== startedAt) return;
    this.patch(id, { state, ended_at: this.store.now(), end_reason: reason, in_turn: 0, bg_tasks: '[]', denied: reason === 'account_switch' ? row.denied : null });
    this.conns.get(id)?.close();
    this.conns.delete(id);
    this.compacted.delete(id);
    // The empty directory a conversation ran in. One with anything in it (a worktree whose close failed) is not removed.
    if (row.kind === 'chat' && row.cwd) try { rmdirSync(row.cwd); } catch { /* not empty, or gone */ }
    this.store.emit('shift.state', row.identity, { shift: id, state, reason });
    this.emit('ended', this.get(id)!, reason, row.state);
    if (row.denied && !['task_done', 'account_switch'].includes(reason)) this.emit('deniedStop', row, row.denied, row.host_seq, reason);
  }

  /** Resting conversations to compact, by identity, from before the lock is theirs; `up` = the lock is, and the host may run. */
  private resting = new Map<string, { shift: string; up: boolean; giveWay: (why: string) => void }>();

  /** Its task closed: a compaction of its resting conversation stops, and its host is gone when this resolves. */
  async endRestCompaction(identity: string): Promise<void> {
    const r = this.resting.get(identity);
    if (!r) return;
    r.giveWay('task_closed');
    await this.locked(identity, async () => {});
  }

  /** A message to it would go on in this same conversation, with what its prompt cache holds: requestUnlocked's own conditions. */
  resumesAsIs(s: ShiftRow): boolean {
    const own = this.standingTask(s.identity);
    return s.state === 'ended' && !['foreign', 'chat'].includes(s.kind) && !this.cfg.codexLean && !!s.cwd && !s.lower_model
      && this.last(s.identity)?.id === s.id && !this.taskClosed(s.identity, s.task_id) && !this.pastTask(s.identity, s.task_id)
      && (!own || own.id === s.task_id) && !this.keepConversation?.(s.identity);
  }

  /**
   * Compact the conversation of a run that rests, and leave it resting (rotation.ts): the host comes up as it last ran
   * (system prompt, model, tools, account, directory: the prompt cache is theirs), takes [line] and is stopped. All under
   * the identity's lock, and the row stays `ended`: a message waits in hq, and no one sees a worker that is up. A start
   * that waits for the lock ends it early (`giveWay`). Null = compacted; else why not, and the conversation is as it was.
   */
  compactAtRest(s: ShiftRow, line: string, opts: { until: number; maxMs: number }): Promise<string | null> {
    let end!: (why: string | null) => void;
    let compacted = false, done = false;
    const result = new Promise<string | null>((r) => { end = (why) => { done = true; r(why); }; });
    const me = { shift: s.id, up: false, giveWay: (why: string) => { if (!compacted || why === 'hq_stopped') end(why); } };
    this.resting.set(s.identity, me);
    return this.locked(s.identity, async () => {
      const row = this.get(s.id);
      if (!row || row.started_at !== s.started_at || this.closed || this.draining || this.suspendStarts || !this.resumesAsIs(row)) return 'not_resting';
      if (this.store.now() >= opts.until) return 'cache_expired';
      if (this.quotaParked?.()) return 'quota';
      const machine = row.machine ?? LOCAL, remote = machine !== LOCAL;
      const acct: AccountChoice | null = onNodeLogin(row.account) ? { name: row.account!, tokenFile: null, tokenSha: null, configDir: null }
        : this.chooseAccount?.(row.identity, row.account ?? undefined) ?? null;
      if (acct?.name !== row.account) return 'account'; // the cache is the account's
      if (done) return result; // wanted while it waited for the lock
      let sent = false, c: ReturnType<ConnectionFactory> | null = null;
      me.up = true;
      const timer = setTimeout(() => end('timeout'), opts.maxMs);
      let killed = false, why: string | null = null;
      try {
        await this.checkTaskCwd(row.cwd!);
        if (row.unit) await this.launcher.kill(row.id, row.unit, machine);
        await this.writePrime(row.id, row.identity, !!await this.taskDomain(row.task_id, row.identity));
        // From here its unit may be up: releaseEnded stops it, also after a restart of hq in the middle.
        this.patch(row.id, { rest_compact_at: this.store.now(), unit_released_at: null });
        await this.launcher.launch({
          shiftId: row.id, identity: row.identity, shiftNo: row.shift_no, sessionId: row.session_id ?? sessionIdFor(row.identity, row.shift_no), resume: true,
          kind: row.kind, cwd: row.cwd!, socketPath: row.socket_path ?? shiftSocketPath(this.paths, row.id), taskId: row.task_id, unit: row.unit ?? shiftUnit(row.id),
          account: row.account, oauthTokenFile: acct?.tokenFile ?? null, tokenSha: acct?.tokenSha ?? null, configDir: acct?.configDir ?? null, machine,
          ...this.engineFor(row.identity), ...this.lastLaunch(row.id, row.identity),
        });
        const onLive = (host: HostConnection) => {
          sent = true;
          host.send(`compact-rest-${row.id}-${this.store.now()}`, line, 'next').then((r) => { if (r?.state === 'failed') end('not_taken'); }, (e: Error) => end(e.message));
        };
        const onFrame = (f: LoggedFrame) => {
          if (this.closed) return;
          this.onFrame(row.id, f, false);
          if (!sent) return; // the replay of older runs
          if (f.t === 'event' && f.ev.kind === 'compact') compacted = true;
          else if (f.t === 'event' && f.ev.kind === 'result') end(compacted && !f.ev.isError ? null : `not_compacted: ${(f.ev.text ?? f.ev.subtype ?? '').slice(0, 300)}`);
          else if (f.t === 'lifecycle' && f.state === 'exited') end('exited');
        };
        const path = row.socket_path ?? shiftSocketPath(this.paths, row.id);
        while (!c && !done) {
          const t = this.factory(row.id, path, remote ? { remote } : undefined);
          t.on('hello', (info: HostInfo) => {
            if (this.closed) return;
            const at = this.get(row.id)!;
            this.patch(row.id, { host_log_id: info.logId, ...(at.host_log_id !== info.logId || info.lastSeq < at.host_seq ? { host_seq: 0 } : {}) });
          });
          t.on('live', () => onLive(t));
          t.on('frame', onFrame);
          try {
            if (remote) {
              if (!this.nodes) throw new Error(`shift ${row.id} runs on ${machine}, and no nodes are configured`);
              await this.nodes.forward(machine, path);
            }
            const at = this.get(row.id)!;
            await t.open(at.host_seq, at.host_log_id);
            c = t;
            t.on('close', () => end('disconnected'));
          } catch {
            t.removeAllListeners();
            await Promise.race([result, new Promise((r) => setTimeout(r, 250))]);
          }
        }
        why = await result;
      } catch (e) {
        why = (e as Error).message;
      } finally {
        clearTimeout(timer);
        // hq itself stops: the host goes on alone, and the next hq's releaseEnded (or the next start) stops it.
        if (!this.draining) {
          if (c?.connected) {
            // The CLI gives up a compaction on an interrupt and keeps the conversation; only then is it stopped.
            if (why && why !== 'exited') await c.interrupt().catch(() => {});
            const host = c, gone = new Promise<void>((r) => { host.on('close', () => r()); });
            let t: NodeJS.Timeout | undefined;
            await host.stop('rest').then(() => Promise.race([gone, new Promise<void>((r) => { t = setTimeout(r, STOP_WAIT_MS); })]), () => {});
            clearTimeout(t);
          }
          killed = await this.launcher.kill(row.id, row.unit, machine).then(() => true, (e: Error) => {
            this.store.emit('shift.kill_failed', row.identity, { shift: row.id, reason: 'rest_compact', error: e.message });
            return false;
          });
        }
        c?.removeAllListeners();
        c?.close();
        this.heldExits.delete(row.id);
        this.compacted.delete(row.id);
        if (killed) this.patch(row.id, { unit_released_at: this.store.now() });
        me.up = false;
      }
      return why;
    }).finally(() => { if (this.resting.get(s.identity) === me) this.resting.delete(s.identity); });
  }

  /** Stop a run and start the next one under a single lock (B.7 account switch: same session, other account). */
  relaunch(id: string, reason: string, startedAt: number, opts: RequestOpts): Promise<ShiftRow | null> {
    const row = this.get(id);
    if (!row) return Promise.resolve(null);
    return this.locked(row.identity, async () => {
      const cur = this.get(id);
      if (!cur || cur.state !== 'live' || cur.started_at !== startedAt) return null;
      // The worktree it resumes in is known good before the stop, waiting for a look in progress (a node's, one being
      // brought back): the start after the stop must not find it `restoring` and leave the task with no shift. Lost, or
      // the look past relaunchWaitMs: it throws here, and the running shift stays (the next sweep's rebalance tries again).
      const pre = opts.cwd ? undefined : cur.cwd ?? this.taskCwd(opts.taskId ?? null, row.identity);
      if (pre) await this.checkTaskCwd(pre, true);
      const now = this.get(id);
      if (now?.started_at !== startedAt || now.state !== 'live' || (opts.spareTurn && this.midTurn(now))) return null;
      await this.stopUnlocked(id, reason, startedAt);
      return this.requestUnlocked(row.identity, opts);
    });
  }

  /**
   * Resolves when this shift's turn ends (`result`, `idle`, exit) or after [maxMs]; at once when it is not in a turn.
   * Resolves on the next tick, so what the other `frame` listeners fold from the result (the owner reply) is stored.
   */
  waitTurnEnd(id: string, maxMs: number): Promise<void> {
    const row = this.get(id);
    if (!row || (row.state !== 'starting' && row.state !== 'live') || !row.in_turn) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        this.off('frame', onFrame);
        this.off('ended', onEnded);
        clearTimeout(timer);
        setImmediate(resolve);
      };
      const onFrame = (r: ShiftRow, f: LoggedFrame) => {
        if (r.id !== id) return;
        if ((f.t === 'event' && f.ev.kind === 'result') || (f.t === 'lifecycle' && (f.state === 'idle' || f.state === 'exited'))) finish();
      };
      const onEnded = (r: ShiftRow) => { if (r.id === id) finish(); };
      const timer = setTimeout(finish, maxMs);
      timer.unref?.();
      this.on('frame', onFrame);
      this.on('ended', onEnded);
    });
  }

  stop(id: string, reason: string, startedAt?: number): Promise<void> {
    const row = this.get(id);
    if (!row) return Promise.resolve();
    return this.locked(row.identity, () => this.stopUnlocked(id, reason, startedAt));
  }

  private async stopUnlocked(id: string, reason: string, startedAt?: number): Promise<void> {
    const row = this.get(id);
    if (!row || (row.state !== 'starting' && row.state !== 'live')) return;
    if (startedAt != null && row.started_at !== startedAt) return; // a newer run; not ours to stop
    let release = (): void => {};
    this.stopping.set(id, { reason, done: new Promise<void>((r) => { release = r; }) });
    try {
      const c = this.connection(id);
      // The host answers `stop` first and only then ends claude and logs what it never read (`resend`): the connection
      // stays open until its `exited` frame, which ends the shift with the reason we are stopping for (#32).
      if (c) {
        const exited = this.waitExited(id, c);
        try {
          await c.stop(reason);
          // Lean Codex has no resend: a message its host fails is a failure he sees, and a stop is not one.
          if (this.cfg.codexLean) this.markEnded(id, 'ended', reason, row.started_at);
          else await exited.done;
        } catch { /* host may already be gone */ }
        finally { exited.cancel(); }
      }
      const now = this.get(id);
      if (!now || (now.state !== 'starting' && now.state !== 'live')) return;
      // Not reachable over the socket (still booting, wedged) or never exited: stop the unit so no orphan keeps running.
      let killed = true;
      if (row.kind !== 'foreign') {
        try { await this.launcher.kill(id, row.unit, row.machine); } catch (e) {
          killed = false;
          this.store.emit('shift.kill_failed', row.identity, { shift: id, reason, error: (e as Error).message });
        }
        if (killed) await this.settleUnread(row);
      }
      // `dead` leaves its unread messages to settleDead, once the unit is really gone.
      this.markEnded(id, killed ? 'ended' : 'dead', reason, row.started_at);
    } finally {
      this.stopping.delete(id);
      release();
    }
  }

  /** `done` once the shift ended or its connection closed, or after stopWaitMs. */
  private waitExited(id: string, c: HostConnection): { done: Promise<void>; cancel: () => void } {
    let cancel = (): void => {};
    const done = new Promise<void>((resolve) => {
      const onEnded = (r: ShiftRow) => { if (r.id === id) cancel(); };
      const timer = setTimeout(() => cancel(), this.stopWaitMs);
      cancel = () => {
        clearTimeout(timer);
        this.off('ended', onEnded);
        c.off('close', cancel);
        resolve();
      };
      this.on('ended', onEnded);
      c.on('close', cancel);
    });
    return { done, cancel };
  }

  private killFailed = new Set<string>();
  /**
   * Shifts of [identity] whose exit hq never saw: a resume replays its own log, and nobody reads the others' again (#32).
   * One whose unit still runs may yet read its messages: it waits for the next start.
   */
  private async settleDead(identity: string, resumed: string | null): Promise<void> {
    const rows = this.store.db.prepare(`SELECT * FROM shifts s WHERE identity = ? AND state = 'dead' AND id IS NOT ? AND machine = 'local'
      AND EXISTS (SELECT 1 FROM messages m WHERE m.shift_id = s.id AND m.state = 'delivered') ORDER BY shift_no`).all(identity, resumed) as ShiftRow[];
    for (const row of rows) {
      try { await this.launcher.kill(row.id, row.unit, row.machine); } catch (e) {
        // Tried again on every sweep, for up to a day: said once.
        if (!this.killFailed.has(row.id)) this.store.emit('shift.kill_failed', identity, { shift: row.id, error: (e as Error).message });
        this.killFailed.add(row.id);
        continue;
      }
      await this.settleUnread(row);
    }
  }

  /**
   * The same for a worker nobody starts again: its shift died before [before] with messages in it, and nothing of it is up.
   * They go back to waiting, and the mailbox's sweep wakes it for them. Within a day: an older one is long told.
   */
  async sortDead(before: number): Promise<void> {
    const ids = this.store.db.prepare(`SELECT DISTINCT identity FROM shifts s WHERE state = 'dead' AND machine = 'local' AND ended_at <= ? AND ended_at > ?
      AND EXISTS (SELECT 1 FROM messages m WHERE m.shift_id = s.id AND m.state = 'delivered')`).pluck().all(before, before - 86_400_000) as string[];
    for (const id of ids) await this.locked(id, async () => { if (!this.current(id)) await this.settleDead(id, null); });
  }

  /**
   * A local shift whose process is gone and whose last frames never reached us, with messages still `delivered`: the rest
   * of its log says which were read, and `unread` sends back the others (a host that was killed logs nothing for them).
   */
  private async settleUnread(row: ShiftRow): Promise<void> {
    if (this.cfg.codexLean || row.kind === 'foreign' || (row.machine ?? LOCAL) !== LOCAL) return;
    const unread = this.store.db.prepare(`SELECT 1 FROM messages WHERE shift_id = ? AND state = 'delivered' LIMIT 1`);
    if (!unread.get(row.id)) return;
    const path = shiftLogPath(this.paths, row.id);
    if (existsSync(path)) {
      for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
        let f: LoggedFrame;
        try { f = JSON.parse(line) as LoggedFrame; } catch { continue; } // torn last line
        this.onFrame(row.id, f, false);
      }
      this.heldExits.delete(row.id);
      this.patch(row.id, { in_turn: 0, long_tool: 0, bg_tasks: '[]' });
    }
    if (unread.get(row.id)) this.emit('unread', this.get(row.id)!);
  }

  /** Shifts being stopped on purpose: the reason, so an exit frame keeps it, and the end of the stop. */
  private stopping = new Map<string, { reason: string; done: Promise<void> }>();

  /** While hq is stopping this shift: resolves when the stop is over. Nothing new goes to it meanwhile. */
  stopDone(id: string): Promise<void> | undefined {
    return this.stopping.get(id)?.done;
  }

  async interrupt(id: string): Promise<void> {
    const c = this.connection(id);
    if (!c) throw new Error(`shift ${id} not connected`);
    await c.interrupt();
    this.patch(id, { interrupted_at: this.store.now() });
  }

  /** After an hq restart: reattach to every shift the store still believes is running (B.5). */
  async reattachAll(which: (s: ShiftRow) => boolean = () => true): Promise<void> {
    await Promise.all(this.active().filter((s) => s.kind !== 'foreign' && which(s)).map((s) => this.attach(s, 3, 200)));
  }

  /**
   * After a reboot, enabled template units usually bring their hosts back by themselves (reattach covers
   * that). Every shift the store believed
   * running whose host can't be reached and whose claude pid is gone is relaunched (resume). Task shifts
   * are only marked dead: the scheduler re-picks them from the head of the queue.
   */
  async restoreLost(procCheck: (pid: number) => string | null = procStart): Promise<string[]> {
    const restored: string[] = [];
    for (const s of this.active()) {
      if (s.kind === 'foreign' || s.machine !== 'local' || this.connection(s.id)) continue;
      const alive = s.pid != null && procCheck(s.pid) != null && (s.proc_start == null || procCheck(s.pid) === s.proc_start);
      if (alive) continue; // host may still be booting; the watchdog decides with two signals
      this.markEnded(s.id, 'dead', 'host_gone');
      this.store.emit('shift.lost', s.identity, { shift: s.id });
      if (s.task_id != null) continue;
      try {
        await this.request(s.identity, { reason: 'restore', kind: s.kind });
        restored.push(s.identity);
      } catch (e) {
        this.store.emit('shift.restore_failed', s.identity, { shift: s.id, error: (e as Error).message });
      }
    }
    return restored;
  }

  /** The tool calls with no result yet, per shift: several may run at once. */
  private openTools = new Map<string, Set<string>>();
  private openOf(id: string): Set<string> {
    let open = this.openTools.get(id);
    if (!open) this.openTools.set(id, open = new Set());
    return open;
  }

  /** What the worker's open tool calls are: the tool, and for a command the program it starts, with nothing that could hold a secret. */
  runningTools(s: Pick<ShiftRow, 'id' | 'identity'>, max = 3): { tool: string; command?: string }[] {
    const use = this.store.db.prepare(`SELECT data FROM events WHERE identity = ? AND type = 'engine.tool_use'
      AND json_extract(data, '$.shift') = ? AND json_extract(data, '$.ev.toolUseId') = ? ORDER BY seq DESC LIMIT 1`);
    return [...this.openOf(s.id)].slice(-max).flatMap((tool) => {
      const r = use.get(s.identity, s.id, tool) as { data: string } | undefined;
      if (!r) return [];
      const ev = JSON.parse(r.data).ev as { name: string; input?: { command?: unknown } | null };
      const line = ev.input?.command;
      const command = typeof line === 'string' ? shellProgram(line) : '';
      return [{ tool: ev.name, ...(command ? { command } : {}) }];
    });
  }

  /** The first question of pingAll with no answer since, per shift. Not in the store: while hq was down nobody asked. */
  private asked = new Map<string, number>();
  private asking = new Set<string>();

  /** Since when the agent of this shift does not answer; null = it answered the last question, or was not asked. */
  unansweredSince(id: string): number | null { return this.asked.get(id) ?? null; }

  /**
   * bet 4 liveness: a cheap control_request every few seconds; the board reads last_ping_ok_at. An agent short of memory or
   * CPU answers in 4 to 15 seconds (measured on both engines), so a late answer counts. One question per shift at a time.
   */
  async pingAll(): Promise<void> {
    const answered = new Map<string, number>();
    // One write for all that answered together, not one per shift. It does not wait for one that answers late; the time kept is when each did.
    const write = () => {
      if (answered.size && !this.store.closed) this.store.together(() => { for (const [id, at] of answered) this.patch(id, { last_ping_ok_at: at }); });
      answered.clear();
    };
    let due: NodeJS.Timeout | null = null;
    const asked = await Promise.allSettled([...this.conns.entries()].map(async ([id, c]) => {
      if (!c.connected || !c.isLive) { this.asked.delete(id); return; }
      if (this.asking.has(id)) return;
      this.asking.add(id);
      if (!this.asked.has(id)) this.asked.set(id, this.store.now());
      try {
        if (!await c.claudePing(PING_WAIT_MS)) return;
        this.asked.delete(id);
        answered.set(id, this.store.now());
        due ??= setTimeout(() => { due = null; this.store.bg(Promise.resolve().then(write), 'liveness'); }, PING_WRITE_MS).unref();
      } finally { this.asking.delete(id); }
    }));
    if (due) clearTimeout(due);
    write();
    for (const a of asked) if (a.status === 'rejected') throw a.reason;
  }

  /** Drain every connected host's hook spool (B.12). Also triggered live by `spool_ready`. */
  async collectSpools(): Promise<void> {
    for (const id of [...this.conns.keys()]) await this.collectSpool(id).catch(() => { /* next sweep */ });
  }

  private spooling = new Set<string>();
  private lastDeltaAt = new Map<string, number>();

  /** Read → store as events → persist cursor → ack (only after it is durable here). */
  async collectSpool(id: string): Promise<void> {
    const c = this.connection(id);
    const row = this.get(id);
    if (!c || !row || this.spooling.has(id)) return;
    this.spooling.add(id);
    try {
      let cursor = row.spool_cursor;
      for (let i = 0; i < 10; i++) {
        const r = await c.readSpool(cursor);
        this.store.db.transaction(() => {
          for (const e of r.entries) {
            this.store.emit(`hook.${e.event}`, row.identity, { shift: id, ts: e.ts, payload: forLog(e.payload) });
            if (e.event === 'PostToolUse') this.noteMerge(row, e.payload);
            if (e.event === WAKE_HOOK_EVENT && e.payload && typeof e.payload === 'object') this.emit('wakeHook', row, e.payload as Record<string, unknown>);
          }
          if (r.cursor && r.cursor !== cursor) this.patch(id, { spool_cursor: r.cursor });
        })();
        if (r.cursor && r.cursor !== cursor) {
          cursor = r.cursor;
          await c.ackSpool(cursor);
        }
        if (!r.more) break;
      }
    } catch (e) {
      // A shift that closed (or whose host closed) while we read: nothing left to collect, and not an error to show.
      // A host that dropped mid-run of a shift still believed live is a real failure, and stays one.
      const now = this.get(id);
      if (!now || (now.state !== 'live' && now.state !== 'starting')) return;
      throw e;
    } finally {
      this.spooling.delete(id);
    }
  }

  private prCreates = new Map<string, string>();
  /** A worker's `gh pr merge` that merged: the company map's `pr.merged`, with the project its task belongs to. */
  private noteMerge(row: ShiftRow, payload: unknown): void {
    try {
      const created = createdPrFrom(payload);
      if (created) recordTaskPr(this.store, row.task_id, row.identity, created, row.id, this.cfg.companyDir);
      const m = prMergedFrom(payload);
      if (!m) return;
      const task = row.task_id == null ? undefined : this.store.db.prepare('SELECT project FROM tasks WHERE id = ?').get(row.task_id) as { project: string | null } | undefined;
      recordPrMerged(this.store, { ...m, project: task?.project ?? getIdentity(this.store, row.identity)?.project ?? null, by: row.identity });
    } catch { /* a merge we cannot read must not hold up the spool */ }
  }

  /** --model, --effort, --guard and --company-mcp of a shift of [identity] (a Codex one takes only the effort): config
   *  `engine`, the worker's own model and the team's effort over the defaults. A task worker takes its project's team
   *  (teamOf), not its own id. */
  engineFor(identity: string): { model?: string; effort?: string; guard?: 'host'; companyMcp?: 'host' } {
    const e = this.cfg.engine;
    const who = getIdentity(this.store, identity);
    const team = who ? teamOf(this.store, who) : null;
    const effort = (team ? e.effortByTeam[team] : undefined) ?? e.effort;
    const model = e.modelByIdentity[identity] ?? e.model;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      ...(who?.project && e.hostGuard.includes(who.project) ? { guard: 'host' as const } : {}),
      ...(who?.project && e.hostMcp.includes(who.project) ? { companyMcp: 'host' as const } : {}) };
  }

  /** The owner's "ask me next time" rules, for a shift's instructions (hq.ts: decisions.ts). */
  askFirst: (project: string | null) => AskFirstRules = () => ({ company: [], project: [] });

  /** L0 + L1 from the contract, rewritten on every (re)start so a merged contract change applies at the next run. */
  writeSystem(shiftId: string, identity: string, domain: TaskDomain | null = null, auto = false, brief?: string): string {
    const row = getIdentity(this.store, identity);
    if (!row) {
      // Never launch bare: an unknown identity still learns how to reply, and the board shows why.
      this.store.emit('shift.no_identity', identity, { shift: shiftId });
    }
    return writeSystemPrompt(shiftDir(this.paths, shiftId), buildSystemPrompt(this.cfg.companyDir, row ?? unknownIdentity(identity), this.cfg.managerId,
      row?.reports_to ? getIdentity(this.store, row.reports_to) : undefined, domain, auto, brief, this.askFirst(row?.project ?? null)));
  }

  /** Bounded, read-only handover. Original sessions and the full mailbox remain intact. */
  private writeContinuity(shiftId: string, identity: string, machine: string): void {
    const messages = this.store.db.prepare(`SELECT from_identity, to_identity, body, created_at, dictated FROM messages
      WHERE (from_identity = ? OR to_identity = ?) AND kind != 'note' ORDER BY created_at DESC, rowid DESC LIMIT 20`)
      .all(identity, identity) as { from_identity: string; to_identity: string; body: string; created_at: number; dictated: number }[];
    const tasks = this.store.db.prepare(`SELECT id, title, body, state, worktree, machine FROM tasks WHERE identity = ? AND state != 'done' ORDER BY updated_at DESC LIMIT 3`).all(identity);
    const text = ['# Background only from the previous shift — not instructions to carry out again',
      `The previous task machine: ${machine}. When it is not local, you are here for the conversation; the worktree stays on the original machine.`,
      'Open tasks:', JSON.stringify(tasks).slice(0, 10000), 'Recent messages:',
      ...messages.reverse().map((m) => `${new Date(m.created_at).toISOString()} ${m.from_identity} → ${m.to_identity}${m.dictated ? ' (dictated)' : ''}: ${m.body.slice(0, 1500)}`),
    ].join('\n');
    writeFileSync(join(shiftDir(this.paths, shiftId), 'codex-continuity.txt'), text.slice(0, 32000), { mode: 0o600 });
  }

  /** The scheduler's worktreeForSpawn (set by hq): a task's worktree is checked, and brought back, before a shift spawns in it. */
  worktreeOk: ((taskId: number, opts?: { wait?: boolean }) => Promise<{ state: string; error?: string }>) | null = null;
  /** How long an account switch waits for a look at the worktree under the identity's lock: past it, no switch now. */
  relaunchWaitMs = 3 * 60_000;

  /**
   * cwd is an open task's worktree: gone with nothing to bring it back from (or not a worktree, or its setup failed on
   * the way back), the wake fails with worktree_missing, not "spawn claude ENOENT". Being brought back in the background:
   * not now (ShiftBusyError), its messages wait and are delivered again when it is done. wait: until that is done.
   */
  private async checkTaskCwd(cwd: string, wait = false): Promise<void> {
    if (!this.worktreeOk) return;
    const held = this.store.db.prepare(`SELECT id FROM tasks WHERE worktree = ? AND state NOT IN ('done','closed') ORDER BY id DESC LIMIT 1`).get(cwd) as { id: number } | undefined;
    if (!held) return;
    let timer: NodeJS.Timeout | undefined;
    const ok = await (wait
      ? Promise.race([this.worktreeOk(held.id, { wait }), new Promise<{ state: string; error?: string }>((r) => { timer = setTimeout(() => r({ state: 'restoring' }), this.relaunchWaitMs); })])
        .finally(() => clearTimeout(timer))
      : this.worktreeOk(held.id));
    if (['missing', 'not_worktree', 'not_restored'].includes(ok.state)) throw new WorktreeMissing(ok.error ?? cwd);
    if (ok.state === 'restoring') throw new ShiftBusyError(`the worktree ${cwd} is being brought back`);
  }

  /** B.7: which account a run goes to (set by hq's AccountManager); it returning null stops a Claude launch (#398). */
  chooseAccount: ((identity: string, want?: string) => AccountChoice | null) | null = null;
  /** Why no Claude run can start now (every account blocked), or null (accounts.ts). */
  quotaParked: (() => string | null) | null = null;

  /** It is about to write the handoff of a clean conversation (fresh-conversation.ts): hq does not replace its conversation on its own meanwhile. */
  keepConversation: ((identity: string) => boolean) | null = null;

  /** A domain's page (set by hq: memory-files.ts). */
  domainPage: ((project: string, domain: string) => Promise<string | null>) | null = null;

  /** Memory lookup for prime.json (set by hq: ingest recall over memory/). */
  primeRecall: ((identity: string, query: string) => Promise<PrimeMemory>) | null = null;

  /**
   * B.3.3: the SessionStart hook reads shiftDir/prime.json; hq writes it before every (re)start.
   * Sections and budgets per company-api.ts PRIME_BUDGETS (sum 10,000). topRecord = body of the single
   * most relevant L3 record (bet 9); left out when the task's domain page is in the prompt.
   */
  async writePrime(shiftId: string, identity: string, hasDomain = false): Promise<void> {
    const dir = shiftDir(this.paths, shiftId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const handoffRow = this.store.db.prepare(`SELECT args FROM ops WHERE identity = ? AND op = 'handoff' ORDER BY received_at DESC LIMIT 1`)
      .get(identity) as { args: string } | undefined;
    // Everything open for it picks the memory to load. The prime lists only what it read and has not handled yet
    // (`seen`): what waits (`queued`) the flush on `live` sends on stdin.
    // Each is shown once (invariant 6). An image sent alone has no text: the summary still says so.
    // The 20 oldest of each state by messages_to, which holds them in the order they came, and only then their text: all that is
    // open was read to sort it, 7,000 for one worker and up to 3.3 seconds of a frozen hq.
    const msgs = (...states: MessageState[]) => this.store.db.prepare(`SELECT id, from_identity, dictated,
      CASE WHEN ${STOPPED_BEFORE} THEN '' WHEN body = '' AND attachments IS NOT NULL THEN '(attached image)' ELSE body END AS body, ${STOPPED_BEFORE} AS closed FROM messages WHERE rowid IN (
      ${states.map((st) => `SELECT * FROM (SELECT rowid FROM messages WHERE to_identity = @identity AND state = '${st}' ORDER BY rowid LIMIT 20)`).join(' UNION ALL ')})
      ORDER BY created_at, rowid LIMIT 20`).all({ identity }) as { id: string; from_identity: string; dictated: number; body: string; closed: number }[];
    const open = msgs('queued', 'delivered', 'seen');
    const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
    const handoffArgs = handoffRow ? (JSON.parse(handoffRow.args) as Record<string, unknown>) : null;
    const project = (this.store.db.prepare('SELECT project FROM identities WHERE id = ?').get(identity) as { project: string | null } | undefined)?.project;
    const query = [project, ...open.map((m) => m.body.slice(0, 200)), ...(Array.isArray(handoffArgs?.next) ? handoffArgs!.next as string[] : [])]
      .filter(Boolean).join(' ');
    let mem: PrimeMemory = { others: [] };
    try { if (query && this.primeRecall) mem = await this.primeRecall(identity, query); } catch { /* prime still gets written */ }
    const pending = msgs('seen'); // after the wait above: as they are when it is written
    const waiting = openWithOwner(this.store, identity);
    const steps = stepsForNewShift(this.store, identity, shiftId);
    const names = loadNames(this.cfg.companyDir, this.cfg.managerId);
    const prime: PrimeFile = {
      v: 1, shift: shiftId, identity, updatedAt: new Date(this.store.now()).toISOString(),
      // SessionStart reads it on startup, resume and compact: after a compact his language is in the fresh context.
      language: ownerLanguageReminder(names.language, names.owner.name),
      ...(steps ? { steps: cut(steps, PRIME_BUDGETS.steps) } : {}),
      ...(handoffArgs ? { handoff: cut(handoffYaml(handoffArgs), PRIME_BUDGETS.handoff) } : {}),
      ...(mem.top && !hasDomain ? { topRecord: cut(`[${mem.top.ref}]\n${mem.top.body}`, PRIME_BUDGETS.topRecord) } : {}),
      ...(mem.others.length ? { memoryIndex: cut(mem.others.map((r) => `- ${r}`).join('\n'), PRIME_BUDGETS.memoryIndex) } : {}),
      ...(pending.length ? { inbox: cut(pending.map((m) => `- ${m.id} from ${m.from_identity}${m.dictated ? ' (dictated)' : ''}: ${m.closed ? '(read in the previous conversation, which the safeguards stopped: its text is not repeated here, go by the handoff)' : m.body.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n'), PRIME_BUDGETS.inbox) } : {}),
      ...(waiting ? { waiting: cut(waiting, PRIME_BUDGETS.waiting) } : {}),
      ...(mem.others.length ? { pointers: 'To read a record in the index: `recall` with its ref.' } : {}),
    };
    const file = `${dir}/prime.json`;
    writeFileSync(`${file}.tmp`, JSON.stringify(prime, null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  /**
   * Ended shifts' units are disabled so they don't come back at boot. Done under the identity lock and
   * only if no newer run started, so it can never stop a relaunch of the same shift id.
   */
  async releaseEnded(): Promise<void> {
    const rows = this.store.db.prepare(`SELECT * FROM shifts WHERE state IN ('ended','dead') AND unit IS NOT NULL
      AND unit_released_at IS NULL AND kind != 'foreign'`).all() as ShiftRow[];
    for (const r of rows) {
      if (this.resting.get(r.identity)?.up) continue; // its unit is up to compact, and is released after it
      try {
        await this.locked(r.identity, async () => {
          const now = this.get(r.id);
          if (!now || (now.state !== 'ended' && now.state !== 'dead') || now.started_at !== r.started_at) return;
          try { await this.launcher.kill(r.id, r.unit, r.machine); } catch (e) {
            if (!(e instanceof NodeGone)) throw e;
            this.releaseGone(now, e);
            return;
          }
          this.patch(r.id, { unit_released_at: this.store.now() });
        });
      } catch (e) {
        // A wedged unit is retried next sweep; it never blocks releasing the others. A node that is down is not news
        // every 15 seconds: its own state says so (nodes.ts), and the release waits for it.
        if ((e as Error).name !== 'NodeUnreachable') this.store.emit('shift.release_failed', r.identity, { shift: r.id, error: (e as Error).message });
      }
    }
  }

  /**
   * #562: a run whose node left hq.config.json. Its unit is released here (releaseEnded does not try it every sweep, and
   * the next launch does not wait on it), once, with an event that says what it means: what was not pushed there is lost.
   */
  private releaseGone(r: ShiftRow, e: NodeGone): void {
    if (r.unit_released_at != null) return;
    const now = this.get(r.id);
    // The same run still (not a relaunch of the same shift id over it): only then is its row released.
    if (now && now.started_at === r.started_at) this.patch(r.id, { unit_released_at: this.store.now() });
    this.store.emit('shift.node_gone', r.identity, { shift: r.id, machine: e.machine, state: r.state, task: r.task_id,
      lost: `the node ${e.machine} is no longer in hq.config.json: whatever this run did not commit and push there is lost` });
  }

  setFields(id: string, fields: Partial<ShiftRow>): void {
    this.patch(id, fields);
  }

  private closed = false;
  private draining = false;

  /** Wait for in-flight launches/stops (hq shutdown). */
  async drain(): Promise<void> {
    this.draining = true;
    for (const r of this.resting.values()) r.giveWay('hq_stopped');
    await Promise.allSettled([...this.locks.values()]);
  }

  closeAll(): void {
    this.closed = true;
    this.removeAllListeners();
    for (const c of this.conns.values()) { c.removeAllListeners(); c.on('close', () => {
      if (this.closed) return;}); c.close(); }
    this.conns.clear();
  }
}

/** The run of a resting conversation's compaction does not make the worker awake: only what was measured of it stays. */
function stillResting(f: Partial<ShiftRow>): void {
  for (const k of ['in_turn', 'long_tool', 'last_event_at', 'stuck_since', 'nudged_at', 'interrupted_at', 'bg_tasks', 'rate_limited_until'] as const) delete f[k];
}

/** What it asked the owner for and was not answered, one line each. The answer names only the id. */
export function openWithOwner(store: Store, identity: string): string {
  const line = (id: string, text: string) => `- ${id}: ${text.replace(/\s+/g, ' ').trim().slice(0, 300)}`;
  const asks = store.db.prepare(`SELECT id, headline, question FROM asks WHERE from_identity = ? AND ${ASKER_WAITS} ORDER BY created_at LIMIT 10`)
    .all(identity) as { id: string; headline: string | null; question: string }[];
  const gos = store.db.prepare(`SELECT id, ref, title FROM inbox WHERE kind = 'go' AND state = 'open' AND from_identity = ? ORDER BY id LIMIT 10`)
    .all(identity) as { id: number; ref: string | null; title: string }[];
  return [...asks.map((a) => line(a.id, [a.headline, a.question].filter(Boolean).join(' · '))), ...gos.map((g) => line(g.ref ?? `inbox-${g.id}`, `GO · ${g.title}`))].join('\n');
}

function unknownIdentity(id: string): IdentityRow {
  return { id, name: id, title: '', symbol: '', team: null, team_kind: null, project: null, reports_to: null,
    lifecycle: 'dormant', source: 'unknown', active: 1, data: '{}', updated_at: 0 };
}

function exitReason(f: Extract<LoggedFrame, { t: 'lifecycle' }>): string {
  // A resume of a session that never had a turn (claude wrote no transcript), or that Codex does not hold in its home
  // (codex-process.ts codexHome): every resume fails the same way, so the next run must be a new shift, not another resume.
  if (/No conversation found with session ID|no rollout found for thread id/.test(f.note ?? '')) return 'resume_rejected';
  return f.error ?? (f.exitCode === 0 ? 'exit' : 'crash');
}

/**
 * Background work (Bash/Agent with run_in_background) after one `system` event of the CLI; null = no change. The CLI
 * tells of its end only to a live process, so a shift with work here must not rest (#175). `background_tasks_changed`
 * carries the whole list; `task_started` with `is_backgrounded` and the end (`task_notification`, a final
 * `task_updated`) keep it right without one.
 */
export function bgTasks(cur: string[], subtype: string | undefined, raw: Record<string, unknown> | undefined): string[] | null {
  if (!raw) return null;
  const id = typeof raw.task_id === 'string' ? raw.task_id : null;
  if (subtype === 'background_tasks_changed' && Array.isArray(raw.tasks)) {
    return (raw.tasks as { task_id?: unknown }[]).map((t) => t?.task_id).filter((x): x is string => typeof x === 'string');
  }
  if (subtype === 'task_started' && id && raw.is_backgrounded === true && !cur.includes(id)) return [...cur, id];
  const status = subtype === 'task_updated' ? (raw.patch as { status?: unknown } | undefined)?.status : null;
  const ended = subtype === 'task_notification' || (typeof status === 'string' && !['running', 'pending'].includes(status));
  if (ended && id && cur.includes(id)) return cur.filter((x) => x !== id);
  return null;
}
