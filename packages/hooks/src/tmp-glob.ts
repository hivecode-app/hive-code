// PreToolUse check: a delete by pattern in the shared /tmp (or /var/tmp) is stopped before it runs, since every shift keeps
// its files there. A guard against a slip, not a class of authority.ts: a path hidden in a variable or a script is not chased,
// nor a list that reaches `xargs rm` from anything but `find` or `ls`.
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { SEPARATORS } from './authority.ts';
import { lex, type Tok } from './guard.ts';
import { sshCommand } from './heavy.ts';
import { named } from './remote-power.ts';

const TMP_GLOB_REASON = (what: string, task: string | undefined): string =>
  `Stopped before it ran: ${what} deletes by pattern in a temp directory all shifts share, so it can take another shift's files. `
  + `Delete by full paths of what you created${task ? `, or by a pattern that starts with your own task (\`/tmp/t${task}-*\`)` : ''}.`;

/** The first level of a path under /tmp or /var/tmp ('' for the directory itself), or null for any other path. */
const underTmp = (path: string): string | null => /^\/(?:var\/)?tmp(?:\/([^/]*)|$)/.exec(path)?.[1] ?? (/^\/(?:var\/)?tmp$/.test(path) ? '' : null);

/** What in the command line deletes by pattern straight under the shared temp directory, or null. */
function scan(command: string, cwd0: string, task: string | undefined, depth = 0, stdin = ''): string | null {
  if (depth > 4) return null;
  let cwd = cwd0; let seg: Tok[] = [];
  const stack: string[] = []; const pushed: string[] = [];
  /** The heredoc this command is fed, and what earlier in its pipeline lists the shared directory. */
  let input = stdin; let listed: string | null = null;
  /** `/tmp/*x`, `/tmp/a?/b`: the pattern picks among everyone's files. `/tmp/my-dir/*` and `/tmp/t<own>-*` do not.
   *  An expansion (`${f%.*}`, `$?`) is not a pattern: its characters are the shell's. */
  const shared = (t: Tok): boolean => {
    const first = t.glob && !t.w!.startsWith('$') ? underTmp(resolve(cwd, t.w!.replace(/\$\{[^{}]*\}|\$[?*]/g, '$v'))) : null;
    return !!first && /[*?[]/.test(first) && !(task && first.startsWith(`t${task}-`));
  };
  const check = (): string | null => {
    const [cmd, ...args] = named(seg.map((t) => t.w!));
    const toks = seg.slice(seg.length - args.length);
    if (cmd === 'pushd') pushed.push(cwd);
    if (cmd === 'popd') cwd = pushed.pop() ?? cwd;
    if (cmd === 'cd' || cmd === 'pushd') cwd = resolve(cwd, (args.find((a) => !a.startsWith('-')) ?? '~').replace(/^~(?=\/|$)/, homedir()));
    if (cmd === 'rm') {
      if (listed && seg.some((t) => /^(?:.*\/)?xargs$/.test(t.w!))) return `\`${listed} | xargs rm\``;
      const hit = toks.find(shared); return hit ? `\`rm ${hit.w}\`` : null;
    }
    if (cmd === 'ls') {
      const dirs = toks.filter((t) => !t.w!.startsWith('-'));
      const hit = (dirs.length ? dirs : [{ w: '.' } as Tok]).find((t) => underTmp(resolve(cwd, t.w!)) === '' || shared(t));
      if (hit) listed = `ls ${hit.w}`;
      return null;
    }
    if (cmd === 'find') {
      const deletes = args.some((a, i) => a === '-delete' || (/^-(?:exec|ok)(?:dir)?$/.test(a) && /^(?:.*\/)?rm$/.test(args[i + 1] ?? '')));
      const from = args.findIndex((a, i) => !/^-(?:[HLP]|O\d*|D)$/.test(a) && args[i - 1] !== '-D');
      const end = args.findIndex((a, i) => i >= from && /^[-(!]/.test(a));
      const roots = end < 0 ? toks.slice(from) : toks.slice(from, end);
      const hit = (roots.length ? roots : [{ w: '.' } as Tok]).find((t) => underTmp(resolve(cwd, t.w!)) === '' || shared(t));
      // `find /tmp -maxdepth 1 -name 't<own>-*'`: the own task, as with rm. Not its opposite, and not a delete that comes before the name.
      const name = args.indexOf('-name'); const act = args.findIndex((a) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(a));
      const own = task && args[args.indexOf('-maxdepth') + 1] === '1' && args[name + 1]?.startsWith(`t${task}-`) && (act < 0 || name < act)
        && !args.some((a) => /^-o(?:r)?$|^,$|^!$|^-not$/.test(a));
      if (!hit || own) return null;
      if (!deletes) listed = `find ${hit.w}`;
      return deletes ? `\`find ${hit.w}\` with a delete` : null;
    }
    // With no command, ssh gives its stdin to the login shell.
    if (cmd === 'ssh') return scan(sshCommand(args)?.command || 'sh', homedir(), task, depth + 1, input);
    if (!cmd || !/^(?:ba|z|da|k)?sh$/.test(cmd)) return null;
    const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    if (c >= 0) return scan(args[c + 1] ?? '', cwd, task, depth + 1, input);
    return args.includes('-s') || args.every((a) => a.startsWith('-')) ? scan(input, cwd, task, depth + 1) : null;
  };
  let redirect = '';
  for (const t of [...lex(command), { op: ';' } as Tok]) {
    for (const sub of t.subs ?? []) { const r = scan(sub, cwd, task, depth + 1); if (r) return r; }
    if (t.w !== undefined) {
      if (!redirect) seg.push(t);
      else if (redirect.startsWith('<<')) input = t.doc ?? t.w; // a heredoc's text, or the word of `<<<`
      redirect = ''; continue;
    }
    if (!SEPARATORS.has(t.op!)) { redirect = t.op!; continue; } // `2>/dev/null`: the next word is where, not an argument
    const r = check(); if (r) return r;
    if (t.op !== '|' && t.op !== '|&' && seg.length) listed = null; // a line may break after the pipe
    seg = []; input = stdin;
    if (t.op === '(') stack.push(cwd);
    if (t.op === ')') cwd = stack.pop() ?? cwd;
  }
  return null;
}

/** The reason to stop a Bash call, or null. `tmpDir`: the shift's own TMPDIR (/tmp/t<N>), which names its task. */
export function checkTmpGlob(input: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }, tmpDir: string | undefined): string | null {
  const command = (input.tool_input as { command?: unknown } | null)?.command;
  if (input.tool_name !== 'Bash' || typeof command !== 'string') return null;
  const task = /\/t(\d+)\/?$/.exec(tmpDir ?? '')?.[1];
  const what = scan(command, typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd(), task);
  return what && TMP_GLOB_REASON(what, task);
}
