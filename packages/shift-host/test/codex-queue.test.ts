// Delivery to a Codex worker (docs/decisions/0001, step 2): the same rule as on Claude (crash-queue.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SendReply } from '@company/shared';
import { CodexProcess } from '@company/adapter';
import { ShiftHost } from '../src/index.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), '../../adapter/test/fixtures/fake-codex.mjs');
chmodSync(FAKE, 0o755);

const until = async (pred: () => boolean, ms = 5000): Promise<void> => {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > ms) throw new Error('until timeout'); await new Promise((r) => setTimeout(r, 10)); }
};

type Frame = { t: string; msgId?: string; state?: string; error?: string; resend?: boolean; live?: boolean; ev?: { kind: string; text?: string; interrupted?: boolean; isError?: boolean } };
type Inner = {
  send: (id: string, text: string, priority: string, retry: boolean) => SendReply;
  sendNow: (id: string, text: string, retry: boolean) => Promise<SendReply>;
  onClaudeExit: () => void;
};

async function world(run: (w: {
  host: () => Promise<ShiftHost & { gone: Promise<void> }>; events: (kind: string) => NonNullable<Frame['ev']>[];
  of: (id: string, state: string) => Frame[]; send: (h: ShiftHost, id: string, text: string, retry?: boolean) => SendReply;
  now: (h: ShiftHost, id: string, text: string) => Promise<SendReply>; kill: (h: ShiftHost) => void; rpc: (method: string) => unknown[];
}) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'cxq-'));
  const hosts: ShiftHost[] = [];
  const lines = (name: string): any[] => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const log = (): Frame[] => lines('shifts/cx-1.ndjson');
  try {
    await run({
      host: async () => {
        let exited = (): void => {};
        const gone = new Promise<void>((r) => { exited = r; });
        const h = new ShiftHost({ lingerMs: 10, onExit: () => exited(),
          spec: { identity: 't', shift: 'cx-1', sessionId: 'sess-cx-1', resume: false, cwd: root, settingsFile: '', stateRoot: root,
            provider: 'codex', codexBin: FAKE, hookCommand: 'node /h/cli.ts hook', env: { CODEX_TEST_LOG: join(root, 'rpc.log') } } });
        hosts.push(h);
        await h.start();
        return Object.assign(h, { gone });
      },
      events: (kind) => log().filter((f) => f.t === 'event' && f.ev!.kind === kind).map((f) => f.ev!),
      of: (id, state) => log().filter((f) => f.t === 'delivery' && f.msgId === id && f.state === state),
      send: (h, id, text, retry = false) => (h as unknown as Inner).send(id, text, 'next', retry),
      now: (h, id, text) => (h as unknown as Inner).sendNow(id, text, false),
      kill: (h) => { process.kill(-h.claude!.pid, 'SIGKILL'); },
      rpc: (method) => lines('rpc.log').filter((c) => c.method === method),
    });
  } finally {
    for (const h of hosts) await h.stop(500);
    rmSync(root, { recursive: true, force: true });
  }
}

for (const how of ['killed', 'stopped'] as const) test(`Codex ${how} mid-turn: a line it took and never read is failed for a resend, and read once after the resume`, async () => {
  await world(async ({ host, of, send, kill, rpc, events }) => {
    const h1 = await host();
    send(h1, 'm-1', 'hang');
    await until(() => of('m-1', 'started').length === 1);
    send(h1, 'm-2', 'never read');
    await until(() => rpc('turn/steer').length === 1);
    if (how === 'killed') kill(h1); else await h1.stop(200);
    await h1.gone;
    assert.equal(of('m-1', 'failed')[0]!.resend, undefined, 'read before the end: the resumed thread has it');
    assert.equal(of('m-2', 'started').length, 0);
    assert.equal(of('m-2', 'failed')[0]!.resend, true);

    const h2 = await host();
    assert.equal(of('m-2', 'failed').length, 1, 'the restart reports it once');
    assert.equal(send(h2, 'm-2', 'never read', true).state, 'written');
    await until(() => of('m-2', 'completed').length === 1);
    assert.equal(send(h2, 'm-2', 'never read', true).state, 'completed', 'a second resend writes nothing');
    assert.equal(events('user_echo').filter((e) => e.text === 'never read').length, 1);
  });
});

test('a line Codex read and died before reporting is not sent again', async () => {
  await world(async ({ host, of, send }) => {
    const h = await host();
    send(h, 'm-1', 'hang');
    await until(() => of('m-1', 'started').length === 1);
    send(h, 'm-2', 'DIE-UNREPORTED');
    await h.gone;
    assert.equal(of('m-2', 'started').length, 1);
    assert.equal(of('m-2', 'failed')[0]!.resend, undefined);
  });
});

test('a first line that Codex took and died before reading is sent again', async () => {
  await world(async ({ host, of, send, kill, rpc }) => {
    const h = await host();
    send(h, 'm-1', 'unread');
    await until(() => rpc('turn/start').length === 1);
    kill(h);
    await h.gone;
    assert.equal(of('m-1', 'started').length, 0);
    assert.equal(of('m-1', 'failed')[0]!.resend, true);
  });
});

test('a host that died with its Codex settles the line on its next start', async () => {
  await world(async ({ host, of, send, kill, rpc }) => {
    const h1 = await host();
    send(h1, 'm-1', 'hang');
    await until(() => of('m-1', 'started').length === 1);
    send(h1, 'm-2', 'never read');
    await until(() => rpc('turn/steer').length === 1);
    (h1 as unknown as Inner).onClaudeExit = () => {};
    kill(h1);
    await until(() => h1.claude!.exited);
    await h1.shutdown(0);
    await host();
    assert.equal(of('m-1', 'failed')[0]!.resend, undefined);
    assert.deepEqual(of('m-2', 'failed').map((f) => [f.error, f.resend]), [['host restarted', true]]);
  });
});

test('his `now` on Codex: a safe command is stopped, one that is not safe runs on, and he is answered either way', async () => {
  await world(async ({ host, of, send, now, rpc, events }) => {
    const h = await host();
    send(h, 'm-1', 'work npm test');
    await until(() => events('tool_use').length === 1);
    assert.equal((await now(h, 'his-1', 'stop')).waitingOn, undefined);
    await until(() => of('his-1', 'completed').length === 1);
    assert.equal(rpc('turn/interrupt').length, 1);
    assert.equal(rpc('thread/backgroundTerminals/terminate').length, 1);
    assert.equal(of('m-1', 'failed').length, 0, 'a turn cut on purpose is no failure');

    send(h, 'm-2', 'work ./deploy.sh');
    await until(() => events('tool_use').length === 2 + 1);   // the plain turn of his-1 calls a tool too
    assert.equal((await now(h, 'his-2', 'status?')).waitingOn?.command, './deploy.sh');
    await until(() => of('his-2', 'completed').length === 1);
    assert.equal(rpc('turn/interrupt').length, 1, 'the deploy was not cut');
    assert.equal(rpc('turn/steer').length, 1);
  });
});

for (const [name, text] of [['refused', 'reject'], ['failed before it read the line', 'fail unread']] as const) test(`a turn that Codex ${name}: the line goes back to hq, never as read`, async () => {
  await world(async ({ host, of, send, events }) => {
    const h = await host();
    send(h, 'm-1', text);
    await until(() => events('result').length === 1);
    assert.equal(of('m-1', 'started').length, 0);
    assert.deepEqual(of('m-1', 'failed').map((f) => [f.resend, f.live]), [[true, true]]);
    send(h, 'm-2', 'hello');
    await until(() => of('m-2', 'completed').length === 1);
  });
});

test('Codex that does not answer turn/start is ended, and the line goes back to hq', async (t) => {
  const ms = CodexProcess.turnStartMs;
  t.after(() => { CodexProcess.turnStartMs = ms; });
  CodexProcess.turnStartMs = 100;
  await world(async ({ host, of, send }) => {
    const h = await host();
    send(h, 'm-1', 'no answer');
    await h.gone;
    assert.equal(of('m-1', 'started').length, 0);
    assert.deepEqual(of('m-1', 'failed').map((f) => f.resend), [true]);
  });
});
