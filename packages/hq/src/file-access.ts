import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Store } from './store.ts';
import { UploadError } from './uploads.ts';

const within = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

/** Never copied for a worker, wherever its task runs (here or on a node, which mirrors these paths). */
export const deniedDirs = (stateDir: string): string[] =>
  [stateDir, resolve(homedir(), '.config'), resolve(homedir(), '.claude'), resolve(homedir(), '.ssh'), '/srv/browser-work'];

/** Where a worker's files may come from: /tmp and the worktrees of its open tasks. */
export function allowedRoots(store: Store, identity: string): string[] {
  const tasks = store.db.prepare("SELECT worktree FROM tasks WHERE identity = ? AND state IN ('running','resting') AND worktree IS NOT NULL").all(identity) as { worktree: string }[];
  return ['/tmp', ...tasks.map((t) => t.worktree)];
}

/** A file of the incoming message the worker answers (`ref`): it lives here, in hq's uploads, wherever the worker runs. */
export function isAttachment(store: Store, identity: string, path: string, ref?: string): boolean {
  // Only the actual attachments of the referenced incoming message, never all state/uploads.
  const incoming = ref ? store.db.prepare('SELECT attachments FROM messages WHERE id = ? AND to_identity = ?').get(ref, identity) as { attachments: string | null } | undefined : undefined;
  const files = incoming?.attachments ? JSON.parse(incoming.attachments) as { id: string }[] : [];
  return files.some(({ id }) => {
    const row = store.db.prepare('SELECT path FROM uploads WHERE id = ?').get(id) as { path: string } | undefined;
    return row && (path === row.path || within(path, `${row.path}.d`));
  });
}

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };

/**
 * Resolve first: hq copies only what belongs to this task or the message it is answering. `staged`: the directory
 * where hq put what it pulled from a worker's node (remote-files.ts), already checked there with the same bounds.
 */
export function workerPath(store: Store, stateDir: string, identity: string, input: string, ref?: string, staged?: string): string {
  if (!isAbsolute(input)) throw new UploadError(400, 'file path must be absolute');
  let path: string;
  try { path = realpathSync(input); } catch { throw new UploadError(400, `file does not exist: ${input}`); }
  if (staged && within(path, real(staged))) return path;
  if (isAttachment(store, identity, path, ref)) return path;
  const allowed = allowedRoots(store, identity);
  const outside = () => new UploadError(403, `file is outside the allowed task paths: ${input} (allowed: ${allowed.join(', ')})`);
  if (deniedDirs(stateDir).map(real).some((dir) => within(path, dir))) throw outside();
  if (!allowed.map(real).some((dir) => within(path, dir))) throw outside();
  if (!statSync(path).isFile() && !statSync(path).isDirectory()) throw new UploadError(400, 'path must be a regular file or directory');
  return path;
}
