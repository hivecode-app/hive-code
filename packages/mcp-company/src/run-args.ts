// company-run: the parts that need no process (args, and the systemd-run line), so a test can read them.

export interface RunArgs {
  cmd: string[];
  /** a lease `reserve` already gave; without it company-run waits for its own turn */
  lease?: string;
  /** the weight of the command (the hook and the project's scripts write it) */
  class?: string;
  machine?: string;
  /** where the waiting lines go: the command's own stderr may be a file or a pipe */
  statusFd?: number;
  /** when the terminal this runs in ends, in seconds since 1970 (the hook knows the limits of each engine) */
  until?: number;
  /** company-run's own, for the run that goes on without a terminal: the key it asks with, and the process that shows its output */
  detached?: string;
  follower?: number;
}

/** `[--class C] [--machine M] -- cmd args…`, or `--lease lease-N -- cmd args…` (also `--flag=value`). Returns the problem as a sentence when the line is not that. */
export function parseRunArgs(argv: string[]): RunArgs | string {
  const flags: Record<string, string> = {};
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') { i++; break; }
    const m = /^--(lease|class|machine|status-fd|until|detached|follower)(?:=(.*))?$/.exec(a);
    if (!m) return `דגל לא מוכר: ${a}`;
    flags[m[1]!] = m[2] ?? argv[++i] ?? '';
  }
  const cmd = argv.slice(i);
  const { lease, machine } = flags;
  if (lease !== undefined && !/^lease-\d+$/.test(lease)) return `--lease צריך להיות lease-N, ולא ${JSON.stringify(lease)}`;
  if (flags.class !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(flags.class)) return `--class צריך שם של מחלקה, ולא ${JSON.stringify(flags.class)}`;
  if (flags['status-fd'] !== undefined && !/^\d+$/.test(flags['status-fd'])) return '--status-fd צריך מספר';
  for (const f of ['until', 'follower'] as const) if (flags[f] !== undefined && !/^\d+$/.test(flags[f]!)) return `--${f} צריך מספר`;
  if (!cmd.length) return 'חסרה הפקודה אחרי --: company-run -- <הפקודה>';
  return { cmd, ...(lease ? { lease } : {}), ...(flags.class ? { class: flags.class } : {}), ...(machine ? { machine } : {}), ...(flags['status-fd'] ? { statusFd: Number(flags['status-fd']) } : {}),
    ...(flags.until ? { until: Number(flags.until) } : {}), ...(flags.detached ? { detached: flags.detached } : {}), ...(flags.follower ? { follower: Number(flags.follower) } : {}) };
}

/** In the environment of what company-run runs: a company-run inside it goes straight through, its place is already held. */
export const QUEUED = 'COMPANY_RUN_QUEUED';

/** cpuQuota: absent from an hq older than task 2278, and then the scope has a weight only. */
export interface ScopePlan { memoryMax: string; cpuWeight: number; cpuQuota?: string; remainingMs?: number }

export const unitOf = (lease: string) => `company-run-${lease}`;

/** The scope ends by itself when the lease's time does (plus a minute for company-run to stop it first), even if company-run is gone. */
const runtimeMax = (plan: ScopePlan): string[] => (plan.remainingMs && plan.remainingMs > 0 ? ['-p', `RuntimeMaxSec=${Math.ceil(plan.remainingMs / 1000) + 60}`] : []);

/** `GRADLE_OPTS` the project already set stay; the class adds its own to them. Other names are the class's. */
export function mergeEnv(base: NodeJS.ProcessEnv, add: Record<string, string>): NodeJS.ProcessEnv {
  const out = { ...base };
  for (const [k, v] of Object.entries(add)) out[k] = /_OPTS$/.test(k) && base[k] && !base[k]!.includes(v) ? `${base[k]} ${v}` : v;
  return out;
}

/**
 * Task 2588: a container the command starts outlives it (`docker run -d`, `compose up -d`), so company-run's own `docker`
 * (shim/, docker-labels.ts) goes first on the PATH and labels it with the lease, the task and the worker.
 */
export function runEnv(base: NodeJS.ProcessEnv, lease: string, task: number | null | undefined, shimDir: string): NodeJS.ProcessEnv {
  const path = (base.PATH ?? '').split(':').filter((d) => d && d !== shimDir);
  return { ...base, PATH: [shimDir, ...path].join(':'), COMPANY_RUN_LEASE: lease, [QUEUED]: '1', COMPANY_RUN_SHIM: shimDir, ...(task != null ? { COMPANY_RUN_TASK: String(task) } : {}) };
}

/** Under the shifts (Nice=5). An ssh from another machine starts at 0, and its build ran level with hq. Only up: a user cannot
 *  lower a nice, and systemd-run refuses to start when asked to. */
export const RUN_NICE = 10;

/** The command line of the scope: the ceiling of the class around the worker's command. No `--collect`: a scope the kernel
 *  stopped at its ceiling stays, so company-run can read why it ended, and removes it. No swap: with it a command went past its ceiling into the disk.
 *  nice: the one company-run has now. */
export function systemdRunArgs(lease: string, plan: ScopePlan, cmd: string[], nice = 0): string[] {
  return ['--user', '--scope', '--quiet', `--nice=${Math.max(RUN_NICE, nice)}`, `--unit=${unitOf(lease)}`, '-p', `MemoryMax=${plan.memoryMax}`, '-p', 'MemorySwapMax=0', '-p', `CPUWeight=${plan.cpuWeight}`, ...(plan.cpuQuota ? ['-p', `CPUQuota=${plan.cpuQuota}`] : []), ...runtimeMax(plan), '--', ...cmd];
}
