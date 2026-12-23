#!/usr/bin/env node
// Minimal stand-in for `claude -p --input-format stream-json ...` (wire shapes
// as observed on 2.1.303). Replies "ECHO:<text>" to each user line, one turn at
// a time, honoring the queue. FAKE_CLAUDE_TURN_MS slows a turn down.
// Every duration here (FAKE_CLAUDE_TURN_MS, a TOOL's ms, WRITE and THINK) is ms or an absolute file path: a path holds
// that step until the test creates the file, so a test that needs "still running" never races the wall clock (task 2292).
// `TOOL {"name":"Bash","input":{...},"ms":N}` runs one tool for N ms first. As measured on 2.1.289, a `now`
// line queued meanwhile ends the turn right after the tool (before the next step), and an interrupt cuts it.
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const sid = flag('--session-id') || flag('--resume') || randomUUID();
const turnMs = process.env.FAKE_CLAUDE_TURN_MS ?? 20;
/** Runs fn after `spec`: ms, or once the file at that path exists. The handle clears with clearTimeout either way. */
function after(spec, fn, dflt = 1000) {
  if (typeof spec === 'string' && spec.startsWith('/')) {
    const t = setInterval(() => { if (existsSync(spec)) { clearInterval(t); fn(); } }, 10);
    return t;
  }
  const ms = Number(spec);
  return setTimeout(fn, spec !== '' && Number.isFinite(ms) ? ms : dflt);
}
// As the real CLI: --resume of a session with no transcript in the config dir's projects ends at once (task 2353).
if (process.env.FAKE_CLAUDE_STRICT_RESUME && args.includes('--resume')) {
  const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  let found = false;
  try { found = readdirSync(root).some((d) => existsSync(join(root, d, `${sid}.jsonl`))); } catch { /* none */ }
  if (!found) {
    process.stderr.write(`No conversation found with session ID: ${sid}\n`);
    process.exit(1);
  }
}
if (process.env.FAKE_CLAUDE_IN_USE) {
  process.stderr.write(`Error: Session ID ${sid} is already in use.\n`);
  process.exit(1);
}
const dieMidTurn = !!process.env.FAKE_CLAUDE_DIE_MIDTURN;
const out = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: sid }) + '\n');
// `FAKE_CLAUDE_TRANSCRIPT`: writes its queue and its user lines to the transcript as the real CLI does, and skips a uuid it
// already took as a turn (only its echo and `completed`). As measured on 2.1.303 and 2.1.357, it never reads the queue
// back: a --resume delivers nothing of it (task 3719).
const file = process.env.FAKE_CLAUDE_TRANSCRIPT
  ? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), `${sid}.jsonl`) : null;
if (file) mkdirSync(join(file, '..'), { recursive: true });
const write = (r) => { if (file) appendFileSync(file, JSON.stringify({ ...r, timestamp: new Date().toISOString() }) + '\n'); };
const taken = new Set(file && existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'user').map((r) => r.uuid) : []);
const queue = [];
let busy = false;
let inited = false;
let current = null;
let model = 'fake-haiku';
const usage = () => ({ 'fake-haiku': { contextWindow: 200000 }, ...(model === 'fake-haiku' ? {} : { [model]: { contextWindow: 1000000 } }) });

function runNext() {
  if (busy || !queue.length) return;
  const m = queue.shift();
  busy = true;
  current = m;
  if (!inited) {
    inited = true;
    out({ type: 'system', subtype: 'init', cwd: process.cwd(), model, tools: ['Bash'],
      permissionMode: 'bypassPermissions', claude_code_version: '0.0.0-fake', messaging_socket_path: '/tmp/cc-socks/0.sock' });
  }
  taken.add(m.uuid);
  write({ type: 'user', uuid: m.uuid, message: m.message });
  out({ type: 'command_lifecycle', command_uuid: m.uuid, state: 'started', uuid: randomUUID() });
  out({ type: 'user', message: m.message, parent_tool_use_id: null, uuid: m.uuid, isReplay: true });
  const text = 'ECHO:' + (typeof m.message.content === 'string' ? m.message.content : '');
  const content = typeof m.message.content === 'string' ? m.message.content : '';
  // `WRITE <ms>`: the model streams its text for ms. As seen on lumo-t552 25/10, a `now` line meanwhile cuts the
  // text where it is and ends the turn as a success, with the cut text as its message.
  if (content.startsWith('WRITE ')) {
    const delta = (t) => out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } });
    m.written = 'ECHO:';
    delta(m.written);
    m.writing = true;
    m.tick = setInterval(() => { m.written += 'x'; delta('x'); }, 10);
    m.timer = after(content.slice(6), () => { clearInterval(m.tick); m.writing = false; endTurn(m, m.written + ':END'); });
    return;
  }
  if (!content.startsWith('THINK ')) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  if (dieMidTurn) { setTimeout(() => process.exit(3), 30); return; }
  if (content.startsWith('TOOL ')) {
    const tool = JSON.parse(content.slice(5));
    const id = 'toolu_' + m.uuid.slice(0, 8);
    out({ type: 'assistant', message: { id: 'msg_t' + m.uuid.slice(0, 8), role: 'assistant', content: [{ type: 'tool_use', id, name: tool.name, input: tool.input }] } });
    m.timer = after(tool.ms ?? 50, () => {
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: false }] }, parent_tool_use_id: null });
      if (queue[0]?.priority === 'now') return endTurn(m, '');
      m.timer = after(turnMs, () => endTurn(m, text));
    });
    return;
  }
  // `BASH <command>`: the Bash tool, as on 2.1.303 (checked on ci-host, 22/11): the command gets the CLI's environment
  // without CLAUDE_CODE_*, the PATH as it is. The turn's text is its output (task 2470).
  if (content.startsWith('BASH ')) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE_CODE_')));
    const r = spawnSync('/bin/sh', ['-c', content.slice(5)], { env, encoding: 'utf8', timeout: 30_000 });
    m.timer = after(turnMs, () => endTurn(m, `EXIT:${r.status}\n${r.stdout}${r.stderr}`));
    return;
  }
  // `THINK <ms>`: the model thinks for ms with no tool. As seen on rotem 21/10 (2.1.303), a `now` line meanwhile
  // ends the turn at once with error_during_execution, and the line starts the next one.
  // `FAIL`: the turn fails by itself (no one cut it).
  if (content === 'FAIL') {
    m.timer = after(turnMs, () => {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1 });
      busy = false; current = null;
      runNext();
    });
    return;
  }
  // `REFUSE session|local|none`: safeguards stop the request (task 3708). The events are as hq.db keeps them from 2.1.303:
  // the turn goes on on the fallback model (the session's from here, or only a subagent's), or ends with an error.
  if (content.startsWith('REFUSE ')) {
    const scope = content.slice(7), id = randomUUID();
    const common = { type: 'system', original_model: model, request_id: 'req_fake', api_refusal_category: 'cyber', refused_user_message_uuid: m.uuid, uuid: id };
    m.timer = after(turnMs, () => {
      if (scope === 'none') {
        out({ ...common, subtype: 'model_refusal_no_fallback', api_refusal_explanation: 'WHAT-WAS-STOPPED', content: '' });
        out({ type: 'result', subtype: 'success', is_error: true, result: '', num_turns: 1, modelUsage: usage() });
        busy = false; current = null;
        return runNext();
      }
      out({ ...common, subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry', scope, fallback_model: 'fake-lower', retracted_message_uuids: [] });
      if (scope === 'session') model = 'fake-lower';
      endTurn(m, text);
    });
    return;
  }
  if (content.startsWith('THINK ')) {
    m.thinking = true;
    m.timer = after(content.slice(6), () => endTurn(m, text));
    return;
  }
  m.timer = after(turnMs, () => {
    out({ type: 'assistant', message: { id: 'msg_' + m.uuid.slice(0, 8), role: 'assistant', content: [{ type: 'text', text }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: text, num_turns: 1, total_cost_usd: 0,
      modelUsage: usage() });
    out({ type: 'command_lifecycle', command_uuid: m.uuid, state: 'completed', uuid: randomUUID() });
    busy = false; current = null;
    runNext();
  });
}

function endTurn(m, text) {
  if (text) out({ type: 'assistant', message: { id: 'msg_' + m.uuid.slice(0, 8), role: 'assistant', content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: text, num_turns: 2, total_cost_usd: 0,
    modelUsage: usage() });
  out({ type: 'command_lifecycle', command_uuid: m.uuid, state: 'completed', uuid: randomUUID() });
  busy = false; current = null;
  runNext();
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (o.type === 'user') {
    if (file && taken.has(o.uuid)) {
      out({ type: 'user', message: o.message, parent_tool_use_id: null, uuid: o.uuid, isReplay: true });
      out({ type: 'command_lifecycle', command_uuid: o.uuid, state: 'completed', uuid: randomUUID() });
      return;
    }
    write({ type: 'queue-operation', operation: 'enqueue', content: o.message.content });
    out({ type: 'command_lifecycle', command_uuid: o.uuid, state: 'queued', uuid: randomUUID() });
    if (o.priority === 'now') queue.unshift(o); else queue.push(o);
    if (o.priority === 'now' && current?.writing) {
      clearTimeout(current.timer); clearInterval(current.tick);
      endTurn(current, current.written);
      return;
    }
    if (o.priority === 'now' && current?.thinking) {
      clearTimeout(current.timer);
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1 });
      busy = false; current = null;
    }
    runNext();
  } else if (o.type === 'control_request') {
    const st = o.request?.subtype;
    let response = {};
    if (st === 'get_usage') response = { rate_limits: { five_hour: { utilization: 12, resets_at: '2026-10-20T05:00:00Z' }, seven_day: { utilization: 40, resets_at: '2026-10-24T04:00:00Z' } } };
    else if (st === 'get_context_usage') response = { totalTokens: 1234, maxTokens: 200000 };
    else if (st === 'interrupt') {
      response = { still_queued: [] };
      if (current) {
        clearTimeout(current.timer);
        out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1 });
        busy = false; current = null;
        setImmediate(runNext);
      }
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: o.request_id, response } });
  }
});
rl.on('close', () => {
  const wait = () => (busy || queue.length ? setTimeout(wait, 10) : process.exit(0));
  wait();
});
process.on('SIGTERM', () => process.exit(143));
