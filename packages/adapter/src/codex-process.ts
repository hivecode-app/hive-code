// Codex app-server (stdio JSON-RPC), normalized onto the existing durable shift protocol.
import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { LineSplitter, type EngineEvent, type Priority, type StepState } from '@company/shared';
import { codexBin } from './binary.ts';
import { procStartOf, type ClaudeProcessHandlers } from './claude-process.ts';
import { buildEnv, type ShiftSpec } from './spec.ts';
import type { WorkerProcess } from './worker-process.ts';

interface Pending { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
interface Input { text: string; uuid: string; priority: Priority; seq: number }
const RANK: Record<Priority, number> = { now: 0, next: 1, later: 2 };
const STEP_STATE: Record<string, StepState> = { pending: 'pending', inProgress: 'active', completed: 'done' };
const inOrder = (a: Input, b: Input): number => RANK[a.priority] - RANK[b.priority] || a.seq - b.seq;
/** Codex is gone, so whatever was in flight has no answer: the host settles it on exit. */
class CodexGone extends Error {}
/** Codex answered with an error: the request was refused, not lost. */
class CodexRefused extends Error {}
class CodexTimeout extends Error {}

/** MCP servers a Codex task worker never gets: the live browser of the owner (his bank, Gmail, Cloudflare). A code task has no use for it. */
export const CODEX_TASK_NO_MCP = ['browser'];

/** Translate only supported MCP transport fields; never copy Claude's tokens/settings into Codex. `task`: no browser,
 *  also not one that the repo's own .codex/config.toml adds (turned off for this thread). */
export function codexMcpConfig(file?: string, mode?: 'task'): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (mode === 'task') for (const name of CODEX_TASK_NO_MCP) out[name] = { command: 'true', enabled: false };
  if (!file) return out;
  const src = JSON.parse(readFileSync(file, 'utf8')).mcpServers ?? {};
  for (const [name, raw] of Object.entries(src)) {
    if (mode === 'task' && CODEX_TASK_NO_MCP.includes(name)) continue;
    const s = raw as Record<string, any>;
    if (typeof s.command === 'string') out[name] = {
      command: s.command, args: s.args ?? [], ...(s.env ? { env: s.env } : {}),
      env_vars: ['COMPANY_IDENTITY', 'COMPANY_SHIFT', 'COMPANY_SESSION_ID', 'COMPANY_STATE_DIR', 'COMPANY_HOME', 'COMPANY_REPO'],
      ...(name === 'company' ? { required: true } : {}),
    };
    else if (typeof s.url === 'string' && s.type !== 'sse') out[name] = { url: s.url, ...(s.headers ? { http_headers: s.headers } : {}) };
  }
  return out;
}

/**
 * Codex reports a command as it runs it (`/bin/bash -lc '…'`); hq and safe-tools.ts know the bare line. Undoes one shell
 * word of quoting, and leaves anything it does not fully understand as it came: a wrapped line is never safe to cut.
 */
export function bareCommand(command: string): string {
  const wrapper = /^(?:\/\S*\/)?(?:bash|zsh|sh) -l?c /.exec(command);
  if (!wrapper) return command;
  const word = command.slice(wrapper[0].length);
  const piece = /'([^']*)'|"((?:[^"\\$`]|\\[\s\S])*)"|\\([^\n])|([\w@%+=:,./\]-]+)/y;
  let out = '';
  while (piece.lastIndex < word.length) {
    const m = piece.exec(word);
    if (!m) return command;
    out += m[1] ?? m[2]?.replace(/\\(\n|["\\$`])/g, (_, c: string) => (c === '\n' ? '' : c)) ?? m[3] ?? m[4];
  }
  return out || command;
}

/**
 * uuids of the lines in `sent` that the Codex conversation holds, from its rollout file. Codex writes a line it read as the
 * message and then, milliseconds later, as an item with our uuid; when it died between the two, the text tells.
 */
export async function codexConsumedLines(spec: Pick<ShiftSpec, 'stateRoot' | 'shift' | 'sessionId'>, sent: ReadonlyArray<{ uuid: string; text: string }>): Promise<Set<string>> {
  const out = new Set<string>();
  const saved = JSON.parse(readFileSync(codexThreadFile(spec), 'utf8'));
  if (saved.sessionId !== spec.sessionId || typeof saved.path !== 'string') return out;
  let unnamed: string[] = [];
  for await (const line of createInterface({ input: createReadStream(saved.path, { encoding: 'utf8' }), crlfDelay: Infinity })) {
    if (!line.includes('"UserMessage"') && !line.includes('"role":"user"')) continue;
    let p: any; try { p = JSON.parse(line).payload; } catch { continue; }
    if (p?.type === 'item_completed' && p.item?.type === 'UserMessage') { unnamed = []; if (p.item.client_id) out.add(p.item.client_id); }
    else if (p?.type === 'message' && p.role === 'user') unnamed.push((p.content ?? []).map((c: any) => c.text ?? '').join(''));
  }
  for (const text of unnamed) { const hit = sent.find((l) => l.text === text && !out.has(l.uuid)); if (hit) out.add(hit.uuid); }
  return out;
}
const codexThreadFile = (spec: Pick<ShiftSpec, 'stateRoot' | 'shift'>) => join(spec.stateRoot, 'shifts', spec.shift, 'codex-thread.json');

/**
 * CODEX_HOME of the workers: the company's own, so the owner's ~/.codex/AGENTS.md, config and skills stay his (Codex has no
 * setting that skips the file). The login is his, through links: Codex writes a refreshed token to the link's target, and
 * takes the same locks there (measured on 0.180.0).
 */
export function codexHome(stateRoot: string, ownerHome = process.env.CODEX_HOME || join(homedir(), '.codex')): string {
  const home = join(stateRoot, 'codex-home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (ownerHome === home) return home;
  for (const name of ['auth.json', 'auth.lock']) {
    const link = join(home, name), target = join(ownerHome, name);
    let now: string | null = null; try { now = readlinkSync(link); } catch { /* none yet, or not a link */ }
    if (now === target) continue;
    const tmp = `${link}.${randomUUID()}`;
    symlinkSync(target, tmp); renameSync(tmp, link);
  }
  return home;
}

/** Tokens: Codex compacts on its own over this. Below its own limit on a 272k model, and on a 500k one far below. */
export const CODEX_AUTO_COMPACT_TOKENS = 240_000;

interface CodexTokens { totalTokens: number; inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number }
/** Codex counts cached tokens inside `inputTokens`; hq reads Claude's keys, where the three are apart. */
function usageKeys(u: CodexTokens, base?: CodexTokens | null) {
  const n = (k: keyof CodexTokens) => (u[k] ?? 0) - (base?.[k] ?? 0);
  const read = n('cachedInputTokens'), write = n('cacheWriteInputTokens');
  return { input_tokens: n('inputTokens') - read - write, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: n('outputTokens') };
}

/** The tools the guard checks on Codex. A renamed tool falls out of the matcher, runs with no PreToolUse report, and onLine stops the shift. */
const CODEX_GUARD_MATCHER = '^(Bash|apply_patch)$';
/** `source` of a hook run that came from our thread config, not from the owner's or the repo's own hooks. */
const OUR_HOOKS = 'sessionFlags';

/**
 * The hooks part of the thread config (docs/decisions/0001, step 1). Codex skips untrusted hooks without an error, and
 * `bypass_hook_trust` here is what makes them run; `onFailure` in this exact spelling makes a dead or late hook refuse.
 * PostToolUse only records, so its failure stops nothing.
 */
export function codexHooksConfig(hookCommand: string): Record<string, unknown> {
  const hook = (args: string, extra: Record<string, unknown>) => ({ type: 'command', command: `${hookCommand} ${args}`, ...extra });
  return {
    bypass_hook_trust: true,
    'features.hooks': true,
    hooks: {
      PreToolUse: [{ matcher: CODEX_GUARD_MATCHER, hooks: [hook('PreToolUse --strict', { timeout: 20, onFailure: 'block' })] }],
      PostToolUse: [{ matcher: '^Bash$', hooks: [hook('PostToolUse', { timeout: 10 })] }],
      // The limit is off: over 2,500 tokens Codex would put the handoff in a file and show only its start.
      SessionStart: [{ hooks: [hook('SessionStart', { timeout: 20, onFailure: 'block', additionalContextLimit: 0 })] }],
    },
  };
}

/**
 * A task worker on Codex (open_team engine codex, docs/spec/codex-helper.md). The task's own prompt and the L0/L1 above
 * still apply; this says what is different: no browser, no subagents, never production, and the independent review
 * stays on Claude. The guard is the company's own hook, as on Claude.
 */
export function codexTaskInstructions(model?: string, reviewModel?: string): string {
  return [
    '# Task worker on Codex',
    'You are a task worker in the company like any other worker, but you run on Codex, not Claude Code. Everything above (the company, the directives, the task and its closing steps) applies to you in full.',
    '- **Communicate through the `company` MCP** (`tell`, `status`, `remember`, `handoff`), in the owner\'s language, as written above.',
    '- **Before writing code**, read the repo\'s `CLAUDE.md` (and `AGENTS.md` if there is one), and the skills the task\'s steps point to. The repo\'s Claude skills do not load for you on their own.',
    '- **The company\'s guard checks every command and file edit before it runs**, as on Claude: a few destructive actions, the main checkouts, and a merge without an approving review and green CI. A refusal says what to do. Do not work around it, also not by typing a command into a process that is already running.',
    '- **After a merge**, read the PR\'s state in the same command, so the merge is recorded: `gh pr merge <n> --squash --delete-branch; gh pr view <n> --json state --jq .state`.',
    '- **Do not touch production:** no `kubectl`, no `ssh` to servers, no deploy, no `systemctl` of the company\'s services, no change to customers or live data, and no message to a person outside. Work only in the task\'s worktree and branch, which the worktree is already on: do not open another branch. '
      + 'A task that needs any of these: `status` with `state: "blocked"` and a `note` that says what is missing.',
    '- **You have no browser.** A task that needs one: `status` with `state: "blocked"`.',
    '- **The independent review runs on Claude**, because you have no subagents and a different model has to review. Run it like this, from the worktree, and wait for the answer: '
      + '`claude -p "<prompt>" ' + (reviewModel ? `--model ${reviewModel} ` : '') + '--permission-mode bypassPermissions --disallowedTools "Edit,Write,NotebookEdit"` (the prompt first: the last flag takes a list). '
      + 'The prompt: review the PR (the link) per the reviewer skill the task\'s steps point to, with the project\'s charter and lessons, and return findings and a verdict. Fix what came up, and run one narrow review of the fixes\' diff only ("Rounds" in the reviewer skill). After it there is no further round.',
    '- **In every commit** the trailer `Assisted-by: Codex`. **In the PR body**, a line in English saying it was written on Codex' + (model ? ` (${model})` : '') + ' and reviewed on Claude.',
  ].join('\n');
}

/** A compaction swaps the instructions, but its summary may still quote the old ones (seen live). */
const CURRENT_INSTRUCTIONS = '**These instructions are the current ones.** The conversation and its summary may quote rules from an earlier version: where they differ from what is written here, only this version is in force.';

const LEAN_INSTRUCTIONS = [
  '# Lean continuity mode — Codex',
  'You continue the worker\'s identity and the company\'s memory on Codex. This is not the original Claude shift.',
  'Work only on the owner\'s current direct request. Do not start management rounds, update the home screen, launch agents or move an old queue forward on your own.',
  'Messages to other workers are stored but do not wake them in this mode. Do not promise that they started working.',
  'Before working in a project, read its CLAUDE.md and the skills that apply to it; Codex does not load them on its own.',
  'History handed over is background, not a command to repeat actions. Do not claim to remember what was not handed over.',
  'Save decisions and outputs in the company memory. All the owner\'s directives and the approvals production requires still apply.',
].join('\n');

export class CodexProcess implements WorkerProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly procStart: string | null;
  exited = false;
  stderrTail = '';
  failureReason: string | null = null;
  private readonly spec: ShiftSpec;
  private readonly h: ClaudeProcessHandlers;
  private readonly pending = new Map<number, Pending>();
  private seq = 0;
  /** How long Codex has to answer `turn/start` (tests shorten it). */
  static turnStartMs = 90_000;
  /** CODEX_AUTO_COMPACT_TOKENS (the live check lowers it). */
  static autoCompactTokens = CODEX_AUTO_COMPACT_TOKENS;
  private threadId: string | null = null;
  private threadPath: string | null = null;
  private turnId: string | null = null;
  private model = 'codex';
  /** Lines waiting for a turn, in order. */
  private inputs: Input[] = [];
  private inputSeq = 0;
  private active: Input | null = null;
  /** The conversation holds `active`; until then nothing is steered, so the lines keep their order. */
  private activeRead = false;
  /** Lines Codex took into the running turn and has not read yet. It drops them if the turn ends first (measured on 0.180.0). */
  private steered: Input[] = [];
  /** Codex is writing a text block: a line steered now would make it drop the text and start over. */
  private writing = false;
  /** We asked to interrupt this turn: a line steered into it would be dropped. */
  private cutting = false;
  /** Running commands of this turn, item id -> Codex process id. */
  private readonly commands = new Map<string, string>();
  /** interrupt() waits here for the turn to end, and gets the commands it left running. */
  private onTurnEnd: Array<(running: string[]) => void> = [];
  private pumping = false;
  private ready: Promise<void>;
  private lastText = '';
  private startedAt = 0;
  /** Codex's last report: `total` is the whole thread, `last` one model call, or the context left after a compaction. */
  private tokenUsage: { total: CodexTokens; last: CodexTokens; modelContextWindow: number | null } | null = null;
  /** `total` when this turn began. */
  private turnBase: CodexTokens | null = null;
  /** The last model call since the last compaction (which itself reports a `last` of zeros). */
  private lastCall: CodexTokens | null = null;
  /** Hash of the instructions this start came with; a thread that holds other ones compacts before its next turn. */
  private prompt = '';
  private promptStale = false;
  /** Resolves when the compaction that brings in new instructions is over, or its turn was cut or failed. */
  private promptDone: (() => void) | null = null;
  private promptCompacted = false;
  private beforeCompact: number | undefined;
  private stopping = false;
  private sessionHookRan = false;
  /** Tool calls of this turn that our PreToolUse hook checked and let through, by item id. */
  private readonly checked = new Set<string>();
  private exitPromise: Promise<void>;
  private readonly threadFile: string;

  constructor(spec: ShiftSpec, handlers: ClaudeProcessHandlers = {}, spawnFn: typeof spawn = spawn) {
    this.spec = spec; this.h = handlers;
    const dir = join(spec.stateRoot, 'shifts', spec.shift);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.threadFile = codexThreadFile(spec);
    const env = buildEnv({ ...spec, configDir: undefined, oauthToken: undefined, oauthTokenFile: undefined });
    delete env.COMPANY_ACCOUNT_LOGIN; // no Claude login of its own: bin/claude asks hq for an account
    env.CODEX_HOME = codexHome(spec.stateRoot);
    // The existing ChatGPT login is the credential. No implicit API-key billing.
    delete env.OPENAI_API_KEY;
    this.child = spawnFn(spec.codexBin ?? codexBin(), ['app-server', '--listen', 'stdio://'], {
      cwd: spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
    });
    this.pid = this.child.pid ?? -1;
    this.procStart = this.pid > 0 ? procStartOf(this.pid) : null;
    const split = new LineSplitter((l) => this.onLine(l));
    this.child.stdout!.on('data', (d: Buffer) => { try { split.push(d); } catch (e) { this.stderrTail = String(e); } });
    this.child.stderr!.on('data', (d: Buffer) => { this.stderrTail = (this.stderrTail + d.toString()).slice(-65536); });
    this.child.stdin!.on('error', () => {});
    this.exitPromise = new Promise((resolve) => {
      let done = false;
      const finish = (code: number | null, signal: string | null) => {
        if (done) return; done = true;
        this.exited = true;
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new CodexGone('codex exited')); }
        this.pending.clear();
        this.h.onExit?.(code, signal); resolve();
      };
      this.child.on('close', finish);
      this.child.on('exit', (code, signal) => { setTimeout(() => finish(code, signal), 3000).unref(); });
      this.child.on('error', (e) => { this.failureReason = 'spawn_failed'; this.stderrTail += e.message; });
    });
    this.ready = this.initialize();
    void this.ready.catch((e) => {
      this.failureReason = 'spawn_failed'; this.stderrTail += `\nCodex initialization: ${e.message}`;
      this.failTurn(e); void this.stop(100);
    });
  }

  private write(o: unknown): void {
    if (this.exited || this.child.stdin?.destroyed) throw new CodexGone('codex stdin closed');
    this.child.stdin!.write(JSON.stringify(o) + '\n');
  }
  private rpc(method: string, params: unknown = {}, timeoutMs = 30_000): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new CodexTimeout(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }
  private emit(ev: EngineEvent): void { this.h.onEvent?.(ev); }

  /** The guard is not running, so nothing holds this worker to the rules: cut the turn and end the shift, loudly. */
  private guardMissing(why: string): void {
    if (this.failureReason) return;
    const turnId = this.turnId;
    const text = `The company's guard did not run on Codex: ${why}. The shift was stopped.`;
    this.failureReason = 'guard_missing'; this.stderrTail += `\n${text}`;
    this.failTurn(new Error(text));
    const cut = turnId ? this.rpc('turn/interrupt', { threadId: this.threadId, turnId }, 2000).catch(() => {}) : Promise.resolve();
    void cut.then(() => this.stop(100));
  }

  private onHook(run: any): void {
    if (run?.source !== OUR_HOOKS) return;
    if (run.eventName === 'sessionStart') {
      if (run.status === 'completed') this.sessionHookRan = true;
      else if (!this.sessionHookRan) this.guardMissing(`the SessionStart hook ended as ${run.status}`);
    } else if (run.eventName === 'preToolUse' && run.status === 'completed') {
      // The run's id ends with the id of the tool call it checked (0.180.0): `pre-tool-use:0:<config>:exec-…`.
      this.checked.add(String(run.id).split(':').at(-1)!);
    }
  }

  private async initialize(): Promise<void> {
    if (!this.spec.hookCommand) throw new Error('Codex does not start without the company hooks (hookCommand)');
    await this.rpc('initialize', { clientInfo: { name: 'agent_company', title: 'Agent Company', version: '0.1' },
      capabilities: { experimentalApi: true } });   // thread/backgroundTerminals, see interrupt()
    this.write({ method: 'initialized' });
    const auth = await this.rpc('account/read', { refreshToken: false });
    if (auth.account?.type !== 'chatgpt') throw new Error('Codex requires the existing ChatGPT login (no API-key billing)');
    let instructions = this.spec.appendSystemPromptFile ? readFileSync(this.spec.appendSystemPromptFile, 'utf8') : '';
    const own = this.spec.codexMode === 'task' ? codexTaskInstructions(this.spec.codexModel, this.spec.reviewModel) : LEAN_INSTRUCTIONS;
    // Without the continuity below: it is background, and new at every start.
    this.prompt = createHash('sha256').update(`${instructions}\n${own}`).digest('hex');
    // prime.json (the handoff) arrives through the SessionStart hook, as on Claude.
    const continuity = join(this.spec.stateRoot, 'shifts', this.spec.shift, 'codex-continuity.txt');
    if (existsSync(continuity)) instructions += '\n\n# codex-continuity.txt\n' + readFileSync(continuity, 'utf8').slice(0, 45000);
    const params: Record<string, unknown> = {
      cwd: this.spec.cwd, approvalPolicy: 'never', sandbox: 'danger-full-access',
      ...(this.spec.codexModel ? { model: this.spec.codexModel } : {}),
      developerInstructions: `${instructions}\n\n${own}\n\n${CURRENT_INSTRUCTIONS}`,
      // A task worker: no ChatGPT apps either (`codex_apps`, his connected accounts), like the browser.
      config: { mcp_servers: codexMcpConfig(this.spec.mcpConfigFile, this.spec.codexMode), 'features.multi_agent': false,
        model_auto_compact_token_limit: CodexProcess.autoCompactTokens,
        'agents.enabled': false,   // what turns subagents off on 0.180.0: with the feature flag alone, spawn_agent still worked
        ...codexHooksConfig(this.spec.hookCommand),
        // The plan tool is off by default on 0.180.0; hq shows it as the task's steps.
        ...(this.spec.codexMode === 'task' ? { 'features.apps': false, 'tools.update_plan': { enabled: true } } : {}) },
    };
    let result: any, held = this.prompt;
    if (existsSync(this.threadFile)) {
      const saved = JSON.parse(readFileSync(this.threadFile, 'utf8'));
      if (saved.sessionId !== this.spec.sessionId || typeof saved.threadId !== 'string') throw new Error('Codex thread identity mismatch');
      result = await this.rpc('thread/resume', { ...params, threadId: saved.threadId, excludeTurns: true }, 90_000);
      held = saved.prompt ?? '';
    } else {
      result = await this.rpc('thread/start', params, 90_000);
    }
    if (!result.thread?.id) throw new Error('Codex did not return a thread id');
    this.threadId = result.thread.id; this.model = result.model ?? this.spec.codexModel ?? 'codex';
    this.threadPath = result.thread.path;
    this.promptStale = held !== this.prompt;
    this.saveThread(held);
  }
  /** `prompt`: the hash of the instructions the thread holds. */
  private saveThread(prompt: string): void {
    writeFileSync(this.threadFile + '.tmp', JSON.stringify({ sessionId: this.spec.sessionId, threadId: this.threadId, path: this.threadPath, prompt }), { mode: 0o600 });
    renameSync(this.threadFile + '.tmp', this.threadFile);
  }

  sendUser(text: string, priority: Priority = 'next', uuid = randomUUID()): string {
    if (this.exited || this.stopping || this.failureReason) throw new Error('codex is not running');
    this.queue({ text, uuid, priority, seq: ++this.inputSeq });
    // shift-host registers the UUID after this method returns.
    queueMicrotask(() => { this.h.onLifecycle?.({ commandUuid: uuid, state: 'queued' }); this.steer(); void this.pump(); });
    return uuid;
  }
  private queue(...lines: Input[]): void { this.inputs = [...this.inputs, ...lines].sort(inOrder); }
  /** Lines that wait go into the running turn, all but `later`: Codex reads them at its next step, also while a command runs. */
  private steer(): void {
    if (!this.active || !this.activeRead || !this.turnId || this.writing || this.cutting || this.stopping || this.exited || this.failureReason) return;
    const lines = this.inputs.filter((i) => i.priority !== 'later');
    this.inputs = this.inputs.filter((i) => i.priority === 'later');
    for (const input of lines) {
      this.steered.push(input);
      void this.rpc('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, clientUserMessageId: input.uuid,
        input: [{ type: 'text', text: input.text }] }).catch((e) => {
        // Refused (the turn just ended, or takes no input): it waits for the next turn. With no answer, it stays in
        // `steered` until it is read or the turn ends.
        if (!(e instanceof CodexRefused) || !this.steered.includes(input)) return;
        this.steered = this.steered.filter((i) => i !== input);
        this.queue(input);
        void this.pump();
      });
    }
  }
  /** The conversation holds this line. */
  private read(uuid: string): void {
    const input = this.active?.uuid === uuid ? this.active : this.steered.find((i) => i.uuid === uuid);
    if (!input) return;
    if (input === this.active) { if (this.activeRead) return; this.activeRead = true; }
    this.steered = this.steered.filter((i) => i !== input);
    this.h.onLifecycle?.({ commandUuid: uuid, state: 'started' });
    this.emit({ kind: 'user_echo', uuid, text: input.text });
    this.steer();
  }
  /** The turn is over. What it never read goes back to its place in the line. */
  private endTurn(): void {
    this.queue(...this.steered);
    this.steered = []; this.active = null; this.turnId = null;
    this.activeRead = this.writing = this.cutting = false;
    this.promptDone?.(); this.promptDone = null;
    const running = [...this.commands.values()]; this.commands.clear();
    for (const f of this.onTurnEnd.splice(0)) f(running);
  }
  private async pump(): Promise<void> {
    if (this.pumping || this.active || this.stopping || this.exited) return;
    this.pumping = true;
    try {
      await this.ready;
      if (this.stopping || this.exited || this.active) return;
      const input = this.inputs.shift(); if (!input) return;
      this.active = input; this.lastText = ''; this.startedAt = Date.now();
      this.emit({ kind: 'init', sessionId: this.spec.sessionId, model: this.model, cwd: this.spec.cwd, tools: [], version: 'codex-app-server' });
      // Codex keeps the instructions a thread began with until it compacts (0001, gap 9): a changed contract needs one now.
      if (this.promptStale) {
        this.promptCompacted = false;
        const done = new Promise<void>((resolve) => { this.promptDone = resolve; });
        await this.rpc('thread/compact/start', { threadId: this.threadId }, CodexProcess.turnStartMs);
        await done;
        if (this.active !== input || this.stopping || this.exited) return;
      }
      const result = await this.rpc('turn/start', { threadId: this.threadId, clientUserMessageId: input.uuid,
        input: [{ type: 'text', text: input.text }], ...(this.spec.effort ? { effort: this.spec.effort } : {}) }, CodexProcess.turnStartMs);
      if (this.active === input) this.turnId = result.turn?.id ?? this.turnId;
    } catch (e) {
      // No answer: Codex may still hold the line. End it, and the host settles from the rollout file what was read.
      if (e instanceof CodexTimeout) { this.stderrTail += `\n${e.message}`; void this.stop(100); }
      else if (!(e instanceof CodexGone)) this.failTurn(e);
    }
    finally { this.pumping = false; if (!this.active && this.inputs.length && !this.failureReason) queueMicrotask(() => { void this.pump(); }); }
  }
  private failTurn(error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    if (this.active) {
      // With the guard missing, the line is not sent again: whoever opened the task is told (scheduler.ts).
      this.h.onLifecycle?.({ commandUuid: this.active.uuid, state: this.activeRead || this.failureReason === 'guard_missing' ? 'started' : 'unread' });
      this.emit({ kind: 'result', subtype: 'error_during_execution', isError: true, text, durationMs: Date.now() - this.startedAt });
      this.endTurn();
    }
  }

  private onLine(line: string): void {
    let o: any; try { o = JSON.parse(line); } catch { return; }
    this.h.onRaw?.(o);
    if (o.id != null && !o.method) {
      const p = this.pending.get(o.id); if (!p) return;
      this.pending.delete(o.id); clearTimeout(p.timer);
      if (o.error) p.reject(new CodexRefused(o.error.message ?? JSON.stringify(o.error))); else p.resolve(o.result);
      return;
    }
    // Do not hang on interactive requests the unattended adapter cannot display.
    if (o.id != null && o.method) {
      this.write({ id: o.id, error: { code: -32601, message: 'Use company.ask for owner input; interactive approval is unavailable' } });
      return;
    }
    const p = o.params ?? {};
    if (p.threadId && this.threadId && p.threadId !== this.threadId) return;
    if (o.method === 'thread/tokenUsage/updated') {
      this.tokenUsage = p.tokenUsage;
      if (p.tokenUsage?.last?.inputTokens > 0) this.lastCall = p.tokenUsage.last;
      return;
    }
    if (this.failureReason) return;
    if (o.method === 'hook/completed') { this.onHook(p.run); return; }
    if (o.method === 'turn/started') {
      this.turnId = p.turn?.id ?? null; this.checked.clear();
      this.turnBase = this.tokenUsage?.total ?? null;
    } else if (o.method === 'turn/plan/updated') {
      const plan = (Array.isArray(p.plan) ? p.plan : []).filter((s: any) => typeof s?.step === 'string' && s.step.trim());
      this.emit({ kind: 'steps', change: { op: 'set', steps: plan.map((s: any) => ({ title: s.step, state: STEP_STATE[s.status] ?? 'pending' })) } });
    } else if (o.method === 'item/agentMessage/delta') {
      this.emit({ kind: 'text_delta', text: p.delta ?? '', messageId: p.itemId });
    } else if (o.method === 'item/reasoning/summaryTextDelta') {
      this.emit({ kind: 'thinking_delta', text: p.delta ?? '', messageId: p.itemId });
    } else if (o.method === 'item/started' || o.method === 'item/completed') {
      const item = p.item ?? {};
      const complete = o.method === 'item/completed';
      if (item.type === 'userMessage') {
        if (complete && item.clientId) this.read(item.clientId);
      } else if (item.type === 'contextCompaction') {
        if (!complete) { this.beforeCompact = this.lastCall?.totalTokens; return; }
        this.lastCall = null;
        this.emit({ kind: 'compact', trigger: 'auto', preTokens: this.beforeCompact, postTokens: this.tokenUsage?.last?.totalTokens });
        if (this.promptDone) this.promptCompacted = true;
      } else if (item.type === 'agentMessage') {
        this.writing = !complete;
        if (!complete) return;
        this.lastText = item.text ?? '';
        this.emit({ kind: 'text', text: this.lastText, messageId: item.id });
        this.steer();
      } else if (['commandExecution', 'mcpToolCall', 'fileChange', 'webSearch'].includes(item.type)) {
        if (!complete) { this.writing = false; this.steer(); }
        // `unifiedExecInteraction` is text typed into a running process: Codex documents that no PreToolUse runs for it.
        const guarded = item.type === 'fileChange' || (item.type === 'commandExecution' && item.source !== 'unifiedExecInteraction');
        if (complete) this.commands.delete(item.id);
        else if (item.type === 'commandExecution' && item.source !== 'unifiedExecInteraction' && item.processId) this.commands.set(item.id, item.processId);
        const unguarded = !complete && guarded && !this.checked.has(item.id);
        if (!complete) this.emit({ kind: 'tool_use', toolUseId: item.id,
          name: item.type === 'mcpToolCall' ? `mcp__${item.server}__${item.tool}` : item.type === 'commandExecution' ? 'Bash' : item.type,
          input: item.type === 'mcpToolCall' ? item.arguments : item.type === 'commandExecution' ? { command: bareCommand(item.command ?? '') } : {} });
        else this.emit({ kind: 'tool_result', toolUseId: item.id, isError: item.status === 'failed' || !!item.error,
          preview: String(item.aggregatedOutput ?? item.error?.message ?? '').slice(0, 2000) });
        if (unguarded) this.guardMissing(`a ${item.type === 'fileChange' ? 'file edit' : 'command'} started with no PreToolUse check reported before it`);
      }
    } else if (o.method === 'turn/completed' && this.active) {
      const turn = p.turn ?? {};
      if (this.promptDone && turn.status === 'completed') {
        // Our own compaction, not the line's turn. One that ended without compacting is an error, not a new contract.
        if (!this.promptCompacted) { this.failTurn(new Error('Codex did not compact, so the changed instructions did not reach it')); return; }
        this.promptStale = false; this.turnId = null;
        this.saveThread(this.prompt);
        if (!this.cutting) { this.promptDone(); this.promptDone = null; return; }
        turn.status = 'interrupted';   // the interrupt came as the compaction ended: the line waits, as on any cut
      }
      if (turn.status === 'completed' && !this.sessionHookRan) { this.guardMissing('no SessionStart hook ran in this session'); return; }
      const success = turn.status === 'completed', interrupted = turn.status === 'interrupted';
      // An interrupted turn that never read its own line leaves it unread, like a steered one.
      this.cutting = true;
      if (!this.activeRead) {
        if (interrupted) this.steered.push(this.active);
        else if (success) this.read(this.active.uuid);
        else this.h.onLifecycle?.({ commandUuid: this.active.uuid, state: 'unread' });
      }
      this.emit({ kind: 'result', subtype: success ? 'success' : 'error_during_execution', isError: !success,
        ...(interrupted ? { interrupted: true } : {}), text: success ? this.lastText : turn.error?.message ?? turn.status ?? 'Codex turn failed',
        durationMs: Date.now() - this.startedAt, usage: this.turnUsage(), contextWindow: this.tokenUsage?.modelContextWindow ?? undefined });
      this.endTurn();
      queueMicrotask(() => { void this.pump(); });
    }
  }

  /** This turn's tokens in Claude's keys; `iterations` ends with the last model call, which hq reads the context from. */
  private turnUsage(): unknown {
    if (!this.tokenUsage) return undefined;
    return { ...usageKeys(this.tokenUsage.total, this.turnBase), iterations: this.lastCall ? [usageKeys(this.lastCall)] : [] };
  }

  async interrupt(): Promise<unknown> {
    await this.ready;
    if (!this.turnId) return {};
    const ended = new Promise<string[]>((resolve) => { this.onTurnEnd.push(resolve); });
    this.cutting = true;
    // The three waits together stay under the 10 s that shift-host counts on (NOW_HOLD_MS).
    try { await this.rpc('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 5000); }
    catch (e) { this.cutting = false; this.steer(); throw e; }
    // Codex ends the turn and leaves its commands running, also one that started while we asked. An interrupt stops
    // them on Claude, and here too.
    const running = await Promise.race([ended, new Promise<string[]>((r) => { setTimeout(() => r([...this.commands.values()]), 2000).unref(); })]);
    const failed = (await Promise.all(running.map((processId) => this.rpc('thread/backgroundTerminals/terminate', { threadId: this.threadId, processId }, 2000)
      .then(() => null, (e: Error) => e.message)))).filter((m) => m !== null);
    if (failed.length) throw new Error(`the turn was interrupted, but ${failed.length} of its commands may still be running: ${failed.join('; ')}`);
    return {};
  }
  async usage(): Promise<any> {
    await this.ready;
    const raw = await this.rpc('account/rateLimits/read');
    const windows = [raw.rateLimits?.primary, raw.rateLimits?.secondary];
    const window = (mins: number) => { const w = windows.find((x) => x?.windowDurationMins === mins);
      return w ? { utilization: w.usedPercent, resets_at: w.resetsAt } : undefined; };
    return { rate_limits: { five_hour: window(300), seven_day: window(10080) }, codex: raw };
  }
  async contextUsage(): Promise<any> {
    await this.ready;
    // A real RPC makes this a liveness check, not a cached "alive" answer.
    await this.rpc('thread/read', { threadId: this.threadId, includeTurns: false }, 15_000);
    return { totalTokens: this.tokenUsage?.last?.totalTokens ?? null, maxTokens: this.tokenUsage?.modelContextWindow ?? null };
  }
  async stop(graceMs = 5000): Promise<void> {
    if (this.exited) return;
    this.stopping = true;
    try { this.child.stdin?.end(); } catch {}
    const wait = (ms: number) => Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, ms).unref())]);
    await wait(graceMs);
    const kill = (signal: NodeJS.Signals) => { if (this.pid > 0) { try { process.kill(-this.pid, signal); } catch { this.child.kill(signal); } } };
    if (!this.exited) { kill('SIGTERM'); await wait(3000); }
    if (!this.exited) { kill('SIGKILL'); await wait(2000); }
  }
}
