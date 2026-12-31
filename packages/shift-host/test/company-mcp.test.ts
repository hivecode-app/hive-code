// The company tools answered by the host over the control channel (docs/decisions/0002, step 2).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeProcess, type ClaudeProcessHandlers } from '@company/adapter';
import { companyServer, TOOLS, type CompanyServer } from '@company/mcp-company';
import type { EngineEvent } from '@company/shared';
import { ShiftHost } from '../src/host.ts';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, '../../adapter/test/fixtures/fake-claude.mjs');
chmodSync(FAKE, 0o755);
const tmp = (): string => mkdtempSync(join(tmpdir(), 'company-mcp-'));

const cleanup: Array<() => unknown> = [];
after(async () => { for (const f of cleanup) await f(); });

function open(root: string, handle: (line: string) => Promise<string | null>, more: Partial<ClaudeProcessHandlers> = {}, env: Record<string, string> = {}) {
  const events: EngineEvent[] = [];
  const p = new ClaudeProcess({ identity: 't', shift: 'm-1', sessionId: 'S1', resume: false, cwd: root, settingsFile: '', stateRoot: root, claudeBin: FAKE, env },
    { onEvent: (e) => events.push(e), mcpServers: { company: handle }, ...more });
  cleanup.push(() => p.stop(100));
  const call = async (name: string, input: unknown = {}) => {
    const from = events.length;
    p.sendUser(`TOOL ${JSON.stringify({ name: name === 'Bash' ? name : `mcp__company__${name}`, input, ms: 1 })}`);
    for (;;) {
      const r = events.slice(from).find((e) => e.kind === 'tool_result');
      if (r?.kind === 'tool_result' && events.slice(from).some((e) => e.kind === 'result')) return { error: r.isError, text: r.preview };
      if (p.exited) throw new Error(`exited: ${p.stderrTail}`);
      await new Promise((res) => setTimeout(res, 5));
    }
  };
  return { p, events, call };
}

function server(root: string, env: Record<string, string> = {}): CompanyServer {
  const s = companyServer({ COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'm-1', COMPANY_IDENTITY: 't', COMPANY_HOME: root, COMPANY_HQ_URL: 'http://127.0.0.1:1', ...env }, () => {});
  cleanup.push(() => s.stop());
  return s;
}

/** An hq that keeps what it was sent. */
async function fakeHq() {
  const seen: Array<{ path: string; body: any }> = [];
  const srv = createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push({ path: req.url!, body: JSON.parse(b) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url === '/v1/recall' ? { items: [] } : { ok: true, text: 'machines', ref: 'r-1' }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  cleanup.push(() => { srv.closeAllConnections(); srv.close(); });
  return { seen, url: `http://127.0.0.1:${(srv.address() as { port: number }).port}` };
}

test('every company tool is offered, and a call reaches hq; next to the guard and without it', async () => {
  for (const guard of [false, true]) {
    const root = tmp(); const hq = await fakeHq();
    const s = open(root, server(root, { COMPANY_HQ_URL: hq.url }).handle, guard ? { preToolUse: async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } }) } : {});
    const r = await s.call('status', { state: 'working' });
    assert.equal(r.error, false); assert.match(r.text, /"ok":true/);
    const init = s.events.find((e) => e.kind === 'init');
    assert.deepEqual(init?.kind === 'init' && init.tools.filter((t) => t.startsWith('mcp__')).sort(), TOOLS.map((t) => `mcp__company__${t.name}`).sort());
    while (!hq.seen.length) await new Promise((res) => setTimeout(res, 5));
    assert.equal(hq.seen[0]!.path, '/v1/ops');
    assert.deepEqual([hq.seen[0]!.body.op, hq.seen[0]!.body.shift, hq.seen[0]!.body.args], ['status', 'm-1', { state: 'working' }]);
    assert.equal((await s.call('Bash', { command: 'x' })).error, guard, 'the guard still answers');
    await s.p.stop(500);
    assert.equal(s.p.exitCode, 0);
  }
});

test('a tool that throws, answers garbage or does not exist is an error of that call, and the next one works', async () => {
  const root = tmp(); const real = server(root);
  let mode = '';
  const s = open(root, (line) => {
    if (JSON.parse(line).method === 'tools/call') {
      if (mode === 'sync') throw new Error('boom');
      if (mode === 'async') return Promise.reject(new Error('later boom'));
      if (mode === 'garbage') return Promise.resolve('not json');
    }
    return real.handle(line);
  });
  for (const [m, want] of [['sync', /boom/], ['async', /later boom/], ['garbage', /JSON/]] as const) {
    mode = m;
    const r = await s.call('status', { state: 'x' });
    assert.equal(r.error, true, m); assert.match(r.text, want);
  }
  mode = '';
  assert.match((await s.call('no_such_tool')).text, /unknown tool/);
  assert.equal((await s.call('status', { state: 'x' })).error, false);
  await s.p.stop(500);
});

test('messages wait for the CLI to take the tools; one that refuses, never answers or fails to connect ends the shift', async () => {
  const root = tmp();
  for (const hooks of ['refuse', 'silent']) {
    const s = open(root, server(root).handle, { hostReadyMs: 100 }, { FAKE_CLAUDE_HOOKS: hooks });
    s.p.sendUser('hello');
    await s.p.waitExit();
    assert.equal(s.p.failureReason, 'company_tools_missing', hooks);
    assert.ok(!s.events.some((e) => e.kind === 'user_echo'), 'the line never reached it');
  }
  const broken = open(root, async () => { throw new Error('boom'); });
  broken.p.sendUser('hello');
  await broken.p.waitExit();
  assert.equal(broken.p.failureReason, 'company_tools_missing');
  assert.throws(() => broken.p.sendUser('more'), /company tools are missing/);
});

test('a stop in the middle of a company call lets the turn end, also with no guard', async () => {
  const root = tmp(); const real = server(root);
  let called = () => {}; const inCall = new Promise<void>((r) => { called = r; });
  const s = open(root, async (line) => {
    if (JSON.parse(line).method === 'tools/call') { called(); await new Promise((r) => setTimeout(r, 300)); }
    return real.handle(line);
  });
  const answer = s.call('status', { state: 'x' });
  await inCall;
  await s.p.stop(5000);
  assert.equal((await answer).error, false);
  assert.equal(s.p.exitCode, 0);
});

test('recall without hq answers from the files, and does not hold up the event loop', async () => {
  const root = tmp(); const dir = join(root, 'memory/company');
  mkdirSync(dir, { recursive: true });
  const words = Array.from({ length: 3000 }, (_, i) => `word${i}`).join(' ');
  for (let i = 0; i < 200; i++) writeFileSync(join(dir, `f${i}.md`), `# file ${i}\n${words} only${i}\n`);
  const s = server(root);
  let worst = 0; let last = performance.now();
  const beat = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
  const t = performance.now();
  const reply = JSON.parse((await s.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: { query: 'only123' } } })))!);
  const took = performance.now() - t;
  await new Promise((r) => setTimeout(r, 20));   // a beat that was held up is counted only when it runs
  clearInterval(beat);
  const out = JSON.parse(reply.result.content[0].text);
  assert.equal(out.items[0].ref, 'company/f123'); assert.equal(out.partial, true);
  assert.ok(worst < took / 3, `the loop stood still for ${Math.round(worst)} ms of ${Math.round(took)}`);
});

test('a long word in a message does not hold up the event loop', async () => {
  const s = server(tmp(), { COMPANY_HQ_URL: (await fakeHq()).url });
  const t = performance.now();
  await s.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tell', arguments: { to: 'x', body: 'a'.repeat(1_000_000) } } }));
  assert.ok(performance.now() - t < 2000, `took ${Math.round(performance.now() - t)} ms`);
});

test('shift-host --company-mcp host: no server in the mcp config, and what hq did not get goes in after a restart', async () => {
  const root = tmp(); const hq = await fakeHq();
  const args = join(root, 'args.json'); const sock = join(root, 'shifts/m-2.sock');
  writeFileSync(args, JSON.stringify({ identity: 't', shift: 'm-2', 'session-id': 'S2', cwd: root, 'state-dir': root, 'company-home': root, 'claude-bin': FAKE, 'company-mcp': 'host', 'linger-ms': '20' }));
  const run = async (url: string, msgId: string) => {
    const child = spawn(process.execPath, [join(here, '../src/cli.ts'), '--args-file', args], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, COMPANY_HQ_URL: url } });
    cleanup.push(() => child.kill('SIGKILL'));
    const gone = new Promise((r) => child.on('exit', r));
    while (!existsSync(sock)) await new Promise((r) => setTimeout(r, 20));
    const s = createConnection(sock); let got = '';
    s.write(JSON.stringify({ t: 'hello', v: 1, client: 'test', logId: null, since: 0 }) + '\n');
    s.write(JSON.stringify({ t: 'send', id: 'c1', msgId, text: `TOOL {"name":"mcp__company__status","input":{"state":"${msgId}"}}`, priority: 'next' }) + '\n');
    await new Promise<void>((r) => { s.on('data', (d) => { got += d; if (got.split('"kind":"result"').length > (msgId === 'one' ? 1 : 2)) r(); }); });
    return { got, stop: async () => { s.destroy(); child.kill('SIGTERM'); assert.equal(await gone, 0); } };
  };
  const a = await run('http://127.0.0.1:1', 'one');
  assert.match(a.got, /queued/);
  assert.equal(JSON.parse(readFileSync(join(root, 'shifts/m-2/mcp.json'), 'utf8')).mcpServers.company, undefined);
  await a.stop();
  const b = await run(hq.url, 'two');
  while (hq.seen.length < 2) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(hq.seen.map((x) => x.body.args.state), ['one', 'two'], 'in order, once each');
  await b.stop();
});

test('the host closes the company server before it exits; one that cannot open ends the shift, and the log says why', async () => {
  const host = async (openCompany: () => CompanyServer) => {
    const root = tmp(); const order: string[] = [];
    let exited = (_: number) => {}; const gone = new Promise<number>((r) => { exited = r; });
    const h = new ShiftHost({ spec: { identity: 't', shift: 'm-3', sessionId: 'S3', resume: false, cwd: root, settingsFile: '', stateRoot: root, claudeBin: FAKE },
      openCompany: () => { const c = openCompany(); return { ...c, stop: async () => { await c.stop(); order.push('stop'); } }; }, lingerMs: 20, onExit: (c) => { order.push('exit'); exited(c); } });
    await h.start();
    cleanup.push(() => h.stop(100));
    return { h, root, order, gone };
  };
  const ok = await host(() => server(tmp()));
  await ok.h.stop(500);
  assert.equal(await ok.gone, 0);
  assert.deepEqual(ok.order, ['stop', 'exit']);

  const bad = await host(() => { throw new Error('no room for the WAL'); });
  const s = createConnection(join(bad.root, 'shifts/m-3.sock'));
  s.on('error', () => {}); s.resume();
  s.write(JSON.stringify({ t: 'hello', v: 1, client: 'test', logId: null, since: 0 }) + '\n');
  s.write(JSON.stringify({ t: 'send', id: 'c1', msgId: 'one', text: 'hello', priority: 'next' }) + '\n');
  assert.equal(await bad.gone, 76);
  s.destroy();
  const exit = readFileSync(join(bad.root, 'shifts/m-3.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((f) => f.state === 'exited');
  assert.equal(exit.error, 'company_tools_missing');
  assert.match(exit.note, /no room for the WAL/);
});
