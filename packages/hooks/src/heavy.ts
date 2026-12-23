// PreToolUse reminder (resources-design.md §1, stage 4): a known heavy command that runs without `company-run`.
// A reminder only, never a block (the owner's call for the first week); every hit is spooled so the false-positive
// rate can be measured. Pure except `serverState`, which reads /proc and nothing else (a hook never touches the network).
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { basename } from 'node:path';
import { lex } from './guard.ts';

export const HEAVY_EVENT = 'PreToolUse.heavy-unreserved';

export interface HeavyHit {
  /** the reservation class (`reserve` class name) the command belongs to */
  class: 'test-full' | 'build' | 'docker' | 'smoke';
  /** the command as detected, e.g. `flutter test` */
  what: string;
  /** the machine it runs on, when it runs over `ssh <host> '<command>'`: the reservation and the scope are made there */
  host?: string;
}

/** ssh flags whose next word is a value, not the host (`ssh -i key -p 22 host cmd`). */
const SSH_VALUE_FLAGS = new Set('BbcDEeFIiJLlmOoPpQRSWw'.split('').map((c) => `-${c}`));

/** `ssh [flags] host <command…>` → the host and the command it runs there, or null for an interactive ssh. */
export function sshCommand(args: string[]): { host: string; command: string } | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') continue;
    if (a.startsWith('-')) { if (SSH_VALUE_FLAGS.has(a)) i++; continue; }
    const rest = args.slice(i + 1);
    return rest.length ? { host: a.replace(/^[^@]*@/, ''), command: rest.join(' ') } : null;
  }
  return null;
}

/** `flutter build <target>` runs Gradle (apk, appbundle) or a native toolchain: a build, whatever the target. */
const FLUTTER_BUILD = /^(apk|appbundle|aar|ios|ipa|ios-framework|macos|linux|windows|web|bundle)$/;

const SEPARATORS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);
/** Words that run the next command without changing what it is. */
const WRAPPERS = new Set(['env', 'time', 'nice', 'sudo', 'nohup', 'exec', 'command', 'ionice', 'stdbuf']);
/** A wrapper's flags whose next word is a value (`nice -n 10 cmd`, `sudo -u builder cmd`): not the command. */
const WRAPPER_VALUE_FLAGS: Record<string, string[]> = { nice: ['-n'], ionice: ['-c', '-n', '-p'], env: ['-u', '-C', '-S'], sudo: ['-u', '-g', '-C', '-D', '-h', '-p'] };
/** `flutter test` flags that narrow a run to a few tests. */
const NARROW_FLAGS = /^(--name|--plain-name|-n|-N|--tags|-t|--exclude-tags|-x)(=|$)/;

/** Task 3608: this many test files in one run, with no test name, are a full run (as three packages of `go`): on 22/12 lists of files loaded the servers with no reminder. */
const MANY_FILES = 3;

/** A positional word of `flutter test` that names a file or a directory: a focused run, up to two files. */
function focusedFlutterTest(rest: string[]): boolean {
  if (!rest.some((a) => NARROW_FLAGS.test(a)) && rest.filter((a) => !a.startsWith('-') && a.endsWith('.dart')).length >= MANY_FILES) return false;
  return rest.some((a) => (!a.startsWith('-') && (a.endsWith('.dart') || a.includes('/') || a === 'test' || a === 'integration_test')) || NARROW_FLAGS.test(a));
}

/**
 * Task 2269: a full run of a JS or Python test runner (jest, vitest, playwright, node --test, pytest), and of a package
 * script that runs one (`npm test`, `npm run test:unit`), loaded hq-host to 52 on 19/11 next to an unreserved go build.
 * A run is focused when a word names a test file (`a.test.ts`, `e2e/x.spec.ts:24`, `t.py::case`) or a test name
 * (`-t`, `-g`, `-k`, `--test-name-pattern`); a directory, a glob, a list built at run time (`$(ls …)`) or MANY_FILES files
 * is the full run.
 */
const TEST_FILE = /\.([cm]?[jt]sx?|py)(:\d+)?$|::/;
/** One test inside a file (`e2e/x.spec.ts:24`, `t.py::case`): a test name, however many of them. */
const ONE_TEST = /:\d+$|::/;
/** Flags that narrow a run to a test name, or that only list the tests and run none. */
const NAME_FILTER = /^(-t|-g|-k|--grep|--testNamePattern|--testPathPattern|--test-name-pattern|--findRelatedTests|--list|--listTests|--co|--collect-only|--help|-h|--version)(=|$)/;
/** Flags whose next word is a value, not a test file (`--config jest.config.ts`). */
const VALUE_FLAGS = new Set(['--testTimeout', '--timeout', '--retries', '-j', '--pool', '--environment', '--testEnvironment', '-c', '--config', '--rootDir', '--root', '--dir', '--reporter', '--project', '--projects', '--selectProjects', '--outputFile', '--shard',
  '-w', '--maxWorkers', '--workers', '-r', '--require', '--import', '--loader', '--test-reporter', '--test-reporter-destination', '--test-concurrency', '-p', '--ignore', '--deselect']);

/** Flags known to take no value, so the word after them is still a filter (`npx jest --silent admin10`). */
const BOOL_FLAGS = new Set(['--silent', '--ci', '--runInBand', '-i', '--verbose', '--coverage', '--detectOpenHandles', '--forceExit', '--passWithNoTests',
  '--bail', '--no-cache', '--clearCache', '--watch', '--headed', '--debug', '-x', '-q', '-v', '-s', '--experimental-strip-types', '--test-only']);

/** The last part of a path that names a whole test tree, not one test: `src`, `src/__tests__/v2`, `test/`. */
const TREE = /(^|\/)(\.|src|lib|app|tests?|__tests__|specs?|e2e|unit|integration|v\d+)\/?$/;

/**
 * Whether the arguments narrow a test run. With `filters` (jest, vitest, playwright) a positional word is a pattern
 * on the file path, so `src/__tests__/v2/contract` is one file and only a tree root is the full run; without it
 * (node --test, pytest) a positional word is a path, and only a file is focused. `$f` is a file from a loop.
 * A word right after a flag nobody listed may be its value (`--retries 2`, `--pool forks`): it counts only when it
 * names a test file, so an unknown flag makes a reminder too many, never one too few.
 */
function focusedRun(args: string[], filters = false): boolean {
  let afterFlag = false; let files = 0; let one = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const after = afterFlag; afterFlag = false;
    if (VALUE_FLAGS.has(a)) { i++; continue; }
    if (NAME_FILTER.test(a)) return true;
    if (a.startsWith('-')) { afterFlag = !a.includes('=') && !BOOL_FLAGS.has(a); continue; }
    if (a.includes('*') || a.includes('$(') || a.includes('`')) continue;
    if (TEST_FILE.test(a)) { if (ONE_TEST.test(a)) one = true; else files += /\{([^{}]*,[^{}]*)\}/.exec(a)?.[1]!.split(',').length ?? 1; continue; }
    if (!after && (a.startsWith('$') || (filters && !TREE.test(a)))) files++;
  }
  return files < MANY_FILES && (one || files > 0);
}

/** A package script that runs the tests: `test`, `test:unit`, `test-all`, `e2e`. */
const TEST_SCRIPT = /^(test|e2e)([:-].*)?$/;
/** npm/pnpm/yarn flags before the verb that take a value (`npm --prefix backend test`); pnpm's `-w` is the workspace root, no value. */
const PM_VALUE_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd', '--workspace', '-F', '--filter']);
const pmValue = (name: string, a: string): boolean => PM_VALUE_FLAGS.has(a) || (a === '-w' && name !== 'pnpm');
/** pnpm/yarn verbs that are not a script name. */
const PM_BUILTIN = new Set(['install', 'i', 'add', 'remove', 'ci', 'list', 'ls', 'why', 'outdated', 'audit', 'info', 'view', 'publish', 'pack', 'link', 'init', 'create', 'config', 'set', 'up', 'upgrade', 'update', 'dedupe', 'store', 'cache', 'version', 'help']);

function packageScript(name: string, args: string[]): HeavyHit | null {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) i += pmValue(name, args[i]!) ? 2 : 1;
  // `yarn workspace web test`: the workspace's name, then the verb.
  if (args[i] === 'workspace' && name === 'yarn') i += 2;
  const verb = args[i] ?? '';
  const rest = args.slice(i + 1);
  if (['exec', 'x', 'dlx'].includes(verb)) return classify(rest[0] === '--' ? rest.slice(1) : rest);
  let script: string | null = null; let scriptArgs = rest;
  if (['test', 't', 'tst'].includes(verb)) script = 'test';
  else if (['run', 'run-script', 'rum', 'urn'].includes(verb)) {
    let j = 0;
    while (j < rest.length && rest[j]!.startsWith('-')) j += pmValue(name, rest[j]!) ? 2 : 1;
    script = rest[j] ?? null; scriptArgs = rest.slice(j + 1);
  } else if (name !== 'npm' && verb && !PM_BUILTIN.has(verb)) {
    // `yarn jest`, `pnpm vitest run`: a binary of the package, or a script by its name.
    if (!TEST_SCRIPT.test(verb)) return classify([verb, ...rest]);
    script = verb;
  }
  if (!script || !TEST_SCRIPT.test(script)) return null;
  // What follows the script goes to its runner, most often jest or vitest: read as their filters.
  if (focusedRun(scriptArgs.filter((a) => a !== '--'), true)) return null;
  return { class: /e2e|playwright|smoke/.test(script) ? 'smoke' : 'test-full', what: `${name} ${script === 'test' ? 'test' : `run ${script}`}` };
}

/** jest, vitest, playwright, node --test (also through tsx or ts-node), pytest: the full run, or null. */
function testRunner(name: string, args: string[]): HeavyHit | null {
  if (name === 'jest' || name === 'vitest') {
    const rest = name === 'vitest' && ['run', 'watch', 'dev'].includes(args[0] ?? '') ? args.slice(1) : args;
    if (name === 'vitest' && ['related', 'list', 'bench', 'init'].includes(rest[0] ?? '')) return null;
    return focusedRun(rest, true) ? null : { class: 'test-full', what: name };
  }
  if (name === 'playwright') {
    if (args[0] !== 'test') return null;
    return focusedRun(args.slice(1), true) ? null : { class: 'smoke', what: 'playwright test' };
  }
  if (['node', 'tsx', 'ts-node'].includes(name) && args.includes('--test')) return focusedRun(args) ? null : { class: 'test-full', what: `${name} --test` };
  if (name === 'pytest' || name === 'py.test') return focusedRun(args) ? null : { class: 'test-full', what: 'pytest' };
  if (/^python[0-9.]*$/.test(name) && args[0] === '-m' && args[1] === 'pytest') return focusedRun(args.slice(2)) ? null : { class: 'test-full', what: 'pytest' };
  return null;
}

/** go flags whose next word is a value, not a package (`-run TestX`, `-tags postgres`). */
const GO_VALUE_FLAGS = new Set(['-run', '-skip', '-tags', '-count', '-timeout', '-o', '-p', '-parallel', '-bench', '-benchtime', '-cpu', '-coverprofile',
  '-covermode', '-coverpkg', '-modfile', '-ldflags', '-gcflags', '-asmflags', '-exec', '-vet', '-mod', '-shuffle', '-fuzz', '-fuzztime', '-outputdir',
  '-cpuprofile', '-memprofile', '-blockprofile', '-mutexprofile', '-trace', '-list', '-pgo', '-overlay', '-toolexec', '-installsuffix', '-pkgdir']);

/** The packages a `go vet|test|build` names, and whether it narrows to a test name. */
function goPackages(args: string[]): { pkgs: string[]; named: boolean } {
  const pkgs: string[] = []; let named = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-args') break;
    if (a.startsWith('-')) {
      // go reads `--run` as `-run`, and `-test.run` as the test binary's own `-run`.
      const flag = a.replace(/^--/, '-').replace(/^-test\./, '-').split('=')[0]!;
      if (flag === '-run' || flag === '-list') named = true;
      if (!a.includes('=') && GO_VALUE_FLAGS.has(flag)) i++;
      continue;
    }
    pkgs.push(a);
  }
  return { pkgs, named };
}

function classify(words: string[]): HeavyHit | null {
  let w = [...words];
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!)) w.shift();
    if (w.length && WRAPPERS.has(w[0]!)) {
      const values = WRAPPER_VALUE_FLAGS[w.shift()!] ?? [];
      while (w[0]?.startsWith('-')) { if (values.includes(w.shift()!)) w.shift(); }
      continue;
    }
    // `timeout 30m cmd`, `flock file cmd`: not a reservation, so the command under them is still unreserved.
    if (w[0] === 'timeout' || w[0] === 'flock') { w.shift(); while (w[0]?.startsWith('-')) w.shift(); w.shift(); continue; }
    break;
  }
  const [cmd, ...args] = w;
  if (!cmd) return null;
  const name = basename(cmd);
  if (name === 'company-run') return null;
  if ((name === 'bash' || name === 'sh') && args[0] === '-c' && typeof args[1] === 'string') return scan(args[1]);
  // Task 2477: a worker on a node built an APK with `ssh hq-host '… flutter build apk'`; its Gradle and Kotlin daemons
  // stayed in the ssh session's scope, 2.4GB that no project owned, for an hour after the build.
  if (name === 'ssh') {
    const remote = sshCommand(args);
    const hit = remote && scan(remote.command);
    return hit ? { ...hit, host: hit.host ?? remote.host } : null;
  }
  if (name === 'flutter') {
    const sub = args.findIndex((a) => !a.startsWith('-'));
    if (sub >= 0 && args[sub] === 'test' && !focusedFlutterTest(args.slice(sub + 1))) return { class: 'test-full', what: 'flutter test' };
    const target = args.slice(sub + 1).find((a) => !a.startsWith('-'));
    if (sub >= 0 && args[sub] === 'build' && target && FLUTTER_BUILD.test(target)) return { class: 'build', what: `flutter build ${target}` };
    return null;
  }
  if (name === 'gradlew' || name === 'gradlew.bat' || name === 'gradle') return { class: 'build', what: name };
  // Task 1547: `go vet ./...` and the links of a Go test (0.5–0.75GB each, three at once) were what froze hq on 08/11 at 07:12.
  // The whole module (`./...`) is heavy; one package is a focused run, as `flutter test <file>`.
  // `build` for all three: `test-full` waits for every `flutter test` in the company (its exclusive key).
  if (name === 'go') {
    let sub = 0;
    while (sub < args.length && args[sub]!.startsWith('-')) sub += args[sub] === '-C' ? 2 : 1; // `go -C dir vet`
    const verb = args[sub] ?? '';
    if (!['vet', 'test', 'build'].includes(verb)) return null;
    const { pkgs, named } = goPackages(args.slice(sub + 1));
    if (pkgs.some((a) => a === './...' || a.endsWith('/...'))) return { class: 'build', what: `go ${verb} ./...` };
    // Task 2269: the module by another name. A list built at run time (`$(go list ./...)`), three packages or more, or
    // the whole tests of two packages; one package, or a test name, is still a focused run.
    if (pkgs.some((a) => a.includes('$(') || a.includes('`'))) return { class: 'build', what: `go ${verb} $(go list)` };
    if (pkgs.length >= 3 || (verb === 'test' && !named && pkgs.length >= 2)) return { class: 'build', what: `go ${verb} (${pkgs.length} packages)` };
    return null;
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) return packageScript(name, args);
  if (name === 'npx' || name === 'bunx') {
    let i = 0;
    while (i < args.length && args[i]!.startsWith('-')) i += ['--prefix', '-p', '--package', '-c', '--call'].includes(args[i]!) ? 2 : 1;
    return classify(args.slice(i));
  }
  if ((name === 'uv' || name === 'poetry' || name === 'pipenv') && args[0] === 'run') return classify(args.slice(1));
  const runner = testRunner(name, args);
  if (runner) return runner;
  // cargo compiles the whole crate whatever the filter.
  if (name === 'cargo') {
    const verb = args.find((a) => !a.startsWith('-') && !a.startsWith('+'));
    if (verb && ['build', 'b', 'test', 't', 'check', 'c', 'clippy'].includes(verb)) return { class: 'build', what: `cargo ${verb}` };
    return null;
  }
  if (name === 'docker' || name === 'docker-compose') {
    const rest = args.filter((a) => !a.startsWith('-'));
    if (name === 'docker' && rest[0] === 'build') return { class: 'docker', what: 'docker build' };
    if (name === 'docker' && rest[0] === 'buildx' && rest[1] === 'build') return { class: 'docker', what: 'docker buildx build' };
    if (name === 'docker' && rest[0] === 'compose' && rest.includes('up')) return { class: 'docker', what: 'docker compose up' };
    if (name === 'docker-compose' && rest.includes('up')) return { class: 'docker', what: 'docker-compose up' };
  }
  return null;
}

/** The first known heavy command in a Bash command line that is not under `company-run`, or null. */
export function scan(command: string): HeavyHit | null {
  let seg: string[] = [];
  const subs: string[] = [];
  let redirect = false;
  for (const t of [...lex(command), { op: ';' }]) {
    if (t.op && SEPARATORS.has(t.op)) {
      const hit = classify(seg);
      if (hit) return hit;
      seg = []; redirect = false;
    } else if (t.op) redirect = true; // `> out.log`, `2>&1`, `<<EOF`: the next word is where, not an argument
    else if (t.w !== undefined) {
      if (!redirect) seg.push(t.w);
      redirect = false; subs.push(...(t.subs ?? []));
    }
  }
  for (const s of subs) { const hit = scan(s); if (hit) return hit; }
  return null;
}

export interface ServerState { memAvailMb: number | null; memTotalMb: number | null; load1: number | null; cpus: number }

/** This machine's memory and load, from /proc. Missing numbers are null, never guessed. */
export function serverState(read: (p: string) => string = (p) => readFileSync(p, 'utf8')): ServerState {
  const num = (text: string, key: string): number | null => {
    const m = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text);
    return m ? Math.round(Number(m[1]) / 1024) : null;
  };
  let mem = ''; let load = '';
  try { mem = read('/proc/meminfo'); } catch { /* unknown */ }
  try { load = read('/proc/loadavg'); } catch { /* unknown */ }
  const l = Number(load.split(' ')[0]);
  return { memAvailMb: num(mem, 'MemAvailable'), memTotalMb: num(mem, 'MemTotal'), load1: load && Number.isFinite(l) ? l : null, cpus: cpus().length };
}

export function describeState(s: ServerState): string {
  const gb = (mb: number) => (mb / 1024).toFixed(1);
  const mem = s.memAvailMb !== null && s.memTotalMb !== null ? `${gb(s.memAvailMb)}GB of ${gb(s.memTotalMb)}GB memory free` : 'memory not read';
  const load = s.load1 !== null ? `load ${s.load1.toFixed(1)} on ${s.cpus} cores` : 'load not read';
  return `${mem}, ${load}`;
}

/** The reminder, or null when the command is not a known heavy one. */
export function heavyReminder(command: string, state: ServerState = serverState()): { hit: HeavyHit; text: string } | null {
  const hit = scan(command);
  if (!hit) return null;
  return {
    hit,
    text: `Reminder: \`${hit.what}\` is a heavy command, and it has no reservation (\`company-run\`). The server is shared by all shifts. Server state now: ${describeState(state)}. `
      + (hit.host
        ? `The command is not blocked. It runs on \`${hit.host}\`, so the reservation and the scope are made there: \`reserve\` with \`class: "${hit.class}"\` and \`machine: "${hit.host}"\`, then \`ssh ${hit.host} '~/projects/agent-company/scripts/company-run --lease <lease> -- <command>'\` (a non-interactive ssh has no \`company-run\` on its PATH). Without it, what the build leaves behind (a Gradle daemon) stays on that machine, in a session no project owns. `
        : `The command is not blocked. Before running it: \`reserve\` with \`class: "${hit.class}"\`, then \`company-run --lease <lease> -- <command>\`. `)
      + 'If this is not a heavy run (for example a focused test that was not recognized, or docker for something small), carry on as usual.',
  };
}
