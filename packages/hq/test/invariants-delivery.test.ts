// The delivery invariants: one test per invariant. Each checks a
// property over cases, not one incident. A skipped test is a rule the code breaks today: it passes once that is fixed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { makeEnv as makeEnvAny, ORG_YAML, until, type TestEnv } from './helpers.ts';
import { quiet } from './quiet.ts';
import { WATCHED } from '../src/error-watch.ts';
import { insertWake } from '../src/wakes.ts';
import { Hq } from '../src/hq.ts';

const makeEnv = () => makeEnvAny({ org: `${ORG_YAML}owner_language: he\n` });
type Db = TestEnv['hq']['store']['db'];

/** A task worker whose task is closed, opened by eli (so eli is responsible for it). */
function closedWorker(env: TestEnv, title: string): string {
  const { hq } = env;
  const t = hq.scheduler.addTask({ title, project: 'agent-company', labels: ['opened-by:eli'] });
  const worker = `agent-company-t${t.id}`;
  hq.store.db.prepare(`INSERT INTO identities (id, name, team_kind, project, reports_to, lifecycle, source, updated_at)
    VALUES (?, 'אביב', 'task', 'agent-company', 'eli', 'ephemeral', 'runtime', 0)`).run(worker);
  hq.store.db.prepare('UPDATE tasks SET identity = ? WHERE id = ?').run(worker, t.id);
  hq.scheduler.setTaskState(t.id, 'done');
  return worker;
}

const eventsOf = (env: TestEnv, type: string, id: string) => env.hq.store.eventsAfter(0, 100_000)
  .filter((e) => e.type === type && (e.data as { id: string }).id === id);
const undeliveredEvents = (env: TestEnv, id: string) => eventsOf(env, 'message.undelivered', id);

test('owner message to a worker not done is delivered or visibly failed with a reason', async () => {
  type Case = { name: string; to: string; setup?: (env: TestEnv) => Promise<void> | void; expect?: RegExp };
  const cases: Case[] = [
    { name: 'live worker', to: 'eli', setup: async (env) => {
      env.hq.mailbox.tell({ msg_id: 'warm', from: 'hq', to: 'eli', kind: 'system', body: 'שלום' });
      await until(() => env.hq.shifts.current('eli')?.state === 'live', 'eli live');
    } },
    { name: 'resting worker', to: 'amit' },
    { name: 'launch fails', to: 'amit', setup: (env) => { env.launcher.fail = true; } },
    { name: 'host never accepts', to: 'amit', setup: (env) => { env.launcher.mode = 'mute'; } },
    // 09/11 lumo-t972: the launch went through, and the shift died before it took anything (its worktree was gone).
    { name: 'shift dies before it is up', to: 'amit', setup: (env) => {
      const launch = env.launcher.launch.bind(env.launcher);
      env.launcher.launch = async (spec) => {
        const r = await launch(spec);
        const h = env.launcher.hosts.get(spec.shiftId)!;
        h.push({ t: 'lifecycle', ts: h.iso(), state: 'exited', exitCode: 1, error: 'spawn_failed', note: 'ENOENT: no such file or directory, uv_cwd' } as Parameters<typeof h.push>[0]);
        await h.close();
        return r;
      };
    } },
    // Task 1730: the same, caught before the spawn. Its worktree is gone and nothing to bring it back from: worktree_missing.
    { name: 'worktree gone with nothing to restore', to: 'wt-gone', expect: /^worktree_missing: /, setup: (env) => {
      const { hq } = env;
      const t = hq.scheduler.addTask({ title: 'נחה', project: 'agent-company', worktree: '/nonexistent/.worktrees/company-t972', state: 'resting' });
      hq.store.db.prepare(`INSERT INTO identities (id, name, team_kind, project, reports_to, lifecycle, source, updated_at)
        VALUES ('wt-gone', 'גיא', 'task', 'agent-company', 'eli', 'ephemeral', 'runtime', 0)`).run();
      hq.store.db.prepare('UPDATE tasks SET identity = ?, started_at = 1 WHERE id = ?').run('wt-gone', t.id);
    } },
  ];
  for (const c of cases) {
    const env = await makeEnv();
    try {
      const { hq, clock } = env;
      await c.setup?.(env);
      const id = `inv1-${c.name.replace(/\s/g, '-')}`;
      hq.mailbox.tell({ msg_id: id, to: c.to, body: 'תבדוק את זה בבקשה' });
      for (let i = 0; i < 4; i++) {
        await quiet(env);
        clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000);
        await hq.mailbox.sweep();
        await hq.watchdog.sweep();
      }
      await quiet(env);
      const m = hq.mailbox.get(id)!;
      if (c.expect) assert.match(m.error ?? '', c.expect, `${c.name}: ${m.state}`);
      if (['delivered', 'seen', 'handled'].includes(m.state)) continue;
      assert.equal(m.state, 'failed', `${c.name}: neither delivered nor failed (${m.state})`);
      assert.ok(m.error?.trim(), `${c.name}: failed with no reason in messages.error`);
      assert.notEqual(m.error, 'לא נמסרה בזמן', `${c.name}: a timeout is no reason`);
      const item = hq.inbox.open().find((i) => i.kind === 'delivery_failure' && i.ref === id);
      assert.ok(item, `${c.name}: failed with no visible item`);
      assert.ok(item.body.includes(m.error!), `${c.name}: the item does not say why`);
    } finally { await env.cleanup(); }
  }
});

// Task 2292: the card said "host socket closed", and a late `failed` frame of the restarted host then wrote "host restarted"
// over the message. A failed message's reason is final, whatever arrives after it.
for (const lean of [false, true]) test(`owner message to a worker not done is delivered or visibly failed with a reason: what comes after the failure keeps its reason${lean ? ' (codexLean)' : ''}`, async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    launcher.mode = 'mute';
    hq.mailbox.tell({ msg_id: 'late-frame', to: 'amit', body: 'תבדוק את זה' });
    for (let i = 0; i < 4 && hq.mailbox.get('late-frame')!.state !== 'failed'; i++) {
      await quiet(env);
      clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000);
      await hq.mailbox.sweep();
    }
    const m = hq.mailbox.get('late-frame')!;
    assert.equal(m.state, 'failed');
    // Lean mode fails a message on the host's `failed` frame itself (onDelivery): a late one must not fail it again.
    hq.cfg.codexLean = lean;
    const items = () => hq.inbox.open().filter((i) => i.kind === 'delivery_failure' && i.ref === 'late-frame');
    const told = undeliveredEvents(env, 'late-frame').length;
    const host = launcher.hosts.get(hq.shifts.current('amit')!.id)!;
    host.push({ t: 'delivery', ts: host.iso(), msgId: 'late-frame', uuid: 'u-late', state: 'failed', error: 'claude exited while queued' } as Parameters<typeof host.push>[0]);
    await quiet(env);
    assert.equal(hq.mailbox.get('late-frame')!.error, m.error, 'a late frame changed the reason');
    assert.equal(items().length, 1, 'one card for one failure');
    assert.ok(items()[0]!.body.includes(hq.mailbox.get('late-frame')!.error!), 'the item and the message say different reasons');
    assert.equal(undeliveredEvents(env, 'late-frame').length, told, 'not reported undelivered again');
  } finally { await env.cleanup(); }
});

test('every pending-mail check agrees on the same messages', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const db = hq.store.db;
    const t0 = clock.now();
    // eli: an ended shift and a live idle one. amit: an ended shift, resting on a task.
    const shift = db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, kind, started_at, last_event_at, ended_at) VALUES (?, ?, ?, ?, 'work', ?, ?, ?)`);
    shift.run('eli-1', 'eli', 1, 'ended', t0 - 9000, t0 - 8000, t0 - 7000);
    shift.run('eli-2', 'eli', 2, 'live', t0 - 6000, t0 - 3000, null);
    shift.run('amit-1', 'amit', 1, 'ended', t0 - 9000, t0 - 8000, t0 - 7000);
    const task = hq.scheduler.addTask({ title: 'נח', project: 'agent-company' });
    db.prepare(`UPDATE tasks SET identity = 'amit', state = 'resting', updated_at = 0 WHERE id = ?`).run(task.id);
    hq.store.setToggle('scheduler', true);
    hq.mailbox.deliveryPaused = true; // the rest wake is stored, never sent
    // The task's rest wake (wakes.ts onRest), due now: sent only with no mail waiting that would wake it anyway.
    const restWake = insertWake(hq.store, { identity: 'amit', task: task.id, at: 0, reason: 'נח', source: 'rest', ref: `task-${task.id}-rest-wake-0` });
    const restWakes = () => {
      db.prepare('UPDATE wakes SET fired_at = NULL, msg_id = NULL, closed_at = NULL, outcome = NULL WHERE id = ?').run(restWake);
      return hq.wakes.sweep().fired.includes(restWake);
    };
    hq.shifts.waitTurnEnd = async () => {};
    hq.shifts.stop = async () => {};
    const watchdog = hq.watchdog as unknown as { hasPending(id: string): boolean };
    const rotator = hq.rotator as unknown as { hasPending(id: string): boolean };

    type Msg = { state: string; fyi?: number; shift?: string | null; deliveredAt?: number; held?: number; from?: string; id?: string };
    // pending: what the one definition says. `delivered` counts only while its own shift is up and has not moved past it.
    const cases: { name: string; who: 'eli' | 'amit'; m: Msg; pending: boolean; rotation?: boolean }[] = [];
    for (const who of ['eli', 'amit'] as const) {
      const cur = who === 'eli' ? 'eli-2' : null;
      cases.push(
        { name: 'queued', who, m: { state: 'queued' }, pending: true },
        { name: 'queued fyi', who, m: { state: 'queued', fyi: 1 }, pending: false },
        { name: 'delivered by an ended shift', who, m: { state: 'delivered', shift: `${who}-1`, deliveredAt: t0 - 8500 }, pending: false },
        { name: 'its run ended unreported, the next host will say', who, m: { state: 'queued', held: 1 }, pending: true },
        { name: 'seen', who, m: { state: 'seen', shift: cur ?? `${who}-1`, deliveredAt: t0 - 8500 }, pending: false },
        { name: 'handled', who, m: { state: 'handled' }, pending: false },
        { name: 'failed', who, m: { state: 'failed' }, pending: false },
      );
      if (cur) {
        cases.push({ name: 'delivered to the live shift, unread', who, m: { state: 'delivered', shift: cur, deliveredAt: t0 - 2000 }, pending: true },
          { name: 'delivered to the live shift before its last event', who, m: { state: 'delivered', shift: cur, deliveredAt: t0 - 5000 }, pending: false });
      }
      // hq's own ask for a handoff is mail to everyone but the rotation it asks for.
      cases.push({ name: 'the ask for a handoff', who, m: { state: 'queued', from: 'hq', id: 'rotate-x-1' }, pending: true, rotation: false });
    }
    const wrong: string[] = [];
    for (const c of cases) {
      db.prepare('DELETE FROM messages').run();
      db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, fyi, shift_id, delivered_at, held_by_cli, created_at)
        VALUES (?, ?, ?, 'בדיקה', ?, ?, ?, ?, ?, ?)`).run(c.m.id ?? 'p-1', c.m.from ?? 'yoav', c.who, c.m.state, c.m.fyi ?? 0, c.m.shift ?? null, c.m.deliveredAt ?? null, c.m.held ?? 0, t0 - 8600);
      const verdicts: Record<string, boolean> = {
        watchdog: watchdog.hasPending(c.who),
        rotation: rotator.hasPending(c.who),
        'stall-watch': hq.stallWatch.busy('no-such-project', [c.who]),
        // The scheduler: rests an idle live standing worker only with nothing pending; wakes a resting task only then (wakes.ts).
        scheduler: c.who === 'eli' ? !(await hq.scheduler.restIdle('eli')) : !restWakes(),
      };
      const expect = (k: string) => (k === 'rotation' ? c.rotation ?? c.pending : c.pending);
      if (Object.entries(verdicts).some(([k, v]) => v !== expect(k))) wrong.push(`${c.who}/${c.name}: ${JSON.stringify(verdicts)}, should be ${c.pending}`);
    }
    assert.deepEqual(wrong, []);
    // One definition: no check outside mailbox.ts writes its own (pendingFor). It catches a copy of the old shape (both
    // states in one IN, in either order, with others too), not every way to write one: the review checks the rest.
    const dir = new URL('../src/', import.meta.url);
    const own = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && f !== 'mailbox.ts')
      .filter((f) => /state\s+IN\s*\((?=[^)]*'queued')(?=[^)]*'delivered')[^)]*\)/i.test(readFileSync(new URL(f, dir), 'utf8')));
    assert.deepEqual(own, [], 'a pending-mail check of its own, not pendingFor');
  } finally { await env.cleanup(); }
});

test('no message stays delivered after its shift ended', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const ends: Record<string, (shift: string) => Promise<unknown>> = {
      eli: (s) => hq.shifts.stop(s, 'rest', hq.shifts.get(s)!.started_at),
      rotem: (s) => launcher.kill(s),
      amit: (s) => launcher.restartBySystemd(s, { listen: false }),
    };
    for (const [who, end] of Object.entries(ends)) {
      hq.mailbox.tell({ msg_id: `d-${who}`, from: 'yoav', to: who, body: 'משהו לבדוק' });
      await until(() => hq.mailbox.get(`d-${who}`)!.state === 'delivered', `${who} delivered`);
      await end(`${who}-1`);
      await until(() => !hq.shifts.current(who), `${who} ended`);
    }
    await quiet(env);
    // What the CLI never read waits in no queue of its own: no resume delivers it (task 3719), so it goes back too.
    hq.mailbox.tell({ msg_id: 'd-held', from: 'yoav', to: 'eli', body: 'בתור של ה-CLI' });
    await until(() => hq.mailbox.get('d-held')!.state === 'delivered', 'held delivered');
    hq.mailbox.deliveryPaused = true; // the state at the end of the shift is what is checked, before the next sweep
    launcher.disks.get('eli-1')!.cliQueue = ['d-held'];
    launcher.hosts.get('eli-1')!.exitFrames(1);
    await until(() => !hq.shifts.current('eli'), 'eli ended again');
    const stuck = () => (hq.store.db as Db).prepare(`SELECT m.id FROM messages m WHERE m.state = 'delivered' AND m.to_identity != 'owner'
      AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.id = m.shift_id AND s.state IN ('starting','live'))`).pluck().all();
    assert.deepEqual(stuck(), []);
    assert.equal(hq.mailbox.get('d-held')!.state, 'queued');
  } finally { await env.cleanup(); }
});

test('no message stays delivered after its shift ended: one read without its echo is seen, never sent again', async () => {
  // Codex never echoes `started` (#448): a message it worked on stays `delivered` to the end of its shift.
  for (const account of ['claude', 'codex']) {
    const env = await makeEnv();
    try {
      const { hq, launcher } = env;
      hq.mailbox.tell({ msg_id: 'r-1', from: 'yoav', to: 'eli', body: 'תבדוק את זה' });
      await until(() => hq.mailbox.get('r-1')!.state === 'delivered', `${account}: delivered`);
      hq.shifts.setFields('eli-1', { account });
      const host = launcher.hosts.get('eli-1')!;
      host.event({ kind: 'text', text: 'בודק', messageId: 'a-1' });
      host.event({ kind: 'result', subtype: 'success', isError: false, text: 'בודק' });
      await quiet(env);
      await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
      await until(() => !hq.shifts.current('eli'), `${account}: ended`);
      assert.equal(hq.mailbox.get('r-1')!.state, 'seen', `${account}: read, yet not seen`);
      for (let i = 0; i < 2; i++) { env.clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000); await hq.mailbox.sweep(); await quiet(env); }
      assert.equal(launcher.launches.length, 1, `${account}: woken again for what it read`);
    } finally { await env.cleanup(); }
  }
});

/**
 * Task 3719. What waited in the CLI's queue as its run ended reaches the worker once, whatever ended the run and whatever
 * runs next, and with no new message to open a turn. What was read is never sent again.
 */
test('no message stays delivered after its shift ended: what waited in the CLI as it stopped reaches the worker once, what was read does not come back', async () => {
  type Exit = 'reported' | 'unreported' | 'unreadable' | 'old host' | 'systemd' | 'host killed';
  const exits: Exit[] = ['reported', 'unreported', 'unreadable', 'old host', 'systemd', 'host killed'];
  // falls: the run it was sent to again ends too, before its CLI took it or after. It goes to the one after that.
  // All at once: an unreported exit is waited for by the clock (8 seconds).
  const cases = exits.flatMap((exit) => [false, true].flatMap((newMessage) => (['resume', 'new session'] as const).flatMap((next) =>
    ([null, 'before', 'after'] as const).filter((falls) => !falls || !newMessage).map((falls) => ({ exit, newMessage, next, falls })))));
  await Promise.all(cases.map(async ({ exit, newMessage, next, falls }) => {
    const restarted = exit === 'systemd' || exit === 'host killed'; // systemd starts it again on the same session, under a shift hq sees up
    if (restarted && next === 'new session') return;
    const env = await makeEnv();
    const name = `${exit}, ${newMessage ? 'a new message' : 'nothing new'}, ${next}${falls ? `, falls ${falls} the CLI took it` : ''}`;
    try {
      const { hq, launcher } = env;
      const h1 = () => launcher.hosts.get('eli-1')!;
      const tell = async (id: string) => {
        hq.mailbox.tell({ msg_id: id, from: 'yoav', to: 'eli', body: id });
        await until(() => hq.mailbox.get(id)!.state === 'delivered', `${name}: ${id} delivered`);
      };
      // read: the turn it is in carries it (its echo was lost). queued: behind that turn, and the turn worked on after it.
      // late: accepted as the run ended, nothing worked after it.
      await tell('read');
      env.clock.advance(1000);
      h1().event({ kind: 'text', text: 'עובד', messageId: 'a-0' });
      await tell('queued');
      env.clock.advance(1000);
      h1().event({ kind: 'tool_use', name: 'Bash', id: 'tu-1', input: {} } as never);
      await quiet(env);
      env.clock.advance(1000);
      await tell('late');
      const disk = launcher.disks.get('eli-1')!;
      disk.cliQueue = ['queued', 'late'];
      const row = hq.shifts.get('eli-1')!;
      const first = h1();
      if (falls === 'before') launcher.mode = 'mute';
      if (restarted) {
        await first.close(); // hq does not see it end
        if (exit === 'systemd') first.exitFrames(143);
        await until(() => !hq.shifts.connection('eli-1'), `${name}: disconnected`);
        await launcher.restartBySystemd('eli-1');
        await hq.shifts.reattachAll();
        await until(() => hq.shifts.connection('eli-1')?.isLive === true, `${name}: attached`);
      }
      else {
        if (exit === 'unreported') first.silentExit = true;
        if (exit === 'unreadable') first.unreadable = true;
        if (exit === 'old host') first.oldCode = true;
        hq.mailbox.deliveryPaused = true;
        await hq.shifts.stop('eli-1', 'rest', row.started_at);
        for (const id of ['read', 'queued', 'late']) assert.notEqual(hq.mailbox.get(id)!.state, 'delivered', `${name}: ${id} waits on a run that ended`);
        hq.mailbox.deliveryPaused = false;
      }
      if (newMessage) hq.mailbox.tell({ msg_id: 'new', from: 'yoav', to: 'eli', body: 'new' });
      if (next === 'new session') await hq.shifts.request('eli', { reason: 'rotation', forceNew: true });
      else if (!restarted) { await hq.mailbox.sweep(); }
      const shift = next === 'new session' ? 'eli-2' : 'eli-1';
      await until(() => hq.shifts.current('eli')?.id === shift && hq.shifts.current('eli')!.state === 'live' && launcher.hosts.get(shift) !== first, `${name}: up again`);
      if (!restarted) assert.equal(launcher.launches.at(-1)!.resume, next === 'resume', name);
      // With a new session no transcript says whether what the run worked after was read: it counts as read (invariant 6).
      const guessed = next === 'new session' && (exit === 'unreported' || exit === 'unreadable');
      const again = guessed ? ['late'] : ['queued', 'late'];
      let last = launcher.hosts.get(shift)!;
      if (falls) {
        const second = last;
        await until(() => again.every((id) => second.sent.some((x) => x.msgId === id)), `${name}: sent again`);
        if (falls === 'after') {
          await until(() => again.every((id) => hq.mailbox.get(id)!.state === 'delivered'), `${name}: taken again`);
          launcher.disks.get(shift)!.cliQueue = [...again];
        }
        launcher.mode = 'echo';
        second.exitFrames(1);
        await second.close();
        await until(() => !hq.shifts.current('eli'), `${name}: fell`);
        env.clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000);
        await hq.mailbox.sweep();
        await until(() => hq.shifts.current('eli')?.state === 'live' && launcher.hosts.get(hq.shifts.current('eli')!.id) !== second, `${name}: up after the fall`);
        last = launcher.hosts.get(hq.shifts.current('eli')!.id)!;
      }
      for (let i = 0; i < 2; i++) { await quiet(env); env.clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000); await hq.mailbox.sweep(); }
      await quiet(env);
      const sent = (id: string) => launcher.all.filter((h) => h !== first && (!falls || h === last || id === 'read')).flatMap((h) => h.sent).filter((x) => x.msgId === id).length;
      assert.equal(sent('queued'), guessed ? 0 : 1, `${name}: queued`);
      assert.equal(hq.mailbox.get('queued')!.state, guessed ? 'seen' : 'delivered', `${name}: queued`);
      assert.equal(sent('late'), 1, `${name}: late`);
      assert.equal(sent('read'), 0, `${name}: read, and sent again`);
      assert.equal(hq.mailbox.get('read')!.state, 'seen', `${name}: read`);
      assert.equal(sent('new'), newMessage ? 1 : 0, `${name}: new`);
      assert.deepEqual(hq.store.db.prepare(`SELECT id FROM messages WHERE held_by_cli != 0`).all(), [], `${name}: still held`);
      assert.equal(hq.mailbox.get('read')!.error, null, name);
    } finally { await env.cleanup(); }
  }));
});

test('no message stays delivered after its shift ended: a worker resting on its task is woken by what its CLI never read (#555)', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const { id, worker } = await liveTaskWorker(env, 'נחה');
    const shift = hq.shifts.current(worker)!.id;
    hq.mailbox.tell({ msg_id: 'w-1', from: 'yoav', to: worker, body: 'אפשר להמשיך' });
    await until(() => hq.mailbox.get('w-1')!.state === 'delivered', 'delivered');
    launcher.disks.get(shift)!.cliQueue = ['w-1'];
    await hq.shifts.stop(shift, 'rest', hq.shifts.get(shift)!.started_at);
    await until(() => hq.scheduler.task(id)!.state === 'resting', 'rests');
    await hq.mailbox.sweep(); // nothing new for it
    await until(() => hq.shifts.current(worker)?.state === 'live', 'woken');
    assert.equal(launcher.launches.at(-1)!.resume, true);
    await until(() => launcher.hosts.get(shift)!.sent.some((x) => x.msgId === 'w-1'), 'sent to the resume');
    await quiet(env);
    assert.equal(launcher.hosts.get(shift)!.sent.filter((x) => x.msgId === 'w-1').length, 1);
    assert.equal(hq.scheduler.task(id)!.state, 'running');
  } finally { await env.cleanup(); }
});

test('no message stays delivered after its shift ended: an old failed frame in the log decides nothing about what was delivered since', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.mailbox.tell({ msg_id: 'o-1', from: 'yoav', to: 'eli', body: 'בתור' });
    await until(() => hq.mailbox.get('o-1')!.state === 'delivered', 'delivered');
    launcher.disks.get('eli-1')!.cliQueue = ['o-1'];
    await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
    await hq.mailbox.sweep();
    await until(() => hq.shifts.current('eli')?.state === 'live' && hq.mailbox.get('o-1')!.state === 'delivered', 'sent again to the resume');
    // Under the same uuid (the CLI skips one it took after all), so the old frame cannot be told by it.
    const frames = launcher.disks.get('eli-1')!.log.filter((f) => f.t === 'delivery' && f.msgId === 'o-1') as { uuid: string; state: string }[];
    assert.ok(frames.some((f) => f.state === 'failed'));
    assert.equal(new Set(frames.map((f) => f.uuid)).size, 1);
    // The whole log comes again (hq lost its cursor): the failed of the first run is in it, before the second delivery.
    hq.store.db.prepare(`UPDATE shifts SET host_seq = 0, host_log_id = 'other' WHERE id = 'eli-1'`).run();
    for (const c of launcher.hosts.get('eli-1')!.sockets) c.destroy();
    await until(() => !hq.shifts.connection('eli-1'), 'disconnected');
    await hq.shifts.reattachAll();
    const last = () => launcher.disks.get('eli-1')!.log.at(-1)!.seq;
    await until(() => hq.store.db.prepare(`SELECT host_seq FROM shifts WHERE id = 'eli-1'`).pluck().get() === last(), 'replayed');
    for (let i = 0; i < 2; i++) { await quiet(env); env.clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000); await hq.mailbox.sweep(); }
    assert.equal(launcher.hosts.get('eli-1')!.sent.filter((x) => x.msgId === 'o-1').length, 1, 'sent twice');
    assert.equal(hq.mailbox.get('o-1')!.state, 'delivered');
  } finally { await env.cleanup(); }
});

test('no message stays delivered after its shift ended: the CLI skips one it took after all, and it ends seen', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.mailbox.tell({ msg_id: 's-1', from: 'yoav', to: 'eli', body: 'בתור' });
    await until(() => hq.mailbox.get('s-1')!.state === 'delivered', 'delivered');
    launcher.disks.get('eli-1')!.cliQueue = ['s-1'];
    await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
    await hq.mailbox.sweep();
    await until(() => hq.mailbox.get('s-1')!.state === 'delivered', 'sent again');
    launcher.hosts.get('eli-1')!.deliveryState('s-1', 'completed'); // no `started`: a uuid it knows is only completed
    await until(() => hq.mailbox.get('s-1')!.state === 'seen', 'seen');
  } finally { await env.cleanup(); }
});

test('no message stays delivered after its shift ended: hq\'s own note about the shift closes quietly', async () => {
  for (const held of [true, false]) for (const silent of [true, false]) {
    const env = await makeEnv();
    try {
      const { hq, launcher } = env;
      await hq.shifts.request('eli', { reason: 'message' });
      await until(() => hq.shifts.current('eli')?.state === 'live', 'live');
      for (const id of ['nudge-eli-1-1', 'rotate-eli-1-1']) {
        hq.mailbox.tell({ msg_id: id, from: 'hq', to: 'eli', kind: 'system', body: 'לא היה אירוע 10 דקות' });
        await until(() => hq.mailbox.get(id)!.state === 'delivered', `${id} delivered`);
      }
      if (held) launcher.disks.get('eli-1')!.cliQueue = ['nudge-eli-1-1', 'rotate-eli-1-1'];
      launcher.hosts.get('eli-1')!.silentExit = silent;
      await hq.shifts.stop('eli-1', 'stuck', hq.shifts.get('eli-1')!.started_at);
      await hq.mailbox.sweep(); await quiet(env);
      for (const id of ['nudge-eli-1-1', 'rotate-eli-1-1']) assert.equal(hq.mailbox.get(id)!.state, 'failed', `held ${held}, silent ${silent}`);
      assert.equal(launcher.launches.length, 1, 'a note about a shift that ended woke its worker');
      assert.deepEqual(hq.inbox.open().filter((i) => i.kind === 'delivery_failure'), []);
    } finally { await env.cleanup(); }
  }
  // Codex has no queue of its own in a transcript of Claude's: with an exit unknown, the work after it alone decides.
  const cx = await makeEnv();
  try {
    const { hq, launcher } = cx;
    hq.mailbox.tell({ msg_id: 'c-1', from: 'yoav', to: 'eli', body: 'לקודקס' });
    await until(() => hq.mailbox.get('c-1')!.state === 'delivered', 'c-1 delivered');
    hq.shifts.setFields('eli-1', { account: 'codex' });
    launcher.hosts.get('eli-1')!.silentExit = true;
    await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
    assert.deepEqual(hq.store.db.prepare(`SELECT state, held_by_cli FROM messages WHERE id = 'c-1'`).get(), { state: 'queued', held_by_cli: 0 }, 'codex: held by no one');
  } finally { await cx.cleanup(); }
});

// The close note is written to the worker's turn as its task closes, so most of them end in the CLI's queue: 40 of the 49
// messages that waited for a resume on 23/12.
test('a message to a closed task never wakes its worker: the close note its CLI never read closes quietly', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const { id, worker } = await liveTaskWorker(env, 'נסגרת');
    const shift = hq.shifts.current(worker)!.id;
    const note = 'op-1-close'; // <close_team's op>-close, in the name of who closed it (ingest.ts)
    const stop = hq.shifts.stop.bind(hq.shifts);
    hq.shifts.stop = async (...a: Parameters<typeof stop>) => {
      if (hq.mailbox.get(note)) launcher.disks.get(shift)!.cliQueue = [note];
      return stop(...a);
    };
    hq.mailbox.tell({ msg_id: note, from: 'yoav', to: worker, kind: 'system', priority: 'now', ref: 'op-1', body: 'הצוות נסגר על ידי יואב' });
    await until(() => hq.mailbox.get(note)!.state === 'delivered', 'the note is delivered');
    await hq.scheduler.completeTask(id);
    const launches = launcher.launches.length;
    for (let i = 0; i < 3; i++) { await quiet(env); env.clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000); await hq.mailbox.sweep(); }
    assert.equal(hq.scheduler.task(id)!.state, 'done');
    assert.equal(hq.mailbox.get(note)!.state, 'failed');
    assert.equal(launcher.launches.length, launches, 'woken after its task closed');
    assert.deepEqual(hq.store.db.prepare(`SELECT id FROM messages WHERE id IN (?, ?)`).all(`${note}-failed`, `${note}-fwd`), [], 'sent on to someone');
    assert.deepEqual(hq.inbox.open().filter((i) => i.kind === 'delivery_failure'), []);
    assert.deepEqual(undeliveredEvents(env, note), []);
  } finally { await env.cleanup(); }
});

test('no message stays delivered after its shift ended: an account switch keeps the brief its worker never began on', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const t = hq.scheduler.addTask({ title: 'בריף שעובר חשבון', project: 'agent-company' });
    const who = `agent-company-t${t.id}`;
    await until(() => hq.shifts.current(who)?.state === 'live', 'live');
    const sh = hq.shifts.current(who)!;
    const brief = `task-${t.id}-${sh.id}-${sh.started_at}`;
    await until(() => hq.mailbox.get(brief)?.state === 'delivered', 'brief delivered');
    // B.7: the same session goes on, on another account: no new run, so no brief of its own. Its claude never took it.
    await hq.shifts.relaunch(sh.id, 'account_switch', sh.started_at, { reason: 'account_switch', taskId: t.id });
    await until(() => hq.shifts.get(sh.id)?.state === 'live', 'resumed');
    await until(() => launcher.hosts.get(sh.id)!.sent.some((x) => x.msgId === brief), 'the brief goes to the resumed session');
    assert.notEqual(hq.mailbox.get(brief)!.state, 'failed');
    assert.equal(hq.scheduler.task(t.id)!.state, 'running');
  } finally { await env.cleanup(); }
});

test('a successful forward to the responsible worker is not message.undelivered', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const worker = closedWorker(env, 'נסגרה');
    const sent = [
      { msg_id: 'fw-1', to: worker, body: 'עוד משהו?' },
      { msg_id: 'fw-2', to: worker, body: 'דחוף', urgency: 'urgent' as const },
      { msg_id: 'fw-3', to: worker, body: 'תשובה', kind: 'answer' as const, ref: 'ask-x' },
    ];
    for (const s of sent) {
      hq.mailbox.tell(s);
      await until(() => hq.mailbox.get(s.msg_id)!.state === 'failed', `${s.msg_id} closed`);
      assert.ok(hq.mailbox.get(`${s.msg_id}-fwd`), `${s.msg_id} forwarded`);
      assert.deepEqual(undeliveredEvents(env, s.msg_id), [], `${s.msg_id}: forwarded, yet reported undelivered`);
      assert.equal(eventsOf(env, 'message.forwarded', s.msg_id).length, 1, `${s.msg_id}: no message.forwarded`);
    }
    // A worker's message goes back to its sender: bounced, not undelivered.
    hq.mailbox.tell({ msg_id: 'fw-amit', from: 'amit', to: worker, body: 'שאלה' });
    await until(() => hq.mailbox.get('fw-amit')!.state === 'failed', 'fw-amit closed');
    assert.ok(hq.mailbox.get('fw-amit-failed'), 'the sender was not told');
    assert.deepEqual(undeliveredEvents(env, 'fw-amit'), [], 'bounced, yet reported undelivered');
    assert.equal(eventsOf(env, 'message.bounced', 'fw-amit').length, 1, 'no message.bounced');
    // Nobody responsible (eli is gone): his words reached no one, and that alone is message.undelivered.
    hq.store.db.prepare(`UPDATE identities SET active = 0 WHERE id IN ('eli', 'ac-ceo', 'yoav')`).run();
    hq.mailbox.tell({ msg_id: 'fw-none', to: worker, body: 'ועוד' });
    await until(() => hq.mailbox.get('fw-none')!.state === 'failed', 'fw-none closed');
    assert.equal(undeliveredEvents(env, 'fw-none').length, 1, 'reached no one, and not reported');
    // The error-catcher hears failures only: a forward or a bounce is no fault.
    assert.ok(!WATCHED.includes('message.forwarded') && !WATCHED.includes('message.bounced'));
  } finally { await env.cleanup(); }
});

test('every top-level text of his turn is stored exactly once', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const db = hq.store.db;
    // A small deterministic PRNG: the same sequences on every run.
    let seed = 1716;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const kinds = ['text', 'text', 'bash', 'tellOwner', 'ask', 'go', 'tellOther', 'subagentText', 'joins'] as const;
    for (let n = 0; n < 12; n++) {
      const id = `t5-${n}`;
      hq.mailbox.tell({ msg_id: id, to: 'eli', body: `שאלה ${n}` });
      await until(() => hq.mailbox.get(id)!.state === 'delivered', 'delivered');
      const host = launcher.hosts.get('eli-1')!;
      host.deliveryState(id, 'started');
      await until(() => hq.mailbox.get(id)!.state === 'seen', 'seen');
      const texts: string[] = [];
      const steps = 2 + rnd(6);
      let joined = false;
      for (let k = 0; k < steps || !texts.length; k++) {
        const kind = k >= steps ? 'text' : kinds[rnd(kinds.length)]!;
        const tid = `tu-${n}-${k}`;
        if (kind === 'text') {
          const t = `קטע ${n}.${k} של התשובה`;
          texts.push(t);
          host.event({ kind: 'text', text: t, messageId: `msg-${n}-${k}` });
        } else if (kind === 'subagentText') {
          host.event({ kind: 'text', text: `דוח של סוכן ${n}.${k}`, messageId: `sub-${n}-${k}`, parentToolUseId: 'agent-1' });
        } else if (kind === 'joins' && !joined) {
          // A second message of his joins the running turn.
          joined = true;
          hq.mailbox.tell({ msg_id: `${id}-b`, to: 'eli', body: `ועוד ${n}` });
          await until(() => hq.mailbox.get(`${id}-b`)!.state === 'delivered', 'second delivered');
          host.deliveryState(`${id}-b`, 'started');
          await until(() => hq.mailbox.get(`${id}-b`)!.state === 'seen', 'second seen');
        } else {
          const tool = { bash: 'Bash', tellOwner: 'mcp__company__tell', ask: 'mcp__company__ask', go: 'mcp__company__request_go',
            tellOther: 'mcp__company__tell', joins: 'Read', subagentText: 'Read' }[kind];
          const input = kind === 'tellOwner' ? { to: 'owner', body: `עדכון ${n}.${k}` } : kind === 'tellOther' ? { to: 'yoav', body: 'x' } : {};
          host.event({ kind: 'tool_use', toolUseId: tid, name: tool, input });
          if (kind === 'tellOwner') hq.mailbox.tell({ msg_id: `eli-tell-${n}-${k}`, from: 'eli', to: 'owner', body: `עדכון ${n}.${k}`, ...(rnd(2) ? { ref: id } : {}) });
          host.event({ kind: 'tool_result', toolUseId: tid, isError: false, preview: '' });
        }
      }
      host.event({ kind: 'result', subtype: 'success', isError: false, text: texts.at(-1) });
      await until(() => !!db.prepare(`SELECT 1 FROM messages WHERE id LIKE ? AND id LIKE '%-reply'`).get(`${id}%`), `reply ${n}`);
      // A replayed result (an hq restart) stores nothing more.
      host.event({ kind: 'result', subtype: 'success', isError: false, text: texts.at(-1) });
      await quiet(env);
      const stored = db.prepare(`SELECT body FROM messages WHERE from_identity = 'eli' AND to_identity = 'owner'`).pluck().all() as string[];
      for (const t of texts) {
        const times = stored.filter((b) => b.split('\n\n').includes(t)).length;
        assert.equal(times, 1, `turn ${n}: «${t}» stored ${times} times`);
      }
    }
  } finally { await env.cleanup(); }
});

test('a message is shown to the worker once, not in prime and again on stdin', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, cfg } = env;
    hq.mailbox.deliveryPaused = true;
    hq.mailbox.tell({ msg_id: 'p-1', to: 'eli', body: 'ההודעה הראשונה' });
    hq.mailbox.tell({ msg_id: 'p-2', from: 'amit', to: 'eli', body: 'שאלה מעמית' });
    hq.mailbox.deliveryPaused = false;
    hq.mailbox.tell({ msg_id: 'p-3', from: 'hq', to: 'eli', kind: 'system', body: 'הודעת מערכת' });
    await until(() => (launcher.hosts.get('eli-1')?.sent.length ?? 0) >= 1, 'woken');
    await until(() => ['p-1', 'p-2', 'p-3'].every((id) => hq.mailbox.get(id)!.state !== 'queued'), 'flushed');
    const prime = JSON.parse(readFileSync(`${cfg.stateDir}/shifts/eli-1/prime.json`, 'utf8')) as { inbox?: string };
    const sent = new Set(launcher.hosts.get('eli-1')!.sent.map((s) => s.msgId));
    const twice = ['p-1', 'p-2', 'p-3'].filter((id) => sent.has(id) && (prime.inbox ?? '').includes(`- ${id} `));
    assert.deepEqual(twice, []);
  } finally { await env.cleanup(); }
});

test('an fyi message does not wake its worker and does not wait forever', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    const ids = ['amit', 'rotem'].map((to, i) => hq.mailbox.tell({ msg_id: `fyi-${i}`, from: 'eli', to, body: 'לידיעתך: מוזג', fyi: true }).id);
    for (let h = 0; h < 7 * 24; h++) {
      clock.advance(3600_000);
      await hq.mailbox.sweep();
      if (h === 0) {
        await quiet(env);
        assert.equal(launcher.launches.length, 0, 'an fyi woke someone');
      }
    }
    await quiet(env);
    assert.equal(launcher.launches.length, 0, 'an fyi woke someone');
    for (const id of ids) {
      const m = hq.mailbox.get(id)!;
      assert.notEqual(m.state, 'queued', `${id} still waits after a week`);
      assert.equal(m.state, 'failed');
      assert.match(m.error ?? '', /ישנה מכדי למסור/, `${id}: closed with no reason`);
    }
    // Quietly: it asked nothing, so nothing goes back to its sender.
    assert.equal(hq.store.db.prepare(`SELECT COUNT(*) FROM messages WHERE to_identity = 'eli'`).pluck().get(), 0);
    assert.equal(hq.store.db.prepare(`SELECT COUNT(*) FROM inbox WHERE kind = 'delivery_failure'`).pluck().get(), 0);
    assert.equal(hq.store.db.prepare(`SELECT COUNT(*) FROM events WHERE type = 'message.undelivered'`).pluck().get(), 0);
    // One younger than a day still waits for its next turn.
    hq.mailbox.tell({ msg_id: 'fyi-new', from: 'eli', to: 'amit', body: 'עוד עדכון', fyi: true });
    clock.advance(hq.cfg.timers.fyiExpireMs - 3600_000);
    await hq.mailbox.sweep();
    assert.equal(hq.mailbox.get('fyi-new')!.state, 'queued');
  } finally { await env.cleanup(); }
});

test('a message to a closed task worker never wakes it, and reaches someone', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    const worker = closedWorker(env, 'נסגרה');
    const senders = [
      { msg_id: 'c-owner', to: worker, body: 'עוד משהו?' },
      { msg_id: 'c-owner-urgent', to: worker, body: 'דחוף', urgency: 'urgent' as const },
      { msg_id: 'c-eli', from: 'eli', to: worker, body: 'תוסיף בדיקה' },
      { msg_id: 'c-amit', from: 'amit', to: worker, body: 'שאלה', priority: 'now' as const },
      { msg_id: 'c-hq', from: 'hq', to: worker, kind: 'system' as const, body: 'הודעת מערכת' },
    ];
    for (const s of senders) hq.mailbox.tell(s);
    await until(() => senders.every((s) => hq.mailbox.get(s.msg_id)!.state === 'failed'), 'all closed');
    // What went on to the living (the forward, the sender's notice) is delivered before the clock moves.
    await until(() => !hq.store.db.prepare(`SELECT 1 FROM messages WHERE id LIKE 'c-%-%' AND state = 'queued'`).get(), 'notices delivered');
    for (let i = 0; i < 3; i++) { clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000); await hq.mailbox.sweep(); await quiet(env); }
    await quiet(env);
    assert.equal(launcher.launches.filter((l) => l.identity === worker).length, 0, 'the closed worker was woken');
    for (const s of senders) {
      const m = hq.mailbox.get(s.msg_id)!;
      assert.match(m.error ?? '', /נסגרה/, `${s.msg_id}: no reason`);
      if (!s.from) assert.equal(hq.mailbox.get(`${s.msg_id}-fwd`)?.to_identity, 'eli', `${s.msg_id}: his words not forwarded`);
      else if (s.from !== 'hq') assert.equal(hq.mailbox.get(`${s.msg_id}-failed`)?.to_identity, s.from, `${s.msg_id}: sender not told`);
    }
    assert.equal(hq.inbox.open().filter((i) => i.kind === 'delivery_failure').length, 0, 'a forward is no failure card');
  } finally { await env.cleanup(); }
});

test('his message cuts a running turn only when it asks to stop', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const cases: { body: string; from?: string; urgent?: boolean; stop: boolean }[] = [
      { body: 'עצור', stop: true },
      { body: 'תפסיק, זה לא זה', stop: true },
      { body: 'די!', stop: true },
      { body: 'רגע, עצרי', stop: true },
      { body: 'די טוב ככה', stop: false },
      { body: 'stop the server and check', stop: false },
      { body: 'דחוף: תבדוק את הפריסה', urgent: true, stop: false },
      { body: 'אל תעצור עכשיו', urgent: true, stop: false },
      { body: 'עצור', from: 'yoav', urgent: true, stop: false },
    ];
    for (const [i, c] of cases.entries()) {
      hq.mailbox.tell({ msg_id: `s-${i}`, to: 'eli', body: c.body, ...(c.from ? { from: c.from } : {}), ...(c.urgent ? { urgency: 'urgent' as const } : {}) });
      await until(() => !!launcher.hosts.get('eli-1')?.sent.some((s) => s.msgId === `s-${i}`), `s-${i} sent`);
      const s = launcher.hosts.get('eli-1')!.sent.find((x) => x.msgId === `s-${i}`)!;
      assert.equal(s.stopIfSafe, c.stop, `«${c.body}»: stop`);
      assert.equal(s.priority, c.stop ? 'now' : 'next', `«${c.body}»: wire priority`);
    }
  } finally { await env.cleanup(); }
});

test('a failure card closes once the message reached its worker after all', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    const failOn = async (id: string) => {
      hq.mailbox.tell({ msg_id: id, to: 'amit', body: `מה קורה עם המסכים שביקשתי מדנה? ${id}` });
      for (let i = 0; i < 4 && hq.mailbox.get(id)!.state !== 'failed'; i++) {
        await quiet(env);
        clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000);
        await hq.mailbox.sweep();
      }
      assert.equal(hq.mailbox.get(id)!.state, 'failed', `${id} failed`);
      assert.ok(card(id), `${id}: no card`);
    };
    const card = (id: string) => hq.inbox.open().find((i) => i.kind === 'delivery_failure' && i.ref === id);
    launcher.mode = 'mute';
    await failOn('late');
    await failOn('quoted');
    await failOn('reffed');
    await failOn('other');
    const shift = hq.shifts.current('amit');
    // The same id, acked late by the shift it was sent to.
    const host = shift && launcher.hosts.get(shift.id);
    assert.ok(host, 'amit has a shift');
    host.push({ t: 'delivery', ts: host.iso(), msgId: 'late', uuid: 'u-late', state: 'delivered' } as Parameters<typeof host.push>[0]);
    await until(() => eventsOf(env, 'message.late_ack', 'late').length === 1, 'late ack');
    assert.equal(card('late'), undefined, 'a late delivery left the card open');
    assert.equal(hq.mailbox.get('late')!.state, 'failed', 'failed is final');
    // Replayed after a reconnect: nothing more.
    host.push({ t: 'delivery', ts: host.iso(), msgId: 'late', uuid: 'u-late', state: 'started' } as Parameters<typeof host.push>[0]);
    await quiet(env);
    assert.equal(eventsOf(env, 'message.late_ack', 'late').length, 1);
    // A brief failed on purpose (dropTaskPrompts: its next start sends one) stays failed on a late ack: never two briefs.
    hq.store.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, created_at) VALUES ('task-77-prompt', 'hq', 'amit', 'בריף', 'queued', ?)`).run(clock.now());
    hq.mailbox.dropTaskPrompts('amit', 77, 'עבר לשרת הזה');
    assert.equal(hq.mailbox.get('task-77-prompt')!.state, 'failed');
    host.push({ t: 'delivery', ts: host.iso(), msgId: 'task-77-prompt', uuid: 'u-brief', state: 'delivered' } as Parameters<typeof host.push>[0]);
    await until(() => eventsOf(env, 'message.late_ack', 'task-77-prompt').length === 1, 'brief late ack');
    assert.equal(hq.mailbox.get('task-77-prompt')!.state, 'failed', 'a dropped brief came back');
    assert.equal(hq.mailbox.get('task-77-prompt-arrived'), undefined, 'hq is told nothing');
    // A worker told "not delivered" hears it arrived after all, and does not send it again.
    hq.store.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, created_at, failed_at) VALUES ('w-late', 'eli', 'amit', 'שאלה', 'failed', ?, ?)`).run(clock.now(), clock.now());
    hq.mailbox.tell({ msg_id: 'w-late-failed', from: 'hq', to: 'eli', kind: 'system', body: 'Your message w-late to amit was not delivered.' });
    host.push({ t: 'delivery', ts: host.iso(), msgId: 'w-late', uuid: 'u-w', state: 'delivered' } as Parameters<typeof host.push>[0]);
    await until(() => !!hq.mailbox.get('w-late-arrived'), 'sender told it arrived');
    assert.equal(hq.mailbox.get('w-late-arrived')!.to_identity, 'eli');
    // A shift that takes messages again.
    launcher.mode = 'echo';
    await launcher.kill(shift.id);
    await until(() => !hq.shifts.current('amit'), 'amit ended');
    // Passed on by hand (09/11, yoav to lumo-t972): his words quoted, or the message named in ref.
    hq.mailbox.tell({ msg_id: 'by-hand-1', from: 'yoav', to: 'amit', body: `הודעה מרן שלא הגיעה אליך: «מה קורה עם המסכים שביקשתי מדנה? quoted»` });
    hq.mailbox.tell({ msg_id: 'by-hand-2', from: 'yoav', to: 'amit', body: 'ראה את ההודעה שלו', ref: 'reffed' });
    await until(() => ['by-hand-1', 'by-hand-2'].every((id) => hq.mailbox.get(id)!.state !== 'queued'), 'passed on');
    assert.equal(card('quoted'), undefined, 'a quoted forward left the card open');
    assert.equal(card('reffed'), undefined, 'a forward with ref left the card open');
    assert.ok(card('other'), 'an unrelated message closed a card');
  } finally { await env.cleanup(); }
});

test('a tell to a closed task worker is refused by the tool, in the same turn', async () => {
  const env = await makeEnvAny({ org: `${ORG_YAML}owner_language: he\n`, noStart: true });
  await env.hq.start({ listen: true, timers: false });
  try {
    const { hq } = env;
    const worker = closedWorker(env, 'נסגרה');
    const r = hq.ingest.reach({ identity: 'amit', to: worker });
    assert.equal(r.refused, true);
    assert.match(r.reason!, /`eli`/, 'names the one responsible');
    assert.match(r.reason!, /open_team/, 'says to open a new team');
    assert.equal(hq.ingest.reach({ identity: 'amit', to: 'eli' }).refused, false, 'an open worker');
    // The one responsible writing is not told to write to itself.
    const own = hq.ingest.reach({ identity: 'eli', to: worker });
    assert.equal(own.refused, true);
    assert.doesNotMatch(own.reason!, /האחראי/);
    // Through the socket, as the MCP asks.
    const sock = join(env.cfg.stateDir, 'hq.sock');
    const http = await new Promise<{ refused: boolean; reason?: string }>((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({ identity: 'amit', to: worker }));
      const req = request({ socketPath: sock, path: '/v1/reach', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': payload.length } }, (res) => {
        let b = ''; res.on('data', (c: Buffer) => { b += c; }); res.on('end', () => resolve(JSON.parse(b)));
      });
      req.on('error', reject); req.end(payload);
    });
    assert.equal(http.refused, true);
    // His words and hq's are never refused: they are forwarded (or dropped quietly) as before.
    assert.equal(hq.ingest.reach({ identity: 'owner', to: worker }).refused, false);
    assert.equal(hq.ingest.reach({ identity: 'hq', to: worker }).refused, false);
  } finally { await env.cleanup(); }
});

test('a worker\'s wake is sent at its time, also with a message waiting', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const db = hq.store.db;
    const t0 = clock.now();
    // amit rests on a task, and a message waits for it (#555): pendingFor says mail is on the way.
    db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, kind, started_at, last_event_at, ended_at) VALUES ('amit-1', 'amit', 1, 'ended', 'work', ?, ?, ?)`).run(t0 - 9000, t0 - 8000, t0 - 7000);
    const task = hq.scheduler.addTask({ title: 'נח', project: 'agent-company' });
    db.prepare(`UPDATE tasks SET identity = 'amit', state = 'resting', updated_at = ? WHERE id = ?`).run(t0, task.id);
    db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, shift_id, delivered_at, held_by_cli, created_at)
      VALUES ('held-1', 'yoav', 'amit', 'בדיקה', 'queued', NULL, NULL, 1, ?)`).run(t0 - 8600);
    hq.mailbox.deliveryPaused = true; // stored, not sent: what is checked is that hq sends it
    const rest = hq.wakes.onRest(task.id)!;
    const own = hq.wakes.set('amit', t0 + 30 * 60_000, 'להריץ בדיקות');
    assert.equal(hq.wakes.get(rest)!.outcome, 'cancelled', 'its own time replaces the rest wake');
    clock.advance(31 * 60_000);
    const { fired } = hq.wakes.sweep();
    assert.deepEqual(fired, [own.id], 'sent although mail "waits" for it');
    assert.equal(hq.mailbox.get(`wake-${own.id}`)!.priority, 'now');
    // The rest wake still waits for the mail, which would wake it.
    const again = hq.wakes.onRest(task.id);
    assert.equal(again, null, 'one rest wake per rest');
  } finally { await env.cleanup(); }
});

/** A task worker that is up, opened by eli. */
async function liveTaskWorker(env: TestEnv, title: string): Promise<{ id: number; worker: string }> {
  const { hq } = env;
  const t = hq.scheduler.addTask({ title, project: 'agent-company', labels: ['opened-by:eli'] });
  await hq.scheduler.fill();
  const worker = hq.scheduler.task(t.id)!.identity!;
  await until(() => hq.shifts.current(worker)?.state === 'live', 'task worker live');
  return { id: t.id, worker };
}

test('what reaches a task worker as it closes is acted on or passed on, never lost', async () => {
  // 24/11, task 2527: done was called, his GO came in the same turn, the CLI began a turn on it, and the close killed it.
  {
    const env = await makeEnv();
    try {
      const { hq } = env;
      const { id, worker } = await liveTaskWorker(env, 'שעון ישראל');
      const go = hq.inbox.add({ kind: 'go', from_identity: worker, title: 'לשחרר את שעון ישראל', headline: 'לשחרר את שעון ישראל',
        body: 'מה נכנס: שעון ישראל', blocking: true, ref: 'op-go', links: [{ kind: 'pr', url: 'https://github.com/x/y/pull/634' }] });
      // What it took before it said done does not hold the task.
      hq.mailbox.tell({ msg_id: 'before', from: 'amit', to: worker, body: 'תעדכן כשמוזג' });
      await until(() => hq.mailbox.get('before')!.state !== 'queued', 'before delivered');
      hq.store.db.prepare(`UPDATE messages SET state = 'seen', seen_at = ? WHERE id = 'before'`).run(hq.store.now() - 1);
      const doneAt = hq.store.now();
      // His GO is written after its done call, before hq read the op (the MCP acks from its WAL), and begun only as the
      // turn ends: by when it was written it is "before"; by when it was taken, it is after.
      env.clock.advance(1000);
      hq.mailbox.complete(go.id, { note: 'GO' });
      await until(() => hq.mailbox.get(`inbox-${go.id}-done`)!.state !== 'queued', 'GO delivered');
      const wait = hq.shifts.waitTurnEnd.bind(hq.shifts);
      let ended = false;
      hq.shifts.waitTurnEnd = async (...a: Parameters<typeof wait>) => {
        await wait(...a);
        if (!ended) {
          ended = true; env.clock.advance(1000);
          hq.store.db.prepare(`UPDATE messages SET state = 'seen', seen_at = ? WHERE id = ?`).run(hq.store.now(), `inbox-${go.id}-done`);
        }
      };
      // Through ingest: the op carries the time of its call, and hq reads it only now, after his GO.
      hq.ingest.op({ id: 'done-1', v: 1, ts: new Date(doneAt).toISOString(), identity: worker, shift: `${worker}-1`, sessionId: null,
        op: 'status', args: { state: 'done', summary: 'שעון ישראל' } } as Parameters<typeof hq.ingest.op>[0]);
      await until(() => !!hq.mailbox.get('done-1-mail-after') || hq.scheduler.task(id)!.state === 'done', 'done-1 decided');
      assert.doesNotMatch(hq.mailbox.get('done-1-mail-after')!.body, /before/, 'what it took before done holds nothing');
      assert.equal(hq.scheduler.task(id)!.state, 'running');
      assert.equal(hq.mailbox.get(`inbox-${go.id}-done`)!.to_identity, worker, 'his GO goes to the worker that asked');
      assert.match(hq.mailbox.get('done-1-mail-after')!.body, new RegExp(`inbox-${go.id}-done`), 'the worker hears why it stays');
      // An hq restart meanwhile does not close it under the worker either: it was told why it stays.
      hq.mailbox.markHandled(`inbox-${go.id}-done`);
      assert.equal(hq.ingest.resumePendingDone(), 0, 'a restart closed it while it acted on his GO');
      // It acts on it and says done again: now it closes.
      assert.equal(await hq.scheduler.finishByWorker(id, worker, 'done-2'), 'done');
      assert.equal(hq.scheduler.task(id)!.state, 'done');
    } finally { await env.cleanup(); }
  }
  // What reaches it while its shift stops, and what its CLI never read: passed on.
  {
    const env = await makeEnv();
    try {
      const { hq, launcher } = env;
      const { id, worker } = await liveTaskWorker(env, 'פריסה');
      hq.mailbox.tell({ msg_id: 'held', to: worker, body: 'עוד משהו מקודם' });
      await until(() => hq.mailbox.get('held')!.state === 'delivered', 'held delivered');
      hq.store.db.prepare(`UPDATE messages SET created_at = 0 WHERE id = 'held'`).run();
      launcher.disks.get(`${worker}-1`)!.cliQueue = ['held'];
      // One it read: done with, not passed on.
      hq.mailbox.tell({ msg_id: 'read-held', to: worker, body: 'GO ישן שכבר בוצע' });
      await until(() => hq.mailbox.get('read-held')!.state === 'delivered', 'read-held delivered');
      hq.store.db.prepare(`UPDATE messages SET state = 'seen', seen_at = 0, created_at = 0 WHERE id = 'read-held'`).run();
      // Its shift began on something (the brief): what is delivered after that waits in the CLI's queue.
      launcher.hosts.get(`${worker}-1`)!.event({ kind: 'user_echo', uuid: 'u-brief', text: 'brief' });
      await until(() => hq.store.eventsAfter(0, 100_000).some((e) => e.type === 'engine.user_echo' && e.identity === worker), 'echo recorded');
      env.clock.advance(1000);
      // Written and delivered before the close began, begun on only as the shift stops: never taken in time.
      hq.mailbox.tell({ msg_id: 'pre-stop', to: worker, body: 'שאלה לפני הסגירה' });
      await until(() => hq.mailbox.get('pre-stop')!.state === 'delivered', 'pre-stop delivered');
      env.clock.advance(1000);
      const go = hq.inbox.add({ kind: 'go', from_identity: worker, title: 'לפרוס', headline: 'לפרוס', body: 'פריסה של PR 9', blocking: true, ref: 'op-9' });
      const stop = hq.shifts.stop.bind(hq.shifts);
      hq.shifts.stop = async (...a: Parameters<typeof stop>) => {
        hq.mailbox.tell({ msg_id: 'late-owner', to: worker, body: 'ועוד שאלה' });
        hq.mailbox.tell({ msg_id: 'late-amit', from: 'amit', to: worker, body: 'בדקת?' });
        hq.mailbox.tell({ msg_id: 'late-fyi', from: 'amit', to: worker, body: 'לידיעה', fyi: true });
        hq.mailbox.complete(go.id, { note: 'GO' });
        env.clock.advance(1000);
        for (const m of ['late-owner', 'late-amit', `inbox-${go.id}-done`, 'pre-stop']) {
          hq.store.db.prepare(`UPDATE messages SET state = 'seen', seen_at = ? WHERE id = ?`).run(hq.store.now(), m);
        }
        return stop(...a);
      };
      await hq.scheduler.completeTask(id);
      assert.equal(hq.scheduler.task(id)!.state, 'done');
      await quiet(env);
      for (const m of ['held', 'late-owner', `inbox-${go.id}-done`, 'pre-stop']) {
        assert.equal(hq.mailbox.get(m)!.state, 'failed', `${m}: still taken by the closed worker`);
        assert.equal(hq.mailbox.get(`${m}-fwd`)?.to_identity, 'eli', `${m}: his words reached no one`);
      }
      assert.equal(hq.mailbox.get('read-held')!.state, 'seen', 'what it read is not acted on twice');
      assert.equal(hq.mailbox.get('read-held-fwd'), undefined);
      assert.match(hq.mailbox.get(`inbox-${go.id}-done-fwd`)!.body, /פריסה של PR 9/, 'the one responsible hears what was approved');
      assert.equal(hq.mailbox.get('late-amit-failed')?.to_identity, 'amit', 'a worker hears its message reached no one');
      assert.equal(hq.mailbox.get('late-fyi-failed'), undefined, 'an fyi asks nothing: its sender is not told');
      assert.equal(hq.inbox.open().filter((i) => i.kind === 'delivery_failure').length, 0, 'a forward is no failure card');
    } finally { await env.cleanup(); }
  }
  // No echo (Codex): a message it was given before the close, and worked after, is read. The end of its shift marks it
  // `seen` only then, and that is no reason to pass it on.
  {
    const env = await makeEnv();
    try {
      const { hq } = env;
      const { id, worker } = await liveTaskWorker(env, 'קודקס');
      hq.mailbox.tell({ msg_id: 'codex-read', to: worker, body: 'תפרוס אחרי ה-GO' });
      await until(() => hq.mailbox.get('codex-read')!.state === 'delivered', 'codex-read delivered');
      env.clock.advance(1000);
      const stop = hq.shifts.stop.bind(hq.shifts);
      hq.shifts.stop = async (...a: Parameters<typeof stop>) => {
        env.clock.advance(1000);
        hq.store.db.prepare(`UPDATE messages SET state = 'seen', seen_at = ? WHERE id = 'codex-read'`).run(hq.store.now());
        return stop(...a);
      };
      await hq.scheduler.completeTask(id);
      await quiet(env);
      assert.equal(hq.mailbox.get('codex-read')!.state, 'seen', 'what it read is not acted on twice');
      assert.equal(hq.mailbox.get('codex-read-fwd'), undefined);
    } finally { await env.cleanup(); }
  }
});

test('words he wrote under a quote answer only what he quoted (24/12, task 3810)', async () => {
  // The two ways a quote arrives: with the id of what he quoted, and as text only (an app from before task 3810).
  const said = '> סיימתי עם הדוח\n\n';
  const quotes: { name: string; quote?: string; ref: string | null }[] = [
    { name: 'id', quote: 'w-1', ref: 'w-1' },
    { name: 'the engine id of a streamed answer', quote: 'msg_stream', ref: 'w-2' },
    { name: 'an id hq does not know', quote: 'toolu_1', ref: null },
    { name: 'text only', ref: null },
  ];
  const env = await makeEnv();
  try {
    const { hq } = env;
    hq.mailbox.tell({ msg_id: 'w-1', from: 'eli', to: 'owner', body: 'סיימתי עם הדוח' });
    hq.mailbox.tell({ msg_id: 'w-2', from: 'eli', to: 'owner', body: 'סיימתי עם הדוח', text_ref: 'msg_stream' });
    let i = 0;
    for (const word of ['כן', 'לא', 'מאשר, תפרוס', 'לשלם מחר']) for (const q of quotes) for (const asks of [0, 1, 2]) for (const gos of [0, 1, 2]) {
      const at = `«${word}», ${q.name}, ${asks} asks, ${gos} GOs`;
      const id = `o-${++i}`;
      const open = Array.from({ length: asks }, (_, n) => hq.mailbox.ask({ msg_id: `q-${i}-${n}`, from: 'eli', question: `שאלה ${n}?`, blocking: true }).id);
      const cards = Array.from({ length: gos }, (_, n) => hq.inbox.add({ kind: 'go', from_identity: 'eli', title: `GO ${i}-${n}`, blocking: true, ref: `eli-1:go${i}-${n}` }).id);
      const m = hq.mailbox.tell({ msg_id: id, from: 'owner', to: 'eli', body: said + word, chat: true, quote: q.quote });
      assert.deepEqual([m.id, m.kind, m.body, m.ref], [id, 'tell', said + word, q.ref], at);
      for (const a of open) assert.equal(hq.mailbox.getAsk(a)!.state, 'open', at);
      for (const c of cards) {
        assert.equal(hq.inbox.get(c)!.state, 'open', at);
        // Nor may the worker close the card on the strength of it.
        assert.throws(() => hq.mailbox.closeGo(`inbox-${c}`, 'approved_in_chat', 'eli', id), /quotes another message/, at);
      }
      const header = hq.mailbox.envelope(m);
      assert.ok(header.includes('> סיימתי עם הדוח') && header.includes(' · ref: ') === !!q.ref, at);
      for (const a of open) hq.mailbox.withdraw(a);
      for (const c of cards) hq.inbox.resolve(c);
    }
  } finally { await env.cleanup(); }
});

test('a reply typed in a notification, from an app that does not say which, answers nothing else', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const id = (n: number) => `app-0f8fad5b-d9cb-469f-a165-70867728950${n}`;
    const go = hq.inbox.add({ kind: 'go', from_identity: 'eli', title: 'GO: פריסה', blocking: true, ref: 'eli-1:go' });
    for (const [n, body] of ['כן', 'לא'].entries()) {
      assert.equal(hq.mailbox.tell({ msg_id: id(n), from: 'owner', to: 'eli', body, chat: true }).id, id(n));
      assert.equal(hq.inbox.get(go.id)!.state, 'open');
      assert.throws(() => hq.mailbox.closeGo('eli-1:go', 'approved_in_chat', 'eli', id(n)), /quotes another message/);
    }
    hq.mailbox.ask({ msg_id: 'q-1', from: 'eli', question: 'לשלם?', blocking: true });
    assert.equal(hq.mailbox.tell({ msg_id: id(3), from: 'owner', to: 'eli', body: 'כן', chat: true }).id, id(3));
    assert.equal(hq.mailbox.getAsk('q-1')!.state, 'open');
    // One that says which: on the question's own notification it is the answer.
    const item = hq.inbox.open().find((i) => i.ref === 'q-1')!;
    hq.mailbox.tell({ msg_id: id(4), from: 'owner', to: 'eli', body: 'כן', chat: true, quote: `inbox-${item.id}` });
    assert.equal(hq.mailbox.getAsk('q-1')!.state, 'answered');
    assert.equal(hq.inbox.get(go.id)!.state, 'open');
  } finally { await env.cleanup(); }
});

test('quoting the question or the GO itself answers it, also when others are open', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const tell = (id: string, body: string, o: { quote?: string; ref?: string } = {}) => hq.mailbox.tell({ msg_id: id, from: 'owner', to: 'eli', body, chat: true, ...o });
    for (const id of ['q-1', 'q-2']) hq.mailbox.ask({ msg_id: id, from: 'eli', question: `${id}?`, blocking: true });
    const go = (n: string) => hq.inbox.add({ kind: 'go', from_identity: 'eli', title: `GO ${n}`, blocking: true, ref: `eli-1:${n}` });
    const [a, b, c] = [go('a'), go('b'), go('c')];
    const state = (x: { id: number }) => hq.inbox.get(x.id)!.state;

    tell('o-1', '> q-1?\n\nכן', { quote: 'q-1' });
    assert.deepEqual([hq.mailbox.getAsk('q-1')!.state, hq.mailbox.getAsk('q-1')!.answer], ['answered', 'כן'], 'his words, without the quoted line');
    assert.equal(hq.mailbox.getAsk('q-2')!.state, 'open');
    // One question is open: a GO he points at is still the GO, not that question.
    tell('o-2', '> GO a\n\nכן', { quote: `inbox-${a.id}` });
    tell('o-3', 'לא', { ref: 'eli-1:b' });
    tell('o-4', '> GO c\n\nלמה?', { quote: `inbox-${c.id}` });
    assert.deepEqual([a, b, c].map(state), ['resolved', 'resolved', 'open']);
    assert.equal(hq.mailbox.getAsk('q-2')!.state, 'open');
    const declined = hq.store.eventsAfter(0, 1000).filter((e) => e.type === 'inbox.completed').map((e) => (e.data as { declined: boolean }).declined);
    assert.deepEqual(declined, [false, true]);

    // A card that is closed already: his words are a message, and not the answer to the ones still open.
    assert.equal(tell('o-5', '> q-1?\n\nבעצם לא', { quote: 'q-1' }).id, 'o-5');
    assert.equal(tell('o-6', '> GO a\n\nכן', { quote: `inbox-${a.id}` }).id, 'o-6');
    assert.deepEqual([hq.mailbox.getAsk('q-2')!.state, state(c)], ['open', 'open']);

    // From the notification of another item: about that item, which the worker sees named.
    const inc = hq.inbox.add({ kind: 'incident', from_identity: 'eli', title: 'השרת נפל', body: 'x' });
    const m = tell('o-7', 'כן', { quote: `inbox-${inc.id}` });
    assert.deepEqual([m.id, m.ref, hq.mailbox.getAsk('q-2')!.state, state(c)], ['o-7', `inbox-${inc.id}`, 'open', 'open']);
    assert.match(hq.mailbox.envelope(m), /\n> השרת נפל\n\nכן/);

    // Plain words, and words from the task page (ref task-N), go where they did.
    tell('o-8', 'לשלם', { ref: 'task-9' });
    assert.equal(hq.mailbox.getAsk('q-2')!.state, 'answered');
    tell('o-9', 'כן', { ref: 'task-9' });
    assert.equal(state(c), 'open', 'a yes from a task page approves nothing');
    tell('o-10', 'כן');
    assert.equal(state(c), 'resolved');
  } finally { await env.cleanup(); }
});

test('a message sent twice changes nothing after the first time, also across a restart of hq (#749)', async () => {
  const env = await makeEnv();
  let again: Hq | undefined;
  try {
    let hq = env.hq;
    // All that a message can change by being decided: the questions, the cards, and what is stored or announced for it.
    const snapshot = () => ({
      asks: hq.store.db.prepare('SELECT id, state, answer FROM asks ORDER BY id').all(),
      inbox: hq.store.db.prepare('SELECT id, state, body FROM inbox ORDER BY id').all(),
      messages: hq.store.db.prepare(`SELECT id, body FROM messages WHERE from_identity IN ('owner', 'yoav') OR kind = 'answer' ORDER BY id`).all(),
      events: hq.store.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE type IN ('ask.answered', 'ask.cancelled', 'inbox.completed')`).get(),
    });
    type Sent = { at: string; req: Parameters<Hq['mailbox']['tell']>[0]; got: string };
    const sent: Sent[] = [];
    const resend = (s: Sent, when: string) => {
      const before = snapshot();
      assert.equal(hq.mailbox.tell(s.req).id, s.got, `${s.at}, ${when}: the same message comes back`);
      assert.deepEqual(snapshot(), before, `${s.at}, ${when}`);
    };
    hq.mailbox.tell({ msg_id: 'w-1', from: 'eli', to: 'owner', body: 'סיימתי עם הדוח' });
    let i = 0;
    let answers = 0;
    for (const word of ['כן', 'לא', 'למה?']) for (const asks of [0, 1, 2]) for (const gos of [0, 1, 2]) for (const about of ['nothing', 'a message', 'the question', 'the GO', 'the GO by ref']) {
      if ((about === 'the question' && !asks) || (about.startsWith('the GO') && !gos)) continue;
      const n = ++i;
      const open = Array.from({ length: asks }, (_, k) => hq.mailbox.ask({ msg_id: `q-${n}-${k}`, from: 'eli', question: `שאלה ${k}?`, blocking: true }).id);
      const cards = Array.from({ length: gos }, (_, k) => hq.inbox.add({ kind: 'go', from_identity: 'eli', title: `GO ${n}-${k}`, blocking: true, ref: `eli-1:go${n}-${k}` }).id);
      const quote = { nothing: undefined, 'a message': 'w-1', 'the question': open[0], 'the GO': `inbox-${cards[0]}`, 'the GO by ref': undefined }[about];
      const req = { msg_id: `o-${n}`, from: 'owner', to: 'eli', chat: true, quote, body: quote ? `> ציטוט\n\n${word}` : word,
        ref: about === 'the GO by ref' ? `eli-1:go${n}-0` : undefined };
      const s = { at: `«${word}» on ${about}, ${asks} asks, ${gos} GOs`, req, got: hq.mailbox.tell(req).id };
      if (s.got !== req.msg_id) answers++;
      sent.push(s);
      resend(s, 'at once');
      for (const a of open) hq.mailbox.withdraw(a);
      for (const c of cards) hq.inbox.resolve(c);
    }
    assert.ok(answers > 20, `the cases reach the answers (${answers})`);

    // hq's own question has no message to give back: sent again, its answer is not stored as one (it may be a login code).
    hq.mailbox.ask({ msg_id: 'hq-code', from: 'hq', question: 'קוד?' });
    const code = { msg_id: 'o-code', from: 'owner', to: 'hq', chat: true, quote: 'hq-code', body: '> קוד?\n\n123456' };
    for (let k = 0; k < 2; k++) assert.equal(hq.mailbox.tell(code), undefined);
    assert.equal(hq.store.db.prepare(`SELECT 1 FROM messages WHERE body LIKE '%123456%'`).get(), undefined);

    // The manager's decision in his place is an answer too.
    hq.mailbox.ask({ msg_id: 'q-esc', from: 'eli', question: 'לפרוס?', blocking: true });
    hq.store.db.prepare(`UPDATE asks SET state = 'escalated' WHERE id = 'q-esc'`).run();
    const decided = { msg_id: 'y-1', from: 'yoav', to: 'eli', ref: 'q-esc', body: 'החלטתי במקומך: כן, כי קטן' };
    sent.push({ at: 'a decision of the manager', req: decided, got: hq.mailbox.tell(decided).id });
    assert.notEqual(sent.at(-1)!.got, 'y-1');
    resend(sent.at(-1)!, 'at once');

    // Days later, on a new hq: one open GO, then one open question. Whatever was sent before touches neither.
    await env.hq.stop();
    hq = again = new Hq(env.hq.cfg, { launcher: env.launcher, now: env.clock.now, telegram: async () => {}, webPush: async () => {} });
    const go = hq.inbox.add({ kind: 'go', from_identity: 'eli', title: 'GO: פריסה', blocking: true, ref: 'eli-1:last' });
    for (const s of sent) resend(s, 'after a restart, a GO open');
    assert.equal(hq.inbox.get(go.id)!.state, 'open');
    hq.inbox.resolve(go.id);
    hq.mailbox.ask({ msg_id: 'q-last', from: 'eli', question: 'לשלם?', blocking: true });
    for (const s of sent) resend(s, 'after a restart, a question open');
    assert.equal(hq.mailbox.getAsk('q-last')!.state, 'open');
    // A new message is still the answer.
    hq.mailbox.tell({ msg_id: 'o-new', from: 'owner', to: 'eli', body: 'כן', chat: true });
    assert.equal(hq.mailbox.getAsk('q-last')!.state, 'answered');
  } finally { await again?.stop(); await env.cleanup(); }
});

/** A task worker on its open task, opened by eli and reporting to [boss]. */
function openWorker(env: TestEnv, title: string, boss = 'eli', state = 'running'): { id: number; worker: string } {
  const { hq } = env;
  const t = hq.scheduler.addTask({ title, project: 'agent-company', labels: ['opened-by:eli'] });
  const worker = `agent-company-t${t.id}`;
  hq.store.db.prepare(`INSERT INTO identities (id, name, team_kind, project, reports_to, lifecycle, source, updated_at)
    VALUES (?, 'אביב', 'task', 'agent-company', ?, 'ephemeral', 'runtime', 0)`).run(worker, boss);
  hq.store.db.prepare('UPDATE tasks SET identity = ?, state = ?, started_at = 1 WHERE id = ?').run(worker, state, t.id);
  return { id: t.id, worker };
}

test('a question open when its task ends passes to the one responsible, however the task ended', async () => {
  type Env = Awaited<ReturnType<typeof makeEnv>>;
  const live = async (env: Env, worker: string) => {
    env.hq.mailbox.tell({ msg_id: `warm-${worker}`, from: 'hq', to: worker, kind: 'system', body: 'שלום' });
    await until(() => env.hq.shifts.current(worker)?.state === 'live', 'live');
    env.hq.store.db.prepare('UPDATE shifts SET task_id = (SELECT id FROM tasks WHERE identity = shifts.identity) WHERE identity = ?').run(worker);
  };
  const op = (name: string, args: Record<string, unknown>, id: string, identity: string) =>
    ({ v: 1, id, ts: new Date().toISOString(), identity, shift: `${identity}-1`, sessionId: null, op: name, args });
  const ways: { name: string; close: (env: Env, id: number, worker: string) => Promise<unknown> | unknown; state?: string; go?: boolean }[] = [
    { name: 'closed with no shift', close: (env, id) => env.hq.scheduler.completeTask(id) },
    { name: 'close_team', close: (env, id) => env.hq.ingest.receive(op('close_team', { team: `t${id}`, reason: 'בוטל' }, 'eli-1:c', 'eli')) },
    { name: 'status done, after the merge', close: async (env, id, worker) => { await live(env, worker); await env.hq.scheduler.finishByWorker(id, worker, 'done-op'); } },
    { name: 'its shift ended as done', close: async (env, _id, worker) => { await live(env, worker); await env.hq.shifts.stop(env.hq.shifts.current(worker)!.id, 'task_done'); } },
    { name: 'its issue closed while it waited in the queue', state: 'queued', go: true, close: (env, id) => env.hq.scheduler.setTaskState(id, 'closed') },
  ];
  for (const way of ways) {
    const env = await makeEnv();
    try {
      const { hq } = env;
      hq.store.setToggle('scheduler', false);
      const { id, worker } = openWorker(env, 'צבע הכפתור', 'eli', way.state);
      hq.mailbox.ask({ msg_id: 'q-color', from: worker, headline: 'איזה צבע לכפתור?', question: 'הכפתור במסך הבית', options: ['כחול', 'ירוק'] });
      hq.mailbox.ask({ msg_id: `model-low-${worker}`, from: worker, question: 'ירידת מודל. איך להמשיך?' });
      hq.mailbox.ask({ msg_id: 'q-other', from: 'amit', question: 'של עובד אחר' });
      if (way.go) hq.inbox.add({ kind: 'go', from_identity: worker, title: 'GO: פריסה', blocking: true, ref: 'go-1' });
      await way.close(env, id, worker);
      await until(() => ['done', 'closed'].includes(hq.scheduler.task(id)!.state) && !!hq.mailbox.get('q-color-handover-eli'), `${way.name}: handed over`);

      if (way.go) assert.equal(hq.mailbox.get(`task-${id}-go-handover`)?.to_identity, 'eli', `${way.name}: an open GO too`);
      const h = hq.mailbox.get('q-color-handover-eli')!;
      assert.equal(h.to_identity, 'eli', way.name);
      for (const part of [worker, 'איזה צבע לכפתור?', 'הכפתור במסך הבית', 'כחול / ירוק', 'צבע הכפתור', 'withdraw_ask(ask="q-color")']) assert.ok(h.body.includes(part), `${way.name}: the handover says ${part}`);
      assert.equal(hq.mailbox.getAsk('q-color')!.state, 'open', `${way.name}: still his to answer`);
      assert.ok(hq.inbox.mine().some((i) => i.ref === 'q-color'));
      assert.equal(hq.mailbox.get(`model-low-${worker}-handover-eli`)!.to_identity, 'eli', `${way.name}: the one hq asked in its name too`);
      assert.equal(hq.mailbox.get('q-other-handover-amit'), undefined, 'a standing worker keeps its question');

      // His answer in the closed worker's conversation, in his words.
      hq.mailbox.tell({ msg_id: 'o-1', from: 'owner', to: worker, body: 'ירוק', chat: true });
      const a = hq.mailbox.get('q-color-answer')!;
      assert.equal(a.to_identity, 'eli', way.name);
      for (const part of ['ירוק', 'אביב', 'איזה צבע לכפתור?', 'הכפתור במסך הבית', 'צבע הכפתור']) assert.ok(a.body.includes(part), `${way.name}: the answer says ${part}`);
      assert.equal(hq.mailbox.getAsk('q-color')!.state, 'answered');
      assert.equal(undeliveredEvents(env, 'q-color-answer').length, 0);
    } finally { await env.cleanup(); }
  }
});

test('a question open when its task ends: a shift that died mid-task keeps it, one read after the close passes on', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.store.setToggle('scheduler', false);
    const { id, worker } = openWorker(env, 'משימה');
    hq.mailbox.ask({ msg_id: 'q-1', from: worker, question: 'ראשונה?' });
    hq.mailbox.tell({ msg_id: 'warm', from: 'hq', to: worker, kind: 'system', body: 'שלום' });
    await until(() => hq.shifts.current(worker)?.state === 'live', 'live');
    await launcher.kill(hq.shifts.current(worker)!.id);
    await until(() => !hq.shifts.current(worker), 'dead');
    assert.equal(hq.mailbox.get('q-1-handover-eli'), undefined, 'the task goes on, and the worker with it');
    hq.mailbox.answer('q-1', 'כן');
    assert.equal(hq.mailbox.get('q-1-answer')!.to_identity, worker);

    await hq.scheduler.completeTask(id);
    hq.mailbox.ask({ msg_id: 'q-late', from: worker, question: 'נכתבה לפני הסגירה ונקראה אחריה?' });
    assert.equal(hq.mailbox.get('q-late-handover-eli')!.to_identity, 'eli');
  } finally { await env.cleanup(); }
});

test('a question passed to a task worker that closes too goes on to the next one responsible', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    hq.store.setToggle('scheduler', false);
    const mid = openWorker(env, 'אמצע');
    const asker = openWorker(env, 'צבע הכפתור', mid.worker);
    hq.store.db.prepare('UPDATE tasks SET labels = ? WHERE id = ?').run(JSON.stringify([`opened-by:${mid.worker}`]), asker.id);
    hq.mailbox.ask({ msg_id: 'q-1', from: asker.worker, question: 'איזה צבע לכפתור?' });
    const heard = () => (hq.store.db.prepare(`SELECT to_identity t FROM messages WHERE id LIKE 'q-1-handover-%' ORDER BY rowid`).all() as { t: string }[]).map((r) => r.t);
    await hq.scheduler.completeTask(asker.id);
    assert.deepEqual(heard(), [mid.worker]);
    await hq.scheduler.completeTask(mid.id);
    const next = hq.mailbox.responsibleFor(asker.worker)!;
    assert.ok(next && next !== mid.worker);
    assert.deepEqual(heard(), [mid.worker, next]);
    assert.match(hq.mailbox.get(`q-1-handover-${next}`)!.body, /איזה צבע לכפתור\?/);
    // Any other task that ends says nothing again.
    await hq.scheduler.completeTask(openWorker(env, 'אחרת').id);
    assert.deepEqual(heard(), [mid.worker, next]);
    hq.mailbox.answer('q-1', 'ירוק');
    assert.equal(hq.mailbox.get('q-1-answer')!.to_identity, next);
  } finally { await env.cleanup(); }
});

test('an answer its asker never took before the close reaches the one responsible with the question it answers', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.store.setToggle('scheduler', false);
    launcher.fail = true;
    const { id, worker } = openWorker(env, 'משימה');
    hq.mailbox.ask({ msg_id: 'q-1', from: worker, question: 'איזה צבע לכפתור?' });
    hq.mailbox.answer('q-1', 'ירוק');
    hq.store.db.prepare(`UPDATE messages SET state = 'queued', error = NULL WHERE id = 'q-1-answer'`).run();
    await hq.scheduler.completeTask(id);
    const fwd = hq.mailbox.get('q-1-answer-fwd')!;
    assert.equal(fwd.to_identity, 'eli');
    assert.match(fwd.body, /ירוק/);
    assert.match(fwd.body, /איזה צבע לכפתור\?/);

    // The manager's decision in his place, the same.
    const b = openWorker(env, 'עוד משימה');
    hq.mailbox.ask({ msg_id: 'q-2', from: b.worker, question: 'לפרוס?', blocking: true });
    hq.mailbox.escalate(hq.mailbox.getAsk('q-2')!, 'בדיקה');
    hq.mailbox.tell({ msg_id: 'y-1', from: 'yoav', to: b.worker, ref: 'q-2', body: 'החלטתי במקומך: כן, כי קטן' });
    hq.store.db.prepare(`UPDATE messages SET state = 'queued', error = NULL WHERE id = 'q-2-answer'`).run();
    await hq.scheduler.completeTask(b.id);
    const decided = hq.mailbox.get('q-2-answer-fwd')!;
    assert.deepEqual([decided.from_identity, decided.to_identity], ['yoav', 'eli']);
    assert.match(decided.body, /כי קטן[\s\S]*לפרוס\?/);
    assert.equal(hq.mailbox.get('q-2-answer-failed'), undefined, 'not a bounce to the manager');
  } finally { await env.cleanup(); }
});

test('a question is closed only by its asker, their manager, whoever is responsible for its closed task, or the company manager', async () => {
  for (const closed of [true, false]) {
    const env = await makeEnv();
    try {
      const { hq } = env;
      hq.store.setToggle('scheduler', false);
      const { id, worker } = openWorker(env, 'משימה', 'ac-ceo');
      const peer = openWorker(env, 'אחרת').worker;
      const names = ['ac-ceo', 'yoav', 'eli', worker];
      for (const who of names) hq.mailbox.ask({ msg_id: `q-${who}`, from: worker, question: `שאלה ${who}?` });
      if (closed) await hq.scheduler.completeTask(id);
      let n = 0;
      const withdraw = (ask: string, by: string) => hq.ingest.receive({ v: 1, id: `${by}-1:w${n++}`, ts: new Date().toISOString(), identity: by, shift: `${by}-1`, sessionId: null, op: 'withdraw_ask', args: { ask, note: 'הוחלט אחרת' } });
      for (const by of ['amit', peer, ...(closed ? [] : ['eli'])]) {
        await assert.rejects(() => withdraw('q-yoav', by), (e: { status?: number }) => e.status === 403, `${by} may not`);
      }
      assert.equal(hq.mailbox.getAsk('q-yoav')!.state, 'open');
      await assert.rejects(() => withdraw('nope', 'yoav'), (e: { status?: number }) => e.status === 404);
      for (const by of names) {
        if (by === 'eli' && !closed) continue; // it opened the task, but the worker is there and does not report to it
        const card = hq.inbox.open().find((i) => i.ref === `q-${by}`)!;
        assert.deepEqual((await withdraw(by === 'yoav' ? `inbox-${card.id}` : `q-${by}`, by)).result, { withdrawn: true }, by);
        assert.equal(hq.mailbox.getAsk(`q-${by}`)!.state, 'cancelled');
        assert.equal(hq.inbox.get(card.id)!.state, 'dismissed');
        // Whoever would have got the answer hears that none is coming, unless it closed the question itself.
        const target = closed ? 'eli' : worker;
        assert.equal(hq.mailbox.get(`q-${by}-withdrawn`)?.to_identity, by === target ? undefined : target, `${by}, closed=${closed}`);
      }
      assert.deepEqual((await withdraw('q-yoav', 'yoav')).result, { withdrawn: false }, 'a second time changes nothing');
      hq.mailbox.ask({ msg_id: 'hq-login', from: 'hq', question: 'קוד?' });
      await assert.rejects(() => withdraw('hq-login', 'yoav'), (e: { status?: number }) => e.status === 404, 'hq\'s own question');
    } finally { await env.cleanup(); }
  }
});

test('the manager decides an escalated question of a closed worker, and the one responsible hears the decision', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    hq.store.setToggle('scheduler', false);
    const { id, worker } = openWorker(env, 'משימה');
    hq.mailbox.ask({ msg_id: 'q-1', from: worker, question: 'לפרוס?', blocking: true });
    await hq.scheduler.completeTask(id);
    assert.equal(hq.ingest.reach({ identity: 'yoav', to: worker, ref: 'q-1' }).refused, true, 'not his to decide yet');
    hq.mailbox.escalate(hq.mailbox.getAsk('q-1')!, 'בדיקה');
    assert.equal(hq.ingest.reach({ identity: 'yoav', to: worker, ref: 'q-1' }).refused, false);
    assert.equal(hq.ingest.reach({ identity: 'yoav', to: worker }).refused, true, 'only on the question');
    assert.equal(hq.ingest.reach({ identity: 'amit', to: worker, ref: 'q-1' }).refused, true, 'only the manager');
    hq.mailbox.tell({ msg_id: 'y-1', from: 'yoav', to: worker, ref: 'q-1', body: 'החלטתי במקומך: כן, כי קטן' });
    assert.equal(hq.mailbox.getAsk('q-1')!.answered_by, 'manager');
    assert.equal(hq.mailbox.get('q-1-answer')!.to_identity, 'eli');
    assert.match(hq.mailbox.get('q-1-answer')!.body, /כי קטן/);

    // The manager is the one responsible itself: its decision wakes no one, itself included.
    const own = openWorker(env, 'של המנהל');
    hq.store.db.prepare(`UPDATE tasks SET labels = '["opened-by:yoav"]' WHERE id = ?`).run(own.id);
    hq.mailbox.ask({ msg_id: 'q-2', from: own.worker, question: 'לפרוס?', blocking: true });
    await hq.scheduler.completeTask(own.id);
    assert.equal(hq.mailbox.get('q-2-handover-yoav')!.to_identity, 'yoav');
    hq.mailbox.escalate(hq.mailbox.getAsk('q-2')!, 'בדיקה');
    hq.mailbox.tell({ msg_id: 'y-2', from: 'yoav', to: own.worker, ref: 'q-2', body: 'החלטתי במקומך: לא, כי גדול' });
    assert.equal(hq.mailbox.getAsk('q-2')!.state, 'answered');
    assert.equal(hq.mailbox.get('q-2-answer')!.to_identity, 'hq');
    assert.equal(hq.mailbox.get('y-2'), undefined);
  } finally { await env.cleanup(); }
});
