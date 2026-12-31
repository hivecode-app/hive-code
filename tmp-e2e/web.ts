// The real push.js and sw.js in the real Chrome, a real hq, real web-push through the browser's own push service.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { makeEnv } from '../packages/hq/test/helpers.ts';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (ok: boolean, s: string) => { if (!ok) bad++; console.log(`### ${ok ? 'PASS' : 'FAIL'} ${s}`); };
const { hq } = await makeEnv({ noStart: true, deps: { now: Date.now, webPush: undefined, fcm: null } });
await hq.start({ listen: true, timers: true });
const { token } = hq.auth.pair(hq.auth.createPairCode({ kind: 'hq' } as never).code, 'chrome', 'e2e');
const api = (m: string, p: string, b?: string) => fetch(`http://127.0.0.1:${hq.port}${p}`, { method: m, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: b });
hq.store.onEvent((e) => { if (e.type.startsWith('push.')) console.log('event', e.type, JSON.stringify(e.data)); });
createServer((q, r) => {
  const p = q.url!.split('?')[0];
  try { r.setHeader('content-type', p.endsWith('.js') ? 'text/javascript' : 'text/html'); r.end(p === '/' ? '<script src="push.js"></script>' : readFileSync(`packages/app/web${p}`)); } catch { r.statusCode = 404; r.end(); }
}).listen(7421);
const start = () => spawn('google-chrome', ['--no-first-run', '--no-default-browser-check', '--no-sandbox', '--remote-debugging-port=9333', '--user-data-dir=/tmp/chrome-e2e', 'http://localhost:7421/'], { stdio: 'ignore' });
start();
let ws!: WebSocket, id = 0; const pend = new Map<number, (v: any) => void>();
async function connect() {
  for (let i = 0; i < 40; i++) { try {
    const v = await (await fetch('http://127.0.0.1:9333/json/version')).json() as any;
    ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; }); ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); pend.get(d.id)?.(d); }; return;
  } catch { await sleep(500); } }
}
const cdp = (method: string, params = {}, sessionId?: string) => new Promise<any>((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
await connect();
await cdp('Browser.grantPermissions', { origin: 'http://localhost:7421', permissions: ['notifications'] });
const attach = async () => { const t = (await cdp('Target.getTargets')).result.targetInfos.find((x: any) => x.type === 'page' && x.url.includes('7421')); return (await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId; };
let s = await attach();
const ev = async (expression: string) => { const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, s); if (r.result?.exceptionDetails) console.log(JSON.stringify(r.result.exceptionDetails.exception?.description)); return r.result?.result?.value; };
await sleep(1500);
const vapid = await (await api('GET', '/api/push/vapid')).json() as any;
check(await ev('companyPush.state()') === 'off', 'off at first');
const sub = await ev(`companyPush.subscribe(${JSON.stringify(vapid.publicKey)})`);
check(!!sub, `subscribed: ${String(sub).slice(0, 60)}`);
check((await api('POST', '/api/push/subscribe', sub)).status === 200, 'hq took it');
check(await ev('companyPush.state()') === 'on', 'on');
const list = `navigator.serviceWorker.getRegistration().then(r=>r.getNotifications()).then(a=>JSON.stringify(a.map(n=>[n.title,n.body,n.data.url])))`;
const until = async (f: () => Promise<boolean>) => { const t = Date.now(); while (Date.now() - t < 45_000) { if (await f()) return (Date.now() - t) / 1000; await sleep(500); } return null; };
hq.mailbox.tell({ msg_id: 'w1', from: 'eli', to: 'owner', body: 'secret-words', priority: 'now' });
let secs = await until(async () => String(await ev(list)).includes('chat=eli'));
const shown = String(await ev(list));
check(secs != null && !shown.includes('secret-words'), `page open: shown after ${secs}s, without the text: ${shown}`);
// The page closed, the browser running.
await cdp('Target.createTarget', { url: 'about:blank' });
const page = (await cdp('Target.getTargets')).result.targetInfos.find((x: any) => x.url.includes('7421') && x.type === 'page');
await cdp('Target.closeTarget', { targetId: page.targetId }); await sleep(1500);
hq.mailbox.tell({ msg_id: 'w2', from: 'rotem', to: 'owner', body: 'secret-words', priority: 'now' }); await sleep(8000);
await cdp('Target.createTarget', { url: 'http://localhost:7421/x.html', background: true }); await sleep(100);
await cdp('Target.createTarget', { url: 'http://localhost:7421/sw.js' }); await sleep(1500);
s = await attach();
check(String(await ev(list)).includes('chat=rotem'), `page closed: ${await ev(list)}`);
check((await api('DELETE', '/api/push/subscribe')).status === 200, 'off at hq');
console.log(bad ? 'FAILED' : 'ALL PASSED'); process.exit(bad ? 1 : 0);
