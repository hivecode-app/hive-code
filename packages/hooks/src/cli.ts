#!/usr/bin/env node
// `company hook <Event>`: spool the hook payload, and for SessionStart print
// the prime context. Always exits 0, never touches the network (B.3.3, B.5).
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { companyDirOf, ENV, ownerReviewsOfRepo, readServersData, serversDirOf, shiftCompanyHome, shiftDir, statePaths, WAKE_HOOK_EVENT } from '@company/shared';
import { writeCompactHandoff } from './compact.ts';
import { checkToolUse, companySetupPending } from './guard.ts';
import { checkAuthority } from './authority.ts';
import { HEAVY_EVENT, heavyReminder } from './heavy.ts';
import { CARD_EVENT, forgetCards, serverCard, SETTLED_EVENT, settledAsk } from './server-card.ts';
import { companyRepo, contractGate } from './contract.ts';
import { checkMerge, detectMerges, type OwnersFor } from './merge.ts';
import { appendSpool, mkdirp, UNKNOWN_SHIFT } from './spool.ts';
import { wakeFromTool } from './wake.ts';

// Last-resort guard: a hook must never hold up the turn.
const guardTimer = setTimeout(() => process.exit(0), 3000);
guardTimer.unref();
import { buildAdditionalContext, readPrimeFile } from './prime.ts';

const stateRoot = statePaths(homedir(), process.env[ENV.stateDir] || undefined).root;

function logError(where: string, err: unknown): void {
  try {
    mkdirp(stateRoot);
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    appendFileSync(`${stateRoot}/hooks-errors.log`,
      `${new Date().toISOString()} pid=${process.pid} ${where}: ${msg}\n`);
  } catch { /* best effort */ }
}

process.on('uncaughtException', (e) => { logError('uncaught', e); process.exitCode = 0; });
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

/** Merge gate (dir-0011): only a Bash command that merges a PR pays for `gh`. A check that does not finish in time blocks. */
async function mergeGate(payload: unknown): Promise<string | null> {
  const p = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown };
  const command = p.tool_input?.command;
  if (p.tool_name !== 'Bash' || typeof command !== 'string' || !/\bgh\b/.test(command)) return null;
  const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd();
  try {
    if (!detectMerges(command, cwd).length) return null;
    clearTimeout(guardTimer);
    let timer: NodeJS.Timeout | undefined;
    // One deadline for the whole gate, inside the hook's own 10s: on it the contract check's processes stop too.
    const deadline = new AbortController();
    const late = new Promise<string>((res) => {
      timer = setTimeout(() => {
        deadline.abort();
        // A `gh` call already running (pr view, compare) is not tied to the deadline: the deny is written by then, so
        // the hook ends a second later rather than wait for it past its own timeout.
        setTimeout(() => process.exit(), 1000).unref();
        res('Merge blocked: the review check did not finish in time (`gh`, or the contract check), and there is no merge without it passing. Try again.');
      }, 8000);
    });
    // The area owners' approvals (owner_reviews) are read from the company's charters, by the PR's repo:
    // COMPANY_HOME, else hq.config.json's companyHome, as shift-host gives it.
    const home = shiftCompanyHome(undefined, process.env, stateRoot);
    const owners: OwnersFor | undefined = home
      ? (repo) => ({ ...ownerReviewsOfRepo(companyDirOf(home), repo), self: process.env[ENV.identity] || undefined })
      : undefined;
    // A PR in the company's own repo (COMPANY_HOME's origin): check:contract on its head too (task 3282).
    const contract = home ? contractGate(() => companyRepo(home), undefined, deadline.signal) : undefined;
    try { return await Promise.race([checkMerge(command, cwd, undefined, undefined, owners, contract), late]); } finally { clearTimeout(timer); }
  } catch (e) {
    logError('merge-gate', e);
    return 'Merge blocked: the review check did not run (an internal error in the hook), and there is no merge without it passing.';
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const argEvent = (args[0] === 'hook' ? args[1] : args[0]) ?? '';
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
    // #480: the five classes of the Authority section, before anything else.
    try { reason = checkAuthority((payload ?? {}) as object); } catch (e) { logError('authority', e); }
    if (!reason) try {
      reason = checkToolUse((payload ?? {}) as object, { repo: process.env[ENV.repo], company: process.env[ENV.home], identity: process.env[ENV.identity],
        setupPending: companySetupPending(process.env[ENV.home]) });
    } catch (e) { logError('guard', e); }
    if (!reason && shift !== UNKNOWN_SHIFT) {
      // Task 1955: a timer in the session becomes a wake in hq. If the spool cannot take it, the session's own timer runs.
      try {
        const w = wakeFromTool((payload ?? {}) as object, Date.now());
        if (w?.wake) appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event: WAKE_HOOK_EVENT, pid: process.pid, payload: w.wake });
        if (w) {
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: w.reason } }));
          return;
        }
      } catch (e) { logError('wake', e); }
    }
    if (!reason) reason = await mergeGate(payload);
    const serversData = () => {
      const home = shiftCompanyHome(undefined, process.env, stateRoot);
      return home ? { data: readServersData(home), file: `${serversDirOf(home)}/faults.yaml` } : null;
    };
    const cardDir = shiftDir(statePaths('', stateRoot), shift);
    // a question the owner already answered comes back once. Any error lets it through.
    if (!reason && shift !== UNKNOWN_SHIFT) try {
      const settled = settledAsk((payload ?? {}) as object, serversData, cardDir);
      if (settled) {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: settled.reason } }));
        appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event: SETTLED_EVENT, pid: process.pid, payload: { faults: settled.faults } });
        return;
      }
    } catch (e) { logError('settled-ask', e); return; }
    if (!reason) {
      const notes: string[] = [];
      // Stage 4 of resource management: a reminder, never a block. The event is how the false-positive rate is measured.
      try {
        const bp = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown } };
        const command = bp.tool_input?.command;
        const reminder = bp.tool_name === 'Bash' && typeof command === 'string' ? heavyReminder(command) : null;
        if (reminder) {
          notes.push(reminder.text);
          appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event: HEAVY_EVENT, pid: process.pid, payload: { class: reminder.hit.class, what: reminder.hit.what, command } });
        }
      } catch (e) { logError('heavy-reminder', e); }
      // what already happened on the server the call names. Any error is silence, the call goes on.
      if (shift !== UNKNOWN_SHIFT) try {
        const card = serverCard((payload ?? {}) as object, serversData, cardDir);
        if (card) {
          notes.push(card.text);
          appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event: CARD_EVENT, pid: process.pid,
            payload: { tool: (payload as { tool_name?: unknown }).tool_name, servers: card.servers, faults: card.faults, notes: card.notes } });
        }
      } catch (e) { logError('server-card', e); }
      if (notes.length) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: notes.join('\n\n') } }));
      return;
    }
    try { appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event: 'PreToolUse.denied', pid: process.pid, payload }); }
    catch (e) { logError('spool', e); }
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }));
    return;
  }

  try {
    appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event, pid: process.pid, payload });
  } catch (e) { logError('spool', e); }

  if (event === 'PostCompact') {
    try { forgetCards(shiftDir(statePaths('', stateRoot), shift), (payload as { agent_id?: unknown } | null)?.agent_id); } catch (e) { logError('server-card', e); }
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

main().catch((e) => logError('main', e));
