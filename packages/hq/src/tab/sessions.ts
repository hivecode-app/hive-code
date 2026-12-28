// The shared Chrome stays signed in (task 3533). A session nobody opens for weeks lapses on the site's side, while a browser in
// daily use stays signed in because the site rolls its session on use. Workers ending sessions themselves (clearing a site's
// cookies, opening a logout page) is refused by the browser gateway, not here.
//
// So here, every hour: read the auth cookie of each watched site from Chrome (Storage.getCookies, no tab), and open a site that is
// signed in and was not opened for REFRESH_MS in a background tab for LOAD_MS, then close it. A site whose auth cookie was there
// and is gone, or that now lands on a checkpoint or a login page, is told once to the automation's owner, with when it was last
// seen, so it is known before a worker needs it. Watched: the company's sites (hq.config.json `browserSessions.sites`, each with
// its auth cookie). A site whose session is a browser-session cookie cannot be kept by any refresh. The switch is the automation `browser-sessions` (org.yaml): off =
// nothing is read, opened or told.
import { createHash } from 'node:crypto';
import type { Store } from '../store.ts';

export const AUTOMATION = 'browser-sessions';
/** A signed-in site not opened for this long is opened once in the background. */
export const REFRESH_MS = 24 * 3600_000;
/** How long the background tab stays open: the page loads and the site renews its session. */
export const LOAD_MS = 20_000;
const META = 'browser-sessions';
/** Background tabs open right now: one left by an hq that stopped mid-load is closed on the next pass. */
const OPEN = 'browser-sessions-open';

export interface SiteSession {
  /** The site, as in the cookie's domain (`.facebook.com`, `github.com`). */
  site: string;
  /** The cookie that is there only while signed in. */
  cookie: string;
  /** A page behind the login, opened to renew the session. */
  url: string;
}

/** Where a site sends a session it does not take: a checkpoint, a challenge or its login page. */
export const WANTS_MORE = /checkpoint|challenge|two_step|\/login|\/signin|\/sign_in/i;
export const wantsMore = (landed: string): boolean => !!landed && WANTS_MORE.test(new URL(landed, 'https://x/').pathname);

export interface CookieInfo { name: string; domain: string; expires: number; value?: string }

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

export interface SiteState {
  signedIn: boolean; seenAt: number | null; refreshedAt: number | null; toldLost: boolean;
  /** The site sent its tab to a checkpoint or a login page, which keeps the cookies: not signed in, and not opened again (each
   *  open would hit the checkpoint once more), until someone signs in there: the auth cookie (authMark) is no longer this one. */
  blocked?: string;
}

const onSite = (domain: string, site: string) => { const d = domain.replace(/^\./, '').toLowerCase(); return d === site || d.endsWith(`.${site}`); };

const authCookies = (cookies: CookieInfo[], s: SiteSession, now: number) =>
  cookies.filter((c) => c.name === s.cookie && onSite(c.domain, s.site) && (c.expires <= 0 || c.expires * 1000 > now));

export const signedIn = (cookies: CookieInfo[], s: SiteSession, now: number): boolean => authCookies(cookies, s, now).length > 0;

/** Which sign-in the auth cookie is of, as a hash: a new one changes its value or its expiry. */
const authMark = (cookies: CookieInfo[], s: SiteSession, now: number): string =>
  createHash('sha256').update(JSON.stringify(authCookies(cookies, s, now).map((c) => [c.domain, c.value ?? '', c.expires]).sort())).digest('hex').slice(0, 16);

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

  private json<T>(key: string, fallback: T): T {
    try { return JSON.parse(this.d.store.getMeta(key) ?? '') as T; } catch { return fallback; }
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
    for (const s of this.d.sites ?? []) {
      const now = this.d.store.now();
      const prev: SiteState = this.state()[s.site] ?? { signedIn: false, seenAt: null, refreshedAt: null, toldLost: false };
      if (prev.blocked && signedIn(cookies, s, now) && prev.blocked !== authMark(cookies, s, now)) {
        delete prev.blocked;
        prev.refreshedAt = null; // opened now, to see that the site takes it
      }
      let on = !prev.blocked && signedIn(cookies, s, now);
      if (on && (prev.refreshedAt == null || now - prev.refreshedAt >= REFRESH_MS)) {
        const landed = await this.open(s.url).catch((e) => { this.d.log?.('browser-sessions: open failed', { site: s.site, err: String(e) }); return ''; });
        prev.refreshedAt = this.d.store.now();
        cookies = await this.cookies();
        if (wantsMore(landed)) prev.blocked = authMark(cookies, s, this.d.store.now());
        on = !prev.blocked && signedIn(cookies, s, this.d.store.now());
        this.d.store.emit('browser.sessions', null, { site: s.site, op: 'refresh', signedIn: on });
      }
      if (on) {
        prev.seenAt = this.d.store.now();
        prev.toldLost = false;
      } else if (prev.signedIn && !prev.toldLost) {
        prev.toldLost = true;
        this.d.store.emit('browser.sessions', null, { site: s.site, op: 'lost', seenAt: prev.seenAt });
        const what = signedIn(cookies, s, now) ? 'האתר מבקש אימות נוסף' : `העוגייה \`${s.cookie}\` נעלמה`;
        this.d.tell(
          `הסשן של ${s.site} בדפדפן המשותף נפל: ${what}` +
          (prev.seenAt ? ` (נראה לאחרונה ${fmt(prev.seenAt)})` : '') + '. ' +
          'מי שצריך את האתר יבקש התחברות. אם זה חוזר, היומן של ה-gateway (`memory/audit.jsonl` ב-browser-memory) אומר מי נגע באתר.',
          `browser-sessions-lost-${s.site}-${now}`);
      }
      prev.signedIn = on;
      this.save({ ...this.state(), [s.site]: prev });
    }
  }
}
