// scripts/test-changed.mjs and scripts/lib/related-tests.mjs: what a change reaches, and that a test which passed runs again only
// when something it could read has changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SUITES, testFiles } from './ci-tests.mjs';
import { changes, graph, reach, related, repoFiles } from './lib/related-tests.mjs';
import { failing, keys, noTester, olderNode, plan, take, TYPES } from './test-changed.mjs';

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
const RUN = `import { main } from ${JSON.stringify(join(REPO, 'scripts/test-changed.mjs'))}; process.exitCode = await main(process.cwd(), ['--base', 'main', ...process.argv.slice(1)]);`;
const ENV = () => { const env = { ...process.env, TEST_CHANGED_IN: '1' }; delete env.NODE_TEST_CONTEXT; return env; };
function spawnRun(dir, ...args) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', RUN, '--', ...args], { cwd: dir, env: ENV(), encoding: 'utf8' });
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
  chmodSync(join(dir, 'scripts/run.sh'), 0o755);
  assert.notEqual(key(a), first, 'whether a script may be run');
  chmodSync(join(dir, 'scripts/run.sh'), 0o644);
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

test('the app: a file that fills the time by itself goes only when no other is left, also when it is the closest', () => {
  const ms = (f) => ({ long: 270_000, mid: 200_000, a: 1000, b: 1000 })[f];
  const files = (...names) => names.map((file, i) => ({ file, score: 9 - i }));
  assert.deepEqual(plan(files('long', 'a', 'b'), 90_000, ms), { now: ['a', 'b'], later: ['long'] });
  assert.deepEqual(plan(files('long'), 90_000, ms), { now: ['long'], later: [] });
  assert.deepEqual(plan(files('mid', 'mid', 'a'), 90_000, ms), { now: ['mid', 'a'], later: ['mid'] });
  assert.deepEqual(plan(files('long', 'a'), Infinity, ms).now.sort(), ['a', 'long']);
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

test('what failed, by name, of node and of flutter', () => {
  assert.deepEqual(failing('✖ x (1ms)\n✖ failing tests:\n\ntest at a.test.ts:1:1\n✖ one (two) (12.5ms)\n  E\n\ntest at a.test.ts:9:1\n✖ three\n'), ['one (two)', 'three']);
  assert.deepEqual(failing('00:30 +12: /r/test/a_test.dart: fine\n00:32 +12 -1: /r/test/a_test.dart: folded (light) [E]\n'), ['folded (light)']);
});

test('a failure that hangs on the test before it is a failure, and both are in the end of the run', (t) => {
  const dir = repo(t, { 'scripts/lib/test-tmp.mjs': '', 'scripts/a.mjs': '1\n' });
  put(dir, { 'scripts/a.test.mjs': "import { test } from 'node:test'; let n = 0;\ntest('first', () => { n++; }); test('second', () => { if (n) throw new Error('left over'); });\n" });
  const r = spawnRun(dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /left over[^]*It failed again by itself[^]*Failed: 1 \(scripts\/a\.test\.mjs\)\.\n  ✖ second\nAll output: .*test-changed-last\.log/);
  assert.match(readFileSync(join(dir, '.git/test-changed-last.log'), 'utf8'), /left over/);
});

test('the time: what did not fit is named as not checked, and is not remembered as passed', (t) => {
  const slow = "import { test } from 'node:test'; import './a.mjs'; test('t', async () => { await new Promise((r) => setTimeout(r, 1500)); });\n";
  const names = ['b', 'c', 'd', 'e', 'f'];
  const dir = repo(t, { 'scripts/lib/test-tmp.mjs': '', 'scripts/a.mjs': '1\n', ...Object.fromEntries(names.map((n) => [`scripts/${n}.test.mjs`, slow])) });
  put(dir, { 'scripts/a.mjs': '2\n' });
  const r = spawnRun(dir, '--seconds', '1');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Passed: 3\.[^]*NOT CHECKED HERE: 2 related test files, the time was over/);
  assert.equal(Object.keys(JSON.parse(readFileSync(join(dir, '.git/test-changed-passed.json'), 'utf8'))).length, 3);
});

test('a run that is stopped keeps what passed in it', async (t) => {
  const body = (ms) => `import { test } from 'node:test'; import './a.mjs'; test('t', async () => { await new Promise((r) => setTimeout(r, ${ms})); });\n`;
  const dir = repo(t, { 'scripts/lib/test-tmp.mjs': '', 'scripts/a.mjs': '1\n', 'scripts/b.test.mjs': body(1), 'scripts/c.test.mjs': body(60_000) });
  put(dir, { 'scripts/a.mjs': '2\n' });
  const child = spawn(process.execPath, ['--input-type=module', '-e', RUN, '--'], { cwd: dir, env: ENV() });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((done) => child.stdout.on('data', (d) => { if (/✔ scripts\/b/.test(String(d))) done(); }));
  child.kill('SIGTERM');
  await new Promise((done) => child.on('exit', done));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, '.git/test-changed-passed.json'), 'utf8'))), ['scripts/b.test.mjs']);
});

test('the app: an error after a test ended, and a run that ended badly, are not a pass', (t) => {
  const dir = repo(t, { 'packages/app/pubspec.yaml': '', 'packages/app/test/a_test.dart': '// x\n', '.gitignore': 'bin\n.dart_tool\nlib\n' });
  const events = [{ type: 'suite', suite: { id: 1, path: 'test/a_test.dart' } }, { type: 'group', group: { suiteID: 1, parentID: null, testCount: 1 } },
    { type: 'testStart', time: 1, test: { id: 2, suiteID: 1, name: 't' } }, { type: 'testDone', time: 2, testID: 2, result: 'success' }];
  const ran = (...more) => SUITES.app.ran([...events, ...more].map((e) => JSON.stringify(e)).join('\n'), dir)[0];
  assert.deepEqual([ran().whole, ran().failed], [true, 0]);
  assert.equal(ran({ type: 'error', testID: 2, error: 'late' }).failed, 1);
  put(dir, { 'bin/flutter': `#!/bin/sh\nfor a; do case "$a" in json:*) cat > "\${a#json:}" <<'E'\n${events.map((e) => JSON.stringify(e)).join('\n')}\nE\n;; esac; done\nexit $CODE\n`, 'packages/app/.dart_tool/package_config.json': '{}', 'packages/app/lib/l10n/app_localizations.dart': '' });
  chmodSync(join(dir, 'bin/flutter'), 0o755);
  const before = { PATH: process.env.PATH, CODE: process.env.CODE };
  Object.assign(process.env, { PATH: `${join(dir, 'bin')}:${before.PATH}`, CODE: '1' });
  try {
    const r = spawnRun(dir, 'packages/app/test/a_test.dart');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /flutter test ended with code 1/);
    process.env.CODE = '0';
    assert.equal(spawnRun(dir, 'packages/app/test/a_test.dart').code, 0);
  } finally { process.env.PATH = before.PATH; delete process.env.CODE; }
});

test('the app: only a file that began and did not end is remembered as long', (t) => {
  const dir = repo(t, { 'packages/app/pubspec.yaml': '', 'packages/app/lib/x.dart': '// 1\n', '.gitignore': 'bin\n.dart_tool\nl10n\n', ...Object.fromEntries(['a', 'b'].map((n) => [`packages/app/test/${n}_test.dart`, "import '../lib/x.dart';\n"])) });
  const events = [{ type: 'suite', suite: { id: 1, path: 'test/a_test.dart' } }, { type: 'group', group: { suiteID: 1, parentID: null, testCount: 2 } },
    { type: 'testStart', time: 1, test: { id: 2, suiteID: 1, name: 't' } }, { type: 'testDone', time: 2, testID: 2, result: 'success' }];
  put(dir, { 'packages/app/lib/x.dart': '// 2\n', 'packages/app/.dart_tool/package_config.json': '{}', 'packages/app/lib/l10n/app_localizations.dart': '',
    'bin/flutter': `#!/bin/sh\n[ "$1" = analyze ] && exit 0\nfor a; do case "$a" in json:*) cat > "\${a#json:}" <<'E'\n${events.map((e) => JSON.stringify(e)).join('\n')}\nE\n;; esac; done\nexec sleep 100\n` });
  chmodSync(join(dir, 'bin/flutter'), 0o755);
  const PATH = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${PATH}`;
  try {
    const r = spawnRun(dir, '--seconds', '1');
    assert.match(r.out, /NOT CHECKED HERE: 2 related test files, the time was over/);
    const times = JSON.parse(readFileSync(join(dir, '.git/test-changed-times.json'), 'utf8'));
    assert.ok(times['packages/app/test/a_test.dart'] >= 3000);
    assert.equal(times['packages/app/test/b_test.dart'], undefined);
  } finally { process.env.PATH = PATH; }
});

test('the type check covers every package, and finds what a change of another package broke, also with what it learned before', (t) => {
  const inRepo = repoFiles(REPO).map((f) => /^packages\/([^/]+)\/tsconfig\.json$/.exec(f)?.[1]).filter(Boolean).sort();
  assert.deepEqual([...new Set([...TYPES.matchAll(/packages\/([\w-]+)/g)].map((m) => m[1]))].sort(), inRepo);

  const own = (f) => readFileSync(join(REPO, f), 'utf8');
  const dir = repo(t, { 'tsconfig.base.json': own('tsconfig.base.json'),
    ...Object.fromEntries(inRepo.flatMap((p) => [[`packages/${p}/src/index.ts`, 'export const x: number = 1;\n'], [`packages/${p}/tsconfig.json`, own(`packages/${p}/tsconfig.json`)], [`packages/${p}/package.json`, own(`packages/${p}/package.json`)]])),
    'packages/shared/src/index.ts': "export { x } from './x.ts';\n", 'packages/shared/src/x.ts': 'export const x: number = 1;\n',
    'packages/hq/src/mid.ts': "import { x } from '@company/shared';\nexport const mid = x;\n", 'packages/hq/src/user.ts': "import { mid } from './mid.ts';\nexport const user: number = mid;\n" });
  mkdirSync(join(dir, 'node_modules/@company'), { recursive: true });
  for (const d of ['.bin', '@types', 'typescript']) symlinkSync(join(REPO, 'node_modules', d), join(dir, 'node_modules', d));
  symlinkSync(join(dir, 'packages/shared'), join(dir, 'node_modules/@company/shared'));
  const types = () => spawnSync('sh', ['-c', TYPES], { cwd: dir, encoding: 'utf8' });
  let r = types();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  put(dir, { 'packages/shared/src/x.ts': "export const x: string = '1';\n" });
  r = types();
  assert.match(r.stdout, /packages\/hq\/src\/user\.ts.*TS2322/);
  assert.notEqual(r.status, 0);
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
