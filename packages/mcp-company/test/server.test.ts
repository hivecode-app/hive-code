import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LineSplitter } from '@company/shared';
import type { WalEntry } from '@company/shared';
import { languageProblem, TOOL_BY_NAME } from '../src/tools.ts';

const SERVER = new URL('../src/server.ts', import.meta.url).pathname;

interface Rpc { id?: number; result?: any; error?: { code: number; message: string } }

// A company whose owner reads Hebrew (owner_language: he), as ours: the language guard sends English back.
const HE_HOME = mkdtempSync(join(tmpdir(), 'mcp-home-'));
mkdirSync(join(HE_HOME, 'company'));
writeFileSync(join(HE_HOME, 'company', 'org.yaml'), 'version: 1\nowner: owner\nowner_language: he\n');

class Client {
  readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private waiters = new Map<number, (m: Rpc) => void>();
  stdoutLines: string[] = [];
  stderr = '';
  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), COMPANY_HOME: HE_HOME, ...env } });
    const split = new LineSplitter((l) => {
      this.stdoutLines.push(l);
      const m = JSON.parse(l) as Rpc;
      if (typeof m.id === 'number') this.waiters.get(m.id)?.(m);
    });
    this.child.stdout.on('data', (c: Buffer) => split.push(c));
    this.child.stderr.on('data', (c: Buffer) => { this.stderr += c; });
  }
  send(obj: unknown): void { this.child.stdin.write(JSON.stringify(obj) + '\n'); }
  raw(line: string): void { this.child.stdin.write(line + '\n'); }
  call(method: string, params?: unknown): Promise<Rpc> {
    const id = this.nextId++;
    const p = new Promise<Rpc>((r) => this.waiters.set(id, r));
    this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    return p;
  }
  close(): Promise<number | null> {
    return new Promise((r) => { this.child.on('close', (code) => r(code)); this.child.stdin.end(); });
  }
}

// No wait here has a deadline of its own (task 2292): on a loaded machine a step takes longer. HANG_MS only turns a wait
// that will never end into a failure that says what it waited for.
const HANG_MS = 60_000;
async function until(cond: () => boolean, what: string): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > HANG_MS) throw new Error(`never happened: ${what} (${HANG_MS / 1000}s)`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function walLines(root: string, shift: string, file: string): unknown[] {
  try {
    return readFileSync(join(root, 'shifts', shift, 'wal', file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

test('handshake, tools/list, write tools queue to WAL while hq is down', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-srv-'));
  const c = new Client({
    COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'yoav-3', COMPANY_IDENTITY: 'yoav', COMPANY_SESSION_ID: 'sess-1',
    COMPANY_HQ_URL: 'http://127.0.0.1:1', // nothing listens: every send fails
    COMPANY_REPO: root,
  });
  try {
    const init = await c.call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    const future = await c.call('initialize', { protocolVersion: '2099-01-01', capabilities: {} });
    assert.equal(future.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.equal(init.result.serverInfo.name, 'company');
    c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const list = await c.call('tools/list');
    const names = list.result.tools.map((t: { name: string }) => t.name).sort();
    assert.deepEqual(names, ['ask', 'close_team', 'compose_home', 'handoff', 'open_team', 'open_ticket', 'recall', 'release', 'remember', 'request_access', 'request_go', 'reserve', 'resources', 'show', 'status', 'suspend_team', 'tell', 'withdraw_ask', 'withdraw_go']);
    for (const t of list.result.tools) assert.equal(t.inputSchema.type, 'object');

    const tell = await c.call('tools/call', { name: 'tell', arguments: { to: 'dana', body: 'שלום', urgency: 'now' } });
    assert.equal(tell.result.isError, undefined);
    const q = JSON.parse(tell.result.content[0].text) as { queued: boolean; id: string };
    assert.equal(q.queued, true);
    assert.match(q.id, /^yoav-3:/);
    const [e] = walLines(root, 'yoav-3', 'wal.ndjson') as WalEntry[];
    assert.equal(e!.id, q.id);
    assert.equal(e!.op, 'tell');
    assert.equal(e!.identity, 'yoav');
    assert.equal(e!.sessionId, 'sess-1');
    assert.deepEqual(e!.args, { to: 'dana', body: 'שלום', urgency: 'now' });

    // Hebrew everywhere (#51): English text or titles are sent back for a rewrite, never queued.
    const en = await c.call('tools/call', { name: 'tell', arguments: { to: 'yoav', body: 'Done. The PR is merged and the deploy went fine, see the link.' } });
    assert.equal(en.result.isError, true);
    assert.match(en.result.content[0].text, /must be in Hebrew/);
    const enTitle = await c.call('tools/call', { name: 'open_team', arguments: { name: 'Tab handoff into hq', purpose: 'להעביר את ה-handoff של הטאב ל-hq' } });
    assert.equal(enTitle.result.isError, true);
    assert.equal(walLines(root, 'yoav-3', 'wal.ndjson').length, 1, 'none of them reached the WAL');
    assert.equal(languageProblem(TOOL_BY_NAME.get('open_ticket')!, { repo: 'a/b', title: 'Fix login flow', body: 'Steps to reproduce.' }, 'he'), null, 'an issue is GitHub, so English');
    const open = TOOL_BY_NAME.get('open_team')!;
    assert.equal(languageProblem(open, { name: 'העברת ה-handoff של הטאב ל-hq', purpose: 'PR עם `company-ci` ירוק' }, 'he'), null);
    // compose_home: blocks are objects, and the words in them are his too.
    const home = TOOL_BY_NAME.get('compose_home')!;
    assert.equal(languageProblem(home, { blocks: [{ type: 'headline', text: 'בוקר שקט' }, { type: 'since', items: ['התמונות עולות'] }] }, 'he'), null);
    assert.match(languageProblem(home, { blocks: [{ type: 'since', items: ['Images upload from the phone now'] }] }, 'he') ?? '', /blocks\[0\]/);
    assert.match(languageProblem(home, { blocks: [{ type: 'since', items: [{ text: 'Images upload from the phone now', task: 3 }] }] }, 'he') ?? '', /blocks\[0\]/);
    assert.equal(languageProblem(home, { blocks: [{ type: 'since', items: [{ text: 'התמונות עולות', task: 3 }] }] }, 'he'), null);
    // An English-speaking owner (owner_language: en): the same guard turns around, and Hebrew goes back for a rewrite.
    const tellDef = TOOL_BY_NAME.get('tell')!;
    assert.match(languageProblem(tellDef, { to: 'owner', body: 'השינוי מוזג והפריסה עברה, הקישור למטה' }, 'en') ?? '', /must be in English/);
    assert.equal(languageProblem(tellDef, { to: 'owner', body: 'Merged, and the deploy went fine. The link is below.' }, 'en'), null);
    assert.match(languageProblem(open, { name: 'העברת הטאב לשרת', purpose: 'Move the tab' }, 'en') ?? '', /open_team\.name/);
    // The fixed answers hq parses stay Hebrew in any company: the manager of an English company can still answer them.
    for (const body of ['החלטתי במקומך: לטפל', 'החלטתי במקומך: לא עכשיו', 'החלטתי במקומך: ship it tonight, because the fix is small'])
      assert.equal(languageProblem(tellDef, { to: 'hq', body }, 'en'), null, body);
    const notObjects = await c.call('tools/call', { name: 'compose_home', arguments: { blocks: ['headline'] } });
    assert.match(notObjects.result.content[0].text, /array of objects/);

    const bad = await c.call('tools/call', { name: 'remember', arguments: { scope: 'galaxy', kind: 'fact', text: 'x' } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /scope must be one of/);

    const missing = await c.call('tools/call', { name: 'ask', arguments: {} });
    assert.equal(missing.result.isError, true);
    // The first line in his words is required on everything he answers (ask, request_go).
    const noHeadline = await c.call('tools/call', { name: 'request_go', arguments: { what: 'פריסה של hq' } });
    assert.notEqual(noHeadline.result.isError, true);
    assert.match(noHeadline.result.content[0].text, /queued/);
    const enHeadline = await c.call('tools/call', { name: 'ask', arguments: { headline: 'Deploy the bots', question: 'להעביר?' } });
    assert.equal(enHeadline.result.isError, true);

    const unknownTool = await c.call('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknownTool.error?.code, -32602);
    const unknown = await c.call('resources/list');
    assert.equal(unknown.error?.code, -32601);
    assert.deepEqual((await c.call('ping')).result, {});

    // recall with hq down: local fallback, marked partial.
    const rec = await c.call('tools/call', { name: 'recall', arguments: { query: 'zzzz-nothing' } });
    const rr = JSON.parse(rec.result.content[0].text) as { partial: boolean; items: unknown[] };
    assert.equal(rr.partial, true);
    const recQs = await c.call('tools/call', { name: 'recall', arguments: { queries: ['ביטוח', 'insurance'] } });
    assert.equal(recQs.result.isError, undefined);
    const recNone = await c.call('tools/call', { name: 'recall', arguments: {} });
    assert.equal(recNone.result.isError, true);

    const before = c.stdoutLines.length;
    c.raw('{not json');
    await until(() => c.stdoutLines.length > before, 'an answer to the bad line');
    const parseErr = JSON.parse(c.stdoutLines.at(-1)!) as Rpc & { id: null };
    assert.equal(parseErr.error?.code, -32700);
    assert.equal(parseErr.id, null);

    for (const l of c.stdoutLines) assert.equal((JSON.parse(l) as { jsonrpc: string }).jsonrpc, '2.0');
  } finally {
    assert.equal(await c.close(), 0);
  }
  // Still pending after exit: survives for the next server instance.
  assert.equal(walLines(root, 'yoav-3', 'wal.ndjson').length, 2);
  assert.deepEqual(walLines(root, 'yoav-3', 'acks.ndjson'), []);
});

test('restarted server re-sends pending WAL entries to hq over the unix socket', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-srv-'));
  const shift = 'rotem-1';
  const base = { COMPANY_STATE_DIR: root, COMPANY_SHIFT: shift, COMPANY_IDENTITY: 'rotem' };

  // 1st instance: hq is down (no socket), one write is queued.
  const c1 = new Client(base);
  const r1 = await c1.call('tools/call', { name: 'handoff', arguments: { state: 'באמצע', next: ['לסיים'] } });
  const id1 = (JSON.parse(r1.result.content[0].text) as { id: string }).id;
  await c1.close();

  // hq comes up on <stateRoot>/hq.sock.
  const received: WalEntry[] = [];
  const hq = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.url === '/v1/ops') {
        const e = JSON.parse(body) as WalEntry;
        received.push(e);
        res.writeHead(200).end(JSON.stringify({ ok: true, id: e.id }));
      } else {
        res.writeHead(200).end(JSON.stringify({ items: [{ ref: 'dir-1', scope: 'company', text: 'from hq' }] }));
      }
    });
  });
  await new Promise<void>((r) => hq.listen(join(root, 'hq.sock'), r));
  try {
    const repo = mkdtempSync(join(tmpdir(), 'mcp-repo-'));
    mkdirSync(join(repo, 'memory'));
    writeFileSync(join(repo, 'memory/x.md'), 'x');
    const c2 = new Client({ ...base, COMPANY_REPO: repo });
    const r2 = await c2.call('tools/call', { name: 'status', arguments: { state: 'working' } });
    const id2 = (JSON.parse(r2.result.content[0].text) as { id: string }).id;
    const rec = await c2.call('tools/call', { name: 'recall', arguments: { query: 'x' } });
    assert.equal((JSON.parse(rec.result.content[0].text) as { items: Array<{ text: string }> }).items[0]!.text, 'from hq');
    await until(() => received.length >= 2, 'both ops at hq');
    await c2.close();
    assert.deepEqual(received.map((e) => e.id), [id1, id2]);
    assert.equal(received[0]!.op, 'handoff');
    // all settled -> compacted
    assert.deepEqual(walLines(root, shift, 'wal.ndjson'), []);
  } finally { hq.close(); }
});

test('open_team answers with hq\'s verdict: a rejection comes back as a tool error with the reason (#69)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-srv-'));
  const hq = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const e = JSON.parse(body) as WalEntry;
      if (e.args.project === 'sleepy') {
        res.writeHead(400).end(JSON.stringify({ ok: false, error: 'open_team: project sleepy is dormant', reason: 'הפרויקט `sleepy` רדום' }));
      } else {
        res.writeHead(200).end(JSON.stringify({ ok: true, id: e.id, ref: 'task-9', result: { task: 9, state: 'queued' } }));
      }
    });
  });
  await new Promise<void>((r) => hq.listen(join(root, 'hq.sock'), r));
  const c = new Client({ COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'yoav-4', COMPANY_IDENTITY: 'yoav', COMPANY_REPO: root });
  try {
    const no = await c.call('tools/call', { name: 'open_team', arguments: { name: 'משימה', purpose: 'לבדוק', project: 'sleepy' } });
    assert.equal(no.result.isError, true);
    assert.match(no.result.content[0].text, /^`open_team` נדחה ב-hq: הפרויקט `sleepy` רדום$/);
    const yes = await c.call('tools/call', { name: 'open_team', arguments: { name: 'משימה', purpose: 'לבדוק', project: 'agent-company' } });
    assert.equal(yes.result.isError, undefined);
    const ack = JSON.parse(yes.result.content[0].text) as { ok: boolean; ref: string; result: { task: number } };
    assert.equal(ack.ok, true);
    assert.equal(ack.ref, 'task-9');
    assert.equal(ack.result.task, 9);
    await c.close();
  } finally { hq.close(); }
});

test('recall reads memory from COMPANY_HOME, not from COMPANY_REPO (the engine checkout)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-srv-'));
  const mk = (name: string, text: string) => {
    const d = mkdtempSync(join(tmpdir(), `mcp-${name}-`));
    mkdirSync(join(d, 'memory', 'company'), { recursive: true });
    writeFileSync(join(d, 'memory', 'company', 'where.md'), `---\nname: where\ndescription: where memory lives\n---\n${text}\n`);
    return d;
  };
  const home = mk('home', 'okapifact from the company home');
  const engine = mk('engine', 'okapifact from the engine repo');
  const c = new Client({ COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'eli-1', COMPANY_IDENTITY: 'eli', COMPANY_HQ_URL: 'http://127.0.0.1:1',
    COMPANY_REPO: engine, COMPANY_HOME: home });
  try {
    const rec = await c.call('tools/call', { name: 'recall', arguments: { query: 'okapifact' } });
    const items = (JSON.parse(rec.result.content[0].text) as { items: Array<{ text: string }> }).items;
    assert.ok(items.length > 0);
    assert.ok(items.every((i) => !i.text.includes('engine repo')), JSON.stringify(items));
    assert.ok(items[0]!.text.includes('company home'));
  } finally { await c.close(); }
});

test('request_access goes to hq /v1/access with the shift, and its answer is the tool result; hq down is an error, not a queued op', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-acc-'));
  const seen: any[] = [];
  const hq = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', () => {
      seen.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      const body = seen.at(-1).body;
      res.writeHead(body.shift === 'x-1' ? 200 : 403, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body.shift === 'x-1' ? { status: 'done', request: 'acc-1', output: 'pods', exit_code: 0, message: 'הסתיים' } : { ok: false, error: 'no live shift' }));
    });
  });
  await new Promise<void>((r) => hq.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(hq.address() as { port: number }).port}`;
  const env = (shift: string) => ({ COMPANY_STATE_DIR: root, COMPANY_SHIFT: shift, COMPANY_IDENTITY: 'lumo-t9', COMPANY_HQ_URL: url, COMPANY_REPO: root });
  const c = new Client(env('x-1'));
  try {
    await c.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const r = await c.call('tools/call', { name: 'request_access', arguments: { resource: 'kube:lumo-dev', argv: ['get', 'pods'], why: 'בודק את הפריסה' } });
    assert.equal(r.result.isError, undefined);
    assert.deepEqual(JSON.parse(r.result.content[0].text), { status: 'done', request: 'acc-1', output: 'pods', exit_code: 0, message: 'הסתיים' });
    assert.equal(seen[0].path, '/v1/access');
    assert.deepEqual(seen[0].body, { resource: 'kube:lumo-dev', argv: ['get', 'pods'], why: 'בודק את הפריסה', identity: 'lumo-t9', shift: 'x-1' });
    const cont = await c.call('tools/call', { name: 'request_access', arguments: { request: 'acc-1', wait: 5 } });
    assert.equal(cont.result.isError, undefined);
    assert.equal(seen[1].body.request, 'acc-1');
    const empty = await c.call('tools/call', { name: 'request_access', arguments: { resource: 'kube:lumo-dev' } });
    assert.equal(empty.result.isError, true);
    const en = await c.call('tools/call', { name: 'request_access', arguments: { resource: 'kube:lumo-dev', argv: ['get', 'pods'], why: 'Checking the rollout of the new image on dev please' } });
    assert.equal(en.result.isError, true);
    assert.match(en.result.content[0].text, /must be in Hebrew/);
    assert.equal(seen.length, 2, 'the last two never reached hq');
    assert.equal(walLines(root, 'x-1', 'wal.ndjson').length, 0, 'not a WAL op');
  } finally { await c.close(); }
  const d = new Client(env('y-2'));
  try {
    await d.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const denied = await d.call('tools/call', { name: 'request_access', arguments: { resource: 'kube:lumo-dev', argv: ['get', 'pods'] } });
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /no live shift/);
  } finally { await d.close(); hq.close(); }
});

test('resources: the tool is read-only, answers with hq\'s text, and says so when hq does not answer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-res-'));
  let up = true;
  const seen: string[] = [];
  const hq = createHttpServer((req, res) => {
    seen.push(String(req.url));
    res.writeHead(up ? 200 : 500, { 'content-type': 'application/json' });
    res.end(JSON.stringify(up ? { text: 'hq-host: דיסק 80%' } : { ok: false }));
    req.resume();
  });
  await new Promise<void>((r) => hq.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(hq.address() as { port: number }).port}`;
  const c = new Client({ COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'x-1', COMPANY_IDENTITY: 'lumo-t9', COMPANY_HQ_URL: url, COMPANY_REPO: root });
  try {
    await c.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const ok = await c.call('tools/call', { name: 'resources', arguments: {} });
    assert.equal(ok.result.content[0].text, 'hq-host: דיסק 80%');
    assert.deepEqual(seen, ['/v1/resources']);
    up = false;
    const bad = await c.call('tools/call', { name: 'resources', arguments: {} });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /resources נכשל/);
  } finally {
    await c.close();
    hq.close();
  }
});

test('reserve and release go to hq /v1/lease with the shift, and their answers are the tool results; they are not WAL ops', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-lease-'));
  const seen: any[] = [];
  const hq = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ path: req.url, body });
      res.writeHead(body.op === 'reserve' ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body.op === 'reserve' ? { status: 'queued', lease: 'lease-4', position: 2, message: 'אין מקום' } : { ok: false, error: 'no lease lease-4 of lumo-t9' }));
    });
  });
  await new Promise<void>((r) => hq.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(hq.address() as { port: number }).port}`;
  const c = new Client({ COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'x-1', COMPANY_IDENTITY: 'lumo-t9', COMPANY_HQ_URL: url, COMPANY_REPO: root });
  try {
    await c.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const r = await c.call('tools/call', { name: 'reserve', arguments: { class: 'build', note: 'בונה APK' } });
    assert.equal(r.result.isError, undefined);
    assert.equal(JSON.parse(r.result.content[0].text).lease, 'lease-4');
    assert.equal(seen[0].path, '/v1/lease');
    assert.deepEqual(seen[0].body, { class: 'build', note: 'בונה APK', op: 'reserve', identity: 'lumo-t9', shift: 'x-1' });
    const cont = await c.call('tools/call', { name: 'reserve', arguments: { lease: 'lease-4', wait: 5 } });
    assert.equal(cont.result.isError, undefined);
    assert.equal(seen[1].body.lease, 'lease-4');
    const empty = await c.call('tools/call', { name: 'reserve', arguments: {} });
    assert.equal(empty.result.isError, true);
    const en = await c.call('tools/call', { name: 'reserve', arguments: { class: 'build', note: 'Building the debug APK for the release candidate' } });
    assert.equal(en.result.isError, true);
    assert.match(en.result.content[0].text, /must be in Hebrew/);
    const rel = await c.call('tools/call', { name: 'release', arguments: { lease: 'lease-4' } });
    assert.equal(rel.result.isError, true);
    assert.match(rel.result.content[0].text, /no lease lease-4/);
    assert.equal(seen.length, 3, 'the empty one and the English one never reached hq');
    assert.equal(walLines(root, 'x-1', 'wal.ndjson').length, 0, 'not WAL ops');
  } finally { await c.close(); hq.close(); }
});

test('tell with files waits for hq copy acknowledgment and returns a clear rejection',async()=>{
  const root=mkdtempSync(join(tmpdir(),'mcp-files-'));
  const hq=createHttpServer((req,res)=>{req.resume();req.on('end',()=>res.writeHead(403).end(JSON.stringify({ok:false,error:'file refused',reason:'הקובץ מחוץ לתיקיית המשימה'})));});
  await new Promise<void>(r=>hq.listen(join(root,'hq.sock'),r));
  const c=new Client({COMPANY_STATE_DIR:root,COMPANY_SHIFT:'eli-files',COMPANY_IDENTITY:'eli',COMPANY_REPO:root});
  try {
    const answer=await c.call('tools/call',{name:'tell',arguments:{to:'owner',body:'הקובץ מוכן',files:['/tmp/file.pdf']}});
    assert.equal(answer.result.isError,true);assert.match(answer.result.content[0].text,/הקובץ מחוץ לתיקיית המשימה/);
  }finally{await c.close();hq.close();}
});

test('tell to a closed task worker: hq refuses it before the op is written, and the reason comes back in the same call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-reach-'));
  const ops: string[] = [];
  const hq = createHttpServer((req, res) => {
    let b = '';
    req.on('data', (c: Buffer) => { b += c; });
    req.on('end', () => {
      if (req.url === '/v1/reach') {
        const { to } = JSON.parse(b) as { to: string };
        res.writeHead(200).end(JSON.stringify(to === 'lumo-t972' ? { refused: true, reason: 'ההודעה לגיא לא נשלחה: המשימה הזו כבר נסגרה. האחראי: dana' } : { refused: false }));
        return;
      }
      ops.push((JSON.parse(b) as WalEntry).args.to as string);
      res.writeHead(200).end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => hq.listen(join(root, 'hq.sock'), r));
  const c = new Client({ COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'eli-reach', COMPANY_IDENTITY: 'eli', COMPANY_REPO: root });
  try {
    const refused = await c.call('tools/call', { name: 'tell', arguments: { to: 'lumo-t972', body: 'עוד משהו' } });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /המשימה הזו כבר נסגרה.*dana/);
    const open = await c.call('tools/call', { name: 'tell', arguments: { to: 'dana', body: 'שאלה' } });
    assert.equal(open.result.isError, undefined);
    await until(() => ops.length > 0, 'the open one written');
    assert.deepEqual(ops, ['dana'], 'only the open one was written');
  } finally { await c.close(); hq.close(); }
});
