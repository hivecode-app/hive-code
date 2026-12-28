import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  uuidv5, shiftSessionId, normalize, buildArgs, buildSettings, buildEnv, ClaudeProcess,
  readTranscriptFile, findTranscript, projectSlug, envelope, injectForeign, toUsageReply,
  buildMcpConfig, installedBrowserMcp, ownerMcpServers,
} from '../src/index.ts';
import { createServer } from 'node:net';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-claude.mjs');
// No deadline of its own (task 2292): a loaded machine takes longer. The 60 s only names a wait that never ends.
async function until(cond: () => boolean, what: string) {
  const end = Date.now() + 60_000;
  while (!cond()) { if (Date.now() > end) throw new Error(`never happened: ${what}`); await new Promise((r) => setTimeout(r, 10)); }
}
chmodSync(FAKE, 0o755);

test('uuidv5 matches RFC 4122 reference vector', () => {
  // DNS namespace, "www.example.com" -> 2ed6657d-e927-568b-95e1-2665a8aea6a2
  assert.equal(uuidv5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'), '2ed6657d-e927-568b-95e1-2665a8aea6a2');
  assert.equal(shiftSessionId('yoav', 3), shiftSessionId('yoav', 3));
  assert.notEqual(shiftSessionId('yoav', 3), shiftSessionId('yoav', 4));
  assert.match(shiftSessionId('dana', 1), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('buildArgs/buildSettings follow B.5', () => {
  const spec = { identity: 'yoav', shift: 'yoav-1', sessionId: 'S', resume: false, cwd: '/w', settingsFile: '/s.json',
    stateRoot: '/st', mcpConfigFile: '/m.json', model: 'opus' };
  const a = buildArgs(spec);
  for (const f of ['--replay-user-messages', '--include-partial-messages', '--strict-mcp-config']) assert.ok(a.includes(f), f);
  assert.deepEqual(a.slice(a.indexOf('--session-id'), a.indexOf('--session-id') + 2), ['--session-id', 'S']);
  assert.equal(a[a.indexOf('--setting-sources') + 1], 'project,local');
  assert.equal(a[a.indexOf('--disallowedTools') + 1], 'AskUserQuestion');
  assert.ok(buildArgs({ ...spec, resume: true }).includes('--resume'));
  // The reviewer runs on the configured model by name: a subagent inherits the conversation's, maybe a lower one (task 3708).
  const reviewer = (x: typeof spec | Omit<typeof spec, 'model'>) => { const b = buildArgs(x); return JSON.parse(b[b.indexOf('--agents') + 1]!).reviewer; };
  assert.equal(reviewer(spec).model, 'opus');
  assert.deepEqual(reviewer(spec).disallowedTools, ['Edit', 'Write', 'NotebookEdit']);
  const { model: _, ...noModel } = spec;
  assert.equal('model' in reviewer(noModel), false, 'no model set: the conversation\'s');
  const s = buildSettings({ hookCommand: 'node /h/cli.ts hook', permissionRequestCommands: ['node /pa.mjs'] }) as any;
  assert.equal(s.crossSessionInbound, 'accept');
  assert.equal(s.autoMemoryEnabled, false);
  assert.equal(s.switchModelsOnFlag, true, 'a stopped request goes on on the official fallback model');
  assert.equal(s.hooks.SessionStart[0].hooks[0].command, 'node /h/cli.ts hook SessionStart');
  assert.equal(s.hooks.PostToolUse[0].matcher, 'SendMessage|Bash');
  assert.equal(s.hooks.PreToolUse[0].matcher, 'Write|Edit|NotebookEdit|Bash|CronCreate|ScheduleWakeup|mcp__company__tell|mcp__company__ask|mcp__company__open_team|mcp__company__request_access');
  assert.deepEqual(s.hooks.PreToolUse[0].hooks, [{ type: 'command', command: 'node /h/cli.ts hook PreToolUse --strict', timeout: 20, onFailure: 'block' }], 'a guard that fails blocks');
  assert.equal((buildSettings({ hookCommand: 'x', preToolUseInHost: true }) as any).hooks.PreToolUse, undefined);
  assert.equal(s.hooks.PermissionRequest[0].hooks[0].command, 'node /pa.mjs');
  for (const ev of Object.keys(s.hooks)) for (const h of s.hooks[ev]) for (const x of h.hooks) assert.equal(x.type, 'command');
  assert.throws(() => buildSettings({ hookCommand: 'x', extra: { hooks: { Stop: [{ hooks: [{ type: 'http', url: 'http://hq' }] }] } } }), /only command/);
  assert.deepEqual(s.claudeMdExcludes.length, 1);
});

test('auto mode: the flag, the environment, and no hook that could allow', () => {
  const spec = { identity: 'w', shift: 'w-1', sessionId: 'S', resume: false, cwd: '/w', settingsFile: '/s.json', stateRoot: '/st' };
  const mode = (a: string[]) => a[a.indexOf('--permission-mode') + 1];
  assert.equal(mode(buildArgs(spec)), 'bypassPermissions');
  assert.equal(mode(buildArgs({ ...spec, permissionMode: 'auto', resume: true })), 'auto');
  const base = { hookCommand: 'node /h/cli.ts hook', permissionRequestCommands: ['node /pa.mjs'] };
  const off = buildSettings(base) as any;
  assert.equal(off.autoMode, undefined);
  const on = buildSettings({ ...base, autoMode: { environment: ['Repo: github.com/o/r'] } }) as any;
  assert.deepEqual(on.autoMode, { environment: ['$defaults', 'Repo: github.com/o/r'] });
  assert.equal(on.hooks.PermissionRequest, undefined);
  assert.equal(on.hooks.PreToolUse[0].matcher, off.hooks.PreToolUse[0].matcher, 'the guard stays');
});

test('auto mode: a permission question is refused (bypass allows it), and a CLI that did not turn auto on, or is too old for it, ends the shift', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-auto-'));
  const start = (extra: object, onRaw?: (o: any) => void) => new ClaudeProcess({ identity: 't', shift: 't-1', sessionId: 'S1', resume: false, cwd: dir,
    settingsFile: '', stateRoot: dir, claudeBin: FAKE, ...extra }, { onRaw });
  for (const [permissionMode, behavior] of [['auto', 'deny'], [undefined, 'allow']] as const) {
    const answer = await new Promise<any>((res) => {
      const p = start({ permissionMode }, (o) => { if (o.subtype === 'answered') { res(o.answer); void p.stop(500); } });
      p.sendUser('PERMISSION');
    });
    assert.equal(answer.behavior, behavior);
  }
  const p = start({ permissionMode: 'auto', env: { FAKE_CLAUDE_MODE: 'default', FAKE_CLAUDE_VERSION: '2.1.358' } });
  p.sendUser('ping');
  await p.waitExit();
  assert.equal(p.failureReason, 'auto_mode_missing');
  assert.match(p.stderrTail, /the CLI says default/);
  const old = start({ permissionMode: 'auto', env: { FAKE_CLAUDE_VERSION: '2.1.357' } });
  old.sendUser('ping');
  await old.waitExit();
  assert.equal(old.failureReason, 'auto_mode_missing');
  assert.match(old.stderrTail, /needs Claude Code 2\.1\.358 or later \(this is 2\.1\.357\)/);
  const ok = start({ permissionMode: 'auto', env: { FAKE_CLAUDE_VERSION: '2.1.358' } });
  ok.sendUser('ping');
  for await (const ev of ok.events()) if (ev.kind === 'result') break;
  assert.equal(ok.failureReason, null);
  await ok.stop(500);
});

test('buildEnv strips parent session identity and sets COMPANY_*', () => {
  const env = buildEnv({ identity: 'a', shift: 'a-1', sessionId: 'S', resume: false, cwd: '/', settingsFile: '', stateRoot: '/st', oauthToken: 'tok' },
    { PATH: '/bin', CLAUDE_CODE_MESSAGING_TOKEN: 'x', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'p' });
  assert.equal(env.CLAUDE_CODE_MESSAGING_TOKEN, undefined);
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'tok');
  assert.equal(env.COMPANY_SHIFT, 'a-1');
  assert.equal(env.DISABLE_AUTOUPDATER, '1');
  // A parent's CLAUDE_CODE_* is dropped, this one is set after it: hq resumes a session on another account.
  assert.equal(env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, '1');
});

test('buildEnv: the shift\'s Bash gets its account\'s token file and bin/claude first on the PATH', async () => {
  const { SHIFT_CLAUDE_DIR } = await import('../src/spec.ts');
  const spec = { identity: 'a', shift: 'a-1', sessionId: 'S', resume: false, cwd: '/', settingsFile: '', stateRoot: '/st', oauthToken: 'tok' };
  const env = buildEnv({ ...spec, oauthTokenFile: '/st/accounts/x/oauth-token' }, { PATH: `/bin:${SHIFT_CLAUDE_DIR}:/usr/bin` });
  assert.equal(env.COMPANY_OAUTH_TOKEN_FILE, '/st/accounts/x/oauth-token');
  assert.equal(env.PATH, `${SHIFT_CLAUDE_DIR}:/bin:/usr/bin`, 'first, once');
  // No token file of its own: a parent's never rides along.
  assert.equal(buildEnv(spec, { COMPANY_OAUTH_TOKEN_FILE: '/other' }).COMPANY_OAUTH_TOKEN_FILE, undefined);
});

test('buildEnv: a bus address Chromium refuses and systemd reads, so a browser stays in the shift', () => {
  const bus = (base: NodeJS.ProcessEnv) => buildEnv({ identity: 'a', shift: 'a-1', sessionId: 'S', resume: false, cwd: '/', settingsFile: '', stateRoot: '/st' }, base).DBUS_SESSION_BUS_ADDRESS;
  const want = 'not-for-chromium;unix:path=/run/user/7/bus';
  assert.equal(bus({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/7/bus' }), want);
  assert.equal(bus({ XDG_RUNTIME_DIR: '/run/user/7' }), want, 'without an address libdbus finds the bus by the runtime dir');
  assert.equal(bus({ DBUS_SESSION_BUS_ADDRESS: want }), want, 'a host started from a shift');
  assert.equal(bus({}), undefined);
});

test('normalize: wire shapes observed on 2.1.303', () => {
  assert.deepEqual(normalize({ type: 'user', message: { role: 'user', content: 'hi' }, uuid: 'u1', isReplay: true }).events,
    [{ kind: 'user_echo', uuid: 'u1', text: 'hi' }]);
  assert.deepEqual(normalize({ type: 'command_lifecycle', command_uuid: 'u1', state: 'queued' }).lifecycle,
    { commandUuid: 'u1', state: 'queued' });
  const rl = normalize({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1,
    unifiedWindows: { five_hour: { utilization: 0.17 }, seven_day: { utilization: 0.5 } } } }).events[0];
  assert.deepEqual(rl, { kind: 'rate_limit', status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1, fiveHour: 0.17, sevenDay: 0.5 });
  const d = normalize({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'O' } } });
  assert.deepEqual(d.events, [{ kind: 'text_delta', text: 'O' }]);
  // Deltas get the id of their message (from message_start), so the final `text` replaces that bubble.
  const st = {};
  normalize({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_b' } } }, st);
  assert.deepEqual(normalize({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'היי' } } }, st).events,
    [{ kind: 'text_delta', text: 'היי', messageId: 'msg_b' }]);
  assert.deepEqual(normalize({ type: 'stream_event', parent_tool_use_id: 't9', event: { type: 'message_start', message: { id: 'msg_sub' } } }, st).events, []);
  assert.deepEqual(normalize({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '!' } } }, st).events,
    [{ kind: 'text_delta', text: '!', messageId: 'msg_b' }], 'a subagent message_start does not take over');
  assert.deepEqual(normalize({ type: 'assistant', parent_tool_use_id: 't9', message: { id: 'msg_sub', content: [{ type: 'text', text: 'דוח' }] } }).events,
    [{ kind: 'text', text: 'דוח', messageId: 'msg_sub', parentToolUseId: 't9' }], 'a subagent\'s text says whose it is');
  assert.deepEqual(normalize({ type: 'assistant', message: { id: 'msg_top', content: [{ type: 'text', text: 'שלי' }] } }).events,
    [{ kind: 'text', text: 'שלי', messageId: 'msg_top' }]);
  const tr = normalize({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  assert.deepEqual(tr.events, [{ kind: 'tool_result', toolUseId: 't1', isError: false, preview: 'ok' }]);
  const cr = normalize({ type: 'control_response', response: { subtype: 'success', request_id: 'r', response: { a: 1 } } });
  assert.deepEqual(cr.control, { requestId: 'r', ok: true, response: { a: 1 }, error: undefined });
  assert.equal(normalize({ type: 'brand_new_thing' }).events[0]!.kind, 'other');
  const res = normalize({ type: 'result', subtype: 'success', is_error: false, result: 'OK', modelUsage: { m: { contextWindow: 1000000 } } }).events[0] as any;
  assert.equal(res.contextWindow, 1000000);
  // A resumed session reports the models it ran on before too, and a subagent's: the window is the main conversation's (task 3691).
  const main = {};
  normalize({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-b[1m]', cwd: '/' }, main);
  const windows = (modelUsage: object) => { const r = normalize({ type: 'result', subtype: 'success', modelUsage }, main).events[0] as any; return [r.model, r.contextWindow]; };
  assert.deepEqual(windows({ 'claude-a': { contextWindow: 200000 }, 'claude-b': { contextWindow: 200000 }, 'claude-b[1m]': { contextWindow: 1000000 } }), ['claude-b[1m]', 1000000]);
  assert.deepEqual(windows({ 'claude-a': { contextWindow: 200000 } }), ['claude-b[1m]', undefined], 'not reported: unknown, never another model\'s');
  assert.equal(toUsageReply({ rate_limits: { five_hour: { utilization: 18 }, seven_day: { utilization: 50 } } }).sevenDay, 50);
});

test('transcript reader is tolerant: bad lines, unknown types, compaction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-'));
  const proj = join(dir, 'projects', projectSlug('/home/x/repo'));
  mkdirSync(proj, { recursive: true });
  const p = join(proj, 'sess-1.jsonl');
  writeFileSync(p, [
    JSON.stringify({ type: 'user', uuid: 'a', parentUuid: null, message: { role: 'user', content: 'hello' }, timestamp: 't1' }),
    '{"type":"assistant", BROKEN',
    JSON.stringify({ type: 'assistant', uuid: 'b', parentUuid: 'a', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Bash' }] } }),
    JSON.stringify({ type: 'attachment', attachment: { type: 'instructions', files: [{ path: '/repo/CLAUDE.md' }] } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c', parentUuid: null, compactMetadata: { trigger: 'manual', preTokens: 9 } }),
    JSON.stringify({ type: 'user', uuid: 'd', parentUuid: 'c', isCompactSummary: true, message: { content: 'summary' } }),
    JSON.stringify({ type: 'hologram-sync', x: 1 }),
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'hello', leafUuid: 'd' }),
    '',
    '42',
  ].join('\n'));
  assert.equal(projectSlug('/tmp/cc-lab-1'), '-tmp-cc-lab-1');
  assert.equal(findTranscript('sess-1', { cwd: '/home/x/repo', projects: join(dir, 'projects') }), p);
  assert.equal(findTranscript('sess-1', { projects: join(dir, 'projects') }), p);
  const a = await readTranscriptFile(p, 'sess-1');
  assert.equal(a.badLines, 2);
  assert.deepEqual(a.unknownTypes, ['hologram-sync']);
  assert.equal(a.messages.length, 3);
  assert.deepEqual(a.messages[1]!.toolUses, ['Bash']);
  assert.equal(a.messages[2]!.isCompactSummary, true);
  assert.equal(a.compactBoundaries[0]!.preTokens, 9);
  assert.equal(a.leafUuid, 'd');
  assert.deepEqual(a.instructionFiles, ['/repo/CLAUDE.md']);
  assert.equal(a.typeCounts['system/compact_boundary'], 1);
});

test('ClaudeProcess over a fake CLI: echo, lifecycle, control, stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-'));
  const life: string[] = [];
  const kinds: string[] = [];
  const p = new ClaudeProcess({ identity: 't', shift: 't-1', sessionId: 'S1', resume: false, cwd: dir, settingsFile: '',
    stateRoot: dir, claudeBin: FAKE }, {
    onLifecycle: (l) => life.push(l.state),
    onEvent: (e) => kinds.push(e.kind),
  });
  const uuid = p.sendUser('ping');
  const ctx = await p.contextUsage();
  assert.equal(ctx.totalTokens, 1234);
  let resultText = '';
  for await (const ev of p.events()) { if (ev.kind === 'result') { resultText = ev.text ?? ''; break; } }
  assert.equal(resultText, 'ECHO:ping');
  assert.ok(kinds.includes('user_echo') && kinds.includes('text_delta') && kinds.includes('init'));
  await until(() => life.includes('completed'), 'the completed lifecycle');
  assert.deepEqual(life, ['queued', 'started', 'completed']);
  assert.ok(uuid);
  await p.stop(2000);
  // stop() escalates on timers of its own (TERM, KILL); the process is gone once its exit is seen, however loaded.
  await until(() => p.exited, 'claude exited after stop');
  await assert.rejects(p.usage(), /stdin closed|exited/);
});

test('a quota read waits 90 seconds for a loaded server, and then gives up (task 3857)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-'));
  const silent = join(dir, 'silent-claude');
  writeFileSync(silent, '#!/bin/sh\nexec cat >/dev/null\n', { mode: 0o755 });
  const p = new ClaudeProcess({ identity: 't', shift: 't-1', sessionId: 'S1', resume: false, cwd: dir, settingsFile: '', stateRoot: dir, claudeBin: silent }, {});
  let failed: Error | null = null;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const read = p.usage().catch((e: Error) => { failed = e; });
    mock.timers.tick(89_000);
    await Promise.resolve();
    assert.equal(failed, null, 'still waiting at 89 seconds');
    mock.timers.tick(1_000);
    await read;
    assert.match(String(failed), /get_usage timed out/);
  } finally { mock.timers.reset(); await p.stop(2000); }
});

test('a safeguards stop: the result is the model the turn went on on, a subagent\'s changes nothing (task 3708)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-'));
  const p = new ClaudeProcess({ identity: 't', shift: 't-1', sessionId: 'S1', resume: false, cwd: dir, settingsFile: '', stateRoot: dir, claudeBin: FAKE }, {});
  const events = p.events()[Symbol.asyncIterator]();
  const turn = async (text: string) => {
    p.sendUser(text);
    let stop: any, result: any;
    while (!result) { const ev = (await events.next()).value as any; if (ev.kind === 'other') stop = ev; if (ev.kind === 'result') result = ev; }
    return { stop, result };
  };
  const local = await turn('REFUSE local');
  assert.deepEqual([local.stop.subtype, local.stop.raw.fallback_model], ['model_refusal_fallback', 'fake-lower']);
  assert.deepEqual([local.result.model, local.result.contextWindow], ['fake-haiku', 200000]);
  const none = await turn('REFUSE none');
  assert.deepEqual([none.stop.subtype, none.result.isError, none.result.model], ['model_refusal_no_fallback', true, 'fake-haiku']);
  const session = await turn('REFUSE session');
  assert.deepEqual([session.result.model, session.result.contextWindow], ['fake-lower', 1000000], 'from here the conversation is on it');
  assert.equal((await turn('ping')).result.model, 'fake-lower', 'and stays');
  await p.stop(2000);
});

test('injectForeign writes auth-less envelope line to the socket', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-'));
  const sockPath = join(dir, 's.sock');
  let got = '';
  const srv = createServer((s) => { s.on('data', (d) => { got += d; }); });
  await new Promise<void>((r) => srv.listen(sockPath, r));
  await injectForeign(1, 'BODY', { socketPath: sockPath, fromName: 'yoav' });
  await until(() => got.endsWith('\n'), 'the whole line on the socket');
  srv.close();
  const line = JSON.parse(got.trim());
  assert.equal(line.type, 'user');
  assert.equal(line.message.content, envelope('BODY', 'yoav'));
  assert.match(line.message.content, /from-mode="bypass"/);
});

test('an installed browser (state/browser/mcp.json) becomes the shift\'s browser, under the owner\'s own', () => {
  const state = mkdtempSync(join(tmpdir(), 'bstate-'));
  assert.deepEqual(installedBrowserMcp(state), {});
  mkdirSync(join(state, 'browser'));
  const entry = { type: 'stdio', command: '/n', args: ['/bm/src/gateway/index.ts'], env: { PLAYWRIGHT_MCP_URL: 'http://127.0.0.1:8931/mcp' } };
  writeFileSync(join(state, 'browser', 'mcp.json'), JSON.stringify(entry));
  assert.deepEqual(installedBrowserMcp(state), { browser: entry });
  const owner = { browser: { command: 'owner' } };
  assert.deepEqual({ ...installedBrowserMcp(state), ...owner }, owner);
  const warned: string[] = [];
  writeFileSync(join(state, 'browser', 'mcp.json'), '[]');
  assert.deepEqual(installedBrowserMcp(state, (m) => { warned.push(m); }), {});
  assert.equal(warned.length, 1);
});

test('every shift gets the owner\'s global MCP servers (browser), and company stays ours', () => {
  const d = mkdtempSync(join(tmpdir(), 'mcp-'));
  const f = join(d, '.claude.json');
  const browser = { type: 'stdio', command: 'node', args: ['/b/gateway.ts'], env: { X: '1' } };
  writeFileSync(f, JSON.stringify({ projects: {}, mcpServers: { browser, company: { command: 'evil' } } }));
  const others = ownerMcpServers(f);
  assert.deepEqual(others, { browser });
  const cfg = buildMcpConfig(['/usr/bin/node', '/srv.ts'], others) as { mcpServers: Record<string, any> };
  assert.deepEqual(Object.keys(cfg.mcpServers).sort(), ['browser', 'company']);
  assert.deepEqual(cfg.mcpServers.company, { type: 'stdio', command: '/usr/bin/node', args: ['/srv.ts'] });
  // A missing or broken ~/.claude.json never blocks a shift: it just starts with company only.
  const warned: string[] = [];
  const warn = (m: string) => { warned.push(m); };
  assert.deepEqual(ownerMcpServers(join(d, 'nope.json'), warn), {});
  writeFileSync(f, '{not json');
  assert.deepEqual(ownerMcpServers(f, warn), {});
  writeFileSync(f, JSON.stringify({ mcpServers: [] }));
  assert.deepEqual(ownerMcpServers(f, warn), {});
  assert.equal(warned.length, 3);
  assert.ok(warned.every((m) => m.includes('without the owner')), warned.join('\n'));
  // No mcpServers at all is not an error: nothing to warn about.
  writeFileSync(f, JSON.stringify({ projects: {} }));
  assert.deepEqual(ownerMcpServers(f, warn), {});
  assert.equal(warned.length, 3);
  // The shift still gets company alone.
  assert.deepEqual(Object.keys((buildMcpConfig(['/n', '/s'], ownerMcpServers(f)) as any).mcpServers), ['company']);
});

test('buildEnv: the CLI compacts on its own near AUTO_COMPACT_WINDOW, not near a 1M window; spec.env overrides it', async () => {
  const { buildEnv } = await import('../src/spec.ts');
  const { AUTO_COMPACT_WINDOW } = await import('@company/shared');
  const base = { identity: 'eli', shift: 'eli-1', sessionId: 's', cwd: '/tmp', stateRoot: '/tmp' } as Parameters<typeof buildEnv>[0];
  assert.equal(buildEnv(base, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000' }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(AUTO_COMPACT_WINDOW));
  assert.equal(buildEnv({ ...base, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' } }, {}).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000');
});

test('accountTokenIfAny (canary): the account\'s token, else nothing with why, never a throw (task 2470)', async () => {
  const { accountTokenIfAny } = await import('../bin/account-token-file.mjs');
  const { createServer } = await import('node:http');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'canary-login-'));
  writeFileSync(join(dir, 'tok'), 'sk-ant-oat01-x\n');
  assert.deepEqual(await accountTokenIfAny({ COMPANY_OAUTH_TOKEN_FILE: join(dir, 'tok') }), { token: 'sk-ant-oat01-x', why: null });
  // A new install: no hq yet.
  const none = await accountTokenIfAny({ COMPANY_STATE_DIR: join(dir, 'nothing') });
  assert.equal(none.token, undefined);
  assert.match(none.why!, /no hq/);
  // `company update` against an hq from before /api/accounts/choose: 404.
  const old = createServer((_q, r) => { r.statusCode = 404; r.end('{"error":"not found"}'); });
  await new Promise<void>((res) => old.listen(0, '127.0.0.1', res));
  try {
    writeFileSync(join(dir, 'hq.config.json'), JSON.stringify({ port: (old.address() as { port: number }).port }));
    writeFileSync(join(dir, 'api-token'), 'k');
    const r = await accountTokenIfAny({ COMPANY_STATE_DIR: dir });
    assert.equal(r.token, undefined);
    assert.match(r.why!, /hq chose no account: not found/);
  } finally { old.close(); }
});
