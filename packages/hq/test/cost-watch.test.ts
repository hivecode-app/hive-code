import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EngineEvent } from '@company/shared';
import { recordTurn } from '../src/cache-use.ts';
import { MIN_TASKS, usualCost } from '../src/cost-watch.ts';
import { ensureRuntimeIdentity, syncOrg } from '../src/org.ts';
import type { ShiftRow } from '../src/shifts.ts';
import { Store } from '../src/store.ts';
import { makeEnv, until } from './helpers.ts';
import { dropAdditions, dropAfterV51 } from './product-schema.ts';

const ORG = `
version: 1
owner: ran
manager: yoav
timezone: Asia/Jerusalem
teams:
  - {id: management, kind: permanent, symbol: account_tree, lead: yoav, members: []}
  - {id: lumo, kind: project, project: lumo, symbol: bolt, lead: dana, members: []}
identities:
  - {id: yoav, name: יואב, title: מנהל, symbol: explore, team: management, reports_to: ran, lifecycle: always-on, resident: true, automations: [{id: cost-watch, what: עלות, enabled: true}]}
  - {id: dana, name: דנה, title: ראש צוות, symbol: bolt, team: lumo, reports_to: yoav, lifecycle: lead}
projects:
  - {id: lumo, name: לומו, status: active, team: lumo}
`;
const USAGE = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 };

async function setup(finished = MIN_TASKS, times?: number) {
  const env = await makeEnv({ org: ORG, noStart: true, ...(times ? { cfg: { costWatch: { times } } } : {}) });
  const { hq } = env;
  syncOrg(hq.store, hq.cfg.companyDir, ['yoav'], 'yoav');
  let seq = 0;
  const spend = (task: number, usd: number) => hq.store.db.prepare(`INSERT INTO turn_cache (shift, seq, identity, task_id, ts, input_tokens,
    cache_read_input_tokens, cache_creation_input_tokens, cost_usd) VALUES ('w1-1', ?, 'w', ?, 1, 1, 1, 1, ?)`).run(++seq, task, usd);
  // The usual task costs $6; one expensive task does not move the median.
  for (let i = 0; i < finished; i++) spend(hq.scheduler.addTask({ title: `t${i}`, project: 'lumo', state: 'done' }).id, i ? 6 : 90);
  ensureRuntimeIdentity(hq.store, { id: 'w1', name: 'w1', title: 'Developer', project: 'lumo', reports_to: 'dana' });
  const task = hq.scheduler.addTask({ title: 'מסך חדש', project: 'lumo', state: 'running', identity: 'w1' });
  const told = () => hq.store.db.prepare(`SELECT to_identity, body, fyi FROM messages WHERE id LIKE 'cost-%'`).all() as { to_identity: string; body: string; fyi: number }[];
  return { env, hq, task, spend, told };
}

test('at 3 times the usual the team lead hears once: the task, how much against the usual, and what its worker does', async () => {
  const { env, hq, task, spend, told } = await setup();
  try {
    assert.equal(usualCost(hq.store), 6);
    hq.store.emit('engine.text', 'w1', { shift: 'w1-1', seq: 1, ev: { kind: 'text', text: 'מתחיל' } });
    hq.store.emit('engine.tool_use', 'w1', { shift: 'w1-1', seq: 2, ev: { kind: 'tool_use', toolUseId: 'a', name: 'Bash', input: { command: 'TOKEN=hunter2 npm test', description: 'מריץ בדיקות' } } });
    hq.store.emit('engine.tool_use', 'w1', { shift: 'w1-1', seq: 3, ev: { kind: 'tool_use', toolUseId: 'b', name: 'Read', input: { file_path: '/x' } } });
    hq.store.emit('engine.text', 'w1', { shift: 'w1-9', seq: 1, ev: { kind: 'text', text: 'שיחה אחרת' } });
    spend(task.id, 17);
    hq.costWatch.sweep();
    assert.deepEqual(told(), []);
    spend(task.id, 1);
    hq.costWatch.sweep();
    const [m] = told();
    assert.deepEqual([m!.to_identity, m!.fyi], ['dana', 1], 'with her next turn');
    assert.match(m!.body, /\(מסך חדש\) צרכה עד עכשיו כ-18\$ במחירון, פי 3\.0 ממשימה רגילה \(כ-6\$\)/);
    assert.match(m!.body, /הדבר האחרון: מריץ בדיקות\n/);
    assert.doesNotMatch(m!.body, /hunter2/);
    spend(task.id, 50);
    hq.costWatch.sweep();
    assert.equal(told().length, 1, 'once a task');
    assert.equal(hq.scheduler.task(task.id)!.state, 'running', 'nothing is stopped');
  } finally { await env.cleanup(); }
});

test('nobody hears about a finished task, with the switch off, or before there is a usual', async () => {
  const { env, hq, task, spend, told } = await setup(MIN_TASKS - 1);
  try {
    spend(task.id, 100);
    hq.costWatch.sweep();
    assert.equal(usualCost(hq.store), null);
    spend(hq.scheduler.addTask({ title: 'last', state: 'done' }).id, 6);
    hq.store.setToggle('yoav/cost-watch', false);
    hq.costWatch.sweep();
    hq.store.setToggle('yoav/cost-watch', true);
    hq.store.db.prepare(`UPDATE tasks SET state = 'done' WHERE id = ?`).run(task.id);
    hq.costWatch.sweep();
    assert.deepEqual(told(), []);
    hq.store.db.prepare(`UPDATE tasks SET state = 'running' WHERE id = ?`).run(task.id);
    hq.costWatch.sweep();
    assert.equal(told().length, 1);
  } finally { await env.cleanup(); }
});

test('a cancelled task is not a usual one, and small amounts keep a decimal', async () => {
  const { env, hq, task, spend, told } = await setup();
  try {
    for (let i = 0; i < 15; i++) spend(hq.scheduler.addTask({ title: `c${i}`, state: 'done', labels: ['cancelled'] }).id, 0.5);
    assert.equal(usualCost(hq.store), 6);
    hq.store.db.prepare('UPDATE turn_cache SET cost_usd = cost_usd / 20').run();
    spend(task.id, 1.2);
    hq.costWatch.sweep();
    assert.match(told()[0]!.body, /כ-1\.2\$ במחירון, פי 4\.0 ממשימה רגילה \(כ-0\.3\$\)/);
  } finally { await env.cleanup(); }
});

test('a limit that is not over 1 falls back to the default', async () => {
  const { env, hq } = await setup(MIN_TASKS, 0.5);
  try { assert.equal(hq.cfg.costWatch!.times, undefined); } finally { await env.cleanup(); }
});

test('costWatch.times sets the limit', async () => {
  const { env, hq, task, spend, told } = await setup(MIN_TASKS, 2);
  try {
    spend(task.id, 12);
    hq.costWatch.sweep();
    assert.equal(told().length, 1);
  } finally { await env.cleanup(); }
});

test('a turn costs the step of the running total, and a new run counts from zero', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    hq.mailbox.tell({ msg_id: 'm-1', to: 'eli', body: 'שלום' });
    await until(() => hq.mailbox.get('m-1')?.state === 'delivered');
    const costs = () => hq.store.db.prepare('SELECT cost_usd FROM turn_cache ORDER BY seq').pluck().all() as (number | null)[];
    env.launcher.hosts.get('eli-1')!.event({ kind: 'result', subtype: 'success', isError: false, costUsd: 2, usage: USAGE } as EngineEvent);
    await until(() => costs().length === 1, 3000, 'recorded from the engine');
    const row = hq.shifts.get('eli-1')!;
    const at = hq.store.db.prepare('SELECT MAX(seq) FROM turn_cache').pluck().get() as number;
    const turn = (r: ShiftRow, n: number, usd?: number) => recordTurn(hq.store, r, at + n, 1, 0, USAGE, 1000, usd);
    turn(row, 1, 5);
    turn(row, 1, 5); // replayed
    turn({ ...row, run_start_seq: at + 2 }, 3, 6);
    turn({ ...row, run_start_seq: at + 2 }, 4); // Codex: no cost
    assert.deepEqual(costs(), [2, 3, 6, null]);
  } finally { await env.cleanup(); }
});

const migrate = (s: Store) => (s as unknown as { migrate(): void }).migrate();
const COSTS = 'SELECT shift, seq, cost_usd c, cost_total t FROM turn_cache ORDER BY shift, seq';

/** Turns from before the cost columns, in turn_cache and in the log. */
function oldTurns(s: Store, version = 69): void {
  if (version === 51) dropAfterV51(s); else dropAdditions(s);
  const put = s.db.prepare(`INSERT INTO turn_cache (shift, seq, identity, ts, input_tokens, cache_read_input_tokens, cache_creation_input_tokens) VALUES (?, ?, 'w', 1, 1, 1, 1)`);
  const result = (shift: string, seq: number, costUsd?: number) => { put.run(shift, seq); s.emit('engine.result', 'w', { shift, seq, ev: { kind: 'result', costUsd } }); };
  const start = (shift: string) => s.emit('shift.state', 'w', { shift, state: 'starting' });
  start('a'); result('a', 1, 2); start('b'); result('b', 1, 1); result('a', 2, 5);
  start('a'); result('a', 3, 6); result('b', 2);
}
const FILLED = [
  { shift: 'a', seq: 1, c: 2, t: 2 }, { shift: 'a', seq: 2, c: 3, t: 5 }, { shift: 'a', seq: 3, c: 6, t: 6 },
  { shift: 'b', seq: 1, c: 1, t: 1 }, { shift: 'b', seq: 2, c: null, t: null }];

for (const version of [51, 69]) {
  test(`turn-cost on a store at v${version}: filled from the log once, and the data stays`, () => {
    const s = new Store(':memory:');
    try {
      oldTurns(s, version);
      if (version === 69) s.db.exec(`CREATE TABLE theirs (x TEXT); INSERT INTO theirs VALUES ('kept'); ALTER TABLE turn_cache ADD COLUMN theirs TEXT DEFAULT 'kept'`);
      s.db.pragma(`user_version = ${version}`);
      migrate(s);
      assert.equal(s.schemaVersion, 69);
      assert.deepEqual(s.db.prepare(COSTS).all(), FILLED);
      assert.ok(s.db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'turn_cache_task'`).get());
      if (version === 69) {
        assert.deepEqual(s.db.prepare('SELECT x FROM theirs').pluck().all(), ['kept']);
        assert.deepEqual(s.db.prepare('SELECT DISTINCT theirs FROM turn_cache').pluck().all(), ['kept']);
      }
      s.db.exec('UPDATE turn_cache SET cost_usd = 9');
      migrate(s);
      assert.deepEqual(s.db.prepare('SELECT DISTINCT cost_usd FROM turn_cache').pluck().all(), [9], 'not filled again');
    } finally { s.close(); }
  });
}

test('a store that ran #92 as v52 goes back to 51 with its costs and on from there; past 52 it is refused; a store past the real v52 is left alone', () => {
  const s = new Store(':memory:');
  try {
    oldTurns(s, 51);
    s.db.pragma('user_version = 69');
    migrate(s); // the costs, as #92 filled them
    s.db.exec(`DELETE FROM meta WHERE key LIKE 'addition:%' AND key NOT IN ('addition:documents','addition:lease-run-key','addition:rest-compact')`);
    s.db.pragma('user_version = 53');
    assert.throws(() => migrate(s), /schema 53 .*#92/);
    s.db.pragma('user_version = 52');
    migrate(s);
    assert.equal(s.schemaVersion, 69);
    assert.ok(s.db.prepare(`SELECT 1 FROM pragma_table_info('error_signatures') WHERE name = 'area'`).get(), 'the real v52 ran');
    assert.deepEqual(s.db.prepare(COSTS).all(), FILLED);
    migrate(s);
    assert.equal(s.schemaVersion, 69);
  } finally { s.close(); }
});
