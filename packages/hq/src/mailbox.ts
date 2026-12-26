// Identity mailboxes (B.4). Every message is stored first, then delivered over the best channel:
//   live shift we hold → shift-host `send` (stdin user line)  ·  foreign session → adapter.injectForeign
//   resting/dead → request a shift (resume) and deliver as its first prompt.
// No `delivered` in 60s → one retry with resurrection → visible failure in the sender's inbox and the owner's.
// msg_id is the idempotency key end to end (API, host `send`, retries after crash).
import { artifactInfo, type ArtifactInfo } from './artifacts.ts';
import { ownerSystemCopy } from './system-copy.ts';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { g, loadNames, OWNER, englishLines, hebrewLines, type OwnerLanguage, type CompanyNames, type AskDTO, type InboxItemDTO, type AskRequest, type DeliveryState, type MessageKind, type MessageState, type Priority, type TellRequest, type Urgency, type WaitingOn } from '@company/shared';
import type { Store } from './store.ts';
import type { HqConfig } from './config.ts';
import type { Inbox } from './inbox.ts';
import type { ChatRefusal, ShiftManager, ShiftRow } from './shifts.ts';
import { closedAt } from './finished-brief.ts';
import { turnMiss, type MissReason } from './cache-use.ts';
import { getIdentity, isStandingWorker, projectLead } from './org.ts';
import { toDTO, type AttachmentDTO, type Uploads } from './uploads.ts';

/**
 * A message that is nothing but a thank-you or a receipt ("תודה.", "קיבלתי, תודה!"): it asks nothing, so it waits for the
 * recipient's next turn like one sent with `fyi` (27/10: 274 such wakes a day). Anything more, a question, a number, a
 * second clause, is a message like any other, and so is a yes ("סגור", "בסדר", "מעולה"): it may be the go-ahead someone waits on.
 */
const ACK_WORD = '(?:קיבלתי|תודה(?: רבה)?|ראיתי|הבנתי)';
const BARE_ACK = new RegExp(`^(?:${ACK_WORD}[\\s,.!]*){1,3}$`, 'u');
export function isBareAck(body: string): boolean {
  const t = body.replace(/[\u200e\u200f]/g, '').trim();
  return t.length > 0 && t.length <= 40 && BARE_ACK.test(t);
}

/**
 * His message that asks the worker to stop ("עצור", "תפסיק, זה לא זה"): the only message that cuts a turn in the middle.
 * Anything else he sends mid-turn joins the turn after its running step (27/10: three of his messages to eli each cut
 * the turn after 30-87 s, and it started over three times without a word).
 */
const STOP_VERB = /^(?:(?:רגע|לא|אוקיי|אוקי|טוב)[\s,]+)?(?:עצור|עצרי|עצרו|תעצור|תעצרי|תעצרו|תפסיק|תפסיקי|תפסיקו|הפסק|הפסיקי|הפסיקו)(?![\p{L}\p{N}])/iu;
/** "די" and "stop" are a stop only on their own ("די!", "די, עצור"), never "די טוב" or "stop the server". */
const STOP_ALONE = /^(?:די|stop)[\s.!,]*(?:$|,|עצור|תעצור|תפסיק)/iu;
export function isStopRequest(body: string): boolean {
  const t = body.replace(/[\u200e\u200f]/g, '').replace(/^[\s"'«״*.!,:-]+/u, '');
  return STOP_VERB.test(t) || STOP_ALONE.test(t);
}

export interface MessageRow {
  id: string; from_identity: string; to_identity: string; kind: MessageKind; body: string; urgency: Urgency;
  priority: Priority; ref: string | null; state: MessageState; attempts: number; resurrected: number; shift_id: string | null;
  error: string | null; created_at: number; last_attempt_at: number | null; delivered_at: number | null; seen_at: number | null;
  handled_at: number | null; failed_at: number | null;
  /** Engine messageId of the assistant text this message was made from (an owner reply, chat.md §2.3א). */
  text_ref: string | null;
  /** Images the owner attached (uploads.ts). Stored as JSON; get() and list() return the array. */
  attachments: AttachmentDTO[] | null;
  artifact?: ArtifactInfo;
  /** His `now` waits for this running tool (not safe to stop); the bubble says so until the worker reads it. */
  waiting_on: WaitingOn | ServerBusy | null;
  /** 1 = for the record only: never wakes the recipient, goes in with its next turn or shift (heldFyi). */
  fyi: number;
  /** His message: the worker's first streamed word after reading it (reply-times.ts). */
  first_word_at: number | null;
  alert_hint: 'fyi' | 'eta' | null;
  /** The copy that went to whoever is responsible, when this one's worker had finished. The state stays `failed`: that worker never got it. */
  forwarded_id: string | null;
  /** Who has it now, for the app; null = nobody passed it on, or the copy failed too. */
  forwarded: ForwardedTo | null;
  /** A worker's reply whose turn wrote its conversation to the prompt cache again (cache-use.ts): why, and how much. */
  cache_miss: { reason: MissReason; tokens: number } | null;
  /** 1 = the owner dictated it (all or part): the worker is told, and the app is not shown it as text. */
  dictated: number;
}

const DICTATED_NOTE = '(Dictated by voice: some words may be misheard. Read for what was meant, and ask when a word that matters does not make sense.)';

/**
 * His message to a finished worker, kept while the server is too busy to bring the worker up. `choose`: he has not said yet
 * whether it waits or goes to `lead` (null = nobody else can take it). `wait`: he chose to wait. `starting`: there is room,
 * and the worker is coming up. `failed`: it did not come up; he chooses again, and nothing tries before that.
 */
export interface ServerBusy { busy: 'choose' | 'wait' | 'starting' | 'failed'; lead: string | null }
const serverBusy = (m: Pick<MessageRow, 'state' | 'waiting_on'>): ServerBusy | null =>
  m.state === 'queued' && m.waiting_on && 'busy' in m.waiting_on ? m.waiting_on : null;

/** `reply`: the first answer to the copy, in the conversation with `to`. */
export interface ForwardedTo { to: string; id: string; reply: string | null }

/**
 * A worker whose task is done: what it finished, and who gets what he writes to it: the worker itself while it can still
 * talk, else whoever is responsible (null = nobody), and `why` (shifts.ts chatRefusal). `cache`: until when it answers with
 * its whole conversation; null = from its summary. `lead`: who else he can send it to, whoever is responsible.
 */
export interface FinishedWorker { task: number; title: string; summary: string | null; at: number; messages_to: string | null; why: ChatRefusal | null;
  cache: { tokens: number; until: number } | null; lead: string | null }

type StoredRow = Omit<MessageRow, 'attachments' | 'waiting_on' | 'forwarded' | 'cache_miss'> & { attachments: string | null; waiting_on: string | null; cache_miss: string | null };
const hydrate = (r: StoredRow): MessageRow => ({ ...r, attachments: r.attachments ? JSON.parse(r.attachments) as AttachmentDTO[] : null,
  waiting_on: r.waiting_on ? JSON.parse(r.waiting_on) as WaitingOn | ServerBusy : null, forwarded: null,
  cache_miss: r.cache_miss ? JSON.parse(r.cache_miss) as MessageRow['cache_miss'] : null });

/** Tools whose output the owner already sees as its own item: a turn that used one has no text reply (chat.md §2.3א). */
const OWNER_FACING_TOOLS = new Set(['mcp__company__ask', 'mcp__company__request_go']);

/** Native socket path for sessions we don't hold (B.4 row 2). Provided by the adapter (engine lane). */
export interface ForeignInjector {
  injectForeign(pid: number, text: string, opts: { fromName: string; priority: Priority }): Promise<unknown>;
}

export const noForeignInjector: ForeignInjector = {
  async injectForeign() { throw new Error('adapter.injectForeign not available yet'); },
};

/** The manager's explicit decision on an escalated ask, as the escalation message asks for it. */
const MANAGER_DECISION = /^\s*החלטתי במקומך\s*[:,\-–]?\s*/;

const URGENCY_WORD: Record<Urgency, string> = { urgent: 'urgent', normal: 'normal', low: 'low' };

interface AskRow { id: string; from_identity: string; question: string; headline: string | null; options: string; blocking: number; urgency: Urgency;
  state: AskDTO['state']; answer: string | null; answered_by: AskDTO['answered_by']; created_at: number; escalated_at: number | null; manager_note: string | null }

/** A `result` error of a turn that never started: no text, no turns, no time (a refused resume). */
export function neverRan(ev: { subtype: string; text?: string; numTurns?: number; durationMs?: number }): boolean {
  return ev.subtype === 'error_during_execution' && !ev.text && ev.numTurns === 0 && ev.durationMs === 0;
}

/** A `result` error that never reached the model: no text and no token in or out (the API refused or dropped the request). */
export function tokenless(ev: { text?: string; usage?: unknown }): boolean {
  if (ev.text) return false;
  const u = (ev.usage ?? {}) as Record<string, unknown>;
  return !(Number(u.input_tokens) > 0) && !(Number(u.output_tokens) > 0);
}

export class Mailbox {
  deliveryPaused = false;
  private leanDispatch: Promise<void> = Promise.resolve();
  // Persist the reservation before send: HQ can restart after the host accepted it but before turn/started.
  private get leanMessage(): { id: string; identity: string } | null {
    return JSON.parse(this.store.getMeta('codex.active_message') || 'null');
  }
  private set leanMessage(value: { id: string; identity: string } | null) {
    this.store.setMeta('codex.active_message', JSON.stringify(value));
  }
  leanBusy(): boolean { return this.leanMessage !== null; }
  /** #237: tokenless error results held for `retryGraceMs`, per shift: a fresh `init` of the same shift cancels them. */
  private heldErrors = new Map<string, { timer: NodeJS.Timeout; identity: string; err: Record<string, unknown> }>();
  private store: Store;
  private cfg: HqConfig;
  private shifts: ShiftManager;
  private inbox: Inbox;
  private foreign: ForeignInjector;
  private uploads: Uploads | null;
  constructor(store: Store, cfg: HqConfig, shifts: ShiftManager, inbox: Inbox, foreign: ForeignInjector = noForeignInjector,
    uploads: Uploads | null = null) {
    this.store = store;
    this.uploads = uploads;
    this.cfg = cfg;
    this.shifts = shifts;
    this.inbox = inbox;
    this.foreign = foreign;
    shifts.on('live', (row) => this.store.bg(this.flush(row.identity), 'mailbox.flush'));
    shifts.on('delta', (row, ev: { kind: string }) => { if (ev.kind === 'text_delta') this.firstWord(row); });
    // `seen` comes only from the host's delivery frames (started/completed = dequeued into the
    // conversation). Assistant text is not proof: a `later` message can still be waiting behind the turn.
    shifts.on('frame', (row, f, live?: boolean) => {
      if (f.t === 'delivery') this.onDelivery(row, f.msgId, f.state, f.error, f.resend, f.live);
      // The CLI retries a request that failed before a token (adi-1 22/10 06:45: error after 2s, a new `init` at once, the
      // message answered): that error is no failure of the turn. A held one is raised only if no new turn begins.
      if (f.t === 'event' && f.ev.kind === 'init' && live !== false) this.dropHeld(row.id);
      if (f.t === 'event' && f.ev.kind === 'result') {
        if (this.leanMessage?.identity === row.identity) this.leanMessage = null;
        // error-watch.ts: a turn that ended in an error he did not cause (a stop he pressed is `interrupted`, #177).
        // `neverRan`: a resume the CLI refused (no transcript) answers so; the shift ends as `resume_rejected` and the next
        // run is a new shift (shifts.ts), so there was no turn to fail.
        // Replayed frames (reattach after an hq restart) were caught the first time.
        if (f.ev.isError && !f.ev.interrupted && !neverRan(f.ev) && live !== false) {
          const err = { shift: row.id, identity: row.identity, subtype: f.ev.subtype, text: (f.ev.text ?? '').slice(0, 1000) };
          if (f.ev.subtype === 'error_during_execution' && tokenless(f.ev)) {
            this.raiseHeld(row.id);
            const timer = setTimeout(() => this.raiseHeld(row.id), this.cfg.timers.retryGraceMs);
            timer.unref();
            this.heldErrors.set(row.id, { timer, identity: row.identity, err });
          } else this.turnError(row.id, row.identity, err);
        }
        this.onTurnEnd(row, f.ev, f.seq);
        this.turnEndAt.set(row.identity, this.store.now());
      }
    });
    shifts.on('ended', (row, reason) => {
      if (this.leanMessage?.identity === row.identity) {
        const m = this.get(this.leanMessage.id);
        this.leanMessage = null;
        if (m && ['queued', 'delivered'].includes(m.state)) this.fail({ ...m, error: 'משמרת Codex הסתיימה לפני קבלת הפנייה; אפשר לשלוח אותה מחדש' });
      }
      this.raiseHeld(row.id); this.requeueUndelivered(row);
      if (row.kind === 'chat') this.passOnChat(row, reason);
    });
    shifts.on('unread', (row) => {
      const rows = this.store.db.prepare(`SELECT id FROM messages WHERE shift_id = ? AND state = 'delivered' ORDER BY created_at, rowid`).all(row.id) as { id: string }[];
      for (const r of rows) this.onDelivery(row, r.id, 'failed', 'the shift ended before it was read', true);
      this.dropOwnAsks(row);
    });
  }

  /** A new turn began: the held error was the CLI's own retry, nothing to raise. */
  private dropHeld(shift: string): void {
    const h = this.heldErrors.get(shift);
    if (h) { clearTimeout(h.timer); this.heldErrors.delete(shift); }
  }
  /** The grace ended (or the shift did, or another error came): the held error is real. */
  private raiseHeld(shift: string): void {
    const h = this.heldErrors.get(shift);
    if (!h) return;
    clearTimeout(h.timer); this.heldErrors.delete(shift);
    this.turnError(shift, h.identity, h.err);
  }

  private turnError(shift: string, identity: string, err: Record<string, unknown>): void {
    this.store.emit('turn.error', identity, err);
    const row = this.shifts.get(shift);
    // Its Claude Code still holds what came in behind the turn: stopped first, so nothing is both passed on and answered.
    if (row?.kind === 'chat') this.store.bg(this.shifts.stop(row.id, 'turn_error', row.started_at), 'mailbox.chat_stop');
  }

  /**
   * A conversation with a finished worker ended: what it read and did not answer goes to the one responsible, however it
   * ended (a turn cut off while hq was down leaves no other trace). What is still queued starts the next conversation
   * after an ordinary end, and goes the same way after one that broke off.
   */
  private passOnChat(row: ShiftRow, reason: string): void {
    for (const m of this.unanswered(row.identity)) {
      if (m.state === 'queued' ? reason !== 'task_done' : m.shift_id === row.id && (m.state === 'delivered' || m.state === 'seen') && m.delivered_at! >= row.started_at) this.notStarted(m);
    }
  }

  /** hq's own asks (account login): the answer goes straight here, in process: never the store, never the WS. */
  onHqAnswer: ((askId: string, answer: string) => void) | null = null;
  /** Stale messages of a worker on a node that never took its task: true = handled there (the task moved here). */
  nodeFallback: ((identity: string) => Promise<boolean>) | null = null;
  /** #224: a stale task brief its worker never took: true = the scheduler took it back (the task starts again). */
  briefStale: ((m: MessageRow) => Promise<boolean>) | null = null;
  /** The machine is too loaded for one more shift: his message to a finished worker is kept, and he chooses (holdBusy). */
  chatBusy: (() => boolean) | null = null;
  /** #224: a task worker between failed starts: its next start brings it up, so nothing here wakes it. */
  startPending: ((identity: string) => boolean) | null = null;

  /** The owner's and the manager's names in texts, from org.yaml (re-read when it changes). */
  get names(): CompanyNames { return loadNames(this.cfg.companyDir, this.cfg.managerId); }
  /** The servers' own names, which the owner reads as "השרת": this machine, its nodes that are servers (not a portable one), the probe witness. */
  private machineNames(): string[] {
    return [hostname(), ...(this.cfg.nodes ?? []).filter((n) => !n.portable).map((n) => n.name), ...(this.cfg.probeWitness?.name ? [this.cfg.probeWitness.name] : [])];
  }

  label(id: string): string {
    if (id === OWNER) return this.names.owner.name;
    if (id === 'hq') return 'hq';
    const i = getIdentity(this.store, id);
    return i ? i.name : id; // symbols are icon names (Material Symbols), not text
  }

  /**
   * The stdin envelope (B.4): the worker knows who it's from and replies with `ref`. An attached image is
   * a path on this machine: Read on it shows the worker the image itself.
   */
  envelope(m: Pick<MessageRow, 'id' | 'from_identity' | 'urgency' | 'body' | 'kind' | 'ref'> & { attachments?: AttachmentDTO[] | null; dictated?: number }): string {
    const ref = m.ref ? ` · ref: ${m.ref}` : '';
    const files = (m.attachments ?? []).map((a) => this.uploads?.description(a.id) ?? '[attached file: the file is not on the server]');
    const body = [m.body, m.dictated && DICTATED_NOTE, ...files].filter(Boolean).join('\n');
    return `[Message from ${this.label(m.from_identity)} (${m.from_identity}) · urgency: ${URGENCY_WORD[m.urgency]} · ${m.id}${ref}]\n${body}`;
  }

  get(id: string): MessageRow | undefined {
    const r = this.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as StoredRow | undefined;
    if (!r) return undefined;
    const m=hydrate(r);
    return this.currentAttachments(m);
  }

  private currentAttachments(m:MessageRow):MessageRow {
    const artifact = m.id.startsWith('artifact-') ? artifactInfo(this.store,m.id.slice(9)) : null;
    if (artifact) m = {...m, artifact};
    if (m.forwarded_id) m = {...m, forwarded: this.forwardedTo(m.forwarded_id)};
    if(!m.attachments?.length)return m;
    return {...m,attachments:m.attachments.map(a=>{const u=this.uploads?.get(a.id);return u?toDTO(u):a;})};
  }

  /** Follows the copies: the one it went to may have finished before reading it too. */
  private forwardedTo(copy: string): ForwardedTo | null {
    const q = this.store.db.prepare('SELECT id, to_identity, state, forwarded_id FROM messages WHERE id = ?');
    let c = q.get(copy) as Pick<MessageRow, 'id' | 'to_identity' | 'state' | 'forwarded_id'> | undefined;
    while (c?.forwarded_id) c = q.get(c.forwarded_id) as typeof c;
    if (!c || c.state === 'failed') return null;
    const reply = this.store.db.prepare(`SELECT id FROM messages WHERE ref = ? AND from_identity = ? AND to_identity = ?
      AND kind NOT IN ('system','note') ORDER BY created_at, rowid LIMIT 1`).get(c.id, c.to_identity, OWNER) as { id: string } | undefined;
    return { to: c.to_identity, id: c.id, reply: reply?.id ?? null };
  }

  /** The copy [id] failed or was answered: the message it was made from shows it. */
  private announceOriginal(id: string): void {
    const o = this.store.db.prepare('SELECT id FROM messages WHERE forwarded_id = ?').get(id) as { id: string } | undefined;
    if (!o) return;
    const m = this.get(o.id)!;
    this.store.emit('message.state', m.to_identity, { id: m.id, state: m.state, from: m.from_identity, to: m.to_identity, forwarded: m.forwarded });
    this.announceOriginal(m.id);
  }

  /** His (OWNER) is the last line of every conversation: a note is not one, or a busy worker's notes push the others out. */
  list(identity: string, limit = 200, beforeTs?: number): MessageRow[] {
    return (this.store.db.prepare(`SELECT * FROM messages WHERE (to_identity = ? OR from_identity = ?) AND created_at < ?
      ${identity === OWNER ? "AND kind != 'note'" : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(identity, identity, beforeTs ?? Number.MAX_SAFE_INTEGER, limit) as StoredRow[]).map(r=>this.currentAttachments(hydrate(r)));
  }

  private setState(id: string, state: MessageState, extra: Record<string, unknown> = {}): void {
    const col = { delivered: 'delivered_at', seen: 'seen_at', handled: 'handled_at', failed: 'failed_at', queued: null }[state];
    const sets = ['state = @state', ...(col ? [`${col} = COALESCE(${col}, @now)`] : []), ...Object.keys(extra).map((k) => `${k} = @${k}`)];
    this.store.db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = @id`).run({ id, state, now: this.store.now(), ...extra });
    const m = this.get(id)!;
    this.store.emit('message.state', m.to_identity, { id, state, from: m.from_identity, to: m.to_identity, ...(m.forwarded ? { forwarded: m.forwarded } : {}) });
    if (state === 'failed') this.announceOriginal(id);
    // The manager takes messages again: "a message to him failed" is over (fail keeps it one item while it lasts).
    if (state === 'delivered' && m.to_identity === this.cfg.managerId) {
      const open = this.store.db.prepare(`SELECT id FROM inbox WHERE kind = 'delivery_failure' AND from_identity = ? AND state = 'open'`).all(m.to_identity) as { id: number }[];
      for (const r of open) this.inbox.resolve(r.id);
    }
  }

  /** What his message waits for, to the app on the same `message.state` stream (the state itself is unchanged). */
  private setWaiting(id: string, w: WaitingOn | ServerBusy): void {
    this.store.db.prepare('UPDATE messages SET waiting_on = ? WHERE id = ?').run(JSON.stringify(w), id);
    const m = this.get(id)!;
    this.store.emit('message.state', m.to_identity, { id, state: m.state, from: m.from_identity, to: m.to_identity, waiting_on: w });
  }

  /** Store then deliver. Idempotent by msg_id: a retried request returns the existing message. */
  tell(req: TellRequest & { kind?: MessageKind; text_ref?: string; cache_miss?: MessageRow['cache_miss']; attachments?: string[]; chat?: boolean; fyi?: boolean; alert_hint?: 'fyi' | 'eta' | null; dictated?: boolean;
    /** He chose whoever is responsible over the finished worker itself. */ pass_on?: boolean }): MessageRow {
    const id = req.msg_id ?? `m-${randomUUID()}`;
    const existing = this.get(id);
    if (existing) return existing;
    const files = this.attachmentsFor(req.attachments ?? []);
    if (!req.to || (!req.body && !files.length)) throw new Error('to and body are required');
    const from = req.from ?? OWNER;
    // What closes an ask: an explicit answer (the app's button or reply, `answer`), or his own words in that worker's
    // conversation while its card is open. A worker's tell closes nothing, the manager's included: with ref=<ask> on
    // an escalated ask it is a note on the card, unless it opens with the decision line ("החלטתי במקומך").
    if (req.ref && from === this.cfg.managerId) {
      const a = this.getAsk(req.ref);
      if (a && a.from_identity === req.to && a.state === 'escalated') {
        if (MANAGER_DECISION.test(req.body ?? '')) {
          // hq's own ask (a fault the error-catcher caught) reads the decision itself, without the line around it.
          const words = a.from_identity === 'hq' ? (req.body ?? '').replace(MANAGER_DECISION, '') : req.body ?? '';
          this.answer(a.id, words, 'manager', undefined, req.attachments);
          // hq has no mailbox to answer to: the manager's words are kept as a message to it, below.
          const m = this.lastAnswer(a.id);
          if (m) return m;
        }
        this.store.db.prepare('UPDATE asks SET manager_note = ? WHERE id = ?').run(req.body ?? '', a.id);
        this.store.emit('ask.noted', a.from_identity, this.getAsk(a.id)!);
      }
    }
    const passOn = req.pass_on === true && from === OWNER && this.taskClosed(req.to);
    if (req.chat && !passOn && from === OWNER && (req.kind ?? 'tell') === 'tell') {
      const target = req.ref ? this.getAsk(req.ref) : undefined;
      const open = target ? [target] : (this.store.db.prepare(`SELECT * FROM asks WHERE from_identity = ? AND state IN ('open','escalated')`).all(req.to) as AskRow[]).map(askDTO);
      if (open.length === 1 && open[0]!.from_identity === req.to && (open[0]!.state === 'open' || open[0]!.state === 'escalated')) {
        this.answer(open[0]!.id, req.body ?? '', 'owner', undefined, req.attachments, req.dictated);
        return this.lastAnswer(open[0]!.id)!;
      }
      // #297 (25/10: "יאללה תריץ" in the chat, and the GO card stayed open): his words on an open GO of this worker's close
      // it as on the card. With a ref to the card they are his answer on it (only a clear yes or no closes it, as reply);
      // without one, only a clear yes, only when it is the worker's one open GO and no question of its is open (that "כן" may be
      // the answer to one of them). A no without a ref may be about anything.
      const go = this.chatGo(req.to, req.ref);
      if (go && (go.byRef || (goVerdict(req.body ?? '') === 'yes' && !open.some((a) => a.from_identity === req.to)))) {
        // No one to answer for it (the worker is gone): his words go on as an ordinary message.
        let r: ReturnType<Mailbox['reply']> | null = null;
        try { r = this.reply(go.id, req.body ?? '', req.attachments ?? [], req.dictated); } catch { /* falls through */ }
        if (r?.message) return r.message;
      }
    }
    const now = this.store.now();
    const priority = req.priority ?? (req.urgency === 'urgent' ? 'now' : 'next');
    // For the record only: a worker's plain tell to another worker. His words, hq's notes, answers and `now` always wake.
    // Nor a reply to what the recipient itself sent: it may be waiting on it (as in gathers()).
    const fyi = req.fyi === true && from !== OWNER && from !== 'hq' && req.to !== OWNER && req.to !== 'hq'
      && (req.kind ?? 'tell') === 'tell' && priority !== 'now' && !(req.ref && this.get(req.ref)?.from_identity === req.to);
    this.store.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, kind, body, urgency, priority, ref, text_ref, attachments, created_at, fyi, alert_hint, cache_miss, dictated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, from, req.to, req.kind ?? 'tell', req.to === OWNER && req.kind === 'system' ? ownerSystemCopy(req.body ?? '', (id) => this.label(id), this.machineNames()) : req.body ?? '', req.urgency ?? 'normal',
      priority, req.ref ?? null, req.text_ref ?? null, files.length ? JSON.stringify(files) : null, now, fyi ? 1 : 0, req.to === OWNER && priority !== 'now' ? (req.alert_hint ?? (req.fyi ? 'fyi' : null)) : null,
      req.cache_miss ? JSON.stringify(req.cache_miss) : null, req.dictated ? 1 : 0);
    const m = this.get(id)!;
    this.store.emit('message.new', req.to, m);
    // A reply that references a message marks that message handled (B.4 `handled`).
    if (req.ref) {
      const orig = this.get(req.ref);
      if (orig && orig.to_identity === from && orig.state !== 'handled' && orig.state !== 'failed') this.setState(orig.id, 'handled');
      if (orig && orig.to_identity === from && req.to === OWNER) this.announceOriginal(orig.id);
    }
    if (passOn) this.failClosed(m);
    else this.store.bg(this.deliver(id), 'mailbox.deliver');
    return this.get(id)!;
  }

  /** Upload ids → what the message carries. An id that was never uploaded is the client's error, not a silent drop. */
  private attachmentsFor(ids: string[]): AttachmentDTO[] {
    if (!ids.length) return [];
    if (ids.length > 20) throw new Error('attachments must be at most 20');
    return ids.map((id) => {
      const u = this.uploads?.get(id);
      if (!u) throw new Error(`attachments must be uploaded first: no upload ${id}`);
      return toDTO(u);
    });
  }

  markHandled(id: string): boolean {
    const m = this.get(id);
    if (!m || m.state === 'failed') return false;
    if (m.state !== 'handled') this.setState(id, 'handled');
    return true;
  }

  /** One delivery attempt over the best channel available right now. */
  /**
   * `retry` asks the host to write a fresh stdin line for a message it never got accepted (written/failed).
   * Without it a re-send is idempotent in the host and only reports the stored state.
   */
  async deliver(id: string, retry = false, force = false): Promise<void> {
    if (this.deliveryPaused) return;
    if (!this.cfg.codexLean) return this.deliverOne(id, retry, force);
    const m = this.get(id);
    if (!m || m.state !== 'queued') return;
    if (m.to_identity === OWNER || m.to_identity === 'hq') return this.deliverOne(id, retry);
    const since = Number(this.store.getMeta('codex.lean_since') ?? 0);
    // Old prompts and autonomous peer/system messages stay pending, never replayed into a new provider.
    if (m.from_identity !== OWNER || m.created_at < since) return;
    const run = this.leanDispatch.catch(() => {}).then(async () => {
      if (this.deliveryPaused || !this.cfg.codexLean) return;
      if (this.get(id)?.state !== 'queued') return;
      if (this.leanMessage) return;
      if (this.shifts.active().some((s) => s.account === 'codex' && (s.in_turn || s.state === 'starting'))) return;
      const cur = this.shifts.current(m.to_identity);
      if (!cur || cur.account !== 'codex') {
        try { await this.shifts.request(m.to_identity, { reason: 'message' }); }
        catch (e) { this.fail({ ...m, error: String(e) }); return; }
      }
      await this.deliverOne(id, retry);
    });
    this.leanDispatch = run;
    return run;
  }

  private async deliverOne(id: string, retry = false, force = false): Promise<void> {
    let m = this.get(id);
    if (!m || m.state !== 'queued') return;
    // Its shift is being stopped: what goes in now is not read. Decided after the stop, as for a shift that is gone.
    const cur = this.shifts.current(m.to_identity);
    const stop = cur && this.shifts.stopDone(cur.id);
    if (stop) {
      await stop;
      m = this.get(id);
      if (!m || m.state !== 'queued') return;
    }
    // For the record only (27/10, quota): it waits for the recipient's next turn or shift, and never starts one.
    if (!force && this.heldFyi(m)) return;
    // Gathered (24/10, quota): a worker's message that can wait waits for the batch, and wakes the worker once for all of it.
    if (!force && this.heldUntil(m) > this.store.now()) return;
    if (this.holdBusy(m)) return;
    this.store.db.prepare('UPDATE messages SET attempts = attempts + 1, last_attempt_at = ? WHERE id = ?').run(this.store.now(), id);

    if (m.to_identity === 'hq') {
      // hq is not a worker: a reply to a system notice is recorded and closed, never delivered to a shift.
      this.setState(id, 'handled');
      return;
    }
    if (m.to_identity === OWNER) {
      // The app is his channel: the message is in his conversation the moment it's stored.
      this.setState(id, 'delivered');
      return;
    }
    // Files have their readable representation before a worker sees the envelope.
    for (const file of m.attachments ?? []) await this.uploads?.prepare(file.id);
    // A standing worker's message about one task of its (its prompt, close_team's handoff ask) dies with that task:
    // it never reaches the session of the next task, and never wakes the worker in the checkout after the close.
    const bound = this.boundTask(m);
    if (bound != null && this.taskDone(bound)) { this.failBound(m); return; }
    const shift = this.shifts.current(m.to_identity);
    if (shift?.kind === 'foreign') {
      try {
        if (!shift.pid) throw new Error('foreign session has no pid');
        await this.foreign.injectForeign(shift.pid, this.envelope(m), { fromName: this.label(m.from_identity), priority: m.priority });
        this.setState(id, 'delivered', { shift_id: shift.id });
      } catch (e) {
        this.store.db.prepare('UPDATE messages SET error = ? WHERE id = ?').run((e as Error).message, id);
      }
      return;
    }
    // Up only to talk with him: to everyone else its task is closed. hq's own (an op it refused) goes in.
    const chat = shift?.kind === 'chat';
    if (chat && m.from_identity !== OWNER && m.from_identity !== 'hq') { this.failClosed(m); return; }
    const text = this.envelope(m) + (chat ? this.chatNote(m.to_identity) : '');
    const conn = shift ? this.shifts.connection(shift.id) : undefined;
    if (shift && conn?.isLive) {
      try {
        if (this.cfg.codexLean) this.leanMessage = { id, identity: m.to_identity };
        this.store.db.prepare('UPDATE messages SET shift_id = ? WHERE id = ?').run(shift.id, id);
        // Only his explicit stop ("עצור") stops the worker, and only out of a tool that is safe to cut (shift-host
        // safe-tools.ts, adi 21/10/2026); otherwise it goes in right after the running tool. Every other `now`, his
        // included, goes on the wire as `next`: the CLI takes a `now` line by ending the open turn (error_during_execution,
        // the work so far lost), and a `next` one joins that turn after its running step, or starts a turn when idle.
        const stop = m.from_identity === OWNER && m.kind === 'tell' && isStopRequest(m.body) ? { stopIfSafe: true } : undefined;
        const wire: Priority = stop ? 'now' : m.priority === 'now' ? 'next' : m.priority;
        // Idempotent on msgId in the host: a resend after an hq crash returns the current state instead.
        let r = await conn.send(id, text, wire, retry, stop);
        // The host remembers this msgId as never accepted (e.g. its claude restarted): write it again.
        if (r?.state === 'failed' && !retry && !this.cfg.codexLean) r = await conn.send(id, text, wire, true);
        if (r?.waitingOn) this.setWaiting(id, r.waitingOn);
        if (r) this.onDelivery(shift, id, r.state);
        // A turn this message starts (or joins) carries what waited for the record: the CLI folds it into the same turn.
        if (r && !m.fyi) await this.flushFyi(m.to_identity);
      } catch (e) {
        // A timeout/disconnect is not proof of rejection: the host may already be running this prompt.
        // Keep the durable slot until its delivery/result/exit is reconciled.
        this.store.db.prepare('UPDATE messages SET error = ? WHERE id = ?').run((e as Error).message, id);
      }
      return;
    }
    if (!shift) {
      // A task worker whose task is done is not woken again (it would take a slot as <identity>-2).
      if (this.taskClosed(m.to_identity)) {
        if (m.from_identity !== OWNER || m.kind !== 'tell' || this.shifts.chatRefusal(m.to_identity) != null) { this.failClosed(m); return; }
        // He wrote to it: it comes up to talk only. A start that fails passes the message on (`ended`, or here).
        try { await this.shifts.request(m.to_identity, { reason: 'message', chat: true }); } catch (e) {
          this.store.emit('mailbox.chat_failed', m.to_identity, { id, error: (e as Error).message });
          const now = this.get(id);
          if (now?.state === 'queued') this.notStarted(now);
        }
        return;
      }
      // Its task has not started yet (a worktree being set up, back from a node): its start brings the shift up in the
      // task's worktree, and the flush on `live` delivers this. A wake now would start it in hq's default cwd.
      if (this.waitsForStart(m.to_identity)) return;
      // Resting or dead: wake it. The message becomes the first prompt once the host is live (flush on `live`).
      try {
        // Bound to its task: shifts.request refuses under the identity's lock if close_team got there first.
        await this.shifts.request(m.to_identity, { reason: 'message', ...(bound != null ? { taskId: bound } : {}) });
      } catch (e) {
        if (bound != null && this.taskDone(bound)) { this.failBound(m); return; }
        this.store.db.prepare('UPDATE messages SET error = ? WHERE id = ?').run(`wake failed: ${(e as Error).message}`, id);
      }
    }
    // shift exists but not live yet: `live` → flush() delivers it.
  }

  /**
   * The server is too busy to bring a finished worker up for his message: it is kept, and he chooses to wait or to send it
   * to the lead. Kept as never attempted, so every sweep tries again and none calls it stale. Room before he chose: it goes
   * to the worker he wrote to, as if the server had never been busy.
   */
  private holdBusy(m: MessageRow): boolean {
    const held = serverBusy(m);
    if (m.from_identity === OWNER && m.kind === 'tell' && !this.shifts.current(m.to_identity) && this.taskClosed(m.to_identity)
      && this.shifts.chatRefusal(m.to_identity) == null && this.chatBusy?.()) {
      if (held && held.busy !== 'starting') return true;
      // He already waits for this worker: what he adds waits too, without asking again.
      const waits = this.store.db.prepare(`SELECT 1 FROM messages WHERE to_identity = ? AND state = 'queued' AND json_extract(waiting_on, '$.busy') = 'wait' LIMIT 1`).get(m.to_identity);
      this.store.db.prepare('UPDATE messages SET last_attempt_at = NULL WHERE id = ?').run(m.id);
      this.setWaiting(m.id, { busy: waits ? 'wait' : 'choose', lead: this.responsibleFor(m.to_identity) });
      return true;
    }
    // It did not come up: only his tap tries again, or another message that brought it up.
    if (held?.busy === 'failed' && !this.shifts.current(m.to_identity) && this.shifts.chatRefusal(m.to_identity) == null) return true;
    // On its way, so no longer his to send elsewhere (chooseBusy).
    if (held && held.busy !== 'starting') this.setWaiting(m.id, { ...held, busy: 'starting' });
    return false;
  }

  /** The conversation did not start, or broke off: a message the busy server kept is his to decide on, any other goes to the lead. */
  private notStarted(m: MessageRow): void {
    const held = serverBusy(m);
    if (!held) { this.failClosed(m); return; }
    if (held.busy !== 'starting') return;
    this.store.db.prepare('UPDATE messages SET last_attempt_at = NULL, resurrected = 0 WHERE id = ?').run(m.id);
    this.setWaiting(m.id, { ...held, busy: 'failed' });
  }

  /** His choice for a message holdBusy keeps. False: it is no longer kept (it went on), or nobody else can take it. */
  chooseBusy(id: string, to: 'worker' | 'lead'): boolean {
    const m = this.get(id), held = m && serverBusy(m);
    if (!held || held.busy === 'starting') return false;
    if (to === 'worker') {
      this.setWaiting(id, { ...held, busy: 'wait' });
      this.store.bg(this.deliver(id), 'mailbox.deliver'); // there may be room by now
      return true;
    }
    if (!this.responsibleFor(m.to_identity)) return false;
    this.failClosed(m);
    return true;
  }

  /**
   * A message for the record waits while its recipient is not in a turn: no live shift (resting, its task not started),
   * or a live one that is idle. It goes in with the next turn (a message that starts one, a turn already running) or the
   * next shift (flush on `live`): the wake hq schedules anyway (a task's rest wake, the manager's rounds). One to a task
   * that closed meanwhile is dropped quietly: it asked nothing of anyone.
   */
  heldFyi(m: Pick<MessageRow, 'id' | 'fyi' | 'state' | 'to_identity'>): boolean {
    if (!m.fyi || m.state !== 'queued') return false;
    const cur = this.shifts.current(m.to_identity);
    if (cur?.kind === 'foreign') return false;
    if (cur && cur.kind !== 'chat' && cur.state === 'live' && cur.in_turn && this.shifts.connection(cur.id)?.isLive) return false;
    if ((!cur || cur.kind === 'chat') && this.taskClosed(m.to_identity)) { this.setState(m.id, 'failed', { error: 'לידיעה בלבד, והמשימה נסגרה לפני שנמסרה' }); return true; }
    return true;
  }

  /** What waited for the record goes in now, behind a turn that began. */
  private async flushFyi(identity: string): Promise<void> {
    const rows = this.store.db.prepare(`SELECT id FROM messages WHERE to_identity = ? AND state = 'queued' AND fyi = 1 ORDER BY created_at, rowid`)
      .all(identity) as { id: string }[];
    for (const r of rows) await this.deliver(r.id, false, true);
  }

  /** Deliver everything still queued for an identity (called when its shift goes live): what was gathered goes with it. */
  async flush(identity: string): Promise<void> {
    const rows = this.store.db.prepare(`SELECT id FROM messages WHERE to_identity = ? AND state = 'queued' ORDER BY created_at, rowid`)
      .all(identity) as { id: string }[];
    for (const r of rows) await this.deliver(r.id, false, true);
  }

  /**
   * A message one worker sends another that can wait (not `now`, not his, not an answer or an escalation) to a standing
   * worker goes in at once when nothing of the kind went to that worker in the last `gatherMs`: the first one may be a
   * question its sender waits on (yoav 24/10), and so does a reply to what the recipient sent. What follows inside that window is gathered, and goes in together when it
   * ends (the CLI folds lines that wait behind a turn into it), or at once with anything that goes in sooner: a shift
   * that comes up, a turn already running. Each one used to wake a lead for a whole turn (task-496: 214 of 334 lead
   * wakes in 3 days were such messages). 0 = not held.
   */
  heldUntil(m: Pick<MessageRow, 'from_identity' | 'to_identity' | 'priority' | 'kind' | 'state' | 'ref'>): number {
    const gather = this.cfg.batching.enabled ? this.cfg.batching.gatherMs : 0;
    if (!gather || !this.gathers(m)) return 0;
    const cur = this.shifts.current(m.to_identity);
    if (cur && cur.kind !== 'foreign' && cur.state === 'live' && cur.in_turn) return 0;
    // The window opens at the last such message (a reply that went in at once is not one) that went in before the oldest one still waiting came: a batch going in
    // now (its first line moves that "last") is all due together.
    const waiting = (this.store.db.prepare(`SELECT from_identity, to_identity, priority, kind, state, ref, created_at FROM messages
      WHERE to_identity = ? AND state = 'queued' AND last_attempt_at IS NULL ORDER BY created_at, rowid`).all(m.to_identity) as
      (Pick<MessageRow, 'from_identity' | 'to_identity' | 'priority' | 'kind' | 'state' | 'ref'> & { created_at: number })[]).find((o) => this.gathers(o));
    if (!waiting) return 0;
    const last = this.store.db.prepare(`SELECT MAX(delivered_at) AS t FROM messages WHERE to_identity = ? AND delivered_at IS NOT NULL
      AND delivered_at <= ? AND priority != 'now' AND kind NOT IN ('answer','escalation') AND from_identity NOT IN (?, 'hq')
      AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.id = messages.ref AND o.from_identity = messages.to_identity)`)
      .get(m.to_identity, waiting.created_at, OWNER) as { t: number | null };
    return last.t == null ? 0 : last.t + gather;
  }

  private gathers(m: Pick<MessageRow, 'from_identity' | 'to_identity' | 'priority' | 'kind' | 'state' | 'ref'>): boolean {
    if (m.state !== 'queued' || m.priority === 'now' || m.kind === 'answer' || m.kind === 'escalation') return false;
    if (m.from_identity === OWNER || m.from_identity === 'hq' || !getIdentity(this.store, m.from_identity)) return false;
    // A reply to what the recipient itself sent: it may be waiting on it.
    if (m.ref && this.get(m.ref)?.from_identity === m.to_identity) return false;
    const to = getIdentity(this.store, m.to_identity);
    return !!to && to.active === 1 && to.team_kind !== 'task';
  }

  /**
   * Host delivery states → mailbox states (shift-protocol.ts, measured on 2.1.303):
   * delivered = the CLI accepted the line (any priority) → `delivered`;
   * started/completed = dequeued into the conversation → `seen`. `written` is not an ack.
   * failed with `resend` = accepted, and claude died before reading it → `queued` again (#26).
   * With `live` the worker is still up: sent to it once more at once, and a second failure is a visible one. Left to the
   * sweep, it would restart a shift that may be at work on another message.
   */
  private onDelivery(row: Pick<ShiftRow, 'id'>, msgId: string, state: DeliveryState, error?: string, resend = false, live = false): void {
    const m = this.get(msgId);
    if (!m) return;
    if (state === 'failed') {
      this.store.db.prepare('UPDATE messages SET error = ? WHERE id = ?').run(error ?? 'host reported failure', msgId);
      if (this.cfg.codexLean) {
        if (this.leanMessage?.id === msgId) this.leanMessage = null;
        this.fail({ ...m, error: error ?? 'Codex לא קיבל את הפנייה; אפשר לשלוח מחדש' });
      } else if (resend && live && m.state === 'delivered') {
        if (m.resurrected) { this.fail({ ...m, error: 'Codex לא התחיל לעבוד על ההודעה, גם בניסיון שני' }); return; }
        this.setState(msgId, 'queued', { shift_id: null, delivered_at: null, held_by_cli: 0, waiting_on: null, resurrected: 1, last_attempt_at: this.store.now() });
        this.store.emit('message.retry', m.to_identity, { id: msgId });
        this.store.bg(this.deliver(msgId, true, true), 'mailbox.resend');
      } else if (resend && m.state === 'delivered') {
        // `resurrected` stays: a message that keeps landing in a dying claude ends as a visible failure (sweep).
        // An fyi goes back to waiting for the next turn, never a wake of its own.
        this.setState(msgId, 'queued', { shift_id: null, delivered_at: null, held_by_cli: 0, waiting_on: null,
          last_attempt_at: m.fyi ? null : this.store.now() });
      }
      return;
    }
    if (state === 'written') return;
    if (m.state === 'queued') this.setState(msgId, 'delivered', { shift_id: row.id, error: null });
    if ((state === 'started' || state === 'completed') && this.get(msgId)!.state === 'delivered') {
      this.setState(msgId, 'seen');
      if (m.from_identity === OWNER && m.kind === 'tell') this.awaitingWord.set(m.to_identity, true);
    }
  }

  /** identity → a message of his it read may still wait for its first word. Absent (after an hq restart): look once. */
  private awaitingWord = new Map<string, boolean>();
  /** identity → when its last turn ended: a message it read before that and left unanswered ("תודה") gets no word of a
   *  later turn. Absent (after an hq restart): the last `engine.result` in the log. */
  private turnEndAt = new Map<string, number>();
  /** The first streamed word of a worker after it read his message: one UPDATE per message, not per token. */
  private firstWord(row: Pick<ShiftRow, 'id' | 'identity'>): void {
    if (this.awaitingWord.get(row.identity) === false) return;
    this.awaitingWord.set(row.identity, false);
    const since = this.turnEndAt.get(row.identity) ?? (this.store.db.prepare(`SELECT MAX(ts) FROM events WHERE identity = ? AND type = 'engine.result'`)
      .pluck().get(row.identity) as number | null) ?? 0;
    this.store.db.prepare(`UPDATE messages SET first_word_at = ? WHERE to_identity = ? AND from_identity = ? AND kind = 'tell'
      AND state = 'seen' AND shift_id = ? AND first_word_at IS NULL AND seen_at > ?`).run(this.store.now(), row.identity, OWNER, row.id, since);
  }

  /**
   * The conversation model with the owner (chat.md §2.3א): in a turn he is in, the worker's own text IS the reply. It
   * becomes one stored message worker → owner (ref = his last message, text_ref = the engine messageId), so it is in
   * his conversation list and the app shows the streamed bubble and the stored message as a single item.
   * One rule, no exceptions by tool: every text block the worker wrote after his first message was read in the turn is
   * stored, in order. A `tell`, an `ask` or a GO to him in the same turn are separate messages and cut nothing: he saw
   * the text stream in, so it stays (08/11: adi's "מה נשאר לפני ההשקה" after a test tell; 07/11: dana's two answers,
   * written after an ask he had answered mid-turn, vanished). The cost is a narration after a card ("שאלתי אותך") when
   * a worker writes one, which the system prompt already tells it not to.
   * His message is handled only when something reached him after he sent it in: text stored in the reply, a tool call
   * to him, or a message stored to him. One that joined after the last of those stays unanswered.
   * The turn is the event-log window after this shift's previous `engine.result` up to this one (indexed on
   * identity, seq). Its triggers are his messages dequeued (`seen`) inside that window and still unanswered, so a
   * message left over from an errored turn never turns a later, unrelated turn's text into a reply. Everything
   * comes from the store, so a result replayed after an hq restart still yields exactly one reply (`<msg>-reply`).
   */
  private onTurnEnd(row: Pick<ShiftRow, 'id' | 'identity'>, ev: { isError: boolean; text?: string }, logSeq: number): void {
    const db = this.store.db;
    type Ev = { seq: number; ts: number; data: string };
    const results = (db.prepare(`SELECT seq, ts, data FROM events WHERE identity = ? AND type = 'engine.result' ORDER BY seq DESC LIMIT 50`)
      .all(row.identity) as Ev[]).filter((r) => shiftOf(r.data) === row.id);
    if (!results.length) return;
    const cur = results[0]!;
    // First turn of the shift: the window starts at its `starting`, never at the start of the worker's history.
    const start = results[1] ?? (db.prepare(`SELECT seq, ts, data FROM events WHERE identity = ? AND type = 'shift.state' ORDER BY seq DESC LIMIT 50`)
      .all(row.identity) as Ev[]).find((r) => shiftOf(r.data) === row.id && (JSON.parse(r.data) as { state?: string }).state === 'starting');
    const window = (db.prepare(`SELECT seq, type, data FROM events WHERE identity = ? AND seq > ? AND seq < ? ORDER BY seq`)
      .all(row.identity, start?.seq ?? 0, cur.seq) as { seq: number; type: string; data: string }[])
      .map((r) => ({ seq: r.seq, type: r.type, data: JSON.parse(r.data) as Record<string, any> }));
    // Tool calls of the turn that reached him (its op may be ingested after the result).
    const reaching = window.filter((e) => {
      if (e.type !== 'engine.tool_use' || e.data.shift !== row.id || e.data.ev?.parentToolUseId) return false;
      const { name, input } = e.data.ev as { name?: string; input?: { to?: unknown } };
      if (OWNER_FACING_TOOLS.has(name ?? '')) return true;
      if (name !== 'mcp__company__tell') return false;
      // A `to` that is no identity ("רן") was meant for him; ingest rejects it and the worker resends.
      const to = typeof input?.to === 'string' ? input.to : '';
      return to === OWNER || (to !== 'hq' && !getIdentity(this.store, to));
    });
    const seenSeq = new Map<string, number>();
    for (const e of window) if (e.type === 'message.state' && e.data.state === 'seen' && e.data.from === OWNER) seenSeq.set(String(e.data.id), e.seq);
    const triggers = [...seenSeq.keys()]
      .map((id) => this.get(id))
      // A tell to him with `ref` marked his message handled on the spot; the turn's text is still the reply to it.
      .filter((m): m is MessageRow => !!m && m.shift_id === row.id && (m.state === 'seen' || (m.state === 'handled' && !!db.prepare(
        `SELECT 1 FROM messages WHERE from_identity = ? AND to_identity = ? AND kind = 'tell' AND ref = ? AND id != ? LIMIT 1`)
        .get(row.identity, OWNER, m.id, `${m.id}-reply`))));
    if (!triggers.length) { this.saveNote(row, cur.seq, window, reaching.length > 0, start?.ts ?? 0); return; }
    // Text of work that began before his message arrived mid-turn is not part of the reply to it.
    const firstTriggerSeq = Math.min(...triggers.map((t) => seenSeq.get(t.id)!));
    // What it wrote before his message came mid-turn is not the reply to it, and stays in his conversation as such a note.
    const before = window.filter((e) => e.seq < firstTriggerSeq);
    if (before.length) this.saveNote(row, cur.seq, before, reaching.some((e) => e.seq < firstTriggerSeq), start?.ts ?? 0);
    // The last moment something reached him: a tool call to him, or a message stored to him (any path: MCP, the API from Bash).
    let lastReachSeq = reaching.at(-1)?.seq ?? 0;
    const lastStoredAt = (db.prepare(`SELECT MAX(created_at) FROM messages WHERE from_identity = ? AND to_identity = ? AND kind != 'note'
      AND id NOT IN (${triggers.map(() => '?').join(',')}) AND created_at >= ?`).pluck()
      .get(row.identity, OWNER, ...triggers.map((t) => `${t.id}-reply`), Math.min(...triggers.map((t) => t.seen_at ?? t.created_at))) as number | null) ?? 0;
    if (!ev.isError) {
      // All the text the worker wrote to him after his message was read, in order: nothing he saw stream in is cut.
      const blocks = window
        .filter((e) => e.type === 'engine.text' && e.data.shift === row.id && e.seq > firstTriggerSeq)
        .map((e) => ({ seq: e.seq, ...(e.data.ev as { text?: string; messageId?: string }) }))
        .filter((b) => (b.text ?? '').trim());
      // The result's own text only when the log has no text of the turn at all; else it is a block from before his message.
      const body = blocks.length ? blocks.map((b) => b.text!.trim()).join('\n\n')
        : window.some((e) => e.type === 'engine.text' && e.data.shift === row.id) ? '' : (ev.text ?? '').trim();
      if (body) {
        // The reply answers the last of his messages read before its last block, not one read after all of it.
        const lastBlock = blocks.at(-1)?.seq ?? cur.seq;
        const to = triggers.filter((t) => seenSeq.get(t.id)! < lastBlock).at(-1) ?? triggers[0]!;
        this.tell({ msg_id: `${to.id}-reply`, from: row.identity, to: OWNER, body, ref: to.id, text_ref: blocks.at(-1)?.messageId, cache_miss: turnMiss(this.store, row.id, logSeq) });
        lastReachSeq = Math.max(lastReachSeq, lastBlock);
      }
    }
    // A finished worker's turn that ended well and wrote nothing (after a "thanks"): he is not waiting, nor is its team lead.
    if (!ev.isError && !lastReachSeq && !lastStoredAt && this.shifts.get(row.id)?.kind === 'chat') lastReachSeq = Infinity;
    // Each message he sent into this turn is answered by what reached him after it was read; not by what came before.
    for (const t of triggers) {
      if (this.get(t.id)!.state !== 'seen') continue;
      if (lastReachSeq > seenSeq.get(t.id)! || lastStoredAt >= (t.seen_at ?? t.created_at)) this.setState(t.id, 'handled');
    }
  }

  /**
   * A turn he did not start (a teammate's message, hq, a task) still streams its text into his conversation, and he reads
   * it as it is written (lumo-t552 25/10: a promo, written after a colleague's message). Its final text is kept as a
   * `note`: in the conversation for good, after the event window has moved on, but no alert, not unread, and it answers
   * nothing. Only the final text (after the last tool): a turn that wrote "בודק" and went on with tools keeps nothing. A
   * turn that reached him itself (a tool, or a message stored to him in the turn, e.g. the API from Bash) keeps nothing:
   * that message is what he gets. The id is the final block's engine messageId, the same however the log is replayed.
   * A note not in his language, an empty one or a bare waiting line is not kept at all ({@link noteSkip}).
   */
  private saveNote(row: Pick<ShiftRow, 'id' | 'identity'>, turnSeq: number, window: { seq: number; type: string; data: Record<string, any> }[],
    reached: boolean, sinceTs: number): void {
    if (reached) return;
    const stored = this.store.db.prepare(`SELECT 1 FROM messages WHERE from_identity = ? AND to_identity = ? AND kind != 'note'
      AND id NOT LIKE '%-reply' AND created_at >= ? LIMIT 1`).get(row.identity, OWNER, sinceTs);
    if (stored) return;
    const mine = window.filter((e) => e.data.shift === row.id);
    const lastTool = mine.filter((e) => e.type === 'engine.tool_use' && !e.data.ev?.parentToolUseId).at(-1)?.seq ?? 0;
    const blocks = mine
      .filter((e) => e.type === 'engine.text' && e.seq > lastTool && !e.data.ev?.parentToolUseId) // a subagent's report is not his
      .map((e) => e.data.ev as { text?: string; messageId?: string })
      .filter((b) => (b.text ?? '').trim());
    if (!blocks.length) return;
    const key = blocks.at(-1)!.messageId ?? String(turnSeq);
    const body = blocks.map((b) => b.text!.trim()).join('\n\n');
    // loadNames is cached by mtime and keeps the last good org.yaml: a broken file never flips his language mid-run.
    const names = this.names;
    const skip = noteSkip(body, names.language, names.owner.name);
    if (skip) {
      // Not kept, but not silent either: the event log keeps what was dropped and why (once, also when hq replays the turn).
      const textRef = blocks.at(-1)?.messageId ?? null;
      const logged = textRef && this.store.db.prepare(`SELECT 1 FROM events WHERE identity = ? AND type = 'note.dropped'
        AND json_extract(data, '$.text_ref') = ? LIMIT 1`).get(row.identity, textRef);
      if (!logged) this.store.emit('note.dropped', row.identity, { shift: row.id, reason: skip, text_ref: textRef, body: body.slice(0, 200) });
      return;
    }
    const m = this.tell({ msg_id: `${row.identity}-note-${key}`, from: row.identity, to: OWNER, kind: 'note',
      body, text_ref: blocks.at(-1)?.messageId });
    if (m.state !== 'handled') this.setState(m.id, 'handled');
  }

  /**
   * His messages to this worker since [since] that nothing answered (#118), oldest first: not handled (a reply, a tell
   * with ref, an ask or a GO all mark it), and no message of the worker to him after it (a turn's reply to another of
   * his messages, read before this one, does not count).
   */
  unanswered(identity: string, since = 0): MessageRow[] {
    return (this.store.db.prepare(`SELECT * FROM messages m WHERE m.from_identity = @owner AND m.to_identity = @identity AND m.kind = 'tell'
      AND m.created_at >= @since AND m.state != 'handled' AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.from_identity = m.to_identity
        AND r.to_identity = @owner AND r.kind NOT IN ('system','note') AND r.created_at >= m.created_at
        AND NOT (r.id LIKE '%-reply' AND r.ref IS NOT m.id AND (SELECT q.rowid FROM messages q WHERE q.id = r.ref) < m.rowid))
      ORDER BY m.created_at, m.rowid`).all({ owner: OWNER, identity, since }) as StoredRow[]).map(r=>this.currentAttachments(hydrate(r)));
  }

  /** A shift ended before echoing: its messages go back to waiting for the next shift. */
  private requeueUndelivered(row: ShiftRow): void {
    this.store.db.prepare(`UPDATE messages SET shift_id = NULL WHERE shift_id = ? AND state = 'queued'`).run(row.id);
    this.dropOwnAsks(row);
  }

  /** hq's own words to one shift (the watchdog's nudge, a handoff before its rotation) mean nothing to the next one. */
  private dropOwnAsks(row: ShiftRow): void {
    const rows = this.store.db.prepare(`SELECT id FROM messages WHERE to_identity = ? AND from_identity = 'hq' AND state = 'queued'`).all(row.identity) as { id: string }[];
    for (const r of rows) {
      if (r.id.startsWith(`nudge-${row.id}-`) || r.id.startsWith(`rotate-${row.id}-`)) this.setState(r.id, 'failed', { error: 'the shift ended before it was read' });
    }
  }

  /** B.4 visible failures: 60s → retry with resurrection; another 60s → failed, in both inboxes. */
  async sweep(): Promise<void> {
    if (this.cfg.codexLean) {
      // No stale-message resurrection storms while other identities wait for the single active turn.
      if (this.leanMessage) {
        const m = this.get(this.leanMessage.id);
        const s = this.shifts.current(this.leanMessage.identity);
        if (!s || ['handled', 'failed'].includes(m?.state ?? 'failed')) this.leanMessage = null;
        else if (m?.state === 'queued' && s.state === 'live' && this.shifts.connection(s.id)?.isLive
          && (m.last_attempt_at ?? 0) <= this.store.now() - this.cfg.timers.deliveryTimeoutMs) {
          // Same msgId, no retry flag: reconcile an uncertain send without issuing a second model turn.
          await this.deliverOne(m.id);
        }
      }
      const since = Number(this.store.getMeta('codex.lean_since') ?? 0);
      const rows = this.store.db.prepare(`SELECT id FROM messages WHERE state = 'queued' AND from_identity = ? AND created_at >= ? ORDER BY created_at, rowid LIMIT 25`).all(OWNER, since) as { id: string }[];
      for (const r of rows) await this.deliver(r.id);
      return;
    }
    // What was gathered and is due now (or rides with a turn that began): never attempted yet, so not stale either.
    const held = this.store.db.prepare(`SELECT id FROM messages WHERE state = 'queued' AND last_attempt_at IS NULL ORDER BY created_at, rowid`)
      .all() as { id: string }[];
    // One kept conversation per sweep: the load of one that just came up shows only later.
    let started = false;
    for (const r of held) {
      const m = this.get(r.id), down = m && serverBusy(m) && !this.shifts.current(m.to_identity);
      if (down && started) continue;
      await this.deliver(r.id);
      if (down && this.shifts.current(m.to_identity)) started = true;
    }
    const cutoff = this.store.now() - this.cfg.timers.deliveryTimeoutMs;
    let stale = (this.store.db.prepare(`SELECT * FROM messages WHERE state = 'queued' AND last_attempt_at IS NOT NULL AND last_attempt_at <= ?
      ORDER BY created_at, rowid`).all(cutoff) as StoredRow[]).map(r=>this.currentAttachments(hydrate(r)));
    // A worker on a node that never took its task: the task moves here (scheduler fallbackLocal), its messages wait
    // for the shift here. Not a failure for him, and no resurrection there. A task worker whose task has not started
    // yet is not resurrected either: its start delivers them.
    const moved = new Set<string>();
    for (const id of new Set(stale.map((m) => m.to_identity))) {
      if ((this.nodeFallback && await this.nodeFallback(id).catch(() => false)) || this.waitsForStart(id)) moved.add(id);
    }
    stale = stale.filter((m) => !moved.has(m.to_identity));
    // A task's brief its worker's shift never took (claude died, never came up, the machine choked): not a failure for
    // him. The scheduler drops it, stops the shift and starts the task again after a backoff (#224).
    const taken = new Set<string>();
    if (this.briefStale) {
      for (const m of stale) if (this.get(m.id)?.state === 'queued' && await this.briefStale(m).catch(() => false)) taken.add(m.id);
    }
    stale = stale.filter((m) => !taken.has(m.id) && this.get(m.id)?.state === 'queued' && !this.waitsForStart(m.to_identity));
    // A task worker whose task closed meanwhile is not resurrected: its messages close as failed, with why.
    for (const m of stale.filter((x) => !this.shifts.current(x.to_identity) && this.taskClosed(x.to_identity))) this.notStarted(m);
    for (const m of stale) { const b = this.boundTask(m); if (b != null && this.taskDone(b)) this.failBound(m); }
    for (const m of stale.filter((x) => x.resurrected && this.get(x.id)!.state === 'queued')) this.fail(m);
    // One resurrection per identity, however many of its messages are stale.
    const byIdentity = new Map<string, MessageRow[]>();
    for (const m of stale.filter((x) => !x.resurrected && this.get(x.id)!.state === 'queued')) byIdentity.set(m.to_identity, [...(byIdentity.get(m.to_identity) ?? []), m]);
    for (const [identity, msgs] of byIdentity) {
      const mark = this.store.db.prepare('UPDATE messages SET resurrected = 1, last_attempt_at = ? WHERE id = ?');
      for (const m of msgs) { mark.run(this.store.now(), m.id); this.store.emit('message.retry', identity, { id: m.id }); }
      const cur = this.shifts.current(identity);
      // Closed while its shift was still up (close_team on a stuck worker): stop it, never resurrect it.
      if (this.taskClosed(identity)) {
        if (cur && cur.kind !== 'foreign') {
          await this.shifts.stop(cur.id, 'task_done', cur.started_at)
            .catch((e: Error) => this.store.emit('mailbox.stop_failed', identity, { shift: cur.id, error: e.message }));
        }
        for (const m of msgs.map((x) => this.get(x.id)!)) if (m.state === 'queued') this.notStarted(m);
        continue;
      }
      try {
        if (cur && cur.kind !== 'foreign') {
          // The shift we tried isn't accepting: restart it (resume) so the messages become its next prompts.
          await this.shifts.stop(cur.id, 'resurrect', cur.started_at);
        }
        // The task may have closed while the old shift was stopping.
        if ((!cur || cur.kind !== 'foreign') && !this.taskClosed(identity)) await this.shifts.request(identity, { reason: 'resurrect' });
      } catch (e) {
        const err = this.store.db.prepare('UPDATE messages SET error = ? WHERE id = ?');
        for (const m of msgs) err.run(`resurrect failed: ${(e as Error).message}`, m.id);
      }
      for (const m of msgs) await this.deliver(m.id, true);
    }
  }

  /** A task worker with no shift whose task is queued and never started: the scheduler's start brings it up. */
  waitsForStart(identity: string): boolean {
    if (this.shifts.current(identity)) return false;
    if (this.startPending?.(identity)) return true;
    const r = this.store.db.prepare(`SELECT t.state, t.started_at FROM tasks t JOIN identities i ON i.id = t.identity
      WHERE t.identity = ? AND i.team_kind = 'task' ORDER BY t.id DESC LIMIT 1`).get(identity) as { state: string; started_at: number | null } | undefined;
    return r?.state === 'queued' && r.started_at == null;
  }

  /** A task's prompts to its worker that it never took (on a node, fallbackLocal): failed quietly, its next start sends one. */
  dropTaskPrompts(identity: string, taskId: number, why: string, prefix = `task-${taskId}-`): void {
    const rows = this.store.db.prepare(`SELECT id FROM messages WHERE to_identity = ? AND id LIKE ? AND state = 'queued'`)
      .all(identity, `${prefix}%`) as { id: string }[];
    for (const r of rows) this.setState(r.id, 'failed', { error: why });
    this.store.db.prepare(`UPDATE messages SET resurrected = 0 WHERE to_identity = ? AND state = 'queued'`).run(identity);
  }

  /** The identity is a task worker and its task is done: nothing should start a shift for it. */
  taskClosed(identity: string): boolean {
    const r = this.store.db.prepare(`SELECT t.state FROM tasks t JOIN identities i ON i.id = t.identity
      WHERE t.identity = ? AND i.team_kind = 'task' ORDER BY t.id DESC LIMIT 1`).get(identity) as { state: string } | undefined;
    return r?.state === 'done';
  }

  /**
   * Who hears what was meant for [identity] when its task is closed: whoever opened the task, else its project's lead,
   * else the manager (never a closed task worker). The identity itself while its task is open. Null: nobody else.
   */
  responsibleFor(identity: string): string | null {
    if (!this.taskClosed(identity)) return identity;
    const t = this.store.db.prepare('SELECT labels, project FROM tasks WHERE identity = ? ORDER BY id DESC LIMIT 1')
      .get(identity) as { labels: string | null; project: string | null } | undefined;
    const openedBy = (JSON.parse(t?.labels || '[]') as string[]).find((l) => l.startsWith('opened-by:'))?.slice('opened-by:'.length);
    const lead = t?.project ? projectLead(this.store, t.project) : undefined;
    for (const c of [openedBy, lead, this.cfg.managerId]) {
      if (c && c !== identity && c !== OWNER && c !== 'hq' && getIdentity(this.store, c)?.active && !this.taskClosed(c)) return c;
    }
    return null;
  }

  /**
   * He stops a finished worker's answer himself: he is not waiting for it, and neither is its team lead. Called before the
   * stop, for the messages it is answering then; the returned function marks them, once it stopped.
   */
  chatStopping(shift: string): () => void {
    const row = this.shifts.get(shift);
    const ids = row?.kind === 'chat' ? this.unanswered(row.identity).filter((m) => m.state === 'seen' && m.shift_id === row.id).map((m) => m.id) : [];
    return () => { for (const id of ids) if (this.get(id)?.state === 'seen') this.setState(id, 'handled'); };
  }

  /** What a finished worker is told with each of his messages. Here and not in its system prompt: a change there loses the prompt cache. */
  private chatNote(identity: string): string {
    const to = this.responsibleFor(identity);
    return `\n\n[From hq: your task is closed and this is only a conversation. Your worktree is gone. Answer from what you know of the task, and say so when you do not know; you can read files and search them with a plain \`grep\`, but not edit, run other commands, push or merge.${
      to ? ` If ${this.names.owner.name} asks for a change, pass it with \`tell\` to ${this.label(to)} (\`${to}\`) with the context, and say in your answer that you passed it on.` : ''}]`;
  }

  /** What a task worker whose task is done finished, and who gets what he writes to it. Null while its task is open. */
  finished(identity: string): FinishedWorker | null {
    if (!this.taskClosed(identity)) return null;
    const t = this.store.db.prepare('SELECT id, title, summary, updated_at FROM tasks WHERE identity = ? ORDER BY id DESC LIMIT 1')
      .get(identity) as { id: number; title: string; summary: string | null; updated_at: number };
    const lead = this.responsibleFor(identity), why = this.shifts.chatRefusal(identity);
    return { task: t.id, title: t.title, summary: t.summary, at: closedAt(this.store, t), lead, why,
      ...(why == null ? { messages_to: identity, cache: this.shifts.chatCache(this.shifts.last(identity)!) }
        : { messages_to: lead, cache: null }) };
  }

  /**
   * The open GO card of [identity] his chat message is about: the one its ref names (the card's ref or `inbox-<id>`), else
   * its only open GO. Never a request_access card: its yes runs a command, and only his tap on it decides.
   */
  private chatGo(identity: string, ref?: string | null): { id: number; byRef: boolean } | null {
    const gos = this.openGos(identity).filter((x): x is NonNullable<typeof x> => !!x && !x.ref?.startsWith('acc-'));
    if (ref) {
      const hit = gos.find((x) => x.ref === ref || `inbox-${x.id}` === ref);
      return hit ? { id: hit.id, byRef: true } : null;
    }
    return gos.length === 1 ? { id: gos[0]!.id, byRef: false } : null;
  }

  /** His GO requests from [identity] that are still open (since [since]): a task with one is not done. */
  openGos(identity: string, since = 0): ReturnType<Inbox['get']>[] {
    return (this.store.db.prepare(`SELECT id FROM inbox WHERE kind = 'go' AND state = 'open' AND from_identity = ? AND created_at >= ? ORDER BY id`)
      .all(identity, since) as { id: number }[]).map((r) => this.inbox.get(r.id));
  }

  /** The task a message to a standing worker belongs to (`task-<id>-…`: the scheduler's task prompt and handoff ask), if it is that worker's. */
  private boundTask(m: MessageRow): number | null {
    const id = /^task-(\d+)-/.exec(m.id)?.[1];
    if (!id || !isStandingWorker(getIdentity(this.store, m.to_identity), this.cfg.managerId)) return null;
    const t = this.store.db.prepare('SELECT identity FROM tasks WHERE id = ?').get(Number(id)) as { identity: string | null } | undefined;
    return t?.identity === m.to_identity ? Number(id) : null;
  }
  private taskDone(id: number): boolean {
    return (this.store.db.prepare('SELECT state FROM tasks WHERE id = ?').get(id) as { state: string } | undefined)?.state === 'done';
  }
  /** Nothing to report: the task it was about is closed, and the sender knows (it closed it, or the worker did). */
  private failBound(m: MessageRow): void {
    this.setState(m.id, 'failed', { error: 'המשימה כבר נסגרה' });
  }

  /** A message to a closed task's worker: failed with the reason, and the sender hears the task is closed. */
  private failClosed(m: MessageRow): void {
    const why = 'המשימה כבר נסגרה';
    // System notes (a close reason that didn't make it before the stop, hq notices) are not re-reported.
    const quiet = m.kind === 'system' || m.from_identity === 'hq' || this.fromInboxClose(m);
    // His words are never lost to a closed worker: whoever is responsible for the task gets them, with the context.
    // Passed on before it is marked, so the app never shows it as failed in between.
    const copy = !quiet && m.from_identity === OWNER ? this.forwardToResponsible(m, why) : null;
    this.setState(m.id, 'failed', { error: why, ...(copy ? { forwarded_id: copy } : {}) });
    if (quiet) return;
    const title = `הודעה ל-${this.label(m.to_identity)} לא נמסרה: ${why}`;
    this.store.emit('message.undelivered', m.to_identity, { id: m.id, from: m.from_identity, to: m.to_identity, why });
    if (m.from_identity === OWNER) {
      if (copy) return;
      this.inbox.add({ kind: 'delivery_failure', title, body: m.body.slice(0, 400), from_identity: m.to_identity, urgency: 'normal',
        ref: m.id, dedupe_key: `delivery_failure:${m.id}` });
      return;
    }
    this.tell({ msg_id: `${m.id}-failed`, from: 'hq', to: m.from_identity, kind: 'system', ref: m.id, priority: 'next',
      body: `Your message ${m.id} to ${this.label(m.to_identity)} was not delivered: the task is already closed, and the worker is not brought back. If the work needs to continue, open a new team (open_team).` });
  }

  /** His message to a worker whose task closed, passed on to the one responsible for it: the copy's id. Null: nobody got it. */
  private forwardToResponsible(m: MessageRow, why: string): string | null {
    const to = this.responsibleFor(m.to_identity);
    if (!to || to === m.to_identity) return null;
    try {
      return this.tell({ msg_id: `${m.id}-fwd`, from: OWNER, to, kind: m.kind === 'answer' ? 'answer' : 'tell', priority: 'next', urgency: m.urgency, attachments: m.attachments?.map((a) => a.id), dictated: !!m.dictated,
        body: `${this.names.owner.name} כתב ל-${this.label(m.to_identity)}, שכבר נסגר (${why}), ולכן זה מגיע אליך:\n${m.body}` }).id;
    } catch (e) {
      // A file of it is gone: it fails in his sight, and never stops the sweep.
      this.store.emit('mailbox.forward_failed', m.to_identity, { id: m.id, to, error: (e as Error).message });
      return null;
    }
  }

  /**
   * His "סיימתי" / "דחיתי" on an inbox item, told on to the requester: failing it is not a new item for him to close.
   * A reply in his own words (`inbox-<n>-reply`) still is: those words never arrived.
   */
  private fromInboxClose(m: MessageRow): boolean {
    return m.from_identity === OWNER && m.kind === 'answer' && /^inbox-\d+-(done|declined|failed|irrelevant)$/.test(m.id);
  }

  private fail(m: MessageRow): void {
    this.setState(m.id, 'failed', { error: m.error });
    if (this.fromInboxClose(m)) return;
    this.store.emit('message.undelivered', m.to_identity, { id: m.id, from: m.from_identity, to: m.to_identity, why: m.error ?? 'לא נמסרה בזמן' });
    const why = m.error ? ` (${m.error})` : '';
    const title = `הודעה ל-${this.label(m.to_identity)} לא נמסרה`;
    const body = `${m.body.slice(0, 400)}${why}`;
    // The manager unreachable is one item for him while it lasts (inbox.managerDown), not one per message that failed.
    const managerOpen = m.to_identity === this.cfg.managerId && !!this.store.db.prepare(
      `SELECT 1 FROM inbox WHERE kind = 'delivery_failure' AND from_identity = ? AND state = 'open'`).get(m.to_identity);
    if (!managerOpen) {
      this.inbox.add({ kind: 'delivery_failure', title, body, from_identity: m.to_identity, urgency: m.urgency === 'urgent' ? 'urgent' : 'normal',
        ref: m.id, dedupe_key: `delivery_failure:${m.id}` });
    }
    if (m.from_identity !== OWNER && m.from_identity !== 'hq') {
      // The sender learns too, through its own mailbox. Never fails into a loop: system notes are not re-reported.
      if (m.kind !== 'system') {
        // Where it went (task 986): the manager down is the owner's; any other is the manager's.
        const manager = this.cfg.managerId;
        const where = m.to_identity === manager ? ` It shows in ${this.names.owner.name}'s "Needs you" list.`
          : m.from_identity === manager ? '' : ` A notice about it went to ${this.label(manager)}.`;
        this.tell({ msg_id: `${m.id}-failed`, from: 'hq', to: m.from_identity, kind: 'system', ref: m.id, priority: 'next',
          body: `Your message ${m.id} to ${this.label(m.to_identity)} was not delivered${why}.${where}` });
      }
    }
  }

  // ── owner completes something he was asked for ────────────────────────────
  /**
   * He finished (or declined) an inbox item: login / tab handoff, GO, ask. The requester is told
   * immediately through its mailbox with priority `now` — that wakes it if it rests — and the item
   * closes. Polling is never the only path (finding from 20/10: "סיימתי" on a tab handoff reached no one).
   */
  complete(itemId: number, opts: { note?: string; declined?: boolean; by?: string } = {}): { item: ReturnType<Inbox['get']>; message: MessageRow | null } {
    const item = this.inbox.get(itemId);
    if (!item) throw new Error(`no inbox item ${itemId}`);
    // Only his own close speaks as him (#208). A worker or script closing the item is told in its own name, and its
    // words never appear as his.
    const by = opts.by ?? OWNER;
    const byOwner = by === OWNER;
    if (byOwner && item.kind === 'ask' && item.ref && !opts.declined) {
      const a = this.getAsk(item.ref);
      if (a && (a.state === 'open' || a.state === 'escalated')) {
        this.answer(a.id, opts.note ?? 'סיימתי');
        return { item: this.inbox.get(itemId), message: this.lastAnswer(a.id) ?? null };
      }
    }
    if (item.state !== 'open') return { item, message: null };
    this.inbox.resolve(itemId, opts.declined ? 'dismissed' : 'resolved');
    if (item.kind === 'ask' && item.ref) {
      this.store.db.prepare(`UPDATE asks SET state = 'cancelled', answered_at = ? WHERE id = ? AND state IN ('open','escalated')`).run(this.store.now(), item.ref);
    }
    const requester = item.from_identity;
    if (!requester || requester === OWNER || requester === 'hq' || !getIdentity(this.store, requester)) return { item: this.inbox.get(itemId), message: null };
    // A delivery failure's "requester" is the worker that never got the message: telling it would fail again into a new
    // delivery_failure, on every "סיימתי" (21/10).
    if (item.kind === 'delivery_failure') {
      this.store.emit('inbox.completed', requester, { id: itemId, declined: !!opts.declined, by, message: null });
      return { item: this.inbox.get(itemId), message: null };
    }
    // The worker's task closed since: its GO and the answer on it go to whoever is responsible for the task.
    const target = this.responsibleFor(requester);
    if (!target) {
      this.store.emit('inbox.completed', requester, { id: itemId, declined: !!opts.declined, by, message: null });
      return { item: this.inbox.get(itemId), message: null };
    }
    const o = this.names.owner;
    let body: string;
    if (byOwner) {
      const verb = opts.declined ? g(o, 'דחה', 'דחתה') : g(o, 'סיים', 'סיימה');
      // A question he closed (#74): the asker hears which one, and that no answer is coming.
      body = opts.declined && item.kind === 'ask'
        ? `${o.name} ${g(o, 'סגר', 'סגרה')} את השאלה בלי תשובה: ${item.headline ?? item.body}`
        : `${o.name} ${verb}: ${item.title}`;
    } else {
      // Someone else closed it: nothing to tell unless they wrote something, and then it carries their name.
      if (!opts.note || by === target) {
        this.store.emit('inbox.completed', requester, { id: itemId, declined: !!opts.declined, by, message: null });
        return { item: this.inbox.get(itemId), message: null };
      }
      body = `${this.label(by)} סגר/ה: ${item.title}`;
    }
    const message = this.tell({
      msg_id: `inbox-${itemId}-${opts.declined ? 'declined' : 'done'}`, from: by, to: target, kind: 'answer',
      ref: item.ref ?? `inbox-${itemId}`, priority: 'now', urgency: item.urgency,
      body: `${target === requester ? '' : `${this.closedNote(requester)}\n`}${body}${opts.note ? `\n${opts.note}` : ''}`,
    });
    this.store.emit('inbox.completed', requester, { id: itemId, declined: !!opts.declined, by, message: message.id });
    return { item: this.inbox.get(itemId), message };
  }

  /**
   * He wrote an answer of his own on an open item in the conversation ("לא, בלי הבוטים"). A question is
   * answered with it; a GO closes with his text, and the requester gets the text itself, not "GO".
   */
  reply(itemId: number, text: string, attachments: string[] = [], dictated = false): { item: ReturnType<Inbox['get']>; message: MessageRow | null } {
    const item = this.inbox.get(itemId);
    if (!item) throw new Error(`no inbox item ${itemId}`);
    // Closed elsewhere a moment ago (another device, Telegram): his words would reach no one. Say so.
    const open = item.kind === 'ask' && item.ref && this.getAsk(item.ref)
      ? ['open', 'escalated'].includes(this.getAsk(item.ref)!.state)
      : item.state === 'open';
    if (!open) throw new Error(`inbox item ${itemId} is already handled`);
    if (item.kind === 'ask' && item.ref && this.getAsk(item.ref)) {
      const a = this.answer(item.ref, text, 'owner', undefined, attachments, dictated);
      return { item: this.inbox.get(itemId), message: this.lastAnswer(a.id) ?? null };
    }
    const requester = item.from_identity;
    if (!requester || requester === OWNER || requester === 'hq' || !getIdentity(this.store, requester)) {
      throw new Error(`inbox item ${itemId} has no worker to answer`);
    }
    this.attachmentsFor(attachments);
    if (!text && attachments.length) text = '(תמונה מצורפת)';
    if (!text) throw new Error('answer must be text or an image');
    const target = this.responsibleFor(requester);
    const lead = target && target !== requester ? `${this.closedNote(requester)}\n` : '';
    // A GO closes only with a clear yes or no. Any other words (a question, "למה?") reach whoever answers for it
    // as an ordinary message, and the GO stays open for his decision (21/10: a question closed a GO nobody could answer).
    if (item.kind === 'go' && goVerdict(text) === 'other') {
      if (!target) throw new Error(`inbox item ${itemId} has no worker to answer`);
      const message = this.tell({
        msg_id: `inbox-${itemId}-note-${randomUUID().slice(0, 8)}`, from: OWNER, to: target, kind: 'tell', priority: 'now', urgency: item.urgency, attachments, dictated,
        body: `${lead}${this.names.owner.name} כתב על בקשת ה-GO "${item.headline ?? item.title}" (עדיין פתוחה, לא אושרה ולא נדחתה): ${text}`,
      });
      return { item: this.inbox.get(itemId), message };
    }
    if (!target) throw new Error(`inbox item ${itemId} has no worker to answer`);
    this.inbox.resolve(itemId, 'resolved');
    const what = item.kind === 'go' ? 'לבקשת ה-GO' : 'על';
    const message = this.tell({
      msg_id: `inbox-${itemId}-reply`, from: OWNER, to: target, kind: 'answer', ref: item.ref ?? `inbox-${itemId}`,
      priority: 'now', urgency: item.urgency, attachments, dictated,
      body: `${lead}תשובה של ${this.names.owner.name} ${what} "${item.headline ?? item.title}": ${text}`,
    });
    this.store.emit('inbox.completed', requester, { id: itemId, declined: item.kind === 'go' && goVerdict(text) === 'no', by: OWNER, message: message.id });
    return { item: this.inbox.get(itemId), message };
  }

  /** Why this reaches someone other than the worker who asked. */
  private closedNote(identity: string): string {
    return `(${this.label(identity)} כבר סיים ונסגר, והבקשה שלו מגיעה אליך כי אתה האחראי על המשימה.)`;
  }

  // ── asks (B.4: a question to the owner is a message of kind `ask`) ─────────
  ask(req: AskRequest): AskDTO {
    const id = req.msg_id ?? `ask-${randomUUID().slice(0, 8)}`;
    const ex = this.getAsk(id);
    if (ex) return ex;
    if (!req.from || !req.question) throw new Error('from and question are required');
    const now = this.store.now();
    const headline = req.headline?.trim() || null;
    this.store.db.prepare(`INSERT INTO asks (id, from_identity, question, headline, options, blocking, urgency, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, req.from, req.question, headline, JSON.stringify(req.options ?? []), req.blocking ? 1 : 0,
      req.urgency ?? 'normal', now);
    // He comes first, directly from whoever asks (A.4) — the inbox item, not a relay through the manager.
    this.inbox.add({ kind: 'ask', title: req.title?.trim() || `${this.label(req.from)} שואל/ת`, body: req.question, from_identity: req.from,
      urgency: req.urgency ?? 'normal', blocking: !!req.blocking, ref: id, headline, dedupe_key: `ask:${id}` });
    // task 986: a fault the error-catcher caught is the manager's to decide, not his. It goes there at once.
    if (req.from === 'hq' && id.startsWith('err-')) this.toManager(this.getAsk(id)!);
    const a = this.getAsk(id)!;
    this.store.emit('ask.new', req.from, a);
    return a;
  }

  /**
   * He left it 48 hours (inbox.ts returnStale): it is off his view, and the manager hears it, to decide it if it is theirs
   * or word it again for him. An ask becomes escalated, so the manager can answer it ("החלטתי במקומך"); a GO stays open
   * as it is, for its asker to close (withdraw_go) once the manager asks again.
   */
  returnToManager(item: InboxItemDTO): void {
    const a = item.kind === 'ask' && item.ref ? this.getAsk(item.ref) : undefined;
    if (a?.state === 'open') this.store.db.prepare(`UPDATE asks SET state = 'escalated', escalated_at = ? WHERE id = ?`).run(this.store.now(), a.id);
    const who = item.from_identity ? this.label(item.from_identity) : 'the system';
    const owner = this.names.owner.name;
    const what = item.headline ?? item.title;
    const how = a && item.from_identity && item.from_identity !== this.cfg.managerId
      ? `If it is within your authority: tell(to="${item.from_identity}", ref="${a.id}", body="החלטתי במקומך: X, כי Y") (the opening "החלטתי במקומך:" is a fixed marker, keep it as is). If not: word it again for ${owner}, one line of what is asked of ${g(this.names.owner, 'him', 'her')}.`
      : item.kind === 'go'
        ? `If it still needs a GO: combine it with whatever else waits in the project into one GO request, and ${who} closes the old one (withdraw_go).`
        : `If it is still ${g(this.names.owner, 'his', 'hers')}: word it again, one line of what is asked of ${g(this.names.owner, 'him', 'her')}.`;
    this.tell({ msg_id: `inbox-${item.id}-returned`, from: 'hq', to: this.cfg.managerId, kind: 'system', ref: item.ref ?? `inbox-${item.id}`, priority: 'next',
      body: [`A ${item.kind === 'go' ? 'GO request' : 'question'} from ${who} waited 48 hours for ${owner} with no answer, so it left the "Needs you" list and came back to you: "${what}"`,
        item.body && item.body !== what ? item.body.slice(0, 1500) : '', how].filter(Boolean).join('\n') });
  }

  /**
   * The faults hq caught before task 986, still open on his card: the manager's now (once, at start; the escalation's
   * msg_id is the ask's, so it is never sent twice). Returns how many went.
   */
  caughtFaultsToManager(): number {
    const rows = this.store.db.prepare(`SELECT id FROM asks WHERE from_identity = 'hq' AND id LIKE 'err-%' AND state = 'open'`).all() as { id: string }[];
    for (const r of rows) this.toManager(this.getAsk(r.id)!);
    return rows.length;
  }

  /** hq's ask about a fault (error-watch.ts), escalated at once: the manager answers it in the words the card had. */
  private toManager(a: AskDTO): void {
    this.store.db.prepare(`UPDATE asks SET state = 'escalated', escalated_at = ? WHERE id = ? AND state = 'open'`).run(this.store.now(), a.id);
    this.tell({ msg_id: `${a.id}-escalation`, from: 'hq', to: this.cfg.managerId, kind: 'escalation', ref: a.id, urgency: a.urgency,
      priority: 'next', body: [
        `I caught a fault (${a.id}). It comes to you, not to ${this.names.owner.name}: system faults are yours.`,
        a.headline ?? '',
        a.question,
        `To handle it: tell(to="hq", ref="${a.id}", body="החלטתי במקומך: לטפל"), and a task opens. Not now: the same with "החלטתי במקומך: לא עכשיו". These answers are fixed markers hq reads: write them exactly. If it blocks on ${this.names.owner.name}, pass ${g(this.names.owner, 'him', 'her')} a question of your own.`,
      ].filter(Boolean).join('\n') });
    this.store.emit('ask.escalated', a.from_identity, { id: a.id, why: 'caught-fault' });
  }

  getAsk(id: string): AskDTO | undefined {
    const r = this.store.db.prepare('SELECT * FROM asks WHERE id = ?').get(id) as AskRow | undefined;
    return r ? askDTO(r) : undefined;
  }

  openAsks(): AskDTO[] {
    return (this.store.db.prepare(`SELECT * FROM asks WHERE state IN ('open','escalated') ORDER BY blocking DESC, created_at`).all() as AskRow[]).map(askDTO);
  }

  /** Owner (from the app) or manager (after escalation) answers; the answer goes back to the asker's mailbox. */
  answer(id: string, answer: string, by: 'owner' | 'manager' = 'owner', why?: string, attachments: string[] = [], dictated = false): AskDTO {
    const a = this.getAsk(id);
    if (!a) throw new Error(`no ask ${id}`);
    if (a.state === 'answered' || a.state === 'cancelled') return a;
    if (by === 'manager' && a.state !== 'escalated') throw new Error('manager may answer only escalated asks');
    // An image can be the whole answer ("זה מה שאני רואה"): the asker gets it with the answer line.
    this.attachmentsFor(attachments);
    if (!answer && attachments.length) answer = '(תמונה מצורפת)';
    // hq's own asks (account login) carry a one-time code: it is handed over live only (never in asks,
    // events or backups), and hq has no mailbox to deliver an answer to.
    const fromHq = a.from_identity === 'hq';
    // error-watch.ts reads its answers ("לטפל" / "לא עכשיו") from here: those carry no secret.
    const secret = fromHq && !id.startsWith('err-');
    this.store.db.prepare(`UPDATE asks SET state = 'answered', answer = ?, answered_by = ?, answered_at = ? WHERE id = ?`)
      .run(secret ? '(התקבל)' : answer, by, this.store.now(), id);
    this.inbox.resolveByRef('ask', id);
    if (fromHq) this.onHqAnswer?.(id, answer);
    const from = by === 'owner' ? OWNER : this.cfg.managerId;
    if (!fromHq) this.tell({ msg_id: this.freshAnswerId(id), from, to: a.from_identity, kind: 'answer', ref: id, urgency: a.urgency, priority: 'now',
      body: by === 'owner' ? `תשובה לשאלה ${id}: ${answer}` : `${this.names.manager.name} ${g(this.names.manager, 'החליט', 'החליטה')} במקום ${this.names.owner.name} (${id}): ${answer}${why ? `, כי ${why}` : ''}`, attachments, dictated });
    // "החלטתי במקומך: X, כי Y" — informational, never pushed, and never beside an open card of the same ask.
    if (by === 'manager' && !this.store.db.prepare(`SELECT 1 FROM inbox WHERE ref = ? AND kind = 'ask' AND state = 'open'`).get(id)) {
      this.inbox.add({ kind: 'escalation_note', title: `${this.label(this.cfg.managerId)} ${g(this.names.manager, 'החליט', 'החליטה')} במקומך`, from_identity: this.cfg.managerId,
        body: `${a.question}\n→ ${answer}${why ? `, כי ${why}` : ''}`, ref: id, urgency: 'low', dedupe_key: `escalation_note:${id}` });
    }
    const out = this.getAsk(id)!;
    this.store.emit('ask.answered', a.from_identity, out);
    return out;
  }

  /**
   * One id per answer: an ask can be answered again after it was put back (repairEscalated, a manual reopen), and tell()
   * returns the existing message for a known id, so a second answer under `<ask>-answer` would never be delivered.
   */
  private freshAnswerId(ask: string): string {
    let id = `${ask}-answer`;
    for (let n = 2; this.get(id); n++) id = `${ask}-answer-${n}`;
    return id;
  }

  /** The newest answer message the asker got for this ask. */
  private lastAnswer(ask: string): MessageRow | undefined {
    const r = this.store.db.prepare(`SELECT id FROM messages WHERE ref = ? AND kind = 'answer' ORDER BY rowid DESC LIMIT 1`).get(ask) as { id: string } | undefined;
    return r ? this.get(r.id) : undefined;
  }

  /** A worker closes its own ask (decided another way): the card goes, nothing is sent. False = nothing was open. */
  withdraw(id: string, note?: string): boolean {
    const a = this.getAsk(id);
    if (!a || (a.state !== 'open' && a.state !== 'escalated')) return false;
    this.store.db.prepare(`UPDATE asks SET state = 'cancelled', answered_at = ? WHERE id = ?`).run(this.store.now(), id);
    this.inbox.resolveByRef('ask', id, 'dismissed');
    this.store.emit('ask.cancelled', a.from_identity, { id, note: note ?? null });
    return true;
  }

  /**
   * A worker (or its manager) closes a GO card whose decision was made another way. `chat`: he said yes in the conversation
   * (his message, which hq reads itself, is kept as the evidence). `withdrawn`: no longer relevant, nothing is recorded as a GO.
   * Never ran by his own close, so a card of request_access (whose yes runs a command) cannot be closed here.
   */
  closeGo(ref: string, outcome: 'approved_in_chat' | 'withdrawn', by: string, messageId?: string, note?: string): { item: NonNullable<ReturnType<Inbox['get']>>; already: boolean; quote: string | null } {
    const fail = (status: number, why: string, he: string): never => { throw new GoCloseError(status, why, he); };
    const num = /^inbox-(\d+)$/.exec(ref)?.[1] ?? (/^\d+$/.test(ref) ? ref : undefined);
    const row = (num
      ? this.store.db.prepare(`SELECT id FROM inbox WHERE kind = 'go' AND id = ?`).get(Number(num))
      : this.store.db.prepare(`SELECT id FROM inbox WHERE kind = 'go' AND ref = ? ORDER BY id DESC LIMIT 1`).get(ref)) as { id: number } | undefined;
    const item = row ? this.inbox.get(row.id) : undefined;
    if (!item) return fail(404, `withdraw_go: no GO ${ref}`, `There is no GO request with the id ${ref} (the ref request_go returned, or inbox-<number>)`);
    if (item.ref?.startsWith('acc-')) {
      return fail(409, `withdraw_go: ${ref} is an access request`, `This is an access request (request_access): it closes only by ${g(this.names.owner, 'his', 'her')} decision on the card, not through withdraw_go`);
    }
    const requester = item.from_identity;
    const allowed = new Set([requester, this.cfg.managerId, requester ? getIdentity(this.store, requester)?.reports_to : null,
      requester ? this.responsibleFor(requester) : null].filter((x): x is string => !!x && x !== OWNER && x !== 'hq'));
    if (!allowed.has(by)) {
      return fail(403, `withdraw_go: ${by} may not close GO ${ref}`, 'Only whoever opened the GO request, their manager or the company manager can close it');
    }
    if (item.state !== 'open') return { item, already: true, quote: null };
    let quote: string | null = null;
    if (outcome === 'approved_in_chat') {
      if (!messageId) return fail(400, 'withdraw_go: message is required for approved_in_chat', `\`message\` is missing: the msg_id of ${this.names.owner.name}'s message that approved. Without a real message of ${g(this.names.owner, 'his', 'hers')}, it cannot be approved in the name of a conversation`);
      const m = this.get(messageId);
      if (!m || m.from_identity !== OWNER) {
        return fail(400, `withdraw_go: ${messageId} is not a message from the owner`, `\`${messageId}\` is not a message from ${this.names.owner.name}. The msg_id is what is in the brackets in the header of ${g(this.names.owner, 'his', 'her')} message`);
      }
      // A message he wrote to this worker's conversation (or its responsible one's), as himself: not one hq wrote in his name.
      if (m.kind !== 'tell' || ![requester, by, requester ? this.responsibleFor(requester) : null].includes(m.to_identity)) {
        return fail(400, `withdraw_go: ${messageId} is not a message of his in this conversation`, `\`${messageId}\` was not written in this conversation. It needs a direct message from ${this.names.owner.name} to you`);
      }
      if (m.created_at < item.created_at) {
        return fail(400, `withdraw_go: ${messageId} was written before the card opened`, `The message was written before the card opened, so it is not ${g(this.names.owner, 'his', 'her')} approval of it`);
      }
      quote = ownerWords(m.body);
      if (!quote) return fail(400, `withdraw_go: ${messageId} has no text`, 'The message has no text that can be quoted as evidence');
      // The same bar as his own words on the card (reply): only a bare yes closes it, anything else stays open.
      if (goVerdict(quote) !== 'yes') {
        return fail(409, `withdraw_go: ${messageId} is not a clear yes`, `The message «${quote.slice(0, 80)}» is not a clear approval, so the card stays open. If ${g(this.names.owner, 'he', 'she')} meant to approve, ${this.names.owner.name} can press GO or write a clear yes (e.g. "אשר" or "approve")`);
      }
    }
    const approved = outcome === 'approved_in_chat';
    this.inbox.resolve(item.id, approved ? 'resolved' : 'dismissed');
    if (approved) {
      this.store.db.prepare('UPDATE inbox SET body = ? WHERE id = ?').run(`${item.body}\nאושר בשיחה: «${quote}»`.trim(), item.id);
    }
    // `by` is never him: the card was closed for him, and what reads his own close (access.ts) must not mistake it for a click.
    this.store.emit('inbox.completed', requester, { id: item.id, declined: !approved, by, how: approved ? 'chat' : 'withdrawn', message: messageId ?? null, quote, note: note ?? null });
    // The asker hears it when someone else closed its card (a manager): it may be waiting on the answer.
    if (requester && by !== requester && getIdentity(this.store, requester)) {
      this.tell({ msg_id: `inbox-${item.id}-closed-by-${by}`, from: 'hq', to: requester, kind: 'tell', ref: item.ref ?? `inbox-${item.id}`, priority: 'next',
        body: `${this.label(by)} closed the GO request "${item.headline ?? item.title}": ${approved ? `approved in the conversation («${quote}»)` : 'withdrawn'}.` });
    }
    return { item: this.inbox.get(item.id)!, already: false, quote };
  }

  /** Scheduler code, not an LLM remembering to check (B.4): blocking ask unanswered → manager. */
  escalate(a: AskDTO, why: string): void {
    if (a.from_identity === this.cfg.managerId) return; // the manager's own questions wait for the owner
    this.store.db.prepare(`UPDATE asks SET state = 'escalated', escalated_at = ? WHERE id = ? AND state = 'open'`).run(this.store.now(), a.id);
    this.tell({ msg_id: `${a.id}-escalation`, from: 'hq', to: this.cfg.managerId, kind: 'escalation', ref: a.id, urgency: a.urgency,
      priority: 'next', body: [
        `A blocking question from ${this.label(a.from_identity)} was not answered by ${this.names.owner.name} (${why}).`,
        `Question (${a.id}): ${a.question}`,
        a.options.length ? `Options: ${a.options.join(' / ')}` : '',
        `If it is within your authority: answer with tell(to="${a.from_identity}", ref="${a.id}", body="החלטתי במקומך: X, כי Y") (the opening "החלטתי במקומך:" is a fixed marker, keep it as is). If not: leave it for ${this.names.owner.name}. Any other tell with this ref does not answer the question: it stays a small note on the card, and the card stays ${this.label(a.from_identity)}'s with its buttons.`,
      ].filter(Boolean).join('\n') });
    this.store.emit('ask.escalated', a.from_identity, { id: a.id, why });
  }
}

/** A rejected `withdraw_go`: a 4xx with the reason the worker reads (ingest.ts turns it into the IngestError the worker hears). */
export class GoCloseError extends Error {
  status: number;
  he: string;
  constructor(status: number, why: string, he: string) { super(why); this.status = status; this.he = he; }
}

/** What he actually wrote: a note hq wrapped around his words on a GO card ("כתב על בקשת ה-GO … : <text>") is stripped to them. */
export function ownerWords(body: string): string {
  const wrapped = /^[\s\S]*\(עדיין פתוחה, לא אושרה ולא נדחתה\): ([\s\S]*)$/.exec(body);
  return (wrapped ? wrapped[1]! : body).trim();
}

function shiftOf(data: string): string | undefined {
  try { return (JSON.parse(data) as { shift?: string }).shift; } catch { return undefined; }
}

function askDTO(r: AskRow): AskDTO {
  return { ...r, options: JSON.parse(r.options) as string[], blocking: r.blocking === 1 };
}

/** "רן מחכה לתשובה על «…»" / "Ran is waiting for an answer to «…»" for his unanswered messages (#118): the latest one
 *  quoted, one line. `owner`: his name (names.ts). `en`: for a sentence to a worker (worker instructions are English, t1541). */
export function waitingLine(msgs: Pick<MessageRow, 'body'>[], owner: string, en = false): string {
  const last = msgs.at(-1)?.body.replace(/\s+/g, ' ').trim() ?? '';
  const quote = last.length > 80 ? `${last.slice(0, 79)}…` : last;
  if (en) return `${owner} is waiting for an answer to «${quote}»${msgs.length > 1 ? ` (and ${msgs.length - 1} more)` : ''}`;
  return `${owner} מחכה לתשובה על «${quote}»${msgs.length > 1 ? ` (ועוד ${msgs.length - 1})` : ''}`;
}

/**
 * His free text on a GO card: only a bare yes or a bare no closes it, anything else (a question, a condition, "בסדר אבל לא עכשיו") does not.
 * A yes is made only of approval words, so any qualifier ("רק", "אבל", a time) makes it a remark. A no is short and starts with the word.
 */
const YES_WORDS = new Set(['go', 'ok', 'okay', 'yes', 'y', 'approve', 'approved', 'confirm', 'אשר', 'מאשר', 'מאושר', 'אישור', 'אושר', 'אשרתי',
  'כן', 'בסדר', 'סבבה', 'יאללה', 'תפרוס', 'תפרסו', 'פרוס', 'בצע', 'קדימה', 'שחרר']);
// "יאללה נתקן" (22/10): a yes word with a plain "let's do it" verb is still a bare yes. A verb alone, or any other word, is not.
// "יאללה תריץ. מהר" (25/10): running it, and now, are the same yes.
const YES_FILLER = new Set(['עכשיו', 'תודה', 'לך', 'על', 'זה', 'please', 'now', 'נתקן', 'תתקן', 'תתקנו', 'נפרוס', 'נשחרר', 'נעלה', 'נעשה', 'תעשה', 'תעשו', 'נמשיך', 'תמשיך',
  'תריץ', 'תריצו', 'נריץ', 'הרץ', 'תעלה', 'תעלו', 'תשחרר', 'תשחררו', 'תפעיל', 'תפעילו', 'נפעיל', 'תתחיל', 'תתחילו', 'נתחיל', 'מהר', 'מיד']);
export function goVerdict(text: string): 'yes' | 'no' | 'other' {
  const t = text.trim().toLowerCase().replace(/[.!,"'״]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || /[?؟]/.test(text)) return 'other';
  const words = t.split(' ');
  if (words.some((w) => YES_WORDS.has(w)) && words.every((w) => YES_WORDS.has(w) || YES_FILLER.has(w))) return 'yes';
  if (words.length <= 3 && !/הבנתי|ברור|יודע|מבין|בטוח|מכיר|ממש|כל כך|idea|problem|ahead/.test(t) && /^(no|nope|cancel|reject|stop|לא|דחה|דוחה|נדחה|דחיתי|בטל|בטלתי|ביטול|עצור|עצרו|תעצור)$/.test(words[0]!)) return 'no';
  return 'other';
}

/** Invisible characters a turn can end with (a note whose whole body was U+200C, 07/11). */
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
/** A bare waiting line: "Waiting for CI.", "Still waiting for the review.", "מחכה ל-CI", "ממשיך לחכות לסקירה". */
const WAITING = /^(?:still\s+|i'?m\s+|i\s+am\s+|now\s+)?waiting\b|^(?:עדיין\s+|עכשיו\s+|(?:ממשיך|ממשיכה|ממשיכים)\s+ל)?(?:מחכה|מחכים|ממתין|ממתינה|ממתינים|חכות)(?=[\s.,:]|$)/i;
/** …unless it waits on him: that is a line he has to act on. */
const WAITS_ON_HIM = /\?|\byou(?:r)?\b|(?:^|\s)(?:לך|ממך)(?=[\s.,:]|$)|שלך/i;
/** A second clause or sentence ("מחכה ל-CI. בינתיים תיקנתי…", "Waiting for CI, then I merge") is content, not a bare wait. */
const MORE = /[.,:;!—–]\s*\S/;

/**
 * Why the final text of a turn he did not start is not kept as a note (null: keep it). Notes go into his conversation
 * for good, so the owner's language holds there as it does for `tell` (dir-0002): hq drops it rather than sending it
 * back for a rewrite, since a rewrite costs the worker a whole turn for a line that answers nothing, and the end-of-turn
 * block that did that was removed on 07/11 for the duplicates it made (#456). Empty text and a bare waiting line say
 * nothing he needs either.
 */
export function noteSkip(body: string, language: OwnerLanguage, ownerName = ''): 'empty' | 'waiting' | 'language' | null {
  const visible = body.replace(INVISIBLE, '').trim();
  if (!visible) return 'empty';
  const line = visible.replace(/[.…\s]+$/, '');
  if (!line.includes('\n') && line.length <= 120 && WAITING.test(line) && !MORE.test(line) && !WAITS_ON_HIM.test(line)
    && !(ownerName && line.includes(ownerName))) return 'waiting';
  // Not in his language: no line of it is, and some line is in another. One line of his language with English error
  // lines under it keeps the note; a short "Done." counts too (the `tell` guard needs 25 letters, too many here).
  const own = language === 'he' ? hebrewLines(visible, 2) : englishLines(visible, 4);
  const wrong = language === 'he' ? englishLines(visible, 4) : hebrewLines(visible, 1);
  return !own.length && wrong.length ? 'language' : null;
}
