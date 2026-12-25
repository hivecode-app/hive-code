#!/usr/bin/env node
// `company hook <Event>`: spool the hook payload, and for SessionStart print
// the prime context. Always exits 0, never touches the network (B.3.3, B.5).
// `--strict` (Codex, docs/decisions/0001): a PreToolUse that could not check the call refuses it, instead of passing.
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { ENV, shiftDir, statePaths } from '@company/shared';
import { writeCompactHandoff } from './compact.ts';
import { checkToolUse, companySetupPending, PATCH_TOOL, patchTargets } from './guard.ts';
import { checkAuthority } from './authority.ts';
import { HEAVY_EVENT, heavyReminder } from './heavy.ts';
import { checkMerge, detectMerges } from './merge.ts';
import { appendSpool, mkdirp, UNKNOWN_SHIFT } from './spool.ts';

import { buildAdditionalContext, readPrimeFile } from './prime.ts';

const args = process.argv.slice(2);
const argEvent = (args[0] === 'hook' ? args[1] : args[0]) ?? '';
const strict = args.includes('--strict') && argEvent === 'PreToolUse';

const deny = (reason: string): void => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }));
};
const UNCHECKED = (why: string): string =>
  `Blocked: the company's guard could not check this call (${why}), and on this engine nothing runs unchecked. Try again; if it repeats, report it, and do not work around it.`;

// Last-resort guard: a hook must never hold up the turn. A strict one refuses, and waits longer first: a loaded box is no reason to refuse.
const guardTimer = setTimeout(() => {
  if (strict) deny(UNCHECKED('it did not finish in time'));
  process.exit(0);
}, strict ? 8000 : 3000);
guardTimer.unref();

const stateRoot = statePaths(homedir(), process.env[ENV.stateDir] || undefined).root;

function logError(where: string, err: unknown): void {
  try {
    mkdirp(stateRoot);
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    appendFileSync(`${stateRoot}/hooks-errors.log`,
      `${new Date().toISOString()} pid=${process.pid} ${where}: ${msg}\n`);
  } catch { /* best effort */ }
}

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

/** Merge gate (dir-0011: an approving review and CI that is not red, running or cancelled): only a Bash command that merges a PR pays for `gh`. A check that does not finish in time blocks. */
async function mergeGate(payload: unknown): Promise<string | null> {
  const p = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown };
  const command = p.tool_input?.command;
  if (p.tool_name !== 'Bash' || typeof command !== 'string' || !/\bgh\b/.test(command)) return null;
  const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd();
  try {
    if (!detectMerges(command, cwd).length) return null;
    clearTimeout(guardTimer);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((res) => {
      timer = setTimeout(() => res('Merge blocked: the review and CI check did not run (the `gh` call did not finish in time), and there is no merge without it passing. Try again.'), 8000);
    });
    try { return await Promise.race([checkMerge(command, cwd), late]); } finally { clearTimeout(timer); }
  } catch (e) {
    logError('merge-gate', e);
    return 'Merge blocked: the review and CI check did not run (an internal error in the hook), and there is no merge without it passing.';
  }
}

/** What a strict hook cannot read in the call: an engine that changed its input must not turn the guard off. */
function unreadable(payload: unknown): string | null {
  const p = (payload && typeof payload === 'object' ? payload : {}) as { tool_name?: unknown; tool_input?: { command?: unknown } | null };
  if (typeof p.tool_name !== 'string' || !p.tool_name) return 'the call has no tool name';
  if (p.tool_name !== 'Bash' && p.tool_name !== PATCH_TOOL) return null;
  const command = p.tool_input?.command;
  if (typeof command !== 'string') return 'the call has no command text';
  return p.tool_name === PATCH_TOOL && !patchTargets(command).length ? 'no file name was found in the patch' : null;
}

async function main(): Promise<void> {
  const shift = process.env[ENV.shift] || UNKNOWN_SHIFT;

  const raw = await readStdin();
  let payload: unknown;
  try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { payload = { raw }; }

  const p = payload as { hook_event_name?: unknown; source?: unknown } | null;
  const event = argEvent || (typeof p?.hook_event_name === 'string' ? p.hook_event_name : 'unknown');

  if (event === 'PreToolUse') {
    // #115: no writes into the main agent-company checkout. Only a block is spooled (the board sees it);
    // every other tool call passes silently.
    let reason: string | null = null;
    const failed = (where: string, e: unknown): string | null => { logError(where, e); return strict ? UNCHECKED('an internal error') : null; };
    if (strict) {
      const why = unreadable(payload);
      if (why) reason = UNCHECKED(why);
    }
    // #480: the five classes of the Authority section, before anything else.
    if (!reason) try { reason = checkAuthority((payload ?? {}) as object); } catch (e) { reason = failed('authority', e); }
    if (!reason) try {
      reason = checkToolUse((payload ?? {}) as object, { repo: process.env[ENV.repo], company: process.env[ENV.home], identity: process.env[ENV.identity],
        setupPending: companySetupPending(process.env[ENV.home]) });
    } catch (e) { reason = failed('guard', e); }
    if (!reason) reason = await mergeGate(payload);
    if (!reason) {
      // Stage 4 of resource management: a reminder, never a block. The event is how the false-positive rate is measured.
      try {
        const bp = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown } };
        const command = bp.tool_input?.command;
        const reminder = bp.tool_name === 'Bash' && typeof command === 'string' ? heavyReminder(command) : null;
        if (reminder) {
          appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event: HEAVY_EVENT, pid: process.pid, payload: { class: reminder.hit.class, what: reminder.hit.what, command } });
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reminder.text } }));
        }
      } catch (e) { logError('heavy-reminder', e); }
      return;
    }
    try { appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event: 'PreToolUse.denied', pid: process.pid, payload }); }
    catch (e) { logError('spool', e); }
    deny(reason);
    return;
  }

  try {
    appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event, pid: process.pid, payload });
  } catch (e) { logError('spool', e); }

  if (event === 'PostCompact') {
    const cs = (payload as { compact_summary?: unknown } | null)?.compact_summary;
    if (typeof cs === 'string' && cs.trim()) {
      try { writeCompactHandoff(shiftDir(statePaths('', stateRoot), shift), cs); } catch (e) { logError('compact', e); }
    }
    return;
  }
  if (event !== 'SessionStart') return;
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
