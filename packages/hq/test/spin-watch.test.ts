import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EngineEvent } from '@company/shared';
import { makeEnv, until, ORG_YAML, type TestEnv } from './helpers.ts';
import { FALLS, isWaiting, REPEATS, RepeatCounter } from '../src/spin-watch.ts';

const ORG = ORG_YAML.replace('- {id: prod-probes,', '- {id: spin-watch, what: x, enabled: true}\n      - {id: prod-probes,');

async function started(env: TestEnv): Promise<{ id: number; worker: string }> {
  const { id } = env.hq.scheduler.addTask({ title: 'משימה', project: 'agent-company' });
  await up(env, id);
  return { id, worker: env.hq.scheduler.task(id)!.identity! };
}
/** Its shift is up and took the brief. */
async function up(env: TestEnv, id: number): Promise<void> {
  const { hq } = env;
  await hq.scheduler.fill();
  await until(() => {
    const t = hq.scheduler.task(id)!, s = t.identity ? hq.shifts.current(t.identity) : undefined;
    const brief = s && hq.mailbox.get(`task-${id}-${s.id}-${s.started_at}`);
    return t.state === 'running' && s?.state === 'live' && !!brief && brief.state !== 'queued';
  }, 3000, 'the task runs');
}
function fall(env: TestEnv, worker: string, reason = 'crash: process gone'): void {
  env.hq.shifts.markEnded(env.hq.shifts.current(worker)!.id, 'dead', reason);
  env.clock.advance(60 * 60_000);
}
const told = (env: TestEnv) => env.hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'spin-%' ORDER BY created_at`).all() as { to_identity: string; body: string }[];
const labels = (env: TestEnv, id: number) => JSON.parse(env.hq.scheduler.task(id)!.labels) as string[];

test('a started task whose shift fell 3 times in a row is not started again; its lead hears once, and a message of the lead starts it', async () => {
  const env = await makeEnv({ org: ORG });
  try {
    const { hq } = env;
    const { id, worker } = await started(env);
    for (let n = 1; n < FALLS; n++) { fall(env, worker); assert.deepEqual(told(env), []); await up(env, id); }
    fall(env, worker, 'unresponsive');
    const [m, ...more] = told(env);
    assert.deepEqual(more, []);
    assert.equal(m!.to_identity, 'ac-ceo');
    assert.match(m!.body, /נפלה 3 פעמים ברצף\. הסיבה האחרונה: Claude הפסיק להגיב/);
    assert.ok(labels(env, id).includes('needs-decision'));

    // Neither the queue nor a message of someone else brings it up.
    await hq.scheduler.fill();
    hq.mailbox.tell({ msg_id: 'other', from: 'amit', to: worker, body: 'מה המצב?' });
    hq.mailbox.tell({ msg_id: 'sys', from: 'hq', to: worker, kind: 'system', body: 'תזכורת' });
    await hq.mailbox.sweep();
    assert.equal(hq.shifts.current(worker), undefined);
    assert.equal(hq.mailbox.get('other')!.state, 'queued');

    hq.mailbox.tell({ msg_id: 'go', from: 'ac-ceo', to: worker, body: 'תנסה בלי הדפדפן' });
    await up(env, id);
    await until(() => ['go', 'other'].every((x) => hq.mailbox.get(x)!.state !== 'queued'), 3000, 'the messages arrive');
    assert.ok(!labels(env, id).includes('needs-decision'));
    fall(env, worker);
    assert.equal(told(env).length, 1, 'the count starts over');
    assert.ok(!labels(env, id).includes('needs-decision'));
  } finally { await env.cleanup(); }
});

test('a normal rest, an end hq chose and a server restart are not falls in a row', async () => {
  const env = await makeEnv({ org: ORG });
  try {
    const { id, worker } = await started(env);
    for (const reason of ['crash', 'crash', 'host_gone', 'owner_stop', 'rotation', 'launch_failed']) { fall(env, worker, reason); await up(env, id); }
    fall(env, worker, 'rest');
    assert.equal(env.hq.scheduler.task(id)!.state, 'resting');
    env.hq.scheduler.setTaskState(id, 'queued');
    await up(env, id);
    fall(env, worker);
    assert.deepEqual(told(env), []);
  } finally { await env.cleanup(); }
});

test('a node that cannot be reached is not a fall; the same end on this machine is', async () => {
  for (const node of [true, false]) {
    const env = await makeEnv({ org: ORG });
    try {
      const { id, worker } = await started(env);
      for (let n = 1; n <= FALLS; n++) {
        if (n > 1) await up(env, id);
        if (node) env.hq.shifts.setFields(env.hq.shifts.current(worker)!.id, { machine: 'laptop' });
        fall(env, worker, 'crash: host unreachable');
        env.hq.shifts.setFields(`${worker}-1`, { machine: 'local' });
      }
      assert.equal(told(env).length, node ? 0 : 1);
    } finally { await env.cleanup(); }
  }
});

test('a standing worker does not come back to its parked task on a note, a message of someone else or one already queued', async () => {
  const env = await makeEnv({ org: ORG });
  try {
    const { hq } = env;
    const { id } = hq.scheduler.addTask({ title: 'משימה', project: 'agent-company', identity: 'amit' });
    for (let n = 1; n <= FALLS; n++) {
      await up(env, id);
      if (n === FALLS) hq.store.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, kind, body, priority, state, created_at)
        VALUES ('old', 'rotem', 'amit', 'tell', 'x', 'next', 'queued', ?)`).run(hq.store.now());
      fall(env, 'amit');
    }
    assert.equal(told(env).length, 1);
    hq.mailbox.tell({ msg_id: 'sys', from: 'hq', to: 'amit', kind: 'system', body: 'תזכורת' });
    hq.mailbox.tell({ msg_id: 'peer', from: 'rotem', to: 'amit', body: 'מה המצב?' });
    await hq.mailbox.sweep();
    await hq.scheduler.fill();
    assert.equal(hq.shifts.current('amit'), undefined);
    assert.ok(labels(env, id).includes('needs-decision'));
    hq.mailbox.tell({ msg_id: 'go', from: 'ac-ceo', to: 'amit', body: 'להמשיך' });
    await up(env, id);
    await until(() => ['go', 'old', 'peer', 'sys'].every((x) => hq.mailbox.get(x)!.state !== 'queued'), 3000, 'the messages arrive');
    assert.ok(!labels(env, id).includes('needs-decision'));
  } finally { await env.cleanup(); }
});

test('a standing worker with a parked task: messages reach it on its other task, and closing the parked one asks for a handoff', async () => {
  const env = await makeEnv({ org: ORG });
  try {
    const { hq } = env;
    const park = async (id: number) => { for (let n = 1; n <= FALLS; n++) { await up(env, id); fall(env, 'amit'); } };
    const a = hq.scheduler.addTask({ title: 'א', project: 'agent-company', identity: 'amit' });
    await park(a.id);
    const b = hq.scheduler.addTask({ title: 'ב', project: 'agent-company', identity: 'amit' });
    await up(env, b.id);
    fall(env, 'amit', 'rest');
    hq.mailbox.tell({ msg_id: 'on-b', from: 'rotem', to: 'amit', body: 'שאלה על ב' });
    await until(() => hq.mailbox.get('on-b')!.state !== 'queued', 3000, 'the message arrives');
    assert.ok(labels(env, a.id).includes('needs-decision'));
    hq.scheduler.setTaskState(b.id, 'done');
    await hq.shifts.stop(hq.shifts.current('amit')!.id, 'task_done');

    // With a worktree it is `interrupted`, the state close_team asks a handoff in.
    hq.store.db.prepare(`UPDATE tasks SET state = 'interrupted' WHERE id = ?`).run(a.id);
    assert.equal(hq.scheduler.closeWithHandoff(a.id, 'ac-ceo', undefined), true);
    await until(() => hq.mailbox.get(`task-${a.id}-closing`)!.state !== 'queued', 3000, 'the handoff request arrives');
  } finally { await env.cleanup(); }
});

test('off, or not in org.yaml: a task that falls keeps being started', async () => {
  for (const off of [true, false]) {
    const env = await makeEnv(off ? { org: ORG } : {});
    try {
      if (off) env.hq.store.setToggle(env.hq.store.toggles().find((t) => t.key.endsWith('/spin-watch'))!.key, false);
      const { id, worker } = await started(env);
      for (let n = 0; n <= FALLS; n++) { fall(env, worker); await up(env, id); }
      assert.deepEqual(told(env), []);
    } finally { await env.cleanup(); }
  }
});

let seq = 0;
function call(name: string, input: unknown, preview: string, isError = false): EngineEvent[] {
  const toolUseId = `t${++seq}`;
  return [{ kind: 'tool_use', toolUseId, name, input }, { kind: 'tool_result', toolUseId, isError, preview }] as EngineEvent[];
}

test('the same action with the same result 4 times: the lead hears once, and the worker goes on', async () => {
  const env = await makeEnv({ org: ORG });
  try {
    const { hq } = env;
    const { worker } = await started(env);
    const shift = hq.shifts.current(worker)!.id;
    const say = (n: number) => { for (let i = 0; i < n; i++) for (const ev of call('Bash', { command: 'git push --token=s3cret', description: i % 2 ? 'דוחף את הענף' : 'מעלה' }, 'rejected', true)) hq.store.emit(`engine.${ev.kind}`, worker, { shift, seq: 0, ev }); };
    hq.shifts.setFields(shift, { bg_tasks: '["a"]' });
    say(REPEATS * 2 - 1);
    assert.deepEqual(told(env), [], 'its background work still runs');
    hq.shifts.setFields(shift, { bg_tasks: '[]' });
    say(REPEATS - 1);
    assert.deepEqual(told(env), [], 'what it did while it waited does not count');
    say(2);
    const [m, ...more] = told(env);
    assert.deepEqual(more, []);
    assert.equal(m!.to_identity, 'ac-ceo');
    assert.match(m!.body, /חוזר על אותה פעולה: `git` \(מעלה\), 4 פעמים ברצף/);
    assert.ok(!m!.body.includes('s3cret'));
    assert.equal(hq.shifts.current(worker)?.id, shift);
  } finally { await env.cleanup(); }
});

test('what is a repeat: an equal action and result in a row, not waiting', () => {
  const run = (evs: EngineEvent[]) => { const c = new RepeatCounter(); return evs.map((e) => c.add(e)).filter(Boolean).length; };
  const same = (n: number) => Array.from({ length: n }, () => call('Read', { file_path: '/a' }, 'x')).flat();
  assert.equal(run(same(REPEATS - 1)), 0);
  assert.equal(run(same(REPEATS)), 1);
  assert.equal(run([...same(3), ...call('Edit', { file_path: '/a' }, 'ok'), ...same(3)]), 0, 'another action between');
  assert.equal(run([...same(3), { kind: 'user_echo' } as EngineEvent, ...same(3)]), 0, 'a new message between');
  assert.equal(run([1, 2, 3, 4].flatMap((i) => call('Bash', { command: 'git status' }, `${i}`))), 0, 'another result');
  assert.equal(run([1, 2, 3, 4].flatMap(() => call('Read', { file_path: '/a.png' }, ''))), 0, 'an image: not known');
  for (const command of ['sleep 30; cat log', 'gh pr checks 65', 'gh pr list', 'npx playwright test', './gradlew test', 'gh run view 1', 'npm test -- a.test.ts', 'node --test x.ts', 'company-run --lease 3 -- make', 'until test -f x; do sleep 5; done', 'cd packages/app && flutter test']) assert.ok(isWaiting('Bash', { command }), command);
  for (const name of ['mcp__company__reserve', 'TaskOutput', 'Monitor']) assert.ok(isWaiting(name, {}), name);
  for (const command of ['git push', 'cat test/a.ts', 'npm ci', 'echo please wait']) assert.ok(!isWaiting('Bash', { command }), command);
});
