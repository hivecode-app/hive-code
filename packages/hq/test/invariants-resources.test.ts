// The unreserved-work invariants: one test per invariant. Task 2479:
// on 22/11 a shift ran a load test (`bash ./drain.sh`) with no lease, and hq-host sat at load 600 on 8 cpus for 16 minutes.
// The readings here are the reading script's own output; the machine is a fake that answers it and records the priority changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { makeEnv, type TestEnv } from './helpers.ts';
import type { Machine } from '../src/resources.ts';
import { CALM_MS, ESCALATE_MS, LOW_WEIGHT, SUSTAIN_MS } from '../src/unreserved-watch.ts';

const ORG = `
version: 1
owner: ran
owner_name: רן
owner_gender: male
manager: yoav
monitoring_lead: rotem
timezone: Asia/Bangkok
teams:
  - {id: management, kind: permanent, symbol: account_tree, lead: yoav, members: []}
identities:
  - id: yoav
    name: יואב
    title: מנהל החברה
    symbol: explore
    team: management
    reports_to: ran
    lifecycle: always-on
    resident: true
    automations:
      - {id: unreserved-watch, what: עבודה כבדה בלי הזמנה לפי צריכה, enabled: true}
  - {id: rotem, name: רותם, title: ניטור, symbol: monitor_heart, team: management, reports_to: yoav, lifecycle: dormant}
  - {id: eli, name: אלי, title: מפתח, symbol: build, team: management, reports_to: yoav, lifecycle: dormant}
`;

const SHIFTS = 'user.slice/user-1001.slice/user@1001.service/app.slice/app-shifts.slice';
const SHIFT = `${SHIFTS}/company-shift@eli-1.service`;
const SESSION = 'user.slice/user-1001.slice/session-77.scope';

interface Unit { path: string; memMb?: number; cores?: number; threads?: number; weight?: number; cmd?: string; cwd?: string }
/** The machine's load1 in a reading, on 8 cpus. */
let loadNow = 5;

/** A machine whose units use `cores` each between two readings; `exec` records every script that is not a reading. */
function fakeMachine(env: TestEnv, units: () => Unit[], name = 'local', fails: (script: string) => boolean = () => false) {
  const usec = new Map<string, number>();
  let last = env.clock.t;
  const execs: string[] = [];
  const machine: Machine = {
    name,
    run: async (s) => {
      if (s.includes('docker-ps')) return '##docker-ps\n##rc docker-ps 127\n##docker\n##rc docker 127\n';
      if (!s.includes('##rc')) { execs.push(s); if (fails(s)) throw new Error('Failed to connect to bus'); return ''; }
      const dt = env.clock.t - last;
      last = env.clock.t;
      const us = units();
      const cg = us.map((u) => {
        const v = (usec.get(u.path) ?? 1_000_000) + Math.round((u.cores ?? 0) * dt * 1000);
        usec.set(u.path, v);
        return [u.path, (u.memMb ?? 300) * 1024 ** 2, v, u.cmd ?? '', u.weight ?? '', u.cwd ?? ''].join('\t');
      });
      const th = us.filter((u) => u.threads).map((u) => `${u.path}\t${u.threads}`);
      return `##memory\nMemTotal: 24000000 kB\nMemAvailable: 12000000 kB\n${loadNow.toFixed(1)}\n8\n##rc memory 0\n##disk\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100 50 50 50% /\n##rc disk 0\n`
        + `##cgroups\n${cg.join('\n')}\n##rc cgroups 0\n##threads\n${th.join('\n')}\n##rc threads 0\n`;
    },
  };
  return { machine, execs };
}

async function setup(units: () => Unit[], org = ORG, fails?: (script: string) => boolean, machine = 'local') {
  loadNow = 5;
  const env = await makeEnv({ org, noStart: false });
  const { hq } = env;
  hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES ('eli-1', 'eli', 1, 'live', ?)`).run(env.clock.t);
  const fake = fakeMachine(env, units, machine, fails);
  hq.resources.machines = () => [fake.machine];
  hq.unreservedWatch.installed = true;
  const tick = async (ms: number) => { env.clock.t += ms; await hq.resources.sample(); await hq.unreservedWatch.sweep(); };
  const told = (to: string) => (hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = ? AND from_identity = 'hq' AND id LIKE 'unreserved-%' ORDER BY created_at`).all(to) as { body: string }[]).map((r) => r.body);
  await tick(0);
  return { env, hq, tick, told, execs: fake.execs };
}

/** Readings every 30 seconds, for `ms`. */
async function readFor(tick: (ms: number) => Promise<void>, ms: number) { for (let t = 0; t < ms; t += 30_000) await tick(30_000); }

test('a shift with no lease over 3 cores for a minute hears once; two minutes later its CPU weight goes down; five calm minutes, back', async () => {
  let cores = 4;
  const { env, hq, tick, told, execs } = await setup(() => [{ path: SHIFT, cores }]);
  let memory = 0;
  hq.memoryLimit.sweep = async () => { memory++; throw new Error('a failure here does not lose the weight to put back'); };
  await tick(30_000);
  await tick(30_000);
  assert.equal(told('eli').length, 0, 'half a minute over is not yet a minute');
  await tick(30_000);
  assert.equal(told('eli').length, 1);
  assert.match(told('eli')[0]!, /המשמרת שלך \(eli-1\).*4\.0 ליבות מעבד.*בלי הזמנה/);
  assert.match(told('eli')[0]!, /company-run --lease/);
  assert.equal(execs.length, 0, 'a warning first, nothing changed yet');
  await readFor(tick, ESCALATE_MS - 30_000);
  assert.equal(execs.length, 0);
  await tick(30_000);
  assert.equal(execs.length, 1);
  assert.match(execs[0]!, new RegExp(`systemctl --user set-property --runtime 'company-shift@eli-1\\.service' CPUWeight=${LOW_WEIGHT}`));
  assert.equal(told('eli').length, 2);
  assert.match(told('eli')[1]!, /hq הוריד.*CPUWeight=10.*ממשיכה לרוץ/);
  await readFor(tick, 2 * 60_000);
  assert.equal(execs.length, 1, 'no second lowering, no second warning');
  assert.equal(told('eli').length, 2);
  cores = 0.2;
  // the first reading under starts the calm: five minutes after it, not after the last one over
  await readFor(tick, CALM_MS);
  assert.equal(execs.length, 1, 'not calm long enough yet');
  await tick(30_000);
  assert.equal(execs.length, 2);
  assert.equal(memory, 2, 'systemd put the memory limits of the other shifts back each time: raised again at once');
  assert.match(execs[1]!, /systemctl --user set-property --runtime 'company-shift@eli-1\.service' CPUWeight=100$/, 'back to the default it had');
  assert.equal((env.hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_watch.%'`).get() as { n: number }).n, 0);
  await env.cleanup();
});

test('a shift under a lease on that machine hears nothing, whatever it uses', async () => {
  const { env, hq, tick, told, execs } = await setup(() => [{ path: SHIFT, cores: 6, threads: 400, memMb: 6000 }]);
  hq.store.db.prepare(`INSERT INTO leases (identity, shift, task, project, class, machine, note, priority, mem_mb, cpu, exclusive, timeout_ms, state, created_at, polled_at, granted_at)
    VALUES ('eli', 'eli-1', NULL, NULL, 'smoke', 'local', NULL, 2, 2048, 2, NULL, 900000, 'granted', ?, ?, ?)`).run(env.clock.t, env.clock.t, env.clock.t);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual(told('eli'), []);
  assert.deepEqual(execs, []);
  // A lease on another machine does not cover this one.
  hq.store.db.prepare(`UPDATE leases SET machine = 'ci-host'`).run();
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(told('eli').length, 1);
  await env.cleanup();
});

test('a shift that reserves after hq lowered it gets its weight back once; when the lease ends and the load goes on, a new incident', async () => {
  const { env, hq, tick, told, execs } = await setup(() => [{ path: SHIFT, cores: 4 }]);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 30_000);
  assert.equal(execs.length, 1);
  hq.store.db.prepare(`INSERT INTO leases (identity, shift, task, project, class, machine, note, priority, mem_mb, cpu, exclusive, timeout_ms, state, created_at, polled_at, granted_at)
    VALUES ('eli', 'eli-1', NULL, NULL, 'smoke', 'local', NULL, 2, 2048, 2, NULL, 900000, 'granted', ?, ?, ?)`).run(env.clock.t, env.clock.t, env.clock.t);
  await readFor(tick, 3 * 60_000);
  assert.equal(execs.length, 2, 'put back once, not on every reading');
  assert.match(execs[1]!, /CPUWeight=100$/);
  hq.store.db.prepare(`UPDATE leases SET state = 'released'`).run();
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(told('eli').length, 3, 'a new warning');
  await readFor(tick, ESCALATE_MS);
  assert.equal(execs.length, 3, 'and a new lowering');
  await env.cleanup();
});

test('many threads running on little CPU (the load test of 22/11) count as over', async () => {
  const { env, tick, told } = await setup(() => [{ path: SHIFT, cores: 1.2, threads: 300, memMb: 1700 }]);
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(told('eli').length, 1);
  assert.match(told('eli')[0]!, /300 תהליכונים שרצים בבת אחת \(על 8 ליבות\)/);
  await env.cleanup();
});

// Task 3608: 22/12, a load of 34 on 8 cpus from several runs together, none of them over 3 cores.
test('on a machine over its maxLoad, units over 1.5 cores each hear and give way; the same units on a free machine do not', async () => {
  const OTHERS = [SHIFT, `${SHIFTS}/company-shift@dana-1.service`, `${SHIFTS}/company-shift@tom-1.service`];
  const cores = [1.6, 2, 2.6];
  const run = async (load: number) => {
    const s = await setup(() => [...OTHERS.map((path, i) => ({ path, cores: cores[i]! })), { path: `${SHIFTS}/company-shift@small-1.service`, cores: 1.2 }]);
    for (const id of ['dana', 'tom', 'small']) {
      s.hq.store.db.prepare(`INSERT INTO identities (id, name, title, team, lifecycle, reports_to, updated_at) SELECT ?, ?, title, team, lifecycle, reports_to, updated_at FROM identities WHERE id = 'eli'`).run(id, id);
      s.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES (?, ?, 1, 'live', ?)`).run(`${id}-1`, id, s.env.clock.t);
    }
    loadNow = load;
    await readFor(s.tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
    return s;
  };
  const free = await run(12);
  for (const id of ['eli', 'dana', 'tom', 'small']) assert.deepEqual(free.told(id), [], `${id}: 12 on 8 cpus is maxLoad (1.5) itself, not over it`);
  assert.deepEqual(free.execs, []);
  await free.env.cleanup();

  const busy = await run(34);
  for (const id of ['eli', 'dana', 'tom']) {
    assert.equal(busy.told(id).length, 2, `${id}: a warning, and then the lower priority`);
    assert.match(busy.told(id)[0]!, /השרת עמוס עכשיו \(עומס 34\.0 על 8 ליבות\), ולכן הסף ירד מ-3 ליבות ל-1\.5/);
  }
  assert.deepEqual(busy.told('small'), [], '1.2 cores are under the lower limit too');
  assert.equal(busy.execs.length, 3);
  // The load is gone: under 3 cores is under the limit again, and the priority comes back.
  loadNow = 4;
  await readFor(busy.tick, CALM_MS + 30_000);
  assert.equal(busy.execs.length, 6);
  assert.equal(busy.execs.filter((e) => /CPUWeight=100$/.test(e)).length, 3);
  await busy.env.cleanup();
});

test('a node is loaded by its own maxLoad; a unit over 3 cores hears no word of a lower limit', async () => {
  let cores = 2;
  const { env, hq, tick, told } = await setup(() => [{ path: SHIFT, cores }], ORG, undefined, 'ci-host');
  hq.store.db.prepare(`UPDATE shifts SET machine = 'ci-host'`).run();
  loadNow = 9;
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.deepEqual(told('eli'), [], '9 on 8 cpus is under 1.5');
  hq.nodes.list.push({ def: { name: 'ci-host', maxLoad: 1 }, status: null } as unknown as (typeof hq.nodes.list)[number]);
  loadNow = NaN;
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.deepEqual(told('eli'), [], 'a load that was not read is not a loaded machine');
  loadNow = 9;
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(told('eli').length, 1, 'and over 1.0');
  cores = 0;
  await readFor(tick, CALM_MS + 30_000);
  cores = 4;
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(told('eli').length, 2);
  assert.doesNotMatch(told('eli')[1]!, /הסף ירד/);
  hq.nodes.list.pop();
  await env.cleanup();
});

test('memory alone: a message, and no priority change', async () => {
  const { env, tick, told, execs } = await setup(() => [{ path: SHIFT, cores: 0.5, memMb: 5000 }]);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.equal(told('eli').length, 1);
  assert.match(told('eli')[0]!, /4\.9GB זיכרון/);
  assert.doesNotMatch(told('eli')[0]!, /CPUWeight/, 'no promise of a change that will not come');
  assert.deepEqual(execs, []);
  await env.cleanup();
});

test('a scope from ssh: the task of the worktree it stands in hears; a scope nobody owns, the monitoring lead', async () => {
  let cwd = '/ ;; /home/owner/projects/small-apps/.worktrees/company-t2468 ;; ';
  let quiet = false;
  const { env, hq, tick, told, execs } = await setup(() => [quiet ? { path: SESSION, cores: 0, memMb: 1, cmd: 'sshd: ran@notty ;; ', cwd }
    : { path: SESSION, cores: 5, memMb: 20, cmd: 'sshd: ran@notty ;; bash -c API_KEY=s3cret flutter build apk ;; ', cwd }]);
  // the task's row only: its shift (eli-1) works on it
  hq.store.db.prepare(`INSERT INTO tasks (id, project, title, state, identity, created_at, updated_at) VALUES (2468, 'agent-company', 'APK', 'done', 'eli', 1, 1)`).run();
  hq.store.db.prepare(`UPDATE shifts SET task_id = 2468`).run();
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(told('eli').length, 1);
  assert.match(told('eli')[0]!, /session-77\.scope, שרץ בתיקייה של משימה 2468/);
  assert.match(told('eli')[0]!, /`bash`/);
  assert.doesNotMatch(told('eli')[0]!, /s3cret/);
  assert.match(told('eli')[0]!, /hq לא הפעיל את זה/);
  assert.doesNotMatch(told('eli')[0]!, /CPUWeight/);
  await readFor(tick, ESCALATE_MS + 60_000);
  assert.deepEqual(execs, [], 'hq did not start it: never slowed down');
  quiet = true;
  await readFor(tick, CALM_MS + 30_000);
  assert.deepEqual(execs, []);
  await env.cleanup();

  cwd = '/';
  const b = await setup(() => [{ path: 'user.slice/user-1002.slice/session-9.scope', cores: 5, cwd }]);
  await readFor(b.tick, SUSTAIN_MS + 30_000);
  assert.equal(b.told('rotem').length, 1);
  assert.match(b.told('rotem')[0]!, /session-9\.scope \(uid 1002\), שאף פרויקט לא רשום עליו/);
  await b.env.cleanup();

  // An ssh with a terminal is a person's (the owner logged in): not watched.
  const c = await setup(() => [{ path: 'user.slice/user-1001.slice/session-3.scope', cores: 6, cmd: 'sshd: ran@pts/0 ;; -bash ;; make -j8 ;; ' }]);
  await readFor(c.tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual(c.told('rotem'), []);
  assert.deepEqual(c.execs, []);
  await c.env.cleanup();
});

test('a worker\'s ssh on a machine where a shift elsewhere holds a lease is that lease\'s work: no message', async () => {
  // agent-company#650: `reserve` with machine laptop from hq-host, then `ssh laptop emulator …`. The ssh carries neither
  // company-run's scope nor its variables, so on the laptop the emulator stands in an ssh session.
  const LEASE = `INSERT INTO leases (identity, shift, task, project, class, machine, note, priority, mem_mb, cpu, exclusive, timeout_ms, state, created_at, polled_at, granted_at)
    VALUES ('eli', 'eli-1', NULL, NULL, 'smoke', ?, NULL, 2, 2048, 2, NULL, 900000, 'granted', ?, ?, ?)`;
  const { env, hq, tick, told, execs } = await setup(() => [{ path: SESSION, cores: 5, memMb: 3000, cmd: 'sshd: ran@notty ;; bash -c emulator -avd pixel ;; ' }], ORG, undefined, 'laptop');
  try {
  hq.store.db.prepare(LEASE).run('laptop', env.clock.t, env.clock.t, env.clock.t);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual(told('rotem'), []);
  assert.deepEqual(execs, []);
  // The lease ended and the emulator goes on: no lease, as before.
  hq.store.db.prepare(`UPDATE leases SET state = 'released'`).run();
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(told('rotem').length, 1);
  assert.match(told('rotem')[0]!, /session-77\.scope.*בלי הזמנה/s);
  } finally { await env.cleanup(); }

  // A lease held by a shift on that machine itself covers its own unit, not a stranger's ssh there.
  const b = await setup(() => [{ path: SESSION, cores: 5, cmd: 'sshd: ran@notty ;; make -j8 ;; ' }], ORG, undefined, 'laptop');
  try {
  b.hq.store.db.prepare(`UPDATE shifts SET machine = 'laptop'`).run();
  b.hq.store.db.prepare(LEASE).run('laptop', b.env.clock.t, b.env.clock.t, b.env.clock.t);
  await readFor(b.tick, SUSTAIN_MS + 30_000);
  assert.equal(b.told('rotem').length, 1);
  } finally { await b.env.cleanup(); }

  // A lease on another machine than this one does not cover it.
  const c = await setup(() => [{ path: SESSION, cores: 5, cmd: 'sshd: ran@notty ;; make -j8 ;; ' }], ORG, undefined, 'laptop');
  try {
  c.hq.store.db.prepare(LEASE).run('ci-host', c.env.clock.t, c.env.clock.t, c.env.clock.t);
  await readFor(c.tick, SUSTAIN_MS + 30_000);
  assert.equal(c.told('rotem').length, 1);
  } finally { await c.env.cleanup(); }
});

test('a reading that is missing moves no clock; a spike shorter than a minute is nothing', async () => {
  let cores = 4;
  const { env, hq, tick, told } = await setup(() => [{ path: SHIFT, cores }]);
  await tick(30_000);
  cores = 0.1;
  await tick(30_000);
  cores = 4;
  await tick(30_000);
  await tick(30_000);
  assert.equal(told('eli').length, 0, 'the minute starts again after a reading under');
  // The machine is not read: nothing is known, so nothing moves and nothing is dropped.
  const real = hq.resources.machines;
  hq.resources.machines = () => [{ name: 'local', run: null, why: 'down' }];
  env.clock.t += 5 * 60_000;
  await hq.resources.sample();
  await hq.unreservedWatch.sweep();
  assert.equal(told('eli').length, 0);
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_watch.%'`).get() as { n: number }).n, 1);
  hq.resources.machines = real;
  await env.cleanup();
});

test('a unit that gives way already is not watched: CI, docker, company-run, a weight at 20 or below', async () => {
  const { env, tick, told, execs } = await setup(() => [
    { path: 'ci.slice/ci-lumo.slice', cores: 6 },
    { path: 'system.slice/docker-0123456789abcdef.scope', cores: 6 },
    { path: `${SHIFTS.replace('/app-shifts.slice', '')}/company-run-lease-5.scope`, cores: 6 },
    { path: 'user.slice/user-1001.slice/run-u55.scope', cores: 6, weight: 20 },
  ]);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual(told('rotem'), []);
  assert.deepEqual(told('eli'), []);
  assert.deepEqual(execs, []);
  await env.cleanup();
});

test('off: no clock, and what hq lowered goes back', async () => {
  const { env, hq, tick, execs } = await setup(() => [{ path: SHIFT, cores: 4 }]);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 30_000);
  assert.equal(execs.length, 1);
  hq.store.setToggle('yoav/unreserved-watch', false);
  await tick(30_000);
  assert.equal(execs.length, 2);
  assert.match(execs[1]!, /CPUWeight=100$/);
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_watch.%'`).get() as { n: number }).n, 0);
  await env.cleanup();
});

test('a machine read by its node and by the witness under one name is read once', async () => {
  const env = await makeEnv({ org: ORG, noStart: false, cfg: { probeWitness: { ssh: 'root@ci-host', identityFile: null, name: 'ci-host' } } as never });
  const node = { def: { name: 'ci-host' }, status: { up: true }, exec: async () => 'node' };
  Object.defineProperty(env.hq.nodes, 'list', { value: [node] });
  const read = () => env.hq.resources.machines().filter((m) => m.name === 'ci-host');
  assert.equal(read().length, 1);
  assert.equal(await read()[0]!.run!('x', 1000), 'node', "the node's reading is the machine's");
  // The node down: the witness stands in.
  node.status.up = false;
  assert.equal(read().length, 1);
  assert.ok(read()[0]!.run, 'read by the witness');
  await env.cleanup();
});

test('a weight hq cannot put back is tried again, and after three failures the owner and the monitoring lead hear how', async () => {
  let cores = 4;
  const { env, hq, tick, told, execs } = await setup(() => [{ path: SHIFT, cores }], ORG, (script) => /CPUWeight=100$/.test(script));
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 30_000);
  assert.equal(execs.length, 1);
  cores = 0;
  await readFor(tick, CALM_MS + 30_000);
  assert.equal(execs.length, 2, 'the first try');
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_watch.%'`).get() as { n: number }).n, 1, 'kept for the next try');
  await tick(30_000);
  await tick(30_000);
  assert.equal(execs.length, 4);
  assert.equal(told('eli').length, 3);
  assert.match(told('eli')[2]!, /לא הצלחתי להחזיר.*CPUWeight=10/s);
  assert.match(told('eli')[2]!, /systemctl --user set-property --runtime 'company-shift@eli-1\.service' CPUWeight=/);
  assert.equal(told('rotem').length, 1);
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_watch.%'`).get() as { n: number }).n, 0);
  await tick(30_000);
  assert.equal(execs.length, 4, 'given up: no fourth try');
  await env.cleanup();
});

test('a shift this hq does not know, or an hq that is not the installed one, is never slowed down', async () => {
  const a = await setup(() => [{ path: `${SHIFTS}/company-shift@other-1.service`, cores: 6 }]);
  await readFor(a.tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual([a.execs, a.told('rotem')], [[], []]);
  await a.env.cleanup();
  const b = await setup(() => [{ path: SHIFT, cores: 6 }]);
  b.hq.unreservedWatch.installed = false;
  await readFor(b.tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual([b.execs, b.told('eli')], [[], []]);
  await b.env.cleanup();
});

test('a lowering that failed may still have changed the weight: it is put back when the shift is calm', async () => {
  let cores = 4;
  const { env, tick, execs } = await setup(() => [{ path: SHIFT, cores }], ORG, (script) => /CPUWeight=10;/.test(script));
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 30_000);
  cores = 0;
  await readFor(tick, CALM_MS + 30_000);
  assert.equal(execs.length, 2);
  assert.match(execs[1]!, /CPUWeight=100$/);
  await env.cleanup();
});
