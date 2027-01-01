// The queue of heavy commands (resources-design.md §1, §3). `company-run -- <cmd>` waits in it by itself, in the worker's
// terminal: it asks here every two seconds with a key of its own (`run`), and a run that stops asking loses its place
// (RUN_LOST_MS). It never gives up: when its terminal is about to end it goes on without one (`detach`), and its worker gets
// the result in a message. Such a run belongs to the worker and its task, not to the shift that asked. `reserve` is the same queue by hand: for a deploy, for a command on another machine, and for shifts that
// began before company-run could wait. Nothing about a place is sent to a worker's mailbox: it is in the terminal.
// reserve / release: a worker asks hq for a place before a heavy command (a build, a full test,
// docker, a smoke) and gets one of three answers:
//   granted      a lease: `company-run --lease L -- <cmd>` runs the command in a systemd scope with the class's ceiling
//   queued       no place now. The call comes back within the wait (90s) with who holds it, the place in the queue and an
//                estimate; the next call (`lease`) goes on from the same place, like `request` in request_access
//   unavailable  it will not fit in a reasonable time, or the class is not defined here; with an alternative
// The queue is FIFO per machine in the order of B.16 (a p0 task first, then by when it asked). A lease behind a waiting p0 is
// not granted even when it would fit: a p0 is not overtaken. hq never stops a lease that is held for a p0 (his decision, 22/10).
// The cpus of the runs that run together stay within the machine's quota (cpuQuota), and company-run holds each to its own. What
// the CPU does at the moment does not matter, and nothing starts over the quota, also not a p0: it is first in line.
// Task 3367: that covered a p0's lease, not a p0 task. A p0 that has not started waits for the machine's load and memory
// (the scheduler's gate, "השרת עמוס"), and p2 browser rounds of small-apps held hq-host while two p0s waited ~10 minutes
// each. So while a p0 task waits for a machine's load or memory, and until it has started once there is room, no lease of a
// lower priority is granted there (`urgent`), and the holders of the ones already running hear it from hq: finish or stop,
// and release. hq kills nothing; a lease still held URGENT_ESCALATE_MS after the notice goes to the manager.
// Task 3602: a p0 that has not started no longer waits for the load, only for memory, or behind another p0 on a loaded machine.
// A lease ends by itself: the command ends (company-run says so), company-run stops answering, its upper ceiling
// passes, a place nobody takes or asks for goes back, and a closed shift gives up all of its leases.
// Task 2482: a worker asks how long (`minutes`, up to the class's max_minutes; else the class's timeout), and the queue and
// the estimates of whoever waits use it. A lease whose company-run still beats is not stopped when what it asked passes: it
// is renewed, up to the upper ceiling (the worker hears so once). Only one that nobody runs under ends at what it asked.
import { runKey } from './heavy-run.ts';
import type { Hq } from './hq.ts';
import { getIdentity } from './org.ts';
import { readCharter } from './workspace.ts';
import { classesFor, scopeProps, type HeavyClass } from './heavy.ts';
import { LOCAL } from './nodes.ts';
import { homedir, hostname, totalmem, userInfo } from 'node:os';
import { join } from 'node:path';
import { ENGINE_ROOT, memoryStopText } from '@company/shared';
import { memPressure } from './scheduler.ts';
import { CpuMeter, readCpuTimes, type MemInfo } from './proc.ts';

/** A lease this young has not grown to its size yet (shortNow). */
const RAMP_MS = 2 * 60_000;

/**
 * company-run is on the PATH of every shift (the shift units), here and on the nodes. Its full path, in case a shell
 * lost it: the engine's own script, at the same path on every machine (nodes.ts: the node mirrors this one's paths).
 */
const RUN_FALLBACK = 'אם `company-run` לא נמצא: `$COMPANY_REPO/scripts/company-run`.';
/** Over ssh there is no $COMPANY_REPO: this engine's own path, with the home as `~` (the home there may be another). */
export const RUN_PATH = join(ENGINE_ROOT, 'scripts', 'company-run').replace(`${homedir()}/`, '~/');

export const DEFAULT_WAIT_S = 90;
export const MAX_WAIT_S = 100;
/** company-run beats this often; hq lets this long pass without one before the lease is the connection's loss. */
export const BEAT_LOST_MS = 90_000;
/** A granted lease nobody ran a command under (no company-run) goes back after this long. */
export const UNCLAIMED_MS = 5 * 60_000;
/** A queued lease whose worker stopped asking goes after this long. */
export const ABANDONED_MS = 5 * 60_000;
/** A company-run that waits in the queue asks every two seconds: silent this long, it is gone. The same for a place it was given and did not take. */
export const RUN_LOST_MS = 30_000;
/** In `run_key`: a run that goes on without the terminal that asked for it, as `bg:<its command, hashed>:<the key it asks with>`. */
const BG = 'bg:';
const detached = (r: Pick<LeaseRow, 'run_key'>): boolean => !!r.run_key?.startsWith(BG);
const keyOf = (r: Pick<LeaseRow, 'run_key'>): string | null => (detached(r) ? r.run_key!.slice(r.run_key!.indexOf(':', BG.length) + 1) : r.run_key);
/** Where a run without a terminal writes, on its own machine (packages/mcp-company/src/run.ts). */
const LOG_DIR = 'runs';
/** Task 3367: a lower-priority lease still held this long after its worker heard that a p0 waits goes to the manager. */
export const URGENT_ESCALATE_MS = 5 * 60_000;

/** A p0 task that waits to start on a machine because of its load or memory (task 3367). */
export interface UrgentWait {
  id: number; title: string; ref: string | null;
  /** There is room for it now and its start is due: the next fill takes it. */
  ready: boolean;
  /** It waits only for another p0 to start there first, for nobody's room (task 3602). */
  turn?: boolean;
  /** The task row's updated_at: a new wait (it was interrupted and waits again) is a new notice. */
  since: number;
}

export class LeaseError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

type State = 'queued' | 'granted' | 'released';
type Reason = 'released' | 'exited' | 'timeout' | 'shift-ended' | 'connection-lost' | 'unclaimed' | 'abandoned' | 'cancelled' | 'task-closed';

export interface LeaseRow {
  id: number; identity: string; shift: string | null; task: number | null; project: string | null; class: string; machine: string; note: string | null;
  priority: number; mem_mb: number; cpu: number; exclusive: string | null; timeout_ms: number; state: State;
  created_at: number; polled_at: number; granted_at: number | null; attached_at: number | null; beat_at: number | null;
  released_at: number | null; release_reason: Reason | null; exit_code: number | null;
  /** reserve's `minutes` (null = the class's timeout, timeout_ms), the upper ceiling (null on an old lease = timeout_ms), and when it was renewed past what it asked. */
  asked_ms: number | null; max_ms: number | null; renewed_at: number | null;
  /** the company-run that waits by itself; null = `reserve` by hand */
  run_key: string | null;
}

/** What reserve answers. `message` is Hebrew and says what to do next. */
export interface LeaseReply {
  /** running: the same command of this worker already runs without a terminal */
  status: 'granted' | 'queued' | 'unavailable' | 'released' | 'running';
  lease?: string;
  machine?: string;
  message: string;
  run?: string;
  holder?: string;
  position?: number;
  eta_min?: number;
  alternative?: string;
  /** queued: what it waits for and until when, as phrases company-run prints */
  why?: string;
  when?: string;
  /** the longest it may run: company-run knows by it whether its terminal will last */
  max_ms?: number;
  /** released: another company-run took this place over */
  moved?: true;
  /** unavailable: no machine by this name is the company's */
  unknown_machine?: true;
}

/** A lease as the app shows it. */
export interface LeaseView {
  id: string; machine: string; class: string; state: 'queued' | 'granted'; task: number | null; identity: string;
  project: string | null; project_name: string | null; mem_mb: number; note: string | null;
  /** granted: since it was given · queued: since it asked */
  age_min: number;
  /** granted: until its expected end · queued: until its turn */
  eta_min: number | null;
  /** queued: the lease it waits for, as a phrase ("build של לומו (משימה 351)"); null when it waits for the queue before it */
  waiting_for: string | null;
}

/** What company-run takes when it attaches: the ceiling of the scope and the environment of the command. */
export interface RunPlan {
  lease: string; class: string; memoryMax: string; cpuWeight: number; cpuQuota: string; env: Record<string, string>; remainingMs: number;
  /** task 2588: the containers the command starts carry it as a label (company-run's docker) */
  task: number | null;
}

export const leaseName = (id: number) => `lease-${id}`;
const asS = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const mins = (ms: number) => Math.max(1, Math.round(ms / 60_000));

const REASON_HE: Record<Reason, string> = {
  released: 'שוחררה', exited: 'הפקודה נגמרה', timeout: 'עברה התקרה של ההזמנה', 'shift-ended': 'המשמרת נסגרה',
  'connection-lost': 'company-run הפסיק להשיב', unclaimed: 'אף פקודה לא רצה תחתיה', abandoned: 'לא חזרת לשאול', cancelled: 'בוטלה', 'task-closed': 'המשימה נסגרה',
};

export class Leases {
  private hq: Hq;
  private startedAt: number;
  private localCpu = new CpuMeter();
  /** The wall clock and the sleep of a call that waits (`wait`, seconds). A test drives them (task 2292): its waits end by
   *  what they wait for, not by a machine fast enough to beat the clock. */
  wall = { now: (): number => Date.now(), sleep };

  /**
   * Task 2278: the CPU of a machine now, for the resources screen: the share idle over the last minute and its cpus; null = not
   * known. Here from /proc/stat, read on every call and by the sweep; a node's from its poll. Tests swap it.
   */
  cpuNow: (machine: string) => { idlePct: number; cpus: number } | null = (machine) => {
    if (machine === LOCAL) {
      this.localCpu.add(Date.now(), readCpuTimes());
      const idlePct = this.localCpu.idlePct();
      return idlePct == null ? null : { idlePct, cpus: this.hq.scheduler.loadInfo().cpus };
    }
    const st = this.hq.nodes.get(machine)?.status;
    return st?.up && st.cpuIdlePct != null && st.cpus ? { idlePct: st.cpuIdlePct, cpus: st.cpus } : null;
  };

  /**
   * Task 3367: the p0 task that waits to start on this machine for its load or memory, or has room there now and has not
   * started yet (Scheduler.waitsForMachine), else null. Read on every call: one SQL when no p0 waits, which is nearly
   * always. Only a sweep, which asks for every machine and every lease in line, reads it once (sweepWaits).
   */
  urgentFor(machine: string): UrgentWait | null {
    const waits = this.sweepWaits ? (this.sweepWaits.read ??= this.urgentWaits()) : this.urgentWaits();
    return waits.get(machine) ?? null;
  }

  /** What a sweep read of the waiting p0 tasks. Set only inside the synchronous end of sweep(), and read again after a grant or a start. */
  private sweepWaits: { read: Map<string, UrgentWait> | null } | null = null;

  private urgentWaits(): Map<string, UrgentWait> {
    const waits = new Map<string, UrgentWait>();
    if (!this.p0Waiting()) return waits;
    const s = this.hq.scheduler;
    const slots = s.slots();
    for (const t of s.queue()) {
      if (t.priority !== 0) continue;
      const w = s.waitsForMachine(t, slots);
      if (!w) continue;
      // The first on each machine, but one that needs the room itself comes before one that waits for its turn.
      const first = waits.get(w.machine);
      if (first && (!first.turn || w.turn)) continue;
      waits.set(w.machine, { id: t.id, title: t.title, ref: t.ref, ready: w.ready, since: t.updated_at, ...(w.turn ? { turn: true } : {}) });
    }
    return waits;
  }

  /** A p0 task that has not started (or stopped and waits again). One SQL, with nothing of the scheduler's. */
  private p0Waiting(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM tasks WHERE priority = 0 AND state IN ('queued','open','interrupted') LIMIT 1`).get();
  }

  constructor(hq: Hq) {
    this.hq = hq;
    this.startedAt = hq.store.now();
  }

  private get db() { return this.hq.store.db; }
  private now() { return this.hq.store.now(); }

  row(id: number): LeaseRow | undefined {
    return this.db.prepare('SELECT * FROM leases WHERE id = ?').get(id) as LeaseRow | undefined;
  }

  /** Open leases (queued and granted), the oldest first. */
  list(): LeaseRow[] {
    return this.db.prepare(`SELECT * FROM leases WHERE state != 'released' ORDER BY created_at, id`).all() as LeaseRow[];
  }

  /** The open leases of the screen "משאבים": who holds or waits for what, how long, and for the queued, when and behind whom. */
  active(): LeaseView[] {
    const rows = this.list();
    return rows.map((r): LeaseView => {
      const base = {
        id: leaseName(r.id), machine: r.machine, class: r.class, state: r.state as 'queued' | 'granted', task: r.task, identity: r.identity,
        project: r.project, project_name: r.project ? this.hq.projectName(r.project) : null, mem_mb: r.mem_mb, note: r.note,
      };
      if (r.state === 'granted') {
        const since = r.granted_at ?? r.created_at;
        return { ...base, age_min: Math.max(0, Math.floor((this.now() - since) / 60_000)), eta_min: mins(Math.max(0, this.endsAt(r) - this.now())), waiting_for: null };
      }
      const rep = this.reply(r);
      const by = this.blockedBy(r, this.granted(r.machine));
      // Who holds the room, in a phrase the screen can put in a sentence: "build של לומו (משימה 351)".
      const who = typeof by === 'object' && by ? `${by.class} של ${by.project ? this.hq.projectName(by.project) : by.identity}${by.task ? ` (משימה ${by.task})` : ''}`
        : by === 'memory' ? this.memoryWhy() : by === 'urgent' ? this.urgentWhy(r.machine) : null;
      return { ...base, age_min: Math.max(0, Math.floor((this.now() - r.created_at) / 60_000)), eta_min: rep.eta_min ?? null, waiting_for: who };
    });
  }

  /** In how many minutes the first granted lease of a machine is expected to end, and whose it is; null when nothing is held. */
  nextFree(machine: string): { eta_min: number; holder: string; project: string | null } | null {
    const held = this.granted(machine);
    if (!held.length) return null;
    const first = [...held].sort((a, b) => this.endsAt(a) - this.endsAt(b))[0]!;
    return { eta_min: mins(Math.max(0, this.endsAt(first) - this.now())), holder: this.holderText(first), project: first.project };
  }

  private idOf(v: unknown): number {
    const m = typeof v === 'string' ? /^lease-(\d+)$/.exec(v) : null;
    if (!m) throw new LeaseError(400, `lease: expected "lease-N", got ${JSON.stringify(v)}`);
    return Number(m[1]);
  }

  /** Who is asking: a live shift of that identity, with its machine, its task's priority and its project. */
  private caller(identity: string, shift: string): { machine: string; task: number | null; project: string | null; priority: number } {
    const row = this.db.prepare('SELECT identity, state, machine FROM shifts WHERE id = ?').get(shift) as { identity: string; state: string; machine: string | null } | undefined;
    if (!row || row.identity !== identity || (row.state !== 'live' && row.state !== 'starting')) throw new LeaseError(403, `reserve: no live shift ${shift} of ${identity}`);
    const t = this.db.prepare(`SELECT id, project, priority FROM tasks WHERE identity = ? AND state IN ('running','resting') ORDER BY updated_at DESC LIMIT 1`)
      .get(identity) as { id: number; project: string | null; priority: number } | undefined;
    return { machine: row.machine ?? LOCAL, task: t?.id ?? null, priority: t?.priority ?? 2, project: t?.project ?? getIdentity(this.hq.store, identity)?.project ?? null };
  }

  private machines(): string[] { return [LOCAL, ...this.hq.nodes.list.map((n) => n.def.name)]; }

  /** This server's own name (`hq-host`) is `local`: a worker on a node knows it by the name it ssh-es to (task 2477). */
  host = hostname();
  private machineOf(name: string | undefined): string | undefined {
    if (!name || this.machines().includes(name)) return name;
    if (name === this.host) return LOCAL;
    return this.hq.nodes.list.find((n) => n.def.ssh.replace(/^[^@]*@/, '') === name)?.def.name ?? name; // `ssh 10.0.0.7 …`: by its address
  }

  /**
   * The line to run under the lease. A worker on another machine than the lease's runs it over ssh, and then the scope is
   * made on the lease's machine: without company-run on that side the build's daemons stay in the ssh session's scope, which
   * no project owns, after the build ended (task 2477: a Gradle and a Kotlin daemon held 2.4GB for an hour), and the
   * command there is not the lease's (agent-company#650: `company-run -- ssh laptop emulator` from here made the scope here,
   * and the emulator on the laptop was told it had no lease). A non-interactive ssh reads no profile, so the path is the full one.
   */
  private runOf(r: LeaseRow): string {
    const run = `company-run --lease ${leaseName(r.id)} -- <הפקודה>`;
    const at = r.shift ? (this.db.prepare('SELECT machine FROM shifts WHERE id = ?').get(r.shift) as { machine: string | null } | undefined)?.machine ?? LOCAL : r.machine;
    if (at === r.machine) return run;
    const node = this.hq.nodes.get(r.machine)?.def;
    // The key and the address of a node are hq's, of this machine: only a shift here has them. On a node, the name.
    const ssh = at === LOCAL && node ? `${node.identityFile ? `-i ${node.identityFile} ` : ''}${node.ssh}` : this.sshName(r.machine);
    return `ssh ${ssh} '${RUN_PATH} --lease ${leaseName(r.id)} -- <הפקודה>'`;
  }

  /** What a shift on a node calls another machine in ssh: scripts/node-peers.sh writes the name there, with a key of that node. */
  private sshName(machine: string): string { return machine === LOCAL ? this.host : machine; }

  /**
   * Task 3704: a lease on a machine the worker's node cannot ssh to, as the user of the shifts there, is a line that fails
   * (a worker on ci-host2 got this machine's key and address for ci-host, and went in as root instead: files of root in the checkouts
   * there break whoever comes next). So it is tried from the node itself before a lease is made. Null = there is a way, or
   * hq could not ask the node (then it answers as before). A target that only hq does not reach still counts by what the
   * node says; who its user is, is then not known. A shift here needs no check: hq reaches the node with the same line.
   */
  private async noWay(from: string, to: string): Promise<LeaseReply | null> {
    const src = this.hq.nodes.get(from);
    if (from === to || !src) return null;
    const name = this.sshName(to);
    const [out, user] = await Promise.all([
      src.exec(`timeout 15 ssh -n -o BatchMode=yes -o ConnectTimeout=8 ${name} 'id -un' 2>&1; echo "rc=$?"`, undefined, 20_000).catch(() => null),
      to === LOCAL ? userInfo().username : this.hq.nodes.get(to)!.exec('id -un', undefined, 20_000).then((u) => u.trim(), () => null),
    ]);
    if (out === null) return null;
    const lines = out.trim().split('\n');
    const rc = lines.pop();
    if (rc === 'rc=0' && (user === null || lines.includes(user))) return null;
    const last = lines.at(-1)?.trim();
    const why = rc === 'rc=0' ? `נכנסים שם כ-${last} ולא כ-${user}, וקבצים שלו בתיקיות של ${user} שוברים את מי שבא אחריו` : last || 'אין תשובה בזמן';
    return {
      status: 'unavailable', machine: to,
      message: `אין דרך מ-${from} להריץ ב-${to}: \`ssh ${name}\` משם לא עובד (${why}). לא נוצרה הזמנה. מסדרים את זה מהשרת הראשי: \`~/projects/agent-company/scripts/node-peers.sh ${from}\`.`,
      alternative: `להזמין ב-${from} (בלי \`machine\`), או לפתוח ב-${to} משימה שתריץ את זה שם (\`open_team\`).`,
    };
  }

  /** The memory the leases of a machine may hold together; null = the machine is not known or does not answer. */
  budgetMb(machine: string): number | null {
    const set = this.hq.cfg.heavy.machines[machine]?.memMb;
    if (typeof set === 'number' && set > 0) return set;
    let total: number;
    if (machine === LOCAL) total = Math.floor(totalmem() / 1048576);
    else {
      const st = this.hq.nodes.get(machine)?.status;
      if (!st?.up) return null;
      total = st.totalMb;
    }
    return Math.floor(total * this.hq.cfg.heavy.budgetPct / 100);
  }

  /** The cpus the runs of a machine may take together: `heavy.machines.<name>.cpus`, else `heavy.cpuPct` of what it has; null = not known, and memory alone decides. */
  cpuQuota(machine: string): number | null {
    const set = this.hq.cfg.heavy.machines[machine]?.cpus;
    if (typeof set === 'number' && set > 0) return set;
    const cpus = machine === LOCAL ? this.hq.scheduler.loadInfo().cpus : this.hq.nodes.get(machine)?.status?.cpus;
    return cpus && cpus > 0 ? Math.max(1, Math.floor(cpus * (this.hq.cfg.heavy.cpuPct ?? 75) / 100)) : null;
  }

  private classOf(project: string | null, name: string): { cls: HeavyClass | null; known: string[] } {
    const charter = project ? readCharter(this.hq.cfg.companyDir, project)?.heavy ?? [] : [];
    const all = classesFor(this.hq.cfg.heavy.classes, charter);
    return { cls: all.get(name) ?? null, known: [...all.keys()] };
  }

  /** What the granted leases of a machine may still take of its free memory: each ceiling, less what its run was last read to hold (that is not free any more). */
  heldMb(machine: string): number {
    const granted = this.granted(machine);
    if (!granted.length) return 0;
    const used = new Map(this.hq.resources.units(machine)?.rows.flatMap((u) => (u.lease != null ? [[u.lease, u.memMb] as const] : [])));
    return granted.reduce((n, r) => n + Math.max(0, r.mem_mb - ((machine === LOCAL ? this.hq.memoryLimit.runMb(r.id) : undefined) ?? used.get(r.id) ?? 0)), 0);
  }

  /** What the runs of a machine have of the memory kept for them (scheduler.ts runsKeptMb): the ceilings of the granted, and the one that waits for memory. */
  runsHeldMb(machine: string): number {
    return this.granted(machine).reduce((n, r) => n + r.mem_mb, 0) + this.waitingMb(machine);
  }

  /**
   * How long a run that joins the queue now would wait, by how long each class takes here and how many run side by side now.
   * One that waits only for its exclusive key does not count: others pass it (promote). 0: nobody waits.
   */
  queueMs(machine: string): number {
    const held = this.granted(machine);
    const keys = new Set(held.map((h) => h.exclusive));
    const queue = this.queue(machine).filter((q) => !q.exclusive || !keys.has(q.exclusive));
    if (!queue.length) return 0;
    const work = held.reduce((n, h) => n + Math.max(0, this.endsAt(h) - this.now()), 0) + queue.reduce((n, q) => n + this.expectedMs(q), 0);
    return work / Math.max(1, held.length);
  }

  /**
   * Task 1547: the lease first in line here that waits for the machine's memory (blockedBy `memory`), as the memory it waits
   * for (its share of the ceiling). The scheduler counts it as held: else every MB that frees goes to the next shift (workerMb over
   * the reserve) and never adds up to the build's share, and at night, with the queue full, the build waits for hours.
   */
  waitingMb(machine: string): number {
    const first = this.queue(machine)[0];
    // A lease of a lower priority while a p0 waits holds no memory for itself: that memory is the p0's (task 3367; else
    // each waits for the other). Checked by SQL alone: the p0 gate reads the scheduler's slots, which read this.
    if (first && first.priority > 0 && this.p0Waiting()) return 0;
    return first && this.blockedBy(first, this.granted(machine), false) === 'memory' ? first.mem_mb * this.hq.cfg.heavy.liveSharePct / 100 : 0;
  }

  /**
   * These runs, and one more of `addMb`, stay inside the memory kept for runs (scheduler.ts runsKeptMb), and the machine is not
   * over its load: they take nothing a p0 waits for, which is not let in on that memory either. Without this the two wait for
   * each other with the memory free. One run alone is inside it also when its ceiling is higher.
   */
  private inKept(machine: string, held: LeaseRow[], addMb = 0): boolean {
    const keep = this.hq.scheduler.runsShareMb(machine);
    return keep > 0 && !this.hq.scheduler.overLoad(machine) && (held.length + (addMb ? 1 : 0) <= 1 || held.reduce((n, h) => n + h.mem_mb, addMb) <= keep);
  }

  private granted(machine: string): LeaseRow[] {
    return this.db.prepare(`SELECT * FROM leases WHERE state = 'granted' AND machine = ? ORDER BY granted_at, id`).all(machine) as LeaseRow[];
  }

  /** The queue of a machine in the order it is served: p0 first, then by when each asked. */
  private queue(machine: string): LeaseRow[] {
    return this.db.prepare(`SELECT * FROM leases WHERE state = 'queued' AND machine = ? ORDER BY priority, created_at, id`).all(machine) as LeaseRow[];
  }

  /** How long a class takes here: the average of its last ten finished leases, else a third of its ceiling. */
  private typicalMs(cls: string, timeoutMs: number): number {
    const r = this.db.prepare(`SELECT AVG(d) a FROM (SELECT released_at - granted_at d FROM leases WHERE class = ? AND granted_at IS NOT NULL
      AND release_reason IN ('exited','released') ORDER BY id DESC LIMIT 10)`).get(cls) as { a: number | null };
    return r.a && r.a > 0 ? r.a : timeoutMs / 3;
  }

  /**
   * Why `r` cannot start now: a p0 task that waits for the machine (`urgent`, task 3367), the lease it waits for (its key, or
   * the memory and the cpus it holds), the budget, the memory of the machine now (`memory`), or null when it fits.
   */
  private blockedBy(r: LeaseRow, held: LeaseRow[], urgent = true): LeaseRow | null | 'budget' | 'memory' | 'urgent' {
    if (urgent && r.priority > 0 && !this.inKept(r.machine, held, r.mem_mb) && this.urgentFor(r.machine)) return 'urgent';
    if (r.exclusive) {
      const same = held.find((h) => h.exclusive === r.exclusive);
      if (same) return same;
    }
    if (this.budgetMb(r.machine) === null) return 'budget';
    if (!this.fits(r, held)) {
      // The one whose end makes room, when those that end before it do not.
      const ends = [...held].sort((a, b) => this.endsAt(a) - this.endsAt(b));
      return ends.find((_, i) => this.fits(r, ends.slice(i + 1))) ?? ends.at(-1) ?? 'budget';
    }
    return r.machine === LOCAL && this.shortNow(r, held) ? 'memory' : null;
  }

  /** The memory budget and the cpu quota of the machine hold `r` beside `held`. A run that asks for more than there is runs alone. */
  private fits(r: LeaseRow, held: LeaseRow[]): boolean {
    const budget = this.budgetMb(r.machine);
    if (budget === null) return false;
    if (!held.length) return r.mem_mb <= budget || !!r.run_key;
    return held.reduce((n, h) => n + h.mem_mb, r.mem_mb) <= budget && !this.overCpus(r, held);
  }

  private overCpus(r: LeaseRow, held: LeaseRow[]): boolean {
    const quota = this.cpuQuota(r.machine);
    return quota !== null && held.length > 0 && held.reduce((n, h) => n + h.cpu, Math.min(r.cpu, quota)) > quota;
  }

  /** Why a p0 holds a lease back, as a phrase. */
  private urgentWhy(machine: string): string {
    const u = this.urgentFor(machine);
    const what = u ? `: ${u.ref ?? `משימה ${u.id}`} (${u.title})` : '';
    return u?.ready ? `משימה דחופה (p0) עולה עכשיו ב-${machine}${what}` : `משימה דחופה (p0) מחכה להתחיל ב-${machine} כי השרת עמוס${what}`;
  }

  /**
   * Task 1547: the budget counts ceilings, not what the machine has now. On 08/11 at 07:12 a lease would have been granted with
   * 0.4GB free and swap full. Here a lease also needs the machine calm (memPressure: no memory stall) and, over the reserve
   * (larger when swap is gone), liveSharePct of its ceiling free now: a ceiling is a hard MemoryMax with margin, and a build
   * uses about half of it. A lease granted in the last two minutes has not grown yet: its share counts as taken.
   */
  /** Why the machine's memory holds a lease, as a phrase: the stall, swap gone, or not enough free. */
  private memoryWhy(): string {
    let mem: MemInfo;
    try { mem = this.hq.scheduler.memInfo(); } catch { return 'לחץ זיכרון בשרת'; }
    const mp = memPressure(this.hq.cfg.capacity, mem);
    const gb = (mb: number) => (mb / 1024).toFixed(1);
    return mp.stalled ? `הזיכרון בשרת נתקע (ב-${mem.psiSome10}% מהזמן תהליכים מחכים לזיכרון)`
      : mp.swapLow ? `ה-swap בשרת כמעט מלא, ונשארו ${gb(mem.availableMb)}GB פנויים`
        : `נשארו בשרת ${gb(mem.availableMb)}GB פנויים, פחות ממה שצריך`;
  }

  private shortNow(r: LeaseRow, held: LeaseRow[]): boolean {
    let mem: MemInfo;
    try { mem = this.hq.scheduler.memInfo(); } catch { return false; } // not Linux: the budget alone, as before
    const { reserveMb, stalled } = memPressure(this.hq.cfg.capacity, mem);
    if (stalled) return true;
    const share = this.hq.cfg.heavy.liveSharePct / 100;
    const young = held.filter((h) => this.now() - (h.granted_at ?? 0) < RAMP_MS).reduce((n, h) => n + h.mem_mb * share, 0);
    return mem.availableMb - reserveMb - young < r.mem_mb * share;
  }

  /** The ceiling a granted lease is stopped at: the upper one while company-run runs under it, else what it asked. */
  private hardMs(h: LeaseRow): number {
    return h.attached_at ? Math.max(h.timeout_ms, h.max_ms ?? h.timeout_ms) : h.timeout_ms;
  }

  /** How long a lease is expected to take: what the worker asked, else the class's typical run here. */
  private expectedMs(h: LeaseRow): number {
    return h.asked_ms ?? this.typicalMs(h.class, h.timeout_ms);
  }

  /** A granted lease that went past what it asked and runs on (renewed): its end is not known, only its ceiling. */
  private overdue(h: LeaseRow): boolean {
    return h.state === 'granted' && !!h.attached_at && this.now() - (h.granted_at ?? this.now()) > h.timeout_ms;
  }

  private endsAt(h: LeaseRow): number {
    const at = h.granted_at ?? this.now();
    if (this.overdue(h)) return at + this.hardMs(h);
    return Math.min(at + this.expectedMs(h), at + this.hardMs(h));
  }

  /** Who holds, for whoever waits: the task, the class, how long it runs out of what it asked, and past it, until when it may go on. */
  private holderText(h: LeaseRow): string {
    const ran = mins(this.now() - (h.granted_at ?? this.now()));
    const asked = h.asked_ms !== null ? 'שביקש' : 'של המחלקה';
    const time = this.overdue(h) ? `${ran} דקות, מעבר ל-${mins(h.timeout_ms)} ${asked}: ממשיכה כל עוד הפקודה רצה, עד ${mins(this.hardMs(h))} דקות`
      : h.asked_ms !== null ? `${ran} מתוך ${mins(h.asked_ms)} דקות שביקש` : `${ran} דקות`;
    return [h.task ? `משימה ${h.task}` : null, h.project ?? h.identity, h.class, time].filter(Boolean).join(' · ');
  }

  /** Grants the queue of a machine in order while it fits; the first that waits for memory or for cpus holds back all behind it. */
  promote(machine: string): LeaseRow[] {
    const given: LeaseRow[] = [];
    for (const q of this.queue(machine)) {
      const blocked = this.blockedBy(q, this.granted(machine));
      if (blocked !== null) {
        // One that waits for memory or for cpus holds back all behind it (FIFO: a small one does not slip in front of it). One that waits only for its exclusive key (one flutter test at a time)
        // takes nothing from the others, unless it is a p0: a p0 is not overtaken.
        const waitsOnKey = q.priority > 0 && typeof blocked === 'object' && q.exclusive !== null && blocked.exclusive === q.exclusive;
        if (waitsOnKey) continue;
        break;
      }
      const now = this.now();
      this.db.prepare(`UPDATE leases SET state = 'granted', granted_at = ?, polled_at = ? WHERE id = ? AND state = 'queued'`).run(now, now, q.id);
      this.hq.store.emit('lease.granted', q.identity, { lease: leaseName(q.id), class: q.class, machine, waited_ms: now - q.created_at });
      given.push(this.row(q.id)!);
      if (this.sweepWaits) this.sweepWaits.read = null; // the lease took room a p0 may wait for
    }
    return given;
  }

  async request(body: unknown): Promise<LeaseReply | RunPlan | { state: string; reason?: string; remaining_ms?: number } | { ok: true; times?: number }> {
    const b = (body ?? {}) as Record<string, unknown>;
    switch (asS(b.op) ?? 'reserve') {
      case 'reserve': return this.reserve(b);
      case 'release': return this.releaseCall(b);
      case 'detach': return this.detach(b);
      case 'attach': return this.attach(b);
      case 'beat': return this.beat(b);
      case 'finish': return this.finish(b);
      default: throw new LeaseError(400, `lease: unknown op ${JSON.stringify(b.op)}`);
    }
  }

  private async reserve(b: Record<string, unknown>): Promise<LeaseReply> {
    const identity = asS(b.identity), shift = asS(b.shift);
    if (!identity || !shift) throw new LeaseError(400, 'reserve: identity and shift are required');
    const cur = asS(b.lease) ? this.row(this.idOf(b.lease)) : undefined;
    if (cur && cur.identity === identity && cur.run_key) {
      if (asS(b.run) && b.run !== keyOf(cur)) return { status: 'released', lease: leaseName(cur.id), machine: cur.machine, moved: true, message: `${leaseName(cur.id)} עברה לפקודה אחרת.` };
      if (detached(cur)) {
        // It asks with no shift: the one it came from may have ended. Without its key it is its worker, who only looks.
        if (cur.state === 'queued' && b.run) { this.db.prepare('UPDATE leases SET polled_at = ? WHERE id = ?').run(this.now(), cur.id); this.promote(cur.machine); }
        return this.reply(this.row(cur.id)!);
      }
    }
    const who = this.caller(identity, shift);
    const waitS = Math.min(MAX_WAIT_S, Math.max(0, typeof b.wait === 'number' ? b.wait : DEFAULT_WAIT_S));
    if (b.minutes !== undefined && b.minutes !== null && !(typeof b.minutes === 'number' && Number.isFinite(b.minutes) && b.minutes > 0)) {
      throw new LeaseError(400, `reserve: minutes must be a positive number, got ${JSON.stringify(b.minutes)}`);
    }
    const askedMs = typeof b.minutes === 'number' ? Math.round(b.minutes * 60_000) : null;

    const t0 = this.wall.now();
    let row: LeaseRow;
    if (asS(b.lease)) {
      if (!cur || cur.identity !== identity) throw new LeaseError(404, `reserve: no lease ${b.lease} of ${identity}`);
      const changed = this.askAgain(cur, askedMs);
      if (changed) return changed;
      row = this.row(cur.id)!;
    } else {
      const name = asS(b.class);
      if (!name) throw new LeaseError(400, 'reserve: pass class, or lease to go on with one');
      const machine = this.machineOf(asS(b.machine)) ?? who.machine;
      // A retry (the reply was lost) is the same lease: one that waits, or was granted and nobody ran under yet.
      const run = asS(b.run) ?? null;
      const same = this.db.prepare(`SELECT * FROM leases WHERE shift = ? AND class = ? AND machine = ? AND run_key IS ? AND (state = 'queued' OR (state = 'granted' AND attached_at IS NULL)) ORDER BY id LIMIT 1`);
      // The same command again, while it goes on without a terminal: it is not run twice. One that waits comes back to this terminal, with its place.
      const mine = run && asS(b.again) ? this.list().find((r) => r.identity === identity && r.machine === machine && r.run_key?.startsWith(`${BG}${asS(b.again)}:`)) : undefined;
      if (mine?.state === 'granted') {
        return { status: 'running', lease: leaseName(mine.id), machine, message: `אותה פקודה כבר רצה (${leaseName(mine.id)}, ${mins(this.now() - (mine.granted_at ?? this.now()))} דקות), והתוצאה שלה תגיע בהודעה. כדי להתחיל אותה מחדש: קודם \`release\` עם \`lease: "${leaseName(mine.id)}"\`.` };
      }
      if (mine) this.db.prepare('UPDATE leases SET run_key = ?, shift = ?, polled_at = ? WHERE id = ?').run(run, shift, this.now(), mine.id);
      const find = () => same.get(shift, name, machine, run) as LeaseRow | undefined;
      let open = find();
      if (!open) {
        const no = this.refused(who.project, name, machine, askedMs, run !== null) ?? (b.byHq === true ? null : await this.noWay(who.machine, machine));
        if (no) return no;
        open = find(); // the retry may have come while the way was tried
      }
      if (open) {
        const changed = this.askAgain(open, askedMs);
        if (changed) return changed;
        row = this.row(open.id)!;
      } else {
        row = this.create(identity, shift, who, name, machine, asS(b.note) ?? null, askedMs, run);
      }
    }
    // The try of the way is part of `wait`: the worker's call has a limit of its own.
    return this.advance(row, Math.max(0, waitS - (this.wall.now() - t0) / 1000));
  }

  /** The `unavailable` answer of a class that cannot run on this machine at all, or null. */
  private refused(project: string | null, name: string, machine: string, askedMs: number | null, run: boolean): LeaseReply | null {
    const { cls, known } = this.classOf(project, name);
    if (!cls) {
      return { status: 'unavailable', message: `המחלקה "${name}" לא מוגדרת. המחלקות הקיימות: ${known.join(', ') || 'אין'}. מחלקה חדשה מוסיפים בבלוק \`heavy:\` באמנת הפרויקט (class, mem, cpu, timeout), או ב-\`heavy.classes\` של hq.config.json לכל החברה.` };
    }
    const over = this.overMax(project, name, askedMs, machine);
    if (over) return over;
    if (!this.machines().includes(machine)) {
      return { status: 'unavailable', unknown_machine: true, message: `אין מכונה בשם "${machine}". המכונות: ${this.machines().join(', ')}.` };
    }
    const budget = this.budgetMb(machine);
    if (budget === null) {
      return { status: 'unavailable', machine, message: `המכונה ${machine} לא עונה עכשיו, ולכן אי אפשר להזמין בה מקום.`, alternative: this.alternative(cls, machine) };
    }
    // A run that waits by itself has no other way to run: on a small server it takes the whole budget, and runs alone.
    if (cls.memMb > budget && !run) {
      return { status: 'unavailable', machine, message: `${name} צריך ${cls.memMb}MB, ובתקציב של ${machine} יש ${budget}MB. לא יהיה בה מקום גם כשהכול פנוי.`, alternative: this.alternative(cls, machine) };
    }
    return null;
  }

  /** A new queued lease, of a class that is not `refused`. */
  private create(identity: string, shift: string, who: { task: number | null; project: string | null; priority: number }, name: string, machine: string, note: string | null, askedMs: number | null, run: string | null): LeaseRow {
    const cls = this.classOf(who.project, name).cls!;
    const now = this.now();
    const id = Number(this.db.prepare(`INSERT INTO leases (identity, shift, task, project, class, machine, note, priority, mem_mb, cpu, exclusive, timeout_ms, asked_ms, max_ms, run_key, state, created_at, polled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`).run(identity, shift, who.task, who.project, name, machine, note, who.priority, run ? Math.min(cls.memMb, this.budgetMb(machine) ?? cls.memMb) : cls.memMb, Math.min(cls.cpu, this.cpuQuota(machine) ?? cls.cpu), cls.exclusive, askedMs ?? cls.timeoutMs, askedMs, cls.maxMs, run, now, now).lastInsertRowid);
    this.hq.store.emit('lease.requested', identity, { lease: leaseName(id), class: name, machine, task: who.task });
    this.promote(machine);
    return this.row(id)!;
  }

  /**
   * A call on a lease that is already open and says how long: what it says now holds, while nobody runs under it yet
   * (queued, or granted and not attached). Over the ceiling it is refused, and the lease stays as it was, with its place.
   * Once company-run runs under it the duration no longer changes: the renewal covers a longer run.
   */
  private askAgain(r: LeaseRow, askedMs: number | null): LeaseReply | null {
    if (askedMs === null || askedMs === r.asked_ms || r.state === 'released' || r.attached_at) return null;
    const over = this.overMax(r.project, r.class, askedMs, r.machine);
    if (over) {
      // Asking again is asking: the place it keeps does not go back as abandoned five minutes later (task 2484).
      if (r.state === 'queued') this.db.prepare('UPDATE leases SET polled_at = ? WHERE id = ?').run(this.now(), r.id);
      return { ...over, lease: leaseName(r.id), message: `${over.message} ${leaseName(r.id)} נשארת כמו שהייתה (${mins(r.timeout_ms)} דקות)${r.state === 'queued' ? ', במקום שלה בתור' : ''}; לא צריכים אותה? \`release\`.` };
    }
    this.db.prepare('UPDATE leases SET asked_ms = ?, timeout_ms = ? WHERE id = ?').run(askedMs, askedMs, r.id);
    return null;
  }

  /** A duration over the class's upper ceiling is refused with the reason; null when it fits (or none was asked). */
  private overMax(project: string | null, name: string, askedMs: number | null, machine: string): LeaseReply | null {
    const { cls } = this.classOf(project, name);
    if (!cls || askedMs === null || askedMs <= cls.maxMs) return null;
    return {
      status: 'unavailable', machine,
      message: `ביקשת ${mins(askedMs)} דקות, והתקרה העליונה של ${name} היא ${mins(cls.maxMs)} דקות. אפשר לבקש עד ${mins(cls.maxMs)}; עבודה ארוכה יותר מגדירים במחלקה משלה בבלוק \`heavy:\` באמנת הפרויקט, עם \`max_minutes\`.`,
    };
  }

  /** Another machine that could take the class now, as a sentence; undefined when none. */
  private alternative(cls: HeavyClass, not: string): string | undefined {
    for (const m of this.machines()) {
      if (m === not) continue;
      const budget = this.budgetMb(m);
      if (budget === null || cls.memMb > budget) continue;
      const probe = { machine: m, mem_mb: cls.memMb, cpu: cls.cpu, exclusive: cls.exclusive, priority: 2, created_at: this.now() } as LeaseRow;
      if (this.blockedBy(probe, this.granted(m)) === null) return `המכונה ${m} פנויה עכשיו: פתח את המשימה שם (\`open_team\`), או הרץ ב-\`reserve\` עם \`machine: "${m}"\` מה שרץ שם.`;
    }
    return undefined;
  }

  /** Waits (up to waitS) for a queued lease to be granted, then answers by where it is. */
  private async advance(first: LeaseRow, waitS: number): Promise<LeaseReply> {
    const until = this.wall.now() + waitS * 1000;
    let row = first;
    for (;;) {
      row = this.row(row.id)!;
      if (row.state === 'queued') {
        this.db.prepare('UPDATE leases SET polled_at = ? WHERE id = ?').run(this.now(), row.id);
        this.promote(row.machine);
        row = this.row(row.id)!;
      }
      if (row.state !== 'queued' || this.wall.now() >= until) break;
      await this.wall.sleep(Math.min(500, until - this.wall.now()));
    }
    return this.reply(row);
  }

  private reply(r: LeaseRow): LeaseReply {
    const lease = leaseName(r.id);
    if (r.state === 'released') {
      return { status: 'released', lease, machine: r.machine, message: `ההזמנה ${lease} (${r.class}) הסתיימה: ${REASON_HE[r.release_reason ?? 'released']}. צריך מקום? \`reserve\` מחדש.` };
    }
    if (r.state === 'granted') {
      const left = Math.max(0, r.timeout_ms - (this.now() - (r.granted_at ?? this.now())));
      const max = Math.max(r.timeout_ms, r.max_ms ?? r.timeout_ms);
      const renew = max > r.timeout_ms ? `; אם הפקודה עוד רצה אחריהן ההזמנה מתחדשת, עד ${mins(max)} דקות מתחילתה` : '';
      return {
        status: 'granted', lease, machine: r.machine, max_ms: max, run: this.runOf(r),
        message: `יש מקום ב-${r.machine}: ${lease} (${r.class}, עד ${r.mem_mb}MB זיכרון ו-${r.cpu} ליבות, ${mins(left)} דקות${renew}). מריצים דרך \`${this.runOf(r)}\`; ההזמנה משתחררת לבד כשהפקודה נגמרת, וגם אפשר \`release\`. ${RUN_FALLBACK}`,
      };
    }
    const queue = this.queue(r.machine);
    const position = queue.findIndex((q) => q.id === r.id) + 1;
    const held = this.granted(r.machine);
    const blocker = this.blockedBy(r, held);
    const ahead = queue.slice(0, position - 1);
    const p0Ahead = r.priority > 0 && ahead.some((q) => q.priority === 0);
    const holder = typeof blocker === 'object' && blocker ? blocker : null;
    // The wait: until the one that holds frees its place, and a typical run of each who is before.
    const first = holder ? Math.max(0, this.endsAt(holder) - this.now()) : 0;
    // Waiting only for the machine's memory, behind nobody: nothing says when it frees, so no estimate rather than "1 minute".
    const noEta = (blocker === 'memory' && !ahead.length) || blocker === 'urgent';
    // Those before it run side by side as far as the cpus go, so each delays it by its share of them.
    const quota = this.cpuQuota(r.machine);
    const etaMin = mins(first + ahead.reduce((n, q) => n + this.expectedMs(q) * (quota && !q.exclusive ? Math.min(1, q.cpu / quota) : 1), 0));
    // The holder went past what it asked and runs on: its end is not known, only its ceiling.
    const latest = !!holder && this.overdue(holder) && !ahead.length;
    const why = blocker === 'urgent' ? `${this.urgentWhy(r.machine)}; עבודה כבדה בעדיפות נמוכה יותר מחכה עד שהיא עולה`
      : p0Ahead ? 'משימה דחופה (p0) מחכה לפניך ולא עוקפים אותה' : holder ? `${this.overCpus(r, held) ? `הריצות שרצות תופסות ${held.reduce((n, h) => n + h.cpu, 0)} מתוך ${quota} הליבות שמוקצות לריצות; ` : ''}מחזיק: ${this.holderText(holder)}`
      : blocker === 'memory' ? `${this.memoryWhy()}, ו-${r.class} נוסף היה מקפיא אותו`
        : 'התור שלפניך מחכה';
    const when = blocker === 'urgent' ? 'אין הערכה: זה תלוי במתי המשימה הדחופה תעלה'
      : noEta ? 'אין הערכה: זה תלוי במתי הזיכרון יתפנה'
        : latest ? `לכל המאוחר בעוד כ-${etaMin} דקות, בתקרה העליונה של מי שמחזיק` : `הערכה: כ-${etaMin} דקות`;
    return {
      status: 'queued', lease, machine: r.machine, position, max_ms: Math.max(r.timeout_ms, r.max_ms ?? r.timeout_ms), ...(noEta ? {} : { eta_min: etaMin }), ...(holder ? { holder: this.holderText(holder) } : {}), why, when,
      message: `אין מקום ל-${r.class} ב-${r.machine} עכשיו. ${why}. מקום בתור: ${position}. ${when}. ממשיכים במה שלא תלוי בזה וחוזרים עם \`reserve\` ו-\`lease: "${lease}"\` (שומר לך את המקום בתור; אם לא חוזרים תוך ${ABANDONED_MS / 60_000} דקות הוא מתפנה).`,
    };
  }

  // ── the end of a lease ──────────────────────────────────────────────────────────────────────────────────────

  /** Ends a lease (queued or granted); false when it already ended. Whoever waits behind it is served. */
  end(id: number, reason: Reason, exitCode?: number): boolean {
    const r = this.row(id);
    if (!r || r.state === 'released') return false;
    const now = this.now();
    this.db.prepare(`UPDATE leases SET state = 'released', released_at = ?, release_reason = ?, exit_code = ? WHERE id = ?`).run(now, reason, exitCode ?? null, id);
    this.hq.store.emit('lease.released', r.identity, { lease: leaseName(id), class: r.class, machine: r.machine, reason, held_ms: r.granted_at ? now - r.granted_at : 0, exit_code: exitCode ?? null });
    this.promote(r.machine);
    // Nobody looks at its terminal: what hq ended, or lost, its worker hears. What he cancelled, or closed his task over, he knows.
    if (detached(r) && ['abandoned', 'unclaimed', 'connection-lost', 'timeout'].includes(reason)) {
      this.tellRun(r, r.attached_at ? `נעצרה באמצע: ${reason === 'timeout' ? `היא הגיעה לתקרה של ${mins(this.hardMs(r))} דקות` : 'התהליך שלה נעלם'}` : 'יצאה מהתור ולא רצה: התהליך שחיכה בשבילה נעלם', 'אם היא עוד נחוצה, להריץ שוב.');
    }
    return true;
  }

  /** What came of a run that went on without a terminal, to whoever asked for it. */
  private tellRun(r: LeaseRow, what: string, more: string, errors = false): void {
    const file = join(this.hq.cfg.stateDir, LOG_DIR, leaseName(r.id));
    const log = r.attached_at ? ` הפלט המלא: \`${file}.log\`${errors ? `, והשגיאות (stderr): \`${file}.err\`` : ''}${r.machine === LOCAL ? '' : ', במכונה של העבודה'}.` : '';
    this.hq.mailbox.tell({
      msg_id: `${leaseName(r.id)}-ended`, from: 'hq', to: r.identity, kind: 'system', priority: 'next', ...(r.task ? { ref: `task-${r.task}` } : {}),
      body: `הריצה שהמשיכה ברקע ${what}. ${r.note ? `\`${r.note}\` ` : ''}(${leaseName(r.id)}, ${r.class}).${log}\n${more}`,
    });
  }

  /** A closed shift gives up everything it holds or waits for, except what goes on without it. */
  releaseShift(shift: string): void {
    const rows = this.db.prepare(`SELECT id, run_key FROM leases WHERE shift = ? AND state != 'released'`).all(shift) as Pick<LeaseRow, 'id' | 'run_key'>[];
    for (const r of rows) if (!detached(r)) this.end(r.id, 'shift-ended');
  }

  private releaseCall(b: Record<string, unknown>): LeaseReply {
    const identity = asS(b.identity);
    if (!identity) throw new LeaseError(400, 'release: identity is required');
    const id = this.idOf(b.lease);
    const r = this.row(id);
    if (!r || r.identity !== identity) throw new LeaseError(404, `release: no lease ${b.lease} of ${identity}`);
    const ended = this.end(id, r.state === 'queued' ? 'cancelled' : 'released');
    const note = ended && r.attached_at ? ' company-run עוצר את הפקודה שרצה תחתיה בדקות הקרובות.' : '';
    return { status: 'released', lease: leaseName(id), machine: r.machine, message: ended ? `${leaseName(id)} שוחררה.${note}` : `${leaseName(id)} כבר הסתיימה (${REASON_HE[r.release_reason ?? 'released']}).` };
  }

  // ── company-run ─────────────────────────────────────────────────────────────────────────────────────────────

  /** The lease company-run speaks of. It sends the identity of its shift when it has one (the environment of a shift): another's lease is not found. */
  private ofRun(b: Record<string, unknown>, op: string): LeaseRow {
    const r = this.row(this.idOf(b.lease));
    if (!r || (asS(b.identity) && b.identity !== r.identity)) throw new LeaseError(404, `${op}: no lease ${b.lease}`);
    return r;
  }

  /**
   * The terminal of a run is about to end, and the run goes on without it: one that waits keeps its place, one that runs runs on.
   * From here it is its worker's (`caller` is not asked), and its end is a message.
   */
  private detach(b: Record<string, unknown>): LeaseReply {
    const r = this.ofRun(b, 'detach');
    if (r.state === 'released' || !r.run_key || detached(r)) return this.reply(r);
    const again = asS(b.again);
    if (!again || !/^\w+$/.test(again)) throw new LeaseError(400, 'detach: again is required');
    this.db.prepare('UPDATE leases SET run_key = ?, note = COALESCE(note, ?), polled_at = ? WHERE id = ?').run(`${BG}${again}:${r.run_key}`, asS(b.command)?.slice(0, 160) ?? null, this.now(), r.id);
    this.hq.store.emit('lease.detached', r.identity, { lease: leaseName(r.id), class: r.class, machine: r.machine, state: r.state });
    return this.reply(this.row(r.id)!);
  }

  /** company-run takes a granted lease: the ceiling of the scope and the environment of the command. */
  private attach(b: Record<string, unknown>): RunPlan {
    const r = this.ofRun(b, 'attach');
    if (asS(b.run) && b.run !== keyOf(r)) throw new LeaseError(409, `${leaseName(r.id)} עברה לפקודה אחרת`);
    if (r.state !== 'granted') {
      throw new LeaseError(409, r.state === 'queued' ? `${leaseName(r.id)} עדיין בתור: מחכים ל-granted מ-\`reserve\` לפני company-run` : `${leaseName(r.id)} הסתיימה (${REASON_HE[r.release_reason ?? 'released']}): \`reserve\` מחדש`);
    }
    const now = this.now();
    this.db.prepare('UPDATE leases SET attached_at = COALESCE(attached_at, ?), beat_at = ? WHERE id = ?').run(now, now, r.id);
    const { cls } = this.classOf(r.project, r.class);
    const props = scopeProps({ memMb: r.mem_mb, cpu: r.cpu });
    return { lease: leaseName(r.id), class: r.class, memoryMax: props.memoryMax, cpuWeight: props.cpuWeight, cpuQuota: props.cpuQuota, env: cls?.env ?? {}, remainingMs: Math.max(0, this.hardMs({ ...r, attached_at: now }) - (now - (r.granted_at ?? now))), task: r.task };
  }

  /** A sign of life from company-run, answered with whether the lease still stands. */
  private beat(b: Record<string, unknown>): { state: string; reason?: string; remaining_ms?: number } {
    const r = this.ofRun(b, 'beat');
    if (r.state !== 'granted') return { state: 'released', reason: r.release_reason ?? 'released' };
    const now = this.now();
    this.db.prepare('UPDATE leases SET beat_at = ? WHERE id = ?').run(now, r.id);
    return { state: 'granted', remaining_ms: Math.max(0, this.hardMs(r) - (now - (r.granted_at ?? now))) };
  }

  /** The command under company-run ended: the lease is released with its exit code. `memory`: its ceiling stopped it; the answer says which time it is. */
  private finish(b: Record<string, unknown>): { ok: true; times?: number } {
    const r = this.ofRun(b, 'finish');
    const code = typeof b.exit_code === 'number' ? b.exit_code : undefined;
    const ended = this.end(r.id, 'exited', code);
    const m = b.memory as { cmd?: unknown; cwd?: unknown } | undefined;
    const cmd = m && Array.isArray(m.cmd) && m.cmd.length && typeof m.cwd === 'string' ? m.cmd.map(String) : null;
    const times = cmd ? this.hq.memoryLimit.stopped(r.identity, runKey(cmd, m!.cwd as string), { shift: r.shift, lease: leaseName(r.id), limit_mb: r.mem_mb }) : undefined;
    // `orphan`: its terminal went away without a word, so nobody saw the end there.
    if (ended && (detached(r) || b.orphan === true)) {
      const out = (asS(b.output) ?? '').trim();
      this.tellRun(r, `הסתיימה עם קוד יציאה ${code ?? 'לא ידוע'}, אחרי ${mins((r.granted_at ?? r.created_at) - r.created_at)} דקות בתור ו-${mins(this.now() - (r.granted_at ?? this.now()))} דקות ריצה`,
        `${cmd ? `${memoryStopText({ command: cmd.join(' '), limitMb: r.mem_mb, where: 'queue', times: times! })}\n` : ''}${out ? `סוף הפלט:\n${out}` : 'היא לא כתבה פלט.'}`, b.errors === true);
    }
    return { ok: true, ...(times ? { times } : {}) };
  }

  // ── sweep ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Every few seconds: what ran out, what stopped answering, what nobody takes, and then whoever waits is served. */
  sweep(): void {
    this.cpuNow(LOCAL); // a reading every sweep, so the minute behind the resources screen is a real minute
    const now = this.now();
    // After hq itself was down the beats could not arrive: the clock of a beat starts when hq did.
    for (const r of this.list()) {
      if (detached(r) && r.task && ['done', 'closed'].includes((this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(r.task) as { state: string } | undefined)?.state ?? '')) { this.end(r.id, 'task-closed'); continue; }
      if (r.state === 'queued') {
        // A run could not ask while hq was down: its silence counts from when hq is up.
        if (r.run_key ? now - Math.max(r.polled_at, this.startedAt) > RUN_LOST_MS : now - r.polled_at > ABANDONED_MS) this.end(r.id, 'abandoned');
        continue;
      }
      const sh = r.shift && !detached(r) ? this.db.prepare('SELECT state FROM shifts WHERE id = ?').get(r.shift) as { state: string } | undefined : undefined;
      if (r.shift && !detached(r) && (!sh || sh.state === 'ended' || sh.state === 'dead')) this.end(r.id, 'shift-ended');
      else if (now - (r.granted_at ?? now) > this.hardMs(r)) this.end(r.id, 'timeout');
      else if (r.attached_at && now - Math.max(r.beat_at ?? 0, this.startedAt) > BEAT_LOST_MS) this.end(r.id, 'connection-lost');
      else if (!r.attached_at && now - Math.max(r.granted_at ?? now, r.run_key ? this.startedAt : 0) > (r.run_key ? RUN_LOST_MS : UNCLAIMED_MS)) this.end(r.id, 'unclaimed');
      else if (r.attached_at && !r.renewed_at && now - (r.granted_at ?? now) > r.timeout_ms) this.renewed(r);
    }
    this.sweepWaits = { read: null };
    try {
      for (const m of this.machines()) this.promote(m);
      this.yieldToUrgent();
    } finally { this.sweepWaits = null; }
  }

  /**
   * Task 3367: a p0 waits for a machine's load or memory, and leases of a lower priority run there. Each one's worker hears
   * it once (by msg_id): finish soon or stop, and release. hq stops nothing itself (his decision, 22/10, on the other side).
   * One still held URGENT_ESCALATE_MS later goes to the manager, once per p0, with every such lease on the machine.
   */
  private yieldToUrgent(): void {
    const now = this.now();
    for (const m of this.machines()) {
      const u = this.urgentFor(m);
      if (!u) continue;
      // There is room for it now: start it, not in the scheduler's next minute. Until it starts the gate keeps the room.
      if (u.ready) {
        this.hq.store.bg(this.hq.scheduler.fill(), 'leases.urgent');
        if (this.sweepWaits) this.sweepWaits.read = null;
        continue;
      }
      // It waits only for the p0 before it (task 3602): a lease that ends now would not start it sooner. New ones still wait behind it.
      if (u.turn) continue;
      const held = this.granted(m);
      // They hold nothing it could have, unless the machine stalls on memory: then it waits for the stall, and they may be the cause.
      if (this.inKept(m, held) && !(m === LOCAL && this.stalled())) continue;
      const lower = held.filter((r) => r.priority > 0);
      const task = u.ref ?? `משימה ${u.id}`;
      const late: LeaseRow[] = [];
      for (const r of lower) {
        const told = this.hq.mailbox.tell({
          msg_id: `lease-${r.id}-urgent-t${u.id}-${u.since}`, from: 'hq', to: r.identity, kind: 'system', priority: 'now',
          body: `משימה דחופה (p0) מחכה להתחיל ב-${m}, כי השרת עמוס: ${task} (${u.title}). ההזמנה שלך ${leaseName(r.id)} (${r.class}${r.task ? `, משימה ${r.task}` : ''}) ` +
            `תופסת שם מקום. לסיים בדקות הקרובות, או לעצור את הריצה ולשחרר (\`release\` עם \`lease: "${leaseName(r.id)}"\`), ולהמשיך אחרי שהמשימה הדחופה עלתה. ` +
            `hq לא עוצר אותה בעצמו. עד שהמשימה הדחופה עולה, ריצה כבדה חדשה ב-${m} מחכה בתור.`,
        });
        if (now - told.created_at >= URGENT_ESCALATE_MS) late.push(r);
      }
      if (!late.length) continue;
      this.hq.mailbox.tell({
        msg_id: `lease-urgent-t${u.id}-${u.since}-${m}-escalate`, from: 'hq', to: this.hq.cfg.managerId, kind: 'system', priority: 'next',
        body: `משימה דחופה (p0) ${task} (${u.title}) מחכה להתחיל ב-${m} כי השרת עמוס, והזמנות בעדיפות נמוכה יותר עוד רצות שם ${mins(URGENT_ESCALATE_MS)} דקות אחרי שהעובדים שלהן שמעו על זה:\n` +
          late.map((r) => `- ${leaseName(r.id)} · ${this.holderText(r)} · \`${r.identity}\``).join('\n') +
          `\nhq לא עוצר הזמנות בעצמו. אפשר לדבר עם העובד, או לעצור את הריצה שלו.`,
      });
    }
  }

  private stalled(): boolean {
    try { return memPressure(this.hq.cfg.capacity, this.hq.scheduler.memInfo()).stalled; } catch { return false; } // not Linux
  }

  /** What it asked passed and company-run still beats: the lease goes on, up to its upper ceiling. Whoever waits sees it in what the queue says. */
  private renewed(r: LeaseRow): void {
    const now = this.now();
    this.db.prepare('UPDATE leases SET renewed_at = ? WHERE id = ?').run(now, r.id);
    const max = this.hardMs(r);
    this.hq.store.emit('lease.renewed', r.identity, { lease: leaseName(r.id), class: r.class, machine: r.machine, asked_ms: r.timeout_ms, max_ms: max, waiting: this.queue(r.machine).length });
  }
}
