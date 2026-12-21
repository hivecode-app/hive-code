// The shared Chrome stays signed in (task 3533). A session nobody opens for weeks lapses on the site's side, while a browser in
// daily use stays signed in because the site rolls its session on use. Workers ending sessions themselves (clearing a site's
// cookies, opening a logout page) is refused by the browser gateway, not here.
//
// So here, every hour: read the auth cookie of each watched site from Chrome (Storage.getCookies, no tab), and open a site that is
// signed in and was not opened for REFRESH_MS in a background tab for LOAD_MS, then close it. A site whose auth cookie was there
// and is gone, or that now lands on a checkpoint or a login page, is told once to the automation's owner, with when it was last
// seen, so it is known before a worker needs it. Watched: the company's sites (hq.config.json `browserSessions.sites`, each with
// its auth cookie), and every site copied in from the owner's Chrome since (learned, kept in meta). A site whose session is a
// browser-session cookie cannot be kept by any refresh. The switch is the automation `browser-sessions` (org.yaml): off =
// nothing is read, opened or told.
import type { Store } from '../store.ts';
import { siteOf } from './handoffs.ts';

export const AUTOMATION = 'browser-sessions';
/** A signed-in site not opened for this long is opened once in the background. */
export const REFRESH_MS = 24 * 3600_000;
/** How long the background tab stays open: the page loads and the site renews its session. */
export const LOAD_MS = 20_000;
const META = 'browser-sessions';
/** Sites copied in from the owner's Chrome that the company's list does not name. */
const LEARNED = 'browser-sessions-learned';
/** Background tabs open right now: one left by an hq that stopped mid-load is closed on the next pass. */
const OPEN = 'browser-sessions-open';

export interface SiteSession {
  /** The site, as in the cookie's domain (`.facebook.com`, `github.com`). */
  site: string;
  /** The cookie that is there only while signed in. */
  cookie: string;
  /** A page behind the login, opened to renew the session. */
  url: string;
  /** A site learned from a copy with no known auth cookie: its long-lived cookies. Signed in while most are there. */
  names?: string[];
  /** false: kept signed in here, but never copied from the owner's Chrome (a session bound to the device it was made on). */
  copy?: boolean;
  /** The value `cookie` must hold for the copy from the owner's Chrome to be taken (facebook's `c_user`, the account id):
   *  a foreign or stale session on the laptop is not copied in as the owner's. */
  account?: string;
}

/** Where a site sends a session it does not take: a checkpoint, a challenge or its login page. */
export const WANTS_MORE = /checkpoint|challenge|two_step|\/login|\/signin|\/sign_in/i;
export const wantsMore = (landed: string): boolean => !!landed && WANTS_MORE.test(new URL(landed, 'https://x/').pathname);

export interface CookieInfo { name: string; domain: string; expires: number; path?: string }

/** What the keeper needs from Chrome. Cdp is the real one; tests inject a fake. */
export interface SessionsCdp { send(method: string, params?: object): Promise<any>; close?(): void }

export interface SessionsDeps {
  store: Store;
  cdp: SessionsCdp;
  /** The automation's switch. */
  enabled: () => boolean;
  /** Tell the automation's owner (a session was lost). */
  tell: (body: string, id: string) => void;
  sites?: SiteSession[];
  /** Waits LOAD_MS; tests pass a quick one. */
  wait?: (ms: number) => Promise<void>;
  log?: (msg: string, data?: unknown) => void;
}

/** A cookie as CDP's Storage.setCookies takes it: a domain cookie (`.github.com`), or a host-only one by `url`. */
export interface CookieParam {
  name: string; value: string; domain?: string; url?: string; path?: string;
  secure?: boolean; httpOnly?: boolean; sameSite?: 'Strict' | 'Lax' | 'None'; expires?: number;
}

/** The site a cookie belongs to (`.m.facebook.com` → `facebook.com`). */
export function cookieSite(c: CookieParam): string {
  const host = c.domain ? c.domain.replace(/^\./, '') : (() => { try { return new URL(c.url ?? '').hostname; } catch { return ''; } })();
  return host ? siteOf(`https://${host}/`) : '';
}

export interface SiteState {
  signedIn: boolean; seenAt: number | null; refreshedAt: number | null; toldLost: boolean;
  /** The site sent its tab to a checkpoint or a login page, which keeps the cookies: not signed in, and not opened again (each
   *  open would hit the checkpoint once more), until a copy from the owner's Chrome lands. */
  blocked?: boolean;
}

const onSite = (domain: string, site: string) => { const d = domain.replace(/^\./, '').toLowerCase(); return d === site || d.endsWith(`.${site}`); };

export function signedIn(cookies: CookieInfo[], s: SiteSession, now: number): boolean {
  const live = (name: string) => cookies.some((c) => c.name === name && onSite(c.domain, s.site) && (c.expires <= 0 || c.expires * 1000 > now));
  if (s.names?.length) return s.names.filter(live).length * 2 >= s.names.length;
  return live(s.cookie);
}

/**
 * The cookies of `site` named in `names` as they are in Chrome, as expired ones: set, each removes its old copy (same name, domain
 * and path). An old host-only `user_session` would otherwise stay beside the new `.github.com` one, and be sent first.
 */
export function expireOld(cookies: CookieInfo[], site: string, names: Set<string>): object[] {
  return cookies.filter((c) => names.has(c.name) && onSite(c.domain, site)).map((c) => {
    const path = c.path || '/';
    return c.domain.startsWith('.')
      ? { name: c.name, value: '', domain: c.domain, path, secure: true, expires: 1 }
      : { name: c.name, value: '', url: `https://${c.domain}${path}`, path, secure: true, expires: 1 };
  });
}

const fmt = (ms: number) => new Date(ms).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export class BrowserSessions {
  private d: SessionsDeps;
  private running = false;
  /** Background tabs an earlier hq left open when it stopped mid-load: taken once, at start, so a tab this hq opened is never among them. */
  private leftovers: string[];
  constructor(d: SessionsDeps) {
    this.d = d;
    this.leftovers = this.json<string[]>(OPEN, []);
    d.store.setMeta(OPEN, '[]');
  }

  close(): void { this.d.cdp.close?.(); }

  state(): Record<string, SiteState> {
    try { return JSON.parse(this.d.store.getMeta(META) ?? '{}') as Record<string, SiteState>; } catch { return {}; }
  }

  private save(s: Record<string, SiteState>): void { this.d.store.setMeta(META, JSON.stringify(s)); }

  /** One site's state, read and written on its own: a pass and an import can run at once. */
  private update(site: string, fn: (prev: SiteState) => SiteState): void {
    const st = this.state();
    st[site] = fn(st[site] ?? { signedIn: false, seenAt: null, refreshedAt: null, toldLost: false });
    this.save(st);
  }

  private json<T>(key: string, fallback: T): T {
    try { return JSON.parse(this.d.store.getMeta(key) ?? '') as T; } catch { return fallback; }
  }

  /** What is watched: the company's sites, and the sites copied in since. */
  sites(): SiteSession[] {
    const base = this.d.sites ?? [];
    return [...base, ...this.json<SiteSession[]>(LEARNED, []).filter((l) => !base.some((b) => b.site === l.site))];
  }

  private async cookies(): Promise<CookieInfo[]> {
    const r = await this.d.cdp.send('Storage.getCookies');
    return (r?.cookies ?? []) as CookieInfo[];
  }

  /** Open `url` in a background tab for LOAD_MS, then close it. Returns where the tab ended (a redirect to a login shows there). */
  private async open(url: string): Promise<string> {
    const { targetId } = await this.d.cdp.send('Target.createTarget', { url, background: true });
    this.d.store.setMeta(OPEN, JSON.stringify([...this.json<string[]>(OPEN, []), targetId]));
    try {
      await (this.d.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(LOAD_MS);
      const r = await this.d.cdp.send('Target.getTargets').catch(() => null);
      return (r?.targetInfos as Array<{ targetId: string; url: string }> | undefined)?.find((t) => t.targetId === targetId)?.url ?? url;
    } finally {
      await this.d.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      this.d.store.setMeta(OPEN, JSON.stringify(this.json<string[]>(OPEN, []).filter((t) => t !== targetId)));
    }
  }

  /**
   * Sign-ins copied from the owner's own Chrome move into the shared one: per site, the
   * old cookies of the same names are removed and the new ones set (Storage.setCookies, every tab sees them), then the site is
   * opened once, so it sees the session and a site that refuses it drops it. A site not in the company's list is learned, watched by the
   * cookies it brought. `landed` is where the check ended: a checkpoint or a login page there means the site wants more.
   */
  async importCookies(all: CookieParam[]): Promise<Array<{ site: string; set: number; signedIn: boolean; landed: string }>> {
    const bySite = new Map<string, CookieParam[]>();
    for (const c of all) {
      const site = cookieSite(c);
      if (!site || !c.name) continue;
      bySite.set(site, [...(bySite.get(site) ?? []), c]);
    }
    const out = [];
    for (const [site, cookies] of bySite) {
      const now = this.d.store.now();
      const names = new Set(cookies.map((c) => c.name));
      await this.d.cdp.send('Storage.setCookies', { cookies: [...expireOld(await this.cookies(), site, names), ...cookies] });
      let known = this.sites().find((x) => x.site === site);
      if (!known) {
        // Watched from now on by its long-lived httpOnly cookies: a session token is one, and analytics or a language choice,
        // which outlive a logout, are not. A session cookie would make it look lost at the next Chrome restart.
        const long = cookies.filter((c) => (c.expires ?? 0) > now / 1000);
        const lasting = (long.some((c) => c.httpOnly) ? long.filter((c) => c.httpOnly) : long).map((c) => c.name);
        known = { site, cookie: '', url: `https://${site}/`, names: lasting.length ? lasting : [...names] };
        this.d.store.setMeta(LEARNED, JSON.stringify([...this.json<SiteSession[]>(LEARNED, []), known]));
      }
      const landed = await this.open(known.url).catch((e) => { this.d.log?.('browser-sessions: open failed', { site, err: String(e) }); return ''; });
      // A checkpoint keeps the cookies: where the site sent the tab counts too.
      const on = signedIn(await this.cookies(), known, this.d.store.now()) && !wantsMore(landed);
      this.update(site, (prev) => ({ signedIn: on, seenAt: on ? now : prev.seenAt, refreshedAt: now, toldLost: false, blocked: wantsMore(landed) }));
      this.d.store.emit('browser.sessions', null, { site, op: 'import', cookies: cookies.length, signedIn: on, landed });
      out.push({ site, set: cookies.length, signedIn: on, landed });
    }
    return out;
  }

  /** One pass: read, renew what is due, tell what was lost. Never two at once (a pass can take minutes). */
  async tick(): Promise<void> {
    if (this.running) return;
    // A background tab an earlier hq left open is this code's own, so it is closed even with the automation off.
    for (const targetId of this.leftovers.splice(0)) await this.d.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    if (!this.d.enabled()) return;
    this.running = true;
    try { await this.pass(); } catch (e) { this.d.log?.('browser-sessions: pass failed', { err: String(e) }); } finally { this.running = false; }
  }

  private async pass(): Promise<void> {
    let cookies = await this.cookies();
    for (const s of this.sites()) {
      const now = this.d.store.now();
      const prev: SiteState = this.state()[s.site] ?? { signedIn: false, seenAt: null, refreshedAt: null, toldLost: false };
      let on = !prev.blocked && signedIn(cookies, s, now);
      if (on && (prev.refreshedAt == null || now - prev.refreshedAt >= REFRESH_MS)) {
        const landed = await this.open(s.url).catch((e) => { this.d.log?.('browser-sessions: open failed', { site: s.site, err: String(e) }); return ''; });
        prev.refreshedAt = this.d.store.now();
        cookies = await this.cookies();
        prev.blocked = wantsMore(landed);
        on = !prev.blocked && signedIn(cookies, s, this.d.store.now());
        this.d.store.emit('browser.sessions', null, { site: s.site, op: 'refresh', signedIn: on });
      }
      if (on) {
        prev.seenAt = this.d.store.now();
        prev.toldLost = false;
      } else if (prev.signedIn && !prev.toldLost) {
        prev.toldLost = true;
        this.d.store.emit('browser.sessions', null, { site: s.site, op: 'lost', seenAt: prev.seenAt });
        const what = signedIn(cookies, s, now) ? 'האתר מבקש אימות נוסף' : s.names?.length ? 'העוגיות שלו נעלמו' : `העוגייה \`${s.cookie}\` נעלמה`;
        this.d.tell(
          `הסשן של ${s.site} בדפדפן המשותף נפל: ${what}` +
          (prev.seenAt ? ` (נראה לאחרונה ${fmt(prev.seenAt)})` : '') + '. ' +
          'מי שצריך את האתר יבקש התחברות. אם זה חוזר, היומן של ה-gateway (`memory/audit.jsonl` ב-browser-memory) אומר מי נגע באתר.',
          `browser-sessions-lost-${s.site}-${now}`);
      }
      prev.signedIn = on;
      // Written per site, over what is there now: an import during this pass is not overwritten.
      this.update(s.site, (cur) => (cur.refreshedAt ?? 0) > (prev.refreshedAt ?? 0) ? cur : prev);
    }
  }
}
