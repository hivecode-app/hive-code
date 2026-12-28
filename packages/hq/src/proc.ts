import { readdirSync, readFileSync } from 'node:fs';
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

/**
 * The machine's memory, beyond MemAvailable (task 1547): swap, and memory PSI. A part that can't be read is left out, never 0.
 * `psiSome10` is the machine's stall without what a cgroup does to itself at its own ceiling (machinePsi); `psiRawSome10` is
 * /proc/pressure/memory as is, and `psiLocal` the cgroups left out, when any were.
 */
export interface MemInfo { totalMb: number; availableMb: number; swapTotalMb?: number; swapFreeMb?: number; psiSome10?: number; psiRawSome10?: number; psiLocal?: string[] }

export function memInfoMb(): MemInfo {
  const txt = readFileSync('/proc/meminfo', 'utf8');
  const get = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(txt)?.[1] ?? 0) / 1024;
  const swapTotal = /^SwapTotal:\s+(\d+)/m.exec(txt), swapFree = /^SwapFree:\s+(\d+)/m.exec(txt);
  const raw = memPsiSome10();
  const m = raw != null ? cachedMachinePsi(raw) : null;
  return {
    totalMb: get('MemTotal'), availableMb: get('MemAvailable'),
    ...(swapTotal && swapFree ? { swapTotalMb: Number(swapTotal[1]) / 1024, swapFreeMb: Number(swapFree[1]) / 1024 } : {}),
    ...(raw != null && m ? { psiSome10: m.psi, ...(m.local.length ? { psiRawSome10: raw, psiLocal: m.local } : {}) } : {}),
  };
}

/** A cgroup of the tree, as machinePsi needs it: its own memory stall, and whether it is at its own ceiling. */
export interface CgroupPsi { path: string; avg10: number; confined: boolean }

/** Under this much stall the tree is not read: nothing to explain, and /proc/pressure/memory is the answer. */
const PSI_WALK_MIN = 1;
/** At its own memory.high or memory.max: memory.current at 90% of it or more. */
const CONFINED_AT = 0.9;

/**
 * Task 1605 (08/11): a shift at its own MemoryHigh (a Go compile of bridge, 4.9GB, in a shift capped at 4G) was throttled by
 * the kernel for 33 minutes. That throttling is memory stall, and the kernel counts it in /proc/pressure/memory too: the
 * machine read 72% with 8GB free, and every task held back. A cgroup stalling at its own ceiling slows itself, not the machine.
 * So the machine's stall is that of the cgroups that are not at a ceiling of their own (leaves of the tree, hq among them),
 * summed (their stalls overlap, so the sum errs toward pressure) and never more than the raw figure. With no cgroup at its
 * ceiling, the raw figure as is: the stall is the machine's. Only a unit (a `.service`, a `.scope`) can be at a ceiling of
 * its own: a `.slice` groups others, and at its ceiling (every shift together at app-shifts.slice's 65%) it is the machine
 * running out, so it is walked into and its shifts count.
 */
export function machinePsi(raw: number, cgroups: CgroupPsi[]): { psi: number; local: string[] } {
  const local = cgroups.filter((c) => c.confined).map((c) => c.path);
  if (!local.length) return { psi: raw, local };
  const rest = cgroups.filter((c) => !c.confined).reduce((n, c) => n + c.avg10, 0);
  return { psi: Math.round(Math.min(raw, rest) * 100) / 100, local };
}

type Fs = { read: (p: string) => string; dirs: (p: string) => string[] };
const realFs: Fs = {
  read: (p) => readFileSync(p, 'utf8'),
  dirs: (p) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name),
};

/**
 * The leaves of the cgroup tree (and the cgroups at a ceiling of their own, whose children are theirs), for machinePsi. A
 * cgroup with no memory.pressure (no memory controller there) is skipped, an unreadable tree is empty.
 */
export function readCgroupPsi(root = '/sys/fs/cgroup', fs: Fs = realFs): CgroupPsi[] {
  const out: CgroupPsi[] = [];
  const num = (p: string): number | null => { try { const v = fs.read(p).trim(); return /^\d+$/.test(v) ? Number(v) : null; } catch { return null; } };
  const walk = (rel: string, depth: number) => {
    const dir = rel ? `${root}/${rel}` : root;
    let kids: string[] = [];
    try { kids = fs.dirs(dir); } catch { return; }
    if (rel) {
      let avg10: number | null = null;
      try { const m = /^some avg10=([\d.]+)/m.exec(fs.read(`${dir}/memory.pressure`)); avg10 = m ? Number(m[1]) : null; } catch { /* no memory controller */ }
      const limits = [num(`${dir}/memory.high`), num(`${dir}/memory.max`)].filter((x): x is number => x != null && x > 0);
      const cur = limits.length ? num(`${dir}/memory.current`) : null;
      const confined = !rel.endsWith('.slice') && cur != null && cur >= Math.min(...limits) * CONFINED_AT;
      if (avg10 != null && (confined || !kids.length || depth >= 12)) { out.push({ path: rel, avg10, confined }); return; }
    }
    for (const k of kids) walk(rel ? `${rel}/${k}` : k, depth + 1);
  };
  walk('', 0);
  return out;
}

/**
 * slots() reads memory several times a sweep, and the board too: the tree is walked at most every PSI_CACHE_MS, and only
 * when there is stall. What is kept is the tree, not the answer: the raw figure is new on every call.
 */
const PSI_CACHE_MS = 5_000;
let psiCache: { at: number; tree: CgroupPsi[] } | null = null;
export function cachedMachinePsi(raw: number, now = Date.now(), read: () => CgroupPsi[] = () => readCgroupPsi()): { psi: number; local: string[] } {
  if (raw < PSI_WALK_MIN) return { psi: raw, local: [] };
  if (!psiCache || now - psiCache.at >= PSI_CACHE_MS || now < psiCache.at) {
    let tree: CgroupPsi[] = [];
    try { tree = read(); } catch { /* unreadable: the raw figure */ }
    psiCache = { at: now, tree };
  }
  return machinePsi(raw, psiCache.tree);
}
/** Tests: the next call reads the tree. */
export function resetPsiCache(): void { psiCache = null; }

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
