// scripts/ci-tests.mjs and the workflow that runs it: every test file runs once, and a part that did not pass stops a merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { SUITES, check, problems, split, testFiles } from './ci-tests.mjs';

const REPO = join(import.meta.dirname, '..');
const workflow = parse(readFileSync(join(REPO, '.github/workflows/company-ci.yml'), 'utf8'));
const GATE = 'company-ci';
const parts = Object.entries(workflow.jobs).filter(([name]) => name !== GATE);

/** A repo with these files, as git sees them. */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-tests-'));
  execFileSync('git', ['init', '--quiet', dir]);
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  return dir;
}

test('every test file of the repo is in exactly one suite', () => {
  const files = testFiles(REPO);
  assert.ok(files.length > 200, `${files.length} files`);
  for (const f of files) assert.equal(Object.values(SUITES).filter((s) => s.files.test(f)).length, 1, f);
});

test('split: every file in one shard, whatever their number, and the same split each time', () => {
  const size = (f) => Number(f.slice(1)) % 7;
  for (const n of [0, 1, 5, 100]) for (const shards of [1, 2, 3]) {
    const files = Array.from({ length: n }, (_, i) => `f${i}`);
    const out = split(files, shards, size);
    assert.equal(out.length, shards);
    assert.deepEqual(out.flat().sort(), [...files].sort());
    assert.deepEqual(split([...files].reverse(), shards, size), out);
  }
});

test('problems: a file that did not run, ran twice, or is not known', () => {
  const ran = (...files) => files.map((file) => ({ file, tests: 1, skipped: 0 }));
  assert.deepEqual(problems(['a', 'b'], ran('b', 'a')), []);
  assert.deepEqual(problems(['a', 'b'], ran('a')), ['b did not run']);
  assert.deepEqual(problems(['a', 'b'], ran('a', 'b', 'a')), ['a ran 2 times']);
  assert.deepEqual(problems(['a'], ran('a', 'x')), ['x ran, and is not a test file of the repo']);
});

test('a new test file runs by itself, a file with no test in it is caught, and so is one no suite picks up', () => {
  const passing = "import { test } from 'node:test'; test('t', () => {}); test('s', { skip: true }, () => {});\n";
  const dir = repo({ 'scripts/a.test.mjs': passing, 'scripts/new.test.mjs': passing });
  const script = `import { run } from ${JSON.stringify(join(REPO, 'scripts/ci-tests.mjs'))}; process.exitCode = run(process.cwd(), 'scripts', +process.argv[1], 2, 'ran');`;
  const shard = (n) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // or the run inside is taken for a part of this one
    return spawnSync(process.execPath, ['--input-type=module', '-e', script, String(n)], { cwd: dir, env, encoding: 'utf8' });
  };
  const verdict = () => { const log = console.log; const out = []; console.log = (l) => out.push(l); try { return { code: check(dir, join(dir, 'ran')), out: out.join('\n') }; } finally { console.log = log; } };
  try {
    mkdirSync(join(dir, 'scripts/lib'));
    writeFileSync(join(dir, 'scripts/lib/test-tmp.mjs'), '');
    for (const n of [1, 2]) { const r = shard(n); assert.equal(r.status, 0, r.stdout + r.stderr); }
    assert.deepEqual([verdict().code, verdict().out.includes('scripts: 2 of 2 files, 4 tests, 2 skipped')], [0, true], verdict().out);
    rmSync(join(dir, 'ran/ran-scripts-2.json'));
    assert.equal(verdict().code, 1, 'a shard left no record');

    writeFileSync(join(dir, 'scripts/new.test.mjs'), '// nothing here\n');
    for (const n of [1, 2]) shard(n);
    assert.match(verdict().out, /scripts\/new\.test\.mjs did not run/);

    writeFileSync(join(dir, 'scripts/new.test.mjs'), "import { test } from 'node:test'; test('t', () => { throw new Error('no'); });\n");
    assert.deepEqual([shard(1).status, shard(2).status].sort(), [0, 1], 'a failing test fails its shard');
    assert.equal(verdict().code, 0);

    mkdirSync(join(dir, 'site'));
    writeFileSync(join(dir, 'site/lost.test.ts'), passing);
    assert.match(verdict().out, /site\/lost\.test\.ts did not run/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the workflow: company-ci waits for every part and always runs, and no part may be skipped or fail quietly', () => {
  const gate = workflow.jobs[GATE];
  assert.equal(gate.if, 'always()');
  assert.equal(gate.name, undefined, 'the check is called by the name of the job');
  assert.deepEqual([...gate.needs].sort(), parts.map(([name]) => name).sort());
  for (const [name, job] of parts) {
    assert.equal(job.if, undefined, `${name}: a part that may be skipped`);
    for (const j of [job, ...job.steps]) assert.equal(j['continue-on-error'], undefined, name);
  }
});

test('the workflow: only every part at `success` passes', () => {
  const step = workflow.jobs[GATE].steps[0];
  const passes = (needs) => spawnSync('bash', ['-e', '-c', step.run], { env: { ...process.env, NEEDS: JSON.stringify(needs) } }).status === 0;
  const all = (over = {}) => Object.fromEntries(parts.map(([name]) => [name, { result: over[name] ?? 'success', outputs: {} }]));
  assert.equal(passes(all()), true);
  for (const [name] of parts) for (const result of ['failure', 'skipped', 'cancelled', '']) assert.equal(passes(all({ [name]: result })), false, `${name}: ${result}`);
  assert.equal(passes({}), false, 'no part at all');
});
