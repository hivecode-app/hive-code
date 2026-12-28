// PreToolUse (task 1955): a worker's CronCreate or ScheduleWakeup becomes a wake in hq (hq wakes.ts). A timer inside the
// session dies with it when the worker rests (restAfterMs) or its shift rotates, and the time it committed to passes
// with no one up. The hook sees both tools (checked against the CLI 2.1.289: the matcher reaches deferred tools too,
// with their tool_input), spools the time it read (WAKE_HOOK_EVENT, hq turns it into a wake when it collects the spool),
// and refuses the in-session timer with a reason that says where the wake went. Monitor and a loop in the background
// have no time to read: the system prompt tells the worker to set `status` with `wake_at` for them.
import type { WakeHookPayload } from '@company/shared';

export const WAKE_TOOLS = ['CronCreate', 'ScheduleWakeup'] as const;

/** Two weeks: as far as hq takes a wake (estimates.ts parseWhen). */
const MAX_AHEAD_MS = 14 * 24 * 3600_000;

/** One cron field → the values it allows in [min, max], or null when it is not one this reads. */
function field(spec: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const step = m[4] ? Number(m[4]) : 1;
    const lo = m[1] === '*' ? min : Number(m[2]);
    const hi = m[1] === '*' ? max : m[3] != null ? Number(m[3]) : m[4] ? max : lo;
    if (step < 1 || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/**
 * The next minute after `from` that a five-field cron matches, in the local zone (as the CLI reads CronCreate's cron).
 * Null when it is not five plain fields, or matches nothing in the next two weeks.
 */
export function nextCron(expr: string, from: number): number | null {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, h, dom, mon, dow] = [field(f[0]!, 0, 59), field(f[1]!, 0, 23), field(f[2]!, 1, 31), field(f[3]!, 1, 12), field(f[4]!, 0, 7)];
  if (!mi || !h || !dom || !mon || !dow) return null;
  if (dow.has(7)) dow.add(0);
  // Cron's rule: with both day fields restricted, either one matches.
  const domAny = f[2] === '*', dowAny = f[4] === '*';
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < MAX_AHEAD_MS / 60_000; i++, d.setMinutes(d.getMinutes() + 1)) {
    if (!mi.has(d.getMinutes()) || !h.has(d.getHours()) || !mon.has(d.getMonth() + 1)) continue;
    const day = domAny && dowAny ? true : domAny ? dow.has(d.getDay()) : dowAny ? dom.has(d.getDate()) : dom.has(d.getDate()) || dow.has(d.getDay());
    if (day) return d.getTime();
  }
  return null;
}

const line = (v: unknown): string => (typeof v === 'string' ? (v.split('\n').map((x) => x.trim()).find(Boolean) ?? '') : '').slice(0, 200);

/** What the hook does with a tool call: null = not a timer it takes (let it run). */
export type WakeDecision = { wake: WakeHookPayload; reason: string } | { wake: null; reason: string } | null;

export function wakeFromTool(payload: { tool_name?: unknown; tool_input?: unknown; tool_use_id?: unknown }, now: number): WakeDecision {
  const tool = payload.tool_name;
  if (tool !== 'CronCreate' && tool !== 'ScheduleWakeup') return null;
  const input = (payload.tool_input ?? {}) as Record<string, unknown>;
  const id = typeof payload.tool_use_id === 'string' ? payload.tool_use_id : null;
  const how = 'A timer inside this session dies when the session rests or its shift rotates, so hq keeps it instead.';
  const instead = 'Set it with the `status` tool of the `company` MCP: `wake_at` (HH:MM, or a date and time) and `wake_reason` (one line).';
  let at: number | null;
  let reason: string;
  let recurring = false;
  if (tool === 'ScheduleWakeup') {
    // Ending a /loop is not a timer.
    if (input.stop === true) return null;
    const s = Number(input.delaySeconds);
    at = Number.isFinite(s) && s > 0 ? now + Math.round(s) * 1000 : null;
    reason = line(input.reason) || line(input.prompt);
  } else {
    at = typeof input.cron === 'string' ? nextCron(input.cron, now) : null;
    reason = line(input.prompt);
    recurring = input.recurring !== false;
  }
  if (at == null || at - now > MAX_AHEAD_MS) {
    return { wake: null, reason: `Not scheduled: hq could not read a time in the next two weeks from this ${tool}. ${how} ${instead}` };
  }
  const when = new Date(at).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z');
  const mins = Math.max(1, Math.round((at - now) / 60_000));
  return {
    wake: { at, reason: reason || `${tool}`, tool, tool_use_id: id, input },
    reason: `Not created in the session: hq recorded it as a wake at ${when} (in ${mins} minutes), "${reason || tool}". ${how} `
      + 'At that time hq sends you a message, and brings your shift up if it is resting. Carry on with your work, or end the turn.'
      + (recurring ? ' Only the next run of this cron is kept: when it wakes you, set the one after it.' : '')
      + ` To change it: ${instead}`,
  };
}
