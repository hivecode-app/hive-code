import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bashWrite, bounded, CARD_TOOLS, checkToolUse, companyRoot, companySetupPending, GUARD_MATCHER, protectedRoot, WAKE_TOOLS } from '../src/index.ts';

const HOME = '/home/u';
const ROOT = `${HOME}/projects/agent-company`;
const WT = `${ROOT}/.worktrees/company-t9`;
const env = { home: HOME, identity: 'ron' };
const write = (file_path: string, cwd = WT) => checkToolUse({ tool_name: 'Write', tool_input: { file_path, content: 'x' }, cwd }, env);
const bash = (command: string, cwd = WT, e: Record<string, string> = env) => checkToolUse({ tool_name: 'Bash', tool_input: { command }, cwd }, e);

test('Write/Edit/NotebookEdit into the main checkout are blocked, worktrees and elsewhere pass', () => {
  assert.match(write(`${ROOT}/memory/projects/lumo-bot/open-ron.md`)!, /remember/);
  assert.match(write('~/projects/agent-company/company/identities/ron.md')!, /main checkout/);
  assert.ok(write('open-ron.md', `${ROOT}/memory/projects/lumo-bot`), 'relative path resolved against cwd');
  assert.ok(write(ROOT + '/x/../README.md'));
  assert.ok(checkToolUse({ tool_name: 'Edit', tool_input: { file_path: `${ROOT}/README.md`, old_string: 'a', new_string: 'b' } }, env));
  assert.ok(checkToolUse({ tool_name: 'NotebookEdit', tool_input: { notebook_path: `${ROOT}/n.ipynb` } }, env));
  assert.equal(write(`${WT}/memory/projects/lumo-bot/open-ron.md`), null);
  assert.equal(write(`${ROOT}-other/README.md`), null, 'a sibling directory with the same prefix');
  assert.equal(write(`${HOME}/projects/lumo-bot/README.md`), null);
  assert.equal(write('/tmp/x.md', ROOT), null);
  assert.equal(checkToolUse({ tool_name: 'Read', tool_input: { file_path: `${ROOT}/README.md` } }, env), null);
  assert.equal(checkToolUse({ tool_name: 'Write', tool_input: {} }, env), null);
});

test('the protected root follows COMPANY_REPO, and a worktree as COMPANY_REPO protects nothing', () => {
  assert.equal(protectedRoot({ home: HOME }), ROOT);
  assert.equal(protectedRoot({ home: HOME, repo: '/srv/ac' }), '/srv/ac');
  assert.equal(protectedRoot({ home: HOME, repo: WT }), null);
  assert.ok(checkToolUse({ tool_name: 'Write', tool_input: { file_path: '/srv/ac/a' } }, { home: HOME, repo: '/srv/ac' }));
  assert.equal(checkToolUse({ tool_name: 'Write', tool_input: { file_path: `${ROOT}/a` } }, { home: HOME, repo: '/srv/ac' }), null);
});

test('Bash: redirections, tee, sed -i and git commit into the main checkout', () => {
  const blocked = [
    [`echo hi > ${ROOT}/memory/x.md`, WT],
    [`echo hi >> ~/projects/agent-company/memory/x.md`, WT],
    ['echo hi>memory/x.md', ROOT],
    ['printf x 2> err.log', ROOT],
    ['cmd &> out.txt', ROOT],
    [`cat > ${ROOT}/memory/x.md <<'EOF'\nline\nEOF`, WT],
    [`echo x | tee -a ${ROOT}/memory/x.md`, WT],
    [`echo x | tee /tmp/a "${ROOT}/memory/x.md"`, WT],
    [`sed -i 's/a/b/' ${ROOT}/memory/x.md`, WT],
    ['sed -i.bak -e s/a/b/ memory/x.md', ROOT],
    ['git commit -m "fix"', ROOT],
    ['git -c user.name=x commit -am wip', `${ROOT}/memory`],
    [`git -C ${ROOT} commit -m x`, WT],
    [`cd ${ROOT} && git add . && git commit -m x`, WT],
    ['cd ~/projects/agent-company; echo x > a.md', '/tmp'],
    [`(cd ${ROOT} && git commit -m x)`, WT],
    [`FOO=1 git -C ${ROOT} commit -m x`, WT],
    ['(cd /tmp && :); echo y > memory/a.md', ROOT],
    [`cp /tmp/a.md ${ROOT}/memory/a.md`, WT],
    ['mv /tmp/a.md memory/', ROOT],
    [`cp -t ${ROOT}/memory /tmp/a.md`, WT],
    ['echo x > "$HOME/projects/agent-company/memory/a.md"', WT],
    ['echo $(echo x > memory/a.md)', ROOT],
    ['x=$(git commit -am y)', ROOT],
    ['echo `sed -i s/a/b/ memory/a.md`', ROOT],
    ['echo "$(cd /tmp && :) $(tee memory/a.md < /dev/null)"', ROOT],
    ['cp -rt memory /tmp/a.md', ROOT],
  ];
  for (const [c, cwd] of blocked) assert.ok(bash(c!, cwd), `should block: ${c} (cwd ${cwd})`);

  const allowed = [
    ['echo hi > /tmp/x', ROOT],
    ['ls -la 2>&1 | head', ROOT],
    ['cat README.md > /dev/null', ROOT],
    ['git status && git log --oneline -3', ROOT],
    ['git commit -m x', WT],
    [`git -C ${WT} commit -m x`, ROOT],
    [`echo x > ${WT}/memory/x.md`, ROOT],
    ['node -e "const f = (a) => a > 1"', ROOT],
    ["echo 'a > b' && grep -n '>' README.md", ROOT],
    [`cat > /tmp/f.ts <<'EOF'\nconst x = a > b;\necho y > memory/x.md\nEOF\nnode /tmp/f.ts`, ROOT],
    [`cd ${WT} && echo x > memory/x.md && git commit -am x`, ROOT],
    ['sed -n 1,20p memory/x.md', ROOT],
    [`sed -i s/a/b/ /tmp/x`, ROOT],
    ['tee /tmp/a < README.md', ROOT],
    ['git log --grep commit', ROOT],
    ['echo "$(git rev-parse HEAD)" > /tmp/sha', ROOT],
    ['out=$(mktemp); gh pr view 1 --json body > "$out"', ROOT],
    ['gh pr view 1 > $TMPDIR/x.json', ROOT],
    ['f=/tmp/body.md; printf hi > $f', ROOT],
    ['echo `date` > /tmp/d', ROOT],
    ['(( n > 5 )) && echo big', ROOT],
    ['[[ $a > $b ]] && echo later', ROOT],
    ['x=$(( 3 > 2 )); echo $x', ROOT],
    ['echo "$(cat a > /dev/null; echo ok)"', ROOT],
    [`(cd ${ROOT} && git log -1) > /tmp/log`, WT],
    ['cp memory/a.md /tmp/', ROOT],
    ["gh pr comment 1 --body 'the hook blocks `echo x > memory/a.md` now'", ROOT],
    ["echo '$(echo x > memory/a.md)'", ROOT],
    ['echo "\\$(echo x > memory/a.md)"', ROOT],
    [`cp ${ROOT}/memory/a.md ${WT}/memory/a.md`, ROOT],
  ];
  for (const [c, cwd] of allowed) assert.equal(bash(c!, cwd), null, `should pass: ${c} (cwd ${cwd})`);
});

test('adi may run scripts/deploy.sh from the main checkout; only that command, and nobody else', () => {
  const adi = { home: HOME, identity: 'adi' };
  assert.equal(bash('scripts/deploy.sh all 2>&1 | tee /tmp/deploy.log', ROOT, adi), null);
  assert.equal(bash(`cd ${ROOT} && ./scripts/deploy.sh hq`, WT, adi), null);
  assert.equal(bash(`bash ${ROOT}/scripts/deploy.sh`, WT, adi), null);
  assert.ok(bash('scripts/deploy.sh all 2>&1 | tee deploy.log', ROOT, adi), 'a log in the checkout makes the next deploy refuse');
  assert.ok(bash('echo x > memory/a.md; scripts/deploy.sh', ROOT, adi));
  assert.ok(bash('echo scripts/deploy.sh > memory/a.md', ROOT, adi), 'only running it is exempt');
  assert.ok(bash('git commit -m scripts/deploy.sh', ROOT, adi));
  assert.equal(bash('scripts/deploy.sh all > deploy.log', ROOT, adi), null, 'the deploy command itself, redirect included');
  assert.ok(bash('scripts/deploy.sh all > deploy.log', ROOT, { home: HOME, identity: 'ron' }));
  assert.ok(bash('git commit -m x', ROOT, adi));
  assert.ok(checkToolUse({ tool_name: 'Write', tool_input: { file_path: `${ROOT}/a.md` } }, adi));
});

test('git that moves HEAD in the main checkout is blocked with what to do instead; worktrees and reads pass', () => {
  const CO = `${HOME}/company`;
  const e = { home: HOME, identity: 'ron', company: '~/company' };
  for (const sub of ['pull -q', 'checkout main', 'checkout -- README.md', 'switch -c x', 'reset --hard origin/main', 'merge origin/main',
    'rebase origin/main', 'restore .']) {
    const r = bash(`git ${sub}`, ROOT, e);
    assert.ok(r, `should block: git ${sub} in ${ROOT}`);
    assert.match(r!, /show origin\/main:/);
    assert.match(r!, /worktree/);
    assert.match(r!, /shift-host/);
    assert.ok(bash(`git -C ~/projects/agent-company ${sub}`, '/tmp', e), `should block: git -C ${ROOT} ${sub}`);
    const c = bash(`git -C ${CO} ${sub}`, WT, e);
    assert.match(c!, /of the company/, `should block: git -C ${CO} ${sub}`);
    assert.match(c!, /`company sync`/, 'the way that is open');
    assert.doesNotMatch(c!, /deploy\.sh/);
    assert.equal(bash(`git ${sub}`, WT, e), null, `should pass in a worktree: git ${sub}`);
    assert.equal(bash(`git -C ${CO}/.worktrees/t1 ${sub}`, ROOT, e), null);
  }
  assert.equal(bash('company sync', CO, e), null, 'hq moves it, by the same rules');
  assert.ok(bash('company sync && git pull', CO, e));
  assert.ok(bash('git pull', `${ROOT}/packages/hq`, e), 'a subdirectory of the checkout');
  assert.ok(bash(`cd ${ROOT} && git fetch -q && git pull -q`, WT, e));
  assert.ok(bash('git -c pull.rebase=true --no-pager pull', ROOT, e));
  assert.ok(bash('git pull', ROOT, { home: HOME, identity: 'adi' }), 'adi too: only deploy.sh moves it');
  for (const c of [`git -C ${ROOT} log --oneline -3`, `git -C ${ROOT} show origin/main:package.json`, 'git fetch origin', 'git status',
    'git diff origin/main', 'git log --grep pull', `git worktree add -b t .worktrees/t origin/main`, 'git branch -a', 'git stash list']) {
    assert.equal(bash(c, ROOT, e), null, `should pass: ${c}`);
  }
  assert.equal(bash('scripts/deploy.sh all', ROOT, { home: HOME, identity: 'adi' }), null, 'the deploy itself still runs');
});

test('the same git through node -e, sh -c, eval or the environment variable is blocked too; other inline code passes', () => {
  const CO = `${HOME}/company`;
  const e = { home: HOME, identity: 'manager', company: CO };
  for (const c of [
    `node -e "require('child_process').execFileSync('git', ['-C', '${CO}', 'merge', '--ff-only', 'origin/main'])"`,
    `node -e "require('child_process').execSync('git merge --ff-only origin/main', { cwd: process.env.COMPANY_HOME })"`,
    `node --input-type=module -e "import {execSync} from 'node:child_process'; execSync('git pull', {cwd: homedir() + '/company'})"`,
    `python3 -c "import subprocess; subprocess.run(['git', 'reset', '--hard'], cwd='${CO}')"`,
    `bash -c "git -C ${CO} pull"`, `bash -lc 'cd ~/company && git merge --ff-only origin/main'`, `eval "git -C ${CO} pull"`,
    'git -C "$COMPANY_HOME" merge --ff-only origin/main', 'cd ${COMPANY_HOME} && git pull', `git -C ${CO} merge --ff-only origin/main`,
  ]) assert.match(bash(c, WT, e) ?? 'passed', /`company sync`/, `should block: ${c}`);
  assert.ok(bash(`node -e "require('child_process').execSync('git pull')"`, CO, e), 'run from inside it');
  for (const c of [`node --eval="require('child_process').execSync('git -C ${CO} pull')"`, `bash -o pipefail -c -- "git -C ${CO} pull"`,
    `node -r x -e "execFileSync('git', ['-C', path.join(os.homedir(), 'company'), 'merge'])"`,
    `python3 -E -c "import os,subprocess; subprocess.run(['git', '-C', os.environ.get('COMPANY_HOME'), 'pull'])"`,
    `node -e "execSync('git -c a=b pull', { cwd: process.env['COMPANY_HOME'] })"`,
  ]) assert.ok(bash(c, WT, e), `should block: ${c}`);
  // Ordinary work that only looks like it (review of PR 34).
  const WTC = `${CO}/.worktrees/t1`;
  for (const [c, cwd] of [
    [`node -e "const fs=require('fs'); fs.readFileSync('${WTC}/company/directives.md'); execSync('git commit -am x', { cwd: '${WTC}' })"`, '/tmp'],
    [`node -e "execSync('git commit -am x', { cwd: '${HOME}/projects/foo/packages/company' })"`, '/tmp'],
    [`node -e "execSync('git pull https://github.com/acme/company')"`, '/tmp'],
    [`node -e "const commit = execSync('git log -1 --format=%H', { cwd: '${CO}' })"`, '/tmp'],
    [`python3 -c "print('git commit')"`, CO],
    [`python3 -c "import json; json.load(open('.git/x'))['merge']"`, ROOT],
    [`node -e "execSync('git commit -am x', { cwd: '.worktrees/t1' })"`, CO],
    ['export COMPANY_HOME=$(mktemp -d); git init "$COMPANY_HOME"; git -C "$COMPANY_HOME" commit --allow-empty -m x', '/tmp'],
    ['bash scripts/run.sh -c "git commit -m x"', CO],
    ['python3 -m tool -c "git commit"', CO],
  ] as const) assert.equal(bash(c, cwd, e), null, `should pass: ${c}`);
  for (const c of [
    `node -e "require('child_process').execSync('git log -3', { cwd: '${CO}' })"`,
    `node -e "require('child_process').execSync('git merge origin/main', { cwd: '${CO}/.worktrees/t1' })"`,
    `node -e "console.log('${CO}')"`, `python3 -c "print('git merge')"`, `bash -c "git -C ${CO} log -1"`, 'bash scripts/x.sh', 'node app.js',
    'git -C "$COMPANY_HOME" fetch origin', 'git -C $COMPANY_HOME worktree add -b t .worktrees/t origin/main', 'company sync', `bash -c "company sync"`,
  ]) assert.equal(bash(c, WT, e), null, `should pass: ${c}`);
});

test('bashWrite reports what it saw', () => {
  assert.match(bashWrite('git commit -m x', ROOT, ROOT, HOME)!, /git commit/);
  assert.match(bashWrite('echo > a', ROOT, ROOT, HOME)!, new RegExp(`${ROOT}/a`));
});

test('the matcher is the one the adapter registers (packages/adapter PRE_TOOL_USE_MATCHER), with the timers wake.ts takes and the messages server-card.ts reads', () => {
  assert.equal([GUARD_MATCHER, ...WAKE_TOOLS, ...CARD_TOOLS].join('|'), 'Write|Edit|NotebookEdit|Bash|CronCreate|ScheduleWakeup|mcp__company__tell|mcp__company__ask|mcp__company__open_team|mcp__company__request_access');
});

const CLI = new URL('../src/cli.ts', import.meta.url).pathname;
function runCli(stdin: string, e: Record<string, string>): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'hook', 'PreToolUse'], { env: { PATH: process.env.PATH ?? '', ...e }, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(stdin);
  });
}

test('CLI: a write into the main checkout is denied with the Hebrew reason and spooled; others pass silently', async () => {
  const state = mkdtempSync(join(tmpdir(), 'guard-test-'));
  const repo = mkdtempSync(join(tmpdir(), 'guard-repo-'));
  const e = { COMPANY_STATE_DIR: state, COMPANY_SHIFT: 'ron-2', COMPANY_REPO: repo, COMPANY_IDENTITY: 'ron', HOME: tmpdir() };
  const denied = await runCli(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: `${repo}/memory/a.md` } }), e);
  assert.equal(denied.code, 0);
  const out = JSON.parse(denied.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /`remember` with `file`/);
  const spool = join(state, 'shifts', 'ron-2', 'spool');
  const lines = readdirSync(spool).flatMap((f) => readFileSync(join(spool, f), 'utf8').split('\n').filter(Boolean));
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]!).event, 'PreToolUse.denied');

  const ok = await runCli(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: `${repo}/.worktrees/t/a.md` } }), e);
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, '');
  const garbage = await runCli('not json', e);
  assert.equal(garbage.code, 0);
  assert.equal(garbage.stdout, '');
});

test('COMPANY_HOME outside the engine is protected too; inside it (before the split) or a worktree adds nothing', () => {
  const CO = `${HOME}/company`;
  const e = { home: HOME, identity: 'adi', company: '~/company' };
  assert.equal(companyRoot(e), CO);
  assert.match(checkToolUse({ tool_name: 'Write', tool_input: { file_path: `${CO}/memory/x.md` } }, e)!, /COMPANY_HOME/);
  assert.match(checkToolUse({ tool_name: 'Bash', tool_input: { command: 'echo x >> memory/a.md' }, cwd: CO }, e)!, /COMPANY_HOME/);
  assert.match(checkToolUse({ tool_name: 'Bash', tool_input: { command: `git -C ${CO} commit -m x` }, cwd: '/tmp' }, e)!, /COMPANY_HOME/);
  assert.match(checkToolUse({ tool_name: 'Write', tool_input: { file_path: `${ROOT}/a` } }, e)!, /agent-company/, 'the engine is still guarded');
  assert.equal(checkToolUse({ tool_name: 'Write', tool_input: { file_path: `${CO}/.worktrees/t1/memory/x.md` } }, e), null);
  assert.equal(checkToolUse({ tool_name: 'Bash', tool_input: { command: 'scripts/deploy.sh hq' }, cwd: ROOT }, e), null, 'the deployer still deploys');
  assert.equal(companyRoot({ home: HOME, company: ROOT }), null, 'before the split COMPANY_HOME is the engine repo');
  assert.equal(companyRoot({ home: HOME, company: `${CO}/.worktrees/t1` }), null);
  assert.equal(companyRoot({ home: HOME }), null);
});

test('a new company: while org.yaml says setup: pending, the setup writes and commits in COMPANY_HOME', () => {
  const CO = `${HOME}/company`;
  const e = { home: HOME, identity: 'manager', company: '~/company', setupPending: true };
  assert.equal(companyRoot(e), null);
  assert.equal(checkToolUse({ tool_name: 'Bash', tool_input: { command: "sed -i '/^setup: pending$/d' company/org.yaml && git add -A && git commit -m x" }, cwd: CO }, e), null);
  assert.match(checkToolUse({ tool_name: 'Write', tool_input: { file_path: `${ROOT}/a` } }, e)!, /agent-company/, 'the engine is still guarded');
  const dir = mkdtempSync(join(tmpdir(), 'setup-'));
  mkdirSync(join(dir, 'company'));
  writeFileSync(join(dir, 'company', 'org.yaml'), 'version: 1\nsetup: pending\nteams: []\n');
  assert.equal(companySetupPending(dir), true);
  writeFileSync(join(dir, 'company', 'org.yaml'), 'version: 1\nsetup: "pending" # until the setup\nteams: []\n');
  assert.equal(companySetupPending(dir), true);
  writeFileSync(join(dir, 'company', 'org.yaml'), 'version: 1\n# setup: pending\nteams: []\n');
  assert.equal(companySetupPending(dir), false);
  assert.equal(companySetupPending(join(dir, 'nothing')), false);
  assert.equal(companySetupPending(undefined), false);
});

test('apply_patch (Codex): a patch that touches the main checkout is blocked, by any of its headers', () => {
  const patch = (body: string, cwd = WT) => checkToolUse({ tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n${body}\n*** End Patch` }, cwd }, env);
  assert.match(patch(`*** Add File: ${ROOT}/x.md\n+x`)!, /`apply_patch` on `.*x\.md`/);
  assert.ok(patch(`*** Update File: ${ROOT}/README.md\n@@\n-a\n+b`));
  assert.ok(patch(`*** Delete File: ${ROOT}/README.md`));
  assert.ok(patch(`*** Add File: ok.md\n+x\n*** Update File: b.md\n*** Move to: ${ROOT}/b.md\n@@\n-a\n+b`), 'every file counts, not only the first');
  assert.ok(patch('*** Add File: memory/x.md\n+x', ROOT), 'relative to the cwd of the call');
  assert.ok(patch('*** Add File: ../../x.md\r\n+x'), 'out of the worktree, with CRLF');
  assert.equal(patch('*** Add File: memory/x.md\n+x'), null);
  assert.equal(patch(`*** Add File: a.md\n+*** Add File: ${ROOT}/x.md`), null, 'file content, not a header');
});

test('apply_patch run from the shell: the Bash check reads its files too, after cd', () => {
  const sh = (command: string) => checkToolUse({ tool_name: 'Bash', tool_input: { command }, cwd: WT }, env);
  const patch = (file: string) => `apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch\nEOF`;
  assert.match(sh(`true; ${patch(`${ROOT}/x.md`)}`)!, /apply_patch/);
  assert.ok(sh(`cd ${ROOT} && ${patch('x.md')}`));
  assert.ok(sh(patch(`${ROOT}/x.md`).replace('apply_patch', 'applypatch')), 'the other name Codex takes');
  assert.ok(sh(`bash -lc "${patch(`${ROOT}/x.md`)}"`), 'inside a shell of its own');
  assert.equal(sh(patch('x.md')), null);
  assert.equal(sh(`cat <<'EOF'\n*** Add File: ${ROOT}/x.md\nEOF`), null, 'text, not a patch');
});

test('`((a); b)` is nested subshells, not arithmetic: what it runs is checked', () => {
  const sh = (command: string) => checkToolUse({ tool_name: 'Bash', tool_input: { command }, cwd: WT }, env);
  assert.ok(sh(`((echo x > ${ROOT}/x.md); ls)`));
  assert.ok(sh(`echo $((echo x > ${ROOT}/x.md); ls)`));
  assert.equal(sh(`(( 5 > 3 )) && echo $(( 5 > 3 ))`), null);
});

test('apply_patch through eval, a shell or a wrapper: the patch text of the outer command is read (#39)', () => {
  const sh = (command: string) => checkToolUse({ tool_name: 'Bash', tool_input: { command }, cwd: WT }, env);
  const doc = (file: string) => `<<'EOF'\n*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch\nEOF`;
  for (const run of ['eval apply_patch', 'bash -c apply_patch', "sh -c 'eval apply_patch'", 'env apply_patch', 'timeout 5 apply_patch', `cd ${ROOT}/.worktrees && bash -c apply_patch`]) {
    assert.match(sh(`${run} ${doc(`${ROOT}/x.md`)}`) ?? '', /apply_patch/, run);
    assert.equal(sh(`${run} ${doc('x.md')}`), null, run);
  }
  assert.ok(sh(`cd ${ROOT} && bash -c apply_patch ${doc('x.md')}`));
  assert.equal(sh(`eval cat ${doc(`${ROOT}/x.md`)}`), null, 'text, not a patch');
  assert.equal(sh(`bash -c 'echo apply_patch' ${doc(`${ROOT}/x.md`)}`), null);
});

test('a keyword counts only where a command starts, and `[[` ends at a `]]` of its own (#39)', () => {
  for (const c of ['echo then [[ ; git pull', 'echo if [[ x; git pull', 'echo ! [[ ; git pull', 'echo > then [[ ; git pull', '[[ $x =~ ^[[:alnum:]_]+$ ]] && git pull',
    'if true; then [[ a > b ]]; git pull; fi', 'echo $(case x in a) git pull;; esac)', 'echo "$(case x in (a) ls;; b) git pull;; esac)"',
    'echo $(if true; then case x in a) git pull;; esac; fi)', 'echo $(case x in a) ls;; esac); git pull', 'echo $(echo case x); git pull', '[[ $([[ a ]] && echo b) ]] && git pull',
    'git log --grep "$(cat <<\'E\'\ncase sensitivity in paths\nE\n)" && git pull', 'echo $(echo in case ); git pull'])
    assert.ok(bash(c, ROOT), c);
  for (const c of ['if true; then [[ $a > $b ]]; fi', 'if ! [[ $a > $b ]]; then ls; fi', 'function f { [[ $a > $b ]]; }', '{ [[ $a > $b ]]; }', '[[ $a =~ [[:alpha:]] && $a > $b ]] && ls',
    '[[ $a =~ ^[[:alnum:]_]+$ && $a > $b ]]', 'echo then [[ ; git status', 'git log --grep "$(cat <<\'E\'\ncase sensitivity in paths\nE\n)" && git status', 'echo $(case x in a) git log;; esac)', 'echo $(case x in a) echo ">";; esac) "> b"'])
    assert.equal(bash(c, ROOT), null, c);
});

test('wrapped git and git that names its directories get the decision of plain git (#38)', () => {
  const forms = (dir: string) => [`/usr/bin/git -C ${dir} pull`, `env git -C ${dir} pull`, `env -u X A=1 git -C ${dir} commit -m x`, `timeout 60 git -C ${dir} pull`, `command git -C ${dir} pull`,
    `sudo -u u nice -n 5 git -C ${dir} pull`, `{ git -C ${dir} pull; }`, `if true; then git -C ${dir} pull; fi`, `while ! git -C ${dir} pull; do sleep 1; done`,
    `{ cd ${dir}; git pull; }`, `if cd ${dir}; then git pull; fi`,
    `git --git-dir=${dir}/.git --work-tree=${dir} checkout main`, `git --git-dir ${dir}/.git --work-tree ${dir} reset --hard`, `git -C ${dir} --work-tree=. pull`,
    `git -C ${dir} update-ref refs/heads/main origin/main`, `git -C ${dir} update-ref -m why HEAD origin/main`, `git -C ${dir} fetch . origin/main:main`, `git -C ${dir} fetch -u origin +main:refs/heads/main`];
  for (const c of forms(ROOT)) assert.match(bash(c, '/tmp') ?? '', /`git [\w-]+` in/, c);
  for (const c of forms(WT)) assert.equal(bash(c, '/tmp'), null, c);
  assert.ok(bash(`git --git-dir=${ROOT}/.git update-ref HEAD x`, '/tmp'), 'the git directory alone');
  assert.match(bash('git update-ref refs/heads/main x', ROOT)!, /scripts\/deploy\.sh/, 'the reason for a move');
  for (const c of ['git fetch origin', 'git fetch origin main', 'git fetch origin main:refs/remotes/origin/main', 'git fetch origin pull/5/head:pr-5', 'git update-ref refs/company/preserved/t HEAD',
    '/usr/bin/git status', 'env git log -1', 'timeout 60 git fetch origin', 'command -v git', 'if git diff --quiet; then echo clean; fi', 'echo env git pull', `git --git-dir=/tmp/x/.git --work-tree=/tmp/x commit -m x`,
    `git --git-dir=${ROOT}/.git/worktrees/t9 --work-tree=${WT} commit -m x`, `env git worktree add -b x .worktrees/x origin/main`])
    assert.equal(bash(c, ROOT), null, c);
  for (const c of ['sudo tee memory/a.md', '/bin/cp /tmp/a memory/a', 'ls | xargs -I{} cp {} memory/', 'timeout 5 sed -i s/a/b/ README.md']) assert.ok(bash(c, ROOT), c);
});

test('the deployer keeps the exemption inside a nested shell, for that command only (#39)', () => {
  const adi = { home: HOME, identity: 'adi' };
  for (const c of ["bash -c 'scripts/deploy.sh hq > deploy.log'", 'eval "scripts/deploy.sh > deploy.log"', 'echo "$(scripts/deploy.sh > deploy.log)"', 'timeout 900 scripts/deploy.sh > deploy.log']) {
    assert.equal(bash(c, ROOT, adi), null, c);
    assert.ok(bash(c, ROOT), c);
  }
  assert.ok(bash("bash -c 'scripts/deploy.sh; git pull'", ROOT, adi));
});

test('a `cd` inside a block: after it the shell may be in every place the block can end in', () => {
  for (const c of ['if [ -d /tmp/x ]; then cd /tmp/x; fi; git pull', 'f() { cd /tmp/x && ls; }; git pull', '{ cd /tmp; ls; } | cat; git pull',
    'for t in a b; do cd /tmp/$t && npm test; done; cp /tmp/x README.md', 'while read d; do cd "/tmp/$d"; done; git pull', 'if true; then cd /tmp; fi; echo x > README.md',
    'if a; then cd /tmp; else ls; git pull; fi', 'if a; then { cd /tmp; if b; then cd /; fi; }; fi; git pull', '{ cd /tmp; ls; } > README.md',
    '{ cd /tmp; } > README.md', 'ls | while read d; do\ncd /tmp\ndone\ngit pull', 'f()\n{\ncd /tmp\n}\ngit pull', 'function f {\ncd /tmp\n}\ngit pull', 'if a; then\n cd /tmp\nelif b; then\n ls\nelse\n cd /tmp\nfi\ngit pull',
    `if ! cd ${ROOT}; then exit; else git pull; fi`]) assert.ok(bash(c, ROOT), c);
  for (const c of [`show() { cd ${ROOT} && git log -1; }; git commit -m x`, `show() {\n cd ${ROOT}\n git log -1\n}\ngit commit -m x`, `ls | while read f; do\n cd ${ROOT}\ndone\ngit commit -m x`]) assert.equal(bash(c, WT), null, c);
  for (const c of ['if a; then cd /tmp/x; git pull; fi', '{ cd /tmp/x; git pull; }', 'for d in a b; do cd /tmp/$d; git pull; done', `if cd ${WT}; then git pull; fi`, '{ cd /tmp; }; git pull', 'time { cd /tmp; }; git pull', 'case x in a) { cd /tmp; git pull; };; esac',
    'if [ -d .worktrees/t1 ]; then\n cd .worktrees/t1\nelse\n git worktree add -b t1 .worktrees/t1 origin/main\n cd .worktrees/t1\nfi\ngit commit -m x']) assert.equal(bash(c, ROOT), null, c);
  for (const c of [`if [ -d ${ROOT} ]; then\n cd ${ROOT}\nfi\ngit pull`, `if a; then\n cd ${ROOT}\nelse\n cd ${ROOT}\nfi\ngit reset --hard`, `{\n cd ${ROOT}\n}\ngit pull`, `for i in 1; do cd ${ROOT}; done; git pull`,
    `if a; then cd ${ROOT}; fi; bash -c 'git pull'`, `if a; then cd ${ROOT}; fi; echo x > README.md`, `if a; then cd ${ROOT}; fi; node -e "execSync('git pull')"`]) assert.ok(bash(c, WT), c);
  const many = Array.from({ length: 40 }, (_, i) => `if a; then cd d${i}; fi; `).join('');
  assert.ok(bash(`${many}git pull`, ROOT), 'the protected place is not dropped');
  assert.equal(bash(`${many}git pull`, WT), null);
});

test('`--work-tree` alone still moves the repository git runs in; `./install` is not the system one', () => {
  for (const c of ['git --work-tree=/tmp/x checkout main', 'git --work-tree=.worktrees/t1 commit -m x', '/usr/bin/install a b', '/bin/mv /tmp/a b']) assert.ok(bash(c, ROOT), c);
  assert.ok(bash(`git -C ${ROOT} --work-tree=/tmp/x checkout main`, '/tmp'));
  assert.equal(bash(`git -C ${WT} --work-tree=/tmp/x checkout main`, ROOT), null);
  for (const c of ['./install --yes foo', 'bin/install foo']) assert.equal(bash(c, ROOT), null, c);
});

test('a `cd` after `&&` or `||` may not run: after the list the shell may still be where it was', () => {
  for (const c of ['[ -d /tmp/x ] && { cd /tmp/x; ls; }; git pull', 'test -f a || { cd /tmp; ls; }; git commit -m x', 'a && if b; then cd /tmp; else cd /x; fi; git pull',
    '[ -d /tmp/x ] && cd /tmp/x; git pull', '[ -d /tmp/x ] && cd /tmp/x\ngit pull', '[[ -d /tmp/x ]] &&\n cd /tmp/x\ngit pull', 'test -f a || cd /tmp; git pull',
    'a && { cd /tmp; } || git pull', 'a || { cd /tmp; } && git pull', 'a && { cd /tmp; } && ls; git pull', 'a && { cd /tmp; } && (ls)\ngit pull', 'a && { cd /tmp; } || (git pull)',
    'if [ -d /tmp/x ] && cd /tmp/x; then ls; else git pull; fi', 'if [ -d /tmp/x ] && cd /tmp/x; then ls; fi; git pull']) assert.ok(bash(c, ROOT), c);
  for (const c of ['a && { cd /tmp; git pull; }', '[ -d /tmp/x ] && { cd /tmp/x; ls; git pull; }', 'a && { cd /tmp; } && git pull', 'a && { cd /tmp; } && (git pull)', 'a && { cd /tmp; } && echo x | git commit -F -',
    '[ -d /tmp/x ] && { cd /tmp/x; } || { cd /tmp; }; git pull', '[ -d /tmp/x ] && cd /tmp/x && git pull', 'if [ -d /tmp/x ] && cd /tmp/x; then git pull; fi',
    '[ -d /tmp/x ] && cd /tmp/x || exit 1; git pull', '[ -d /tmp/x ] && cd /tmp/x || { echo no; exit 1; }; git pull', 'cd /tmp/x || { echo no; exit 1; }; git pull',
    'mkdir -p /tmp/x && cd /tmp/x; git pull', 'git worktree add -b t1 .worktrees/t1 origin/main && cd .worktrees/t1\ngit commit -m x']) assert.equal(bash(c, ROOT), null, c);
});

test('a `for` variable in `cd` is read from its list', () => {
  for (const c of ['for d in packages/a/src packages/b/src; do cd $d; npm test; cd ../../..; done; git commit -m x', 'for d in packages/*/src; do cd "${d}"; npm test; cd ../../..; done; git commit -m x']) assert.equal(bash(c, WT), null, c);
  assert.equal(bash('for d in /tmp/a /tmp/b; do cd $d; git pull; done', ROOT), null);
  assert.ok(bash(`for d in /tmp/a ${ROOT}; do cd $d; git pull; done`));
  for (const c of ['for d in /tmp/a /tmp/b; do ls $d; done; ls packages | while read d; do cd $d; git pull; done', 'for d in /tmp/a /tmp/b; do ls $d; done; d=.; cd $d; git pull',
    'for d in /tmp/a; do ls $d; done; d=packages/hq; cd "$d" && git commit -m x', 'for d in /tmp/a; do d=packages; cd $d; git pull; done', 'for d in /tmp/a; do for d; do cd $d; git pull; done; done',
    'for d in $(ls ../../../); do cd $d; git pull; done', 'for d in; do ls; done; cd $d; git pull']) assert.ok(bash(c, ROOT), c);
  assert.ok(bash('for d in packages/a/src; do cd $d; cd ../../../../..; git pull; done'), 'climbs out of the worktree');
  for (const c of ['for d in a/b c/d; do cd $d; ls; cd ../..; done; git pull', 'cd .worktrees/$t && npm test; cd ../..; git pull', 'cd ~/projects/$p; cd ../agent-company; git pull']) assert.ok(bash(c, ROOT), c);
});

test('`popd` goes back, and what follows a block that ends in `exit` does not run from there', () => {
  for (const c of [`pushd ${ROOT}; git log; popd; git commit -m x`, `if a; then cd ${ROOT}; git log; exit; fi; git commit -m x`, `a && { cd ${ROOT}; git log; exit 0; }; git commit -m x`]) assert.equal(bash(c, WT), null, c);
  for (const c of [`pushd ${ROOT}; git pull; popd`, `if a; then cd ${ROOT}; b && exit; fi; git commit -m x`]) assert.ok(bash(c, WT), c);
  for (const c of ['pushd /tmp; popd; git pull', 'pushd /tmp; if a; then popd; fi; git pull', 'a && exit; git pull', 'a || exit; git pull', 'if a; then exit; fi; git pull', '(exit 1); git pull',
    'case $1 in a) exit;; esac; git pull', 'case $1 in a)\n if b; then exit; else exit; fi\n;; esac; git pull']) assert.ok(bash(c, ROOT), c);
});

test('the directories of a command count toward the scan limit: the check runs inside shift-host', () => {
  const dir = 'a'.repeat(38);
  for (const c of [`git ${`-C ${dir} `.repeat(3000)}pull`, `cd /${'a/'.repeat(30_000)}; ${'echo >x; '.repeat(8000)}`, `for d in ${'a '.repeat(20_000)}; do ${'cd $d; '.repeat(8000)}done`]) {
    const t0 = performance.now();
    assert.throws(() => bounded(() => bash(c, '/tmp')), /too complex/);
    assert.ok(performance.now() - t0 < 3000, c.slice(0, 20));
  }
  assert.ok(bounded(() => bash(`git ${'-C . '.repeat(1000)}pull`, ROOT)));
  assert.equal(bounded(() => bash(`git ${'-C . '.repeat(1000)}pull`, WT)), null);
});

test('`continue` and `break` leave the loop body, and the place they leave from counts after it', () => {
  for (const out of ['continue', 'break', '{ echo skip; continue; }', '{ echo skip; break; }']) {
    assert.equal(bash(`for d in packages/a packages/b; do [ -d $d ] && cd $d || ${out}; npm test; cd ../..; done; git commit -m x`, WT), null, out);
  }
  assert.equal(bash('while [ -d /tmp/x ] && cd /tmp/x; do git pull; done', ROOT), null);
  for (const c of [`for i in 1 2; do if a; then cd ${ROOT}; continue; fi; git commit -m x; done`, `for i in 1 2; do if a; then cd ${ROOT}; break; fi; done; git commit -m x`,
    `for i in 1 2; do cd ${ROOT}; a && break; cd ${WT}; done; git commit -m x`, `while cd ${ROOT}; [ -d ${WT} ] && cd ${WT}; do ls; done; git commit -m x`]) assert.ok(bash(c, WT), c);
  for (const c of ['a && continue; git pull', 'for i in 1 2; do a || continue; git pull; done']) assert.ok(bash(c, ROOT), c);
});

test('a `popd` that may not run, and a `pushd` in a subshell', () => {
  for (const c of [`pushd /tmp; cd ${ROOT} || popd; git pull`, `pushd ${ROOT} && git fetch && popd; git pull`, `[ -d ${ROOT} ] && cd ${ROOT} && ([ a ] && cd /tmp) || git pull`]) assert.ok(bash(c, WT), c);
  for (const c of ['(pushd /tmp; pushd /x); popd; git pull', 'f() { pushd /tmp; pushd /x; }; popd; git pull']) assert.ok(bash(c, ROOT), c);
});

test('after `[ … ] && cd X || <command>` the shell may be in X', () => {
  const go = `[ -d ${ROOT} ] && cd ${ROOT}`;
  for (const c of [`${go} || echo no; git pull`, `${go} || true\ngit commit -m x`, `${go} || X=1; git pull`, `${go} || (echo no); git pull`, `${go} || echo a || echo b; git pull`, `${go} || echo no | cat; git pull`,
    `${go} || echo no && git pull`, `if ${go} || echo no; then git pull; fi`, `while ${go} || echo no; do git pull; done`, `${go} || git fetch; echo hi > a.md`, `${go} || { echo no; }; git pull`, `${go} || { echo no; } | cat; git pull`,
    `[[ -d ${ROOT} ]] && pushd ${ROOT} || echo no; git pull`, `bash -c '${go} || echo no; git pull'`, `${go} || cd /tmp; git pull`]) assert.ok(bash(c, WT), c);
  for (const c of [`[ -d ${WT} ] && cd ${WT} || exit 1; git pull`, `[ -d ${WT} ] && cd ${WT} || cd /tmp; git pull`]) assert.equal(bash(c, ROOT), null, c);
  for (const c of [`(${go} || echo no); git pull`, `(${go} || echo no) && git pull`, `(${go} || echo no) | cat; git commit -m x`, `((${go} || echo no); ls); git pull`]) assert.equal(bash(c, WT), null, `the subshell ended: ${c}`);
  for (const c of [`(${go} || echo no; git pull)`, `(${go} || echo no); cd ${ROOT}; git pull`, `${go} || (cd /tmp || echo no); git pull`]) assert.ok(bash(c, WT), c);
  assert.equal(bash('for pkg in packages/a/src packages/b/src; do echo pkg; cd $pkg; npm test; cd ../../..; done; git commit -m x', WT), null, 'the name as a plain word');
});
