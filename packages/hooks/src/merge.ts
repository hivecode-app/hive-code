// PreToolUse merge gate (dir-0011): a PR merges only when a review comment on its LAST commit says approve,
// or, after the one narrow review found a regression in the fixes, when the author's comment names the commit that fixed it;
// and only when no CI check on that commit is failing, still running or cancelled. A commit with no checks at all
// (a repo without CI) passes on the review alone.
// And every area owner the PR needs (owner_reviews in its charter) approved a version after which no commit touched the
// area: their `reviewed:` is the head, or the commits since it leave their paths and regions alone.
// In the company's own repo, check:contract on the head must pass too (contract.ts).
// `detectMerges` is pure and synchronous (every Bash call pays for it); only a command that merges pays for `gh`.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { approvedBeforeHead, hasFixedAfterNarrow, inArea, inPaths, isOwnerReview, isSideReview, reviewDecision, reviewItems, reviewOwner, reviewedSha, reviewVerdict, type OwnerReview } from '@company/shared';
import type { ContractCheck } from './contract.ts';
import { lex, scanned, type Tok } from './guard.ts';

export interface MergeTarget {
  /** owner/name, or undefined: gh decides from the cwd. */
  repo?: string;
  /** PR number, URL or branch as written; undefined: the current branch's PR. */
  ref?: string;
  /** Where the command runs (after `cd`). */
  cwd: string;
  /** GH_REPO from the command's own env prefix: the check must run with it too. */
  env?: string;
  /** A merge we cannot tie to a PR: a GraphQL mutation. Blocked. */
  unverifiable?: 'graphql';
  /** The same command comments on (or reviews) this PR before it merges. Changes only what the refusal says. */
  commentsFirst?: true;
}

export type GhRun = (args: string[], cwd: string, env?: Record<string, string>) => Promise<string>;

const WRAPPERS = new Set(['env', 'command', 'exec', 'sudo', 'timeout', 'nohup', 'time', 'nice', 'stdbuf', 'xargs', 'eval', '!', '{',
  'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'for']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const SEP = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);
const PR_URL = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/;
const API_MERGE = /^\/?repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge\/?(\?.*)?$/;
/** Every PR merge the command performs: `gh pr merge` (any flags), and `gh api …/pulls/<n>/merge`. */
export function detectMerges(command: string, cwd0: string): MergeTarget[] {
  const out: MergeTarget[] = [];
  const commented: Array<string | undefined> = [];
  const commentsFirst = (ref: string | undefined): { commentsFirst?: true } =>
    (commented.some((c) => c === undefined || ref === undefined || c === ref) ? { commentsFirst: true } : {});
  const seen = new Set<string>();
  const scan = (cmd: string, startCwd: string, depth = 0): void => {
    // The same text is reached twice (as a `$(…)` and as a word), and `[[ a b ]]` is a word of itself: scanned once (#19).
    const key = `${startCwd}\0${cmd}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (depth > 50) throw new Error('the command is nested too deep to check');
    let cwd = startCwd;
    const stack: string[] = [];
    let seg: Tok[] = [];
    const flush = (): void => {
      const words = seg.map((t) => t.w ?? '');
      for (const t of seg) for (const sub of t.subs ?? []) scan(sub, cwd, depth + 1);
      seg = [];
      let i = 0; let envRepo: string | undefined;
      for (;;) {
        const w = words[i] ?? '';
        const asg = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(w);
        if (asg) { if (asg[1] === 'GH_REPO') envRepo = asg[2]; i++; continue; }
        if (/(^|\/)company-run$/.test(w)) { const run = words.indexOf('--', i); if (run < 0) return; i = run + 1; continue; }
        if (WRAPPERS.has(w)) { i++; while (words[i] && (words[i]!.startsWith('-') || /^\d+[smhd]?$/.test(words[i]!))) i++; continue; }
        break;
      }
      // `bash -c "…"`, `eval "…"` (a wrapper, so the string is the command word), `xargs -I{} sh -c '…'`
      if (/\s/.test(words[i] ?? '')) { scan(words[i]!, cwd, depth + 1); return; }
      if (SHELLS.has((words[i] ?? '').replace(/^.*\//, ''))) { for (const w of words.slice(i + 1)) if (/\s/.test(w)) scan(w, cwd, depth + 1); return; }
      if (words[i] === 'cd' && words[i + 1]) {
        scanned(cwd.length);
        const d = words[i + 1]!;
        cwd = isAbsolute(d) ? resolve(d) : resolve(cwd, d);
        return;
      }
      if (!/(^|\/)gh$/.test(words[i] ?? '') && !/^\$\{?\w+\}?$/.test(words[i] ?? '')) return;
      const rest = words.slice(i + 1);
      if (rest[0] === 'pr' && (rest[1] === 'merge' || rest[1] === 'comment' || rest[1] === 'review')) {
        let repo: string | undefined; let ref: string | undefined;
        const args = rest.slice(2);
        for (let k = 0; k < args.length; k++) {
          const a = args[k]!;
          if (a === '-R' || a === '--repo') { repo = args[++k]; continue; }
          if (a.startsWith('--repo=')) { repo = a.slice(7); continue; }
          if (a.startsWith('-R') && a.length > 2) { repo = a.slice(2); continue; }
          if (a === '-b' || a === '--body' || a === '-F' || a === '--body-file' || a === '-t' || a === '--subject'
            || a === '--match-head-commit' || a === '-A' || a === '--author-email') { k++; continue; }
          if (a.startsWith('-')) continue;
          ref ??= a;
        }
        const u = ref ? PR_URL.exec(ref) : null;
        if (u) { repo ??= u[1]; ref = u[2]; }
        if (rest[1] !== 'merge') { commented.push(ref); return; }
        out.push({ repo: repo ?? envRepo, ref, cwd, env: envRepo, ...commentsFirst(ref) });
      } else if (rest[0] === 'api') {
        for (const a of rest.slice(1)) {
          const m = API_MERGE.exec(a);
          if (m) out.push({ repo: /[{:]/.test(m[1]!) ? envRepo : m[1], ref: m[2], cwd, env: envRepo, ...commentsFirst(m[2]) });
          if (/mergePullRequest|enablePullRequestAutoMerge/.test(a)) out.push({ ref: undefined, cwd, unverifiable: 'graphql' });
        }
      }
    };
    for (const t of [...lex(cmd), { op: ';' }]) {
      if (t.op && SEP.has(t.op)) {
        flush();
        if (t.op === '(') stack.push(cwd);
        if (t.op === ')' && stack.length) cwd = stack.pop()!;
      } else seg.push(t);
    }
  };
  scan(command, cwd0);
  return out;
}

interface Dated { body?: string; createdAt?: string; submittedAt?: string }
/** One entry of `statusCheckRollup`: a CheckRun (`name`, `status`, `conclusion`) or a StatusContext (`context`, `state`). */
export interface Check {
  __typename?: string; name?: string; workflowName?: string; status?: string; conclusion?: string | null;
  context?: string; state?: string; startedAt?: string; completedAt?: string; detailsUrl?: string;
}
interface PrView {
  headRefOid?: string; url?: string; files?: Array<{ path?: string }>; changedFiles?: number;
  comments?: Dated[]; reviews?: Dated[]; statusCheckRollup?: Check[] | null;
}

export interface CiState { failing: string[]; running: string[]; cancelled: string[]; unknown: string[] }

const CI_PASS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
/** A newer run that ended like this did not check the commit, so it does not replace a cancelled one. */
const NO_VERDICT = new Set(['SKIPPED', 'NEUTRAL', 'CANCELLED']);
const CI_FAIL = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);
const CI_RUNNING = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED', 'EXPECTED']);

/** Check names come from the repo's workflows and outside services, and go into the text a worker reads. */
const clean = (x: string): string => {
  const t = x.replace(/[^\p{L}\p{N} ._/():,#@+·-]/gu, '?');
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
};

/** The CI state of the head commit, from `statusCheckRollup`. Within one workflow run only the latest attempt of a check counts.
 *  Two runs (push and pull_request) are two checks, or a pass would hide a failure; only a cancelled run gives way to a newer
 *  one. A state we do not know goes to `unknown`, which blocks: no fail-open. An empty list is a repo with no CI. */
export function ciState(rollup: Check[]): CiState {
  const latest = new Map<string, { c: Check; t: string; base: string }>();
  for (const c of rollup) {
    const isStatus = c.__typename === 'StatusContext' || (c.name === undefined && c.context !== undefined);
    const base = isStatus ? `status:${c.context ?? ''}` : `check:${c.workflowName ?? ''}/${c.name ?? ''}`;
    const key = `${base}#${/\/actions\/runs\/(\d+)/.exec(c.detailsUrl ?? '')?.[1] ?? ''}`;
    // A run that has not finished always counts: one still in the queue has no start time and would lose to the old run.
    const t = !isStatus && (c.status ?? '').toUpperCase() !== 'COMPLETED' ? '~' : c.startedAt ?? c.completedAt ?? '';
    const prev = latest.get(key);
    if (!prev || prev.t <= t) latest.set(key, { c, t, base });
  }
  const out: CiState = { failing: [], running: [], cancelled: [], unknown: [] };
  const runs = [...latest.values()];
  for (const { c, t, base } of runs) {
    const isStatus = c.__typename === 'StatusContext' || (c.name === undefined && c.context !== undefined);
    const label = clean(isStatus ? (c.context ?? '?') : c.workflowName ? `${c.workflowName} / ${c.name ?? '?'}` : (c.name ?? '?'));
    const status = (c.status ?? '').toUpperCase();
    const v = isStatus ? (c.state ?? '').toUpperCase()
      : status !== 'COMPLETED' ? status : (c.conclusion ?? '').toUpperCase();
    if (CI_PASS.has(v)) continue;
    if (CI_FAIL.has(v)) out.failing.push(label);
    else if (CI_RUNNING.has(v)) out.running.push(label);
    else if (v === 'CANCELLED') { if (!runs.some((r) => r.base === base && r.t > t && !NO_VERDICT.has((r.c.conclusion ?? '').toUpperCase()))) out.cancelled.push(label); }
    else out.unknown.push(`${label} (${clean(v) || 'no state'})`);
  }
  return out;
}

/** The CI part of a deny reason, with what to do next; null when CI does not block. */
export function ciReason(ci: CiState, ref: string | undefined): string | null {
  const pr = ref ? ` ${ref}` : '';
  const list = (xs: string[]) => xs.slice(0, 5).map((x) => `\`${x}\``).join(', ') + (xs.length > 5 ? ` and ${xs.length - 5} more` : '');
  const parts: string[] = [];
  if (ci.failing.length) {
    parts.push(`CI failed on the latest commit: ${list(ci.failing)}. Read the failure (\`gh pr checks${pr}\`, then \`gh run view <run-id> --log-failed\`), `
      + 'fix it and push. The new commit needs green CI, and a review of the fix, before it can merge.');
  }
  if (ci.cancelled.length) {
    parts.push(`CI was cancelled on the latest commit: ${list(ci.cancelled)}. Run it again (\`gh run rerun <run-id>\`, the id is in \`gh pr checks${pr}\`), `
      + 'wait for it to pass, then merge again.');
  }
  if (ci.running.length) {
    parts.push(`CI is still running on the latest commit: ${list(ci.running)}. Wait for it (\`gh pr checks${pr} --watch\`) and merge again once it is green.`);
  }
  if (ci.unknown.length) {
    parts.push(`CI on the latest commit is in a state the merge gate does not know: ${list(ci.unknown)}. `
      + `Look at \`gh pr checks${pr}\`, and merge only once every check passed.`);
  }
  return parts.length ? parts.join(' ') : null;
}

/** The verdict of the latest comment/review that names the head: 'approve', 'changes', or null when none does. Read by
 *  @company/shared (review-format.ts), the one parser of what skills/reviewer writes, which the task view uses too. */
export function verdictFor(view: PrView): 'approve' | 'changes' | null {
  return reviewVerdict(view)?.verdict ?? null;
}

/** The owner_reviews that apply to a PR's repo, and who is merging: an owner merging their own PR skips their step. */
export interface OwnerGate { rules: OwnerReview[]; aliases: Record<string, string[]>; self?: string }
export type OwnersFor = (repo: string) => OwnerGate | null;

/** Why the owners' approvals do not cover the head, or null when they do. An owner is needed when the PR touches one of
 *  their `paths`, or when they posted an owner review on it. A region in a shared file names a part of a file, which only
 *  the worker and the reviewer can tell (the charter): a PR that touches only such a file, and was never sent to its
 *  owner, is not caught here. Once an owner reviewed, any change to a file of their regions counts.
 *  Their latest review decides: it must be approve, and its `reviewed:` the head, or a commit after which nothing
 *  touched their paths or the files of their regions (`gh api …/compare`). The diff is from that commit to the head, so
 *  `main` merged into the branch since counts too: that blocks (a second look), never lets through. */
export async function ownersProblem(view: PrView, gate: OwnerGate, run: GhRun, cwd: string, env?: Record<string, string>): Promise<string | null> {
  const head = (view.headRefOid ?? '').toLowerCase();
  const repo = PR_URL.exec(view.url ?? '')?.[1];
  if (!head || !repo) return null;
  let files = (view.files ?? []).map((f) => f.path ?? '').filter(Boolean);
  // `gh pr view` lists the first 100 files only: past that, read them all.
  if ((view.changedFiles ?? 0) > files.length) {
    const n = PR_URL.exec(view.url ?? '')?.[2];
    try {
      files = (await run(['api', '--paginate', `repos/${repo}/pulls/${n}/files`, '--jq', '.[].filename'], cwd, env)).split('\n').map((l) => l.trim()).filter(Boolean);
    } catch (e) {
      return `the PR has ${view.changedFiles} files, and the list past the first ${files.length} could not be read (${e instanceof Error ? e.message.split('\n')[0] : String(e)}). Try again.`;
    }
  }
  const owned = reviewItems(view).filter((it) => isOwnerReview(it.body))
    .map((it) => ({ ...it, owner: reviewOwner(it.body, gate.aliases) }));
  const since = new Map<string, string[]>();
  for (const r of gate.rules) {
    if (gate.self && gate.self === r.reviewer) continue;
    const mine = owned.filter((it) => it.owner === r.reviewer);
    const touched = files.filter((f) => inPaths(r, f));
    if (!touched.length && !mine.length) continue;
    const last = mine.at(-1);
    const who = `\`${r.reviewer}\` (${r.area})`;
    const ask = `Send the PR to \`${r.reviewer}\` for an owner review on the latest commit (\`reviewed: <headRefOid>\` and \`**Decision: approve**\`).`;
    if (!last) return `the PR touches the area of ${who} (${touched.slice(0, 3).join(', ')}), and there is no \`## Owner review\` from them. ${ask}`;
    const decision = reviewDecision(last.body);
    if (decision !== 'approve') return `the latest owner review of ${who} is ${decision ? '`changes`' : 'without a decision line'}. ${decision ? `Fix what it asks and push, then: ${ask}` : ask}`;
    const sha = reviewedSha(last.body);
    if (!sha) return `the latest owner review of ${who} has no \`reviewed: <sha>\` line, so it is not known which version it approved. ${ask}`;
    if (head.startsWith(sha)) continue;
    let changed = since.get(sha);
    if (!changed) {
      try {
        const out = await run(['api', `repos/${repo}/compare/${sha}...${head}`, '--jq', '.files[].filename'], cwd, env);
        changed = out.split('\n').map((l) => l.trim()).filter(Boolean);
        // compare lists 300 files at most: a list that long may hide one in the area.
        if (changed.length >= 300) return `the owner approval of ${who} is on \`${sha.slice(0, 7)}\`, and ${changed.length}+ files changed since it, past what can be checked: send it to \`${r.reviewer}\` again.`;
      } catch (e) {
        return `the owner approval of ${who} is on \`${sha.slice(0, 7)}\`, not the head, and the commits since it could not be read (${e instanceof Error ? e.message.split('\n')[0] : String(e)}). Try again.`;
      }
      since.set(sha, changed);
    }
    const hits = changed.filter((f) => inArea(r, f));
    if (hits.length) {
      return `the owner approval of ${who} is on \`${sha.slice(0, 7)}\`, and the commits after it touch their area (${hits.slice(0, 3).join(', ')}). `
        + `New code after an approval gets its own review: send it to \`${r.reviewer}\` again, for a review with \`reviewed: ${head}\`.`;
    }
  }
  return null;
}

const REVIEWER = 'Launch an independent reviewer per `skills/reviewer` (a subagent with no edit tools: `subagent_type: "reviewer"`); it writes a comment on the PR with the line ';
const HOW = REVIEWER + '`reviewed: <headRefOid>` followed by `**Decision: approve**`. After fixes: one narrow review of the fixes\' diff, with a new `reviewed:`. '
  + 'After the narrow review there is no further round: fix a regression with a test, wait for CI, and write a comment on the PR with `fixed-after-narrow: <headRefOid>`.';

/** What is missing when no earlier commit was approved either (or the head has `changes`), and how to get it. */
const noApprove = (v: 'approve' | 'changes' | null, body: string | undefined, view: PrView): string =>
  (v === 'changes' ? `The latest review on this commit is \`changes\`${isSideReview(body) ? ` (${clean(body!.trimStart().split('\n')[0]!.replace(/^#+\s*/, ''))})` : ''}. Fix, push, then a narrow review of the fixes (or, if that was already the narrow one, a \`fixed-after-narrow\` comment). `
    : hasFixedAfterNarrow(view) ? 'There is a `fixed-after-narrow` line for this commit, but no narrow review that asked for changes was read before it: '
      + 'the narrow review opens with `## Narrow review · <name>`, then `reviewed: <sha>` as its next line that is not blank, and has no `**Decision: approve**` line. '
      : 'No comment or review was found with a `reviewed: <sha>` that matches this commit. ')
  + HOW;

export const defaultGh: GhRun = (args, cwd, env) => new Promise((res, rej) => {
  execFile('gh', args, { cwd, env: { ...process.env, ...env }, timeout: 6000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? rej(err) : res(stdout)));
});

/** The deny reason when the command merges a PR without an approve on its head commit, while CI on that commit failed,
 *  is still running or was cancelled, or without the approval of an area's owner; null otherwise. A check that did not run
 *  blocks too (no fail-open). `contract`: in the company's repo, check:contract on the head (contract.ts). */
export async function checkMerge(command: string, cwd: string, run: GhRun = defaultGh, exists: (p: string) => boolean = existsSync,
  owners?: OwnersFor, contract?: ContractCheck): Promise<string | null> {
  const targets = detectMerges(command, cwd);
  for (const t of targets) {
    if (t.unverifiable === 'graphql') return 'Merge through `gh api graphql` blocked: it cannot be tied to a PR to check its review. Merge with `gh pr merge <n>`.';
    const what = `${t.repo ?? 'the current repo'}${t.ref ? `#${t.ref}` : " (the current branch's PR)"}`;
    // A `cd` into a directory that does not exist yet (a worktree about to be made): gh cannot start there.
    // Run it from the hook's own cwd when the repo is known without a directory; otherwise say exactly that.
    let runCwd = t.cwd;
    if (!exists(t.cwd)) {
      if (!t.repo && !t.env) {
        return `Merge of ${what} blocked: the directory ${t.cwd} does not exist, so the repo cannot be identified; add \`-R owner/repo\`.`;
      }
      runCwd = cwd;
    }
    let view: PrView;
    try {
      const args = ['pr', 'view', ...(t.ref ? [t.ref] : []), ...(t.repo ? ['--repo', t.repo] : []), '--json', 'headRefOid,url,files,changedFiles,comments,reviews,statusCheckRollup'];
      view = JSON.parse(await run(args, runCwd, t.env ? { GH_REPO: t.env } : undefined)) as PrView;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return !exists(runCwd)
          ? `Merge of ${what} blocked: the directory ${runCwd} does not exist, so the review and CI check did not run (this is not a fault in \`gh\`). Add \`-R owner/repo\` and run from a directory that exists.`
          : `Merge of ${what} blocked: \`gh\` is not on PATH, so the review and CI check did not run. Install it or add it to PATH.`;
      }
      return `Merge of ${what} blocked: the review and CI check did not run (${e instanceof Error ? e.message.split('\n')[0] : String(e)}), and there is no merge without it passing. `
        + 'Check that `gh` is logged in and the network is up, and try again.';
    }
    const repo = PR_URL.exec(view.url ?? '')?.[1];
    const gate = repo && owners ? owners(repo) : null;
    const ownerOf = gate ? (body: string) => reviewOwner(body, gate.aliases) : undefined;
    const review = reviewVerdict(view, ownerOf);
    const v = review?.verdict ?? null;
    const ci = Array.isArray(view.statusCheckRollup) ? ciReason(ciState(view.statusCheckRollup), t.ref)
      : '`gh` did not return the CI checks of the latest commit, and there is no merge without them. Update `gh` and try again.';
    if (v === 'approve') {
      const why = ci
        ?? (gate?.rules.length ? await ownersProblem(view, gate, run, runCwd, t.env ? { GH_REPO: t.env } : undefined) : null)
        ?? (repo && contract && view.headRefOid ? await contract(repo, view.headRefOid) : null);
      if (!why) continue;
      return `Merge of ${what} blocked: ${why}`;
    }
    const sha = (view.headRefOid ?? '?').slice(0, 7);
    const approved = v === null ? approvedBeforeHead(view, ownerOf) : null;
    return `Merge of ${what} blocked: there is no recorded approve on the latest commit (\`${sha}\`). `
      + (t.commentsFirst ? 'This check runs before the command does, so the comment in this command is not on the PR, and nothing in the command ran: '
        + 'post the comment first, then merge in a separate command. ' : '')
      + (approved ? `${t.commentsFirst ? 'If that comment is not an approve of this commit: code' : 'Code'} changed after the approve: ask for a review of \`${approved.slice(0, 7)}..${sha}\` only. `
        + `${REVIEWER}\`reviewed: ${view.headRefOid}\` followed by \`**Decision: approve**\`.`
        + (hasFixedAfterNarrow(view) ? ' The `fixed-after-narrow` line does not count: no narrow review that asked for changes was read before it.' : '')
        : noApprove(v, review?.item.body, view)) + (ci ? ` Also: ${ci}` : '');
  }
  return null;
}
