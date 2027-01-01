// A known heavy command enters the company's queue by itself: the hook puts `company-run --class <class> --` before it, and
// the command waits for its turn in its own terminal (packages/mcp-company/src/run.ts). The weight is the class, and the
// class is by what the command is. A command that cannot be changed is refused with the line to run. What no text shows (a
// script of a project that runs a build) is that script's to queue, with `company-run` inside it; hq's unreserved-watch
// finds the rest by what it uses. Pure: it reads nothing outside the command.
import { basename } from 'node:path';
import { lex, type Tok } from './guard.ts';

export const HEAVY_EVENT = 'PreToolUse.heavy-queued';

export interface HeavyHit {
  /** the reservation class (`reserve` class name) the command belongs to */
  class: 'test-full' | 'test-files' | 'build' | 'docker' | 'smoke';
  /** the command as detected, e.g. `flutter test` */
  what: string;
  /** the machine it runs on, when it runs over `ssh <host> '<command>'`: it waits for a place there */
  host?: string;
}

/** A run of a known kind that is not heavy: some tests of it, `--help`. */
interface Focused { class: 'focused'; what: string }
type Found = HeavyHit | Focused;
const hitOf = (cls: HeavyHit['class'] | null, what: string): Found => (cls ? { class: cls, what } : { class: 'focused', what });

/** ssh flags whose next word is a value, not the host (`ssh -i key -p 22 host cmd`). */
const SSH_VALUE_FLAGS = new Set('BbcDEeFIiJLlmOoPpQRSWw'.split('').map((c) => `-${c}`));

/** `ssh [flags] host <command…>` → the host and the command it runs there ('' when it names none), or null when there is no host. */
export function sshCommand(args: string[]): { host: string; command: string } | null {
  let host: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') continue;
    if (a.startsWith('-')) { if (SSH_VALUE_FLAGS.has(a)) i++; continue; }
    if (host !== undefined) return { host, command: args.slice(i).join(' ') };
    host = a.replace(/^[^@]*@/, '');
  }
  return host === undefined ? null : { host, command: '' };
}

/** `flutter build <target>` runs Gradle (apk, appbundle) or a native toolchain: a build, whatever the target. */
const FLUTTER_BUILD = /^(apk|appbundle|aar|ios|ipa|ios-framework|macos|linux|windows|web|bundle)$/;

/** Its lines go to the command's own stderr, also when the command itself is redirected or piped. */
const RUN = '9>&2 company-run --status-fd 9';

const SEPARATORS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);
/** Words that run the next command without changing what it is. */
const WRAPPERS = new Set(['env', 'time', 'nice', 'sudo', 'nohup', 'exec', 'command', 'builtin', 'ionice', 'stdbuf', 'setsid', 'xargs']);
/** What the shell itself reads before a command: `company-run` goes after them, and before every program that wraps the command (`timeout`, `nice`). */
const SHELL_WORDS = new Set(['{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'exec', 'command', 'builtin']);
/** A wrapper's flags whose next word is a value (`nice -n 10 cmd`, `sudo -u builder cmd`): not the command. */
const WRAPPER_VALUE_FLAGS: Record<string, string[]> = { nice: ['-n'], ionice: ['-c', '-n', '-p'], env: ['-u', '-C', '-S'], sudo: ['-u', '-g', '-C', '-D', '-h', '-p'], exec: ['-a'],
  xargs: ['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a'] };
/** `flutter test` flags that narrow a run to a few tests. */
const NARROW_FLAGS = /^(--name|--plain-name|-n|-N|--tags|-t|--exclude-tags|-x)(=|$)/;

/** Task 3608: this many test files in one run, with no test name, wait in the queue too: on 22/12 lists of files loaded the servers. */
const MANY_FILES = 3;
/** Over this many files the run weighs as much as the full one. */
const FULL_FILES = 10;
const byFiles = (n: number): 'test-files' | 'test-full' => (n > FULL_FILES ? 'test-full' : 'test-files');

/** The class of a `flutter test`, or null when a word names a file or a directory: a focused run, up to two files. */
function flutterTestClass(rest: string[]): 'test-files' | 'test-full' | null {
  const files = rest.some((a) => NARROW_FLAGS.test(a)) ? 0 : rest.filter((a) => !a.startsWith('-') && a.endsWith('.dart')).length;
  if (files >= MANY_FILES) return byFiles(files);
  const focused = rest.some((a) => (!a.startsWith('-') && (a.endsWith('.dart') || a.includes('/') || a === 'test' || a === 'integration_test')) || NARROW_FLAGS.test(a));
  return focused ? null : 'test-full';
}

/**
 * Task 2269: a full run of a JS or Python test runner (jest, vitest, playwright, node --test, pytest), and of a package
 * script that runs one (`npm test`, `npm run test:unit`), loaded hq-host to 52 on 19/11 next to an unreserved go build.
 * A run is focused when a word names a test file (`a.test.ts`, `e2e/x.spec.ts:24`, `t.py::case`) or a test name
 * (`-t`, `-g`, `-k`, `--test-name-pattern`); a directory, a glob or a list built at run time (`$(ls …)`) is the full run,
 * and MANY_FILES files are `test-files`, which does not wait for a full run to end.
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
 * The class of a test run by its arguments, null when they narrow it. With `filters` (jest, vitest, playwright) a positional word is a pattern
 * on the file path, so `src/__tests__/v2/contract` is one file and only a tree root is the full run; without it
 * (node --test, pytest) a positional word is a path, and only a file is focused. `$f` is a file from a loop.
 * A word right after a flag nobody listed may be its value (`--retries 2`, `--pool forks`): it counts only when it
 * names a test file, so an unknown flag makes one run too many wait, never one that skips the queue.
 */
function runClass(args: string[], filters = false): 'test-files' | 'test-full' | null {
  let afterFlag = false; let files = 0; let one = false; let wide = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const after = afterFlag; afterFlag = false;
    if (VALUE_FLAGS.has(a)) { i++; continue; }
    if (NAME_FILTER.test(a)) return null;
    if (a.startsWith('-')) { afterFlag = !a.includes('=') && !BOOL_FLAGS.has(a); continue; }
    if (a.includes('*') || a.includes('$(') || a.includes('`')) { wide = true; continue; }
    if (TEST_FILE.test(a)) { if (ONE_TEST.test(a)) one = true; else files += /\{([^{}]*,[^{}]*)\}/.exec(a)?.[1]!.split(',').length ?? 1; continue; }
    if (!after && (a.startsWith('$') || (filters && !TREE.test(a)))) files++;
  }
  if (wide) return 'test-full'; // a file next to a glob adds to it (`npm test -- a.test.ts` where the script has the glob)
  if (files >= MANY_FILES) return byFiles(files);
  return one || files > 0 ? null : 'test-full';
}

/** A package script that runs the tests: `test`, `test:unit`, `test-all`, `e2e`. */
const TEST_SCRIPT = /^(test|e2e)([:-].*)?$/;
/** npm/pnpm/yarn flags before the verb that take a value (`npm --prefix backend test`); pnpm's `-w` is the workspace root, no value. */
const PM_VALUE_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd', '--workspace', '-F', '--filter']);
const pmValue = (name: string, a: string): boolean => PM_VALUE_FLAGS.has(a) || (a === '-w' && name !== 'pnpm');
/** pnpm/yarn verbs that are not a script name. */
const PM_BUILTIN = new Set(['install', 'i', 'add', 'remove', 'ci', 'list', 'ls', 'why', 'outdated', 'audit', 'info', 'view', 'publish', 'pack', 'link', 'init', 'create', 'config', 'set', 'up', 'upgrade', 'update', 'dedupe', 'store', 'cache', 'version', 'help']);

function packageScript(name: string, args: string[]): Found | null {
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
  const cls = runClass(scriptArgs.filter((a) => a !== '--'), true);
  return hitOf(cls && /e2e|playwright|smoke/.test(script) ? 'smoke' : cls, `${name} ${script === 'test' ? 'test' : `run ${script}`}`);
}

/** jest, vitest, playwright, node --test (also through tsx or ts-node), pytest: the full run, or null. */
function testRunner(name: string, args: string[]): Found | null {
  const hit = (what: string, rest: string[], filters = false): Found => hitOf(runClass(rest, filters), what);
  if (name === 'jest' || name === 'vitest') {
    const rest = name === 'vitest' && ['run', 'watch', 'dev'].includes(args[0] ?? '') ? args.slice(1) : args;
    if (name === 'vitest' && ['related', 'list', 'bench', 'init'].includes(rest[0] ?? '')) return null;
    return hit(name, rest, true);
  }
  if (name === 'playwright') {
    if (args[0] !== 'test') return null;
    return hitOf(runClass(args.slice(1), true) && 'smoke', 'playwright test');
  }
  if (['node', 'tsx', 'ts-node'].includes(name) && args.includes('--test')) return hit(`${name} --test`, args);
  if (name === 'pytest' || name === 'py.test') return hit('pytest', args);
  if (/^python[0-9.]*$/.test(name) && args[0] === '-m' && args[1] === 'pytest') return hit('pytest', args.slice(2));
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

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** What a simple command is, null when it is not of a known kind. `doc`: the heredoc it reads. */
function classify(words: string[], doc?: string): Found | null {
  let w = [...words];
  for (;;) {
    if (w[0] === 'function') w.splice(0, 2); // `function f { npm test; }`
    while (w.length && (ASSIGNMENT.test(w[0]!) || SHELL_WORDS.has(w[0]!) && !WRAPPERS.has(w[0]!))) w.shift();
    if (w.length && WRAPPERS.has(w[0]!)) {
      const values = WRAPPER_VALUE_FLAGS[w.shift()!] ?? [];
      while (w[0]?.startsWith('-')) { if (values.includes(w.shift()!)) w.shift(); }
      continue;
    }
    // `timeout 30m cmd`, `flock file cmd`: not a place in the queue, so the command under them still needs one.
    if (w[0] === 'timeout' || w[0] === 'flock') { w.shift(); while (w[0]?.startsWith('-')) w.shift(); w.shift(); continue; }
    break;
  }
  const [cmd, ...args] = w;
  if (!cmd) return null;
  const name = basename(cmd);
  if (name === 'company-run') return null;
  if (args.includes('--help')) return { class: 'focused', what: name };
  if (name === 'find') {
    const at = args.findIndex((a) => a === '-exec' || a === '-execdir');
    return at < 0 ? null : classify(args.slice(at + 1, args.findIndex((a, k) => k > at && (a === ';' || a === '+')) >>> 0).map((a) => (a === '{}' ? '*' : a))); // all the files it finds
  }
  if (/^(ba|z|da)?sh$/.test(name)) {
    const c = args.findIndex((a) => /^-[a-z]*c$/.test(a));
    if (c >= 0) return args[c + 1] ? scan(args[c + 1]!) : null;
    return doc && (args.includes('-s') || args.every((a, k) => a.startsWith('-') || /^-[a-z]*o$/.test(args[k - 1] ?? ''))) ? scan(doc) : null;
  }
  if (name === 'eval') return scan(args.join(' '));
  // Task 2477: a worker on a node built an APK with `ssh hq-host '… flutter build apk'`; its Gradle and Kotlin daemons
  // stayed in the ssh session's scope, 2.4GB that no project owned, for an hour after the build.
  if (name === 'ssh') {
    const remote = sshCommand(args);
    const hit = remote && (remote.command ? scan(remote.command, doc) : doc ? scan(doc) : null);
    return hit ? { ...hit, host: hit.host ?? remote.host } : null;
  }
  if (name === 'flutter') {
    const sub = args.findIndex((a) => !a.startsWith('-'));
    if (sub >= 0 && args[sub] === 'test') return hitOf(flutterTestClass(args.slice(sub + 1)), 'flutter test');
    const target = args.slice(sub + 1).find((a) => !a.startsWith('-'));
    if (sub >= 0 && args[sub] === 'build' && target && FLUTTER_BUILD.test(target)) return { class: 'build', what: `flutter build ${target}` };
    return null;
  }
  // `gradlew --stop` and `--version` build nothing.
  if ((name === 'gradlew' || name === 'gradlew.bat' || name === 'gradle') && args.some((a) => !a.startsWith('-'))) return { class: 'build', what: name };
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
    return { class: 'focused', what: `go ${verb}` };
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

/** How many xargs runs at once: `-P 4`, `-P4`, `--max-procs=4`; 0 is as many as there are. */
function xargsProcs(words: string[]): number {
  for (let i = 0; i < words.length; i++) {
    const m = /^(?:-[a-zA-Z0-9]*P|--max-procs=?)(\d*)$/.exec(words[i]!);
    if (m) return Number(m[1] || words[i + 1]) || MANY_FILES;
  }
  return 1;
}

const LOOP_LIST = (w: string): number => (/[*$`?]|\{\w+\.\.\w+/.test(w) ? MANY_FILES : /\{([^{}]*,[^{}]*)\}/.exec(w)?.[1]!.split(',').length ?? 1);

/**
 * On 01/01 one worker had 12 test files at 4 at a time, 15 processes of node and 1.5GB, outside the queue: each run was of one
 * file, and one file does not wait. So what counts is how many runs of tests are up at once in the whole command: after `&` (in a
 * loop, as many as it goes round; not known: many), in a pipeline, and by `xargs -P`. `wait` ends those before it. A runner kept
 * in a variable (`T="node --test"; $T a.test.ts &`) or in a function counts where it is used. `heavy`: what a run that is heavy by itself counts as. Returns the most at once, and of what.
 */
function atOnce(command: string, heavy: number, depth = 0): { most: number; what: string } {
  const toks = lex(command); let i = 0; let what = '';
  const vars = new Map<string, string>(); const fns = new Map<string, number>();

  const count = (all: string[]): number => {
    let w = all[0] === 'export' ? all.slice(1) : all;
    while (w.length && ASSIGNMENT.test(w[0]!)) { const at = w[0]!.indexOf('='); vars.set(w[0]!.slice(0, at), w[0]!.slice(at + 1)); w = w.slice(1); }
    // The runner may come after words of its own: `timeout 110 $T a.test.ts`.
    w = w.flatMap((x) => { const v = vars.get(/^\$\{?(\w+)\}?$/.exec(x)?.[1] ?? ''); return v && / /.test(v) ? lex(v).flatMap((t) => t.w ?? []) : [x]; });
    if (!w.length) return 0;
    if (basename(w[0]!) === 'company-run') return 0; // it has its place
    if (fns.has(w[0]!)) return fns.get(w[0]!)!;
    const times = basename(w[0]!) === 'xargs' ? xargsProcs(w) : 1;
    const hit = classify(w);
    if (hit) {
      if (!/test|jest|vitest/.test(hit.what) || w.includes('--help')) return 0;
      what ||= hit.what;
      return hit.class === 'focused' ? times : heavy;
    }
    const sh = w.findIndex((x, k) => /^(ba|z|da)?sh$/.test(basename(x)) && /^-[a-z]*c$/.test(w[k + 1] ?? ''));
    if (sh < 0 || !w[sh + 2] || depth > 3) return 0;
    const inner = atOnce(w[sh + 2]!, heavy, depth + 1);
    what ||= inner.what;
    return inner.most * times;
  };

  /** The commands up to what closes them: the most runs at once, and how many of them it leaves in the background. */
  const list = (close: string): { most: number; left: number } => {
    let left = 0; let most = 0; let chain = 0; let pipe = 0; let times = 1; let after = '';
    const add = (r: { most: number; left: number }) => { left += r.left; pipe += r.most - r.left; most = Math.max(most, left + pipe); };
    const end = (op: string) => {
      chain = Math.max(chain, pipe); pipe = 0; after = op;
      if (op === '&&' || op === '||') return;
      most = Math.max(most, left + chain);
      if (op === '&') left += chain;
      chain = 0;
    };
    while (i < toks.length) {
      const t = toks[i]!;
      if (t.op === '(') { i++; add(list(')')); continue; }
      if (t.op) {
        i++;
        if (t.op === ')') { if (close !== ')') continue; break; }
        if (t.op === '|' || t.op === '|&') continue;
        if (SEPARATORS.has(t.op)) end(t.op); else if (toks[i]?.w !== undefined) i++; // `> log` after a group
        continue;
      }
      const w = t.w!;
      if (w === close) { i++; break; }
      if (['then', 'else', 'elif', 'if', '!', 'time', 'done', '}', 'fi', 'esac'].includes(w)) { i++; continue; }
      if (w === '{') { i++; add(list('}')); continue; }
      if (w === 'while' || w === 'until') { i++; times = MANY_FILES; continue; }
      if (w === 'do') {
        i++;
        const body = list('done'); const all = body.left * times;
        add({ most: Math.max(body.most, all), left: all });
        continue;
      }
      if (toks[i + 1]?.op === '(' && toks[i + 2]?.op === ')') {
        i += 3;
        if (toks[i]?.w === '{') { i++; fns.set(w, list('}').most); }
        continue;
      }
      const words: string[] = [];
      for (; i < toks.length && !(toks[i]!.op && SEPARATORS.has(toks[i]!.op!)); i++) {
        if (toks[i]!.op) i++; // a redirect and where to
        else words.push(toks[i]!.w!);
      }
      if (w === 'for') times = words.includes('in') ? words.slice(words.indexOf('in') + 1).reduce((n, x) => n + LOOP_LIST(x), 0) : MANY_FILES;
      else if (w === 'wait') { if (words[1] !== '-n' && after !== '&&' && after !== '||') left = 0; }
      else pipe += count(words);
    }
    end(';');
    return { most, left };
  };
  return { most: list('').most, what };
}

/** The simple commands of a command line, each with its words and where each word starts, and what runs inside its words. */
function* segments(command: string): Generator<{ words: string[]; at: number[]; subs: { text: string; from: number }[]; doc?: string }> {
  const starts: number[] = [];
  const toks: Tok[] = lex(command, starts);
  let words: string[] = []; let at: number[] = []; let subs: { text: string; from: number }[] = [];
  let redirect = false; let doc: string | undefined;
  for (let i = 0; i <= toks.length; i++) {
    const t = toks[i] ?? { op: ';' };
    if (t.op && SEPARATORS.has(t.op)) {
      yield { words, at, subs, doc };
      words = []; at = []; subs = []; redirect = false; doc = undefined;
    } else if (t.op) redirect = true; // `> out.log`, `2>&1`, `<<EOF`: the next word is where, not an argument
    else if (t.w !== undefined) {
      if (!redirect) { words.push(t.w); at.push(starts[i]!); }
      if (t.doc !== undefined) doc = t.doc;
      redirect = false; subs.push(...(t.subs ?? []).map((text) => ({ text, from: starts[i]! })));
    }
  }
}

/** The first known heavy command in a Bash command line that is not under `company-run`, or null. `doc`: what the line reads on its input. */
export function scan(command: string, doc?: string): HeavyHit | null {
  const subs: string[] = [];
  for (const s of segments(command)) {
    const hit = classify(s.words, s.doc ?? doc);
    if (hit && hit.class !== 'focused') return hit;
    subs.push(...s.subs.map((x) => x.text));
  }
  for (const s of subs) { const hit = scan(s); if (hit) return hit; }
  return null;
}

/** What company-run itself was given, from its arguments: the class by what the command is, 'focused' when it does not wait, null when it is not of a known kind. */
export const kindOf = (cmd: string[]): HeavyHit | { class: 'focused'; what: string } | null => classify(cmd);

/** Under `company-run` already, by the worker's own hand: what waits there, null when it does not wait. The class is company-run's to set. */
function ownRun(words: string[], i: number): HeavyHit | null {
  const dash = words.indexOf('--', i);
  if (dash < 0 || words.slice(i, dash).some((w) => w.startsWith('--lease'))) return null;
  const hit = classify(words.slice(dash + 1));
  return hit?.class === 'focused' ? null : hit ?? { class: 'build', what: words.slice(dash + 1).join(' ').slice(0, 60) };
}

/** Several runs of tests at once: the whole command takes one place, and company-run holds all of them together to its weight. */
function sideBySide(command: string): HeavyHit | null {
  const hit = scan(command);
  // One heavy run that scan sees goes in the queue by itself; one it does not see (kept in a variable) only so.
  const { most, what } = atOnce(command, hit ? 1 : MANY_FILES);
  if (most < MANY_FILES) return null;
  return hit?.host ? null : hit ?? { class: 'test-files', what: `${what} side by side` };
}

interface Edit { at: number; text: string; hit: HeavyHit }

function edits(command: string, until: string): Edit[] {
  const out: Edit[] = [];
  for (const { words, at, subs, doc } of segments(command)) {
    let i = words[0] === 'function' ? 2 : 0;
    while (i < words.length && (ASSIGNMENT.test(words[i]!) || SHELL_WORDS.has(words[i]!))) {
      const word = words[i++]!;
      while (['time', 'exec', 'command'].includes(word) && words[i]?.startsWith('-')) i += word === 'exec' && words[i] === '-a' ? 2 : 1;
    }
    if (i < words.length && basename(words[i]!) === 'company-run') { const hit = ownRun(words, i); if (hit) out.push({ at: at[i + 1]!, text: words.some((w) => w.startsWith('--until')) ? '' : until, hit }); }
    const hit = classify(words, doc);
    // Its lines go to the command's own stderr, also when the command itself is redirected or piped (`2>&1 | tail`).
    // `eval` is the shell's own: there is no program to put under company-run.
    if (hit && hit.class !== 'focused' && i < words.length && words[i] !== 'eval') out.push({ at: at[i]!, hit, text: `${RUN} ${until}--class ${hit.class}${hit.host ? ` --machine ${hit.host}` : ''} -- ` });
    for (const s of subs) {
      const from = [`$(${s.text}`, `\`${s.text}`].map((x) => { const k = command.indexOf(x, s.from); return k < 0 ? k : k + x.length - s.text.length; }).find((k) => k >= 0);
      if (from !== undefined) out.push(...edits(s.text, until).map((e) => ({ ...e, at: e.at + from })));
    }
  }
  return out;
}

/** The command with every heavy part of it in the queue: null when it has none; `command` is null when it cannot be written so.
 *  `endsAt`: when the terminal it runs in ends, for company-run to leave it in time. */
export function queued(command: string, endsAt?: number): { hit: HeavyHit; command: string | null } | null {
  const until = endsAt ? `--until ${Math.floor(endsAt / 1000)} ` : '';
  const many = sideBySide(command);
  if (many) return { hit: many, command: `${RUN} ${until}--class ${many.class} -- bash -c '${command.replace(/'/g, `'\\''`)}'` };
  const first = scan(command);
  const list = [...new Map(edits(command, until).map((e) => [e.at, e])).values()].sort((a, b) => b.at - a.at);
  if (!first && !list.length) return null;
  let text = command;
  for (const e of list) text = text.slice(0, e.at) + e.text + text.slice(e.at);
  return { hit: first ?? list.at(-1)!.hit, command: scan(text) ? null : text };
}

/** Claude Code moves a foreground command to the background after this at the most, and stops it there after AFTER_MOVE_MS (checked
 *  01/01/2027, 2.1); one that began in the background is stopped after this. Each is the most that may be asked for. */
const FOREGROUND_MS = 600_000;
const AFTER_MOVE_MS = 30 * 60_000;
const BACKGROUND_MS = 7_200_000;
/** Codex stops nothing, but its worker has to keep asking, and nothing wakes it: a run longer than this leaves, and hq's message wakes it. */
const CODEX_MS = 10 * 60_000;

/** What the hook answers about a heavy command: the call as it runs, or why not, and what the worker should know. `codex`: the call is Codex's. */
export function heavyCall(input: Record<string, unknown> & { command: string }, codex: boolean, now = Date.now()): { hit: HeavyHit; input: Record<string, unknown> | null; text: string } | null {
  const background = input.run_in_background === true;
  const q = queued(input.command, now + (codex ? CODEX_MS : background ? BACKGROUND_MS : FOREGROUND_MS + AFTER_MOVE_MS));
  if (!q) return null;
  const { hit } = q;
  if (q.command === null) {
    return { hit, input: null, text: `Blocked: \`${hit.what}\` is a heavy run and waits for its turn in the queue, and it could not be put there inside this command. Run it as a command of its own: \`company-run --class ${hit.class} -- <command>\`.` };
  }
  const time = codex ? {} : { timeout: background ? BACKGROUND_MS : FOREGROUND_MS };
  return {
    hit, input: { ...input, command: q.command, ...time },
    text: `\`${hit.what}\` is a heavy run, so it went into the queue (\`company-run\`): it waits for its turn for as long as it takes, says what it waits for, and then runs. Exit code 75 is not a failure: this terminal was about to end, and the command goes on without it, in its place in the queue or running. Do not start it again; its exit code and the end of its output reach you in a message, also after you ended the turn. What came after it with \`&&\` did not run: that part is yours to run when the message comes. Exit code 137 means it was stopped because it filled its memory, not that a test failed: read what its output says before you run it again. It is stopped after an hour of running, so a watcher or a server does not belong in it. `
      + (/ side by side$/.test(hit.what) ? 'All of it runs in one place, in a shell of its own: a `cd` or a variable in it does not reach your next command. ' : '')
      + (codex ? 'Keep polling it until it ends or says 75, which takes 10 minutes at the most, and do not end the turn before.' : 'If it moves to the background, do not start it again: you are called back when it ends.'),
  };
}
