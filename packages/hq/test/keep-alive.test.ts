import { test } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { makeEnv } from './helpers.ts';
import { KEEP_ALIVE_MS, PROXY_IDLE_MS } from '../src/keep-alive.ts';

// Task 2363: Caddy reuses an idle connection to hq for up to 2 minutes, and Node closed it after 5 s, so a request
// could go out on a connection hq was closing (a 502 for the phone, "other side closed" for the deploy check).
// Both listeners behind Caddy keep an idle connection longer than Caddy does, and say so in Keep-Alive.
/** Status and Keep-Alive header of one GET (fetch hides Keep-Alive). */
const head = (url: string) => new Promise<{ status: number; keepAlive: unknown }>((resolve, reject) => {
  get(url, (r) => { r.resume(); r.on('end', () => resolve({ status: r.statusCode!, keepAlive: r.headers['keep-alive'] })); }).on('error', reject);
});

test('keep-alive: the API and the tab listener outlive the proxy\'s idle connection (task 2363)', async () => {
  const env = await makeEnv({ noStart: true, cfg: { tab: { listen: '127.0.0.1:0', baseUrl: 'https://tab.example', cdpUrl: 'http://127.0.0.1:1', ttlMin: 10 } } });
  try {
    // hq's own start, not the helpers' one: that one turns keep-alive off for the other tests (task 2292).
    await Object.getPrototypeOf(env.hq).start.call(env.hq, { listen: true, timers: false });
    assert.ok(KEEP_ALIVE_MS > PROXY_IDLE_MS);
    const want = `timeout=${Math.floor(KEEP_ALIVE_MS / 1000)}`;
    assert.equal((await head(`http://127.0.0.1:${env.hq.port}/health`)).keepAlive, want, 'the API');
    const tab = await head(`http://127.0.0.1:${env.hq.tabPort}/nothing`);
    assert.equal(tab.status, 404);
    assert.equal(tab.keepAlive, want, 'the tab listener');
  } finally { await env.cleanup(); }
});
