#!/usr/bin/env node
// Spike probes, straight on ClaudeProcess. usage: node scripts/spike/probes.mjs hook|queue [--bin <claude>] [--queued 1|2] [--env K=V]
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { ClaudeProcess, buildSettings, resolveClaudeBin } from '../../packages/adapter/src/index.ts';

const { values: o, positionals: [what] } = parseArgs({ allowPositionals: true, options: { bin: { type: 'string' }, queued: { type: 'string', default: '1' }, env: { type: 'string' } } });
const bin = o.bin ?? resolveClaudeBin();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lab = join(homedir(), '.local/state/agent-company/lab', `probe-${randomUUID().slice(0, 8)}`), cwd = join(lab, 'ws');
mkdirSync(cwd, { recursive: true });
const settingsFile = join(lab, 'settings.json');
writeFileSync(settingsFile, JSON.stringify(buildSettings({ hookCommand: 'true', preToolUseInProcess: true })));
const [ek, ev] = (o.env ?? '').split('=');
const spec = { identity: 'probe', shift: 'probe', sessionId: randomUUID(), resume: false, cwd, settingsFile, stateRoot: lab, claudeBin: bin, model: 'haiku', ...(ek ? { env: { [ek]: ev } } : {}) };
function open(s, inproc) {
  const evs = [], ws = [];
  const p = new ClaudeProcess(s, { onEvent: (e) => { evs.push(e); for (const w of [...ws]) if (w.f(e)) { ws.splice(ws.indexOf(w), 1); w.r(e); } } }, undefined, inproc);
  return { p, evs, wait: (f, ms = 60_000) => Promise.race([new Promise((r) => ws.push({ f, r })), sleep(ms).then(() => null)]) };
}
if (what === 'hook') {
  for (const mode of ['ok', 'throw', 'hang']) {
    let t0 = 0;
    const s = open({ ...spec, sessionId: randomUUID() }, { mcp: {}, preToolUse: () => { t0 = Date.now(); return mode === 'ok' ? Promise.resolve({}) : mode === 'throw' ? Promise.reject(new Error('guard crashed')) : new Promise(() => {}); } });
    s.p.sendUser('Run the bash command `echo RAN-$((40+2))` once, then reply DONE. If it is blocked do not retry.');
    const tr = await s.wait((e) => e.kind === 'tool_result');
    console.log(`${bin.split('/').slice(-2).join('/')} hook ${mode}: ${/RAN-42/.test(tr?.preview ?? '') ? 'TOOL RAN' : 'blocked'} after ${Date.now() - t0}ms: ${tr?.preview?.slice(0, 120)}`);
    await s.p.stop(3000);
  }
} else {
  const a = open(spec);
  a.p.sendUser("Run in the foreground: python3 -c 'import time; time.sleep(30)' . Then reply FOXTROT.");
  await a.wait((e) => e.kind === 'tool_use');
  for (let i = 0; i < +o.queued; i++) a.p.sendUser(`Reply with the token GOLF${i}.`);
  await sleep(2000); a.p.killGroup('SIGKILL'); await a.p.waitExit();
  const b = open({ ...spec, resume: true });
  await sleep(25_000);
  const txt = () => b.evs.filter((e) => e.kind === 'text').map((e) => e.text).join(' | ');
  const alone = txt();
  b.p.sendUser('Reply with exactly: HOTEL'); await b.wait((e) => e.kind === 'result');
  console.log(`queue n=${o.queued} env=${o.env ?? '-'}: on resume "${alone}"; after a new message "${txt()}"`);
  await b.p.stop(3000);
}
rmSync(lab, { recursive: true, force: true });
