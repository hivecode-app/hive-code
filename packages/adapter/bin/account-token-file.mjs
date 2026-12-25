#!/usr/bin/env node
// The token file a `claude` run outside hq's own launcher goes on (task 2470): the shift's account
// (COMPANY_OAUTH_TOKEN_FILE, adapter spec.ts buildEnv), else the account hq chooses (POST /api/accounts/choose), as for
// a new shift. Used by bin/claude and scripts/canary.mjs. As a command: prints the path, or `login:<config dir>`
// (`login:default`: ~/.claude) for an account that never had a token, or exits 1.
// A service that runs claude itself: chooseAccount, then reportRefused when Claude refuses the run (invariants 19, 20).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function accountTokenFile(env = process.env) {
  if (env.COMPANY_OAUTH_TOKEN_FILE) return env.COMPANY_OAUTH_TOKEN_FILE;
  const c = await chooseAccount(env);
  if (!c.token_file) throw new Error(`the account hq chose (${c.name}) has no token, it runs on its login`);
  return c.token_file;
}

/**
 * hq on this machine: its port, and the key to call it with. COMPANY_HQ_KEY_FILE first: a service holds the accounts key
 * (`hq accounts-key`), which opens choose and refused only (invariant 19). api-token, which opens everything, only without it.
 */
function hqOf(env) {
  const st = env.COMPANY_STATE_DIR || join(homedir(), '.local/state/agent-company');
  let port = 7420;
  try { port = JSON.parse(readFileSync(join(st, 'hq.config.json'), 'utf8')).port || port; } catch { /* the default */ }
  const file = env.COMPANY_HQ_KEY_FILE || join(st, 'api-token');
  let key;
  try { key = readFileSync(file, 'utf8').trim(); }
  catch { throw new Error(`no COMPANY_OAUTH_TOKEN_FILE (not a Claude shift), and no hq on this machine (no key at ${file})`); }
  return { port, key };
}

async function hqPost(env, path, body, timeoutMs = 10_000) {
  const { port, key } = hqOf(env);
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
  }).catch((e) => { throw new Error(`hq at 127.0.0.1:${port}: ${e.message}`); });
  return { r, b: await r.json().catch(() => ({})) };
}

/**
 * The account hq chooses for a run outside a shift, as for a new shift: { name, token_file }. One that never had a token
 * runs on its login: { name, token_file: null, login: true, config_dir } (config_dir null: ~/.claude). skip: accounts this run was
 * just refused on; hq leaves them out of this choice while another is open, and gives one of them back when none is (invariant 21).
 */
export async function chooseAccount(env = process.env, { skip } = {}) {
  const { r, b } = await hqPost(env, '/api/accounts/choose', skip?.length ? { skip } : undefined);
  if (!r.ok || !(b.token_file || b.login)) throw new Error(`hq chose no account: ${b.error ?? r.status}`);
  return b;
}

/**
 * Claude refused a run on the account chooseAccount gave (invariant 20): why 'rate_limit' (until: the reset it named, s or
 * ms) or 'auth' (a 401). hq checks it with one run on the token, and once that confirms, the next choose skips it.
 */
export async function reportRefused(name, why, until, env = process.env) {
  // hq checks the token with one run before it answers (up to two minutes).
  const { r, b } = await hqPost(env, `/api/accounts/${encodeURIComponent(name)}/refused`, { why, ...(until != null ? { until } : {}) }, 150_000);
  if (!r.ok) throw new Error(`hq did not take the report: ${b.error ?? r.status}`);
  return b;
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
  const own = process.env.COMPANY_OAUTH_TOKEN_FILE;
  (own ? Promise.resolve({ token_file: own }) : chooseAccount()).then((c) => console.log(c.token_file ?? `login:${c.config_dir ?? 'default'}`), (e) => { console.error(e.message); process.exit(1); });
}
