// scripts/lib/caddy-stage.sh: the other projects' Caddy sites in the stage that deploy.sh validates. On 15/12/2026
// `deploy.sh all` failed here on nws-staging.caddy (root:caddy 640, with a secret): a plain cp could not read it.
// sudo is a stub on PATH that logs what it ran, so the test needs no root.
import './lib/deploy-test-env.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const LIB = join(import.meta.dirname, 'lib/caddy-stage.sh');
const DEPLOY = join(import.meta.dirname, 'deploy.sh');
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const t = mkdtempSync(join(tmpdir(), 'caddy-stage-'));
  dirs.push(t);
  const bin = join(t, 'bin');
  const src = join(t, 'sites');
  const dst = join(t, 'stage');
  for (const d of [bin, src, dst]) mkdirSync(d);
  writeFileSync(join(bin, 'sudo'), `#!/bin/sh\necho "$*" >>"${join(t, 'sudo.log')}"\n[ "$1" = -n ] && shift\nexec "$@"\n`);
  chmodSync(join(bin, 'sudo'), 0o755);
  writeFileSync(join(src, 'nws-staging.caddy'), 'staging.example {\n  basic_auth { u secret }\n}\n');
  chmodSync(join(src, 'nws-staging.caddy'), 0o640);
  writeFileSync(join(src, 'other.caddy'), 'other.example {}\n');
  writeFileSync(join(src, 'agent-company.caddy'), 'ours {}\n');
  writeFileSync(join(src, 'notes.txt'), 'not a site\n');
  return { t, bin, src, dst };
}

const run = ({ bin, src, dst }, umask = '022') =>
  spawnSync('bash', ['-c', `set -Eeuo pipefail
trap 'echo "ERR trap: $BASH_COMMAND"; exit 9' ERR
umask ${umask}
source "${LIB}"
caddy_stage_sites "$1" "$2"`, '_', src, dst], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });

test('copies every site but ours, read through sudo, each copy 600', () => {
  const f = fixture();
  const r = run(f);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readdirSync(f.dst).sort(), ['nws-staging.caddy', 'other.caddy']);
  assert.equal(readFileSync(join(f.dst, 'nws-staging.caddy'), 'utf8'), readFileSync(join(f.src, 'nws-staging.caddy'), 'utf8'));
  for (const n of readdirSync(f.dst)) assert.equal(statSync(join(f.dst, n)).mode & 0o777, 0o600, n);
  const log = readFileSync(join(f.t, 'sudo.log'), 'utf8').trim().split('\n').sort();
  assert.deepEqual(log, [`-n cat -- ${join(f.src, 'nws-staging.caddy')}`, `-n cat -- ${join(f.src, 'other.caddy')}`]);
});

test('the umask of the caller is left as it was', () => {
  const f = fixture();
  const r = spawnSync('bash', ['-c', `umask 022; source "${LIB}"; caddy_stage_sites "$1" "$2"; umask`, '_', f.src, f.dst],
    { encoding: 'utf8', env: { ...process.env, PATH: `${f.bin}:${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0022');
});

test('no sites: nothing copied, no failure', () => {
  const f = fixture();
  const empty = join(f.t, 'empty');
  mkdirSync(empty);
  const r = run({ ...f, src: empty });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readdirSync(f.dst), []);
});

test('a site sudo cannot read fails the run (the ERR trap of deploy.sh rolls back)', () => {
  const f = fixture();
  writeFileSync(join(f.bin, 'sudo'), '#!/bin/sh\nexit 1\n');
  const r = run(f);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /ERR trap/);
});

/**
 * deploy.sh's deploy_caddy and fail(), as deploy.sh runs them (set -Eeuo pipefail, the ERR trap), with /etc/caddy
 * pointed at the fixture and a sudo stub whose `caddy validate` passes or fails. Returns what is left in TMPDIR, where
 * mktemp -d puts the stage.
 */
function deployCaddy(validate) {
  const f = fixture();
  const etc = join(f.t, 'etc');
  const tmp = join(f.t, 'tmp');
  const www = join(f.t, 'www');
  for (const d of [etc, tmp, join(www, 'current')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(etc, 'Caddyfile'), 'import sites/*.caddy\n');
  writeFileSync(join(f.bin, 'sudo'), `#!/bin/sh\n[ "$1" = -n ] && shift\n[ "$1" = caddy ] && exit ${validate ? 0 : 1}\nexec "$@"\n`);
  const src = readFileSync(DEPLOY, 'utf8');
  const fn = (name) => {
    const m = src.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm'))?.[0];
    assert.ok(m, `${name} in deploy.sh`);
    return m.replaceAll('/etc/caddy/sites', f.src).replaceAll('/etc/caddy', etc);
  };
  const r = spawnSync('bash', ['-c', `set -Eeuo pipefail
say() { echo "• $1"; }; step() { :; }; release_lease() { :; }; rollback() { :; }; finish() { echo "finish $1"; }
node() { if [[ "\${2:-}" == --site ]]; then cat "${f.src}/agent-company.caddy"; else cat; fi; }
source "${LIB}"
WWW="${www}"; DSTATE="${f.t}"; STATE="${f.t}"; caddy_stage=""; prev_sha=""; fail_rc=1
${fn('fail')}
${fn('deploy_caddy')}
trap 'fail "פקודה נכשלה בשורה $LINENO: $BASH_COMMAND"' ERR
deploy_caddy`], { encoding: 'utf8', env: { ...process.env, PATH: `${f.bin}:${process.env.PATH}`, TMPDIR: tmp } });
  return { r, left: readdirSync(tmp) };
}

test('deploy_caddy: a failed validate removes the stage with the copied secret', () => {
  const { r, left } = deployCaddy(false);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /נכשל: caddy validate נכשל/);
  assert.deepEqual(left, []);
});

test('deploy_caddy: nothing changed, the stage is removed too', () => {
  const { r, left } = deployCaddy(true);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Caddy ללא שינוי/);
  assert.deepEqual(left, []);
});
