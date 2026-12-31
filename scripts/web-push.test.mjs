import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const file = (name) => readFileSync(new URL(`../packages/app/web/${name}`, import.meta.url), 'utf8');

test('the push worker has a scope of its own: one on the page itself is replaced by Flutter\'s loader on every load', async () => {
  const calls = [];
  const sub = { options: { applicationServerKey: new Uint8Array([1]).buffer }, toJSON: () => ({ endpoint: 'e' }) };
  const reg = { active: {}, pushManager: { getSubscription: async () => sub } };
  const window = { PushManager: 1, Notification: 1, addEventListener() {} };
  const navigator = { serviceWorker: {
    register: async (url, o) => { calls.push(['register', url, o?.scope]); return reg; },
    getRegistration: async (scope) => { calls.push(['get', scope]); return reg; },
  } };
  vm.runInNewContext(file('push.js'), { window, navigator, Notification: { permission: 'granted', requestPermission: async () => 'granted' }, btoa, Uint8Array });
  await window.companyPush.subscribe('AQ');
  assert.equal(await window.companyPush.state(), 'on');
  assert.deepEqual(calls, [['register', 'sw.js', 'push/'], ['get', 'push/']]);
});

test('a tap: the open window is told where to go, and without one the app opens there', async () => {
  const on = {}, opened = [], told = [];
  let windows = [];
  const self = {
    location: { href: 'https://hive.example/sw.js' }, registration: { scope: 'https://hive.example/push/' }, addEventListener: (n, f) => { on[n] = f; },
    clients: { matchAll: async (o) => (o.includeUncontrolled ? windows : []), openWindow: async (u) => opened.push(u) },
  };
  vm.runInNewContext(file('sw.js'), { self, URL });
  const tap = async () => { let p; on.notificationclick({ notification: { close() {}, data: { url: '/?chat=eli' } }, waitUntil: (x) => { p = x; } }); await p; };
  await tap();
  assert.deepEqual(opened, ['https://hive.example/?chat=eli']);
  windows = [{ postMessage: (m) => told.push(m.companyPush), focus: async () => {} }];
  await tap();
  assert.deepEqual(told, ['?chat=eli']);
  assert.equal(opened.length, 1);
});

test('a notification closes when what it is about no longer waits, not when the window comes forward', async () => {
  const on = {}, closed = [];
  const shown = ['chat-eli', 'inbox-7'].map((tag) => ({ tag, close: () => closed.push(tag) }));
  const window = { PushManager: 1, Notification: 1, addEventListener: (n, f) => { on[n] = f; } };
  const navigator = { serviceWorker: { getRegistration: async () => ({ getNotifications: async () => shown }) } };
  vm.runInNewContext(file('push.js'), { window, navigator, Notification: { permission: 'granted' }, btoa, Uint8Array });
  await on.focus();
  assert.deepEqual(closed, []);
  await window.companyPush.keep('["chat-eli"]');
  assert.deepEqual(closed, ['inbox-7']);
});
