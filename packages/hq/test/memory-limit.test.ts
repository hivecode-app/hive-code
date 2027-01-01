// Issue #59: a worker's memory limit follows the room on the machine, and one that is throttled anyway hears it once.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeEnv as make } from './helpers.ts';
import { BASE_MB, CALM_AFTER_MS, MemoryLimit, NOTICE_AFTER_MS, STOP_AFTER_MS, STOPPED_EVENT, lockedLimit, nextLimit, shiftsSlice, type CgroupMem } from '../src/memory-limit.ts';
import { heaviestRun, runKey } from '../src/heavy-run.ts';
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
  const put = (dir: string, m: { used: number; current?: number; limit?: number | 'max'; psi?: number; psi10?: number }) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'memory.stat'), `anon ${m.used * MB}\nfile 0\nshmem 0\ninactive_anon 5\n`);
    writeFileSync(join(dir, 'memory.current'), `${(m.current ?? m.used) * MB}\n`);
    if (m.limit !== undefined) writeFileSync(join(dir, 'memory.high'), m.limit === 'max' ? 'max\n' : `${m.limit * MB}\n`);
    writeFileSync(join(dir, 'memory.pressure'), `some avg10=${(m.psi10 ?? m.psi ?? 0).toFixed(2)} avg60=${(m.psi ?? 0).toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`);
  };
  const dir = join(slice, shiftUnit(shift.id));
  put(slice, { used: 5000, limit: 15_000 });
  hq.memoryLimit.slice = slice;
  hq.scheduler.memInfo = () => ({ totalMb: 24_000, availableMb });
  return { ...env, cfgDir: env.dir, slice, dir, shift, put,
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

test('room on the server: the limit goes up; the server fills: no more growth, and back to 4GB with room; a small worker is not touched', async () => {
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
  assert.equal(t.high(), 2512, 'still no room: under 4GB, with what a quiet worker needs');
  t.put(t.dir, { used: 2000, limit: 2512 });
  t.room(13_000);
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
  assert.match(t.notices()[0]!, /company-run -- /);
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

// ── the memory kept for heavy runs (issue #163) ─────────────────────────────────────────────────────────────────

test('lockedLimit: a part of the room, never less than a quiet agent needs; held: what it has, and only down', () => {
  const m = (usedMb: number, over: Partial<CgroupMem> = {}): CgroupMem => ({ usedMb, currentMb: usedMb, limitMb: BASE_MB, psi60: 0, ...over });
  const free = { held: false, grows: false }, held = { held: true, grows: true };
  assert.equal(lockedLimit(m(300), 9000, free), BASE_MB);
  assert.equal(lockedLimit(m(300), 1500, free), 1800);
  assert.equal(lockedLimit(m(300), -800, free), 812);
  assert.equal(lockedLimit(m(300, { currentMb: 2000 }), 0, free), 2064, 'the page cache of a quiet one stays');
  assert.equal(lockedLimit(m(300, { currentMb: 2000 }), 0, { ...free, grows: true }), 1068);
  assert.equal(lockedLimit(m(2000), -800, held), 2064);
  assert.equal(lockedLimit(m(2060, { limitMb: 2064 }), -800, held), 2064);
  assert.equal(lockedLimit(m(1700, { limitMb: 2064 }), -800, held), 1764);
  assert.equal(lockedLimit(m(100, { limitMb: 600 }), -800, held), 512);
});

/** Three workers and a machine where `roomMb` is free over the reserve and the 8000MB kept for runs, less what a run of `runMb` took. */
async function three() {
  const t = await setup();
  const { hq } = t;
  t.cfg.capacity.runsMb = 8000;
  const shifts = ['a', 'b', 'c'].map((n) => ({ ...t.shift, id: `x-${n}`, unit: `x-${n}.service` }));
  hq.shifts.active = () => shifts;
  const dir = (n: string) => join(t.slice, `x-${n}.service`);
  const limit = (n: string) => { const v = readFileSync(join(dir(n), 'memory.high'), 'utf8').trim(); return v.endsWith('M') ? Number(v.slice(0, -1)) : Number(v) / MB; };
  for (const n of ['a', 'b', 'c']) t.put(dir(n), { used: 300, limit: BASE_MB });
  const sweep = async (roomMb: number, used: Record<string, number>, runMb = 0, l = hq.memoryLimit) => {
    for (const [n, mb] of Object.entries(used)) t.put(dir(n), { used: mb });
    for (const n of ['a', 'b', 'c']) writeFileSync(join(dir(n), 'memory.high'), `${limit(n) * MB}\n`); // as the kernel shows it
    t.room(t.cfg.capacity.reserveMb + 8000 - runMb + roomMb);
    t.clock.t += 3000;
    await l.sweep();
  };
  const events = (type: string) => (hq.store.db.prepare('SELECT data FROM events WHERE type = ?').all(type) as { data: string }[]).map((e) => JSON.parse(e.data).shift);
  const lease = async (cls: string, attach = true) => {
    const l = await hq.leases.request({ op: 'reserve', identity: 'ac-ceo', shift: t.shift.id, class: cls, wait: 0 }) as { lease: string; status: string };
    assert.equal(l.status, 'granted');
    if (attach) await hq.leases.request({ op: 'attach', lease: l.lease });
    return { scope: join(t.slice, '..', `company-run-${l.lease}.scope`), id: Number(l.lease.slice(6)) };
  };
  return { ...t, dirOf: dir, limit, sweep, events, lease };
}

test('the room over the kept memory is gone: the largest worker that grows is held, also far under 4GB, and the others are not', async () => {
  const t = await three();
  await t.sweep(20_000, { a: 300, b: 1900, c: 900 });
  assert.deepEqual(['a', 'b', 'c'].map(t.limit), [BASE_MB, BASE_MB, BASE_MB], 'room for all');
  // b is the largest and does not grow; c grows the most.
  await t.sweep(500, { a: 400, b: 1900, c: 1400 });
  assert.deepEqual(t.events('memory_limit.held'), ['x-c']);
  assert.deepEqual(['a', 'b', 'c'].map(t.limit), [912, 2412, 1464]);
  // It does not creep up, and with still no room the next one that grows is held too.
  await t.sweep(300, { a: 400, b: 2200, c: 1464 });
  assert.deepEqual(t.events('memory_limit.held'), ['x-c', 'x-b']);
  assert.deepEqual([t.limit('b'), t.limit('c')], [2264, 1464]);
  // Room again: they go on by it, and with enough of it at the usual limit.
  await t.sweep(4000, { a: 400, b: 2200, c: 1464 });
  assert.ok(t.limit('c') >= 1464 + 1000, `${t.limit('c')}`);
  await t.sweep(20_000, { c: 2400 });
  assert.deepEqual(['a', 'b', 'c'].map(t.limit), [BASE_MB, BASE_MB, BASE_MB]);
  assert.equal(t.hq.store.getMeta('memory_lowered'), '{}');
});

test('a held worker that gave its memory back works on, also with no room', async () => {
  const t = await three();
  await t.sweep(3000, { c: 300 });
  await t.sweep(500, { c: 1400 });
  assert.equal(t.limit('c'), 1464);
  await t.sweep(500, { c: 400 });
  assert.equal(t.limit('c'), 912);
});

test('one that gave back a quarter and still holds over 512MB is let go too, and is held again only when it grows again', async () => {
  const t = await three();
  await t.sweep(3000, { c: 300 });
  await t.sweep(500, { c: 300 });
  await t.sweep(500, { c: 800 });
  assert.equal(t.limit('c'), 812);
  await t.sweep(500, { c: 590 });
  await t.sweep(500, { c: 600 });
  assert.deepEqual([t.events('memory_limit.held'), t.events('memory_limit.released')], [['x-c'], ['x-c']]);
  assert.equal(t.limit('c'), 1102);
  await t.sweep(500, { c: 700 });
  assert.equal(t.limit('c'), 764);
});

test('no limit is set under what a worker holds: two that grow into their page cache', async () => {
  const t = await three();
  const two = async (b: number, c: number) => {
    for (const [n, used] of [['b', b], ['c', c]] as const) t.put(t.dirOf(n), { used, current: 1068 });
    await t.sweep(500, {});
  };
  await t.sweep(3000, {});
  await two(300, 300);
  assert.deepEqual([t.limit('b'), t.limit('c')], [1068 + 64, 1068 + 64]);
  // Both fill their limits, and only one is held on each sweep.
  for (let i = 0; i < 4; i++) {
    await two(1060, 1040);
    assert.ok(t.limit('b') >= 1060 && t.limit('c') >= 1040, `${t.limit('b')} ${t.limit('c')}`);
  }
  assert.ok(t.limit('b') <= 1132 && t.limit('c') <= 1132, `and they do not creep up: ${t.limit('b')} ${t.limit('c')}`);
  assert.deepEqual(t.events('memory_limit.held'), ['x-b', 'x-c']);
});

test('no worker can take the kept memory between two sweeps: together they may grow by the room, and no more', async () => {
  const t = await three();
  await t.sweep(3000, { a: 300, b: 300, c: 300 });
  await t.sweep(3000, { a: 300, b: 800, c: 800 });
  assert.deepEqual(['a', 'b', 'c'].map((n) => t.limit(n)), [1300, 1800, 1800]);
});

test('a queued run that fills the kept memory holds nobody: not the worker that runs it, and not by an old reading of the run', async () => {
  const t = await three();
  await t.sweep(3000, { c: 300 });
  const { scope, id } = await t.lease('test-files');
  // Nothing of it is in hq.resources yet: that is read every 30 seconds.
  t.put(scope, { used: 2900, limit: 'max' });
  await t.sweep(3000, { c: 1000 }, 2900);
  assert.deepEqual(t.events('memory_limit.held'), []);
  assert.equal(t.limit('c'), 2500, 'as with no run');
  assert.equal(t.hq.leases.heldMb('local'), 3072 - 2900);
  // The worker itself still does not grow into what the run left.
  await t.sweep(500, { c: 1500 }, 2900);
  assert.deepEqual(t.events('memory_limit.held'), ['x-c']);
  // The run ended, and its place is kept again.
  await t.hq.leases.request({ op: 'finish', lease: `lease-${id}`, exit_code: 0 });
  rmSync(scope, { recursive: true });
  await t.sweep(500, { c: 1500 });
  assert.equal(t.limit('c'), 1564);
});

test('a run whose memory no scope shows counts as all of its ceiling: docker, and one inside its worker, which is not held for it', async () => {
  const t = await three();
  await t.sweep(3000, { c: 300 });
  const docker = await t.lease('docker');
  t.put(docker.scope, { used: 20, limit: 'max' });
  await t.sweep(3000, { c: 1000 }, 4096);
  assert.deepEqual(t.events('memory_limit.held'), []);
  await t.hq.leases.request({ op: 'finish', lease: `lease-${docker.id}`, exit_code: 0 });

  const inside = await t.lease('test-files');
  t.hq.store.db.prepare('UPDATE leases SET shift = ? WHERE id = ?').run('x-c', inside.id);
  t.clock.t += 20_000;
  await t.sweep(0, { a: 300, c: 2500 }, 3072);
  assert.deepEqual(t.events('memory_limit.held'), []);
  assert.equal(t.limit('c'), BASE_MB);
});

test('a run whose memory nobody measured opens no place for a new worker', async () => {
  const t = await three();
  const { scope } = await t.lease('docker');
  t.put(scope, { used: 20, limit: 'max' });
  await t.sweep(0, {});
  assert.equal(t.hq.leases.heldMb('local'), 4096 - 20);
  await t.hq.leases.request({ op: 'finish', lease: 'lease-1', exit_code: 0 });
  await t.lease('test-files');
  t.clock.t += 20_000;
  await t.sweep(0, {});
  assert.equal(t.hq.leases.heldMb('local'), 3072);
});

test('a worker that grows slowly, or a little at a time, does not creep into the kept memory', async () => {
  for (const [step, times] of [[5, 700], [60, 60], [100, 40]] as const) {
    const t = await three();
    let used = 600;
    for (let i = 0; i < times; i++) {
      await t.sweep(900 - (used - 600), { a: used });
      used = Math.min(used + step, t.limit('a'));
    }
    assert.ok(used <= 600 + 512 + 64, `+${step}MB each time: ${used}`);
    assert.deepEqual(t.events('memory_limit.held'), ['x-a']);
  }
});

test('the moment before a run has its scope, and after it lost it, releases nobody', async () => {
  const t = await three();
  await t.sweep(3000, { c: 300 });
  await t.sweep(500, { c: 1400 });
  const { scope, id } = await t.lease('test-files');
  t.hq.store.db.prepare('UPDATE leases SET shift = ? WHERE id = ?').run('x-c', id);
  await t.sweep(500, { c: 1400 });
  assert.equal(t.limit('c'), 1464);
  t.put(scope, { used: 1000, limit: 'max' });
  t.clock.t += 20_000;
  await t.sweep(500, { c: 1400 }, 1000);
  rmSync(scope, { recursive: true });
  for (let i = 0; i < 2; i++) await t.sweep(500, { c: 1400 });
  assert.equal(t.limit('c'), 1464);
  assert.deepEqual(t.events('memory_limit.released'), []);
});

test('after a restart hq still knows the limits it lowered, and leaves one set by hand', async () => {
  const t = await three();
  t.put(t.dirOf('a'), { used: 300, limit: 1000 });
  await t.sweep(3000, { c: 300 });
  await t.sweep(500, { c: 1400 });
  assert.equal(t.limit('c'), 1464);
  const again = new MemoryLimit(t.hq);
  again.slice = t.slice;
  await t.sweep(500, { c: 1464 }, 0, again);
  assert.equal(t.limit('c'), 1464, 'still held');
  await t.sweep(20_000, { c: 1464 }, 0, again);
  assert.deepEqual(['a', 'b', 'c'].map(t.limit), [1000, BASE_MB, BASE_MB]);
});

test('a worker that is away from the list for a moment does not keep a low limit for good; one that is gone is forgotten', async () => {
  const t = await setup();
  const step = async (used: number, room: number) => { t.put(t.dir, { used, limit: t.high() }); t.room(t.cfg.capacity.reserveMb + room); t.clock.t += 3000; await t.hq.memoryLimit.sweep(); };
  t.put(t.dir, { used: 300, limit: BASE_MB });
  await step(300, 0);
  assert.equal(t.high(), 812);
  const active = t.hq.shifts.active;
  t.hq.shifts.active = () => [];
  await step(300, 0);
  t.hq.shifts.active = active;
  await step(300, 13_000);
  assert.equal(t.high(), BASE_MB);
  await step(300, 0);
  rmSync(t.dir, { recursive: true });
  await t.hq.memoryLimit.sweep();
  assert.equal(t.hq.store.getMeta('memory_lowered'), '{}');
});

test('a held worker that stays stuck: only its heavy command is stopped, also one under 1GB, and the message says what is kept', async () => {
  const t = await setup();
  t.cfg.capacity.runsMb = 8000;
  const p = await shiftProcesses(t.dir, `f${process.pid}`);
  const step = async (used: number, psi: number, ms: number) => {
    t.put(t.dir, { used, psi, limit: t.high() }); t.room(t.cfg.capacity.reserveMb + 8000); await t.hq.memoryLimit.sweep(); t.clock.t += ms;
  };
  try {
    const shell = await p.run(`${hog(290)}; true`, join(t.cfgDir, 'out'));
    await until('it holds all of it', () => p.hogs().some((x) => Number(/^RssAnon:\s+(\d+)/m.exec(readFileSync(`/proc/${x}/status`, 'utf8'))![1]) > 270_000));
    t.put(t.dir, { used: 300, limit: BASE_MB });
    await step(300, 0, 3000);
    await step(800, 0, 3000);
    assert.equal(t.high(), 812);
    await step(812, 60, NOTICE_AFTER_MS);
    await step(812, 60, STOP_AFTER_MS);
    assert.match(t.notices()[0]!, /המגבלה כרגע היא 0\.8GB.*שמור לבדיקות ולבניות שרצות דרך התור/);
    assert.ok(alive(shell));
    await step(812, 60, 0);
    await until('the command ended', () => p.ended.has(shell));
    assert.ok(alive(p.agent) && alive(p.mcp));
  } finally { p.end(); }
});

// ── stopping the run that fills the memory ──────────────────────────────────────────────────────────────────────

const hog = (mb: number) => `${JSON.stringify(process.execPath)} -e 'globalThis.a=Buffer.alloc(${mb}e6,1);setInterval(()=>{},1e3)' hog`;
const alive = (pid: number) => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
const until = async (what: string, ok: () => boolean) => { for (let i = 0; i < 200; i++) { if (ok()) return; await new Promise((r) => { setTimeout(r, 50); }); } assert.fail(`never: ${what}`); };

/**
 * A shift of real processes, a few MB each: an agent (`claude` by its name) with an MCP server in its own session that holds
 * the most memory of all, and commands started as the agents start them, each in a session of its own.
 */
async function shiftProcesses(dir: string, mark: string) {
  const pids = () => readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
    try { return readFileSync(`/proc/${p}/environ`, 'utf8').includes(`T142_MARK=${mark}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${p}/status`, 'utf8')); } catch { return false; }
  }).map(Number);
  const agent = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    spawn('bash', ['-c', ${JSON.stringify(`exec ${hog(90)}`)}], { stdio: 'ignore' });
    process.on('message', ({ command, out, env }) => {
      const fd = require('node:fs').openSync(out, 'w');
      const c = spawn('bash', ['-c', command], { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, ...env } });
      process.send({ started: c.pid });
      c.on('exit', (code, signal) => process.send({ ended: c.pid, signal, code }));
    });`], { argv0: 'claude', stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { PATH: process.env.PATH ?? '', T142_MARK: mark } }) as ChildProcess;
  const ended = new Map<number, string | null>();
  agent.on('message', (m: { ended?: number; signal?: string }) => { if (m.ended) ended.set(m.ended, m.signal ?? null); });
  mkdirSync(dir, { recursive: true });
  const sync = () => writeFileSync(join(dir, 'cgroup.procs'), `${pids().join('\n')}\n`);
  const hogs = () => pids().filter((p) => { try { return readFileSync(`/proc/${p}/cmdline`, 'utf8').endsWith('\0hog\0') && Number(/^RssAnon:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/status`, 'utf8'))![1]) > 45_000; } catch { return false; } });
  await until('the MCP server is up', () => hogs().length === 1);
  const [mcp] = hogs();
  return {
    agent: agent.pid!, mcp: mcp!, ended, sync, hogs,
    run: async (command: string, out: string, env: Record<string, string> = {}): Promise<number> => {
      const n = hogs().length;
      const started = new Promise<number>((r) => { const on = (m: { started?: number }) => { if (m.started) { agent.off('message', on); r(m.started); } }; agent.on('message', on); });
      agent.send({ command, out, env });
      const pid = await started;
      await until('the run holds its memory', () => hogs().length > n);
      sync();
      return pid;
    },
    end: () => { for (const p of pids()) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } },
  };
}

test('a run that fills the memory: one message, and with no response hq stops it alone; the command answers why, and the second time it says not to repeat it', async () => {
  const t = await setup(4_000);
  const p = await shiftProcesses(t.dir, `a${process.pid}`);
  t.hq.memoryLimit.heavyMb = 40;
  const stops = () => (t.hq.store.db.prepare(`SELECT data FROM events WHERE type = ?`).all(STOPPED_EVENT) as { data: string }[]).map((r) => JSON.parse(r.data));
  const step = async (psi: number, ms: number, psi10 = psi) => { t.put(t.dir, { used: 4090, limit: BASE_MB, psi, psi10 }); await t.hq.memoryLimit.sweep(); t.clock.t += ms; };
  try {
    const out = join(t.cfgDir, 'out');
    const command = `echo before; ${hog(60)} > ${join(t.cfgDir, 'log')} 2>&1; echo after`;
    const shell = await p.run(command, out);
    const small = await p.run(`${hog(50)}; true`, join(t.cfgDir, 'small'));
    await step(60, NOTICE_AFTER_MS);
    await step(60, STOP_AFTER_MS - 10_000);
    assert.equal(t.notices().length, 1);
    assert.match(t.notices()[0]!, /עוד 2 דקות, השרת יעצור את הריצה הכבדה, ורק אותה: `.*hog`/);
    await step(60, 10_000);
    assert.ok(alive(shell), 'two minutes to respond');
    // Two at once, as cpu-priority calls it: one stop.
    t.put(t.dir, { used: 4090, limit: BASE_MB, psi: 60 });
    await Promise.all([t.hq.memoryLimit.sweep(), t.hq.memoryLimit.sweep()]);
    await until('the agent heard it ended', () => p.ended.has(shell));
    assert.equal(p.ended.get(shell), 'SIGKILL');
    assert.deepEqual([alive(p.agent), alive(p.mcp), alive(small), p.hogs().length], [true, true, true, 2], 'only the run');
    const text = readFileSync(out, 'utf8');
    assert.match(text, /^before\n\nהשרת עצר את הריצה הזאת בגלל זיכרון\. זו לא בדיקה שנכשלה/);
    assert.doesNotMatch(text, /after/);
    assert.match(text, /תפסה 0\.1GB, והמגבלה של כל העבודה שלך הייתה 4\.0GB/);
    assert.match(text, /company-run -- /);
    assert.equal(stops().length, 1);
    assert.equal(stops()[0].answered, true);
    assert.equal(t.notices().length, 1, 'no message about the stop: the command answered');
    process.kill(-small, 'SIGKILL');

    // avg60 still remembers the run that is gone; then the same command again: stopped after a minute, with no message first.
    await step(60, NOTICE_AFTER_MS, 0);
    await step(60, NOTICE_AFTER_MS, 0);
    const again = await p.run(command, out);
    await step(60, NOTICE_AFTER_MS);
    assert.ok(alive(again));
    await step(60, 10_000);
    await until('the second one ended', () => p.ended.has(again));
    assert.match(readFileSync(out, 'utf8'), /זו הפעם ה-2 .*לא להריץ אותה שוב כמו שהיא[^]*test_cache/);
    assert.equal(t.notices().length, 1);
    assert.ok(alive(p.agent) && alive(p.mcp));
  } finally { p.end(); }
});

test('a worker that closes its run after the message: nothing is stopped; one left running after its shell ended is, and the worker hears it', async () => {
  const t = await setup(4_000);
  const p = await shiftProcesses(t.dir, `b${process.pid}`);
  t.hq.memoryLimit.heavyMb = 40;
  const step = async (psi: number, ms: number) => { t.put(t.dir, { used: 4090, limit: BASE_MB, psi }); await t.hq.memoryLimit.sweep(); t.clock.t += ms; };
  const shellEnv = { CLAUDE_CODE_CHILD_SESSION: '1' };
  try {
    const shell = await p.run(`${hog(60)}; true`, join(t.cfgDir, 'out'));
    await step(60, NOTICE_AFTER_MS);
    await step(60, 10_000);
    process.kill(-shell, 'SIGKILL');
    await until('closed by the worker', () => p.hogs().length === 1);
    p.sync();
    await step(60, STOP_AFTER_MS);
    await step(60, CALM_AFTER_MS);
    assert.ok(alive(p.agent) && alive(p.mcp), 'what is left is not a run, however much it holds');
    await step(0, CALM_AFTER_MS);
    await step(0, CALM_AFTER_MS);

    const log = join(t.cfgDir, 'left.log');
    await p.run(`setsid ${hog(61)} > ${log} 2>&1 & exit 0`, join(t.cfgDir, 'out'), shellEnv);
    await until('its shell ended', () => p.ended.size === 2);
    p.sync();
    await step(60, NOTICE_AFTER_MS);
    await step(60, STOP_AFTER_MS);
    await step(60, 0);
    await until('stopped', () => p.hogs().length === 1);
    assert.match(readFileSync(log, 'utf8'), /השרת עצר את הריצה/);
    assert.ok(t.notices().some((b) => b.startsWith('השרת עצר את הריצה הזאת')), 'nobody waits for its output: a message');
    assert.ok(alive(p.agent) && alive(p.mcp));
  } finally { p.end(); }
});

test('under its own limit no run is stopped: the server is short, and it may not be this one that fills it', async () => {
  const t = await setup(500);
  const p = await shiftProcesses(t.dir, `c${process.pid}`);
  t.hq.memoryLimit.heavyMb = 40;
  try {
    const shell = await p.run(`${hog(60)}; true`, join(t.cfgDir, 'out'));
    for (let i = 0; i < 6; i++) { t.put(t.dir, { used: 800, limit: BASE_MB, psi: 50 }); await t.hq.memoryLimit.sweep(); t.clock.t += NOTICE_AFTER_MS; }
    assert.ok(alive(shell));
    assert.equal(t.notices().length, 1);
    assert.equal((await heaviestRun(t.dir, 40))!.leader, shell);
    assert.equal(await heaviestRun(t.dir, 4000), null);
  } finally { p.end(); }
});

test('the same run has one key, in a shift and under company-run; fewer files or another directory is another run', () => {
  const k = runKey(['flutter', 'test', 'a'], '/w');
  assert.equal(runKey(['bash', '/opt/flutter/bin/flutter', 'test', 'a'], '/w'), k);
  assert.equal(runKey(['node', '/e/packages/mcp-company/src/run.ts', '--class', 'test-full', '--', 'flutter', 'test', 'a'], '/w'), k);
  assert.equal(runKey(['/opt/flutter/bin/cache/dart-sdk/bin/dart', '--packages=/x.json', '/opt/flutter/bin/cache/flutter_tools.snapshot', 'test', 'a'], '/w'), k);
  assert.notEqual(runKey(['flutter', 'test', 'b'], '/w'), k);
  assert.notEqual(runKey(['flutter', 'test', 'a'], '/w2'), k);
  assert.equal(runKey(['npm', 'test'], '/w'), runKey(['npm test'], '/w'));
});

test('a run its class\'s ceiling stopped counts with the ones hq stopped', async () => {
  const t = await setup();
  const l = await t.hq.leases.request({ op: 'reserve', identity: 'ac-ceo', shift: t.shift.id, class: 'test-files', wait: 0 }) as { lease: string };
  await t.hq.leases.request({ op: 'attach', lease: l.lease });
  t.hq.memoryLimit.stopped('ac-ceo', runKey(['flutter', 'test'], '/w'), {});
  const memory = { cmd: ['flutter', 'test'], cwd: '/w' };
  assert.deepEqual(await t.hq.leases.request({ op: 'finish', lease: l.lease, exit_code: 137, memory }), { ok: true, times: 2 });
});

test('a run is stopped only after a message that named it, and two that take turns as the heaviest do not hold each other\'s clock back', async () => {
  const t = await setup(4_000);
  const p = await shiftProcesses(t.dir, `d${process.pid}`);
  t.hq.memoryLimit.heavyMb = 40;
  const step = async (ms: number) => { t.put(t.dir, { used: 4090, limit: BASE_MB, psi: 60 }); await t.hq.memoryLimit.sweep(); t.clock.t += ms; };
  try {
    // Nothing heavy yet: the message says that nothing is stopped.
    p.sync();
    await step(NOTICE_AFTER_MS);
    await step(STOP_AFTER_MS);
    assert.match(t.notices()[0]!, /ולא עוצר אותם/);
    const a = await p.run(`${hog(60)}; true`, join(t.cfgDir, 'a'));
    await step(10_000);
    assert.ok(alive(a), 'it was not named before');
    assert.equal(t.notices().length, 2);
    const b = await p.run(`${hog(75)}; true`, join(t.cfgDir, 'b'));
    const procs = readFileSync(join(t.dir, 'cgroup.procs'), 'utf8');
    const onlyA = procs.split('\n').filter((x) => { try { return !readFileSync(`/proc/${x}/cmdline`, 'utf8').includes('75e6'); } catch { return true; } }).join('\n');
    for (let i = 0; i < 12 && alive(a) && alive(b); i++) {
      writeFileSync(join(t.dir, 'cgroup.procs'), i % 2 ? onlyA : procs);
      await step(10_000);
      if (i < 10) assert.ok(alive(a) && alive(b), 'two minutes each');
    }
    await until('one of them was stopped', () => p.ended.size === 1);
    assert.equal(t.notices().length, 3, 'one message for each');
  } finally { p.end(); }
});

test('a command in a subshell is the same run on every call, whatever the agent\'s own lines around it', async () => {
  const t = await setup(4_000);
  const p = await shiftProcesses(t.dir, `e${process.pid}`);
  try {
    const keys: string[] = [];
    for (const call of ['one', 'two']) {
      const shell = await p.run(`(cd / && ${hog(60)}; true); pwd > /dev/null # ${call}`, join(t.cfgDir, call));
      const run = (await heaviestRun(t.dir, 40))!;
      assert.match(run.command, / hog$/);
      keys.push(run.key);
      process.kill(-shell, 'SIGKILL');
      await until('gone', () => p.hogs().length === 1);
    }
    assert.equal(keys[0], keys[1]);
  } finally { p.end(); }
});
