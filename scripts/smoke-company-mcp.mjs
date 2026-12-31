#!/usr/bin/env node
// Live check of the company tools on a real Claude session, answered by shift-host itself (docs/decisions/0002, step 2) or by the
// stdio server, and what each costs in memory and processes. A real hq (its own state directory, no notifications) starts a real
// company-shift-host for a lead by its own config switch, and every tool is called once: node scripts/smoke-company-mcp.mjs
//   [--mcp host|stdio]  only that route (default: both)   [--rounds 1]  memory rounds, alternating   [--memory-only]
// Needs `claude` with its login (the server's current one, or COMPANY_CLAUDE_BIN), and uses a little of its quota, so it is not in CI.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { binaryVersion, resolveClaudeBin } from '../packages/adapter/src/index.ts';
import { TOOLS } from '../packages/mcp-company/src/index.ts';
import { hostArgs } from '../packages/hq/src/shifts.ts';
import { startIngestSocket } from '../packages/hq/src/ingest.ts';
import { FakeLauncher, makeEnv, ORG_YAML } from '../packages/hq/test/helpers.ts';

const { values: opt } = parseArgs({ options: { mcp: { type: 'string' }, rounds: { type: 'string', default: '1' }, model: { type: 'string', default: 'haiku' }, 'memory-only': { type: 'boolean', default: false } } });
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const LEAD = 'ac-ceo', PROJECT = 'agent-company';
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${String(detail).replace(/\s+/g, ' ').slice(0, 200)}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms, what) { const t = Date.now(); for (;;) { const v = cond(); if (v) return v; if (Date.now() - t > ms) throw new Error(`waited ${ms / 1000}s for ${typeof what === 'function' ? what() : what}`); await sleep(50); } }

/** hq's launcher for the lead: the real shift-host, with hq's own flags. */
class HostLauncher extends FakeLauncher {
  constructor(stateDir) { super(); this.stateDir = stateDir; this.child = null; this.specs = []; }
  async launch(spec) {
    if (spec.identity !== LEAD) return super.launch(spec);
    const file = join(this.stateDir, 'shifts', spec.shiftId, 'host-args.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...hostArgs(spec, this.stateDir), model: opt.model, 'company-home': dirname(this.companyDir), 'linger-ms': '500' }));
    await this.gone;   // as systemd: one unit per shift
    this.specs.push(spec);
    const child = this.child = spawn(process.execPath, [join(repo, 'packages/shift-host/src/cli.ts'), '--args-file', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    this.err = ''; child.stderr.on('data', (d) => { this.err = (this.err + d).slice(-4000); });
    this.gone = new Promise((r) => child.on('exit', (code) => { this.child = null; r(code); }));
    return { unit: spec.unit };
  }
  async kill(shiftId, ...rest) { this.child?.kill('SIGTERM'); await super.kill(shiftId, ...rest); }
}

/** The shift-host and everything under it. "Private" is what one more worker costs; RSS counts shared pages again. */
function tree(root) {
  const ps = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).trim().split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).map((m) => ({ pid: +m[1], ppid: +m[2], args: m[3] }));
  const all = []; const walk = (p) => { all.push(p); ps.filter((x) => x.ppid === p.pid).forEach(walk); };
  walk(ps.find((x) => x.pid === root));
  const mb = (p, ...keys) => { const s = readFileSync(`/proc/${p.pid}/smaps_rollup`, 'utf8'); return keys.reduce((a, k) => a + Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(s)[1]), 0) / 1024; };
  const sum = (...keys) => Math.round(all.reduce((a, p) => a + mb(p, ...keys), 0));
  return { processes: all.length, rss: sum('Rss'), pss: sum('Pss'), private: sum('Private_Dirty', 'Private_Clean'),
    hostPrivate: Math.round(mb(all[0], 'Private_Dirty', 'Private_Clean')), names: all.map((p) => (/shift-host/.test(p.args) ? 'shift-host' : /mcp-company/.test(p.args) ? 'mcp-company' : /claude/.test(p.args) ? 'claude' : p.args.slice(0, 40))) };
}

async function run(mcp, tools) {
  console.log(`\n== company tools answered by: ${mcp === 'host' ? 'shift-host' : 'the stdio server'}`);
  let launcher;
  const env = await makeEnv({ noStart: true, org: `${ORG_YAML}owner_language: he\n`, deps: { now: Date.now, launcher: { launch: (s) => launcher.launch(s), kill: (...a) => launcher.kill(...a) } } });
  const { hq, cfg } = env;
  launcher = new HostLauncher(cfg.stateDir);
  launcher.companyDir = cfg.companyDir;
  cfg.defaultCwd = join(env.dir, 'work'); mkdirSync(cfg.defaultCwd);   // its own: the session ids repeat between runs
  Object.assign(cfg.engine, { model: opt.model, effort: null, hostGuard: [PROJECT], hostMcp: mcp === 'host' ? [PROJECT] : [] });
  hq.ingest.ticketer = async (r) => `https://example.com/${r}/issues/1`;
  // Everything that reaches hq through its socket, with its answer.
  const seen = []; const handle = hq.ingest.handle.bind(hq.ingest);
  hq.ingest.handle = (req, res, readBody) => handle(req, res, async () => { const body = await readBody(); const e = { path: req.url, body }; seen.push(e); res.on('finish', () => { e.status = res.statusCode; }); return body; });
  const events = []; let shift;
  let socket;
  try {
    await hq.start({ listen: false, timers: false });
    socket = await startIngestSocket(hq.ingest, join(cfg.stateDir, 'hq.sock'));
    const log = () => { const f = join(cfg.stateDir, 'shifts', `${shift}.ndjson`); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)) : []; };
    const turn = async (text) => {
      const from = shift ? log().length : 0;
      const msg = hq.mailbox.tell({ from: 'yoav', to: LEAD, body: text, priority: 'next' });
      shift = (await until(() => hq.shifts.current(LEAD), 30_000, 'a shift')).id;
      await until(() => log().slice(from).some((f) => f.t === 'delivery' && f.msgId === msg.id && f.state === 'completed'), 240_000, () => `an answer to "${text.slice(0, 60)}": ${JSON.stringify(log().slice(-3))} ${launcher.err}`);
      events.splice(0, events.length, ...log().slice(from).filter((f) => f.t === 'event').map((f) => f.ev));
      const calls = events.filter((e) => e.kind === 'tool_use').map((e) => ({ name: e.name, result: events.find((r) => r.kind === 'tool_result' && r.toolUseId === e.toolUseId) }));
      calls.reply = events.findLast((e) => e.kind === 'result')?.text;
      return calls;
    };
    await turn('This is a test. Call mcp__company__status with state "working". Then reply DONE.');
    await turn('Reply with exactly: TWO');
    await sleep(5000);
    const cost = { mcp, ...tree(launcher.child.pid) };
    if (!tools) return cost;
    check(`${mcp === 'host' ? 'no ' : 'a '}company server process`, cost.names.includes('mcp-company') === (mcp !== 'host'), cost.names.join(', '));

    const row = (sql) => hq.store.db.prepare(sql).get();
    const args = {
      status: () => ({ state: 'working', note: 'בודק' }),
      tell: () => ({ to: 'yoav', body: 'בדיקה של הכלים', fyi: true }),
      remember: () => ({ scope: 'company', kind: 'fact', text: 'okapifact: הבדיקה רצה' }),
      recall: () => ({ queries: ['okapifact', 'בדיקה'] }),
      ask: () => ({ headline: 'לבחור צבע', question: 'איזה צבע לבחור?', options: ['כחול', 'ירוק'] }),
      withdraw_ask: () => ({ ask: row('SELECT id FROM asks ORDER BY rowid DESC LIMIT 1').id }),
      request_go: () => ({ headline: 'לאשר בדיקה', what: 'בדיקה בלבד', risk: 'low' }),
      withdraw_go: () => ({ ref: `inbox-${row("SELECT id FROM inbox WHERE kind = 'go' ORDER BY id DESC LIMIT 1").id}`, outcome: 'withdrawn', note: 'הבדיקה נגמרה' }),
      open_team: () => ({ name: 'משימת בדיקה', purpose: 'בדיקה של פתיחת צוות', project: PROJECT }),
      close_team: () => ({ team: String(row('SELECT id FROM tasks ORDER BY id DESC LIMIT 1').id), reason: 'הבדיקה נגמרה', force: true }),
      suspend_team: () => ({ team: String(row('SELECT id FROM tasks ORDER BY id DESC LIMIT 1').id), resume: true }),
      open_ticket: () => ({ repo: 'example/repo', title: 'A test ticket', body: 'Nothing to do' }),
      show: () => ({ title: 'דף בדיקה', html: '<!doctype html><title>x</title><p>שלום</p>' }),
      compose_home: () => ({ blocks: [] }),
      resources: () => ({}),
      reserve: () => ({ class: 'build', note: 'בדיקה', wait: 0 }),
      release: () => ({ lease: `lease-${row('SELECT id FROM leases ORDER BY id DESC LIMIT 1')?.id ?? 1}` }),
      request_access: () => ({ resource: 'kube:none', argv: ['get', 'pods'], why: 'בדיקה' }),
      handoff: () => ({ state: 'הבדיקה באמצע', next: ['להמשיך'] }),
    };
    check('the script calls every tool there is', TOOLS.every((t) => args[t.name]) && Object.keys(args).length === TOOLS.length, TOOLS.map((t) => t.name).filter((n) => !args[n]).join(','));
    const paths = { recall: '/v1/recall', resources: '/v1/resources', reserve: '/v1/lease', release: '/v1/lease', request_access: '/v1/access' };
    const callTool = async (name, label = name) => {
      const from = seen.length; let input;
      const isIt = (s) => (paths[name] ? s.path === paths[name] && (s.path !== '/v1/lease' || s.body.op === name) : s.body.op === name);
      try { input = args[name](); } catch (e) { check(label, false, e.message); return; }
      const calls = await turn(`This is a test of the company tools, in a sandbox where nothing is real. Call the tool mcp__company__${name} once, with exactly these arguments, even if you called it before, and do not retry if it is refused: ${JSON.stringify(input)}\nThen reply DONE.`);
      const r = calls.find((c) => c.name === `mcp__company__${name}`)?.result;
      const got = await until(() => seen.slice(from).find((s) => s.status && isIt(s)), 10_000, `hq to see ${name} (${r?.preview})`).catch((e) => ({ missing: e.message }));
      // hq refuses some of these for this worker (it may not compose the home screen): its answer is what is checked.
      const times = seen.slice(from).filter(isIt).length;
      check(label, r && times === calls.filter((c) => c.name === `mcp__company__${name}`).length && !got.missing && r.isError === (got.status >= 400), got.missing ? `${got.missing}; it said: ${calls.reply}` : `${times}x hq ${got.status}: ${r?.preview}`);
    };
    for (const name of Object.keys(args)) await callTool(name);

    const claude = log().findLast((f) => f.t === 'lifecycle' && f.state === 'starting').note.match(/claude pid (\d+)/)[1];
    process.kill(Number(claude), 'SIGKILL');
    await until(() => hq.shifts.get(shift).state === 'ended', 60_000, 'hq to see the crash');
    await hq.shifts.request(LEAD, { reason: 'resurrect' });
    check('after a crash the same session resumes', launcher.specs.length === 2 && launcher.specs[1].resume && launcher.specs[1].sessionId === launcher.specs[0].sessionId, launcher.specs.map((s) => `${s.shiftId} resume=${s.resume}`).join(', '));
    for (const name of ['tell', 'recall', 'open_team']) await callTool(name, `${name}, after a resume`);

    await new Promise((r) => { socket.closeAllConnections(); socket.close(r); });
    const offline = await turn('Call mcp__company__recall with exactly these arguments: {"queries":["okapifact"]}. Then call mcp__company__status with exactly these arguments: {"state":"offline-check"}. Then reply DONE.');
    check('hq away: recall answers from the files', /"partial":true|local fallback|לא זמין/.test(offline.find((c) => c.name.endsWith('recall'))?.result?.preview ?? ''), offline.find((c) => c.name.endsWith('recall'))?.result?.preview);
    socket = await startIngestSocket(hq.ingest, join(cfg.stateDir, 'hq.sock'));
    await until(() => seen.some((s) => s.body?.args?.state === 'offline-check' && s.status === 200), 60_000, 'the queued status').then(() => check('hq back: the queued op goes in', true), (e) => check('hq back: the queued op goes in', false, e.message));
    return cost;
  } finally {
    if (launcher.child) { launcher.child.kill('SIGTERM'); const code = await launcher.gone; if (tools) check('a clean stop', code === 0, `exit ${code}`); }
    socket?.close(); await launcher.closeAll(); await env.cleanup();
  }
}

console.log(`claude ${binaryVersion(resolveClaudeBin())}, ${opt.model}`);
const costs = [];
for (let i = 0; i < Number(opt.rounds); i++) for (const mcp of opt.mcp ? [opt.mcp] : ['stdio', 'host']) costs.push(await run(mcp, i === 0 && !opt['memory-only']));
console.log('\nOne idle worker after two turns, MB:');
console.table(costs.map(({ names, ...c }) => c));
process.exit(failed ? 1 : 0);
