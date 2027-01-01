// scripts/lib/deploy-detach.sh (task 2714): a deploy runs in a scope of its own, so stopping whoever started it (a shift
// stopped by hq, Claude Code ending a command) does not SIGKILL it halfway. systemd-run and systemctl are fakes on PATH:
// the scope is a process of its own, and "active" is whether it still lives. The real thing, a unit like a shift
// (KillMode=mixed) stopped in the middle, is reproduced in the PR (on ci-host, under systemd --user).
import './lib/deploy-test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const REPO = join(import.meta.dirname, '..');
const LIB = join(REPO, 'scripts/lib/deploy-detach.sh');

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-detach-'));
  const bin = join(dir, 'bin');
  const exe = (name, body) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  mkdirSync(bin);
  // systemd-run --user --scope … --unit=<u> … -- <cmd>: records the args, its pid as the scope's, then runs the command.
  exe('systemd-run', `unit=; args=("$@")
while [[ "$1" != -- ]]; do case "$1" in --unit=*) unit="\${1#--unit=}" ;; esac; shift; done; shift
printf '%s\\n' "\${args[@]}" >"$FAKE_SD/args"
[[ -z "\${FAKE_HANG:-}" ]] || { echo $$ >"$FAKE_SD/hung.pid"; exec sleep 60; }
exec "$@"`);
  // systemctl --user show-environment | stop <unit>
  exe('systemctl', `case "$2" in
  show-environment) exit "\${FAKE_NO_BUS:-0}" ;;
  stop) echo "$3" >>"$FAKE_SD/stopped" ;;
  *) exit 1 ;;
esac`);
  // The deploy: the same call as in deploy.sh, then its work.
  const deploy = join(dir, 'deploy.sh');
  writeFileSync(deploy, `#!/usr/bin/env bash
set -Eeuo pipefail
DSTATE="$FAKE_SD/state"; mkdir -p "$DSTATE"
source "${LIB}"
deploy_detach "$0" "$@"
# Dies at once, with everything in its scope, before the caller looks even once.
[[ -z "\${DIE_NOW:-}" ]] || kill -9 -- "-$(ps -o pgid= -p $$ | tr -d ' ')"
echo "deploy sid=$(ps -o sid= -p $$ | tr -d ' ') detached=\${DEPLOY_DETACHED:-0} args=$*"
sleep "\${WORK_S:-0}"
echo done >"$FAKE_SD/marker"
exit "\${DEPLOY_RC:-0}"
`);
  return { dir, deploy, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_SD: dir, DEPLOY_DETACH_WAIT_S: '5' } };
}

function run(s, env = {}, args = ['hq', '--sha', 'abc']) {
  const p = spawn('bash', [s.deploy, ...args], { env: { ...s.env, ...env }, detached: true });
  let out = '', err = '';
  p.stdout.on('data', (c) => { out += c; });
  p.stderr.on('data', (c) => { err += c; });
  const done = new Promise((resolve) => p.on('exit', (code, signal) => resolve({ code, signal, out, err })));
  return { p, done };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(100); }
  return false;
}

test('the deploy runs in its own scope and session, its output reaches the caller, and the caller exits with its code', async () => {
  const s = setup();
  const { p, done } = run(s, { DEPLOY_RC: '3' });
  const r = await done;
  assert.equal(r.code, 3, r.out + r.err);
  assert.match(r.out, /הפריסה רצה ב-agent-company-deploy-.*\.scope, מחוץ לתהליך שהריץ אותה/);
  assert.match(r.out, /deploy sid=\d+ detached=1 args=hq --sha abc/);
  const sid = Number(/deploy sid=(\d+)/.exec(r.out)[1]);
  assert.notEqual(sid, p.pid, 'setsid: not the caller\'s session (the caller leads its own here)');
  const args = readFileSync(join(s.dir, 'args'), 'utf8');
  assert.match(args, /^--user\n--scope\n/);
  assert.match(args, /--unit=agent-company-deploy-/);
  assert.ok(existsSync(join(s.dir, 'marker')));
  assert.deepEqual(readdirSync(join(s.dir, 'state')).filter((f) => !f.endsWith('.log')), [], 'the caller read the code and removed its files');
});

test('the caller is killed with its whole process group, as a stopped shift or command is: the deploy finishes anyway', async () => {
  const s = setup();
  const { p, done } = run(s, { WORK_S: '2', DEPLOY_RC: '0' });
  assert.ok(await until(() => existsSync(join(s.dir, 'args'))), 'the scope started');
  process.kill(-p.pid, 'SIGKILL');
  const r = await done;
  assert.equal(r.signal, 'SIGKILL');
  assert.ok(!existsSync(join(s.dir, 'marker')), 'not done yet when the caller died');
  assert.ok(await until(() => existsSync(join(s.dir, 'marker'))), 'the deploy went on and finished');
  const state = join(s.dir, 'state');
  assert.ok(await until(() => readdirSync(state).some((f) => f.endsWith('.rc'))));
  const rc = readdirSync(state).find((f) => f.endsWith('.rc'));
  assert.equal(readFileSync(join(state, rc), 'utf8').trim(), '0');
  const log = readdirSync(state).find((f) => f.endsWith('.log'));
  assert.match(readFileSync(join(state, log), 'utf8'), /detached=1/);
});

test('a deploy killed outright, even before the caller looked once, leaves no code: the caller fails and says so', async () => {
  for (let i = 0; i < 3; i++) {
    const s = setup();
    const r = await run(s, { DIE_NOW: '1' }).done;
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /נגמרה בלי קוד יציאה: היא נהרגה מבחוץ/);
  }
});

test('the scope does not come up: the attempt is stopped, and the deploy runs here, as before, and says so', async () => {
  const s = setup();
  const r = await run(s, { FAKE_HANG: '1', DEPLOY_DETACH_WAIT_S: '2', DEPLOY_RC: '5' }).done;
  assert.equal(r.code, 5, r.out + r.err);
  assert.match(r.err, /לא עלה תוך 2 שניות: היא רצה כאן/);
  assert.match(r.out, /detached=0/);
  assert.match(readFileSync(join(s.dir, 'stopped'), 'utf8'), /^agent-company-deploy-.*\.scope$/m);
  const hung = Number(readFileSync(join(s.dir, 'hung.pid'), 'utf8'));
  assert.ok(await until(() => !existsSync(`/proc/${hung}`) || readFileSync(`/proc/${hung}/stat`, 'utf8').split(') ')[1]?.startsWith('Z')), 'the hung systemd-run was killed');
});

test('no systemd user manager: the deploy runs here, as before, and says it is not protected', async () => {
  const s = setup();
  const r = await run(s, { FAKE_NO_BUS: '1', DEPLOY_RC: '4' }).done;
  assert.equal(r.code, 4);
  assert.match(r.err, /אין systemd --user/);
  assert.match(r.out, /detached=0/);
  assert.ok(!existsSync(join(s.dir, 'args')), 'no scope');
});

test('deploy.sh detaches before it takes the lock, so the detached run is the one that holds it', () => {
  const src = readFileSync(join(REPO, 'scripts/deploy.sh'), 'utf8');
  const detach = src.indexOf('deploy_detach "$repo/scripts/deploy.sh" "${orig_args[@]}"');
  assert.ok(detach > 0);
  assert.ok(detach < src.indexOf('exec 9>"$DSTATE/lock"'));
});

test('the scope is stopped: TERM reaches all of it, the deploy rolls back, and the caller gets its code', async () => {
  const s = setup();
  writeFileSync(s.deploy, readFileSync(s.deploy, 'utf8').replace('sleep "${WORK_S:-0}"', () => `trap 'sleep 1; echo back >"$FAKE_SD/back"; exit 143' TERM\necho $$ >"$FAKE_SD/deploy.pid"\nsleep "\${WORK_S:-0}"`));
  const { done } = run(s, { WORK_S: '30' });
  const pid = join(s.dir, 'deploy.pid');
  assert.ok(await until(() => existsSync(pid) && readFileSync(pid, 'utf8').trim()));
  const pgid = Number(readFileSync(`/proc/${readFileSync(pid, 'utf8').trim()}/stat`, 'utf8').split(') ')[1].split(' ')[2]);
  process.kill(-pgid, 'SIGTERM');
  const r = await done;
  assert.equal(r.code, 143, r.out + r.err);
  assert.ok(existsSync(join(s.dir, 'back')));
  assert.doesNotMatch(r.err, /נהרגה מבחוץ/);
  // Time for the rollback before systemd's KILL.
  assert.match(readFileSync(join(s.dir, 'args'), 'utf8'), /^-p\nTimeoutStopSec=300$/m);
});
