import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv, until } from './helpers.ts';
import { startIngestSocket } from '../src/ingest.ts';
import { CpuMeter, parseCpuStat } from '../src/proc.ts';
import { RemoteNode } from '../src/nodes.ts';
import { ABANDONED_MS, BEAT_LOST_MS, LeaseError, RUN_LOST_MS, RUN_PATH, UNCLAIMED_MS } from '../src/leases.ts';
import { DEFAULT_HEAVY, parseDurationMs, parseHeavy, parseSizeMb, scopeProps } from '../src/heavy.ts';

const CHARTER = (heavy = '') => `---
project: agent-company
status: active
machine: hq-host
checkouts: []
${heavy}
---
`;

/** A machine with 10GB for leases; shifts `a`, `b` and `c` of three identities, each with its task (priority 2, `c`'s is p0). */
async function setup(heavy = '', memMb = 10_000, more: { cpus?: number; cpuPct?: number; classes?: unknown[] } = {}) {
  const env = await makeEnv({
    noStart: true, projects: { 'agent-company': CHARTER(heavy) },
    cfg: { heavy: { classes: more.classes ?? DEFAULT_HEAVY, budgetPct: 65, machines: { local: { memMb, ...(more.cpus ? { cpus: more.cpus } : {}) } }, liveSharePct: 50, ...(more.cpuPct ? { cpuPct: more.cpuPct } : {}) } },
  });
  await env.hq.start({ listen: false, timers: false });
  const db = env.hq.store.db;
  for (const [identity, shift, priority] of [['ac-ceo', 'a-1', 2], ['amit', 'b-1', 2], ['eli', 'c-1', 0]] as const) {
    const t = env.hq.scheduler.addTask({ title: `משימה ${identity}`, project: 'agent-company', priority });
    db.prepare(`UPDATE tasks SET identity = ?, state = 'running' WHERE id = ?`).run(identity, t.id);
    db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES (?, ?, 1, 'live', ?)`).run(shift, identity, env.clock.now());
  }
  const as = (identity: string, shift: string) => (args: Record<string, unknown>) => env.hq.leases.request({ identity, shift, wait: 0, ...args }) as Promise<any>;
  const events = (type: string) => (db.prepare('SELECT data FROM events WHERE type = ?').all(type) as { data: string }[]).map((e) => JSON.parse(e.data));
  return { env, a: as('ac-ceo', 'a-1'), b: as('amit', 'b-1'), c: as('eli', 'c-1'), events, db };
}

test('heavy: sizes, durations and a class that is not whole', () => {
  assert.equal(parseSizeMb('8GB'), 8192);
  assert.equal(parseSizeMb('512MB'), 512);
  assert.equal(parseSizeMb('3g'), 3072);
  assert.equal(parseSizeMb('lots'), null);
  assert.equal(parseDurationMs('30m'), 1_800_000);
  assert.equal(parseDurationMs('90s'), 90_000);
  assert.equal(parseDurationMs(45), 2_700_000);
  const cs = parseHeavy([{ class: 'build', mem: '8GB', cpu: 4, timeout: '20m', env: { GRADLE_OPTS: '-x', bad: 'no' } }, { class: 'nomem' }, { mem: '1GB' }, { class: 'Bad Name', mem: '1GB' }]);
  assert.deepEqual(cs.map((c) => c.name), ['build']);
  assert.equal(cs[0]!.timeoutMs, 1_200_000);
  assert.deepEqual(cs[0]!.env, { GRADLE_OPTS: '-x' });
  assert.deepEqual(scopeProps({ memMb: 8192, cpu: 4 }), { memoryMax: '8192M', cpuWeight: 4, cpuQuota: '400%' });
  assert.equal(scopeProps({ memMb: 512, cpu: 0.5 }).cpuQuota, '50%');
  const defaults = parseHeavy(DEFAULT_HEAVY);
  assert.equal(defaults.find((c) => c.name === 'build')!.env.GRADLE_OPTS, '-Dorg.gradle.daemon=false');
  assert.equal(defaults.find((c) => c.name === 'test-full')!.exclusive, 'flutter-test');
});

test('reserve: free place → granted, with the command to run; release gives it back', async () => {
  const { env, a, events } = await setup();
  try {
    const r = await a({ class: 'build', note: 'בונה APK' });
    assert.equal(r.status, 'granted');
    assert.match(r.lease, /^lease-\d+$/);
    assert.match(r.message, /company-run --lease lease-\d+ -- /);
    // the full path too, the same on every machine, for a shell that lost company-run from its PATH
    assert.match(r.message, /\$COMPANY_REPO\/scripts\/company-run/);
    assert.equal(env.hq.leases.list().length, 1);
    const rel = await a({ op: 'release', lease: r.lease });
    assert.equal(rel.status, 'released');
    assert.equal(env.hq.leases.list().length, 0);
    assert.equal(events('lease.released')[0].reason, 'released');
    assert.match((await a({ op: 'release', lease: r.lease })).message, /כבר הסתיימה/);
  } finally { await env.cleanup(); }
});

test('reserve: a class nobody defined is unavailable, and says how to add it; the charter defines and overrides', async () => {
  const { env, a } = await setup(`heavy:
  - class: ios-archive
    mem: 6GB
    cpu: 3
    timeout: 45m
  - class: smoke
    mem: 9GB`);
  try {
    const none = await a({ class: 'nope' });
    assert.equal(none.status, 'unavailable');
    assert.match(none.message, /heavy:/);
    assert.match(none.message, /build.*test-full|test-full.*build/);
    assert.equal(env.hq.leases.list().length, 0);

    const own = await a({ class: 'ios-archive' });
    assert.equal(own.status, 'granted');
    assert.equal(env.hq.leases.row(1)!.mem_mb, 6144);
    assert.equal(env.hq.leases.row(1)!.timeout_ms, 45 * 60_000);

    // The charter's `smoke` (9GB) replaced the company's (2GB): it does not fit next to 6GB.
    const smoke = await a({ class: 'smoke', wait: 0 });
    assert.equal(smoke.status, 'queued');
  } finally { await env.cleanup(); }
});

test('reserve: more than the machine can ever hold is unavailable, with another machine named when one is free', async () => {
  const { env, a } = await setup('', 6000);
  try {
    const r = await a({ class: 'build' }); // 8GB over a 6000MB budget
    assert.equal(r.status, 'unavailable');
    assert.match(r.message, /8192MB/);
    const bad = await a({ class: 'smoke', machine: 'mars' });
    assert.equal(bad.status, 'unavailable');
    assert.match(bad.message, /mars/);
  } finally { await env.cleanup(); }
});

test('reserve: a worker on a node names this server by its host name, and runs here through ssh and company-run (task 2477)', async () => {
  const { env, b, db } = await setup();
  try {
    env.hq.leases.host = 'hq-host';
    db.prepare(`UPDATE shifts SET machine = 'ci-host' WHERE id = 'b-1'`).run();
    const r = await b({ class: 'build', machine: 'hq-host', note: 'APK' });
    assert.equal(r.status, 'granted');
    assert.equal(r.machine, 'local');
    // a non-interactive ssh reads no profile: the full path, and the scope is made on this side
    assert.equal(r.run, `ssh hq-host '${RUN_PATH} --lease ${r.lease} -- <הפקודה>'`);
    assert.ok(r.message.includes(r.run));
    // a shift here keeps the short line
    const { env: env2, a } = await setup();
    try {
      const here = await a({ class: 'build', machine: env2.hq.leases.host });
      assert.equal(here.machine, 'local');
      assert.equal(here.run, `company-run --lease ${here.lease} -- <הפקודה>`);
    } finally { await env2.cleanup(); }
  } finally { await env.cleanup(); }
});

test('reserve: a lease on another machine than the worker\'s runs there, through ssh and company-run (agent-company#650)', async () => {
  const env = await makeEnv({
    noStart: true, projects: { 'agent-company': CHARTER('') },
    cfg: {
      nodes: [{ name: 'laptop', ssh: 'x@laptop.invalid', identityFile: '/tmp/none/laptop_ed25519', projects: [], maxSlots: 1, maxLoad: 1 }],
      heavy: { classes: DEFAULT_HEAVY, budgetPct: 65, machines: { local: { memMb: 10_000 }, laptop: { memMb: 10_000 } }, liveSharePct: 50 },
    },
  });
  try {
    await env.hq.start({ listen: false, timers: false });
    env.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES ('a-1', 'ac-ceo', 1, 'live', ?)`).run(env.clock.now());
    const r = await env.hq.leases.request({ identity: 'ac-ceo', shift: 'a-1', wait: 0, class: 'smoke', machine: 'laptop', note: 'אמולטור' }) as any;
    assert.equal(r.status, 'granted', r.message);
    // `company-run -- ssh laptop emulator` would make the scope here, and the emulator there would have no lease
    assert.equal(r.run, `ssh -i /tmp/none/laptop_ed25519 x@laptop.invalid '${RUN_PATH} --lease ${r.lease} -- <הפקודה>'`);
    assert.ok(r.message.includes(r.run));
  } finally { await env.cleanup(); }
});

/** Two nodes, and a worker on n3. `ssh`: what `ssh <name> 'id -un'` says on n3 (its output, with `rc=`); 'down' = n3 does not answer hq. */
async function onNode(ssh: string) {
  const env = await makeEnv({
    noStart: true, projects: { 'agent-company': CHARTER('') },
    cfg: {
      nodes: ['n2', 'n3'].map((name) => ({ name, ssh: `dev@${name}.invalid`, identityFile: `/tmp/none/${name}_ed25519`, projects: [], maxSlots: 1, maxLoad: 1 })),
      heavy: { classes: DEFAULT_HEAVY, budgetPct: 65, machines: { local: { memMb: 10_000 }, n2: { memMb: 10_000 }, n3: { memMb: 10_000 } }, liveSharePct: 50 },
    },
  });
  await env.hq.start({ listen: false, timers: false });
  const asked: string[] = [];
  env.hq.nodes.get('n2')!.exec = async (cmd) => { assert.equal(cmd, 'id -un'); return 'dev\n'; };
  env.hq.nodes.get('n3')!.exec = async (cmd) => {
    asked.push(cmd);
    if (ssh === 'down') throw new Error('n3: Connection refused');
    return ssh;
  };
  env.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, machine, started_at) VALUES ('b-1', 'amit', 1, 'live', 'n3', ?)`).run(env.clock.now());
  const reserve = (machine?: string, wait = 0) => env.hq.leases.request({ identity: 'amit', shift: 'b-1', wait, class: 'smoke', ...(machine ? { machine } : {}) }) as Promise<any>;
  return { env, asked, reserve };
}

test('reserve: from a node to another node the line has the name there, not the key and address of this server (task 3704)', async () => {
  const { env, asked, reserve } = await onNode('dev\nrc=0\n');
  try {
    const r = await reserve('n2');
    assert.equal(r.status, 'granted', r.message);
    assert.equal(r.run, `ssh n2 '${RUN_PATH} --lease ${r.lease} -- <הפקודה>'`);
    assert.ok(r.message.includes(r.run));
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, / n2 'id -un'/, 'tried from the node of the worker, with the same name');
    // The same lease again, and one on its own machine: nothing to try.
    assert.equal((await reserve('n2')).lease, r.lease);
    assert.equal((await reserve()).run, 'company-run --lease lease-2 -- <הפקודה>');
    assert.equal(asked.length, 1);
  } finally { await env.cleanup(); }
});

test('reserve: no way from the worker\'s node to the machine → unavailable with the reason, and no lease (task 3704)', async () => {
  for (const [ssh, why] of [
    ['dev@n2.invalid: Permission denied (publickey).\nrc=255\n', /Permission denied \(publickey\)/],
    ['root\nrc=0\n', /כ-root ולא כ-dev/], // it gets in, as the wrong user: its files there break whoever comes next
    ['rc=124\n', /אין תשובה בזמן/],
  ] as const) {
    const { env, reserve } = await onNode(ssh);
    try {
      const r = await reserve('n2');
      assert.equal(r.status, 'unavailable');
      assert.match(r.message, why);
      assert.match(r.message, /node-peers\.sh n3/);
      assert.match(r.alternative, /n3/);
      assert.equal(r.run, undefined);
      assert.equal(env.hq.leases.list().length, 0);
    } finally { await env.cleanup(); }
  }
  // To this server too, by its host name.
  const { env, asked, reserve } = await onNode('ssh: Could not resolve hostname hq-host\nrc=255\n');
  try {
    env.hq.leases.host = 'hq-host';
    assert.equal((await reserve('hq-host')).status, 'unavailable');
    assert.match(asked[0]!, / hq-host 'id -un'/);
  } finally { await env.cleanup(); }
});

test('reserve: a target hq does not reach goes by what the worker\'s node says (task 3704)', async () => {
  for (const [ssh, status] of [['ssh: connect to host n2: Connection timed out\nrc=255\n', 'unavailable'], ['dev\nrc=0\n', 'granted']] as const) {
    const { env, reserve } = await onNode(ssh);
    env.hq.nodes.get('n2')!.exec = async () => { throw new Error('n2: Connection timed out'); };
    try { assert.equal((await reserve('n2')).status, status); } finally { await env.cleanup(); }
  }
});

test('reserve: the time the way took is part of the wait (task 3704)', async () => {
  const { env, reserve } = await onNode('dev\nrc=0\n');
  try {
    env.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES ('a-1', 'ac-ceo', 1, 'live', ?)`).run(env.clock.now());
    const held = await env.hq.leases.request({ identity: 'ac-ceo', shift: 'a-1', wait: 0, class: 'smoke', machine: 'n2' }) as any;
    assert.equal(held.status, 'granted');
    env.hq.store.db.prepare('UPDATE leases SET mem_mb = 10000 WHERE id = 1').run();
    let t = 0;
    env.hq.leases.wall = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    const n3 = env.hq.nodes.get('n3')!, exec = n3.exec;
    n3.exec = async (cmd) => { t += 15_000; return exec(cmd); };
    assert.equal((await reserve('n2', 20)).status, 'queued');
    assert.equal(t, 20_000);
  } finally { await env.cleanup(); }
});

test('reserve: when hq cannot ask the worker\'s node, the lease is given as before (task 3704)', async () => {
  const { env, reserve } = await onNode('down');
  try { assert.equal((await reserve('n2')).status, 'granted'); } finally { await env.cleanup(); }
});

test('reserve: no place → queued with the holder, the place in the queue and an estimate; the next call goes on from the same place', async () => {
  const { env, a, b } = await setup();
  try {
    const first = await a({ class: 'build', note: 'APK' });
    assert.equal(first.status, 'granted');
    env.clock.advance(5 * 60_000);
    const q = await b({ class: 'build', note: 'APK שלי' });
    assert.equal(q.status, 'queued');
    assert.equal(q.position, 1);
    assert.ok(q.eta_min >= 1);
    assert.match(q.holder, /משימה \d+ · agent-company · build · 5 דקות/);
    assert.match(q.message, new RegExp(`lease: "${q.lease}"`));
    // Asking again does not queue twice: it is the same lease, in the same place.
    const again = await b({ lease: q.lease });
    assert.equal(again.status, 'queued');
    assert.equal(again.lease, q.lease);
    assert.equal(env.hq.leases.list().length, 2);
    // The holder lets go: whoever waits is granted on its own, and the worker finds it so.
    await a({ op: 'release', lease: first.lease });
    assert.equal(env.hq.leases.row(Number(q.lease.slice(6)))!.state, 'granted');
    assert.equal((await b({ lease: q.lease })).status, 'granted');
  } finally { await env.cleanup(); }
});

test('reserve: a wait inside the call ends the moment the place frees', async () => {
  const { env, a, b } = await setup();
  try {
    const first = await a({ class: 'build' });
    // The wait's own clock stands still (task 2292): the call can only end by the place freeing, never by its 5 s.
    env.hq.leases.wall = { now: () => 0, sleep: () => new Promise<void>((r) => setImmediate(r)) };
    let ended = false;
    const waiting = b({ class: 'build', wait: 5 }).finally(() => { ended = true; });
    await until(() => (env.hq.store.db.prepare(`SELECT COUNT(*) n FROM leases WHERE state = 'queued'`).get() as { n: number }).n === 1, 'queued');
    assert.equal(ended, false, 'it waits');
    await a({ op: 'release', lease: first.lease });
    const r = await waiting;
    assert.equal(r.status, 'granted');
  } finally { await env.cleanup(); }
});

test('reserve: the same exclusive key is one at a time, however much memory is free (the old flock)', async () => {
  const { env, a, b } = await setup('', 20_000);
  try {
    assert.equal((await a({ class: 'test-full' })).status, 'granted');
    const q = await b({ class: 'test-full' });
    assert.equal(q.status, 'queued');
    assert.match(q.holder, /test-full/);
    // Another class that does not share the key goes through.
    assert.equal((await b({ class: 'smoke' })).status, 'granted');
  } finally { await env.cleanup(); }
});

test('reserve: a p0 that waits is not overtaken, and a lease that is held is not stopped for it', async () => {
  const { env, a, b, c } = await setup(); // 10GB
  try {
    const held = await a({ class: 'build' }); // 8GB
    assert.equal(held.status, 'granted');
    const p0 = await c({ class: 'build' });
    assert.equal(p0.status, 'queued');
    // 2GB would fit beside the 8GB, but a p0 waits for a place: the newcomer stands behind it.
    const small = await b({ class: 'smoke' });
    assert.equal(small.status, 'queued');
    assert.equal(small.position, 2);
    assert.match(small.message, /p0/);
    // The p0 did not push the holder out.
    assert.equal(env.hq.leases.row(Number(held.lease.slice(6)))!.state, 'granted');
    // The holder ends: p0 first, the small one still waits (8GB + 2GB > 10GB? no: 8 + 2 = 10, so it follows at once).
    await a({ op: 'release', lease: held.lease });
    assert.equal(env.hq.leases.row(Number(p0.lease.slice(6)))!.state, 'granted');
    assert.equal(env.hq.leases.row(Number(small.lease.slice(6)))!.state, 'queued');
  } finally { await env.cleanup(); }
});

test('reserve: a queue is served in order of p0, then of the time each asked', async () => {
  const { env, a, b, c } = await setup('', 9000);
  try {
    const held = await a({ class: 'build' });
    const lateP0 = await (async () => { env.clock.advance(1000); return c({ class: 'build' }); })();
    const early = await b({ class: 'build' });
    assert.equal(early.position, 2);
    assert.equal(lateP0.position, 1);
    await a({ op: 'release', lease: held.lease });
    assert.equal(env.hq.leases.row(Number(lateP0.lease.slice(6)))!.state, 'granted');
    assert.equal(env.hq.leases.row(Number(early.lease.slice(6)))!.state, 'queued');
  } finally { await env.cleanup(); }
});

test('leases are theirs who made them', async () => {
  const { env, a, b } = await setup();
  try {
    const r = await a({ class: 'smoke' });
    await assert.rejects(b({ lease: r.lease }), (e: unknown) => e instanceof LeaseError && e.status === 404);
    await assert.rejects(b({ op: 'release', lease: r.lease }), (e: unknown) => e instanceof LeaseError && e.status === 404);
    await assert.rejects(env.hq.leases.request({ identity: 'ac-ceo', shift: 'b-1', class: 'smoke' }), (e: unknown) => e instanceof LeaseError && e.status === 403);
    await assert.rejects(a({ lease: 'seven' }), (e: unknown) => e instanceof LeaseError && e.status === 400);
  } finally { await env.cleanup(); }
});

test('company-run: attach gives the ceiling and the environment, finish releases with the exit code', async () => {
  const { env, a, events } = await setup();
  try {
    const r = await a({ class: 'build' });
    const plan = await env.hq.leases.request({ op: 'attach', lease: r.lease }) as any;
    assert.equal(plan.memoryMax, '8192M');
    assert.equal(plan.cpuWeight, 4);
    assert.equal(plan.cpuQuota, '400%', 'a ceiling of the class\'s cpus, not only a weight (task 2278)');
    assert.equal(plan.env.GRADLE_OPTS, '-Dorg.gradle.daemon=false');
    assert.equal(plan.remainingMs, 60 * 60_000, 'company-run\'s ceiling is the upper one: a running lease is renewed up to it (task 2482), an hour for a class that sets none (task 2484)');
    const beat = await env.hq.leases.request({ op: 'beat', lease: r.lease }) as any;
    assert.equal(beat.state, 'granted');
    await env.hq.leases.request({ op: 'finish', lease: r.lease, exit_code: 3 });
    const e = events('lease.released')[0];
    assert.equal(e.reason, 'exited');
    assert.equal(e.exit_code, 3);
    assert.equal(((await env.hq.leases.request({ op: 'beat', lease: r.lease })) as any).state, 'released');
  } finally { await env.cleanup(); }
});

test('company-run: a lease that waits or ended is refused', async () => {
  const { env, a, b } = await setup();
  try {
    const held = await a({ class: 'build' });
    const q = await b({ class: 'build' });
    await assert.rejects(env.hq.leases.request({ op: 'attach', lease: q.lease }), (e: unknown) => e instanceof LeaseError && e.status === 409 && /בתור/.test(e.message));
    await a({ op: 'release', lease: held.lease });
    await assert.rejects(env.hq.leases.request({ op: 'attach', lease: held.lease }), (e: unknown) => e instanceof LeaseError && e.status === 409 && /הסתיימה/.test(e.message));
    await assert.rejects(env.hq.leases.request({ op: 'attach', lease: 'lease-999' }), (e: unknown) => e instanceof LeaseError && e.status === 404);
  } finally { await env.cleanup(); }
});

test('auto release: past the class\'s timeout a running lease is renewed; at its upper ceiling it goes, and the next in the queue is served', async () => {
  const { env, a, b, db } = await setup();
  try {
    const held = await a({ class: 'build' });
    await env.hq.leases.request({ op: 'attach', lease: held.lease });
    const q = await b({ class: 'build' });
    const id = Number(held.lease.slice(6));
    // Every few minutes company-run beats and whoever waits asks again, up to past the class's 30 minutes.
    const step = async (ms: number) => {
      env.clock.advance(ms);
      await env.hq.leases.request({ op: 'beat', lease: held.lease });
      await b({ lease: q.lease });
      env.hq.leases.sweep();
    };
    for (let t = 0; t < 31; t += 1) await step(60_000);
    assert.equal(env.hq.leases.row(id)!.state, 'granted', 'renewed: its company-run still beats');
    for (let t = 31; t < 60; t += 4) await step(4 * 60_000);
    await step(2 * 60_000);
    const row = env.hq.leases.row(id)!;
    assert.equal(row.state, 'released');
    assert.equal(row.release_reason, 'timeout');
    assert.equal(env.hq.leases.row(Number(q.lease.slice(6)))!.state, 'granted');
    assert.equal((db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'lease-%'`).get() as { n: number }).n, 0);
    // company-run hears it with its next beat, and says so in the terminal.
    const beat = await env.hq.leases.request({ op: 'beat', lease: held.lease }) as any;
    assert.deepEqual([beat.state, beat.reason], ['released', 'timeout']);
  } finally { await env.cleanup(); }
});

test('auto release: company-run that stops answering, a place nobody runs, and a queue nobody asks', async () => {
  const { env, a, b } = await setup('', 30_000);
  try {
    const running = await a({ class: 'smoke' });
    await env.hq.leases.request({ op: 'attach', lease: running.lease });
    const idle = await b({ class: 'smoke' });
    env.clock.advance(BEAT_LOST_MS - 1000);
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(1)!.state, 'granted');
    env.clock.advance(2000);
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(1)!.release_reason, 'connection-lost');
    assert.equal(env.hq.leases.row(Number(idle.lease.slice(6)))!.state, 'granted'); // not attached yet: still within its grace
    env.clock.advance(UNCLAIMED_MS);
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(Number(idle.lease.slice(6)))!.release_reason, 'unclaimed');

  } finally { await env.cleanup(); }
});

test('auto release: a queued lease nobody asks for goes after a while, and the one behind it moves up', async () => {
  const { env, a, b, c } = await setup('', 9000);
  try {
    const held = await a({ class: 'build' });
    await env.hq.leases.request({ op: 'attach', lease: held.lease });
    const gone = await b({ class: 'build' });
    const stays = await c({ class: 'build' }); // p0: ahead of `gone`
    env.clock.advance(ABANDONED_MS - 1000);
    await c({ lease: stays.lease }); // c keeps asking
    await env.hq.leases.request({ op: 'beat', lease: held.lease });
    env.clock.advance(2000);
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(Number(gone.lease.slice(6)))!.release_reason, 'abandoned');
    assert.equal(env.hq.leases.row(Number(stays.lease.slice(6)))!.state, 'queued');
    assert.equal(env.hq.leases.row(Number(held.lease.slice(6)))!.state, 'granted');
  } finally { await env.cleanup(); }
});

test('auto release: hq that restarts does not take the beats it could not hear as a lost connection', async () => {
  const { env, a } = await setup();
  try {
    const r = await a({ class: 'smoke' });
    await env.hq.leases.request({ op: 'attach', lease: r.lease });
    env.clock.advance(10 * 60_000); // hq was down, and with it every beat
    const { Leases } = await import('../src/leases.ts');
    (env.hq as any).leases = new Leases(env.hq); // the restart
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(1)!.state, 'granted');
  } finally { await env.cleanup(); }
});

test('auto release: a shift that ends gives up what it holds and what it waits for', async () => {
  const { env, a, b } = await setup();
  try {
    const held = await a({ class: 'build' });
    const q = await a({ class: 'docker', wait: 0 }); // 4GB beside 8GB of 10GB
    assert.equal(q.status, 'queued');
    const other = await b({ class: 'build' });
    env.hq.shifts.markEnded('a-1', 'ended', 'test');
    assert.equal(env.hq.leases.row(Number(held.lease.slice(6)))!.release_reason, 'shift-ended');
    assert.equal(env.hq.leases.row(Number(q.lease.slice(6)))!.release_reason, 'shift-ended');
    assert.equal(env.hq.leases.row(Number(other.lease.slice(6)))!.state, 'granted');
  } finally { await env.cleanup(); }
});

test('auto release: a lease whose shift is gone is released by the sweep too', async () => {
  const { env, a, db } = await setup();
  try {
    const r = await a({ class: 'smoke' });
    db.prepare(`UPDATE shifts SET state = 'dead' WHERE id = 'a-1'`).run();
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(Number(r.lease.slice(6)))!.release_reason, 'shift-ended');
  } finally { await env.cleanup(); }
});

test('reserve: a retry of the same request is the same lease, not another place in the queue', async () => {
  const { env, a, b } = await setup();
  try {
    const held = await a({ class: 'build' });
    const again = await a({ class: 'build' }); // the reply was lost: a granted lease nobody ran under is handed back
    assert.equal(again.lease, held.lease);
    const q = await b({ class: 'build' });
    const retry = await b({ class: 'build' });
    assert.equal(retry.lease, q.lease);
    assert.equal(env.hq.leases.list().length, 2);
    // Once a command runs under the first, a new request of the same class is a new lease.
    await env.hq.leases.request({ op: 'attach', lease: held.lease });
    assert.notEqual((await a({ class: 'build' })).lease, held.lease);
  } finally { await env.cleanup(); }
});

test('a place in the queue sends nothing to a mailbox', async () => {
  const { env, a, b, db } = await setup();
  try {
    const held = await a({ class: 'build' });
    const q = await b({ class: 'build' });
    await a({ op: 'release', lease: held.lease });
    assert.equal((await b({ lease: q.lease })).status, 'granted');
    assert.equal((db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'lease-%'`).get() as { n: number }).n, 0);
  } finally { await env.cleanup(); }
});

test('company-run in the queue: every run is a place of its own, and the answer says what it waits for', async () => {
  const { env, a, b } = await setup();
  try {
    const one = await a({ class: 'test-full', run: 'r1' });
    assert.equal(one.status, 'granted');
    assert.equal((await a({ class: 'test-full', run: 'r1' })).lease, one.lease, 'a lost reply is the same place');
    const two = await a({ class: 'test-full', run: 'r2' });
    assert.notEqual(two.lease, one.lease);
    assert.equal(two.status, 'queued');
    assert.match(two.why, /מחזיק: משימה \d+/);
    assert.match(two.when, /דקות/);
    const hand = await a({ class: 'test-full' });
    assert.notEqual(hand.lease, two.lease, '`reserve` by hand does not take the place of a run');
    assert.equal((await b({ class: 'test-files', run: 'r3' })).status, 'granted', 'a few files do not wait for a full run');
  } finally { await env.cleanup(); }
});

test('company-run in the queue: one that stopped asking, or did not take its place, goes within half a minute; not while hq was down', async () => {
  const { env, a, b } = await setup();
  try {
    const held = await a({ class: 'build', run: 'r1' });
    await env.hq.leases.request({ op: 'attach', lease: held.lease });
    const dead = await b({ class: 'build', run: 'r2' });
    const next = await b({ class: 'build', run: 'r3' });
    env.clock.t += RUN_LOST_MS - 1000;
    await b({ lease: next.lease });
    env.clock.t += 2000;
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(Number(dead.lease.slice(6)))!.release_reason, 'abandoned');
    assert.equal((await b({ lease: next.lease })).position, 1);
    await a({ op: 'finish', lease: held.lease });
    env.clock.t += RUN_LOST_MS + 1000;
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(Number(next.lease.slice(6)))!.release_reason, 'unclaimed');
    const late = await b({ class: 'build', run: 'r4' });
    env.clock.t += RUN_LOST_MS + 1000;
    (env.hq.leases as unknown as { startedAt: number }).startedAt = env.clock.t;
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(Number(late.lease.slice(6)))!.state, 'granted');
  } finally { await env.cleanup(); }
});

test('company-run over ssh to a node by its address: it is that machine, not one nobody knows', async () => {
  const { env, a } = await setup();
  try {
    (env.hq.nodes.list as unknown[]).push(new RemoteNode({ name: 'n2', ssh: 'x@10.0.0.7', projects: [], maxSlots: 2, maxLoad: 0.85, identityFile: null }, '/tmp/none'));
    const r = await a({ class: 'docker', run: 'r1', machine: '10.0.0.7' });
    assert.equal(r.unknown_machine, undefined);
    assert.equal(r.machine, 'n2');
    (env.hq.nodes.list as unknown[]).pop();
  } finally { await env.cleanup(); }
});

/** The run `lease` goes on without its terminal, as company-run says it. */
const leave = (env: Awaited<ReturnType<typeof setup>>['env'], lease: string, again = 'same', identity = 'amit') =>
  env.hq.leases.request({ op: 'detach', lease, again, command: 'npm test', identity }) as Promise<any>;
const mail = (db: Awaited<ReturnType<typeof setup>>['db'], lease: string) =>
  db.prepare('SELECT to_identity, priority, body FROM messages WHERE id = ?').get(`${lease}-ended`) as { to_identity: string; priority: string; body: string } | undefined;

test('a run that waits for hours without its terminal and its shift keeps its place, starts when its turn comes, and its worker gets the result', async () => {
  const { env, a, b, db } = await setup();
  try {
    const { leases } = env.hq;
    const held = await a({ class: 'build', run: 'r1' });
    await leases.request({ op: 'attach', lease: held.lease });
    const first = await b({ class: 'build', run: 'r2', again: 'same' });
    env.clock.t += 1000;
    const second = await a({ class: 'build', run: 'r3' });
    assert.equal((await leave(env, first.lease)).status, 'queued');
    db.prepare(`UPDATE shifts SET state = 'ended' WHERE id = 'b-1'`).run();
    leases.releaseShift('b-1');
    db.prepare('UPDATE leases SET max_ms = ? WHERE id = ?').run(10 * 3600_000, Number(held.lease.slice(6)));
    const ask = () => b({ lease: first.lease, run: 'r2' });
    for (let min = 0; min < 180; min++) {
      env.clock.t += 20_000; await ask(); await a({ lease: second.lease }); leases.sweep();
      env.clock.t += 20_000; await ask(); await a({ lease: second.lease }); await a({ op: 'beat', lease: held.lease }); leases.sweep();
      env.clock.t += 20_000; await ask(); await a({ lease: second.lease }); leases.sweep();
    }
    assert.deepEqual([(await ask()).status, (await ask()).position, (await a({ lease: second.lease })).position], ['queued', 1, 2]);
    assert.equal(mail(db, first.lease), undefined);
    await leases.request({ op: 'finish', lease: held.lease, exit_code: 0 });
    assert.equal((await ask()).status, 'granted');
    await leases.request({ op: 'attach', lease: first.lease, run: 'r2', identity: 'amit' });
    env.clock.t += 5 * 60_000;
    await leases.request({ op: 'finish', lease: first.lease, identity: 'amit', exit_code: 1, output: '2 tests failed' });
    const m = mail(db, first.lease)!;
    assert.deepEqual([m.to_identity, m.priority], ['amit', 'next']);
    assert.match(m.body, /קוד יציאה 1, אחרי 180 דקות בתור ו-5 דקות ריצה\. `npm test`/);
    assert.match(m.body, /2 tests failed/);
    assert.equal(mail(db, held.lease), undefined, 'the one whose terminal saw the end gets no message');
  } finally { await env.cleanup(); }
});

test('the same command again: one that waits without a terminal comes back to this one, one that runs is not run twice', async () => {
  const { env, a, b } = await setup();
  try {
    const { leases } = env.hq;
    const held = await a({ class: 'build', run: 'r1' });
    const first = await b({ class: 'build', run: 'r2', again: 'same' });
    await leave(env, first.lease);
    assert.notEqual((await a({ class: 'build', run: 'r4', again: 'same' })).lease, first.lease, 'another worker does not take it');
    assert.notEqual((await b({ class: 'build', run: 'r5', again: 'other' })).lease, first.lease, 'nor another command');
    const back = await b({ class: 'build', run: 'r6', again: 'same' });
    assert.deepEqual([back.lease, back.position], [first.lease, 1]);
    assert.equal((await b({ lease: first.lease, run: 'r2' })).status, 'released', 'the process that waited for it ends');
    await leave(env, first.lease);
    await a({ op: 'release', lease: held.lease });
    assert.equal((await b({ lease: first.lease, run: 'r6' })).status, 'granted');
    await leases.request({ op: 'attach', lease: first.lease, run: 'r6' });
    const again = await b({ class: 'build', run: 'r7', again: 'same' });
    assert.deepEqual([again.status, again.lease], ['running', first.lease]);
    assert.match(again.message, /כבר רצה/);
  } finally { await env.cleanup(); }
});

test('a run without a terminal leaves the queue when its worker cancels it, when its task closes, and when its process is gone; only the last is news', async () => {
  const { env, a, b, c, db } = await setup();
  try {
    const { leases } = env.hq;
    const reason = (lease: string) => leases.row(Number(lease.slice(6)))!.release_reason;
    await a({ class: 'build', run: 'r1' });
    const one = await b({ class: 'build', run: 'r2' });
    await leave(env, one.lease);
    await b({ op: 'release', lease: one.lease });
    assert.deepEqual([reason(one.lease), mail(db, one.lease)], ['cancelled', undefined]);

    const two = await b({ class: 'build', run: 'r3' });
    await leave(env, two.lease);
    const gone = await c({ class: 'build', run: 'r4' });
    await leave(env, gone.lease, 'same', 'eli');
    db.prepare(`UPDATE tasks SET state = 'closed' WHERE identity = 'amit'`).run();
    leases.sweep();
    assert.deepEqual([reason(two.lease), mail(db, two.lease)], ['task-closed', undefined]);
    assert.equal(reason(gone.lease), null);

    env.clock.t += RUN_LOST_MS + 1000;
    leases.sweep();
    assert.equal(reason(gone.lease), 'abandoned');
    assert.match(mail(db, gone.lease)!.body, /לא רצה: התהליך שחיכה בשבילה נעלם/);
  } finally { await env.cleanup(); }
});

test('company-run on a server smaller than the class takes the whole budget; a machine nobody knows is said to be one', async () => {
  const { env, a } = await setup('', 6000);
  try {
    const r = await a({ class: 'build', run: 'r1' });
    assert.equal(r.status, 'granted');
    assert.equal(env.hq.leases.row(1)!.mem_mb, 6000);
    assert.equal((await a({ class: 'smoke', run: 'r2', machine: 'mars' })).unknown_machine, true);
  } finally { await env.cleanup(); }
});

/** company-run itself against a real hq, on a machine with no systemd. `seconds`: how long its terminal lasts. */
async function real() {
  const s = await setup(); const { env } = s;
  const state = env.hq.cfg.stateDir; const bin = join(state, 'no-systemd');
  mkdirSync(bin);
  for (const f of ['systemd-run', 'systemctl']) { writeFileSync(join(bin, f), '#!/bin/sh\nexit 1\n'); chmodSync(join(bin, f), 0o755); }
  const server = await startIngestSocket(env.hq.ingest, join(state, 'hq.sock'), () => () => {});
  const start = (identity: string, shift: string, script: string, seconds?: number) => {
    const until = seconds === undefined ? [] : ['--until', String(Math.ceil(Date.now() / 1000) + seconds)];
    const child = spawn(process.execPath, [join(import.meta.dirname, '../../mcp-company/src/run.ts'), ...until, '--class', 'test-full', '--', 'sh', '-c', script],
      { env: { HOME: state, PATH: `${bin}:${process.env.PATH}`, COMPANY_STATE_DIR: state, COMPANY_IDENTITY: identity, COMPANY_SHIFT: shift, COMPANY_RUN_POLL_MS: '50', COMPANY_RUN_LEAVE_MS: '1', COMPANY_RUN_BEAT_MS: '100' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = ''; child.stderr.on('data', (d) => { err += d; });
    let out = ''; child.stdout.on('data', (d) => { out += d; });
    return { err: () => err, out: () => out, child, done: new Promise<number | null>((r) => child.on('close', r)) };
  };
  const log = join(state, 'order'); const go = join(state, 'go');
  const hold = `echo one >> ${log}; while [ ! -e ${go} ]; do sleep 0.05; done; echo one-end >> ${log}`;
  return { ...s, start, log, go, hold, close: async () => { writeFileSync(go, ''); await new Promise((r) => { server.close(r); server.closeAllConnections?.(); }); await env.cleanup(); } };
}

test('company-run itself, against a real hq: two shifts, the second waits for the first and says so, and both places come back', async () => {
  const { env, events, start, log, go, hold, close } = await real();
  try {
    const one = start('ac-ceo', 'a-1', `${hold}; exit 3`);
    await until(() => existsSync(log), 20_000);
    const two = start('amit', 'b-1', `echo two >> ${log}`);
    await until(() => /מחכה לתור/.test(two.err()), 20_000);
    assert.match(two.err(), /test-full · מקום 1/);
    writeFileSync(go, '');
    assert.deepEqual(await Promise.all([one.done, two.done]), [3, 0]);
    assert.equal(readFileSync(log, 'utf8'), 'one\none-end\ntwo\n');
    assert.equal(env.hq.leases.list().length, 0);
    assert.deepEqual(events('lease.released').map((e) => e.reason), ['exited', 'exited']);
  } finally { await close(); }
});

test('company-run whose terminal ends while it waits: the command runs when its turn comes, once, and its worker gets the end of it', async () => {
  const { env, db, start, log, go, hold, close } = await real();
  try {
    const one = start('ac-ceo', 'a-1', hold);
    await until(() => existsSync(log), 20_000);
    const two = start('amit', 'b-1', `echo two >> ${log}; echo said; echo loud >&2; exit 4`, 2);
    assert.equal(await two.done, 75);
    assert.match(two.err(), /נשארת במקום שלה בתור/);
    db.prepare(`UPDATE shifts SET state = 'ended' WHERE id = 'b-1'`).run();
    env.hq.leases.releaseShift('b-1');
    assert.deepEqual(env.hq.leases.active().map((l) => l.state), ['granted', 'queued']);
    writeFileSync(go, '');
    assert.equal(await one.done, 0);
    await until(() => !!mail(db, 'lease-2'), 20_000);
    assert.equal(readFileSync(log, 'utf8'), 'one\none-end\ntwo\n');
    assert.match(mail(db, 'lease-2')!.body, /קוד יציאה 4[\s\S]*said\nloud/);
  } finally { await close(); }
});

test('company-run whose terminal ends while the command runs: it runs on, and its worker gets the end of it; the terminal showed what there was', async () => {
  const { db, start, log, go, hold, close } = await real();
  try {
    const one = start('ac-ceo', 'a-1', `echo begins; ${hold}; echo ends; seq 1000 9999 >&2; echo broke >&2; exit 5`, 4);
    assert.equal(await one.done, 75);
    assert.equal(one.out(), 'begins\n');
    assert.match(one.err(), /ממשיכה ברקע/);
    writeFileSync(go, '');
    await until(() => !!mail(db, 'lease-1'), 20_000);
    assert.equal(readFileSync(log, 'utf8'), 'one\none-end\n');
    assert.match(mail(db, 'lease-1')!.body, /קוד יציאה 5[\s\S]*lease-1\.log`[\s\S]*lease-1\.err`[\s\S]*begins\nends\nstderr:[\s\S]*broke$/);
  } finally { await close(); }
});

test('company-run that ends before its terminal: the output of each stream, the exit code, and no message', async () => {
  const { db, start, close } = await real();
  try {
    const one = start('ac-ceo', 'a-1', 'echo out; echo err >&2; exit 6', 600);
    assert.equal(await one.done, 6);
    assert.equal(one.out(), 'out\n');
    assert.match(one.err(), /(^|\n)err\n$/);
    await until(() => !db.prepare(`SELECT 1 FROM leases WHERE state != 'released'`).get());
    assert.equal(mail(db, 'lease-1'), undefined);
  } finally { await close(); }
});

test('company-run that is stopped stops the command that runs in a process of its own', async () => {
  const { env, db, start, log, hold, close } = await real();
  try {
    const one = start('ac-ceo', 'a-1', `echo $$; ${hold}`, 600);
    await until(() => existsSync(log) && /\d/.test(one.out()), 20_000);
    one.child.kill('SIGTERM');
    assert.equal(await one.done, 143);
    await until(() => { try { process.kill(Number(one.out()), 0); return false; } catch { return true; } }, 20_000);
    assert.equal(env.hq.leases.row(1)!.release_reason, 'released');
    assert.equal(mail(db, 'lease-1'), undefined);
  } finally { await close(); }
});

test('company-run: a lease of another identity is not found', async () => {
  const { env, a } = await setup();
  try {
    const r = await a({ class: 'build' });
    for (const op of ['attach', 'beat', 'finish']) {
      await assert.rejects(env.hq.leases.request({ op, lease: r.lease, identity: 'amit' }), (e: unknown) => e instanceof LeaseError && e.status === 404, op);
    }
    assert.equal(((await env.hq.leases.request({ op: 'attach', lease: r.lease, identity: 'ac-ceo' })) as any).class, 'build');
  } finally { await env.cleanup(); }
});

// ── the cpus the runs of a machine take together ───────────────────────────────────────────────────────────────

/** Memory for everything, so only the cpus decide: 8 of them here (helpers.ts). `ask` is another worker's company-run each time. */
async function cores(more: Parameters<typeof setup>[2] = {}) {
  const s = await setup('', 200_000, more);
  s.env.hq.scheduler.memInfo = () => ({ totalMb: 256_000, availableMb: 200_000 });
  let n = 0;
  const ask = async (cls: string, who = s.a) => { s.env.clock.t += 1; return who({ class: cls, run: `k${++n}` }); };
  const state = (r: { lease: string }) => s.env.hq.leases.row(Number(r.lease.slice(6)))!.state;
  return { ...s, ask, state };
}

test('cpus: three runs of 2 share the 6 of 8, the fourth waits whatever the CPU does now, and starts when one ends', async () => {
  const { env, ask, state, a } = await cores();
  try {
    env.hq.leases.cpuNow = () => ({ idlePct: 100, cpus: 8 });
    const three = [await ask('test-files'), await ask('test-files'), await ask('test-files')];
    assert.deepEqual(three.map((r) => r.status), ['granted', 'granted', 'granted']);
    const fourth = await ask('test-files');
    assert.equal(fourth.status, 'queued');
    assert.match(fourth.why, /הריצות שרצות תופסות 6 מתוך 6 הליבות שמוקצות לריצות/);
    assert.match(env.hq.leases.active().at(-1)!.waiting_for!, /test-files/);
    env.clock.t += 25 * 60_000;
    for (const r of three) await env.hq.leases.request({ op: 'attach', lease: r.lease });
    assert.equal((await a({ lease: fourth.lease })).status, 'queued', 'nothing starts because it waited long');
    await env.hq.leases.request({ op: 'finish', lease: three[1]!.lease, exit_code: 0 });
    assert.equal(state(fourth), 'granted', 'at once, with nobody asking again');
  } finally { await env.cleanup(); }
});

test('cpus: a build and a test run together; a build that waits is not overtaken; a p0 is first in line and does not go over', async () => {
  const { env, ask, state, a, c } = await cores();
  try {
    const build = await ask('build'); const t = await ask('test-files');
    assert.deepEqual([build.status, t.status], ['granted', 'granted']);
    const next = await ask('build'); const small = await ask('test-files'); const p0 = await ask('test-files', c);
    assert.deepEqual([next.status, small.status, p0.status], ['queued', 'queued', 'queued']);
    await a({ op: 'release', lease: t.lease });
    assert.deepEqual([state(p0), state(next), state(small)], ['granted', 'queued', 'queued']);
    await c({ op: 'release', lease: p0.lease });
    assert.deepEqual([state(next), state(small)], ['queued', 'queued'], '2 are free: the build waits for 4, and the small one behind it');
    await a({ op: 'release', lease: build.lease });
    assert.deepEqual([state(next), state(small)], ['granted', 'granted']);
  } finally { await env.cleanup(); }
});

test('cpus: a run that asks for more than the machine gives runs alone', async () => {
  const { env, ask, state, a } = await cores({ cpus: 1 });
  try {
    const t = await ask('test-files');
    const build = await ask('build');
    assert.deepEqual([t.status, build.status], ['granted', 'queued']);
    await a({ op: 'release', lease: t.lease });
    assert.equal(state(build), 'granted');
    assert.equal(env.hq.leases.row(Number(build.lease.slice(6)))!.cpu, 1, 'held to what there is');
    assert.equal((await ask('test-files')).status, 'queued');
  } finally { await env.cleanup(); }
});

test('cpus: how many is a setting of each server, and without one a share of what it has', async () => {
  const quota = async (more: Parameters<typeof setup>[2], cpus: number) => {
    const { env } = await cores(more);
    try { env.hq.scheduler.loadInfo = () => ({ load1: 0, cpus }); return env.hq.leases.cpuQuota('local'); } finally { await env.cleanup(); }
  };
  assert.deepEqual(await Promise.all([quota({}, 8), quota({}, 2), quota({}, 1), quota({}, 32)]), [6, 1, 1, 24]);
  assert.deepEqual(await Promise.all([quota({ cpuPct: 50 }, 8), quota({ cpus: 7, cpuPct: 50 }, 8)]), [4, 7]);
  const { env, ask } = await cores({ classes: [{ class: 'test-files', cpu: 3 }] });
  try {
    assert.deepEqual([(await ask('test-files')).status, (await ask('test-files')).status, (await ask('test-files')).status], ['granted', 'granted', 'queued']);
    const row = env.hq.leases.row(1)!; const was = DEFAULT_HEAVY.find((d) => d.class === 'test-files')!;
    assert.deepEqual([row.cpu, row.mem_mb], [3, parseSizeMb(was.mem)], 'what the setting does not say stays the engine\'s');
  } finally { await env.cleanup(); }
});

test('cpus: a node\'s come from its poll, or from its own setting', async () => {
  const { env } = await cores();
  try {
    const node = new RemoteNode({ name: 'n2', ssh: 'x@n2', projects: [], maxSlots: 2, maxLoad: 0.85, identityFile: null }, '/tmp/none');
    (env.hq.nodes.list as unknown[]).push(node);
    assert.equal(env.hq.leases.cpuQuota('n2'), null, 'not known: memory alone');
    node.exec = async () => 'MemTotal: 1024000 kB\nMemAvailable: 512000 kB\n6.5\n4\nac:\ncpu  100 0 100 800 0 0 0 0 0 0\n';
    await node.poll(0);
    assert.equal(env.hq.leases.cpuQuota('n2'), 3);
    env.hq.cfg.heavy.machines.n2 = { cpus: 2 };
    assert.equal(env.hq.leases.cpuQuota('n2'), 2);
    (env.hq.nodes.list as unknown[]).pop();
  } finally { await env.cleanup(); }
});

test('cpu meter: idle share over the last minute from /proc/stat, steal as busy, a counter that went back starts over', () => {
  assert.deepEqual(parseCpuStat('cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3'), { idle: 850, total: 1000 });
  assert.deepEqual(parseCpuStat('cpu  100 0 50 700 50 0 0 100 0 0'), { idle: 750, total: 1000 }, 'steal is in the total, not idle');
  assert.equal(parseCpuStat('nothing'), null);
  const m = new CpuMeter(60_000, 5_000);
  m.add(0, { idle: 0, total: 0 });
  assert.equal(m.idlePct(), null, 'one reading');
  m.add(2_000, { idle: 100, total: 200 });
  assert.equal(m.idlePct(), null, 'two seconds apart: too short to say');
  m.add(30_000, { idle: 1500, total: 3000 });
  assert.equal(m.idlePct(), 50, 'the oldest one at least 5s back');
  m.add(70_000, { idle: 1500, total: 7000 }); // a busy last 40s
  assert.equal(m.idlePct(), 20.6, 'the newest one a minute back, from 2s: 1400 of 6800');
  m.add(100_000, { idle: 1600, total: 9000 });
  assert.equal(m.idlePct(), 1.7, 'from 30s: 100 of 6000');
  m.add(110_000, { idle: 10, total: 20 }); // a reboot
  assert.equal(m.idlePct(), null);
});

test('cpu meter: a node\'s CPU comes from its poll', async () => {
  const node = new RemoteNode({ name: 'n2', ssh: 'x@n2', projects: [], maxSlots: 2, maxLoad: 0.85, identityFile: null }, '/tmp/none');
  let stat = 'cpu  100 0 100 800 0 0 0 0 0 0';
  node.exec = async () => `MemTotal: 1024000 kB\nMemAvailable: 512000 kB\n6.5\n8\nac:\n${stat}\n`;
  const first = await node.poll(0);
  assert.equal(first.load1, 6.5, 'the stat line does not shift load and cpus');
  assert.equal(first.cpus, 8);
  assert.equal(first.cpuIdlePct, null);
  stat = 'cpu  1000 0 1000 1000 0 0 0 0 0 0';
  assert.equal((await node.poll(30_000)).cpuIdlePct, 10, '200 idle of 2000');
});
