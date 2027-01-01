import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bareCommand, CodexProcess, codexHome, codexHooksConfig, codexMcpConfig, codexTaskInstructions } from '../src/codex-process.ts';
import type { ShiftSpec } from '../src/spec.ts';
import type { EngineEvent } from '@company/shared';

const fake = new URL('./fixtures/fake-codex.mjs', import.meta.url).pathname;
chmodSync(fake, 0o755);
// No deadline of its own (task 2292): a loaded machine takes longer. The 60 s only names a wait that never ends.
async function until(fn: () => boolean) {
  const end = Date.now() + 60_000;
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
    assert.equal(start.config['agents.enabled'], false, 'no subagents: the feature flag alone does not turn them off');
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

test('the plan of a Codex worker is its step list, whole each time; another thread\'s is not', async () => {
  await live(async ({ p, events, results }) => {
    p.sendUser('plan');
    await until(() => results().length === 1);
    assert.deepEqual(events.flatMap((e) => (e.kind === 'steps' ? [e.change] : [])), [
      { op: 'set', steps: [{ title: 'א', state: 'active' }, { title: 'ב', state: 'pending' }] },
      { op: 'set', steps: [{ title: 'א', state: 'done' }, { title: 'ב', state: 'active' }] },
    ]);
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

const result = (events: EngineEvent[], n = 0) => events.filter((e) => e.kind === 'result')[n] as Extract<EngineEvent, { kind: 'result' }>;

test('a turn reports its own tokens in the keys hq reads, and the last call as its context', async () => {
  await live(async ({ p, events, results }) => {
    p.sendUser('two calls'); p.sendUser('two calls', 'later');
    await until(() => results().length === 2);
    for (const n of [0, 1]) assert.deepEqual(result(events, n).usage, { input_tokens: 1600, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 30,
      iterations: [{ input_tokens: 600, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 20 }] });
    assert.equal(result(events).contextWindow, 258400);
  });
});

test('a compaction in a turn is an event with the context before and after, and a failed turn does not bring the old context back', async () => {
  await live(async ({ p, events, results, root }) => {
    p.sendUser('long'); p.sendUser('compact then fail', 'later');
    await until(() => results().length === 2);
    assert.deepEqual(events.filter((e) => e.kind === 'compact')[0], { kind: 'compact', trigger: 'auto', preTokens: 9010, postTokens: 3000 });
    assert.equal((result(events, 0).usage as any).iterations[0].cache_read_input_tokens, 100);
    assert.deepEqual((result(events, 1).usage as any).iterations, []);
    const start = readFileSync(join(root, 'rpc.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.method === 'thread/start').params;
    assert.equal(start.config.model_auto_compact_token_limit, 240_000);
  });
});

test('the configured effort goes with every turn, and none is sent when there is none', async () => {
  for (const effort of ['high', undefined]) {
    const { root, spec } = setup(); const events: EngineEvent[] = [];
    const p = new CodexProcess({ ...spec, effort }, { onEvent: (e) => events.push(e) });
    try {
      p.sendUser('one'); p.sendUser('two', 'later');
      await until(() => events.filter((e) => e.kind === 'result').length === 2);
      assert.deepEqual(calls(root).map((c) => c.params.effort), [effort, effort]);
    } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
  }
});

test('workers get a home of their own: the owner\'s login through links, and nothing else of his', () => {
  const root = mkdtempSync(join(tmpdir(), 'company-codex-'));
  try {
    const owner = join(root, 'owner'), state = join(root, 'state');
    mkdirSync(owner);
    for (const f of ['auth.json', 'AGENTS.md', 'config.toml']) writeFileSync(join(owner, f), f);
    const home = codexHome(state, owner);
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), 'auth.json');
    assert.equal(readlinkSync(join(home, 'auth.lock')), join(owner, 'auth.lock'), 'the lock too, before Codex ever made it');
    assert.ok(!existsSync(join(home, 'AGENTS.md')) && !existsSync(join(home, 'config.toml')));
    rmSync(join(home, 'auth.json')); symlinkSync('/elsewhere', join(home, 'auth.json'));
    codexHome(state, owner); codexHome(state, owner);
    assert.equal(readlinkSync(join(home, 'auth.json')), join(owner, 'auth.json'));
    assert.equal(codexHome(state, home), home);
    assert.equal(readlinkSync(join(home, 'auth.json')), join(owner, 'auth.json'), 'never a link to itself');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** One turn under `before`, then a resume under `after`. */
async function resumed(after: string, env: Record<string, string>, run: (w: { p: CodexProcess; events: EngineEvent[]; states: string[]; methods: () => string[]; held: () => string; first: string }) => Promise<void>) {
  const { root, spec } = setup(); const events: EngineEvent[] = []; const states: string[] = [];
  const file = join(root, 'system.md'); writeFileSync(file, 'contract 1');
  const held = () => JSON.parse(readFileSync(join(root, 'shifts', spec.shift, 'codex-thread.json'), 'utf8')).prompt;
  let p = new CodexProcess({ ...spec, appendSystemPromptFile: file }, { onEvent: (e) => events.push(e) });
  try {
    p.sendUser('one');
    await until(() => events.some((e) => e.kind === 'result'));
    await p.stop(100);
    const first = held();
    events.length = 0; rmSync(join(root, 'rpc.log'));
    writeFileSync(file, after);
    // The background of codex/lean is new at every start, and is not a changed contract.
    writeFileSync(join(root, 'shifts', spec.shift, 'codex-continuity.txt'), `background ${Math.random()}`);
    p = new CodexProcess({ ...spec, resume: true, appendSystemPromptFile: file, env: { ...spec.env, ...env } },
      { onEvent: (e) => events.push(e), onLifecycle: (e) => states.push(`${e.commandUuid}:${e.state}`) });
    p.sendUser('two', 'next', 'b');
    await run({ p, events, states, held, first,
      methods: () => readFileSync(join(root, 'rpc.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).method).filter((m) => /^(turn|thread\/(compact|resume))/.test(m)) });
  } finally { await p.stop(100); rmSync(root, { recursive: true, force: true }); }
}
const oneResult = (events: EngineEvent[]) => until(() => events.some((e) => e.kind === 'result'));

test('a resume under a changed contract compacts before its first turn, once; the same contract does not', async () => {
  await resumed('contract 2', {}, async ({ p, events, methods, held, first }) => {
    await oneResult(events);
    assert.notEqual(held(), first);
    p.sendUser('three');
    await until(() => events.filter((e) => e.kind === 'result').length === 2);
    assert.deepEqual(methods(), ['thread/resume', 'thread/compact/start', 'turn/start', 'turn/start']);
    assert.deepEqual(events.filter((e) => ['init', 'compact', 'user_echo', 'result'].includes(e.kind)).map((e) => e.kind),
      ['init', 'compact', 'user_echo', 'result', 'init', 'user_echo', 'result']);
    // Only what this run used: the thread already had 50,000 tokens behind it.
    assert.equal((result(events).usage as any).input_tokens, 0);
  });
  await resumed('contract 1', {}, async ({ events, methods, held, first }) => {
    await oneResult(events);
    assert.equal(held(), first);
    assert.deepEqual(methods(), ['thread/resume', 'turn/start']);
  });
});

for (const [how, why] of [['fail', /usage limit/], ['empty', /did not compact/]] as const) test(`a compaction that ends as "${how}" fails the message out loud, and no turn runs under the old contract`, async () => {
  await resumed('contract 2', { CODEX_TEST_COMPACT: how }, async ({ events, states, methods, held, first }) => {
    await oneResult(events);
    assert.equal(result(events).isError, true);
    assert.match(result(events).text ?? '', why);
    assert.ok(states.includes('b:unread') && !states.includes('b:started'));
    assert.equal(held(), first, 'the next message tries again');
    assert.ok(!methods().includes('turn/start'));
  });
});

test('an interrupt during that compaction loses nothing: it compacts again, and the message gets its turn', async () => {
  await resumed('contract 2', { CODEX_TEST_COMPACT: 'hang' }, async ({ p, events, states, methods }) => {
    await until(() => events.some((e) => e.kind === 'init'));
    await new Promise((r) => setTimeout(r, 50));
    await p.interrupt();
    await until(() => events.filter((e) => e.kind === 'result').length === 2);
    assert.equal(result(events).interrupted, true);
    assert.equal(result(events, 1).isError, false);
    assert.deepEqual(methods(), ['thread/resume', 'thread/compact/start', 'turn/interrupt', 'thread/compact/start', 'turn/start']);
    assert.equal(states.filter((x) => x === 'b:started').length, 1);
  });
});

test('an interrupt that meets the end of that compaction still cuts: the message waits for the next turn, and nothing stays blocked', async () => {
  await resumed('contract 2', { CODEX_TEST_COMPACT: 'late' }, async ({ p, events, states, methods, held, first }) => {
    await until(() => events.some((e) => e.kind === 'init') && methods().includes('thread/compact/start'));
    await new Promise((r) => setTimeout(r, 50));
    const from = Date.now();
    await p.interrupt();
    assert.ok(Date.now() - from < 1500, 'the interrupt saw the turn end');
    assert.notEqual(held(), first, 'the contract is in all the same');
    await until(() => events.filter((e) => e.kind === 'result').length === 2);
    assert.equal(result(events).interrupted, true);
    assert.deepEqual(methods(), ['thread/resume', 'thread/compact/start', 'turn/interrupt', 'turn/start']);
    p.sendUser('hang', 'next', 'c');
    await until(() => states.includes('c:started'));
    p.sendUser('question', 'next', 'd');
    await until(() => states.includes('d:started'));
    assert.equal(methods().at(-1), 'turn/steer');
  });
});

test('a conversation Codex does not hold: the start fails with the words hq opens a new shift for', async () => {
  await resumed('contract 1', { CODEX_TEST_RESUME: 'missing' }, async ({ p }) => {
    await until(() => p.exited);
    assert.match(p.stderrTail, /no rollout found for thread id/);
  });
});

test('the instructions say they win over what an earlier version left in the summary', async () => {
  await live(async ({ p, results, root }) => {
    p.sendUser('one');
    await until(() => results().length === 1);
    const start = readFileSync(join(root, 'rpc.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.method === 'thread/start').params;
    assert.match(start.developerInstructions, /These instructions are the current ones[^\n]*only this version is in force\.$/);
  });
});
