// Task 2588: a container started under `company-run --lease` carries the lease, the task and the worker as labels, so hq can
// tell a container that outlived its lease (unreserved-watch). company-run puts a `docker` (and `docker-compose`) of its own
// first on the PATH of the command (packages/mcp-company/shim/); it adds the labels and runs the real one:
//   docker run / create / container run|create   `--label company.lease=lease-N …` after the subcommand;
//   docker compose up / create / run            an override file that gives every service the labels, after the project's
//                                               own files (`-f`, COMPOSE_FILE, or the files compose finds by itself).
// Anything else, and any compose project the shim cannot read, runs as it was: the labels are worth less than a broken docker.
// compose counts labels in a service's config hash, so new labels on a running project recreate its containers. A project that
// already has containers keeps the labels they carry (company-run's, from an earlier lease), or gets none if they have none.
// Here only what needs no process, so a test can read it; docker-shim.ts runs it.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const LABEL = { lease: 'company.lease', task: 'company.task', identity: 'company.identity', shift: 'company.shift' } as const;
/** What company-run hands its command, and the shim reads. */
export const RUN_ENV = { lease: 'COMPANY_RUN_LEASE', task: 'COMPANY_RUN_TASK', shim: 'COMPANY_RUN_SHIM' } as const;

/** The labels of a command under company-run, from its environment; null = not under company-run (no lease). */
export function labelsOf(env: NodeJS.ProcessEnv): Record<string, string> | null {
  const lease = env[RUN_ENV.lease];
  if (!lease || !/^lease-\d+$/.test(lease)) return null;
  const out: Record<string, string> = { [LABEL.lease]: lease };
  if (env[RUN_ENV.task] && /^\d+$/.test(env[RUN_ENV.task]!)) out[LABEL.task] = env[RUN_ENV.task]!;
  if (env.COMPANY_IDENTITY) out[LABEL.identity] = env.COMPANY_IDENTITY;
  if (env.COMPANY_SHIFT) out[LABEL.shift] = env.COMPANY_SHIFT;
  return out;
}

/** docker's own flags before the subcommand that take a value. */
const DOCKER_VALUE = new Set(['--config', '-c', '--context', '-H', '--host', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey']);
/** compose's flags before its subcommand that take a value. */
const COMPOSE_VALUE = new Set(['-f', '--file', '-p', '--project-name', '--project-directory', '--profile', '--env-file', '--ansi', '--progress', '--parallel']);

/** The index of the first word that is not a flag (or a flag's value); argv.length when there is none. */
function subAt(argv: string[], valued: Set<string>): number {
  let i = 0;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === '--') return i + 1;
    if (!a.startsWith('-') || a === '-') return i;
    i += valued.has(a) ? 2 : 1;
  }
  return argv.length;
}

const labelFlags = (labels: Record<string, string>) => Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);

/** compose's files when none is named: the first dir from `dir` up that holds one, and its override (compose-go's rule). */
const COMPOSE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];
const OVERRIDE_NAMES = ['compose.override.yml', 'compose.override.yaml', 'docker-compose.override.yml', 'docker-compose.override.yaml'];
export function composeDefaults(dir: string, exists: (p: string) => boolean = existsSync): string[] | null {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const base = COMPOSE_NAMES.find((n) => exists(join(d, n)));
    if (base) {
      const over = OVERRIDE_NAMES.find((n) => exists(join(d, n)));
      return [join(d, base), ...(over ? [join(d, over)] : [])];
    }
    if (dirname(d) === d) return null;
  }
}

/** What the shim runs. `compose`: the override still needs the services, which only compose itself can say. */
export type Plan =
  | { kind: 'pass' }
  | { kind: 'run'; argv: string[] }
  | { kind: 'compose'; head: string[]; globals: string[]; rest: string[] };

/**
 * `bin`: `docker` or `docker-compose`. head: what comes before compose's own flags (`docker` flags and `compose`, or nothing
 * for docker-compose); globals: compose's flags; rest: the subcommand and what follows it.
 */
export function plan(bin: string, argv: string[], labels: Record<string, string> | null): Plan {
  if (!labels) return { kind: 'pass' };
  let head: string[] = [], c = argv;
  if (bin !== 'docker-compose') {
    const i = subAt(argv, DOCKER_VALUE);
    const sub = argv[i];
    if (sub === 'run' || sub === 'create') return { kind: 'run', argv: [...argv.slice(0, i + 1), ...labelFlags(labels), ...argv.slice(i + 1)] };
    if (sub === 'container' && (argv[i + 1] === 'run' || argv[i + 1] === 'create')) return { kind: 'run', argv: [...argv.slice(0, i + 2), ...labelFlags(labels), ...argv.slice(i + 2)] };
    if (sub !== 'compose') return { kind: 'pass' };
    head = argv.slice(0, i + 1);
    c = argv.slice(i + 1);
  }
  const j = subAt(c, COMPOSE_VALUE);
  if (!['up', 'create', 'run'].includes(c[j] ?? '')) return { kind: 'pass' };
  return { kind: 'compose', head, globals: c.slice(0, j), rest: c.slice(j) };
}

/** The override: every service gets the labels. JSON is YAML, and compose merges the labels into the service's own. */
export function overrideOf(services: string[], labels: Record<string, string>): string {
  return JSON.stringify({ services: Object.fromEntries(services.map((s) => [s, { labels }])) });
}

/** The value of a compose flag (`-f x`, `--file=x`) in globals, all of them. */
function values(globals: string[], names: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < globals.length; i++) {
    const a = globals[i]!;
    if (names.includes(a)) out.push(globals[++i] ?? '');
    else { const n = names.find((x) => x.startsWith('--') && a.startsWith(`${x}=`)); if (n) out.push(a.slice(n.length + 1)); }
  }
  return out;
}

const readOr = (f: string): string | null => { try { return readFileSync(f, 'utf8'); } catch { return null; } };

/**
 * Where the override goes, so compose still reads the project's own files first: after `-f`; else after COMPOSE_FILE; else
 * after the files compose would find from the project directory (or cwd). null = pass: compose would not find a file, or a
 * `.env` (or `--env-file`) names COMPOSE_FILE, which an explicit `-f` would silently replace.
 */
export function withOverride(p: Extract<Plan, { kind: 'compose' }>, file: string, env: NodeJS.ProcessEnv, cwd: string,
  exists?: (p: string) => boolean, read: (p: string) => string | null = readOr): { argv: string[]; env: Record<string, string> } | null {
  const argv = (globals: string[]) => [...p.head, ...globals, ...p.rest];
  if (values(p.globals, ['-f', '--file']).length) return { argv: argv([...p.globals, '-f', file]), env: {} };
  if (env.COMPOSE_FILE) return { argv: argv(p.globals), env: { COMPOSE_FILE: `${env.COMPOSE_FILE}${env.COMPOSE_PATH_SEPARATOR || ':'}${file}` } };
  const named = values(p.globals, ['--project-directory']).pop();
  const dir = named ? resolve(cwd, named) : cwd;
  const envFiles = values(p.globals, ['--env-file']).map((f) => resolve(cwd, f));
  if ((envFiles.length ? envFiles : [join(dir, '.env')]).some((f) => /^\s*(export\s+)?COMPOSE_FILE\s*=/m.test(read(f) ?? ''))) return null;
  const found = composeDefaults(dir, exists);
  if (!found) return null;
  // The project directory stays where compose would have put it: the first file's dir, unless it was named.
  return { argv: argv([...p.globals, ...found.flatMap((f) => ['-f', f]), '-f', file]), env: {} };
}

/**
 * The labels for a compose project, by the labels of the containers it already has (`docker inspect`, one object each):
 * none yet: this lease's; some carry a lease: those, so the hash does not change and compose recreates nothing (the lease
 * of the task now covers them in hq); only ones without: none (null), for the same reason.
 */
export function composeLabels(existing: Record<string, string>[], fresh: Record<string, string>): Record<string, string> | null {
  if (!existing.length) return fresh;
  const had = existing.find((l) => l[LABEL.lease]);
  return had ? Object.fromEntries(Object.entries(had).filter(([k]) => k.startsWith('company.'))) : null;
}

/** docker's own flags of a compose plan (before `compose`), for a `docker inspect` of its containers; docker-compose has none. */
export const dockerHead = (p: Extract<Plan, { kind: 'compose' }>) => p.head.slice(0, -1);

/** The listing of the services for the override: the same project, every profile, so a service started by name is covered too. */
export function servicesArgv(p: Extract<Plan, { kind: 'compose' }>): string[] {
  return [...p.head, ...p.globals, '--profile', '*', 'config', '--services'];
}
