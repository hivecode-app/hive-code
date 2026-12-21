// tab/sessions.ts: the shared Chrome stays signed in (task 3533). A signed-in site nobody opened for a day is opened in the
// background and closed; a site whose auth cookie disappeared is told to the automation's owner once; off = nothing happens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { BrowserSessions, REFRESH_MS, signedIn, type CookieInfo, type CookieParam, type SessionsCdp, type SiteSession } from '../src/tab/sessions.ts';

const SITES: SiteSession[] = [
  { site: 'facebook.com', cookie: 'c_user', url: 'https://www.facebook.com/' },
  { site: 'github.com', cookie: 'user_session', url: 'https://github.com/' },
];

class FakeCdp implements SessionsCdp {
  cookies: CookieInfo[] = [];
  opened: string[] = [];
  closed: string[] = [];
  /** The site refuses this cookie when opened (drops it). */
  reject: string | null = null;
  set: any[] = [];
  /** Where an opened tab ends up, by the url it was opened with (a redirect to a checkpoint). */
  lands: Record<string, string> = {};
  async send(method: string, params: any = {}) {
    if (method === 'Target.getTargets') return { targetInfos: this.opened.map((u, i) => ({ targetId: `T${i + 1}`, url: this.lands[u] ?? u })) };
    if (method === 'Storage.getCookies') return { cookies: this.cookies.map((c) => ({ ...c })) };
    if (method === 'Target.createTarget') { this.opened.push(params.url); assert.equal(params.background, true); return { targetId: `T${this.opened.length}` }; }
    if (method === 'Target.closeTarget') { this.closed.push(params.targetId); if (this.reject) this.cookies = this.cookies.filter((c) => c.name !== this.reject); return {}; }
    if (method === 'Storage.setCookies') {
      // As Chrome: a cookie replaces the one of the same name, domain and path; an expired one only removes it.
      this.set.push(...params.cookies);
      for (const c of params.cookies) {
        const domain = c.domain ?? new URL(c.url).hostname;
        this.cookies = this.cookies.filter((o) => !(o.name === c.name && o.domain === domain && (o.path ?? '/') === (c.path ?? '/')));
        if (c.expires > 1) this.cookies.push({ name: c.name, domain, expires: c.expires, path: c.path });
      }
      return {};
    }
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

const fb = (over: Partial<CookieParam> = {}): CookieParam[] => [
  { name: 'c_user', value: '100', domain: '.facebook.com', path: '/', secure: true, expires: Date.UTC(2027, 0, 1) / 1000, ...over },
  { name: 'xs', value: 'abc', domain: '.facebook.com', path: '/', secure: true, httpOnly: true, expires: Date.UTC(2027, 0, 1) / 1000 },
];

test('cookies copied from the owner\'s Chrome land per site, and each site is checked by opening it', async () => {
  const { cdp, s } = setup();
  const r = await s.importCookies([...fb(), { name: 'user_session', value: 'u', url: 'https://github.com/', path: '/', expires: Date.UTC(2027, 0, 1) / 1000 }]);
  assert.deepEqual(r, [
    { site: 'facebook.com', set: 2, signedIn: true, landed: 'https://www.facebook.com/' },
    { site: 'github.com', set: 1, signedIn: true, landed: 'https://github.com/' },
  ]);
  assert.deepEqual(cdp.opened, ['https://www.facebook.com/', 'https://github.com/']);
  assert.deepEqual(cdp.closed, ['T1', 'T2'], 'the check tabs are closed');
  assert.equal(s.state()['facebook.com']!.signedIn, true);
  assert.deepEqual(cdp.cookies.find((c) => c.name === 'user_session')!.domain, 'github.com', 'host-only stays host-only');
});

test('a session the site refused is reported as not signed in', async () => {
  const { cdp, s } = setup();
  cdp.reject = 'c_user';
  const [r] = await s.importCookies(fb());
  assert.equal(r!.signedIn, false);
});

test('a checkpoint is not signed in, though the site kept the cookies, until a copy lands', async () => {
  const { cdp, s, advance } = setup();
  cdp.lands['https://www.facebook.com/'] = 'https://www.facebook.com/checkpoint/1/';
  const [r] = await s.importCookies(fb());
  assert.equal(r!.signedIn, false);
  assert.match(r!.landed, /checkpoint/);
  assert.ok(cdp.cookies.some((c) => c.name === 'c_user'), 'the cookie is still there');
  // It stays that way: the hourly pass does not count it signed in again, and does not open it again.
  for (let i = 0; i < 26; i++) { advance(3600_000); await s.tick(); }
  assert.equal(s.state()['facebook.com']!.signedIn, false);
  assert.equal(cdp.opened.length, 1, 'the checkpoint is not hit again');
  // Until a copy that lands.
  delete cdp.lands['https://www.facebook.com/'];
  assert.equal((await s.importCookies(fb()))[0]!.signedIn, true);
  advance(3600_000); await s.tick();
  assert.equal(s.state()['facebook.com']!.signedIn, true);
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
});

test('a site not in the list is learned: checked by its long-lived cookies, and refreshed from then on', async () => {
  const { cdp, s, told, advance } = setup();
  const year = Date.UTC(2027, 0, 1) / 1000;
  const r = await s.importCookies([
    { name: 'sid', value: '1', domain: '.example.co.il', expires: year },
    { name: 'uid', value: '2', url: 'https://app.example.co.il/', expires: year },
    { name: 'tmp', value: '3', domain: '.example.co.il' },
  ]);
  assert.deepEqual(r, [{ site: 'example.co.il', set: 3, signedIn: true, landed: 'https://example.co.il/' }]);
  assert.deepEqual(s.sites().find((x) => x.site === 'example.co.il')!.names, ['sid', 'uid'], 'not the session cookie');
  advance(REFRESH_MS);
  await s.tick();
  assert.equal(cdp.opened.at(-1), 'https://example.co.il/', 'refreshed a day later');
  cdp.cookies = cdp.cookies.filter((c) => c.name !== 'sid' && c.name !== 'uid');
  advance(3600_000);
  await s.tick();
  assert.match(told[0] ?? '', /example\.co\.il/);
  // With httpOnly cookies among them, only those: analytics and a language choice outlive a logout.
  await s.importCookies([
    { name: 'tok', value: '1', domain: '.other.example', expires: year, httpOnly: true },
    { name: '_ga', value: '2', domain: '.other.example', expires: year },
  ]);
  assert.deepEqual(s.sites().find((x) => x.site === 'other.example')!.names, ['tok']);
});

test('an old host-only cookie of the same name is removed, not left to shadow the new one', async () => {
  const { cdp, s } = setup();
  cdp.cookies = [{ name: 'user_session', domain: 'github.com', expires: -1, path: '/' }, { name: '_octo', domain: '.github.com', expires: -1, path: '/' }];
  await s.importCookies([{ name: 'user_session', value: 'new', domain: '.github.com', path: '/', expires: Date.UTC(2027, 0, 1) / 1000 }]);
  assert.deepEqual(cdp.cookies.filter((c) => c.name === 'user_session').map((c) => c.domain), ['.github.com']);
  assert.ok(cdp.cookies.some((c) => c.name === '_octo'), 'other cookies stay');
});

test('a background tab left open by an hq that stopped is closed on the next pass; one open now is not', async () => {
  const { cdp, store } = setup();
  store.setMeta('browser-sessions-open', JSON.stringify(['T-left']));
  const s = new BrowserSessions({ store, cdp, enabled: () => true, tell: () => {}, sites: SITES, wait: async () => {} });
  // A copy has its check tab open while the pass runs: it is not a leftover.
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

test('POST /api/browser/cookies: admin only, a bad body is a 400, a good one lands in Chrome', async () => {
  const { makeEnv } = await import('./helpers.ts');
  const { createHash } = await import('node:crypto');
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const cdp = new FakeCdp();
  const env = await makeEnv({ noStart: true, deps: { sessionsCdp: cdp }, cfg: { browserSessions: { sites: SITES } } });
  try {
    const { hq } = env;
    hq.store.db.prepare(`INSERT INTO devices (id, name, token_hash, via, created_at) VALUES ('phone', 'טלפון', ?, 'pair', ?)`)
      .run(createHash('sha256').update('phone-token').digest('hex'), hq.store.now());
    await hq.start({ listen: true, timers: false });
    const admin = readFileSync(join(env.cfg.stateDir, 'api-token'), 'utf8').trim();
    const post = (token: string, body: unknown) => fetch(`http://127.0.0.1:${hq.port}/api/browser/cookies`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post('phone-token', { cookies: fb() })).status, 403, 'not from a device');
    assert.equal((await post(admin, { cookies: [] })).status, 400);
    assert.equal((await post(admin, { cookies: [{ name: 'a', value: '1' }] })).status, 400, 'no domain or url');
    const r = await post(admin, { cookies: fb() });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { sites: [{ site: 'facebook.com', set: 2, signedIn: true, landed: 'https://www.facebook.com/' }] });
    assert.deepEqual(cdp.cookies.map((c) => c.name).sort(), ['c_user', 'xs']);
  } finally { await env.cleanup(); }
});
