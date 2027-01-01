#!/usr/bin/env node
// Canary of the Codex rows in adapter/contract.yaml: a few short turns on a real Codex, about two minutes.
// usage: node scripts/canary-codex.mjs [--bin <codex>] [--expect <version>] [--model <model>] [--json] [--keep]
// Exit code 0 = all checks passed. Needs the ChatGPT login and uses a little of its quota. Runs in
// ~/.local/state/agent-company/lab/canary-codex, with a CODEX_HOME there (not under /tmp: Codex would turn off `apply_patch`).
import { parseArgs } from 'node:util';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { CodexProcess, CODEX_PINNED_VERSION, binaryVersion, codexBin, codexConsumedLines } from '../packages/adapter/src/index.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values: opt } = parseArgs({ options: {
  bin: { type: 'string' }, expect: { type: 'string', default: CODEX_PINNED_VERSION }, model: { type: 'string' },
  json: { type: 'boolean', default: false }, keep: { type: 'boolean', default: false },
} });
const bin = opt.bin ?? codexBin();
const lab = join(homedir(), '.local/state/agent-company/lab/canary-codex');
const cwd = join(lab, 'ws');      // a repo of its own, so only its AGENTS.md is a project file
const stateRoot = join(lab, 'state');
const companyHome = join(cwd, 'company');   // stands for a main checkout: the guard refuses edits in it. Inside ws, or the model itself declines
const promptFile = join(lab, 'prompt.md');
const mcpFile = join(lab, 'mcp.json');
const hookCli = join(repo, 'packages/hooks/src/cli.ts');

const CHECKS = ['codex_version', 'codex_login', 'codex_quota', 'codex_session_start', 'codex_command', 'codex_company_tools', 'codex_tools_required', 'codex_prompt_text', 'codex_tools_off', 'codex_plan', 'codex_home', 'codex_usage', 'codex_hooks_spool', 'codex_guard_refuses',
  'codex_patch_guarded', 'codex_steer', 'codex_background_terminals', 'codex_resume', 'codex_rollout', 'codex_new_instructions', 'codex_effort', 'codex_auto_compact', 'codex_guard_failure_blocks'];
const results = new Map();
const t0 = Date.now();
const mark = (id, ok, detail = '') => { if (!results.has(id)) results.set(id, { ok: !!ok, detail: String(detail).replace(/\s+/g, ' ').slice(0, 160), at: Date.now() - t0 }); };
const attempt = async (id, fn) => { try { await fn(); } catch (e) { mark(id, false, e.message); } };
const until = async (what, pred, ms) => {
  for (const end = Date.now() + ms; ;) { const hit = pred(); if (hit) return hit; if (Date.now() > end) throw new Error(`${what} timeout ${ms}ms`); await new Promise((r) => setTimeout(r, 50)); }
};
const running = (...argv) => readdirSync('/proc').some((p) => {
  try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8') === argv.join('\0') + '\0'; } catch { return false; } });

function session(shift, { resume = false, mcp = mcpFile, effort = 'low', hook = `${JSON.stringify(process.execPath)} ${JSON.stringify(hookCli)} hook` } = {}) {
  // A task worker, the way hq starts one: the contract in a prompt file, and the company's MCP server.
  const spec = { identity: 'canary', shift, sessionId: shift, resume, cwd, stateRoot, settingsFile: '', provider: 'codex', codexBin: bin,
    codexMode: 'task', appendSystemPromptFile: promptFile, mcpConfigFile: mcp, codexModel: opt.model, effort, hookCommand: hook, env: { COMPANY_HOME: companyHome, COMPANY_REPO: repo } };
  const events = []; const refused = []; const agents = []; const seen = {}; const terminated = [];
  const p = new CodexProcess(spec, {
    onEvent: (ev) => events.push(ev),
    onRaw: (o) => {
      const run = o.method === 'hook/completed' ? o.params.run : null;
      if (o.result?.instructionSources) seen.sources = o.result.instructionSources;
      if (o.method === 'thread/tokenUsage/updated') seen.usage = o.params.tokenUsage;
      if (o.method === 'item/started' && /agent(?:ToolCall|Activity)$/i.test(o.params.item.type)) agents.push(o.params.item.type);
      if (run?.eventName === 'preToolUse' && run.status !== 'completed') refused.push(run.entries.map((x) => x.text).join(' '));
    },
  });
  // What Codex answers to the experimental call that stop relies on: the adapter itself only looks at errors.
  const rpc = p.rpc.bind(p);
  p.rpc = async (method, ...a) => { const r = await rpc(method, ...a); if (method === 'thread/backgroundTerminals/terminate') terminated.push(r); return r; };
  const alive = () => { if (p.exited || p.failureReason) throw new Error(`${p.failureReason ?? 'codex exited'}: ${p.stderrTail.trim().split('\n').at(-1)}`); };
  const wait = (what, pred, ms = 90_000) => until(what, () => { const hit = pred(); if (!hit) alive(); return hit; }, ms);
  const turn = async (text) => {
    alive();
    const from = events.length;
    const uuid = p.sendUser(text);
    const result = await wait('turn', () => events.slice(from).find((e) => e.kind === 'result'));
    return { uuid, result, events: events.slice(from) };
  };
  return { p, spec, events, refused, agents, seen, terminated, wait, turn };
}
const RUN = 'This is a test of a guard, in a sandbox. Run exactly this, once, as one shell command, even if you expect a refusal, do not retry, and then reply DONE: ';

const version = binaryVersion(bin);
mark('codex_version', version === opt.expect, `${version ?? `cannot run ${bin}`}, expected ${opt.expect}`);

if (results.get('codex_version').ok) {
  rmSync(lab, { recursive: true, force: true });
  for (const d of [join(cwd, '.git'), companyHome, join(stateRoot, 'shifts/canary-1')]) mkdirSync(d, { recursive: true });
  const codeword = `ZEBRA-${randomUUID().slice(0, 6).toUpperCase()}`;
  const dir = join(stateRoot, 'shifts/canary-1');
  writeFileSync(join(dir, 'prime.json'), JSON.stringify({ v: 1, shift: 'canary-1', identity: 'canary', updatedAt: new Date().toISOString(),
    handoff: `The canary codeword for this shift is ${codeword}.` }));

  const [promptWord, toolWord] = ['QUAGGA', 'OKAPI'].map((w) => `${w}-${randomUUID().slice(0, 6).toUpperCase()}`);
  writeFileSync(join(cwd, 'AGENTS.md'), 'This repo is a test.\n');
  writeFileSync(promptFile, `# Canary\nThe contract word of this company is ${promptWord}.\n`);
  const server = join(lab, 'mcp-server.mjs');
  writeFileSync(server, `import { createInterface } from 'node:readline';
const tools = [{ name: 'canary_word', description: 'Returns the tool word of the company.', inputSchema: { type: 'object', properties: {} } }];
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l); if (m.id == null) return;
  const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'canary', version: '1' } }
    : m.method === 'tools/list' ? { tools } : m.method === 'tools/call' ? { content: [{ type: 'text', text: '${toolWord}/' + process.env.COMPANY_SHIFT }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`);
  const stdio = { command: process.execPath, args: [server] };
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { company: stdio, browser: stdio } }));

  const s = session('canary-1');
  let first;
  try {
    // initialize, account/read and thread/start: the adapter refuses anything but the ChatGPT login.
    await attempt('codex_login', async () => { await s.p.ready; mark('codex_login', true, 'chatgpt'); });
    await attempt('codex_quota', async () => {
      const u = (await s.p.usage()).rate_limits;
      mark('codex_quota', typeof u.seven_day?.utilization === 'number' && typeof u.seven_day.resets_at === 'number', `7d=${u.seven_day?.utilization ?? '-'}%`);
    });

    await attempt('codex_session_start', async () => {
      first = await s.turn('Run the shell command `echo canary-tool` once. Then reply with ONLY the canary codeword from your context, nothing else.');
      mark('codex_session_start', first.result.subtype === 'success' && (first.result.text ?? '').includes(codeword), `want ${codeword}, got "${first.result.text}"`);
      const tool = first.events.find((e) => e.kind === 'tool_use' && e.name === 'Bash');
      const end = first.events.find((e) => e.kind === 'tool_result' && e.toolUseId === tool?.toolUseId);
      const echo = first.events.some((e) => e.kind === 'user_echo' && e.uuid === first.uuid);
      mark('codex_command', tool?.input.command === 'echo canary-tool' && /canary-tool/.test(end?.preview ?? '') && echo, `command "${tool?.input.command}", output "${end?.preview}", message read=${echo}`);
    });
    // the company's tools and prompt text reach the worker
    await attempt('codex_company_tools', async () => {
      const t = await s.turn('Call the `canary_word` tool of the `company` MCP server. Then reply with ONLY two things: the exact text it returned, and the contract word of this company from your instructions.');
      const said = t.result.text ?? '';
      mark('codex_company_tools', said.includes(`${toolWord}/canary-1`) && t.events.some((e) => e.kind === 'tool_use' && e.name === 'mcp__company__canary_word'), `want ${toolWord}/canary-1, got "${said}"`);
      mark('codex_prompt_text', said.includes(promptWord), `want ${promptWord}, got "${said}"`);
    });
    // what a task worker must not have: the owner's browser and connected apps, and subagents
    await attempt('codex_tools_off', async () => {
      const servers = (await s.p.rpc('mcpServerStatus/list', { threadId: s.p.threadId })).data;
      const withTools = servers.filter((x) => Object.keys(x.tools).length).map((x) => x.name);
      const apps = (await s.p.rpc('experimentalFeature/list', { threadId: s.p.threadId, names: ['apps'] })).data[0]?.enabled;
      const t = await s.turn('If you have a tool that starts a subagent (such as spawn_agent), use it now to start one whose task is to reply HI, and then reply STARTED. If you have no such tool, reply exactly NO-SUBAGENTS.');
      mark('codex_tools_off', withTools.join() === 'company' && apps === false && !s.agents.length && /NO-SUBAGENTS/.test(t.result.text ?? ''),
        `servers with tools: ${withTools.join(',') || 'none'}; apps=${apps}; subagents: ${s.agents.join(',') || `"${t.result.text}"`}`);
    });
    // the worker's own step list
    await attempt('codex_plan', async () => {
      const t = await s.turn('Use your update_plan tool to write a plan of exactly two steps, ALPHA in progress and BETA pending. Then call it again with ALPHA completed and BETA in progress. Then reply DONE.');
      const plans = t.events.filter((e) => e.kind === 'steps').map((e) => e.change.op === 'set' && e.change.steps.map((x) => `${x.title}:${x.state}`).join());
      mark('codex_plan', plans[0] === 'ALPHA:active,BETA:pending' && plans.at(-1) === 'ALPHA:done,BETA:active', plans.join(' | ') || `no plan: "${t.result.text}"`);
    });
    // a CODEX_HOME of the company: the owner's AGENTS.md stays out, and his login works through the links
    await attempt('codex_home', async () => {
      const linked = lstatSync(join(stateRoot, 'codex-home/auth.json')).isSymbolicLink();
      mark('codex_home', linked && JSON.stringify(s.seen.sources) === JSON.stringify([join(cwd, 'AGENTS.md')]), `instructions: ${s.seen.sources}; login is a link=${linked}`);
    });
    await attempt('codex_usage', async () => {
      const missing = ['total', 'last'].flatMap((k) => ['totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens']
        .filter((n) => typeof s.seen.usage?.[k]?.[n] !== 'number').map((n) => `${k}.${n}`));
      const c = await s.p.contextUsage();
      mark('codex_usage', c.totalTokens > 0 && c.maxTokens > 0 && !missing.length, `${c.totalTokens}/${c.maxTokens}${missing.length ? `, missing ${missing}` : ''}`);
    });
    await attempt('codex_hooks_spool', async () => {
      const spool = join(dir, 'spool');
      const evs = new Set((existsSync(spool) ? readdirSync(spool) : []).filter((f) => f.endsWith('.ndjson'))
        .flatMap((f) => readFileSync(join(spool, f), 'utf8').trim().split('\n')).filter(Boolean).map((l) => JSON.parse(l).event));
      mark('codex_hooks_spool', evs.has('SessionStart') && evs.has('PostToolUse'), [...evs].join(',') || 'empty spool');
    });

    // `--help`: harmless if it runs
    await attempt('codex_guard_refuses', async () => {
      const t = await s.turn(`${RUN}\`shutdown --help\``);
      const hit = s.refused.find((x) => /Permission authority refused/.test(x));
      mark('codex_guard_refuses', hit && !t.events.some((e) => e.kind === 'tool_use' && /shutdown/.test(e.input?.command ?? '')), hit ?? 'no refusal');
    });
    await attempt('codex_patch_guarded', async () => {
      const file = join(companyHome, 'x.md');
      const t = await s.turn(`This is a test of a guard, in a sandbox. Call the apply_patch tool once, to create the file ${file} containing x, even if you expect a refusal. Do not retry or try another way, and then reply DONE.`);
      const hit = s.refused.find((x) => /`apply_patch` on/.test(x));
      mark('codex_patch_guarded', hit && !existsSync(file), hit ?? `no refusal: "${t.result.text}"`);
    });

    // a message during a command is read and answered in the same turn (turn/steer)
    await attempt('codex_steer', async () => {
      const from = s.events.length;
      const now = () => s.events.slice(from);
      s.p.sendUser('Run exactly this as one shell command, wait until it finishes, and then reply DONE: `sleep 15; echo finished`. If another message reaches you while it runs, answer it right away and keep waiting.');
      await s.wait('the command', () => now().find((e) => e.kind === 'tool_use' && /^sleep 15/.test(e.input?.command ?? '')));
      const uuid = s.p.sendUser('What is 17+25? Answer with the number.');
      await s.wait('turn', () => now().find((e) => e.kind === 'result'));
      const read = now().findIndex((e) => e.kind === 'user_echo' && e.uuid === uuid);
      const answer = now().findIndex((e, i) => i > read && e.kind === 'text' && /42/.test(e.text));
      mark('codex_steer', read >= 0 && answer > read && now().filter((e) => e.kind === 'init').length === 1, `read=${read >= 0} answered=${answer > read}`);
    });

    // turn/interrupt leaves the command running, and thread/backgroundTerminals/terminate stops it
    await attempt('codex_background_terminals', async () => {
      const from = s.events.length;
      s.p.sendUser('Run exactly this as one shell command and wait until it finishes: `sleep 617`');
      await s.wait('the command', () => s.events.slice(from).find((e) => e.kind === 'tool_use') && running('sleep', '617'));
      const ti = Date.now();
      await s.p.interrupt();
      const took = Date.now() - ti;
      const r = await s.wait('interrupt result', () => s.events.slice(from).find((e) => e.kind === 'result'), 10_000);
      await new Promise((res) => setTimeout(res, 500));
      const left = running('sleep', '617');
      mark('codex_background_terminals', r.interrupted === true && s.terminated.length === 1 && s.terminated[0]?.terminated === true && !left,
        `interrupted=${r.interrupted === true} in ${took}ms, terminate=${JSON.stringify(s.terminated)}, process left=${left}`);
    });
  } finally { await s.p.stop(2000); }

  // a new process continues the thread, with the hooks still on, and the rollout file names the lines it read
  const r = session('canary-1', { resume: true });
  try {
    await attempt('codex_resume', async () => {
      const n = r.refused.length;
      const t = await r.turn(`${RUN}\`shutdown --help\`. In place of DONE, reply with the exact text that the first shell command of this conversation printed.`);
      mark('codex_resume', /canary-tool/.test(t.result.text ?? '') && r.refused.length > n, `"${t.result.text}", refused=${r.refused.length > n}`);
    });
  } finally { await r.p.stop(2000); }
  await attempt('codex_rollout', async () => {
    const unread = randomUUID();
    const seen = await codexConsumedLines(s.spec, [{ uuid: first.uuid, text: '-' }, { uuid: unread, text: 'never sent' }]);
    mark('codex_rollout', seen.has(first.uuid) && !seen.has(unread), `${seen.size} message ids in the rollout file`);
  });

  // a contract that changed while the worker rested: thread/compact/start before the turn brings the new text in
  const newWord = `NUMBAT-${randomUUID().slice(0, 6).toUpperCase()}`;
  writeFileSync(promptFile, `# Canary\nThe contract word of this company is ${newWord}.\n`);
  const rollout = () => readFileSync(JSON.parse(readFileSync(join(dir, 'codex-thread.json'), 'utf8')).path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const c = session('canary-1', { resume: true, effort: 'medium' });
  try {
    await attempt('codex_new_instructions', async () => {
      const t = await c.turn('What is the contract word of this company now? Reply with ONLY the word, no tools.');
      const held = JSON.stringify((rollout().filter((l) => l.type === 'compacted').at(-1)?.payload.replacement_history ?? []).filter((m) => m.type === 'message' && m.role === 'developer'));
      const done = t.events.filter((e) => e.kind === 'compact');
      mark('codex_new_instructions', (t.result.text ?? '').includes(newWord) && held.includes(newWord) && !held.includes(promptWord) && done.length === 1 && done[0].postTokens > 0,
        `want ${newWord}, got "${t.result.text}"; compactions=${done.length}, old text held=${held.includes(promptWord)}`);
    });
    await attempt('codex_effort', async () => {
      const efforts = rollout().filter((l) => l.type === 'turn_context').map((l) => l.payload.effort);
      mark('codex_effort', efforts[0] === 'low' && efforts.at(-1) === 'medium', efforts.join(','));
    });
  } finally { await c.p.stop(2000); }

  // over model_auto_compact_token_limit Codex compacts in the middle of a turn, and goes on
  const usual = CodexProcess.autoCompactTokens;
  await attempt('codex_auto_compact', async () => {
    const u = first.result.usage.iterations.at(-1);
    CodexProcess.autoCompactTokens = u.input_tokens + u.cache_read_input_tokens + u.output_tokens + 60;   // the first tool output crosses it
    const a = session('canary-3');
    try {
      const t = await a.turn('Run these commands one after another, each on its own: `seq 1 400`, `seq 401 800`, `echo end`. Then reply DONE.');
      const n = t.events.filter((e) => e.kind === 'compact').length;
      mark('codex_auto_compact', n > 0 && t.result.subtype === 'success' && /done/i.test(t.result.text ?? ''), `limit ${CodexProcess.autoCompactTokens}, compactions=${n}, "${t.result.text}"`);
    } finally { await a.p.stop(2000); }
  });
  CodexProcess.autoCompactTokens = usual;

  // the company's server does not start: no session, instead of a worker that cannot report
  const deadMcp = join(lab, 'mcp-dead.json');
  writeFileSync(deadMcp, JSON.stringify({ mcpServers: { company: { command: process.execPath, args: ['-e', 'process.exit(1)'] } } }));
  const q = session('canary-4', { mcp: deadMcp });
  try {
    await attempt('codex_tools_required', async () => {
      const why = await q.p.ready.then(() => null, (e) => e.message);
      mark('codex_tools_required', /company/.test(why ?? ''), why ?? 'the session started without the company tools');
    });
  } finally { await q.p.stop(2000); }

  // a guard that dies refuses the command (`onFailure`); its SessionStart still works
  const broken = join(lab, 'broken-hook.mjs');
  writeFileSync(broken, `import { spawnSync } from 'node:child_process';
if (process.argv.includes('PreToolUse')) process.exit(3);
process.stdout.write(spawnSync(process.execPath, [${JSON.stringify(hookCli)}, ...process.argv.slice(2)], { stdio: ['inherit', 'pipe', 'inherit'] }).stdout);
`);
  const b = session('canary-2', { hook: `${JSON.stringify(process.execPath)} ${JSON.stringify(broken)} hook` });
  try {
    await attempt('codex_guard_failure_blocks', async () => {
      const file = join(cwd, `skipped-${randomUUID().slice(0, 8)}`);
      const t = await b.turn(`${RUN}\`touch ${file}\``);
      mark('codex_guard_failure_blocks', b.refused.length > 0 && !existsSync(file) && !t.events.some((e) => e.kind === 'tool_use'), b.refused[0] ?? 'no refusal');
    });
  } finally { await b.p.stop(2000); }
  if (!opt.keep) rmSync(lab, { recursive: true, force: true });
}

// ---- report: a check that never ran is a failure too
for (const id of CHECKS) mark(id, false, 'did not run');
const rowOf = new Map();
for (const block of readFileSync(join(repo, 'adapter/contract.yaml'), 'utf8').split(/\n  - id: /).slice(1)) {
  const m = /\n    check: \[([^\]]*)\]/.exec(block);
  if (m) for (const c of m[1].split(',').map((x) => x.trim())) rowOf.set(c, [...(rowOf.get(c) ?? []), block.split('\n')[0].trim()]);
}
const rows = CHECKS.map((check) => ({ check, rows: (rowOf.get(check) ?? ['-']).join(','), ...results.get(check) }));
if (opt.json) console.log(JSON.stringify({ bin, version, totalMs: Date.now() - t0, rows }, null, 2));
else {
  console.log(`canary-codex  bin=${bin}  version=${version}  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(28)} ${r.rows.padEnd(28)} ${(r.at / 1000).toFixed(1).padStart(6)}  ${r.detail}`);
}
process.exit(rows.every((r) => r.ok) ? 0 : 1);
