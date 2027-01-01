// PreToolUse answered by the host over the control channel (docs/decisions/0002, step 1).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeProcess, type ClaudeProcessHandlers } from '@company/adapter';
import { preToolUse, type GhRun } from '@company/hooks';
import type { EngineEvent } from '@company/shared';
import { ShiftHost } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, '../../adapter/test/fixtures/fake-claude.mjs');
const HOOK_CLI = join(here, '../../hooks/src/cli.ts');
chmodSync(FAKE, 0o755);

type Call = { name: string; input: unknown; cwd?: string; fail?: boolean };
const bash = (command: string, cwd?: string): Call => ({ name: 'Bash', input: { command }, ...(cwd ? { cwd } : {}) });

const opened: ClaudeProcess[] = [];
after(() => Promise.all(opened.map((p) => p.stop(100)))); // a failed test must not leave its child holding the run open

function open(root: string, guard: ClaudeProcessHandlers['preToolUse'], env: Record<string, string> = {}, hostReadyMs?: number) {
  const events: EngineEvent[] = [];
  const p = new ClaudeProcess({ identity: 't', shift: 'g-1', sessionId: 'S1', resume: false, cwd: root, settingsFile: '', stateRoot: root, claudeBin: FAKE, env },
    { onEvent: (e) => events.push(e), preToolUse: guard, hostReadyMs });
  opened.push(p);
  const call = async (c: Call) => {
    const from = events.length;
    p.sendUser(`TOOL ${JSON.stringify({ ...c, ms: 1 })}`);
    for (;;) {
      const r = events.slice(from).find((e) => e.kind === 'tool_result');
      if (r?.kind === 'tool_result') return { ran: !r.isError, text: r.preview };
      if (p.exited) throw new Error('exited');
      await new Promise((res) => setTimeout(res, 5));
    }
  };
  return { p, events, call };
}

const tmp = (): string => mkdtempSync(join(tmpdir(), 'guard-'));
const guardOf = (root: string, env: NodeJS.ProcessEnv = {}, gh?: GhRun) => (input: unknown) =>
  preToolUse(input, { env, stateRoot: root, shift: 'g-1', strict: true, gh });

function viaCommand(root: string, c: Call, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_CLI, 'hook', 'PreToolUse', '--strict'],
      { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'cmd-1', ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => resolve(out ? (JSON.parse(out).hookSpecificOutput.permissionDecisionReason ?? '') : ''));
    child.stdin.end(JSON.stringify({ tool_name: c.name, tool_input: c.input, cwd: c.cwd ?? root }));
  });
}

test('the control channel and the command hook give the same answer', async () => {
  const root = tmp(); const repo = join(root, 'main');
  mkdirSync(join(repo, '.worktrees/a'), { recursive: true });
  const env = { COMPANY_REPO: repo };
  const s = open(root, guardOf(root, env));
  const cases: Array<[Call, RegExp | null]> = [
    [bash('echo hi'), null],
    [bash('shutdown now'), /Permission authority refused/],
    [bash('sudo rm -rf ~'), /recursive delete/],
    [bash('echo x | bash -c "mkfs.ext4 /dev/sda1"'), /filesystem format/],
    [bash('git commit -m "fix reboot"', join(repo, '.worktrees/a')), null],
    [bash('git pull', repo), /`git pull`/],
    [bash('echo x > README.md', repo), /Writing to/],
    [{ name: 'Write', input: { file_path: join(repo, 'x.md'), content: '' } }, /`Write` on/],
    [{ name: 'Edit', input: { file_path: join(repo, '.worktrees/a/x.md') } }, null],
    [bash('cd /nowhere-at-all && gh pr merge 5'), /does not exist/],
    [bash('gh api graphql -f query="mutation { mergePullRequest }"'), /cannot be tied to a PR/],
    [bash('[[ -n "$x" ]] && gh pr view 5'), null],
    [{ name: 'Bash', input: {} }, /no command text/],
    [bash(`echo ${'$('.repeat(20_000)}`), /too complex/],
  ];
  for (const [c, want] of cases) {
    const label = JSON.stringify(c).slice(0, 120);
    const host = await s.call(c);
    const reason = await viaCommand(root, c, env);
    if (want) { assert.equal(host.ran, false, label); assert.match(reason, want, label); assert.equal(host.text.replace(/…$/, ''), reason.slice(0, 400), label); }
    else { assert.equal(host.ran, true, label); assert.equal(reason, '', label); }
  }
  const spool = join(root, 'shifts/g-1/spool');
  const lines = readdirSync(spool).flatMap((f) => readFileSync(join(spool, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
  assert.equal(lines.filter((l) => l.event === 'PreToolUse.denied').length, cases.filter(([, w]) => w).length);
  await s.p.stop(500);
});

test('a merge with no review is refused, and an approved one with green CI goes through', async () => {
  const root = tmp(); const sha = 'a'.repeat(40);
  const view = (comments: unknown[]): GhRun => async () => JSON.stringify({ headRefOid: sha, comments, reviews: [], statusCheckRollup: [] });
  const bare = open(root, guardOf(root, {}, view([])));
  const r = await bare.call(bash('gh pr merge 5 --squash'));
  assert.equal(r.ran, false); assert.match(r.text, /no recorded approve/);
  await bare.p.stop(500);
  const ok = open(root, guardOf(root, {}, view([{ body: `reviewed: ${sha}\n**Decision: approve**`, createdAt: '1' }])));
  assert.equal((await ok.call(bash('gh pr merge 5 --squash'))).ran, true);
  await ok.p.stop(500);
});

test('a heavy command goes into the queue by itself, and the worker is told', async () => {
  const root = tmp();
  const out = await guardOf(root)({ tool_name: 'Bash', tool_input: { command: 'docker build .' }, cwd: root });
  assert.equal(out?.hookSpecificOutput.permissionDecision, undefined);
  assert.match(out?.hookSpecificOutput.additionalContext ?? '', /went into the queue/);
  assert.match((out?.hookSpecificOutput.updatedInput as { command: string }).command, /^9>&2 company-run --status-fd 9 --until \d+ --class docker -- docker build \.$/);
});

test('a guard that throws refuses the call: the CLI would let an error answer through', async () => {
  const s = open(tmp(), async () => { throw new Error('boom'); });
  const r = await s.call(bash('echo hi'));
  assert.equal(r.ran, false); assert.match(r.text, /guard failed \(boom\).*Try again; if it repeats, report it/);
  await s.p.stop(500);
});

test('messages wait for the CLI to confirm the guard, and keep their order', async () => {
  const s = open(tmp(), async () => null);
  s.p.sendUser('one'); s.p.sendUser('two');
  const texts = (): string[] => s.events.flatMap((e) => (e.kind === 'result' ? [e.text ?? ''] : []));
  while (texts().length < 2) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(texts(), ['ECHO:one', 'ECHO:two']);
  await s.p.stop(500);
});

test('a CLI that does not take the hook never sees a message, and the shift ends as guard_missing', async () => {
  const root = tmp();
  let code = -1; let ended: () => void = () => {};
  const done = new Promise<void>((r) => { ended = r; });
  const host = new ShiftHost({
    spec: { identity: 't', shift: 'g-2', sessionId: 'S2', resume: false, cwd: root, settingsFile: '', stateRoot: root, claudeBin: FAKE, env: { FAKE_CLAUDE_HOOKS: 'refuse' } },
    lingerMs: 20, onExit: (c) => { code = c; ended(); }, preToolUse: async () => null,
  });
  await host.start();
  (host as unknown as { send: (a: string, b: string, c: string, d: boolean) => unknown }).send('m-1', 'TOOL {"name":"Bash","input":{"command":"shutdown now"}}', 'next', false);
  await done;
  const log = readFileSync(join(root, 'shifts/g-2.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.find((f) => f.t === 'lifecycle' && f.state === 'exited').error, 'guard_missing');
  assert.equal(code, 76);
  assert.ok(!log.some((f) => f.t === 'event' && f.ev.kind === 'tool_use'), 'no tool ran');
  assert.ok(log.some((f) => f.t === 'delivery' && f.msgId === 'm-1' && f.state === 'failed'));
});

test('a guarded call that ran without asking ends the shift; one that failed before the hook does not', async () => {
  const s = open(tmp(), async () => null, { FAKE_CLAUDE_HOOKS: 'skip' });
  assert.equal((await s.call({ name: 'Read', input: {} })).ran, true, 'not a guarded tool');
  assert.equal((await s.call({ ...bash('x'), fail: true })).ran, false);
  assert.equal(s.p.failureReason, null);
  await s.call(bash('echo hi'));
  await s.p.waitExit();
  assert.equal(s.p.failureReason, 'guard_missing');
  assert.throws(() => s.p.sendUser('more'), /guard is missing/);
});

test('shift-host --guard host: no PreToolUse command hook in the settings, and a forbidden command is refused', async () => {
  const root = tmp(); const sock = join(root, 'shifts/g-3.sock');
  const args = join(root, 'args.json');
  writeFileSync(args, JSON.stringify({ identity: 't', shift: 'g-3', 'session-id': 'S3', cwd: root, 'state-dir': root, 'claude-bin': FAKE, guard: 'host', 'linger-ms': '20' }));
  const child = spawn(process.execPath, [join(here, '../src/cli.ts'), '--args-file', args], { stdio: 'ignore' });
  const { createConnection } = await import('node:net');
  const { existsSync } = await import('node:fs');
  while (!existsSync(sock)) await new Promise((r) => setTimeout(r, 20));
  assert.equal(JSON.parse(readFileSync(join(root, 'shifts/g-3/settings.json'), 'utf8')).hooks.PreToolUse, undefined);
  const s = createConnection(sock);
  s.write(JSON.stringify({ t: 'hello', v: 1, client: 'test', logId: null, since: 0 }) + '\n');
  s.write(JSON.stringify({ t: 'send', id: 'c1', msgId: 'm-1', text: 'TOOL {"name":"Bash","input":{"command":"reboot"}}', priority: 'next' }) + '\n');
  let got = '';
  await new Promise<void>((r) => { s.on('data', (d) => { got += d; if (/"kind":"result"/.test(got)) r(); }); });
  s.destroy(); child.kill('SIGTERM');
  assert.match(got, /Permission authority refused this/);
  await new Promise((r) => child.on('exit', r));
});

test('a CLI that never answers the registration ends the shift as guard_missing', async () => {
  const s = open(tmp(), async () => null, { FAKE_CLAUDE_HOOKS: 'silent' }, 100);
  s.p.sendUser('hello');
  await s.p.waitExit();
  assert.equal(s.p.failureReason, 'guard_missing');
  assert.ok(!s.events.some((e) => e.kind === 'user_echo'), 'the line never reached it');
});

test('a stop in the middle of a turn still answers the calls of that turn and of the line behind it', async () => {
  let asked = 0; let first: () => void = () => {};
  const began = new Promise<void>((r) => { first = r; });
  const s = open(tmp(), async () => { asked++; first(); await new Promise((r) => setTimeout(r, 100)); return null; });
  s.p.sendUser(`TOOL ${JSON.stringify({ ...bash('echo a'), ms: 1 })}`);
  s.p.sendUser(`TOOL ${JSON.stringify({ ...bash('echo b'), ms: 1 })}`);
  await began;
  const t = Date.now();
  const stopped = s.p.stop(20_000);
  assert.throws(() => s.p.sendUser('late'), /stopping/);
  await stopped;
  assert.ok(Date.now() - t < 10_000, 'does not wait out the grace');
  assert.equal(asked, 2);
  assert.deepEqual(s.events.flatMap((e) => (e.kind === 'tool_result' ? [e.isError] : [])), [false, false]);
  assert.equal(s.p.exitCode, 0);
});

test('a turn longer than the grace is still stopped', async () => {
  const s = open(tmp(), async () => null);
  s.p.sendUser('THINK 60000');
  while (!s.events.some((e) => e.kind === 'user_echo')) await new Promise((r) => setTimeout(r, 5));
  await s.p.stop(100);
  assert.equal(s.p.exited, true);
});

/** The CPU time this process used since: a loaded machine does not make it longer, as it does the time on the clock (#138). */
const cpuMs = (since: NodeJS.CpuUsage) => { const u = process.cpuUsage(since); return Math.round((u.user + u.system) / 1000); };

for (const strict of [true, false]) test(`a hostile command is refused in moments, and a long ordinary one passes (strict: ${strict})`, async () => {
  const root = tmp();
  const ask = (command: string) => preToolUse({ tool_name: 'Bash', tool_input: { command }, cwd: root }, { env: {}, stateRoot: root, shift: 'g-1', strict });
  for (const c of ['('.repeat(40_000), '('.repeat(20_000), '(( '.repeat(13_000), `gh ${'('.repeat(40_000)}`, 'cd a;'.repeat(8_000), `echo ${'$('.repeat(20_000)}`,
    `${'apply_patch;'.repeat(5_000)}${'\n*** Add File: a'.repeat(4_000)}`, `${'if a; then cd b; fi; '.repeat(40)}tee ${'a '.repeat(50_000)}`, `${'eval apply_patch;'.repeat(3_000)}${'\n*** Add File: a'.repeat(4_000)}`]) {
    const t = process.cpuUsage();
    assert.match((await ask(c))?.hookSpecificOutput.permissionDecisionReason ?? '', /too complex/, c.slice(0, 10));
    assert.ok(cpuMs(t) < 3000, `${c.slice(0, 10)} took ${cpuMs(t)} ms`);
  }
  assert.equal(await ask(`cat > /tmp/x <<'E'\n${'a line $(x) ((y)) "z"\n'.repeat(15_000)}E\ngh pr view 5`), null);
  assert.equal(await ask(`python3 -c "${'print((1, (2)))\n'.repeat(7_000)}"`), null);
  assert.equal(await ask('(echo $((1 + (2 * 3)))); '.repeat(4_000)), null);
  const t = process.cpuUsage();
  assert.equal(await ask(`${'apply_patch;'.repeat(10_000)}\n*** Add File: a`), null);
  assert.equal(await ask(`apply_patch\n*** Add File: a${' '.repeat(100_000)}b`), null);
  assert.equal(await ask('$(case x in a) [[ b ]];; esac) '.repeat(4_000)), null);
  assert.ok(cpuMs(t) < 3000, `took ${cpuMs(t)} ms`);
});

test('a conversation with a finished worker: reading and tell pass, everything else is refused, a new tool included', async () => {
  const root = tmp();
  const ask = async (tool_name: string, tool_input: unknown = {}) => (await preToolUse({ tool_name, tool_input, cwd: root },
    { env: { COMPANY_CHAT_ONLY: '1' }, stateRoot: root, shift: 'g-9', strict: true }))?.hookSpecificOutput.permissionDecisionReason ?? null;
  for (const t of ['Read', 'Grep', 'Glob', 'ToolSearch', 'mcp__company__tell', 'mcp__company__recall']) assert.equal(await ask(t), null, t);
  for (const t of ['Edit', 'Write', 'NotebookEdit', 'Agent', 'Skill', 'mcp__company__status', 'mcp__company__open_team', 'mcp__browser__browser_click', 'SomeNewTool']) {
    assert.match(await ask(t) ?? '', /your task is closed.*`tell`/s, t);
  }
  assert.match(await ask('Bash', { command: 'git status' }) ?? '', /your task is closed/, 'a command, even one that reads');
  for (const command of ["grep -n -i 'merge blocked' /s/work-log.md", 'grep -niE "a|b\\.ts" /s/work-log.md | head -20', "grep -A 3 -m5 -e 'x; rm y > z' '/s/a b.md'", 'grep hook /s/a.md | head -n 5']) {
    assert.equal(await ask('Bash', { command }), null, command);
  }
  for (const command of ['grep x a; rm b', 'grep x a && rm b', 'grep x a\nrm b', 'grep x a > b', 'grep x a | sh', 'grep x a | head -1 | sh', 'grep x a | head -1 > b', 'grep "$(rm b)" a', 'grep "`rm b`" a', 'grep $(rm b) a', 'grep x a & rm b',
    'grep "x\\" a; rm b; echo "y" c', "grep 'x\nrm b' a", 'grep --filter=sh x a', "grep '--filter=sh' x a", 'grep "--pager=sh" x a', 'grep "-"-filter=sh x a', "grep ''--filter=sh x a", 'grep \\--filter=sh x a', 'grep --save-config=b x', 'grep -Q x a', 'grep', 'egrep x a', 'x=1 grep x a', 'cat a']) {
    assert.match(await ask('Bash', { command }) ?? '', /your task is closed/, command);
  }
  assert.match(await ask('Bash', {}) ?? '', /Blocked/);
  assert.equal(await preToolUse({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: root }, { env: {}, stateRoot: root, shift: 'g-9', strict: true }), null);
});

test('shift-host --chat-only: the command hook is asked about every tool, also when the project guards and answers the company tools in the host', async () => {
  const root = tmp(); const sock = join(root, 'shifts/g-4.sock');
  const args = join(root, 'args.json');
  writeFileSync(args, JSON.stringify({ identity: 't', shift: 'g-4', 'session-id': 'S4', cwd: root, 'state-dir': root, 'claude-bin': FAKE, guard: 'host', 'company-mcp': 'host', 'chat-only': true, 'linger-ms': '20' }));
  const child = spawn(process.execPath, [join(here, '../src/cli.ts'), '--args-file', args], { stdio: 'ignore' });
  const { existsSync } = await import('node:fs');
  while (!existsSync(sock)) await new Promise((r) => setTimeout(r, 20));
  const [pre] = JSON.parse(readFileSync(join(root, 'shifts/g-4/settings.json'), 'utf8')).hooks.PreToolUse;
  child.kill('SIGTERM');
  await new Promise((r) => child.on('exit', r));
  assert.equal(pre.matcher, '*');
  assert.equal(JSON.parse(readFileSync(join(root, 'shifts/g-4/mcp.json'), 'utf8')).mcpServers.company, undefined, 'they are in the host');
  assert.match(pre.hooks[0].command, /hook PreToolUse --strict/);
});
