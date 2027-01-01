import { autoAccounts } from './onboarding.ts';
// B.7 accounts manager (issue #25, minimal scope). Two accounts: the CLI's own ~/.claude login (never
// written by us, dir-0016) and hive-owner in a managed config dir under state/accounts/<name>, which
// shares projects/sessions with ~/.claude through symlinks so --resume works across accounts.
//  - guided login: hq runs `claude auth login` for the managed dir and asks him (an hq ask) to open the
//    link and paste the code back; then the identity check (/api/oauth/profile) accepts or rejects it;
//  - quota: get_usage per account (no inference) + every rate_limit_event from the shifts;
//  - placement: a new run goes to the account with the most room; ties → the week that resets first;
//  - automatic switch: rate_limit rejected → stop the shift and resume the same session on the other account;
//  - "כולם ל-X": pinned account for new runs; live shifts move at their next turn boundary.
//  - #398, one way in on every machine: each account has a token hq holds (setToken, state/accounts/<name>/oauth-token),
//    and every shift, here or on a node, runs on it. The quota and the profile are still read from the config dir here: a
//    setup token runs shifts but reads neither (tamar, 09/11).
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { g, OWNER, type LoggedFrame, type UsageReply } from '@company/shared';
import type { AccountDef, HqConfig } from './config.ts';
import type { Store } from './store.ts';
import { onNodeLogin, type AccountChoice, type ShiftManager, type ShiftRow } from './shifts.ts';
import type { Mailbox } from './mailbox.ts';
import type { Inbox } from './inbox.ts';
import { readTimeZone, whenLocal } from './timezone.ts';
import { readCharter } from './workspace.ts';

export interface Profile { email: string; accountUuid: string | null; org: string | null; plan: string | null }

/** A running `claude auth login`: the link to open, and where the pasted code goes. */
export interface LoginProcess {
  url: Promise<string>;
  submit(code: string): void;
  done: Promise<number | null>;
  kill(): void;
}

/** One tiny `claude -p` on a token: the weekly reset its rate_limit_event names (ms), its status, or what failed. */
export interface TokenProbe { sevenDayResetsAt: number | null; error: string | null; status?: string | null }

/** Where an account's quota is read: its config dir here (null = ~/.claude), never its token. */
export interface UsageTarget { name: string; configDir: string | null }

export interface AccountDeps {
  usage?: (a: UsageTarget) => Promise<UsageReply>;
  /** configDir null = the owner's ~/.claude (read-only). */
  profile?: (configDir: string | null) => Promise<Profile>;
  login?: (configDir: string, email?: string) => LoginProcess | Promise<LoginProcess>;
  probe?: (token: string) => Promise<TokenProbe>;
  /** The state of a login (readLogin), from its file, never a token. configDir null = the owner's ~/.claude (read-only). */
  loginState?: (configDir: string | null) => LoginState;
}

/**
 * A `claude auth login` as its .credentials.json says. alive: it reads. empty: the CLI emptied it (its refresh was refused,
 * invalid_grant). none: there is no login there. unknown: the file did not read now. expiresAt: the refresh token's end
 * (about 30 days from the login, fixed), kept also when it is empty. changedAt: when the file last changed.
 */
export interface LoginState { state: 'alive' | 'empty' | 'none' | 'unknown'; expiresAt: number | null; changedAt: number | null }
/** What hq already said about a login, in meta (a restart sends nothing again). seen: it was alive here once. */
interface LoginTold { seen?: boolean; warned?: number; down?: number }

export interface AccountRow {
  name: string; label: string; expect: string; config_dir: string | null; email: string | null; org: string | null;
  plan: string | null; account_uuid: string | null; health: string; note: string | null; verified_at: number | null;
  five_hour_pct: number | null; seven_day_pct: number | null; five_hour_resets_at: number | null;
  seven_day_resets_at: number | null; snapshot_at: number | null; blocked_until: number | null;
  token_path: string | null; token_sha: string | null; expires_at: number | null; expires_estimated: number; expiry_told_at: number | null;
}

/** Directories every account shares with ~/.claude: transcripts and step lists (resume), live sessions (ListAgents), skills,
 *  hooks, agents. Not settings.json or CLAUDE.md: shifts load only project,local + the generated --settings and
 *  exclude ~/.claude/CLAUDE.md on purpose (adapter/spec.ts), so they behave the same on either account. */
const SHARED = ['projects', 'tasks', 'sessions', 'skills', 'file-history', 'hooks', 'agents'];
const PIN_KEY = 'accounts.pinned';
const LOGIN_TTL_MS = 12 * 3600_000;
/** "All accounts full" (23/10: both at 100% weekly, the company stood ~36 hours and nobody told him): one item, by ref. */
export const ALL_FULL_REF = 'accounts-all-full';
/** No account a Claude shift can run on at all (no token, disabled, not connected): every launch fails, one item for him. */
export const NONE_REF = 'accounts-none-usable';
const NONE_META = 'accounts.none_since';
const ALL_FULL_META = 'accounts.all_full_since';

const QUOTA_FAILED = 'קריאת מכסה נכשלה:';
const YEAR_MS = 365 * 24 * 3600_000;
const WEEK_MS = 7 * 24 * 3600_000;
const FIVE_HOURS_MS = 5 * 3600_000;
/** The reminder before a login (claude auth login) expires: it lives about 30 days. */
export const LOGIN_WARN_MS = 5 * 24 * 3600_000;
const LOGIN_META = 'accounts.login.';
/** A window's percentage, while it is still that window: until its reset, or its length after the read when that is not known. */
const inWindow = (pct: number | null, reset: number | null, readAt: number | null, length: number, now: number): number | null =>
  ((reset ?? (readAt == null ? Infinity : readAt + length)) > now ? pct : null);
/** A weekly reset that passed, as the same hour in the nearest week still ahead: each account resets at its own fixed time. */
export const resetAhead = (x: number | null, now: number): number | null =>
  (x == null || x > now ? x : x + Math.ceil((now - x + 1) / WEEK_MS) * WEEK_MS);
/** The reminder before a token expires (a new one is `claude setup-token`, his login in a browser). */
export const EXPIRY_WARN_MS = 14 * 24 * 3600_000;
/** A token is the account's when its weekly reset is the account's: each account resets at its own time. */
const RESET_MATCH_MS = 10 * 60_000;
/** The notes that say an account has no token to run on (verify, expireTokens, drift). */
const TOKEN_MISSING = /^(אין טוקן|הטוקן פג)|צריך להכניס טוקן מחדש/;
/** The subscription itself is off (07/11: a payment): no account switch fixes it, he has to pay. */
export const SUBSCRIPTION_DISABLED = /organization has disabled Claude subscription access/i;
const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const ms = (iso?: string): number | null => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : null; };
/** What a run on a token answers when its login itself is refused (a 401), never a quota, overload or network error. */
export const AUTH_FAILED = /\bauthentication_error\b|\bfailed to authenticate\b|\boauth token (?:has )?(?:expired|been revoked|revoked)\b|\binvalid (?:bearer token|oauth token|api key)\b|\bplease run \/login\b/i;
/** A report of a refused run checks the account's token at most this often (invariant 20): a loop of reports is one run. */
export const REFUSED_CHECK_MS = 5 * 60_000;
/** An account on its login whose subscription is off for a payment: when a run tries it again. */
const LOGIN_RETRY_MS = 6 * 3600_000;
const toMs = (sec?: number): number | null => (typeof sec === 'number' ? sec * (sec < 1e12 ? 1000 : 1) : null);

/**
 * Any window of a quota read at 100%: the five hours, the week, and the week of one model, which a probe on another model
 * would not see. That one comes in rate_limits.limits[] (`kind: "weekly_scoped"`, `percent`); seven_day_* are null by now.
 */
function windowFull(u: UsageReply): boolean {
  const limits = (u.raw as { rate_limits?: { limits?: { kind?: string; percent?: number | null }[] | null } | null } | null)?.rate_limits?.limits ?? [];
  return Math.max(u.fiveHour ?? 0, u.sevenDay ?? 0, ...limits.filter((l) => l.kind === 'weekly_scoped').map((l) => l.percent ?? 0)) >= 100;
}

/** An empty `expect` (the default account) asks for no particular account: any login matches. */
export function matchesExpect(email: string, expect: string): boolean {
  const e = email.trim().toLowerCase(), x = expect.trim().toLowerCase();
  if (!x) return true;
  return x.includes('@') ? e === x : e.split('@')[0] === x;
}

export class AccountManager {
  private store: Store;
  private cfg: HqConfig;
  private shifts: ShiftManager;
  private mailbox: Mailbox;
  private inbox: Inbox;
  private deps: Required<AccountDeps>;
  private pending = new Map<string, { lp: LoginProcess; askId: string; timer: NodeJS.Timeout; tries: number }>();
  private moving = new Set<string>();
  private starting = new Set<string>();

  constructor(store: Store, cfg: HqConfig, shifts: ShiftManager, mailbox: Mailbox, inbox: Inbox, deps: AccountDeps = {}) {
    this.store = store;
    this.cfg = cfg;
    this.shifts = shifts;
    this.mailbox = mailbox;
    this.inbox = inbox;
    this.deps = {
      usage: deps.usage ?? defaultUsage(cfg),
      profile: deps.profile ?? ((dir) => readProfile(dir, cfg.claudeHome)),
      // The pinned Claude Code (B.6), same binary the shifts run.
      login: deps.login ?? (async (dir, email) => {
        const { resolveClaudeBin } = (await import('@company/adapter' as string)) as { resolveClaudeBin: () => string };
        return spawnLogin(dir, email, resolveClaudeBin());
      }),
      probe: deps.probe ?? (async (token) => {
        const { resolveClaudeBin } = (await import('@company/adapter' as string)) as { resolveClaudeBin: () => string };
        return probeToken(token, resolveClaudeBin());
      }),
      loginState: deps.loginState ?? ((dir) => readLogin(dir ?? cfg.claudeHome)),
    };
    shifts.chooseAccount = (_identity, want) => this.choose(want);
    shifts.quotaParked = () => (this.parkedUntil() == null ? null : this.parkNote());
    mailbox.leaveBlocked = (row) => this.leaveBlocked(row);
    shifts.on('tokenDrift', (_row, e) => this.drift(e.account, e.message));
    // Replayed frames (reattach after an hq restart) are history, not a reason to switch now.
    shifts.on('frame', (row: ShiftRow, f: LoggedFrame, live?: boolean) => this.onFrame(row, f, live !== false));
    mailbox.onHqAnswer = (askId, answer) => {
      for (const [name, p] of this.pending) if (p.askId === askId) this.store.bg(this.onCode(name, answer), 'accounts.login');
    };
  }

  // ── registry ─────────────────────────────────────────────────────────────
  private def(name: string): AccountDef | undefined { return this.cfg.accounts.find((a) => a.name === name); }
  private dirOf(d: AccountDef): string | null { return d.managed ? join(this.cfg.stateDir, 'accounts', d.name) : null; }
  private get primary(): string { return this.cfg.accounts.find((a) => !a.managed)?.name ?? this.cfg.accounts[0]?.name ?? ''; }
  /** The owner of accounts (the charter's owner_reviews, tamar), read each time like error-watch.ts areaOwner; none: the manager. */
  private get owner(): string {
    return readCharter(this.cfg.companyDir, 'agent-company')?.ownerReviews.find((x) => x.doc === 'docs/invariants/accounts.md')?.reviewer ?? this.cfg.managerId;
  }
  /** The token hq holds for an account (setToken): the only login a shift runs on, on any machine. */
  tokenPath(name: string): string { return join(this.cfg.stateDir, 'accounts', name, 'oauth-token'); }

  /**
   * The access token of an account's login, for the live dictation (dictate-live.ts). Read from the file on every call and
   * never written, refreshed or kept: the CLI renews it every few hours. null = nothing to use now: no such account, the
   * wrong or a disabled one, no login, or a token that is over. The caller sends it to Anthropic only, and never logs it.
   */
  accessToken(name: string): { token: string; expiresAt: number } | null {
    const r = this.get(name);
    if (!r || r.health === 'wrong_account' || r.health === 'disabled') return null;
    try {
      const o = (JSON.parse(readFileSync(join(r.config_dir ?? this.cfg.claudeHome, '.credentials.json'), 'utf8')) as
        { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } } | null)?.claudeAiOauth;
      if (typeof o?.accessToken !== 'string' || !o.accessToken || typeof o.expiresAt !== 'number' || o.expiresAt <= this.store.now()) return null;
      return { token: o.accessToken, expiresAt: o.expiresAt };
    } catch { return null; }
  }

  /** Upsert the configured accounts. A managed one without credentials waits for a login. */
  sync(): void {
    for (const d of this.cfg.accounts) {
      const dir = this.dirOf(d);
      this.store.db.prepare(`INSERT INTO accounts (name, label, expect, config_dir, health) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET label = excluded.label, expect = excluded.expect, config_dir = excluded.config_dir`)
        .run(d.name, d.label, d.expect, dir, dir && !existsSync(join(dir, '.credentials.json')) ? 'needs_login' : 'unknown');
    }
    // A row no longer in hq.config.json (the default `claude` of before the accounts were configured) is not an
    // account: it would show as capacity anywhere that reads the table.
    const names = this.cfg.accounts.map((a) => a.name);
    if (names.length) this.store.db.prepare(`DELETE FROM accounts WHERE name NOT IN (${names.map(() => '?').join(',')})`).run(...names);
    // A login ask from before a restart has no `claude auth login` behind it any more: close it, don't let a code vanish.
    const stale = this.store.db.prepare(`SELECT id FROM asks WHERE from_identity = 'hq' AND id LIKE 'account-login-%' AND state IN ('open','escalated')`).all() as { id: string }[];
    for (const { id } of stale) {
      if ([...this.pending.values()].some((p) => p.askId === id)) continue;
      this.store.db.prepare(`UPDATE asks SET state = 'cancelled', answered_at = ? WHERE id = ?`).run(this.store.now(), id);
      this.inbox.resolveByRef('ask', id, 'dismissed');
    }
  }

  get(name: string): AccountRow | undefined {
    const r = this.store.db.prepare('SELECT * FROM accounts WHERE name = ?').get(name) as AccountRow | undefined;
    return r && this.current(r);
  }

  /** The percentages of windows that passed are not known any more (invariant 24): with no login to read by, they would stay forever. */
  private current(r: AccountRow): AccountRow {
    const now = this.store.now();
    return { ...r, five_hour_pct: inWindow(r.five_hour_pct, r.five_hour_resets_at, r.snapshot_at, FIVE_HOURS_MS, now),
      seven_day_pct: inWindow(r.seven_day_pct, r.seven_day_resets_at, r.snapshot_at, WEEK_MS, now) };
  }

  rows(): AccountRow[] {
    const names = this.cfg.accounts.map((a) => a.name);
    return (this.store.db.prepare('SELECT * FROM accounts').all() as AccountRow[])
      .filter((r) => names.includes(r.name)).map((r) => this.current(r)).sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
  }

  private set(name: string, f: Partial<AccountRow>): void {
    const keys = Object.keys(f);
    if (!keys.length) return;
    this.store.db.prepare(`UPDATE accounts SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE name = @name`).run({ ...f, name });
    this.store.emit('account.changed', null, { name, ...f });
  }

  // ── placement ────────────────────────────────────────────────────────────
  /** The CLI's own login is always usable (it is what every shift ran on before); a managed one only once verified, and
   *  then also with its login gone (invariant 24): shifts run on the token, the login only reads the profile and the quota.
   *  Never a duplicate: the same Claude account twice is one account's quota, not two. */
  usable(r: AccountRow, rows?: AccountRow[]): boolean {
    return (this.hasToken(r) || this.onLogin(r)) && r.health !== 'disabled' && (r.config_dir == null || r.health === 'ok' || (this.hasToken(r) && this.loginLost(r)))
      && !this.duplicateOf(r, rows);
  }
  /** Never given a token: its shifts run on its login (the CLI's own for the main account), as every shift did before tokens.
   *  Once it has one it runs on tokens only: one that is lost, refused or expired never falls back to a login. */
  onLogin(r: AccountRow): boolean { return !r.token_path; }
  /** A managed account whose login does not read now, and the last one that did was the account he asked for. */
  private loginLost(r: AccountRow): boolean { return r.health === 'needs_login' && !!r.email && matchesExpect(r.email, r.expect); }
  /** A token in hq's hands that has not expired (an expired one stopped the work 14 days after he was told). */
  hasToken(r: AccountRow): boolean { return !!r.token_path && !!r.token_sha && (r.expires_at == null || r.expires_at > this.store.now()); }
  /** What the app shows: an account blocked until a future time is not ok (invariant 7), whatever its login is. */
  shownHealth(r: AccountRow): string {
    if (r.health === 'ok' && !this.hasToken(r) && !this.onLogin(r)) return 'needs_token';
    return r.health === 'ok' && this.blocked(r) ? 'blocked' : r.health;
  }
  /** The account registered earlier (hq.config.json order) with the same account_uuid; the first one is the real one. */
  duplicateOf(r: Pick<AccountRow, 'name' | 'account_uuid'>, rows = this.rows()): AccountRow | undefined {
    if (!r.account_uuid) return undefined;
    const i = rows.findIndex((o) => o.name === r.name);
    return rows.slice(0, i < 0 ? rows.length : i).find((o) => o.account_uuid === r.account_uuid);
  }
  blocked(r: AccountRow): boolean { return r.blocked_until != null && r.blocked_until > this.store.now(); }
  /** Percent left in the tighter window. Unknown counts as full: no percentage ever stops work (dir-0003). */
  room(r: AccountRow): number { return 100 - Math.max(r.five_hour_pct ?? 0, r.seven_day_pct ?? 0); }

  pinned(): string | null { return this.store.getMeta(PIN_KEY) || null; }

  /** A window at 100% counts while its reset is ahead; a rejection counts until blocked_until. */
  full(r: AccountRow): boolean {
    const now = this.store.now();
    const at100 = (pct: number | null, reset: number | null) => (pct ?? 0) >= 100 && (reset == null || reset > now);
    return this.blocked(r) || at100(r.five_hour_pct, r.five_hour_resets_at) || at100(r.seven_day_pct, r.seven_day_resets_at);
  }

  /** When a full account takes work again (the latest of what holds it); null = unknown, or not full. */
  reopensAt(r: AccountRow): number | null {
    const now = this.store.now();
    const t = [this.blocked(r) ? r.blocked_until : null,
      (r.five_hour_pct ?? 0) >= 100 ? r.five_hour_resets_at : null,
      (r.seven_day_pct ?? 0) >= 100 ? r.seven_day_resets_at : null].filter((x): x is number => x != null && x > now);
    return t.length ? Math.max(...t) : null;
  }

  /** The accounts that are capacity: configured, connected, not a duplicate. */
  capacity(): AccountRow[] { const rows = this.rows(); return rows.filter((r) => this.usable(r, rows)); }

  /** Every account the company can run on is full: nothing starts until one resets. */
  allFull(): boolean { const c = this.capacity(); return c.length > 0 && c.every((r) => this.full(r)); }

  /** The account a run goes to now, if Claude has not refused it (blocked_until): null while every one is refused. */
  openAccount(): AccountRow | null { const r = this.pick(); return r && !this.blocked(r) ? r : null; }

  /** When the first refused account takes work again (its blocked_until); null when none is refused, or none is capacity. */
  firstReopen(): number | null {
    const t = this.capacity().filter((r) => this.blocked(r)).map((r) => r.blocked_until!);
    return t.length ? Math.min(...t) : null;
  }

  /** A move of this identity's shift to another account is under way (move). */
  isMoving(identity: string): boolean { return this.moving.has(identity); }

  /** What stopped on quota mid-work, one line each, for the owner's "all full" item (quota-stops.ts, task 3396). */
  stuckNote: () => string[] = () => [];

  /**
   * The account a run goes to. Never a blocked one while another is open (invariant 16), whatever the automation, the
   * pin or `want`: the automation off means a live shift is not moved, not that a run goes where it can only fail (21/11).
   * `skip`: accounts a run outside a shift was just refused on, before hq confirmed it (invariant 21). Left out of this
   * pick only, while another open account remains; with none, they stay in, since a try that fails beats a sure failure.
   */
  pick(want?: string, skip: readonly string[] = []): AccountRow | null {
    const cap = this.capacity();
    const rest = skip.length ? cap.filter((r) => !skip.includes(r.name)) : cap;
    const all = rest.some((r) => !this.blocked(r)) ? rest : cap;
    const open = all.filter((r) => !this.blocked(r));
    if (want) { const w = open.find((r) => r.name === want); if (w) return w; }
    if (!autoAccounts(this.store)) {
      return open.find((r) => r.name === this.pinned()) ?? open.find((r) => r.name === this.primary) ?? open[0]
        ?? all.find((r) => r.name === this.pinned()) ?? all.find((r) => r.name === this.primary) ?? all[0] ?? null;
    }
    const pin = open.find((r) => r.name === this.pinned());
    if (pin) return pin;
    if (!open.length) return [...all].sort((a, b) => (a.blocked_until ?? 0) - (b.blocked_until ?? 0))[0] ?? null;
    return [...open].sort((a, b) => this.room(b) - this.room(a)
      || (a.seven_day_resets_at ?? Infinity) - (b.seven_day_resets_at ?? Infinity))[0]!;
  }

  /**
   * The account a run goes to, with its token (#398), or its login when it never had one. The file must still be what hq wrote (its sha): anything else is
   * drift, the owner of accounts hears it, and the next account is tried.
   */
  choose(want?: string, skip?: readonly string[]): AccountChoice | null {
    for (let i = 0; i <= this.cfg.accounts.length; i++) {
      const r = this.pick(want, skip);
      if (!r) { this.watchNone(); return null; }
      if (!r.token_path) {
        // A directory from before a name was added to SHARED gets it here, not only at its next login.
        if (r.config_dir) this.prepareDir(r.config_dir);
        return { name: r.name, tokenFile: null, tokenSha: null, configDir: r.config_dir };
      }
      let sha: string | null = null;
      try { sha = sha256(readFileSync(r.token_path)); } catch { /* gone: drift too */ }
      if (sha === r.token_sha) return { name: r.name, tokenFile: r.token_path, tokenSha: r.token_sha, configDir: null };
      this.drift(r.name, `הטוקן של ${r.label} ב-${r.token_path} ${sha ? 'שונה מזה ש-hq כתב' : 'חסר'}`);
    }
    return null;
  }

  /** The token is not what hq holds: the account stops taking runs until a new one comes in (setToken), and tamar hears. */
  drift(name: string, why: string): void {
    const r = this.get(name);
    if (!r) return;
    this.set(name, { token_sha: null, health: 'needs_token', note: `${why}. צריך להכניס טוקן מחדש.` });
    this.store.emit('account.token_drift', null, { name, why });
    this.mailbox.tell({ msg_id: `account-token-drift-${name}-${this.store.now()}`, from: 'hq', to: this.owner, priority: 'now',
      body: `drift בטוקן של החשבון ${r.label}: ${why}. החשבון לא מקבל משמרות עד שנכניס טוקן מחדש (\`company account-token ${name} <קובץ>\`).` });
    this.watchNone();
  }

  view() {
    const active = this.pick()?.name ?? null;
    const counts = new Map<string, number>();
    for (const s of this.shifts.active()) if (s.kind !== 'foreign') counts.set(s.account ?? this.primary, (counts.get(s.account ?? this.primary) ?? 0) + 1);
    const rows = this.rows();
    return {
      pinned: this.pinned(), active,
      accounts: rows.map((r) => ({
        name: r.name, label: r.label, email: r.email, plan: r.plan, health: this.shownHealth(r), note: r.note, verified_at: r.verified_at,
        token: r.token_path ? { ready: this.hasToken(r), expires_at: r.expires_at, estimated: !!r.expires_estimated } : null,
        managed: r.config_dir != null, usable: this.usable(r, rows), blocked_until: this.blocked(r) ? r.blocked_until : null,
        duplicate_of: this.duplicateOf(r, rows)?.name ?? null,
        five_hour_pct: r.five_hour_pct, seven_day_pct: r.seven_day_pct, five_hour_resets_at: r.five_hour_resets_at,
        seven_day_resets_at: r.seven_day_resets_at, snapshot_at: r.snapshot_at, room: this.room(r), shifts: counts.get(r.name) ?? 0,
        login_pending: this.pending.has(r.name),
      })),
    };
  }

  /** "כולם ל-X" (null = automatic). New runs go to X; idle shifts move now, busy ones at their next turn boundary. */
  setPinned(name: string | null): void {
    if (name) {
      const r = this.get(name);
      if (!r || !this.def(name)) throw new Error(`אין חשבון ${name}`);
      const dup = this.duplicateOf(r);
      if (dup) throw new Error(`${r.label} הוא אותו חשבון כמו ${dup.label}`);
      if (!this.usable(r)) throw new Error(`החשבון ${r.label} עוד לא מחובר`);
      this.store.setMeta(PIN_KEY, name);
    } else this.store.setMeta(PIN_KEY, '');
    this.store.emit('account.pinned', null, { name });
    if (name) for (const s of this.shifts.active()) if (!s.in_turn) this.store.bg(this.follow(s), 'accounts.follow');
  }

  private async follow(row: ShiftRow): Promise<void> {
    if (this.cfg.codexLean || row.account === 'codex') return;
    const pin = this.pinned();
    if (!pin || row.kind === 'foreign' || (row.account ?? this.primary) === pin || row.state !== 'live') return;
    const r = this.get(pin);
    if (!r || !this.usable(r) || this.blocked(r)) return;
    const o = this.mailbox.names.owner;
    await this.move(row, pin, `${o.name} ${g(o, 'העביר', 'העבירה')} את כולם לחשבון ${r.label}.`);
  }

  // ── automatic switch ─────────────────────────────────────────────────────
  private onFrame(row: ShiftRow, f: LoggedFrame, live: boolean): void {
    if (f.t === 'lifecycle' && f.state === 'idle') { if (live) this.store.bg(this.follow(row), 'accounts.follow'); return; }
    if (f.t === 'event' && f.ev.kind === 'result' && f.ev.isError && SUBSCRIPTION_DISABLED.test(f.ev.text ?? '')) {
      // A replayed one (reattach after a restart) is history: the subscription may be back since.
      if (live) this.disable(row.account ?? this.primary, f.ev.text ?? '', row);
      return;
    }
    if (f.t !== 'event' || f.ev.kind !== 'rate_limit') return;
    const ev = f.ev as { status?: string; resetsAt?: number; rateLimitType?: string; fiveHour?: number; sevenDay?: number };
    const name = row.account ?? this.primary;
    const r = this.get(name);
    if (!r) return;
    const now = this.store.now();
    const pct = (v?: number) => (typeof v === 'number' ? Math.round(v * 1000) / 10 : undefined);
    // Each percentage with the reset of its own window: with no login, these frames are all that is read. One this frame
    // does not give, with no reset known, is not carried on: snapshot_at moves with every frame, so it would never pass.
    const fields: Partial<AccountRow> = { snapshot_at: now };
    const resetOf = (type: string) => (ev.rateLimitType === type ? toMs(ev.resetsAt) : null);
    if (pct(ev.fiveHour) != null) {
      fields.five_hour_pct = pct(ev.fiveHour)!;
      fields.five_hour_resets_at = resetOf('five_hour') ?? ((r.five_hour_resets_at ?? 0) > now ? r.five_hour_resets_at : null);
    } else if (r.five_hour_pct != null && r.five_hour_resets_at == null) fields.five_hour_pct = null;
    if (pct(ev.sevenDay) != null) {
      fields.seven_day_pct = pct(ev.sevenDay)!;
      fields.seven_day_resets_at = resetOf('seven_day') ?? resetAhead(r.seven_day_resets_at, now);
    } else if (r.seven_day_pct != null && r.seven_day_resets_at == null) fields.seven_day_pct = null;
    if (ev.status !== 'rejected') { if (live) this.set(name, fields); return; }
    const until = toMs(ev.resetsAt) ?? this.store.now() + 3600_000;
    // A replayed rejection (reconnect after an hq restart) still counts while its window is open; the next
    // sweep's rebalance() moves the shift. Live: move it now.
    if (!live) { if (until > this.store.now()) this.set(name, { blocked_until: until }); return; }
    fields.blocked_until = until;
    this.set(name, fields);
    this.store.emit('account.exhausted', row.identity, { account: name, until, shift: row.id });
    this.watchFull();
    if (this.store.automationOn('accounts')) this.store.bg(this.switchAway(row), 'accounts.switch');
  }

  /**
   * A run outside a shift (bin/claude in a service, through choose) that Claude refused (invariant 20). A report comes
   * from a key a service holds, and may be the service's own mistake, so it is only a reason to check: one run on the
   * account's token (probe), at most one per account per REFUSED_CHECK_MS, and only what that run shows counts.
   * rate_limit: the run is rejected too → blocked as a shift's rejection blocks it (onFrame), until the reset the report
   * names, else an hour, never more than a week. auth: the run fails on its login too → needs_token
   * without its sha (as drift), and the owner of accounts hears.
   */
  async refused(name: string, why: 'rate_limit' | 'auth', until?: number): Promise<{ account: string; blocked_until: number | null; health: string; checked: boolean }> {
    const r = this.get(name);
    if (!r) throw new Error(`אין חשבון ${name}`);
    const now = this.store.now();
    const last = this.checkedAt.get(name) ?? -Infinity;
    let checked = false;
    if (!this.checking.has(name) && now - last >= REFUSED_CHECK_MS && r.token_path && this.hasToken(r)) {
      this.checking.add(name);
      this.checkedAt.set(name, now);
      checked = true;
      try {
        let token: string | null = null;
        try { token = readFileSync(r.token_path, 'utf8').trim(); } catch { /* gone: choose finds the drift */ }
        let p: TokenProbe | null = null;
        if (token) { try { p = await this.deps.probe(token); } catch { /* no answer: nothing is confirmed */ } }
        const confirmed = !!p && (why === 'rate_limit' ? p.status === 'rejected' : !!p.error && AUTH_FAILED.test(p.error));
        this.store.emit('account.refused', null, { account: name, why, confirmed });
        if (confirmed && why === 'rate_limit') {
          // Not the probe's reset: it names the weekly window whichever window refused, and a five-hour one would hold days.
          const named = toMs(until);
          const at = Math.min(named != null && named > now ? named : now + 3600_000, now + 7 * 24 * 3600_000);
          if (at > (this.get(name)!.blocked_until ?? 0)) this.set(name, { blocked_until: at });
          this.store.emit('account.exhausted', null, { account: name, until: at, shift: null, outside: true });
          this.watchFull();
        } else if (confirmed && this.get(name)!.health !== 'needs_token') {
          // As drift: without its sha it is no token (hasToken), so the main account, which has no config dir, stops too.
          this.set(name, { token_sha: null, health: 'needs_token', note: `הטוקן נדחה (${p!.error!.slice(0, 120)})` });
          this.mailbox.tell({ msg_id: `account-token-refused-${name}-${now}`, from: 'hq', to: this.owner, priority: 'now',
            body: `הטוקן של החשבון ${r.label} נדחה בריצה מחוץ למשמרת, ובדיקה על הטוקן אישרה: "${p!.error!.slice(0, 200)}". החשבון לא מקבל משמרות עד טוקן חדש (\`company account-token ${name} <קובץ>\`).` });
          this.watchNone();
        }
      } finally { this.checking.delete(name); }
    }
    const a = this.get(name)!;
    return { account: name, blocked_until: this.blocked(a) ? a.blocked_until : null, health: this.shownHealth(a), checked };
  }
  private checking = new Set<string>();
  private checkedAt = new Map<string, number>();

  /**
   * "Your organization has disabled Claude subscription access" (07/11): the subscription is off for a payment. The account
   * is `disabled` (no shift goes to it), the manager hears it at once, since paying is his to do, and a live shift moves.
   * It comes back by itself once a probe on its token runs again (refresh).
   */
  disable(name: string, text: string, row: ShiftRow | null): void {
    const r = this.get(name);
    if (!r || name === 'codex') return;
    const now = this.store.now();
    if (this.onLogin(r)) {
      // No token to probe it back with: out for a few hours, then a run tries it again.
      if (!this.blocked(r)) {
        this.set(name, { blocked_until: now + LOGIN_RETRY_MS, note: `המנוי של החשבון נחסם, צריך תשלום (${text.slice(0, 120)})` });
        this.store.emit('account.disabled', row?.identity ?? null, { account: name, shift: row?.id ?? null });
        this.mailbox.tell({ msg_id: `account-disabled-${name}-${now}`, from: 'hq', to: this.cfg.managerId, priority: 'now',
          body: `חשבון ${r.label} נחסם, צריך תשלום. Claude עונה: "${text.slice(0, 200)}". משמרת תנסה אותו שוב רק בעוד כמה שעות. זו פעולה של ${this.mailbox.names.owner.name}.` });
        this.watchFull();
      }
    } else if (r.health !== 'disabled') {
      this.set(name, { health: 'disabled', note: `המנוי של החשבון נחסם, צריך תשלום (${text.slice(0, 120)})` });
      this.store.emit('account.disabled', row?.identity ?? null, { account: name, shift: row?.id ?? null });
      this.mailbox.tell({ msg_id: `account-disabled-${name}-${this.store.now()}`, from: 'hq', to: this.cfg.managerId, priority: 'now',
        body: `חשבון ${r.label} נחסם, צריך תשלום. Claude עונה: "${text.slice(0, 200)}". שום משמרת לא תעלה עליו עד שהוא חוזר, ואני בודק אותו בכל קריאת מכסה. זו פעולה של ${this.mailbox.names.owner.name}.` });
      this.watchFull();
    }
    if (row && this.store.automationOn('accounts')) this.store.bg(this.switchAway(row), 'accounts.switch');
  }

  /** The shift's account ran out: resume the same session on the account with the most room, if there is one. */
  async switchAway(row: ShiftRow): Promise<string | null> {
    if (!autoAccounts(this.store) || this.cfg.codexLean || row.account === 'codex') return null;
    const from = this.get(row.account ?? this.primary);
    const next = this.pick();
    // Everyone is blocked: the shift parks; the board shows "חסום: מכסה" until the reset.
    if (!next || next.name === from?.name || this.blocked(next)) return null;
    await this.move(row, next.name, `המכסה של החשבון ${from?.label ?? row.account} נגמרה.`);
    return next.name;
  }

  /**
   * A message for a live shift, not in a turn, on a blocked account (invariant 16): it cannot take that turn there, so the
   * shift comes up on an open account, same session, whatever the automation says (that one decides only the moves hq
   * starts on its own: switchAway, rebalance, follow). `moved`: the message waits for the new shift's `live`. `park`: every
   * account is blocked, and the message waits, never sent into a turn that can only fail (invariant 17). null: delivered as
   * before. A move that fails with the shift still up stops it: it cannot work there, and the wake brings it up on an open
   * account through `request`, whose worktree check fails visibly if it must (never a park with no bound).
   */
  async leaveBlocked(row: ShiftRow): Promise<{ moved: true } | { park: string } | null> {
    if (this.cfg.codexLean || row.account === 'codex' || row.kind === 'foreign' || row.state !== 'live') return null;
    const from = this.get(row.account ?? this.primary);
    if (!from || !this.blocked(from)) return null;
    if (this.moving.has(row.identity)) return { moved: true };
    const next = this.pick();
    // No capacity at all is invariant 12 (watchNone), not a park: delivered as before.
    if (!next) return null;
    // Everyone is blocked by the meter: delivered as before. A real refusal shows as the run's error, and credit he adds works (26/11).
    if (this.blocked(next) || next.name === from.name) return null;
    const why = `המכסה של החשבון ${from.label} נגמרה.`;
    try { if (await this.move(row, next.name, why)) return { moved: true }; }
    catch (e) {
      // Stopped and not up again: move queued a wake for it, which brings this message too.
      const cur = this.shifts.current(row.identity);
      if (!cur) return { moved: true };
      if (cur.id !== row.id || cur.started_at !== row.started_at) return null;
      try { await this.shifts.stop(cur.id, 'account_switch', cur.started_at); }
      catch { return { park: `${why} המעבר לחשבון ${next.label} נכשל (${(e as Error).message.slice(0, 120)}), מנסים שוב` }; }
      this.store.emit('account.switch_failed', cur.identity, { from: cur.account, to: next.name, shift: cur.id, error: (e as Error).message, stopped: true });
      this.mailbox.tell({ msg_id: `account-switch-${cur.id}-${cur.started_at}-wake`, from: 'hq', to: cur.identity, priority: 'next',
        body: `${why} המשמרת נעצרה כדי לעבור לחשבון אחר, ועולה שוב עם ההודעה הזו, על אותו סשן. המשך מאיפה שעצרת.` });
      return { moved: true };
    }
    // Nothing moved (the shift changed under it, or another move holds it): delivered as before, never left with no wake.
    return this.moving.has(row.identity) ? { moved: true } : null;
  }

  /**
   * Every account that is capacity is blocked (invariant 17): no run starts until the first one reopens, at the time
   * returned. Not "no account to run on" (invariant 12, watchNone): with no capacity at all this is null.
   */
  parkedUntil(): number | null {
    // רן 26/11: work never parks on the meter. At 100% he adds credit and the runs go on, as before #611.
    return null;
  }

  /** What holds a parked message, for its sender (messages.error): which accounts ran out and when the first reopens. */
  parkNote(): string {
    const until = this.parkedUntil();
    const names = this.capacity().filter((r) => this.blocked(r)).map((r) => r.label).join(', ');
    return `המכסה נגמרה בכל החשבונות (${names})${until ? `, והראשון נפתח ${whenLocal(until, this.store.now(), readTimeZone(this.cfg.companyDir))}` : ''}`;
  }

  /** Stop at the turn boundary and --resume the same session id on `to` (B.7 "החלפה באמצע"). */
  async move(row: ShiftRow, to: string, why: string): Promise<boolean> {
    if (this.cfg.codexLean || row.account === 'codex') return false;
    if (this.moving.has(row.identity)) return false;
    this.moving.add(row.identity);
    try {
      const cur = this.shifts.get(row.id);
      if (!cur || cur.state !== 'live' || cur.started_at !== row.started_at) return false;
      // A conversation with a finished worker is not carried over: what it did not answer goes to its team lead (mailbox.ts).
      if (cur.kind === 'chat') return false;
      // On its node's own login, and the account asked for has no token to take there: it would come up where it is.
      const target = this.get(to);
      if (onNodeLogin(cur.account) && target && this.onLogin(target)) return false;
      // One lock for stop + resume: nothing can start this identity in between. The task's worktree comes from
      // the shift manager (taskCwd), same as any resume.
      let next: ShiftRow | null;
      try {
        next = await this.shifts.relaunch(cur.id, 'account_switch', cur.started_at, { reason: 'account_switch', kind: cur.kind,
          taskId: cur.task_id, account: to });
      } catch (e) {
        // Stopped and not started again: a message waits for it, and its delivery wakes it (on any open account, or
        // once its worktree is back). Never a task left with no shift and nothing queued to wake it.
        if (!this.shifts.current(cur.identity)) {
          this.store.emit('account.switch_failed', cur.identity, { from: cur.account, to, shift: cur.id, error: (e as Error).message });
          this.mailbox.tell({ msg_id: `account-switch-${cur.id}-${cur.started_at}-wake`, from: 'hq', to: cur.identity, priority: 'next',
            body: `${why} המשמרת נעצרה כדי לעבור לחשבון אחר, ועולה שוב עם ההודעה הזו, על אותו סשן. המשך מאיפה שעצרת.` });
        }
        throw e;
      }
      if (!next) return false;
      const label = this.get(to)?.label ?? to;
      this.store.emit('account.switched', cur.identity, { from: cur.account, to, shift: next.id, why });
      this.mailbox.tell({ msg_id: `account-switch-${next.id}-${next.started_at}`, from: 'hq', to: cur.identity, priority: 'next',
        body: `${why} המשמרת עברה לחשבון ${label}, על אותו סשן. המשך מאיפה שעצרת.` });
      return true;
    } finally {
      this.moving.delete(row.identity);
    }
  }

  // ── quota ────────────────────────────────────────────────────────────────
  /** get_usage per usable account (B.7: every 10 minutes, no inference). */
  async refresh(): Promise<void> {
    for (const r of this.rows()) {
      if (this.usable(r) && await this.readUsage(r)) await this.recheckBlocked(r.name);
    }
    await this.recheckDisabled();
    this.remindExpiry();
    this.watchFull();
    this.store.emit('accounts.quota', null, { full: this.allFull() });
    if (this.store.automationOn('accounts')) await this.rebalance();
  }

  /** get_usage of one account, from its config dir here (a setup token reads no quota). true: it read, and no window is full. */
  private async readUsage(r: AccountRow): Promise<boolean> {
    // Nothing to read by (watchLogins told its owner): what the shifts' own frames say stays.
    if (this.deps.loginState(r.config_dir).state === 'empty') return false;
    try {
      const u = await this.deps.usage({ name: r.name, configDir: r.config_dir });
      // get_usage with no login answers with no numbers, not with an error: not a read, and it erases nothing.
      if (u.fiveHour == null && u.sevenDay == null) {
        if (!r.note) this.set(r.name, { note: `${QUOTA_FAILED} אין מספרים בתשובה` });
        return false;
      }
      const five = ms(u.resetsAt.fiveHour), seven = ms(u.resetsAt.sevenDay);
      // As it is now, not as it was before the read: a rejection may have come while it waited.
      const cur = this.get(r.name)!;
      // The latest of what holds it: a full five hours does not shorten a longer rejection (recheckBlocked opens one that is over).
      const held = [(u.fiveHour ?? 0) >= 100 ? five : null, (u.sevenDay ?? 0) >= 100 ? seven : null, this.blocked(cur) ? cur.blocked_until : null]
        .filter((x): x is number => x != null);
      this.set(r.name, { five_hour_pct: u.fiveHour, seven_day_pct: u.sevenDay, five_hour_resets_at: five, seven_day_resets_at: seven ?? resetAhead(r.seven_day_resets_at, this.store.now()),
        snapshot_at: this.store.now(), blocked_until: held.length ? Math.max(...held) : null,
        // A failed read from before is no longer true.
        ...(r.note?.startsWith(QUOTA_FAILED) ? { note: null } : {}) });
      return !windowFull(u);
    } catch (e) {
      this.set(r.name, { note: `${QUOTA_FAILED} ${(e as Error).message.slice(0, 160)}` });
      return false;
    }
  }

  /**
   * A blocked account whose quota just read as free (invariant 26): he reset it at claude.ai (24/12), days before its
   * blocked_until. The percentage alone may lag behind a real refusal, so one run on its token decides (probe), and only
   * `allowed` opens it. No answer, or a refusal: it stays blocked, and the next sweep asks again.
   */
  private async recheckBlocked(name: string): Promise<void> {
    const r = this.get(name)!;
    if (!this.blocked(r) || !r.token_path || this.checking.has(name)) return;
    this.checking.add(name);
    try {
      let p: TokenProbe;
      try { p = await this.deps.probe(readFileSync(r.token_path, 'utf8').trim()); } catch { return; }
      if (p.error || !p.status?.startsWith('allowed')) return;
      // A rejection with another reset that came while the probe ran is newer than its answer.
      if (this.get(name)!.blocked_until !== r.blocked_until) return;
      this.set(name, { blocked_until: null });
      this.store.emit('account.reopened', null, { account: name, was: r.blocked_until });
    } finally { this.checking.delete(name); }
  }

  /** A disabled account (its subscription off) back once a probe on its token runs: the manager hears it is back. */
  private async recheckDisabled(): Promise<void> {
    for (const r of this.rows()) {
      if (r.health !== 'disabled' || !r.token_path) continue;
      let p: TokenProbe;
      try { p = await this.deps.probe(readFileSync(r.token_path, 'utf8').trim()); } catch { continue; }
      if (p.error || p.sevenDayResetsAt == null) continue;
      this.set(r.name, { health: 'unknown', note: null });
      const v = await this.verify(r.name);
      this.store.emit('account.enabled', null, { account: r.name });
      this.mailbox.tell({ msg_id: `account-enabled-${r.name}-${this.store.now()}`, from: 'hq', to: this.cfg.managerId, priority: 'next', fyi: this.usable(v),
        body: `חשבון ${r.label} פתוח שוב: המנוי חזר${this.usable(v) ? ', והוא מקבל משמרות.' : `, אבל ${v.note ?? 'הוא עוד לא תקין'}.`}` });
    }
  }

  /** 14 days before a token expires, the owner of accounts (tamar) hears it once: a new one is `claude setup-token`. */
  private remindExpiry(): void {
    const now = this.store.now();
    const tz = readTimeZone(this.cfg.companyDir);
    for (const r of this.rows()) {
      if (!r.token_path || r.expires_at == null || r.expiry_told_at != null || r.expires_at - now > EXPIRY_WARN_MS) continue;
      this.set(r.name, { expiry_told_at: now });
      this.mailbox.tell({ msg_id: `account-token-expiry-${r.name}-${r.expires_at}`, from: 'hq', to: this.owner, priority: 'next',
        body: `הטוקן של החשבון ${r.label} ${r.expires_at > now ? `פג ${whenLocal(r.expires_at, now, tz)}` : 'פג'}${r.expires_estimated ? ' (הערכה: שנה מיום שנוצר)' : ''}. `
          + `צריך טוקן חדש: \`claude setup-token\` בהתחברות של ${r.expect}, ואז \`company account-token ${r.name} <קובץ>\`.` });
    }
  }

  /**
   * A token for an account, from the API or `company account-token` (#398), never by hand. It is the account's when one
   * tiny run on it names the account's own weekly reset (each account resets at its own time; a setup token reads no
   * profile). Then it is written here (600) and every shift of the account runs on it, on any machine.
   * expiresAt: a token from before, whose real expiry nobody wrote down (its file's mtime + a year, `estimated`).
   */
  async setToken(name: string, token: string, opts: { expiresAt?: number; estimated?: boolean } = {}): Promise<AccountRow> {
    const t = token.trim();
    if (!this.def(name)) throw new Error(`אין חשבון ${name}`);
    if (!/^[\w.~+/=-]{20,}$/.test(t)) throw new Error('זה לא נראה כמו טוקן של claude setup-token');
    let r = this.get(name)!;
    const now = this.store.now();
    // A weekly reset that passed (an account not read since it lost its token) is read again, and if still not known,
    // its next one (resetAhead).
    if ((r.seven_day_resets_at == null || r.seven_day_resets_at <= now) && r.health !== 'disabled') { await this.readUsage(r); r = this.get(name)!; }
    const own = resetAhead(r.seven_day_resets_at, now);
    const p = await this.deps.probe(t);
    if (p.error && SUBSCRIPTION_DISABLED.test(p.error)) throw new Error(`המנוי של החשבון שמאחורי הטוקן חסום: ${p.error.slice(0, 160)}`);
    if (p.error || p.sevenDayResetsAt == null) throw new Error(`הטוקן לא עבד: ${(p.error ?? 'אין זמן איפוס שבועי בתשובה').slice(0, 200)}`);
    const near = (x: number | null) => x != null && Math.abs(x - p.sevenDayResetsAt!) <= RESET_MATCH_MS;
    const other = this.rows().find((o) => o.name !== name && near(resetAhead(o.seven_day_resets_at, now)));
    // An account whose reset is not known (no token, so its quota was never read; task 1837) has none to match: the
    // token is its own when its reset is no other account's.
    if (own != null && !near(own)) {
      throw new Error(other ? `הטוקן שייך לחשבון ${other.label}, לא ל-${r.label}.`
        : `הטוקן לא של ${r.label}: האיפוס השבועי שלו ${new Date(p.sevenDayResetsAt).toISOString()}, של ${r.label} ${new Date(own).toISOString()}.`);
    }
    if (other) {
      throw new Error(own == null ? `הטוקן שייך לחשבון ${other.label}, לא ל-${r.label} (או שלשניהם אותו זמן איפוס שבועי, ואז אי אפשר לדעת של מי הוא).`
        : `ל-${r.label} ול-${other.label} אותו זמן איפוס שבועי, ואי אפשר לדעת של מי הטוקן. נסה שוב אחרי האיפוס.`);
    }
    const file = this.tokenPath(name);
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, `${t}\n`, { mode: 0o600 });
    chmodSync(`${file}.tmp`, 0o600);
    renameSync(`${file}.tmp`, file);
    this.set(name, { token_path: file, token_sha: sha256(readFileSync(file)), expires_at: opts.expiresAt ?? now + YEAR_MS,
      expires_estimated: opts.estimated ? 1 : 0, expiry_told_at: null, seven_day_resets_at: p.sevenDayResetsAt,
      // The percentage as it is now (current): one of a week that passed does not become the new week's.
      seven_day_pct: this.get(name)!.seven_day_pct,
      // A run on it just worked: a rejection from before is not true any more.
      ...(p.status?.startsWith('allowed') ? { blocked_until: null } : {}),
      // What said there is no token is not true any more, with or without a config dir to verify by.
      ...(r.health === 'needs_token' ? { health: 'unknown' } : {}),
      ...(TOKEN_MISSING.test(r.note ?? '') ? { note: null } : {}) });
    this.store.emit('account.token', null, { name, expires_at: opts.expiresAt ?? now + YEAR_MS, estimated: !!opts.estimated });
    if (this.get(name)!.health !== 'disabled') await this.verify(name);
    this.watchFull();
    return this.get(name)!;
  }

  /** Each account as the home shows it (home.ts): both windows, when they reset, and whether it is full now. */
  quota() {
    const rows = this.rows();
    return rows.filter((r) => !this.duplicateOf(r, rows)).map((r) => ({
      name: r.name, label: r.label, usable: this.usable(r, rows), full: this.full(r), reopens_at: this.reopensAt(r),
      five_hour_pct: r.five_hour_pct, seven_day_pct: r.seven_day_pct, five_hour_resets_at: r.five_hour_resets_at,
      seven_day_resets_at: r.seven_day_resets_at, snapshot_at: r.snapshot_at,
    }));
  }

  /**
   * All accounts full → one urgent incident for the owner (task 986: the manager is down with everyone else, so this
   * one is his, inbox.ts managerDown), with when the first one reopens, in his time.
   * It stays one item while it lasts (new words if the times move), closes by itself once an account takes work
   * again, and then he gets a short message that we are back. Part of the `accounts` automation.
   */
  watchFull(): void {
    this.expireTokens();
    this.watchLogins();
    this.watchNone();
    // An account open again: what waited on quota goes now (invariant 17), whatever the automation.
    if (this.parkedUntil() == null) this.store.bg(this.mailbox.retryParked(), 'mailbox.retryParked');
    const now = this.store.now();
    const since = Number(this.store.getMeta(ALL_FULL_META) || 0);
    // Turned off: nothing is read any more, so an open item would only grow stale. It closes without a "חזרנו".
    if (!this.store.automationOn('accounts')) {
      if (since) { this.store.setMeta(ALL_FULL_META, ''); this.inbox.resolveByRef('incident', ALL_FULL_REF, 'dismissed'); }
      return;
    }
    const cap = this.capacity();
    const tz = readTimeZone(this.cfg.companyDir);
    if (this.allFull()) {
      const times = cap.map((r) => this.reopensAt(r)).filter((x): x is number => x != null);
      const first = times.length ? Math.min(...times) : null;
      const title = first ? `כל החשבונות של Claude מלאים, והעבודה עומדת עד ${whenLocal(first, now, tz)}` : 'כל החשבונות של Claude מלאים, והעבודה עומדת';
      const pct = (v: number | null) => (v == null ? 'לא ידוע' : `${Math.round(v)}%`);
      const body = [
        ...cap.map((r) => { const at = this.reopensAt(r); return `- ${r.label}: 5 שעות ${pct(r.five_hour_pct)}, שבועי ${pct(r.seven_day_pct)}. ${at ? `נפתח ${whenLocal(at, now, tz)}` : 'שעת האיפוס לא ידועה'}.`; }),
        // An account that is not capacity (waiting for a login) is named too: the title speaks of all of them.
        ...this.rows().filter((r) => !cap.some((c) => c.name === r.name) && !this.duplicateOf(r)).map((r) => `- ${r.label}: לא מחובר.`),
        ...((stuck) => (stuck.length ? ['', 'נעצרו באמצע עבודה, וממשיכים לבד כשחשבון נפתח:', ...stuck] : []))(this.stuckNote()),
        '',
        'שום משימה לא מתחילה עד שחשבון נפתח. כשזה קורה הפריט נסגר לבד ותגיע הודעה.',
      ].join('\n');
      if (!since) {
        this.store.setMeta(ALL_FULL_META, String(now));
        // One at a time is the meta key's job; no dedupe key, so a new episode in the same millisecond is still new.
        this.inbox.add({ kind: 'incident', urgency: 'urgent', from_identity: this.cfg.managerId, ref: ALL_FULL_REF, title, body });
        this.store.emit('accounts.all_full', null, { reopens_at: first });
      } else {
        const open = this.inbox.open().find((i) => i.kind === 'incident' && i.ref === ALL_FULL_REF);
        if (open && (open.title !== title || open.body !== body)) this.inbox.updateByRef('incident', ALL_FULL_REF, { title, body });
      }
      return;
    }
    // Back means an account takes work: none usable at all (every login lost) is not back.
    if (!since || !cap.some((r) => !this.full(r))) return;
    this.store.setMeta(ALL_FULL_META, '');
    this.inbox.resolveByRef('incident', ALL_FULL_REF);
    const back = cap.find((r) => !this.full(r));
    const h = Math.round((now - since) / 3600_000);
    const stood = h >= 1 ? ` (עמדנו ${h === 1 ? 'שעה' : h === 2 ? 'שעתיים' : `${h} שעות`})` : '';
    this.mailbox.tell({ msg_id: `${ALL_FULL_REF}-back-${now}`, from: this.cfg.managerId, to: OWNER, priority: 'now',
      body: `חזרנו: ${back ? `החשבון ${back.label} פתוח שוב` : 'יש שוב חשבון פתוח'}, והעבודה ממשיכה${stood}.` });
    this.store.emit('accounts.back', null, { account: back?.name ?? null, since });
  }

  /**
   * A token that expired since the last check: not ok any more, and its owner hears it now, on the sweep (watchFull runs
   * every sweep, the automation on or off), not at the next restart. The main account has no config dir, so the sweep's
   * identity check (hq.ts) never reaches it.
   */
  private expireTokens(): void {
    const now = this.store.now();
    for (const r of this.rows()) {
      if (!r.token_path || r.expires_at == null || r.expires_at > now || r.health === 'needs_token' || r.health === 'disabled') continue;
      this.set(r.name, { health: 'needs_token', note: 'הטוקן פג' });
      this.store.emit('account.token_expired', null, { name: r.name, expires_at: r.expires_at });
      this.mailbox.tell({ msg_id: `account-token-expired-${r.name}-${r.expires_at}`, from: 'hq', to: this.owner, priority: 'now',
        body: `הטוקן של החשבון ${r.label} פג, והוא לא מקבל משמרות. טוקן חדש: \`claude setup-token\` בהתחברות של ${r.expect}, ואז \`company account-token ${r.name} <קובץ>\`.` });
    }
  }

  /**
   * The logins hq reads the profile and the quota by (invariant 23): ~/.claude here and each managed config dir. The owner
   * of accounts hears once LOGIN_WARN_MS before one expires, and at once, once per fall, when it expired or the CLI emptied
   * it. Only on this machine: ~/.claude on a node is empty on purpose. Reads the file, never writes it (dir-0016).
   */
  private watchLogins(): void {
    const now = this.store.now();
    const tz = readTimeZone(this.cfg.companyDir);
    const dirs = new Set<string | null>();
    for (const r of this.rows()) {
      if (dirs.has(r.config_dir)) continue;
      dirs.add(r.config_dir);
      const l = this.deps.loginState(r.config_dir);
      if (l.state === 'unknown') continue;
      const key = `${LOGIN_META}${r.name}`;
      const was = JSON.parse(this.store.getMeta(key) || '{}') as LoginTold;
      const save = (t: LoginTold) => this.store.setMeta(key, JSON.stringify(t));
      const expired = l.expiresAt != null && l.expiresAt <= now;
      const where = r.config_dir ?? '~/.claude בשרת הראשי';
      const fix = r.config_dir ? `התחברות חדשה: \`POST /api/accounts/${r.name}/login\`` : `התחברות חדשה: \`claude auth login\` בשרת הראשי, כ-${r.expect}`;
      if (l.state === 'alive' && !expired) {
        // Back (or connected by hand): the profile is read again now, which clears the note and `needs_login`.
        if (was.down != null || (r.health === 'needs_login' && !this.pending.has(r.name))) this.store.bg(this.verify(r.name), 'accounts.verify');
        const soon = l.expiresAt != null && l.expiresAt - now <= LOGIN_WARN_MS
          // The same login's expiry may move a little between refreshes; a new login's is weeks later.
          && (was.warned == null || l.expiresAt - was.warned > 24 * 3600_000);
        if (!was.seen || was.down != null || soon) save({ seen: true, warned: soon ? l.expiresAt! : was.warned });
        if (soon) {
          this.mailbox.tell({ msg_id: `account-login-expiry-${r.name}-${l.expiresAt}`, from: 'hq', to: this.owner, priority: 'next',
            body: `ההתחברות של החשבון ${r.label} (${where}) פגה ${whenLocal(l.expiresAt!, now, tz)}. אחרי זה המכסה והפרופיל שלו לא נקראים. ${fix}.` });
        }
        continue;
      }
      // `none` with nothing seen here before was never a login: a fresh install, or a managed account not connected yet.
      if (was.down != null || (l.state === 'none' && !was.seen)) continue;
      const at = expired ? l.expiresAt! : l.changedAt ?? now;
      save({ ...was, down: now });
      this.store.emit('account.login_down', null, { name: r.name, at, state: expired ? 'expired' : l.state });
      const runs = this.usable(r) ? this.hasToken(r) ? 'המשמרות ממשיכות לרוץ עליו, על הטוקן' : 'אין לו טוקן, אז גם משמרות לא ירוצו עליו עד שמתחברים' : `הוא גם לא מקבל משמרות${r.note ? ` (${r.note})` : ''}`;
      this.mailbox.tell({ msg_id: `account-login-down-${r.name}-${now}`, from: 'hq', to: this.owner, priority: 'now',
        body: `ההתחברות של החשבון ${r.label} (${where}) ${expired ? 'פגה' : l.state === 'none' ? 'נמחקה' : 'התרוקנה'} ${whenLocal(at, now, tz)}. `
          + `מה נפגע: המכסה והפרופיל שלו לא נקראים, והאחוזים מתעדכנים רק ממשמרות שרצות עליו${r.config_dir ? '' : '. גם `claude` שמישהו מריץ בשרת על ~/.claude לא מחובר'}. ${runs}. ${fix}.` });
    }
  }

  /**
   * Not one account to run on (#547): capacity is empty, so allFull() is false and nothing above tells him, while every
   * Claude launch fails (shifts.ts). One urgent item, whatever the `accounts` automation says (launches fail either way),
   * with each account's state; it closes by itself once one account is usable again.
   */
  watchNone(): void {
    const rows = this.rows();
    const since = Number(this.store.getMeta(NONE_META) || 0);
    if (rows.length && !this.capacity().length && !this.cfg.codexLean) {
      const state: Record<string, string> = { needs_token: 'אין טוקן להפעלה', disabled: 'המנוי חסום, צריך תשלום', needs_login: 'לא מחובר', wrong_account: 'מחובר לחשבון אחר' };
      const title = 'אין אף חשבון Claude שאפשר להריץ עליו, ושום עבודה לא מתחילה';
      const body = [
        ...rows.map((r) => `- ${r.label}: ${r.note ?? state[r.health] ?? r.health}.`),
        '',
        `טוקן נכנס ב-\`company account-token <חשבון> <קובץ>\`. כשחשבון אחד חוזר הפריט נסגר לבד.`,
      ].join('\n');
      if (!since) {
        this.store.setMeta(NONE_META, String(this.store.now()));
        this.inbox.add({ kind: 'incident', urgency: 'urgent', from_identity: this.owner, ref: NONE_REF, title, body });
        this.store.emit('accounts.none_usable', null, {});
      } else {
        const open = this.inbox.open().find((i) => i.kind === 'incident' && i.ref === NONE_REF);
        if (open && open.body !== body) this.inbox.updateByRef('incident', NONE_REF, { title, body });
      }
      return;
    }
    if (!since) return;
    this.store.setMeta(NONE_META, '');
    this.inbox.resolveByRef('incident', NONE_REF);
    this.store.emit('accounts.usable_again', null, { since });
  }

  /** Live shifts still on a blocked account (a rejection missed while hq was down) move if another account is open. */
  async rebalance(): Promise<void> {
    if (this.cfg.codexLean) return;
    for (const s of this.shifts.active()) {
      const r = this.get(s.account ?? this.primary);
      if (s.kind === 'foreign' || s.state !== 'live' || s.in_turn || !r || !this.blocked(r)) continue;
      await this.switchAway(s);
    }
  }

  // ── identity check ───────────────────────────────────────────────────────
  /** After every login (and on every sweep): the credentials must be the account he asked for, and not one we already have. */
  async verify(name: string): Promise<AccountRow> {
    const r = this.get(name);
    if (!r) throw new Error(`אין חשבון ${name}`);
    let p: Profile;
    try { p = await this.deps.profile(r.config_dir); }
    catch (e) {
      // The main account runs on its token, not on ~/.claude: a profile not read there is said as such, never as "no token".
      // One that is the wrong account, off for payment or without a token stays so: a login gone does not make it right.
      if (r.config_dir && ['wrong_account', 'disabled', 'needs_token'].includes(r.health)) return r;
      this.set(name, r.config_dir ? { health: 'needs_login', note: `אין התחברות תקפה (${(e as Error).message.slice(0, 120)})` } : { note: `קריאת הפרופיל מ-~/.claude נכשלה (${(e as Error).message.slice(0, 140)})` });
      return this.get(name)!;
    }
    // Only an account registered before this one: two rows that verify each other must not both turn wrong.
    const dup = this.duplicateOf({ name, account_uuid: p.accountUuid });
    const base = { email: p.email, org: p.org, plan: p.plan, account_uuid: p.accountUuid, verified_at: this.store.now() };
    // A subscription that is off stays off until a run on its token works again (recheckDisabled), whatever the profile says.
    if (r.health === 'disabled') { this.set(name, base); return this.get(name)!; }
    if (!matchesExpect(p.email, r.expect)) {
      this.set(name, { ...base, health: 'wrong_account', note: `התחברת כ-${p.email}, ביקשת ${r.expect}. נסה שוב.` });
    } else if (dup) {
      this.set(name, { ...base, health: 'wrong_account', note: `זה אותו חשבון כמו ${dup.label}. נסה שוב עם ${r.expect || 'חשבון אחר'}.` });
    } else if (!this.hasToken(r) && !this.onLogin(r)) {
      // #398: read here, but nothing to run on. Its owner hears it once, when it turns so.
      const why = r.expires_at != null && r.expires_at <= this.store.now() ? 'הטוקן פג' : r.note?.includes('צריך להכניס טוקן מחדש') ? r.note : 'אין טוקן להפעלה';
      this.set(name, { ...base, health: 'needs_token', note: why });
      if (r.health !== 'needs_token') {
        this.mailbox.tell({ msg_id: `account-token-missing-${name}-${this.store.now()}`, from: 'hq', to: this.owner, priority: 'next',
          body: `לחשבון ${r.label} אין טוקן מוכן להפעלה (${why}), ולכן הוא לא מקבל משמרות. טוקן נכנס ב-\`company account-token ${name} <קובץ>\`.` });
      }
    } else {
      this.set(name, { ...base, health: 'ok', note: null });
    }
    this.watchNone();
    return this.get(name)!;
  }

  // ── guided login ─────────────────────────────────────────────────────────
  /** Shared dirs as symlinks into ~/.claude; the account's own .credentials.json and .claude.json stay separate. */
  prepareDir(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const s of SHARED) {
      const link = join(dir, s);
      let present = false;
      try { lstatSync(link); present = true; } catch { /* absent */ }
      if (present) continue;
      const target = join(this.cfg.claudeHome, s);
      mkdirSync(target, { recursive: true });
      symlinkSync(target, link);
    }
  }

  /** Start `claude auth login` for a managed account; the link reaches him as a (non-blocking) ask. */
  async startLogin(name: string, why?: string, tries = 0): Promise<{ askId: string }> {
    const d = this.def(name);
    if (!d) throw new Error(`אין חשבון ${name}`);
    if (!d.managed) throw new Error('זו ההתחברות הגלובלית של Claude (~/.claude). לא מחליפים אותה (dir-0016).');
    const ex = this.pending.get(name);
    if (ex) return { askId: ex.askId };
    if (this.starting.has(name)) throw new Error('ההתחברות כבר מתחילה');
    this.starting.add(name);
    let lp: LoginProcess, url: string;
    try {
      const dir = this.dirOf(d)!;
      this.prepareDir(dir);
      lp = await this.deps.login(dir, d.expect.includes('@') ? d.expect : undefined);
      try {
        url = await Promise.race([lp.url, new Promise<string>((_, rej) => setTimeout(() => rej(new Error('claude auth login לא החזיר קישור')), 30_000).unref())]);
      } catch (e) { lp.kill(); throw e; }
    } finally { this.starting.delete(name); }
    const askId = `account-login-${name}-${randomUUID().slice(0, 8)}`;
    const timer = setTimeout(() => this.cancelLogin(name, 'פג תוקף'), LOGIN_TTL_MS);
    timer.unref();
    this.pending.set(name, { lp, askId, timer, tries });
    this.set(name, { note: why ?? 'מחכה להתחברות' });
    this.mailbox.ask({ msg_id: askId, from: 'hq', blocking: false, question: [
      why ?? `חיבור החשבון ${d.label} לחברה, מתי שנוח לך.`,
      `1. פותחים את הקישור (רצוי בחלון פרטי, כדי לא להתחבר בטעות כ-${this.get(this.primary)?.email ?? this.primary}) ומתחברים${d.expect ? ` כ-${d.expect}` : ''}.`,
      '2. בסוף מופיע קוד. מדביקים אותו כאן כתשובה.',
      url,
    ].join('\n') });
    lp.done.then((code) => {
      const p = this.pending.get(name);
      // Exited before he answered (killed, crashed): close the ask so no stale link waits for him.
      if (p?.lp === lp && code !== 0) this.cancelLogin(name, 'תהליך ההתחברות נעצר');
    }, () => {});
    return { askId };
  }

  cancelLogin(name: string, why: string): void {
    const p = this.pending.get(name);
    if (!p) return;
    this.pending.delete(name);
    clearTimeout(p.timer);
    p.lp.kill();
    this.store.db.prepare(`UPDATE asks SET state = 'cancelled', answered_at = ? WHERE id = ? AND state IN ('open','escalated')`).run(this.store.now(), p.askId);
    this.inbox.resolveByRef('ask', p.askId, 'dismissed');
    this.set(name, { note: `ההתחברות בוטלה: ${why}` });
  }

  private async onCode(name: string, answer: string): Promise<void> {
    const p = this.pending.get(name);
    if (!p) return;
    this.pending.delete(name);
    clearTimeout(p.timer);
    p.lp.submit(answer.trim());
    const code = await Promise.race([p.lp.done, new Promise<null>((r) => setTimeout(() => r(null), 60_000).unref())]);
    if (code !== 0) {
      p.lp.kill();
      this.set(name, { note: 'הקוד לא התקבל' });
      if (p.tries < 2) await this.startLogin(name, `הקוד לא התקבל. נסה שוב לחבר את ${this.get(name)?.label ?? name}.`, p.tries + 1);
      return;
    }
    const r = await this.verify(name);
    if (r.health !== 'ok' && p.tries < 2) await this.startLogin(name, r.note ?? undefined, p.tries + 1);
    else if (r.health === 'ok') this.store.emit('account.connected', null, { name, email: r.email });
  }

  stop(): void { for (const name of [...this.pending.keys()]) this.cancelLogin(name, 'השרת נעצר'); }
}

// ── defaults (real Claude Code) ────────────────────────────────────────────

function defaultUsage(cfg: HqConfig): (a: UsageTarget) => Promise<UsageReply> {
  let engine: { usage(a: { name: string; configDir?: string }): Promise<UsageReply> } | null = null;
  return async (a) => {
    if (!engine) {
      const mod = (await import('@company/adapter' as string)) as { ClaudeEngine: new (o: { stateRoot: string }) => typeof engine };
      engine = new mod.ClaudeEngine({ stateRoot: cfg.stateDir });
    }
    return engine!.usage({ name: a.name, configDir: a.configDir ?? undefined });
  };
}

/** The state of the login in `dir`, from its .credentials.json (read only): see LoginState. */
export function readLogin(dir: string): LoginState {
  const file = join(dir, '.credentials.json');
  let text: string, changedAt: number;
  try { text = readFileSync(file, 'utf8'); changedAt = statSync(file).mtimeMs; }
  catch (e) { return { state: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unknown', expiresAt: null, changedAt: null }; }
  let o: { accessToken?: string; refreshToken?: string; refreshTokenExpiresAt?: number } | undefined;
  try { o = (JSON.parse(text) as { claudeAiOauth?: typeof o } | null)?.claudeAiOauth; }
  catch { return { state: 'unknown', expiresAt: null, changedAt }; }
  if (!o) return { state: 'none', expiresAt: null, changedAt };
  return { state: o.accessToken || o.refreshToken ? 'alive' : 'empty',
    expiresAt: typeof o.refreshTokenExpiresAt === 'number' ? o.refreshTokenExpiresAt : null, changedAt };
}

/** GET /api/oauth/profile with the account's own access token (read-only); falls back to the CLI's cached oauthAccount. */
export async function readProfile(configDir: string | null, claudeHome: string): Promise<Profile> {
  const dir = configDir ?? claudeHome;
  const cred = JSON.parse(readFileSync(join(dir, '.credentials.json'), 'utf8')) as { claudeAiOauth?: { accessToken?: string; subscriptionType?: string } };
  const token = cred.claudeAiOauth?.accessToken;
  if (!token) throw new Error('אין accessToken ב-.credentials.json');
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/profile', {
      headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' }, signal: AbortSignal.timeout(15_000) });
    if (res.ok) {
      const j = await res.json() as { account?: { uuid?: string; email?: string }; organization?: { name?: string; rate_limit_tier?: string } };
      if (j.account?.email) return { email: j.account.email, accountUuid: j.account.uuid ?? null, org: j.organization?.name ?? null, plan: j.organization?.rate_limit_tier ?? null };
    }
  } catch { /* offline or expired: the CLI's own cache below */ }
  // ~/.claude's cache lives next to it (~/.claude.json); a managed dir keeps it inside.
  const cache = configDir ? join(configDir, '.claude.json') : `${claudeHome}.json`;
  const o = (JSON.parse(readFileSync(cache, 'utf8')) as { oauthAccount?: { emailAddress?: string; accountUuid?: string; organizationName?: string; organizationRateLimitTier?: string } }).oauthAccount;
  if (!o?.emailAddress) throw new Error('הפרופיל לא נקרא');
  return { email: o.emailAddress, accountUuid: o.accountUuid ?? null, org: o.organizationName ?? null, plan: o.organizationRateLimitTier ?? cred.claudeAiOauth?.subscriptionType ?? null };
}

/**
 * One tiny run on a setup token, in an empty config dir of its own (never ~/.claude, dir-0016), no session kept: the
 * weekly reset its rate_limit_event names, or the error it answered with.
 */
export function probeToken(token: string, bin = 'claude', timeoutMs = 120_000): Promise<TokenProbe> {
  const dir = mkdtempSync(join(tmpdir(), 'company-token-'));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE' || k === 'CLAUDE_CONFIG_DIR' || k === 'ANTHROPIC_API_KEY') delete env[k];
  Object.assign(env, { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: token });
  return new Promise((resolve) => {
    const p = spawn(bin, ['-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--setting-sources', '',
      '--strict-mcp-config', '--no-session-persistence', '--max-turns', '1', 'ok'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => p.kill('SIGTERM'), timeoutMs);
    p.stdout.on('data', (d) => { out += String(d); });
    p.stderr.on('data', (d) => { err += String(d); });
    const done = (spawnError?: Error) => {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      resolve(spawnError ? { sevenDayResetsAt: null, error: spawnError.message } : parseProbe(out, err));
    };
    p.on('error', done);
    p.on('exit', () => done());
  });
}

/** stream-json of a probe → the weekly reset (ms) of its rate_limit_event, or the error of its result. */
export function parseProbe(out: string, err = ''): TokenProbe {
  let reset: number | null = null, error: string | null = null, status: string | null = null;
  for (const line of out.split('\n')) {
    let o: { type?: string; is_error?: boolean; result?: string; rate_limit_info?: { status?: string; resetsAt?: number; rateLimitType?: string; unifiedWindows?: { seven_day?: { resetsAt?: number } } } };
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'rate_limit_event') {
      const i = o.rate_limit_info ?? {};
      const sec = i.unifiedWindows?.seven_day?.resetsAt ?? (i.rateLimitType === 'seven_day' ? i.resetsAt : undefined);
      if (typeof sec === 'number') reset = toMs(sec);
      // One rejection in the run is the answer, whatever came after it.
      if (typeof i.status === 'string' && status !== 'rejected') status = i.status;
    } else if (o.type === 'result' && o.is_error) error = o.result || 'שגיאה בלי טקסט';
  }
  if (reset == null && !error) error = err.trim().slice(-300) || 'אין תשובה';
  return { sevenDayResetsAt: reset, error, status };
}

/** `claude auth login` with its own CLAUDE_CONFIG_DIR: prints the link, then reads the pasted code from stdin. */
export function spawnLogin(configDir: string, email?: string, bin = 'claude'): LoginProcess {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE') delete env[k];
  // Never open a browser on this machine: the shared profile is logged in as the main account (B.7).
  Object.assign(env, { CLAUDE_CONFIG_DIR: configDir, BROWSER: '/bin/true', DISPLAY: '', WAYLAND_DISPLAY: '' });
  const p = spawn(bin, ['auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])],
    { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  const url = new Promise<string>((resolve, reject) => {
    const onData = (d: Buffer) => {
      out += String(d);
      const m = out.match(/https:\/\/\S+\/oauth\/authorize\?\S+/);
      if (m) resolve(m[0]);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('exit', () => reject(new Error(`claude auth login יצא: ${out.slice(-200)}`)));
    p.on('error', reject);
  });
  url.catch(() => {});
  const done = new Promise<number | null>((resolve) => { p.on('exit', (c) => resolve(c)); p.on('error', () => resolve(-1)); });
  return {
    url, done,
    submit: (code) => { p.stdin.write(`${code}\n`); },
    kill: () => { if (p.exitCode == null) p.kill('SIGTERM'); },
  };
}
