// install-codex.sh with the real canary, against a fake npm that installs a fake Codex: `current` moves only for a
// version that passed. The canary on a real Codex needs its login, so it is not here (scripts/canary-codex.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { codexBin } from '../packages/adapter/src/index.ts';

const SCRIPTS = import.meta.dirname;

function fixture() {
  const t = mkdtempSync(join(tmpdir(), 'install-codex-'));
  const bin = join(t, 'bin'); const root = join(t, '.local/share/agent-company/codex');
  mkdirSync(bin);
  // `npm install --prefix <p> … @openai/codex@<ver>`: a Codex that says it is $FAKE_VERSION and dies on anything else.
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash
d="$3/node_modules/@openai/codex-linux-x64/vendor/x/bin"; mkdir -p "$d"
printf '#!/bin/sh\\n[ "$1" = --version ] && { echo "codex-cli %s"; exit 0; }\\necho no app-server here >&2; exit 2\\n' "\${FAKE_VERSION:-\${@: -1}}" >"$d/codex"
sed -i 's/@openai.codex@//' "$d/codex"; chmod +x "$d/codex"`);
  chmodSync(join(bin, 'npm'), 0o755);
  mkdirSync(join(root, '0.179.0'), { recursive: true });
  symlinkSync('0.179.0', join(root, 'current'));
  const run = (args, env = {}, dir = SCRIPTS) => spawnSync(join(dir, 'install-codex.sh'), args, { encoding: 'utf8', timeout: 60_000, env: { ...process.env, HOME: t, PATH: `${bin}:${process.env.PATH}`, ...env } });
  return { t, root, run, current: () => readlinkSync(join(root, 'current')), done: () => rmSync(t, { recursive: true, force: true }) };
}

test('install-codex: a version that is not the expected one is not activated, and no session starts', () => {
  const f = fixture();
  try {
    const r = f.run(['0.180.0', '--activate'], { FAKE_VERSION: '0.181.0' });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /FAIL {2}codex_version .*0\.181\.0, expected 0\.180\.0/);
    assert.match(r.stdout, /FAIL {2}codex_login .*did not run/);
    assert.equal(f.current(), '0.179.0');
  } finally { f.done(); }
});

test('install-codex: the canary fails, so the previous version stays', () => {
  const f = fixture();
  try {
    const r = f.run(['0.180.0', '--activate']);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /PASS {2}codex_version/);
    assert.match(r.stdout, /FAIL {2}codex_login/);
    assert.match(r.stderr, /current stays 0\.179\.0.*sign in with: \S+\/0\.180\.0\/codex login/);
    assert.equal(f.current(), '0.179.0');
  } finally { f.done(); }
});

test('install-codex: a canary that passes moves `current`, where the adapter looks; without --activate it does not', () => {
  const f = fixture();
  try {
    const dir = join(f.t, 'scripts'); mkdirSync(dir);
    copyFileSync(join(SCRIPTS, 'install-codex.sh'), join(dir, 'install-codex.sh'));
    writeFileSync(join(dir, 'canary-codex.mjs'), '');
    assert.equal(f.run(['0.180.0'], {}, dir).status, 0);
    assert.equal(f.current(), '0.179.0');
    const r = f.run(['0.180.0', '--activate'], {}, dir);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(f.current(), '0.180.0');
    assert.ok(existsSync(codexBin(f.t)));
  } finally { f.done(); }
});

test('contract.yaml: every check of a Codex row is in its canary, and every check there has a row', () => {
  const rows = YAML.parse(readFileSync(join(SCRIPTS, '../adapter/contract.yaml'), 'utf8')).rows.filter((r) => r.engine === 'codex');
  const checks = [.../const CHECKS = \[([^\]]*)\]/.exec(readFileSync(join(SCRIPTS, 'canary-codex.mjs'), 'utf8'))[1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  assert.deepEqual(rows.flatMap((r) => r.check).sort(), checks.sort());
});
