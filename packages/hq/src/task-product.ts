// Phase C: task progress, worker presence and owner requests are separate facts.
import { run } from './spawner.ts';
import { ciRuns, OWNER, ownerReviewsOfRepo, reviewDecision, reviewOwner, reviewVerdict, type Check, type CiRun } from '@company/shared';
import type { Hq } from './hq.ts';
import type { TaskRow } from './scheduler.ts';
import { projectLead } from './org.ts';
import { openedBy } from './open-tasks.ts';
import { taskDenials, tasksDenied } from './permission-mode.ts';
import { releaseStuck } from './awaiting.ts';
import { recordedTaskPrs } from './task-prs.ts';
import { tasksSteps } from './task-steps.ts';
import { taskProof } from './task-proof.ts';
import { readCharter } from './workspace.ts';

export const TASK_STAGES = ['proposal', 'development', 'review', 'approval', 'released'] as const;
export type TaskStage = typeof TASK_STAGES[number];
export interface PrEvidence {
  url: string; head: string; state: string; draft: boolean; merged: boolean;
  review: 'approved' | 'changes' | 'pending'; ci: 'passed' | 'failed' | 'pending' | 'unknown';
  quote: string | null; checked_at: number; error?: boolean;
  /** When it happened on GitHub, for the task's activity; absent in what was read before them. */
  number?: number; opened_at?: number | null; merged_at?: number | null; reviewed_at?: number | null; checks_at?: number | null;
  /** Every decision a review said on it, on any head: the activity keeps "asked for fixes" after the fix was pushed. */
  reviews?: { at: number; review: 'approved' | 'changes'; quote: string | null }[];
  /** Every check that counts on the head, by the merge gate's own reading, for ci-watch.ts. */
  checks?: PrChecks;
}
export interface PrChecks {
  runs: CiRun[];
  /** The charter's `ci_check` is among them; null when the charter names none. */
  required: boolean | null;
  /** When the last one that finished did. */
  last: number | null;
  /** The branch conflicts with its base: GitHub starts no `pull_request` run then. */
  conflict: boolean;
}
/** One line of the task's activity, in the order it happened. Facts only: the app says them in his words. */
export type TaskEvent = { at: number } & (
  | { kind: 'opened'; by: string | null; worker: string | null }
  | { kind: 'started'; worker: string | null }
  | { kind: 'pr'; url: string; number: number | null; by: string | null }
  | { kind: 'checks'; url: string; ci: PrEvidence['ci'] }
  | { kind: 'review'; url: string; review: 'approved' | 'changes'; quote: string | null }
  | { kind: 'merged'; url: string; number: number | null }
  | { kind: 'request'; request: 'ask' | 'go' | 'login'; title: string; by: string | null }
  | { kind: 'awaiting'; awaiting: string }
  | { kind: 'deployed' }
  | { kind: 'file'; name: string; mime: string; mine: boolean; identity: string | null }
  | { kind: 'unread'; url: string }
  | { kind: 'done' }
  | { kind: 'cancelled' });
interface Message { id: string; body: string; from_identity: string; to_identity: string; ref: string | null; shift_id: string | null; created_at: number; attachments: string | null }
export interface TaskRequest { id: number; kind: string; title: string; asked_by: string | null; task: number | null; ref: string | null; created_at: number }

/** Bind at the source's time, not to whoever happens to be working now. Runtime identities keep their
 * completed history; a reused standing identity is bounded by its task interval. Explicit refs win. */
export function sourceTask(hq: Hq, identity: string | null, at: number, ref?: string | null, shift?: string | null): number | null {
  const explicit = /^task[-:](\d+)$/.exec(ref ?? '');
  if (explicit) return hq.scheduler.task(Number(explicit[1]))?.id ?? null;
  if (shift) {
    const s = hq.store.db.prepare('SELECT task_id FROM shifts WHERE id = ?').get(shift) as { task_id: number | null } | undefined;
    if (s?.task_id) return s.task_id;
  }
  if (!identity) return null;
  const runtime = (hq.store.db.prepare('SELECT source FROM identities WHERE id = ?').get(identity) as { source: string } | undefined)?.source === 'runtime';
  const t = hq.store.db.prepare(`SELECT id FROM tasks WHERE identity = ? AND COALESCE(started_at, created_at) <= ?
    AND (? OR started_at IS NOT NULL OR state IN ('running','resting','done','closed'))
    AND (? OR state NOT IN ('done','closed') OR updated_at >= ?) ORDER BY COALESCE(started_at, created_at) DESC, id DESC LIMIT 1`)
    .get(identity, at, runtime ? 1 : 0, runtime ? 1 : 0, at) as { id: number } | undefined;
  return t?.id ?? null;
}

export function taskRequests(hq: Hq): TaskRequest[] {
  return hq.inbox.mine().filter((i) => ['ask', 'go', 'login'].includes(i.kind)).map((i) => ({
    id: i.id, kind: i.kind, title: i.headline ?? i.title, asked_by: i.from_identity,
    task: sourceTask(hq, i.from_identity, i.created_at, i.ref), ref: i.ref, created_at: i.created_at,
  }));
}

/** Everything the task's worker asked him about it, answered or not: the activity keeps a GO after it was given. */
export function taskRequestHistory(hq: Hq, task: TaskRow): TaskRequest[] {
  if (!task.identity) return [];
  // Only what could be its own: named for it, or asked since it was opened (the worker's earlier tasks are not read).
  const rows = hq.store.db.prepare(`SELECT id, kind, title, headline, from_identity, ref, created_at FROM inbox WHERE from_identity = ? AND kind IN ('ask', 'go', 'login')
    AND (ref IN (?, ?) OR created_at >= ?) ORDER BY created_at, id`)
    .all(task.identity, `task-${task.id}`, `task:${task.id}`, task.created_at) as { id: number; kind: string; title: string; headline: string | null; from_identity: string; ref: string | null; created_at: number }[];
  return rows.map((i) => ({ id: i.id, kind: i.kind, title: i.headline ?? i.title, asked_by: i.from_identity, task: sourceTask(hq, i.from_identity, i.created_at, i.ref), ref: i.ref, created_at: i.created_at }))
    .filter((r) => r.task === task.id);
}

export function taskMessages(hq: Hq, task: TaskRow): Message[] {
  const columns = 'id, body, from_identity, to_identity, ref, shift_id, created_at, attachments';
  const messages = hq.store.db.prepare(`SELECT ${columns} FROM messages
    WHERE ((from_identity = ? AND to_identity = ?) OR (to_identity = ? AND from_identity = ?)) AND kind != 'system'
    UNION SELECT ${columns} FROM messages WHERE (from_identity = ? OR to_identity = ?) AND ref IN (?, ?) AND kind != 'system'
    ORDER BY created_at, id`).all(task.identity, OWNER, task.identity, OWNER, OWNER, OWNER, `task-${task.id}`, `task:${task.id}`) as Message[];
  const tasks = hq.store.db.prepare('SELECT * FROM tasks WHERE identity = ? ORDER BY COALESCE(started_at, created_at) DESC, id DESC').all(task.identity) as TaskRow[];
  const shifts = new Map((hq.store.db.prepare('SELECT id, task_id FROM shifts WHERE identity = ?').all(task.identity) as { id: string; task_id: number | null }[]).map((r) => [r.id, r.task_id]));
  const runtime = (hq.store.db.prepare('SELECT source FROM identities WHERE id = ?').get(task.identity) as { source: string } | undefined)?.source === 'runtime';
  return messages.filter((m) => {
    const explicit = /^task[-:](\d+)$/.exec(m.ref ?? '');
    const found = explicit ? Number(explicit[1]) : (m.shift_id ? shifts.get(m.shift_id) : null) ?? tasks.find((t) =>
      (t.started_at ?? t.created_at) <= m.created_at && (runtime || t.started_at != null || ['running','resting','done','closed'].includes(t.state)) && (runtime || !['done','closed'].includes(t.state) || t.updated_at >= m.created_at))?.id;
    return found === task.id;
  });
}

/** Only explicitly recorded PR provenance is evidence. Links discussed in notes can refer to other work. */
export function taskPrUrls(hq: Hq, task: TaskRow, repo?: string | null): string[] {
  const urls = new Set<string>(recordedTaskPrs(hq.store, task.id));
  for (const m of (task.pr ?? '').matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/g)) urls.add(`https://github.com/${m[1]}/pull/${m[2]}`);
  if (/^#?\d+$/.test(task.pr ?? '') && task.project && ![...urls].some((u) => u.endsWith(`/pull/${task.pr!.replace('#', '')}`))) {
    const checkouts = readCharter(hq.cfg.companyDir, task.project)?.checkouts;
    const selected = (JSON.parse(task.labels) as string[]).find((l) => l.startsWith('repo:'))?.slice(5);
    repo ??= (selected ? checkouts?.find((c) => c.name === selected) : checkouts?.[0])?.repo;
    if (repo) urls.add(`https://github.com/${repo}/pull/${task.pr!.replace('#', '')}`);
  }
  return [...urls];
}

/** The branch hq opened for the task (`company-t<id>`, maybe with a suffix after a move). A PR from that branch in one
 * of its project's repos is the task's: hq named the branch after the task, so nobody else's work comes from it. */
export function branchPrUrls(task: TaskRow, prs: { url: string; head: string }[]): string[] {
  const own = new RegExp(`^company-t${task.id}(?:-|$)`);
  return prs.filter((p) => own.test(p.head)).map((p) => p.url);
}
/** error: the last read failed, and prs is what was known before it (maybe nothing). */
interface BranchPrs { at: number; prs: { url: string; head: string }[]; error?: boolean }

/** The tasks a deploy row names: one bad row does not take every task's page down with it. */
function deployTasks(d: { tasks: string }): number[] {
  try { const v = JSON.parse(d.tasks); return Array.isArray(v) ? v : []; } catch { return []; }
}

export function wasReleased(hq: Hq, task: TaskRow): boolean {
  return (hq.store.db.prepare('SELECT tasks FROM deploys WHERE project = ?').all(task.project) as { tasks: string }[])
    .some((r) => deployTasks(r).includes(task.id));
}

/** The stage he reads: what the task waits for, not who is at the keyboard. Anything that waits on him (a GO, a
 * deploy, a check) is "approval"; "released" needs evidence: a deploy, or a finished task whose PR merged. A finished
 * task without code (a report, an investigation) has no stage, only its outcome. A PR not read yet is unknown (null)
 * while the task is still open, never a guess. A merged PR without a GO or a deploy waits for nothing of his. */
export function taskStage(task: TaskRow, prs: PrEvidence[], requests: TaskRequest[], released: boolean): TaskStage | null {
  if (released) return 'released';
  if (task.awaiting === 'deploy' || task.awaiting === 'verify' || task.awaiting === 'check' || requests.some((r) => r.task === task.id && r.kind === 'go')) return 'approval';
  if (task.state === 'done') return prs.some((p) => p.merged) ? 'released' : null;
  if (task.state === 'proposal') return 'proposal';
  if (prs.some((p) => p.checked_at === 0 || p.error)) return null;
  const open = prs.filter((p) => p.state === 'OPEN');
  if (open.some((p) => p.draft || p.review === 'changes')) return 'development';
  if (open.length) return 'review';
  return 'development';
}

/** What a review says to him in one line: its own summary line (a markdown quote, "> …"), never its findings or
 * its markers. A review without one is not quoted. */
export function reviewQuote(body: string | null | undefined): string | null {
  const line = (body ?? '').split('\n').map((l) => l.trim()).find((l) => /^>\s*\S/.test(l));
  return line ? line.replace(/^>\s*/, '').trim().slice(0, 300) : null;
}

/** Parse GitHub facts. A review comment approves only the exact head it names. A green check for a
 * different head, a stale approve, an empty rollup or a failed read never becomes "passed". */
// The decision line of a review comment: the first one, by the same parser as the merge hook (@company/shared,
// review-format.ts).
const said = (body: string | undefined, word: 'approve' | 'changes'): boolean => reviewDecision(body) === word;

export function prEvidence(j: Record<string, any>, now: number, requiredCheck: string | null, ownerOf?: (body: string) => string | null): PrEvidence {
  const comments = (j.comments ?? []) as { body: string; createdAt?: string }[];
  // The review of the head, read by the merge hook's own parser (review-format.ts, task 2337): a `reviewed:` line of
  // its own (backticks and a short sha too) outside a code block, the decision after it, `fixed-after-narrow`, comments
  // and review bodies alike, and not an owner's or the designer's. A GitHub review's state alone does not pass the gate.
  const ofHead = reviewVerdict(j, ownerOf);
  const current = ofHead?.item.body;
  const review = ofHead?.verdict === 'changes' ? 'changes' : ofHead?.verdict === 'approve' ? 'approved' : 'pending';
  const checks = (j.statusCheckRollup ?? []).filter((c: any) => !requiredCheck || c.name === requiredCheck || c.context === requiredCheck);
  const states = checks.map((c: any) => c.conclusion || c.state || c.status);
  const ci = !states.length ? 'unknown' : states.some((s: string) => ['FAILURE','ERROR','CANCELLED','TIMED_OUT','ACTION_REQUIRED'].includes(s)) ? 'failed'
    : states.every((s: string) => ['SUCCESS','NEUTRAL','SKIPPED'].includes(s)) ? 'passed' : 'pending';
  const ms = (v: unknown) => typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null;
  const decided = ofHead ? ms(ofHead.item.t) : null;
  const decision = (body: string) => said(body, 'changes') ? 'changes' as const : said(body, 'approve') ? 'approved' as const : null;
  const reviews = [
    ...comments.flatMap((c) => { const r = decision(c.body), at = ms(c.createdAt); return r && at != null ? [{ at, review: r, quote: reviewQuote(c.body) }] : []; }),
    ...(j.reviews ?? []).flatMap((r: any) => {
      const review = r.state === 'APPROVED' ? 'approved' as const : r.state === 'CHANGES_REQUESTED' ? 'changes' as const : null, at = ms(r.submittedAt);
      return review && at != null ? [{ at, review, quote: reviewQuote(r.body) }] : [];
    }),
  ].sort((a, b) => a.at - b.at);
  const done = ci === 'passed' || ci === 'failed' ? checks.map((c: any) => ms(c.completedAt) ?? ms(c.startedAt)).filter((v: number | null): v is number => v != null) : [];
  const rollup = (j.statusCheckRollup ?? []) as Check[];
  // A summary check comes only after its parts: the one of an older run of the workflow does not answer for a newer run.
  const runOf = (c: Check) => Number(/\/actions\/runs\/(\d+)/.exec(c.detailsUrl ?? '')?.[1] ?? 0);
  const newest = (c: Check) => Math.max(...rollup.filter((x) => (x.workflowName ?? '') === (c.workflowName ?? '')).map(runOf));
  const ended = rollup.map((c) => ms(c.completedAt) ?? 0).filter((t) => t > 0);
  return { checks: { runs: ciRuns(rollup), required: requiredCheck ? checks.some((c: Check) => runOf(c) === newest(c)) : null, last: ended.length ? Math.max(...ended) : null, conflict: j.mergeable === 'CONFLICTING' },
    url: j.url, head: j.headRefOid, state: j.state, draft: j.isDraft === true, merged: !!j.mergedAt,
    review, ci, quote: reviewQuote(current), checked_at: now, reviews,
    number: typeof j.number === 'number' ? j.number : undefined, opened_at: ms(j.createdAt), merged_at: ms(j.mergedAt),
    reviewed_at: decided, checks_at: done.length ? Math.max(...done) : null };
}

const exec = run;
/** The task list's open_team calls since a rowid: by ops_open_team (scan-guard.ts ALLOWED, task 2545). */
export const OPEN_TEAM_OPS = `SELECT rowid, id, json_extract(ack, '$.result.task') AS task FROM ops WHERE op = 'open_team' AND +rowid > ?`;

export class TaskCatalog {
  private cache = new Map<string, PrEvidence>();
  private pending = new Map<string, Promise<PrEvidence>>();
  private refreshing = false;
  private listCache: { at: number; version: number; result: TaskList } | null = null;
  private reading = 0;
  private waiters: (() => void)[] = [];
  private async limitedRead(url: string, check: string | null) {
    if (this.reading >= 4) await new Promise<void>((resolve) => this.waiters.push(resolve));
    else this.reading++;
    try { return await this.readPr(url, check); }
    finally { const next = this.waiters.shift(); if (next) next(); else this.reading--; }
  }
  private hq: Hq;
  private branchReads = new Map<string, Promise<void>>();
  constructor(hq: Hq) { this.hq = hq; }
  /** One read per repo, not per task: the repo's latest PRs with their branch. Kept in meta like PR evidence. */
  readBranches = async (repo: string): Promise<{ url: string; head: string }[]> => {
    // The latest 200 open PRs, and the latest 200 of any state: an open task's PR stays known while its repo has
    // fewer than 200 open, however many were closed since.
    const read = async (state: string) => JSON.parse((await exec('gh', ['pr', 'list', '--repo', repo, '--state', state, '--limit', '200', '--json', 'url,headRefName'], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 })).stdout) as { url: string; headRefName: string }[];
    const [open, all] = await Promise.all([read('open'), read('all')]);
    return [...new Map([...all, ...open].map((p) => [p.url, { url: p.url, head: p.headRefName }])).values()];
  };
  /** Parsed once per saved value: the list asks for it for every task (and again for its stage), and each is up to 400 PRs. */
  private branchCache = new Map<string, { saved: string; prs: BranchPrs }>();
  private branches(repo: string): BranchPrs | null {
    const saved = this.hq.store.getMeta(`task-branch-prs:${repo}`);
    if (!saved) return null;
    const hit = this.branchCache.get(repo);
    if (hit && hit.saved === saved) return hit.prs;
    const prs = JSON.parse(saved) as BranchPrs;
    this.branchCache.set(repo, { saved, prs });
    return prs;
  }
  /** null when what is known is fresh: nothing to read, nothing to announce. */
  private refreshBranches(repo: string): Promise<void> | null {
    const known = this.branches(repo);
    if (known && this.hq.store.now() - known.at < 120_000) return null;
    const pending = this.branchReads.get(repo);
    if (pending) return pending;
    const read = this.readBranches(repo).then((prs) => {
      this.hq.store.setMeta(`task-branch-prs:${repo}`, JSON.stringify({ at: this.hq.store.now(), prs }));
      this.listCache = null;
    }).catch((err: unknown) => {
      // A failed read keeps what was known, and waits like a good one: gh is not asked again on every poll. It is
      // said once, and marked: a task with no PR known in a repo that could not be read has no stage, not "development".
      if (!known?.error) this.hq.store.emit('tasks.branches.error', null, { repo, error: String((err as Error)?.message ?? err).slice(0, 300) });
      this.hq.store.setMeta(`task-branch-prs:${repo}`, JSON.stringify({ at: this.hq.store.now(), prs: known?.prs ?? [], error: true }));
      this.listCache = null;
    }).finally(() => this.branchReads.delete(repo));
    this.branchReads.set(repo, read);
    return read;
  }
  /** The repos of the project's checkouts: the task's branch is unique to it in any of them, worktree or not. */
  private taskRepos(charter: ReturnType<typeof readCharter> | undefined): string[] {
    return (charter?.checkouts ?? []).map((c) => c.repo).filter((r): r is string => !!r);
  }
  private urlsOf(task: TaskRow, charter: ReturnType<typeof readCharter> | undefined, fallbackRepo: string): string[] {
    const urls = taskPrUrls(this.hq, task, fallbackRepo);
    const found = this.taskRepos(charter).flatMap((r) => branchPrUrls(task, this.branches(r)?.prs ?? []));
    return [...new Set([...urls, ...found])];
  }
  // Read-only GitHub lookup, independent of scheduler/board. No writes to GitHub, tasks or worker state.
  readPr = async (url: string, check: string | null): Promise<PrEvidence> => {
    const { stdout } = await exec('gh', ['pr', 'view', url, '--json', 'url,number,createdAt,state,isDraft,headRefOid,mergedAt,reviews,comments,statusCheckRollup,mergeable'], { timeout: 4000, maxBuffer: 1024 * 1024 });
    // An owner is known here by all their names, as in the merge gate.
    const repo = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\//.exec(url)?.[1];
    const { aliases } = repo ? ownerReviewsOfRepo(this.hq.cfg.companyDir, repo) : { aliases: {} };
    return prEvidence(JSON.parse(stdout), this.hq.store.now(), check, (body) => reviewOwner(body, aliases));
  };
  private known(url: string, check: string | null): PrEvidence | undefined {
    const key = `${url}:${check ?? ''}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const saved = this.hq.store.getMeta(`task-pr:${key}`);
    return saved ? JSON.parse(saved) as PrEvidence : undefined;
  }
  /** `maxAge`: what was read within it is not read again. */
  async pr(url: string, check: string | null, maxAge = 60_000): Promise<PrEvidence> {
    const key = `${url}:${check ?? ''}`, cached = this.known(url, check);
    if (cached && this.hq.store.now() - cached.checked_at < maxAge) return cached;
    const pending = this.pending.get(key);
    if (pending) return pending;
    // A failed read keeps what was known (the activity still shows it), marked as not read now.
    const read = this.limitedRead(url, check).catch((): PrEvidence => ({
      url, head: '', state: '', draft: false, merged: false, review: 'pending', ci: 'unknown', quote: null, ...cached,
      error: true, checked_at: this.hq.store.now(),
    })).then((p) => { this.cache.set(key, p); this.hq.store.setMeta(`task-pr:${key}`, JSON.stringify(p)); return p; }).finally(() => this.pending.delete(key));
    this.pending.set(key, read);
    return read;
  }
  /** The task's PR links and its charter's CI check: one place for item() and knownStage(). */
  private prSource(task: TaskRow, context: Pick<ReturnType<TaskCatalog['context']>, 'charters'>) {
    const info = task.project ? context.charters.get(task.project) : undefined;
    const selected = (JSON.parse(task.labels) as string[]).find((l) => l.startsWith('repo:'))?.slice(5);
    const checkout = selected ? info?.charter?.checkouts.find((c) => c.name === selected) : info?.charter?.checkouts[0];
    return { info, check: info?.charter?.ciCheck ?? null, urls: () => this.urlsOf(task, info?.charter, checkout?.repo ?? '') };
  }
  /** The task's PRs for ci-watch.ts, each with the check its repo must pass. The charter's `ci_check` is of its own repos:
   *  a PR the task opened in another one (the company's) is judged by whatever runs there. */
  watched(task: TaskRow): { prs: { url: string; check: string | null }[]; repos: string[] } {
    const charter = task.project ? readCharter(this.hq.cfg.companyDir, task.project) : undefined;
    const { check, urls } = this.prSource(task, { charters: new Map(task.project && charter ? [[task.project, { charter, lead: undefined }]] : []) });
    const repos = this.taskRepos(charter);
    const own = new Set(repos.map((r) => r.toLowerCase()));
    return { repos, prs: urls().map((url) => ({ url, check: own.has(new URL(url).pathname.split('/').slice(1, 3).join('/').toLowerCase()) ? check : null })) };
  }
  /** Looks for PRs by the tasks' branches, when that was not done in the last two minutes. False when the last look failed. */
  async findPrs(repo: string): Promise<boolean> { await this.refreshBranches(repo); return !this.branches(repo)?.error; }
  /** What is known of a PR without reading GitHub: the cache, or "not checked yet". */
  private knownOrPending(url: string, check: string | null): PrEvidence {
    return this.known(url, check) ?? { url, head: '', state: '', draft: false, merged: false, review: 'pending', ci: 'unknown', quote: null, checked_at: 0 };
  }
  /** The stage from the PR facts already known, without reading GitHub: search answers immediately. */
  knownStage(task: TaskRow, context: ReturnType<TaskCatalog['context']>): TaskStage | null {
    const { info, check, urls: own } = this.prSource(task, context), urls = own();
    return this.readStage(task, urls, urls.map((url) => this.knownOrPending(url, check)), context, info?.charter);
  }
  /** The stage, said as unknown when its PR may be in a repo that could not be read: the board and search say the same. */
  private readStage(task: TaskRow, urls: string[], prs: PrEvidence[], context: ReturnType<TaskCatalog['context']>, charter: ReturnType<typeof readCharter> | undefined): TaskStage | null {
    const stage = taskStage(task, prs, context.requests, context.deployed.has(task.id));
    return !urls.length && stage === 'development' && this.taskRepos(charter).some((r) => this.branches(r)?.error) ? null : stage;
  }
  private projectsContext: { at: number; key: string; context: ReturnType<TaskCatalog['context']> } | null = null;
  /** The context of whole projects, kept for a few seconds: search asks for it on every keystroke pause, and
   * it reads every charter from disk and all deploys. */
  projectContext(projects: string[]): ReturnType<TaskCatalog['context']> {
    const key = projects.join('\n'), now = this.hq.store.now();
    // The open requests stay live: an answered GO must not read "waits for you" for the next few seconds.
    if (this.projectsContext && this.projectsContext.key === key && now - this.projectsContext.at < 5000) return { ...this.projectsContext.context, requests: taskRequests(this.hq) };
    const context = this.context(projects.map((project) => ({ project }) as TaskRow));
    this.projectsContext = { at: now, key, context };
    return context;
  }
  context(tasks: TaskRow[]) {
    const people = new Map(this.hq.board().map((p) => [p.id, p]));
    const charters = new Map([...new Set(tasks.map((t) => t.project).filter((p): p is string => !!p))]
      .map((p) => [p, { charter: readCharter(this.hq.cfg.companyDir, p), lead: projectLead(this.hq.store, p) }]));
    const deployed = new Set((this.hq.store.db.prepare('SELECT tasks FROM deploys').all() as { tasks: string }[]).flatMap(deployTasks));
    return { people, charters, deployed, denied: tasksDenied(this.hq.store), steps: tasksSteps(this.hq.store, tasks.map((t) => t.id)), ops: this.openOps(), requests: taskRequests(this.hq) };
  }
  private opsByTask = new Map<number, string>();
  private opsRowid = 0;
  /** The open_team call that opened each task: the conversation puts the task's card under the message it was opened in,
   *  also when the worker's tool heard only {queued, id} from hq (rpc.ts, hq did not answer in time). An open_team's ack is written
   *  with its row (ingest.ts op), so only the rows added since the last read are kept. By ops_open_team, never by rowid
   *  (`+rowid`): from 0, as on every start, a range on the key reads all of `ops` (task 2545). */
  private openOps() {
    const rows = this.hq.store.db.prepare(OPEN_TEAM_OPS)
      .all(this.opsRowid) as { rowid: number; id: string; task: number | null }[];
    for (const r of rows) {
      if (typeof r.task === 'number') this.opsByTask.set(r.task, r.id);
      this.opsRowid = Math.max(this.opsRowid, r.rowid);
    }
    return this.opsByTask;
  }
  async item(task: TaskRow, context = this.context([task]), refresh = true, urls?: string[]) {
    const { info, check, urls: own } = this.prSource(task, context);
    urls ??= own();
    const prs = await Promise.all(urls.map((url) => refresh ? this.pr(url, check) : this.knownOrPending(url, check)));
    const stage = this.readStage(task, urls, prs, context, info?.charter);
    return { id: task.id, title: task.title, body: task.body, project: task.project, worker: task.identity,
      opened_by: openedBy(task) ?? info?.lead ?? null, op: context.ops.get(task.id) ?? null,
      state: task.state, stage,
      outcome: task.state === 'closed' || JSON.parse(task.labels).includes('cancelled') ? 'cancelled' : task.state === 'done' ? 'completed' : null,
      summary: task.summary ?? null, about: this.hq.store.getMeta(`task-about:${task.id}`) ?? null, steps: context.steps.get(task.id) ?? [], proof: task.state === 'done' && !JSON.parse(task.labels).includes('cancelled') ? taskProof(this.hq.store, task.id) : null, awaiting: task.awaiting ?? null,
      awaiting_at: task.awaiting ? task.awaiting_at ?? null : null, release_stuck: releaseStuck(task, this.hq.store.now()), worker_status: context.people.get(task.identity ?? '')?.status ?? null,
      permission_mode: task.permission_mode ?? null, denials: context.denied.has(task.id) ? taskDenials(this.hq.store, task.id) : { count: 0, last: [] }, stuck_reason: task.stuck_reason ?? null,
      requests: context.requests.filter((r) => r.task === task.id), prs, created_at: task.created_at, started_at: task.started_at ?? null, updated_at: task.updated_at };
  }
  async list(): Promise<TaskList> {
    const version = (this.hq.store.db.prepare('SELECT MAX(seq) seq FROM events').get() as { seq: number }).seq;
    if (this.listCache && this.hq.store.now() - this.listCache.at < 3000 && this.listCache.version === version) return this.listCache.result;
    const tasks = this.hq.store.db.prepare(`SELECT * FROM tasks WHERE state NOT IN ('done','closed') OR id IN (SELECT id FROM tasks WHERE state IN ('done','closed') ORDER BY updated_at DESC LIMIT 100) ORDER BY updated_at DESC, id DESC`).all() as TaskRow[];
    const context = this.context(tasks);
    const entries = tasks.map((task) => {
      const checkouts = context.charters.get(task.project ?? '')?.charter?.checkouts;
      const selected = (JSON.parse(task.labels) as string[]).find((l) => l.startsWith('repo:'))?.slice(5);
      return { task, urls: this.urlsOf(task, context.charters.get(task.project ?? '')?.charter, (selected ? checkouts?.find((c) => c.name === selected) : checkouts?.[0])?.repo ?? '') };
    });
    // PRs found by the task's branch: one read per repo, in the background, then the list is read again.
    const repos = new Set(tasks.flatMap((t) => this.taskRepos(context.charters.get(t.project ?? '')?.charter)));
    const reads = [...repos].map((r) => this.refreshBranches(r)).filter((r): r is Promise<void> => r != null);
    if (reads.length) this.hq.store.bg(Promise.all(reads).then(() => this.hq.store.emit('tasks.progress', null, {})), 'tasks.branches');
    const out = await Promise.all(entries.map(({ task, urls }) => this.item(task, context, false, urls)));
    if (!this.refreshing) {
      // A finished task is read again only while a PR of it was last seen open (or never read), in its last week: "released" waits for its merge.
      // A PR merged more than a week after the task finished is not read again, and that task does not show as released.
      const settling = (task: TaskRow, check: string | null, urls: string[]) => task.state === 'done' && this.hq.store.now() - task.updated_at < 7 * 86_400_000
        && !urls.some((u) => this.known(u, check)?.merged) && urls.some((u) => { const k = this.known(u, check); return !k || !!k.error || k.state === 'OPEN'; });
      const stale = entries.filter(({ task, urls }) => (task.state !== 'done' || task.awaiting || settling(task, context.charters.get(task.project ?? '')?.charter?.ciCheck ?? null, urls)) && urls.some((u) => {
        const check = context.charters.get(task.project ?? '')?.charter?.ciCheck ?? null;
        return this.hq.store.now() - (this.known(u, check)?.checked_at ?? 0) >= 60_000;
      }));
      if (stale.length) {
        this.refreshing = true;
        let cursor = 0;
        this.hq.store.bg(Promise.all(Array.from({ length: 4 }, async () => {
          while (cursor < stale.length) { const { task, urls } = stale[cursor++]!; await this.item(task, context, true, urls); }
        })).then(() => { this.listCache = null; this.hq.store.emit('tasks.progress', null, {}); }).finally(() => { this.refreshing = false; }), 'tasks.progress');
      }
    }
    const unknown = out.filter((t) => t.stage === null && t.outcome === null);
    const result: TaskList = { pipeline: out, groups: [...TASK_STAGES.map((stage) => ({ stage, tasks: out.filter((t) => t.stage === stage && t.outcome !== 'cancelled') })), ...(unknown.length ? [{ stage: null, tasks: unknown }] : [])], requests: context.requests };
    this.listCache = { at: this.hq.store.now(), version, result };
    return result;
  }

  async activity(task: TaskRow) {
    const messages = taskMessages(this.hq, task);
    const files = new Map<string, { id: string; name: string; mime: string; bytes: number; message: string; identity: string | null; mine: boolean; created_at: number }>();
    for (const m of messages) for (const f of JSON.parse(m.attachments ?? '[]')) {
      files.set(f.id, { id: f.id, name: f.name, mime: f.mime, bytes: f.bytes, message: m.id, identity: m.from_identity === OWNER ? m.to_identity : m.from_identity, mine: m.from_identity === OWNER, created_at: m.created_at });
    }
    const events = this.hq.store.db.prepare(`SELECT seq, ts, type, data FROM events WHERE type IN ('task.new','task.state','task.awaiting','task.labels','task.priority') AND json_extract(data, '$.id') = ? ORDER BY seq DESC LIMIT 500`).all(task.id).reverse() as { seq: number; ts: number; type: string; data: string }[];
    const item = await this.item(task);
    return { messages: messages.map((m) => ({ id: m.id, body: m.body, identity: m.from_identity === OWNER ? m.to_identity : m.from_identity, mine: m.from_identity === OWNER, created_at: m.created_at })),
      files: [...files.values()], events, timeline: taskTimeline(this.hq, task, item.prs, taskRequestHistory(this.hq, task), events, [...files.values()]) };
  }
}

/** What happened to the task, in order: opened, started, its PRs on GitHub, what waited on him, the deploy, the end. */
export function taskTimeline(hq: Hq, task: TaskRow, prs: PrEvidence[], requests: TaskRequest[],
  events: { ts: number; type: string; data: string }[], files: { name: string; mime: string; mine: boolean; identity: string | null; created_at: number }[]): TaskEvent[] {
  const out: TaskEvent[] = [{ kind: 'opened', at: task.created_at, by: openedBy(task), worker: task.identity }];
  const data = (e: { data: string }) => { try { return JSON.parse(e.data) as Record<string, unknown>; } catch { return {}; } };
  const states = events.filter((e) => e.type === 'task.state').map((e) => ({ at: e.ts, state: data(e).state }));
  const started = task.started_at ?? states.find((e) => e.state === 'running')?.at;
  if (started != null) out.push({ kind: 'started', at: started, worker: task.identity });
  for (const p of prs) {
    if (!p.checked_at) continue;
    // Not read now: what was known stays, and the line says GitHub could not be read, instead of a silent gap.
    if (p.error) out.push({ kind: 'unread', at: p.checked_at, url: p.url });
    if (p.opened_at) out.push({ kind: 'pr', at: p.opened_at, url: p.url, number: p.number ?? null, by: task.identity });
    if (p.checks_at && (p.ci === 'passed' || p.ci === 'failed')) out.push({ kind: 'checks', at: p.checks_at, url: p.url, ci: p.ci });
    if (p.reviews) for (const r of p.reviews) out.push({ kind: 'review', at: r.at, url: p.url, review: r.review, quote: r.quote });
    else if (p.reviewed_at && p.review !== 'pending') out.push({ kind: 'review', at: p.reviewed_at, url: p.url, review: p.review, quote: p.quote });
    if (p.merged_at) out.push({ kind: 'merged', at: p.merged_at, url: p.url, number: p.number ?? null });
  }
  for (const r of requests) if (r.kind === 'ask' || r.kind === 'go' || r.kind === 'login') out.push({ kind: 'request', at: r.created_at, request: r.kind, title: r.title, by: r.asked_by });
  // A change of its note only says the same thing again: one line per change of what it waits for.
  let waits: unknown = null;
  for (const e of events) if (e.type === 'task.awaiting') {
    const a = data(e).awaiting;
    if (a !== waits && (a === 'deploy' || a === 'verify' || a === 'check')) out.push({ kind: 'awaiting', at: e.ts, awaiting: a });
    waits = a;
  }
  const deploy = (hq.store.db.prepare('SELECT tasks, created_at FROM deploys WHERE project = ? ORDER BY created_at').all(task.project) as { tasks: string; created_at: number }[])
    .find((d) => deployTasks(d).includes(task.id));
  if (deploy) out.push({ kind: 'deployed', at: deploy.created_at });
  for (const f of files) out.push({ kind: 'file', at: f.created_at, name: f.name, mime: f.mime, mine: f.mine, identity: f.identity });
  const end = states.filter((e) => e.state === 'done' || e.state === 'closed').at(-1);
  if (task.state === 'done' || task.state === 'closed') out.push({ kind: task.state === 'closed' ? 'cancelled' : 'done', at: end?.at ?? task.updated_at });
  return out.sort((a, b) => a.at - b.at);
}

export interface TaskList {
  pipeline: Awaited<ReturnType<TaskCatalog['item']>>[];
  groups: { stage: TaskStage | null; tasks: Awaited<ReturnType<TaskCatalog['item']>>[] }[];
  requests: TaskRequest[];
}

/** Include completed/deactivated workers. Cycle guards keep malformed reporting lines navigable. */
export function orgTree(hq: Hq) {
  const people = hq.store.db.prepare('SELECT id, name, title, project, reports_to, active FROM identities ORDER BY name, id').all() as
    { id: string; name: string; title: string; project: string | null; reports_to: string | null; active: number }[];
  // Task 2331: every worker that ever ran stays here (1,658 on 19/11), with every task (2,334). A scan of all tasks per
  // worker and of all workers per node was 0.4 to 2 s of a frozen loop; one pass into maps, and only the columns sent.
  const tasks = hq.store.db.prepare('SELECT id, title, state, identity FROM tasks WHERE identity IS NOT NULL ORDER BY updated_at DESC').all() as
    { id: number; title: string; state: string; identity: string }[];
  const byWorker = new Map<string, { id: number; title: string; state: string }[]>();
  for (const t of tasks) {
    const l = byWorker.get(t.identity);
    const row = { id: t.id, title: t.title, state: t.state };
    if (l) l.push(row); else byWorker.set(t.identity, [row]);
  }
  const nodes = people.map((p) => ({ ...p, tasks: byWorker.get(p.id) ?? [] }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const reports = new Map<string, typeof nodes>();
  for (const n of nodes) if (n.reports_to) { const l = reports.get(n.reports_to); if (l) l.push(n); else reports.set(n.reports_to, [n]); }
  const build = (id: string, path: Set<string>): any => {
    if (path.has(id)) return null;
    path.add(id);
    const out = { ...byId.get(id)!, children: (reports.get(id) ?? []).map((p) => build(p.id, path)).filter(Boolean) };
    path.delete(id);
    return out;
  };
  const roots = nodes.filter((p) => !p.reports_to || !byId.has(p.reports_to));
  const covered = new Set<string>();
  const mark = (n: any) => { covered.add(n.id); n.children.forEach(mark); };
  const tree = roots.map((p) => build(p.id, new Set())); tree.forEach(mark);
  for (const p of nodes) if (!covered.has(p.id)) { const n = build(p.id, new Set()); tree.push(n); mark(n); }
  return { tree, people: nodes };
}
