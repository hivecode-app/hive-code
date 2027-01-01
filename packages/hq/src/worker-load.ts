// Why a worker's agent is slow to answer, asked when it does not (watchdog.ts). Measured on both engines: a command in the
// foreground does not delay the answer (Claude and Codex, tens of milliseconds), a cgroup short of memory or CPU does, by
// seconds. So a worker is given more time while its memory is throttled or its machine is loaded, and every restart
// records what there was.
import type { Hq } from './hq.ts';
import { heaviestRuns } from './heavy-run.ts';
import { isThrottled, readCgroup } from './memory-limit.ts';
import { LOCAL } from './nodes.ts';
import { safeCommand } from './proc.ts';
import { memPressure } from './scheduler.ts';
import type { ShiftRow } from './shifts.ts';

export type Slow = 'memory' | 'server';

export interface WorkerLoad {
  /** memory = its own memory is throttled; server = its machine is loaded, or stalls on memory; null = nothing explains it. */
  slow: Slow | null;
  load1?: number;
  cpus?: number;
  free_mb?: number;
  /** Part of the last 10 seconds the machine stood waiting for memory. */
  psi?: number;
  shift_mb?: number;
  shift_limit_mb?: number | null;
  shift_psi60?: number | null;
  /** What ran in it, the heaviest first, with no arguments that could hold a secret. */
  commands?: { command: string; mb: number }[];
  /** Its open tool calls, by what the agent said: known also when its processes are gone, or on a node. */
  tools: { tool: string; command?: string }[];
}

const COMMANDS = 3;
/** Reading the command line of a process that is throttled can itself wait for it. */
const READ_MS = 3_000;

const within = <T>(p: Promise<T>, otherwise: T): Promise<T> => new Promise((resolve) => {
  const t = setTimeout(() => resolve(otherwise), READ_MS);
  void p.catch(() => otherwise).then((v) => { clearTimeout(t); resolve(v); });
});

export async function workerLoad(hq: Hq, s: ShiftRow): Promise<WorkerLoad> {
  const tools = hq.shifts.runningTools(s);
  if (s.machine !== LOCAL) {
    const n = hq.nodes.get(s.machine);
    if (!n?.status?.up) return { slow: null, tools };
    const { load1, cpus, availableMb } = n.status;
    return { slow: load1 / cpus > n.def.maxLoad ? 'server' : null, load1, cpus, free_mb: Math.round(availableMb), tools };
  }
  const { load1, cpus } = hq.scheduler.loadInfo();
  const mem = hq.scheduler.memInfo();
  const dir = hq.memoryLimit.dirOf(s);
  const [own, runs] = dir ? await Promise.all([within(readCgroup(dir), null), within(heaviestRuns(dir, 0, COMMANDS), [])]) : [null, []];
  const busy = load1 / cpus > hq.cfg.capacity.maxLoad || memPressure(hq.cfg.capacity, mem).stalled;
  return {
    slow: own && isThrottled(own) ? 'memory' : busy ? 'server' : null,
    load1, cpus, free_mb: Math.round(mem.availableMb), ...(mem.psiSome10 != null ? { psi: mem.psiSome10 } : {}),
    ...(own ? { shift_mb: Math.round(own.usedMb), shift_limit_mb: own.limitMb == null ? null : Math.round(own.limitMb), shift_psi60: own.psi60 } : {}),
    commands: runs.map((r) => ({ command: safeCommand([r.command]) || '?', mb: Math.round(r.mb) })),
    tools,
  };
}
