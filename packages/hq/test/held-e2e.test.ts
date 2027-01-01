// Task 3719, end to end: the real hq and the real shift-host, over its socket, on a claude that writes its queue to its
// transcript and never reads it back (fake-claude, FAKE_CLAUDE_TRANSCRIPT). What waited in that queue as the run ended
// reaches the worker once in the next run, through the host's own memory of what it already sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ShiftHost } from '../../shift-host/src/index.ts';
import type { ClaudeProcess } from '../../adapter/src/index.ts';
import type { Launcher, LaunchSpec } from '../src/shifts.ts';
import { makeEnv, until } from './helpers.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), '../../adapter/test/fixtures/fake-claude.mjs');
chmodSync(FAKE, 0o755);

/** Runs each shift on a real ShiftHost in this process, on the fake claude. */
class RealHosts implements Launcher {
  hosts: ShiftHost[] = [];
  launches: LaunchSpec[] = [];
  stateRoot = '';
  readonly root = mkdtempSync(join(tmpdir(), 'held-'));
  /** The turns of the run end once this file exists. */
  go = '';
  async launch(spec: LaunchSpec) {
    this.launches.push(spec);
    this.go = join(this.root, `go-${this.launches.length}`);
    const cwd = join(this.root, 'cwd');
    mkdirSync(cwd, { recursive: true });
    const host = new ShiftHost({ lingerMs: 10, spec: { identity: spec.identity, shift: spec.shiftId, sessionId: spec.sessionId, resume: spec.resume, cwd,
      settingsFile: '', stateRoot: this.stateRoot, claudeBin: FAKE, configDir: join(this.root, 'cfg'),
      env: { FAKE_CLAUDE_TRANSCRIPT: '1', FAKE_CLAUDE_STRICT_RESUME: '1', FAKE_CLAUDE_TURN_MS: this.go } } });
    this.hosts.push(host);
    await host.start();
    return { unit: spec.unit };
  }
  async kill() { await this.hosts.at(-1)?.stop(100); }
  /** Every record of the session's transcript. */
  records(): { type: string; operation?: string; content?: string; message?: { content: string } }[] {
    const dir = join(this.root, 'cfg/projects');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap((d) => readdirSync(join(dir, d)).flatMap((f) => readFileSync(join(dir, d, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l))));
  }
  /** The session's transcript shows `text` as a turn of its own. */
  addTurn(uuid: string, text: string) {
    const dir = join(this.root, 'cfg/projects'), [project] = readdirSync(dir), [file] = readdirSync(join(dir, project!));
    appendFileSync(join(dir, project!, file!), JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: text } }) + '\n');
  }
  /** How many turns carried `word`. */
  turns(word: string) { return this.records().filter((r) => r.type === 'user' && r.message!.content.includes(word)).length; }
}

for (const how of ['stopped', 'killed'] as const) for (const newMessage of [false, true]) {
  test(`what waited in the CLI's queue reaches the worker once after a resume: the CLI was ${how}, ${newMessage ? 'and a new message came' : 'and nothing new came'}`, async () => {
    const hosts = new RealHosts();
    const env = await makeEnv({ deps: { launcher: hosts, now: Date.now } });
    hosts.stateRoot = env.cfg.stateDir;
    try {
      const { hq } = env;
      const state = (id: string) => hq.mailbox.get(id)!.state;
      hq.mailbox.tell({ msg_id: 'm-first', from: 'yoav', to: 'eli', body: 'APPLE' });
      await until(() => state('m-first') === 'seen', 'the first turn began');
      for (const [id, body] of [['m-a', 'BANANA'], ['m-b', 'CHERRY']] as const) {
        hq.mailbox.tell({ msg_id: id, from: 'yoav', to: 'eli', body });
        await until(() => state(id) === 'delivered', `${id} accepted`);
      }
      await until(() => hosts.records().filter((r) => r.operation === 'enqueue').length === 3, 'in the queue');
      const first = hosts.hosts[0]!;
      if (how === 'stopped') await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
      else (first.claude as ClaudeProcess).killGroup('SIGKILL');
      await until(() => !hq.shifts.current('eli') || hosts.hosts.length > 1, 'ended');
      assert.deepEqual([hosts.turns('BANANA'), hosts.turns('CHERRY')], [0, 0], 'the run ended behind its first turn');
      if (newMessage) hq.mailbox.tell({ msg_id: 'm-new', from: 'yoav', to: 'eli', body: 'DATE' });
      await until(() => first.state === 'exited', 'its host is done');
      await until(() => { void hq.mailbox.sweep(); return hosts.hosts.length === 2 && !!hosts.hosts[1]!.claude; }, 'resumed');
      assert.equal(hosts.launches[1]!.resume, true);
      writeFileSync(hosts.go, '');
      const ids = ['m-a', 'm-b', ...(newMessage ? ['m-new'] : [])];
      await until(() => ids.every((id) => state(id) === 'seen'), 'read in the resume');
      await hq.mailbox.sweep(); await hq.store.idle();
      assert.deepEqual(['APPLE', 'BANANA', 'CHERRY', 'DATE'].map((w) => hosts.turns(w)), [1, 1, 1, newMessage ? 1 : 0], 'each once');
      assert.equal(hosts.launches.length, 2);
      assert.deepEqual(hq.inbox.open().filter((i) => i.kind === 'delivery_failure'), []);
    } finally { await env.cleanup(); for (const h of hosts.hosts) await h.stop(100).catch(() => {}); }
  });
}

/** A worker that stopped with m-a in its CLI's queue, which its transcript then shows as a turn: hq sends it again, and the CLI skips it. */
async function skipped(run: (w: { hosts: RealHosts; hq: Awaited<ReturnType<typeof makeEnv>>['hq']; state: (id: string) => string }) => Promise<void>) {
  const hosts = new RealHosts();
  const env = await makeEnv({ deps: { launcher: hosts, now: Date.now } });
  hosts.stateRoot = env.cfg.stateDir;
  try {
    const { hq } = env;
    const state = (id: string) => hq.mailbox.get(id)!.state;
    hq.mailbox.tell({ msg_id: 'm-first', from: 'yoav', to: 'eli', body: 'APPLE' });
    await until(() => state('m-first') === 'seen', 'the first turn began');
    hq.mailbox.tell({ msg_id: 'm-a', from: 'yoav', to: 'eli', body: 'BANANA' });
    await until(() => state('m-a') === 'delivered', 'accepted');
    const first = hosts.hosts[0]!;
    const log = () => readFileSync(join(env.cfg.stateDir, 'shifts/eli-1.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { t: string; msgId?: string; uuid?: string });
    await hq.shifts.stop('eli-1', 'rest', hq.shifts.get('eli-1')!.started_at);
    await until(() => !hq.shifts.current('eli') && first.state === 'exited' && state('m-a') === 'queued', 'ended');
    hosts.addTurn(log().find((f) => f.t === 'delivery' && f.msgId === 'm-a')!.uuid!, 'BANANA');
    await until(() => { void hq.mailbox.sweep(); return hosts.hosts.length === 2 && !!hosts.hosts[1]!.claude; }, 'resumed');
    await until(() => state('m-a') === 'seen', 'skipped');
    await run({ hosts, hq, state });
    assert.equal(hosts.turns('BANANA'), 1, 'never a second turn');
  } finally { await env.cleanup(); for (const h of hosts.hosts) await h.stop(100).catch(() => {}); }
}

test('a message claude skips, because it had read it, is seen and leaves no turn open', () => skipped(async ({ hosts, hq }) => {
  const host = hosts.hosts[1]!;
  await until(() => host.state === 'idle' && hq.shifts.get('eli-1')!.in_turn === 0, 'idle again');
  assert.equal((host.claude as unknown as { busy: boolean }).busy, false, 'nor does a stop wait for one');
}));

test('while another turn runs, a message claude skips does not end it', () => skipped(async ({ hosts, hq, state }) => {
  const host = hosts.hosts[1]!;
  await until(() => host.state === 'idle', 'the first skip');
  hq.mailbox.tell({ msg_id: 'm-new', from: 'yoav', to: 'eli', body: 'DATE' });
  await until(() => state('m-new') === 'seen' && hq.shifts.get('eli-1')!.in_turn === 1, 'another turn runs');
  const uuid = (host as unknown as { deliveries: Map<string, { uuid: string }> }).deliveries.get('m-a')!.uuid;
  const said: string[] = [];
  const claude = host.claude as unknown as { h: { onLifecycle: (l: { commandUuid: string; state: string }) => void }; sendUser: ClaudeProcess['sendUser']; busy: boolean };
  const on = claude.h.onLifecycle;
  claude.h.onLifecycle = (l) => { on(l); if (l.commandUuid === uuid) said.push(l.state); };
  claude.sendUser('BANANA', 'next', uuid);
  await until(() => said.includes('completed'), 'the second skip');
  await hq.store.idle();
  assert.deepEqual([host.state, hq.shifts.get('eli-1')!.in_turn, claude.busy], ['busy', 1, true]);
  writeFileSync(hosts.go, '');
  await until(() => host.state === 'idle' && hq.shifts.get('eli-1')!.in_turn === 0, 'its own end');
}));
