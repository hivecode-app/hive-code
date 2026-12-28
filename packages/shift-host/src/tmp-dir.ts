import { accessSync, constants, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** In a TMPDIR hq made for a task: whose it is, the task's worktree. scripts/disk-clean.mjs reads the same name. */
export const TMP_MARK = '.hive-code-task';

/**
 * #526: what a task's tools put in a temp dir (mktemp, a build's scratch, the CLI's own) lands in /tmp/t<N>, which
 * hq removes as it closes the task's worktree (scheduler closeTaskTmp, task 3209), and scripts/disk-clean.mjs later if
 * something held it then. Workers who name their own dirs in /tmp are
 * asked (system-prompt.ts) to put the task number in the name. The task is the one whose worktree the shift runs in
 * (hq names it company-t<N>, scheduler.ts), so an hq and a node one version apart agree without a new flag. Not a
 * task's worktree, or not a directory we can write to (someone else's, a file): no TMPDIR, as before.
 *
 * /tmp/t<N> is a name anyone may use, so the name is not proof: the directory is marked with the task's worktree only here,
 * where it is created, and hq removes at close only what carries this task's mark. One that was there before (another
 * tool's, another hq's task with the same number) is used, never marked and never removed at close.
 */
export function taskTmpDir(cwd: string, root = '/tmp'): string | undefined {
  const m = /^(.*\/company-t(\d+))(?:-[^/]*)?$/.exec(cwd);
  if (!m) return undefined;
  const d = `${root}/t${m[2]}`;
  try {
    try {
      mkdirSync(d, { mode: 0o700 }); // not recursive: an existing one throws, and is not ours to mark
      writeFileSync(join(d, TMP_MARK), `${m[1]}\n`, { flag: 'wx', mode: 0o600 });
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    accessSync(d, constants.W_OK | constants.X_OK);
    return statSync(d).isDirectory() ? d : undefined;
  } catch { return undefined; }
}
