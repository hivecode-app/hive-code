import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WalEntry } from '@company/shared';
import { createServer } from '../src/rpc.ts';
import { TOOLS } from '../src/tools.ts';

test('remember with replaces, restores or review_at answers with the verdict of hq; without them it does not wait', async () => {
  const waited: string[] = [];
  const sent: WalEntry[] = [];
  const server = createServer({
    ctx: { identity: 'eli', shift: 'eli-1', sessionId: null }, append: (e) => { sent.push(e); }, recall: async () => ({ items: [] }),
    waitSettled: async (id) => { waited.push(id); return { outcome: 'fail', status: 400, body: { reason: 'אין רשומת זיכרון' } } as never; },
  });
  const call = async (extra: Record<string, unknown>) => JSON.parse((await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'remember', arguments: { scope: 'company', kind: 'fact', text: 'x', ...extra } } })))!).result as { isError?: boolean; content: { text: string }[] };
  assert.match((await call({})).content[0]!.text, /queued/);
  assert.equal(waited.length, 0);
  for (const extra of [{ replaces: ['eli-1:zz'] }, { restores: ['eli-1:zz'] }, { review_at: 'tomorrow' }]) {
    const r = await call(extra);
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /נדחה ב-hq: אין רשומת זיכרון/);
  }
  assert.equal(waited.length, 3);
  assert.equal(sent.length, 4);
});

test('the example id in the description of replaces cannot be a real record: a worker may copy it', () => {
  const text = (TOOLS.find((t) => t.name === 'remember')!.inputSchema.properties.replaces as { description: string }).description;
  assert.deepEqual(text.match(/[\w-]+-\d+:[\w-]+/g), ['noa-1:example-id']);
});
