// The shared Chrome's tabs, each with an owner (task 2223). On 18/11/2026 the browser had run 4 days with 35 tabs of work that had
// long finished (consoles, hotels, about:blank markers): 9.9GB of 23.5, and `reserve` gave no build for an hour. The gateway
// (browser-memory) only gave back the first tab of a session, only when the session exited, and only swept dead sessions when the
// next session started. So ownership lives here, where the company already knows who is alive:
//
// - Who opened it. The gateway tells hq when each browser call begins and ends (POST /v1/browser over hq.sock), with its shift and
//   the tab it works in. hq watches Chrome's targets live (CDP Target.setDiscoverTargets): a tab created while a session's call was
//   in flight is that session's; while two were, both own it, and it closes when both are gone. A call open longer than
//   MAX_CALL_MS no longer counts (its end was lost). A tab opened from another (a popup) is its opener's kind. A tab created on
//   Chrome's own new-tab page is a person's (רן in VNC), and is never closed. A tab nobody was working in is unknown: his from a
//   bookmark, or an agent's whose report was lost. The tab a session reports working in is its own from then on (adopted).
// - When it closes. When all its owners are gone: the gateway said bye, its process is gone, or its shift ended (shift end and
//   task close both end the shift). The safety net, every minute: an owned tab nobody touched for IDLE_MS (a session that lives
//   for days, like the manager's), an orphan (an agent's tab whose owner is gone since Chrome restarted, a gateway's marker) after
//   ORPHAN_MS, an unknown tab after UNKNOWN_MS. "Touched": its url changed, or its session reported working in it.
//   A tab handed to the phone (tab/handoffs.ts) waits for its handoff. The last page of Chrome is never closed (Chrome would exit).
//   A session whose tab hq closed while it lived is told on its next call (`lost`, kept in the table): Playwright has moved to
//   some other tab by then, and the session opens a new one of its own instead of driving it.
// - Chrome restarted (and restored its last session): the tabs are new targets. One whose url a tab that just went away had takes
//   that tab's kind (a person's stays his, an agent's is an orphan now); an about:blank marker of the gateway is an orphan; the rest
//   are unknown.
// The switch is the automation `browser-tabs` (org.yaml): off = nothing is read from Chrome, nothing is kept and nothing is closed.
//
// An address may hold a sign-in token (in its query, its fragment or its path), and hq.db goes into backups. The table needs an
// address only to tell whether it changed and whether a tab is the one that was there before, so it keeps a hash of it (seal).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Store } from '../store.ts';
import type { TargetInfo } from './cdp.ts';

export const AUTOMATION = 'browser-tabs';
/** An owned tab nobody touched this long is closed even when its owner lives (a manager's session runs for days). */
export const IDLE_MS = 3 * 3600_000;
/** An agent's tab with no owner any more (Chrome restored it) or a gateway's marker. */
export const ORPHAN_MS = 30 * 60_000;
/** A tab nobody was seen opening: perhaps his, from a bookmark. A day untouched. */
export const UNKNOWN_MS = 24 * 3600_000;
/** A session's call that ended this recently still owns what Chrome reports now: the event may come after the call's answer. */
export const GRACE_MS = 2_000;
/** A call open longer than this lost its end (hq stalled, the gateway gave up): it owns nothing new. */
export const MAX_CALL_MS = 5 * 60_000;
/** How long a gone tab is kept, to know what Chrome restored and to tell its session. */
const GONE_KEEP_MS = 24 * 3600_000;

export type TabKind = 'agent' | 'person' | 'orphan' | 'unknown';
type Why = 'owner-gone' | 'idle' | 'orphan' | 'unknown';
export interface Owner { session: string; pid: number; start: string | null; identity: string | null; shift: string | null }
interface Row { target: string; kind: TabKind; owners: string; url: string; created_at: number; touched_at: number; gone_at: number | null; closed: Why | null; told: number }
interface Session extends Owner { inflight: number; begunAt: number; endedAt: number }

/** What the keeper needs from Chrome. Cdp is the real one; tests inject a fake. */
export interface TabsCdp {
  send(method: string, params?: object): Promise<any>;
  pages(): Promise<TargetInfo[]>;
  onTargetInfo: (info: TargetInfo, kind: 'created' | 'changed') => void;
  onTargetGone: (targetId: string) => void;
  onConnect: () => void;
  onDisconnect: () => void;
  close(): void;
}

export interface TabsDeps {
  store: Store;
  cdp: TabsCdp;
  /** The automation's switch. */
  enabled: () => boolean;
  /** A shift that is starting or live. */
  shiftLive: (shift: string) => boolean;
  /** Tabs in a live handoff to the phone. */
  held: () => Set<string>;
  /** The start time of a process (/proc/<pid>/stat), null when there is none: a pid reused by another process is not the owner. */
  procStart?: (pid: number) => string | null;
  log?: (msg: string, data?: unknown) => void;
}

export interface TabActivity { op: 'begin' | 'end' | 'bye'; session: string; pid: number; identity?: string | null; shift?: string | null; target?: string | null }

export function procStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name may hold spaces and parentheses: fields count from after its last ')'. starttime is field 22.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
}

/** What the table keeps of an address: the same for the same address, and nothing can be read from it. */
export const seal = (url: string): string => (url ? `sha256:${createHash('sha256').update(url).digest('hex')}` : '');
const isNewTab = (url: string) => /^chrome:\/\/(newtab|new-tab-page)\b/.test(url);
const MARKER = /^about:blank#browser-memory-/;
const OWNED_BY = `EXISTS (SELECT 1 FROM json_each(owners) WHERE json_extract(value, '$.session') = ?)`;

export class BrowserTabs {
  private d: TabsDeps;
  private sessions = new Map<string, Session>();
  /** Events count only after the targets that exist were read on this connection: the burst at connect is not "created now". */
  private ready = false;
  private sweeping: Promise<void> | null = null;
  private log: (msg: string, data?: unknown) => void;

  constructor(deps: TabsDeps) {
    this.d = deps;
    // Rows an earlier version wrote with the address itself.
    for (const r of this.db.prepare(`SELECT target, url FROM browser_tabs WHERE url != '' AND url NOT LIKE 'sha256:%'`).all() as Pick<Row, 'target' | 'url'>[]) {
      this.db.prepare('UPDATE browser_tabs SET url = ? WHERE target = ?').run(seal(r.url), r.target);
    }
    this.log = deps.log ?? (() => {});
    const { cdp } = deps;
    cdp.onTargetInfo = (info, kind) => this.onInfo(info, kind);
    cdp.onTargetGone = (id) => this.d.store.db.prepare('UPDATE browser_tabs SET gone_at = ? WHERE target = ? AND gone_at IS NULL').run(this.now(), id);
    cdp.onDisconnect = () => { this.ready = false; };
    cdp.onConnect = () => { void this.sweep().catch(() => {}); };
  }

  private now(): number { return this.d.store.now(); }
  private get db() { return this.d.store.db; }
  private row(target: string): Row | undefined {
    return this.db.prepare('SELECT * FROM browser_tabs WHERE target = ? AND gone_at IS NULL').get(target) as Row | undefined;
  }
  private insert(target: string, kind: TabKind, owners: Owner[], url: string): void {
    const now = this.now();
    this.db.prepare(`INSERT INTO browser_tabs (target, kind, owners, url, created_at, touched_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(target) DO UPDATE SET kind = excluded.kind, owners = excluded.owners, url = excluded.url, created_at = excluded.created_at,
        touched_at = excluded.touched_at, gone_at = NULL, closed = NULL, told = 0`).run(target, kind, JSON.stringify(owners), seal(url), now, now);
  }

  /** Sessions with a call in flight (not one whose end was lost), or one that just ended. */
  private active(): Owner[] {
    const now = this.now();
    return [...this.sessions.values()].filter((s) => (s.inflight > 0 && now - s.begunAt <= MAX_CALL_MS) || now - s.endedAt <= GRACE_MS)
      .map(({ session, pid, start, identity, shift }) => ({ session, pid, start, identity, shift }));
  }

  private classify(info: TargetInfo): { kind: TabKind; owners: Owner[] } {
    if (isNewTab(info.url)) return { kind: 'person', owners: [] };
    const opener = info.openerId ? this.row(info.openerId) : undefined;
    // A link opened from his tab is his; from a tab nobody knows, nobody knows either.
    if (opener) return { kind: opener.kind === 'orphan' ? 'unknown' : opener.kind, owners: JSON.parse(opener.owners) as Owner[] };
    const active = this.active();
    return active.length ? { kind: 'agent', owners: active } : { kind: 'unknown', owners: [] };
  }

  /** A tab that was there before hq saw it open: Chrome restored it, or hq or its connection restarted with no record of it. */
  private classifyExisting(info: TargetInfo): TabKind {
    const was = this.db.prepare(`SELECT kind FROM browser_tabs WHERE url = ? AND gone_at IS NOT NULL ORDER BY gone_at DESC LIMIT 1`).get(seal(info.url)) as { kind: TabKind } | undefined;
    if (was) return was.kind === 'person' ? 'person' : was.kind === 'unknown' ? 'unknown' : 'orphan';
    return MARKER.test(info.url) ? 'orphan' : 'unknown';
  }

  private onInfo(info: TargetInfo, kind: 'created' | 'changed'): void {
    if (!this.ready || !this.d.enabled()) return;
    const row = this.row(info.targetId);
    if (kind === 'created') {
      if (row) return;
      const c = this.classify(info);
      this.insert(info.targetId, c.kind, c.owners, info.url);
      return;
    }
    if (row && row.url !== seal(info.url)) {
      // A person's new tab that went somewhere is still his.
      this.db.prepare('UPDATE browser_tabs SET url = ?, touched_at = ? WHERE target = ?').run(seal(info.url), this.now(), info.targetId);
    }
  }

  /**
   * The gateway's report around each browser call (POST /v1/browser). `target`: the tab the session works in, which is its own
   * from now on and is touched; without one (a gateway that could not name it) every tab of the session is. `lost`: the tab it
   * names is gone; without a name, hq closed a tab of this session while it lived.
   */
  activity(a: TabActivity): { ok: true; lost?: true } {
    // Off: the sessions are not followed either, so nothing written before it is turned on again says who owns what now.
    if (!this.d.enabled()) { this.off(); return { ok: true }; }
    const now = this.now();
    let s = this.sessions.get(a.session);
    if (!s) {
      s = { session: a.session, pid: a.pid, start: (this.d.procStart ?? procStart)(a.pid), identity: a.identity ?? null, shift: a.shift ?? null, inflight: 0, begunAt: 0, endedAt: 0 };
      this.sessions.set(a.session, s);
    }
    if (a.op === 'bye') {
      this.sessions.delete(a.session);
      this.forget(a.session);
      return { ok: true };
    }
    if (a.op === 'begin') {
      // The calls before were open past their time: their ends were lost, they do not count any more.
      if (s.inflight > 0 && now - s.begunAt > MAX_CALL_MS) s.inflight = 0;
      s.inflight++;
      s.begunAt = now;
    } else {
      s.inflight = Math.max(0, s.inflight - 1);
      s.endedAt = now;
    }
    const owner: Owner = { session: s.session, pid: s.pid, start: s.start, identity: s.identity, shift: s.shift };
    let lost = false;
    if (a.target) {
      const row = this.row(a.target);
      if (row) {
        const owners = JSON.parse(row.owners) as Owner[];
        // His tab stays his even when a session drives it (a handoff, or a page he opened for it).
        const kind: TabKind = row.kind === 'person' ? 'person' : 'agent';
        if (kind === 'agent' && !owners.some((o) => o.session === a.session)) owners.push(owner);
        this.db.prepare('UPDATE browser_tabs SET kind = ?, owners = ?, touched_at = ? WHERE target = ?').run(kind, JSON.stringify(owners), now, a.target);
      } else if (this.db.prepare('SELECT 1 FROM browser_tabs WHERE target = ? AND gone_at IS NOT NULL').get(a.target)) lost = true;
    } else {
      this.db.prepare(`UPDATE browser_tabs SET touched_at = ? WHERE gone_at IS NULL AND kind = 'agent' AND ${OWNED_BY}`).run(now, a.session);
    }
    // A session that names its tab is lost only when that tab is gone: a side tab it left and hq closed is not its page.
    if (a.op === 'begin' && !a.target) {
      const told = this.db.prepare(`UPDATE browser_tabs SET told = 1 WHERE closed IS NOT NULL AND told = 0 AND ${OWNED_BY}`).run(a.session);
      if (told.changes) lost = true;
    }
    return lost && a.op === 'begin' ? { ok: true, lost: true } : { ok: true };
  }

  /** A session that said bye owns nothing: its tabs with no other owner close now. */
  private forget(session: string): void {
    const rows = this.db.prepare(`SELECT * FROM browser_tabs WHERE gone_at IS NULL AND kind = 'agent' AND ${OWNED_BY}`).all(session) as Row[];
    for (const r of rows) {
      const left = (JSON.parse(r.owners) as Owner[]).filter((o) => o.session !== session);
      this.db.prepare('UPDATE browser_tabs SET owners = ? WHERE target = ?').run(JSON.stringify(left), r.target);
    }
    if (rows.length) void this.sweep().catch(() => {});
  }

  private alive(o: Owner): boolean {
    if (o.shift && !this.d.shiftLive(o.shift)) return false;
    const start = (this.d.procStart ?? procStart)(o.pid);
    return start != null && (o.start == null || start === o.start);
  }

  /** Chrome was read on the current connection: a sweep now has something to act on. */
  get watching(): boolean { return this.ready; }

  /** Reads the tabs, records what is new and what is gone, and closes what has no reason to stay. One at a time. */
  sweep(): Promise<void> {
    this.sweeping ??= this.sweepNow().finally(() => { this.sweeping = null; });
    return this.sweeping;
  }

  /** Turned off: what was kept is not kept on. On again, the tabs are read as they are then. */
  private off(): void {
    this.sessions.clear();
    if (this.ready || this.db.prepare('SELECT 1 FROM browser_tabs LIMIT 1').get()) this.db.prepare('DELETE FROM browser_tabs').run();
    this.ready = false;
  }

  private async sweepNow(): Promise<void> {
    if (!this.d.enabled()) { this.off(); return; }
    let pages: TargetInfo[];
    try {
      pages = await this.d.cdp.pages();
    } catch (e) {
      // Chrome down or restarting (systemd brings it back): nothing to decide on now. Not an hq fault every minute.
      this.ready = false;
      this.log('browser tabs: Chrome not reachable', { error: String(e) });
      return;
    }
    const now = this.now();
    for (const [id, s] of this.sessions) if (!this.alive(s)) this.sessions.delete(id);
    const here = new Set(pages.map((p) => p.targetId));
    const known = this.db.prepare('SELECT * FROM browser_tabs WHERE gone_at IS NULL').all() as Row[];
    for (const r of known) if (!here.has(r.target)) this.db.prepare('UPDATE browser_tabs SET gone_at = ? WHERE target = ?').run(now, r.target);
    const had = new Set(known.map((r) => r.target));
    for (const p of pages) {
      if (had.has(p.targetId)) continue;
      // Missed while connected (a race with the read): as it opens now. Before this connection read them: they were already there.
      if (this.ready) { const c = this.classify(p); this.insert(p.targetId, c.kind, c.owners, p.url); }
      else this.insert(p.targetId, this.classifyExisting(p), [], p.url);
    }
    this.ready = true;
    this.db.prepare('DELETE FROM browser_tabs WHERE gone_at IS NOT NULL AND gone_at < ?').run(now - GONE_KEEP_MS);

    const held = this.d.held();
    const close: { row: Row; why: Why }[] = [];
    for (const r of this.db.prepare('SELECT * FROM browser_tabs WHERE gone_at IS NULL ORDER BY touched_at').all() as Row[]) {
      if (held.has(r.target)) continue;
      const idle = now - r.touched_at;
      if (r.kind === 'agent') {
        const owners = JSON.parse(r.owners) as Owner[];
        const live = owners.filter((o) => this.alive(o));
        if (live.length !== owners.length) this.db.prepare('UPDATE browser_tabs SET owners = ? WHERE target = ?').run(JSON.stringify(live), r.target);
        if (!live.length) close.push({ row: r, why: 'owner-gone' });
        else if (idle > IDLE_MS) close.push({ row: r, why: 'idle' });
      } else if (r.kind === 'orphan' && idle > ORPHAN_MS) close.push({ row: r, why: 'orphan' });
      else if (r.kind === 'unknown' && idle > UNKNOWN_MS) close.push({ row: r, why: 'unknown' });
    }
    if (!close.length) return;
    // Chrome exits with its last page: one stays (the most recently touched of these, the list is oldest first).
    if (close.length >= pages.length) close.length = pages.length - 1;
    const closed: Partial<Record<Why, number>> = {};
    for (const { row, why } of close) {
      try {
        await this.d.cdp.send('Target.closeTarget', { targetId: row.target });
      } catch (e) {
        this.log('browser tab close failed', { target: row.target, error: String(e) });
        continue;
      }
      // `closed` with the owners still living (idle): their sessions are told on their next call.
      this.db.prepare('UPDATE browser_tabs SET gone_at = ?, closed = ?, told = 0 WHERE target = ?').run(this.now(), why, row.target);
      closed[why] = (closed[why] ?? 0) + 1;
    }
    if (Object.keys(closed).length) this.d.store.emit('browser.tabs', null, { closed, open: this.summary()?.open ?? null });
  }

  /** The tabs open now, by kind; null before Chrome was read once. */
  summary(): { open: number; agent: number; person: number; orphan: number; unknown: number } | null {
    if (!this.ready) return null;
    const rows = this.db.prepare('SELECT kind, COUNT(*) AS n FROM browser_tabs WHERE gone_at IS NULL GROUP BY kind').all() as { kind: TabKind; n: number }[];
    const by = Object.fromEntries(rows.map((r) => [r.kind, r.n])) as Partial<Record<TabKind, number>>;
    return { open: rows.reduce((n, r) => n + r.n, 0), agent: by.agent ?? 0, person: by.person ?? 0, orphan: by.orphan ?? 0, unknown: by.unknown ?? 0 };
  }

  close(): void { this.d.cdp.close(); }
}
