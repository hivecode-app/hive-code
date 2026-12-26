import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeEnv } from './helpers.ts';
import { LEAD, STRAY, YIELD } from '../src/cpu-priority.ts';
import { scopeProps } from '../src/heavy.ts';
import { shiftUnit } from '../src/shifts.ts';

const envs: Awaited<ReturnType<typeof makeEnv>>[] = [];
after(async () => { for (const e of envs) await e.cleanup(); });

const STRAY_SCOPE = 'app-org.chromium.Chromium-41.scope', SHARED_SCOPE = 'app-org.chromium.Chromium-42.scope';

/** A cgroup tree of plain files; `set` does what systemd does to them. */
async function setup() {
  const env = await makeEnv();
  envs.push(env);
  const { hq } = env;
  await hq.shifts.request('ac-ceo', { reason: 'message' });
  hq.store.db.prepare(`INSERT INTO toggles (key, enabled, manual, description, updated_at) VALUES ('yoav/cpu-priority', 1, 0, '', 0)`).run();
  const root = join(env.dir, 'cg'), app = join(root, 'app.slice'), proc = join(env.dir, 'proc');
  const lead = shiftUnit(hq.shifts.current('ac-ceo')!.id);
  const dirs: Record<string, string> = { 'user.slice': join(root, 'user.slice'), [lead]: join(app, 'app-shifts.slice', lead), [STRAY_SCOPE]: join(app, STRAY_SCOPE), [SHARED_SCOPE]: join(app, SHARED_SCOPE) };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  for (const u of ['user.slice', STRAY_SCOPE, SHARED_SCOPE]) writeFileSync(join(dirs[u]!, 'cpu.weight'), '100\n');
  // As measured on a real Chromium: the main process is in its own scope with no environment left, its zygotes stay where it was opened.
  const file = (p: string, text: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
  for (const [pid, child, unit] of [['41', '51', 'app-shifts.slice/company-shift@x-1.service'], ['42', '52', 'agent-company-chrome.service']] as const) {
    file(join(proc, pid, 'environ'), '/opt/chrome --headless=new\0\0');
    file(join(proc, pid, 'task', pid, 'children'), `${child} `);
    file(join(proc, child, 'cgroup'), `0::/user.slice/user-1.slice/user@1.service/app.slice/${unit}\n`);
  }
  const calls: string[] = [];
  Object.assign(hq.cpuPriority, { app, proc, set: async (unit: string, w: number) => { calls.push(unit); writeFileSync(join(dirs[unit]!, 'cpu.weight'), `${w}\n`); } });
  const weight = (u: string) => { const f = join(dirs[u]!, 'cpu.weight'); return existsSync(f) ? Number(readFileSync(f, 'utf8')) : null; };
  return { hq, lead, dirs, calls, weight };
}

test('a lead goes up; containers and a browser a worker opened go down; the shared browser stays; once each', async () => {
  const { hq, lead, calls, weight } = await setup();
  await hq.cpuPriority.sweep();
  assert.deepEqual([weight(lead), weight('user.slice'), weight(STRAY_SCOPE), weight(SHARED_SCOPE)], [LEAD, YIELD, STRAY, 100]);
  await hq.cpuPriority.sweep();
  assert.equal(calls.length, 3);
});

test('systemd puts the memory limits of the shifts back when a lead is raised: they are raised again at once', async () => {
  const { hq } = await setup();
  let sweeps = 0;
  hq.memoryLimit.sweep = async () => { sweeps++; };
  await hq.cpuPriority.sweep();
  await hq.cpuPriority.sweep();
  assert.equal(sweeps, 1);
});

test('a task worker is not raised', async () => {
  const { hq, lead, weight } = await setup();
  hq.store.db.prepare(`UPDATE identities SET lifecycle = 'ephemeral' WHERE id = 'ac-ceo'`).run();
  await hq.cpuPriority.sweep();
  assert.equal(weight(lead), null);
});

test('a weight someone else set stays, on and off', async () => {
  const { hq, lead, dirs, weight } = await setup();
  writeFileSync(join(dirs[lead]!, 'cpu.weight'), '10\n');
  await hq.cpuPriority.sweep();
  hq.store.setToggle('yoav/cpu-priority', false);
  await hq.cpuPriority.sweep();
  assert.equal(weight(lead), 10);
});

test('switched off: what it set goes back to the default, and nothing is set again', async () => {
  const { hq, lead, calls, weight } = await setup();
  await hq.cpuPriority.sweep();
  hq.store.setToggle('yoav/cpu-priority', false);
  await hq.cpuPriority.sweep();
  await hq.cpuPriority.sweep();
  assert.deepEqual([lead, 'user.slice', STRAY_SCOPE].map(weight), [100, 100, 100]);
  assert.equal(calls.length, 6);
});

test('one unit that fails does not hold the others, and is reported; one that ended meanwhile is not', async () => {
  const { hq, lead, dirs, weight } = await setup();
  const set = hq.cpuPriority.set;
  hq.cpuPriority.set = async (u, w) => { if (u === 'user.slice') throw new Error('refused'); return set(u, w); };
  await assert.rejects(hq.cpuPriority.sweep(), /refused/);
  assert.deepEqual([weight(lead), weight(STRAY_SCOPE)], [LEAD, STRAY]);
  hq.cpuPriority.set = async (u) => { rmSync(dirs[u]!, { recursive: true }); throw new Error('not loaded'); };
  await hq.cpuPriority.sweep();
});

test('with ten shifts busy, two of them leads, a worker still outweighs a build, the containers and a stray browser', () => {
  const worker = 100 * 100 / (2 * LEAD + 8 * 100);
  for (const w of [scopeProps({ memMb: 1, cpu: 4 }).cpuWeight, YIELD, STRAY]) assert.ok(w < worker, `${w} < ${worker.toFixed(1)}`);
  assert.equal(scopeProps({ memMb: 1, cpu: 64 }).cpuWeight, 10);
  assert.equal(scopeProps({ memMb: 1, cpu: 0.2 }).cpuWeight, 1);
});
