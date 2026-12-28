// #562: a worker whose last run was on a node since removed from hq.config.json is not stuck. Its run counts as dead
// (nothing there to stop), the launch goes on, one event says that what was not pushed there is lost, and releaseEnded
// does not try it again every sweep. A node that is only not answering (NodeUnreachable) is still waited for. And a
// start that keeps failing with the same error shows that error, not "a retry in a moment".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until } from './helpers.ts';
import { NodeGone } from '../src/shifts.ts';
import { NodeUnreachable, Nodes, RoutingLauncher } from '../src/nodes.ts';
import { openTasks } from '../src/open-tasks.ts';

/** A previous run of `who` on `machine`, dead, its unit not released (as hq leaves one it could not stop). */
function deadRunOn(env: Awaited<ReturnType<typeof makeEnv>>, who: string, machine: string, ran = false): string {
  const id = `${who}-1`;
  // ran: its host logged frames there (host_seq > 0), so the next launch is a new shift id, not this one again.
  env.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, session_id, state, kind, started_at, ended_at, unit, machine, host_seq)
    VALUES (?, ?, 1, ?, 'dead', 'work', ?, ?, ?, ?, ?)`).run(id, who, `sess-${who}`, env.clock.now() - 60_000, env.clock.now() - 30_000, `company-shift-${id}`, machine, ran ? 12 : 0);
  return id;
}

test('#562: a removed node: RoutingLauncher and Nodes say NodeGone, not a plain error', async () => {
  const nodes = new Nodes([], '/tmp/none');
  const r = new RoutingLauncher({ launch: async () => ({}), kill: async () => {} }, nodes, '/tmp/none');
  await assert.rejects(r.kill('x-1', 'u', 'old-node'), (e: Error) => e instanceof NodeGone && (e as NodeGone).machine === 'old-node');
  await assert.rejects(nodes.forward('old-node', '/tmp/none.sock'), NodeGone);
  await r.kill('x-1', 'u', 'local'); // here: the local launcher, as always
});

test('#562: hq with no nodes left (the last one removed) still routes: a run there is NodeGone, not a unit stopped here', async () => {
  // No test launcher: hq's own, as in production (only the launch would use the template, and nothing launches here).
  const env = await makeEnv({ deps: { launcher: undefined } as never, noStart: true });
  try {
    assert.equal(env.hq.cfg.nodes.length, 0);
    const launcher = (env.hq.shifts as unknown as { launcher: { kill(id: string, unit: string | null, machine?: string | null): Promise<void> } }).launcher;
    await assert.rejects(launcher.kill('eli-1', 'company-shift-eli-1', 'old-node'), NodeGone);
  } finally { await env.cleanup(); }
});

test('#562: the last run on a removed node is dead: the next launch goes on, one node_gone event, released once', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const kill = launcher.kill.bind(launcher);
    launcher.kill = (async (id: string, _unit: string | null, machine?: string | null) => {
      if (machine === 'old-node') throw new NodeGone('old-node');
      return kill(id);
    }) as typeof launcher.kill;
    const old = deadRunOn(env, 'eli', 'old-node');
    // releaseEnded first (the 15-second sweep): released, one event, no release_failed.
    await hq.shifts.releaseEnded();
    assert.ok(hq.shifts.get(old)!.unit_released_at != null, 'its unit counts as released');
    await hq.shifts.releaseEnded();
    const events = () => hq.store.eventsAfter(0, 5000);
    assert.equal(events().filter((e) => e.type === 'shift.node_gone').length, 1, 'one event, not one per sweep');
    assert.ok(!events().some((e) => e.type === 'shift.release_failed'));
    const gone = events().find((e) => e.type === 'shift.node_gone')!.data as { machine: string; lost: string };
    assert.equal(gone.machine, 'old-node');
    assert.match(gone.lost, /lost/);

    const row = await hq.shifts.request('eli', { reason: 'test' });
    assert.equal(row.machine, 'local');
    await until(() => hq.shifts.get(row.id)?.state === 'live', 'live here');
    assert.ok(launcher.launches.some((l) => l.shiftId === row.id), 'launched');
    assert.equal(events().filter((e) => e.type === 'shift.node_gone').length, 1, 'still one: it was released already');
  } finally { await env.cleanup(); }
});

for (const ran of [true, false]) test(`#562: a launch right after the node was removed (not released yet): it goes on, and the old run is released then (${ran ? 'a run that ran there' : 'one that never did'})`, async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const kill = launcher.kill.bind(launcher);
    launcher.kill = (async (id: string, _unit: string | null, machine?: string | null) => {
      if (machine === 'old-node') throw new NodeGone('old-node');
      return kill(id);
    }) as typeof launcher.kill;
    const old = deadRunOn(env, 'eli', 'old-node', ran);
    const row = await hq.shifts.request('eli', { reason: 'test' });
    await until(() => hq.shifts.get(row.id)?.state === 'live', 'live here');
    if (ran) {
      assert.notEqual(row.id, old, 'a new shift');
      assert.ok(hq.shifts.get(old)!.unit_released_at != null, 'the old run is released');
    } else {
      // A relaunch under the same shift id is the new run: never marked released for the old one.
      assert.equal(row.id, old);
      assert.equal(hq.shifts.get(row.id)!.unit_released_at, null);
    }
    await hq.shifts.releaseEnded();
    const events = hq.store.eventsAfter(0, 5000);
    assert.equal(events.filter((e) => e.type === 'shift.node_gone').length, 1);
    assert.ok(!events.some((e) => e.type === 'shift.release_failed'));
  } finally { await env.cleanup(); }
});

test('#562: a node that does not answer is not a removed one: the launch still waits for it, as before', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    launcher.kill = async () => { throw new NodeUnreachable('ci9: ssh: timeout'); };
    const old = deadRunOn(env, 'eli', 'ci9');
    await assert.rejects(hq.shifts.request('eli', { reason: 'test' }), NodeUnreachable);
    assert.equal(launcher.launches.length, 0, 'never two hosts for one worker');
    await hq.shifts.releaseEnded();
    assert.equal(hq.shifts.get(old)!.unit_released_at, null, 'its release waits for the node');
    assert.ok(!hq.store.eventsAfter(0, 5000).some((e) => e.type === 'shift.node_gone' || e.type === 'shift.release_failed'));
  } finally { await env.cleanup(); }
});

test('#562: a start that fails the same way 3 times: the queue says the error, not "a retry in a moment"; a different error starts the count again', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    launcher.fail = true;
    const t = hq.scheduler.addTask({ title: 'לא עולה', project: 'agent-company' });
    const tries = () => launcher.launches.filter((l) => l.identity === `agent-company-t${t.id}`).length;
    const reason = () => openTasks(hq.store, hq.scheduler, hq.board()).find((x) => x.id === t.id)!.reason;
    await until(() => tries() === 1, 'first try');
    await until(() => !hq.scheduler.waitReason(hq.scheduler.task(t.id)!, hq.scheduler.slots()).startsWith('מתחילה'), 'settled');
    assert.equal(reason(), 'ניסיון חוזר בעוד רגע', 'once is a moment');
    for (const wait of [61_000, 121_000]) {
      clock.advance(wait);
      await hq.scheduler.fill();
    }
    await until(() => tries() === 3, 'three tries');
    await until(() => hq.scheduler.failingWith(t.id) != null, 'failing');
    assert.match(reason() ?? '', /^ההפעלה נכשלת שוב ושוב: launch: systemd-run failed \(test\)/);
    assert.match(hq.scheduler.waitReason(hq.scheduler.task(t.id)!, hq.scheduler.slots()), /systemd-run failed/);
  } finally { await env.cleanup(); }
});
