// What a task knows about what is around it: the project's purpose, why the task exists, decisions about the same thing, and
// the tasks beside it. hq composes up to a page of it for each run, at the end of the task's message and never in system.md:
// it changes from task to task, and the prompt before it stays the same for every worker of the project (prompt cache).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OWNER, type RecallResponse } from '@company/shared';
import { unquoted } from './mailbox.ts';
import type { Store } from './store.ts';
import type { TaskRow } from './scheduler.ts';

/** The whole page, in characters. What does not fit is left out from the end: closed tasks go first. */
export const TASK_CONTEXT_MAX = 4000;
const MAX_DECISIONS = 4, MAX_OPEN = 6, MAX_CLOSED = 4;
const CLOSED_WITHIN_MS = 3 * 86_400_000;

const KINDS = ['quote', 'goal', 'rule'] as const;
/** press: he pressed start on it in the app. hq writes it itself; an opener cannot give it. */
type SourceKind = (typeof KINDS)[number] | 'press';
/** Why a task was opened, as its opener gave it (open_team `source_kind`, `source`, `source_ref`, `goal`). */
export interface TaskSource { kind: SourceKind | null; text: string | null; ref: string | null; goal: string | null;
  /** Why a quote could not be matched to the owner's messages; null = it is there word for word, or there is nothing to match. */
  unverified: string | null }

/** What comes before the owner's own words in the message about a decision the owner changed (decisions.ts change). */
export const CHANGE_MARK = '\nבמקום זה: ';

const metaKey = (id: number): string => `task-source:${id}`;
const line = (v: unknown, max: number): string => {
  const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const plain = (text: string): string => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/**
 * What the owner wrote in a message sent in his name, without what hq wrote around it: the title of the card he answered, or the note
 * that it was passed on. The wording is mailbox.ts's (answer, reply, complete, forwardToResponsible); a wrapper that is not found leaves nothing.
 */
export function ownWords(store: Store, id: string): string | null {
  const m = store.db.prepare('SELECT body, kind, ref FROM messages WHERE id = ? AND from_identity = ?').get(id, OWNER) as { body: string; kind: string; ref: string | null } | undefined;
  if (!m) return null;
  if (id.endsWith('-fwd')) return ownWords(store, id.slice(0, -4)) ?? '';
  // A closed worker's card goes to its lead with what the card asked under the owner's words (mailbox.ts closedContext).
  const after = (mark: string): string => { const at = m.body.indexOf(mark); return at < 0 ? '' : m.body.slice(at + mark.length).split('\n\nהמשימה: ')[0]!; };
  if (/^change-.+-message$/.test(id)) return after(CHANGE_MARK);
  const card = /^inbox-(\d+)-(reply|note|done|declined|failed|irrelevant)(?:-|$)/.exec(id);
  if (card) {
    const item = store.db.prepare('SELECT title, body, headline FROM inbox WHERE id = ?').get(Number(card[1])) as { title: string; body: string; headline: string | null } | undefined;
    const name = item?.headline ?? item?.title;
    if (!item) return '';
    if (card[2] === 'reply') return after(`"${name}": `);
    if (card[2] === 'note') return after(`"${name}" (עדיין פתוחה, לא אושרה ולא נדחתה): `);
    if (card[2] === 'done') return after(`: ${item.title}\n`);
    // A question closed without an answer names the question itself.
    if (card[2] === 'declined') return after(`: ${item.title}\n`) || after(`: ${item.headline ?? item.body}\n`);
    return '';
  }
  return m.kind === 'answer' ? after(`תשובה לשאלה ${m.ref}: `) : unquoted(m.body).split('\n').filter((l) => !/^\s*>/.test(l)).join('\n').trim();
}

/** The owner's words are looked up in the messages they are said to be from. Parts joined with "...", or quoted one after the other («a» · «b»), are looked up one by one. */
export function unverified(store: Store, quote: string, ref: string): string | null {
  const ids = ref.split(/[\s,]+/).filter(Boolean);
  const bodies = ids.map((id) => ownWords(store, id));
  const gone = ids.filter((_, i) => bodies[i] === null);
  if (gone.length) return `there is no message of the owner with the id ${gone.join(', ')}`;
  const said = bodies.map((b) => plain(b!));
  const parts = quote.split(/\.{3}|…|»[\s·,;]*«/).map(plain).filter((p) => p.trim());
  return parts.length && parts.every((p) => said.some((b) => b.includes(p))) ? null : `the quote is not word for word in ${ids.join(', ')}`;
}

const whole = (s: TaskSource): boolean => !!s.text && !!s.kind && (s.kind !== 'quote' || !!s.ref) && !s.unverified;

/** Keeps the source of a task; a ticket opened again fills in what was missing and changes nothing else. Returns what is missing in it, for whoever opened the task; null = nothing. */
export function recordSource(store: Store, id: number, a: Record<string, unknown>): string | null {
  const ref = line(a.source_ref, 200) || null;
  const kind = KINDS.find((k) => k === a.source_kind) ?? null;
  const given: TaskSource = {
    kind, ref, text: line(a.source, 600).replace(/^«([^«»]*)»$/, '$1') || null, goal: line(a.goal, 300) || null,
    unverified: kind === 'quote' && ref && typeof a.source === 'string' ? unverified(store, a.source, ref) : null,
  };
  const had = sourceOf(store, id);
  const s: TaskSource = had ? { ...(whole(had) || !given.text ? had : given), goal: had.goal ?? given.goal } : given;
  if (s.text || s.goal) store.setMeta(metaKey(id), JSON.stringify(s));
  // A proposal waits for the owner anyway: having no source is what it is.
  if (a.proposal === true && !s.text) return null;
  const missing = [
    !s.kind || !s.text ? '`source_kind` and `source` (a quote of the owner, a goal the owner approved, or a standing rule)' : '',
    s.kind === 'quote' && !s.ref ? '`source_ref` (the id of the owner\'s message)' : '',
    !s.goal ? '`goal` (what the task is for)' : '',
  ].filter(Boolean);
  const out = [
    missing.length ? `The task was opened without ${missing.join(', ')}. The worker does not see why it exists.` : '',
    s.unverified ? `The quote was not verified: ${s.unverified}. The worker sees it marked that way.` : '',
  ].filter(Boolean);
  if (!out.length) return null;
  return `${out.join(' ')} Send the worker what is missing with \`tell\`.${s.text ? '' : ' A task with no source at all is a proposal: close it and open it again with `proposal: true`.'}`;
}

/** The owner's own press on a GitHub ticket is why its task exists. */
export function recordPress(store: Store, id: number, ticket: string): void {
  const s: TaskSource = { kind: 'press', text: `The owner chose GitHub ticket ${ticket} in the app and pressed start, ${day(store.now())}`, ref: null, goal: null, unverified: null };
  store.setMeta(metaKey(id), JSON.stringify(s));
}

export function sourceOf(store: Pick<Store, 'getMeta'>, id: number): TaskSource | null {
  const raw = store.getMeta(metaKey(id));
  return raw ? JSON.parse(raw) as TaskSource : null;
}

/** The first paragraph under the charter's "What the project is". */
function projectPurpose(companyDir: string, project: string): string {
  let text: string;
  try { text = readFileSync(join(companyDir, 'projects', `${project}.md`), 'utf8'); } catch { return ''; }
  return line(/^##\s+(?:What the project is|מה הפרויקט)[^\n]*\n+([\s\S]*?)(?:\n\s*\n|\n#|$(?![\s\S]))/m.exec(text)?.[1], 400);
}

/** Words that say nothing about the subject. */
const COMMON = new Set('the and for with from that this not are was when into its their של את עם על לא או גם כל זה זו אם כי בלי לפי אחרי לפני כש רק יש אין הוא היא'.split(' '));
const wordsOf = (text: string): string[] => [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !COMMON.has(w)))];
const shared = (words: string[], text: string): number => { const l = text.toLowerCase(); return words.filter((w) => l.includes(w)).length; };

export interface TaskContextDeps {
  store: Pick<Store, 'db' | 'now' | 'getMeta'>;
  companyDir: string;
  /** The company's own memory search (ingest recall): what it ranks, and what it leaves out, holds here too. */
  recall: (query: string) => RecallResponse | Promise<RecallResponse>;
}

async function decisions(d: TaskContextDeps, t: TaskRow, words: string[]): Promise<string[]> {
  if (!words.length) return [];
  const { items } = await d.recall(words.join(' '));
  const op = d.store.db.prepare(`SELECT args, received_at FROM ops WHERE id = ? AND op = 'remember'`);
  const out: { n: number; text: string }[] = [];
  for (const i of items) {
    const row = op.get(i.ref) as { args: string; received_at: number } | undefined;
    if (!row) continue;
    const a = JSON.parse(row.args) as Record<string, unknown>;
    if (a.kind !== 'decision' || (a.project ? a.project !== t.project : a.scope !== 'company')) continue;
    // One word in common ("project", "app") says nothing about being related.
    const n = shared(words, `${a.text} ${a.quote ?? ''}`);
    if (n < Math.min(2, words.length)) continue;
    const quote = line(a.quote, 140).replace(/[«»]/g, '');
    out.push({ n, text: `- ${day(row.received_at)} · ${line(a.text, 260)}${quote ? ` The owner: «${quote}»` : ''} (\`${i.ref}\`)` });
  }
  return out.sort((x, y) => y.n - x.n).slice(0, MAX_DECISIONS).map((x) => x.text);
}

function neighbours(d: TaskContextDeps, t: TaskRow, words: string[]): { open: string[]; closed: string[] } {
  const rows = d.store.db.prepare(`SELECT id, title, state, identity, summary, updated_at FROM tasks WHERE project IS ? AND id != ?
    AND labels NOT LIKE '%"cancelled"%' AND (state NOT IN ('done','closed') OR updated_at >= ?) ORDER BY updated_at DESC, id DESC`)
    .all(t.project, t.id, d.store.now() - CLOSED_WITHIN_MS) as Pick<TaskRow, 'id' | 'title' | 'state' | 'identity' | 'summary' | 'updated_at'>[];
  const done = (s: string) => s === 'done' || s === 'closed';
  const near = (r: (typeof rows)[number]) => shared(words, `${r.title} ${r.summary ?? ''}`);
  const pick = (list: typeof rows, max: number) => list.map((r) => ({ r, n: near(r) }))
    .sort((x, y) => y.n - x.n || Number(y.r.state === 'running') - Number(x.r.state === 'running')).slice(0, max).map((x) => x.r);
  return {
    open: pick(rows.filter((r) => !done(r.state)), MAX_OPEN).map((r) =>
      `- t${r.id} · ${r.state === 'proposal' ? 'proposal, not approved' : r.state}${r.identity ? ` · \`${r.identity}\`` : ''} · ${line(r.title, 120)}`),
    closed: pick(rows.filter((r) => done(r.state)), MAX_CLOSED).map((r) =>
      `- t${r.id} · ${day(r.updated_at)} · ${line(r.title, 120)}${r.summary ? `: ${line(r.summary, 160)}` : ''}`),
  };
}

function why(s: TaskSource | null): string[] {
  if (!s) return [];
  const ref = s.ref ? ` (${s.ref})` : '';
  const from = !s.text ? '' : s.kind === 'quote' ? `- The owner${s.unverified || !s.ref ? ', as whoever opened the task quoted (not verified)' : ''}: «${s.text.replace(/[«»]/g, '"')}»${ref}`
    : `- ${s.kind === 'goal' ? 'A goal the owner approved' : s.kind === 'rule' ? 'A standing rule' : 'Where it comes from'}: ${s.text}${ref}`;
  return [s.goal ? `- Goal: ${s.goal}` : '', from].filter(Boolean);
}

/** The page, or null when there is nothing to say. A part with no data is left out. */
export async function taskContext(d: TaskContextDeps, t: TaskRow): Promise<string | null> {
  const words = wordsOf(t.title);
  const near = neighbours(d, t, words);
  const purpose = t.project ? projectPurpose(d.companyDir, t.project) : '';
  const parts: [string, string[]][] = [
    ['The project', purpose ? [purpose] : []],
    ['Why this task exists', why(sourceOf(d.store, t.id))],
    ['Decisions that may be related', await decisions(d, t, words)],
    ['Open tasks beside it', near.open],
    ['Closed lately', near.closed],
  ];
  if (!parts.some(([, lines]) => lines.length)) return null;
  let page = [
    '# Around this task (background)',
    '',
    'hq put this together when this run started. **The task above decides; this is only background.** If they contradict, ask whoever sent the task before you act on either. '
    + 'If something here shows that the task is already done, or that another open task does the same, tell them before you build.',
  ].join('\n');
  for (const [title, lines] of parts) {
    let head = `\n\n**${title}**`;
    for (const l of lines) {
      if (page.length + head.length + l.length + 1 > TASK_CONTEXT_MAX) return page;
      page += `${head}\n${l}`;
      head = '';
    }
  }
  return page;
}
