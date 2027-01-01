import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv } from './helpers.ts';
import { ARTIFACT_LINK_TTL, ARTIFACT_TTL, HTML_VIEW_MAX_BYTES, withLinksOut } from '../src/artifacts.ts';

test('artifact app metadata is structured; version access renews independently of newer versions', async () => {
  const env = await makeEnv({ noStart: true });
  try {
    await env.hq.start({ listen: true, timers: false });
    const auth = { authorization: `Bearer ${readFileSync(join(env.cfg.stateDir, 'api-token'), 'utf8').trim()}`, 'content-type':'application/json' };
    const base = `http://127.0.0.1:${env.hq.port}`;
    const first=env.hq.artifacts.stage('eli',{html:'<p>one</p>',title:'First title'},'app-show-1'); await env.hq.artifacts.finish(first.id,first.version);
    const second=env.hq.artifacts.stage('eli',{id:first.id,html:'<p>two</p>',title:'Second title',note:'Second version'},'app-show-2'); await env.hq.artifacts.finish(second.id,second.version);
    const get=(path:string)=>fetch(base+path,{headers:auth});
    const post=(path:string,body:unknown)=>fetch(base+path,{method:'POST',headers:auth,body:JSON.stringify(body)});
    const infoResponse=await get(`/api/artifacts/${first.id}`);assert.equal(infoResponse.status,200);
    const info=(await infoResponse.json() as any).artifact;
    assert.equal(info.latest,2);assert.deepEqual(info.versions.map((v:any)=>v.version),[2,1]);
    assert.ok(!JSON.stringify(info).includes(env.cfg.stateDir),'no local paths in the DTO');
    const card=env.hq.mailbox.get(`artifact-${first.id}`)!;assert.equal(card.artifact?.latest,2);
    const opened=await (await post(`/api/artifacts/${first.id}/open`,{version:1})).json() as any;
    assert.equal(opened.version,1);assert.equal(opened.access_expires_at,env.clock.t+ARTIFACT_LINK_TTL);
    assert.match(await (await get(new URL(opened.url).pathname)).text(),/one/);
    const apps=await (await get('/api/files?kind=apps&chat=eli')).json() as any;
    assert.equal(apps.files.length,1);assert.equal(apps.files[0].artifact.latest,2);
    env.clock.advance(ARTIFACT_LINK_TTL+1);
    assert.equal((await get(new URL(opened.url).pathname)).status,403);
    const renewed=await (await post(`/api/artifacts/${first.id}/open`,{version:1})).json() as any;
    assert.match(await (await get(new URL(renewed.url).pathname)).text(),/one/);
    assert.equal((await post(`/api/artifacts/${first.id}/keep`,{keep:true})).status,200);
    assert.equal((await (await get(`/api/artifacts/${first.id}`)).json() as any).artifact.pinned,true);
  } finally { await env.cleanup(); }
});

test('removed or expired content keeps its card and cannot report a successful keep', async () => {
  const env = await makeEnv({ noStart: true });
  try {
    await env.hq.start({ listen: true, timers: false });
    const auth = { authorization: `Bearer ${readFileSync(join(env.cfg.stateDir,'api-token'),'utf8').trim()}` };
    const base=`http://127.0.0.1:${env.hq.port}`;
    const shown=env.hq.artifacts.stage('eli',{html:'<p>content</p>',title:'Remains as a card'},'removed-app');await env.hq.artifacts.finish(shown.id,shown.version);
    rmSync(env.hq.artifacts.version(shown.id,1)!.path,{recursive:true,force:true});
    assert.equal((await fetch(`${base}/api/artifacts/${shown.id}/open`,{method:'POST',headers:auth,body:'{"version":1}'})).status,410);
    env.clock.advance(ARTIFACT_TTL+1);env.hq.artifacts.sweep();
    const info=await (await fetch(`${base}/api/artifacts/${shown.id}`,{headers:auth})).json() as any;
    assert.equal(info.artifact.expired,true);assert.equal(env.hq.mailbox.get(`artifact-${shown.id}`)?.artifact?.title,'Remains as a card');
    assert.equal((await fetch(`${base}/api/artifacts/${shown.id}/keep`,{method:'POST',headers:auth,body:'{"keep":true}'})).status,410);
    assert.equal(env.hq.artifacts.get(shown.id)!.pinned,0);
  } finally { await env.cleanup(); }
});

test('an html attachment opens only on the opaque artifact origin, with network allowed and links sent out', async () => {
  const env = await makeEnv({ noStart: true });
  try {
    await env.hq.start({ listen: true, timers: false });
    const auth = { authorization: `Bearer ${readFileSync(join(env.cfg.stateDir,'api-token'),'utf8').trim()}` };
    const base=`http://127.0.0.1:${env.hq.port}`;
    const page=env.hq.uploads.save(Buffer.from('<!DOCTYPE html><html><body><a href="https://example.com">out</a><script>fetch("/api/state")</script></body></html>'),'research.html');
    const text=env.hq.uploads.save(Buffer.from('plain'),'notes.txt');
    const open=(id:string)=>fetch(`${base}/api/uploads/${id}/open`,{method:'POST',headers:auth});
    assert.equal((await open(text.id)).status,415);
    assert.equal((await fetch(`${base}/api/uploads/${page.id}/open`,{method:'POST'})).status,401);
    const opened=await (await open(page.id)).json() as any;
    const link=new URL(opened.url);
    assert.equal(link.origin,env.hq.artifacts.origin);assert.notEqual(link.origin,new URL(base).origin);
    assert.equal(opened.access_expires_at,env.clock.t+ARTIFACT_LINK_TTL);
    const served=await fetch(base+link.pathname);
    assert.equal(served.status,200);
    const csp=served.headers.get('content-security-policy')!;
    assert.match(csp,/sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox$/);
    assert.doesNotMatch(csp,/allow-same-origin|allow-top-navigation|allow-forms/);
    assert.match(csp,/default-src \* /);
    assert.match(csp,/frame-ancestors http:\/\/localhost/);
    const body=await served.text();
    assert.match(body,/^<!DOCTYPE html><script>addEventListener\('click'/);assert.match(body,/<a href="https:\/\/example.com">out<\/a>/);
    assert.equal(served.headers.get('set-cookie'),null);assert.equal(served.headers.get('access-control-allow-origin'),null);
    const original=await fetch(`${base}/api/uploads/${page.id}`,{headers:auth});
    assert.match(original.headers.get('content-disposition')!,/^attachment/,'the app origin never renders the html');
    const [token]=link.pathname.split('/').slice(3);
    assert.equal((await fetch(`${base}/uploads/${text.id}/${token}/index.html`)).status,403,'a token is bound to its upload');
    assert.equal((await fetch(base+link.pathname.replace(/.\/index\.html$/,'x/index.html'))).status,403);
    assert.equal((await fetch(base+link.pathname.replace(/index\.html$/,'other.js'))).status,403);
    const big=env.hq.uploads.save(Buffer.alloc(HTML_VIEW_MAX_BYTES+1,32),'big.html');
    assert.equal((await open(big.id)).status,413);
    const signedBig=new URL(env.hq.artifacts.openUpload(big.id).url).pathname;
    assert.equal((await fetch(base+signedBig)).status,413);
    env.clock.advance(ARTIFACT_LINK_TTL+1);
    assert.equal((await fetch(base+link.pathname)).status,403);
  } finally { await env.cleanup(); }
});

test('the link script lands after a doctype, also one behind a comment, so the page stays in standards mode', () => {
  assert.match(withLinksOut('<!-- built --><!doctype html><p>x'),/^<!-- built --><!doctype html><script>/);
  const comments='<!-- a -->\n'.repeat(40)+'<p>no doctype',started=performance.now();
  assert.match(withLinksOut(comments),/^<script>/);assert.ok(performance.now()-started<100,'leading comments stay linear');
  assert.match(withLinksOut('<p>no doctype'),/^<script>.*<\/script><p>no doctype$/);
});

test('a reader of an artifact that hangs up midway leaves no file open in hq', { skip: process.platform !== 'linux' }, async () => {
  const env = await makeEnv({ noStart: true });
  try {
    await env.hq.start({ listen: true, timers: false });
    const auth = { authorization: `Bearer ${readFileSync(join(env.cfg.stateDir, 'api-token'), 'utf8').trim()}` };
    const a = env.hq.artifacts.stage('eli', { html: '<p>one</p>', title: 'Big' }, 'cut-show-1');
    await env.hq.artifacts.finish(a.id, a.version);
    const thumb = join(env.cfg.stateDir, 'big-thumb.jpg');
    writeFileSync(thumb, Buffer.alloc(30_000_000, 7));
    env.hq.store.db.prepare('UPDATE artifacts SET thumb = ? WHERE id = ?').run(thumb, a.id);
    const open = () => readdirSync('/proc/self/fd').filter((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === thumb; } catch { return false; } }).length;
    const stop = new AbortController();
    assert.equal((await fetch(`http://127.0.0.1:${env.hq.port}/api/artifacts/${a.id}/thumb`, { headers: auth, signal: stop.signal })).status, 200);
    assert.equal(open(), 1, 'the file is being sent');
    stop.abort();
    for (let i = 0; i < 100 && open() > 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(open(), 0, 'no file left open');
  } finally { await env.cleanup(); }
});
