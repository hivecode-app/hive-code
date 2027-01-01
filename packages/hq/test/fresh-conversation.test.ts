// A new conversation after a safeguards' stop (task 3827), a test for each part of it. The stops are made-up events, with a
// marker in place of what was stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { EngineEvent, OpAck } from '@company/shared';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { FRESH_MSG, LOW_ASK } from '../src/inbox.ts';
import { askedList } from '../src/asked.ts';
import { ownerCompletions } from '../src/owner-completions.ts';
import { FRESH_OPTION, FreshConversation, GIVE_UP_MS } from '../src/fresh-conversation.ts';
import { LOW_MODEL } from '../src/model-switch.ts';

const TOP = 'claude-opus-5-6', MIN = 60_000, STOPPED = 'WHAT-WAS-STOPPED';
const fell = (to = LOW_MODEL): EngineEvent => ({ kind: 'other', type: 'system', subtype: 'model_refusal_fallback', raw: { type: 'system', subtype: 'model_refusal_fallback',
  trigger: 'refusal', direction: 'retry', scope: 'session', original_model: TOP, fallback_model: to, api_refusal_category: 'cyber', api_refusal_explanation: STOPPED } });
const init = (model: string): EngineEvent => ({ kind: 'init', model, tools: [] }) as unknown as EngineEvent;

async function env(): Promise<TestEnv> {
  const e = await makeEnv();
  e.hq.store.setToggle('rotem/model-switch', true, false);
  e.hq.cfg.engine.model = `${TOP}[1m]`;
  e.hq.watchdog.procCheck = (pid) => e.hq.store.db.prepare('SELECT proc_start FROM shifts WHERE pid = ? LIMIT 1').pluck().get(pid) as string;
  return e;
}
async function read(e: TestEnv, who: string, id: string, from: string, body: string): Promise<void> {
  const { hq, launcher } = e;
  hq.mailbox.tell({ msg_id: id, from, to: who, body });
  await until(() => hq.mailbox.get(id)!.state === 'delivered', `${id} is delivered`);
  launcher.hosts.get(hq.shifts.current(who)!.id)!.deliveryState(id, 'started');
  await until(() => hq.mailbox.get(id)!.state === 'seen', `${id} is read`);
}
async function says(e: TestEnv, shift: string, ...evs: EngineEvent[]): Promise<void> {
  const h = e.launcher.hosts.get(shift)!;
  let last = h.log.at(-1)!;
  for (const ev of evs) last = h.event(ev);
  await until(() => e.hq.shifts.get(shift)!.host_seq >= last.seq, 'folded');
  await e.hq.store.idle();
}
const endTurn = { kind: 'result', subtype: 'success', isError: false } as EngineEvent;
/** Up, on a request of [from], and stopped in the middle of it; the turn is over. */
async function stoppedWorker(e: TestEnv, who = 'amit', from = 'eli'): Promise<string> {
  await read(e, who, `m-${who}`, from, STOPPED);
  const shift = e.hq.shifts.current(who)!.id;
  await says(e, shift, init(TOP), fell(), endTurn);
  return shift;
}
async function onTask(e: TestEnv): Promise<{ id: number; who: string; shift: string }> {
  const t = e.hq.scheduler.addTask({ title: 'לתקן את הטופס', body: STOPPED, project: 'agent-company' });
  await until(() => e.hq.scheduler.task(t.id)!.state === 'running', 'the task runs');
  const who = e.hq.scheduler.task(t.id)!.identity!, shift = `${who}-1`;
  await until(() => e.hq.shifts.get(shift)?.state === 'live', 'live');
  await until(() => e.hq.store.db.prepare(`SELECT 1 FROM messages WHERE to_identity = ? AND id GLOB 'task-*' AND state = 'delivered'`).get(who) != null, 'the brief is delivered');
  const brief = e.hq.store.db.prepare(`SELECT id FROM messages WHERE to_identity = ? AND id GLOB 'task-*'`).pluck().get(who) as string;
  e.launcher.hosts.get(shift)!.deliveryState(brief, 'started');
  await until(() => e.hq.mailbox.get(brief)!.state === 'seen', 'read');
  await says(e, shift, init(TOP), fell(), endTurn);
  return { id: t.id, who, shift };
}
let ops = 0;
const op = (e: TestEnv, identity: string, name: 'handoff' | 'tell', args: Record<string, unknown>) =>
  e.hq.ingest.op({ id: `op-${++ops}`, v: 1, ts: new Date(e.clock.now()).toISOString(), identity, shift: `${identity}-1`, sessionId: null, op: name, args });
const handoff = (e: TestEnv, who: string) => op(e, who, 'handoff', { state: 'THE-SUMMARY', next: ['להמשיך בטופס'] });
const fresh = (e: TestEnv, by: string, to: string) => op(e, by, 'tell', { to, body: 'ממשיכים בשיחה חדשה', new_conversation: true });
const lowAsk = (e: TestEnv, who: string) => e.hq.mailbox.openAsks().find((a) => a.from_identity === who && a.id.startsWith(LOW_ASK))!;
const said = (e: TestEnv, to: string) => (e.hq.store.db.prepare('SELECT id, body FROM messages WHERE to_identity = ? AND id GLOB ? ORDER BY rowid').all(to, `${FRESH_MSG}*`) as { id: string; body: string }[])
  .filter((m) => !m.id.startsWith(`${FRESH_MSG}start-`));
const starts = (e: TestEnv, who: string) => e.launcher.launches.filter((l) => l.identity === who);
const asked = (e: TestEnv, shift: string) => e.hq.store.db.prepare('SELECT body FROM messages WHERE id GLOB ?').pluck().all(`rotate-${shift}-fresh-*`) as string[];
const sweep = async (e: TestEnv, ms = 0) => { e.clock.advance(ms); await e.hq.freshConversation.sweep(); };
/** The handoff is written and the turn ends: the new conversation is up. */
async function renewed(e: TestEnv, who: string, old: string): Promise<string> {
  e.clock.advance(MIN);
  handoff(e, who);
  await says(e, old, endTurn);
  await until(() => { const s = e.hq.shifts.current(who); return !!s && s.id !== old && s.state === 'live'; }, 'the new conversation is live');
  await e.hq.store.idle();
  return e.hq.shifts.current(who)!.id;
}

test('1: the third button names the model the worker is set to, also its own; nothing starts by itself (5)', async () => {
  const e = await env();
  try {
    e.hq.cfg.engine.modelByIdentity = { eli: 'claude-opus-7-1' };
    const amit = await stoppedWorker(e), eli = await stoppedWorker(e, 'eli', 'yoav');
    assert.deepEqual(lowAsk(e, 'amit').options, ['המשך בלי מה שנעצר', 'עצירת העבודה', 'שיחה חדשה על Opus 5.6']);
    assert.equal(lowAsk(e, 'eli').options[2], 'שיחה חדשה על Opus 7.1');
    handoff(e, 'amit');
    await says(e, amit, endTurn);
    await sweep(e, 2 * MIN);
    for (const [who, shift] of [['amit', amit], ['eli', eli]] as const) {
      assert.deepEqual([e.hq.freshConversation.pending(who), asked(e, shift).length, e.hq.shifts.current(who)!.id], [false, 0, shift]);
    }
    e.hq.mailbox.answer(lowAsk(e, 'amit').id, 'המשך בלי מה שנעצר', 'owner');
    assert.equal(e.hq.freshConversation.pending('amit'), false, 'another button');
  } finally { await e.cleanup(); }
});

test('2 and 6: his tap asks for a handoff; only a new one, and the end of the turn, start a clean conversation, and he hears the model it runs on', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    handoff(e, 'amit'); // an old one
    e.clock.advance(MIN);
    const old = await stoppedWorker(e);
    e.clock.advance(MIN);
    hq.mailbox.answer(lowAsk(e, 'amit').id, `${FRESH_OPTION}Opus 5.6`, 'owner');
    assert.equal(asked(e, old).length, 1);
    assert.match(asked(e, old)[0]!, /`handoff`[^]*בשורה אחת כללית[^]*לא לצטט[^]*ולא לנסח מחדש/);
    await says(e, old, endTurn);
    await sweep(e, MIN);
    assert.equal(starts(e, 'amit').length, 1, 'the old handoff is not enough');

    hq.shifts.setFields(old, { in_turn: 1 });
    handoff(e, 'amit');
    await sweep(e, MIN);
    assert.equal(starts(e, 'amit').length, 1, 'never cuts a turn');
    hq.shifts.setFields(old, { in_turn: 0, bg_tasks: '["b1"]' });
    await sweep(e, MIN);
    assert.equal(starts(e, 'amit').length, 1, 'nor work in the background');
    hq.shifts.setFields(old, { bg_tasks: '[]' });
    await says(e, old, endTurn);
    await until(() => starts(e, 'amit').length === 2 && hq.shifts.current('amit')?.state === 'live', 'a new conversation');
    await hq.store.idle();
    const next = hq.shifts.current('amit')!;
    assert.notEqual(next.id, old);
    assert.deepEqual([launcher.launches.at(-1)!.resume, launcher.launches.at(-1)!.model, hq.shifts.get(old)!.end_reason], [false, `${TOP}[1m]`, 'model_fresh']);

    // What was stopped is in nothing hq gives the new one: its prime has the handoff, and the old request by id only.
    const prime = readFileSync(`${hq.cfg.stateDir}/shifts/${next.id}/prime.json`, 'utf8');
    assert.match(prime, /THE-SUMMARY/);
    assert.match(prime, /m-amit from eli/);
    assert.doesNotMatch(prime + launcher.hosts.get(next.id)!.sent.map((m) => m.text).join('\n'), /WHAT-WAS|מה בהנחיה/);
    assert.ok(launcher.hosts.get(next.id)!.sent.some((m) => m.msgId === `${FRESH_MSG}start-${next.id}`));

    await sweep(e);
    assert.deepEqual(said(e, 'owner'), [], 'not before it says what it runs on');
    await says(e, next.id, init('claude-other-2'));
    await sweep(e);
    await sweep(e);
    assert.equal(said(e, 'owner').length, 1);
    assert.match(said(e, 'owner')[0]!.body, /רצה על claude-other-2\. זה לא המודל שמוגדר לה, Opus 5\.6\.$/, 'by its events, not by the setting');
    assert.equal(hq.freshConversation.pending('amit'), false);
  } finally { await e.cleanup(); }
});

test('2: no handoff in time, or no quiet moment: nothing starts, whoever asked hears it, and it can be asked again', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const old = await stoppedWorker(e);
    fresh(e, 'eli', 'amit');
    await sweep(e, hq.cfg.rotation.handoffWaitMs - 1);
    assert.deepEqual(said(e, 'eli'), []);
    await sweep(e, 1);
    assert.match(said(e, 'eli')[0]!.body, /^לא התחילה שיחה חדשה[^]*לא נכתב סיכום/);
    handoff(e, 'amit');
    await says(e, old, endTurn);
    assert.equal(starts(e, 'amit').length, 1, 'a late handoff starts nothing');

    fresh(e, 'eli', 'amit');
    handoff(e, 'amit');
    hq.shifts.setFields(old, { bg_tasks: '["b1"]' });
    await sweep(e, GIVE_UP_MS);
    assert.match(said(e, 'eli')[1]!.body, /לא היה רגע שקט/);
    assert.deepEqual([starts(e, 'amit').length, hq.freshConversation.pending('amit')], [1, false]);
  } finally { await e.cleanup(); }
});

test('3: the worker\'s manager and the company manager ask with tell; no one else, not the worker, and only after a stop', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const refused = (by: string, to: string, he: RegExp) => assert.throws(() => fresh(e, by, to), (err: { he?: string }) => he.test(err.he ?? ''), `${by} to ${to}`);
    await read(e, 'amit', 'm-0', 'eli', 'שלום');
    refused('eli', 'amit', /לא הייתה עצירת בטיחות/);
    const amit = await stoppedWorker(e);
    refused('ac-ceo', 'amit', /רק המנהל של העובד/);
    refused('amit', 'amit', /רק המנהל של העובד/);
    refused('eli', 'owner', /רק אצל עובד/);
    assert.equal(asked(e, amit).length, 0);
    assert.equal(hq.store.db.prepare(`SELECT 1 FROM messages WHERE body = 'ממשיכים בשיחה חדשה'`).get(), undefined, 'the message of a refused one is not sent');
    fresh(e, 'eli', 'amit');
    refused('yoav', 'amit', /כבר יש בקשה/);
    assert.equal(asked(e, amit).length, 1);

    const eli = await stoppedWorker(e, 'eli', 'yoav');
    fresh(e, 'yoav', 'eli');
    assert.equal(asked(e, eli).length, 1);
    const next = await renewed(e, 'eli', eli);
    await says(e, next, init(TOP));
    await sweep(e);
    assert.match(said(e, 'yoav')[0]!.body, /רצה על Opus 5\.6\.$/);

    // The company manager's own: whoever owns the automation.
    const yoav = await stoppedWorker(e, 'yoav', 'eli');
    refused('eli', 'yoav', /רק המנהל/);
    fresh(e, 'rotem', 'yoav');
    assert.equal(asked(e, yoav).length, 1);
    hq.store.setToggle('rotem/model-switch', false, false);
    refused('rotem', 'yoav', /כבוי/);
  } finally { await e.cleanup(); }
});

test('4: once for a stop: a new conversation that is stopped too gets no button and no other one, and whoever asked hears it once', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const old = await stoppedWorker(e);
    hq.mailbox.answer(lowAsk(e, 'amit').id, `${FRESH_OPTION}Opus 5.6`, 'owner');
    const next = await renewed(e, 'amit', old);
    await says(e, next, init(TOP), fell(), endTurn);
    await says(e, next, fell(), endTurn);
    await sweep(e);
    assert.deepEqual(said(e, 'owner').map((m) => m.id), [`${FRESH_MSG}again-${next}`]);
    assert.match(said(e, 'owner')[0]!.body, /גם השיחה החדשה[^]*לא תתחיל עוד אחת/);
    assert.equal(lowAsk(e, 'amit').options.length, 2);
    assert.throws(() => fresh(e, 'eli', 'amit'), (err: { he?: string }) => /לא מנסים פעם נוספת/.test(err.he ?? ''));
    handoff(e, 'amit');
    await sweep(e, 2 * MIN);
    assert.equal(starts(e, 'amit').length, 2);
  } finally { await e.cleanup(); }
});

test('a task goes on in the new conversation: it stays running, its brief is not sent again, and closing it does not quote what he wrote before the stop', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    const { id, who, shift } = await onTask(e);
    await read(e, who, 'q-old', 'owner', STOPPED);
    e.clock.advance(MIN);
    fresh(e, 'yoav', who);
    const next = await renewed(e, who, shift);
    const t = hq.scheduler.task(id)!;
    assert.deepEqual([t.state, t.shift_id, hq.shifts.get(next)!.task_id], ['running', next, id]);
    await hq.scheduler.sweep();
    assert.equal(hq.shifts.current(who)!.id, next);
    assert.equal(hq.store.db.prepare(`SELECT COUNT(*) FROM messages WHERE to_identity = ? AND id GLOB 'task-*'`).pluck().get(who), 1);
    hq.shifts.setFields(next, { in_turn: 0 });
    assert.equal(await hq.scheduler.finishByWorker(id, who, 'op-close'), 'waiting', 'he still waits for an answer');
    assert.match(hq.mailbox.get('op-close-waiting')!.body, /q-old/);
    await until(() => launcher.hosts.get(next)!.sent.some((m) => m.msgId === 'op-close-waiting'), 'sent');
    assert.doesNotMatch(launcher.hosts.get(next)!.sent.map((m) => m.text).join('\n'), /WHAT-WAS|לתקן את הטופס/);
  } finally { await e.cleanup(); }
});

test('the request outlives an hq restart, also one between the start and its record', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const old = await stoppedWorker(e);
    fresh(e, 'eli', 'amit');
    const again = new FreshConversation(hq); // reads the same state
    assert.equal(again.pending('amit'), true);
    // Started, and hq fell before it wrote so.
    const s = hq.shifts.get(old)!;
    await hq.shifts.relaunch(old, 'model_fresh', s.started_at, { reason: 'model_fresh', kind: s.kind, taskId: null, forceNew: true });
    await until(() => hq.shifts.current('amit')?.state === 'live', 'live');
    const next = hq.shifts.current('amit')!.id;
    await again.sweep();
    assert.ok(hq.mailbox.get(`${FRESH_MSG}start-${next}`));
    assert.equal(again.isFresh(next), true, 'and it counts as the one for this stop');
    await says(e, next, init(TOP));
    await again.sweep();
    assert.equal(said(e, 'eli').length, 1);
  } finally { await e.cleanup(); }
});

test('a new conversation that does not come up: whoever asked hears it, and the task goes back to the queue', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    const { id, who, shift } = await onTask(e);
    e.clock.advance(MIN);
    fresh(e, 'yoav', who);
    handoff(e, who);
    launcher.fail = true;
    await says(e, shift, endTurn);
    await until(() => said(e, 'yoav').length === 1, 'told');
    assert.match(said(e, 'yoav')[0]!.body, /ההפעלה נכשלה/);
    assert.equal(hq.freshConversation.pending(who), false);
    launcher.fail = false;
    const again = () => hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = ? AND id GLOB 'task-*' ORDER BY rowid`).pluck().all(who) as string[];
    for (let i = 0; i < 5 && again().length < 2; i++) { e.clock.advance(30 * MIN); await hq.scheduler.sweep(); await hq.store.idle(); }
    assert.equal(again().length, 2, 'the task started again');
    assert.match(again()[1]!, new RegExp(`^משימה ${id} ממשיכה`));
    assert.doesNotMatch(again()[1]!, /WHAT-WAS|לתקן את הטופס/, 'without the brief');
  } finally { await e.cleanup(); }
});

test('what hq tells him about it, in the worker\'s name, does not answer what he asked the worker', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const old = await stoppedWorker(e);
    await read(e, 'amit', 'q-1', 'owner', 'מה המצב?');
    hq.mailbox.answer(lowAsk(e, 'amit').id, `${FRESH_OPTION}Opus 5.6`, 'owner');
    await sweep(e, hq.cfg.rotation.handoffWaitMs);
    assert.equal(said(e, 'owner').length, 1);
    e.clock.advance(MIN);
    await says(e, old, { kind: 'result', subtype: 'error_during_execution', isError: true } as EngineEvent);
    assert.ok(hq.mailbox.unanswered('amit').some((m) => m.id === 'q-1'));
    e.clock.advance(3 * MIN);
    assert.deepEqual(askedList(hq.store).filter((a) => a.identity === 'amit').map((a) => [a.state, a.reply]), [['open', null]], 'nor in "ביקשת"');

    // Nor is it the report on a task of his that the worker opened.
    const t = hq.scheduler.addTask({ title: 'משימה שלו', project: 'agent-company', state: 'proposal', labels: ['opened-by:amit'] });
    hq.store.db.prepare(`UPDATE tasks SET state = 'done', for_owner = 1, owner_done_at = ?, summary = 'מוכן' WHERE id = ?`).run(e.clock.now(), t.id);
    e.clock.advance(MIN);
    hq.mailbox.tell({ msg_id: `${FRESH_MSG}model-x`, from: 'amit', to: 'owner', body: 'שורה של hq' });
    e.clock.advance(10 * MIN);
    ownerCompletions(hq.store, hq.mailbox);
    assert.ok(hq.mailbox.get(`task-${t.id}-owner-complete`));
  } finally { await e.cleanup(); }
});

test('he asks in the chat: the worker\'s own handoff starts it when the turn ends, he is told it is back, and a message read after the handoff goes over whole', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    const own = () => op(e, 'amit', 'handoff', { state: 'THE-SUMMARY', new_conversation: true });
    const refusals = () => (hq.store.db.prepare(`SELECT ack FROM ops WHERE identity = 'amit' AND op = 'handoff' ORDER BY rowid`).pluck().all() as string[])
      .flatMap((x) => (JSON.parse(x) as OpAck).notes ?? []).filter((n) => n.id.endsWith('-fresh-refused')).map((n) => n.body);
    await read(e, 'amit', 'q-before', 'owner', 'מה המצב?');
    e.clock.advance(MIN);
    const old = await stoppedWorker(e);
    e.clock.advance(MIN);
    own();
    assert.equal(hq.freshConversation.pending('amit'), false, 'not on its own');
    assert.match(refusals()[0]!, /ה-`handoff` נשמר[^]*רק כש/);
    hq.mailbox.answer(lowAsk(e, 'amit').id, 'עצירת העבודה', 'owner');
    e.clock.advance(1);
    own();
    assert.deepEqual([hq.freshConversation.pending('amit'), refusals().length], [false, 2], 'nor after another button');

    await read(e, 'amit', 'q-back', 'owner', 'תחזור ל-5.6');
    hq.shifts.setFields(old, { in_turn: 1 });
    e.clock.advance(MIN);
    own();
    assert.equal(asked(e, old).length, 0, 'the handoff is written already');
    e.clock.advance(1);
    const long = `ועוד דבר ${'א'.repeat(400)} סוף`;
    await read(e, 'amit', 'm-after', 'eli', long);
    hq.shifts.setFields(old, { in_turn: 1 });
    await sweep(e);
    assert.equal(starts(e, 'amit').length, 1, 'not before the turn ends');
    await says(e, old, endTurn);
    await until(() => { const s = hq.shifts.current('amit'); return !!s && s.id !== old && s.state === 'live'; }, 'a new conversation');
    const next = hq.shifts.current('amit')!.id, host = launcher.hosts.get(next)!;
    await until(() => host.sent.some((m) => m.msgId === 'm-after'), 'the message goes over');
    assert.ok(host.sent.find((m) => m.msgId === 'm-after')!.text.includes(long), 'whole');
    assert.match(hq.mailbox.get(`${FRESH_MSG}start-${next}`)!.body, /ומחכה[^]*`owner` שורה אחת: שחזרת/);
    const prime = readFileSync(`${hq.cfg.stateDir}/shifts/${next}/prime.json`, 'utf8');
    assert.doesNotMatch(prime, /WHAT-WAS|new_conversation|m-after/);
    assert.match(prime, /THE-SUMMARY/);
    await says(e, next, init(TOP));
    await sweep(e);
    assert.match(said(e, 'owner')[0]!.body, /רצה על Opus 5\.6\.$/);
  } finally { await e.cleanup(); }
});

test('a stop after the handoff was written: another handoff is asked for before the new conversation starts', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const old = await stoppedWorker(e);
    fresh(e, 'eli', 'amit');
    e.clock.advance(MIN);
    handoff(e, 'amit');
    hq.shifts.setFields(old, { in_turn: 1 });
    e.clock.advance(MIN);
    await read(e, 'amit', 'm-stopped', 'eli', STOPPED);
    await says(e, old, fell(), endTurn);
    await sweep(e, 1);
    assert.deepEqual([starts(e, 'amit').length, asked(e, old).length], [1, 2]);
    const next = await renewed(e, 'amit', old);
    assert.doesNotMatch(e.launcher.hosts.get(next)!.sent.map((m) => m.text).join('\n'), /WHAT-WAS/);
  } finally { await e.cleanup(); }
});

/** Delivered, never echoed as begun. */
async function delivered(e: TestEnv, id: string, body: string): Promise<void> {
  e.hq.mailbox.tell({ msg_id: id, from: 'eli', to: 'amit', body });
  await until(() => e.hq.mailbox.get(id)!.state === 'delivered', `${id} is delivered`);
}
const sentTo = (e: TestEnv, shift: string) => e.launcher.hosts.get(shift)!.sent;

test('a message read with no echo goes over by when it was delivered: before the handoff by id only, after it whole', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const old = await stoppedWorker(e);
    await delivered(e, 'm-quiet', STOPPED);
    await says(e, old, { kind: 'text', text: 'עובדת', messageId: 't1' } as EngineEvent, endTurn);
    fresh(e, 'eli', 'amit');
    e.clock.advance(MIN);
    handoff(e, 'amit');
    hq.shifts.setFields(old, { in_turn: 1 });
    e.clock.advance(MIN);
    await delivered(e, 'm-late', 'AFTER-THE-HANDOFF');
    e.clock.advance(MIN);
    await says(e, old, { kind: 'text', text: 'עוד', messageId: 't2' } as EngineEvent, endTurn);
    await until(() => { const s = hq.shifts.current('amit'); return !!s && s.id !== old && s.state === 'live'; }, 'the new conversation');
    const next = hq.shifts.current('amit')!.id;
    await until(() => sentTo(e, next).some((m) => m.msgId === 'm-late'), 'the late one goes over');
    assert.ok(sentTo(e, next).find((m) => m.msgId === 'm-late')!.text.includes('AFTER-THE-HANDOFF'));
    assert.equal(hq.mailbox.get('m-quiet')!.state, 'seen');
    const prime = readFileSync(`${hq.cfg.stateDir}/shifts/${next}/prime.json`, 'utf8');
    assert.match(prime, /m-quiet from eli/);
    assert.doesNotMatch(prime + sentTo(e, next).map((m) => m.text).join('\n'), /WHAT-WAS/);
  } finally { await e.cleanup(); }
});

test('a host that never reported its exit: what came after the handoff and may not have been read goes over whole, what came before it by id only', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    const old = await stoppedWorker(e);
    await delivered(e, 'm-quiet', STOPPED);
    launcher.hosts.get(old)!.deliveryState('m-quiet', 'started');
    await until(() => hq.mailbox.get('m-quiet')!.state === 'seen', 'read');
    fresh(e, 'eli', 'amit');
    e.clock.advance(MIN);
    handoff(e, 'amit');
    hq.shifts.setFields(old, { in_turn: 1 });
    e.clock.advance(MIN);
    await delivered(e, 'm-late', 'AFTER-THE-HANDOFF');
    e.clock.advance(MIN);
    launcher.hosts.get(old)!.silentExit = true;
    hq.shifts.stopWaitMs = 1000;
    launcher.kill = async (id) => { await launcher.hosts.get(id)?.close(); }; // gone, with no `exited`
    await says(e, old, { kind: 'text', text: 'עובדת', messageId: 't1' } as EngineEvent, endTurn);
    await until(() => { const s = hq.shifts.current('amit'); return !!s && s.id !== old && s.state === 'live'; }, 'the new conversation');
    const next = hq.shifts.current('amit')!.id;
    await until(() => sentTo(e, next).some((m) => m.msgId === 'm-late'), 'the late one goes over');
    assert.ok(sentTo(e, next).find((m) => m.msgId === 'm-late')!.text.includes('AFTER-THE-HANDOFF'));
    const prime = readFileSync(`${hq.cfg.stateDir}/shifts/${next}/prime.json`, 'utf8');
    assert.doesNotMatch(prime, /m-late/, 'once');
    assert.doesNotMatch(prime + sentTo(e, next).map((m) => m.text).join('\n'), /WHAT-WAS/);
  } finally { await e.cleanup(); }
});

test('asked after a long rest with a big context: the same conversation comes back to write a new handoff, and only then a clean one starts', async () => {
  const e = await env();
  try {
    const { hq, launcher } = e;
    const old = await stoppedWorker(e);
    handoff(e, 'amit');
    hq.shifts.setFields(old, { context_tokens: hq.cfg.rotation.restContextTokens + 1, rest_handoff_at: e.clock.now() });
    hq.mailbox.answer(lowAsk(e, 'amit').id, 'המשך בלי מה שנעצר', 'owner'); // an open card is not a rest to replace
    hq.store.db.prepare(`UPDATE messages SET state = 'handled' WHERE to_identity = 'amit' AND id GLOB '${LOW_ASK}*'`).run();
    await hq.shifts.stop(old, 'rest', hq.shifts.get(old)!.started_at);
    await until(() => !hq.shifts.current('amit'), 'rests');
    e.clock.advance(hq.cfg.rotation.restIdleMs + MIN);
    fresh(e, 'eli', 'amit');
    await until(() => hq.shifts.current('amit')?.state === 'live', 'awake');
    assert.deepEqual([hq.shifts.current('amit')!.id, launcher.launches.at(-1)!.resume], [old, true]);
    await sweep(e);
    assert.equal(hq.mailbox.get(`${FRESH_MSG}start-${old}`), undefined);
    const next = await renewed(e, 'amit', old);
    const prime = readFileSync(`${hq.cfg.stateDir}/shifts/${next}/prime.json`, 'utf8');
    assert.doesNotMatch(prime + sentTo(e, next).map((m) => m.text).join('\n'), /WHAT-WAS/);
  } finally { await e.cleanup(); }
});

test('a conversation replaced another way meanwhile is not taken for the clean one, and whoever asked hears it', async () => {
  const e = await env();
  try {
    const { hq } = e;
    await stoppedWorker(e);
    fresh(e, 'eli', 'amit');
    await hq.shifts.request('amit', { reason: 'stuck', forceNew: true });
    await until(() => hq.shifts.current('amit')?.state === 'live', 'replaced');
    await sweep(e);
    const next = hq.shifts.current('amit')!.id;
    assert.match(said(e, 'eli')[0]!.body, /הוחלפה בינתיים מסיבה אחרת/);
    assert.deepEqual([hq.freshConversation.pending('amit'), hq.freshConversation.isFresh(next), hq.mailbox.get(`${FRESH_MSG}start-${next}`)], [false, false, undefined]);
  } finally { await e.cleanup(); }
});
