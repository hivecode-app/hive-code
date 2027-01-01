// error-catcher (22/10/2026): every error he would see, caught here and brought to him one at a time. He said «לבנות,
// אבל עם אישור שלי לכל תקלה», so nothing opens by itself: each new signature is one ask in "מחכה לך" with "לטפל" /
// "לא עכשיו", one line in his words (what, how many times, where). It happens again: the count on that same item goes
// up. "לטפל" opens a task in agent-company under the automation's owner (adi) with the brief: the signature, three
// examples and the events around the last one. "לא עכשיו" (or closing the card), his or the manager's, mutes it for
// MUTE_MS, never for good, and more than MUTE_WAKE while muted wakes it before that.
// The signature is the problem, not who hit it (task 1725, 09/11): the type, the area (accounts, messages, servers…)
// and the normalized message, never the worker or the message id. The same failure in five workers is one signature with
// a count per worker. A problem in accounts, messages or worktrees that comes up again goes to the area's owner too (owner_reviews in
// the charter: accounts tamar, messages lior, worktrees adi; another area the manager), with its
// history and "זו הפעם ה-N". His own message that was not delivered is never muted, and goes to the manager every time.
// The events read (store `events`, from a cursor): turn.error, message.undelivered, api.5xx, client.error (the app,
// POST /api/client-errors) open from one; hq's internal failures (loop.error and the like) only from INTERNAL_MIN in
// a WINDOW_MS. Known ones that are not bugs (a rate limit, a closed task) are counted only. A signature waits FIRST_WAIT_MS
// before it is asked, so a series arrives as one. More than STORM new signatures in a WINDOW_MS is one thing, not
// twenty: one message to the monitoring lead, nothing asked. The automation is `error-catcher` in org.yaml; off, the
// counting goes on and nothing is asked.
// Apart from the signatures, a model whose window the CLI takes for smaller than AUTO_COMPACT_WINDOW (task 3691): on
// 22/12/2026 the shifts moved to a model the CLI did not know, it assumed 200k, and every long conversation compacted early
// for a day until one turn failed. One message to the automation's owner per model and CLI version, not a shift.
import { createHash } from 'node:crypto';
import { AUTO_COMPACT_WINDOW, OWNER, type EngineEvent, type HqEvent, type TellRequest } from '@company/shared';
import type { Hq } from './hq.ts';
import { readCharter } from './workspace.ts';
import { hhmm } from './timezone.ts';

export const AUTOMATION = 'error-catcher';
/** The project its tasks open in. */
export const PROJECT = 'agent-company';
export const WINDOW_MS = 10 * 60_000;
export const FIRST_WAIT_MS = 2 * 60_000;
export const MUTE_MS = 7 * 24 * 3_600_000;
/** Muted and still happening: more than this before MUTE_MS is over wakes it. */
export const MUTE_WAKE = 10;
/** More new signatures than this in a WINDOW_MS: a storm. */
export const STORM = 20;
/** hq's own failures he doesn't see: this many in a WINDOW_MS before they count. */
export const INTERNAL_MIN = 2;
export const HANDLE = 'לטפל';
export const NOT_NOW = 'לא עכשיו';
const AROUND = 10;
const HISTORY = 20;
const EXAMPLES = 3;

/** The errors he sees: one is enough. */
const SHOWN = new Set(['turn.error', 'message.undelivered', 'api.5xx', 'client.error']);
/** hq's own failures: only from INTERNAL_MIN in a window. */
const INTERNAL = new Set(['loop.error', 'shift.launch_failed', 'shift.restore_failed', 'scheduler.start_failed',
  'watchdog.resurrect_failed', 'task.worktree_close_failed', 'task.worktree_missing', 'task.tmp_remove_failed', 'push.failed']);
export const WATCHED = [...SHOWN, ...INTERNAL];

/** Known and not a bug of ours: counted, never asked. */
const KNOWN: { type?: string; re: RegExp }[] = [
  { re: /rate.?limit|\b429\b|overloaded|\b529\b|credit balance/i },
  { re: /interrupted|aborted by user|request was aborted/i },
  { type: 'message.undelivered', re: /המשימה כבר נסגרה/ },
  // The app's dictationNoConnection (app_he.arb, app_en.arb): the phone's request got no answer from hq at all. Every time
  // it was looked into hq and dictate-server were up; the recording waits on the phone with "לנסות שוב".
  // A failure of the service itself does get an answer from hq (dictate.ts, 502 and 503), has other words, and is asked.
  { type: 'client.error', re: /אין חיבור לשירות ההכתבה|^No connection to the dictation service\b/ },
];

/** One error, out of an event. from: the sender of a message that was not delivered. */
export interface Caught { type: string; component: string; message: string; identity: string | null; from?: string | null }

/** Where the problem is. Its owner gets it when it comes back (RISING). */
export type Area = 'accounts' | 'messages' | 'servers' | 'shifts' | 'worktrees' | 'app' | 'hq' | 'push';
export const AREAS: Record<Area, string> = { accounts: 'חשבונות', messages: 'הודעות', servers: 'שרתים', shifts: 'משמרות',
  worktrees: 'worktrees', app: 'אפליקציה', hq: 'hq', push: 'התראות' };
/** A problem here that comes back goes to the area's owner, with its history. */
export const RISING: ReadonlySet<Area> = new Set(['accounts', 'messages', 'worktrees']);
/** The area of an owner in the charter's `owner_reviews` (task 1724), by its invariants page. An area without one: the manager. */
export const OWNER_DOCS: Partial<Record<string, Area>> = { 'docs/invariants/accounts.md': 'accounts', 'docs/invariants/delivery.md': 'messages',
  'docs/invariants/worktrees.md': 'worktrees' };
const ACCOUNTS_RE = /hit your (?:[a-z0-9-]+ )?limit|usage limit|limit reached|rate.?limit|quota|credit balance|oauth|authenticat|subscription access|\b401\b|unauthori[sz]ed/i;
const SERVERS_RE = /\bssh\b|timed out|connection refused|host socket|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|disk is full|no space left/i;

export function area(c: Pick<Caught, 'type' | 'message'>): Area {
  // A message that failed because its worker's worktree is gone is a worktrees problem, not a delivery one (task 1730).
  if (/\bworktree_missing\b/.test(c.message)) return 'worktrees';
  switch (c.type) {
    case 'client.error': return 'app';
    case 'api.5xx': return 'hq';
    case 'push.failed': return 'push';
    case 'message.undelivered': return 'messages';
  }
  if (ACCOUNTS_RE.test(c.message)) return 'accounts';
  if (SERVERS_RE.test(c.message)) return 'servers';
  if (c.type === 'task.worktree_close_failed' || c.type === 'task.tmp_remove_failed' || /worktree/i.test(c.message)) return 'worktrees';
  return c.type === 'loop.error' ? 'hq' : 'shifts';
}

/** His message to a worker that was not delivered: never muted, the manager hears of it every time. */
export const fromOwner = (c: Pick<Caught, 'type' | 'from'>): boolean => c.type === 'message.undelivered' && c.from === OWNER;

const s = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

export function caught(e: Pick<HqEvent, 'type' | 'identity' | 'data'>): Caught | null {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const id = e.identity ?? null;
  switch (e.type) {
    case 'turn.error': return { type: e.type, component: s(d.identity) || s(id), message: s(d.text) || s(d.subtype), identity: id };
    case 'message.undelivered': return { type: e.type, component: s(d.to) || s(id), message: s(d.why), identity: id, from: s(d.from) || null };
    case 'api.5xx': return { type: e.type, component: `${s(d.method)} ${s(d.route)}`, message: s(d.error), identity: null };
    case 'client.error': return { type: e.type, component: s(d.screen), message: s(d.message), identity: null };
    case 'loop.error':
      // Its own failures are not watched: an error here must not feed itself.
      if (d.loop === AUTOMATION) return null;
      return { type: e.type, component: s(d.loop), message: s(d.error), identity: id };
    case 'push.failed': return { type: e.type, component: 'push', message: JSON.stringify(d.errors ?? '').slice(0, 300), identity: id };
    default:
      if (!INTERNAL.has(e.type)) return null;
      return { type: e.type, component: s(id), message: s(d.error) || s(d.why), identity: id };
  }
}

/** The same error with other ids, numbers, paths and times reads the same. */
export function normalize(msg: string): string {
  return msg
    .replace(/[\u200B-\u200F\u2060\u202A-\u202E]/g, '')
    .replace(/\bresets\b[^·|\n]*/gi, 'resets <when>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?\b/g, '<time>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/[\w.-]+:[a-z0-9]{6,}-[0-9a-z]{6,}(-[\w-]+)?/gi, '<msg>')
    .replace(/(^|[\s('"`=])(~|\.{0,2})\/[^\s'"`)]+/g, '$1<path>')
    .replace(/\bt\d+\b/g, 't#')
    .replace(/-t\d+(-\d+)?\b/g, '-t#')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/#[0-9a-f]{4,}\b/gi, '#<hex>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** A route with its ids taken out: /api/inbox/12/ack → /api/inbox/:id/ack. */
export function normalizePath(path: string): string {
  return (path.split('?')[0] ?? '').split('/').map((p) => (/\d/.test(p) && p.length > 0 ? ':id' : p)).join('/');
}

/** The types whose component is a place (a route, a screen, a loop), not a worker: it stays in the signature. */
const PLACE = new Set(['api.5xx', 'client.error', 'loop.error']);

/** The problem: its type, area and message. A worker or a message id is not in it; a route, a screen or a loop is. */
export function signature(c: Pick<Caught, 'type' | 'component' | 'message' | 'from'>): string {
  // A route comes without its ids (normalizePath); normalize() would take it for a path and make every route one.
  const place = PLACE.has(c.type) ? c.component.replace(/\d+/g, '#').trim() : '';
  return createHash('sha1').update(`2|${c.type}|${area(c)}|${place}|${normalize(c.message)}|${fromOwner(c) ? OWNER : ''}`).digest('hex');
}

/** An account's limit (accounts invariant 8): known only when no other account has room. With one that has, the shift
 *  should have moved to it: a loop, not a limit, and it goes to the area's owner. */
const LIMIT_RE = /usage limit|limit reached|hit your (?:[a-z0-9-]+ )?limit\b/i;

/** roomElsewhere: another Claude account has room now (ErrorWatch.roomElsewhere). */
export function known(c: Pick<Caught, 'type' | 'message'>, roomElsewhere = false): boolean {
  if (LIMIT_RE.test(c.message)) return !roomElsewhere;
  return KNOWN.some((k) => (!k.type || k.type === c.type) && k.re.test(c.message));
}

type State = 'idle' | 'pending' | 'asked' | 'handling' | 'done' | 'muted' | 'known';
export interface SigRow {
  sig: string; type: string; component: string; message: string; state: State; count: number; cycle_count: number;
  first_seen: number; last_seen: number; cycle_start: number; pending_since: number | null; window_start: number; window_count: number;
  ask_id: string | null; shown_count: number; task_id: number | null; muted_until: number | null; returned: number;
  examples: string; identity: string | null; answer: string | null;
  area: string; identities: string; rounds: number; history: string; muted_at: number | null; muted_by: string | null;
  muted_count: number; from_owner: number; heard: number;
}
interface Example { seq: number; ts: number; identity: string | null; data: unknown }
/** A round that ended: when, how many it counted, how (muted / not_now / closed / storm / off / handling), by whom. */
export interface Round { at: number; count: number; end: string; by: string | null; task?: number }

const CURSOR = 'error_watch.seq';
const REGROUPED = 'error_watch.regrouped';
const STORM_AT = 'error_watch.storm_at';
const SMALL_WINDOW = (model: string, version: string) => `error_watch.small_window.${model}|${version}`;

export class ErrorWatch {
  private hq: Hq;
  /** Told after the write that found them (collect runs in a transaction). */
  private owed: (TellRequest & { kind: 'system'; priority: 'next' })[] = [];
  constructor(hq: Hq) {
    this.hq = hq;
    // His answer acts at once, not on the next sweep.
    hq.store.onEvent((e) => {
      // After the write that told it (closing a card resolves the item before it cancels the ask).
      if (e.type === 'engine.result') queueMicrotask(() => hq.store.bg(this.window(e), 'error-watch.window'));
      if ((e.type === 'ask.answered' || e.type === 'inbox.resolved') && this.ours(e)) queueMicrotask(() => hq.store.bg(this.answers(), 'error-watch.answers'));
    });
  }

  private get db() { return this.hq.store.db; }
  private get now() { return this.hq.store.now(); }

  private ours(e: HqEvent): boolean {
    const d = e.data as { id?: unknown } | null;
    if (e.type === 'ask.answered') return typeof d?.id === 'string' && d.id.startsWith('err-');
    return !!this.db.prepare(`SELECT 1 FROM inbox WHERE id = ? AND kind = 'ask' AND ref LIKE 'err-%'`).get(Number(d?.id));
  }

  /** The identity whose org.yaml automations hold `error-catcher`; null = no such automation. */
  owner(): string | null {
    const r = this.db.prepare(`SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1`).get(`%/${AUTOMATION}`) as { key: string } | undefined;
    return r ? r.key.slice(0, -(AUTOMATION.length + 1)) : null;
  }

  enabled(): boolean {
    const o = this.owner();
    return !!o && this.hq.store.toggle(`${o}/${AUTOMATION}`);
  }

  /** A turn ended: the window the CLI has for the shift's model, against the one hq sets. */
  async window(e: HqEvent): Promise<void> {
    const { shift, ev } = e.data as { shift: string; ev: EngineEvent & { kind: 'result' } };
    // Without a model the window may be another's (a host from before task 3691). Codex has windows of its own.
    if (!e.identity || !ev.model?.startsWith('claude-') || ev.contextWindow == null || ev.contextWindow >= AUTO_COMPACT_WINDOW) return;
    // Still on the model from before a switch: it goes at its next start. (An alias in the config is not comparable.)
    const set = this.hq.shifts.engineFor(e.identity).model;
    // Since 2.1.357 the CLI reports a model without the `[1m]` it was started with.
    const bare = (m: string) => m.replace(/\[1m\]$/, '');
    if (set?.startsWith('claude-') && bare(set) !== bare(ev.model)) return;
    const to = this.owner();
    if (!to || !this.enabled()) return;
    const init = this.db.prepare(`SELECT json_extract(data, '$.ev.version') v FROM events WHERE identity = ? AND type = 'engine.init' ORDER BY seq DESC LIMIT 1`)
      .get(e.identity) as { v: string | null } | undefined;
    const version = init?.v ?? '?';
    const key = SMALL_WINDOW(ev.model, version);
    if (this.hq.store.getMeta(key)) return;
    const n = (x: number) => x.toLocaleString('en-US');
    const fix = (set?.startsWith('claude-') ? set : ev.model).endsWith('[1m]') ? 'השם כבר עם `[1m]`, אז לבדוק אם החשבון מקבל חלון כזה, או'
      : 'להוסיף `[1m]` לשם ב-`engine` (`hq.config.json`), או';
    this.hq.mailbox.tell({ msg_id: `error-small-window-${ev.model}-${version}`.replace(/[^\w.-]/g, '-'), from: 'hq', to, kind: 'system', priority: 'next',
      body: `חלון קטן מהצפוי: ה-CLI ‏${version} מריץ את \`${ev.model}\` עם חלון של ${n(ev.contextWindow)} טוקנים, מתחת ל-${n(AUTO_COMPACT_WINDOW)} שהגדרנו (\`AUTO_COMPACT_WINDOW\`). `
        + `שיחות ארוכות נדחסות מוקדם מדי, ותור ארוך יכול להיעצר עם "Autocompact is thrashing". `
        + `כנראה ה-CLI לא מכיר את המודל: ${fix} לשדרג את ה-CLI. `
        + `נמצא במשמרת \`${shift}\`. זו ההודעה היחידה על המודל והגרסה האלה.` });
    this.hq.store.setMeta(key, String(this.now));
    this.hq.store.emit('error.small_window', e.identity, { shift, model: ev.model, version, window: ev.contextWindow, to });
  }

  get(sig: string): SigRow | undefined {
    return this.db.prepare('SELECT * FROM error_signatures WHERE sig = ?').get(sig) as SigRow | undefined;
  }

  async sweep(): Promise<void> {
    this.regroup();
    this.collect();
    await this.answers();
    this.closed();
    this.ask();
    this.recount();
  }

  /** The new events since the cursor, into their signatures. The first run starts from now: history is not news. */
  collect(): void {
    const max = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) m FROM events').get() as { m: number }).m;
    const at = this.hq.store.getMeta(CURSOR);
    if (at == null) { this.hq.store.setMeta(CURSOR, String(max)); return; }
    let cursor = Number(at);
    const marks = WATCHED.map(() => '?').join(',');
    for (;;) {
      const rows = this.db.prepare(`SELECT seq, ts, type, identity, data FROM events WHERE seq > ? AND type IN (${marks}) ORDER BY seq LIMIT 500`)
        .all(cursor, ...WATCHED) as { seq: number; ts: number; type: string; identity: string | null; data: string }[];
      if (!rows.length) break;
      this.db.transaction(() => {
        for (const r of rows) {
          let data: unknown = null;
          try { data = JSON.parse(r.data); } catch { /* kept as null */ }
          const c = caught({ type: r.type, identity: r.identity, data });
          if (c) this.seen(c, { seq: r.seq, ts: r.ts, identity: r.identity, data });
          cursor = r.seq;
        }
        this.hq.store.setMeta(CURSOR, String(cursor));
      })();
    }
    if (cursor < max) this.hq.store.setMeta(CURSOR, String(max));
    this.flush();
  }

  private flush(): void {
    const owed = this.owed;
    this.owed = [];
    for (const t of owed) this.hq.mailbox.tell(t);
  }

  /** One occurrence. */
  seen(c: Caught, ex: Example): void {
    const sig = signature(c);
    const r = this.get(sig);
    const own = fromOwner(c);
    const isKnown = known(c, LIMIT_RE.test(c.message) && this.roomElsewhere(c.identity ?? c.component)) && !own;
    const who = c.identity ?? (c.type === 'turn.error' || c.type === 'message.undelivered' ? c.component : '');
    const ids = JSON.parse(r?.identities ?? '{}') as Record<string, number>;
    if (who) ids[who] = (ids[who] ?? 0) + 1;
    if (own && this.enabled()) this.ownerUndelivered(c, ex, (r?.count ?? 0) + 1);
    if (!r) {
      const pending = !isKnown && threshold(c.type) <= 1;
      this.db.prepare(`INSERT INTO error_signatures (sig, type, component, message, state, count, cycle_count, first_seen, last_seen,
        cycle_start, pending_since, window_start, window_count, examples, identity, area, identities, from_owner)
        VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
        .run(sig, c.type, c.component, c.message.slice(0, 1000), isKnown ? 'known' : pending ? 'pending' : 'idle', ex.ts, ex.ts, ex.ts,
          pending ? ex.ts : null, ex.ts, JSON.stringify([ex]), c.identity, area(c), JSON.stringify(ids), own ? 1 : 0);
      this.hq.store.emit('error.caught', c.identity, { sig, type: c.type, component: c.component, area: area(c), known: isKnown, new: true });
      return;
    }
    const inWindow = ex.ts - r.window_start < WINDOW_MS;
    const windowStart = inWindow ? r.window_start : ex.ts;
    const windowCount = inWindow ? r.window_count + 1 : 1;
    const examples = (JSON.parse(r.examples) as Example[]);
    // The first ones, and always the latest: the events around it go into the brief.
    const next = examples.length < EXAMPLES ? [...examples, ex] : [...examples.slice(0, EXAMPLES - 1), ex];
    let state = r.state;
    let cycle = r.cycle_count + 1;
    let pendingSince = r.pending_since;
    let cycleStart = r.cycle_start;
    let returned = r.returned;
    // Known now (every account full): counted, but it does not wake a mute.
    let mutedCount = state === 'muted' && !isKnown ? r.muted_count + 1 : r.muted_count;
    // Quiet until now (new under the threshold, muted and over, its task done): enough in the window starts a new round,
    // counted from the window. Below it, it stays as it was. Muted and not over, but more than MUTE_WAKE since: it wakes,
    // counted from the mute.
    // Known, and now it is not (a limit while another account has room): quiet too. Known now: counted, no round.
    const quiet = state === 'idle' || (state === 'muted' && (r.muted_until ?? 0) <= ex.ts) || state === 'done' || state === 'known';
    const woke = state === 'muted' && !quiet && mutedCount > MUTE_WAKE;
    if (!isKnown && ((quiet && windowCount >= threshold(r.type)) || woke)) {
      if (state !== 'idle') {
        cycle = woke ? mutedCount : windowCount;
        cycleStart = woke ? (r.muted_at ?? windowStart) : windowStart;
        returned = state === 'done' ? 1 : 0;
      }
      state = 'pending';
      pendingSince = ex.ts;
      mutedCount = 0;
    }
    this.db.prepare(`UPDATE error_signatures SET count = count + 1, cycle_count = ?, last_seen = ?, window_start = ?, window_count = ?,
      examples = ?, state = ?, pending_since = ?, cycle_start = ?, returned = ?, muted_count = ?, identities = ? WHERE sig = ?`)
      .run(cycle, ex.ts, windowStart, windowCount, JSON.stringify(next), state, pendingSince, cycleStart, returned, mutedCount,
        JSON.stringify(ids), sig);
    this.hq.store.emit('error.caught', c.identity, { sig, type: c.type, component: c.component, area: r.area, known: isKnown, new: false,
      ...(woke ? { woke: true } : {}) });
  }

  /** Another Claude account has room: not the one the worker's last shift ran on (its read may lag behind the limit it hit).
   *  A Codex worker never moves to Claude (shifts.ts): its limit is known, whatever Claude has. */
  private roomElsewhere(identity: string): boolean {
    const a = this.hq.accounts;
    const hit = identity ? (this.db.prepare('SELECT account FROM shifts WHERE identity = ? ORDER BY started_at DESC LIMIT 1').get(identity) as { account: string | null } | undefined)?.account : null;
    if (hit === 'codex' || this.hq.cfg.codexLean) return false;
    return a.capacity().some((r) => r.name !== hit && !a.full(r));
  }

  /** His message that was not delivered: to the manager, every time, never muted. */
  private ownerUndelivered(c: Caught, ex: Example, n: number): void {
    const d = (ex.data ?? {}) as { id?: unknown };
    const owner = this.hq.mailbox.names.owner.name;
    this.owed.push({ msg_id: `error-owner-undelivered-${ex.seq}`, from: 'hq', to: this.hq.cfg.managerId, kind: 'system', priority: 'next',
      body: `הודעה של ${owner} ל${this.label(c.component)} לא נמסרה${c.message ? `: «${clip(c.message, 160)}»` : ''}. `
        + `${n === 1 ? 'זו הפעם הראשונה' : `זו הפעם ה-${n}`} שהודעה שלו לא נמסרה מהסיבה הזו. `
        + `צריך לוודא שהיא הגיעה למי שצריך (ההודעה \`${typeof d.id === 'string' ? d.id : '?'}\`). את זה לא משתיקים.` });
  }

  /** Pending past the first wait: asked, one at a time, or (a storm) all at once to the monitoring lead. */
  private ask(): void {
    const now = this.now;
    const ready = this.db.prepare(`SELECT * FROM error_signatures WHERE state = 'pending' AND pending_since <= ? ORDER BY pending_since`)
      .all(now - FIRST_WAIT_MS) as SigRow[];
    if (!ready.length) return;
    if (!this.enabled()) {
      // Off: counted, never asked. The next one after it is switched back on starts a round (not a round of its own).
      this.db.prepare(`UPDATE error_signatures SET state = 'muted', muted_until = ?, muted_by = 'off' WHERE state = 'pending' AND pending_since <= ?`).run(now, now - FIRST_WAIT_MS);
      return;
    }
    // A storm already called in this window takes what comes after it too. The count includes what a storm muted.
    const stormed = now - Number(this.hq.store.getMeta(STORM_AT) ?? 0) < WINDOW_MS;
    const fresh = (this.db.prepare(`SELECT COUNT(*) n FROM error_signatures WHERE pending_since >= ? AND state NOT IN ('idle','known')`)
      .get(now - WINDOW_MS) as { n: number }).n;
    const storming = stormed || fresh > STORM;
    if (storming) this.storm(now);
    for (const r of ready) {
      // His message that was not delivered is asked in a storm too.
      if (storming && !r.from_owner) continue;
      const id = `err-${r.sig.slice(0, 10)}-${now}`;
      // The Nth time someone hears of it: the rounds that reached someone before (counted apart from the history, which
      // keeps only the last HISTORY), and this one.
      this.db.prepare(`UPDATE error_signatures SET state = 'asked', ask_id = ?, shown_count = cycle_count, answer = NULL, rounds = heard + 1 WHERE sig = ?`)
        .run(id, r.sig);
      const row = this.get(r.sig)!;
      // The card (design review, #207): the title carries how many times and since when, the headline what and where;
      // the error's own words are in the details.
      this.hq.mailbox.ask({ msg_id: id, from: 'hq', title: this.title(row), question: this.line(row), headline: clip(what(row, this.label, false), 80),
        options: [HANDLE, NOT_NOW], blocking: false, urgency: 'normal' });
      this.hq.store.emit('error.asked', r.identity, { sig: r.sig, ask: id, count: row.cycle_count, round: row.rounds });
      // His message that was not delivered already reached the manager, each time (ownerUndelivered).
      // An account's limit asked at all is a loop (another account had room): the owner hears from the first time.
      if ((row.rounds > 1 || LIMIT_RE.test(row.message)) && RISING.has(row.area as Area) && !row.from_owner) this.toOwner(row);
    }
  }

  /** The owner of the area: its `owner_reviews` in the charter of agent-company (accounts: tamar, messages: lior), read
   *  each time so a change in the charter holds at once. An area without one: the manager. */
  areaOwner(a: string): string {
    const o = readCharter(this.hq.cfg.companyDir, PROJECT)?.ownerReviews.find((x) => x.doc && OWNER_DOCS[x.doc] === a);
    return o?.reviewer ?? this.hq.cfg.managerId;
  }

  /** It came back in accounts, messages or worktrees, or an account's limit hit while another had room: to the area's owner, with
   *  the count and the history, and "זו הפעם ה-N". */
  private toOwner(r: SigRow): void {
    const tz = this.hq.timeZone();
    const to = this.areaOwner(r.area);
    const rounds = (JSON.parse(r.history) as Round[]).filter(wasHeard).slice(-5);
    const ends: Record<string, string> = { not_now: 'הושתקה ("לא עכשיו")', closed: 'הושתקה (הכרטיס נסגר)', storm: 'הושתקה בסערה',
      handling: 'נפתחה משימה', muted: 'הושתקה', done: 'טופלה' };
    const by = (x: Round) => (x.by ? ` · ${x.by === 'manager' ? this.label(this.hq.cfg.managerId) : x.by === 'owner' ? this.hq.mailbox.names.owner.name : x.by}` : '');
    const body = [
      LIMIT_RE.test(r.message)
        ? `${AREAS[r.area as Area] ?? r.area}: משמרת נתקעה על מגבלה של חשבון בזמן שבחשבון אחר יש מכסה. זו לולאה ולא מגבלה. ${r.rounds > 1 ? `זו הפעם ה-${r.rounds}.` : 'זו הפעם הראשונה.'}`
        : `${AREAS[r.area as Area] ?? r.area}: תקלה שחוזרת. זו הפעם ה-${r.rounds}.`,
      `${what(r, this.label)}.`,
      `- בסך הכול ${times(r.count)}, מ-${day(r.first_seen, tz)} עד ${day(r.last_seen, tz)}${whoCount(r, this.label)}`,
      `- הפעם: ${times(r.cycle_count)} מ-${day(r.cycle_start, tz)}`,
      ...(rounds.length ? ['- הפעמים הקודמות:', ...rounds.map((x) => `  - ${day(x.at, tz)}: ${times(x.count)}, ${ends[x.end] ?? x.end}${x.task ? ` (משימה ${x.task})` : ''}${by(x)}`)] : []),
      `הכרטיס אצל ${this.hq.mailbox.names.owner.name} ב"מחכה לך". החתימה \`${r.sig.slice(0, 12)}\` בטבלה \`error_signatures\`.`,
    ].join('\n');
    this.hq.mailbox.tell({ msg_id: `error-recur-${r.sig.slice(0, 10)}-${this.now}`, from: 'hq', to, kind: 'system', priority: 'next', body });
    this.hq.store.emit('error.risen', null, { sig: r.sig, area: r.area, to, round: r.rounds });
  }

  /** More than STORM new signatures in a window: one message to the monitoring lead, nothing asked. */
  private storm(now: number): void {
    // A storm that built up slowly: what was asked in its window and he hasn't answered is taken back, into the one message.
    // His message that was not delivered stays out of it: asked on its own, never muted.
    const rows = this.db.prepare(`SELECT s.* FROM error_signatures s LEFT JOIN asks a ON a.id = s.ask_id WHERE s.from_owner = 0 AND (s.state = 'pending'
      OR (s.state = 'asked' AND s.pending_since >= ? AND a.state IN ('open','escalated'))) ORDER BY s.cycle_count DESC`).all(now - WINDOW_MS) as SigRow[];
    for (const r of rows) {
      // Muted first: the card closing below must not read as his "לא עכשיו".
      this.setMuted(r, now + WINDOW_MS, 'storm', null);
      if (r.state !== 'asked' || !r.ask_id) continue;
      this.db.prepare(`UPDATE asks SET state = 'cancelled', answered_at = ? WHERE id = ? AND state IN ('open','escalated')`).run(now, r.ask_id);
      this.hq.inbox.resolveByRef('ask', r.ask_id, 'dismissed');
    }
    const last = Number(this.hq.store.getMeta(STORM_AT) ?? 0);
    if (now - last < WINDOW_MS) return;
    this.hq.store.setMeta(STORM_AT, String(now));
    const to = this.hq.cfg.monitoringLeadId || this.hq.cfg.managerId;
    const top = rows.slice(0, 5).map((r) => `- ${clip(what(r, this.label), 140)} (${r.cycle_count})`).join('\n');
    this.hq.mailbox.tell({ msg_id: `error-storm-${now}`, from: 'hq', to, kind: 'system', priority: 'next',
      body: `הרבה תקלות יחד: ${rows.length} חתימות שגיאה חדשות ב-${WINDOW_MS / 60_000} הדקות האחרונות, כנראה משהו גדול נפל. `
        + `${this.hq.mailbox.names.owner.name} לא נשאל עליהן אחת-אחת. הבולטות:\n${top}\n`
        + 'ה-events המלאים ב-`GET /api/events` (type `error.caught`) ובטבלה `error_signatures`.' });
    this.hq.store.emit('error.storm', null, { count: rows.length, to });
  }

  /** His answers: "לטפל" opens the task, "לא עכשיו" or closing the card mutes it for MUTE_MS. */
  async answers(): Promise<void> {
    const rows = this.db.prepare(`SELECT s.*, a.state ask_state, a.answer ask_answer, a.answered_by ask_by FROM error_signatures s JOIN asks a ON a.id = s.ask_id
      WHERE s.state = 'asked' AND a.state IN ('answered','cancelled')`).all() as (SigRow & { ask_state: string; ask_answer: string | null; ask_by: string | null })[];
    for (const r of rows) {
      const answer = (r.ask_answer ?? '').trim();
      // Only "לטפל" (or his words that say so) opens a task. "לא עכשיו", "אל תטפל", "סיימתי" on the card, "תתעלם", closing it: muted.
      if (r.ask_state === 'cancelled' || !wantsHandling(answer)) { this.mute(r.sig, r.ask_state === 'cancelled' ? 'closed' : 'not_now', r.ask_by); continue; }
      this.handle(r, answer === HANDLE ? '' : answer, r.ask_by);
    }
  }

  /** "לא עכשיו", his or the manager's: muted for MUTE_MS, never for good. His message that was not delivered: not at all. */
  mute(sig: string, why: string, by: string | null = null): void {
    const r = this.get(sig);
    if (!r) return;
    const until = r.from_owner ? this.now : this.now + MUTE_MS;
    this.setMuted(r, until, why, by);
    this.hq.store.emit('error.muted', null, { sig, until, why, by });
  }

  /** The round ends muted until `until`: into its history, and counted from here. */
  private setMuted(r: SigRow, until: number, why: string, by: string | null): void {
    const x: Round = { at: this.now, count: r.cycle_count, end: why, by };
    this.db.prepare(`UPDATE error_signatures SET state = 'muted', muted_until = ?, muted_at = ?, muted_by = ?, muted_count = 0, ask_id = NULL,
      history = ?, heard = heard + ? WHERE sig = ?`).run(until, this.now, by, addRound(r, x), wasHeard(x) ? 1 : 0, r.sig);
  }

  private handle(r: SigRow, words: string, by: string | null = null): void {
    const opener = this.owner() ?? this.hq.cfg.managerId;
    const task = this.hq.scheduler.addTask({ title: clip(`תקלה: ${what(r, this.label)}`, 120), body: this.brief(r, words),
      project: PROJECT, ref: `error:${r.sig.slice(0, 12)}:${r.ask_id ?? this.now}`, labels: [`opened-by:${opener}`, 'error-catcher'] });
    this.db.prepare(`UPDATE error_signatures SET state = 'handling', task_id = ?, answer = ?, history = ?, heard = heard + 1 WHERE sig = ?`)
      .run(task.id, words || HANDLE, addRound(r, { at: this.now, count: r.cycle_count, end: 'handling', by, task: task.id }), r.sig);
    this.hq.store.emit('error.handling', null, { sig: r.sig, task: task.id });
  }

  /** Once, at the first sweep after the signature became the problem (task 1725): the rows of before, grouped again by it.
   *  The ones that keep coming back go to the manager in one message: that is what the areas' owners start from. */
  regroup(): Regrouped[] | null {
    if (this.hq.store.getMeta(REGROUPED)) return null;
    const before = this.db.prepare('SELECT * FROM error_signatures').all() as SigRow[];
    const { rows, groups, cancel } = regroupRows(before, this.now);
    const cols = Object.keys(rows[0] ?? {}) as (keyof SigRow)[];
    this.db.transaction(() => {
      for (const id of cancel) this.db.prepare(`UPDATE asks SET state = 'cancelled', answered_at = ? WHERE id = ? AND state IN ('open','escalated')`).run(this.now, id);
      this.db.prepare('DELETE FROM error_signatures').run();
      if (cols.length) {
        const ins = this.db.prepare(`INSERT INTO error_signatures (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
        for (const r of rows) ins.run(...cols.map((k) => r[k]));
      }
      this.hq.store.setMeta(REGROUPED, '2');
    })();
    for (const id of cancel) this.hq.inbox.resolveByRef('ask', id, 'dismissed');
    const recurring = groups.filter((g) => g.signatures > 1 || g.rounds > 1 || Object.keys(g.identities).length > 1);
    this.hq.store.emit('error.regrouped', null, { before: before.length, after: rows.length, recurring: recurring.length });
    if (recurring.length && this.enabled()) {
      const tz = this.hq.timeZone();
      const top = recurring.slice(0, 25).map((g) => `- ${AREAS[g.area as Area] ?? g.area}: ${clip(what({ ...g, identities: JSON.stringify(g.identities) }, this.label), 140)}`
        + ` · ${times(g.count)}${whoCount({ identities: JSON.stringify(g.identities) }, this.label, 0)}`
        + ` · ${g.signatures === 1 ? 'חתימה ישנה אחת' : `${g.signatures} חתימות ישנות`} · ${g.rounds === 1 ? 'עלתה פעם אחת' : `עלתה ${g.rounds} פעמים`}`
        + ` · אחרונה ${day(g.last_seen, tz)}${g.state === 'known' ? ' · מסומנת "ידועה ולא באג": רק נספרת' : ''}`).join('\n');
      this.hq.mailbox.tell({ msg_id: `error-regrouped-${this.now}`, from: 'hq', to: this.hq.cfg.managerId, kind: 'system', priority: 'next',
        body: `גלאי התקלות מקבץ מעכשיו לפי הבעיה ולא לפי העובד: ${before.length} חתימות הן ${rows.length} בעיות. `
          + `${recurring.length} מהן חוזרות (בכמה עובדים, בכמה חתימות ישנות או בכמה סבבים), לפי מספר הפעמים:\n${top}`
          + `${recurring.length > 25 ? `\nועוד ${recurring.length - 25} בטבלה \`error_signatures\`.` : ''}` });
    }
    return recurring;
  }

  /** Its task closed: the next time it happens, it came back. */
  private closed(): void {
    this.db.prepare(`UPDATE error_signatures SET state = 'done' WHERE state = 'handling'
      AND task_id IN (SELECT id FROM tasks WHERE state IN ('done','closed'))`).run();
  }

  /** It happened again while he hasn't answered: the same item, the new count. */
  private recount(): void {
    const rows = this.db.prepare(`SELECT s.* FROM error_signatures s JOIN asks a ON a.id = s.ask_id
      WHERE s.state = 'asked' AND a.state IN ('open','escalated') AND s.cycle_count != s.shown_count`).all() as SigRow[];
    for (const r of rows) {
      const line = this.line(r);
      this.db.prepare('UPDATE asks SET question = ? WHERE id = ?').run(line, r.ask_id);
      this.db.prepare('UPDATE error_signatures SET shown_count = cycle_count WHERE sig = ?').run(r.sig);
      this.hq.inbox.updateByRef('ask', r.ask_id!, { body: line, title: this.title(r) });
    }
  }

  private label = (id: string): string => this.hq.mailbox.label(id);

  /** The card's title: "תפסתי תקלה · 3 פעמים מ-13:40", or once: "תפסתי תקלה · 13:40". */
  title(r: SigRow): string {
    const tz = this.hq.timeZone();
    return `תפסתי תקלה · ${r.cycle_count === 1 ? hhmm(r.last_seen, tz) : `${r.cycle_count} פעמים מ-${hhmm(firstOfCycle(r), tz)}`}`;
  }

  /** One line in his words: what, how many times, where. */
  line(r: SigRow): string {
    const tz = this.hq.timeZone();
    const times = r.cycle_count === 1 ? `פעם אחת, ב-${hhmm(r.last_seen, tz)}` : `${r.cycle_count} פעמים, מ-${hhmm(firstOfCycle(r), tz)} עד ${hhmm(r.last_seen, tz)}`;
    return `${r.returned ? 'חזרה אחרי שטופלה: ' : ''}${what(r, this.label)}. ${times}, ${where(r, this.label)}.${(r.rounds ?? 1) > 1 ? ` זו הפעם ה-${r.rounds}.` : ''}`;
  }

  /** The brief of the task: the signature, the examples, and the events around the last one. */
  brief(r: SigRow, words: string): string {
    const tz = this.hq.timeZone();
    const examples = JSON.parse(r.examples) as Example[];
    const last = examples.at(-1);
    const around = last ? this.around(last) : [];
    return [
      `${this.hq.mailbox.names.owner.name} ביקש לטפל בתקלה שנתפסה (error-catcher): ${this.line(r)}`,
      words ? `\nמה הוא כתב: «${words}»` : '',
      '',
      `- חתימה: \`${r.sig}\` (\`${r.type}\` · \`${r.component}\` · אזור ${AREAS[r.area as Area] ?? r.area})`,
      `- בסך הכול ${times(r.count)}, ראשונה ${day(r.first_seen, tz)}, אחרונה ${day(r.last_seen, tz)}${whoCount(r, this.label)}`,
      ...(r.rounds > 1 ? [`- זו הפעם ה-${r.rounds} שהיא עולה. קודם: ${(JSON.parse(r.history) as Round[]).filter(wasHeard).slice(-5).map((x) => `${day(x.at, tz)} ${x.end}${x.task ? ` (משימה ${x.task})` : ''}`).join(', ')}`] : []),
      `- ההודעה המנורמלת: \`${normalize(r.message)}\``,
      '',
      'דוגמאות (גולמי):',
      ...examples.map((e) => `- seq ${e.seq} · ${hhmm(e.ts, tz)}${e.identity ? ` · ${e.identity}` : ''}: \`${clip(JSON.stringify(e.data), 600)}\``),
      '',
      `${around.length} ה-events סביב האחרונה${last?.identity ? ` (של ${last.identity})` : ''}:`,
      ...around.map((e) => `- ${e.seq === last?.seq ? '**' : ''}${e.seq} ${hhmm(e.ts, tz)} ${e.type}${e.seq === last?.seq ? '**' : ''}: \`${clip(e.data, 200)}\``),
      '',
      'מה עושים: משחזרים, מתקנים ב-PR (סקירה, CI), ומדווחים. אם זה לא באג שלנו (מכסה נגמרה, תקלה אצל ספק), '
        + 'סוגרים עם הסבר בשורה אחת, ואם צריך מוסיפים אותה לרשימת "ידועות ולא באג" ב-`packages/hq/src/error-watch.ts`.',
    ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  }

  private around(ex: Example): { seq: number; ts: number; type: string; data: string }[] {
    const by = ex.identity ? 'AND identity = ?' : '';
    const args = ex.identity ? [ex.identity] : [];
    const before = this.db.prepare(`SELECT seq, ts, type, data FROM events WHERE seq <= ? AND type != 'engine.delta' ${by} ORDER BY seq DESC LIMIT ?`)
      .all(ex.seq, ...args, AROUND + 1) as { seq: number; ts: number; type: string; data: string }[];
    const after = this.db.prepare(`SELECT seq, ts, type, data FROM events WHERE seq > ? AND type != 'engine.delta' ${by} ORDER BY seq LIMIT ?`)
      .all(ex.seq, ...args, AROUND) as { seq: number; ts: number; type: string; data: string }[];
    return [...before.reverse(), ...after];
  }
}

/** His answer says to handle it: a word "טפל" / "לטפל" / "תטפל" / "לתקן" / "תתקן" (not "אטפל", "אתקן": he does it himself),
 *  "שתטפל", "תתקנו", or "כן" as the whole answer ("כן בבקשה"), with no "לא" / "אל" / "אין" / "בלי" / "אסור" (with ו/ש in front: "ולא", "שלא") before it in the
 *  same clause ("אל תטפל", "עדיף שלא לטפל"). A no in an earlier clause ("אין בעיה, תטפל") or after it ("לטפל, לא דחוף") is
 *  about something else. */
export function wantsHandling(answer: string): boolean {
  const a = answer.trim();
  if (/^כן([\s,.!]*(כן|בבקשה|תודה))*[\s.!]*$/u.test(a)) return true;
  const m = /(^|[^\p{L}])[וש]?[לת]?(טפל|תק[ןנ])/u.exec(a);
  if (!m) return false;
  const clause = a.slice(0, m.index + m[1]!.length).split(/[,.;:!?\n]/).at(-1) ?? '';
  return !/(^|[^\p{L}])[וש]?(לא|אל|אין|בלי|אסור)(?!\p{L})/u.test(clause);
}

function threshold(type: string): number { return INTERNAL.has(type) ? INTERNAL_MIN : 1; }

/** A round that reached someone: a storm took it back before anyone answered. */
const wasHeard = (x: Round): boolean => x.end !== 'storm';
const times = (n: number): string => (n === 1 ? 'פעם אחת' : `${n} פעמים`);

function addRound(r: Pick<SigRow, 'history'>, x: Round): string {
  return JSON.stringify([...(JSON.parse(r.history || '[]') as Round[]), x].slice(-HISTORY));
}

/** "09/11 14:20", in his zone. */
function day(ts: number, tz: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: '2-digit' }).formatToParts(ts).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month} ${hhmm(ts, tz)}`;
}

/** ", אצל 3 עובדים: דנה (5), יואב (2), רן (1)"; one worker or none: nothing. */
function whoCount(r: Pick<SigRow, 'identities'>, label: (id: string) => string, min = 1): string {
  const ids = Object.entries(JSON.parse(r.identities || '{}') as Record<string, number>).sort((a, b) => b[1] - a[1]);
  if (ids.length <= min) return '';
  const shown = ids.slice(0, 5).map(([id, n]) => `${label(id)} (${n})`).join(', ');
  return `, ${ids.length === 1 ? 'אצל עובד אחד' : `אצל ${ids.length} עובדים`}: ${shown}${ids.length > 5 ? ', …' : ''}`;
}

/** One problem out of the rows of before (regroup). */
export interface Regrouped { sig: string; type: string; from_owner: number; area: string; component: string; message: string; count: number; signatures: number;
  identities: Record<string, number>; rounds: number; first_seen: number; last_seen: number; state: string }

/** Whose component is the worker: it goes into identities, not the signature. */
const BY_WORKER = (type: string) => !PLACE.has(type) && type !== 'push.failed';
/** Which row's state the group keeps, first first. */
const ORDER = ['handling', 'asked', 'pending', 'known', 'muted', 'done', 'idle'];

/** The rows of before, grouped by signature(): the counts and workers summed, the state of the one that matters, the rest into
 *  its history. An open card of a row that merged into another's is returned in `cancel`. Pure: regroup() writes it. */
export function regroupRows(rows: SigRow[], now: number): { rows: SigRow[]; groups: Regrouped[]; cancel: string[] } {
  const by = new Map<string, { c: Caught; rs: SigRow[] }>();
  for (const r of rows) {
    const ex = JSON.parse(r.examples || '[]') as Example[];
    // A row of before mixed his messages with workers' (the sender was not in the signature): his only when all its examples are.
    const from = r.from_owner || (ex.length > 0 && ex.every((e) => (e.data as { from?: unknown } | null)?.from === OWNER)) ? OWNER : null;
    const c: Caught = { type: r.type, component: r.component, message: r.message, identity: r.identity, from };
    const sig = signature(c);
    const g = by.get(sig) ?? { c, rs: [] };
    g.rs.push(r);
    by.set(sig, g);
  }
  const out: SigRow[] = [];
  const groups: Regrouped[] = [];
  const cancel: string[] = [];
  for (const [sig, { c, rs }] of by) {
    rs.sort((a, b) => a.first_seen - b.first_seen);
    const own = fromOwner(c);
    const knownNow = known(c) && !own;
    const rank = (r: SigRow) => {
      const st = r.state === 'known' && !knownNow ? 'muted' : r.state;
      return ORDER.indexOf(st) * 1e15 - (st === 'muted' ? (r.muted_until ?? 0) : r.last_seen);
    };
    const keep = [...rs].sort((a, b) => rank(a) - rank(b))[0]!;
    let state = keep.state;
    if (knownNow && !['handling', 'asked', 'pending'].includes(state)) state = 'known';
    else if (state === 'known') state = 'muted';
    const ids: Record<string, number> = {};
    for (const r of rs) {
      const mine = JSON.parse(r.identities || '{}') as Record<string, number>;
      if (!Object.keys(mine).length) { const who = r.identity ?? (BY_WORKER(r.type) ? r.component : ''); if (who) mine[who] = r.count; }
      for (const [k, n] of Object.entries(mine)) ids[k] = (ids[k] ?? 0) + n;
    }
    const examples = rs.flatMap((r) => JSON.parse(r.examples || '[]') as Example[]).sort((a, b) => a.seq - b.seq);
    const surfaced = rs.filter((r) => r.state !== 'idle' && r.state !== 'known');
    const history: Round[] = [];
    for (const r of rs) {
      history.push(...(JSON.parse(r.history || '[]') as Round[]));
      // The kept row's round goes on only if it is still open (asked, pending, handling).
      if (!surfaced.includes(r) || (r === keep && ['asked', 'pending', 'handling'].includes(state))) continue;
      // A round of another row: ended when it was last seen, as its state says.
      history.push({ at: r.muted_at ?? r.last_seen, count: r.cycle_count, end: r.state === 'handling' || r.state === 'done' ? r.state : 'muted',
        by: r.muted_by ?? null, ...(r.task_id ? { task: r.task_id } : {}) });
      if (r.state === 'asked' && r.ask_id) cancel.push(r.ask_id);
    }
    history.sort((a, b) => a.at - b.at);
    // What a row's history no longer held (over HISTORY) is still in its count.
    const heard = history.filter(wasHeard).length + rs.reduce((n, r) => n + Math.max(0, (r.heard ?? 0) - (JSON.parse(r.history || '[]') as Round[]).filter(wasHeard).length), 0);
    const mutedUntil = state === 'muted' ? (own ? Math.min(keep.muted_until ?? now, now) : keep.muted_until ?? now) : keep.muted_until;
    out.push({
      ...keep, sig, state: state as SigRow['state'], area: area(c), from_owner: own ? 1 : 0,
      component: rs[0]!.component, message: rs[0]!.message,
      count: rs.reduce((n, r) => n + r.count, 0),
      first_seen: Math.min(...rs.map((r) => r.first_seen)), last_seen: Math.max(...rs.map((r) => r.last_seen)),
      identities: JSON.stringify(ids),
      examples: JSON.stringify(examples.length <= EXAMPLES ? examples : [...examples.slice(0, EXAMPLES - 1), examples.at(-1)!]),
      rounds: heard + (['asked', 'pending', 'handling'].includes(state) ? 1 : 0) || 1,
      history: JSON.stringify(history.slice(-HISTORY)), heard,
      muted_until: mutedUntil, muted_count: keep.muted_count ?? 0,
    });
    groups.push({ sig, type: c.type, from_owner: own ? 1 : 0, area: area(c), component: rs[0]!.component, message: rs[0]!.message, count: out.at(-1)!.count,
      signatures: rs.length, identities: ids, rounds: out.at(-1)!.rounds, first_seen: out.at(-1)!.first_seen, last_seen: out.at(-1)!.last_seen, state });
  }
  groups.sort((a, b) => b.count - a.count);
  return { rows: out, groups, cancel };
}

function firstOfCycle(r: SigRow): number { return r.cycle_start; }

/** What happened, in his words. */
/** [quote]: with the error's own words («…»); the card's headline leaves them to the details. */
export function what(r: Pick<SigRow, 'type' | 'component' | 'message'> & { identities?: string; from_owner?: number }, label: (id: string) => string, quote = true): string {
  const msg = quote && r.message ? ` «${clip(r.message, 100)}»` : '';
  const many = Object.keys(JSON.parse(r.identities || '{}') as object).length;
  switch (r.type) {
    case 'turn.error': return many > 1 ? `סבבים של ${many} עובדים נגמרו בשגיאה${msg}` : `סבב של ${label(r.component)} נגמר בשגיאה${msg}`;
    case 'message.undelivered': {
      const whose = r.from_owner ? `של ${label(OWNER)} ` : '';
      return many > 1 ? `הודעות ${whose}ל-${many} עובדים לא נמסרו${msg}` : `הודעה ${whose}ל${label(r.component)} לא נמסרה${msg}`;
    }
    case 'api.5xx': return `השרת נכשל בבקשה \`${r.component}\`${msg}`;
    case 'client.error': return `שגיאה באפליקציה${r.component ? ` במסך ${r.component}` : ''}${msg}`;
    case 'loop.error': return `תקלה פנימית ב-hq בלולאה \`${r.component}\`${msg}`;
    default: return `תקלה ב-hq (\`${r.type}\`${r.component ? ` · ${label(r.component)}` : ''})${msg}`;
  }
}

function where(r: Pick<SigRow, 'type' | 'component'>, label: (id: string) => string): string {
  switch (r.type) {
    case 'turn.error': return `בשיחה עם ${label(r.component)}`;
    case 'message.undelivered': return 'במסירת הודעות';
    case 'api.5xx': return 'בשרת (hq)';
    case 'client.error': return 'באפליקציה בטלפון';
    default: return 'בתוך hq';
  }
}

function clip(t: string, n: number): string {
  const one = t.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
