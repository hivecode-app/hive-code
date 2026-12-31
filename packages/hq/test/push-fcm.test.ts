import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { Pusher } from '../src/push.ts';
import { makeEnv, until } from './helpers.ts';
import { quiet } from './quiet.ts';
import { FcmError, fcmSender, type FcmMessage } from '../src/fcm.ts';

// task 1474: FCM is the Android app's push. Alerts at high priority, a quiet sync on every change, and Telegram when
// the phone leaves a push unacked.

const phone = (env: Awaited<ReturnType<typeof makeEnv>>) => env.hq.store.db.prepare(`INSERT INTO devices (id, name, token_hash, via, created_at)
  VALUES ('phone', 'טלפון', 'x', 'pair', ?)`).run(env.hq.store.now());

async function fcmEnv(fail?: (token: string) => Error | null) {
  const sent: { token: string; msg: FcmMessage }[] = [];
  const env = await makeEnv({ deps: { fcm: async (token, msg) => {
    const e = fail?.(token);
    if (e) throw e;
    sent.push({ token, msg });
  } } });
  return { env, sent };
}

test('fcm: an inbox item and a worker\'s message go high; another change goes as one quiet sync', async () => {
  const { env, sent } = await fcmEnv();
  try {
    const { hq } = env;
    phone(env);
    hq.pusher.registerFcm('phone', 'tok-1');
    hq.inbox.add({ kind: 'go', from_identity: 'adi', title: 'GO ל-hq', blocking: true });
    await until(() => sent.some((s) => s.msg.data.type === 'inbox'), 'inbox push');
    const go = sent.find((s) => s.msg.data.type === 'inbox')!;
    assert.equal(go.token, 'tok-1');
    assert.equal(go.msg.priority, 'high');
    assert.ok(Object.values(go.msg.data).every((v) => typeof v === 'string'), 'FCM data is strings only');

    hq.mailbox.tell({ msg_id: 'm1', from: 'eli', to: 'owner', body: 'השרת נפל', priority: 'now' });
    await until(() => sent.some((s) => s.msg.data.type === 'message'), 'message push');
    const m = sent.find((s) => s.msg.data.type === 'message')!;
    assert.equal(m.msg.priority, 'high');
    assert.equal(m.msg.data.identity, 'eli');

    // A burst of changes is one sync, at normal priority, collapsed.
    await until(() => sent.some((s) => s.msg.data.type === 'sync'), 'sync');
    // What came before has had its sync: no timer waits when the burst begins (the coalescing timer is a real second).
    const pending = () => (hq.pusher as unknown as { syncTimer: unknown }).syncTimer != null;
    await quiet(env);
    await until(() => !pending(), 'the sync of what came before');
    await quiet(env);
    const before = sent.filter((s) => s.msg.data.type === 'sync').length;
    hq.conversations.markRead('eli');
    hq.store.setToggle('focus', false, true);
    hq.store.setToggle('focus', true, true);
    assert.ok(pending(), 'the burst waits for its sync');
    await until(() => !pending(), 'the sync of the burst');
    await quiet(env);
    const syncs = sent.filter((s) => s.msg.data.type === 'sync');
    assert.equal(syncs.length, before + 1, 'one sync for the burst');
    assert.equal(syncs.at(-1)!.msg.priority, 'normal');
    assert.equal(syncs.at(-1)!.msg.collapseKey, 'sync');
  } finally { await env.cleanup(); }
});

test('fcm: no token, no key → nothing is sent and nothing breaks', async () => {
  const env = await makeEnv({ deps: { fcm: null } });
  try {
    env.hq.pusher.registerFcm('phone', 'tok-1');
    env.hq.inbox.add({ kind: 'go', from_identity: 'adi', title: 'GO', blocking: true });
    await quiet(env);
    assert.equal(env.hq.pusher.fcmReachable(), false);
  } finally { await env.cleanup(); }
});

test('fcm: an acked phone holds Telegram back; a push it leaves unacked lets Telegram go', async () => {
  const { env, sent } = await fcmEnv();
  try {
    const { hq, clock } = env;
    phone(env);
    hq.pusher.registerFcm('phone', 'tok-1');
    assert.equal(hq.pusher.fcmReachable(), false, 'never acked: not proven');
    hq.pusher.ackFcm('phone');
    assert.equal(hq.pusher.fcmReachable(), true);

    // The app is gone (no link, not seen), but FCM reaches it and it acks: no Telegram.
    clock.advance(60 * 60_000);
    hq.mailbox.tell({ msg_id: 'm1', from: 'eli', to: 'owner', body: 'השרת נפל', priority: 'now' });
    await until(() => sent.some((s) => s.msg.data.type === 'message'), 'message push');
    hq.pusher.ackFcm('phone');
    clock.advance(5 * 60_000);
    await hq.pusher.sweepUnacked();
    assert.equal(env.telegrams.length, 0, 'acked: the phone showed it');

    // The next one is never acked: after fcmAckMs Telegram goes.
    hq.conversations.markRead('eli');
    clock.advance(1000);
    hq.mailbox.tell({ msg_id: 'm2', from: 'eli', to: 'owner', body: 'שוב נפל', priority: 'now' });
    await until(() => sent.filter((s) => s.msg.data.type === 'message').length === 2, 'second push');
    await hq.pusher.sweepUnacked();
    assert.equal(env.telegrams.length, 0, 'within fcmAckMs: wait for the ack');
    clock.advance(env.cfg.timers.fcmAckMs + 1000);
    await hq.pusher.sweepUnacked();
    assert.equal(env.telegrams.length, 1, 'unacked: Telegram');
    assert.match(env.telegrams[0]!, /שוב נפל/);
  } finally { await env.cleanup(); }
});

test('fcm: a phone that acked once, when FCM sends fail (revoked key, FCM down), lets Telegram go', async () => {
  let broken = false;
  let tries = 0;
  const { env } = await fcmEnv(() => { tries++; return broken ? new FcmError('fcm auth: 401 invalid_grant', 401, false) : null; });
  try {
    const { hq, clock } = env;
    phone(env);
    hq.pusher.registerFcm('phone', 'tok-1');
    hq.pusher.ackFcm('phone');
    broken = true;
    clock.advance(60 * 60_000);
    hq.mailbox.tell({ msg_id: 'm1', from: 'eli', to: 'owner', body: 'השרת נפל', priority: 'now' });
    await until(() => tries > 0, 'tried');
    await quiet(env);
    clock.advance(env.cfg.timers.fcmAckMs + 1000);
    assert.equal(hq.pusher.fcmReachable(), false, 'a failed high send is owed an ack like a sent one');
    await hq.pusher.sweepUnacked();
    assert.equal(env.telegrams.length, 1, 'FCM could not send: Telegram');
  } finally { await env.cleanup(); }
});

test('fcm: an unregistered token is dropped; a revoked device loses its token', async () => {
  const { env, sent } = await fcmEnv((t) => t === 'gone' ? new FcmError('fcm 404: UNREGISTERED', 404, true) : null);
  try {
    const { hq } = env;
    phone(env);
    hq.pusher.registerFcm('phone', 'gone');
    hq.inbox.add({ kind: 'go', from_identity: 'adi', title: 'GO', blocking: true });
    await until(() => hq.store.db.prepare('SELECT COUNT(*) n FROM fcm_tokens').pluck().get() === 0, 'dropped');
    assert.equal(sent.length, 0);

    hq.pusher.registerFcm('phone', 'tok-2');
    // The same token from another device row is that device's now.
    hq.pusher.registerFcm('tablet', 'tok-2');
    assert.deepEqual(hq.store.db.prepare('SELECT device FROM fcm_tokens').pluck().all(), ['tablet']);
    hq.pusher.registerFcm('phone', 'tok-3');
    hq.auth.revokeDevice('phone');
    assert.deepEqual(hq.store.db.prepare('SELECT device FROM fcm_tokens').pluck().all(), ['tablet'], 'revoked: its token is gone');
  } finally { await env.cleanup(); }
});

test('fcm sender: signs a JWT, caches the access token, sends the v1 message, flags UNREGISTERED', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const calls: { url: string; init: RequestInit }[] = [];
  let status = 200;
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }), { status: 200 });
    return new Response(status === 200 ? '{}' : '{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}', { status });
  }) as unknown as typeof fetch;
  const send = fcmSender({ project_id: 'p1', client_email: 'sa@p1.iam.gserviceaccount.com', private_key: pem }, fetchFn);

  await send('tok', { data: { type: 'sync' }, priority: 'normal', collapseKey: 'sync' });
  await send('tok', { data: { type: 'inbox' }, priority: 'high' });
  assert.equal(calls.filter((c) => c.url.includes('oauth2')).length, 1, 'access token cached');
  const assertion = new URLSearchParams(calls[0]!.init.body as URLSearchParams).get('assertion')!;
  const [h, c, sig] = assertion.split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig!, 'base64url')), 'RS256 signature');
  assert.equal(JSON.parse(Buffer.from(c!, 'base64url').toString()).scope, 'https://www.googleapis.com/auth/firebase.messaging');

  const msg = calls[1]!;
  assert.equal(msg.url, 'https://fcm.googleapis.com/v1/projects/p1/messages:send');
  assert.equal((msg.init.headers as Record<string, string>).authorization, 'Bearer at');
  assert.deepEqual(JSON.parse(msg.init.body as string), { message: { token: 'tok', data: { type: 'sync' }, android: { priority: 'NORMAL', ttl: '3600s', collapse_key: 'sync' } } });
  assert.equal(JSON.parse(calls[2]!.init.body as string).message.android.priority, 'HIGH');

  status = 404;
  await assert.rejects(send('tok', { data: {}, priority: 'high' }), (e: unknown) => e instanceof FcmError && e.unregistered && e.status === 404);
});

test('phone without Firebase: an empty Web Push with hq\'s own key, tried again until it gets out, dropped when Google forgot it', async () => {
  const sent: { endpoint: string; payload: string | null; urgency?: string; topic?: string }[] = [];
  let fail = 0;
  const env = await makeEnv({ deps: { fcm: null, webPush: async (sub, payload, o) => {
    if (fail) throw Object.assign(new Error('no'), { statusCode: fail });
    sent.push({ endpoint: sub.endpoint, payload, urgency: o?.urgency, topic: o?.topic });
  } } });
  try {
    const { hq, clock } = env;
    const alerts = () => sent.filter((s) => s.urgency === 'high');
    phone(env);
    hq.pusher.registerFcm('phone', 'wp:reg-1');
    assert.equal(hq.pusher.registered('phone'), true);
    hq.mailbox.tell({ msg_id: 'm1', from: 'eli', to: 'owner', body: 'סוד', priority: 'now' });
    await until(() => alerts().length === 1, 'alert');
    assert.deepEqual(alerts()[0], { endpoint: 'https://fcm.googleapis.com/fcm/send/reg-1', payload: null, urgency: 'high', topic: undefined });
    await until(() => sent.some((s) => s.urgency === 'normal' && s.topic === 'sync'), 'quiet sync');
    hq.pusher.ackFcm('phone');
    assert.equal(hq.pusher.fcmReachable(), true);

    // No route to Google: the sweep sends it again once there is one, and only until it got out.
    fail = 500;
    clock.advance(1000);
    hq.inbox.add({ kind: 'go', from_identity: 'adi', title: 'GO', blocking: true });
    await quiet(env);
    assert.equal(alerts().length, 1);
    fail = 0;
    await hq.pusher.sweepUnacked();
    assert.equal(alerts().length, 2, 'sent again');
    await hq.pusher.sweepUnacked();
    assert.equal(alerts().length, 2, 'once');

    // Just registered: Google may say "gone" for some seconds, so it stays and the sweep sends again.
    fail = 410;
    await hq.pusher.notifyMessage({ identity: 'eli', title: 'אלי', body: '', message: 'm1' });
    assert.equal(hq.pusher.registered('phone'), true);
    fail = 0;
    await hq.pusher.sweepUnacked();
    assert.equal(alerts().length, 3);

    // Registered with another key, or gone: hq says so, and the phone registers again.
    clock.advance(3 * 60_000);
    fail = 403;
    await hq.pusher.notifyMessage({ identity: 'eli', title: 'אלי', body: '', message: 'm1' });
    assert.equal(hq.pusher.registered('phone'), false);
  } finally { await env.cleanup(); }
});

test('browser: one subscription per device, gone when the device is revoked; an item nobody could be told about says so', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    phone(env);
    const sub = (n: number) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'p', auth: 'a' } });
    hq.pusher.subscribe(sub(1), 'phone');
    hq.pusher.subscribe(sub(2), 'phone');
    assert.deepEqual(hq.store.db.prepare('SELECT endpoint FROM push_subscriptions').pluck().all(), ['https://push.example/2']);
    assert.throws(() => hq.pusher.subscribe({ ...sub(3), endpoint: 'http://127.0.0.1/' }, 'phone'), /invalid/);
    hq.auth.revokeDevice('phone');
    assert.equal(hq.pusher.registered('phone'), false);
    const go = hq.inbox.add({ kind: 'go', from_identity: 'adi', title: 'GO', blocking: true });
    await until(() => hq.inbox.get(go.id)!.pushed_at != null, 'notify ran');
    assert.match(hq.store.db.prepare('SELECT push_error FROM inbox WHERE id = ?').pluck().get(go.id) as string, /no phone or browser/);
  } finally { await env.cleanup(); }
});

test('browser: "gone" right after it subscribed is tried again, and later it is dropped', async (t) => {
  const waits = Pusher.freshRetryMs;
  Pusher.freshRetryMs = [1, 1];
  t.after(() => { Pusher.freshRetryMs = waits; });
  let gone = 2, got = 0;
  const env = await makeEnv({ deps: { webPush: async () => { if (gone-- > 0) throw Object.assign(new Error('gone'), { statusCode: 410 }); got++; } } });
  try {
    const { hq, clock } = env;
    const say = () => hq.pusher.notifyMessage({ identity: 'eli', title: 'אלי', body: '', message: 'm1' });
    hq.pusher.subscribe({ endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } });
    await say();
    assert.equal(got, 1);
    clock.advance(3 * 60_000);
    gone = 1;
    await say();
    assert.equal(hq.store.db.prepare('SELECT COUNT(*) FROM push_subscriptions').pluck().get(), 0);
  } finally { await env.cleanup(); }
});

test('phone: quiet syncs that fail do not use up an alert\'s retries, and a long outage still ends with the alert', async () => {
  let down = true, high = 0;
  const env = await makeEnv({ deps: { fcm: null, webPush: async (_s, _p, o) => {
    if (down) throw Object.assign(new Error('no route'), { statusCode: 0 });
    if (o?.urgency === 'high') high++;
  } } });
  try {
    const { hq, clock } = env;
    phone(env);
    hq.pusher.registerFcm('phone', 'wp:reg-1');
    const failures = () => hq.store.db.prepare('SELECT failures FROM fcm_tokens').pluck().get();
    await hq.pusher.notifyMessage({ identity: 'eli', title: 'אלי', body: '', message: 'm1' });
    assert.equal(failures(), 1);
    hq.store.emit('inbox.test', null, {});
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(failures(), 1, 'a failed sync is not a failed alert');
    for (let i = 0; i < 40; i++) { clock.advance(30_000); await hq.pusher.sweepUnacked(); }
    assert.ok((failures() as number) < 25, 'slower after a while');
    down = false;
    clock.advance(10 * 60_000);
    await hq.pusher.sweepUnacked();
    assert.equal(high, 1);
  } finally { await env.cleanup(); }
});

test('an event after the pusher stopped starts no sync', async () => {
  const env = await makeEnv({ deps: { fcm: null, webPush: async () => {} } });
  try {
    env.hq.pusher.stop();
    env.hq.pusher.onEvent('inbox.created');
    assert.equal((env.hq.pusher as unknown as { syncTimer: unknown }).syncTimer, null);
  } finally { await env.cleanup(); }
});

test('phone: a registration Google never knew is said to be dead when it is made, and the phone\'s next one takes its place', async (t) => {
  const waits = Pusher.verifyMs;
  Pusher.verifyMs = [0, 1];
  t.after(() => { Pusher.verifyMs = waits; });
  const env = await makeEnv({ deps: { fcm: null, webPush: async (sub) => {
    if (sub.endpoint.endsWith('dead')) throw Object.assign(new Error('gone'), { statusCode: 410 });
    if (sub.endpoint.endsWith('away')) throw new Error('no route');
  } } });
  try {
    const { hq } = env;
    phone(env);
    const tokens = () => hq.store.db.prepare('SELECT token FROM fcm_tokens').pluck().all();
    assert.equal(await hq.pusher.registerPhone('phone', 'dead'), false);
    assert.equal(await hq.pusher.registerPhone('phone', 'good'), true);
    assert.deepEqual(tokens(), ['wp:good']);
    assert.equal(await hq.pusher.registerPhone('phone', 'away'), true, 'no route to Google says nothing about it');
  } finally { await env.cleanup(); }
});
