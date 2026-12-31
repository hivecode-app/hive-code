// What came of a worker's action comes back in the call itself (op-notes.ts, mcp-company wal.ts): the real client over the real
// socket. A message goes only when no call waits for it.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineEvent, WalEntry } from '@company/shared';
import { companyServer } from '../../mcp-company/src/embed.ts';
import { HqTimeoutError, postJson } from '../../mcp-company/src/hq-client.ts';
import { createServer } from '../../mcp-company/src/rpc.ts';
import { Wal } from '../../mcp-company/src/wal.ts';
import { startIngestSocket } from '../src/ingest.ts';
import { ensureRuntimeIdentity } from '../src/org.ts';
import { charter, makeEnv, repo, until, type TestEnv } from './helpers.ts';

// The WAL's timers do not keep a process alive; a shift has its own.
const alive = setInterval(() => {}, 1000);
after(() => clearInterval(alive));

const TURN = { kind: 'result', subtype: 'success', isError: false, durationMs: 5_000, usage: {
  input_tokens: 10, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 70_000, output_tokens: 50,
  iterations: [{ input_tokens: 2, output_tokens: 50, cache_read_input_tokens: 78_948, cache_creation_input_tokens: 1000, type: 'message' }],
} } as unknown as EngineEvent;

interface Reply { error: boolean; text: string; body: { ok?: boolean; queued?: boolean; id: string; ref?: string; note?: string; notes?: string[]; result?: Record<string, unknown> } }
type Handle = (line: string) => Promise<string | null>;
const caller = (handle: Handle) => async (name: string, args: Record<string, unknown>): Promise<Reply> => {
  const r = (JSON.parse((await handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })))!) as
    { result: { isError?: boolean; content: { text: string }[] } }).result;
  const text = r.content[0]!.text;
  return { error: r.isError === true, text, body: (text.startsWith('{') ? JSON.parse(text) : {}) as Reply['body'] };
};
const from = (env: TestEnv, id: string) => env.hq.store.db.prepare(`SELECT id, body FROM messages WHERE from_identity = 'hq' AND substr(id, 1, length(?)) = ?`).all(id, id) as { id: string; body: string }[];
const fromHq = (env: TestEnv, to: string) => env.hq.store.db.prepare(`SELECT id, body FROM messages WHERE from_identity = 'hq' AND to_identity = ?`).all(to) as { id: string; body: string }[];

/** The worker's side: the server a shift runs, on the socket of this hq. */
async function client(env: TestEnv, identity: string, o: { up?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'op-reply-'));
  const up = () => startIngestSocket(env.hq.ingest, join(root, 'hq.sock'));
  let srv = o.up === false ? null : await up();
  const c = companyServer({ COMPANY_STATE_DIR: root, COMPANY_SHIFT: `${identity}-1`, COMPANY_IDENTITY: identity, COMPANY_HOME: env.hq.cfg.companyHome }, () => {});
  return { call: caller(c.handle), pending: c.pending, up: async () => { srv = await up(); },
    close: async () => { await c.stop(); await new Promise<void>((r) => { if (srv) { srv.close(() => r()); srv.closeAllConnections(); } else r(); }); rmSync(root, { recursive: true, force: true }); } };
}

test('a refused action answers in the call with the reason, and no message is sent', async () => {
  const env = await makeEnv();
  const c = await client(env, 'eli');
  try {
    for (const [name, args, why] of [
      ['tell', { to: 'יואב', body: 'שלום' }, /אין identity כזה/],
      ['close_team', { team: 't999' }, /אין משימה כזו/],
      ['remember', { scope: 'company', kind: 'fact', text: 'x', file: '../x.md' }, /`file` צריך להיות/],
      ['tell', { to: 'yoav', body: 'קובץ', files: ['/etc/passwd'] }, /הקובץ לא צורף/],
    ] as const) {
      const r = await c.call(name, args);
      assert.equal(r.error, true, name);
      assert.match(r.text, why);
    }
    assert.deepEqual(fromHq(env, 'eli'), []);
    assert.equal(env.hq.store.eventsAfter(0, 5000).filter((e) => e.type === 'op.rejected').length, 4, 'the board still sees them');
    const good = await c.call('tell', { to: 'yoav', body: 'שלום' });
    assert.deepEqual([good.body.ok, good.body.ref], [true, good.body.id]);
  } finally { await c.close(); await env.cleanup(); }
});

test('an estimate or a wake that was not recorded: the action went through, and the reason is in its answer', async () => {
  const env = await makeEnv();
  const c = await client(env, 'eli');
  try {
    const t = await c.call('tell', { to: 'yoav', body: 'בעוד שעה', eta_min: 60 });
    assert.equal(t.error, false);
    assert.match(t.body.notes![0]!, /eta_kind/);
    assert.ok(env.hq.mailbox.get(t.body.id), 'the message itself went out');
    assert.match((await c.call('status', { state: 'working', wake_at: '99:99', wake_reason: 'בדיקה' })).body.notes![0]!, /ההשכמה לא נקבעה/);
    assert.deepEqual(fromHq(env, 'eli'), []);
  } finally { await c.close(); await env.cleanup(); }
});

test('hq is down: the worker hears it is kept, and it is done once when hq is back; a refusal is a message then', async () => {
  const env = await makeEnv();
  const c = await client(env, 'eli', { up: false });
  try {
    const t = performance.now();
    const [good, bad] = await Promise.all([c.call('tell', { to: 'yoav', body: 'שלום' }), c.call('tell', { to: 'יואב', body: 'שלום' })]);
    assert.ok(performance.now() - t < 4000, 'a stop of the shift gives a turn 5 seconds: a dead hq may not take them');
    for (const r of [good, bad]) { assert.deepEqual([r.error, r.body.queued], [false, true]); assert.match(r.body.note!, /do not send it again/); }
    await c.up();
    await until(() => c.pending() === 0, 40_000, 'delivered');
    assert.equal((env.hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE from_identity = 'eli' AND to_identity = 'yoav'`).get() as { n: number }).n, 1);
    assert.deepEqual(fromHq(env, 'eli').map((m) => m.id), [`${bad!.body.id}-rejected`]);
  } finally { await c.close(); await env.cleanup(); }
});

test('the call gave up while hq was answering: what the reply had goes as one message, and the action is done once', async () => {
  const env = await makeEnv();
  const dir = mkdtempSync(join(tmpdir(), 'op-late-'));
  const srv = await startIngestSocket(env.hq.ingest, join(dir, 'hq.sock'));
  const sent: (boolean | undefined)[] = [];
  let hold = Promise.resolve(), lose = false;
  const wal = new Wal({ dir, sleep: () => new Promise((r) => { setTimeout(r, 5); }), transport: async (e: WalEntry) => {
    sent.push(e.listening);
    const r = await postJson({ socketPath: join(dir, 'hq.sock') }, '/v1/ops', e, 10_000);
    await hold;
    if (lose) { lose = false; throw new Error('the connection broke'); }
    return r;
  } });
  wal.start();
  const server = (ms: number) => caller(createServer({ ctx: { identity: 'eli', shift: 'eli-1', sessionId: null }, append: (e) => wal.append(e),
    waitSettled: (id, t) => wal.waitSettled(id, t), syncTimeoutMs: ms, recall: async () => { throw new Error('not here'); } }).handle);
  try {
    for (const [args, suffix] of [[{ to: 'יואב', body: 'שלום' }, 'rejected'], [{ to: 'yoav', body: 'בעוד שעה', eta_min: 60 }, 'estimate-rejected']] as const) {
      sent.length = 0;
      let release = () => {};
      hold = new Promise((r) => { release = r; });
      const r = await server(300)('tell', args);
      assert.equal(r.body.queued, true);
      assert.deepEqual(from(env, r.body.id).filter((m) => m.id !== r.body.id), [], 'left to the reply');
      release();
      await until(() => wal.pending().length === 0, 5000, 'settled');
      assert.deepEqual(sent, [true, undefined]);
      assert.deepEqual(from(env, r.body.id).map((m) => m.id), [`${r.body.id}-${suffix}`]);
      assert.equal(env.hq.store.eventsAfter(0, 5000).filter((e) => e.type === 'op.rejected' && (e.data as { id: string }).id === r.body.id).length, suffix === 'rejected' ? 1 : 0);
    }
    // The reply was lost on the way while the call still waits: the same op again, one message out, and the answer in the call.
    lose = true;
    const r = await server(5000)('tell', { to: 'yoav', body: 'עוד אחת', eta_min: 60 });
    assert.match(r.body.notes![0]!, /eta_kind/);
    assert.deepEqual(from(env, r.body.id), []);
    assert.equal((env.hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE from_identity = 'eli' AND body = 'עוד אחת'`).get() as { n: number }).n, 1);
  } finally { await wal.stop(); srv.closeAllConnections(); await new Promise<void>((r) => srv.close(() => r())); rmSync(dir, { recursive: true, force: true }); await env.cleanup(); }
});

test('an attempt that timed out is not a dead hq: a file action that outlasts it still answers in the call', async () => {
  for (const [first, answered] of [[new HqTimeoutError('slow'), true], [new Error('ECONNREFUSED'), false]] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'op-slow-'));
    let n = 0;
    const wal = new Wal({ dir, sleep: async () => {}, transport: async (e) => {
      if (!n++) throw first;
      await new Promise((r) => { setTimeout(r, 1500); });
      return { status: 200, body: { ok: true, id: e.id } };
    } });
    wal.start();
    try {
      wal.append({ id: 'x', v: 1, ts: '', identity: 'eli', shift: 'eli-1', sessionId: null, op: 'show', args: {} });
      assert.equal((await wal.waitSettled('x', 30_000))?.outcome, answered ? 'ack' : undefined);
    } finally { await wal.stop(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('open_ticket does not wait for GitHub: the worker goes on, and the link comes as a message', async () => {
  let open = (_: string) => {};
  const env = await makeEnv({ deps: { ticketer: () => new Promise((r) => { open = r; }) } });
  const c = await client(env, 'eli');
  try {
    const r = await c.call('open_ticket', { repo: 'a/b', title: 'Fix it', body: 'x' });
    assert.match(String(r.body.result!.note), /comes as a message/);
    assert.deepEqual(fromHq(env, 'eli'), []);
    open('https://github.com/a/b/issues/1');
    await until(() => !!env.hq.mailbox.get(`${r.body.id}-ticket`), 5000, 'the link');
  } finally { await c.close(); await env.cleanup(); }
});

async function taskWorker() {
  const r = repo();
  const env = await makeEnv({ noStart: true, projects: { proj: charter(r.checkout) }, deps: { ghApi: async () => { throw new Error('no network'); } } });
  await env.hq.start({ listen: false, timers: false });
  const y = await client(env, 'yoav');
  const opened = await y.call('open_team', { name: 'Photos in the chat', purpose: 'Photos', project: 'proj', done_when: ['A photo shows'] });
  assert.equal(opened.error, false, opened.text);
  const id = opened.body.result!.task as number;
  await env.hq.scheduler.fill();
  await until(() => env.hq.scheduler.task(id)!.state === 'running', 5000, 'running');
  const t = env.hq.scheduler.task(id)!, c = await client(env, t.identity!);
  const state = () => env.hq.scheduler.task(id)!.state;
  return { env, id, dir: t.worktree!, worker: t.identity!, c, state, notes: () => fromHq(env, t.identity!).filter((m) => !m.id.startsWith('task-')),
    cleanup: async () => { await y.close(); await c.close(); await env.cleanup(); r.cleanup(); } };
}
const DONE = { state: 'done', summary: 'Photos upload', decisions: [], proof: [{ proven: true, how: 'checked' }] };

test('status done that cannot close: all that is missing comes back in the call, once, also after hq restarts', async () => {
  const w = await taskWorker();
  try {
    writeFileSync(join(w.dir, 'left.txt'), 'x');
    const r = await w.c.call('status', { ...DONE, proof: undefined, decisions: undefined });
    assert.equal(r.body.result!.task_done, null);
    assert.equal(r.body.notes!.length, 1);
    for (const part of [/The task was not closed/, /`\?\? left\.txt`/, /`proof` does not say about/, /Which decisions did you make/]) assert.match(r.body.notes![0]!, part);
    assert.equal(w.env.hq.ingest.resumePendingDone(), 0, 'a restart does not close it, or ask again');
    assert.equal(w.state(), 'running');
    rmSync(join(w.dir, 'left.txt'));
    // Asked for its decisions once: a second done without them closes.
    const again = await w.c.call('status', { ...DONE, decisions: undefined });
    assert.equal(again.body.notes, undefined);
    await until(() => w.state() === 'done', 5000, 'closed');
    assert.deepEqual(w.notes(), []);
  } finally { await w.cleanup(); }
});

test('status done while its GO request is open: refused in the call', async () => {
  const w = await taskWorker();
  try {
    await w.c.call('request_go', { headline: 'Release it?', what: 'details' });
    assert.match((await w.c.call('status', DONE)).body.notes![0]!, /GO request "Release it\?"/);
    assert.equal(w.state(), 'running');
    assert.deepEqual(w.notes(), []);
  } finally { await w.cleanup(); }
});

test('a done that passed and then one that is refused in the same turn: the first one does not close the task or say it again; a third one closes', async () => {
  for (const why of ['proof', 'go'] as const) {
    const w = await taskWorker();
    try {
      let endTurn = () => {};
      const turn = new Promise<void>((r) => { endTurn = r; });
      const { shifts } = w.env.hq, wait = shifts.waitTurnEnd;
      shifts.waitTurnEnd = (async () => { await turn; }) as typeof wait;
      assert.equal((await w.c.call('status', DONE)).body.notes, undefined);
      if (why === 'go') await w.c.call('request_go', { headline: 'Release it?', what: 'details' });
      assert.equal((await w.c.call('status', why === 'go' ? DONE : { ...DONE, proof: undefined })).body.notes!.length, 1);
      endTurn();
      await new Promise((r) => { setTimeout(r, 300); });
      assert.equal(w.state(), 'running');
      assert.deepEqual(w.notes(), []);
      if (why === 'proof') { await w.c.call('status', DONE); await until(() => w.state() === 'done', 5000, 'closed'); }
    } finally { await w.cleanup(); }
  }
});

test('a look that takes too long does not hold the call: the answer comes as a message after the turn, as before', async () => {
  const w = await taskWorker();
  try {
    w.env.hq.ingest.lookMs = 20;
    const look = w.env.hq.scheduler.proofAtCall;
    w.env.hq.scheduler.proofAtCall = async (...a) => { await new Promise((r) => { setTimeout(r, 400); }); return look(...a); };
    const r = await w.c.call('status', { ...DONE, proof: undefined, decisions: undefined });
    assert.deepEqual([r.body.ok, r.body.notes], [true, undefined]);
    await until(() => !!w.env.hq.mailbox.get(`${r.body.id}-unproven`), 5000, 'the message');
    assert.match(w.env.hq.mailbox.get(`${r.body.id}-unproven`)!.body, /`proof` does not say about[^]*Which decisions did you make/, 'all of it at once');
    assert.equal(w.state(), 'running');
  } finally { await w.cleanup(); }
});

test('no handoff before done: asked for in the call and not again; the task closes after the turn, with it or without it', async () => {
  for (const mode of ['writes', 'silent', 'owner waits'] as const) {
    const writes = mode === 'writes';
    const env = await makeEnv();
    const { hq, launcher } = env;
    hq.cfg.timers.handoffGraceMs = 60_000;
    hq.store.setToggle('scheduler', false);
    ensureRuntimeIdentity(hq.store, { id: 'w1', name: 'w1', title: 'Developer', project: 'agent-company', reports_to: 'eli' });
    const task = hq.scheduler.addTask({ title: 'Task of w1', state: 'running', identity: 'w1' });
    await hq.shifts.request('w1', { reason: 'task', taskId: task.id, cwd: env.dir });
    await until(() => hq.shifts.get('w1-1')!.state === 'live', 5000, 'live');
    launcher.hosts.get('w1-1')!.event(TURN);
    await until(() => hq.shifts.get('w1-1')!.context_tokens === 80_000, 5000, 'turn recorded');
    let endTurn = () => {};
    const turn = new Promise<void>((r) => { endTurn = r; });
    hq.shifts.waitTurnEnd = (async () => { await turn; }) as typeof hq.shifts.waitTurnEnd;
    const c = await client(env, 'w1');
    try {
      if (mode === 'owner waits') hq.mailbox.tell({ from: 'owner', to: 'w1', body: 'why?' });
      const r = await c.call('status', { state: 'done', decisions: [], summary: 'It is done' });
      if (mode === 'owner waits') {
        assert.equal(r.body.notes, undefined, 'not told that the task closes by itself');
        endTurn();
        await until(() => !!hq.mailbox.get(`${r.body.id}-waiting`), 5000, 'told to answer him');
        continue;
      }
      assert.match(r.body.notes![0]!, /write a `handoff`/);
      if (writes) await c.call('handoff', { state: 'finished' });
      assert.equal(hq.scheduler.task(task.id)!.state, 'running', 'its turn is not over');
      endTurn();
      await until(() => hq.scheduler.task(task.id)!.state === 'done', 5000, 'closed');
      assert.equal(hq.mailbox.get(`${r.body.id}-handoff`), undefined);
      assert.equal(hq.store.eventsAfter(0, 5000).some((e) => e.type === 'task.no_handoff'), !writes);
    } finally { await c.close(); await env.cleanup(); }
  }
});
