// Issue #59: a worker's memory limit follows the room on the machine, and one that is throttled anyway hears it once.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeEnv as make } from './helpers.ts';
import { BASE_MB, CALM_AFTER_MS, MemoryLimit, NOTICE_AFTER_MS, nextLimit, shiftsSlice, type CgroupMem } from '../src/memory-limit.ts';
import { shiftUnit } from '../src/shifts.ts';

const envs: Awaited<ReturnType<typeof make>>[] = [];
after(async () => { for (const e of envs) await e.cleanup(); });
const MB = 1024 ** 2;

/** An hq with one live worker (ac-ceo) and a cgroup tree of plain files. */
async function setup(availableMb = 13_000) {
  const env = await make();
  envs.push(env);
  const { hq } = env;
  await hq.shifts.request('ac-ceo', { reason: 'message' });
  const slice = join(env.dir, 'app-shifts.slice');
  const shift = hq.shifts.current('ac-ceo')!;
  const put = (dir: string, m: { used: number; current?: number; limit?: number | 'max'; psi?: number }) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'memory.stat'), `anon ${m.used * MB}\nfile 0\nshmem 0\ninactive_anon 5\n`);
    writeFileSync(join(dir, 'memory.current'), `${(m.current ?? m.used) * MB}\n`);
    if (m.limit !== undefined) writeFileSync(join(dir, 'memory.high'), m.limit === 'max' ? 'max\n' : `${m.limit * MB}\n`);
    writeFileSync(join(dir, 'memory.pressure'), `some avg10=0.00 avg60=${(m.psi ?? 0).toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`);
  };
  const dir = join(slice, shiftUnit(shift.id));
  put(slice, { used: 5000, limit: 15_000 });
  hq.memoryLimit.slice = slice;
  hq.scheduler.memInfo = () => ({ totalMb: 24_000, availableMb });
  return { ...env, slice, dir, shift, put,
    room: (mb: number) => { hq.scheduler.memInfo = () => ({ totalMb: 24_000, availableMb: mb }); },
    high: () => { const v = readFileSync(join(dir, 'memory.high'), 'utf8').trim(); return v.endsWith('M') ? Number(v.slice(0, -1)) : Number(v) / MB; },
    notices: () => (hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = 'ac-ceo' AND id LIKE 'memory-%'`).all() as { body: string }[]).map((r) => r.body) };
}

test('the base is the limit the unit starts every shift with', () => {
  const unit = readFileSync(resolve(import.meta.dirname, '../../shift-host/systemd/company-shift@.service'), 'utf8');
  assert.match(unit, new RegExp(`^MemoryHigh=${BASE_MB / 1024}G$`, 'm'));
});

test('only the installed hq manages the shifts: a test or a dev run finds no slice', () => {
  assert.equal(shiftsSlice(() => '0::/user.slice/user@1001.service/app.slice/agent-company-hq.service\n'), '/sys/fs/cgroup/user.slice/user@1001.service/app.slice/app-shifts.slice');
  assert.equal(shiftsSlice(() => '0::/user.slice/user@1001.service/app.slice/app-shifts.slice/company-shift@x-1.service\n'), null);
  assert.equal(shiftsSlice(() => { throw new Error('no /proc'); }), null);
});

test('nextLimit: part of the room, no growth without room, and down to the base with what is freed', () => {
  const m = (usedMb: number, over: Partial<CgroupMem> = {}): CgroupMem => ({ usedMb, currentMb: usedMb, limitMb: BASE_MB, psi60: 0, ...over });
  assert.equal(nextLimit(m(500), 9000, 4500), BASE_MB);
  assert.equal(nextLimit(m(4000), 9000, 4500), 8500);
  assert.equal(nextLimit(m(4000), 900, 450), BASE_MB);
  // No room: it holds what it has and grows no more, and the limit follows what it frees.
  assert.equal(nextLimit(m(9000, { limitMb: 11_000 }), 0, 0), 9064);
  assert.equal(nextLimit(m(9100, { limitMb: 9064 }), 0, 0), 9064);
  assert.equal(nextLimit(m(5000, { limitMb: 9064 }), -500, -250), 5064);
  assert.equal(nextLimit(m(3500, { limitMb: 5064 }), 0, 0), BASE_MB);
  // Little room: a limit raised earlier does not keep more headroom than there is.
  assert.equal(nextLimit(m(6000, { limitMb: 9000 }), 900, 300), 6300);
  // Page cache at the limit: raised only when it stalls, and kept while the cache is still over the base.
  assert.equal(nextLimit(m(2500, { currentMb: 4090 }), 9000, 4500), BASE_MB);
  assert.equal(nextLimit(m(2500, { currentMb: 4090, psi60: 40 }), 9000, 4500), 7000);
  assert.equal(nextLimit(m(2500, { currentMb: 6000, limitMb: 7000 }), 9000, 4500), 7000);
});

test('room on the server: the limit goes up; the server fills: no more growth, and back to 4GB; a small worker is not touched', async () => {
  const t = await setup();
  t.put(t.dir, { used: 500, limit: BASE_MB });
  await t.hq.memoryLimit.sweep();
  assert.equal(t.high(), BASE_MB);
  t.put(t.dir, { used: 4000, limit: BASE_MB });
  await t.hq.memoryLimit.sweep();
  assert.equal(t.high(), 4000 + (15_000 * 0.8 - 5000) / 2);
  t.put(t.slice, { used: 8000, limit: 15_000 });
  t.put(t.dir, { used: 7000, limit: 7500 });
  t.room(t.cfg.capacity.reserveMb - 1);
  await t.hq.memoryLimit.sweep();
  assert.equal(t.high(), 7064);
  t.put(t.dir, { used: 2000, limit: 7064 });
  await t.hq.memoryLimit.sweep();
  assert.equal(t.high(), BASE_MB);
});

test('an 8GB server: a worker at 4GB leaves less than the reserve, so its limit stays', async () => {
  const t = await setup(2_800);
  t.put(t.slice, { used: 4500, limit: 5200 });
  t.put(t.dir, { used: 4090, limit: BASE_MB });
  await t.hq.memoryLimit.sweep();
  assert.equal(t.high(), BASE_MB);
});

test('the leases and the slice\'s ceiling bound the room; a limit set by hand is left alone', async () => {
  const t = await setup();
  t.put(t.dir, { used: 4000, limit: BASE_MB });
  t.put(t.slice, { used: 10_000, limit: 15_000 });
  await t.hq.memoryLimit.sweep();
  assert.equal(t.high(), 5000);
  t.put(t.dir, { used: 4000, limit: BASE_MB });
  t.hq.scheduler.heldMb = () => 9_000;
  await t.hq.memoryLimit.sweep();
  assert.equal(t.high(), BASE_MB);
  t.hq.scheduler.heldMb = () => 0;
  t.put(t.dir, { used: 2000, limit: 2048 });
  await t.hq.memoryLimit.sweep();
  assert.equal(t.high(), 2048);
});

test('a throttled worker hears it once per incident, and "משאבים" shows it until it is calm', async () => {
  const t = await setup(4_000);
  const step = async (psi: number, ms = 10_000) => { t.put(t.dir, { used: 4090, limit: BASE_MB, psi }); await t.hq.memoryLimit.sweep(); t.clock.t += ms; };
  await step(60);
  assert.equal(t.notices().length, 0, 'a short stall is not an incident to talk about');
  assert.equal(t.hq.resources.view().throttled.length, 1);
  await step(60, NOTICE_AFTER_MS);
  await step(60);
  await step(60);
  assert.equal(t.notices().length, 1);
  assert.match(t.notices()[0]!, /4\.0GB.*המגבלה כרגע היא 4\.0GB/);
  assert.match(t.notices()[0]!, /reserve.*company-run/);
  const [row] = t.hq.resources.view().throttled;
  assert.deepEqual([row!.name, row!.mem_mb, row!.limit_mb], ['שירה', 4090, BASE_MB]);
  assert.match(t.hq.resources.text(), /מואטים בגלל זיכרון: שירה \(4\.0GB/);
  // On and off: the same incident.
  await step(1, 60_000);
  assert.equal(t.hq.resources.view().throttled.length, 0);
  await step(60, 2 * NOTICE_AFTER_MS);
  await step(60);
  assert.equal(t.notices().length, 1);
  // Calm for five minutes, then again: a new one.
  await step(1, CALM_AFTER_MS);
  await step(1);
  await step(60, 2 * NOTICE_AFTER_MS);
  await step(60);
  assert.equal(t.notices().length, 2);
});

test('a worker under its own limit that waits for memory: the server is short, and the message says that', async () => {
  const t = await setup(500);
  for (let i = 0; i < 2; i++) { t.put(t.dir, { used: 800, limit: BASE_MB, psi: 50 }); await t.hq.memoryLimit.sweep(); t.clock.t += NOTICE_AFTER_MS; }
  assert.match(t.notices()[0]!, /הזיכרון בשרת או של כל העובדים יחד כמעט נגמר/);
});

test('a cgroup that is gone closes the incident', async () => {
  const t = await setup(500);
  t.put(t.dir, { used: 4090, limit: BASE_MB, psi: 50 });
  await t.hq.memoryLimit.sweep();
  rmSync(t.dir, { recursive: true });
  await t.hq.memoryLimit.sweep();
  assert.equal(t.hq.resources.view().throttled.length, 0);
});

for (const totalMb of [16_000, 24_000]) test(`${totalMb / 1000}GB: one worker that never stops growing leaves the others a fifth of the slice, and hq its reserve`, async () => {
  const t = await setup();
  const ceiling = totalMb * 0.65, others = 1500, system = 1500;
  let used = 3500, limit = BASE_MB;
  for (let i = 0; i < 100; i++) {
    t.put(t.slice, { used: used + others, limit: ceiling });
    t.put(t.dir, { used, limit });
    t.room(totalMb - system - others - used);
    await t.hq.memoryLimit.sweep();
    limit = t.high();
    used = Math.min(used + 1000, limit);
  }
  assert.ok(used > BASE_MB, `grew past the base: ${used}`);
  assert.ok(ceiling - used - others >= ceiling * 0.2 - 64, `left under the ceiling: ${ceiling - used - others}`);
  assert.ok(totalMb - system - others - used >= t.cfg.capacity.reserveMb - 64);
});

test('two short stalls hours apart are not a three hour slowdown', async () => {
  const t = await setup(500);
  const step = async (psi: number, ms: number) => { t.put(t.dir, { used: 4090, limit: BASE_MB, psi }); await t.hq.memoryLimit.sweep(); t.clock.t += ms; };
  await step(30, 10_000);
  for (let i = 0; i < 36; i++) await step(10, 5 * 60_000);
  await step(30, 10_000);
  await step(30, 10_000);
  assert.equal(t.notices().length, 0);
  assert.equal(t.hq.resources.view().throttled[0]!.since_min, 0);
});

test('hq restarts in the middle of an incident: no second message', async () => {
  const t = await setup(500);
  const step = async (l: MemoryLimit) => { t.put(t.dir, { used: 4090, limit: BASE_MB, psi: 50 }); await l.sweep(); t.clock.t += NOTICE_AFTER_MS; };
  await step(t.hq.memoryLimit); await step(t.hq.memoryLimit);
  const again = new MemoryLimit(t.hq);
  again.slice = t.slice;
  await step(again); await step(again);
  assert.equal(t.notices().length, 1);
});

test('a failed read forgets nothing, and a failed write is a loop.error (error-watch.ts)', async () => {
  const t = await setup();
  t.put(t.dir, { used: 4090, limit: BASE_MB, psi: 50 });
  t.room(500);
  await t.hq.memoryLimit.sweep();
  const stat = join(t.dir, 'memory.stat');
  rmSync(stat); mkdirSync(stat);
  await assert.rejects(t.hq.memoryLimit.sweep(), /EISDIR/);
  assert.equal(t.hq.resources.view().throttled.length, 1);
  rmSync(stat, { recursive: true });
  t.put(t.dir, { used: 4090, limit: BASE_MB });
  t.room(13_000);
  chmodSync(join(t.dir, 'memory.high'), 0o400);
  await t.hq.memoryLimit.sweep();
  assert.equal((t.hq.store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'loop.error'`).get() as { n: number }).n, process.getuid?.() === 0 ? 0 : 1);
});
