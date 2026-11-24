// Task 2335: a statement that walks a whole history table fails where it is prepared (scan-guard.ts), and the queries that
// froze hq on 19/11 are planned by index.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { Store } from '../src/store.ts';
import { ALLOWED, guardScans, historyNames, params, plan, walksHistory } from '../src/scan-guard.ts';
import { PENDING_MEMORY_OPS } from '../src/memory-files.ts';
import { OPEN_TEAM_OPS } from '../src/task-product.ts';

test('params: positional, numbered and named, not inside a string literal', () => {
  assert.deepEqual(params(`SELECT * FROM t WHERE a = ? AND b = '?' AND c = @x AND d = :y AND e = "@z"`), { positional: 1, named: ['x', 'y'] });
  assert.deepEqual(params('SELECT ?2, ?1'), { positional: 2, named: [] });
});

test('walksHistory: a SCAN of a history table, by its name or its alias, through an index too; not a SEARCH, not another table', () => {
  const names = historyNames('SELECT 1 FROM ops o JOIN tasks t ON t.id = o.id WHERE EXISTS (SELECT 1 FROM events)');
  assert.equal(walksHistory('SCAN o', names), 'ops');
  assert.equal(walksHistory('SCAN events', names), 'events');
  assert.equal(walksHistory('SCAN t', names), null);
  // A walk through an index reads every row in its order (company-day.ts read all of messages by messages_from_at).
  assert.equal(walksHistory('SCAN o USING INDEX ops_recall', names), 'ops');
  assert.equal(walksHistory('SCAN o USING COVERING INDEX ops_identity', names), 'ops');
  assert.equal(walksHistory('SEARCH o USING INDEX ops_identity (identity=?)', names), null);
  // A range on the key open at one end reads to the end of the table; from 0 (a cursor in memory, after a start) that is
  // all of it. With a LIMIT it stops (usage.ts seqAt, the app's replay).
  assert.equal(walksHistory('SEARCH o USING INTEGER PRIMARY KEY (rowid>?)', names), 'ops');
  assert.equal(walksHistory('SEARCH events USING INTEGER PRIMARY KEY (rowid>=?)', names), 'events');
  assert.equal(walksHistory('SEARCH events USING INTEGER PRIMARY KEY (rowid<?)', names), 'events');
  assert.equal(walksHistory('SEARCH events USING INTEGER PRIMARY KEY (rowid>?)', names, true), null);
  assert.equal(walksHistory('SEARCH events USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)', names), null);
  assert.equal(walksHistory('SEARCH o USING INTEGER PRIMARY KEY (rowid=?)', names), null);
});

test('historyNames: a comma join, a quoted name, and an alias that starts like a keyword', () => {
  assert.equal(historyNames('SELECT 1 FROM tasks t, ops o WHERE o.id = t.id').get('o'), 'ops');
  assert.equal(historyNames('SELECT 1 FROM "events" e').get('e'), 'events');
  assert.equal(historyNames('SELECT 1 FROM `ops`').get('ops'), 'ops');
  assert.equal(historyNames('SELECT 1 FROM messages notes').get('notes'), 'messages');
  assert.equal(historyNames('SELECT 1 FROM messages ordered').get('ordered'), 'messages');
  assert.equal(historyNames('SELECT 1 FROM messages WHERE 1').has('WHERE'), false);
  assert.equal(historyNames('SELECT 1 FROM ops_x').size, 0);
});

test('guardScans: a statement that walks all of a history table throws where it is prepared, and fails the process', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE ops (id TEXT PRIMARY KEY, op TEXT, args TEXT); CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT)');
  const code = process.exitCode;
  const err = console.error;
  console.error = () => {};
  try {
    guardScans(db, { mine: () => true });
    assert.throws(() => db.prepare(`SELECT * FROM ops WHERE json_extract(args, '$.file') = ?`), /walks all of `ops`/);
    assert.equal(process.exitCode, 1);
    process.exitCode = code;
    db.prepare('SELECT * FROM ops WHERE id = ?'); // by its key
    db.prepare('SELECT * FROM tasks'); // not history
    assert.equal(process.exitCode, code);
  } finally {
    console.error = err;
    process.exitCode = code;
  }
});

test('guardScans: a statement a test prepares to read the store is not judged, only hq\'s', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE ops (id TEXT PRIMARY KEY, op TEXT, args TEXT)');
  guardScans(db);
  db.prepare(`SELECT * FROM ops WHERE op LIKE 'x%'`);
});

test('guardScans: ALLOWED takes a statement by the start of its SQL; report mode only prints', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY, ts INTEGER, type TEXT, data TEXT)');
  guardScans(db, { allowed: [{ sql: 'SELECT COUNT(*) FROM events', why: 'test' }], mine: () => true });
  db.prepare('SELECT COUNT(*) FROM events WHERE ts > ?');
  const other = new Database(':memory:');
  other.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY, ts INTEGER, type TEXT, data TEXT)');
  const err = console.error;
  const said: string[] = [];
  console.error = (m: string) => { said.push(m); };
  const code = process.exitCode;
  try {
    guardScans(other, { mode: 'report', mine: () => true });
    other.prepare('SELECT * FROM events WHERE ts > ?');
  } finally { console.error = err; }
  assert.equal(said.length, 1);
  assert.equal(process.exitCode, code);
});

test('the queries that froze hq on 19/11 are planned by index (task 2335)', () => {
  const store = new Store(':memory:');
  const db = store.db;
  const uses = (sql: string, index: string) => {
    const p = plan(db, sql).join('\n');
    assert.ok(p.includes(index), `${index} not in the plan of ${sql}:\n${p}`);
  };
  uses(PENDING_MEMORY_OPS, 'ops_memory_file');
  uses(`SELECT id, identity, op, args FROM ops WHERE op IN ('remember','handoff') ORDER BY received_at DESC LIMIT 2000`, 'ops_recall');
  uses(`SELECT 1 FROM events WHERE type IN ('task.new','task.state','task.awaiting','task.labels','task.priority')
    AND json_extract(data, '$.id') = ? AND type = 'task.state' AND json_extract(data, '$.state') = 'running' LIMIT 1`, 'events_task_activity');
  uses(`SELECT delivered_at AS t FROM messages WHERE to_identity = ? AND delivered_at IS NOT NULL AND delivered_at <= ? AND priority != 'now'
    ORDER BY delivered_at DESC LIMIT 1`, 'messages_to_delivered');
  uses(`SELECT ts FROM events WHERE identity = ? AND type = 'engine.result' ORDER BY seq DESC LIMIT 1`, 'events_identity_type');
  uses(`SELECT * FROM ops o WHERE op = 'open_ticket' AND NOT EXISTS
    (SELECT 1 FROM messages m WHERE m.id IN (o.id || '-ticket', o.id || '-ticket-failed'))`, 'ops_open_ticket');
  uses(`SELECT id, from_identity f, to_identity t, kind, created_at ts FROM messages WHERE created_at >= ? AND created_at < ?
    AND kind != 'note' ORDER BY created_at, rowid`, 'messages_day');
  const backfill = plan(db, `SELECT json_extract(args, '$.pr') AS pr FROM ops
    WHERE identity = ? AND op = 'status' AND received_at BETWEEN ? AND ? AND json_extract(args, '$.pr') LIKE ?
    UNION ALL SELECT json_extract(args, '$.pr') AS pr FROM ops
    WHERE op = 'close_team' AND received_at BETWEEN ? AND ? AND json_extract(args, '$.team') IN (?, ?) AND json_extract(args, '$.pr') LIKE ?`).join('\n');
  assert.ok(backfill.includes('ops_identity') && backfill.includes('ops_close_team') && !/^SCAN/m.test(backfill), backfill);
  // A new index must not take over a query tuned for another (store.ts v53): pending mail stays on messages_to.
  uses(`SELECT * FROM messages WHERE to_identity = ? AND state = 'queued'`, 'messages_to');
  uses(`SELECT from_identity, to_identity, body, created_at FROM messages
    WHERE (from_identity = ? OR to_identity = ?) AND kind != 'note' ORDER BY created_at DESC, rowid DESC LIMIT 20`, 'messages_pair');
  store.db.close();
});

test('the task list\'s first read after a start is by index, not every `ops` row from rowid 0 (task 2545)', () => {
  const store = new Store(':memory:');
  // 24/11: the first /api/tasks after a deploy froze hq 46 seconds, reading all of `ops` for its open_team calls.
  assert.ok(ALLOWED.some((a) => OPEN_TEAM_OPS.startsWith(a.sql)), 'the statement openOps prepares is the one allowed');
  const p = plan(store.db, OPEN_TEAM_OPS).join('\n');
  assert.ok(p.includes('ops_open_team') && !/INTEGER PRIMARY KEY/.test(p), p);
  // What it was: a SEARCH by the key from 0, which the guard now counts as a walk of the table.
  const was = plan(store.db, `SELECT rowid, id, json_extract(ack, '$.result.task') AS task FROM ops WHERE rowid > ? AND op = 'open_team'`);
  assert.ok(was.some((l) => walksHistory(l, historyNames('FROM ops')) === 'ops'), was.join('\n'));
  store.db.close();
});
