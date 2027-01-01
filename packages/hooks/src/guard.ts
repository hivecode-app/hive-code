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

/** `update-ref` of HEAD or the main branch, and `fetch` into it (`origin/main:main`): the checkout moves without its files. */
function movesMain(sub: string, args: string[]): boolean {
  if (sub === 'update-ref') {
    const ref = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-m');
    return !!ref && /^(?:HEAD|refs\/heads\/(?:main|master))$/.test(ref);
  }
  return sub === 'fetch' && args.some((a) => /^[^:]*:(?:(?:refs\/)?heads\/)?(?:main|master)$/.test(a));
}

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
    const move = /^`git ([\w-]+)`/.exec(hit);
    return move && move[1] !== 'commit' ? GIT_MOVE_REASON(hit, root, reason === COMPANY_GUARD_REASON) : reason(`\`Bash\` (${hit})`, root);
  }
  return null;
}

/** The files a Codex patch adds, updates, deletes or moves to, as written. */
export function patchTargets(patch: string): string[] {
  return [...patch.matchAll(/^[ \t]*\*\*\* (?:Add File|Update File|Delete File|Move to):(.*)$/gm)].map((m) => m[1]!.trim()).filter(Boolean);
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
 * tracked across `&&`/`;` (and undone when a subshell ends), a `for` variable read from its list. Quotes, heredoc bodies, `$(…)`, `((…))` and `[[…]]` are not
 * commands, and a target hidden in a variable is not guessed at. `sh -c` and `eval` strings are read as commands, and
 * `node -e` and the like by inlineGit; a script file or a heredoc fed to an interpreter is not read. `deployer`: the command that runs `scripts/deploy.sh`
 * passes (only that one, not the rest of the line). Returns what wrote into the main checkout, or null.
 */
export function bashWrite(command: string, cwd0: string | string[], root: string, home: string, deployer = false,
  outerPatches: () => string[] = () => []): string | null {
  let dirs = [cwd0].flat(); // where the shell may be: more than one after an `if` or a loop with a `cd` in it
  const stack: [string[], string[], Pushed][] = [];
  let targets: string[] | undefined;
  /** The files of the patches in the command and in the ones around it: in `bash -c apply_patch <<EOF` the text is outside. */
  const patches = (): string[] => targets ??= [...patchTargets(command), ...outerPatches()];
  const nested = (code: string): string | null => bashWrite(code, dirs, root, home, deployer, patches);
  const step = (from: string, to: string): string => {
    scanned(from.length + to.length + 16); // about what one resolve costs, in characters read
    return resolve(from, to);
  };
  /** The path in the main checkout that `p` may be. Only one we can resolve without running the shell: no `$`/backtick left after ~ and $HOME. */
  const hit = (p: string, from = dirs): string | undefined => {
    const e = expandHome(p, home);
    return /[$`]/.test(e) ? undefined : from.map((d) => step(d, e)).find((x) => inMainCheckout(x, root));
  };
  /** Both places at once. Kept short, the protected ones first: a run of `if … cd … fi` could double it every time. */
  const either = (a: string[], b: string[]): string[] => {
    const all = [...new Set([...a, ...b])];
    return all.length <= 16 ? all : [...all.filter((d) => inMainCheckout(d, root)), ...all.filter((d) => !inMainCheckout(d, root))].slice(0, 16);
  };

  let skipped: string[] = []; // where the shell is if the right side of an `&&` in this list did not run
  let passed: string[] = []; // where it is if the right side of the last `||` did not run
  let tested = false; // the last command was a test: the `cd` after its `&&` or `||` may not run
  let gone = false; // the last command was an `exit` that always runs: the block does not go on from there
  let stayed = false; // the last command was a `cd` after a test: what follows its `||` runs only where the `cd` did not
  let rejoin: string[] = []; // where that `cd` led, back in `dirs` after the command that follows the `||`
  let pushed: Pushed;
  const loops = new Map<string, string[]>(); // the variables of the open `for` loops, and their lists
  /** A new command starts: after `||` the left side may have failed on the way, and after `;` both cases go on. */
  const settle = (first?: string): void => {
    if (rejoin.length) { dirs = either(rejoin, dirs); rejoin = []; }
    if (prev === '&&' || prev === '|' || prev === '|&') return;
    if (prev === '||') passed = dirs;
    else if (first === 'then' || (first === 'do' && blocks.at(-1)?.word === 'while')) return; // runs only when the list passed
    if (prev === '||' && stayed) { rejoin = dirs; dirs = skipped; } else dirs = either(dirs, skipped);
    skipped = [];
  };
  /** What ran after `op` may have been skipped, which leaves the shell in `at`. */
  const maybe = (op: string, at: string[]): void => {
    if (op === '||') dirs = either(at, dirs);
    if (op === '&&') skipped = either(skipped, at);
  };
  /** The places a `cd` argument may name: one for each value of a loop variable in it. */
  const places = (arg: string): string[] => {
    let out = [arg];
    for (const name of new Set([...arg.matchAll(/\$(?:(\w+)|\{(\w+)\})/g)].map((m) => m[1] ?? m[2]!))) {
      const values = loops.get(name);
      if (!values?.length) continue;
      scanned(out.length * values.length * (arg.length + 16));
      const ref = new RegExp(`\\$(?:${name}\\b|\\{${name}\\})`, 'g');
      out = out.flatMap((o) => values.map((v) => o.replace(ref, () => v)));
    }
    return out.map((o) => expandHome(o, home));
  };

  /** Open blocks. `start`: where a branch of the `if` starts; `ends`: where the finished branches ended, null when it is no `if`;
   *  `after`: the operator before the block, `skip`: where the shell is if the block did not run, `skipped`: that of the list around it,
   *  `left`: where a `break` or a failed condition left the loop, `name`: the variable of a `for`. */
  const blocks: { word: string; before: string[]; start: string[]; ends: string[] | null; otherwise: boolean; apart: boolean;
    after: string; skip: string[]; skipped: string[]; pushed: Pushed; left: string[]; name?: string }[] = [];
  let prev = ''; let definition = false; // the operator before this segment, and whether it was the `()` of a function
  /** Follows the blocks that open and close at the start of a segment that ends in `op`. Returns where its redirections are:
   *  those of a whole block (`} > x`) open before it runs. */
  const block = (words: string[], op: string): string[] => {
    let at: string[] | undefined;
    const open = (word: string, apart: boolean): void => {
      blocks.push({ word, before: dirs, start: dirs, ends: word === 'if' ? [] : null, otherwise: false, apart: apart || prev === '|' || prev === '|&',
        after: prev, skip: prev === '||' ? passed : dirs, skipped, pushed, left: [] });
      skipped = []; rejoin = [];
      prev = ';'; // the rest of the segment is the first command inside
    };
    const end = gone ? [] : dirs;
    for (const [n, w] of words.entries()) {
      const top = blocks.at(-1);
      if (w === 'if' || w === 'while' || w === 'until') open(w, false);
      else if (w === 'for' || w === 'select') {
        open(w, false);
        const name = words[n + 1];
        loops.delete(name ?? '');
        if (words[n + 2] === 'in' && name && /^\w+$/.test(name)) {
          blocks.at(-1)!.name = name;
          loops.set(name, words.slice(n + 3).map((v) => expandHome(v, home)).map((v) => (/[$`]/.test(v) ? `$${name}` : v)));
        }
        break;
      }
      else if (w === 'function') { if (words[2] === '{') open('{', true); break; }
      else if (w === '{') open(w, definition);
      else if (w === 'do' && top?.word === 'while') { top.left = either(top.left, skipped); skipped = []; }
      else if (w === 'then') { if (top) top.start = either(dirs, skipped); skipped = []; }
      else if (w === 'else' || w === 'elif') {
        if (top?.ends) { top.ends = either(top.ends, end); dirs = top.start; top.otherwise = w === 'else'; }
      } else if (w === 'fi' || w === 'done' || w === '}') {
        if (!top) continue;
        blocks.pop();
        at = top.before;
        skipped = top.skipped;
        if (top.name) loops.delete(top.name);
        // A function body that may never run, a side of a pipe and a background job leave the shell where it was.
        if (top.apart || op === '|' || op === '|&' || op === '&') { dirs = top.before; pushed = top.pushed; maybe(top.after, top.skip); continue; }
        dirs = n ? dirs : end;
        if (top.ends) dirs = either(top.otherwise ? top.ends : either(top.ends, top.start), dirs);
        else if (top.word !== '{') dirs = either(either(top.before, top.left), dirs);
        maybe(top.after, top.skip);
        if (!dirs.length) dirs = top.before;
      } else if (w !== '!' && w !== 'do' && w !== 'time') break;
    }
    return at ?? dirs;
  };

  let seg: Tok[] = [];
  const check = (op: string): string | null => {
    if (seg.length || op === '(') settle(seg[0]?.w);
    if (loops.size) { // a loop variable may get another value here (`d=x`, `read d`)
      const sets = seg.some((t) => SETTERS.has(t.w ?? ''));
      for (const t of seg) loops.delete((sets ? /^\w+/ : /^\w+(?=\+?=)/).exec(t.w ?? '')?.[0] ?? '');
    }
    const outside = block(seg.map((t) => t.w ?? ''), op);
    const afterTest = tested;
    if (seg.length) tested = false;
    if (seg.length || op !== ';') gone = stayed = false;
    const words: string[] = [];
    let redirect: string | null = null;
    for (let i = 0; i < seg.length; i++) {
      const t = seg[i]!;
      if (t.w !== undefined) { words.push(t.w); continue; }
      const next = seg[i + 1]?.w;
      if (next === undefined) continue;
      i++; // an operator's operand is never a command word
      if (redirect || !WRITE_REDIRECTS.has(t.op!) || next.startsWith('/dev/') || (t.op === '>&' && /^(\d+|-)$/.test(next))) continue;
      const p = hit(next, outside);
      if (p) redirect = `Writing to \`${p}\``;
    }
    // `$(…)` and backticks run too (lex keeps what bash would run: not in single quotes, not escaped, not `$((…))`).
    for (const t of seg) for (const inner of t.subs ?? []) { const r = nested(inner); if (r) return r; }
    const [cmd, ...args] = realCommand(words);
    const base = cmd?.replace(/^.*\//, '');
    const tool = cmd?.replace(/^(?:\/usr(?:\/local)?)?\/s?bin\//, ''); // `./install` is the project's own script
    const deploy = (w: string | undefined) => !!w && /(^|\/)scripts\/deploy\.sh$/.test(w);
    if (deployer && (deploy(cmd) || ((base === 'bash' || base === 'sh') && deploy(args[0])))) return null;
    if (redirect) return redirect;
    if (!cmd || !base) return null;
    if (cmd === '[' || cmd === 'test' || cmd.startsWith('[[')) tested = true;
    const leaves = (cmd === 'break' || cmd === 'continue') && !args.length;
    if (leaves) {
      scanned(blocks.length);
      const loop = blocks.findLast((b) => LOOPS.has(b.word));
      if (!loop) return null;
      if (cmd === 'break') loop.left = either(loop.left, dirs);
      else if (!dirs.every((d) => loop.before.includes(d))) return null; // the next round starts from another place
    }
    if (cmd === 'exit' || cmd === 'return' || leaves) {
      if (prev === '||') dirs = passed;
      else gone = op === ';' && prev !== '&&' && prev !== '|' && prev !== '|&';
      return null;
    }
    if (cmd === 'cd' || cmd === 'pushd' || cmd === 'popd') {
      const from = prev === '||' ? passed : dirs;
      if (cmd === 'pushd') pushed = { dirs, under: pushed };
      if (cmd === 'popd') { dirs = pushed?.dirs ?? dirs; pushed = pushed?.under; }
      else {
        const to = args[0] && args[0] !== '-' ? places(args[0]) : [home];
        dirs = either(dirs.flatMap((d) => to.map((p) => step(d, p))), []);
      }
      if (afterTest || cmd === 'popd') maybe(prev, from);
      stayed = afterTest && prev === '&&';
      return null;
    }
    if (/(^|\/)apply_?patch$/.test(cmd)) { // Codex runs a patch under both names
      for (const d of dirs) scanned(patches().length * d.length);
      for (const f of patches()) { const p = hit(f); if (p) return `\`${cmd}\` on \`${p}\``; }
    }
    if (cmd === 'eval') return nested(args.join(' '));
    if (SHELLS.has(base)) {
      const code = inlineCode(args, /^-[a-z]*c$/);
      return code ? nested(code) : null;
    }
    const flag = INLINE.find(([name]) => name.test(base))?.[1];
    if (flag) {
      const code = inlineCode(args, flag);
      const sub = code && dirs.map((d) => inlineGit(code, d, root, home)).find(Boolean);
      return sub ? `\`git ${sub}\` in \`${root}\` through \`${base}\`` : null;
    }
    if (tool === 'tee') {
      for (const a of args) { const p = a.startsWith('-') ? undefined : hit(a); if (p) return `\`tee\` to \`${p}\``; }
    }
    if (tool === 'sed' && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) {
      const scripted = args.some((a) => a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'));
      const files = args.filter((a, i) => !a.startsWith('-') && !(i > 0 && /^-[a-zA-Z]*[ef]$/.test(args[i - 1]!)));
      for (const f of scripted ? files : files.slice(1)) { const p = hit(f); if (p) return `\`sed -i\` on \`${p}\``; }
    }
    if (tool === 'cp' || tool === 'mv' || tool === 'install') {
      const t = args.findIndex((a) => /^-[a-zA-Z]*t$/.test(a) || a.startsWith('--target-directory'));
      const dest = t >= 0 ? (args[t]!.includes('=') ? args[t]!.split('=')[1] : args[t + 1]) : args.filter((a) => !a.startsWith('-')).at(-1);
      const p = dest && hit(dest);
      if (p) return `\`${tool}\` to \`${p}\``;
    }
    if (base === 'git') {
      let at = dirs; let i = 0; let gitDir: string | undefined; let workTree: string | undefined;
      for (; i < args.length && args[i]!.startsWith('-'); i++) {
        const o = /^(--git-dir|--work-tree|--namespace)(?:=([^]*))?$/.exec(args[i]!);
        const value = o?.[2] ?? args[i + 1];
        if (args[i] === '-C' && value) { const to = expandHome(value, home); at = at.map((d) => step(d, to)); i++; }
        else if (args[i] === '-c') i++;
        else if (o) {
          if (o[1] === '--git-dir') gitDir = value;
          if (o[1] === '--work-tree') workTree = value;
          if (o[2] === undefined) i++;
        }
      }
      const sub = args[i];
      if (!sub || !(sub === 'commit' || GIT_HEAD_MOVES.has(sub) || movesMain(sub, args.slice(i + 1)))) return null;
      const moved = at.flatMap((d) => [workTree, gitDir].map((p) => (p === undefined ? d : step(d, expandHome(p, home)))))
        .find((p) => inMainCheckout(p, root) && !p.startsWith(join(root, '.git', 'worktrees') + sep));
      if (moved) return `\`git ${sub}\` in \`${moved}\``;
    }
    return null;
  };

  for (const t of [...lex(command), { op: ';' }]) {
    if (t.op && SEPARATORS.has(t.op)) {
      const r = check(t.op);
      if (r) return r;
      if (seg.length || t.op !== ';') { definition = !seg.length && prev === '(' && t.op === ')'; prev = t.op; } // a line break changes nothing
      seg = [];
      if (t.op === '(') { stack.push([either(rejoin, dirs), skipped, pushed]); skipped = []; rejoin = []; }
      if (t.op === ')' && stack.length) { [dirs, skipped, pushed] = stack.pop()!; stayed = false; rejoin = []; }
    } else seg.push(t);
  }
  return null;
}

/** What `popd` goes back to, the last first. */
type Pushed = { dirs: string[]; under: Pushed } | undefined;
/** Commands that give a value to the variables they name. */
const SETTERS = new Set(['read', 'mapfile', 'readarray', 'getopts', 'printf', 'unset', 'export', 'local', 'declare', 'typeset', 'readonly']);
const LOOPS = new Set(['for', 'select', 'while', 'until']);
const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '>&']);
const SEPARATORS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);

/** Words that start a compound command or a pipeline, not the command itself. */
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until']);
/** Commands that run the rest of the line as a command, and their options that take a value. */
const WRAPPERS: Record<string, Set<string>> = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T']),
  doas: new Set(['-u', '-C']),
  exec: new Set(['-a']), command: new Set(), builtin: new Set(), nohup: new Set(), time: new Set(),
  nice: new Set(['-n']), ionice: new Set(['-c', '-n', '-t']), stdbuf: new Set(['-i', '-o', '-e']),
  env: new Set(['-u', '-C', '-S']),
  xargs: new Set(['-I', '-i', '-n', '-P', '-L', '-l', '-s', '-d', '-E', '-a']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  'company-run': new Set(['--lease', '--class', '--machine', '--status-fd']),
};

/** Past assignments, keywords and wrappers (`sudo -u root`, `timeout 5`, `env X=1`, `xargs -0`): the real command, as written. */
export function realCommand(words: string[]): string[] {
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined) return [];
    if (/^[A-Za-z_]\w*=/.test(w) || KEYWORDS.has(w)) { i++; continue; }
    const name = w.replace(/^.*\//, '');
    const opts = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
    if (!opts) return words.slice(i);
    i++;
    if (name === 'command' && /^-p?[vV]/.test(words[i] ?? '')) return []; // `command -v git` only looks it up
    while (words[i]?.startsWith('-') && words[i] !== '--') { if (opts.has(words[i]!)) i++; i++; }
    if (words[i] === '--') i++;
    if (name === 'timeout' && words[i] !== undefined) i++; // the duration
  }
}

/** `doc`: on the word after `<<`, the heredoc's text. `glob`: the word has a `*`, `?` or `[` outside quotes, which bash expands. */
export interface Tok { w?: string; op?: string; subs?: string[]; doc?: string; glob?: true }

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
  const test = open === '[[';
  const cases: number[] = []; // the depth of every open `case`: the `)` of its arms closes nothing
  let plain = 0; let plainEnd = -1; // the end without `case`, for a word that only looked like one (a line of a heredoc)
  while (j < s.length) {
    if (s[j] === "'") { const k = s.indexOf("'", j + 1); j = k < 0 ? s.length : k + 1; continue; }
    if (s[j] === '\\') { j += 2; continue; }
    if (s[j] === '"') {
      for (j++; j < s.length && s[j] !== '"';) j = s[j] === '\\' ? j + 2 : s.startsWith('$(', j) ? groupEnd(s, j + 1, '(', ')') : j + 1;
      j++; continue;
    }
    if (test && s.startsWith('$(', j)) { j = groupEnd(s, j + 1, '(', ')'); continue; }
    // `]]` ends a test only as a word of its own: `[[ $x =~ ^[[:alnum:]_]+$ ]]`.
    if (test && j > i && !(s.startsWith(close, j) && /\s/.test(s[j - 1]!) && /^(?:[\s;&|()<>]|$)/.test(s.slice(j + 2, j + 3)))) { j++; continue; }
    if (!test && (s.startsWith('case', j) || s.startsWith('esac', j)) && /^(?:[\s;&|)]|$)/.test(s.slice(j + 4, j + 5)) && commandAt(s, j)) {
      if (s[j] === 'c') cases.push(depth); else cases.pop();
      j += 4; continue;
    }
    if (!test && s[j] === ')' && --plain === 0 && plainEnd < 0) plainEnd = j + 1;
    if (!test && s[j] === ')' && cases.at(-1) === depth) { j++; continue; }
    if (s.startsWith(open, j)) { depth++; plain++; j += open.length; continue; }
    if (s.startsWith(close, j)) { depth--; j += close.length; if (depth === 0) { scanned(j - i); return j; } continue; }
    j++;
  }
  scanned(j - i);
  return plainEnd < 0 ? s.length : plainEnd;
}

/** The word at j is where a command starts: after a separator, or after a keyword such as `then` (or the `in` of an empty `case`). */
function commandAt(s: string, j: number): boolean {
  let k = j;
  while (k > 0 && (s[k - 1] === ' ' || s[k - 1] === '\t')) k--;
  if (k === 0 || /[\n;&|()]/.test(s[k - 1]!)) return true;
  return k < j && /(?:^|[\s;&|()])(?:then|else|elif|if|do|while|until|in|[!{])$/.test(s.slice(Math.max(0, k - 6), k));
}

/** `((` at i is arithmetic only when it closes with `))`, as bash reads it: `((a); b)` is two nested subshells. */
const isArithmetic = (s: string, i: number): boolean => s.startsWith('((', i) && s[groupEnd(s, i + 1, '(', ')')] === ')';
/** Words after which a command starts, so `[[` is the keyword and not an argument. */
const BEFORE_COMMAND = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time']);

/**
 * Words (quotes removed) and operators. A digit fd prefix (`2>`) folds into its operator; heredoc bodies are skipped;
 * `$(…)`, backticks, `((…))` and `[[…]]` stay inside one opaque word; what runs inside them is in its `subs`.
 * `starts` is filled with where each token begins in the text.
 */
export function lex(s: string, starts: number[] = []): Tok[] {
  scanned(s.length);
  const out: Tok[] = [];
  let wordAt = 0;
  const heredocs: Tok[] = [];
  let cur = ''; let inWord = false; let wantDelim = false; let i = 0;
  let subs: string[] = []; let glob = false;
  const flush = (): void => {
    if (!inWord) return;
    out.push({ w: cur, ...(subs.length ? { subs } : {}), ...(glob ? { glob } : {}) }); starts.push(wordAt);
    if (wantDelim) { heredocs.push(out.at(-1)!); wantDelim = false; }
    cur = ''; inWord = false; subs = []; glob = false;
  };
  /** What runs inside `((…))` or `[[…]]`. */
  const inside = (text: string): string[] => lex(text).flatMap((t) => t.subs ?? []);
  /** A keyword counts only where a command starts: in `echo then [[ ;` both words are arguments. */
  const commandStart = (): boolean => {
    for (let n = out.length - 1; ; n--) {
      const t = out[n];
      if (!t) return true;
      if (t.op !== undefined) return SEPARATORS.has(t.op);
      if (t.w === '{' && out[n - 2]?.w === 'function') return true;
      if (!BEFORE_COMMAND.has(t.w!)) return false;
    }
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
    if (!inWord) wordAt = i;
    if (c === "'") {
      const j = s.indexOf("'", i + 1); const end = j < 0 ? s.length : j;
      cur += s.slice(i + 1, end); inWord = true; i = end + 1; continue;
    }
    if (c === '$' && s[i + 1] === '(') { const e = dollar(i); cur += s.slice(i, e); inWord = true; i = e; continue; }
    if (c === '`') { const e = tick(i); cur += s.slice(i, e); inWord = true; i = e; continue; }
    if (!inWord && (isArithmetic(s, i) || (/^\[\[\s/.test(s.slice(i, i + 3)) && commandStart()))) {
      const e = c === '(' ? groupEnd(s, i + 1, '(', ')') + 1 : groupEnd(s, i, '[[', ']]');
      const inner = inside(s.slice(i + 2, e - 2));
      out.push(inner.length ? { w: s.slice(i, e), subs: inner } : { w: s.slice(i, e) }); starts.push(i); i = e; continue;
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
      flush(); out.push({ op: ';' }); starts.push(i); i++;
      while (heredocs.length) {
        const word = heredocs.shift()!; const from = i; let to = s.length;
        while (i < s.length) {
          const nl = s.indexOf('\n', i); const end = nl < 0 ? s.length : nl;
          const line = s.slice(i, end);
          if (line.replace(/^\t+/, '') === word.w) { to = i; i = end + 1; break; }
          i = end + 1;
        }
        word.doc = s.slice(from, to);
      }
      continue;
    }
    if (c === ' ' || c === '\t') { flush(); i++; continue; }
    if (c === '#' && !inWord) { while (i < s.length && s[i] !== '\n') i++; continue; }
    const m = OPS.exec(s.slice(i, i + 3));
    if (m) {
      let at = i;
      if (inWord && /^\d+$/.test(cur) && (c === '>' || c === '<')) { cur = ''; inWord = false; at = wordAt; } else flush();
      out.push({ op: m[1]! }); starts.push(at); i += m[1]!.length;
      if (m[1] === '<<' || m[1] === '<<-') wantDelim = true;
      continue;
    }
    if (c === '*' || c === '?' || c === '[') glob = true;
    cur += c; inWord = true; i++;
  }
  flush();
  return out;
}
