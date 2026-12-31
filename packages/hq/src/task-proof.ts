// "Done" with proof: what must be true at the end of a task (open_team `done_when`), what its worker says was proven and what was
// not checked (status `proof`, `not_checked`, `stopped`), and what hq checks itself before the task closes: no uncommitted work in
// its worktree, and a merged PR. The scheduler calls missingProof once, from finishByWorker.
import { prNumber, prRepo } from './awaiting.ts';
import type { Store } from './store.ts';
import type { TaskRow } from './scheduler.ts';
import { execFile } from './spawner.ts';

export const MAX_CHECKS = 3;
const CHECK_CHARS = 200, FILES_SHOWN = 10;
const RETRY_MS = 3000;

type Meta = Pick<Store, 'getMeta' | 'setMeta'>;
interface Checks { checks: string[]; no_code: boolean }
/** An item of `proof` as it was sent; `check` is empty when the item does not name its condition. */
interface Said { check: string; proven: boolean | null; how: string }
/** What hq could not check itself: whether the change is in the code, whether uncommitted work was left. */
export type Unverified = 'pr' | 'files';
/** The worker's last `status` done, as it was sent; `unverified` and `unmet` (what kept the task open) are hq's, written by missingProof. */
interface Claim { op: string; pr: string | null; proof: Said[]; not_checked: string[]; stopped: string | null; unverified: Unverified[]; unmet: Unverified[] }

/** What the owner sees when the task closed. `proven` null: the worker did not say. */
export interface TaskProof {
  checks: { text: string; proven: boolean | null; how: string | null }[];
  not_checked: string[]; stopped: string | null; unverified: Unverified[];
  /** What was missing when the worker finished, in a task its lead closed. */
  unmet: Unverified[];
}

const line = (v: unknown, max = CHECK_CHARS): string => {
  const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};
const lines = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x) => line(x)).filter(Boolean);
const read = <T>(store: Pick<Store, 'getMeta'>, key: string): T | null => {
  const raw = store.getMeta(key);
  return raw ? JSON.parse(raw) as T : null;
};
const checksKey = (id: number) => `task-checks:${id}`, claimKey = (id: number) => `task-proof:${id}`;
const checksOf = (store: Pick<Store, 'getMeta'>, id: number): Checks => read<Checks>(store, checksKey(id)) ?? { checks: [], no_code: false };

/** Keeps what open_team said; a ticket opened again fills in what was missing. Returns a warning for whoever opened the task; null = none. */
export function recordChecks(store: Meta, id: number, a: Record<string, unknown>): string | null {
  const given = lines(a.done_when), had = checksOf(store, id);
  const now: Checks = { checks: had.checks.length ? had.checks : given.slice(0, MAX_CHECKS), no_code: had.no_code || a.no_code === true };
  if (now.checks.length || now.no_code) store.setMeta(checksKey(id), JSON.stringify(now));
  if (!had.checks.length && given.length > MAX_CHECKS) return `Only the first ${MAX_CHECKS} of \`done_when\` were kept: ${given.length} is more than the owner reads.`;
  // A proposal is an idea: what must be true at its end is not known yet.
  return now.checks.length || a.proposal === true ? null
    : 'The task was opened without `done_when` (what must be true at the end), so closing it will not show what was proven. One line is enough: send it to the worker with `tell`, and it names it in `proof` as `check`.';
}

const HELD = 'Their text is left out on purpose, like the brief: ask whoever opened the task what they are.';

/** The part of the task's message about how it closes; null when there is nothing special about it. `words: false`: only how
 *  many conditions there are, for a task whose brief is held back (scheduler.ts, after a safeguards' stop). */
export function checksNote(store: Pick<Store, 'getMeta'>, id: number, o: { words?: boolean } = {}): string | null {
  const { checks, no_code } = checksOf(store, id);
  const parts = [
    no_code ? '**No code in this task** (research, design): no PR, code review or merge, so skip those steps. The result is what you report.' : '',
    checks.length && o.words !== false ? ['**Done when:**', ...checks.map((c, i) => `${i + 1}. ${c}`), '',
      'When you close with `status` done, say for each one in `proof`, in this order or with its exact text in `check`, whether it was proven and how, and list in `not_checked` what you did not check. "Not proven" is a good answer when it is the truth: the owner sees it.'].join('\n') : '',
    checks.length && o.words === false ? `**Done when:** ${checks.length} condition(s) are recorded for this task. ${HELD} When you close with \`status\` done, give ${checks.length} item(s) in \`proof\`, in order and without \`check\`.` : '',
  ].filter(Boolean);
  return parts.length ? parts.join('\n\n') : null;
}

/** Keeps what the worker said with status done. Only the last one counts, and hq checks again. `found`: what a check at the call already saw. */
export function recordClaim(store: Meta, id: number, op: string, a: Record<string, unknown>, found?: Found | null): void {
  store.setMeta(claimKey(id), JSON.stringify({ ...claimOf(op, a), ...(found ? { unverified: found.unverified, unmet: found.unmet } : {}) }));
}

function claimOf(op: string, a: Record<string, unknown>): Claim {
  return {
    op, pr: prNumber(a.pr) ? String(a.pr).trim() : null, not_checked: lines(a.not_checked), stopped: line(a.stopped) || null, unverified: [], unmet: [],
    proof: (Array.isArray(a.proof) ? a.proof as unknown[] : []).map((x) => {
      const p = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>, how = line(p.how);
      // "Proven" with no word on how is not an answer; "not proven" may stand alone.
      return { check: line(p.check), proven: typeof p.proven === 'boolean' && (how || !p.proven) ? p.proven : null, how };
    }),
  };
}

/** The conditions are shown to the worker with a number, and it may copy that too, or close the line with a period. */
const bare = (t: string): string => t.replace(/^\d+[.)]\s+/, '').replace(/\s*\.$/, '');
/**
 * Which item answers which recorded condition: by its text in `check`, then the items without `check` in order. An item that names
 * another condition is never read as the answer to a recorded one: it is in `rest`, with the items that were left over.
 */
function match(checks: string[], proof: Said[]): { answers: (Said | null)[]; rest: Said[] } {
  const answers: (Said | null)[] = checks.map(() => null), left = new Set(proof);
  const take = (i: number, x: Said | undefined) => { if (x) { answers[i] = x; left.delete(x); } };
  checks.forEach((c, i) => take(i, [...left].find((x) => x.check && bare(x.check) === bare(c))));
  checks.forEach((_, i) => { if (!answers[i]) take(i, [...left].find((x) => !x.check)); });
  return { answers, rest: [...left] };
}

/** What the owner sees about a task that closed; null = nothing to say. */
export function taskProof(store: Pick<Store, 'getMeta'>, id: number): TaskProof | null {
  const { checks } = checksOf(store, id), c = read<Claim>(store, claimKey(id));
  const { answers, rest } = match(checks, c?.proof ?? []);
  // An item that never got its name (the lead closed the task) is shown by what the worker wrote in it.
  const more = rest.flatMap((x) => (x.check ? [{ text: x.check, proven: x.proven, how: x.how || null }] : x.how ? [{ text: x.how, proven: x.proven, how: null }] : []));
  const out: TaskProof = {
    checks: [...checks.map((text, i) => ({ text, proven: answers[i]?.proven ?? null, how: answers[i]?.how || null })), ...more],
    not_checked: c?.not_checked ?? [], stopped: c?.stopped ?? null, unverified: c?.unverified ?? [], unmet: c?.unmet ?? [],
  };
  return out.checks.length || out.not_checked.length || out.stopped || out.unverified.length || out.unmet.length ? out : null;
}

/** The same in two or three short lines, for the message he gets when the task closes. */
export function proofLines(p: TaskProof | null): string {
  if (!p) return '';
  const some = (l: string[]) => `${l.slice(0, 2).join(' · ')}${l.length > 2 ? ` ועוד ${l.length - 2}` : ''}`;
  const open = p.checks.filter((c) => !c.proven).map((c) => c.text);
  return [
    p.stopped ? `נעצרה בכוונה: ${p.stopped}` : '',
    p.checks.length ? open.length ? `לא הוכח: ${some(open)}` : 'כל מה שהוגדר מראש הוכח' : '',
    p.not_checked.length ? `לא נבדק: ${some(p.not_checked)}` : '',
    ...p.unmet.map((u) => u === 'pr' ? 'כשהעובד סיים, השינוי עוד לא נכנס לקוד' : 'כשהעובד סיים, נשארה עבודה שלא נשמרה'),
    ...p.unverified.map((u) => u === 'pr' ? 'השרת לא הצליח לוודא שהשינוי נכנס לקוד' : 'השרת לא הצליח לוודא שלא נשארה עבודה שלא נשמרה'),
  ].filter(Boolean).map((l) => `\n${l}`).join('');
}

export interface ProofDeps {
  store: Meta;
  /** git in the task's worktree, on the machine it is on. */
  git: (t: TaskRow, args: string[]) => Promise<string>;
  /** `gh api <args>`. */
  gh: (args: string[]) => Promise<string>;
  /** The repo a PR given as a bare number is in; null when it can't be told. */
  prRepo: (t: TaskRow, pr: string) => string | null;
  /** The repo of the task's worktree, and its main branch. */
  base: (t: TaskRow) => { repo: string | null; branch: string };
  /** The task's brief is held back after a safeguards' stop, so its conditions are not quoted to the worker. */
  held?: (t: TaskRow) => boolean;
  retryMs?: number;
  /** What is missing about the decisions its worker made (decisions.ts missing). `op`: the status that asked to close. */
  decisions?: (t: TaskRow, op: string) => string | null;
}

export const ghApi = (args: string[]): Promise<string> => new Promise((resolve, reject) => {
  execFile('gh', ['api', ...args], { timeout: 15_000 }, (err, out, stderr) => (err ? reject(new Error((stderr || err.message).trim().slice(0, 300))) : resolve(out)));
});

interface Pr { url: string; merged: boolean; state: string }
/** A failed read is tried once more; then it throws, and the task closes marked as not verified. */
async function ask<T>(d: ProofDeps, args: string[]): Promise<T> {
  const once = async () => JSON.parse(await d.gh(args)) as T;
  try { return await once(); } catch (e) {
    if (/HTTP 4(04|22)/.test((e as Error).message)) throw e;
    await new Promise((r) => { setTimeout(r, d.retryMs ?? RETRY_MS); });
    return once();
  }
}

async function reportedPr(d: ProofDeps, t: TaskRow, pr: string): Promise<string | null> {
  const n = prNumber(pr)!, repo = prRepo(pr) ?? d.prRepo(t, n);
  if (!repo) throw new Error(`the repo of PR ${n} is not known`);
  const url = `https://github.com/${repo}/pull/${n}`;
  let r: Pr;
  try { r = await ask<Pr>(d, [`repos/${repo}/pulls/${n}`, '--jq', '{merged, state}']); } catch (e) {
    // The worker here uses the same GitHub login as hq; one on another machine may see what hq does not.
    if (/HTTP 404/.test((e as Error).message) && (!t.machine || t.machine === 'local')) return `The PR you reported does not exist: ${url}. Report the right one in \`pr\`.`;
    throw e;
  }
  return r.merged ? null : `The PR you reported is not merged (it is ${r.state}): ${url}.`;
}

/** Fine when the worktree has no commits of its own, else GitHub knows the PRs its last commit is in. */
async function commitsInPr(d: ProofDeps, t: TaskRow): Promise<string | null> {
  const { repo, branch } = d.base(t);
  const ahead = Number((await d.git(t, ['rev-list', '--count', `origin/${branch}..HEAD`])).trim());
  if (!ahead) return null;
  // A branch that took `main` in after its PR was squash-merged has a merge commit that is in no PR, and nothing that `main` does not have.
  if (!(await d.git(t, ['diff', '--name-only', `origin/${branch}...HEAD`])).trim()) return null;
  if (!repo) throw new Error('the repo of the worktree is not known');
  const head = (await d.git(t, ['rev-parse', 'HEAD'])).trim();
  let prs: Pr[];
  try { prs = await ask<Pr[]>(d, [`repos/${repo}/commits/${head}/pulls`, '--jq', '[.[] | {url: .html_url, merged: (.merged_at != null), state}]']); } catch (e) {
    // 422: GitHub does not have the commit, so it was never pushed.
    if (!/HTTP 422/.test((e as Error).message)) throw e;
    prs = [];
  }
  if (prs.some((p) => p.merged)) return null;
  return prs.length ? `The PR of your work is not merged (it is ${prs[0]!.state}): ${prs[0]!.url}.`
    : `Your branch has ${ahead} commit(s) that are not in \`${branch}\`, and your last commit is in no PR. Report the merged PR in \`pr\`. If all of it is merged already, run \`git fetch origin\` and merge \`origin/${branch}\` into your branch.`;
}

async function uncommitted(d: ProofDeps, t: TaskRow): Promise<string | null> {
  // A directory whose .git is gone: git would answer for the checkout around it.
  if ((await d.git(t, ['rev-parse', '--show-prefix'])).trim()) throw new Error('not the top of a worktree');
  const files = (await d.git(t, ['status', '--porcelain', '--untracked-files=all'])).split('\n').filter((l) => l.trim());
  if (!files.length) return null;
  return `There are ${files.length} uncommitted file(s) in your worktree. Commit and merge what belongs to the task, and delete the rest:\n${
    files.slice(0, FILES_SHOWN).map((f) => `  \`${f}\``).join('\n')}${files.length > FILES_SHOWN ? `\n  and ${files.length - FILES_SHOWN} more` : ''}`;
}

/** The check itself broke, so nothing was verified. */
export function markUnverified(store: Meta, id: number): void {
  const c = read<Claim>(store, claimKey(id));
  if (c) store.setMeta(claimKey(id), JSON.stringify({ ...c, unverified: ['pr', 'files'], unmet: [] }));
}

/** What one look at the task found: what is missing, what could not be read, and what of the change is not in yet. */
export interface Found { missing: string[]; unverified: Unverified[]; unmet: Unverified[] }

/** The look at the call itself, before the status is stored: the same checks as at the end of the turn, but the decisions. */
export async function proofAtCall(d: ProofDeps, t: TaskRow, op: string, a: Record<string, unknown>): Promise<Found> {
  const c = claimOf(op, a);
  return c.stopped ? { missing: [], unverified: [], unmet: [] } : look(d, t, c);
}

async function look(d: ProofDeps, t: TaskRow, c: Claim): Promise<Found> {
  const { checks, no_code } = checksOf(d.store, t.id);
  const missing: string[] = [], unverified: Unverified[] = [], unmet: Unverified[] = [];
  const check = async (what: Unverified, run: () => Promise<string | null>) => {
    try { const m = await run(); if (m) { missing.push(m); unmet.push(what); } } catch { unverified.push(what); }
  };
  if (t.worktree && !no_code) await check('files', () => uncommitted(d, t));
  // A merged PR says nothing about commits made after it, so the worktree's own are looked up too.
  await check('pr', async () => (c.pr ? await reportedPr(d, t, c.pr) : null) ?? (t.worktree && !no_code ? await commitsInPr(d, t) : null));
  const { answers, rest } = match(checks, c.proof);
  const held = d.held?.(t) ?? false;
  const silent = checks.flatMap((text, i) => (typeof answers[i]?.proven === 'boolean' ? [] : [`  ${i + 1}. ${held ? '(text left out)' : text}`]));
  if (silent.length) {
    missing.push(`\`proof\` does not say about:\n${silent.join('\n')}\n${held ? `${HELD}\n` : ''}Give one item for each of the ${checks.length}, in order${held ? ' and without `check`' : ' or with its exact text in `check`'}: \`{"proven": true, "how": "..."}\`, or \`{"proven": false, "how": "why not"}\`.`);
  }
  const unnamed = rest.filter((x) => !x.check).length, unsaid = rest.filter((x) => x.check && x.proven === null);
  if (unnamed) missing.push(`${unnamed} item(s) in \`proof\` are about a condition that is not recorded in the task. Name it: \`{"check": "what had to be true", "proven": true, "how": "..."}\`.`);
  if (unsaid.length) missing.push(`These items in \`proof\` do not say whether it was proven and how:\n${unsaid.map((x) => `  "${x.check}"`).join('\n')}\nAdd \`"proven": true\` with \`how\`, or \`"proven": false\`.`);
  return { missing, unverified, unmet };
}

export const notClosed = (missing: string[]): string => `The task was not closed. What is missing:\n${missing.map((m) => `- ${m}`).join('\n')}\n\n`
  + 'Then send `status` with `state: "done"` again, with all its fields. If the PR waits for someone else to merge it, wait and send it once it is merged. If the work ends here on purpose without this (it was dropped, or an experiment that is not merged), send it with `stopped`: one line on why, in the owner\'s language. The owner sees it.';

/**
 * What keeps a task from closing on its worker's word, as the message to the worker; null = it may close. What could not be read
 * does not hold the task: it is kept in the proof, and the owner sees that it was not verified.
 */
export async function missingProof(d: ProofDeps, t: TaskRow): Promise<string | null> {
  for (;;) {
    const c = read<Claim>(d.store, claimKey(t.id));
    if (!c || c.stopped) return null;
    const { missing, unverified, unmet } = await look(d, t, c);
    const decisions = d.decisions?.(t, c.op);
    if (decisions) missing.push(decisions);
    // A newer status done came in meanwhile: that one is checked.
    if (read<Claim>(d.store, claimKey(t.id))?.op !== c.op) continue;
    d.store.setMeta(claimKey(t.id), JSON.stringify({ ...c, unverified, unmet }));
    if (!missing.length) return null;
    return notClosed(missing);
  }
}
