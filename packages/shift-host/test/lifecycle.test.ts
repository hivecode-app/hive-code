import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectSlug } from '@company/adapter';
import { ShiftHost } from '../src/index.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), '../../adapter/test/fixtures/fake-claude.mjs');
chmodSync(FAKE, 0o755);

function mk(root: string, shift: string, sessionId = 'S-' + shift, resume = false) {
  const cwd = join(root, 'cwd');
  mkdirSync(cwd, { recursive: true });
  let exited: (c: number) => void = () => {};
  const done = new Promise<number>((r) => { exited = r; });
  const host = new ShiftHost({
    spec: { identity: 't', shift, sessionId, resume, cwd, settingsFile: '', stateRoot: root, claudeBin: FAKE,
      configDir: join(root, 'claude-config'), env: { FAKE_CLAUDE_STRICT_RESUME: '1' } },
    lingerMs: 50, onExit: (c) => exited(c),
  });
  const log = () => readFileSync(join(root, 'shifts', `${shift}.ndjson`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const send = (id: string, text: string) =>
    (host as unknown as { send: (a: string, b: string, c: string, d: boolean) => unknown }).send(id, text, 'next', false);
  /** What the real CLI writes at the first turn, and --resume reads (the fake writes none). */
  const transcript = () => {
    const dir = join(root, 'claude-config', 'projects', projectSlug(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', uuid: 'u', message: { role: 'user', content: 'hi' } }) + '\n');
  };
  return { host, done, log, send, transcript };
}

// No deadline of its own (task 2292): a loaded machine takes longer. HANG_MS only names a wait that never ends.
const HANG_MS = 60_000;
const until = async (pred: () => boolean): Promise<void> => {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > HANG_MS) throw new Error(`never happened in ${HANG_MS / 1000}s`); await new Promise((r) => setTimeout(r, 20)); }
};

test('a requested stop exits 0 so systemd does not resurrect it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lc1-'));
  const s = mk(root, 'lc-1');
  await s.host.start();
  s.send('m-1', 'hi');
  await until(() => s.log().some((f) => f.t === 'delivery' && f.state === 'completed'));
  await s.host.stop(1000);
  assert.equal(await s.done, 0);
});

test('auto-resume only for the session this log started; another session id starts fresh', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lc2-'));
  const a = mk(root, 'lc-2');
  await a.host.start();
  a.send('m-1', 'hi');
  await until(() => a.log().some((f) => f.t === 'event' && f.ev.kind === 'init'));
  a.transcript();
  await a.host.stop(1000);
  await a.done;
  const b = mk(root, 'lc-2');
  await b.host.start();
  assert.equal(b.host.spec.resume, true);
  await b.host.stop(1000);
  await b.done;
  const c = mk(root, 'lc-2', 'OTHER-SESSION');
  await c.host.start();
  assert.equal(c.host.spec.resume, false);
  await c.host.stop(1000);
  await c.done;
});

// Task 2353 (nws-t2344-2): claude was killed in its SessionStart hook, before its first turn wrote a transcript. The next
// run was a --resume, the CLI said "No conversation found", and the brief and the waiting messages failed with it.
const accepted = async (s: ReturnType<typeof mk>) => {
  // This run's frames: a restart keeps one log with the run before it.
  const run = () => { const l = s.log(); return l.slice(l.findLastIndex((f) => f.t === 'lifecycle' && f.state === 'starting')); };
  s.send('m-1', 'the brief');
  try {
    await until(() => run().some((f) => (f.t === 'delivery' && f.msgId === 'm-1' && (f.state === 'completed' || f.state === 'failed'))
      || (f.t === 'lifecycle' && f.state === 'exited')));
    assert.equal(run()[0].resume, false);
    assert.match(run()[0].note, /no transcript to resume/);
    assert.ok(run().some((f) => f.t === 'delivery' && f.msgId === 'm-1' && f.state === 'completed'), 'the brief is taken at the first try');
    assert.ok(!run().some((f) => f.t === 'delivery' && f.state === 'failed'));
    assert.ok(!run().some((f) => f.t === 'lifecycle' && f.state === 'exited'));
  } finally {
    await s.host.stop(1000);
    await s.done;
  }
};

test('hq asks to resume a session that has no transcript: a new conversation, and its first line is taken', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lc3-'));
  const s = mk(root, 'lc-3', 'S-lc-3', true);
  await s.host.start();
  assert.equal(s.host.spec.resume, false);
  await accepted(s);
});

test('a restart after an init with no transcript (killed before the first turn) starts a new conversation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lc4-'));
  const a = mk(root, 'lc-4');
  await a.host.start();
  a.send('m-0', 'hi');
  await until(() => a.log().some((f) => f.t === 'event' && f.ev.kind === 'init'));
  await a.host.stop(1000);
  await a.done;
  const b = mk(root, 'lc-4');
  await b.host.start();
  assert.equal(b.host.spec.resume, false);
  await accepted(b);
});
