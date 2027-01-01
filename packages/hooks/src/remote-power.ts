// PreToolUse check: ssh that restarts or stops the server it reaches passes only when the command says so.
// `reboot -h` does not print help: systemd ignores the flag, and the server restarts. So no
// flag is read as harmless. A guard against a slip, not a class of authority.ts (which keeps this machine): a verb in a
// variable or a script file, `echo reboot | ssh x bash`, and runners like `flock` or `tmux` are not chased.
import { isPower, SEPARATORS } from './authority.ts';
import { lex, realCommand, type Tok } from './guard.ts';
import { sshCommand } from './heavy.ts';

/** `REBOOT_OK=<server>:<why>` where a command starts: a deliberate restart. The name is for whoever reads it: it is not compared
 *  with the ssh host (an alias, an address), and one mark covers the whole command. */
const DELIBERATE = /(?:^|[;&\n])[ \t]*(?:export[ \t]+)?REBOOT_OK=["']?[\w.-]+:[^\s"']/;

const REMOTE_POWER_REASON = (what: string): string =>
  `Stopped before it ran: \`${what}\` over ssh restarts or stops that server, with any flag (\`reboot -h\` restarts it too; for help: \`man reboot\`). `
  + 'If the restart is deliberate, put `REBOOT_OK=<server>:<why>` at the head of the command.';

/** realCommand, with the program's name without its directory (`/sbin/reboot` is `reboot`). */
export const named = (words: string[]): string[] => { const [cmd, ...args] = realCommand(words); return cmd === undefined ? [] : [cmd.replace(/^.*\//, ''), ...args]; };

/** The command in the line that restarts a server reached over ssh, or null. `stdin`: the heredoc the line is fed. */
function scan(command: string, remote: boolean, stdin = '', depth = 0): string | null {
  if (depth > 4) return null;
  let words: string[] = []; let input = stdin; let redirect = '';
  const check = (): string | null => {
    const real = named(words); const [cmd, ...args] = real;
    if (remote && isPower(real) && !(cmd === 'shutdown' && args.length === 1 && args[0] === '-c')) return real.join(' '); // `-c` cancels one
    // With no command, ssh gives its stdin to the login shell.
    if (cmd === 'ssh') return scan(sshCommand(args)?.command || 'sh', true, input, depth + 1);
    if (!cmd || !/^(?:ba|z|da|k)?sh$/.test(cmd)) return null;
    const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    if (c >= 0) return scan(args[c + 1] ?? '', remote, input, depth + 1);
    return args.includes('-s') || args.every((a) => a.startsWith('-')) ? scan(input, remote, '', depth + 1) : null;
  };
  for (const t of [...lex(command), { op: ';' } as Tok]) {
    for (const sub of t.subs ?? []) { const r = scan(sub, remote, '', depth + 1); if (r) return r; }
    if (t.w !== undefined) {
      if (!redirect) words.push(t.w);
      else if (redirect.startsWith('<<')) input = t.doc ?? t.w; // a heredoc's text, or the word of `<<<`
      redirect = ''; continue;
    }
    if (!SEPARATORS.has(t.op!)) { redirect = t.op!; continue; }
    const r = check(); if (r) return r;
    words = []; input = stdin; redirect = '';
  }
  return null;
}

/** The reason to stop a Bash call, or null. */
export function checkRemotePower(input: { tool_name?: unknown; tool_input?: unknown }): string | null {
  const command = (input.tool_input as { command?: unknown } | null)?.command;
  if (input.tool_name !== 'Bash' || typeof command !== 'string' || DELIBERATE.test(command)) return null;
  const what = scan(command, false);
  return what && REMOTE_POWER_REASON(what);
}
