// A worker that does not answer: frozen, or only slow. 25-31/12: seven of nine restarts hit workers whose own memory was throttled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { loadConfig } from '../src/config.ts';
import type { WorkerLoad } from '../src/worker-load.ts';

const MIN = 60_000;

/** eli up, its agent deaf from now on, and hq asked once. */
async function deaf(env: TestEnv, what: 'context' | 'ping' = 'context') {
  const { hq, launcher, clock } = env;
  hq.mailbox.tell({ msg_id: 'm1', to: 'eli', body: 'שלום' });
  await until(() => hq.mailbox.get('m1')!.state === 'delivered' && hq.shifts.get('eli-1')?.state === 'live', 'eli up');
  hq.watchdog.procCheck = () => hq.shifts.get('eli-1')!.proc_start ?? '1';
  const host = launcher.hosts.get('eli-1')!;
  clock.advance(1000);
  const asks = () => host.received.filter((f) => f.t === 'context').length;
  const before = asks();
  host.deaf.add(what);
  void hq.shifts.pingAll().catch(() => {});
  await until(() => asks() > before, 'asked');
  return { host, interrupts: () => host.received.filter((f) => f.t === 'interrupt').length };
}
const sweep = async (env: TestEnv) => (await env.hq.watchdog.sweep())['eli-1'];
const events = (env: TestEnv, type: string) => (env.hq.store.db.prepare('SELECT data FROM events WHERE type = ? ORDER BY seq').pluck().all(type) as string[]).map((d) => JSON.parse(d));
const calm = (env: TestEnv) => { env.hq.scheduler.loadInfo = () => ({ load1: 1, cpus: 8 }); };

test('an agent that is silent for no reason is interrupted after 2 minutes and restarted a minute later, with what there was', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    calm(env);
    const { interrupts } = await deaf(env);
    clock.advance(2 * MIN - 1000);
    assert.notEqual(await sweep(env), 'stuck');
    clock.advance(1000);
    assert.equal(await sweep(env), 'stuck');
    assert.equal(interrupts(), 1);
    clock.advance(MIN);
    await sweep(env);
    const [r] = events(env, 'watchdog.restart');
    assert.equal(r.silent_s, 180);
    assert.deepEqual([r.slow, r.load1, r.cpus, r.command, r.commands], [null, 1, 8, false, []]);
    assert.ok(r.free_mb > 0);
    await until(() => hq.shifts.get('eli-1')!.state === 'live', 'back');
  } finally { await env.cleanup(); }
});

for (const [name, set, why] of [
  ['a command of its runs', (env: TestEnv, h: { event(e: never): unknown }) => { h.event({ kind: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'npm run build' } } as never); calm(env); }, 'command'],
  ['the server is loaded', (env: TestEnv) => { env.hq.scheduler.loadInfo = () => ({ load1: 20, cpus: 8 }); }, 'server'],
  ['its own memory is throttled', (env: TestEnv) => { env.hq.watchdog.load = async (): Promise<WorkerLoad> => ({ slow: 'memory', tools: [] }); }, 'memory'],
] as const) {
  test(`no restart before 10 minutes while ${name}, and a frozen one still ends`, async () => {
    const env = await makeEnv();
    try {
      const { hq, clock } = env;
      const { host, interrupts } = await deaf(env);
      set(env, host as never);
      if (why === 'command') await until(() => hq.shifts.get('eli-1')!.long_tool === 1, 'the command runs');
      for (let m = 1; m < 10; m++) {
        clock.advance(MIN);
        assert.ok(['suspect', 'alive', 'progressing'].includes((await sweep(env))!), `minute ${m}`);
      }
      assert.equal(interrupts(), 0, 'the command is not cut');
      assert.deepEqual(events(env, 'watchdog.waiting').map((e) => [e.who, e.why]), [['agent', why]], 'said once');
      clock.advance(MIN);
      assert.equal(await sweep(env), 'stuck');
      assert.equal(interrupts(), 1);
      clock.advance(MIN);
      await sweep(env);
      assert.equal(events(env, 'watchdog.restart').length, 1);
    } finally { await env.cleanup(); }
  });
}

test('the server calms down: a worker that is still silent is acted on at once', async () => {
  const env = await makeEnv();
  try {
    const { clock } = env;
    await deaf(env);
    env.hq.scheduler.loadInfo = () => ({ load1: 20, cpus: 8 });
    clock.advance(5 * MIN);
    assert.equal(await sweep(env), 'suspect');
    calm(env);
    assert.equal(await sweep(env), 'stuck');
  } finally { await env.cleanup(); }
});

test('time in which hq did not ask is not silence: after a restart of hq the count starts with the first question', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    calm(env);
    hq.mailbox.tell({ msg_id: 'm1', to: 'eli', body: 'שלום' });
    await until(() => hq.shifts.get('eli-1')?.state === 'live', 'eli up');
    hq.watchdog.procCheck = () => hq.shifts.get('eli-1')!.proc_start ?? '1';
    clock.advance(4 * MIN);
    assert.notEqual(await sweep(env), 'stuck');
    assert.deepEqual(events(env, 'watchdog.unresponsive'), []);
  } finally { await env.cleanup(); }
});

test('an answer that comes after more than 3 seconds counts, and holds back no other worker', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    for (const id of ['eli', 'amit']) hq.mailbox.tell({ msg_id: `m-${id}`, to: id, body: 'שלום' });
    await until(() => ['eli-1', 'amit-1'].every((id) => hq.shifts.get(id)?.state === 'live'), 'both up');
    launcher.hosts.get('eli-1')!.lateMs = 3_300;
    clock.advance(1000);
    const first = hq.shifts.pingAll();
    await until(() => hq.shifts.get('amit-1')!.last_ping_ok_at === clock.now(), 'amit answered');
    clock.advance(1000);
    await hq.shifts.pingAll();
    assert.equal(hq.shifts.get('amit-1')!.last_ping_ok_at, clock.now(), 'asked again while eli is still to answer');
    assert.equal(launcher.hosts.get('eli-1')!.received.filter((f) => f.t === 'context').length, 1, 'one question at a time');
    await first;
    assert.equal(hq.shifts.get('eli-1')!.last_ping_ok_at, clock.now());
    assert.equal(hq.shifts.unansweredSince('eli-1'), null);
  } finally { await env.cleanup(); }
});

test('a host that is up and does not answer gets the same time; one whose process is gone is dead on two sweeps', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock, launcher } = env;
    hq.mailbox.tell({ msg_id: 'm1', to: 'eli', body: 'שלום' });
    await until(() => hq.shifts.get('eli-1')?.state === 'live', 'eli up');
    hq.store.db.prepare(`UPDATE shifts SET host_pid = 77 WHERE id = 'eli-1'`).run();
    let hostUp = true;
    hq.watchdog.procCheck = (pid) => (pid === 77 && !hostUp ? null : hq.shifts.get('eli-1')!.proc_start ?? '1');
    hq.watchdog.load = async () => ({ slow: 'memory', tools: [] });
    await launcher.hosts.get('eli-1')!.close();
    for (let i = 0; i < 4; i++) { assert.equal(await sweep(env), 'suspect'); clock.advance(2 * MIN); }
    assert.equal(events(env, 'watchdog.waiting').length, 1);
    hostUp = false;
    assert.equal(await sweep(env), 'suspect');
    assert.equal(await sweep(env), 'dead');
    assert.equal(events(env, 'watchdog.dead')[0].slow, 'memory');
  } finally { await env.cleanup(); }
});

test('what is read about a worker: its own memory first, then the load of the server', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    hq.mailbox.tell({ msg_id: 'm1', to: 'eli', body: 'שלום' });
    await until(() => hq.shifts.get('eli-1')?.state === 'live', 'eli up');
    const s = hq.shifts.get('eli-1')!;
    hq.memoryLimit.slice = join(env.cfg.stateDir, 'slice');
    const dir = hq.memoryLimit.dirOf(s)!;
    mkdirSync(dir, { recursive: true });
    const put = (psi: number) => {
      for (const [f, v] of Object.entries({ 'memory.high': `${4 * 1024 ** 3}\n`, 'memory.current': `${4 * 1024 ** 3}\n`, 'memory.stat': `anon ${3 * 1024 ** 3}\nshmem 0\n`,
        'memory.pressure': `some avg10=${psi} avg60=${psi} avg300=0 total=0\n`, 'cgroup.procs': '' })) writeFileSync(join(dir, f), v);
    };
    hq.scheduler.loadInfo = () => ({ load1: 20, cpus: 8 });
    put(60);
    const hot = await hq.watchdog.load(s);
    assert.deepEqual([hot.slow, hot.load1, hot.shift_mb, hot.shift_limit_mb, hot.shift_psi60], ['memory', 20, 3072, 4096, 60]);
    put(0);
    assert.equal((await hq.watchdog.load(s)).slow, 'server');
    calm(env);
    assert.equal((await hq.watchdog.load(s)).slow, null);
  } finally { await env.cleanup(); }
});

/** eli up and answering. */
async function up(env: TestEnv) {
  const { hq, launcher } = env;
  hq.mailbox.tell({ msg_id: 'm1', to: 'eli', body: 'שלום' });
  await until(() => hq.mailbox.get('m1')!.state === 'delivered' && hq.shifts.get('eli-1')?.state === 'live', 'eli up');
  hq.watchdog.procCheck = () => hq.shifts.get('eli-1')!.proc_start ?? '1';
  return launcher.hosts.get('eli-1')!;
}
const bash = (id: string, command: string) => ({ kind: 'tool_use', toolUseId: id, name: 'Bash', input: { command } }) as never;
const ended = (id: string) => ({ kind: 'tool_result', toolUseId: id, isError: false, preview: '' }) as never;

test('a long command beside a short one that ended is still a running command: no interrupt in 30 minutes', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const h = await up(env);
    h.event(bash('long', 'npm run build')); h.event(bash('short', 'ls')); const last = h.event(ended('short'));
    await until(() => hq.shifts.get('eli-1')!.host_seq >= last.seq, 'read');
    assert.equal(hq.shifts.get('eli-1')!.long_tool, 1);
    for (let m = 0; m < 30; m++) { clock.advance(MIN); await hq.shifts.pingAll(); await hq.watchdog.sweep(); }
    assert.equal(h.received.filter((f) => f.t === 'interrupt').length, 0);
    h.event(ended('long'));
    await until(() => hq.shifts.get('eli-1')!.long_tool === 0, 'both ended');
  } finally { await env.cleanup(); }
});

test('a worker whose process is gone: the restart names the command it ran, without what could be a secret', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const h = await up(env);
    h.event(bash('long', 'cd /x && npm test --token=s3cret'));
    await until(() => hq.shifts.get('eli-1')!.long_tool === 1, 'runs');
    hq.watchdog.procCheck = () => null;
    await h.close();
    await hq.watchdog.sweep();
    const [d] = events(env, 'watchdog.dead');
    assert.deepEqual(d.tools, [{ tool: 'Bash', command: 'npm test' }]);
    assert.equal(typeof d.load1, 'number');
  } finally { await env.cleanup(); }
});

test('a turn stuck with no event: its interrupt and its new shift record the load too', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const h = await up(env);
    h.event({ kind: 'text', text: 'עובד', messageId: 'x' } as never);
    await until(() => hq.shifts.get('eli-1')!.in_turn === 1, 'in a turn');
    for (let m = 0; m < 22 && !events(env, 'watchdog.new_shift').length; m++) { clock.advance(MIN); await hq.shifts.pingAll(); await hq.watchdog.sweep(); }
    for (const type of ['watchdog.interrupt', 'watchdog.new_shift']) assert.equal(typeof events(env, type)[0]?.load1, 'number', type);
  } finally { await env.cleanup(); }
});

test('a question lost with its connection is not silence of the agent', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { host, interrupts } = await deaf(env);
    for (const s of host.sockets) s.destroy();
    await until(() => !hq.shifts.connection('eli-1') && hq.shifts.unansweredSince('eli-1') == null, 'lost');
    host.deaf.clear();
    clock.advance(5 * MIN);
    await hq.watchdog.sweep();
    assert.equal(interrupts(), 0);
  } finally { await env.cleanup(); }
});

test('a question that failed before the connection went, and the calls of a run that is over, are not kept', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const h = await up(env);
    (hq.shifts as unknown as { asked: Map<string, number> }).asked.set('eli-1', clock.now());
    h.event(bash('dead', 'npm test'));
    await until(() => hq.shifts.get('eli-1')!.long_tool === 1, 'runs');
    for (const s of h.sockets) s.destroy();
    await until(() => !hq.shifts.connection('eli-1'), 'lost');
    assert.equal(hq.shifts.unansweredSince('eli-1'), null);
    h.push({ t: 'lifecycle', ts: h.iso(), state: 'starting', sessionId: h.spec.sessionId, resume: true } as never);
    h.event(bash('new', 'ls')); const last = h.event(ended('new'));
    await hq.watchdog.sweep();
    await until(() => hq.shifts.get('eli-1')!.host_seq >= last.seq, 'replayed');
    assert.equal(hq.shifts.get('eli-1')!.long_tool, 0);
    assert.deepEqual(hq.shifts.runningTools({ id: 'eli-1', identity: 'eli' }), []);
  } finally { await env.cleanup(); }
});

test('times that are not a number over 0 fall back to the default', () => {
  const { timers } = loadConfig({ stateDir: '/nonexistent', timers: { unresponsiveBusyMs: 'x', unresponsiveActMs: 0, restWakes: -1 } as never });
  assert.deepEqual([timers.unresponsiveBusyMs, timers.unresponsiveActMs, timers.restWakes], [10 * MIN, 2 * MIN, 2]);
});
