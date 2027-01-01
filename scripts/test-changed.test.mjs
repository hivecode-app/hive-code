// scripts/test-changed.mjs and scripts/lib/related-tests.mjs: what a change reaches, and that a test which passed runs again only
// when something it could read has changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { testFiles } from './ci-tests.mjs';
import { changes, graph, reach, related, repoFiles } from './lib/related-tests.mjs';
import { keys } from './test-changed.mjs';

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
  const env = { ...process.env, TEST_CHANGED_IN: '1' };
  delete env.NODE_TEST_CONTEXT;
  const script = `import { main } from ${JSON.stringify(join(REPO, 'scripts/test-changed.mjs'))}; process.exitCode = await main(process.cwd(), ['--base', 'main', ...process.argv.slice(1)]);`;
  const run = (...args) => { const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', ...args], { cwd: dir, env, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };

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
