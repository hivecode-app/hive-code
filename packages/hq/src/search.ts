import { sourceTask, TaskCatalog, type TaskStage } from './task-product.ts';
import type { Hq } from './hq.ts';
import type { TaskRow } from './scheduler.ts';
import { projectLead } from './org.ts';
import { OWNER, type DerivedStatus } from '@company/shared';
import type Database from 'better-sqlite3';
import { AskWorker } from './ask-worker.ts';
import type { Store } from './store.ts';

export interface SearchHit {
  kind: 'person' | 'project' | 'task' | 'message';
  id: string; title: string; subtitle: string; identity?: string; project?: string; reports_to?: string | null; task?: number | null; body?: string; state?: string;
  /** The project as he calls it (org.yaml `projects[].name`), never the raw id when a name exists. */
  project_name?: string;
  /** task: the stage from known facts (null = not known yet), how it ended, and whether it waits on him. */
  stage?: TaskStage | null; outcome?: 'completed' | 'cancelled' | null; waiting?: boolean;
  /** person: the role alone, the lead's name, the derived status and the task in hand now. */
  role?: string; lead_name?: string | null; leads?: boolean; status?: DerivedStatus | null; now_task?: { id: number; title: string; stage: TaskStage | null } | null;
  /** project: its lead and how many tasks are open. */
  open_tasks?: number;
  /** message: the task it belongs to. */
  task_title?: string | null;
}

/** Active before old: who waits on him and who works first, finished workers last. */
const STATUS_RANK: Record<string, number> = { waiting_for_you: 0, working: 1, blocked: 2, stuck: 3, restarting: 4, free: 5, resting: 6, done: 7 };
const CLOSED = new Set(['done', 'closed']);

const PER_KIND = 20;

const normalized = (raw: string): string => raw.trim().slice(0, 160).toLocaleLowerCase();

/** What the text of the tasks and of his messages matched: ids only, in the order shown. */
export interface Found { tasks: number[]; messages: string[] }

/** The part of a search that reads every task's body and his messages (1.6GB of hq.db once: 52 seconds from a cold disk,
 *  0.4 with everything in memory). It runs on the search's own thread (search-worker.ts), never on hq's loop. `q` is normalized. */
export function scan(db: Database.Database, q: string): Found {
  if (!q) return { tasks: [], messages: [] };
  // instr binds literal text, so %, _ and quotes have no special meaning. Open tasks before finished ones.
  const tasks = db.prepare(`SELECT id FROM tasks
    WHERE instr(lower(title || ' ' || body || ' ' || COALESCE(pr, '')), ?) > 0
      OR EXISTS (SELECT 1 FROM meta m, json_each(m.value) link WHERE m.key = 'task-pr-links:' || tasks.id AND instr(lower(link.value), ?) > 0)
    ORDER BY CASE WHEN state IN ('done','closed') THEN 1 ELSE 0 END, updated_at DESC, id DESC LIMIT ${PER_KIND}`).pluck().all(q, q) as number[];
  // Newest first, from the indexes alone (created_at > 0: messages_pair, messages_to_from), and the text of each only until enough
  // were found: a word he uses is answered from the last days' messages, not from all of them.
  const newest = db.prepare(`SELECT rid FROM (
      SELECT rowid rid, created_at at FROM messages WHERE from_identity = ? AND created_at > 0
      UNION SELECT rowid, created_at FROM messages WHERE to_identity = ? AND created_at > 0)
    ORDER BY at DESC, rid DESC`).pluck().all(OWNER, OWNER) as number[];
  const match = db.prepare(`SELECT id FROM messages WHERE rowid = ? AND kind != 'system'
    AND (instr(lower(body), ?) > 0 OR EXISTS (SELECT 1 FROM json_each(COALESCE(attachments, '[]')) f WHERE instr(lower(json_extract(f.value, '$.name')), ?) > 0))`).pluck();
  const messages: string[] = [];
  for (const rid of newest) {
    const id = match.get(rid, q, q) as string | undefined;
    if (id && messages.push(id) === PER_KIND) break;
  }
  return { tasks, messages };
}

/** No answer for this long is a stuck thread. A search from a cold, loaded disk may take most of a minute. */
const SILENT_MS = 90_000;
const ASK_MS = 120_000;

/** `scan` on its own thread. */
export class Searcher extends AskWorker<string> {
  constructor(store: Store) {
    super({ name: 'search', url: new URL('./search-worker.ts', import.meta.url), silentMs: SILENT_MS, askMs: ASK_MS, here: scan }, store);
  }

  private turn: Promise<unknown> = Promise.resolve();

  /** One at a time, so a search whose asker left (the app gives up after 15 seconds) is dropped before its turn, not scanned for nobody. */
  scan(raw: string, gone: () => boolean = () => false): Promise<Found> {
    const mine = this.turn.then(() => (gone() ? { tasks: [], messages: [] } : this.ask(normalized(raw)) as Promise<Found>));
    this.turn = mine.catch(() => {});
    return mine;
  }
}

/** The API's search: the scan on its thread, then what is shown of it here. */
export async function searchApart(hq: Hq, raw: string, catalog: TaskCatalog, gone?: () => boolean): Promise<{ results: SearchHit[] }> {
  if (!normalized(raw)) return { results: [] };
  const work = steps(hq, raw, catalog, await hq.searcher.scan(raw, gone));
  for (;;) {
    const s = work.next();
    if (s.done) return s.value;
    await new Promise((r) => setImmediate(r)); // whatever else waits for hq goes in between: from a cold disk all of it takes over a second
  }
}

/** Literal, case-insensitive search. Each category is bounded independently and only owner-visible
 * messages are searched. No internal mail, system identifiers or SQL wildcard expansion in results. */
export function search(hq: Hq, raw: string, catalog = new TaskCatalog(hq)): { results: SearchHit[] } {
  const work = steps(hq, raw, catalog);
  for (;;) { const s = work.next(); if (s.done) return s.value; }
}

/** The search in short steps: a yield is where hq may do something else. */
function* steps(hq: Hq, raw: string, catalog: TaskCatalog, found?: Found): Generator<void, { results: SearchHit[] }> {
  const q = normalized(raw);
  if (!q) return { results: [] };
  const hits = found ?? scan(hq.store.db, q);
  const people = hq.store.db.prepare('SELECT id, name, title, project, reports_to, active FROM identities ORDER BY active DESC, name').all() as { id: string; name: string; title: string; project: string | null; reports_to: string | null; active: number }[];
  const projects = hq.projects();
  const names = new Map(people.map((p) => [p.id, p.name]));
  const projectName = (id: string | null | undefined) => (id ? hq.projectName(id) : undefined);
  yield;
  const board = new Map(hq.board().map((b) => [b.id, b]));
  yield;
  // Charters by project, so a task's stage reads its own CI check and repo.
  const context = catalog.projectContext(projects.map((p) => p.id));
  yield;
  const taskRow = hq.store.db.prepare('SELECT * FROM tasks WHERE id = ?');
  const stageOf = (id: number) => { const t = taskRow.get(id) as TaskRow | undefined; return t ? catalog.knownStage(t, context) : null; };
  const results: SearchHit[] = [];
  // Who leads: a project's lead, or anyone active people report to. "In X's team" would be wrong for them.
  const leads = new Set<string | null>([...people.filter((p) => p.active).map((p) => p.reports_to), ...projects.map((p) => projectLead(hq.store, p.id) ?? null)]);

  const matchedPeople = people.filter((p) => `${p.name} ${p.title} ${p.project ?? ''} ${projectName(p.project) ?? ''}`.toLocaleLowerCase().includes(q))
    .sort((a, b) => (b.active - a.active) || (STATUS_RANK[board.get(a.id)?.status ?? 'done']! - STATUS_RANK[board.get(b.id)?.status ?? 'done']!) || a.name.localeCompare(b.name))
    .slice(0, 20);
  for (const p of matchedPeople) {
    yield;
    const b = board.get(p.id), current = b?.current_task;
    const lead = p.reports_to && p.reports_to !== OWNER ? names.get(p.reports_to) ?? null : null;
    results.push({ kind: 'person', id: p.id, title: p.name, subtitle: hq.conversationTitle(p.id), reports_to: p.reports_to, identity: p.id,
      role: p.title, lead_name: lead, leads: leads.has(p.id), status: b?.status ?? null,
      now_task: current ? { id: current.id, title: current.title, stage: stageOf(current.id) } : null,
      ...(p.project ? { project: p.project, project_name: projectName(p.project) } : {}) });
  }

  const openCount = hq.store.db.prepare(`SELECT COUNT(*) n FROM tasks WHERE project = ? AND state NOT IN ('done','closed','proposal')`);
  for (const p of projects.filter((p) => `${p.name ?? ''} ${p.id}`.toLocaleLowerCase().includes(q)).slice(0, 20)) {
    yield;
    const lead = projectLead(hq.store, p.id);
    results.push({ kind: 'project', id: p.id, title: p.name ?? p.id, subtitle: '', project: p.id, project_name: p.name ?? p.id,
      lead_name: lead ? names.get(lead) ?? null : null, open_tasks: (openCount.get(p.id) as { n: number }).n });
  }

  const taskHit = (t: TaskRow, identity?: string | null): SearchHit => {
    const outcome = t.state === 'closed' || (JSON.parse(t.labels) as string[]).includes('cancelled') ? 'cancelled' : t.state === 'done' ? 'completed' : null;
    return { kind: 'task', id: String(t.id), title: t.title, subtitle: projectName(t.project) ?? '', body: t.body.slice(0, 8000), state: t.state,
      stage: catalog.knownStage(t, context), outcome, waiting: context.requests.some((r) => r.task === t.id) || (outcome == null && t.awaiting === 'check'),
      ...(t.project ? { project: t.project, project_name: projectName(t.project) } : {}), ...((identity ?? t.identity) ? { identity: (identity ?? t.identity)! } : {}) };
  };
  for (const id of hits.tasks) {
    yield;
    const t = taskRow.get(id) as TaskRow | undefined;
    if (t) results.push(taskHit(t));
  }

  const message = hq.store.db.prepare('SELECT id, body, from_identity, to_identity, created_at, ref, shift_id FROM messages WHERE id = ?');
  type M = { id: string; body: string; from_identity: string; to_identity: string; created_at: number; ref: string | null; shift_id: string | null };
  for (const id of hits.messages) {
    yield;
    const m = message.get(id) as M | undefined;
    if (!m) continue;
    const identity = m.from_identity === OWNER ? m.to_identity : m.from_identity;
    if (!names.has(identity)) continue;
    const task = sourceTask(hq, identity, m.created_at, m.ref, m.shift_id);
    const t = task != null ? hq.scheduler.task(task) : undefined;
    if (t && !results.some((r) => r.kind === 'task' && r.id === String(t.id))) results.push(taskHit(t, identity));
    results.push({ task, kind: 'message', id: m.id, title: m.body.slice(0, 240), subtitle: names.get(identity)!, identity, task_title: t?.title ?? null,
      ...(t?.project ? { project: t.project, project_name: projectName(t.project) } : {}) });
  }
  // Tasks found through a message join the task group, open before finished.
  const firstTask = results.findIndex((r) => r.kind === 'task');
  if (firstTask >= 0) {
    const taskHits = results.filter((r) => r.kind === 'task').sort((a, b) => Number(CLOSED.has(a.state ?? '')) - Number(CLOSED.has(b.state ?? '')));
    const rest = results.filter((r) => r.kind !== 'task');
    rest.splice(firstTask, 0, ...taskHits);
    return { results: rest };
  }
  return { results };
}
