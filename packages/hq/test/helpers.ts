// Test doubles: a protocol-speaking fake shift-host on a real unix socket, and a launcher that starts it.
import '../../../scripts/lib/test-tmp.mjs'; // tmpdir() with a package.json of its own, also when one file runs by itself
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import type { Server } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LineSplitter, decodeHqFrame, encodeFrame, type HostToHq, type HqToHost, type LoggedFrame, type EngineEvent,
} from '@company/shared';
import { loadConfig, type HqConfig } from '../src/config.ts';
import { Hq, type HqDeps } from '../src/hq.ts';
import type { LaunchSpec, Launcher } from '../src/shifts.ts';
import type { PhoneCallbacks, PhoneSize, TabBrowser } from '../src/tab/browser.ts';
import type { WebSocket as WsSocket } from 'ws';

export class Clock {
  t = Date.UTC(2026, 9, 20, 9, 0, 0); // fixed: fake hosts stamp frames from this clock too
  now = () => this.t;
  advance(ms: number) { this.t += ms; }
}

export type HostMode = 'echo' | 'mute';

type DeliveryRec = { uuid: string; state: 'written' | 'delivered' | 'started' | 'completed' | 'failed' };

/** What survives a host restart for one shift id: the durable log and the delivery map (like the real host). */
export class ShiftDisk {
  log: LoggedFrame[] = [];
  logId = randomUUID();
  delivered = new Map<string, DeliveryRec>();
  /** What claude accepted and never read, by its transcript. No resume delivers it: the host fails it with `resend`. */
  cliQueue: string[] = [];
}

/**
 * Protocol-speaking fake shift-host on a real unix socket. Mirrors the real host where hq depends on it:
 * the log and deliveries persist per shift id across restarts (and `written` turns `failed` on restart),
 * `send` is idempotent on msgId unless retry:true re-sends something never accepted, `stop` replies
 * before the host is gone.
 */
export class FakeHost {
  server: NetServer;
  sent: { msgId: string; text: string; priority: string; retry: boolean; stopIfSafe: boolean }[] = [];
  /** What a real host would say the next `stopIfSafe` send waits for (an unsafe tool running). */
  waitingOn: Record<string, unknown> | null = null;
  /** Accepted by claude and never read: a stop fails them with `resend` before the `exited` frame, as the real host does. */
  unread: string[] = [];
  received: HqToHost[] = [];
  clients = new Set<Socket>();
  sockets = new Set<Socket>();
  spool: { cursor: string; ts: string; event: string; payload: unknown }[] = [];
  spoolAcked: string | null = null;
  /** Requests it takes in and does not answer: `context` = the agent is frozen, `ping` = the host itself. */
  deaf = new Set<string>();
  /** Answers `context` this late. */
  lateMs = 0;
  claudePid: number = process.pid;
  mode: HostMode;
  readonly spec: LaunchSpec;
  readonly disk: ShiftDisk;
  private now: () => number;
  iso() { return new Date(this.now()).toISOString(); }

  constructor(spec: LaunchSpec, mode: HostMode, disk: ShiftDisk, now: () => number = Date.now) {
    this.spec = spec;
    this.mode = mode;
    this.disk = disk;
    this.now = now;
    this.server = createServer((s) => this.onClient(s));
    this.push({ t: 'lifecycle', ts: this.iso(), state: 'starting', sessionId: spec.sessionId, resume: spec.resume } as Omit<LoggedFrame, 'seq'>);
    // Restart of a host on the same log: whatever the run before did not finish is failed (real host: "host restarted").
    this.failUnfinished('host restarted');
  }

  /**
   * Like the real host's failOpenDeliveries: a line the transcript holds was read (`started`), one claude accepted and
   * never read is failed with `resend`. Read here: it is not in the queue, and claude worked after it took it in.
   */
  private failUnfinished(error: string) {
    const worked = (msgId: string) => {
      const at = this.disk.log.findLastIndex((f) => f.t === 'delivery' && f.msgId === msgId && f.state === 'delivered');
      return this.disk.log.slice(at + 1).some((f) => f.t === 'event' && ['text', 'tool_use', 'result'].includes(f.ev.kind));
    };
    const fail = (msgId: string, d: DeliveryRec, resend: boolean) => {
      d.state = 'failed';
      this.push({ t: 'delivery', ts: this.iso(), msgId, uuid: d.uuid, state: 'failed', error, ...(resend ? { resend } : {}) } as Omit<LoggedFrame, 'seq'>);
    };
    for (const [msgId, d] of this.disk.delivered) {
      if (d.state === 'completed' || d.state === 'failed') continue;
      if (d.state !== 'delivered') { fail(msgId, d, false); continue; }
      if (!this.disk.cliQueue.includes(msgId) && !this.unread.includes(msgId) && worked(msgId)) { this.deliveryState(msgId, 'started', true); fail(msgId, d, false); }
      else fail(msgId, d, true);
    }
    this.unread = [];
  }

  get log() { return this.disk.log; }

  listen(): Promise<void> {
    return new Promise((r) => this.server.listen(this.spec.socketPath, () => r()));
  }

  private nextSeq() { return (this.disk.log.at(-1)?.seq ?? 0) + 1; }

  push(f: Omit<LoggedFrame, 'seq'>): LoggedFrame {
    const frame = { ...f, seq: this.nextSeq() } as LoggedFrame;
    this.disk.log.push(frame);
    for (const c of this.clients) c.write(encodeFrame(frame));
    return frame;
  }

  event(ev: EngineEvent) { return this.push({ t: 'event', ts: this.iso(), ev } as Omit<LoggedFrame, 'seq'>); }

  /** Live-only frames (not logged): streaming deltas, spool notifications. */
  live(f: HostToHq) { for (const c of this.clients) c.write(encodeFrame(f)); }

  deliveryState(msgId: string, state: 'started' | 'completed', late = false) {
    const d = this.disk.delivered.get(msgId)!;
    d.state = state;
    return this.push({ t: 'delivery', ts: this.iso(), msgId, uuid: d.uuid, state, ...(late ? { late } : {}) } as Omit<LoggedFrame, 'seq'>);
  }

  private onClient(s: Socket) {
    this.sockets.add(s);
    s.on('close', () => this.sockets.delete(s));
    const write = (f: HostToHq) => s.write(encodeFrame(f));
    const split = new LineSplitter((line) => {
      const f = decodeHqFrame(line);
      this.received.push(f);
      switch (f.t) {
        case 'hello': {
          const lastSeq = this.disk.log.at(-1)?.seq ?? 0;
          write({ t: 'hello', v: 1, info: { shift: this.spec.shiftId, identity: this.spec.identity, sessionId: this.spec.sessionId,
            cwd: this.spec.cwd, logId: this.disk.logId, lastSeq, hostPid: process.pid, claudePid: this.claudePid, claudeProcStart: null,
            claudeVersion: '2.1.303', startedAt: this.iso(), state: 'idle', lastEventAt: null, activeTools: [] } });
          // Protocol: a different logId or since > lastSeq ⇒ replay from 0.
          const since = f.logId !== this.disk.logId || f.since > lastSeq ? 0 : f.since;
          for (const l of this.disk.log) if (l.seq > since) write(l);
          this.clients.add(s);
          write({ t: 'live', lastSeq: this.disk.log.at(-1)?.seq ?? 0 });
          break;
        }
        case 'send': {
          const known = this.disk.delivered.get(f.msgId);
          // retry only re-sends what never got accepted; anything accepted stays single (real host).
          if (known && !(f.retry && (known.state === 'written' || known.state === 'failed'))) {
            write({ t: 'reply', re: f.id, ok: true, data: { ...known } });
            break;
          }
          const uuid = randomUUID();
          this.sent.push({ msgId: f.msgId, text: f.text, priority: f.priority, retry: f.retry === true, stopIfSafe: f.stopIfSafe === true });
          this.disk.delivered.set(f.msgId, { uuid, state: 'written' });
          this.disk.cliQueue = this.disk.cliQueue.filter((id) => id !== f.msgId);
          this.push({ t: 'delivery', ts: this.iso(), msgId: f.msgId, uuid, state: 'written' } as Omit<LoggedFrame, 'seq'>);
          write({ t: 'reply', re: f.id, ok: true, data: { uuid, state: 'written', ...(f.stopIfSafe && this.waitingOn ? { waitingOn: this.waitingOn } : {}) } });
          if (this.mode === 'echo') {
            this.disk.delivered.set(f.msgId, { uuid, state: 'delivered' });
            this.push({ t: 'delivery', ts: this.iso(), msgId: f.msgId, uuid, state: 'delivered' } as Omit<LoggedFrame, 'seq'>);
          }
          break;
        }
        case 'ping': case 'interrupt': case 'status': case 'usage': case 'context':
          if (this.deaf.has(f.t)) break;
          if (f.t === 'context' && this.lateMs) { setTimeout(() => write({ t: 'reply', re: f.id, ok: true }), this.lateMs); break; }
          write({ t: 'reply', re: f.id, ok: true });
          break;
        case 'spool_read':
          write({ t: 'spool', re: f.id, entries: this.spool.filter((e) => !f.cursor || e.cursor > f.cursor),
            cursor: this.spool.at(-1)?.cursor ?? f.cursor, more: false });
          break;
        case 'spool_ack':
          this.spoolAcked = f.cursor;
          write({ t: 'reply', re: f.id, ok: true });
          break;
        case 'stop':
          // Real host: answers right away, then stops claude and exits a little later.
          write({ t: 'reply', re: f.id, ok: true, data: { stopping: true } });
          setTimeout(() => {
            // Already killed (systemd stop waits until the process is gone): a dead host writes nothing more.
            if (this.closed || this.silentExit) return;
            this.exitFrames(0, f.reason);
            void this.close();
          }, 20);
          break;
      }
    });
    s.on('data', (d) => split.push(d));
    s.on('close', () => this.clients.delete(s));
    s.on('error', () => {});
  }

  /** Like the real host's end of a run: what claude took in is settled, then `exited`. */
  exitFrames(exitCode: number, note?: string) {
    this.failUnfinished('claude exited while queued');
    this.push({ t: 'lifecycle', ts: this.iso(), state: 'exited', exitCode, note } as unknown as Omit<LoggedFrame, 'seq'>);
  }
  /** It answers a stop and never reports its exit (killed hard, the machine gone): what claude held is not known. */
  silentExit = false;

  /** Codex, still up: a turn that failed before it read its line (shift-protocol.ts `live`). */
  failLive(msgId: string) {
    const d = this.disk.delivered.get(msgId)!;
    d.state = 'failed';
    this.push({ t: 'delivery', ts: this.iso(), msgId, uuid: d.uuid, state: 'failed', error: 'the turn failed before it was read', resend: true, live: true } as Omit<LoggedFrame, 'seq'>);
  }

  closed = false;
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const c of this.sockets) c.destroy();
    this.clients.clear();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

export class FakeLauncher implements Launcher {
  launches: LaunchSpec[] = [];
  hosts = new Map<string, FakeHost>();
  all: FakeHost[] = [];
  disks = new Map<string, ShiftDisk>();
  kills: string[] = [];
  mode: HostMode = 'echo';
  fail = false;
  closed = false;
  now: () => number = Date.now;

  async launch(spec: LaunchSpec) {
    this.launches.push(spec);
    if (this.fail) throw new Error('systemd-run failed (test)');
    if (this.closed) throw new Error('launcher closed');
    const prev = this.hosts.get(spec.shiftId);
    // Like systemd-run with a unit that is still active: a second host for the same shift is refused.
    if (prev && !prev.closed) throw new Error(`Unit ${spec.unit} or a host for ${spec.shiftId} is still running`);
    rmSync(spec.socketPath, { force: true });
    if (!this.disks.has(spec.shiftId)) this.disks.set(spec.shiftId, new ShiftDisk());
    const h = new FakeHost(spec, this.mode, this.disks.get(spec.shiftId)!, this.now);
    await h.listen();
    if (this.closed) { await h.close(); throw new Error('launcher closed'); }
    this.hosts.set(spec.shiftId, h);
    this.all.push(h);
    return { unit: spec.unit };
  }

  async kill(shiftId: string) {
    this.kills.push(shiftId);
    const h = this.hosts.get(shiftId);
    // Like the real host under `disable --now`: it logs its own `exited` before going away.
    if (h && !h.closed) h.exitFrames(0, 'stopped');
    await h?.close().catch(() => {});
  }

  /** systemd restarted the host (crash after linger, or boot with the unit enabled): same log, new run. */
  async restartBySystemd(shiftId: string, opts: { listen?: boolean } = {}): Promise<FakeHost> {
    const old = this.hosts.get(shiftId)!;
    if (!old.closed) {
      old.exitFrames(143, 'systemd stop');
      await old.close();
    }
    rmSync(old.spec.socketPath, { force: true });
    const h = new FakeHost(old.spec, this.mode, this.disks.get(shiftId)!, this.now);
    if (opts.listen !== false) await h.listen();
    this.hosts.set(shiftId, h);
    this.all.push(h);
    return h;
  }

  async closeAll() {
    this.closed = true;
    for (const h of this.all) await h.close().catch(() => {});
  }
}

// Same shape as company/org.yaml (the contract): teams reference ids, identities carry the people.
/** The shared Chrome, faked: tests never touch the real browser on 9222. */
export class FakeTabBrowser implements TabBrowser {
  targets = new Set<string>(['agent-tab']);
  opened: string[] = [];
  closed: string[] = [];
  released: { targetId: string; tell?: string }[] = [];
  phones: { targetId: string; phone: WsSocket; size: PhoneSize; cb: PhoneCallbacks }[] = [];
  onTargetGone: (targetId: string) => void = () => {};
  onConnected: () => void = () => {};
  async openWindow(url: string) { const id = `win-${this.opened.length + 1}`; this.opened.push(url); this.targets.add(id); return id; }
  /** What each tab shows; a tab not listed is on an ordinary page. */
  urls = new Map<string, string>();
  async hasTarget(id: string) { return this.targets.has(id); }
  async targetUrl(id: string) { return this.targets.has(id) ? (this.urls.get(id) ?? 'https://example.com/') : null; }
  async closeTarget(id: string) { this.closed.push(id); this.targets.delete(id); }
  async attachPhone(targetId: string, phone: WsSocket, size: PhoneSize, cb: PhoneCallbacks) {
    this.phones.push({ targetId, phone, size, cb });
    phone.send(JSON.stringify({ t: 'url', url: 'https://github.com/login' }));
    phone.on('message', (raw) => { if (JSON.parse(raw.toString()).t === 'done') cb.onDone('https://github.com/'); });
  }
  async release(targetId: string, tell?: string) {
    this.released.push({ targetId, tell });
    for (const p of this.phones.filter((x) => x.targetId === targetId)) { if (tell) p.phone.send(JSON.stringify({ t: tell })); p.phone.close(); }
  }
  async clearStale() {}
}

export const ORG_YAML = `
version: 1
owner: ran
owner_name: רן
owner_gender: male
manager: yoav
monitoring_lead: rotem
teams:
  - {id: management, kind: permanent, symbol: account_tree, lead: yoav, members: []}
  - {id: monitoring, kind: permanent, symbol: monitor_heart, lead: rotem, members: []}
  - {id: personal, kind: permanent, symbol: group, lead: eli, members: [amit]}
  - {id: agent-company, kind: project, project: agent-company, symbol: domain, lead: ac-ceo, members: []}
identities:
  - {id: yoav, name: יואב, title: מנהל החברה, symbol: explore, team: management, reports_to: ran, lifecycle: always-on, resident: true}
  - id: rotem
    name: רותם
    title: ראש צוות הניטור
    symbol: shield
    team: monitoring
    reports_to: yoav
    lifecycle: always-on
    automations:
      - {id: prod-probes, what: probe-runner, enabled: true}
      - {id: ci-host-heartbeat, what: heartbeat, enabled: false}
  - {id: eli, name: אלי, title: ראש הצוות האישי, symbol: person, team: personal, reports_to: yoav, lifecycle: always-on}
  - {id: amit, name: עמית, title: מומחה כספים, symbol: payments, team: personal, reports_to: eli, lifecycle: dormant, memory_domain: personal/finance}
  - {id: ac-ceo, name: שירה, title: מנכ"לית agent-company, symbol: architecture, team: agent-company, reports_to: yoav, kind: project, lifecycle: always-on}
`;

export interface TestEnv {
  hq: Hq; cfg: HqConfig; clock: Clock; launcher: FakeLauncher; dir: string;
  telegrams: string[]; webPushes: { endpoint: string; payload: string }[]; tabBrowser: FakeTabBrowser;
  cleanup(): Promise<void>;
}

// A test that never calls cleanup() (or fails before it) left its hq-* in /tmp: 1,076 of them on hq-host by 27/10 (task 798).
// What is still here when the test process exits goes then.
const liveEnvDirs = new Set<string>();
process.on('exit', () => { for (const d of liveEnvDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* a leftover, not a failure */ } } });

export async function makeEnv(opts: { cfg?: Partial<HqConfig>; deps?: HqDeps; projects?: Record<string, string>; noStart?: boolean; org?: string } = {}): Promise<TestEnv> {
  const dir = mkdtempSync(join(tmpdir(), 'hq-'));
  liveEnvDirs.add(dir);
  const company = join(dir, 'company');
  mkdirSync(join(company, 'projects'), { recursive: true });
  mkdirSync(join(dir, 'memory')); // the company's memory/: memory-files writes only where there is one
  writeFileSync(join(company, 'org.yaml'), opts.org ?? ORG_YAML);
  for (const [p, md] of Object.entries(opts.projects ?? {})) writeFileSync(join(company, 'projects', `${p}.md`), md);
  // claudeHome: never the real ~/.claude (its token would go to /api/oauth/profile from a test).
  // A task's /tmp/t<N> goes when it closes (task 3209): never the machine's /tmp from a test, whose task ids are small.
  mkdirSync(join(dir, 'tmp'));
  const cfg = loadConfig({ stateDir: join(dir, 'state'), companyDir: company, port: 0, claudeHome: join(dir, 'claude-home'), appReleaseDir: join(dir, 'app-release'), probeWitness: null, claudeVersion: '2.1.358',
    taskTmp: { dir: join(dir, 'tmp'), dockerBin: join(dir, 'no-docker') },
    // Gathering (mailbox.ts heldUntil) is its own test: elsewhere a worker's message goes in at once, as the tests expect.
    batching: { enabled: false, gatherMs: 10 * 60_000 }, ...opts.cfg });
  // Not by the size of the machine the tests run on. What is kept for heavy runs and growth has its own tests (capacity-machines.test.ts).
  Object.assign(cfg.capacity, { reserveMb: 4096, workerMb: 900, runsMb: 0, burstMb: 0, maxSlots: 64 }, opts.cfg?.capacity);
  // The phone listener stays off unless a test asks for it (it would collide on 7422 across test files).
  cfg.tab.listen = opts.cfg?.tab?.listen ?? null;
  // Never the shared Chrome on 9222 from a test: its tabs are his (rotem 27/10: a run covered them with passkeys and hung).
  cfg.tab.cdpUrl = opts.cfg?.tab?.cdpUrl ?? 'http://127.0.0.1:1';
  cfg.tab.passkeys = opts.cfg?.tab?.passkeys ?? false;
  const clock = new Clock();
  const launcher = new FakeLauncher();
  launcher.now = clock.now;
  const telegrams: string[] = [];
  const webPushes: { endpoint: string; payload: string }[] = [];
  const tabBrowser = new FakeTabBrowser();
  const hq = new Hq(cfg, {
    tabBrowser,
    launcher, now: clock.now,
    telegram: async (t) => { telegrams.push(t); },
    // Never GitHub from a test: every PR a worker reports is merged, unless the test says otherwise.
    ghApi: async (args) => (args[0]!.includes('/commits/') ? '[]' : '{"merged":true,"state":"closed"}'),
    webPush: async (sub, payload) => { webPushes.push({ endpoint: sub.endpoint, payload: payload ?? '' }); },
    ...opts.deps,
    // Never a real `claude -p` on a token from a test.
    accounts: { probe: async () => { throw new Error('no token probe in this test'); }, ...opts.deps?.accounts },
  });
  // Every account has its token (#398), as after `company account-token`: a test of a missing one takes it away.
  hq.accounts.sync();
  for (const a of cfg.accounts) giveToken(hq, a.name);
  hq.scheduler.memInfo = () => ({ totalMb: 23_000, availableMb: 19_000 });
  hq.scheduler.loadInfo = () => ({ load1: 0.5, cpus: 8 });
  // Task 2278: the CPU gate of reserve reads /proc/stat; a test gives it a machine whose CPU it does not know, unless it sets one.
  hq.leases.cpuNow = () => null;
  // No real ping to the latency control (probes.ts controlRound) from a test: one that checks it gives its own.
  hq.probes.controlPing = null;
  // A test's client (fetch, http's global agent) keeps an idle socket for its next call, and drops it on a timer of its own
  // (4 s) a loaded machine runs late, after the server already closed it (keepAliveTimeout, 5 s): the next call got
  // ECONNRESET (task 2292). Here hq's servers never close an idle socket on a clock; stop() closes them all.
  const start = hq.start.bind(hq);
  hq.start = async (o) => {
    await start(o);
    const own = hq as unknown as { api: { server: Server } | null; ingestServer: Server | null };
    for (const s of [own.api?.server, own.ingestServer]) if (s) s.keepAliveTimeout = 0;
  };
  // idle() has no deadline either: HANG_MS names the background work that never ended, instead of a silent hang.
  const idle = hq.store.idle.bind(hq.store);
  hq.store.idle = () => new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`never idle in ${HANG_MS / 1000}s: ${hq.store.busy.join(', ')}`)), HANG_MS);
    idle().then(() => { clearTimeout(t); resolve(); }, (e: unknown) => { clearTimeout(t); reject(e); });
  });
  if (!opts.noStart) await hq.start({ listen: false, timers: false });
  return {
    hq, cfg, clock, launcher, dir, telegrams, webPushes, tabBrowser,
    async cleanup() {
      await hq.stop().catch(() => {});
      await launcher.closeAll();
      rmSync(dir, { recursive: true, force: true });
      liveEnvDirs.delete(dir);
    },
  };
}

/** An account's token, as setToken leaves it (without its probe): the file (600) and its row. */
export function giveToken(hq: Hq, name: string, token = `sk-ant-oat01-test-${name}`): string {
  const file = hq.accounts.tokenPath(name);
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  hq.store.db.prepare('UPDATE accounts SET token_path = ?, token_sha = ?, expires_at = ? WHERE name = ?')
    .run(file, createHash('sha256').update(readFileSync(file)).digest('hex'), hq.store.now() + 365 * 24 * 3600_000, name);
  return file;
}

/**
 * Waits for a condition. It has no deadline of its own: how long a step takes on the wall clock depends on how loaded the
 * machine is (task 2292: load 28 on 8 cores, and waits of 2-8 s failed tests that passed again unchanged). HANG_MS only
 * turns a test that will never get there into a failure that says what it waited for, instead of a hang.
 */
/** What hq sent its workers about `like`, split by whether it waits for their next turn. */
export const wakesFor = (hq: { store: { db: import('better-sqlite3').Database } }, like: string): { waits: number; wakes: number } =>
  hq.store.db.prepare(`SELECT COALESCE(SUM(fyi), 0) AS waits, COALESCE(SUM(1 - fyi), 0) AS wakes FROM messages WHERE from_identity = 'hq' AND to_identity != 'owner' AND id LIKE ?`).get(like) as { waits: number; wakes: number };

export async function until(cond: () => boolean, ...label: [what?: string] | [ms: number, what?: string]): Promise<void> {
  const what = label.find((l) => typeof l === 'string') ?? 'condition';
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > HANG_MS) throw new Error(`never happened: ${what} (${HANG_MS / 1000}s)`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The hang guard of every wait in the tests: not a timing the test relies on, see until(). */
export const HANG_MS = 60_000;

// A real temp repository and a charter over it, for worktree tests (B.5).
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

/** origin (bare) + a checkout on main with one commit and .worktrees/ ignored. */
export function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'ws-'));
  const origin = join(dir, 'origin.git');
  const checkout = join(dir, 'proj');
  git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(dir, 'clone', '--quiet', origin, checkout);
  writeFileSync(join(checkout, '.gitignore'), '.worktrees/\nnode_modules/\n');
  writeFileSync(join(checkout, 'README.md'), 'hi\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '--quiet', '-m', 'init');
  git(checkout, 'push', '--quiet', 'origin', 'HEAD:main');
  return { dir, checkout, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const charter = (checkout: string, status = 'active', machine = hostname()) => `---
project: proj
status: ${status}
repo: hive-owner/proj
machine: ${machine}
checkouts:
  - name: proj
    path: ${checkout}
    default_branch: main
worktree_dir: .worktrees
commands:
  test: npm test
ci: required
ci_check: company-ci
deviations: []
monitoring: []
grants: []
---

# proj
`;

/**
 * A fake memInfo with room for `n` work slots (reserve 4096, workerMb 900) that, like the real one, loses 900MB for every
 * task shift that runs, and each is read as holding it: MemAvailable has the running shifts in it, and they grow no more.
 */
export function memForSlots(hq: Pick<Hq, 'store' | 'scheduler'>, n: number): () => { totalMb: number; availableMb: number } {
  const running = () => hq.store.db.prepare(`SELECT id FROM shifts WHERE state IN ('starting','live') AND task_id IS NOT NULL`).pluck().all() as string[];
  hq.scheduler.shiftsMb = () => ({ now: new Map(running().map((id) => [id, 900])), peakMb: 0 });
  return () => ({ totalMb: 23_000, availableMb: 4096 + n * 900 + 100 - 900 * running().length });
}

/** A paired device's token: the owner, where the api-token is only a worker or a script. */
export const pairDevice = (hq: Hq): string => hq.auth.pair(hq.auth.createPairCode({ kind: 'admin' }).code, 'test phone', 'test').token;
