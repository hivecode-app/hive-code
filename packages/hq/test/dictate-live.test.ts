// The live dictation (dictate-live.ts) against a stand-in for Claude's speech service. The real one is never called here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { loadConfig } from '../src/config.ts';
import { ensureRuntimeIdentity } from '../src/org.ts';
import { makeEnv } from './helpers.ts';
import { LIVE_TOGGLE, Transcript, liveDictation, liveService } from '../src/dictate-live.ts';

const TOKEN = 'made-up-login-token';
const words = (type: string, data: string) => JSON.stringify({ type, data });
const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ok(), 'timed out');
};

/** The service: `refuse` answers the handshake with a status; otherwise `on` gets each frame. */
async function service(o: { refuse?: number; asked?: () => void; on?: (ws: WebSocket, frame: Buffer | string) => void } = {}) {
  const seen: { req: IncomingMessage; audio: Buffer[] }[] = [];
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const c = { req, audio: [] as Buffer[] };
    seen.push(c);
    o.asked?.();
    if (o.refuse) return void socket.end(`HTTP/1.1 ${o.refuse} No\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
    wss.handleUpgrade(req, socket, head, (ws) => ws.on('message', (d, binary) => {
      if (binary) c.audio.push(d as Buffer);
      o.on?.(ws, binary ? d as Buffer : String(d));
    }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const was = { ...liveService };
  liveService.url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/voice`;
  return { seen, close: async () => {
    Object.assign(liveService, was);
    for (const w of wss.clients) w.terminate();
    await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
  } };
}

async function env(o: { account?: string | null; expiresAt?: number; recordings?: boolean } = {}) {
  const e = await makeEnv({ noStart: true,
    // The checks at the start never answer: nothing but the dictation can touch the accounts' rows, which are compared below.
    deps: { accounts: { profile: () => new Promise(() => {}), usage: () => new Promise(() => {}) } }, cfg: {
    accounts: [{ name: 'main', label: 'main', expect: '', managed: false }, { name: 'spare', label: 'spare', expect: 'spare', managed: true }],
    dictate: { url: 'http://127.0.0.1:1', token: o.recordings === false ? null : 'made-up', live: { account: o.account === undefined ? 'spare' : o.account } } } });
  const dir = join(e.cfg.stateDir, 'accounts', 'spare');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '.credentials.json');
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'r', expiresAt: o.expiresAt ?? e.hq.store.now() + 3600_000 } }));
  await e.hq.start({ listen: true, timers: false });
  const base = `127.0.0.1:${e.hq.port}`;
  const admin = readFileSync(join(e.cfg.stateDir, 'api-token'), 'utf8').trim();
  const post = async (path: string, body: unknown, token?: string) => (await fetch(`http://${base}${path}`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json();
  const { code } = await post('/api/devices/pair', {}, admin) as { code: string };
  const { token: device } = await post('/api/auth/pair', { code, name: 'phone' }) as { token: string };
  /** The app's side: what came back, and how it closed (a refused handshake is its status). */
  const dictate = (token: string | null = device) => {
    const got: { type: string; settled?: string; interim?: string; text?: string; why?: string }[] = [];
    const ws = new WebSocket(`ws://${base}/api/dictate/live`, token ? ['dictation', `token.${token}`] : ['dictation']);
    const closed = new Promise<number>((r) => {
      ws.on('unexpected-response', (_q, res) => { res.resume(); r(res.statusCode!); });
      ws.on('close', (c) => r(c));
    });
    ws.on('error', () => {});
    ws.on('message', (d) => got.push(JSON.parse(String(d))));
    return { ws, got, closed, opened: new Promise<void>((r) => ws.on('open', () => r())) };
  };
  return { ...e, admin, device, dictate, file };
}

test('live dictation: the words come back while he speaks, the audio arrives whole, and hq names itself', async () => {
  let n = 0;
  const s = await service({ on: (ws, f) => {
    if (typeof f !== 'string') return ws.send(++n === 1 ? words('TranscriptInterim', 'תבדוק') : words('TranscriptInterim', 'תבדוק את הבילד'));
    assert.deepEqual(JSON.parse(f), { type: 'CloseStream' });
    ws.send(words('TranscriptText', 'תבדוק את הבילד.'));
    ws.send(JSON.stringify({ type: 'TranscriptEndpoint' }));
    ws.send(JSON.stringify({ type: 'TranscriptStreamEnd', outcome: 'ok', complete: true }));
  } });
  const e = await env();
  try {
    const before = { mtime: statSync(e.file).mtimeMs, text: readFileSync(e.file, 'utf8'), rows: e.hq.store.db.prepare('SELECT * FROM accounts').all() };
    const d = e.dictate();
    await d.opened;
    assert.equal(d.ws.protocol, 'dictation', 'the token is not echoed back');
    d.ws.send(Buffer.from([1, 2]));
    d.ws.send(Buffer.from([3, 4]));
    await until(() => d.got.length === 2);
    assert.deepEqual(d.got[1], { type: 'text', settled: '', interim: 'תבדוק את הבילד' });
    d.ws.send(JSON.stringify({ type: 'end' }));
    assert.equal(await d.closed, 1000);
    assert.deepEqual(d.got.at(-1), { type: 'done', text: 'תבדוק את הבילד.' });
    assert.deepEqual(Buffer.concat(s.seen[0]!.audio), Buffer.from([1, 2, 3, 4]));
    const { headers, url } = s.seen[0]!.req;
    assert.equal(headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(headers['user-agent'], 'hive-code-dictation/1');
    assert.equal(headers.origin ?? headers['x-app'], undefined, 'no mark of another client');
    assert.match(url!, /encoding=linear16&sample_rate=16000&channels=1&.*forward_interims=typed/);
    assert.deepEqual({ mtime: statSync(e.file).mtimeMs, text: readFileSync(e.file, 'utf8'), rows: e.hq.store.db.prepare('SELECT * FROM accounts').all() }, before);
    assert.ok(!JSON.stringify(d.got).includes(TOKEN));
  } finally { await e.cleanup(); await s.close(); }
});

test('live dictation: opens on the default account of an install that lists none, once its login is checked', async () => {
  const claudeHome = mkdtempSync(join(tmpdir(), 'claude-home-'));
  writeFileSync(join(claudeHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: Date.now() + 3600_000 } }));
  const accounts = loadConfig({ stateDir: claudeHome }).accounts;
  const e = await makeEnv({ cfg: { claudeHome, accounts, dictate: { url: null, token: null, live: { account: 'claude' } } },
    deps: { accounts: { profile: async () => ({ email: 'someone@example.com', accountUuid: 'u', org: null, plan: null }), usage: () => new Promise(() => {}) } } });
  try {
    await until(() => e.hq.accounts.get('claude')!.verified_at !== null);
    assert.equal(e.hq.accounts.get('claude')!.health, 'ok');
    assert.ok(liveDictation(e.hq));
  } finally { await e.cleanup(); }
});

test('live dictation: without a dictate-server the phone hears first that there is nothing to fall back to', async () => {
  const s = await service();
  const e = await env({ recordings: false });
  try {
    const d = e.dictate();
    await until(() => d.got.length === 1);
    assert.deepEqual(d.got, [{ type: 'no-fallback' }]);
    d.ws.terminate();
  } finally { await e.cleanup(); await s.close(); }
});

test('live dictation: a connection that falls in the middle, or a text that is not whole, never says done', async () => {
  const drop = await service({ on: (ws) => { ws.send(words('TranscriptInterim', 'חצי')); ws.terminate(); } });
  const e = await env();
  try {
    const d = e.dictate();
    await d.opened;
    d.ws.send(Buffer.alloc(320));
    assert.equal(await d.closed, 1011);
    assert.ok(!d.got.some((m) => m.type === 'done'));
    assert.equal(drop.seen.length, 1, 'one connection, no retry');
    assert.equal(e.hq.store.toggle(LIVE_TOGGLE), true, 'a link that fell closes nothing');
  } finally { await drop.close(); }

  const cut = await service({ on: (ws, f) => { if (typeof f === 'string') ws.send(JSON.stringify({ type: 'TranscriptStreamEnd', outcome: 'ok', complete: false })); } });
  try {
    const d = e.dictate();
    await d.opened;
    d.ws.send(JSON.stringify({ type: 'end' }));
    assert.equal(await d.closed, 1011);
  } finally { await cut.close(); }

  const mute = await service({ on: (ws, f) => { if (typeof f !== 'string' && f.length === 32_000) ws.send(words('TranscriptInterim', 'אחת')); } });
  liveService.finishMs = 200;
  const logs: string[] = [], error = console.error;
  console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  try {
    const d = e.dictate();
    await d.opened;
    d.ws.send(Buffer.alloc(32_000));
    await until(() => d.got.some((m) => m.type === 'text'));
    d.ws.send(Buffer.alloc(64_000));
    d.ws.send(JSON.stringify({ type: 'end' }));
    assert.equal(await d.closed, 1011, 'a service that never ends is not waited for');
    assert.deepEqual(d.got.at(-1), { type: 'failed', why: 'timeout' });
    assert.match(logs.join('\n'), /no end of the text \(3\.0 s of audio, 0\.\d s after its end, last words at 1\.0 s, its connection answers\)/);
  } finally { console.error = error; await mute.close(); await e.cleanup(); }
});

test('live dictation: no speech is a dictation with no text; a text that is not whole says why in the log, with no words', async () => {
  const e = await env({ recordings: false });
  const logs: string[] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  const end = async (o: object, said?: string) => {
    logs.length = 0;
    const s = await service({ on: (ws, f) => {
      if (typeof f !== 'string') return;
      if (said) ws.send(words('TranscriptText', said));
      ws.send(JSON.stringify({ type: 'TranscriptStreamEnd', ...o }));
    } });
    try {
      const d = e.dictate();
      await d.opened;
      d.ws.send(Buffer.alloc(48_000));
      d.ws.send(JSON.stringify({ type: 'end' }));
      return { code: await d.closed, last: d.got.filter((m) => m.type !== 'failed').at(-1), failed: d.got.find((m) => m.type === 'failed')?.why, log: logs.filter((l) => l.startsWith('dictate-live')).map((l) => l.replace(/\d+\.\d s after/, 'after')) };
    } finally { await s.close(); }
  };
  try {
    assert.deepEqual(await end({ outcome: 'empty', complete: true }), { code: 1000, last: { type: 'done', text: '' }, failed: undefined, log: ['dictate-live: no speech (1.5 s of audio, after its end)'] });
    const text = { type: 'text', settled: 'חצי משפט', interim: '' };
    assert.deepEqual(await end({ outcome: 'ok', complete: false }, 'חצי משפט'),
      { code: 1011, last: text, failed: 'service', log: ['dictate-live: the text is not whole: outcome ok, complete false (1.5 s of audio, after its end)'] });
    assert.deepEqual(await end({ outcome: 'empty', complete: true }, 'חצי משפט'),
      { code: 1011, last: text, failed: 'service', log: ['dictate-live: the text is not whole: outcome empty, complete true (1.5 s of audio, after its end)'] });
    assert.deepEqual((await end({ outcome: 'heard: חצי משפט' })).log,
      ['dictate-live: the text is not whole: outcome unknown, complete unknown (1.5 s of audio, after its end)']);
  } finally { console.error = error; await e.cleanup(); }
});

test('live dictation: a saved recording sent at once arrives whole, the phone hears that it does, and its text gets more time', async () => {
  const s = await service({ on: (ws, f) => {
    if (typeof f !== 'string') return;
    setTimeout(() => {
      ws.send(words('TranscriptText', 'הכול'));
      ws.send(JSON.stringify({ type: 'TranscriptStreamEnd', outcome: 'ok', complete: true }));
    }, 300);
  } });
  liveService.finishMs = 50;
  const e = await env();
  try {
    const d = e.dictate();
    await d.opened;
    const minute = Buffer.alloc(32_000 * 60, 7);
    for (let at = 0; at < minute.length; at += 32 * 1024) d.ws.send(minute.subarray(at, at + 32 * 1024));
    d.ws.send(JSON.stringify({ type: 'end' }));
    assert.equal(await d.closed, 1000);
    assert.deepEqual(d.got.at(-1), { type: 'done', text: 'הכול' });
    assert.equal(d.got.filter((m) => m.type === 'received').length, Math.floor(minute.length / (64 * 1024)));
    assert.ok(Buffer.concat(s.seen[0]!.audio).equals(minute));
    assert.equal(s.seen.length, 1);
  } finally { await e.cleanup(); await s.close(); }
});

test('live dictation: words that go on coming after the end are waited for, and live sound gets no extra time for its length', async () => {
  const s = await service({ on: (ws, f) => {
    if (typeof f !== 'string') return;
    let n = 0;
    const more = setInterval(() => {
      if (++n < 6) return ws.send(words('TranscriptInterim', `${n}`));
      clearInterval(more);
      ws.send(JSON.stringify({ type: 'TranscriptStreamEnd', outcome: 'ok', complete: true }));
    }, 100);
  } });
  const mute = await env();
  Object.assign(liveService, { finishMs: 300, finishMsPerMinute: 60_000 });
  try {
    const d = mute.dictate();
    await d.opened;
    d.ws.send(JSON.stringify({ type: 'end' }));
    assert.equal(await d.closed, 1000, 'over 300 ms in all, and never 300 ms without a word');
  } finally { await s.close(); }

  const silent = await service();
  Object.assign(liveService, { finishMs: 50, finishMsPerMinute: 600_000 });
  try {
    const d = mute.dictate();
    await d.opened;
    await new Promise((r) => setTimeout(r, 1000));
    d.ws.send(Buffer.alloc(32_000)); // a second of sound, a second after it opened: as it was spoken
    const at = performance.now();
    d.ws.send(JSON.stringify({ type: 'end' }));
    assert.equal(await d.closed, 1011);
    assert.ok(performance.now() - at < 3000, 'by its length alone it would be 10 s');
  } finally { await mute.cleanup(); await silent.close(); }
});

test('live dictation: only a paired device, and only while the config and the switch are on', async () => {
  const s = await service();
  const e = await env();
  const off = await env({ account: null });
  try {
    assert.equal(await e.dictate(null).closed, 401);
    assert.equal(await e.dictate('nope').closed, 401);
    assert.equal(await e.dictate(e.admin).closed, 403, "hq's own token is not a phone");
    e.hq.store.setToggle(LIVE_TOGGLE, false);
    assert.equal(await e.dictate().closed, 503);
    assert.equal(await off.dictate().closed, 503);
    assert.equal(s.seen.length, 0, 'the service was not reached');
    e.hq.store.setToggle(LIVE_TOGGLE, true);
    const d = e.dictate();
    await d.opened;
    d.ws.close();
    await d.closed;
  } finally { await e.cleanup(); await off.cleanup(); await s.close(); }
});

test('live dictation: a refusal of a valid login turns it off and is told once, an expired one only falls back', async () => {
  for (const status of [401, 403, 1008]) {
    const s = await service(status === 1008 ? { on: (ws) => ws.close(1008, 'policy') } : { refuse: status });
    const e = await env();
    const logs: string[] = [];
    const error = console.error;
    console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
    try {
      const rows = e.hq.store.db.prepare('SELECT * FROM accounts').all();
      const [a, b] = [e.dictate(), e.dictate()];
      if (status === 1008) for (const d of [a, b]) { await d.opened; d.ws.send(Buffer.alloc(320)); }
      assert.deepEqual(await Promise.all([a.closed, b.closed]), [1011, 1011]);
      assert.deepEqual(a.got, [{ type: 'failed', why: 'refused' }]);
      assert.equal(e.hq.store.toggle(LIVE_TOGGLE), false);
      assert.equal(await e.dictate().closed, 503, 'not knocked on again');
      const told = e.hq.store.db.prepare("SELECT to_identity, body FROM messages WHERE body LIKE 'Live dictation is off now%'").all() as { to_identity: string; body: string }[];
      assert.equal(told.length, 1);
      assert.equal(told[0]!.to_identity, e.hq.cfg.managerId);
      assert.deepEqual(e.hq.store.db.prepare('SELECT * FROM accounts').all(), rows, 'the account is as it was');
      const events = JSON.stringify(e.hq.store.db.prepare('SELECT data FROM events ORDER BY seq LIMIT 500').all());
      assert.ok(![...logs, told[0]!.body, events].some((t) => t.includes(TOKEN)), 'the login is in no log, message or event');
    } finally { console.error = error; await e.cleanup(); await s.close(); }
  }
  // It says it failed, and only then closes with 1008: the phone is told at once, and the refusal still counts.
  for (const first of [{ type: 'TranscriptError' }, { type: 'TranscriptStreamEnd', outcome: 'error' }]) {
    let refuse = (): void => {};
    const s = await service({ on: (ws) => { refuse = () => ws.close(1008, 'policy'); ws.send(JSON.stringify(first)); } });
    const e = await env();
    try {
      liveService.codeMs = 60_000;
      const d = e.dictate();
      await d.opened;
      d.ws.send(Buffer.alloc(320));
      assert.equal(await d.closed, 1011, 'the phone does not wait for the code');
      assert.equal(e.hq.store.toggle(LIVE_TOGGLE), true);
      refuse();
      await until(() => !e.hq.store.toggle(LIVE_TOGGLE));
      const told = e.hq.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body LIKE 'Live dictation is off now%'").get() as { n: number };
      assert.equal(told.n, 1);
      assert.equal(await e.dictate().closed, 503, 'not knocked on again');
    } finally { await e.cleanup(); await s.close(); }
  }
  // No speech, and then 1008: the dictation is over for the phone, and the refusal still counts.
  {
    let refuse = (): void => {};
    const s = await service({ on: (ws, f) => {
      if (typeof f !== 'string') return;
      refuse = () => ws.close(1008, 'policy');
      ws.send(JSON.stringify({ type: 'TranscriptStreamEnd', outcome: 'empty', complete: true }));
    } });
    const e = await env();
    try {
      liveService.codeMs = 60_000;
      const d = e.dictate();
      await d.opened;
      d.ws.send(JSON.stringify({ type: 'end' }));
      assert.equal(await d.closed, 1000);
      assert.equal(e.hq.store.toggle(LIVE_TOGGLE), true);
      refuse();
      await until(() => !e.hq.store.toggle(LIVE_TOGGLE));
    } finally { await e.cleanup(); await s.close(); }
  }
  // An error with no code after it: hq closes the connection itself, and nothing is turned off.
  let gone = false;
  const q = await service({ on: (ws) => { ws.on('close', () => { gone = true; }); ws.send(JSON.stringify({ type: 'TranscriptError' })); } });
  const g = await env();
  try {
    liveService.codeMs = 50;
    const d = g.dictate();
    await d.opened;
    d.ws.send(Buffer.alloc(320));
    assert.equal(await d.closed, 1011);
    await until(() => gone);
    assert.equal(g.hq.store.toggle(LIVE_TOGGLE), true);
  } finally { await g.cleanup(); await q.close(); }

  // The CLI renewed the token while the old one was in use: only this dictation falls back.
  for (const status of [401, 1008]) {
    let renew = (): void => {};
    const r = await service(status === 401 ? { refuse: 401, asked: () => renew() } : { on: (ws) => { renew(); ws.close(1008, 'expired'); } });
    const f = await env();
    renew = () => writeFileSync(f.file, readFileSync(f.file, 'utf8').replace(TOKEN, `${TOKEN}-new`));
    try {
      const d = f.dictate();
      if (status === 1008) { await d.opened; d.ws.send(Buffer.alloc(320)); }
      assert.equal(await d.closed, 1011);
      assert.equal(f.hq.store.toggle(LIVE_TOGGLE), true);
    } finally { await f.cleanup(); await r.close(); }
  }

  const s = await service();
  const e = await env({ expiresAt: 1 });
  try {
    assert.equal(await e.dictate().closed, 503);
    assert.equal(s.seen.length, 0);
    assert.equal(e.hq.store.toggle(LIVE_TOGGLE), true);
  } finally { await e.cleanup(); await s.close(); }
});

test('live dictation: several stretches make one text, also when the service repeats what it closed', () => {
  const run = (...m: [string, string?][]) => { const t = new Transcript(); for (const [type, data] of m) t.take({ type, data }); return t; };
  const I = 'TranscriptInterim', T = 'TranscriptText', E = 'TranscriptEndpoint';
  const one = run([I, 'משפט'], [T, 'זה המשפט הראשון.'], [E], [I, 'ועוד']);
  assert.deepEqual({ text: one.text, ...one.parts }, { text: 'זה המשפט הראשון. ועוד', settled: 'זה המשפט הראשון.', interim: 'ועוד' });
  assert.equal(run([T, 'זה המשפט הראשון.'], [E], [T, 'זה המשפט הראשון. ועוד אחד.']).text, 'זה המשפט הראשון. ועוד אחד.', 'repeated whole');
  assert.equal(run([T, 'זה המשפט'], [T, 'זה המשפט הראשון.'], [E]).text, 'זה המשפט הראשון.', 'one stretch that grows');
  assert.equal(run([T, 'זה המשפט הראשון.'], [T, 'ועוד אחד.']).text, 'זה המשפט הראשון. ועוד אחד.', 'no endpoint between them');
  assert.equal(run([T, 'כן'], [E], [T, 'כן, לפרוס']).text, 'כן כן, לפרוס', 'a word he said twice stays');
  assert.equal(run([T, 'לא'], [T, 'לאחר מכן תבדוק']).text, 'לא לאחר מכן תבדוק', 'the start of another word is not the same word');
  assert.equal(run([T, 'לא'], [I, 'לאחר מכן']).text, 'לא לאחר מכן');
  assert.equal(run([T, 'תבדוק את זה'], [E], [T, 'תבדוק את זהות המשתמש']).text, 'תבדוק את זה תבדוק את זהות המשתמש');
  assert.deepEqual(run([T, 'לא'], [I, 'לאחר']).parts, { settled: 'לא', interim: 'לאחר' });
  assert.equal(run([I, 'בלי סוף'], [E], [I, 'והמשך']).text, 'בלי סוף והמשך', 'an interim the service closed is not lost');
});

test('live dictation: the service is asked for the language of the owner', async () => {
  for (const language of ['en', 'he']) {
    const s = await service();
    const e = await env();
    try {
      e.cfg.companyDir = join(e.cfg.stateDir, `company-${language}`);
      mkdirSync(e.cfg.companyDir);
      writeFileSync(join(e.cfg.companyDir, 'org.yaml'), `owner_language: ${language}\n`);
      const d = e.dictate();
      await d.opened;
      await until(() => s.seen.length === 1);
      assert.equal(new URL(s.seen[0]!.req.url!, 'ws://x').searchParams.get('language'), language);
      d.ws.close();
      await d.closed;
    } finally { await e.cleanup(); await s.close(); }
  }
});

test('live dictation: the login is only read, and one that cannot be used is no login', async () => {
  const e = await env();
  try {
    const login = (o: unknown) => writeFileSync(e.file, JSON.stringify({ claudeAiOauth: o }));
    const expiresAt = e.hq.store.now() + 3600_000;
    login({ accessToken: TOKEN, expiresAt });
    const text = readFileSync(e.file, 'utf8');
    assert.deepEqual(e.hq.accounts.accessToken('spare'), { token: TOKEN, expiresAt });
    assert.equal(readFileSync(e.file, 'utf8'), text);
    login({ accessToken: `${TOKEN}-2`, expiresAt });
    assert.equal(e.hq.accounts.accessToken('spare')!.token, `${TOKEN}-2`, 'renewed by the CLI: read again on every call');
    for (const o of [{ accessToken: TOKEN, expiresAt: e.hq.store.now() }, { accessToken: '', expiresAt }, { accessToken: TOKEN }, null]) {
      login(o);
      assert.equal(e.hq.accounts.accessToken('spare'), null);
    }
    writeFileSync(e.file, `{"claudeAiOauth": {"accessToken": "${TOKEN}`);
    assert.equal(e.hq.accounts.accessToken('spare'), null, 'a broken file');
    login({ accessToken: TOKEN, expiresAt });
    for (const h of ['wrong_account', 'disabled']) {
      e.hq.store.db.prepare(`UPDATE accounts SET health = ? WHERE name = 'spare'`).run(h);
      assert.equal(e.hq.accounts.accessToken('spare'), null, h);
    }
    assert.equal(e.hq.accounts.accessToken('nobody'), null);
  } finally { await e.cleanup(); }
});

test('a dictated message reaches its worker marked, on every way it can take, and the mark is never in its text', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const NOTE = /\(Dictated by voice: /;
    const check = (m: { id: string } | null | undefined, words: string, why: string) => {
      const row = hq.mailbox.get(m!.id)!;
      assert.equal(row.dictated, 1, why);
      assert.ok(row.body.includes(words) && !NOTE.test(row.body), `${why}: the text is the owner's words`);
      assert.match(hq.mailbox.envelope(row), NOTE, why);
    };
    check(hq.mailbox.tell({ msg_id: 'said', from: 'owner', to: 'eli', body: 'Check the build', dictated: true }), 'Check the build', 'a message');
    const typed = hq.mailbox.tell({ msg_id: 'typed', from: 'owner', to: 'eli', body: 'Check again' });
    assert.equal(typed.dictated, 0);
    assert.doesNotMatch(hq.mailbox.envelope(typed), NOTE);

    const answer = (id: string) => hq.store.db.prepare(`SELECT id FROM messages WHERE ref = ? AND kind = 'answer' ORDER BY created_at DESC, rowid DESC`).get(id) as { id: string };
    const ask = () => hq.mailbox.ask({ from: 'rotem', question: 'לפרוס היום?', options: ['כן', 'לא'] });
    const onCard = ask();
    hq.mailbox.answer(onCard.id, 'Only tomorrow', 'owner', undefined, [], true);
    check(answer(onCard.id), 'Only tomorrow', 'an answer on the card');
    const inChat = ask();
    check(hq.mailbox.tell({ msg_id: 'in-chat', from: 'owner', to: 'rotem', body: 'In the afternoon', chat: true, dictated: true }), 'In the afternoon', 'a message taken as the answer');
    assert.equal(hq.mailbox.getAsk(inChat.id)!.state, 'answered');

    const go = hq.inbox.add({ kind: 'go', title: 'לפרוס', from_identity: 'eli', urgency: 'normal' } as Parameters<typeof hq.inbox.add>[0]);
    check(hq.mailbox.reply(go.id, 'למה דווקא עכשיו', [], true).message, 'למה דווקא עכשיו', 'words on an open GO');
    check(hq.mailbox.reply(go.id, 'כן', [], true).message, 'כן', 'a GO');

    // Read and still open when its shift starts again: marked by its sender in the prime, however long it is (the prime cuts the text).
    hq.mailbox.tell({ msg_id: 'long', from: 'owner', to: 'eli', body: 'word '.repeat(80), dictated: true });
    hq.store.db.prepare(`UPDATE messages SET state = 'seen' WHERE id IN ('said', 'typed', 'long')`).run();
    mkdirSync(join(env.cfg.stateDir, 'shifts', 'eli-9'), { recursive: true });
    await hq.shifts.writePrime('eli-9', 'eli');
    const { inbox } = JSON.parse(readFileSync(join(env.cfg.stateDir, 'shifts', 'eli-9', 'prime.json'), 'utf8')) as { inbox: string };
    assert.match(inbox, /- long from owner \(dictated\): word/);
    assert.match(inbox, /- typed from owner: /);

    // Passed on from a finished worker: whoever is responsible gets it, still marked.
    ensureRuntimeIdentity(hq.store, { id: 'gone', name: 'gone', title: 'Developer', project: 'agent-company', reports_to: 'eli' });
    hq.scheduler.addTask({ title: 'Finished work', state: 'done', identity: 'gone', labels: ['opened-by:eli'] });
    hq.mailbox.tell({ msg_id: 'to-closed', from: 'owner', to: 'gone', body: 'Go on from here', chat: true, pass_on: true, dictated: true });
    await until(() => !!hq.mailbox.get('to-closed-fwd'));
    check(hq.mailbox.get('to-closed-fwd'), 'Go on from here', 'passed on');
  } finally { await env.cleanup(); }
});
