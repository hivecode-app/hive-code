// The worker's step list, from each agent's own wire shapes into the one shape hq reads (StepsChange).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, type StreamState } from '../src/normalize.ts';
import { buildEnv } from '../src/spec.ts';

const use = (id: string, name: string, input: unknown, parent: string | null = null) =>
  ({ type: 'assistant', parent_tool_use_id: parent, message: { id: 'm', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, content: string, parent: string | null = null, isError = false) =>
  ({ type: 'user', parent_tool_use_id: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });
/** The changes these lines of stdout make. */
const changes = (lines: object[]) => {
  const st: StreamState = {};
  return lines.flatMap((l) => normalize(l, st).events).flatMap((e) => (e.kind === 'steps' ? [e.change] : []));
};

test('Claude Code: a step is added and changed only when its call succeeded (shapes of 2.1.358)', () => {
  assert.deepEqual(changes([
    use('a', 'TaskCreate', { subject: 'כתיבת הבדיקות', description: 'd', activeForm: 'כותב את הבדיקות' }),
    use('b', 'TaskCreate', { subject: 'בדיקה עצמאית', description: 'd' }),
    result('b', 'Task #2 created successfully: בדיקה עצמאית'),
    result('a', 'Task #1 created successfully: כתיבת הבדיקות'),
    use('c', 'TaskUpdate', { taskId: '1', status: 'in_progress' }), result('c', 'Updated task #1 status'),
    use('d', 'TaskUpdate', { taskId: '1', status: 'completed' }), result('d', 'Updated task #1 status'),
    use('e', 'TaskUpdate', { taskId: '2', status: 'deleted' }), result('e', 'Updated task #2 deleted'),
  ]), [
    { op: 'add', id: '2', title: 'בדיקה עצמאית' },
    { op: 'add', id: '1', title: 'כתיבת הבדיקות', active: 'כותב את הבדיקות' },
    { op: 'change', id: '1', state: 'active' },
    { op: 'change', id: '1', state: 'done' },
    { op: 'drop', id: '2' },
  ]);
  assert.deepEqual(changes([
    use('a', 'TaskUpdate', { taskId: '9', status: 'completed' }), result('a', 'Task not found'),
    use('b', 'TaskUpdate', { taskId: '1', status: 'completed' }), result('b', 'Updated task', null, true),
    use('c', 'TaskUpdate', { taskId: '1', addBlockedBy: ['2'] }), result('c', 'Updated task #1 blockedBy'),
    use('d', 'TaskList', {}), result('d', '#1 [pending] x'),
  ]), []);
});

test("Claude Code: a step a subagent adds is not the worker's; a step of the worker that it finishes is finished", () => {
  assert.deepEqual(changes([
    use('a', 'TaskCreate', { subject: 'SUB', description: 'd' }, 'toolu_agent'), result('a', 'Task #4 created successfully: SUB', 'toolu_agent'),
    use('b', 'TaskUpdate', { taskId: '2', status: 'completed' }, 'toolu_agent'), result('b', 'Updated task #2 status', 'toolu_agent'),
  ]), [{ op: 'change', id: '2', state: 'done' }]);
});

test('the step list is on only for a shift that has a task', () => {
  const spec = { identity: 'a', shift: 'a-1', sessionId: 'S', resume: false, cwd: '/', settingsFile: '', stateRoot: '/st' };
  assert.equal(buildEnv({ ...spec, steps: true }, {}).CLAUDE_CODE_ENABLE_TODO_TOOLS, '1');
  assert.equal(buildEnv(spec, { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }).CLAUDE_CODE_ENABLE_TODO_TOOLS, undefined);
});
