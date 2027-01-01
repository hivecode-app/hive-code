// The worker's own step list, per task: what it does now, what is done and what is left. Read from the agent's list as it
// works (adapter normalize.ts, codex-process.ts), never asked for. Kept in `meta`, so a restart, a compaction, a rest or a
// new conversation does not lose it.
import type { StepsChange, StepState } from '@company/shared';
import { workerTask } from './permission-mode.ts';
import type { ShiftRow } from './shifts.ts';
import type { Store } from './store.ts';

/** As the API sends it, in order. `active`: how the worker says it while it is on it ("writes the tests"); not every agent has one. */
export interface TaskStep { title: string; active: string | null; state: StepState }
/** `shift`: the conversation it is from, the only one where `id` means this step. */
interface SavedStep extends TaskStep { id: string | null; shift: string }

const TITLE_MAX = 200, STEPS_MAX = 100;
const key = (task: number) => `task-steps:${task}`;
const cut = (s: string) => s.trim().slice(0, TITLE_MAX);

function saved(store: Store, task: number): SavedStep[] {
  const v = store.getMeta(key(task));
  return v ? JSON.parse(v) as SavedStep[] : [];
}
const shown = (steps: SavedStep[]): TaskStep[] => steps.map(({ title, active, state }) => ({ title, active, state }));

/** Of these tasks, the ones that have a list: one read, however many tasks the list shows. */
export function tasksSteps(store: Store, tasks: number[]): Map<number, TaskStep[]> {
  const rows = store.db.prepare(`SELECT j.value AS task, m.value AS steps FROM json_each(?) j JOIN meta m ON m.key = 'task-steps:' || j.value`)
    .all(JSON.stringify(tasks)) as { task: number; steps: string }[];
  return new Map(rows.map((r) => [r.task, shown(JSON.parse(r.steps) as SavedStep[])]));
}

/** The task whose steps a shift of this worker writes; null = none (a lead, the manager). */
export function stepsTask(store: Store, identity: string, taskId: number | null): number | null {
  return taskId ?? workerTask(store, identity, null)?.id ?? null;
}

/**
 * A new conversation starts with an empty list and its agent counts from 1 again. With its first step, what the one before
 * finished stays above it, and what it left open goes: the new list says what is left.
 */
function changed(steps: SavedStep[], shift: string, c: StepsChange): SavedStep[] {
  const mine = (s: SavedStep) => s.shift === shift;
  const before = (titles: string[]) => steps.filter((s) => !mine(s) && s.state === 'done' && !titles.includes(s.title));
  if (c.op === 'set') {
    const list = c.steps.map((s): SavedStep => ({ id: null, shift, title: cut(s.title), active: null, state: s.state }));
    return list.length || steps.some(mine) ? [...before(list.map((s) => s.title)), ...list] : steps;
  }
  const at = steps.findIndex((s) => mine(s) && s.id === c.id);
  if (c.op === 'add') {
    const step: SavedStep = { id: c.id, shift, title: cut(c.title), active: c.active ? cut(c.active) : null, state: 'pending' };
    if (at < 0) return [...before([step.title]), ...steps.filter(mine), step];
    // The same line of the log again (hq stopped between writing this and its place in the log).
    if (steps[at]!.title === step.title) return steps;
    // The agent lost its list and counts from 1 again: from here on, the ids it had mean nothing.
    return [...steps.slice(0, at), ...steps.slice(at).filter((s) => s.state === 'done' && s.title !== step.title).map((s) => ({ ...s, id: null })), step];
  }
  if (at < 0) return steps;
  if (c.op === 'drop') return steps.filter((_, n) => n !== at);
  const s = steps[at]!;
  return steps.with(at, { ...s, ...(c.title ? { title: cut(c.title) } : {}), ...(c.active ? { active: cut(c.active) } : {}), ...(c.state ? { state: c.state } : {}) });
}

export function foldSteps(store: Store, row: ShiftRow, c: StepsChange): void {
  const task = stepsTask(store, row.identity, row.task_id);
  if (task == null) return;
  const was = saved(store, task), now = changed(was, row.id, c).slice(0, STEPS_MAX);
  if (JSON.stringify(now) === JSON.stringify(was)) return;
  store.setMeta(key(task), JSON.stringify(now));
  store.emit('task.steps', row.identity, { id: task, steps: shown(now) });
}

/** For the start of a new conversation, whose own list is empty. Null when there is nothing open to go on with. */
export function stepsForNewShift(store: Store, identity: string, shift: string): string | null {
  const taskId = (store.db.prepare('SELECT task_id FROM shifts WHERE id = ?').get(shift) as { task_id: number | null } | undefined)?.task_id ?? null;
  const task = stepsTask(store, identity, taskId);
  const steps = task == null ? [] : saved(store, task);
  if (!steps.some((s) => s.state !== 'done') || steps.some((s) => s.shift === shift)) return null;
  // What is left comes first: prime cuts a long list at its end.
  const inOrder = [...steps.filter((s) => s.state !== 'done'), ...steps.filter((s) => s.state === 'done')];
  return ['When this conversation began, your own list was empty. Going on with the task, add to it only what is left.',
    ...inOrder.map((s) => `- ${s.state}: ${s.title}`)].join('\n');
}
