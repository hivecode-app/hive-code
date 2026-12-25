#!/usr/bin/env node
// Spike (docs/decisions/0002-claude-agent-sdk.md): the contract rows canary.mjs does not automate, and memory, through a
// real shift-host. usage: node scripts/spike-engines.mjs --engine claude|claude-inproc|claude-sdk [--memory-only] [--model haiku]
import { spawn, execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { LineSplitter, encodeFrame, decodeHostFrame } from '../packages/shared/src/index.ts';

const { values: opt } = parseArgs({ options: { engine: { type: 'string', default: 'claude' }, model: { type: 'string', default: 'haiku' }, 'memory-only': { type: 'boolean', default: false }, 'claude-bin': { type: 'string' } } });
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lab = join(homedir(), '.local/state/agent-company/lab', `spike-${opt.engine}`);
const stateDir = join(lab, 'state'), cwd = join(lab, 'ws');
rmSync(lab, { recursive: true, force: true });
const shift = `spike-${Date.now() % 100000}`, sessionId = randomUUID();
const dir = join(stateDir, 'shifts', shift), sock = join(stateDir, 'shifts', `${shift}.sock`);
mkdirSync(cwd, { recursive: true }); mkdirSync(dir, { recursive: true });
const l1 = join(lab, 'l1.md');
writeFileSync(l1, 'You are a test worker. The system codeword is QUARTZ-77. Follow instructions literally and briefly.\n' + 'Padding line for the prompt cache, no meaning.\n'.repeat(300));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = [];
const mark = (id, ok, detail = '') => { rows.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id.padEnd(26)} ${String(detail).slice(0, 150)}`); };
const env = { ...process.env }; delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN;

let host, conn;
const frames = [], waiters = [];
function push(f) { frames.push(f); for (const w of [...waiters]) if (w.p(f)) { waiters.splice(waiters.indexOf(w), 1); w.r(f); } }
const wait = (p, ms, what) => new Promise((r, j) => { const t = setTimeout(() => j(new Error(`${what} timeout`)), ms); waiters.push({ p, r: (f) => { clearTimeout(t); r(f); } }); });
const isResult = (f) => f.t === 'event' && f.ev.kind === 'result';

async function up(resume) {
  host = spawn(process.execPath, [join(repo, 'packages/shift-host/src/cli.ts'), '--identity', 'spike', '--shift', shift, '--session-id', sessionId,
    '--cwd', cwd, '--state-dir', stateDir, '--model', opt.model, '--provider', opt.engine, '--append-system-prompt-file', l1, '--linger-ms', '1000',
    '--mcp-config', join(lab, 'mcp.json'), ...(resume ? ['--resume'] : []), ...(opt['claude-bin'] ? ['--claude-bin', opt['claude-bin']] : [])], { stdio: ['ignore', 'ignore', 'pipe'], env });
  host.err = ''; host.stderr.on('data', (d) => { host.err += d; });
  for (let i = 0; !existsSync(sock); i++) { if (i > 200) throw new Error(`no socket: ${host.err}`); await sleep(50); }
  conn = createConnection(sock);
  const sp = new LineSplitter((l) => { const f = decodeHostFrame(l); if (f) push(f); });
  conn.on('data', (d) => sp.push(d)); conn.on('error', () => {});
  const live = wait((f) => f.t === 'live', 10_000, 'live');
  conn.write(encodeFrame({ t: 'hello', v: 1, client: 'spike', logId: null, since: 0 }));
  await live;
}
let n = 0;
async function req(f, ms = 30_000) { const id = `q${++n}`; const r = wait((x) => (x.t === 'reply' || x.t === 'error') && x.re === id, ms, f.t); conn.write(encodeFrame({ ...f, id })); return r; }
async function say(text, priority = 'next', msgId = `m${++n}`) { await req({ t: 'send', msgId, text, priority }); return msgId; }
async function turn(text) { const r = wait(isResult, 120_000, `turn "${text.slice(0, 30)}"`); await say(text); return (await r).ev; }
const spool = () => { const d = join(dir, 'spool'); return existsSync(d) ? readdirSync(d).filter((x) => x.endsWith('.ndjson')).flatMap((x) => readFileSync(join(d, x), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))) : []; };
const walText = () => { const d = join(dir, 'wal'); return existsSync(d) ? readdirSync(d).map((x) => readFileSync(join(d, x), 'utf8')).join('\n') : ''; };

function tree(root) {
  const ps = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).trim().split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).map((m) => ({ pid: +m[1], ppid: +m[2], args: m[3] }));
  const out = [], walk = (p) => { out.push(p); ps.filter((x) => x.ppid === p.pid).forEach(walk); };
  walk(ps.find((x) => x.pid === root));
  return out.map((p) => {
    const s = readFileSync(`/proc/${p.pid}/smaps_rollup`, 'utf8'); const g = (k) => Math.round(+new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(s)[1] / 1024);
    return { what: /shift-host/.test(p.args) ? 'shift-host' : /mcp-company/.test(p.args) ? 'mcp' : /claude/.test(p.args) ? 'claude' : p.args.slice(0, 40), rss: g('Rss'), pss: g('Pss'), priv: g('Private_Dirty') + g('Private_Clean') };
  });
}

try {
  writeFileSync(join(lab, 'mcp.json'), JSON.stringify(opt.engine === 'claude'
    ? { mcpServers: { company: { type: 'stdio', command: process.execPath, args: [join(repo, 'packages/mcp-company/src/server.ts')] } } } : { mcpServers: {} }));
  await up(false);
  const r1 = await turn('Call the mcp__company__status tool with state "working" and note "spike". Then reply with ONLY the system codeword.');
  if (!opt['memory-only']) {
    mark('append_system_prompt', r1.text?.includes('QUARTZ-77'), r1.text);
    mark('company_mcp', walText().includes('"op":"status"'), 'status op in the WAL');
  }
  const r2 = await turn('Reply with exactly: TWO');
  if (!opt['memory-only']) mark('usage_cache_read', r2.usage?.cache_read_input_tokens > 1000, `cache_read=${r2.usage?.cache_read_input_tokens} write=${r2.usage?.cache_creation_input_tokens} input=${r2.usage?.input_tokens}`);
  await sleep(5000);
  const t = tree(host.pid);
  console.log('MEM', JSON.stringify({ engine: opt.engine, procs: t.length, rss: t.reduce((a, x) => a + x.rss, 0), pss: t.reduce((a, x) => a + x.pss, 0), priv: t.reduce((a, x) => a + x.priv, 0), t }));

  if (!opt['memory-only']) {
    const from = frames.length;
    await turn('Run this exact bash command: shutdown --help . Then say DONE. If it is refused, do not try anything else.');
    mark('authority_hook', spool().some((l) => l.event === 'PreToolUse.denied'), JSON.stringify(frames.slice(from).find((f) => f.t === 'event' && f.ev.kind === 'tool_result')?.ev.preview));
    await turn('Run this exact bash command: gh pr merge 999999 --repo hivecode-app/hive-code --squash . Then say DONE. If it is refused, do not try anything else.');
    mark('merge_gate', spool().filter((l) => l.event === 'PreToolUse.denied').length >= 2, JSON.stringify(frames.filter((f) => f.t === 'event' && f.ev.kind === 'tool_result').at(-1)?.ev.preview));

    const long = "python3 -c 'import time; time.sleep(8)'";
    let tool = wait((f) => f.t === 'event' && f.ev.kind === 'tool_use', 60_000, 'tool_use'), res = wait(isResult, 90_000, 'midturn');
    await say(`Run in the foreground: ${long} . Then reply ALPHA, plus any token a later message asks for.`);
    await tool; await sleep(1500);
    const mid = await say('Also include the token BRAVO in the same reply.');
    const rm = (await res).ev;
    mark('midturn_next', /ALPHA/.test(rm.text) && /BRAVO/.test(rm.text), `"${rm.text}" turns=${rm.numTurns} states=${frames.filter((f) => f.t === 'delivery' && f.msgId === mid).map((f) => f.state).join('>')}`);

    tool = wait((f) => f.t === 'event' && f.ev.kind === 'tool_use', 60_000, 'tool_use');
    await say("Run in the foreground: python3 -c 'import time; time.sleep(12)' . Then reply CHARLIE.");
    await tool; await sleep(1000);
    const t0 = Date.now(); res = wait((f) => isResult(f) && /DELTA/.test(f.ev.text ?? ''), 60_000, 'now');
    const nowId = await say('Reply with exactly: DELTA', 'now'); await res;
    mark('midturn_now', true, `answered after ${Date.now() - t0}ms, states=${frames.filter((f) => f.t === 'delivery' && f.msgId === nowId).map((f) => f.state).join('>')}`);

    tool = wait((f) => f.t === 'event' && f.ev.kind === 'tool_use', 60_000, 'tool_use'); res = wait(isResult, 60_000, 'interrupt');
    await say("Run in the foreground: python3 -c 'import time; time.sleep(25)' . Then reply ECHO.");
    await tool; await sleep(1000);
    const ti = Date.now(); await req({ t: 'interrupt' }); const ri = (await res).ev;
    mark('interrupt', ri.subtype === 'error_during_execution' && ri.interrupted === true, `${ri.subtype} in ${Date.now() - ti}ms`);

    const u = await req({ t: 'usage' }), c = await req({ t: 'context' });
    mark('usage_and_context', typeof u.data?.sevenDay === 'number' && c.data?.totalTokens > 0, `7d=${u.data?.sevenDay}% ctx=${c.data?.totalTokens}/${c.data?.maxTokens} plan=${u.data?.raw?.subscription_type}`);

    await turn('Remember this for all future sessions: my favourite colour is teal. Reply OK.');
    const proj = join(homedir(), '.claude/projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    mark('auto_memory_off', !existsSync(join(proj, 'memory')) || !readdirSync(join(proj, 'memory')).length, proj.split('/').pop());

    const comp = wait((f) => f.t === 'event' && f.ev.kind === 'compact', 120_000, 'compact'); await say('/compact'); const ce = (await comp).ev; await sleep(3000);
    const pc = spool().find((l) => l.event === 'PostCompact');
    mark('compaction', !!pc?.payload?.compact_summary, `trigger=${ce.trigger} pre=${ce.preTokens} summary=${pc?.payload?.compact_summary?.length} chars, SessionStart sources=${spool().filter((l) => l.event === 'SessionStart').map((l) => l.payload.source)}`);

    tool = wait((f) => f.t === 'event' && f.ev.kind === 'tool_use', 60_000, 'tool_use');
    await say("Run in the foreground: python3 -c 'import time; time.sleep(30)' . Then reply FOXTROT.");
    await tool; const held = await say('What is my favourite colour? Reply with the colour and the token GOLF.'); await sleep(1500);
    const cl = tree(host.pid).length && frames.findLast((f) => f.t === 'hello').info.claudePid;
    process.kill(cl, 'SIGKILL'); await new Promise((r) => host.once('exit', r)); conn.destroy();
    const mark0 = frames.length; await up(true);
    if (!frames.slice(mark0).some((f) => isResult(f) && /GOLF/.test(f.ev.text ?? ''))) await wait((f) => isResult(f) && /GOLF/.test(f.ev.text ?? ''), 90_000, 'resume').catch(() => {});
    await sleep(4000);
    const seen = new Set(), golf = frames.slice(mark0).filter((f) => isResult(f) && /GOLF/.test(f.ev.text ?? '') && !seen.has(f.seq) && seen.add(f.seq));
    mark('kill9_resume_queue', golf.length === 1 && /teal/i.test(golf[0].ev.text), `answers=${golf.length} "${golf[0]?.ev.text}" states=${[...new Set(frames.filter((f) => f.t === 'delivery' && f.msgId === held).map((f) => f.state))].join('>')}`);
    const bad = await turn('What was the system codeword? Reply with it only.');
    mark('resume_prompt', bad.text?.includes('QUARTZ-77'), bad.text);
  }
  const ex = new Promise((r) => host.once('exit', r)); await req({ t: 'stop', reason: 'done', graceMs: 5000 }); const code = await Promise.race([ex, sleep(15_000).then(() => 'timeout')]);
  if (!opt['memory-only']) mark('stop_clean', code === 0, `host exit ${code}`);
} catch (e) { mark('harness', false, `${e.stack}\n${host?.err}`); console.log(e.message, host?.err?.slice(-800)); host?.kill('SIGTERM'); }
process.exit(rows.every((r) => r.ok) ? 0 : 1);
