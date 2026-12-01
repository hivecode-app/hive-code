#!/usr/bin/env node
// Disk cleaning for a machine that runs tasks (task 382). On 22/10 the disk of hq-host hit 100% (273MB left) because docker
// had piled up 55GB of images and 43GB of build cache from smoke tests and task builds, and /tmp held another 7GB of
// finished tasks. Run daily by deploy/agent-company-disk-clean.timer, and by hq (disk-watch.ts) when the disk passes PRESSED_AT (80%),
// here and, over ssh, on the nodes.
//
//   node scripts/disk-clean.mjs [--dry-run] [--json] [--closed-tasks 3,7,12]
//
// It prunes docker build cache (6h) and unused images (24h), cuts to 0 a running container's log over 1GB, verifies the npm cache, trims the user journal to 300MB,
// removes entries of the user's Go build cache unused for 24 hours and of the Dart analyzer's cache unused for 7 days,
// and removes /tmp entries of tasks (a task id in the name, directories and files, never a symlink) that closed more than 24 hours ago (2 from 80%), plus audit-*
// directories nobody touched for 24 hours. It never touches docker volumes, and never a /tmp of a task that is open.
//
// Task 263: the docker steps used to report `freed: 0` while 28GB of cache and 23GB of images sat there. Measured on hq-host
// (22/10): `builder prune -f --filter until=6h` without `-a` freed 0B with 15.6GB reclaimable, and with `-a` it freed 2.2GB
// (records used in the last 6h, and anything a running build holds, stay). The number was also read from a "reclaimed" line
// that `builder prune` does not print ("Total:\t1.2GB"). On the containerd image store `until` is when the image was stored
// here, not when it was built, and images are pulled again all the time, so 72h almost never matched. `docker --version`
// passed even when the daemon was unreachable. Now each docker step reports how much the disk really changed, with docker's
// own figure in the note, and an unreachable daemon is a `docker` step with a note in the log, not a silent 0.
//
// "Closed" comes from --closed-tasks (hq passes it for a node, which has no hq.db) or else from hq.db, read-only: the tasks
// known to be done for over 24 hours. Any other task id keeps its /tmp. With no list the /tmp step is skipped.
//
// Task 798: on 27/10 /tmp held 21GB in 38k entries, 6.9GB of it from the last day: leftovers of tests (hq-*, mcp-wal-*,
// mongo-mem-*), review and scratch files, and the caches claude-<uid>, tsx-<uid>, node-compile-cache. So any other entry
// directly in /tmp (and any entry directly inside those caches) goes too, when nothing in it changed for 24 hours (mtime and
// ctime of every file inside, not only of the directory: `tar x`, `cp -a` and `mv` keep an old mtime, not an old ctime) and
// nothing holds it: an open file, a cwd or a mapped file of a process we can read in /proc (ours; another user's are hidden
// from us), a bound unix socket, a mount point, or the source of a mount of a running docker container. Never a socket, a fifo
// or a symlink, never across a mount, never a dotted name (.X11-unix, .com.google.Chrome.*), never systemd-private-*, tmux-*,
// ssh-*, chrome or playwright, and never what belongs to another user. Each entry is checked again right before it goes.
// Without a believable /proc this step is skipped: not knowing who holds a file is not permission to delete it.
//
// Task 943: on 29/10 one container left running by a finished session (kcat reading a Kafka topic to stdout) wrote 28GB of
// json-file log in 16 hours, 1.7GB an hour, and took hq-host from 67% to 81%. docker keeps that log without a limit unless
// the daemon has log-opts, and those apply only to containers created after a restart of the daemon. So the log of a running
// container that passed 1GB is cut to 0 (`truncate`, as root through `sudo -n`, since the file is root's; docker keeps
// appending to it). The container keeps running: whether it should is not a question for a disk cleaner.
//
// Task 1668 (#526, #527): on 09/11 /tmp held 38.8GB, most of it directories of tasks long done that NUMBERED did not
// know: asaf-t1622 (19GB, an identity before the number), t1517rev, t1517-tinode, t1558apk, t1602-apk.96nZ (after it),
// and t1477-gocache, root's (a Go cache from a container), which `rm` without sudo cannot remove. Now the task number is
// found anywhere in the name (TASK_NAME), a closed task's directory nothing holds goes, and what is root's or will not go
// as ours goes through `sudo -n rm`, or is reported. Every shift of a task gets TMPDIR=/tmp/t<N> (shift-host cli.ts), so
// what its tools put in a temp dir is the task's by name. Above PRESSED_AT the wait after close is 2 hours, not 24.
//
// Task 2043: on 15/11 the disk of ci-host hit 93%, 18GB of it the user's own Go build cache (~/.cache/go-build), which Go trims
// only of entries unused for 5 days. Go touches an entry it uses (at most once an hour) and builds again one that is missing,
// so an entry nobody used for 24 hours goes: only cache files (<hex>-a, <hex>-d) in the two-hex directories, ours, never a
// symlink. The other caches in the home were looked at on ci-host the same day and left alone: ~/go/pkg/mod (3.7GB) is the
// module sources, read-only and all or nothing (`go clean -modcache`); ~/.gradle (6.6GB) trims itself after 30 days;
// ~/.cache/uv (0.5GB) holds the packages installed tools are linked to; ~/.cache/ms-playwright (0.7GB) is browsers whose
// files are never touched while they are in use, so age says nothing about them.
//
// Task 2738: on 01/12 hq-host sat at 81-86% for days, and ~/.dartServer/.analysis-driver held 5.1GB, 3.9GB of it unread
// for over a week. It is the byte store of the Dart analyzer (`dart analyze`, `flutter analyze` and the language server
// of every worktree), content-addressed, and nothing trims it. An entry is a file in a two-hex directory, plus the
// `<hash>.<kind>-temp-<pid>` files a killed analyzer leaves at the top; one nobody read or wrote for 7 days goes (atime:
// relatime still moves it once a day on a read), and the analyzer computes again what is missing.
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DOCKER_BUILD_CACHE_AGE = '6h';
export const DOCKER_IMAGE_AGE = '24h';
export const JOURNAL_SIZE = '300M';
export const TMP_AGE_MS = 24 * 3600_000;
/** The disk this full (percent) → a closed task's /tmp goes 2 hours after close, not 24. The one source of the threshold:
 *  disk-watch.ts cleans from it too. Task 2741: it was 85% while the monitoring probe (`max_percent` in the charter) warns
 *  at 80%, and on 29/11-01/12 the warning stood for two days at 81-84% with no cleaning. */
export const PRESSED_AT = 80;
export const TMP_AGE_PRESSED_MS = 2 * 3600_000;
export const DOCKER_LOG_MAX = 1024 ** 3;
export const GOCACHE_AGE_MS = 24 * 3600_000;
export const DART_CACHE_AGE_MS = 7 * 24 * 3600_000;

/**
 * `/tmp` names a task leaves behind, with its id anywhere in them: t121, task-121, rev49, asaf-t1622, t1517rev,
 * t1602-apk.96nZ, t1477-gocache. The number (two digits at least) starts the name or follows - or _, and is followed by
 * the end, - _ . or a lowercase word that ends there (rev, apk). Not a mktemp suffix: claude-home-t5xTq2, mcp-wal-t9aRbO
 * and f1-t1gnsT are random letters after a dash, not tasks 5, 9 and 1 (seen on ci-host, 09/11). Nor tsx-1000 or v2t3.
 * audit-* carries no number.
 */
const NUMBERED = /(?:^|[-_])(?:t|task-|rev)(\d{2,})(?:[a-z]*(?:$|[-_.]))/;
const UNNUMBERED = /^audit-/;
/** The task id in a /tmp name, or null. */
export const taskOf = (name) => { const m = NUMBERED.exec(name); return m ? Number(m[1]) : null; };
/** Go's build caches, which a build in a container leaves in /tmp as root. Quiet and unheld, they go through `sudo -n`. */
const ROOT_CACHE = /^go-build|gocache/;
/** A root-owned Go cache directly in /tmp that is no task's (a task's goes with its task). */
export const rootCache = (name) => !name.startsWith('.') && ROOT_CACHE.test(name) && taskOf(name) === null;

/**
 * Which /tmp entries to remove. `entries` carry whether anything inside changed in the last 24 hours (`recent`).
 * A numbered entry goes only if its task is in `closed` (known to be done for over 24h); an unnumbered one only if it is quiet.
 */
export function pickTmp(entries, closed) {
  const out = [];
  for (const e of entries) {
    if (e.recent) continue;
    const n = taskOf(e.name);
    if (n !== null) { if (closed.has(n)) out.push(e.name); continue; }
    if (UNNUMBERED.test(e.name)) out.push(e.name);
  }
  return out;
}

/** Never removed by age: what a live service or the system keeps in /tmp. Dotted names (.X11-unix, .ICE-unix, .com.google.Chrome.*) are skipped before this. */
const LIVE = /^(?:systemd-private-|snap-private-tmp$|tmux-|ssh-|dbus-|pulse-|lost\+found$)|chrom|playwright|puppeteer/i;

/** Caches that live sessions keep writing to as a whole; what is directly inside them is judged on its own. */
export const cacheDirs = (uid) => [`claude-${uid}`, `tsx-${uid}`, 'node-compile-cache'];

/**
 * May an entry directly in /tmp go by age at all (task 798), by its name. Task directories (t<N>, task-<N>, rev<N>, audit-*)
 * and the caches themselves are decided elsewhere; what a live service or the system keeps stays.
 */
export function byName(name, uid) {
  return !name.startsWith('.') && !LIVE.test(name) && !cacheDirs(uid).includes(name) && !NUMBERED.test(name) && !UNNUMBERED.test(name);
}

/**
 * Paths under `root` something holds: a process's cwd, root, exe, open files and mapped files (only processes we may read:
 * our own, or all as root), bound unix sockets, and mount points. null when /proc is missing or does not look like the
 * machine's (no pid 1, or too few processes, as in a pid namespace).
 */
export function heldUnder(root, proc = '/proc') {
  let pids;
  try { pids = readdirSync(proc).filter((n) => /^\d+$/.test(n)); } catch { return null; }
  if (!pids.includes('1') || pids.length < 20) return null;
  const out = new Set();
  const add = (p) => { if (p === root || p.startsWith(`${root}/`)) out.add(p.replace(/ \(deleted\)$/, '')); };
  for (const pid of pids) {
    const base = join(proc, pid);
    for (const l of ['cwd', 'root', 'exe']) { try { add(readlinkSync(join(base, l))); } catch { /* gone, or not ours */ } }
    try { for (const fd of readdirSync(join(base, 'fd'))) { try { add(readlinkSync(join(base, 'fd', fd))); } catch { /* closed meanwhile */ } } } catch { /* not ours */ }
    try { for (const line of readFileSync(join(base, 'maps'), 'utf8').split('\n')) { const i = line.indexOf('/'); if (i >= 0) add(line.slice(i)); } } catch { /* not ours */ }
  }
  try { for (const line of readFileSync(join(proc, 'net', 'unix'), 'utf8').split('\n').slice(1)) { const p = line.trim().split(/\s+/)[7]; if (p) add(p); } } catch { /* no sockets table */ }
  // mountinfo: "36 35 98:0 /mnt1 /mnt/parent rw ..." - the 5th field is the mount point, with spaces as \040
  try { for (const line of readFileSync(join(proc, 'self', 'mountinfo'), 'utf8').split('\n')) { const p = line.split(' ')[4]; if (p) add(p.replace(/\\040/g, ' ')); } } catch { return null; }
  return out;
}

/**
 * Sources under `root` that running docker containers mount: their processes are root's, hidden from us in /proc.
 * null when that cannot be known: `docker ps` failed, or a container has all of `root` (its own sockets and files there are
 * invisible from here).
 */
async function dockerHeld(root, docker) {
  const ps = await run(docker, ['ps', '-q'], 30_000);
  if (!ps.ok) return null;
  const ids = ps.out.split('\n').filter(Boolean);
  if (!ids.length) return [];
  // a container that exited meanwhile fails inspect; the others still print
  const r = await run(docker, ['inspect', '--format', '{{range .Mounts}}{{.Source}}\n{{end}}', ...ids], 30_000);
  if (!r.ok && !r.out.trim()) return null;
  const sources = r.out.split('\n').filter(Boolean);
  if (sources.some((p) => p === root || p === '/' || root.startsWith(`${p}/`))) return null; // all of root, or above it
  return sources.filter((p) => p.startsWith(`${root}/`));
}

const isHeld = (path, held) => { for (const h of held) if (h === path || h.startsWith(`${path}/`)) return true; return false; };

/**
 * Walks `path`: null (keep) if it or anything inside changed after `since` (mtime or ctime), sits on another filesystem
 * than `dev`, or cannot be read; else its size.
 */
function quietSize(path, since, dev) {
  let st;
  try { st = lstatSync(path); } catch { return null; }
  if (Math.max(st.mtimeMs, st.ctimeMs) > since || st.dev !== dev) return null;
  let size = st.blocks * 512;
  if (st.isDirectory()) {
    let names;
    try { names = readdirSync(path); } catch { return null; }
    for (const n of names) { const s = quietSize(join(path, n), since, dev); if (s === null) return null; size += s; }
  }
  return size;
}

/** "1.2GB", "512MB", "34.5kB", "Total reclaimed space: 3.1GB" → bytes; null when there is no size in the text. */
export function parseBytes(text) {
  const m = /([\d.]+)\s*([kKMGT]?)i?B\b/.exec(text);
  if (!m) return null;
  const pow = { '': 0, k: 1, K: 1, M: 2, G: 3, T: 4 }[m[2]];
  return Math.round(Number(m[1]) * 1024 ** pow);
}

const DOCKER_ROOT = '/var/lib/docker';

/** Docker's own count from a prune: "Total reclaimed space: 3.1GB" (image prune) or "Total:\t3.1GB" (builder prune). */
export function dockerReported(out) {
  const line = out.split('\n').find((l) => /^\s*Total(?: reclaimed space)?:/i.test(l));
  return line ? parseBytes(line) : null;
}

export const human = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)}GB` : b >= 1024 ** 2 ? `${Math.round(b / 1024 ** 2)}MB` : `${Math.round(b / 1024)}KB`);

function run(cmd, args, timeout = 10 * 60_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      resolve({ ok: !err, missing: err?.code === 'ENOENT', out: String(stdout ?? ''), err: err ? (String(stderr || err.message).trim().split('\n')[0] ?? '') : '' });
    });
  });
}

/** Tasks done for more than `age`. From hq.db, read-only; null when it cannot be read. */
async function closedFromDb(stateDir, now, age) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(stateDir, 'hq.db'), { readOnly: true });
    try {
      const rows = db.prepare(`SELECT id FROM tasks WHERE state = 'done' AND updated_at <= ?`).all(now - age);
      return new Set(rows.map((r) => Number(r.id)));
    } finally { db.close(); }
  } catch { return null; }
}

/**
 * Did anything in `path` (or the entry itself) change after `since`? Not ours: read as root through `sudo -n`.
 * Unreadable → changed (kept); `err` says why when even sudo could not read it, so the note can say what stayed.
 */
async function changedSince(path, since, own, sudo) {
  const args = [path, '-xdev', '-newermt', `@${Math.floor(since / 1000)}`, '-print', '-quit'];
  const r = own ? await run('find', args, 60_000) : await run(sudo, ['-n', 'find', ...args], 60_000);
  return { changed: !r.ok || r.out.trim() !== '', err: !own && !r.ok && !r.out.trim() ? (r.err || 'sudo נכשל') : '' };
}

/** Task entries in /tmp (directories, and files: t1553-build.log), ours or root's (a container's cache, #527); another user's are theirs. */
async function tmpEntries(dir, uid, rootUid, since, sudo) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (taskOf(name) === null && !UNNUMBERED.test(name)) continue;
    const p = join(dir, name);
    let st;
    try { st = lstatSync(p); } catch { continue; }
    if ((st.uid !== uid && st.uid !== rootUid) || !(st.isDirectory() || st.isFile())) continue; // both false for a symlink
    const own = st.uid === uid;
    const c = await changedSince(p, since, own, sudo);
    out.push({ name, path: p, own, recent: c.changed, unread: c.err });
  }
  return out;
}

async function duBytes(path, own = true, sudo = 'sudo') {
  const args = ['-sk', '--one-file-system', path];
  const r = own ? await run('du', args, 120_000) : await run(sudo, ['-n', 'du', ...args], 120_000);
  return Number(r.out.split('\t')[0]) * 1024 || 0;
}

/**
 * Removes a tree: ours with rm, and what will not go that way (root's files inside, a container's cache) as root through
 * `sudo -n`. '' when it is gone, else why not.
 */
async function removeTree(path, own, sudo) {
  if (own) { try { rmSync(path, { recursive: true, force: true }); return ''; } catch (e) { if (!sudo) return `${e.code ?? e}, ולא ידוע מי מחזיק בו: בלי sudo`; } }
  const r = await run(sudo, ['-n', 'rm', '-rf', '--one-file-system', '--', path], 10 * 60_000);
  return r.ok && !existsSync(path) ? '' : (r.err || 'לא נמחק');
}

/** Cuts to 0 the json-file log of every running container whose log passed DOCKER_LOG_MAX (task 943). */
async function capLogs(docker, sudo) {
  const name = 'docker logs';
  const ps = await run(docker, ['ps', '-q'], 30_000);
  if (!ps.ok) return { name, freed: 0, note: `docker ps נכשל: ${ps.err}` };
  const ids = ps.out.split('\n').filter(Boolean);
  if (!ids.length) return { name, freed: 0, note: 'אין קונטיינרים רצים' };
  const r = await run(docker, ['inspect', '--format', '{{.Name}}\t{{.LogPath}}', ...ids], 30_000);
  if (!r.ok && !r.out.trim()) return { name, freed: 0, note: `docker inspect נכשל: ${r.err}` };
  let freed = 0;
  const cut = [];
  const unread = r.ok ? [] : [`inspect (${r.err})`]; // a container gone since ps fails inspect; the others still print
  const uncut = [];
  for (const line of r.out.split('\n').filter(Boolean)) {
    const [cname, path] = line.split('\t');
    if (!path) continue; // a log driver other than json-file has no file here
    const st = await run(sudo, ['-n', 'stat', '-c', '%s', path], 30_000);
    const out = st.out.trim();
    if (!st.ok || !/^\d+$/.test(out)) { unread.push(`${cname} (${st.err || 'אין גודל'})`); continue; }
    const size = Number(out);
    if (size <= DOCKER_LOG_MAX) continue;
    const t = await run(sudo, ['-n', 'truncate', '-s', '0', path], 30_000);
    if (!t.ok) { uncut.push(`${cname} ${human(size)} (${t.err})`); continue; }
    freed += size;
    cut.push(`${cname} ${human(size)}`);
  }
  const list = (a) => `${a.slice(0, 4).join(', ')}${a.length > 4 ? ` ועוד ${a.length - 4}` : ''}`;
  const note = [
    cut.length ? `נחתכו: ${cut.join(', ')}` : `אין לוג מעל ${human(DOCKER_LOG_MAX)} שנחתך`,
    uncut.length ? `לא נחתכו: ${list(uncut)}` : '',
    unread.length ? `לא נבדקו: ${list(unread)}` : '',
  ].filter(Boolean).join(' · ');
  return { name, freed, note };
}

/**
 * The user's Go build cache: `go env GOCACHE`, or ~/.cache/go-build without go (over ssh /usr/local/go/bin is often not
 * on PATH). { dir } or { why } when it is off or `go env` failed.
 */
async function goCacheDir(goBin, home) {
  const r = await run(goBin, ['env', 'GOCACHE'], 30_000);
  if (r.missing) return { dir: join(process.env.XDG_CACHE_HOME || join(home, '.cache'), 'go-build') };
  if (!r.ok) return { why: `go env GOCACHE נכשל: ${r.err}` };
  const d = r.out.trim();
  return d.startsWith('/') ? { dir: d } : { why: `GOCACHE ${d || 'ריק'}, אין מה לנקות` };
}

const GO_SUBDIR = /^[0-9a-f]{2}$/;
const GO_ENTRY = /^[0-9a-f]{64}-[ad]$/;

/** Removes the entries of Go's build cache `dir` nobody used since `since` (task 2043). Freed counts only what had one link. */
function trimGoCache(dir, since, uid, dry) {
  const name = 'Go build cache';
  let subs;
  try { subs = readdirSync(dir).filter((n) => GO_SUBDIR.test(n)); } catch (e) { return { name, freed: 0, note: e.code === 'ENOENT' ? `אין ${dir}` : `לא נקרא: ${e.code ?? e}` }; }
  if (!subs.length) return { name, freed: 0, note: `${dir} לא נראה כמו cache של Go, לא נגעתי` };
  let freed = 0;
  let count = 0;
  let failed = 0;
  let firstErr = '';
  for (const sub of subs) {
    let names;
    try { names = readdirSync(join(dir, sub)); } catch { continue; }
    for (const n of names) {
      if (!GO_ENTRY.test(n)) continue;
      const p = join(dir, sub, n);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (!st.isFile() || st.uid !== uid || st.mtimeMs > since) continue;
      if (!dry) { try { rmSync(p, { force: true }); } catch (e) { failed++; firstErr ||= e.code ?? String(e); continue; } }
      if (st.nlink === 1) freed += st.blocks * 512;
      count++;
    }
  }
  return { name, freed: dry ? 0 : freed, note: `${count} קבצים ב-${dir} שלא השתמשו בהם 24 שעות${dry ? ` (היו משחררים ${human(freed)})` : ''}${failed ? `, ${failed} לא נמחקו (${firstErr})` : ''}` };
}

const DART_SUBDIR = /^[0-9a-f]{2}$/;
const DART_TEMP = /^[0-9a-f]{32}\.[a-z0-9.]+-temp-\d+$/;

/** Removes the entries of the Dart analyzer's byte store `dir` nobody read or wrote since `since` (task 2738). */
function trimDartCache(dir, since, uid, dry) {
  const name = 'Dart analyzer cache';
  let top;
  try { top = readdirSync(dir); } catch (e) { return { name, freed: 0, note: e.code === 'ENOENT' ? `אין ${dir}` : `לא נקרא: ${e.code ?? e}` }; }
  const subs = top.filter((n) => DART_SUBDIR.test(n));
  if (!subs.length) return { name, freed: 0, note: `${dir} לא נראה כמו cache של Dart, לא נגעתי` };
  const paths = top.filter((n) => DART_TEMP.test(n)).map((n) => join(dir, n));
  for (const sub of subs) { try { for (const n of readdirSync(join(dir, sub))) paths.push(join(dir, sub, n)); } catch { /* gone meanwhile */ } }
  let freed = 0;
  let count = 0;
  let failed = 0;
  let firstErr = '';
  for (const p of paths) {
    let st;
    try { st = lstatSync(p); } catch { continue; }
    if (!st.isFile() || st.uid !== uid || Math.max(st.atimeMs, st.mtimeMs) > since) continue;
    if (!dry) { try { rmSync(p, { force: true }); } catch (e) { failed++; firstErr ||= e.code ?? String(e); continue; } }
    if (st.nlink === 1) freed += st.blocks * 512;
    count++;
  }
  return { name, freed: dry ? 0 : freed, note: `${count} קבצים ב-${dir} שלא קראו מהם 7 ימים${dry ? ` (היו משחררים ${human(freed)})` : ''}${failed ? `, ${failed} לא נמחקו (${firstErr})` : ''}` };
}

const used = (path) => { const s = statfsSync(path); return (s.blocks - s.bfree) * s.bsize; };

/** One run. Returns { steps: [{ name, freed, note }], freed, skipped } and logs it. `opts` is for tests. */
export async function clean(opts = {}) {
  const dry = !!opts.dryRun;
  const now = opts.now ?? Date.now();
  const home = opts.home ?? homedir();
  const stateDir = opts.stateDir ?? join(home, '.local', 'state', 'agent-company');
  const tmp = opts.tmp ?? '/tmp';
  const steps = [];
  const before = used(tmp);
  const sudo = opts.sudoBin ?? 'sudo';
  // Measured before anything is cleaned: a disk this full gets the short wait after close.
  const pressed = opts.pressed ?? (() => { const s = statfsSync(tmp); return (s.blocks - s.bavail) / s.blocks * 100 >= PRESSED_AT; })();
  const taskAge = pressed ? TMP_AGE_PRESSED_MS : TMP_AGE_MS;

  const system = !opts.tmpOnly; // tests clean a /tmp of their own and must not prune the machine's docker
  const docker = opts.dockerBin ?? 'docker';
  const info = (system || opts.dockerBin) && (await run(docker, ['info', '--format', '{{.ServerVersion}}'], 30_000));
  const hasDocker = info && !info.missing; // no docker on this machine at all: nothing to clean, not a failure
  if (hasDocker && !info.ok) steps.push({ name: 'docker', freed: 0, note: `הדמון לא נגיש, לא ניקיתי: ${info.err}` });
  else if (hasDocker) {
    const usedFn = opts.usedFn ?? (() => used(existsSync(DOCKER_ROOT) ? DOCKER_ROOT : tmp));
    for (const [name, args] of [
      ['docker build cache', ['builder', 'prune', '-af', '--filter', `until=${DOCKER_BUILD_CACHE_AGE}`]],
      ['docker images', ['image', 'prune', '-af', '--filter', `until=${DOCKER_IMAGE_AGE}`]],
    ]) {
      if (dry) { steps.push({ name, freed: 0, note: 'dry-run' }); continue; }
      const b = usedFn();
      const r = await run(docker, args);
      const reported = dockerReported(r.out);
      const actual = Math.max(0, b - usedFn());
      steps.push({ name, freed: actual, note: r.ok ? `docker דיווח ${reported === null ? 'כלום' : human(reported)}, הדיסק כולו (לא רק docker) השתנה ב-${human(actual)}` : `נכשל: ${r.err}` });
    }
    steps.push(dry ? { name: 'docker logs', freed: 0, note: 'dry-run' } : await capLogs(docker, sudo));
  }
  if (!system) { /* no npm, no journal */ }
  else if (dry) steps.push({ name: 'npm cache', freed: 0, note: 'dry-run' });
  else { const r = await run('npm', ['cache', 'verify'], 5 * 60_000); steps.push({ name: 'npm cache', freed: 0, note: r.ok ? '' : r.err }); }

  if (!system) { /* see above */ }
  else if (dry) steps.push({ name: 'journal', freed: 0, note: 'dry-run' });
  else { const r = await run('journalctl', ['--user', `--vacuum-size=${JOURNAL_SIZE}`], 120_000); const m = /freed ([\d.]+[KMGT]?)/.exec(r.out + r.err); steps.push({ name: 'journal', freed: m ? parseBytes(`${m[1]}B`) ?? 0 : 0, note: r.ok ? '' : r.err }); }

  const uid = opts.uid ?? process.getuid?.() ?? 0;
  if (system || opts.goBin) {
    const g = await goCacheDir(opts.goBin ?? 'go', home);
    steps.push(g.dir ? trimGoCache(g.dir, now - GOCACHE_AGE_MS, uid, dry) : { name: 'Go build cache', freed: 0, note: g.why });
  }
  if (system || opts.dartDir) steps.push(trimDartCache(opts.dartDir ?? join(home, '.dartServer', '.analysis-driver'), now - DART_CACHE_AGE_MS, uid, dry));
  const rootUid = opts.rootUid ?? 0; // tests stand in for root with a uid of their own
  const proc = opts.proc ?? '/proc';
  let why = '';
  const holders = async () => {
    const h = opts.proc === null ? null : heldUnder(tmp, proc);
    if (!h) { why = 'אין /proc של המכונה, לא ידוע מי מחזיק קבצים, מדלג'; return null; }
    if (!hasDocker || !info.ok) return h;
    const d = await dockerHeld(tmp, docker);
    if (!d) { why = 'לא ידוע מה קונטיינרים של docker מחזיקים ב-/tmp, מדלג'; return null; }
    for (const p of d) h.add(p);
    return h;
  };
  let held = await holders();

  const closed = opts.closedTasks ? new Set(opts.closedTasks) : await closedFromDb(stateDir, now, taskAge);
  if (!closed) steps.push({ name: '/tmp של משימות', freed: 0, note: 'לא ידוע אילו משימות פתוחות, מדלג' });
  else {
    // A closed task's entry that something still holds (a process left running, a container's mount) stays. When who
    // holds what is unknown, nothing goes as root: ours go as before (rm, never sudo), root's stay and are named.
    const all = await tmpEntries(tmp, uid, rootUid, now - taskAge, sudo);
    const closedOf = (e) => closed.has(taskOf(e.name));
    const failed = all.filter((e) => e.unread && closedOf(e)).map((e) => `${e.name} (${e.unread})`);
    if (!held) failed.push(...all.filter((e) => !e.own && !e.recent && closedOf(e)).map((e) => `${e.name} (של root, ${why})`));
    const entries = all.filter((e) => (held ? !isHeld(e.path, held) : e.own));
    const doomed = pickTmp(entries, closed);
    const own = new Map(entries.map((e) => [e.name, e.own]));
    let freed = 0;
    const removed = [];
    for (const name of doomed) {
      const p = join(tmp, name);
      const size = await duBytes(p, own.get(name), sudo);
      if (!dry) { const err = await removeTree(p, own.get(name), held ? sudo : null); if (err) { failed.push(`${name} (${err})`); continue; } }
      freed += size;
      removed.push(name);
    }
    steps.push({ name: '/tmp של משימות', freed: dry ? 0 : freed, note: `${removed.length} פריטים של משימות שנסגרו לפני ${pressed ? 'שעתיים (הדיסק מעל ' + PRESSED_AT + '%)' : 'יממה'}${dry ? ` (היו משחררים ${human(freed)})` : ''}: ${removed.slice(0, 8).join(' ')}${failed.length ? ` · לא נמחקו: ${failed.slice(0, 4).join(', ')}` : ''}` });
  }

  // Go's build caches a container left as root (#527): quiet for 24 hours and held by nothing we can see (a running
  // container's mounts included), they go as root. Without sudo they stay, and the note says so.
  const rootCaches = held ? readdirSync(tmp).filter((n) => rootCache(n) && (() => {
    try { const st = lstatSync(join(tmp, n)); return st.uid === rootUid && uid !== rootUid && st.isDirectory() && !isHeld(join(tmp, n), held); } catch { return false; }
  })()) : [];
  if (rootCaches.length) {
    let freedR = 0;
    const removed = [];
    const failed = [];
    for (const n of rootCaches) {
      const p = join(tmp, n);
      const c = await changedSince(p, now - TMP_AGE_MS, false, sudo);
      if (c.err) { failed.push(`${n} (${c.err})`); continue; }
      if (c.changed) continue;
      const size = await duBytes(p, false, sudo);
      if (!dry) { const err = await removeTree(p, false, sudo); if (err) { failed.push(`${n} (${err})`); continue; } }
      freedR += size;
      removed.push(n);
    }
    steps.push({ name: '/tmp מטמון של root', freed: dry ? 0 : freedR, note: `${removed.length} מטמונים של Go${dry ? ` (היו משחררים ${human(freedR)})` : ''}: ${removed.slice(0, 8).join(' ')}${failed.length ? ` · לא נמחקו: ${failed.slice(0, 4).join(', ')}` : ''}` });
  }

  if (!held) steps.push({ name: '/tmp ישן', freed: 0, note: why });
  else {
    const since = now - TMP_AGE_MS;
    const dev = lstatSync(tmp).dev;
    const sizes = new Map();
    /** The quiet entries of `dir` that `keep(name)` lets through, as paths relative to /tmp. */
    const look = (dir, prefix, keep) => {
      let names;
      try { names = readdirSync(dir); } catch { return []; }
      const out = [];
      for (const name of names) {
        if (!keep(name)) continue; // by name first: no walk over what stays anyway
        const p = join(dir, name);
        let st;
        try { st = lstatSync(p); } catch { continue; }
        if (st.uid !== uid || !(st.isDirectory() || st.isFile()) || isHeld(p, held)) continue;
        const size = quietSize(p, since, dev);
        if (size === null) continue;
        sizes.set(`${prefix}${name}`, size);
        out.push(`${prefix}${name}`);
      }
      return out;
    };
    const doomed = look(tmp, '', (n) => byName(n, uid));
    for (const c of cacheDirs(uid)) {
      const st = (() => { try { return lstatSync(join(tmp, c)); } catch { return null; } })();
      if (!st?.isDirectory() || st.uid !== uid) continue;
      doomed.push(...look(join(tmp, c), `${c}/`, () => true)); // inside a cache everything is the cache's own
    }
    // The walk took a while: who holds what, and what changed, again right before each removal.
    const again = await holders();
    if (!again) doomed.length = 0; // went unknown meanwhile: nothing is known to be free
    else held = again;
    let freedQ = 0;
    const removed = [];
    let failed = 0;
    let firstErr = '';
    for (const rel of doomed) {
      const p = join(tmp, rel);
      if (isHeld(p, held) || quietSize(p, since, dev) === null) continue;
      if (!dry) { try { rmSync(p, { recursive: true, force: true }); } catch (e) { failed++; firstErr ||= e.code ?? String(e); continue; } }
      freedQ += sizes.get(rel) ?? 0;
      removed.push(rel);
    }
    steps.push({ name: '/tmp ישן', freed: dry ? 0 : freedQ, note: `${removed.length} פריטים שלא השתנו 24 שעות ואין להם מחזיק${again ? '' : ` (${why})`}${failed ? `, ${failed} לא נמחקו עד הסוף (${firstErr})` : ''}${dry ? ` (היו משחררים ${human(freedQ)})` : ''}: ${removed.slice(0, 8).join(' ')}` });
  }

  const freed = dry ? 0 : Math.max(0, before - used(tmp));
  const result = { at: new Date(now).toISOString(), dry, freed, steps };
  if (!dry) {
    try {
      mkdirSync(stateDir, { recursive: true });
      appendFileSync(join(stateDir, 'disk-clean.log'), JSON.stringify(result) + '\n');
    } catch { /* the log is a record, not a condition */ }
  }
  return result;
}

/** New installs clean only incomplete daily snapshots left by their own dead backup process. */
export function cleanCompany(stateDir, now = Date.now()) {
  const root = join(stateDir, 'daily-backups');
  const removed = [];
  if (!existsSync(root)) return { removed };
  for (const name of readdirSync(root)) {
    const match = /^\.\d{4}-\d{2}-\d{2}-(\d+)$/.exec(name);
    if (!match) continue;
    const path = join(root, name), info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || now - info.mtimeMs < 86_400_000) continue;
    try { process.kill(Number(match[1]), 0); continue; } catch (e) { if (e.code !== 'ESRCH') continue; }
    rmSync(path, { recursive: true }); removed.push(name);
  }
  return { removed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2);
  const ki = argv.indexOf('--closed-tasks');
  const closedTasks = ki >= 0 ? (argv[ki + 1] ?? '').split(',').filter(Boolean).map(Number) : undefined;
  if (argv.includes('--company-only')) {
    console.log(JSON.stringify(cleanCompany(process.env.AGENT_COMPANY_STATE || join(homedir(), '.local/state/agent-company'))));
    process.exit(0);
  }
  const r = await clean({ dryRun: argv.includes('--dry-run'), closedTasks });
  if (argv.includes('--json')) console.log(JSON.stringify(r));
  else {
    console.log(`ניקוי דיסק${r.dry ? ' (ניסיון, לא נמחק כלום)' : ''}: שוחררו ${human(r.freed)}`);
    for (const s of r.steps) console.log(`- ${s.name}: ${s.freed ? human(s.freed) : '0'}${s.note ? ` · ${s.note}` : ''}`);
  }
}
