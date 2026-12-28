// The company's server list and fault list: <home>/memory/company/servers/{servers,faults}.yaml.
// Read in one place for the hook's card (packages/hooks/src/server-card.ts) and hq's line on an approval request.
// All of it is information. A missing file, a broken file or a broken row counts as none of it: nothing here may stop
// a command or a request, so the readers never throw.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

export interface ServerNote { text: string; until: string; by: string | null }
export interface Server {
  name: string; ip: string | null; aliases: string[]; cluster: string | null; owner: string | null;
  /** one line, no numbers: what the server is for */
  role: string | null;
  map: string | null; runbook: string | null; retired: boolean;
  notes: ServerNote[];
}
export type Enforced = 'code' | 'alert' | 'review' | 'no' | 'unverified';
export const ENFORCED: readonly Enforced[] = ['code', 'alert', 'review', 'no', 'unverified'];
export interface Fault {
  id: string;
  /** YYYY-MM-DD */
  date: string;
  /** what happened, in the owner's words: it is shown on an approval request */
  what: string;
  root: string | null; rule: string | null; enforced: Enforced; enforcedBy: string | null;
  servers: string[]; cluster: string | null; components: string[];
  /** actions: a name from `actions:` at the top of the file, or a literal word */
  actions: string[];
  /** words that are enough alone, with no server and no component (a label, an alert's name) */
  signals: string[];
  /** who decided, when and in what words: the owner already answered this, so an `ask` about it goes back to the worker once */
  settled: string | null;
  link: string | null;
}
export interface ServersData { servers: Server[]; faults: Fault[]; problems: string[] }

export const serversDirOf = (home: string): string => join(home, 'memory', 'company', 'servers');

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ') : typeof v === 'number' ? String(v) : null);
const list = (v: unknown): string[] => (Array.isArray(v) ? v : v == null ? [] : [v]).map(str).filter((x): x is string => !!x);
const DAY = /^\d{4}-\d\d-\d\d$/;

export function parseServers(text: string): { servers: Server[]; problems: string[] } {
  const problems: string[] = [];
  let doc: Obj;
  try { doc = obj(parse(text)); } catch (e) { return { servers: [], problems: [`servers.yaml: ${(e as Error).message.split('\n')[0]}`] }; }
  const clusters = obj(doc.clusters);
  const servers = (Array.isArray(doc.servers) ? doc.servers : []).flatMap((x, i): Server[] => {
    const o = obj(x);
    const name = str(o.name);
    if (!name) { problems.push(`servers.yaml: server ${i + 1} has no name`); return []; }
    const cluster = str(o.cluster);
    if (cluster && !(cluster in clusters)) problems.push(`servers.yaml: ${name}: cluster "${cluster}" is not under clusters`);
    const c = obj(cluster ? clusters[cluster] : null);
    const notes = (Array.isArray(o.notes) ? o.notes : []).flatMap((n): ServerNote[] => {
      const m = obj(n); const t = str(m.text); const until = str(m.until);
      // A note with no end is how a list goes stale: it is not shown.
      if (!t || !until || !DAY.test(until)) { problems.push(`servers.yaml: ${name}: a note needs text and until (YYYY-MM-DD)`); return []; }
      return [{ text: t, until, by: str(m.by) }];
    });
    return [{ name, ip: str(o.ip), aliases: list(o.aliases), cluster, owner: str(o.owner) ?? str(c.owner), role: str(o.role),
      map: str(o.map) ?? str(c.map), runbook: str(o.runbook) ?? str(c.runbook), retired: str(o.state) === 'retired', notes }];
  });
  return { servers, problems };
}

export function parseFaults(text: string): { faults: Fault[]; problems: string[] } {
  const problems: string[] = [];
  let doc: Obj;
  try { doc = obj(parse(text)); } catch (e) { return { faults: [], problems: [`faults.yaml: ${(e as Error).message.split('\n')[0]}`] }; }
  const words = obj(doc.actions);
  const ids = new Set<string>();
  const faults = (Array.isArray(doc.faults) ? doc.faults : []).flatMap((x, i): Fault[] => {
    const o = obj(x);
    const date = str(o.date), what = str(o.what), id = str(o.id) ?? `${date}-${i + 1}`;
    if (!date || !DAY.test(date) || !what) { problems.push(`faults.yaml: row ${i + 1} (${id}) needs date (YYYY-MM-DD) and what`); return []; }
    if (ids.has(id)) { problems.push(`faults.yaml: ${id} is there twice`); return []; }
    ids.add(id);
    const enforced = str(o.enforced) as Enforced | null;
    if (!enforced || !ENFORCED.includes(enforced)) problems.push(`faults.yaml: ${id}: enforced is one of ${ENFORCED.join(', ')}`);
    return [{ id, date, what, root: str(o.root), rule: str(o.rule), enforced: enforced && ENFORCED.includes(enforced) ? enforced : 'unverified', enforcedBy: str(o.enforced_by),
      servers: list(o.servers), cluster: str(o.cluster), components: list(o.components),
      actions: list(o.actions).flatMap((a) => (a in words ? list(words[a]) : [a])), signals: list(o.signals), settled: str(o.settled), link: str(o.link) }];
  });
  return { faults, problems };
}

/** Both files of the company at `home`. What cannot be read is empty, with the reason in `problems`. */
export function readServersData(home: string): ServersData {
  const read = (f: string): string | null => { try { return readFileSync(join(serversDirOf(home), f), 'utf8'); } catch { return null; } };
  const st = read('servers.yaml'), ft = read('faults.yaml');
  const s = st === null ? { servers: [], problems: ['servers.yaml: cannot be read'] } : parseServers(st);
  const f = ft === null ? { faults: [], problems: ['faults.yaml: cannot be read'] } : parseFaults(ft);
  return { servers: s.servers, faults: f.faults, problems: [...s.problems, ...f.problems] };
}

/**
 * `word` is in `text`. A word with Hebrew in it matches inside another («העבר» in «להעברה»). A Latin one is bounded by
 * what is not a letter or a digit, so `web-1` is in `shop-web-1-0` and not in `web-12`, and `cordon` is not in `uncordon`.
 */
export function mentions(text: string, word: string): boolean {
  const t = text.toLowerCase(), w = word.toLowerCase();
  if (!w) return false;
  if (/[\u0590-\u05ff]/.test(w)) return t.includes(w);
  const alnum = (c: string | undefined): boolean => !!c && /[a-z0-9]/.test(c);
  for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) if (!alnum(t[i - 1]) && !alnum(t[i + w.length])) return true;
  return false;
}

export const mentionedServers = (text: string, servers: Server[]): Server[] =>
  servers.filter((s) => [s.name, s.ip, ...s.aliases].some((n) => !!n && mentions(text, n)));

/** A fault about this server by name, or about its whole cluster. */
export const isAbout = (f: Fault, s: Server): boolean => f.servers.includes(s.name) || (!!f.cluster && f.cluster === s.cluster);

/**
 * The faults a text is specifically about, best first: a signal, or two of the three: the place (a server or its
 * cluster), the component, the action. A server's name alone is not one, and neither is a component or an action alone.
 * A place that is only the cluster needs the action: a cluster's component is in most of what is said about it.
 */
export function specificFaults(text: string, data: ServersData): Fault[] {
  const servers = mentionedServers(text, data.servers);
  return data.faults.flatMap((f) => {
    const named = servers.filter((s) => f.servers.includes(s.name)).length;
    const place = named || (servers.some((s) => isAbout(f, s)) ? 1 : 0);
    const component = f.components.some((c) => mentions(text, c));
    const action = f.actions.some((a) => mentions(text, a));
    const signal = f.signals.some((x) => mentions(text, x));
    if (!signal && !(action && (place || component)) && !(named && component)) return [];
    return [{ f, score: place + (component ? 2 : 0) + (action ? 1 : 0) + (signal ? 2 : 0) }];
  }).sort((a, b) => b.score - a.score || b.f.date.localeCompare(a.f.date)).map((x) => x.f);
}

export const activeNotes = (s: Server, today: string): ServerNote[] => s.notes.filter((n) => n.until >= today);

/** 2026-12-04 → 04/12/2026 */
export const faultDay = (date: string): string => date.split('-').reverse().join('/');

const PAST_TITLE = '**מה קרה כאן בעבר**';
/** A card's body without its past (which opens it, up to an empty line): a notification has room for the request only. */
export const withoutPast = (body: string): string => (body.startsWith(PAST_TITLE) ? body.slice(body.indexOf('\n\n') + 1).trimStart() : body);

/** «מה קרה כאן בעבר»: what an approval request says about earlier faults with the same place, component or action; null when nothing matches. */
export function pastText(text: string, data: ServersData, max = 3): { text: string; faults: string[] } | null {
  const hits = specificFaults(text, data).slice(0, max);
  if (!hits.length) return null;
  const line = (f: Fault): string => {
    const end = (s: string) => (/[.?!:]$/.test(s) ? s : `${s}.`);
    return `- ${faultDay(f.date)}: ${end(f.what)}${f.rule ? ` הכלל מאז: ${end(f.rule)}` : ''}${f.link ? ` [פרטים](${f.link})` : ''}`;
  };
  return { text: [PAST_TITLE, ...hits.map(line)].join('\n'), faults: hits.map((f) => f.id) };
}
