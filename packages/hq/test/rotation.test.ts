import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { charter, makeEnv, repo, until, type TestEnv } from './helpers.ts';
import { quiet } from './quiet.ts';
import { contextTokens, restStarts } from '../src/rotation.ts';
import type { EngineEvent } from '@company/shared';

/** A result whose last model call read `ctx` tokens (usage.iterations, as the CLI reports it). */
const result = (ctx: number) => ({ kind: 'result', subtype: 'success', isError: false, usage: {
  input_tokens: 10, cache_read_input_tokens: ctx * 3, output_tokens: 500,
  iterations: [{ input_tokens: 2, output_tokens: 400, cache_read_input_tokens: ctx - 1402, cache_creation_input_tokens: 1000, type: 'message' }],
} }) as unknown as EngineEvent;

const handoff = (env: TestEnv, identity: string, id: string) =>
  env.hq.store.db.prepare(`INSERT INTO ops (id, identity, shift, op, args, received_at, ack) VALUES (?, ?, ?, 'handoff', ?, ?, '{}')`)
    .run(id, identity, `${identity}-1`, JSON.stringify({ next: ['להמשיך'] }), env.clock.now());

const events = (env: TestEnv, type: string) => (env.hq.store.db.prepare(`SELECT data FROM events WHERE type = ? ORDER BY seq`).all(type) as { data: string }[])
  .map((r) => JSON.parse(r.data) as Record<string, unknown>);

const rotateAsk = (env: TestEnv, identity: string) =>
  env.hq.store.db.prepare(`SELECT id, body FROM messages WHERE to_identity = ? AND from_identity = 'hq' AND id LIKE 'rotate-%' ORDER BY created_at`).all(identity) as { id: string; body: string }[];

/** eli has a live shift that answered one message; its turn ended with a context of `ctx`. */
async function liveEli(env: TestEnv, ctx: number) {
  const { hq, launcher } = env;
  hq.mailbox.tell({ msg_id: 'm-1', to: 'eli', body: 'שלום' });
  await until(() => hq.mailbox.get('m-1')?.state === 'delivered');
  hq.mailbox.markHandled('m-1');
  launcher.hosts.get('eli-1')!.event(result(ctx));
  await until(() => hq.shifts.get('eli-1')!.context_tokens === ctx, 'context stored');
  await new Promise((r) => setImmediate(r));
}

/** claude answered its liveness ping just now (the watchdog would take a clock jump for a frozen process). */
const pinged = (env: TestEnv) => env.hq.shifts.setFields('eli-1', { last_ping_ok_at: env.clock.now() });


test('contextTokens: the last iteration of the turn, not the turn\'s sum', () => {
  assert.equal(contextTokens((result(250_000) as { usage?: unknown }).usage), 250_000);
  assert.equal(contextTokens({ input_tokens: 5 }), null);
  assert.equal(contextTokens(undefined), null);
});

test('cap: over maxContextTokens at the end of a turn → handoff asked, the shift goes on until it is written, then a clean shift', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    await liveEli(env, 650_000);
    await until(() => rotateAsk(env, 'eli').length === 1, 'handoff asked');
    assert.match(rotateAsk(env, 'eli')[0]!.body, /handoff/);
    // A turn that ends without the handoff: the shift is not stopped.
    launcher.hosts.get('eli-1')!.event(result(660_000));
    await quiet(env);
    assert.equal(hq.shifts.get('eli-1')!.state, 'live', 'never stopped before the handoff is written');
    handoff(env, 'eli', 'eli-1:h1');
    hq.mailbox.tell({ msg_id: 'm-2', to: 'eli', body: 'עוד משהו' }); // mail on the way: the clean shift starts at once
    launcher.hosts.get('eli-1')!.event(result(670_000));
    await until(() => hq.shifts.get('eli-1')!.state === 'ended', 'rotated');
    assert.equal(hq.shifts.get('eli-1')!.end_reason, 'rotation');
    const rotated = events(env, 'shift.rotated');
    assert.equal(rotated.length, 1);
    assert.deepEqual([rotated[0]!.trigger, rotated[0]!.context_tokens], ['cap', 670_000]);
    await until(() => launcher.launches.some((l) => l.shiftId === 'eli-2'), 'clean shift');
    assert.equal(launcher.launches.find((l) => l.shiftId === 'eli-2')!.resume, false);
    assert.equal(hq.shifts.get('eli-2')!.context_tokens, null);
    // m-2 was delivered to eli-1 and never started: the clean shift gets it once, on stdin, and not in its prime too.
    await until(() => !!launcher.hosts.get('eli-2')?.sent.some((x) => x.msgId === 'm-2'), 'm-2 on stdin');
    assert.equal(launcher.hosts.get('eli-2')!.sent.filter((x) => x.msgId === 'm-2').length, 1);
    const prime = JSON.parse(readFileSync(`${env.cfg.stateDir}/shifts/eli-2/prime.json`, 'utf8')) as { inbox?: string };
    assert.ok(!(prime.inbox ?? '').includes('m-2'), 'm-2 in the prime and on stdin');
  } finally { await env.cleanup(); }
});

test('cap: deferred while background work runs or an ask to him is open; asked once they are gone', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    await liveEli(env, 100);
    hq.shifts.setFields('eli-1', { bg_tasks: '["b1"]' });
    launcher.hosts.get('eli-1')!.event(result(700_000));
    await quiet(env);
    assert.equal(rotateAsk(env, 'eli').length, 0);
    hq.shifts.setFields('eli-1', { bg_tasks: '[]' });
    hq.store.db.prepare(`INSERT INTO asks (id, from_identity, question, created_at) VALUES ('ask-1', 'eli', 'לשלם?', ?)`).run(env.clock.now());
    launcher.hosts.get('eli-1')!.event(result(710_000));
    launcher.hosts.get('eli-1')!.event(result(720_000));
    await quiet(env);
    assert.equal(rotateAsk(env, 'eli').length, 0);
    assert.deepEqual(events(env, 'shift.rotation_deferred').map((e) => e.why), ['background', 'ask'], 'one event per reason');
    hq.store.db.prepare(`UPDATE asks SET state = 'answered' WHERE id = 'ask-1'`).run();
    launcher.hosts.get('eli-1')!.event(result(730_000));
    await until(() => rotateAsk(env, 'eli').length === 1, 'asked after');
    assert.equal(hq.shifts.get('eli-1')!.state, 'live');
  } finally { await env.cleanup(); }
});

test('cap: an open GO of its own defers it too', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    await liveEli(env, 100);
    hq.inbox.add({ kind: 'go', title: 'GO: פריסה', from_identity: 'eli', blocking: true });
    launcher.hosts.get('eli-1')!.event(result(700_000));
    // A busy CI runner can take more than one flush to get there (31/10, #376).
    await until(() => events(env, 'shift.rotation_deferred').length > 0, 'deferred');
    assert.equal(rotateAsk(env, 'eli').length, 0);
    assert.deepEqual(events(env, 'shift.rotation_deferred').map((e) => e.why), ['go']);
  } finally { await env.cleanup(); }
});

test('rest: a small context rests as always, and a late wake resumes', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock, launcher } = env;
    hq.watchdog.procCheck = (pid) => hq.store.db.prepare('SELECT proc_start FROM shifts WHERE pid = ? LIMIT 1').pluck().get(pid) as string;
    await liveEli(env, 90_000);
    clock.advance(21 * 60_000);
    await hq.shifts.pingAll();
    await hq.watchdog.sweep();
    assert.equal(hq.shifts.get('eli-1')!.end_reason, 'rest');
    assert.equal(rotateAsk(env, 'eli').length, 0);
    clock.advance(34 * 60_000);
    await hq.watchdog.sweep();
    assert.equal(launcher.launches.length, 1, 'small: nothing to compact');
    clock.advance(3 * 60 * 60_000);
    hq.mailbox.tell({ msg_id: 'm-2', to: 'eli', body: 'בוקר' });
    await until(() => hq.mailbox.get('m-2')?.state === 'delivered');
    assert.equal(launcher.launches.at(-1)!.shiftId, 'eli-1');
    assert.equal(launcher.launches.at(-1)!.resume, true);
  } finally { await env.cleanup(); }
});

test('cap: an ask opened in the handoff turn holds the rotation; it goes with that handoff once the ask is answered', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    await liveEli(env, 650_000);
    await until(() => rotateAsk(env, 'eli').length === 1, 'handoff asked');
    handoff(env, 'eli', 'eli-1:h1');
    hq.store.db.prepare(`INSERT INTO asks (id, from_identity, question, created_at) VALUES ('ask-1', 'eli', 'לפרוס?', ?)`).run(env.clock.now());
    launcher.hosts.get('eli-1')!.event(result(660_000));
    await quiet(env);
    assert.equal(hq.shifts.get('eli-1')!.state, 'live', 'not rotated with his question open');
    assert.deepEqual(events(env, 'shift.rotation_deferred').map((e) => [e.why, e.for]), [['ask', 'cap']]);
    hq.store.db.prepare(`UPDATE asks SET state = 'answered' WHERE id = 'ask-1'`).run();
    launcher.hosts.get('eli-1')!.event(result(670_000));
    await until(() => hq.shifts.get('eli-1')!.state === 'ended', 'rotated');
    assert.equal(hq.shifts.get('eli-1')!.end_reason, 'rotation');
    assert.equal(rotateAsk(env, 'eli').length, 1, 'the handoff already written is the one used');
  } finally { await env.cleanup(); }
});

test('compact: a big standing shift compacts in a quiet moment, keeps its session, and its context is the summary\'s', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    await liveEli(env, 300_000);
    const host = launcher.hosts.get('eli-1')!;
    // Not quiet yet: nothing.
    await hq.watchdog.sweep();
    assert.equal(host.sent.filter((x) => x.text.startsWith('/compact')).length, 0);
    // Mail on the way: it waits (the mail goes first).
    hq.mailbox.tell({ msg_id: 'm-q', to: 'eli', body: 'עוד' });
    await until(() => hq.mailbox.get('m-q')?.state === 'delivered');
    clock.advance(3 * 60_000);
    pinged(env);
    await hq.watchdog.sweep();
    assert.equal(host.sent.filter((x) => x.text.startsWith('/compact')).length, 0, 'not with mail on the way');
    hq.mailbox.markHandled('m-q');
    host.event(result(300_000));
    await until(() => hq.shifts.get('eli-1')!.in_turn === 0, 'turn over');
    await hq.watchdog.sweep();
    assert.equal(host.sent.filter((x) => x.text.startsWith('/compact')).length, 0, 'a turn just ended: not quiet yet');
    clock.advance(3 * 60_000);
    pinged(env);
    await hq.watchdog.sweep();
    await until(() => host.sent.some((x) => x.text.startsWith('/compact ')), 'compact sent');
    assert.equal(events(env, 'shift.compact_asked').length, 1);
    await hq.watchdog.sweep();
    assert.equal(host.sent.filter((x) => x.text.startsWith('/compact')).length, 1, 'asked once');

    host.event({ kind: 'compact', trigger: 'manual', preTokens: 300_000, postTokens: 12_000 } as EngineEvent);
    host.event(result(300_500)); // the compaction's own result reports the summary call over the whole conversation
    await until(() => events(env, 'shift.compacted').length === 1, 'compacted');
    await quiet(env);
    assert.equal(hq.shifts.get('eli-1')!.context_tokens, 12_000);
    assert.equal(hq.shifts.get('eli-1')!.state, 'live', 'the same shift, the same session');
    host.event(result(40_000));
    await until(() => hq.shifts.get('eli-1')!.context_tokens === 40_000, 'the next turn counts again');
  } finally { await env.cleanup(); }
});

test('compact: never while an ask to him is open, and not under the threshold', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    await liveEli(env, 200_000);
    clock.advance(3 * 60_000);
    pinged(env);
    await hq.watchdog.sweep();
    const host = launcher.hosts.get('eli-1')!;
    assert.equal(host.sent.filter((x) => x.text.startsWith('/compact')).length, 0, 'under 250k');
    host.event(result(260_000));
    await until(() => hq.shifts.get('eli-1')!.context_tokens === 260_000);
    hq.store.db.prepare(`INSERT INTO asks (id, from_identity, question, created_at) VALUES ('ask-c', 'eli', 'לשלם?', ?)`).run(clock.now());
    clock.advance(3 * 60_000);
    pinged(env);
    await hq.watchdog.sweep();
    assert.equal(host.sent.filter((x) => x.text.startsWith('/compact')).length, 0, 'waiting on him');
    hq.store.db.prepare(`UPDATE asks SET state = 'answered' WHERE id = 'ask-c'`).run();
    await hq.watchdog.sweep();
    await until(() => host.sent.some((x) => x.text.startsWith('/compact ')), 'compact once the ask is answered');
    assert.equal(hq.shifts.get('eli-1')!.state, 'live');
  } finally { await env.cleanup(); }
});

test('compact: a manual compaction without post_tokens leaves the context unknown until the next turn, not its old size', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    await liveEli(env, 300_000);
    const host = launcher.hosts.get('eli-1')!;
    host.event({ kind: 'compact', trigger: 'manual', preTokens: 300_000 } as EngineEvent);
    host.event(result(300_500));
    await until(() => events(env, 'shift.compacted').length === 1, 'compacted');
    await quiet(env);
    assert.equal(hq.shifts.get('eli-1')!.context_tokens, null);
    // An automatic one mid-turn: the result's last call is on the compacted context, and counts.
    host.event({ kind: 'compact', trigger: 'auto', preTokens: 960_000, postTokens: 15_000 } as EngineEvent);
    host.event(result(30_000));
    await until(() => hq.shifts.get('eli-1')!.context_tokens === 30_000, 'auto: the turn counts');
  } finally { await env.cleanup(); }
});

test('#529: a /compact still unanswered when hq stops does not fail into the closed store after it', async () => {
  const env = await makeEnv();
  let fail: (() => void) | null = null;
  try {
    const { hq, launcher, clock } = env;
    await liveEli(env, 300_000);
    // The reply that never came before the stop: the socket closes after the store did and rejects the send.
    const conn = hq.shifts.connection('eli-1')!;
    conn.send = () => new Promise((_, reject) => { fail = () => reject(new Error('host socket closed')); });
    clock.advance(3 * 60_000);
    pinged(env);
    await hq.watchdog.sweep();
    assert.ok(hq.store.eventsAfter(0, 5000).some((e) => e.type === 'shift.compact_asked'), 'compact asked');
    assert.ok(!launcher.hosts.get('eli-1')!.sent.some((x) => x.text.startsWith('/compact ')), 'still on its way');
  } finally { await env.cleanup(); }
  // Before: its catch emitted shift.compact_failed into the closed DB here, an unhandledRejection that failed the file.
  // The send fails now, after the stop; its catch runs in the microtasks, and an unhandled rejection is raised before the
  // next macrotask.
  const failSend = fail as (() => void) | null; // set inside a callback: TS does not see it
  assert.ok(failSend, 'the /compact was sent');
  failSend();
  await new Promise((r) => setImmediate(r));
});

test('compact: a task\'s shift compacts too, with what its task needs kept', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    await liveEli(env, 300_000);
    hq.shifts.setFields('eli-1', { task_id: 7 });
    const host = launcher.hosts.get('eli-1')!;
    clock.advance(3 * 60_000);
    pinged(env);
    await hq.watchdog.sweep();
    await until(() => host.sent.some((x) => x.text.startsWith('/compact ')), 'compact sent');
    assert.match(host.sent.find((x) => x.text.startsWith('/compact '))!.text, /המשימה כמו שנשלחה/);
  } finally { await env.cleanup(); }
});

const MIN = 60_000;
const COMPACTED = { kind: 'compact', trigger: 'manual', preTokens: 200_000, postTokens: 12_000 } as EngineEvent;
const compactLines = (env: TestEnv) => env.launcher.all.flatMap((h) => h.sent.filter((x) => x.text.startsWith('/compact ')));
const shiftRow = (env: TestEnv, id = 'eli-1') => env.hq.shifts.get(id)!;

/** eli rests with a context of `ctx`, its last turn 21 minutes ago. */
async function restingEli(env: TestEnv, ctx = 200_000) {
  const { hq, clock } = env;
  hq.watchdog.procCheck = (pid) => hq.store.db.prepare('SELECT proc_start FROM shifts WHERE pid = ? LIMIT 1').pluck().get(pid) as string;
  await liveEli(env, ctx);
  clock.advance(21 * MIN);
  await hq.shifts.pingAll();
  await hq.watchdog.sweep();
  assert.deepEqual([shiftRow(env).state, shiftRow(env).end_reason], ['ended', 'rest']);
}

/** ... and at minute 54 its conversation is up to compact, with the line sent and not answered yet. */
async function compactingEli(env: TestEnv, ctx?: number) {
  await restingEli(env, ctx);
  env.clock.advance(34 * MIN);
  await env.hq.watchdog.sweep();
  await until(() => compactLines(env).length === 1, 'compact sent');
  return env.launcher.hosts.get('eli-1')!;
}

const ended = (env: TestEnv, type: string) => until(() => events(env, type).length === 1 && env.hq.rotator.resting === 0, type);

test('rest: no handoff is asked; at minute 54 the conversation compacts while its worker stays at rest, and a late wake goes on in it', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock, launcher } = env;
    await restingEli(env);
    hq.store.emit('engine.result', 'eli', { shift: 'eli-1', ev: { costUsd: 1.5 } });
    assert.equal(rotateAsk(env, 'eli').length, 0, 'no handoff asked before the rest');
    clock.advance(32 * MIN); // minute 53
    await hq.watchdog.sweep();
    await quiet(env);
    assert.equal(launcher.launches.length, 1, 'not before its time');
    clock.advance(2 * MIN);
    const seq = hq.store.db.prepare('SELECT COALESCE(MAX(seq), 0) FROM events').pluck().get() as number;
    const before = shiftRow(env);
    await hq.watchdog.sweep();
    await until(() => compactLines(env).length === 1, 'compact sent');
    assert.equal(launcher.launches.at(-1)!.resume, true);
    assert.equal(launcher.launches.at(-1)!.systemPromptFile, launcher.launches[0]!.systemPromptFile);
    const host = launcher.hosts.get('eli-1')!;
    host.push({ t: 'lifecycle', ts: host.iso(), state: 'busy' } as never);
    host.event({ kind: 'text', text: 'summary', messageId: 's' } as EngineEvent);
    await until(() => shiftRow(env).host_seq === host.log.at(-1)!.seq, 'folded'); // not quiet(): the compaction itself is running
    assert.deepEqual([shiftRow(env).state, shiftRow(env).in_turn, shiftRow(env).last_event_at], ['ended', 0, before.last_event_at], 'not awake');
    assert.equal(hq.shifts.current('eli'), undefined, 'takes no place');
    host.event(COMPACTED);
    host.event({ ...result(200_500), costUsd: 1.75 } as EngineEvent);
    await ended(env, 'shift.compacted');
    const done = events(env, 'shift.compacted')[0]!;
    assert.deepEqual([done.trigger, done.post_tokens, done.cost_usd], ['rest', 12_000, 0.25], 'its own cost, not the running total');
    assert.ok(host.closed, 'stopped after it');
    assert.deepEqual([shiftRow(env).state, shiftRow(env).end_reason, shiftRow(env).context_tokens], ['ended', 'rest', 12_000]);
    const types = new Set(hq.store.eventsAfter(seq, 5000).map((e) => e.type));
    for (const t of ['shift.state', 'engine.text', 'engine.init', 'engine.user_echo', 'inbox.added', 'watchdog.rest']) assert.ok(!types.has(t), `no ${t}`);
    clock.advance(MIN);
    await hq.watchdog.sweep();
    await quiet(env);
    assert.equal(compactLines(env).length, 1, 'once a rest');

    clock.advance(5 * 60 * MIN);
    hq.mailbox.tell({ msg_id: 'm-2', to: 'eli', body: 'בוקר' });
    await until(() => hq.mailbox.get('m-2')?.state === 'delivered');
    assert.deepEqual([launcher.launches.at(-1)!.shiftId, launcher.launches.at(-1)!.resume, launcher.launches.at(-1)!.sessionId],
      ['eli-1', true, launcher.launches[0]!.sessionId]);
    assert.equal(shiftRow(env).rest_compact_at, null, 'its next rest may compact again');
  } finally { await env.cleanup(); }
});

test('rest compaction: an open question, an open GO and a message not answered yet do not hold it, and are put beside the summary', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    await liveEli(env, 200_000);
    hq.store.db.prepare(`INSERT INTO asks (id, from_identity, question, created_at) VALUES ('ask-1', 'eli', 'לשלם לספק?', ?)`).run(clock.now());
    hq.inbox.add({ kind: 'go', title: 'פריסה של האתר', from_identity: 'eli', blocking: true });
    hq.store.db.prepare(`UPDATE messages SET state = 'handled', handled_at = NULL WHERE id = 'm-1'`).run();
    await hq.shifts.stop('eli-1', 'rest', shiftRow(env).started_at);
    clock.advance(55 * MIN);
    await hq.watchdog.sweep();
    await until(() => compactLines(env).length === 1, 'compact sent');
    assert.match(compactLines(env)[0]!.text, /ask-1: לשלם לספק\?/);
    const prime = JSON.parse(readFileSync(`${env.cfg.stateDir}/shifts/eli-1/prime.json`, 'utf8')) as { waiting?: string };
    assert.match(prime.waiting!, /ask-1: לשלם לספק\?/);
    assert.match(prime.waiting!, /GO · פריסה של האתר/);
    const host = env.launcher.hosts.get('eli-1')!;
    host.event(COMPACTED);
    host.event(result(200_500));
    await ended(env, 'shift.compacted');
    hq.mailbox.answer('ask-1', 'כן', 'owner');
    await until(() => env.launcher.hosts.get('eli-1') !== host && !!env.launcher.hosts.get('eli-1')!.sent.some((x) => x.text.includes('ask-1')), 'the answer wakes the same conversation');
    assert.equal(env.launcher.launches.at(-1)!.resume, true);
  } finally { await env.cleanup(); }
});

test('rest compaction: a message in the middle ends it, wakes the worker, and is delivered once', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const host = await compactingEli(env);
    hq.mailbox.tell({ msg_id: 'm-mid', to: 'eli', body: 'דחוף' });
    await until(() => hq.mailbox.get('m-mid')?.state === 'delivered', 'delivered');
    assert.ok(host.closed);
    assert.ok(host.received.some((f) => f.t === 'interrupt'), 'given up, not cut');
    assert.deepEqual(events(env, 'shift.rest_compact_failed').map((e) => e.why), ['wanted']);
    assert.equal(launcher.all.flatMap((h) => h.sent).filter((x) => x.msgId === 'm-mid').length, 1);
    assert.equal(launcher.launches.at(-1)!.resume, true);
    assert.equal(shiftRow(env).state, 'live');
    assert.equal(shiftRow(env).context_tokens, 200_000);
  } finally { await env.cleanup(); }
});

test('rest compaction: a message after the boundary waits for its end, and is delivered once', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const host = await compactingEli(env);
    host.event(COMPACTED);
    await until(() => shiftRow(env).context_tokens === 12_000, 'boundary');
    hq.mailbox.tell({ msg_id: 'm-mid', to: 'eli', body: 'דחוף' });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!host.received.some((f) => f.t === 'interrupt'), 'left to end');
    host.event(result(200_500));
    await until(() => hq.mailbox.get('m-mid')?.state === 'delivered', 'delivered');
    assert.equal(events(env, 'shift.compacted').length, 1);
    assert.equal(launcher.all.flatMap((h) => h.sent).filter((x) => x.msgId === 'm-mid').length, 1);
    assert.equal(host.sent.some((x) => x.msgId === 'm-mid'), false, 'not into the run that compacts');
  } finally { await env.cleanup(); }
});

test('rest compaction: one that fails, hangs, dies or does not launch leaves the worker at rest, and its wake works', async () => {
  for (const how of ['error', 'timeout', 'died', 'launch'] as const) {
    const env = await makeEnv({ cfg: { rotation: { restCompactMs: how === 'timeout' ? 300 : 60_000 } } as never });
    try {
      const { hq, clock, launcher } = env;
      await restingEli(env);
      clock.advance(34 * MIN);
      if (how === 'launch') launcher.fail = true;
      await hq.watchdog.sweep();
      if (how !== 'launch') await until(() => compactLines(env).length === 1, 'compact sent');
      const host = launcher.hosts.get('eli-1')!;
      if (how === 'error') host.event({ ...result(200_000), isError: true, text: 'API Error' } as unknown as EngineEvent);
      if (how === 'died') { host.exitFrames(1); await host.close(); }
      await ended(env, 'shift.rest_compact_failed');
      assert.deepEqual([shiftRow(env).state, shiftRow(env).end_reason], ['ended', 'rest'], how);
      assert.ok(launcher.hosts.get('eli-1')!.closed, how);
      const launches = launcher.launches.length;
      await hq.watchdog.sweep();
      await quiet(env);
      assert.equal(launcher.launches.length, launches, `${how}: not tried again`);
      launcher.fail = false;
      clock.advance(60 * MIN);
      hq.mailbox.tell({ msg_id: 'm-2', to: 'eli', body: 'בוקר' });
      await until(() => hq.mailbox.get('m-2')?.state === 'delivered', how);
      assert.deepEqual([shiftRow(env).state, launcher.launches.at(-1)!.resume], ['live', true], how);
    } finally { await env.cleanup(); }
  }
});

test('rest compaction: not when the cache is already gone, was short, is turned off, or the agent has no measured cache', async () => {
  const cases: [string, number, (env: TestEnv) => void][] = [
    ['hq came back after the cache expired', 39, () => {}],
    ['overage: a 5 minute cache', 34, (env) => { env.hq.store.db.prepare('UPDATE turn_cache SET ttl_ms = 300000').run(); }],
    ['rotation off', 34, (env) => { env.hq.cfg.rotation.enabled = false; }],
    ['no value for the agent', 34, (env) => { env.hq.shifts.setFields('eli-1', { account: 'codex' }); }],
    ['an older Claude Code', 34, (env) => { env.hq.rotator.oldCli = () => true; }],
    ['short of memory', 34, (env) => { env.hq.rotator.busy = () => true; }],
  ];
  for (const [what, min, set] of cases) {
    const env = await makeEnv();
    try {
      await restingEli(env);
      set(env);
      env.clock.advance(min * MIN);
      await env.hq.watchdog.sweep();
      await quiet(env);
      assert.equal(env.launcher.launches.length, 1, what);
    } finally { await env.cleanup(); }
  }
});

test('rest compaction: hq stopped in the middle leaves a unit that the next hq stops, and it is not tried again', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const host = await compactingEli(env);
    await hq.shifts.drain();
    await until(() => hq.rotator.resting === 0);
    assert.equal(host.closed, false, 'hq going down does not wait for it');
    assert.equal(shiftRow(env).unit_released_at, null);
    assert.ok(shiftRow(env).rest_compact_at);
    await hq.shifts.releaseEnded(); // what the next hq's first round does
    assert.ok(host.closed);
    assert.ok(shiftRow(env).unit_released_at);
  } finally { await env.cleanup(); }
});

test('restStarts: a crowd starts earlier, two at a time, and no one after its own time', () => {
  assert.deepEqual(restStarts([100 * MIN, 30 * MIN]), [100 * MIN, 30 * MIN]);
  const at = restStarts(Array.from({ length: 7 }, () => 54 * MIN)).map((x) => x / MIN).sort((a, b) => a - b);
  assert.deepEqual(at, [48, 50, 50, 52, 52, 54, 54]);
});

test('a worker that does not rest compacts before its cache expires too, also with a question open', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    await liveEli(env, 200_000);
    hq.shifts.setFields('eli-1', { kind: 'resident' });
    hq.store.db.prepare(`INSERT INTO asks (id, from_identity, question, created_at) VALUES ('ask-1', 'eli', 'לשלם?', ?)`).run(clock.now());
    const host = launcher.hosts.get('eli-1')!;
    for (const [advance, sent] of [[50, 0], [5, 1]] as const) {
      clock.advance(advance * MIN);
      pinged(env);
      await hq.watchdog.sweep();
      await quiet(env);
      assert.equal(host.sent.filter((x) => x.text.startsWith('/compact ')).length, sent);
    }
  } finally { await env.cleanup(); }
});

test('rest compaction: closing the task in the middle stops it before the worktree goes', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { 'agent-company': charter(r.checkout).replace(/^project: .*$/m, 'project: agent-company') } });
  try {
    const { hq, launcher, clock } = env;
    const t = hq.scheduler.addTask({ title: 'משימה', project: 'agent-company', priority: 2 });
    await until(() => hq.scheduler.task(t.id)!.state === 'running' && hq.shifts.current(hq.scheduler.task(t.id)!.identity!)?.state === 'live', 'running');
    const { identity, worktree } = hq.scheduler.task(t.id)!;
    const s = hq.shifts.current(identity!)!;
    for (const m of hq.mailbox.list(identity!)) hq.mailbox.markHandled(m.id);
    const host = launcher.hosts.get(s.id)!;
    host.event(result(200_000));
    await until(() => shiftRow(env, s.id).context_tokens === 200_000, 'context');
    await hq.shifts.stop(s.id, 'rest', s.started_at);
    clock.advance(55 * MIN);
    await hq.watchdog.sweep();
    await until(() => compactLines(env).length === 1, 'compact sent');
    const up = launcher.hosts.get(s.id)!;
    await hq.scheduler.completeTask(t.id);
    await until(() => !existsSync(worktree!) || !up.closed && !hq.scheduler.task(t.id)!.worktree, 'worktree removed');
    assert.ok(up.closed, 'its host went first');
    assert.deepEqual(events(env, 'shift.rest_compact_failed').map((e) => e.why), ['task_closed']);
  } finally { await env.cleanup(); r.cleanup(); }
});
