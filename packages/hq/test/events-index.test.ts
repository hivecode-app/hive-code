// task 1505: no read of the event log on hq's paths is a scan of all of it. On 08/11 the log was 2.6GB, and a read of it
// on the event loop, with memory short and its pages on disk, was 11 minutes of a frozen hq. Every statement these paths
// prepare against `events` is planned here (EXPLAIN QUERY PLAN), with the indexes of v44 (events_type, events_identity_type).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import { usage } from '../src/usage.ts';
import { board } from '../src/board.ts';
import { recordPrMerged } from '../src/merged.ts';
import { companyDay } from '../src/company-day.ts';

test('the reads of the event log go through an index, never a scan of it', async () => {
  const env = await makeEnv();
  try {
    const { hq, cfg } = env;
    const db = hq.store.db;
    const seen = new Set<string>();
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => { if (/\bFROM events\b/.test(sql)) seen.add(sql); return prepare(sql); }) as typeof db.prepare;
    try {
      hq.store.emit('task.state', null, { id: 1, state: 'running' });
      usage(hq.store, ['claude'], (id) => id);
      hq.home.current();
      board(hq.store);
      recordPrMerged(hq.store, { project: 'agent-company', repo: 'hivecode-app/hive-code', number: 7, title: null, by: 'eli' } as Parameters<typeof recordPrMerged>[1]);
      hq.scheduler.markCancelled(1);
      companyDay(hq.store, cfg.companyDir, 'Asia/Jerusalem', '2026-11-08');
    } finally { db.prepare = prepare as typeof db.prepare; }
    assert.ok(seen.size >= 5, `the paths read the log (${seen.size})`);
    for (const sql of seen) {
      const params = (sql.match(/\?/g) ?? []).map(() => null);
      const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);
      // Any SCAN of events reads all of it (the table, or a whole index of it); only a SEARCH reads a part.
      assert.ok(!plan.some((d) => /^SCAN events\b/.test(d)), `${sql.replace(/\s+/g, ' ').slice(0, 160)}\n  → ${plan.join(' / ')}`);
    }
  } finally { await env.cleanup(); }
});

test('pruneEvents: what is older than the month goes, by seq, and the rest stays', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const day = 86_400_000;
    hq.store.emit('engine.delta', 'eli', { n: 1 });
    hq.store.emit('task.state', null, { id: 1, state: 'running' });
    clock.advance(10 * day);
    hq.store.emit('engine.delta', 'eli', { n: 2 });
    const mid = hq.store.emit('task.state', null, { id: 2, state: 'running' }).seq;
    clock.advance(25 * day);
    hq.store.emit('task.state', null, { id: 3, state: 'running' });
    const before = (hq.store.db.prepare('SELECT MIN(seq) s FROM events').get() as { s: number }).s;
    assert.ok(before < mid);
    await hq.store.pruneEvents();
    const left = hq.store.db.prepare(`SELECT type, json_extract(data, '$.id') id FROM events WHERE type IN ('task.state', 'engine.delta') ORDER BY seq`).all();
    assert.deepEqual(left, [{ type: 'task.state', id: 2 }, { type: 'task.state', id: 3 }], 'older than 30 days, and deltas older than a day');
    clock.advance(40 * day);
    await hq.store.pruneEvents();
    assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'task.state'`).get() as { n: number }).n, 0, 'all of them old: all go');
  } finally { await env.cleanup(); }
});

test('task 2361: a worker\'s turns (engine.*) leave the log after a week, every engine type, in steps, and the rest stays', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const day = 86_400_000;
    const kinds = ['engine.other', 'engine.result', 'engine.text', 'engine.tool_result', 'engine.tool_use', 'engine.zz_new'];
    for (const k of kinds) for (let i = 0; i < 4; i++) hq.store.emit(k, 'eli', { shift: 's1', n: i });
    hq.store.emit('task.state', null, { id: 1, state: 'running' });
    hq.store.emit('enginex.other', 'eli', {}); // only the engine.* prefix
    clock.advance(6 * day);
    for (const k of kinds) hq.store.emit(k, 'eli', { shift: 's1', n: 'six days' });
    clock.advance(2 * day); // the first ones are 8 days old, the second 2 days
    const count = (sql: string) => (hq.store.db.prepare(sql).get() as { n: number }).n;
    const engine = `SELECT COUNT(*) n FROM events WHERE type LIKE 'engine.%'`;
    // 3 a step, at most 10 a call, across the types: the 24 old ones over three calls.
    assert.equal(await hq.store.pruneEngineEvents(7 * day, 3, 10), 10);
    assert.equal(await hq.store.pruneEngineEvents(7 * day, 3, 10), 10);
    assert.equal(await hq.store.pruneEngineEvents(7 * day, 3, 10), 4);
    assert.equal(await hq.store.pruneEngineEvents(7 * day, 3, 10), 0);
    assert.deepEqual(hq.store.db.prepare(`SELECT type, json_extract(data, '$.n') n FROM events WHERE type LIKE 'engine.%' ORDER BY seq`).all(),
      kinds.map((type) => ({ type, n: 'six days' })), 'the last week stays, of every type');
    assert.equal(count(engine), kinds.length);
    assert.equal(count(`SELECT COUNT(*) n FROM events WHERE type IN ('task.state', 'enginex.other')`), 2, 'other types are not touched');
    // The default is a week.
    clock.advance(4 * day);
    assert.equal(await hq.store.pruneEngineEvents(), 0, 'six days old: inside the week');
    clock.advance(2 * day);
    assert.equal(await hq.store.pruneEngineEvents(), kinds.length);
    // The plans of its statements: HQ_SCAN_GUARD fails a walk of events where it is prepared.
  } finally { await env.cleanup(); }
});

test('task 1547: probe results older than two days leave the log in steps, by the type index, and the rest stays', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const day = 86_400_000;
    for (let i = 0; i < 25; i++) hq.store.emit('probe.result', 'rotem', { probe: `p${i}`, ok: true });
    hq.store.emit('task.state', null, { id: 1, state: 'running' });
    clock.advance(3 * day);
    for (let i = 0; i < 3; i++) hq.store.emit('probe.result', 'rotem', { probe: `new${i}`, ok: true });
    const count = () => (hq.store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'probe.result'`).get() as { n: number }).n;
    // 10 a step, at most 20 a call: two steps now, the rest on the next call.
    assert.equal(await hq.store.pruneProbeEvents(2 * day, 10, 20), 20);
    assert.equal(count(), 8);
    assert.equal(await hq.store.pruneProbeEvents(2 * day, 10, 20), 5);
    assert.deepEqual(hq.store.db.prepare(`SELECT json_extract(data, '$.probe') p FROM events WHERE type = 'probe.result' ORDER BY seq`).all(),
      [{ p: 'new0' }, { p: 'new1' }, { p: 'new2' }], 'the last two days stay');
    assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'task.state'`).get() as { n: number }).n, 1, 'other types are not touched');
    assert.equal(await hq.store.pruneProbeEvents(2 * day, 10, 20), 0);
    for (const sql of [`SELECT seq, ts FROM events WHERE type = 'probe.result' ORDER BY seq LIMIT ?`, `DELETE FROM events WHERE type = 'probe.result' AND seq <= ?`]) {
      const plan = (hq.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(null) as { detail: string }[]).map((r) => r.detail);
      assert.ok(!plan.some((d) => /^SCAN events\b/.test(d)), `${sql} → ${plan.join(' / ')}`);
    }
  } finally { await env.cleanup(); }
});

test('task 3809: the probes\' samples past a week go in steps from the oldest, never by a read of the whole table, and a step that was slow is followed by a smaller one', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { db } = hq.store;
    const day = 86_400_000;
    const fill = (n: number) => {
      const r = db.prepare('INSERT INTO probe_results (probe_id, ok, ts) VALUES (?, 1, ?)');
      const s = db.prepare('INSERT INTO root_samples (cluster, key, ts, value) VALUES (?, ?, ?, 1)');
      for (let i = 0; i < n; i++) { r.run(`p${i % 3}`, clock.t); s.run('c1', `k${i % 3}`, clock.t); }
    };
    fill(200);
    await hq.probes.prune(); // with hq's own prepare: HQ_SCAN_GUARD plans its statements
    clock.advance(8 * day); fill(5);
    const steps: number[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      const st = prepare(sql);
      if (/^SELECT rowid AS k, ts FROM root_samples/.test(sql)) {
        const all = st.all.bind(st);
        (st as any).all = (n: number) => { steps.push(n); const until = performance.now() + (steps.length === 3 ? 80 : 0); while (performance.now() < until); return all(n); };
      }
      return st;
    }) as typeof db.prepare;
    try { await hq.probes.prune(); } finally { db.prepare = prepare as typeof db.prepare; }
    const n = (t: string) => (db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;
    assert.deepEqual([n('probe_results'), n('root_samples')], [5, 5], 'the last week stays');
    assert.equal(steps[0], 10);
    assert.ok(steps[3]! < steps[2]!, `after 80 ms, a smaller step: ${steps}`);
  } finally { await env.cleanup(); }
});
