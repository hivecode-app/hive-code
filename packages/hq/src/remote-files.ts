// What a worker on a node attaches (`tell` with `files`, `show` with `path`) is a path there, not here: the task's
// worktree and /tmp/t<N> live on the node (nodes.ts). hq ran on hq-host and refused such a path as missing, or worse,
// took a file at the same path here (task 3323). Now the path is checked on the node with the same bounds as here
// (scripts/pull-files.mjs, sent on stdin), copied there to a stage under the state dir, and taken here over the node's
// ssh master (RemoteNode.copyFrom). What comes back is a directory here that uploads.ts and artifacts.ts accept
// as `staged`, and it is removed once they copied it.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from './store.ts';
import { allowedRoots, deniedDirs, isAttachment } from './file-access.ts';
import { LOCAL, NodeUnreachable, PULL_TIMEOUT_MS, q, type Nodes, type RemoteNode } from './nodes.ts';
import { UPLOAD_MAX_BYTES, UploadError } from './uploads.ts';

/** `files`: up to 20 regular files (a tell). `tree`: one file or a directory (show), within the artifact's bounds. */
export type PullMode = 'files' | 'tree';
const BOUNDS: Record<PullMode, { maxBytes: number; maxFiles: number; maxTotal: number }> = {
  files: { maxBytes: UPLOAD_MAX_BYTES, maxFiles: 20, maxTotal: 20 * UPLOAD_MAX_BYTES },
  // artifacts.ts MAX_BYTES and MAX_FILES: stage() checks them again here.
  tree: { maxBytes: 50 * 1024 * 1024, maxFiles: 2000, maxTotal: 50 * 1024 * 1024 },
};
const SCRIPT = fileURLToPath(new URL('../../../scripts/pull-files.mjs', import.meta.url));

export interface Pulled {
  /** The paths in the order given: a staged copy here for what came from the node, the path itself otherwise. */
  paths: string[];
  /** The stage here, for `staged` and to remove after; null when nothing came from a node. */
  dir: string | null;
}

export class RemoteFiles {
  private store: Store;
  private stateDir: string;
  private nodes: Nodes;
  constructor(store: Store, stateDir: string, nodes: Nodes) {
    this.store = store; this.stateDir = stateDir; this.nodes = nodes;
    // A pull cut by an hq restart: nothing reads it any more.
    rmSync(join(stateDir, 'pulled'), { recursive: true, force: true });
  }

  /**
   * The node the op's shift runs on; null = here. The shift, not the task: a node task's codex/lean continuity runs
   * here (shifts.machine local). An op with no shift of ours: the machine of the worker's open task.
   * A node hq no longer has: the file cannot be reached.
   */
  nodeOf(identity: string, shift?: string): RemoteNode | null {
    const s = shift ? this.store.db.prepare('SELECT machine FROM shifts WHERE id = ? AND identity = ?').get(shift, identity) as { machine: string } | undefined : undefined;
    const machine = s ? s.machine : (this.store.db.prepare(`SELECT machine FROM tasks WHERE identity = ? AND state IN ('running','resting') ORDER BY updated_at DESC LIMIT 1`)
      .get(identity) as { machine: string | null } | undefined)?.machine;
    if (!machine || machine === LOCAL) return null;
    const node = this.nodes.get(machine);
    if (!node) throw new UploadError(400, `your shift runs on ${machine}, which hq no longer has in its nodes: its files cannot be fetched`);
    return node;
  }

  async pull(identity: string, shift: string | undefined, paths: string[], mode: PullMode, ref?: string): Promise<Pulled> {
    const node = this.nodeOf(identity, shift);
    if (!node) return { paths, dir: null };
    // The files of the message it answers are hq's own uploads, here.
    const there = paths.map((p, i) => ({ p, i })).filter(({ p }) => !isAttachment(this.store, identity, p, ref));
    if (!there.length) return { paths, dir: null };
    const name = randomUUID();
    const stage = join(this.stateDir, 'pull', name), dir = join(this.stateDir, 'pulled', name);
    const spec = { stage, mode, paths: there.map(({ p }) => p), roots: allowedRoots(this.store, identity), denied: deniedDirs(this.stateDir), ...BOUNDS[mode] };
    const where = node.def.name;
    try {
      let out: string;
      try { out = await node.exec(`node --input-type=module - ${q(JSON.stringify(spec))}`, readFileSync(SCRIPT, 'utf8'), PULL_TIMEOUT_MS); }
      catch (e) { throw unreachable(where, e); }
      let r: { ok: boolean; status?: number; error?: string; items?: { staged: string }[] };
      try { r = JSON.parse(out.trim().split('\n').pop() ?? ''); } catch { throw new UploadError(400, `fetching the file from ${where} failed: pull-files answered ${out.slice(-300)}`); }
      // Refused there, or failed there (no room on the node): told to the worker, not sent again forever by its WAL.
      if (!r.ok) throw new UploadError(r.status && r.status < 500 ? r.status : 400, `${r.error ?? 'refused'} (on ${where}, where your shift runs)`);
      mkdirSync(join(this.stateDir, 'pulled'), { recursive: true, mode: 0o700 });
      try { await node.copyFrom(stage, dir); } catch (e) { throw unreachable(where, e); }
      const result = [...paths];
      there.forEach(({ i }, n) => { result[i] = join(dir, relative(stage, r.items![n]!.staged)); });
      return { paths: result, dir };
    } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
    finally { await node.exec(`rm -rf ${q(stage)}`, undefined, 60_000).catch(() => {}); }
  }

  /** Done with what was pulled: uploads.ts and artifacts.ts copied it to their own dirs. */
  done(p: Pulled): void { if (p.dir) rmSync(p.dir, { recursive: true, force: true }); }
}

/**
 * The node down: 503, so the worker's WAL sends the op again once it is back (the worker runs there, so it waits anyway).
 * Any other failure is told to the worker with the reason (400): a WAL retries a 5xx at its head forever.
 */
function unreachable(where: string, e: unknown): UploadError {
  const msg = (e as Error).message;
  return e instanceof NodeUnreachable ? new UploadError(503, `${where} is unreachable now, the file is fetched when it is back: ${msg}`)
    : new UploadError(400, `fetching the file from ${where} failed: ${msg}`);
}
