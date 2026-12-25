import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_ROOT } from '@company/shared';
import { checkMerge, companyRepo, contractGate, contractProblem, repoOfRemote, type GhRun, type Tarball } from '../src/index.ts';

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
