// shift-host: holds claude's stdio for the shift lifetime, logs every event
// durably, and serves the shift protocol on a unix socket (B.5).
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, renameSync, writeSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  SHIFT_PROTOCOL_VERSION, LineSplitter, ProtocolError, decodeHqFrame, encodeFrame,
  shiftDir, shiftLogPath, shiftSocketPath, statePaths,
  type DeliveryState, type EngineEvent, type HostInfo, type HostState, type HostToHq, type HqToHost,
  type LoggedFrame, type ErrorCode, type SendReply,
} from '@company/shared';
import { ClaudeProcess, CodexProcess, codexConsumedLines, consumedLines, findTranscript, type ClaudeProcessHandlers, procStartOf, readTranscript, toContextReply, toUsageReply, projectsDir, type ShiftSpec, type WorkerProcess } from '@company/adapter';
import type { CompanyServer } from '@company/mcp-company';
import { DurableLog, type FrameInput } from './log.ts';
import { SpoolReader } from './spool.ts';
import { safeToInterrupt } from './safe-tools.ts';

export interface HostOptions {
  spec: ShiftSpec;
  /** Keep serving this long after claude exits, so hq can read the tail. */
  lingerMs?: number;
  /** How long his `now` waits for a text block to close (NOW_HOLD_MS). A test that releases the block itself sets it. */
  nowHoldMs?: number;
  /** Factory for tests (fake claude). */
  makeProcess?: (spec: ShiftSpec, h: ConstructorParameters<typeof ClaudeProcess>[1]) => WorkerProcess;
  onExit?: (code: number) => void;
  /** Claude: the host answers PreToolUse itself (docs/decisions/0002). Absent = the command hook in the settings file. */
  preToolUse?: ClaudeProcessHandlers['preToolUse'];
  /** Claude: the `company` MCP server, answered in this process (docs/decisions/0002). Opened only once this host holds the
   *  shift's lock, because it owns the shift's WAL. Absent = the stdio server in the mcp config. */
  openCompany?: () => CompanyServer;
}

/** resend: claude accepted it and was never seen to read it, so it goes again under the same uuid ({@link sameUuid}). began: claude started on it. */
interface Delivery { uuid: string; state: DeliveryState; text?: string; resend?: boolean; began?: boolean }

/** Does a line that is now `state` go again under its uuid? One that failed as unread does, also when that resend was not accepted either. */
const sameUuid = (prev: Delivery | undefined, uuid: string, state: DeliveryState, resend?: boolean): boolean =>
  state === 'failed' ? !!resend || (prev?.state === 'written' && !!prev.resend) : prev?.uuid === uuid && !!prev.resend;

const SIDE_EFFECT = /\b(git\s+push|gh\s+pr\s+merge|deploy|publish|release|upload|play-upload|pay|transfer|kubectl\s+apply|npm\s+publish|send)\b/i;
interface Client { sock: Socket; live: boolean; buffer: HostToHq[]; name: string }

const MAX_CLIENT_BUFFER = 50_000;

/** Exit codes the systemd template must not restart on (RestartPreventExitStatus). */
export const EXIT_LOCKED = 75;        // another host holds this shift
export const EXIT_UNRECOVERABLE = 76; // session_id_in_use / spawn_failed / guard_missing / company_tools_missing: needs hq, not a restart

/** How long his `now` waits for a text block to close. With the interrupt after it (up to 10 s) it stays under hq's 15 s
 *  for a stopIfSafe send (host-client.ts); a longer text gets the line as `next`, still without cutting it. */
const NOW_HOLD_MS = 4_000;

const RANK: Record<DeliveryState, number> = { written: 0, delivered: 1, started: 2, completed: 3, failed: 4 };

export class ShiftHost {
  readonly spec: ShiftSpec;
  readonly socketPath: string;
  readonly dir: string;
  readonly log: DurableLog;
  readonly spool: SpoolReader;
  claude: WorkerProcess | null = null;
  state: HostState = 'starting';
  private server: Server | null = null;
  private client: Client | null = null;
  private readonly deliveries = new Map<string, Delivery>();   // msgId -> delivery
  private readonly byUuid = new Map<string, string>();         // uuid -> msgId
  private readonly activeTools = new Map<string, { name: string; preview: string; input: unknown; since: string }>();
  private lastEventAt: string | null = null;
  private claudeVersion: string | null = null;
  private readonly startedAt = new Date().toISOString();
  private readonly o: HostOptions;
  private company: CompanyServer | null = null;
  private lingerTimer: NodeJS.Timeout | null = null;
  private readonly sockets = new Set<Socket>();
  private lockPath: string;
  private turnOpen = false;
  /** This turn was cut on purpose (we interrupted it, or a `now` line is still waiting when it ends: the CLI takes
   *  one by ending the turn): its `error_during_execution` is no failure, and the result says `interrupted`. */
  private cutAsked = false;
  private nowLines = new Set<string>();   // msgIds of `now` lines sent while this turn was open
  /** The model is streaming a text block (a delta came, the block has not closed). A `now` line the CLI takes now cuts
   *  that text mid-word and ends the turn as a success: lumo-t552 25/10, the reply he read ended "**את מ". */
  private writing = false;
  private readonly onBlockEnd: Array<() => void> = [];
  private sawInit = false;
  private freshNote: string | null = null;   // asked to resume, started a new conversation instead
  private exitDone: Promise<void> | null = null;          // a turn started and has not produced a result
  private closing = false;

  constructor(o: HostOptions) {
    this.o = o;
    this.spec = o.spec;
    const p = statePaths('', o.spec.stateRoot);
    this.dir = shiftDir(p, o.spec.shift);
    this.socketPath = shiftSocketPath(p, o.spec.shift);
    mkdirSync(p.shiftsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.log = new DurableLog(shiftLogPath(p, o.spec.shift), join(this.dir, 'log.json'));
    this.spool = new SpoolReader(join(this.dir, 'spool'));
    this.lockPath = join(this.dir, 'host.lock');
  }

  async start(): Promise<void> {
    this.acquireLock();
    if (await socketAnswers(this.socketPath)) {
      this.releaseLock();
      throw new Error(`another shift-host is serving ${this.socketPath}`);
    }
    await this.rebuildDeliveries();
    await this.listen();
    this.spool.watch(() => this.sendLive({ t: 'spool_ready' }));
    this.spawnClaude();
    this.writeHostJson();
  }

  // ------------------------------------------------------------ claude

  private spawnClaude(): void {
    let company: ClaudeProcessHandlers['mcpServers'];
    if (this.o.openCompany) {
      try {
        const server = this.company = this.o.openCompany();
        company = { company: (line) => server.handle(line) };
      } catch (e) {
        company = { company: () => Promise.reject(e) };   // claude then has no company tools, and the shift ends as company_tools_missing
      }
    }
    const handlers = {
      onEvent: (ev: EngineEvent) => this.onEngineEvent(ev),
      onLifecycle: (l: { commandUuid: string; state: string }) => this.onLifecycle(l.commandUuid, l.state),
      onExit: (code: number | null, signal: string | null) => this.onClaudeExit(code, signal),
      ...(this.o.preToolUse ? { preToolUse: this.o.preToolUse } : {}),
      ...(company ? { mcpServers: company } : {}),
    };
    this.claude = this.o.makeProcess ? this.o.makeProcess(this.spec, handlers)
      : this.spec.provider === 'codex' ? new CodexProcess(this.spec, handlers) : new ClaudeProcess(this.spec, handlers);
    this.record({ t: 'lifecycle', state: 'starting', sessionId: this.spec.sessionId, resume: this.spec.resume,
      note: `claude pid ${this.claude.pid}${this.spec.resume ? ' (resume)' : this.freshNote ? ` (${this.freshNote})` : ''}` }, true);
  }

  /** Where the CLI keeps this session's transcript: the config dir it runs with (spec.ts buildEnv), by cwd. */
  private transcriptAt(): { cwd: string; projects?: string } {
    return { cwd: this.spec.cwd, ...(this.spec.configDir ? { projects: projectsDir(this.spec.configDir) } : {}) };
  }

  private onEngineEvent(ev: EngineEvent): void {
    this.lastEventAt = new Date().toISOString();
    if (ev.kind === 'text_delta') this.writing = true;
    if (ev.kind === 'text_delta' || ev.kind === 'thinking_delta') { this.sendLive({ t: 'delta', ev }); return; }
    if (ev.kind === 'text' || ev.kind === 'tool_use' || ev.kind === 'result' || ev.kind === 'init') this.blockEnded();
    switch (ev.kind) {
      case 'init': this.claudeVersion = ev.version ?? this.claudeVersion; this.setState('busy'); this.turnOpen = true; break;
      case 'tool_use': this.activeTools.set(ev.toolUseId, { name: ev.name, preview: JSON.stringify(ev.input ?? '').slice(0, 300), input: ev.input, since: this.lastEventAt! }); break;
      case 'tool_result': this.activeTools.delete(ev.toolUseId); break;
      case 'user_echo': {
        const msgId = this.byUuid.get(ev.uuid);
        if (msgId) this.advance(msgId, 'started');
        break;
      }
      case 'result':
        this.activeTools.clear(); this.turnOpen = false;
        // A turn we cut ends `error_during_execution` (measured 21/10, rotem: his GO answer at `now` mid-thinking).
        // That is the cut, not a failure: the result says so, and the lines it read stay in the conversation.
        if (ev.isError && ev.subtype === 'error_during_execution' && (this.cutAsked
          || [...this.nowLines].some((m) => ['written', 'delivered'].includes(this.deliveries.get(m)?.state ?? '')))) {
          ev = { ...ev, interrupted: true };
        }
        this.cutAsked = false; this.nowLines.clear();
        // lifecycle `completed` may be missing (canary): the result closes every started
        // delivery; an error result is a failure, never an empty success (bet 1).
        for (const [mid, d] of this.deliveries) {
          if (d.state !== 'started') continue;
          if (ev.isError && !ev.interrupted) this.advance(mid, 'failed', `turn ended: ${ev.subtype}`);
          else this.advance(mid, 'completed');
        }
        break;
    }
    this.record({ t: 'event', ev });
    if (ev.kind === 'result') this.setState('idle');
  }

  private onLifecycle(uuid: string, st: string): void {
    const msgId = this.byUuid.get(uuid);
    if (!msgId) return;
    if (st === 'queued') this.advance(msgId, 'delivered');
    else if (st === 'started') { this.deliveries.get(msgId)!.began = true; this.advance(msgId, 'started'); this.setState('busy'); this.turnOpen = true; }
    else if (st === 'completed') {
      this.advance(msgId, 'completed');
      // Skipped (send()): its echo opened a turn for hq, and no `result` comes to end it. Said also when already idle.
      if (!this.deliveries.get(msgId)!.began && !this.turnOpen) { this.state = 'idle'; this.record({ t: 'lifecycle', state: 'idle' }); }
    }
    // Codex: its turn failed before the conversation held the line. hq sends it again once, then gives up out loud.
    else if (st === 'unread') this.advance(msgId, 'failed', 'the turn failed before it was read', true, true);
    else if (st === 'cancelled' || st === 'failed' || st === 'discarded') this.advance(msgId, 'failed', `lifecycle ${st}`);
  }

  private onClaudeExit(code: number | null, signal: string | null): void {
    this.exitDone = this.finishExit(code, signal).catch(() => { /* logged state best effort */ });
  }

  private async finishExit(code: number | null, signal: string | null): Promise<void> {
    await this.failOpenDeliveries({
      written: 'claude exited before accepting', delivered: 'claude exited while queued',
      started: 'interrupted mid-turn',
    });
    // A turn that ends without a `result` is a failure, never an empty success (bet 1).
    const error = this.claude?.failureReason ?? (this.turnOpen ? 'no_result' : (code !== 0 && !this.closing ? 'crashed' : undefined));
    const interruptedTools = [...this.activeTools.values()].map(({ name, preview }) => ({ name, preview, sideEffect: SIDE_EFFECT.test(`${name} ${preview}`) }));
    this.blockEnded();
    this.state = 'exited';
    this.record({ t: 'lifecycle', state: 'exited', exitCode: code, signal, ...(error ? { error } : {}),
      ...(interruptedTools.length ? { interruptedTools } : {}),
      note: this.claude?.stderrTail ? this.claude.stderrTail.slice(-2000) : undefined }, true);
    this.writeHostJson();
    const linger = this.closing ? 0 : (this.o.lingerMs ?? 10 * 60_000);
    // A requested stop exits 0 (systemd must not resurrect it); an unrecoverable
    // start failure exits 76 (no restart loop); a crash exits non-zero (restart).
    const exitCode = this.closing ? 0 : this.claude?.failureReason ? EXIT_UNRECOVERABLE : 1;   // claude only exits by itself on trouble
    this.lingerTimer = setTimeout(() => void this.shutdown(exitCode), linger);
  }

  private setState(s: HostState): void {
    if (this.state === s || this.state === 'exited') return;
    this.state = s;
    this.record({ t: 'lifecycle', state: s });
  }

  // ------------------------------------------------------------ deliveries

  private advance(msgId: string, state: DeliveryState, error?: string, resend = false, live = false, late = false): void {
    const d = this.deliveries.get(msgId);
    if (!d) return;
    if (d.state === 'failed' || d.state === 'completed') return;
    if (state !== 'failed' && RANK[state] <= RANK[d.state]) return;
    d.resend = sameUuid(d, d.uuid, state, resend);
    d.state = state;
    this.record({ t: 'delivery', msgId, uuid: d.uuid, state, ...(error ? { error } : {}), ...(resend ? { resend } : {}), ...(live ? { live } : {}), ...(late ? { late } : {}) }, true);
  }

  /**
   * The claude these lines went to is gone, and a --resume does not bring back what waited in its queue
   * (adapter/contract.yaml, queue_lost_on_crash). A line the conversation holds was read, even when its `started`
   * never reached us; one that was accepted and never read is failed with `resend`, so hq sends it again.
   */
  private async failOpenDeliveries(why: Record<'written' | 'delivered' | 'started', string>): Promise<void> {
    const sent = [...this.deliveries.values()].map((d) => ({ uuid: d.uuid, text: d.text ?? '' }));
    let read = new Set<string>();
    try {
      read = this.spec.provider === 'codex' ? await codexConsumedLines(this.spec, sent)
        : consumedLines(await readTranscript(this.spec.sessionId, this.transcriptAt()), sent);
    } catch { /* unreadable: what never started counts as unread */ }
    for (const [msgId, d] of this.deliveries) {
      if (read.has(d.uuid)) this.advance(msgId, 'started', undefined, false, false, true);
      const { state } = d;
      if (state === 'written' || state === 'delivered' || state === 'started') this.advance(msgId, 'failed', why[state], state === 'delivered');
    }
  }

  private async rebuildDeliveries(): Promise<void> {
    let startedSession: string | null = null;
    for await (const f of this.log.readRange(0, this.log.lastSeq)) {
      if (f.t === 'lifecycle' && f.state === 'starting') startedSession = f.sessionId ?? null;   // null: pre-sessionId log
      if (f.t === 'event' && f.ev.kind === 'init' && f.ev.sessionId === this.spec.sessionId
        && (startedSession === this.spec.sessionId || startedSession === null)) this.sawInit = true;
      if (f.t !== 'delivery') continue;
      const prev = this.deliveries.get(f.msgId);
      if (f.state === 'written') this.deliveries.delete(f.msgId);   // a re-send: back of the line, as in send()
      this.deliveries.set(f.msgId, { uuid: f.uuid, state: f.state, text: f.text ?? prev?.text, resend: sameUuid(prev, f.uuid, f.state, f.resend) });
      this.byUuid.set(f.uuid, f.msgId);
    }
    // Our own log shows this session already started: a restart (systemd, boot)
    // must --resume it. A transcript WITHOUT our log is a collision -> loud failure.
    if (!this.spec.resume && this.sawInit) this.spec.resume = true;
    // The CLI resumes only from its transcript, which it writes at the first turn: a run killed before that (mid
    // SessionStart hook, task 2353) left an init in our log or a run row in hq, and no conversation. A --resume
    // there ends at once ("No conversation found") with every line sent to it: a new conversation in the same session id.
    if (this.spec.resume && this.spec.provider !== 'codex' && !findTranscript(this.spec.sessionId, this.transcriptAt())) {
      this.spec.resume = false;
      this.freshNote = 'no transcript to resume: a new conversation';
    }
    await this.failOpenDeliveries({ written: 'host restarted', delivered: 'host restarted', started: 'host restarted' });
  }

  /**
   * His `now` (stopIfSafe): mid-tool, stop the turn first when every running tool is safe to cut (safe-tools.ts), so
   * the line is read within a second. With no tool running nothing is cut (it would cut his worker's answer). A tool that is not safe runs to its end; the CLI takes a `now` line right after
   * the running tool, before the next step, and the reply says which tool that is, for the bubble.
   */
  private async sendNow(msgId: string, text: string, retry: boolean): Promise<SendReply> {
    // Mid-text, the line waits for the block to close (seconds), so it never cuts what he is reading; then as below.
    if (this.writing && !retry && !this.deliveries.has(msgId)) await this.blockEnd(this.o.nowHoldMs ?? NOW_HOLD_MS);
    const known = this.deliveries.get(msgId);
    if (!this.turnOpen || retry || known) return this.send(msgId, text, 'now', retry);
    const running = [...this.activeTools.values()];
    // No tool running (the model is writing): nothing for us to stop. The CLI itself may end the turn for a `now` line
    // (rotem 21/10, mid-thinking); send() marks that end as cut.
    if (!running.length) return this.send(msgId, text, 'now', retry);
    const blocking = running.filter((t) => !safeToInterrupt(t));
    if (!blocking.length) {
      try {
        await this.interrupt();
      } catch (e) {
        // The line still goes in, after the running step: late, never lost (journal: the unit's stderr).
        process.stderr.write(`shift-host: interrupt before ${msgId} failed: ${(e as Error).message}\n`);
      }
      return this.send(msgId, text, 'now', retry);
    }
    return { ...this.send(msgId, text, 'now', retry), ...this.waitingOn(blocking) };
  }

  /** A line sent while tools run goes in after them: the oldest one is what it waits for (his bubble says so). */
  private waitingOn(tools = [...this.activeTools.values()]): Pick<SendReply, 'waitingOn'> {
    if (!this.turnOpen || !tools.length) return {};
    const first = tools.reduce((a, b) => (a.since <= b.since ? a : b));
    const command = first.name === 'Bash' ? (first.input as { command?: unknown } | undefined)?.command : undefined;
    return { waitingOn: { tool: first.name, ...(typeof command === 'string' ? { command } : {}), since: first.since } };
  }

  /** Every line but his stop: it joins the turn after the running tools, and the reply says which tool that is. */
  private sendAfterTools(msgId: string, text: string, priority: 'now' | 'next' | 'later', retry: boolean): SendReply {
    const known = this.deliveries.has(msgId);
    const r = this.send(msgId, text, priority, retry);
    return known && !retry ? r : { ...r, ...this.waitingOn() };
  }

  private send(msgId: string, text: string, priority: 'now' | 'next' | 'later', retry: boolean): SendReply {
    const existing = this.deliveries.get(msgId);
    // retry only re-sends what never got accepted; anything accepted stays single.
    if (existing && !(retry && (existing.state === 'written' || existing.state === 'failed'))) return { ...existing };
    if (!this.claude || this.claude.exited) throw new HostError('not_running', 'claude is not running');
    // Still mid-text (a worker's `now`, or his past the hold): `next`, read at the next step or when the turn ends,
    // never by cutting the text.
    const wire = priority === 'now' && this.writing ? 'next' : priority;
    // The CLI takes a `now` line by ending the open turn (error_during_execution): that end is ours.
    // Codex reads it inside the turn and ends nothing, so an error there is a real one.
    if (wire === 'now' && this.spec.provider !== 'codex' && this.turnOpen) this.nowLines.add(msgId);
    // Claude skips a line whose uuid already opened a turn: had it read this one without our knowing (the transcript could
    // not be read, or was written late), it is not answered twice. Any other retry is a new line.
    const uuid = this.claude.sendUser(text, wire, existing?.resend && this.spec.provider !== 'codex' ? existing.uuid : undefined);
    if (existing) { this.byUuid.delete(existing.uuid); this.deliveries.delete(msgId); }
    this.deliveries.set(msgId, { uuid, state: 'written', text, resend: existing?.uuid === uuid });
    this.byUuid.set(uuid, msgId);
    this.record({ t: 'delivery', msgId, uuid, state: 'written', text }, true);
    return { uuid, state: 'written' };
  }

  // ------------------------------------------------------------ log + fan-out

  private record(f: FrameInput, durable = false): LoggedFrame {
    const frame = this.log.append(f, durable);
    const c = this.client;
    if (c) {
      if (c.live) this.write(c, frame);
      else if (c.buffer.length < MAX_CLIENT_BUFFER) c.buffer.push(frame);
      else { c.sock.destroy(); this.client = null; }   // it resumes with `since`
    }
    return frame;
  }

  private sendLive(f: HostToHq): void {
    const c = this.client;
    if (c?.live) this.write(c, f);
  }

  private write(c: Client, f: HostToHq): boolean {
    if (c.sock.destroyed) return false;
    return c.sock.write(encodeFrame(f));
  }

  info(): HostInfo {
    return {
      shift: this.spec.shift, identity: this.spec.identity, sessionId: this.spec.sessionId, cwd: this.spec.cwd,
      logId: this.log.logId, lastSeq: this.log.lastSeq, hostPid: process.pid,
      claudePid: this.claude?.pid ?? null, claudeProcStart: this.claude?.procStart ?? null,
      claudeVersion: this.claudeVersion, startedAt: this.startedAt, state: this.state,
      lastEventAt: this.lastEventAt, activeTools: [...this.activeTools.keys()],
    };
  }

  private writeHostJson(): void {
    const p = join(this.dir, 'host.json');
    try {
      writeFileSync(`${p}.tmp`, JSON.stringify({ ...this.info(), socketPath: this.socketPath }, null, 2));
      renameSync(`${p}.tmp`, p);
    } catch { /* best effort */ }
  }

  // ------------------------------------------------------------ socket server

  private listen(): Promise<void> {
    if (existsSync(this.socketPath)) { try { unlinkSync(this.socketPath); } catch { /* ignore */ } }
    this.server = createServer((sock) => this.onConnection(sock));
    return new Promise((res, rej) => {
      this.server!.once('error', rej);
      this.server!.listen(this.socketPath, () => {
        try { chmodSync(this.socketPath, 0o600); } catch { /* ignore */ }
        res();
      });
    });
  }

  private onConnection(sock: Socket): void {
    this.sockets.add(sock);
    sock.on('close', () => this.sockets.delete(sock));
    let me: Client | null = null;
    const fail = (code: ErrorCode, message: string, re?: string, fatal = false): void => {
      if (!sock.destroyed) sock.write(encodeFrame({ t: 'error', re, code, message, fatal }));
      if (fatal) sock.end();
    };
    const split = new LineSplitter((line) => {
      let f: HqToHost;
      try { f = decodeHqFrame(line); } catch (e) {
        const pe = e instanceof ProtocolError ? e : new ProtocolError(String(e));
        let re: string | undefined;
        try { const id = (JSON.parse(line) as { id?: unknown }).id; if (typeof id === 'string') re = id; } catch { /* no id */ }
        fail(pe.code, pe.message, re, pe.code === 'version');
        return;
      }
      if (f.t === 'hello') { me = this.takeOver(sock, f); return; }
      if (!me || this.client !== me) { fail('bad_frame', 'send hello first', 'id' in f ? f.id : undefined); return; }
      void this.handle(me, f);
    }, undefined, () => fail('bad_frame', 'line too long'));
    sock.on('data', (d) => { try { split.push(d); } catch { /* reported via fail */ } });
    sock.on('error', () => { /* client vanished */ });
    sock.on('close', () => { if (this.client && this.client.sock === sock) this.client = null; });
  }

  private takeOver(sock: Socket, hello: Extract<HqToHost, { t: 'hello' }>): Client {
    const old = this.client;
    if (old && old.sock !== sock) {
      this.write(old, { t: 'error', code: 'superseded', message: `superseded by ${hello.client}`, fatal: true });
      old.sock.end();
    }
    const c: Client = { sock, live: false, buffer: [], name: hello.client };
    this.client = c;
    this.write(c, { t: 'hello', v: SHIFT_PROTOCOL_VERSION, info: this.info() });
    const since = hello.logId !== this.log.logId || hello.since > this.log.lastSeq ? 0 : hello.since;
    void this.replay(c, since);
    return c;
  }

  private async replay(c: Client, since: number): Promise<void> {
    const upto = this.log.lastSeq;
    let sent = since;
    const gone = (): boolean => this.client !== c || c.sock.destroyed;
    for await (const f of this.log.readRange(since, upto)) {
      if (gone()) return;    // returning from for-await closes the read stream
      if (!this.write(c, f)) {
        await new Promise<void>((r) => {
          const done = (): void => { c.sock.off('drain', done); c.sock.off('close', done); r(); };
          c.sock.once('drain', done); c.sock.once('close', done);
        });
      }
      sent = f.seq;
    }
    if (this.client !== c) return;
    for (const f of c.buffer) if (!('seq' in f) || (f as LoggedFrame).seq > sent) this.write(c, f);
    c.buffer = [];
    c.live = true;
    this.write(c, { t: 'live', lastSeq: this.log.lastSeq });
  }

  private reply(c: Client, re: string, data?: unknown): void { this.write(c, { t: 'reply', re, ok: true, data }); }
  private replyErr(c: Client, re: string, code: ErrorCode, error: string): void {
    this.write(c, { t: 'reply', re, ok: false, code, error });
  }

  private async handle(c: Client, f: Exclude<HqToHost, { t: 'hello' }>): Promise<void> {
    try {
      switch (f.t) {
        case 'send': this.reply(c, f.id, f.stopIfSafe === true && f.priority === 'now'
          ? await this.sendNow(f.msgId, f.text, f.retry === true)
          : this.sendAfterTools(f.msgId, f.text, f.priority, f.retry === true)); return;
        case 'interrupt': this.reply(c, f.id, await this.interrupt()); return;
        case 'usage': this.reply(c, f.id, toUsageReply(await this.need().usage())); return;
        case 'context': this.reply(c, f.id, toContextReply(await this.need().contextUsage())); return;
        case 'status': this.reply(c, f.id, this.info()); return;
        case 'ping': this.reply(c, f.id, { pong: Date.now() }); return;
        case 'spool_read': {
          const r = this.spool.read(f.cursor, f.max);
          this.write(c, { t: 'spool', re: f.id, ...r });
          return;
        }
        case 'spool_ack': this.spool.ack(f.cursor); this.reply(c, f.id); return;
        case 'stop':
          this.reply(c, f.id, { stopping: true });
          this.record({ t: 'lifecycle', state: this.state, note: `stop requested: ${f.reason}` }, true);
          void this.stop(f.graceMs ?? 5000);
          return;
      }
    } catch (e) {
      const he = e instanceof HostError ? e : null;
      this.replyErr(c, f.id, he?.code ?? (String(e).includes('timed out') ? 'timeout' : 'internal'), (e as Error).message);
    }
  }

  private blockEnded(): void {
    this.writing = false;
    for (const f of this.onBlockEnd.splice(0)) f();
  }

  /** Resolves when the text block being written closes, or after [ms] at most. */
  private blockEnd(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.onBlockEnd.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  /** Every interrupt hq or the host asks for goes through here, so the turn's end reads as cut, not failed. */
  private interrupt(): Promise<unknown> {
    const c = this.need();
    if (this.turnOpen) this.cutAsked = true;
    return c.interrupt();
  }

  private need(): WorkerProcess {
    if (!this.claude || this.claude.exited) throw new HostError('not_running', 'claude is not running');
    return this.claude;
  }

  // ------------------------------------------------------------ lock

  /** One host per shift: host.lock holds pid + procStart; a stale lock is taken over. */
  private acquireLock(): void {
    try {
      const fd = openSync(this.lockPath, 'wx', 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, procStart: procStartOf(process.pid) }));
      closeSync(fd);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let held: { pid?: number; procStart?: string | null } = {};
    try { held = JSON.parse(readFileSync(this.lockPath, 'utf8')); } catch { /* corrupt = stale */ }
    if (held.pid && held.pid !== process.pid && procStartOf(held.pid) !== null && procStartOf(held.pid) === held.procStart) {
      throw new Error(`shift ${this.spec.shift} is held by host pid ${held.pid}`);
    }
    unlinkSync(this.lockPath);
    this.acquireLock();
  }

  private releaseLock(): void {
    try {
      const held = JSON.parse(readFileSync(this.lockPath, 'utf8')) as { pid?: number };
      if (held.pid === process.pid) unlinkSync(this.lockPath);
    } catch { /* gone */ }
  }

  // ------------------------------------------------------------ shutdown

  async stop(graceMs = 5000): Promise<void> {
    this.closing = true;
    if (this.claude && !this.claude.exited) { await this.claude.stop(graceMs); return; }
    if (this.exitDone) await this.exitDone;
    await this.shutdown(0);
  }

  private shutDown = false;
  async shutdown(code: number): Promise<void> {
    if (this.shutDown) return;
    this.shutDown = true;
    if (this.exitDone) await this.exitDone;   // the exited frame is written before the log closes
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    await this.company?.stop();
    this.spool.close();
    this.log.close();
    this.writeHostJson();
    try { unlinkSync(this.socketPath); } catch { /* gone */ }
    this.client?.sock.end();
    await new Promise<void>((r) => {
      if (!this.server) { r(); return; }
      const t = setTimeout(r, 2000);
      this.server.close(() => { clearTimeout(t); r(); });
      setTimeout(() => { for (const s of this.sockets) s.destroy(); }, 200).unref();
    });
    this.releaseLock();
    this.o.onExit?.(code);
  }
}

export function socketAnswers(path: string, ms = 500): Promise<boolean> {
  if (!existsSync(path)) return Promise.resolve(false);
  return new Promise((res) => {
    const s = createConnection(path);
    const t = setTimeout(() => { s.destroy(); res(false); }, ms);
    s.once('connect', () => { clearTimeout(t); s.destroy(); res(true); });
    s.once('error', () => { clearTimeout(t); res(false); });
  });
}

class HostError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) { super(message); this.code = code; }
}
