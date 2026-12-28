// PreToolUse card: a command or a message that names one of the company's servers gets a few lines
// about it: what it is, notes in force and the faults that already happened there. Information only: it adds text to the
// tool call like heavy.ts, and has no way to refuse one. Reads local files only, never the network.
// One call does come back: an `ask` about what the owner already decided (a row with `settled`), once, before his card goes out
// (settledAsk). Sending it again passes.
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { activeNotes, faultDay, mentionedServers, specificFaults, type Fault, type Server, type ServersData } from '@company/shared';
import { lex } from './guard.ts';
import { sshCommand } from './heavy.ts';
import { mkdirp } from './spool.ts';

export const CARD_EVENT = 'PreToolUse.server-card';
/** An `ask` that came back because the owner already decided it: how often, and on which row. */
export const SETTLED_EVENT = 'PreToolUse.settled-ask';
/** Tools whose text may name a server. request_go is not here: hq answers it with the same faults (ingest.ts). */
export const CARD_TOOLS = ['mcp__company__tell', 'mcp__company__ask', 'mcp__company__open_team', 'mcp__company__request_access'] as const;

const MAX_LINES = 10;
/** More servers than this in one text is a list, not work on a server: only what matches it specifically is shown. */
const MANY_SERVERS = 3;
const MAX_SCRIPT = 256 * 1024;
const REMOTE = /(^|[^\w-])(ssh|scp|rsync|kubectl|k3s)(?![\w-])|cluster\.sh/;
const INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'source', '.', 'node', 'tsx', 'python', 'python3']);
const SCRIPT = /\.(sh|bash|py|[cm]?js|ts)$/;
const SEPARATORS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);

/** The local scripts a command runs: `./x.sh`, `bash x.sh`, `ssh host bash -s < x.sh`. */
export function localScripts(command: string, cwd0: string, home = homedir()): string[] {
  const out: string[] = [];
  let cwd = cwd0; let seg: string[] = [];
  const path = (w: string) => resolve(cwd, w === '~' ? home : w.startsWith('~/') ? join(home, w.slice(2)) : w);
  const flush = () => {
    if (seg[0] === 'cd' && seg[1]) cwd = path(seg[1]);
    else seg.forEach((w, i) => {
      if (INTERPRETERS.has(basename(w))) { const s = seg.slice(i + 1).find((a) => !a.startsWith('-')); if (s) out.push(path(s)); }
      else if (SCRIPT.test(w) && w.includes('/') && (i === 0 || /=|^(sudo|nohup|time|env|exec|--|\d+[smh]?)$/.test(seg[i - 1]!))) out.push(path(w));
    });
    seg = [];
  };
  const toks = lex(command);
  toks.forEach((t, i) => {
    if (t.op && SEPARATORS.has(t.op)) flush();
    else if (t.op === '<' && toks[i + 1]?.w && SCRIPT.test(toks[i + 1]!.w!)) out.push(path(toks[i + 1]!.w!));
    else if (t.w !== undefined) seg.push(t.w);
  });
  flush();
  return [...new Set(out)];
}

function readScript(file: string): string {
  try {
    if (!statSync(file).isFile()) return '';
    const buf = Buffer.alloc(Math.min(statSync(file).size, MAX_SCRIPT));
    const fd = openSync(file, 'r');
    try { readSync(fd, buf, 0, buf.length, 0); } finally { closeSync(fd); }
    // A comment tells the script's history, not what it does now.
    return buf.toString('utf8').split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).join('\n');
  } catch { return ''; }
}

/** A document written with a heredoc (`cat > pr.md <<'E'`) is not a command: its body is left out, unless a shell or ssh runs it. */
function withoutDocuments(command: string): string {
  const out: string[] = [];
  let end: { word: string; keep: boolean } | null = null;
  for (const l of command.split('\n')) {
    if (end) { if (l.trim() === end.word) end = null; else if (end.keep) out.push(l); continue; }
    out.push(l);
    const m = /<<-?\s*(['"]?)([\w.-]+)\1/.exec(l);
    if (m) end = { word: m[2]!, keep: /(^|[\s;|&/(])(ssh|bash|sh|zsh|kubectl)\s/.test(l) };
  }
  return out.join('\n');
}

/** What a command to the cluster may have around it: it reads or shapes text and does nothing to the machine it runs on. */
const PLAIN = new Set(['grep', 'egrep', 'head', 'tail', 'sort', 'uniq', 'wc', 'awk', 'sed', 'jq', 'cut', 'tr', 'column', 'echo', 'printf', 'cd', 'export', 'true', 'date', 'sleep', 'for', 'done', 'fi']);
/** Words before a command. */
const BEFORE = new Set(['sudo', 'env', 'time', 'k3s', 'do', 'then', 'else', 'if', 'while', '!']);

/** Only `kubectl` runs there: every part of `command` is one (`k3s kubectl` and `sudo` too), or shapes its output. */
function onlyKubectl(command: string): boolean {
  let found = false; let plain = true; let first = true;
  for (const t of lex(command)) {
    if (t.op && SEPARATORS.has(t.op)) { first = true; continue; }
    if (t.w === undefined || !first || /^\w+=/.test(t.w) || BEFORE.has(basename(t.w))) continue;
    const name = basename(t.w);
    first = false;
    if (name === 'kubectl') found = true; else if (!PLAIN.has(name)) plain = false;
  }
  return found && plain;
}

/** The machine an ssh goes to only to run `kubectl` is the way to the cluster, not what the command is about. Each ssh is looked at by itself. */
function withoutTransport(text: string): string {
  if (!/\bkubectl\b/.test(text)) return text;
  const body = /<<-?\s*['"]?[\w.-]+['"]?[^\n]*\n([\s\S]*)$/.exec(text)?.[1];
  let out = ''; let rest = text;
  const flush = (words: string[]) => {
    const i = words.findIndex((w) => basename(w) === 'ssh');
    const r = i >= 0 ? sshCommand(words.slice(i + 1)) : null;
    if (!r) return;
    // The host's place in the text: after this ssh, which comes after the one before it.
    const at = /\bssh\b/.exec(rest);
    const host = at ? rest.indexOf(r.host, at.index + 3) : -1;
    if (host < 0) return;
    const shell = /^(sudo\s+)?(ba|z)?sh(\s+-\S+)*$/.test(r.command.trim());
    out += rest.slice(0, host) + (onlyKubectl(shell && body ? body : r.command) ? ' ' : r.host);
    rest = rest.slice(host + r.host.length);
  };
  const walk = (command: string) => {
    let words: string[] = [];
    let redirect = false;
    for (const t of lex(command)) {
      if (t.op) { redirect = !SEPARATORS.has(t.op); if (!redirect) { flush(words); words = []; } continue; }
      for (const sub of t.subs ?? []) walk(sub);
      if (t.w !== undefined && !redirect) words.push(t.w); // a file or a heredoc's end word is not part of the command
      redirect = false;
    }
    flush(words);
  };
  walk(text);
  return out + rest;
}

/** What strings of the tool's input say. Who it goes to and what it answers are not what it is about. */
function strings(v: unknown, key = ''): string[] {
  if (['to', 'ref', 'files', 'urgency', 'request'].includes(key)) return [];
  if (typeof v === 'string') return [v];
  // An argv is one command: `delete`, `pod` is "delete pod".
  if (Array.isArray(v)) return v.every((x) => typeof x === 'string') ? [v.join(' ')] : v.flatMap((x) => strings(x, key));
  return v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => strings(x, k)) : [];
}

export interface CardInput { tool_name?: unknown; tool_input?: unknown; cwd?: unknown; agent_id?: unknown }

/** The text a card is looked up for, or null when the call is not about a server at all (most calls: nothing is read). */
export function cardText(p: CardInput, home = homedir()): string | null {
  if (p.tool_name === 'Bash') {
    const command = (p.tool_input as { command?: unknown } | undefined)?.command;
    if (typeof command !== 'string') return null;
    const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd();
    const parts = [withoutDocuments(command), ...localScripts(command, cwd, home).map(readScript)].filter((x) => REMOTE.test(x)).map(withoutTransport);
    // The arguments of a script are what it works on (`./move.sh web-1`).
    if (parts.length && !REMOTE.test(command)) parts.unshift(withoutDocuments(command));
    return parts.length ? parts.join('\n') : null;
  }
  if (!(CARD_TOOLS as readonly string[]).includes(String(p.tool_name))) return null;
  return strings(p.tool_input).join('\n') || null;
}

const digest = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
/** A row that was edited since is news again. */
const faultKey = (f: Fault): string => `${f.id}:${digest(f)}`;

/** What this shift (or one subagent of it) was already shown. */
interface Seen { servers: Record<string, string>; faults: string[]; asks?: string[] }
type SeenFile = Record<string, Seen>;
const seenPath = (shiftDir: string): string => join(shiftDir, 'server-cards.json');
const seenKey = (agent: unknown): string => (typeof agent === 'string' && agent ? agent : 'main');
function readSeen(shiftDir: string): SeenFile {
  try { const v = JSON.parse(readFileSync(seenPath(shiftDir), 'utf8')) as unknown; return v && typeof v === 'object' ? (v as SeenFile) : {}; } catch { return {}; }
}
function writeSeen(shiftDir: string, all: SeenFile): void {
  mkdirp(shiftDir);
  const tmp = `${seenPath(shiftDir)}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  renameSync(tmp, seenPath(shiftDir));
}
/** After a compaction the cards are gone from the conversation: the next mention shows them again. */
export function forgetCards(shiftDir: string, agent?: unknown): void {
  const all = readSeen(shiftDir);
  if (!(seenKey(agent) in all)) return;
  delete all[seenKey(agent)];
  writeSeen(shiftDir, all);
}

const ENFORCED_EN: Record<Fault['enforced'], string> = {
  code: 'enforced', alert: 'an alert only, nothing stops it', review: 'checked in review only', no: 'not enforced, up to you', unverified: 'enforcement not verified' };

export interface Card { text: string; servers: string[]; faults: string[]; notes: number }

/** The card for `text`, or null when there is nothing new to say. `seen` is updated with what the card shows. */
export function buildCard(text: string, data: ServersData, seen: Seen, today: string, file = 'memory/company/servers/faults.yaml'): Card | null {
  const named = mentionedServers(text, data.servers);
  const specific = specificFaults(text, data);
  const own = (s: Server) => data.faults.filter((f) => f.servers.includes(s.name));
  // The server's own lines, and so its card, are new again when a note or a fault of it changed.
  const hash = (s: Server) => digest([s.retired, activeNotes(s, today), own(s)]);
  const fresh = named.length > MANY_SERVERS ? [] : named.filter((s) => seen.servers[s.name] !== hash(s) && (s.retired || activeNotes(s, today).length > 0 || own(s).length > 0));
  const faults = [...new Set([...specific.filter((f) => !seen.faults.includes(faultKey(f))),
    ...fresh.flatMap(own).filter((f) => !seen.faults.includes(faultKey(f))).sort((a, b) => b.date.localeCompare(a.date))])];
  // Every fault of a server seen through other servers' cards, and no note: a header alone says nothing.
  const heads = fresh.filter((s) => s.retired || activeNotes(s, today).length > 0 || faults.some((f) => f.servers.includes(s.name)));
  for (const s of fresh) seen.servers[s.name] = hash(s);
  if (!heads.length && !faults.length) return null;

  const lines = ['Known about what this touches (information only, nothing was blocked):'];
  let notes = 0;
  for (const s of heads) {
    lines.push(`${s.name}${s.retired ? ' (RETIRED)' : ''}: ${[s.role, s.cluster && `cluster ${s.cluster}`, s.owner && `owner ${s.owner}`, s.map && `map ${s.map}`, s.runbook && `runbook ${s.runbook}`].filter(Boolean).join(' · ')}`);
    // Room for the faults too: with several servers, one note each and how many more there are.
    const all = activeNotes(s, today); const some = all.slice(0, heads.length > 1 ? 1 : 2);
    for (const n of some) { notes++; lines.push(`  note until ${faultDay(n.until)}${n.by ? ` (${n.by})` : ''}: ${n.text}${n === some.at(-1) && all.length > some.length ? ` (${all.length - some.length} more in servers.yaml)` : ''}`); }
  }
  const room = Math.max(1, MAX_LINES - lines.length - 1);
  const shown = faults.slice(0, room);
  for (const f of shown) {
    lines.push(`- ${faultDay(f.date)}${f.servers.length ? ` [${f.servers.join(', ')}]` : ''}: ${f.what}${f.rule ? ` | Rule since: ${f.rule} (${ENFORCED_EN[f.enforced]})` : ''}${f.link ? ` | ${f.link}` : ''}`);
    seen.faults.push(faultKey(f));
  }
  const more = faults.length - shown.length;
  lines.push(`${more ? `${more} more in ` : 'All of them: '}${file}. Weigh them before you change anything here or ask for an approval.`);
  return { text: lines.join('\n'), servers: heads.map((s) => s.name), faults: shown.map((f) => f.id), notes };
}

/** The whole step for one tool call: text → data → card, with what was shown kept for the shift. */
export function serverCard(p: CardInput, read: () => { data: ServersData; file: string } | null, shiftDir: string, now = new Date()): Card | null {
  const text = cardText(p);
  if (!text) return null;
  const src = read();
  if (!src || (!src.data.servers.length && !src.data.faults.length)) return null;
  const all = readSeen(shiftDir);
  const key = seenKey(p.agent_id);
  const seen: Seen = { ...all[key], servers: { ...all[key]?.servers }, faults: [...(all[key]?.faults ?? [])] };
  const card = buildCard(text, src.data, seen, now.toISOString().slice(0, 10), src.file);
  if (card) writeSeen(shiftDir, { ...all, [key]: seen });
  return card;
}

export interface SettledAsk { reason: string; faults: string[] }

/**
 * An `ask` that matches a settled row, the first time in this conversation: what goes back to the worker instead of a card
 * to the owner. It is kept as returned before it is returned, so when that cannot be written the question goes through.
 */
export function settledAsk(p: CardInput, read: () => { data: ServersData; file: string } | null, shiftDir: string): SettledAsk | null {
  if (p.tool_name !== 'mcp__company__ask') return null;
  const text = cardText(p);
  const src = text ? read() : null;
  if (!text || !src) return null;
  const all = readSeen(shiftDir);
  const key = seenKey(p.agent_id);
  const seen = all[key];
  const hits = specificFaults(text, src.data).filter((f) => f.settled && !seen?.asks?.includes(faultKey(f)));
  if (!hits.length) return null;
  const keys = hits.map(faultKey);
  writeSeen(shiftDir, { ...all, [key]: { servers: seen?.servers ?? {}, faults: [...new Set([...(seen?.faults ?? []), ...keys])], asks: [...(seen?.asks ?? []), ...keys] } });
  return { faults: hits.map((f) => f.id), reason: [
    'Your question was not sent yet: the owner already decided this.',
    ...hits.map((f) => `- ${f.rule ?? f.what} | ${f.settled}${f.link ? ` | ${f.link}` : ''}`),
    `(${src.file})`,
    'Act by that decision and do not ask again. If your question is about something else, send the same ask again and it goes out: this is a reminder, returned once.',
  ].join('\n') };
}
