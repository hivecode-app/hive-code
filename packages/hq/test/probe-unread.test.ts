// A probe that can't read is told (probe-unread.ts), a run that never returns is such a round, and a command whose other
// side hangs ends on the server by itself (probe-ssh.ts bounded).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { q, runSsh } from '../src/nodes.ts';
import { setSpawnerEnabled } from '../src/spawner.ts';
import { bounded, boundedCommand, cleanupOnEnd, probeSsh, remoteSeconds } from '../src/probe-ssh.ts';
import { registerProbeKinds, runLimitMs, type ProbeOutcome, type ProbeSpec } from '../src/probes.ts';
import { clusterScript } from '../src/root-signals.ts';
import { makeEnv, until } from './helpers.ts';

const ARGS = ['-o', 'BatchMode=yes', '-i', '/k', 'root@h'];
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** A fake `ssh` that runs the command in a session of its own, as sshd does: killing ssh here doesn't reach it. And a `kubectl` whose
 *  `logs` prints nothing and never ends. Every process of the "server" that matters writes its pid. */
async function server(fn: (pids: () => number[], dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'probe-ssh-'));
  const path = process.env.PATH, shell = process.env.SHELL;
  const pids = () => existsSync(join(dir, 'pids')) ? readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(Number) : [];
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh'), `#!/bin/bash\nsetsid --wait bash -c "\${@: -1}"\n`);
    writeFileSync(join(bin, 'kubectl'), `#!/bin/bash\ncase "$*" in *logs*) echo $$ >> ${dir}/pids; exec sleep 600 ;; *) echo "kubectl $*" ;; esac\n`);
    writeFileSync(join(bin, 'awk'), `#!/bin/bash\necho $$ >> ${dir}/pids\nexec cat\n`);
    for (const f of ['ssh', 'kubectl', 'awk']) chmodSync(join(bin, f), 0o755);
    process.env.PATH = `${bin}:${path}`;
    process.env.SHELL = '/bin/bash';
    setSpawnerEnabled(false);
    await fn(pids, dir);
  } finally {
    setSpawnerEnabled(true);
    process.env.PATH = path;
    if (shell == null) delete process.env.SHELL; else process.env.SHELL = shell;
    for (const p of pids()) try { process.kill(p, 'SIGKILL'); } catch { /* gone, as it should be */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

const LOGS = `bash -c ${q(`set -o pipefail; kubectl logs --since=60s deploy/gw | awk '{print "it'"'"'s " $1}'`)}`;

test('probe ssh: a kubectl logs that prints nothing and never ends is ended on the server, the awk after the pipe too', async () => {
  await server(async (pids) => {
    // ssh alone, as it was: it is killed here, and both stay there.
    await assert.rejects(runSsh([...ARGS, LOGS], undefined, 1_000), /ssh killed \(SIGKILL\)/);
    assert.equal(pids().length, 2);
    assert.ok(pids().every(alive), 'the two processes that stayed on the master');
    for (const p of pids()) process.kill(p, 'SIGKILL');
    await assert.rejects(probeSsh([...ARGS, LOGS], undefined, 2_000), /אין תשובה תוך 1 שניות, והפקודה נעצרה על השרת/);
    assert.equal(pids().length, 4, 'it ran');
    await until(() => !pids().some(alive), 'nothing left on the server');
  });
});

test('probe ssh: a command that answers is as it was: output, stdin, exit code and its own error', async () => {
  await server(async () => {
    assert.equal(await probeSsh([...ARGS, `kubectl get "a b"`], undefined, 20_000), 'kubectl get a b\n');
    assert.equal(await probeSsh([...ARGS, 'bash', '-s'], `printf '%s' "$(( 2 + 3 ))"; [[ a == a ]] && echo ok`, 20_000), '5ok\n');
    await assert.rejects(probeSsh([...ARGS, `echo "it's broken" >&2; exit 3`], undefined, 20_000), (e: Error & { code?: number }) => e.message === "it's broken" && e.code === 3);
    // A `timeout` of its own that ran out is its own.
    await assert.rejects(probeSsh([...ARGS, 'timeout 1 sleep 60'], undefined, 20_000), (e: Error & { code?: number }) => e.message === 'ssh exit 124' && e.code === 124);
  });
});

test('probe ssh: a script that is ended cleans up after itself (its EXIT trap runs), and one that ignores TERM is killed', async () => {
  await server(async (pids, dir) => {
    const t = join(dir, 'scratch');
    await assert.rejects(probeSsh([...ARGS, 'bash -s'], `mkdir ${t}; ${cleanupOnEnd(`rm -rf ${t}`)}\necho $$ >> ${dir}/pids; sleep 600 & sleep 600`, 4_000), /נעצרה על השרת/);
    await until(() => !existsSync(t) && !pids().some(alive), 'cleaned');
    await assert.rejects(runSsh([...ARGS, boundedCommand(`trap '' TERM; echo $$ >> ${dir}/pids; while :; do sleep 0.2; done`, 1)], undefined, 20_000), { code: 137 });
    await until(() => !pids().some(alive), 'killed');
  });
});

test('probe ssh: the cluster script that is ended in the middle deletes its temporary directory, in bash, and its two traps in sh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-ssh-'));
  try {
    // A kubectl with one node, whose metrics never come: the script waits for its background reads, with its directory there.
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'kubectl'), `#!/bin/sh\ncase "$*" in *proxy/metrics*) : > "$TMPDIR.ready"; exec sleep 600 ;; "get nodes"*) printf 'n1\\tv1\\n' ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
    const reads = `T=$(mktemp -d)\n${cleanupOnEnd('rm -rf "$T"')}\nfor n in 1 2; do ( m=$(: > "$TMPDIR.ready"; sleep 600 | cat); printf x > "$T/$n" ) & done\nwait`;
    // `timeout` sends TERM twice, close together. Many at once, since a single run seldom shows it.
    const left = await Promise.all(Array.from({ length: 48 }, async (_, i) => {
      const t = join(dir, `t${i}`);
      mkdirSync(t);
      const cmd = i % 2 ? ['sh', '-c', reads] : ['bash', '-c', clusterScript({ ssh: 'x', identityFile: null, ignore: [] })];
      const c = spawn('setsid', ['--wait', 'timeout', '-k', '10', '3', ...cmd], { stdio: 'ignore', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: t } });
      await new Promise((r) => c.on('close', r));
      return existsSync(`${t}.ready`) ? readdirSync(t).length : null; // null: its time was up before it got there
    }));
    for (const half of [0, 1]) assert.ok(left.some((n, i) => i % 2 === half && n !== null), 'some got there');
    assert.deepEqual(left.map((n, i) => (n ? `${i % 2 ? 'sh' : 'bash'} ${i}` : null)).filter(Boolean), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('probe ssh: a server with no `timeout`, or one without -k, runs the command as ssh alone would; the login shell reads only plain words', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-ssh-'));
  try {
    const sh = spawnSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(sh, join(dir, 'sh'));
    const run = () => spawnSync(sh, ['-c', boundedCommand(`read x; echo "got $x"; echo it"'"s >&2; exit 3`, 5)], { encoding: 'utf8', input: 'in\n', env: { PATH: dir, SHELL: sh } });
    for (const timeout of [null, '#!/bin/sh\necho "timeout: illegal option -- k" >&2\nexit 125\n']) {
      if (timeout) writeFileSync(join(dir, 'timeout'), timeout, { mode: 0o755 });
      const r = run();
      assert.deepEqual([r.status, r.stdout, r.stderr], [3, 'got in\n', "it's\n"], timeout ?? 'none');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // A `timeout` whose check ran out is there: the server is only slow.
  const slow = mkdtempSync(join(tmpdir(), 'probe-ssh-'));
  try {
    writeFileSync(join(slow, 'timeout'), '#!/bin/sh\n[ "$4" = true ] && exit 124\necho limited\n', { mode: 0o755 });
    assert.equal(spawnSync('/bin/sh', ['-c', boundedCommand('echo plain', 5)], { encoding: 'utf8', env: { PATH: `${slow}:${process.env.PATH}`, SHELL: '/bin/sh' } }).stdout, 'limited\n');
  } finally { rmSync(slow, { recursive: true, force: true }); }
  // fish and csh have no ${x:-y}: outside the single quotes there is nothing for the login shell to expand.
  assert.doesNotMatch(boundedCommand('df -P /', 5).replace(/'[^']*'/g, ''), /[$`{}"]/);
});

test('probe ssh: the host is found after any option of ssh that a command has', () => {
  const seen = (args: string[]) => { let got: string[] = []; void bounded(async (a) => { got = a; return ''; })(args, undefined, 10_000); return got; };
  for (const opts of [['-p', '2222'], ['-p2222'], ['-l', 'me', '-J', 'jump'], ['-tt', '-4'], ['-Tp', '22'], ['-oBatchMode=yes'], ['--']])
    assert.deepEqual(seen([...opts, 'h', 'df']), [...opts, 'h', boundedCommand('df', 8)], opts.join(' '));
  assert.deepEqual(seen(['-N', 'h', 'df']), ['-N', 'h', 'df'], 'no command of ours: left alone');
});

test('probe ssh: the time on the server is under the time here, whatever the timeout', () => {
  for (const [ms, s] of [[30_000, 25], [15_000, 12], [10_000, 8], [45_000, 40], [240_000, 235], [1_000, 1]] as const) assert.equal(remoteSeconds(ms), s);
  assert.equal(spawnSync('sh', ['-c', boundedCommand(`printf %s 'a b'`, 5)], { encoding: 'utf8' }).stdout, 'a b', 'a login shell that is not bash');
});

test('probe ssh: a command ended by KILL over OpenSSH is 255 with no code: no answer in its time; an early 255 is ssh\'s own', async () => {
  const run = (ms: number) => bounded(async () => { await new Promise((r) => setTimeout(r, ms)); throw Object.assign(new Error('ssh exit 255'), { code: 255 }); });
  await assert.rejects(run(1_000)([...ARGS, 'x'], undefined, 2_000), (e: Error & { code?: number }) => e.message === 'אין תשובה תוך 1 שניות: ssh exit 255' && e.code === 137);
  await assert.rejects(run(0)([...ARGS, 'x'], undefined, 2_000), { message: 'ssh exit 255', code: 255 });
});

// ---- the message

const MIN = 60_000;
type FakeKind = ProbeSpec & { says?: string };
registerProbeKinds([
  { kind: 'fake_log', parse: (r) => ({ fields: { says: String(r.fake_log) } }), run: async () => ({ ok: true, status: null, latencyMs: 1, error: null }),
    unread: (p) => ({ what: (p as FakeKind).says!, host: 'root@h1', cc: ['yoav', 'nobody-there'] }) },
  { kind: 'fake_own', parse: () => ({ fields: {} }), run: async () => ({ ok: true, status: null, latencyMs: 1, error: null }), ownMessages: true },
  { kind: 'fake_ownblind', parse: () => ({ fields: {} }), run: async () => ({ ok: true, status: null, latencyMs: 1, error: null }), ownBlind: true },
  { kind: 'fake_prepare', parse: () => ({ fields: {} }), run: async () => ({ ok: true, status: null, latencyMs: 1, error: null }), prepare: () => { throw new Error('prepare broke'); } },
]);
const entry = (id: string, rest: string) => `  - {id: ${id}, ${rest}, every: 1m}`;
const charter = (...entries: string[]) => ({ lumo: `# lumo\n\n\`\`\`yaml\nprobes:\n${entries.join('\n')}\n\`\`\`\n` });
const GW = entry('gw', 'fake_log: כישלונות שליחה בשער הוואטסאפ');

/** An hq whose probes answer as `read` says, a minute a round. `said`: what the lead, and the others, were told of it. */
async function rounds(entries: string[], read: (key: string, round: number) => Partial<ProbeOutcome> | 'hang' | 'throw') {
  const env = await makeEnv({ projects: charter(...entries) });
  const { hq, clock } = env;
  hq.probes.reload();
  let round = 0;
  hq.probes.limitMs = () => 20;
  hq.probes.run = (p) => {
    const o = read(p.key, round);
    if (o === 'hang') return new Promise(() => { /* never */ });
    if (o === 'throw') return Promise.reject(new Error('נשבר'));
    return Promise.resolve({ ok: true, status: null, latencyMs: 1, error: null, ...o });
  };
  const said = () => hq.store.db.prepare("SELECT id, to_identity AS who, kind, priority, body FROM messages WHERE id LIKE 'probes-%' ORDER BY rowid").all() as { id: string; who: string; kind: string; priority: string; body: string }[];
  const go = async (n: number) => { for (let i = 0; i < n; i++) { await hq.probes.tick(); round++; clock.advance(MIN); } };
  return { env, hq, said, go };
}
const NO = { ok: false, unknown: true, error: 'ssh killed (SIGKILL)' };

test('unread: ten minutes with no answer is one message with what is not seen and since when, and one more when it reads again', async () => {
  let blind = true;
  const t = await rounds([GW], () => blind ? NO : {});
  try {
    await t.go(10);
    assert.deepEqual(t.said(), [], 'under ten minutes');
    await t.go(30);
    const lead = t.hq.cfg.monitoringLeadId;
    assert.deepEqual(t.said().map((m) => [m.who, m.kind, m.priority]), [[lead, 'probe_anomaly', 'next'], ['yoav', 'system', 'next']], 'once, and a copy to its cc that exists');
    const tz = (await import('../src/timezone.ts')).readTimeZone(t.hq.cfg.companyDir);
    const since = (await import('../src/timezone.ts')).hhmm(Date.UTC(2026, 9, 20, 9, 0, 0), tz);
    assert.match(t.said()[0]!.body, new RegExp(`^לא רואים כישלונות שליחה בשער הוואטסאפ מ-${since}\\. השרת: root@h1\\.\\nהבדיקה lumo/gw .*11 סבבים ברצף.*ssh killed`));
    assert.equal(t.hq.probes.state('lumo/gw')?.anomaly_open ?? 0, 0, 'no fault of the service');
    assert.equal((t.hq.probes.summary()[0] as { unread_since?: number }).unread_since, Date.UTC(2026, 9, 20, 9, 0, 0));
    assert.ok(!t.said().some((m) => m.who === 'owner'));
    blind = false;
    await t.go(5);
    assert.equal(t.said().length, 4);
    assert.match(t.said()[2]!.body, /^רואים שוב כישלונות שליחה בשער הוואטסאפ מ-/);
    assert.equal((t.hq.probes.summary()[0] as { unread_since?: number }).unread_since, undefined);
  } finally { await t.env.cleanup(); }
});

test('unread: a run that never returns, or throws, is a round with no answer, and holds neither the other probes nor its own next round', async () => {
  for (const how of ['hang', 'throw'] as const) {
    const t = await rounds([GW, entry('b', 'fake_log: ב')], (key) => key === 'lumo/gw' ? how : {});
    try {
      await t.go(12);
      assert.match(t.said()[0]!.body, how === 'hang' ? /11 סבבים ברצף. השגיאה האחרונה: הקריאה לא חזרה/ : /11 סבבים ברצף. השגיאה האחרונה: נשבר/);
      const n = (k: string) => (t.hq.store.db.prepare('SELECT count(*) AS n FROM probe_results WHERE probe_id = ?').get(k) as { n: number }).n;
      assert.equal(n('lumo/b'), 12, 'the other one is recorded every round');
    } finally { await t.env.cleanup(); }
  }
});

test('unread: a read in the middle starts over; a round that was read and only has nothing to count is a read', async () => {
  const t = await rounds([GW], (_k, r) => r % 9 === 8 ? {} : NO);
  const held = await rounds([GW], () => ({ ...NO, held: true }));
  try {
    await t.go(40);
    await held.go(40);
    assert.deepEqual([t.said(), held.said()], [[], []]);
  } finally { await t.env.cleanup(); await held.env.cleanup(); }
});

test('unread: a kind that tells of its own blindness is left to it, and so is Alertmanager', async () => {
  const t = await rounds([entry('own', 'fake_own: x'), entry('ownblind', 'fake_ownblind: x'), entry('am', 'alertmanager: root@h1, namespaces: [prod]')],
    (k) => k === 'lumo/am' ? { ...NO, alerts: { prod: { error: 'ssh' } } } : NO);
  try {
    await t.go(20);
    assert.deepEqual(t.said(), []);
  } finally { await t.env.cleanup(); }
});

test('unread: a server that stopped answering is one message for all its probes, and one when they are back', async () => {
  let blind = true;
  const ids = ['a', 'b', 'c'];
  const t = await rounds([...ids.map((x) => entry(x, `fake_log: דבר-${x}`)), entry('disk', 'disk: "root@h2:/", max_percent: 80')],
    (k, r) => blind && r >= (k === 'lumo/c' ? 5 : 0) || (!blind && k === 'lumo/b' && r < 24) ? NO : {});
  try {
    await t.go(20);
    const lead = () => t.said().filter((m) => m.kind !== 'system' || !m.id.includes('-cc-'));
    assert.equal(lead().length, 1, 'c began later and is in the same message');
    assert.match(lead()[0]!.body, /^4 בדיקות לא מצליחות לקרוא\./);
    for (const x of [...ids.map((i) => `דבר-${i}`), 'אם הדיסק מתמלא', 'h2']) assert.ok(lead()[0]!.body.includes(x), x);
    assert.ok(!t.said()[1]!.body.includes('הדיסק'), 'a copy has only its own');
    blind = false;
    await t.go(10);
    assert.deepEqual(lead().slice(1).map((m) => m.body.split('\n')[0]!.slice(0, 24)).length, 2, 'the disk of the other server at once, and the three together when the last is back');
    assert.match(lead()[2]!.body, /^3 בדיקות חזרו לקרוא/);
  } finally { await t.env.cleanup(); }
});

test('unread: told is kept over a restart, and a probe taken out of the charter is forgotten', async () => {
  const t = await rounds([GW], () => NO);
  try {
    await t.go(12);
    const n = t.said().length;
    const probes = t.hq.probes.probes;
    t.hq.probes.probes = [];
    await t.go(1);
    assert.equal(JSON.parse(t.hq.store.getMeta('probes.unread')!)['lumo/gw'], undefined);
    t.hq.probes.probes = probes;
    await t.go(5);
    assert.equal(t.said().length, n);
  } finally { await t.env.cleanup(); }
});

test('unread: a round of the root signals that never returns is told, and the next one starts', async () => {
  const env = await makeEnv({ projects: charter(entry('roots', 'cluster: root@h1')) });
  try {
    const { hq, clock } = env;
    hq.probes.reload();
    let n = 0;
    hq.probes.limitMs = () => 5;
    hq.probes.roots.round = () => { n++; return new Promise(() => { /* never */ }); };
    for (let i = 0; i < 13; i++) { await hq.probes.clusterRound(hq.probes.probes[0]!, clock.now()); await hq.probes.tick(); clock.advance(MIN); }
    assert.ok(n >= 13);
    const said = hq.store.db.prepare("SELECT body FROM messages WHERE id LIKE 'probes-unread-%'").all() as { body: string }[];
    assert.equal(said.length, 1);
    assert.match(said[0]!.body, /^לא רואים את אותות השורש של הקלאסטר/);
  } finally { await env.cleanup(); }
});

test('unread: a kind whose `prepare` throws is a round with no answer, and the other probes are recorded', async () => {
  const t = await rounds([GW, entry('p', 'fake_prepare: x')], () => ({}));
  try {
    await t.go(1);
    const rows = t.hq.store.db.prepare('SELECT probe_id, ok, error FROM probe_results ORDER BY probe_id').all() as { probe_id: string; ok: number | null; error: string | null }[];
    assert.ok(rows.some((r) => r.probe_id === 'lumo/gw' && r.ok === 1), 'the other one is recorded');
    assert.match(JSON.stringify(JSON.parse(t.hq.store.getMeta('probes.unread')!)['lumo/p']), /prepare broke/);
  } finally { await t.env.cleanup(); }
});

test('unread: what a given-up round of the root signals reads later is dropped', async () => {
  const env = await makeEnv({ projects: charter(entry('roots', 'cluster: root@h1')) });
  try {
    const { hq } = env, { roots } = hq.probes;
    hq.probes.reload();
    const answers: ((text: string) => void)[] = [];
    let judged = 0;
    roots.observe = () => { judged++; return []; };
    roots.collect = () => new Promise((r) => { answers.push(r); });
    hq.probes.limitMs = () => 5;
    await hq.probes.clusterRound(hq.probes.probes[0]!);
    answers[0]!('');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hq.store.getMeta('roots.unknown.lumo/roots') ?? null, null, 'not counted');
    assert.equal(judged, 0);
    hq.probes.limitMs = () => 20_000;
    const inTime = hq.probes.clusterRound(hq.probes.probes[0]!);
    answers[1]!('');
    await inTime;
    assert.equal(hq.store.getMeta('roots.unknown.lumo/roots'), '1', 'the same answer in time is');
  } finally { await env.cleanup(); }
});

test('unread: a run is given up well after its own timeout', () => {
  const p = (kind: string, timeoutMs: number) => ({ kind, timeoutMs } as ProbeSpec);
  assert.equal(runLimitMs(p('fake_log', 30_000)), 60_000);
  assert.equal(runLimitMs(p('cluster', 180_000)), 540_000);
});

test('unread: hours in which hq did not probe are not hours it failed to read', async () => {
  const t = await rounds([GW], () => NO);
  try {
    await t.go(2);
    t.env.clock.advance(5 * 60 * MIN);
    await t.go(9);
    assert.equal(t.said().length, 0);
    await t.go(4);
    assert.match(t.said()[0]!.body, /לא הצליחה לקרוא 1[01] סבבים ברצף/);
  } finally { await t.env.cleanup(); }
});
