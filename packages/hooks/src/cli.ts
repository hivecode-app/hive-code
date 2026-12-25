#!/usr/bin/env node
// `company hook <Event>`: spool the hook payload, and for SessionStart print
// the prime context. Always exits 0, never touches the network (B.3.3, B.5).
// `--strict` (every shift, docs/decisions/0001 and 0002): a PreToolUse that could not check the call refuses it, instead of passing.
import { homedir } from 'node:os';
import { ENV, shiftDir, statePaths } from '@company/shared';
import { writeCompactHandoff } from './compact.ts';
import { denyOutput, preToolUse, UNCHECKED } from './pre-tool-use.ts';
import { forgetCards } from './server-card.ts';
import { appendSpool, logHookError, UNKNOWN_SHIFT } from './spool.ts';
import { buildAdditionalContext, readPrimeFile } from './prime.ts';

const args = process.argv.slice(2);
const argEvent = (args[0] === 'hook' ? args[1] : args[0]) ?? '';
const strict = args.includes('--strict') && argEvent === 'PreToolUse';

const deny = (reason: string): void => { process.stdout.write(JSON.stringify(denyOutput(reason))); };

// Last-resort guard: a hook must never hold up the turn. A strict one refuses, and waits longer first: a loaded box is no reason to refuse.
const guardTimer = setTimeout(() => {
  if (strict) deny(UNCHECKED('it did not finish in time'));
  process.exit(0);
}, strict ? 8000 : 3000);
guardTimer.unref();

const stateRoot = statePaths(homedir(), process.env[ENV.stateDir] || undefined).root;

const logError = (where: string, err: unknown): void => logHookError(stateRoot, where, err);

process.on('uncaughtException', (e) => {
  logError('uncaught', e);
  if (strict) { deny(UNCHECKED('an internal error')); process.exit(0); }
  process.exitCode = 0;
});
process.exitCode = 0;

/** Async stdin read so the 3s guard stays live if Claude never closes stdin. */
function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (d: Buffer) => chunks.push(d));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', (e) => { logError('stdin', e); resolve(Buffer.concat(chunks).toString('utf8')); });
  });
}

async function main(): Promise<void> {
  const shift = process.env[ENV.shift] || UNKNOWN_SHIFT;

  const raw = await readStdin();
  let payload: unknown;
  try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { payload = { raw }; }

  const p = payload as { hook_event_name?: unknown; source?: unknown; agent_id?: unknown } | null;
  const event = argEvent || (typeof p?.hook_event_name === 'string' ? p.hook_event_name : 'unknown');

  if (event === 'PreToolUse') {
    const answer = await preToolUse(payload, { env: process.env, stateRoot, shift, strict, onMerge: () => clearTimeout(guardTimer),
      // The deny is written by then: end a second later, rather than wait for a `gh` past the hook's own timeout.
      onLate: () => { setTimeout(() => process.exit(), 1000).unref(); } });
    if (answer) process.stdout.write(JSON.stringify(answer));
    return;
  }

  try {
    appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event, pid: process.pid, payload });
  } catch (e) { logError('spool', e); }

  // A compaction drops the cards its conversation was shown, a subagent's too.
  if (event === 'PostCompact') {
    try { forgetCards(shiftDir(statePaths('', stateRoot), shift), (payload as { agent_id?: unknown } | null)?.agent_id); } catch (e) { logError('server-card', e); }
  }

  // Claude Code fires PostCompact and SessionStart for a compaction inside a subagent too: neither the worker's handoff nor its opening context.
  if (typeof p?.agent_id === 'string' && p.agent_id) return;

  if (event === 'PostCompact') {
    const cs = (payload as { compact_summary?: unknown } | null)?.compact_summary;
    if (typeof cs === 'string' && cs.trim()) {
      try { writeCompactHandoff(shiftDir(statePaths('', stateRoot), shift), cs); } catch (e) { logError('compact', e); }
    }
    return;
  }
  // A conversation with a finished worker goes on from where it was: nothing new to open it with.
  if (event !== 'SessionStart' || process.env[ENV.chatOnly]) return;
  try {
    const prime = readPrimeFile(stateRoot, shift);
    if (!prime) return;
    const source = typeof p?.source === 'string' ? p.source : 'unknown';
    const additionalContext = buildAdditionalContext(prime, source);
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
    }));
  } catch (e) { logError('prime', e); }
}

main().catch((e) => { logError('main', e); if (strict) deny(UNCHECKED('an internal error')); });
