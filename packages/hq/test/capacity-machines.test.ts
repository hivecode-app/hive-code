// How many workers run, on simulated machines: nothing here loads the real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until } from './helpers.ts';
import { capacityFor } from '../src/config.ts';
import { PEAK_MS, type Usage } from '../src/resources.ts';
import { BUSY_REASON, CAP_REASON, growthMb, RAMP_REASON } from '../src/scheduler.ts';
import { DEFAULT_HEAVY } from '../src/heavy.ts';

const MIN = 60_000;
const QUIET = 210;

/** The owner's server by default: 24GB, 8 cores, 2.8GB held by the system and the standing workers, 8GB kept for heavy runs. */
async function machine(o: { totalMb?: number; cpus?: number; capacity?: object } = {}) {
  const totalMb = o.totalMb ?? 24_031, cpus = o.cpus ?? 8;
  const env = await makeEnv({
    noStart: true,
    cfg: {
      capacity: { ...capacityFor(totalMb, cpus), workerMb: 450, runsMb: 8192, ...o.capacity } as never,
      heavy: { classes: DEFAULT_HEAVY, budgetPct: 65, machines: { local: { memMb: Math.round(totalMb * 0.65) } }, liveSharePct: 50 },
    },
  });
  const { hq, clock } = env;
  await hq.start({ listen: false, timers: false });
  const sim = { systemMb: 2800, load1: 1, each: QUIET, runMb: 1500, big: new Map<string, number>() };
  const shifts = () => hq.store.db.prepare(`SELECT id FROM shifts WHERE state IN ('starting','live') AND task_id IS NOT NULL`).pluck().all() as string[];
  const leases = () => hq.store.db.prepare(`SELECT id FROM leases WHERE state = 'granted'`).pluck().all() as number[];
  const use = (id: string) => sim.big.get(id) ?? sim.each;
  const available = () => totalMb - sim.systemMb - shifts().reduce((n, id) => n + use(id), 0) - leases().length * sim.runMb;
  hq.scheduler.memInfo = () => ({ totalMb, availableMb: available() });
  hq.scheduler.loadInfo = () => ({ load1: sim.load1, cpus });
  hq.leases.cpuNow = () => null;
  const resources = hq.resources as unknown as { past: Map<string, unknown[]>; latest: Map<string, unknown> };
  const read = () => {
    const at = clock.now();
    const rows = [...shifts().map((shift) => ({ shift, memMb: use(shift) })), ...leases().map((lease) => ({ lease, memMb: sim.runMb }))] as unknown as Usage[];
    resources.latest.set('local', { at, load1: sim.load1, cpus, rows, paths: new Set(), containers: [] });
    resources.past.set('local', [...(resources.past.get('local') ?? []), { at, mb: new Map(shifts().map((id) => [id, use(id)])) }]);
  };
  const add = (n: number, priority = 2) => Array.from({ length: n }, (_, i) => hq.scheduler.addTask({ title: `משימה ${i}`, project: 'agent-company', priority }));
  const fill = async () => { read(); const n = (await hq.scheduler.fill()).length; await until(() => !(hq.scheduler as unknown as { starting: Map<number, string> }).starting.size, 'the starts ended'); return n; };
  /** Passes of the scheduler, three minutes apart: what started before is not young any more. */
  const settle = async (passes = 12) => { for (let i = 0; i < passes; i++) { clock.t += 3 * MIN; await fill(); } return shifts().length; };
  const reason = (id: number) => { read(); return hq.scheduler.waitReason(hq.scheduler.task(id)!, hq.scheduler.slots()); };
  return { env, hq, clock, sim, shifts, leases, available, read, add, fill, settle, reason, reserveMb: hq.cfg.capacity.reserveMb };
}

test('a free machine: the ninth and tenth worker start, and so do more, a few at a time', async () => {
  const m = await machine();
  try {
    const tasks = m.add(14);
    await m.fill();
    const first = m.shifts().length;
    assert.ok(first > 1 && first <= 11, `many at once are not let in all together (${first})`);
    await m.fill();
    assert.equal(m.shifts().length, first, 'the load of those that just started did not show yet');
    assert.equal(m.reason(tasks[13]!.id), RAMP_REASON);
    assert.equal(await m.settle(), 14);
  } finally { await m.env.cleanup(); }
});

test('a machine short of memory: the next worker waits for memory, and starts when it is free', async () => {
  const m = await machine();
  try {
    m.sim.each = 990; // the most nine real workers averaged at one moment
    const tasks = m.add(14);
    const up = await m.settle();
    assert.ok(up < 14 && up >= 5, `${up} workers of 990MB`);
    const s = m.hq.scheduler.slots();
    assert.equal(s.pressure, 'memory');
    assert.equal(m.reason(tasks[13]!.id), BUSY_REASON);
    assert.ok(m.available() >= m.reserveMb + 8192 / 2, 'a build still has its share of memory to start');
    m.sim.each = QUIET;
    m.clock.t += PEAK_MS + MIN;
    assert.equal(await m.settle(), 14);
  } finally { await m.env.cleanup(); }
});

test('a machine over its load: nothing starts, and the reason is the load', async () => {
  const m = await machine();
  try {
    m.sim.load1 = 13;
    const [t] = m.add(1);
    assert.equal(await m.fill(), 0);
    assert.equal(m.hq.scheduler.slots().pressure, 'load');
    assert.equal(m.reason(t!.id), BUSY_REASON);
    m.sim.load1 = 2;
    await m.fill();
    assert.equal(m.shifts().length, 1);
  } finally { await m.env.cleanup(); }
});

test('one margin for the growth of all: workers that needed more lately keep it, quiet ones do not each keep a peak', () => {
  const cap = { workerMb: 450, burstMb: 2000 };
  const quiet = Array.from({ length: 10 }, () => ({ usedMb: 210, young: false }));
  assert.equal(growthMb(cap, []), 2000);
  assert.equal(growthMb(cap, quiet, 2100), 2000, 'not ten peaks');
  assert.equal(growthMb(cap, quiet, 8000), 5900, 'they held 8000 together, and may again');
  assert.equal(growthMb(cap, [...quiet, { usedMb: 100, young: true }, { young: true }], 2200), 2000 + 350 + 450);
});

test('the most the shifts that still run held together is remembered for half an hour', async () => {
  const m = await machine();
  try {
    m.add(3);
    await m.settle(3);
    const [a, b, c] = m.shifts() as [string, string, string];
    const ids = new Set([a, b]);
    m.sim.big.set(a, 1500).set(c, 3000); m.read();
    m.sim.big.clear(); m.clock.t += MIN; m.sim.big.set(b, 1400); m.read();
    assert.deepEqual([m.hq.resources.shiftsMb('local', ids).peakMb, m.hq.resources.shiftsMb('local', ids).now.get(b)], [1710, 1400], 'together at one moment, without the one that left');
    m.sim.big.clear(); m.clock.t += PEAK_MS + 1; m.read();
    assert.equal(m.hq.resources.shiftsMb('local', ids).peakMb, 2 * QUIET);
  } finally { await m.env.cleanup(); }
});

type Asked = { lease: string; status: string; position?: number };
const worker = (m: Awaited<ReturnType<typeof machine>>) => {
  const all = m.hq.store.db.prepare(`SELECT identity, id FROM shifts WHERE state IN ('starting','live') AND task_id IS NOT NULL`).all() as { identity: string; id: string }[];
  const ask = (w: { identity: string; id: string }, more: object) => m.hq.leases.request({ identity: w.identity, shift: w.id, wait: 0, ...more }) as Promise<Asked>;
  const state = (lease: string) => m.hq.leases.row(Number(lease.slice(6)))!.state;
  return { all, ask, state };
};

test('thirty workers, most ask to test at once: the runs go on in order, no new task joins, an urgent one does', async () => {
  const m = await machine();
  try {
    m.add(30);
    const up = await m.settle(20);
    assert.ok(up > 20, `${up} quiet workers`);
    m.hq.cfg.heavy.machines = { local: { ...m.hq.cfg.heavy.machines.local, cpus: 4 } }; // the cores hold the queue: two runs at once
    const { all, ask, state } = worker(m);
    const asked: { w: typeof all[number]; lease: string }[] = [];
    for (const w of all.slice(0, 24)) { m.clock.t += 10; asked.push({ w, lease: (await ask(w, { class: 'test-files', minutes: 10, run: `r-${w.id}` })).lease }); }
    const running = () => asked.filter((a) => state(a.lease) === 'granted');
    assert.equal(running().length, 2, 'as many as the cores kept for runs hold start at once, with all the workers up');

    const late = m.hq.scheduler.addTask({ title: 'עוד אחת', project: 'agent-company' });
    assert.match(m.reason(late.id)!, /^התור לבדיקות ולבניות ארוך, כ-\d+ דקות$/);
    await m.fill();
    assert.equal(m.hq.scheduler.task(late.id)!.state, 'queued');
    const urgent = m.hq.scheduler.addTask({ title: 'דחוף', project: 'agent-company', priority: 0 });
    await m.fill();
    assert.equal(m.hq.scheduler.task(urgent.id)!.state, 'running');

    // The last in line waits on without its terminal, and gets its turn as the others do.
    const last = asked.at(-1)!;
    await ask(last.w, { op: 'detach', lease: last.lease, again: 'same' });
    const served: string[] = running().map((a) => a.lease);
    for (let i = 0; served.length < asked.length && i < 40; i++) {
      const now = running()[0];
      assert.ok(now, `the queue does not stop (${i})`);
      assert.ok(m.available() >= m.reserveMb, 'the reserve is untouched');
      m.clock.t += 20_000;
      await m.hq.leases.request({ op: 'finish', lease: now.lease, code: 0 });
      for (const a of asked) if (state(a.lease) === 'queued') await ask(a.w, { lease: a.lease, run: `r-${a.w.id}` });
      m.read(); m.hq.leases.sweep();
      for (const a of running()) if (!served.includes(a.lease)) served.push(a.lease);
    }
    assert.deepEqual(served, asked.map((a) => a.lease), 'in the order they asked');
  } finally { await m.env.cleanup(); }
});

test('full test runs that wait for one another do not hold new tasks: another run would start at once', async () => {
  const m = await machine();
  try {
    m.add(5);
    await m.settle(4);
    const { all, ask } = worker(m);
    for (const w of all.slice(0, 3)) await ask(w, { class: 'test-full', minutes: 25, run: `r-${w.id}` });
    const t = m.hq.scheduler.addTask({ title: 'עוד אחת', project: 'agent-company' });
    assert.equal(m.reason(t.id), 'מתחילה עכשיו');
    assert.equal((await ask(all[3]!, { class: 'test-files', run: 'r' })).status, 'granted');
  } finally { await m.env.cleanup(); }
});

test('an urgent task that waits for memory and the runs do not wait for each other', async () => {
  const m = await machine();
  try {
    m.sim.each = 700;
    m.add(30);
    await m.settle();
    const urgent = m.hq.scheduler.addTask({ title: 'דחוף', project: 'agent-company', priority: 0 });
    assert.equal(m.reason(urgent.id), BUSY_REASON);
    const { all, ask } = worker(m);
    m.sim.load1 = 13;
    assert.equal((await ask(all[0]!, { class: 'build', run: 'r0' })).status, 'queued', 'over the load runs wait behind it, as before');
    m.sim.load1 = 1;
    m.hq.leases.sweep();
    const held = m.hq.store.db.prepare(`SELECT id, identity FROM leases WHERE state = 'granted'`).all() as { id: number; identity: string }[];
    assert.equal(held.length, 1, 'the build starts in the memory kept for runs');
    assert.equal(m.hq.mailbox.get(`lease-${held[0]!.id}-urgent-t${urgent.id}-${m.hq.scheduler.task(urgent.id)!.updated_at}`), undefined, 'and is not asked to stop');
    const told = () => m.hq.mailbox.get(`lease-${held[0]!.id}-urgent-t${urgent.id}-${m.hq.scheduler.task(urgent.id)!.updated_at}`);
    assert.equal((await ask(all[1]!, { class: 'test-files', run: 'r1' })).status, 'queued', 'past that memory it waits behind the urgent task');
    m.hq.scheduler.memInfo = () => ({ totalMb: 24_031, availableMb: m.available(), psiSome10: 40 });
    m.hq.leases.sweep();
    assert.ok(told(), 'the machine stalls on memory, and the run may be why: it is asked');
  } finally { await m.env.cleanup(); }
});

test('a second urgent task during the ramp does not hear that the server is busy', async () => {
  const m = await machine();
  try {
    m.add(14);
    await m.fill();
    const [, second] = m.add(2, 0);
    await m.fill();
    assert.equal(m.reason(second!.id), RAMP_REASON);
  } finally { await m.env.cleanup(); }
});

test('memory full of workers that grew over their margin: a build that asks starts at once', async () => {
  const m = await machine();
  try {
    m.sim.each = 700;
    m.add(30);
    await m.settle();
    assert.equal(m.hq.scheduler.slots().free, 0);
    // All of them grow into the shared margin after they were let in.
    const n = m.shifts().length;
    m.sim.each += Math.floor(m.hq.cfg.capacity.burstMb / n);
    m.read();
    const w = m.hq.store.db.prepare(`SELECT identity, id FROM shifts WHERE state IN ('starting','live') AND task_id IS NOT NULL`).get() as { identity: string; id: string };
    const r = await m.hq.leases.request({ identity: w.identity, shift: w.id, wait: 0, class: 'build', run: 'r' }) as { status: string };
    assert.equal(r.status, 'granted');
  } finally { await m.env.cleanup(); }
});

test('the memory kept for heavy runs is not counted twice once one runs', async () => {
  const m = await machine();
  try {
    m.add(2);
    await m.settle(2);
    const held = () => { m.read(); return m.hq.scheduler.heldMb() + m.hq.scheduler.runsKeptMb('local'); };
    assert.equal(held(), 8192);
    const w = m.hq.store.db.prepare(`SELECT identity, id FROM shifts WHERE state IN ('starting','live') AND task_id IS NOT NULL`).get() as { identity: string; id: string };
    await m.hq.leases.request({ identity: w.identity, shift: w.id, wait: 0, class: 'test-full', run: 'r' });
    assert.equal(m.leases().length, 1);
    assert.equal(held() + m.sim.runMb, 8192, 'what it holds is not free any more, the rest is still kept');
  } finally { await m.env.cleanup(); }
});

test('not set, the settings follow the machine; a small one still takes workers', async () => {
  assert.deepEqual(capacityFor(24_000, 8), { reserveMb: 4000, runsMb: 8000, burstMb: 2000, maxSlots: 64 });
  const m = await machine({ totalMb: 8_000, cpus: 4, capacity: { runsMb: capacityFor(8_000, 4).runsMb } });
  try {
    m.sim.systemMb = 1500;
    m.add(8);
    const up = await m.settle();
    assert.ok(up >= 2 && up < 8, `${up} workers on 8GB`);
  } finally { await m.env.cleanup(); }
});

test('at the safety stop the reason says so', async () => {
  const m = await machine({ capacity: { maxSlots: 2 } });
  try {
    const tasks = m.add(3);
    assert.equal(await m.settle(3), 2);
    assert.equal(m.reason(tasks[2]!.id), CAP_REASON);
  } finally { await m.env.cleanup(); }
});
