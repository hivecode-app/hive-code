import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bareCommand, CodexProcess, codexHooksConfig, codexMcpConfig, codexTaskInstructions } from '../src/codex-process.ts';
import type { ShiftSpec } from '../src/spec.ts';
import type { EngineEvent } from '@company/shared';

const fake = new URL('./fixtures/fake-codex.mjs', import.meta.url).pathname;
chmodSync(fake, 0o755);
async function until(fn: () => boolean) {
  const end = Date.now() + 5000;
  while (!fn()) { if (Date.now() > end) throw new Error('condition timed out'); await new Promise((r) => setTimeout(r, 10)); }
}
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'company-codex-'));
  const spec: ShiftSpec = { identity: 'tester', shift: 'tester-1', sessionId: 'company-session', resume: false,
    cwd: root, stateRoot: root, settingsFile: '', provider: 'codex', codexBin: fake, hookCommand: 'node /h/cli.ts hook', env: { CODEX_TEST_LOG: join(root, 'rpc.log') } };
  return { root, spec };
}

test('Codex delivers ordered turns, tools and final text; resumes the same thread after restart', async () => {
  const { root, spec } = setup(); const events: EngineEvent[] = []; const states: string[] = [];
  let p = new CodexProcess(spec, { onEvent: (e) => events.push(e), onLifecycle: (e) => states.push(`${e.commandUuid}:${e.state}`) });
  try {
    p.sendUser('אחד', 'next', 'a'); p.sendUser('שתיים', 'later', 'b');
    await until(() => events.filter((e) => e.kind === 'result').length === 2);
    assert.deepEqual(events.filter((e) => e.kind === 'text').map((e) => e.text), ['תשובה: אחד', 'תשובה: שתיים']);
    assert.ok(states.includes('a:started') && states.includes('b:started'));
    assert.ok(events.some((e) => e.kind === 'tool_use' && e.name === 'mcp__company__recall'));
    assert.ok(events.filter((e) => e.kind === 'init').every((e) => e.sessionId === spec.sessionId));
    const usage = await p.usage();
    assert.equal(usage.rate_limits.seven_day.utilization, 4);
    assert.equal(usage.rate_limits.five_hour, undefined, 'a weekly primary window is never labelled five-hour');
    await p.stop(100);
    p = new CodexProcess({ ...spec, resume: true }, { onEvent: (e) => events.push(e) });
    p.sendUser('שלוש');
    await until(() => events.filter((e) => e.kind === 'result').length === 3);
    const calls = readFileSync(join(root, 'rpc.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.filter((x) => x.method === 'thread/start').length, 1);
    assert.equal(calls.find((x) => x.method === 'thread/resume').params.threadId, 'thread-test');
  } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
});

test('failed and interrupted turns are never reported as successful', async () => {
  const { root, spec } = setup(); const events: EngineEvent[] = [];
  const p = new CodexProcess(spec, { onEvent: (e) => events.push(e) });
  try {
    p.sendUser('fail');
    await until(() => events.some((e) => e.kind === 'result'));
    const failed = events.find((e) => e.kind === 'result')!;
    assert.equal(failed.kind === 'result' && failed.isError, true);
    p.sendUser('hang');
    await until(() => events.filter((e) => e.kind === 'user_echo').length === 2);
    await p.interrupt();
    await until(() => events.filter((e) => e.kind === 'result').length === 2);
    const result = events.filter((e) => e.kind === 'result').at(-1)!;
    assert.equal(result.isError, true); assert.equal(result.interrupted, true);
  } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
});

test('an API-key login cannot silently replace the requested subscription login', async () => {
  const { root, spec } = setup(); const events: EngineEvent[] = [];
  const p = new CodexProcess({ ...spec, env: { ...spec.env, CODEX_TEST_AUTH: 'apikey' } }, { onEvent: (e) => events.push(e) });
  try {
    p.sendUser('hello');
    await until(() => p.exited);
    assert.equal(events.some((e) => e.kind === 'result' && !e.isError), false);
    assert.match(p.stderrTail, /ChatGPT login/);
    const calls = readFileSync(join(root, 'rpc.log'), 'utf8');
    assert.equal(calls.includes('turn/start'), false);
  } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
});

test('a task worker on Codex: task instructions, no browser (also not the one in ~/.codex/config.toml), no ChatGPT apps', async () => {
  const { root, spec } = setup(); const events: EngineEvent[] = [];
  const mcp = join(root, 'mcp.json');
  writeFileSync(mcp, JSON.stringify({ mcpServers: { company: { command: 'node', args: ['server.ts'] }, browser: { command: 'node', args: ['gateway.ts'] } } }));
  const p = new CodexProcess({ ...spec, mcpConfigFile: mcp, codexMode: 'task', codexModel: 'gpt-6-astra' }, { onEvent: (e) => events.push(e) });
  try {
    p.sendUser('משימה');
    await until(() => events.some((e) => e.kind === 'result'));
    const start = readFileSync(join(root, 'rpc.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.method === 'thread/start').params;
    assert.match(start.developerInstructions, /# Task worker on Codex/);
    assert.match(start.developerInstructions, /Do not touch production/);
    assert.match(start.developerInstructions, /written on Codex \(gpt-6-astra\) and reviewed on Claude/);
    assert.doesNotMatch(start.developerInstructions, /Lean continuity mode/);
    assert.deepEqual(start.config.mcp_servers.browser, { command: 'true', enabled: false });
    assert.equal(start.config.mcp_servers.company.required, true);
    assert.equal(start.config['features.apps'], false);
    assert.equal(start.model, 'gpt-6-astra');
  } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
  // The continuity mode keeps what it had.
  assert.equal(codexMcpConfig(undefined).browser, undefined);
});

test('our hooks go into the thread config on start and on resume; the handoff is theirs to deliver', async () => {
  const { root, spec } = setup(); const events: EngineEvent[] = [];
  mkdirSync(join(root, 'shifts', spec.shift), { recursive: true });
  writeFileSync(join(root, 'shifts', spec.shift, 'prime.json'), JSON.stringify({ handoff: 'HANDOFF-TEXT' }));
  let p = new CodexProcess(spec, { onEvent: (e) => events.push(e) });
  try {
    p.sendUser('command'); p.sendUser('edit', 'later');
    await until(() => events.filter((e) => e.kind === 'result').length === 2);
    assert.ok(events.every((e) => e.kind !== 'result' || !e.isError), 'a checked command and a checked edit pass');
    await p.stop(100);
    p = new CodexProcess({ ...spec, resume: true }, { onEvent: (e) => events.push(e) });
    p.sendUser('שלוש');
    await until(() => events.filter((e) => e.kind === 'result').length === 3);
    const calls = readFileSync(join(root, 'rpc.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => /^thread\/(start|resume)$/.test(x.method));
    assert.deepEqual(calls.map((c) => c.method), ['thread/start', 'thread/resume']);
    for (const { params } of calls) {
      assert.equal(params.config.bypass_hook_trust, true);
      const pre = params.config.hooks.PreToolUse[0];
      assert.equal(pre.hooks[0].command, 'node /h/cli.ts hook PreToolUse --strict');
      assert.equal(pre.hooks[0].onFailure, 'block', 'this spelling: Codex ignores on_failure without a warning');
      assert.ok(['Bash', 'apply_patch'].every((t) => new RegExp(pre.matcher).test(t)));
      assert.equal(params.config.hooks.SessionStart[0].hooks[0].onFailure, 'block');
      assert.doesNotMatch(params.developerInstructions, /HANDOFF-TEXT/);
    }
    assert.deepEqual(calls[0].params.config.hooks, codexHooksConfig(spec.hookCommand!).hooks);
  } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
});

for (const [name, hooks, text, why] of [
  ['a command with no PreToolUse of ours', 'no-pre', 'command', /a command started with no PreToolUse check/],
  ['a file edit with no PreToolUse of ours', 'no-pre', 'edit', /a file edit started with no PreToolUse check/],
  ['no SessionStart hook', 'no-session', 'שלום', /no SessionStart hook ran/],
  ['a SessionStart hook that failed', 'session-failed', 'שלום', /SessionStart hook ended as failed/],
] as const) test(`${name}: the turn is cut and the shift ends as guard_missing`, async () => {
  const { root, spec } = setup(); const events: EngineEvent[] = [];
  const p = new CodexProcess({ ...spec, env: { ...spec.env, CODEX_TEST_HOOKS: hooks } }, { onEvent: (e) => events.push(e) });
  try {
    p.sendUser(text);
    await until(() => p.exited);
    assert.equal(p.failureReason, 'guard_missing');
    const results = events.filter((e) => e.kind === 'result');
    assert.equal(results.length, 1);
    assert.equal(results[0]!.isError, true);
    assert.match(results[0]!.text ?? '', why);
    assert.match(p.stderrTail, why);
    if (hooks !== 'no-session') assert.match(readFileSync(join(root, 'rpc.log'), 'utf8'), /turn\/interrupt/);
    assert.throws(() => p.sendUser('עוד'), /not running/);
  } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
});

test('without the hooks command Codex does not start', async () => {
  const { root, spec } = setup();
  const p = new CodexProcess({ ...spec, hookCommand: undefined });
  try {
    await until(() => p.exited);
    assert.match(p.stderrTail, /does not start without the company hooks/);
  } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
});

test('the review runs on the model from the config, or on the CLI default', () => {
  assert.match(codexTaskInstructions('gpt-x', 'claude-from-config'), /claude -p "<prompt>" --model claude-from-config --permission-mode/);
  assert.match(codexTaskInstructions('gpt-x'), /claude -p "<prompt>" --permission-mode/);
});

const calls = (root: string) => readFileSync(join(root, 'rpc.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => /^(turn|thread\/background)/.test(x.method));

async function live(run: (w: { p: CodexProcess; events: EngineEvent[]; states: string[]; root: string; results: () => EngineEvent[] }) => Promise<void>) {
  const { root, spec } = setup(); const events: EngineEvent[] = []; const states: string[] = [];
  const p = new CodexProcess(spec, { onEvent: (e) => events.push(e), onLifecycle: (e) => states.push(`${e.commandUuid}:${e.state}`) });
  try { await run({ p, events, states, root, results: () => events.filter((e) => e.kind === 'result') }); }
  finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
}

test('a `next` line sent while a command runs is read and answered in the same turn; `later` waits for its own', async () => {
  await live(async ({ p, events, states, root, results }) => {
    p.sendUser('work npm test', 'next', 'a');
    await until(() => events.some((e) => e.kind === 'tool_use'));
    assert.deepEqual(events.filter((e) => e.kind === 'tool_use').map((e) => e.input), [{ command: 'npm test' }]);
    p.sendUser('after', 'later', 'c'); p.sendUser('question', 'next', 'b');
    await until(() => results().length === 2);
    const order = events.filter((e) => ['user_echo', 'result', 'text'].includes(e.kind)).map((e) => (e.kind === 'user_echo' ? e.uuid : e.kind === 'text' ? e.text : e.kind));
    assert.deepEqual(order, ['a', 'b', 'answer: question', 'result', 'c', 'תשובה: after', 'result']);
    assert.deepEqual(states.filter((x) => x.startsWith('b')), ['b:queued', 'b:started']);
    assert.deepEqual(calls(root).map((c) => c.method), ['turn/start', 'turn/steer', 'turn/start']);
  });
});

test('a line sent while Codex writes waits for the text to close', async () => {
  await live(async ({ p, events, root, results }) => {
    p.sendUser('write', 'next', 'a');
    await until(() => events.some((e) => e.kind === 'user_echo'));
    p.sendUser('question', 'next', 'b');
    await until(() => results().length === 1);
    assert.deepEqual(events.filter((e) => e.kind === 'text').map((e) => e.text), ['whole text', 'answer: question']);
    assert.equal(calls(root).filter((c) => c.method === 'turn/steer').length, 1);
  });
});

test('lines Codex refused, or took and dropped when the turn was cut, get a turn of their own: once each, in order', async () => {
  await live(async ({ p, events, states, root, results }) => {
    p.sendUser('hang', 'next', 'a');
    await until(() => states.includes('a:started'));
    p.sendUser('never read 1', 'next', 'b'); p.sendUser('never read 2', 'next', 'c');
    await until(() => calls(root).filter((c) => c.method === 'turn/steer').length === 2);
    assert.ok(!states.includes('b:started'));
    await p.interrupt();
    // `c` is steered into the turn of `b`, which ends without reading it.
    await until(() => results().length === 3);
    assert.deepEqual(calls(root).filter((c) => c.method === 'turn/start').map((c) => c.params.clientUserMessageId), ['a', 'b', 'c']);
    p.sendUser('hang', 'next', 'd');
    await until(() => states.includes('d:started'));
    p.sendUser('refuse', 'next', 'e');
    await until(() => states.includes('e:started'));
    for (const id of ['a', 'b', 'c', 'd', 'e']) assert.equal(events.filter((e) => e.kind === 'user_echo' && e.uuid === id).length, 1, id);
  });
});

test('an interrupt also stops the command that was running; a turn cut before it read its line starts again', async () => {
  await live(async ({ p, events, states, root, results }) => {
    p.sendUser('work npm test', 'next', 'a');
    await until(() => events.some((e) => e.kind === 'tool_use'));
    await p.interrupt();
    assert.deepEqual(calls(root).at(-1)!.params, { threadId: 'thread-test', processId: '77' });
    await until(() => results().length === 1);
    p.sendUser('unread', 'next', 'b');
    await until(() => calls(root).filter((c) => c.method === 'turn/start').length === 2);
    await new Promise((r) => setTimeout(r, 50));
    await p.interrupt();
    await until(() => calls(root).filter((c) => c.method === 'turn/start').length === 3);
    assert.ok(!states.includes('b:started'));
    assert.equal(calls(root).at(-1)!.params.clientUserMessageId, 'b');
  });
});

test('Codex wraps a command in a shell; hq gets the bare line, and anything unclear stays wrapped', () => {
  // The first six as Codex 0.180.0 reported them.
  for (const [wrapped, bare] of [
    ["/bin/bash -lc 'sleep 12; echo done | cat'", 'sleep 12; echo done | cat'],
    ['/bin/bash -lc ls', 'ls'],
    [`/bin/bash -lc "echo \\"it's\\""`, `echo "it's"`],
    [`/bin/bash -lc "printf '%s\\\\n' \\""'$HOME" && ls -la >/dev/null 2>&1'`, `printf '%s\\n' "$HOME" && ls -la >/dev/null 2>&1`],
    [`/bin/bash -lc "git status --short; echo \\"a'b\\" '"'$x'"'"`, `git status --short; echo "a'b" '$x'`],
    [`/bin/bash -lc "cat <<'EOF'\nline 'one' \\"two\\"\nEOF"`, `cat <<'EOF'\nline 'one' "two"\nEOF`],
    ['npm test', 'npm test'],
  ] as const) assert.equal(bareCommand(wrapped), bare);
  for (const odd of ["/bin/bash -lc 'npm test' x", "/bin/bash -lc 'npm test'; rm -rf x", '/bin/bash -lc "npm test $(rm x)"', "/bin/bash -lc 'npm test", '/bin/bash -lc npm test',
    '/bin/bash -lc ', "python -c 'npm test'", "./bash -lc 'npm test'"]) assert.equal(bareCommand(odd), odd);
});

test('an interrupt also stops a command that started while it was asked, and fails when one does not stop', async () => {
  await live(async ({ p, states, root, results }) => {
    p.sendUser('late command', 'next', 'a');
    await until(() => states.includes('a:started'));
    await p.interrupt();
    assert.equal(calls(root).at(-1)!.params.processId, '88');
    await until(() => results().length === 1);
    p.sendUser('stuck command', 'next', 'b');
    await until(() => states.includes('b:started'));
    await assert.rejects(p.interrupt(), /may still be running: cannot stop it/);
  });
});

test('a text that never closes does not hold a line back once a tool runs', async () => {
  await live(async ({ p, events, states }) => {
    p.sendUser('open text', 'next', 'a');
    await until(() => events.some((e) => e.kind === 'tool_use'));
    p.sendUser('question', 'next', 'b');
    await until(() => states.includes('b:started'));
  });
});
