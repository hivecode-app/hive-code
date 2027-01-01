#!/usr/bin/env node
// `company-run [--class C] -- <cmd>`: runs a heavy command when its turn comes. It asks hq for a place (leases.ts), waits in
// this terminal and says what it waits for, runs, and gives the place back. The hook writes it before every heavy command
// of a worker (packages/hooks/src/heavy.ts), and the project's own scripts use it. `--lease lease-N` runs under a place
// `reserve` already gave (a deploy, a shift that began before this).
// The command runs in a systemd scope with the class's MemoryMax/CPUWeight/CPUQuota, and the scope is stopped when the command
// ends, so nothing it started (a Gradle daemon) stays behind holding memory. Every 15s a sign of life goes to hq; when
// hq says the lease ended (released, over its ceiling, the shift closed) the scope is stopped.
// A command that met the ceiling of memory was stopped by the kernel, and looks like a test that failed: it ends with 137, and
// company-run says what happened, in the worker's own terminal also when the command is redirected or piped.
// It never gives up its turn. A terminal of a worker ends at some moment (`--until`, written by the hook), and the run does not:
// before that moment it is handed to a process of its own, outside the worker's shift, which waits, runs, and writes to a log.
// The terminal ends with BUSY, and hq sends the worker the result. A run that may outlast its terminal starts in such a process
// at once, and this one only shows its output. Without `--until` (inside a script) it waits as long as its terminal lives.
// Straight through, with no queue: inside another company-run (it holds the place), and outside a shift (CI, a person).
// hq that does not answer: a restart is waited out (HQ_DOWN_MS), and after it such runs go one at a time by a lock file.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { getPriority, homedir, setPriority } from 'node:os';
import { isatty } from 'node:tty';
import { kindOf } from '@company/hooks/heavy';
import { ENV, MEMORY_STOP_CODE, memoryStopText, statePaths } from '@company/shared';
import { postJson } from './hq-client.ts';
import type { HqTarget } from './hq-client.ts';
import { mergeEnv, parseRunArgs, QUEUED, RUN_NICE, runEnv, systemdRunArgs, unitOf, type RunArgs, type ScopePlan } from './run-args.ts';

const BEAT_MS = Number(process.env.COMPANY_RUN_BEAT_MS) || 15_000;
const HQ_TIMEOUT_MS = 10_000;
const POLL_MS = Number(process.env.COMPANY_RUN_POLL_MS) || 2_000;
const SAY_MS = 60_000;
const FOLLOW_MS = 200;
/** Characters of the end of the output that go into the message. */
const TAIL = 1500;
/** It leaves its terminal this long before the terminal ends. */
const LEAVE_MS = Number(process.env.COMPANY_RUN_LEAVE_MS) || 2 * 60_000;
const KEEP_LOGS_MS = 7 * 24 * 3600_000;
const HQ_DOWN_MS = Number(process.env.COMPANY_RUN_HQ_DOWN_MS) || 2 * 60_000;
/** sysexits' EX_TEMPFAIL: not a result of the command, which still waits or runs. */
const BUSY = 75;
const REFUSED = 125;
/** The company's classes: what they weigh is by the command. */
const COMMON = new Set(['test-full', 'test-files', 'build', 'docker', 'smoke']);
const env = process.env;
let statusFd = 2;
const say = (msg: string) => { try { writeSync(statusFd, `company-run: ${msg}\n`); } catch { /* nobody reads it any more */ } };
const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
const SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const;

const read = parseRunArgs(process.argv.slice(2));
if (typeof read === 'string') { say(read); process.exit(2); }
const parsed: RunArgs = read;
if (parsed.statusFd !== undefined) try { fstatSync(parsed.statusFd); statusFd = parsed.statusFd; } catch { /* not open: stderr */ }
const cmd = parsed.cmd;

const paths = statePaths(homedir(), env[ENV.stateDir] || undefined);
const target: HqTarget = env[ENV.hqUrl] ? { url: env[ENV.hqUrl] } : { socketPath: `${paths.root}/hq.sock` };
const post = (body: Record<string, unknown>) => postJson(target, '/v1/lease', { ...body, ...(env[ENV.identity] ? { identity: env[ENV.identity] } : {}) }, HQ_TIMEOUT_MS);
const errorOf = (b: unknown, status: number) => (typeof (b as { error?: unknown })?.error === 'string' ? (b as { error: string }).error : `HTTP ${status}`);

interface Plan extends ScopePlan { env: Record<string, string>; task?: number | null }

const run = (file: string, args: string[]) => new Promise<number>((resolve) => { execFile(file, args, { timeout: 15_000 }, (err) => resolve(err ? 1 : 0)); });

/** hq's answer to `reserve`; `why` and `when` are missing from an older hq. */
interface Place { status: string; lease?: string; message?: string; why?: string; when?: string; holder?: string; position?: number; max_ms?: number; eta_min?: number; alternative?: string; unknown_machine?: boolean }

const waited = (since: number) => Math.max(1, Math.round((Date.now() - since) / 60_000));

/** Waits for a place: its lease, or how to run without one. Ends the process when the command must not run. */
async function takeTurn(): Promise<{ lease: string; maxMs: number } | 'straight' | 'locked'> {
  const since = Date.now();
  let lease = ''; let down = 0; let saidAt = 0; let said = '';
  const leave = async () => { if (lease) try { await post({ op: 'release', lease }); } catch { /* hq drops a place nobody asks about */ } };
  const stop = (sig: NodeJS.Signals) => { void leave().then(() => process.exit(128 + SIGNALS[sig as keyof typeof SIGNALS])); };
  for (const sig of Object.keys(SIGNALS)) process.on(sig, stop);
  try {
    for (;;) {
      let r: Awaited<ReturnType<typeof post>> | null = null; let error = '';
      try {
        r = await post({ op: 'reserve', shift: env[ENV.shift], wait: 0, run: key, ...(lease ? { lease } : { class: cls, again: again(), ...(machine ? { machine } : {}) }) });
        if (r.status >= 500) error = errorOf(r.body, r.status);
      } catch (e) { error = e instanceof Error ? e.message : String(e); }
      if (error || !r) {
        if (!down) { down = Date.now(); say(`hq לא עונה (${error}): מחכה לו עד ${Math.ceil(HQ_DOWN_MS / 60_000)} דקות`); }
        if (Date.now() - down >= HQ_DOWN_MS) return 'locked';
        await sleep(POLL_MS);
        continue;
      }
      down = 0;
      if (r.status !== 200) { say(`${errorOf(r.body, r.status)}. הפקודה לא רצה`); process.exit(REFUSED); }
      const p = r.body as Place;
      if (p.status === 'granted' && p.lease) { if (saidAt) say(`התור הגיע אחרי כ-${waited(since)} דקות, הפקודה רצה`); return { lease: p.lease, maxMs: p.max_ms ?? Infinity }; }
      if (p.status === 'running') { say(`${p.message} (קוד ${BUSY})`); process.exit(BUSY); }
      // A machine that is not the company's has no queue.
      if (p.status === 'unavailable' && p.unknown_machine) return 'straight';
      if (p.status === 'unavailable') { say(`${[p.message, p.alternative].filter(Boolean).join(' ')} הפקודה לא רצה`); process.exit(REFUSED); }
      if (p.status === 'released') lease = '';
      else {
        lease = p.lease ?? lease;
        const place = `${p.position}|${(p.why ?? p.holder ?? '').replace(/\d+/g, '')}`;
        if (place !== said || Date.now() - saidAt >= SAY_MS) {
          said = place; saidAt = Date.now();
          say(`מחכה לתור · ${cls} · מקום ${p.position ?? '?'} · ${p.why ?? (p.holder ? `מחזיק: ${p.holder}` : 'השרת עמוס')} · ${p.when ?? (p.eta_min ? `הערכה: כ-${p.eta_min} דקות` : 'אין הערכה')}`);
        }
      }
      if (lease && Date.now() >= leaveAt) {
        const left = await detach(lease).catch(() => null); // hq is away for a moment: the next round
        if (left && left.status !== 'released') {
          startDetached(lease, false);
          say(`הפקודה עוד לא רצה, והיא נשארת במקום שלה בתור: היא תרוץ לבד כשיגיע תורה, והתוצאה תגיע בהודעה (${lease}, קוד ${BUSY}). לא להריץ אותה שוב. לביטול: \`release\` עם \`lease: "${lease}"\``);
          process.exit(BUSY);
        }
      }
      await sleep(POLL_MS);
    }
  } finally { for (const sig of Object.keys(SIGNALS)) process.off(sig, stop); }
}

const leaveAt = parsed.until ? parsed.until * 1000 - LEAVE_MS : Infinity;
const key = parsed.detached ?? randomUUID();

const runsDir = `${paths.root}/runs`;
const fileOf = (of: string, ext: 'log' | 'err' | 'exit') => `${runsDir}/${of}.${ext}`;

/** The same command in the same directory: what goes on without a terminal is found by it. */
const again = () => createHash('sha256').update(JSON.stringify([cls, machine ?? '', process.cwd(), cmd])).digest('hex').slice(0, 32);

/** hq keeps the run for its worker from here on, without this terminal. */
async function detach(of: string): Promise<Place | null> {
  const r = await post({ op: 'detach', lease: of, again: again(), command: cmd.join(' ') });
  return r.status === 200 ? r.body as Place : null;
}

/**
 * The same company-run again, in a process that outlives this terminal and the shift: a session and a scope of its own.
 * `followed`: this process shows what it writes, each stream to its own.
 */
function startDetached(of: string, followed: boolean): ReturnType<typeof spawn> {
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  for (const f of readdirSync(runsDir)) try { if (Date.now() - statSync(`${runsDir}/${f}`).mtimeMs > KEEP_LOGS_MS) rmSync(`${runsDir}/${f}`); } catch { /* another company-run was first */ }
  rmSync(fileOf(of, 'exit'), { force: true });
  const out = openSync(fileOf(of, 'log'), 'a', 0o600); const err = followed ? openSync(fileOf(of, 'err'), 'a', 0o600) : out;
  const self = [process.execPath, ...process.execArgv, process.argv[1]!, '--detached', key, '--lease', of, ...(followed ? ['--follower', String(process.pid)] : []), '--', ...cmd];
  const scope = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true'], { stdio: 'ignore', timeout: 15_000 }).status === 0
    ? ['systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=company-detached-${of}-${process.pid}`, '--'] : [];
  const [file, ...args] = [...scope, ...self];
  const child = spawn(file!, args, { detached: true, stdio: [isatty(0) ? 'ignore' : 'inherit', out, err] });
  child.unref();
  for (const fd of new Set([out, err])) closeSync(fd);
  return child;
}

/** Shows the output of the run in its own process, and ends as it ended; before the terminal ends, leaves it to run on. */
async function follow(of: string): Promise<never> {
  const stop = (sig: NodeJS.Signals) => { void post({ op: 'release', lease: of }).catch(() => null).then(() => run('systemctl', ['--user', 'stop', `${unitOf(of)}.scope`])).then(() => process.exit(128 + SIGNALS[sig as keyof typeof SIGNALS])); };
  for (const sig of Object.keys(SIGNALS)) process.on(sig, stop);
  const child = startDetached(of, true);
  let gone = false;
  child.on('exit', () => { gone = true; }); child.on('error', () => { gone = true; });
  const streams = ([['log', process.stdout], ['err', process.stderr]] as const).map(([ext, to]) => {
    const s = { fd: openSync(fileOf(of, ext), 'r'), to, open: true };
    to.on('error', () => { s.open = false; }); // whoever read it has enough (`| head`)
    return s;
  });
  const buf = Buffer.alloc(65_536);
  const show = async () => {
    for (const s of streams) for (let n = readSync(s.fd, buf); n > 0; n = readSync(s.fd, buf)) {
      if (s.open) await new Promise<void>((r) => { s.to.write(Buffer.from(buf.subarray(0, n)), () => r()); });
    }
  };
  for (;;) {
    const ended = existsSync(fileOf(of, 'exit')); const died = gone;
    await show();
    if (ended) {
      const end = JSON.parse(readFileSync(fileOf(of, 'exit'), 'utf8')) as { code: number; text: string };
      if (end.text) answer(end.text);
      process.exit(end.code);
    }
    if (died) { say(`התהליך של הפקודה נעלם באמצע (${of})`); process.exit(1); }
    if (Date.now() >= leaveAt) {
      const left = await detach(of).catch(() => null);
      if (left && left.status !== 'released') {
        await show();
        say(`הפקודה עוד רצה, והיא ממשיכה ברקע: התוצאה תגיע בהודעה (${of}, קוד ${BUSY}). לא להריץ אותה שוב. הפלט: ${fileOf(of, 'log')}, והשגיאות ב-${fileOf(of, 'err')}. לביטול: \`release\` עם \`lease: "${of}"\``);
        process.exit(BUSY);
      }
    }
    await sleep(FOLLOW_MS);
  }
}

/** Without a terminal: waits for its turn for as long as it takes, and ends quietly when hq says the place is not its own any more. */
async function takeDetachedTurn(of: string): Promise<void> {
  for (;;) {
    const r = await post({ op: 'reserve', shift: env[ENV.shift], wait: 0, run: key, lease: of }).catch(() => null);
    const status = r?.status === 200 ? (r.body as Place).status : null;
    if (status === 'granted') return;
    if (status === 'released' || (r && r.status >= 400 && r.status < 500)) process.exit(0);
    await sleep(POLL_MS);
  }
}

let lease = parsed.lease ?? '';
let plan: Plan | null = null;
const call = (body: Record<string, unknown>) => post({ ...body, lease });
const nested = !!(env[QUEUED] || env.COMPANY_RUN_LEASE);
let lost = 0;
// The weight is by what the command is, also when a script says another (`company-run --class test-full -- jest "$@"` with one
// file is a focused run); the class that was said holds for what is not known, and a project's own class always does.
const kind = kindOf(cmd);
const own = !!parsed.class && !COMMON.has(parsed.class);
const cls = own ? parsed.class! : kind && kind.class !== 'focused' ? kind.class : parsed.class ?? 'build'; // not known what it is: as the heaviest
const machine = parsed.machine ?? (kind && kind.class !== 'focused' ? kind.host : undefined);
const focused = !own && kind?.class === 'focused';
if (parsed.detached) await takeDetachedTurn(parsed.lease!);
let queue = !lease && !nested && !focused && !!env[ENV.identity] && !!env[ENV.shift];

for (;;) {
  if (queue) {
    const turn = await takeTurn();
    if (turn === 'straight') { queue = false; break; }
    if (turn === 'locked') {
      queue = false;
      if (await run('flock', ['--version'])) { say('hq לא עונה: הפקודה רצה בלי תור ובלי תקרה'); break; }
      say('hq לא עונה: ריצות כבדות רצות אחת אחת, בלי תקרה. הפקודה רצה, או מחכה שהקודמת תסתיים');
// The lock is on this process's own open file: it goes when company-run ends, and nothing the command leaves behind holds it.
      const lock = openSync(`${paths.root}/company-run.lock`, 'a');
      const wait = leaveAt === Infinity ? [] : ['-w', String(Math.max(0, Math.ceil((leaveAt - Date.now()) / 1000)))];
      const code = await new Promise<number>((res) => { spawn('flock', [...wait, '-E', String(BUSY), '3'], { stdio: ['ignore', 'ignore', 'ignore', lock] }).on('exit', (c) => res(c ?? 1)); });
      if (code === BUSY) { say(`hq לא עונה, וריצה אחרת עוד לא נגמרה. הפקודה לא רצה ואין לה מקום בתור (קוד ${BUSY}): להריץ אותה שוב`); process.exit(BUSY); }
      break;
    }
    lease = turn.lease;
    if (Date.now() + turn.maxMs > leaveAt) await follow(lease);
  }
  if (!lease) break;
  try {
    const r = await call({ op: 'attach', ...(queue || parsed.detached ? { run: key } : {}) });
    if (r.status === 200) plan = r.body as Plan;
    else if (r.status >= 400 && r.status < 500) {
      if (queue && ++lost < 5) { await sleep(POLL_MS); continue; } // the place went back between the two calls: it asks for another
      say(errorOf(r.body, r.status)); process.exit(REFUSED);
    } else if (parsed.detached) { await sleep(POLL_MS); continue; } // it has no one to hurry for, and its worker waits for a run with its ceiling
    else say(`hq ענה ${errorOf(r.body, r.status)}: הפקודה רצה בלי תקרה`);
  } catch (e) {
    if (parsed.detached) { await sleep(POLL_MS); continue; }
    say(`hq לא עונה (${e instanceof Error ? e.message : String(e)}): הפקודה רצה בלי תקרה`);
  }
  break;
}
if (statusFd !== 2) { closeSync(statusFd); statusFd = 2; } // whoever reads the worker's terminal does not wait for this run

const stopScope = () => run('systemctl', ['--user', 'stop', `${unitOf(lease)}.scope`]);
/** A user bus is there, so a scope can be made; else the ceiling is not possible on this machine. */
const scopeWorks = plan ? (await run('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true'])) === 0 : false;
if (plan && !scopeWorks) say('אין systemd למשתמש במכונה הזו: הפקודה רצה בלי תקרת זיכרון');

// A focused run holds no place, so a full one inside it still waits.
const childEnv = !lease ? { ...env, ...(focused && !nested ? {} : { [QUEUED]: '1' }) } : runEnv(mergeEnv(env, plan?.env ?? {}), lease, plan?.task, new URL('../shim', import.meta.url).pathname);
// Before the command starts: a stop in between would end company-run alone.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => { child.kill(sig); });
// No scope to give a nice to: company-run's own, which the command inherits. A focused run stays at the worker's priority;
// a heavy one that goes on without a lease, as when hq is down, does not.
if ((lease || (!focused && !nested)) && !(plan && scopeWorks) && getPriority() < RUN_NICE) { try { setPriority(RUN_NICE); } catch { /* the command matters more */ } }
const child = plan && scopeWorks
  ? spawn('systemd-run', systemdRunArgs(lease, plan, cmd, getPriority()), { stdio: 'inherit', env: childEnv })
  : spawn(cmd[0]!, cmd.slice(1), { stdio: 'inherit', env: childEnv });

const ENDED: Record<string, string> = { timeout: 'היא רצה עד התקרה העליונה של המחלקה שלה', released: 'המקום שלה שוחרר', 'shift-ended': 'המשמרת נסגרה', 'task-closed': 'המשימה נסגרה', 'connection-lost': 'hq לא שמע ממנה' };
let ended: string | null = null;
child.on('error', (e) => { say(`לא הצלחתי להריץ: ${e.message}`); void finish(127); });

const beat = plan ? setInterval(async () => {
  try {
    const r = await call({ op: 'beat' });
    const b = r.body as { state?: string; reason?: string };
    if (r.status === 200 && b.state === 'released' && !ended) {
      ended = b.reason ?? 'released';
      say(`עוצר את הפקודה: ${ENDED[ended] ?? ended} (${lease}, ${ended})`);
      await stopScope();
      child.kill('SIGTERM');
    }
  } catch { /* hq does not answer: the command goes on, and hq decides by the missing beats */ }
}, BEAT_MS) : null;
beat?.unref();

/** Why the scope ended, by systemd; `oom-kill` = it met its memory ceiling. A scope that ended well is already gone. */
const scopeResult = () => new Promise<string>((resolve) => {
  execFile('systemctl', ['--user', 'show', `${unitOf(lease)}.scope`, '-p', 'Result', '--value'], { timeout: 15_000 }, (_e, out) => resolve(String(out).trim()));
});

/** To the shell the worker's agent started for this command: its output is what the agent reads, whatever the command was redirected to. */
function answer(text: string): void {
  const target = (p: string) => { try { return readlinkSync(p); } catch { return ''; } };
  let shell = '';
  try {
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const sid = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3]!;
    if (/^(?:\S*\/)?(?:ba|da|z|k)?sh$/.test(readFileSync(`/proc/${sid}/cmdline`, 'utf8').split('\0')[0]!)) shell = `/proc/${sid}/fd/1`;
  } catch { /* no /proc, or the shell is gone */ }
  const own = target('/proc/self/fd/2');
  let told = false;
  if (shell && target(shell) !== own) try {
    const fd = openSync(shell, constants.O_WRONLY | constants.O_APPEND | constants.O_NONBLOCK | constants.O_NOCTTY);
    try { writeSync(fd, `\n${text}\n`); told = true; } finally { closeSync(fd); }
  } catch { /* a socket, or closed: its own stderr */ }
  // A log file is read later, as the result of the run: it says so too.
  if (!told || own.startsWith('/') && !own.startsWith('/dev/')) say(text);
}

/** The last lines of what it wrote, for the message. */
function tail(file: string, chars: number): string {
  try {
    const fd = openSync(file, 'r');
    try {
      const size = fstatSync(fd).size; const buf = Buffer.alloc(Math.min(size, 16_384));
      readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString('utf8').split('\n').slice(-20).join('\n').slice(-chars).trim();
    } finally { closeSync(fd); }
  } catch { return ''; }
}

/** The end of a run in a process of its own: to the terminal that shows it, when there is one, and to hq, also when it is down for now: the worker waits for this. */
async function finishDetached(code: number, body: Record<string, unknown>, text: (times: number) => string): Promise<void> {
  let orphan = false;
  if (parsed.follower) try { process.kill(parsed.follower, 0); } catch { orphan = true; }
  const errors = tail(fileOf(lease, 'err'), TAIL / 2); // a share of its own: a long stderr does not push the summary of the tests out
  const output = [tail(fileOf(lease, 'log'), TAIL), errors && `stderr:\n${errors}`].filter(Boolean).join('\n');
  let shown = false;
  for (const since = Date.now(); Date.now() - since < 3600_000; await sleep(POLL_MS)) {
    const r = await call({ op: 'finish', ...body, output, ...(errors ? { errors: true } : {}), ...(orphan ? { orphan } : {}) }).catch(() => null);
    const done = !!r && r.status < 500;
    if (!shown) { // one try of hq first: what the terminal says counts the stops
      shown = true;
      const exit = fileOf(lease, 'exit');
      writeFileSync(`${exit}.tmp`, JSON.stringify({ code, text: text((r?.body as { times?: number } | undefined)?.times ?? 1) })); renameSync(`${exit}.tmp`, exit);
    }
    if (done) return;
  }
}

async function finish(code: number): Promise<void> {
  if (beat) clearInterval(beat);
  let memory = false;
  if (plan && scopeWorks) {
    await stopScope(); // whatever the command left behind goes with the scope
    const result = await scopeResult(); // also after a 0: a command may end well on the SIGTERM that follows
    memory = result === 'oom-kill' && !ended;
    if (result !== 'success') await run('systemctl', ['--user', 'reset-failed', `${unitOf(lease)}.scope`]);
  }
  if (memory) code = MEMORY_STOP_CODE;
  const body = { exit_code: code, ...(memory ? { memory: { cmd, cwd: process.cwd() } } : {}) };
  const text = (times: number) => (memory ? memoryStopText({ command: cmd.join(' '), limitMb: Number(/^(\d+)M$/.exec(plan!.memoryMax)?.[1]) || null, where: 'queue', times }) : '');
  if (parsed.detached) { await finishDetached(code, body, text); process.exit(code); }
  let times = 1;
  if (plan) {
    try {
      const r = await call({ op: 'finish', ...body });
      times = (r.body as { times?: number } | null)?.times ?? 1;
    } catch { /* hq sweeps a lease whose beats stopped */ }
  }
  if (memory) answer(text(times));
  process.exit(code);
}

child.on('exit', (code, signal) => { void finish(code ?? (signal ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1, SIGKILL: 9 } as Record<string, number>)[signal] ?? 0) : 1)); });
