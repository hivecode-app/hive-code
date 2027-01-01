// The PreToolUse decision, one for every engine: cli.ts answers a command hook with it (Codex, and Claude by default), and
// shift-host answers Claude's hook_callback with it, inside its own process (docs/decisions/0002).
import { companyDirOf, ENV, ownerReviewsOfRepo, readServersData, serversDirOf, shiftCompanyHome, shiftDir, statePaths, WAKE_HOOK_EVENT } from '@company/shared';
import { checkAuthority } from './authority.ts';
import { companyRepo, contractGate, localTree } from './contract.ts';
import { bounded, checkToolUse, companySetupPending, PATCH_TOOL, patchTargets, TooComplex } from './guard.ts';
import { HEAVY_EVENT, heavyCall } from './heavy.ts';
import { checkMerge, detectMerges, type GhRun, type OwnersFor } from './merge.ts';
import { CARD_EVENT, serverCard, SETTLED_EVENT, settledAsk } from './server-card.ts';
import { checkRemotePower } from './remote-power.ts';
import { appendSpool, logHookError, UNKNOWN_SHIFT } from './spool.ts';
import { checkTmpGlob } from './tmp-glob.ts';
import { wakeFromTool } from './wake.ts';

export interface PreToolUseOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision?: 'deny' | 'allow';
    permissionDecisionReason?: string;
    updatedInput?: Record<string, unknown>;
    additionalContext?: string;
  };
}

export interface PreToolUseOptions {
  /** Where COMPANY_* is read from: the hook's own environment, or the worker's when the host answers. */
  env: NodeJS.ProcessEnv;
  stateRoot: string;
  shift: string;
  /** A call that could not be checked is refused, instead of passing. */
  strict: boolean;
  /** The call merges a PR, so `gh` runs now and the answer takes longer. */
  onMerge?: () => void;
  /** The merge gate ran out of time and answers a deny. A `gh` already running may outlive it: a hook of its own process ends then. */
  onLate?: () => void;
  gh?: GhRun;
}

export const denyOutput = (reason: string): PreToolUseOutput => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
});

export const UNCHECKED = (why: string): string =>
  `Blocked: the company's guard could not check this call (${why}), and on this engine nothing runs unchecked. Try again; if it repeats, report it, and do not work around it.`;

const TOO_COMPLEX = "Blocked: this command is too complex for the company's guard to check (too many nested or repeated parentheses). Split it, or put it in a script file.";

/** What a finished worker may call while the owner talks to it. A list of what is allowed, so a new tool is refused until it
 *  is added. Of Bash only a plain search (plainGrep): Claude Code has no Grep tool on every version, and its `grep` is the search there. */
const CHAT_TOOLS = new Set(['Read', 'Grep', 'Glob', 'ToolSearch', 'mcp__company__tell', 'mcp__company__recall']);

/** One `grep` on files, and at most `| head`. Flags are a list of what is allowed: the `grep` of Claude Code is ugrep, and some
 *  of its flags run a command or write a file (`--filter`, `--pager`, `--save-config`), also when quoted. */
const WORD = /'[^'\n]*'|"(?:[^"$`\\\n]|\\[^"$`\n])*"|[\w./,:=@%+-]+/;
const GREP = new RegExp(`^grep((?: +(?:${WORD.source}))+)(?: *\\| *head(?: +-(?:n *)?\\d+)?)?$`);
const GREP_FLAG = /^-[ivnwcolLhHrsqEFGP]*(?:[ABCm]\d*|e)?$/;
export function plainGrep(command: string): boolean {
  const words = GREP.exec(command.trim())?.[1]!.match(new RegExp(WORD, 'g'));
  return !!words && words.every((w) => !/^['"]?-/.test(w) || GREP_FLAG.test(w));
}

const CHAT_ONLY = 'Blocked: your task is closed, and this is only a conversation. You can read files (Read, Glob), search them with one plain command (`grep -n -i \'words\' <file>`, at most `| head -20` after it), `recall` and `tell`. '
  + 'If something has to be changed or run, pass it to your team lead with `tell`, with the context, and say in your answer that you did.';

/** Merge gate (dir-0011: an approving review, the area owners' approvals, and CI that is not red, running or cancelled): only a Bash
 *  command that merges a PR pays for `gh`. A check that does not finish in time blocks. */
async function mergeGate(payload: unknown, o: PreToolUseOptions): Promise<string | null> {
  const p = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown };
  const command = p.tool_input?.command;
  if (p.tool_name !== 'Bash' || typeof command !== 'string' || !/\bgh\b/.test(command)) return null;
  const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd();
  try {
    if (!bounded(() => detectMerges(command, cwd)).length) return null;
    o.onMerge?.();
    let timer: NodeJS.Timeout | undefined;
    // One deadline for the whole gate, inside the hook's own timeout: on it the contract check's processes stop too.
    const deadline = new AbortController();
    const late = new Promise<string>((res) => {
      timer = setTimeout(() => {
        deadline.abort();
        o.onLate?.();
        res('Merge blocked: the review and CI check did not finish in time (`gh`, or the contract check), and there is no merge without it passing. Try again.');
      }, 8000);
    });
    // The area owners' approvals (owner_reviews) are read from the company's charters, by the PR's repo:
    // COMPANY_HOME, else hq.config.json's companyHome, as shift-host gives it.
    const home = shiftCompanyHome(undefined, o.env, o.stateRoot);
    const owners: OwnersFor | undefined = home
      ? (repo) => ({ ...ownerReviewsOfRepo(companyDirOf(home), repo), self: o.env[ENV.identity] || undefined })
      : undefined;
    // A PR in the company's own repo (COMPANY_HOME's origin): check:contract on its head too.
    const contract = home ? contractGate(() => companyRepo(home), localTree(home), deadline.signal) : undefined;
    try { return await Promise.race([checkMerge(command, cwd, o.gh, undefined, owners, contract), late]); } finally { clearTimeout(timer); }
  } catch (e) {
    logHookError(o.stateRoot, 'merge-gate', e);
    return 'Merge blocked: the review and CI check did not run (an internal error in the hook), and there is no merge without it passing. Try again; if it repeats, report it to your team lead, and do not work around it.';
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

function guardReason(payload: unknown, o: PreToolUseOptions): string | null {
  const failed = (where: string, e: unknown): string | null => {
    logHookError(o.stateRoot, where, e);
    if (e instanceof TooComplex) return TOO_COMPLEX;
    return o.strict ? UNCHECKED('an internal error') : null;
  };
  const input = (payload ?? {}) as object;
  const why = o.strict ? unreadable(payload) : null;
  if (why) return UNCHECKED(why);
  if (o.env[ENV.chatOnly]) {
    const { tool_name: tool, tool_input: args } = input as { tool_name?: unknown; tool_input?: { command?: unknown } };
    if (!CHAT_TOOLS.has(String(tool)) && !(tool === 'Bash' && plainGrep(String(args?.command ?? '')))) return CHAT_ONLY;
  }
  let reason: string | null = null;
  // #480: the classes of authority.ts, before anything else.
  try { reason = bounded(() => checkAuthority(input)); } catch (e) { reason = failed('authority', e); }
  // #115: no writes into the main agent-company checkout.
  if (!reason) try {
    reason = bounded(() => checkToolUse(input, { repo: o.env[ENV.repo], company: o.env[ENV.home], identity: o.env[ENV.identity],
      setupPending: companySetupPending(o.env[ENV.home]) }));
  } catch (e) { reason = failed('guard', e); }
  // A delete by pattern in the /tmp every shift shares, and a restart of another server over ssh that does not say it is deliberate.
  if (!reason) try { reason = bounded(() => checkTmpGlob(input, o.env.TMPDIR)); } catch (e) { reason = failed('tmp-glob', e); }
  if (!reason) try { reason = bounded(() => checkRemotePower(input)); } catch (e) { reason = failed('remote-power', e); }
  return reason;
}

/** The hook's answer, or null to let the call through. A block, a timer kept as a wake, a heavy command and a server's card are
 *  spooled (the board sees them); every other tool call passes silently. */
export async function preToolUse(payload: unknown, o: PreToolUseOptions): Promise<PreToolUseOutput | null> {
  const input = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown } };
  const known = o.shift !== UNKNOWN_SHIFT;
  const spool = (event: string, data: unknown): void => {
    appendSpool(o.stateRoot, o.shift, { ts: new Date().toISOString(), event, pid: process.pid, payload: data });
  };
  let reason = guardReason(payload, o);
  // A timer in the session becomes a wake in hq. If the spool cannot take it, the session's own timer runs.
  if (!reason && known) try {
    const w = wakeFromTool(input, Date.now());
    if (w?.wake) spool(WAKE_HOOK_EVENT, w.wake);
    if (w) return denyOutput(w.reason);
  } catch (e) { logHookError(o.stateRoot, 'wake', e); }
  reason ??= await mergeGate(payload, o);
  if (reason) {
    try { spool('PreToolUse.denied', payload); }
    catch (e) { logHookError(o.stateRoot, 'spool', e); }
    return denyOutput(reason);
  }
  const serversData = () => {
    const home = shiftCompanyHome(undefined, o.env, o.stateRoot);
    return home ? { data: readServersData(home), file: `${serversDirOf(home)}/faults.yaml` } : null;
  };
  const cardDir = shiftDir(statePaths('', o.stateRoot), o.shift);
  // A question the owner already answered comes back once. Any error lets it through.
  if (known) {
    let settled: ReturnType<typeof settledAsk> = null;
    try { settled = settledAsk(input, serversData, cardDir); } catch (e) { logHookError(o.stateRoot, 'settled-ask', e); }
    if (settled) {
      try { spool(SETTLED_EVENT, { faults: settled.faults }); } catch (e) { logHookError(o.stateRoot, 'spool', e); }
      return denyOutput(settled.reason);
    }
  }
  const notes: string[] = [];
  let changed: Record<string, unknown> | undefined;
  // Codex takes a changed call only with an `allow`. On Claude an `allow` would skip the checks of auto mode, so it gets none.
  const codex = typeof (payload as { turn_id?: unknown } | null)?.turn_id === 'string';
  try {
    const args = input.tool_input as (Record<string, unknown> & { command: string }) | undefined;
    const heavy = known && input.tool_name === 'Bash' && typeof args?.command === 'string' ? bounded(() => heavyCall(args, codex)) : null;
    if (heavy) {
      spool(HEAVY_EVENT, { class: heavy.hit.class, what: heavy.hit.what, command: args!.command, refused: !heavy.input });
      if (!heavy.input) return denyOutput(heavy.text);
      notes.push(heavy.text);
      changed = heavy.input;
    }
  } catch (e) { logHookError(o.stateRoot, 'heavy-queue', e); }
  // What already happened on the server the call names. Any error is silence, the call goes on.
  if (known) try {
    const card = bounded(() => serverCard(input, serversData, cardDir));
    if (card) {
      notes.push(card.text);
      spool(CARD_EVENT, { tool: input.tool_name, servers: card.servers, faults: card.faults, notes: card.notes });
    }
  } catch (e) { logHookError(o.stateRoot, 'server-card', e); }
  return notes.length ? { hookSpecificOutput: { hookEventName: 'PreToolUse',
    ...(changed ? { ...(codex ? { permissionDecision: 'allow' as const } : {}), updatedInput: changed } : {}), additionalContext: notes.join('\n\n') } } : null;
}
