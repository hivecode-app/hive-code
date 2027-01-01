// The tests that the change of this branch can break, in a few minutes. The full run is company-ci's.
//   node scripts/test-changed.mjs                    the checks and the tests near the change, and what was left for CI
//   node scripts/test-changed.mjs --list             only says what it would run
//   node scripts/test-changed.mjs <test files>       these tests, to their end
//   node scripts/test-changed.mjs --update-goldens   draws again the pictures of every app test near the change
// Also: --base <ref> (origin/main), --seconds <n> for the tests (90), --again to run also what already passed.
//
// What passed is not run again while nothing it could read has changed (`keys`). Turbo, Nx and wireit do this for a whole
// package, and here one package has 120 test files; `node --test` and `flutter test` have neither this nor "related".
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { setPriority, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { SUITES, testFiles } from './ci-tests.mjs';
import { changes, graph, reach, related, repoFiles } from './lib/related-tests.mjs';

const PARALLEL = 3;
/** Of them, beside a check: the queue gives this run two cores, and the type check alone takes more than one. */
const BESIDE = 2;
/** After so many failures the change is broken, and more of them say nothing new. */
const ENOUGH = 3;
/** Given to a test that started inside the time, and then stopped. */
const grace = (seconds) => Math.min(30_000, seconds * 3000);
/** The tests give way to the type check beside them: it is one process, and with the same share it was the last to end. */
const NICE = 5;
const COMPILE_MS = 180_000;
const AGAIN_MS = 180_000;
const suiteOf = (f) => Object.keys(SUITES).find((name) => SUITES[name].files.test(f));
const sha = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p).update('\0'); return h.digest('hex'); };
const read = (path) => { try { return readFileSync(path); } catch { return ''; } };

/** What else a check's result hangs on. Tests read the clock, so what passed yesterday runs again. */
const environment = (root) => sha(process.version, process.platform, new Date().toDateString(),
  read(join(root, 'node_modules/.package-lock.json')), read(join(root, 'packages/app/.dart_tool/package_config.json')),
  JSON.stringify(Object.entries(process.env).filter(([k]) => /^(PATH|TZ|LANG|LC_.*|NODE_.*|HQ_.*|FLUTTER.*)$/.test(k)).sort()));

/** With whether it may be run: a script that lost that fails, with the same text. */
const contentOf = (root, f) => sha(f, String((statSync(join(root, f), { throwIfNoEntry: false })?.mode ?? 0) & 0o111), read(join(root, f)));

/**
 * A key for each test: the content of all that it could read. What a test reads from the disk cannot be known for certain from
 * its text, so this is every file there is, except other tests, and the app's files for the server's tests (and the other way),
 * where nothing that the test reaches names them. The tests of scripts/ walk the repo, and get all of it.
 */
export function keys(root, files, edges, tests) {
  const env = environment(root);
  const content = new Map(files.map((f) => [f, contentOf(root, f)]));
  const all = sha(env, ...content.values());
  const app = (f) => f.startsWith('packages/app/');
  const apart = (f) => /\.test\.ts$|_test\.dart$|^packages\/app\/test\/.*\.png$/.test(f);
  return new Map(tests.map((t) => {
    if (suiteOf(t) === 'scripts') return [t, sha(t, all)];
    const reached = reach(edges, t);
    return [t, sha(t, env, ...files.filter((f) => reached.has(f) || (app(f) === app(t) && !apart(f))).map((f) => content.get(f)))];
  }));
}

/**
 * hq is most of the type check, and with what it learned before it checks only what a change can reach. `-p` and not `-b`, which goes by the
 * times of hq's own files and passes what a change of another package broke. In a file of its own, because `npm run typecheck` is a `-b`.
 */
const LEARNED = 'packages/hq/near.tsbuildinfo';
const BUILT = ['shared', 'hooks', 'adapter', 'mcp-company', 'shift-host'];
export const TYPES = `PATH="$PWD/node_modules/.bin:$PATH"; tsc -b ${BUILT.map((p) => `packages/${p}`).join(' ')} && tsc -p packages/hq --incremental --tsBuildInfoFile ${LEARNED}`;

/** The checks that are not tests, each with the changes it is for. Everything that can change its result is in `reads`. */
const CHECKS = [
  { name: 'contract check', stage: 'node', cmd: ['sh', '-c', 'node scripts/check-contract.mjs starter && node scripts/check-contract.mjs fixtures/company-home'], when: /^(starter\/|fixtures\/company-home\/|packages\/hooks\/src\/|packages\/shared\/src\/|scripts\/(check-contract|disk-clean)\.mjs)/, reads: /^(starter|fixtures|packages\/(?!app\/)|scripts)\// },
  { name: 'type check', stage: 'node', cmd: ['sh', '-c', TYPES], learned: LEARNED, when: /^(packages\/(?!app\/).*(\.[cm]?ts|\.json)|scripts\/.*\.d\.[cm]?ts|tsconfig\.base\.json|package(-lock)?\.json)$/, reads: /^(packages\/(?!app\/).*|scripts\/.*\.[cm]?[jt]s|[^/]*\.json)$/ },
  { name: 'flutter analyze', stage: 'app', cmd: ['flutter', 'analyze'], cwd: 'packages/app', when: /^packages\/app\/(.*\.(dart|arb)|[^/]*\.(yaml|lock))$/, reads: /^packages\/app\/(.*\.(dart|arb)|[^/]*\.(yaml|lock))$/ },
];

/** Runs to its end, or until the time `until` says. Its output comes back; a process it left behind goes with it. */
function runCommand([cmd, ...args], { cwd, env, until = () => Infinity, nice = 0 }) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { if (nice) setPriority(child.pid, nice); } catch { /* it did not start */ }
    let out = ''; let stopped = false;
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it ended */ } };
    const timer = setInterval(() => { if (Date.now() > until()) { stopped = true; kill(); } }, 500);
    running.add(kill);
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => { out += d; });
    const end = (code) => { clearInterval(timer); kill(); running.delete(kill); log(`\n$ ${cmd} ${args.join(' ')}\n${out}\n${stopped ? 'stopped' : `exit ${code}`}\n`); done({ code: stopped ? null : code, out, ms: Date.now() - started }); };
    child.on('error', (e) => { out += e.message; end(127); });
    child.on('exit', (code) => setTimeout(() => end(code ?? 1), 50));
  });
}
const running = new Set();
/** Set by a run: where all output goes, and what it keeps when it is stopped. */
let log = () => {}; let keep = () => {};

const MAX_CACHE = 1024 ** 3;
const sizeOf = (dir) => { try { return readdirSync(dir, { recursive: true }).reduce((n, f) => n + (statSync(join(dir, f), { throwIfNoEntry: false })?.size ?? 0), 0); } catch { return 0; } };

/** The names of the tests that failed, in the output of `node --test` or of `flutter test`. */
export function failing(out) {
  const at = out.lastIndexOf('✖ failing tests:');
  const list = at < 0 ? out.matchAll(/^\d\d:\d\d \+\d+.*?: (?:\S*_test\.dart: )?(.*) \[E\]$/gm) : out.slice(at).matchAll(/^test at .*\n✖ (.*?)(?: \([\d.]+ms\))?$/gm);
  return [...new Set([...list].map((m) => m[1]))];
}

/**
 * Node before 24 ends a test that waits only on an unref'd timer, and CI's does not: such a file fails here whatever the change is.
 * True when that is all that failed in it.
 */
export function olderNode(out, ours, ci) {
  const failing = out.slice(Math.max(0, out.lastIndexOf('✖ failing tests:')));
  const pending = failing.match(/'Promise resolution is still pending but the event loop has already resolved'/g)?.length;
  return ours < ci && !!pending && pending === failing.match(/^test at /gm)?.length;
}
/** The process that runs an app test file did not start, which happens on a busy machine: no test of the file ran. */
export const noTester = (out, file) => out.split('\n').some((l) => l.includes(`${file}": Unable to connect to flutter_tester process`));

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { for (const kill of running) kill(); keep(); process.exit(1); });

/** A JSON file next to git's own, so it is never in a commit. */
const saved = (path) => ({
  data: (() => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; } })(),
  save() { const t = `${path}.${process.pid}`; writeFileSync(t, JSON.stringify(this.data)); renameSync(t, path); },
});

/** What a test that is itself in the change is worth, next to its score: as much as the only test of a changed file. */
const CHANGED = 5;

/**
 * Takes the next test out of `left`: the closest, or (`cheap`) the closest for the time it takes. With the closest alone, three long
 * tests took all the time there was, and the one that would have failed in a second was left for CI.
 */
export function take(left, cheap, ms) {
  let best = 0;
  if (cheap) for (let i = 1; i < left.length; i++) if (worth(left[i], ms) > worth(left[best], ms)) best = i;
  return left.splice(best, 1)[0];
}
/** With what a file costs before its first test: an app test file is compiled, one after the other. */
const worth = (t, ms) => ((t.score ?? 0) + (t.changed ? CHANGED : 0)) / (ms(t.file) + (suiteOf(t.file) === 'app' ? 10_000 : 2000));

const shown = (out) => out.slice(Math.max(0, out.lastIndexOf('✖ failing tests:'))).trimEnd();
/** The app test files for one run of `room`: as many as fit, by how long each took. One that alone fills it goes only when there is no other. */
export function plan(tests, room, ms) {
  const long = (t) => ms(t.file) >= room * PARALLEL;
  const queue = tests.filter((t) => !long(t)); const now = []; const later = tests.filter(long).map((t) => t.file);
  if (!queue.length && later.length) now.push(later.shift());
  for (let total = 0; queue.length;) {
    const { file } = take(queue, now.length % PARALLEL > 0, ms);
    if (now.length && (total + ms(file)) / PARALLEL > room) { later.push(file); continue; }
    total += ms(file);
    now.push(file);
  }
  return { now, later };
}

const secs = (ms) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
const some = (list, n = 8) => list.slice(0, n).join(', ') + (list.length > n ? ` and ${list.length - n} more` : '');
const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

export async function main(root, argv) {
  const opts = { base: 'origin/main', seconds: 90 };
  const named = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a === '--seconds') opts.seconds = Number(argv[++i]);
    else if (['--list', '--again', '--update-goldens'].includes(a)) opts[a.slice(2)] = true;
    else if (!a.startsWith('-')) named.push(relative(root, resolve(a)));
    else { console.error(`unknown flag: ${a}`); return 2; }
  }
  if (!opts.base || !(opts.seconds > 0)) { console.error('--base needs a ref, and --seconds a number'); return 2; }
  const GRACE_MS = grace(opts.seconds);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const goldens = opts['update-goldens'];
  const say = console.log;

  const files = repoFiles(root);
  const changed = changes(root, opts.base);
  const tests = testFiles(root).filter((f) => files.includes(f));
  const unknown = named.filter((f) => !tests.includes(f));
  if (unknown.length) { console.error(`not a test file: ${unknown.join(', ')}`); return 2; }
  const edges = graph(root, files, [...changed.keys()].filter((f) => !files.includes(f)));
  const near = related(root, files, edges, tests, changed);
  const draws = (t) => suiteOf(t) === 'app' && [...reach(edges, t).keys()].some((f) => f.startsWith('packages/app/test/') && f.endsWith('.dart') && /matchesGoldenFile/.test(read(join(root, f))));
  const wanted = named.length ? named.map((file) => ({ file })) : goldens ? near.filter((t) => draws(t.file)) : near;

  const passed = saved(resolve(root, git('rev-parse', '--git-dir'), 'test-changed-passed.json'));
  const times = saved(resolve(root, git('rev-parse', '--git-common-dir'), 'test-changed-times.json'));
  const learned = (c) => resolve(root, git('rev-parse', '--git-common-dir'), `test-changed-${c.learned.replaceAll('/', '-')}`);
  const key = keys(root, files, edges, wanted.map((t) => t.file));
  for (const c of named.length || goldens ? [] : CHECKS) key.set(c.name, sha(environment(root), ...files.filter((f) => c.reads.test(f)).map((f) => contentOf(root, f))));
  const done = (name) => !opts.again && !goldens && passed.data[name] === key.get(name);

  const checks = named.length || goldens ? [] : CHECKS.filter((c) => [...changed.keys()].some((f) => c.when.test(f)));
  const todo = [...checks.map((c) => c.name), ...wanted.map((t) => t.file)].filter((n) => !done(n));

  const behind = Number(git('rev-list', '--count', `HEAD..${opts.base}`));
  say(`${count(changed.size, 'changed file')} against ${opts.base}, ${count(near.length, 'related test file')} of ${tests.length}`);
  if (behind) say(`This branch is ${count(behind, 'commit')} behind ${opts.base}. CI tests the two together, and this does not.`);
  if (opts.list) {
    for (const n of checks.map((c) => c.name)) say(`  ${done(n) ? 'passed ' : '       '} ${n}`);
    for (const t of wanted) say(`  ${done(t.file) ? 'passed ' : t.changed ? 'changed' : '       '} ${t.file}`);
    return 0;
  }

  if (todo.length && !process.env.COMPANY_RUN_QUEUED && !process.env.TEST_CHANGED_IN) {
    const cls = goldens && todo.length > 10 ? 'test-full' : 'test-files';
    return new Promise((res) => {
      spawn(join(root, 'scripts/company-run'), ['--class', cls, '--', process.execPath, import.meta.filename, ...argv], { cwd: root, stdio: 'inherit', env: { ...process.env, TEST_CHANGED_IN: '1' } })
        .on('error', (e) => { console.error(e.message); res(1); }).on('exit', (code) => res(code ?? 1));
    });
  }

  const ok = []; const failed = []; const names = []; const cut = []; const skipped = []; const before = []; const older = []; const flaky = [];
  const ciNode = Number(/node-version: (\d+)/.exec(read(join(root, '.github/workflows/company-ci.yml')))?.[1]);
  const pass = (name, ms, more = '') => { ok.push(name); passed.data[name] = key.get(name); say(`✔ ${name} ${secs(ms)}${more}`); };
  const fail = (name, out) => { failed.push(name); delete passed.data[name]; say(`\n✖ ${name}\n${out.trimEnd()}\n`); };
  const limit = named.length || goldens ? Infinity : opts.seconds * 1000;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // or node takes a test run inside a test for a part of it
  const tmp = mkdtempSync(join(tmpdir(), 'changed-'));
  const mine = { node: wanted.filter((t) => suiteOf(t.file) !== 'app'), app: wanted.filter((t) => suiteOf(t.file) === 'app') };
  const isDone = (t) => done(t.file) && before.push(t.file);
  const left = { node: mine.node.filter((t) => !isDone(t)), app: mine.app.filter((t) => !isDone(t)) };
  /** A change of both the server and the app shares the time. */
  const share = limit / (left.node.length && left.app.length ? 2 : 1);

  /** How long it took the last time. Not known: by its size, which is right only for most. */
  const took = (file) => times.data[file] ?? statSync(join(root, file)).size / 4;

  /** While a check still runs, tests beside it cost no more time: they go on after their share is over. */
  let checking = 0; let checked = 0;
  const check = async (c) => {
    if (done(c.name)) { before.push(c.name); return; }
    checking++;
    checked = Math.max(checked, Date.now() + (times.data[c.name] ?? 0));
    try { await checkNow(c); } finally { checking--; }
  };
  const checkNow = async (c) => {
    // What the compiler learned in another worktree of this repo. It checks every file by its content, so it is never stale.
    if (c.learned && !existsSync(join(root, c.learned)) && existsSync(learned(c))) copyFileSync(learned(c), join(root, c.learned));
    const r = await runCommand(c.cmd, { cwd: join(root, c.cwd ?? ''), env });
    times.data[c.name] = r.ms;
    if (c.learned && r.code === 0 && existsSync(join(root, c.learned))) { copyFileSync(join(root, c.learned), `${learned(c)}.${process.pid}`); renameSync(`${learned(c)}.${process.pid}`, learned(c)); }
    if (r.code === 0) pass(c.name, r.ms); else fail(c.name, r.out);
  };

  /** Under load a test of times fails, and the change is not why. So what failed runs again, all of the file, when nothing of ours runs beside it. */
  const doubt = [];
  const again = async () => {
    for (const { file, go } of doubt) {
      const from = Date.now();
      const r = failed.length ? null : await go({ until: () => from + AGAIN_MS });
      if (r?.code === 0) flaky.push(file); else fail(file, r ? (r.code === null ? `By itself it did not end in ${secs(AGAIN_MS)}.` : 'It failed again by itself.') : 'Not run again: something else failed.');
    }
  };

  /** One process for each file, so the closest run first and the rest can wait for CI when the time is over. */
  const nodeTests = async () => {
    let end = Date.now() + share; const queue = [...left.node];
    const over = (ms = 0) => { if (checking) end = Math.max(end, Date.now()); return Date.now() + ms > Math.max(end, checking ? checked : 0); };
    const worker = async (_, lane) => {
      while (queue.length) {
        if (lane >= BESIDE && checking) { await new Promise((next) => setTimeout(next, 200)); continue; }
        const { file } = take(queue, lane > 0, took);
        if (failed.length || doubt.length >= ENOUGH || over() || over((times.data[file] ?? 0) - GRACE_MS)) { cut.push(file); continue; }
        const suite = SUITES[suiteOf(file)];
        const report = join(tmp, file.replaceAll('/', '-'));
        const { cmd, args, cwd } = suite.command(root, [file], report);
        const go = (limits) => runCommand([cmd, ...args], { cwd, env: { ...env, ...suite.env }, ...limits });
        const r = await go({ until: () => { over(); return end + GRACE_MS; }, nice: NICE });
        if (r.code === null) { cut.push(file); times.data[file] = Math.max(r.ms, times.data[file] ?? 0); continue; }
        const ran = suite.ran(String(read(report)), root).find((x) => x.file === file);
        if (r.code === 0 && ran?.tests) { times.data[file] = r.ms; pass(file, r.ms, ran.skipped ? `, ${ran.skipped} of ${ran.tests} skipped here` : ''); }
        else if (r.code && olderNode(r.out, parseInt(process.versions.node), ciNode)) older.push(file);
        else if (r.code === 0) fail(file, 'no test ran in it');
        else { doubt.push({ file, go }); say(`\n✖ ${file}\n${shown(r.out)}\nIt runs once more at the end, with nothing beside it.\n`); names.push(...failing(r.out)); }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  };

  /** The app's packages and its texts in Dart are made, not in git: after a rebase or a new text they are of the code before it. */
  const appMade = async () => {
    const age = (f) => statSync(join(root, 'packages/app', f), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const arb = files.filter((f) => f.endsWith('.arb')).map((f) => age(relative('packages/app', f)));
    for (const [name, made, from] of [['pub get', '.dart_tool/package_config.json', [age('pubspec.yaml'), age('pubspec.lock')]], ['gen-l10n', 'lib/l10n/app_localizations.dart', [...arb, age('l10n.yaml')]]]) {
      if (age(made) >= Math.max(...from)) continue;
      const r = await runCommand(['flutter', ...name.split(' ')], { cwd: join(root, 'packages/app'), env });
      if (r.code) return fail(`flutter ${name}`, r.out);
    }
  };

  const appTests = async () => {
    if (!left.app.length) return;
    // As many as fit by how long each took the last time.
    const room = Math.max(share, checks.some((c) => c.stage === 'app' && !done(c.name)) ? times.data['flutter analyze'] ?? 0 : 0);
    const { now, later } = plan(left.app, room, took);
    cut.push(...later);
    const cache = join(root, 'packages/app/build/test_cache');
    // Kept between runs: without it the app compiles for a minute and more, with it 13 seconds. One that went bad took over 10GB.
    if (sizeOf(cache) > MAX_CACHE) rmSync(cache, { recursive: true, force: true });
    const suite = SUITES.app;
    const report = join(tmp, 'app');
    const { cmd, args, cwd } = suite.command(root, now, report, PARALLEL);
    // The time begins when the app has compiled, which a worktree's first run does from nothing.
    let end = Date.now() + (share === Infinity ? share : COMPILE_MS); let compiled = false;
    const until = () => { if (!compiled && /"type":"testDone"/.test(read(report))) { compiled = true; end = Date.now() + room + GRACE_MS; } return end; };
    const r = await runCommand([cmd, ...args, ...(goldens ? ['--update-goldens'] : [])], { cwd, env: { ...env, ...suite.env }, until, nice: NICE });
    const ran = new Map(suite.ran(String(read(report)).replace(/[^\n]*$/, ''), root).map((x) => [x.file, x]));
    // It ended with an error, and no test says which: then none of them is known to have passed.
    const broken = r.code && ![...ran.values()].some((x) => x.failed);
    for (const f of now) {
      const x = ran.get(f);
      if (x?.whole && !x.failed) times.data[f] = x.ms;
      if (x?.failed && noTester(r.out, f)) flaky.push(f);
      else if (x?.failed || broken) fail(f, x?.failed ? '' : `flutter test ended with code ${r.code}`);
      else if (x?.whole) pass(f, x.ms, x.skipped ? `, ${x.skipped} of ${x.tests} skipped here` : '');
      else if (r.code === null) {
        cut.push(f);
        // It began and did not end: `plan` lets the shorter ones go first the next time, or it would take the time of every run.
        if (x && room < Infinity) times.data[f] = Math.max(room * PARALLEL, times.data[f] ?? 0);
      }
      else fail(f, 'it did not run to its end');
    }
    names.push(...failing(r.out));
    if (now.some((f) => failed.includes(f))) say(r.out.split('\n').filter((l) => !/^\d\d:\d\d \+\d+( ~\d+)?( -\d+)?: (?!.*\[E\])/.test(l)).join('\n'));
  };

  keep = () => { passed.save(); times.save(); rmSync(tmp, { recursive: true, force: true }); };
  const full = resolve(root, git('rev-parse', '--git-dir'), 'test-changed-last.log');
  writeFileSync(full, '');
  log = (text) => appendFileSync(full, text);

  const started = Date.now();
  try {
    await Promise.all([...checks.filter((c) => c.stage === 'node').map(check), nodeTests()]);
    await again();
    const app = checks.filter((c) => c.stage === 'app');
    if (!failed.length && (left.app.length || app.length)) await appMade();
    if (failed.length) { cut.push(...left.app.map((t) => t.file)); skipped.push(...app.map((c) => c.name)); } else await Promise.all([...app.map(check), appTests()]);
  } finally {
    keep();
    keep = () => {};
  }

  say(`\n${secs(Date.now() - started)}. Passed: ${ok.length}. Failed: ${failed.length}${failed.length ? ` (${failed.join(', ')})` : ''}.`);
  if (failed.length) for (const n of new Set(names)) say(`  ✖ ${n}`);
  if (ok.length + failed.length) say(`All output: ${full}`);
  if (before.length) say(`Not run again, passed before and nothing they read has changed: ${before.length}.`);
  if (cut.length) say(`NOT CHECKED HERE: ${count(cut.length, 'related test file')}, ${failed.length ? 'stopped at the first failure' : doubt.length >= ENOUGH ? `stopped after ${ENOUGH} files failed` : 'the time was over'}: ${some(cut)}.`);
  if (flaky.length) say(`NOT CHECKED HERE: ${flaky.join(', ')}: did not start, or failed and then passed by itself. A busy machine does that, and so does a test that is not stable.`);
  if (older.length) say(`NOT CHECKED HERE: ${older.join(', ')}: a test in it waits on something that never comes. Node ${process.versions.node} ends such a wait and CI's node ${ciNode} may not, but a change that hangs looks the same.`);
  const undrawn = goldens || named.length || ![...changed.keys()].some((f) => /^packages\/app\/lib\//.test(f)) ? [] : left.app.filter((t) => cut.includes(t.file) && draws(t.file)).map((t) => t.file);
  if (undrawn.length) say(`If the change alters how something looks, CI compares it with the pictures of ${count(undrawn.length, 'test file')} that did not run here. The closest: node scripts/test-changed.mjs ${undrawn.slice(0, 3).join(' ')}`);
  const own = cut.filter((f) => changed.has(f));
  if (own.length) say(`Changed by you, and not checked here. To run to the end: node scripts/test-changed.mjs ${own.join(' ')}`);
  if (skipped.length) say(`NOT CHECKED HERE: ${skipped.join(', ')}, stopped at the first failure.`);
  if (!named.length && !goldens) {
    const idle = CHECKS.filter((c) => !checks.includes(c)).map((c) => c.name);
    if (idle.length) say(`Not needed for this change: ${idle.join(', ')}.`);
    const reached = new Set(wanted.flatMap((t) => [...reach(edges, t.file).keys()]));
    const alone = [...changed.keys()].filter((f) => !reached.has(f));
    if (alone.length) say(`No test names these changed files: ${some(alone)}.`);
  }
  if (goldens) {
    const drawn = git('status', '--porcelain', '--', 'packages/app/test').split('\n').filter((l) => l.endsWith('.png')).map((l) => l.trim().split(' ').at(-1));
    say(`${count(drawn.length, 'picture')} changed. Look at each one before you commit: ${some(drawn, 300)}`);
  }
  say('This is not the full run: company-ci runs every test on the pull request.');
  // Who names a test wants its answer, and "not checked" is not "passed".
  return failed.length || (named.length && cut.length + older.length + flaky.length) ? 1 : 0;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  process.exitCode = await main(resolve(import.meta.dirname, '..'), process.argv.slice(2));
}
