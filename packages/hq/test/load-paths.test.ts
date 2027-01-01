// Task 2287: hq's paths do not grow with the company's history, and hq never forks. On 19/11 /api/tasks froze hq's loop
// 3 to 5 seconds a call (a fork of hq for every `gh`), /api/home 1 to 2 (the board read three times, 7 queries per
// worker, 1,600 workers), /api/conversations and /api/messages 15 to 19 (two queries per conversation, 1,087 of them,
// and an OR that sorted every message of a worker), and the tools' hooks were a third of hq.db.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { charter, makeEnv, until } from './helpers.ts';
import { Checkpointer, AUTO_PAGES, type Checkpoint } from '../src/checkpoint.ts';
import { Store } from '../src/store.ts';
import { Recaller } from '../src/recall.ts';
import { scan, search, searchApart } from '../src/search.ts';
import { ownerCompletions } from '../src/owner-completions.ts';
import { hasPendingMail, pendingFor } from '../src/mailbox.ts';
import { askedList } from '../src/asked.ts';
import { execFile, MAX_CRASHES, onSpawnerDown, run, setSpawnerChild, setSpawnerEnabled, spawnerCommandPids, spawnerPid } from '../src/spawner.ts';
import { parsedFile } from '../src/file-cache.ts';
import { forLog, HOOK_TEXT_MAX } from '../src/shifts.ts';
import { overTargetPct, LoopWatch, type LoopSummary } from '../src/loop-watch.ts';
import { orgTree, TaskCatalog } from '../src/task-product.ts';
import { buildRoutes } from '../src/api.ts';
import { readCharter } from '../src/workspace.ts';

/** How many statements `fn` runs against the db (each get/all/run/iterate is one). */
function countRuns(db: Database.Database, fn: () => void): number {
  let n = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const st = prepare(sql);
    for (const m of ['get', 'all', 'run', 'iterate'] as const) {
      const orig = (st as any)[m].bind(st);
      (st as any)[m] = (...a: unknown[]) => { n++; return orig(...a); };
    }
    return st;
  }) as typeof db.prepare;
  try { fn(); } finally { db.prepare = prepare as typeof db.prepare; }
  return n;
}

function addWorkers(db: Database.Database, from: number, count: number, now: number) {
  const ins = db.prepare(`INSERT INTO identities (id, name, lifecycle, team_kind, source, active, updated_at) VALUES (?, ?, 'ephemeral', 'task', 'runtime', 1, ?)`);
  const task = db.prepare(`INSERT INTO tasks (title, state, identity, project, labels, created_at, updated_at) VALUES (?, ?, ?, 'agent-company', '["opened-by:eli"]', ?, ?)`);
  const shift = db.prepare(`INSERT INTO shifts (id, identity, shift_no, session_id, state, kind, socket_path, started_at, context_tokens) VALUES (?, ?, 1, ?, 'ended', 'work', '', ?, 1000)`);
  db.transaction(() => {
    for (let i = from; i < from + count; i++) {
      ins.run(`w${i}`, `w${i}`, now);
      task.run(`old ${i}`, 'done', `w${i}`, now, now);
      shift.run(`w${i}-1`, `w${i}`, `s${i}`, now);
    }
  })();
}

test('the spawner: a command runs in its child, not forked from hq, with execFile\'s answer', async () => {
  const { stdout } = await run('sh', ['-c', 'echo $PPID']);
  assert.notEqual(Number(stdout.trim()), process.pid, 'the command\'s parent is the spawner, not hq');
  assert.equal((await run('cat', [], { input: 'שלום' })).stdout, 'שלום', 'stdin');
  await assert.rejects(run('sh', ['-c', 'echo out; echo err >&2; exit 3']), (e: any) => e.code === 3 && e.stdout === 'out\n' && e.stderr === 'err\n');
  await assert.rejects(run('sleep', ['600'], { timeout: 200 }), (e: any) => e.killed === true || e.signal === 'SIGTERM');
  await assert.rejects(run('no-such-command-t2287', []), (e: any) => e.code === 'ENOENT');
  await new Promise<void>((res) => execFile('sh', ['-c', 'echo $X'], { env: { X: 'from env', PATH: process.env.PATH } }, (e, out) => {
    assert.equal(e, null); assert.equal(out, 'from env\n'); res();
  }));
  // Off (or failed to start): the same answer, run from hq.
  setSpawnerEnabled(false);
  try {
    const { stdout: direct } = await run('sh', ['-c', 'echo $PPID']);
    assert.equal(Number(direct.trim()), process.pid);
  } finally { setSpawnerEnabled(true); }
});

/** Running: a killed command that nobody reaped yet is a zombie, which `kill(pid, 0)` still finds. It is dead. */
const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  let stat: string;
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return false; } // reaped since
  return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'; // pid (comm) state: comm may hold parens
};

test('the spawner: a child that dies mid-command kills the command and fails it (never runs it twice); a new child takes the next', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't2287-spawn-'));
  const downs: string[] = [];
  onSpawnerDown((why) => downs.push(why));
  try {
    for (let i = 0; i < MAX_CRASHES - 1; i++) {
      const pidFile = join(dir, `pid${i}`);
      const runs = join(dir, `runs${i}`);
      // Longer than any wait here (HANG_MS): a command left alive never ends by itself before the test fails (task 2292).
      const p = run('sh', ['-c', `echo x >> ${runs}; echo $$ > ${pidFile}; exec setsid sleep 600`]); // out of the group (task 2313): by its pid
      await until(() => { try { return readFileSync(pidFile, 'utf8').trim() !== ''; } catch { return false; } }, 'the command started');
      const cmd = Number(readFileSync(pidFile, 'utf8'));
      // The child dies after hq heard the command's pid: what hq kills when the child is gone (task 2292).
      await until(() => spawnerCommandPids().includes(cmd), 'hq knows the command\'s pid');
      process.kill(spawnerPid()!, 'SIGKILL');
      await assert.rejects(p, (e: any) => /spawner exited/.test(e.message) && e.killed === true);
      await until(() => !alive(cmd), 'the orphaned command is killed with it');
      assert.equal(readFileSync(runs, 'utf8'), 'x\n', 'ran once');
      assert.equal((await run('echo', ['next'])).stdout, 'next\n');
    }
    assert.deepEqual(downs, []);
    // One more within the window: the spawner gives up, says so once, and commands run from hq.
    const p = run('sleep', ['600']);
    await until(() => spawnerCommandPids().length === 1, 'a child, running it');
    process.kill(spawnerPid()!, 'SIGKILL');
    await assert.rejects(p);
    assert.equal(downs.length, 1);
    assert.equal(Number((await run('sh', ['-c', 'echo $PPID'])).stdout.trim()), process.pid);
  } finally { onSpawnerDown(() => {}); setSpawnerEnabled(true); rmSync(dir, { recursive: true, force: true }); }
});

test('the spawner: a child that dies before the command\'s pid reached hq still takes the command, and what it started, with it', async () => {
  // Task 2313: the pid came too late (or never), so hq could not kill by it, and the command ran on orphaned. Here the
  // child never sends it: hq knows nothing of the command but the child it ran in.
  const dir = mkdtempSync(join(tmpdir(), 't2313-spawn-'));
  const src = readFileSync(join(import.meta.dirname, '../src/spawner-child.ts'), 'utf8');
  const silent = src.replace(/^\s*if \(c\.pid\) process\.send\?\.\(\{ id: r\.id, pid: c\.pid \}\);\n/m, '');
  assert.notEqual(silent, src, 'the child sends the pid in one line');
  writeFileSync(join(dir, 'silent-child.ts'), silent);
  try {
    setSpawnerEnabled(false); setSpawnerEnabled(true);
    setSpawnerChild(join(dir, 'silent-child.ts'));
    for (let i = 0; i < 2; i++) {
      assert.equal((await run('echo', ['up'])).stdout, 'up\n', 'the child is up');
      const runs = join(dir, `runs${i}`), pids = join(dir, `pids${i}`);
      // The command and a child of its own (a hook of git, ssh under it).
      const p = run('sh', ['-c', `echo x >> ${runs}; sleep 600 & echo "$$ $!" > ${pids}.tmp; mv ${pids}.tmp ${pids}; wait`]);
      await until(() => { try { return readFileSync(pids, 'utf8').trim() !== ''; } catch { return false; } }, 'the command started');
      const [cmd, kid] = readFileSync(pids, 'utf8').trim().split(' ').map(Number);
      process.kill(spawnerPid()!, 'SIGKILL');
      await assert.rejects(p, (e: any) => /spawner exited/.test(e.message) && e.killed === true);
      await until(() => !alive(cmd!), 'the command dies with the child');
      await until(() => !alive(kid!), 'and so does what it started');
      assert.equal(readFileSync(runs, 'utf8'), 'x\n', 'ran once');
    }
  } finally { setSpawnerChild(); setSpawnerEnabled(true); rmSync(dir, { recursive: true, force: true }); }
});

test('the spawner: a child that never starts runs what it was sent from hq, and it is said once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't2287-spawn-'));
  const downs: string[] = [];
  try {
    setSpawnerEnabled(false); setSpawnerEnabled(true);
    writeFileSync(join(dir, 'bad.mjs'), 'process.exit(3);\n');
    setSpawnerChild(join(dir, 'bad.mjs'));
    onSpawnerDown((why) => downs.push(why));
    const [a, b] = await Promise.all([run('sh', ['-c', 'echo $PPID']), run('echo', ['b'])]);
    assert.equal(Number(a.stdout.trim()), process.pid);
    assert.equal(b.stdout, 'b\n');
    assert.equal(downs.length, 1);
    assert.match(downs[0]!, /never started/);
  } finally { onSpawnerDown(() => {}); setSpawnerChild(); setSpawnerEnabled(true); rmSync(dir, { recursive: true, force: true }); }
});

test('hq forks nothing outside the spawner, except the long-lived and interactive processes named here', () => {
  // A new `node:child_process` in hq is a new fork of hq on its loop (task 2287): it goes through spawner.ts, or here, with why.
  const allowed: Record<string, string> = {
    'spawner.ts': 'the spawner itself, and its fallback when it is down',
    'spawner-child.ts': 'the child that runs the commands',
    'nodes.ts': 'the ssh master to a node: one process for the life of hq, and the forwards of live shifts',
    'accounts.ts': 'claude auth login and a token probe: interactive, rare, on his request',
    'codex-quota.ts': 'codex app-server: a JSON-RPC conversation over stdio, not a command',
    'access.ts': 'a request_access command when there is no systemd-run: detached, its group id kept for a cancel',
    'workspace.ts': 'worktree_setup: its own process group, killed whole on a timeout',
    'media-process.ts': 'ffmpeg and LibreOffice on an upload: their own process group, killed whole on a timeout',
  };
  const src = join(import.meta.dirname, '..', 'src');
  const users = readdirSync(src).filter((f) => f.endsWith('.ts') && /from 'node:child_process'/.test(readFileSync(join(src, f), 'utf8')));
  assert.deepEqual(users.filter((f) => !(f in allowed)), [], 'run it through spawner.ts, or name it here with the reason');
});

test('/api/tasks: the task list reads GitHub through the spawner, never a fork of hq', async () => {
  const env = await makeEnv();
  const bin = mkdtempSync(join(tmpdir(), 't2287-gh-'));
  const PATH = process.env.PATH;
  try {
    const log = join(bin, 'ppid');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho $PPID >> ${log}\necho '[{"url":"https://github.com/o/r/pull/1","headRefName":"company-t1"}]'\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    process.env.PATH = `${bin}:${PATH}`;
    const prs = await new TaskCatalog(env.hq).readBranches('o/r');
    assert.deepEqual(prs, [{ url: 'https://github.com/o/r/pull/1', head: 'company-t1' }]);
    const parents = readFileSync(log, 'utf8').trim().split('\n').map(Number);
    assert.equal(parents.length, 2);
    for (const p of parents) assert.notEqual(p, process.pid);
  } finally { process.env.PATH = PATH; rmSync(bin, { recursive: true, force: true }); await env.cleanup(); }
});

test('contract files: parsed once per version of the file, fresh after an edit, and shared frozen', () => {
  const dir = mkdtempSync(join(tmpdir(), 't2287-yaml-'));
  try {
    const f = join(dir, 'org.yaml');
    let parses = 0;
    const parse = (t: string) => { parses++; return { text: t.trim() }; };
    assert.equal(parsedFile(f, parse), undefined, 'no file');
    writeFileSync(f, 'a\n');
    const a = parsedFile(f, parse)!;
    assert.equal(parsedFile(f, parse), a);
    assert.equal(parses, 1, 'read again only when it changed');
    assert.throws(() => { (a as { text: string }).text = 'x'; }, 'callers share it: frozen');
    writeFileSync(f, 'bb\n');
    assert.equal(parsedFile(f, parse)!.text, 'bb');
    assert.equal(parses, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('/api/board and /api/home: the board reads the same number of statements for 10 workers or 300', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const db = hq.store.db;
    const now = hq.store.now();
    addWorkers(db, 0, 10, now);
    const small = countRuns(db, () => hq.board());
    addWorkers(db, 10, 290, now);
    const big = countRuns(db, () => hq.board());
    assert.equal(hq.board().filter((b) => b.finished?.messages_to === b.id && b.finished.lead === 'eli').length, 300, 'what each of them finished is on it');
    assert.equal(big, small, `board: ${small} statements for 10 workers, ${big} for 300`);
    // Each worker's own part of that one read is a lookup by an index: by type alone it walked every task's events (seconds).
    const ids = JSON.stringify(['w1']);
    let sql = '';
    const plain = db.prepare.bind(db);
    db.prepare = ((q: string) => { if (/FROM json_each/.test(q) && /closed_ts/.test(q)) sql = q; return plain(q); }) as typeof db.prepare;
    try { hq.mailbox.finished(['w1']); } finally { db.prepare = plain as typeof db.prepare; }
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(ids) as { detail: string }[]).map((r) => r.detail);
    assert.ok(plan.some((d) => /events USING INDEX events_task_activity/.test(d)), plan.join(' / '));
    assert.deepEqual(plan.filter((d) => /^SCAN (?!w\b)/.test(d) && !/CONSTANT|json_each/i.test(d)), [], plan.join(' / '));
    // One /api/home builds the board once, not once for each of its parts.
    let boards = 0;
    const orig = db.prepare.bind(db);
    db.prepare = ((sql: string) => { if (/FROM shifts ORDER BY identity, shift_no DESC/.test(sql)) boards++; return orig(sql); }) as typeof db.prepare;
    try { hq.home.current(); } finally { db.prepare = orig as typeof db.prepare; }
    assert.equal(boards, 1);
    // Outside one read, a write and the read after it never disagree, with no event in between.
    hq.board();
    db.prepare(`INSERT INTO tasks (title, state, identity, created_at, updated_at) VALUES ('new', 'queued', 'w1', ?, ?)`).run(now, now);
    assert.equal(hq.board().find((b) => b.id === 'w1')!.queued, 1);
  } finally { await env.cleanup(); }
});

test('the board: running first, then the latest; what it is on now; queued and asks counted per worker', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const db = hq.store.db;
    const now = hq.store.now();
    db.prepare(`INSERT INTO identities (id, name, lifecycle, source, active, updated_at) VALUES ('x', 'x', 'ephemeral', 'runtime', 1, ?)`).run(now);
    const task = db.prepare(`INSERT INTO tasks (title, state, identity, created_at, updated_at, started_at) VALUES (?, ?, 'x', ?, ?, ?)`);
    task.run('running old', 'running', now, now, now);
    task.run('done newer', 'done', now, now + 10, now);
    task.run('interrupted', 'interrupted', now, now + 5, now);
    task.run('q1', 'queued', now, now + 20, null);
    task.run('q2', 'queued', now, now + 21, null);
    clock.advance(1);
    const x = hq.board().find((b) => b.id === 'x')!;
    assert.equal(x.task?.title, 'running old', 'running before a newer one');
    assert.equal(x.current_task?.title, 'running old');
    assert.equal(x.queued, 2);
    db.prepare(`UPDATE tasks SET state = 'done' WHERE title = 'running old'`).run();
    const y = hq.board().find((b) => b.id === 'x')!;
    assert.equal(y.task?.title, 'q2', 'else the latest');
    assert.equal(y.current_task?.title, 'interrupted', 'an interrupted one it started is what it is on');
  } finally { await env.cleanup(); }
});

test('/api/conversations: the same number of statements for 5 conversations or 200, and the total skips muted ones', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const db = hq.store.db;
    const talk = (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        hq.mailbox.tell({ msg_id: `o${i}`, from: 'owner', to: `c${i}`, body: 'מה המצב?' });
        clock.advance(1);
        hq.mailbox.tell({ msg_id: `r${i}`, from: `c${i}`, to: 'owner', body: `תשובה ${i}` });
      }
    };
    talk(0, 5);
    const small = countRuns(db, () => { hq.conversations.list(); hq.conversations.unreadTotal(); });
    hq.conversations.markRead('c0');
    for (let i = 1; i < 5; i++) hq.conversations.markRead(`c${i}`);
    talk(5, 200);
    for (let i = 5; i < 200; i++) hq.conversations.markRead(`c${i}`);
    clock.advance(1);
    hq.mailbox.tell({ msg_id: 'late', from: 'c3', to: 'owner', body: 'עוד אחת' });
    const big = countRuns(db, () => { hq.conversations.list(); hq.conversations.unreadTotal(); });
    assert.ok(big <= small, `conversations: ${small} statements for 5, ${big} for 200`);
    const list = hq.conversations.list();
    assert.equal(list.length, 200);
    assert.equal(list[0]!.identity, 'c3', 'newest first');
    assert.equal(list[0]!.unread, 1);
    assert.deepEqual(list[0]!.recent.map((m) => m.body), ['עוד אחת']);
    assert.equal(hq.conversations.unreadTotal(), 1);
    hq.conversations.mute('c3', '8h');
    assert.equal(hq.conversations.unreadTotal(), 0);
    assert.equal(hq.conversations.get('c3').unread, 1, 'still unread, only not counted');
  } finally { await env.cleanup(); }
});

test('/api/messages: newest first across what it sent and got, each side by its own index', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    for (let i = 0; i < 6; i++) {
      hq.mailbox.tell({ msg_id: `in${i}`, from: 'eli', to: 'dana', body: `in ${i}` });
      clock.advance(1);
      hq.mailbox.tell({ msg_id: `out${i}`, from: 'dana', to: 'yoav', body: `out ${i}` });
      clock.advance(1);
    }
    hq.mailbox.tell({ msg_id: 'other', from: 'eli', to: 'yoav', body: 'not hers' });
    assert.deepEqual(hq.mailbox.list('dana', 4).map((m) => m.id), ['out5', 'in5', 'out4', 'in4']);
    const before = hq.mailbox.list('dana', 100).find((m) => m.id === 'in2')!.created_at;
    assert.deepEqual(hq.mailbox.list('dana', 2, before).map((m) => m.id), ['out1', 'in1']);
    assert.ok(!hq.mailbox.list('dana', 100).some((m) => '_rid' in m), 'no helper column leaks');
    for (const sql of [`SELECT rowid AS _rid, * FROM messages WHERE to_identity = 'dana' AND created_at > 0 AND created_at < 9e15 ORDER BY created_at DESC, rowid DESC LIMIT 200`,
      `SELECT rowid AS _rid, * FROM messages WHERE from_identity = 'dana' AND to_identity != 'dana' AND created_at > 0 AND created_at < 9e15 ORDER BY created_at DESC, rowid DESC LIMIT 200`]) {
      const plan = (hq.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail);
      assert.ok(plan.some((d) => /USING INDEX messages_(to|from)_at/.test(d)) && !plan.some((d) => /TEMP B-TREE/.test(d)), plan.join(' / '));
    }
  } finally { await env.cleanup(); }
});

/** Put together at run time (`${filter}`, a column list…). None says `created_at > 0`, and SQLite uses a partial index
 *  only for a WHERE that holds its condition word for word: they cannot reach the new indexes. The prime's
 *  (shifts.ts) has its own check below. */
const SKIPPED_SQL: string[] = [
  'files.ts: SELECT m.id AS message, m.from_identity AS sender, m.created',
  'mailbox.ts: UPDATE messages SET 1 WHERE id = @id',
  'mailbox.ts: SELECT m.id, 1 AS read FROM messages m WHERE m.shift_id = ? ',
  "shifts.ts: SELECT id, from_identity, dictated, CASE WHEN 1 THEN '' WHEN",
  'task-product.ts: SELECT 1 FROM messages WHERE ((from_identity = ? AND to_iden',
];

test('the new message indexes are used only by a query that asks for them: every other plan stays as it was tuned', async () => {
  // hq.db has no ANALYZE statistics: a new index on to_identity would win on shape over messages_to (pending mail) and
  // messages_ref (a report by its ref). Partial on `created_at > 0`, only a statement that says so may use them.
  const env = await makeEnv();
  try {
    const db = env.hq.store.db;
    const src = join(import.meta.dirname, '..', 'src');
    let checked = 0;
    const skipped: string[] = [];
    for (const f of readdirSync(src).filter((n) => n.endsWith('.ts'))) {
      for (const m of readFileSync(join(src, f), 'utf8').matchAll(/`[^`]*`|'[^'\n]*'/g)) {
        const sql = m[0].slice(1, -1).replace(/\$\{[^}]*\}/g, '1');
        if (!/\b(FROM|JOIN|UPDATE)\s+messages\b/.test(sql) || !/^\s*(SELECT|UPDATE|DELETE|WITH)/i.test(sql) || /created_at > 0/.test(sql)) continue;
        let plan: string;
        try {
          const names = [...new Set([...sql.matchAll(/@([a-zA-Z_]\w*)/g)].map((x) => x[1]!))];
          const st = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
          plan = (st.all(...(names.length ? [Object.fromEntries(names.map((n) => [n, null]))] : []), ...(sql.match(/\?/g) ?? []).map(() => null)) as { detail: string }[]).map((r) => r.detail).join(' / ');
        } catch { skipped.push(`${f}: ${sql.replace(/\s+/g, ' ').trim().slice(0, 60)}`); continue; }
        checked++;
        assert.doesNotMatch(plan, /messages_(to_at|from_at|to_from)\b/, `${f}: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
      }
    }
    assert.ok(checked > 40, `checked ${checked} statements`);
    // SQL put together at run time does not prepare from its literal: a new one is added here after a look at its plan.
    assert.deepEqual(skipped, SKIPPED_SQL, 'a statement that did not prepare: check its plan by hand, then list it');
  } finally { await env.cleanup(); }
});

test('hooks: the log keeps the head of a long text; tool calls past two days leave it in steps', async () => {
  const long = 'x'.repeat(HOOK_TEXT_MAX + 500);
  const logged = forLog({ tool_name: 'Read', tool_response: { file: { content: long } }, list: [long, 1] }) as any;
  assert.equal(logged.tool_name, 'Read');
  assert.ok(logged.tool_response.file.content.length < HOOK_TEXT_MAX + 50);
  assert.match(logged.tool_response.file.content, new RegExp(`\\[${long.length} תווים\\]$`));
  assert.equal(logged.list[1], 1);
  const many = forLog({ tool_name: 'Glob', tool_response: { filenames: Array.from({ length: 5000 }, (_, i) => `src/file-${i}.ts`) } }) as any;
  assert.equal(many.tool_response.filenames.length, 51);
  assert.equal(many.tool_response.filenames.at(-1), '… [5000 פריטים]');
  const wide = forLog({ tool_name: 'Grep', session_id: 's', tool_response: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, 'v'.repeat(100)])) }) as any;
  assert.deepEqual(Object.keys(wide), ['tool_name', 'session_id', '_trimmed']);

  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const day = 86_400_000;
    for (let i = 0; i < 12; i++) hq.store.emit('hook.PostToolUse', 'eli', { i });
    hq.store.emit('hook.Stop', 'eli', {});
    clock.advance(3 * day);
    hq.store.emit('hook.PostToolUse', 'eli', { i: 'new' });
    assert.equal(await hq.store.pruneHookEvents(2 * day, 5, 10), 10);
    assert.equal(await hq.store.pruneHookEvents(2 * day, 5, 10), 2);
    const left = hq.store.db.prepare(`SELECT type FROM events WHERE type LIKE 'hook.%' ORDER BY seq`).all() as { type: string }[];
    assert.deepEqual(left.map((r) => r.type), ['hook.Stop', 'hook.PostToolUse']);
  } finally { await env.cleanup(); }
});

test('the loop summary: its worst, its percentiles and the share past 200ms', async () => {
  assert.equal(overTargetPct(new Map([[0, 10e6], [50, 20e6], [99, 30e6], [100, 40e6]])), 0);
  assert.equal(overTargetPct(new Map([[0, 10e6], [90, 20e6], [99, 250e6], [100, 900e6]])), 10);
  assert.equal(overTargetPct(new Map([[0, 300e6], [100, 400e6]])), 100);
  const out: LoopSummary[] = [];
  const w = new LoopWatch(() => {}, { summary: (s) => out.push(s) });
  w.start();
  try {
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now(); while (Date.now() - t0 < 300) { /* frozen */ }
    await new Promise((r) => setTimeout(r, 100));
    w.summarize();
  } finally { w.stop(); }
  assert.equal(out.length, 1);
  assert.ok(out[0]!.max >= 250, `max ${out[0]!.max}`);
  assert.ok(out[0]!.over_target_samples_pct > 0);
  // Not a wall-clock ceiling: on a loaded machine the waits around the freeze freeze too (task 2292). The frozen time is
  // the 300ms freeze at least, and never more than the window it was measured in.
  assert.ok(out[0]!.over_target_ms >= 200 && out[0]!.over_target_ms <= out[0]!.window_ms, `frozen ${out[0]!.over_target_ms}ms of ${out[0]!.window_ms}ms`);
  // The share is the frozen time over the window, not a threshold: on a loaded machine the window stretches (task 2292).
  const share = (out[0]!.over_target_ms / out[0]!.window_ms) * 100; // both rounded to the ms: within a point of it
  assert.ok(Math.abs(out[0]!.over_target_time_pct - share) < 1, `${out[0]!.over_target_time_pct}% of the window, ${share}% by its ms`);
  assert.ok(out[0]!.over_target_time_pct > 0);
});

// Task 2331: after 2287, GET /api/org/tree still froze hq 0.9 to 2.1 s, /api/board 1 s and /api/tasks 0.9 s on 19/11:
// a scan of every task for every worker and of every worker for every node of the tree (1,658 x 2,334), and the
// body of 500 tasks read and serialized on every refresh. A company of production's size (19/11), every route under
// twice the CPU of a plain read of every task with its body, serialized: about 100 ms on hq-host. Counted in the main
// thread's CPU, what the loop is busy with, not how long a loaded machine kept it waiting for a core, nor GC's own threads.
// Not in ms (task 2989): on ci-host, loaded (load 8 to 14 on 8 cores, with swap) and with the same CPU model, the same work
// costs twice the CPU and more (/api/board 75 to 450 ms of user time, against 45 on hq-host), while its ratio to the read
// measured beside it stays about the same on both (/api/board 0.8 to 1.35). The read is of the columns the company here fills, so a
// new column in tasks does not loosen the bar; a Node upgrade that speeds JSON.stringify of strings and not the building of
// objects moves the ratio. The best of five of each, so one slow run does not fail it, and a path that grows with the history does.
test('/api/org/tree, /api/board and /api/tasks answer in under twice a plain read of the tasks, on a company of production size', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const db = hq.store.db;
    const now = hq.store.now();
    const body = 'פירוט המשימה. '.repeat(90); // ~1.2 KB, production's average
    const worker = db.prepare(`INSERT INTO identities (id, name, title, reports_to, lifecycle, source, active, updated_at) VALUES (?, ?, 'מפתחת', ?, 'ephemeral', 'runtime', 1, ?)`);
    const task = db.prepare(`INSERT INTO tasks (title, body, state, identity, labels, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', ?, ?)`);
    const shift = db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at, cwd, socket_path) VALUES (?, ?, ?, 'ended', ?, ?, ?)`);
    const told = db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, created_at) VALUES (?, ?, ?, ?, 'handled', ?)`);
    db.transaction(() => {
      for (let i = 0; i < 1700; i++) {
        const id = `t${i}-1`;
        worker.run(id, `צוות ${i}`, i % 3 ? 'adi' : 'yoav', now);
        task.run(`משימה ${i}`, body, i < 1660 ? 'done' : 'queued', id, now - i * 60_000, now - i * 60_000);
        if (i % 2) task.run(`עוד משימה ${i}`, body, 'done', id, now - i * 60_000, now - i * 60_000);
        for (let n = 1; n <= (i % 5 ? 1 : 3); n++) shift.run(`${id}-${n}`, id, n, now - i * 60_000, `/home/x/.worktrees/company-t${i}`, `/run/x/${id}-${n}.sock`);
        if (i < 900) {
          told.run(`m-${i}`, 'owner', id, 'מה המצב', now - (i + 10) * 60_000);
          told.run(`r-${i}`, id, 'owner', 'סיימתי', now - i * 60_000);
        }
      }
    })();
    const routes = buildRoutes(hq);
    const call = (path: string) => {
      const h = routes.find(([m, re]) => m === 'GET' && re.test(path))![2];
      return h({ url: new URL(`http://hq${path}`), caller: { kind: 'device', id: 'd' }, body: async () => ({}), params: [] } as never);
    };
    const cpu: (prev?: NodeJS.CpuUsage) => NodeJS.CpuUsage = (process as { threadCpuUsage?: typeof process.cpuUsage }).threadCpuUsage?.bind(process) ?? process.cpuUsage.bind(process);
    const used = async (run: () => unknown) => { const t0 = cpu(); await run(); const u = cpu(t0); return (u.user + u.system) / 1000; };
    const plainRead = () => JSON.stringify(db.prepare('SELECT id, title, body, state, identity, labels, created_at, updated_at FROM tasks').all());
    plainRead(); plainRead(); // prepared and compiled, like the routes
    for (const path of ['/api/org/tree', '/api/board', '/api/tasks']) {
      JSON.stringify(await call(path)); // its statements prepared and its code compiled, as in a running hq
      let best = Infinity, base = Infinity;
      for (let i = 0; i < 5; i++) {
        hq.store.emit('test.tick', null, {}); // what changed since the last read: no cached list answers it
        base = Math.min(base, await used(plainRead)); // beside each call: the machine as it is at that moment
        best = Math.min(best, await used(async () => JSON.stringify(await call(path))));
      }
      assert.ok(best < 2 * base, `${path}: ${best.toFixed(0)} ms of CPU at best of 5, a plain read of the tasks ${base.toFixed(0)} ms`);
    }
    // The tree still has every worker, with its tasks, under whom it reports.
    const tree = await call('/api/org/tree') as { people: { id: string; tasks: unknown[] }[]; tree: { id: string; children: { id: string }[] }[] };
    assert.equal(tree.people.find((p) => p.id === 't1-1')!.tasks.length, 2);
    // The list of tasks the board sends has no body; a task's own page has it.
    const board = await call('/api/board') as { tasks: Record<string, unknown>[] };
    assert.ok(board.tasks.length && board.tasks.every((t) => !('body' in t)));
  } finally { await env.cleanup(); }
});

test("his requests ('ביקשת'): one read of replies per worker, not one per message of his", async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const db = hq.store.db;
    const now = hq.store.now();
    const told = db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, created_at) VALUES (?, ?, ?, ?, 'delivered', ?)`);
    let n = 0;
    // As in production (880 of his messages to 25 workers): a worker gets many, and answers some of them.
    const add = (perWorker: number) => db.transaction(() => {
      for (let w = 0; w < 5; w++) for (let i = 0; i < perWorker; i++) {
        const at = now - 3 * 86_400_000 + (n++) * 60_000;
        told.run(`m-${n}`, 'owner', `w${w}`, 'מה המצב', at);
        if (i % 4 === 3) told.run(`r-${n}`, `w${w}`, 'owner', 'הנה', at + 10 * 60_000);
      }
    })();
    add(4);
    const few = countRuns(db, () => hq.home.asked());
    add(60);
    const many = countRuns(db, () => hq.home.asked());
    assert.equal(many, few, `asked: ${few} statements for 20 of his messages, ${many} for 320`);
    assert.ok(hq.home.asked().some((a) => a.state === 'answered'), 'the replies are still found');
  } finally { await env.cleanup(); }
});

test("the tasks list parses a repo's known PRs once, not once or twice for every task", async () => {
  const env = await makeEnv({ noStart: true, projects: { proj: charter('/srv/proj') } });
  try {
    const { hq } = env;
    const now = hq.store.now();
    for (let i = 0; i < 40; i++) hq.scheduler.addTask({ title: `t${i}`, project: 'proj', state: 'running' });
    const catalog = new TaskCatalog(hq);
    const prs = Array.from({ length: 400 }, (_, i) => ({ url: `https://github.com/x/y/pull/${i}`, head: `company-t${10_000 + i}` }));
    for (const r of new Set(readCharter(hq.cfg.companyDir, 'proj')!.checkouts.map((c) => c.repo).filter(Boolean))) {
      hq.store.setMeta(`task-branch-prs:${r}`, JSON.stringify({ at: now, prs })); // fresh: no gh read
    }
    const parse = JSON.parse;
    let big = 0;
    JSON.parse = ((text: string, ...rest: unknown[]) => { if (typeof text === 'string' && text.length > 10_000) big++; return (parse as (...a: unknown[]) => unknown)(text, ...rest); }) as typeof JSON.parse;
    try { await catalog.list(); } finally { JSON.parse = parse; }
    assert.ok(big >= 1 && big <= 2, `the known PRs were parsed ${big} times for 40 tasks`);
  } finally { await env.cleanup(); }
});

test('the board reads of shifts only the columns it shows, not every column of every shift ever', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const db = hq.store.db;
    const orig = db.prepare.bind(db);
    const sqls: string[] = [];
    db.prepare = ((sql: string) => { sqls.push(sql); return orig(sql); }) as typeof db.prepare;
    try { hq.board(); } finally { db.prepare = orig as typeof db.prepare; }
    assert.ok(sqls.some((s) => /FROM shifts/.test(s)));
    assert.ok(!sqls.some((s) => /SELECT \* FROM shifts/.test(s)), 'SELECT * FROM shifts on every refresh');
  } finally { await env.cleanup(); }
});

// Task 3809: on 24/12 the server's disk was busy, hq's loop stood for 46 seconds and freeze-watch killed it.

/** The plan of every statement `fn` runs, by its SQL. */
function plansOf(db: Database.Database, fn: () => void): Map<string, string> {
  const plans = new Map<string, string>();
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const args = (sql.match(/\?/g) ?? []).map(() => 0);
    const named = Object.fromEntries((sql.match(/@\w+/g) ?? []).map((n) => [n.slice(1), 0]));
    const rows = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(Object.keys(named).length ? [named] : args)) as { detail: string }[];
    plans.set(sql.replace(/\s+/g, ' '), rows.map((r) => r.detail).join(' | '));
    return prepare(sql);
  }) as typeof db.prepare;
  try { fn(); } finally { db.prepare = prepare as typeof db.prepare; }
  return plans;
}

test('the loops of every few seconds find their rows by an index, not by reading a whole table (task 3809)', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    const expect = (what: string, fn: () => void, index: string) => {
      const plans = [...plansOf(hq.store.db, fn)];
      assert.ok(plans.some(([, p]) => p.includes(index)), `${what}: ${index} in\n${plans.map((x) => x.join('\n   ')).join('\n')}`);
      for (const [sql, p] of plans) assert.doesNotMatch(p, /SCAN (s|t|shifts|tasks|leases|messages|resource_usage)(?= \||$)/, `${what}: ${sql}`);
    };
    expect('slots', () => hq.scheduler.slots(), 'shifts_up');
    expect('leases', () => hq.leases.list(), 'leases_active');
    expect('closing tasks', () => void hq.scheduler.closeOverdue(), 'tasks_open');
    expect('ended shifts', () => void hq.shifts.releaseEnded(), 'shifts_unit');
    expect('his finished tasks', () => ownerCompletions(hq.store, hq.mailbox), 'tasks_owner_done');
    expect('his requests', () => void askedList(hq.store), 'messages_from_at');
    const sampled = plansOf(hq.store.db, () => (hq.resources as unknown as { store: (...a: unknown[]) => void }).store('local', { unmeasured: [] }, [], null));
    assert.deepEqual([...sampled.keys()].filter((q) => /^DELETE/.test(q)), [], 'a sample only writes: what is old goes once an hour');
    expect("a project's last news", () => (hq.stallWatch as unknown as { lastNews: (p: string, ids: string[]) => number }).lastNews('lumo', ['eli']), 'tasks_news');
    const task = hq.store.db.prepare(`SELECT 'eli' AS identity, 1 AS created_at`).get();
    expect('a worker that never took its task', () => void (hq.scheduler as unknown as { neverTook: (t: unknown) => boolean }).neverTook(task), 'messages_to_at');
    const placed = plansOf(hq.store.db, () => hq.store.db.prepare(`SELECT 1 FROM tasks WHERE machine = ? AND (state != 'done' OR worktree IS NOT NULL) LIMIT 1`));
    assert.match([...placed.values()][0]!, /tasks_placed/); // pollNodeOnce, which needs a node
  } finally { await env.cleanup(); }
});

test("a worker's mail is found by its state, its 20 oldest open messages in their order", async () => {
  const env = await makeEnv();
  try {
    const { hq } = env, { db } = hq.store;
    const plan = (fn: () => void, sql: RegExp) => [...plansOf(db, fn)].filter(([q]) => sql.test(q)).map(([, p]) => p).join(' || ');
    // One worker with a long past: all of it read and handled, and a few open.
    const ins = db.prepare(`INSERT INTO messages (id, from_identity, to_identity, kind, body, state, created_at, delivered_at, shift_id) VALUES (?, ?, 'eli', 'tell', ?, ?, ?, ?, ?)`);
    const states = ['handled', 'seen', 'delivered', 'handled', 'seen'];
    db.transaction(() => { for (let i = 0; i < 500; i++) ins.run(`p-${i}`, i % 2 ? 'owner' : 'noa', `b${i}`, states[i % 5], 1000 + i, 2000, 'gone-1'); })();

    assert.match(plan(() => void hasPendingMail(db, 'eli'), /EXISTS/), /messages_to \(to_identity=\? AND state=\?\)/);
    // The same answer as the rule without the two states named apart.
    const loose = () => (db.prepare(`SELECT ${pendingFor('?').replace("m.state IN ('queued','delivered') AND ", '')} p`).get('eli') as { p: number }).p === 1;
    assert.deepEqual([hasPendingMail(db, 'eli'), loose()], [false, false], 'delivered to a shift that is over');
    ins.run('fyi', 'noa', 'x', 'queued', 5000, null, null);
    db.prepare(`UPDATE messages SET fyi = 1 WHERE id = 'fyi'`).run();
    assert.deepEqual([hasPendingMail(db, 'eli'), loose()], [false, false], 'for the record only');
    ins.run('waits', 'noa', 'x', 'queued', 5001, null, null);
    assert.deepEqual([hasPendingMail(db, 'eli'), loose()], [true, true]);

    let prime: Promise<void>;
    const primes = plan(() => { prime = hq.shifts.writePrime('eli-1', 'eli'); }, /FROM messages WHERE to_identity/);
    await prime!;
    assert.match(primes, /messages_to \(to_identity=\? AND state=\?\)/);
    assert.match(primes, /SEARCH messages USING INTEGER PRIMARY KEY \(rowid=\?\)/, 'the text of those only');
    assert.equal(primes.match(/TEMP B-TREE/g)?.length, primes.split(' || ').length, `only the rows found are sorted, not all that is open: ${primes}`);
    const inbox = (JSON.parse(readFileSync(join(env.cfg.stateDir, 'shifts', 'eli-1', 'prime.json'), 'utf8')) as { inbox: string }).inbox;
    const oldest = (db.prepare(`SELECT id FROM messages WHERE +to_identity = 'eli' AND +state = 'seen' ORDER BY created_at, rowid LIMIT 20`).pluck().all() as string[]);
    assert.deepEqual([...inbox.matchAll(/^- (p-\d+) from/gm)].map((m) => m[1]), oldest);

    const box = hq.mailbox as unknown as { firstWord: (r: unknown) => void };
    const word = plan(() => box.firstWord({ id: 'eli-1', identity: 'eli' }), /message\.state|UPDATE messages SET first_word_at/);
    assert.match(word, /events_identity_type \(identity=\? AND type=\? AND seq>\?\)/);
    assert.match(word, /messages USING INDEX sqlite_autoindex_messages_1 \(id=\?\)/);
  } finally { await env.cleanup(); }
});

test('the GOs are read once for all the deploys that wait, a page at a time, and one in a later page counts', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env, { db } = hq.store;
    const ids: number[] = [], told: number[] = [];
    hq.awaiting.onStuck = (t) => { told.push(t.id); };
    for (let i = 0; i < 5; i++) {
      const t = hq.scheduler.addTask({ title: `t${i}`, project: 'agent-company', identity: 'eli' });
      db.prepare(`UPDATE tasks SET awaiting = 'deploy', awaiting_at = ? WHERE id = ?`).run(hq.store.now(), t.id);
      ids.push(t.id);
    }
    for (let i = 0; i < 120; i++) hq.inbox.add({ kind: 'go', from_identity: 'noa', title: `GO ${i}`, body: 'x', ...(i === 119 ? { tasks: [ids[4]!] } : {}) });
    clock.advance(7 * 3600_000);
    const prepare = db.prepare.bind(db);
    let reads = 0;
    db.prepare = ((sql: string) => { if (/FROM inbox g/.test(sql)) reads++; return prepare(sql); }) as typeof db.prepare;
    try { await hq.awaiting.sweep(); } finally { db.prepare = prepare as typeof db.prepare; }
    assert.equal(reads, 1);
    assert.deepEqual(told, ids.slice(0, 4), 'the last one is in the 120th GO');
  } finally { await env.cleanup(); }
});

test('the end of a turn reads only the types of event it needs, by their index', async () => {
  const env = await makeEnv();
  try {
    const { hq } = env;
    hq.store.emit('engine.result', 'eli', { shift: 'eli-1' });
    const box = hq.mailbox as unknown as { onTurnEnd: (r: unknown, ev: unknown) => void };
    const plans = [...plansOf(hq.store.db, () => box.onTurnEnd({ id: 'eli-1', identity: 'eli' }, { isError: false }))];
    const plan = plans.find(([sql]) => sql.startsWith('SELECT seq, ts, type, data FROM events'))?.[1] ?? '';
    assert.match(plan, /events_identity_type \(identity=\? AND type=\? AND seq>\? AND seq<\?\)/);
  } finally { await env.cleanup(); }
});

test('resources: what is past a day goes for every machine, also one no longer sampled', async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const put = (machine: string) => (hq.resources as unknown as { store: (...a: unknown[]) => void })
      .store(machine, { unmeasured: [] }, [{ kind: 'other', project: null, task: null, name: 'x', memMb: 1, cpuPct: 1 }], null);
    put('gone'); put('local');
    clock.advance(25 * 3600_000);
    put('local');
    await hq.resources.prune();
    const n = (t: string) => (hq.store.db.prepare(`SELECT machine, COUNT(*) n FROM ${t} GROUP BY machine`).all() as { machine: string; n: number }[]).map((r) => [r.machine, r.n]);
    assert.deepEqual(n('resource_usage'), [['local', 1]]);
    assert.deepEqual(n('resource_machine'), [['local', 1]]);
  } finally { await env.cleanup(); }
});

test("recall searches on its own thread: hq's loop reads no memory file and none of the records; a worker that dies fails what waited, and the next one answers", async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const ins = hq.store.db.prepare(`INSERT INTO ops (id, identity, shift, session_id, op, args, ts, received_at, ack) VALUES (?, 'eli', 'eli-1', '', ?, ?, NULL, ?, '{}')`);
    ins.run('one', 'remember', JSON.stringify({ text: 'Alpha' }), clock.t);
    ins.run('both', 'handoff', JSON.stringify({ text: 'alpha BRAVO' }), clock.t + 1);
    const find = async (query: string) => (await hq.ingest.recall({ identity: 'eli', shift: 'eli-1', query })).items.map((i) => [i.ref, i.score]);
    assert.equal(hq.store.db.memory, false, 'a file, as in production');
    const plans = plansOf(hq.store.db, () => void find('alpha'));
    assert.deepEqual([...plans.keys()].filter((q) => /FROM ops/.test(q)), []);
    assert.deepEqual(await find('alpha bravo bravo'), [['both', 3], ['one', 1]], 'a word said twice counts twice');
    const { recaller } = hq.ingest;
    const w = () => (recaller as unknown as { worker: { terminate(): Promise<number> } }).worker;
    void w().terminate(); // first, so the question can't be answered before it goes
    await assert.rejects(find('alpha'), /the worker ended/);
    assert.equal((await find('alpha')).length, 2, 'a new worker');
    const mute = new Recaller(hq.store, env.cfg.companyHome, { silentMs: 1 });
    await assert.rejects(mute.search({ queries: ['alpha'], limit: 8, scope: '', now: clock.t }), /no answer in/);
    // One question has a limit of its own, also when others are answered; the worker stays for the next.
    const queued = new Recaller(hq.store, env.cfg.companyHome, { askMs: 1 });
    await assert.rejects(queued.search({ queries: ['alpha'], limit: 8, scope: '', now: clock.t }), /to this question/);
    assert.ok((queued as unknown as { worker: unknown }).worker);
    await queued.stop();
  } finally { await env.cleanup(); }
});

test("search: the tasks' and his messages' text is read on its own thread, never by hq's loop; the answer is the same", async () => {
  const env = await makeEnv();
  try {
    const { hq, clock } = env;
    const t = hq.scheduler.addTask({ title: 'zebra first', project: 'agent-company' });
    for (let i = 0; i < 25; i++) { clock.advance(1); hq.mailbox.tell({ msg_id: `z-${i}`, from: 'eli', to: 'owner', body: `Zebra ${i}` }); }
    hq.mailbox.tell({ msg_id: 'z-inner', from: 'eli', to: 'mira', body: 'zebra between workers' });
    const seen: string[] = [];
    const { db } = hq.store;
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => { seen.push(sql); return prepare(sql); }) as typeof db.prepare;
    let apart;
    try { apart = await searchApart(hq, ' ZEBRA ', new TaskCatalog(hq)); } finally { db.prepare = prepare; }
    assert.deepEqual(seen.filter((sql) => /instr\(/.test(sql)), [], 'no text is matched on the loop');
    assert.deepEqual(apart, search(hq, 'zebra'));
    assert.deepEqual(apart.results.filter((r) => r.kind === 'message').map((r) => r.id), Array.from({ length: 20 }, (_, i) => `z-${24 - i}`), 'the newest, his only');
    assert.ok(apart.results.some((r) => r.kind === 'task' && r.id === String(t.id)));
    // What is left on the loop goes in steps: other work gets its turn between them.
    let turn = 0, on = true;
    const count = () => { turn++; if (on) setImmediate(count); };
    count();
    const cat = new TaskCatalog(hq), at: number[] = [];
    const board = hq.board.bind(hq), context = cat.projectContext.bind(cat), stage = cat.knownStage.bind(cat);
    hq.board = (...a) => { at.push(turn); return board(...a); };
    cat.projectContext = (...a) => { at.push(turn); const n = at.length, c = context(...a); at.length = n; return c; }; // it reads a board of its own
    cat.knownStage = (...a) => { at.push(turn); return stage(...a); };
    try { await searchApart(hq, 'zebra', cat); } finally { on = false; hq.board = board; }
    assert.ok(at.length >= 3 && at.every((t, i) => !i || t > at[i - 1]!), at.join(' '));
    // The list of his messages comes from the indexes alone: only the text of the newest is read.
    const plans = [...plansOf(db, () => void scan(db, 'zebra'))].filter(([sql]) => /UNION SELECT rowid/.test(sql));
    assert.equal(plans.length, 1);
    assert.equal(plans[0]![1].match(/COVERING INDEX/g)?.length, 2, plans[0]![1]);
    // A search whose asker left while another ran is not scanned.
    const asked = hq.searcher.ask.bind(hq.searcher), jobs: string[] = [];
    hq.searcher.ask = (job) => { jobs.push(job); return asked(job); };
    const [, left, last] = await Promise.all([hq.searcher.scan('zebra'), hq.searcher.scan('gone', () => true), hq.searcher.scan('zebra 7')]);
    assert.deepEqual([jobs, left.messages, last.messages.length], [['zebra', 'zebra 7'], [], 1]);
    // A thread that dies fails the search that waited, and the next one is answered.
    const w = (hq.searcher as unknown as { worker: { terminate(): Promise<number> } }).worker;
    void w.terminate();
    await assert.rejects(asked('zebra'), /search: the worker ended/);
    assert.equal((await hq.searcher.scan('zebra')).messages.length, 20);
  } finally { await env.cleanup(); }
});

test('a start: the port answers reads while the nodes are still asked and the first fill has not run; what writes waits for the shifts', async () => {
  const env = await makeEnv({ noStart: true });
  try {
    const { hq, cfg } = env;
    let nodes!: () => void, fill!: () => void;
    const asked = new Promise<void>((r) => { nodes = r; }), filled = new Promise<void>((r) => { fill = r; });
    hq.pollNodes = () => asked;
    hq.scheduler.sweep = async () => { await filled; return undefined as never; };
    const started = hq.start();
    const up = async (yes: () => unknown) => { for (let i = 0; i < 400 && !yes(); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(yes()); };
    await up(() => hq.port);
    const headers = { authorization: `Bearer ${readFileSync(join(cfg.stateDir, 'api-token'), 'utf8').trim()}`, 'content-type': 'application/json' };
    const base = `http://127.0.0.1:${hq.port}`;
    assert.equal((await fetch(`${base}/api/org`, { headers })).status, 200);
    let wrote = false;
    const write = fetch(`${base}/api/messages/tell`, { method: 'POST', headers, body: JSON.stringify({ from: 'yoav', to: 'eli', body: 'שלום' }) }).then((r) => { wrote = true; return r; });
    assert.equal((await fetch(`${base}/api/home`, { headers })).status, 200, 'a read after it is answered');
    assert.equal(wrote, false, 'the write waits');
    assert.equal(existsSync(join(cfg.stateDir, 'hq.sock')), false, 'and so do the workers');
    const given = new AbortController();
    const gaveUp = fetch(`${base}/api/messages/tell`, { method: 'POST', headers, signal: given.signal, body: JSON.stringify({ from: 'yoav', to: 'eli', body: 'ויתור' }) }).catch(() => null);
    const begun: string[] = [], begin = hq.loopWatch.begin.bind(hq.loopWatch);
    hq.loopWatch.begin = (w) => { begun.push(w); return begin(w); };
    await new Promise((r) => setTimeout(r, 100));
    given.abort(); await gaveUp;
    await new Promise((r) => setTimeout(r, 50));
    nodes();
    assert.equal((await write).status, 200);
    assert.equal(begun.filter((w) => w.includes('/api/messages/tell')).length, 1, 'one whose client gave up meanwhile is not begun');
    await up(() => existsSync(join(cfg.stateDir, 'hq.sock')));
    // The sweep that /health reads may be the last process's: it says ok only when this start has ended.
    hq.store.setMeta('last_sweep_at', String(hq.store.now()));
    assert.equal((await fetch(`${base}/health`)).status, 503);
    fill();
    await started;
    hq.store.setMeta('last_sweep_at', String(hq.store.now()));
    assert.equal((await fetch(`${base}/health`)).status, 200);
  } finally { await env.cleanup(); }
});

test("the board and the org tree read the tasks from an index alone, never the rows with their whole text; the change is made once, by its name", async () => {
  const env = await makeEnv();
  try {
    const { hq } = env, { db } = hq.store;
    hq.scheduler.addTask({ title: 'zebra', project: 'agent-company', identity: 'eli' });
    for (const [what, run] of [['board', () => void hq.board()], ['org tree', () => void orgTree(hq)]] as const) {
      const all = [...plansOf(db, run)].filter(([sql]) => /FROM tasks WHERE identity IS NOT NULL/.test(sql));
      assert.equal(all.length, 1, what);
      assert.match(all[0]![1], /COVERING INDEX tasks_board/, what);
    }
    assert.ok(Number(hq.store.getMeta('addition:tasks-board-stuck')) > 0);
    // A store that has it opens as it is; the version stays the numbered migrations' own.
    const at = hq.store.getMeta('addition:tasks-board-stuck'), version = hq.store.schemaVersion;
    const again = new Store(db.name);
    try { assert.deepEqual([again.getMeta('addition:tasks-board-stuck'), again.schemaVersion], [at, version]); } finally { again.close(); }
    assert.ok((db.pragma('cache_size', { simple: true }) as number) <= -256 * 1024, "the pages hq reads stay in its own memory");
  } finally { await env.cleanup(); }
});

const auto = (s: Store) => s.db.pragma('wal_autocheckpoint', { simple: true }) as number;

test('the checkpoints: a worker folds the WAL, never a commit of hq; a worker that dies or goes quiet gives them back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't3809-ckpt-'));
  const store = new Store(join(dir, 'hq.db'));
  const downs: string[] = [];
  store.onEvent((e) => { if (e.type === 'hq.checkpointer_down') downs.push((e.data as { why: string }).why); });
  try {
    const c = new Checkpointer(store, { everyMs: 50 });
    const rounds: Checkpoint[] = [];
    c.onRound = (r) => rounds.push(r);
    c.start();
    assert.equal(auto(store), 0, "none in hq's own commits");
    for (let i = 0; i < 300; i++) store.emit('test.fill', null, { x: 'x'.repeat(4000) });
    await until(() => rounds.some((r) => r.frames > 0 && r.checkpointed === r.frames), 'a round that folded all of the WAL');
    if (process.platform === 'linux') assert.ok(rounds.every((r) => r.synced), 'hq.db is synced by the worker, not left to the loop');
    (c as unknown as { worker: { terminate(): void } }).worker.terminate();
    await until(() => downs.length === 1, 'the worker died: said once');
    assert.equal(auto(store), AUTO_PAGES);

    const quiet = new Checkpointer(store, { everyMs: 60_000, silentMs: 100 });
    quiet.start();
    await until(() => downs.length === 2, 'no round in time');
    assert.match(downs[1]!, /no round/);
    assert.equal(auto(store), AUTO_PAGES);

    const last = new Checkpointer(store, { everyMs: 60_000 });
    last.start();
    await last.stop();
    assert.equal(downs.length, 2, 'a stop is not a fault');
  } finally { store.close(); }
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('-wal')), [], 'the last connection folded what was left');
  rmSync(dir, { recursive: true, force: true });
});

test('the checkpoints: writes that never pause do not keep the WAL from starting over (task 3809)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't3809-wal-'));
  const store = new Store(join(dir, 'hq.db'));
  try {
    const c = new Checkpointer(store, { everyMs: 200, foldPages: 200, foldMs: 60_000 }); // a loaded machine: not what is tested here
    const rounds: number[] = [];
    c.onRound = (r) => { rounds.push(r.frames); };
    const overs = () => rounds.filter((f, i) => i > 0 && f < rounds[i - 1]!).length;
    c.start();
    const until = Date.now() + 40_000;
    // Always writing (a pause of 1 ms, or a fast CPU on a slow disk writes more than any round can fold): no gap the worker's round could end in. Without hq's fold it starts over once by luck, if at all.
    while (overs() < 5 && rounds.length < 60 && Date.now() < until) { store.emit('test.fill', null, { x: 'x'.repeat(4000) }); await new Promise((r) => setTimeout(r, 1)); }
    await c.stop();
    assert.ok(overs() >= 5, `the WAL started over ${overs()} times in rounds of ${rounds.join(', ')} frames`);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the checkpoints: a round of the worker waits for hq to fold what is left of the one before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'load-turn-'));
  const store = new Store(join(dir, 'hq.db'));
  try {
    // Every round is longer than the time between two: on a busy disk (as in CI) they came back to back, and each fold of hq was refused.
    const c = new Checkpointer(store, { everyMs: 1, foldPages: 50, foldMs: 60_000 });
    let folds = 0, refused = 0;
    const pragma = store.db.pragma.bind(store.db);
    store.db.pragma = ((sql: string, o?: never) => {
      const r = pragma(sql, o);
      if (sql.startsWith('wal_checkpoint')) { folds++; refused += (r as { busy: number }[])[0]!.busy; }
      return r;
    }) as typeof store.db.pragma;
    c.start();
    const until = Date.now() + 20_000;
    while (folds < 5 && Date.now() < until) { for (let i = 0; i < 5; i++) store.emit('test.fill', null, { x: 'x'.repeat(4000) }); await new Promise((r) => setImmediate(r)); }
    await c.stop();
    assert.ok(folds >= 5, `${folds} folds`);
    assert.equal(refused, 0, `of ${folds} folds`);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the checkpoints: a stop that crosses a round on its way to hq ends the worker at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'load-stop-'));
  const store = new Store(join(dir, 'hq.db'));
  try {
    const everyMs = 3000;
    const c = new Checkpointer(store, { everyMs });
    c.start();
    const w = (c as unknown as { worker: import('node:worker_threads').Worker }).worker;
    const errors: string[] = [];
    w.on('error', (e: Error) => errors.push(e.message));
    await new Promise((r) => w.once('online', r));
    // The loop is held past the worker's first round, so its result is still unread when the stop goes out.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, everyMs + 1500);
    let rounds = 0;
    c.onRound = () => { rounds++; };
    const from = performance.now();
    await c.stop();
    const ms = performance.now() - from;
    assert.equal(rounds, 1, 'the round came in after the stop');
    assert.deepEqual(errors, []);
    assert.ok(ms < everyMs / 2, `${Math.round(ms)}ms`);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the checkpoints: after a long round the worker repeats it, and hq folds itself only past the cap (task 3809)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't3809-long-'));
  const store = new Store(join(dir, 'hq.db'));
  const folds = async (foldMs: number, capPages?: number) => {
    const c = new Checkpointer(store, { everyMs: 30, foldPages: 10, foldMs, capPages });
    let tries = 0;
    const pragma = store.db.pragma.bind(store.db);
    let own = 0;
    store.db.pragma = ((sql: string, o?: never) => { if (sql.startsWith('wal_checkpoint')) own++; return pragma(sql, o); }) as typeof store.db.pragma;
    const big = new Promise<void>((r) => { c.onRound = (x) => { if (x.frames > 10 && !tries) { tries = x.tries; r(); } }; });
    for (let i = 0; i < 50; i++) store.emit('test.fill', null, { x: 'x'.repeat(4000) });
    c.start();
    await big;
    await c.stop();
    store.db.pragma = pragma as typeof store.db.pragma;
    return { own: own > 0, tries };
  };
  try {
    assert.deepEqual(await folds(-1), { own: false, tries: 5 }, 'every round is too long');
    assert.deepEqual(await folds(-1, 10), { own: true, tries: 5 }, 'too long, and the WAL is past the cap');
    assert.deepEqual(await folds(60_000), { own: true, tries: 1 }, 'a short one');
    const reader = new Database(store.db.name, { readonly: true });
    try {
      reader.exec('BEGIN'); reader.prepare('SELECT COUNT(*) FROM events').get();
      assert.deepEqual(await folds(60_000), { own: false, tries: 1 }, 'a reader holds the WAL');
    } finally { reader.close(); }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the checkpoints: a stop holds the process until the store is closed (task 3809)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't3809-stop-'));
  const src = (f: string) => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href);
  const f = join(dir, 'stop.mjs');
  writeFileSync(f, `const { Store } = await import(${src('store.ts')}); const { Checkpointer } = await import(${src('checkpoint.ts')});
    const s = new Store(${JSON.stringify(join(dir, 'hq.db'))}); const c = new Checkpointer(s); c.start(); await c.stop(); s.close(); console.log('closed');`);
  try { assert.match((await run(process.execPath, [f])).stdout, /closed/); } finally { rmSync(dir, { recursive: true, force: true }); }
});
