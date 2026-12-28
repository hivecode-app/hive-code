import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, type Clock } from './helpers.ts';
import { chainOf } from '../src/memory-replaced.ts';

const DAY = 86_400_000;

async function withHq(fn: (t: {
  hq: Awaited<ReturnType<typeof makeEnv>>['hq'];
  clock: Clock;
  remember: (id: string, text: string, extra?: Record<string, unknown>) => void;
  refs: (...queries: string[]) => Promise<string[]>;
  recall: (...queries: string[]) => Promise<Awaited<ReturnType<Awaited<ReturnType<typeof makeEnv>>['hq']['ingest']['recall']>>['items']>;
}) => Promise<void> | void) {
  const env = await makeEnv({ noStart: true });
  await env.hq.start({ listen: false, timers: false });
  const recall = async (...queries: string[]) => (await env.hq.ingest.recall({ identity: 'eli', shift: 'eli-1', query: queries[0], queries })).items;
  try {
    await fn({
      hq: env.hq, clock: env.clock, recall, refs: async (...q) => (await recall(...q)).map((i) => i.ref),
      remember: (id, text, extra = {}) => {
        env.clock.advance(1000);
        env.hq.ingest.op({ id, v: 1, ts: new Date(env.clock.t).toISOString(), identity: 'eli', shift: 'eli-1', sessionId: null, op: 'remember', args: { scope: 'company', kind: 'decision', text, ...extra } });
      },
    });
  } finally { await env.cleanup(); }
}

test('a record that was replaced leaves the search and the start of a shift, and is read by its id', async () => {
  await withHq(async ({ hq, remember, refs, recall }) => {
    remember('eli-1:a', 'צבע הסירה: אדום');
    assert.deepEqual(await refs('הסירה'), ['eli-1:a']);
    remember('eli-1:b', 'צבע הסירה: כחול', { replaces: ['eli-1:a'] });
    assert.deepEqual(await refs('הסירה'), ['eli-1:b']);
    assert.deepEqual((await recall('הסירה'))[0]!.replaces, ['eli-1:a']);
    const prime = await hq.ingest.primeRecall('eli', 'הסירה');
    assert.equal(prime.top?.ref, 'eli-1:b');
    assert.deepEqual(prime.others, []);

    const old = await recall('eli-1:a');
    assert.deepEqual(old.map((i) => i.ref), ['eli-1:a', 'eli-1:b'], 'the record asked for, then the one in force');
    assert.match(old[0]!.text, /אדום/);
    assert.deepEqual(old[0]!.replaced_by, ['eli-1:b']);
    assert.match(old[0]!.title!, /REPLACED, history only\. In force: eli-1:b/);
    assert.equal(old[1]!.replaced_by, undefined);
    assert.ok(hq.store.db.prepare(`SELECT 1 FROM ops WHERE id = 'eli-1:a'`).get(), 'nothing is deleted');
  });
});

test('restores brings a record back, and a chain names the one in force', async () => {
  await withHq(async ({ remember, refs, recall }) => {
    remember('eli-1:a', 'העוגן: ישן');
    remember('eli-1:b', 'העוגן: אמצעי', { replaces: ['eli-1:a'] });
    remember('eli-1:c', 'העוגן: חדש', { replaces: ['eli-1:b'] });
    assert.deepEqual(await refs('העוגן'), ['eli-1:c']);
    assert.deepEqual((await recall('eli-1:a'))[0]!.replaced_by, ['eli-1:b', 'eli-1:c']);
    assert.deepEqual(await refs('eli-1:a'), ['eli-1:a', 'eli-1:c']);

    remember('eli-1:d', 'ההחלפה הייתה טעות', { restores: ['eli-1:b'], replaces: ['eli-1:c'] });
    assert.deepEqual(await refs('העוגן'), ['eli-1:b']);
    assert.equal((await recall('eli-1:b'))[0]!.replaced_by, undefined);
    assert.deepEqual((await recall('eli-1:c'))[0]!.replaces, undefined, 'what was restored is no longer listed as replaced');
    assert.deepEqual(await refs('eli-1:c'), ['eli-1:c', 'eli-1:d', 'eli-1:b'], 'from the wrong record to the undo, and to what it brought back');
    assert.deepEqual((await recall('eli-1:c'))[1]!.restores, ['eli-1:b']);
    remember('eli-1:e', 'העוגן: שוב', { replaces: ['eli-1:b'] });
    assert.deepEqual(await refs('העוגן'), ['eli-1:e'], 'the last word counts');
  });
});

test('replaces and restores refuse what would leave the old record in force unnoticed', async () => {
  await withHq(async ({ hq, remember, refs }) => {
    remember('eli-1:a', 'הדגל: ירוק');
    remember('eli-1:b', 'הדגל: צהוב', { replaces: ['eli-1:a'] });
    remember('eli-1:f', 'שורה לקובץ', { file: 'memory/projects/lumo/notes.md' });
    const bad = (re: RegExp, extra: Record<string, unknown>, id = 'eli-1:x') => assert.throws(() => remember(id, 'הדגל: לבן', extra), re);
    bad(/no record eli-1:zz/, { replaces: ['eli-1:zz'] });
    bad(/no record eli-1:x/, { replaces: ['eli-1:x'] });
    bad(/no record dir-0004/, { replaces: ['dir-0004'] });
    bad(/list of 1 to 20/, { replaces: 'eli-1:a' });
    bad(/correct the file/, { replaces: ['eli-1:f'] });
    bad(/already replaced, eli-1:b is in force/, { replaces: ['eli-1:a'] });
    bad(/is in force, there is nothing to restore/, { restores: ['eli-1:b'] });
    bad(/both replaces and restores/, { replaces: ['eli-1:a', 'eli-1:b'], restores: ['eli-1:a'] });
    assert.deepEqual(await refs('הדגל'), ['eli-1:b'], 'a refused record is not stored');
    assert.match(hq.mailbox.get('eli-1:x-rejected')!.body, /אין רשומת זיכרון `eli-1:zz`/, 'the sender hears why');
    remember('eli-1:n', 'התורן: גבוה', { replaces: [], restores: [] });
    assert.deepEqual(await refs('התורן'), ['eli-1:n'], 'an empty list is as if it was not sent');
    remember('eli-1:c', 'הדגל: לבן', { replaces: ['eli-1:a', 'eli-1:b'] });
    assert.deepEqual(await refs('הדגל'), ['eli-1:c'], 'one record may gather all the earlier ones');
  });
});

test('a review date that passed marks the record and hides nothing', async () => {
  await withHq(async ({ hq, clock, remember, recall }) => {
    remember('eli-1:a', 'המנוע: גרסה 3', { review_at: new Date(clock.t + 2 * DAY).toISOString().slice(0, 10) });
    remember('eli-1:b', 'המנוע: שמן');
    assert.ok((await recall('המנוע')).every((i) => i.review_due === undefined));
    clock.advance(2 * DAY);
    const due = (await recall('המנוע')).find((i) => i.ref === 'eli-1:a')!;
    assert.equal(due.review_due, new Date(clock.t).toISOString().slice(0, 10));
    assert.equal((await recall('eli-1:a'))[0]!.review_due, due.review_due);
    assert.match((await hq.ingest.primeRecall('eli', 'גרסה המנוע')).top!.body, /^\(review date \S+ passed, check before you rely on it\)\n/);
    assert.match((await hq.ingest.primeRecall('eli', 'שמן המנוע')).others[0]!, /^eli-1:a \(review date/);
    for (const review_at of ['2027-02-30', 'tomorrow', 7]) assert.throws(() => remember('eli-1:x', 'x', { review_at }), /YYYY-MM-DD/);
    assert.throws(() => remember('eli-1:y', 'x', { review_at: '2027-02-03', file: 'memory/company/x.md' }), /not for a memory file/);
  });
});

test('recall with the id of a record returns that record first and whole, a handoff too', async () => {
  await withHq(async ({ hq, remember, recall }) => {
    remember('eli-1:long', `התחלה ${'מילה '.repeat(300)}סוף`);
    remember('eli-1:other', 'מזכיר את eli-1:long');
    hq.ingest.op({ id: 'eli-1:h', v: 1, ts: new Date().toISOString(), identity: 'eli', shift: 'eli-1', sessionId: null, op: 'handoff', args: { state: 'נגמר' } });
    const items = await recall('eli-1:long');
    assert.deepEqual(items.map((i) => i.ref), ['eli-1:long', 'eli-1:other']);
    assert.match(items[0]!.text, /סוף/);
    assert.equal((await recall('eli-1:h'))[0]!.scope, 'archive');
    assert.deepEqual(await recall('eli-1:none'), []);
  });
});

test('chainOf ends also when the records point at each other', () => {
  assert.deepEqual(chainOf(new Map([['a', 'b'], ['b', 'a']]), 'a'), ['b']);
});
