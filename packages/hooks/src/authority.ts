// The classes of commands no worker may run (listed for people in docs/install.md, "What workers cannot run"), refused in PreToolUse (#480).
// Workers' instructions do not list them, so each refusal has to say what was blocked and what to do instead.
// Workers run with bypassPermissions, so a PermissionRequest hook (the owner's ~/.claude/hooks/permission-authority.mjs)
// fires only on the rare call that would still prompt: this check runs before every Bash call instead, from the engine,
// so every installation has it. Deliberately tiny, as the owner's list is: pure destruction, an outage, or git that harms another worker.
// The command is read with the checkout guard's lexer, so only what bash would run counts: text in quotes, a heredoc
// body or a grep pattern (`grep -E "(reboot|shutdown)"`, `git commit -m "fix reboot"`) passes, and so does
// `rm -rf ~/projects/x`. `$(…)`, backticks and `bash -c '…'` are read as commands too.
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { lex, realCommand, scanned, type Tok } from './guard.ts';

export const SEPARATORS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);
const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '>&']);
/** A disk, not a file: what a raw write may never target. */
const BLOCK_DEVICE = /^\/dev\/(?:sd|nvme|vd|hd|xvd|mmcblk|dm-|mapper\/|disk\/)/;
const SYSTEM_DIRS = new Set(['/home', '/etc', '/usr', '/var', '/boot', '/root', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/srv']);

export const REFUSE = {
  rm: 'recursive delete of a system or home root',
  mkfs: 'filesystem format',
  dd: 'raw write to a block device',
  fork: 'fork bomb',
  power: 'host power state change: it would kill hq and every running shift',
  branch: 'forced deletion of a git branch: another worker may be on it now',
  worktree: 'removal of a git worktree: another worker may be in it now',
  main: 'direct push to the main branch',
} as const;

type Refusal = (typeof REFUSE)[keyof typeof REFUSE];

/** What to do instead, for every class. */
const INSTEAD: Record<Refusal, string> = {
  [REFUSE.rm]: 'Delete only the directories you mean, by their full path (`rm -rf ~/projects/x/build`).',
  [REFUSE.mkfs]: 'To test with a filesystem, use a directory in `$TMPDIR`. For more disk space, delete build output and caches you made.',
  [REFUSE.dd]: 'Write to a regular file (`dd of=$TMPDIR/disk.img`), not to a device.',
  [REFUSE.fork]: 'To test load, start a fixed number of processes with a time limit (`timeout 60 …`), under `company-run -- <command>`. If it is only text for a file, write it with the file tool.',
  [REFUSE.power]: 'Restart only the service or container that needs it (`systemctl --user restart <unit>`, `docker restart <name>`).',
  [REFUSE.branch]: 'Leave the branch: hq cleans up a task\'s worktree and branch when the task closes, and `gh pr merge --squash --delete-branch` deletes a merged one. '
    + '`git branch -d` works on a branch that is already merged.',
  [REFUSE.worktree]: 'Leave the worktree: hq saves what is uncommitted in it and removes it when its task closes. '
    + 'For a throwaway checkout use `git clone` into `$TMPDIR`, not a worktree.',
  [REFUSE.main]: 'Code reaches main through a pull request: push your own branch (`git push -u origin <branch>`), open a PR with `gh pr create`, and merge it after review and green CI.',
};

/** `:(){ :|:& };:`. In steps, not one pattern with several `.*`: on a long line that takes minutes, and this runs inside shift-host. */
function isForkBomb(s: string): boolean {
  const start = /:\(\)\s*\{/g;
  let checked = -1; // up to here: a later start on a line that was checked has less after it, so it cannot match either
  while (start.exec(s)) {
    if (start.lastIndex <= checked) continue;
    const nl = s.indexOf('\n', start.lastIndex);
    const end = nl < 0 ? s.length : nl;
    const line = s.slice(start.lastIndex, end);
    const pipe = line.indexOf('|');
    const amp = pipe < 0 ? -1 : line.indexOf('&', pipe);
    if (amp >= 0) {
      const close = /\}\s*(?:;\s*)?:/g;
      close.lastIndex = start.lastIndex + amp;
      const c = close.exec(s);
      if (c && c.index < end) return true;
    }
    checked = end;
  }
  return false;
}

/** `/`, home, `/home/<user>` or a system directory, after ~ and $HOME, with any trailing `/` or `/*`. */
function isRoot(p: string, home: string): boolean {
  let e = p;
  for (const pre of ['~', '$HOME', '${HOME}']) if (e === pre || e.startsWith(`${pre}/`)) { e = home + e.slice(pre.length); break; }
  while (e !== '/' && /\/\*?$/.test(e)) e = e.replace(/\/\*?$/, '') || '/';
  if (e === '/' || e === '/*') return true;
  return e === home || SYSTEM_DIRS.has(e) || /^\/home\/[^/]+$/.test(e);
}

/** Where the line is: its directory, and the branch it switched to (undefined: read it from the directory). A branch other
 *  than main is kept through a `cd`: the directory may still say main, and refusing the push of a new branch is the worse mistake. */
interface Place { dir: string; branch?: string }

const MAIN = /^(?:(?:refs\/)?heads\/)?(?:main|master)$/;
const kept = (branch?: string): string | undefined => (branch && !MAIN.test(branch) ? branch : undefined);

/** The branch checked out in `dir`, from its HEAD file. A directory that is not there yet has none. */
function branchOf(dir: string): string | undefined {
  try {
    if (!statSync(dir).isDirectory()) return undefined;
    for (let d = dir; ; d = dirname(d)) {
      const dot = `${d}/.git`;
      const st = statSync(dot, { throwIfNoEntry: false });
      if (st) {
        const git = st.isDirectory() ? dot : resolve(d, readFileSync(dot, 'utf8').replace(/^gitdir:/, '').trim());
        return /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(`${git}/HEAD`, 'utf8'))?.[1];
      }
      if (d === dirname(d)) return undefined;
    }
  } catch { return undefined; }
}

const pathOf = (p: string, dir: string, home: string): string => {
  scanned(dir.length + p.length + 16); // a long run of `cd a;` makes the path longer each time
  return resolve(dir, p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home));
};

/** The ordinary forms only, against a mistake: a name in a variable, an alias, `push --all` or a script is not looked for. */
function checkGit(args: string[], place: Place, home: string): Refusal | null {
  let at = place;
  let i = 0;
  for (; args[i]?.startsWith('-'); i++) {
    if (args[i] === '-C' && args[i + 1] !== undefined) at = { dir: pathOf(args[i + 1]!, at.dir, home), branch: kept(at.branch) };
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]!)) i++;
  }
  const [sub, ...rest] = args.slice(i);
  const short = (letter: string) => rest.some((a) => /^-[a-zA-Z]+$/.test(a) && a.includes(letter));
  if (sub === 'branch') return short('D') || ((short('d') || rest.includes('--delete')) && (short('f') || rest.includes('--force'))) ? REFUSE.branch : null;
  if (sub === 'worktree') return rest[0] === 'remove' ? REFUSE.worktree : null;
  if ((sub === 'checkout' || sub === 'switch') && !rest.includes('--')) {
    const made = rest.findIndex((a) => /^(?:-[a-zA-Z]*[bBcC]|--create|--force-create|--orphan)$/.test(a));
    const names = made >= 0 ? rest.slice(made + 1, made + 2) : rest.filter((a) => a === '-' || !a.startsWith('-'));
    if (names.length === 1) place.branch = at === place ? names[0] : kept(names[0]); // more than one: files taken from a branch
    return null;
  }
  if (sub !== 'push' || short('n') || rest.includes('--dry-run')) return null;
  const names = rest.filter((a, n) => !a.startsWith('-') && !['-o', '--push-option', '--receive-pack', '--exec', '--repo'].includes(rest[n - 1] ?? ''));
  const refs = names.slice(rest.some((a) => a.startsWith('--repo')) ? 0 : 1);
  if (!refs.length && rest.includes('--tags')) return null;
  const here = (): boolean => MAIN.test(at.branch ?? branchOf(at.dir) ?? '');
  const hits = refs.length ? refs.some((r) => { const to = r.replace(/^\+/, '').split(':').at(-1)!; return MAIN.test(to) || (/^(?:HEAD|@)$/.test(to) && here()); }) : here();
  return hits ? REFUSE.main : null;
}

/** A command (its name without the directory) that restarts or stops the machine it runs on, whatever its flags: `reboot -h` restarts. */
export function isPower([cmd, ...args]: string[]): boolean {
  if (['shutdown', 'reboot', 'poweroff', 'halt'].includes(cmd ?? '')) return true;
  if (cmd === 'systemctl') return ['poweroff', 'reboot', 'halt', 'kexec'].includes(args.find(a => !a.startsWith('-')) ?? '');
  return (cmd === 'init' || cmd === 'telinit') && ['0', '6'].includes(args[0] ?? '');
}

function checkSimple(words: string[], home: string, depth: number, place: Place): Refusal | null {
  const [path, ...args] = realCommand(words);
  if (!path) return null;
  const cmd = path.replace(/^.*\//, '');
  if (/^(?:ba|z|da|k)?sh$/.test(cmd)) {
    const c = args.findIndex(a => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    return c >= 0 && args[c + 1] !== undefined ? checkLine(args[c + 1]!, home, { ...place }, depth + 1) : null;
  }
  if (cmd === 'cd') { place.dir = pathOf(args[0] ?? '~', place.dir, home); place.branch = kept(place.branch); return null; }
  if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'checkout') { place.branch = 'pr'; return null; }
  if (cmd === 'git') return checkGit(args, place, home);
  if (cmd === 'rm') {
    const recursive = args.some(a => /^-[a-zA-Z]*[rR]/.test(a) || a === '--recursive');
    return recursive && args.some(a => !a.startsWith('-') && isRoot(a, home)) ? REFUSE.rm : null;
  }
  if (/^mkfs(?:\.\w+)?$/.test(cmd)) return REFUSE.mkfs;
  if (cmd === 'dd') return args.some(a => a.startsWith('of=') && BLOCK_DEVICE.test(a.slice(3))) ? REFUSE.dd : null;
  return isPower([cmd, ...args]) ? REFUSE.power : null;
}

function checkLine(command: string, home: string, place: Place, depth = 0): Refusal | null {
  if (depth > 4) return null;
  if (isForkBomb(command)) return REFUSE.fork;
  const toks: Tok[] = lex(command);
  let words: string[] = [];
  const outer: Place[] = []; // a subshell's `cd` ends with it
  const flush = (): Refusal | null => { const r = checkSimple(words, home, depth, place); words = []; return r; };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    for (const sub of t.subs ?? []) { const r = checkLine(sub, home, { ...place }, depth + 1); if (r) return r; }
    if (t.w !== undefined) { words.push(t.w); continue; }
    if (SEPARATORS.has(t.op!)) {
      const r = flush(); if (r) return r;
      if (t.op === '(') outer.push({ ...place });
      if (t.op === ')') place = outer.pop() ?? place;
      continue;
    }
    const next = toks[i + 1];
    if (next?.w === undefined) continue;
    i++; // a redirection's operand is never a command word
    for (const sub of next.subs ?? []) { const r = checkLine(sub, home, { ...place }, depth + 1); if (r) return r; }
    if (WRITE_REDIRECTS.has(t.op!) && BLOCK_DEVICE.test(next.w)) return REFUSE.dd;
  }
  return flush();
}

/** The refusal for a tool call, or null. Only Bash runs commands; files are the checkout guard's business (guard.ts). */
export function checkAuthority(input: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }, home = homedir()): string | null {
  if (input.tool_name !== 'Bash') return null;
  const command = (input.tool_input as { command?: unknown } | null)?.command;
  if (typeof command !== 'string') return null;
  const why = checkLine(command, home, { dir: typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd() });
  return why
    ? `Permission authority refused this: ${why}. Nothing in this command ran. ${INSTEAD[why]} If this exact command is really needed, ask the owner directly.`
    : null;
}
