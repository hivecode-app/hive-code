// PreToolUse merge gate (dir-0011): a PR merges only when a review comment on its LAST commit says approve,
// or, after the one narrow review found a regression in the fixes, when the author's comment names the commit that fixed it;
// and only when no CI check on that commit is failing, still running or cancelled. A commit with no checks at all
// (a repo without CI) passes on the review alone.
// `detectMerges` is pure and synchronous (every Bash call pays for it); only a command that merges pays for `gh`.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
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
  /** A merge we cannot tie to a PR (GraphQL mutation): blocked. */
  unverifiable?: boolean;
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
          if (/mergePullRequest|enablePullRequestAutoMerge/.test(a)) out.push({ ref: undefined, cwd, unverifiable: true });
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
interface PrView { headRefOid?: string; comments?: Dated[]; reviews?: Dated[]; statusCheckRollup?: Check[] | null }

export interface CiState { failing: string[]; running: string[]; cancelled: string[]; unknown: string[] }

const CI_PASS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
/** A newer run that ended like this did not check the commit, so it does not replace a cancelled one. */
const NO_VERDICT = new Set(['SKIPPED', 'NEUTRAL', 'CANCELLED']);
const CI_FAIL = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);
const CI_RUNNING = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED', 'EXPECTED']);

/** Check names come from the repo's workflows and outside services, and go into the text a worker reads. */
const clean = (x: string): string => {
  const t = x.replace(/[^\p{L}\p{N} ._/():,#@+-]/gu, '?');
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

const MARKER = /(?<![\w-])reviewed:[ \t]*([0-9a-f]{7,40})\b|ship-step-4:[ \t]*reviewed[ \t]+([0-9a-f]{7,40})\b/gi;
// The one narrow review (on the fixes of the full one), as the reviewer skill writes it. After it there is no further round:
// a regression it found is fixed with a test, and the author marks that commit `fixed-after-narrow: <sha>` (01/11/2026).
// Both only in the skill's exact shape: the heading on the comment's first line and `reviewed:` on its second, its decision
// `changes`; the mark a whole line of its own. A quoted template or a sentence that mentions them counts for nothing.
// Hebrew or English heading (t1541: worker instructions are English): `## סקירה מצומצמת` or `## Narrow review`.
const NARROW = /^##[ \t]*(?:סקירה מצומצמת(?![\u0590-\u05ff])|narrow review\b)[^\n]*\nreviewed:[ \t]*[0-9a-f]{7,40}[ \t]*\n/i;
const FIXED = /^[ \t]*`?fixed-after-narrow:[ \t]*([0-9a-f]{7,40})`?[ \t]*$/gim;
// A whole line only: a `changes` comment that quotes the string inside a sentence must not pass.
// `**החלטה: approve**` or `**Decision: approve**`.
const DECISION = /^\*\*(?:החלטה|decision): (approve|changes)\*\*[ \t]*$/im;

/** The verdict of the latest comment/review that names `oid`: 'approve', 'changes', or null when none does. */
export function verdictFor(view: PrView): 'approve' | 'changes' | null {
  const oid = (view.headRefOid ?? '').toLowerCase();
  if (!oid) return null;
  const items = [...(view.comments ?? []), ...(view.reviews ?? [])]
    .map((x, n) => ({ body: x.body ?? '', t: x.createdAt ?? x.submittedAt ?? '', n }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.n - b.n));
  let verdict: 'approve' | 'changes' | null = null;
  let narrow = false; // a narrow review was posted before this item
  for (const it of items) {
    for (const m of it.body.matchAll(MARKER)) {
      const sha = (m[1] ?? m[2] ?? '').toLowerCase();
      if (!oid.startsWith(sha)) continue;
      if (m[2]) { verdict = 'approve'; continue; } // the lumo mark: written only once the findings are closed
      const d = DECISION.exec(it.body.replace(/\r/g, '').slice(m.index! + m[0].length));
      verdict = d && d[1]!.toLowerCase() === 'approve' ? 'approve' : 'changes';
    }
    const body = it.body.replace(/\r/g, '').trimStart();
    // A fix after a narrow review that asked for changes; before one it counts for nothing.
    if (narrow) for (const m of body.matchAll(FIXED)) if (oid.startsWith(m[1]!.toLowerCase())) verdict = 'approve';
    if (NARROW.test(body) && DECISION.exec(body)?.[1]!.toLowerCase() === 'changes') narrow = true;
  }
  return verdict;
}

const HOW = 'Launch an independent reviewer per `skills/reviewer` (a subagent with no edit tools); it writes a comment on the PR with the line '
  + '`reviewed: <headRefOid>` followed by `**Decision: approve**`. After fixes: one narrow review of the fixes\' diff, with a new `reviewed:`. '
  + 'After the narrow review there is no further round: fix a regression with a test, wait for CI, and write a comment on the PR with `fixed-after-narrow: <headRefOid>`.';

export const defaultGh: GhRun = (args, cwd, env) => new Promise((res, rej) => {
  execFile('gh', args, { cwd, env: { ...process.env, ...env }, timeout: 6000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? rej(err) : res(stdout)));
});

/** The deny reason when the command merges a PR without an approve on its head commit, or while CI on that commit
 *  failed, is still running or was cancelled; null otherwise. A check that did not run blocks too (no fail-open). */
export async function checkMerge(command: string, cwd: string, run: GhRun = defaultGh, exists: (p: string) => boolean = existsSync): Promise<string | null> {
  const targets = detectMerges(command, cwd);
  for (const t of targets) {
    if (t.unverifiable) return 'Merge through `gh api graphql` blocked: it cannot be tied to a PR to check its review. Merge with `gh pr merge <n>`.';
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
      const args = ['pr', 'view', ...(t.ref ? [t.ref] : []), ...(t.repo ? ['--repo', t.repo] : []), '--json', 'headRefOid,comments,reviews,statusCheckRollup'];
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
    const v = verdictFor(view);
    const ci = Array.isArray(view.statusCheckRollup) ? ciReason(ciState(view.statusCheckRollup), t.ref)
      : '`gh` did not return the CI checks of the latest commit, and there is no merge without them. Update `gh` and try again.';
    if (v === 'approve' && !ci) continue;
    if (v === 'approve') return `Merge of ${what} blocked: ${ci}`;
    const sha = (view.headRefOid ?? '?').slice(0, 7);
    return `Merge of ${what} blocked: there is no recorded approve on the latest commit (\`${sha}\`). `
      + (v === 'changes' ? 'The latest review on this commit is `changes`. Fix, push, then a narrow review of the fixes (or, if that was already the narrow one, a `fixed-after-narrow` comment). ' : 'No comment or review was found with a `reviewed: <sha>` that matches this commit. ')
      + HOW + (ci ? ` Also: ${ci}` : '');
  }
  return null;
}
