// The worker's step list per task (task-steps.ts): what the API and the live update say, over restarts and conversations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StepsChange } from '@company/shared';
import { makeEnv, until } from './helpers.ts';
import { hostArgs } from '../src/shifts.ts';
import { TaskCatalog } from '../src/task-product.ts';
import { tasksSteps } from '../src/task-steps.ts';

const CHARTER = '---\nproject: agent-company\nstatus: active\n---\n';

async function running() {
  const e = await makeEnv({ projects: { 'agent-company': CHARTER } });
  const t = e.hq.scheduler.addTask({ title: 'משימה', body: 'b', project: 'agent-company', labels: ['opened-by:yoav'] });
  await e.hq.scheduler.fill();
  const id = `agent-company-t${t.id}`;
  const live = async () => {
    await until(() => e.hq.shifts.current(id)?.state === 'live');
    const shift = e.hq.shifts.current(id)!;
    const host = e.launcher.hosts.get(shift.id)!;
    const say = async (...changes: StepsChange[]) => {
      for (const change of changes) host.event({ kind: 'steps', change });
      await until(() => e.hq.shifts.get(shift.id)!.host_seq >= host.disk.log.at(-1)!.seq);
    };
    return { shift, say };
  };
  await until(() => !!e.hq.shifts.current(id));
  const steps = () => (tasksSteps(e.hq.store, [t.id]).get(t.id) ?? []).map((s) => `${s.state} ${s.title}`);
  const launch = () => e.launcher.launches.filter((l) => l.identity === id).at(-1)!;
  return { ...e, t, id, live, steps, launch };
}

test('Claude Code: the steps are in the task, in order, and every change is a live update', async () => {
  const e = await running();
  try {
    const { say } = await e.live();
    const item = async () => (await new TaskCatalog(e.hq).item(e.hq.scheduler.task(e.t.id)!)).steps;
    assert.deepEqual(await item(), [], 'no list: empty, not an error');
    await say({ op: 'add', id: '1', title: 'להבין', active: 'מבין' }, { op: 'add', id: '2', title: 'לבנות' }, { op: 'add', id: '3', title: 'לבדוק' },
      { op: 'change', id: '1', state: 'done' }, { op: 'change', id: '2', state: 'active', title: 'לבנות את השרת' }, { op: 'drop', id: '3' }, { op: 'change', id: '9', state: 'done' });
    const want = [{ title: 'להבין', active: 'מבין', state: 'done' }, { title: 'לבנות את השרת', active: null, state: 'active' }];
    assert.deepEqual(await item(), want);
    assert.deepEqual((await new TaskCatalog(e.hq).list()).pipeline.find((x) => x.id === e.t.id)!.steps, want);
    const events = e.hq.store.db.prepare(`SELECT identity, data FROM events WHERE type = 'task.steps' ORDER BY seq`).all() as { identity: string; data: string }[];
    assert.equal(events.length, 6, 'a change of an unknown step says nothing');
    assert.equal(events.at(-1)!.identity, e.id);
    assert.deepEqual(JSON.parse(events.at(-1)!.data), { id: e.t.id, steps: want });
  } finally { await e.cleanup(); }
});

test('Codex: every plan is the whole list', async () => {
  const e = await running();
  try {
    const { say } = await e.live();
    await say({ op: 'set', steps: [{ title: 'א', state: 'active' }, { title: 'ב', state: 'pending' }] });
    await say({ op: 'set', steps: [{ title: 'א', state: 'done' }, { title: 'ג', state: 'active' }] });
    assert.deepEqual(e.steps(), ['done א', 'active ג']);
  } finally { await e.cleanup(); }
});

test('a rest, a compaction and a resume keep the list, and the same steps go on', async () => {
  const e = await running();
  try {
    const one = await e.live();
    await one.say({ op: 'add', id: '1', title: 'א' }, { op: 'add', id: '2', title: 'ב' }, { op: 'change', id: '1', state: 'active' });
    e.launcher.hosts.get(one.shift.id)!.event({ kind: 'compact', trigger: 'auto', postTokens: 10 });
    await e.hq.shifts.stop(one.shift.id, 'rest');
    await e.hq.shifts.request(e.id, { reason: 'message' });
    assert.equal(e.launch().resume, true);
    assert.equal(hostArgs(e.launch(), '/s').steps, true);
    const two = await e.live();
    assert.deepEqual(e.steps(), ['active א', 'pending ב']);
    await two.say({ op: 'change', id: '1', state: 'done' });
    assert.deepEqual(e.steps(), ['done א', 'pending ב']);
    // The whole log again, as after a restart of hq that lost its place: nothing doubles and nothing goes back.
    for (const c of [{ op: 'add', id: '1', title: 'א' }, { op: 'change', id: '1', state: 'done' }] as StepsChange[]) await two.say(c);
    assert.deepEqual(e.steps(), ['done א', 'pending ב']);
  } finally { await e.cleanup(); }
});

test('an agent that lost its list counts from 1 again: its new steps are not taken for the old ones', async () => {
  const e = await running();
  try {
    const { say } = await e.live();
    await say({ op: 'add', id: '1', title: 'א' }, { op: 'add', id: '2', title: 'ב' }, { op: 'add', id: '3', title: 'ג' },
      { op: 'change', id: '1', state: 'done' }, { op: 'change', id: '2', state: 'active' });
    await say({ op: 'add', id: '1', title: 'ב' }, { op: 'add', id: '2', title: 'ד' }, { op: 'change', id: '1', state: 'active' });
    assert.deepEqual(e.steps(), ['done א', 'active ב', 'pending ד']);
  } finally { await e.cleanup(); }
});

test('a new conversation: told what was left, its first step replaces what was open and keeps what is done', async () => {
  const e = await running();
  try {
    const one = await e.live();
    await one.say({ op: 'add', id: '1', title: 'א' }, { op: 'add', id: '2', title: 'ב' }, { op: 'change', id: '1', state: 'done' });
    await e.hq.shifts.stop(one.shift.id, 'rotation');
    await e.hq.shifts.request(e.id, { reason: 'manual', forceNew: true, taskId: e.t.id });
    const two = await e.live();
    assert.notEqual(two.shift.id, one.shift.id);
    assert.deepEqual(e.steps(), ['done א', 'pending ב'], 'until it writes its own');
    const prime = JSON.parse(readFileSync(join(e.cfg.stateDir, 'shifts', two.shift.id, 'prime.json'), 'utf8')) as { steps?: string };
    assert.match(prime.steps ?? '', /- pending: ב\n- done: א$/);
    await two.say({ op: 'add', id: '1', title: 'ג' }, { op: 'change', id: '1', state: 'active' });
    assert.deepEqual(e.steps(), ['done א', 'active ג'], 'id 1 is the new conversation\'s own');
  } finally { await e.cleanup(); }
});

test('only a worker with a task has a list: a lead without one neither gets the tools nor writes steps', async () => {
  const e = await running();
  try {
    const sent = e.hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = ? AND id LIKE 'task-%'`).all(e.id) as { body: string }[];
    assert.match(sent[0]!.body, /starts with your own step list/);
    assert.equal(hostArgs(e.launch(), '/s').steps, true);
    await e.hq.shifts.request('yoav', { reason: 'message' });
    const lead = e.launcher.launches.find((l) => l.identity === 'yoav')!;
    assert.equal(hostArgs(lead, '/s').steps, undefined);
  } finally { await e.cleanup(); }
});
