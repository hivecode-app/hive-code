// PreToolUse guard (#115): no shift writes into the main agent-company checkout, the one hq runs and
// deploys from, nor into the company's own checkout (COMPANY_HOME), the one hq reads the contract and memory from. Work happens in a worktree under <checkout>/.worktrees/, memory files change through
// `remember` with `file` (hq folds them into a PR). Pure and synchronous: it runs before every tool call.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const GUARDED_TOOLS = ['Write', 'Edit', 'NotebookEdit', 'Bash'] as const;
/** Codex's file edit: the patch is text, in `tool_input.command`. A patch run from the shell reaches the hook under this name too. */
export const PATCH_TOOL = 'apply_patch';
/** PreToolUse matcher for the generated settings (adapter buildSettings). */
export const GUARD_MATCHER = GUARDED_TOOLS.join('|');

export interface GuardInput {
  tool_name?: unknown;
  tool_input?: unknown;
  cwd?: unknown;
}

export interface GuardEnv {
  /** The main checkout (COMPANY_REPO); default ~/projects/agent-company. */
  repo?: string;
  /** The company's checkout (COMPANY_HOME), when it is outside the engine's. */
  company?: string;
  identity?: string;
  home?: string;
  /** org.yaml of the company still says `setup: pending` (companySetupPending): its checkout is open to the setup. */
  setupPending?: boolean;
}

/** Who may run scripts/deploy.sh from the main checkout: the project's CEO. hq itself is no Claude session. */
const DEPLOYER = 'adi';

export const GUARD_REASON = (what: string, root: string): string =>
  `${what} blocked: this is the main checkout of agent-company (\`${root}\`), which hq runs from and deploys from. `
  + 'To update a memory file (what is open, lessons, log): `remember` with `file` (a path under `memory/`) and `mode` (`append` or `replace`), '
  + 'and hq puts it in a combined PR. Any other change: a PR from a worktree of your own (`git worktree add -b <branch> .worktrees/<name>` from inside the repo), '
  + 'and edit only inside `.worktrees/<name>`.';

export const COMPANY_GUARD_REASON = (what: string, root: string): string =>
  `${what} blocked: this is the company's main checkout (\`${root}\`, \`COMPANY_HOME\`), which hq reads the contract and memory from. `
  + 'To update a memory file (what is open, lessons, log): `remember` with `file` (a path under `memory/`) and `mode` (`append` or `replace`), '
  + 'and hq puts it in itself. Any other change to the contract: a PR from a worktree of your own in the company repo (`git worktree add -b <branch> .worktrees/<name>` from inside it), '
  + 'and edit only inside `.worktrees/<name>`.';

/** git subcommands that move HEAD or rewrite the working tree. In the main checkout only a deploy may do that (22/10:
 *  a `git pull` there put undeployed code into every new shift), and in the company's only hq (company-sync.ts). Reading (`log`, `show`, `fetch`, `worktree add`) passes. */
export const GIT_HEAD_MOVES = new Set(['pull', 'checkout', 'switch', 'reset', 'merge', 'rebase', 'restore']);

export const GIT_MOVE_REASON = (what: string, root: string, company: boolean): string =>
  `${what} blocked: \`${root}\` is the main checkout ${company ? "of the company, which hq reads the contract and memory from" : 'of agent-company, which hq and shift-host run from'}, `
  + (company ? 'and only hq moves it: it fast-forwards to origin/main by itself after a merge. To ask for it now, or to see what is in the way: `company sync`. '
    : 'and it moves only in a deploy (`scripts/deploy.sh`). Code that was merged and not yet deployed does not go into it. ')
  + 'To read a file as it is on main: `git fetch origin`, then `git -C <checkout> show origin/main:<path>`. '
  + 'To work on the code: a worktree of your own (`git worktree add -b <branch> .worktrees/<name> origin/main` from inside the repo), where any `git` is allowed.';

/** The protected root, or null when there is none (a dev worktree set as COMPANY_REPO protects nothing). */
export function protectedRoot(env: GuardEnv): string | null {
  const home = env.home ?? homedir();
  const root = resolve(expandHome(env.repo || join(home, 'projects', 'agent-company'), home));
  return root.split(sep).includes('.worktrees') ? null : root;
}

/** The company's checkout to protect too: COMPANY_HOME when set, not a worktree, and not inside the engine root
 *  (which already covers it, as before the split). */
export function companyRoot(env: GuardEnv): string | null {
  // A new company: the setup conversation writes the contract into COMPANY_HOME and commits it there, the one commit
  // without a PR (skills/setup, "What gets created"). It deletes `setup: pending` in the same command as that commit.
  if (!env.company || env.setupPending) return null;
  const home = env.home ?? homedir();
  const c = resolve(expandHome(env.company, home));
  if (c.split(sep).includes('.worktrees')) return null;
  const engine = protectedRoot(env);
  return engine && inMainCheckout(c, engine) ? null : c;
}

function expandHome(p: string, home: string): string {
  if (p === '~' || p === '$HOME' || p === '${HOME}') return home;
  for (const pre of ['~/', '$HOME/', '${HOME}/']) if (p.startsWith(pre)) return join(home, p.slice(pre.length));
  return p;
}

/** COMPANY_HOME/company/org.yaml has the top-level `setup: pending` (the starter's, until the setup commits), quoted or
 *  with a comment, as hq's YAML read of it (packages/hq/src/onboarding.ts setupPending) sees it. */
export function companySetupPending(company: string | undefined, home = homedir()): boolean {
  if (!company) return false;
  try { return /^setup:\s*(["']?)pending\1\s*(?:#.*)?$/m.test(readFileSync(join(resolve(expandHome(company, home)), 'company', 'org.yaml'), 'utf8')); }
  catch { return false; }
}

/** Under root and not under root/.worktrees/. */
export function inMainCheckout(path: string, root: string): boolean {
  if (path !== root && !path.startsWith(root + sep)) return false;
  const rest = path.slice(root.length + 1).split(sep);
  return rest[0] !== '.worktrees';
}

/** Returns the Hebrew reason when the call writes into the main checkout, otherwise null. */
export function checkToolUse(input: GuardInput, env: GuardEnv): string | null {
  const engine = protectedRoot(env);
  const company = companyRoot(env);
  if (engine) { const r = checkRoot(input, env, engine, GUARD_REASON, env.identity === DEPLOYER); if (r) return r; }
  return company ? checkRoot(input, env, company, COMPANY_GUARD_REASON, false) : null;
}

function checkRoot(input: GuardInput, env: GuardEnv, root: string, reason: (what: string, root: string) => string,
  deployer: boolean): string | null {
  const home = env.home ?? homedir();
  const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
  const ti = (input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}) as Record<string, unknown>;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const abs = (p: string): string => { const e = expandHome(p, home); return isAbsolute(e) ? resolve(e) : resolve(cwd, e); };

  if (tool === 'Write' || tool === 'Edit' || tool === 'NotebookEdit') {
    const p = ti.file_path ?? ti.notebook_path;
    if (typeof p !== 'string' || !p) return null;
    const target = abs(p);
    return inMainCheckout(target, root) ? reason(`\`${tool}\` on \`${target}\``, root) : null;
  }
  if (tool === PATCH_TOOL && typeof ti.command === 'string') {
    const target = patchTargets(ti.command).map(abs).find((p) => inMainCheckout(p, root));
    return target ? reason(`\`${tool}\` on \`${target}\``, root) : null;
  }
  if (tool === 'Bash' && typeof ti.command === 'string') {
    const hit = bashWrite(withRoots(ti.command, env), cwd, root, home, deployer);
    if (!hit) return null;
    const move = /^`git (\w+)`/.exec(hit);
    return move && GIT_HEAD_MOVES.has(move[1]!) ? GIT_MOVE_REASON(hit, root, reason === COMPANY_GUARD_REASON) : reason(`\`Bash\` (${hit})`, root);
  }
  return null;
}

/** The files a Codex patch adds, updates, deletes or moves to, as written. */
export function patchTargets(patch: string): string[] {
  return [...patch.matchAll(/^[ \t]*\*\*\* (?:Add File|Update File|Delete File|Move to):[ \t]*(.+?)[ \t\r]*$/gm)].map((m) => m[1]!);
}

/** COMPANY_HOME and COMPANY_REPO, which every shift has in its environment, as the paths they hold. A command that sets one
 *  itself (a scratch company) means its own. */
function withRoots(command: string, env: GuardEnv): string {
  let out = command;
  for (const [name, path] of [['COMPANY_HOME', env.company], ['COMPANY_REPO', env.repo]] as const) {
    if (!path || new RegExp(`(?:^|[\\s;&|(])${name}=`).test(command)) continue;
    const q = `["']${name}["']`;
    out = out.replace(new RegExp(`\\$\\{${name}\\}|\\$${name}\\b|\\bprocess\\.env(?:\\.${name}\\b|\\[${q}\\])|\\bos\\.(?:environ\\[${q}\\]|environ\\.get\\(${q}\\)|getenv\\(${q}\\))`, 'g'), () => path);
  }
  return out;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
/** The flag that takes inline code, by interpreter. */
const INLINE: readonly [RegExp, RegExp][] = [
  [/^python[\d.]*$/, /^-[a-zA-Z]*c$/],
  [/^(perl|ruby)$/, /^-[a-zA-Z]*[eE]$/],
  [/^(node|nodejs|bun|deno)$/, /^(-[a-z]*[ep]|--eval|--print|eval)$/],
];
const VALUE_OPTION = /^([-+][oOrWX]|--(require|import|loader|input-type|conditions|env-file))$/;

/** The inline code among an interpreter's own options; what comes after a script name (or `-m`) is the script's. */
function inlineCode(args: string[], flag: RegExp): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (flag.test(a)) return args[i + 1] === '--' ? args[i + 2] : args[i + 1];
    const eq = /^--(?:eval|print)=([^]*)$/.exec(a);
    if (eq) return eq[1];
    if (a === '-m' || !/^[-+]/.test(a)) return undefined;
    if (VALUE_OPTION.test(a)) i++;
  }
  return undefined;
}

const RUNS = /exec|spawn|subprocess|system|popen|`/i;
/** `git <sub>` in one string, or as an argument list (`'git', ['-C', dir, 'merge'`). */
const INLINE_GIT = new RegExp(`(?<![\\w./-])git["'\`]?[\\s,(["'\`]*(?:-[Cc]["'\`]?[\\s,]+(?:[\\w.]+\\((?:[^()]|\\([^()]*\\))*\\)|[^\\s,]+)[\\s,"'\`]+|-[\\w-]+(?:=[^\\s,"'\`]*)?[\\s,"'\`]+)*(commit|${[...GIT_HEAD_MOVES].join('|')})(?![\\w-])`);

/** Inline code (`node -e`, `python -c`) that runs git to move the checkout or commit in it: the subcommand, or null. Read as
 *  text: the checkout counts when the code names its root, or runs inside it and names no worktree. */
function inlineGit(code: string, cwd: string, root: string, home: string): string | null {
  const sub = RUNS.test(code) ? INLINE_GIT.exec(code)?.[1] : undefined;
  if (!sub) return null;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rel = relative(home, root);
  const homes = `(?:~|\\$HOME|\\$\\{HOME\\}|homedir\\(\\)|env\\.HOME|expanduser\\(["']~["']\\))["'\`\\s+,})]*/?["'\`]?`;
  const named = new RegExp(`(?:(?<![\\w.-])${esc(root)}${rel.startsWith('..') ? '' : `|${homes}${esc(rel)}`})(?!/?[\\w.-])`);
  return named.test(code) || (inMainCheckout(cwd, root) && !code.includes('.worktrees/')) ? sub : null;
}

/**
 * Simple detection, not a shell: `>`/`>>` redirections, `tee`, `sed -i`, `cp`/`mv`/`install`, `git commit` and the
 * `GIT_HEAD_MOVES` subcommands, with `cd`
 * tracked across `&&`/`;` (and undone when a subshell ends). Quotes, heredoc bodies, `$(…)`, `((…))` and `[[…]]` are not
 * commands, and a target hidden in a variable is not guessed at. `sh -c` and `eval` strings are read as commands, and
 * `node -e` and the like by inlineGit; a script file or a heredoc fed to an interpreter is not read. `deployer`: the command that runs `scripts/deploy.sh`
 * passes (only that one, not the rest of the line). Returns what wrote into the main checkout, or null.
 */
export function bashWrite(command: string, cwd0: string, root: string, home: string, deployer = false): string | null {
  let cwd = cwd0;
  const stack: string[] = [];
  const abs = (p: string): string => { const e = expandHome(p, home); return isAbsolute(e) ? resolve(e) : resolve(cwd, e); };
  /** A path we can resolve without running the shell: no `$`/backtick left after ~ and $HOME. */
  const hit = (p: string): boolean => { const e = expandHome(p, home); return !/[$`]/.test(e) && inMainCheckout(abs(p), root); };

  let seg: Tok[] = [];
  const check = (): string | null => {
    const words: string[] = [];
    let redirect: string | null = null;
    for (let i = 0; i < seg.length; i++) {
      const t = seg[i]!;
      if (t.w !== undefined) { words.push(t.w); continue; }
      const next = seg[i + 1]?.w;
      if (next === undefined) continue;
      i++; // an operator's operand is never a command word
      if (redirect || !WRITE_REDIRECTS.has(t.op!) || next.startsWith('/dev/') || (t.op === '>&' && /^(\d+|-)$/.test(next))) continue;
      if (hit(next)) redirect = `Writing to \`${abs(next)}\``;
    }
    // `$(…)` and backticks run too (lex keeps what bash would run: not in single quotes, not escaped, not `$((…))`).
    for (const t of seg) for (const inner of t.subs ?? []) { const r = bashWrite(inner, cwd, root, home); if (r) return r; }
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift();
    const [cmd, ...args] = words;
    const deploy = (w: string | undefined) => !!w && /(^|\/)scripts\/deploy\.sh$/.test(w);
    if (deployer && (deploy(cmd) || ((cmd === 'bash' || cmd === 'sh') && deploy(args[0])))) return null;
    if (redirect) return redirect;
    if (!cmd) return null;
    if (cmd === 'cd' || cmd === 'pushd') { cwd = args[0] && args[0] !== '-' ? abs(args[0]) : home; scanned(cwd.length); return null; }
    if (/(^|\/)apply_?patch$/.test(cmd)) { // Codex runs a patch under both names
      const p = patchTargets(command).find(hit);
      if (p) return `\`${cmd}\` on \`${abs(p)}\``;
    }
    const base = cmd.replace(/^.*\//, '');
    if (cmd === 'eval') return bashWrite(args.join(' '), cwd, root, home);
    if (SHELLS.has(base)) {
      const code = inlineCode(args, /^-[a-z]*c$/);
      return code ? bashWrite(code, cwd, root, home) : null;
    }
    const flag = INLINE.find(([name]) => name.test(base))?.[1];
    if (flag) {
      const code = inlineCode(args, flag);
      const sub = code && inlineGit(code, cwd, root, home);
      return sub ? `\`git ${sub}\` in \`${root}\` through \`${base}\`` : null;
    }
    if (cmd === 'tee') {
      for (const a of args) if (!a.startsWith('-') && hit(a)) return `\`tee\` to \`${abs(a)}\``;
    }
    if (cmd === 'sed' && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) {
      const scripted = args.some((a) => a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'));
      const files = args.filter((a, i) => !a.startsWith('-') && !(i > 0 && /^-[a-zA-Z]*[ef]$/.test(args[i - 1]!)));
      for (const f of scripted ? files : files.slice(1)) if (hit(f)) return `\`sed -i\` on \`${abs(f)}\``;
    }
    if (cmd === 'cp' || cmd === 'mv' || cmd === 'install') {
      const t = args.findIndex((a) => /^-[a-zA-Z]*t$/.test(a) || a.startsWith('--target-directory'));
      const dest = t >= 0 ? (args[t]!.includes('=') ? args[t]!.split('=')[1] : args[t + 1]) : args.filter((a) => !a.startsWith('-')).at(-1);
      if (dest && hit(dest)) return `\`${cmd}\` to \`${abs(dest)}\``;
    }
    if (cmd === 'git') {
      let dir = cwd; let i = 0;
      while (i < args.length && args[i]!.startsWith('-')) {
        if (args[i] === '-C' && args[i + 1]) { dir = resolve(dir, expandHome(args[i + 1]!, home)); i += 2; }
        else if (args[i] === '-c' && args[i + 1]) i += 2;
        else i += 1;
      }
      const sub = args[i];
      if (sub && (sub === 'commit' || GIT_HEAD_MOVES.has(sub)) && inMainCheckout(dir, root)) return `\`git ${sub}\` in \`${dir}\``;
    }
    return null;
  };

  for (const t of [...lex(command), { op: ';' }]) {
    if (t.op && SEPARATORS.has(t.op)) {
      const r = check();
      if (r) return r;
      seg = [];
      if (t.op === '(') stack.push(cwd);
      if (t.op === ')' && stack.length) cwd = stack.pop()!;
    } else seg.push(t);
  }
  return null;
}

const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '>&']);
const SEPARATORS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);

export interface Tok { w?: string; op?: string; subs?: string[] }

const OPS = /^(&&|\|\||;;|\|&|&>>|&>|>>|>\||>&|<<<|<<-|<<|<&|<>|[;|&<>()])/;

/** How many characters one check may read. Group ends are searched again from every nested `(`, so a hostile command costs
 *  the square of its length, and shift-host does nothing else meanwhile. An ordinary 128 KB command (the kernel's limit for
 *  one argument) needs a few hundred thousand. */
const SCAN_LIMIT = 5_000_000;
export class TooComplex extends Error { constructor() { super('the command is too complex to check'); } }
let scanLeft = Infinity;
export const scanned = (n: number): void => { scanLeft -= n; if (scanLeft < 0) throw new TooComplex(); };

/** Runs a synchronous check, and throws TooComplex when it reads more than SCAN_LIMIT. */
export function bounded<T>(check: () => T): T {
  scanLeft = SCAN_LIMIT;
  try { return check(); } finally { scanLeft = Infinity; }
}

/** End index (exclusive) of a `$(`, `((` or `[[` group starting at i, nesting and quotes respected. */
function groupEnd(s: string, i: number, open: string, close: string): number {
  let depth = 0; let j = i;
  while (j < s.length) {
    if (s[j] === "'") { const k = s.indexOf("'", j + 1); j = k < 0 ? s.length : k + 1; continue; }
    if (s[j] === '\\') { j += 2; continue; }
    if (s[j] === '"') {
      for (j++; j < s.length && s[j] !== '"';) j = s[j] === '\\' ? j + 2 : s.startsWith('$(', j) ? groupEnd(s, j + 1, '(', ')') : j + 1;
      j++; continue;
    }
    if (s.startsWith(open, j)) { depth++; j += open.length; continue; }
    if (s.startsWith(close, j)) { depth--; j += close.length; if (depth === 0) { scanned(j - i); return j; } continue; }
    j++;
  }
  scanned(j - i);
  return s.length;
}

/** `((` at i is arithmetic only when it closes with `))`, as bash reads it: `((a); b)` is two nested subshells. */
const isArithmetic = (s: string, i: number): boolean => s.startsWith('((', i) && s[groupEnd(s, i + 1, '(', ')')] === ')';
/** Words after which a command starts, so `[[` is the keyword and not an argument. */
const BEFORE_COMMAND = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time']);

/**
 * Words (quotes removed) and operators. A digit fd prefix (`2>`) folds into its operator; heredoc bodies are skipped;
 * `$(…)`, backticks, `((…))` and `[[…]]` stay inside one opaque word; what runs inside them is in its `subs`.
 */
export function lex(s: string): Tok[] {
  scanned(s.length);
  const out: Tok[] = [];
  const heredocs: string[] = [];
  let cur = ''; let inWord = false; let wantDelim = false; let i = 0;
  let subs: string[] = [];
  const flush = (): void => {
    if (!inWord) return;
    out.push(subs.length ? { w: cur, subs } : { w: cur });
    if (wantDelim) { heredocs.push(cur); wantDelim = false; }
    cur = ''; inWord = false; subs = [];
  };
  /** What runs inside `((…))` or `[[…]]`. */
  const inside = (text: string): string[] => lex(text).flatMap((t) => t.subs ?? []);
  const commandStart = (): boolean => {
    const t = out.at(-1);
    return !t || (t.op !== undefined ? SEPARATORS.has(t.op) : BEFORE_COMMAND.has(t.w!));
  };
  /** `$(…)` at i (s[i] === '$'): its command, or what runs inside `$((…))`; returns the end. */
  const dollar = (i: number): number => {
    const e = groupEnd(s, i + 1, '(', ')');
    if (isArithmetic(s, i + 1)) subs.push(...inside(s.slice(i + 3, e - 2)));
    else subs.push(s.slice(i + 2, s[e - 1] === ')' ? e - 1 : e));
    return e;
  };
  const tick = (i: number): number => {
    const j = s.indexOf('`', i + 1); const e = j < 0 ? s.length : j + 1;
    subs.push(s.slice(i + 1, j < 0 ? s.length : j));
    return e;
  };
  while (i < s.length) {
    const c = s[i]!;
    if (c === "'") {
      const j = s.indexOf("'", i + 1); const end = j < 0 ? s.length : j;
      cur += s.slice(i + 1, end); inWord = true; i = end + 1; continue;
    }
    if (c === '$' && s[i + 1] === '(') { const e = dollar(i); cur += s.slice(i, e); inWord = true; i = e; continue; }
    if (c === '`') { const e = tick(i); cur += s.slice(i, e); inWord = true; i = e; continue; }
    if (!inWord && (isArithmetic(s, i) || (/^\[\[\s/.test(s.slice(i, i + 3)) && commandStart()))) {
      const e = c === '(' ? groupEnd(s, i + 1, '(', ')') + 1 : groupEnd(s, i, '[[', ']]');
      const inner = inside(s.slice(i + 2, e - 2));
      out.push(inner.length ? { w: s.slice(i, e), subs: inner } : { w: s.slice(i, e) }); i = e; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '$' && s[j + 1] === '(') { j = dollar(j); continue; }
        if (s[j] === '`') { j = tick(j); continue; }
        j++;
      }
      cur += s.slice(i + 1, j).replace(/\\(.)/g, '$1'); inWord = true; i = j + 1; continue;
    }
    if (c === '\\') {
      if (s[i + 1] !== '\n') { cur += s[i + 1] ?? ''; inWord = true; }
      i += 2; continue;
    }
    if (c === '\n') {
      flush(); out.push({ op: ';' }); i++;
      while (heredocs.length) {
        const delim = heredocs.shift()!;
        while (i < s.length) {
          const nl = s.indexOf('\n', i); const end = nl < 0 ? s.length : nl;
          const line = s.slice(i, end); i = end + 1;
          if (line.replace(/^\t+/, '') === delim) break;
        }
      }
      continue;
    }
    if (c === ' ' || c === '\t') { flush(); i++; continue; }
    if (c === '#' && !inWord) { while (i < s.length && s[i] !== '\n') i++; continue; }
    const m = OPS.exec(s.slice(i, i + 3));
    if (m) {
      if (inWord && /^\d+$/.test(cur) && (c === '>' || c === '<')) { cur = ''; inWord = false; } else flush();
      out.push({ op: m[1]! }); i += m[1]!.length;
      if (m[1] === '<<' || m[1] === '<<-') wantDelim = true;
      continue;
    }
    cur += c; inWord = true; i++;
  }
  flush();
  return out;
}
