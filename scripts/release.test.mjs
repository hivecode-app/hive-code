// scripts/release.sh end to end, with fake Flutter and Android tools, in a checkout where no packages were installed: that is
// how release-build.yml runs it, in two jobs (--build-app without the signing key, then --app with it).
import './lib/deploy-test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';

const REPO = join(import.meta.dirname, '..');
const KEY = 'ab'.repeat(32);

function sh(cwd, cmd, ...args) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  const repo = join(dir, 'repo'), bin = join(dir, 'bin'), out = join(dir, 'out'), calls = join(dir, 'calls');
  for (const d of ['scripts', 'packages/mcp-company', 'packages/hooks', 'packages/shared']) {
    cpSync(join(REPO, d), join(repo, d), { recursive: true, filter: (p) => !['node_modules', 'dist'].includes(basename(p)) });
  }
  mkdirSync(join(repo, 'packages/app'), { recursive: true });
  writeFileSync(join(repo, 'packages/app/pubspec.yaml'), 'name: app\n');
  sh(repo, 'git', 'init', '-q');
  sh(repo, 'git', 'add', '-A');
  sh(repo, 'git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x');

  mkdirSync(bin);
  writeFileSync(calls, '');
  const tool = (name, body) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\nset -e\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  tool('flutter', `echo "flutter $*" >>'${calls}'
case "$1 $2" in
  "build web") mkdir -p build/web; echo web >build/web/index.html ;;
  "build apk") mkdir -p build/app/outputs/flutter-apk; truncate -s 6M build/app/outputs/flutter-apk/app-arm64-v8a-release.apk ;;
esac`);
  tool('apksigner', `[[ "$1" != sign ]] || { echo "apksigner $* $KS_PASS $KEY_PASS" >>'${calls}'; echo signed >>"\${!#}"; }
echo "Signer #1 certificate SHA-256 digest: ${KEY}"`);
  tool('aapt2', `echo "package: name='app.hivecode' versionCode='7' versionName='1.2.3'"`);
  tool('company-run', `echo "company-run $1 $2 $3" >>'${calls}'; shift 3; exec "$@"`);

  const run = (args, env = {}) => {
    const r = spawnSync('bash', ['scripts/release.sh', ...args], {
      cwd: repo, encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: tmpdir(), FLUTTER: join(bin, 'flutter'), APKSIGNER: join(bin, 'apksigner'), AAPT2: join(bin, 'aapt2'), ...env },
    });
    const lines = readFileSync(calls, 'utf8').trim().split('\n');
    writeFileSync(calls, '');
    return { ...r, lines, calls: lines.map((l) => l.split(' ').slice(0, 3).join(' ')) };
  };
  return { dir, repo, out, run };
}

function release(env) {
  const s = setup();
  return { ...s, ...s.run(['1.2.3', '--no-publish', '--out', s.out], env) };
}

test('a release builds where no packages were installed', () => {
  const r = release();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(r.repo, 'node_modules')));
  assert.deepEqual(r.calls, ['flutter pub get', 'flutter build web', 'flutter build apk']);
  sh(r.out, 'sha256sum', '-c', 'SHA256SUMS');
  sh(r.out, 'tar', '-xzf', 'agent-company-v1.2.3.tar.gz');
  const top = join(r.out, 'agent-company-v1.2.3');
  assert.equal(readFileSync(join(top, 'web/index.html'), 'utf8'), 'web\n');
  assert.equal(readFileSync(join(top, '.engine-release'), 'utf8'), `v1.2.3 ${sh(r.repo, 'git', 'rev-parse', 'HEAD')}\n`);
  const app = JSON.parse(readFileSync(join(top, 'apk/app-release.json'), 'utf8'));
  assert.deepEqual([app.version_code, app.version_name, app.apk_key_hash], [7, '1.2.3', Buffer.from(KEY, 'hex').toString('base64url')]);
});

test('in a shift each build waits in the queue', () => {
  const r = release({ COMPANY_IDENTITY: 'w', COMPANY_SHIFT: 'w-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, ['flutter pub get', 'company-run --class build', 'flutter build web', 'company-run --class build', 'flutter build apk']);
});

test('the two halves: the build gets no key, and the signing runs no Flutter', () => {
  const { dir, repo, out, run } = setup();
  const app = join(dir, 'app'), key = join(dir, 'key.properties');
  const built = run(['1.2.3', '--build-app', app], { APKSIGNER: '/none', AAPT2: '/none' });
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(built.calls, ['flutter pub get', 'flutter build web', 'flutter build apk']);

  const sign = (...args) => run([...args, '--app', app, '--no-publish', '--out', out], { FLUTTER: '/none', AGENT_COMPANY_KEY_PROPERTIES: key });
  assert.notEqual(sign('1.2.3').status, 0, 'no key, no release');
  // As release-build.yml writes it: the last storeFile wins.
  writeFileSync(key, 'storeFile=/old.jks\nstorePassword=s3=cret\nkeyAlias=company\nkeyPassword=other\nstoreFile=/new.jks\n');
  const signed = sign('1.2.3');
  assert.equal(signed.status, 0, signed.stderr);
  assert.match(signed.lines.join('\n'), /^apksigner sign --ks \/new\.jks --ks-key-alias company --ks-pass env:KS_PASS --key-pass env:KEY_PASS --v1-signing-enabled false --v3-signing-enabled false \S+\/app\.apk s3=cret other$/);
  sh(out, 'sha256sum', '-c', 'SHA256SUMS');
  sh(out, 'tar', '-xzf', 'agent-company-v1.2.3.tar.gz');
  const top = join(out, 'agent-company-v1.2.3');
  assert.equal(readFileSync(join(top, 'web/index.html'), 'utf8'), 'web\n');
  const apk = readFileSync(join(top, 'apk/agent-company.apk'));
  const info = JSON.parse(readFileSync(join(top, 'apk/app-release.json'), 'utf8'));
  assert.ok(apk.subarray(-7).equals(Buffer.from('signed\n')));
  assert.deepEqual([info.bytes, info.sha256], [apk.length, createHash('sha256').update(apk).digest('hex')]);

  const other = sign('1.2.4');
  assert.notEqual(other.status, 0, 'an app of another version');
  assert.match(other.stderr, /1\.2\.3/);
});

test('release-build: the job with the key restores no cache, builds nothing and runs no unpinned action', () => {
  const dir = join(REPO, '.github/workflows');
  const workflows = Object.fromEntries(readdirSync(dir).map((f) => [f, parse(readFileSync(join(dir, f), 'utf8'))]));
  const { 'release-build.yml': release, ...others } = workflows;
  const { jobs } = release;
  assert.deepEqual(Object.keys(jobs).filter((j) => JSON.stringify(jobs[j]).includes('secrets.')), ['sign']);
  assert.equal(jobs.sign['cache-mode'], 'none');
  assert.doesNotMatch(JSON.stringify(jobs.sign), /actions\/cache|"cache"|flutter-action|npm |gradle/i);
  for (const { uses } of [...jobs.build.steps, ...jobs.sign.steps]) if (uses) assert.match(uses, /@[0-9a-f]{40}$/);

  // Any other workflow may run on main, and only release-build may write the caches it restores.
  for (const [f, w] of Object.entries(others)) {
    for (const [name, job] of Object.entries(w.jobs)) {
      assert.ok(['read', 'none'].includes(job['cache-mode'] ?? w['cache-mode']), `${f}: ${name} can write caches on main`);
    }
  }
  // What company-ci saved on main before that, under the default keys of flutter-action, is not restored.
  const flutter = (job) => job.steps.find((s) => s.uses?.startsWith('subosito/flutter-action@')).with;
  for (const key of ['cache-key', 'pub-cache-key']) {
    assert.match(flutter(jobs.build)[key], /^release-build-/);
    assert.equal(flutter(others['company-ci.yml'].jobs.app)[key], flutter(jobs.build)[key], 'company-ci restores what release-build saves');
  }
});
