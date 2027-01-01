import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until, wakesFor } from './helpers.ts';
import { parseCharterProbes, registerProbeKinds, type ProbeSpec } from '../src/probes.ts';
import { backupKind, parseSize, rcloneArgs, readBackups, runBackupProbe, type BackupSpec, type RcloneRun } from '../src/backup-probe.ts';

registerProbeKinds([backupKind]);

const H = 3_600_000;
const NOW = Date.parse('2026-12-20T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const file = (Path: string, Size: number, at: number) => ({ Path, Name: Path.split('/').pop(), Size, ModTime: iso(at), IsDir: false });
const charter = (entry: string) => `---\nmonitoring:\n  - ${entry}\n---\n# shop\n`;
const probe = (entry: string): ProbeSpec & { backup?: BackupSpec } => parseCharterProbes('shop', charter(entry))[0]!;

// The Mongo bucket on 20/12: a folder per run, three dumps in each. A run killed half way leaves a folder that is not whole.
const MONGO = '{id: mongo, backup: "b2:mongo-bucket", max_age: 13h, settle: 1h, parts: {db-a: 3M, db-b: 30M}, fail_after: 1}';
const folder = (name: string, at: number, a: number, b: number) => [file(`${name}/db-a/x.bson.gz`, a, at - 60_000), file(`${name}/db-b/y.bson.gz`, b, at)];

test('backup: the charter entry, its defaults and what makes it unsupported', () => {
  const p = probe(MONGO);
  assert.equal(p.kind, 'backup');
  assert.equal(p.everyMs, 30 * 60_000);
  assert.equal(p.timeoutMs, 120_000);
  assert.deepEqual(p.backup, { target: 'b2:mongo-bucket', via: null, identityFile: null, config: null, unit: 'dir', match: null, minBytes: 0,
    parts: { 'db-a': 3 * 1024 ** 2, 'db-b': 30 * 1024 ** 2 }, settleMs: H, maxAgeMs: 13 * H, since: null });
  assert.deepEqual(rcloneArgs(p.backup!), ['lsjson', '-R', '--files-only', '--no-mimetype', '--fast-list', 'b2:mongo-bucket']);
  const f = probe('{id: f, backup: "gd:Backups/x", unit: file, match: "^x-\\\\d{4}-\\\\d\\\\d-\\\\d\\\\d\\\\.archive\\\\.gz$", min_bytes: 10M, max_age: 26h, rclone_config: /etc/hq/rclone.conf}');
  assert.equal(f.kind, 'backup');
  assert.equal(f.backup!.config, '/etc/hq/rclone.conf');
  assert.equal(f.backup!.minBytes, 10 * 1024 ** 2);
  const bad = (e: string) => probe(e).reason;
  assert.match(bad('{id: a, backup: "b2:x"}')!, /max_age חובה/);
  assert.match(bad('{id: a, backup: "-x:y", max_age: 1h}')!, /<remote>:<path>/);
  assert.match(bad('{id: a, backup: "b2:x y", max_age: 1h}')!, /<remote>:<path>/);
  assert.match(bad('{id: a, backup: "b2:../x", max_age: 1h}')!, /<remote>:<path>/);
  assert.match(bad('{id: a, backup: "b2:x", max_age: 1h, unit: file, parts: [backup.info]}')!, /parts/);
  assert.match(bad('{id: a, backup: "b2:x", max_age: 1h, parts: {a: lots}}')!, /parts/);
  assert.match(bad('{id: a, backup: "b2:x", max_age: 1h, match: "("}')!, /match/);
  assert.match(bad('{id: a, backup: "b2:x", max_age: 1h, via: root@h, rclone_config: ~/r.conf}')!, /rclone_config/);
  assert.match(bad('{id: a, backup: "b2:x", max_age: 1h, http: "https://x"}')!, /כמה סוגים/);
  assert.equal(probe('{id: a, backup: "b2:x", max_age: 1h, parts: [backup.info]}').backup!.parts['backup.info'], 0);
  assert.deepEqual([parseSize('3G'), parseSize('500M'), parseSize(1024), parseSize('2GiB'), parseSize('x')], [3 * 1024 ** 3, 500 * 1024 ** 2, 1024, 2 * 1024 ** 3, NaN]);
});

test('backup: the newest whole folder counts; one short of a part, too small or still being written is the evidence, not the backup', () => {
  const s = probe(MONGO).backup!;
  const list = [
    ...folder('2026-12-19_21-33', NOW - 14.5 * H, 5 << 20, 40 << 20),
    ...folder('2026-12-20_09-34', NOW - 2.5 * H, 5 << 20, 1 << 20),   // killed half way: db-b short
    file('2026-12-20_11-44/db-a/x.bson.gz', 5 << 20, NOW - 16 * 60_000),  // no db-b at all
    file('stray.txt', 1, NOW),                                            // right under the target: no backup's
  ];
  const r = readBackups(s, JSON.stringify(list), NOW)!;
  assert.equal(r.units, 3);
  assert.equal(r.whole, 1);
  assert.equal(r.newest!.name, '2026-12-19_21-33');
  assert.equal(r.partial!.name, '2026-12-20_11-44');
  assert.match(r.partial!.lacks, /אין db-b/);
  // Whole but its last file 30 minutes old: still being uploaded.
  const writing = readBackups(s, JSON.stringify(folder('2026-12-20_11-30', NOW - 30 * 60_000, 5 << 20, 40 << 20)), NOW)!;
  assert.equal(writing.newest, null);
  assert.match(writing.partial!.lacks, /עוד נכתב/);
  assert.equal(readBackups(s, '{"not": "a list"}', NOW), null);
  // One entry without a time doesn't blind the whole listing: skipped, and counted.
  const odd = readBackups(s, JSON.stringify([{ Path: 'a/b', ModTime: 'never' }, ...folder('2026-12-20_09-34', NOW - 2.5 * H, 5 << 20, 40 << 20)]), NOW)!;
  assert.equal(odd.skipped, 1);
  assert.equal(odd.newest!.name, '2026-12-20_09-34');
});

test('backup: unit file with match and min_bytes', () => {
  const s = probe('{id: f, backup: "b2:bk/mongo-main", unit: file, match: "^mongo-main-.*\\\\.archive\\\\.gz$", min_bytes: 1G, max_age: 26h}').backup!;
  const r = readBackups(s, JSON.stringify([
    file('mongo-main-2026-12-19.archive.gz', 4 * 1024 ** 3, NOW - 34 * H),
    file('mongo-main-2026-12-20.archive.gz', 200 << 20, NOW - 10 * H),     // cut short
    file('notes.txt', 1, NOW),
  ]), NOW)!;
  assert.equal(r.units, 2, 'notes.txt does not match');
  assert.equal(r.newest!.name, 'mongo-main-2026-12-19.archive.gz');
  assert.match(r.partial!.lacks, /פחות מ-min_bytes/);
});

test('backup: fresh, stale, empty and unreadable; only no answer is unknown', async () => {
  const p = probe(MONGO);
  const with_ = (r: Awaited<ReturnType<RcloneRun>>): RcloneRun => async () => r;
  const fresh = await runBackupProbe(p, NOW, with_({ out: JSON.stringify(folder('2026-12-20_09-34', NOW - 2.5 * H, 5 << 20, 40 << 20)) }));
  assert.equal(fresh.ok, true);
  assert.equal(fresh.ageMs, 2.5 * H);
  assert.equal(fresh.newest, '2026-12-20_09-34');
  assert.equal(fresh.error, null);
  // The run of 17/12 09:31 was the last whole one, and the four after it broke half way.
  const stale = await runBackupProbe(p, NOW, with_({ out: JSON.stringify([...folder('2026-12-17_09-31', NOW - 74.5 * H, 5 << 20, 40 << 20),
    ...folder('2026-12-20_09-34', NOW - 2.5 * H, 5 << 20, 1 << 20)]) }));
  assert.equal(stale.ok, false);
  assert.equal(stale.unknown, undefined);
  assert.match(stale.error!, /הגיבוי השלם האחרון ב-b2:mongo-bucket הוא 2026-12-17_09-31 מ-17\/12 \d\d:\d\d, לפני 3d 2h \(הסף 13h\)/);
  assert.match(stale.error!, /2026-12-20_09-34 .* לא שלם: db-b 1\.0MB מתוך 30\.0MB לפחות/);
  const empty = await runBackupProbe(p, NOW, with_({ error: 'directory not found', code: 3, unknown: false }));
  assert.equal(empty.ok, false);
  assert.match(empty.error!, /אין ב-b2:mongo-bucket גיבוי שלם \(0 תיקיות, שלם הוא db-a לפחות 3\.0MB, db-b לפחות 30\.0MB\)/);
  const denied = await runBackupProbe(p, NOW, with_({ error: 'Failed to lsjson: 401 bad_auth_token', code: 1, unknown: false }));
  assert.equal(denied.ok, false);
  assert.equal(denied.unknown, undefined, 'a key that stopped working is a failure: the probe must not go blind quietly');
  assert.match(denied.error!, /rclone לא קרא את b2:mongo-bucket \(exit 1\): .*bad_auth_token/);
  const noSsh = await runBackupProbe(p, NOW, with_({ error: 'ssh אל root@h: Connection refused', code: 255, unknown: true }));
  assert.equal(noSsh.unknown, true);
  const garbage = await runBackupProbe(p, NOW, with_({ out: 'Usage: rclone' }));
  assert.equal(garbage.unknown, true);
});

test('backup: since, a new backup is not late before its first run is due', async () => {
  const p = probe('{id: n, backup: "b2:bk/new", unit: file, max_age: 26h, since: "2026-12-22T02:00:00+02:00"}');
  const none: RcloneRun = async () => ({ out: '[]' });
  const at = Date.parse('2026-12-22T00:00:00Z');
  assert.equal((await runBackupProbe(p, NOW, none)).ok, true, 'before it starts');
  assert.equal((await runBackupProbe(p, at + 20 * H, none)).ok, true, 'its first run may still come');
  const late = await runBackupProbe(p, at + 27 * H, none);
  assert.equal(late.ok, false);
  assert.match(late.error!, /אין ב-b2:bk\/new גיבוי שלם/);
  assert.match(probe('{id: n, backup: "b2:x", max_age: 1h, since: soon}').reason!, /since/);
});

test('backup in hq: unknown in a row past max_age is told once as blindness, and once when it reads again', async () => {
  const env = await makeEnv({ projects: { shop: charter('{id: m, backup: "b2:mongo-bucket", max_age: 2h, every: 30m}') } });
  const { hq, clock } = env;
  try {
    let answer = false;
    hq.probes.run = (p) => runBackupProbe(p, clock.now(), async () => answer
      ? { out: JSON.stringify(folder('2026-12-20_09-34', clock.now() - H, 5 << 20, 40 << 20)) }
      : { error: 'לא ענה תוך 120 שניות', code: null, unknown: true });
    const toRotem = () => hq.store.db.prepare(`SELECT kind, body FROM messages WHERE to_identity = 'rotem' AND id LIKE 'probe-shop/m-%' ORDER BY created_at`).all() as { kind: string; body: string }[];
    const round = async () => { await hq.probes.tick(); await until(() => !hq.probes.ctx.inflight.size); clock.advance(31 * 60_000); };
    for (let i = 0; i < 4; i++) await round();   // 0, 31, 62, 93 minutes: under 2h
    assert.equal(toRotem().length, 0, 'not before max_age');
    for (let i = 0; i < 3; i++) await round();   // past 2h, and on
    assert.equal(toRotem().length, 1, 'once');
    assert.equal(toRotem()[0]!.kind, 'probe_anomaly');
    assert.match(toRotem()[0]!.body, /shop\/m לא מצליח לקרוא את b2:mongo-bucket כבר 2h \d+m, יותר מהסף של הגיבוי \(2h\)/);
    assert.match(toRotem()[0]!.body, /לא ענה תוך 120 שניות/);
    answer = true;
    await round();
    assert.equal(toRotem().length, 2);
    assert.match(toRotem()[1]!.body, /shop\/m קורא שוב את b2:mongo-bucket, והגיבוי טרי/);
    assert.deepEqual(wakesFor(hq, 'probe-shop/m-%'), { waits: 1, wakes: 1 }, 'only the fault wakes');
  } finally { await env.cleanup(); }
});

test('backup in hq: read on its own every 30 minutes, a stale backup reaches the monitoring lead once, recovery is a note, the summary shows the age', async () => {
  const env = await makeEnv({ projects: { shop: charter(MONGO) } });
  const { hq, clock } = env;
  try {
    let list = folder('2026-12-17_09-31', clock.now() - 74 * H, 5 << 20, 40 << 20);
    const reads: number[] = [];
    hq.probes.run = (p) => { reads.push(clock.now()); return runBackupProbe(p, clock.now(), async () => ({ out: JSON.stringify(list) })); };
    const toRotem = () => hq.store.db.prepare(`SELECT kind, body FROM messages WHERE to_identity = 'rotem' AND id LIKE 'probe-shop/mongo-%' ORDER BY created_at`).all() as { kind: string; body: string }[];
    await hq.probes.tick();
    await until(() => toRotem().length === 1);
    assert.equal(toRotem()[0]!.kind, 'probe_anomaly');
    assert.match(toRotem()[0]!.body, /חריגה בפרודקשן: shop\/mongo \(גיבוי ב-b2:mongo-bucket: הגיבוי השלם האחרון ותיק מ-13h\)/);
    assert.match(toRotem()[0]!.body, /2026-12-17_09-31/);
    const sum = () => hq.probes.summary().find((x) => x.key === 'shop/mongo') as Record<string, unknown>;
    assert.equal(sum().backup, 'b2:mongo-bucket');
    assert.equal((sum().last_backup as { newest: string }).newest, '2026-12-17_09-31');
    clock.advance(10 * 60_000);
    await hq.probes.tick();
    assert.equal(reads.length, 1, 'not again before every');
    clock.advance(21 * 60_000);
    list = folder('2026-12-20_12-00', clock.now() - 2 * H, 5 << 20, 40 << 20);
    await hq.probes.tick();
    await until(() => toRotem().length === 2);
    assert.match(toRotem()[1]!.body, /shop\/mongo חזר לתקין: הגיבוי השלם האחרון ב-b2:mongo-bucket הוא 2026-12-20_12-00, לפני 2h/);
    assert.deepEqual(wakesFor(hq, 'probe-shop/mongo-%'), { waits: 1, wakes: 1 }, 'only the fault wakes');
    assert.equal((sum().last_backup as { age_ms: number }).age_ms, 2 * H);
  } finally { await env.cleanup(); }
});
