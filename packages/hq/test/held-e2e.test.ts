// Task 3719, end to end: the real hq and the real shift-host, over its socket, on a claude that writes its queue to its
// transcript and never reads it back (fake-claude, FAKE_CLAUDE_TRANSCRIPT). What waited in that queue as the run ended
// reaches the worker once in the next run, through the host's own memory of what it already sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
      // One the CLI never read keeps its uuid, so the CLI would skip it had it taken it after all.
      const uuids = readFileSync(join(env.cfg.stateDir, 'shifts/eli-1.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((f) => f.t === 'delivery' && f.msgId === 'm-a').map((f) => f.uuid);
      assert.equal(new Set(uuids).size, 1);
      assert.equal(hosts.launches.length, 2);
      assert.deepEqual(hq.inbox.open().filter((i) => i.kind === 'delivery_failure'), []);
    } finally { await env.cleanup(); for (const h of hosts.hosts) await h.stop(100).catch(() => {}); }
  });
}
