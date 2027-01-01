// One `claude -p` stream-json child held open for the whole shift.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { AUTO_MODE_MIN_VERSION, autoModeSupported, LineSplitter, type EngineEvent, type Priority } from '@company/shared';
import { normalize, type LifecycleSignal, type StreamState } from './normalize.ts';
import { buildArgs, buildEnv, PRE_TOOL_USE_MATCHER, type ShiftSpec } from './spec.ts';
import { resolveClaudeBin } from './binary.ts';
import { newUuid } from './ids.ts';

export interface ClaudeProcessHandlers {
  onEvent?: (ev: EngineEvent) => void;
  onLifecycle?: (l: LifecycleSignal) => void;
  /** Every stdout object, before normalization (for the raw archive / debugging). */
  onRaw?: (o: unknown) => void;
  onExit?: (code: number | null, signal: string | null) => void;
  /** Answers PreToolUse in this process, over the control channel, instead of a command hook in --settings
   *  (SettingsInput.preToolUseInHost). null lets the call through; an error refuses it. */
  preToolUse?: (input: unknown) => Promise<object | null>;
  /** MCP servers answered in this process, over the control channel, by server name: a JSON-RPC line in, the reply line
   *  out (null for a notification). They are not in the --mcp-config file. */
  mcpServers?: Record<string, (line: string) => Promise<string | null>>;
  /** How long the CLI has to confirm the guard and the MCP servers (tests). */
  hostReadyMs?: number;
}

const GUARD_CALLBACK = 'pre-tool-use';
const GUARDED = new Set(PRE_TOOL_USE_MATCHER.split('|'));
/** The CLI answers `initialize` once it is up; on a loaded server that takes a while. */
const HOST_READY_MS = 60_000;
const TURN_EVENTS = new Set(['text', 'text_delta', 'thinking_delta', 'tool_use', 'tool_result']);

export function procStartOf(pid: number): string | null {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] ?? null;   // field 22: starttime
  } catch { return null; }
}

type SelfStop = 'guard_missing' | 'company_tools_missing' | 'auto_mode_missing';
const STOPPED: Record<SelfStop, string> = {
  guard_missing: 'the guard is missing', company_tools_missing: 'the company tools are missing', auto_mode_missing: 'auto mode is not on',
};

interface Pending { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export class ClaudeProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  /** "Session ID ... is already in use" etc., classified from stderr (bet 1). */
  get failureReason(): string | null {
    if (this.spawnError) return 'spawn_failed';
    if (!this.sawInit && /Session ID \S+ is already in use/i.test(this.stderrTail)) return 'session_id_in_use';
    return this.selfStop;
  }
  readonly procStart: string | null;
  readonly spec: ShiftSpec;
  exited = false;
  /** Set on spawn failure (ENOENT/EACCES); `exited` follows on 'close'. */
  spawnError: string | null = null;
  exitCode: number | null = null;
  exitSignal: string | null = null;
  stderrTail = '';
  private readonly h: ClaudeProcessHandlers;
  private readonly pending = new Map<string, Pending>();
  private reqSeq = 0;
  private readonly stream: StreamState = {};
  private readonly queue: EngineEvent[] = [];
  private waiters: Array<(r: IteratorResult<EngineEvent>) => void> = [];
  private readonly exitPromise: Promise<void>;
  /** Why the adapter ended the shift itself: no guard, no company tools, or not in the auto mode it was started in. */
  private selfStop: SelfStop | null = null;
  /** User lines wait here until the CLI confirms what the host answers; null once they may go straight in. */
  private held: unknown[] | null = null;
  /** Guarded tool calls that have not ended, by id: did the guard answer them? */
  private readonly guardedCalls = new Map<string, boolean>();
  /** Lines the CLI has not started on, and whether a turn is open: stop() waits for them (closeAfterTurn). */
  private readonly waiting = new Set<string>();
  private turnOpen = false;
  /** Echoed lines whose turn has not ended. One the CLI skips, because it already took its uuid, has only an echo and `completed`. */
  private readonly echoed = new Set<string>();
  private stopping = false;
  private onIdle: (() => void) | null = null;

  constructor(spec: ShiftSpec, handlers: ClaudeProcessHandlers = {}, spawnFn: typeof spawn = spawn) {
    this.spec = spec;
    this.h = handlers;
    const bin = spec.claudeBin ?? resolveClaudeBin();
    this.child = spawnFn(bin, buildArgs(spec), {
      cwd: spec.cwd, env: buildEnv(spec), stdio: ['pipe', 'pipe', 'pipe'], detached: true,
    });
    this.pid = this.child.pid ?? -1;
    this.procStart = this.pid > 0 ? procStartOf(this.pid) : null;
    const split = new LineSplitter((line) => this.onLine(line), undefined, () => {
      this.stderrTail += '\n[adapter] dropped oversized stdout line';
    });
    this.child.stdout!.on('data', (d: Buffer) => { try { split.push(d); } catch { /* logged via onLine */ } });
    this.child.stderr!.on('data', (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-65536);
    });
    this.child.stdin!.on('error', () => { /* EPIPE after exit; surfaced via exit */ });
    this.exitPromise = new Promise((res) => {
      // 'close' (not 'exit'): fires after stdout is drained, and also after a
      // spawn error, which emits no 'exit' at all.
      let done = false;
      // 'close' waits for every holder of claude's stdio (an MCP child may linger):
      // force finalization 3s after 'exit' if it never comes.
      this.child.on('exit', (code, signal) => {
        this.stdinDead = true;
        setTimeout(() => {
          if (done) return;
          this.child.stdout?.removeAllListeners('data');   // nothing may arrive after finalization
          this.child.stdout?.destroy();
          this.child.emit('close', code, signal);
        }, 3000).unref();
      });
      this.child.on('close', (code, signal) => {
        if (done) return;
        done = true;
        try { split.end(); } catch { /* ignore */ }
        this.exited = true; this.stdinDead = true; this.exitCode = code; this.exitSignal = signal;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('claude exited')); }
        this.pending.clear();
        for (const w of this.waiters) w({ value: undefined, done: true });
        this.waiters = [];
        this.h.onExit?.(code, signal);
        res();
      });
      this.child.on('error', (e) => {
        this.stderrTail += `\n[spawn] ${e.message}`;
        if (this.pid <= 0) { this.spawnError = e.message; this.stdinDead = true; }
      });
    });
    if (this.hostAnswers) this.registerHost();
  }

  private onLine(line: string): void {
    let o: any;
    try { o = JSON.parse(line); } catch { this.stderrTail += `\n[adapter] non-JSON stdout: ${line.slice(0, 200)}`; return; }
    this.h.onRaw?.(o);
    const n = normalize(o, this.stream);
    if (o?.type === 'system' && o.subtype === 'init') {
      this.sawInit = true;
      // A model without auto mode starts in `default` with no error, and every write is refused: nobody would hear why.
      if (this.spec.permissionMode === 'auto' && (o.permissionMode !== 'auto' || !autoModeSupported(o.claude_code_version))) {
        this.failShift('auto_mode_missing', o.permissionMode !== 'auto' ? `Auto permission mode is not on (the CLI says ${o.permissionMode}).`
          : `Auto permission mode needs Claude Code ${AUTO_MODE_MIN_VERSION} or later (this is ${o.claude_code_version}).`);
      }
      // `failed`: it answered nothing useful at start. The CLI goes on without the tools, and says nothing.
      const down = Array.isArray(o.mcp_servers) ? Object.keys(this.h.mcpServers ?? {}).filter((name) => !o.mcp_servers.some((s: any) => s?.name === name && s.status !== 'failed')) : [];
      if (down.length) this.failShift('company_tools_missing', `The CLI has no working MCP server ${down.join(', ')}.`);
    }
    if (n.control) {
      const p = this.pending.get(n.control.requestId);
      if (p) {
        this.pending.delete(n.control.requestId); clearTimeout(p.timer);
        if (n.control.ok) p.resolve(n.control.response ?? null);
        else p.reject(new Error(n.control.error ?? 'control request failed'));
      }
    }
    if (n.inboundControl) this.answerInbound(n.inboundControl.requestId, n.inboundControl.subtype, n.inboundControl.request);
    if (n.lifecycle) {
      if (n.lifecycle.state === 'started') this.turnOpen = true;
      if (n.lifecycle.state !== 'queued') this.waiting.delete(n.lifecycle.commandUuid);
      if (n.lifecycle.state === 'completed') this.echoed.delete(n.lifecycle.commandUuid);
      this.h.onLifecycle?.(n.lifecycle);
    }
    for (const ev of n.events) {
      if (ev.kind === 'result') { this.turnOpen = false; this.echoed.clear(); }
      else if (ev.kind === 'user_echo') this.echoed.add(ev.uuid);
      else if (TURN_EVENTS.has(ev.kind)) this.turnOpen = true;
    }
    if (!this.busy) this.onIdle?.();
    for (const ev of n.events) {
      if (this.h.preToolUse) this.watchGuard(ev);
      this.h.onEvent?.(ev);
      const w = this.waiters.shift();
      if (w) w({ value: ev, done: false }); else this.queue.push(ev);
      if (this.queue.length > 10_000) this.queue.shift();   // unconsumed iterator: bounded
    }
  }

  /** The CLI asks this process during a turn: for the guard, for MCP servers, or both. */
  private get hostAnswers(): boolean { return !!this.h.preToolUse || !!this.h.mcpServers; }

  /** Nothing reaches the model before the CLI confirms: without the hook no call would be checked, and without the company
   *  tools the worker cannot report. */
  private registerHost(): void {
    this.held = [];
    this.control('initialize', {
      ...(this.h.mcpServers ? { sdkMcpServers: Object.keys(this.h.mcpServers) } : {}),
      // A second net: answerGuard always answers, with a deny on an error. onFailure is read from 2.1.317 on.
      ...(this.h.preToolUse ? { hooks: { PreToolUse: [{ matcher: PRE_TOOL_USE_MATCHER, hookCallbackIds: [GUARD_CALLBACK], timeout: 10, onFailure: 'block' }] } } : {}),
    }, this.h.hostReadyMs ?? HOST_READY_MS).then(() => {
      const lines = this.held ?? [];
      this.held = null;
      for (const l of lines) this.write(l);
    }, (e: Error) => {
      if (this.exited || this.stdinDead) return;
      if (this.h.preToolUse) this.guardMissing(`the CLI did not take the hook (${e.message})`);
      else this.failShift('company_tools_missing', `The CLI did not take the company tools (${e.message}).`);
    });
  }

  /** A guarded call that ran without asking us means the hook is gone, whatever `initialize` said. A call that failed
   *  may never have reached the hook (bad input), so only a success counts. */
  private watchGuard(ev: EngineEvent): void {
    if (ev.kind === 'tool_use' && GUARDED.has(ev.name)) {
      if (!this.guardedCalls.has(ev.toolUseId)) this.guardedCalls.set(ev.toolUseId, false);
    } else if (ev.kind === 'tool_result') {
      const asked = this.guardedCalls.get(ev.toolUseId);
      this.guardedCalls.delete(ev.toolUseId);
      if (asked === false && !ev.isError) this.guardMissing('a tool call ran without it');
    }
  }

  /** Nothing holds this worker to the rules: end the shift, loudly. */
  private guardMissing(why: string): void { this.failShift('guard_missing', `The company's guard did not run: ${why}.`); }

  private failShift(reason: SelfStop, why: string): void {
    if (this.selfStop) return;
    this.selfStop = reason;
    this.stderrTail += `\n[adapter] ${why} The shift was stopped.`;
    this.killGroup('SIGTERM');
    void this.stop(1000);
  }

  private async answerGuard(requestId: string, req: any): Promise<void> {
    let response: object;
    try {
      if (!this.h.preToolUse || req.callback_id !== GUARD_CALLBACK) throw new Error(`unknown hook callback ${req.callback_id}`);
      const id = req.input?.tool_use_id ?? req.tool_use_id;
      if (typeof id === 'string') this.guardedCalls.set(id, true);
      response = await this.h.preToolUse(req.input) ?? {};
    } catch (e) {
      response = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `Blocked: the company's guard failed (${(e as Error).message}), and nothing runs unchecked. Try again; if it repeats, report it, and do not work around it.` } };
    }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  /** Always answers, and never throws: a tool that breaks is an error the model reads, not the end of the host. */
  private async answerMcp(requestId: string, req: any): Promise<void> {
    const id = req.message?.id;
    let reply: unknown;
    try {
      const handle = this.h.mcpServers?.[req.server_name];
      if (!handle) throw new Error(`unknown MCP server ${req.server_name}`);
      const line = await handle(JSON.stringify(req.message));
      reply = line === null ? { jsonrpc: '2.0', id: 0, result: {} } : JSON.parse(line);   // the CLI waits for an answer to a notification too
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.stderrTail = `${this.stderrTail}\n[adapter] MCP server ${req.server_name}: ${message}`.slice(-65536);
      reply = { jsonrpc: '2.0', id: id ?? 0, error: { code: -32603, message } };
    }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { mcp_response: reply } } });
  }

  /** bypassPermissions should never ask, but if it does, allow (multica "control auto-allow"). In auto mode a question is
   *  an action the classifier blocked: allowing it here would undo the block. */
  private answerInbound(requestId: string, subtype: string, req: any): void {
    if (subtype === 'hook_callback') { void this.answerGuard(requestId, req); return; }
    if (subtype === 'mcp_message') { void this.answerMcp(requestId, req); return; }
    const response = subtype === 'can_use_tool'
      ? this.spec.permissionMode === 'auto'
        ? { behavior: 'deny', message: 'Blocked by auto mode, and nobody is here to approve it. Do not work around it: report it if it holds up the task.' }
        : { behavior: 'allow', updatedInput: req.input ?? {} }
      : {};
    const ok = subtype === 'can_use_tool';
    this.write(ok
      ? { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }
      : { type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `unsupported ${subtype}` } });
  }

  private stdinDead = false;
  private sawInit = false;
  private write(o: unknown): boolean {
    if (this.exited || this.stdinDead || !this.child.stdin || this.child.stdin.destroyed) return false;
    return this.child.stdin.write(JSON.stringify(o) + '\n') || true;
  }

  /** stdin user line (B.4). Returns the uuid the CLI will echo. Throws if stdin is gone. */
  sendUser(text: string, priority: Priority = 'next', uuid: string = newUuid()): string {
    const line = { type: 'user', uuid, priority, parent_tool_use_id: null, message: { role: 'user', content: text } };
    if (this.selfStop) throw new Error(`claude stopped: ${STOPPED[this.selfStop]}`);
    if (this.stopping) throw new Error('claude is stopping');
    if (this.held && !this.exited && !this.stdinDead) this.held.push(line);
    else if (!this.write(line)) throw new Error('claude stdin closed');
    this.waiting.add(uuid);
    return uuid;
  }

  control<T = unknown>(subtype: string, extra: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    const id = `ac-${++this.reqSeq}`;
    return new Promise<T>((resolve, reject) => {
      if (!this.write({ type: 'control_request', request_id: id, request: { subtype, ...extra } })) {
        reject(new Error('claude stdin closed')); return;
      }
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${subtype} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
    });
  }

  interrupt(): Promise<unknown> { return this.control('interrupt', {}, 10_000); }
  /** Usually ~4 s; on a loaded server it took 24 s (24/12), and at 20 s the quota stayed stale. Nobody waits on it at a screen. */
  usage(): Promise<any> { return this.control('get_usage', {}, 90_000); }
  contextUsage(): Promise<any> { return this.control('get_context_usage', {}, 15_000); }

  events(): AsyncIterable<EngineEvent> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<EngineEvent>> => {
          const v = this.queue.shift();
          if (v) return Promise.resolve({ value: v, done: false });
          if (this.exited) return Promise.resolve({ value: undefined, done: true });
          return new Promise((r) => this.waiters.push(r));
        },
      }),
    };
  }

  waitExit(): Promise<void> { return this.exitPromise; }

  private get busy(): boolean { return this.turnOpen || this.echoed.size > 0 || this.waiting.size > 0; }

  /** The guard and the MCP servers answer over stdin. Closed in the middle of a turn, the CLI refuses the turn's next call and
   *  tells the model that the user stopped it. So stdin closes when the turn and the lines before it end, or at the end of the grace. */
  private async closeAfterTurn(graceMs: number): Promise<void> {
    if (!this.hostAnswers || this.selfStop || !this.busy) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.exitPromise, new Promise<void>((r) => { this.onIdle = r; timer = setTimeout(r, graceMs); })]);
    clearTimeout(timer);
    this.onIdle = null;
  }

  /** Close stdin, wait graceMs, then SIGTERM the process group, then SIGKILL. */
  async stop(graceMs = 5000): Promise<void> {
    if (this.exited) return;
    this.stopping = true;
    const until = Date.now() + graceMs;
    await this.closeAfterTurn(graceMs);
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    const race = (ms: number) => Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, ms).unref())]);
    await race(Math.max(0, until - Date.now()));
    if (this.exited) return;
    this.killGroup('SIGTERM');
    await race(3000);
    if (!this.exited) this.killGroup('SIGKILL');
    await race(2000);
  }

  killGroup(sig: NodeJS.Signals): void {
    if (this.pid <= 0) return;   // never process.kill(-(-1)) == kill(1)
    try { process.kill(-this.pid, sig); } catch { try { this.child.kill(sig); } catch { /* gone */ } }
  }
}
