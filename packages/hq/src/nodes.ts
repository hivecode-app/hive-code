// Remote nodes: task shifts also run on other machines, over ssh (task 199, "קיצור התור"). Leads, residents and
// everything with a browser stay here; a node takes task workers only, of the projects it lists.
//
// A node mirrors this machine's paths: the same $HOME (/home/ran, a directory there, not a user), the same
// checkouts, the same state dir. So a task's worktree, a shift's socket and its shift dir are one path on both sides,
// and nothing in the store needs to know where a path lives. scripts/node-install.sh sets a node up.
//
// One ssh master per node (ControlMaster) carries everything:
//   -R <state>/hq.sock → our hq.sock: the MCP `company` of a shift there reaches this hq;
//   -L <state>/shifts/<id>.sock per shift, added with `-O forward`: hq talks to the shift-host there as to a local one;
//   commands (systemctl, the worktree ops of workspace-cli.ts, the health read) over the same connection.
// The master is a child of hq: an hq restart opens it again, and attach() forwards each live shift again.
import { spawn, type ChildProcess } from 'node:child_process';
import { execFile } from './spawner.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { BaseFetchFailed, FETCH_FAILED, type Charter, type Checkout, type CloseResult, type Worktree } from './workspace.ts';
import type { TaskTmpResult } from '../../../scripts/disk-clean.mjs';
import type { SweepInput, WorktreeSweep } from './leftovers-gc.ts';
import type { Launcher, LaunchSpec } from './shifts.ts';
import { hostArgs, NodeGone, shiftUnit, TokenDrift } from './shifts.ts';
import { CpuMeter, parseCpuStat } from './proc.ts';

/** A machine in hq.config.json `nodes`. */
export interface NodeDef {
  /** Its name on the board and in the toggle `node:<name>`; also the shifts' `machine`. */
  name: string;
  /** user@host for ssh. */
  ssh: string;
  /** ssh -i; none = ssh's own default keys. */
  identityFile?: string | null;
  /** Projects whose tasks may run there (their checkouts exist there, with what they need to build). */
  projects: string[];
  /** More repos to copy there at the same path, that a project needs beside its checkouts (scripts/node-install.sh), e.g. ~/projects/whatsmeow. */
  mirror?: string[];
  /** The safety stop there, and what is kept for heavy runs and for the workers' growth, instead of what follows its size (config.ts capacityFor). */
  maxSlots?: number;
  runsMb?: number;
  burstMb?: number;
  /** No new shift while the 1-minute load average per CPU is above this. */
  maxLoad: number;
  /**
   * A machine with a user of its own (the laptop, ci-host): the shifts run as that user, and node-install leaves its ~/.claude,
   * git identity, gh login and packages as they are. Not a login: a shift there runs on the account's token like anywhere (#398).
   */
  ownLogin?: boolean;
  /** A laptop: it sleeps and leaves the network. On battery it takes no new shift; its tasks do not wait for it (PORTABLE_AWAY_MS). */
  portable?: boolean;
  /** Memory kept free there for its own user, instead of what follows its size (the laptop: ran works on it). */
  reserveMb?: number;
  /**
   * What it has beyond the baseline every node has (the checkouts, the toolchains, the clusters, the registry, the
   * projects' keys): a task labeled with a need (NEED_LABELS) goes only to a node that has it. ci-host has neither: no
   * KVM for an emulator, no browser of his.
   */
  has?: Capability[];
  /**
   * `scripts/node-install.sh <node> --keys` ran there: ssh to the clusters and to the main server, the registry login and the projects' keys
   * (hq.config.json `nodeKeys`), at the same paths as here. Without it a node has the checkouts and the toolchains only:
   * its workers hear so (nodeNote), and the scheduler prefers a node with keys (placeFor).
   */
  keys?: boolean;
}

/** What a node may have beyond the baseline. The main server has all of them. */
export type Capability = 'emulator' | 'browser';

export const LOCAL = 'local';
export const nodeToggle = (name: string) => `node:${name}`;

/**
 * A task goes to whichever machine has room, a node included (ran, 22/10/2026: «ששתי השרתים יתנו מהכוח חישוב
 * שלהם»; 08/11/2026: «מלא עבודה מלא עומס מצטבר במקום אחד במקום לחלק את זה נורמלי»). A node with `keys` has the
 * checkouts, the toolchains, ssh to the clusters, the registry login and the projects' keys (scripts/node-install.sh), so
 * what keeps a task off a node is only what a node lacks (`has`): an emulator, the browser, or the main server itself (an hq
 * deploy, its state dir). `open_team` `needs`, or a worker there that finds something missing (`status` state
 * `needs-local`, Scheduler.moveLocal). Until 22/10 it was the other way round, `remote-ok` opting in; that label means nothing now.
 */
export const NEEDS_LOCAL = 'needs-local';

/** A need → its label. `main-server` is NEEDS_LOCAL: no node has the main server. */
export const NEED_LABELS = { emulator: 'needs-emulator', browser: 'needs-browser', 'main-server': NEEDS_LOCAL } as const;
export type Need = keyof typeof NEED_LABELS;

/** Label → the capability a node needs for it; null = the main server only. `needs-simulator` is the old name of needs-emulator. */
const LABEL_NEEDS: Record<string, Capability | null> = { [NEEDS_LOCAL]: null, 'needs-browser': 'browser', 'needs-emulator': 'emulator', 'needs-simulator': 'emulator' };

/** open_team `needs` (and the old `local: true`, read as main-server) → its labels; null = a value that is not a need. */
export function needsToLabels(needs: unknown, local = false): string[] | null {
  const list = needs == null ? [] : Array.isArray(needs) ? needs : [needs];
  if (list.some((x) => typeof x !== 'string' || !(x in NEED_GUARD))) return null;
  const labels = [...new Set([...(list as Need[]), ...(local ? ['main-server' as const] : [])].map((x) => NEED_LABELS[x]))];
  return labels;
}
const NEED_GUARD: Record<string, true> = Object.fromEntries(Object.keys(NEED_LABELS).map((k) => [k, true]));

/** Whether a task with these labels may run on this node (the main server runs all of them). */
export function nodeCanHost(def: Pick<NodeDef, 'has'>, labels: string[]): boolean {
  return labels.every((l) => {
    if (!(l in LABEL_NEEDS)) return true;
    const cap = LABEL_NEEDS[l];
    return cap != null && (def.has ?? []).includes(cap);
  });
}

export interface NodeStatus {
  up: boolean; at: number; error: string | null;
  totalMb: number; availableMb: number; load1: number; cpus: number;
  /** Task 2278: the share of its CPU idle over the last minute (CpuMeter); absent until two reads are far enough apart. */
  cpuIdlePct?: number | null;
  /** On battery (a laptop unplugged); null = no power supply to read (a server). */
  onBattery?: boolean | null;
  /** Down: since its first failed poll in a row (the watchdog's NODE_AWAY_MS counts from it). In memory: an hq restart starts it again. */
  downSince?: number;
}

/**
 * A task placed on a portable node that has had no room for it this long (asleep, off the network, on battery, its user
 * needs the memory) goes back to the queue and runs elsewhere (scheduler fill). A shift of it that slept there through
 * its end is disabled when the node answers again (ShiftManager.releaseEnded).
 */
export const PORTABLE_AWAY_MS = 10 * 60_000;

/**
 * A shift on a node that does not answer while the node itself does not answer is not dead yet, this long: hq's own way
 * out may be what is down (22/11: hq-host lost its outbound network for minutes at a time while ci-host and its shifts were
 * fine, task 2478). Only new starts wait for the node meanwhile (scheduler). Past it, the watchdog's usual rule holds.
 */
export const NODE_AWAY_MS = 10 * 60_000;

/**
 * The node's own bin dir, first on the PATH of every command and shift there (node-install.sh): a private node where
 * the machine's is too old and the user's is not ours to replace, and company-run where /usr/local is not writable.
 */
export const NODE_BIN = '.local/share/agent-company/bin';

/**
 * systemctl for the shift units there: the system manager as root (node-install's unit in /etc/systemd/system), the
 * user's own manager otherwise (its unit in ~/.config/systemd/user, linger on), like the shifts here.
 */
export const SC = `sc() { if [ "$(id -u)" = 0 ]; then systemctl "$@"; else XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user "$@"; fi; };`;

/** Thrown when the node itself could not be reached: the task waits and tries again, it does not leave the queue. */
export class NodeUnreachable extends Error { override name = 'NodeUnreachable'; }

/** ssh runner: args after `ssh`, stdin; resolves stdout, rejects with stderr. Tests substitute it. */
export type SshRun = (args: string[], input?: string, timeoutMs?: number) => Promise<string>;

export const runSsh: SshRun = (args, input, timeoutMs = 60_000) => new Promise((res, rej) => {
  // Through the spawner (spawner.ts): ssh runs every few seconds per node, and a fork from hq froze its loop each time.
  execFile('ssh', args, { input: input ?? '', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 << 20 }, (e, out, stderr) => {
    if (!e) return res(out);
    const err = stderr.slice(-2000).trim();
    const code = typeof e.code === 'number' ? e.code : null;
    // No exit code and no signal: ssh never ran or never answered (ENOENT, the spawner gone): its own message.
    if (code == null && !e.signal) return rej(e);
    rej(Object.assign(new Error(err || (e.signal ? `ssh killed (${e.signal})` : `ssh exit ${code}`)), { code }));
  });
});

/** The /tmp/t<N> of a closed task (task 3209): a du and an rm of one directory, here or on a node. */
export const TASK_TMP_TIMEOUT_MS = 10 * 60_000;
/** The leftovers sweep of a node: it starts nothing new after the first, and ssh gives up at the second. */
export const SWEEP_DEADLINE_MS = 8 * 60_000;
export const SWEEP_TIMEOUT_MS = 15 * 60_000;
/** A worker's files from a node (remote-files.ts): 20 files of up to 200MB over the master. */
export const PULL_TIMEOUT_MS = 10 * 60_000;
/** One argument for the remote shell. */
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** ssh's exit code for "could not connect" (and a dead control master). */
const SSH_FAILED = 255;

/** After a failed connect, this long without trying again (the 30s health poll tries next). */
const FAIL_FAST_MS = 20_000;

export class RemoteNode {
  readonly def: NodeDef;
  readonly ctlPath: string;
  status: NodeStatus | null = null;
  private cpu = new CpuMeter();
  private master: ChildProcess | null = null;
  private opening: Promise<void> | null = null;
  /** The last failed open: within FAIL_FAST_MS everything fails at once, so a down node never stalls a sweep. */
  private failed: { at: number; error: string } | null = null;
  private forwards = new Set<string>();
  private readonly hqSock: string;
  private readonly run: SshRun;
  /** spawns the master; tests substitute it. */
  spawnMaster: (args: string[]) => ChildProcess = (args) => spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] });

  constructor(def: NodeDef, stateDir: string, run: SshRun = runSsh) {
    this.def = def;
    this.hqSock = join(stateDir, 'hq.sock');
    // A short path: unix socket paths are capped at 108 bytes.
    this.ctlPath = join(stateDir, 'nodes', `${def.name}.ctl`);
    this.run = run;
  }

  private base(): string[] {
    return [...(this.def.identityFile ? ['-i', this.def.identityFile] : []),
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10'];
  }

  get connected(): boolean { return !!this.master && this.master.exitCode == null && !this.opening; }

  /** The master connection, opened (again) when it is not up. */
  async ensure(): Promise<void> {
    if (this.connected) return;
    if (this.failed && Date.now() - this.failed.at < FAIL_FAST_MS) throw new NodeUnreachable(this.failed.error);
    this.opening ??= this.open().then(() => { this.failed = null; }, (e: Error) => {
      this.failed = { at: Date.now(), error: e.message };
      throw e;
    }).finally(() => { this.opening = null; });
    return this.opening;
  }

  private async open(): Promise<void> {
    mkdirSync(dirname(this.ctlPath), { recursive: true, mode: 0o700 });
    try {
      // A stale hq.sock there (an old master) makes the -R forward fail: the server does not unlink it.
      await this.run([...this.base(), this.def.ssh, `rm -f ${q(this.hqSock)}`], undefined, 20_000);
    } catch (e) { throw new NodeUnreachable(`${this.def.name}: ${(e as Error).message}`); }
    rmSync(this.ctlPath, { force: true });
    const m = this.spawnMaster([...this.base(), '-M', '-S', this.ctlPath, '-N',
      '-o', 'ControlPersist=no', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      // Our own end of each -L is a shift's socket path here: a file left from an earlier run is replaced.
      '-o', 'StreamLocalBindUnlink=yes',
      '-R', `${this.hqSock}:${this.hqSock}`, this.def.ssh]);
    let err = '';
    m.stderr?.on('data', (d) => { err = (err + String(d)).slice(-1000); });
    m.on('exit', () => { if (this.master === m) { this.master = null; this.forwards.clear(); } });
    this.master = m;
    for (let i = 0; i < 40; i++) {
      if (m.exitCode != null) break;
      if (await this.ctl(['-O', 'check']).then(() => true, () => false)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    m.kill();
    this.master = null;
    throw new NodeUnreachable(`${this.def.name}: ssh master did not come up${err ? `: ${err.trim()}` : ''}`);
  }

  private ctl(args: string[], input?: string, timeoutMs?: number): Promise<string> {
    return this.run(['-S', this.ctlPath, '-o', 'ControlMaster=no', ...this.base(), ...args, this.def.ssh], input, timeoutMs);
  }

  /**
   * A command there, over the master, with this machine's $HOME (the node mirrors it: git's identity, gh's login and
   * the checkouts are under it, not under the ssh user's own home). Unreachable → NodeUnreachable; failing → Error.
   */
  async exec(cmd: string, input?: string, timeoutMs?: number): Promise<string> {
    await this.ensure();
    try {
      return await this.run(['-S', this.ctlPath, '-o', 'ControlMaster=no', ...this.base(), this.def.ssh,
        `export HOME=${q(homedir())} PATH=${q(join(homedir(), NODE_BIN))}:/usr/local/bin:$PATH; ${cmd}`], input, timeoutMs);
    } catch (e) {
      if ((e as { code?: number }).code === SSH_FAILED) throw new NodeUnreachable(`${this.def.name}: ${(e as Error).message}`);
      throw e;
    }
  }

  /** hq reaches the shift-host there at the same socket path here. */
  async forward(sock: string): Promise<void> {
    await this.ensure();
    if (this.forwards.has(sock)) return;
    try { await this.ctl(['-O', 'forward', '-L', `${sock}:${sock}`], undefined, 15_000); }
    catch (e) { throw new NodeUnreachable(`${this.def.name}: forward ${sock}: ${(e as Error).message}`); }
    this.forwards.add(sock);
  }

  async unforward(sock: string): Promise<void> {
    if (!this.forwards.delete(sock) || !this.connected) return;
    await this.ctl(['-O', 'cancel', '-L', `${sock}:${sock}`], undefined, 15_000).catch(() => {});
    rmSync(sock, { force: true });
  }

  /** Memory, load and CPUs there. Never throws: an unreachable node is `up: false` with the reason. */
  async poll(now: number): Promise<NodeStatus> {
    try {
      // ac: 1 when any mains or USB supply is online, 0 when there are such supplies and none is, empty on a server.
      const out = await this.exec(`grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; cut -d' ' -f1 /proc/loadavg; nproc; `
        + `a=; for f in /sys/class/power_supply/*; do case "$(cat "$f/type" 2>/dev/null)" in Mains|USB*) a="$a$(cat "$f/online" 2>/dev/null)";; esac; done; `
        + `case "$a" in '') echo ac:;; *1*) echo ac:1;; *) echo ac:0;; esac; head -1 /proc/stat`, undefined, 20_000);
      const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(out)?.[1] ?? NaN);
      const ac = /^ac:([01]?)$/m.exec(out)?.[1];
      this.cpu.add(now, parseCpuStat(out));
      const [load1, cpus] = out.trim().split('\n').filter((l) => !l.startsWith('ac:') && !l.startsWith('cpu')).slice(-2).map(Number);
      const s = { up: true, at: now, error: null, totalMb: Math.floor(kb('MemTotal') / 1024), availableMb: Math.floor(kb('MemAvailable') / 1024),
        load1: load1 ?? NaN, cpus: cpus ?? NaN, cpuIdlePct: this.cpu.idlePct(), onBattery: ac ? ac === '0' : null };
      if (![s.totalMb, s.availableMb, s.load1, s.cpus].every(Number.isFinite)) throw new Error(`unreadable health: ${out.slice(0, 200)}`);
      this.status = s;
    } catch (e) {
      const downSince = this.status && !this.status.up ? (this.status.downSince ?? this.status.at) : now;
      this.status = { up: false, at: now, error: (e as Error).message.slice(0, 300), totalMb: 0, availableMb: 0, load1: 0, cpus: 0, downSince };
    }
    return this.status;
  }

  /**
   * A directory there → `local` here (not existing yet: scp creates it), over the master (remote-files.ts: what a
   * worker there attaches). Tests substitute it.
   */
  copyFrom = async (remote: string, local: string, timeoutMs = PULL_TIMEOUT_MS): Promise<void> => {
    await this.ensure();
    await new Promise<void>((res, rej) => execFile('scp', ['-r', '-q', '-o', `ControlPath=${this.ctlPath}`, '-o', 'ControlMaster=no', ...this.base(),
      `${this.def.ssh}:${remote}`, local], { timeout: timeoutMs, killSignal: 'SIGKILL' }, (e, _out, stderr) => {
      if (!e) return res();
      const err = new Error(`${this.def.name}: scp ${remote}: ${(stderr || e.message).trim().slice(0, 300)}`);
      rej(e.code === SSH_FAILED ? new NodeUnreachable(err.message) : err);
    }));
  };

  /** git fetch from this node over the master (the preserved ref of a task closed there). */
  gitSsh(): string {
    return ['ssh', '-S', this.ctlPath, '-o', 'ControlMaster=no', ...this.base()].map((a) => (/^[\w./=@:-]+$/.test(a) ? a : q(a))).join(' ');
  }

  close(): void {
    this.master?.kill();
    this.master = null;
    this.forwards.clear();
  }
}

/** The nodes of this hq, by name. */
export class Nodes {
  readonly list: RemoteNode[];
  constructor(defs: NodeDef[], stateDir: string, run?: SshRun) {
    this.list = defs.map((d) => new RemoteNode(d, stateDir, run));
  }
  get(name: string | null | undefined): RemoteNode | undefined {
    return name && name !== LOCAL ? this.list.find((n) => n.def.name === name) : undefined;
  }
  /** ShiftManager's NodeLinks: a shift's socket there, forwarded here. */
  async forward(machine: string, sock: string): Promise<void> {
    const n = this.get(machine);
    if (!n) throw new NodeGone(machine);
    await n.forward(sock);
  }
  close(): void { for (const n of this.list) n.close(); }
}

/**
 * Shifts on a node: hq writes the shift's files here as always (host-args.json, prime.json, the system prompt), sends
 * them to the same paths there, and enables the node's system unit company-shift@<shift> (node-install.sh).
 */
export class RemoteLauncher {
  private node: RemoteNode;
  private stateDir: string;
  constructor(node: RemoteNode, stateDir: string) {
    this.node = node;
    this.stateDir = stateDir;
  }

  /**
   * A Claude shift runs on the token of the account hq chose (#398), like a shift here: hq holds it (accounts.ts) and
   * writes it there for every launch, so an account switch is a switch there too (09/11: ci-host looped on a spent account
   * for two and a half hours while the other had room). What landed there is checked against the sha hq holds. With
   * no token here (accounts.ts onLogin) it runs on the node's own login: its node-oauth-token file, or with ownLogin ~/.claude.
   */
  async launch(spec: LaunchSpec): Promise<{ unit?: string }> {
    const args = hostArgs({ ...spec, oauthTokenFile: null, configDir: null }, this.stateDir);
    const files: Record<string, string> = {};
    // One file per account there, written again at every launch: no copy per shift left behind (tamar, #547).
    const tokenThere = spec.account && /^[\w.@-]+$/.test(spec.account) ? join(this.stateDir, 'accounts', spec.account, 'oauth-token') : null;
    if (spec.oauthTokenFile && !tokenThere) throw new Error(`${this.node.def.name}: account name ${JSON.stringify(spec.account)} is not a plain name`);
    if (spec.oauthTokenFile && tokenThere) {
      files[tokenThere] = readFileSync(spec.oauthTokenFile, 'utf8');
      args['oauth-token-file'] = tokenThere;
    } else if (spec.provider !== 'codex') {
      const own = join(this.stateDir, 'node-oauth-token');
      const there = await this.node.exec(`test -s ${q(own)}`, undefined, 30_000)
        .then(() => true, (e: { code?: unknown }) => { if (e?.code === 1) return false; throw e; });
      if (there) args['oauth-token-file'] = own;
      else if (!this.node.def.ownLogin) throw new Error(`${this.node.def.name}: no login to run on; give an account a token (company account-token)`);
    }
    files[join(this.stateDir, 'shifts', spec.shiftId, 'host-args.json')] = JSON.stringify(args, null, 2);
    for (const f of [join(this.stateDir, 'shifts', spec.shiftId, 'prime.json'), spec.systemPromptFile]) {
      if (f && existsSync(f)) files[f] = readFileSync(f, 'utf8');
    }
    const written = await this.node.exec(`node -e ${q(WRITE_FILES)}`, JSON.stringify(files), 30_000);
    if (spec.oauthTokenFile) {
      let sha: string | undefined;
      try { sha = (JSON.parse(written) as Record<string, string>)[tokenThere!]; } catch { /* below */ }
      if (!sha || sha !== spec.tokenSha) {
        throw new TokenDrift(spec.account ?? '', this.node.def.name,
          `הטוקן של ${spec.account} ב-${this.node.def.name} לא תואם לזה ש-hq מחזיק (sha ${sha?.slice(0, 12) ?? 'לא נקרא'}, ציפינו ${spec.tokenSha?.slice(0, 12) ?? 'לא ידוע'})`);
      }
    }
    await this.node.exec(`${SC} sc reset-failed ${q(spec.unit)} 2>/dev/null; sc enable --now ${q(spec.unit)}`, undefined, 60_000);
    return { unit: spec.unit };
  }

  async kill(shiftId: string, unit: string | null): Promise<void> {
    const u = unit ?? shiftUnit(shiftId);
    await this.node.exec(`${SC} sc disable --now ${q(u)} 2>/dev/null; ! sc is-active --quiet ${q(u)}`, undefined, 60_000)
      .catch((e) => { throw e instanceof NodeUnreachable ? e : new Error(`${u} is still active on ${this.node.def.name} after disable --now`); });
    await this.node.unforward(join(this.stateDir, 'shifts', `${shiftId}.sock`));
  }
}

/** scripts/repo-sync.sh: sent to the node on stdin, so it is this hq's version whatever the engine there is on. */
const REPO_SYNC = join(import.meta.dirname, '..', '..', '..', 'scripts', 'repo-sync.sh');

/**
 * Repos inside a checkout that git there does not track (lumo's server/ and reference/*, which its worktrees link
 * to): a .git one or two levels down, outside the worktrees and node_modules. Like node-install.sh `nested`.
 */
export function nestedRepos(checkout: string, worktreeDir = '.worktrees'): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.git' || e.name === 'node_modules' || (depth === 1 && e.name === worktreeDir)) continue;
      const d = join(dir, e.name);
      if (existsSync(join(d, '.git'))) found.push(d);
      if (depth < 2) walk(d, depth + 1);
    }
  };
  walk(checkout, 1);
  return found.sort();
}

/** Writes {path: content} from stdin, owner-only, atomically (the remote half of RemoteLauncher.launch). */
/** Writes each file (600), then prints the sha256 of each oauth-token as it is there (RemoteLauncher's drift check). */
const WRITE_FILES = `const fs=require('fs'),p=require('path'),h=require('crypto');let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
const sha={};for(const [f,c] of Object.entries(JSON.parse(s))){fs.mkdirSync(p.dirname(f),{recursive:true,mode:0o700});const t=f+'.'+process.pid+'.tmp';fs.writeFileSync(t,c,{mode:0o600});fs.renameSync(t,f);
if(p.basename(f)==='oauth-token')sha[f]=h.createHash('sha256').update(fs.readFileSync(f)).digest('hex');}process.stdout.write(JSON.stringify(sha));})`;

/** Local shifts go to the template launcher, a node's to its RemoteLauncher. */
export class RoutingLauncher implements Launcher {
  private local: Launcher;
  private remote = new Map<string, RemoteLauncher>();
  constructor(local: Launcher, nodes: Nodes, stateDir: string) {
    this.local = local;
    for (const n of nodes.list) this.remote.set(n.def.name, new RemoteLauncher(n, stateDir));
  }
  private of(machine: string | null | undefined): Launcher | RemoteLauncher {
    if (!machine || machine === LOCAL) return this.local;
    const r = this.remote.get(machine);
    if (!r) throw new NodeGone(machine);
    return r;
  }
  // async: a node gone from the config (NodeGone) is a rejection, like every other failure here, never a throw.
  async launch(spec: LaunchSpec): Promise<{ unit?: string }> { return this.of(spec.machine).launch(spec); }
  async kill(shiftId: string, unit: string | null, machine?: string | null): Promise<void> { return this.of(machine).kill(shiftId, unit); }
}

/**
 * A task's worktree on a node: the same Workspaces code, run there by workspace-cli.ts on the node's own checkouts
 * and its copy of the company (synced to ours first, so it reads the same charter). A preserved ref comes back here,
 * into the same checkout path, so closing on a node keeps the work as it does here.
 */
export class RemoteWorkspaces {
  private node: RemoteNode;
  private companyHome: string;
  private engine: string;
  /** git here (fetch of a preserved ref); tests substitute it. */
  fetch: (repo: string, ref: string) => Promise<void>;
  private git: (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<string>;
  /** The commit our company checkout is on: the node's copy goes to it before each op. */
  companySha: () => Promise<string | null>;

  constructor(node: RemoteNode, companyHome: string, engine: string, git?: (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<string>) {
    this.node = node;
    this.companyHome = companyHome;
    this.engine = engine;
    const run = git ?? (async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => (await import('./workspace.ts')).runGit(cwd, args, env));
    this.git = run;
    this.fetch = async (repo, ref) => {
      if (!existsSync(join(repo, '.git'))) return;
      await run(repo, ['fetch', '--quiet', `${this.node.def.ssh}:${repo}`, `+${ref}:${ref}`], { GIT_SSH_COMMAND: this.node.gitSsh() });
    };
    this.companySha = async () => (await run(this.companyHome, ['rev-parse', 'HEAD']).catch(() => '')).trim() || null;
  }

  private async op<T>(body: Record<string, unknown>, timeoutMs = 20 * 60_000): Promise<T> {
    const out = await this.node.exec(`cd ${q(this.engine)} && node packages/hq/src/workspace-cli.ts`,
      JSON.stringify({ ...body, companyHome: this.companyHome, companySha: await this.companySha() }), timeoutMs);
    const line = out.trim().split('\n').pop() ?? '';
    let r: { ok: boolean; result?: T; error?: string };
    try { r = JSON.parse(line) as typeof r; } catch { throw new Error(`${this.node.def.name}: workspace-cli: ${out.slice(-400)}`); }
    if (!r.ok) throw new (r.error?.startsWith(FETCH_FAILED) ? BaseFetchFailed : Error)(`${this.node.def.name}: ${r.error}`);
    return r.result as T;
  }

  /** The charter's checkout by name (the node checks it exists when it creates the worktree). */
  checkout(ch: Charter, name?: string | null): Checkout | null {
    if (ch.checkouts.length === 0) return null;
    const c = name ? ch.checkouts.find((x) => x.name === name) : ch.checkouts[0];
    if (!c) throw new Error(`project ${ch.project} has no checkout "${name}"`);
    return c;
  }

  /**
   * The repos a task there reads beside its worktree, at the commit they are on here: the checkout's nested repos and
   * the node's mirrors (scripts/repo-sync.sh, `<path> <owner/name> <sha>` each). One with no origin here is left out.
   */
  async pins(c: Checkout, worktreeDir?: string): Promise<string[]> {
    const paths = [...nestedRepos(c.path, worktreeDir), ...(this.node.def.mirror ?? []).map((m) => m.replace(/^~(?=\/|$)/, homedir()))];
    const out: string[] = [];
    for (const p of paths) {
      if (!existsSync(join(p, '.git'))) continue;
      const url = (await this.git(p, ['remote', 'get-url', 'origin']).catch(() => '')).trim();
      const slug = url.replace(/^(git@github\.com:|https:\/\/github\.com\/)/, '').replace(/\.git$/, '');
      const sha = (await this.git(p, ['rev-parse', 'HEAD']).catch(() => '')).trim();
      if (slug && slug !== url && sha) out.push(p, slug, sha);
    }
    return out;
  }

  /**
   * Makes the worktree, then brings the pins there. A repo that stays behind (its user's moved on, changes there), or a
   * sync that failed, does not stop the task: it comes back in `stale`, and the worker is told (scheduler prepareWorktree).
   */
  async create(ch: Charter, c: Checkout, task: string): Promise<Worktree> {
    // The worktree first: with no checkout there it fails, and nothing is cloned into a path node-install has not made.
    const w = await this.op<Worktree>({ op: 'create', project: ch.project, checkout: c.name, task });
    const pins = await this.pins(c, ch.worktreeDir);
    if (!pins.length) return w;
    let stale: string[];
    try {
      const out = await this.node.exec(`bash -s -- ${this.node.def.ownLogin ? 1 : 0} ${pins.map(q).join(' ')}`,
        readFileSync(REPO_SYNC, 'utf8'), 10 * 60_000);
      stale = out.split('\n').filter((l) => / stays: /.test(l));
    } catch (e) {
      // The node gone too: the worktree is there already, so it is returned (and recorded); the launch fails and retries.
      stale = [`repo-sync failed: ${(e as Error).message.slice(0, 200)}`];
    }
    return stale.length ? { ...w, stale } : w;
  }

  ensure(path: string, checkout?: string, ch?: Charter): Promise<boolean | 'restored'> {
    return this.op({ op: 'ensure', path, checkout: checkout ?? null, project: ch?.project ?? null });
  }

  async close(path: string, defaultBranch = 'main', keepBranch = false): Promise<CloseResult> {
    const r = await this.op<CloseResult & { repo?: string; branch?: string }>({ op: 'close', path, defaultBranch, keepBranch });
    // What close keeps there comes here too: the preserved ref, and the task's own branch when it has commits it did not
    // delete. Never any other branch: a worker that left its worktree on `main` must not make us fetch `+main:main`
    // into the production checkout (task-288; git refuses a checked-out branch, but the attempt is the danger).
    const task = path.split('/').pop();
    const own = !!r.branch && (r.branch === task || r.branch.startsWith('company-')) && r.branch !== defaultBranch;
    const keep = [r.preserved, r.removed && !r.branchDeleted && own ? `refs/heads/${r.branch}` : null];
    for (const ref of keep) {
      if (!ref || !r.repo) continue;
      try { await this.fetch(r.repo, ref); }
      catch (e) { r.error = `${r.error ? `${r.error}; ` : ''}${ref} stayed on ${this.node.def.name}: ${(e as Error).message}`; }
    }
    delete r.branch;
    delete r.repo;
    return r;
  }

  /**
   * leftovers-gc's rule there (workspace-cli `sweep`). What a close keeps stays there, unlike a task's close: a side
   * directory's name is not unique between machines (a library repo is on all of them), and a fetch would overwrite a ref here.
   */
  sweep(input: SweepInput): Promise<WorktreeSweep> {
    return this.op({ op: 'sweep', sweep: { deadlineMs: SWEEP_DEADLINE_MS, ...input } }, SWEEP_TIMEOUT_MS);
  }

  /** The task's /tmp/t<N> there (task 3209): scripts/task-tmp-clean.mjs, at the same path on the node as here. */
  async removeTaskTmp(task: number, worktree: string): Promise<TaskTmpResult> {
    const out = await this.node.exec(`cd ${q(this.engine)} && node scripts/task-tmp-clean.mjs ${Number(task)} --worktree ${q(worktree)}`, undefined, TASK_TMP_TIMEOUT_MS);
    const line = out.trim().split('\n').pop() ?? '';
    try { return JSON.parse(line) as TaskTmpResult; } catch { throw new Error(`${this.node.def.name}: task-tmp-clean: ${out.slice(-400)}`); }
  }
}
