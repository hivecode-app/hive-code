import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { usualCost } from '../src/cost-watch.ts';
import { modeStats } from '../src/permission-mode.ts';
import { cacheLeft, cacheUse, recordTurn, ttlOf } from '../src/cache-use.ts';
import { ensureRuntimeIdentity } from '../src/org.ts';
import type { EngineEvent } from '@company/shared';

/** A turn: what it read from the cache, wrote to it, and the context its last call ended with. */
const turn = (read: number, write: number, ctx: number, durationMs = 5_000) => ({ kind: 'result', subtype: 'success', isError: false, durationMs, usage: {
  input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 500,
  iterations: [{ input_tokens: 2, output_tokens: 400, cache_read_input_tokens: ctx - 1402, cache_creation_input_tokens: 1000, type: 'message' }],
} }) as unknown as EngineEvent;

const rows = (env: TestEnv) => env.hq.store.db.prepare('SELECT seq, miss, cache_read_input_tokens r FROM turn_cache ORDER BY seq').all() as
  { seq: number; miss: string | null; r: number }[];

async function send(env: TestEnv, ev: EngineEvent, n: number) {
  env.launcher.hosts.get('eli-1')!.event(ev);
  await until(() => rows(env).length === n, `turn ${n} recorded`);
}

test('turn_cache: every turn is kept, a miss has its cause, and /api/cache sums it per worker and shift', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    hq.mailbox.tell({ msg_id: 'm-1', to: 'eli', body: 'שלום' });
    await until(() => hq.mailbox.get('m-1')?.state === 'delivered');
    await send(env, turn(10_000, 20_000, 31_000), 1);
    await send(env, turn(90_000, 3_000, 34_000), 2);
    await send(env, turn(30_000, 25_000, 60_000), 3); // a big file read: written, but the context grew by as much
    clock.advance(61 * 60_000);
    await send(env, turn(10_000, 55_000, 62_000), 4);
    env.launcher.hosts.get('eli-1')!.event({ kind: 'compact', trigger: 'auto', preTokens: 62_000, postTokens: 15_000 } as EngineEvent);
    await send(env, turn(10_000, 16_000, 18_000), 5);
    assert.deepEqual(rows(env).map((r) => r.miss), ['start', null, null, 'idle', 'compact']);

    const use = cacheUse(hq.store, 0);
    assert.equal(use.total.turns, 5);
    assert.equal(use.total.misses, 3);
    assert.deepEqual(use.reasons, { start: 1, idle: 1, compact: 1 });
    assert.equal(use.workers[0]!.identity, 'eli');
    assert.equal(use.total.hit_pct, Math.round(1000 * 150_000 / (50 + 150_000 + 119_000)) / 10);
    assert.equal(use.shifts[0]!.shift, 'eli-1');

    // A manual compaction is a turn of its own with no context: the turn after it carries the miss.
    env.launcher.hosts.get('eli-1')!.event({ kind: 'compact', trigger: 'manual', preTokens: 18_000 } as EngineEvent);
    await send(env, turn(18_000, 4_000, 60_000), 6);
    await send(env, turn(10_000, 14_000, 15_000), 7);
    // A turn that ran 65 minutes started 5 after the last one ended: its cache was warm, the miss is not `idle`.
    clock.advance(70 * 60_000);
    await send(env, turn(10_000, 30_000, 16_000, 65 * 60_000), 8);
    assert.deepEqual(rows(env).slice(5).map((r) => r.miss), [null, 'compact', 'unknown']);

    // A new run of the session (a resume), then another account: each writes the whole context again.
    const seq = () => (hq.store.db.prepare('SELECT MAX(seq) s FROM turn_cache').get() as { s: number }).s;
    hq.shifts.setFields('eli-1', { run_start_seq: seq() + 1 });
    await send(env, turn(10_000, 20_000, 21_000), 9);
    hq.shifts.setFields('eli-1', { account: 'other' });
    await send(env, turn(10_000, 22_000, 23_000), 10);
    assert.deepEqual(rows(env).slice(8).map((r) => r.miss), ['resume', 'account']);

    // A replayed result (same seq) is not counted again.
    recordTurn(hq.store, hq.shifts.get('eli-1')!, seq(), clock.now(), 0, (turn(1, 50_000, 2) as { usage: unknown }).usage, 2);
    assert.equal(rows(env).length, 10);
    const empty = cacheUse(hq.store, clock.now() + 1);
    assert.deepEqual([empty.total.turns, empty.total.hit_pct, empty.misses.length], [0, null, 0]);
  } finally { await env.cleanup(); }
});

test('turn_cache: a first turn that compacted midway is still the first one (start), not unknown', async () => {
  const env = await makeEnv();
  try {
    env.hq.mailbox.tell({ msg_id: 'm-1', to: 'eli', body: 'שלום' });
    await until(() => env.hq.mailbox.get('m-1')?.state === 'delivered');
    env.launcher.hosts.get('eli-1')!.event({ kind: 'compact', trigger: 'auto', preTokens: 300_000, postTokens: 15_000 } as EngineEvent);
    await send(env, turn(900_000, 400_000, 60_000), 1);
    assert.deepEqual(rows(env).map((r) => r.miss), ['start']);
  } finally { await env.cleanup(); }
});

test('how long the cache lives is what the turn reported: its last request, else the whole turn', () => {
  const w = (five: number, hour: number) => ({ cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour } });
  assert.equal(ttlOf(w(0, 10)), 60 * 60_000);
  assert.equal(ttlOf(w(10, 0)), 5 * 60_000);
  assert.equal(ttlOf({ ...w(10, 90), iterations: [w(10, 0), w(0, 90)] }), 60 * 60_000);
  assert.equal(ttlOf({ ...w(0, 90), iterations: [w(0, 90), w(0, 0)] }), 60 * 60_000, 'the last request wrote nothing');
  assert.equal(ttlOf({ cache_creation_input_tokens: 5 }), null);
});

test('a task worker woken into a fresh shift that names no task: its turns count for its task (#56)', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    ensureRuntimeIdentity(hq.store, { id: 'w1', name: 'w1', title: 'Developer', project: 'agent-company', reports_to: 'eli' });
    const task = hq.scheduler.addTask({ title: 'x', state: 'running', identity: 'w1' });
    await hq.shifts.request('w1', { reason: 'message' });
    await until(() => hq.shifts.get('w1-1')!.state === 'live');
    hq.store.db.prepare('UPDATE shifts SET task_id = NULL').run();
    env.launcher.hosts.get('w1-1')!.event(turn(10_000, 20_000, 31_000));
    await until(() => rows(env).length === 1);
    assert.equal(hq.store.db.prepare('SELECT task_id FROM turn_cache').pluck().get(), task.id);
  } finally { await env.cleanup(); }
});

test('turns older than a month become one row per shift, task and account, and nothing that reads them changes', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { db } = hq.store;
    const DAY = 86_400_000;
    const now = clock.now();
    const task = db.prepare(`INSERT INTO tasks (title, state, identity, permission_mode, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (let i = 1; i <= 24; i++) task.run(`t${i}`, i % 3 ? 'done' : 'running', `w${i}`, i % 2 ? 'auto' : 'bypassPermissions', now - 60 * DAY, now - 60 * DAY, now - i);
    const ids = db.prepare('SELECT id FROM tasks ORDER BY id').pluck().all() as number[];
    const ins = db.prepare(`INSERT INTO turn_cache (shift, seq, identity, task_id, account, ts, input_tokens, cache_read_input_tokens, cache_creation_input_tokens,
      context_tokens, miss, output_tokens, ttl_ms, cost_total, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    // Each worker's turns run from day 60 to day 2, over two accounts, some about no task, some with no cost or output reported.
    for (let w = 1; w <= 24; w++) for (let k = 0; k < 60; k++) {
      ins.run(`w${w}-${k % 2 + 1}`, k + 1, `w${w}`, k % 7 === 3 ? null : ids[w - 1], k < 25 ? 'a' : k < 40 ? 'b' : null, now - (60 - k) * DAY + (k < 59 ? 0 : -DAY),
        w + k, 1000 * w + k, 10 * k, 5000 + k, k % 5 ? null : 'idle', w % 4 && k % 3 ? k : null, 3_600_000, w * k, w === 5 ? null : w * 0.25);
    }
    const count = () => db.prepare('SELECT COUNT(*) FROM turn_cache').pluck().get() as number;
    const sums = (by: string) => db.prepare(`SELECT ${by} k, SUM(input_tokens) i, SUM(cache_read_input_tokens) r, SUM(cache_creation_input_tokens) w,
      SUM(output_tokens) o, SUM(cost_usd) c FROM turn_cache GROUP BY ${by} ORDER BY ${by}`).all();
    const read = () => ({
      month: cacheUse(hq.store, now - 30 * DAY), one: cacheUse(hq.store, now - 30 * DAY, 'w3'), modes: modeStats(hq.store), usual: usualCost(hq.store),
      left: cacheLeft(hq.store, { id: 'w3-2', context_tokens: 1 }), by: ['task_id', 'account', 'identity', 'shift'].map(sums),
      shifts: db.prepare('SELECT DISTINCT task_id, shift FROM turn_cache ORDER BY 1, 2').all(),
      recent: db.prepare('SELECT * FROM turn_cache WHERE ts >= ? ORDER BY shift, seq').all(now - 31 * DAY),
      last: db.prepare('SELECT * FROM turn_cache c WHERE seq IN (SELECT seq FROM turn_cache WHERE shift = c.shift ORDER BY seq DESC LIMIT 2) ORDER BY shift, seq').all(),
    });
    const before = read();
    assert.ok(before.usual! > 0 && before.modes.every((m) => m.input_tokens > 0 && m.avg_ms! > 0));
    const all = count();
    const gone = await hq.store.foldTurnCache();
    assert.ok(gone > 300, `${gone} rows went`);
    assert.equal(count(), all - gone);
    assert.deepEqual(read(), before);
    const folded = db.prepare('SELECT * FROM turn_cache ORDER BY shift, seq').all();
    assert.equal(await hq.store.foldTurnCache(), 0);
    db.prepare(`DELETE FROM meta WHERE key = 'turn_cache.folded'`).run();
    assert.equal(await hq.store.foldTurnCache(), 0, 'also when it reads from the start');
    assert.deepEqual(db.prepare('SELECT * FROM turn_cache ORDER BY shift, seq').all(), folded);

    // Ten days later the next ones join the row of the first ones.
    clock.advance(10 * DAY);
    const { by, modes, usual, last } = read();
    assert.ok(await hq.store.foldTurnCache() > 0);
    const after = read();
    assert.deepEqual([after.by, after.modes, after.usual, after.last], [by, modes, usual, last]);
    assert.ok(db.prepare(`SELECT MAX(n) FROM (SELECT COUNT(*) n FROM turn_cache WHERE ts < ? GROUP BY shift, task_id, account)`).pluck().get(clock.now() - 31 * DAY) === 1);

    // A shift whose turns are all old: its last two stay, whatever they are.
    clock.advance(100 * DAY);
    await hq.store.foldTurnCache();
    assert.deepEqual(read().last, last);
    assert.deepEqual(read().by, by);
  } finally { await env.cleanup(); }
});

test('a fold that stops in the middle of a shift changes nothing of it', async () => {
  const env = await makeEnv();
  try {
    const { db } = env.hq.store;
    const ins = db.prepare(`INSERT INTO turn_cache (shift, seq, identity, ts, input_tokens, cache_read_input_tokens, cache_creation_input_tokens) VALUES ('eli-1', ?, 'eli', ?, 1, 1, 1)`);
    for (let k = 1; k <= 10; k++) ins.run(k, k);
    const all = () => db.prepare('SELECT * FROM turn_cache ORDER BY seq').all();
    const before = all();
    db.exec(`CREATE TEMP TRIGGER full BEFORE DELETE ON turn_cache WHEN OLD.seq = 5 BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await assert.rejects(env.hq.store.foldTurnCache(), /disk full/);
    assert.deepEqual(all(), before);
    db.exec('DROP TRIGGER full');
    assert.equal(await env.hq.store.foldTurnCache(), 7);
  } finally { await env.cleanup(); }
});
