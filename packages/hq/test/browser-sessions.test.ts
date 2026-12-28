// tab/sessions.ts: the shared Chrome stays signed in (task 3533). A signed-in site nobody opened for a day is opened in the
// background and closed; a site whose auth cookie disappeared is told to the automation's owner once; off = nothing happens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { BrowserSessions, REFRESH_MS, signedIn, type CookieInfo, type SessionsCdp, type SiteSession } from '../src/tab/sessions.ts';

const SITES: SiteSession[] = [
  { site: 'facebook.com', cookie: 'c_user', url: 'https://www.facebook.com/' },
  { site: 'github.com', cookie: 'user_session', url: 'https://github.com/' },
];

class FakeCdp implements SessionsCdp {
  cookies: CookieInfo[] = [];
  opened: string[] = [];
  closed: string[] = [];
  /** Where an opened tab ends up, by the url it was opened with (a redirect to a checkpoint). */
  lands: Record<string, string> = {};
  async send(method: string, params: any = {}) {
    if (method === 'Target.getTargets') return { targetInfos: this.opened.map((u, i) => ({ targetId: `T${i + 1}`, url: this.lands[u] ?? u })) };
    if (method === 'Storage.getCookies') return { cookies: this.cookies.map((c) => ({ ...c })) };
    if (method === 'Target.createTarget') { this.opened.push(params.url); assert.equal(params.background, true); return { targetId: `T${this.opened.length}` }; }
    if (method === 'Target.closeTarget') { this.closed.push(params.targetId); return {}; }
    return {};
  }
}

function setup(on = true) {
  let now = Date.UTC(2026, 11, 21, 12);
  const store = new Store(':memory:', { now: () => now });
  const cdp = new FakeCdp();
  const told: string[] = [];
  const s = new BrowserSessions({ store, cdp, enabled: () => on, tell: (body) => told.push(body), sites: SITES, wait: async () => {} });
  return { store, cdp, told, s, advance: (ms: number) => { now += ms; }, at: () => now };
}

test('signedIn: the auth cookie on the site or a subdomain, not expired', () => {
  const now = Date.UTC(2026, 11, 21);
  const fb = SITES[0]!;
  assert.equal(signedIn([{ name: 'c_user', domain: '.facebook.com', expires: now / 1000 + 3600 }], fb, now), true);
  assert.equal(signedIn([{ name: 'c_user', domain: 'www.facebook.com', expires: -1 }], fb, now), true);
  assert.equal(signedIn([{ name: 'c_user', domain: '.facebook.com', expires: now / 1000 - 1 }], fb, now), false);
  assert.equal(signedIn([{ name: 'c_user', domain: '.notfacebook.com', expires: -1 }], fb, now), false);
  assert.equal(signedIn([{ name: 'datr', domain: '.facebook.com', expires: -1 }], fb, now), false);
});

test('a signed-in site is opened in the background once a day and closed; a signed-out one is not', async () => {
  const { cdp, s, advance } = setup();
  cdp.cookies = [{ name: 'c_user', domain: '.facebook.com', expires: -1 }];
  await s.tick();
  assert.deepEqual(cdp.opened, ['https://www.facebook.com/']);
  assert.deepEqual(cdp.closed, ['T1']);
  advance(REFRESH_MS - 60_000);
  await s.tick();
  assert.equal(cdp.opened.length, 1, 'not again within a day');
  advance(60_000);
  await s.tick();
  assert.equal(cdp.opened.length, 2);
  assert.equal(s.state()['github.com']!.signedIn, false);
});

test('a lost session is told once, and again only after it came back and was lost again', async () => {
  const { cdp, s, told, advance } = setup();
  cdp.cookies = [{ name: 'user_session', domain: 'github.com', expires: -1 }];
  await s.tick();
  assert.equal(told.length, 0);
  cdp.cookies = [];
  advance(3600_000);
  await s.tick();
  assert.equal(told.length, 1);
  assert.match(told[0]!, /github\.com/);
  assert.match(told[0]!, /user_session/);
  advance(3600_000);
  await s.tick();
  assert.equal(told.length, 1, 'once');
  cdp.cookies = [{ name: 'user_session', domain: 'github.com', expires: -1 }];
  advance(3600_000);
  await s.tick();
  cdp.cookies = [];
  advance(3600_000);
  await s.tick();
  assert.equal(told.length, 2);
});

test('a site never signed in is not told as lost', async () => {
  const { s, told } = setup();
  await s.tick();
  await s.tick();
  assert.equal(told.length, 0);
});

test('off: nothing is read, opened or told', async () => {
  const { cdp, s, told, store } = setup(false);
  cdp.cookies = [{ name: 'c_user', domain: '.facebook.com', expires: -1 }];
  await s.tick();
  assert.equal(cdp.opened.length, 0);
  assert.equal(told.length, 0);
  assert.equal(store.getMeta('browser-sessions'), undefined);
});

test('a daily refresh that lands on a checkpoint or a login page is told as lost', async () => {
  const { cdp, s, told, advance } = setup();
  cdp.cookies = [{ name: 'user_session', domain: 'github.com', expires: -1 }];
  await s.tick();
  assert.equal(s.state()['github.com']!.signedIn, true);
  cdp.lands['https://github.com/'] = 'https://github.com/login?return_to=%2F';
  advance(REFRESH_MS);
  await s.tick();
  assert.equal(s.state()['github.com']!.signedIn, false);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /אימות נוסף/);
  const opened = cdp.opened.length;
  for (let i = 0; i < 48; i++) { advance(3600_000); await s.tick(); }
  assert.equal(told.length, 1, 'told once');
  assert.equal(cdp.opened.length, opened, 'not opened again');
  // Someone signs in: a new cookie. One open checks it, and the site counts as signed in only if it takes it.
  cdp.cookies = [{ name: 'user_session', domain: 'github.com', expires: -1, value: 'second' }];
  advance(3600_000); await s.tick();
  assert.equal(cdp.opened.length, opened + 1);
  assert.equal(s.state()['github.com']!.signedIn, false, 'still sent to the login page');
  delete cdp.lands['https://github.com/'];
  cdp.cookies = [{ name: 'user_session', domain: 'github.com', expires: -1, value: 'third' }];
  advance(3600_000); await s.tick();
  assert.equal(s.state()['github.com']!.signedIn, true);
});

test('a background tab left open by an hq that stopped is closed on the next pass; one open now is not', async () => {
  const { cdp, store } = setup();
  store.setMeta('browser-sessions-open', JSON.stringify(['T-left']));
  const s = new BrowserSessions({ store, cdp, enabled: () => true, tell: () => {}, sites: SITES, wait: async () => {} });
  // A tab opened after the start is not a leftover.
  store.setMeta('browser-sessions-open', JSON.stringify(['T-now']));
  await s.tick();
  assert.ok(cdp.closed.includes('T-left'));
  assert.ok(!cdp.closed.includes('T-now'));
  cdp.closed = [];
  await s.tick();
  assert.equal(cdp.closed.length, 0, 'leftovers are closed once');
});

test('a background tab left open is closed even with the automation off', async () => {
  const { cdp, store } = setup(false);
  store.setMeta('browser-sessions-open', JSON.stringify(['T-left']));
  const s = new BrowserSessions({ store, cdp, enabled: () => false, tell: () => {}, sites: SITES, wait: async () => {} });
  await s.tick();
  assert.deepEqual(cdp.closed, ['T-left']);
  assert.equal(cdp.opened.length, 0);
});
