// The heavy run inside a shift: which processes it is, and stopping only them. A shift's cgroup holds its host, the agent
// (claude or codex), the agent's MCP servers, and every command a worker runs. An agent starts each command as the leader of a
// session of its own, and its MCP servers stay in the agent's session, so a command is: a session leader whose parent is the
// agent, with everything under it. What a command left running after its shell ended is known by the variables the agents give
// only to commands. Anything else is not a run, and is never stopped here.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, readlink } from 'node:fs/promises';
import { basename } from 'node:path';

export interface Proc { pid: number; ppid: number; sid: number; mb: number }
export interface Run {
  /** the processes of it, the leader first */
  pids: number[];
  leader: number;
  /** the agent waits for it: what is written to its output is the answer of the command */
  answers: boolean;
  mb: number;
  command: string;
  /** the same command in the same directory, also when it ran under company-run */
  key: string;
}

const AGENT = /^(claude|codex)/;
const COMMAND_ENV = /(?:^|\0)(?:CLAUDE_CODE_CHILD_SESSION|CODEX_THREAD_ID)=/;
const KILL_ROUNDS = 30;
const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });

const argvOf = async (proc: string, pid: number): Promise<string[]> =>
  (await readFile(`${proc}/${pid}/cmdline`, 'utf8').catch(() => '')).replace(/\0+$/, '').split('\0');

async function readProc(proc: string, pid: number): Promise<Proc | null> {
  try {
    const [stat, status] = await Promise.all([readFile(`${proc}/${pid}/stat`, 'utf8'), readFile(`${proc}/${pid}/status`, 'utf8')]);
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (f[0] === 'Z') return null;
    const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(status)?.[1] ?? 0);
    return { pid, ppid: Number(f[1]), sid: Number(f[3]), mb: (kb('RssAnon') + kb('RssShmem') + kb('VmSwap')) / 1024 };
  } catch { return null; } // gone
}

const pidsOf = async (dir: string): Promise<number[]> =>
  (await readFile(`${dir}/cgroup.procs`, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(Number);

async function readProcs(dir: string, proc: string): Promise<Map<number, Proc>> {
  const pids = await pidsOf(dir);
  return new Map((await Promise.all(pids.map((p) => readProc(proc, p)))).flatMap((p) => (p ? [[p.pid, p]] : [])));
}

/** The same run however it was started: `bash /opt/flutter/bin/flutter test`, and the Dart program it turns into, are `flutter test`, and company-run is not part of it. */
export function runKey(argv: string[], cwd: string): string {
  let a = argv;
  if (a.some((x) => /mcp-company\/(src|dist)\/run\.[tj]s$/.test(x)) && a.includes('--')) a = a.slice(a.indexOf('--') + 1);
  const flutter = a.findIndex((x) => /(^|\/)flutter_tools\.(snapshot|dill)$/.test(x));
  if (flutter >= 0) a = ['flutter', ...a.slice(flutter + 1)];
  if (a.length > 1 && /^((ba|da|z)?sh|node|python[\d.]*)$/.test(basename(a[0]!)) && !a[1]!.startsWith('-')) a = a.slice(1);
  const text = [basename(a[0] ?? ''), ...a.slice(1)].join(' ').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(`${cwd}\0${text}`).digest('hex').slice(0, 16);
}

/** Every process under the run it belongs to: the outermost one, so a `claude` a worker ran inside a command is part of that command. */
async function grouped(dir: string, proc: string): Promise<Map<number, Proc[]>> {
  const procs = await readProcs(dir, proc);
  const agent = new Map<number, boolean>();
  const isAgent = async (pid: number) => {
    if (!agent.has(pid)) agent.set(pid, AGENT.test(basename((await argvOf(proc, pid))[0] ?? '')));
    return agent.get(pid)!;
  };
  const orphan = async (p: Proc) => COMMAND_ENV.test(await readFile(`${proc}/${p.pid}/environ`, 'utf8').catch(() => ''));
  const runs = new Map<number, Proc[]>();
  for (const p of procs.values()) {
    let root: number | null = null; let top = p;
    for (let q: Proc | undefined = p, n = 0; q && n < 1000; q = procs.get(q.ppid), n++) {
      top = q;
      if (q.sid === q.pid && procs.has(q.ppid) && await isAgent(q.ppid)) root = q.pid;
    }
    // Its parent ended and it is systemd's now: still of the command whose session it is in, or a run of its own.
    if (root == null && await orphan(top)) root = top.sid;
    if (root != null) runs.set(root, [...(runs.get(root) ?? []), p]);
  }
  return runs;
}

const sum = (ps: Proc[]) => ps.reduce((n, p) => n + p.mb, 0);

/** The run that holds the most memory in a shift, when it holds at least minMb; null = none does. */
export async function heaviestRun(dir: string, minMb: number, proc = '/proc'): Promise<Run | null> {
  const [found] = await heaviestRuns(dir, minMb, 1, proc);
  return found ?? null;
}

/** The runs in a shift that hold at least minMb, the heaviest first. */
export async function heaviestRuns(dir: string, minMb: number, max: number, proc = '/proc'): Promise<Run[]> {
  const found = [...await grouped(dir, proc)].filter(([, ps]) => sum(ps) >= minMb).sort((a, b) => sum(b[1]) - sum(a[1]));
  return Promise.all(found.slice(0, max).map(([id, procs]) => asRun(dir, id, procs, proc)));
}

async function asRun(dir: string, id: number, procs: Proc[], proc: string): Promise<Run> {
  const here = new Map(procs.map((p) => [p.pid, p]));
  const first = here.get(id) ?? procs.find((p) => !here.has(p.ppid))!;
  // The agent's shell wraps the command in lines of its own: the command is the child of it that the memory is under.
  let main = procs.reduce((a, b) => (b.mb > a.mb ? b : a));
  // A subshell, `( … )`, is a copy of that shell with the same words, and those differ from call to call.
  const words = await argvOf(proc, first.pid);
  const wrapper = /^(ba|da|z|k)?sh$/.test(basename(words[0] ?? '')) && /^-\w*c$/.test(words[1] ?? '') ? words.join('\0') : null;
  while (main.pid !== first.pid && here.has(main.ppid) && (wrapper == null || (await argvOf(proc, main.ppid)).join('\0') !== wrapper)) main = here.get(main.ppid)!;
  const argv = await argvOf(proc, main.pid);
  const cwd = await readlink(`${proc}/${main.pid}/cwd`).catch(() => '');
  // Left running after its shell ended, its parent is systemd, outside the shift.
  const answers = (await pidsOf(dir)).includes(first.ppid);
  return { pids: [first.pid, ...procs.map((p) => p.pid).filter((p) => p !== first.pid)], leader: first.pid, answers, mb: sum(procs), command: argv.join(' '), key: runKey(argv, cwd) };
}

/** Writes to the output of a process, where its reader takes it as the process's own. False = there is no way to. */
async function writeTo(pid: number, text: string, proc: string): Promise<boolean> {
  for (const fd of [1, 2]) {
    try {
      const f = await open(`${proc}/${pid}/fd/${fd}`, constants.O_WRONLY | constants.O_APPEND | constants.O_NONBLOCK | constants.O_NOCTTY);
      try {
        const s = await f.stat();
        if (s.isCharacterDevice() && (await readlink(`${proc}/${pid}/fd/${fd}`)) === '/dev/null') continue;
        await f.write(text);
        return true;
      } finally { await f.close(); }
    } catch { /* a socket, or closed: the other one */ }
  }
  return false;
}

/**
 * Stops a run and nothing else. The leader is held still first, so it starts nothing more; then all that is under it, again and
 * again until none is left; then the text goes to its output, last in it; then the leader. True = whoever waits for the command read it.
 */
export async function stopRun(dir: string, run: Run, text: string, proc = '/proc'): Promise<boolean> {
  const kill = (pid: number, sig: NodeJS.Signals) => { try { process.kill(pid, sig); } catch { /* gone */ } };
  kill(run.leader, 'SIGSTOP');
  // What was seen in it stays in it: a process whose parent was just stopped is no longer under the leader.
  const mine = new Set(run.pids);
  for (let i = 0; i < KILL_ROUNDS; i++) {
    const groups = [...(await grouped(dir, proc)).values()];
    for (const p of groups.find((ps) => ps.some((x) => x.pid === run.leader)) ?? []) mine.add(p.pid);
    const all = groups.flat();
    for (const p of all) if (mine.has(p.ppid)) mine.add(p.pid);
    const left = all.filter((p) => p.pid !== run.leader && mine.has(p.pid));
    if (!left.length) break;
    for (const p of left) kill(p.pid, 'SIGKILL');
    await sleep(100);
  }
  const wrote = await writeTo(run.leader, `\n${text}\n`, proc);
  kill(run.leader, 'SIGKILL');
  return wrote && run.answers;
}
