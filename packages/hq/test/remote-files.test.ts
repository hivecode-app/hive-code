// A worker on a node attaches a file (task 3323): `tell` with `files` and `show` take the path from the node, checked
// there with the same bounds (scripts/pull-files.mjs over a fake ssh that runs here), not from this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { makeEnv } from './helpers.ts';
import type { NodeDef, SshRun } from '../src/nodes.ts';
import type { IngestError } from '../src/ingest.ts';
// @ts-expect-error: a plain script, sent to the node on stdin
import { pull } from '../../../scripts/pull-files.mjs';

const NODE: NodeDef = { name: 'n2', ssh: 'root@n2.test', projects: ['proj'], maxSlots: 2, maxLoad: 0.85, identityFile: null };
const BOUNDS = { maxBytes: 1000, maxFiles: 20, maxTotal: 5000 };

test('pull-files: checks the path on the node with hq\'s bounds, and copies only what passed', () => {
  const root = mkdtempSync(join(tmpdir(), 't3323-pull-')), work = join(root, 'wt'), secret = join(root, 'state');
  mkdirSync(join(work, 'site'), { recursive: true }); mkdirSync(secret);
  writeFileSync(join(work, 'shot.png'), 'png'); writeFileSync(join(secret, 'hq.env'), 'secret');
  writeFileSync(join(work, 'site', 'index.html'), '<p>x</p>'); writeFileSync(join(work, 'big.bin'), Buffer.alloc(2000));
  symlinkSync(join(secret, 'hq.env'), join(work, 'link'));
  const spec = (paths: string[], mode = 'files', n = 0) => ({ stage: join(root, 'pull', String(n)), mode, paths, roots: [work], denied: [secret], ...BOUNDS });
  try {
    const items = pull(spec([join(work, 'shot.png')]));
    assert.equal(readFileSync(items[0].staged, 'utf8'), 'png');
    assert.equal(items[0].staged, join(root, 'pull', '0', '0', 'shot.png'));
    assert.throws(() => pull(spec([join(work, 'link')], 'files', 1)), /outside the allowed task paths: .*link \(allowed: /, 'a symlink out of the task');
    assert.throws(() => pull(spec([join(secret, 'hq.env')], 'files', 2)), /outside the allowed/);
    assert.throws(() => pull(spec(['relative.png'], 'files', 3)), /must be absolute/);
    assert.throws(() => pull(spec([join(work, 'missing.png')], 'files', 4)), /does not exist: .*missing\.png/);
    assert.throws(() => pull(spec([join(work, 'big.bin')], 'files', 5)), /file too large/);
    assert.throws(() => pull(spec([join(work, 'site')], 'files', 6)), /a directory, not a file/);
    const tree = pull(spec([join(work, 'site')], 'tree', 7));
    assert.equal(readFileSync(join(tree[0].staged, 'index.html'), 'utf8'), '<p>x</p>');
    execFileSync('mkfifo', [join(work, 'pipe')]);
    assert.throws(() => pull(spec([join(work, 'pipe')], 'files', 9)), /not a regular file: .*pipe/, 'a FIFO would block the node for good');
    symlinkSync('/etc/passwd', join(work, 'site', 'passwd'));
    assert.throws(() => pull(spec([join(work, 'site')], 'tree', 8)), /symlinks are refused/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** ssh to "n2" that is this machine: commands run here in bash. `after` runs once a command there is done. */
function fakeSsh(calls: string[], opts: { down?: boolean; after?: (cmd: string) => void } = {}): SshRun {
  return (args, input) => new Promise((res, rej) => {
    const at = args.indexOf(NODE.ssh);
    const cmd = args.slice(at + 1).join(' ');
    if (opts.down && !args.includes('-O')) return rej(Object.assign(new Error('ssh: connect to host n2.test: No route to host'), { code: 255 }));
    if (!cmd || cmd.startsWith('rm -f') || cmd.includes('/proc/meminfo')) return res('');
    calls.push(cmd);
    const p = spawn('bash', ['-c', cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += String(d); });
    p.stderr.on('data', (d) => { err += String(d); });
    p.on('close', (code) => { opts.after?.(cmd); code === 0 ? res(out) : rej(Object.assign(new Error(err || `exit ${code}`), { code })); });
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? '');
  });
}

async function nodeEnv(opts: { down?: boolean; after?: (cmd: string) => void } = {}) {
  const calls: string[] = [], copies: string[][] = [];
  const env = await makeEnv({ cfg: { nodes: [NODE] }, deps: { ssh: fakeSsh(calls, opts) } });
  const node = env.hq.nodes.list[0]!;
  node.spawnMaster = () => spawn('sleep', ['60'], { stdio: ['ignore', 'ignore', 'pipe'] });
  // scp over the master: the node is this machine.
  node.copyFrom = async (remote, local) => { copies.push([remote, local]); cpSync(remote, local, { recursive: true }); };
  const work = mkdtempSync(join(tmpdir(), 't3323-wt-'));
  const t = env.hq.scheduler.addTask({ title: 'על השרת השני', identity: 'eli' });
  env.hq.store.db.prepare(`UPDATE tasks SET state = 'running', machine = 'n2', worktree = ? WHERE id = ?`).run(work, t.id);
  env.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at, machine) VALUES ('eli-1', 'eli', 1, 'live', 0, 'n2')`).run();
  const op = (id: string, op: 'tell' | 'show', args: Record<string, unknown>, shift = 'eli-1') =>
    env.hq.ingest.receive({ v: 1, id, identity: 'eli', shift, sessionId: null, ts: new Date().toISOString(), op, args });
  return { ...env, calls, copies, work, op, cleanup: async () => { await env.cleanup(); rmSync(work, { recursive: true, force: true }); } };
}

test('tell files from a worker on a node: the file comes from the node, the stages are removed on both sides', async () => {
  let shot = '';
  // Gone here once the node staged it: what reaches the chat is the copy taken from the node.
  const env = await nodeEnv({ after: (cmd) => { if (cmd.includes('node --input-type=module -')) rmSync(shot, { force: true }); } });
  try {
    shot = join(env.work, 'shot.png');
    writeFileSync(shot, await sharp({ create: { width: 30, height: 20, channels: 3, background: 'blue' } }).png().toBuffer());
    const ack = await env.op('remote-tell', 'tell', { to: 'owner', body: 'צילום מסך', files: [shot] });
    assert.equal(ack.ok, true);
    const m = env.hq.mailbox.get('remote-tell')!;
    assert.equal(m.attachments?.length, 1);
    assert.equal(m.attachments![0]!.name, 'shot.png');
    assert.equal(m.attachments![0]!.meta?.width, 30);
    assert.equal(existsSync(shot), false, 'not read here');
    assert.equal(env.copies.length, 1);
    assert.match(env.copies[0]![0]!, /\/pull\/[0-9a-f-]{36}$/);
    assert.ok(env.calls.some((c) => c.includes('; rm -rf ') && c.includes('/pull/')), 'the stage there is removed');
    assert.ok(!existsSync(env.copies[0]![0]!), 'and is gone');
    assert.deepEqual(readdirSync(join(env.cfg.stateDir, 'pulled')), [], 'the copy here is removed once uploaded');
  } finally { await env.cleanup(); }
});

test('tell files from a node: a refused path says what happened and where; a node down is sent again', async () => {
  const env = await nodeEnv();
  try {
    const secret = join(env.cfg.stateDir, 'hq.env');
    writeFileSync(secret, 'secret');
    const err = await env.op('remote-secret', 'tell', { to: 'owner', body: 'קובץ', files: [secret] }).then(() => null, (e: IngestError) => e);
    assert.equal(err?.status, 403);
    assert.match(err!.message, /outside the allowed task paths: .*hq\.env \(allowed: \/tmp, .*t3323-wt-.*\) \(on n2, where your shift runs\)/);
    const told = env.hq.mailbox.get('remote-secret-rejected')!;
    assert.match(told.body, /הקובץ לא צורף: file is outside the allowed task paths.*on n2/);
    assert.equal(env.copies.length, 0, 'nothing taken');
    const missing = await env.op('remote-missing', 'tell', { to: 'owner', body: 'קובץ', files: [join(env.work, 'nope.png')] }).then(() => null, (e: IngestError) => e);
    assert.equal(missing?.status, 400);
    assert.match(missing!.message, /file does not exist: .*nope\.png \(on n2, where your shift runs\)/);
  } finally { await env.cleanup(); }
  const down = await nodeEnv({ down: true });
  try {
    writeFileSync(join(down.work, 'a.png'), 'x');
    const err = await down.op('remote-down', 'tell', { to: 'owner', body: 'קובץ', files: [join(down.work, 'a.png')] }).then(() => null, (e: IngestError) => e);
    assert.equal(err?.status, 503, 'its WAL sends it again');
    assert.match(err!.message, /n2 is unreachable now/);
    assert.equal(down.hq.mailbox.get('remote-down-rejected'), undefined, 'not a rejection');
  } finally { await down.cleanup(); }
});

test('show from a worker on a node: the directory is taken from there', async () => {
  const env = await nodeEnv();
  try {
    const site = join(env.work, 'site');
    mkdirSync(site);
    writeFileSync(join(site, 'index.html'), '<p>מהשרת השני</p>');
    writeFileSync(join(site, 'style.css'), 'p{color:navy}');
    const ack = await env.op('remote-show', 'show', { path: site, title: 'דוח' });
    assert.equal(ack.ok, true);
    const dir = readdirSync(join(env.cfg.stateDir, 'artifacts')).find((d) => d.startsWith('a-'))!;
    assert.equal(readFileSync(join(env.cfg.stateDir, 'artifacts', dir, 'v1', 'index.html'), 'utf8'), '<p>מהשרת השני</p>');
    assert.equal(env.copies.length, 1);
    const err = await env.op('remote-show-bad', 'show', { path: '/etc', title: 'דוח' }).then(() => null, (e: IngestError) => e);
    assert.equal(err?.status, 403);
    assert.match(env.hq.mailbox.get('remote-show-bad-rejected')!.body, /לא ניתן להציג: file is outside the allowed task paths: \/etc .*on n2/);
  } finally { await env.cleanup(); }
});

test('a node task whose shift runs here (codex/lean): its files are read here, not pulled from the node', async () => {
  const env = await nodeEnv();
  try {
    env.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at, machine) VALUES ('eli-2', 'eli', 2, 'live', 0, 'local')`).run();
    const shot = join(env.work, 'here.png');
    writeFileSync(shot, await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer());
    const ack = await env.op('lean-tell', 'tell', { to: 'owner', body: 'צילום', files: [shot] }, 'eli-2');
    assert.equal(ack.ok, true);
    assert.equal(env.hq.mailbox.get('lean-tell')!.attachments?.length, 1);
    assert.equal(env.copies.length, 0, 'nothing pulled');
    assert.ok(!env.calls.some((c) => c.includes('node --input-type=module -')), 'nothing run on the node');
  } finally { await env.cleanup(); }
});
