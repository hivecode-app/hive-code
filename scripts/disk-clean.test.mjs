import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, symlinkSync, readFileSync, rmSync, openSync, closeSync, chmodSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickTmp, byName, heldUnder, parseBytes, clean, cleanTaskTmp, wholeMachine, TMP_MARK, taskOf, taskIn, rootCache } from './disk-clean.mjs';

const made = [];
const mkdtemp = (prefix) => { const d = mkdtempSync(prefix); made.push(d); return d; };
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const e = (name, recent = false) => ({ name, recent });

test('pickTmp: משימה פתוחה או שנסגרה לפני פחות מיממה נשארת; סגורה ישנה נמחקת', () => {
  const closed = new Set([121, 49, 9]);
  const out = pickTmp([e('t121'), e('t347'), e('rev49'), e('task-400'), e('t1.1'), e('rev218-ci.log'), e('audit-1'), e('other'), e('t9', true), e('audit-2', true)], closed);
  assert.deepEqual(out, ['t121', 'rev49', 'audit-1']);
});

test('parseBytes', () => {
  assert.equal(parseBytes('Total reclaimed space: 1.5GB'), 1.5 * 1024 ** 3);
  assert.equal(parseBytes('0B'), 0);
  assert.equal(parseBytes('אין'), null);
});

test('clean מוחק רק /tmp ישן של משימה סגורה, לא נוגע בסימלינק ובפתוחה', async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const old = new Date(Date.now() - 3 * 86400_000);
  for (const n of ['t121', 't347', 'audit-x', 'keepme']) {
    mkdirSync(join(tmp, n)); writeFileSync(join(tmp, n, 'f'), 'x'.repeat(5000));
    utimesSync(join(tmp, n, 'f'), old, old); utimesSync(join(tmp, n), old, old);
  }
  symlinkSync(join(tmp, 'keepme'), join(tmp, 't500'));
  writeFileSync(join(tmp, 't121.1'), 'file'); utimesSync(join(tmp, 't121.1'), old, old);
  const r = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [121], tmpOnly: true, proc: null }); // only the step of tasks
  assert.equal(existsSync(join(tmp, 't121')), false);
  assert.equal(existsSync(join(tmp, 'audit-x')), false);
  assert.equal(existsSync(join(tmp, 't347')), true);
  assert.equal(existsSync(join(tmp, 'keepme')), true);
  assert.equal(existsSync(join(tmp, 't500')), true);
  assert.equal(existsSync(join(tmp, 't121.1')), false, 'גם קובץ של משימה סגורה (t1553-build.log)');
  assert.ok(r.steps.find((s) => s.name.startsWith('/tmp')));
  const dry = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [121], dryRun: true, tmpOnly: true });
  assert.equal(dry.dry, true);
});

test('בלי רשימת משימות פתוחות ובלי hq.db: מדלגים על /tmp', async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  mkdirSync(join(tmp, 't121'));
  const old = new Date(Date.now() - 3 * 86400_000); utimesSync(join(tmp, 't121'), old, old);
  await clean({ tmp, home, stateDir: join(home, 's'), dryRun: true, tmpOnly: true });
  const r = await clean({ tmp, home, stateDir: join(home, 's'), tmpOnly: true });
  assert.equal(existsSync(join(tmp, 't121')), true);
  assert.match(r.steps.find((s) => s.name === '/tmp של משימות').note, /מדלג/);
});

test('docker: שלבי הניקוי מדווחים את שינוי הדיסק בפועל, מדמון מדומה', async () => {
  const dir = mkdtemp(join(tmpdir(), 'dcd-'));
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$1" in
  info) echo 29.1.3;;
  builder) printf 'ID\\tRECLAIMABLE\\nabc\\ttrue\\nTotal:\\t2GB\\n';;
  image) echo 'Total reclaimed space: 1GB';;
esac
`, { mode: 0o755 });
  let u = 10 * 1024 ** 3;
  const usedFn = () => (u -= 1024 ** 3); // every call looks like 1GB went away
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const r = await clean({ tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: bin, usedFn, tmpOnly: true });
  const cache = r.steps.find((s) => s.name === 'docker build cache');
  const img = r.steps.find((s) => s.name === 'docker images');
  assert.equal(cache.freed, 1024 ** 3);
  assert.match(cache.note, /docker דיווח 2\.0GB, הדיסק כולו \(לא רק docker\) השתנה ב-1\.0GB/);
  assert.match(img.note, /docker דיווח 1\.0GB/);
  const calls = readFileSync(join(dir, 'calls'), 'utf8');
  assert.match(calls, /builder prune -af --filter until=6h/);
  assert.match(calls, /image prune -af --filter until=24h/);
});

test('docker: דמון לא נגיש נרשם כשלב docker עם הערה, בלי ניקוי', async () => {
  const dir = mkdtemp(join(tmpdir(), 'dcd-'));
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh\necho "permission denied on docker.sock" >&2\nexit 1\n`, { mode: 0o755 });
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const r = await clean({ tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: bin, tmpOnly: true });
  assert.match(r.steps.find((s) => s.name === 'docker').note, /הדמון לא נגיש.*permission denied/);
});

test('docker: בלי docker במכונה אין שלב docker ואין כשל', async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const r = await clean({ tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: join(home, 'no-docker'), tmpOnly: true });
  assert.equal(r.steps.some((s) => s.name.startsWith('docker')), false);
});

test('docker: prune שנכשל נרשם עם השגיאה', async () => {
  const dir = mkdtemp(join(tmpdir(), 'dcd-'));
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh\ncase "$1" in info) echo 29.1.3;; *) echo "boom" >&2; exit 1;; esac\n`, { mode: 0o755 });
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const r = await clean({ tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: bin, usedFn: () => 0, tmpOnly: true });
  assert.match(r.steps.find((s) => s.name === 'docker images').note, /נכשל: boom/);
});

/** A docker with volumes: `ls` honours the two filters, and `rm` refuses one that is in use. Each: { name, anon, used, at }. */
function fakeVolumes(volumes) {
  const dir = mkdtemp(join(tmpdir(), 'dcv-'));
  for (const v of volumes) writeFileSync(join(dir, `${v.name}.at`), `${v.name}\t${v.at}\n`);
  const listed = volumes.filter((v) => v.anon && !v.used).map((v) => v.name).join('\n');
  writeFileSync(join(dir, 'listed'), listed ? `${listed}\n` : '');
  writeFileSync(join(dir, 'all'), `${volumes.filter((v) => !v.used).map((v) => v.name).join('\n')}\n`);
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh
d=$(dirname "$0"); echo "$*" >> "$d/calls"
case "$1 $2" in
  "info "*) echo 29.8.0;;
  "volume ls") case "$*" in *dangling=true*label=com.docker.volume.anonymous*) cat "$d/listed";; *) cat "$d/all";; esac;;
  "volume inspect") shift 4; for v; do cat "$d/$v.at"; done;;
  "volume rm") shift 2; rc=0; for v; do if [ -e "$d/$v.busy" ]; then echo "Error response from daemon: remove $v: volume is in use" >&2; rc=1; else rm "$d/$v.at"; echo "$v"; fi; done; exit $rc;;
esac
`, { mode: 0o755 });
  return { bin, dir, left: () => volumes.map((v) => v.name).filter((n) => existsSync(join(dir, `${n}.at`))), calls: () => readFileSync(join(dir, 'calls'), 'utf8') };
}

test('docker volumes: אנונימי שלא בשימוש מעל 24 שעות נמחק; בעל שם, בשימוש, חדש ובלי תאריך נשארים (משימה 3730)', async () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const d = fakeVolumes([
    { name: 'old1', anon: true, at: '2026-12-22T12:59:00+01:00' }, // 24 hours and a minute: the zone counts
    { name: 'old2', anon: true, at: '2026-11-11T11:07:14+01:00' },
    { name: 'fresh', anon: true, at: '2026-12-22T13:01:00+01:00' },
    { name: 'used', anon: true, used: true, at: '2026-11-11T11:07:14+01:00' },
    { name: 'pgdata', at: '2026-11-11T11:07:14+01:00' },
    { name: 'nodate', anon: true, at: '' },
  ]);
  const opts = { tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: d.bin, usedFn: () => 0, tmpOnly: true, now, volumes: true };
  const step = async (o) => (await clean({ ...opts, ...o })).steps.find((s) => s.name === 'docker volumes');
  assert.equal(await step({ volumes: undefined }), undefined, 'בלי volumes השלב לא רץ');
  assert.match((await step({ dryRun: true })).note, /^2 היו נמחקים/);
  assert.equal(d.left().length, 6, 'dry-run לא מוחק');
  let u = 5 * 1024 ** 3;
  const s = await step({ usedFn: () => (u -= 1024 ** 3) });
  assert.deepEqual(d.left(), ['fresh', 'used', 'pgdata', 'nodate']);
  assert.match(s.note, /^2 נמחקו/);
  assert.equal(s.freed, 1024 ** 3);
  assert.doesNotMatch(d.calls(), /volume prune|volume rm.* (-f|--force)/);
});

test('docker volumes: volume שנכנס לשימוש אחרי הרשימה מסורב ונרשם, והשאר נמחקים (משימה 3730)', async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const at = '2026-11-11T11:07:14+01:00';
  const d = fakeVolumes([{ name: 'taken', anon: true, at }, { name: 'free', anon: true, at }]);
  writeFileSync(join(d.dir, 'taken.busy'), '');
  const r = await clean({ tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: d.bin, usedFn: () => 0, tmpOnly: true, volumes: true });
  assert.deepEqual(d.left(), ['taken']);
  assert.match(r.steps.find((s) => s.name === 'docker volumes').note, /^1 נמחקו.*1 לא נמחקו \(.*in use/);
});

test('docker logs: לוג של קונטיינר רץ מעל 1GB נחתך ל-0, קטן נשאר, כשלים נרשמים', async () => {
  const dir = mkdtemp(join(tmpdir(), 'dcd-'));
  const bin = join(dir, 'docker');
  // inspect prints what exists and exits 1, as when a --rm container went away after ps
  writeFileSync(bin, `#!/bin/sh
case "$1" in
  info) echo 29.1.3;;
  ps) printf 'c1\\nc2\\nc3\\nc4\\nc5\\nc6\\n';;
  inspect) printf '/big\\t${dir}/big.log\\n/small\\t${dir}/small.log\\n/gone\\t${dir}/gone.log\\n/blank\\t${dir}/blank.log\\n/ro\\t${dir}/ro.big.log\\n/journald\\t\\n'; echo 'error: no such object: c6' >&2; exit 1;;
esac
`, { mode: 0o755 });
  // a fake sudo: it insists on -n, takes the size from the name, records truncate
  const sudo = join(dir, 'sudo');
  writeFileSync(sudo, `#!/bin/sh
[ "$1" = -n ] || { echo "no -n" >&2; exit 9; }
shift
case "$1" in
  stat) case "$4" in *ro.big.log|*/big.log) echo 2147483648;; *small.log) echo 1048576;; *blank.log) echo;; *) echo "no such file" >&2; exit 1;; esac;;
  truncate) case "$4" in *ro.big.log) echo "read-only" >&2; exit 1;; *) echo "$4" >> "${dir}/cut";; esac;;
esac
`, { mode: 0o755 });
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const r = await clean({ tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: bin, sudoBin: sudo, usedFn: () => 0, tmpOnly: true });
  const step = r.steps.find((s) => s.name === 'docker logs');
  assert.equal(step.freed, 2 * 1024 ** 3);
  assert.match(step.note, /^נחתכו: \/big 2\.0GB · לא נחתכו: \/ro 2\.0GB \(read-only\) · לא נבדקו: inspect \(error: no such object: c6\), \/gone \(no such file\), \/blank \(אין גודל\)$/);
  assert.equal(readFileSync(join(dir, 'cut'), 'utf8'), `${join(dir, 'big.log')}\n`);
  const dry = await clean({ tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: bin, sudoBin: sudo, dryRun: true, tmpOnly: true });
  assert.equal(dry.steps.find((s) => s.name === 'docker logs').note, 'dry-run');
  assert.equal(readFileSync(join(dir, 'cut'), 'utf8').split('\n').length, 2, 'dry-run לא חותך');
});

test('docker logs: inspect שנכשל בלי פלט נרשם, לא "אין לוג"', async () => {
  const dir = mkdtemp(join(tmpdir(), 'dcd-'));
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh\ncase "$1" in info) echo 29.1.3;; ps) echo c1;; inspect) echo "daemon gone" >&2; exit 1;; esac\n`, { mode: 0o755 });
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const r = await clean({ tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], dockerBin: bin, sudoBin: join(dir, 'no-sudo'), usedFn: () => 0, tmpOnly: true });
  assert.equal(r.steps.find((s) => s.name === 'docker logs').note, 'docker inspect נכשל: daemon gone');
});

test('byName: לא שמות של שירות חי, של המערכת, של משימות או ה-caches עצמם', () => {
  const ok = ['hq-abc', 'mongo-mem-x', 'f.log', 'rev-112', 'lumo_bg_deliveryAB'];
  const no = ['.X11-unix', '.com.google.Chrome.x', 'systemd-private-1-x', 'tmux-1001', 'ssh-abc', 'com.google.Chrome.x', 'chrome-personal',
    'playwright-artifacts-1', 't121', 'rev49', 'audit-1', 'claude-1001', 'tsx-1001', 'node-compile-cache'];
  assert.deepEqual(ok.filter((n) => byName(n, 1001)), ok);
  assert.deepEqual(no.filter((n) => byName(n, 1001)), []);
});

test('heldUnder: cwd, קובץ פתוח ו-socket של תהליך חי נחשבים מוחזקים', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  mkdirSync(join(tmp, 'cwd')); mkdirSync(join(tmp, 'sockdir')); mkdirSync(join(tmp, 'open'));
  writeFileSync(join(tmp, 'open', 'f'), 'x');
  const p = spawn('sleep', ['30'], { cwd: join(tmp, 'cwd'), stdio: 'ignore' });
  const fd = openSync(join(tmp, 'open', 'f'), 'r');
  const srv = createServer().listen(join(tmp, 'sockdir', 's'));
  await new Promise((r) => srv.once('listening', r));
  try {
    const h = heldUnder(tmp);
    assert.ok(h.has(join(tmp, 'cwd')), 'cwd');
    assert.ok([...h].some((x) => x.startsWith(join(tmp, 'sockdir'))), 'socket');
    assert.ok(h.has(join(tmp, 'open', 'f')), 'קובץ פתוח');
  } finally { p.kill(); srv.close(); closeSync(fd); }
  assert.equal(heldUnder(tmp, join(tmp, 'no-proc')), null);
});

// ctime cannot be set back, so these run at `now` three days ahead: what is made here is old, and "fresh" is set to then.
const LATER = Date.now() + 3 * 86400_000;

test('clean: פריט ישן ושקט נמחק; קובץ חדש עמוק בפנים, תהליך מחזיק, שירות חי, socket ו-cache שומרים', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const uid = process.getuid();
  const fresh = new Date(LATER);
  const dir = (rel) => { mkdirSync(join(tmp, rel), { recursive: true }); writeFileSync(join(tmp, rel, 'f'), 'x'.repeat(8192)); };
  for (const n of ['hq-leak', 'deep/a/b', 'held', 'systemd-private-x', 'playwright-artifacts-1', '.hidden', `claude-${uid}/old-proj`, `claude-${uid}/new-proj`, 't347']) dir(n);
  writeFileSync(join(tmp, 'deep/a/b/new'), 'x'); utimesSync(join(tmp, 'deep/a/b/new'), fresh, fresh); // fresh, two levels down: all of deep stays
  writeFileSync(join(tmp, `claude-${uid}/new-proj/g`), 'x'); utimesSync(join(tmp, `claude-${uid}/new-proj/g`), fresh, fresh);
  writeFileSync(join(tmp, 'old.log'), 'x');
  const outside = mkdtemp(join(tmpdir(), 'dc-'));
  writeFileSync(join(outside, 'precious'), 'x');
  symlinkSync(outside, join(tmp, 'hq-leak', 'link')); // a link inside an old entry: the link goes, not what it points at
  const srv = createServer().listen(join(tmp, 'live.sock'));
  await new Promise((r) => srv.once('listening', r));
  const p = spawn('sleep', ['30'], { cwd: join(tmp, 'held'), stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 200));
  try {
    const dry = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, dryRun: true, now: LATER });
    assert.equal(existsSync(join(tmp, 'hq-leak')), true, 'dry-run מוחק כלום');
    assert.match(dry.steps.find((s) => s.name === '/tmp ישן').note, /^3 פריטים/);
    const r = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, now: LATER });
    for (const gone of ['hq-leak', 'old.log', `claude-${uid}/old-proj`]) assert.equal(existsSync(join(tmp, gone)), false, gone);
    assert.equal(existsSync(join(outside, 'precious')), true, 'היעד של קישור בפנים נשאר');
    for (const kept of ['deep/a/b/f', 'held', 'systemd-private-x', 'playwright-artifacts-1', '.hidden', 'live.sock', `claude-${uid}/new-proj`, 't347']) assert.equal(existsSync(join(tmp, kept)), true, kept);
    assert.ok(r.steps.find((s) => s.name === '/tmp ישן').freed >= 8192);
  } finally { p.kill(); srv.close(); }
});

test('clean: ctime חדש (עץ ישן שהגיע עכשיו ב-mv או tar) שומר', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const old = new Date(Date.now() - 3 * 86400_000);
  mkdirSync(join(tmp, 'arrived')); writeFileSync(join(tmp, 'arrived', 'f'), 'x');
  utimesSync(join(tmp, 'arrived', 'f'), old, old); utimesSync(join(tmp, 'arrived'), old, old); // mtime old, ctime now
  const r = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true });
  assert.equal(existsSync(join(tmp, 'arrived', 'f')), true);
  assert.match(r.steps.find((s) => s.name === '/tmp ישן').note, /^0 פריטים/);
});

test('clean: מחיקה שנכשלת באמצע נספרת בהערה', { skip: !existsSync('/proc/self/fd') || process.getuid() === 0 }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  mkdirSync(join(tmp, 'stuck', 'ro'), { recursive: true }); writeFileSync(join(tmp, 'stuck', 'ro', 'f'), 'x');
  chmodSync(join(tmp, 'stuck', 'ro'), 0o500);
  try {
    const r = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, now: LATER });
    assert.match(r.steps.find((s) => s.name === '/tmp ישן').note, /^0 פריטים.*1 לא נמחקו עד הסוף \(EACCES\)/);
  } finally { chmodSync(join(tmp, 'stuck', 'ro'), 0o700); }
});

test('clean: mount של קונטיינר docker רץ שומר; ps שנכשל או קונטיינר עם כל /tmp מדלגים על השלב', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  for (const n of ['mounted', 'loose']) { mkdirSync(join(tmp, n)); writeFileSync(join(tmp, n, 'f'), 'x'); }
  const fake = (body) => { const dir = mkdtemp(join(tmpdir(), 'dcd-')); const bin = join(dir, 'docker'); writeFileSync(bin, `#!/bin/sh\ncase "$1" in info) echo 29.1.3;; ${body} esac\n`, { mode: 0o755 }); return bin; };
  const opts = { tmp, home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, now: LATER, usedFn: () => 0, dryRun: true };
  const step = async (bin) => (await clean({ ...opts, dockerBin: bin })).steps.find((s) => s.name === '/tmp ישן').note;
  assert.match(await step(fake('ps) exit 1;;')), /לא ידוע מה קונטיינרים/);
  assert.match(await step(fake(`ps) echo c1;; inspect) echo ${tmp};;`)), /לא ידוע מה קונטיינרים/);
  assert.match(await step(fake('ps) echo c1;; inspect) echo /;;')), /לא ידוע מה קונטיינרים/);
  assert.match(await step(fake('ps) echo c1;; inspect) exit 1;;')), /לא ידוע מה קונטיינרים/);
  const note = await step(fake(`ps) echo c1;; inspect) echo ${join(tmp, 'mounted')}; echo /srv/x;;`));
  assert.match(note, /^1 פריטים.*loose$/);
});

test('taskOf: מספר המשימה בכל מקום בשם (#527), ושמות שאינם של משימה', () => {
  const names = { 'asaf-t1622': 1622, t1517rev: 1517, 't1517-tinode': 1517, t1558apk: 1558, 't1602-apk.96nZ': 1602, 't1602-dl.7Pu9': 1602,
    't1477-gocache': 1477, rev4586: 4586, 'task-400': 400, 'company-t1668': 1668, t121: 121, 'x_t19_y': 19 };
  for (const [n, id] of Object.entries(names)) assert.equal(taskOf(n), id, n);
  for (const n of ['claude-home-t5xTq2', 'mcp-wal-t9aRbO', 'f1-t1gnsT', 'hs-t2lKQC', 'sh-safe-t25xZZ', 'claude-home-t70m7g', 't5', 'nr369', 'tsx-1001', 'tmux-1001', 'v2t3', 'hq-abc', 'claude-1001', 'rev-112', 'node-compile-cache', 'go-build123']) assert.equal(taskOf(n), null, n);
  const closed = new Set([1622, 1517, 1602, 1477]);
  assert.deepEqual(pickTmp(Object.keys(names).map((n) => e(n)), closed), ['asaf-t1622', 't1517rev', 't1517-tinode', 't1602-apk.96nZ', 't1602-dl.7Pu9', 't1477-gocache']);
  assert.equal(byName('asaf-t1622', 1001), false, 'של משימה: נקבע לפי המשימה, לא לפי גיל');
});

test('rootCache: מטמון Go שאינו של משימה', () => {
  assert.deepEqual(['go-build123', 'go-build', 'x-gocache', 't1477-gocache', '.gocache', 'hq-abc'].filter(rootCache), ['go-build123', 'go-build', 'x-gocache']);
});

/** An hq.db with `rows` [id, state, updated_at]. */
async function hqDb(stateDir, rows) {
  const { DatabaseSync } = await import('node:sqlite');
  mkdirSync(stateDir, { recursive: true });
  const db = new DatabaseSync(join(stateDir, 'hq.db'));
  db.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY, state TEXT, updated_at INTEGER)');
  for (const r of rows) db.prepare('INSERT INTO tasks VALUES (?, ?, ?)').run(...r);
  db.close();
}

test('clean: הדיסק מ-80% → /tmp של משימה שנסגרה לפני 3 שעות נמחק; בלי לחץ נשאר יממה', async () => {
  const now = Date.now();
  const make = () => {
    const tmp = mkdtemp(join(tmpdir(), 'dc-'));
    const was = new Date(now - 3 * 3600_000);
    for (const n of ['asaf-t1622', 't1700-apk.x', 't1701']) { mkdirSync(join(tmp, n)); writeFileSync(join(tmp, n, 'f'), 'x'.repeat(5000)); utimesSync(join(tmp, n, 'f'), was, was); utimesSync(join(tmp, n), was, was); }
    return tmp;
  };
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const stateDir = join(home, 's');
  await hqDb(stateDir, [[1622, 'done', now - 3 * 3600_000], [1700, 'done', now - 3 * 3600_000], [1701, 'running', now - 3 * 3600_000]]);
  let tmp = make();
  const calm = await clean({ tmp, home, stateDir, tmpOnly: true, proc: null, pressed: false, now });
  assert.equal(existsSync(join(tmp, 'asaf-t1622')), true, 'בלי לחץ: יממה אחרי סגירה');
  assert.match(calm.steps.find((s) => s.name === '/tmp של משימות').note, /^0 פריטים של משימות שנסגרו לפני יממה/);
  tmp = make();
  const r = await clean({ tmp, home, stateDir, tmpOnly: true, proc: null, pressed: true, now });
  assert.equal(existsSync(join(tmp, 'asaf-t1622')), false);
  assert.equal(existsSync(join(tmp, 't1700-apk.x')), false);
  assert.equal(existsSync(join(tmp, 't1701')), true, 'משימה פתוחה');
  assert.match(r.steps.find((s) => s.name === '/tmp של משימות').note, /^2 פריטים של משימות שנסגרו לפני שעתיים \(הדיסק מעל 80%\)/);
});

test('clean: /tmp של משימה סגורה שתהליך עוד עובד בו נשאר', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const old = new Date(Date.now() - 3 * 86400_000);
  for (const n of ['t121-held', 't121-free']) { mkdirSync(join(tmp, n)); writeFileSync(join(tmp, n, 'f'), 'x'); utimesSync(join(tmp, n, 'f'), old, old); utimesSync(join(tmp, n), old, old); }
  const p = spawn('sleep', ['30'], { cwd: join(tmp, 't121-held'), stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 200));
  try {
    await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [121], tmpOnly: true });
    assert.equal(existsSync(join(tmp, 't121-held')), true);
    assert.equal(existsSync(join(tmp, 't121-free')), false);
  } finally { p.kill(); }
});

test('clean: /tmp של משימה שלא נמחק כולו (קבצים של root בפנים) נמחק דרך sudo -n, ובלי sudo נרשם', { skip: process.getuid() === 0 || !existsSync('/proc/self/fd') }, async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const old = new Date(Date.now() - 3 * 86400_000);
  const make = () => {
    const tmp = mkdtemp(join(tmpdir(), 'dc-'));
    mkdirSync(join(tmp, 't1477-gocache', 'ro'), { recursive: true }); writeFileSync(join(tmp, 't1477-gocache', 'ro', 'f'), 'x');
    utimesSync(join(tmp, 't1477-gocache', 'ro', 'f'), old, old); utimesSync(join(tmp, 't1477-gocache', 'ro'), old, old);
    chmodSync(join(tmp, 't1477-gocache', 'ro'), 0o500); utimesSync(join(tmp, 't1477-gocache'), old, old);
    return tmp;
  };
  const bin = mkdtemp(join(tmpdir(), 'dcs-'));
  // a sudo that can: "root" here is making the tree writable first
  writeFileSync(join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift\nfor a; do last=$a; done\n[ "$1" = rm ] && chmod -R u+rwx "$last"\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(join(bin, 'nosudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });
  let tmp = make();
  const r = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [1477], tmpOnly: true, sudoBin: join(bin, 'sudo') });
  assert.equal(existsSync(join(tmp, 't1477-gocache')), false);
  assert.match(r.steps.find((s) => s.name === '/tmp של משימות').note, /^1 פריטים.*t1477-gocache$/);
  tmp = make();
  try {
    const n = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [1477], tmpOnly: true, sudoBin: join(bin, 'nosudo') });
    assert.equal(existsSync(join(tmp, 't1477-gocache')), true);
    assert.match(n.steps.find((s) => s.name === '/tmp של משימות').note, /^0 פריטים.*לא נמחקו: t1477-gocache \(sudo: a password is required\)/);
  } finally { chmodSync(join(tmp, 't1477-gocache', 'ro'), 0o700); }
});

// root's entries, without being root: the test's own uid stands in for root (rootUid), and "we" are another uid.
test('clean: פריט של root של משימה סגורה: נמחק דרך sudo; בלי sudo, או כשלא ידוע מי מחזיק, נשאר ונרשם בשמו', { skip: !existsSync('/proc/self/fd') }, async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const old = new Date(Date.now() - 3 * 86400_000);
  const make = () => {
    const tmp = mkdtemp(join(tmpdir(), 'dc-'));
    mkdirSync(join(tmp, 't1477-gocache')); writeFileSync(join(tmp, 't1477-gocache', 'f'), 'x');
    utimesSync(join(tmp, 't1477-gocache', 'f'), old, old); utimesSync(join(tmp, 't1477-gocache'), old, old);
    return tmp;
  };
  const bin = mkdtemp(join(tmpdir(), 'dcs-'));
  writeFileSync(join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift\necho "$@" >> "$(dirname "$0")/calls"\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(join(bin, 'nosudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });
  const as = { uid: 99999, rootUid: process.getuid(), closedTasks: [1477], tmpOnly: true, home, stateDir: join(home, 's') };
  const note = (r) => r.steps.find((s) => s.name === '/tmp של משימות').note;

  let tmp = make();
  let r = await clean({ ...as, tmp, sudoBin: join(bin, 'sudo') });
  assert.equal(existsSync(join(tmp, 't1477-gocache')), false);
  assert.match(readFileSync(join(bin, 'calls'), 'utf8'), /^rm -rf --one-file-system -- .*t1477-gocache$/m);

  tmp = make();
  r = await clean({ ...as, tmp, sudoBin: join(bin, 'nosudo') });
  assert.equal(existsSync(join(tmp, 't1477-gocache')), true);
  assert.match(note(r), /^0 פריטים.*לא נמחקו: t1477-gocache \(sudo: a password is required\)/);

  rmSync(join(bin, 'calls'));
  r = await clean({ ...as, tmp, sudoBin: join(bin, 'sudo'), proc: null });
  assert.equal(existsSync(join(tmp, 't1477-gocache')), true, 'לא ידוע מי מחזיק: לא מוחקים כ-root');
  assert.match(note(r), /לא נמחקו: t1477-gocache \(של root, אין \/proc/);
  assert.doesNotMatch(readFileSync(join(bin, 'calls'), 'utf8'), /^rm /m);
});

test('Go build cache: entry שלא השתמשו בו 24 שעות נמחק, חדש וקובץ זר נשארים, והשחרור נספר', async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const cache = join(home, 'gocache');
  const old = new Date(Date.now() - 2 * 86400_000);
  const h = (c) => c.repeat(64);
  mkdirSync(join(cache, 'ab'), { recursive: true }); mkdirSync(join(cache, 'cd'));
  for (const f of [`ab/${h('a')}-d`, `ab/${h('b')}-a`, 'ab/notes.txt', 'trim.txt']) { writeFileSync(join(cache, f), 'x'.repeat(8192)); utimesSync(join(cache, f), old, old); }
  writeFileSync(join(cache, 'cd', `${h('c')}-d`), 'x'.repeat(8192)); // used just now
  symlinkSync(join(cache, 'trim.txt'), join(cache, 'cd', `${h('d')}-a`));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'go'), `#!/bin/sh\necho "${cache}"\n`, { mode: 0o755 });
  const opts = { tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, proc: null, goBin: join(bin, 'go') };
  const dry = (await clean({ ...opts, dryRun: true })).steps.find((s) => s.name === 'Go build cache');
  assert.match(dry.note, /^2 קבצים .*היו משחררים/);
  assert.equal(existsSync(join(cache, 'ab', `${h('a')}-d`)), true);
  const step = (await clean(opts)).steps.find((s) => s.name === 'Go build cache');
  assert.equal(existsSync(join(cache, 'ab', `${h('a')}-d`)), false);
  assert.equal(existsSync(join(cache, 'ab', `${h('b')}-a`)), false);
  assert.equal(existsSync(join(cache, 'cd', `${h('c')}-d`)), true, 'השתמשו בו עכשיו');
  assert.equal(existsSync(join(cache, 'ab', 'notes.txt')), true, 'לא entry של Go');
  assert.equal(existsSync(join(cache, 'trim.txt')), true);
  assert.ok(existsSync(join(cache, 'cd', `${h('d')}-a`)), 'סימלינק');
  assert.ok(step.freed >= 2 * 8192, `${step.freed}`);
  assert.match(step.note, /^2 קבצים/);
});

test('Go build cache: בלי go נלקח ~/.cache/go-build; GOCACHE=off ותיקייה שאינה cache לא נוגעים', async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const base = { tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, proc: null };
  const old = new Date(Date.now() - 2 * 86400_000);
  const entry = join(home, '.cache', 'go-build', '0f', `${'e'.repeat(64)}-a`);
  mkdirSync(join(home, '.cache', 'go-build', '0f'), { recursive: true }); writeFileSync(entry, 'x'); utimesSync(entry, old, old);
  const prev = process.env.XDG_CACHE_HOME; delete process.env.XDG_CACHE_HOME;
  try { await clean({ ...base, goBin: join(home, 'no-go') }); } finally { if (prev !== undefined) process.env.XDG_CACHE_HOME = prev; }
  assert.equal(existsSync(entry), false);
  const bin = join(home, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'off'), '#!/bin/sh\necho off\n', { mode: 0o755 });
  assert.match((await clean({ ...base, goBin: join(bin, 'off') })).steps.find((s) => s.name === 'Go build cache').note, /GOCACHE off/);
  writeFileSync(join(bin, 'broken'), '#!/bin/sh\necho boom >&2\nexit 1\n', { mode: 0o755 });
  assert.match((await clean({ ...base, goBin: join(bin, 'broken') })).steps.find((s) => s.name === 'Go build cache').note, /go env GOCACHE נכשל: boom/);
  const other = join(home, 'other'); mkdirSync(join(other, 'src'), { recursive: true });
  writeFileSync(join(bin, 'go'), `#!/bin/sh\necho "${other}"\n`, { mode: 0o755 });
  assert.match((await clean({ ...base, goBin: join(bin, 'go') })).steps.find((s) => s.name === 'Go build cache').note, /לא נראה כמו cache של Go/);
});

test('Go build cache: קובץ של משתמש אחר נשאר; קובץ עם עוד link נמחק ולא נספר', async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const cache = join(home, 'gocache');
  const old = new Date(Date.now() - 2 * 86400_000);
  mkdirSync(join(cache, '1a'), { recursive: true });
  const f = join(cache, '1a', `${'1'.repeat(64)}-d`);
  writeFileSync(f, 'x'.repeat(8192)); utimesSync(f, old, old);
  linkSync(f, join(home, 'keep'));
  const bin = join(home, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'go'), `#!/bin/sh\necho "${cache}"\n`, { mode: 0o755 });
  const base = { tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, proc: null, goBin: join(bin, 'go') };
  await clean({ ...base, uid: process.getuid() + 1 });
  assert.equal(existsSync(f), true, 'לא שלנו');
  const step = (await clean(base)).steps.find((s) => s.name === 'Go build cache');
  assert.equal(existsSync(f), false);
  assert.equal(step.freed, 0, 'עוד link מחזיק את הבלוקים');
});

test('Dart analyzer cache: entry ו-temp שלא קראו מהם 7 ימים נמחקים; נקרא לאחרונה, קובץ זר וסימלינק נשארים', async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const dir = join(home, '.dartServer', '.analysis-driver');
  const old = new Date(Date.now() - 8 * 86400_000);
  const h = 'a'.repeat(32);
  mkdirSync(join(dir, '0f'), { recursive: true });
  const entry = join(dir, '0f', `${h}.resolved2`);
  const temp = join(dir, `${h}.linked-temp-123`);
  const read = join(dir, '0f', `${h}.linked`);
  const notes = join(dir, 'notes.txt');
  for (const f of [entry, temp, read, notes]) { writeFileSync(f, 'x'.repeat(8192)); utimesSync(f, old, old); }
  utimesSync(read, new Date(), old); // read yesterday, written long ago
  symlinkSync(notes, join(dir, '0f', `${h}.unlinked`));
  const base = { tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, proc: null, dartDir: dir };
  const dry = (await clean({ ...base, dryRun: true })).steps.find((s) => s.name === 'Dart analyzer cache');
  assert.match(dry.note, /^2 קבצים .*היו משחררים/);
  assert.equal(existsSync(entry), true);
  await clean({ ...base, uid: process.getuid() + 1 });
  assert.equal(existsSync(entry), true, 'לא שלנו');
  const step = (await clean(base)).steps.find((s) => s.name === 'Dart analyzer cache');
  assert.equal(existsSync(entry), false);
  assert.equal(existsSync(temp), false);
  assert.equal(existsSync(read), true, 'קראו ממנו לאחרונה');
  assert.equal(existsSync(notes), true, 'לא entry של Dart');
  assert.ok(existsSync(join(dir, '0f', `${h}.unlinked`)), 'סימלינק');
  assert.ok(step.freed >= 2 * 8192, `${step.freed}`);
  const other = join(home, 'other'); mkdirSync(join(other, 'src'), { recursive: true });
  assert.match((await clean({ ...base, dartDir: other })).steps.find((s) => s.name === 'Dart analyzer cache').note, /לא נראה כמו cache של Dart/);
  assert.match((await clean({ ...base, dartDir: join(home, 'none') })).steps.find((s) => s.name === 'Dart analyzer cache').note, /^אין /);
});

test('Flutter build: תיקיות ביניים שלא השתנו 3 ימים נמחקות, גם ב-worktree; outputs, חדש, מוחזק, לא ב-gitignore וסימלינק נשארים (משימה 3730)', { skip: !existsSync('/proc/self/fd') }, async () => {
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const repo = (path, ignore = 'build/\n.dart_tool/\n') => {
    mkdirSync(path, { recursive: true });
    execFileSync('git', ['init', '-q', path]);
    writeFileSync(join(path, '.gitignore'), ignore);
  };
  const put = (pkg, rel) => {
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'pubspec.yaml'), 'name: x');
    mkdirSync(join(pkg, rel), { recursive: true });
    writeFileSync(join(pkg, rel, 'f'), 'x'.repeat(8192));
    return join(pkg, rel);
  };
  const app = join(home, 'projects', 'a'); repo(app);
  const gone = [
    put(join(app, 'packages', 'app'), 'build/app/intermediates'),
    put(join(app, '.worktrees', 'company-t7', 'packages', 'app'), '.dart_tool/flutter_build'),
  ];
  const direct = join(home, 'direct'); repo(direct);
  gone.push(put(join(direct, 'app'), 'build/test_cache'));
  const outputs = put(join(app, 'packages', 'app'), 'build/app/outputs');
  const web = put(join(app, 'packages', 'app'), 'build/web');
  const tracked = join(home, 'projects', 'tracked'); repo(tracked, '');
  const notIgnored = put(tracked, 'build/test_cache');
  const held = put(join(app, 'held'), 'build/test_cache');
  const target = join(home, 'elsewhere'); mkdirSync(target); writeFileSync(join(target, 'f'), 'x');
  const linkPkg = join(app, 'link'); put(linkPkg, 'build/web'); symlinkSync(target, join(linkPkg, 'build', 'test_cache'));
  const notRepo = put(join(home, 'loose'), 'build/test_cache'); // directly in the home and not a git checkout: not looked at
  const fd = openSync(join(held, 'f'), 'r');
  const base = { tmp: mkdtemp(join(tmpdir(), 'dc-')), home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, flutter: true };
  const step = async (o) => (await clean({ ...base, ...o })).steps.find((s) => s.name === 'Flutter build');
  try {
    assert.match((await step({})).note, /^0 תיקיות/, 'השתנו עכשיו');
    const later = Date.now() + 4 * 86400_000; // ctime cannot be set back, so the clock goes forward
    assert.match((await step({ now: later, proc: null })).note, /מדלג/);
    assert.match((await step({ now: later, uid: process.getuid() + 1 })).note, /^0 תיקיות/, 'לא שלנו');
    assert.match((await step({ now: later, dryRun: true })).note, /^3 תיקיות .*היו משחררות/);
    for (const p of gone) assert.equal(existsSync(p), true, p);
    const r = await step({ now: later });
    for (const p of gone) assert.equal(existsSync(p), false, p);
    for (const p of [outputs, web, notIgnored, held, join(target, 'f'), join(linkPkg, 'build', 'test_cache'), notRepo]) assert.equal(existsSync(p), true, p);
    assert.ok(r.freed >= 3 * 8192, `${r.freed}`);
  } finally { closeSync(fd); }
});

test('taskIn: rv<N> הוא משימה; מספר אחרי כל משימה שנסגרה (PR) אינו משימה והולך לפי גיל (משימה 2921)', () => {
  const closed = new Set([2890, 2897]);
  assert.equal(taskIn('rv2897', closed), 2897);
  assert.equal(taskIn('rv2890-diff.md', closed), 2890);
  assert.equal(taskIn('rv5477', closed), null, 'סקירה של PR 5477, לא משימה');
  assert.equal(taskIn('rv5477', new Set()), 5477, 'בלי רשימה כל מספר נחשב משימה');
  assert.equal(taskIn('rv-eESG', closed), null);
  assert.deepEqual(pickTmp([e('rv2897'), e('rv5477'), e('t2950')], closed), ['rv2897']);
  assert.equal(byName('rv5477', 1001, closed), true);
  assert.equal(byName('rv2897', 1001, closed), false);
  assert.equal(byName('t2950', 1001, closed), false, 'משימה פתוחה קרובה נשארת של משימה');
});

/** A docker stand-in: answers info, ps (the containers in `state`, one id per line) and the two inspects, and logs every call. */
function fakeDocker(containers) {
  const dir = mkdtemp(join(tmpdir(), 'dcd-'));
  writeFileSync(join(dir, 'state'), containers.map((c) => c.id).join('\n') + '\n');
  for (const c of containers) {
    writeFileSync(join(dir, `${c.id}.full`), `${c.id}\t/${c.name}\t${c.restart ?? 'no'}\t${c.mounts.map((m) => `bind=${m}\t`).join('')}\n`);
    writeFileSync(join(dir, `${c.id}.mounts`), c.mounts.map((m) => `/${c.name}\t${m}\n`).join(''));
  }
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh
d=$(dirname "$0"); echo "$*" >> "$d/calls"
case "$1" in
  info) echo 29.8.2;;
  ps) cat "$d/state";;
  inspect) shift 2; f=$1; shift; for id; do grep -qx "$id" "$d/state" || continue; case "$f" in *RestartPolicy*) cat "$d/$id.full";; *LogPath*) ;; *) cat "$d/$id.mounts";; esac; done;;
  rm) grep -vx "$3" "$d/state" > "$d/s2"; mv "$d/s2" "$d/state";;
esac
`, { mode: 0o755 });
  return { bin, calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '') };
}

test('clean: קונטיינר שמשימה סגורה השאירה על ה-/tmp שלה מוסר, וה-/tmp אחריו; שירות, משימה פתוחה ומה שמחוץ ל-/tmp נשארים ונרשמים (משימה 2921)', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const old = new Date(Date.now() - 3 * 86400_000);
  for (const n of ['t2670', 't2671', 't2691', 't2672']) { mkdirSync(join(tmp, n)); writeFileSync(join(tmp, n, 'f'), 'x'); utimesSync(join(tmp, n, 'f'), old, old); utimesSync(join(tmp, n), old, old); }
  const d = fakeDocker([
    { id: 'c1', name: 't2670-lab', mounts: [join(tmp, 't2670')] },
    { id: 'c2', name: 't2671-svc', restart: 'unless-stopped', mounts: [join(tmp, 't2671', 'f')] },
    { id: 'c3', name: 't2691-lab', mounts: [join(tmp, 't2691'), join(tmp, 't2672')] },
    { id: 'c4', name: 'mixed', mounts: [join(tmp, 't2672'), '/srv/data'] },
    { id: 'c5', name: 'musing_heyrovsky', mounts: [join(tmp, 't2672', 'f')] },
  ]);
  const r = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [2670, 2671, 2672], tmpOnly: true, dockerBin: d.bin, usedFn: () => 0 });
  assert.match(d.calls(), /^rm -f c1$/m);
  assert.doesNotMatch(d.calls(), /^rm -f c[2345]$/m);
  assert.equal(existsSync(join(tmp, 't2670')), false, 'הקונטיינר הוסר, ה-/tmp אחריו');
  for (const n of ['t2671', 't2672', 't2691']) assert.equal(existsSync(join(tmp, n)), true, n);
  const c = r.steps.find((s) => s.name === 'קונטיינרים של משימות סגורות').note;
  assert.match(c, /^הוסרו: t2670-lab · נשארו: /);
  assert.match(c, /t2671-svc \(restart unless-stopped\)/);
  assert.match(c, /t2691-lab \(מרכיב גם \/tmp שאינו של משימה סגורה\)/);
  assert.match(c, /mixed \(מרכיב גם מחוץ ל-\/tmp\)/);
  assert.match(c, /musing_heyrovsky \(אין בשם מספר של משימה סגורה\)/, 'קונטיינר בשם אקראי לא מוסר: אולי הוא של משימה פתוחה');
  const t = r.steps.find((s) => s.name === '/tmp של משימות').note;
  assert.match(t, /נשארו: .*t2671 \(קונטיינר t2671-svc\)/, 'מה שנשאר מוחזק נרשם עם מי מחזיק');
  assert.match(t, /t2672 \(קונטיינר (t2691-lab|mixed|musing_heyrovsky)\)/);
});

test('clean: בלי sudo, מה שצריך root עובר דרך קונטיינר של docker שרואה רק את התיקייה (משימה 2921)', { skip: process.getuid() === 0 || !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const old = new Date(Date.now() - 3 * 86400_000);
  mkdirSync(join(tmp, 't2221', 'ro'), { recursive: true }); writeFileSync(join(tmp, 't2221', 'ro', 'f'), 'x');
  utimesSync(join(tmp, 't2221', 'ro', 'f'), old, old); utimesSync(join(tmp, 't2221', 'ro'), old, old);
  chmodSync(join(tmp, 't2221', 'ro'), 0o500); utimesSync(join(tmp, 't2221'), old, old);
  const d = fakeDocker([]);
  // `docker run … <image> <cmd…>`: "root" here makes the tree writable, then runs the command on the host paths
  writeFileSync(d.bin, readFileSync(d.bin, 'utf8').replace('case "$1" in', 'case "$1" in\n  run) while [ "$1" != debian:stable-slim ]; do shift; done; shift; for a; do last=$a; done; [ "$1" = rm ] && chmod -R u+rwx "$last"; exec "$@";;'));
  const bin = mkdtemp(join(tmpdir(), 'dcs-'));
  writeFileSync(join(bin, 'nosudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });
  try {
    const r = await clean({ tmp, home, stateDir: join(home, 's'), closedTasks: [2221], tmpOnly: true, dockerBin: d.bin, usedFn: () => 0, sudoBin: join(bin, 'nosudo') });
    assert.equal(existsSync(join(tmp, 't2221')), false);
    assert.match(r.steps.find((s) => s.name === '/tmp של משימות').note, /^1 פריטים.*t2221$/);
    const run = d.calls().split('\n').find((l) => l.startsWith('run '));
    assert.equal(run, `run --rm --network none --user 0 --mount type=bind,src=${tmp},dst=${tmp},bind-recursive=disabled debian:stable-slim rm -rf --one-file-system -- ${join(tmp, 't2221')}`);
  } finally { if (existsSync(join(tmp, 't2221', 'ro'))) chmodSync(join(tmp, 't2221', 'ro'), 0o700); }
});

test('clean: פריט של משתמש אחר ב-/tmp נמחק כ-root אחרי 3 ימים שקטים; חדש, עם fifo, מוסתר, שירות חי ומוחזק נשארים (משימה 2921)', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  const now = Date.now() + 4 * 86400_000; // ctime cannot be set back: three quiet days from a clock ahead
  const dir = (n) => { mkdirSync(join(tmp, n)); writeFileSync(join(tmp, n, 'f'), 'x'.repeat(8192)); };
  for (const n of ['go-build412905299', 'ladder_costJUKEJF', 'sockdir', '.hidden', 'systemd-private-x', 'mounted', 'fresh']) dir(n);
  writeFileSync(join(tmp, 'push-wake-1.db'), 'x');
  const future = new Date(now); utimesSync(join(tmp, 'fresh', 'f'), future, future); utimesSync(join(tmp, 'fresh'), new Date(now - 5 * 86400_000), new Date(now - 5 * 86400_000));
  execFileSync('mkfifo', [join(tmp, 'sockdir', 'p')]); // a fifo (or a socket) inside: something live uses it, kept
  const d = fakeDocker([{ id: 'c1', name: 'svc', restart: 'always', mounts: [join(tmp, 'mounted')] }]);
  const bin = mkdtemp(join(tmpdir(), 'dcs-'));
  writeFileSync(join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
  // "we" are another uid, and so is "root": the test's own files are another user's
  const as = { uid: 99999, rootUid: 99998, tmp, home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, now, dockerBin: d.bin, usedFn: () => 0, sudoBin: join(bin, 'sudo') };
  const dry = await clean({ ...as, dryRun: true });
  assert.equal(existsSync(join(tmp, 'ladder_costJUKEJF')), true, 'dry-run');
  assert.match(dry.steps.find((s) => s.name === '/tmp של משתמשים אחרים').note, /^3 פריטים/);
  const r = await clean(as);
  for (const gone of ['go-build412905299', 'ladder_costJUKEJF', 'push-wake-1.db']) assert.equal(existsSync(join(tmp, gone)), false, gone);
  for (const kept of ['sockdir', '.hidden', 'systemd-private-x', 'mounted', 'fresh']) assert.equal(existsSync(join(tmp, kept)), true, kept);
  const s = r.steps.find((x) => x.name === '/tmp של משתמשים אחרים');
  assert.match(s.note, /^3 פריטים שלא השתנו 3 ימים: /);
  assert.ok(s.freed >= 2 * 8192);
});

test('clean: בלי sudo ובלי docker, פריטים של משתמשים אחרים נרשמים כמה לא נבדקו (משימה 2921)', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  mkdirSync(join(tmp, 'ladder_costX'));
  const bin = mkdtemp(join(tmpdir(), 'dcs-'));
  writeFileSync(join(bin, 'nosudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });
  const r = await clean({ uid: 99999, rootUid: 99998, tmp, home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, now: Date.now() + 4 * 86400_000, sudoBin: join(bin, 'nosudo') });
  assert.equal(existsSync(join(tmp, 'ladder_costX')), true);
  assert.match(r.steps.find((s) => s.name === '/tmp של משתמשים אחרים').note, /^0 פריטים.*נקטע, עד 1 מתוך 1 לא נבדקו: sudo: a password is required/);
});

test('clean: קריאת root שנקטעת באמצע אצווה נרשמת, גם כשהספיקה להדפיס (משימה 2921)', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const home = mkdtemp(join(tmpdir(), 'dch-'));
  for (const n of ['a1', 'a2']) mkdirSync(join(tmp, n));
  const bin = mkdtemp(join(tmpdir(), 'dcs-'));
  // root that handles the first entry, then dies: "killed" by a timeout in the middle of the batch
  writeFileSync(join(bin, 'sudo'), `#!/bin/sh\nfor a; do case "$a" in ${tmp}/*) echo "ok 4 $a"; exit 137;; esac; done\n`, { mode: 0o755 });
  const r = await clean({ uid: 99999, rootUid: 99998, tmp, home, stateDir: join(home, 's'), closedTasks: [], tmpOnly: true, now: Date.now() + 4 * 86400_000, sudoBin: join(bin, 'sudo'), dryRun: true });
  assert.match(r.steps.find((s) => s.name === '/tmp של משתמשים אחרים').note, /^1 פריטים.*נקטע, עד 2 מתוך 2 לא נבדקו/);
});

test('cleanTaskTmp: רק t<N> של המשימה, לא סימלינק, ומוחזקת נשארת עם המחזיק', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const opts = { tmp, dockerBin: join(tmp, 'no-docker'), worktree: '/w/.worktrees/company-t121' };
  const mark = (n, worktree = opts.worktree) => writeFileSync(join(tmp, n, TMP_MARK), `${worktree}\n`);
  for (const n of ['t121', 't1210', 't121-x', 'keep']) { mkdirSync(join(tmp, n)); writeFileSync(join(tmp, n, 'f'), 'x'.repeat(5000)); }
  for (const n of ['t121', 't1210', 't121-x', 'keep']) mark(n);
  const r = await cleanTaskTmp(121, opts);
  assert.equal(r.removed, true);
  assert.ok(r.freed > 0);
  assert.deepEqual(['t1210', 't121-x', 'keep'].filter((n) => existsSync(join(tmp, n))), ['t1210', 't121-x', 'keep']);
  assert.equal((await cleanTaskTmp(121, opts)).missing, true);

  symlinkSync(join(tmp, 'keep'), join(tmp, 't7'));
  assert.equal((await cleanTaskTmp(7, opts)).removed, false);
  assert.equal(existsSync(join(tmp, 'keep', 'f')), true, 'לא עוקב אחרי סימלינק');

  mkdirSync(join(tmp, 't8')); mark('t8');
  const p = spawn('sleep', ['30'], { cwd: join(tmp, 't8'), stdio: 'ignore' });
  try {
    const h = await cleanTaskTmp(8, opts);
    assert.equal(h.removed, false);
    assert.match(h.held, /תהליך/);
    assert.equal(existsSync(join(tmp, 't8')), true);
  } finally { p.kill(); }
  assert.equal((await cleanTaskTmp(8, { ...opts, proc: null })).removed, false, 'לא ידוע מי מחזיק: נשארת');
});

test('cleanTaskTmp: a directory hq did not make for this task stays, whatever is in it', { skip: !existsSync('/proc/self/fd') }, async () => {
  const tmp = mkdtemp(join(tmpdir(), 'dc-'));
  const worktree = '/w/.worktrees/company-t5';
  const run = (n, wt = worktree) => cleanTaskTmp(n, { tmp, dockerBin: join(tmp, 'no-docker'), worktree: wt });
  const dir = (n, mark) => { mkdirSync(join(tmp, n)); writeFileSync(join(tmp, n, 'work.txt'), 'uncommitted'); if (mark) writeFileSync(join(tmp, n, TMP_MARK), `${mark}\n`); };
  dir('t5'); // another tool's
  const r = await run(5);
  assert.equal(r.removed, false);
  assert.match(r.held, /לא נוצרה על ידי hq/);
  assert.equal(readFileSync(join(tmp, 't5', 'work.txt'), 'utf8'), 'uncommitted');

  writeFileSync(join(tmp, 'real-mark'), `${worktree}\n`); symlinkSync(join(tmp, 'real-mark'), join(tmp, 't5', TMP_MARK));
  assert.equal((await run(5)).removed, false, 'a mark that is a link is not one');

  dir('t6', '/other/.worktrees/company-t6'); // another checkout, or another hq on this machine
  assert.match((await run(6, '/w/.worktrees/company-t6')).held, /נוצרה למשימה אחרת/);
  assert.match((await run(6, null)).held, /נוצרה למשימה אחרת/, 'whose it is, not known');
  assert.equal(existsSync(join(tmp, 't6', 'work.txt')), true);

  assert.equal((await run(6, '/other/.worktrees/company-t6-2')).removed, true, 'its own, after a move');
});

test('--as-configured: the whole machine only when hq.config.json says so', () => {
  const dir = mkdtemp(join(tmpdir(), 'dcs-'));
  const says = (text) => { writeFileSync(join(dir, 'hq.config.json'), text); return wholeMachine(dir); };
  assert.equal(wholeMachine(dir), false, 'no config');
  assert.equal(says('{}'), false);
  assert.equal(says('{"diskClean":"company"}'), false);
  assert.equal(says('{ broken'), false);
  assert.equal(says('{"diskClean":"machine"}'), true);
});
