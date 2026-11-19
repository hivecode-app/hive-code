// hq's event loop stalls (packages/hq/src/loop-watch.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoopWatch, type StallReport } from '../src/loop-watch.ts';
import { until } from './helpers.ts';
import { Store } from '../src/store.ts';

const spin = (ms: number) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { /* hq frozen */ } };

/** The event loop's delays and the clock, set by the test (task 2292): a loaded machine stalls a real loop by itself. */
function fake(stallMs: number, checkMs = 50) {
  const reports: StallReport[] = [];
  const d = { max: 0, reset() { d.max = 0; } };
  const clock = { t: 10_000 };
  const w = new LoopWatch((r) => reports.push(r), { stallMs, checkMs, delays: d, now: () => clock.t });
  return { w, reports, stall: (ms: number) => { d.max = Math.max(d.max, ms * 1e6); }, clock };
}

test('a freeze past the threshold is reported once, with what ran during it', () => {
  const { w, reports, stall, clock } = fake(200);
  const timer = setTimeout(() => {}, 60_000); // a handle alive at the report
  try {
    const before = w.begin('loop done-before'); clock.t += 5; before();
    clock.t += 300; // that one ended long before the stall
    const waiting = w.begin('loop waiting'); // an async loop still awaiting
    const heavy = w.begin('GET /api/home');
    clock.t += 400; stall(400);
    heavy();
    clock.t += 20;
    w.check();
    w.check(); // the next check: the same stall is not told again
    assert.equal(reports.length, 1);
    const [r] = reports;
    assert.equal(r!.ms, 400);
    assert.equal(r!.ran[0]!.what, 'GET /api/home');
    assert.deepEqual(r!.ran[0], { what: 'GET /api/home', ms: 400, open: false });
    assert.ok(r!.ran.some((a) => a.what === 'loop waiting' && a.open));
    assert.ok(!r!.ran.some((a) => a.what === 'loop done-before'));
    assert.ok((r!.resources.Timeout ?? 0) >= 1);
    waiting();
  } finally { clearTimeout(timer); }
});

test('short pauses are not stalls', () => {
  const { w, reports, stall } = fake(300);
  for (const ms of [60, 120, 299]) { stall(ms); w.check(); }
  assert.equal(reports.length, 0);
  stall(300); w.check();
  assert.equal(reports.length, 1, 'the threshold itself is a stall: the short ones were below it, not missed');
});

test('the real event loop: a synchronous block is measured and reported', async () => {
  const reports: StallReport[] = [];
  const w = new LoopWatch((r) => reports.push(r), { stallMs: 200, checkMs: 50 });
  w.start();
  try {
    await until(() => w.samples > 0, 'the histogram measuring');
    const heavy = w.begin('GET /api/home');
    spin(400); // a loaded machine only makes the block longer
    heavy();
    await until(() => reports.length > 0, 'stall reported');
    assert.ok(reports[0]!.ms >= 350, `ms ${reports[0]!.ms}`);
    assert.ok(reports[0]!.ran.some((a) => a.what === 'GET /api/home'), JSON.stringify(reports[0]!.ran));
  } finally { w.stop(); }
});

test('store.bg tells onBg when work starts and when it ends, resolved or rejected (task 2309)', async () => {
  const store = new Store(':memory:');
  try {
    const log: string[] = [];
    store.onBg = (what) => { log.push(`begin ${what}`); return () => log.push(`end ${what}`); };
    let ok!: () => void, no!: (e: Error) => void;
    store.bg(new Promise<void>((r) => { ok = r; }), 'a');
    store.bg(new Promise<void>((_r, j) => { no = j; }), 'b');
    assert.deepEqual(log, ['begin a', 'begin b']);
    ok(); no(new Error('x'));
    await store.idle();
    assert.deepEqual(log.sort(), ['begin a', 'begin b', 'end a', 'end b']);
  } finally { store.close(); }
});
