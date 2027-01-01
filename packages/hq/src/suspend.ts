// Suspending a running task for an urgent one (suspend_team). A task shift frees its slot only when it ends, so an urgent
// task (p0) used to wait behind every slot taken by less urgent ones. The lead decides which one steps aside; hq carries it out:
//   asked · the worker hears it, finishes its step, writes a handoff and ends its turn (handoffGraceMs at most);
//   held  · its shift ended. The task is `interrupted` (or `queued` with no worktree), which the queue already brings back
//           by itself, in the same worktree and session. fill() passes over it only while the urgent task still waits.
// `resting` would not do: it comes back by a timer or a message, whether or not there is room.
// The record is in meta, so an hq restart loses nothing, and the every-minute sweep repeats every step that did not happen.
import { OWNER } from '@company/shared';
import type { HqConfig } from './config.ts';
import { hasPendingMail, type Mailbox } from './mailbox.ts';
import { plainTitle } from './open-tasks.ts';
import { projectLead } from './org.ts';
import type { Scheduler, TaskRow } from './scheduler.ts';
import type { ShiftManager } from './shifts.ts';
import type { Store } from './store.ts';
import { recordedTaskPrs } from './task-prs.ts';

/** End reason of a suspended task's shift. Its next run resumes the same session. */
export const SUSPENDED = 'suspended';
/** An urgent task that still has not started (its launch keeps failing) does not hold the suspended one longer than this. */
export const HOLD_MAX_MS = 30 * 60_000;
/** Still not back this long after it stopped: whoever suspended it hears it, once. */
export const LONG_MS = 60 * 60_000;
/** Up only to answer the owner, and quiet this long: its shift ends again. */
const QUIET_MS = 60_000;

const KEY = (id: number) => `task_suspended.${id}`;

export interface Suspension {
  at: number; by: string; for: number; why?: string;
  heldAt?: number;
  /** Ended early (suspend_team resume): it no longer waits for the urgent task, only for room. */
  released?: boolean;
  told?: boolean;
}

export type SuspendVerdict = { ok: true; state: 'suspending' | 'resuming' } | { ok: false; status: number; why: string; he: string };
const no = (status: number, why: string, he: string): SuspendVerdict => ({ ok: false, status, why, he });

const name = (t: Pick<TaskRow, 'id' | 'ref' | 'title'>) => `${t.ref ?? `#${t.id}`} (${t.title})`;

export class Suspensions {
  private s: Scheduler;
  private store: Store;
  private cfg: HqConfig;
  private shifts: ShiftManager;
  private mailbox: Mailbox;
  private launching = new Set<number>();
  /** Urgent task → the task its notice named. Another urgent one is not offered the same task while the first waits. */
  private offered = new Map<number, number>();
  constructor(s: Scheduler, store: Store, cfg: HqConfig, shifts: ShiftManager, mailbox: Mailbox) {
    this.s = s; this.store = store; this.cfg = cfg; this.shifts = shifts; this.mailbox = mailbox;
    store.onEvent((e) => {
      if (e.type !== 'op.handoff' || !e.identity) return;
      const id = this.taskOf(e.identity);
      const cur = this.shifts.current(e.identity);
      if (id == null || !cur || this.get(id)?.heldAt) return;
      store.bg(shifts.waitTurnEnd(cur.id, cfg.timers.turnEndWaitMs).then(() => this.step(id)), 'suspend.step');
    });
  }

  get(id: number): Suspension | null {
    try { return JSON.parse(this.store.getMeta(KEY(id)) ?? 'null') as Suspension | null; } catch { return null; }
  }
  private set(id: number, r: Suspension): void { this.store.setMeta(KEY(id), JSON.stringify(r)); }
  clear(id: number): void { this.store.db.prepare('DELETE FROM meta WHERE key = ?').run(KEY(id)); }

  private ids(): number[] {
    return (this.store.db.prepare(`SELECT key FROM meta WHERE key LIKE 'task\\_suspended.%' ESCAPE '\\'`).pluck().all() as string[])
      .map((k) => Number(k.slice('task_suspended.'.length)));
  }
  private taskOf(identity: string): number | undefined {
    return this.ids().find((id) => this.s.task(id)?.identity === identity);
  }

  /** Its shift ended for the suspension, and it has not started again. */
  held(id: number): boolean { return this.get(id)?.heldAt != null && !this.launching.has(id); }

  /**
   * Leads awake over an urgent task that still waits: told of it, or suspended a task for it. Their turn does not count
   * against the room for that task (and only for it), or the slot they free goes to them and it waits for the end of their turn.
   */
  deciding(): { lead: string; task: number }[] {
    const by = new Map<number, string>();
    for (const id of this.ids()) { const r = this.get(id); if (r) by.set(r.for, r.by); }
    return this.s.queue().flatMap((t) => [by.get(t.id), t.priority === 0 ? this.mailbox.get(`task-${t.id}-urgent-wait`)?.to_identity : undefined]
      .flatMap((lead) => (lead ? [{ lead, task: t.id }] : [])));
  }

  /** The suspended task of this worker: its mail waits for the task's return, except the owner's (mailbox.waitsForStart). */
  heldFor(identity: string): TaskRow | null {
    const id = this.taskOf(identity);
    return id != null && this.held(id) ? this.s.task(id)! : null;
  }

  /** The urgent task is still in the queue: the suspended one does not take the room it made. */
  holds(id: number): boolean {
    const r = this.get(id);
    return !!r && !r.released && this.store.now() - (r.heldAt ?? r.at) < HOLD_MAX_MS && this.s.queue().some((t) => t.id === r.for);
  }

  /** What the owner reads beside it. Null: not suspended. */
  reason(id: number): string | null {
    const r = this.get(id);
    if (!r?.heldAt || this.s.isStarting(id)) return null;
    const f = this.s.task(r.for);
    const because = f ? `בגלל "${plainTitle(f.title)}"` : 'בגלל משימה דחופה';
    return this.holds(id) ? `מושעית ${because}` : `מושעית עד שיתפנה מקום, ${because}`;
  }

  /** The manager any task; a project's lead one of the project, for another one of the project (dir-0018). */
  private mayDecide(by: string, t: TaskRow, f: TaskRow | undefined): boolean {
    return by === this.cfg.managerId || (!!t.project && projectLead(this.store, t.project) === by && (!f || f.project === t.project));
  }

  suspend(t: TaskRow, f: TaskRow, by: string, why?: string): SuspendVerdict {
    if (!this.mayDecide(by, t, f)) {
      return no(403, `${by} may not suspend task ${t.id} for task ${f.id}`,
        `רק ראש הצוות של הפרויקט משעה משימה שלו, ורק בשביל משימה של אותו פרויקט. בין פרויקטים מחליט ${this.mailbox.label(this.cfg.managerId)} (\`${this.cfg.managerId}\`), וכותבים אליו ב-\`tell\``);
    }
    if (this.get(t.id)) return no(409, `task ${t.id} is already suspended`, `משימה ${t.id} כבר מושעית`);
    if (t.priority <= f.priority) {
      return no(409, `task ${t.id} (p${t.priority}) is not less urgent than task ${f.id} (p${f.priority})`,
        `משימה ${t.id} היא p${t.priority} ומשימה ${f.id} היא p${f.priority}. משעים רק משימה פחות דחופה`);
    }
    const slots = this.s.slots();
    if (!this.s.queue().some((q) => q.id === f.id) || !this.s.waitsForRoom(f, slots)) {
      return no(409, `task ${f.id} does not wait for room`,
        `משימה ${f.id} לא מחכה למקום${['queued', 'open', 'interrupted'].includes(f.state) ? ` (${this.s.waitReason(f, slots)})` : ''}, אז השעיה לא תקדם אותה`);
    }
    const cur = t.identity ? this.shifts.current(t.identity) : undefined;
    if (t.state !== 'running' || cur?.kind !== 'work' || cur.task_id !== t.id || this.s.isStarting(t.id)) {
      return no(409, `task ${t.id} holds no slot`, `משימה ${t.id} לא רצה עכשיו ולא תופסת מקום, אז אין מה להשעות`);
    }
    if (this.s.isClosing(t)) return no(409, `task ${t.id} is closing`, `משימה ${t.id} כבר נסגרת, והמקום שלה מתפנה מיד`);
    if (!this.s.roomHelps(f, t)) {
      return no(409, `task ${t.id} runs on ${t.machine ?? 'local'}, where task ${f.id} does not go`, `משימה ${t.id} רצה בשרת אחר, והמקום שלה לא יעזור למשימה ${f.id}`);
    }
    const other = this.ids().find((id) => { const r = this.get(id); return r?.for === f.id && !r.heldAt; });
    if (other != null) return no(409, `task ${other} is already making room for task ${f.id}`, `משימה ${other} כבר מפנה מקום למשימה ${f.id}`);
    const at = this.store.now();
    this.set(t.id, { at, by, for: f.id, ...(why ? { why } : {}) });
    this.store.emit('task.suspending', t.identity, { id: t.id, for: f.id, by });
    this.mailbox.tell({ msg_id: `task-${t.id}-suspend-${at}`, from: 'hq', to: t.identity!, kind: 'system', priority: 'now',
      body: [`${this.mailbox.label(by)} suspends your task for a while, to make room for ${name(f)}, which is more urgent${why ? `: ${why}` : ''}.`,
        'Finish the step you are on and start no new one. Leave the work in your worktree and branch (commit what is worth a commit, WIP too), stop what runs in the background, write a `handoff` with where you stopped and what comes next, and end your turn. No `status`.',
        `Your shift stops then, or in ${Math.round(this.cfg.timers.handoffGraceMs / 60_000)} minutes in any case. The task comes back by itself when there is room, in this conversation and this worktree.`].join('\n') });
    return { ok: true, state: 'suspending' };
  }

  /** Ends a suspension early. The worker itself only after the owner wrote to it. */
  resume(t: TaskRow, by: string): SuspendVerdict {
    const r = this.get(t.id);
    if (!r) return no(409, `task ${t.id} is not suspended`, `משימה ${t.id} לא מושעית`);
    const asked = by === t.identity && !!this.store.db.prepare('SELECT 1 FROM messages WHERE to_identity = ? AND from_identity = ? AND created_at >= ? LIMIT 1').get(by, OWNER, r.at);
    if (!asked && !this.mayDecide(by, t, this.s.task(r.for))) {
      return no(403, `${by} may not resume task ${t.id}`, `את ההשעיה של משימה ${t.id} מבטל מי שמחליט עליה: ראש הצוות של הפרויקט, ובין פרויקטים ${this.mailbox.label(this.cfg.managerId)}`);
    }
    this.store.emit('task.suspend_ended', t.identity, { id: t.id, by });
    const cur = t.identity ? this.shifts.current(t.identity) : undefined;
    if (cur?.task_id === t.id) {
      this.goOn(t, by === t.identity);
      return { ok: true, state: 'resuming' };
    }
    this.set(t.id, { ...r, heldAt: r.heldAt ?? this.store.now(), released: true });
    queueMicrotask(() => this.store.bg(this.s.fill(), 'scheduler.fill'));
    return { ok: true, state: 'resuming' };
  }

  /** It has a shift: the suspension is over and it works on in it. */
  private goOn(t: TaskRow, quiet = false): void {
    const r = this.get(t.id);
    this.clear(t.id);
    if (t.state !== 'running') this.s.setTaskState(t.id, 'running');
    if (quiet || !r) return;
    this.mailbox.tell({ msg_id: `task-${t.id}-unsuspend-${r.at}`, from: 'hq', to: t.identity!, kind: 'system', priority: 'next',
      body: 'Your task is not suspended any more. Carry on from where you stopped.' });
  }

  /** scheduler.onTaskShiftEnded: the shift of a task that was asked to step aside ended. */
  ended(t: TaskRow): void {
    const r = this.get(t.id);
    if (!r || r.heldAt) return;
    this.set(t.id, { ...r, heldAt: this.store.now() });
    // Not read before the stop: it must not reach the worker after its return, telling it to stop again.
    const ask = `task-${t.id}-suspend-${r.at}`;
    this.mailbox.dropBrief(ask, 'the shift stopped before it was read');
    if (t.identity) this.mailbox.dropTaskPrompts(t.identity, t.id, 'the shift stopped before it was read', ask);
    this.s.onTaskFrozen?.(t.id, r.by);
    this.store.emit('task.suspended', t.identity, { id: t.id, for: r.for, by: r.by });
  }

  /** scheduler.start, before the launch: what its brief says of where it stands. The record stays until the launch worked (came). */
  comingBack(id: number): string | null {
    const r = this.get(id);
    if (!r?.heldAt) return null;
    this.launching.add(id);
    const f = this.s.task(r.for);
    return `**The task was suspended${f ? ` for ${name(f)}` : ''} and goes on now.** Continue from your \`handoff\` and from what is in the worktree, not from the start. What ran in the background is gone: check its result, or run it again. A time estimate you had open was closed: if someone counts on it, give a new one.`;
  }

  /** scheduler.start, after the launch: a failed one leaves the task suspended, for the next try. */
  came(id: number, ok: boolean): void {
    this.launching.delete(id);
    const r = ok ? this.get(id) : null;
    if (!r) return;
    this.clear(id);
    if (r.heldAt) this.store.emit('task.unsuspended', this.s.task(id)?.identity ?? null, { id, for: r.for });
  }

  /** What a message to a suspended worker adds (only the owner's wakes it). */
  note(t: TaskRow): string {
    const f = this.s.task(this.get(t.id)!.for);
    return `\n\n[From hq: your task is suspended${f ? ` for ${name(f)}` : ''}. Answer, and do not go on with the task: it comes back by itself when there is room. If ${this.mailbox.names.owner.name} asks you to go on now, call \`suspend_team\` with \`team: "t${t.id}"\` and \`resume: true\`, and carry on.]`;
  }

  async sweep(): Promise<void> {
    for (const id of this.ids()) {
      try { await this.step(id); } catch (e) { this.store.emit('loop.error', null, { loop: 'suspend', error: (e as Error).message }); }
    }
  }

  /** The next thing one suspension needs. Safe to repeat. */
  async step(id: number): Promise<void> {
    const r = this.get(id), t = this.s.task(id);
    if (!r) return;
    if (!t?.identity || !['running', 'resting', 'queued', 'open', 'interrupted'].includes(t.state)) { this.clear(id); return; }
    const cur = this.shifts.current(t.identity);
    const mine = cur && cur.kind === 'work' && cur.task_id === id ? cur : undefined;
    const now = this.store.now();
    if (!r.heldAt) {
      const f = this.s.queue().find((q) => q.id === r.for);
      if (mine && (!f || this.s.isStarting(r.for))) {
        this.store.emit('task.suspend_ended', t.identity, { id, by: 'hq' });
        this.goOn(t);
        return;
      }
      if (!mine) {
        if (t.state === 'running' || t.state === 'resting') this.s.setTaskState(id, t.worktree ? 'interrupted' : 'queued');
        this.ended(t);
        return;
      }
      const handed = !!this.store.db.prepare(`SELECT 1 FROM ops WHERE identity = ? AND op = 'handoff' AND received_at >= ? LIMIT 1`).get(t.identity, r.at);
      if (now - r.at >= this.cfg.timers.handoffGraceMs || (handed && !this.shifts.midTurn(mine))) await this.shifts.stop(mine.id, SUSPENDED, mine.started_at);
      return;
    }
    if (mine) {
      if (t.state === 'running') { this.clear(id); return; }
      if (mine.state === 'live' && !mine.in_turn && now - (mine.last_event_at ?? mine.started_at) >= QUIET_MS && !hasPendingMail(this.store.db, t.identity)) {
        await this.shifts.stop(mine.id, SUSPENDED, mine.started_at);
      }
      return;
    }
    if (!r.told && now - r.heldAt >= LONG_MS && this.store.toggle('escalation')) {
      this.set(id, { ...r, told: true });
      const f = this.s.task(r.for);
      this.mailbox.tell({ msg_id: `task-${id}-suspended-long-${r.heldAt}`, from: 'hq', to: r.by, kind: 'system', priority: 'next',
        body: `Task ${name(t)} is still suspended, ${Math.round((now - r.heldAt) / 60_000)} minutes after it stopped${f ? ` for ${name(f)}` : ''}. Why it is not back: ${this.s.waitReason(t, this.s.slots())}. It comes back by itself when there is room; to end the suspension now: \`suspend_team\` with \`team: "t${id}"\` and \`resume: true\`.` });
    }
  }

  /**
   * After a fill: a p0 waits for room and a running task could step aside. Whoever may decide hears it once, at once, with
   * the choices. hq names one and suspends none. With nothing to suspend no one is woken: that would only take more room.
   */
  urgentWaits(): void {
    if (!this.store.toggle('escalation')) return;
    const p0 = this.s.queue().filter((t) => t.priority === 0 && !this.s.isStarting(t.id) && !this.get(t.id));
    if (!p0.length) return;
    const slots = this.s.slots();
    for (const id of this.offered.keys()) if (!p0.some((t) => t.id === id)) this.offered.delete(id);
    const taken = new Set(this.offered.values());
    for (const f of p0) {
      const id = `task-${f.id}-urgent-wait`;
      if (this.mailbox.get(id) || this.s.placePending(f) || !this.s.waitsForRoom(f, slots)) continue;
      const running = (this.store.db.prepare(`SELECT t.* FROM tasks t JOIN shifts s ON s.identity = t.identity AND s.task_id = t.id AND s.kind = 'work' AND s.state IN ('starting','live')
        WHERE t.state = 'running' AND t.priority > ? ORDER BY t.priority DESC, t.started_at DESC, t.id DESC`).all(f.priority) as TaskRow[])
        .filter((t) => !this.get(t.id) && !this.s.isClosing(t) && this.s.roomHelps(f, t));
      const merging = (t: TaskRow) => !!t.pr || recordedTaskPrs(this.store, t.id).length > 0;
      const lead = (f.project ? projectLead(this.store, f.project) : undefined) ?? this.cfg.managerId;
      const own = lead === this.cfg.managerId ? running : running.filter((t) => t.project === f.project);
      const free = (list: TaskRow[]) => list.filter((t) => !merging(t) && !taken.has(t.id));
      const elsewhere = !free(own).length && free(running).length > 0;
      const to = elsewhere ? this.cfg.managerId : lead;
      if (to === f.identity) continue;
      const list = elsewhere ? running : own;
      const pick = free(list)[0];
      if (!pick) continue;
      taken.add(pick.id); this.offered.set(f.id, pick.id);
      const line = (t: TaskRow) => `- t${t.id} · p${t.priority}${elsewhere ? ` · ${t.project ?? 'no project'}` : ''} · ${t.title}${merging(t) ? ' · has an open PR, let it finish' : ''}`;
      this.mailbox.tell({ msg_id: id, from: 'hq', to, kind: 'system', priority: 'now',
        body: [`Task ${name(f)} at p0 waits for room: ${this.s.waitReason(f, slots)}.`,
          `Running now and less urgent${elsewhere ? ' (its own project has none to suspend, so it is yours to decide)' : ''}:\n${list.map(line).join('\n')}`,
          `Worth suspending: t${pick.id}, ${list.some((t) => t.id !== pick.id && t.priority !== pick.priority) ? 'the least urgent' : 'the one that started last'}. It is your decision: \`suspend_team\` with \`team: "t${pick.id}"\` and \`for: "t${f.id}"\`. Its work is kept and it comes back by itself.`].join('\n\n') });
      this.store.emit('task.urgent_wait', f.identity, { id: f.id, to, pick: pick.id });
    }
  }
}
