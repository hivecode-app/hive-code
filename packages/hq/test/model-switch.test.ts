// model-switch (task 3708): a safeguards' stop is told to the manager once per shift, the task is labelled, and the work goes
// back to the configured model. The events are as hq.db keeps them, with no text of what was stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EngineEvent } from '@company/shared';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { REPEAT_MS, RETURN_MS, lowerModel, modelStop } from '../src/model-switch.ts';

const TOP = 'claude-new-1', LOWER = 'claude-old-1', MIN = 60_000;
const other = (subtype: string, raw: object): EngineEvent => ({ kind: 'other', type: 'system', subtype, raw: { type: 'system', subtype, original_model: TOP,
  api_refusal_category: 'cyber', request_id: 'req_1', ...raw } });
const fell = (scope?: 'session' | 'local') => other('model_refusal_fallback', { trigger: 'refusal', direction: 'retry', ...(scope ? { scope } : {}), fallback_model: LOWER });
const stopped = other('model_refusal_no_fallback', { original_model: `${TOP}[1m]`, api_refusal_explanation: 'WHAT-WAS-STOPPED', content: '' });
const init = (model: string): EngineEvent => ({ kind: 'init', model, tools: [] }) as unknown as EngineEvent;

async function env(): Promise<TestEnv> {
  const e = await makeEnv();
  e.hq.store.setToggle('rotem/model-switch', true, false); // an owner who is not the manager
  e.hq.watchdog.procCheck = (pid) => e.hq.store.db.prepare('SELECT proc_start FROM shifts WHERE pid = ? LIMIT 1').pluck().get(pid) as string;
  return e;
}
/** Up and quiet: its message handled. */
async function up(e: TestEnv, who: string, id = `m-${who}`): Promise<string> {
  e.hq.mailbox.tell({ msg_id: id, to: who, body: 'שלום' });
  await until(() => e.hq.mailbox.get(id)!.state === 'delivered', `${who} is up`);
  e.hq.mailbox.markHandled(id);
  return `${who}-1`;
}
/** The shift's model says [ev], and its turn ends. */
async function says(e: TestEnv, shift: string, ...evs: EngineEvent[]): Promise<void> {
  const h = e.launcher.hosts.get(shift)!;
  for (const ev of evs) h.event(ev);
  const last = h.event({ kind: 'result', subtype: 'success', isError: false } as EngineEvent);
  await until(() => e.hq.shifts.get(shift)!.host_seq >= last.seq, 'folded');
  await e.hq.store.idle();
}
const told = (e: TestEnv) => e.hq.store.db.prepare(`SELECT id, to_identity AS "to", body FROM messages WHERE id GLOB 'model-*' ORDER BY rowid`).all() as { id: string; to: string; body: string }[];
const lower = (e: TestEnv, shift: string) => e.hq.shifts.get(shift)!.lower_model;
async function sweepAfter(e: TestEnv, ms: number): Promise<void> {
  e.clock.advance(ms);
  await e.hq.shifts.pingAll();
  await e.hq.watchdog.sweep();
}

test('modelStop and lowerModel read the CLI\'s events', () => {
  assert.deepEqual(modelStop(fell('session')), { kind: 'switch', local: false, from: TOP, to: LOWER, category: 'cyber' });
  assert.equal(modelStop(fell())!.local, false, 'an older CLI names no scope: the session\'s');
  assert.equal(modelStop(fell('local'))!.local, true);
  assert.deepEqual(modelStop(stopped), { kind: 'stop', local: false, from: `${TOP}[1m]`, to: null, category: 'cyber' });
  assert.equal(modelStop(other('task_started', {})), null);
  assert.equal(modelStop(other('model_refusal_fallback', { fallback_model: 'a b\nc' })), null, 'only a model\'s name');
  assert.equal(lowerModel(null, fell('session')), LOWER);
  assert.equal(lowerModel(null, fell('local')), undefined);
  assert.equal(lowerModel(LOWER, init(`${LOWER}[1m]`)), undefined, 'the same model by its other name');
  assert.equal(lowerModel(LOWER, init(TOP)), null);
});

test('a switch: the manager hears once of a subagent\'s and once of the conversation\'s, the task is labelled, a stop is a message of its own', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const t = hq.scheduler.addTask({ title: 'לתקן את הטופס', project: 'agent-company' });
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 'the task runs');
    const who = hq.scheduler.task(t.id)!.identity!, shift = `${who}-1`;
    await until(() => hq.shifts.get(shift)?.state === 'live', 'live');
    const later = async (ev: EngineEvent) => { e.clock.advance(MIN); await says(e, shift, ev); }; // a clock that stands gives one msg_id
    await later(fell('local'));
    await later(fell('local'));
    assert.equal(lower(e, shift), null, 'only a subagent');
    await later(fell('session'));
    await later(fell('session'));
    await later(fell('local'));
    assert.equal(lower(e, shift), LOWER);
    assert.deepEqual(JSON.parse(hq.scheduler.task(t.id)!.labels).filter((l: string) => l.startsWith('lower-model:')), [`lower-model:${LOWER}`]);
    assert.equal(told(e).length, 2, 'several in one shift are one message, and a subagent\'s does not hide the conversation\'s');
    for (const m of told(e)) {
      assert.equal(m.to, 'yoav');
      for (const part of [who, `משימה ${t.id}`, 'לתקן את הטופס', TOP, LOWER, 'cyber']) assert.ok(m.body.includes(part), part);
    }
    assert.match(told(e)[0]!.body, /רק בתת-סוכן[^]*השיחה עצמה נשארה/);
    assert.doesNotMatch(told(e)[1]!.body, /תת-סוכן|נשארה/);

    await later(stopped);
    await later(stopped);
    assert.equal(told(e).length, 3);
    const stop = told(e)[2]!;
    assert.match(stop.body, /^עבודה נעצרה/);
    assert.doesNotMatch(stop.body, /WHAT-WAS-STOPPED/, 'never what was stopped');
    e.clock.advance(REPEAT_MS);
    await says(e, shift, fell('session'));
    assert.equal(told(e).length, 4, 'later it is news again');
  } finally { await e.cleanup(); }
});

test('the manager\'s own stop goes to the automation\'s owner; off: nothing is sent, and the label stays', async () => {
  const e = await env();
  try {
    await says(e, await up(e, 'yoav'), stopped);
    assert.deepEqual(told(e).map((m) => m.to), ['rotem']);
    e.hq.store.setToggle('rotem/model-switch', false, false);
    const eli = await up(e, 'eli');
    await says(e, eli, fell('session'));
    assert.equal(told(e).length, 1);
    assert.equal(lower(e, eli), LOWER);
    await sweepAfter(e, 6 * MIN);
    assert.equal(e.hq.shifts.get(eli)!.state, 'live', 'no early rest');
  } finally { await e.cleanup(); }
});

test('below the configured model a worker rests after 5 quiet minutes, and comes back on it', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    const eli = await up(e, 'eli'), amit = await up(e, 'amit');
    await says(e, eli, fell('session'));
    await sweepAfter(e, 4 * MIN);
    assert.equal(hq.shifts.get(eli)!.state, 'live');
    await sweepAfter(e, 2 * MIN);
    assert.deepEqual([hq.shifts.get(eli)!.end_reason, hq.shifts.get(amit)!.state], ['rest', 'live'], 'only the one below its model');
    await up(e, 'eli', 'm-again');
    assert.equal(launcher.launches.at(-1)!.resume, true, 'the same conversation');
    assert.equal(lower(e, eli), null);
    const start = hq.shifts.get(eli)!.run_start_seq;
    hq.shifts.setFields(eli, { run_start_seq: 1_000 });
    await says(e, eli, fell('session'));
    assert.equal(lower(e, eli), null, 'an event of an earlier run, read again');
    hq.shifts.setFields(eli, { run_start_seq: start });
  } finally { await e.cleanup(); }
});

test('a resident goes back by starting again on the same conversation: quiet, with no mail, and at most once in RETURN_MS', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    const yoav = await up(e, 'yoav');
    const starts = () => launcher.launches.filter((l) => l.identity === 'yoav').length;
    await says(e, yoav, fell('session'));
    hq.shifts.setFields(yoav, { in_turn: 1 });
    await sweepAfter(e, 6 * MIN);
    assert.equal(starts(), 1, 'in a turn');
    hq.shifts.setFields(yoav, { in_turn: 0, bg_tasks: '["b1"]' });
    await sweepAfter(e, MIN);
    assert.equal(starts(), 1, 'background work still runs');
    hq.shifts.setFields(yoav, { bg_tasks: '[]' });
    hq.mailbox.tell({ msg_id: 'm-wait', to: 'yoav', body: 'שאלה' });
    await until(() => hq.mailbox.get('m-wait')!.state === 'delivered', 'delivered');
    await sweepAfter(e, 6 * MIN);
    assert.equal(starts(), 1, 'a message waits for it');
    hq.mailbox.markHandled('m-wait');
    hq.shifts.setFields(yoav, { in_turn: 0 });
    await sweepAfter(e, 6 * MIN);
    assert.equal(starts(), 2);
    assert.equal(launcher.launches.at(-1)!.resume, true, 'the same conversation');
    assert.deepEqual([hq.shifts.current('yoav')!.id, lower(e, yoav)], [yoav, null]);

    await until(() => hq.shifts.get(yoav)!.state === 'live', 'live again');
    await says(e, yoav, fell('session'));
    await sweepAfter(e, 6 * MIN);
    assert.equal(starts(), 2, 'it fell again: not a start every few minutes');
    await sweepAfter(e, RETURN_MS);
    assert.equal(starts(), 3);
  } finally { await e.cleanup(); }
});
