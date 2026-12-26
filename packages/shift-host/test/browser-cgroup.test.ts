// A browser a worker opens stays in the shift's cgroup and ends with it. On a real Chromium and the user's systemd: how Chromium
// leaves its cgroup is its own business and changes between versions. Skipped where one of them is missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const chrome = [...globSync(join(homedir(), '.local/share/agent-company/browser/ms-playwright/chromium-*/chrome-linux*/chrome')),
  '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => existsSync(p));
const systemctl = (...a: string[]) => execFileSync('systemctl', ['--user', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const hasSystemd = () => { try { systemctl('show', '-p', 'Version'); return true; } catch { return false; } };
const skip = !chrome ? 'no Chromium here' : !hasSystemd() ? 'no systemd user manager here' : false;

const until = async (what: string, pred: () => boolean, ms = 30_000): Promise<void> => {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > ms) throw new Error(`timeout: ${what}`); await new Promise((r) => setTimeout(r, 100)); }
};
const read = (p: string) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const pidsWith = (text: string) => readdirSync('/proc').filter((p) => /^\d+$/.test(p) && read(`/proc/${p}/cmdline`).includes(text));

test('a browser a worker opens is in the cgroup of its shift, and is gone when the shift stops', { skip, timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-cgroup-'));
  const profile = join(root, 'profile'), claude = join(root, 'claude'), unit = `hive-test-${process.pid}-${Date.now()}.service`;
  mkdirSync(profile);
  // Detached from the worker's session, as a script that leaves its browser behind.
  writeFileSync(claude, `#!/bin/sh
setsid '${chrome}' --headless=new --no-sandbox --remote-debugging-port=0 --user-data-dir='${profile}' about:blank >/dev/null 2>&1 </dev/null &
exec '${process.execPath}' '${join(here, '../../adapter/test/fixtures/fake-claude.mjs')}' "$@"
`);
  chmodSync(claude, 0o755);
  try {
    execFileSync('systemd-run', ['--user', '--quiet', '--collect', `--unit=${unit}`, '-p', 'KillMode=mixed', '-p', 'TimeoutStopSec=20', '--',
      process.execPath, '--experimental-strip-types', join(here, '../src/cli.ts'), '--identity', 't', '--shift', 't-1', '--session-id', 'S-t-1', '--cwd', root, '--state-dir', join(root, 'state'), '--claude-bin', claude]);
    await until('the browser is up', () => existsSync(join(profile, 'DevToolsActivePort')));
    await new Promise((r) => setTimeout(r, 2000)); // it asks for its scope around then, and nothing says when it did not
    const pids = pidsWith(profile);
    assert.ok(pids.length > 1);
    assert.deepEqual(pids.map((p) => read(`/proc/${p}/cgroup`).trim()).filter((g) => g && !g.endsWith(`/${unit}`)), []);
    systemctl('stop', unit);
    await until('the browser is gone', () => pidsWith(profile).length === 0, 10_000);
  } finally {
    try { systemctl('stop', unit); } catch { /* stopped and collected */ }
    for (const p of pidsWith(profile)) try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
