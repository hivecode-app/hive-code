#!/usr/bin/env node
// The token file a `claude` run outside hq's own launcher goes on (task 2470): the shift's account
// (COMPANY_OAUTH_TOKEN_FILE, adapter spec.ts buildEnv), else the account hq chooses (POST /api/accounts/choose), as for
// a new shift. Never ~/.claude. Used by bin/claude and scripts/canary.mjs. As a command: prints the path, or exits 1.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function accountTokenFile(env = process.env) {
  if (env.COMPANY_OAUTH_TOKEN_FILE) return env.COMPANY_OAUTH_TOKEN_FILE;
  const st = env.COMPANY_STATE_DIR || join(homedir(), '.local/state/agent-company');
  let port = 7420;
  try { port = JSON.parse(readFileSync(join(st, 'hq.config.json'), 'utf8')).port || port; } catch { /* the default */ }
  let key;
  try { key = readFileSync(join(st, 'api-token'), 'utf8').trim(); }
  catch { throw new Error(`no COMPANY_OAUTH_TOKEN_FILE (not a Claude shift), and no hq on this machine (${st}/api-token)`); }
  const r = await fetch(`http://127.0.0.1:${port}/api/accounts/choose`, {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000),
  }).catch((e) => { throw new Error(`hq at 127.0.0.1:${port}: ${e.message}`); });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || !b.token_file) throw new Error(`hq chose no account: ${b.error ?? r.status}`);
  return b.token_file;
}

/** The token itself, for a run that passes it (CLAUDE_CODE_OAUTH_TOKEN). */
export async function accountToken(env = process.env) {
  const f = await accountTokenFile(env);
  const t = readFileSync(f, 'utf8').trim();
  if (!t) throw new Error(`the account token at ${f} is empty`);
  return t;
}

/**
 * For scripts/canary.mjs, which checks a CLI binary before hq runs on it: the account's token when there is one, and
 * otherwise nothing, with why, so it runs on the CLI's own login as before. A new install has no hq yet (install.sh runs
 * the canary at step 4, hq comes up at step 7), and `company update` runs it against the hq still running, which may
 * have no /api/accounts/choose. Only there: bin/claude never falls back.
 */
export async function accountTokenIfAny(env = process.env) {
  try { return { token: await accountToken(env), why: null }; } catch (e) { return { token: undefined, why: e.message }; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  accountTokenFile().then((f) => console.log(f), (e) => { console.error(e.message); process.exit(1); });
}
