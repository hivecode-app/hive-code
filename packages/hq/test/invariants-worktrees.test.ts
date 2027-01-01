// The worktree invariants: one test per invariant. On a real temp
// repository, as workspace.test.ts. Task 1730: on 09/11 a message to lumo-t972 failed twice on "spawn claude ENOENT"
// (its worktree had been removed by hand), and three closed tasks looped 856 times on "not a linked worktree".
import { taskTmpDir } from '../../shift-host/src/tmp-dir.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { charter, git, makeEnv, repo, until, type TestEnv } from './helpers.ts';
import { quiet } from './quiet.ts';
import { CLOSE_TRIES, closeBackoffMs } from '../src/scheduler.ts';
import { linkedWorktreeRepo, type SweepInput, type WorktreeSweep } from '../src/leftovers-gc.ts';
import { runOp } from '../src/workspace-cli.ts';
import { HQ_LOCK, Workspaces } from '../src/workspace.ts';


/** The engine's charter, with adi as the worktrees' owner (owner_reviews). */
const ENGINE_CHARTER = `---
project: agent-company
status: dormant
owner_reviews:
  - {reviewer: adi, area: worktrees, doc: docs/invariants/worktrees.md, paths: [packages/hq/src/workspace.ts]}
---
`;

const events = (env: TestEnv, type: string, id?: number) => env.hq.store.eventsAfter(0, 100_000)
  .filter((e) => e.type === type && (id == null || (e.data as { id?: number }).id === id));

/** A task that ran in its worktree and now rests (its worker released, as after a day with no message). */
async function restingTask(env: TestEnv, checkout: string) {
  const { hq } = env;
  const t = hq.scheduler.addTask({ title: 'משימה', project: 'proj' });
  await until(() => hq.scheduler.task(t.id)!.state === 'running', 'running');
  const identity = `proj-t${t.id}`;
  const wt = join(checkout, '.worktrees', `company-t${t.id}`);
  // Its brief was read: left queued, it could wake the worker while the test removes the directory.
  hq.store.db.prepare("UPDATE messages SET state = 'handled' WHERE to_identity = ?").run(identity);
  await hq.shifts.stop(`${identity}-1`, 'rest');
  await until(() => hq.scheduler.task(t.id)!.state === 'resting', 'resting');
  return { id: t.id, identity, wt };
}

/** What a worker cleaning a disk did on 08/11: the directory goes, and git's record of it too. */
function removeByHand(checkout: string, wt: string, branchToo = false) {
  rmSync(wt, { recursive: true, force: true });
  if (!branchToo) return;
  git(checkout, 'worktree', 'unlock', wt);
  git(checkout, 'worktree', 'prune');
  git(checkout, 'branch', '-D', wt.split('/').pop()!);
}

test('a missing worktree comes back from its branch before anything is spawned in it', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher } = env;
    const { id, identity, wt } = await restingTask(env, r.checkout);
    writeFileSync(join(wt, 'mine.txt'), 'committed work\n');
    git(wt, 'add', 'mine.txt');
    git(wt, 'commit', '--quiet', '-m', 'work');
    removeByHand(r.checkout, wt);
    const before = launcher.launches.length;
    hq.mailbox.tell({ msg_id: 'wake-1', to: identity, body: 'מה המצב?' });
    await until(() => launcher.launches.length > before, 'launched');
    assert.equal(launcher.launches.at(-1)!.cwd, wt);
    assert.equal(existsSync(join(wt, 'mine.txt')), true, 'back on its branch, with its commits');
    assert.equal(events(env, 'task.worktree_restored', id).length, 1);
    assert.equal(hq.mailbox.get('wake-1')!.state === 'failed', false);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('with no branch, a missing worktree comes back from refs/company/preserved', async () => {
  const r = repo();
  try {
    const ws = new Workspaces();
    const wt = join(r.checkout, '.worktrees', 'company-t7');
    git(r.checkout, 'worktree', 'add', '--quiet', '-b', 'company-t7', wt, 'origin/main');
    writeFileSync(join(wt, 'half.txt'), 'not committed\n');
    const closed = await ws.close(wt, 'main');
    assert.equal(closed.preserved, 'refs/company/preserved/company-t7');
    assert.equal(closed.branchDeleted, true);
    assert.equal(await ws.ensure(wt, r.checkout), 'restored');
    assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'company-t7');
    assert.equal(existsSync(join(wt, 'half.txt')), true, 'the preserved work is in it');
  } finally { r.cleanup(); }
});

test('with nothing to bring it back from: no spawn, the message fails at once with worktree_missing, the owner hears once', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout), 'agent-company': ENGINE_CHARTER } });
  try {
    const { hq, launcher } = env;
    const { id, identity, wt } = await restingTask(env, r.checkout);
    removeByHand(r.checkout, wt, true);
    const before = launcher.launches.filter((l) => l.identity === identity).length;
    hq.mailbox.tell({ msg_id: 'wake-2', to: identity, body: 'תמשיך בבקשה' });
    await until(() => hq.mailbox.get('wake-2')!.state === 'failed', 'failed');
    assert.equal(launcher.launches.filter((l) => l.identity === identity).length, before, 'nothing spawned in a directory that is not there');
    assert.match(hq.mailbox.get('wake-2')!.error!, /^worktree_missing: /);
    assert.doesNotMatch(hq.mailbox.get('wake-2')!.error!, /ENOENT/);
    const item = hq.store.db.prepare(`SELECT body FROM inbox WHERE kind = 'delivery_failure' AND ref = 'wake-2'`).get() as { body: string } | undefined;
    assert.match(item!.body, /worktree_missing/);
    hq.mailbox.tell({ msg_id: 'wake-3', to: identity, body: 'ועוד אחת' });
    await until(() => hq.mailbox.get('wake-3')!.state === 'failed', 'failed too');
    assert.equal(events(env, 'task.worktree_missing', id).length, 1, 'one event per lost path, not one per wake');
    const told = hq.mailbox.list('adi').filter((m) => m.id.startsWith(`task-${id}-worktree-missing`));
    assert.equal(told.length, 1);
    assert.equal(hq.scheduler.task(id)!.state, 'resting', 'the task stays open: closing it is a decision');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('an open task\'s worktree is locked: a remove or prune by hand refuses it', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    const { id, wt } = await restingTask(env, r.checkout);
    assert.equal(new Workspaces().lockReason(wt), HQ_LOCK);
    // One from before the lock gets it from the hourly look.
    git(r.checkout, 'worktree', 'unlock', wt);
    assert.deepEqual(await hq.scheduler.checkOpenWorktrees(), { restored: [], missing: [] });
    assert.equal(new Workspaces().lockReason(wt), HQ_LOCK);
    const refused = (args: string[]) => { try { execFileSync('git', args, { cwd: r.checkout, stdio: 'pipe' }); return false; } catch { return true; } };
    assert.equal(refused(['worktree', 'remove', wt]), true);
    assert.equal(refused(['worktree', 'remove', '--force', wt]), true);
    assert.equal(existsSync(wt), true);
    // rm -rf goes around git: prune keeps the record of a locked one, and the hourly look brings it back.
    rmSync(wt, { recursive: true, force: true });
    git(r.checkout, 'worktree', 'prune');
    assert.match(git(r.checkout, 'worktree', 'list'), /company-t/);
    const found = await hq.scheduler.checkOpenWorktrees();
    assert.deepEqual(found, { restored: [id], missing: [] });
    assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), `company-t${id}`);
    assert.equal(new Workspaces().lockReason(wt), HQ_LOCK, 'locked again');
    // Done: hq's own close lifts its lock and removes it, without --force.
    await hq.scheduler.completeTask(id);
    await until(() => !existsSync(wt), 'removed on done');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('leftovers-gc never closes an open task\'s worktree', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    hq.store.setToggle('scheduler', false);
    clock.t = Date.now() + 30 * 24 * 3600_000; // everything is a month quiet
    hq.leftovers.cwds = () => [];
    hq.leftovers.enabled = () => true;
    // Open tasks whose worktree name tells nothing (no t<N>), one stored through a symlink to the checkout.
    const plain = join(r.checkout, '.worktrees', 'quiet-a');
    git(r.checkout, 'worktree', 'add', '--quiet', '-b', 'quiet-a', plain, 'origin/main');
    const viaLink = join(r.checkout, '.worktrees', 'quiet-b');
    git(r.checkout, 'worktree', 'add', '--quiet', '-b', 'quiet-b', viaLink, 'origin/main');
    const link = join(r.dir, 'link');
    symlinkSync(r.checkout, link);
    hq.scheduler.addTask({ title: 'פתוחה', project: 'proj', worktree: plain, state: 'resting' });
    hq.scheduler.addTask({ title: 'פתוחה דרך קישור', project: 'proj', worktree: join(link, '.worktrees', 'quiet-b'), state: 'interrupted' });
    const res = await hq.leftovers.sweep();
    assert.ok(res);
    assert.deepEqual(res.removed, []);
    assert.equal(existsSync(plain) && existsSync(viaLink), true);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a close preserves uncommitted work in refs/company/preserved before it removes', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    const { id, wt } = await restingTask(env, r.checkout);
    writeFileSync(join(wt, 'wip.txt'), 'half done\n');
    await hq.scheduler.completeTask(id);
    await until(() => !existsSync(wt), 'removed');
    assert.equal(git(r.checkout, 'show', `refs/company/preserved/company-t${id}:wip.txt`), 'half done');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a directory that is not a linked worktree is marked, never removed, and not tried again', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    hq.store.setToggle('scheduler', false);
    const dir = join(r.checkout, '.worktrees', 'company-t577');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'keep.txt'), 'not git\'s\n');
    const t = hq.scheduler.addTask({ title: 'סגורה', project: 'proj', worktree: dir, state: 'done' });
    for (let i = 0; i < 5; i++) {
      await hq.scheduler.retryCloses();
      await quiet(env);
      clock.advance(3 * 3600_000);
    }
    assert.equal(events(env, 'task.worktree_not_linked', t.id).length, 1);
    assert.equal(events(env, 'task.worktree_close_failed', t.id).length, 0);
    assert.equal(hq.scheduler.task(t.id)!.worktree, null, 'the task lets go of the path');
    assert.equal(existsSync(join(dir, 'keep.txt')), true, 'nothing reset, cleaned or removed');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a close that keeps failing is tried CLOSE_TRIES times with a growing wait, then its owner hears once', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout), 'agent-company': ENGINE_CHARTER } });
  try {
    const { hq, clock } = env;
    hq.store.setToggle('scheduler', false);
    const wt = join(r.checkout, '.worktrees', 'company-t619');
    git(r.checkout, 'worktree', 'add', '--quiet', '-b', 'company-t619', wt, 'origin/main');
    git(r.checkout, 'worktree', 'lock', '--reason', 'a person\'s lock', wt); // not hq's: the remove refuses it every time
    const t = hq.scheduler.addTask({ title: 'סגורה', project: 'proj', worktree: wt, state: 'done' });
    const failed = () => events(env, 'task.worktree_close_failed', t.id).length;
    for (let n = 1; n <= CLOSE_TRIES; n++) {
      await hq.scheduler.retryCloses();
      await until(() => failed() === n, `try ${n}`);
      // Not before its wait is over.
      clock.advance(closeBackoffMs(n) - 60_000);
      await hq.scheduler.retryCloses();
      await quiet(env);
      assert.equal(failed(), n, `no try ${n + 1} before ${closeBackoffMs(n) / 60_000} minutes`);
      clock.advance(60_000);
    }
    for (let i = 0; i < 10; i++) { clock.advance(24 * 3600_000); await hq.scheduler.retryCloses(); await quiet(env); }
    assert.equal(failed(), CLOSE_TRIES, 'no row every round after the limit');
    assert.equal(events(env, 'task.worktree_close_gave_up', t.id).length, 1);
    assert.equal(hq.mailbox.list('adi').filter((m) => m.id.startsWith(`task-${t.id}-worktree-close-gave-up`)).length, 1);
    assert.equal(existsSync(wt), true);
  } finally { await env.cleanup(); r.cleanup(); }
});

// ── The same rules on a node (ci-host), through RemoteWorkspaces, and the races between wakes, starts and the hourly look. ──

type Remote = { checkout: () => unknown; create: () => Promise<unknown>; ensure: () => Promise<boolean | 'restored'>; close: () => Promise<Record<string, unknown>>; removeTaskTmp?: (n: number) => Promise<Record<string, unknown>> };
/** A node's workspaces, as an older or newer workspace-cli there answers them. */
function onNode(env: TestEnv, w: Partial<Remote>): void {
  const fake: Remote = { checkout: () => null, create: async () => { throw new Error('no'); }, ensure: async () => true,
    close: async () => ({ removed: true, preserved: null, branchDeleted: false, ignored: [] }), ...w };
  (env.hq.scheduler as unknown as { remoteWs: Map<string, Remote> }).remoteWs.set('ci-host', fake);
}

test('on a node: a spawn waits for the look there, and an older workspace-cli (true) passes; nothing lost goes to no-one', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    hq.store.setToggle('scheduler', false);
    let looks = 0;
    onNode(env, { ensure: async () => { looks++; return true; } });
    const t = hq.scheduler.addTask({ title: 'בשרת השני', project: 'proj', worktree: join(r.checkout, '.worktrees', 'company-t40'), state: 'resting' });
    hq.store.db.prepare(`UPDATE tasks SET machine = 'ci-host' WHERE id = ?`).run(t.id);
    assert.equal((await hq.scheduler.worktreeForSpawn(t.id)).state, 'restoring', 'never an ssh round inside the wake');
    await until(() => looks === 1, 'looked there');
    await quiet(env);
    assert.equal((await hq.scheduler.worktreeForSpawn(t.id)).state, 'ok', 'checked a moment ago: no second round');
    assert.equal(looks, 1);

    // ci-host does not answer: the spawn goes on as before (its launch fails on its own), with one look, not a loop of them.
    onNode(env, { ensure: async () => { looks++; throw new Error('ci-host: ssh exit 255'); } });
    const u = hq.scheduler.addTask({ title: 'בלי תשובה', project: 'proj', worktree: join(r.checkout, '.worktrees', 'company-t41'), state: 'resting' });
    hq.store.db.prepare(`UPDATE tasks SET machine = 'ci-host' WHERE id = ?`).run(u.id);
    assert.equal((await hq.scheduler.worktreeForSpawn(u.id)).state, 'restoring');
    await until(() => looks === 2, 'looked');
    await quiet(env);
    assert.equal((await hq.scheduler.worktreeForSpawn(u.id)).state, 'unknown');
    assert.equal(looks, 2);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('on a node: a close refused as not linked is marked once and told to the owner; a close that throws counts toward the limit', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout), 'agent-company': ENGINE_CHARTER } });
  try {
    const { hq, clock } = env;
    hq.store.setToggle('scheduler', false);
    onNode(env, { close: async () => ({ removed: false, preserved: null, branchDeleted: false, ignored: [], error: 'not a linked worktree: refusing to reset, clean or remove it' }) });
    const a = hq.scheduler.addTask({ title: 'א', project: 'proj', worktree: join(r.checkout, '.worktrees', 'company-t750'), state: 'done' });
    hq.store.db.prepare(`UPDATE tasks SET machine = 'ci-host' WHERE id = ?`).run(a.id);
    for (let i = 0; i < 3; i++) { await hq.scheduler.retryCloses(); await quiet(env); clock.advance(3 * 3600_000); }
    assert.equal(events(env, 'task.worktree_not_linked', a.id).length, 1);
    assert.equal(hq.scheduler.task(a.id)!.worktree, null);
    assert.equal(hq.mailbox.list('adi').filter((m) => m.id.startsWith(`task-${a.id}-worktree-not-linked`)).length, 1);

    // srv1000001 is gone from the config, or ci-host does not answer: every try throws.
    onNode(env, { close: async () => { throw new Error('ci-host: ssh exit 255'); } });
    const b = hq.scheduler.addTask({ title: 'ב', project: 'proj', worktree: join(r.checkout, '.worktrees', 'company-t478'), state: 'done' });
    hq.store.db.prepare(`UPDATE tasks SET machine = 'ci-host' WHERE id = ?`).run(b.id);
    for (let i = 0; i < 20; i++) { await hq.scheduler.retryCloses(); await quiet(env); clock.advance(6 * 3600_000); }
    assert.equal(events(env, 'task.worktree_close_failed', b.id).length, CLOSE_TRIES);
    assert.equal(events(env, 'task.worktree_close_gave_up', b.id).length, 1);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a restore whose worktree_setup fails: no spawn in the empty path, the message fails with worktree_missing', async () => {
  const r = repo();
  const flag = join(r.dir, 'fail');
  const env = await makeEnv({ projects: { proj: charter(r.checkout).replace('commands:\n', `commands:\n  worktree_setup: '[[ ! -f "${flag}" ]]'\n`) } });
  try {
    const { hq, launcher } = env;
    const { identity, wt } = await restingTask(env, r.checkout);
    removeByHand(r.checkout, wt);
    writeFileSync(flag, '');
    const before = launcher.launches.filter((l) => l.identity === identity).length;
    hq.mailbox.tell({ msg_id: 'wake-setup', to: identity, body: 'תמשיך' });
    await until(() => hq.mailbox.get('wake-setup')!.state === 'failed', 'failed');
    assert.match(hq.mailbox.get('wake-setup')!.error!, /^worktree_missing: .*worktree_setup failed/);
    assert.equal(launcher.launches.filter((l) => l.identity === identity).length, before);
    assert.equal(existsSync(wt), false);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a worktree removed right after a good look is brought back, not taken as still there', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    const { id, wt } = await restingTask(env, r.checkout);
    assert.equal((await hq.scheduler.worktreeOk(id)).state, 'ok');
    removeByHand(r.checkout, wt);
    assert.equal((await hq.scheduler.worktreeForSpawn(id, { wait: true })).state, 'restored');
    assert.equal(existsSync(wt), true);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a worktree removed in the middle of a look is brought back, not called a directory that is no worktree', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    const { id, wt } = await restingTask(env, r.checkout);
    const look = hq.scheduler.worktreeOk(id);
    removeByHand(r.checkout, wt);
    assert.equal((await look).state, 'restored');
    assert.equal(existsSync(wt), true);
    assert.equal(events(env, 'task.worktree_missing', id).length, 0);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a worktree whose removal was caught halfway is brought back once the directory is gone', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    const { id, wt } = await restingTask(env, r.checkout);
    rmSync(join(wt, '.git'));
    assert.equal((await hq.scheduler.worktreeOk(id)).state, 'not_worktree');
    removeByHand(r.checkout, wt);
    assert.equal((await hq.scheduler.worktreeForSpawn(id, { wait: true })).state, 'restored');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a worktree removed by the close of its task in the middle of a look does not come back', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    const { id, wt } = await restingTask(env, r.checkout);
    const look = hq.scheduler.worktreeOk(id);
    hq.store.db.prepare("UPDATE tasks SET state = 'closed' WHERE id = ?").run(id);
    removeByHand(r.checkout, wt);
    assert.notEqual((await look).state, 'restored');
    assert.equal(existsSync(wt), false);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a missing worktree under a charter that does not read: a message to its worker does not look again and again', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    const { identity, wt } = await restingTask(env, r.checkout);
    removeByHand(r.checkout, wt);
    writeFileSync(join(hq.cfg.companyDir, 'projects', 'proj.md'), '---\nproject: [\n---\n');
    const s = hq.scheduler as unknown as { restoreWorktree: (t: { id: number }) => Promise<{ state: string }> };
    const real = s.restoreWorktree.bind(s);
    const looks: string[] = [];
    s.restoreWorktree = async (t) => {
      if (looks.length >= 20) throw new Error('looked again and again');
      const ok = await real(t);
      looks.push(ok.state);
      return ok;
    };
    hq.mailbox.tell({ msg_id: 'wake-invalid', to: identity, body: 'תמשיך' });
    await until(() => looks.length > 0, 'a look');
    await new Promise((res) => setTimeout(res, 500));
    assert.deepEqual(looks, ['unknown']);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('two looks at once bring a worktree back once: the second waits for the first', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq } = env;
    const { id, wt } = await restingTask(env, r.checkout);
    removeByHand(r.checkout, wt);
    const [a, b, c] = await Promise.all([hq.scheduler.worktreeOk(id), hq.scheduler.worktreeOk(id), hq.scheduler.checkOpenWorktrees()]);
    assert.equal(a.state, 'restored');
    assert.equal(b.state, 'restored');
    assert.deepEqual(c.missing, []);
    assert.equal(events(env, 'task.worktree_restored', id).length, 1);
    assert.equal(existsSync(wt), true);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('an open task\'s worktree is never closed, whoever asks; one that is not linked shows in leftovers', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    const { id, wt } = await restingTask(env, r.checkout);
    await (hq.scheduler as unknown as { closeWorktree: (id: number) => Promise<void> }).closeWorktree(id);
    hq.scheduler.setTaskState(id, 'parked');
    await hq.scheduler.retryCloses();
    assert.equal(existsSync(wt), true);
    assert.equal(hq.scheduler.task(id)!.worktree, wt);

    // A done task's directory that is not a worktree: let go of, and leftovers reports it (not_worktree).
    const dir = join(r.checkout, '.worktrees', 'company-t577');
    mkdirSync(dir, { recursive: true });
    const t = hq.scheduler.addTask({ title: 'סגורה', project: 'proj', worktree: dir, state: 'done' });
    await hq.scheduler.retryCloses();
    await quiet(env);
    assert.equal(hq.scheduler.task(t.id)!.worktree, null);
    hq.leftovers.cwds = () => [];
    hq.leftovers.enabled = () => true;
    clock.advance(25 * 3600_000);
    const res = await hq.leftovers.sweep();
    assert.ok(res!.problems.some((p) => p.kind === 'not_worktree' && p.path === dir));
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a task\'s worktree and its shift are on the same machine: no move mid-start, and a worktree made where the task left is closed, not recorded', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, launcher } = env;
    hq.store.setToggle('scheduler', false);
    const sched = hq.scheduler as unknown as { preparing: Set<number> };
    const there = join(r.checkout, '.worktrees', 'company-t2214');
    let release!: () => void;
    const held = new Promise<void>((res) => { release = res; });
    let made = 0;
    const closed: string[] = [];
    onNode(env, {
      checkout: () => ({ name: 'proj', path: r.checkout, defaultBranch: 'main' }),
      create: async () => { made++; await held; return { path: there, branch: 'company-t2214', base: 'origin/main' }; },
      close: async (...a: unknown[]) => { closed.push(String(a[0])); return { removed: true, preserved: null, branchDeleted: true, ignored: [] }; },
    } as Partial<Remote>);
    const t = hq.scheduler.addTask({ title: 'מתחילה בשרת השני', project: 'proj' });
    hq.store.db.prepare(`UPDATE tasks SET machine = 'ci-host' WHERE id = ?`).run(t.id);

    // Its start there is under way: a stale message does not move it here (its messages wait for that start).
    sched.preparing.add(t.id);
    assert.equal(await hq.scheduler.fallbackLocal(t.id, 'not accepted'), true);
    assert.equal(await hq.scheduler.moveLocal(t.id, 'needs-local'), false);
    assert.equal(hq.scheduler.task(t.id)!.machine, 'ci-host');
    sched.preparing.delete(t.id);

    // Moved anyway while the worktree there was being made: the path there is not recorded, it closes there, nothing spawns.
    const making = hq.scheduler.prepareWorktree(hq.scheduler.task(t.id)!);
    await until(() => made === 1, 'making it there');
    hq.store.db.prepare(`UPDATE tasks SET machine = NULL WHERE id = ?`).run(t.id);
    release();
    await assert.rejects(making, /moved from ci-host/);
    await until(() => closed.includes(there), 'closed there');
    assert.equal(hq.scheduler.task(t.id)!.worktree, null);
    assert.equal(launcher.launches.length, 0);
    assert.equal(events(env, 'task.worktree_dropped', t.id).length, 1);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('leftovers reports a directory only when it is a worktree of no repository, and not while its task\'s close may still run', async () => {
  const r = repo();
  const lib = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    clock.t = Date.now();
    hq.leftovers.cwds = () => [];
    hq.leftovers.enabled = () => true;
    // A library repo's worktree, opened from the library into this project's worktree dir (a library repo, 19/11).
    const other = join(r.checkout, '.worktrees', 'a library repo');
    mkdirSync(join(r.checkout, '.worktrees'), { recursive: true });
    git(lib.checkout, 'worktree', 'add', '--quiet', '-b', 'lib-x', other, 'origin/main');
    assert.equal(linkedWorktreeRepo(other), realpathSync(join(lib.checkout, '.git')));
    // A `.git` file whose admin dir points back elsewhere is no worktree.
    const fake = join(r.checkout, '.worktrees', 'fake');
    mkdirSync(fake);
    writeFileSync(join(fake, '.git'), `gitdir: ${join(lib.checkout, '.git', 'worktrees', 'a library repo')}\n`);
    assert.equal(linkedWorktreeRepo(fake), null);
    // A task that just ended, its close halfway: git's record is gone, the directory not yet (company-t2287, 19/11).
    const t = hq.scheduler.addTask({ title: 'נסגרת', project: 'proj' });
    const closing = join(r.checkout, '.worktrees', `company-t${t.id}`);
    mkdirSync(join(closing, 'src'), { recursive: true });
    hq.store.db.prepare(`UPDATE tasks SET state = 'done', updated_at = ?, worktree = NULL WHERE id = ?`).run(clock.t - 5 * 60_000, t.id);

    const res = await hq.leftovers.sweep();
    assert.deepEqual(res!.problems.map((p) => [p.kind, p.path]), [['not_worktree', fake]]);
    assert.deepEqual(res!.removed, []);
    assert.equal(existsSync(join(other, 'README.md')), true, 'another repository\'s worktree is not touched');
    // An hour on, a directory its close left behind is a leftover.
    clock.advance(2 * 3600_000);
    const later = await hq.leftovers.sweep();
    assert.deepEqual(later!.problems.map((p) => [p.kind, p.path]).sort(), [['not_worktree', closing], ['not_worktree', fake]].sort());
  } finally { await env.cleanup(); r.cleanup(); lib.cleanup(); }
});

test('a closed task\'s /tmp/t<N> goes with its worktree, on its machine; one a process holds stays and is named with its holder', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  const tmp = env.cfg.taskTmp!.dir;
  try {
    const { hq } = env;
    // An open task's TMPDIR is never touched, whoever asks for a close.
    const open = await restingTask(env, r.checkout);
    assert.equal(taskTmpDir(open.wt, tmp), join(tmp, `t${open.id}`));
    await (hq.scheduler as unknown as { closeWorktree: (id: number) => Promise<void> }).closeWorktree(open.id);
    assert.equal(existsSync(join(tmp, `t${open.id}`)), true);

    // Closed: its TMPDIR goes with the worktree, and only that one (t<N>0 is another task's).
    writeFileSync(join(tmp, `t${open.id}`, 'build.log'), 'x'.repeat(10_000));
    mkdirSync(join(tmp, `t${open.id}0`));
    await hq.scheduler.completeTask(open.id);
    await until(() => !existsSync(open.wt), 'worktree removed');
    await quiet(env);
    assert.equal(existsSync(join(tmp, `t${open.id}`)), false);
    assert.equal(existsSync(join(tmp, `t${open.id}0`)), true);
    assert.equal(events(env, 'task.tmp_removed', open.id).length, 1);

    // A process left running in it (a dev server, a container's shell): the directory stays, and the event says who.
    const held = await restingTask(env, r.checkout);
    assert.equal(taskTmpDir(held.wt, tmp), join(tmp, `t${held.id}`));
    const p = spawn('sleep', ['30'], { cwd: join(tmp, `t${held.id}`), stdio: 'ignore' });
    try {
      await hq.scheduler.completeTask(held.id);
      await until(() => !existsSync(held.wt), 'worktree removed');
      await quiet(env);
      assert.equal(existsSync(join(tmp, `t${held.id}`)), true);
      const kept = events(env, 'task.tmp_kept', held.id);
      assert.equal(kept.length, 1);
      assert.match((kept[0]!.data as { held: string }).held, /תהליך/);
    } finally { p.kill(); }

    // Another tool's directory that has the same name, made before the task was: the task's shifts used it, hq did not make it.
    const other = await restingTask(env, r.checkout);
    mkdirSync(join(tmp, `t${other.id}`));
    writeFileSync(join(tmp, `t${other.id}`, 'work.txt'), 'uncommitted');
    assert.equal(taskTmpDir(other.wt, tmp), join(tmp, `t${other.id}`));
    await hq.scheduler.completeTask(other.id);
    await until(() => !existsSync(other.wt), 'worktree removed');
    await quiet(env);
    assert.equal(readFileSync(join(tmp, `t${other.id}`, 'work.txt'), 'utf8'), 'uncommitted');
    assert.equal(events(env, 'task.tmp_removed', other.id).length, 0);
    assert.match((events(env, 'task.tmp_kept', other.id)[0]!.data as { held: string }).held, /לא נוצרה על ידי hq/);

    // Here too through scripts/task-tmp-clean.mjs, in a child process (never on hq's loop): the docker it asks is called
    // by that process, not by this one, and it gets the dir and the docker of the config.
    const gone = await restingTask(env, r.checkout);
    assert.equal(taskTmpDir(gone.wt, tmp), join(tmp, `t${gone.id}`));
    const ppid = join(env.dir, 'docker-ppid');
    const docker = join(env.dir, 'fake-docker');
    writeFileSync(docker, `#!/bin/sh\necho $PPID >> ${ppid}\n`, { mode: 0o755 });
    env.cfg.taskTmp = { dir: tmp, dockerBin: docker };
    await hq.scheduler.completeTask(gone.id);
    await until(() => !existsSync(gone.wt), 'worktree removed');
    await quiet(env);
    assert.equal(existsSync(join(tmp, `t${gone.id}`)), false);
    const callers = readFileSync(ppid, 'utf8').trim().split('\n').map(Number);
    assert.ok(callers.length > 0 && !callers.includes(process.pid), `docker was called from hq's own process: ${callers}`);

    // On a node: the same, run there.
    const asked: number[] = [];
    onNode(env, { removeTaskTmp: async (n: number) => { asked.push(n); return { path: `/tmp/t${n}`, removed: true, freed: 5 }; } });
    const away = hq.scheduler.addTask({ title: 'בשרת השני', project: 'proj', worktree: join(r.checkout, '.worktrees', 'company-t812'), state: 'done' });
    hq.store.db.prepare(`UPDATE tasks SET machine = 'ci-host' WHERE id = ?`).run(away.id);
    await hq.scheduler.retryCloses();
    await quiet(env);
    assert.deepEqual(asked, [812]);
    assert.equal((events(env, 'task.tmp_removed', away.id)[0]!.data as { machine: string }).machine, 'ci-host');
  } finally { await env.cleanup(); r.cleanup(); }
});

/** Everything in a worktree, and git's record of it, last touched `hours` ago. */
function age(path: string, hours: number) {
  const admin = /^gitdir: (.+)$/m.exec(readFileSync(join(path, '.git'), 'utf8'))![1]!;
  execFileSync('find', [path, admin, '-exec', 'touch', '-h', '-d', `@${Date.now() / 1000 - hours * 3600}`, '{}', '+']);
}

test('leftovers-gc keeps an open task\'s side directory, by the number in its name or in its branch, and takes it once the task is done', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    hq.store.setToggle('scheduler', false);
    clock.t = Date.now();
    hq.leftovers.cwds = () => [];
    hq.leftovers.enabled = () => true;
    const t = hq.scheduler.addTask({ title: 'open', project: 'proj', state: 'resting' });
    const add = (name: string, branch: string) => {
      const p = join(r.checkout, '.worktrees', name);
      git(r.checkout, 'worktree', 'add', '--quiet', '-b', branch, p, 'origin/main');
      return p;
    };
    // The first two by their names, the other two only by their branches.
    const side = [add(`company-t${t.id}-fix`, 'second'), add(`company-t${t.id}-prod`, 'prod'), add('release-order', `t${t.id}-release-order`), add('app-covered', `fix/company-t${t.id}`)];
    writeFileSync(join(side[2]!, 'new.txt'), 'x\n');
    git(side[2]!, 'add', '.');
    git(side[2]!, 'commit', '--quiet', '-m', 'not pushed');
    const tip = git(side[2]!, 'rev-parse', 'HEAD');
    for (const p of side) age(p, 48);
    const res = (await hq.leftovers.sweep())!;
    assert.deepEqual(res.removed, []);
    for (const p of side) assert.equal(existsSync(p), true, p);

    hq.store.db.prepare(`UPDATE tasks SET state = 'done' WHERE id = ?`).run(t.id);
    const later = (await hq.leftovers.sweep())!;
    assert.deepEqual(later.removed.map((x) => x.path).sort(), [...side].sort());
    assert.equal(later.removed.find((x) => x.path === side[2])!.unpushed, 1);
    assert.equal(git(r.checkout, 'rev-parse', `t${t.id}-release-order`), tip, 'a branch with commits nobody pushed stays, with them');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('leftovers-gc closes a worktree of a repository inside the checkout through that repository, only when its task is done', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    hq.store.setToggle('scheduler', false);
    clock.t = Date.now();
    hq.leftovers.cwds = () => [];
    hq.leftovers.enabled = () => true;
    // A repository of its own inside the checkout, with its worktrees in the checkout's worktree dir.
    const inner = join(r.checkout, 'server');
    execFileSync('git', ['clone', '--quiet', join(r.dir, 'origin.git'), inner]);
    const open = hq.scheduler.addTask({ title: 'open', project: 'proj', state: 'resting' });
    const done = hq.scheduler.addTask({ title: 'done', project: 'proj', state: 'resting' });
    hq.store.db.prepare(`UPDATE tasks SET state = 'done' WHERE id = ?`).run(done.id);
    const add = (name: string) => {
      const p = join(r.checkout, '.worktrees', name);
      git(inner, 'worktree', 'add', '--quiet', '-b', name, p, 'origin/main');
      writeFileSync(join(p, 'wip.txt'), `${name}\n`);
      age(p, 48);
      return p;
    };
    const [ofOpen, ofDone, nobody, unknown] = [add(`company-t${open.id}-fork`), add(`company-t${done.id}-fork`), add('fork'), add('company-t9999-fork')];
    const res = (await hq.leftovers.sweep())!;
    assert.deepEqual(res.removed.map((x) => x.path), [ofDone]);
    assert.deepEqual(res.problems, [], 'none of them is "not a worktree"');
    assert.equal(existsSync(ofDone!), false);
    assert.equal(git(inner, 'show', `refs/company/preserved/company-t${done.id}-fork:wip.txt`), `company-t${done.id}-fork`, 'kept in the inner repository');
    assert.doesNotMatch(git(inner, 'worktree', 'list'), new RegExp(`company-t${done.id}-fork`), 'its record went with it');
    assert.match(git(inner, 'branch', '--list', `company-t${done.id}-fork`), /fork/, 'its branch stays');
    for (const p of [ofOpen, nobody, unknown]) assert.equal(existsSync(p!), true, p);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('leftovers-gc runs the same rule on every node that is not portable; one that hangs or fails holds up nobody', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    hq.store.setToggle('scheduler', false);
    clock.t = Date.now();
    hq.leftovers.enabled = () => true;
    const open = hq.scheduler.addTask({ title: 'open', project: 'proj', state: 'resting' });
    const done = hq.scheduler.addTask({ title: 'done', project: 'proj', state: 'resting' });
    hq.store.db.prepare(`UPDATE tasks SET state = 'done' WHERE id = ?`).run(done.id);
    const add = (name: string) => {
      const p = join(r.checkout, '.worktrees', name);
      git(r.checkout, 'worktree', 'add', '--quiet', '-b', name, p, 'origin/main');
      writeFileSync(join(p, 'wip.txt'), 'half done\n');
      return p;
    };
    const gone = add(`company-t${done.id}`), busy = add(`company-t${done.id}-busy`), fresh = add(`company-t${done.id}-fresh`), side = add(`company-t${open.id}-prod`);
    for (const p of [gone, busy, side]) age(p, 48);
    // The empty directory a live conversation with a finished worker runs in there: neither touched nor reported.
    const talk = join(r.checkout, '.worktrees', 'company-t8');
    mkdirSync(talk);
    hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, kind, machine, started_at, cwd) VALUES ('yoav-99', 'yoav', 99, 'live', 'chat', 'node-a', ?, ?)`).run(clock.t, talk);

    // What the node gets is the op itself, as JSON, run by workspace-cli's code on "its" checkouts.
    const asked: string[] = [];
    const ws = (name: string, sweep: (input: SweepInput) => Promise<WorktreeSweep>) =>
      (hq.scheduler as unknown as { remoteWs: Map<string, unknown> }).remoteWs.set(name, { sweep: (i: SweepInput) => { asked.push(name); return sweep(i); } });
    const child = spawn('sleep', ['60'], { cwd: busy });
    try {
      let free = () => {};
      ws('hangs', () => new Promise((_res, rej) => { free = () => rej(new Error('ssh killed (SIGKILL)')); }));
      ws('fails', async () => { throw new Error('unknown op sweep'); });
      ws('laptop', async () => { throw new Error('never asked'); });
      ws('down', async () => { throw new Error('never asked'); });
      ws('node-a', async (i) => JSON.parse(JSON.stringify(await runOp(JSON.parse(JSON.stringify({ op: 'sweep', companyHome: '/nowhere', sweep: i }))))));
      const node = (name: string, portable = false, up = true) => ({ def: { name, portable }, status: { up } });
      const list = [node('hangs'), node('fails'), node('laptop', true), node('down', false, false), node('node-a')];
      hq.scheduler.nodes = { list, get: (n: string) => list.find((x) => x.def.name === n) } as never;

      const dry = await runOp({ op: 'sweep', companyHome: '/nowhere', sweep: { checkouts: [{ path: r.checkout, worktreeDir: '.worktrees', defaultBranch: 'main' }], facts: hq.leftovers.facts('node-a'), dryRun: true } }) as WorktreeSweep;
      assert.deepEqual(dry.removed.map((x) => x.path), [gone]);
      assert.deepEqual(dry.kept!.map((k) => k.path).sort(), [busy, fresh, side].sort());
      assert.equal(existsSync(join(gone, 'wip.txt')), true, 'a dry run changes nothing');

      const all = hq.leftovers.sweepNodes();
      await until(() => !existsSync(gone), 'node-a cleaned while another node hangs');
      await until(() => events(env, 'leftovers.swept').length === 1, 'told');
      const res = events(env, 'leftovers.swept')[0]!.data as WorktreeSweep & { machine: string };
      assert.equal(res.machine, 'node-a');
      assert.deepEqual(res.removed.map((x) => x.path), [gone]);
      assert.deepEqual(res.problems, [], 'a conversation\'s directory is no leftover');
      for (const p of [busy, fresh, side, talk]) assert.equal(existsSync(p), true, p);
      assert.equal(git(r.checkout, 'show', `refs/company/preserved/company-t${done.id}:wip.txt`), 'half done');
      free();
      await all;
      assert.deepEqual(events(env, 'leftovers.node_failed').map((e) => (e.data as { machine: string }).machine).sort(), ['fails', 'hangs']);
      assert.deepEqual(asked.sort(), ['fails', 'hangs', 'node-a'], 'not a portable one, and not a node that is down');
    } finally { child.kill('SIGKILL'); }
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a sweep past its time limit starts nothing new, and the next one starts where it stopped', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    env.clock.t = Date.now();
    const { hq } = env;
    const [old, later] = ['old', 'older'].map((name) => {
      const p = join(r.checkout, '.worktrees', name);
      git(r.checkout, 'worktree', 'add', '--quiet', '-b', name, p, 'origin/main');
      age(p, 48);
      return p;
    }) as [string, string];
    const sweep = (o: Partial<SweepInput>) => runOp({ op: 'sweep', companyHome: '/nowhere', sweep: { checkouts: [{ path: r.checkout, worktreeDir: '.worktrees', defaultBranch: 'main' }], facts: hq.leftovers.facts('node-a'), ...o } }) as Promise<WorktreeSweep>;
    const res = await sweep({ deadlineMs: -1 });
    assert.equal(res.partial, true);
    assert.deepEqual(res.removed, []);
    assert.equal(existsSync(old), true);
    assert.equal(res.stoppedAt, join(r.checkout, '.worktrees'));
    assert.deepEqual((await sweep({ dryRun: true, from: later })).removed.map((x) => x.path), [later, old]);

    const asked: (string | undefined)[] = [];
    const node = { def: { name: 'node-a' }, status: { up: true } };
    hq.leftovers.enabled = () => true;
    hq.scheduler.nodes = { list: [node], get: () => node } as never;
    (hq.scheduler as unknown as { remoteWs: Map<string, unknown> }).remoteWs.set('node-a', { sweep: async (i: SweepInput) => {
      asked.push(i.from);
      return { removed: [], problems: [], skipped: [], partial: asked.length === 1, ...(asked.length === 1 ? { stoppedAt: later } : {}) };
    } });
    for (let i = 0; i < 3; i++) await hq.leftovers.sweepNode('node-a');
    assert.deepEqual(asked, [undefined, later, undefined]);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a node whose sweep fails hour after hour: its owner hears once, at the third in a row', async () => {
  const env = await makeEnv({});
  try {
    const { hq, clock } = env;
    hq.leftovers.enabled = () => true;
    hq.leftovers.owner = () => 'yoav';
    let error: string | null = 'ssh killed (SIGKILL)', blind = false;
    const node = { def: { name: 'node-a' }, status: { up: true } };
    hq.scheduler.nodes = { list: [node], get: () => node } as never;
    (hq.scheduler as unknown as { remoteWs: Map<string, unknown> }).remoteWs.set('node-a', { sweep: async () => {
      if (error) throw new Error(error);
      return { removed: [], problems: [], skipped: [], partial: false, blind };
    } });
    const told = () => hq.mailbox.list('yoav').filter((m) => m.id.startsWith('leftovers-gc-failed-node-a'));
    const hours = async (n: number) => { for (let i = 0; i < n; i++) { clock.advance(3600_000); await hq.leftovers.sweepNodes(); } };
    await hours(2);
    assert.equal(told().length, 0);
    await hours(5);
    assert.equal(told().length, 1);
    assert.match(told()[0]!.body, /node-a.*SIGKILL/s);
    error = null; await hours(1);
    error = 'again'; await hours(2);
    assert.equal(told().length, 1, 'a sweep that worked starts the count again');
    await hours(1);
    assert.equal(told().length, 2);
    error = null; await hours(1);
    blind = true; await hours(3);
    assert.equal(told().length, 3, 'a round with no usable /proc cleans nothing: it failed');
  } finally { await env.cleanup(); }
});

test('a process that comes into a worktree while the sweep runs keeps it', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  try {
    const { hq, clock } = env;
    clock.t = Date.now();
    hq.leftovers.enabled = () => true;
    const add = (name: string) => { const p = join(r.checkout, '.worktrees', name); git(r.checkout, 'worktree', 'add', '--quiet', '-b', name, p, 'origin/main'); age(p, 48); return p; };
    const first = add('a-first'), second = add('b-second');
    hq.leftovers.cwds = () => (existsSync(first) ? [] : [second]); // it came in once the first one was gone
    const res = (await hq.leftovers.sweep())!;
    assert.deepEqual(res.removed.map((x) => x.path), [first]);
    assert.equal(existsSync(second), true);
  } finally { await env.cleanup(); r.cleanup(); }
});

/** A project with the sweep on, nobody in any worktree, and side directories two days quiet. */
async function sweepEnv() {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout) } });
  const { hq, clock } = env;
  hq.store.setToggle('scheduler', false);
  clock.t = Date.now();
  hq.leftovers.cwds = () => [];
  hq.leftovers.enabled = () => true;
  const add = (path: string, branch: string) => {
    const p = join(r.checkout, '.worktrees', path);
    git(r.checkout, 'worktree', 'add', '--quiet', '-b', branch, p, 'origin/main');
    return p;
  };
  return { hq, r, add, done: async () => { await env.cleanup(); r.cleanup(); } };
}

test('a worktree with another worktree or repository inside it stays', async () => {
  const { hq, r, add, done } = await sweepEnv();
  try {
    writeFileSync(join(r.checkout, '.git', 'info', 'exclude'), '.worktrees/\nvendor/\nnode_modules/\n');
    const outer = add('outer', 'outer');
    const t = hq.scheduler.addTask({ title: 'open', project: 'proj', state: 'resting' });
    const inside = add(`outer/.worktrees/company-t${t.id}`, `company-t${t.id}`);
    hq.store.db.prepare('UPDATE tasks SET worktree = ? WHERE id = ?').run(inside, t.id);
    // Where the search does not look: git's own list of worktrees knows it.
    const listed = add('listed', 'listed');
    add('listed/node_modules/lib', 'lib');
    const clone = add('clone', 'clone');
    mkdirSync(join(clone, 'vendor'));
    execFileSync('git', ['clone', '--quiet', join(r.dir, 'origin.git'), join(clone, 'vendor', 'deep', 'lib')]);
    const bare = add('bare', 'bare');
    execFileSync('git', ['clone', '--quiet', '--bare', join(r.dir, 'origin.git'), join(bare, 'vendor', 'mirror')]);
    const over = add('over', 'over');
    const ended = hq.scheduler.addTask({ title: 'ended', project: 'proj', state: 'done' });
    const left = add(`over/.worktrees/company-t${ended.id}`, `company-t${ended.id}`);
    hq.store.db.prepare('UPDATE tasks SET worktree = ? WHERE id = ?').run(left, ended.id);
    const plain = add('plain', 'plain');
    mkdirSync(join(plain, 'vendor', 'deep'), { recursive: true });
    for (const p of [inside, join(listed, 'node_modules', 'lib'), outer, listed, clone, bare, left, over, plain]) age(p, 48);

    const res = (await hq.leftovers.sweep())!;
    assert.deepEqual(res.removed.map((x) => x.path), [plain]);
    for (const p of [inside, join(listed, 'node_modules', 'lib'), join(clone, 'vendor', 'deep', 'lib', '.git')]) assert.equal(existsSync(p), true, p);
    assert.deepEqual(res.problems.map((p) => [p.kind, p.path]).sort(), [['nested', bare], ['nested', clone], ['nested', listed], ['nested', over]], 'an open task\'s is no leftover to report');
  } finally { await done(); }
});

test('a task opened again while the sweep runs keeps its side directory', async () => {
  const { hq, add, done } = await sweepEnv();
  try {
    const t = hq.scheduler.addTask({ title: 'done', project: 'proj', state: 'resting' });
    const state = (s: string) => hq.store.db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run(s, t.id);
    state('done');
    const first = add('a-first', 'a-first'), side = add(`company-t${t.id}-fix`, 'fix');
    for (const p of [first, side]) age(p, 48);
    hq.leftovers.cwds = () => { if (!existsSync(first)) state('resting'); return []; }; // once the first one is gone
    const res = (await hq.leftovers.sweep())!;
    assert.deepEqual(res.removed.map((x) => x.path), [first]);
    assert.equal(existsSync(side), true);
  } finally { await done(); }
});

test('a side directory in the middle of a rebase or a bisect is still its branch\'s', async () => {
  const { hq, add, done } = await sweepEnv();
  try {
    const t = hq.scheduler.addTask({ title: 'open', project: 'proj', state: 'resting' });
    const [rebase, apply, bisect] = ['rebase', 'apply', 'bisect'].map((name) => {
      const p = add(name, `t${t.id}-${name}`);
      for (const n of [1, 2, 3]) { writeFileSync(join(p, 'a.txt'), `${n}\n`); git(p, 'add', '.'); git(p, 'commit', '--quiet', '-m', `${n}`); }
      return p;
    }) as [string, string, string];
    const env = { ...process.env, GIT_SEQUENCE_EDITOR: 'sed -i s/^pick/edit/', GIT_EDITOR: 'true', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
    execFileSync('git', ['rebase', '--quiet', '-i', 'HEAD~2'], { cwd: rebase, env, stdio: 'ignore' });
    assert.throws(() => execFileSync('git', ['rebase', '--quiet', '--apply', '--onto', 'HEAD~3', 'HEAD~1'], { cwd: apply, env, stdio: 'ignore' }), 'a conflict');
    git(bisect, 'bisect', 'start', 'HEAD', 'HEAD~2');
    for (const p of [rebase, apply, bisect]) { assert.equal(git(p, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', p); age(p, 48); }
    assert.deepEqual((await hq.leftovers.sweep())!.removed, []);
    for (const p of [rebase, apply, bisect]) assert.equal(existsSync(p), true, p);
  } finally { await done(); }
});
