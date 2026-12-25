import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consumedLines, emptyArchive, ingestLine } from '../src/index.ts';

const archive = (...records: unknown[]) => {
  const a = emptyArchive('s', null);
  for (const r of records) ingestLine(a, JSON.stringify(r));
  return a;
};
const user = (uuid: string, content: string) => ({ type: 'user', uuid, message: { role: 'user', content } });
const enqueue = (content: string) => ({ type: 'queue-operation', operation: 'enqueue', content });

test('consumedLines: an enqueue is not a read, a user record is', () => {
  const sent = [{ uuid: 'u1', text: 'first' }, { uuid: 'u2', text: 'second' }];
  assert.deepEqual([...consumedLines(archive(enqueue('first'), user('u1', 'first'), enqueue('second')), sent)], ['u1']);
});

test('consumedLines: a line read under an earlier uuid does not count for its repeat', () => {
  const sent = [{ uuid: 'u1', text: 'continue' }, { uuid: 'u2', text: 'continue' }];
  assert.deepEqual([...consumedLines(archive(user('u1', 'continue'), enqueue('continue')), sent)], ['u1']);
});

test('consumedLines: a merged record carries the uuid of its last line', () => {
  const sent = [{ uuid: 'u1', text: 'one' }, { uuid: 'u2', text: 'two\nlines' }, { uuid: 'u3', text: 'three' }, { uuid: 'u4', text: 'four' }];
  assert.deepEqual([...consumedLines(archive(user('u3', 'one\ntwo\nlines\nthree')), sent)].sort(), ['u1', 'u2', 'u3']);
});

test('consumedLines: a mid-turn line is found by source_uuid', () => {
  const a = archive({ type: 'attachment', uuid: 'x', attachment: { type: 'queued_command', prompt: 'note', source_uuid: 'u1' } });
  assert.deepEqual([...consumedLines(a, [{ uuid: 'u1', text: 'note' }])], ['u1']);
  assert.deepEqual(a.queuedCommands, ['note']);
});
