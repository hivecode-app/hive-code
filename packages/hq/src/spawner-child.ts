// The spawner's child (spawner.ts): runs hq's commands so that hq itself never forks. Small and long-lived; it exits
// with hq (its IPC channel closes).
import { execFile } from 'node:child_process';

interface Req { id: number; cmd: string; args: string[]; opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; input?: string; killSignal?: NodeJS.Signals } }

process.on('message', (r: Req) => {
  const { input, ...opts } = r.opts;
  let c;
  try {
    c = execFile(r.cmd, r.args, { ...opts, encoding: 'utf8' }, (e, stdout, stderr) => {
      const err = e ? { message: e.message, code: (e as { code?: unknown }).code ?? null, signal: (e as { signal?: unknown }).signal ?? null, killed: !!(e as { killed?: boolean }).killed } : null;
      process.send?.({ id: r.id, err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  } catch (e) {
    process.send?.({ id: r.id, err: { message: (e as Error).message, code: (e as { code?: unknown }).code ?? null, signal: null, killed: false }, stdout: '', stderr: '' });
    return;
  }
  if (c.pid) process.send?.({ id: r.id, pid: c.pid });
  c.stdin?.on('error', () => { /* the command closed its stdin early: its exit code tells */ });
  c.stdin?.end(input ?? '');
});
process.on('disconnect', () => process.exit(0));
// Up: from here on a command it was sent may have run (spawner.ts never runs those again).
process.send?.({ ready: true });
