import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextCron, wakeFromTool } from '../src/index.ts';

test('nextCron: the next local minute a five-field cron matches; anything else is null', () => {
  const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();
  const from = at(2026, 11, 12, 10, 30);
  assert.equal(nextCron('0 9 * * *', from), at(2026, 11, 13, 9, 0), 'a passed hour is tomorrow');
  assert.equal(nextCron('45 10 * * *', from), at(2026, 11, 12, 10, 45));
  assert.equal(nextCron('*/15 * * * *', from), at(2026, 11, 12, 10, 45));
  assert.equal(nextCron('0 6-9 12 11 *', from), null, 'nothing left in the next two weeks');
  assert.equal(nextCron('0 6 * * 1', from), at(2026, 11, 16, 6, 0), 'the next Monday');
  assert.equal(nextCron('@daily', from), null);
  assert.equal(nextCron('61 * * * *', from), null);
});

test('wakeFromTool: ScheduleWakeup and CronCreate become a wake; ending a loop and other tools pass', () => {
  const now = Date.UTC(2026, 10, 12, 6, 0);
  const s = wakeFromTool({ tool_name: 'ScheduleWakeup', tool_input: { delaySeconds: 600, reason: 'לבדוק את ה-CI', prompt: 'check' }, tool_use_id: 'tu1' }, now)!;
  assert.equal(s.wake!.at, now + 600_000);
  assert.equal(s.wake!.reason, 'לבדוק את ה-CI');
  assert.equal(s.wake!.tool_use_id, 'tu1');
  assert.match(s.reason, /hq recorded it as a wake at 2026-11-12T06:10Z \(in 10 minutes\)/);
  assert.match(s.reason, /`wake_at`/);
  const c = wakeFromTool({ tool_name: 'CronCreate', tool_input: { cron: '0 9 * * *', prompt: 'להריץ בדיקות', recurring: true } }, now)!;
  assert.ok(c.wake!.at > now);
  assert.match(c.reason, /Only the next run of this cron is kept/);
  const bad = wakeFromTool({ tool_name: 'CronCreate', tool_input: { cron: 'every day' } }, now)!;
  assert.equal(bad.wake, null);
  assert.match(bad.reason, /Not scheduled.*`wake_at`/);
  assert.equal(wakeFromTool({ tool_name: 'ScheduleWakeup', tool_input: { stop: true } }, now), null);
  assert.equal(wakeFromTool({ tool_name: 'Monitor', tool_input: {} }, now), null);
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

test('CLI: a worker\'s ScheduleWakeup is denied and spooled as a wake for hq; outside a shift it runs', async () => {
  const state = mkdtempSync(join(tmpdir(), 'wake-test-'));
  const call = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'ScheduleWakeup', tool_use_id: 'tu9', tool_input: { delaySeconds: 1200, reason: 'להריץ בדיקות' } });
  const r = await runCli(call, { COMPANY_STATE_DIR: state, COMPANY_SHIFT: 'ron-2', COMPANY_IDENTITY: 'ron', HOME: tmpdir() });
  const out = JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /hq recorded it as a wake/);
  const spool = join(state, 'shifts', 'ron-2', 'spool');
  const lines = readdirSync(spool).flatMap((f) => readFileSync(join(spool, f), 'utf8').split('\n').filter(Boolean)).map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'PreToolUse.wake');
  assert.equal(lines[0].payload.reason, 'להריץ בדיקות');
  assert.equal(lines[0].payload.tool_use_id, 'tu9');
  const free = await runCli(call, { COMPANY_STATE_DIR: state, HOME: tmpdir() });
  assert.equal(free.stdout, '', 'not a shift: the session keeps its timer');
});
