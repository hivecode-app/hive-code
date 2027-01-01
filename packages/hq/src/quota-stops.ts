// עצירה על מכסה (task 3396): a shift whose turn Claude refused for quota, mid-work.
// On 18/12 at 11:28Z asaf's turn was refused a second after a change in production with a GO, at Lumo's Friday peak.
// Both accounts had run out together. The owner's "all full" item came, but nobody who depended on asaf heard that he
// stopped, the turn "ended" so its messages counted as taken, his wakes at 17:00, 22:30 and 22:45 each went into a turn
// that was refused at once and counted as taken too, and when an account opened at 04:00Z nothing woke him: 0.3.363 did
// not go up. One mechanism, the same for every refusal (it does not park: accounts invariant 17, every message still goes
// into a turn, so credit he adds works at once):
//   1. the refusal is the run's rate_limit that Claude rejected, the same frame that blocks the account (accounts.onFrame),
//      never a percentage and never the words of Claude's answer (they change; on 18/12 the frame came, seq 19368). It
//      counts once its turn did not go on: the turn ended in an error, the run exited, or HOLD_MS passed with nothing after
//      it. A turn that goes on after it (overage credit he added: a tool the turn itself calls, or a result that is not an error) is
//      nothing, however long it runs: no stop, no alert, no wake again. Not its text: the refusal itself comes as text;
//   2. what went into the refused turn and was not handled is kept (the messages, by the shift and the time they reached
//      it), and a worker's wake among them is not taken: it fires again (wakes.requeue), on an open account now or when the first one reopens;
//   3. whoever opened the work and the project's lead hear it at once, once per stop; with a GO about it or a wake of its
//      own it is urgent, and the manager hears too. With an account open and nothing at stake nobody does: it moves at once. The manager's own stop, or a message of the owner's that the refused
//      turn swallowed, goes to the owner: nobody else can answer for it (task 2603);
//   4. an open account: a live shift moves to it (accounts.switchAway, leaveBlocked). The first sweep with an open account,
//      or a turn that works (credit he added), ends the stop: the shift gets one message with what it did not handle and
//      what to check before it goes on, on the same session, the wakes that waited for an account go now, and whoever
//      heard of the stop hears that it goes on.
import { OWNER, type LoggedFrame } from '@company/shared';
import type { AccountManager } from './accounts.ts';
import type { Mailbox } from './mailbox.ts';
import { openedBy } from './open-tasks.ts';
import { getIdentity, projectLead } from './org.ts';
import { onNodeLogin, type ShiftManager, type ShiftRow } from './shifts.ts';
import type { Store } from './store.ts';
import { hhmm } from './timezone.ts';
import type { Wakes } from './wakes.ts';

/** A GO this recent, asked or given, about the work makes the stop urgent: it may have stopped mid-change in production. */
export const GO_STAKE_MS = 24 * 3600_000;
/** A rejected rate_limit with nothing of its turn this long after it (no tool, no result): its run was stopped or hangs. */
export const HOLD_MS = 2 * 60_000;
/** At most this many of the messages it did not handle are quoted back to it, each to its first line. */
const QUOTE_MAX = 8;

interface StopRow { identity: string; shift_id: string; account: string | null; task: number | null; at: number; last_at: number;
  text: string; msgs: string; stakes: string; told: string }
interface Msg { id: string; from: string; body: string }

export interface QuotaStopDeps {
  store: Store;
  accounts: AccountManager;
  shifts: ShiftManager;
  mailbox: Pick<Mailbox, 'tell' | 'label' | 'get'>;
  wakes: Pick<Wakes, 'requeue' | 'pending' | 'hasten'>;
  managerId: string;
  tz: () => string;
}

/** The window Claude rejected, in words (rate_limit's rateLimitType). */
export const limitWords = (type?: string): string =>
  type === 'seven_day' || type?.startsWith('seven_day_') ? 'המכסה השבועית' : type === 'five_hour' ? 'מכסת 5 השעות' : 'המכסה';

const firstLine = (v: string, max = 160): string => (v.split('\n').map((x) => x.trim()).find(Boolean) ?? '').replace(/\s+/g, ' ').slice(0, max);

export class QuotaStops {
  private d: QuotaStopDeps;
  /** A rejected rate_limit whose turn has not ended yet, by shift: the first one of the turn. Lost on an hq restart, as the turn is. */
  private held = new Map<string, { seq: number; text: string; at: number }>();
  constructor(d: QuotaStopDeps) {
    this.d = d;
    // A replayed frame (reattach after an hq restart) is history: the stop it would open was opened then, or is over.
    // Registered after accounts (hq.ts), so the account is already blocked when the stop asks for an open one.
    d.shifts.on('frame', (row: ShiftRow, f: LoggedFrame, live?: boolean) => {
      if (live === false) return;
      if (row.account === 'codex' || row.kind === 'foreign') return; // Codex: hq.ts codexLimit
      // A node's own login: hq reads no quota of it, and an account that is open here opens nothing there.
      if (onNodeLogin(row.account)) return;
      if (f.t === 'lifecycle' && f.state === 'exited') { this.confirm(row); return; }
      if (f.t !== 'event') return;
      if (f.ev.kind === 'rate_limit' && f.ev.status === 'rejected') {
        if (!this.held.has(row.id)) this.held.set(row.id, { seq: f.seq, text: limitWords(f.ev.rateLimitType), at: d.store.now() });
      } else if (f.ev.kind === 'tool_use' && !f.ev.parentToolUseId) {
        // The turn itself calls a tool: the rejection did not stop it. Not a tool's result or a subagent's call: those may be
        // of work started before it (a background subagent finishing) in a turn that was refused.
        this.held.delete(row.id);
      } else if (f.ev.kind === 'result') {
        if (f.ev.isError) this.confirm(row);
        else { this.held.delete(row.id); this.worked(row); }
      }
    });
    d.accounts.stuckNote = () => this.note();
  }
  private get db() { return this.d.store.db; }

  get(identity: string): StopRow | undefined {
    return this.db.prepare('SELECT * FROM quota_stops WHERE identity = ?').get(identity) as StopRow | undefined;
  }

  /** The turn of a rejected rate_limit did not go on: it is refused. */
  private confirm(row: ShiftRow): void {
    const h = this.held.get(row.id);
    if (!h) return;
    this.held.delete(row.id);
    this.refused(row, h.text, h.seq);
  }

  /** When what stopped goes on: now, if an account is open; else when the first one reopens (an hour, if that is not known). */
  private retryAt(): number {
    const now = this.d.store.now();
    return this.d.accounts.openAccount() ? now : this.d.accounts.firstReopen() ?? now + 3600_000;
  }

  /**
   * Claude rejected the run's rate_limit at `seq` (`text`: the window, in words), and its turn did not go on: it is refused.
   * What went into it and was not handled is kept, its wakes go again, and who depends on it hears.
   */
  refused(row: ShiftRow, text: string, seq: number): void {
    const now = this.d.store.now();
    // What went into this turn: what reached this shift after its previous turn ended (a result of this shift before `seq`).
    const prev = (this.db.prepare(`SELECT ts, data FROM events WHERE identity = ? AND type = 'engine.result' ORDER BY seq DESC LIMIT 4`)
      .all(row.identity) as { ts: number; data: string }[])
      .find((e) => { try { const x = JSON.parse(e.data) as { shift?: string; seq?: number }; return x.shift !== row.id || (x.seq ?? 0) < seq; } catch { return true; } });
    const since = Math.max(prev?.ts ?? 0, row.started_at - 60_000);
    // A message the turn already answered (handled) before Claude refused it is done: not quoted back, its wake not sent again.
    const cur = this.get(row.identity);
    const had = new Set(cur ? (JSON.parse(cur.msgs) as Msg[]).map((m) => m.id) : []);
    const msgs = (this.db.prepare(`SELECT id, from_identity, body FROM messages WHERE to_identity = ? AND delivered_at IS NOT NULL AND delivered_at > ? AND shift_id = ? AND state != 'handled'`)
      .all(row.identity, since, row.id) as { id: string; from_identity: string; body: string }[])
      .filter((m) => !had.has(m.id)).map((m) => ({ id: m.id, from: m.from_identity, body: m.body }));
    const at = this.retryAt();
    // What is at stake, before the wakes move: the alert names the times the worker set.
    const task = cur ? undefined : this.taskOf(row);
    const stakes = cur ? [] : this.stakes(row.identity, task);
    const why = `${text} נגמרה`;
    for (const m of msgs) this.d.wakes.requeue(m.id, at, why);
    this.d.store.emit('quota.refused', row.identity, { shift: row.id, account: row.account, msgs: msgs.map((m) => m.id), retry_at: at });
    if (cur) {
      const all = [...JSON.parse(cur.msgs) as Msg[], ...msgs];
      this.db.prepare('UPDATE quota_stops SET shift_id = ?, account = ?, last_at = ?, text = ?, msgs = ? WHERE identity = ?')
        .run(row.id, row.account, now, text, JSON.stringify(all), row.identity);
      // A message of his that a later refused turn swallowed is news to him, also inside a stop he heard of.
      if (msgs.some((m) => m.from === OWNER)) this.tellOwner(row, text, at, msgs, `${now}`);
      return;
    }
    this.db.prepare('INSERT INTO quota_stops (identity, shift_id, account, task, at, last_at, text, msgs, stakes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.identity, row.id, row.account, task?.id ?? null, now, now, text, JSON.stringify(msgs), stakes.join(' · '));
    const told = this.alert(row, task, stakes, text, at, msgs);
    this.db.prepare('UPDATE quota_stops SET told = ? WHERE identity = ?').run(JSON.stringify(told), row.identity);
    // The owner's "all full" item names what stopped mid-work.
    this.d.accounts.watchFull();
  }

  /** A turn of it worked (an account reopened, credit he added): the stop is over, on the account it works on. */
  worked(row: ShiftRow): void {
    const s = this.get(row.identity);
    if (!s) return;
    this.goOn(s, row.account ? this.d.accounts.get(row.account)?.label ?? row.account : null, 'worked');
  }

  /**
   * Every minute (hq's wake sweep, whatever the toggles: it is work that stopped, not an automation). With an open account,
   * each stop goes on, also one whose shift moved by itself (switchAway, rebalance): the move's message does not carry what
   * the refused turn did not handle. A rejection whose turn still has no result after HOLD_MS counts then: its run was
   * stopped or hangs. It goes on from the next sweep.
   */
  sweep(): void {
    const stops = this.db.prepare('SELECT * FROM quota_stops ORDER BY at').all() as StopRow[];
    const open = stops.length ? this.d.accounts.openAccount() : undefined;
    for (const s of open ? stops : []) {
      if (this.d.accounts.isMoving(s.identity)) continue;
      this.goOn(s, open!.label, 'resumed');
    }
    const now = this.d.store.now();
    for (const [id, h] of [...this.held]) {
      if (now - h.at < HOLD_MS) continue;
      const row = this.d.shifts.get(id);
      if (row) this.confirm(row); else this.held.delete(id);
    }
  }

  /**
   * The stop is over: the worker gets what it did not handle and what to check, its wakes go now, and who heard hears.
   * What it answered since (after the move to another account) is not quoted back, and when that is all a person or a
   * worker wrote into the refused turn and a turn worked since, it already went on: no message, which would only open one more turn.
   */
  private goOn(s: StopRow, label: string | null, how: 'worked' | 'resumed'): void {
    const tz = this.d.tz();
    const all = JSON.parse(s.msgs) as Msg[];
    const msgs = all.filter((m) => this.d.mailbox.get(m.id)?.state !== 'handled');
    const asked = (ms: Msg[]) => ms.some((m) => m.from !== 'hq');
    // Only after a turn that worked since: a short `tell` handles a message too, and says nothing of what was cut.
    const answered = how === 'worked' && asked(all) && !asked(msgs);
    const quoted = msgs.slice(-QUOTE_MAX).map((m) => `- ${this.d.mailbox.label(m.from)} (${m.id}): ${firstLine(m.body)}`);
    const on = label ? ` (${label})` : '';
    if (!answered) this.d.mailbox.tell({ msg_id: `quota-stop-${s.identity}-${s.at}-resume`, from: 'hq', to: s.identity, kind: 'system', priority: 'now',
      ...(s.stakes ? { urgency: 'urgent' as const } : {}),
      body: [`Claude סירב ל-turn שלך ב-${hhmm(s.at, tz)} כי ${s.text} נגמרה, והעבודה נעצרה באמצע. ${how === 'worked' ? `עכשיו יש שוב מכסה${on}` : `עכשיו יש חשבון עם מכסה${on}`}, וממשיכים על אותו סשן.`,
        ...(quoted.length ? ['', `הודעות שהגיעו ל-turn שנדחה ולא טופלו${msgs.length > quoted.length ? ` (${quoted.length} האחרונות מתוך ${msgs.length})` : ''}:`, ...quoted] : []),
        '', 'מה שהתחלת לפני העצירה (גם שינוי בפרוד) עלול להיות באמצע: לבדוק את המצב בפועל לפני שממשיכים, ולעדכן את מי שמחכה לך.'].join('\n') });
    for (const to of JSON.parse(s.told) as string[]) {
      if (to === OWNER) continue;
      this.d.mailbox.tell({ msg_id: `quota-stop-${s.identity}-${s.at}-back-${to}`, from: 'hq', to, priority: 'later', fyi: true,
        body: `${this.d.mailbox.label(s.identity)} ממשיך: יש שוב מכסה${on}, ${answered ? 'וכבר ענה על מה שחיכה לו' : 'והוא קיבל את מה שלא טיפל בו'}.` });
    }
    this.d.wakes.hasten(s.identity);
    this.db.prepare('DELETE FROM quota_stops WHERE identity = ?').run(s.identity);
    this.d.store.emit('quota.stop_over', s.identity, { how, since: s.at, account: label, ...(answered ? { answered } : {}) });
  }

  /** One line per stop, for the owner's "all full" item. */
  note(): string[] {
    const tz = this.d.tz();
    return (this.db.prepare('SELECT * FROM quota_stops ORDER BY at').all() as StopRow[])
      .map((s) => `- ${this.d.mailbox.label(s.identity)}: נעצר ב-${hhmm(s.at, tz)}${s.task != null ? ` במשימה ${s.task}` : ''}${s.stakes ? ` (${s.stakes})` : ''}.`);
  }

  private taskOf(row: ShiftRow): { id: number; title: string; project: string | null; labels: string; state: string } | undefined {
    type T = { id: number; title: string; project: string | null; labels: string; state: string };
    return (row.task_id != null
      ? this.db.prepare('SELECT id, title, project, labels, state FROM tasks WHERE id = ?').get(row.task_id)
      : this.db.prepare(`SELECT id, title, project, labels, state FROM tasks WHERE identity = ? AND state IN ('running','resting') ORDER BY updated_at DESC LIMIT 1`).get(row.identity)) as T | undefined;
  }

  /**
   * What makes the stop urgent, in words: a GO about the work (asked or given, in the last day: its requester, the task in
   * its list, or `inbox-<id>` named in what was sent to it or in its own wakes; on 18/12 the GO was the lead's, and its id
   * was in her messages to asaf), and the worker's own wakes.
   */
  private stakes(identity: string, task: { id: number } | undefined): string[] {
    const now = this.d.store.now();
    const tz = this.d.tz();
    const gos = this.db.prepare(`SELECT id, title, from_identity, tasks, state FROM inbox WHERE kind = 'go' AND state != 'dismissed' AND created_at >= ?`)
      .all(now - GO_STAKE_MS) as { id: number; title: string; from_identity: string | null; tasks: string | null; state: string }[];
    const wakes = this.d.wakes.pending(identity, 'worker');
    let said = wakes.map((w) => w.reason).join('\n');
    if (gos.length) {
      said += '\n' + (this.db.prepare(`SELECT body FROM messages WHERE to_identity = ? AND created_at > 0 AND created_at >= ?`)
        .all(identity, now - GO_STAKE_MS) as { body: string }[]).map((m) => m.body).join('\n');
    }
    const about = gos.filter((g) => {
      if (g.from_identity === identity) return true;
      try { if (task && (JSON.parse(g.tasks || '[]') as number[]).includes(task.id)) return true; } catch { /* none */ }
      return new RegExp(`inbox-${g.id}(?!\\d)`).test(said);
    });
    const out: string[] = [];
    for (const g of about) out.push(`${g.state === 'open' ? 'מחכה ל-GO' : 'אחרי GO'}: ${firstLine(g.title, 100)}`);
    if (wakes.length) out.push(`השכמות ב-${wakes.map((w) => hhmm(w.at, tz)).join(', ')}`);
    return out;
  }

  /** Who hears the stop, once: whoever opened the work and the project's lead; with stakes, urgent and the manager too. */
  private alert(row: ShiftRow, task: ReturnType<QuotaStops['taskOf']>, stakes: string[], text: string, at: number, msgs: Msg[]): string[] {
    const tz = this.d.tz();
    const now = this.d.store.now();
    // A worker only: `reports_to` of the manager is the owner's own name (org.yaml), not an identity with a mailbox.
    const ok = (id: string | null | undefined): id is string => !!id && id !== OWNER && id !== 'hq' && id !== row.identity && !!getIdentity(this.d.store, id);
    const project = task?.project ?? getIdentity(this.d.store, row.identity)?.project ?? null;
    const to = new Set<string>();
    for (const id of [task ? openedBy(task) : null, project ? projectLead(this.d.store, project) : null, getIdentity(this.d.store, row.identity)?.reports_to]) {
      if (ok(id)) to.add(id);
    }
    if (stakes.length && ok(this.d.managerId)) to.add(this.d.managerId);
    if (!to.size && ok(this.d.managerId)) to.add(this.d.managerId);
    const open = this.d.accounts.openAccount();
    // An open account and nothing at stake: the shift is on it within seconds (switchAway, leaveBlocked), and that is no news.
    if (open && !stakes.length) to.clear();
    const acct = row.account ? this.d.accounts.get(row.account)?.label ?? row.account : 'החשבון שלה';
    const next = open
      ? `יש חשבון עם מכסה (${open.label}), והמשמרת עוברת אליו על אותו סשן.`
      : `אין חשבון פנוי: כל החשבונות מלאים, והראשון נפתח ${at > now ? `ב-${hhmm(at, tz)}` : 'בקרוב'}. אז המשמרת ממשיכה לבד, וההשכמות שלה נשלחות שוב.`;
    const body = [`${this.d.mailbox.label(row.identity)} נעצר ב-${hhmm(now, tz)}${task ? ` באמצע משימה ${task.id} (${task.title})` : ''}: Claude עצר אותו כי ${text} של ${acct} נגמרה.`,
      ...(stakes.length ? [`על הכף: ${stakes.join(' · ')}.`] : []),
      next].join('\n');
    const urgent = stakes.length > 0;
    for (const id of to) {
      this.d.mailbox.tell({ msg_id: `quota-stop-${row.identity}-${now}-${id}`, from: 'hq', to: id, kind: 'system', priority: 'now',
        ...(urgent ? { urgency: 'urgent' as const } : {}), body });
    }
    const told = [...to];
    // The manager stopped (nobody can answer for him), or a message of the owner's went into the refused turn: the owner hears.
    if (row.identity === this.d.managerId || msgs.some((m) => m.from === OWNER)) { this.tellOwner(row, text, at, msgs, `${now}`); told.push(OWNER); }
    return told;
  }

  /** To the owner, in the stopped worker's conversation: it did not get to his message (or it is the manager), and when it goes on. */
  private tellOwner(row: ShiftRow, text: string, at: number, msgs: Msg[], key: string): void {
    const tz = this.d.tz();
    const now = this.d.store.now();
    const name = this.d.mailbox.label(row.identity);
    const his = msgs.some((m) => m.from === OWNER);
    const when = this.d.accounts.openAccount() ? 'עובר עכשיו לחשבון שיש בו מכסה וממשיך' : at > now ? `ממשיך לבד ב-${hhmm(at, tz)}, כשהחשבון הראשון נפתח` : 'ממשיך כשחשבון נפתח';
    this.d.mailbox.tell({ msg_id: `quota-stop-${row.identity}-${key}-owner`, from: row.identity, to: OWNER, priority: 'now', urgency: 'urgent',
      body: `${his ? `${name} לא הגיע להודעה שלך` : `${name} לא זמין`}: Claude עצר אותו באמצע עבודה כי ${text} נגמרה. ${when}${his ? ', ואז מקבל אותה שוב' : ''}.` });
  }
}
