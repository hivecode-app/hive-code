// The test files of company-ci, split over parallel jobs, and the count that each one ran exactly once.
//   node scripts/ci-tests.mjs run <server|scripts|app> <shard>/<shards> --out <dir>   runs its share, and writes what ran
//   node scripts/ci-tests.mjs check <dir>                                            compares what ran with the files in the repo
// No list of files is kept anywhere: a new test file is found here, and one that no suite picks up fails the check.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPORTER = join(import.meta.dirname, 'lib/ran-reporter.mjs');
/** More than the 4 cores of a runner: many tests wait on a process or a timer. */
const PARALLEL = 6;

const node = (flags) => (root, files, report, parallel = PARALLEL) => ({ cwd: root, cmd: process.execPath,
  args: ['--import', './scripts/lib/test-tmp.mjs', '--test', `--test-concurrency=${parallel}`, ...flags,
    '--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${pathToFileURL(REPORTER)}`, `--test-reporter-destination=${report}`, ...files] });

export const SUITES = {
  server: { files: /^packages\/[^/]+\/test\/.*\.test\.ts$/, env: { HQ_SCAN_GUARD: '1' }, command: node(['--experimental-strip-types']), ran: nodeRan },
  scripts: { files: /^scripts\/[^/]+\.test\.mjs$/, command: node([]), ran: nodeRan },
  // The layout fixtures are a day at +07 and build their times with local DateTime.
  app: { files: /^packages\/app\/test\/.*_test\.dart$/, env: { TZ: 'Asia/Bangkok' }, ran: flutterRan,
    command: (root, files, report, parallel = PARALLEL) => ({ cwd: join(root, 'packages/app'), cmd: 'flutter',
      args: ['test', '-j', String(parallel), '--file-reporter', `json:${report}`, ...files.map((f) => relative('packages/app', f))] }) },
};

/** Any file that looks like a test, in a suite or not. The two directories need a phone, and never ran here. */
const isTest = (f) => /\.test\.[cm]?[jt]sx?$/.test(f) || (/_test\.dart$/.test(f) && !/^packages\/app\/(integration_test|test_driver)\//.test(f));

export const testFiles = (root) => execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0').filter(isTest).sort();

/** The largest file first, each to the shard with the least so far: the size stands for the time. */
export function split(files, shards, size) {
  const out = Array.from({ length: shards }, () => ({ total: 0, files: [] }));
  for (const f of [...files].sort((a, b) => size(b) - size(a) || (a < b ? -1 : 1))) {
    const least = out.reduce((a, b) => (b.total < a.total ? b : a));
    least.total += size(f);
    least.files.push(f);
  }
  return out.map((s) => s.files.sort());
}

const lines = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));

function nodeRan(report, root) {
  return lines(report).map((r) => ({ ...r, file: relative(root, r.file) }));
}

/** Flutter's JSON events: a file ran when a test of it ended. The `loading …` entries are hidden, and count only when the file did not load.
 *  An error can also come after its test ended, and then only its own event tells. `whole`: every test of it ended, which is not so in a run that was stopped. */
function flutterRan(report, root) {
  const suites = new Map(); const tests = new Map(); const ran = new Map(); const planned = new Map(); const late = new Set();
  for (const e of lines(report)) {
    if (e.type === 'suite') suites.set(e.suite.id, relative(root, resolve(root, 'packages/app', e.suite.path)));
    else if (e.type === 'group' && e.group.parentID === null) planned.set(e.group.suiteID, e.group.testCount);
    else if (e.type === 'testStart') tests.set(e.test.id, { id: e.test.suiteID, at: e.time });
    else if (e.type === 'error') late.add(tests.get(e.testID)?.id);
    else if (e.type === 'testDone' && (!e.hidden || e.result !== 'success')) {
      const { id, at } = tests.get(e.testID);
      const r = ran.get(id) ?? { file: suites.get(id), tests: 0, skipped: 0, failed: 0, ms: 0 };
      r.tests++;
      r.ms += e.time - at;
      if (e.skipped) r.skipped++;
      if (e.result !== 'success') r.failed++;
      r.whole = r.tests >= planned.get(id);
      ran.set(id, r);
    }
  }
  for (const id of late) if (ran.has(id)) ran.get(id).failed ||= 1;
  return [...ran.values()];
}

export function run(root, name, shard, shards, out) {
  const suite = SUITES[name];
  const files = split(testFiles(root).filter((f) => suite.files.test(f)), shards, (f) => statSync(join(root, f)).size)[shard - 1];
  if (!files.length) throw new Error(`${name} ${shard}/${shards}: no files`);
  mkdirSync(out, { recursive: true });
  const report = join(resolve(out), `report-${name}-${shard}`);
  const { cmd, args, cwd } = suite.command(root, files, report);
  console.log(`${name} ${shard}/${shards}: ${files.length} files`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...suite.env } });
  if (r.error) throw r.error;
  writeFileSync(join(out, `ran-${name}-${shard}.json`), JSON.stringify(suite.ran(readFileSync(report, 'utf8'), root)));
  return r.status ?? 1;
}

/** What is wrong with what ran, a line each. */
export function problems(files, ran) {
  const times = new Map(files.map((f) => [f, 0]));
  const out = [];
  for (const { file } of ran) {
    if (times.has(file)) times.set(file, times.get(file) + 1);
    else out.push(`${file} ran, and is not a test file of the repo`);
  }
  for (const [f, n] of times) if (n !== 1) out.push(n ? `${f} ran ${n} times` : `${f} did not run`);
  return out;
}

export function check(root, dir) {
  const ran = readdirSync(dir).filter((f) => /^ran-.*\.json$/.test(f)).flatMap((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  const files = testFiles(root);
  const found = problems(files, ran);
  for (const [name, { files: mine }] of Object.entries(SUITES)) {
    const of = ran.filter((r) => mine.test(r.file));
    console.log(`${name}: ${of.length} of ${files.filter((f) => mine.test(f)).length} files, ${of.reduce((n, r) => n + r.tests, 0)} tests, ${of.reduce((n, r) => n + r.skipped, 0)} skipped`);
  }
  for (const p of found) console.log(`::error::${p}`);
  return found.length ? 1 : 0;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const [op, ...args] = process.argv.slice(2);
  const root = resolve(import.meta.dirname, '..');
  const shard = /^(\d+)\/(\d+)$/.exec(args[1] ?? '');
  if (op === 'check' && args[0]) process.exitCode = check(root, args[0]);
  else if (op === 'run' && Object.hasOwn(SUITES, args[0] ?? '') && shard && +shard[1] >= 1 && +shard[1] <= +shard[2] && args[2] === '--out' && args[3]) {
    process.exitCode = run(root, args[0], +shard[1], +shard[2], args[3]);
  } else { console.error('usage: ci-tests.mjs run <server|scripts|app> <shard>/<shards> --out <dir> | check <dir>'); process.exitCode = 2; }
}
