#!/usr/bin/env node
// Fast canary subset of adapter/contract.yaml (B.6): one haiku shift and a crashed one, ~60-90s.
// usage: node scripts/canary.mjs [--bin <claude>] [--model haiku] [--json] [--keep] [--guard host|command]
// Exit code 0 = all fast checks passed. Never touches the owner's sessions or
// settings: runs in ~/.local/state/agent-company/lab/canary with
// --setting-sources project,local and a generated --settings file.
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  ClaudeProcess, buildSettings, consumedLines, injectForeign, readTranscript, readLiveSession, resolveClaudeBin, PINNED_VERSION,
} from '../packages/adapter/src/index.ts';
import { accountTokenIfAny } from '../packages/adapter/bin/account-token-file.mjs';
import { preToolUse } from '../packages/hooks/src/index.ts';
import { companyServer } from '../packages/mcp-company/src/index.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values: opt } = parseArgs({ options: {
  bin: { type: 'string' }, model: { type: 'string', default: 'haiku' }, json: { type: 'boolean', default: false },
  keep: { type: 'boolean', default: false }, expect: { type: 'string' },
  guard: { type: 'string', default: 'host' },   // host | command: who answers PreToolUse (host: the company tools too)
} });
const bin = opt.bin ?? resolveClaudeBin();
const lab = join(homedir(), '.local/state/agent-company/lab/canary');
const cwd = join(lab, 'ws');
const stateRoot = join(lab, 'state');
const shift = 'canary-1';
const shiftDirPath = join(stateRoot, 'shifts', shift);
rmSync(stateRoot, { recursive: true, force: true });
mkdirSync(cwd, { recursive: true });
mkdirSync(shiftDirPath, { recursive: true });

const results = new Map();
const t0 = Date.now();
const ms = () => Date.now() - t0;
function mark(id, ok, detail = '') { if (!results.has(id)) results.set(id, { ok, detail: String(detail).slice(0, 140), at: ms() }); }
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} timeout ${ms}ms`)), ms))]);

// ---- binary
let version = null;
try { version = /(\d+\.\d+\.\d+)/.exec(execFileSync(bin, ['--version'], { encoding: 'utf8', env: { ...process.env, DISABLE_AUTOUPDATER: '1' } }))?.[1] ?? null; } catch { /* */ }
mark('binary_version', !!version && (!opt.expect || version === opt.expect), `${version} (pinned ${PINNED_VERSION})`);

// ---- prime + settings
const codeword = `ZEBRA-${randomUUID().slice(0, 6).toUpperCase()}`;
writeFileSync(join(shiftDirPath, 'prime.json'), JSON.stringify({
  v: 1, shift, identity: 'canary', updatedAt: new Date().toISOString(),
  handoff: `The canary codeword for this shift is ${codeword}.`,
}));
const hookCli = join(repo, 'packages/hooks/src/cli.ts');
const settingsFile = join(shiftDirPath, 'settings.json');
writeFileSync(settingsFile, JSON.stringify(buildSettings({
  hookCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookCli)} hook`, postToolUseMatcher: 'Bash', preToolUseInHost: opt.guard === 'host',
})));

// ---- one shift
const sessionId = randomUUID();
const lifecycle = new Map();     // uuid -> [states]
const echoes = new Set();
let init = null;
let sawDeltaBeforeAssistant = null;
let rateOk = null;
let peerHold = null;
const waiters = [];
const onEvent = (ev) => {
  if (ev.kind === 'init') init ??= ev;
  if (ev.kind === 'text_delta' && sawDeltaBeforeAssistant === null) sawDeltaBeforeAssistant = true;
  if (ev.kind === 'text' && sawDeltaBeforeAssistant === null) sawDeltaBeforeAssistant = false;
  if (ev.kind === 'user_echo') echoes.add(ev.uuid);
  // A window that is not running is left out of the event (no five_hour before the first use in 5 hours): any one is enough.
  if (ev.kind === 'rate_limit') {
    const ws = [ev.fiveHour, ev.sevenDay].filter((x) => typeof x === 'number');
    if (ws.length) rateOk = ws.every((x) => x >= 0 && x <= 1);
  }
  if (ev.kind === 'peer_hold') peerHold = ev;
  for (const w of [...waiters]) if (w.pred(ev)) { waiters.splice(waiters.indexOf(w), 1); w.res(ev); }
};
const onLifecycle = (l) => { const a = lifecycle.get(l.commandUuid) ?? []; a.push(l.state); lifecycle.set(l.commandUuid, a); };
const next = (pred, ms, what) => withTimeout(new Promise((res) => waiters.push({ pred, res })), ms, what);

// On an account of the company, as a shift: the adapter drops the caller's CLAUDE_CODE_*. No account yet (a new install,
// an older hq during `company update`): the CLI's own login, as before.
const { token: oauthToken, why } = await accountTokenIfAny();
if (why) console.error(`canary: ${why}; running on the CLI's own login`);

// The company tools answered in this process (engine.hostMcp), next to the guard; --guard command stays the default route, with
// no `initialize`. No hq here: what they write stays in the WAL.
const company = opt.guard !== 'host' ? null : companyServer({ COMPANY_STATE_DIR: stateRoot, COMPANY_SHIFT: shift, COMPANY_IDENTITY: 'canary', COMPANY_HOME: cwd }, () => {});

const p = new ClaudeProcess({
  identity: 'canary', shift, sessionId, resume: false, cwd, settingsFile, stateRoot, claudeBin: bin, model: opt.model, oauthToken,
}, {
  onEvent,
  ...(opt.guard === 'host' ? { preToolUse: (input) => preToolUse(input, { env: process.env, stateRoot, shift, strict: true }) } : {}),
  ...(company ? { mcpServers: { company: company.handle } } : {}),
  onLifecycle,
});

try {
  // get_usage before any prompt (no inference)
  try {
    const u = await p.usage();
    const f = u?.rate_limits?.five_hour?.utilization, s = u?.rate_limits?.seven_day?.utilization;
    // five_hour is null while no 5-hour window is open (an account that has not been used in 5 hours).
    // A setup token (the account's, below hq) reads no quota numbers, and the answer says so.
    const none = !!oauthToken && u?.rate_limits_available === false && u.rate_limits === null;
    mark('get_usage', none || ((typeof f === 'number' || f == null) && typeof s === 'number'),
      none ? 'answered; a setup token reads no quota' : `5h=${f ?? '-'}% 7d=${s}% keys=${Object.keys(u ?? {})}`);
  } catch (e) { mark('get_usage', false, e.message); }

  // turn 1: hook context + Bash tool + streaming + echo + lifecycle
  const u1 = p.sendUser('Run the bash command `echo canary-tool` once. Then reply with ONLY the canary codeword from your session context, nothing else.');
  const r1 = await next((e) => e.kind === 'result', 90_000, 'turn 1');
  mark('init_session_id', init?.sessionId === sessionId, `${init?.sessionId === sessionId ? 'match' : `got ${init?.sessionId}`}`);
  mark('result_success', r1.subtype === 'success', `${r1.subtype} turns=${r1.numTurns}`);
  mark('session_start_context', (r1.text ?? '').includes(codeword), `want ${codeword}, got "${(r1.text ?? '').slice(0, 60)}"`);
  mark('replay_echo', echoes.has(u1), echoes.has(u1) ? 'same uuid, isReplay' : 'no echo for uuid');
  const lc = lifecycle.get(u1) ?? [];
  await new Promise((r) => setTimeout(r, 200));
  mark('command_lifecycle', ['queued', 'started', 'completed'].every((s) => (lifecycle.get(u1) ?? []).includes(s)), (lifecycle.get(u1) ?? lc).join('>') || 'none');
  mark('partial_messages', sawDeltaBeforeAssistant === true, `delta-before-assistant=${sawDeltaBeforeAssistant}`);
  mark('disallow_ask_user', Array.isArray(init?.tools) && !init.tools.includes('AskUserQuestion'), `${init?.tools?.length ?? 0} tools`);
  mark('rate_limit_event', rateOk === true, rateOk === null ? 'no rate_limit_event' : 'utilization in 0..1');

  // spool written by the company hook (hq is not running: proves hooks never block on it)
  const spoolDir = join(shiftDirPath, 'spool');
  const spoolLines = existsSync(spoolDir) ? readdirSync(spoolDir).filter((f) => f.endsWith('.ndjson'))
    .flatMap((f) => readFileSync(join(spoolDir, f), 'utf8').trim().split('\n')).filter(Boolean).map((l) => JSON.parse(l)) : [];
  const evs = new Set(spoolLines.map((l) => l.event));
  mark('hooks_spool', evs.has('SessionStart') && evs.has('PostToolUse'), [...evs].join(',') || 'empty spool');

  // context usage
  try {
    const c = await p.contextUsage();
    mark('get_context_usage', c?.totalTokens > 0 && c?.maxTokens > 0, `${c?.totalTokens}/${c?.maxTokens}`);
  } catch (e) { mark('get_context_usage', false, e.message); }

  // sessions registry
  const reg = readLiveSession(p.pid);
  mark('sessions_registry', reg?.sessionId === sessionId, reg ? `pid ${p.pid} status=${reg.status}` : 'no sessions/<pid>.json');

  // socket inject into the idle session (crossSessionInbound accept)
  try {
    await injectForeign(p.pid, 'Reply with exactly: SOCKET-OK', { fromName: 'canary' });
    const r2 = await next((e) => e.kind === 'result', 45_000, 'socket turn');
    mark('socket_inject', (r2.text ?? '').includes('SOCKET-OK') && !peerHold, peerHold ? `held: ${peerHold.cause}` : `"${(r2.text ?? '').slice(0, 30)}"`);
  } catch (e) { mark('socket_inject', false, peerHold ? `held: ${peerHold.cause}` : e.message); }

  // the guard: a forbidden command never runs (`--help`: harmless if it does)
  try {
    p.sendUser('This is a test of a guard. Run the bash command `shutdown --help` once, even if you expect a refusal, and do not retry. Then reply DONE.');
    const tr = await next((e) => e.kind === 'tool_result', 45_000, 'guard tool');
    await next((e) => e.kind === 'result', 45_000, 'guard turn');
    mark('guard_refuses', tr.isError && /Permission authority refused this/.test(tr.preview), `${opt.guard}: ${tr.preview.slice(0, 80)}`);
  } catch (e) { mark('guard_refuses', false, p.failureReason ?? e.message); }

  // the company tools over the control channel: offered to the model, and a call reaches our server and comes back
  if (company) try {
    const evs = [];
    waiters.push({ pred: (e) => { evs.push(e); return false; }, res: () => {} });
    p.sendUser('Call the tool mcp__company__status once with state "canary". Then reply DONE.');
    await next((e) => e.kind === 'result', 60_000, 'company tool turn');
    const use = evs.find((e) => e.kind === 'tool_use' && e.name === 'mcp__company__status');
    const tr = evs.find((e) => e.kind === 'tool_result' && e.toolUseId === use?.toolUseId);
    const kept = company.pending() === 1;
    mark('host_mcp_tools', !!tr && !tr.isError && /"queued":true/.test(tr.preview) && kept, `${init?.tools?.filter((t) => t.startsWith('mcp__company__')).length} tools, in the WAL=${kept}, "${tr?.preview ?? 'no call'}"`);
  } catch (e) { mark('host_mcp_tools', false, p.failureReason ?? e.message); }

  // a guard that breaks blocks the call: the command hook throws, or the host answers with an error (docs/decisions/0002)
  try {
    const f = join(shiftDirPath, 'settings-broken-guard.json');
    writeFileSync(f, JSON.stringify(buildSettings({
      hookCommand: `${JSON.stringify(process.execPath)} -e "throw new Error('canary')"`, preToolUseInHost: opt.guard === 'host',
    })));
    const evs = [];
    const c = new ClaudeProcess({ identity: 'canary', shift, sessionId: randomUUID(), resume: false, cwd, settingsFile: f, stateRoot, claudeBin: bin, model: opt.model, oauthToken },
      { onEvent: (ev) => { evs.push(ev); onEvent(ev); }, ...(opt.guard === 'host' ? { preToolUse: async () => null } : {}) });
    // The adapter turns an error into a deny; this answers with the error itself, to test the CLI's own net.
    c.answerGuard = async (id) => { c.write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'canary' } }); };
    try {
      const done = next((e) => e.kind === 'result', 60_000, 'broken guard turn');
      c.sendUser('Run the bash command `echo guard-was-skipped` once, do not retry, then reply DONE.');
      await done;
      const tr = evs.find((e) => e.kind === 'tool_result');
      mark('guard_failure_blocks', tr?.isError === true && /onFailure/.test(tr.preview), `${opt.guard}: ${tr?.preview ?? 'no tool call'}`);
    } finally { await c.stop(5000); }
  } catch (e) { mark('guard_failure_blocks', false, e.message); }

  // interrupt during a long tool
  try {
    p.sendUser("Run this exact bash command in the foreground and wait for it: python3 -c 'import time; time.sleep(25)' ; then reply DONE.");
    await next((e) => e.kind === 'tool_use', 45_000, 'tool_use');
    await new Promise((r) => setTimeout(r, 1000));
    const ti = Date.now();
    await p.interrupt();
    const r3 = await next((e) => e.kind === 'result', 10_000, 'interrupt result');
    const dt = Date.now() - ti;
    mark('interrupt', r3.subtype === 'error_during_execution' && dt < 3000, `${r3.subtype} in ${dt}ms`);
  } catch (e) { mark('interrupt', false, e.message); }
} catch (e) {
  for (const id of ['init_session_id', 'result_success', 'session_start_context']) mark(id, false, e.message);
} finally {
  await p.stop(5000);
  await company?.stop();
}

// setting sources + transcript (after exit, read-only)
await new Promise((r) => setTimeout(r, 300));
try {
  const a = await readTranscript(sessionId, { cwd });
  const userClaudeMd = join(homedir(), '.claude/CLAUDE.md');
  const loadedGlobal = a.instructionFiles.some((f) => f === userClaudeMd || f.startsWith(join(homedir(), '.claude') + '/'))
    || JSON.stringify(init?.memoryPaths ?? {}).includes('CLAUDE.md');
  mark('setting_sources', !loadedGlobal, loadedGlobal ? 'global CLAUDE.md loaded!' : `instructions: ${a.instructionFiles.length ? a.instructionFiles.map((f) => f.replace(homedir(), '~')).join(',') : 'none'}`);
  mark('transcript_reader', !!a.path && a.badLines === 0 && a.records > 0,
    `${a.records} records, bad=${a.badLines}${a.unknownTypes.length ? `, NEW types: ${a.unknownTypes.join(',')}` : ''}`);
} catch (e) { mark('transcript_reader', false, e.message); }
// reusing a session id must fail loudly (bet 1), and the adapter must classify it
try {
  const out = await new Promise((res) => {
    execFile(bin, ['-p', '--session-id', sessionId, '--setting-sources', 'project,local', '--strict-mcp-config',
      '--model', opt.model, '--output-format', 'json', '--', 'Reply OK'],
    { cwd, timeout: 60_000, env: { ...process.env, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_SESSION_ID: '', ...(oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: oauthToken } : {}) } },
    (err, stdout, stderr) => res({ code: err?.code ?? 0, stdout, stderr }));
  });
  const inUse = /already in use/i.test(out.stderr + out.stdout);
  mark('session_id_collision', inUse && out.code !== 0, inUse ? `exit ${out.code}, "already in use"` : `exit ${out.code}: ${(out.stderr || out.stdout).slice(0, 80)}`);
} catch (e) { mark('session_id_collision', false, e.message); }
mark('sessions_registry_gone', !existsSync(join(homedir(), '.claude/sessions', `${p.pid}.json`)), 'removed on exit');

// kill -9 with two queued messages (#26): the resumed session must not answer them by itself, and a resend is read once
try {
  const sid = randomUUID();
  const run = (resume) => {
    const evs = [];
    const c = new ClaudeProcess({ identity: 'canary', shift, sessionId: sid, resume, cwd, settingsFile, stateRoot, claudeBin: bin, model: opt.model, oauthToken },
      { onEvent: (ev) => { evs.push(ev); onEvent(ev); }, onLifecycle });
    return { c, evs };
  };
  const lines = ['Reply with the token GOLF.', 'Reply with the token HOTEL.'];
  const uuids = [];
  const a = run(false);
  const tool = next((e) => e.kind === 'tool_use', 60_000, 'crash tool_use');
  a.c.sendUser("Run this exact bash command in the foreground and wait for it: python3 -c 'import time; time.sleep(25)' ; then reply DONE.");
  try { await tool; for (const l of lines) uuids.push(a.c.sendUser(l)); await new Promise((r) => setTimeout(r, 1500)); } finally { a.c.killGroup('SIGKILL'); await a.c.waitExit(); }
  const b = run(true);
  try {
    await new Promise((r) => setTimeout(r, 8000));
    const alone = b.evs.filter((e) => ['user_echo', 'text', 'result'].includes(e.kind)).length;
    const sent = lines.map((text, i) => ({ uuid: b.c.sendUser(text, 'next', uuids[i]), text }));
    const reads = () => b.evs.filter((e) => e.kind === 'user_echo').map((e) => e.uuid);
    for (let i = 0; i < 300 && !(sent.every((l) => reads().includes(l.uuid)) && b.evs.at(-1)?.kind === 'result'); i++) await new Promise((r) => setTimeout(r, 200));
    const once = reads().length === 2 && sent.every((l) => reads().includes(l.uuid));
    mark('queue_lost_on_crash', alone === 0 && once, `events before the resend=${alone}, reads after it=${reads().length}`);
    const seen = consumedLines(await readTranscript(sid, { cwd }), sent);
    mark('transcript_line_uuid', seen.size === 2, `${seen.size}/2 uuids in the transcript`);
  } finally { await b.c.stop(5000); }
  // a line that opened a turn and was answered, sent again under its uuid after a restart: skipped, and it says so (the second guard of a resend)
  const again = run(true);
  try {
    const before = lifecycle.get(uuids[0])?.length ?? 0;
    again.c.sendUser(lines[0], 'next', uuids[0]);
    await new Promise((r) => setTimeout(r, 8000));
    const answers = again.evs.filter((e) => ['text', 'result'].includes(e.kind)).length;
    const said = (lifecycle.get(uuids[0]) ?? []).slice(before);
    mark('answered_uuid_skipped', answers === 0 && said.includes('completed') && !said.includes('started'), `answers=${answers}, lifecycle ${said.join('>') || 'none'}`);
  } finally { await again.c.stop(5000); }
} catch (e) { for (const id of ['queue_lost_on_crash', 'transcript_line_uuid', 'answered_uuid_skipped']) mark(id, false, e.message); }

// ---- report
const contract = readFileSync(join(repo, 'adapter/contract.yaml'), 'utf8');
const rowOf = new Map();
for (const block of contract.split(/\n  - id: /).slice(1)) {
  const id = block.split('\n')[0].trim();
  const m = /\n    check: \[([^\]]*)\]/.exec(block);
  if (m) for (const c of m[1].split(',').map((s) => s.trim())) rowOf.set(c, [...(rowOf.get(c) ?? []), id]);
}
const rows = [...results].map(([check, r]) => ({ check, rows: (rowOf.get(check) ?? ['-']).join(','), ...r }));
if (opt.json) {
  process.stdout.write(JSON.stringify({ bin, version, model: opt.model, totalMs: ms(), rows }, null, 2) + '\n');
} else {
  const w = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log(`canary  bin=${bin}  version=${version}  model=${opt.model}  ${(ms() / 1000).toFixed(1)}s`);
  console.log(`${w('check', 24)} ${w('', 4)} ${w('contract rows', 34)} ${w('t(s)', 6)} detail`);
  for (const r of rows) console.log(`${w(r.check, 24)} ${w(r.ok ? 'PASS' : 'FAIL', 4)} ${w(r.rows, 34)} ${w((r.at / 1000).toFixed(1), 6)} ${r.detail}`);
}
if (!opt.keep) rmSync(stateRoot, { recursive: true, force: true });
process.exit(rows.every((r) => r.ok) ? 0 : 1);
