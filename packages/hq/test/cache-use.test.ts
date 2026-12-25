import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { cacheUse, recordTurn } from '../src/cache-use.ts';
import type { EngineEvent } from '@company/shared';

/** A turn: what it read from the cache, wrote to it, and the context its last call ended with. */
const turn = (read: number, write: number, ctx: number) => ({ kind: 'result', subtype: 'success', isError: false, usage: {
  input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 500,
  iterations: [{ input_tokens: 2, output_tokens: 400, cache_read_input_tokens: ctx - 1402, cache_creation_input_tokens: 1000, type: 'message' }],
} }) as unknown as EngineEvent;

const rows = (env: TestEnv) => env.hq.store.db.prepare('SELECT seq, miss, cache_read_input_tokens r FROM turn_cache ORDER BY seq').all() as
  { seq: number; miss: string | null; r: number }[];

async function send(env: TestEnv, ev: EngineEvent, n: number) {
  env.launcher.hosts.get('eli-1')!.event(ev);
  await until(() => rows(env).length === n, 3000, `turn ${n} recorded`);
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

    // A new run of the session (a resume), then another account: each writes the whole context again.
    const seq = () => (hq.store.db.prepare('SELECT MAX(seq) s FROM turn_cache').get() as { s: number }).s;
    hq.shifts.setFields('eli-1', { run_start_seq: seq() + 1 });
    await send(env, turn(10_000, 20_000, 21_000), 6);
    hq.shifts.setFields('eli-1', { account: 'other' });
    await send(env, turn(10_000, 22_000, 23_000), 7);
    assert.deepEqual(rows(env).slice(5).map((r) => r.miss), ['resume', 'account']);

    // A replayed result (same seq) is not counted again.
    recordTurn(hq.store, hq.shifts.get('eli-1')!, seq(), (turn(1, 50_000, 2) as { usage: unknown }).usage, 2);
    assert.equal(rows(env).length, 7);
    const empty = cacheUse(hq.store, clock.now() + 1);
    assert.deepEqual([empty.total.turns, empty.total.hit_pct, empty.misses.length], [0, null, 0]);
  } finally { await env.cleanup(); }
});
