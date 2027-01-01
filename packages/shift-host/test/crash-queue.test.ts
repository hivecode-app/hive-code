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

const until = async (pred: () => boolean, ms = 5000): Promise<void> => {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > ms) throw new Error('until timeout'); await new Promise((r) => setTimeout(r, 20)); }
};

type Frame = { t: string; msgId?: string; uuid?: string; state?: string; error?: string; resend?: boolean };

async function world(run: (w: {
  host: (onExit?: () => void) => ShiftHost; log: () => Frame[]; of: (id: string, state: string) => Frame[];
  send: (h: ShiftHost, id: string, text: string, retry?: boolean) => { state: string };
  transcript: (records: unknown[]) => void;
}) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'cq-'));
  const prevCfg = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude-config');
  const hosts: ShiftHost[] = [];
  try {
    const cwd = join(root, 'cwd');
    mkdirSync(cwd, { recursive: true });
    const pdir = join(root, 'claude-config/projects', projectSlug(cwd));
    mkdirSync(pdir, { recursive: true });
    const log = (): Frame[] => readFileSync(join(root, 'shifts/cq-1.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    await run({
      host: (onExit = () => {}) => {
        const h = new ShiftHost({
          spec: { identity: 't', shift: 'cq-1', sessionId: 'sess-cq-1', resume: false, cwd, configDir: join(root, 'claude-config'), settingsFile: '', stateRoot: root, claudeBin: FAKE,
            env: { FAKE_CLAUDE_TURN_MS: hosts.length ? '20' : '4000', FAKE_CLAUDE_TRANSCRIPT: '1' } },
          lingerMs: 10, onExit,
        });
        hosts.push(h);
        return h;
      },
      log,
      of: (id, state) => log().filter((f) => f.t === 'delivery' && f.msgId === id && f.state === state),
      send: (h, id, text, retry = false) =>
        (h as unknown as { send: (a: string, b: string, c: string, d: boolean) => { state: string } }).send(id, text, 'next', retry),
      transcript: (records) => writeFileSync(join(pdir, 'sess-cq-1.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n'),
    });
  } finally {
    for (const h of hosts) await h.stop(500);
    if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevCfg;
  }
}

const user = (uuid: string, content: string) => ({ type: 'user', uuid, message: { role: 'user', content } });
const enqueue = (content: string) => ({ type: 'queue-operation', operation: 'enqueue', content });

test('#26: a message queued behind a turn when claude is killed is failed for a resend, and read once after the resume', async () => {
  await world(async ({ host, log, of, send, transcript }) => {
    let exited = (): void => {};
    const gone = new Promise<void>((r) => { exited = r; });
    const h1 = host(() => exited());
    await h1.start();
    send(h1, 'm-1', 'first');
    send(h1, 'm-2', 'second');
    await until(() => of('m-1', 'started').length === 1 && of('m-2', 'delivered').length === 1);
    transcript([enqueue('first'), user(of('m-1', 'written')[0]!.uuid!, 'first'), enqueue('second')]);
    h1.claude!.killGroup('SIGKILL');
    await gone;
    assert.equal(of('m-1', 'failed')[0]!.error, 'interrupted mid-turn');
    assert.equal(of('m-1', 'failed')[0]!.resend, undefined, 'read before the crash: the resumed session has it');
    assert.equal(of('m-2', 'failed')[0]!.resend, true);

    const h2 = host();
    await h2.start();
    assert.equal(h2.spec.resume, true);
    assert.equal(of('m-2', 'failed').length, 1, 'the restart reports it once');
    assert.equal(send(h2, 'm-2', 'second', true).state, 'written');
    await until(() => of('m-2', 'completed').length === 1);
    assert.equal(send(h2, 'm-2', 'second', true).state, 'completed', 'a second resend writes nothing');
    assert.equal(log().filter((f) => f.t === 'event' && (f as { ev?: { kind: string; text?: string } }).ev?.kind === 'user_echo'
      && (f as { ev?: { text?: string } }).ev?.text === 'second').length, 1);
  });
});

test('#26: a queued message the transcript shows as read is not sent again', async () => {
  await world(async ({ host, of, send, transcript }) => {
    let exited = (): void => {};
    const gone = new Promise<void>((r) => { exited = r; });
    const h1 = host(() => exited());
    await h1.start();
    send(h1, 'm-1', 'first');
    send(h1, 'm-2', 'second');
    send(h1, 'm-3', 'third');
    await until(() => of('m-3', 'delivered').length === 1);
    transcript([user(of('m-1', 'written')[0]!.uuid!, 'first'), user(of('m-3', 'written')[0]!.uuid!, 'second\nthird')]);
    h1.claude!.killGroup('SIGKILL');
    await gone;
    for (const id of ['m-2', 'm-3']) {
      assert.equal(of(id, 'started').length, 1, id);
      assert.equal(of(id, 'failed')[0]!.resend, undefined, id);
    }
  });
});

test('#26: a host that died with its claude settles the queue on its next start', async () => {
  await world(async ({ host, of, send, transcript }) => {
    const h1 = host();
    await h1.start();
    send(h1, 'm-1', 'first');
    send(h1, 'm-2', 'second');
    await until(() => of('m-1', 'started').length === 1 && of('m-2', 'delivered').length === 1);
    transcript([user(of('m-1', 'written')[0]!.uuid!, 'first'), enqueue('second')]);
    // no exit frame reaches the log: the machine went down with both
    (h1 as unknown as { onClaudeExit: () => void }).onClaudeExit = () => {};
    h1.claude!.killGroup('SIGKILL');
    await h1.claude!.waitExit();
    await h1.shutdown(0);

    const h2 = host();
    await h2.start();
    assert.equal(of('m-1', 'failed')[0]!.resend, undefined);
    assert.deepEqual(of('m-2', 'failed').map((f) => [f.error, f.resend]), [['host restarted', true]]);
  });
});

test('a message claude read without our knowing is sent again under its own uuid, and is not answered twice', async () => {
  await world(async ({ host, log, of, send, transcript }) => {
    let exited = (): void => {};
    const gone = new Promise<void>((r) => { exited = r; });
    const h1 = host(() => exited());
    await h1.start();
    send(h1, 'm-1', 'first');
    send(h1, 'm-2', 'second');
    await until(() => of('m-1', 'started').length === 1 && of('m-2', 'delivered').length === 1);
    h1.claude!.killGroup('SIGKILL');
    await gone;
    assert.equal(of('m-2', 'failed')[0]!.resend, true);
    const uuid = (id: string) => of(id, 'written').map((f) => f.uuid!);
    transcript([user(uuid('m-1')[0]!, 'first'), user(uuid('m-2')[0]!, 'second')]);   // it was read after all

    const h2 = host();
    await h2.start();
    const before = log().length;
    send(h2, 'm-2', 'second', true);
    send(h2, 'm-1', 'first', true);
    await until(() => of('m-2', 'completed').length === 1 && of('m-1', 'completed').length === 1);
    assert.equal(uuid('m-2')[1], uuid('m-2')[0]);
    assert.notEqual(uuid('m-1')[1], uuid('m-1')[0], 'cut in the middle of its turn: a new line, which claude must not skip');
    const turns = log().slice(before).filter((f) => f.t === 'event' && (f as { ev?: { kind: string } }).ev?.kind === 'result');
    assert.equal(turns.length, 1, 'only the first one has a turn');
  });
});

test('a message sent again and not accepted either keeps its uuid, also over a restart of the host', async () => {
  await world(async ({ host, of, send }) => {
    let exited = (): void => {};
    let gone = new Promise<void>((r) => { exited = r; });
    const h1 = host(() => exited());
    await h1.start();
    send(h1, 'm-1', 'first');
    send(h1, 'm-2', 'second');
    await until(() => of('m-1', 'started').length === 1 && of('m-2', 'delivered').length === 1);
    h1.claude!.killGroup('SIGKILL');
    await gone;

    gone = new Promise<void>((r) => { exited = r; });
    const h2 = host(() => exited());
    await h2.start();
    h2.claude!.killGroup('SIGSTOP');   // it takes the line and never says so
    send(h2, 'm-2', 'second', true);
    h2.claude!.killGroup('SIGKILL');
    await gone;
    assert.equal(of('m-2', 'failed').at(-1)!.error, 'claude exited before accepting');

    const h3 = host();
    await h3.start();
    send(h3, 'm-2', 'second', true);
    await until(() => of('m-2', 'completed').length === 1);
    assert.equal(new Set(of('m-2', 'written').map((f) => f.uuid)).size, 1);
    assert.equal(of('m-2', 'written').length, 3);
  });
});
