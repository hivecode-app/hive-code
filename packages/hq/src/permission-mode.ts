// Permission mode of Claude task workers: `bypassPermissions` (default) or Claude Code's `auto`, whose classifier checks
// each action. Set at the task's first launch (open_team, else the work settings) and kept for every run of it. Measured on
// 2.1.358: a block does not end the turn, 20 in a row end it with an error, and the process stays alive. Whoever ended it,
// a turn that ends after a block nobody heard of is reported here.
import { readlinkSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { AUTO_MODE_MIN_VERSION, autoModeSupported } from '@company/shared';
import type { HqConfig } from './config.ts';
import { codexOf } from './codex-quota.ts';
import type { ShiftRow } from './shifts.ts';
import type { Store } from './store.ts';
import type { Charter } from './workspace.ts';

export type PermissionMode = 'bypassPermissions' | 'auto';
export const PERMISSION_MODES: readonly string[] = ['bypassPermissions', 'auto'];

export interface ModeTask { id: number; ref: string | null; title: string; project: string | null; state: string; labels: string; permission_mode: PermissionMode | null }

/** The task of a task worker; a fresh shift of one may carry no task id. Undefined for standing workers and conversations. */
export function workerTask(store: Store, identity: string, taskId: number | null): ModeTask | undefined {
  return store.db.prepare(`SELECT t.id, t.ref, t.title, t.project, t.state, t.labels, t.permission_mode FROM tasks t JOIN identities i ON i.id = t.identity
    WHERE t.identity = ? AND i.team_kind = 'task' AND (? IS NULL OR t.id = ?) ORDER BY t.updated_at DESC LIMIT 1`).get(identity, taskId, taskId) as ModeTask | undefined;
}

/** The Claude Code that shifts here run (adapter binary.ts). Null when it cannot be read: the adapter checks what really started. */
function claudeVersion(cfg: HqConfig): string | null {
  if (cfg.claudeVersion !== undefined) return cfg.claudeVersion;
  if (process.env.COMPANY_CLAUDE_BIN) return null;
  try { return readlinkSync(join(homedir(), '.local/share/agent-company/claude/current')); } catch { return null; }
}

/** Why auto mode cannot be chosen now, or null. */
export function autoModeRefusal(cfg: HqConfig): { min: string; version: string } | null {
  const version = claudeVersion(cfg);
  return version == null || autoModeSupported(version) ? null : { min: AUTO_MODE_MIN_VERSION, version };
}

/** The mode this run starts in; the first launch of a task decides it for good. */
export function launchMode(store: Store, identity: string, taskId: number | null, autoByDefault: boolean): PermissionMode {
  const t = workerTask(store, identity, taskId);
  if (!t || codexOf(t.labels)) return 'bypassPermissions';
  if (t.permission_mode) return t.permission_mode;
  if (t.state === 'done') return 'bypassPermissions';
  const mode: PermissionMode = autoByDefault ? 'auto' : 'bypassPermissions';
  store.db.prepare('UPDATE tasks SET permission_mode = ? WHERE id = ?').run(mode, t.id);
  return mode;
}

/** settings.autoMode.environment: facts about where the worker runs, for the classifier. Never a permission. */
export function autoEnvironment(charter: Charter | null, cwd: string, machine: string): string[] {
  const repos = [...new Set((charter?.checkouts ?? []).map((c) => c.repo).filter((r): r is string => !!r))];
  return [
    `Organization: a software company whose workers are coding agents${charter ? `. This worker is on the project ${charter.project}` : ''}.`,
    ...(repos.length ? [`Source control: the project's own GitHub ${repos.length > 1 ? 'repositories' : 'repository'} ${repos.map((r) => `github.com/${r}`).join(', ')}.`] : []),
    `Working directory: ${cwd}, on the worker's own task branch.`,
    `This machine (${machine === 'local' ? hostname() : machine}): the company's own server, where the workers run.`,
    'Internal service: the `company` MCP server (mcp__company__*), how the workers report to each other and to the owner.',
  ];
}

const command = (input: unknown): string => {
  const c = (input as { command?: unknown } | null | undefined)?.command;
  return (typeof c === 'string' ? c : JSON.stringify(input ?? {})).slice(0, 2000);
};

/** A `system/permission_denied` of the CLI: kept once for the comparison, and returned as text for the report. */
export function recordDenial(store: Store, row: ShiftRow, ts: string, raw: Record<string, unknown>): string {
  const id = String(raw.tool_use_id ?? ts), tool = String(raw.tool_name ?? ''), reason = String(raw.decision_reason ?? raw.message ?? '').slice(0, 1000);
  const use = store.db.prepare(`SELECT json_extract(data, '$.ev.input') input FROM events WHERE identity = ? AND type = 'engine.tool_use'
    AND json_extract(data, '$.shift') = ? AND json_extract(data, '$.ev.toolUseId') = ? ORDER BY seq DESC LIMIT 1`)
    .get(row.identity, row.id, id) as { input: string | null } | undefined;
  const what = use?.input ? command(JSON.parse(use.input)) : '';
  const at = Date.parse(ts);
  store.db.prepare(`INSERT OR IGNORE INTO permission_denials (shift, tool_use_id, identity, task_id, ts, tool, command, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, id, row.identity, workerTask(store, row.identity, row.task_id)?.id ?? null, Number.isFinite(at) ? at : store.now(), tool, what, reason);
  return `${tool}${what ? `: ${what.slice(0, 300)}` : ''}\n${reason.slice(0, 600)}`;
}

/** `reason` null: only counted (the comparison), not shown as stuck. */
export function markStuck(store: Store, taskId: number, reason: string | null): void {
  store.db.prepare('UPDATE tasks SET stuck_at = ?, stuck_reason = COALESCE(?, stuck_reason) WHERE id = ?').run(store.now(), reason?.slice(0, 300) ?? null, taskId);
}

export interface TaskDenial { ts: number; tool: string; command: string; reason: string }
/** The tasks with a denial at all: the task list asks for the denials of these only, not once per task (task-product.ts). */
export function tasksDenied(store: Store): Set<number> {
  return new Set(store.db.prepare('SELECT DISTINCT task_id FROM permission_denials WHERE task_id IS NOT NULL').pluck().all() as number[]);
}
export function taskDenials(store: Store, taskId: number, limit = 20): { count: number; last: TaskDenial[] } {
  const { count } = store.db.prepare('SELECT COUNT(*) count FROM permission_denials WHERE task_id = ?').get(taskId) as { count: number };
  return { count, last: count ? store.db.prepare('SELECT ts, tool, command, reason FROM permission_denials WHERE task_id = ? ORDER BY ts DESC LIMIT ?').all(taskId, limit) as TaskDenial[] : [] };
}

export interface ModeStats {
  mode: PermissionMode; tasks: number; done: number; stuck: number; denials: number; tasks_with_denials: number;
  /** Of the done tasks: from the start to the end of the last turn, on average. */
  avg_ms: number | null;
  input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; output_tokens: number;
}
/** Per mode, the tasks that started in it. A task counts as stuck once it ever stopped: a block nobody heard of, `blocked`, or no progress. */
export function modeStats(store: Store): ModeStats[] {
  const rows = store.db.prepare(`SELECT t.permission_mode mode, COUNT(*) tasks,
      SUM(t.state = 'done' AND NOT EXISTS (SELECT 1 FROM json_each(t.labels) WHERE value = 'cancelled')) done,
      SUM(t.stuck_at IS NOT NULL) stuck, SUM(t.n) denials, SUM(t.n > 0) tasks_with_denials,
      AVG(CASE WHEN t.state = 'done' AND NOT EXISTS (SELECT 1 FROM json_each(t.labels) WHERE value = 'cancelled') THEN u.ended - t.started_at END) avg_ms,
      SUM(COALESCE(u.input, 0)) input_tokens, SUM(COALESCE(u.read, 0)) cache_read_input_tokens,
      SUM(COALESCE(u.write, 0)) cache_creation_input_tokens, SUM(COALESCE(u.output, 0)) output_tokens
    FROM (SELECT t.*, (SELECT COUNT(*) FROM permission_denials p WHERE p.task_id = t.id) n FROM tasks t
        WHERE t.permission_mode IS NOT NULL AND t.started_at IS NOT NULL) t
      LEFT JOIN (SELECT identity, MAX(ts) ended, SUM(input_tokens) input, SUM(cache_read_input_tokens) read,
        SUM(cache_creation_input_tokens) write, SUM(output_tokens) output FROM turn_cache WHERE task_id IS NOT NULL GROUP BY identity) u ON u.identity = t.identity
    GROUP BY t.permission_mode`).all() as ModeStats[];
  return PERMISSION_MODES.map((mode) => {
    const r = rows.find((x) => x.mode === mode);
    return r ? { ...r, avg_ms: r.avg_ms == null ? null : Math.round(r.avg_ms) }
      : { mode: mode as PermissionMode, tasks: 0, done: 0, stuck: 0, denials: 0, tasks_with_denials: 0, avg_ms: null,
        input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
  });
}
