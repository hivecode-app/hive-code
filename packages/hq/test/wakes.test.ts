// Task 1955: a wake at a time a worker committed to, kept in hq.db (wakes.ts), reaches it after a rest, after a
// rotation, and with no turn the one who opened the task hears it. No rest wake comes before it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WalEntry } from '@company/shared';
import { LOW_ASK } from '../src/inbox.ts';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { hhmm } from '../src/timezone.ts';

const MIN = 60_000;
let n = 0;
const op = (env: TestEnv, identity: string, args: Record<string, unknown>) =>
  env.hq.ingest.op({ id: `${identity}-1:w${++n}`, v: 1, ts: '', identity, shift: `${identity}-1`, sessionId: null, op: 'status', args } as WalEntry);
const iso = (t: number) => new Date(t).toISOString();

/** A task worker live on its task, its brief handled, opened by ac-ceo. */
async function onTask(env: TestEnv) {
  const { hq } = env;
  const t = hq.scheduler.addTask({ title: 'hq: בדיקות על המכשיר', project: 'agent-company', labels: ['opened-by:ac-ceo'] });
  const who = `agent-company-t${t.id}`;
  const sid = `${who}-1`;
  await until(() => hq.shifts.get(sid)?.state === 'live', 'task shift live');
  hq.watchdog.procCheck = () => hq.shifts.get(sid)!.proc_start;
  hq.store.db.prepare(`UPDATE messages SET state = 'handled' WHERE to_identity = ?`).run(who);
  return { t, who, sid };
}

/** Idle past restAfterMs: the watchdog rests it. */
async function rest(env: TestEnv, taskId: number) {
  env.clock.advance(21 * MIN);
  await env.hq.shifts.pingAll();
  await env.hq.watchdog.sweep();
  assert.equal(env.hq.scheduler.task(taskId)!.state, 'resting');
}

const wakeMsgs = (env: TestEnv, to: string) => env.hq.store.db.prepare(`SELECT id, body, state, shift_id FROM messages WHERE to_identity = ? AND from_identity = 'hq' AND id LIKE 'wake-%' ORDER BY created_at`).all(to) as { id: string; body: string; state: string; shift_id: string | null }[];
const restWakes = (env: TestEnv, to: string) => (env.hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE to_identity = ? AND id LIKE 'task-%-rest-wake-%'`).get(to) as { n: number }).n;

test('rest, and a wake at T: the worker rested, no rest wakes come before T, and at T hq brings its shift up with the reason', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock, launcher } = env;
    const { t, who } = await onTask(env);
    const T = clock.now() + 3 * 60 * MIN;
    const ack = op(env, who, { state: 'working', wake_at: iso(T), wake_reason: 'להריץ את הבדיקות על המכשיר' });
    assert.equal((ack.result as { wake: { at: number } }).wake.at, T);
    await rest(env, t.id);
    assert.equal(hq.wakes.next(who)!.at, T, 'kept in hq.db, not in the session');
    // The app shows it on the task, in his zone (org.yaml timezone), with the words and icon it has.
    const open = hq.openTasks().find((o) => o.id === t.id)!;
    assert.equal(open.reason, `ממתין עד ${hhmm(T, hq.timeZone())}`);
    assert.equal(open.wake_at, T);
    // Before T: every sweep for two and a half hours, and not one rest wake.
    for (let m = 21; m + 5 < 180; m += 5) { clock.advance(5 * MIN); await hq.scheduler.sweep(); }
    assert.equal(restWakes(env, who), 0, 'no rest wakes while it waits for its own time');
    assert.deepEqual(wakeMsgs(env, who), []);
    assert.equal(hq.scheduler.task(t.id)!.state, 'resting');
    clock.advance(5 * MIN);
    await hq.scheduler.sweep();
    const [w] = wakeMsgs(env, who);
    assert.ok(w, 'woken at T');
    assert.match(w.body, /להריץ את הבדיקות על המכשיר/);
    assert.equal((hq.mailbox.get(w.id)!).priority, 'now');
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 'its shift came up');
    assert.equal(launcher.launches.at(-1)!.resume, true);
    assert.equal(hq.wakes.next(who), null);
  } finally { await env.cleanup(); }
});

test('rotation, and a wake at T: the session that set it is gone, and the next shift gets it', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { who, sid } = await onTask(env);
    const T = clock.now() + 60 * MIN;
    op(env, who, { state: 'working', wake_at: iso(T), wake_reason: 'לבדוק את ה-CI' });
    await hq.shifts.stop(sid, 'rotation', hq.shifts.get(sid)!.started_at);
    await hq.shifts.request(who, { reason: 'rotation' });
    const next = hq.shifts.current(who)!;
    assert.notEqual(next.id, sid);
    await until(() => hq.shifts.get(next.id)?.state === 'live', 'the next shift live');
    clock.advance(61 * MIN);
    await hq.scheduler.sweep();
    const [w] = wakeMsgs(env, who);
    assert.ok(w, 'woken at T');
    await until(() => hq.mailbox.get(w.id)!.shift_id === next.id, 'reached the new shift');
  } finally { await env.cleanup(); }
});

test('no turn takes the wake 10 minutes after T: whoever opened the task hears it, once, and not the owner', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { t, who } = await onTask(env);
    const T = clock.now() + 40 * MIN;
    op(env, who, { state: 'working', wake_at: iso(T), wake_reason: 'להריץ בדיקות' });
    await rest(env, t.id);
    hq.mailbox.deliveryPaused = true; // its shift never takes it
    clock.advance(20 * MIN);
    await hq.scheduler.sweep();
    const [w] = wakeMsgs(env, who);
    assert.equal(w!.state, 'queued');
    const esc = () => env.hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'wake-%-escalation'`).all() as { to_identity: string; body: string }[];
    clock.advance(9 * MIN);
    await hq.scheduler.sweep();
    assert.deepEqual(esc(), [], 'not before 10 minutes');
    clock.advance(2 * MIN);
    await hq.scheduler.sweep();
    await hq.scheduler.sweep();
    const e = esc();
    assert.equal(e.length, 1);
    assert.equal(e[0]!.to_identity, 'ac-ceo', 'whoever opened the task');
    assert.match(e[0]!.body, /"להריץ בדיקות".*אף turn לא לקח אותה/);
    assert.equal(hq.wakes.get(Number(w!.id.slice('wake-'.length)))!.outcome, 'escalated');
  } finally { await env.cleanup(); }
});

test('a wake that a turn took closes without escalation; a wake on a task that closed is dropped', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { t, who } = await onTask(env);
    op(env, who, { state: 'working', wake_at: iso(clock.now() + 30 * MIN), wake_reason: 'א' });
    op(env, who, { state: 'working', wake_at: iso(clock.now() + 50 * MIN), wake_reason: 'ב' });
    op(env, who, { state: 'working', wake_at: iso(clock.now() + 40 * MIN), wake_reason: 'א' });
    assert.deepEqual(hq.wakes.pending(who, 'worker').map((w) => w.reason), ['א', 'ב'], 'the same reason is an update');
    clock.advance(41 * MIN);
    await hq.scheduler.sweep();
    const [w] = wakeMsgs(env, who);
    hq.store.db.prepare(`UPDATE messages SET state = 'seen' WHERE id = ?`).run(w!.id);
    clock.advance(11 * MIN);
    await hq.scheduler.sweep();
    assert.equal(hq.wakes.get(Number(w!.id.slice('wake-'.length)))!.outcome, 'taken');
    assert.equal(env.hq.store.db.prepare(`SELECT 1 FROM messages WHERE id LIKE 'wake-%-escalation'`).get(), undefined);
    // ב was at +50, already sent in the same sweep; one more, then the task closes before it is due.
    op(env, who, { state: 'working', wake_at: iso(clock.now() + 60 * MIN), wake_reason: 'ג' });
    hq.scheduler.setTaskState(t.id, 'done');
    await hq.scheduler.sweep();
    assert.equal(hq.wakes.pending(who).length, 0);
  } finally { await env.cleanup(); }
});

test('a wake whose turn Claude refused for quota was not taken: it goes again under a new id, and the opener hears when (task 3396)', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { who } = await onTask(env);
    op(env, who, { state: 'working', wake_at: iso(clock.now() + 10 * MIN), wake_reason: 'לשחרר את 0.3.363' });
    clock.advance(11 * MIN);
    await hq.scheduler.sweep();
    const [w] = wakeMsgs(env, who);
    const id = Number(w!.id.slice('wake-'.length));
    // The turn "took" it (an echo, so seen) and the sweep closed it, before the refusal came in.
    hq.store.db.prepare(`UPDATE messages SET state = 'seen' WHERE id = ?`).run(w!.id);
    await hq.scheduler.sweep();
    assert.equal(hq.wakes.get(id)!.outcome, 'taken');
    const reopen = clock.now() + 8 * 60 * MIN;
    hq.wakes.requeue(w!.id, reopen, '"You\'ve hit your weekly limit"');
    const again = hq.wakes.get(id)!;
    assert.deepEqual([again.fired_at, again.closed_at, again.outcome, again.at, again.tries], [null, null, null, reopen, 1]);
    const heard = hq.mailbox.get(`wake-${id}-quota-1`);
    assert.equal(heard?.to_identity, 'ac-ceo', 'whoever opened the task');
    assert.match(heard!.body, new RegExp(`נשלחת שוב ב-${hhmm(reopen, hq.timeZone())}`));
    assert.equal(hq.wakes.requeue(w!.id, reopen, 'x'), null, 'its old message no longer names it');
    clock.advance(8 * 60 * MIN);
    await hq.scheduler.sweep();
    assert.ok(hq.mailbox.get(`wake-${id}-1`), 'sent again under a new id');
    assert.match(hq.mailbox.get(`wake-${id}-1`)!.body, /לשחרר את 0.3.363/);
  } finally { await env.cleanup(); }
});

test('a bad wake_at is answered in the mailbox; wake_cancel drops the worker\'s wakes; the hook\'s spool turns into a wake once', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock, launcher } = env;
    const { who, sid } = await onTask(env);
    const bad = op(env, who, { state: 'working', wake_at: 'מחר', wake_reason: 'x' });
    assert.match(hq.mailbox.get(`${bad.id}-wake-rejected`)!.body, /ההשכמה לא נקבעה/);
    op(env, who, { state: 'working', wake_at: iso(clock.now() + 30 * MIN), wake_reason: 'x' });
    op(env, who, { state: 'working', wake_cancel: true });
    assert.equal(hq.wakes.pending(who).length, 0);
    const host = launcher.hosts.get(sid)!;
    const entry = { cursor: '1', ts: iso(clock.now()), event: 'PreToolUse.wake', payload: { at: clock.now() + 20 * MIN, reason: 'check the CI', tool: 'ScheduleWakeup', tool_use_id: 'tu1', input: {} } };
    host.spool.push(entry, { ...entry, cursor: '2' });
    await hq.shifts.collectSpool(sid);
    const ws = hq.wakes.pending(who, 'worker');
    assert.equal(ws.length, 1, 'once per tool call');
    assert.equal(ws[0]!.reason, 'check the CI');
  } finally { await env.cleanup(); }
});

test('a task that rested with no wake of its own still gets the rest wake, and only after restWakeMs', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { t, who } = await onTask(env);
    await rest(env, t.id);
    await hq.scheduler.sweep();
    assert.equal(restWakes(env, who), 0);
    clock.advance(hq.cfg.timers.restWakeMs);
    await hq.scheduler.sweep();
    assert.equal(restWakes(env, who), 1);
  } finally { await env.cleanup(); }
});

test('a task that rests again after two wakes goes to its team lead, once; a word to the worker starts the count again', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { t, who, sid } = await onTask(env);
    const told = () => hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'task-%-rest-wake-%-lead'`).all() as { to_identity: string; body: string }[];
    const restAgain = async () => {
      await until(() => hq.shifts.get(sid)?.state === 'live', 'up again');
      hq.store.db.prepare(`UPDATE messages SET state = 'handled' WHERE to_identity = ?`).run(who);
      await rest(env, t.id);
      clock.advance(hq.cfg.timers.restWakeMs);
      await hq.scheduler.sweep();
    };
    await restAgain();
    await restAgain();
    assert.equal(restWakes(env, who), 2);
    assert.deepEqual(told(), []);
    await restAgain();
    assert.equal(restWakes(env, who), 2, 'not a third time');
    assert.equal(told().length, 1);
    assert.equal(told()[0]!.to_identity, 'ac-ceo');
    assert.match(told()[0]!.body, /hq העיר אותו 2 פעמים/);
    assert.equal(hq.wakes.onRest(t.id), null, 'said once');

    hq.mailbox.tell({ msg_id: 'go-on', from: 'ac-ceo', to: who, body: 'להמשיך בלי זה' });
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 'the lead woke it');
    clock.advance(1000);
    await restAgain();
    assert.equal(restWakes(env, who), 3, 'counted from the message');
    assert.equal(told().length, 1);
  } finally { await env.cleanup(); }
});

test('the number of wakes before the team lead is a setting: with 0 the lead hears first', async () => {
  const env = await makeEnv({ cfg: { timers: { restWakes: 0 } as never } });
  try {
    const { hq, clock } = env;
    const { t, who } = await onTask(env);
    await rest(env, t.id);
    clock.advance(hq.cfg.timers.restWakeMs);
    await hq.scheduler.sweep();
    assert.equal(restWakes(env, who), 0);
    assert.equal(hq.store.db.prepare(`SELECT to_identity FROM messages WHERE id LIKE '%-lead'`).pluck().get(), 'ac-ceo');
  } finally { await env.cleanup(); }
});

test('the rest wake waits for his answer to a question, but not for the one about a fallen model', async () => {
  for (const [id, wakes] of [['ask-1', 0], [`${LOW_ASK}x-1-owner`, 1]] as const) {
    const env = await makeEnv();
    try {
      const { hq, clock } = env;
      const { t, who } = await onTask(env);
      hq.mailbox.ask({ msg_id: id, from: who, question: 'איך להמשיך?', blocking: false });
      await rest(env, t.id);
      clock.advance(hq.cfg.timers.restWakeMs);
      await hq.scheduler.sweep();
      assert.equal(restWakes(env, who), wakes, id);
    } finally { await env.cleanup(); }
  }
});

test('a wake read without its echo (Codex never sends one) is taken, not escalated; one that failed reaches the opener at once', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const { t, who } = await onTask(env);
    await rest(env, t.id);
    hq.mailbox.deliveryPaused = true;
    const a = hq.wakes.set(who, clock.now() + MIN, 'א');
    const b = hq.wakes.set(who, clock.now() + MIN, 'ב');
    clock.advance(2 * MIN);
    hq.wakes.sweep();
    // a: delivered to a shift that worked after it (engine.text), with no `started`. b: failed to reach it.
    hq.store.db.prepare(`UPDATE messages SET state = 'delivered', shift_id = 'codex-x', delivered_at = ? WHERE id = ?`).run(clock.now(), `wake-${a.id}`);
    clock.advance(1000);
    hq.store.emit('engine.text', who, { shift: 'codex-x', text: 'מריץ את הבדיקות' });
    // The real path a message fails by: a failed wake is the opener's, not an item in his "Needs you".
    (hq.mailbox as unknown as { fail(m: object): void }).fail({ ...hq.mailbox.get(`wake-${b.id}`)!, error: 'המשמרת לא עלתה' });
    assert.equal(hq.mailbox.get(`wake-${b.id}`)!.state, 'failed');
    assert.equal(hq.store.db.prepare(`SELECT 1 FROM inbox WHERE kind = 'delivery_failure' AND ref = ?`).get(`wake-${b.id}`), undefined);
    hq.wakes.sweep();
    assert.equal(hq.wakes.get(a.id)!.outcome, 'taken');
    assert.equal(hq.wakes.get(b.id)!.outcome, 'escalated', 'not ten minutes later');
    const esc = hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id = ?`).get(`wake-${b.id}-escalation`) as { to_identity: string; body: string };
    assert.equal(esc.to_identity, 'ac-ceo');
    assert.match(esc.body, /לא הגיעה אליו: המשמרת לא עלתה/);
    clock.advance(11 * MIN);
    hq.wakes.sweep();
    assert.equal(hq.store.db.prepare(`SELECT 1 FROM messages WHERE id = ?`).get(`wake-${a.id}-escalation`), undefined);
  } finally { await env.cleanup(); }
});

test('v56 backfill: a task resting at deploy gets its rest wake, an open estimate its reminder', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const db = hq.store.db;
    const now = Date.now();
    const t = hq.scheduler.addTask({ title: 'נחה לפני הפריסה', project: 'agent-company' });
    db.prepare(`UPDATE tasks SET identity = 'amit', state = 'resting', updated_at = 5 WHERE id = ?`).run(t.id);
    db.prepare(`INSERT INTO estimates (identity, task, project, kind, what, created_at, due_at) VALUES ('amit', ?, 'agent-company', 'feature', 'פיצ''ר', ?, ?)`).run(t.id, now - 30 * MIN, now + 30 * MIN);
    db.prepare(`INSERT INTO estimates (identity, task, project, kind, what, created_at, due_at) VALUES ('amit', ?, 'agent-company', 'feature', 'עבר', ?, ?)`).run(t.id, now - 60 * MIN, now - MIN);
    db.prepare('DELETE FROM wakes').run();
    db.exec('ALTER TABLE inbox DROP COLUMN tasks'); // v57
    for (const c of ['asked_ms', 'max_ms', 'renewed_at']) db.exec(`ALTER TABLE leases DROP COLUMN ${c}`); // v61
    db.exec('ALTER TABLE probe_results DROP COLUMN dns_ms'); // v63
    db.exec('DROP TABLE quota_stops; ALTER TABLE wakes DROP COLUMN tries'); // v64
    db.exec('ALTER TABLE shifts DROP COLUMN lower_model'); // v65
    db.exec('ALTER TABLE shifts DROP COLUMN cli_version'); // v67
    db.exec('DROP TABLE answered_by_message'); // v68
    db.pragma('user_version = 55');
    (hq.store as unknown as { migrate(): void }).migrate();
    const rows = db.prepare('SELECT source, ref, at FROM wakes ORDER BY source').all() as { source: string; ref: string; at: number }[];
    assert.deepEqual(rows.map((r) => [r.source, r.ref]), [['estimate', rows[0]!.ref], ['rest', `task-${t.id}-rest-wake-5`]]);
    assert.ok(Math.abs(rows[0]!.at - (now + 20 * MIN)) < 5000, 'due − 10 minutes');
  } finally { await env.cleanup(); }
});
