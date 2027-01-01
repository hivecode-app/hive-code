// test:deploy as deploy-checks.sh runs it inside a real deploy (task 2717): with the environment of a detached run
// (scripts/lib/deploy-detach.sh) and of deploy.sh around it. The deploy of f03291a failed here and rolled back, while
// the same tests passed in CI: 5 fixtures inherited DEPLOY_DETACHED and the rest. Every other file of test:deploy
// runs here once more, in that environment, so a new fixture that inherits it fails in CI and not in the next deploy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, mkdtempSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const REPO = join(import.meta.dirname, '..');

test('test:deploy passes in the environment of a detached deploy', () => {
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  const glob = /'([^']+\.test\.mjs)'$/.exec(pkg.scripts['test:deploy'])?.[1];
  const files = globSync(glob ?? '', { cwd: REPO }).filter((f) => basename(f) !== basename(import.meta.filename));
  assert.ok(files.length > 10, `test:deploy finds its files: ${glob}`);
  const t = mkdtempSync(join(tmpdir(), 'deploy-env-'));
  const env = {
    ...process.env,
    DEPLOY_DETACHED: '1', DEPLOY_RC_FILE: join(t, 'rc'), DEPLOY_PID_FILE: join(t, 'pid'), DEPLOY_LEASE: 'lease-0 test-full',
    DSTATE: t, NPM_CI: '1', FLUTTER: '/bin/false', DEPLOY_CHECKS_FAILED: join(t, 'failed'),
  };
  // Under node --test this file runs as a child, with NODE_TEST_CONTEXT set: a nested node --test that inherits it
  // reports to a parent that is not there, and exits 0 whatever failed.
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', ...files], { cwd: REPO, env, encoding: 'utf8', maxBuffer: 64 << 20 });
  const failing = r.stdout.split('\n').filter((l) => /^not ok|✖/.test(l.trim())).slice(0, 20).join('\n');
  assert.equal(r.status, 0, `test:deploy fails in a deploy's environment:\n${failing || r.stdout.slice(-4000)}${r.stderr.slice(-2000)}`);
});
