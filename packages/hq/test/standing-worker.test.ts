// A task for a standing worker (open_team `assignee`): its own worktree and a fresh session, one task at a time
// (the next waits in its queue without holding a slot), messages go to the task's shift, and between tasks a
// message wakes it in the project checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WalEntry } from '@company/shared';
import { charter, makeEnv, ORG_YAML, repo, until } from './helpers.ts';
import { ShiftBusyError } from '../src/shifts.ts';

const ORG = ORG_YAML.replace('identities:\n', `  - {id: proj, kind: project, project: proj, symbol: domain, lead: proj-ceo, members: [gal]}
identities:
`) + `  - {id: proj-ceo, name: מאיה, title: מנכ"לית proj, symbol: architecture, team: proj, lifecycle: always-on}
  - {id: gal, name: גל, title: אחראי שרת, symbol: dns, team: proj, lifecycle: dormant}
`;

function post(socketPath: string, path: string, body: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = request({ socketPath, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': payload.length } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const entry = (args: Record<string, unknown>, id: string, identity = 'proj-ceo'): WalEntry =>
  ({ id, v: 1, ts: new Date().toISOString(), identity, shift: `${identity}-1`, sessionId: null, op: 'open_team', args });

test('open_team assignee: a standing worker of the project gets the task; anyone else is a 400 with the reason', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) }, noStart: true });
  try {
    const { hq } = env;
    await hq.start({ listen: true, timers: false });
    hq.store.setToggle('scheduler', false);
    const sock = join(env.cfg.stateDir, 'hq.sock');
    // yoav has no project: the assignee's project is the task's.
    const ok = await post(sock, '/v1/ops', entry({ name: 'שדרוג השרת', purpose: 'לשדרג', assignee: 'gal' }, 'yoav-1:01', 'yoav'));
    assert.equal(ok.status, 200);
    const t = hq.scheduler.task(ok.json.result.task)!;
    assert.equal(t.identity, 'gal');
    assert.equal(t.project, 'proj');

    const no = async (args: Record<string, unknown>, id: string, re: RegExp, who = 'proj-ceo') => {
      const res = await post(sock, '/v1/ops', entry({ name: 'x', purpose: 'y', ...args }, id, who));
      assert.equal(res.status, 400, id);
      assert.match(res.json.reason, re, id);
    };
    await no({ assignee: 'nobody' }, 'proj-ceo-1:01', /אין עובד קבוע/);
    await no({ assignee: 'proj-ceo' }, 'proj-ceo-1:02', /לא עובד קבוע/);
    await no({ assignee: 'yoav' }, 'proj-ceo-1:03', /לא עובד קבוע/);
    // A standing worker of a company-level permanent team (amit, personal: no project) works in any project.
    const wide = await post(sock, '/v1/ops', entry({ name: 'מחיר', purpose: 'y', assignee: 'amit', project: 'proj' }, 'proj-ceo-1:04'));
    assert.equal(wide.status, 200);
    assert.deepEqual([hq.scheduler.task(wide.json.result.task)!.identity, hq.scheduler.task(wide.json.result.task)!.project], ['amit', 'proj']);
    // Without a project it is the opener's.
    const own = await post(sock, '/v1/ops', entry({ name: 'מחיר 2', purpose: 'y', assignee: 'amit' }, 'proj-ceo-1:07'));
    assert.equal(own.status, 200);
    assert.equal(hq.scheduler.task(own.json.result.task)!.project, 'proj');
    // yoav (no project) assigning it without one: a task without a project, as before.
    const none = await post(sock, '/v1/ops', entry({ name: 'מחיר 3', purpose: 'y', assignee: 'amit' }, 'yoav-1:02', 'yoav'));
    assert.equal(none.status, 200);
    assert.equal(hq.scheduler.task(none.json.result.task)!.project, null);
    await no({ assignee: 'gal', project: 'agent-company' }, 'proj-ceo-1:05', /לא שייך לפרויקט `agent-company` אלא ל-`proj`/);
    // Without an assignee nothing changes: a temporary worker.
    const temp = await post(sock, '/v1/ops', entry({ name: 'זמני', purpose: 'y' }, 'proj-ceo-1:06'));
    assert.equal(hq.scheduler.task(temp.json.result.task)!.identity, null);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('standing worker: own worktree and a new session per task, one at a time, the next waits without holding a slot', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher } = env;
    // It ran before (a resumable session in the checkout): the task must not resume it.
    await hq.shifts.request('gal', { reason: 'message' });
    await hq.shifts.stop('gal-1', 'rest');
    hq.scheduler.memInfo = () => ({ totalMb: 4096 + 450 + 2 * 1300 + 100, availableMb: 4096 + 2 * 1300 + 100 }); // 2 slots

    const a = hq.scheduler.addTask({ title: 'ראשונה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 2 });
    await until(() => hq.scheduler.task(a.id)!.state === 'running', 5000, 'first task running');
    const wa = join(r.checkout, '.worktrees', `company-t${a.id}`);
    const la = launcher.launches.at(-1)!;
    assert.equal(la.identity, 'gal');
    assert.equal(la.cwd, wa, 'its own worktree');
    assert.equal(la.resume, false, 'a new session');
    assert.equal(la.shiftId, 'gal-2');
    const prompt = hq.mailbox.list('gal').find((m) => m.id.startsWith(`task-${a.id}-gal-2-`))!;
    assert.match(prompt.body, /Where you work/);
    assert.match(prompt.body, /`handoff`/, 'a standing worker hears how to close, with a handoff');
    assert.equal(prompt.from_identity, 'proj-ceo');

    // Its second task waits (even at a better priority, short of p0: #408); a temporary worker's task takes the free slot.
    const b = hq.scheduler.addTask({ title: 'שנייה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 1 });
    const c = hq.scheduler.addTask({ title: 'של עובד זמני', project: 'proj' });
    await until(() => hq.scheduler.task(c.id)!.state === 'running', 5000, 'the slot goes on to the next task');
    await hq.scheduler.fill();
    assert.equal(hq.scheduler.task(b.id)!.state, 'queued');

    const board = () => hq.board().find((x) => x.id === 'gal')!;
    assert.equal(board().current_task?.id, a.id);
    assert.equal(board().queued, 1);

    // A message during the task goes to the task's shift.
    hq.mailbox.tell({ msg_id: 'm-1', from: 'proj-ceo', to: 'gal', body: 'איך מתקדם?' });
    await until(() => hq.mailbox.get('m-1')!.state === 'delivered', 3000, 'delivered');
    assert.equal(hq.mailbox.get('m-1')!.shift_id, 'gal-2');
    // It reads it (the fake host does not begin a turn on its own): unread, the end of the shift would send it again.
    launcher.hosts.get('gal-2')!.deliveryState('m-1', 'started');

    // Resting on its task: a message resumes the task's session in the task's worktree, and the next task still waits.
    await hq.shifts.stop('gal-2', 'rest');
    await until(() => hq.scheduler.task(a.id)!.state === 'resting', 3000, 'resting');
    await hq.scheduler.fill();
    assert.equal(hq.scheduler.task(b.id)!.state, 'queued', 'resting is still busy');
    hq.mailbox.tell({ msg_id: 'm-2', from: 'proj-ceo', to: 'gal', body: 'עוד שאלה' });
    await until(() => hq.scheduler.task(a.id)!.state === 'running', 3000, 'woken on its task');
    assert.equal(launcher.launches.at(-1)!.cwd, wa);
    assert.equal(launcher.launches.at(-1)!.resume, true);
    await until(() => hq.mailbox.get('m-2')!.state === 'delivered', 3000, 'm-2 delivered');
    launcher.hosts.get('gal-2')!.deliveryState('m-2', 'started');

    // Done (status done / close_team): the next task starts, in its own worktree, in a new session.
    await hq.scheduler.completeTask(a.id);
    await until(() => hq.scheduler.task(b.id)!.state === 'running', 5000, 'second task starts when the first is done');
    const lb = launcher.launches.at(-1)!;
    assert.equal(lb.cwd, join(r.checkout, '.worktrees', `company-t${b.id}`));
    assert.equal(lb.resume, false);
    assert.equal(lb.shiftId, 'gal-3');
    await until(() => !existsSync(wa), 5000, 'the first worktree is removed');
    assert.equal(board().current_task?.id, b.id);
    assert.equal(board().queued, 0);

    // Between tasks: a message wakes it in the project checkout, in a new session (not the done task's).
    await hq.scheduler.completeTask(b.id);
    assert.equal(hq.shifts.current('gal'), undefined);
    assert.equal(board().current_task, null);
    hq.mailbox.tell({ msg_id: 'm-3', from: 'proj-ceo', to: 'gal', body: 'מה למדת?' });
    await until(() => hq.mailbox.get('m-3')!.state === 'delivered', 3000, 'woken by a message');
    const lm = launcher.launches.at(-1)!;
    assert.equal(lm.cwd, r.checkout, 'the project checkout');
    assert.equal(lm.resume, false);
    assert.equal(lm.taskId, null);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('#408: a p0 for a busy standing worker does not wait: it starts now in a clean task worker, and everyone hears', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher } = env;
    hq.scheduler.memInfo = () => ({ totalMb: 4096 + 450 + 2 * 1300 + 100, availableMb: 4096 + 2 * 1300 + 100 }); // 2 slots
    const a = hq.scheduler.addTask({ title: 'ישנה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 2 });
    await until(() => hq.scheduler.task(a.id)!.state === 'running', 5000, 'first task running');
    // A p1 waits for it, as before.
    const p1 = hq.scheduler.addTask({ title: 'רגילה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 1 });
    const p0 = hq.scheduler.addTask({ title: 'הגיבוי נכשל', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'], priority: 0 });
    await until(() => hq.scheduler.task(p0.id)!.state === 'running', 5000, 'the p0 starts');
    const t = hq.scheduler.task(p0.id)!;
    assert.equal(t.identity, `proj-t${p0.id}`, 'a clean task worker');
    assert.ok(JSON.parse(t.labels).includes('assigned-to:gal'));
    const l = launcher.launches.at(-1)!;
    assert.equal(l.identity, `proj-t${p0.id}`);
    assert.equal(l.cwd, join(r.checkout, '.worktrees', `company-t${p0.id}`));
    assert.match(hq.mailbox.list(`proj-t${p0.id}`).find((m) => m.id.startsWith(`task-${p0.id}-`))!.body, /הוקצתה לגל .*ישנה/);
    assert.equal(hq.scheduler.task(p1.id)!.state, 'queued');
    assert.equal(hq.scheduler.task(p1.id)!.identity, 'gal');
    assert.equal(hq.scheduler.task(a.id)!.state, 'running', 'its own task is not cut');
    for (const who of ['yoav', 'proj-ceo', 'gal']) assert.ok(hq.mailbox.get(`task-${p0.id}-p0-handoff-${who}`), who);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('#408: a p0 for a busy standing worker with no slot free stays its, and nobody hears it is starting', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    hq.scheduler.memInfo = () => ({ totalMb: 4096 + 450 + 1300 + 100, availableMb: 4096 + 1300 + 100 }); // 1 slot
    const a = hq.scheduler.addTask({ title: 'ישנה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 2 });
    await until(() => hq.scheduler.task(a.id)!.state === 'running', 5000, 'first task running');
    const p0 = hq.scheduler.addTask({ title: 'הגיבוי נכשל', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'], priority: 0 });
    await hq.scheduler.fill();
    assert.equal(hq.scheduler.task(p0.id)!.state, 'queued');
    assert.equal(hq.scheduler.task(p0.id)!.identity, 'gal');
    assert.equal(hq.mailbox.get(`task-${p0.id}-p0-handoff-yoav`), undefined);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('#408: a p0 for a busy standing worker in backoff or in a dormant project is not handed off', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    hq.scheduler.memInfo = () => ({ totalMb: 4096 + 450 + 3 * 1300 + 100, availableMb: 4096 + 3 * 1300 + 100 }); // 3 slots
    const a = hq.scheduler.addTask({ title: 'ישנה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 2 });
    await until(() => hq.scheduler.task(a.id)!.state === 'running', 5000, 'first task running');
    const p0 = hq.scheduler.addTask({ title: 'הגיבוי נכשל', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'], priority: 0 });
    const kept = () => {
      const t = hq.scheduler.task(p0.id)!;
      assert.equal(t.identity, 'gal');
      assert.ok(!JSON.parse(t.labels).includes('assigned-to:gal'));
      assert.equal(hq.mailbox.get(`task-${p0.id}-p0-handoff-yoav`), undefined);
    };
    const s = hq.scheduler as unknown as { inBackoff: (id: number) => boolean; dormant: (p: string | null) => boolean };
    const backoff = s.inBackoff.bind(hq.scheduler);
    s.inBackoff = (id) => id === p0.id || backoff(id);
    await hq.scheduler.fill();
    kept();
    s.inBackoff = backoff;
    const dormant = s.dormant.bind(hq.scheduler);
    s.dormant = (p) => p === 'proj' || dormant(p);
    await hq.scheduler.fill();
    kept();
    s.dormant = dormant;
    await hq.scheduler.fill();
    await until(() => hq.scheduler.task(p0.id)!.state === 'running', 5000, 'handed off once it can start');
    assert.equal(hq.scheduler.task(p0.id)!.identity, `proj-t${p0.id}`);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('#408: a p0 or p1 not started 10 minutes after it was opened: its opener and its lead hear why, once', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    hq.scheduler.memInfo = () => ({ totalMb: 4096 + 450 + 2 * 1300 + 100, availableMb: 4096 + 2 * 1300 + 100 }); // 2 slots
    const a = hq.scheduler.addTask({ title: 'ישנה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 2 });
    await until(() => hq.scheduler.task(a.id)!.state === 'running', 5000, 'first task running');
    const p1 = hq.scheduler.addTask({ title: 'דחופה', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'], priority: 1 });
    const p2 = hq.scheduler.addTask({ title: 'רגילה', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'], priority: 2 });
    const held = hq.scheduler.addTask({ title: 'מחכה להחלטה', project: 'proj', labels: ['opened-by:yoav', 'needs-decision'], priority: 0 });
    assert.deepEqual(hq.scheduler.lateStarts(), [], 'not yet');
    clock.t += 10 * 60_000 + 1;
    assert.deepEqual(hq.scheduler.lateStarts(), [p1.id]);
    const m = hq.mailbox.get(`task-${p1.id}-late-start-yoav`)!;
    assert.match(m.body, /p1 has not started yet, 10 minutes/);
    assert.match(m.body, /מחכה שגל יתפנה/);
    assert.ok(hq.mailbox.get(`task-${p1.id}-late-start-proj-ceo`), 'the lead too');
    assert.ok(hq.mailbox.get(`task-${p1.id}-late-start-gal`), 'and the worker it waits for');
    assert.deepEqual(hq.scheduler.lateStarts(), [], 'once');
    void p2; void held;
    // Out of tonight's scope it is not meant to start: nobody hears.
    const other = hq.scheduler.addTask({ title: 'לא הלילה', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'], priority: 1 });
    clock.t += 10 * 60_000 + 1;
    hq.scheduler.scope = () => ['agent-company'];
    assert.deepEqual(hq.scheduler.lateStarts(), []);
    hq.scheduler.scope = () => null;
    assert.deepEqual(hq.scheduler.lateStarts(), [other.id]);
    // Switched off with escalation.
    hq.scheduler.addTask({ title: 'כבוי', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'], priority: 1 });
    clock.t += 10 * 60_000 + 1;
    hq.store.setToggle('escalation', false);
    assert.deepEqual(hq.scheduler.lateStarts(), []);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a company-level standing worker (no project) runs a project task in that project\'s worktree', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher } = env;
    const t = hq.scheduler.addTask({ title: 'מסך', project: 'proj', identity: 'amit', labels: ['opened-by:proj-ceo'] });
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 5000, 'task running');
    const l = launcher.launches.at(-1)!;
    assert.equal(l.identity, 'amit');
    assert.equal(l.cwd, join(r.checkout, '.worktrees', `company-t${t.id}`));
    assert.equal(l.resume, false);
    // It has no project, so no charter in its system prompt: the task points at the project's.
    const prompt = hq.mailbox.list('amit').find((m) => m.id.startsWith(`task-${t.id}-`))!;
    assert.match(prompt.body, /\*\*The charter:\*\* the task is in the project `proj`/);
    assert.ok(prompt.body.includes(join(env.cfg.companyDir, 'projects', 'proj.md')));
    // A worker of the project hears nothing new.
    const g = hq.scheduler.addTask({ title: 'שרת', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'] });
    await until(() => hq.scheduler.task(g.id)!.state === 'running', 5000, 'gal running');
    assert.doesNotMatch(hq.mailbox.list('gal').find((m) => m.id.startsWith(`task-${g.id}-`))!.body, /\*\*The charter:\*\*/);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('standing worker: a task never cuts a conversation in the middle of a turn, and a lead still runs its tasks where it runs', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher } = env;
    await hq.shifts.request('gal', { reason: 'message' });
    await until(() => hq.shifts.current('gal')?.state === 'live', 3000, 'live');
    hq.shifts.setFields('gal-1', { in_turn: 1 });
    const t = hq.scheduler.addTask({ title: 'משימה', project: 'proj', identity: 'gal' });
    await hq.scheduler.fill();
    assert.equal(hq.scheduler.task(t.id)!.state, 'queued', 'waits for the turn to end');
    // A turn that began after the fill looked (during a long worktree_setup) is spared at the launch itself.
    await assert.rejects(hq.shifts.request('gal', { reason: 'task', taskId: t.id, forceNew: true, spareTurn: true }), ShiftBusyError);
    assert.equal(hq.shifts.get('gal-1')!.state, 'live');
    hq.shifts.setFields('gal-1', { in_turn: 0 });
    await hq.scheduler.fill();
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 5000, 'starts once the conversation is idle');
    assert.equal(hq.shifts.get('gal-1')!.state, 'ended');
    assert.equal(launcher.launches.at(-1)!.shiftId, 'gal-2');

    // A lead (no assignee path): unchanged, it runs where it runs and gets no worktree.
    const own = hq.scheduler.addTask({ title: 'לראש הצוות', project: 'proj', identity: 'proj-ceo' });
    await until(() => hq.scheduler.task(own.id)!.state === 'running', 5000, 'lead task running');
    assert.equal(hq.scheduler.task(own.id)!.worktree, null);
    assert.equal(launcher.launches.find((l) => l.identity === 'proj-ceo')!.cwd, r.checkout);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('standing worker: woken by a message on an interrupted task, it works on the task in its worktree', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher } = env;
    const t = hq.scheduler.addTask({ title: 'משימה', project: 'proj', identity: 'gal' });
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 5000, 'running');
    const wt = hq.scheduler.task(t.id)!.worktree!;
    // The watchdog ends a stuck task shift; the task waits at the head of the queue (here: no free slot).
    hq.store.setToggle('scheduler', false);
    await hq.shifts.stop(hq.shifts.current('gal')!.id, 'stuck');
    await until(() => hq.scheduler.task(t.id)!.state === 'interrupted', 3000, 'interrupted');
    assert.equal(hq.scheduler.findTeam('gal').task?.id, t.id, 'close_team finds it by the worker too');
    assert.equal(hq.scheduler.findTeam('גל').task?.id, t.id);
    hq.mailbox.tell({ msg_id: 'm-1', from: 'proj-ceo', to: 'gal', body: 'מה המצב?' });
    await until(() => hq.mailbox.get('m-1')!.state === 'delivered', 3000, 'delivered');
    const l = launcher.launches.at(-1)!;
    assert.equal(l.cwd, wt, 'the task worktree, not the checkout');
    assert.equal(l.taskId, t.id);
    assert.equal(l.resume, false, 'stuck: a new session');
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 3000, 'back on its task');
    // A lead's identity is not a way to its tasks.
    const lead = hq.scheduler.addTask({ title: 'לראש הצוות', project: 'proj', identity: 'proj-ceo', state: 'running' });
    assert.equal(hq.scheduler.findTeam('proj-ceo').task?.id === lead.id, false);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('close_team on a standing worker: it is asked for a handoff, closes itself, or is closed after the grace', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) }, noStart: true });
  try {
    const { hq, clock, cfg } = env;
    await hq.start({ listen: true, timers: false });
    const sock = join(cfg.stateDir, 'hq.sock');
    const close = (team: string, id: string) => post(sock, '/v1/ops', { id, v: 1, ts: new Date().toISOString(), identity: 'proj-ceo', shift: 'proj-ceo-1',
      sessionId: null, op: 'close_team', args: { team, reason: 'עדיפות אחרת' } });

    const a = hq.scheduler.addTask({ title: 'ראשונה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'] });
    await until(() => hq.scheduler.task(a.id)!.state === 'running', 30000, 'running');
    const res = await close(`t${a.id}`, 'proj-ceo-1:c1');
    assert.equal(res.json.result.state, 'closing');
    const ask = hq.mailbox.get(`task-${a.id}-closing`)!;
    assert.equal(ask.to_identity, 'gal');
    assert.match(ask.body, /`handoff`/);
    assert.match(ask.body, /עדיפות אחרת/);
    assert.equal(hq.scheduler.task(a.id)!.state, 'running', 'not stopped before its handoff');
    // A task of its still in the queue closes at once; the one it is on keeps running.
    const queued = hq.scheduler.addTask({ title: 'בתור', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'] });
    const q = await close(`t${queued.id}`, 'proj-ceo-1:c0');
    assert.equal(q.json.result.state, 'closing');
    await until(() => hq.scheduler.task(queued.id)!.state === 'done', 30000, 'queued task closed at once');
    assert.equal(hq.mailbox.get(`task-${queued.id}-closing`), undefined, 'no handoff asked for it');
    assert.match(hq.mailbox.get('proj-ceo-1:c0-close')!.body, /שחיכתה לך בתור בוטלה/, 'not "your shift stops now"');
    // The CLI takes the note in (the fake host does not on its own): left unread, its shift's end would put it back.
    await until(() => hq.mailbox.get('proj-ceo-1:c0-close')!.state === 'delivered', 3000, 'note delivered');
    env.launcher.hosts.get('gal-1')!.deliveryState('proj-ceo-1:c0-close', 'started');
    assert.equal(hq.scheduler.task(a.id)!.state, 'running');
    // It writes a handoff and closes with status done.
    await post(sock, '/v1/ops', { id: 'gal-1:h', v: 1, ts: new Date().toISOString(), identity: 'gal', shift: 'gal-1', sessionId: null, op: 'handoff', args: { state: 'נסגר באמצע' } });
    await post(sock, '/v1/ops', { id: 'gal-1:d', v: 1, ts: new Date().toISOString(), identity: 'gal', shift: 'gal-1', sessionId: null, op: 'status', args: { state: 'done' } });
    await until(() => hq.scheduler.task(a.id)!.state === 'done', 30000, 'closed by the worker');

    // It never answers: the sweep closes it once the grace is over.
    const b = hq.scheduler.addTask({ title: 'שנייה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'] });
    await until(() => hq.scheduler.task(b.id)!.state === 'running', 30000, 'second running');
    await close(`t${b.id}`, 'proj-ceo-1:c2');
    await hq.scheduler.sweep();
    assert.equal(hq.scheduler.task(b.id)!.state, 'running');
    clock.advance(cfg.timers.handoffGraceMs);
    await hq.scheduler.sweep();
    assert.equal(hq.scheduler.task(b.id)!.state, 'done');
    assert.equal(hq.shifts.current('gal'), undefined);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a lead whose task closed while it rested still resumes its session', async () => {
  const env = await makeEnv({ org: ORG });
  try {
    const { hq, launcher } = env;
    const t = hq.scheduler.addTask({ title: 'לראש הצוות', project: 'proj', identity: 'proj-ceo' });
    await until(() => hq.scheduler.task(t.id)!.state === 'running' && hq.shifts.current('proj-ceo')?.state === 'live'
      && hq.shifts.current('proj-ceo')!.host_seq > 0, 5000, 'running, and its session ran');
    await hq.shifts.stop(hq.shifts.current('proj-ceo')!.id, 'rest');
    hq.scheduler.setTaskState(t.id, 'done');
    await hq.shifts.request('proj-ceo', { reason: 'message' });
    assert.equal(launcher.launches.at(-1)!.resume, true);
  } finally { await env.cleanup(); }
});

test('close_team on a standing worker: a handoff ask still queued at the close never wakes it again (#99)', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher, clock, cfg } = env;
    // Its host never comes up: the ask waits in the queue, like a shift that goes live only after the close.
    const launch = launcher.launch.bind(launcher);
    launcher.launch = async (spec) => (spec.identity === 'gal' ? (launcher.launches.push(spec), { unit: spec.unit }) : launch(spec));
    const t = hq.scheduler.addTask({ title: 'משימה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'] });
    await until(() => hq.scheduler.task(t.id)!.state === 'running', 5000, 'running');
    assert.equal(hq.scheduler.closeWithHandoff(t.id, 'proj-ceo', 'עדיפות אחרת'), true);
    const ask = `task-${t.id}-closing`;
    assert.equal(hq.mailbox.get(ask)!.state, 'queued');
    const galLaunches = () => launcher.launches.filter((l) => l.identity === 'gal').length;
    const launches = galLaunches();

    clock.advance(cfg.timers.handoffGraceMs);
    await hq.scheduler.sweep();
    assert.equal(hq.scheduler.task(t.id)!.state, 'done');
    assert.equal(hq.shifts.current('gal'), undefined);
    // A delivery attempt after the close (one in flight, the mailbox sweep, a closing asked again): no shift.
    await hq.mailbox.deliver(ask);
    assert.equal(hq.scheduler.closeWithHandoff(t.id, 'proj-ceo', 'שוב'), false, 'one grace only');
    clock.advance(cfg.timers.deliveryTimeoutMs);
    await hq.mailbox.sweep();
    assert.equal(hq.shifts.current('gal'), undefined, 'not woken in the checkout');
    assert.equal(galLaunches(), launches);
    assert.equal(hq.mailbox.get(ask)!.state, 'failed');
    assert.equal(hq.mailbox.list('proj-ceo').some((m) => m.ref === ask), false, 'nothing to report to the closer');

    // A plain message after the close still wakes it, in the checkout.
    launcher.launch = launch;
    hq.mailbox.tell({ msg_id: 'm-1', from: 'proj-ceo', to: 'gal', body: 'מה למדת?' });
    await until(() => hq.mailbox.get('m-1')!.state === 'delivered', 3000, 'woken by a message');
    assert.equal(launcher.launches.at(-1)!.cwd, r.checkout);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('task-1676: a standing worker that takes its assigned task in its own session (status task) binds it, and hq never opens a second session', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) }, noStart: true });
  try {
    const { hq, launcher, cfg } = env;
    await hq.start({ listen: true, timers: false });
    const sock = join(cfg.stateDir, 'hq.sock');
    const op = (identity: string, shift: string, id: string, o: string, args: Record<string, unknown>) =>
      post(sock, '/v1/ops', { id, v: 1, ts: new Date().toISOString(), identity, shift, sessionId: null, op: o, args });
    // No slot for it (09/11: task-1672 stayed queued), while a message has gal up in the checkout.
    hq.store.setToggle('scheduler', false);
    await hq.shifts.request('gal', { reason: 'message' });
    await until(() => hq.shifts.current('gal')?.state === 'live', 3000, 'live');
    const t = hq.scheduler.addTask({ title: 'פנוי ותפוס', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 0 });
    const other = hq.scheduler.addTask({ title: 'של מישהו אחר', project: 'proj', labels: ['opened-by:proj-ceo'] });

    // Not its task: refused with the reason, and nothing is bound.
    const no = await op('gal', 'gal-1', 'gal-1:n', 'status', { state: 'working', task: String(other.id) });
    assert.equal(no.status, 409);
    assert.match(no.json.reason, /לא הוקצתה לך/);
    assert.equal(hq.scheduler.task(other.id)!.state, 'queued');

    // It starts on it here: one explicit call binds the task to this session.
    const ok = await op('gal', 'gal-1', 'gal-1:c', 'status', { state: 'working', task: `t${t.id}` });
    assert.equal(ok.status, 200);
    const bound = hq.scheduler.task(t.id)!;
    assert.deepEqual([bound.state, bound.shift_id], ['running', 'gal-1']);
    assert.notEqual(bound.started_at, null);
    assert.equal(hq.shifts.get('gal-1')!.task_id, t.id);
    assert.equal((await op('gal', 'gal-1', 'gal-1:c2', 'status', { state: 'working', task: String(t.id) })).status, 200, 'again: a no-op');

    // A slot frees: hq does not start it again, and the session it runs in is not stopped.
    const launches = launcher.launches.filter((l) => l.identity === 'gal').length;
    hq.store.setToggle('scheduler', true);
    await hq.scheduler.fill();
    await hq.scheduler.fill();
    assert.equal(launcher.launches.filter((l) => l.identity === 'gal').length, launches, 'no second session');
    assert.equal(hq.shifts.get('gal-1')!.state, 'live');
    assert.equal(hq.scheduler.task(t.id)!.shift_id, 'gal-1');
    assert.equal(hq.board().find((x) => x.id === 'gal')!.current_task?.id, t.id);

    // The session is on it: another task of its is not taken in the same session.
    const next = hq.scheduler.addTask({ title: 'הבאה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'] });
    const busy = await op('gal', 'gal-1', 'gal-1:b', 'status', { state: 'working', task: String(next.id) });
    assert.equal(busy.status, 409);
    assert.match(busy.json.reason, /כבר על משימה/);

    // Held back on purpose (a proposal, needs-decision): not the worker's to take.
    const prop = hq.scheduler.addTask({ title: 'הצעה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], state: 'proposal' });
    const held = hq.scheduler.addTask({ title: 'מחכה להחלטה', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo', 'needs-decision'] });
    for (const x of [prop, held]) {
      const res = await op('gal', 'gal-1', `gal-1:p${x.id}`, 'status', { state: 'working', task: String(x.id) });
      assert.equal(res.status, 409, x.title);
      assert.match(res.json.reason, /מחכה להחלטה/);
      assert.equal(hq.scheduler.task(x.id)!.state, x.state);
    }

    // Done closes the bound task, like any task of its.
    await op('gal', 'gal-1', 'gal-1:d', 'status', { state: 'done', summary: 'הפורמט מסודר' });
    await until(() => hq.scheduler.task(t.id)!.state === 'done', 30000, 'closed by the worker');
    assert.equal(hq.scheduler.task(t.id)!.summary, 'הפורמט מסודר');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('task-1676: the worker a task is assigned to may close it with close_team; anyone else still may not', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) }, noStart: true });
  try {
    const { hq, cfg } = env;
    await hq.start({ listen: true, timers: false });
    const sock = join(cfg.stateDir, 'hq.sock');
    const close = (identity: string, team: string, id: string) => post(sock, '/v1/ops', { id, v: 1, ts: new Date().toISOString(), identity, shift: `${identity}-1`,
      sessionId: null, op: 'close_team', args: { team } });

    // Opened by yoav (09/11: inbal opened 1648 on yael): gal closes the task it is on, with no handoff ask.
    const a = hq.scheduler.addTask({ title: 'גמורה', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'] });
    await until(() => hq.scheduler.task(a.id)!.state === 'running', 30000, 'running');
    const res = await close('gal', `t${a.id}`, 'gal-1:c1');
    assert.equal(res.status, 200);
    await until(() => hq.scheduler.task(a.id)!.state === 'done', 30000, 'closed by its worker');
    assert.equal(hq.mailbox.get(`task-${a.id}-closing`), undefined, 'not asked for a handoff by itself');
    // Again after status done already closed it: the same task, already done, not a rejection that wakes it.
    const again = await close('gal', `t${a.id}`, 'gal-1:c2');
    assert.equal(again.status, 200);
    assert.equal(again.json.result.already, true);

    // One still waiting in its queue is not its to cancel: whoever opened it would not hear.
    hq.store.setToggle('scheduler', false);
    const q = hq.scheduler.addTask({ title: 'בתור', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'] });
    const cancel = await close('gal', `t${q.id}`, 'gal-1:c3');
    assert.equal(cancel.status, 403);
    assert.match(cancel.json.reason, /עוד לא התחילה/);
    assert.equal(hq.scheduler.task(q.id)!.state, 'queued');

    // Someone who is not its worker, its opener or a manager of theirs: still refused.
    const c = hq.scheduler.addTask({ title: 'של גל', project: 'proj', identity: 'gal', labels: ['opened-by:yoav'] });
    const no = await close('amit', `t${c.id}`, 'amit-1:c1');
    assert.equal(no.status, 403);
    assert.match(no.json.reason, /רק העובד שהמשימה שלו/);
    assert.equal(hq.scheduler.task(c.id)!.state, 'queued');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('task-1676: no claim while hq is starting another task of the same worker (that start would stop the session)', async () => {
  const r = repo();
  const env = await makeEnv({ org: ORG, projects: { proj: charter(r.checkout) }, noStart: true });
  try {
    const { hq, cfg } = env;
    await hq.start({ listen: true, timers: false });
    const sock = join(cfg.stateDir, 'hq.sock');
    hq.store.setToggle('scheduler', false);
    await hq.shifts.request('gal', { reason: 'message' });
    await until(() => hq.shifts.current('gal')?.state === 'live', 3000, 'live');
    const a = hq.scheduler.addTask({ title: 'א', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 2 });
    const b = hq.scheduler.addTask({ title: 'ב', project: 'proj', identity: 'gal', labels: ['opened-by:proj-ceo'], priority: 1 });
    // B's start hangs in its worktree setup (a slow `flutter pub get`).
    const sched = hq.scheduler as unknown as { prepareWorktree: (t: unknown) => Promise<unknown> };
    const prepare = sched.prepareWorktree.bind(hq.scheduler);
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    sched.prepareWorktree = async (t) => { await gate; return prepare(t); };
    hq.store.setToggle('scheduler', true);
    const filling = hq.scheduler.fill();
    await until(() => hq.scheduler.isStarting(b.id), 3000, 'B starting');
    const res = await post(sock, '/v1/ops', { id: 'gal-1:c', v: 1, ts: new Date().toISOString(), identity: 'gal', shift: 'gal-1', sessionId: null,
      op: 'status', args: { state: 'working', task: String(a.id) } });
    assert.equal(res.status, 409);
    assert.match(res.json.reason, /כבר פותח לך את המשימה/);
    assert.equal(hq.scheduler.task(a.id)!.state, 'queued');
    release();
    await filling;
    await until(() => hq.scheduler.task(b.id)!.state === 'running', 5000, 'B runs');
  } finally { await env.cleanup(); r.cleanup(); }
});
