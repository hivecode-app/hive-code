import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WalEntry } from '@company/shared';
import { createServer } from '../src/rpc.ts';
import type { Settled } from '../src/wal.ts';

/** One request_go against an hq that answers [settled] (null: it did not answer in time). */
async function go(settled: Settled | null) {
  const entries: WalEntry[] = []; const waits: number[] = [];
  const server = createServer({ ctx: { identity: 'eli', shift: 'eli-1', sessionId: null }, append: (e) => { entries.push(e); },
    waitSettled: async (_id, ms) => { waits.push(ms); return settled; }, recall: async () => { throw new Error('not here'); } });
  const reply = JSON.parse((await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'request_go', arguments: { headline: 'להחליט אם להעביר', what: 'פרטים' } } })))!);
  return { entries, waits, isError: reply.result.isError, body: reply.result.content[0].text as string };
}

test('request_go: what hq knows about earlier faults comes back in the call', async () => {
  const r = await go({ outcome: 'ack', status: 200, body: { ok: true, ref: 'inbox-7', result: { past: 'ניסינו' } } } as Settled);
  const b = JSON.parse(r.body);
  assert.deepEqual([b.ok, b.ref, b.result], [true, 'inbox-7', { past: 'ניסינו' }]);
  assert.deepEqual(r.waits, [3000], 'a short wait');
});

test('request_go: hq did not answer: queued as always, the request is on disk', async () => {
  const r = await go(null);
  assert.equal(r.isError, undefined);
  assert.equal(JSON.parse(r.body).queued, true);
  assert.equal(r.entries.length, 1);
});
