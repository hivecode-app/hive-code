// The decision log: what was decided, by whom, why, and whether the owner said it, it follows from what the owner said, or it was
// decided without the owner. A decision is a `remember` of kind `decision` in `ops`, so there is one memory and not two: a record is
// never changed or deleted, and what is in force is read from `replaces` (memory-replaced.ts). hq adds the owner's own answers to
// questions and GO requests by itself (`auto`). Only the owner's device changes a decision (`change`) or sets "ask me next time"
// (`askNext`), so a worker can write neither in the owner's name.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OWNER, type AskDTO, type DecisionBasis, type DecisionDTO, type DecisionPage } from '@company/shared';
import { secretIn } from './memory-registry.ts';
import { chainOf, replacedBy, ReplaceError } from './memory-replaced.ts';
import { goVerdict, type Mailbox } from './mailbox.ts';
import { wasTold } from './op-notes.ts';
import { getIdentity, projectLead } from './org.ts';
import type { Store } from './store.ts';
import { CHANGE_MARK, ownWords, unverified } from './task-context.ts';

type Args = Record<string, unknown>;
interface Op { id: string; identity: string; args: string; received_at: number }
interface TaskAt { id: number; project: string | null }
type Row = Omit<DecisionDTO, 'by_name' | 'task_title' | 'replaced_by' | 'ask_next'>;

const BASES: readonly DecisionBasis[] = ['said', 'derived', 'alone'];
/** What only hq writes in a record. A worker's call that has them loses them. */
const HQ_FIELDS = ['auto', 'chose', 'asked', 'changed', 'instead_of', 'task', 'tasks', 'in_project', 'unverified', 'rule', 'about'];
const MAX_ITEMS = 10, MAX_TEXT = 4000, MAX_RULES = 30, MAX_OPTIONS = 5, OPTION_CHARS = 80;
/** What hq answers for him when he closes a card without words (mailbox.ts complete, answer). */
const NO_WORDS = new Set(['סיימתי', '(תמונה מצורפת)']);

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const line = (v: unknown, max: number): string => {
  const t = s(v).replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};
const idsIn = (v: unknown): string[] => s(v).split(/[\s,]+/).filter(Boolean);
/** A copy passed on to whoever is responsible (mailbox.ts) stands for the message it copies. */
const original = (id: string): string => id.replace(/(?:-fwd)+$/, '');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const bad = (message: string, he: string): never => { throw new ReplaceError(`decision: ${message}`, he); };

export class DecisionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export interface DecisionFilter { project?: string; basis?: DecisionBasis; task?: number; before?: string; limit?: number }
export interface AskFirstRules { company: string[]; project: string[] }

export class Decisions {
  private readonly store: Store;
  private readonly mailbox: Mailbox;
  private readonly companyDir: string;
  private readonly managerId: string;
  /** A record never changes, and neither does a message it quotes, so what a quote is worth is worked out once. */
  private readonly seen = new Map<string, Row>();
  private written = 0;

  constructor(store: Store, mailbox: Mailbox, cfg: { companyDir: string; managerId: string }) {
    this.store = store;
    this.mailbox = mailbox;
    this.companyDir = cfg.companyDir;
    this.managerId = cfg.managerId;
  }

  // ── a worker's record ─────────────────────────────────────────────────────
  /** The checks of a worker's `remember` (ingest.ts), after checkReplaces. Fills in the task. Returns a warning for the worker, or null. */
  check(identity: string, a: Args): string | null {
    for (const k of HQ_FIELDS) delete a[k];
    this.guard(a);
    if (a.kind !== 'decision') { for (const k of ['basis', 'why', 'rejected', 'options']) delete a[k]; return null; }
    if (a.file !== undefined) return null;
    this.checkOptions(a);
    const task = this.taskAt(identity, this.store.now());
    if (task) a.task = task.id;
    const project = s(a.project) || task?.project || getIdentity(this.store, identity)?.project;
    if (project) a.in_project = project;
    if (a.basis === undefined || a.basis === null) {
      delete a.basis;
      return 'Stored. The record does not say where the decision comes from, so the owner sees it as decided without them unless its quote is word for word. Next time add `basis`: `said`, `derived` or `alone`.';
    }
    this.checkBasis(a);
    return null;
  }

  /** The other ways that were reasonable: the app shows each as a button that changes the decision to it. */
  private checkOptions(a: Args): void {
    if (a.options === undefined || a.options === null) { delete a.options; return; }
    const list = [...new Set(strings(a.options).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean))];
    if (!Array.isArray(a.options) || list.length > MAX_OPTIONS || list.some((x) => x.length > OPTION_CHARS)) {
      bad(`options is up to ${MAX_OPTIONS} short texts of up to ${OPTION_CHARS} characters`, `\`options\` הוא עד ${MAX_OPTIONS} אפשרויות אחרות, כל אחת עד ${OPTION_CHARS} תווים: הן הכפתורים שהבעלים רואה`);
    }
    if (list.length) a.options = list; else delete a.options;
  }

  private checkBasis(a: Args): void {
    const quote = s(a.quote), source = s(a.source);
    if (!BASES.includes(a.basis as DecisionBasis)) bad('basis must be said, derived or alone', '`basis` הוא `said`, `derived` או `alone`');
    if (a.basis === 'alone') {
      if (quote) bad('alone has no quote', 'החלטה שהתקבלה בלי הבעלים (`alone`) לא נושאת ציטוט. אם היא נגזרת ממה שנאמר: `derived` עם `source`');
      if (!s(a.why)) bad('alone needs why', 'להחלטה שהתקבלה בלי הבעלים (`alone`) חסר `why`: למה ככה');
      return;
    }
    if (!source) bad(`${String(a.basis)} needs source`, 'חסר `source`: מזהה ההודעה של הבעלים, או מזהה ההחלטה או ההנחיה (`dir-…`) שממנה זה נגזר');
    if (a.basis === 'said') {
      if (!quote) bad('said needs quote', 'חסר `quote`: מה שהבעלים אמר, מילה במילה');
      const why = unverified(this.store, quote, source);
      if (why) bad(why, `הציטוט לא אומת: ${why}. מעתיקים מילה במילה מההודעה, או רושמים \`derived\` או \`alone\``);
      return;
    }
    const messages = idsIn(source).filter((id) => {
      if (ownWords(this.store, id) !== null) return true;
      if (!this.standsOnHim(id)) bad(`${id} is not something the owner said`, `\`${id}\` הוא לא הודעה של הבעלים, לא הנחיה ולא החלטה שלו או שנגזרת ממנו. אם אין מקור כזה: \`alone\` עם \`why\``);
      return false;
    });
    if (quote) {
      const why = messages.length ? unverified(this.store, quote, messages.join(',')) : 'a quote needs the message it is from in source';
      if (why) bad(why, `הציטוט לא אומת: ${why}. מתקנים אותו, או שולחים בלי \`quote\``);
    }
  }

  /** A directive, or a recorded decision that is the owner's or follows from one. */
  private standsOnHim(id: string): boolean {
    if (/^dir-\d+$/.test(id)) {
      try { return new RegExp(`^##\\s+${id}(?!\\d)`, 'm').test(readFileSync(join(this.companyDir, 'directives.md'), 'utf8')); } catch { return false; }
    }
    const op = this.op(id);
    return !!op && this.row(op).basis !== 'alone';
  }

  /** What the owner decided is replaced only on the owner's words, and what the owner pressed in the app only by the owner. */
  private guard(a: Args): void {
    const replaces = strings(a.replaces), restores = strings(a.restores);
    if (!replaces.length && !restores.length) return;
    const by = replacedBy(this.store.db);
    for (const id of [...replaces, ...restores.map((x) => by.get(x) ?? x)]) {
      const r = this.store.db.prepare(`SELECT id, identity, args, received_at FROM ops WHERE id = ? AND op = 'remember'`).get(id) as Op | undefined;
      if (!r) continue;
      const old = JSON.parse(r.args) as Args;
      if (old.rule || old.changed) bad(`${id} was set by the owner in the app`, `את \`${id}\` הבעלים קבע באפליקציה, ורק משם משנים אותה. אם צריך לשנות: שואלים ב-\`ask\``);
      if (old.kind !== 'decision' || old.file !== undefined) continue;
      if (this.row(r).basis === 'said' && !this.saidSince(r, old, a)) {
        bad(`${id} is the owner's decision`, `\`${id}\` היא החלטה של הבעלים. מחליפים אותה רק עם \`quote\` מילה במילה ו-\`source\` של הודעה מאוחרת יותר, שבה זה השתנה`);
      }
      if (a.kind !== 'decision' || a.file !== undefined) bad(`${id} is a decision, only a decision replaces it`, `\`${id}\` היא החלטה, ורק החלטה מחליפה אותה (\`kind: "decision"\`, בלי \`file\`): אחרת היא נעלמת לבעלים מהרשימה`);
    }
  }

  /** The quote is from after the owner's decision [r]. Its own message counts too, to word it better, but not when hq recorded it: that is already the owner's answer as given. */
  private saidSince(r: Op, old: Args, a: Args): boolean {
    const at = (id: string) => this.mailbox.get(original(id))?.created_at ?? 0;
    const stood = Math.max(0, ...idsIn(old.source).map(at)) || r.received_at;
    const since = idsIn(a.source).filter((id) => (old.auto ? at(id) > stood : at(id) >= stood));
    return !!s(a.quote) && !!since.length && !unverified(this.store, s(a.quote), since.join(','));
  }

  // ── the end of a task ─────────────────────────────────────────────────────
  /**
   * `decisions` of a status done. One that is not whole goes back to the worker once; the second time, or when the task closes with
   * `stopped` and nothing is asked, it is kept as decided alone, marked. What still cannot be kept is told to the lead.
   */
  fromStatus(task: number, identity: string, op: string, items: unknown, stopped = false): void {
    const key = `task-decisions:${task}`;
    if (!Array.isArray(items)) { this.store.setMeta(key, JSON.stringify({ ...this.state(task), given: false, problems: [] })); return; }
    const last = stopped || this.returned(task);
    const by = replacedBy(this.store.db), have = new Map(this.rows().filter((d) => d.task === task && !by.has(d.id)).map((d) => [line(d.text, MAX_TEXT), d]));
    const problems: string[] = [];
    for (const [n, x] of items.slice(0, MAX_ITEMS).entries()) {
      const i = (x && typeof x === 'object' ? x : {}) as Args;
      const text = line(i.what ?? i.text, MAX_TEXT);
      if (!text) { problems.push(`${n + 1}. \`what\` is missing`); continue; }
      const had = have.get(text);
      if (had && !(had.unverified && had.recorded_by === identity)) continue;
      const a: Args = { kind: 'decision', scope: 'company', text };
      for (const k of ['basis', 'why', 'rejected', 'quote', 'source']) if (s(i[k])) a[k] = s(i[k]);
      if (i.options != null) a.options = i.options;
      const secret = secretIn(JSON.stringify(a));
      if (secret) { problems.push(`${n + 1}. looks like it has a secret in it (${secret})`); continue; }
      try { this.checkOptions(a); this.checkBasis(a); } catch (e) {
        if (!(e instanceof ReplaceError)) throw e;
        if (had) continue;
        if (!last) { problems.push(`${n + 1}. "${line(text, 80)}": ${e.message.replace(/^decision: /, '')}`); continue; }
        a.unverified = e.message.replace(/^decision: /, '');
        a.basis = 'alone';
        delete a.quote;
        delete a.options;
      }
      // It was kept marked, and now it is whole.
      if (had) a.replaces = [had.id];
      const project = this.projectOf(task) ?? getIdentity(this.store, identity)?.project;
      Object.assign(a, { task }, project ? { scope: 'project', project, in_project: project } : {});
      this.write(`${op}-decision-${n + 1}`, identity, a);
      have.set(text, this.row(this.op(`${op}-decision-${n + 1}`)!));
    }
    if (items.length > MAX_ITEMS) problems.push(`only the first ${MAX_ITEMS} were read: keep the ones the owner might want to change`);
    this.store.setMeta(key, JSON.stringify({ ...this.state(task), given: true, problems }));
    if (last && problems.length) {
      const project = this.projectOf(task);
      this.mailbox.tell({ msg_id: `task-${task}-decisions-lost`, from: 'hq', to: (project && projectLead(this.store, project)) || this.managerId, kind: 'system', priority: 'next', ref: op,
        body: `\`${identity}\` sent status done for t${task} with items in \`decisions\` that could not be stored, so ${this.mailbox.names.owner.name} does not see them:\n${problems.map((p) => `  ${p}`).join('\n')}\nFind out what they were, and record with \`remember\` what ${this.mailbox.names.owner.name} might want to change.` });
    }
  }

  private state(task: number): { given?: boolean; problems?: string[]; asked?: string } {
    const raw = this.store.getMeta(`task-decisions:${task}`);
    return raw ? JSON.parse(raw) as { given?: boolean; problems?: string[]; asked?: string } : {};
  }

  /** The worker already got the question (it is sent only when nothing else kept the task open first). */
  private returned(task: number): boolean {
    const asked = this.state(task).asked;
    return !!asked && wasTold(this.store, this.mailbox, asked, 'unproven');
  }

  /** What is missing about decisions before a task closes (task-proof.ts), once per task: a session that cannot answer still closes. */
  missing(task: number, op: string): string | null {
    const st = this.state(task);
    if (this.returned(task)) return null;
    const problems = st.problems ?? [];
    if (!problems.length && (st.given || this.rows().some((d) => d.task === task && !d.auto))) return null;
    this.store.setMeta(`task-decisions:${task}`, JSON.stringify({ ...st, asked: op }));
    if (problems.length) return `These items in \`decisions\` were not stored:\n${problems.map((p) => `  ${p}`).join('\n')}`;
    return 'Which decisions did you make that the owner might want to change? Where there was more than one reasonable way and a real doubt between them: something asked for that was given up, something the owner will see or feel, a choice that is hard to go back from. '
      + 'Give them in `decisions`, each `{"what", "basis", "why", "rejected", "options", "quote", "source"}`: `options` are the other reasonable ways, as short buttons, and `basis` is `said` (with `quote` word for word and `source`), `derived` (with `source`) or `alone` (with `why`). '
      + '**None is a good answer: `"decisions": []`.** If your `status` has no such field, use `remember` with `kind: "decision"`, or just send done again. You are asked once.';
  }

  // ── what the owner answered ───────────────────────────────────────────────
  /** An answered question. The option pressed is kept as pressed (`chose`), not as a quote: its words are the worker's. */
  recordAsk(ask: AskDTO | undefined): void {
    if (!ask || ask.state !== 'answered' || ask.from_identity === 'hq') return;
    const row = this.store.db.prepare('SELECT answered_by, answered_at FROM asks WHERE id = ?').get(ask.id) as { answered_by: string | null; answered_at: number | null };
    const answer = s(ask.answer), pressed = ask.options.some((o) => o.trim() === answer);
    if (!answer || (!pressed && (NO_WORDS.has(answer) || /^[^.,;:!\n]*[?؟]$/.test(answer)))) return;
    const m = this.store.db.prepare(`SELECT id FROM messages WHERE ref = ? AND kind = 'answer' ORDER BY rowid DESC LIMIT 1`).get(ask.id) as { id: string } | undefined;
    const asked = line(ask.headline ?? ask.question, 200), id = `${m?.id ?? `${ask.id}-answer`}-decision`;
    const at = row.answered_at ?? this.store.now();
    const before: string[] = [];
    for (let n = 1; ; n++) {
      const old = `${ask.id}-answer${n === 1 ? '' : `-${n}`}-decision`;
      if (old === id || !this.op(old)) break;
      before.push(chainOf(replacedBy(this.store.db), old).at(-1) ?? old);
    }
    const base = { auto: 'ask', asked, ...this.where(ask.from_identity, at), ...(before.length ? { replaces: [before.at(-1)] } : {}),
      ...this.others(ask.options, answer) };
    if (row.answered_by === 'owner') {
      this.write(id, OWNER, { ...base, basis: 'said', text: `${asked}: ${line(answer, 600)}`, source: m?.id ?? ask.id, ...(pressed ? { chose: answer } : { quote: answer }) }, at);
      return;
    }
    const [, what, why] = /^([\s\S]*?)(?:[,.;]?\s+כי\s+([\s\S]+))?$/.exec(answer.replace(/^\s*החלטתי במקומך\s*[:,\-–]?\s*/, ''))!;
    this.write(id, this.managerId, { ...base, basis: 'alone', text: `${asked}: ${line(what, 600)}`, ...(why ? { why: line(why, 600) } : {}) }, at);
  }

  private others(options: string[], not: string): Args {
    const rest = options.map((o) => o.trim()).filter((o) => o && o !== not);
    return rest.length ? { options: rest } : {};
  }

  /** A GO request the owner approved or turned down: on the card, in words, or in the conversation. One that was withdrawn is not a decision. */
  recordGo(id: number): void {
    const item = this.store.db.prepare(`SELECT title, headline, body, ref, from_identity, tasks, state, resolved_at FROM inbox WHERE id = ? AND kind = 'go'`).get(id) as
      { title: string; headline: string | null; body: string; ref: string | null; from_identity: string | null; tasks: string | null; state: string; resolved_at: number | null } | undefined;
    if (!item?.from_identity || item.state === 'open' || item.ref?.startsWith('acc-')) return;
    if (this.op(`inbox-${id}-decision`)) return;
    const m = ['done', 'declined', 'reply'].map((k) => ({ k, id: `inbox-${id}-${k}` })).find((x) => ownWords(this.store, x.id) !== null);
    const words = m ? ownWords(this.store, m.id)!.trim() : '';
    const chat = m ? null : this.approvedInChat(id);
    if (!m && !chat) return;
    const yes = !m || m.k === 'done' || (m.k === 'reply' && goVerdict(words) !== 'no');
    const asked = line(item.headline ?? item.title, 200), quote = m ? words : chat!.quote;
    const at = item.resolved_at ?? this.store.now(), where = this.where(item.from_identity, at);
    const tasks = item.tasks ? JSON.parse(item.tasks) as number[] : [];
    this.write(`inbox-${id}-decision`, OWNER, { ...where, ...(tasks.length ? { task: tasks[0], tasks } : {}), auto: 'go', asked, basis: 'said', text: `${asked}: ${yes ? 'אושר' : 'לא אושר'}`,
      chose: yes ? 'אושר' : 'לא אושר', ...(quote && !NO_WORDS.has(quote) ? { quote } : {}), source: m?.id ?? chat!.message }, at);
  }

  /** What hq wrote when it checked the owner's yes in the conversation (mailbox.ts closeGo). Never read from the card: its text is the worker's. */
  private approvedInChat(id: number): { message: string; quote: string } | null {
    const ev = this.store.db.prepare(`SELECT data FROM events WHERE type = 'inbox.completed' AND json_extract(data, '$.id') = ? ORDER BY seq DESC LIMIT 1`).get(id) as { data: string } | undefined;
    const d = (ev ? JSON.parse(ev.data) : {}) as { how?: string; message?: string | null; quote?: string | null };
    return d.how === 'chat' && d.message && d.quote && ownWords(this.store, d.message) !== null ? { message: d.message, quote: d.quote } : null;
  }

  /** At every start: what was answered before there was a log, or while a crash kept it out. What is there already is left as it is. */
  backfill(): number {
    const before = this.written;
    this.store.db.transaction(() => {
      for (const r of this.store.db.prepare(`SELECT id FROM asks WHERE state = 'answered' AND from_identity != 'hq' ORDER BY answered_at`).all() as { id: string }[]) this.recordAsk(this.mailbox.getAsk(r.id));
      for (const r of this.store.db.prepare(`SELECT id FROM inbox WHERE kind = 'go' AND state != 'open' ORDER BY created_at`).all() as { id: number }[]) this.recordGo(r.id);
    })();
    return this.written - before;
  }

  // ── what the owner does in the app ────────────────────────────────────────
  /** The owner decides otherwise. The earlier record stays as it was, replaced; whoever is responsible hears it, and the worker while its task is open. */
  change(id: string, text: string, key?: string): DecisionPage {
    const words = text.trim(), op = `change-${key ?? randomUUID()}`;
    if (this.op(op)) return this.get(op);
    if (!words || words.length > MAX_TEXT) throw new DecisionError(400, `text must be 1 to ${MAX_TEXT} characters`);
    const secret = secretIn(words);
    if (secret) throw new DecisionError(400, `text looks like a secret (${secret})`);
    const old = this.inForce(id), was = line(old.text, 600);
    const lead = (old.project && projectLead(this.store, old.project)) || this.managerId;
    // A button's words are the worker's: kept as pressed, as on a question.
    const pressed = old.options.includes(words);
    this.store.db.transaction(() => {
      this.write(op, OWNER, { kind: 'decision', scope: old.project ? 'project' : 'company', ...(old.project ? { project: old.project, in_project: old.project } : {}),
        ...(old.task ? { task: old.task, tasks: old.tasks } : {}), basis: 'said', changed: true, text: pressed && old.asked ? `${old.asked}: ${words}` : words, ...(pressed ? { chose: words } : { quote: words }), ...(pressed ? this.others(old.options, words) : {}), ...(old.asked ? { asked: old.asked } : {}), instead_of: was, source: `${op}-message`, replaces: [id] });
      this.mailbox.tell({ msg_id: `${op}-message`, from: OWNER, to: lead, kind: 'answer', ref: op, priority: 'next',
        body: `שינוי החלטה${old.task ? ` במשימה t${old.task}` : ''} (${id}): "${was}"\nמה שנבנה לפיה צריך להתעדכן. ההחלטה החדשה כבר רשומה.${CHANGE_MARK}${words}` });
      for (const w of this.workers(old).filter((x) => x !== lead)) {
        this.mailbox.tell({ msg_id: `${op}-${w}`, from: 'hq', to: w, kind: 'system', priority: 'now', ref: op,
          body: `${this.mailbox.names.owner.name} changed a decision of your task. It was: "${was}". Now${pressed ? ` the owner chose: "${words}"` : `, in the owner's words: «${words}»`}. \`${lead}\` got it too. Stop what goes by the old decision and go by the new one; what is not clear, ask \`${lead}\`.` });
      }
    })();
    return this.get(op);
  }

  /** "Ask me next time" on a decision, and its undo. New workers get it in their instructions (askFirst). */
  askNext(id: string, on: boolean): DecisionPage {
    const page = this.get(id), had = this.rules().find((r) => [id, ...page.history.map((h) => h.id)].includes(r.about));
    if (on === !!had) return page;
    const project = page.decision.project ? { scope: 'project', project: page.decision.project } : { scope: 'company' };
    const op = `ask-first-${randomUUID()}`, what = line(page.decision.text, 300);
    if (had) this.write(op, OWNER, { kind: 'directive', rule: 'off', ...project, about: had.about, text: `No longer needs a question first: ${had.text}`, replaces: [had.id] });
    else {
      if (page.decision.basis === 'said') throw new DecisionError(409, 'the owner made this decision');
      this.write(op, OWNER, { kind: 'directive', rule: 'ask-first', ...project, about: id, what, text: `Ask the owner before deciding something like: ${what}` });
    }
    const lead = (page.decision.project && projectLead(this.store, page.decision.project)) || this.managerId;
    for (const w of new Set([lead, ...this.workers(page.decision)])) {
      this.mailbox.tell({ msg_id: `${op}-${w}`, from: 'hq', to: w, kind: 'system', priority: 'next', ref: op,
        body: had ? `${this.mailbox.names.owner.name} took back "ask me next time" on: "${had.text}". Deciding it goes by the usual rules again.`
          : `${this.mailbox.names.owner.name} pressed "ask me next time" on this decision: "${what}". From now on ask with \`ask\` before deciding something like it. New workers get this in their instructions. The decision itself holds.` });
    }
    return this.get(id);
  }

  private rules(): { id: string; about: string; text: string; project: string | null }[] {
    const by = replacedBy(this.store.db);
    return (this.store.db.prepare(`SELECT id, args FROM ops INDEXED BY ops_rules WHERE op = 'remember' AND json_extract(args, '$.rule') IS NOT NULL ORDER BY received_at DESC, rowid DESC`).all() as Pick<Op, 'id' | 'args'>[])
      .map((r) => ({ id: r.id, a: JSON.parse(r.args) as Args })).filter((r) => r.a.rule === 'ask-first' && !by.has(r.id))
      .map((r) => ({ id: r.id, about: s(r.a.about), text: s(r.a.what), project: s(r.a.project) || null }));
  }

  /** For a shift's instructions (system-prompt.ts): the newest rules of the company, and of its project. */
  askFirst(project: string | null): AskFirstRules {
    const rules = this.rules();
    const of = (p: string | null) => rules.filter((r) => r.project === p).slice(0, MAX_RULES).map((r) => r.text);
    return { company: of(null), project: project ? of(project) : [] };
  }

  // ── reading ───────────────────────────────────────────────────────────────
  list(f: DecisionFilter = {}): { decisions: DecisionDTO[]; more: boolean; counts: Record<DecisionBasis, number>; projects: string[] } {
    const by = replacedBy(this.store.db), all = this.rows();
    const now = all.filter((d) => !by.has(d.id));
    const here = now.filter((d) => (!f.project || d.project === f.project) && (f.task == null || d.task === f.task || d.tasks.includes(f.task)));
    const counts = Object.fromEntries(BASES.map((b) => [b, here.filter((d) => d.basis === b).length])) as Record<DecisionBasis, number>;
    const found = here.filter((d) => !f.basis || d.basis === f.basis);
    const from = f.before ? found.findIndex((d) => d.id === f.before) + 1 : 0;
    if (f.before && !from) throw new DecisionError(404, `no decision ${f.before} in this list`);
    const limit = Math.min(200, Math.max(1, f.limit ?? 50));
    const asked = this.askedAbout(by);
    return { decisions: found.slice(from, from + limit).map((d) => this.dto(d, by, asked)), more: found.length > from + limit, counts,
      projects: [...new Set(now.map((d) => d.project).filter((p): p is string => !!p))].sort() };
  }

  /** One decision, with what it replaced and what replaced it since, oldest first. */
  get(id: string): DecisionPage {
    const op = this.op(id);
    if (!op) throw new DecisionError(404, `no decision ${id}`);
    const by = replacedBy(this.store.db), rows = new Map(this.rows().map((d) => [d.id, d])), asked = this.askedAbout(by);
    const family = new Set([id, ...chainOf(by, id)]);
    for (const x of family) for (const old of rows.get(x)?.replaces ?? []) if (by.get(old) === x) family.add(old);
    const history = [...rows.values()].filter((d) => d.id !== id && family.has(d.id)).reverse();
    return { decision: this.dto(this.row(op), by, asked), history: history.map((d) => this.dto(d, by, asked)) };
  }

  private inForce(id: string): Row {
    const op = this.op(id);
    if (!op) throw new DecisionError(404, `no decision ${id}`);
    const now = chainOf(replacedBy(this.store.db), id).at(-1);
    if (now) throw new DecisionError(409, `the decision was already changed, ${now} is in force`);
    return this.row(op);
  }

  private askedAbout(by: ReadonlyMap<string, string>): Set<string> {
    return new Set(this.rules().flatMap((r) => [r.about, ...chainOf(by, r.about)]));
  }

  private dto(d: Row, by: ReadonlyMap<string, string>, asked: ReadonlySet<string>): DecisionDTO {
    const title = d.task == null ? undefined : (this.store.db.prepare('SELECT title FROM tasks WHERE id = ?').get(d.task) as { title: string } | undefined)?.title;
    return { ...d, by_name: d.by === OWNER ? this.mailbox.names.owner.name : getIdentity(this.store, d.by)?.name ?? d.by, task_title: title ?? null, replaced_by: by.get(d.id) ?? null, ask_next: asked.has(d.id) };
  }

  /** Newest first. */
  private rows(): Row[] {
    return (this.store.db.prepare(`SELECT id, identity, args, received_at FROM ops INDEXED BY ops_decisions WHERE op = 'remember' AND json_extract(args, '$.kind') = 'decision' ORDER BY received_at DESC, rowid DESC`).all() as Op[])
      .filter((o) => !o.args.includes('"file":') || (JSON.parse(o.args) as Args).file === undefined).map((o) => this.row(o));
  }

  private op(id: string): Op | undefined {
    return this.store.db.prepare(`SELECT id, identity, args, received_at FROM ops WHERE id = ? AND op = 'remember' AND json_extract(args, '$.kind') = 'decision' AND json_extract(args, '$.file') IS NULL`).get(id) as Op | undefined;
  }

  private row(o: Op): Row {
    const known = this.seen.get(o.id);
    if (known) return known;
    const a = JSON.parse(o.args) as Args, quote = s(a.quote), source = s(a.source);
    let basis = BASES.find((b) => b === a.basis), doubt = s(a.unverified) || null;
    if (!basis) {
      // From before `basis`, or a session that does not know it: only words found in the owner's message make it the owner's.
      const why = !quote ? null : source ? unverified(this.store, quote, source) : 'the quote has no source';
      basis = quote && !why ? 'said' : 'alone';
      doubt = basis === 'said' ? null : why ?? 'the record does not say where it comes from';
    }
    const own = !!a.auto || a.changed === true, press = own || !quote || basis === 'alone' ? null : this.onlyPressed(quote, source);
    const pressed = own ? s(a.chose) || null : basis === 'said' ? press : null;
    const d: Row = { id: o.id, text: s(a.text), basis, by: basis === 'said' ? OWNER : o.identity, recorded_by: o.identity, at: o.received_at,
      project: s(a.in_project) || s(a.project) || null, task: typeof a.task === 'number' ? a.task : null, tasks: Array.isArray(a.tasks) ? a.tasks as number[] : [],
      quote: basis !== 'alone' && quote && !press ? quote : null, chose: pressed, options: strings(a.options), asked: s(a.asked) || null, source: source || null,
      why: s(a.why) || null, rejected: s(a.rejected) || null, unverified: doubt, auto: a.auto === 'ask' || a.auto === 'go' ? a.auto : null,
      changed: a.changed === true, replaces: strings(a.replaces) };
    this.seen.set(o.id, d);
    return d;
  }

  /** The option the owner pressed, when [quote] is found only there and not in what the owner wrote. */
  private onlyPressed(quote: string, source: string): string | null {
    const from = idsIn(source).filter((id) => ownWords(this.store, id) !== null).map((id) => ({ id, option: this.pressed(id) }));
    const wrote = from.filter((x) => x.option === null).map((x) => x.id);
    if (wrote.length && !unverified(this.store, quote, wrote.join(','))) return null;
    return from.find((x) => x.option !== null && !unverified(this.store, quote, x.id))?.option ?? from.find((x) => x.option !== null)?.option ?? null;
  }

  /** The option the owner pressed, when the message is that answer: the owner chose it and did not write it. */
  private pressed(message: string): string | null {
    const source = original(message);
    const change = /^(change-.+)-message$/.exec(source)?.[1], op = change ? this.op(change) : undefined;
    if (op) return this.row(op).chose;
    const id = /^(.+)-answer(?:-\d+)?$/.exec(source)?.[1], ask = id ? this.mailbox.getAsk(id) : undefined, answer = s(ownWords(this.store, source));
    return answer && ask?.options.some((o) => o.trim() === answer) ? answer : null;
  }

  private workers(d: Pick<Row, 'task' | 'tasks'>): string[] {
    const ids = [...new Set([...(d.task == null ? [] : [d.task]), ...d.tasks])];
    return ids.flatMap((id) => {
      const t = this.store.db.prepare(`SELECT identity FROM tasks WHERE id = ? AND state IN ('running','resting')`).get(id) as { identity: string | null } | undefined;
      return t?.identity ? [t.identity] : [];
    });
  }

  private projectOf(task: number): string | null {
    return (this.store.db.prepare('SELECT project FROM tasks WHERE id = ?').get(task) as { project: string | null } | undefined)?.project ?? null;
  }

  private taskAt(identity: string, at: number): TaskAt | undefined {
    return this.store.db.prepare(`SELECT id, project FROM tasks WHERE identity = ? AND started_at <= ? AND (state != 'done' OR updated_at >= ?) ORDER BY started_at DESC LIMIT 1`).get(identity, at, at) as TaskAt | undefined;
  }

  private where(identity: string, at: number): Args {
    const t = this.taskAt(identity, at), project = t?.project ?? getIdentity(this.store, identity)?.project;
    return { kind: 'decision', scope: project ? 'project' : 'company', ...(project ? { project, in_project: project } : {}), ...(t ? { task: t.id } : {}) };
  }

  private write(id: string, identity: string, args: Args, at = this.store.now()): void {
    if (args.auto && secretIn(JSON.stringify(args))) return;
    const r = this.store.db.prepare(`INSERT OR IGNORE INTO ops (id, identity, shift, session_id, op, args, ts, received_at, ack) VALUES (?, ?, NULL, NULL, 'remember', ?, ?, ?, ?)`)
      .run(id, identity, JSON.stringify(args), new Date(at).toISOString(), at, JSON.stringify({ ok: true, id, result: { stored: true } }));
    this.written += r.changes;
    if (r.changes) this.store.emit('decision.changed', identity, { id, task: args.task ?? null, project: args.in_project ?? null });
  }
}
