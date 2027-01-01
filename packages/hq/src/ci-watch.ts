// A worker that waits for the checks of its PR on GitHub hears once, when they all ended: passed, or what failed. Before
// this, workers set themselves wakes by the clock to look (9 of 12 timed wakes in a week were one worker's).
//   what    · the PRs of every task in work (task-prs.ts, or the task's branch), on the head commit only, read through the
//             task list's own reader and cache (task-product.ts TaskCatalog.pr) and judged by the merge gate's (ciRuns).
//   ended   · nothing runs, and the charter's `ci_check` is there. A summary job appears only after its parts, so a commit
//             without it has not ended.
//   not ok  · cancelled, no progress for STUCK_MS, never started for NOT_STARTED_MS, or GitHub not answering for UNREAD_MS:
//             none of these is a pass, and the worker hears each one. The watch goes on, and the result is told when it comes.
//   when    · only between the worker's turns, after a fresh read: one that merged, pushed again or closed its task in that
//             turn hears nothing. A turn longer than HOLD_MS does not hold it back.
// Kept in meta per task, with fixed message ids: a restart of hq neither loses a watch nor tells twice.
// A new commit starts over. So does a run that started again on the same commit.
// GitHub's limit is 5,000 points an hour for everything here, and a read costs 1 to 3: a PR is read once a minute, less often
// the more there are (READS_PER_MIN for all together), and every QUIET_MS once its result was told.
// The automation is `ci-watch` in org.yaml.
import type { CiRun } from '@company/shared';
import type { Hq } from './hq.ts';
import type { TaskRow } from './scheduler.ts';
import type { PrChecks, PrEvidence } from './task-product.ts';

export const AUTOMATION = 'ci-watch';
export const CI_WATCH_EVERY_MS = 20_000;
/** The slowest run that passed took 13 minutes, except two that were stuck (20 and 32). A part that ends counts as progress. */
export const STUCK_MS = 20 * 60_000;
export const NOT_STARTED_MS = 10 * 60_000;
export const UNREAD_MS = 15 * 60_000;
const HOLD_MS = 10 * 60_000;
/** A push at the end of a turn takes a few seconds to show on the PR. */
const IDLE_MS = 20_000;
/** With no `ci_check` named, another workflow may still be about to start. */
const SETTLE_MS = 60_000;
const READ_MS = 60_000;
const QUIET_MS = 3 * 60_000;
const READS_PER_MIN = 10;
const META = 'ci-watch:';

interface Watch {
  head: string;
  /** The last change in the checks of this head, as hq saw it. */
  since: number;
  sig: string;
  told: string | null;
  /** The worker has something coming: a run in progress, or a result not told yet. */
  waiting: boolean;
  /** When what is not told yet was first seen. */
  due: number | null;
  unreadSince: number | null;
  unreadTold: boolean;
  merged?: boolean;
}
type Watches = Record<string, Watch>;
type Kind = 'passed' | 'failed' | 'cancelled' | 'stuck' | 'missing' | 'unread';
interface News { kind: Kind; key: string; at: number }

const fresh = (head: string, now: number): Watch => ({ head, since: now, sig: '', told: null, waiting: false, due: null, unreadSince: null, unreadTold: false });
const of = (c: PrChecks, ...v: CiRun['verdict'][]) => c.runs.filter((r) => v.includes(r.verdict));

/** What the checks say now: null while there is nothing to wait for (no CI), `running` and `missing` while they have not ended. */
export function ciOutcome(c: PrChecks): 'passed' | 'failed' | 'cancelled' | 'running' | 'missing' | null {
  if (of(c, 'running').length) return 'running';
  if (c.required === false) return 'missing';
  if (!c.runs.length) return null;
  if (of(c, 'failing', 'unknown').length) return 'failed';
  return of(c, 'cancelled').length ? 'cancelled' : 'passed';
}

/** Takes one read into the watch, and returns what the worker should hear and has not. */
export function observe(w: Watch, p: PrEvidence, now: number): News | null {
  if (p.error || !p.checks) {
    w.unreadSince ??= now;
    if (w.unreadTold || now - w.unreadSince < UNREAD_MS) return null;
    return { kind: 'unread', key: 'unread', at: w.unreadSince };
  }
  w.unreadSince = null;
  w.unreadTold = false;
  if (p.merged) w.merged = true;
  if (p.state !== 'OPEN') { w.waiting = false; w.due = null; return null; }
  if (p.head !== w.head) Object.assign(w, fresh(p.head, now));
  const c = p.checks, o = ciOutcome(c);
  const sig = JSON.stringify([c.runs.map((r) => [r.name, r.verdict, r.url]).sort(), c.last]);
  if (sig !== w.sig) {
    w.sig = sig;
    w.since = now;
    if (o === 'running' || o === 'missing') w.told = null;
  }
  let news: News | null = null;
  if (o === 'running') news = now - w.since >= STUCK_MS ? { kind: 'stuck', key: 'stuck', at: w.since } : null;
  else if (o === 'missing') news = now - w.since >= NOT_STARTED_MS ? { kind: 'missing', key: 'missing', at: w.since } : null;
  else if (o && (c.required || now - (c.last ?? w.since) >= SETTLE_MS)) {
    const at = c.last ?? w.since;
    news = { kind: o, key: o === 'passed' ? o : `${o}:${at}`, at };
  }
  if (news && news.key === w.told) { w.waiting = false; w.due = null; return null; }
  w.waiting = o != null;
  w.due = news ? w.due ?? now : null;
  return news;
}

const runId = (rs: CiRun[]): string => rs.map((r) => /\/actions\/runs\/(\d+)/.exec(r.url ?? '')?.[1]).find(Boolean) ?? '<run-id>';
const list = (rs: CiRun[]): string => rs.slice(0, 8).map((r) => `- \`${r.name}\`${r.url ? ` ${r.url}` : ''}`).join('\n') + (rs.length > 8 ? `\n- and ${rs.length - 8} more` : '');

export function ciMessage(kind: Kind, p: PrEvidence, check: string | null, mins: number): string {
  const pr = `PR #${p.url.split('/').pop()}`;
  const on = `${pr} (commit \`${p.head.slice(0, 7)}\`)`;
  const c = p.checks ?? { runs: [], required: null, last: null, conflict: false };
  const again = 'End your turn after that: hq watches the new run and tells you when it finishes.';
  switch (kind) {
    case 'passed': return `The checks of ${on} finished, and all of them passed${check ? `, \`${check}\` included` : ''}. ${p.url}`;
    case 'failed': {
      const bad = of(c, 'failing', 'unknown'), cancelled = of(c, 'cancelled');
      return [`The checks of ${on} finished, and failed:`, list(bad), ...(cancelled.length ? ['Cancelled:', list(cancelled)] : []),
        `The log: \`gh run view ${runId(bad)} --log-failed\`. ${p.url}`].join('\n');
    }
    case 'cancelled': return [`The checks of ${on} were cancelled. That is not a pass:`, list(of(c, 'cancelled')),
      `Run them again: \`gh run rerun ${runId(of(c, 'cancelled'))}\`. ${again} ${p.url}`].join('\n');
    case 'stuck': return [`The checks of ${on} are not finished, and nothing in them changed for ${mins} minutes. They are probably stuck:`, list(of(c, 'running')),
      `Look at the run, and if it is stuck: \`gh run cancel ${runId(of(c, 'running'))}\`, then \`gh run rerun\` with the same id. ${again} ${p.url}`].join('\n');
    case 'missing': {
      const ran = c.runs.filter((r) => r.verdict !== 'pass');
      return [`The check \`${check}\` did not start on ${on}, and nothing changed there for ${mins} minutes. That is not a pass.`,
        ...(c.conflict ? ['The branch conflicts with its base, and GitHub starts no checks on it until that is solved: update the branch and push.']
          : c.runs.length ? [`The other checks on it ended, and \`${check}\` did not come after them, so the run is probably stuck. Look at it, and run it again: \`gh run rerun ${runId(c.runs)}\`.`]
          : ['Look at the repo\'s runs (`gh run list`): GitHub may be late, the workflow may not run on this branch, or its runner may be down. If you cannot start it, tell whoever gave you the task.']),
        ...(ran.length ? ['What did run and did not pass:', list(ran)] : []), `${again} ${p.url}`].join('\n');
    }
    case 'unread': return `hq could not read the checks of ${pr} from GitHub for ${mins} minutes, so it does not know if they finished. Look once yourself (\`gh pr checks ${p.url}\`). `
      + `If GitHub does not answer you either, tell whoever gave you the task. hq keeps trying, and tells you the result when it can read it. ${p.url}`;
  }
}

export class CiWatch {
  private hq: Hq;
  constructor(hq: Hq) { this.hq = hq; }

  private load(task: number): Watches { return JSON.parse(this.hq.store.getMeta(`${META}${task}`) ?? '{}') as Watches; }
  private save(task: number, all: Watches): void {
    const v = JSON.stringify(all);
    if (v !== (this.hq.store.getMeta(`${META}${task}`) ?? '{}')) this.hq.store.setMeta(`${META}${task}`, v);
  }

  /** A message about the checks of its PR is still to come. */
  waiting(task: number): boolean {
    return this.hq.store.automationOn(AUTOMATION) && Object.values(this.load(task)).some((w) => w.waiting && !w.unreadTold);
  }

  async sweep(): Promise<void> {
    const { store, catalog } = this.hq;
    if (!store.automationOn(AUTOMATION)) return;
    store.db.prepare(`DELETE FROM meta WHERE key >= '${META}' AND key < 'ci-watch;'
      AND CAST(substr(key, ${META.length + 1}) AS INTEGER) IN (SELECT id FROM tasks WHERE state IN ('done','closed'))`).run();
    const tasks = store.db.prepare(`SELECT * FROM tasks WHERE state IN ('running','resting') AND identity IS NOT NULL`).all() as TaskRow[];
    const work = tasks.map((task) => ({ task, all: this.load(task.id), ...catalog.watched(task) }));
    // `gh pr create` inside a longer command is not recorded, so a worker that stopped may have a PR only its branch tells of,
    // also next to one that is known. One read per repo, at most every two minutes.
    const stopped = work.filter((x) => this.idle(x.task));
    const unread = new Set<string>();
    await Promise.all([...new Set(stopped.flatMap((x) => x.repos))].map(async (r) => { if (!await catalog.findPrs(r)) unread.add(r); }));
    for (const x of stopped) {
      x.prs = catalog.watched(x.task).prs;
      for (const r of x.repos) this.lookRepo(x.task, x.all, r, !x.prs.length && unread.has(r));
    }
    const jobs = work.flatMap((x) => x.prs.filter((p) => !x.all[p.url]?.merged).map((p) => ({ ...x, ...p })));
    const age = Math.max(READ_MS, Math.ceil(jobs.length / READS_PER_MIN) * 60_000);
    const done = await Promise.allSettled(jobs.map((j) => this.look(j.task, j.all, j.url, j.check, age)));
    for (const { task, all } of work) this.save(task.id, all);
    const bad = done.find((r) => r.status === 'rejected');
    if (bad) throw bad.reason;
  }

  /** No PR is known, and the repo's list cannot be read: the worker may wait for checks hq does not know of. */
  private lookRepo(task: TaskRow, all: Watches, repo: string, failed: boolean): void {
    const key = `repo:${repo}`, now = this.hq.store.now();
    if (!failed) { delete all[key]; return; }
    const w = (all[key] ??= fresh('', now));
    w.unreadSince ??= now;
    if (w.unreadTold || now - w.unreadSince < UNREAD_MS || !this.ready(task, w)) return;
    this.tell(task, all, `ci-t${task.id}-${repo.replace('/', '-')}-unread-${w.unreadSince}`, { url: repo, head: '', kind: 'unread' },
      `hq could not read the PRs of \`${repo}\` from GitHub for ${Math.round((now - w.unreadSince) / 60_000)} minutes. If you wait for the checks of a PR there, look once yourself (\`gh pr checks <n>\`), `
      + 'and if GitHub does not answer you either, tell whoever gave you the task. hq keeps trying, and tells you the result when it can read it.', () => { w.unreadTold = true; });
  }

  /** The message and what is kept of it, together: one that failed to go is tried again on the next pass. */
  private tell(task: TaskRow, all: Watches, id: string, what: { url: string; head: string; kind: Kind }, body: string, mark: () => void): void {
    const { store, mailbox } = this.hq;
    store.db.transaction(() => {
      mailbox.tell({ msg_id: id, from: 'hq', to: task.identity!, kind: 'system', priority: 'next', body });
      mark();
      this.save(task.id, all);
      store.emit('ci.told', task.identity, { task: task.id, ...what, msg: id });
    })();
  }

  private async look(task: TaskRow, all: Watches, url: string, check: string | null, age: number): Promise<void> {
    const { store, catalog } = this.hq;
    const start = store.now();
    const w = (all[url] ??= fresh('', start));
    const quiet = w.told != null && !w.waiting;
    let p = await catalog.pr(url, check, quiet ? Math.max(age, QUIET_MS) : age);
    // Kept from before hq read the checks.
    if (!p.error && !p.checks) p = await catalog.pr(url, check, 0);
    let news = observe(w, p, store.now());
    if (!news || !this.ready(task, w)) return;
    // From the cache: the worker may have pushed or merged since.
    if (p.checked_at < start) {
      p = await catalog.pr(url, check, 0);
      news = observe(w, p, store.now());
      if (!news || !this.ready(task, w)) return;
    }
    const mins = Math.round((store.now() - news.at) / 60_000);
    const [repo, n] = [url.split('/').at(-3)!, url.split('/').pop()!];
    const body = ciMessage(news.kind, p, check, mins);
    const { kind, key, at } = news;
    this.tell(task, all, `ci-t${task.id}-${repo}-${n}-${p.head.slice(0, 7)}-${kind}-${at}`, { url, head: p.head, kind }, body, () => {
      if (kind === 'unread') w.unreadTold = true;
      else { w.told = key; w.waiting = false; w.due = null; }
    });
  }

  private idle(task: TaskRow): boolean {
    const s = this.hq.store.db.prepare(`SELECT state, in_turn, last_event_at FROM shifts WHERE identity = ? AND state IN ('starting','live')`)
      .get(task.identity) as { state: string; in_turn: number; last_event_at: number | null } | undefined;
    return !s || (s.state === 'live' && !s.in_turn && this.hq.store.now() - (s.last_event_at ?? 0) >= IDLE_MS);
  }

  /** The task is still this worker's and open, and it is not in the middle of a turn. */
  private ready(task: TaskRow, w: Watch): boolean {
    const t = this.hq.scheduler.task(task.id);
    if (!t || t.identity !== task.identity || !['running', 'resting'].includes(t.state)) return false;
    if (this.hq.scheduler.suspensions.heldFor(task.identity!)) return false;
    return this.idle(task) || (w.due != null && this.hq.store.now() - w.due >= HOLD_MS);
  }
}
