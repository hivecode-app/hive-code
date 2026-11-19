import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineSplitter, encodeFrame, decodeHostFrame, type HostToHq, type HqToHost } from '@company/shared';
import { ShiftHost } from '../src/index.ts';
import { safeBash, safeToInterrupt } from '../src/safe-tools.ts';

test('safe to interrupt: an allowlist of reading, tests and builds; anything unknown is not', () => {
  for (const c of ['npm test', 'npm test 2>&1 | tail -20', 'cd packages/hq && node --test test/mailbox.test.ts',
    '$HOME/flutter/bin/flutter test test/chat_test.dart', 'flutter analyze', 'npx tsc --noEmit -p x', 'npm run typecheck',
    'git status --short; git log --oneline -5', 'git log --pretty=format:%h -3', 'tsc --preserveWatchOutput', 'git diff origin/main...HEAD', 'rg -n foo src | head', 'ls -la >/dev/null', 'sleep 30']) {
    assert.equal(safeBash(c), true, c);
  }
  for (const c of ['./deploy.sh', 'bash deploy/hq.sh', 'kubectl apply -f x.yaml', 'git push', 'npm test && git push', 'git commit -m x',
    'npm run migrate', 'cat a > b', 'npm test & bash deploy/hq.sh', 'sleep 1 & git push --force', 'ls &>/dev/null & rm -rf dist',
    'rg --pre ./x foo', 'git fetch --upload-pack=./x', 'git diff --output=x', 'git diff --output x', "rg '--pre' ./x foo", "git diff '--output=x'", 'git diff \\--output=x',
    'git fetch --upload-p=./x', 'git diff --ou=x', "rg $'--pre' ./p.sh x", 'rg {--pre,./p.sh} x', 'git diff {--output=o,HEAD}',
    'rg${IFS}--pre${IFS}./p.sh x', 'rg --p${X}re ./p.sh x', 'cat <<EOF\nx\nEOF', 'ls $(rm -rf x)', 'echo `id`', 'rm -rf dist', 'npm ci', '', 'gh pr merge 1']) {
    assert.equal(safeBash(c), false, c);
  }
  assert.equal(safeToInterrupt({ name: 'Read', input: { file_path: '/x' } }), true);
  assert.equal(safeToInterrupt({ name: 'WebSearch', input: {} }), true);
  for (const name of ['Edit', 'Write', 'Agent', 'mcp__company__tell', 'SomeNewTool']) assert.equal(safeToInterrupt({ name, input: {} }), false, name);
  assert.equal(safeToInterrupt({ name: 'Bash', input: {} }), false);
});

const FAKE = join(dirname(fileURLToPath(import.meta.url)), '../../adapter/test/fixtures/fake-claude.mjs');
const HANG_MS = 60_000;
chmodSync(FAKE, 0o755);

async function hostWithClient() {
  const root = mkdtempSync(join(tmpdir(), 'sh-safe-'));
  const cwd = join(root, 'cwd');
  mkdirSync(cwd, { recursive: true });
  // His `now` mid-text waits for the block to close: here only the test closes it (release), never a timer.
  const host = new ShiftHost({ spec: { identity: 'tester', shift: 'tester-1', sessionId: 'S-safe', resume: false, cwd, settingsFile: '', stateRoot: root, claudeBin: FAKE },
    lingerMs: 60_000, nowHoldMs: HANG_MS, onExit: () => {} });
  await host.start();
  const frames: HostToHq[] = [];
  const sock = createConnection(host.socketPath);
  const sp = new LineSplitter((l) => { const f = decodeHostFrame(l); if (f) frames.push(f); });
  sock.on('data', (d) => sp.push(d));
  const send = (f: HqToHost) => sock.write(encodeFrame(f));
  // No deadline of its own (task 2292): a loaded machine takes longer. HANG_MS only names a wait that never ends.
  const wait = async (pred: (f: HostToHq) => boolean) => {
    const end = Date.now() + HANG_MS;
    for (;;) {
      const hit = frames.find(pred);
      if (hit) return hit as any;
      if (Date.now() > end) throw new Error('timeout; got ' + JSON.stringify(frames.map((x) => x.t === 'event' ? x.ev.kind : x.t)));
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  send({ t: 'hello', v: 1, client: 'hq', logId: null, since: 0 });
  await wait((f) => f.t === 'live');
  const close = async () => { send({ t: 'stop', id: 'stop', reason: 'test', graceMs: 500 }); await wait((f) => f.t === 'lifecycle' && f.state === 'exited'); sock.end(); };
  // A step of the fake CLI (a tool, WRITE, THINK) given hold(name) runs until release(name): "still running" is a fact
  // the test sets, not a race against how fast a loaded machine gets there (task 2292).
  const hold = (name: string) => join(root, `hold-${name}`);
  const release = (name: string) => writeFileSync(hold(name), '');
  /** The host holds his `now` until the text block closes. */
  const holdingNow = () => (host as unknown as { onBlockEnd: unknown[] }).onBlockEnd.length > 0;
  const until = async (cond: () => boolean) => {
    for (const end = Date.now() + HANG_MS; !cond();) {
      if (Date.now() > end) throw new Error(`never happened in ${HANG_MS / 1000}s`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  /** Where a frame arrived, to order two of them by arrival and not by a clock. */
  const at = (pred: (f: HostToHq) => boolean) => frames.findIndex(pred);
  return { frames, send, wait, close, hold, release, holdingNow, until, at };
}

const tool = (name: string, input: unknown, ms: number | string) => `TOOL ${JSON.stringify({ name, input, ms })}`;

test('his `now` during a safe tool stops it and is read within a second', async () => {
  const h = await hostWithClient();
  try {
    // The tool never ends by itself: his line can only be read by cutting it, not by waiting it out.
    h.send({ t: 'send', id: 'a', msgId: 'work', text: tool('Bash', { command: 'npm test 2>&1 | tail -5' }, h.hold('never')), priority: 'next' });
    await h.wait((f) => f.t === 'event' && f.ev.kind === 'tool_use');
    h.send({ t: 'send', id: 'b', msgId: 'his', text: 'תעצרי', priority: 'now', stopIfSafe: true });
    const r = await h.wait((f) => f.t === 'reply' && f.re === 'b');
    assert.equal(r.ok, true);
    assert.equal(r.data.waitingOn, undefined);
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'his' && f.state === 'started');
    assert.ok(!h.frames.some((f) => f.t === 'event' && f.ev.kind === 'tool_result'), 'read while the tool still ran');
    assert.ok(h.frames.some((f) => f.t === 'event' && f.ev.kind === 'result' && f.ev.isError && f.ev.interrupted), 'the tool turn was cut, on purpose');
  } finally { await h.close(); }
});

test('his `now` during an unsafe tool waits for that tool only, goes in before the next step, and says what it waits for', async () => {
  const h = await hostWithClient();
  try {
    h.send({ t: 'send', id: 'a', msgId: 'work', text: tool('Bash', { command: 'bash deploy/hq.sh' }, h.hold('deploy')), priority: 'next' });
    await h.wait((f) => f.t === 'event' && f.ev.kind === 'tool_use');
    h.send({ t: 'send', id: 'b', msgId: 'his', text: 'תעצרי', priority: 'now', stopIfSafe: true });
    const r = await h.wait((f) => f.t === 'reply' && f.re === 'b');
    assert.equal(r.data.waitingOn.tool, 'Bash');
    assert.equal(r.data.waitingOn.command, 'bash deploy/hq.sh');
    assert.ok(Date.parse(r.data.waitingOn.since) <= Date.now());
    // The CLI has his line queued while the tool runs; only then does the tool end.
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'his' && f.state === 'delivered');
    assert.ok(!h.frames.some((f) => f.t === 'delivery' && f.msgId === 'his' && f.state === 'started'), 'not before the tool ends');
    h.release('deploy');
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'his' && f.state === 'started');
    const toolDone = h.at((f) => f.t === 'event' && f.ev.kind === 'tool_result');
    assert.ok(toolDone >= 0 && toolDone < h.at((f) => f.t === 'delivery' && f.msgId === 'his' && f.state === 'started'), 'after the tool');
    assert.ok(!h.frames.some((f) => f.t === 'event' && f.ev.kind === 'result' && f.ev.isError), 'nothing was cut');
    // Before the next step: the tool's turn ended right after the tool, with no further text of its own.
    assert.ok(!h.frames.some((f) => f.t === 'event' && f.ev.kind === 'text' && /ECHO:TOOL/.test((f.ev as any).text ?? '')));
    // No tool running (the model is answering): his second message does not cut the answer to his first.
    h.send({ t: 'send', id: 'e', msgId: 'first', text: 'שאלה ראשונה', priority: 'now', stopIfSafe: true });
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'first' && f.state === 'started');
    h.send({ t: 'send', id: 'f', msgId: 'second', text: 'ועוד משהו', priority: 'now', stopIfSafe: true });
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'second' && f.state === 'started');
    assert.ok(h.frames.some((f) => f.t === 'delivery' && f.msgId === 'first' && f.state === 'completed'), 'the first answer was not cut');
    // A line without stopIfSafe (everything but his stop) never interrupts, even a safe tool; it says what it waits for.
    h.send({ t: 'send', id: 'c', msgId: 'work2', text: tool('Read', { file_path: '/x' }, h.hold('read')), priority: 'next' });
    await h.wait((f) => f.t === 'event' && f.ev.kind === 'tool_use' && (f.ev as any).name === 'Read');
    h.send({ t: 'send', id: 'd', msgId: 'note', text: 'תזכורת', priority: 'next' });
    const rd = await h.wait((f) => f.t === 'reply' && f.re === 'd');
    assert.equal(rd.data.waitingOn?.tool, 'Read');
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'note' && f.state === 'delivered');
    h.release('read');
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'note' && f.state === 'started');
    assert.ok(!h.frames.some((f) => f.t === 'event' && f.ev.kind === 'result' && f.ev.isError), 'hq notes do not cut');
  } finally { await h.close(); }
});

test('rotem 21/10: his answer at `now` mid-thinking ends the turn as cut, not failed, and the line it read stays', async () => {
  const h = await hostWithClient();
  try {
    h.send({ t: 'send', id: 'a', msgId: 'yoav-note', text: `THINK ${h.hold('never')}`, priority: 'next' });
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'yoav-note' && f.state === 'started');
    h.send({ t: 'send', id: 'b', msgId: 'inbox-146-reply', text: 'כן', priority: 'now' });
    const cut = await h.wait((f) => f.t === 'event' && f.ev.kind === 'result');
    assert.equal(cut.ev.subtype, 'error_during_execution');
    assert.equal(cut.ev.interrupted, true);
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'inbox-146-reply' && f.state === 'completed');
    assert.ok(!h.frames.some((f) => f.t === 'delivery' && f.msgId === 'yoav-note' && f.state === 'failed'), 'the line it read is not lost');
    assert.ok(h.frames.filter((f) => f.t === 'event' && f.ev.kind === 'result').every((f: any) => f.ev.interrupted || !f.ev.isError));
  } finally { await h.close(); }
});

test('a turn that fails by itself is still a failure: no `interrupted`, its line failed', async () => {
  const h = await hostWithClient();
  try {
    h.send({ t: 'send', id: 'a', msgId: 'm', text: 'FAIL', priority: 'next' });
    const r = await h.wait((f) => f.t === 'event' && f.ev.kind === 'result');
    assert.equal(r.ev.isError, true);
    assert.equal(r.ev.interrupted, undefined);
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'm' && f.state === 'failed');
  } finally { await h.close(); }
});

test('lumo-t552 25/10: his `now` while the worker writes to him waits for the text to close, and never cuts it', async () => {
  const h = await hostWithClient();
  try {
    h.send({ t: 'send', id: 'a', msgId: 'reply', text: `WRITE ${h.hold('write')}`, priority: 'next' });
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'reply' && f.state === 'started');
    await h.wait((f) => f.t === 'delta'); // mid-text
    h.send({ t: 'send', id: 'b', msgId: 'his', text: 'ועוד דבר', priority: 'now', stopIfSafe: true });
    // The host holds his line; the text ends only now, while it waits.
    await h.until(h.holdingNow);
    h.release('write');
    const r = await h.wait((f) => f.t === 'reply' && f.re === 'b');
    assert.equal(r.ok, true);
    const first = await h.wait((f) => f.t === 'event' && f.ev.kind === 'result');
    assert.match(first.ev.text ?? '', /:END$/, 'the text he was reading is whole');
    assert.equal(first.ev.interrupted, undefined);
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'his' && f.state === 'completed');
  } finally { await h.close(); }
});

test('a worker\'s `now` while the model writes goes in after the text, not through it', async () => {
  const h = await hostWithClient();
  try {
    h.send({ t: 'send', id: 'a', msgId: 'reply', text: `WRITE ${h.hold('write')}`, priority: 'next' });
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'reply' && f.state === 'started');
    await h.wait((f) => f.t === 'delta'); // mid-text
    h.send({ t: 'send', id: 'b', msgId: 'dana-note', text: 'עדכון', priority: 'now' });
    // The CLI has the note while the text is still being written; only then does the text end.
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'dana-note' && f.state === 'delivered');
    h.release('write');
    const first = await h.wait((f) => f.t === 'event' && f.ev.kind === 'result');
    assert.match(first.ev.text ?? '', /:END$/);
    await h.wait((f) => f.t === 'delivery' && f.msgId === 'dana-note' && f.state === 'completed');
  } finally { await h.close(); }
});
