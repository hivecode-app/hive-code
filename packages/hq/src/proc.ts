import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { availableParallelism, loadavg } from 'node:os';

/** /proc/<pid>/stat field 22 (starttime). pid + procStart guards against pid reuse (B.5). */
export function procStart(pid: number): string | null {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = s.slice(s.lastIndexOf(')') + 2).split(' ');
    return rest[19] ?? null; // fields after comm start at #3; starttime is #22
  } catch {
    return null;
  }
}

/** The machine's memory, beyond MemAvailable (task 1547): swap, and memory PSI. A part that can't be read is left out, never 0. */
export interface MemInfo { totalMb: number; availableMb: number; swapTotalMb?: number; swapFreeMb?: number; psiSome10?: number }

export function memInfoMb(): MemInfo {
  const txt = readFileSync('/proc/meminfo', 'utf8');
  const get = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(txt)?.[1] ?? 0) / 1024;
  const swapTotal = /^SwapTotal:\s+(\d+)/m.exec(txt), swapFree = /^SwapFree:\s+(\d+)/m.exec(txt);
  const psi = memPsiSome10();
  return {
    totalMb: get('MemTotal'), availableMb: get('MemAvailable'),
    ...(swapTotal && swapFree ? { swapTotalMb: Number(swapTotal[1]) / 1024, swapFreeMb: Number(swapFree[1]) / 1024 } : {}),
    ...(psi != null ? { psiSome10: psi } : {}),
  };
}

/** `some avg10` of /proc/pressure/memory: the share of the last 10 seconds some task waited for memory. null = no PSI here. */
export function memPsiSome10(read: (p: string) => string = (p) => readFileSync(p, 'utf8')): number | null {
  try {
    const m = /^some avg10=([\d.]+)/m.exec(read('/proc/pressure/memory'));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** Load average over the last minute and the CPUs it is shared by (#224: load from outside the shifts counts too). */
export function loadInfo(): { load1: number; cpus: number } {
  return { load1: loadavg()[0] ?? 0, cpus: availableParallelism() };
}

/** The `cpu` line of /proc/stat, in jiffies: `idle` = idle + iowait, `total` = user … steal (guest is inside user already). */
export interface CpuTimes { idle: number; total: number }

export function parseCpuStat(text: string): CpuTimes | null {
  const m = /^cpu\s+(.+)$/m.exec(text);
  const f = m ? m[1]!.trim().split(/\s+/).slice(0, 8).map(Number) : [];
  if (f.length < 5 || !f.every(Number.isFinite)) return null;
  return { idle: f[3]! + f[4]!, total: f.reduce((n, x) => n + x, 0) };
}

export function readCpuTimes(read: (p: string) => string = (p) => readFileSync(p, 'utf8')): CpuTimes | null {
  try { return parseCpuStat(read('/proc/stat')); } catch { return null; }
}

/**
 * Task 2278: how much of a machine's CPU was idle over the last minute, from /proc/stat. Not loadavg: on ci-host (19/11) it read 7
 * on 8 cores with 55% idle, and it lags minutes behind. Not /proc/pressure/cpu: a cgroup held at its own CPUQuota counts as
 * stall there (8 loops at CPUQuota=200% took it from 45% to 80% with the machine half idle), and with CI and leases under a
 * quota that is the normal state. Steal counts as busy: those cycles are not ours to have.
 */
export class CpuMeter {
  private samples: { at: number; t: CpuTimes }[] = [];
  private windowMs: number;
  private minMs: number;
  constructor(windowMs = 60_000, minMs = 5_000) { this.windowMs = windowMs; this.minMs = minMs; }

  add(at: number, t: CpuTimes | null): void {
    if (!t) return;
    const last = this.samples[this.samples.length - 1];
    // A counter that went back (a reboot) or a clock that did: start over.
    if (last && (t.total < last.t.total || at < last.at)) this.samples = [];
    this.samples.push({ at, t });
  }

  /** Idle share (0–100) from the newest sample a window old (else the oldest one at least minMs old) to now; null = too little read. */
  idlePct(): number | null {
    const now = this.samples[this.samples.length - 1];
    if (!now) return null;
    let base: { at: number; t: CpuTimes } | undefined;
    for (const s of this.samples) if (now.at - s.at >= this.windowMs) base = s;
    base ??= this.samples.find((s) => now.at - s.at >= this.minMs);
    if (!base) return null;
    this.samples = this.samples.slice(this.samples.indexOf(base));
    const total = now.t.total - base.t.total;
    return total > 0 ? Math.round(((now.t.idle - base.t.idle) / total) * 1000) / 10 : null;
  }
}

/** Words of build and test tools that say what runs. Anything else on a command line may be a password, and is not shown. */
const SAFE_WORDS = new Set(['run', 'test', 'build', 'install', 'ci', 'exec', 'check', 'lint', 'analyze', 'compile', 'compose', 'up', 'pub', 'get', 'apk',
  'start', 'dev', 'serve', 'watch', 'pytest', 'jest', 'vitest', 'tsc', 'eslint', 'bundle', 'assemble', 'typecheck']);
const SCRIPT = /^[\w-]+(\.[\w-]+)*\.(m?[jt]s|cjs|tsx|py|sh|dart|jar|rb|php|snapshot)$/;

/**
 * A command as it may be shown to a person: the program, and after it only what is known not to hold a secret: a word of
 * SAFE_WORDS, the name of an npm script, the file name of a script, a program under node_modules. It stops at anything else.
 */
export function safeCommand(argv: string[]): string {
  const parts = argv.length === 1 ? argv[0]!.trim().split(/\s+/) : argv;
  const program = (parts[0] ?? '').split('/').pop()!.replace(/^-|:$/g, '');
  if (!/^[\w.+-]{1,40}$/.test(program)) return '';
  const out = [program];
  let rest = parts.slice(1);
  if (/^node(js)?$/.test(program)) while (/^--[a-z-]+(=.*)?$/.test(rest[0] ?? '') && !/^--(eval|print|env)/.test(rest[0]!)) rest = rest.slice(1);
  for (const a of rest.slice(0, 3)) {
    const base = a.split('/').pop()!;
    const script = /^(npm|pnpm|yarn|bun)$/.test(program) && out[1] === 'run' && out.length === 2 && /^[a-z][a-z:-]{0,30}$/.test(a);
    if (SAFE_WORDS.has(a) || script) out.push(a);
    else if (!a.includes('://') && base.length <= 60 && (SCRIPT.test(base) || (/(^|\/)node_modules\//.test(a) && /^[\w-]+$/.test(base)))) out.push(base);
    else break;
  }
  return out.join(' ');
}

/** Namespace for shift session ids (B.2): uuidv5(NS, `${identity}:${shift_no}`).
 *  Must equal adapter/src/ids.ts SHIFT_NAMESPACE — the shift-host derives the same id. */
export const SHIFT_NAMESPACE = 'b7c0a3e4-5d1f-5e2a-9c6b-1f0d2e3a4c5b';

export function uuidv5(name: string, namespace = SHIFT_NAMESPACE): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const h = createHash('sha1').update(ns).update(name, 'utf8').digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export function sessionIdFor(identity: string, shiftNo: number): string {
  return uuidv5(`${identity}:${shiftNo}`);
}
