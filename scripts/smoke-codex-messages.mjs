// Live check of messages to a working Codex worker (docs/decisions/0001, step 2). Needs the pinned Codex (scripts/install-codex.sh) with its ChatGPT
// login, and uses a little of its quota, so it is not in CI: node scripts/smoke-codex-messages.mjs
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ShiftHost } from '../packages/shift-host/src/index.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
// Not under /tmp: Codex turns off its own `apply_patch` command when its home (inside the lab) is there.
mkdirSync(join(homedir(), '.cache'), { recursive: true });
const lab = mkdtempSync(join(homedir(), '.cache', 'codex-messages-'));
for (const d of ['work', 'home']) mkdirSync(join(lab, d));

let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${String(detail).slice(0, 260).replace(/\n/g, ' ')}` : ''}`); };
const log = () => readFileSync(join(lab, 'shifts', 'smoke-1.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const until = async (what, pred, ms = 120_000) => {
  const end = Date.now() + ms;
  for (;;) { const hit = pred(); if (hit) return hit; if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 50)); }
};
const delivery = (id, state) => log().find((f) => f.t === 'delivery' && f.msgId === id && f.state === state);
const events = (kind, after = 0) => log().filter((f) => f.t === 'event' && f.ev.kind === kind && f.seq > after);
const commandRuns = (re, after = 0) => events('tool_use', after).find((f) => re.test(f.ev.input?.command ?? ''));
const processRuns = (line) => readdirSync('/proc').some((p) => {
  try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8') === line.split(' ').join('\0') + '\0'; } catch { return false; } });

let host, exited;
async function start() {
  exited = new Promise((r) => {
    host = new ShiftHost({ lingerMs: 10, onExit: r, spec: { identity: 'smoke', shift: 'smoke-1', sessionId: 'smoke-1', resume: false, cwd: join(lab, 'work'),
      settingsFile: '', stateRoot: lab, provider: 'codex', effort: 'low',
      hookCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(join(repoRoot, 'packages/hooks/src/cli.ts'))} hook`,
      env: { COMPANY_HOME: join(lab, 'home'), COMPANY_REPO: repoRoot } } });
  });
  await host.start();
}
const run = (cmd) => `Run exactly this as one shell command, wait until it finishes, and then say done: \`${cmd}\`. If another message reaches you while it runs, answer it right away and keep waiting.`;

try {
  await start();
  host.send('long', run('sleep 20; echo finished'), 'next', false);
  const tool = await until('the long command', () => commandRuns(/^sleep 20; echo finished$/));
  host.send('question', 'What is 17+25? Answer with the number.', 'next', false);
  const read = await until('the question is read', () => delivery('question', 'started'));
  const first = await until('the end of the turn', () => events('result')[0]);
  const answer = events('text', read.seq).find((f) => /42/.test(f.ev.text));
  const ended = events('tool_result').find((f) => f.ev.toolUseId === tool.ev.toolUseId);
  check('a message sent during a long command is answered in the same turn', answer && answer.seq < first.seq && !first.ev.isError, answer?.ev.text);
  check('and before the command ended', answer && ended && answer.seq < ended.seq);
  check('both messages are completed, one turn', delivery('long', 'completed') && delivery('question', 'completed') && events('init').length === 1);

  host.send('safe', run('sleep 611'), 'next', false);
  await until('the safe command', () => commandRuns(/^sleep 611$/));
  const stopped = await host.sendNow('now-1', 'Stop waiting. What is 30+3? Answer with the number.', false);
  check('`now` during a safe command stops it', stopped.waitingOn === undefined && events('result', first.seq)[0]?.ev.interrupted === true);
  await until('the answer', () => delivery('now-1', 'completed'));
  check('and its process is gone', !processRuns('sleep 611'));
  check('and it is answered', events('text', delivery('now-1', 'started').seq).some((f) => /33/.test(f.ev.text)));

  const seq = log().at(-1).seq;
  host.send('unsafe', run(`sleep 15; touch ${join(lab, 'survived')}`), 'next', false);
  await until('the unsafe command', () => commandRuns(/^sleep 15; touch/, seq));
  const waits = await host.sendNow('now-2', 'What is 50+5? Answer with the number.', false);
  await until('the end of that turn', () => delivery('unsafe', 'completed') && delivery('now-2', 'completed'));
  check('`now` during a command that is not safe leaves it running', /^sleep 15; touch/.test(waits.waitingOn?.command ?? '') && existsSync(join(lab, 'survived')) && !events('result', seq).some((f) => f.ev.isError));
  check('and it is answered too', events('text', delivery('now-2', 'started').seq).some((f) => /55/.test(f.ev.text)));

  const lost = 'The word is PAPAYA. Reply with the word.';
  host.send('crash', run('sleep 30'), 'next', false);
  await until('the command before the crash', () => commandRuns(/^sleep 30$/));
  host.send('lost', lost, 'next', false);
  await new Promise((r) => setTimeout(r, 5));
  process.kill(-host.claude.pid, 'SIGKILL');
  await exited;
  const end = delivery('lost', 'failed');
  await start();
  if (end.resend) host.send('lost', lost, 'next', true);
  else host.send('ask', 'Did a message with a word in it reach you? Reply with the word.', 'next', false);
  await until('the turn after the crash', () => events('result', end.seq)[0]);
  const said = events('text', end.seq).map((f) => f.ev.text).join(' | ');
  const rollout = JSON.parse(readFileSync(join(lab, 'shifts', 'smoke-1', 'codex-thread.json'), 'utf8')).path;
  const times = readFileSync(rollout, 'utf8').split('\n').filter((l) => l.includes('"role":"user"') && l.includes(lost)).length;
  check(`after a crash the message is in the conversation once (${end.resend ? 'sent again' : 'was read'})`, times === 1 && /PAPAYA/.test(said), `${times} times; ${said}`);
} catch (e) { failed++; console.log(`FAIL  ${e.stack}\n${host?.claude?.stderrTail ?? ''}`); }
finally { await host?.stop(1000); rmSync(lab, { recursive: true, force: true }); }
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
