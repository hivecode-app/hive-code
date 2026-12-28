// Task 2588: what company-run's `docker` adds (docker-labels.ts), and the shim itself over a fake docker that records its argv.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeDefaults, composeLabels, labelsOf, plan, withOverride } from '../src/docker-labels.ts';
import { runEnv } from '../src/run-args.ts';

const SHIM = new URL('../shim', import.meta.url).pathname;
const L = { 'company.lease': 'lease-7', 'company.task': '2587', 'company.identity': 'lumo-t2587' };
const FLAGS = ['--label', 'company.lease=lease-7', '--label', 'company.task=2587', '--label', 'company.identity=lumo-t2587'];

test('labels come from company-run\'s environment; outside company-run, none', () => {
  assert.deepEqual(labelsOf({ COMPANY_RUN_LEASE: 'lease-7', COMPANY_RUN_TASK: '2587', COMPANY_IDENTITY: 'lumo-t2587', COMPANY_SHIFT: 'lumo-t2587-1' }),
    { ...L, 'company.shift': 'lumo-t2587-1' });
  assert.equal(labelsOf({ COMPANY_IDENTITY: 'x' }), null);
  assert.deepEqual(plan('docker', ['run', '-d', 'alpine'], null), { kind: 'pass' });
});

test('docker run / create / container run get the labels after the subcommand, docker\'s own flags kept before it', () => {
  assert.deepEqual(plan('docker', ['run', '-d', '--name', 'k3s', 'rancher/k3s'], L), { kind: 'run', argv: ['run', ...FLAGS, '-d', '--name', 'k3s', 'rancher/k3s'] });
  assert.deepEqual(plan('docker', ['--context', 'x', '-D', 'create', 'alpine'], L), { kind: 'run', argv: ['--context', 'x', '-D', 'create', ...FLAGS, 'alpine'] });
  assert.deepEqual(plan('docker', ['container', 'run', 'alpine'], L), { kind: 'run', argv: ['container', 'run', ...FLAGS, 'alpine'] });
  for (const a of [['ps'], ['build', '.'], ['exec', 'k3s', 'run'], ['compose', 'down'], ['compose', '-f', 'x.yml', 'logs']]) assert.deepEqual(plan('docker', a, L), { kind: 'pass' }, a.join(' '));
});

test('compose up / create / run: the override goes after the project\'s own files, wherever they come from', () => {
  const p = plan('docker', ['compose', '-p', 'chaos', '-f', 'a.yml', 'up', '-d'], L);
  assert.deepEqual(p, { kind: 'compose', head: ['compose'], globals: ['-p', 'chaos', '-f', 'a.yml'], rest: ['up', '-d'] });
  assert.ok(p.kind === 'compose');
  assert.deepEqual(withOverride(p, '/t/o.json', {}, '/w'), { argv: ['compose', '-p', 'chaos', '-f', 'a.yml', '-f', '/t/o.json', 'up', '-d'], env: {} });
  const q = plan('docker-compose', ['up', '-d'], L);
  assert.ok(q.kind === 'compose');
  assert.deepEqual(withOverride(q, '/t/o.json', { COMPOSE_FILE: 'a.yml;b.yml', COMPOSE_PATH_SEPARATOR: ';' }, '/w'), { argv: ['up', '-d'], env: { COMPOSE_FILE: 'a.yml;b.yml;/t/o.json' } });
  // none named: the files compose finds itself, from the dir up, with its override
  const files = new Set(['/p/compose.yaml', '/p/compose.override.yml']);
  assert.deepEqual(composeDefaults('/p/sub/deeper', (f) => files.has(f)), ['/p/compose.yaml', '/p/compose.override.yml']);
  assert.deepEqual(withOverride(q, '/t/o.json', {}, '/p/sub', (f) => files.has(f))?.argv, ['-f', '/p/compose.yaml', '-f', '/p/compose.override.yml', '-f', '/t/o.json', 'up', '-d']);
  assert.equal(withOverride(q, '/t/o.json', {}, '/nowhere', () => false), null, 'compose would find nothing: it runs as it was, and says so itself');
});

test('company-run puts its docker first on the PATH, with the lease and the task', () => {
  const e = runEnv({ PATH: '/usr/bin:/bin', HOME: '/h' }, 'lease-7', 2587, '/eng/shim');
  assert.equal(e.PATH, '/eng/shim:/usr/bin:/bin');
  assert.equal(e.COMPANY_RUN_LEASE, 'lease-7');
  assert.equal(e.COMPANY_RUN_TASK, '2587');
  assert.equal(runEnv(e, 'lease-8', null, '/eng/shim').PATH, '/eng/shim:/usr/bin:/bin', 'nested: once');
});

/** A fake docker that writes its argv to a log, lists two services for `config --services`, the project's containers for
 *  `ps -a -q` ($FAKE_PS) and their labels for `inspect` ($FAKE_LABELS), and fails with 3 on anything else. */
function fakeDocker(): { dir: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 't2588-docker-'));
  const log = join(dir, 'log');
  mkdirSync(join(dir, 'bin'));
  for (const b of ['docker', 'docker-compose']) {
    writeFileSync(join(dir, 'bin', b), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${log}
case "$*" in *"config --services"*) printf 'web\\ndb\\n'; exit 0;;
  *"ps -a -q") [ -n "$FAKE_PS" ] && printf '%s\\n' "$FAKE_PS"; exit 0;;
  inspect*) printf '%s\\n' "$FAKE_LABELS"; exit 0;; esac
for a in "$@"; do case "$a" in *.compose.json) cat "$a" >> ${log}; echo >> ${log};; esac; done
exit 3
`);
    chmodSync(join(dir, 'bin', b), 0o755);
  }
  return { dir, log };
}

const shim = (bin: string, args: string[], env: Record<string, string>, cwd: string) => new Promise<number>((res) => {
  execFile(join(SHIM, bin), args, { env, cwd, timeout: 30_000 }, (e) => res(e ? (e as { code?: number }).code ?? 1 : 0));
});

test('the shim runs the real docker after it on the PATH, with the labels, and keeps its exit code', async () => {
  const { dir, log } = fakeDocker();
  const env = { ...runEnv({ PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, COMPANY_IDENTITY: 'lumo-t2587' }, 'lease-7', 2587, SHIM) };
  assert.equal(await shim('docker', ['run', '-d', 'alpine'], env, dir), 3);
  assert.equal(readFileSync(log, 'utf8').trim(), 'run --label company.lease=lease-7 --label company.task=2587 --label company.identity=lumo-t2587 -d alpine');
  writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
  writeFileSync(log, '');
  assert.equal(await shim('docker', ['compose', 'up', '-d'], env, dir), 3);
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines[0], 'compose ps -a -q');
  assert.equal(lines[1], 'compose --profile * config --services');
  assert.match(lines[2]!, new RegExp(`^compose -f ${join(dir, 'compose.yaml')} -f \\S+company-run-lease-7-\\d+\\.compose\\.json up -d$`));
  const over = JSON.parse(lines[3]!) as { services: Record<string, { labels: Record<string, string> }> };
  assert.deepEqual(Object.keys(over.services), ['web', 'db']);
  assert.equal(over.services.db!.labels['company.lease'], 'lease-7');
  writeFileSync(log, '');
  assert.equal(await shim('docker', ['ps'], env, dir), 3);
  assert.equal(readFileSync(log, 'utf8').trim(), 'ps', 'anything else runs as it was');
});

test('compose: a project that already runs keeps the labels it has, so compose recreates nothing; one started without, none', async () => {
  const { dir, log } = fakeDocker();
  writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
  const base = runEnv({ PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir }, 'lease-9', 2587, SHIM);
  await shim('docker', ['compose', 'up', '-d'], { ...base, FAKE_PS: 'abc', FAKE_LABELS: '{"company.lease":"lease-7","company.task":"2587","x":"y"}' } as Record<string, string>, dir);
  const over = readFileSync(log, 'utf8').trim().split('\n').find((l) => l.startsWith('{'))!;
  assert.deepEqual(JSON.parse(over).services.web.labels, { 'company.lease': 'lease-7', 'company.task': '2587' }, 'the labels it was started with, not lease-9');
  writeFileSync(log, '');
  await shim('docker', ['compose', 'up', '-d'], { ...base, FAKE_PS: 'abc', FAKE_LABELS: '{"com.docker.compose.project":"p"}' } as Record<string, string>, dir);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').pop(), 'compose up -d', 'started outside company-run: as it was');
  assert.deepEqual(composeLabels([], { 'company.lease': 'lease-9' }), { 'company.lease': 'lease-9' });
});

test('compose: a COMPOSE_FILE in the project\'s .env is not replaced by an explicit -f', () => {
  const q = plan('docker', ['compose', 'up'], L);
  assert.ok(q.kind === 'compose');
  const files = new Set(['/p/compose.yaml']);
  assert.equal(withOverride(q, '/t/o.json', {}, '/p', (f) => files.has(f), (f) => (f === '/p/.env' ? 'A=1\nCOMPOSE_FILE=a.yml:b.yml\n' : null)), null);
  assert.ok(withOverride(q, '/t/o.json', {}, '/p', (f) => files.has(f), () => 'A=1\n'));
});

test('the shim finds the real docker even when its dir is on the PATH without company-run\'s variable', async () => {
  const { dir, log } = fakeDocker();
  const env = { PATH: `${SHIM}:${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, COMPANY_RUN_LEASE: 'lease-7' };
  assert.equal(await shim('docker', ['version'], env, dir), 3);
  assert.equal(readFileSync(log, 'utf8').trim(), 'version');
});
