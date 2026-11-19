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
