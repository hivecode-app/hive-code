// A round of small writes is one transaction. Each on its own was a commit that wrote its pages to the WAL again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { makeEnv, until } from './helpers.ts';
import type { Store } from '../src/store.ts';

/** Pages written to the WAL by `fn`. */
async function frames(store: Store, fn: () => unknown): Promise<number> {
  store.db.pragma('wal_autocheckpoint = 0');
  store.db.pragma('wal_checkpoint(TRUNCATE)');
  await fn();
  return (store.db.pragma('wal_checkpoint(PASSIVE)') as { log: number }[])[0]!.log;
}

test('together: one commit; a throw keeps what was written until it and is passed on; one inside another is one', async () => {
  const env = await makeEnv({ noStart: true });
  try {
    const { store } = env.hq;
    const n = () => (store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 't'`).get() as { n: number }).n;
    const many = () => { for (let i = 0; i < 50; i++) store.emit('t', null, i); };
    const alone = await frames(store, many), grouped = await frames(store, () => store.together(many));
    assert.equal(n(), 100);
    assert.ok(grouped * 5 < alone, `${grouped} pages instead of ${alone}`);

    assert.throws(() => store.together(() => { store.emit('t', null, 'kept'); throw new Error('second write'); }), /second write/);
    assert.equal(n(), 101);
    assert.equal(store.db.inTransaction, false);
    store.together(() => { store.emit('t', null, 1); store.together(() => store.emit('t', null, 2)); });
    assert.equal(n(), 103);
  } finally { await env.cleanup(); }
});

test('together waits for a writer of another process, also when it reads first', async () => {
  const env = await makeEnv({ noStart: true });
  const { store } = env.hq;
  const child = spawn(process.execPath, ['-e', `const db = new (require('better-sqlite3'))(process.argv[1]); db.exec('BEGIN IMMEDIATE');
    db.prepare("INSERT INTO events (ts, type, data) VALUES (1, 'other', 'null')").run();
    console.log('held'); setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);`, store.db.name], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await once(child.stdout, 'data');
    store.together(() => { store.db.prepare('SELECT COUNT(*) FROM events').get(); store.emit('t', null, 1); });
    assert.deepEqual(store.db.prepare(`SELECT type FROM events WHERE type IN ('t', 'other') ORDER BY seq`).pluck().all(), ['other', 't']);
  } finally { child.kill(); await env.cleanup(); }
});

const CHARTER = `# p\n\n\`\`\`yaml\nprobes:\n${Array.from({ length: 30 }, (_, i) => `  - {id: s${i}, http: "http://127.0.0.1:1/${i}", every: 1m, fail_after: 3}`).join('\n')}\n\`\`\`\n`;

test('a round of probes is written in one commit, and one that fails to record keeps those before it', async () => {
  const env = await makeEnv({ projects: { lumo: CHARTER } });
  try {
    const { hq, clock } = env;
    hq.probes.witness = null;
    hq.probes.run = async () => ({ ok: true, status: 200, latencyMs: 40, error: null });
    await hq.probes.tick();
    const results = () => (hq.store.db.prepare('SELECT COUNT(*) n FROM probe_results').get() as { n: number }).n;
    const before = results();
    const probes = hq.probes as unknown as { record: (...a: unknown[]) => unknown };
    const record = probes.record;
    const open: boolean[] = [];
    probes.record = function (this: unknown, ...a: unknown[]) { open.push(hq.store.db.inTransaction); return record.apply(this, a); };
    clock.advance(61_000);
    await hq.probes.tick();
    assert.equal(results() - before, 30);
    assert.deepEqual([open.length, open.every(Boolean)], [30, true]);

    let left = 3;
    probes.record = function (this: unknown, ...a: unknown[]) { if (!left--) throw new Error('bad outcome'); return record.apply(this, a); };
    clock.advance(61_000);
    await assert.rejects(hq.probes.tick(), /bad outcome/);
    assert.equal(results() - before, 33);
  } finally { await env.cleanup(); }
});

test('pings: one write for the round, each shift with the time it answered', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    for (const id of ['eli', 'rotem']) hq.mailbox.tell({ msg_id: `m-${id}`, to: id, body: 'שלום' });
    await until(() => ['eli-1', 'rotem-1'].every((id) => hq.shifts.get(id)?.state === 'live'), 'live');
    const conns = (hq.shifts as unknown as { conns: Map<string, { claudePing: (ms: number) => Promise<boolean> }> }).conns;
    let second!: () => void;
    const start = clock.t;
    conns.get('eli-1')!.claudePing = async () => true;
    conns.get('rotem-1')!.claudePing = () => new Promise((r) => { second = () => r(true); });
    const real = hq.store.together.bind(hq.store);
    let writes = 0;
    hq.store.together = (fn) => { writes++; real(fn); };
    const round = hq.shifts.pingAll();
    await new Promise((r) => setImmediate(r));
    clock.advance(2000);
    second();
    await round;
    assert.equal(writes, 1);
    assert.deepEqual(['eli-1', 'rotem-1'].map((id) => hq.shifts.get(id)!.last_ping_ok_at), [start, start + 2000]);

    // One whose ping fails does not lose the others' answers, and the failure is still passed on.
    clock.advance(5000);
    conns.get('rotem-1')!.claudePing = async () => { throw new Error('socket'); };
    await assert.rejects(hq.shifts.pingAll(), /socket/);
    assert.equal(hq.shifts.get('eli-1')!.last_ping_ok_at, start + 7000);
  } finally { await env.cleanup(); }
});
