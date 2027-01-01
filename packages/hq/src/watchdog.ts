// Deterministic watchdog (B.5), every 15s per shift:
//   alive       — claude pid exists and /proc starttime matches what we recorded (pid reuse guard)
//   progressing — last stream event recent
//   stuck       — in a turn, no event for 10 min, no long tool running → nudge → interrupt → new shift with handoff
//   dead        — needs TWO signals ("failed probes are not proof of death"): process gone AND host unreachable,
//                 or the same single signal on two consecutive sweeps. Then: resurrect (resume) if it has work.
//   no answer   — the agent does not answer hq for unresponsiveActMs → interrupt → half of that later, a restart. While a
//                 command of its runs, its memory is throttled or its machine is loaded (worker-load.ts), it gets
//                 unresponsiveBusyMs, and so does a host that is up and does not answer: on 25-31/12 seven of nine restarts
//                 hit workers short of memory, whose late answers hq did not wait for.
// Also: rest an idle non-resident shift after 20 min (B.2), unless background work of its own still runs (#175).
// A shift on a node (nodes.ts) has no process here to look at: its host socket, through the ssh forward, is the signal.
// While the node itself does not answer, that signal says nothing about the shift: it is suspect, not dead, for NODE_AWAY_MS.
import type { HqConfig } from './config.ts';
import type { Store } from './store.ts';
import { hasPendingMail, type Mailbox } from './mailbox.ts';
import type { Inbox } from './inbox.ts';
import { QuotaParked, type ShiftManager, type ShiftRow } from './shifts.ts';
import { procStart } from './proc.ts';
import { markStuck, workerTask } from './permission-mode.ts';
import { NODE_AWAY_MS, type NodeStatus } from './nodes.ts';
import type { WorkerLoad } from './worker-load.ts';

export type Health = 'alive' | 'progressing' | 'stuck' | 'dead' | 'suspect';

export class Watchdog {
  procCheck: (pid: number) => string | null = procStart;
  /** rotation.ts (set by hq): asks a big lead for its handoff before the rest, and compacts it in a quiet moment. */
  rotator: { beforeRest(s: ShiftRow): boolean; compactIfDue(s: ShiftRow): boolean } | null = null;
  /** model-switch.ts (set by hq): a run below the configured model, or on an old Claude Code, starts again in a quiet moment. */
  modelSwitch: { due(s: ShiftRow): boolean; resting(s: ShiftRow): void; back(s: ShiftRow): Promise<void> } | null = null;
  /** hq: a node's state, polled now (one poll per node at a time); null = no such node. */
  nodeStatus: ((machine: string) => Promise<NodeStatus | null>) | null = null;
  /** worker-load.ts (set by hq): what could make a worker slow to answer, and what ran in it. */
  load: (s: ShiftRow) => Promise<WorkerLoad> = async () => ({ slow: null, tools: [] });
  /** Hosts that do not answer, since when; and the silence each worker was last said to be given more time in. */
  private hostSilent = new Map<string, number>();
  private waitSaid = new Map<string, number>();
  private nodesNow = new Map<string, Promise<NodeStatus | null>>();

  private store: Store;
  private cfg: HqConfig;
  private shifts: ShiftManager;
  private mailbox: Mailbox;
  private inbox: Inbox;
  constructor(store: Store, cfg: HqConfig, shifts: ShiftManager, mailbox: Mailbox, inbox: Inbox) {
    this.store = store;
    this.cfg = cfg;
    this.shifts = shifts;
    this.mailbox = mailbox;
    this.inbox = inbox;
  }

  async sweep(): Promise<Record<string, Health>> {
    const out: Record<string, Health> = {};
    // One poll per node a sweep, whatever the number of its shifts: in an outage each poll waits out its timeout.
    this.nodesNow = new Map();
    const active = this.shifts.active();
    const up = new Set(active.map((s) => s.id));
    for (const m of [this.hostSilent, this.waitSaid]) for (const id of m.keys()) if (!up.has(id)) m.delete(id);
    for (const s of active) {
      if (s.kind === 'foreign') continue;
      if (this.cfg.codexLean && s.account !== 'codex') continue;
      out[s.id] = await this.check(s);
    }
    return out;
  }

  private async check(s: ShiftRow): Promise<Health> {
    if (this.shifts.stopDone(s.id)) return 'alive';
    const now = this.store.now();
    // Signal 1: the process.
    let procOk: boolean | null = null; // null = not known yet (still starting), or on a node (its pid is there, not here)
    const remote = (s.machine ?? 'local') !== 'local';
    if (s.pid && !remote) {
      const st = this.procCheck(s.pid);
      procOk = st != null && (s.proc_start == null || st === s.proc_start);
    }
    // Signal 2: the host socket.
    let conn = this.shifts.connection(s.id);
    if (!conn) {
      await this.shifts.attach(s, 1, 0);
      conn = this.shifts.connection(s.id);
    }
    const hostOk = conn ? await conn.ping(3000) : false;
    if (remote && !hostOk && this.nodeStatus) {
      let p = this.nodesNow.get(s.machine!);
      if (!p) this.nodesNow.set(s.machine!, p = this.nodeStatus(s.machine!).catch(() => null));
      const st = await p;
      const since = st && !st.up ? (st.downSince ?? st.at) : null;
      if (since != null && this.store.now() - since < NODE_AWAY_MS) {
        // A failed ping from before the outage does not add up with one after it: two in a row are about the shift.
        if (s.dead_signals) this.shifts.setFields(s.id, { dead_signals: 0 });
        this.store.emit('watchdog.suspect', s.identity, { shift: s.id, procOk, hostOk, nodeDown: s.machine });
        return 'suspect';
      }
    }
    if (hostOk) this.hostSilent.delete(s.id);
    else if (!this.hostSilent.has(s.id)) this.hostSilent.set(s.id, now);
    const act = this.cfg.timers.unresponsiveActMs;
    const silent = (x: ShiftRow) => { const since = this.silentSince(x); return since != null && now - since >= act; };
    const load = procOk === false || !hostOk || silent(s) ? await this.load(s) : null;
    // The awaits above can take seconds; another loop may have stopped or resumed this shift meanwhile.
    const fresh = this.shifts.get(s.id);
    if (!fresh || fresh.started_at !== s.started_at || this.shifts.stopDone(s.id) || (fresh.state !== 'starting' && fresh.state !== 'live')) return 'alive';
    s = fresh;

    if (s.state === 'starting' && procOk === null) {
      // Booting: dead only if the host never comes up within the delivery window.
      if (!hostOk && now - s.started_at > this.cfg.timers.deliveryTimeoutMs) return this.declareDead(s, 'never came up');
      return 'alive';
    }
    // On a node its process is not seen from here: only a loaded node explains it there.
    const hostUp = remote ? load?.slow != null : procOk === true && s.host_pid != null && this.procCheck(s.host_pid) != null;
    if (!hostOk && hostUp && this.waits(s, this.hostSilent.get(s.id)!, load, 'host')) {
      if (s.dead_signals) this.shifts.setFields(s.id, { dead_signals: 0 });
      return 'suspect';
    }
    const signals = (procOk === false ? 1 : 0) + (hostOk ? 0 : 1);
    if (signals === 2 || (signals === 1 && s.dead_signals >= 1)) {
      return this.declareDead(s, procOk === false ? 'process gone' : 'host unreachable', load);
    }
    if (signals === 1) {
      this.shifts.setFields(s.id, { dead_signals: s.dead_signals + 1 });
      this.store.emit('watchdog.suspect', s.identity, { shift: s.id, procOk, hostOk });
      return 'suspect';
    }
    if (s.dead_signals) this.shifts.setFields(s.id, { dead_signals: 0 });

    // bet 4: the agent does not answer while its host is fine = frozen, unless something explains the silence.
    const since = this.silentSince(s);
    if (s.state === 'live' && since != null && silent(s)) {
      if (this.waits(s, since, load, 'agent')) return 'suspect';
      const seen = { shift: s.id, since, silent_s: Math.round((now - since) / 1000), command: s.long_tool === 1, ...load };
      if (!s.interrupted_at) {
        this.store.emit('watchdog.unresponsive', s.identity, seen);
        try { await this.shifts.interrupt(s.id); } catch { /* next round */ }
        this.shifts.setFields(s.id, { interrupted_at: now });
      } else if (now - s.interrupted_at >= act / 2) {
        this.store.emit('watchdog.restart', s.identity, seen);
        await this.shifts.stop(s.id, 'unresponsive', s.started_at);
        if (s.task_id == null) await this.shifts.request(s.identity, { reason: 'resurrect', kind: s.kind });
      }
      return 'stuck';
    }

    const last = s.last_event_at ?? s.started_at;
    const quiet = now - last;
    if (s.in_turn && !s.long_tool && quiet >= this.cfg.timers.stuckAfterMs) {
      await this.unstick(s, now);
      return 'stuck';
    }
    // A finished worker he wrote to: up for a short while after its last answer, never compacted, then finished again.
    if (s.kind === 'chat') {
      if (!s.in_turn && quiet >= this.cfg.timers.chatRestMs && !this.hasPending(s.identity)) await this.shifts.stop(s.id, 'task_done', s.started_at);
      return quiet < 60_000 ? 'progressing' : 'alive';
    }
    // Background work still running (CI, a simulator): its end is told only to a live process, so a rest loses it (#175).
    const bg = s.bg_tasks !== '[]' && quiet < this.cfg.timers.restBgMaxMs;
    // A quiet moment with a big context: it compacts now, while the cache is warm (rotation.ts), and rests later if idle.
    if (!s.in_turn && !bg && this.rotator?.compactIfDue(s)) return 'alive';
    const lower = quiet >= this.cfg.timers.restOnPressureMs && this.modelSwitch?.due(s) === true;
    if (!s.in_turn && !bg && s.kind === 'resident' && lower && !this.hasPending(s.identity)) {
      await this.modelSwitch!.back(s);
      return 'alive';
    }
    if (!s.in_turn && !bg && s.kind !== 'resident' && (lower || quiet >= this.cfg.timers.restAfterMs) && !this.hasPending(s.identity)) {
      // A big context writes its handoff first, and rests after that turn (rotation.ts).
      if (this.rotator?.beforeRest(s)) return 'alive';
      await this.shifts.stop(s.id, 'rest', s.started_at);
      if (lower) this.modelSwitch!.resting(s);
      this.store.emit('watchdog.rest', s.identity, { shift: s.id });
      return 'alive';
    }
    return quiet < 60_000 ? 'progressing' : 'alive';
  }

  /** Since when the agent gave no sign of life to an hq that asks; null = it answers, or hq has not asked since it started. */
  private silentSince(s: ShiftRow): number | null {
    const asked = this.shifts.unansweredSince(s.id);
    return asked == null ? null : Math.max(asked, s.last_ping_ok_at ?? 0, s.last_event_at ?? 0, s.started_at);
  }

  /** Something explains the silence, and unresponsiveBusyMs of it have not passed: no restart yet. Said once per silence. */
  private waits(s: ShiftRow, since: number, load: WorkerLoad | null, who: 'agent' | 'host'): boolean {
    const why = load?.slow ?? (s.long_tool ? 'command' : null);
    const silent = this.store.now() - since;
    if (!why || silent >= this.cfg.timers.unresponsiveBusyMs) return false;
    if (this.waitSaid.get(s.id) !== since) {
      this.waitSaid.set(s.id, since);
      this.store.emit('watchdog.waiting', s.identity, { shift: s.id, who, why, since, silent_s: Math.round(silent / 1000), command: s.long_tool === 1, ...load });
    }
    return true;
  }

  private hasPending(identity: string): boolean {
    return hasPendingMail(this.store.db, identity);
  }

  /** nudge → interrupt → new shift with handoff; each step waits one more stuck window. */
  private async unstick(s: ShiftRow, now: number): Promise<void> {
    const step = this.cfg.timers.stuckAfterMs;
    if (!s.stuck_since) {
      this.shifts.setFields(s.id, { stuck_since: now });
      this.store.emit('watchdog.stuck', s.identity, { shift: s.id });
      const t = workerTask(this.store, s.identity, s.task_id);
      if (t) markStuck(this.store, t.id, null);
    }
    if (!s.nudged_at) {
      // The nudge goes in as `next` (mailbox.ts: no `now` cuts a turn): read at the next step. A turn stuck with no step
      // at all is the interrupt's, half a window later.
      this.shifts.setFields(s.id, { nudged_at: now });
      this.mailbox.tell({ msg_id: `nudge-${s.id}-${now}`, from: 'hq', to: s.identity, kind: 'system', priority: 'now',
        body: 'לא היה אירוע 10 דקות באמצע turn. אם אתה תקוע, כתוב במשפט אחד מה חוסם אותך.' });
      return;
    }
    if (!s.interrupted_at && now - s.nudged_at >= step / 2) {
      try { await this.shifts.interrupt(s.id); } catch { /* falls through to a new shift next round */ }
      this.shifts.setFields(s.id, { interrupted_at: now });
      this.store.emit('watchdog.interrupt', s.identity, { shift: s.id, ...await this.load(s) });
      return;
    }
    if (s.interrupted_at && now - s.interrupted_at >= step / 2) {
      const load = await this.load(s);
      const fresh = this.shifts.get(s.id);
      if (fresh?.started_at !== s.started_at || fresh.interrupted_at == null || this.shifts.stopDone(s.id)) return; // it moved meanwhile
      this.store.emit('watchdog.new_shift', s.identity, { shift: s.id, ...load });
      // A task shift is simply ended: the scheduler re-picks the task at the head of the queue (new shift, handoff).
      if (s.task_id != null) await this.shifts.stop(s.id, 'stuck', s.started_at);
      else await this.shifts.request(s.identity, { reason: 'stuck', forceNew: true });
    }
  }

  private async declareDead(s: ShiftRow, why: string, load: WorkerLoad | null = null): Promise<Health> {
    this.shifts.markEnded(s.id, 'dead', `crash: ${why}`, s.started_at);
    if (this.shifts.get(s.id)?.started_at !== s.started_at) return 'alive';
    this.store.emit('watchdog.dead', s.identity, { shift: s.id, why, command: s.long_tool === 1, ...load });
    // Resurrection (B.2): resume the same session if it still has work. To him this is just ↻.
    // Task shifts are re-picked by the scheduler (it listens to `ended`), so only mail/residents are woken here.
    if (s.task_id == null && (this.hasPending(s.identity) || s.kind === 'resident')) {
      try {
        await this.shifts.request(s.identity, { reason: 'resurrect' });
      } catch (e) {
        this.store.emit('watchdog.resurrect_failed', s.identity, { shift: s.id, error: (e as Error).message });
        // Every account blocked: not a fall. Its mail is parked and goes once one reopens (invariant 17 in accounts).
        if (e instanceof QuotaParked) return 'dead';
        this.inbox.add({ kind: 'shift_failure', title: `${this.mailbox.label(s.identity)} נפל ולא קם מחדש`, from_identity: s.identity,
          body: `${why}; ההפעלה מחדש נכשלה: ${(e as Error).message}`, ref: s.id, dedupe_key: `shift_failure:${s.id}:${s.started_at}` });
      }
    }
    return 'dead';
  }
}
