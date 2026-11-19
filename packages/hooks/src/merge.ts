// PreToolUse merge gate (dir-0011): a PR merges only when a review comment on its LAST commit says approve,
// or, after the one narrow review found a regression in the fixes, when the author's comment names the commit that fixed it.
// And every area owner the PR needs (owner_reviews in its charter) approved a version after which no commit touched the
// area: their `reviewed:` is the head, or the commits since it leave their paths and regions alone (task 2308).
// `detectMerges` is pure and synchronous (every Bash call pays for it); only a command that merges pays for `gh`.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { inArea, inPaths, isNarrowReview, isOwnerReview, isSideReview, reviewDecision, reviewOwner, reviewedSha, REVIEWED_LINE, withoutCodeBlocks,
  type OwnerReview } from '@company/shared';
import { lex, type Tok } from './guard.ts';

export interface MergeTarget {
  /** owner/name, or undefined: gh decides from the cwd. */
  repo?: string;
  /** PR number, URL or branch as written; undefined: the current branch's PR. */
  ref?: string;
  /** Where the command runs (after `cd`). */
  cwd: string;
  /** GH_REPO from the command's own env prefix: the check must run with it too. */
  env?: string;
  /** A merge we cannot tie to a PR: a GraphQL mutation, or one nested deeper than MAX_DEPTH. Blocked. */
  unverifiable?: 'graphql' | 'depth';
}

export type GhRun = (args: string[], cwd: string, env?: Record<string, string>) => Promise<string>;

const WRAPPERS = new Set(['env', 'command', 'exec', 'sudo', 'timeout', 'nohup', 'time', 'nice', 'stdbuf', 'xargs', 'eval', '!', '{',
  'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'for']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const SEP = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);
const PR_URL = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/;
const API_MERGE = /^\/?repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge\/?(\?.*)?$/;
/** How deep `bash -c`, `eval` and `$(…)` nest before the scan stops. Real commands nest two or three levels. */
export const MAX_DEPTH = 16;
/** Past MAX_DEPTH any `merge` blocks: the raw text there is not lexed, so quotes or escapes could hide `pr merge`. */
const MERGE_HINT = /merge/i;

/** Every PR merge the command performs: `gh pr merge` (any flags), and `gh api …/pulls/<n>/merge`. */
export function detectMerges(command: string, cwd0: string): MergeTarget[] {
  const out: MergeTarget[] = [];
  const scan = (cmd: string, startCwd: string, depth: number): void => {
    if (depth > MAX_DEPTH) {
      if (MERGE_HINT.test(cmd)) out.push({ ref: undefined, cwd: startCwd, unverifiable: 'depth' });
      return;
    }
    let cwd = startCwd;
    // A word, or the text of a `$(…)`, scanned as a command of its own. Each is a part of `cmd`, so it is shorter, except
    // a word lex returns whole (`[[ … ]]`, `((…))`, an unclosed backtick): that is `cmd` itself, and it is no command.
    const inner = (s: string): void => { if (s !== cmd) scan(s, cwd, depth + 1); };
    const stack: string[] = [];
    let seg: Tok[] = [];
    const flush = (): void => {
      const words = seg.map((t) => t.w ?? '');
      for (const t of seg) for (const sub of t.subs ?? []) inner(sub);
      seg = [];
      let i = 0; let envRepo: string | undefined;
      for (;;) {
        const w = words[i] ?? '';
        const asg = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(w);
        if (asg) { if (asg[1] === 'GH_REPO') envRepo = asg[2]; i++; continue; }
        if (WRAPPERS.has(w)) { i++; while (words[i] && (words[i]!.startsWith('-') || /^\d+[smhd]?$/.test(words[i]!))) i++; continue; }
        break;
      }
      // `bash -c "…"`, `eval "…"` (a wrapper, so the string is the command word), `xargs -I{} sh -c '…'`
      if (/\s/.test(words[i] ?? '')) { inner(words[i]!); return; }
      if (SHELLS.has((words[i] ?? '').replace(/^.*\//, ''))) { for (const w of words.slice(i + 1)) if (/\s/.test(w)) inner(w); return; }
      if (words[i] === 'cd' && words[i + 1]) {
        const d = words[i + 1]!;
        cwd = isAbsolute(d) ? resolve(d) : resolve(cwd, d);
        return;
      }
      if (!/(^|\/)gh$/.test(words[i] ?? '') && !/^\$\{?\w+\}?$/.test(words[i] ?? '')) return;
      const rest = words.slice(i + 1);
      if (rest[0] === 'pr' && rest[1] === 'merge') {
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
        out.push({ repo: repo ?? envRepo, ref, cwd, env: envRepo });
      } else if (rest[0] === 'api') {
        for (const a of rest.slice(1)) {
          const m = API_MERGE.exec(a);
          if (m) out.push({ repo: /[{:]/.test(m[1]!) ? envRepo : m[1], ref: m[2], cwd, env: envRepo });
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
  scan(command, cwd0, 0);
  return out;
}

interface Dated { body?: string; createdAt?: string; submittedAt?: string }
interface PrView { headRefOid?: string; url?: string; files?: Array<{ path?: string }>; changedFiles?: number; comments?: Dated[]; reviews?: Dated[] }

// The mark is a whole line of its own (REVIEWED_LINE, as review-format.ts reads it), and so is lumo's: a sentence that
// mentions an earlier `reviewed:` is not a review of that commit, and must not turn it into `changes` (task 2336).
const MARKER = new RegExp(`${REVIEWED_LINE.source}|^[ \\t]*\`?ship-step-4:[ \\t]*reviewed[ \\t]+([0-9a-f]{7,40})\`?[ \\t]*$`, 'gim');
// The one narrow review (on the fixes of the full one): after it there is no further round. A regression it found is
// fixed with a test, and the author marks that commit `fixed-after-narrow: <sha>` (01/11/2026). The review's shape and
// its decision line are read by @company/shared (review-format.ts), the one parser of what skills/reviewer writes.
// The mark is a whole line of its own: a sentence that mentions it counts for nothing.
const FIXED = /^[ \t]*`?fixed-after-narrow:[ \t]*([0-9a-f]{7,40})`?[ \t]*$/gim;

/** Comments and reviews, oldest first. A marker inside a code block (a quoted template, an example) counts for nothing. */
function byTime(view: PrView): Array<{ body: string; t: string }> {
  return [...(view.comments ?? []), ...(view.reviews ?? [])]
    .map((x, n) => ({ body: withoutCodeBlocks(x.body), t: x.createdAt ?? x.submittedAt ?? '', n }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.n - b.n));
}

/** The verdict of the latest comment/review that names `oid`: 'approve', 'changes', or null when none does. */
export function verdictFor(view: PrView): 'approve' | 'changes' | null {
  const oid = (view.headRefOid ?? '').toLowerCase();
  if (!oid) return null;
  // An owner's or the designer's review is not the independent one, though it carries a `reviewed:` and a decision too.
  const items = byTime(view).filter((it) => !isSideReview(it.body));
  let verdict: 'approve' | 'changes' | null = null;
  let narrow = false; // a narrow review was posted before this item
  for (const it of items) {
    for (const m of it.body.matchAll(MARKER)) {
      const sha = (m[1] ?? m[2] ?? '').toLowerCase();
      if (!oid.startsWith(sha)) continue;
      if (m[2]) { verdict = 'approve'; continue; } // the lumo mark: written only once the findings are closed
      verdict = reviewDecision(it.body.slice(m.index! + m[0].length)) === 'approve' ? 'approve' : 'changes';
    }
    const body = it.body.replace(/\r/g, '').trimStart();
    // A fix after a narrow review that asked for changes; before one it counts for nothing.
    if (narrow) for (const m of body.matchAll(FIXED)) if (oid.startsWith(m[1]!.toLowerCase())) verdict = 'approve';
    if (isNarrowReview(body) && reviewDecision(body) === 'changes') narrow = true;
  }
  return verdict;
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
      return `the PR has ${view.changedFiles} files, and the list past the first ${files.length} could not be read (${e instanceof Error ? e.message.split('\n')[0] : String(e)}).`;
    }
  }
  const owned = byTime(view).filter((it) => isOwnerReview(it.body))
    .map((it) => ({ ...it, owner: reviewOwner(it.body, gate.aliases) }));
  const since = new Map<string, string[]>();
  for (const r of gate.rules) {
    if (gate.self && gate.self === r.reviewer) continue;
    const mine = owned.filter((it) => it.owner === r.reviewer);
    const touched = files.filter((f) => inPaths(r, f));
    if (!touched.length && !mine.length) continue;
    const last = mine.at(-1);
    const who = `\`${r.reviewer}\` (${r.area})`;
    if (!last) return `the PR touches the area of ${who} (${touched.slice(0, 3).join(', ')}), and there is no \`## Owner review\` from them.`;
    const decision = reviewDecision(last.body);
    if (decision !== 'approve') return `the latest owner review of ${who} is ${decision ? '`changes`' : 'without a decision line'}.`;
    const sha = reviewedSha(last.body);
    if (!sha) return `the latest owner review of ${who} has no \`reviewed: <sha>\` line, so it is not known which version it approved.`;
    if (head.startsWith(sha)) continue;
    let changed = since.get(sha);
    if (!changed) {
      try {
        const out = await run(['api', `repos/${repo}/compare/${sha}...${head}`, '--jq', '.files[].filename'], cwd, env);
        changed = out.split('\n').map((l) => l.trim()).filter(Boolean);
        // compare lists 300 files at most: a list that long may hide one in the area.
        if (changed.length >= 300) return `the owner approval of ${who} is on \`${sha.slice(0, 7)}\`, and ${changed.length}+ files changed since it, past what can be checked: send it to \`${r.reviewer}\` again.`;
      } catch (e) {
        return `the owner approval of ${who} is on \`${sha.slice(0, 7)}\`, not the head, and the commits since it could not be read (${e instanceof Error ? e.message.split('\n')[0] : String(e)}).`;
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

const HOW = 'Launch an independent reviewer per `skills/reviewer` (a subagent with no edit tools); it writes a comment on the PR with the line '
  + '`reviewed: <headRefOid>` followed by `**Decision: approve**`. After fixes: one narrow review of the fixes\' diff, with a new `reviewed:`. '
  + 'After the narrow review there is no further round: fix a regression with a test, wait for CI, and write a comment on the PR with `fixed-after-narrow: <headRefOid>`.';

export const defaultGh: GhRun = (args, cwd, env) => new Promise((res, rej) => {
  execFile('gh', args, { cwd, env: { ...process.env, ...env }, timeout: 6000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? rej(err) : res(stdout)));
});

/** The deny reason when the command merges a PR without an approve on its head commit; null otherwise.
 *  A failed check blocks too (no fail-open). */
export async function checkMerge(command: string, cwd: string, run: GhRun = defaultGh, exists: (p: string) => boolean = existsSync,
  owners?: OwnersFor): Promise<string | null> {
  const targets = detectMerges(command, cwd);
  for (const t of targets) {
    if (t.unverifiable === 'graphql') return 'Merge through `gh api graphql` blocked: it cannot be tied to a PR to check its review. Merge with `gh pr merge <n>`.';
    if (t.unverifiable) return `Merge blocked: it is nested more than ${MAX_DEPTH} levels deep (\`bash -c\`, \`eval\`, \`$(…)\`), so the review check cannot tie it to a PR. Run \`gh pr merge <n>\` on its own.`;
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
      const args = ['pr', 'view', ...(t.ref ? [t.ref] : []), ...(t.repo ? ['--repo', t.repo] : []), '--json', 'headRefOid,url,files,changedFiles,comments,reviews'];
      view = JSON.parse(await run(args, runCwd, t.env ? { GH_REPO: t.env } : undefined)) as PrView;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return !exists(runCwd)
          ? `Merge of ${what} blocked: the directory ${runCwd} does not exist, so the review check did not run (this is not a fault in \`gh\`). Add \`-R owner/repo\` and run from a directory that exists.`
          : `Merge of ${what} blocked: \`gh\` is not on PATH, so the review check did not run. Install it or add it to PATH.`;
      }
      return `Merge of ${what} blocked: the review check did not run (${e instanceof Error ? e.message.split('\n')[0] : String(e)}), and there is no merge without it passing. `
        + 'Check that `gh` is logged in and the network is up, and try again.';
    }
    const v = verdictFor(view);
    if (v === 'approve') {
      const repo = PR_URL.exec(view.url ?? '')?.[1];
      const gate = repo && owners ? owners(repo) : null;
      const why = gate?.rules.length ? await ownersProblem(view, gate, run, runCwd, t.env ? { GH_REPO: t.env } : undefined) : null;
      if (!why) continue;
      return `Merge of ${what} blocked: ${why}`;
    }
    const sha = (view.headRefOid ?? '?').slice(0, 7);
    return `Merge of ${what} blocked: there is no recorded approve on the latest commit (\`${sha}\`). `
      + (v === 'changes' ? 'The latest review on this commit is `changes`. Fix, push, then a narrow review of the fixes (or, if that was already the narrow one, a `fixed-after-narrow` comment). ' : 'No comment or review was found with a `reviewed: <sha>` that matches this commit. ')
      + HOW;
  }
  return null;
}
