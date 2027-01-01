// scripts/test-changed.mjs and scripts/lib/related-tests.mjs: what a change reaches, and that a test which passed runs again only
// when something it could read has changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { testFiles } from './ci-tests.mjs';
import { changes, graph, reach, related, repoFiles } from './lib/related-tests.mjs';
import { failing, keys, noTester, olderNode, take } from './test-changed.mjs';

const REPO = join(import.meta.dirname, '..');
const put = (dir, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); } };
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' });

/** A repo with one commit on `main`, and a branch over it. */
function repo(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'changed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '--quiet', '-b', 'main');
  put(dir, files);
  git(dir, 'add', '-A'); git(dir, 'commit', '--quiet', '-m', 'one'); git(dir, 'checkout', '--quiet', '-b', 'work');
  return dir;
}
function spawnRun(dir, ...args) {
  const env = { ...process.env, TEST_CHANGED_IN: '1' };
  delete env.NODE_TEST_CONTEXT;
  const script = `import { main } from ${JSON.stringify(join(REPO, 'scripts/test-changed.mjs'))}; process.exitCode = await main(process.cwd(), ['--base', 'main', ...process.argv.slice(1)]);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', ...args], { cwd: dir, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}
const near = (dir) => {
  const files = repoFiles(dir); const changed = changes(dir, 'main');
  return related(dir, files, graph(dir, files, [...changed.keys()]), testFiles(dir), changed).map((r) => r.file);
};

const SERVER = {
  'packages/shared/package.json': '{"name":"@company/shared","exports":{".":{"default":"./src/index.ts"}}}',
  'packages/shared/src/index.ts': "export const one = 1;\n",
  'packages/hq/package.json': '{"name":"@company/hq"}',
  'packages/hq/src/a.ts': "import { one } from '@company/shared';\nexport const a = one;\n",
  'packages/hq/src/b.ts': "import type { A } from './a.ts';\nexport const b = 2;\n",
  'packages/hq/test/a.test.ts': "import { a } from '../src/a.ts';\n",
  'packages/hq/test/b.test.ts': "import { b } from '../src/b.ts';\nwriteFileSync(join(dir, 'package.json'), '/');\n",
  'packages/hq/test/disk.test.ts': "readFileSync(join(import.meta.dirname, 'fixtures', 'x.json'));\nreadFileSync(new URL('../../../deploy/x.service', import.meta.url));\n",
  'packages/hq/test/fixtures/x.json': '{}',
  'deploy/x.service': 'x',
  'scripts/run.sh': 'bash "$here/lib/part.sh"\n',
  'scripts/lib/part.sh': 'true\n',
  'scripts/run.test.mjs': "spawnSync('bash', [join(REPO, 'scripts/run.sh')]);\n",
  'package.json': '{}',
};

test('the server: imports through a package, files read from the disk, scripts that call scripts', (t) => {
  const dir = repo(t, SERVER);
  const after = (file, text = 'changed\n') => { put(dir, { [file]: text }); const r = near(dir); git(dir, 'checkout', '--quiet', '.'); return r; };
  assert.deepEqual(near(dir), []);
  assert.deepEqual(after('packages/shared/src/index.ts'), ['packages/hq/test/a.test.ts']);
  assert.deepEqual(after('packages/hq/src/a.ts'), ['packages/hq/test/a.test.ts'], 'a type that is imported is not run');
  assert.deepEqual(after('packages/hq/test/fixtures/x.json'), ['packages/hq/test/disk.test.ts']);
  assert.deepEqual(after('deploy/x.service'), ['packages/hq/test/disk.test.ts']);
  assert.deepEqual(after('scripts/lib/part.sh'), ['scripts/run.test.mjs']);
  assert.equal(after('package.json', '{"a":1}').length, 4, 'every test of the server runs on it');
});

test('a deleted file, a new one and a commit are all changes', (t) => {
  const dir = repo(t, SERVER);
  rmSync(join(dir, 'packages/hq/src/b.ts'));
  put(dir, { 'packages/hq/test/new.test.ts': '// new\n' });
  assert.deepEqual(near(dir), ['packages/hq/test/new.test.ts', 'packages/hq/test/b.test.ts'], 'a test that changed is first');
  git(dir, 'add', '-A'); git(dir, 'commit', '--quiet', '-m', 'two');
  assert.equal(near(dir).length, 2);
});

test('the app: Dart imports, pictures by a name with a variable, and a text by the code that shows it', (t) => {
  const dir = repo(t, {
    'packages/app/lib/l10n/app_en.arb': '{\n  "save": "Save",\n  "open": "Open"\n}\n',
    'packages/app/lib/save.dart': "import 'package:agent_company/l10n/app_localizations.dart';\nfinal a = t.save;\n",
    'packages/app/lib/open.dart': "import 'package:agent_company/l10n/app_localizations.dart';\nfinal a = t.open;\n",
    'packages/app/test/helpers.dart': '',
    'packages/app/test/save_test.dart': "import 'package:agent_company/save.dart';\nimport 'helpers.dart';\n",
    'packages/app/test/open_test.dart': "import 'package:agent_company/open.dart';\nmatchesGoldenFile('goldens/open/$name-${dark ? 'dark' : 'light'}.png');\n",
    'packages/app/test/goldens/open/a-dark.png': '1',
  });
  const after = (file, text) => { put(dir, { [file]: text }); const r = near(dir); git(dir, 'checkout', '--quiet', '.'); return r; };
  assert.deepEqual(after('packages/app/lib/l10n/app_en.arb', '{\n  "save": "Keep",\n  "open": "Open"\n}\n'), ['packages/app/test/save_test.dart']);
  assert.deepEqual(after('packages/app/test/goldens/open/a-dark.png', '2'), ['packages/app/test/open_test.dart']);
  assert.deepEqual(after('packages/app/test/helpers.dart', '// x\n'), ['packages/app/test/save_test.dart']);
});

test('the closest is first: a test that names the changed file before one that reaches it through others', (t) => {
  const dir = repo(t, { ...SERVER, 'packages/hq/test/far.test.ts': "import '../src/far.ts';\n", 'packages/hq/src/far.ts': "import './a.ts';\n" });
  put(dir, { 'packages/hq/src/a.ts': 'export const a = 3;\n' });
  assert.deepEqual(near(dir), ['packages/hq/test/a.test.ts', 'packages/hq/test/far.test.ts']);
});

test('this repo: the system prompt test hangs on the tool descriptions, and a change in the app is not a change of the server', () => {
  const files = repoFiles(REPO); const edges = graph(REPO, files);
  assert.equal(reach(edges, 'packages/hq/test/names.test.ts').get('packages/mcp-company/src/tools.ts'), 1);
  assert.ok(reach(edges, 'packages/hq/test/names.test.ts').has('packages/hq/test/fixtures/names/ran.json'));
  assert.ok(reach(edges, 'scripts/deploy-env.test.mjs').has('package.json'));
  assert.ok(reach(edges, 'packages/app/test/copy_test.dart').has('packages/shared/src/ui-terms.json'));
  assert.ok(!reach(edges, 'packages/hq/test/leases.test.ts').has('packages/app/lib/main.dart'));
});

test('keys: another test does not change the key of a test, and all that it could read does', (t) => {
  const dir = repo(t, { ...SERVER, 'packages/app/lib/main.dart': '' });
  const key = (file) => { const files = repoFiles(dir); return keys(dir, files, graph(dir, files), [file]).get(file); };
  const a = 'packages/hq/test/a.test.ts';
  const first = key(a);
  const after = (file) => { put(dir, { [file]: '// changed\n' }); const k = key(a); git(dir, 'checkout', '--quiet', '.'); return k; };
  for (const f of ['packages/hq/test/b.test.ts', 'packages/app/lib/main.dart']) assert.equal(after(f), first, f);
  for (const f of [a, 'packages/hq/src/a.ts', 'packages/hq/src/b.ts', 'deploy/x.service', 'scripts/run.sh']) assert.notEqual(after(f), first, f);
  process.env.HQ_TEST_KEY = '1';
  try { assert.notEqual(key(a), first, 'the environment'); } finally { delete process.env.HQ_TEST_KEY; }
});

test('a run: what failed stops the rest and says so, what passed is not run again, and a change runs it again', (t) => {
  const dir = repo(t, { 'scripts/lib/test-tmp.mjs': '', 'scripts/a.mjs': 'export const a = 1;\n',
    'scripts/a.test.mjs': "import { test } from 'node:test'; import { a } from './a.mjs'; test('t', () => { if (a > 1) throw new Error(`a is ${a}`); });\n" });
  const run = (...args) => spawnRun(dir, ...args);

  put(dir, { 'scripts/a.mjs': 'export const a = 0;\n' });
  let r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /✔ scripts\/a\.test\.mjs/);
  assert.match(r.out, /not the full run/);
  r = run();
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /✔/);
  assert.match(r.out, /Passed: 0\.[^]*Not run again[^\n]*: 1\./);
  assert.match(run('--again').out, /✔ scripts\/a\.test\.mjs/);

  put(dir, { 'scripts/a.mjs': 'export const a = 2;\n' });
  for (let i = 0; i < 2; i++) { r = run(); assert.equal(r.code, 1, r.out); assert.match(r.out, /✖ scripts\/a\.test\.mjs[^]*a is 2/, 'a failure is never remembered'); }

  put(dir, { 'scripts/a.mjs': 'export const a = 0;\n', 'scripts/b.test.mjs': '// no test\n' });
  r = run('scripts/b.test.mjs');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /no test ran in it/);
  assert.equal(run('scripts/none.test.mjs').code, 2);
});

test('the order: the closest, or the closest for the time it takes', () => {
  const ms = (f) => ({ long: 60_000, quick: 500, far: 500 })[f];
  const left = () => [{ file: 'long', score: 9 }, { file: 'quick', score: 5 }, { file: 'far', score: 1 }];
  assert.equal(take(left(), false, ms).file, 'long');
  const list = left();
  assert.equal(take(list, true, ms).file, 'quick');
  assert.deepEqual(list.map((t) => t.file), ['long', 'far']);
  assert.equal(take([...left(), { file: 'far', score: 1, changed: true }], true, ms).changed, true, 'a test that is in the change');
});

test('the app: a file whose process did not start is told from one that failed', () => {
  const out = '00:32 +12 -2: loading /r/packages/app/test/a_test.dart [E]\n  Failed to load "/r/packages/app/test/a_test.dart": Unable to connect to flutter_tester process: WebSocketException\n';
  assert.equal(noTester(out, 'packages/app/test/a_test.dart'), true);
  assert.equal(noTester(out, 'packages/app/test/b_test.dart'), false);
  assert.equal(noTester('  Failed to load "/r/packages/app/test/a_test.dart": Compilation failed', 'packages/app/test/a_test.dart'), false);
});

test('an older node: only a file in which nothing else failed is put down to it', () => {
  const pending = "test at a:1:1\n✖ one\n  'Promise resolution is still pending but the event loop has already resolved'\n";
  assert.equal(olderNode(`✖ failing tests:\n\n${pending}${pending}`, 22, 24), true);
  assert.equal(olderNode(`✖ failing tests:\n\n${pending}`, 24, 24), false);
  assert.equal(olderNode(`✖ failing tests:\n\n${pending}test at a:2:1\n✖ two\n  AssertionError\n`, 22, 24), false);
  assert.equal(olderNode('✖ failing tests:\n\ntest at a:2:1\n✖ two\n', 22, 24), false);
});

test('what failed, by name, for one more run of it', () => {
  assert.deepEqual(failing('✖ x (1ms)\n✖ failing tests:\n\ntest at a.test.ts:1:1\n✖ one (two) (12.5ms)\n  E\n\ntest at a.test.ts:9:1\n✖ three\n'), ['one (two)', 'three']);
  assert.deepEqual(failing('✖ failing tests:\n\ntest at a.test.ts:1:1\n✖ packages/hq/test/a.test.ts (9ms)\n'), []);
});

test('a test that failed and then passed is not counted as passed, and is named', (t) => {
  const dir = repo(t, { 'scripts/lib/test-tmp.mjs': '', 'scripts/a.mjs': '1\n' });
  put(dir, { 'scripts/a.test.mjs': "import { test } from 'node:test'; import { existsSync, writeFileSync } from 'node:fs'; import './a.mjs';\ntest('o.k', () => {}); test('once (x)', () => { if (existsSync('.git/ran')) return; writeFileSync('.git/ran', ''); throw new Error('no'); });\n" });
  const r = spawnRun(dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Passed: 0\. Failed: 0\.[^]*NOT CHECKED HERE: scripts\/a\.test\.mjs: did not start, or failed and then passed/);
  assert.match(spawnRun(dir).out, /✔ scripts\/a\.test\.mjs/, 'it runs again the next time');
});

test('the app: texts changed after they were made into Dart are made again first, and only then', (t) => {
  const dir = repo(t, { 'packages/app/pubspec.yaml': '', 'packages/app/lib/l10n/app_en.arb': '{}', 'packages/app/test/a_test.dart': '', '.gitignore': '.dart_tool\napp_localizations*.dart\nbin\ncalls\n' });
  // A flutter that only writes down what it was asked.
  put(dir, { 'bin/flutter': `#!/bin/sh\necho "$1 $2" >> ${dir}/calls\nexit 1\n`, 'packages/app/.dart_tool/package_config.json': '{}', 'packages/app/lib/l10n/app_localizations.dart': '', 'packages/app/test/a_test.dart': '// x\n' });
  chmodSync(join(dir, 'bin/flutter'), 0o755);
  const old = new Date(Date.now() - 60_000);
  for (const f of ['pubspec.yaml', 'lib/l10n/app_en.arb']) utimesSync(join(dir, 'packages/app', f), old, old);
  const calls = () => { const r = spawnRun(dir, 'packages/app/test/a_test.dart'); const c = readFileSync(join(dir, 'calls'), 'utf8'); rmSync(join(dir, 'calls')); return [r.code, c.split('\n')[0]]; };
  const PATH = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${PATH}`;
  try {
    assert.deepEqual(calls(), [1, 'test -j']);
    utimesSync(join(dir, 'packages/app/lib/l10n/app_localizations.dart'), new Date(old - 60_000), new Date(old - 60_000));
    assert.deepEqual(calls(), [1, 'gen-l10n ']);
  } finally { process.env.PATH = PATH; }
});
