import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeEnv, parseRunArgs, systemdRunArgs, unitOf } from '../src/run-args.ts';

const RUN = new URL('../src/run.ts', import.meta.url).pathname;
const ENGINE = new URL('../../../', import.meta.url).pathname;

test('company-run args: --lease and the command after --', () => {
  assert.deepEqual(parseRunArgs(['--lease', 'lease-7', '--', './gradlew', 'assembleDebug', '--lease', 'x']), { lease: 'lease-7', cmd: ['./gradlew', 'assembleDebug', '--lease', 'x'] });
  assert.deepEqual(parseRunArgs(['--lease=lease-7', '--', 'ls']), { lease: 'lease-7', cmd: ['ls'] });
  assert.match(String(parseRunArgs(['--', 'ls'])), /--lease/);
  assert.match(String(parseRunArgs(['--lease', '7', '--', 'ls'])), /--lease/);
  assert.match(String(parseRunArgs(['--lease', 'lease-7'])), /הפקודה/);
  assert.match(String(parseRunArgs(['--lease', 'lease-7', 'ls'])), /דגל לא מוכר/);
});

test('company-run: the scope carries the ceiling of the class and a unit of its own', () => {
  const a = systemdRunArgs('lease-7', { memoryMax: '8192M', cpuWeight: 100 }, ['./gradlew', 'build']);
  assert.deepEqual(a.slice(0, 3), ['--user', '--scope', '--quiet']);
  assert.ok(a.includes('MemoryMax=8192M') && a.includes('CPUWeight=100'));
  assert.ok(a.includes(`--unit=${unitOf('lease-7')}`));
  assert.deepEqual(a.slice(a.indexOf('--') + 1), ['./gradlew', 'build']);
});

test('company-run: a CPUQuota from hq goes on the scope; an older hq without one gives a weight only', () => {
  const a = systemdRunArgs('lease-7', { memoryMax: '8192M', cpuWeight: 100, cpuQuota: '400%' }, ['npm', 'test']);
  assert.deepEqual(a.slice(a.indexOf('CPUQuota=400%') - 1, a.indexOf('CPUQuota=400%') + 1), ['-p', 'CPUQuota=400%']);
  assert.ok(!systemdRunArgs('lease-7', { memoryMax: '1M', cpuWeight: 10 }, ['x']).some((x) => x.startsWith('CPUQuota')));
});

test('company-run: the scope ends by itself when the lease does, even if company-run is gone', () => {
  const a = systemdRunArgs('lease-7', { memoryMax: '1M', cpuWeight: 10, remainingMs: 600_000 }, ['x']);
  assert.ok(a.includes('RuntimeMaxSec=660'));
  assert.ok(!systemdRunArgs('lease-7', { memoryMax: '1M', cpuWeight: 10 }, ['x']).some((x) => x.startsWith('RuntimeMaxSec')));
});

test('company-run: GRADLE_OPTS the project set stay and the class adds to them', () => {
  assert.equal(mergeEnv({ GRADLE_OPTS: '-Xmx2g' }, { GRADLE_OPTS: '-Dorg.gradle.daemon=false' }).GRADLE_OPTS, '-Xmx2g -Dorg.gradle.daemon=false');
  assert.equal(mergeEnv({ GRADLE_OPTS: '-Dorg.gradle.daemon=false' }, { GRADLE_OPTS: '-Dorg.gradle.daemon=false' }).GRADLE_OPTS, '-Dorg.gradle.daemon=false');
  assert.equal(mergeEnv({}, { GRADLE_OPTS: '-x' }).GRADLE_OPTS, '-x');
  assert.equal(mergeEnv({ MODE: 'a' }, { MODE: 'b' }).MODE, 'b');
});

/** The hang guard of a run here: not a timing the test relies on (task 2292). A run it ends says so (`hung`). */
const HANG_MS = 60_000;

function run(env: Record<string, string>, args: string[]): Promise<{ code: number; stderr: string; stdout: string; hung: boolean }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [RUN, ...args], { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...env }, timeout: HANG_MS }, (err, stdout, stderr) => {
      resolve({ code: err ? (err as { code?: number }).code ?? 1 : 0, stderr, stdout, hung: !!(err as { killed?: boolean } | null)?.killed });
    });
  });
}

async function fakeHq(answer: (body: any) => { status: number; body: unknown }) {
  const seen: any[] = [];
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ path: req.url, body });
      const a = answer(body);
      res.writeHead(a.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, close: () => srv.close() };
}

test('company-run: attach, the command with the class environment, finish with its exit code', async () => {
  const hq = await fakeHq((b) => b.op === 'attach'
    ? { status: 200, body: { lease: b.lease, class: 'build', memoryMax: '2048M', cpuWeight: 50, env: { GRADLE_OPTS: '-Dorg.gradle.daemon=false' }, remainingMs: 60_000 } }
    : { status: 200, body: { ok: true } });
  try {
    const r = await run({ COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: mkdtempSync(join(tmpdir(), 'run-')) },
      ['--lease', 'lease-3', '--', 'sh', '-c', 'echo "$GRADLE_OPTS"; exit 3']);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /-Dorg.gradle.daemon=false/);
    assert.deepEqual(hq.seen.map((s) => s.body.op), ['attach', 'finish']);
    assert.equal(hq.seen[0].path, '/v1/lease');
    assert.equal(hq.seen[1].body.exit_code, 3);
    assert.equal(hq.seen[1].body.lease, 'lease-3');
  } finally { hq.close(); }
});

test('company-run: a lease hq does not grant is refused, and the command does not run', async () => {
  const hq = await fakeHq(() => ({ status: 409, body: { ok: false, error: 'lease-3 עדיין בתור' } }));
  try {
    const r = await run({ COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: mkdtempSync(join(tmpdir(), 'run-')) }, ['--lease', 'lease-3', '--', 'sh', '-c', 'echo ran']);
    assert.equal(r.code, 125);
    assert.match(r.stderr, /בתור/);
    assert.doesNotMatch(r.stdout, /ran/);
  } finally { hq.close(); }
});

test('company-run: hq that does not answer is no reason to stop the work', async () => {
  const r = await run({ COMPANY_HQ_URL: 'http://127.0.0.1:9', COMPANY_STATE_DIR: mkdtempSync(join(tmpdir(), 'run-')) }, ['--lease', 'lease-3', '--', 'sh', '-c', 'echo ran; exit 4']);
  assert.equal(r.code, 4);
  assert.match(r.stdout, /ran/);
  assert.match(r.stderr, /hq לא עונה/);
});

test('company-run: when hq says the lease ended, the command is stopped and hq is told', async () => {
  let beats = 0;
  const hq = await fakeHq((b) => b.op === 'attach' ? { status: 200, body: { lease: b.lease, class: 'build', memoryMax: '2048M', cpuWeight: 50, env: {}, remainingMs: 60_000 } }
    : b.op === 'beat' ? { status: 200, body: ++beats > 1 ? { state: 'released', reason: 'timeout' } : { state: 'granted' } } : { status: 200, body: { ok: true } });
  try {
    // A command that never ends on its own: it ends only because hq said the lease ended, however long that takes.
    const r = await run({ COMPANY_HQ_URL: hq.url, COMPANY_RUN_BEAT_MS: '100', COMPANY_IDENTITY: 'lumo-t9', COMPANY_STATE_DIR: mkdtempSync(join(tmpdir(), 'run-')) },
      ['--lease', 'lease-3', '--', 'sleep', '3600']);
    assert.equal(r.hung, false, 'the sleep was stopped, not left running');
    assert.equal(r.code, 143, 'stopped by SIGTERM');
    assert.match(r.stderr, /timeout/);
    const fin = hq.seen.find((s) => s.body.op === 'finish');
    assert.ok(fin, 'hq was told it ended');
    assert.equal(fin.body.identity, 'lumo-t9');
  } finally { hq.close(); }
});

/** A node as on the laptop (agent-company#650): a .ts file is ERR_UNKNOWN_FILE_EXTENSION, and it cannot be told to strip types. */
function oldNode(): string {
  const home = mkdtempSync(join(tmpdir(), 'run-home-'));
  const bin = join(home, '.local/share/agent-company/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'node'), `#!/bin/sh
for a in "$@"; do case "$a" in --experimental-strip-types) echo "bad option: $a" >&2; exit 9;; *.ts) echo 'TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts"' >&2; exit 1;; esac; done
exec ${JSON.stringify(process.execPath)} --no-experimental-strip-types "$@"
`);
  chmodSync(join(bin, 'node'), 0o755);
  return home;
}

test('company-run runs from the build on a node that does not run TypeScript, and says what to do when there is none', async () => {
  await new Promise<void>((res, rej) => execFile(process.execPath, [join(ENGINE, 'node_modules/typescript/bin/tsc'), '-b', 'packages/shared/tsconfig.json', 'packages/mcp-company/tsconfig.json'],
    { cwd: ENGINE }, (e, out) => (e ? rej(new Error(`${e.message}\n${out}`)) : res())));
  const home = oldNode();
  const hq = await fakeHq((b) => b.op === 'attach'
    ? { status: 200, body: { lease: b.lease, class: 'build', memoryMax: '2048M', cpuWeight: 50, env: {}, remainingMs: 60_000 } }
    : { status: 200, body: { ok: true } });
  const dist = join(ENGINE, 'packages/mcp-company/dist/run.js');
  const aside = `${dist}.aside`;
  const bin = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(join(ENGINE, 'scripts/company-run'), args, { env: { PATH: process.env.PATH ?? '', HOME: home, COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: mkdtempSync(join(tmpdir(), 'run-')) }, timeout: HANG_MS },
      (err, stdout, stderr) => resolve({ code: err ? (err as { code?: number }).code ?? 1 : 0, stdout, stderr }));
  });
  try {
    const r = await bin(['--lease', 'lease-3', '--', 'sh', '-c', 'echo ran; exit 4']);
    assert.equal(r.code, 4, r.stderr);
    assert.match(r.stdout, /ran/);
    assert.deepEqual(hq.seen.map((s) => s.body.op), ['attach', 'finish']);
    // no build, and this node cannot run the source: it says so, and what to run
    renameSync(dist, aside);
    const none = await bin(['--lease', 'lease-3', '--', 'true']);
    assert.equal(none.code, 127);
    assert.match(none.stderr, /לא מריץ TypeScript.*tsc -b packages\/shared/);
  } finally { if (existsSync(aside)) renameSync(aside, dist); hq.close(); }
});

test('what company-run loads from the build uses nothing node 18 lacks (import.meta.dirname / filename)', () => {
  // agent-company#650: the laptop's node is 18, and runs company-run from the build. `import.meta.dirname` in company-home.ts
  // was undefined there, and the build died on load. The fake old node above is node 24, so this reads the source instead.
  const bad: string[] = [];
  for (const pkg of ['shared', 'mcp-company']) {
    const dir = join(ENGINE, 'packages', pkg, 'src');
    for (const f of readdirSync(dir, { recursive: true }) as string[]) {
      const code = f.endsWith('.ts') ? readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n') : '';
      if (/import\.meta\.(dirname|filename)/.test(code)) bad.push(`${pkg}/src/${f}`);
    }
  }
  assert.deepEqual(bad, []);
});
