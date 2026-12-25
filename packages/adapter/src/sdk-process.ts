// Spike (docs/decisions/0002-claude-agent-sdk.md): a shift through @anthropic-ai/claude-agent-sdk, with the surface shift-host uses.
// The SDK spawns the same `claude` binary; the MCP server and the PreToolUse hook run in this process.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createSdkMcpServer, query, type Options, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { EngineEvent, Priority } from '@company/shared';
import { procStartOf, type ClaudeProcessHandlers } from './claude-process.ts';
import { resolveClaudeBin } from './binary.ts';
import { newUuid } from './ids.ts';
import { normalize, type StreamState } from './normalize.ts';
import { buildEnv, PRE_TOOL_USE_MATCHER, type InProcess, type ShiftSpec } from './spec.ts';
import type { WorkerProcess } from './worker-process.ts';

/** query() takes its input as an AsyncIterable: sendUser pushes, the SDK pulls. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  push(m: SDKUserMessage): void { this.items.push(m); this.wake?.(); }
  end(): void { this.ended = true; this.wake?.(); }
  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.ended) return;
      await new Promise<void>((r) => { this.wake = r; });
      this.wake = null;
    }
  }
}

/** createSdkMcpServer wants zod schemas; ours are JSON Schema, so its low-level server forwards to the company handler as is. */
function bridge(name: string, handle: InProcess['mcp'][string]): ReturnType<typeof createSdkMcpServer> {
  const cfg = createSdkMcpServer({ name });
  const low = cfg.instance.server as any;
  low.registerCapabilities({ tools: {} });
  let id = 0;
  for (const method of ['tools/list', 'tools/call']) {
    low._requestHandlers.set(method, async (req: { params?: unknown }) => {
      const reply = JSON.parse((await handle(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: req.params ?? {} })))!);
      if (reply.error) throw new Error(reply.error.message);
      return reply.result;
    });
  }
  return cfg;
}

export function sdkOptions(spec: ShiftSpec, inproc: InProcess): Options {
  return {
    cwd: spec.cwd,
    env: buildEnv(spec),
    pathToClaudeCodeExecutable: spec.claudeBin ?? resolveClaudeBin(),
    ...(spec.resume ? { resume: spec.sessionId } : { sessionId: spec.sessionId }),
    settingSources: ['project', 'local'],
    settings: spec.settingsFile,
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    disallowedTools: ['AskUserQuestion'],
    strictMcpConfig: true,
    includePartialMessages: true,
    systemPrompt: { type: 'preset', preset: 'claude_code',
      ...(spec.appendSystemPromptFile ? { append: readFileSync(spec.appendSystemPromptFile, 'utf8') } : {}) },
    mcpServers: {
      ...(spec.mcpConfigFile ? JSON.parse(readFileSync(spec.mcpConfigFile, 'utf8')).mcpServers : {}),
      ...Object.fromEntries(Object.entries(inproc.mcp).map(([n, h]) => [n, bridge(n, h)])),
    },
    hooks: { PreToolUse: [{ matcher: PRE_TOOL_USE_MATCHER, timeout: 10, hooks: [(input) => inproc.preToolUse(input)] }] },
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort as Options['effort'] } : {}),
    extraArgs: { 'replay-user-messages': null },
  };
}

export class SdkProcess implements WorkerProcess {
  pid = -1;
  procStart: string | null = null;
  exited = false;
  stderrTail = '';
  private child: ChildProcess | null = null;
  private spawnError: string | null = null;
  private sawInit = false;
  private readonly inbox = new Inbox();
  private readonly q: Query;
  private readonly stream: StreamState = {};
  private readonly h: ClaudeProcessHandlers;
  private readonly exitPromise: Promise<void>;

  get failureReason(): string | null {
    if (this.spawnError) return 'spawn_failed';
    if (!this.sawInit && /Session ID \S+ is already in use/i.test(this.stderrTail)) return 'session_id_in_use';
    return null;
  }

  constructor(spec: ShiftSpec, handlers: ClaudeProcessHandlers = {}, inproc: InProcess) {
    this.h = handlers;
    this.q = query({ prompt: this.inbox, options: { ...sdkOptions(spec, inproc),
      // Our own spawn: a process group to kill, and the pid, which the SDK does not expose.
      spawnClaudeCodeProcess: (o) => {
        const c = spawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, signal: o.signal });
        c.stderr.on('data', (d: Buffer) => { this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-65536); });
        c.on('error', (e) => { this.stderrTail += `\n[spawn] ${e.message}`; if (!c.pid) this.spawnError = e.message; });
        this.child = c; this.pid = c.pid ?? -1; this.procStart = c.pid ? procStartOf(c.pid) : null;
        return c;
      } } });
    this.exitPromise = this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const m of this.q) this.onMessage(m);
    } catch (e) { this.stderrTail += `\n[sdk] ${(e as Error).message}`; }
    const c = this.child;
    if (c && c.exitCode === null && c.signalCode === null && !this.spawnError) {
      await Promise.race([new Promise((r) => c.once('exit', r)), new Promise((r) => setTimeout(r, 3000))]);
      this.killGroup('SIGKILL');
    }
    this.exited = true;
    this.h.onExit?.(c?.exitCode ?? null, c?.signalCode ?? null);
  }

  private onMessage(m: unknown): void {
    this.h.onRaw?.(m);
    const n = normalize(m as Record<string, unknown>, this.stream);
    if (n.lifecycle) this.h.onLifecycle?.(n.lifecycle);
    for (const ev of n.events as EngineEvent[]) {
      if (ev.kind === 'init') this.sawInit = true;
      this.h.onEvent?.(ev);
    }
  }

  sendUser(text: string, priority: Priority = 'next', uuid: string = newUuid()): string {
    if (this.exited || this.spawnError || (this.child && this.child.exitCode !== null)) throw new Error('claude stdin closed');
    this.inbox.push({ type: 'user', uuid: uuid as SDKUserMessage['uuid'], priority, parent_tool_use_id: null, message: { role: 'user', content: text } });
    return uuid;
  }

  interrupt(): Promise<unknown> { return this.q.interrupt(); }
  usage(): Promise<any> { return this.q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(); }
  contextUsage(): Promise<any> { return this.q.getContextUsage(); }

  private killGroup(sig: NodeJS.Signals): void {
    if (this.pid <= 0) return;
    try { process.kill(-this.pid, sig); } catch { /* gone */ }
  }

  async stop(graceMs = 5000): Promise<void> {
    if (this.exited) return;
    this.inbox.end();
    const race = (ms: number) => Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, ms).unref())]);
    await race(graceMs);
    if (this.exited) return;
    this.killGroup('SIGTERM');
    await race(3000);
    if (!this.exited) this.killGroup('SIGKILL');
    await race(2000);
  }
}
