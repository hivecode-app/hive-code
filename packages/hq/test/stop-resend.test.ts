// #32: hq stops a shift itself while a message waits, accepted and unread, in its claude's queue. The next shift is a new
// session that never sees the old queue or its log, so the message goes back to hq's queue before that shift starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineEvent } from '@company/shared';
import { shiftLogPath, statePaths } from '@company/shared';
import { ShiftHost } from '../../shift-host/src/index.ts';
import type { Launcher, LaunchSpec } from '../src/shifts.ts';
import { charter, makeEnv, repo, until, type TestEnv } from './helpers.ts';

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), '../../adapter/test/fixtures/fake-claude.mjs');

const state = (env: TestEnv, id: string) => env.hq.mailbox.get(id)!.state;
/** Every shift that was sent this message, in order. */
const sentTo = (env: TestEnv, id: string) => env.launcher.all.flatMap((h) => h.sent.filter((s) => s.msgId === id).map(() => h.spec.shiftId));
const ownAsks = (env: TestEnv, shift: string) => env.launcher.all.filter((h) => h.spec.shiftId === shift)
  .flatMap((h) => h.sent.filter((s) => /^(nudge|rotate)-/.test(s.msgId)).map((s) => s.msgId));

/** A live shift of `to` in a turn, with `id` accepted behind it and never read. */
async function unread(env: TestEnv, to: string, shift: string, id: string) {
  const { hq, launcher } = env;
  hq.mailbox.tell({ msg_id: id, to, body: 'מחכה בתור של ה-CLI' });
  await until(() => hq.mailbox.get(id)?.state === 'delivered', 3000, `${id} accepted`);
  launcher.hosts.get(shift)!.unread.push(id);
}

/** Read once by `shift`, and neither the sweep nor a late wake sends it again. */
async function readOnceIn(env: TestEnv, id: string, shift: string, ran: string[]) {
  const { hq, launcher, clock, cfg } = env;
  await until(() => state(env, id) === 'delivered' && hq.mailbox.get(id)!.shift_id === shift, 3000, `${id} in ${shift}`);
  launcher.hosts.get(shift)!.deliveryState(id, 'started');
  await until(() => state(env, id) === 'seen', 3000, 'read');
  clock.advance(cfg.timers.deliveryTimeoutMs + 1);
  await hq.mailbox.sweep();
  assert.deepEqual(sentTo(env, id), ran);
}

async function stick(env: TestEnv, shift: string) {
  const { hq, launcher, clock } = env;
  hq.watchdog.procCheck = () => hq.shifts.get(shift)!.proc_start;
  launcher.hosts.get(shift)!.event({ kind: 'text', text: 'מתחיל' });
  await until(() => hq.shifts.get(shift)!.in_turn === 1);
  for (const ms of [10 * 60_000 + 1, 5 * 60_000, 5 * 60_000]) {
    clock.advance(ms);
    await hq.shifts.pingAll();
    await hq.watchdog.sweep();
    const nudge = hq.store.db.prepare(`SELECT id FROM messages WHERE id LIKE ? AND state = 'queued'`).pluck().get(`nudge-${shift}-%`) as string | undefined;
    if (nudge) {
      await until(() => state(env, nudge) === 'delivered');
      launcher.hosts.get(shift)!.unread.push(nudge);
    }
  }
}

test('#32 stuck: an unread message reaches the new shift once, and the nudge to the old one does not', async () => {
  const env = await makeEnv();
  try {
    await unread(env, 'eli', 'eli-1', 'h-1');
    await stick(env, 'eli-1');
    assert.equal(env.hq.shifts.get('eli-1')!.end_reason, 'stuck');
    await until(() => env.launcher.launches.some((l) => l.shiftId === 'eli-2'), 3000, 'new shift');
    assert.equal(env.launcher.launches.at(-1)!.resume, false);
    await readOnceIn(env, 'h-1', 'eli-2', ['eli-1', 'eli-2']);
    assert.equal(ownAsks(env, 'eli-1').length, 1);
    assert.deepEqual(ownAsks(env, 'eli-2'), []);
  } finally { await env.cleanup(); }
});

test('#32 stuck task: an unread message reaches the task\'s next shift once', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher } = env;
    const t = hq.scheduler.addTask({ title: 'משימה', project: 'proj' });
    await hq.scheduler.fill();
    const identity = hq.scheduler.task(t.id)!.identity!;
    await until(() => launcher.hosts.has(`${identity}-1`) && launcher.hosts.get(`${identity}-1`)!.sent.length > 0, 5000, 'brief');
    const brief = launcher.hosts.get(`${identity}-1`)!.sent[0]!.msgId;
    await until(() => state(env, brief) === 'delivered');
    launcher.hosts.get(`${identity}-1`)!.deliveryState(brief, 'started');
    await until(() => state(env, brief) === 'seen');
    await unread(env, identity, `${identity}-1`, 'h-1');
    await stick(env, `${identity}-1`);
    await hq.scheduler.fill();
    await until(() => launcher.hosts.has(`${identity}-2`), 5000, 'next shift');
    await readOnceIn(env, 'h-1', `${identity}-2`, [`${identity}-1`, `${identity}-2`]);
    assert.deepEqual(sentTo(env, brief), [`${identity}-1`]);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('#32 rotation cap: an unread message reaches the clean shift once', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    const result = { kind: 'result', subtype: 'success', isError: false,
      usage: { iterations: [{ input_tokens: 650_000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, type: 'message' }] } } as unknown as EngineEvent;
    hq.mailbox.tell({ msg_id: 'm-1', to: 'eli', body: 'שלום' });
    await until(() => state(env, 'm-1') === 'delivered');
    hq.mailbox.markHandled('m-1');
    const host = launcher.hosts.get('eli-1')!;
    host.event(result);
    await until(() => ownAsks(env, 'eli-1').length === 1, 3000, 'handoff asked');
    hq.store.db.prepare(`INSERT INTO ops (id, identity, shift, op, args, received_at, ack) VALUES ('h', 'eli', 'eli-1', 'handoff', '{}', ?, '{}')`).run(clock.now());
    await unread(env, 'eli', 'eli-1', 'h-1');
    host.event(result);
    await until(() => launcher.launches.some((l) => l.shiftId === 'eli-2'), 3000, 'clean shift');
    assert.equal(hq.shifts.get('eli-1')!.end_reason, 'rotation');
    await readOnceIn(env, 'h-1', 'eli-2', ['eli-1', 'eli-2']);
    assert.deepEqual(ownAsks(env, 'eli-2'), []);
  } finally { await env.cleanup(); }
});

test('#32 rest: a message accepted as the stop began, and one sent during it, are each read once after it', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock, cfg } = env;
    await unread(env, 'eli', 'eli-1', 'h-1');
    const stop = hq.shifts.stop('eli-1', 'rest');
    await until(() => !!hq.shifts.stopDone('eli-1'));
    hq.mailbox.tell({ msg_id: 'h-2', to: 'eli', body: 'תוך כדי העצירה' });
    await stop;
    assert.equal(hq.shifts.get('eli-1')!.end_reason, 'rest');
    await until(() => state(env, 'h-1') === 'delivered' && state(env, 'h-2') === 'delivered', 3000, 'both after the wake');
    const host = launcher.hosts.get('eli-1')!;
    for (const id of ['h-1', 'h-2']) host.deliveryState(id, 'started');
    await until(() => state(env, 'h-1') === 'seen' && state(env, 'h-2') === 'seen');
    clock.advance(cfg.timers.deliveryTimeoutMs + 1);
    await hq.mailbox.sweep();
    assert.deepEqual([sentTo(env, 'h-1').length, sentTo(env, 'h-2').length], [2, 1]);
  } finally { await env.cleanup(); }
});

for (const read of [false, true]) {
  test(`#32 a host that cannot be reached and is killed: ${read ? 'what its log shows as read is not sent again' : 'what it never read is sent to the new shift'}`, async () => {
    const env = await makeEnv();
    try {
      const { hq, launcher, cfg } = env;
      hq.mailbox.tell({ msg_id: 'h-1', to: 'eli', body: 'א' });
      await until(() => state(env, 'h-1') === 'delivered');
      const host = launcher.hosts.get('eli-1')!;
      for (const s of host.sockets) s.destroy();
      await until(() => !hq.shifts.connection('eli-1'));
      host.push = ((f: object) => { const l = { ...f, seq: host.log.at(-1)!.seq + 1 }; host.log.push(l as never); return l; }) as never;
      if (read) host.deliveryState('h-1', 'started');
      const log = shiftLogPath(statePaths('', cfg.stateDir), 'eli-1');
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, host.log.map((l) => JSON.stringify(l)).join('\n') + '\n{"torn');
      await hq.shifts.request('eli', { reason: 'stuck', forceNew: true });
      await until(() => hq.shifts.get('eli-2')?.state === 'live', 3000, 'new shift');
      if (read) {
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(state(env, 'h-1'), 'seen');
        assert.deepEqual(sentTo(env, 'h-1'), ['eli-1']);
      } else await readOnceIn(env, 'h-1', 'eli-2', ['eli-1', 'eli-2']);
    } finally { await env.cleanup(); }
  });
}

test('#32 a shift found dead, then a new shift and not a resume: the unread message reaches it once', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher } = env;
    hq.mailbox.tell({ msg_id: 'h-1', to: 'eli', body: 'א' });
    await until(() => state(env, 'h-1') === 'delivered');
    await launcher.hosts.get('eli-1')!.close();
    hq.shifts.markEnded('eli-1', 'dead', 'crash: process gone');
    await hq.shifts.request('eli', { reason: 'manual', forceNew: true });
    await readOnceIn(env, 'h-1', 'eli-2', ['eli-1', 'eli-2']);
  } finally { await env.cleanup(); }
});

for (const failures of [1, 2]) {
  test(`#32 the unit's kill fails ${failures === 1 ? 'once' : 'twice'}: the unread message still reaches the shift that starts after it`, async () => {
    const env = await makeEnv();
    try {
      const { hq, launcher } = env;
      hq.mailbox.tell({ msg_id: 'h-1', to: 'eli', body: 'א' });
      await until(() => state(env, 'h-1') === 'delivered');
      for (const s of launcher.hosts.get('eli-1')!.sockets) s.destroy();
      await until(() => !hq.shifts.connection('eli-1'));
      const kill = launcher.kill.bind(launcher);
      let left = failures;
      launcher.kill = async (id) => { if (left-- > 0) throw new Error('still active'); return kill(id); };
      const start = () => hq.shifts.request('eli', { reason: 'stuck', forceNew: true });
      if (failures === 2) {
        await assert.rejects(start(), /still active/);
        assert.equal(state(env, 'h-1'), 'delivered', 'its unit may still run: not sent twice');
      }
      const next = await start();
      await readOnceIn(env, 'h-1', next.id, ['eli-1', next.id]);
      assert.ok(hq.store.db.prepare(`SELECT 1 FROM events WHERE type = 'shift.kill_failed'`).get());
    } finally { await env.cleanup(); }
  });
}

test('#32 the watchdog leaves a shift that is being stopped alone', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock } = env;
    hq.mailbox.tell({ msg_id: 'h-1', to: 'eli', body: 'א' });
    await until(() => state(env, 'h-1') === 'delivered');
    launcher.hosts.get('eli-1')!.event({ kind: 'text', text: 'מתחיל' });
    await until(() => hq.shifts.get('eli-1')!.in_turn === 1);
    hq.watchdog.procCheck = () => hq.shifts.get('eli-1')!.proc_start;
    clock.advance(20 * 60_000);
    hq.shifts.setFields('eli-1', { nudged_at: 1, interrupted_at: 1, last_ping_ok_at: clock.now() });
    const stop = hq.shifts.stop('eli-1', 'owner_stop');
    await until(() => !!hq.shifts.stopDone('eli-1'));
    await hq.watchdog.sweep();
    await stop;
    assert.equal(launcher.launches.filter((l) => l.identity === 'eli').length, 1);
    assert.equal(hq.shifts.get('eli-1')!.end_reason, 'owner_stop');
  } finally { await env.cleanup(); }
});

/** The real shift-host over the fake claude, in process. */
class RealHosts implements Launcher {
  hosts = new Map<string, ShiftHost>();
  stateRoot = '';
  async launch(spec: LaunchSpec) {
    chmodSync(FAKE_CLAUDE, 0o755);
    const h = new ShiftHost({
      spec: { identity: spec.identity, shift: spec.shiftId, sessionId: spec.sessionId, resume: spec.resume, cwd: this.stateRoot, settingsFile: '',
        stateRoot: this.stateRoot, configDir: join(this.stateRoot, 'claude'), claudeBin: FAKE_CLAUDE,
        env: { FAKE_CLAUDE_TURN_MS: this.hosts.size ? '20' : '60000' } },
      lingerMs: 10,
    });
    const stop = h.stop.bind(h);
    h.stop = () => stop(100);
    this.hosts.set(spec.shiftId, h);
    await h.start();
    return { unit: spec.unit };
  }
  async kill(shiftId: string) { await this.hosts.get(shiftId)?.stop(); }
}

test('#32 with the real shift-host: stopped mid-turn, the message behind the turn is read once by the new shift', async () => {
  const real = new RealHosts();
  const env = await makeEnv({ deps: { launcher: real } });
  try {
    const { hq, cfg } = env;
    real.stateRoot = cfg.stateDir;
    hq.mailbox.tell({ msg_id: 'm-1', to: 'eli', body: 'first' });
    await until(() => hq.mailbox.get('m-1')!.state === 'seen', 5000, 'the turn');
    hq.mailbox.tell({ msg_id: 'm-2', to: 'eli', body: 'second' });
    await until(() => hq.mailbox.get('m-2')!.state === 'delivered', 5000, 'queued behind it');
    await hq.shifts.request('eli', { reason: 'stuck', forceNew: true });
    assert.equal(hq.shifts.get('eli-1')!.end_reason, 'stuck');
    await until(() => ['seen', 'handled'].includes(hq.mailbox.get('m-2')!.state), 5000, 'read by the new shift');
    const echoes = (id: string) => (hq.store.db.prepare(`SELECT data FROM events WHERE type = 'engine.user_echo'`).pluck().all() as string[])
      .map((d) => JSON.parse(d) as { shift: string; ev: { text: string } }).filter((e) => e.ev.text.includes(`· ${id}]`)).map((e) => e.shift);
    assert.deepEqual([echoes('m-1'), echoes('m-2')], [['eli-1'], ['eli-2']]);
  } finally {
    for (const h of real.hosts.values()) await h.stop();
    await env.cleanup();
  }
});

test('Codex turn that failed before it read the message: sent once more to the same shift, which is never stopped, then a visible failure', async () => {
  const env = await makeEnv();
  try {
    const { hq, launcher, clock, cfg } = env;
    hq.mailbox.tell({ msg_id: 'h-1', to: 'eli', body: 'ראשונה' });
    await until(() => state(env, 'h-1') === 'delivered');
    const host = launcher.hosts.get('eli-1')!;
    hq.mailbox.tell({ msg_id: 'h-2', to: 'eli', body: 'פריסה' });
    await until(() => state(env, 'h-2') === 'delivered');
    host.failLive('h-1');
    host.deliveryState('h-2', 'started');
    host.event({ kind: 'tool_use', toolUseId: 't', name: 'Bash', input: { command: './deploy.sh' } });
    await until(() => sentTo(env, 'h-1').length === 2 && state(env, 'h-1') === 'delivered', 3000, 'sent again');
    clock.advance(cfg.timers.deliveryTimeoutMs + 1);
    await hq.mailbox.sweep();
    host.failLive('h-1');
    await until(() => state(env, 'h-1') === 'failed', 3000, 'second failure');
    clock.advance(cfg.timers.deliveryTimeoutMs + 1);
    await hq.mailbox.sweep();
    assert.deepEqual(sentTo(env, 'h-1'), ['eli-1', 'eli-1']);
    assert.equal(hq.store.db.prepare(`SELECT COUNT(*) FROM inbox WHERE kind = 'delivery_failure' AND ref = 'h-1'`).pluck().get(), 1);
    assert.equal(launcher.launches.filter((l) => l.identity === 'eli').length, 1);
    assert.ok(!host.received.some((f) => f.t === 'stop'), 'the shift at work on another message goes on');
  } finally { await env.cleanup(); }
});
