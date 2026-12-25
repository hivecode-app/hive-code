#!/usr/bin/env node
// `company account-token <account> <file> [--estimate-from-mtime]` (#398): the token an account's shifts run on, on every
// machine, into hq (PUT /api/accounts/<account>/token). hq checks that it is that account's (one tiny run, its weekly
// reset) and keeps it under state/accounts/<account>/oauth-token. The token is never printed.
//   <file>                  a `claude setup-token` token; its expiry is a year from now
//   --estimate-from-mtime   a token from before: its expiry is estimated as the file's mtime + a year
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const [name, file, ...rest] = process.argv.slice(2);
if (!name || !file || rest.some((a) => a !== '--estimate-from-mtime')) {
  console.error('שימוש: company account-token <חשבון> <קובץ טוקן> [--estimate-from-mtime]');
  process.exit(2);
}
const state = process.env.AGENT_COMPANY_STATE || join(homedir(), '.local/state/agent-company');
let cfg = {};
try { cfg = JSON.parse(readFileSync(join(state, 'hq.config.json'), 'utf8')); } catch { /* defaults */ }
const api = readFileSync(join(state, 'api-token'), 'utf8').trim();
const body = { token: readFileSync(file, 'utf8').trim() };
if (rest.includes('--estimate-from-mtime')) Object.assign(body, { expires_at: statSync(file).mtimeMs + 365 * 24 * 3600_000, estimated: true });
const res = await fetch(`http://127.0.0.1:${cfg.port || 7420}/api/accounts/${encodeURIComponent(name)}/token`, {
  method: 'PUT', headers: { authorization: `Bearer ${api}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  // Above the longest hq may take: a quota read (90 s), then a run on the token (120 s).
  signal: AbortSignal.timeout(300_000),
});
const out = await res.json().catch(() => ({}));
if (!res.ok) { console.error(`הטוקן לא נכנס: ${out.error ?? res.status}`); process.exit(1); }
const a = out.account ?? {};
console.log(`הטוקן של ${a.label ?? name} נכנס. מצב: ${a.health}. תפוגה: ${a.token?.expires_at ? new Date(a.token.expires_at).toISOString().slice(0, 10) : '?'}${a.token?.estimated ? ' (הערכה)' : ''}.`);
