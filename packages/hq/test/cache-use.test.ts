import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { cacheUse, recordTurn, ttlOf } from '../src/cache-use.ts';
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

    // Past the 30 days /api/cache answers for, a turn leaves the table.
    const kept = rows(env).length;
    hq.store.pruneTurnCache();
    assert.equal(rows(env).length, kept);
    clock.advance(32 * 86_400_000);
    hq.store.pruneTurnCache();
    assert.equal(rows(env).length, 0);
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
