import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { req } from './verify-req.mjs';

async function server(handler) {
  const s = createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { s, url: `http://127.0.0.1:${s.address().port}` };
}

test('an answer is returned as is, nothing printed', async (t) => {
  const { s, url } = await server((_q, r) => r.end('ok'));
  t.after(() => s.close());
  const lines = [];
  const r = await req(`${url}/api/app/latest`, {}, (l) => lines.push(l));
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'ok');
  assert.deepEqual(lines, []);
});

test('refused: status 0, and the line says ECONNREFUSED and how long it took (task 2309)', async () => {
  const { s, url } = await server(() => {});
  await new Promise((r) => s.close(r));
  const lines = [];
  const r = await req(`${url}/api/app/latest`, { headers: { authorization: 'Bearer x' } }, (l) => lines.push(l));
  assert.equal(r.status, 0);
  assert.match(r.reason, /^TypeError: ECONNREFUSED .*, אחרי \d+ ms$/);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^ {2}GET http:\/\/127\.0\.0\.1:\d+\/api\/app\/latest לא נענה: TypeError: ECONNREFUSED/);
});

test('reset: the connection dropped without an answer says so, not a bare 0', async (t) => {
  const { s, url } = await server((q) => q.socket.destroy());
  t.after(() => s.close());
  const lines = [];
  const r = await req(`${url}/x`, { method: 'POST', body: '{}' }, (l) => lines.push(l));
  assert.equal(r.status, 0);
  assert.match(lines[0], /^ {2}POST .* לא נענה: TypeError: (UND_ERR_SOCKET|ECONNRESET) /);
});

test('no answer in time: the timeout is named, with the wait', async (t) => {
  const { s, url } = await server(() => {});
  t.after(() => { s.closeAllConnections(); s.close(); });
  const lines = [];
  const r = await req(`${url}/slow`, { signal: AbortSignal.timeout(200) }, (l) => lines.push(l));
  assert.equal(r.status, 0);
  assert.match(r.reason, /^TimeoutError: .*, אחרי \d+ ms$/);
  assert.equal(lines.length, 1);
});

// Task 2363: the server closes an idle connection while verify-prod blocks the event loop (apksigner, the APK's
// sha256), so fetch's timer never dropped it, and the next request goes out on it just as the close arrives. Reproduced
// end to end against a Node server in another process (keepAliveTimeout 5 s, a 6 s block): "UND_ERR_SOCKET other side
// closed, אחרי 4 ms", as in last-verify.txt. When the two cross on the wire is luck, so here the server plays the
// crossing on purpose: the second request on a connection is dropped unanswered, a new connection is answered.
async function crossingServer(t) {
  const { s, url } = await server((q, r) => {
    q.socket.served = (q.socket.served ?? 0) + 1;
    if (q.socket.served > 1) return q.socket.destroy();
    r.end('ok');
  });
  t.after(() => { s.closeAllConnections(); s.close(); });
  return url;
}
/** One answered request, and a moment for fetch to put its connection back in the pool for the next one. */
async function warm(url) {
  await (await req(url)).text();
  await new Promise((r) => setTimeout(r, 20));
}

test('a GET on a connection the server already closed is sent again on a new one, and answers (task 2363)', async (t) => {
  const url = await crossingServer(t);
  await warm(`${url}/api/devices/x/revoke`);
  const lines = [];
  const r = await req(`${url}/api/app/latest`, {}, (l) => lines.push(l));
  assert.equal(r.status, 200, lines.join('\n'));
  assert.equal(await r.text(), 'ok');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^ {2}GET .*\/api\/app\/latest: החיבור נסגר לפני תשובה \(TypeError: (UND_ERR_SOCKET|ECONNRESET|EPIPE) .*\), ניסיון שני בחיבור חדש$/);
});

test('a POST on a closed connection is not sent twice: status 0 with the reason', async (t) => {
  const url = await crossingServer(t);
  await warm(`${url}/a`);
  const lines = [];
  const r = await req(`${url}/api/auth/pair`, { method: 'POST', body: '{}' }, (l) => lines.push(l));
  assert.equal(r.status, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^ {2}POST .* לא נענה: TypeError: (UND_ERR_SOCKET|ECONNRESET|EPIPE) /);
});

test('a GET whose second try fails too: status 0 with the second reason, two lines, no third try', async (t) => {
  let served = 0;
  const { s, url } = await server((q) => { served++; q.socket.destroy(); });
  t.after(() => { s.closeAllConnections(); s.close(); });
  const lines = [];
  const r = await req(`${url}/api/app/latest`, {}, (l) => lines.push(l));
  assert.equal(r.status, 0);
  assert.equal(served, 2);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /ניסיון שני בחיבור חדש$/);
  assert.match(lines[1], /^ {2}GET .* לא נענה: TypeError: (UND_ERR_SOCKET|ECONNRESET|EPIPE) /);
  assert.equal(lines[1].endsWith(r.reason), true);
});
