// suspend_team (suspend.ts): a lead puts a running task aside for an urgent one, which starts in its slot; the suspended
// task keeps its worktree and session, comes back by itself, and is never lost, also across an hq restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hq } from '../src/hq.ts';
import { hasPendingMail } from '../src/mailbox.ts';
import { openTasks } from '../src/open-tasks.ts';
import { HOLD_MAX_MS, LONG_MS } from '../src/suspend.ts';
import { recordTaskPr } from '../src/task-prs.ts';
import { charter, makeEnv, ORG_YAML, repo, until, type TestEnv } from './helpers.ts';

const ORG = ORG_YAML.replace('identities:\n', `  - {id: proj, kind: project, project: proj, symbol: domain, lead: proj-ceo, members: []}
  - {id: other, kind: project, project: other, symbol: domain, lead: other-ceo, members: []}
identities:
`) + `  - {id: proj-ceo, name: מאיה, title: מנכ"לית proj, symbol: architecture, team: proj, lifecycle: always-on}
  - {id: other-ceo, name: נועה, title: מנכ"לית other, symbol: architecture, team: other, lifecycle: always-on}
`;

/** A server with `slots` slots by maxSlots, which nothing but a task that ends or steps aside frees. */
async function env(slots: number): Promise<TestEnv & { op: (identity: string, op: string, args: Record<string, unknown>) => any; done: () => Promise<void> }> {
  const r = repo(), r2 = repo();
  const e = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout), other: charter(r2.checkout) } });
  e.cfg.capacity.maxSlots = slots;
  let n = 0;
  return { ...e,
    op: (identity, op, args) => e.hq.ingest.op({ id: `${identity}-1:${op}${++n}`, v: 1, ts: new Date().toISOString(), identity, shift: `${identity}-1`, sessionId: null, op, args }),
    done: async () => { await e.cleanup(); r.cleanup(); r2.cleanup(); } };
}
const add = (hq: Hq, title: string, priority: number, project = 'proj') => hq.scheduler.addTask({ title, project, priority, labels: [`opened-by:${project}-ceo`] });
const state = (hq: Hq, id: number) => hq.scheduler.task(id)!.state;
const running = (hq: Hq, id: number) => until(() => state(hq, id) === 'running' && !hq.scheduler.isStarting(id) && shiftOf(hq, id)?.state === 'live', `t${id} running`);
const shiftOf = (hq: Hq, id: number) => hq.shifts.current(hq.scheduler.task(id)!.identity!);
const reason = (hq: Hq, id: number) => openTasks(hq.store, hq.scheduler, hq.board()).find((t) => t.id === id)!;
const refused = (f: () => unknown, status: number, he: RegExp) => assert.throws(f, (e: any) => { assert.equal(e.status, status, e.message); assert.match(e.he, he); return true; });
/** The fake host does not begin a turn on its own: every message it took in was read. */
const read = (e: TestEnv, id: number) => {
  const cur = shiftOf(e.hq, id)!, h = e.launcher.hosts.get(cur.id)!;
  for (const [msg, d] of h.disk.delivered) if (d.state === 'delivered') h.deliveryState(msg, 'started');
};

test('the urgent task starts in the freed slot, and the suspended one comes back by itself in the same session and worktree', async () => {
  const e = await env(2);
  try {
    const { hq, op, launcher } = e;
    const a = add(hq, 'רגילה', 2), b = add(hq, 'חשובה', 1);
    await running(hq, a.id); await running(hq, b.id);
    const before = { worktree: hq.scheduler.task(a.id)!.worktree, session: shiftOf(hq, a.id)!.session_id };
    const u = add(hq, 'proj: תקלה דחופה', 0);
    await until(() => !!hq.mailbox.get(`task-${u.id}-urgent-wait`), 'the lead hears at once');
    const notice = hq.mailbox.get(`task-${u.id}-urgent-wait`)!;
    assert.equal(notice.to_identity, 'proj-ceo');
    assert.match(notice.body, new RegExp(`Worth suspending: t${a.id}, the least urgent`));
    assert.equal(state(hq, a.id), 'running', 'hq suspends nothing by itself');

    const r = op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}`, reason: 'תקלה אצל המשתמש' });
    assert.equal(r.result.state, 'suspending');
    const who = hq.scheduler.task(a.id)!.identity!;
    const ask = hq.mailbox.list(who).find((m) => m.id.startsWith(`task-${a.id}-suspend-`))!;
    assert.match(ask.body, /write a `handoff`/);
    await until(() => hq.mailbox.get(ask.id)!.state === 'delivered', 'the worker hears it');
    read(e, a.id);
    assert.equal(state(hq, a.id), 'running', 'it finishes its step first');

    op(who, 'handoff', { done: ['חצי'], next: ['החצי השני'] });
    await running(hq, u.id);
    assert.equal(state(hq, a.id), 'interrupted');
    assert.equal(state(hq, b.id), 'running');
    const shown = reason(hq, a.id);
    assert.equal(shown.state, 'queued');
    assert.equal(shown.reason, 'מושעית עד שיתפנה מקום, בגלל "תקלה דחופה"');

    const launches = launcher.launches.length;
    e.clock.advance(e.cfg.timers.taskRetryMs); // a task that began less than this ago is in its retry backoff
    await hq.scheduler.completeTask(u.id);
    await running(hq, a.id);
    const back = launcher.launches[launches]!;
    assert.equal(back.identity, who);
    assert.equal(back.resume, true);
    assert.equal(back.sessionId, before.session);
    assert.equal(back.cwd, before.worktree);
    const brief = hq.mailbox.list(who).filter((m) => m.id.startsWith(`task-${a.id}-${who}-`)).sort((x, y) => x.created_at - y.created_at).at(-1)!;
    assert.match(brief.body, /The task was suspended for .*Continue from your `handoff`/s);
    assert.equal(reason(hq, a.id).reason, null);
    assert.equal(hq.scheduler.suspensions.get(a.id), null);
  } finally { await e.done(); }
});

test('no handoff: the shift stops after the grace, and the suspended task waits while the urgent one still waits', async () => {
  const e = await env(1);
  try {
    const { hq, op, clock, cfg } = e;
    const a = add(hq, 'רגילה', 2);
    await running(hq, a.id);
    const u = add(hq, 'דחופה', 0);
    await hq.scheduler.fill();
    op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` });
    const who = hq.scheduler.task(a.id)!.identity!;
    await until(() => hq.mailbox.list(who).some((m) => m.id.startsWith(`task-${a.id}-suspend-`) && m.state === 'delivered'), 'delivered');
    read(e, a.id);
    clock.advance(60_000);
    await hq.scheduler.sweep();
    assert.equal(state(hq, a.id), 'running', 'inside the grace');
    // Its slot goes to no one meanwhile: the machine turns short of memory as it stops.
    const mem = hq.scheduler.memInfo;
    hq.scheduler.memInfo = () => ({ totalMb: 23_000, availableMb: 100 });
    clock.advance(cfg.timers.handoffGraceMs);
    await hq.scheduler.sweep();
    await until(() => state(hq, a.id) === 'interrupted', 'stopped');
    assert.equal(reason(hq, a.id).reason, 'מושעית בגלל "דחופה"');
    hq.scheduler.memInfo = mem;
    await hq.scheduler.fill();
    await running(hq, u.id);
    assert.equal(state(hq, a.id), 'interrupted');
    // Not told of as a stopped task; whoever suspended it hears it once when it takes long.
    clock.advance(LONG_MS);
    await hq.scheduler.sweep(); await hq.scheduler.sweep();
    const all = hq.mailbox.list('proj-ceo').map((m) => m.id);
    assert.equal(all.filter((id) => id.startsWith(`task-${a.id}-suspended-long-`)).length, 1);
    assert.equal(all.some((id) => id.startsWith(`task-${a.id}-stopped-`)), false);
  } finally { await e.done(); }
});

test('the lead that decides is still in its turn, or starting: the slot it freed goes to the urgent task all the same', async () => {
  for (const [st, turn] of [['live', 1], ['starting', 0]] as const) {
    const e = await env(1);
    try {
      const { hq, op } = e;
      const a = add(hq, 'רגילה', 2);
      await running(hq, a.id);
      const u = add(hq, 'דחופה', 0);
      await until(() => hq.shifts.current('proj-ceo')?.state === 'live' && !hasPendingMail(hq.store.db, 'proj-ceo') || hq.mailbox.get(`task-${u.id}-urgent-wait`)?.state === 'delivered', 'the lead is up');
      const lead = hq.shifts.current('proj-ceo')!.id;
      op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` });
      await until(() => hq.mailbox.list(hq.scheduler.task(a.id)!.identity!).some((m) => m.id.startsWith(`task-${a.id}-suspend-`) && m.state === 'delivered'), 'delivered');
      read(e, a.id);
      hq.store.db.prepare('UPDATE shifts SET state = ?, in_turn = ? WHERE id = ?').run(st, turn, lead);
      assert.equal(hq.scheduler.slots().leads.active, 1);
      op(hq.scheduler.task(a.id)!.identity!, 'handoff', { done: ['x'], next: ['y'] });
      await running(hq, u.id);
      assert.equal(state(hq, a.id), 'interrupted');
      assert.equal(hq.scheduler.slots().decidedFor, undefined, 'it counts again');
    } finally { await e.done(); }
  }
});

test('the room past a deciding lead is the urgent task’s alone', async () => {
  const e = await env(1);
  try {
    const { hq, op, launcher, clock, cfg } = e;
    const a = add(hq, 'רגילה', 2);
    await running(hq, a.id);
    const u = add(hq, 'דחופה', 0);
    await until(() => hq.mailbox.get(`task-${u.id}-urgent-wait`)?.state === 'delivered', 'the lead is up');
    op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` });
    await until(() => hq.mailbox.list(hq.scheduler.task(a.id)!.identity!).some((m) => m.id.startsWith(`task-${a.id}-suspend-`) && m.state === 'delivered'), 'delivered');
    read(e, a.id);
    hq.store.db.prepare(`UPDATE shifts SET state = 'live', in_turn = 1 WHERE identity = 'proj-ceo'`).run();
    launcher.fail = true;
    op(hq.scheduler.task(a.id)!.identity!, 'handoff', { done: ['x'], next: ['y'] });
    await until(() => !!hq.scheduler.lastStartError && !hq.scheduler.isStarting(u.id), 'its launch failed');
    launcher.fail = false;
    const other = add(hq, 'רגילה אחרת', 2);
    await hq.scheduler.fill();
    assert.equal(state(hq, other.id), 'queued');
    assert.equal(hq.scheduler.isStarting(other.id), false);
    clock.advance(cfg.timers.taskRetryMs * 10);
    await hq.scheduler.fill();
    await running(hq, u.id);
    assert.equal(state(hq, other.id), 'queued');
  } finally { await e.done(); }
});

test('a suspend message the worker never read is not delivered again after its return', async () => {
  const e = await env(1);
  try {
    const { hq, op, clock, cfg } = e;
    const a = add(hq, 'רגילה', 2);
    await running(hq, a.id);
    const who = hq.scheduler.task(a.id)!.identity!;
    const u = add(hq, 'דחופה', 0);
    await hq.scheduler.fill();
    op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` });
    const ask = () => hq.mailbox.list(who).find((m) => m.id.startsWith(`task-${a.id}-suspend-`))!;
    await until(() => ask().state === 'delivered', 'delivered');
    clock.advance(cfg.timers.handoffGraceMs);
    await hq.scheduler.sweep();
    await running(hq, u.id);
    assert.equal(ask().state, 'failed');
    clock.advance(cfg.timers.taskRetryMs);
    await hq.scheduler.completeTask(u.id);
    await running(hq, a.id);
    await hq.mailbox.sweep();
    assert.equal(ask().state, 'failed');
  } finally { await e.done(); }
});

test('a return whose launch fails: still shown as suspended, and the next try has the note', async () => {
  const e = await env(1);
  try {
    const { hq, op, clock, launcher, cfg } = e;
    const a = add(hq, 'רגילה', 2);
    await running(hq, a.id);
    const who = hq.scheduler.task(a.id)!.identity!;
    const u = add(hq, 'דחופה', 0);
    await hq.scheduler.fill();
    op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` });
    await until(() => hq.mailbox.list(who).some((m) => m.id.startsWith(`task-${a.id}-suspend-`) && m.state === 'delivered'), 'delivered');
    read(e, a.id);
    op(who, 'handoff', { done: ['x'], next: ['y'] });
    await running(hq, u.id);
    clock.advance(cfg.timers.taskRetryMs);
    launcher.fail = true;
    await hq.scheduler.completeTask(u.id);
    await until(() => !!hq.scheduler.lastStartError && !hq.scheduler.isStarting(a.id), 'its launch failed');
    assert.match(reason(hq, a.id).reason!, /מושעית/);
    launcher.fail = false;
    clock.advance(10 * 60_000);
    await hq.scheduler.sweep();
    await running(hq, a.id);
    assert.ok(hq.mailbox.list(who).some((m) => /The task was suspended for .*Continue from your `handoff`/s.test(m.body)));
    assert.equal(hq.scheduler.suspensions.get(a.id), null);
  } finally { await e.done(); }
});

test('an urgent task that never manages to start does not keep the suspended one out', async () => {
  const e = await env(1);
  try {
    const { hq, op, clock, launcher } = e;
    const a = add(hq, 'רגילה', 2);
    await running(hq, a.id);
    const u = add(hq, 'דחופה', 0);
    await hq.scheduler.fill();
    op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` });
    launcher.fail = true;
    op(hq.scheduler.task(a.id)!.identity!, 'handoff', { done: ['x'], next: ['y'] });
    await until(() => state(hq, a.id) === 'interrupted', 'stopped');
    await until(() => !!hq.scheduler.lastStartError && !hq.scheduler.isStarting(u.id), 'its launch failed');
    launcher.fail = false;
    clock.advance(30_000);
    await hq.scheduler.fill();
    assert.equal(state(hq, a.id), 'interrupted', 'the slot waits for the urgent one');
    launcher.fail = true;
    clock.advance(HOLD_MAX_MS);
    // Its retry comes first in the queue and fails again; the slot then goes to the suspended task.
    await hq.scheduler.fill();
    await until(() => !hq.scheduler.isStarting(u.id), 'failed again');
    launcher.fail = false;
    clock.advance(1000);
    await hq.scheduler.fill();
    await running(hq, a.id);
  } finally { await e.done(); }
});

test('after an hq restart: a task asked to step aside still does, and a suspended one still comes back', async () => {
  const e = await env(1);
  try {
    const { cfg, clock, launcher } = e;
    let hq = e.hq;
    const a = add(hq, 'רגילה', 2);
    await running(hq, a.id);
    const who = hq.scheduler.task(a.id)!.identity!;
    const u = add(hq, 'דחופה', 0);
    await hq.scheduler.fill();
    e.op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` });
    await until(() => hq.mailbox.list(who).some((m) => m.id.startsWith(`task-${a.id}-suspend-`) && m.state === 'delivered'), 'delivered');
    read(e, a.id);
    const restart = async () => {
      await hq.stop();
      const next = new Hq(cfg, { tabBrowser: e.tabBrowser, launcher, now: clock.now, telegram: async () => {}, webPush: async () => {}, ghApi: async () => '[]' });
      next.scheduler.memInfo = () => ({ totalMb: 23_000, availableMb: 19_000 });
      next.scheduler.loadInfo = () => ({ load1: 0.5, cpus: 8 });
      next.leases.cpuNow = () => null; next.probes.controlPing = null;
      await next.start({ listen: false, timers: false });
      return next;
    };
    hq = await restart();
    e.hq = hq;
    clock.advance(cfg.timers.handoffGraceMs);
    await hq.scheduler.sweep();
    await running(hq, u.id);
    assert.equal(state(hq, a.id), 'interrupted');
    hq = await restart();
    e.hq = hq;
    assert.match(reason(hq, a.id).reason!, /מושעית/);
    await until(() => shiftOf(hq, u.id)?.state === 'live', 'reattached');
    await hq.scheduler.completeTask(u.id);
    clock.advance(cfg.timers.taskRetryMs);
    await hq.scheduler.sweep();
    await running(hq, a.id);
    await hq.stop();
  } finally { await e.done(); }
});

test('mail to a suspended worker: the owner is answered at once and it stays suspended; the rest waits for its return', async () => {
  const e = await env(2);
  try {
    const { hq, op, clock } = e;
    const a = add(hq, 'רגילה', 2), b = add(hq, 'חשובה', 1);
    await running(hq, a.id); await running(hq, b.id);
    const who = hq.scheduler.task(a.id)!.identity!;
    const u = add(hq, 'דחופה', 0);
    await hq.scheduler.fill();
    op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` });
    await until(() => hq.mailbox.list(who).some((m) => m.id.startsWith(`task-${a.id}-suspend-`) && m.state === 'delivered'), 'delivered');
    read(e, a.id);
    op(who, 'handoff', { done: ['x'], next: ['y'] });
    await running(hq, u.id);

    hq.wakes.set(who, clock.now() + 1000, 'לבדוק את הבנייה');
    hq.mailbox.tell({ msg_id: 'm-mate', from: 'proj-ceo', to: who, body: 'שאלה' });
    for (let i = 0; i < 4; i++) { clock.advance(61_000); await hq.mailbox.sweep(); await hq.scheduler.sweep(); }
    assert.equal(hq.mailbox.get('m-mate')!.state, 'queued', 'waits, and does not fail');
    assert.equal(shiftOf(hq, a.id), undefined);
    assert.equal(hq.wakes.pending(who).length, 1, 'its wake waits too');

    hq.mailbox.tell({ msg_id: 'm-owner', from: 'owner', to: who, body: 'מה המצב?' });
    await until(() => hq.mailbox.get('m-owner')!.state === 'delivered', 'the owner is not left waiting');
    const sent = e.launcher.hosts.get(shiftOf(hq, a.id)!.id)!.sent.find((m) => m.msgId === 'm-owner')!;
    assert.match(sent.text, /your task is suspended for .*do not go on with the task/s);
    assert.equal(state(hq, a.id), 'interrupted', 'an answer is not a return');
    assert.match(reason(hq, a.id).reason!, /מושעית/);
    await until(() => hq.mailbox.get('m-mate')!.state === 'delivered', 'what waited goes in with it');
    read(e, a.id);
    await until(() => !hasPendingMail(hq.store.db, who), 'read');
    clock.advance(61_000);
    await hq.scheduler.sweep();
    await until(() => !shiftOf(hq, a.id), 'quiet: its slot is free again');
    assert.equal(state(hq, a.id), 'interrupted');

    // He asks it to go on: it ends the suspension itself.
    hq.mailbox.tell({ msg_id: 'm-owner-2', from: 'owner', to: who, body: 'תמשיך עכשיו' });
    await until(() => hq.mailbox.get('m-owner-2')!.state === 'delivered', 'delivered');
    read(e, a.id);
    op(who, 'suspend_team', { team: `t${a.id}`, resume: true });
    assert.equal(state(hq, a.id), 'running');
    assert.equal(hq.scheduler.suspensions.get(a.id), null);
  } finally { await e.done(); }
});

test('who decides, and what is refused', async () => {
  const e = await env(3);
  try {
    const { hq, op } = e;
    const a = add(hq, 'רגילה', 2), b = add(hq, 'חשובה', 1), o = add(hq, 'של אחרים', 2, 'other');
    await running(hq, a.id); await running(hq, b.id); await running(hq, o.id);
    refused(() => op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${b.id}` }), 409, /לא מחכה למקום/);
    const u = add(hq, 'דחופה', 0), q = add(hq, 'גם רגילה', 2);
    await hq.scheduler.fill();
    refused(() => op('proj-ceo', 'suspend_team', { team: `t${o.id}`, for: `t${u.id}` }), 403, /בין פרויקטים מחליט/);
    refused(() => op('other-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` }), 403, /רק ראש הצוות/);
    refused(() => op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${q.id}` }), 409, /רק משימה פחות דחופה/);
    refused(() => op('proj-ceo', 'suspend_team', { team: `t${q.id}`, for: `t${u.id}` }), 409, /לא תופסת מקום/);
    refused(() => op('proj-ceo', 'suspend_team', { team: `t${a.id}`, resume: true }), 409, /לא מושעית/);
    op('yoav', 'suspend_team', { team: `t${o.id}`, for: `t${u.id}` });
    refused(() => op('yoav', 'suspend_team', { team: `t${o.id}`, for: `t${u.id}` }), 409, /כבר מושעית/);
    refused(() => op('proj-ceo', 'suspend_team', { team: `t${a.id}`, for: `t${u.id}` }), 409, /כבר מפנה מקום/);
    refused(() => op(hq.scheduler.task(o.id)!.identity!, 'suspend_team', { team: `t${o.id}`, resume: true }), 403, /מבטל מי שמחליט/);
    refused(() => op('other-ceo', 'suspend_team', { team: `t${o.id}`, resume: true }), 403, /מבטל מי שמחליט/);
    // The urgent task left meanwhile: nobody steps aside for nothing.
    await hq.scheduler.completeTask(u.id);
    await hq.scheduler.sweep();
    assert.equal(hq.scheduler.suspensions.get(o.id), null);
    assert.equal(state(hq, o.id), 'running');
    assert.ok(hq.mailbox.list(hq.scheduler.task(o.id)!.identity!).some((m) => m.id.startsWith(`task-${o.id}-unsuspend-`)));
  } finally { await e.done(); }
});

test('the notice: a task with an open PR is not suggested, and with none of its own the manager decides', async () => {
  const e = await env(2);
  try {
    const { hq, cfg } = e;
    const a = add(hq, 'לקראת מיזוג', 2), o = add(hq, 'של אחרים', 1, 'other');
    await running(hq, a.id); await running(hq, o.id);
    const t = hq.scheduler.task(a.id)!;
    assert.ok(recordTaskPr(hq.store, a.id, t.identity!, 'https://github.com/x/y/pull/7', t.shift_id!, cfg.companyDir));
    const u = add(hq, 'דחופה', 0);
    await until(() => !!hq.mailbox.get(`task-${u.id}-urgent-wait`), 'told');
    const m = hq.mailbox.get(`task-${u.id}-urgent-wait`)!;
    assert.equal(m.to_identity, 'yoav');
    assert.match(m.body, new RegExp(`t${a.id} .*has an open PR`));
    assert.match(m.body, new RegExp(`Worth suspending: t${o.id}\\b`));
    hq.store.db.prepare('UPDATE tasks SET priority = 0 WHERE id = ?').run(o.id);
    const u2 = add(hq, 'עוד דחופה', 0);
    await hq.scheduler.fill();
    assert.equal(hq.mailbox.get(`task-${u2.id}-urgent-wait`), undefined, 'nothing to suspend: no one is woken');
    hq.store.db.prepare('UPDATE tasks SET priority = 1 WHERE id = ?').run(o.id);
    await hq.scheduler.fill();
    assert.equal(hq.mailbox.get(`task-${u2.id}-urgent-wait`), undefined, 'already offered for the first one');
  } finally { await e.done(); }
});
