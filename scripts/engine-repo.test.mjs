// scripts/lib/engine-repo.sh: production takes the engine only from the repo `engineRepo` in the company's
// hq.config.json names. The real deploy.sh and node-install.sh run here, in a home of their own, with a `git` and an
// `ssh` that log what they are asked and stop at the first fetch: a refusal must come before it.
import './lib/deploy-test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

const REPO = join(import.meta.dirname, '..');
const GIT = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const WANT = 'acme/engine';
const GOOD = [
  'https://github.com/acme/engine', 'https://github.com/acme/engine.git', 'https://github.com/Acme/Engine/',
  'https://user:secret@github.com/acme/engine.git', 'git@github.com:acme/engine', 'git@github.com:acme/engine.git',
  'ssh://git@github.com/acme/engine', 'ssh://git@github.com/acme/engine.git',
];
const BAD = [
  'https://github.com/shared/engine', 'git@github.com:shared/engine.git', 'https://github.com/acme/engine-2.git',
  'https://github.com/acme/engine/more', 'https://gitlab.com/acme/engine', 'https://github.com.evil.io/acme/engine',
  'https://evil.io/github.com/acme/engine', '/srv/acme/engine', '',
];

const git = (cwd, ...args) => execFileSync(GIT, ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
function checkout(dir, origin) {
  mkdirSync(dir, { recursive: true });
  cpSync(join(REPO, 'scripts'), join(dir, 'scripts'), { recursive: true });
  for (const f of ['packages/shared/src', 'packages/adapter/src/binary.ts']) cpSync(join(REPO, f), join(dir, f), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'A');
  setOrigin(dir, origin);
}
function setOrigin(dir, url) {
  spawnSync(GIT, ['remote', 'remove', 'origin'], { cwd: dir });
  if (url) git(dir, 'remote', 'add', 'origin', url);
}

/** A home with the engine at ~/projects/agent-company, another checkout of it at ~/dev, and the company's config. */
function home() {
  const h = mkdtempSync(join(tmpdir(), 'engine-repo-'));
  const prod = join(h, 'projects/agent-company');
  const dev = join(h, 'dev');
  const log = join(h, 'calls.log');
  checkout(prod, GOOD[0]);
  checkout(dev, GOOD[0]);
  mkdirSync(join(h, 'bin'));
  writeFileSync(join(h, 'bin/git'), `#!/bin/bash\nfor a in "$@"; do [[ "$a" != fetch ]] || { echo "git $*" >>"${log}"; exit 1; }; done\nexec ${GIT} "$@"\n`, { mode: 0o755 });
  // The node is this home too: only the read of its origin runs, anything else is logged and stops the script.
  writeFileSync(join(h, 'bin/ssh'), `#!/bin/bash\nc="\${@: -1}"\n[[ "$c" != *"remote get-url"* ]] || exec bash -c "$c"\necho "ssh $c" >>"${log}"\nexit 1\n`, { mode: 0o755 });
  const cfg = (extra) => {
    const text = typeof extra === 'string' ? extra : JSON.stringify({ companyHome: join(h, 'company'), nodes: [{ name: 'n1', ssh: 'u@n1' }], ...extra });
    mkdirSync(join(h, 'company/company'), { recursive: true });
    mkdirSync(join(h, '.local/state/agent-company'), { recursive: true });
    writeFileSync(join(h, 'company/company/hq.config.json'), text);
    writeFileSync(join(h, '.local/state/agent-company/hq.config.json'), text);
  };
  const run = (script, ...args) => {
    writeFileSync(log, '');
    const { COMPANY_HOME: _c, AGENT_COMPANY_STATE: _s, HQ_CONFIG_SRC: _q, ...env } = process.env;
    const r = spawnSync('bash', [script, ...args], {
      encoding: 'utf8', env: { ...env, HOME: h, COMPANY_HOME: join(h, 'company'), PATH: `${join(h, 'bin')}:${env.PATH}`, DEPLOY_DETACHED: '1' },
    });
    return { code: r.status, out: r.stdout + r.stderr, calls: readFileSync(log, 'utf8') };
  };
  return {
    prod, dev, cfg,
    deploy: (target = 'hq') => run(join(prod, 'scripts/deploy.sh'), target),
    update: () => run(join(dev, 'scripts/node-install.sh'), 'n1', '--update'),
  };
}

test('the forms of an origin: https and ssh, with and without .git, and nothing that only looks like it', () => {
  const check = (url) => spawnSync('bash', ['-c', `set -Eeuo pipefail; source "${REPO}/scripts/lib/engine-repo.sh"
ENGINE_REPO=${WANT}; engine_repo_check "$1" here || { echo "$ENGINE_REPO_ERR"; exit 1; }`, '_', url], { encoding: 'utf8' });
  for (const u of GOOD) assert.equal(check(u).status, 0, u);
  for (const u of BAD) assert.equal(check(u).status, 1, u);
  assert.doesNotMatch(check('https://user:secret@gitlab.com/a/b').stdout, /secret/);
});

test('deploy.sh hq and app: another origin stops before the fetch, the right one goes on to it', () => {
  const h = home();
  h.cfg({ engineRepo: WANT });
  const before = git(h.prod, 'rev-parse', 'HEAD');
  for (const target of ['hq', 'app']) {
    setOrigin(h.prod, 'https://github.com/shared/engine.git');
    let r = h.deploy(target);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /הוא shared\/engine, והשרת מתעדכן רק מ-acme\/engine/);
    assert.equal(r.calls, '', 'no fetch');
    assert.equal(git(h.prod, 'rev-parse', 'HEAD'), before);
    setOrigin(h.prod, 'git@github.com:acme/engine.git');
    r = h.deploy(target);
    assert.doesNotMatch(r.out, /מתעדכן רק מ-/);
    assert.match(r.calls, /^git fetch -q origin main$/m, r.out);
  }
});

test('deploy.sh: no engineRepo, any origin goes on as before; a broken one stops', () => {
  const h = home();
  setOrigin(h.prod, 'https://github.com/shared/engine.git');
  h.cfg({});
  assert.match(h.deploy().calls, /^git fetch/m);
  for (const bad of [{ engineRepo: 'engine' }, { engineRepo: '' }, { engineRepo: null }, '{ not json']) {
    h.cfg(bad);
    const r = h.deploy();
    assert.equal(r.code, 1);
    assert.match(r.out, /engineRepo ב-.* לא נקרא/, JSON.stringify(bad));
    assert.equal(r.calls, '');
  }
});

test('node-install --update: another origin, here or on the node, stops before anything runs there', () => {
  const h = home();
  h.cfg({ engineRepo: WANT });
  let r = h.update();
  assert.match(r.calls, /^ssh .*git fetch --quiet origin/m, r.out);

  setOrigin(h.dev, 'https://github.com/shared/engine');
  r = h.update();
  assert.equal(r.code, 1);
  // deploy.sh shows the last line of the output.
  assert.match(r.out.trim().split('\n').at(-1), /dev הוא shared\/engine, והשרת מתעדכן רק מ-acme\/engine/);
  assert.equal(r.calls, '');

  setOrigin(h.dev, GOOD[0]);
  setOrigin(h.prod, 'git@github.com:shared/engine.git');
  r = h.update();
  assert.equal(r.code, 1);
  assert.match(r.out.trim().split('\n').at(-1), /agent-company ב-n1 הוא shared\/engine/);
  assert.equal(r.calls, '');

  h.cfg({});
  assert.match(h.update().calls, /^ssh .*git fetch/m);
});
