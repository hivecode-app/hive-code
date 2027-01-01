// error-catcher (22/10/2026): «לבנות, אבל עם אישור שלי לכל תקלה». Each new error signature is one item for him with
// "לטפל" / "לא עכשיו"; it happening again moves the count on that item; "לטפל" opens a task, "לא עכשיו" mutes it for a week;
// a storm goes to the monitoring lead in one message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUTO_COMPACT_WINDOW } from '@company/shared';
import { makeEnv, type TestEnv } from './helpers.ts';
import { CLIENT_ERRORS_MAX } from '../src/api.ts';
import { wantsHandling, FIRST_WAIT_MS, HANDLE, MUTE_MS, MUTE_WAKE, NOT_NOW, STORM, WINDOW_MS, area, normalize, normalizePath, signature, known, type SigRow } from '../src/error-watch.ts';

const MIN = 60_000;

async function env(): Promise<TestEnv> {
  const e = await makeEnv();
  // Messages stay queued: no fake shift in the way of the timing.
  (e.hq.mailbox as unknown as { deliver: () => Promise<void> }).deliver = async () => {};
  e.hq.store.setToggle('adi/error-catcher', true, false);
  await e.hq.errorWatch.sweep(); // the first sweep sets the cursor: history before it is not news
  return e;
}

const undelivered = (e: TestEnv, to = 'yoav', why = 'המשמרת לא קמה אחרי 120 שניות (msg agent-company-t244-1:mviiesti-01a05ea33d)') =>
  e.hq.store.emit('message.undelivered', to, { id: `m-${e.clock.t}`, from: 'ran', to, why });

const asks = (e: TestEnv) => e.hq.store.db.prepare(`SELECT * FROM asks WHERE from_identity = 'hq' AND id LIKE 'err-%'`).all() as
  { id: string; question: string; options: string; state: string }[];
const items = (e: TestEnv) => e.hq.inbox.open().filter((i) => i.kind === 'ask' && i.ref?.startsWith('err-'));
const sigs = (e: TestEnv) => e.hq.store.db.prepare('SELECT * FROM error_signatures').all() as SigRow[];
const toManager = (e: TestEnv, like: string) => e.hq.store.db.prepare(`SELECT * FROM messages WHERE from_identity = 'hq' AND to_identity = ? AND id LIKE ? ORDER BY created_at`)
  .all(e.hq.cfg.managerId, like) as { id: string; body: string }[];
const limit = (e: TestEnv, who: string) => e.hq.store.emit('turn.error', who, { identity: who, text: 'Failed to authenticate: OAuth session expired and could not be refreshed' });

test('signature: the same error with other ids, numbers and paths is one; another worker is the same problem', () => {
  const a = { type: 'turn.error', component: 'agent-company-t244', message: 'API Error 500 at /home/ran/x.ts:12 for msg adi-1:mvigd529-2geca04177' };
  const b = { type: 'turn.error', component: 'agent-company-t251', message: 'API Error 503 at /tmp/y.ts:7 for msg yoav-3:mvi00000-0000000000' };
  assert.equal(signature(a), signature(b));
  assert.equal(signature(a), signature({ ...a, component: 'dana' }), 'the problem, not the worker');
  // A place stays: another route, screen or loop is another problem.
  const route = { type: 'api.5xx', component: 'GET /api/board', message: 'boom' };
  assert.notEqual(signature(route), signature({ ...route, component: 'GET /api/inbox' }));
  assert.notEqual(signature(a), signature({ ...a, type: 'api.5xx' }));
  assert.equal(normalize('task t12 at 2026-10-22T01:08:00Z took 300ms'), 'task t# at <time> took #ms');
  assert.equal(normalizePath('/api/inbox/12/ack?x=1'), '/api/inbox/:id/ack');
  assert.equal(known({ type: 'turn.error', message: 'Claude AI usage limit reached|1792611158' }), true);
  assert.equal(known({ type: 'turn.error', message: "You've hit your weekly limit · resets Nov 7, 5am (Europe/Berlin)" }), true);
  assert.equal(known({ type: 'turn.error', message: "You've hit your 5-hour limit · resets 3pm" }), true);
  assert.equal(known({ type: 'turn.error', message: "You've hit your weekly limit · resets Nov 7, 5am (Europe/Berlin)" }, true), false, 'another account has room: a loop');
  assert.equal(known({ type: 'turn.error', message: 'API Error: 429 rate_limit_error' }, true), true, 'not an account\'s limit');
  assert.equal(known({ type: 'turn.error', message: 'You have hit your context window limit' }), false);
  assert.equal(known({ type: 'turn.error', message: 'Prompt is too long' }), false);
});

test('dictation: no connection from the phone is known, in the words of the app; a failure of the service is not', () => {
  for (const lang of ['he', 'en']) {
    const words = JSON.parse(readFileSync(join(import.meta.dirname, `../../app/lib/l10n/app_${lang}.arb`), 'utf8')) as Record<string, string>;
    const shown = (key: string) => { assert.ok(words[key], key); return known({ type: 'client.error', message: words[key]! }); };
    assert.equal(shown('dictationNoConnection'), true, lang);
    for (const key of ['dictationNoAnswer', 'dictationServiceError', 'dictationRefused']) assert.equal(shown(key), false, `${lang} ${key}`);
  }
});

test('a new error is one item for him after the first wait; again → the same item, the count goes up', async () => {
  const e = await env();
  try {
    undelivered(e);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 0, 'waits FIRST_WAIT_MS so a series arrives as one');
    e.clock.advance(MIN);
    undelivered(e);
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    const [a] = asks(e);
    assert.ok(a);
    assert.deepEqual(JSON.parse(a.options), [HANDLE, NOT_NOW]);
    assert.match(a.question, /הודעה ל.* לא נמסרה/);
    assert.match(a.question, /2 פעמים/);
    const [item] = items(e);
    assert.match(item!.title, /^תפסתי תקלה · 2 פעמים מ-\d\d:\d\d$/);
    assert.doesNotMatch(item!.headline ?? '', /«/, 'the error\'s words are in the details, not the headline');
    assert.equal(item!.blocking, false);

    // Another with another message id is the same signature: no new item, the count on this one.
    undelivered(e, 'yoav', 'המשמרת לא קמה אחרי 90 שניות (msg dana-2:mvi11111-1111111111)');
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 1);
    assert.equal(items(e).length, 1);
    assert.match(items(e)[0]!.body, /3 פעמים/);
    assert.match(items(e)[0]!.title, /^תפסתי תקלה · 3 פעמים/);
    assert.match(asks(e)[0]!.question, /3 פעמים/);
    assert.equal(sigs(e)[0]!.count, 3);
  } finally { await e.cleanup(); }
});

test('"לטפל" opens one task in agent-company under adi, with the examples and the events around', async () => {
  const e = await env();
  try {
    e.hq.store.emit('engine.text', 'yoav', { shift: 's1', ev: { text: 'עובד על זה' } });
    e.hq.store.emit('turn.error', 'yoav', { shift: 's1', identity: 'yoav', subtype: 'error_during_execution', text: 'Prompt is too long' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    const [a] = asks(e);
    e.hq.mailbox.answer(a!.id, HANDLE);
    await new Promise((r) => setImmediate(r));
    const [s] = sigs(e);
    assert.equal(s!.state, 'handling');
    const t = e.hq.scheduler.task(s!.task_id!)!;
    assert.equal(t.project, 'agent-company');
    assert.ok(JSON.parse(t.labels).includes('opened-by:adi'));
    assert.match(t.title, /^תקלה: סבב של .* נגמר בשגיאה/);
    assert.match(t.body, /Prompt is too long/);
    assert.match(t.body, /engine\.text/, 'the events around it');
    assert.equal(items(e).length, 0, 'answered: the item is gone');

    // Again while it is handled: counted, nothing new asked.
    e.hq.store.emit('turn.error', 'yoav', { shift: 's1', identity: 'yoav', subtype: 'error_during_execution', text: 'Prompt is too long' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 1);
    assert.equal((e.hq.store.db.prepare(`SELECT COUNT(*) n FROM tasks WHERE project = 'agent-company'`).get() as { n: number }).n, 1);

    // Its task done, and it comes back: a new item that says so.
    e.hq.store.db.prepare(`UPDATE tasks SET state = 'done' WHERE id = ?`).run(t.id);
    await e.hq.errorWatch.sweep();
    e.hq.store.emit('turn.error', 'yoav', { shift: 's2', identity: 'yoav', subtype: 'error_during_execution', text: 'Prompt is too long' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 2);
    assert.match(items(e)[0]!.body, /^חזרה אחרי שטופלה/);
  } finally { await e.cleanup(); }
});

test('"לא עכשיו" mutes it for a week, never for good: counted, not asked; after the week it is asked again', async () => {
  const e = await env();
  try {
    e.hq.store.emit('api.5xx', null, { method: 'GET', route: '/api/board', error: 'no such column: x', stack: 'at board' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    e.hq.mailbox.answer(asks(e)[0]!.id, NOT_NOW);
    await new Promise((r) => setImmediate(r));
    assert.equal(sigs(e)[0]!.state, 'muted');
    assert.equal(MUTE_MS, 7 * 24 * 3_600_000);
    assert.equal(sigs(e)[0]!.muted_until, e.clock.t + MUTE_MS);
    e.clock.advance(MIN);
    e.hq.store.emit('api.5xx', null, { method: 'GET', route: '/api/board', error: 'no such column: x', stack: 'at board' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 1, 'muted: no new item');
    assert.equal(sigs(e)[0]!.count, 2, 'but counted');
    assert.equal((e.hq.store.db.prepare(`SELECT COUNT(*) n FROM tasks`).get() as { n: number }).n, 0);

    e.clock.advance(MUTE_MS);
    e.hq.store.emit('api.5xx', null, { method: 'GET', route: '/api/board', error: 'no such column: x', stack: 'at board' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 2);
    assert.match(items(e)[0]!.body, /פעם אחת/);
  } finally { await e.cleanup(); }
});

test('closing the card without an answer is "לא עכשיו"', async () => {
  const e = await env();
  try {
    undelivered(e);
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    e.hq.mailbox.complete(items(e)[0]!.id, { declined: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(sigs(e)[0]!.state, 'muted');
    assert.equal(sigs(e)[0]!.muted_until, e.clock.t + MUTE_MS);
  } finally { await e.cleanup(); }
});

test('known ones (a rate limit, a closed task) and internal ones under the threshold are counted only', async () => {
  const e = await env();
  try {
    e.hq.store.emit('turn.error', 'yoav', { identity: 'yoav', text: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' });
    undelivered(e, 'yoav', 'המשימה כבר נסגרה');
    e.hq.store.emit('loop.error', null, { loop: 'nodes', error: 'ssh: connect timed out' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 0);
    assert.deepEqual(sigs(e).map((s) => s.state).sort(), ['idle', 'known', 'known']);
    // A second loop.error in the window: now it counts.
    e.hq.store.emit('loop.error', null, { loop: 'nodes', error: 'ssh: connect timed out' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 1);
    // Its own failure is not watched: it must not feed itself.
    e.hq.store.emit('loop.error', null, { loop: 'error-catcher', error: 'x' });
    e.hq.store.emit('loop.error', null, { loop: 'error-catcher', error: 'x' });
    await e.hq.errorWatch.sweep();
    assert.equal(sigs(e).length, 3);
  } finally { await e.cleanup(); }
});

test('off in org.yaml: counted, nothing asked', async () => {
  const e = await env();
  try {
    e.hq.store.setToggle('adi/error-catcher', false);
    undelivered(e);
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 0);
    assert.equal(sigs(e)[0]!.count, 1);
  } finally { await e.cleanup(); }
});

test('a storm (more than 20 new signatures in 10 minutes) is one message to the monitoring lead, nothing asked', async () => {
  const e = await env();
  try {
    for (let i = 0; i <= STORM; i++) e.hq.store.emit('client.error', null, { message: `boom ${'abcdefghijklmnopqrstuvwxyz'[i]}`, screen: `screen-${'abcdefghijklmnopqrstuvwxyz'[i]}` });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 0);
    const storm = e.hq.store.db.prepare(`SELECT * FROM messages WHERE id LIKE 'error-storm-%'`).all() as { to_identity: string; body: string }[];
    assert.equal(storm.length, 1);
    assert.equal(storm[0]!.to_identity, e.hq.cfg.monitoringLeadId);
    assert.match(storm[0]!.body, /^הרבה תקלות יחד: 21 חתימות/);
    // More of it in the same window: still one message.
    e.hq.store.emit('client.error', null, { message: 'boom zz', screen: 'zz' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal((e.hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'error-storm-%'`).get() as { n: number }).n, 1);
    assert.ok(WINDOW_MS > 2 * FIRST_WAIT_MS);
  } finally { await e.cleanup(); }
});

test('a storm that builds up slowly takes back what was asked in its window, and what comes after it is not asked either', async () => {
  const e = await env();
  try {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    for (let i = 0; i < 15; i++) e.hq.store.emit('client.error', null, { message: `boom ${letters[i]}`, screen: `s-${letters[i]}` });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(items(e).length, 15, 'not a storm yet: asked one by one');
    for (let i = 15; i < 25; i++) e.hq.store.emit('client.error', null, { message: `boom ${letters[i]}`, screen: `s-${letters[i]}` });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    await new Promise((r) => setImmediate(r));
    assert.equal(items(e).length, 0, 'the storm took its items back');
    assert.ok(sigs(e).every((s) => s.state === 'muted' && s.muted_until !== e.clock.t + MUTE_MS), 'taken back is not his "לא עכשיו"');
    const storm = e.hq.store.db.prepare(`SELECT body FROM messages WHERE id LIKE 'error-storm-%'`).all() as { body: string }[];
    assert.equal(storm.length, 1);
    assert.match(storm[0]!.body, /^הרבה תקלות יחד: 25 חתימות/);

    // After it, in the same window: five more new ones are not five items for him.
    for (let i = 0; i < 5; i++) e.hq.store.emit('client.error', null, { message: `after ${letters[i]}`, screen: `after-${letters[i]}` });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(items(e).length, 0);
    assert.equal((e.hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'error-storm-%'`).get() as { n: number }).n, 1);
  } finally { await e.cleanup(); }
});

test('"סיימתי" on the card or other words without "לטפל" mute it; his words with "לטפל" open the task with them', async () => {
  const e = await env();
  try {
    undelivered(e);
    e.hq.store.emit('api.5xx', null, { method: 'GET', route: '/api/board', error: 'x', stack: '' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    const [i1, i2] = items(e);
    e.hq.mailbox.complete(i1!.id);
    e.hq.mailbox.reply(i2!.id, 'כן לטפל, זה קרה לי גם אתמול');
    await new Promise((r) => setImmediate(r));
    const by = Object.fromEntries(sigs(e).map((s) => [s.state, s]));
    assert.ok(by.muted && by.handling);
    assert.match(e.hq.scheduler.task(by.handling!.task_id!)!.body, /זה קרה לי גם אתמול/);
  } finally { await e.cleanup(); }
});

test('the times in his line are of the occurrences it counts', async () => {
  const e = await env();
  try {
    e.hq.store.emit('loop.error', null, { loop: 'nodes', error: 'ssh down' });
    e.clock.advance(3 * MIN);
    e.hq.store.emit('loop.error', null, { loop: 'nodes', error: 'ssh down' });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.match(items(e)[0]!.body, /2 פעמים, מ-09:00 עד 09:03/);
  } finally { await e.cleanup(); }
});

test('his no is a no: "אל תטפל", "לא", "לא עכשיו" never open a task', async () => {
  for (const no of ['אל תטפל', 'אל תטפל בזה', 'לא', 'לא עכשיו', 'לא צריך לטפל', 'אין צורך לטפל', 'בלי לטפל', 'סיימתי', 'תתעלם',
    'ולא לטפל', 'ואל תטפל', 'שלא תטפל', 'עדיף שלא לטפל', 'לא לתקן', 'כנראה לא', 'כן, אבל לא עכשיו', 'כן, אבל אל תטפל', 'כן ראיתי, לא צריך', 'לא, אני אתקן לבד',
    'אני אתקן בעצמי', 'אני אטפל בזה']) assert.equal(wantsHandling(no), false, no);
  for (const yes of ['לטפל', 'כן לטפל', 'תטפל בזה', 'לטפל, לא דחוף', 'אין בעיה, תטפל', 'לא יודע מה זה, תטפל', 'בלי קשר, תטפל',
    'כן', 'כן.', 'תתקן', 'טפל בזה', 'כן, לטפל',
    'אני רוצה שתטפל', 'שתטפל בזה', 'שתתקן', 'תתקנו', 'כן בבקשה', 'כן כן']) assert.equal(wantsHandling(yes), true, yes);
  const e = await env();
  try {
    undelivered(e);
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    e.hq.mailbox.reply(items(e)[0]!.id, 'אל תטפל');
    await new Promise((r) => setImmediate(r));
    assert.equal(sigs(e)[0]!.state, 'muted');
    assert.equal((e.hq.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as { n: number }).n, 0);
  } finally { await e.cleanup(); }
});

test('POST /api/client-errors: one event per report, a rate limit per caller; a 500 is an api.5xx with the route without ids', async () => {
  const e = await makeEnv({ noStart: true });
  await e.hq.start({ listen: true, timers: false });
  try {
    const token = readFileSync(join(e.cfg.stateDir, 'api-token'), 'utf8').trim();
    const call = (method: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${e.hq.port}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const r = await call('POST', '/api/client-errors', { message: 'Null check operator used on a null value', screen: 'chat', app_version: '1.4.2', stack: '#0 x', shown: true });
    assert.equal(r.status, 200);
    const ev = e.hq.store.eventsAfter(0, 5000).filter((x) => x.type === 'client.error');
    assert.equal(ev.length, 1);
    assert.deepEqual(ev[0]!.data, { kind: 'error', message: 'Null check operator used on a null value', screen: 'chat', app_version: '1.4.2', stack: '#0 x', shown: true });
    assert.equal((await call('POST', '/api/client-errors', { screen: 'chat' })).status, 400, 'message is required');
    let last = 200;
    for (let i = 0; i < CLIENT_ERRORS_MAX; i++) last = (await call('POST', '/api/client-errors', { message: `x${i}` })).status;
    assert.equal(last, 429);

    e.hq.inbox.ack = () => { throw new Error('boom'); };
    assert.equal((await call('POST', '/api/inbox/17/ack')).status, 500);
    const five = e.hq.store.eventsAfter(0, 5000).filter((x) => x.type === 'api.5xx');
    assert.equal(five.length, 1);
    assert.deepEqual({ ...(five[0]!.data as object), stack: undefined }, { method: 'POST', route: '/api/inbox/:id/ack', error: 'boom', stack: undefined });
  } finally { await e.cleanup(); }
});

test('the same problem in five workers is one signature with a count per worker; the hash of a widget and the reset time are not the problem', async () => {
  assert.equal(normalize('Bad state: RenderBox was not laid out: RenderIndexedSemantics#032ea'), normalize('Bad state: RenderBox was not laid out: RenderIndexedSemantics#5d097'));
  assert.equal(normalize("You've hit your weekly limit · resets Nov 14, 5am (Europe/Berlin)"), normalize("You've hit your weekly limit · resets 10:20pm (Asia/Bangkok)"));
  assert.equal(normalize('המסך נתקע בטעינה יותר מ-15 שניות'), normalize('המסך נתקע בטעינה יותר מ-\u206040 שניות'));
  assert.equal(area({ type: 'turn.error', message: 'Your organization has disabled Claude subscription access for Claude Code' }), 'accounts');
  assert.equal(area({ type: 'message.undelivered', message: 'לא נמסרה בזמן' }), 'messages');
  assert.equal(area({ type: 'message.undelivered', message: 'worktree_missing: the worktree /x is gone' }), 'worktrees');
  assert.equal(area({ type: 'task.worktree_missing', message: 'worktree_missing: the worktree /x is gone' }), 'worktrees');
  assert.equal(area({ type: 'task.tmp_remove_failed', message: 'Cannot find module scripts/task-tmp-clean.mjs' }), 'worktrees');
  assert.equal(area({ type: 'shift.launch_failed', message: 'laptop: ssh: connect to host 1.2.3.4 port 22: Connection timed out' }), 'servers');
  assert.equal(area({ type: 'task.worktree_close_failed', message: 'not a linked worktree: refusing to reset, clean or remove it' }), 'worktrees');
  assert.equal(area({ type: 'client.error', message: 'x' }), 'app');
  const e = await env();
  try {
    for (const who of ['dana', 'yoav', 'ran', 'eli', 'noa']) limit(e, who);
    limit(e, 'dana');
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    const [s] = sigs(e);
    assert.equal(sigs(e).length, 1);
    assert.equal(s!.count, 6);
    assert.equal(s!.area, 'accounts');
    assert.deepEqual(JSON.parse(s!.identities), { dana: 2, yoav: 1, ran: 1, eli: 1, noa: 1 });
    assert.equal(asks(e).length, 1, 'one card, not five');
    assert.match(asks(e)[0]!.question, /סבבים של 5 עובדים נגמרו בשגיאה/);
  } finally { await e.cleanup(); }
});

test('muted and happening more than MUTE_WAKE times: it wakes before the week is over, and the manager\'s "לא עכשיו" is a mute with an end', async () => {
  const e = await env();
  try {
    const boom = () => e.hq.store.emit('api.5xx', null, { method: 'GET', route: '/api/board', error: 'no such column: x' });
    boom();
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    e.hq.mailbox.answer(asks(e)[0]!.id, NOT_NOW, 'manager');
    await new Promise((r) => setImmediate(r));
    const [m] = sigs(e);
    assert.equal(m!.state, 'muted');
    assert.equal(m!.muted_by, 'manager');
    assert.ok(m!.muted_until! > e.clock.t, 'muted with an end, not deleted');
    assert.deepEqual(JSON.parse(m!.history).map((x: { end: string; by: string }) => [x.end, x.by]), [['not_now', 'manager']]);

    for (let i = 0; i < MUTE_WAKE; i++) { e.clock.advance(MIN); boom(); }
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 1, `${MUTE_WAKE} while muted: still quiet`);
    boom();
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 2, 'one more: it wakes');
    const [w] = sigs(e);
    assert.equal(w!.rounds, 2);
    assert.match(items(e)[0]!.body, new RegExp(`${MUTE_WAKE + 1} פעמים.*זו הפעם ה-2\\.$`));
    // In hq, not accounts or messages: no owner is told.
    assert.equal(toManager(e, 'error-recur-%').length, 0);
  } finally { await e.cleanup(); }
});

test('a problem in accounts that comes back goes to the area\'s owner (the manager until there is one) with its count, history and "זו הפעם ה-N"', async () => {
  const e = await env();
  try {
    limit(e, 'dana');
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(toManager(e, 'error-recur-%').length, 0, 'the first time is not a return');
    e.hq.mailbox.answer(asks(e)[0]!.id, NOT_NOW, 'manager');
    await new Promise((r) => setImmediate(r));

    e.clock.advance(MUTE_MS + MIN);
    limit(e, 'yoav');
    limit(e, 'ran');
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    const [m] = toManager(e, 'error-recur-%');
    assert.ok(m, 'it came back: the owner hears');
    assert.match(m!.body, /^חשבונות: תקלה שחוזרת\. זו הפעם ה-2\./);
    assert.match(m!.body, /בסך הכול 3 פעמים/);
    assert.match(m!.body, /אצל 3 עובדים/);
    assert.match(m!.body, /הפעמים הקודמות:\n {2}- \d\d\/\d\d \d\d:\d\d: פעם אחת, הושתקה \("לא עכשיו"\)/);
    assert.equal(e.hq.errorWatch.areaOwner('accounts'), e.hq.cfg.managerId);
    assert.match(items(e)[0]!.body, /זו הפעם ה-2\.$/);
  } finally { await e.cleanup(); }
});

const OWNERS_CHARTER = `---
project: agent-company
status: active
owner_reviews:
  - {reviewer: tamar, area: accounts and quota, doc: docs/invariants/accounts.md, paths: [packages/hq/src/accounts.ts]}
  - {reviewer: lior, area: message delivery, doc: docs/invariants/delivery.md, paths: [packages/hq/src/mailbox.ts]}
  - {reviewer: adi, area: worktrees, doc: docs/invariants/worktrees.md, paths: [packages/hq/src/workspace.ts]}
---
`;

test('the area\'s owner is the one in the charter\'s owner_reviews: accounts to tamar, messages to lior, an area without one to the manager', async () => {
  const e = await env();
  try {
    writeFileSync(join(e.cfg.companyDir, 'projects', 'agent-company.md'), OWNERS_CHARTER);
    const w = e.hq.errorWatch;
    assert.equal(w.areaOwner('accounts'), 'tamar');
    assert.equal(w.areaOwner('messages'), 'lior');
    assert.equal(w.areaOwner('worktrees'), 'adi');
    assert.equal(w.areaOwner('servers'), e.hq.cfg.managerId);

    limit(e, 'dana');
    e.clock.advance(FIRST_WAIT_MS);
    await w.sweep();
    e.hq.mailbox.answer(asks(e)[0]!.id, NOT_NOW, 'manager');
    await new Promise((r) => setImmediate(r));
    e.clock.advance(MUTE_MS + MIN);
    limit(e, 'yoav');
    e.clock.advance(FIRST_WAIT_MS);
    await w.sweep();
    const to = e.hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'error-recur-%'`).all() as { to_identity: string; body: string }[];
    assert.deepEqual(to.map((m) => m.to_identity), ['tamar'], 'it came back in accounts: tamar hears, not the manager');
    assert.match(to[0]!.body, /^חשבונות: תקלה שחוזרת\. זו הפעם ה-2\./);
  } finally { await e.cleanup(); }
});

test('"זו הפעם ה-N" is counted apart from the history: rounds past the last HISTORY (a storm\'s among them) do not bring it down', async () => {
  const e = await env();
  try {
    limit(e, 'dana');
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    e.hq.mailbox.answer(asks(e)[0]!.id, NOT_NOW, 'manager');
    await new Promise((r) => setImmediate(r));
    assert.equal(sigs(e)[0]!.heard, 1);
    // 24 heard before, and 20 storms after them: the history holds only the storms.
    const storms = Array.from({ length: 20 }, (_, i) => ({ at: e.clock.t + i, count: 1, end: 'storm', by: null }));
    e.hq.store.db.prepare('UPDATE error_signatures SET heard = 24, history = ?').run(JSON.stringify(storms));

    e.clock.advance(MUTE_MS + MIN);
    limit(e, 'yoav');
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    const [s] = sigs(e);
    assert.equal(s!.rounds, 25);
    assert.match(items(e)[0]!.body, /זו הפעם ה-25\.$/);
    assert.match(toManager(e, 'error-recur-%')[0]!.body, /זו הפעם ה-25\./);
    // Its round ends: the count goes on, the history stays HISTORY long.
    e.hq.mailbox.answer(asks(e).at(-1)!.id, NOT_NOW, 'manager');
    await new Promise((r) => setImmediate(r));
    assert.equal(sigs(e)[0]!.heard, 25);
    assert.equal(JSON.parse(sigs(e)[0]!.history).length, 20);
  } finally { await e.cleanup(); }
});

test('his message that was not delivered is never muted: the manager hears every time, "לא עכשיו" does not quiet it, a storm does not take it', async () => {
  const e = await env();
  try {
    const his = () => e.hq.store.emit('message.undelivered', 'guy', { id: `m-${e.clock.t}`, from: 'owner', to: 'guy', why: 'המשימה כבר נסגרה' });
    his();
    await e.hq.errorWatch.sweep();
    let told = toManager(e, 'error-owner-undelivered-%');
    assert.equal(told.length, 1, 'at once, not after the first wait');
    assert.match(told[0]!.body, /^הודעה של .* לא נמסרה: «המשימה כבר נסגרה»\. זו הפעם הראשונה/);
    assert.notEqual(sigs(e)[0]!.state, 'known', 'a closed task is known for workers, not for him');
    // A worker's message for the same reason is another signature, and known.
    undelivered(e, 'guy', 'המשימה כבר נסגרה');
    await e.hq.errorWatch.sweep();
    assert.equal(sigs(e).length, 2);

    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    e.hq.mailbox.answer(asks(e)[0]!.id, NOT_NOW, 'manager');
    await new Promise((r) => setImmediate(r));
    e.clock.advance(MIN);
    his();
    // A storm at the same time.
    for (let i = 0; i <= STORM; i++) e.hq.store.emit('client.error', null, { message: `boom ${'abcdefghijklmnopqrstuvwxyz'[i]}`, screen: `screen-${'abcdefghijklmnopqrstuvwxyz'[i]}` });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    told = toManager(e, 'error-owner-undelivered-%');
    assert.equal(told.length, 2, 'every time');
    assert.match(told[1]!.body, /זו הפעם ה-2/);
    const own = sigs(e).find((x) => x.from_owner === 1)!;
    assert.equal(own.state, 'asked', '"לא עכשיו" and the storm did not quiet it');
    assert.equal(asks(e).filter((a) => a.state === 'open' || a.state === 'escalated').length, 1);
    assert.match(items(e)[0]!.body, new RegExp(`הודעה של ${e.hq.mailbox.names.owner.name} ל.* לא נמסרה`));
  } finally { await e.cleanup(); }
});

test('regroup: the signatures of before (one per worker) become one per problem, once, and the recurring ones go to the manager', async () => {
  const e = await env();
  try {
    const db = e.hq.store.db;
    db.prepare(`DELETE FROM meta WHERE key = 'error_watch.regrouped'`).run();
    const ins = db.prepare(`INSERT INTO error_signatures (sig, type, component, message, identity, state, count, cycle_count, first_seen, last_seen,
      cycle_start, window_start, window_count, muted_until, examples) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, '[]')`);
    const t = e.clock.t;
    const old = [
      ['turn.error', 'dana', "You've hit your weekly limit · resets Oct 24, 11am (Asia/Bangkok)", 'muted', 8],
      ['turn.error', 'yoav', "You've hit your weekly limit · resets Oct 25, 7pm (Asia/Bangkok)", 'muted', 14],
      ['turn.error', 'adi', "You've hit your weekly limit · resets Nov 7, 5am (Europe/Berlin)", 'known', 5],
      ['client.error', 'שיחות', 'Bad state: RenderBox was not laid out: RenderIndexedSemantics#032ea', 'muted', 1],
      ['client.error', 'שיחות', 'Bad state: RenderBox was not laid out: RenderIndexedSemantics#5d097', 'muted', 6],
      ['task.worktree_close_failed', 'yonatan', 'not a linked worktree: refusing to reset, clean or remove it', 'muted', 786],
      ['task.worktree_close_failed', 'asaf', 'not a linked worktree: refusing to reset, clean or remove it', 'muted', 13],
      ['task.worktree_close_failed', 'lumo-t577', 'not a linked worktree: refusing to reset, clean or remove it', 'done', 57],
      ['loop.error', 'backup', 'database or disk is full', 'idle', 1],
    ] as const;
    old.forEach(([type, comp, msg, state, n], i) => ins.run(`old-${i}`, type, comp, msg, ['turn.error', 'task.worktree_close_failed'].includes(type) ? comp : null,
      state, n, n, t - (10 - i) * MIN, t - i * MIN, t - (10 - i) * MIN, t - i * MIN, state === 'muted' ? t - MIN : null));
    const out = e.hq.errorWatch.regroup()!;
    const rows = sigs(e);
    assert.equal(rows.length, 4, '9 rows, 4 problems');
    const worktree = rows.find((r) => r.type === 'task.worktree_close_failed')!;
    assert.equal(worktree.count, 786 + 13 + 57);
    assert.deepEqual(JSON.parse(worktree.identities), { yonatan: 786, asaf: 13, 'lumo-t577': 57 });
    assert.equal(worktree.rounds, 3);
    assert.equal(worktree.state, 'muted');
    assert.equal(JSON.parse(worktree.history).length, 3, 'each old round, the kept row\'s too');
    const weekly = rows.find((r) => r.type === 'turn.error')!;
    assert.equal(weekly.count, 27);
    assert.equal(weekly.state, 'known');
    assert.equal(weekly.area, 'accounts');
    assert.equal(rows.find((r) => r.type === 'client.error')!.count, 7);
    assert.deepEqual(out.map((g) => [g.type, g.count, g.signatures]), [['task.worktree_close_failed', 856, 3], ['turn.error', 27, 3], ['client.error', 7, 2]],
      'the recurring ones, by count, known ones too');
    const [m] = toManager(e, 'error-regrouped-%');
    assert.match(m!.body, /^גלאי התקלות מקבץ מעכשיו לפי הבעיה ולא לפי העובד: 9 חתימות הן 4 בעיות\. 3 מהן חוזרות/);
    assert.match(m!.body, /- חשבונות: .* · 27 פעמים, אצל 3 עובדים: .*מסומנת "ידועה ולא באג"/);
    assert.match(m!.body, /- worktrees: .* · 856 פעמים, אצל 3 עובדים: .* · 3 חתימות ישנות · עלתה 3 פעמים/);
    assert.equal(e.hq.errorWatch.regroup(), null, 'once');
    // A new occurrence lands on the grouped row.
    e.hq.store.emit('task.worktree_close_failed', 'eli', { error: 'not a linked worktree: refusing to reset, clean or remove it' });
    await e.hq.errorWatch.sweep();
    assert.equal(sigs(e).find((r) => r.type === 'task.worktree_close_failed')!.count, 857);
  } finally { await e.cleanup(); }
});

test('a storm\'s mute is not a round: what nobody heard of does not come back as "זו הפעם ה-2", and the owner is not told', async () => {
  const e = await env();
  try {
    limit(e, 'dana');
    for (let i = 0; i <= STORM; i++) e.hq.store.emit('client.error', null, { message: `boom ${'abcdefghijklmnopqrstuvwxyz'[i]}`, screen: `screen-${'abcdefghijklmnopqrstuvwxyz'[i]}` });
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    assert.equal(asks(e).length, 0, 'the storm took it');
    e.clock.advance(WINDOW_MS + MIN);
    limit(e, 'yoav');
    e.clock.advance(FIRST_WAIT_MS);
    await e.hq.errorWatch.sweep();
    const s = sigs(e).find((x) => x.area === 'accounts')!;
    assert.equal(s.state, 'asked');
    assert.equal(s.rounds, 1, 'the first time anyone hears of it');
    assert.doesNotMatch(items(e)[0]!.body, /זו הפעם/);
    assert.equal(toManager(e, 'error-recur-%').length, 0);
  } finally { await e.cleanup(); }
});

test('a model the CLI gives a smaller window than hq sets: one message to the owner per model and CLI version (task 3691)', async () => {
  const e = await env();
  try {
    const set = 'claude-new-1[1m]';
    e.hq.cfg.engine.model = set;
    const turn = async (who: string, ev: { model?: string; contextWindow?: number }, version = '2.1.303') => {
      e.hq.store.emit('engine.init', who, { shift: `${who}-1`, seq: 1, ev: { kind: 'init', model: ev.model, version } });
      e.hq.store.emit('engine.result', who, { shift: `${who}-1`, seq: 2, ev: { kind: 'result', subtype: 'success', isError: false, ...ev } });
      await new Promise((r) => setImmediate(r));
    };
    const told = () => e.hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'error-small-window-%' ORDER BY rowid`).all() as { to_identity: string; body: string }[];

    await turn('ran', { model: set, contextWindow: AUTO_COMPACT_WINDOW });
    await turn('ran', { model: 'claude-old-1', contextWindow: 200_000 }); // from before the switch
    await turn('ran', { model: 'gpt-6-codex', contextWindow: 272_000 });
    await turn('ran', { contextWindow: 200_000 }); // an older host: whose window it is, is unknown
    await turn('ran', { model: set });
    assert.deepEqual(told(), []);

    e.hq.store.setToggle('adi/error-catcher', false, false);
    await turn('ran', { model: set, contextWindow: 200_000 });
    assert.deepEqual(told(), [], 'off: nothing is sent');
    e.hq.store.setToggle('adi/error-catcher', true, false);

    await turn('ran', { model: set, contextWindow: 200_000 });
    await turn('ran', { model: set, contextWindow: 200_000 });
    await turn('dana', { model: set, contextWindow: 200_000 });
    const [m, ...more] = told();
    assert.equal(more.length, 0, 'one, not one per turn or per shift');
    assert.equal(m!.to_identity, 'adi');
    for (const part of [set, '2.1.303', '200,000', '300,000', 'ran-1']) assert.ok(m!.body.includes(part), part);
    assert.match(m!.body, /השם כבר עם `\[1m\]`/, 'not advised to add what is there');

    // The same millisecond: the clock does not move between them.
    await turn('ran', { model: set, contextWindow: 200_000 }, '2.1.357');
    assert.equal(told().length, 2, 'another CLI version is another answer');
    // 2.1.357 reports the model without its `[1m]`: still the shift's model, and `[1m]` is still there.
    await turn('ran', { model: 'claude-new-1', contextWindow: 200_000 }, '2.1.357');
    assert.equal(told().length, 3, 'the suffix alone is not another model');
    assert.match(told()[2]!.body, /השם כבר עם `\[1m\]`/);
    e.hq.cfg.engine.model = 'claude-new-1';
    await turn('ran', { model: 'claude-new-1', contextWindow: 200_000 });
    assert.match(told()[3]!.body, /להוסיף `\[1m\]` לשם/);
    // A worker with a model of its own is measured against it, not against the general one.
    e.hq.cfg.engine.modelByIdentity = { ran: 'claude-own-1' };
    await turn('ran', { model: 'claude-own-1', contextWindow: AUTO_COMPACT_WINDOW });
    await turn('ran', { model: 'claude-new-1', contextWindow: 200_000 }, '2.1.400'); // until its next start
    assert.equal(told().length, 4);
    await turn('ran', { model: 'claude-own-1', contextWindow: 200_000 });
    assert.equal(told().length, 5, 'its own model with a small window is told');
  } finally { await e.cleanup(); }
});
