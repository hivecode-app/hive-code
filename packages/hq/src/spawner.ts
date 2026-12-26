// hq's commands (gh, git, ssh, ps, df, systemctl, …) run in a small child, not forked from hq itself (task 2287). Node
// forks the whole process for every execFile and waits on the event loop until the child has exec'd: in hq, hundreds
// of MB on a machine deep in swap, that wait was 30 to 140ms a command, and /api/tasks alone forks `gh` twice per repo
// (4.3s of a frozen loop for 25 repos). The child is a fresh node of ~40MB: its forks are cheap, and not on hq's loop.
//
// When the child is gone:
// - It never started (no `ready`): nothing it was sent ran, so those commands run from hq, as before.
// - It died with commands running: they are killed and fail, as a command killed by a timeout does. Running them again
//   could do twice what is not safe twice (`git worktree add`, a push). The child leads its own process group, and its
//   commands and everything they started are in it (task 2313): hq kills the group, so a command dies with the child
//   also when its pid never reached hq, and so do its children (git's hooks, ssh). A command that makes a group of
//   its own (`setsid`, `timeout`) leaves it: that one is killed by its pid, if it came.
// - The next command starts a new child. After MAX_CRASHES in CRASH_WINDOW_MS, or a child that cannot start,
//   every command runs from hq, and `onSpawnerDown` hears it once.
import { execFile as nodeExecFile, fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

export interface RunOpts { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; input?: string; killSignal?: NodeJS.Signals }
/** As execFile's error: `code` is the exit code (or a spawn error's code, e.g. ENOENT), with what it printed. */
export interface RunError extends Error { code?: number | string | null; signal?: string | null; killed?: boolean; cmd: string; stdout: string; stderr: string }
export type RunCallback = (err: RunError | null, stdout: string, stderr: string) => void;

/** Over the command's own timeout: the child answers by then even for a command it had to kill. */
const GRACE_MS = 10_000;
export const MAX_CRASHES = 3;
export const CRASH_WINDOW_MS = 60_000;

interface Pending { cb: RunCallback; cmd: string; args: string[]; opts: RunOpts; timer: NodeJS.Timeout | null; pid?: number }
/** One child and what it was sent: a child's exit fails only its own commands, never the next child's. */
interface Broker { proc: ChildProcess; pending: Map<number, Pending>; ready: boolean }

let childPath = join(import.meta.dirname, 'spawner-child.ts');
let current: Broker | null = null;
let seq = 0;
let disabled = false;
let crashes: number[] = [];
let downListener: (why: string) => void = () => {};

/** Tests and a stop: no child, every command runs from hq directly. */
export function setSpawnerEnabled(on: boolean): void {
  disabled = !on;
  crashes = [];
  if (!on) stopSpawner();
}

/** Tests: the child's script (a broken one is a child that never starts). */
export function setSpawnerChild(path?: string): void { childPath = path ?? join(import.meta.dirname, 'spawner-child.ts'); }

/** Told once when the spawner gives up and commands run from hq again (hq: an event, no fake quiet). */
export function onSpawnerDown(fn: (why: string) => void): void { downListener = fn; }

/** Tests: the child's pid, or null when there is none. */
export function spawnerPid(): number | null { return current?.proc.pid ?? null; }

/** Tests: the pids of the commands the child said it started, as hq holds them (what it kills if the child dies). */
export function spawnerCommandPids(): number[] {
  return [...(current?.pending.values() ?? [])].flatMap((p) => (p.pid ? [p.pid] : []));
}

export function stopSpawner(): void {
  const b = current;
  current = null;
  if (!b) return;
  b.proc.removeAllListeners('close');
  b.proc.kill();
  orphaned(b, 'spawner stopped');
}

function down(why: string): void {
  if (disabled) return;
  disabled = true;
  try { downListener(why); } catch { /* the listener's problem */ }
}

/** A child gone: what it never started runs from hq; what it was running is killed and fails. */
function orphaned(b: Broker, why: string): void {
  // The group outlives its leader while a member lives, and its id is not reused until then: no other process is hit.
  if (b.proc.pid) try { process.kill(-b.proc.pid, 'SIGKILL'); } catch { /* none left */ }
  for (const [id, p] of b.pending) {
    b.pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    if (!b.ready) { direct(p.cmd, p.args, p.opts, p.cb); continue; }
    // A command that left the group for one of its own (`setsid`, `timeout`) is not in it: by its pid, when that came.
    if (p.pid) try { process.kill(p.pid, 'SIGKILL'); } catch { /* already gone */ }
    p.cb(Object.assign(new Error(`${p.cmd}: ${why}`), { cmd: p.cmd, stdout: '', stderr: '', code: null, killed: true }), '', '');
  }
}

function hold(b: Broker): void {
  // Only while something waits on it: an idle child never keeps hq (or a test) alive.
  const ch = (b.proc as unknown as { channel?: { ref(): void; unref(): void } }).channel;
  if (b.pending.size) { b.proc.ref(); ch?.ref(); } else { b.proc.unref(); ch?.unref(); }
}

type Reply = { ready: true } | { id: number; pid: number } |
  { id: number; err: { message: string; code: number | string | null; signal: string | null; killed: boolean } | null; stdout: string; stderr: string };

function broker(): Broker | null {
  if (disabled) return null;
  if (current?.proc.connected) return current;
  let proc: ChildProcess;
  try {
    // No execArgv: hq's own flags (--inspect, --cpu-prof) are not the child's. detached: its own process group, which
    // its commands join (orphaned). It still exits with hq, when the IPC channel closes.
    proc = fork(childPath, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: [], detached: true });
  } catch (e) {
    down(`fork: ${(e as Error).message}`);
    return null;
  }
  const b: Broker = { proc, pending: new Map(), ready: false };
  proc.on('message', (m: Reply) => {
    if ('ready' in m) { b.ready = true; return; }
    const p = b.pending.get(m.id);
    if (!p) return;
    if ('pid' in m) { p.pid = m.pid; return; }
    b.pending.delete(m.id);
    if (p.timer) clearTimeout(p.timer);
    hold(b);
    p.cb(m.err ? Object.assign(new Error(m.err.message), m.err, { cmd: p.cmd, stdout: m.stdout, stderr: m.stderr }) : null, m.stdout, m.stderr);
  });
  proc.on('error', () => { /* exit follows */ });
  // `close`, not `exit`: after the IPC channel closed, so every message it sent (ready, a pid) was already read.
  proc.on('close', (code, signal) => {
    if (current === b) current = null;
    const why = `spawner exited (${signal ?? code})`;
    if (!b.ready) down(`the spawner never started: ${why}`);
    else {
      const now = Date.now();
      crashes = [...crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
      if (crashes.length >= MAX_CRASHES) down(`${crashes.length} exits in ${CRASH_WINDOW_MS / 1000}s: ${why}`);
    }
    orphaned(b, why);
  });
  current = b;
  hold(b);
  return b;
}

/** execFile, with the same callback, run by the spawner's child. Output is utf8 text. */
export function execFile(cmd: string, args: string[], opts: RunOpts, cb: RunCallback): void {
  const b = broker();
  if (!b) return direct(cmd, args, opts, cb);
  const id = ++seq;
  const timer = opts.timeout ? setTimeout(() => {
    const p = b.pending.get(id);
    if (!p) return;
    b.pending.delete(id);
    hold(b);
    if (p.pid) try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ }
    p.cb(Object.assign(new Error(`${cmd}: no answer from the spawner in ${opts.timeout! + GRACE_MS}ms`), { cmd, stdout: '', stderr: '', killed: true, code: null }), '', '');
  }, opts.timeout + GRACE_MS) : null;
  timer?.unref();
  b.pending.set(id, { cb, cmd, args, opts, timer });
  hold(b);
  // The env as hq has it now, as execFile would use.
  b.proc.send({ id, cmd, args, opts: { ...opts, env: opts.env ?? process.env } }, (e) => {
    if (!e) return;
    const p = b.pending.get(id);
    if (!p || p.pid) return;
    // Never reached the child: nothing ran.
    b.pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    hold(b);
    direct(cmd, args, opts, cb);
  });
}

/** The promise form: stdout and stderr, or a RunError. */
export function run(cmd: string, args: string[], opts: RunOpts = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((res, rej) => execFile(cmd, args, opts, (e, stdout, stderr) => (e ? rej(e) : res({ stdout, stderr }))));
}

function direct(cmd: string, args: string[], opts: RunOpts, cb: RunCallback): void {
  const { input, ...rest } = opts;
  const c = nodeExecFile(cmd, args, { ...rest, encoding: 'utf8' }, (e, stdout, stderr) =>
    cb(e ? Object.assign(e, { cmd, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }) as RunError : null, String(stdout ?? ''), String(stderr ?? '')));
  c.stdin?.on('error', () => {});
  c.stdin?.end(input ?? '');
}
