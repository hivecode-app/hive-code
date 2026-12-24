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
// The automation is `model-switch` in org.yaml; off, the labels stay and nothing is told or brought back early.
import { pre, type EngineEvent, type HqEvent } from '@company/shared';
import type { Hq } from './hq.ts';
import { LOW_ASK } from './inbox.ts';
import type { ShiftRow } from './shifts.ts';
import { getIdentity } from './org.ts';

export const AUTOMATION = 'model-switch';
export const REPEAT_MS = 6 * 3_600_000;
export const RETURN_MS = 3_600_000;
export const LABEL = 'lower-model:';
const LOW_OPTIONS = ['המשך בלי מה שנעצר', 'עצירת העבודה'];
export const LOW_MODEL = 'claude-opus-4-8';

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

  async onEvent(e: HqEvent): Promise<void> {
    const { shift, ev, text } = e.data as { shift: string; ev?: EngineEvent; text?: string };
    const s = ev ? modelStop(ev) : errorStop(text);
    if (!s || !e.identity) return;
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
    const headline = `ירידת מודל אצל ${mailbox.label(identity)}. איך להמשיך?`;
    // One card at a time: the one he has not answered yet says the same.
    if (!mailbox.openAsks().some((a) => a.from_identity === identity && a.id.startsWith(LOW_ASK))) {
      mailbox.ask({ msg_id: `${LOW_ASK}${shift}-${now}-owner`, from: identity, blocking: false, title: headline, headline, options: LOW_OPTIONS, question: [
        `המודל ירד מ-${modelName(s.from)} ל-${modelName(s.to!)}, מודל חלש יותר, כי מנגנון הבטיחות עצר בקשה באמצע העבודה.`,
        ...(work ? [work] : []),
        'מתבצע בירור מה בהנחיה גרם לעצירה.',
        'בלי תשובה: אחרי הצעד שרץ עכשיו, העבודה תימשך רק בחלקים שלא קשורים למה שנעצר.'].join('\n') });
    }
    mailbox.tell({ msg_id: `${LOW_ASK}${shift}-${now}`, from: 'hq', to: identity, kind: 'system', priority: 'later', body: [
      `השיחה שלך ירדה ל-\`${s.to}\`: מנגנון הבטיחות של \`${s.from}\` עצר בקשה${s.category ? ` (סוג העצירה: \`${s.category}\`)` : ''}. לא ממשיכים כאילו לא קרה כלום:`,
      task ? '1. לקרוא שוב את ההנחיה של המשימה.' : '1. לקרוא שוב את הבקשה האחרונה שעליה עבדת.',
      `2. לכתוב ${pre('ל', mailbox.label(boss))} (\`${boss}\`) ב-\`tell\` מה בה כנראה גרם לעצירה, בלי לצטט את התוכן שנעצר.`,
      `3. ${owner} כבר נשאל בשמך איך להמשיך, והתשובה תגיע אליך. לא לשאול שוב. עד אז להמשיך רק בחלקים שלא קשורים למה שנעצר.`,
      'לא מנסחים מחדש את מה שנעצר ולא שולחים אותו שוב, גם לא דרך תת-סוכן או עובד אחר, וגם לא אחרי תשובה.'].join('\n') });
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
    return (!!s.lower_model || this.refresh(s)) && this.enabled() && this.hq.store.now() - Number(this.hq.store.getMeta(`model_switch.back.${s.identity}`) ?? -RETURN_MS) >= RETURN_MS;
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
