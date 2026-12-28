import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, validateArgs } from '../src/tools.ts';

test('task 2145: request_go tasks is an array of task ids; anything else is refused', () => {
  const go = TOOLS.find((t) => t.name === 'request_go')!;
  assert.equal(validateArgs(go, { what: 'x', tasks: [2087, 2089] }), null);
  assert.equal(validateArgs(go, { what: 'x', tasks: ['2087'] }), 'tasks must be an array of integers');
  assert.equal(validateArgs(go, { what: 'x', tasks: [1.5] }), 'tasks must be an array of integers');
  assert.equal(validateArgs(go, { what: 'x', tasks: 2087 }), 'tasks must be an array of integers');
});
