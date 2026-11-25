#!/usr/bin/env node
// `docker` / `docker-compose` under company-run (task 2588): adds the lease's labels to what starts a container, and runs the
// real one from the rest of the PATH. The rules are in docker-labels.ts; packages/mcp-company/shim/ holds the two names.
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUN_ENV, composeLabels, dockerHead, labelsOf, overrideOf, plan, servicesArgv, withOverride } from './docker-labels.ts';

const real = (d: string) => { try { return realpathSync(d); } catch { return resolve(d); } };
// The real docker is the one after this shim on the PATH. The shim's own dir is known by where this file is, not only by the
// environment: a PATH that kept the dir without COMPANY_RUN_SHIM would call the shim again, forever.
const own = new Set([real(fileURLToPath(new URL('../shim', import.meta.url))), ...(process.env[RUN_ENV.shim] ? [real(process.env[RUN_ENV.shim]!)] : [])]);
const [bin = 'docker', ...argv] = process.argv.slice(2);
const env: NodeJS.ProcessEnv = { ...process.env, PATH: (process.env.PATH ?? '').split(delimiter).filter((d) => d && !own.has(real(d))).join(delimiter) };
const p = plan(bin, argv, labelsOf(env));
const say = (msg: string) => { process.stderr.write(`company-run: ${msg}\n`); };
const out = (file: string, args: string[]) => {
  const r = spawnSync(file, args, { env, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : null;
};

let args = argv, extra: Record<string, string> = {}, tmp: string | null = null;
if (p.kind === 'run') args = p.argv;
else if (p.kind === 'compose') {
  const fresh = labelsOf(env)!;
  const ids = out(bin, [...p.head, ...p.globals, 'ps', '-a', '-q']);
  const existing = ids?.length ? (out('docker', [...dockerHead(p), 'inspect', '-f', '{{json .Config.Labels}}', ...ids]) ?? []).map((l) => JSON.parse(l) as Record<string, string> | null ?? {}) : [];
  const labels = ids && (!ids.length || existing.length) ? composeLabels(existing, fresh) : null;
  const services = labels ? out(bin, servicesArgv(p)) : null;
  if (labels && services?.length) {
    tmp = join(tmpdir(), `company-run-${fresh['company.lease']}-${process.pid}.compose.json`);
    writeFileSync(tmp, overrideOf(services, labels));
    const w = withOverride(p, tmp, env, process.cwd());
    if (w) { args = w.argv; extra = w.env; } else { rmSync(tmp, { force: true }); tmp = null; }
  }
  if (!tmp) {
    say(ids?.length && labels === null && existing.length
      ? `לפרויקט של compose כבר יש קונטיינרים בלי labels של הזמנה, ולכן הוא נשאר בלי (labels חדשים היו גורמים ל-compose להרים אותם מחדש)`
      : `לא הצלחתי לקרוא את הפרויקט של compose, והקונטיינרים יעלו בלי ה-labels של ${fresh['company.lease']}`);
  }
}

const child = spawn(bin, args, { stdio: 'inherit', env: { ...env, ...extra } });
// A Ctrl-C or the scope's stop reaches docker itself (same process group, same scope); a second signal from here would make
// compose kill its containers instead of stopping them. Only a signal meant for the shim alone is passed on, after a grace.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => { setTimeout(() => { child.kill(sig); }, 15_000).unref(); });
const done = (code: number) => { if (tmp) rmSync(tmp, { force: true }); process.exit(code); };
child.on('error', (e) => { process.stderr.write(`${bin}: ${e.message}\n`); done(127); });
child.on('exit', (code, signal) => { done(code ?? (signal ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1, SIGKILL: 9 } as Record<string, number>)[signal] ?? 0) : 1)); });
