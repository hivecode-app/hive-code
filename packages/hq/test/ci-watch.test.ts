// task-144: a worker that waits for the checks of its PR hears once when they ended, and hears when they will not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Check } from '@company/shared';
import { AUTOMATION, CiWatch, NOT_STARTED_MS, STUCK_MS, UNREAD_MS } from '../src/ci-watch.ts';
import { ensureRuntimeIdentity } from '../src/org.ts';
import { prEvidence, TaskCatalog } from '../src/task-product.ts';
import { makeEnv } from './helpers.ts';

const MIN = 60_000;
const URL7 = 'https://github.com/acme/shop/pull/7';
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const done = (name: string, conclusion: string, run = 1, completedAt = '2026-10-20T09:00:00Z'): Check =>
  ({ __typename: 'CheckRun', name, workflowName: 'ci', status: 'COMPLETED', conclusion, startedAt: '2026-10-20T08:50:00Z', completedAt, detailsUrl: `https://github.com/acme/shop/actions/runs/${run}/job/${run}${name.length}` });
const going = (name: string, run = 1, status = 'IN_PROGRESS'): Check =>
  ({ __typename: 'CheckRun', name, workflowName: 'ci', status, conclusion: '', completedAt: '0001-01-01T00:00:00Z', detailsUrl: `https://github.com/acme/shop/actions/runs/${run}/job/${run}${name.length}` });

async function setup(o: { ciCheck?: string | null; prs?: string[] } = {}) {
  const env = await makeEnv({ noStart: true });
  const { hq, clock } = env;
  await hq.start({ timers: false });
  hq.store.setToggle('scheduler', false);
  hq.mailbox.deliveryPaused = true; // the message would bring a shift up, and the worker's turns here are the test's own
  hq.store.setToggle(`manager/${AUTOMATION}`, true);
  const ciCheck = o.ciCheck === undefined ? 'all' : o.ciCheck;
  mkdirSync(join(hq.cfg.companyDir, 'projects'), { recursive: true });
  writeFileSync(join(hq.cfg.companyDir, 'projects', 'shop.md'),
    `---\nproject: shop\nstatus: active\nrepo: acme/shop\ncheckouts:\n  - name: shop\n    path: /nope\n${ciCheck ? `ci_check: ${ciCheck}\n` : ''}---\n`);
  ensureRuntimeIdentity(hq.store, { id: 'w1', name: 'w1', title: 'Developer', project: 'shop', reports_to: 'yoav' });
  const task = hq.scheduler.addTask({ title: 'work', project: 'shop', state: 'resting', identity: 'w1' });
  const link = (...urls: string[]) => hq.store.setMeta(`task-pr-links:${task.id}`, JSON.stringify(urls));
  link(...(o.prs ?? [URL7]));
  const gh = { head: A, state: 'OPEN', checks: [] as Check[], down: false, mergeable: 'MERGEABLE', reads: 0, onRead: null as (() => void) | null };
  const wire = (c: TaskCatalog) => {
    c.readPr = async (url, check) => {
      gh.reads++;
      gh.onRead?.();
      if (gh.down) throw new Error('gh: timeout');
      return prEvidence({ url, number: 7, headRefOid: gh.head, state: gh.state, mergedAt: gh.state === 'MERGED' ? '2026-10-20T09:00:00Z' : null, mergeable: gh.mergeable, statusCheckRollup: gh.checks }, clock.now(), check);
    };
    c.readBranches = async () => [];
  };
  wire(hq.catalog);
  const told = () => hq.store.db.prepare(`SELECT body, to_identity, priority, kind FROM messages WHERE id LIKE 'ci-%' ORDER BY created_at, rowid`).all() as { body: string; to_identity: string; priority: string; kind: string }[];
  const pass = async (ms = MIN) => { clock.advance(ms); await hq.ciWatch.sweep(); };
  /** The worker's shift, as hq sees it. */
  const turn = (inTurn: boolean) => {
    hq.store.db.prepare(`DELETE FROM shifts WHERE identity = 'w1'`).run();
    hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, kind, in_turn, last_event_at, started_at, task_id) VALUES ('w1-1', 'w1', 1, 'live', 'work', ?, ?, ?, ?)`)
      .run(inTurn ? 1 : 0, clock.now(), clock.now(), task.id);
  };
  return { env, hq, clock, task, gh, told, pass, turn, link, wire };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
const run = (name: string, fn: (c: Ctx) => Promise<void>, o?: Parameters<typeof setup>[0]) =>
  test(name, async () => { const c = await setup(o); try { await fn(c); } finally { await c.env.cleanup(); } });

run('one message when all ended: nothing while the parts run or before the summary check appears, and no second one', async ({ gh, told, pass, hq, task }) => {
  gh.checks = [done('server', 'SUCCESS'), going('app')];
  await pass();
  assert.equal(hq.ciWatch.waiting(task.id), true);
  gh.checks = [done('server', 'SUCCESS'), done('app', 'SUCCESS')];
  await pass();
  assert.deepEqual(told(), [], 'the summary job is not there yet');
  gh.checks.push(done('all', 'SUCCESS'));
  await pass();
  assert.equal(told().length, 1);
  assert.match(told()[0]!.body, /PR #7 \(commit `aaaaaaa`\) finished, and all of them passed, `all` included/);
  assert.deepEqual([told()[0]!.to_identity, told()[0]!.priority, told()[0]!.kind], ['w1', 'next', 'system']);
  assert.equal(hq.ciWatch.waiting(task.id), false);
  for (let i = 0; i < 10; i++) await pass(5 * MIN);
  assert.equal(told().length, 1);
});

run('a failure names every check that failed, with its link, and only after the rest ended', async ({ gh, told, pass }) => {
  gh.checks = [done('server', 'FAILURE', 42), going('app', 42)];
  await pass();
  assert.deepEqual(told(), []);
  gh.checks = [done('server', 'FAILURE', 42), done('app', 'TIMED_OUT', 42), done('lint', 'SUCCESS', 42), done('all', 'FAILURE', 42)];
  await pass();
  const [m] = told();
  assert.match(m!.body, /failed:\n- `ci \/ server` https:\/\/github\.com\/acme\/shop\/actions\/runs\/42\S+\n- `ci \/ app` .*\n- `ci \/ all`/);
  assert.match(m!.body, /gh run view 42 --log-failed/);
  assert.doesNotMatch(m!.body, /lint/);
});

run('a check other than ci_check that failed is not a pass: the merge gate refuses it too', async ({ gh, told, pass }) => {
  gh.checks = [done('all', 'SUCCESS'), done('preview', 'FAILURE')];
  await pass();
  assert.match(told()[0]!.body, /failed:\n- `ci \/ preview`/);
});

run('a new commit replaces the watch: nothing on the old one, and its own result', async ({ gh, told, pass }) => {
  gh.checks = [going('all', 1)];
  await pass();
  gh.head = B; gh.checks = [going('all', 2)];
  await pass();
  gh.checks = [done('all', 'SUCCESS', 2)];
  await pass();
  assert.equal(told().length, 1);
  assert.match(told()[0]!.body, /bbbbbbb/);
});

run('the worker pushed after the result hq has in its cache: the read before the message sees the new commit', async ({ gh, told, pass, turn, clock, hq }) => {
  turn(true);
  gh.checks = [done('all', 'FAILURE')];
  await pass();
  assert.deepEqual(told(), [], 'in the middle of a turn');
  gh.head = B; gh.checks = [going('all', 2)];
  turn(false);
  clock.advance(25_000);
  const before = gh.reads;
  await hq.ciWatch.sweep();
  assert.equal(gh.reads, before + 1, 'not answered from the cache');
  assert.deepEqual(told(), []);
});

run('the worker merged, or its task closed, in the turn in which the checks ended: no message', async ({ gh, told, pass, turn, hq, task }) => {
  turn(true);
  gh.checks = [done('all', 'SUCCESS')];
  await pass();
  gh.state = 'MERGED';
  turn(false);
  await pass();
  await pass(5 * MIN);
  assert.deepEqual(told(), []);
  const reads = gh.reads;
  await pass(5 * MIN);
  assert.equal(gh.reads, reads, 'a merged PR is not read again');
  hq.store.db.prepare(`UPDATE tasks SET state = 'done' WHERE id = ?`).run(task.id);
  await pass();
  assert.equal(hq.store.getMeta(`ci-watch:${task.id}`), undefined, 'and nothing is kept of a closed task');
});

run('the task closes while GitHub is being read: no message', async ({ gh, told, pass, hq, task }) => {
  gh.checks = [done('all', 'SUCCESS')];
  gh.onRead = () => hq.store.db.prepare(`UPDATE tasks SET state = 'done' WHERE id = ?`).run(task.id);
  await pass();
  assert.deepEqual(told(), []);
});

run('a long turn does not hold the result for ever', async ({ gh, told, pass, turn }) => {
  turn(true);
  gh.checks = [done('all', 'FAILURE')];
  for (let i = 0; i < 9; i++) { turn(true); await pass(); }
  assert.deepEqual(told(), []);
  for (let i = 0; i < 3; i++) { turn(true); await pass(); }
  assert.equal(told().length, 1);
});

run('cancelled is not a pass; the same run started again is watched again, and its pass is told', async ({ gh, told, pass }) => {
  gh.checks = [done('all', 'CANCELLED', 9)];
  await pass();
  assert.match(told()[0]!.body, /were cancelled\. That is not a pass[\s\S]*gh run rerun 9/);
  gh.checks = [going('all', 9)];
  await pass(3 * MIN);
  gh.checks = [done('all', 'SUCCESS', 9, '2026-10-20T09:20:00Z')];
  await pass();
  assert.equal(told().length, 2);
  assert.match(told()[1]!.body, /all of them passed/);
});

run('failed, started again and failed again between two reads: told again', async ({ gh, told, pass }) => {
  gh.checks = [done('all', 'FAILURE', 9)];
  await pass();
  gh.checks = [done('all', 'FAILURE', 9, '2026-10-20T09:20:00Z')];
  await pass(3 * MIN);
  assert.equal(told().length, 2);
});

run('stuck: told once after no progress, counted from the last part that ended; the result still comes', async ({ gh, told, pass, hq, task }) => {
  gh.checks = [going('server', 5), going('app', 5)];
  await pass();
  await pass(STUCK_MS - MIN);
  gh.checks = [done('server', 'SUCCESS', 5), going('app', 5)];
  await pass();
  await pass(STUCK_MS - MIN);
  assert.deepEqual(told(), [], 'a part that ended is progress');
  await pass(2 * MIN);
  assert.match(told()[0]!.body, /nothing in them changed for 2\d minutes[\s\S]*- `ci \/ app`[\s\S]*gh run cancel 5/);
  assert.equal(hq.ciWatch.waiting(task.id), false);
  await pass(30 * MIN);
  assert.equal(told().length, 1);
  gh.checks = [done('server', 'SUCCESS', 5), done('app', 'SUCCESS', 5), done('all', 'SUCCESS', 5)];
  await pass(3 * MIN);
  assert.equal(told().length, 2);
});

run('checks that never started: told once, and a conflict with the base is named', async ({ gh, told, pass }) => {
  gh.mergeable = 'CONFLICTING';
  await pass();
  await pass(NOT_STARTED_MS - MIN);
  assert.deepEqual(told(), []);
  await pass(MIN);
  assert.match(told()[0]!.body, /`all` did not start[\s\S]*conflicts with its base/);
  await pass(30 * MIN);
  assert.equal(told().length, 1);
});

run('every part passed and the summary check never appeared: still running at first, and then told as a stuck run', async ({ gh, told, pass, hq, task }) => {
  gh.checks = [done('server', 'SUCCESS', 8), done('app', 'SUCCESS', 8)];
  await pass();
  await pass(NOT_STARTED_MS - MIN);
  assert.deepEqual(told(), []);
  assert.equal(hq.ciWatch.waiting(task.id), true);
  await pass(MIN);
  assert.match(told()[0]!.body, /`all` did not start[\s\S]*not a pass[\s\S]*probably stuck[\s\S]*gh run rerun 8/);
});

run('GitHub does not answer: told once, and the result comes when it is back', async ({ gh, told, pass, hq, task }) => {
  gh.checks = [going('all')];
  await pass();
  gh.down = true;
  for (let i = 0; i < UNREAD_MS / MIN; i++) await pass();
  assert.deepEqual(told(), []);
  assert.equal(hq.ciWatch.waiting(task.id), true);
  await pass();
  assert.match(told()[0]!.body, /could not read the checks of PR #7 from GitHub for 15 minutes/);
  assert.equal(hq.ciWatch.waiting(task.id), false, 'it does not wait without end: the rest wakes are back');
  await pass(30 * MIN);
  assert.equal(told().length, 1);
  gh.down = false; gh.checks = [done('all', 'SUCCESS')];
  await pass();
  assert.equal(told().length, 2);
});

run('a restart of hq: a watch in the middle goes on, and what was told is not told again', async ({ gh, told, pass, hq, clock, wire }) => {
  gh.checks = [going('all')];
  await pass();
  const restarted = () => { const catalog = new TaskCatalog(hq); wire(catalog); Object.assign(hq, { catalog }); return new CiWatch(hq); };
  clock.advance(STUCK_MS);
  await restarted().sweep();
  assert.match(told()[0]!.body, /stuck/, 'the time before the restart counts');
  gh.checks = [done('all', 'SUCCESS')];
  clock.advance(MIN);
  await restarted().sweep();
  clock.advance(5 * MIN);
  await restarted().sweep();
  assert.equal(told().length, 2);
});

run('no rest wake while the checks run; once the worker heard, it is woken as before', async ({ gh, pass, hq, task, clock }) => {
  hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, kind, started_at, task_id) VALUES ('w1-1', 'w1', 1, 'ended', 'work', ?, ?)`).run(clock.now(), task.id);
  const wakes = () => (hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'task-%-rest-wake-%'`).get() as { n: number }).n;
  gh.checks = [going('all')];
  hq.wakes.onRest(task.id);
  await pass(hq.cfg.timers.restWakeMs + MIN);
  hq.wakes.sweep();
  assert.equal(wakes(), 0);
  hq.store.setToggle(`manager/${AUTOMATION}`, false);
  hq.wakes.sweep();
  assert.equal(wakes(), 1, 'with the watch off nothing holds it');
});

run('a suspended task hears after it is back', async ({ gh, told, pass, hq }) => {
  gh.checks = [done('all', 'SUCCESS')];
  const s = hq.scheduler.suspensions, real = s.heldFor.bind(s);
  s.heldFor = () => hq.scheduler.task(1) ?? ({} as never);
  await pass();
  assert.deepEqual(told(), []);
  s.heldFor = real;
  await pass();
  assert.equal(told().length, 1);
});

run('a PR in a repo the charter does not name is judged by what runs there, and one with no checks is silent', async ({ gh, told, pass, link }) => {
  link('https://github.com/acme/company/pull/3');
  await pass();
  await pass(NOT_STARTED_MS + MIN);
  assert.deepEqual(told(), []);
  gh.checks = [done('contract', 'SUCCESS', 1, '2026-10-20T09:12:00Z')];
  await pass();
  await pass();
  assert.equal(told().length, 1);
});

run('the PR of a worker that stopped is found by its branch when its creation was not recorded', async ({ gh, told, pass, hq, task, link }) => {
  link();
  hq.catalog.readBranches = async () => [{ url: URL7, head: `company-t${task.id}` }];
  gh.checks = [done('all', 'SUCCESS')];
  await pass();
  assert.equal(told().length, 1);
});

run('a second PR of the task, next to one that is known, is found by the branch', async ({ gh, told, pass, hq, task }) => {
  gh.checks = [done('all', 'SUCCESS')];
  await pass();
  hq.catalog.readBranches = async () => [{ url: URL7.replace('/7', '/8'), head: `company-t${task.id}-b` }];
  await pass(3 * MIN);
  assert.equal(told().length, 2);
  assert.match(told()[1]!.body, /PR #8/);
});

run('the list of PRs cannot be read and none is known: the worker hears it once', async ({ gh, told, pass, hq, task, link }) => {
  link();
  hq.catalog.readBranches = async () => { throw new Error('gh: timeout'); };
  await pass(3 * MIN);
  await pass(UNREAD_MS - MIN);
  assert.deepEqual(told(), []);
  await pass(2 * MIN);
  await pass(30 * MIN);
  assert.equal(told().length, 1);
  assert.match(told()[0]!.body, /could not read the PRs of `acme\/shop`/);
  hq.catalog.readBranches = async () => [{ url: URL7, head: `company-t${task.id}` }];
  gh.checks = [done('all', 'SUCCESS')];
  await pass(3 * MIN);
  assert.equal(told().length, 2);
});

run('the summary check of an older run on the same commit does not answer for the new run', async ({ gh, told, pass }) => {
  gh.checks = [done('all', 'CANCELLED', 1), done('server', 'SUCCESS', 2)];
  await pass();
  assert.deepEqual(told(), []);
  gh.checks.push(done('all', 'SUCCESS', 2, '2026-10-20T09:10:00Z'));
  gh.checks[2]!.startedAt = '2026-10-20T09:09:00Z';
  await pass();
  assert.equal(told().length, 1);
  assert.match(told()[0]!.body, /all of them passed/);
});

run('a message that failed to go is tried again', async ({ gh, told, pass, hq }) => {
  gh.checks = [done('all', 'SUCCESS')];
  const real = hq.mailbox.tell.bind(hq.mailbox);
  hq.mailbox.tell = () => { throw new Error('disk'); };
  await assert.rejects(pass(), /disk/);
  hq.mailbox.tell = real;
  await pass();
  assert.equal(told().length, 1);
});

run('many PRs are read less often', async ({ gh, pass }) => {
  gh.checks = [going('all')];
  await pass();
  assert.equal(gh.reads, 25);
  await pass(); await pass();
  assert.equal(gh.reads, 25, 'nothing for two minutes');
  await pass();
  assert.equal(gh.reads, 50);
}, { prs: Array.from({ length: 25 }, (_, i) => `https://github.com/acme/shop/pull/${i + 1}`) });
