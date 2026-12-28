// model-switch (task 3708): a model's safeguards stopped a request, and Claude Code went on with it on the fallback model
// it has for that kind of stop (switchModelsOnFlag, adapter spec.ts), or had none and the work stopped there. The choice of
// the model is the CLI's: hq only says so, and brings the work back to the model it sets.
// - The manager hears of a switch and of a stop: who, which task, from which model to which, and the kind of stop. One
//   message of each for a shift in REPEAT_MS, and the conversation's own switch is told also after a subagent's. His own shift's go to the automation's owner: he may be the one who is stopped.
//   Never what was stopped, and never the CLI's explanation of it.
// - The task is labelled (`lower-model:<model>`), a subagent's switch included. A stop did nothing on another model.
// - The way back: the configured model comes with every start (`--model`), and a live run stays on the lower one. So a
//   worker rests after restOnPressureMs of quiet, not restAfterMs, and a resident, which never rests, starts again on the
//   same conversation (watchdog.ts). Again on the same conversation: RETURN_MS apart, since what was stopped is still in it.
// - An old Claude Code (task 3791): the fallback is in the CLI's own table, and one from before a model has none for it. On
//   24/12 yoav, up since before the update, was on 2.1.303 with Opus 5.6: his turn stopped, where 2.1.357 goes on. So a run
//   on another version than the one shifts start with now goes the same way back, once for each version.
// - A stop is told also when only the turn's error says it (turn.error, with no model_refusal_* event).
// - A conversation that fell as far as LOW_MODEL does not just go on (his decision, 24/12): the owner of the company is asked
//   how to go on, and the worker is asked what in its brief may have caused the stop, for its manager to settle. It goes in
//   behind the running turn (`later`), which ends on the lower model as it would have.
// - When it is back (or its run ended), the manager gets what was written on LOW_MODEL: the messages, the questions, and the
//   tasks opened and closed, by id and title from hq's tables, never the text (task 3798, 24/12: a conclusion written there
//   reached the owner and its task closed). Nothing written: nothing sent.
// - Or a new conversation instead of the same one, when he or the worker's manager asks for it: fresh-conversation.ts.
// The automation is `model-switch` in org.yaml; off, the labels stay and nothing is told or brought back early.
import { pre, type EngineEvent, type HqEvent } from '@company/shared';
import type { Hq } from './hq.ts';
import { FRESH_OPTION } from './fresh-conversation.ts';
import { LOW_ASK, OWN_WORDS } from './inbox.ts';
import type { ShiftRow } from './shifts.ts';
import { getIdentity } from './org.ts';
import { hhmm } from './timezone.ts';

export const AUTOMATION = 'model-switch';
export const REPEAT_MS = 6 * 3_600_000;
export const RETURN_MS = 3_600_000;
export const LABEL = 'lower-model:';
/** And a third, FRESH_OPTION with the worker's own model: once for a stop (fresh-conversation.ts). */
export const LOW_OPTIONS = ['המשך בלי מה שנעצר', 'עצירת העבודה'];
export const LOW_MODEL = 'claude-opus-4-8';
const SPAN = 'model_switch.span.'; // + shift: since when its conversation is on LOW_MODEL
const SETTLE_MS = 60_000; // a run that just ended: its task closes, and what it wrote last is read in, after it
const LIST_MAX = 20;

export interface ModelStop {
  /** switch: the work went on on `to`. stop: Claude Code has no fallback for this kind. */
  kind: 'switch' | 'stop';
  /** Only a subagent's answer (or a side question's) is from `to`; the conversation's model did not change. */
  local: boolean;
  from: string; to: string | null; category: string | null;
}

/** Since 2.1.357 the CLI reports a model without the `[1m]` it was started with. */
const bare = (m: string): string => m.replace(/\[1m\]$/, '');

/** `claude-opus-4-8[1m]` -> `Opus 4.8`, as the app writes it; a name of another shape as it is. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)-(\d{1,2})$/.exec(bare(id));
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}.${m[3]}` : id;
}

export function modelStop(ev: EngineEvent): ModelStop | null {
  if (ev.kind !== 'other' || ev.type !== 'system' || !ev.subtype?.startsWith('model_refusal_')) return null;
  const raw = ev.raw as Record<string, unknown>;
  // Names only: they go into a label and a message.
  const name = (v: unknown): string | null => (typeof v === 'string' && /^[\w.[\]-]{1,80}$/.test(v) ? v : null);
  const from = name(raw.original_model) ?? '?', category = name(raw.api_refusal_category);
  if (ev.subtype === 'model_refusal_no_fallback') return { kind: 'stop', local: false, from, to: null, category };
  const to = name(raw.fallback_model);
  return ev.subtype === 'model_refusal_fallback' && to ? { kind: 'switch', local: raw.scope === 'local', from, to, category } : null;
}

/** A turn's error that is a safeguards' stop, in the CLI's words; its names only. */
export function errorStop(text: unknown): ModelStop | null {
  const t = typeof text === 'string' ? text : '';
  const m = /^API Error: ([\w.[\] -]{1,80})'s (?:[\w-]+ )?safeguards flagged /.exec(t);
  return m ? { kind: 'stop', local: false, from: m[1]!, to: null, category: /^Details: `\[(\w{1,40})\]`/m.exec(t)?.[1] ?? null } : null;
}

/** shifts.lower_model after this event; undefined = as it was. */
export function lowerModel(cur: string | null, ev: EngineEvent): string | null | undefined {
  if (ev.kind === 'init') return cur && ev.model && bare(ev.model) !== bare(cur) ? null : undefined;
  const s = modelStop(ev);
  return s?.kind === 'switch' && !s.local ? s.to : undefined;
}

export class ModelSwitch {
  private hq: Hq;
  private current: () => string | null;
  constructor(hq: Hq, current: () => string | null = () => null) {
    this.hq = hq;
    this.current = current;
    // The refusal's own event comes before the turn's error, so `told` below makes one message of the two.
    hq.store.onEvent((e) => { if (e.type === 'engine.other' || e.type === 'turn.error') queueMicrotask(() => hq.store.bg(this.onEvent(e), AUTOMATION)); });
  }

  /** The identity whose org.yaml automations hold `model-switch`; null = no such automation. */
  owner(): string | null {
    const r = this.hq.store.db.prepare(`SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1`).get(`%/${AUTOMATION}`) as { key: string } | undefined;
    return r ? r.key.slice(0, -(AUTOMATION.length + 1)) : null;
  }

  enabled(): boolean { return this.hq.automationOn(AUTOMATION); }

  /** A stop of the conversation itself (not only of a subagent) was told on in this shift. */
  stopped(shift: string): boolean { return this.stoppedAt(shift) != null; }

  /** When the first of them was told; null: none. */
  stoppedAt(shift: string): number | null {
    const at = ['switch', 'stop', 'low'].map((k) => this.hq.store.getMeta(`model_switch.${k}.${shift}`)).filter((v) => v != null).map(Number);
    return at.length ? Math.min(...at) : null;
  }

  async onEvent(e: HqEvent): Promise<void> {
    const { shift, ev, text } = e.data as { shift: string; ev?: EngineEvent; text?: string };
    const s = ev ? modelStop(ev) : errorStop(text);
    if (!s || !e.identity) return;
    if (!s.local) this.hq.freshConversation.onStop(e.identity, shift);
    const { store, scheduler, mailbox, cfg } = this.hq;
    const row = this.hq.shifts.get(shift), taskId = row?.task_id ?? null;
    const task = taskId == null ? undefined : scheduler.task(taskId);
    if (task && s.to) {
      const label = `${LABEL}${s.to}`;
      if (!(JSON.parse(task.labels || '[]') as string[]).includes(label)) scheduler.setTaskLabels(task.id, [label], []);
    }
    const to = e.identity === cfg.managerId ? this.owner() : cfg.managerId;
    const what = s.local ? 'local' : s.kind, now = store.now();
    const told = (k: string) => now - Number(store.getMeta(`model_switch.${k}.${shift}`) ?? -REPEAT_MS) < REPEAT_MS;
    if (!to || to === e.identity || !this.enabled()) return;
    if (s.to && !s.local && bare(s.to) === LOW_MODEL && !store.getMeta(SPAN + shift)) store.setMeta(SPAN + shift, String(store.now()));
    // Before the manager's own: a fall to a model above LOW_MODEL in the same shift does not hide this one.
    if (s.to && !s.local && bare(s.to) === LOW_MODEL && !told('low')) this.low(e.identity, shift, s, task?.title ?? null, to);
    if (told(what) || (s.local && told('switch'))) return;
    store.setMeta(`model_switch.${what}.${shift}`, String(now));
    const who = `${mailbox.label(e.identity)} (\`${e.identity}\`)${task ? `, משימה ${task.id} «${task.title}»` : ''}`;
    const why = `מנגנון הבטיחות של \`${s.from}\` עצר בקשה${s.category ? ` (סוג העצירה: \`${s.category}\`)` : ''}`;
    const old = row && this.oldCli(row) ? row.cli_version : null;
    const body = s.kind === 'stop'
      ? [`עבודה נעצרה: ${who}.`,
        `${why}, ו-Claude Code לא העביר אותה למודל אחר. הבקשה (בשיחה, או בתת-סוכן שלה) נשארה בלי תשובה, ו-hq לא ישלח אותה שוב.`,
        ...(old ? [`המשמרת רצה על Claude Code ישן, ${old}, והגרסה הנוכחית היא ${this.current()}. ייתכן שהוא לא מכיר מודל חלופי למודל הזה. ${this.refresh(row!) ? 'אחרי כמה דקות שקטות hq יעביר אותה לנוכחית, על אותה שיחה.' : 'hq כבר ניסה פעם אחת להעביר אותה לנוכחית: לבדוק את `current` בשרת שלה.'}`] : []),
        `לא מנסחים מחדש את מה שנעצר ולא שולחים אותו שוב. צריך להחליט: ממשיכים בחלק אחר של העבודה, או מעלים את זה ${pre('ל', mailbox.names.owner.name)}.`]
      : [`ירידת מודל: ${who}. מ-\`${s.from}\` ל-\`${s.to}\`${s.local ? ', רק בתת-סוכן' : ''}.`,
        `${why}, והעבודה נמשכת על המודל ש-Claude Code קבע לעצירה כזאת.`,
        s.local ? 'השיחה עצמה נשארה על המודל שלה.' : 'השיחה חוזרת למודל הרגיל כשהיא שקטה (לכל היותר פעם בשעה), ובכל הפעלה חדשה.',
        ...(task ? [`המשימה סומנה \`${LABEL}${s.to}\`. את ה-PR שלה סוקרים עם הסוכן \`reviewer\`, שרץ על המודל הרגיל.`] : [])];
    if (!s.local && !this.hq.freshConversation.isFresh(shift)) body.push(`אפשר גם להתחיל שיחה חדשה על ${this.hq.freshConversation.modelOf(e.identity)}, שממשיכה מ-\`handoff\` בלי מה שנעצר: \`tell\` ל-\`${e.identity}\` עם \`new_conversation: true\`.`);
    mailbox.tell({ msg_id: `model-${what}-${shift}-${now}`, from: 'hq', to, kind: 'system', priority: 'next', body: body.join('\n') });
  }

  /**
   * He is asked how to go on, by the stopped worker itself, so his answer reaches it (or whoever answers for its task once
   * that is closed: mailbox.ts failClosed). An ask and not a `tell`: a message of the worker's own to him in the middle of a
   * turn would count as the answer to what he asked (mailbox.ts onTurnEnd). Not blocking: with no answer the rest goes on.
   */
  private low(identity: string, shift: string, s: ModelStop, task: string | null, sender: string): void {
    const { store, mailbox } = this.hq;
    const now = store.now(), who = getIdentity(store, identity), owner = mailbox.names.owner.name;
    store.setMeta(`model_switch.low.${shift}`, String(now));
    const boss = who?.reports_to ?? sender;
    const work = task ? `מה התבקש: «${task}».` : who?.title ? `התפקיד: ${who.title}.` : '';
    const fresh = this.hq.freshConversation.isFresh(shift) ? [] : [FRESH_OPTION + this.hq.freshConversation.modelOf(identity)];
    const headline = `ירידת מודל אצל ${mailbox.label(identity)}. איך להמשיך?`;
    // One card at a time: the one he has not answered yet says the same.
    if (!mailbox.openAsks().some((a) => a.from_identity === identity && a.id.startsWith(LOW_ASK))) {
      mailbox.ask({ msg_id: `${LOW_ASK}${shift}-${now}-owner`, from: identity, blocking: false, title: headline, headline, options: [...LOW_OPTIONS, ...fresh], question: [
        `המודל ירד מ-${modelName(s.from)} ל-${modelName(s.to!)}, מודל חלש יותר, כי מנגנון הבטיחות עצר בקשה באמצע העבודה.`,
        ...(work ? [work] : []),
        'מתבצע בירור מה בהנחיה גרם לעצירה.',
        ...(fresh.length ? ['שיחה חדשה: סיכום של העבודה הפתוחה עובר לשיחה נקייה, בלי מה שנעצר. אפשר פעם אחת לכל עצירה.'] : []),
        'בלי תשובה: אחרי הצעד שרץ עכשיו, העבודה תימשך רק בחלקים שלא קשורים למה שנעצר.'].join('\n') });
    }
    mailbox.tell({ msg_id: `${LOW_ASK}${shift}-${now}`, from: 'hq', to: identity, kind: 'system', priority: 'later', body: [
      `השיחה שלך ירדה ל-\`${s.to}\`: מנגנון הבטיחות של \`${s.from}\` עצר בקשה${s.category ? ` (סוג העצירה: \`${s.category}\`)` : ''}. לא ממשיכים כאילו לא קרה כלום:`,
      task ? '1. לקרוא שוב את ההנחיה של המשימה.' : '1. לקרוא שוב את הבקשה האחרונה שעליה עבדת.',
      `2. לכתוב ${pre('ל', mailbox.label(boss))} (\`${boss}\`) ב-\`tell\` מה בה כנראה גרם לעצירה, בלי לצטט את התוכן שנעצר.`,
      `3. ${owner} כבר נשאל בשמך איך להמשיך, והתשובה תגיע אליך. לא לשאול שוב. עד אז להמשיך רק בחלקים שלא קשורים למה שנעצר.`,
      'לא מנסחים מחדש את מה שנעצר ולא שולחים אותו שוב, גם לא דרך תת-סוכן או עובד אחר, וגם לא אחרי תשובה.'].join('\n') });
  }

  /** Every watchdog sweep: a conversation that was on LOW_MODEL and is not any more. From the store, so an hq restart loses none. */
  written(): void {
    const { store, shifts } = this.hq;
    for (const { key, value } of store.db.prepare(`SELECT key, value FROM meta WHERE key GLOB ?`).all(`${SPAN}*`) as { key: string; value: string }[]) {
      const s = shifts.get(key.slice(SPAN.length)), from = Number(value), now = store.now();
      const restarted = !!s && s.started_at > from, on = !!s?.lower_model && bare(s.lower_model) === LOW_MODEL;
      // A dead run may never come up again (its task was closed): it is over as one that ended is.
      const over = s?.state === 'ended' || s?.state === 'dead';
      if (s && !restarted && (over ? now - (s.ended_at ?? s.last_event_at ?? 0) < SETTLE_MS : on)) continue;
      if (s) {
        // The identity's next shift is on its own model.
        const next = over ? (store.db.prepare('SELECT MIN(started_at) t FROM shifts WHERE identity = ? AND started_at > ?').get(s.identity, s.started_at) as { t: number | null }).t : null;
        this.report(s, from, restarted ? s.started_at : next ?? now);
      }
      // Only after the report: its id is fixed, so an hq that fell in between sends it once.
      if (s && restarted && on) store.setMeta(key, String(s.started_at)); // it fell again since
      else store.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    }
  }

  private report(s: ShiftRow, from: number, until: number): void {
    const { store, scheduler, mailbox, cfg } = this.hq;
    const to = s.identity === cfg.managerId ? this.owner() : cfg.managerId;
    if (!to || to === s.identity || !this.enabled()) return;
    const tz = this.hq.timeZone(), at = (ts: number) => hhmm(ts, tz);
    const sent = (store.db.prepare(`SELECT id, to_identity, created_at FROM messages WHERE from_identity = ? AND created_at > 0 AND created_at >= ? AND created_at < ?
      AND kind != 'note' AND ${OWN_WORDS('id')} ORDER BY created_at`).all(s.identity, from, until) as { id: string; to_identity: string; created_at: number }[])
      .map((m) => `ל${/^[֐-׿]/.test(mailbox.label(m.to_identity)) ? '' : '-'}${mailbox.label(m.to_identity)}, ${at(m.created_at)} (\`${m.id}\`)`);
    // Without the question hq asked in its name (low() above).
    const asked = (store.db.prepare(`SELECT id, title FROM inbox WHERE from_identity = ? AND kind IN ('ask','go') AND created_at >= ? AND created_at < ?
      AND COALESCE(ref, '') NOT LIKE '${LOW_ASK}%' ORDER BY id`).all(s.identity, from, until) as { id: number; title: string }[]).map((i) => `«${i.title}» (inbox-${i.id})`);
    const opened: string[] = [];
    // Newest first, and only as far back as the window: a walk over all of them reads every body from disk.
    for (const t of store.db.prepare(`SELECT id, title, labels, created_at FROM tasks ORDER BY id DESC`).iterate() as Iterable<{ id: number; title: string; labels: string; created_at: number }>) {
      if (t.created_at < from) break;
      if (t.created_at < until && (JSON.parse(t.labels || '[]') as string[]).includes(`opened-by:${s.identity}`)) opened.unshift(`${t.id} «${t.title}»`);
    }
    const done = new Map<number, string>();
    const close = (t: { id: number; title: string; state: string; updated_at: number } | null | undefined) => {
      if (t && (t.state === 'done' || t.state === 'closed') && t.updated_at >= from) done.set(t.id, `${t.id} «${t.title}»`);
    };
    if (s.task_id != null) close(scheduler.task(s.task_id));
    for (const e of store.db.prepare(`SELECT data FROM events WHERE identity = ? AND type = 'op.close_team' AND ts >= ? AND ts < ? ORDER BY seq`).all(s.identity, from, until) as { data: string }[]) {
      const team = (JSON.parse(e.data) as { args?: { team?: unknown } }).args?.team;
      if (typeof team === 'string') close(scheduler.findTeam(team).task);
    }
    const parts = ([['הודעות', sent], ['שאלות ובקשות אישור', asked], ['משימות שנפתחו', opened], ['משימות שנסגרו', [...done.values()]]] as [string, string[]][]).filter(([, l]) => l.length);
    if (!parts.length) return;
    mailbox.tell({ msg_id: `model-written-${s.id}-${from}`, from: 'hq', to, kind: 'system', priority: 'next', body: [
      `מה נכתב על \`${LOW_MODEL}\`: ${mailbox.label(s.identity)} (\`${s.identity}\`), ${at(from)} עד ${at(until)}. השיחה כבר לא על המודל הזה.`,
      ...parts.map(([name, l]) => `${name} (${l.length}): ${l.slice(0, LIST_MAX).join(' · ')}${l.length > LIST_MAX ? ` · ועוד ${l.length - LIST_MAX}` : ''}`),
      'כדאי לבדוק מסקנות והחלטות שיצאו משם.'].join('\n') });
  }

  /** A run on another Claude Code than the one a shift starts with now. Codex has versions of its own. */
  oldCli(s: Pick<ShiftRow, 'account' | 'cli_version'>): boolean {
    const now = this.current();
    return !!now && !!s.cli_version && s.account !== 'codex' && s.cli_version !== now;
  }

  /** GET /api/shifts: the version shifts start with now, and the live ones that are on another, or not known yet. */
  cli(): { current: string | null; old: { shift: string; version: string }[]; unknown: string[] } {
    const live = this.hq.shifts.active().filter((s) => s.kind !== 'foreign' && s.account !== 'codex');
    return { current: this.current(), old: live.filter((s) => this.oldCli(s)).map((s) => ({ shift: s.id, version: s.cli_version! })),
      unknown: live.filter((s) => !s.cli_version).map((s) => s.id) };
  }

  /** On an old Claude Code, and not yet started again for the current one: a node still on the old one would give it again. */
  private refresh(s: ShiftRow): boolean {
    return this.oldCli(s) && this.hq.store.getMeta(`model_switch.cli.${s.identity}`) !== this.current();
  }

  /** The watchdog's: a worker rests for this, and its next start is on the current Claude Code. */
  resting(s: ShiftRow): void {
    if (this.oldCli(s)) this.hq.store.setMeta(`model_switch.cli.${s.identity}`, this.current()!);
  }

  /** The watchdog's: this run is below the model hq sets, or on an old Claude Code, and may start again in a quiet moment. */
  due(s: ShiftRow): boolean {
    return (!!s.lower_model || this.refresh(s)) && this.enabled() && !this.hq.freshConversation.pending(s.identity) && this.hq.store.now() - Number(this.hq.store.getMeta(`model_switch.back.${s.identity}`) ?? -RETURN_MS) >= RETURN_MS;
  }

  /** A resident, quiet: the same conversation again, on the configured model and the current Claude Code. Failed: ensureResidents brings it up. */
  async back(s: ShiftRow): Promise<void> {
    const { store, shifts } = this.hq;
    store.setMeta(`model_switch.back.${s.identity}`, String(store.now()));
    const version = this.oldCli(s) ? this.current() : null, reason = s.lower_model ? 'model_return' : 'cli_update';
    try {
      const next = await shifts.relaunch(s.id, reason, s.started_at, { reason, kind: s.kind, taskId: s.task_id });
      if (!next) return;
      if (version) store.setMeta(`model_switch.cli.${s.identity}`, version);
      store.emit('model.returned', s.identity, { shift: s.id, from: s.lower_model, ...(version ? { cli: [s.cli_version, version] } : {}) });
    } catch (e) {
      store.emit('model.return_failed', s.identity, { shift: s.id, error: (e as Error).message });
    }
  }
}
