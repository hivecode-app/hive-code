// model-switch (task 3708): a safeguards' stop is told to the manager once per shift, the task is labelled, and the work goes
// back to the configured model. The events are as hq.db keeps them, with no text of what was stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EngineEvent } from '@company/shared';
import type { HqDeps } from '../src/hq.ts';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { LOW_ASK } from '../src/inbox.ts';
import { getIdentity } from '../src/org.ts';
import { LOW_MODEL, REPEAT_MS, RETURN_MS, errorStop, lowerModel, modelName, modelStop } from '../src/model-switch.ts';

const TOP = 'claude-new-1', LOWER = 'claude-old-1', MIN = 60_000;
const other = (subtype: string, raw: object): EngineEvent => ({ kind: 'other', type: 'system', subtype, raw: { type: 'system', subtype, original_model: TOP,
  api_refusal_category: 'cyber', request_id: 'req_1', ...raw } });
const fell = (scope?: 'session' | 'local') => other('model_refusal_fallback', { trigger: 'refusal', direction: 'retry', ...(scope ? { scope } : {}), fallback_model: LOWER });
const stopped = other('model_refusal_no_fallback', { original_model: `${TOP}[1m]`, api_refusal_explanation: 'WHAT-WAS-STOPPED', content: '' });
const init = (model: string): EngineEvent => ({ kind: 'init', model, tools: [] }) as unknown as EngineEvent;

async function env(deps: HqDeps = {}): Promise<TestEnv> {
  const e = await makeEnv({ deps });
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

test('a worker with a model of its own is not below the general one, and after a stop it goes back to its own (task 3804)', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    const OWN = 'claude-own-1';
    hq.cfg.engine.model = `${TOP}[1m]`;
    hq.cfg.engine.modelByIdentity = { yoav: OWN };
    const yoav = await up(e, 'yoav');
    const starts = () => launcher.launches.filter((l) => l.identity === 'yoav').map((l) => l.model);
    await says(e, yoav, init(OWN));
    assert.equal(lower(e, yoav), null);
    assert.equal(hq.modelSwitch.due(hq.shifts.get(yoav)!), false);
    await sweepAfter(e, 6 * MIN);
    await sweepAfter(e, RETURN_MS);
    assert.deepEqual(starts(), [OWN], 'not moved to the general model');

    await says(e, yoav, other('model_refusal_fallback', { original_model: OWN, fallback_model: LOWER, scope: 'session' }));
    assert.equal(lower(e, yoav), LOWER);
    hq.shifts.setFields(yoav, { in_turn: 0 });
    await sweepAfter(e, 6 * MIN);
    assert.deepEqual(starts(), [OWN, OWN]);
    assert.deepEqual([launcher.launches.at(-1)!.resume, lower(e, yoav)], [true, null]);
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

/** yoav, 24/12 12:20, as hq.db keeps it (seq 8453246 to 8453271): the CLI's notice, the refusal, its text, the turn's error. */
const API_ERROR = 'API Error: claude-opus-5-6\'s safeguards flagged this message. Our intentionally broad safeguards allow us to deliver more capabilities faster, but can sometimes flag legitimate cybersecurity work. '
  + 'Learn more: https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude\n\nDetails: `[cyber]`\n\nRequest ID: req_1\n\nMessage ID: msg_1';
const failed = { kind: 'result', subtype: 'success', isError: true, text: API_ERROR, numTurns: 3, durationMs: 12_015 } as EngineEvent;
const real: EngineEvent[] = [
  { kind: 'other', type: 'system', subtype: 'informational', raw: { type: 'system', subtype: 'informational', level: 'notice',
    content: 'claude-opus-5-6\'s safeguards stopped the response above · continuing once with that noted' } },
  other('model_refusal_no_fallback', { original_model: 'claude-opus-5-6', content: '' }),
  { kind: 'text', text: API_ERROR, messageId: 'b1' } as EngineEvent,
  failed,
];
const on = (version: string): EngineEvent => ({ kind: 'init', model: 'claude-opus-5-6', tools: [], version }) as unknown as EngineEvent;

test('errorStop reads a turn\'s error that is a safeguards\' stop, and no other', () => {
  assert.deepEqual(errorStop(API_ERROR), { kind: 'stop', local: false, from: 'claude-opus-5-6', to: null, category: 'cyber' });
  assert.equal(errorStop('API Error: Opus 5.6\'s cryptanalysis safeguards flagged this message.')!.from, 'Opus 5.6');
  assert.equal(errorStop('API Error: 529 Overloaded'), null);
  assert.equal(errorStop(undefined), null);
});

test('the real stop of 24/12: one message, to the owner of the automation, that names the old Claude Code; the turn\'s error alone is enough', async () => {
  const e = await env({ claudeVersion: () => '2.1.357' });
  try {
    const yoav = await up(e, 'yoav');
    await says(e, yoav, on('2.1.303'), ...real);
    assert.deepEqual(told(e).map((m) => m.to), ['rotem'], 'the refusal and the turn\'s error are one stop');
    for (const part of ['claude-opus-5-6', 'cyber', '2.1.303', '2.1.357']) assert.ok(told(e)[0]!.body.includes(part), part);
    assert.equal(lower(e, yoav), null);

    const eli = await up(e, 'eli');
    await says(e, eli, on('2.1.357'), failed);
    assert.deepEqual(told(e).map((m) => m.to), ['rotem', 'yoav']);
    assert.match(told(e)[1]!.body, /^עבודה נעצרה[^]*cyber/);
    assert.doesNotMatch(told(e)[1]!.body, /Claude Code ישן|safeguards|req_1/);
  } finally { await e.cleanup(); }
});

test('a worker on an old Claude Code rests early once for a version, also when its node gives the old one again', async () => {
  const e = await env({ claudeVersion: () => '2.1.357' });
  try {
    const eli = await up(e, 'eli');
    await says(e, eli, on('2.1.303'));
    await sweepAfter(e, 6 * MIN);
    assert.equal(e.hq.shifts.get(eli)!.end_reason, 'rest');
    e.clock.advance(RETURN_MS);
    await up(e, 'eli', 'm-again');
    await says(e, eli, on('2.1.303'), ...real);
    assert.match(told(e).at(-1)!.body, /2\.1\.303[^]*כבר ניסה/);
    await sweepAfter(e, 6 * MIN);
    assert.equal(e.hq.shifts.get(eli)!.state, 'live', 'the ordinary rest, after 20 minutes');
  } finally { await e.cleanup(); }
});

const toLow = (model = LOW_MODEL, scope = 'session') => other('model_refusal_fallback', { original_model: 'claude-opus-5-6', fallback_model: model, scope, api_refusal_explanation: 'WHAT-WAS-STOPPED' });
const lowAsks = (e: TestEnv) => e.hq.mailbox.openAsks().filter((a) => a.id.startsWith(LOW_ASK));
async function onTask(e: TestEnv): Promise<{ id: number; who: string; shift: string }> {
  const t = e.hq.scheduler.addTask({ title: 'לתקן את הטופס', project: 'agent-company' });
  await until(() => e.hq.scheduler.task(t.id)!.state === 'running', 'the task runs');
  const who = e.hq.scheduler.task(t.id)!.identity!, shift = `${who}-1`;
  await until(() => e.hq.shifts.get(shift)?.state === 'live', 'live');
  return { id: t.id, who, shift };
}

test('a conversation that fell to the lowest model: the owner is asked in his words, the worker is asked why, once in REPEAT_MS; no other fall does', async () => {
  const e = await env();
  try {
    const low = () => told(e).filter((m) => m.id.startsWith(LOW_ASK));
    const { hq } = e;
    hq.pusher.subscribe({ endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } });
    const { who, shift } = await onTask(e);
    await says(e, shift, toLow('claude-opus-5-5'), toLow(LOW_MODEL, 'local'));
    assert.deepEqual([low(), lowAsks(e)], [[], []], 'a higher model, or only a subagent');

    e.clock.advance(MIN);
    await says(e, shift, toLow(`${LOW_MODEL}[1m]`));
    assert.deepEqual(low().map((m) => m.to), [who], 'also after the manager heard of the fall to the higher one');
    const [ask] = lowAsks(e), [worker] = low();
    assert.deepEqual([ask!.from_identity, ask!.blocking, ask!.options.length], [who, false, 2]);
    assert.ok(ask!.headline!.includes(hq.mailbox.label(who)));
    for (const part of ['לתקן את הטופס', 'Opus 5.6', 'Opus 4.8', 'בלי תשובה', 'רק בחלקים שלא קשורים']) assert.ok(ask!.question.includes(part), part);
    assert.doesNotMatch(ask!.question, /claude-|cyber|`|WHAT-WAS/, 'his words');
    assert.ok(hq.inbox.mine().some((i) => i.ref === ask!.id), 'in his "Needs you"');
    await until(() => e.webPushes.length === 1, 'pushed, though it blocks nothing');
    e.clock.advance(11 * MIN);
    hq.scheduler.escalateAsks();
    assert.equal(hq.mailbox.getAsk(ask!.id)!.state, 'open', 'his to decide, not the manager\'s');
    assert.match(worker!.body, /ההנחיה של המשימה[^]*שירה \(`ac-ceo`\)[^]*לא מנסחים מחדש[^]*ולא שולחים אותו שוב/);
    assert.doesNotMatch(worker!.body, /WHAT-WAS/);
    assert.equal(hq.mailbox.get(worker!.id)!.priority, 'later', 'behind the turn that runs');

    await says(e, shift, toLow());
    assert.equal(low().length, 1, 'not again');
    e.clock.advance(REPEAT_MS);
    await says(e, shift, toLow());
    assert.deepEqual([low().length, lowAsks(e).length], [2, 1], 'one card, while it is open');

    // The manager's own: he is asked by him, and its account of it goes to the automation's owner. No task: its role.
    await says(e, await up(e, 'yoav'), toLow());
    const own = low().at(-1)!, his = lowAsks(e).find((a) => a.from_identity === 'yoav')!;
    assert.ok(his.question.includes(`התפקיד: ${getIdentity(hq.store, 'yoav')!.title}.`));
    assert.equal(own.to, 'yoav');
    assert.match(own.body, /הבקשה האחרונה שעליה עבדת[^]*\(`rotem`\)/);
    hq.store.setToggle('rotem/model-switch', false, false);
    await says(e, await up(e, 'eli'), toLow());
    assert.deepEqual([low().length, lowAsks(e).length], [3, 2], 'off');
    assert.deepEqual([modelName('claude-opus-4-8[1m]'), modelName('claude-new')], ['Opus 4.8', 'claude-new']);
  } finally { await e.cleanup(); }
});

test('his answer about the fall reaches the stopped worker, and once its task is closed whoever answers for it', async () => {
  for (const closed of [false, true]) {
    const e = await env();
    try {
      const { hq } = e;
      const { id, who, shift } = await onTask(e);
      await says(e, shift, toLow());
      const ask = lowAsks(e)[0]!, item = hq.inbox.mine().find((i) => i.ref === ask.id)!;
      if (closed) await hq.scheduler.completeTask(id);
      hq.mailbox.complete(item.id, { note: ask.options[0]! });
      assert.equal(hq.mailbox.getAsk(ask.id)!.state, 'answered');
      const got = () => (hq.store.db.prepare(`SELECT to_identity AS "to" FROM messages WHERE body LIKE ? ORDER BY rowid`).all(`%${ask.options[0]}%`) as { to: string }[]).map((m) => m.to);
      if (closed) await until(() => got().some((to) => to !== who), 'passed on');
      else assert.deepEqual(got(), [who]);
    } finally { await e.cleanup(); }
  }
});

test('the question about the fall does not count as the answer to what he asked the worker, or the manager', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const eli = await up(e, 'eli'), yoav = await up(e, 'yoav');
    for (const who of ['eli', 'yoav']) {
      hq.mailbox.tell({ msg_id: `q-${who}`, from: 'owner', to: who, body: 'מה המצב?' });
      await until(() => hq.mailbox.get(`q-${who}`)!.state === 'delivered', 'delivered');
      e.launcher.hosts.get(`${who}-1`)!.deliveryState(`q-${who}`, 'started');
      await until(() => hq.mailbox.get(`q-${who}`)!.state === 'seen', 'read');
    }
    e.clock.advance(MIN);
    e.launcher.hosts.get(eli)!.event(toLow());
    await until(() => lowAsks(e).length === 1, 'asked');
    e.clock.advance(MIN);
    for (const shift of [eli, yoav]) {
      const last = e.launcher.hosts.get(shift)!.event({ kind: 'result', subtype: 'error_during_execution', isError: true } as EngineEvent);
      await until(() => hq.shifts.get(shift)!.host_seq >= last.seq, 'folded');
    }
    await hq.store.idle();
    for (const who of ['eli', 'yoav']) assert.ok(hq.mailbox.unanswered(who).some((m) => m.id === `q-${who}`), who);
  } finally { await e.cleanup(); }
});

test('a resident on an old Claude Code starts again on the same conversation, once for a version; hq says who is on which', async () => {
  let current = '2.1.303';
  const e = await env({ claudeVersion: () => current });
  try {
    const { hq, launcher } = e;
    const yoav = await up(e, 'yoav');
    const starts = () => launcher.launches.filter((l) => l.identity === 'yoav').length;
    await says(e, yoav, on('2.1.303'));
    assert.deepEqual(hq.modelSwitch.cli(), { current, old: [], unknown: [] });
    await sweepAfter(e, 6 * MIN);
    assert.equal(starts(), 1, 'on the current one');

    current = '2.1.357';
    assert.deepEqual(hq.modelSwitch.cli().old, [{ shift: yoav, version: '2.1.303' }]);
    hq.shifts.setFields(yoav, { in_turn: 1 });
    await sweepAfter(e, MIN);
    assert.equal(starts(), 1, 'never in a turn');
    hq.shifts.setFields(yoav, { in_turn: 0 });
    await sweepAfter(e, 6 * MIN);
    assert.equal(starts(), 2);
    assert.deepEqual([launcher.launches.at(-1)!.resume, hq.shifts.current('yoav')!.id], [true, yoav], 'the same conversation');

    // The host there still gives the old one: not again and again for the same version.
    await until(() => hq.shifts.get(yoav)!.state === 'live', 'live again');
    await says(e, yoav, on('2.1.303'));
    await sweepAfter(e, RETURN_MS + 6 * MIN);
    assert.equal(starts(), 2);
    await says(e, yoav, on('2.1.357'));
    assert.deepEqual(hq.modelSwitch.cli().old, []);
  } finally { await e.cleanup(); }
});
