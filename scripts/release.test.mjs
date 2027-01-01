// scripts/release.sh end to end, with fake Flutter and Android tools, in a checkout where no packages were installed: that is
// how release-build.yml runs it, in the job that holds the signing key.
import './lib/deploy-test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const REPO = join(import.meta.dirname, '..');
const KEY = 'ab'.repeat(32);

function sh(cwd, cmd, ...args) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function release(env = {}) {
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
  tool('apksigner', `echo "Signer #1 certificate SHA-256 digest: ${KEY}"`);
  tool('aapt2', `echo "package: name='app.hivecode' versionCode='7' versionName='1.2.3'"`);
  tool('company-run', `echo "company-run $1 $2 $3" >>'${calls}'; shift 3; exec "$@"`);

  const r = spawnSync('bash', ['scripts/release.sh', '1.2.3', '--no-publish', '--out', out], {
    cwd: repo, encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: tmpdir(), FLUTTER: join(bin, 'flutter'), APKSIGNER: join(bin, 'apksigner'), AAPT2: join(bin, 'aapt2'), ...env },
  });
  return { ...r, dir, repo, out, calls: readFileSync(calls, 'utf8').trim().split('\n').map((l) => l.split(' ').slice(0, 3).join(' ')) };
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
