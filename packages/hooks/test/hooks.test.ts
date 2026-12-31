import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDITIONAL_CONTEXT_CAP, PRIME_BUDGETS } from '@company/shared';
import type { PrimeFile, SpoolLine } from '@company/shared';
import {
  appendSpool, buildAdditionalContext, spoolDir, spoolHour, truncate, writePrimeFile, TRUNCATION_MARK,
} from '../src/index.ts';

const CLI = new URL('../src/cli.ts', import.meta.url).pathname;

interface Run { code: number | null; stdout: string; stderr: string }

function runCli(args: string[], stdin: string, env: Record<string, string>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

/** Wall-clock of a bare node on a tiny .ts file: the spawn + type-strip floor the hook pays too. */
function tmpState(): string { return mkdtempSync(join(tmpdir(), 'hooks-test-')); }

function spoolLines(root: string, shift: string): SpoolLine[] {
  const dir = spoolDir(root, shift);
  return readdirSync(dir).flatMap((f) =>
    readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as SpoolLine));
}

const prime = (over: Partial<PrimeFile> = {}): PrimeFile => ({
  v: 1, shift: 'yoav-3', identity: 'yoav', updatedAt: '2026-10-20T10:00:00.000Z', ...over,
});

test('spoolHour and appendSpool layout', () => {
  assert.equal(spoolHour('2026-10-20T14:03:00.000Z'), '2026102014');
  const root = tmpState();
  const f = appendSpool(root, 'yoav-3', { ts: '2026-10-20T14:03:00.000Z', event: 'Stop', pid: 1, payload: {} });
  assert.equal(f, `${root}/shifts/yoav-3/spool/2026102014.ndjson`);
  assert.equal(spoolLines(root, 'yoav-3').length, 1);
});

test('10 concurrent CLI invocations produce 10 valid lines', async () => {
  const root = tmpState();
  const env = { COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'yoav-3' };
  const runs = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    runCli(['hook', 'PostToolUse'], JSON.stringify({ hook_event_name: 'PostToolUse', i, pad: 'x'.repeat(5000) }), env)));
  for (const r of runs) assert.equal(r.code, 0);
  const lines = spoolLines(root, 'yoav-3');
  assert.equal(lines.length, 10);
  assert.deepEqual(lines.map((l) => (l.payload as { i: number }).i).sort((a, b) => a - b), [...Array(10).keys()]);
  for (const l of lines) assert.equal(l.event, 'PostToolUse');
});

test('invalid stdin spools {raw}; missing shift goes to _unknown', async () => {
  const root = tmpState();
  const r = await runCli(['Stop'], 'not json{', { COMPANY_STATE_DIR: root });
  assert.equal(r.code, 0);
  const [line] = spoolLines(root, '_unknown');
  assert.deepEqual(line!.payload, { raw: 'not json{' });
  assert.equal(line!.event, 'Stop');
});

test('exit code 0 even when the state dir is unwritable', async () => {
  const r = await runCli(['hook', 'SessionStart'], '{}', { COMPANY_STATE_DIR: '/proc/nope/state', COMPANY_SHIFT: 's' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});

test('SessionStart prints hookSpecificOutput from prime.json', async () => {
  const root = tmpState();
  writePrimeFile(root, 'yoav-3', prime({ handoff: 'עבדתי על X', inbox: 'm-1 מדנה', language: '(תזכורת: התשובה לרן בעברית.)' }));
  const r = await runCli(['hook', 'SessionStart'],
    JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact' }),
    { COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'yoav-3' });
  assert.equal(r.code, 0);
  const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /source: compact/);
  // After a compact his language is the line right under the header, before the English summary sections.
  assert.equal(ctx.split('\n\n')[1], '(תזכורת: התשובה לרן בעברית.)');
  assert.match(ctx, /עבדתי על X/);
  assert.ok(ctx.indexOf('## Handoff from the previous shift') < ctx.indexOf('## Unhandled messages'));
  assert.equal(spoolLines(root, 'yoav-3').length, 1);
});

test('SessionStart without prime.json prints nothing but still spools', async () => {
  const root = tmpState();
  const r = await runCli(['hook', 'SessionStart'], '{"source":"startup"}', { COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'x-1' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(spoolLines(root, 'x-1').length, 1);
});

test('sections are truncated to their budgets at line boundaries', () => {
  const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${'y'.repeat(20)}`).join('\n');
  const ctx = buildAdditionalContext(prime({ handoff: long, directives: long, pointers: 'recall dir-0142' }), 'startup');
  const handoff = ctx.split('## Handoff from the previous shift\n')[1]!.split('\n\n## ')[0]!;
  assert.ok(handoff.length <= PRIME_BUDGETS.handoff, `handoff ${handoff.length}`);
  assert.ok(handoff.endsWith(TRUNCATION_MARK));
  assert.match(handoff.split('\n').at(-2)!, /^line \d+ y{20}$/); // whole line kept before the mark
  const directives = ctx.split('## New directives\n')[1]!.split('\n\n## ')[0]!;
  assert.ok(directives.length <= PRIME_BUDGETS.directives);
  assert.match(ctx, /## Pointers\nrecall dir-0142$/);
});

test('total is hard-capped at ADDITIONAL_CONTEXT_CAP, cut from the end', () => {
  const big = 'z'.repeat(5000);
  const ctx = buildAdditionalContext(prime({
    handoff: big, directives: big, memoryIndex: big, inbox: big, pointers: big,
  }), 'resume');
  assert.ok(ctx.length <= ADDITIONAL_CONTEXT_CAP, `len ${ctx.length}`);
  assert.ok(ctx.startsWith('# Shift context'));
  assert.ok(ctx.endsWith(TRUNCATION_MARK));
  assert.equal(truncate('short', 100), 'short');
});

// A hook runs on every tool call, so the CLI must stay a cheap spool write: no network, no heavy imports. This was a
// wall-clock budget against a bare node, and on a loaded box it failed with nothing heavier in it (task 2292: load 28,
// bare node 1.3s, PreToolUse 2.4s, SessionStart 2.9s). What makes a hook slow is what it loads, so that is what is checked:
// every module either hook loads, recorded by a resolve hook, against what it is allowed to load. A hang is cli.ts's 3s
// guard, a separate concern.
const NETWORK = new Set(['net', 'http', 'https', 'http2', 'tls', 'dns', 'dgram', 'undici', 'inspector', 'worker_threads']);
/** The third-party packages a hook may load: yaml, for the company's org.yaml through @company/shared. */
const HOOK_PACKAGES = new Set(['yaml']);
const RECORD = `import { registerHooks } from 'node:module';
import { appendFileSync } from 'node:fs';
registerHooks({ resolve(spec, ctx, next) { const r = next(spec, ctx); appendFileSync(process.env.HOOK_LOADS, r.url + '\\n'); return r; } });
`;

function runCliRecorded(root: string, args: string[], stdin: string, env: Record<string, string>): Promise<{ run: Run; loads: string[] }> {
  const rec = join(root, 'record.mjs');
  writeFileSync(rec, RECORD);
  const out = join(root, `loads-${args.join('-')}.txt`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', rec, CLI, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), HOOK_LOADS: out, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ run: { code, stdout, stderr },
      loads: [...new Set(readFileSync(out, 'utf8').split('\n').filter(Boolean))] }));
    child.stdin.end(stdin);
  });
}

/** What of `loads` a hook should not load: a network module, a package outside HOOK_PACKAGES, or a file outside hooks and shared. */
function heavyLoads(loads: string[]): string[] {
  const src = (pkg: string) => new URL(`../../${pkg}/src/`, import.meta.url).href;
  return loads.filter((u) => {
    if (u.startsWith('node:')) return NETWORK.has(u.slice(5).split('/')[0]!);
    const pkg = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(u)?.[1];
    if (pkg) return !HOOK_PACKAGES.has(pkg);
    return !u.startsWith(src('hooks')) && !u.startsWith(src('shared'));
  });
}

test('heavyLoads: a network module, another package or a file elsewhere is heavy', () => {
  const here = (p: string) => new URL(`../../${p}`, import.meta.url).href;
  assert.deepEqual(heavyLoads(['node:fs', 'node:child_process', here('hooks/src/cli.ts'), here('shared/src/index.ts'),
    'file:///x/node_modules/yaml/dist/index.js']), []);
  assert.deepEqual(heavyLoads(['node:https', 'node:net', 'node:dns/promises', 'file:///x/node_modules/@aws-sdk/client-s3/index.js',
    'file:///x/node_modules/undici/index.js', here('hq/src/store.ts')]),
  ['node:https', 'node:net', 'node:dns/promises', 'file:///x/node_modules/@aws-sdk/client-s3/index.js',
    'file:///x/node_modules/undici/index.js', here('hq/src/store.ts')]);
});

test('CLI stays a cheap spool write: no network and nothing heavy loads', async () => {
  const root = tmpState();
  const env = { COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'lat-1' };
  writePrimeFile(root, 'lat-1', prime({ handoff: 'h'.repeat(3000) }));
  for (const [args, stdin] of [[['hook', 'PreToolUse'], '{"tool_name":"Bash"}'], [['hook', 'SessionStart'], '{"source":"startup"}']] as const) {
    const { run, loads } = await runCliRecorded(root, [...args], stdin, env);
    assert.equal(run.code, 0, run.stderr);
    assert.ok(loads.some((u) => u.endsWith('/hooks/src/cli.ts')), `the recorder saw the CLI load (${loads.length})`);
    assert.deepEqual(heavyLoads(loads), [], `${args[1]} loads what a hook should not`);
  }
  assert.ok(spoolLines(root, 'lat-1').some((l) => l.event === 'SessionStart'), 'it still spools');
});

test('Stop: an English reply is not blocked, only spooled (owner, 07/11: the block made duplicate replies)', async () => {
  const root = tmpState();
  const env = { COMPANY_STATE_DIR: root, COMPANY_SHIFT: 'dana-1' };
  const english = 'I merged the pull request and the deploy finished without any problems.';
  const r = await runCli(['hook', 'Stop'], JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: english }), env);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.ok(spoolLines(root, 'dana-1').every((l) => l.event === 'Stop'));
});

const refusal = (r: Run): string | undefined =>
  r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput.permissionDecisionReason : undefined;

test('--strict: a call the guard cannot read is refused; without it, it passes as before', async () => {
  const env = { COMPANY_STATE_DIR: tmpState(), COMPANY_SHIFT: 'cx-1' };
  const unreadable = ['not json{', '', '[]', '{"tool_input":{"command":"ls"}}', '{"tool_name":"Bash","tool_input":{"cmd":"ls"}}', '{"tool_name":"Bash","tool_input":null}',
    '{"tool_name":"apply_patch","tool_input":{"command":"*** Some Future Header: x"}}'];
  for (const input of unreadable) {
    const r = await runCli(['hook', 'PreToolUse', '--strict'], input, env);
    assert.equal(r.code, 0);
    assert.match(refusal(r) ?? '', /could not check this call/, input);
    assert.equal((await runCli(['hook', 'PreToolUse'], input, env)).stdout, '', input);
  }
  for (const input of [{ tool_name: 'Bash', tool_input: { command: 'echo hi' } }, { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' }, cwd: '/tmp' }]) {
    assert.equal((await runCli(['hook', 'PreToolUse', '--strict'], JSON.stringify(input), env)).stdout, '');
  }
  assert.match(refusal(await runCli(['hook', 'PreToolUse', '--strict'], JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'shutdown now' } }), env)) ?? '', /Permission authority refused this/);
  // The git classes on both engines: Claude and Codex run this same hook command.
  for (const [command, why] of [['git branch -D x', /hq cleans up/], ['git worktree remove x', /Leave the worktree/], ['git push origin main', /pull request/]] as const) {
    for (const flag of [[], ['--strict']]) {
      assert.match(refusal(await runCli(['hook', 'PreToolUse', ...flag], JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: '/tmp' }), env)) ?? '', why, command);
    }
  }
});

test('--strict: an error inside a check refuses, and so does a hook that does not finish', async () => {
  const env = { COMPANY_STATE_DIR: tmpState(), COMPANY_SHIFT: 'cx-1' };
  // Deep enough nesting overflows the lexer's stack: a real error inside the checks.
  const deep = JSON.stringify({ tool_name: 'Bash', tool_input: { command: '$("'.repeat(20000) } });
  assert.match(refusal(await runCli(['hook', 'PreToolUse', '--strict'], deep, env)) ?? '', /an internal error/);
  assert.equal((await runCli(['hook', 'PreToolUse'], deep, env)).stdout, '');
  const stuck = await new Promise<Run>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'hook', 'PreToolUse', '--strict'], { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr: '', ms: 0 })); // stdin stays open
  });
  assert.match(refusal(stuck) ?? '', /did not finish in time/);
});
