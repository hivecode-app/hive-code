// The probes' ssh: one shared connection per server (ControlMaster), so a probe's round is a session on it and not a new TCP
// connection, key exchange and login (~15 a minute on one master, each ~1.5s against ~0.25s on a shared one).
// ssh keeps it itself: the first command opens it, it closes PERSIST_S after the last. What must not get worse is what a probe sees:
// - More sessions at once than the server takes (sshd's MaxSessions, 10): ssh opens a connection of its own for the rest.
// - A connection that died or froze (the server rebooted, the path broke): ssh notices within ~15s (ServerAlive), and a command that
//   was on it, the one that opened it too, is run once more on a connection of its own, in what is left of its time.
// - A command with less than SHARE_MIN_MS has no time for that: it always runs on a connection of its own (the disks, a witness).
// - A socket left by a master that is gone: ssh replaces it.
// The engine's commands only read, so running one twice changes nothing. A company's own kind whose command changes something uses
// probeSshOnce (the kit's runSshOnce), which never runs it again.
//
// And every command ends on the server by itself, before ssh is killed here (bounded). Killing ssh closes the connection
// and nothing else: a remote `kubectl logs | awk` that gets no line never writes, so it never learns that nobody reads, and stayed
// (16 of them in 6 minutes on one master). One place for every kind, so a new probe's command has it too.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { q, runSsh, type SshRun } from './nodes.ts';

/** How long a connection stays after its last command: over a round of the probes that run every minute. */
const PERSIST_S = 120;
/** From this timeout up a command shares: 15s to notice a dead connection, and a whole read after it. */
const SHARE_MIN_MS = 45_000;
/** ServerAliveInterval × ServerAliveCountMax: a command that ssh gave up on after less than this never had a connection that froze. */
const ALIVE_MS = 10_000;
/** Under this much left of a command's time it isn't tried again. */
const RETRY_MIN_MS = 5_000;
/** A unix socket's path is capped at 108 bytes, and ssh adds 17 while it makes one. */
const SOCKET_MAX = 90;

/** Where the sockets are. null: every command on a connection of its own (hq sets it at start; a test doesn't). */
let dir: string | null = null;
export function setProbeSshDir(stateDir: string | null): void {
  dir = null;
  if (!stateDir) return;
  const d = join(stateDir, 'pssh');
  try { mkdirSync(d, { recursive: true, mode: 0o700 }); dir = d; } catch { /* no sharing */ }
}

/** ssh's options that take a value, in the next argument or right after the letter. */
const VALUED = 'BbcDEeFIiJLlmopR';
/** ssh's options without one. The rest (`-N`, `-W`, `-S`, `-M`, `-O`) are no command on a connection of ours: left alone. */
const FLAGS = '46AaCgKknqTtvXxYy';

/** Where the host is in ssh's command line: the first argument that is not an option or its value. -1 when there is none. */
function hostAt(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return i + 1 < args.length ? i + 1 : -1;
    if (!a.startsWith('-')) return i;
    for (let j = 1; j < a.length; j++) {
      if (VALUED.includes(a[j]!)) { if (j === a.length - 1) i++; break; }
      if (!FLAGS.includes(a[j]!)) return -1;
    }
  }
  return -1;
}

/** The socket of a command's connection: by host, key and options, so two that log in differently don't share one. */
export function socketOf(args: string[]): string | null {
  const host = dir ? hostAt(args) : -1;
  if (host < 0) return null;
  const login = args.slice(0, host + 1).join('\0');
  const p = join(dir!, createHash('sha256').update(login).digest('hex').slice(0, 12));
  return p.length <= SOCKET_MAX ? p : null;
}

const failedOnSsh = (e: unknown): boolean => (e as { code?: unknown }).code === 255;

/** runSsh on the server's shared connection. `run` is for tests. */
export const sharedSsh = (run: SshRun): SshRun => async (args, input, timeoutMs = 60_000) => {
  const sock = timeoutMs >= SHARE_MIN_MS ? socketOf(args) : null;
  if (!sock) return run(args, input, timeoutMs);
  const had = existsSync(sock), t0 = Date.now();
  try {
    return await run(['-o', 'ControlMaster=auto', '-o', `ControlPath=${sock}`, '-o', `ControlPersist=${PERSIST_S}`,
      '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', ...args], input, timeoutMs);
  } catch (e) {
    const left = timeoutMs - (Date.now() - t0);
    // 255 is ssh's own failure. A new connection that was refused at once is not asked twice.
    if (!(had || Date.now() - t0 >= ALIVE_MS) || !failedOnSsh(e) || left < RETRY_MIN_MS) throw e;
    return run(args, input, left);
  }
};

/** How long a command may run on the server, of the `timeoutMs` ssh has here: 5s less (a fifth of a short one), for the connection
 *  before it and the answer after it. */
export const remoteSeconds = (timeoutMs: number): number => Math.max(1, Math.floor((timeoutMs - Math.min(5_000, timeoutMs / 5)) / 1000));

/** The lines of a script that clean up when it ends, also when its time is up. `timeout` sends TERM to the shell and then to its whole
 *  group, and sh runs nothing on EXIT when a signal ends it. So TERM ends the script itself, and from there another TERM is ignored: it
 *  would end the cleanup in the middle, or start the exit over without it. No single quote in `cleanup`. */
export const cleanupOnEnd = (cleanup: string): string => `trap 'trap "" TERM; exit 143' TERM\ntrap 'trap "" TERM; ${cleanup}' EXIT`;

/** `cmd` under `timeout` on the server: TERM to everything it started there (the whole pipe: `timeout` leads their process group), so a
 *  script's own cleanup runs (cleanupOnEnd), and KILL a second later if the shell itself didn't end. A process in the pipe that ignores TERM (kubectl and
 *  awk don't) would stay. In the login shell, as ssh would have run it. A server with no `timeout`, or one without `-k` (macOS, BSD, an
 *  old busybox), runs the command as ssh alone would. One too busy to answer that check (124, 137) has it. All of it inside `sh`, since the login shell may be fish or csh. */
export const boundedCommand = (cmd: string, seconds: number): string =>
  `sh -c ${q('s=${SHELL:-sh}; timeout -k 1 5 true >/dev/null 2>&1 </dev/null; case $? in 0|124|137) exec timeout -k 1 "$1" "$s" -c "$2";; esac; exec "$s" -c "$2"')} sh ${seconds} ${q(cmd)}`;

/** runSsh whose command ends by itself on the server when its time is up. Each run by its own time: a second one (sharedSsh) has less. */
export const bounded = (run: SshRun): SshRun => async (args, input, timeoutMs = 60_000) => {
  const host = hostAt(args), cmd = args.slice(host + 1).join(' ');
  if (host < 0 || !cmd) return run(args, input, timeoutMs);
  const seconds = remoteSeconds(timeoutMs), t0 = Date.now();
  try { return await run([...args.slice(0, host + 1), boundedCommand(cmd, seconds)], input, timeoutMs); } catch (e) {
    const { code, message } = e as Error & { code?: unknown };
    // 124: it ended on TERM; 137 on KILL, or 255 from OpenSSH, whose server reports a signal and no code. Sooner than its time it is a
    // `timeout` of the command's own, or ssh's own failure.
    if ((code !== 124 && code !== 137 && code !== 255) || Date.now() - t0 < seconds * 1000 - 50) throw e;
    if (code === 255) throw Object.assign(new Error(`אין תשובה תוך ${seconds} שניות: ${message}`), { code: 137 });  // ended there or cut off: not asked again
    const said = /^ssh exit \d+$/.test(message) ? '' : `: ${message}`;
    throw Object.assign(new Error(`אין תשובה תוך ${seconds} שניות, והפקודה נעצרה על השרת${said}`), { code });
  }
};

export const probeSsh: SshRun = sharedSsh(bounded(runSsh));
/** For a command that changes something: bounded, on a connection of its own, and never run a second time. */
export const probeSshOnce: SshRun = bounded(runSsh);
