import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeEnv, parseRunArgs, systemdRunArgs, unitOf } from '../src/run-args.ts';

const RUN = new URL('../src/run.ts', import.meta.url).pathname;
const ENGINE = new URL('../../../', import.meta.url).pathname;

test('company-run args: --lease and the command after --', () => {
  assert.deepEqual(parseRunArgs(['--lease', 'lease-7', '--', './gradlew', 'assembleDebug', '--lease', 'x']), { lease: 'lease-7', cmd: ['./gradlew', 'assembleDebug', '--lease', 'x'] });
  assert.deepEqual(parseRunArgs(['--lease=lease-7', '--', 'ls']), { lease: 'lease-7', cmd: ['ls'] });
  assert.deepEqual(parseRunArgs(['--', 'ls']), { cmd: ['ls'] });
  assert.deepEqual(parseRunArgs(['--status-fd', '9', '--class', 'build', '--machine=h2', '--', 'ls', '--class']), { cmd: ['ls', '--class'], class: 'build', machine: 'h2', statusFd: 9 });
  assert.deepEqual(parseRunArgs(['--until', '1798783635', '--', 'ls']), { until: 1798783635, cmd: ['ls'] });
  assert.match(String(parseRunArgs(['--until', 'soon', '--', 'ls'])), /--until/);
  assert.match(String(parseRunArgs(['--class', 'Bad Name', '--', 'ls'])), /--class/);
  assert.match(String(parseRunArgs(['--lease', '7', '--', 'ls'])), /--lease/);
  assert.match(String(parseRunArgs(['--lease', 'lease-7'])), /הפקודה/);
  assert.match(String(parseRunArgs(['--lease', 'lease-7', 'ls'])), /דגל לא מוכר/);
});

test('company-run: the scope carries the ceiling of the class and a unit of its own', () => {
  const a = systemdRunArgs('lease-7', { memoryMax: '8192M', cpuWeight: 100 }, ['./gradlew', 'build']);
  assert.deepEqual(a.slice(0, 3), ['--user', '--scope', '--quiet']);
  assert.ok(a.includes('MemoryMax=8192M') && a.includes('MemorySwapMax=0') && a.includes('CPUWeight=100'));
  assert.ok(a.includes(`--unit=${unitOf('lease-7')}`));
  assert.deepEqual(a.slice(a.indexOf('--') + 1), ['./gradlew', 'build']);
});

test('company-run: a CPUQuota from hq goes on the scope; an older hq without one gives a weight only', () => {
  const a = systemdRunArgs('lease-7', { memoryMax: '8192M', cpuWeight: 100, cpuQuota: '400%' }, ['npm', 'test']);
  assert.deepEqual(a.slice(a.indexOf('CPUQuota=400%') - 1, a.indexOf('CPUQuota=400%') + 1), ['-p', 'CPUQuota=400%']);
  assert.ok(!systemdRunArgs('lease-7', { memoryMax: '1M', cpuWeight: 10 }, ['x']).some((x) => x.startsWith('CPUQuota')));
});

test('company-run: the command runs at a lower priority than the shifts and hq, also when it came over ssh at 0; never asked to go up', () => {
  const nice = (n?: number) => systemdRunArgs('lease-7', { memoryMax: '1M', cpuWeight: 10 }, ['x'], n).find((x) => x.startsWith('--nice='));
  assert.equal(nice(0), '--nice=10');
  assert.equal(nice(5), '--nice=10');
  assert.equal(nice(15), '--nice=15', 'a user cannot lower it: systemd-run would refuse to start');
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

test('company-run: with no scope to give it to, the command still runs at the lower priority', async () => {
  const r = await run({ COMPANY_HQ_URL: 'http://127.0.0.1:1', COMPANY_STATE_DIR: mkdtempSync(join(tmpdir(), 'run-')) }, ['--lease', 'lease-3', '--', 'nice']);
  assert.ok(Number(r.stdout.trim()) >= 10, r.stdout);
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

const SHIFT = { COMPANY_IDENTITY: 'dana', COMPANY_SHIFT: 'dana-1', COMPANY_RUN_POLL_MS: '20' };
const stateDir = () => mkdtempSync(join(tmpdir(), 'run-'));
const PLAN = (lease: string) => ({ status: 200, body: { lease, class: 'build', memoryMax: '2048M', cpuWeight: 5, env: {}, remainingMs: 60_000 } });
const ops = (hq: { seen: any[] }) => hq.seen.map((s) => s.body.op);

test('company-run without a lease waits for its turn, says for what, runs and gives the place back', async () => {
  let asked = 0;
  const hq = await fakeHq((b) => b.op === 'attach' ? PLAN(b.lease)
    : b.op !== 'reserve' ? { status: 200, body: { ok: true } }
      : ++asked < 4 ? { status: 200, body: { status: 'queued', lease: 'lease-5', position: 2, why: 'מחזיק: משימה 9', when: 'הערכה: כ-4 דקות' } }
        : { status: 200, body: { status: 'granted', lease: 'lease-5' } });
  try {
    const r = await run({ COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT }, ['--class', 'test-full', '--', 'sh', '-c', 'echo ran; exit 3']);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /ran/);
    assert.equal(r.stderr.match(/מחכה לתור · test-full · מקום 2 · מחזיק: משימה 9 · הערכה: כ-4 דקות/g)?.length, 1, 'said once while nothing changed');
    assert.match(r.stderr, /התור הגיע/);
    assert.deepEqual(ops(hq), ['reserve', 'reserve', 'reserve', 'reserve', 'attach', 'finish']);
    const [first, second] = hq.seen.map((s) => s.body);
    assert.equal(first.class, 'test-full');
    assert.equal(first.shift, 'dana-1');
    assert.equal(first.wait, 0);
    assert.ok(first.run && first.run === second.run);
    assert.equal(second.lease, 'lease-5');
  } finally { hq.close(); }
});

test('company-run: the waiting lines go to --status-fd, also when the command is redirected', async () => {
  let asked = 0;
  const hq = await fakeHq((b) => b.op === 'attach' ? PLAN(b.lease) : b.op !== 'reserve' ? { status: 200, body: {} }
    : { status: 200, body: ++asked < 2 ? { status: 'queued', lease: 'lease-5', position: 1 } : { status: 'granted', lease: 'lease-5' } });
  try {
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((res) => execFile('bash', ['-c', `9>&2 "$0" "$1" --status-fd 9 -- sh -c 'echo in; ls -l /proc/self/fd/9 2>/dev/null' 2>&1 | cat`, process.execPath, RUN],
      { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT }, timeout: HANG_MS }, (_e, stdout, stderr) => res({ stdout, stderr })));
    assert.match(stdout, /(^|\n)in\n$/, 'and the command does not get the fd');
    assert.doesNotMatch(stdout, /מחכה/);
    assert.match(stderr, /מחכה לתור · build · מקום 1/, 'with no class it waits as the heaviest');
  } finally { hq.close(); }
});

test('company-run goes straight through inside another one and outside a shift', async () => {
  const hq = await fakeHq(() => ({ status: 500, body: {} }));
  try {
    for (const e of [{ ...SHIFT, COMPANY_RUN_LEASE: 'lease-1' }, { ...SHIFT, COMPANY_RUN_QUEUED: '1' }, {}]) {
      const r = await run({ COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...e } as Record<string, string>, ['--', 'sh', '-c', 'echo "ran $COMPANY_RUN_QUEUED"; exit 4']);
      assert.equal(r.code, 4);
      assert.equal(r.stdout, 'ran 1\n');
    }
    assert.equal(hq.seen.length, 0);
  } finally { hq.close(); }
});

test('company-run with no end to its terminal keeps waiting; before the end of one it hands the run over, by the command', async () => {
  const hq = await fakeHq((b) => ({ status: 200, body: b.op === 'reserve' && b.run && !b.lease ? { status: 'queued', lease: 'lease-5', position: 1 } : b.op === 'detach' ? { status: 'queued', lease: 'lease-5' } : { status: 'released' } }));
  const go = (until: string[], cmd: string) => run({ COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT, COMPANY_RUN_LEAVE_MS: '1' }, [...until, '--', 'echo', cmd]);
  const soon = () => ['--until', String(Math.floor(Date.now() / 1000))];
  try {
    const r = await go(soon(), 'ran');
    assert.deepEqual([r.code, r.stdout], [75, '']);
    assert.match(r.stderr, /עוד לא רצה.*תרוץ לבד.*לא להריץ אותה שוב/);
    assert.ok(!ops(hq).includes('release'));
    const left = () => hq.seen.filter((s) => s.body.op === 'detach').at(-1)!.body;
    const { lease, again, command } = left();
    assert.deepEqual([lease, command], ['lease-5', 'echo ran']);
    assert.ok(again && again === hq.seen[0].body.again, 'by the command, so the same one finds it');
    await go(soon(), 'other');
    assert.notEqual(left().again, again);
  } finally { hq.close(); }
  let asked = 0;
  const slow = await fakeHq((b) => b.op === 'attach' ? PLAN(b.lease) : { status: 200, body: b.op !== 'reserve' ? {} : { status: ++asked < 40 ? 'queued' : 'granted', lease: 'lease-5', position: 1 } });
  try {
    const r = await run({ COMPANY_HQ_URL: slow.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT, COMPANY_RUN_LEAVE_MS: '1' }, ['--', 'echo', 'ran']);
    assert.deepEqual([r.code, r.stdout], [0, 'ran\n']);
    assert.ok(!ops(slow).includes('detach'));
  } finally { slow.close(); }
});

test('company-run in a project script: the weight is by the command it got, not by the class the script says', async () => {
  const hq = await fakeHq((b) => (b.op === 'attach' ? PLAN(b.lease) : { status: 200, body: b.op === 'reserve' ? { status: 'granted', lease: 'lease-5' } : {} }));
  const bin = mkdtempSync(join(tmpdir(), 'bin-'));
  writeFileSync(join(bin, 'jest'), '#!/bin/sh\necho "jest $* ${COMPANY_RUN_QUEUED:-none}"\n', { mode: 0o755 });
  const go = async (...args: string[]) => {
    hq.seen.length = 0;
    const r = await run({ COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT, PATH: `${bin}:${process.env.PATH}` }, args);
    return { out: r.stdout, cls: hq.seen[0]?.body.class ?? null, machine: hq.seen[0]?.body.machine ?? null };
  };
  try {
    assert.deepEqual(await go('--class', 'test-full', '--', 'jest', 'a.test.ts'), { out: 'jest a.test.ts none\n', cls: null, machine: null }, 'one file does not wait, and holds no place for what is inside it');
    assert.equal((await go('--class', 'test-full', '--', 'jest', 'a.test.ts', 'b.test.ts', 'c.test.ts')).cls, 'test-files');
    assert.equal((await go('--class', 'test-files', '--', 'jest')).cls, 'test-full');
    assert.equal((await go('--class=mine', '--', 'jest', 'a.test.ts')).cls, 'mine', 'a project\'s own class stays');
    assert.equal((await go('--class', 'smoke', '--', 'echo', 'x')).cls, 'smoke', 'not known: as the script says');
  } finally { hq.close(); }
});

test('company-run with no hq: a stop reaches the command itself, not only the lock', { skip: spawnSync('flock', ['--version']).status !== 0 }, async () => {
  const child = spawn(process.execPath, [RUN, '--', 'sh', '-c', 'echo $$; exec sleep 3600'],
    { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), COMPANY_HQ_URL: 'http://127.0.0.1:9', COMPANY_RUN_HQ_DOWN_MS: '1', COMPANY_STATE_DIR: stateDir(), ...SHIFT }, stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = Number(await new Promise((res) => child.stdout!.once('data', (d) => res(String(d)))));
  try {
    child.kill('SIGTERM');
    await new Promise((res) => child.on('exit', res));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally { try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ } }
});

test('company-run with no hq: one at a time, and what a command leaves behind does not hold the lock', { skip: spawnSync('flock', ['--version']).status !== 0 }, async () => {
  const env = { COMPANY_HQ_URL: 'http://127.0.0.1:9', COMPANY_RUN_HQ_DOWN_MS: '1', COMPANY_STATE_DIR: stateDir(), ...SHIFT };
  const one = await run(env, ['--', 'sh', '-c', 'sleep 300 >/dev/null 2>&1 & echo $!']);
  const holder = spawn(process.execPath, [RUN, '--', 'sh', '-c', 'echo in; exec sleep 300'], { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((res) => holder.stdout!.once('data', res)); // it got the lock at once
    const busy = await run({ ...env, COMPANY_RUN_LEAVE_MS: '1' }, ['--until', String(Math.floor(Date.now() / 1000) + 2), '--', 'echo', 'ran']);
    assert.deepEqual([busy.code, busy.stdout], [75, '']);
  } finally { holder.kill('SIGTERM'); process.kill(Number(one.stdout), 'SIGKILL'); }
});

test('company-run stopped while it waits leaves the queue', async () => {
  const hq = await fakeHq((b) => ({ status: 200, body: b.op === 'reserve' ? { status: 'queued', lease: 'lease-5', position: 1 } : {} }));
  try {
    const child = spawn(process.execPath, [RUN, '--', 'echo', 'ran'], { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT }, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr!.once('data', () => child.kill('SIGTERM'));
    assert.equal(await new Promise((res) => child.on('exit', (code) => res(code))), 143);
    assert.equal(ops(hq).at(-1), 'release');
    assert.equal(hq.seen.at(-1).body.lease, 'lease-5');
  } finally { hq.close(); }
});

test('company-run: what hq refuses does not run; a machine that is not the company\'s has no queue', async () => {
  let answer: { status: number; body: unknown } = { status: 200, body: { status: 'unavailable', message: 'המכונה h2 לא עונה.' } };
  const hq = await fakeHq(() => answer);
  const go = () => run({ COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT }, ['--machine', 'h2', '--', 'echo', 'ran']);
  try {
    const no = await go();
    assert.deepEqual([no.code, no.stdout], [125, '']);
    assert.match(no.stderr, /h2 לא עונה/);
    answer = { status: 403, body: { error: 'reserve: no live shift' } };
    assert.equal((await go()).code, 125);
    answer = { status: 200, body: { status: 'unavailable', unknown_machine: true, message: 'x' } };
    assert.equal((await go()).stdout, 'ran\n');
  } finally { hq.close(); }
});

test('company-run: a place that went back before the command took it is asked for again', async () => {
  let attached = 0;
  const hq = await fakeHq((b) => b.op === 'attach' ? (++attached === 1 ? { status: 409, body: { error: 'ended' } } : PLAN(b.lease))
    : { status: 200, body: b.op === 'reserve' ? { status: 'granted', lease: `lease-${attached + 1}` } : {} });
  try {
    const r = await run({ COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT }, ['--', 'echo', 'ran']);
    assert.deepEqual([r.code, r.stdout], [0, 'ran\n']);
    assert.deepEqual(ops(hq), ['reserve', 'attach', 'reserve', 'attach', 'finish']);
  } finally { hq.close(); }
});

test('company-run: hq that stays down lets heavy runs go one at a time', async () => {
  const dir = stateDir();
  const log = join(dir, 'log');
  const e = { COMPANY_HQ_URL: 'http://127.0.0.1:9', COMPANY_STATE_DIR: dir, ...SHIFT, COMPANY_RUN_HQ_DOWN_MS: '50' };
  const one = () => run(e, ['--', 'sh', '-c', `echo in >> ${log}; sleep 0.3; echo out >> ${log}`]);
  const [a, b] = await Promise.all([one(), one()]);
  assert.deepEqual([a.code, b.code], [0, 0]);
  assert.match(a.stderr, /hq לא עונה/);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['in', 'out', 'in', 'out']);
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

const scopes = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true']).status === 0;

test('company-run: a command that met its memory ceiling ends with 137 and says what happened, where the worker reads it', { skip: !scopes && 'no systemd for the user here' }, async () => {
  const lease = `lease-${process.pid}${Date.now() % 100_000}`;
  let times = 1;
  const hq = await fakeHq((b) => b.op === 'attach' ? { status: 200, body: { lease: b.lease, class: 'test-full', memoryMax: '90M', cpuWeight: 5, env: {}, remainingMs: 60_000 } }
    : { status: 200, body: b.op === 'finish' ? { ok: true, times } : {} });
  const env = { PATH: process.env.PATH ?? '', HOME: tmpdir(), COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}) };
  // A test runner whose worker fills the memory and that itself would end with 1, as a failed test does.
  const fill = `const a = []; for (let i = 0; i < 300; i++) a.push(Buffer.alloc(1e6, 1))`;
  const cmd = `sh -c '"${process.execPath}" -e "${fill}"; echo FAILED; exit 1'`;
  // As Claude runs a command: a shell that leads a session of its own, with its output in a file.
  const go = (line: string) => new Promise<string>((res) => {
    const file = join(stateDir(), 'out'), fd = openSync(file, 'w');
    const c = spawn('bash', ['-c', line, process.execPath, RUN], { env, detached: true, stdio: ['ignore', fd, fd] });
    c.on('close', () => { closeSync(fd); res(readFileSync(file, 'utf8')); });
  });
  const TEXT = /השרת עצר את הריצה הזאת בגלל זיכרון\. זו לא בדיקה שנכשלה/g;
  try {
    const direct = await go(`"$0" "$1" --lease ${lease} -- ${cmd} 2>&1; echo "code $?"`);
    assert.match(direct, /code 137/);
    assert.equal(direct.match(TEXT)?.length, 1, 'once');
    assert.match(direct, /לתקרת הזיכרון שלה בתור, 0\.1GB/);
    const fin = hq.seen.find((s) => s.body.op === 'finish').body;
    assert.equal(fin.exit_code, 137);
    assert.deepEqual([fin.memory.cwd, fin.memory.cmd[0]], [process.cwd(), 'sh']);

    times = 2;
    const log = join(env.COMPANY_STATE_DIR, 'log');
    const hidden = await go(`"$0" "$1" --lease ${lease} -- ${cmd} > ${log} 2>&1; true`);
    assert.match(hidden, /זו הפעם ה-2 .*לא להריץ אותה שוב כמו שהיא/);
    assert.match(readFileSync(log, 'utf8'), TEXT, 'and the log, which is read later');
    const piped = await go(`"$0" "$1" --lease ${lease} -- ${cmd} 2>&1 | grep nothing; true`);
    assert.equal(piped.match(TEXT)?.length, 1);

    const calm = await go(`"$0" "$1" --lease ${lease} -- sh -c 'trap "exit 0" TERM; "${process.execPath}" -e "${fill}"; sleep 5; exit 0' 2>&1; echo "code $?"`);
    assert.match(calm, /code 137/, 'it ended with 0 on the stop, and did not pass');

    const fine = await go(`"$0" "$1" --lease ${lease} -- sh -c 'exit 1' 2>&1; echo "code $?"`);
    assert.equal(fine, 'code 1\n', 'a test that failed is a test that failed');
    const left = spawnSync('systemctl', ['--user', 'list-units', '--all', '--no-legend', '--plain', `${unitOf(lease)}.scope`]).stdout.toString();
    assert.equal(left.trim(), '', 'no failed unit stays');
  } finally { hq.close(); }
});

test('company-run in a process of its own, with its ceiling: a memory stop is told in the terminal that shows the run', { skip: !scopes && 'no systemd for the user here' }, async () => {
  const lease = `lease-${process.pid}${Date.now() % 100_000}`;
  const hq = await fakeHq((b) => b.op === 'attach' ? { status: 200, body: { lease, class: 'test-full', memoryMax: '90M', cpuWeight: 5, env: {}, remainingMs: 60_000 } }
    : { status: 200, body: b.op === 'reserve' ? { status: 'granted', lease, max_ms: 3600_000 } : b.op === 'finish' ? { ok: true, times: 2 } : {} });
  try {
    const env = { PATH: process.env.PATH ?? '', HOME: tmpdir(), COMPANY_HQ_URL: hq.url, COMPANY_STATE_DIR: stateDir(), ...SHIFT, ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}) };
    // A session of its own: else what it says goes to the shell that runs the tests.
    const c = spawn(process.execPath, [RUN, '--until', String(Math.floor(Date.now() / 1000) + 900), '--', 'sh', '-c', `cat /proc/self/cgroup; "${process.execPath}" -e "const a = []; for (let i = 0; i < 300; i++) a.push(Buffer.alloc(1e6, 1))"; exit 1`], { env, detached: true });
    const r = { code: 0, stdout: '', stderr: '' };
    c.stdout.on('data', (d) => { r.stdout += d; }); c.stderr.on('data', (d) => { r.stderr += d; });
    r.code = await new Promise((res) => c.on('close', res));
    assert.equal(r.code, 137);
    assert.match(r.stdout, new RegExp(`company-run-${lease}\\.scope`));
    assert.match(r.stderr, /בגלל זיכרון[\s\S]*הפעם ה-2/);
    assert.ok(hq.seen.find((s) => s.body.op === 'finish').body.memory);
  } finally { hq.close(); }
});
