#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const notice = (method, params) => send({ method, params });
let late = null;   // the process of a command that starts while the turn is being interrupted
let turn = 0, active = null, primed = false;
// CODEX_TEST_HOOKS: what this fake leaves out, as Codex does when hooks are untrusted: `no-session`, `no-pre`, `session-failed`.
const hooks = process.env.CODEX_TEST_HOOKS ?? '';
const hook = (eventName, id, status = 'completed', source = 'sessionFlags') => notice('hook/completed', { threadId: 'thread-test', turnId: active, run: { id, eventName, status, source, entries: [] } });
// The conversation, as Codex keeps it on disk, and the notice that a line entered it.
const rollout = process.env.CODEX_TEST_LOG ? join(dirname(process.env.CODEX_TEST_LOG), 'rollout.jsonl') : null;
const record = (payload) => { if (rollout) appendFileSync(rollout, JSON.stringify({ payload }) + '\n'); };
const read = (clientId, text) => {
  const item = { type: 'userMessage', id: `u-${clientId}`, clientId, content: [{ type: 'text', text }] };
  record({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  if (text.startsWith('DIE-UNREPORTED')) process.kill(process.pid, 'SIGKILL');
  record({ type: 'item_completed', item: { type: 'UserMessage', client_id: clientId } });
  notice('item/started', { threadId: 'thread-test', item });
  notice('item/completed', { threadId: 'thread-test', item });
};
// Codex's own counters: `total` over the thread, `last` one model call (cached tokens are inside inputTokens).
const tokens = (inputTokens = 0, cachedInputTokens = 0, outputTokens = 0, totalTokens = inputTokens + outputTokens) => ({ totalTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0 });
let total = tokens();
const usage = (last) => notice('thread/tokenUsage/updated', { threadId: 'thread-test', turnId: active, tokenUsage: { total, last, modelContextWindow: 258400 } });
const call = (input, cached, output) => { const t = tokens(input, cached, output); for (const k of Object.keys(total)) total = { ...total, [k]: total[k] + t[k] }; usage(t); };
const compact = () => { const item = { type: 'contextCompaction', id: `c-${active}` };
  notice('item/started', { threadId: 'thread-test', item }); usage(tokens(0, 0, 0, 3000)); notice('item/completed', { threadId: 'thread-test', item }); };
const say = (id, text) => notice('item/completed', { threadId: 'thread-test', item: { type: 'agentMessage', id, text } });
const finish = (status) => { const id = active; active = null; notice('turn/completed', { threadId: 'thread-test', turn: { id, status } }); };
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line), p = m.params ?? {};
  if (process.env.CODEX_TEST_LOG) appendFileSync(process.env.CODEX_TEST_LOG, line + '\n');
  const reply = (result) => send({ id: m.id, result });
  switch (m.method) {
    case 'initialize': reply({}); break;
    case 'account/read': reply({ account: { type: process.env.CODEX_TEST_AUTH ?? 'chatgpt' } }); break;
    case 'account/rateLimits/read': reply({ rateLimits: { primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 1900000000 } } }); break;
    case 'thread/start': reply({ thread: { id: 'thread-test', path: rollout }, model: 'test-codex' }); break;
    case 'thread/resume': if (process.env.CODEX_TEST_RESUME === 'missing') { send({ id: m.id, error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` } }); break; } reply({ thread: { id: p.threadId, path: rollout }, model: 'test-codex' }); total = tokens(50_000, 40_000, 500); usage(tokens(9000, 8000, 100)); break;
    // CODEX_TEST_COMPACT: `fail`, `empty` (ends with nothing compacted), `hang` (the first one, until it is interrupted), or `late` (it ends as the interrupt arrives).
    case 'thread/compact/start': {
      const how = process.env.CODEX_TEST_COMPACT; active = `compact-${++turn}`; reply({});
      notice('turn/started', { threadId: 'thread-test', turn: { id: active, status: 'inProgress' } });
      if ((how === 'hang' || how === 'late') && turn === 1) break;
      if (how === 'fail') { const id = active; active = null; notice('turn/completed', { threadId: 'thread-test', turn: { id, status: 'failed', error: { message: 'usage limit' } } }); break; }
      if (how !== 'empty') compact();
      finish('completed'); break;
    }
    case 'thread/read': reply({ thread: { id: p.threadId } }); break;
    case 'turn/start': {
      const id = `turn-${++turn}`, text = p.input[0].text;
      if (text === 'reject') { send({ id: m.id, error: { code: -32600, message: 'turn refused' } }); break; }
      if (text === 'no answer') break;
      active = id;
      reply({ turn: { id, status: 'inProgress' } });
      notice('turn/started', { threadId: 'thread-test', turn: { id, status: 'inProgress' } });
      if (!primed && hooks !== 'no-session') hook('sessionStart', 'session-start:2:/<session-flags>/config.toml', hooks === 'session-failed' ? 'failed' : 'completed');
      primed = true;
      if (text === 'unread') break;
      if (text === 'fail unread') { finish('failed'); break; }
      read(p.clientUserMessageId, text);
      if (text === 'hang') break;
      if (text === 'open text') {
        notice('item/started', { threadId: 'thread-test', item: { type: 'agentMessage', id, text: '' } });
        notice('item/started', { threadId: 'thread-test', item: { type: 'mcpToolCall', id: `tool-${id}`, server: 'company', tool: 'recall', arguments: {} } });
        break;
      }
      late = text === 'late command' ? '88' : text === 'stuck command' ? 'stuck' : null;
      if (late) break;
      // `work <command>`: a command that runs until the turn is steered or cut. `write`: a text that stays open for 150 ms.
      if (text.startsWith('work ')) {
        hook('preToolUse', `pre-tool-use:0:/<session-flags>/config.toml:exec-${id}`);
        notice('item/started', { threadId: 'thread-test', item: { type: 'commandExecution', id: `exec-${id}`, processId: '77', command: `/bin/bash -lc '${text.slice(5)}'`, source: 'unifiedExecStartup' } });
        break;
      }
      if (text === 'write') {
        notice('item/started', { threadId: 'thread-test', item: { type: 'agentMessage', id, text: '' } });
        setTimeout(() => { say(id, 'whole text'); setTimeout(() => { if (active === id) finish('completed'); }, 50); }, 150);
        break;
      }
      if (text === 'command' || text === 'edit') {
        const item = text === 'command' ? { type: 'commandExecution', id: `exec-${id}`, command: "/bin/bash -lc 'echo hi'", source: 'unifiedExecStartup' } : { type: 'fileChange', id: `exec-${id}`, changes: [] };
        const pre = (tool, source) => hook('preToolUse', `pre-tool-use:0:/<session-flags>/config.toml:${tool}`, 'completed', source);
        if (hooks === 'no-pre') { pre('exec-another-call'); pre(item.id, 'user'); } else pre(item.id);
        notice('item/started', { threadId: 'thread-test', item });
        if (hooks === 'no-pre') break;
        notice('item/completed', { threadId: 'thread-test', item: { ...item, status: 'completed', aggregatedOutput: 'hi' } });
      }
      if (text === 'plan') {
        const plan = (threadId, ...plan) => notice('turn/plan/updated', { threadId, turnId: id, explanation: null, plan });
        plan('thread-test', { step: 'א', status: 'inProgress' }, { step: 'ב', status: 'pending' });
        plan('another-thread', { step: 'SUB', status: 'inProgress' });
        plan('thread-test', { step: 'א', status: 'completed' }, { step: 'ב', status: 'inProgress' });
      }
      if (text === 'two calls') { call(1000, 0, 10); call(1500, 900, 20); }
      if (text === 'long') { call(9000, 0, 10); compact(); call(3100, 100, 20); }
      if (text === 'compact then fail') { call(9000, 0, 10); compact(); finish('failed'); break; }
      setTimeout(() => {
        if (active !== id) return;
        if (text === 'fail') {
          notice('turn/completed', { threadId: 'thread-test', turn: { id, status: 'failed', error: { message: 'quota exceeded' } } });
        } else {
          const item = { type: 'mcpToolCall', id: `tool-${id}`, server: 'company', tool: 'recall', arguments: { query: 'רקע' } };
          notice('item/started', { threadId: 'thread-test', item });
          notice('item/completed', { threadId: 'thread-test', item: { ...item, status: 'completed' } });
          notice('item/agentMessage/delta', { threadId: 'thread-test', itemId: id, delta: `תשובה: ${text}` });
          notice('item/completed', { threadId: 'thread-test', item: { type: 'agentMessage', id, text: `תשובה: ${text}` } });
          notice('turn/completed', { threadId: 'thread-test', turn: { id, status: 'completed' } });
        }
        active = null;
      }, 25);
      break;
    }
    case 'turn/steer': {
      const text = p.input[0].text;
      if (p.expectedTurnId !== active || text === 'refuse') { send({ id: m.id, error: { code: -32600, message: 'no active turn to steer' } }); if (text === 'refuse' && active) finish('completed'); break; }
      reply({ turnId: active });
      if (text.startsWith('never read')) break;
      read(p.clientUserMessageId, text);
      say(`steer-${p.clientUserMessageId}`, `answer: ${text}`);
      if (text !== 'more') finish('completed');
      break;
    }
    case 'thread/backgroundTerminals/terminate': if (p.processId === 'stuck') send({ id: m.id, error: { code: -32603, message: 'cannot stop it' } }); else reply({ terminated: true }); break;
    case 'turn/interrupt': {
      if (process.env.CODEX_TEST_COMPACT === 'late' && active?.startsWith('compact')) { compact(); finish('completed'); reply({}); break; }
      reply({});
      if (late) {
        hook('preToolUse', 'pre-tool-use:0:/<session-flags>/config.toml:exec-late');
        notice('item/started', { threadId: 'thread-test', item: { type: 'commandExecution', id: 'exec-late', processId: late, command: "/bin/bash -lc 'npm test'", source: 'unifiedExecStartup' } });
      }
      if (active) notice('turn/completed', { threadId: 'thread-test', turn: { id: active, status: 'interrupted' } });
      active = null; break;
    }
  }
});
