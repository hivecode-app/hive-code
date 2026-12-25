import { accessSync, constants, mkdirSync, statSync } from 'node:fs';

/**
 * #526: what a task's tools put in a temp dir (mktemp, a build's scratch, the CLI's own) lands in /tmp/t<N>, which
 * hq removes as it closes the task's worktree (scheduler closeTaskTmp, task 3209), and scripts/disk-clean.mjs later if
 * something held it then. Workers who name their own dirs in /tmp are
 * asked (system-prompt.ts) to put the task number in the name. The task is the one whose worktree the shift runs in
 * (hq names it company-t<N>, scheduler.ts), so an hq and a node one version apart agree without a new flag. Not a
 * task's worktree, or not a directory we can write to (someone else's, a file): no TMPDIR, as before.
 */
export function taskTmpDir(cwd: string, root = '/tmp'): string | undefined {
  const m = /\/company-t(\d+)(?:-[^/]*)?$/.exec(cwd);
  if (!m) return undefined;
  const d = `${root}/t${m[1]}`;
  try {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    accessSync(d, constants.W_OK | constants.X_OK);
    return statSync(d).isDirectory() ? d : undefined;
  } catch { return undefined; }
}
