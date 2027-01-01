import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_ROOT } from '@company/shared';
import { checkMerge, companyRepo, contractGate, contractProblem, localTree, repoOfRemote, type GhRun, type Tarball } from '../src/index.ts';

const SHA = 'a'.repeat(40);
const FIXTURE = join(ENGINE_ROOT, 'fixtures', 'company-home');
const approve = `reviewed: ${SHA}\n\n**Decision: approve**\n`;
const gh = (repo: string): GhRun => async () => JSON.stringify({ headRefOid: SHA, url: `https://github.com/${repo}/pull/5`, comments: [{ body: approve, createdAt: '1' }], reviews: [], statusCheckRollup: [] });

/** The fixture company as the PR's tree, after `edit` (relative path → new text). */
const tree = (edit: Record<string, (s: string) => string> = {}): Tarball => async (_repo, _sha, dest) => {
  cpSync(FIXTURE, dest, { recursive: true });
  for (const [f, fn] of Object.entries(edit)) writeFileSync(join(dest, f), fn(readFileSync(join(dest, f), 'utf8')));
};
// my-company#635: a quote left unescaped inside a single-quoted YAML string in a charter's frontmatter.
const brokenQuote = { 'company/projects/shop.md': (s: string) => s.replace(/^---\n/, "---\nnote: 'it's broken'\n") };

test('a valid contract on the head passes', async () => {
  assert.equal(await contractProblem('o/company', SHA, tree()), null);
});

test('a broken YAML in a charter blocks, with the file and the line', async () => {
  const why = await contractProblem('o/company', SHA, tree(brokenQuote));
  assert.match(why ?? '', /check:contract` fails on the head \(`aaaaaaa`\)/);
  assert.match(why ?? '', /company\/projects\/shop\.md:2: invalid YAML/);
});

test('a tree that cannot be read blocks: no merge without the check', async () => {
  const why = await contractProblem('o/company', SHA, async () => { throw new Error('HTTP 404'); });
  assert.match(why ?? '', /did not run: the tree of `aaaaaaa` could not be read \(HTTP 404\)/);
});

test('a checker that crashes without errors blocks and says the check did not run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-contract-'));
  const crash = join(dir, 'crash.mjs');
  writeFileSync(crash, "console.error('TypeError: boom'); process.exit(2);\n");
  const why = await contractProblem('o/company', SHA, tree(), crash);
  assert.match(why ?? '', /^the contract check did not run \(Command failed/);
});

test('the deadline stops every step: a hung download ends at once, blocks, and leaves no temp folder', async () => {
  const before = readdirSync(tmpdir()).filter((f) => f.startsWith('merge-contract-')).length;
  const ac = new AbortController();
  const hung: Tarball = (_r, _s, _d, signal) => new Promise((_res, rej) => signal?.addEventListener('abort', () => rej(signal.reason)));
  setTimeout(() => ac.abort(), 50);
  const t0 = Date.now();
  const why = await contractProblem('o/company', SHA, hung, undefined, ac.signal);
  assert.ok(Date.now() - t0 < 2000, 'returns on the deadline, not after a step timeout');
  assert.match(why ?? '', /^the contract check did not run: the tree of `aaaaaaa` could not be read/);
  assert.equal(readdirSync(tmpdir()).filter((f) => f.startsWith('merge-contract-')).length, before);
  // A deadline already past: the checker does not start.
  const gone = AbortSignal.abort();
  assert.match(await contractProblem('o/company', SHA, tree(), undefined, gone) ?? '', /did not run/);
});

test('repoOfRemote reads https and ssh remotes, with or without .git', () => {
  assert.equal(repoOfRemote('https://github.com/o/company.git\n'), 'o/company');
  assert.equal(repoOfRemote('https://github.com/o/company'), 'o/company');
  assert.equal(repoOfRemote('git@github.com:o/company.git'), 'o/company');
  assert.equal(repoOfRemote('/srv/git/company'), null);
});

test('the merge gate: in the company repo a broken contract blocks and a valid one merges; other repos are not checked', async () => {
  const gate = (t: Tarball) => contractGate(async () => 'O/Company', t);
  const broken = await checkMerge('gh pr merge 5', process.cwd(), gh('o/company'), () => true, undefined, gate(tree(brokenQuote)));
  assert.match(broken ?? '', /^Merge of the current repo#5 blocked: `check:contract` fails on the head/);
  assert.equal(await checkMerge('gh pr merge 5', process.cwd(), gh('o/company'), () => true, undefined, gate(tree())), null);
  assert.equal(await checkMerge('gh pr merge 5', process.cwd(), gh('o/other'), () => true, undefined, gate(tree(brokenQuote))), null);
  assert.equal(await checkMerge('gh pr merge 5', process.cwd(), gh('o/company'), () => true, undefined, contractGate(async () => null, tree(brokenQuote))), null,
    'no company checkout: nothing to tie the gate to');
});

test('companyRepo reads the origin of a checkout; a directory that is not one is null', async () => {
  assert.equal(await companyRepo('/'), null);
});

// The tree from the company's own git repo (task 3995).
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
/** An `origin` with the fixture company on main, and `home`, a clone of it. `commit` adds one on a new branch of `dir`. */
function repos() {
  const dir = mkdtempSync(join(tmpdir(), 't-contract-git-'));
  const origin = join(dir, 'origin');
  const home = join(dir, 'home');
  cpSync(FIXTURE, origin, { recursive: true });
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'main');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(dir, 'clone', '-q', origin, home);
  const commit = (at: string, edit: (s: string) => string) => {
    git(at, 'checkout', '-q', '-b', 'pr');
    const f = join(at, 'company/projects/shop.md');
    writeFileSync(f, edit(readFileSync(f, 'utf8')));
    git(at, 'commit', '-qam', 'pr');
    const sha = git(at, 'rev-parse', 'HEAD');
    git(at, 'checkout', '-q', 'main');
    return sha;
  };
  return { dir, origin, home, commit };
}
/** What must not move in the company's checkout: its HEAD, its files, its refs, FETCH_HEAD. */
const state = (home: string) => [git(home, 'rev-parse', 'HEAD'), git(home, 'status', '--porcelain'), git(home, 'for-each-ref'), existsSync(join(home, '.git', 'FETCH_HEAD'))];
const noDownload: Tarball = async () => { throw new Error('downloaded'); };
const broken = brokenQuote['company/projects/shop.md'];

test('a head that is in the local repo is read from it: no fetch, no download, the checkout is left alone', async () => {
  const { dir, home, commit } = repos();
  const bad = commit(home, broken);
  const good = git(home, 'rev-parse', 'main');
  git(home, 'remote', 'set-url', 'origin', join(dir, 'gone'));
  const wt = join(dir, 'wt');
  git(home, 'worktree', 'add', '-q', '--detach', wt, 'main');
  const before = state(home);
  // main is checked out and valid; the PR's head is not, and it is the head that is checked. From a worktree too.
  for (const at of [home, wt]) {
    assert.equal(await contractProblem('o/company', good, localTree(at, noDownload)), null);
    assert.match(await contractProblem('o/company', bad, localTree(at, noDownload)) ?? '', /shop\.md:2: invalid YAML/);
  }
  assert.deepEqual(state(home), before);
});

test('a head that is missing locally is fetched by its id, with no ref left behind, and the next try needs no network', async () => {
  const { dir, origin, home, commit } = repos();
  const bad = commit(origin, broken);
  assert.throws(() => git(home, 'cat-file', '-e', bad));
  const before = state(home);
  assert.match(await contractProblem('o/company', bad, localTree(home, noDownload)) ?? '', /shop\.md:2: invalid YAML/);
  assert.deepEqual(state(home), before);
  git(home, 'remote', 'set-url', 'origin', join(dir, 'gone'));
  assert.match(await contractProblem('o/company', bad, localTree(home, noDownload)) ?? '', /shop\.md:2: invalid YAML/);
});

test('a replace ref in the local repo does not change what is checked', async () => {
  const { home, commit } = repos();
  const bad = commit(home, broken);
  git(home, 'replace', bad, 'main');
  assert.match(await contractProblem('o/company', bad, localTree(home, noDownload)) ?? '', /invalid YAML/);
});

test('no local tree: the download is the fallback, and when it fails too the merge is blocked with both reasons', async () => {
  const { home } = repos();
  assert.equal(await contractProblem('o/company', SHA, localTree(home, tree())), null);
  assert.match(await contractProblem('o/company', SHA, localTree(home, tree(brokenQuote))) ?? '', /invalid YAML/);
  assert.match(await contractProblem('o/company', SHA, localTree(home, noDownload)) ?? '',
    /did not run: the tree of `aaaaaaa` could not be read \(downloaded; from .*: Command failed: git .* fetch /);
});

test('past the deadline neither the fetch nor the download starts, and the merge is blocked', async () => {
  const { home } = repos();
  let downloads = 0;
  const ac = new AbortController();
  const dest = join(mkdtempSync(join(tmpdir(), 't-contract-')), 'tree');
  mkdirSync(dest);
  const reading = localTree(home, async () => { downloads++; })('o/company', SHA, dest, ac.signal);
  ac.abort();
  await assert.rejects(reading);
  assert.equal(downloads, 0);
});
