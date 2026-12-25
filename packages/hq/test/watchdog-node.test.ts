// A shift on a node while hq cannot reach the node (task 2478): on 22/11 hq-host lost its outbound network for minutes
// at a time, ci-host and its shifts were fine, and every ping to a shift there failed. The watchdog must not take that as
// death: the shift is suspect while the node is down, up to NODE_AWAY_MS, and only then the usual rule holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv, until } from './helpers.ts';
import { NODE_AWAY_MS, RemoteNode, type NodeDef, type NodeStatus, type SshRun } from '../src/nodes.ts';

const NODE: NodeDef = { name: 'n2', ssh: 'root@n2.test', projects: [], maxSlots: 2, maxLoad: 0.85, identityFile: null };

/** ssh to n2 that does not get through, as from a machine whose own way out is down. */
const unreachable: SshRun = () => Promise.reject(Object.assign(new Error('ssh: connect to host n2.test port 22: Connection timed out'), { code: 255 }));

test('watchdog: a shift on a node that does not answer is suspect, not dead, while the node is down; dead after NODE_AWAY_MS', async () => {
  const env = await makeEnv({ cfg: { nodes: [NODE] }, deps: { ssh: unreachable } });
  try {
    const { hq, launcher, clock } = env;
    hq.mailbox.tell({ msg_id: 'n-1', to: 'eli', body: 'שלום' });
    await until(() => hq.mailbox.get('n-1')!.state === 'delivered');
    hq.store.db.prepare(`UPDATE shifts SET machine = 'n2' WHERE id = 'eli-1'`).run();
    hq.nodes.get('n2')!.status = null; // its first poll with the shift there: the manager hears of the shift too
    clock.advance(1); // a notice of its own (its msg_id is the time), not the one from hq's start
    await launcher.hosts.get('eli-1')!.close(); // its socket through the forward no longer answers

    for (let i = 0; i < 4; i++) {
      assert.equal((await hq.watchdog.sweep())['eli-1'], 'suspect', `sweep ${i}: the node is down, the shift may be fine`);
      clock.advance(hq.cfg.timers.watchdogMs);
    }
    assert.equal(hq.shifts.get('eli-1')!.state, 'live');
    assert.equal(hq.shifts.get('eli-1')!.dead_signals, 0, 'a sweep while the node is down is not a signal');
    assert.equal(hq.nodes.get('n2')!.status!.downSince, hq.nodes.get('n2')!.status!.at - 3 * hq.cfg.timers.watchdogMs, 'down since its first failed poll');
    const told = hq.store.db.prepare(`SELECT body FROM messages WHERE id LIKE 'node-down-n2-%' ORDER BY rowid DESC LIMIT 1`).get() as { body: string } | undefined;
    assert.ok(told, 'the manager hears of it');
    assert.match(told.body, /1 משמרות רשומות שם\. ה-watchdog לא יסמן אותן כמתות לפני 10 דקות/, 'and that the shifts there are not dead yet');

    clock.advance(NODE_AWAY_MS);
    launcher.mode = 'echo';
    assert.equal((await hq.watchdog.sweep())['eli-1'], 'suspect', 'past the limit: the first signal');
    assert.equal((await hq.watchdog.sweep())['eli-1'], 'dead', 'and the second, as for any shift');
  } finally { await env.cleanup(); }
});

test('watchdog: a shift on a node that answers, whose host does not, is dead on two sweeps as before', async () => {
  const env = await makeEnv({ cfg: { nodes: [NODE] }, deps: { ssh: unreachable } });
  try {
    const { hq, launcher } = env;
    hq.nodes.get('n2')!.status = { up: true, at: hq.store.now(), error: null, totalMb: 32_000, availableMb: 29_000, load1: 0.4, cpus: 8 };
    hq.watchdog.nodeStatus = async () => hq.nodes.get('n2')!.status;
    hq.mailbox.tell({ msg_id: 'n-2', to: 'eli', body: 'שלום' });
    await until(() => hq.mailbox.get('n-2')!.state === 'delivered');
    hq.store.db.prepare(`UPDATE shifts SET machine = 'n2' WHERE id = 'eli-1'`).run();
    await launcher.hosts.get('eli-1')!.close();
    assert.equal((await hq.watchdog.sweep())['eli-1'], 'suspect');
    assert.equal((await hq.watchdog.sweep())['eli-1'], 'dead');
  } finally { await env.cleanup(); }
});

test('watchdog: one poll of a node per sweep, whatever the number of its shifts', async () => {
  const env = await makeEnv({ cfg: { nodes: [NODE] }, deps: { ssh: unreachable } });
  try {
    const { hq, launcher } = env;
    let polls = 0;
    const down: NodeStatus = { up: false, at: hq.store.now(), error: 'timed out', totalMb: 0, availableMb: 0, load1: 0, cpus: 0, downSince: hq.store.now() };
    hq.watchdog.nodeStatus = async () => { polls++; return down; };
    for (const who of ['eli', 'rotem']) {
      hq.mailbox.tell({ msg_id: `p-${who}`, to: who, body: 'שלום' });
      await until(() => hq.mailbox.get(`p-${who}`)!.state === 'delivered');
      hq.store.db.prepare(`UPDATE shifts SET machine = 'n2' WHERE id = ?`).run(`${who}-1`);
      await launcher.hosts.get(`${who}-1`)!.close();
    }
    const r = await hq.watchdog.sweep();
    assert.deepEqual([r['eli-1'], r['rotem-1']], ['suspect', 'suspect']);
    assert.equal(polls, 1, 'in an outage each poll waits out its timeout: two shifts, one poll');
    await hq.watchdog.sweep();
    assert.equal(polls, 2, 'and again on the next sweep, not a stale answer');
  } finally { await env.cleanup(); }
});

test('watchdog: a failed ping from before the outage does not add up with one after it', async () => {
  const env = await makeEnv({ cfg: { nodes: [NODE] }, deps: { ssh: unreachable } });
  try {
    const { hq, launcher } = env;
    let st: NodeStatus = { up: false, at: hq.store.now(), error: 'timed out', totalMb: 0, availableMb: 0, load1: 0, cpus: 0, downSince: hq.store.now() };
    hq.watchdog.nodeStatus = async () => st;
    hq.mailbox.tell({ msg_id: 'd-1', to: 'eli', body: 'שלום' });
    await until(() => hq.mailbox.get('d-1')!.state === 'delivered');
    hq.store.db.prepare(`UPDATE shifts SET machine = 'n2', dead_signals = 1 WHERE id = 'eli-1'`).run();
    await launcher.hosts.get('eli-1')!.close();
    assert.equal((await hq.watchdog.sweep())['eli-1'], 'suspect');
    assert.equal(hq.shifts.get('eli-1')!.dead_signals, 0);
    st = { up: true, at: hq.store.now(), error: null, totalMb: 32_000, availableMb: 29_000, load1: 0.4, cpus: 8 };
    assert.equal((await hq.watchdog.sweep())['eli-1'], 'suspect', 'the node is back and the host still does not answer: the first signal');
    assert.equal((await hq.watchdog.sweep())['eli-1'], 'dead', 'the second');
  } finally { await env.cleanup(); }
});

test('node poll: downSince is its first failed poll in a row, and a good poll clears it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-downsince-'));
  let down = true;
  const run: SshRun = async (args) => {
    if (down && !args.includes('-O')) throw Object.assign(new Error('ssh: connect to host n2.test port 22: Connection timed out'), { code: 255 });
    return args.join(' ').includes('/proc/meminfo') ? 'MemTotal: 32768000 kB\nMemAvailable: 30000000 kB\n0.4\n8\nac:\n' : '';
  };
  const n = new RemoteNode(NODE, dir, run);
  n.spawnMaster = () => spawn('sleep', ['60'], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    assert.equal((await n.poll(1_000)).downSince, 1_000);
    assert.equal((await n.poll(31_000)).downSince, 1_000, 'still down: from the first');
    down = false;
    (n as unknown as { failed: null }).failed = null; // as past FAIL_FAST_MS: the next poll tries to connect again
    const up = await n.poll(61_000);
    assert.equal(up.up, true, String(up.error));
    assert.equal(up.downSince, undefined);
    n.close();
    down = true;
    assert.equal((await n.poll(91_000)).downSince, 91_000, 'a new outage counts from its own start');
  } finally { n.close(); rmSync(dir, { recursive: true, force: true }); }
});
