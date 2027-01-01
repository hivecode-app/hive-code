// השכמות (task 1955): a wake at a time, kept in hq.db and bound to the identity and its task, never to a session.
// A worker that committed to a time ("I'll run the tests between 06:00 and 09:00") used a timer inside its session
// (CronCreate, ScheduleWakeup, Monitor, a loop in the background), and the timer died with the session when it rested
// (restAfterMs) or rotated (#291). Nine documented cases since September. Here the time lives in hq, and at T hq sends
// an urgent system message, which brings a shift up for the identity (mailbox.deliverOne) or reaches the live one:
// after a rest, after a rotation, at night, past any cap. Three kinds, one table, one sweep:
//   worker   · the worker's own: `status` with wake_at, or its CronCreate/ScheduleWakeup turned into one by the hook
//              (packages/hooks/src/wake.ts). ESCALATE_MS after T with no turn that read the message (READ_WITHOUT_ECHO
//              too: Codex never echoes), or at once when it failed: whoever opened the task (or the worker's manager)
//              hears it, once. Never the owner.
//   estimate · an open estimate's reminder, at due − lead (estimates.ts remindLead). Its own escalation is the estimate's.
//   rest     · a task whose worker rested is woken once restWakeMs later (was scheduler.wakeResting). After restWakes such
//              wakes with no one writing to it in between, the next one goes to its team lead instead, once. Not while the worker has a wake of its own pending: it said when it wants up.
// The pending-mail check (#555) is not asked of a worker's wake: other mail that waits does not stand in for it.
// A worker's wake whose message went into a turn Claude refused for quota (task 3396, quota-stops.ts) was not taken:
// `requeue` fires it again, on an open account now or when the first one reopens, and whoever it escalates to hears it, once.
import { ASKER_WAITS } from './inbox.ts';
import { getIdentity, projectLead } from './org.ts';
import { READ_WITHOUT_ECHO } from './delivery-read.ts';
import { hasPendingMail, type Mailbox } from './mailbox.ts';
import type { Store } from './store.ts';
import { hhmm } from './timezone.ts';

export type WakeSource = 'worker' | 'estimate' | 'rest';
export type WakeOutcome = 'taken' | 'escalated' | 'fired' | 'replaced' | 'cancelled';

export interface WakeRow {
  id: number; identity: string; task: number | null; at: number; reason: string; source: WakeSource; ref: string | null;
  created_at: number; fired_at: number | null; msg_id: string | null; escalated_to: string | null;
  closed_at: number | null; outcome: WakeOutcome | null; tries: number;
}

/** No turn took the wake this long after it was sent: whoever opened the task hears it. */
export const ESCALATE_MS = 10 * 60_000;
/** A closed wake is kept this long, then deleted (restWakes counts within it, and a task does not rest for a week). */
export const KEEP_CLOSED_MS = 7 * 24 * 3600_000;

const oneLine = (v: string, max = 200): string => (v.split('\n').map((x) => x.trim()).find(Boolean) ?? '').replace(/\s+/g, ' ').slice(0, max);
const norm = (v: string): string => v.replace(/\s+/g, ' ').trim().toLowerCase();

/** A new wake row, as it is (no replacing). Estimates use it at register time. */
export function insertWake(store: Store, w: { identity: string; task?: number | null; at: number; reason: string; source: WakeSource; ref?: string | null }): number {
  const r = store.db.prepare('INSERT INTO wakes (identity, task, at, reason, source, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(w.identity, w.task ?? null, w.at, oneLine(w.reason) || '—', w.source, w.ref ?? null, store.now());
  return Number(r.lastInsertRowid);
}

export interface WakeDeps {
  store: Store;
  mailbox: Pick<Mailbox, 'tell' | 'get' | 'label'>;
  /** The zone the times in the messages to workers are written in (org.yaml `timezone`, the one they write wake_at in). */
  tz: () => string;
  restWakeMs: number;
  /** #175: how many times hq wakes one task whose worker rested before its team lead hears of it. */
  restWakes: number;
  managerId: string;
  /** Its task is suspended (suspend.ts): its wake waits, and goes once the task is back. */
  suspended?: (identity: string) => boolean;
  /** hq watches the checks of the task's PR and will wake it when they end (ci-watch.ts): no rest wake meanwhile. */
  ciWaiting?: (task: number) => boolean;
  /** The reminder of estimate `id` if it still stands (open, before its due time, its task not frozen), marked as sent; else null. */
  estimateReminder: (id: number) => { body: string } | null;
}

export class Wakes {
  private d: WakeDeps;
  constructor(d: WakeDeps) { this.d = d; }
  private get db() { return this.d.store.db; }

  get(id: number): WakeRow | undefined {
    return this.db.prepare('SELECT * FROM wakes WHERE id = ?').get(id) as WakeRow | undefined;
  }

  /** The task the identity works on now (the one a wake it sets is bound to). */
  private taskOf(identity: string): number | null {
    return (this.db.prepare(`SELECT id FROM tasks WHERE identity = ? AND state IN ('running','resting') ORDER BY updated_at DESC LIMIT 1`)
      .get(identity) as { id: number } | undefined)?.id ?? null;
  }

  /**
   * The worker's own wake. Another pending one of its with the same reason is replaced (an update, not a second wake);
   * one with another reason stays. Its pending rest wakes go: it said when it wants up.
   */
  set(identity: string, at: number, reason: string, ref: string | null = null): WakeRow {
    const now = this.d.store.now();
    const task = this.taskOf(identity);
    const r = oneLine(reason);
    return this.d.store.db.transaction(() => {
      for (const w of this.pending(identity, 'worker')) {
        if (norm(w.reason) === norm(r)) this.close(w.id, 'replaced', now);
      }
      for (const w of this.pending(identity, 'rest')) this.close(w.id, 'cancelled', now);
      const id = insertWake(this.d.store, { identity, task, at, reason: r, source: 'worker', ref });
      this.d.store.emit('wake.set', identity, { id, at, reason: r, task, ref });
      return this.get(id)!;
    })();
  }

  /** The hook's wake (a CronCreate or ScheduleWakeup the worker called): once per tool call. */
  fromHook(identity: string, p: { at?: unknown; reason?: unknown; tool_use_id?: unknown }): WakeRow | null {
    const at = Number(p.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    const ref = typeof p.tool_use_id === 'string' && p.tool_use_id ? `hook:${p.tool_use_id}` : null;
    if (ref && this.db.prepare('SELECT 1 FROM wakes WHERE ref = ?').get(ref)) return null;
    return this.set(identity, at, typeof p.reason === 'string' && p.reason.trim() ? p.reason : 'טיימר מתוך הסשן', ref);
  }

  /** Cancels the worker's pending wakes. Returns how many. */
  cancel(identity: string): number {
    const now = this.d.store.now();
    const ws = this.pending(identity, 'worker');
    for (const w of ws) this.close(w.id, 'cancelled', now);
    return ws.length;
  }

  pending(identity: string, source?: WakeSource): WakeRow[] {
    return this.db.prepare(`SELECT * FROM wakes WHERE identity = ? AND fired_at IS NULL AND closed_at IS NULL ${source ? 'AND source = ?' : ''} ORDER BY at, id`)
      .all(...(source ? [identity, source] : [identity])) as WakeRow[];
  }

  /** The worker's next own wake (what the app shows on the task as "ממתין עד HH:MM"), or null. */
  next(identity: string): WakeRow | null {
    return this.pending(identity, 'worker')[0] ?? null;
  }

  /**
   * #175: the task rested (no one on it, nothing waiting for it). It is woken restWakeMs later, unless the worker set a
   * wake of its own; its team lead is told instead once the wakes did not help (fire), and then it waits for a message. The message id is fixed per rest (the task's updated_at).
   */
  onRest(taskId: number): number | null {
    const t = this.db.prepare('SELECT id, identity, updated_at FROM tasks WHERE id = ?').get(taskId) as { id: number; identity: string | null; updated_at: number } | undefined;
    if (!t?.identity) return null;
    if (this.pending(t.identity, 'worker').length) return null;
    const ref = `task-${t.id}-rest-wake-${t.updated_at}`;
    if (this.db.prepare('SELECT 1 FROM wakes WHERE ref = ?').get(ref)) return null;
    if (this.restWakesOf(t.id, t.identity).escalated) return null;
    for (const w of this.pending(t.identity, 'rest')) this.close(w.id, 'cancelled', this.d.store.now());
    return insertWake(this.d.store, { identity: t.identity, task: t.id, at: this.d.store.now() + this.d.restWakeMs, reason: 'המשימה נחה באמצע', source: 'rest', ref });
  }

  /** The rest wakes of a task since anyone but hq last wrote to its worker: a word from its lead starts the count again. */
  private restWakesOf(task: number, identity: string): { fired: number; escalated: number } {
    return this.db.prepare(`SELECT COUNT(CASE WHEN outcome = 'fired' THEN 1 END) fired, COUNT(CASE WHEN outcome = 'escalated' THEN 1 END) escalated
      FROM wakes WHERE task = ? AND source = 'rest' AND fired_at > COALESCE((SELECT MAX(created_at) FROM messages WHERE to_identity = ? AND from_identity <> 'hq'), 0)`)
      .get(task, identity) as { fired: number; escalated: number };
  }

  private close(id: number, outcome: WakeOutcome, now: number, extra: { escalated_to?: string } = {}): void {
    this.db.prepare('UPDATE wakes SET closed_at = ?, outcome = ?, escalated_to = COALESCE(?, escalated_to) WHERE id = ? AND closed_at IS NULL')
      .run(now, outcome, extra.escalated_to ?? null, id);
    this.d.store.emit('wake.closed', null, { id, outcome, ...extra });
  }

  /**
   * The every-minute pass (scheduler.sweep → hq onSweep). The state is in the table, so a restart of hq sends nothing twice.
   *  1. a wake whose task closed is cancelled;
   *  2. a wake whose time came is sent (a rest wake only while its task still rests with nothing else to wake it);
   *  3. a worker's wake that no turn took ESCALATE_MS after it was sent (or that failed to reach it) goes to whoever opened the task, once.
   * `hq`: hq's own wakes run, the rest wakes and the estimates' reminders (the scheduler toggle, like the rest of
   * estimates.ts remind). The worker's own run regardless: they are its commitment, not an automation of hq's.
   */
  sweep(opts: { hq?: boolean } = {}): { fired: number[]; escalated: number[] } {
    const now = this.d.store.now();
    const out = { fired: [] as number[], escalated: [] as number[] };
    for (const w of this.db.prepare(`SELECT w.id FROM wakes w JOIN tasks t ON t.id = w.task WHERE w.closed_at IS NULL AND t.state IN ('done','closed')`).all() as { id: number }[]) {
      this.close(w.id, 'cancelled', now);
    }
    for (const w of this.db.prepare('SELECT * FROM wakes WHERE fired_at IS NULL AND closed_at IS NULL AND at <= ? ORDER BY at, id').all(now) as WakeRow[]) {
      if (w.source !== 'worker' && opts.hq === false) continue;
      if (w.source === 'worker' && this.d.suspended?.(w.identity)) continue;
      if (this.fire(w, now)) out.fired.push(w.id);
    }
    // Taken = read: echoed (`seen`, `handled`), or read without its echo (Codex never sends one: delivery-read.ts).
    const read = this.db.prepare(`SELECT 1 FROM messages m WHERE m.id = ? AND (m.state IN ('seen','handled') OR (m.state = 'delivered' AND ${READ_WITHOUT_ECHO}))`);
    for (const w of this.db.prepare(`SELECT * FROM wakes WHERE source = 'worker' AND fired_at IS NOT NULL AND closed_at IS NULL`).all() as WakeRow[]) {
      const m = w.msg_id ? this.d.mailbox.get(w.msg_id) : undefined;
      if (m && read.get(m.id)) { this.close(w.id, 'taken', now); continue; }
      // It cannot reach the worker (its shift did not come up, its worktree is gone): no reason to wait the ten minutes.
      const failed = m?.state === 'failed';
      if (!failed && now - w.fired_at! < ESCALATE_MS) continue;
      const to = this.escalationTarget(w);
      this.close(w.id, 'escalated', now, to ? { escalated_to: to } : {});
      if (!to) continue;
      const tz = this.d.tz();
      const task = w.task != null ? this.db.prepare('SELECT ref, title FROM tasks WHERE id = ?').get(w.task) as { ref: string | null; title: string } | undefined : undefined;
      const head = `${this.d.mailbox.label(w.identity)} קבע השכמה ל-${hhmm(w.at, tz)} ("${w.reason}")${task ? ` במשימה ${task.ref ?? `#${w.task}`} (${task.title})` : ''}. `;
      this.d.mailbox.tell({ msg_id: `wake-${w.id}-escalation`, from: 'hq', to, kind: 'system', priority: 'next',
        body: head + (failed
          ? `hq ניסה להעיר אותו ב-${hhmm(w.fired_at!, tz)}, וההשכמה לא הגיעה אליו: ${m!.error ?? 'בלי סיבה'}. כדאי לבדוק מה קורה איתו.`
          : `hq שלח לו את ההשכמה ב-${hhmm(w.fired_at!, tz)}, ו-${Math.round((now - w.fired_at!) / 60_000)} דקות אחרי זה אף turn לא לקח אותה. כדאי לבדוק מה קורה איתו.`) });
      this.d.store.emit('wake.escalated', w.identity, { id: w.id, to, failed });
      out.escalated.push(w.id);
    }
    // Closed rows are history for a while (the events keep the rest), not a table that grows for good.
    this.db.prepare('DELETE FROM wakes WHERE closed_at IS NOT NULL AND closed_at < ?').run(now - KEEP_CLOSED_MS);
    return out;
  }

  /** Sends one wake whose time came. False when it no longer stands (closed) or waits for its turn (a rest wake). */
  private fire(w: WakeRow, now: number): boolean {
    const db = this.db;
    if (w.source === 'estimate') {
      const r = this.d.estimateReminder(Number(w.ref));
      if (!r) { this.close(w.id, 'cancelled', now); return false; }
      return this.send(w, `estimate-${w.ref}-remind`, r.body, 'next', now, 'fired');
    }
    if (w.source === 'rest') {
      const t = db.prepare('SELECT state FROM tasks WHERE id = ?').get(w.task) as { state: string } | undefined;
      if (t?.state !== 'resting' || this.pending(w.identity, 'worker').length) { this.close(w.id, 'cancelled', now); return false; }
      // A worker waiting for his answer, a live shift, or mail on the way is woken by that: try again next minute.
      if (db.prepare(`SELECT 1 FROM shifts s WHERE s.identity = ? AND s.state IN ('starting','live')`).get(w.identity)) return false;
      if (hasPendingMail(db, w.identity)) return false;
      if (w.task != null && this.d.ciWaiting?.(w.task)) return false;
      // The question about a fallen model does not hold it: the rest of the work goes on without his answer (model-switch.ts).
      if (db.prepare(`SELECT 1 FROM asks WHERE from_identity = ? AND ${ASKER_WAITS}`).get(w.identity)) return false;
      const mins = Math.round(this.d.restWakeMs / 60_000);
      if (w.task != null && this.restWakesOf(w.task, w.identity).fired >= this.d.restWakes) return this.tellLead(w, now);
      return this.send(w, w.ref!, [`You rested in the middle of the task for ${mins} minutes, and no one worked on it. Check what you were waiting for and carry on.`,
        'Work you ran in the background before you rested is no longer running, and the notice that it finished will not come: check the result yourself (for example `gh pr checks`), or run it again.',
        'If the task is finished, close it with `status`. If you are waiting for someone, write to them with `tell` or `ask`. If you are waiting for a time, set it with `status` and `wake_at`, and hq wakes you then.'].join('\n'), 'next', now, 'fired');
    }
    const tz = this.d.tz();
    return this.send(w, w.tries ? `wake-${w.id}-${w.tries}` : `wake-${w.id}`, [`הגיעה השעה שקבעת, ${hhmm(w.at, tz)}: ${w.reason}.`,
      'ההשכמה נשמרה ב-hq ולא בסשן, ולכן היא מגיעה גם אחרי מנוחה או החלפת משמרת. עבודה שהרצת ברקע לפני כן כבר לא רצה: לבדוק את התוצאה בעצמך, או להריץ שוב.',
      `אם אף turn לא ייקח את ההודעה הזו תוך ${Math.round(ESCALATE_MS / 60_000)} דקות, מי שפתח את המשימה ישמע על זה.`].join('\n'), 'now', now, null);
  }

  /** The wakes did not help: the task's team lead decides what happens with it. */
  private tellLead(w: WakeRow, now: number): boolean {
    const t = this.db.prepare('SELECT ref, title, project FROM tasks WHERE id = ?').get(w.task) as { ref: string | null; title: string; project: string | null };
    const lead = t.project ? projectLead(this.d.store, t.project) : undefined;
    const to = lead && lead !== w.identity ? lead : this.escalationTarget(w);
    const n = this.d.restWakes;
    this.db.prepare('UPDATE wakes SET fired_at = ? WHERE id = ?').run(now, w.id);
    this.close(w.id, 'escalated', now, to ? { escalated_to: to } : {});
    if (!to) return false;
    this.d.mailbox.tell({ msg_id: `${w.ref}-lead`, from: 'hq', to, kind: 'system', priority: 'next',
      body: [`משימה ${t.ref ?? `#${w.task}`} (${t.title}) עומדת: ${this.d.mailbox.label(w.identity)} נח באמצע, ${n ? `hq העיר אותו ${n === 1 ? 'פעם אחת' : `${n} פעמים`}, והוא נח שוב בלי לסיים` : 'ואף אחד לא עובד עליה'}. hq לא יעיר אותו שוב מעצמו.`,
        `כדאי לבדוק על מה הוא מחכה, ולכתוב לו ב-\`tell\` (\`${w.identity}\`) איך להמשיך: הודעה ממך מעירה אותו. אם המשימה כבר לא נחוצה, לסגור אותה ב-\`close_team\`.`].join('\n') });
    this.d.store.emit('wake.escalated', w.identity, { id: w.id, to, task: w.task, rests: n });
    return true;
  }

  private send(w: WakeRow, msgId: string, body: string, priority: 'now' | 'next', now: number, outcome: WakeOutcome | null): boolean {
    const claimed = this.db.prepare('UPDATE wakes SET fired_at = ?, msg_id = ? WHERE id = ? AND fired_at IS NULL').run(now, msgId, w.id).changes;
    if (!claimed) return false;
    this.d.mailbox.tell({ msg_id: msgId, from: 'hq', to: w.identity, kind: 'system', priority, ...(priority === 'now' ? { urgency: 'urgent' as const } : {}), body });
    if (outcome) this.close(w.id, outcome, now);
    this.d.store.emit(w.source === 'rest' ? 'scheduler.rest_wake' : 'wake.fired', w.identity, { id: w.id, task: w.task, msg: msgId, source: w.source });
    return true;
  }

  /**
   * Task 3396: the worker's wake went into a turn Claude refused for quota, so no turn took it. It is pending again, at `at`
   * (now: an account is open and the shift moves to it; else when the first one reopens), under a new message id, and whoever
   * it escalates to hears that it was not taken and when it goes again. A wake already closed (`taken` by a sweep that ran
   * before the refusal came in, `escalated`) opens again; a cancelled or replaced one stays closed.
   */
  requeue(msgId: string, at: number, why: string): WakeRow | null {
    const w = this.db.prepare(`SELECT * FROM wakes WHERE msg_id = ? AND source = 'worker' AND fired_at IS NOT NULL
      AND (closed_at IS NULL OR outcome IN ('taken','escalated'))`).get(msgId) as WakeRow | undefined;
    if (!w) return null;
    const now = this.d.store.now();
    this.db.prepare('UPDATE wakes SET at = ?, fired_at = NULL, msg_id = NULL, closed_at = NULL, outcome = NULL, tries = tries + 1 WHERE id = ?').run(at, w.id);
    this.d.store.emit('wake.requeued', w.identity, { id: w.id, at, why });
    // Who it escalates to hears once, on the first refusal: when no reopening is known it goes every hour, and is no news.
    const to = w.tries ? null : this.escalationTarget(w);
    if (to) {
      const tz = this.d.tz();
      this.d.mailbox.tell({ msg_id: `wake-${w.id}-quota-${w.tries + 1}`, from: 'hq', to, kind: 'system', priority: 'next',
        body: `ההשכמה ש${this.d.mailbox.label(w.identity)} קבע ל-${hhmm(w.at, tz)} ("${w.reason}") הגיעה אליו ב-${hhmm(w.fired_at!, tz)}, ו-Claude סירב ל-turn שלה: ${why}. היא לא נלקחה. `
          + (at <= now ? 'היא נשלחת שוב עכשיו, על חשבון שיש בו מכסה.' : `היא נשלחת שוב ב-${hhmm(at, tz)}, כשהחשבון הראשון נפתח.`) });
    }
    return this.get(w.id)!;
  }

  /** A turn of `identity` worked (credit he added, an account reopened): its wakes that waited for an account go now. */
  hasten(identity: string): void {
    const now = this.d.store.now();
    const r = this.db.prepare(`UPDATE wakes SET at = ? WHERE identity = ? AND source = 'worker' AND tries > 0
      AND fired_at IS NULL AND closed_at IS NULL AND at > ?`).run(now, identity, now);
    if (r.changes) this.d.store.emit('wake.hastened', identity, { n: r.changes });
  }

  /** Who hears that a wake was not taken: whoever opened its task, else the worker's manager, else the project's lead. Never the owner. */
  private escalationTarget(w: WakeRow): string | null {
    const ok = (id: string | null | undefined): id is string => !!id && id !== 'owner' && id !== 'hq' && id !== w.identity;
    const t = w.task != null ? this.db.prepare('SELECT labels, project FROM tasks WHERE id = ?').get(w.task) as { labels: string; project: string | null } | undefined : undefined;
    let opener: string | undefined;
    try { opener = (JSON.parse(t?.labels || '[]') as string[]).find((l) => l.startsWith('opened-by:'))?.slice('opened-by:'.length); } catch { /* none */ }
    if (ok(opener)) return opener;
    const mgr = getIdentity(this.d.store, w.identity)?.reports_to;
    if (ok(mgr)) return mgr;
    const project = t?.project ?? getIdentity(this.d.store, w.identity)?.project;
    const lead = project ? projectLead(this.d.store, project) : undefined;
    if (ok(lead)) return lead;
    return ok(this.d.managerId) ? this.d.managerId : null;
  }
}
