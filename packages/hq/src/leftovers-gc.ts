// What tasks leave on the disk after they close (task 1531). On 07/11 the disk of hq-host reached 99%: lumo's
// .worktrees held 58 worktrees, 52GB. hq's own close (scheduler.closeWorktree, B.5) had worked: of 41 that were removed
// by hand, one was a task's. The rest were worktrees workers opened themselves (standing workers' tamar-*, asaf-*, a task
// that opened ten more, t990-*), which no task row names, so nothing ever closed them. Two copies of hq.db (2.4GB each)
// sat in /tmp too. Now, every hour, for every checkout of every charter on this machine, and on every node that is not
// portable (side directories are left on those servers too, and nothing else collects them):
//   - a worktree in <checkout>/<worktree_dir> that no task holds (a task's own is closed when the task is), that nothing
//     changed for 24 hours and that no process of the same user has as its cwd, is closed like a task's: uncommitted work to
//     refs/company/preserved/<name>, then `git worktree remove` without --force (Workspaces.close). A task holds it by the
//     path on its row, or by its number (t<N>) in the directory's name or in the branch's. One with another worktree or repository inside
//     stays: git ignores it there, so nothing of it would be kept;
//   - one of a repository inside the checkout goes the same way, through that repository, and only when
//     it carries the number of a task that is done;
//   - what is left and should not be (a close that failed, a locked worktree, a directory there that is not a
//     worktree of any repository, a task resting or interrupted with no activity for 7 days) is one message to the
//     automation's owner, again only when that list grows: never a silent leftover;
//   - copies of hq.db made with `company db-copy` (state/db-copies/<identity>/) go when no open task has that identity,
//     or after 48 hours.
// The rule itself is sweepWorktrees: hq runs it here, and workspace-cli.ts (op `sweep`) runs it on a node, with what hq
// knows of the tasks sent along. A node's work stays there: the branch and refs/company/preserved/<name> in its repository.
// The automation is `leftovers-gc` in org.yaml; off, nothing is read and nothing is removed.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Hq } from './hq.ts';
import { HQ_LOCK, readCharter, runGit, type Charter, type Git, type Workspaces } from './workspace.ts';

const LOCAL = 'local'; // nodes.ts LOCAL: not imported, a node's workspace-cli loads this file

export const AUTOMATION = 'leftovers-gc';
/** A worktree nobody holds goes after this long with no change (its top dir, index, HEAD or reflog). */
export const ORPHAN_QUIET_MS = 24 * 3600_000;
/** A task resting or interrupted this long with no change is reported (its worktree is kept: the task may come back). */
export const STALE_TASK_MS = 7 * 24 * 3600_000;
/** A copy of hq.db is kept at most this long, even while its task is open. */
export const DB_COPY_MAX_MS = 48 * 3600_000;
export const DB_COPIES = 'db-copies';
/** This many sweeps of a node failing in a row: its owner hears, once. */
export const NODE_FAILS = 3;
/** nestedGit looks into this many directories of one worktree. */
export const NESTED_DIRS = 20_000;

export interface WorktreeEntry { path: string; branch: string | null; locked: boolean; prunable: boolean }

/** `git worktree list --porcelain` → its linked worktrees (the first block, the main checkout, is left out). */
export function parseWorktreeList(out: string): WorktreeEntry[] {
  const blocks = out.split(/\n\n+/).map((b) => b.trim()).filter(Boolean);
  return blocks.slice(1).map((b) => {
    const lines = b.split('\n');
    const get = (k: string) => lines.find((l) => l === k || l.startsWith(`${k} `));
    const branch = get('branch')?.slice('branch '.length).replace(/^refs\/heads\//, '') ?? null;
    return { path: get('worktree')!.slice('worktree '.length), branch, locked: !!get('locked'), prunable: !!get('prunable') };
  }).filter((w) => !!w.path);
}

/** A linked worktree's directory inside its repository's .git, by its `.git` file; null when it has none. */
function adminDir(path: string): string | null {
  try {
    const m = /^gitdir: (.+)$/m.exec(readFileSync(join(path, '.git'), 'utf8'));
    return m ? resolve(path, m[1]!.trim()) : null;
  } catch { return null; }
}

/** The branch a detached worktree goes back to when its rebase or bisect ends (git lists it with no branch meanwhile). */
export function pausedBranch(path: string): string | null {
  const admin = adminDir(path);
  for (const f of admin ? ['rebase-merge/head-name', 'rebase-apply/head-name', 'BISECT_START'] : []) {
    try { return readFileSync(join(admin!, f), 'utf8').trim().replace(/^refs\/heads\//, ''); } catch { /* not in one */ }
  }
  return null;
}

/**
 * The last change git or a worker made in a worktree: its top dir, its admin dir's index, HEAD and reflog, and `files`
 * (relative): what `git status` shows changed or untracked, and the ignored entries (.env, a local db, node_modules), so
 * an edit deep inside that was never committed counts as activity.
 */
export function lastActivity(path: string, files: string[] = []): number {
  let t = 0;
  const see = (p: string) => { try { t = Math.max(t, lstatSync(p).mtimeMs); } catch { /* not there */ } };
  see(path);
  for (const f of files) see(join(path, f));
  const admin = adminDir(path);
  if (admin) for (const f of ['index', 'HEAD', join('logs', 'HEAD')]) see(join(admin, f));
  return t;
}

/** The cwd of every process we may read: those of the same user. null when /proc does not look like the machine's: not knowing is not "free". */
export function processCwds(proc = '/proc'): string[] | null {
  let pids: string[];
  try { pids = readdirSync(proc).filter((n) => /^\d+$/.test(n)); } catch { return null; }
  if (!pids.includes('1') || pids.length < 20) return null;
  const out: string[] = [];
  for (const pid of pids) { try { out.push(readlinkSync(join(proc, pid, 'cwd'))); } catch { /* gone, or not ours */ } }
  return out;
}

/** `git status --porcelain -z` and `ls-files -z` output → the paths in it (a rename's old path too: it just won't stat). */
export function zPaths(out: string, status: boolean): string[] {
  return out.split('\0').filter(Boolean).map((e) => (status && /^[ MADRCUT?!]{2} /.test(e) ? e.slice(3) : e));
}

const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);

/**
 * The repository a directory is a linked worktree of, as git itself decides it: its `.git` file names an admin dir
 * (`gitdir: …`), and that admin dir's `gitdir` file points back to this very directory. Returns the repository's common
 * dir (`commondir`), or null when the directory is not a linked worktree of any repository (a clone, a plain directory,
 * a `.git` file whose admin dir is gone or belongs to another path). Any repository, not only the checkout's: a library
 * repo's worktree in a project's worktree_dir (a library repo in shop-lib, 19/11) is somebody's.
 */
export function linkedWorktreeRepo(path: string): string | null {
  const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
  try {
    const m = /^gitdir: (.+)$/m.exec(readFileSync(join(path, '.git'), 'utf8'));
    if (!m) return null;
    const admin = resolve(path, m[1]!.trim());
    const back = readFileSync(join(admin, 'gitdir'), 'utf8').trim();
    const self = real(path);
    if (!self || real(dirname(resolve(admin, back))) !== self) return null;
    let common = admin;
    try { common = resolve(admin, readFileSync(join(admin, 'commondir'), 'utf8').trim()); } catch { /* no commondir: the admin dir is the repo */ }
    return real(common);
  } catch { return null; }
}

export interface Problem { kind: 'close_failed' | 'locked' | 'nested' | 'not_worktree' | 'stale_task'; path: string; detail: string }
/** `unpushed`: commits on its HEAD that are on no remote branch (null = not known). They stay on its branch, or in the preserved ref when it had none. */
export interface Removed { path: string; branch: string | null; branchDeleted: boolean; preserved: string | null; ignored: string[]; unpushed: number | null }
/** A worktree that stays, and why (a dry run only). */
export interface Kept { path: string; branch: string | null; why: string }
/** `partial`: cut by its time limit, before the worktree `stoppedAt`. `blind`: no usable /proc, so nothing was removed. */
export interface WorktreeSweep { removed: Removed[]; problems: Problem[]; skipped: string[]; partial: boolean; stoppedAt?: string; blind?: boolean; kept?: Kept[] }
export interface SweepResult extends WorktreeSweep { dbCopies: string[] }

export interface SweepCheckout { path: string; worktreeDir: string; defaultBranch: string }
/** What hq knows of the tasks, as a node needs it: a snapshot of the store. */
export interface TaskFacts {
  now: number;
  /** The machine the sweep runs on, as in tasks.machine (`local` = hq's). */
  machine: string;
  /** The last task number given: one above it is no task's. */
  lastTask: number;
  open: number[];
  /** Ended less than an hour ago: its close may be running right now. */
  justEnded: number[];
  /** Every task row that names a worktree. */
  worktrees: { id: number; state: string; updatedAt: number; path: string; machine: string }[];
}
export interface SweepInput { checkouts: SweepCheckout[]; facts: TaskFacts; dryRun?: boolean; deadlineMs?: number; /** Where the last sweep stopped: this one starts there. */ from?: string }

const hasEnded = (state: string) => state === 'done' || state === 'closed';

/** The task numbers in a worktree's directory name and in its branch: company-t12-fix → 12, t34-release → 34, fix/company-t56 → 56. */
export function taskNumbers(...names: (string | null | undefined)[]): number[] {
  return [...new Set(names.flatMap((n) => [...(n ?? '').matchAll(/(?<=^|[-_/])t(\d+)(?=$|[-_/])/g)].map((m) => Number(m[1]))))];
}

/** What changed in a worktree that git keeps no time of: dirty and untracked files, and the ignored entries. */
async function touched(git: Git, path: string): Promise<string[]> {
  // GIT_OPTIONAL_LOCKS=0: no index refresh, or this very look would write the index and count as activity.
  const status = await git(path, ['status', '--porcelain', '-z', '--untracked-files=all'], { GIT_OPTIONAL_LOCKS: '0' }).catch(() => '');
  const ignored = await git(path, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).catch(() => '');
  return [...zPaths(status, true), ...zPaths(ignored, false)];
}

/**
 * A git repository or worktree in what git does not track in a worktree, ignored or not: close() keeps none of it.
 * node_modules is passed over (packages, and too many). Past NESTED_DIRS the answer is the worktree itself: not known.
 */
async function nestedGit(git: Git, path: string): Promise<string | null> {
  const others = await git(path, ['ls-files', '-z', '--others', '--directory']).catch(() => null);
  if (others == null) return path;
  const dirs = zPaths(others, false).filter((p) => p.endsWith('/')).map((p) => join(path, p.slice(0, -1)));
  for (let i = 0; i < dirs.length; i++) {
    if (i >= NESTED_DIRS) return path;
    if (basename(dirs[i]!) === 'node_modules') continue;
    const entries = await readdir(dirs[i]!, { withFileTypes: true }).catch(() => []);
    const names = new Set(entries.map((e) => e.name));
    if (names.has('.git') || ['HEAD', 'objects', 'refs'].every((n) => names.has(n))) return dirs[i]!; // the second: a bare one
    for (const e of entries) if (e.isDirectory()) dirs.push(join(dirs[i]!, e.name));
  }
  return null;
}

/** The same list, from `i` on and then round to its start. */
const startAt = <T>(list: T[], i: number): T[] => (i > 0 ? [...list.slice(i), ...list.slice(0, i)] : list);

/**
 * One machine's worktrees, against hq's tasks. A dry run changes nothing: `removed` is what would go, `kept` what stays
 * and why. Past `deadlineMs` it starts nothing new (`partial`): on a node nobody is left to stop it once ssh gave up.
 * `freshFacts` is read again right before each removal. A node has only the facts it was sent: the side worktree of a
 * task reopened after that can still be closed until the sweep ends, with its work kept as always.
 */
export async function sweepWorktrees(input: SweepInput, deps: { git: Git; workspaces: Pick<Workspaces, 'close' | 'lockReason'>; cwds: () => string[] | null; freshFacts?: () => TaskFacts }): Promise<WorktreeSweep> {
  const { git, workspaces } = deps;
  const { facts, dryRun = false } = input;
  const { now } = facts;
  const res: WorktreeSweep = { removed: [], problems: [], skipped: [], partial: false, ...(dryRun ? { kept: [] } : {}) };
  const until = input.deadlineMs ? Date.now() + input.deadlineMs : Infinity;
  if (!deps.cwds()) { res.blind = true; res.skipped.push('אין /proc של המכונה: לא ידוע מי עובד באיזה worktree, לא הוסר כלום'); }
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const justEnded = new Set(facts.justEnded);
  // Every task's worktree, as the disk sees it (a stored path through a symlink is the same tree).
  const byPath = (f: TaskFacts) => {
    const rows = new Map<string, TaskFacts['worktrees']>();
    for (const t of f.worktrees) rows.set(real(t.path), [...(rows.get(real(t.path)) ?? []), t]);
    return rows;
  };
  const atStart = { open: new Set(facts.open), rows: byPath(facts) };

  /** One linked worktree. `inner`: of a repository inside the checkout, not of the checkout itself. */
  const one = async (w: WorktreeEntry, defaultBranch: string, inner: boolean, linked: WorktreeEntry[]) => {
    const keep = (why: string) => { res.kept?.push({ path: w.path, branch: w.branch, why }); };
    const self = real(w.path);
    const mine = atStart.rows.get(self) ?? [];
    const quiet = async (files: boolean) => now - lastActivity(w.path, files ? await touched(git, w.path) : []) >= ORPHAN_QUIET_MS;
    const holder = mine.find((t) => !hasEnded(t.state));
    if (holder) {
      if (holder.machine === facts.machine && ['resting', 'interrupted'].includes(holder.state) && now - holder.updatedAt >= STALE_TASK_MS && await quiet(false)) {
        res.problems.push({ kind: 'stale_task', path: w.path, detail: `משימה #${holder.id} ב-${holder.state} ${Math.floor((now - holder.updatedAt) / 86_400_000)} ימים: ה-worktree נשמר עד שהיא נסגרת` });
      }
      return keep(`משימה #${holder.id} פתוחה (${holder.state})`);
    }
    // A done task's worktree is the scheduler's to close (retryCloses, every 10 minutes): here it is only reported
    // when that keeps failing, so the two never close the same tree side by side.
    const ended = mine.find((t) => t.machine === facts.machine);
    if (ended) {
      if (now - ended.updatedAt >= 3600_000) res.problems.push({ kind: 'close_failed', path: w.path, detail: `משימה #${ended.id} נסגרה ו-hq לא מצליח להסיר (האירוע \`task.worktree_close_failed\`)` });
      return keep(`משימה #${ended.id} נסגרה, והסגירה שלה מסירה אותו`);
    }
    // A task that opened one more worktree by hand (company-t12-fix, or a directory `release` on the branch
    // t12-release; often in another checkout): kept while that task is open.
    const ns = taskNumbers(basename(w.path), w.branch ?? pausedBranch(w.path));
    const heldBy = ({ open, rows }: typeof atStart): string | null => {
      const owner = ns.find((n) => open.has(n)) ?? rows.get(self)?.find((t) => !hasEnded(t.state))?.id;
      if (owner) return `תיקייה צדדית של משימה #${owner}, שפתוחה`;
      const inside = [...rows].find(([p, ts]) => p !== self && under(p, self) && ts.some((t) => !hasEnded(t.state)));
      return inside ? `ה-worktree של משימה #${inside[1][0]!.id} בתוכו` : null;
    };
    const held = heldBy(atStart);
    if (held) return keep(held);
    if (inner && !(ns.length && ns.every((n) => n > 0 && n <= facts.lastTask))) return keep('של מאגר פנימי, בלי מספר של משימה שהסתיימה');
    // hq's own lock (HQ_LOCK) on a tree no task holds: close() lifts it like any. One a person put stays.
    if (w.locked && workspaces.lockReason(w.path) !== HQ_LOCK) { res.problems.push({ kind: 'locked', path: w.path, detail: 'נעול (`git worktree lock`): לא מסירים' }); return keep('נעול ביד'); }
    if (!(await quiet(true))) return keep('השתנה ב-24 השעות האחרונות');
    const nested = linked.find((l) => real(l.path) !== self && under(real(l.path), self))?.path ?? await nestedGit(git, w.path);
    if (nested) {
      const detail = nested === w.path ? 'לא ידוע אם יש בו מאגר git אחר (יותר מדי תיקיות לבדיקה): לא מסירים' : `יש בו מאגר או worktree אחר, \`${nested}\`, שההסרה לא הייתה שומרת`;
      res.problems.push({ kind: 'nested', path: w.path, detail });
      return keep(detail);
    }
    const unpushed = await git(w.path, ['rev-list', '--count', 'HEAD', '--not', '--remotes']).then((o) => Number(o.trim()), () => null);
    // Who works where, read now and not once per sweep: a sweep takes minutes, and a process may have come in meanwhile.
    const cwds = deps.cwds();
    if (!cwds) return keep('לא ידוע מי עובד בו');
    if (cwds.some((d) => under(d, self) || under(d, w.path))) return keep('תהליך עובד בו');
    // And so for the tasks: one may have been opened again since the sweep began.
    const fresh = deps.freshFacts?.();
    const heldNow = fresh && heldBy({ open: new Set(fresh.open), rows: byPath(fresh) });
    if (heldNow) return keep(heldNow);
    // A worker's own branch is never deleted here, even with nothing beyond main: only company-*,
    // and none of an inner repository, whose default branch no charter names.
    const keepBranch = inner || !w.branch?.startsWith('company-');
    if (dryRun) {
      const dirty = await git(w.path, ['status', '--porcelain', '--untracked-files=all'], { GIT_OPTIONAL_LOCKS: '0' }).then((o) => !!o.trim(), () => false);
      const ignored = await git(w.path, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).then((o) => zPaths(o, false), () => []);
      res.removed.push({ path: w.path, branch: w.branch, branchDeleted: false, preserved: dirty ? `refs/company/preserved/${basename(w.path)}` : null, ignored, unpushed });
      return;
    }
    const r = await workspaces.close(w.path, defaultBranch, keepBranch);
    if (r.removed) res.removed.push({ path: w.path, branch: w.branch, branchDeleted: r.branchDeleted, preserved: r.preserved, ignored: r.ignored, unpushed });
    else if (r.error !== 'missing') res.problems.push({ kind: 'close_failed', path: w.path, detail: (r.error ?? '').slice(0, 300) });
  };

  const late = (at: string) => {
    if (Date.now() < until) return false;
    if (!res.partial) { res.stoppedAt = at; res.skipped.push('נגמר הזמן של הסריקה: השאר בסריקה הבאה'); }
    return (res.partial = true);
  };
  const seen = new Set<string>();
  const first = input.checkouts.findIndex((c) => input.from && under(input.from, join(c.path, c.worktreeDir)));
  for (const c of startAt(input.checkouts, first)) {
    const wtDir = join(c.path, c.worktreeDir);
    if (seen.has(wtDir) || !existsSync(join(c.path, '.git')) || !existsSync(wtDir)) continue;
    seen.add(wtDir);
    if (late(wtDir)) break;
    let list: WorktreeEntry[];
    try {
      if (!dryRun) await git(c.path, ['worktree', 'prune']); // records of directories that are gone
      list = parseWorktreeList(await git(c.path, ['worktree', 'list', '--porcelain']));
    } catch (e) { res.skipped.push(`${c.path}: ${(e as Error).message.slice(0, 200)}`); continue; }
    const mine = list.filter((w) => dirname(real(w.path)) === real(wtDir) && existsSync(w.path));
    const known = new Set(mine.map((w) => real(w.path)));
    const strays: string[] = [];
    const inner: WorktreeEntry[] = [];
    for (const name of readdirSync(wtDir)) {
      const p = join(wtDir, name);
      let st; try { st = lstatSync(p); } catch { continue; }
      if (!st.isDirectory() || known.has(real(p))) continue;
      const repo = linkedWorktreeRepo(p);
      if (repo) {
        // A linked worktree of another repository is that repository's, not a leftover of this checkout. One of a
        // repository inside the checkout is a task's side directory like any.
        if (isInnerRepo(repo, real(c.path), real(wtDir))) {
          const branch = await git(p, ['rev-parse', '--abbrev-ref', 'HEAD']).then((o) => o.trim(), () => 'HEAD');
          inner.push({ path: p, branch: branch === 'HEAD' ? null : branch, locked: workspaces.lockReason(p) != null, prunable: false });
        } else res.kept?.push({ path: p, branch: null, why: `worktree של מאגר אחר (\`${dirname(repo)}\`)` });
        continue;
      }
      if (taskNumbers(name).some((n) => justEnded.has(n))) continue;
      strays.push(p);
    }
    const all = [...mine, ...inner];
    const at = (w: WorktreeEntry) => join(wtDir, basename(w.path));
    for (const w of startAt(all, all.findIndex((x) => at(x) === input.from))) {
      if (late(at(w))) break;
      await one(w, c.defaultBranch, inner.includes(w), list);
    }
    // Looked at again after the closes above: a directory a close removed meanwhile is not a leftover.
    for (const p of strays) {
      if (!existsSync(p) || linkedWorktreeRepo(p)) continue;
      res.problems.push({ kind: 'not_worktree', path: p, detail: 'תיקייה ב-worktree_dir שאינה worktree של אף repo (clone נפרד? משהו שנשאר מהסרה ידנית?)' });
    }
  }
  return res;
}

/**
 * Whether a repository (its common dir) is one with a `.git` directory of its own inside the checkout, outside its
 * worktree_dir. A submodule's (…/.git/modules/x) is not: `git worktree remove` has no directory of its own to run in there.
 */
function isInnerRepo(common: string, checkout: string, wtDir: string): boolean {
  const repo = dirname(common);
  return basename(common) === '.git' && repo !== checkout && under(repo, checkout) && !under(repo, wtDir);
}

export class LeftoversGc {
  private hq: Hq;
  /** Replaced in tests. */
  git: Git = runGit;
  cwds: () => string[] | null = () => processCwds();
  host = hostname();
  constructor(hq: Hq) { this.hq = hq; }

  /** The identity whose org.yaml automations hold `leftovers-gc`; null = no such automation. */
  owner(): string | null {
    const r = this.hq.store.db.prepare(`SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1`).get(`%/${AUTOMATION}`) as { key: string } | undefined;
    return r ? r.key.slice(0, -(AUTOMATION.length + 1)) : null;
  }

  enabled(): boolean {
    const o = this.owner();
    return !!o && this.hq.store.toggle(`${o}/${AUTOMATION}`);
  }

  /** This machine's: a charter may name another `machine` for its standing workers. A node takes any project's tasks (allCharters). */
  private charters(): Charter[] {
    return this.allCharters().filter((c) => !c.machine || c.machine === this.host);
  }

  private allCharters(): Charter[] {
    const dir = join(this.hq.cfg.companyDir, 'projects');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
      .map((f) => readCharter(this.hq.cfg.companyDir, f.slice(0, -3)))
      .filter((c): c is Charter => !!c && c.status !== 'invalid');
  }

  private get workspaces(): Workspaces { return this.hq.scheduler.workspaces; }

  private running: Promise<SweepResult | null> | null = null;

  /** One sweep at a time (the hourly timer and disk-watch at 85% may meet): a second caller gets the running one. */
  sweep(): Promise<SweepResult | null> {
    if (this.running) return this.running;
    this.running = this.sweepOnce().finally(() => { this.running = null; });
    return this.running;
  }

  /** The checkouts of these charters, each worktree_dir once. */
  private checkoutsOf(charters: Charter[]): SweepCheckout[] {
    return charters.flatMap((ch) => ch.checkouts.map((c) => ({ path: c.path, worktreeDir: ch.worktreeDir, defaultBranch: c.defaultBranch })));
  }

  /** What the sweep of a machine needs to know of the tasks. */
  facts(machine: string): TaskFacts {
    const { db } = this.hq.store;
    const now = this.hq.store.now();
    const ids = (sql: string, ...a: number[]) => (db.prepare(sql).all(...a) as { id: number }[]).map((r) => r.id);
    return {
      now, machine,
      lastTask: (db.prepare(`SELECT COALESCE(MAX(id), 0) n FROM tasks`).get() as { n: number }).n,
      open: ids(`SELECT id FROM tasks WHERE state NOT IN ('done','closed')`),
      justEnded: ids(`SELECT id FROM tasks WHERE state IN ('done','closed') AND updated_at > ?`, now - 3600_000),
      worktrees: db.prepare(`SELECT id, state, updated_at AS updatedAt, worktree AS path, COALESCE(machine, '${LOCAL}') AS machine
        FROM tasks WHERE worktree IS NOT NULL ORDER BY id DESC`).all() as TaskFacts['worktrees'],
    };
  }

  /** The empty directories that finished workers' conversations run in on a machine (shifts.ts `chat`): each goes when its conversation ends. */
  private chatDirs(machine: string): string[] {
    return this.hq.shifts.active().flatMap((s) => (s.kind === 'chat' && s.machine === machine && s.cwd ? [s.cwd] : []));
  }

  /** A conversation's directory is no leftover, also when it started or ended while the sweep ran. */
  private withoutChats<T extends WorktreeSweep>(machine: string, before: string[], res: T): T {
    const chats = new Set([...before, ...this.chatDirs(machine)]);
    return { ...res, problems: res.problems.filter((p) => p.kind !== 'not_worktree' || !chats.has(p.path)) };
  }

  private async sweepOnce(): Promise<SweepResult | null> {
    if (!this.enabled()) return null;
    const facts = this.facts(LOCAL);
    const chats = this.chatDirs(LOCAL);
    const swept = await sweepWorktrees({ checkouts: this.checkoutsOf(this.charters()), facts }, { git: this.git, workspaces: this.workspaces, cwds: () => this.cwds(), freshFacts: () => this.facts(LOCAL) });
    const res: SweepResult = { ...this.withoutChats(LOCAL, chats, swept), dbCopies: this.sweepDbCopies(facts.now) };
    this.hq.store.emit('leftovers.swept', null, res);
    this.report(LOCAL, res);
    return res;
  }

  private nodeRunning = new Map<string, Promise<WorktreeSweep | null>>();

  /**
   * The same rule on every node that is not portable, side by side: the walk, git and /proc run there, in a process of its own
   * with a time limit, never on hq's loop. A node that is down is passed by (its poll reports it), one that fails is an
   * event, and neither holds up the others.
   */
  async sweepNodes(): Promise<void> {
    await Promise.all((this.hq.scheduler.nodes?.list ?? []).map((n) => this.sweepNode(n.def.name)));
  }

  /** One node, one sweep at a time. Never throws. Not a portable one: on a person's laptop a worktree may be that person's own. */
  sweepNode(name: string): Promise<WorktreeSweep | null> {
    const node = this.hq.scheduler.nodes?.get(name);
    if (!node || node.def.portable || node.status?.up === false || !this.enabled()) return Promise.resolve(null);
    const running = this.nodeRunning.get(name);
    if (running) return running;
    const run = (async () => {
      try {
        const chats = this.chatDirs(name);
        const swept = await this.hq.scheduler.workspacesFor(name).sweep?.({ checkouts: this.checkoutsOf(this.allCharters()), facts: this.facts(name), from: this.hq.store.getMeta(`leftovers_gc.from.${name}`) || undefined });
        if (!swept) return null;
        const res = this.withoutChats(name, chats, swept);
        this.hq.store.emit('leftovers.swept', null, { machine: name, ...res });
        this.hq.store.setMeta(`leftovers_gc.from.${name}`, res.stoppedAt ?? '');
        if (res.blind) this.nodeFailed(name, 'no usable /proc there: who works where is not known, so nothing is removed');
        else this.hq.store.setMeta(`leftovers_gc.failed.${name}`, '0');
        this.report(name, res);
        return res;
      } catch (e) {
        if ((e as Error).name !== 'NodeUnreachable') this.nodeFailed(name, (e as Error).message.slice(0, 300));
        return null;
      }
    })().finally(() => this.nodeRunning.delete(name));
    this.nodeRunning.set(name, run);
    return run;
  }

  /**
   * Counted here and not by error-watch: it looks for a burst within minutes, and a sweep fails once an hour. The owner
   * hears once, when NODE_FAILS in a row failed; a sweep that works starts the count again.
   */
  private nodeFailed(name: string, error: string): void {
    const { store } = this.hq;
    const n = Number(store.getMeta(`leftovers_gc.failed.${name}`) ?? 0) + 1;
    store.setMeta(`leftovers_gc.failed.${name}`, String(n));
    store.emit('leftovers.node_failed', null, { machine: name, error, inARow: n });
    const owner = this.owner();
    if (n !== NODE_FAILS || !owner) return;
    this.hq.mailbox.tell({ msg_id: `leftovers-gc-failed-${name}-${store.now()}`, from: 'hq', to: owner, priority: 'next',
      body: `ניקוי תיקיות העבודה ב-\`${name}\` נכשל ${n} פעמים ברצף, ותיקיות של משימות סגורות נשארות שם על הדיסק. השגיאה האחרונה: ${error}\nהסריקה ממשיכה לנסות. הודעה נוספת תגיע רק אם היא תצליח ואז תיכשל שוב ${NODE_FAILS} פעמים.` });
  }

  /** state/db-copies/<identity>/: gone when no open task has that identity (and it is quiet for an hour), or after 48h. */
  private sweepDbCopies(now: number): string[] {
    const root = join(this.hq.cfg.stateDir, DB_COPIES);
    if (!existsSync(root)) return [];
    const open = this.hq.store.db.prepare(`SELECT 1 FROM tasks WHERE identity = ? AND state != 'done' LIMIT 1`);
    const removed: string[] = [];
    for (const who of readdirSync(root)) {
      const dir = join(root, who);
      let files: string[]; try { files = readdirSync(dir); } catch { continue; }
      for (const f of files) {
        const p = join(dir, f);
        let st; try { st = lstatSync(p); } catch { continue; }
        const age = now - st.mtimeMs;
        if (age < DB_COPY_MAX_MS && (open.get(who) || age < 3600_000)) continue;
        try { rmSync(p, { recursive: true, force: true }); removed.push(`${who}/${f}`); }
        catch (e) { this.hq.store.emit('leftovers.db_copy_failed', null, { path: p, error: (e as Error).message.slice(0, 200) }); }
      }
      try { if (!readdirSync(dir).length) rmSync(dir, { recursive: true }); } catch { /* gone meanwhile */ }
    }
    return removed;
  }

  /**
   * One message to the owner when worktrees were removed (where the work went, what went unsaved) or a leftover is new
   * since the last report; the leftovers list is the whole current one. Each machine has its own list and its own message.
   */
  private report(machine: string, { problems, removed, partial }: WorktreeSweep): void {
    const key = (p: Problem) => `${p.kind}:${p.path}`;
    const meta = machine === LOCAL ? 'leftovers_gc.reported' : `leftovers_gc.reported.${machine}`;
    const before = new Set(JSON.parse(this.hq.store.getMeta(meta) ?? '[]') as string[]);
    // A sweep cut by its time limit did not see everything: what it did not reach is not gone.
    this.hq.store.setMeta(meta, JSON.stringify([...new Set([...(partial ? before : []), ...problems.map(key)])]));
    const owner = this.owner();
    const fresh = problems.some((p) => !before.has(key(p)));
    if (!owner || (!fresh && !removed.length)) return;
    const label: Record<Problem['kind'], string> = { close_failed: 'לא הוסר', locked: 'נעול', nested: 'מאגר בפנים', not_worktree: 'לא worktree', stale_task: 'משימה תקועה' };
    const list = createHash('sha1').update([machine, ...problems.map(key), ...removed.map((r) => r.path)].join('\n')).digest('hex').slice(0, 10);
    const gone = removed.slice(0, 30).map((r) => `- \`${r.path}\` · ענף ${!r.branch ? 'אין (detached)' : r.branchDeleted ? `\`${r.branch}\` נמחק (לא היה בו commit מעבר לענף הראשי)` : `\`${r.branch}\` נשאר${r.unpushed ? ` (${r.unpushed} commits שלא ב-origin)` : ''}`}`
      + `${r.preserved ? ` · עבודה שלא קומטה ב-\`${r.preserved}\`` : ''}${r.ignored.length ? ` · נמחקו בלי שמירה (ignored): ${r.ignored.slice(0, 5).map((f) => `\`${f}\``).join(', ')}${r.ignored.length > 5 ? ` ועוד ${r.ignored.length - 5}` : ''}` : ''}`);
    const there = machine === LOCAL ? '' : ` ב-\`${machine}\``;
    this.hq.mailbox.tell({ msg_id: `leftovers-gc-${this.hq.store.now()}-${list}`, from: 'hq', to: owner, priority: 'next', body: [
      removed.length ? `הוסרו${there} ${removed.length} worktrees שאף משימה לא החזיקה ולא השתנו 24 שעות. אם מישהו עוד צריך אחד מהם: \`git worktree add <נתיב> <ענף>\`, ואת מה שלא קומט מחזירים מה-ref.${there ? ` הענפים וה-refs נשארו שם, במאגר${there}, ולא הועתקו לכאן.` : ''}` : '',
      ...gone,
      removed.length > 30 ? `ועוד ${removed.length - 30}.` : '',
      problems.length ? `${removed.length ? '\n' : ''}שאריות${there} של משימות שהאיסוף לא מסיר לבד, ותופסות מקום בדיסק. צריך להחליט עליהן (לסגור את המשימה, להסיר ביד אחרי שמירה, או להשאיר):` : '',
      ...problems.slice(0, 30).map((p) => `- ${label[p.kind]} · \`${p.path}\` · ${p.detail}`),
      problems.length > 30 ? `ועוד ${problems.length - 30}.` : '',
      problems.length ? 'על הרשימה הזו הודעה חדשה תגיע רק כשיתווסף לה משהו.' : '',
    ].filter(Boolean).join('\n') });
  }
}
