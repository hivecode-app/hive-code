// A conversation with a finished task worker: his message brings its last session up to talk only, and whatever stops it
// from answering passes the message to its team lead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectSlug } from '@company/adapter';
import { shiftDir, statePaths, type EngineEvent } from '@company/shared';
import { ensureRuntimeIdentity } from '../src/org.ts';
import { hostArgs } from '../src/shifts.ts';
import { modeStats } from '../src/permission-mode.ts';
import { makeEnv, until, type TestEnv } from './helpers.ts';

const HOUR = 60 * 60_000;
const result = (read: number, write: number, ctx: number) => ({ kind: 'result', subtype: 'success', isError: false, durationMs: 5_000, usage: {
  input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 50,
  iterations: [{ input_tokens: 2, output_tokens: 50, cache_read_input_tokens: ctx - 1052, cache_creation_input_tokens: 1000, type: 'message' }],
} }) as unknown as EngineEvent;

/** `w1`, a task worker eli opened, that ran one turn (80k of context) and finished; its worktree is gone. */
async function finishedWorker(opts: { transcript?: boolean } = {}) {
  const env = await makeEnv();
  const { hq, launcher, cfg } = env;
  hq.store.setToggle('scheduler', false);
  ensureRuntimeIdentity(hq.store, { id: 'w1', name: 'w1', title: 'Developer', project: 'agent-company', reports_to: 'eli' });
  const task = hq.scheduler.addTask({ title: 'Task of w1', state: 'running', identity: 'w1', labels: ['opened-by:eli'] });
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
  if (opts.transcript !== false) { mkdirSync(dirname(transcript), { recursive: true }); writeFileSync(transcript, '{}\n'); }
  hq.scheduler.setTaskState(task.id, 'done');
  await hq.shifts.stop('w1-1', 'task_done');
  rmSync(cwd, { recursive: true });
  return { env, cwd, dir, transcript };
}

const write = (env: TestEnv, id: string, body = 'למה בחרת בזה?') => env.hq.mailbox.tell({ msg_id: id, from: 'owner', to: 'w1', body, chat: true });
const finished = (env: TestEnv) => env.hq.board().find((b) => b.id === 'w1')!.finished!;
async function read(env: TestEnv, id: string) {
  await until(() => env.hq.mailbox.get(id)!.state === 'delivered', 3000, `${id} delivered`);
  const host = env.launcher.hosts.get('w1-1')!;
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
    assert.deepEqual(finished(env).cache, { tokens: 80_000, until: clock.now() + HOUR });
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

test('after the cache expired: the size is known before he sends, and the answer says it was loaded again', async () => {
  const { env } = await finishedWorker();
  const { hq, clock } = env;
  try {
    clock.advance(2 * HOUR);
    assert.ok(finished(env).cache!.until < clock.now());
    write(env, 'm1');
    const host = await read(env, 'm1');
    host.event({ kind: 'text', text: 'כי זה היה קצר יותר', messageId: 'msg_1' } as EngineEvent);
    host.event(result(10_000, 70_300, 80_300));
    await until(() => !!hq.mailbox.get('m1-reply'), 3000, 'answered');
    assert.deepEqual(hq.mailbox.get('m1-reply')!.cache_miss, { reason: 'idle', tokens: 70_300 });
    assert.equal(finished(env).cache!.until, clock.now() + HOUR, 'warm again');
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

test('no transcript, a loaded machine, a start that fails: the message goes to the lead, and no session is started for nothing', async () => {
  const gone = await finishedWorker({ transcript: false });
  try {
    assert.equal(finished(gone.env).messages_to, 'eli');
    assert.equal(finished(gone.env).cache, null);
    write(gone.env, 'm1');
    await wentToLead(gone.env, 'm1');
    assert.equal(gone.env.launcher.launches.filter((l) => l.identity === 'w1').length, 1);
  } finally { await gone.env.cleanup(); }

  const { env, cwd } = await finishedWorker();
  try {
    env.hq.scheduler.loadInfo = () => ({ load1: 100, cpus: 8 });
    assert.equal(finished(env).messages_to, 'eli');
    write(env, 'm1');
    await wentToLead(env, 'm1');
    assert.equal(env.launcher.launches.filter((l) => l.identity === 'w1').length, 1);

    env.hq.scheduler.loadInfo = () => ({ load1: 0.5, cpus: 8 });
    const launch = env.launcher.launch.bind(env.launcher);
    env.launcher.launch = async (spec) => { if (spec.identity === 'w1') throw new Error('systemd-run failed (test)'); return launch(spec); };
    write(env, 'm2');
    await wentToLead(env, 'm2');
    assert.equal(existsSync(cwd), false);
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

test('a session Claude Code refuses to resume: the message goes to the lead, and so does the next one', async () => {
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
    assert.equal(finished(env).messages_to, 'eli');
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

test('he stopped the answer himself: nothing goes to the lead', async () => {
  const { env } = await finishedWorker();
  const { hq } = env;
  try {
    write(env, 'm1');
    await read(env, 'm1');
    hq.mailbox.chatStopped('w1-1');
    await hq.shifts.stop('w1-1', 'owner_stop');
    assert.equal(hq.mailbox.get('m1')!.state, 'handled');
    assert.equal(hq.mailbox.get('m1')!.forwarded, null);
  } finally { await env.cleanup(); }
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
    const host = await read(env, 'm1');
    host.event({ kind: 'text', text: 'כן', messageId: 'msg_1' } as EngineEvent);
    host.event(result(10_000, 70_300, 80_300));
    await until(() => !!hq.mailbox.get('m1-reply'), 3000, 'answered');
    assert.deepEqual(modeStats(hq.store), before);
  } finally { await env.cleanup(); }
});
