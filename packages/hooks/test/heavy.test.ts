import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectMerges, heavyCall, queued, scan } from '../src/index.ts';
import { kindOf } from '../src/heavy.ts';

const what = (c: string) => scan(c)?.what ?? null;

test('known heavy commands are found, with the class to reserve', () => {
  assert.equal(what('flutter test'), 'flutter test');
  assert.equal(scan('cd packages/app && flutter test --coverage')?.class, 'test-full');
  assert.equal(what('./gradlew assembleDebug'), 'gradlew');
  assert.equal(what('cd android && GRADLE_OPTS=-Xmx2g ./gradlew bundleRelease'), 'gradlew');
  assert.equal(what('docker build -t x .'), 'docker build');
  assert.equal(what('docker compose -f a.yml up -d'), 'docker compose up');
  assert.equal(what('docker-compose up'), 'docker-compose up');
  assert.equal(what('bash -c "flutter test"'), 'flutter test');
  assert.equal(what('flock /tmp/flutter-test.lock flutter test'), 'flutter test', 'a flock is not a reservation');
  assert.equal(what('timeout 20m ./gradlew build'), 'gradlew');
  // task 1547: what ran unreserved at 07:12 on 08/11
  assert.equal(what('cd bridge && go vet ./...'), 'go vet ./...');
  assert.equal(scan('go test -race ./internal/...')?.class, 'build', 'not test-full: that one waits for every flutter test');
  assert.equal(what('go -C bridge vet ./...'), 'go vet ./...');
  assert.equal(scan('go build ./...')?.class, 'build');
  assert.equal(what('cargo test --release'), 'cargo test');
  assert.equal(what('cargo +nightly build'), 'cargo build');
});

test('company-run, focused tests and other commands pass', () => {
  assert.equal(what('company-run --lease lease-3 -- flutter test'), null);
  assert.equal(what('~/.local/bin/company-run --lease lease-3 -- ./gradlew build'), null);
  assert.equal(what('flutter test test/widget/chat_test.dart'), null);
  assert.equal(what('flutter test --plain-name "chat sends"'), null);
  assert.equal(what('flutter analyze'), null);
  assert.equal(what('docker ps'), null);
  assert.equal(what('docker compose down'), null);
  assert.equal(what('echo "flutter test" > notes.txt'), null);
  assert.equal(what('git commit -m "docker build fix"'), null);
  assert.equal(what('go test ./internal/bridge -run TestSend'), null, 'one package is a focused run');
  assert.equal(what('go vet .'), null);
  assert.equal(what('go mod tidy'), null);
  assert.equal(what('company-run --lease lease-4 -- go vet ./...'), null);
  assert.equal(what('cargo fmt'), null);
});

// Task 2477: a worker on ci-host built the APK on hq-host over ssh, word for word, and its daemons stayed there.
test('flutter build, and a heavy command run over ssh, are found with the machine they run on', () => {
  const cmd = `ssh hq-host 'cd ~/projects/small-apps/.worktrees/t2468-apk && ~/flutter/bin/flutter pub get >/dev/null 2>&1; cd apps/puzzle_he && nice -n 10 timeout 1500 ~/flutter/bin/flutter build apk --release 2>&1 | tail -4'`;
  assert.deepEqual(scan(cmd), { class: 'build', what: 'flutter build apk', host: 'hq-host' });
  assert.deepEqual(scan('flutter build appbundle --release'), { class: 'build', what: 'flutter build appbundle' });
  assert.equal(what('flutter --no-version-check build apk'), 'flutter build apk');
  assert.equal(what('nice -n 10 ./gradlew build'), 'gradlew', "nice's value is not the command");
  assert.equal(what('sudo -u builder -H ./gradlew build'), 'gradlew');
  assert.equal(what('gradle assembleRelease'), 'gradle');
  assert.equal(scan('ssh -i ~/.ssh/k -p 2222 -o BatchMode=yes ran@hq-host "./gradlew assembleDebug"')?.host, 'hq-host');
  assert.equal(what('flutter build --help'), null);
  assert.equal(what('ssh hq-host uptime'), null);
  assert.equal(what('ssh hq-host'), null, 'an interactive ssh runs nothing yet');
  assert.equal(what(`ssh hq-host '~/projects/agent-company/scripts/company-run --lease lease-9 -- flutter build apk'`), null);
  assert.match(queued(cmd)!.command!, /^9>&2 company-run --status-fd 9 --class build --machine hq-host -- ssh hq-host /);
});

// Task 2269: what ran unreserved on hq-host on 17–19/11 (the transcripts of the shifts), word for word.
test('full runs of jest, vitest, playwright, node --test, pytest and npm test scripts are heavy', () => {
  assert.equal(what('cd backend && npm test 2>&1 | tail -30'), 'npm test');
  assert.equal(scan('TZ=Asia/Jerusalem npm test 2>&1')?.class, 'test-full');
  assert.equal(what('npm test > /tmp/t2190/test_app.log 2>&1'), 'npm test', 'a redirect target is not a test file');
  assert.equal(what('npm --prefix backend test'), 'npm test');
  assert.equal(what('npm run test:unit 2>&1'), 'npm run test:unit');
  assert.equal(what('pnpm test'), 'pnpm test');
  assert.equal(what('yarn jest --ci'), 'jest');
  assert.equal(what('timeout 2400 npx jest --maxWorkers=2 > /tmp/t2241/test.log 2>&1'), 'jest');
  assert.equal(what('cd backend && npx jest 2>&1 | tail -60 > /tmp/t2259-test.log'), 'jest');
  assert.equal(what('TZ=Asia/Jerusalem npx jest src/__tests__/v2 --maxWorkers=3 --silent 2>&1'), 'jest', 'a test tree, not one file');
  assert.equal(what('npx jest --runInBand > /tmp/t2154/test2.log 2>&1'), 'jest');
  assert.equal(what('timeout 300 npx --prefix backend jest --rootDir backend $(ls backend/src/__tests__/v2/*.test.ts)'), 'jest', 'a list built at run time');
  assert.equal(what('npx vitest run 2>&1'), 'vitest');
  assert.equal(what('NWS_API=http://127.0.0.1:5887 STAGING_DB=nws_t2187 WEB_PORT=5188 npx playwright test 2>&1'), 'playwright test');
  assert.equal(scan('npx playwright test')?.class, 'smoke');
  assert.equal(what("node --test --experimental-strip-types 'packages/*/test/**/*.test.ts'"), 'node --test');
  assert.equal(what('HQ_PROBE_KIT=x node --test company/local/hq-probes/test/*.test.ts 2>&1'), 'node --test');
  assert.equal(what('pytest'), 'pytest');
  assert.equal(what('python3 -m pytest tests/'), 'pytest');
  assert.equal(what('uv run pytest -x'), 'pytest');
  assert.equal(what('flutter test > /tmp/t2269/out.log 2>&1'), 'flutter test', 'the log path is not a test path');
});

test('go with a list of packages instead of ./... is heavy; one package or a test name is not', () => {
  assert.equal(what('go test ./internal/app/ ./internal/send/ ./internal/users/ ./internal/matcher/ 2>&1'), 'go test (4 packages)');
  assert.equal(scan('go vet ./ride ./sameclaim ./relays')?.class, 'build');
  assert.equal(what('timeout 900 go test ./relay ./bridge -count=1 2>&1'), 'go test (2 packages)', 'the whole tests of two packages');
  assert.equal(what('go test $(go list ./... | grep -v /e2e)'), 'go test $(go list)');
  assert.equal(what("go test -count=1 -run 'TestPersonal' ./relay ./bridge"), null, 'a test name narrows it');
  assert.equal(what('go vet ./cmd/fake ./cmd/load'), null);
  assert.equal(what("nice go test -count=1 -run 'TestUnknownSave|TestPlainRepeat' . 2>&1 | tail -30"), null);
  assert.equal(what('go vet -tags postgres .'), null, '-tags takes a value, it is not a package');
});

test('focused runs of the same runners pass', () => {
  assert.equal(what('npx jest src/__tests__/v2/submit.test.ts -t "races" 2>&1 | grep -E "^Tests:"'), null);
  assert.equal(what('npx jest --silent src/__tests__/v2/admin10.test.ts src/__tests__/v2/shift14.test.ts'), null);
  assert.equal(what('TZ=Asia/Jerusalem npx jest src/__tests__/v2/admin10 2>&1'), null, 'a jest pattern that names one file');
  assert.equal(what('for f in a b; do npx jest $f 2>&1; done'), null);
  assert.equal(what('npx vitest run test/mock.test.ts -t "taken topic group" --reporter verbose'), null);
  assert.equal(what('npx vitest run -t "card submit followed"'), null);
  assert.equal(what('npx playwright test e2e/ads.spec.ts:24 e2e/login.spec.ts:98 --project=phone'), null);
  assert.equal(what('npx playwright test -g "wrong password"'), null);
  assert.equal(what('npx playwright test --list'), null);
  assert.equal(what('node --test --experimental-strip-types packages/hooks/test/heavy.test.ts'), null);
  assert.equal(what('node --test --test-name-pattern="v24" test/nodes.test.ts'), null);
  assert.equal(what('npm test -- src/foo.test.ts'), null);
  assert.equal(what('npm run test:unit -- -t "sends"'), null);
  assert.equal(what('python3 -m pytest tests/test_api.py::test_send -q'), null);
  assert.equal(what('pytest -k send'), null);
  assert.equal(what('npx jest --config jest.config.ts'), 'jest', 'a config file is not a test file');
  assert.equal(what('npm ci'), null);
  assert.equal(what('npm run build'), null);
  assert.equal(what('yarn install'), null);
  assert.equal(what('npx tsc --noEmit -p .'), null);
  assert.equal(what('cat backend/jest.config.json'), null);
  assert.equal(what('pgrep -af jest'), null);
  assert.equal(what('git commit -m "npm test passes"'), null);
});

// Task 3608: what ran on 22/12 with no reminder while the main server stood at a load of 34 on 8 cores.
test('tsx and ts-node with --test are node --test; three test files or more are a full run, two or a test name are not', () => {
  assert.equal(what("tsx --test 'src/**/*.test.ts'"), 'tsx --test');
  assert.equal(scan('npx tsx --test --test-timeout=60000 test/*.test.ts 2>&1 | tail -3')?.class, 'test-full');
  assert.equal(what("npx tsx --import ./test/setup-env.ts --test 'test/**/*.test.ts'"), 'tsx --test', 'the --import file is not a test file');
  assert.equal(what('npx ts-node --test test/'), 'ts-node --test');
  assert.equal(what('timeout 150 npx tsx --test test/subscriptions.test.ts > /tmp/subs.out 2>&1'), null);
  assert.equal(what('npx tsx --test --test-name-pattern=dispute test/*.test.ts'), null);
  assert.equal(what('npx tsx scripts/seed.ts'), null, 'no --test: a script');
  assert.equal(what('node --test --test-concurrency=3 test/start-guard.test.ts test/nodes.test.ts test/leases.test.ts test/resources.test.ts'), 'node --test');
  assert.equal(what('node --test test/a.test.ts test/b.test.ts'), null, 'two files');
  assert.equal(scan('npx jest src/a.test.ts src/b.test.ts src/c.test.ts')?.class, 'test-files', 'a few files do not wait for a full run to end');
  assert.equal(scan('flutter test test/a_test.dart test/b_test.dart test/c_test.dart')?.class, 'test-files');
  assert.equal(scan(`node --test ${Array.from({ length: 11 }, (_, i) => `test/f${i}.test.ts`).join(' ')}`)?.class, 'test-full', 'eleven files weigh as the full run');
  assert.equal(scan("npx jest a.test.ts b.test.ts c.test.ts 'src/**/*.test.ts'")?.class, 'test-full');
  assert.equal(what('node --test test/a.test.ts test/b.test.ts test/c.test.ts --test-name-pattern x'), null, 'a test name narrows it, wherever it stands');
  assert.equal(what('npx jest src/a.test.ts src/b.test.ts src/c.test.ts'), 'jest');
  assert.equal(what('npm test -- a.test.ts b.test.ts c.test.ts'), 'npm test');
  assert.equal(what('pytest tests/a.py tests/b.py tests/c.py'), 'pytest');
  assert.equal(what('tsx --test test/{a,b,c}.test.ts'), 'tsx --test', 'the shell makes three of it');
  assert.equal(what('tsx --test test/{a,b}.test.ts'), null);
  assert.equal(what('pytest tests/a.py tests/b.py --ignore tests/c.py'), null, 'the --ignore file is not run');
  assert.equal(what('pytest tests/a.py::x tests/b.py::y tests/c.py::z'), null, 'single tests');
  assert.equal(what('npx playwright test e2e/a.spec.ts:1 e2e/b.spec.ts:2 e2e/c.spec.ts:3'), null, 'single tests by line');
  assert.equal(what('flutter test test/a_test.dart test/b_test.dart test/c_test.dart'), 'flutter test');
  assert.equal(what('flutter test test/a_test.dart test/b_test.dart'), null);
  assert.equal(what('flutter test test/a_test.dart test/b_test.dart test/c_test.dart --name sends'), null);
});

// The review of task 2269: a flag the lists do not know, and the package managers' own forms.
test('a value after an unknown flag does not make a full run focused; package managers and go flags in their other forms', () => {
  assert.equal(what('npx playwright test --retries 2'), 'playwright test');
  assert.equal(what('npx jest --testTimeout 30000'), 'jest');
  assert.equal(what('npx vitest run --someNewFlag forks'), 'vitest', 'a flag nobody listed: its value is not a filter');
  assert.equal(what('npx jest --someNewFlag x src/a.test.ts'), null, 'a test file is focused whatever comes before it');
  assert.equal(what('npx jest --silent admin10'), null, 'a known flag without a value');
  assert.equal(what('npm test -- admin10'), null, 'what follows the script is read as the runner reads it');
  assert.equal(what('pytest --co -q'), null);
  assert.equal(what('go test --run TestX ./a ./b'), null);
  assert.equal(what('go test -cpuprofile cpu.out ./a ./b'), 'go test (2 packages)');
  assert.equal(what('go test -run=TestX -cpuprofile cpu.out ./a ./b'), null);
  assert.equal(what('yarn workspace web test'), 'yarn test');
  assert.equal(what('pnpm -w test'), 'pnpm test');
  assert.equal(scan('npm run e2e')?.class, 'smoke');
  assert.equal(what('yarn workspace web build'), null);
});

const RUN = (cls: string) => `9>&2 company-run --status-fd 9 --class ${cls} -- `;
const put = (c: string) => queued(c)?.command;

test('every heavy part of a command goes into the queue where it stands, and nothing else changes', () => {
  assert.equal(put('npm test 2>&1 | tail -5'), `${RUN('test-full')}npm test 2>&1 | tail -5`);
  assert.equal(put('cd a && FOO=1 timeout 20m ./gradlew assembleDebug > x.log 2>&1 && echo ok'),
    `cd a && FOO=1 ${RUN('build')}timeout 20m ./gradlew assembleDebug > x.log 2>&1 && echo ok`, 'the wait is not in the timeout');
  assert.equal(put('for d in a b; do npx jest; done'), `for d in a b; do ${RUN('test-full')}npx jest; done`);
  assert.equal(put('if ! flutter test; then npm run e2e; fi'), `if ! ${RUN('test-full')}flutter test; then ${RUN('smoke')}npm run e2e; fi`);
  assert.equal(put('out=$(npm test 2>&1); echo "x $(docker build .)"'), `out=$(${RUN('test-full')}npm test 2>&1); echo "x $(${RUN('docker')}docker build .)"`);
  assert.equal(put('bash -lc "cd x; flutter test"'), `${RUN('test-full')}bash -lc "cd x; flutter test"`);
  assert.equal(put('time npm test'), `time ${RUN('test-full')}npm test`, '`time` is the shell\'s own');
  assert.equal(put('ls | xargs -n 3 npx jest'), `ls | ${RUN('test-full')}xargs -n 3 npx jest`);
  assert.equal(put('cat <<EOF\nnpm test\nEOF\nnpm test'), `cat <<EOF\nnpm test\nEOF\n${RUN('test-full')}npm test`, 'the text of a heredoc is not a command');
  for (const c of ['ls', 'npx jest a.test.ts', 'git commit -m "npm test"', './gradlew --stop', 'bash run.sh', 'company-run --lease lease-3 -- npm test']) assert.equal(queued(c), null, c);
});

test('a command the worker put under company-run itself stays as it is (the class is company-run\'s to set), and gets the time to wait', () => {
  for (const c of ['company-run -- npm test', 'cd a; company-run --class smoke -- ./gradlew build', 'company-run --class=mine -- npm test', 'company-run -- ./load.sh', 'company-run -- ssh h "docker build ."']) {
    const r = heavyCall({ command: c }, false)!;
    assert.deepEqual(r.input, { command: c, timeout: 600_000 }, c);
  }
  assert.equal(queued('company-run -- npx jest a.test.ts'), null, 'it does not wait');
});

test('kindOf: what company-run was given, by its arguments', () => {
  assert.equal(kindOf(['jest', 'a.test.ts'])!.class, 'focused');
  assert.equal(kindOf(['jest', 'a.test.ts', 'b.test.ts', 'c.test.ts'])!.class, 'test-files');
  assert.equal(kindOf(['node', '--test', 'packages/*/test/**/*.test.ts', 'a.test.ts'])!.class, 'test-full', 'a glob is the full run');
  assert.equal(kindOf(['flutter', 'test', 'test/a_test.dart'])!.class, 'focused');
  assert.equal(kindOf(['go', 'test', './pkg'])!.class, 'focused');
  assert.deepEqual(kindOf(['ssh', 'h', 'docker build .']), { class: 'docker', what: 'docker build', host: 'h' });
  assert.equal(kindOf(['./all-tests.sh']), null);
});

test('other ways to write a heavy command go into the queue too; `--help` does not', () => {
  assert.equal(put('function f { npm test; }; f'), `function f { ${RUN('test-full')}npm test; }; f`);
  assert.equal(put('bash <<EOF\nnpm test\nEOF\nls'), `${RUN('test-full')}bash <<EOF\nnpm test\nEOF\nls`);
  assert.equal(put("sudo bash -s <<'EOF'\ndocker build .\nEOF"), `${RUN('docker')}sudo bash -s <<'EOF'\ndocker build .\nEOF`);
  assert.equal(put('ssh h2 <<EOF\ndocker build .\nEOF'), `9>&2 company-run --status-fd 9 --class docker --machine h2 -- ssh h2 <<EOF\ndocker build .\nEOF`);
  assert.equal(put("ssh h2 bash -s <<'EOF'\ndocker build .\nEOF"), `9>&2 company-run --status-fd 9 --class docker --machine h2 -- ssh h2 bash -s <<'EOF'\ndocker build .\nEOF`);
  for (const c of ["ssh h2 'bash -s' <<'EOF'\ndocker build .\nEOF", 'ssh h2 bash -se <<EOF\ndocker build .\nEOF']) assert.equal(put(c), `9>&2 company-run --status-fd 9 --class docker --machine h2 -- ${c}`);
  for (const c of ['bash -euo pipefail <<EOF\nnpm test\nEOF', 'find . -name "*.test.ts" -exec npx jest {} +', 'find . -name "*.test.ts" -exec npx jest {} \\;']) assert.equal(put(c), RUN('test-full') + c);
  assert.equal(put('company-run -- echo $(npm test)'), `company-run -- echo $(${RUN('test-full')}npm test)`);
  assert.equal(put('find . -name pubspec.yaml -execdir flutter test \\;'), `${RUN('test-full')}find . -name pubspec.yaml -execdir flutter test \\;`);
  for (const c of ['docker build --help', 'flutter test --help', 'cat <<EOF | tee x\nnpm test\nEOF', 'bash run.sh <<EOF\nnpm test\nEOF', 'ssh h2 "cat > x" <<EOF\nnpm test\nEOF', 'find . -name "*.ts"']) assert.equal(queued(c), null, c);
});

test('a heavy command that cannot be put in the queue is refused, with the line to run', () => {
  assert.equal(put('eval "npm test"'), null);
  const r = heavyCall({ command: 'eval "npm test"' }, false)!;
  assert.equal(r.input, null);
  assert.match(r.text, /`company-run --class test-full -- <command>`/);
});

test('the call keeps its other fields; Claude gets time for the wait, Codex is told to stay until the end', () => {
  const fg = heavyCall({ command: 'npm test', description: 'x', timeout: 5000 }, false)!;
  assert.deepEqual(fg.input, { command: `${RUN('test-full')}npm test`, description: 'x', timeout: 600_000 });
  assert.equal(heavyCall({ command: 'npm test', run_in_background: true }, false)!.input!.timeout, 7_200_000);
  const codex = heavyCall({ command: 'npm test' }, true)!;
  assert.deepEqual(codex.input, { command: `${RUN('test-full')}npm test` });
  assert.match(codex.text, /Keep polling/);
});

test('company-run hides nothing from the merge gate and the guard', () => {
  assert.equal(detectMerges('company-run --class build -- gh pr merge 7 -R a/b --squash', '/w').length, 1);
  assert.equal(detectMerges('/x/scripts/company-run -- gh pr merge 7 -R a/b --squash', '/w').length, 1);
});

const CLI = new URL('../src/cli.ts', import.meta.url).pathname;
function runCli(stdin: string, e: Record<string, string>): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'hook', 'PreToolUse'], { env: { PATH: process.env.PATH ?? '', ...e }, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(stdin);
  });
}

test('CLI: a heavy Bash comes back changed, with a spool event; company-run is silent; Codex gets its allow', async () => {
  const state = mkdtempSync(join(tmpdir(), 'heavy-test-'));
  const e = { COMPANY_STATE_DIR: state, COMPANY_SHIFT: 'ron-2', COMPANY_REPO: '/nonexistent/repo', HOME: tmpdir() };
  const call = (command: string, more = {}, env: Record<string, string> = e) => runCli(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: tmpdir(), ...more }), env);
  const out = (r: { stdout: string }) => (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: { command: string }; additionalContext: string } }).hookSpecificOutput;
  const hit = await call('flutter test');
  assert.equal(hit.code, 0);
  assert.equal(out(hit).permissionDecision, undefined, 'an allow would skip the checks of auto mode');
  assert.equal(out(hit).updatedInput!.command, `${RUN('test-full')}flutter test`);
  assert.match(out(hit).additionalContext, /waits for its turn/);
  assert.equal(out(await call('flutter test', { turn_id: 't' })).permissionDecision, 'allow');
  assert.equal((await call('company-run --lease lease-1 -- flutter test')).stdout, '');
  assert.equal(out(await call('eval "flutter test"')).permissionDecision, 'deny');
  assert.equal((await call('flutter test', {}, { COMPANY_STATE_DIR: state, HOME: tmpdir() })).stdout, '', 'outside a shift there is no queue');
  const spool = join(state, 'shifts', 'ron-2', 'spool');
  const lines = readdirSync(spool).flatMap((f) => readFileSync(join(spool, f), 'utf8').split('\n').filter(Boolean)).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), Array(3).fill('PreToolUse.heavy-queued'));
  assert.equal(lines[0].payload.class, 'test-full');
});
