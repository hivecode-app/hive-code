// The PreToolUse decision for a host that answers hooks in-process (hook_callback) instead of through cli.ts.
// Unlike cli.ts, which exits 0 on its own errors, an internal error or a timeout here refuses the call.
import { ENV } from '@company/shared';
import { checkAuthority } from './authority.ts';
import { checkToolUse, companySetupPending } from './guard.ts';
import { checkMerge } from './merge.ts';
import { appendSpool } from './spool.ts';

const MERGE_TIMEOUT_MS = 8000;

export interface HookPayload { tool_name?: string; tool_input?: { command?: unknown }; cwd?: string }

async function reasonFor(p: HookPayload, env: NodeJS.ProcessEnv): Promise<string | null> {
  const direct = checkAuthority(p) ?? checkToolUse(p as Parameters<typeof checkToolUse>[0], {
    repo: env[ENV.repo], company: env[ENV.home], identity: env[ENV.identity], setupPending: companySetupPending(env[ENV.home]) });
  if (direct) return direct;
  const command = p.tool_input?.command;
  if (p.tool_name !== 'Bash' || typeof command !== 'string' || !/\bgh\b/.test(command)) return null;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((res) => {
    timer = setTimeout(() => res('Merge blocked: the review and CI check did not finish in time. Try again.'), MERGE_TIMEOUT_MS);
  });
  try { return await Promise.race([checkMerge(command, p.cwd ?? process.cwd()), late]); } finally { clearTimeout(timer); }
}

/** The hook's JSON output: a deny, or {} to let the call through. */
export async function preToolUse(payload: HookPayload, env: NodeJS.ProcessEnv, stateRoot: string, shift: string): Promise<Record<string, unknown>> {
  let reason: string | null;
  try { reason = await reasonFor(payload, env); } catch (e) { reason = `Tool blocked: the company guard failed (${(e as Error).message}).`; }
  if (!reason) return {};
  try { appendSpool(stateRoot, shift, { ts: new Date().toISOString(), event: 'PreToolUse.denied', pid: process.pid, payload }); } catch { /* the refusal stands */ }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}
