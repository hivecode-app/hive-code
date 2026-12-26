// scripts/lib/company-installed.sh (task 3645): the copy of what only a deploy puts into effect, and its way back.
import './lib/deploy-test-env.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

const LIB = join(import.meta.dirname, 'lib/company-installed.sh');
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

function fixture(files) {
  const t = mkdtempSync(join(tmpdir(), 'company-installed-'));
  dirs.push(t);
  const home = join(t, 'home'), state = join(t, 'state');
  mkdirSync(home); mkdirSync(state);
  const git = (...a) => execFileSync('git', a, { cwd: home, env: ENV, encoding: 'utf8' });
  git('init', '--quiet', '--initial-branch=main');
  const commit = (fs) => {
    for (const [f, s] of Object.entries(fs)) { mkdirSync(join(home, f, '..'), { recursive: true }); writeFileSync(join(home, f), s); }
    git('add', '.'); git('commit', '--quiet', '-m', 'x');
  };
  commit(files);
  // As deploy.sh runs it.
  const sh = (cmd) => spawnSync('bash', ['-c', `set -Eeuo pipefail; source "${LIB}"; ${cmd}`, '_', home, state], { encoding: 'utf8', env: ENV });
  const read = (f) => (existsSync(join(state, 'company-installed', f)) ? readFileSync(join(state, 'company-installed', f), 'utf8') : null);
  return { commit, sh, read, state };
}

test('installs company/local and hq.config.json of the commit, nothing else; and goes back to the copy before', () => {
  const f = fixture({ 'company/local/hq-probes/a.ts': '1', 'company/hq.config.json': '{"v":1}', 'company/org.yaml': 'x' });
  let r = f.sh('company_install "$1" "$2"');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.read('company/local/hq-probes/a.ts'), '1');
  assert.equal(f.read('company/hq.config.json'), '{"v":1}');
  assert.equal(f.read('company/org.yaml'), null);

  f.commit({ 'company/local/hq-probes/a.ts': '2', 'company/hq.config.json': '{"v":2}' });
  assert.equal(f.read('company/local/hq-probes/a.ts'), '1', 'the checkout moved, the copy did not');
  r = f.sh('company_install "$1" "$2"');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.read('company/local/hq-probes/a.ts'), '2');
  r = f.sh('company_uninstall "$2"');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.read('company/local/hq-probes/a.ts'), '1');
});

test('the first install goes back to none', () => {
  const f = fixture({ 'company/hq.config.json': '{}' });
  assert.equal(f.sh('company_install "$1" "$2"').status, 0);
  assert.equal(f.sh('company_uninstall "$2"').status, 0);
  assert.equal(existsSync(join(f.state, 'company-installed')), false);
});

test('a company with neither: an empty copy', () => {
  const f = fixture({ 'company/org.yaml': 'x' });
  const r = f.sh('company_install "$1" "$2"');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(join(f.state, 'company-installed')), true);
});

test('an install that fails leaves the copy as it was', () => {
  const f = fixture({ 'company/hq.config.json': '{"v":1}' });
  assert.equal(f.sh('company_install "$1" "$2"').status, 0);
  f.commit({ 'company/hq.config.json': '{"v":2}' });
  const r = f.sh('tar() { return 1; }; company_install "$1" "$2" || exit 7');
  assert.equal(r.status, 7);
  assert.equal(f.read('company/hq.config.json'), '{"v":1}');
});

test('the same paths in the shell and in hq', () => {
  const list = (file, re) => re.exec(readFileSync(join(import.meta.dirname, file), 'utf8'))[1].match(/company\/[\w./-]+/g);
  assert.deepEqual(list('lib/company-installed.sh', /COMPANY_DEPLOY_ONLY=\((.*)\)/), list('../packages/hq/src/company-installed.ts', /DEPLOY_ONLY = \[(.*)\]/));
});
