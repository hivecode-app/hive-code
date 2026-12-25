// The PreToolUse decision, one for every engine: cli.ts answers a command hook with it (Codex, and Claude by default), and
// shift-host answers Claude's hook_callback with it, inside its own process (docs/decisions/0002).
import { ENV } from '@company/shared';
import { checkAuthority } from './authority.ts';
import { bounded, checkToolUse, companySetupPending, PATCH_TOOL, patchTargets, TooComplex } from './guard.ts';
import { HEAVY_EVENT, heavyReminder } from './heavy.ts';
import { checkMerge, detectMerges, type GhRun } from './merge.ts';
import { appendSpool, logHookError } from './spool.ts';

export interface PreToolUseOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision?: 'deny';
    permissionDecisionReason?: string;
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

/** Merge gate (dir-0011: an approving review and CI that is not red, running or cancelled): only a Bash command that merges a PR pays for `gh`. A check that does not finish in time blocks. */
async function mergeGate(payload: unknown, o: PreToolUseOptions): Promise<string | null> {
  const p = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown };
  const command = p.tool_input?.command;
  if (p.tool_name !== 'Bash' || typeof command !== 'string' || !/\bgh\b/.test(command)) return null;
  const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd();
  try {
    if (!bounded(() => detectMerges(command, cwd)).length) return null;
    o.onMerge?.();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((res) => {
      timer = setTimeout(() => res('Merge blocked: the review and CI check did not run (the `gh` call did not finish in time), and there is no merge without it passing. Try again.'), 8000);
    });
    try { return await Promise.race([checkMerge(command, cwd, o.gh), late]); } finally { clearTimeout(timer); }
  } catch (e) {
    logHookError(o.stateRoot, 'merge-gate', e);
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

async function denyReason(payload: unknown, o: PreToolUseOptions): Promise<string | null> {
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
  // #480: the five classes of the Authority section, before anything else.
  try { reason = bounded(() => checkAuthority(input)); } catch (e) { reason = failed('authority', e); }
  // #115: no writes into the main agent-company checkout.
  if (!reason) try {
    reason = bounded(() => checkToolUse(input, { repo: o.env[ENV.repo], company: o.env[ENV.home], identity: o.env[ENV.identity],
      setupPending: companySetupPending(o.env[ENV.home]) }));
  } catch (e) { reason = failed('guard', e); }
  return reason ?? mergeGate(payload, o);
}

/** The hook's answer, or null to let the call through. Only a block and a heavy command are spooled (the board sees them);
 *  every other tool call passes silently. */
export async function preToolUse(payload: unknown, o: PreToolUseOptions): Promise<PreToolUseOutput | null> {
  const reason = await denyReason(payload, o);
  if (reason) {
    try { appendSpool(o.stateRoot, o.shift, { ts: new Date().toISOString(), event: 'PreToolUse.denied', pid: process.pid, payload }); }
    catch (e) { logHookError(o.stateRoot, 'spool', e); }
    return denyOutput(reason);
  }
  // Stage 4 of resource management: a reminder, never a block. The event is how the false-positive rate is measured.
  try {
    const bp = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown } };
    const command = bp.tool_input?.command;
    const reminder = bp.tool_name === 'Bash' && typeof command === 'string' ? bounded(() => heavyReminder(command)) : null;
    if (reminder) {
      appendSpool(o.stateRoot, o.shift, { ts: new Date().toISOString(), event: HEAVY_EVENT, pid: process.pid, payload: { class: reminder.hit.class, what: reminder.hit.what, command } });
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reminder.text } };
    }
  } catch (e) { logHookError(o.stateRoot, 'heavy-reminder', e); }
  return null;
}
