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
// The automation is `model-switch` in org.yaml; off, the labels stay and nothing is told or brought back early.
import { pre, type EngineEvent, type HqEvent } from '@company/shared';
import type { Hq } from './hq.ts';
import type { ShiftRow } from './shifts.ts';

export const AUTOMATION = 'model-switch';
export const REPEAT_MS = 6 * 3_600_000;
export const RETURN_MS = 3_600_000;
export const LABEL = 'lower-model:';

export interface ModelStop {
  /** switch: the work went on on `to`. stop: Claude Code has no fallback for this kind. */
  kind: 'switch' | 'stop';
  /** Only a subagent's answer (or a side question's) is from `to`; the conversation's model did not change. */
  local: boolean;
  from: string; to: string | null; category: string | null;
}

/** Since 2.1.357 the CLI reports a model without the `[1m]` it was started with. */
const bare = (m: string): string => m.replace(/\[1m\]$/, '');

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

/** shifts.lower_model after this event; undefined = as it was. */
export function lowerModel(cur: string | null, ev: EngineEvent): string | null | undefined {
  if (ev.kind === 'init') return cur && ev.model && bare(ev.model) !== bare(cur) ? null : undefined;
  const s = modelStop(ev);
  return s?.kind === 'switch' && !s.local ? s.to : undefined;
}

export class ModelSwitch {
  private hq: Hq;
  constructor(hq: Hq) {
    this.hq = hq;
    hq.store.onEvent((e) => { if (e.type === 'engine.other') queueMicrotask(() => hq.store.bg(this.onEvent(e), AUTOMATION)); });
  }

  /** The identity whose org.yaml automations hold `model-switch`; null = no such automation. */
  owner(): string | null {
    const r = this.hq.store.db.prepare(`SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1`).get(`%/${AUTOMATION}`) as { key: string } | undefined;
    return r ? r.key.slice(0, -(AUTOMATION.length + 1)) : null;
  }

  enabled(): boolean { return this.hq.automationOn(AUTOMATION); }

  async onEvent(e: HqEvent): Promise<void> {
    const { shift, ev } = e.data as { shift: string; ev: EngineEvent };
    const s = modelStop(ev);
    if (!s || !e.identity) return;
    const { store, scheduler, mailbox, cfg } = this.hq;
    const taskId = this.hq.shifts.get(shift)?.task_id ?? null;
    const task = taskId == null ? undefined : scheduler.task(taskId);
    if (task && s.to) {
      const label = `${LABEL}${s.to}`;
      if (!(JSON.parse(task.labels || '[]') as string[]).includes(label)) scheduler.setTaskLabels(task.id, [label], []);
    }
    const to = e.identity === cfg.managerId ? this.owner() : cfg.managerId;
    const what = s.local ? 'local' : s.kind, now = store.now();
    const told = (k: string) => now - Number(store.getMeta(`model_switch.${k}.${shift}`) ?? -REPEAT_MS) < REPEAT_MS;
    if (!to || to === e.identity || !this.enabled() || told(what) || (s.local && told('switch'))) return;
    store.setMeta(`model_switch.${what}.${shift}`, String(now));
    const who = `${mailbox.label(e.identity)} (\`${e.identity}\`)${task ? `, משימה ${task.id} «${task.title}»` : ''}`;
    const why = `מנגנון הבטיחות של \`${s.from}\` עצר בקשה${s.category ? ` (סוג העצירה: \`${s.category}\`)` : ''}`;
    const body = s.kind === 'stop'
      ? [`עבודה נעצרה: ${who}.`,
        `${why}, ול-Claude Code אין מודל אחר לסוג הזה. הבקשה (בשיחה, או בתת-סוכן שלה) נשארה בלי תשובה, ו-hq לא ישלח אותה שוב.`,
        `לא מנסחים מחדש את מה שנעצר ולא שולחים אותו שוב. צריך להחליט: ממשיכים בחלק אחר של העבודה, או מעלים את זה ${pre('ל', mailbox.names.owner.name)}.`]
      : [`ירידת מודל: ${who}. מ-\`${s.from}\` ל-\`${s.to}\`${s.local ? ', רק בתת-סוכן' : ''}.`,
        `${why}, והעבודה נמשכת על המודל ש-Claude Code קבע לעצירה כזאת.`,
        s.local ? 'השיחה עצמה נשארה על המודל שלה.' : 'השיחה חוזרת למודל הרגיל כשהיא שקטה (לכל היותר פעם בשעה), ובכל הפעלה חדשה.',
        ...(task ? [`המשימה סומנה \`${LABEL}${s.to}\`. את ה-PR שלה סוקרים עם הסוכן \`reviewer\`, שרץ על המודל הרגיל.`] : [])];
    mailbox.tell({ msg_id: `model-${what}-${shift}-${now}`, from: 'hq', to, kind: 'system', priority: 'next', body: body.join('\n') });
  }

  /** The watchdog's: this run is below the model hq sets, and may go back to it in a quiet moment. */
  due(s: ShiftRow): boolean {
    return !!s.lower_model && this.enabled() && this.hq.store.now() - Number(this.hq.store.getMeta(`model_switch.back.${s.identity}`) ?? -RETURN_MS) >= RETURN_MS;
  }

  /** A resident, quiet: the same conversation again, on the configured model. Failed: ensureResidents brings it up. */
  async back(s: ShiftRow): Promise<void> {
    const { store, shifts } = this.hq;
    store.setMeta(`model_switch.back.${s.identity}`, String(store.now()));
    try {
      const next = await shifts.relaunch(s.id, 'model_return', s.started_at, { reason: 'model_return', kind: s.kind, taskId: s.task_id });
      if (next) store.emit('model.returned', s.identity, { shift: s.id, from: s.lower_model });
    } catch (e) {
      store.emit('model.return_failed', s.identity, { shift: s.id, error: (e as Error).message });
    }
  }
}
