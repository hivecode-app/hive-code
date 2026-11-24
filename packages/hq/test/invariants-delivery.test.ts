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
        { name: 'held by the CLI of an ended shift', who, m: { state: 'delivered', shift: `${who}-1`, deliveredAt: t0 - 8500, held: 1 }, pending: true },
        { name: 'taken as held, its exit unknown', who, m: { state: 'delivered', shift: `${who}-1`, deliveredAt: t0 - 8500, held: 2 }, pending: true },
        { name: 'seen', who, m: { state: 'seen', shift: cur ?? `${who}-1`, deliveredAt: t0 - 8500 }, pending: false },
        { name: 'handled', who, m: { state: 'handled' }, pending: false },
        { name: 'failed', who, m: { state: 'failed' }, pending: false },
      );
      if (cur) {
        cases.push({ name: 'delivered to the live shift, unread', who, m: { state: 'delivered', shift: cur, deliveredAt: t0 - 2000 }, pending: true },
          { name: 'delivered to the live shift before its last event', who, m: { state: 'delivered', shift: cur, deliveredAt: t0 - 5000 }, pending: false },
          // Held for a resume, and the shift is up again: the CLI has it back, and the live shift's rule holds.
          { name: 'held, its shift live again, unread', who, m: { state: 'delivered', shift: cur, deliveredAt: t0 - 2000, held: 1 }, pending: true },
          { name: 'held, its shift live again, past its last event', who, m: { state: 'delivered', shift: cur, deliveredAt: t0 - 5000, held: 1 }, pending: false });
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
    // The one exception: what the CLI holds in its own queue at exit stays with it, and its resume delivers it once.
    hq.mailbox.tell({ msg_id: 'd-held', from: 'yoav', to: 'eli', body: 'בתור של ה-CLI' });
    await until(() => hq.mailbox.get('d-held')!.state === 'delivered', 'held delivered');
    const host = launcher.hosts.get('eli-1')!;
    launcher.disks.get('eli-1')!.cliQueue = ['d-held'];
    host.push({ t: 'lifecycle', ts: host.iso(), state: 'exited', exitCode: 1, error: 'crashed', heldByCli: ['d-held'] } as Parameters<typeof host.push>[0]);
    await until(() => hq.shifts.get('eli-1')!.state === 'ended', 'eli ended again');
    const stuck = () => (hq.store.db as Db).prepare(`SELECT m.id FROM messages m WHERE m.state = 'delivered' AND m.to_identity != 'owner'
      AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.id = m.shift_id AND s.state IN ('starting','live'))`).pluck().all();
    assert.deepEqual(stuck(), ['d-held'], 'only what the CLI holds waits, for its resume');
    assert.equal(hq.mailbox.get('d-held')!.shift_id, 'eli-1');
    assert.equal(hq.mailbox.get('d-held')!.state, 'delivered', 'held by the CLI: not put back');
    await hq.shifts.request('eli', { reason: 'resurrect' });
    await until(() => hq.shifts.get('eli-1')!.state === 'live', 'eli resumed');
    assert.equal(launcher.launches.at(-1)!.resume, true);
    await quiet(env);
    assert.ok(!launcher.hosts.get('eli-1')!.sent.some((x) => x.msgId === 'd-held'), 'a resume got it from the CLI, and again on stdin');
    // The CLI re-injects it and begins on it: it is over, and the end of this run leaves nothing behind.
    launcher.hosts.get('eli-1')!.deliveryState('d-held', 'started');
    await until(() => hq.mailbox.get('d-held')!.state === 'seen', 'the resume began on it');
    await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
    assert.deepEqual(stuck(), []);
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

test('no message stays delivered after its shift ended: a stop waits to know what the CLI holds, and never sends it twice', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const sentTo = (shift: string, id: string) => launcher.hosts.get(shift)!.sent.filter((x) => x.msgId === id).length;
    // An account switch (B.7) stops the run and resumes the same session. The host answers the stop at once, and only
    // its exit says what claude held: that one the resume re-injects itself, the other one it never took goes again.
    hq.mailbox.tell({ msg_id: 'h-held', from: 'yoav', to: 'eli', body: 'בתור של ה-CLI' });
    hq.mailbox.tell({ msg_id: 'h-lost', from: 'yoav', to: 'eli', body: 'לא נלקחה' });
    await until(() => ['h-held', 'h-lost'].every((id) => hq.mailbox.get(id)!.state === 'delivered'), 'delivered');
    const h1 = launcher.hosts.get('eli-1')!;
    h1.heldOnExit = ['h-held'];
    await hq.shifts.relaunch('eli-1', 'account_switch', hq.shifts.get('eli-1')!.started_at, { reason: 'account_switch' });
    await until(() => hq.shifts.get('eli-1')?.state === 'live', 'resumed');
    assert.equal(launcher.launches.at(-1)!.resume, true);
    await until(() => sentTo('eli-1', 'h-lost') === 1, 'the one it never took goes again');
    await quiet(env);
    assert.equal(sentTo('eli-1', 'h-held'), 0, 'held by the CLI, and sent again on the resume');
    assert.equal(hq.mailbox.get('h-held')!.state, 'delivered');

    // A host that never reports its exit (killed): what claude held is not known, so nothing unread is sent again on
    // a resume (taken as held, 2). A new session (not a resume) does not have it: it gets what was not read at its
    // start, and what the engine worked on after it is read, never sent again (invariant 6).
    hq.mailbox.tell({ msg_id: 'k-1', from: 'yoav', to: 'eli', body: 'לפני ההריגה' });
    await until(() => hq.mailbox.get('k-1')!.state === 'delivered' && hq.mailbox.get('k-1')!.shift_id === 'eli-1', 'k-1 delivered');
    const h2 = launcher.hosts.get('eli-1')!;
    // The engine works after it: on Claude, with the exit unknown, that is no evidence yet (only an answer would be).
    h2.event({ kind: 'text', text: 'עובד על זה', messageId: 'a-k' });
    await quiet(env);
    hq.mailbox.tell({ msg_id: 'k-2', from: 'yoav', to: 'eli', body: 'רגע לפני' });
    await until(() => hq.mailbox.get('k-2')!.state === 'delivered', 'k-2 delivered');
    h2.silentExit = true;
    await hq.shifts.stop('eli-1', 'stuck', hq.shifts.get('eli-1')!.started_at);
    for (const id of ['k-1', 'k-2']) {
      assert.deepEqual(hq.store.db.prepare(`SELECT state, held_by_cli FROM messages WHERE id = ?`).get(id), { state: 'delivered', held_by_cli: 2 }, `${id}: unknown, taken as held`);
    }
    await hq.shifts.request('eli', { reason: 'rotation', forceNew: true });
    assert.equal(launcher.launches.at(-1)!.resume, false);
    await until(() => (launcher.hosts.get('eli-2')?.sent ?? []).some((x) => x.msgId === 'k-2'), 'a new session gets what was not read');
    await quiet(env);
    assert.equal(hq.mailbox.get('k-1')!.state, 'seen');
    assert.ok(!launcher.hosts.get('eli-2')!.sent.some((x) => x.msgId === 'k-1'), 'read, and sent again to the new session');

    // hq's nudge to the shift that ended is over with it: never the first prompt of the next one.
    hq.mailbox.tell({ msg_id: 'nudge-eli-2-1', from: 'hq', to: 'eli', kind: 'system', body: 'לא היה אירוע 10 דקות' });
    await until(() => hq.mailbox.get('nudge-eli-2-1')!.state === 'delivered', 'nudge delivered');
    await hq.shifts.stop('eli-2', 'stuck', hq.shifts.get('eli-2')!.started_at);
    assert.equal(hq.mailbox.get('nudge-eli-2-1')!.state, 'failed');
  } finally { await env.cleanup(); }

  // Codex has no queue of its own (the host reads what is held from Claude's transcript only): an unknown exit there
  // is no reason to hold it, and it goes again, or it would wait for a delivery that never comes.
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

test('no message stays delivered after its shift ended: what was taken as held has an end', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    const sentTo = (id: string) => launcher.hosts.get('eli-1')!.sent.filter((x) => x.msgId === id).length;
    // An exit that was never reported, after the engine worked on it: it is taken as held, though its CLI is done with it.
    hq.mailbox.tell({ msg_id: 'e-1', from: 'yoav', to: 'eli', body: 'תבדוק' });
    await until(() => hq.mailbox.get('e-1')!.state === 'delivered', 'delivered');
    const h1 = launcher.hosts.get('eli-1')!;
    h1.event({ kind: 'text', text: 'בודק', messageId: 'a-1' });
    h1.event({ kind: 'result', subtype: 'success', isError: false, text: 'בודק' });
    await quiet(env);
    launcher.disks.get('eli-1')!.cliQueue = [];
    h1.silentExit = true;
    await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
    assert.equal(hq.store.db.prepare(`SELECT held_by_cli FROM messages WHERE id = 'e-1'`).pluck().get(), 2);
    // The resume's host finds it not in the CLI's queue, at its start: it was read, never sent again.
    await hq.shifts.request('eli', { reason: 'resurrect' });
    await until(() => hq.shifts.get('eli-1')?.state === 'live', 'resumed');
    assert.equal(launcher.launches.at(-1)!.resume, true);
    await until(() => hq.mailbox.get('e-1')!.state === 'seen', 'sorted at the resume');
    assert.equal(hq.mailbox.get('e-1')!.error, null);
    for (let i = 0; i < 2; i++) { env.clock.advance(hq.cfg.timers.deliveryTimeoutMs + 1000); await hq.mailbox.sweep(); await quiet(env); }
    assert.equal(sentTo('e-1'), 0, 'sent again');
    assert.equal(hq.store.db.prepare(`SELECT held_by_cli FROM messages WHERE id = 'e-1'`).pluck().get(), 0);

    // One the CLI never got to: the resume's host does not find it either, and it goes again, once.
    hq.mailbox.tell({ msg_id: 'e-2', from: 'yoav', to: 'eli', body: 'עוד אחת' });
    await until(() => hq.mailbox.get('e-2')!.state === 'delivered' && sentTo('e-2') === 1, 'e-2 delivered');
    launcher.disks.get('eli-1')!.cliQueue = [];
    launcher.hosts.get('eli-1')!.silentExit = true;
    await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
    assert.equal(hq.store.db.prepare(`SELECT held_by_cli FROM messages WHERE id = 'e-2'`).pluck().get(), 2);
    await hq.shifts.request('eli', { reason: 'resurrect' });
    await until(() => sentTo('e-2') === 1 && hq.shifts.get('eli-1')?.state === 'live', 'resumed');
    await until(() => hq.mailbox.get('e-2')!.state === 'delivered' && hq.mailbox.get('e-2')!.held_by_cli === 0, 'sent again to the resume');
    await quiet(env);
    assert.equal(sentTo('e-2'), 1);

    // And the end of a run whose exit is known sorts what an earlier exit took as held and this CLI no longer holds.
    launcher.hosts.get('eli-1')!.silentExit = false;
    hq.store.db.prepare(`UPDATE messages SET held_by_cli = 1 WHERE id = 'e-2'`).run();
    await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
    assert.equal(hq.mailbox.get('e-2')!.state, 'queued');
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

test('a worker\'s wake is sent at its time, also with a held message waiting', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const db = hq.store.db;
    const t0 = clock.now();
    // amit rests on a task, and a message its CLI held for a resume waits (#555): pendingFor says mail is on the way.
    db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, kind, started_at, last_event_at, ended_at) VALUES ('amit-1', 'amit', 1, 'ended', 'work', ?, ?, ?)`).run(t0 - 9000, t0 - 8000, t0 - 7000);
    const task = hq.scheduler.addTask({ title: 'נח', project: 'agent-company' });
    db.prepare(`UPDATE tasks SET identity = 'amit', state = 'resting', updated_at = ? WHERE id = ?`).run(t0, task.id);
    db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, shift_id, delivered_at, held_by_cli, created_at)
      VALUES ('held-1', 'yoav', 'amit', 'בדיקה', 'delivered', 'amit-1', ?, 1, ?)`).run(t0 - 8500, t0 - 8600);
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
  // What reaches it while its shift stops, and what its CLI held for a resume that will not come: passed on.
  {
    const env = await makeEnv();
    try {
      const { hq, launcher } = env;
      const { id, worker } = await liveTaskWorker(env, 'פריסה');
      hq.mailbox.tell({ msg_id: 'held', to: worker, body: 'עוד משהו מקודם' });
      await until(() => hq.mailbox.get('held')!.state === 'delivered', 'held delivered');
      hq.store.db.prepare(`UPDATE messages SET held_by_cli = 1, created_at = 0 WHERE id = 'held'`).run();
      // One a resume gave it again and it read: `seen`, with its flag still set. Done with, not passed on.
      hq.mailbox.tell({ msg_id: 'read-held', to: worker, body: 'GO ישן שכבר בוצע' });
      await until(() => hq.mailbox.get('read-held')!.state === 'delivered', 'read-held delivered');
      hq.store.db.prepare(`UPDATE messages SET state = 'seen', seen_at = 0, held_by_cli = 1, created_at = 0 WHERE id = 'read-held'`).run();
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
