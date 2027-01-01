import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { AUTOMATION as CI } from '../src/ci-watch.ts';
import { AUTOMATION as COST } from '../src/cost-watch.ts';
import { AUTOMATION as CPU } from '../src/cpu-priority.ts';
import { AUTOMATION as DISK } from '../src/disk-watch.ts';
import { AUTOMATION as FREEZE } from '../src/freeze-watch.ts';
import { AUTOMATION as LEFTOVERS } from '../src/leftovers-gc.ts';
import { AUTOMATION as LOAD } from '../src/load-watch.ts';
import { AUTOMATION as PRESSURE } from '../src/pressure-watch.ts';
import { AUTOMATION as SPIN } from '../src/spin-watch.ts';
import { AUTOMATION as STALL } from '../src/stall-watch.ts';
import { AUTOMATION as UNRESERVED } from '../src/unreserved-watch.ts';
import { syncOrg } from '../src/org.ts';
import { makeEnv } from './helpers.ts';

const STARTER = resolve(import.meta.dirname, '../../../starter/company');

test('a new company starts with the safety automations on, held by its manager', async () => {
  const env = await makeEnv({ noStart: true });
  try {
    syncOrg(env.hq.store, STARTER, ['manager'], 'manager');
    for (const id of [CI, COST, CPU, DISK, FREEZE, LOAD, PRESSURE, SPIN, STALL, UNRESERVED, 'accounts']) {
      assert.equal(env.hq.store.toggle(`manager/${id}`), true, id);
    }
    assert.equal(env.hq.store.toggle(`manager/${LEFTOVERS}`), false, 'it deletes git-ignored files, so the owner turns it on');
  } finally { await env.cleanup(); }
});
