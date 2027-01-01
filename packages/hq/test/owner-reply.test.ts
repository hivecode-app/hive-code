// The conversation model with the owner (docs/app/chat.md §2.3א): in a turn he started, the worker's text is the reply
// (one bubble, not a `tell` on top of it), and a `tell` to him in that turn never replaces it (08/11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv as makeEnvAny, ORG_YAML, until, type TestEnv } from './helpers.ts';
import { quiet } from './quiet.ts';

// A Hebrew-speaking owner, like רן: the worker texts below are Hebrew, and a note keeps only his language.
const makeEnv = () => makeEnvAny({ org: `${ORG_YAML}owner_language: he\n` });

async function ownerTurn(env: TestEnv, id: string, body: string) {
  const { hq, launcher } = env;
  hq.mailbox.tell({ msg_id: id, to: 'eli', body });
  await until(() => hq.mailbox.get(id)!.state === 'delivered', 'delivered');
  const host = launcher.hosts.get('eli-1')!;
  host.deliveryState(id, 'started');
  await until(() => hq.mailbox.get(id)!.state === 'seen', 'seen');
  return host;
}

const toOwner = (env: TestEnv) => env.hq.mailbox.list('owner').filter((m) => m.from_identity === 'eli' && m.to_identity === 'owner');

test('owner-triggered turn: the final assistant text becomes exactly one stored reply (ref + text_ref), his message handled', async () => {
  const env = await makeEnv();
  try {
    const host = await ownerTurn(env, 'm-hi', 'היי');
    host.event({ kind: 'text', text: 'רגע, בודק', messageId: 'msg_a' });
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'gh pr list' } });
    host.event({ kind: 'tool_result', toolUseId: 't1', isError: false, preview: '' });
    host.event({ kind: 'text', text: 'היי רן. PR #17 מוזג. לפתוח צוות ל-CI?', messageId: 'msg_b' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'היי רן. PR #17 מוזג. לפתוח צוות ל-CI?' });
    await until(() => toOwner(env).length === 1, 'reply stored');
    const [r] = toOwner(env);
    assert.equal(r!.id, 'm-hi-reply');
    assert.equal(r!.ref, 'm-hi');
    assert.equal(r!.text_ref, 'msg_b', 'the app merges the streamed bubble and this message by text_ref');
    assert.equal(r!.body, 'רגע, בודק\n\nהיי רן. PR #17 מוזג. לפתוח צוות ל-CI?', 'every text block of the turn, in order');
    assert.equal(env.hq.mailbox.get('m-hi')!.state, 'handled');
    assert.ok(env.hq.store.eventsAfter(0, 5000).some((e) => e.type === 'message.new' && (e.data as { id: string }).id === 'm-hi-reply'),
      'message.new → conversation list, inbox badge, notifications');

    // A replay of the same result (hq restart) does not store a second reply.
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'היי רן. PR #17 מוזג. לפתוח צוות ל-CI?' });
    await quiet(env);
    assert.equal(toOwner(env).length, 1);
  } finally { await env.cleanup(); }
});

test('08/11 adi: a tell to him in his turn is a separate message; the text written after it is still the stored reply', async () => {
  const env = await makeEnv();
  try {
    const host = await ownerTurn(env, 'm-1794073849539-0', 'אני סוגר את האפליקציה תשלח את ההתראה ואז תגיד לי מה הוא נשאר פתוח לפני שמעלים בהשקה');
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'mcp__company__tell', input: { to: 'owner', urgency: 'now', body: 'הודעת בדיקה' } });
    env.hq.mailbox.tell({ msg_id: 'adi-12:mw6p91bn-026bffb8d7', from: 'eli', to: 'owner', body: 'הודעת בדיקה' }); // no ref, as in the DB
    host.event({ kind: 'tool_result', toolUseId: 't1', isError: false, preview: '{"queued":true}' });
    host.event({ kind: 'tool_use', toolUseId: 't2', name: 'Bash', input: { command: 'journalctl …' } });
    host.event({ kind: 'tool_result', toolUseId: 't2', isError: false, preview: '' });
    const text = 'שלחתי לך הודעת בדיקה.\n\n**מה נשאר לפני ההשקה:** …';
    host.event({ kind: 'text', text, messageId: 'msg_launch' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text });
    await until(() => toOwner(env).length === 2, 'reply stored next to the tell');
    const r = env.hq.mailbox.get('m-1794073849539-0-reply')!;
    assert.equal(r.body, text);
    assert.equal(r.ref, 'm-1794073849539-0');
    assert.equal(r.text_ref, 'msg_launch');
    assert.equal(env.hq.mailbox.get('adi-12:mw6p91bn-026bffb8d7')!.body, 'הודעת בדיקה', 'the tell stays as it was');
    assert.equal(env.hq.mailbox.get('m-1794073849539-0')!.state, 'handled');
  } finally { await env.cleanup(); }
});

test('a tell stored with no tool call (the API from Bash) does not suppress the turn\'s text either', async () => {
  const env = await makeEnv();
  try {
    const host = await ownerTurn(env, 'm-hi2', 'היי');
    env.hq.mailbox.tell({ msg_id: 'eli-1:tell', from: 'eli', to: 'owner', body: 'היי רן. לפתוח צוות?' });
    assert.equal(env.hq.mailbox.get('m-hi2')!.state, 'seen');
    host.event({ kind: 'text', text: 'PR #17 מוזג.', messageId: 'msg_c' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'PR #17 מוזג.' });
    await until(() => toOwner(env).length === 2, 'reply stored');
    assert.deepEqual(toOwner(env).map((m) => m.id).sort(), ['eli-1:tell', 'm-hi2-reply']);
    assert.equal(env.hq.mailbox.get('m-hi2')!.state, 'handled');
  } finally { await env.cleanup(); }
});

test('a tell to him with ref (his message handled on the spot) still leaves the text as the reply; another result stores no second', async () => {
  const env = await makeEnv();
  try {
    const host = await ownerTurn(env, 'm-r', 'מה נשאר?');
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'mcp__company__tell', input: { to: 'owner', ref: 'm-r', body: 'בדיקה' } });
    env.hq.mailbox.tell({ msg_id: 'eli-1:t', from: 'eli', to: 'owner', body: 'בדיקה', ref: 'm-r' });
    assert.equal(env.hq.mailbox.get('m-r')!.state, 'handled');
    host.event({ kind: 'text', text: 'הנה מה שנשאר: X', messageId: 'msg_r' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'הנה מה שנשאר: X' });
    await until(() => !!env.hq.mailbox.get('m-r-reply'), 'reply stored');
    assert.equal(env.hq.mailbox.get('m-r-reply')!.body, 'הנה מה שנשאר: X');
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'הנה מה שנשאר: X' });
    await quiet(env);
    assert.deepEqual(toOwner(env).map((m) => m.id).sort(), ['eli-1:t', 'm-r-reply']);
  } finally { await env.cleanup(); }
});

test('a tell to a name instead of an id ("רן") is rejected; the turn\'s text is still his reply', async () => {
  const env = await makeEnv();
  try {
    const host = await ownerTurn(env, 'm-n', 'היי');
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'mcp__company__tell', input: { to: 'רן', body: 'היי' } });
    host.event({ kind: 'text', text: 'היי רן.', messageId: 'msg_n' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'היי רן.' });
    await until(() => toOwner(env).length === 1, 'reply stored');
    assert.equal(toOwner(env)[0]!.id, 'm-n-reply');
  } finally { await env.cleanup(); }
});

test('text, then tools (request_go among them), then a round with no text: every text he saw stream in is the stored reply', async () => {
  const env = await makeEnv();
  try {
    const host = await ownerTurn(env, 'm-long', 'מה המצב?');
    host.event({ kind: 'text', text: 'התשובה הארוכה על 4% ועצירות.', messageId: 'msg_l1' });
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'mcp__company__open_team', input: {} });
    host.event({ kind: 'text', text: 'Good — deploying.', messageId: 'msg_l2' });
    host.event({ kind: 'tool_use', toolUseId: 't2', name: 'mcp__company__request_go', input: {} });
    host.event({ kind: 'text', text: 'ביקשתי GO.', messageId: 'msg_l3' });
    host.event({ kind: 'tool_use', toolUseId: 't3', name: 'mcp__company__remember', input: {} });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: '' });
    await until(() => toOwner(env).length === 1, 'reply stored');
    const [r] = toOwner(env);
    assert.equal(r!.body, 'התשובה הארוכה על 4% ועצירות.\n\nGood — deploying.\n\nביקשתי GO.', 'a GO card cuts nothing');
    assert.equal(r!.text_ref, 'msg_l3');
    assert.equal(env.hq.mailbox.get('m-long')!.state, 'handled');
  } finally { await env.cleanup(); }
});

test('an ask alone, with no text: his message is answered by the card, and no empty reply is stored', async () => {
  const env = await makeEnv();
  try {
    const host = await ownerTurn(env, 'm-q', 'מה המצב?');
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'mcp__company__ask', input: { question: 'למזג?', options: ['כן', 'לא'] } });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: '' });
    await until(() => env.hq.mailbox.get('m-q')!.state === 'handled', 'handled by the card');
    assert.equal(toOwner(env).length, 0);
  } finally { await env.cleanup(); }
});

// 07/11 21:01, dana-7: a teammate's message opened the turn, she sent him an ask, his two messages were read right after it,
// he answered the ask mid-turn, and she wrote him two real answers. Nothing was stored, his messages were marked handled,
// and the bubbles he watched stream in vanished.
test('07/11 dana: his messages read after an ask, his answer to it mid-turn, then two answers: all stored, nothing lost', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.mailbox.tell({ msg_id: 'b-1', from: 'rotem', to: 'eli', body: 'א1 וא2 מוזגו' });
    await until(() => hq.mailbox.get('b-1')!.state === 'delivered');
    const host = launcher.hosts.get('eli-1')!;
    host.deliveryState('b-1', 'started');
    await until(() => hq.mailbox.get('b-1')!.state === 'seen');
    host.event({ kind: 'tool_use', toolUseId: 't0', name: 'mcp__company__tell', input: { to: 'rotem', ref: 'b-1', body: 'יופי' } });
    hq.mailbox.tell({ msg_id: 'm-7', to: 'eli', body: 'רגע זה בעצם התיקון של יום שישי?' });
    hq.mailbox.tell({ msg_id: 'm-9', to: 'eli', body: 'תנסה להבין מאיפה השגיאה' });
    await until(() => hq.mailbox.get('m-7')!.state === 'delivered' && hq.mailbox.get('m-9')!.state === 'delivered');
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'mcp__company__ask', input: { headline: 'להעביר ל-Hetzner?', question: 'הדוח' } });
    host.deliveryState('m-7', 'started');
    host.deliveryState('m-9', 'started');
    await until(() => hq.mailbox.get('m-7')!.state === 'seen' && hq.mailbox.get('m-9')!.state === 'seen');
    host.event({ kind: 'tool_use', toolUseId: 't2', name: 'Bash', input: { command: 'kubectl logs' } });
    host.event({ kind: 'text', text: 'שתי תשובות.', messageId: 'msg_two' });
    host.event({ kind: 'tool_use', toolUseId: 't3', name: 'mcp__company__open_team', input: {} });
    hq.mailbox.tell({ msg_id: 'q-answer', to: 'eli', body: 'תשובה לשאלה: להעביר אם בדקת', ref: 'q' });
    await until(() => hq.mailbox.get('q-answer')!.state === 'delivered');
    host.deliveryState('q-answer', 'started');
    await until(() => hq.mailbox.get('q-answer')!.state === 'seen');
    host.event({ kind: 'text', text: 'בודקת את Hetzner באינטרנט ואת המחיר.', messageId: 'msg_chk' });
    host.event({ kind: 'tool_use', toolUseId: 't4', name: 'WebSearch', input: { query: 'Hetzner' } });
    const last = 'בדקתי את שני התנאים.';
    host.event({ kind: 'text', text: last, messageId: 'msg_both' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: last });
    await until(() => !!hq.mailbox.get('q-answer-reply'), 'reply stored');
    const r = hq.mailbox.get('q-answer-reply')!;
    assert.equal(r.body, 'שתי תשובות.\n\nבודקת את Hetzner באינטרנט ואת המחיר.\n\nבדקתי את שני התנאים.');
    assert.equal(r.text_ref, 'msg_both');
    for (const id of ['m-7', 'm-9', 'q-answer']) assert.equal(hq.mailbox.get(id)!.state, 'handled', id);
  } finally { await env.cleanup(); }
});

test('his message read after all the text of the turn is not what the reply answers: it stays unanswered', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const host = await ownerTurn(env, 'm-1', 'מה המצב?');
    host.event({ kind: 'text', text: 'המצב טוב.', messageId: 'msg_ok' });
    hq.mailbox.tell({ msg_id: 'm-2', to: 'eli', body: 'ומה עם השרת?' });
    await until(() => hq.mailbox.get('m-2')!.state === 'delivered');
    host.deliveryState('m-2', 'started');
    await until(() => hq.mailbox.get('m-2')!.state === 'seen');
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'true' } });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: '' });
    await until(() => !!hq.mailbox.get('m-1-reply'), 'reply stored');
    assert.equal(hq.mailbox.get('m-1-reply')!.ref, 'm-1');
    assert.equal(hq.mailbox.get('m-2-reply'), undefined);
    assert.equal(hq.mailbox.get('m-1')!.state, 'handled');
    assert.equal(hq.mailbox.get('m-2')!.state, 'seen');
    assert.deepEqual(hq.mailbox.unanswered('eli').map((m) => m.id), ['m-2']);

    // His next message gets a reply: that answers the one left open before it too, and the task can close.
    hq.mailbox.tell({ msg_id: 'm-3', to: 'eli', body: '?? השרת' });
    await until(() => hq.mailbox.get('m-3')!.state === 'delivered');
    host.deliveryState('m-3', 'started');
    await until(() => hq.mailbox.get('m-3')!.state === 'seen');
    host.event({ kind: 'text', text: 'השרת תקין, סליחה.', messageId: 'msg_srv' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'השרת תקין, סליחה.' });
    await until(() => !!hq.mailbox.get('m-3-reply'), 'second reply stored');
    assert.deepEqual(hq.mailbox.unanswered('eli').map((m) => m.id), []);
  } finally { await env.cleanup(); }
});

test('his message read after the last thing that reached him stays unanswered, even though the turn sent him an ask', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.mailbox.tell({ msg_id: 'r-1', from: 'rotem', to: 'eli', body: 'תבדוק' });
    await until(() => hq.mailbox.get('r-1')!.state === 'delivered');
    const host = launcher.hosts.get('eli-1')!;
    host.deliveryState('r-1', 'started');
    await until(() => hq.mailbox.get('r-1')!.state === 'seen');
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'mcp__company__ask', input: { question: 'לפרוס?' } });
    hq.mailbox.tell({ msg_id: 'm-late', to: 'eli', body: 'ומה עם השרת?' });
    await until(() => hq.mailbox.get('m-late')!.state === 'delivered');
    host.deliveryState('m-late', 'started');
    await until(() => hq.mailbox.get('m-late')!.state === 'seen');
    host.event({ kind: 'tool_use', toolUseId: 't2', name: 'Bash', input: { command: 'true' } });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: '' });
    await until(() => hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    await quiet(env);
    assert.equal(hq.mailbox.get('m-late')!.state, 'seen');
    assert.deepEqual(hq.mailbox.unanswered('eli').map((m) => m.id), ['m-late']);
  } finally { await env.cleanup(); }
});

test('his message left from an errored turn does not make a later, unrelated turn a reply', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const host = await ownerTurn(env, 'm-err', 'היי');
    host.event({ kind: 'result', subtype: 'error_during_execution', isError: true });
    await until(() => hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    assert.equal(hq.mailbox.get('m-err')!.state, 'seen', 'not answered, not hidden');
    hq.mailbox.tell({ msg_id: 'r-2', from: 'rotem', to: 'eli', body: 'תבדוק' });
    await until(() => hq.mailbox.get('r-2')!.state === 'delivered');
    host.deliveryState('r-2', 'started');
    await until(() => hq.mailbox.get('r-2')!.state === 'seen');
    host.event({ kind: 'text', text: 'קיבלתי מרותם, בודק לבד.', messageId: 'msg_r' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'קיבלתי מרותם, בודק לבד.' });
    // The second result processed, not only a fixed 100ms: on a loaded CI runner it was handled after cleanup closed the DB (#529).
    await until(() => (hq.store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'engine.result'`).get() as { n: number }).n >= 2, 'second turn over');
    await quiet(env);
    assert.equal(toOwner(env).length, 0, 'internal text of a turn rotem started is not a reply to him');
  } finally { await env.cleanup(); }
});

/** hq's or a teammate's message goes into a turn of eli. */
async function into(env: TestEnv, id: string, from: string) {
  const { hq, launcher } = env;
  hq.mailbox.tell({ msg_id: id, from, to: 'eli', body: 'המשך מאיפה שעצרת.', priority: 'next' });
  await until(() => hq.mailbox.get(id)!.state === 'delivered', `${id} delivered`);
  launcher.hosts.get('eli-1')!.deliveryState(id, 'started');
  await until(() => hq.mailbox.get(id)!.state === 'seen', `${id} seen`);
}
const turns = (env: TestEnv) => (env.hq.store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'engine.result'`).get() as { n: number }).n;
const LIMIT = "You've hit your weekly limit · resets Jan 3, 1pm (Asia/Jerusalem)";
/** A turn that ends on Claude's refusal: its words come as a text block and again in the result. */
async function refused(env: TestEnv, n: number) {
  const host = env.launcher.hosts.get('eli-1')!;
  host.event({ kind: 'text', text: LIMIT, messageId: `msg_limit${n}` });
  host.event({ kind: 'result', subtype: 'success', isError: true, text: LIMIT });
  await until(() => turns(env) === n && env.hq.shifts.get('eli-1')!.in_turn === 0, `turn ${n} over`);
}

test('the quota ran out on his message, and the turn after the account switch asks and answers: its text is the reply', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const host = await ownerTurn(env, 'm-cut', 'המייל הזה לא נכון');
    host.event({ kind: 'text', text: 'אני בודק מה כתוב שם.', messageId: 'msg_1' });
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'grep' } });
    await refused(env, 1);
    // hq tells him in the worker's name that his message was not reached: that is not the worker's answer.
    hq.mailbox.tell({ msg_id: 'quota-stop-eli-1-owner', from: 'eli', to: 'owner', body: 'אלי לא הגיע להודעה שלך' });
    assert.deepEqual(hq.mailbox.unanswered('eli').map((m) => m.id), ['m-cut'], 'still waits');
    // A system message opens a turn of its own on the empty account, and it is refused too.
    await into(env, 'eli-1:x-estimate', 'hq');
    await refused(env, 2);
    await into(env, 'account-switch-eli-1-1798715556299', 'hq');
    host.event({ kind: 'tool_use', toolUseId: 't2', name: 'mcp__company__ask', input: { question: 'לפרסם?' } });
    hq.mailbox.ask({ from: 'eli', question: 'לפרסם?', options: [{ label: 'כן' }, { label: 'לא' }], blocking: false } as never);
    host.event({ kind: 'text', text: 'צדקת לגבי המייל. שאלתי בכרטיס על הפרסום.', messageId: 'msg_2' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'צדקת לגבי המייל. שאלתי בכרטיס על הפרסום.' });
    await until(() => !!hq.mailbox.get('m-cut-reply'), 'reply stored');
    const r = hq.mailbox.get('m-cut-reply')!;
    assert.equal(r.body, 'אני בודק מה כתוב שם.\n\nצדקת לגבי המייל. שאלתי בכרטיס על הפרסום.', 'one turn, without Claude\'s refusal');
    assert.equal(r.ref, 'm-cut');
    assert.equal(r.text_ref, 'msg_2');
    assert.equal(hq.mailbox.get('m-cut')!.state, 'handled');
    // What comes after it is answered: another message of hq's that sends it on makes no second reply.
    await into(env, 'quota-stop-eli-1-resume', 'hq');
    host.event({ kind: 'text', text: 'ממשיך בעבודה.', messageId: 'msg_3' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'ממשיך בעבודה.' });
    await until(() => turns(env) === 4, 'fourth turn over');
    await quiet(env);
    assert.deepEqual(toOwner(env).filter((m) => m.id.endsWith('-reply')).map((m) => m.id), ['m-cut-reply']);
  } finally { await env.cleanup(); }
});

test('a turn cut on purpose or by an error after a card to him: the turn that goes on is the reply, on the end of a quota stop too', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const host = await ownerTurn(env, 'm-card', 'מה המצב?');
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'mcp__company__ask', input: { question: 'לפרסם?' } });
    host.event({ kind: 'result', subtype: 'error_during_execution', isError: true, interrupted: true });
    await until(() => turns(env) === 1 && hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    assert.equal(hq.mailbox.get('m-card')!.state, 'handled', 'the card reached him');
    await into(env, 'quota-stop-eli-5-resume', 'hq');
    host.event({ kind: 'text', text: 'המצב: X.', messageId: 'msg_x' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'המצב: X.' });
    await until(() => !!hq.mailbox.get('m-card-reply'), 'reply stored');
    assert.equal(hq.mailbox.get('m-card-reply')!.body, 'המצב: X.');
  } finally { await env.cleanup(); }
});

test('only the turn hq sends back to the cut work is the reply: not a teammate\'s in between, nor one after a turn that worked', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const host = await ownerTurn(env, 'm-old', 'היי');
    await refused(env, 1);
    await into(env, 'r-9', 'rotem');
    host.event({ kind: 'text', text: 'בודק לרותם.', messageId: 'msg_g' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'בודק לרותם.' });
    await until(() => turns(env) === 2, 'rotem\'s turn over');
    await into(env, 'account-switch-eli-1-7', 'hq');
    host.event({ kind: 'text', text: 'ממשיך עם רותם.', messageId: 'msg_h' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'ממשיך עם רותם.' });
    await until(() => turns(env) === 3, 'third turn over');
    await quiet(env);
    assert.equal(hq.mailbox.get('m-old-reply'), undefined);
    assert.deepEqual(hq.mailbox.unanswered('eli').map((m) => m.id), ['m-old']);
  } finally { await env.cleanup(); }
});

/** The run of eli's shift ends with no result, and the same shift starts again. */
function again(env: TestEnv, reason: string) {
  env.hq.store.emit('shift.state', 'eli', { shift: 'eli-1', state: 'ended', reason });
  env.hq.store.emit('shift.state', 'eli', { shift: 'eli-1', state: 'starting' });
}

test('a run killed on his message, with no result: the turn hq sent on is the reply, one a teammate opened is not', async () => {
  for (const from of ['hq', 'rotem']) for (const first of [true, false]) {
    const env = await makeEnv();
    try {
      const { hq } = env;
      if (!first) {
        const h = await ownerTurn(env, 'm-0', 'בוקר טוב');
        h.event({ kind: 'text', text: 'בוקר טוב.', messageId: 'msg_0' });
        h.event({ kind: 'result', subtype: 'success', isError: false, text: 'בוקר טוב.' });
        await until(() => !!hq.mailbox.get('m-0-reply') && hq.shifts.get('eli-1')!.in_turn === 0, 'answered');
      }
      const h = await ownerTurn(env, 'm-kill', 'היי');
      h.event({ kind: 'text', text: 'בודק.', messageId: 'msg_1' });
      await until(() => !!hq.store.db.prepare(`SELECT 1 FROM events WHERE type = 'engine.text' AND data LIKE '%msg_1%'`).get(), 'text logged');
      again(env, 'account_switch');
      const n = turns(env);
      await into(env, from === 'hq' ? 'account-switch-eli-1-5' : 'r-9', from);
      h.event({ kind: 'text', text: 'הכול תקין.', messageId: 'msg_2' });
      h.event({ kind: 'result', subtype: 'success', isError: false, text: 'הכול תקין.' });
      await until(() => turns(env) === n + 1, 'turn over');
      await quiet(env);
      if (from === 'hq') assert.equal(hq.mailbox.get('m-kill-reply')?.body, 'בודק.\n\nהכול תקין.');
      else {
        assert.equal(hq.mailbox.get('m-kill-reply'), undefined, `first ${first}: a teammate's turn is no reply`);
        assert.equal(hq.mailbox.get('m-kill')!.state, 'seen');
      }
    } finally { await env.cleanup(); }
  }
});

test('an old message of his, its turn\'s result pruned: neither a teammate\'s turn nor one hq sends on after a rest answers it', async () => {
  for (const [id, from] of [['r-9', 'rotem'], ['quota-stop-eli-5-resume', 'hq']] as const) {
    const env = await makeEnv();
    try {
      const { hq } = env;
      const host = await ownerTurn(env, 'm-old', 'תעצור');
      host.event({ kind: 'result', subtype: 'error_during_execution', isError: true, interrupted: true });
      await until(() => turns(env) === 1 && hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
      // The log keeps shift.state and message.state after the engine events are gone.
      hq.store.db.prepare(`DELETE FROM events WHERE type = 'engine.result'`).run();
      again(env, 'rest');
      await into(env, id, from);
      host.event({ kind: 'text', text: 'בודק לרותם.', messageId: 'msg_g' });
      host.event({ kind: 'result', subtype: 'success', isError: false, text: 'בודק לרותם.' });
      await until(() => turns(env) === 1, 'second turn over');
      await quiet(env);
      assert.equal(hq.mailbox.get('m-old-reply'), undefined, id);
      assert.equal(hq.mailbox.get('m-old')!.state, 'seen', id);
    } finally { await env.cleanup(); }
  }
});

test('refused on his message, rested until the quota is back, and hq sent it on: the reply', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const host = await ownerTurn(env, 'm-night', 'מה המצב?');
    await refused(env, 1);
    again(env, 'rest');
    await into(env, 'quota-stop-eli-5-resume', 'hq');
    host.event({ kind: 'text', text: 'המצב: X.', messageId: 'msg_x' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'המצב: X.' });
    await until(() => !!hq.mailbox.get('m-night-reply'), 'reply stored');
    assert.equal(hq.mailbox.get('m-night-reply')!.body, 'המצב: X.');
  } finally { await env.cleanup(); }
});

test('lumo-t552 25/10: the text of a turn he did not start, that he saw stream in, stays in his conversation as a quiet note', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.mailbox.tell({ msg_id: 'r-1', from: 'rotem', to: 'eli', body: 'תבדוק' });
    await until(() => hq.mailbox.get('r-1')!.state === 'delivered');
    const host = launcher.hosts.get('eli-1')!;
    host.deliveryState('r-1', 'started');
    await until(() => hq.mailbox.get('r-1')!.state === 'seen');
    host.event({ kind: 'text', text: 'הנה הודעת הפרומו:', messageId: 'msg_e' });
    host.event({ kind: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'ls' } });
    host.event({ kind: 'tool_result', toolUseId: 't1', isError: false, preview: '' });
    host.event({ kind: 'text', text: 'כשענבל תאשר, אעדכן אותך.', messageId: 'msg_f' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'כשענבל תאשר, אעדכן אותך.' });
    const notes = () => hq.mailbox.list('eli').filter((m) => m.kind === 'note');
    await until(() => notes().length === 1, 'note stored');
    const [n] = notes();
    assert.equal(n!.to_identity, 'owner');
    assert.equal(n!.body, 'כשענבל תאשר, אעדכן אותך.', 'the final text only, not what came before the tools');
    assert.equal(n!.id, 'eli-note-msg_f', 'keyed by the block, the same however the log is replayed');
    assert.equal(n!.text_ref, 'msg_f', 'the app shows it once, over the streamed bubble');
    assert.equal(n!.state, 'handled');
    assert.equal(toOwner(env).length, 0, 'not a line in his conversation list');
    assert.equal(hq.conversations.get('eli').unread, 0, 'not unread');
    assert.ok(!hq.store.eventsAfter(0, 5000).some((e) => e.type === 'conv.alert'), 'no alert');
    // A replay of the same result (hq restart) keeps one.
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'כשענבל תאשר, אעדכן אותך.' });
    await quiet(env);
    assert.equal(notes().length, 1);
  } finally { await env.cleanup(); }
});

test('a safeguards\' stop: the CLI\'s English words are kept in nothing he reads, only what the worker wrote (yoav, 24/12)', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const error = 'API Error: claude-opus-5-6\'s safeguards flagged this message. Our intentionally broad safeguards allow us to deliver more capabilities.\n\nDetails: `[cyber]`\n\nRequest ID: req_1';
    const stop = async (id: string, from: string, text?: string) => {
      hq.mailbox.tell({ msg_id: id, from, to: 'eli', body: 'תבדוק' });
      await until(() => hq.mailbox.get(id)!.state === 'delivered');
      const host = launcher.hosts.get('eli-1')!;
      host.deliveryState(id, 'started');
      await until(() => hq.mailbox.get(id)!.state === 'seen');
      if (text) host.event({ kind: 'text', text, messageId: `${id}-a` });
      host.event({ kind: 'text', text: error, messageId: `${id}-b` });
      host.event({ kind: 'result', subtype: 'success', isError: true, text: error });
      await quiet(env);
    };
    await stop('r-1', 'rotem', 'בודק את השאלות הפתוחות.');
    await stop('r-2', 'rotem');
    await stop('o-1', 'owner', 'מתחיל לבדוק.');
    const his = hq.mailbox.list('eli').filter((m) => m.to_identity === 'owner');
    assert.deepEqual(his.map((m) => [m.id, m.body, m.text_ref]), [['eli-note-r-1-a', 'בודק את השאלות הפתוחות.', 'r-1-a']], 'over the bubble he saw');
    assert.equal(hq.mailbox.get('o-1')!.state, 'seen', 'his message stays unanswered');
  } finally { await env.cleanup(); }
});

test('no note for a turn that only wrote "בודק" before its tools, or that reached him itself (a message stored to him)', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const turn = async (id: string) => {
      hq.mailbox.tell({ msg_id: id, from: 'rotem', to: 'eli', body: 'תבדוק' });
      await until(() => hq.mailbox.get(id)!.state === 'delivered');
      const host = launcher.hosts.get('eli-1')!;
      host.deliveryState(id, 'started');
      await until(() => hq.mailbox.get(id)!.state === 'seen');
      return host;
    };
    let host = await turn('r-4');
    host.event({ kind: 'text', text: 'בודק', messageId: 'msg_h' });
    host.event({ kind: 'tool_use', toolUseId: 't2', name: 'Bash', input: { command: 'ls' } });
    host.event({ kind: 'tool_result', toolUseId: 't2', isError: false, preview: '' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: '' });
    await until(() => hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    host = await turn('r-5');
    hq.mailbox.tell({ msg_id: 'eli-api', from: 'eli', to: 'owner', body: 'הפרומו יצא.' }); // the API from Bash: no tool call to see
    host.event({ kind: 'text', text: 'שלחתי לרן שהפרומו יצא.', messageId: 'msg_i' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'שלחתי לרן שהפרומו יצא.' });
    await quiet(env);
    assert.deepEqual(hq.mailbox.list('eli').filter((m) => m.kind === 'note').map((m) => m.body), []);
  } finally { await env.cleanup(); }
});

test('p0 08/11: a turn he did not start that ends in English, an empty line or a bare waiting line leaves no note with him', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const ending = async (id: string, text: string) => {
      hq.mailbox.tell({ msg_id: id, from: 'rotem', to: 'eli', body: 'תבדוק' });
      await until(() => hq.mailbox.get(id)!.state === 'delivered');
      const host = launcher.hosts.get('eli-1')!;
      host.deliveryState(id, 'started');
      await until(() => hq.mailbox.get(id)!.state === 'seen');
      host.event({ kind: 'tool_use', toolUseId: `t-${id}`, name: 'Bash', input: { command: 'gh pr checks' } });
      host.event({ kind: 'tool_result', toolUseId: `t-${id}`, isError: false, preview: '' });
      host.event({ kind: 'text', text, messageId: `msg-${id}` });
      host.event({ kind: 'result', subtype: 'success', isError: false, text });
      await until(() => hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    };
    await ending('r-en', "I'll wait for the run to finish."); // lumo-t1509, 07/11
    await ending('r-en2', 'Dana knows. I\'m waiting for the second verifier before I write the fixes.\n\n- **What happened:** the probe timed out twice.');
    await ending('r-zwnj', '\u200c'); // a note whose whole body was this, 07/11
    await ending('r-wait-en', 'Waiting for CI.');
    await ending('r-wait-he', 'מחכה ל-CI ולסקירה.');
    await ending('r-wait-he2', 'ממשיך לחכות לסקירה ול-CI.');
    await ending('r-done', 'Done.');
    const kept = [
      'מחכה לך: לאשר את הפריסה?',
      'ממתין לאישור של רן על הפריסה',
      'מחכה ל-CI. בינתיים מצאתי שהבאג נובע ממטמון ישן ותיקנתי אותו ב-#503.',
      'הבדיקות ירוקות, ממזגת אחרי הסקירה. הודעות השגיאה היו:\nError: connect ECONNREFUSED while the runner was offline\nError: the second retry also timed out after thirty seconds',
    ];
    for (const [i, text] of kept.entries()) await ending(`r-ok${i}`, text);
    const notes = () => hq.mailbox.list('eli').filter((m) => m.kind === 'note').map((m) => m.body);
    await until(() => notes().length === kept.length, 'the notes in his language');
    assert.deepEqual(notes().sort(), [...kept].sort(), 'a line that waits on him, a wait with content, Hebrew with English errors in it: kept');
    const dropped = () => hq.store.eventsAfter(0, 5000).filter((e) => e.type === 'note.dropped').map((e) => (e.data as { reason: string }).reason);
    assert.deepEqual(dropped(), ['language', 'language', 'empty', 'waiting', 'waiting', 'waiting', 'language'], 'dropped, and not silently');
    // hq replays a dropped turn (a restart): the drop is logged once.
    await ending('r-done2', 'Done.');
    await until(() => dropped().length === 8, 'r-done2 dropped');
    const last = hq.store.eventsAfter(0, 5000).filter((e) => e.type === 'engine.result').at(-1)!;
    (hq.mailbox as unknown as { onTurnEnd(row: { id: string; identity: string }, ev: { isError: boolean; text?: string }): void })
      .onTurnEnd({ id: 'eli-1', identity: 'eli' }, { isError: false, text: 'Done.', ...(last.data as object) });
    await quiet(env);
    assert.equal(dropped().length, 8, 'r-done2 once, not twice');

    // A broken org.yaml mid-run keeps his language (the last one that parsed): a Hebrew note is still kept.
    writeFileSync(join(env.cfg.companyDir, 'org.yaml'), 'owner: [\n');
    await ending('r-broken', 'הבדיקות ירוקות, ממזגת אחרי הסקירה.');
    await until(() => notes().includes('הבדיקות ירוקות, ממזגת אחרי הסקירה.'), 'Hebrew note kept with a broken org.yaml');
  } finally { await env.cleanup(); }
});

test('an English-speaking owner: a note in Hebrew is not kept, one in English is', async () => {
  const env = await makeEnvAny();
  try {
    const { hq, launcher } = env;
    for (const [id, text] of [['r-he', 'כשענבל תאשר, אעדכן אותך על התוצאה.'], ['r-en', 'Once Inbal approves, I will update you on the result.']]) {
      hq.mailbox.tell({ msg_id: id!, from: 'rotem', to: 'eli', body: 'check' });
      await until(() => hq.mailbox.get(id!)!.state === 'delivered');
      const host = launcher.hosts.get('eli-1')!;
      host.deliveryState(id!, 'started');
      await until(() => hq.mailbox.get(id!)!.state === 'seen');
      host.event({ kind: 'text', text: text!, messageId: `msg-${id}` });
      host.event({ kind: 'result', subtype: 'success', isError: false, text: text! });
      await until(() => hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    }
    await until(() => hq.mailbox.list('eli').some((m) => m.kind === 'note'), 'note stored');
    assert.deepEqual(hq.mailbox.list('eli').filter((m) => m.kind === 'note').map((m) => m.body), ['Once Inbal approves, I will update you on the result.']);
  } finally { await env.cleanup(); }
});

test('a note is the worker\'s own final text: a subagent\'s report after its Agent call is not in it', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.mailbox.tell({ msg_id: 'r-6', from: 'rotem', to: 'eli', body: 'תבדוק' });
    await until(() => hq.mailbox.get('r-6')!.state === 'delivered');
    const host = launcher.hosts.get('eli-1')!;
    host.deliveryState('r-6', 'started');
    await until(() => hq.mailbox.get('r-6')!.state === 'seen');
    host.event({ kind: 'tool_use', toolUseId: 'a1', name: 'Agent', input: { prompt: 'x' } });
    host.event({ kind: 'text', text: '## דוח ארוך של הסוכן', messageId: 'msg_sub', parentToolUseId: 'a1' });
    host.event({ kind: 'tool_result', toolUseId: 'a1', isError: false, preview: '' });
    host.event({ kind: 'text', text: 'הסוכן סיים, הכול תקין.', messageId: 'msg_top' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'הסוכן סיים, הכול תקין.' });
    await until(() => hq.mailbox.list('eli').some((m) => m.kind === 'note'), 'note stored');
    assert.deepEqual(hq.mailbox.list('eli').filter((m) => m.kind === 'note').map((m) => m.body), ['הסוכן סיים, הכול תקין.']);
  } finally { await env.cleanup(); }
});

test('his message mid-turn: the text before it is a note, unless the turn already sent him a message', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.mailbox.tell({ msg_id: 'r-7', from: 'rotem', to: 'eli', body: 'תבדוק' });
    await until(() => hq.mailbox.get('r-7')!.state === 'delivered');
    const host = launcher.hosts.get('eli-1')!;
    host.deliveryState('r-7', 'started');
    await until(() => hq.mailbox.get('r-7')!.state === 'seen');
    host.event({ kind: 'text', text: 'רותם, בדקתי: תקין.', messageId: 'msg_pre' });
    hq.mailbox.tell({ msg_id: 'm-mid', to: 'eli', body: 'מה קורה?' });
    await until(() => hq.mailbox.get('m-mid')!.state === 'delivered');
    host.deliveryState('m-mid', 'started');
    await until(() => hq.mailbox.get('m-mid')!.state === 'seen');
    host.event({ kind: 'text', text: 'הכול תקין אצלי.', messageId: 'msg_ans' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'הכול תקין אצלי.' });
    await until(() => hq.mailbox.get('m-mid-reply') != null, 'reply stored');
    assert.equal(hq.mailbox.get('m-mid-reply')!.body, 'הכול תקין אצלי.');
    assert.deepEqual(hq.mailbox.list('eli').filter((m) => m.kind === 'note').map((m) => m.body), ['רותם, בדקתי: תקין.']);
  } finally { await env.cleanup(); }
});

test('a note answers nothing: his message waiting from an errored turn stays unanswered', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const host = await ownerTurn(env, 'm-wait', 'היי');
    host.event({ kind: 'result', subtype: 'error_during_execution', isError: true });
    await until(() => hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    hq.mailbox.tell({ msg_id: 'r-3', from: 'rotem', to: 'eli', body: 'תבדוק' });
    await until(() => hq.mailbox.get('r-3')!.state === 'delivered');
    host.deliveryState('r-3', 'started');
    await until(() => hq.mailbox.get('r-3')!.state === 'seen');
    host.event({ kind: 'text', text: 'בודק לרותם.', messageId: 'msg_g' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'בודק לרותם.' });
    await until(() => hq.mailbox.list('eli').some((m) => m.kind === 'note'), 'note stored');
    assert.deepEqual(hq.mailbox.unanswered('eli').map((m) => m.id), ['m-wait']);
  } finally { await env.cleanup(); }
});

test('board: a live idle shift is "free" (פנוי), never "resting" (נח); no shift is resting', async () => {
  const env = await makeEnv();
  try {
    const host = await ownerTurn(env, 'm-s', 'היי');
    host.event({ kind: 'text', text: 'היי', messageId: 'msg_f' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'היי' });
    await until(() => env.hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    const b = env.hq.board();
    const eli = b.find((x) => x.id === 'eli')!;
    assert.equal(eli.live, true);
    assert.equal(eli.status, 'free');
    assert.equal(eli.status_symbol, 'radio_button_unchecked');
    const amit = b.find((x) => x.id === 'amit')!;
    assert.equal(amit.live, false);
    assert.equal(amit.status, 'resting');
  } finally { await env.cleanup(); }
});

test('reply times: from his message to the first streamed word after it was read, and to the reply, per worker', async () => {
  const { replyTimes, replyTimesByWorker } = await import('../src/reply-times.ts');
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const sent = clock.now();
    const host = await ownerTurn(env, 'm-time', 'תפצל לי להודעות שאפשר להעתיק');
    clock.advance(4000);
    host.live({ t: 'delta', ev: { kind: 'text_delta', text: 'הנה' } });
    await until(() => hq.mailbox.get('m-time')!.first_word_at != null, 'first word');
    clock.advance(3000);
    host.live({ t: 'delta', ev: { kind: 'text_delta', text: ' הכול' } });
    host.event({ kind: 'text', text: 'הנה הכול', messageId: 'msg_t' });
    host.event({ kind: 'result', subtype: 'success', isError: false, text: 'הנה הכול' });
    await until(() => hq.mailbox.get('m-time')!.state === 'handled', 'handled');
    const [t] = replyTimes(hq.store, sent - 1);
    assert.equal(t!.first_word_ms, 4000, 'the first word, not the last');
    assert.equal(t!.reply_ms, 7000);

    // A message he sent that was answered by a tool alone: its first word is the reply.
    const host2 = await ownerTurn(env, 'm-tool', 'שלח לי ב-tell');
    clock.advance(2000);
    hq.mailbox.tell({ msg_id: 'eli-1:t2', from: 'eli', to: 'owner', body: 'שלחתי', ref: 'm-tool' });
    host2.event({ kind: 'result', subtype: 'success', isError: false, text: '' });
    await until(() => hq.mailbox.get('m-tool')!.state === 'handled', 'handled by the tell');
    const w = replyTimesByWorker(replyTimes(hq.store, sent - 1));
    assert.equal(w.length, 1);
    assert.equal(w[0]!.identity, 'eli');
    assert.equal(w[0]!.messages, 2);
    assert.equal(w[0]!.answered, 2);
    assert.ok(w[0]!.first_word_p50_ms != null && w[0]!.reply_p90_ms === 7000);
  } finally { await env.cleanup(); }
});

test('reply times: two messages read together share the first word; one left unanswered gets no word of a later turn', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const host = await ownerTurn(env, 'm-thanks', 'תודה');
    host.event({ kind: 'result', subtype: 'success', isError: false, text: '' });
    await until(() => hq.store.db.prepare(`SELECT 1 FROM events WHERE type = 'engine.result'`).get() != null, 'turn ended');
    await quiet(env);
    clock.advance(60_000);
    await ownerTurn(env, 'm-a', 'תפצל');
    await ownerTurn(env, 'm-b', 'ותוסיף את הקישור');
    clock.advance(2000);
    host.live({ t: 'delta', ev: { kind: 'text_delta', text: 'הנה' } });
    await until(() => hq.mailbox.get('m-b')!.first_word_at != null, 'first word');
    assert.equal(hq.mailbox.get('m-a')!.first_word_at, hq.mailbox.get('m-b')!.first_word_at);
    assert.equal(hq.mailbox.get('m-thanks')!.first_word_at, null, 'read in an earlier turn');
  } finally { await env.cleanup(); }
});
