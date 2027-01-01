// The long-lease invariants: one test per invariant.
// Task 2482: a lease stopped at its class's 30 minutes, and in small-apps a board made of rounds of `claude -p` takes longer,
// so it ran with no lease at all. A worker now asks how long, and a lease that still runs is renewed up to an upper ceiling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until } from './helpers.ts';
import { DEFAULT_HEAVY } from '../src/heavy.ts';

const CHARTER = `---
project: agent-company
status: active
machine: hq-host
checkouts: []
heavy:
  - class: board-gen
    mem: 2GB
    cpu: 1
    timeout: 60m
    max_minutes: 180
  - class: long-gen
    mem: 1GB
    cpu: 1
    timeout: 90m
    max_minutes: 240
  - class: plain-gen
    mem: 1GB
    cpu: 1
    timeout: 20m
---
`;

async function setup() {
  const env = await makeEnv({
    noStart: true, projects: { 'agent-company': CHARTER },
    cfg: { heavy: { classes: DEFAULT_HEAVY, budgetPct: 65, machines: { local: { memMb: 10_000 } }, liveSharePct: 50 } },
  });
  await env.hq.start({ listen: false, timers: false });
  const db = env.hq.store.db;
  for (const [identity, shift] of [['ac-ceo', 'a-1'], ['amit', 'b-1']] as const) {
    const t = env.hq.scheduler.addTask({ title: `משימה ${identity}`, project: 'agent-company', priority: 2 });
    db.prepare(`UPDATE tasks SET identity = ?, state = 'running' WHERE id = ?`).run(identity, t.id);
    db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES (?, ?, 1, 'live', ?)`).run(shift, identity, env.clock.now());
  }
  const as = (identity: string, shift: string) => (args: Record<string, unknown>) => env.hq.leases.request({ identity, shift, wait: 0, ...args }) as Promise<any>;
  const run = (lease: string) => ({
    attach: () => env.hq.leases.request({ op: 'attach', lease }) as Promise<any>,
    beat: () => env.hq.leases.request({ op: 'beat', lease }) as Promise<any>,
  });
  const idOf = (lease: string) => Number(lease.slice(6));
  return { env, db, a: as('ac-ceo', 'a-1'), b: as('amit', 'b-1'), run, idOf };
}

test('a lease of 60 minutes asked runs 45 minutes under company-run and is not stopped', async () => {
  const { env, a, run, idOf } = await setup();
  try {
    const r = await a({ class: 'build', minutes: 60 });
    assert.equal(r.status, 'granted');
    assert.match(r.message, /60 דקות/);
    const plan = await run(r.lease).attach();
    assert.equal(plan.remainingMs, 60 * 60_000, 'the scope\'s RuntimeMaxSec is the upper ceiling: build sets none, an hour (task 2484)');
    for (let t = 0; t < 45; t += 1) {
      env.clock.advance(60_000);
      assert.equal((await run(r.lease).beat()).state, 'granted');
      env.hq.leases.sweep();
    }
    assert.equal(env.hq.leases.row(idOf(r.lease))!.state, 'granted');
    assert.equal(env.hq.leases.row(idOf(r.lease))!.renewed_at, null, 'within what it asked: not renewed yet');
  } finally { await env.cleanup(); }
});

test('a lease asked over its class\'s upper ceiling is refused with the reason', async () => {
  const { env, a } = await setup();
  try {
    const over = await a({ class: 'build', minutes: 300 });
    assert.equal(over.status, 'unavailable');
    assert.match(over.message, /300 דקות/);
    assert.match(over.message, /60 דקות/);
    assert.match(over.message, /max_minutes/);
    // A charter's class sets its own.
    const own = await a({ class: 'board-gen', minutes: 200 });
    assert.equal(own.status, 'unavailable');
    assert.match(own.message, /180 דקות/);
    assert.equal(env.hq.leases.list().length, 0, 'nothing waits in the queue for it');
    assert.equal((await a({ class: 'board-gen', minutes: 180 })).status, 'granted');
    await assert.rejects(a({ class: 'build', minutes: -5 }), /minutes must be a positive number/);
  } finally { await env.cleanup(); }
});

test('a lease whose company-run still beats is renewed past what it asked, up to its upper ceiling, and whoever waits sees it', async () => {
  const { env, db, a, b, run, idOf } = await setup();
  try {
    const held = await a({ class: 'board-gen', minutes: 40, note: 'לוח עם סבבים של claude -p' });
    await run(held.lease).attach();
    const q = await b({ class: 'build', minutes: 20 }); // 8GB + 2GB over the 10GB of the budget: it waits
    assert.equal(q.status, 'queued');
    assert.match(q.holder, /מתוך 40 דקות שביקש/);
    assert.equal(q.eta_min, 40, 'the estimate is what the holder asked');
    const step = async (ms: number) => {
      env.clock.advance(ms);
      await run(held.lease).beat();
      const r = await b({ lease: q.lease });
      env.hq.leases.sweep();
      return r;
    };
    let seen: any;
    for (let t = 0; t < 45; t += 1) seen = await step(60_000);
    const row = env.hq.leases.row(idOf(held.lease))!;
    assert.equal(row.state, 'granted');
    assert.ok(row.renewed_at, 'renewed');
    assert.match(seen.holder, /מעבר ל-40 שביקש/);
    assert.match(seen.message, /לכל המאוחר/);
    for (let t = 45; t < 180; t += 3) await step(3 * 60_000);
    await step(2 * 60_000);
    assert.equal(env.hq.leases.row(idOf(held.lease))!.release_reason, 'timeout');
    assert.equal(env.hq.leases.row(idOf(q.lease))!.state, 'granted');
    assert.equal((db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'lease-%'`).get() as { n: number }).n, 0, 'no message about a place');
  } finally { await env.cleanup(); }
});

test('a lease nobody runs under is not renewed: it ends as before', async () => {
  const { env, a, idOf } = await setup();
  try {
    const r = await a({ class: 'board-gen', minutes: 3 });
    env.clock.advance(4 * 60_000);
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(idOf(r.lease))!.release_reason, 'timeout', 'never attached: what it asked is its ceiling');
  } finally { await env.cleanup(); }
});

test('a lease whose company-run stopped beating goes, renewed or not', async () => {
  const { env, a, run, idOf } = await setup();
  try {
    const r = await a({ class: 'board-gen', minutes: 10 });
    await run(r.lease).attach();
    for (let t = 0; t < 12; t += 1) { env.clock.advance(60_000); await run(r.lease).beat(); env.hq.leases.sweep(); }
    assert.ok(env.hq.leases.row(idOf(r.lease))!.renewed_at);
    env.clock.advance(2 * 60_000);
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(idOf(r.lease))!.release_reason, 'connection-lost');
  } finally { await env.cleanup(); }
});

test('a call on an open lease that says how long changes it until company-run runs under it; over the ceiling it stays as it was, with its place', async () => {
  const { env, a, b, run, idOf } = await setup();
  try {
    const held = await a({ class: 'build', minutes: 60 });
    const q = await b({ class: 'build', minutes: 20 });
    assert.equal(q.status, 'queued');
    // Going on with `lease` says a new duration: it holds.
    await b({ lease: q.lease, minutes: 50 });
    assert.equal(env.hq.leases.row(idOf(q.lease))!.timeout_ms, 50 * 60_000);
    // Over the ceiling: refused, and the lease keeps its place in the queue and its duration.
    const over = await b({ lease: q.lease, minutes: 500 });
    assert.equal(over.status, 'unavailable');
    assert.equal(over.lease, q.lease);
    assert.match(over.message, /נשארת כמו שהייתה \(50 דקות\), במקום שלה בתור/);
    assert.equal(env.hq.leases.row(idOf(q.lease))!.state, 'queued');
    assert.equal(env.hq.leases.row(idOf(q.lease))!.timeout_ms, 50 * 60_000);
    // Once company-run runs under it the duration no longer changes.
    await run(held.lease).attach();
    await a({ lease: held.lease, minutes: 10 });
    assert.equal(env.hq.leases.row(idOf(held.lease))!.timeout_ms, 60 * 60_000);
  } finally { await env.cleanup(); }
});

test('a lease that asked nothing is renewed past its class\'s timeout, with no message', async () => {
  const { env, db, a, run, idOf } = await setup();
  try {
    const r = await a({ class: 'smoke' }); // the class's 15 minutes
    await run(r.lease).attach();
    for (let t = 0; t < 16; t += 1) { env.clock.advance(60_000); await run(r.lease).beat(); env.hq.leases.sweep(); }
    assert.equal(env.hq.leases.row(idOf(r.lease))!.state, 'granted');
    assert.ok(env.hq.leases.row(idOf(r.lease))!.renewed_at);
    assert.equal((db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'lease-%'`).get() as { n: number }).n, 0);
  } finally { await env.cleanup(); }
});

test('a call over the ceiling on a queued lease is still asking: its place does not go back as abandoned', async () => {
  const { env, a, b, run, idOf } = await setup();
  try {
    const held = await a({ class: 'build', minutes: 60 });
    await run(held.lease).attach();
    const q = await b({ class: 'build', minutes: 20 });
    const step = async (ms: number) => { env.clock.advance(ms); await run(held.lease).beat(); env.hq.leases.sweep(); };
    for (let t = 0; t < 4; t += 1) await step(60_000);
    assert.equal((await b({ lease: q.lease, minutes: 500 })).status, 'unavailable');
    for (let t = 0; t < 4; t += 1) await step(60_000);
    assert.equal(env.hq.leases.row(idOf(q.lease))!.state, 'queued', 'eight minutes after it was made, four after it asked: kept');
    for (let t = 0; t < 2; t += 1) await step(60_000);
    assert.equal(env.hq.leases.row(idOf(q.lease))!.release_reason, 'abandoned', 'five minutes with no call at all: it goes, as before');
  } finally { await env.cleanup(); }
});

test('a class that sets no max_minutes stops at an hour; only one that sets it reaches longer', async () => {
  const { env, a, run, idOf } = await setup();
  try {
    // The company's classes set none: a stuck build does not hold its 8GB for four hours.
    for (const cls of ['build', 'test-full', 'docker', 'smoke']) {
      const over = await a({ class: cls, minutes: 61 });
      assert.equal(over.status, 'unavailable', cls);
      assert.match(over.message, /60 דקות/, cls);
    }
    const plain = await a({ class: 'plain-gen', minutes: 61 });
    assert.equal(plain.status, 'unavailable', 'a charter\'s class without max_minutes: an hour too');
    // A class that set it (content-gen of small-apps sets 240) gets it.
    const long = await a({ class: 'long-gen', minutes: 240 });
    assert.equal(long.status, 'granted');
    // A running build is renewed only up to the hour.
    const b = await a({ class: 'build' });
    assert.equal((await run(b.lease).attach()).remainingMs, 60 * 60_000);
    for (let t = 0; t < 59; t += 1) { env.clock.advance(60_000); await run(b.lease).beat(); env.hq.leases.sweep(); }
    assert.equal(env.hq.leases.row(idOf(b.lease))!.state, 'granted', 'renewed past its 30 minutes');
    env.clock.advance(2 * 60_000); await run(b.lease).beat(); env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(idOf(b.lease))!.release_reason, 'timeout', 'at the hour it stops');
  } finally { await env.cleanup(); }
});

// Task 3367: a p0 task waited ~10 minutes for hq-host's load
// while p2 browser rounds held it. A lower-priority reserve now waits behind it, and the holders of the running ones hear it.
async function urgentSetup() {
  const s = await setup();
  s.env.hq.leases.cpuNow = () => null;
  s.env.hq.cfg.capacity.workerMb = 1300;
  s.env.hq.scheduler.memInfo = () => ({ totalMb: 64_000, availableMb: 40_000 });
  // Memory: 1104MB over the reserve, no room for a shift and enough for a smoke. The load alone no longer holds a p0 (task 3602).
  const busy = () => { s.env.hq.scheduler.memInfo = () => ({ totalMb: 64_000, availableMb: 5_200 }); };
  const calm = () => { s.env.hq.scheduler.memInfo = () => ({ totalMb: 64_000, availableMb: 40_000 }); };
  const p0 = () => { busy(); return s.env.hq.scheduler.addTask({ title: 'תיקון דחוף בפרוד', priority: 0 }); };
  return { ...s, busy, calm, p0 };
}

test('while a p0 task waits for the machine, a lower-priority reserve waits behind it; a p0 lease does not', async () => {
  const { env, db, a, b, calm, p0 } = await urgentSetup();
  try {
    const urgent = p0();
    await new Promise((r) => setImmediate(r));
    assert.equal(env.hq.scheduler.task(urgent.id)!.state, 'queued', 'the p0 waits for the memory');
    assert.equal(env.hq.leases.urgentFor('local')?.id, urgent.id);
    const low = await a({ class: 'smoke', note: 'סבב שיחות מדומות' });
    assert.equal(low.status, 'queued', 'a p2 smoke does not take the machine from a waiting p0');
    assert.match(low.message, /משימה דחופה \(p0\) מחכה להתחיל ב-local כי השרת עמוס/);
    assert.match(low.message, /תיקון דחוף בפרוד/);
    assert.equal(low.eta_min, undefined, 'no estimate: it depends on when the p0 starts');
    assert.match(env.hq.leases.active().find((l) => l.id === low.lease)!.waiting_for!, /משימה דחופה/);
    // The p0's own work (a p0 caller) is not held by it.
    db.prepare(`UPDATE tasks SET priority = 0 WHERE identity = 'amit'`).run();
    assert.equal((await b({ class: 'smoke' })).status, 'granted');
    // The p0 starts (memory freed): whoever waited is served.
    calm();
    db.prepare(`UPDATE tasks SET state = 'running' WHERE id = ?`).run(urgent.id);
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(Number(low.lease.slice(6)))!.state, 'granted');
  } finally { await env.cleanup(); }
});

test('a lower-priority lease running while a p0 waits: its worker hears it once, hq stops nothing, and 5 minutes later the manager hears it', async () => {
  const { env, a, run, idOf, p0 } = await urgentSetup();
  try {
    const held = await a({ class: 'smoke', minutes: 15, note: 'בדיקות דפדפן' });
    assert.equal(held.status, 'granted');
    await run(held.lease).attach();
    const urgent = p0();
    await new Promise((r) => setImmediate(r));
    env.hq.leases.sweep();
    const told = env.hq.mailbox.get(`${held.lease}-urgent-t${urgent.id}-${env.hq.scheduler.task(urgent.id)!.updated_at}`);
    assert.ok(told, 'the holder hears that a p0 waits');
    assert.equal(told!.to_identity, 'ac-ceo');
    assert.match(told!.body, /משימה דחופה \(p0\) מחכה/);
    assert.match(told!.body, /release/);
    const mgr = env.hq.cfg.managerId;
    const toMgr = () => (env.hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE to_identity = ? AND id LIKE 'lease-urgent-%'`).get(mgr) as { n: number }).n;
    const toHolder = () => (env.hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE to_identity = 'ac-ceo' AND id LIKE '%-urgent-%'`).get() as { n: number }).n;
    for (let t = 0; t < 4; t += 1) {
      env.clock.advance(60_000);
      await run(held.lease).beat();
      env.hq.leases.sweep();
    }
    assert.equal(toHolder(), 1, 'once, not every sweep');
    assert.equal(toMgr(), 0, 'not before 5 minutes');
    env.clock.advance(61_000);
    await run(held.lease).beat();
    env.hq.leases.sweep();
    env.hq.leases.sweep();
    assert.equal(toMgr(), 1, 'the manager hears it, once');
    assert.equal(env.hq.leases.row(idOf(held.lease))!.state, 'granted', 'hq stops nothing itself');
  } finally { await env.cleanup(); }
});

test('a lower-priority lease released while a p0 waits does not hand the room to the next one: the p0 starts first', async () => {
  const { env, db, a, b, run, calm, p0 } = await urgentSetup();
  try {
    const held = await a({ class: 'smoke', note: 'בדיקות דפדפן' });
    await run(held.lease).attach();
    const urgent = p0();
    await new Promise((r) => setImmediate(r));
    const next = await b({ class: 'smoke', note: 'עוד סבב' });
    assert.equal(next.status, 'queued');
    let fills = 0;
    env.hq.scheduler.fill = async () => { fills += 1; return []; };
    // The holder obeys: it releases, and the machine calms down. The p0 has room now and has not started yet.
    calm();
    await a({ op: 'release', lease: held.lease });
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.urgentFor('local')?.ready, true);
    assert.equal(env.hq.leases.row(Number(next.lease.slice(6)))!.state, 'queued', 'the room waits for the p0, not for the next p2');
    assert.match(env.hq.leases.active().find((l) => l.id === next.lease)!.waiting_for!, /עולה עכשיו/);
    assert.ok(fills > 0, 'hq starts the p0 now, not at the scheduler\'s next minute');
    db.prepare(`UPDATE tasks SET state = 'running' WHERE id = ?`).run(urgent.id);
    env.hq.leases.sweep();
    assert.equal(env.hq.leases.row(Number(next.lease.slice(6)))!.state, 'granted', 'once it started, the queue goes on');
  } finally { await env.cleanup(); }
});

test('a lower-priority lease that waits while a p0 waits holds no memory for itself: the p0 is not held by it', async () => {
  const { env, db, a, p0 } = await urgentSetup();
  try {
    // 404MB over the reserve: no room for a shift, and a smoke (1GB of its 2GB ceiling) waits for memory.
    const urgent = p0();
    env.hq.scheduler.memInfo = () => ({ totalMb: 23_000, availableMb: 4_500 });
    await new Promise((r) => setImmediate(r));
    assert.equal(env.hq.scheduler.waitReason(env.hq.scheduler.task(urgent.id)!, env.hq.scheduler.slots()), 'השרת עמוס');
    const low = await a({ class: 'smoke' });
    assert.equal(low.status, 'queued');
    assert.equal(env.hq.leases.waitingMb('local'), 0, 'its memory is the p0\'s');
    // No p0: the same lease waits for memory, and the scheduler counts its share as held (task 1547).
    db.prepare(`UPDATE tasks SET state = 'running' WHERE id = ?`).run(urgent.id);
    assert.equal(env.hq.leases.waitingMb('local'), 1024);
  } finally { await env.cleanup(); }
});

test('with no p0 waiting, or a p0 waiting for something other than the machine, leases run as before', async () => {
  const { env, a, calm, p0 } = await urgentSetup();
  try {
    assert.equal((await a({ class: 'smoke' })).status, 'granted', 'no p0: as before');
    const urgent = p0();
    await new Promise((r) => setImmediate(r));
    // The machine is loaded, and the p0 waits for something else: the queue is stopped. The gate does not hold.
    env.hq.store.setToggle('scheduler', false);
    assert.equal(env.hq.scheduler.waitReason(env.hq.scheduler.task(urgent.id)!, env.hq.scheduler.slots()), 'התור עצור');
    assert.equal(env.hq.leases.urgentFor('local'), null);
    calm();
    env.hq.scheduler.loadInfo = () => ({ load1: 100, cpus: 8 });
    assert.equal((await a({ class: 'docker' })).status, 'granted');
  } finally { await env.cleanup(); }
});

test('over the load a p0 starts, and a second one holds the lease gate until its turn', async () => {
  const { env, a, b, run, calm, p0 } = await urgentSetup();
  try {
    const held = await b({ class: 'smoke' });
    await run(held.lease).attach();
    const first = p0();
    const second = p0();
    calm();
    env.hq.scheduler.loadInfo = () => ({ load1: 100, cpus: 8 });
    await env.hq.scheduler.fill();
    await until(() => env.hq.scheduler.task(first.id)!.state === 'running', 'the first runs');
    assert.equal(env.hq.scheduler.task(second.id)!.state, 'queued');
    assert.deepEqual([env.hq.leases.urgentFor('local')?.id, env.hq.leases.urgentFor('local')?.ready], [second.id, false]);
    const low = await a({ class: 'docker' });
    assert.equal(low.status, 'queued');
    assert.match(low.message, /מחכה להתחיל ב-local כי השרת עמוס/);
    env.hq.leases.sweep();
    assert.equal(env.hq.mailbox.list('amit').filter((m) => m.id.includes('-urgent-')).length, 0, 'its turn does not depend on the running lease: nobody is told to stop');
    // An interrupted p0 behind it does wait for the load: the gate is its, not the turn's.
    const stopped = env.hq.scheduler.addTask({ title: 'נעצרה באמצע', project: 'agent-company', priority: 0 });
    env.hq.store.db.prepare(`UPDATE tasks SET started_at = 1 WHERE id = ?`).run(stopped.id);
    assert.deepEqual([env.hq.leases.urgentFor('local')?.id, env.hq.leases.urgentFor('local')?.turn], [stopped.id, undefined]);
    env.hq.store.db.prepare(`UPDATE tasks SET state = 'done' WHERE id = ?`).run(stopped.id);
    assert.equal(env.hq.resources.view().waiting.find((w) => w.task === second.id)?.waiting_for, 'משימה דחופה אחרת עולה עכשיו', 'not whoever holds the CPU');
    env.clock.advance(2 * 60_000 + 1000);
    assert.equal(env.hq.leases.urgentFor('local')?.ready, true);
    await env.hq.scheduler.fill();
    await until(() => env.hq.scheduler.task(second.id)!.state === 'running', 'the second runs');
    assert.equal(env.hq.leases.urgentFor('local'), null);
  } finally { await env.cleanup(); }
});

test('a sweep reads the queue once while a p0 waits, not once for each lease and machine; what it read is not kept after it', async () => {
  const { env, a, b, db, run, idOf, calm, p0 } = await urgentSetup();
  try {
    const held = await a({ class: 'smoke' });
    await run(held.lease).attach();
    const urgent = p0();
    await new Promise((r) => setImmediate(r));
    const low = await b({ class: 'smoke' });
    assert.equal(low.status, 'queued');
    const s = env.hq.scheduler, queue = s.queue.bind(s);
    let reads = 0;
    s.queue = () => { reads++; return queue(); };
    env.hq.leases.sweep();
    assert.equal(reads, 1);
    assert.equal(env.hq.leases.row(idOf(low.lease))!.state, 'queued', 'still behind the p0');
    assert.ok(env.hq.store.db.prepare(`SELECT 1 FROM messages WHERE id LIKE ?`).get(`lease-${idOf(held.lease)}-urgent-t${urgent.id}-%`), 'and its holder still hears it');
    // Between sweeps every question is answered from now.
    calm();
    db.prepare(`UPDATE tasks SET state = 'running' WHERE id = ?`).run(urgent.id);
    assert.equal(env.hq.leases.urgentFor('local'), null);
  } finally { await env.cleanup(); }
});
