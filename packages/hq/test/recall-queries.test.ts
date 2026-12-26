import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RecallResponse } from '@company/shared';
import { makeEnv } from './helpers.ts';
import { MAX_QUERIES, MAX_QUERY_CHARS, matcher, wireQueries } from '../src/recall-queries.ts';

async function withMemory(fn: (recall: (req: Record<string, unknown>) => Promise<RecallResponse>, env: Awaited<ReturnType<typeof makeEnv>>) => Promise<void>) {
  const env = await makeEnv({ noStart: true });
  const mem = join(env.cfg.companyDir, '..', 'memory', 'projects', 'lumo');
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(mem, 'kite.md'), '# עפיפון\n\nהעפיפון עולה רק ברוח מערבית.\n');
  writeFileSync(join(mem, 'both.md'), '# Lantern\n\nהפנס נדלק ב-lantern switch.\n');
  for (let i = 0; i < 10; i++) writeFileSync(join(mem, `noise-${i}.md`), `# Noise ${i}\n\nharbour log ${i}\n`);
  await env.hq.start({ listen: false, timers: false });
  try { await fn((req) => env.hq.ingest.recallWithFiles({ identity: 'eli', shift: 'eli-1', ...req }), env); } finally { await env.cleanup(); }
}

test('recall searches every query, once per record, inside one limit', async () => {
  await withMemory(async (recall) => {
    const late = await recall({ query: 'zzqx', queries: ['zzqx', 'העפיפון'] });
    assert.deepEqual(late.items.map((i) => i.ref), ['memory/projects/lumo/kite.md'], 'the first query finds nothing, the second does');
    assert.match(late.items[0]!.text, /העפיפון עולה/, 'the line shown is the one that matched');

    const both = await recall({ query: 'הפנס', queries: ['הפנס', 'lantern'] });
    assert.deepEqual(both.items.map((i) => i.ref), ['memory/projects/lumo/both.md'], 'found by both, listed once');

    const crowded = await recall({ query: 'harbour', queries: ['harbour', 'העפיפון מערבית'], limit: 3 });
    assert.equal(crowded.items.length, 3);
    assert.equal(crowded.items[0]!.ref, 'memory/projects/lumo/kite.md', 'ten hits of the first query do not push out a better one of the second');
  });
});

test('recall: a client that sends only `query` gets what it got before', async () => {
  await withMemory(async (recall) => {
    const r = await recall({ query: 'harbour log' });
    assert.equal(r.items.length, 8, 'the default limit');
    assert.ok(r.items.every((i) => i.score === 2));
    assert.equal(r.note, undefined);
    await assert.rejects(recall({ queries: ['harbour'] }), /query is required/);
  });
});

test('recall says what it left out: too many queries, or one too long', async () => {
  await withMemory(async (recall) => {
    const many = await recall({ query: 'q0', queries: [...Array(MAX_QUERIES)].map((_, i) => `q${i}`).concat('העפיפון') });
    assert.deepEqual(many.items, []);
    assert.match(many.note!, /only the first 8 of 9 queries/);
    assert.match((await recall({ query: `העפיפון ${'x'.repeat(MAX_QUERY_CHARS)}` })).note!, /over 1000 characters/);
  });
});

test('a shift start searches with all that is open for it, past the limit of a query', async () => {
  await withMemory(async (_, env) => {
    const r = env.hq.ingest.primeRecall('eli', `${'filler '.repeat(MAX_QUERY_CHARS)} העפיפון`);
    assert.equal(r.top?.ref, 'memory/projects/lumo/kite.md');
  });
});

test('wireQueries: trims, drops repeats and what is not text; a long query is cut between words', () => {
  assert.deepEqual(wireQueries(' a b ', ['a b', '', 7, 'c']), { queries: ['a b', 'c'] });
  const cut = wireQueries('word '.repeat(300), undefined).queries[0]!;
  assert.ok(cut.length <= MAX_QUERY_CHARS && cut.endsWith('word'));
  assert.equal(wireQueries('x'.repeat(5000), null).queries[0]!.length, MAX_QUERY_CHARS, 'one long word');
});

test('what only a later query found stays in when the first query has several common words in many records', async () => {
  await withMemory(async (recall) => {
    const r = await recall({ query: 'harbour log noise', queries: ['harbour log noise', 'העפיפון'], limit: 3 });
    assert.equal(r.items.length, 3);
    assert.equal(r.items[0]!.ref, 'memory/projects/lumo/kite.md', 'one rare word of the second beats three common ones of the first');
  });
});

test('matcher: one query counts its words, several weigh them by how rare they are', () => {
  const one = matcher(['red kite kite']);
  assert.deepEqual(one.scores([one.found('A KITE in the wind'), one.found('red')], 5), [2, 1]);
  assert.deepEqual(matcher(['a']).found('a'), [], 'one letter is not searched');
  const two = matcher(['common', 'rare']);
  const [common, rare] = two.scores([['common'], ['rare'], ['common'], ['common']], 5);
  assert.ok(rare! > common!);
});
