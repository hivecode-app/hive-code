// When a probe is due (nextDue), and the shared ssh connection of the probes (probe-ssh.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextDue, probePhase } from '../src/probes.ts';
import { setProbeSshDir, sharedSsh, socketOf } from '../src/probe-ssh.ts';

const T = Date.parse('2026-12-27T20:00:00Z');

test('nextDue: never later than every, never sooner than three quarters of it, and back on the probe\'s own place', () => {
  for (const everyMs of [10_000, 60_000, 190_000, 900_000]) for (let i = 0; i < 300; i++) {
    const p = { key: `proj/probe-${i}`, everyMs };
    let last = T + i * 7_919;
    for (let r = 0; r < 25; r++) {
      const next = nextDue(p, last);
      assert.ok(next - last <= everyMs && next - last >= everyMs * 0.75, `${p.key} ${everyMs}: ${next - last}`);
      last = next;
    }
    assert.equal(last % everyMs, probePhase(p.key, everyMs), 'the same place whatever the first run was');
  }
});

test('nextDue: probes that all ran together (hq started) don\'t run together again', () => {
  const keys = Array.from({ length: 12 }, (_, i) => ({ key: `proj/p${i}`, everyMs: 300_000 }));
  let at = keys.map(() => T);
  for (let r = 0; r < 30; r++) {
    at = at.map((t, i) => nextDue(keys[i]!, t));
    const ticks = at.map((t) => Math.floor(t / 5_000));
    assert.ok(Math.max(...ticks.map((t) => ticks.filter((x) => x === t).length)) <= 5, `round ${r}: ${ticks}`);
  }
});

const ARGS = ['-o', 'BatchMode=yes', '-i', '/k', 'root@h', 'df'];
const fail = (code: number | null) => Object.assign(new Error(`exit ${code}`), { code });

test('probe ssh: one socket per host and login; another command line, or no directory, is a connection of its own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pssh-'));
  try {
    setProbeSshDir(null);
    assert.equal(socketOf(ARGS), null);
    const seen: string[][] = [];
    await sharedSsh(async (a) => { seen.push(a); return ''; })(ARGS);
    assert.deepEqual(seen, [ARGS], 'as runSsh');
    setProbeSshDir(dir);
    assert.ok(socketOf(ARGS));
    assert.equal(socketOf(ARGS), socketOf([...ARGS.slice(0, 5), 'uptime']), 'the command is not in it');
    assert.notEqual(socketOf(ARGS), socketOf(['-o', 'BatchMode=yes', '-i', '/other', 'root@h', 'df']));
    assert.notEqual(socketOf(ARGS), socketOf(['-o', 'BatchMode=yes', '-i', '/k', 'root@h2', 'df']));
    assert.equal(socketOf(['-N', 'root@h']), null);
    setProbeSshDir(join(dir, 'x'.repeat(80)));
    assert.equal(socketOf(ARGS), null, 'a path too long for a socket');
  } finally { setProbeSshDir(null); rmSync(dir, { recursive: true, force: true }); }
});

test('probe ssh: a command that ssh failed on a shared connection that was there runs once more on its own, in the time left; anything else is as it was', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pssh-'));
  try {
    setProbeSshDir(dir);
    const runs: { shared: boolean; timeout?: number }[] = [];
    const ssh = (code: number | null) => sharedSsh(async (a, _i, timeout) => {
      const shared = a.includes('ControlMaster=auto');
      runs.push({ shared, timeout });
      if (shared) throw fail(code);
      return 'ok';
    });
    await assert.rejects(ssh(255)(ARGS, undefined, 60_000));
    assert.deepEqual(runs.splice(0).map((r) => r.shared), [true], 'no shared connection was there: the server itself failed, asked once');
    writeFileSync(socketOf(ARGS)!, '');
    assert.equal(await ssh(255)(ARGS, undefined, 60_000), 'ok');
    assert.deepEqual(runs.map((r) => r.shared), [true, false]);
    assert.ok(runs[1]!.timeout! <= 60_000 && runs[1]!.timeout! > 50_000);
    runs.length = 0;
    await assert.rejects(ssh(3)(ARGS, undefined, 60_000), /exit 3/);
    await assert.rejects(ssh(null)(ARGS, undefined, 60_000), /exit null/, 'a timeout');
    assert.deepEqual(runs.map((r) => r.shared), [true, true]);
  } finally { setProbeSshDir(null); rmSync(dir, { recursive: true, force: true }); }
});

test('probe ssh: the command that opened the connection runs again too when it froze; a short one never shares', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pssh-'));
  try {
    setProbeSshDir(dir);
    let now = T;
    t.mock.method(Date, 'now', () => now);
    const runs: { shared: boolean; timeout?: number }[] = [];
    const ssh = (tookMs: number) => sharedSsh(async (a, _i, timeout) => {
      const shared = a.includes('ControlMaster=auto');
      runs.push({ shared, timeout });
      if (shared) { now += tookMs; throw fail(255); }
      return 'ok';
    });
    assert.equal(await ssh(15_000)(ARGS, undefined, 60_000), 'ok', 'no socket was there: this command opened it, and ssh gave up on it');
    assert.deepEqual(runs.splice(0), [{ shared: true, timeout: 60_000 }, { shared: false, timeout: 45_000 }]);
    await assert.rejects(ssh(56_000)(ARGS, undefined, 60_000), /exit 255/, 'no time left');
    assert.deepEqual(runs.splice(0).map((r) => r.shared), [true]);
    writeFileSync(socketOf(ARGS)!, '');
    assert.equal(await ssh(0)(ARGS, undefined, 10_000), 'ok');
    assert.deepEqual(runs, [{ shared: false, timeout: 10_000 }], 'on its own, with all of its time');
  } finally { setProbeSshDir(null); rmSync(dir, { recursive: true, force: true }); }
});
