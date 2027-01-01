// scripts/lib/deploy-sha.sh: which commit scripts/deploy.sh puts live. A real origin with five commits on main, a
// production clone behind it, and deploy_sha_move called the way deploy.sh calls it (set -Eeuo pipefail, ERR trap).
import './lib/deploy-test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const REPO = join(import.meta.dirname, '..');
const LIB = join(REPO, 'scripts/lib/deploy-sha.sh');
const git = 'git -c user.email=t@t -c user.name=t -c init.defaultBranch=main';
const sh = (cwd, cmd) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8' }).trim();

/** origin: A..E on main and a side branch X; prod: a clone at B. Returns {prod, shas}. */
function fixture() {
  const t = mkdtempSync(join(tmpdir(), 'deploy-sha-'));
  const origin = join(t, 'origin');
  sh(t, `${git} init -q origin`);
  const shas = {};
  for (const c of ['A', 'B', 'C', 'D', 'E']) {
    sh(origin, `echo ${c} >f && ${git} add f && ${git} commit -qm "${c} (#${c.charCodeAt(0)})"`);
    shas[c] = sh(origin, 'git rev-parse HEAD');
  }
  sh(origin, `${git} checkout -qb side ${shas.C} && echo X >f && ${git} commit -qam X && git checkout -q main`);
  shas.X = sh(origin, 'git rev-parse side');
  const prod = join(t, 'prod');
  sh(t, `${git} clone -q origin prod`);
  sh(prod, `git reset -q --hard ${shas.B}`);
  return { prod, shas };
}

/** deploy_sha_move as deploy.sh runs it: after a fetch, under set -Eeuo pipefail with an ERR trap. */
function move(prod, want = '') {
  const r = spawnSync('bash', ['-c', `set -Eeuo pipefail
trap 'echo "ERR trap: $BASH_COMMAND"; exit 9' ERR
source "${LIB}"
git fetch -q origin main side
deploy_sha_move "$1" || { echo "refused: $DEPLOY_SHA_ERR"; exit 1; }
echo "$DEPLOY_PREV $DEPLOY_SHA_TO $DEPLOY_MOVED"`, '_', want], { cwd: prod, encoding: 'utf8' });
  return { code: r.status, out: (r.stdout + r.stderr).trim(), head: sh(prod, 'git rev-parse HEAD') };
}

test('--sha in the middle of the range, then a plain deploy continues from it', () => {
  const { prod, shas } = fixture();
  let r = move(prod, shas.D.slice(0, 10));
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, `${shas.B} ${shas.D} 1`);
  assert.equal(r.head, shas.D);
  // What deploy.sh prints as the range deployed: C and D, not E.
  assert.deepEqual(sh(prod, `git log --format=%s ${shas.B}..${shas.D}`).split('\n'), ['D (#68)', 'C (#67)']);
  r = move(prod);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, `${shas.D} ${shas.E} 1`);
});

test('the same sha again moves nothing; no sha at origin/main moves nothing', () => {
  const { prod, shas } = fixture();
  sh(prod, `git reset -q --hard ${shas.E}`);
  assert.equal(move(prod, shas.E).out, `${shas.E} ${shas.E} 0`);
  assert.equal(move(prod).out, `${shas.E} ${shas.E} 0`);
});

test('refuses, and moves nothing: not on origin/main, backwards, unknown, diverged', () => {
  const { prod, shas } = fixture();
  let r = move(prod, shas.X);
  assert.equal(r.code, 1);
  assert.match(r.out, /לא נמצא ב-origin\/main/);
  assert.equal(r.head, shas.B);

  r = move(prod, shas.A);
  assert.equal(r.code, 1);
  assert.match(r.out, /לא חוזרת אחורה/);
  assert.equal(r.head, shas.B);

  r = move(prod, 'deadbeef');
  assert.equal(r.code, 1);
  assert.match(r.out, /אין commit יחיד בשם deadbeef/);

  sh(prod, `echo L >f && ${git} commit -qam L`);
  const local = sh(prod, 'git rev-parse HEAD');
  r = move(prod, shas.D);
  assert.equal(r.code, 1);
  assert.match(r.out, /לא אב של/);
  r = move(prod);
  assert.equal(r.code, 1);
  assert.match(r.out, /התפצל/);
  assert.equal(r.head, local);
});

test('deploy.sh: --sha needs a value, and an unknown argument is a usage error (before anything runs)', () => {
  for (const args of [['hq', '--sha'], ['hq', '--bogus'], ['all', 'extra'], ['nope']]) {
    const r = spawnSync('bash', [join(REPO, 'scripts/deploy.sh'), ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /usage: .*--sha <sha>/);
  }
});

// deploy_move_or_reexec (#209): a range that changes scripts/deploy.sh runs the new copy, once, with the lock still held.
/** origin: A, B, then C that brings a new scripts/deploy.sh (a stub that prints what it got) and the real lib. prod at B. */
function reexecFixture() {
  const t = mkdtempSync(join(tmpdir(), 'deploy-reexec-'));
  const origin = join(t, 'origin');
  sh(t, `${git} init -q origin`);
  const shas = {};
  for (const c of ['A', 'B']) {
    sh(origin, `echo ${c} >f && ${git} add f && ${git} commit -qm ${c}`);
    shas[c] = sh(origin, 'git rev-parse HEAD');
  }
  sh(origin, `mkdir -p scripts/lib && cp "${LIB}" scripts/lib/ && cat >scripts/deploy.sh <<'STUB'
set -Eeuo pipefail
trap 'echo "ERR trap: $BASH_COMMAND"; exit 9' ERR
source "$(dirname "$0")/lib/deploy-sha.sh"
[[ "\${DEPLOY_REEXEC:-}" == 1 ]] || exec 9>"$LOCKFILE"
flock -n 9 || { echo "lock refused"; exit 1; }
deploy_move_or_reexec "$0" "$@" || { echo "refused: $DEPLOY_SHA_ERR"; exit 1; }
echo "new run: $DEPLOY_PREV $DEPLOY_SHA_TO $DEPLOY_MOVED args=$*"
flock -n "$LOCKFILE" true && echo "lock free" || echo "lock held"
env | grep -c '^DEPLOY_' || true
STUB
${git} add scripts && ${git} commit -qm C`);
  shas.C = sh(origin, 'git rev-parse HEAD');
  sh(origin, `echo D >f && ${git} commit -qam D`);
  shas.D = sh(origin, 'git rev-parse HEAD');
  const prod = join(t, 'prod');
  sh(t, `${git} clone -q origin prod`);
  sh(prod, `git reset -q --hard ${shas.B}`);
  return { prod, shas, lock: join(t, 'lock') };
}

/** The deploy.sh already running (the old copy): takes the lock on fd 9 and calls deploy_move_or_reexec. */
function oldRun(prod, lock, want = '', env = {}) {
  const r = spawnSync('bash', ['-c', `set -Eeuo pipefail
trap 'echo "ERR trap: $BASH_COMMAND"; exit 9' ERR
source "${LIB}"
exec 9>"$LOCKFILE"; flock -n 9
git fetch -q origin main
want_sha="$1"
deploy_move_or_reexec "$PWD/scripts/deploy.sh" hq --sha "$1" || { echo "refused: $DEPLOY_SHA_ERR"; exit 1; }
echo "old run went on: $DEPLOY_PREV $DEPLOY_SHA_TO $DEPLOY_MOVED"`, '_', want], {
    cwd: prod, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCKFILE: lock, ...env },
  });
  return { code: r.status, out: (r.stdout + r.stderr).trim(), head: sh(prod, 'git rev-parse HEAD') };
}

test('a range that changes scripts/deploy.sh runs the new copy once, with the move, the args and the lock', () => {
  const { prod, shas, lock } = reexecFixture();
  const r = oldRun(prod, lock, shas.D);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /old run went on/);
  assert.equal(r.out.match(/ממשיך עם הגרסה/g)?.length, 1, r.out);
  assert.equal(r.out.match(/new run:/g)?.length, 1, r.out);
  assert.match(r.out, new RegExp(`new run: ${shas.B} ${shas.D} 1 args=hq --sha ${shas.D}`));
  assert.match(r.out, /lock held/);
  // The markers are not exported to what the new run starts (checks, builds).
  assert.match(r.out, /\n0$/);
  assert.equal(r.head, shas.D);
});

test('a range that does not touch the scripts goes on in the same run', () => {
  const { prod, shas, lock } = reexecFixture();
  sh(prod, `git reset -q --hard ${shas.C}`);
  const r = oldRun(prod, lock);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, `old run went on: ${shas.C} ${shas.D} 1`);
});

test('DEPLOY_REEXEC=1 without matching DEPLOY_PREV/DEPLOY_SHA_TO is refused and moves nothing', () => {
  const { prod, shas, lock } = reexecFixture();
  for (const env of [{ DEPLOY_REEXEC: '1' }, { DEPLOY_REEXEC: '1', DEPLOY_PREV: shas.A, DEPLOY_SHA_TO: shas.D }]) {
    const r = oldRun(prod, lock, '', env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /refused: הרצה חוזרת \(DEPLOY_REEXEC\)/);
    assert.equal(r.head, shas.B);
  }
});

test('deploy.sh: DEPLOY_REEXEC=1 without the inherited lock fd is refused', () => {
  const t = mkdtempSync(join(tmpdir(), 'deploy-nofd-'));
  const r = spawnSync('bash', [join(REPO, 'scripts/deploy.sh'), 'hq'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: t, DEPLOY_REEXEC: '1', XDG_RUNTIME_DIR: t },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /DEPLOY_REEXEC=1 בלי הנעילה/);
});

/** The real deploy.sh, end to end up to the move: HOME is a temp dir with the production checkout at
 *  ~/projects/agent-company, at B (this tree's deploy.sh and lib); origin/main is C, whose deploy.sh is this one with
 *  `edit` applied. */
function realDeploy(edit, base = 'true') {
  const home = mkdtempSync(join(tmpdir(), 'deploy-real-'));
  const origin = join(home, 'origin');
  sh(home, `${git} init -q origin && mkdir -p origin/scripts origin/packages/shared && cp -r "${join(REPO, 'scripts/lib')}" "${join(REPO, 'scripts/deploy.sh')}" "${join(REPO, 'scripts/company-home.mjs')}" origin/scripts/ && cp -r "${join(REPO, 'packages/shared/src')}" origin/packages/shared/ && echo '{"type":"module"}' >origin/package.json`);
  sh(origin, `${base} && ${git} add -A && ${git} commit -qm B`);
  const B = sh(origin, 'git rev-parse HEAD');
  sh(origin, `${edit} && ${git} commit -qam C`);
  const C = sh(origin, 'git rev-parse HEAD');
  const prod = join(home, 'projects/agent-company');
  sh(home, `mkdir -p projects && ${git} clone -q origin projects/agent-company && git -C projects/agent-company reset -q --hard ${B}`);
  const r = spawnSync('bash', [join(prod, 'scripts/deploy.sh'), 'hq', '--sha', C.slice(0, 12)], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: home },
  });
  return { B, C, code: r.status, out: (r.stdout + r.stderr).trim(), head: sh(prod, 'git rev-parse HEAD') };
}

test('deploy.sh itself: the new copy takes over right after the move, with the original arguments', () => {
  const marker = `echo "NEW RUN $prev_sha $sha $moved_checkout args=\${orig_args[*]}"; exit 0`;
  const r = realDeploy(`sed -i '/^\\[\\[ -n "\\$prev_sha" \\]\\] || take_move/a ${marker.replace(/'/g, `'\\''`)}' scripts/deploy.sh`);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out.match(/NEW RUN/g)?.length, 1, r.out);
  assert.match(r.out, new RegExp(`NEW RUN ${r.B} ${r.C} 1 args=hq --sha ${r.C.slice(0, 12)}`));
  assert.equal(r.head, r.C);
});

test('deploy.sh itself: the new copy failing before it reaches the move still puts the checkout back', () => {
  const r = realDeploy(`sed -i 's/^# ── preflight/false\\n&/' scripts/deploy.sh`);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /ממשיך עם הגרסה/);
  assert.match(r.out, /ה-checkout חזר ל-/);
  assert.equal(r.head, r.B);
});

test('deploy.sh itself: a tracked file the run chmods (as the tests do a fixture) does not stop the checkout going back', () => {
  // 22/11: a fixture changed in the range, the tests chmod it (same mode, new ctime), and reset --keep refused with
  // "not uptodate" while the summary said the checkout was back. The sleep: a stat newer than the index is checked by
  // content (racy git), so the stale stat only shows a second after the move.
  const r = realDeploy(`echo C >fx && sed -i 's|^# ── preflight|sleep 1.1; chmod 644 "$HOME/projects/agent-company/fx"; false\\n&|' scripts/deploy.sh`, 'echo B >fx');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /ה-checkout חזר ל-/);
  assert.doesNotMatch(r.out, /ה-checkout לא חזר/);
  assert.equal(r.head, r.B);
});

test('deploy.sh itself: a checkout that cannot go back is said as it is, not "back"', () => {
  const r = realDeploy(`echo C >fx && sed -i 's|^# ── preflight|echo local >"$HOME/projects/agent-company/fx"; false\\n&|' scripts/deploy.sh`, 'echo B >fx');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /ה-checkout לא חזר/);
  assert.doesNotMatch(r.out, /ה-checkout חזר ל-/);
  assert.equal(r.head, r.C);
});

// A failed or stopped deploy of hq goes back to the version hq really runs (deploy/hq.sha).
/** deploy_prev_running with hq.sha = `running`, after a move from `prev` to `to`. */
function prevRunning(prod, running, prev, to) {
  const file = join(prod, '../hq.sha');
  sh(prod, `rm -f "${file}"`);
  if (running !== null) writeFileSync(file, `${running}\n`);
  const r = spawnSync('bash', ['-c', `set -Eeuo pipefail
trap 'echo "ERR trap: $BASH_COMMAND"; exit 9' ERR
source "${LIB}"
DEPLOY_PREV="$2"; DEPLOY_SHA_TO="$3"; DEPLOY_MOVED=0; [[ "$2" == "$3" ]] || DEPLOY_MOVED=1
deploy_prev_running "$1"
echo "$DEPLOY_PREV $DEPLOY_MOVED"; echo "note: $DEPLOY_PREV_NOTE"`, '_', file, prev, to], { cwd: prod, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [got, note] = r.stdout.trim().split('\n');
  return { got, note: note.replace(/^note: ?/, '') };
}

test('the version to go back to is hq.sha: when it is not where the checkout stood, and also when nothing moved', () => {
  const { prod, shas } = fixture();
  const s7 = (c) => shas[c].slice(0, 7);
  let r = prevRunning(prod, shas.A, shas.B, shas.D);
  assert.equal(r.got, `${shas.A} 1`);
  assert.match(r.note, new RegExp(`ה-checkout היה על ${s7('B')}, אבל hq רץ על ${s7('A')}.*חוזרים ל-${s7('A')}`));
  // The checkout already stood on the target: it still has to go back.
  assert.equal(prevRunning(prod, shas.A, shas.D, shas.D).got, `${shas.A} 1`);
  // hq runs the target, and the checkout was behind it: a failure leaves it there.
  assert.equal(prevRunning(prod, shas.D, shas.B, shas.D).got, `${shas.D} 0`);
  assert.deepEqual(prevRunning(prod, shas.B, shas.B, shas.D), { got: `${shas.B} 1`, note: '' });
});

test('hq.sha that is missing, broken, unknown or not before the target is not used, and that is said', () => {
  const { prod, shas } = fixture();
  assert.deepEqual(prevRunning(prod, null, shas.B, shas.D), { got: `${shas.B} 1`, note: '' });
  for (const bad of ['', 'main', 'f'.repeat(40)]) {
    const r = prevRunning(prod, bad, shas.B, shas.D);
    assert.equal(r.got, `${shas.B} 1`);
    assert.match(r.note, /אין commit תקין/);
  }
  for (const other of [shas.E, shas.X]) {
    const r = prevRunning(prod, other, shas.B, shas.D);
    assert.equal(r.got, `${shas.B} 1`);
    assert.match(r.note, /שלא נמצא לפני/);
  }
});

/** The code put into deploy.sh right after the move was taken: the place of the checks and everything after them. */
const AFTER_MOVE = '# npm ci only when package-lock.json differs';
const inject = (file, code) => {
  const src = readFileSync(file, 'utf8');
  assert.ok(src.includes(AFTER_MOVE));
  writeFileSync(file, src.replace(AFTER_MOVE, () => `${code}\n${AFTER_MOVE}`));
};
/** The deploy.sh from before that, as far as the hand-over goes: it moves, and gives the new copy where the checkout stood. */
const OLD_COPY = `set -Eeuo pipefail
cd "$(dirname "$0")/.."
exec 9>"$HOME/.local/state/agent-company/deploy/lock"; flock -n 9
git fetch -q origin main
DEPLOY_PREV="$(git rev-parse HEAD)"
git merge -q --ff-only origin/main
export DEPLOY_REEXEC=1 DEPLOY_PREV DEPLOY_SHA_TO="$(git rev-parse HEAD)" DEPLOY_MOVED=1 DEPLOY_LEASE="none x"
exec bash "$PWD/scripts/deploy.sh" "$@"
`;

/**
 * After a deploy that was stopped: hq runs A (hq.sha), the checkout stands on B, origin/main is C. The real deploy.sh runs from B, with
 * `code` in place of its checks. old: B has the old copy. sameScripts: C changes no script, so there is no re-exec.
 * lockAt: the commit that changes package-lock.json. gitBody: what a `git` on PATH does before the real one. systemctl, curl and npm are fakes that log to `calls`, with HEAD at that moment.
 */
function stuck({ code, old = false, sameScripts = false, lockAt = 'none', gitBody = null, env = {} }) {
  const home = mkdtempSync(join(tmpdir(), 'deploy-stuck-'));
  const origin = join(home, 'origin');
  const calls = join(home, 'calls');
  sh(home, `${git} init -q origin && mkdir -p origin/scripts origin/packages/shared origin/packages/mcp-company/src && cp -r "${join(REPO, 'scripts/lib')}" "${join(REPO, 'scripts/deploy.sh')}" "${join(REPO, 'scripts/company-home.mjs')}" origin/scripts/ && cp -r "${join(REPO, 'packages/shared/src')}" origin/packages/shared/ && cp "${join(REPO, 'packages/mcp-company/src/hq-client.ts')}" origin/packages/mcp-company/src/ && echo '{"type":"module"}' >origin/package.json && echo 1 >origin/package-lock.json`);
  const script = join(origin, 'scripts/deploy.sh');
  const real = readFileSync(script, 'utf8');
  const shas = {};
  for (const c of ['A', 'B', 'C']) {
    writeFileSync(join(origin, 'f'), c);
    if (c === lockAt) writeFileSync(join(origin, 'package-lock.json'), '2\n');
    if (c === 'B' && old) writeFileSync(script, OLD_COPY);
    if (c === (sameScripts ? 'B' : 'C')) { writeFileSync(script, real); inject(script, code); }
    sh(origin, `${git} add -A && ${git} commit -qm ${c}`);
    shas[c] = sh(origin, 'git rev-parse HEAD');
  }
  const prod = join(home, 'projects/agent-company');
  sh(home, `mkdir -p projects && ${git} clone -q origin projects/agent-company && git -C projects/agent-company reset -q --hard ${shas.B}`);
  const dstate = join(home, '.local/state/agent-company/deploy');
  mkdirSync(dstate, { recursive: true });
  writeFileSync(join(dstate, 'hq.sha'), `${shas.A}\n`);
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const exe = (name, body) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  // No user bus: the deploy runs here, without a scope.
  exe('systemctl', `[[ "$2" != show-environment ]] || exit 1\necho "systemctl $* @ $(git -C "${prod}" rev-parse HEAD)" >>"${calls}"`);
  exe('curl', 'echo -n 200');
  exe('npm', `echo "npm $* @ $(git -C "${prod}" rev-parse HEAD)" >>"${calls}"`);
  if (gitBody) exe('git', `${gitBody}\nexec "${sh(home, 'command -v git')}" "$@"`);
  return {
    home, prod, shas, dstate,
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
    head: () => sh(prod, 'git rev-parse HEAD'),
    /** Runs it in a process group of its own; when `ready` shows in its output, `signal` goes to the whole group, as a stopped scope gets it. */
    run: (target = 'hq', { ready, signal } = {}) => new Promise((resolve) => {
      const p = spawn('bash', [join(prod, 'scripts/deploy.sh'), target], {
        detached: true, env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: home, ...env },
      });
      let out = '';
      let sent = false;
      const on = (c) => {
        out += c;
        if (ready && !sent && out.includes(ready)) { sent = true; process.kill(-p.pid, signal); }
      };
      p.stdout.on('data', on);
      p.stderr.on('data', on);
      p.on('close', (code) => resolve({ code, out }));
    }),
  };
}

for (const [name, opts] of [
  ['the old copy hands over where the checkout stood', { old: true }],
  ['this copy hands over', {}],
  ['no re-exec', { sameScripts: true }],
]) {
  test(`a deploy after one that was stopped, failing after the restart, goes back to what hq ran, not to where the checkout stood (${name})`, async () => {
    const s = stuck({ ...opts, code: 'hq_restarted=1; false' });
    const r = await s.run();
    assert.equal(r.code, 1, r.out);
    assert.equal(s.head(), s.shas.A, r.out);
    assert.ok(s.calls().includes(`systemctl --user restart agent-company-hq @ ${s.shas.A}`), s.calls().join('\n'));
    const [a, b, c] = ['A', 'B', 'C'].map((x) => s.shas[x].slice(0, 7));
    assert.equal(r.out.match(new RegExp(`• ה-checkout היה על ${b}, אבל hq רץ על ${a}`, 'g'))?.length, 1, r.out);
    const summary = readFileSync(join(s.dstate, 'last-summary.txt'), 'utf8');
    assert.match(summary, new RegExp(`ה-checkout היה על ${b}, אבל hq רץ על ${a}`));
    assert.match(summary, new RegExp(`ה-checkout חזר ל-${a}`));
    assert.match(summary, new RegExp(`hq הופעל מחדש על ${a}`));
    // The range is what hq did not have yet: B too.
    assert.match(summary, new RegExp(`הטווח שנפרס \\(${a}\\.\\.${c}\\):\\n  ${c} C\\n  ${b} B`));
    // package-lock.json did not change: node_modules stays.
    assert.ok(!s.calls().some((l) => l.startsWith('npm')), s.calls().join('\n'));
  });
}

test('package-lock.json is compared with what hq ran: a change the stopped deploy brought is installed back', async () => {
  const s = stuck({ lockAt: 'B', code: 'false' });
  const r = await s.run();
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(s.calls(), [`npm ci --no-audit --no-fund @ ${s.shas.A}`]);
  assert.equal(readFileSync(join(s.dstate, 'npm-lock.sha256'), 'utf8').trim(), sh(s.prod, 'sha256sum package-lock.json | cut -c1-64'));
});

test('a deploy of the app goes back to where the checkout stood: it does not touch what hq runs', async () => {
  const s = stuck({ code: 'false' });
  const r = await s.run('app');
  assert.equal(r.code, 1, r.out);
  assert.equal(s.head(), s.shas.B, r.out);
});

for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
  test(`${signal} in the middle, before anything was replaced: the checkout goes back, the lease is released, hq is not restarted`, async () => {
    const seen = [];
    const hq = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const b = JSON.parse(body);
        seen.push(b);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(b.op === 'reserve' ? { status: 'granted', lease: 'lease-5' } : { status: 'released' }));
      });
    });
    await new Promise((resolve) => hq.listen(0, '127.0.0.1', resolve));
    const s = stuck({ code: 'npm_touched=1; echo READY; sleep 30', env: { COMPANY_IDENTITY: 'w', COMPANY_SHIFT: 'w-1', COMPANY_HQ_URL: `http://127.0.0.1:${hq.address().port}` } });
    const r = await s.run('hq', { ready: 'READY', signal });
    hq.close();
    assert.equal(r.code, code, r.out);
    assert.match(r.out, /נכשל: הפריסה נעצרה באמצע/);
    assert.equal(s.head(), s.shas.A, r.out);
    assert.deepEqual(seen.map((b) => [b.op, b.lease ?? null]), [['reserve', null], ['release', 'lease-5']]);
    // The npm ci that was cut runs again, on the version that went back; nothing else ran.
    assert.deepEqual(s.calls(), [`npm ci --no-audit --no-fund @ ${s.shas.A}`]);
    assert.match(readFileSync(join(s.dstate, 'last-summary.txt'), 'utf8'), new RegExp(`קוד ${code}`));
  });
}

test('SIGTERM while git moves the checkout: git finishes, and the checkout goes back whole', async () => {
  const s = stuck({ code: 'echo NOT-REACHED', sameScripts: true, gitBody: 'if [[ "$1" == merge ]]; then echo MOVING >&2; sleep 1; fi' });
  const r = await s.run('hq', { ready: 'MOVING', signal: 'SIGTERM' });
  assert.equal(r.code, 143, r.out);
  assert.doesNotMatch(r.out, /NOT-REACHED/);
  assert.equal(s.head(), s.shas.A, r.out);
  assert.equal(sh(s.prod, 'git status --porcelain'), '');
});
