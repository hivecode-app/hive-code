// Task 1476: "מחכה לפריסה" clears by what production runs, not by who remembered to say so. A charter's `live:` names
// each part of the project that runs in production and a command that prints the commit(s) it runs (LivePart). hq
// reads them every LIVE_EVERY_MS (30 minutes: a round of ssh and GitHub calls takes minutes), keeps the answer in live_parts, and clears `deploy` on every task whose merged PR is
// in every part it needs: the PR's merge commit is an ancestor of each commit that part runs (GitHub's compare), or a
// commit with the same patch-id is, or commits whose messages name it and that change all its files the part runs,
// when production runs a hotfix branch that carries the PR as a copy (containsOrPicked). A part marked `each` prints every commit production carries, and the PR's merge
// commit has to be one of them (LivePart).
//
// Before this, only a deploy report naming a task or its PR cleared it (awaiting.deployed). Six of the seven projects
// that had tasks waiting never reported (their deploys are a kubectl, a GitOps promote, a store release), and the
// reports that came named some of what they shipped. A report still clears what it names; this clears the rest.
//
// What stays: a PR not merged, a part whose command failed or printed nothing (unknown is not live), a PR that needs
// a part that doesn't run it yet (a canary, a component not redeployed), a PR whose files match no part (hq can't tell
// what would deploy it, and no `sha: none` part says nothing does), a task with no PR or with a PR whose repo isn't known, and a project with no `live:`.
//
// A part no command can read (a store release) is `sha: report`: it runs what the last deploy report with `target` =
// its name said (POST /api/deploys), so a PR that also changes the app waits for the release, not only for the server.
//
// Task 1961: a file written after the build (tiki-bot-go's user-flow-worker/release-*.json, the record of the release
// itself) is never in the image that runs, so a PR of only such files waited for ever. `paths` takes `!` entries for
// them (`'!user-flow-worker/release-*.json'`, quoted: a bare `!` is a YAML tag): the part sets that file aside (partFile). A PR whose every file is set
// aside has nothing to deploy and is live once merged; a PR that also changes code still waits for the part.
//
// Task 3020: a `!` entry only sets aside a file some part's paths already reach, so a charter could not say "these
// paths are tooling, nothing deploys them" (lumo's scripts/, docs/, .github/), and a PR of only such files stayed
// `no-part` for ever (lumo-app #5889). A part with `sha: none` names them: it runs nothing and is never read, and a
// file it takes counts as set aside (asideFor). So a PR of only such files (or of those and `!` files) is live once
// merged, a PR that also changes a part's code waits for that part, and a file in no part and no `none` stays `no-part`.
import { execFile } from './spawner.ts';
import { homedir } from 'node:os';
import type { AwaitingBoard } from './awaiting.ts';
import type { Store } from './store.ts';
import type { LivePart } from './workspace.ts';

export const LIVE_EVERY_MS = 30 * 60_000;
/** One part's command: an ssh to a cluster and a kubectl, at most. */
const CMD_TIMEOUT_MS = 90_000;

/** What hq needs from GitHub, one call each (tests replace it). */
export interface LiveGit {
  /** A PR: merged or not, its merge commit, and the files it changed. */
  pr(repo: string, n: string): Promise<{ merged: boolean; sha: string | null; files: string[] }>;
  /** Is `ancestor` in the history of `tip` (or the same commit), or carried there as a copy of its change to `files`
   * (the PR's files the part runs: containsOrPicked)? */
  contains(repo: string, ancestor: string, tip: string, files: string[]): Promise<boolean>;
}

/** Runs a part's command; its stdout, or throws. */
export type LiveRun = (cmd: string) => Promise<string>;

export type LiveVerdict =
  // aside: the PR touched only files its parts set aside (`!` in paths), so there was nothing to deploy.
  | { id: number; live: true; parts: string[]; aside?: true }
  | { id: number; live: false; why: 'no-pr' | 'no-repo' | 'not-merged' | 'no-part' | 'unknown' | 'behind' | 'error'; parts?: string[]; detail?: string };

/** Every commit-looking word a command printed (7 to 40 hex), in order, once each. */
export function shasOf(out: string): string[] {
  // At least one letter: a 7+ digit number (a timestamp, a build number) is not a commit.
  return [...new Set([...out.matchAll(/\b(?=[0-9]*[a-f])[0-9a-f]{7,40}\b/g)].map((m) => m[0]))];
}

/** Does a `paths` entry take this file: the path itself or anything under it, and `*` is any run of characters
 * inside one path component (`release-*.json`), never a `/`. Not a full glob: no `**`, `?` or braces. */
export function pathMatches(entry: string, file: string): boolean {
  const x = entry.replace(/\/+$/, '');
  if (!x.includes('*')) return file === x || file.startsWith(`${x}/`);
  const re = x.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
  return new RegExp(`^${re}(?:/.*)?$`).test(file);
}

/** How one part sees a file: `take` = it deploys it; `aside` = its paths reach it but a `!` entry takes it out (a file
 * written after the build, like a release record: the image never carries its commit); `none` = not its file. A part
 * whose paths are only `!` entries takes every other file, as a part with no paths takes every file. */
export function partFile(p: LivePart, file: string): 'take' | 'aside' | 'none' {
  const pos = (p.paths ?? []).filter((x) => !x.startsWith('!'));
  const neg = (p.paths ?? []).filter((x) => x.startsWith('!')).map((x) => x.slice(1));
  if (pos.length && !pos.some((x) => pathMatches(x, file))) return 'none';
  return neg.some((x) => pathMatches(x, file)) ? 'aside' : 'take';
}

/** The parts of `repo` a PR with these files needs: each part that runs something (not `sha: none`) and takes one of its files (partFile). */
export function partsFor(parts: LivePart[], repo: string, files: string[]): LivePart[] {
  return parts.filter((p) => !p.none && p.repo.toLowerCase() === repo.toLowerCase() && files.some((f) => partFile(p, f) === 'take'));
}

/** Does this part say the file is never deployed: a `!` entry of a part, or a file a `sha: none` part takes. A `!`
 * inside a `sha: none` part takes that file back out of the tooling: unless another part takes it, it stays `no-part`. */
const asideIn = (p: LivePart, file: string): boolean => partFile(p, file) === (p.none ? 'take' : 'aside');

/** The parts that set aside every file of a PR no part takes (none of its files is any part's to deploy): the PR has nothing to deploy, so it is live once merged.
 * Empty when some file is no part's at all (docs/ in a charter with no `sha: none` part for it): that PR stays, as before, since hq can't tell what deploys it. */
export function asideFor(parts: LivePart[], repo: string, files: string[]): LivePart[] {
  const mine = parts.filter((p) => p.repo.toLowerCase() === repo.toLowerCase());
  if (!files.length || partsFor(mine, repo, files).length || !files.every((f) => mine.some((p) => asideIn(p, f)))) return [];
  return mine.filter((p) => files.some((f) => asideIn(p, f)));
}

const run = (cmd: string, args: string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<string> => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, cwd: homedir(), env },
    (err, out, stderr) => (err ? reject(new Error((String(stderr) || err.message).trim().slice(0, 300))) : resolve(String(out)))));

/** A part's command, from $HOME, with COMPANY_DIR = the company's `company/` (its scripts live in company/live/). */
export const shellRun = (companyDir: string): LiveRun => (cmd) => run('bash', ['-c', cmd], CMD_TIMEOUT_MS, { ...process.env, COMPANY_DIR: companyDir });

/** The GitHub reads `contains` makes (tests replace them). */
export interface CompareApi {
  /** compare base...head: its status, and the non-merge commits head has past the merge base, with their messages. */
  compare(repo: string, base: string, head: string): Promise<{ status: string; ahead: { sha: string; message: string }[] }>;
  /** `git patch-id --stable` of one commit's change, or null when it has none (an empty commit). */
  patchId(repo: string, sha: string): Promise<string | null>;
  /** The files one commit changed. */
  files(repo: string, sha: string): Promise<string[]>;
}

/** Is `ancestor` in `tip`, by history or as a copy? A production branch cut for a hotfix (lumo's prod-hotfix, the
 * fork's hotfix-*) carries a PR as a copy of its commit, never as the commit itself, so ancestry alone leaves that PR
 * waiting for ever. Two signs that commits past the merge base are such a copy:
 * - one has the same patch-id: the change without line numbers or whitespace (a clean cherry-pick);
 * - the ones whose message names the ancestor's sha (all of it, or a prefix of 7 or more), as `git cherry-pick -x`
 *   writes it ("cherry picked from commit <sha>") or a person does, change between them every file in `files` (the
 *   PR's files this part runs). Task 2038: a copy whose change differs, so its patch-id does: lumo-tinode's 1053d5a8
 *   re-split #434 for the hotfix line ("Same content as #434 (eb4e9531)"), and promote-prod's pick mode lands only
 *   deploy/ of a PR ("prod hotfix: deploy/ of <sha> (#N)"). The files are what keeps a partial copy out: lumo's
 *   8d271b91 names #4861 and #4878 but took one file of each ("traefik-config.yaml of <sha>"), and their other files
 *   are not in prod. A revert ("Revert …", "This reverts commit <sha>") names the sha too, and is no copy: it doesn't
 *   count, and it doesn't undo another sign either (hq reads what production carries, not what it took back). A
 *   known gap: any other mention ("follow-up to <sha>") that changes the same files counts too; the files make it rare.
 * The PR number ("(#N)") is not a sign: a squash title carries its own number, and text may cite any other PR's. A
 * copy that neither names the sha with all its files nor has the same change stays not-contained: hq can't tell. */
export async function containsOrPicked(api: CompareApi, repo: string, ancestor: string, tip: string, files: string[]): Promise<boolean> {
  const { status, ahead } = await api.compare(repo, ancestor, tip);
  // "ahead" = tip has ancestor in its history; "identical" = the same commit. "diverged" = a branch of its own.
  if (status === 'ahead' || status === 'identical') return true;
  if (status !== 'diverged' || !ahead.length) return false;
  const naming = ahead.filter((c) => namesCommit(c.message, ancestor));
  if (naming.length && files.length) {
    const copied = new Set<string>();
    for (const c of naming) for (const f of await api.files(repo, c.sha)) copied.add(f);
    if (files.every((f) => copied.has(f))) return true;
  }
  const want = await api.patchId(repo, ancestor);
  if (!want) return false;
  for (const c of ahead) if (await api.patchId(repo, c.sha) === want) return true;
  return false;
}

/** Does a commit message name `sha` (a prefix of 7+ hex, as its own word), outside a revert? */
export function namesCommit(message: string, sha: string): boolean {
  const full = sha.toLowerCase();
  if (/^revert\b/i.test(message.trimStart()) || /this reverts commit/i.test(message)) return false;
  for (const m of message.matchAll(/(?<![0-9a-z])[0-9a-f]{7,40}(?![0-9a-z])/gi)) if (full.startsWith(m[0].toLowerCase())) return true;
  return false;
}

const patchIdOf = (diff: string): Promise<string | null> => new Promise((resolve, reject) => {
  execFile('git', ['patch-id', '--stable'], { timeout: 30_000, maxBuffer: 1024 * 1024, cwd: homedir(), input: diff },
    (err, out) => (err ? reject(err) : resolve(String(out).split(/\s/)[0] || null)));
});

/** Over `gh` (hq's own login). A commit's patch-id and files never change: kept per repo and sha. */
const ids = new Map<string, string | null>();
const changed = new Map<string, string[]>();
export const ghCompare: CompareApi = {
  async compare(repo, base, head) {
    // --paginate: a branch more than 250 commits past its base still lists them all (one JSON per page).
    const out = await run('gh', ['api', '--paginate', `repos/${repo}/compare/${base}...${head}?per_page=100`,
      '--jq', '{status, ahead: [.commits[] | select((.parents | length) == 1) | {sha, message: .commit.message}]}'], 60_000);
    const pages = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { status: string; ahead: { sha: string; message: string }[] });
    return { status: pages[0]?.status ?? '', ahead: pages.flatMap((p) => p.ahead) };
  },
  async patchId(repo, sha) {
    const k = `${repo}:${sha}`;
    if (!ids.has(k)) ids.set(k, await patchIdOf(await run('gh', ['api', '-H', 'Accept: application/vnd.github.diff', `repos/${repo}/commits/${sha}`], 60_000)));
    return ids.get(k)!;
  },
  async files(repo, sha) {
    // --paginate: a commit lists 300 files a page.
    const k = `${repo}:${sha}`;
    if (!changed.has(k)) changed.set(k, (await run('gh', ['api', '--paginate', `repos/${repo}/commits/${sha}`, '--jq', '.files[].filename'], 60_000)).split('\n').filter(Boolean));
    return changed.get(k)!;
  },
};

/** GitHub through `gh` (hq's own login). Merged PRs and ancestry never change, so callers may cache them. */
export const ghLiveGit: LiveGit = {
  async pr(repo, n) {
    const head = JSON.parse(await run('gh', ['api', `repos/${repo}/pulls/${n}`, '--jq', '{merged: .merged, sha: .merge_commit_sha}'], 30_000)) as { merged: boolean; sha: string | null };
    if (!head.merged) return { merged: false, sha: null, files: [] };
    const files = (await run('gh', ['api', '--paginate', `repos/${repo}/pulls/${n}/files?per_page=100`, '--jq', '.[].filename'], 60_000)).split('\n').filter(Boolean);
    return { merged: true, sha: head.sha, files };
  },
  contains: (repo, ancestor, tip, files) => containsOrPicked(ghCompare, repo, ancestor, tip, files),
};

export class LiveWatch {
  private store: Store;
  private awaiting: AwaitingBoard;
  private partsOf: (project: string) => LivePart[];
  private git: LiveGit;
  private runCmd: LiveRun;
  /** Merged PRs (they don't change) and ancestry answers (neither do they). */
  private prs = new Map<string, { merged: boolean; sha: string | null; files: string[] }>();
  private contained = new Map<string, boolean>();
  /** The last answer per waiting task, for GET /api/deploys/live. */
  readonly verdicts = new Map<number, LiveVerdict>();

  constructor(store: Store, awaiting: AwaitingBoard, partsOf: (project: string) => LivePart[], deps: { git?: LiveGit; run?: LiveRun; companyDir?: string } = {}) {
    this.store = store; this.awaiting = awaiting; this.partsOf = partsOf;
    this.git = deps.git ?? ghLiveGit; this.runCmd = deps.run ?? shellRun(deps.companyDir ?? '');
  }

  /** One round at a time: the first tick, the timer and a deploy report's refresh never run the same commands at once. */
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const next = this.queue.then(f, f);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Every project with a task that waits on a deploy: read its parts, then clear what they run. Returns the ids cleared. */
  tick(): Promise<number[]> { return this.serial(() => this.round()); }

  private async round(): Promise<number[]> {
    const projects = (this.store.db.prepare(`SELECT DISTINCT project FROM tasks WHERE awaiting = 'deploy' AND project IS NOT NULL`)
      .all() as { project: string }[]).map((r) => r.project);
    const cleared: number[] = [];
    for (const project of projects) {
      const parts = this.partsOf(project);
      if (!parts.length) continue;
      await this.read(project, parts);
      cleared.push(...await this.settle(project, parts));
    }
    return cleared;
  }

  /** One project now (a deploy report just came): read its parts, clear what they run. */
  refresh(project: string): Promise<number[]> {
    return this.serial(async () => {
      const parts = this.partsOf(project);
      if (!parts.length) return [];
      await this.read(project, parts);
      return this.settle(project, parts);
    });
  }

  /** Runs each part's command (or takes its last deploy report) and keeps what it printed (or why it is unknown). */
  async read(project: string, parts: LivePart[]): Promise<void> {
    for (const p of parts) {
      if (p.none) continue; // runs nothing: no command, no row
      let shas: string[] = [], error: string | null = null;
      if (p.sha == null) {
        const r = this.store.db.prepare('SELECT sha FROM deploys WHERE project = ? AND target = ? ORDER BY id DESC LIMIT 1').get(project, p.part) as { sha: string } | undefined;
        shas = r ? shasOf(r.sha) : [];
        if (!shas.length) error = `אין דיווח פריסה עם target "${p.part}"`;
      } else try {
        shas = shasOf(await this.runCmd(p.sha));
        if (!shas.length) error = 'הפקודה לא החזירה commit';
      } catch (e) { error = (e as Error).message; }
      const was = this.store.db.prepare('SELECT error FROM live_parts WHERE project = ? AND part = ?').get(project, p.part) as { error: string | null } | undefined;
      this.store.db.prepare(`INSERT INTO live_parts (project, part, repo, shas, error, checked_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (project, part) DO UPDATE SET repo = excluded.repo, shas = excluded.shas, error = excluded.error, checked_at = excluded.checked_at`)
        .run(project, p.part, p.repo, JSON.stringify(shas), error, this.store.now());
      // Once per change, not every round: a part that stays unknown is in live_parts (and GET /api/deploys/live).
      if (error && p.sha != null && was?.error !== error) this.store.emit('live.unknown', null, { project, part: p.part, error });
    }
  }

  /** What each part ran at the last read: commits, or [] when unknown. */
  liveShas(project: string): Map<string, string[]> {
    const rows = this.store.db.prepare('SELECT part, shas FROM live_parts WHERE project = ?').all(project) as { part: string; shas: string }[];
    return new Map(rows.map((r) => [r.part, JSON.parse(r.shas) as string[]]));
  }

  /** Clears `deploy` on each task of [project] whose PR every part it needs runs. Returns the ids cleared. */
  async settle(project: string, parts: LivePart[]): Promise<number[]> {
    const live = this.liveShas(project);
    const tasks = this.store.db.prepare(`SELECT id FROM tasks WHERE awaiting = 'deploy' AND project = ?`).all(project) as { id: number }[];
    const cleared: number[] = [];
    for (const { id } of tasks) {
      const v = await this.verdict(id, parts, live).catch((e: Error): LiveVerdict => ({ id, live: false, why: 'error', detail: e.message.slice(0, 200) }));
      this.verdicts.set(id, v);
      if (!v.live) continue;
      const by = `live:${v.aside ? 'aside:' : ''}${v.parts.join(',')}`;
      if (this.awaiting.clear(id, by, 'deployed')) {
        cleared.push(id);
        this.store.emit('live.deployed', null, { id, project, parts: v.parts });
      }
    }
    for (const id of [...this.verdicts.keys()]) if (!this.awaiting.get(id)) this.verdicts.delete(id);
    return cleared;
  }

  private async verdict(id: number, parts: LivePart[], live: Map<string, string[]>): Promise<LiveVerdict> {
    const t = this.awaiting.get(id);
    if (!t?.pr) return { id, live: false, why: 'no-pr' };
    // pr_repo is set whenever it can be told (mark, backfillPrRepos; a project with one checkout always can). Null
    // means two repos could have this number: no guess, the task stays.
    const repo = t.pr_repo;
    if (!repo) return { id, live: false, why: 'no-repo' };
    const key = `${repo}#${t.pr}`;
    let pr = this.prs.get(key);
    if (!pr) {
      pr = await this.git.pr(repo, t.pr);
      if (pr.merged) this.prs.set(key, pr);
    }
    if (!pr.merged || !pr.sha) return { id, live: false, why: 'not-merged' };
    const need = partsFor(parts, repo, pr.files);
    if (!need.length) {
      const aside = asideFor(parts, repo, pr.files);
      return aside.length ? { id, live: true, parts: aside.map((p) => p.part), aside: true } : { id, live: false, why: 'no-part' };
    }
    const unknown = need.filter((p) => !(live.get(p.part)?.length));
    if (unknown.length) return { id, live: false, why: 'unknown', parts: unknown.map((p) => p.part) };
    const behind: string[] = [];
    for (const p of need) {
      if (p.each) { if (!live.get(p.part)!.includes(pr.sha.toLowerCase())) behind.push(p.part); continue; }
      const files = pr.files.filter((f) => partFile(p, f) === 'take');
      for (const tip of live.get(p.part)!) {
        // The part is in the key: a copy is judged by the PR's files that part runs.
        const k = `${repo}:${pr.sha}:${tip}:${p.part}`;
        let yes = this.contained.get(k);
        if (yes === undefined) { yes = await this.git.contains(repo, pr.sha, tip, files); this.contained.set(k, yes); }
        if (!yes) { behind.push(p.part); break; }
      }
    }
    return behind.length ? { id, live: false, why: 'behind', parts: behind } : { id, live: true, parts: need.map((p) => p.part) };
  }
}
