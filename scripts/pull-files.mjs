// A worker on a node attaches a file (`tell` with `files`, `show`): hq sends this script to the node on stdin
// (remote-files.ts), so it is this hq's version whatever the engine there is on. It checks the paths there, with the
// same bounds hq checks a local worker's (file-access.ts): absolute, inside /tmp or the task's worktree, never under
// the denied dirs, a regular file (or, for `show`, a directory without symlinks), and the size. What passes is copied
// to <stage>/<n>/<name>, from the descriptor it checked, and hq takes <stage> over the node's ssh master (scp).
//   node --input-type=module - '<spec json>'   →   one JSON line: {ok, items: [{staged}]} | {ok: false, status, error}
// Always exit 0 with that line: ssh's runner rejects a non-zero exit with stderr only.
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync, writeSync, constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

const STALE_MS = 3_600_000;
const within = (path, dir) => path === dir || path.startsWith(dir + sep);
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
class Refused extends Error { constructor(status, message) { super(message); this.status = status; } }

function copyFd(fd, to, max) {
  const out = openSync(to, 'wx', 0o600);
  try {
    const buf = Buffer.alloc(1 << 20);
    let n, total = 0;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
      total += n;
      if (total > max) throw new Refused(413, 'file too large');
      writeSync(out, buf, 0, n);
    }
    return total;
  } finally { closeSync(out); }
}

export function pull(spec) {
  const roots = spec.roots.map(real), denied = spec.denied.map(real);
  const allowed = (path, input) => {
    if (denied.some((d) => within(path, d)) || !roots.some((r) => within(path, r))) {
      throw new Refused(403, `file is outside the allowed task paths: ${input} (allowed: ${spec.roots.join(', ')})`);
    }
  };
  // What an earlier pull left (hq restarted in between): older than an hour.
  mkdirSync(dirname(spec.stage), { recursive: true, mode: 0o700 });
  for (const old of readdirSync(dirname(spec.stage))) {
    const p = join(dirname(spec.stage), old);
    try { if (statSync(p).mtimeMs < Date.now() - STALE_MS) rmSync(p, { recursive: true, force: true }); } catch { /* gone already */ }
  }
  mkdirSync(spec.stage, { recursive: true, mode: 0o700 });
  let bytes = 0, files = 0;
  const copyFile = (path, input, to, max) => {
    // A FIFO or a device would block the open, or the read, for good: refused before it is opened.
    if (!lstatSync(path).isFile()) throw new Refused(400, `not a regular file: ${input}`);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      // The descriptor, not the name: a path swapped after the check is still refused.
      allowed(realpathSync(`/proc/self/fd/${fd}`), input);
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Refused(400, `not a regular file: ${input}`);
      if (st.size > max) throw new Refused(413, `file too large: ${input} (${st.size} bytes, at most ${max})`);
      bytes += copyFd(fd, to, max);
      if (++files > spec.maxFiles || bytes > spec.maxTotal) throw new Refused(413, `over ${spec.maxFiles} files or ${spec.maxTotal} bytes`);
    } finally { closeSync(fd); }
  };
  const copyTree = (path, input, to) => {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(path)) {
      const from = join(path, name), st = lstatSync(from);
      if (st.isSymbolicLink()) throw new Refused(403, `artifact symlinks are refused: ${from}`);
      if (st.isDirectory()) copyTree(from, input, join(to, name));
      else copyFile(from, input, join(to, name), spec.maxBytes);
    }
  };
  const items = spec.paths.map((input, i) => {
    if (typeof input !== 'string' || !isAbsolute(input)) throw new Refused(400, `file path must be absolute: ${input}`);
    let path;
    try { path = realpathSync(input); } catch { throw new Refused(400, `file does not exist: ${input}`); }
    allowed(path, input);
    const dir = join(spec.stage, String(i)), staged = join(dir, basename(path) || 'file');
    mkdirSync(dir, { mode: 0o700 });
    if (statSync(path).isDirectory()) {
      if (spec.mode !== 'tree') throw new Refused(400, `a directory, not a file: ${input}`);
      copyTree(path, input, staged);
    } else copyFile(path, input, staged, spec.maxBytes);
    return { staged };
  });
  return items;
}

if (process.argv[1] === '-') {
  let spec = null;
  try { spec = JSON.parse(process.argv[2] ?? ''); } catch { /* answered below */ }
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.paths) || typeof spec.stage !== 'string') {
    process.stdout.write(JSON.stringify({ ok: false, status: 500, error: 'pull-files: bad spec' }) + '\n');
  } else {
    try { process.stdout.write(JSON.stringify({ ok: true, items: pull(spec) }) + '\n'); }
    catch (e) {
      rmSync(spec.stage, { recursive: true, force: true });
      process.stdout.write(JSON.stringify({ ok: false, status: e.status ?? (['ENOENT', 'EACCES', 'EISDIR', 'ELOOP', 'ENOTDIR'].includes(e.code) ? 400 : 500), error: e.status ? e.message : `${e.code ?? 'error'}: ${e.message}` }) + '\n');
    }
  }
}
