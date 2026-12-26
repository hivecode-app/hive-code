// A project's workers run with that project's rules: a standing identity in the charter's first checkout,
// merge_instructions in place of the company's review + merge steps, commands.worktree_setup after
// `git worktree add` (a failure means no shift, and the opener hears why).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { HANG_MS, makeEnv, until } from './helpers.ts';
import { buildSystemPrompt } from '../src/system-prompt.ts';
import { readCharter, Workspaces } from '../src/workspace.ts';
import type { IdentityRow } from '../src/org.ts';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'pr-'));
  const origin = join(dir, 'origin.git');
  const checkout = join(dir, 'proj');
  git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(dir, 'clone', '--quiet', origin, checkout);
  writeFileSync(join(checkout, '.gitignore'), '.worktrees/\nserver\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '--quiet', '-m', 'init');
  git(checkout, 'push', '--quiet', 'origin', 'HEAD:main');
  mkdirSync(join(checkout, 'server'));                         // untracked in the main checkout only
  return { dir, checkout, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const charter = (checkout: string, extra = '') => `---
project: proj
status: active
machine: ${hostname()}
checkouts:
  - name: proj
    path: ${checkout}
    default_branch: main
worktree_dir: .worktrees
commands:
  test: npm test
${extra}ci: required
ci_check: app
deviations: []
monitoring: []
grants: []
---

# proj
`;

const SETUP_OK = `  worktree_setup: ln -sfn "$COMPANY_CHECKOUT/server" server && [[ -d server ]] && echo done > .setup\n`;

test('a standing identity of a project runs in its first checkout; without one, in the default cwd', async () => {
  const r = repo();
  // ac-ceo (helpers ORG_YAML) belongs to agent-company.
  const env = await makeEnv({ projects: { 'agent-company': charter(r.checkout) } });
  try {
    const { hq, launcher, cfg } = env;
    await hq.shifts.request('ac-ceo', { reason: 'test' });
    assert.equal(launcher.launches.at(-1)!.cwd, r.checkout, 'the project CEO runs in the project checkout');
    await hq.shifts.request('yoav', { reason: 'test' });
    assert.equal(launcher.launches.at(-1)!.cwd, cfg.defaultCwd, 'no project: the default cwd');
  } finally { await env.cleanup(); r.cleanup(); }

  // Another machine: the default cwd, and the board hears why.
  const r2 = repo();
  const env2 = await makeEnv({ projects: { 'agent-company': charter(r2.checkout).replace(`machine: ${hostname()}`, 'machine: elsewhere') } });
  try {
    await env2.hq.shifts.request('ac-ceo', { reason: 'test' });
    assert.equal(env2.launcher.launches.at(-1)!.cwd, env2.cfg.defaultCwd);
    assert.ok(env2.hq.store.db.prepare(`SELECT 1 FROM events WHERE type = 'shift.project_cwd_failed'`).get());
  } finally { await env2.cleanup(); r2.cleanup(); }
});

test('task worker prompt: absolute skill paths by default; merge_instructions replace review and merge', () => {
  const d = mkdtempSync(join(tmpdir(), 'co-'));
  try {
    mkdirSync(join(d, 'projects'));
    writeFileSync(join(d, 'projects', 'plain.md'), charter('/x'));
    writeFileSync(join(d, 'projects', 'own.md'), charter('/x', 'merge_instructions:\n  - "סקירה עם `diff-reviewer` ו-`verifier`"\n  - "הערה `ship-step-4: reviewed <sha>` ומיזוג ב-`gh api -X PUT repos/o/r/pulls/N/merge`"\n'));
    writeFileSync(join(d, 'projects', 'one.md'), charter('/x', 'merge_instructions: "מיזוג לפי `.claude/skills/ship/SKILL.md` של ה-repo"\n'));
    const w = { id: 'plain-t1', name: 'דנה', title: 'מפתחת', symbol: 'build', team: null, team_kind: 'task', project: 'plain',
      reports_to: 'adi', lifecycle: 'ephemeral', source: 'runtime', active: 1, data: '{}', updated_at: 0 } as IdentityRow;
    const plain = buildSystemPrompt(d, w, 'yoav').split('\n\n---\n\n').at(-1)!;
    assert.ok(plain.includes(`\`${join(d, 'skills', 'reviewer', 'SKILL.md')}\``));
    assert.ok(plain.includes(`\`${join(d, 'skills', 'ship', 'SKILL.md')}\``));
    assert.match(plain, /gh pr merge --squash --delete-branch/);
    assert.match(plain, /\(`app`\) is green/);
    assert.match(plain, /^5\. Report/m);

    const own = buildSystemPrompt(d, { ...w, id: 'own-t1', project: 'own' }, 'yoav').split('\n\n---\n\n').at(-1)!;
    assert.match(own, /ship-step-4: reviewed <sha>/);
    assert.match(own, /gh api -X PUT/);
    assert.doesNotMatch(own, /gh pr merge|skills\/reviewer|skills\/ship/, 'no second, conflicting set of steps');
    assert.match(own, /^3\. Review and merge by the project's charter.*diff-reviewer/m);
    assert.match(own, /^4\. הערה `ship-step-4/m);
    assert.match(own, /^5\. Report/m);
    const one = buildSystemPrompt(d, { ...w, id: 'one-t1', project: 'one' }, 'yoav').split('\n\n---\n\n').at(-1)!;
    assert.match(one, /^3\. .*\.claude\/skills\/ship/m);
    assert.match(one, /^4\. Report/m);
    assert.doesNotMatch(one, /gh pr merge/);
    assert.equal(readCharter(d, 'plain')!.mergeInstructions, null);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('design_review: a PR in those paths also goes to the designer, before the merge step; the small-PR fallback is spelled out', () => {
  const d = mkdtempSync(join(tmpdir(), 'co-'));
  try {
    mkdirSync(join(d, 'projects'));
    writeFileSync(join(d, 'projects', 'ui.md'), charter('/x', 'design_review:\n  reviewer: noa\n  paths: [packages/app/lib/]\n  wait_minutes: 30\n  small_lines: 50\n'));
    writeFileSync(join(d, 'projects', 'plain.md'), charter('/x'));
    assert.deepEqual(readCharter(d, 'ui')!.designReview, { reviewer: 'noa', paths: ['packages/app/lib/'], waitMinutes: 30, smallLines: 50 });
    assert.equal(readCharter(d, 'plain')!.designReview, null);
    const w = { id: 'ui-t1', name: 'דנה', title: 'מפתחת', symbol: 'build', team: null, team_kind: 'task', project: 'ui',
      reports_to: 'adi', lifecycle: 'ephemeral', source: 'runtime', active: 1, data: '{}', updated_at: 0 } as IdentityRow;
    const ui = buildSystemPrompt(d, w, 'yoav').split('\n\n---\n\n').at(-1)!;
    assert.match(ui, /^3\. A PR that touches `packages\/app\/lib\/` also gets a design review from `noa`.*`tell` to `noa`.*30 minutes.*under 50 lines.*git diff --numstat origin\/main\.\.\.HEAD -- packages\/app\/lib\//m);
    assert.match(ui, /^4\. An independent review/m);
    assert.match(ui, /^5\. Merge yourself/m);
    assert.match(ui, /push and send it to `noa` again/);
    assert.match(ui, /^6\. Report/m);
    const plain = buildSystemPrompt(d, { ...w, id: 'plain-t1', project: 'plain' }, 'yoav').split('\n\n---\n\n').at(-1)!;
    assert.doesNotMatch(plain, /design review/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('owner_reviews: a PR in an area goes to its owner after the design review, with no small-PR fallback', () => {
  const d = mkdtempSync(join(tmpdir(), 'co-'));
  try {
    mkdirSync(join(d, 'projects'));
    writeFileSync(join(d, 'projects', 'core.md'), charter('/x', 'design_review:\n  reviewer: noa\n  paths: [packages/app/lib/]\n'
      + 'owner_reviews:\n  - reviewer: tamar\n    area: accounts\n    paths: [packages/hq/src/accounts.ts]\n    regions: ["shifts.ts: the account choice"]\n    doc: docs/invariants/accounts.md\n'
      + '  - reviewer: lior\n    area: message delivery\n    paths: [packages/hq/src/mailbox.ts]\n  - reviewer: half\n    paths: [x.ts]\n'));
    assert.deepEqual(readCharter(d, 'core')!.ownerReviews, [
      { reviewer: 'tamar', area: 'accounts', paths: ['packages/hq/src/accounts.ts'], regions: ['shifts.ts: the account choice'], doc: 'docs/invariants/accounts.md', waitMinutes: 30 },
      { reviewer: 'lior', area: 'message delivery', paths: ['packages/hq/src/mailbox.ts'], regions: [], doc: null, waitMinutes: 30 },
    ], 'one without an area is dropped');
    const w = { id: 'core-t1', name: 'דנה', title: 'מפתחת', symbol: 'build', team: null, team_kind: 'task', project: 'core',
      reports_to: 'adi', lifecycle: 'ephemeral', source: 'runtime', active: 1, data: '{}', updated_at: 0 } as IdentityRow;
    const p = buildSystemPrompt(d, w, 'yoav').split('\n\n---\n\n').at(-1)!;
    assert.match(p, /^3\. A PR that touches `packages\/app\/lib\/` also gets a design review/m);
    assert.match(p, /^4\. A PR that touches `packages\/hq\/src\/accounts\.ts`, or changes one of these regions in a shared file: shifts\.ts: the account choice, also needs the approval of `tamar`, the owner of accounts\..*`docs\/invariants\/accounts\.md`.*whatever the size of the PR/m);
    assert.match(p, /^5\. A PR that touches `packages\/hq\/src\/mailbox\.ts` also needs the approval of `lior`/m);
    assert.doesNotMatch(p.split('\n').find((l) => l.startsWith('4.'))!, /under \d+ lines/);
    assert.match(p, /`## Owner review · tamar`, a line `reviewed: <headRefOid>`, and `\*\*Decision: approve\*\*`.*needs the owner's review again.*If you are `tamar`, this step is yours to skip/);
    assert.match(p, /^6\. An independent review/m);
    assert.match(p, /^7\. Merge yourself/m);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('worktree_setup runs in the new worktree with COMPANY_CHECKOUT, also when a missing tree is brought back', async () => {
  const r = repo();
  try {
    const d = mkdtempSync(join(r.dir, 'company-'));
    mkdirSync(join(d, 'projects'));
    writeFileSync(join(d, 'projects', 'proj.md'), charter(r.checkout, SETUP_OK));
    const ch = readCharter(d, 'proj')!;
    assert.equal(ch.commands.worktree_setup?.startsWith('ln -sfn'), true);
    const ws = new Workspaces();
    const w = await ws.create(ch, ws.checkout(ch)!, 'company-t1');
    assert.equal(readlinkSync(join(w.path, 'server')), join(r.checkout, 'server'));
    assert.equal(readFileSync(join(w.path, '.setup'), 'utf8'), 'done\n', 'bash, not sh: [[ ]] works');
    rmSync(w.path, { recursive: true, force: true });
    assert.equal(await ws.ensure(w.path, r.checkout, ch), 'restored');
    assert.equal(readlinkSync(join(w.path, 'server')), join(r.checkout, 'server'));
  } finally { r.cleanup(); }
});

test('a failing worktree_setup: no shift, the worktree is gone, the task leaves the queue and the opener hears the output', async () => {
  const r = repo();
  const env = await makeEnv({ projects: { proj: charter(r.checkout, "  worktree_setup: 'echo \"pub get: no network\" >&2; exit 3'\n") } });
  try {
    const { hq, launcher, cfg } = env;
    const t = hq.scheduler.addTask({ title: 'משימה', project: 'proj' });
    await hq.scheduler.fill();
    await until(() => /needs-decision/.test(hq.scheduler.task(t.id)!.labels), 'needs-decision');
    assert.equal(launcher.launches.some((l) => l.identity === `proj-t${t.id}`), false, 'the shift never starts');
    assert.notEqual(hq.scheduler.task(t.id)!.state, 'running');
    assert.equal(hq.scheduler.task(t.id)!.worktree, null);
    assert.equal(existsSync(join(r.checkout, '.worktrees', `company-t${t.id}`)), false, 'the half-made worktree is removed');
    assert.equal(git(r.checkout, 'branch', '--list', `company-t${t.id}`), '', 'and its empty branch');
    const told = hq.mailbox.list(cfg.managerId).find((m) => m.id.startsWith(`task-${t.id}-worktree-failed`));
    assert.match(told!.body, /worktree_setup failed/);
    assert.match(told!.body, /pub get: no network/);
  } finally { await env.cleanup(); r.cleanup(); }
});

test('a slow worktree_setup holds only its own task: another task starts meanwhile', async () => {
  const r = repo();
  const r2 = repo();
  const gate = join(r.dir, 'go');
  const env = await makeEnv({ projects: {
    slow: charter(r.checkout, `  worktree_setup: 'while [[ ! -f "${gate}" ]]; do sleep 0.05; done'\n`),
    fast: charter(r2.checkout),
  } });
  try {
    const { hq } = env;
    hq.store.setToggle('scheduler', false);
    const a = hq.scheduler.addTask({ title: 'איטית', project: 'slow' });
    const b = hq.scheduler.addTask({ title: 'מהירה', project: 'fast' });
    hq.store.setToggle('scheduler', true);
    const first = hq.scheduler.fill();
    await until(() => hq.scheduler.task(b.id)!.state === 'running', 'the fast task runs while the slow setup waits');
    assert.equal(hq.scheduler.task(a.id)!.state, 'queued');
    assert.equal(hq.scheduler.isStarting(a.id), true);
    const running = hq.store.db.prepare(`SELECT COUNT(*) n FROM shifts WHERE state IN ('starting','live') AND kind = 'work'`).get() as { n: number };
    assert.equal(hq.scheduler.slots().running, running.n + 1, 'the slot in setup is taken');
    await hq.scheduler.fill();                                    // a later pass does not wait for it, nor start it twice
    assert.equal(hq.scheduler.task(a.id)!.state, 'queued');
    writeFileSync(gate, '');
    assert.deepEqual((await first).sort(), [a.id, b.id].sort());
    assert.equal(hq.scheduler.task(a.id)!.state, 'running');
  } finally { await env.cleanup(); r.cleanup(); r2.cleanup(); }
});

test('a standing identity whose cwd changed gets a new shift, not a resume of a session that is not there', async () => {
  const r = repo();
  const env = await makeEnv();
  try {
    const { hq, launcher, cfg } = env;
    await hq.shifts.request('ac-ceo', { reason: 'test' });
    assert.equal(launcher.launches.at(-1)!.cwd, cfg.defaultCwd, 'no charter yet');
    const ran = () => hq.store.db.prepare(`UPDATE shifts SET host_seq = 1, run_start_seq = 1 WHERE id = 'ac-ceo-1'`).run(); // the session ran
    ran();
    await hq.shifts.stop('ac-ceo-1', 'rest');
    await hq.shifts.request('ac-ceo', { reason: 'message' });
    assert.equal(launcher.launches.at(-1)!.resume, true, 'same cwd: resume');
    ran();
    await hq.shifts.stop('ac-ceo-1', 'rest');
    writeFileSync(join(cfg.companyDir, 'projects', 'agent-company.md'), charter(r.checkout));
    await hq.shifts.request('ac-ceo', { reason: 'message' });
    const l = launcher.launches.at(-1)!;
    assert.equal(l.cwd, r.checkout);
    assert.equal(l.resume, false);
    assert.equal(l.shiftId, 'ac-ceo-2');
  } finally { await env.cleanup(); r.cleanup(); }
});

test('worktree_setup: a failure when a missing tree is brought back keeps the branch and runs again next time; a timeout kills it', async () => {
  const r = repo();
  try {
    const d = mkdtempSync(join(r.dir, 'company-'));
    mkdirSync(join(d, 'projects'));
    const flag = join(r.dir, 'fail');
    writeFileSync(join(d, 'projects', 'proj.md'), charter(r.checkout, `  worktree_setup: '[[ ! -f "${flag}" ]] && touch .setup'\n`));
    const ch = readCharter(d, 'proj')!;
    const ws = new Workspaces();
    const w = await ws.create(ch, ws.checkout(ch)!, 'company-t1');
    rmSync(w.path, { recursive: true, force: true });
    writeFileSync(flag, '');
    await assert.rejects(ws.ensure(w.path, r.checkout, ch), /worktree_setup failed .*exit 1/);
    assert.equal(existsSync(w.path), false, 'the half-set-up tree is gone');
    assert.equal(git(r.checkout, 'branch', '--list', 'company-t1').trim(), 'company-t1', 'the branch stays');
    rmSync(flag);
    assert.equal(await ws.ensure(w.path, r.checkout, ch), 'restored');
    assert.equal(existsSync(join(w.path, '.setup')), true, 'the setup ran again');

    const { runSetup } = await import('../src/workspace.ts');
    const pidFile = join(r.dir, 'child.pid');
    // Its own timeout ends it, not the 600 s sleep. No wall-clock bound on how soon (task 2292): a loaded machine may not
    // even start the child within 300 ms, so the timeout doubles until the child was up when it hit.
    for (let ms = 300; !existsSync(pidFile); ms *= 2) {
      assert.ok(ms < HANG_MS, 'the setup never started its child');
      let hang: NodeJS.Timeout | undefined;
      await Promise.race([
        assert.rejects(runSetup(r.dir, `sleep 600 & echo $! > "${pidFile}"; wait`, r.checkout, ms), /timed out/),
        new Promise((_, rej) => { hang = setTimeout(() => rej(new Error('the setup was never timed out')), HANG_MS); }),
      ]).finally(() => clearTimeout(hang));
    }
    const child = Number(readFileSync(pidFile, 'utf8'));
    await until(() => { try { process.kill(child, 0); return false; } catch { return true; } }, 'the child is killed too');
  } finally { r.cleanup(); }
});

test('a task closed while its worktree is being set up gets no worker, and its worktree goes', async () => {
  const r = repo();
  const gate = join(r.dir, 'go');
  const env = await makeEnv({ projects: { slow: charter(r.checkout, `  worktree_setup: 'while [[ ! -f "${gate}" ]]; do sleep 0.05; done'\n`) } });
  try {
    const { hq, launcher } = env;
    hq.store.setToggle('scheduler', false);
    const a = hq.scheduler.addTask({ title: 'תיסגר באמצע', project: 'slow' });
    hq.store.setToggle('scheduler', true);
    const fill = hq.scheduler.fill();
    await until(() => existsSync(join(r.checkout, '.worktrees', `company-t${a.id}`)), 'setup running');
    hq.scheduler.setTaskState(a.id, 'closed');
    writeFileSync(gate, '');
    assert.deepEqual(await fill, []);
    assert.equal(hq.scheduler.task(a.id)!.state, 'closed');
    assert.equal(launcher.launches.some((l) => l.identity === `slow-t${a.id}`), false);
    await until(() => !existsSync(join(r.checkout, '.worktrees', `company-t${a.id}`)), 'worktree removed');
  } finally { await env.cleanup(); r.cleanup(); }
});
