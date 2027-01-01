// The company's contract (company/, memory/) is checked before a PR in its repo merges, not only at the deploy
// (task 3282). On 16/12 a charter with a broken YAML quote passed review in the company's repo, which has no CI of its
// own, and only the deploy's check:contract caught it, by failing and rolling back. The merge gate already runs on every
// merge a worker makes, so it runs the same checker on the PR's head: the tree of that commit, read without touching any
// checkout, and `scripts/check-contract.mjs` of this engine on it. The tree comes from the company's own checkout
// (`localTree`), and from `gh api …/tarball/<sha>` only when that fails: on a loaded server the download alone took most
// of the gate's 8 seconds, and merges were blocked for time.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_ROOT } from '@company/shared';

/** Writes the tree of `repo` at `sha` into `dest` (its files at the root of `dest`); stops when `signal` aborts. */
export type Tarball = (repo: string, sha: string, dest: string, signal?: AbortSignal) => Promise<void>;
/** Why the contract fails on a PR's head, or null when it passes or the repo is not the company's. */
export type ContractCheck = (repo: string, sha: string) => Promise<string | null>;

export const CHECKER = join(ENGINE_ROOT, 'scripts', 'check-contract.mjs');
/** How many of the checker's errors the deny reason quotes. */
const SHOWN = 5;

const run = (cmd: string, args: string[], opts: { timeout?: number; encoding?: 'buffer'; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}) =>
  new Promise<{ stdout: string | Buffer; stderr: string }>((res, rej) => {
    execFile(cmd, args, { timeout: opts.timeout ?? 6000, maxBuffer: 128 * 1024 * 1024, encoding: opts.encoding ?? 'utf8', signal: opts.signal, env: opts.env },
      (err, stdout, stderr) => (err ? rej(Object.assign(err, { stdout, stderr: String(stderr) })) : res({ stdout, stderr: String(stderr) })));
  });

export const ghTarball: Tarball = async (repo, sha, dest, signal) => {
  const { stdout } = await run('gh', ['api', `repos/${repo}/tarball/${sha}`], { encoding: 'buffer', signal });
  const file = join(dest, '..', 'tree.tgz');
  writeFileSync(file, stdout as Buffer);
  // GitHub's tarball wraps the tree in one folder (`<owner>-<repo>-<sha>/`).
  await run('tar', ['-xzf', file, '--strip-components=1', '-C', dest], { signal });
};

/** The tree from the git repo of `home` (the company's checkout or a worktree of it), by the commit's own id, so it is
 *  exactly the PR's head. A commit that is not there yet (pushed from another machine) is fetched from `origin` first:
 *  objects only, with no ref, no FETCH_HEAD and no gc. They stay, so a merge
 *  that ran out of time after a slow fetch is quick on the next try. `fallback` when the local repo cannot give the tree. */
export function localTree(home: string, fallback: Tarball = ghTarball): Tarball {
  // No replace refs: they would put another tree under the same id. No prompt: there is no one to answer it.
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' };
  const git = (args: string[], signal?: AbortSignal, timeout?: number) => run('git', ['-C', home, ...args], { env, signal, timeout });
  return async (repo, sha, dest, signal) => {
    try {
      try { await git(['cat-file', '-e', `${sha}^{commit}`], signal); }
      catch {
        signal?.throwIfAborted();
        await git(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head',
          '--no-recurse-submodules', '--refmap=', 'origin', sha], signal, 3000); // leaves the download most of the gate's 8 seconds
      }
      const file = join(dest, '..', 'tree.tar');
      await git(['archive', '--format=tar', '-o', file, sha], signal);
      await run('tar', ['-xf', file, '-C', dest], { signal });
    } catch (local) {
      signal?.throwIfAborted();
      try { await fallback(repo, sha, dest, signal); }
      catch (e) { throw new Error(`${firstLine(e)}; from ${home}: ${firstLine(local)}`); }
    }
  };
}

/** owner/name of a GitHub remote URL (https or ssh, with or without `.git`), or null. */
export function repoOfRemote(url: string): string | null {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1]! : null;
}

/** The company's repo: the `origin` of COMPANY_HOME's checkout. null when it is not a git checkout of GitHub. */
export async function companyRepo(home: string): Promise<string | null> {
  try { return repoOfRemote(String((await run('git', ['-C', home, 'remote', 'get-url', 'origin'], { timeout: 2000 })).stdout)); }
  catch { return null; }
}

/** Runs the checker on the tree of `repo` at `sha`. A check that could not run blocks too: there is no merge without it.
 *  `signal`: the merge gate's deadline. Every step stops on it, so the hook never outlives its own timeout (a hook
 *  Claude Code kills for time does not block, and the merge would go through). */
export async function contractProblem(repo: string, sha: string, tarball: Tarball = ghTarball, checker = CHECKER, signal?: AbortSignal): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), 'merge-contract-'));
  const tree = join(dir, 'tree');
  try {
    try {
      mkdirSync(tree);
      signal?.throwIfAborted();
      await tarball(repo, sha, tree, signal);
    } catch (e) {
      return `the contract check did not run: the tree of \`${sha.slice(0, 7)}\` could not be read (${firstLine(e)}). Try again.`;
    }
    try {
      signal?.throwIfAborted();
      await run(process.execPath, [checker, tree], { signal });
      return null;
    } catch (e) {
      const errors = String((e as { stderr?: string }).stderr ?? '').split('\n').filter((l) => l.startsWith('error ')).map((l) => l.slice(6));
      if (!errors.length) return `the contract check did not run (${firstLine(e)}). Try again.`;
      return `\`check:contract\` fails on the head (\`${sha.slice(0, 7)}\`), and the next deploy would fail and roll back on it: `
        + errors.slice(0, SHOWN).join('; ') + (errors.length > SHOWN ? `; and ${errors.length - SHOWN} more` : '')
        + '. Fix it and push; to see all of it: `node <agent-company>/scripts/check-contract.mjs <the worktree>`.';
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The check for the merge gate: the contract only for a PR in the company's repo (`company`, read once), every other
 *  repo passes. */
export function contractGate(company: () => Promise<string | null>, tarball?: Tarball, signal?: AbortSignal): ContractCheck {
  let mine: Promise<string | null> | undefined;
  return async (repo, sha) => {
    const repoOfCompany = await (mine ??= company());
    if (!repoOfCompany || repoOfCompany.toLowerCase() !== repo.toLowerCase()) return null;
    return contractProblem(repo, sha, tarball, CHECKER, signal);
  };
}

function firstLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split('\n')[0]!;
}
