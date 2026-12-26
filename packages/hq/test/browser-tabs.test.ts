// tab/tabs.ts: every tab of the shared Chrome has an owner. A shift that opened a tab and ended leaves none behind; the safety net
// closes an owned tab nobody touched for hours and an orphan after half an hour; a person's tab (VNC) and a tab handed to the
// phone stay; what Chrome restored after a restart keeps the kind of the tab it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { makeEnv } from './helpers.ts';
import type { TargetInfo } from '../src/tab/cdp.ts';
import { BrowserTabs, GRACE_MS, IDLE_MS, MAX_CALL_MS, ORPHAN_MS, UNKNOWN_MS, type TabsCdp } from '../src/tab/tabs.ts';

class FakeCdp implements TabsCdp {
  tabs: TargetInfo[] = [{ targetId: 'BASE', type: 'page', url: 'about:blank' }];
  closed: string[] = [];
  onTargetInfo: (info: TargetInfo, kind: 'created' | 'changed') => void = () => {};
  onTargetGone = (_: string) => {};
  onConnect = () => {};
  onDisconnect = () => {};
  async send(method: string, params: any = {}) {
    if (method === 'Target.closeTarget') {
      this.closed.push(params.targetId);
      this.tabs = this.tabs.filter((t) => t.targetId !== params.targetId);
      this.onTargetGone(params.targetId);
    }
    return {};
  }
  async pages() { return this.tabs.map((t) => ({ ...t })); }
  close() {}
  open(targetId: string, url = 'about:blank', openerId?: string) {
    const t = { targetId, type: 'page', url, ...(openerId ? { openerId } : {}) };
    this.tabs.push(t);
    this.onTargetInfo(t, 'created');
  }
  go(targetId: string, url: string) {
    const t = this.tabs.find((x) => x.targetId === targetId)!;
    t.url = url;
    this.onTargetInfo(t, 'changed');
  }
}

function setup(opts: { on?: boolean } = {}) {
  let now = 1_000_000;
  const store = new Store(':memory:', { now: () => now });
  const cdp = new FakeCdp();
  const live = new Set<string>(['yoav-7', 'dana-3']);
  const pids = new Map<number, string>([[100, 'a'], [200, 'b']]);
  const held = new Set<string>();
  let on = opts.on ?? true;
  const tabs = new BrowserTabs({
    store, cdp, enabled: () => on, shiftLive: (id) => live.has(id), held: () => held,
    procStart: (pid) => pids.get(pid) ?? null,
  });
  return {
    store, cdp, tabs, live, pids, held,
    advance: (ms: number) => { now += ms; },
    switchTo: (v: boolean) => { on = v; },
    kind: (t: string) => (store.db.prepare('SELECT kind FROM browser_tabs WHERE target = ?').get(t) as { kind: string } | undefined)?.kind,
  };
}

/** One browser call of a gateway session that opens a tab. */
function call(e: ReturnType<typeof setup>, session: string, pid: number, shift: string | null, open?: () => void) {
  const r = e.tabs.activity({ op: 'begin', session, pid, identity: shift?.split('-')[0] ?? null, shift });
  open?.();
  e.tabs.activity({ op: 'end', session, pid, shift });
  return r;
}

test('a shift that opened a tab and ended leaves no tab; the browser keeps its last page', async () => {
  const e = setup();
  await e.tabs.sweep();
  call(e, 's1', 100, 'yoav-7', () => e.cdp.open('T1', 'about:blank#browser-memory-100-x'));
  e.cdp.go('T1', 'https://console.firebase.google.com/');
  assert.equal(e.kind('T1'), 'agent');
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, [], 'its shift is live');
  e.live.delete('yoav-7');
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, ['T1']);
  assert.deepEqual(e.tabs.summary(), { open: 1, agent: 0, person: 0, orphan: 0, unknown: 1 });
  const ev = e.store.db.prepare(`SELECT data FROM events WHERE type = 'browser.tabs'`).get() as { data: string };
  assert.deepEqual(JSON.parse(ev.data).closed, { 'owner-gone': 1 });
});

test('bye closes the tabs only that session owned; a tab two sessions opened together waits for both', async () => {
  const e = setup();
  await e.tabs.sweep();
  call(e, 's1', 100, null, () => e.cdp.open('MINE'));
  // Both calls in flight when the tab appears: both own it.
  e.tabs.activity({ op: 'begin', session: 's1', pid: 100 });
  e.tabs.activity({ op: 'begin', session: 's2', pid: 200 });
  e.cdp.open('BOTH');
  e.tabs.activity({ op: 'end', session: 's1', pid: 100 });
  e.tabs.activity({ op: 'end', session: 's2', pid: 200 });
  e.tabs.activity({ op: 'bye', session: 's1', pid: 100 });
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, ['MINE']);
  // s2's process is gone without a bye (killed): the next sweep closes it.
  e.pids.delete(200);
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, ['MINE', 'BOTH']);
});

test('a call that ended a moment ago still owns the tab Chrome reports now; a popup belongs to its opener', async () => {
  const e = setup();
  await e.tabs.sweep();
  call(e, 's1', 100, 'dana-3');
  e.advance(GRACE_MS - 1);
  e.cdp.open('LATE');
  e.advance(10);
  e.cdp.open('POPUP', 'https://pay.example/', 'LATE');
  assert.equal(e.kind('LATE'), 'agent');
  assert.equal(e.kind('POPUP'), 'agent');
  e.advance(GRACE_MS);
  e.cdp.open('NOBODY', 'https://hotel.example/');
  assert.equal(e.kind('NOBODY'), 'unknown');
});

test('a begin whose end was lost owns nothing new after MAX_CALL_MS: a tab he opens later is not closed with that session', async () => {
  const e = setup();
  await e.tabs.sweep();
  // hq stalled past the gateway's 500ms: the begin landed, its end never came.
  e.tabs.activity({ op: 'begin', session: 's2', pid: 200, shift: 'dana-3' });
  e.advance(MAX_CALL_MS + 1);
  e.pids.delete(200);
  e.cdp.open('BOOKMARK', 'https://bank.example/');
  assert.equal(e.kind('BOOKMARK'), 'unknown');
  e.advance(ORPHAN_MS + 1);
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, []);
});

test('safety net: an owned tab untouched for hours closes and its live session is told, also after hq restarted; an unknown tab after a day', async () => {
  const e = setup();
  await e.tabs.sweep();
  e.cdp.open('HIS', 'chrome://newtab/');
  e.cdp.open('STRAY', 'https://hotel.example/');
  call(e, 'mgr', 100, 'yoav-7', () => e.cdp.open('OLD'));
  // Its url changing is a touch.
  e.advance(IDLE_MS - 1);
  e.cdp.go('OLD', 'https://play.google.com/console');
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, []);
  e.advance(IDLE_MS + 1);
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, ['OLD']);
  // hq restarts before the manager's next call: what it must tell him is in the table, not in memory.
  const again = new BrowserTabs({ store: e.store, cdp: new FakeCdp(), enabled: () => true, shiftLive: () => true, held: () => new Set(), procStart: (pid) => e.pids.get(pid) ?? null });
  assert.deepEqual(again.activity({ op: 'begin', session: 'mgr', pid: 100, shift: 'yoav-7' }), { ok: true, lost: true });
  assert.deepEqual(again.activity({ op: 'begin', session: 'mgr', pid: 100, shift: 'yoav-7' }), { ok: true });
  e.advance(UNKNOWN_MS);
  await e.tabs.sweep();
  // BASE was there before hq read Chrome: unknown too.
  assert.deepEqual(e.cdp.closed, ['OLD', 'BASE', 'STRAY']);
});

test('a long session keeps only the tab it works in: what it opened and left closes after hours, though it keeps calling', async () => {
  const e = setup();
  await e.tabs.sweep();
  e.tabs.activity({ op: 'begin', session: 'mgr', pid: 100, shift: 'yoav-7' });
  e.cdp.open('OWN', 'about:blank#browser-memory-100-a');
  e.cdp.open('LEFT', 'https://console.firebase.google.com/');
  e.tabs.activity({ op: 'end', session: 'mgr', pid: 100, shift: 'yoav-7' });
  for (let i = 0; i < 48; i++) {
    e.advance(3600_000);
    assert.deepEqual(e.tabs.activity({ op: 'begin', session: 'mgr', pid: 100, shift: 'yoav-7', target: 'OWN' }), { ok: true }, `hour ${i + 1}`);
    e.tabs.activity({ op: 'end', session: 'mgr', pid: 100, shift: 'yoav-7', target: 'OWN' });
    await e.tabs.sweep();
  }
  // LEFT after 3 hours; BASE (there before hq, unknown) after a day; OWN, which it works in, stays.
  assert.deepEqual(e.cdp.closed, ['LEFT', 'BASE']);
  // Closing LEFT did not cost the session its page: OWN is still there, so no `lost`.
  assert.deepEqual(e.tabs.activity({ op: 'begin', session: 'mgr', pid: 100, shift: 'yoav-7', target: 'OWN' }), { ok: true });
});

test('the tab a session names is its own, though its opening was missed; its own tab gone is lost', async () => {
  const e = setup();
  await e.tabs.sweep();
  // Opened while its reports paused: nobody was seen opening it.
  e.cdp.open('OWN', 'about:blank#browser-memory-100-b');
  assert.equal(e.kind('OWN'), 'unknown');
  call(e, 's1', 100, 'yoav-7');
  e.tabs.activity({ op: 'begin', session: 's1', pid: 100, shift: 'yoav-7', target: 'OWN' });
  e.tabs.activity({ op: 'end', session: 's1', pid: 100, shift: 'yoav-7', target: 'OWN' });
  assert.equal(e.kind('OWN'), 'agent');
  e.advance(IDLE_MS - 1);
  e.tabs.activity({ op: 'begin', session: 's1', pid: 100, shift: 'yoav-7', target: 'OWN' });
  e.advance(IDLE_MS - 1);
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, []);
  // Closed by someone else (the agent itself, a person): the session hears it on its next call.
  await e.cdp.send('Target.closeTarget', { targetId: 'OWN' });
  assert.deepEqual(e.tabs.activity({ op: 'begin', session: 's1', pid: 100, shift: 'yoav-7', target: 'OWN' }), { ok: true, lost: true });
});

test("a person's tab (VNC new tab, and what he opens from it, also from a tab nobody knows) and a tab handed to the phone are never closed", async () => {
  const e = setup();
  await e.tabs.sweep();
  e.tabs.activity({ op: 'begin', session: 's1', pid: 100, shift: 'yoav-7' });
  e.cdp.open('HIS', 'chrome://newtab/');
  e.cdp.open('HIS2', 'https://bank.example/', 'HIS');
  e.cdp.open('PHONE', 'https://login.example/');
  e.tabs.activity({ op: 'end', session: 's1', pid: 100, shift: 'yoav-7' });
  e.cdp.go('HIS', 'https://mail.example/');
  e.held.add('PHONE');
  e.live.delete('yoav-7');
  e.advance(IDLE_MS * 6);
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, []);
  assert.equal(e.kind('HIS'), 'person');
  assert.equal(e.kind('HIS2'), 'person');
  // BASE was there before hq: unknown. A link he opens from it is unknown too, not an orphan of 30 minutes.
  e.cdp.open('FROMBASE', 'https://news.example/', 'BASE');
  assert.equal(e.kind('FROMBASE'), 'unknown');
  e.held.delete('PHONE');
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, ['PHONE']);
});

/** Everything the store holds, as text: what a backup of hq.db would carry. */
const dump = (store: Store) => (store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
  .map(({ name }) => JSON.stringify(store.db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');

test('switched off: nothing of the browser is read, kept or closed; turning it off removes what was kept', async () => {
  const e = setup({ on: false });
  let read = 0;
  const pages = e.cdp.pages.bind(e.cdp);
  e.cdp.pages = () => { read++; return pages(); };
  const rows = () => (e.store.db.prepare('SELECT count(*) AS n FROM browser_tabs').get() as { n: number }).n;
  e.cdp.open('HIS', 'https://bank.example/reset?token=sekret');
  await e.tabs.sweep();
  call(e, 's1', 100, 'yoav-7', () => e.cdp.open('T1', 'https://mail.example/?code=sekret'));
  e.cdp.go('T1', 'https://mail.example/in?session=sekret');
  await e.tabs.sweep();
  assert.equal(read, 0, 'the tabs were not asked for');
  assert.equal(rows(), 0);
  assert.deepEqual(e.cdp.closed, []);
  e.switchTo(true);
  await e.tabs.sweep();
  assert.equal(rows(), 3);
  e.switchTo(false);
  await e.tabs.sweep();
  assert.equal(rows(), 0);
  assert.deepEqual(e.cdp.closed, []);
});

test('an address is never kept as it is, on or off, and a row written before that is sealed at start', async () => {
  const e = setup();
  e.cdp.open('HIS', 'https://bank.example/reset/sekret-path?token=sekret-query#sekret-hash');
  await e.tabs.sweep();
  call(e, 's1', 100, 'yoav-7', () => e.cdp.open('T1', 'https://mail.example/?code=sekret'));
  e.cdp.go('T1', 'https://mail.example/in?session=sekret');
  await e.tabs.sweep();
  assert.equal(e.kind('T1'), 'agent');
  assert.doesNotMatch(dump(e.store), /sekret|bank\.example|mail\.example/);

  e.store.db.prepare(`UPDATE browser_tabs SET url = 'https://old.example/?token=sekret' WHERE target = 'T1'`).run();
  new BrowserTabs({ store: e.store, cdp: e.cdp, enabled: () => true, shiftLive: () => true, held: () => new Set(), procStart: () => null });
  assert.doesNotMatch(dump(e.store), /sekret|old\.example/);
});

test('Chrome restarted and restored its tabs: each takes the kind of the tab it was; a stranger stays', async () => {
  const e = setup();
  await e.tabs.sweep();
  e.cdp.open('HIS', 'chrome://newtab/');
  e.cdp.go('HIS', 'https://mail.example/');
  call(e, 's1', 100, 'yoav-7', () => e.cdp.open('AGENT'));
  e.cdp.go('AGENT', 'https://console.firebase.google.com/');
  // Chrome restarts: the connection drops, the restored tabs are new targets, read at connect.
  e.cdp.onDisconnect();
  e.cdp.tabs = [
    { targetId: 'R1', type: 'page', url: 'https://mail.example/' },
    { targetId: 'R2', type: 'page', url: 'https://console.firebase.google.com/' },
    { targetId: 'R3', type: 'page', url: 'about:blank#browser-memory-77-y' },
    { targetId: 'R4', type: 'page', url: 'https://stranger.example/' },
  ];
  // The burst of "created" at connect is what was already there, not new tabs of whoever is working now.
  e.tabs.activity({ op: 'begin', session: 's1', pid: 100, shift: 'yoav-7' });
  for (const t of e.cdp.tabs) e.cdp.onTargetInfo(t, 'created');
  await e.tabs.sweep();
  assert.deepEqual([e.kind('R1'), e.kind('R2'), e.kind('R3'), e.kind('R4')], ['person', 'orphan', 'orphan', 'unknown']);
  e.advance(ORPHAN_MS + 1);
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed.sort(), ['R2', 'R3']);
});

test('the last page of Chrome stays, even with no owner: Chrome would exit with it', async () => {
  const e = setup();
  e.cdp.tabs = [];
  await e.tabs.sweep();
  call(e, 's1', 100, 'yoav-7', () => e.cdp.open('ONLY'));
  e.live.delete('yoav-7');
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, []);
  call(e, 's2', 200, 'dana-3', () => e.cdp.open('NEXT'));
  await e.tabs.sweep();
  assert.deepEqual(e.cdp.closed, ['ONLY']);
});

test('POST /v1/browser: the gateway reports its calls; a wrong body is a 400', async () => {
  const fake = new FakeCdp();
  const env = await makeEnv({ deps: { tabsCdp: fake } });
  env.hq.store.db.prepare(`INSERT INTO toggles (key, enabled, updated_at) VALUES ('adi/browser-tabs', 1, 0)`).run();
  await env.hq.browserTabs.sweep();
  assert.deepEqual(env.hq.ingest.browser({ op: 'begin', session: 's1', pid: process.pid, identity: 'yoav', shift: 'yoav-1' }), { ok: true });
  fake.open('T1');
  env.hq.ingest.browser({ op: 'end', session: 's1', pid: process.pid, shift: 'yoav-1' });
  assert.equal((env.hq.store.db.prepare(`SELECT kind FROM browser_tabs WHERE target = 'T1'`).get() as { kind: string }).kind, 'agent');
  assert.throws(() => env.hq.ingest.browser({ op: 'open', session: 's1', pid: 1 }), /op \(begin\|end\|bye\)/);
  assert.throws(() => env.hq.ingest.browser({ op: 'begin', session: 's1' }), /pid/);
  await env.cleanup();
});

test('a shift that ends closes its tabs at once, through hq (shifts.ended), not at the next minute', async () => {
  const fake = new FakeCdp();
  const env = await makeEnv({ deps: { tabsCdp: fake } });
  const { hq } = env;
  hq.store.db.prepare(`INSERT INTO toggles (key, enabled, updated_at) VALUES ('adi/browser-tabs', 1, 0)`).run();
  hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES ('yoav-1', 'yoav', 1, 'live', ?)`).run(env.clock.t);
  await hq.browserTabs.sweep();
  hq.ingest.browser({ op: 'begin', session: 's1', pid: process.pid, identity: 'yoav', shift: 'yoav-1' });
  fake.open('T1');
  hq.ingest.browser({ op: 'end', session: 's1', pid: process.pid, shift: 'yoav-1' });
  hq.shifts.markEnded('yoav-1', 'ended', 'test');
  for (let i = 0; i < 10 && !fake.closed.length; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(fake.closed, ['T1']);
  await env.cleanup();
});
