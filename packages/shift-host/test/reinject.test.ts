import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectSlug, type ClaudeProcess } from '@company/adapter';
import { ShiftHost } from '../src/index.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), '../../adapter/test/fixtures/fake-claude.mjs');
chmodSync(FAKE, 0o755);

// No deadline of its own (task 2292): a loaded machine takes longer. HANG_MS only names a wait that never ends.
const HANG_MS = 60_000;
const until = async (pred: () => boolean): Promise<void> => {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > HANG_MS) throw new Error(`never happened in ${HANG_MS / 1000}s`); await new Promise((r) => setTimeout(r, 20)); }
};

interface Reply { state: string; uuid: string; unread?: boolean }

/** Hosts of one shift, one after the other, on the fake claude that writes its queue to the transcript and never reads it back. */
function shift(name: string) {
  const root = mkdtempSync(join(tmpdir(), 'ri-'));
  const cwd = join(root, 'cwd'), configDir = join(root, 'claude-config');
  mkdirSync(cwd, { recursive: true });
  const log = () => readFileSync(join(root, `shifts/${name}.ndjson`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const transcript = join(configDir, 'projects', projectSlug(cwd), `S-${name}.jsonl`);
  const records = () => readFileSync(transcript, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  let run = 0;
  const start = async () => {
    const go = join(root, `go-${++run}`); // the turns of this run end once it exists
    let exited: () => void = () => {};
    const done = new Promise<void>((r) => { exited = r; });
    const host = new ShiftHost({ lingerMs: 10, onExit: () => exited(),
      spec: { identity: 't', shift: name, sessionId: `S-${name}`, resume: false, cwd, settingsFile: '', stateRoot: root, claudeBin: FAKE, configDir,
        env: { FAKE_CLAUDE_TRANSCRIPT: '1', FAKE_CLAUDE_STRICT_RESUME: '1', FAKE_CLAUDE_TURN_MS: go } } });
    await host.start();
    const send = (id: string, text: string, retry = false) =>
      (host as unknown as { send: (a: string, b: string, c: string, d: boolean) => Reply }).send(id, text, 'next', retry);
    return { host, done, send, finish: () => writeFileSync(go, ''), kill: () => (host.claude as ClaudeProcess).killGroup('SIGKILL') };
  };
  const has = (msgId: string, state: string) => log().some((f) => f.t === 'delivery' && f.msgId === msgId && f.state === state);
  const turns = (text: string) => records().filter((r) => r.type === 'user' && r.message.content === text).length;
  return { root, log, transcript, records, start, has, turns };
}

test('a resume delivers nothing of what the CLI queued: it fails at the exit as unread, and is written again once', async () => {
  const s = shift('ri-1');
  const h1 = await s.start();
  h1.send('m-1', 'first message');
  await until(() => s.has('m-1', 'started'));
  const uuid = h1.send('m-2', 'second message, queued').uuid;
  await until(() => s.has('m-2', 'delivered') && s.records().length === 3);
  h1.kill();
  await h1.done;
  const exit = s.log().find((f) => f.t === 'lifecycle' && f.state === 'exited');
  assert.deepEqual(exit.heldByCli, ['m-2']);
  assert.equal(exit.queueUnknown, undefined);
  assert.equal(exit.error, 'no_result');
  const failed = (id: string) => s.log().find((f) => f.t === 'delivery' && f.msgId === id && f.state === 'failed');
  assert.equal(failed('m-1').error, 'interrupted mid-turn');
  assert.equal(failed('m-1').unread, undefined);
  assert.equal(failed('m-2').unread, true);

  const h2 = await s.start();
  assert.equal(h2.host.spec.resume, true);
  h2.finish();
  h2.send('m-3', 'a new one');
  await until(() => s.has('m-3', 'completed'));
  assert.equal(s.turns('second message, queued'), 0, 'the CLI delivered its queue by itself');
  // hq asks with no retry: told that the CLI never read it. Written again under its own uuid, answered once.
  const ask = h2.send('m-2', 'second message, queued');
  assert.deepEqual([ask.state, ask.unread], ['failed', true]);
  assert.equal(h2.send('m-2', 'second message, queued', true).uuid, uuid);
  await until(() => s.has('m-2', 'completed'));
  assert.equal(h2.send('m-2', 'second message, queued', true).state, 'completed', 'a repeat writes nothing');
  assert.equal(s.turns('second message, queued'), 1);
  await h2.host.stop(500);
  assert.equal(s.log().filter((f) => f.t === 'lifecycle' && f.state === 'exited').at(-1).heldByCli, undefined, 'read since: the enqueue of the first run stays in the file');
});

test('the host was killed too: the next one finds in the transcript what was read and what was not', async () => {
  const s = shift('ri-2');
  const h1 = await s.start();
  h1.send('m-1', 'first message');
  await until(() => s.has('m-1', 'started'));
  const queued = h1.send('m-2', 'queued').uuid, midTurn = h1.send('m-3', 'taken mid-turn').uuid;
  await until(() => s.has('m-3', 'delivered') && s.records().length === 4);
  // The CLI folded m-3 into the open turn: an attachment, and no echo.
  writeFileSync(s.transcript, readFileSync(s.transcript, 'utf8') + JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'taken mid-turn' }, timestamp: new Date().toISOString() }) + '\n');
  const crash = s.log();
  h1.kill();
  await h1.done;
  writeFileSync(join(s.root, 'shifts/ri-2.ndjson'), crash.map((f) => JSON.stringify(f)).join('\n') + '\n'); // it wrote nothing of its end

  const h2 = await s.start();
  h2.finish();
  const failed = (id: string) => s.log().find((f) => f.t === 'delivery' && f.msgId === id && f.state === 'failed');
  assert.deepEqual([failed('m-1').error, failed('m-2').unread, failed('m-3').unread], ['host restarted', true, undefined]);
  assert.equal(h2.send('m-2', 'queued', true).uuid, queued);
  assert.notEqual(h2.send('m-3', 'taken mid-turn', true).uuid, midTurn, 'one it read, sent on purpose: under its old uuid the CLI could skip it');
  await until(() => s.has('m-2', 'completed') && s.has('m-3', 'completed'));
  assert.equal(s.turns('queued'), 1);
  await h2.host.stop(500);
});

test('the CLI took it as a turn after all: it skips the uuid, and the message is completed, not answered twice', async () => {
  const s = shift('ri-3');
  const h1 = await s.start();
  const uuid = h1.send('m-1', 'first message').uuid;
  await until(() => s.has('m-1', 'delivered') && s.records().length === 2);
  h1.kill();
  await h1.done;
  // The log says only that it was accepted, and the transcript does not show it (its line was lost with the kill).
  const p = join(s.root, 'shifts/ri-3.ndjson');
  writeFileSync(p, s.log().filter((f) => f.t !== 'delivery' || ['written', 'delivered'].includes(f.state)).map((f, i) => JSON.stringify({ ...f, seq: i + 1 })).join('\n') + '\n');
  writeFileSync(s.transcript, JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: 'x' }, timestamp: new Date().toISOString() }) + '\n');
  const h2 = await s.start();
  h2.finish();
  assert.equal(h2.send('m-1', 'first message').unread, true);
  h2.send('m-1', 'first message', true);
  await until(() => s.has('m-1', 'completed'));
  assert.equal(s.turns('first message'), 0);
  await h2.host.stop(500);
});

test('a transcript that cannot be read says nothing: the exit reports it, and the next host reads it again', async () => {
  const s = shift('ri-4');
  const h1 = await s.start();
  h1.send('m-1', 'first message');
  await until(() => s.has('m-1', 'started'));
  h1.send('m-2', 'queued');
  await until(() => s.has('m-2', 'delivered') && s.records().length === 3);
  const text = readFileSync(s.transcript, 'utf8');
  rmSync(s.transcript); mkdirSync(s.transcript); // a read of it fails (EISDIR), also for root
  h1.kill();
  await h1.done;
  const exit = s.log().find((f) => f.t === 'lifecycle' && f.state === 'exited');
  assert.deepEqual([exit.queueUnknown, exit.heldByCli], [true, undefined]);
  assert.ok(!s.has('m-2', 'failed'));
  rmSync(s.transcript, { recursive: true }); writeFileSync(s.transcript, text);
  const h2 = await s.start();
  assert.equal(h2.send('m-2', 'queued').unread, true);
  h2.finish();
  await h2.host.stop(500);
});
