// The long-lease invariants: one test per invariant.
// Task 2482: a lease stopped at its class's 30 minutes, and in small-apps a board made of rounds of `claude -p` takes longer,
// so it ran with no lease at all. A worker now asks how long, and a lease that still runs is renewed up to an upper ceiling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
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
    assert.equal(plan.remainingMs, 240 * 60_000, 'the scope\'s RuntimeMaxSec is the upper ceiling');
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
    assert.match(over.message, /240 דקות/);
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
    const told = db.prepare(`SELECT body, priority FROM messages WHERE id = ?`).get(`${held.lease}-renewed`) as { body: string; priority: string };
    assert.match(told.body, /180 דקות/);
    assert.equal(told.priority, 'later', 'not urgent: the worker is busy running it');
    for (let t = 45; t < 180; t += 3) await step(3 * 60_000);
    await step(2 * 60_000);
    assert.equal(env.hq.leases.row(idOf(held.lease))!.release_reason, 'timeout');
    assert.equal(env.hq.leases.row(idOf(q.lease))!.state, 'granted');
    assert.equal((db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE ?`).get(`${held.lease}-renewed%`) as { n: number }).n, 1, 'heard once');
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
    await b({ lease: q.lease, minutes: 90 });
    assert.equal(env.hq.leases.row(idOf(q.lease))!.timeout_ms, 90 * 60_000);
    // Over the ceiling: refused, and the lease keeps its place in the queue and its duration.
    const over = await b({ lease: q.lease, minutes: 500 });
    assert.equal(over.status, 'unavailable');
    assert.equal(over.lease, q.lease);
    assert.match(over.message, /נשארת כמו שהייתה \(90 דקות\), במקום שלה בתור/);
    assert.equal(env.hq.leases.row(idOf(q.lease))!.state, 'queued');
    assert.equal(env.hq.leases.row(idOf(q.lease))!.timeout_ms, 90 * 60_000);
    // Once company-run runs under it the duration no longer changes.
    await run(held.lease).attach();
    await a({ lease: held.lease, minutes: 10 });
    assert.equal(env.hq.leases.row(idOf(held.lease))!.timeout_ms, 60 * 60_000);
  } finally { await env.cleanup(); }
});

test('a lease that asked nothing is renewed past its class\'s timeout, and hears it in those words', async () => {
  const { env, db, a, run, idOf } = await setup();
  try {
    const r = await a({ class: 'smoke' }); // the class's 15 minutes
    await run(r.lease).attach();
    for (let t = 0; t < 16; t += 1) { env.clock.advance(60_000); await run(r.lease).beat(); env.hq.leases.sweep(); }
    assert.equal(env.hq.leases.row(idOf(r.lease))!.state, 'granted');
    const told = db.prepare(`SELECT body FROM messages WHERE id = ?`).get(`${r.lease}-renewed`) as { body: string };
    assert.match(told.body, /15 הדקות של המחלקה/);
    assert.doesNotMatch(told.body, /שביקשת/);
  } finally { await env.cleanup(); }
});
