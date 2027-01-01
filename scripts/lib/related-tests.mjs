// Which tests a change can break, the closest first (scripts/test-changed.mjs runs them). No list of tests or of files is
// kept: a file depends on every file of the repo that its quoted strings name. That is its imports, in TypeScript and in
// Dart, and also what it reads from the disk, runs, or compares a picture with.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const words = (out) => out.split('\0').filter(Boolean);

export const repoFiles = (root) => words(git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).filter((f) => existsSync(join(root, f)));

/** What changed since the branch left `base`: committed, not committed, new and deleted. Each file with the words of its changed lines. */
export function changes(root, base) {
  const from = git(root, ['merge-base', base, 'HEAD']).trim();
  const out = new Map(words(git(root, ['diff', '-z', '--name-only', '--no-renames', from])).map((f) => [f, '']));
  let file = '';
  for (const line of git(root, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--no-ext-diff', '-U0', from]).split('\n')) {
    const head = /^(?:---|\+\+\+) [ab]\/(.*?)\t?$/.exec(line);
    if (head) file = head[1];
    else if (/^[-+]/.test(line) && out.has(file)) out.set(file, `${out.get(file)}${line.slice(1)}\n`);
  }
  for (const f of words(git(root, ['ls-files', '-z', '--others', '--exclude-standard']))) out.set(f, CODE.test(f) ? readFileSync(join(root, f), 'utf8') : '');
  return out;
}

const CODE = /\.([cm]?[jt]s|dart|sh|py)$|^scripts\/company(-run)?$/;
/** A test may read all of a directory of code. Other code names one to run a file of it, and which file is not known here. */
const TEST = /\/test\/|\.test\./;
/** Erased before it runs: the type check covers it, not a test. */
const TYPE_ONLY = /^[ \t]*(?:import|export) type\b[^;'"]*?from\s*['"][^'"]+['"]/gm;
const COMMENT_LINE = /^[ \t]*(?:\/\/|#|\*|\/\*).*$/gm;
/** One quoted string, or several with only commas between them: `join(REPO, 'scripts', 'install.sh')`. */
const STRINGS = /(['"`])((?:(?!\1)[^\\\n])+)\1(?:\s*,\s*(['"`])((?:(?!\3)[^\\\n])+)\3)*/g;
const QUOTED = /(['"`])((?:(?!\1)[^\\\n])+)\1/g;
/** A name with no slash is a file only where the code says of which directory: a test writes many a `package.json` of its own. */
const FROM_DIR = /(?:(?:join|resolve)\(\s*(?:([A-Z_]+|root)|import\.meta\.dirname|here)\s*,\s*|\b(?:File|Directory)\(\s*|^[ \t]*(?:import|export|part)\s+)$/m;

/** `join(dir, 'packages/app')`: a directory of a test's own, with a name that ours has too. */
const ELSEWHERE = /(?:join|resolve)\(\s*(?!root\b|here\b)[a-z]\w*\s*,\s*$/;

const escape = (s) => s.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');

/** file → the files it names. A directory it names stands for all that is in it. `gone`: files the change deleted, which something may still name. */
export function graph(root, files, gone = []) {
  const known = new Set([...files, ...gone]);
  const dirs = new Map();
  for (const f of known) for (let d = dirname(f); d !== '.'; d = dirname(d)) dirs.set(d, [...(dirs.get(d) ?? []), f]);
  const packages = new Map();
  for (const f of files.filter((x) => /^packages\/[^/]+\/package\.json$/.test(x))) {
    const { name, exports = {} } = JSON.parse(readFileSync(join(root, f), 'utf8'));
    for (const [sub, to] of Object.entries(exports)) packages.set(join(name, sub), join(dirname(f), to.default));
  }
  const arb = files.filter((f) => f.endsWith('.arb'));

  const named = (from, text, before) => {
    if (/^\/|^[.*/]*$|\s/.test(text) || text.length > 200) return [];
    if (packages.has(text)) return [packages.get(text)];
    const dart = /^package:agent_company\/(.*)$/.exec(text);
    if (dart) return /^l10n\/app_localizations/.test(dart[1]) ? arb : [join('packages/app/lib', dart[1])].filter((f) => known.has(f));
    const where = FROM_DIR.exec(before);
    if (!text.includes('/') && !where) return [];
    const pkg = /^packages\/[^/]+/.exec(from)?.[0];
    const app = pkg === 'packages/app'; // its tests run there, so a path of theirs may start there too
    const bases = where?.[1] ? ['.'] : text.startsWith('.') || (where && !text.includes('/')) ? [dirname(from), app && pkg] : [dirname(from), pkg, '.'];
    const glob = text.replace(/\$\w+/g, '*');
    for (const base of bases) {
      if (!base) continue;
      const path = normalize(join(base, glob)).replace(/\/$/, '');
      if (path.startsWith('..')) continue;
      if (known.has(path)) return [path];
      // A directory around the file itself is how it finds the others, not what it reads.
      if (dirs.has(path) && !ELSEWHERE.test(before) && !from.startsWith(`${path}/`)) return TEST.test(from) || !dirs.get(path).some((f) => CODE.test(f)) ? [`${path}/`] : [];
      if (/^[^*]*\w\//.test(glob) && path.includes('*')) {
        const dir = path.slice(0, path.indexOf('*')).replace(/\/?[^/]*$/, '');
        const like = new RegExp(`^${path.split('*').map(escape).join('.*')}$`);
        const found = (dirs.get(dir) ?? []).filter((f) => like.test(f));
        if (found.length) return found;
      }
    }
    return [];
  };

  // A directory is a step of its own: a test that reads all of it is further from each file than one that names the file.
  const edges = new Map([...dirs].map(([d, all]) => [`${d}/`, new Set(all)]));
  for (const f of files) {
    if (!CODE.test(f)) continue;
    const text = readFileSync(join(root, f), 'utf8').replace(COMMENT_LINE, '').replace(TYPE_ONLY, '')
      .replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '*'); // a variable inside a string, which may hold quotes of its own
    const to = new Set();
    if (/\.sh$|^scripts\/company/.test(f)) {
      // The directory is most often in a variable: `$here/lib/part.sh`.
      for (const [token] of text.matchAll(/[\w.-]+(?:\/[\w.-]+)+/g)) for (const t of [token, token.slice(token.indexOf('/') + 1)]) for (const at of [t, join(dirname(f), t), join('scripts', t)]) if (known.has(at)) to.add(at);
    }
    for (const m of text.matchAll(STRINGS)) {
      const parts = [...m[0].matchAll(QUOTED)];
      const before = text.slice(Math.max(0, m.index - 120), m.index);
      const first = parts.length > 1 ? [parts.map((p) => p[2]).join('/')] : [];
      for (const t of first.flatMap((s) => named(f, s, before))) to.add(t);
      for (const p of parts) for (const t of named(f, p[2], p.index ? '' : before)) to.add(t);
    }
    to.delete(f);
    edges.set(f, to);
  }
  return edges;
}

/** Everything a file reaches, itself included, with how many steps away it is. */
export function reach(edges, from) {
  const steps = new Map([[from, 0]]);
  for (const f of steps.keys()) for (const t of edges.get(f) ?? []) if (!steps.has(t)) steps.set(t, steps.get(f) + 1);
  return steps;
}

/** Nothing names these, and every test of the suite runs on them. */
const UNDER_ALL = { app: /^packages\/app\/(pubspec\.(yaml|lock)|l10n\.yaml|assets\/fonts\/.*|test\/flutter_test_config\.dart)$/, node: /^(package(-lock)?\.json|tsconfig\.base\.json|packages\/(?!app\/)[^/]+\/package\.json|scripts\/lib\/test-tmp\.mjs)$/ };

const names = (text) => new Set(text.match(/[A-Za-z_$][\w$]{3,}/g));

/** A change of a text of the app is a change of the code that shows it. */
function shown(root, files, changed) {
  const out = new Map(changed);
  const keys = [...changed].filter(([f]) => f.endsWith('.arb')).flatMap(([, text]) => [...text.matchAll(/^\s*"(\w+)":/gm)].map((m) => m[1]));
  if (!keys.length) return out;
  const uses = new RegExp(`\\.(?:${[...new Set(keys)].join('|')})\\b`, 'g');
  for (const f of files) if (/^packages\/app\/lib\/.*\.dart$/.test(f)) {
    const used = readFileSync(join(root, f), 'utf8').match(uses);
    if (used) out.set(f, `${out.get(f) ?? ''}${used.join('\n')}`);
  }
  return out;
}

/** The tests that reach something that changed: `{ file, score, changed }`, the closest first. */
export function related(root, files, edges, tests, changed) {
  const seeds = shown(root, files, changed);
  const arb = [...changed.keys()].filter((f) => f.endsWith('.arb'));
  const body = new Map(tests.map((t) => [t, names(readFileSync(join(root, t), 'utf8'))]));
  const seen = new Map();
  for (const ws of body.values()) for (const w of ws) seen.set(w, (seen.get(w) ?? 0) + 1);
  const words = names([...seeds].filter(([f]) => CODE.test(f) && !tests.includes(f)).map(([, text]) => text).join('\n'));
  const steps = new Map(tests.map((t) => [t, reach(edges, t)]));
  const many = new Map();
  // How many tests are as close to a changed file, or closer: the fewer they are, the more it says about each.
  const reached = (f, d) => { const k = `${d} ${f}`; if (!many.has(k)) many.set(k, tests.filter((t) => steps.get(t).get(f) <= d).length); return many.get(k); };
  const out = [];
  for (const file of tests) {
    // Pictures count as one change: a new look of one screen can change a hundred of them.
    let near = 0; let picture = 0;
    for (const f of seeds.keys()) {
      const d = steps.get(file).get(f);
      if (!d || (arb.includes(f) && d > 1)) continue;
      const w = 4 ** (1 - d) * Math.log(1 + tests.length / reached(f, d));
      if (CODE.test(f)) near += w; else picture = Math.max(picture, w);
    }
    near += picture;
    const all = [...changed.keys()].some((f) => UNDER_ALL[file.startsWith('packages/app/') ? 'app' : 'node'].test(f));
    const own = changed.has(file);
    if (!near && !all && !own) continue;
    // Words that few tests use say more than words that all of them use.
    let common = 0;
    for (const w of body.get(file)) if (words.has(w)) common += 1 / seen.get(w);
    out.push({ file, changed: own, score: near + 0.3 * common });
  }
  return out.sort((a, b) => b.changed - a.changed || b.score - a.score || (a.file < b.file ? -1 : 1));
}
