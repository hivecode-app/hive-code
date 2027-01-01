// scripts/lib/deploy-lease.mjs and deploy-checks.sh (task 2497): deploy.sh's checks run under a lease, wait their turn
// in the queue and say so, and run without one, in words, when hq does not answer or the deploy is not inside a shift.
import './lib/deploy-test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

const REPO = join(import.meta.dirname, '..');
const LEASE = join(REPO, 'scripts/lib/deploy-lease.mjs');
const CHECKS = join(REPO, 'scripts/lib/deploy-checks.sh');
const SHIFT = { COMPANY_IDENTITY: 'w', COMPANY_SHIFT: 'w-1' };

/** A fake hq that answers /v1/lease from `replies` in order, and records the requests. */
async function fakeHq(replies) {
  const seen = [];
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(JSON.parse(body));
      const [status, reply] = replies.shift() ?? [500, { error: 'no more' }];
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => s.close() };
}

function run(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [LEASE, 'test-full', 'פריסה (hq)'], { env: { PATH: process.env.PATH, ...env } });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    p.on('exit', (code) => resolve({ code, out: out.trim(), err }));
  });
}

test('no place: the deploy waits in the queue, says where it stands, and goes on with the same lease once granted', async () => {
  const hq = await fakeHq([
    [200, { status: 'queued', lease: 'lease-7', position: 2, holder: 'משימה 351 · build', eta_min: 12, message: '' }],
    [200, { status: 'queued', lease: 'lease-7', position: 1, message: '' }],
    [200, { status: 'granted', lease: 'lease-7', message: '' }],
  ]);
  const r = await run({ ...SHIFT, COMPANY_HQ_URL: hq.url });
  hq.close();
  assert.equal(r.code, 0);
  assert.equal(r.out, 'lease-7');
  assert.match(r.err, /מחכה ל-test-full \(lease-7\): מקום 2 בתור · מחזיק: משימה 351 · build · בערך 12 דקות/);
  assert.match(r.err, /מקום 1 בתור/);
  assert.deepEqual(hq.seen.map((s) => [s.op, s.class ?? null, s.lease ?? null, s.identity, s.shift]), [
    ['reserve', 'test-full', null, 'w', 'w-1'], ['reserve', null, 'lease-7', 'w', 'w-1'], ['reserve', null, 'lease-7', 'w', 'w-1'],
  ]);
});

test('hq down: no lease, and a clear line that the checks run without one', async () => {
  const hq = await fakeHq([]);
  hq.close();
  const r = await run({ ...SHIFT, COMPANY_HQ_URL: hq.url });
  assert.equal(r.code, 0);
  assert.match(r.out, /^none hq לא עונה .*השלב רץ בלי הזמנה ובלי תקרה\.$/);
  assert.match(r.err, /hq לא עונה .*השלב רץ בלי הזמנה ובלי תקרה/);
});

test('a deploy by hand, outside a shift: no lease, in words, and hq is not asked', async () => {
  const hq = await fakeHq([]);
  const r = await run({ COMPANY_HQ_URL: hq.url });
  hq.close();
  assert.match(r.out, /^none הפריסה לא רצה בתוך משמרת.*בלי הזמנה/);
  assert.equal(hq.seen.length, 0);
});

test('hq refuses (no live shift, no such class): no lease, and the reason is said', async () => {
  const hq = await fakeHq([[403, { error: 'reserve: no live shift w-1 of w' }], [503, { error: 'starting' }]]);
  const refused = await run({ ...SHIFT, COMPANY_HQ_URL: hq.url });
  const broken = await run({ ...SHIFT, COMPANY_HQ_URL: hq.url });
  hq.close();
  assert.match(refused.out, /^none hq סירב לבקשה \(reserve: no live shift w-1 of w\)/);
  // A 5xx is hq failing, not a refusal.
  assert.match(broken.out, /^none hq ענה בשגיאה \(starting\)/);
});

test('--release gives back the lease the deploy will not run under', async () => {
  const hq = await fakeHq([[200, { status: 'released' }]]);
  const r = await new Promise((resolve) => {
    spawn(process.execPath, [LEASE, '--release', 'lease-9'], { env: { PATH: process.env.PATH, ...SHIFT, COMPANY_HQ_URL: hq.url } }).on('exit', resolve);
  });
  hq.close();
  assert.equal(r, 0);
  assert.deepEqual(hq.seen, [{ op: 'release', identity: 'w', lease: 'lease-9' }]);
});

test('stopped while it waits in the queue: the place goes back at once', async () => {
  const hq = await fakeHq([
    [200, { status: 'queued', lease: 'lease-8', position: 1, message: '' }],
    ...Array.from({ length: 5000 }, () => [200, { status: 'queued', lease: 'lease-8', position: 1, message: '' }]),
  ]);
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, [LEASE, 'test-full'], { env: { PATH: process.env.PATH, ...SHIFT, COMPANY_HQ_URL: hq.url } });
    p.stderr.once('data', () => p.kill('SIGTERM'));
    p.on('exit', resolve);
  });
  hq.close();
  assert.equal(code, 143);
  assert.ok(hq.seen.some((b) => b.op === 'release' && b.lease === 'lease-8'), JSON.stringify(hq.seen.slice(-3)));
});

for (const status of ['queued', 'granted']) test(`stopped before hq answered the first request (${status}): the lease hq made for it goes back too`, async () => {
  const seen = [];
  let asked;
  const first = new Promise((resolve) => { asked = resolve; });
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const b = JSON.parse(body);
      seen.push(b);
      if (b.op === 'reserve') { asked(); setTimeout(() => res.end(JSON.stringify({ status, lease: 'lease-3', message: '' })), 500); } else res.end('{}');
    });
  });
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const p = spawn(process.execPath, [LEASE, 'test-full'], { env: { PATH: process.env.PATH, ...SHIFT, COMPANY_HQ_URL: `http://127.0.0.1:${s.address().port}` } });
  const exit = new Promise((resolve) => p.on('exit', resolve));
  await first;
  p.kill('SIGTERM');
  assert.equal(await exit, 143);
  s.close();
  // A new lease is asked without a wait, so that its name is known at once.
  assert.equal(seen[0].wait, 0);
  assert.ok(seen.some((b) => b.op === 'release' && b.lease === 'lease-3'), JSON.stringify(seen));
});

test('deploy-checks.sh: the failing step is written for deploy.sh, and the app checks run only for app and all', () => {
  const t = mkdtempSync(join(tmpdir(), 'deploy-checks-'));
  const npm = join(t, 'npm');
  // A fake npm: logs its args, and fails on typecheck when FAIL_TYPECHECK is set, on test:deploy (with a line of output) when FAIL_DEPLOY is.
  writeFileSync(npm, `#!/usr/bin/env bash\necho "$*" >>"${t}/calls"\n[[ "$*" == *typecheck* && -n "\${FAIL_TYPECHECK:-}" ]] && exit 1\n[[ "$*" == *test:deploy* && -n "\${FAIL_DEPLOY:-}" ]] && { echo "not ok 3 - the fixture"; exit 1; }\nexit 0\n`);
  chmodSync(npm, 0o755);
  const go = (target, extra = {}) => spawnSync('bash', [CHECKS, target], {
    cwd: t, encoding: 'utf8',
    env: { PATH: `${t}:${process.env.PATH}`, DSTATE: t, FLUTTER: '/bin/false', DEPLOY_CHECKS_FAILED: join(t, 'failed'), ...extra },
  });
  assert.equal(go('hq', { NPM_CI: '1' }).status, 0);
  assert.deepEqual(readFileSync(join(t, 'calls'), 'utf8').trim().split('\n'), ['ci --no-audit --no-fund', 'run -s check:contract', 'run -s test:contract', 'run -s test:deploy', 'run -s typecheck', 'test']);
  assert.equal(go('hq', { FAIL_TYPECHECK: '1' }).status, 1);
  assert.equal(readFileSync(join(t, 'failed'), 'utf8').trim(), 'typecheck');
  // What failed is kept (task 2717): the output of test:deploy is in a log in DSTATE, and the failure points to it.
  assert.equal(go('hq', { FAIL_DEPLOY: '1' }).status, 1);
  assert.equal(readFileSync(join(t, 'failed'), 'utf8').trim(), `test:deploy (הלוג: ${join(t, 'last-test-deploy.log')})`);
  assert.match(readFileSync(join(t, 'last-test-deploy.log'), 'utf8'), /not ok 3 - the fixture/);
  assert.equal(go('app').status, 1);
  assert.equal(readFileSync(join(t, 'failed'), 'utf8').trim(), 'flutter analyze');
});

test('deploy.sh takes the lease before the checkout moves, and runs its checks under company-run with it', () => {
  const src = readFileSync(join(REPO, 'scripts/deploy.sh'), 'utf8');
  const reserve = src.indexOf('node scripts/lib/deploy-lease.mjs test-full');
  const move = src.indexOf('deploy_move_or_reexec "$repo/scripts/deploy.sh"');
  const checks = src.indexOf('checks=(scripts/company-run --lease "$lease" -- "${checks[@]}")');
  assert.ok(reserve > 0 && move > 0 && checks > 0);
  // A wait in the queue happens while production is untouched: nothing to roll back if it is stopped there.
  assert.ok(reserve < move, 'the lease is taken before deploy_move_or_reexec');
  assert.ok(move < checks);
  // A re-exec inherits the lease rather than asking again, and a stop before the checks gives it back.
  assert.match(src, /export DEPLOY_LEASE="\$lease_line"/);
  assert.match(src, /refuse\(\) \{\n.*\n  release_lease/);
  // No npm ci, test or typecheck runs in deploy.sh itself, outside the lease (the rollback's npm ci aside).
  assert.doesNotMatch(src, /^\s*(npm (test|run -s typecheck)|if \(\(lock_changed\)\); then npm ci)/m);
});

test('a re-exec from a deploy.sh older than the lease (no DEPLOY_LEASE) gets past its first lines under set -u', () => {
  // The first deploy that brings task 2497: the old deploy.sh re-execs the new one with DEPLOY_REEXEC and no DEPLOY_LEASE.
  // Every line of deploy.sh that reads DEPLOY_LEASE runs here as deploy.sh runs it, with the variable unset.
  const lines = readFileSync(join(REPO, 'scripts/deploy.sh'), 'utf8').split('\n').filter((l) => l.includes('DEPLOY_LEASE') && !l.trim().startsWith('#'));
  assert.ok(lines.length > 0);
  for (const l of lines) {
    const read = l.match(/lease(_line)?="\$\{DEPLOY_LEASE[^}]*\}"(; lease="\$\{lease%% \*\}")?/g) ?? [];
    for (const stmt of read) {
      const r = spawnSync('bash', ['-c', `set -Eeuo pipefail; trap 'exit 99' ERR; ${stmt}; echo "ok:$lease"`], { encoding: 'utf8', env: { PATH: process.env.PATH } });
      assert.equal(r.status, 0, `${stmt}: ${r.stderr}`);
    }
  }
});

/**
 * deploy.sh's build_app, run as deploy.sh runs it, in a scratch git checkout: the real deploy-lease.mjs against a fake
 * hq, a fake company-run that logs its args and runs the command, and a fake flutter that logs its own.
 */
async function buildApp(replies, env = SHIFT, properties = null) {
  const hq = await fakeHq(replies);
  const t = mkdtempSync(join(tmpdir(), 'deploy-build-'));
  spawnSync('bash', ['-c', `cd "${t}" && mkdir -p scripts packages/app && ln -s "${join(REPO, 'scripts/lib')}" scripts/lib && git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one`]);
  writeFileSync(join(t, 'scripts/company-run'), `#!/usr/bin/env bash\necho "$*" >>"${t}/run"\n[[ "$1" == --lease && "$3" == -- ]] || exit 2\nshift 3\nexec "$@"\n`);
  writeFileSync(join(t, 'flutter'), `#!/usr/bin/env bash\necho "$PWD $*" >>"${t}/flutter.log"\n`);
  chmodSync(join(t, 'scripts/company-run'), 0o755);
  chmodSync(join(t, 'flutter'), 0o755);
  if (properties != null) {
    mkdirSync(join(t, 'company/local/android'), { recursive: true });
    writeFileSync(join(t, 'company/local/android/android.properties'), properties);
  }
  const src = readFileSync(join(REPO, 'scripts/deploy.sh'), 'utf8');
  const fn = src.match(/^build_app\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];
  assert.ok(fn, 'build_app in deploy.sh');
  const script = `set -Eeuo pipefail; say() { echo "say: $1"; }; step() { :; }; fail() { echo "fail: $1"; exit 1; }
    target=app; CHOME="${t}"; FLUTTER="${t}/flutter"; lease=""
    ${fn}
    build_app; echo "lease after: [$lease]"`;
  // Not spawnSync: the fake hq answers from this process's event loop.
  const r = await new Promise((resolve) => {
    const p = spawn('bash', ['-c', script], { cwd: t, env: { PATH: process.env.PATH, COMPANY_HQ_URL: hq.url, ...env } });
    let stdout = '', stderr = '';
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('exit', (status) => resolve({ status, stdout, stderr }));
  });
  hq.close();
  const read = (f) => { try { return readFileSync(join(t, f), 'utf8').trim(); } catch { return ''; } };
  return { ...r, seen: hq.seen, run: read('run'), flutter: read('flutter.log'), t };
}

test("deploy.sh builds the app (web and APK) under a lease of build, through company-run", async () => {
  const r = await buildApp([
    [200, { status: 'queued', lease: 'lease-4', position: 1, holder: 'משימה 351 · build', message: '' }],
    [200, { status: 'granted', lease: 'lease-4', message: '' }],
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.seen[0].class, 'build');
  // No place: it waited in the queue and said so, and did not fail.
  assert.match(r.stderr, /מחכה ל-build \(lease-4\): מקום 1 בתור · מחזיק: משימה 351 · build/);
  assert.match(r.stdout, /say: ה-build של האפליקציה רץ תחת lease-4 \(build\)/);
  assert.match(r.run, /^--lease lease-4 -- env FLUTTER=\S+ APP_BUILD=1 bash -c /);
  // Both builds ran, from packages/app, inside the command company-run ran.
  assert.deepEqual(r.flutter.split('\n'), [
    `${r.t}/packages/app build web --release --base-href / --no-web-resources-cdn`,
    `${r.t}/packages/app build apk --release --split-per-abi --build-number=1`,
  ]);
  // company-run released it: a later fail() has nothing to give back.
  assert.match(r.stdout, /lease after: \[\]/);
});

test('deploy.sh builds the app without a lease, in words, when there is none (by hand, outside a shift)', async () => {
  const r = await buildApp([], {});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.seen.length, 0);
  assert.equal(r.run, '');
  assert.match(r.stdout, /say: ה-build של האפליקציה רץ בלי הזמנה: הפריסה לא רצה בתוך משמרת/);
  assert.equal(r.flutter.split('\n').length, 2);
});

test('deploy.sh adds the buildNumberOffset of android.properties to the build number, and refuses one that is not a number', async () => {
  const number = (r) => r.flutter.match(/--build-number=(\S+)/)?.[1];
  for (const [properties, want] of [
    ['applicationId=app.example\nbuildNumberOffset=1000\n', '1001'],
    ['buildNumberOffset = 1000 \r\n', '1001'],
    ['buildNumberOffset:1000', '1001'],
    ['applicationId=app.example\n# buildNumberOffset=5\n', '1'],
  ]) {
    const r = await buildApp([], {}, properties);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(number(r), want, properties);
  }
  for (const bad of ['1e3', '-5', '08', '12x', '1 000', '1000 # note', '']) {
    const r = await buildApp([], {}, `buildNumberOffset=${bad}\n`);
    assert.equal(r.status, 1, bad);
    assert.match(r.stdout, /fail: buildNumberOffset/);
    assert.equal(r.flutter, '', 'nothing was built');
  }
});

test('deploy.sh builds the app under its lease after hq in all, and nowhere outside build_app', () => {
  const src = readFileSync(join(REPO, 'scripts/deploy.sh'), 'utf8');
  assert.match(src, /^  app\) build_app; deploy_app ;;$/m);
  // hq's restart does not wait on the build queue with the checkout already moved.
  assert.match(src, /^  all\) deploy_hq; build_app; deploy_app; deploy_caddy ;;$/m);
  // flutter build runs only inside build_app, not in deploy_app outside the lease.
  const app = src.match(/^deploy_app\(\) \{\n[\s\S]*?\n\}\n/m)?.[0] ?? '';
  assert.ok(app);
  assert.doesNotMatch(app, /FLUTTER/);
});
