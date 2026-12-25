// Live check of context, usage, effort and instructions on a real Codex session (docs/decisions/0001, step 3). Needs the
// pinned Codex (scripts/install-codex.sh) with its ChatGPT login, and uses a little of its quota, so it is not in CI: node scripts/smoke-codex-context.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexProcess } from '../packages/adapter/src/index.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
// Not under /tmp: Codex turns off its own `apply_patch` command when its home (inside the lab) is there.
mkdirSync(join(homedir(), '.cache'), { recursive: true });
const lab = mkdtempSync(join(homedir(), '.cache', 'codex-context-'));
for (const d of ['work/.git', 'home']) mkdirSync(join(lab, d), { recursive: true });
writeFileSync(join(lab, 'work', 'AGENTS.md'), 'The project word is MANGO.\n');
const system = join(lab, 'system.md');

let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${String(detail).slice(0, 260).replace(/\n/g, ' ')}` : ''}`); };

async function session(shift, prompts, { resume = false, effort = 'low', limit } = {}) {
  const usual = CodexProcess.autoCompactTokens;
  if (limit) CodexProcess.autoCompactTokens = limit;
  const events = [], raw = []; let result;
  const p = new CodexProcess({ identity: 'smoke', shift, sessionId: shift, resume, cwd: join(lab, 'work'), stateRoot: lab, settingsFile: '',
    provider: 'codex', effort, appendSystemPromptFile: system, hookCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(join(repoRoot, 'packages/hooks/src/cli.ts'))} hook`,
    env: { COMPANY_HOME: join(lab, 'home'), COMPANY_REPO: repoRoot } },
  { onEvent: (e) => { events.push(e); if (e.kind === 'result') result?.(e); }, onRaw: (o) => raw.push(o) });
  const results = [];
  try {
    for (const text of prompts) {
      const done = new Promise((r, j) => { result = r; setTimeout(() => j(new Error(`${shift}: no result in 3 minutes\n${p.stderrTail}`)), 180_000).unref(); });
      p.sendUser(text);
      results.push(await done);
    }
  } finally { await p.stop(1000); CodexProcess.autoCompactTokens = usual; }
  return { events, results, opened: raw.find((o) => o.result?.instructionSources)?.result, compactions: events.filter((e) => e.kind === 'compact') };
}
const thread = (shift) => JSON.parse(readFileSync(join(lab, 'shifts', shift, 'codex-thread.json'), 'utf8'));
const rollout = (shift) => readFileSync(thread(shift).path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const context = (r) => { const u = r.usage.iterations.at(-1); return u.input_tokens + u.cache_read_input_tokens + u.output_tokens; };
/** The developer text a thread holds since its last compaction. */
const heldText = (shift) => JSON.stringify(rollout(shift).filter((l) => l.type === 'compacted').at(-1).payload.replacement_history.filter((m) => m.type === 'message' && m.role === 'developer'));
const WORDS = 'List every contract word and every project word in your instructions, and my favourite number if I told you. No tools.';

const ownerConfig = join(homedir(), '.codex', 'config.toml');
const mtime = () => (existsSync(ownerConfig) ? statSync(ownerConfig).mtimeMs : null);
const before = mtime();
try {
  writeFileSync(system, 'The contract word is ALPHA.\n');
  const a = await session('smoke-1', ['My favourite number is 731. Say ok.', 'Run `echo a`, then separately `echo b`, then say done.', WORDS]);
  check('only the project\'s AGENTS.md is loaded', JSON.stringify(a.opened.instructionSources) === JSON.stringify([join(lab, 'work', 'AGENTS.md')]), a.opened.instructionSources);
  check('and the login through the link works, with the owner\'s config untouched', a.results.every((r) => !r.isError) && mtime() === before);
  const [first, second] = a.results;
  check('a turn reports its tokens, its context and the cache', context(first) > 5000 && second.usage.cache_read_input_tokens > second.usage.input_tokens && first.contextWindow > 100_000, JSON.stringify(second.usage));
  check('a turn of several calls counts them all, and its context is one call', second.usage.input_tokens + second.usage.cache_read_input_tokens > 2 * context(second));
  check('the contract is there', /ALPHA/.test(a.results[2].text) && /MANGO/.test(a.results[2].text), a.results[2].text);

  const same = await session('smoke-1', ['Say ok.'], { resume: true, effort: 'high' });
  check('a resume under the same contract does not compact, and counts only its own tokens', !same.compactions.length && same.results[0].usage.input_tokens + same.results[0].usage.cache_read_input_tokens < 1.5 * context(same.results[0]), JSON.stringify(same.results[0].usage));
  const efforts = rollout('smoke-1').filter((l) => l.type === 'turn_context').map((l) => l.payload.effort);
  check('the configured effort reaches Codex', efforts[0] === 'low' && efforts.at(-1) === 'high', efforts.join(', '));

  writeFileSync(system, 'The contract word is BETA.\n');
  const changed = await session('smoke-1', ['Which contract word is in force now, and what is my favourite number? Answer with these two only.', 'Say ok.'], { resume: true });
  const said = changed.results[0].text;
  check('a changed contract replaces the old one in a resumed conversation', /word is BETA/.test(heldText('smoke-1')) && !/ALPHA/.test(heldText('smoke-1')));
  check('and the worker goes by it, also when the summary quotes the old one', /BETA/.test(said) && !/ALPHA/.test(said), said);
  check('and it still knows the conversation', /731/.test(said));
  check('with one compaction', changed.compactions.length === 1 && changed.compactions[0].postTokens > 0, JSON.stringify(changed.compactions));

  // Just over the context of a new session, so the first tool call crosses it.
  const small = context(first) + 60;
  const long = await session('smoke-2', ['Run these commands one after another, each on its own: `seq 1 400`, `seq 401 800`, `echo end`. Then say done.'], { limit: small });
  check('over the limit Codex compacts in the middle of a turn, and goes on', long.compactions.length > 0 && !long.results[0].isError && /done/i.test(long.results[0].text), `limit ${small}; ${JSON.stringify(long.compactions)}`);
} catch (e) { failed++; console.log(`FAIL  ${e.stack}`); }
finally { if (process.env.KEEP) console.log(lab); else rmSync(lab, { recursive: true, force: true }); }
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
