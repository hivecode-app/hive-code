// The tests that the change of this branch can break, in about two minutes. The full run is company-ci's.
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
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { SUITES, testFiles } from './ci-tests.mjs';
import { changes, graph, reach, related, repoFiles } from './lib/related-tests.mjs';

const PARALLEL = 3;
/** Given to a test that started inside the time, and then stopped. */
const GRACE_MS = 30_000;
const suiteOf = (f) => Object.keys(SUITES).find((name) => SUITES[name].files.test(f));
const sha = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p).update('\0'); return h.digest('hex'); };
const read = (path) => { try { return readFileSync(path); } catch { return ''; } };

/** What else a check's result hangs on. Tests read the clock, so what passed yesterday runs again. */
const environment = (root) => sha(process.version, process.platform, new Date().toDateString(),
  read(join(root, 'node_modules/.package-lock.json')), read(join(root, 'packages/app/.dart_tool/package_config.json')),
  JSON.stringify(Object.entries(process.env).filter(([k]) => /^(PATH|TZ|LANG|LC_.*|NODE_.*|HQ_.*|FLUTTER.*)$/.test(k)).sort()));

/**
 * A key for each test: the content of all that it could read. What a test reads from the disk cannot be known for certain from
 * its text, so this is every file there is, except other tests, and the app's files for the server's tests (and the other way),
 * where nothing that the test reaches names them. The tests of scripts/ walk the repo, and get all of it.
 */
export function keys(root, files, edges, tests) {
  const env = environment(root);
  const content = new Map(files.map((f) => [f, sha(f, read(join(root, f)))]));
  const all = sha(env, ...content.values());
  const app = (f) => f.startsWith('packages/app/');
  const apart = (f) => /\.test\.ts$|_test\.dart$|^packages\/app\/test\/.*\.png$/.test(f);
  return new Map(tests.map((t) => {
    if (suiteOf(t) === 'scripts') return [t, sha(t, all)];
    const reached = reach(edges, t);
    return [t, sha(t, env, ...files.filter((f) => reached.has(f) || (app(f) === app(t) && !apart(f))).map((f) => content.get(f)))];
  }));
}

/** The checks that are not tests, each with the changes it is for. Everything that can change its result is in `reads`. */
const CHECKS = [
  { name: 'contract check', stage: 'node', cmd: ['npm', 'run', '--silent', 'check:starter'], when: /^(starter\/|packages\/hooks\/src\/|packages\/shared\/src\/|scripts\/check-contract\.mjs)/, reads: /^(starter|packages\/(?!app\/)|scripts)\// },
  { name: 'type check', stage: 'node', cmd: ['npm', 'run', '--silent', 'typecheck'], when: /^(packages\/(?!app\/).*(\.[cm]?ts|\.json)|scripts\/.*\.d\.[cm]?ts|tsconfig\.base\.json|package(-lock)?\.json)$/, reads: /^(packages\/(?!app\/).*|scripts\/.*\.[cm]?[jt]s|[^/]*\.json)$/ },
  { name: 'flutter analyze', stage: 'app', cmd: ['flutter', 'analyze'], cwd: 'packages/app', when: /^packages\/app\/(.*\.(dart|arb)|[^/]*\.(yaml|lock))$/, reads: /^packages\/app\/(.*\.(dart|arb)|[^/]*\.(yaml|lock))$/ },
];

/** Runs to its end, or until `until`. Its output comes back; a process it left behind goes with it. */
function runCommand([cmd, ...args], { cwd, env, until = Infinity, live = false }) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let stopped = false;
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it ended */ } };
    const timer = until === Infinity ? null : setTimeout(() => { stopped = true; kill(); }, Math.max(0, until - Date.now()));
    running.add(kill);
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => { if (live) process.stdout.write(d); else out += d; });
    const end = (code) => { clearTimeout(timer); kill(); running.delete(kill); done({ code: stopped ? null : code, out, ms: Date.now() - started }); };
    child.on('error', (e) => { out += e.message; end(127); });
    child.on('exit', (code) => setTimeout(() => end(code ?? 1), 50));
  });
}
const running = new Set();
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { for (const kill of running) kill(); process.exit(1); });

/** A JSON file next to git's own, so it is never in a commit. */
const saved = (path) => ({
  data: (() => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; } })(),
  save() { const t = `${path}.${process.pid}`; writeFileSync(t, JSON.stringify(this.data)); renameSync(t, path); },
});

/**
 * Takes the next test out of `left`: the closest, or (`cheap`) the closest for the time it takes. With the closest alone, three long
 * tests took all the time there was, and the one that would have failed in a second was left for CI.
 */
export function take(left, cheap, ms) {
  let best = 0;
  if (cheap) for (let i = 1; i < left.length; i++) if (worth(left[i], ms) > worth(left[best], ms)) best = i;
  return left.splice(best, 1)[0];
}
const worth = (t, ms) => (t.score ?? 0) / (ms(t.file) + 2000);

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
  const key = keys(root, files, edges, wanted.map((t) => t.file));
  for (const c of named.length || goldens ? [] : CHECKS) key.set(c.name, sha(environment(root), ...files.filter((f) => c.reads.test(f)).map((f) => sha(f, read(join(root, f))))));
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

  const ok = []; const failed = []; const cut = []; const skipped = []; const before = [];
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

  const check = async (c) => {
    if (done(c.name)) { before.push(c.name); return; }
    const r = await runCommand(c.cmd, { cwd: join(root, c.cwd ?? ''), env });
    if (r.code === 0) pass(c.name, r.ms); else fail(c.name, r.out);
  };

  /** One process for each file, so the closest run first and the rest can wait for CI when the time is over. */
  const nodeTests = async () => {
    const end = Date.now() + share; const queue = [...left.node];
    const worker = async (_, lane) => {
      while (queue.length) {
        const { file } = take(queue, lane === 0, took);
        if (failed.length || Date.now() > end || Date.now() + (times.data[file] ?? 0) > end + GRACE_MS) { cut.push(file); continue; }
        const suite = SUITES[suiteOf(file)];
        const report = join(tmp, file.replaceAll('/', '-'));
        const { cmd, args, cwd } = suite.command(root, [file], report);
        const r = await runCommand([cmd, ...args], { cwd, env: { ...env, ...suite.env }, until: end + GRACE_MS });
        if (r.code === null) { cut.push(file); times.data[file] = Math.max(r.ms, times.data[file] ?? 0); continue; }
        times.data[file] = r.ms;
        const ran = suite.ran(String(read(report)), root).find((x) => x.file === file);
        if (r.code === 0 && ran?.tests) pass(file, r.ms, ran.skipped ? `, ${ran.skipped} of ${ran.tests} skipped here` : '');
        else fail(file, r.code === 0 ? 'no test ran in it' : r.out.slice(Math.max(0, r.out.lastIndexOf('✖ failing tests:'))));
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  };

  const appTests = async () => {
    if (!left.app.length) return;
    // As many as fit by how long each took the last time.
    const queue = [...left.app]; const now = [];
    for (let total = 0; queue.length;) {
      const { file } = take(queue, now.length % PARALLEL === PARALLEL - 1, took);
      total += took(file);
      if (now.length && total / PARALLEL > share) cut.push(file); else now.push(file);
    }
    const cache = join(root, 'packages/app/build/test_cache');
    try { if (Date.now() - statSync(cache).mtimeMs > 60 * 60_000) rmSync(cache, { recursive: true, force: true }); } catch { /* there is none */ }
    const suite = SUITES.app;
    const report = join(tmp, 'app');
    const { cmd, args, cwd } = suite.command(root, now, report, PARALLEL);
    const r = await runCommand([cmd, ...args, ...(goldens ? ['--update-goldens'] : [])], { cwd, env: { ...env, ...suite.env }, until: Date.now() + share + GRACE_MS, live: false });
    const ran = new Map(suite.ran(String(read(report)).replace(/[^\n]*$/, ''), root).map((x) => [x.file, x]));
    for (const f of now) {
      const x = ran.get(f);
      if (x) times.data[f] = x.ms;
      if (x?.failed) fail(f, '');
      else if (x?.whole) pass(f, x.ms, x.skipped ? `, ${x.skipped} of ${x.tests} skipped here` : '');
      else if (r.code === null) cut.push(f);
      else fail(f, 'it did not run to its end');
    }
    if (r.code) say(r.out.split('\n').filter((l) => !/^\d\d:\d\d \+\d+( ~\d+)?( -\d+)?: (?!.*\[E\])/.test(l)).join('\n'));
  };

  const started = Date.now();
  try {
    await Promise.all([...checks.filter((c) => c.stage === 'node').map(check), nodeTests()]);
    const app = checks.filter((c) => c.stage === 'app');
    if (failed.length) { cut.push(...left.app.map((t) => t.file)); skipped.push(...app.map((c) => c.name)); } else await Promise.all([...app.map(check), appTests()]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    passed.save();
    times.save();
  }

  say(`\n${secs(Date.now() - started)}. Passed: ${ok.length}. Failed: ${failed.length}${failed.length ? ` (${failed.join(', ')})` : ''}.`);
  if (before.length) say(`Not run again, passed before and nothing they read has changed: ${before.length}.`);
  if (cut.length) say(`NOT CHECKED HERE: ${count(cut.length, 'related test file')}, ${failed.length ? 'stopped at the first failure' : 'the time was over'}: ${some(cut)}.`);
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
  return failed.length ? 1 : 0;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  process.exitCode = await main(resolve(import.meta.dirname, '..'), process.argv.slice(2));
}
