// PreToolUse check: a delete by pattern in the shared /tmp (or /var/tmp) is stopped before it runs, since every shift keeps
// its files there. A guard against a slip, not a class of authority.ts: a path hidden in a variable or a script is not chased.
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
function scan(command: string, cwd0: string, task: string | undefined, depth = 0): string | null {
  if (depth > 4) return null;
  let cwd = cwd0; let seg: Tok[] = [];
  const stack: string[] = [];
  /** `/tmp/*x`, `/tmp/a?/b`: the pattern picks among everyone's files. `/tmp/my-dir/*` and `/tmp/t<own>-*` do not.
   *  An expansion (`${f%.*}`, `$?`) is not a pattern: its characters are the shell's. */
  const shared = (t: Tok): boolean => {
    const first = t.glob && !t.w!.startsWith('$') ? underTmp(resolve(cwd, t.w!.replace(/\$\{[^}]*\}|\$[?*]/g, '$v'))) : null;
    return !!first && /[*?[]/.test(first) && !(task && first.startsWith(`t${task}-`));
  };
  const check = (): string | null => {
    const [cmd, ...args] = named(seg.map((t) => t.w!));
    const toks = seg.slice(seg.length - args.length);
    if (cmd === 'cd' || cmd === 'pushd') cwd = resolve(cwd, (args.find((a) => !a.startsWith('-')) ?? '~').replace(/^~(?=\/|$)/, homedir()));
    if (cmd === 'rm') { const hit = toks.find(shared); return hit ? `\`rm ${hit.w}\`` : null; }
    if (cmd === 'find') {
      const deletes = args.some((a, i) => a === '-delete' || (/^-(?:exec|ok)(?:dir)?$/.test(a) && /^(?:.*\/)?rm$/.test(args[i + 1] ?? '')));
      const from = args.findIndex((a) => !/^-[HLP]$/.test(a));
      const end = args.findIndex((a, i) => i >= from && /^[-(!]/.test(a));
      const roots = end < 0 ? toks.slice(from) : toks.slice(from, end);
      const hit = (roots.length ? roots : [{ w: '.' } as Tok]).find((t) => underTmp(resolve(cwd, t.w!)) === '' || shared(t));
      return deletes && hit ? `\`find ${hit.w}\` with a delete` : null;
    }
    if (cmd === 'ssh') { const r = sshCommand(args); return r && scan(r.command, homedir(), task, depth + 1); }
    const c = cmd && /^(?:ba|z|da|k)?sh$/.test(cmd) ? args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) : -1;
    return c >= 0 ? scan(args[c + 1] ?? '', cwd, task, depth + 1) : null;
  };
  let redirect = false;
  for (const t of [...lex(command), { op: ';' } as Tok]) {
    for (const sub of t.subs ?? []) { const r = scan(sub, cwd, task, depth + 1); if (r) return r; }
    if (t.w !== undefined) { if (!redirect) seg.push(t); redirect = false; continue; }
    redirect = !SEPARATORS.has(t.op!); // `2>/dev/null`: the next word is where, not an argument
    if (redirect) continue;
    const r = check(); if (r) return r;
    seg = [];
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
