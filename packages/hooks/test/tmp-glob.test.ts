import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTmpGlob } from '../src/index.ts';

const bash = (command: string, cwd = '/home/u/x', tmp = '/tmp/t397') => checkTmpGlob({ tool_name: 'Bash', tool_input: { command }, cwd }, tmp);

test('a delete by pattern straight under the shared /tmp is stopped', () => {
  for (const c of [
    'rm -f /tmp/*abc*',
    'rm -rf /tmp/*', 'rm /tmp/a?.log', 'rm /tmp/shot-[0-9].png', 'rm -rf /var/tmp/x*', 'rm -rf /tmp//x*', 'rm -rf /tmp/mine/../x*',
    'rm -rf /tmp/*/out', 'rm -rf /tmp/ok /tmp/x*', 'rm -rf "/tmp/"x*', 'rm /tmp/x* 2>/dev/null', 'rm 2>/dev/null /tmp/x*', 'rm -f -- /tmp/x*',
    'rm -rf /tmp/t39*', 'rm -rf /tmp/t397*', 'rm -rf /tmp/t3978-*', 'rm -rf /tmp/t397[0-9]/x', // other tasks too
    'cd /tmp && rm -f *abc*', 'cd /tmp; ls; rm -f ./x*', 'cd -P /tmp && rm -f x*', 'rm -f /tmp/${f%.*}*', 'rm -f /tmp/x$?*',
    'sudo rm -rf /tmp/x*', 'ls && /bin/rm /tmp/x*', 'for i in 1 2; do rm /tmp/x$i*; done', 'echo "$(rm /tmp/x*)"', '(cd /tmp && rm x*)',
    'find /tmp -name "*abc*" -delete', 'find /tmp/ -maxdepth 1 -mtime +1 -exec rm -rf {} +', 'find /tmp -type f -exec /bin/rm {} \\;',
    'find -L /var/tmp -name x -delete', 'find /tmp/x* -delete', 'find ~/x /tmp -delete', 'cd /tmp && find . -name x -delete', 'cd /tmp && find -name x -delete',
    "bash -c 'rm -f /tmp/*abc*'", 'bash -lc "cd /tmp && rm x*"', "ssh ci-host 'rm -f /tmp/*abc*'", 'ssh -p 22 ran@ci-host "find /tmp -name x -delete"',
    'find /tmp -name "*x*" | xargs rm -f', 'find /tmp -name x -print0 | sudo xargs -0 rm', 'ls -d /tmp/x* | xargs rm -rf', 'ls /tmp | grep x | xargs -I{} rm /tmp/{}', 'cd /tmp && ls | xargs rm',
    'bash <<E\nrm /tmp/x*\nE', "ssh ci-host <<'E'\nrm /tmp/x*\nE", 'ssh ci-host bash -s <<E\ncd /tmp; rm x*\nE', "bash <<< 'rm /tmp/x*'",
    'find -O3 /tmp -delete', 'find -D tree /tmp -delete', 'find /tmp -name "t397-*" -delete', 'find /tmp -maxdepth 1 -name "t397-*" -o -name x -delete',
    "find /tmp -maxdepth 1 ! -name 't397-*' -delete", "find /tmp -maxdepth 1 -not -name 't397-*' -exec rm -rf {} +", "find /tmp -maxdepth 1 \\! -name 't397-*' | xargs rm -rf",
    "find /tmp -maxdepth 1 -delete -name 't397-*'", 'find /tmp -name x |\n  xargs rm', 'pushd /tmp; rm *.o',
    'ssh ci-host rm -f /tmp/x*', `ssh ci-host "bash -c 'rm /tmp/x*'"`,
  ]) assert.match(bash(c) ?? '', /^Stopped before it ran: .*Delete by full paths/, c);
  assert.ok(bash('rm -f x*', '/tmp'), 'the cwd of the call counts');
});

test('full paths, the own task and an own directory pass', () => {
  for (const c of [
    'rm -rf /tmp/t397/*', 'rm -rf /tmp/t397/a*/b', 'rm -rf /tmp/t397-*', 'rm -rf /var/tmp/t397-shots*', 'rm -rf "$TMPDIR"/*', 'rm -rf $TMPDIR/x*', 'rm -rf ${TMPDIR:?}/x*',
    'rm -rf /tmp/my-dir/*', 'rm -f /tmp/my-dir/*.log', 'rm -f /tmp/a.log /tmp/b.log', 'rm -rf /tmp/my-dir', 'rm -f /tmp/{a,b}.log',
    "rm '/tmp/a[1].png'", 'rm /tmp/a\\[1\\].png', // a full path whose name has the character
    'rm -f /tmp/${f##*/}', 'rm -f /tmp/${f%.*}.log', 'rm -f /tmp/x$?', 'rm -f /tmp/${f:?}', 'rm -f "/tmp/${f##*/}"', // one file, by an expansion
    'cd /tmp/my-dir && rm -f *', 'cd /tmp && ls *; cd /home/u/x && rm *.o', '(cd /tmp && ls x*); rm *.o', 'rm -rf build/*', 'rm -rf /home/u/tmp/*', 'rm -rf /tmpfoo*',
    'find /tmp/t397 -name "*.log" -delete', 'find /tmp/my-dir -type f -exec rm {} +', 'find /tmp -name "*abc*"', 'find /tmp -name x -exec ls {} +', 'find . -name "*.o" -delete',
    'find /tmp -maxdepth 1 -name "t397-*" -delete', 'find /tmp/t397 -name x | xargs rm', 'ls /tmp/x*; ls build | xargs rm', 'ls /tmp | xargs ls', 'pushd /tmp; ls; popd; rm *.o',
    "cat > clean.sh <<'E'\nrm /tmp/x*\nE", 'bash clean.sh <<E\nrm /tmp/x*\nE',
    'ls /tmp/*abc*', 'cp /tmp/x* out/', 'echo "rm -f /tmp/*abc*"', "git commit -m 'no more rm /tmp/*x*'", 'cat <<EOF\nrm /tmp/x*\nEOF', "ssh ci-host 'rm -rf /tmp/my-dir/*'", 'ssh ci-host',
  ]) assert.equal(bash(c), null, c);
  assert.equal(checkTmpGlob({ tool_name: 'Write', tool_input: { command: 'rm /tmp/x*' } }), null);
});

test('the reason says what to do instead, and is not a permission refusal', () => {
  assert.match(bash('rm -f /tmp/*abc*')!, /`rm \/tmp\/\*abc\*`.*`\/tmp\/t397-\*`/);
  const none = bash('rm -rf /tmp/t397-*', '/home/u', '');
  assert.ok(none && !none.includes('/tmp/t'.concat('undefined')) && !/authority/i.test(none), 'a shift with no task has no pattern of its own');
});

test('the hook denies it, and lets the full path through', async () => {
  const run = (command: string) => new Promise<string>((res) => {
    const p = spawn(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), 'hook', 'PreToolUse'], {
      env: { PATH: process.env.PATH ?? '', HOME: '/home/u', TMPDIR: '/tmp/t397', COMPANY_STATE_DIR: mkdtempSync(join(tmpdir(), 'tmp-glob-')) }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', () => res(out));
    p.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: '/home/u' }));
  });
  const out = JSON.parse(await run('rm -f /tmp/*abc*')).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /^Stopped before it ran/);
  assert.equal(await run('rm -f /tmp/abc.log'), '');
});

test('a long command with open expansions is checked at once', () => {
  const t0 = performance.now();
  bash(`rm /tmp/${'${'.repeat(60_000)}*`);
  assert.ok(performance.now() - t0 < 1500);
});
