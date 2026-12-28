// Task 1605 (08/11): a Go compile in task 1602's shift sat at the shift's own MemoryHigh (4G) for 33 minutes. The kernel
// counts that throttling in /proc/pressure/memory, so the machine read 72% with 8GB free and the scheduler held every
// start. Meanwhile the watchdog stopped task 1599's shift as `unresponsive`; the task stayed `interrupted`, did not come
// back, and nobody heard of it until yoav woke it by hand. And a task worker woken on its interrupted task stayed
// `interrupted` while it worked (#521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv, until } from './helpers.ts';
import { BUSY_REASON, STOPPED_NOTIFY_MS } from '../src/scheduler.ts';
import { cachedMachinePsi, machinePsi, readCgroupPsi, resetPsiCache } from '../src/proc.ts';

const SHIFTS = 'user.slice/user-1001.slice/user@1001.service/app.slice/app-shifts.slice';
const G = 1024 ** 3;

test('machinePsi: a shift stalling at its own ceiling is not the machine; with no cgroup at a ceiling the raw figure stands', () => {
  // 08/11 12:30: 72% on the machine, almost all of it the throttled shift; hq and the other shifts barely wait.
  const at1602 = [
    { path: `${SHIFTS}/company-shift@lumo-t1602-1.service`, avg10: 80, confined: true },
    { path: `${SHIFTS}/company-shift@adi-13.service`, avg10: 0.3, confined: false },
    { path: 'user.slice/user-1001.slice/user@1001.service/app.slice/agent-company-hq.service', avg10: 0.2, confined: false },
    { path: 'system.slice/chrome-personal.service', avg10: 0, confined: false },
  ];
  assert.deepEqual(machinePsi(72, at1602), { psi: 0.5, local: [`${SHIFTS}/company-shift@lumo-t1602-1.service`] });
  // The machine itself short: everyone waits, the sum is over the line again (and never over the raw figure).
  const everyone = at1602.map((c) => (c.confined ? c : { ...c, avg10: 30 }));
  assert.equal(machinePsi(72, everyone).psi, 72);
  assert.equal(machinePsi(40, everyone.map((c) => ({ ...c, avg10: c.confined ? 80 : 6 }))).psi, 18, '6 × 3, over psiMaxPct');
  // Nobody at a ceiling of their own: the stall is the machine's, as read.
  assert.deepEqual(machinePsi(25, at1602.map((c) => ({ ...c, confined: false }))), { psi: 25, local: [] });
});

test('readCgroupPsi: leaves of the tree, a cgroup at its own memory.high is one entry with its children, a full parent is not', () => {
  const files: Record<string, string> = {};
  const dirs: Record<string, string[]> = {};
  const cg = (rel: string, o: { avg10: number; high?: number; max?: number; cur?: number; kids?: string[] }) => {
    const d = `/cg/${rel}`;
    dirs[d] = o.kids ?? [];
    files[`${d}/memory.pressure`] = `some avg10=${o.avg10} avg60=0 avg300=0 total=1\nfull avg10=0 avg60=0 avg300=0 total=0\n`;
    files[`${d}/memory.high`] = o.high != null ? String(o.high) : 'max';
    files[`${d}/memory.max`] = o.max != null ? String(o.max) : 'max';
    files[`${d}/memory.current`] = String(o.cur ?? 0);
  };
  dirs['/cg'] = ['system.slice', 'user.slice'];
  cg('system.slice', { avg10: 0, kids: ['ssh.service'] });
  cg('system.slice/ssh.service', { avg10: 0 });
  cg('user.slice', { avg10: 70, kids: ['app-shifts.slice'] });
  // The slice has a ceiling of its own but is far from it: it is walked into.
  cg('user.slice/app-shifts.slice', { avg10: 70, high: 15 * G, max: 19 * G, cur: 6 * G, kids: ['a.service', 'b.service'] });
  cg('user.slice/app-shifts.slice/a.service', { avg10: 70, high: 4 * G, cur: 4 * G - 1000, kids: ['app.scope'] });
  cg('user.slice/app-shifts.slice/a.service/app.scope', { avg10: 70 });
  cg('user.slice/app-shifts.slice/b.service', { avg10: 0.4, high: 4 * G, cur: 1 * G });
  const fs = {
    read: (p: string) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]!; },
    dirs: (p: string) => { if (!(p in dirs)) throw new Error('ENOENT'); return dirs[p]!; },
  };
  assert.deepEqual(readCgroupPsi('/cg', fs), [
    { path: 'system.slice/ssh.service', avg10: 0, confined: false },
    { path: 'user.slice/app-shifts.slice/a.service', avg10: 70, confined: true },
    { path: 'user.slice/app-shifts.slice/b.service', avg10: 0.4, confined: false },
  ]);
  assert.deepEqual(readCgroupPsi('/nowhere', fs), [], 'an unreadable tree is empty, not a failure');

  // Review: every shift together at the slice's ceiling (65%) is the machine running out. The slice is walked into, its
  // shifts count, and the stall stands (it was 0.3 of 60 when the slice itself counted as "at its own ceiling").
  files['/cg/user.slice/app-shifts.slice/memory.current'] = String(15 * G);
  cg('user.slice/app-shifts.slice/a.service', { avg10: 60, high: 8 * G, cur: 6 * G, kids: ['app.scope'] });
  cg('user.slice/app-shifts.slice/a.service/app.scope', { avg10: 60 });
  cg('user.slice/app-shifts.slice/b.service', { avg10: 55, high: 8 * G, cur: 7 * G });
  cg('user.slice/app-shifts.slice/c.service', { avg10: 1, high: 4 * G, cur: 4 * G });
  dirs['/cg/user.slice/app-shifts.slice'] = ['a.service', 'b.service', 'c.service'];
  const full = readCgroupPsi('/cg', fs);
  assert.ok(!full.some((c) => c.path === 'user.slice/app-shifts.slice'), 'a slice is never one entry');
  assert.deepEqual(full.filter((c) => c.confined).map((c) => c.path), ['user.slice/app-shifts.slice/c.service']);
  assert.equal(machinePsi(60, full).psi, 60, 'the machine is short: stalled');
});

test('cachedMachinePsi: under 1 the tree is not read; it is read at most every 5 seconds, and the raw figure is new on every call', () => {
  resetPsiCache();
  let reads = 0;
  const tree = () => { reads++; return [{ path: 'a.service', avg10: 70, confined: true }, { path: 'hq.service', avg10: 0.5, confined: false }]; };
  assert.deepEqual(cachedMachinePsi(0.4, 1000, tree), { psi: 0.4, local: [] });
  assert.equal(reads, 0);
  assert.equal(cachedMachinePsi(72, 1000, tree).psi, 0.5);
  assert.equal(cachedMachinePsi(71.3, 3000, tree).psi, 0.5, 'a new raw figure within 5 seconds: the same tree');
  assert.equal(cachedMachinePsi(0.3, 3500, tree).psi, 0.3, 'the raw figure caps it');
  assert.equal(reads, 1);
  cachedMachinePsi(65, 6000, tree);
  assert.equal(reads, 2, 'read again after 5 seconds');
  // An unreadable tree: the raw figure, as before.
  resetPsiCache();
  assert.deepEqual(cachedMachinePsi(40, 1000, () => { throw new Error('EACCES'); }), { psi: 40, local: [] });
  resetPsiCache();
});

test('task 1605 (1599): a task whose shift the watchdog stopped is told of to its opener and yoav if it does not come back, once; it starts again when it can', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const t = hq.scheduler.addTask({ title: 'Hive Code, השקה', project: 'agent-company', priority: 0, labels: ['opened-by:eli'] });
    const sid = `agent-company-t${t.id}-1`;
    await until(() => hq.shifts.get(sid)?.state === 'live' && hq.scheduler.task(t.id)!.state === 'running', 'running');
    // The machine chokes, and the watchdog stops the shift.
    hq.scheduler.memInfo = () => ({ totalMb: 24_031, availableMb: 8000, swapTotalMb: 4095, swapFreeMb: 30, psiSome10: 72 });
    await hq.shifts.stop(sid, 'unresponsive');
    await until(() => hq.scheduler.task(t.id)!.state === 'queued', 'back in the queue');
    await hq.scheduler.fill();
    assert.equal(hq.shifts.current(`agent-company-t${t.id}`), undefined, 'not up while memory stalls');
    const told = () => hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE ? ORDER BY to_identity`).all(`task-${t.id}-stopped-%`) as { to_identity: string; body: string }[];

    clock.advance(STOPPED_NOTIFY_MS - 1000);
    assert.deepEqual(hq.scheduler.stoppedTasks(), [], 'it has a few minutes to come back by itself');
    clock.advance(2000);
    assert.deepEqual(hq.scheduler.stoppedTasks(), [t.id]);
    const msgs = told();
    assert.deepEqual(msgs.map((m) => m.to_identity), ['ac-ceo', 'eli', 'yoav'], 'its opener, the manager and its project lead');
    assert.match(msgs[0]!.body, /Hive Code, השקה/);
    assert.match(msgs[0]!.body, new RegExp(`agent-company-t${t.id}`));
    assert.match(msgs[0]!.body, /watchdog stopped it, claude did not answer/);
    assert.match(msgs[0]!.body, new RegExp(`Why it is not up: ${BUSY_REASON}`));
    clock.advance(10 * 60_000);
    assert.deepEqual(hq.scheduler.stoppedTasks(), [], 'once');
    assert.equal(told().length, 3);

    // Memory back: it starts again by itself, and its stop is over.
    hq.scheduler.memInfo = () => ({ totalMb: 24_031, availableMb: 15_000, swapTotalMb: 4095, swapFreeMb: 3000, psiSome10: 0.2 });
    await hq.scheduler.fill();
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 'running again');
    hq.scheduler.stoppedTasks();
    assert.ok(!hq.store.getMeta(`task_stopped.${t.id}`), 'its stop is forgotten');
  } finally { await env.cleanup(); }
});

test('task 1605: a stopped task that comes back within minutes is told of to nobody', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const t = hq.scheduler.addTask({ title: 'קם לבד', project: 'agent-company', labels: ['opened-by:eli'] });
    const sid = `agent-company-t${t.id}-1`;
    await until(() => hq.shifts.get(sid)?.state === 'live', 'live');
    await hq.shifts.stop(sid, 'unresponsive');
    // Past the backoff after a start, the next fill brings it back.
    clock.advance(env.cfg.timers.taskRetryMs);
    await hq.scheduler.fill();
    await until(() => hq.scheduler.task(t.id)!.state === 'running' && hq.shifts.current(`agent-company-t${t.id}`)?.state === 'live', 'back by itself');
    clock.advance(STOPPED_NOTIFY_MS * 2);
    assert.deepEqual(hq.scheduler.stoppedTasks(), []);
    assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'task-%-stopped-%'`).get() as { n: number }).n, 0);
  } finally { await env.cleanup(); }
});

test('#521: a task worker woken by a message on its interrupted task is running, out of the queue, and pressure-watch does not see it', async () => {
  const env = await makeEnv();
  const wt = mkdtempSync(join(tmpdir(), 'w-t-'));
  try {
    const { hq, launcher } = env;
    const t = hq.scheduler.addTask({ title: 'טלגרם ב-dev', project: 'agent-company', priority: 0 });
    const ident = `agent-company-t${t.id}`;
    const sid = `${ident}-1`;
    await until(() => hq.shifts.get(sid)?.state === 'live' && hq.scheduler.task(t.id)!.state === 'running', 'running');
    // It had a worktree (an interrupted task keeps it), and the server is busy: fill does not bring it back.
    // A directory that is there: a wake checks it first (worktreeOk), and one that is gone fails with worktree_missing.
    hq.store.db.prepare('UPDATE tasks SET worktree = ? WHERE id = ?').run(wt, t.id);
    hq.store.db.prepare('UPDATE shifts SET cwd = ? WHERE id = ?').run(wt, sid);
    hq.scheduler.memInfo = () => ({ totalMb: 24_031, availableMb: 8000, psiSome10: 50 });
    // It began on its brief: a run that never did is a failed start, which its next start brings up, not a message.
    const brief = `task-${t.id}-${sid}-${hq.shifts.get(sid)!.started_at}`;
    await until(() => hq.mailbox.get(brief)?.state === 'delivered', 'brief taken');
    launcher.hosts.get(sid)!.deliveryState(brief, 'started');
    await hq.shifts.stop(sid, 'unresponsive');
    await until(() => hq.scheduler.task(t.id)!.state === 'interrupted', 'interrupted');
    assert.ok(hq.scheduler.queue().some((q) => q.id === t.id));

    // A message wakes its worker on the task (08/11: yoav's tell to 1599, dana's to 1602).
    hq.mailbox.tell({ msg_id: 'wake-1', from: 'yoav', to: ident, body: 'העומס ירד, תמשיך' });
    await until(() => hq.shifts.current(ident)?.state === 'live', 'woken');
    assert.equal(hq.shifts.current(ident)!.task_id, t.id, 'resumed on its task');
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 'running, not interrupted');
    assert.ok(!hq.scheduler.queue().some((q) => q.id === t.id), 'out of the queue');
  } finally { await env.cleanup(); rmSync(wt, { recursive: true, force: true }); }
});

test('#521: an interrupted task whose shift is already live on it (the `live` missed, e.g. across an hq restart) is set running by the sweep', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const t = hq.scheduler.addTask({ title: 'כבר רצה', project: 'agent-company' });
    const sid = `agent-company-t${t.id}-1`;
    await until(() => hq.shifts.get(sid)?.state === 'live' && hq.scheduler.task(t.id)!.state === 'running', 'running');
    hq.store.db.prepare(`UPDATE tasks SET state = 'interrupted', worktree = '/w/t' WHERE id = ?`).run(t.id);
    hq.scheduler.stoppedTasks();
    assert.equal(hq.scheduler.task(t.id)!.state, 'running');
  } finally { await env.cleanup(); }
});

test('task 1605 (review): the queue switched off tells nobody; a task already interrupted at deploy starts its clock then, not at its last change', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const t = hq.scheduler.addTask({ title: 'מלפני הפריסה', project: 'agent-company', labels: ['opened-by:eli'] });
    hq.store.setToggle('scheduler', false);
    // Interrupted an hour ago, before stoppedTasks existed: no meta of its own.
    hq.store.db.prepare(`UPDATE tasks SET state = 'interrupted', worktree = '/w/t', started_at = ?, updated_at = ? WHERE id = ?`).run(clock.now() - 3_600_000, clock.now() - 3_600_000, t.id);
    assert.deepEqual(hq.scheduler.stoppedTasks(), [], 'its clock starts now');
    clock.advance(STOPPED_NOTIFY_MS + 1000);
    assert.deepEqual(hq.scheduler.stoppedTasks(), [], 'the queue is off on purpose');
    hq.store.setToggle('scheduler', true);
    hq.scheduler.memInfo = () => ({ totalMb: 24_031, availableMb: 8000, psiSome10: 50 });
    assert.deepEqual(hq.scheduler.stoppedTasks(), [t.id], 'on again and still not up: told');
    const m = hq.store.db.prepare(`SELECT body FROM messages WHERE id LIKE ? LIMIT 1`).get(`task-${t.id}-stopped-%`) as { body: string };
    assert.match(m.body, /Why it stopped: its shift ended\./);
  } finally { await env.cleanup(); }
});
