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
import { CALM_MS, ESCALATE_MS, LEFTOVER_MS, LOW_WEIGHT, SUSTAIN_MS } from '../src/unreserved-watch.ts';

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

/** Task 2588: a running container as `docker ps` / `docker stats` show it; labels as company-run's docker puts them. */
interface Ctr { id: string; name: string; lease?: string; task?: number; identity?: string; labels?: string; mounts?: string; memMb?: number }
let dockerNow: (() => Ctr[] | null) | null = null;

/** The docker part of a reading: null = docker did not answer; no containers callback = docker not installed. */
function dockerOut(): string {
  const cs = dockerNow?.();
  if (!dockerNow) return '##docker-ps\n##rc docker-ps 127\n##docker\n##rc docker 127\n';
  if (!cs) return '##docker-ps\n##rc docker-ps 124\n##docker\n##rc docker 124\n';
  const ps = cs.map((c) => [c.id.padEnd(64, '0'), '', c.lease ?? '', c.task ?? '', c.identity ?? '', c.labels ?? '', c.mounts ?? ''].join('\t'));
  const st = cs.map((c) => [c.id.slice(0, 12), c.name, `${c.memMb ?? 500}MiB / 23GiB`, '12.50%'].join('\t'));
  return `##docker-ps\n${ps.join('\n')}\n##rc docker-ps 0\n##docker\n${st.join('\n')}\n##rc docker 0\n`;
}


/** A machine whose units use `cores` each between two readings; `exec` records every script that is not a reading. */
function fakeMachine(env: TestEnv, units: () => Unit[], name = 'local', fails: (script: string) => boolean = () => false) {
  const usec = new Map<string, number>();
  let last = env.clock.t;
  const execs: string[] = [];
  const machine: Machine = {
    name,
    run: async (s) => {
      if (s.includes('docker-ps')) return dockerOut();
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

async function setup(units: () => Unit[], org = ORG, fails?: (script: string) => boolean, machine = 'local', containers?: () => Ctr[] | null) {
  dockerNow = containers ?? null;
  loadNow = 5;
  const env = await makeEnv({ org, noStart: false });
  const { hq } = env;
  hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES ('eli-1', 'eli', 1, 'live', ?)`).run(env.clock.t);
  const fake = fakeMachine(env, units, machine, fails);
  hq.resources.machines = () => [fake.machine];
  hq.unreservedWatch.installed = true;
  const tick = async (ms: number) => { env.clock.t += ms; await hq.resources.sample(); await hq.unreservedWatch.sweep(); };
  const told = (to: string) => (hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = ? AND from_identity = 'hq' AND id LIKE 'unreserved-%' ORDER BY created_at`).all(to) as { body: string }[]).map((r) => r.body);
  /** What the watch noted about someone, silently: its events. */
  const noted = (who: string) => (hq.store.db.prepare(`SELECT type, data FROM events WHERE identity = ? AND type IN ('unreserved.warn', 'unreserved.lowered') ORDER BY seq`).all(who) as { type: string; data: string }[]).map((r) => `${r.type} ${r.data}`);
  await tick(0);
  return { env, hq, tick, told, noted, execs: fake.execs };
}

/** Readings every 30 seconds, for `ms`. */
async function readFor(tick: (ms: number) => Promise<void>, ms: number) { for (let t = 0; t < ms; t += 30_000) await tick(30_000); }

test('a shift with no lease over 3 cores for a minute is noted, and hears nothing; two minutes later its CPU weight goes down; five calm minutes, back', async () => {
  let cores = 4;
  const { env, hq, tick, noted, told, execs } = await setup(() => [{ path: SHIFT, cores }]);
  let memory = 0;
  hq.memoryLimit.sweep = async () => { memory++; throw new Error('a failure here does not lose the weight to put back'); };
  await tick(30_000);
  await tick(30_000);
  assert.equal(noted('eli').length, 0, 'half a minute over is not yet a minute');
  await tick(30_000);
  assert.equal(noted('eli').length, 1);
  assert.match(noted('eli')[0]!, /4\.0 ליבות מעבד.*המשמרת eli-1/);
  assert.equal(execs.length, 0, 'noted first, nothing changed yet');
  await readFor(tick, ESCALATE_MS - 30_000);
  assert.equal(execs.length, 0);
  await tick(30_000);
  assert.equal(execs.length, 1);
  assert.match(execs[0]!, new RegExp(`systemctl --user set-property --runtime 'company-shift@eli-1\\.service' CPUWeight=${LOW_WEIGHT}`));
  assert.equal(noted('eli').length, 2);
  assert.match(noted('eli')[1]!, /unreserved\.lowered/);
  await readFor(tick, 2 * 60_000);
  assert.equal(execs.length, 1, 'no second lowering, no second warning');
  assert.equal(noted('eli').length, 2);
  cores = 0.2;
  // the first reading under starts the calm: five minutes after it, not after the last one over
  await readFor(tick, CALM_MS);
  assert.equal(execs.length, 1, 'not calm long enough yet');
  await tick(30_000);
  assert.equal(execs.length, 2);
  assert.equal(memory, 2, 'systemd put the memory limits of the other shifts back each time: raised again at once');
  assert.match(execs[1]!, /systemctl --user set-property --runtime 'company-shift@eli-1\.service' CPUWeight=100$/, 'back to the default it had');
  assert.equal((env.hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_watch.%'`).get() as { n: number }).n, 0);
  assert.deepEqual(told('eli'), [], 'all of it silently');
  await env.cleanup();
});

test('a shift under a lease on that machine hears nothing, whatever it uses', async () => {
  const { env, hq, tick, noted, execs } = await setup(() => [{ path: SHIFT, cores: 6, threads: 400, memMb: 6000 }]);
  hq.store.db.prepare(`INSERT INTO leases (identity, shift, task, project, class, machine, note, priority, mem_mb, cpu, exclusive, timeout_ms, state, created_at, polled_at, granted_at)
    VALUES ('eli', 'eli-1', NULL, NULL, 'smoke', 'local', NULL, 2, 2048, 2, NULL, 900000, 'granted', ?, ?, ?)`).run(env.clock.t, env.clock.t, env.clock.t);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual(noted('eli'), []);
  assert.deepEqual(execs, []);
  // A lease on another machine does not cover this one.
  hq.store.db.prepare(`UPDATE leases SET machine = 'ci-host'`).run();
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(noted('eli').length, 1);
  await env.cleanup();
});

test('a shift that reserves after hq lowered it gets its weight back once; when the lease ends and the load goes on, a new incident', async () => {
  const { env, hq, tick, noted, execs } = await setup(() => [{ path: SHIFT, cores: 4 }]);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 30_000);
  assert.equal(execs.length, 1);
  hq.store.db.prepare(`INSERT INTO leases (identity, shift, task, project, class, machine, note, priority, mem_mb, cpu, exclusive, timeout_ms, state, created_at, polled_at, granted_at)
    VALUES ('eli', 'eli-1', NULL, NULL, 'smoke', 'local', NULL, 2, 2048, 2, NULL, 900000, 'granted', ?, ?, ?)`).run(env.clock.t, env.clock.t, env.clock.t);
  await readFor(tick, 3 * 60_000);
  assert.equal(execs.length, 2, 'put back once, not on every reading');
  assert.match(execs[1]!, /CPUWeight=100$/);
  hq.store.db.prepare(`UPDATE leases SET state = 'released'`).run();
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(noted('eli').length, 3, 'a new warning');
  await readFor(tick, ESCALATE_MS);
  assert.equal(execs.length, 3, 'and a new lowering');
  await env.cleanup();
});

test('many threads running on little CPU (the load test of 22/11) count as over', async () => {
  const { env, tick, noted } = await setup(() => [{ path: SHIFT, cores: 1.2, threads: 300, memMb: 1700 }]);
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(noted('eli').length, 1);
  assert.match(noted('eli')[0]!, /300 תהליכונים שרצים בבת אחת \(על 8 ליבות\)/);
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
  for (const id of ['eli', 'dana', 'tom', 'small']) assert.deepEqual(free.noted(id), [], `${id}: 12 on 8 cpus is maxLoad (1.5) itself, not over it`);
  assert.deepEqual(free.execs, []);
  await free.env.cleanup();

  const busy = await run(34);
  for (const id of ['eli', 'dana', 'tom']) {
    assert.equal(busy.noted(id).length, 2, `${id}: a warning, and then the lower priority`);
    assert.match(busy.noted(id)[0]!, /"loaded":"34\.0 על 8 ליבות"/);
  }
  assert.deepEqual(busy.noted('small'), [], '1.2 cores are under the lower limit too');
  assert.equal(busy.execs.length, 3);
  // The load is gone: under 3 cores is under the limit again, and the priority comes back.
  loadNow = 4;
  await readFor(busy.tick, CALM_MS + 30_000);
  assert.equal(busy.execs.length, 6);
  assert.equal(busy.execs.filter((e) => /CPUWeight=100$/.test(e)).length, 3);
  await busy.env.cleanup();
});

test('a node is loaded by its own maxLoad; a unit over 3 cores is over the usual limit', async () => {
  let cores = 2;
  const { env, hq, tick, noted } = await setup(() => [{ path: SHIFT, cores }], ORG, undefined, 'ci-host');
  hq.store.db.prepare(`UPDATE shifts SET machine = 'ci-host'`).run();
  loadNow = 9;
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.deepEqual(noted('eli'), [], '9 on 8 cpus is under 1.5');
  hq.nodes.list.push({ def: { name: 'ci-host', maxLoad: 1 }, status: null } as unknown as (typeof hq.nodes.list)[number]);
  loadNow = NaN;
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.deepEqual(noted('eli'), [], 'a load that was not read is not a loaded machine');
  loadNow = 9;
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(noted('eli').length, 1, 'and over 1.0');
  cores = 0;
  await readFor(tick, CALM_MS + 30_000);
  cores = 4;
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(noted('eli').length, 2);
  assert.doesNotMatch(noted('eli')[1]!, /loaded/);
  hq.nodes.list.pop();
  await env.cleanup();
});

test('memory alone: noted, and no priority change', async () => {
  const { env, tick, noted, execs } = await setup(() => [{ path: SHIFT, cores: 0.5, memMb: 5000 }]);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.equal(noted('eli').length, 1);
  assert.match(noted('eli')[0]!, /4\.9GB זיכרון/);
  assert.deepEqual(execs, []);
  await env.cleanup();
});

test('a scope from ssh: the task of the worktree it stands in hears; a scope nobody owns, the monitoring lead', async () => {
  let cwd = '/ ;; /home/owner/projects/small-apps/.worktrees/company-t2468 ;; ';
  let quiet = false;
  const { env, hq, tick, noted, execs } = await setup(() => [quiet ? { path: SESSION, cores: 0, memMb: 1, cmd: 'sshd: ran@notty ;; ', cwd }
    : { path: SESSION, cores: 5, memMb: 20, cmd: 'sshd: ran@notty ;; bash -c API_KEY=s3cret flutter build apk ;; ', cwd }]);
  // the task's row only: its shift (eli-1) works on it
  hq.store.db.prepare(`INSERT INTO tasks (id, project, title, state, identity, created_at, updated_at) VALUES (2468, 'agent-company', 'APK', 'done', 'eli', 1, 1)`).run();
  hq.store.db.prepare(`UPDATE shifts SET task_id = 2468`).run();
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(noted('eli').length, 1);
  assert.match(noted('eli')[0]!, /session-77\.scope, שרץ בתיקייה של משימה 2468/);
  assert.doesNotMatch(noted('eli')[0]!, /s3cret/);
  await readFor(tick, ESCALATE_MS + 60_000);
  assert.deepEqual(execs, [], 'hq did not start it: never slowed down');
  quiet = true;
  await readFor(tick, CALM_MS + 30_000);
  assert.deepEqual(execs, []);
  await env.cleanup();

  cwd = '/';
  const b = await setup(() => [{ path: 'user.slice/user-1002.slice/session-9.scope', cores: 5, cwd }]);
  await readFor(b.tick, SUSTAIN_MS + 30_000);
  assert.equal(b.noted('rotem').length, 1);
  assert.match(b.noted('rotem')[0]!, /session-9\.scope \(uid 1002\), שאף פרויקט לא רשום עליו/);
  await b.env.cleanup();

  // An ssh with a terminal is a person's (the owner logged in): not watched.
  const c = await setup(() => [{ path: 'user.slice/user-1001.slice/session-3.scope', cores: 6, cmd: 'sshd: ran@pts/0 ;; -bash ;; make -j8 ;; ' }]);
  await readFor(c.tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual(c.noted('rotem'), []);
  assert.deepEqual(c.execs, []);
  await c.env.cleanup();
});

test('a worker\'s ssh on a machine where a shift elsewhere holds a lease is that lease\'s work: no message', async () => {
  // agent-company#650: `reserve` with machine laptop from hq-host, then `ssh laptop emulator …`. The ssh carries neither
  // company-run's scope nor its variables, so on the laptop the emulator stands in an ssh session.
  const LEASE = `INSERT INTO leases (identity, shift, task, project, class, machine, note, priority, mem_mb, cpu, exclusive, timeout_ms, state, created_at, polled_at, granted_at)
    VALUES ('eli', 'eli-1', NULL, NULL, 'smoke', ?, NULL, 2, 2048, 2, NULL, 900000, 'granted', ?, ?, ?)`;
  const { env, hq, tick, noted, execs } = await setup(() => [{ path: SESSION, cores: 5, memMb: 3000, cmd: 'sshd: ran@notty ;; bash -c emulator -avd pixel ;; ' }], ORG, undefined, 'laptop');
  try {
  hq.store.db.prepare(LEASE).run('laptop', env.clock.t, env.clock.t, env.clock.t);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual(noted('rotem'), []);
  assert.deepEqual(execs, []);
  // The lease ended and the emulator goes on: no lease, as before.
  hq.store.db.prepare(`UPDATE leases SET state = 'released'`).run();
  await readFor(tick, SUSTAIN_MS + 30_000);
  assert.equal(noted('rotem').length, 1);
  assert.match(noted('rotem')[0]!, /session-77\.scope/);
  } finally { await env.cleanup(); }

  // A lease held by a shift on that machine itself covers its own unit, not a stranger's ssh there.
  const b = await setup(() => [{ path: SESSION, cores: 5, cmd: 'sshd: ran@notty ;; make -j8 ;; ' }], ORG, undefined, 'laptop');
  try {
  b.hq.store.db.prepare(`UPDATE shifts SET machine = 'laptop'`).run();
  b.hq.store.db.prepare(LEASE).run('laptop', b.env.clock.t, b.env.clock.t, b.env.clock.t);
  await readFor(b.tick, SUSTAIN_MS + 30_000);
  assert.equal(b.noted('rotem').length, 1);
  } finally { await b.env.cleanup(); }

  // A lease on another machine than this one does not cover it.
  const c = await setup(() => [{ path: SESSION, cores: 5, cmd: 'sshd: ran@notty ;; make -j8 ;; ' }], ORG, undefined, 'laptop');
  try {
  c.hq.store.db.prepare(LEASE).run('ci-host', c.env.clock.t, c.env.clock.t, c.env.clock.t);
  await readFor(c.tick, SUSTAIN_MS + 30_000);
  assert.equal(c.noted('rotem').length, 1);
  } finally { await c.env.cleanup(); }
});

test('a reading that is missing moves no clock; a spike shorter than a minute is nothing', async () => {
  let cores = 4;
  const { env, hq, tick, noted } = await setup(() => [{ path: SHIFT, cores }]);
  await tick(30_000);
  cores = 0.1;
  await tick(30_000);
  cores = 4;
  await tick(30_000);
  await tick(30_000);
  assert.equal(noted('eli').length, 0, 'the minute starts again after a reading under');
  // The machine is not read: nothing is known, so nothing moves and nothing is dropped.
  const real = hq.resources.machines;
  hq.resources.machines = () => [{ name: 'local', run: null, why: 'down' }];
  env.clock.t += 5 * 60_000;
  await hq.resources.sample();
  await hq.unreservedWatch.sweep();
  assert.equal(noted('eli').length, 0);
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_watch.%'`).get() as { n: number }).n, 1);
  hq.resources.machines = real;
  await env.cleanup();
});

test('a unit that gives way already is not watched: CI, docker, company-run, a weight at 20 or below', async () => {
  const { env, tick, noted, execs } = await setup(() => [
    { path: 'ci.slice/ci-lumo.slice', cores: 6 },
    { path: 'system.slice/docker-0123456789abcdef.scope', cores: 6 },
    { path: `${SHIFTS.replace('/app-shifts.slice', '')}/company-run-lease-5.scope`, cores: 6 },
    { path: 'user.slice/user-1001.slice/run-u55.scope', cores: 6, weight: 20 },
  ]);
  await readFor(tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual(noted('rotem'), []);
  assert.deepEqual(noted('eli'), []);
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

test('a weight hq cannot put back is tried again, and after three failures the monitoring lead hears how', async () => {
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
  assert.equal(told('eli').length, 0);
  assert.match(told('rotem')[0]!, /לא הצלחתי להחזיר.*CPUWeight=10/s);
  assert.match(told('rotem')[0]!, /systemctl --user set-property --runtime 'company-shift@eli-1\.service' CPUWeight=/);
  assert.equal(told('rotem').length, 1);
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_watch.%'`).get() as { n: number }).n, 0);
  await tick(30_000);
  assert.equal(execs.length, 4, 'given up: no fourth try');
  await env.cleanup();
});

test('a shift this hq does not know, or an hq that is not the installed one, is never slowed down', async () => {
  const a = await setup(() => [{ path: `${SHIFTS}/company-shift@other-1.service`, cores: 6 }]);
  await readFor(a.tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual([a.execs, a.noted('rotem')], [[], []]);
  await a.env.cleanup();
  const b = await setup(() => [{ path: SHIFT, cores: 6 }]);
  b.hq.unreservedWatch.installed = false;
  await readFor(b.tick, SUSTAIN_MS + ESCALATE_MS + 60_000);
  assert.deepEqual([b.execs, b.noted('eli')], [[], []]);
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

// ── Containers after the lease (task 2588) ────────────────────────────────────────────────────────────────────────────

/** A lease row of eli on a machine; returns its number. */
function lease(hq: TestEnv['hq'], at: number, o: { machine?: string; state?: string; task?: number | null; identity?: string } = {}): number {
  const r = hq.store.db.prepare(`INSERT INTO leases (identity, shift, task, project, class, machine, note, priority, mem_mb, cpu, exclusive, timeout_ms, state, created_at, polled_at, granted_at, released_at, release_reason)
    VALUES (?, 'eli-1', ?, NULL, 'docker', ?, NULL, 2, 2048, 2, NULL, 900000, ?, ?, ?, ?, ?, ?)`).run(o.identity ?? 'eli', o.task ?? null, o.machine ?? 'local', o.state ?? 'released', at, at, at,
    (o.state ?? 'released') === 'released' ? at : null, (o.state ?? 'released') === 'released' ? 'exited' : null);
  return Number(r.lastInsertRowid);
}

test('a container whose lease ended is told once, after five minutes, to whoever started it; nothing is stopped', async () => {
  let ctrs: Ctr[] = [];
  const { env, hq, tick, told, execs } = await setup(() => [], ORG, undefined, 'ci-host', () => ctrs);
  const n = lease(hq, env.clock.t, { machine: 'ci-host' });
  ctrs = [{ id: 'acf87fa957a5', name: 'chaos-s3', lease: `lease-${n}`, identity: 'eli', memMb: 900 },
    { id: '02f0ffc4fb64', name: 'chaos-k3s-c', lease: `lease-${n}`, identity: 'eli' }];
  await readFor(tick, LEFTOVER_MS - 30_000);
  assert.deepEqual(told('eli'), [], 'a docker rm right after the run is not a leftover');
  await readFor(tick, 60_000);
  assert.equal(told('eli').length, 1, 'one message for both');
  assert.match(told('eli')[0]!, /2 קונטיינרים רצים ב-ci-host בלי ריצה פעילה/);
  assert.match(told('eli')[0]!, new RegExp(`chaos-s3.*ההזמנה lease-${n} הסתיימה לפני \\d+ דקות.*900MB`));
  assert.match(told('eli')[0]!, /chaos-k3s-c/);
  assert.match(told('eli')[0]!, /docker rm -f/);
  assert.match(told('eli')[0]!, /\(ב-ci-host\)/);
  await readFor(tick, 30 * 60_000);
  assert.equal(told('eli').length, 1, 'once per container');
  assert.deepEqual(execs, [], 'hq stops no container');
  // gone: the incident is over, and nothing is left behind
  ctrs = [];
  await tick(30_000);
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_ctr.%'`).get() as { n: number }).n, 0);
  await env.cleanup();
});

test('a container under its lease, or under another lease its task holds on that machine, is not told', async () => {
  let ctrs: Ctr[] = [];
  const { env, hq, tick, told } = await setup(() => [], ORG, undefined, 'local', () => ctrs);
  hq.store.db.prepare(`INSERT INTO tasks (id, project, title, state, identity, created_at, updated_at) VALUES (2587, 'agent-company', 'chaos', 'running', 'eli', 1, 1)`).run();
  const live = lease(hq, env.clock.t, { state: 'granted', task: 2587 });
  const ended = lease(hq, env.clock.t, { task: 2587 });
  ctrs = [{ id: 'aaaaaaaaaaaa', name: 'k3s-under', lease: `lease-${live}` }, { id: 'bbbbbbbbbbbb', name: 'k3s-before', lease: `lease-${ended}`, task: 2587 }];
  await readFor(tick, LEFTOVER_MS + 60_000);
  assert.deepEqual(told('eli'), [], 'the task reserved again: its old container is covered by the new lease');
  // its lease ends; one the task holds on another machine does not cover it
  hq.store.db.prepare(`UPDATE leases SET state = 'released', released_at = ?, release_reason = 'exited' WHERE id = ?`).run(env.clock.t, live);
  lease(hq, env.clock.t, { state: 'granted', task: 2587, machine: 'ci-host' });
  await readFor(tick, LEFTOVER_MS + 30_000);
  assert.equal(told('eli').length, 1);
  assert.match(told('eli')[0]!, /k3s-under/);
  assert.match(told('eli')[0]!, /k3s-before.*\(משימה 2587\)/);
  await env.cleanup();
});

test('a container with no label from a task (its compose dir or another label, a mount, its name) is that task\'s; a closed task\'s goes to its project lead; one with no trace is nobody\'s', async () => {
  let ctrs: Ctr[] = [];
  const { env, hq, tick, told } = await setup(() => [], ORG, undefined, 'local', () => ctrs);
  hq.store.db.prepare(`INSERT INTO identities (id, name, team_kind, project, lifecycle, updated_at) VALUES ('dana', 'דנה', 'project', 'lumo', 'lead', 1)`).run();
  hq.store.db.prepare(`INSERT INTO tasks (id, project, title, state, identity, created_at, updated_at) VALUES (2256, 'lumo', 'spike', 'done', 'lumo-t2256', 1, 1), (2220, 'lumo', 'redroid', 'running', 'eli', 1, 1),
    (2587, 'lumo', 'chaos', 'running', 'eli', 1, 1)`).run();
  ctrs = [
    { id: '59f82162b730', name: 'lumo-company-t2256-tinode-1', labels: 'com.docker.compose.project=lumo-company-t2256,com.docker.compose.project.working_dir=/home/owner/new-lumo-application/.worktrees/company-t2256/spike' },
    { id: '6a29cf630d1d', name: 't2220-redroid', mounts: 't2220-data11' },
    // the incident of 25/11: started outside company-run, the project's own label names the worktree (no slash after it)
    { id: '43e8c6d1b8bb', name: 'chaos-k3s-a', labels: 'org.opencontainers.image.title=k3s,lumo.tree=/home/owner/new-lumo-application/.worktrees/company-t2587,a=b' },
    { id: '7656ef5d9518', name: 'puzzle-dev-opponent-1', labels: 'com.docker.compose.project.working_dir=/home/owner/puzzle-dev/deploy/dev' },
    { id: '1234567890ab', name: 'gone-t9999' },
  ];
  await readFor(tick, LEFTOVER_MS + 30_000);
  assert.equal(told('dana').length, 1);
  assert.match(told('dana')[0]!, /קונטיינר רץ.*\n- `lumo-company-t2256-tinode-1`.*בלי הזמנה, מהתיקייה של משימה 2256/);
  assert.equal(told('eli').length, 1, 'one message for both of eli\'s tasks');
  assert.match(told('eli')[0]!, /`t2220-redroid`.*בשם של משימה 2220/);
  assert.match(told('eli')[0]!, /`chaos-k3s-a`.*בלי הזמנה, מהתיקייה של משימה 2587/);
  assert.ok(![...told('dana'), ...told('eli'), ...told('rotem')].some((b) => /puzzle|gone-t9999/.test(b)), 'no trace of a task, or a task hq does not know: nobody\'s');
  await env.cleanup();
});

test('a standing service of a charter is not left over, counts as its project\'s, and the picture says whether it runs', async () => {
  let ctrs: Ctr[] | null = [];
  const org = `${ORG}projects:\n  - {id: demo, name: הדמו}\n`;
  const { env, hq, tick, told } = await setup(() => [], org, undefined, 'local', () => ctrs);
  // named by the machine's host name, as a charter writes it (`machine: hq-host`), and by default the charter's machine
  writeFileSync(join(hq.cfg.companyDir, 'projects', 'demo.md'), `---\nproject: demo\nstatus: active\nmachine: ${hostname()}\nservices:\n`
    + `  - {name: sim, port: 5820, what: הסימולטור}\n  - {name: down, what: שירות שלא רץ}\n  - {name: elsewhere, machine: ci-host, what: במכונה אחרת}\n---\n`);
  const n = lease(hq, env.clock.t);
  ctrs = [{ id: 'dddddddddddd', name: 'sim', lease: `lease-${n}`, memMb: 300 }, { id: 'eeeeeeeeeeee', name: 'elsewhere', lease: `lease-${n}` },
    { id: 'ffffffffffff', name: 'left', lease: `lease-${n}` }];
  await readFor(tick, LEFTOVER_MS + 30_000);
  assert.equal(told('eli').length, 1);
  assert.match(told('eli')[0]!, /`elsewhere`/, 'a service of another machine is not this one\'s');
  assert.match(told('eli')[0]!, /`left`/);
  assert.match(told('eli')[0]!, /`services:` באמנה/, 'the alert says how to declare one kept on purpose');
  assert.doesNotMatch(told('eli')[0]!, /`sim`/, 'the standing service is not left over, though its lease ended');
  const m = hq.resources.view().machines.find((x) => x.name === 'local')!;
  assert.deepEqual(m.services.map((x) => [x.name, x.running, x.mem_mb]), [['sim', true, 300], ['down', false, null]]);
  assert.ok(m.holders.some((h) => h.project === 'demo' && h.mem_mb === 300), 'its memory is its project\'s');
  assert.ok(!m.unidentified.some((u) => u.name === 'sim'));
  assert.match(hq.resources.text(), /שירות קבוע · sim של הדמו, פורט 5820 \(הסימולטור\): רץ, 0\.3GB/);
  assert.match(hq.resources.text(), /שירות קבוע · down של הדמו \(שירות שלא רץ\): לא רץ/);
  ctrs = null; // docker did not answer: whether it runs is not known, never "down"
  await tick(30_000);
  assert.deepEqual(hq.resources.view().machines.find((x) => x.name === 'local')!.services.map((x) => x.running), [null, null]);
  assert.match(hq.resources.text(), /sim של הדמו.*: לא נמדד/);
  await env.cleanup();
});

test('docker not read moves no container clock; off keeps none', async () => {
  let ctrs: Ctr[] | null = [];
  const { env, hq, tick, told } = await setup(() => [], ORG, undefined, 'local', () => ctrs);
  const n = lease(hq, env.clock.t);
  ctrs = [{ id: 'cccccccccccc', name: 'left', lease: `lease-${n}` }];
  await readFor(tick, LEFTOVER_MS - 60_000);
  ctrs = null; // docker stopped answering: the clock stays, the incident stays
  await readFor(tick, 10 * 60_000);
  assert.deepEqual(told('eli'), []);
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_ctr.%'`).get() as { n: number }).n, 1);
  ctrs = [{ id: 'cccccccccccc', name: 'left', lease: `lease-${n}` }];
  await readFor(tick, 60_000);
  assert.equal(told('eli').length, 1);
  hq.store.setToggle('yoav/unreserved-watch', false);
  await tick(30_000);
  assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM meta WHERE key LIKE 'unreserved_ctr.%'`).get() as { n: number }).n, 0);
  await env.cleanup();
});
