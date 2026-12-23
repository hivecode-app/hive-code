import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyArchive, ingestLine, pendingQueued, unreadLines, containsAsLines } from '../src/index.ts';

test('pendingQueued: ordered multiset, exact or whole-line match, no substring false positives', () => {
  const a = emptyArchive('s', null);
  const L = (o: unknown) => ingestLine(a, JSON.stringify(o));
  L({ type: 'queue-operation', operation: 'enqueue', content: 'continue' });
  L({ type: 'queue-operation', operation: 'enqueue', content: 'continue' });
  L({ type: 'queue-operation', operation: 'enqueue', content: 'ok' });
  L({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'continue' } });       // consumes ONE continue
  L({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'look at this' } });   // must not consume "ok"
  assert.deepEqual(pendingQueued(a), ['continue', 'ok']);
  L({ type: 'user', uuid: 'u3', message: { role: 'user', content: 'continue\nok' } });   // lines that waited together, merged
  assert.deepEqual(pendingQueued(a), []);
  assert.equal(containsAsLines('look', 'ok'), false);
  assert.equal(containsAsLines('a\nok\nb', 'ok'), true);
});

test('queued_command attachments consume like user lines', () => {
  const a = emptyArchive('s', null);
  ingestLine(a, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'mid-turn note' }));
  ingestLine(a, JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'mid-turn note' } }));
  assert.deepEqual(pendingQueued(a), []);
});

test('unreadLines: what was left in the queue of its own run, or never written there; each run is read alone', () => {
  const a = emptyArchive('s', null);
  const at = (s: number) => `2026-12-23T09:00:${String(s).padStart(2, '0')}.000Z`;
  const enq = (s: number, content: string) => ingestLine(a, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content, timestamp: at(s) }));
  const user = (s: number, content: string) => ingestLine(a, JSON.stringify({ type: 'user', uuid: `u${s}`, message: { role: 'user', content }, timestamp: at(s) }));
  const starts = [at(0), at(20), at(40)];
  enq(1, 'brief'); user(1, 'brief');
  enq(2, 'left'); enq(3, 'twice'); enq(4, 'twice'); user(5, 'twice');
  // The next run: `left` is sent again and read. The enqueue of the first run stays in the file and must not count here.
  enq(21, 'left'); user(22, 'left');
  // The third: `left` again (another message with the same words), left again.
  enq(41, 'left');
  const read = (lines: [string, number][]) => unreadLines(a, lines.map(([text, run]) => ({ text, run })), starts);
  assert.deepEqual(read([['brief', 1], ['left', 1]]), [false, true]);
  assert.deepEqual(read([['left', 2]]), [false], 'read in its own run, whatever an earlier run left');
  assert.deepEqual(read([['left', 3]]), [true]);
  assert.deepEqual(read([['twice', 1], ['twice', 1]]).filter(Boolean).length, 1, 'one of the two was read');
  // Accepted, and killed before it wrote its queue.
  assert.deepEqual(read([['no trace', 1], ['brief', 2]]), [true, true]);
  // No transcript at all: nothing was read.
  assert.deepEqual(unreadLines(emptyArchive('x', null), [{ text: 'a', run: 1 }], starts), [true]);
});
