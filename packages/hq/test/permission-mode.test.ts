// Auto permission mode for task workers: who gets it, what is kept, and that a worker that stops after a block is heard of.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { autoModeSupported, type WalEntry } from '@company/shared';
import { makeEnv, until } from './helpers.ts';
import { IngestError } from '../src/ingest.ts';
import type { Charter } from '../src/workspace.ts';
import { saveWorkSettings } from '../src/onboarding.ts';
import { autoEnvironment, autoModeRefusal, modeStats, taskDenials } from '../src/permission-mode.ts';
import { hostArgs } from '../src/shifts.ts';

const CHARTER = '---\nproject: agent-company\nstatus: active\n---\n';
const REASON = '[Merge Without Review] Merging a pull request that has no approval';
const op = (identity: string, name: WalEntry['op'], args: Record<string, unknown>, id: string): WalEntry =>
  ({ id, v: 1, ts: new Date().toISOString(), identity, shift: `${identity}-1`, sessionId: null, op: name, args });

async function running(auto: boolean, extra: Record<string, unknown> = {}) {
  const e = await makeEnv({ projects: { 'agent-company': CHARTER } });
  saveWorkSettings(e.hq.store, e.cfg, { autoMode: auto });
  const t = e.hq.scheduler.addTask({ title: 'משימה', body: 'b', project: 'agent-company', labels: ['opened-by:yoav'], ...extra });
  await e.hq.scheduler.fill();
  const id = `agent-company-t${t.id}`;
  const mine = () => e.launcher.launches.filter((l) => l.identity === id);
  await until(() => mine().length === 1);
  const shift = e.hq.shifts.current(id)!;
  await until(() => e.hq.shifts.get(shift.id)?.state === 'live');
  const host = e.launcher.hosts.get(shift.id)!;
  const blocked = (toolUseId: string, command = 'gh pr merge 7 --admin') => {
    host.event({ kind: 'tool_use', name: 'Bash', input: { command }, toolUseId } as never);
    host.event({ kind: 'other', type: 'system', subtype: 'permission_denied', raw: { tool_name: 'Bash', tool_use_id: toolUseId, decision_reason_type: 'classifier', decision_reason: REASON } } as never);
    host.event({ kind: 'tool_result', toolUseId, isError: true, preview: 'denied' } as never);
  };
  const tell = (toolUseId: string, to: string) => {
    host.event({ kind: 'tool_use', name: 'mcp__company__tell', input: { to, body: 'x' }, toolUseId } as never);
    host.event({ kind: 'tool_result', toolUseId, isError: false, preview: '{"queued":true}' } as never);
  };
  const end = () => host.event({ kind: 'result', subtype: 'success', isError: false, text: 'done' } as never);
  const busy = () => host.push({ t: 'lifecycle', ts: new Date().toISOString(), state: 'busy' } as never);
  const settled = () => until(() => e.hq.shifts.get(shift.id)!.host_seq >= host.disk.log.at(-1)!.seq);
  const told = () => e.hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE ?`).all(`task-${t.id}-denied-%`) as { to_identity: string; body: string }[];
  return { ...e, t, id, mine, shift, host, blocked, tell, busy, end, settled, told, task: () => e.hq.scheduler.task(t.id)! };
}

test('the switch: off, a task worker runs in bypassPermissions; on, new ones run in auto and started ones do not change', async () => {
  const e = await running(false);
  try {
    assert.equal(e.mine()[0]!.autoEnvironment, undefined);
    assert.equal(hostArgs(e.mine()[0]!, '/s')['permission-mode'], undefined);
    assert.equal(e.task().permission_mode, 'bypassPermissions');
    assert.doesNotMatch(readFileSync(e.mine()[0]!.systemPromptFile!, 'utf8'), /Your permission mode/);
    saveWorkSettings(e.hq.store, e.cfg, { autoMode: true });
    await e.hq.shifts.request(e.id, { reason: 'manual', forceNew: true, taskId: e.t.id });
    assert.equal(e.mine()[1]!.autoEnvironment, undefined, 'fixed at the first launch');
  } finally { await e.cleanup(); }
});

test('auto: the mode, what the classifier is told and the prompt note reach the shift, and a resume keeps them', async () => {
  const e = await running(true);
  try {
    assert.equal(e.task().permission_mode, 'auto');
    const args = hostArgs(e.mine()[0]!, '/s');
    assert.equal(args['permission-mode'], 'auto');
    assert.deepEqual(args['auto-environment'], e.mine()[0]!.autoEnvironment);
    assert.match(readFileSync(e.mine()[0]!.systemPromptFile!, 'utf8'), /# Your permission mode: auto[^#]*$/, 'last in the prompt');
    saveWorkSettings(e.hq.store, e.cfg, { autoMode: false });
    e.end();
    await e.settled();
    await e.hq.shifts.stop(e.shift.id, 'rest');
    await e.hq.shifts.request(e.id, { reason: 'message' });
    assert.equal(e.mine().length, 2);
    assert.equal(e.mine()[1]!.resume, true);
    assert.ok(e.mine()[1]!.autoEnvironment);
    await e.hq.shifts.request('yoav', { reason: 'message' });
    assert.equal(e.launcher.launches.find((l) => l.identity === 'yoav')!.autoEnvironment, undefined, 'a standing worker never runs in auto');
  } finally { await e.cleanup(); }
});

test('open_team permission_mode wins over the switch, and only a fresh Claude task worker takes it', async () => {
  const e = await makeEnv({ projects: { 'agent-company': CHARTER } });
  try {
    const open = (args: Record<string, unknown>, id: string) => e.hq.ingest.op(op('yoav', 'open_team', { name: 'x', purpose: 'y', project: 'agent-company', ...args }, id));
    const r = open({ permission_mode: 'auto' }, 'yoav-1:0') as { result: { task: number } };
    assert.equal(e.hq.scheduler.task(r.result.task)!.permission_mode, 'auto');
    assert.throws(() => open({ permission_mode: 'plan' }, 'yoav-1:1'), IngestError);
    assert.throws(() => open({ permission_mode: 'auto', engine: 'codex' }, 'yoav-1:2'), IngestError);
    assert.throws(() => open({ permission_mode: 'auto', assignee: 'ac-ceo' }, 'yoav-1:3'), IngestError);
  } finally { await e.cleanup(); }
});

test('an older Claude Code: the switch and open_team refuse auto and say why, and the settings name the needed version', async () => {
  const e = await makeEnv({ projects: { 'agent-company': CHARTER }, cfg: { claudeVersion: '2.1.303' } });
  try {
    assert.throws(() => saveWorkSettings(e.hq.store, e.cfg, { autoMode: true }), /needs Claude Code 2\.1\.358 or later; this server runs 2\.1\.303/);
    saveWorkSettings(e.hq.store, e.cfg, { autoMode: false, parallel: 3 });
    const open = (mode: string, id: string) => e.hq.ingest.op(op('yoav', 'open_team', { name: 'x', purpose: 'y', project: 'agent-company', permission_mode: mode }, id));
    assert.throws(() => open('auto', 'yoav-1:0'), (err: IngestError) => err.status === 409 && /2\.1\.358/.test(err.he!));
    open('bypassPermissions', 'yoav-1:1');
    assert.deepEqual(autoModeRefusal(e.cfg), { min: '2.1.358', version: '2.1.303' });
    for (const [v, ok] of [['2.1.358', true], ['2.1.1000', true], ['2.2.0', true], ['3.0.0', true], ['2.1.357', false], ['1.9.999', false], ['x', false]] as const) assert.equal(autoModeSupported(v), ok, v);
  } finally { await e.cleanup(); }
});

test('a turn that ends after a block nobody heard of: the task is stuck with the reason and the opener hears it once', async () => {
  const e = await running(true);
  try {
    e.blocked('toolu_1');
    e.end();
    await until(() => e.told().length === 1);
    assert.equal(e.told()[0]!.to_identity, 'yoav');
    assert.match(e.told()[0]!.body, /gh pr merge 7 --admin/);
    assert.match(e.told()[0]!.body, /Merge Without Review/);
    assert.match(e.task().stuck_reason!, /נעצר אחרי פעולה שנחסמה: Bash: gh pr merge 7/);
    const row = e.hq.board().find((b) => b.id === e.id)!;
    assert.equal(row.status, 'stuck');
    assert.match(row.blocked_on!, /gh pr merge/);
    e.busy();
    e.host.event({ kind: 'user_echo', text: 'go on' } as never);
    await until(() => e.task().stuck_reason == null);
    e.end();
    await e.settled();
    assert.equal(e.told().length, 1, 'a turn with no block reports nothing');
    assert.ok(e.task().stuck_at, 'the comparison still counts it');
  } finally { await e.cleanup(); }
});

test('a worker that told its opener is not reported again; telling someone else is not enough', async () => {
  const e = await running(true);
  try {
    e.blocked('toolu_1'); e.tell('toolu_2', 'yoav'); e.end();
    await e.settled();
    assert.equal(e.told().length, 0);
    assert.equal(e.task().stuck_reason, null);
    e.blocked('toolu_3'); e.tell('toolu_4', 'ac-ceo-2'); e.end();
    await until(() => e.told().length === 1);
  } finally { await e.cleanup(); }
});

test('20 blocks in a row, and the CLI ends the turn with an error: all are kept and it is reported once', async () => {
  const e = await running(true);
  try {
    for (let i = 0; i < 20; i++) e.blocked(`toolu_${i}`);
    e.host.event({ kind: 'result', subtype: 'error_during_execution', isError: true, text: '20 actions were refused' } as never);
    await until(() => e.told().length === 1);
    assert.equal(taskDenials(e.hq.store, e.t.id).count, 20);
    assert.ok(e.task().stuck_reason);
  } finally { await e.cleanup(); }
});

test('a block while a report is on its way is not covered by it', async () => {
  const e = await running(true);
  try {
    e.blocked('toolu_1');
    e.host.event({ kind: 'tool_use', name: 'mcp__company__tell', input: { to: 'yoav', body: 'x' }, toolUseId: 'toolu_2' } as never);
    e.blocked('toolu_3', 'gh release create v9');
    e.host.event({ kind: 'tool_result', toolUseId: 'toolu_2', isError: false, preview: '{"queued":true}' } as never);
    e.end();
    await until(() => e.told().length === 1);
    assert.match(e.told()[0]!.body, /gh release create v9/);
  } finally { await e.cleanup(); }
});

test('background work does not hold the report, and an account switch keeps the block', async () => {
  const e = await running(true);
  try {
    e.blocked('toolu_1');
    await e.settled();
    e.hq.shifts.markEnded(e.shift.id, 'ended', 'account_switch');
    assert.equal(e.told().length, 0);
    assert.match(e.hq.shifts.get(e.shift.id)!.denied!, /gh pr merge/);
  } finally { await e.cleanup(); }
  const b = await running(true);
  try {
    b.host.event({ kind: 'other', type: 'system', subtype: 'task_started', raw: { task_id: 'bg1', is_backgrounded: true } } as never);
    b.blocked('toolu_1');
    await b.settled();
    assert.equal(b.hq.shifts.get(b.shift.id)!.bg_tasks, '["bg1"]');
    b.end();
    await until(() => b.told().length === 1);
  } finally { await b.cleanup(); }
});

test('the process ends after a block: reported', async () => {
  const e = await running(true);
  try {
    e.blocked('toolu_1');
    e.host.push({ t: 'lifecycle', ts: new Date().toISOString(), state: 'exited', exitCode: 1 } as never);
    await until(() => e.told().length === 1);
  } finally { await e.cleanup(); }
});

test('auto mode did not turn on: the task leaves the queue and the opener hears how to run it', async () => {
  const e = await running(true);
  try {
    e.host.push({ t: 'lifecycle', ts: new Date().toISOString(), state: 'exited', exitCode: 76, error: 'auto_mode_missing' } as never);
    await until(() => e.hq.shifts.get(e.shift.id)?.state === 'ended');
    const m = e.hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE ?`).all(`task-${e.t.id}-guard-missing-%`) as { to_identity: string; body: string }[];
    assert.equal(m.length, 1);
    assert.match(m[0]!.body, /did not turn it on/);
    assert.ok(JSON.parse(e.task().labels).includes('needs-decision'));
    assert.ok(e.task().stuck_reason);
  } finally { await e.cleanup(); }
});

test('each block is kept once with its command, and the comparison counts both modes', async () => {
  const e = await running(true);
  try {
    e.blocked('toolu_1');
    e.blocked('toolu_1');
    e.host.event({ kind: 'tool_use', name: 'Agent', input: { prompt: 'p' }, toolUseId: 'toolu_2' } as never);
    e.host.event({ kind: 'other', type: 'system', subtype: 'permission_denied', raw: { tool_name: 'Agent', tool_use_id: 'toolu_2', message: 'r' } } as never);
    e.host.event({ kind: 'other', type: 'system', subtype: 'permission_denied', raw: { tool_name: 'Bash', tool_use_id: 'toolu_unseen', decision_reason: 'r' } } as never);
    await until(() => taskDenials(e.hq.store, e.t.id).count === 3);
    const d = taskDenials(e.hq.store, e.t.id);
    assert.ok(d.last.some((x) => x.command === 'gh pr merge 7 --admin' && x.reason === REASON && x.ts > 0));
    assert.ok(d.last.some((x) => x.command === '{"prompt":"p"}' && x.reason === 'r'));
    assert.ok(d.last.some((x) => x.command === '' && x.reason === 'r'), 'a call hq did not see is still counted');
    e.host.event({ kind: 'result', subtype: 'success', isError: false, text: 'ok', usage: { input_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 20, output_tokens: 7 } } as never);
    await e.settled();
    e.hq.scheduler.setTaskState(e.t.id, 'done');
    const [bypass, auto] = modeStats(e.hq.store);
    assert.equal(bypass!.tasks, 0);
    const { avg_ms, ...rest } = auto!;
    assert.equal(typeof avg_ms, 'number');
    assert.deepEqual(rest, { mode: 'auto', tasks: 1, done: 1, stuck: 1, denials: 3, tasks_with_denials: 1,
      input_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 20, output_tokens: 7 });
  } finally { await e.cleanup(); }
});

test('status blocked counts as stuck in both modes', async () => {
  for (const auto of [true, false]) {
    const e = await running(auto);
    try {
      e.hq.ingest.op(op(e.id, 'status', { state: 'blocked', note: 'אין הרשאה למיזוג' }, `${e.id}-1:0`));
      assert.ok(e.task().stuck_at);
      assert.equal(e.task().stuck_reason, auto ? 'אין הרשאה למיזוג' : null);
      assert.equal(modeStats(e.hq.store).find((m) => m.mode === (auto ? 'auto' : 'bypassPermissions'))!.stuck, 1);
    } finally { await e.cleanup(); }
  }
});

test('the classifier hears the project\'s repo and the server, and no permission', () => {
  const charter = { project: 'ac', checkouts: [{ name: 'ac', path: '/srv/ac', repo: 'owner/ac' }, { name: 'web', path: '/srv/web', repo: 'owner/web' }] } as unknown as Charter;
  const env = autoEnvironment(charter, '/srv/ac/.worktrees/t1', 'node2').join('\n');
  assert.match(env, /github\.com\/owner\/ac, github\.com\/owner\/web/);
  assert.match(env, /\/srv\/ac\/\.worktrees\/t1/);
  assert.match(env, /This machine \(node2\)/);
  assert.doesNotMatch(env, /allow|may |approved/i);
  assert.doesNotMatch(autoEnvironment(null, '/w', 'local').join('\n'), /github/);
});
