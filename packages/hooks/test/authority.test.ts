import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAuthority, REFUSE } from '../src/index.ts';

const bash = (command: string) => checkAuthority({ tool_name: 'Bash', tool_input: { command } }, '/home/u');

test('#480: the destructive classes are refused', () => {
  for (const c of [
    'rm -rf /', 'rm -rf ~', 'rm -rf ~/', 'rm -fr $HOME', 'rm -rf "$HOME"', 'rm -r -f /home', 'sudo rm -rf /etc',
    'rm -rf /usr/', 'rm -rf /var/*', 'rm -rf /boot', 'rm --recursive --force /', 'cd /tmp && rm -rf /',
    'echo x; rm -rf ~ ', 'rm -rf /tmp/x ~',
    'mkfs.ext4 /dev/sdb1', 'sudo mkfs -t ext4 /dev/sdb', 'dd if=/dev/zero of=/dev/sda bs=1M', 'dd if=x.img of=/dev/nvme0n1',
    ':(){ :|:& };:',
    'shutdown -h now', 'sudo reboot', 'poweroff', 'halt', 'systemctl poweroff', 'sudo systemctl reboot', 'ls && /sbin/shutdown now',
    // The review of #504: a full home path, wrappers, flags after the target, a shell's -c, a raw redirect.
    'rm -rf /home/u', 'rm -rf /home/ran/', 'rm -rf /home/ran/*', 'sudo -u root rm -rf /', 'timeout 5 reboot', 'time rm -rf ~',
    'nice rm -rf /', 'xargs rm -rf ~', "bash -c 'rm -rf ~'", 'rm ~ -rf', '\\rm -rf ~', 'cat x > /dev/sda', 'dd of=/dev/mapper/root',
    'echo "$(rm -rf ~)"', 'X=1 env Y=2 rm -rf /', 'init 0', '{ reboot; }',
  ]) assert.match(bash(c) ?? '', /^Permission authority refused this: /, c);
});

test('#480: ordinary commands that mention the words pass', () => {
  for (const c of [
    'rm -rf ~/projects/x', 'rm -rf /tmp/build', 'rm -rf "$HOME/.cache/x"', 'rm -f ~', 'rm -rf ./node_modules', 'rm -rf dist/',
    'git commit -m "fix reboot loop"', 'grep -rn shutdown src/', 'echo "halt and catch fire"', 'node scripts/x.mjs --no-reboot',
    'dd if=/dev/zero of=/tmp/disk.img bs=1M count=10', 'mkdir -p /tmp/mkfs-test', 'systemctl --user restart agent-company-hq',
    'cat /etc/hosts', 'ls /home',
    // The review of #504: quotes, patterns and heredoc bodies are text, not commands.
    'journalctl -b | grep -E "(reboot|shutdown)"', "grep -E 'error|halt|panic' log", 'echo "(halt and catch fire)"',
    "awk '{ halt = 1 }' f", "git commit -m \"$(cat <<'EOF'\nreboot handling: retry\nrm -rf / is refused\nEOF\n)\"",
    "cat > docs/a.md <<'EOF'\nrm -rf / is refused\nshutdown now\nEOF", 'rm -rf /home/u/projects/x', 'rm -rf /var/tmp/x',
    'systemctl --user status reboot-guard', 'cat /dev/sda1 > /tmp/img', 'command -v reboot',
  ]) assert.equal(bash(c), null, c);
  assert.equal(checkAuthority({ tool_name: 'Write', tool_input: { file_path: '/', content: 'rm -rf /' } }), null);
});

test('#480: the hook CLI denies in PreToolUse, under bypassPermissions too', async () => {
  const state = mkdtempSync(join(tmpdir(), 'auth-'));
  const out = await new Promise<string>((res) => {
    const p = spawn(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), 'hook', 'PreToolUse'], {
      env: { ...process.env, COMPANY_STATE_DIR: state, AGENT_COMPANY_STATE: state, COMPANY_REPO: '/nonexistent/.worktrees/x' },
    });
    let o = ''; p.stdout.on('data', (d) => { o += d; }); p.on('close', () => res(o));
    p.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf ~' }, cwd: '/tmp', permission_mode: 'bypassPermissions' }));
  });
  const j = JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(j.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(j.hookSpecificOutput.permissionDecisionReason, /recursive delete/);
});

test('a long line does not hold the check up: it runs inside shift-host, where it would freeze the worker', () => {
  const start = ':()' + '{ ';
  for (const command of [start + '|&'.repeat(20_000), start.repeat(20_000), start + '|&' + '}'.repeat(20_000), `gh ${'a '.repeat(50_000)}`]) {
    const t0 = performance.now();
    assert.equal(checkAuthority({ tool_name: 'Bash', tool_input: { command } }), null);
    assert.ok(performance.now() - t0 < 3000, command.slice(0, 20));
  }
  assert.match(checkAuthority({ tool_name: 'Bash', tool_input: { command: `echo\n${start}:|:& };:` } })!, /fork bomb/);
});

test('every refusal says what was blocked, that nothing ran, and what to do instead', () => {
  const said = new Map<string, [string, RegExp]>([
    [REFUSE.rm, ['rm -rf ~', /Delete only the directories you mean/]],
    [REFUSE.mkfs, ['mkfs.ext4 /dev/sdb1', /use a directory in `\$TMPDIR`/]],
    [REFUSE.dd, ['dd if=x of=/dev/sda', /Write to a regular file/]],
    [REFUSE.fork, [':(){ :|:& };:', /a fixed number of processes/]],
    [REFUSE.power, ['sudo reboot', /Restart only the service/]],
    [REFUSE.branch, ['git branch -D x', /Leave the branch/]],
    [REFUSE.worktree, ['git worktree remove x', /Leave the worktree/]],
    [REFUSE.main, ['git push origin main', /gh pr create/]],
  ]);
  assert.deepEqual([...said.keys()].sort(), Object.values(REFUSE).sort(), 'a new class needs a line here');
  for (const [why, [command, instead]] of said) {
    const r = bash(command) ?? '';
    assert.ok(r.startsWith(`Permission authority refused this: ${why}. Nothing in this command ran. `), r);
    assert.match(r, instead);
  }
});

/** A repo whose checkout is on `branch`: the check reads only its HEAD file. */
function repoOn(branch: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'auth-repo-'));
  mkdirSync(join(dir, '.git'));
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  return dir;
}
const git = (command: string, cwd: string) => checkAuthority({ tool_name: 'Bash', tool_input: { command }, cwd }, '/home/u');

test('forced branch deletion and worktree removal are refused, and the refusal says what to do instead', () => {
  for (const c of ['git branch -D x', 'git branch --delete --force x', 'git branch -d -f x', 'git branch -df x', 'git -C ../r branch -D x',
    'git fetch && git branch -D x', "bash -c 'git branch -D x'", 'for b in a b; do git branch -D $b; done']) {
    assert.match(bash(c) ?? '', /^Permission authority refused this: forced deletion of a git branch.*hq cleans up.*when the task closes/, c);
  }
  for (const c of ['git worktree remove .worktrees/x', 'git worktree remove --force /r/.worktrees/x', 'git -C /r worktree remove x', 'cd /r && git worktree remove x']) {
    assert.match(bash(c) ?? '', /^Permission authority refused this: removal of a git worktree.*when its task closes/, c);
  }
});

test('a direct push to main is refused, and the refusal points to a PR', () => {
  const task = repoOn('company-t1'); const main = repoOn('main');
  for (const c of ['git push origin main', 'git push -u origin main', 'git push --force origin main', 'git push origin HEAD:main', 'git push origin +x:refs/heads/main',
    'git push origin x main', 'git push origin :main', 'git push -o ci.skip origin main', `git -C ${main} push`, `cd ${main} && git push`, `cd ${main}/sub && git push origin HEAD`,
    'git checkout main && git merge x && git push', 'git checkout -b fix && git checkout main && git merge fix && git push', `git checkout -b fix && git push origin HEAD:main`]) {
    assert.match(git(c, task) ?? '', /^Permission authority refused this: direct push to the main branch\. .*gh pr create/, c);
  }
  for (const c of ['git push', 'git push origin', 'git push -u origin HEAD', 'git commit -m x && git push']) assert.match(git(c, main) ?? '', /direct push/, c);
});

test('the git a worker needs still runs', () => {
  const task = repoOn('company-t1'); const main = repoOn('main');
  for (const c of ['git push', 'git push -u origin company-t1', 'git push -u origin HEAD', 'git push --force-with-lease origin company-t1', 'git push origin HEAD:company-t1',
    'git push origin main-menu', 'git push origin feature/main', 'git push origin main:company-t1', 'git push origin --delete company-t1', 'git push origin v1.0.0',
    'gh pr merge 5 --squash --delete-branch', 'git branch -d x', 'git branch --delete x', 'git branch', 'git branch -f x HEAD', 'git worktree add -b x .worktrees/x origin/main',
    'git worktree list', 'git worktree prune', 'git fetch origin main', 'git merge origin/main', 'git log origin/main', `(cd ${main} && git log); git push`,
    'git checkout main a.ts && git push', 'git checkout main -- a.ts && git push', 'git checkout main && git pull && git checkout - && git push', `git checkout main && cd ${task} && git push`,
    'git commit -m "never run git branch -D or git push origin main"', 'grep -rn "git worktree remove" docs']) {
    assert.equal(git(c, task), null, c);
  }
  for (const c of ['git switch -c fix && git push -u origin HEAD', 'git checkout -b fix && git commit -am x && git push', 'git push --tags', 'git push --dry-run',
    'git checkout -b fix && cd sub && git push -u origin HEAD', 'git switch -c fix && cd sub && npm test && cd .. && git push -u origin HEAD',
    `git -C ${main} checkout -b fix && git -C ${main} push -u origin HEAD`, 'git checkout -qb fix origin/main && git push -u origin HEAD', 'gh pr checkout 5 && git push',
    'git push origin company-t1', `git worktree add -b x .worktrees/x && cd .worktrees/x && git push -u origin HEAD`]) assert.equal(git(c, main), null, c);
});

test('a linked worktree is read by its own branch, not by that of the main checkout', () => {
  const main = repoOn('main'); const wt = join(main, '.worktrees', 't1'); const admin = join(main, '.git', 'worktrees', 't1');
  mkdirSync(wt, { recursive: true }); mkdirSync(admin, { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${admin}\n`); writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/company-t1\n');
  assert.equal(git('git push', wt), null);
  assert.match(git('git push', main) ?? '', /direct push/);
});
