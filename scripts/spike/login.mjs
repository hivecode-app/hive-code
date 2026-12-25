#!/usr/bin/env node
// Spike: which login the SDK path uses. usage: node scripts/spike/login.mjs
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildSettings } from '../../packages/adapter/src/index.ts';
import { SdkProcess } from '../../packages/adapter/src/sdk-process.ts';

for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete process.env[k];
const lab = mkdtempSync(join(tmpdir(), 'spike-login-')); mkdirSync(join(lab, 'empty'));
const settingsFile = join(lab, 's.json'); writeFileSync(settingsFile, JSON.stringify(buildSettings({ hookCommand: 'true', preToolUseInProcess: true })));
for (const [name, extra] of [['CLI login', {}], ['empty configDir', { configDir: join(lab, 'empty') }], ['bad oauthToken', { oauthToken: 'sk-ant-oat01-invalid' }]]) {
  let src, done; const res = new Promise((r) => { done = r; });
  const p = new SdkProcess({ identity: 'x', shift: 'x', sessionId: randomUUID(), resume: false, cwd: lab, settingsFile, stateRoot: lab, model: 'haiku', ...extra },
    { onRaw: (m) => { if (m.subtype === 'init') src = m.apiKeySource; if (m.type === 'result') done(m); }, onExit: () => done({ result: 'exited' }) }, { mcp: {}, preToolUse: async () => ({}) });
  p.sendUser('Reply OK');
  const r = await res; console.log(`${name}: apiKeySource=${src} is_error=${r.is_error} "${r.result}"`);
  await p.stop(2000);
}
