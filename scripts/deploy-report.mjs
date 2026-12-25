#!/usr/bin/env node
// After a verified deploy, tells hq which merged PRs (and hq tasks) are now in production, so "מה לבדוק"
// (#108) drops what waited for a deploy: POST /api/deploys. Run by scripts/deploy.sh; never fails the deploy.
//
// A PR counts as deployed only when every part it touches is live at or after it: packages/app → the app
// release, deploy/caddy → Caddy, docs/research → nothing to deploy, anything else → hq. So an app-only PR
// stays waiting through an `hq` deploy. The live sha of each part:
//   hq    <state>/deploy/hq.sha               app   /var/www/hq-app/current/.deployed-sha
//   caddy <state>/deploy/caddy.sha
// The task of a PR is its branch, company-t<id> (hq names every task branch so), from one `gh pr list`.
//
// Where it goes: with a token (HQ_TOKEN, or <state>/api-token, as on hq's own server) POST HQ_URL/api/deploys, as
// always. Without one, POST /v1/deploys on <state>/hq.sock: on a node (ci-host, ci-host2) that is hq's own socket, forwarded
// by hq over ssh (nodes.ts), so a deploy there reports with nothing copied to it (task 3515).
//
//   node scripts/deploy-report.mjs <target> <sha>
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT = 'agent-company';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOOKBACK = 100;

/** Which deployed parts a changed path needs: hq | app | caddy, or none (docs). */
export function partOf(path) {
  if (path.startsWith('packages/app/')) return 'app';
  if (path.startsWith('deploy/caddy/')) return 'caddy';
  if (/^(docs|research|spikes)\//.test(path) || /^[^/]+\.md$/.test(path)) return null;
  return 'hq';
}

/** `subject (#12)` → "12" (a squash merge); else null. */
export function prOf(subject) {
  const m = /\(#(\d+)\)\s*$/.exec(subject);
  return m ? m[1] : null;
}

/**
 * The PRs among `commits` (newest first: {sha, subject, files}) that are fully live. `live(part, sha)` says
 * whether that part runs a version that contains the commit.
 */
export function deployedPrs(commits, live) {
  const out = [];
  for (const c of commits) {
    const pr = prOf(c.subject);
    if (!pr) continue;
    const parts = [...new Set(c.files.map(partOf).filter(Boolean))];
    if (parts.every((p) => live(p, c.sha))) out.push(pr);
  }
  return out;
}

/** company-t<id> branches → hq task ids, for the PRs given. */
export function tasksOf(prs, merged) {
  const want = new Set(prs);
  return merged.filter((p) => want.has(String(p.number))).map((p) => /^company-t(\d+)$/.exec(p.headRefName)?.[1])
    .filter(Boolean).map(Number);
}

/**
 * Where the report goes: the token API when there is a token (HQ_URL with it, too), else hq.sock when it is there.
 * `{url, token}` | `{socket}` | null (neither: nothing to send through).
 */
export function hqTarget(env, state, exists = existsSync, read) {
  const token = env.HQ_TOKEN || read(join(state, 'api-token'));
  if (token) return { url: env.HQ_URL || 'http://127.0.0.1:7420', token };
  const socket = join(state, 'hq.sock');
  return exists(socket) ? { socket } : null;
}

/** POST the report; resolves to hq's {status, text}. */
export function send(target, report) {
  const body = JSON.stringify(report);
  if (target.url) {
    return fetch(`${target.url}/api/deploys`, {
      method: 'POST', headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
      body, signal: AbortSignal.timeout(15_000),
    }).then(async (res) => ({ status: res.status, text: await res.text() }));
  }
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: target.socket, path: '/v1/deploys', method: 'POST', timeout: 15_000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

async function main() {
  const [target, sha] = process.argv.slice(2);
  if (!target || !sha) { console.error('usage: deploy-report.mjs <target> <sha>'); process.exit(2); }
  const state = process.env.AGENT_COMPANY_STATE ?? join(homedir(), '.local', 'state', 'agent-company');
  const read = (f) => { try { return readFileSync(f, 'utf8').trim() || null; } catch { return null; } };
  const liveSha = {
    hq: read(join(state, 'deploy', 'hq.sha')),
    app: read('/var/www/hq-app/current/.deployed-sha'),
    caddy: read(join(state, 'deploy', 'caddy.sha')),
  };
  const contains = (tip, c) => { try { git('merge-base', '--is-ancestor', c, tip); return true; } catch { return false; } };
  const commits = git('log', `-n${LOOKBACK}`, '--format=%H%x09%s', sha).split('\n').filter(Boolean).map((l) => {
    const [h, ...s] = l.split('\t');
    return { sha: h, subject: s.join('\t'), files: git('diff-tree', '--no-commit-id', '--name-only', '-r', h).split('\n').filter(Boolean) };
  });
  const prs = deployedPrs(commits, (part, c) => !!liveSha[part] && contains(liveSha[part], c));
  let tasks = [];
  try {
    // The GitHub repo is the one this checkout's origin points at (gh reads it from the git remote).
    const merged = JSON.parse(execFileSync('gh', ['pr', 'list', '--state', 'merged', '--limit', String(LOOKBACK),
      '--json', 'number,headRefName'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }));
    tasks = tasksOf(prs, merged);
  } catch { /* gh missing or offline: PR numbers alone still match tasks that gave theirs */ }
  const to = hqTarget(process.env, state, existsSync, read);
  if (!to) throw new Error(`אין טוקן (HQ_TOKEN, ${join(state, 'api-token')}) ואין ${join(state, 'hq.sock')}`);
  const res = await send(to, { project: PROJECT, sha, target, prs, tasks });
  if (res.status < 200 || res.status >= 300) throw new Error(`hq ${res.status}: ${res.text.slice(0, 300)}`);
  const { deploy } = JSON.parse(res.text);
  console.log(deploy.cleared.length ? `ירדו מ"מה לבדוק": ${deploy.cleared.map((t) => `t${t}`).join(', ')}` : 'אין משימות שחיכו לפריסה הזו');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`הדיווח ל-hq נכשל: ${e.message}`); process.exit(1); });
}
