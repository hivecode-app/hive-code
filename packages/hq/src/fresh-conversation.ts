// fresh-conversation (task 3827): after a safeguards' stop, a new conversation on the worker's own model, when someone asks
// for it: the owner on the card of the fall (model-switch.ts low), or in the chat, and then the worker writes its `handoff` with
// `new_conversation`; the worker's manager or the company manager with `tell` + `new_conversation`. Never by itself (his
// decision, 24/12): a worker's own is taken only when he wrote to it since the stop. model-switch.ts goes back to the SAME conversation,
// and what was stopped is still in it, so it may stop again.
// 1. The worker is asked for a `handoff` now. 2. Only a handoff written after that, and the end of the turn, start the new
//    conversation; none in handoffWaitMs, or no quiet moment in GIVE_UP_MS: nothing starts, and whoever asked hears it.
// 3. Whoever asked gets one line with the model its events say it runs on. 4. Once for a stop: when the new conversation is
//    stopped too, whoever asked hears it, and no other one starts from it.
// It is no way around the safeguards: what was stopped is not sent again. The task's brief does not go in, and what the old
// conversation read is in the new one's prime by id only (shifts.ts writePrime). What it read after the handoff, and left open,
// is not in the handoff: it is delivered again. A stop after the handoff asks for another one first.
// The state is in meta, so an hq restart in the middle loses nothing.
import { OWNER, type AskDTO, type HqEvent, type IdentityId } from '@company/shared';
import type { Hq } from './hq.ts';
import { FRESH_MSG, LOW_ASK } from './inbox.ts';
import { LOW_OPTIONS, modelName } from './model-switch.ts';
import { getIdentity } from './org.ts';
import { MODEL_FRESH, ShiftBusyError, type ShiftRow } from './shifts.ts';

/** The button on the card, with the model's name after it. */
export const FRESH_OPTION = 'שיחה חדשה על ';
export const GIVE_UP_MS = 3_600_000;
const REQ = 'model_fresh.req.'; // + identity: the request under way
const FROM = 'model_fresh.by.'; // + shift: a conversation started here, and who asked for it

interface Request {
  by: string;
  /** The conversation that was stopped. */
  shift: string;
  askedAt: number;
  /** When it was first asked: a stop after the handoff asks again (onStop). */
  since: number;
  /** The new conversation, once it started. */
  next?: string; startedAt?: number;
}

const bare = (m: string): string => m.replace(/\[1m\]$/, '');

export class FreshConversation {
  private hq: Hq;
  private busy = new Set<string>();
  constructor(hq: Hq) {
    this.hq = hq;
    // In the answer's own transaction: his tap and the request are kept together.
    hq.store.onEvent((e) => { if (e.type === 'ask.answered') this.onAnswer(e); });
    hq.shifts.keepConversation = (identity) => { const r = this.request(identity); return !!r && !r.next; };
    // Before the new conversation's prime is written.
    hq.shifts.on('ended', (row, reason) => {
      const at = reason === MODEL_FRESH ? this.handoffAt(row.identity, 0) : null;
      if (at != null) hq.mailbox.carryOver(row.identity, row.id, at);
    });
    hq.shifts.on('frame', (row, f, live) => {
      if (!live || f.t !== 'event' || (f.ev.kind !== 'result' && f.ev.kind !== 'init') || !this.pending(row.identity)) return;
      // On the next tick, as in rotation.ts: what the other listeners fold from this frame is stored first.
      setImmediate(() => hq.store.bg(this.step(row.identity), 'fresh-conversation'));
    });
  }

  /** The model a new conversation of [identity] gets, as he reads it. */
  modelOf(identity: string): string {
    const m = this.hq.shifts.engineFor(identity).model;
    return m ? modelName(m) : 'המודל הרגיל';
  }

  /** This conversation was itself started here: no other one starts from it. */
  isFresh(shift: string): boolean { return this.hq.store.getMeta(FROM + shift) != null; }

  pending(identity: string): boolean { return this.request(identity) != null; }

  private request(identity: string): Request | null {
    const v = this.hq.store.getMeta(REQ + identity);
    return v ? JSON.parse(v) as Request : null;
  }
  private save(identity: string, r: Request): void { this.hq.store.setMeta(REQ + identity, JSON.stringify(r)); }
  private drop(identity: string): void { this.hq.store.db.prepare('DELETE FROM meta WHERE key = ?').run(REQ + identity); }

  private onAnswer(e: HqEvent): void {
    const a = e.data as AskDTO;
    if (!a.id.startsWith(LOW_ASK) || !e.identity || !a.answer?.startsWith(FRESH_OPTION) || !a.options.includes(a.answer)) return;
    const by = a.answered_by === 'manager' ? this.hq.cfg.managerId : OWNER;
    const why = this.refusal(e.identity, by);
    if (why) this.say(by, e.identity, `refused-${a.id}`, why);
    else this.start(e.identity, by);
  }

  /** Why [by] cannot start a new conversation for [identity] now; null: it can. */
  refusal(identity: string, by: string): string | null {
    const { mailbox, shifts, store, cfg, modelSwitch } = this.hq;
    const who = mailbox.label(identity), no = `לא התחילה שיחה חדשה אצל ${who}: `;
    if (by !== OWNER) {
      const may = new Set([cfg.managerId, getIdentity(store, identity)?.reports_to, identity === cfg.managerId ? modelSwitch.owner() : null]);
      if (by === identity || !may.has(by)) return `${no}רק המנהל של העובד או ${mailbox.label(cfg.managerId)} יכולים לבקש.`;
    }
    if (!modelSwitch.enabled() || cfg.codexLean) return `${no}הטיפול בירידת מודל כבוי.`;
    if (mailbox.responsibleFor(identity) !== identity) return `${no}המשימה כבר נסגרה.`;
    if (this.pending(identity)) return `${no}כבר יש בקשה כזאת בדרך.`;
    const s = shifts.current(identity) ?? shifts.last(identity);
    if (!s || !modelSwitch.stopped(s.id)) return `${no}לא הייתה עצירת בטיחות בשיחה הנוכחית.`;
    if (this.isFresh(s.id)) return `${no}השיחה הזאת כבר התחילה נקייה אחרי עצירה, ונעצרה שוב. לא מנסים פעם נוספת.`;
    return null;
  }

  /** After refusal() said null. [written]: the handoff is this very op. */
  start(identity: string, by: string, written = false): void {
    const { shifts, store } = this.hq;
    const s = (shifts.current(identity) ?? shifts.last(identity))!, now = store.now();
    this.save(identity, { by, shift: s.id, askedAt: now, since: now });
    store.emit('model.fresh_asked', identity, { shift: s.id, by });
    if (!written) this.askHandoff(identity, s.id, by, now);
  }

  /** Its own `handoff` with `new_conversation`, in the op's transaction: he asked it in the chat. */
  onHandoff(identity: string): void {
    const { shifts, store, mailbox } = this.hq;
    if (this.pending(identity)) return; // this is the handoff it was asked for
    const s = shifts.current(identity) ?? shifts.last(identity), stop = s && this.hq.modelSwitch.stoppedAt(s.id);
    const why = this.refusal(identity, OWNER) ?? (this.ownerWrote(identity, stop!) ? null
      : `לא התחילה שיחה חדשה: רק כש${mailbox.label(OWNER)} מבקש, ולא נמצאה הודעה כזאת אחרי העצירה.`);
    if (!why) return this.start(identity, OWNER, true);
    mailbox.tell({ msg_id: `${FRESH_MSG}refused-${identity}-${store.now()}`, from: 'hq', to: identity, kind: 'system', priority: 'next',
      body: `ה-\`handoff\` נשמר. ${why} ממשיכים בשיחה הזאת, ואם ${mailbox.label(OWNER)} מחכה, לכתוב לו את זה.` });
  }

  /** He wrote to it since the stop; another button of the card is not that. */
  private ownerWrote(identity: string, since: number): boolean {
    const rows = this.hq.store.db.prepare('SELECT kind, ref, body FROM messages WHERE to_identity = ? AND from_identity = ? AND created_at >= ?')
      .all(identity, OWNER, since) as { kind: string; ref: string | null; body: string }[];
    return rows.some((m) => !(m.kind === 'answer' && m.ref?.startsWith(LOW_ASK) && LOW_OPTIONS.some((o) => m.body.endsWith(`: ${o}`))));
  }

  private askHandoff(identity: string, shift: string, by: string, now: number): void {
    const { mailbox } = this.hq;
    // `rotate-`: hq's own ask for a handoff, over with its shift (mailbox.ts settle, pendingFor).
    mailbox.tell({ msg_id: `rotate-${shift}-fresh-${now}`, from: 'hq', to: identity, kind: 'system', priority: 'next', body: [
      `אחרי הסבב הזה מתחילה לך שיחה חדשה ונקייה על ${this.modelOf(identity)}, לבקשת ${mailbox.label(by)}. לכתוב עכשיו \`handoff\`, ולא להתחיל עבודה חדשה.`,
      'מה שלא יהיה ב-`handoff` לא יעבור: ההנחיה המקורית וההודעות שכבר קראת לא יישלחו לשיחה החדשה. לכן לסכם את כל העבודה הפתוחה: מה התבקש ומי ביקש, איפה הקוד (ענף, PR), מה נעשה, הצעד הבא, איך סוגרים, מי מחכה למה, ועל אילו הודעות (`msg_id`) עוד לא ענית.',
      'את הנושא שנעצר לציין בשורה אחת כללית, עם מה שהוחלט לגביו. לא לצטט אותו, לא לפרט ולא לנסח מחדש.'].join('\n') });
  }

  /** Every watchdog sweep, for the deadlines and for what waited on background work. */
  async sweep(): Promise<void> {
    const keys = this.hq.store.db.prepare('SELECT key FROM meta WHERE key GLOB ?').pluck().all(`${REQ}*`) as string[];
    for (const k of keys) await this.step(k.slice(REQ.length));
  }

  private async step(identity: string): Promise<void> {
    const r = this.request(identity);
    if (!r || this.busy.has(identity)) return;
    this.busy.add(identity);
    try {
      if (r.next) this.report(identity, r);
      else await this.tryStart(identity, r);
    } finally { this.busy.delete(identity); }
  }

  private handoffAt(identity: string, since: number): number | null {
    return this.hq.store.db.prepare(`SELECT MAX(received_at) FROM ops WHERE identity = ? AND op = 'handoff' AND received_at >= ?`).pluck().get(identity, since) as number | null;
  }

  private async tryStart(identity: string, r: Request): Promise<void> {
    const { shifts, store, mailbox, cfg, scheduler } = this.hq;
    const who = mailbox.label(identity), no = `לא התחילה שיחה חדשה אצל ${who}: `;
    const giveUp = (id: string, why: string) => {
      this.drop(identity);
      store.emit('model.fresh_failed', identity, { shift: r.shift, why: id });
      this.say(r.by, identity, `failed-${r.shift}-${r.askedAt}`, no + why);
    };
    if (mailbox.responsibleFor(identity) !== identity) return giveUp('closed', 'המשימה נסגרה בינתיים.');
    const s = shifts.current(identity), waited = store.now() - r.askedAt;
    if (s && s.id !== r.shift) {
      // Started below, and hq fell before it wrote so.
      if (shifts.get(r.shift)?.end_reason === MODEL_FRESH) return this.began(identity, r, s);
      // Replaced another way (stuck, a session that would not resume): its prime was written as always, so it is not the clean one.
      mailbox.carryOver(identity, r.shift, Infinity); // the ask for a handoff is over
      return giveUp('replaced', 'השיחה שנעצרה הוחלפה בינתיים מסיבה אחרת, והעבודה נמשכת בשיחה שבאה אחריה.');
    }
    const handoff = this.handoffAt(identity, r.askedAt) != null, total = store.now() - r.since;
    if (!handoff && waited >= cfg.rotation.handoffWaitMs && (!s?.long_tool || total >= GIVE_UP_MS)) {
      return giveUp('no_handoff', 'לא נכתב סיכום של העבודה הפתוחה בזמן, ובלעדיו היא הייתה הולכת לאיבוד. השיחה הקודמת נשארה כמו שהיא, ואפשר לבקש שוב.');
    }
    if (total >= GIVE_UP_MS) return giveUp('busy', 'הסיכום נכתב, אבל במשך שעה לא היה רגע שקט להחליף בו שיחה. השיחה הקודמת נשארה כמו שהיא, ואפשר לבקש שוב.');
    if (!handoff || !s || s.state !== 'live' || s.in_turn || s.long_tool || s.bg_tasks !== '[]' || shifts.quotaParked?.()) return;
    let next: ShiftRow | null;
    try {
      next = await shifts.relaunch(s.id, MODEL_FRESH, s.started_at, { reason: MODEL_FRESH, kind: s.kind, taskId: s.task_id, forceNew: true, spareTurn: true });
    } catch (e) {
      const cur = shifts.get(s.id)!;
      // Not now (its worktree is being brought back): the old one still runs.
      if (e instanceof ShiftBusyError && cur.state === 'live' && cur.started_at === s.started_at) return;
      // The old one stopped and the new one did not come up: the task goes back to the queue, as after a crash.
      if (s.task_id != null && !shifts.current(identity) && scheduler.task(s.task_id)?.state === 'running') scheduler.setTaskState(s.task_id, 'interrupted');
      store.emit('model.fresh_error', identity, { shift: s.id, error: (e as Error).message });
      return giveUp('launch', 'ההפעלה נכשלה. העבודה תמשיך מהסיכום בהפעלה הבאה.');
    }
    if (next) this.began(identity, r, next); // null: a turn began first, and this waits for its end
  }

  private began(identity: string, r: Request, next: ShiftRow): void {
    const { store, mailbox } = this.hq;
    store.db.transaction(() => {
      this.save(identity, { ...r, next: next.id, startedAt: next.started_at });
      store.setMeta(FROM + next.id, r.by);
      if (next.task_id != null) store.db.prepare('UPDATE tasks SET shift_id = ? WHERE id = ?').run(next.id, next.task_id);
      store.emit('model.fresh_started', identity, { from: r.shift, shift: next.id, by: r.by });
      mailbox.tell({ msg_id: `${FRESH_MSG}start-${next.id}`, from: 'hq', to: identity, kind: 'system', priority: 'next', body: [
        `זו שיחה חדשה${next.task_id != null ? ` על משימה ${next.task_id}` : ''}, כי מנגנון הבטיחות עצר בקשה בשיחה הקודמת. ממשיכים מה-\`handoff\` שבתחילת השיחה.`,
        'ההנחיה המקורית וההודעות שנקראו שם לא מצורפות בכוונה. מה שנעצר נשאר סגור: לא מחפשים אותו, לא מנסחים אותו מחדש ולא שולחים אותו שוב, גם לא דרך תת-סוכן או עובד אחר. אם חסר משהו להמשך, שואלים את מי שביקש את העבודה.',
        ...(r.by === OWNER ? [`${mailbox.label(OWNER)} ביקש את השיחה החדשה ומחכה. קודם כל לכתוב לו עם \`tell\` ל-\`owner\` שורה אחת: שחזרת, ובמה העבודה ממשיכה.`] : [])].join('\n') });
    })();
  }

  /** One line to whoever asked: the model the new conversation runs on, by its own events. */
  private report(identity: string, r: Request): void {
    const { store, shifts, mailbox } = this.hq;
    const next = r.next!, who = mailbox.label(identity);
    const inits = store.db.prepare(`SELECT data FROM events WHERE identity = ? AND type = 'engine.init' AND ts >= ? ORDER BY seq DESC LIMIT 20`)
      .pluck().all(identity, r.startedAt) as string[];
    const init = inits.map((d) => JSON.parse(d) as { shift: string; ev: { model?: string } }).find((d) => d.shift === next && d.ev.model)?.ev.model;
    const model = shifts.get(next)?.lower_model ?? init;
    if (!model && store.now() - r.startedAt! < this.hq.cfg.rotation.handoffWaitMs) return;
    this.drop(identity);
    if (mailbox.get(`${FRESH_MSG}again-${next}`)) return; // stopped already: that said it
    const set = shifts.engineFor(identity).model;
    // On its own model, he gets no second notification: the worker's own line to him has one.
    this.say(r.by, identity, `model-${next}`, !model ? `השיחה החדשה אצל ${who} עלתה, אבל עוד לא התחילה לעבוד, ולכן לא ידוע על איזה מודל היא רצה.`
      : `השיחה החדשה אצל ${who} רצה על ${modelName(model)}.${set && bare(set) !== bare(model) ? ` זה לא המודל שמוגדר לה, ${modelName(set)}.` : ''}`, !!model && (!set || bare(set) === bare(model)));
  }

  /** model-switch.ts: a stop in this conversation (not only a subagent's). One that started here is not tried again. */
  onStop(identity: string, shift: string): void {
    const r = this.request(identity), now = this.hq.store.now();
    if (r && !r.next && r.shift === shift && this.handoffAt(identity, r.askedAt) != null) {
      // Stopped after the handoff was written: what was stopped now may be open mail, which the new conversation would get.
      this.save(identity, { ...r, askedAt: now + 1 });
      this.askHandoff(identity, shift, r.by, now);
    }
    const by = this.hq.store.getMeta(FROM + shift);
    if (by) this.say(by, identity, `again-${shift}`, `גם השיחה החדשה אצל ${this.hq.mailbox.label(identity)} נעצרה על ידי מנגנון הבטיחות. לא תתחיל עוד אחת. כדאי להחליט אם להמשיך רק בחלקים אחרים של העבודה, או לעצור אותה.`);
  }

  /** To him in the worker's own conversation, where he asked; it is no answer of the worker's to him (mailbox.ts, FRESH_MSG). */
  private say(by: string, identity: IdentityId, id: string, body: string, quiet = false): void {
    const { mailbox, cfg } = this.hq;
    const msg_id = `${FRESH_MSG}${id}`;
    if (by === OWNER) mailbox.tell({ msg_id, from: identity, to: OWNER, priority: 'next', body, alert_hint: quiet ? 'fyi' : null });
    else mailbox.tell({ msg_id, from: 'hq', to: mailbox.responsibleFor(by) ?? cfg.managerId, kind: 'system', priority: 'next', body });
  }
}
