#!/usr/bin/env node
// Local owner commands. The admin token stays on this machine and is never printed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { renderUnicodeCompact } from 'uqr';

async function sync(base, token) {
  // A round fetches from GitHub and runs the contract check.
  const res = await fetch(`${base}/api/company/sync`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(180_000) });
  const v = await res.json();
  if (!res.ok) { console.error(`Company: not synced. ${v.error ?? res.status}`); return 1; }
  const at = (v.head ?? '').slice(0, 9);
  const line = { advanced: `moved to ${at}, checked and loaded`, current: `already up to date at ${at}, checked and loaded`,
    none: `nothing to sync (${v.reason})`, blocked: `stays at ${at}: ${v.reason}`, invalid: `at ${at}, but company check failed:\n${v.reason}` }[v.state] ?? v.state;
  console.log(`Company: ${line}`);
  if (v.restart) console.log('org.yaml changed values hq reads only at start: systemctl --user restart agent-company-hq');
  return v.state === 'blocked' || v.state === 'invalid' ? 1 : 0;
}

const state = process.env.AGENT_COMPANY_STATE || join(homedir(), '.local/state/agent-company');
try {
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(join(state, 'hq.config.json'), 'utf8')); } catch { /* defaults */ }
  const token = readFileSync(join(state, 'api-token'), 'utf8').trim();
  const base = `http://127.0.0.1:${cfg.port || 7420}`;
  const pair = process.argv[2] === 'pair';
  if (process.argv[2] === 'sync') process.exit(await sync(base, token));
  const res = await fetch(`${base}${pair ? '/api/devices/pair' : '/api/setup'}`, {
    method: pair ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error('server unavailable');
  const v = await res.json();
  if (pair) {
    console.log(v.code);
    if (v.link) { console.log(renderUnicodeCompact(v.link, { border: 2 })); console.log(v.link); }
    console.log(`Expires: ${new Date(v.expires_at).toISOString()}`);
  } else {
    console.log('Server: connected');
    console.log(`Setup: ${v.pending ? v.started ? 'continue in the manager conversation' : 'open the app to begin' : 'complete'}`);
  }
} catch {
  console.error('The company server is unavailable. Start it and run company status again.');
  process.exitCode = 1;
}
