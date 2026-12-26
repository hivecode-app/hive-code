// A conversation with a finished task worker: his message brings its last session up to talk only while the prompt cache is
// warm, and after it a new one that starts from its summary. Whatever stops it from answering passes the message to its team lead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectSlug } from '@company/adapter';
import { shiftDir, statePaths, type EngineEvent } from '@company/shared';
import { ensureRuntimeIdentity } from '../src/org.ts';
import { hostArgs } from '../src/shifts.ts';
import { modeStats } from '../src/permission-mode.ts';
import { Hq } from '../src/hq.ts';
import { FakeTabBrowser, makeEnv, pairDevice, until, type TestEnv } from './helpers.ts';

const HOUR = 60 * 60_000;
/** hq calls the cache expired a minute early (cache-use.ts CACHE_MARGIN_MS). */
const WARM = HOUR - 60_000;
const result = (read: number, write: number, ctx: number) => ({ kind: 'result', subtype: 'success', isError: false, durationMs: 5_000, usage: {
  input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 50,
  iterations: [{ input_tokens: 2, output_tokens: 50, cache_read_input_tokens: ctx - 1052, cache_creation_input_tokens: 1000, type: 'message' }],
} }) as unknown as EngineEvent;

/** `w1`, a task worker eli opened, that ran one turn (80k of context) and finished; its worktree is gone. */
async function finishedWorker(opts: { transcript?: string | false; ops?: [string, Record<string, unknown>][]; hostMcp?: string[]; listen?: boolean } = {}) {
  const env = await makeEnv(opts.listen ? { noStart: true } : {});
  if (opts.listen) await env.hq.start({ listen: true, timers: false });
  env.cfg.engine.hostMcp = opts.hostMcp ?? ['agent-company'];
  const { hq, launcher, cfg } = env;
  hq.store.setToggle('scheduler', false);
  ensureRuntimeIdentity(hq.store, { id: 'w1', name: 'w1', title: 'Developer', project: 'agent-company', reports_to: 'eli' });
  const task = hq.scheduler.addTask({ title: 'Task of w1', body: 'Add a retry to the upload', state: 'running', identity: 'w1', labels: ['opened-by:eli'] });
  const cwd = join(env.dir, 'worktrees', 'company-t1');
  mkdirSync(cwd, { recursive: true });
  const s = await hq.shifts.request('w1', { reason: 'task', taskId: task.id, cwd });
  await until(() => hq.shifts.get('w1-1')!.state === 'live', 3000, 'live');
  launcher.hosts.get('w1-1')!.event(result(10_000, 70_000, 80_000));
  await until(() => hq.shifts.get('w1-1')!.context_tokens === 80_000, 3000, 'turn recorded');
  const dir = shiftDir(statePaths('', cfg.stateDir), 'w1-1');
  writeFileSync(join(dir, 'host-args.json'), JSON.stringify({ model: 'the-model-it-ran-on', effort: 'high', 'company-mcp': 'host' }));
  writeFileSync(join(dir, 'system.md'), 'the prompt it started with');
  const transcript = join(cfg.claudeHome, 'projects', projectSlug(cwd), `${s.session_id}.jsonl`);
  if (opts.transcript !== false) { mkdirSync(dirname(transcript), { recursive: true }); writeFileSync(transcript, opts.transcript ?? '{}\n'); }
  for (const [i, [op, args]] of (opts.ops ?? []).entries()) hq.ingest.op({ v: 1, id: `w1-1:op${i}`, ts: new Date(env.clock.now()).toISOString(), identity: 'w1', shift: 'w1-1', op, args });
  hq.scheduler.setTaskState(task.id, 'done');
  await hq.shifts.stop('w1-1', 'task_done');
  rmSync(cwd, { recursive: true });
  return { env, cwd, dir, transcript };
}

const write = (env: TestEnv, id: string, body = 'למה בחרת בזה?') => env.hq.mailbox.tell({ msg_id: id, from: 'owner', to: 'w1', body, chat: true });
const finished = (env: TestEnv) => env.hq.board().find((b) => b.id === 'w1')!.finished!;
async function read(env: TestEnv, id: string, shift = 'w1-1') {
  await until(() => env.hq.mailbox.get(id)!.state === 'delivered', 3000, `${id} delivered`);
  const host = env.launcher.hosts.get(shift)!;
  host.deliveryState(id, 'started');
  await until(() => env.hq.mailbox.get(id)!.state === 'seen', 3000, `${id} seen`);
  return host;
}
async function wentToLead(env: TestEnv, id: string) {
  await until(() => env.hq.mailbox.get(id)!.state === 'failed', 3000, `${id} passed on`);
  assert.equal(env.hq.mailbox.get(id)!.forwarded?.to, 'eli');
}

test('his message brings the same session up, to talk only and with nothing of its request changed; then it is finished again', async () => {
  const { env, cwd, dir } = await finishedWorker();
  const { hq, launcher, clock } = env;
  try {
    assert.equal(finished(env).messages_to, 'w1');
    assert.deepEqual(finished(env).cache, { tokens: 80_000, until: clock.now() + WARM });
    const before = launcher.launches[0]!;
    write(env, 'm1');
    const host = await read(env, 'm1');
    assert.equal(launcher.launches.length, 2);
    const spec = launcher.launches[1]!;
    assert.deepEqual([spec.shiftId, spec.sessionId, spec.resume, spec.cwd, spec.account], ['w1-1', before.sessionId, true, cwd, before.account]);
    assert.deepEqual([spec.model, spec.effort, spec.companyMcp, spec.systemPromptFile], ['the-model-it-ran-on', 'high', 'host', join(dir, 'system.md')]);
    assert.equal(readFileSync(join(dir, 'system.md'), 'utf8'), 'the prompt it started with');
    assert.equal(hostArgs(spec, env.cfg.stateDir)['chat-only'], true);
    assert.equal(hostArgs(before, env.cfg.stateDir)['chat-only'], undefined);
    assert.ok(existsSync(cwd), 'the session is found by its directory');
    assert.match(host.sent.at(-1)!.text, /למה בחרת בזה\?[^]*only a conversation[^]*`eli`/);

    host.event({ kind: 'text', text: 'כי זה היה קצר יותר', messageId: 'msg_1' } as EngineEvent);
    host.event(result(80_000, 300, 80_300));
    await until(() => !!hq.mailbox.get('m1-reply'), 3000, 'answered');
    assert.equal(hq.mailbox.get('m1')!.state, 'handled');
    assert.equal(hq.mailbox.get('m1-reply')!.cache_miss, null, 'read from the cache: no mark');
    assert.equal(hq.board().find((b) => b.id === 'w1')!.status, 'done', 'its task stays closed');
    assert.equal(hq.scheduler.slots().tasks, 0, 'and it holds no task slot');

    await hq.shifts.pingAll();
    await hq.watchdog.sweep();
    assert.equal(hq.shifts.current('w1')?.state, 'live', 'still up for a moment');
    write(env, 'm2');
    await read(env, 'm2');
    assert.equal(launcher.launches.length, 2, 'the next message goes to the same run');
    host.event({ kind: 'text', text: 'כן', messageId: 'msg_2' } as EngineEvent);
    host.event(result(80_300, 100, 80_400));
    await until(() => !!hq.mailbox.get('m2-reply'), 3000, 'answered again');
    clock.advance(env.cfg.timers.chatRestMs + 1);
    await hq.shifts.pingAll();
    await hq.watchdog.sweep();
    await until(() => !hq.shifts.current('w1'), 3000, 'finished again');
    assert.equal(hq.shifts.get('w1-1')!.end_reason, 'task_done');
    assert.equal(existsSync(cwd), false, 'the empty directory went with it');
    assert.equal(hq.mailbox.get('m2')!.state, 'handled');
  } finally { await env.cleanup(); }
});

const HANDOFF = { asked: 'A retry on a failed upload', done: ['three tries, in upload.ts'], decisions: ['no backoff: the server answers at once'],
  rejected: ['a queue: too much for one call'], not_checked: ['a slow network'], refs: ['PR 7'] };
const LOG = [
  { type: 'user', timestamp: '2026-10-20T10:00:00Z', message: { content: 'Add a retry' } },
  { type: 'assistant', timestamp: '2026-10-20T10:01:00Z', message: { content: [{ type: 'thinking', thinking: 'private thought' }, { type: 'text', text: 'Looking at upload.ts' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
  { type: 'user', timestamp: '2026-10-20T10:02:00Z', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: `the port was 4517 ${'x'.repeat(20_000)}` }] }] } },
  { type: 'assistant', isSidechain: true, timestamp: '2026-10-20T10:03:00Z', message: { content: [{ type: 'text', text: 'a subagent' }] } },
].map((l) => JSON.stringify(l)).join('\n') + '\n{"type":"assis';

test('after the cache expired: a new, small conversation from its handoff, its task and its last report, and the next message goes on in it', async () => {
  const { env, cwd, dir, transcript } = await finishedWorker({ transcript: LOG,
    ops: [['tell', { to: 'eli', body: 'The retry is in, PR 7' }], ['handoff', HANDOFF]] });
  const { hq, clock, launcher } = env;
  const mine = () => launcher.launches.filter((l) => l.identity === 'w1');
  try {
    clock.advance(WARM - 1);
    assert.equal(finished(env).cache!.tokens, 80_000, 'the last moment it is warm');
    clock.advance(1);
    assert.deepEqual([finished(env).messages_to, finished(env).cache, finished(env).lead], ['w1', null, 'eli']);
    write(env, 'm1');
    const host = await read(env, 'm1', 'w1-2');
    const spec = mine()[1]!;
    assert.deepEqual([spec.shiftId, spec.resume, spec.cwd, spec.account, spec.chatOnly, spec.kind], ['w1-2', false, cwd, mine()[0]!.account, true, 'chat']);
    assert.notEqual(spec.sessionId, mine()[0]!.sessionId);
    assert.equal(hostArgs(spec, env.cfg.stateDir)['chat-only'], true);
    const prompt = readFileSync(spec.systemPromptFile!, 'utf8');
    for (const part of [/Add a retry to the upload/, /no backoff: the server answers at once/, /a queue: too much/, /not_checked:\n>\s+- a slow network/, /The retry is in, PR 7/, /say that you do not know/]) assert.match(prompt, part);
    assert.doesNotMatch(prompt, /left no handoff|Work in the worktree|4517/, 'the transcript stays out of it');
    assert.equal(readFileSync(join(dir, 'system.md'), 'utf8'), 'the prompt it started with');
    assert.equal(readFileSync(transcript, 'utf8'), LOG);

    const logFile = join(shiftDir(statePaths('', env.cfg.stateDir), 'w1-2'), 'work-log.md');
    assert.ok(prompt.includes(logFile));
    const log = readFileSync(logFile, 'utf8');
    assert.equal(statSync(logFile).mode & 0o777, 0o600);
    assert.match(log, /### 2026-10-20 10:00 · message\nAdd a retry\n[^]*· you\nLooking at upload.ts\n[^]*· tool Bash\ncommand: npm test\n[^]*· result\nthe port was 4517/);
    assert.doesNotMatch(log, /private thought|a subagent/);
    assert.match(log, /characters cut/);
    assert.ok(Math.max(...log.split('\n').map((l) => l.length)) <= 1000);

    host.event({ kind: 'text', text: 'כי זה היה קצר יותר', messageId: 'msg_1' } as EngineEvent);
    writeFileSync(join(dirname(transcript), `${spec.sessionId}.jsonl`), '{}\n');
    host.event(result(10_000, 9_000, 19_000));
    await until(() => !!hq.mailbox.get('m1-reply'), 3000, 'answered');
    assert.equal(hq.mailbox.get('m1-reply')!.cache_miss, null, 'nothing was loaded again');
    assert.deepEqual(finished(env).cache, { tokens: 19_000, until: clock.now() + WARM }, 'the small conversation is warm now');

    clock.advance(env.cfg.timers.chatRestMs + 1);
    await hq.shifts.pingAll();
    await hq.watchdog.sweep();
    await until(() => !hq.shifts.current('w1'), 3000, 'finished again');
    write(env, 'm2');
    await read(env, 'm2', 'w1-2');
    assert.deepEqual([mine()[2]!.shiftId, mine()[2]!.resume, mine()[2]!.systemPromptFile], ['w1-2', true, spec.systemPromptFile]);

    await hq.shifts.stop('w1-2', 'task_done');
    clock.advance(2 * HOUR);
    hq.store.db.prepare(`UPDATE messages SET dictated = 1 WHERE id = 'm1'`).run();
    write(env, 'm3');
    await read(env, 'm3', 'w1-3');
    const third = readFileSync(mine()[3]!.systemPromptFile!, 'utf8');
    assert.match(third, /The owner \(dictated\), [^\n]*\n> למה בחרת בזה\?[^]*You, [^\n]*\n> כי זה היה קצר יותר/, 'it knows what they said before');
    assert.match(third, /no backoff/);
  } finally { await env.cleanup(); }
});

test('no handoff, or one from before the end: it starts from what is on record, marked as that', async () => {
  const none = await finishedWorker({ transcript: false });
  try {
    none.env.clock.advance(2 * HOUR);
    write(none.env, 'm1');
    await read(none.env, 'm1', 'w1-2');
    const prompt = readFileSync(none.env.launcher.launches[1]!.systemPromptFile!, 'utf8');
    assert.match(prompt, /You left no handoff[^]*not a summary/);
    assert.match(prompt, /There is none: the transcript is gone/);
    assert.doesNotMatch(prompt, /Your last report/);
  } finally { await none.env.cleanup(); }

  const early = await finishedWorker({ ops: [['handoff', HANDOFF]] });
  const { hq, clock } = early.env;
  try {
    const at = hq.store.db.prepare(`SELECT MAX(received_at) FROM ops`).pluck().get() as number;
    const task = hq.store.db.prepare(`SELECT id FROM tasks WHERE identity = 'w1'`).pluck().get() as number;
    hq.store.db.prepare(`UPDATE events SET ts = ? WHERE type = 'task.state' AND json_extract(data, '$.id') = ?`).run(at + 60_000, task);
    clock.advance(30_000);
    for (let i = 0; i < 6; i++) hq.store.emit('engine.tool_use', 'w1', { shift: 'w1-1', ev: { name: 'Bash', input: {} } });
    hq.store.emit('engine.text', 'w1', { shift: 'w1-1', ev: { text: 'Now trying four tries' } });
    hq.store.emit('engine.text', 'w1', { shift: 'w1-1', ev: { text: 'said by a subagent', parentToolUseId: 'x' } });
    clock.advance(2 * HOUR);
    hq.store.emit('engine.text', 'w1', { shift: 'w1-1', ev: { text: 'said in a conversation later' } });
    write(early.env, 'm1');
    await read(early.env, 'm1', 'w1-2');
    const prompt = readFileSync(early.env.launcher.launches[1]!.systemPromptFile!, 'utf8');
    assert.match(prompt, /it does not cover the end of the task[^]*no backoff[^]*After that handoff[^]*Now trying four tries/);
    assert.doesNotMatch(prompt, /said by a subagent|said in a conversation later/);
  } finally { await early.env.cleanup(); }
});

test('the cache is a five minute one: the turn says so, and hq believes it', async () => {
  const { env } = await finishedWorker();
  try {
    env.hq.store.db.prepare(`UPDATE turn_cache SET ttl_ms = 300000 WHERE shift = 'w1-1'`).run();
    assert.equal(finished(env).cache!.until, env.clock.now() + 4 * 60_000);
    env.clock.advance(5 * 60_000);
    assert.equal(finished(env).cache, null);
  } finally { await env.cleanup(); }
});

test('he sends it to the lead instead: it goes at once, warm or not, and no session starts', async () => {
  const { env } = await finishedWorker();
  const { hq, launcher } = env;
  try {
    const m = hq.mailbox.tell({ msg_id: 'm1', from: 'owner', to: 'w1', body: 'תוסיף גם גיבוי', chat: true, pass_on: true });
    assert.deepEqual([m.state, m.forwarded?.to], ['failed', 'eli']);
    assert.equal(launcher.launches.filter((l) => l.identity === 'w1').length, 1);
    hq.mailbox.tell({ msg_id: 'm2', from: 'owner', to: 'eli', body: 'שלום', chat: true, pass_on: true });
    assert.notEqual(hq.mailbox.get('m2')!.state, 'failed', 'a worker that has not finished gets it itself');
  } finally { await env.cleanup(); }
});

test('its project no longer has the company tools in the host: the conversation does not either', async () => {
  const { env } = await finishedWorker({ hostMcp: [] });
  try {
    write(env, 'm1');
    await read(env, 'm1');
    assert.equal(env.launcher.launches[1]!.companyMcp, undefined);
  } finally { await env.cleanup(); }
});

test('an answer with no words (after a "thanks"): the message is handled, and the lead hears nothing', async () => {
  const { env } = await finishedWorker();
  const { hq } = env;
  try {
    write(env, 'm1', 'תודה');
    const host = await read(env, 'm1');
    host.event(result(80_000, 300, 80_300));
    await until(() => hq.mailbox.get('m1')!.state === 'handled', 3000, 'handled');
    await hq.shifts.stop('w1-1', 'task_done');
    assert.equal(hq.mailbox.get('m1')!.forwarded, null);
  } finally { await env.cleanup(); }
});

test('a message that joined after the last words of the answer is not answered by them: it goes to the lead', async () => {
  const { env } = await finishedWorker();
  const { hq } = env;
  try {
    write(env, 'm1');
    const host = await read(env, 'm1');
    host.event({ kind: 'text', text: 'כי זה היה קצר יותר', messageId: 'msg_1' } as EngineEvent);
    write(env, 'm2', 'ומה עם הבדיקות?');
    await read(env, 'm2');
    host.event(result(80_000, 300, 80_300));
    await until(() => hq.mailbox.get('m1')!.state === 'handled', 3000, 'm1 answered');
    assert.equal(hq.mailbox.get('m2')!.state, 'seen');
    await hq.shifts.stop('w1-1', 'task_done');
    await wentToLead(env, 'm2');
    assert.equal(hq.mailbox.get('m1')!.forwarded, null);
  } finally { await env.cleanup(); }
});

test('what it passed on in a conversation is not its last report, and what he sent to the lead is not in its conversation', async () => {
  const { env } = await finishedWorker({ ops: [['tell', { to: 'eli', body: 'The retry is in, PR 7' }]] });
  const { hq, clock } = env;
  try {
    clock.advance(1000);
    hq.mailbox.tell({ msg_id: 'x1', from: 'w1', to: 'eli', body: 'He wants four tries' });
    hq.mailbox.tell({ msg_id: 'm0', from: 'owner', to: 'w1', body: 'תוסיף גם גיבוי', chat: true, pass_on: true });
    clock.advance(2 * HOUR);
    write(env, 'm1');
    await read(env, 'm1', 'w1-2');
    const prompt = readFileSync(env.launcher.launches.filter((l) => l.identity === 'w1')[1]!.systemPromptFile!, 'utf8');
    assert.match(prompt, /Your last report[^]*The retry is in, PR 7/);
    assert.doesNotMatch(prompt, /four tries|תוסיף גם גיבוי/);
  } finally { await env.cleanup(); }
});

test('a worker that never got to work has nothing to answer from: the message goes to the lead', async () => {
  const { env } = await finishedWorker();
  try {
    env.hq.store.db.prepare(`UPDATE shifts SET context_tokens = NULL WHERE identity = 'w1'`).run();
    assert.equal(finished(env).messages_to, 'eli');
    write(env, 'm1');
    await wentToLead(env, 'm1');
    assert.equal(env.launcher.launches.filter((l) => l.identity === 'w1').length, 1);
  } finally { await env.cleanup(); }
});

test('others do not bring it up, nor reach it while it talks with him', async () => {
  const { env } = await finishedWorker();
  const { hq, launcher } = env;
  try {
    hq.mailbox.tell({ msg_id: 'e1', from: 'eli', to: 'w1', body: 'עוד משהו' });
    await until(() => hq.mailbox.get('e1')!.state === 'failed', 3000, 'refused');
    assert.equal(launcher.launches.filter((l) => l.identity === 'w1').length, 1);
    write(env, 'm1');
    const host = await read(env, 'm1');
    hq.mailbox.tell({ msg_id: 'e2', from: 'eli', to: 'w1', body: 'ועוד' });
    hq.mailbox.tell({ msg_id: 'e3', from: 'eli', to: 'w1', body: 'לידיעה', fyi: true });
    await until(() => ['e2', 'e3'].every((id) => hq.mailbox.get(id)!.state === 'failed'), 3000, 'refused while it is up');
    assert.deepEqual(host.sent.map((m) => m.msgId), ['m1']);
  } finally { await env.cleanup(); }
});

test('it can pass a change on with tell; any other op is refused, but not one from before the conversation', async () => {
  const { env } = await finishedWorker();
  const { hq, clock } = env;
  try {
    clock.advance(1000);
    const early = new Date(clock.now() - 500).toISOString();
    write(env, 'm1');
    await read(env, 'm1');
    const op = (id: string, name: string, args: unknown, ts = new Date(clock.now()).toISOString()) =>
      hq.ingest.op({ v: 1, id, ts, identity: 'w1', shift: 'w1-1', op: name, args });
    assert.throws(() => op('w1-1:a', 'remember', { kind: 'fact', body: 'x' }), /only a conversation/);
    op('w1-1:b', 'tell', { to: 'eli', body: 'הוא ביקש לשנות את הצבע' });
    assert.equal(hq.mailbox.get('w1-1:b')!.to_identity, 'eli');
    op('w1-1:c', 'remember', { kind: 'fact', body: 'x' }, early);
  } finally { await env.cleanup(); }
});

test('a start that fails: the message goes to the lead', async () => {
  const { env, cwd } = await finishedWorker();
  try {
    const launch = env.launcher.launch.bind(env.launcher);
    env.launcher.launch = async (spec) => { if (spec.identity === 'w1') throw new Error('systemd-run failed (test)'); return launch(spec); };
    write(env, 'm1');
    await wentToLead(env, 'm1');
    assert.equal(existsSync(cwd), false);
  } finally { await env.cleanup(); }
});

const BUSY = {
  cpu: (env: TestEnv) => { env.hq.scheduler.loadInfo = () => ({ load1: 23.3, cpus: 8 }); },
  memory: (env: TestEnv) => { env.hq.scheduler.memInfo = () => ({ totalMb: 23_000, availableMb: 300 }); },
};
const calm = (env: TestEnv) => {
  env.hq.scheduler.loadInfo = () => ({ load1: 0.5, cpus: 8 });
  env.hq.scheduler.memInfo = () => ({ totalMb: 23_000, availableMb: 19_000 });
};
const waiting = (env: TestEnv, id: string) => { const m = env.hq.mailbox.get(id)!; return [m.state, m.waiting_on, m.forwarded]; };
const launches = (env: TestEnv) => env.launcher.launches.filter((l) => l.identity === 'w1').length;

for (const why of ['cpu', 'memory'] as const) {
  test(`the server is busy (${why}): his message goes to nobody until he chooses; he waits, and the worker gets it once`, async () => {
    const { env } = await finishedWorker();
    const { hq, clock } = env;
    try {
      BUSY[why](env);
      assert.deepEqual([finished(env).messages_to, finished(env).why], ['w1', null], 'the load does not change who it is for');
      write(env, 'm1');
      assert.deepEqual(waiting(env, 'm1'), ['queued', { busy: 'choose', lead: 'eli' }, null]);
      // Long after the 60 seconds that call a message stale.
      for (let i = 0; i < 4; i++) { clock.advance(env.cfg.timers.deliveryTimeoutMs + 1); await hq.mailbox.sweep(); }
      assert.deepEqual(waiting(env, 'm1'), ['queued', { busy: 'choose', lead: 'eli' }, null]);
      assert.equal(launches(env), 1);

      assert.equal(hq.mailbox.chooseBusy('m1', 'worker'), true);
      write(env, 'm2', 'ועוד');
      assert.deepEqual(waiting(env, 'm2'), ['queued', { busy: 'wait', lead: 'eli' }, null], 'what he adds waits without asking again');
      clock.advance(env.cfg.timers.deliveryTimeoutMs + 1);
      await hq.mailbox.sweep();
      assert.equal(launches(env), 1);

      calm(env);
      await hq.mailbox.sweep();
      const host = await read(env, 'm1', env.hq.shifts.current('w1')!.id);
      await until(() => hq.mailbox.get('m2')!.state === 'delivered', 3000, 'm2 delivered');
      assert.equal(hq.mailbox.chooseBusy('m1', 'lead'), false, 'it is on its way: too late to send it elsewhere');
      await hq.mailbox.sweep();
      assert.deepEqual(host.sent.map((m) => m.msgId), ['m1', 'm2']);
      assert.equal(launches(env), 2);
      assert.equal(hq.mailbox.get('m1-fwd'), undefined);
    } finally { await env.cleanup(); }
  });
}

test('the server is busy: he sends it to the lead, at once or after he chose to wait, and the other message goes on waiting', async () => {
  const { env } = await finishedWorker();
  const { hq } = env;
  try {
    BUSY.cpu(env);
    write(env, 'm1');
    write(env, 'm2', 'ועוד');
    assert.equal(hq.mailbox.chooseBusy('m1', 'lead'), true);
    await wentToLead(env, 'm1');
    assert.match(hq.mailbox.get('m1-fwd')!.body, /למה בחרת בזה\?/);
    assert.equal(hq.mailbox.chooseBusy('m1', 'lead'), false, 'a second tap sends nothing');
    hq.mailbox.chooseBusy('m2', 'worker');
    assert.deepEqual(waiting(env, 'm2'), ['queued', { busy: 'wait', lead: 'eli' }, null]);
    assert.equal(hq.mailbox.chooseBusy('m2', 'lead'), true);
    await wentToLead(env, 'm2');
    calm(env);
    await hq.mailbox.sweep();
    assert.equal(launches(env), 1);
  } finally { await env.cleanup(); }
});

test('room again before he chose: the worker he wrote to gets it, not the lead', async () => {
  const { env } = await finishedWorker();
  try {
    BUSY.memory(env);
    write(env, 'm1');
    calm(env);
    await env.hq.mailbox.sweep();
    await read(env, 'm1');
    assert.equal(env.hq.mailbox.get('m1')!.forwarded, null);
  } finally { await env.cleanup(); }
});

test('room again, and the worker does not come up: nothing goes to the lead by itself, he chooses again, and only his tap tries', async () => {
  const { env } = await finishedWorker();
  const { hq, clock } = env;
  try {
    BUSY.cpu(env);
    write(env, 'm1');
    write(env, 'm2', 'ועוד');
    hq.mailbox.chooseBusy('m1', 'worker');
    const launch = env.launcher.launch.bind(env.launcher);
    let tries = 0;
    env.launcher.launch = async (spec) => { if (spec.identity === 'w1') { tries++; throw new Error('systemd-run failed (test)'); } return launch(spec); };
    calm(env);
    for (let i = 0; i < 4; i++) { await hq.mailbox.sweep(); clock.advance(env.cfg.timers.deliveryTimeoutMs + 1); }
    for (const id of ['m1', 'm2']) assert.deepEqual(waiting(env, id), ['queued', { busy: 'failed', lead: 'eli' }, null]);
    assert.equal(tries, 2, 'once for each message, not on every sweep');

    env.launcher.launch = launch;
    assert.equal(hq.mailbox.chooseBusy('m2', 'lead'), true);
    await wentToLead(env, 'm2');
    assert.equal(hq.mailbox.chooseBusy('m1', 'worker'), true);
    await until(() => !!hq.shifts.current('w1'), 3000, 'the tap tries at once');
    const host = await read(env, 'm1', hq.shifts.current('w1')!.id);
    assert.deepEqual(host.sent.map((m) => m.msgId), ['m1']);
  } finally { await env.cleanup(); }
});

test('room again and the worker comes up but never answers the line: he chooses again', async () => {
  const { env } = await finishedWorker();
  const { hq, clock } = env;
  try {
    BUSY.cpu(env);
    write(env, 'm1');
    calm(env);
    env.launcher.mode = 'mute' as typeof env.launcher.mode;
    await hq.mailbox.sweep();
    for (const again of [true, false]) {
      await until(() => hq.shifts.current('w1')?.state === 'live', 3000, 'up');
      clock.advance(env.cfg.timers.deliveryTimeoutMs + 1);
      await hq.mailbox.sweep();
      assert.deepEqual(waiting(env, 'm1'), ['queued', { busy: 'failed', lead: 'eli' }, null]);
      assert.equal(hq.shifts.current('w1'), undefined);
      if (again) hq.mailbox.chooseBusy('m1', 'worker');
    }
  } finally { await env.cleanup(); }
});

test('room again with several finished workers waited for: one comes up per sweep', async () => {
  const { env } = await finishedWorker();
  const { hq } = env;
  try {
    for (const id of ['w2', 'w3']) {
      ensureRuntimeIdentity(hq.store, { id, name: id, title: 'Developer', project: 'agent-company', reports_to: 'eli' });
      const t = hq.scheduler.addTask({ title: id, state: 'running', identity: id, labels: ['opened-by:eli'] });
      const cwd = join(env.dir, 'worktrees', id);
      mkdirSync(cwd, { recursive: true });
      await hq.shifts.request(id, { reason: 'task', taskId: t.id, cwd });
      await until(() => hq.shifts.get(`${id}-1`)!.state === 'live', 3000, 'live');
      env.launcher.hosts.get(`${id}-1`)!.event(result(10_000, 70_000, 80_000));
      await until(() => hq.shifts.get(`${id}-1`)!.context_tokens === 80_000, 3000, 'turn recorded');
      hq.scheduler.setTaskState(t.id, 'done');
      await hq.shifts.stop(`${id}-1`, 'task_done');
    }
    BUSY.cpu(env);
    for (const id of ['w1', 'w2', 'w3']) hq.mailbox.tell({ msg_id: `to-${id}`, from: 'owner', to: id, body: 'שאלה', chat: true });
    calm(env);
    const up = () => ['w1', 'w2', 'w3'].filter((id) => hq.shifts.current(id));
    await hq.mailbox.sweep();
    assert.deepEqual(up(), ['w1']);
    await hq.mailbox.sweep();
    assert.deepEqual(up(), ['w1', 'w2']);
  } finally { await env.cleanup(); }
});

test('hq restarts while it waits: the message and his choice are still there, and it is delivered once', async () => {
  const { env } = await finishedWorker();
  try {
    BUSY.cpu(env);
    write(env, 'm1');
    write(env, 'm2', 'ועוד');
    env.hq.mailbox.chooseBusy('m1', 'worker');
    await env.hq.stop();
    env.hq = new Hq(env.cfg, { launcher: env.launcher, now: env.clock.now, tabBrowser: new FakeTabBrowser() });
    calm(env);
    BUSY.cpu(env);
    await env.hq.start({ listen: false, timers: false });
    env.clock.advance(10 * env.cfg.timers.deliveryTimeoutMs);
    await env.hq.mailbox.sweep();
    assert.deepEqual(waiting(env, 'm1'), ['queued', { busy: 'wait', lead: 'eli' }, null]);
    assert.deepEqual(waiting(env, 'm2'), ['queued', { busy: 'choose', lead: 'eli' }, null]);
    calm(env);
    await env.hq.mailbox.sweep();
    const host = await read(env, 'm1', env.hq.shifts.current('w1')!.id);
    await env.hq.mailbox.sweep();
    await until(() => env.hq.mailbox.get('m2')!.state === 'delivered', 3000, 'm2 delivered');
    assert.deepEqual(host.sent.map((m) => m.msgId), ['m1', 'm2']);
  } finally { await env.cleanup(); }
});

test('the server is busy and the worker cannot answer at all: the lead gets it at once, and the board says why', async () => {
  const { env } = await finishedWorker();
  try {
    BUSY.cpu(env);
    env.hq.store.db.prepare(`UPDATE shifts SET account = 'codex' WHERE identity = 'w1'`).run();
    assert.deepEqual([finished(env).messages_to, finished(env).why], ['eli', 'codex']);
    write(env, 'm1');
    await wentToLead(env, 'm1');
    env.hq.store.db.prepare(`UPDATE shifts SET account = NULL, machine = 'other' WHERE identity = 'w1'`).run();
    assert.equal(finished(env).why, 'other_machine');
  } finally { await env.cleanup(); }
});

test('the choice over the API: only his device, and a message that is not waiting is refused', async () => {
  const { env } = await finishedWorker({ listen: true });
  const { hq } = env;
  try {
    const device = pairDevice(hq), admin = readFileSync(join(env.cfg.stateDir, 'api-token'), 'utf8').trim();
    const post = async (id: string, to: string, token = device) => (await fetch(`http://127.0.0.1:${hq.port}/api/messages/${id}/busy`,
      { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ to }) })).status;
    BUSY.cpu(env);
    write(env, 'm1');
    assert.equal(await post('m1', 'lead', admin), 403);
    assert.equal(await post('m1', 'someone'), 400);
    assert.equal(await post('nope', 'lead'), 404);
    assert.equal(await post('m1', 'worker'), 200);
    assert.deepEqual(waiting(env, 'm1')[1], { busy: 'wait', lead: 'eli' });
    assert.equal(await post('m1', 'lead'), 200);
    assert.equal(await post('m1', 'lead'), 409);
    await wentToLead(env, 'm1');
  } finally { await env.cleanup(); }
});

test('it breaks off before it answered: a dead process or a turn that failed passes on what he wrote', async () => {
  for (const how of ['exit', 'error'] as const) {
    const { env } = await finishedWorker();
    try {
      write(env, 'm1');
      const host = await read(env, 'm1');
      if (how === 'exit') {
        host.push({ t: 'lifecycle', ts: host.iso(), state: 'exited', exitCode: 1 } as Parameters<typeof host.push>[0]);
        await host.close();
      } else host.event({ kind: 'result', subtype: 'success', isError: true, text: 'API Error: usage limit reached' } as EngineEvent);
      await wentToLead(env, 'm1');
      assert.equal(env.hq.mailbox.get('m1-reply'), undefined, how);
    } finally { await env.cleanup(); }
  }
});

test('a session Claude Code refuses to resume: the message goes to the lead, and the next one is answered from the summary', async () => {
  const { env } = await finishedWorker();
  try {
    env.launcher.mode = 'mute' as typeof env.launcher.mode;
    write(env, 'm1');
    await until(() => env.launcher.launches.length === 2 && env.hq.shifts.current('w1')?.state === 'live', 3000, 'up');
    const host = env.launcher.hosts.get('w1-1')!;
    host.push({ t: 'lifecycle', ts: host.iso(), state: 'exited', exitCode: 1, note: 'No conversation found with session ID: x' } as Parameters<typeof host.push>[0]);
    await host.close();
    await wentToLead(env, 'm1');
    assert.equal(env.hq.shifts.get('w1-1')!.end_reason, 'resume_rejected');
    assert.deepEqual([finished(env).messages_to, finished(env).cache], ['w1', null]);
    env.launcher.mode = 'echo';
    write(env, 'm2');
    await read(env, 'm2', 'w1-2');
    assert.equal(env.launcher.launches[2]!.resume, false);
  } finally { await env.cleanup(); }
});

test('a turn cut off with no live error (hq was down, or the watchdog interrupted it): what it read still goes to the lead', async () => {
  const { env } = await finishedWorker();
  const { hq, clock } = env;
  try {
    write(env, 'm1');
    const host = await read(env, 'm1');
    host.event({ kind: 'result', subtype: 'error_during_execution', isError: true, interrupted: true } as EngineEvent);
    const results = () => hq.store.eventsAfter(0, 5000).filter((e) => e.type === 'engine.result').length;
    await until(() => results() === 2, 3000, 'turn over');
    assert.equal(hq.mailbox.get('m1')!.state, 'seen');
    clock.advance(env.cfg.timers.chatRestMs + 1);
    await hq.shifts.pingAll();
    await hq.watchdog.sweep();
    await wentToLead(env, 'm1');
    assert.equal(hq.shifts.get('w1-1')!.end_reason, 'task_done');
  } finally { await env.cleanup(); }
});

test('he stopped the answer himself: nothing goes to the lead, and a message that came in behind it is still answered', async () => {
  for (const how of ['stop', 'interrupt'] as const) {
    const { env } = await finishedWorker({ listen: true });
    const { hq } = env;
    try {
      const token = readFileSync(join(env.cfg.stateDir, 'api-token'), 'utf8').trim();
      write(env, 'm1');
      await read(env, 'm1');
      if (how === 'interrupt') {
        const interrupt = hq.shifts.interrupt.bind(hq.shifts);
        hq.shifts.interrupt = async (id) => { await interrupt(id); write(env, 'm2', 'ועוד'); await read(env, 'm2'); };
      }
      const r = await fetch(`http://127.0.0.1:${hq.port}/api/shifts/w1-1/${how}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
      assert.equal(r.status, 200);
      assert.equal(hq.mailbox.get('m1')!.state, 'handled', how);
      assert.equal(hq.mailbox.get('m1')!.forwarded, null);
      if (how === 'interrupt') assert.equal(hq.mailbox.get('m2')!.state, 'seen');
    } finally { await env.cleanup(); }
  }
});

test('a failed turn with another message behind it: both go to the lead, and the session is stopped before it answers one', async () => {
  const { env } = await finishedWorker();
  const { hq } = env;
  try {
    write(env, 'm1');
    const host = await read(env, 'm1');
    write(env, 'm2', 'ועוד שאלה');
    await until(() => hq.mailbox.get('m2')!.state === 'delivered', 3000, 'm2 delivered');
    host.unread.push('m2');
    let up: boolean | null = null;
    hq.store.onEvent((e) => { if (e.type === 'message.new' && (e.data as { id: string }).id === 'm2-fwd') up = !!hq.shifts.current('w1'); });
    host.event({ kind: 'result', subtype: 'success', isError: true, text: 'API Error' } as EngineEvent);
    await wentToLead(env, 'm1');
    await wentToLead(env, 'm2');
    assert.equal(up, false, 'passed on only once it is down');
  } finally { await env.cleanup(); }
});

test('the conversation is not counted as the work of the task', async () => {
  const { env } = await finishedWorker();
  const { hq, clock } = env;
  try {
    hq.store.db.prepare(`UPDATE tasks SET permission_mode = 'auto', started_at = ? WHERE identity = 'w1'`).run(clock.now() - 1000);
    const before = modeStats(hq.store);
    assert.equal(before.find((m) => m.mode === 'auto')!.cache_creation_input_tokens, 70_000);
    clock.advance(24 * HOUR);
    write(env, 'm1');
    const host = await read(env, 'm1', 'w1-2');
    host.event({ kind: 'text', text: 'כן', messageId: 'msg_1' } as EngineEvent);
    host.event(result(10_000, 70_300, 80_300));
    await until(() => !!hq.mailbox.get('m1-reply'), 3000, 'answered');
    assert.deepEqual(modeStats(hq.store), before);
  } finally { await env.cleanup(); }
});

/** A task worker with its shift up, after a turn (80k of context) that ends when the test says so. */
async function workingWorker(graceMs: number) {
  const env = await makeEnv();
  const { hq, launcher, cfg } = env;
  cfg.timers.handoffGraceMs = graceMs;
  hq.store.setToggle('scheduler', false);
  ensureRuntimeIdentity(hq.store, { id: 'w1', name: 'w1', title: 'Developer', project: 'agent-company', reports_to: 'eli' });
  const task = hq.scheduler.addTask({ title: 'Task of w1', state: 'running', identity: 'w1' });
  await hq.shifts.request('w1', { reason: 'task', taskId: task.id, cwd: env.dir });
  await until(() => hq.shifts.get('w1-1')!.state === 'live', 3000, 'live');
  launcher.hosts.get('w1-1')!.event(result(10_000, 70_000, 80_000));
  await until(() => hq.shifts.get('w1-1')!.context_tokens === 80_000, 3000, 'turn recorded');
  const op = (id: string, name: string, args: unknown) => hq.ingest.op({ v: 1, id, ts: new Date(env.clock.now()).toISOString(), identity: 'w1', shift: 'w1-1', op: name, args });
  return { env, task, op, state: () => hq.scheduler.task(task.id)!.state, asked: () => hq.mailbox.get('w1-1:done-handoff') };
}

test('it closes with no handoff: hq asks for one while the conversation is warm, and the task closes after it by itself', async () => {
  const { env, op, state, asked } = await workingWorker(60_000);
  try {
    op('w1-1:done', 'status', { state: 'done', summary: 'x' });
    await until(() => asked()?.state === 'delivered', 3000, 'asked');
    assert.match(asked()!.body, /`rejected`[^]*no `status` again/);
    assert.equal(state(), 'running');
    op('w1-1:h', 'handoff', HANDOFF);
    await until(() => state() === 'done', 3000, 'closed');
    assert.equal(env.hq.shifts.get('w1-1')!.end_reason, 'task_done');
  } finally { await env.cleanup(); }
});

test('a handoff that never comes does not hold the task, nor does a shift that dies; one already written is not asked for again', async () => {
  const late = await workingWorker(50);
  try {
    late.op('w1-1:done', 'status', { state: 'done' });
    await until(() => late.state() === 'done', 3000, 'closed after the grace');
    assert.ok(late.asked());
    assert.ok(late.env.hq.store.eventsAfter(0, 5000).some((e) => e.type === 'task.no_handoff'));
  } finally { await late.env.cleanup(); }

  const dead = await workingWorker(60_000);
  try {
    dead.op('w1-1:done', 'status', { state: 'done' });
    await until(() => dead.asked()?.state === 'delivered', 3000, 'asked');
    await dead.env.hq.shifts.stop('w1-1', 'owner_stop');
    await until(() => dead.state() === 'done', 3000, 'closed when the shift ended');
  } finally { await dead.env.cleanup(); }

  const written = await workingWorker(60_000);
  try {
    written.op('w1-1:h', 'handoff', HANDOFF);
    written.op('w1-1:done', 'status', { state: 'done' });
    await until(() => written.state() === 'done', 3000, 'closed');
    assert.equal(written.asked(), undefined);
  } finally { await written.env.cleanup(); }
});
