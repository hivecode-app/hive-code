// Rotation (24/10, quota): a long-running worker keeps its session, its continuity is worth something; only what is wasted goes.
//   rest — a worker that rests with a context over restContextTokens, and was not woken until its prompt cache is about to
//          expire, compacts then: hq resumes the conversation, sends the agent's compact line and stops it again (shifts.ts
//          compactAtRest). The summary call reads the conversation from the cache; after it expires, the next wake would
//          write all of it to the cache again. Woken before that, it goes on in the whole conversation; after, from its
//          summary. A task's worker and one that waits for an answer too: what it asked for is put back beside the summary
//          (the prime's `waiting`). A worker that does not rest (the manager) compacts at the same point, where it is up.
//          When: REST_AT of how long the agent's cache lives (config `rotation.cacheMs`, one value for each agent). An
//          agent with no value there does not compact at rest, until it is measured.
//   compact — a shift over compactContextTokens compacts in its next quiet moment (watchdog: no turn, no tool, no
//          background work, no mail, nothing waiting on him, for compactQuietMs), while the prompt cache is still warm.
//          `/compact` is a plain user line (no control_request); the session id stays, so a resume continues from the summary.
//          Task-496 research: at 250k a compaction is ~$0.3-0.5 against ~$0.05 of every later call that no longer reads the
//          dropped context; on 21-24/10 that was ~26% of what the leads spent, against 13% for the 600k cap alone.
//          It keeps the conversation (a summary), so it needs no handoff turn, and never cuts a turn. A task's shift too
//          (27/10: lumo-t586 ran 81 turns up to 625k, at 454k on average, with no compaction): its task can outlive many turns.
//          A turn that never pauses is the CLI's own: the adapter sets CLAUDE_CODE_AUTO_COMPACT_WINDOW (spec.ts).
//   cap  — the safety net: a working shift over maxContextTokens writes a handoff at the end of its turn, and is replaced.
// The last two never while background work runs, or while it waits on him (an open ask, an open GO of its own).
// `shift.rotated` carries the context the rotation dropped, for the weekly report.
import { pre } from '@company/shared';
import { CACHE_MARGIN_MS } from './cache-use.ts';
import type { Engine, HqConfig } from './config.ts';
import { ASKER_WAITS } from './inbox.ts';
import { hasPendingMail, type Mailbox } from './mailbox.ts';
import { openWithOwner, type ShiftManager, type ShiftRow } from './shifts.ts';
import type { Store } from './store.ts';

/** The context of a turn's last model call: what the next call reads again. null = not reported (no iterations). */
export function contextTokens(usage: unknown): number | null {
  const its = (usage as { iterations?: unknown } | null | undefined)?.iterations;
  if (!Array.isArray(its) || !its.length) return null;
  const u = its.at(-1) as Record<string, unknown> | null;
  if (!u || typeof u !== 'object') return null;
  const n = (k: string) => (typeof u[k] === 'number' ? u[k] as number : 0);
  const total = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens') + n('output_tokens');
  return total > 0 ? total : null;
}

/** What the identity waits on him for: an open ask, or an open GO it asked for. A rotation now would drop that thread. */
export function waitingOnOwner(store: Store, identity: string): 'ask' | 'go' | null {
  if (store.db.prepare(`SELECT 1 FROM asks WHERE from_identity = ? AND ${ASKER_WAITS} LIMIT 1`).get(identity)) return 'ask';
  if (store.db.prepare(`SELECT 1 FROM inbox WHERE kind = 'go' AND state = 'open' AND from_identity = ? LIMIT 1`).get(identity)) return 'go';
  return null;
}

/** A shift the rotation is for: a standing one between tasks (a task's own shifts end with the task), on Claude. */
export function rotatable(s: ShiftRow): boolean {
  return s.kind !== 'foreign' && s.task_id == null && s.account !== 'codex';
}

/** How far into its cache's life a conversation no one woke compacts: minute 54 of an hour. */
const REST_AT = 0.9;
/** Resting conversations compacted at the same time, and how long one is expected to take: a crowd starts earlier, not all at once. */
const REST_AT_ONCE = 2;
const REST_SLOT_MS = 2 * 60_000;

/** The line that compacts a conversation, by agent. */
const COMPACT_LINE: Partial<Record<Engine, (keep: string) => string>> = { claude: (keep) => `/compact ${keep}` };

const engineOf = (s: Pick<ShiftRow, 'account'>): Engine => (s.account === 'codex' ? 'codex' : 'claude');

/** When each resting conversation starts to compact: at its time, or earlier when those after it take the places. */
export function restStarts(due: number[]): number[] {
  const order = due.map((_, i) => i).sort((a, b) => due[b] - due[a]);
  const at: number[] = [];
  order.forEach((i, n) => { at[i] = n < REST_AT_ONCE ? due[i] : Math.min(due[i], at[order[n - REST_AT_ONCE]] - REST_SLOT_MS); });
  return at;
}

interface Pending { startedAt: number; askedAt: number; context: number }

const k = (n: number) => `${Math.round(n / 1000)} אלף`;

/** What the summary keeps: what a lead works from between turns (its open threads, who waits on what, his decisions). */
export const compactInstructions = (owner: string): string => `שמור במדויק: מה פתוח אצלך ומה הצעד הבא בכל דבר; מי מחכה למה (משימות, PRים, שאלות ובקשות GO ${pre('ל', owner)}) `
  + `עם המזהים; הכרעות והוראות של ${owner} עם הציטוט; הודעות שעוד לא ענית עליהן, עם ה-msg_id. פרטי כלים וקבצים שכבר נסגרו לא צריך.`;

/** A task's worker works from its brief: the task, where it stands, and what each open thread waits on. */
export const taskCompactInstructions = (owner: string): string => 'שמור במדויק: המשימה כמו שנשלחה (מי שלח, msg_id, מה התבקש ומתי היא גמורה); ה-worktree והענף; '
  + 'כל PR עם מספר, קישור ומצב (סקירה, CI, סקירת עיצוב, מיזוג); מה כבר נעשה ומה הצעד הבא; מי מחכה למה ועל מה אתה מחכה; '
  + `הכרעות והוראות של ${owner} עם הציטוט; הודעות שעוד לא ענית עליהן, עם ה-msg_id. פלט של כלים וקבצים שכבר נסגרו לא צריך.`;

export class Rotator {
  /** Shifts asked for a handoff (id → when). In memory: after an hq restart the next turn asks again. */
  private pending = new Map<string, Pending>();
  /** A cap rotation whose handoff never came: not asked again before this (id → ms). */
  private cooldown = new Map<string, number>();
  /** Deferrals already told (shift:why), so a turn after turn under an open ask is one event, not one per turn. */
  private deferred = new Set<string>();

  /** `/compact` sent (id → when, for which run); cleared by the compaction's boundary, or given up after handoffWaitMs. */
  private compacting = new Map<string, { at: number; startedAt: number }>();
  /** Not compacted again before this (id → ms): after a compaction, or one that never came. */
  private compactCooldown = new Map<string, number>();

  private store: Store;
  private cfg: HqConfig;
  private shifts: ShiftManager;
  private mailbox: Mailbox;
  constructor(store: Store, cfg: HqConfig, shifts: ShiftManager, mailbox: Mailbox) {
    this.store = store;
    this.cfg = cfg;
    this.shifts = shifts;
    this.mailbox = mailbox;
    shifts.on('frame', (row, f, live) => {
      // Replayed frames (a reattach after an hq restart) are history: nothing to act on now.
      if (live && f.t === 'event' && f.ev.kind === 'compact') this.onCompacted(row, f.ev);
      if (!live || f.t !== 'event' || f.ev.kind !== 'result') return;
      // On the next tick, like waitTurnEnd: what the other listeners fold from this result (the owner reply) is stored first.
      setImmediate(() => this.store.bg(this.onTurnEnd(row.id), 'rotation'));
    });
    shifts.on('ended', (row) => {
      this.pending.delete(row.id);
      this.cooldown.delete(row.id);
      this.compacting.delete(row.id);
      this.compactCooldown.delete(row.id);
      for (const key of this.deferred) if (key.startsWith(`${row.id}:`)) this.deferred.delete(key);
    });
  }

  /** Resting conversations being compacted now. */
  resting = 0;
  /** hq: the machine is short of memory or load now. */
  busy: () => boolean = () => false;
  /** hq: this run was on an older Claude Code than the one a start uses now, so its cache is not the one a resume reads. */
  oldCli: (s: ShiftRow) => boolean = () => false;

  /** From when a conversation compacts before its prompt cache expires, and until when that cache is there; null = not by this rule. */
  private cacheEnd(s: ShiftRow): { at: number; until: number } | null {
    const r = this.cfg.rotation, life = r.cacheMs[engineOf(s)];
    if (!r.enabled || !life || !COMPACT_LINE[engineOf(s)] || (s.context_tokens ?? 0) < r.restContextTokens) return null;
    const t = this.store.db.prepare('SELECT ts, ttl_ms FROM turn_cache WHERE shift = ? ORDER BY seq DESC LIMIT 1').get(s.id) as { ts: number; ttl_ms: number | null } | undefined;
    // In overage the cache lives minutes: it is gone before the worker even rests.
    if (!t || (t.ttl_ms != null && t.ttl_ms < life)) return null;
    return { at: t.ts + life * REST_AT, until: t.ts + life - CACHE_MARGIN_MS };
  }

  /** The watchdog's round: resting conversations whose cache is about to expire compact, a few at a time. In the background. */
  compactResting(): void {
    if (!this.cfg.rotation.enabled || this.busy()) return;
    const now = this.store.now();
    const rows = this.store.db.prepare(`SELECT * FROM shifts WHERE state = 'ended' AND end_reason = 'rest' AND rest_compact_at IS NULL
      AND context_tokens >= ? AND ended_at > ?`).all(this.cfg.rotation.restContextTokens, now - Math.max(0, ...Object.values(this.cfg.rotation.cacheMs))) as unknown as ShiftRow[];
    const due = rows.flatMap((s) => {
      const c = this.cacheEnd(s);
      return c && c.until > now && this.shifts.resumesAsIs(s) && !this.oldCli(s) && !this.hasPending(s.identity) ? [{ s, ...c }] : [];
    });
    const starts = restStarts(due.map((d) => d.at));
    due.map((d, i) => ({ ...d, start: starts[i] })).filter((d) => d.start <= now).sort((a, b) => a.until - b.until)
      .slice(0, Math.max(0, REST_AT_ONCE - this.resting)).forEach((d) => this.store.bg(this.compactAtRest(d.s, d.until), 'rotation.rest'));
  }

  private async compactAtRest(s: ShiftRow, until: number): Promise<void> {
    const now = this.store.now();
    // One try a rest, whatever comes of it: a try that failed does not run again every round.
    this.shifts.setFields(s.id, { rest_compact_at: now });
    this.store.emit('shift.rest_compact_started', s.identity, { shift: s.id, context_tokens: s.context_tokens });
    this.resting++;
    const why = await this.shifts.compactAtRest(s, this.compactLine(s), { until, maxMs: this.cfg.rotation.restCompactMs }).finally(() => { this.resting--; });
    // The CLI reports no usage for a `/compact`, so turn_cache has no row of it: what it cost is said here. costUsd is a
    // running total that a resume goes on from, so it is the step from the result before.
    const [last, before] = this.store.db.prepare(`SELECT json_extract(data, '$.ev.costUsd') cost, json_extract(data, '$.at_rest') rest, ts FROM events
      WHERE identity = ? AND type = 'engine.result' AND json_extract(data, '$.shift') = ? ORDER BY seq DESC LIMIT 2`)
      .all(s.identity, s.id) as { cost: number | null; rest: number | null; ts: number }[];
    const cost = !last?.rest || last.ts < now || last.cost == null ? null : last.cost >= (before?.cost ?? 0) ? last.cost - (before?.cost ?? 0) : last.cost;
    const spent = { ms: this.store.now() - now, cost_usd: cost };
    if (why != null) this.store.emit('shift.rest_compact_failed', s.identity, { shift: s.id, why, ...spent });
    else this.store.emit('shift.compacted', s.identity, { shift: s.id, trigger: 'rest', pre_tokens: s.context_tokens, post_tokens: this.shifts.get(s.id)?.context_tokens ?? null, ...spent });
  }

  private compactLine(s: ShiftRow): string {
    const keep = (s.task_id != null ? taskCompactInstructions : compactInstructions)(this.mailbox.names.owner.name);
    const open = openWithOwner(this.store, s.identity);
    return COMPACT_LINE[engineOf(s)]!(open ? `${keep} מה שביקשת ועוד לא נענה: ${open.replace(/\n/g, ' ')}` : keep);
  }

  /**
   * The watchdog found `s` quiet (no turn, no background work, compactQuietMs since its last event). A big context compacts
   * now: true = asked (or still compacting). Nothing else happens to the shift on this sweep.
   */
  compactIfDue(s: ShiftRow): boolean {
    const r = this.cfg.rotation;
    const now = this.store.now();
    const c = this.compacting.get(s.id);
    if (c && c.startedAt === s.started_at) {
      if (now - c.at < r.handoffWaitMs) return true;
      this.compacting.delete(s.id);
      this.compactCooldown.set(s.id, now + r.handoffWaitMs * 3);
      this.store.emit('shift.compact_failed', s.identity, { shift: s.id, context_tokens: s.context_tokens });
      return false;
    }
    const context = s.context_tokens ?? 0;
    if (!r.enabled || s.kind === 'foreign' || s.account === 'codex' || s.state !== 'live' || s.in_turn) return false;
    const big = !!r.compactContextTokens && context >= r.compactContextTokens;
    // Up, and idle until its cache is about to expire (a resident): what it waits for on him does not hold this one.
    const cache = this.cacheEnd(s), expiring = !!cache && now >= cache.at && now < cache.until;
    if (!big && !expiring) return false;
    if ((this.compactCooldown.get(s.id) ?? 0) > now || this.pending.has(s.id)) return false;
    if (now - (s.last_event_at ?? s.started_at) < r.compactQuietMs) return false;
    // A quiet moment only: nothing it is in the middle of, and nothing on the way to it that the compaction would delay.
    if ((expiring ? this.working(s) : this.blocker(s)) || this.hasPending(s.identity)) return false;
    const conn = this.shifts.connection(s.id);
    if (!conn?.isLive) return false;
    this.compacting.set(s.id, { at: now, startedAt: s.started_at });
    this.store.emit('shift.compact_asked', s.identity, { shift: s.id, context_tokens: context });
    const failed = (error: string) => {
      this.compacting.delete(s.id);
      this.compactCooldown.set(s.id, this.store.now() + r.handoffWaitMs * 3);
      this.store.emit('shift.compact_failed', s.identity, { shift: s.id, error });
    };
    // Through bg: the socket closing on hq stop rejects the send after the store closed, and `failed` must not throw then (#529).
    this.store.bg(conn.send(`compact-${s.id}-${now}`, this.compactLine(s), 'next')
      .then((reply) => { if (reply?.state === 'failed') failed('the host did not take the line'); }, (e: Error) => failed(e.message)), 'rotation.compact');
    return true;
  }

  private onCompacted(row: ShiftRow, ev: { trigger?: string; preTokens?: number; postTokens?: number }): void {
    const asked = this.compacting.delete(row.id);
    this.compactCooldown.set(row.id, this.store.now() + this.cfg.rotation.handoffWaitMs * 3);
    this.store.emit('shift.compacted', row.identity, { shift: row.id, trigger: asked ? 'hq' : (ev.trigger ?? 'auto'),
      pre_tokens: ev.preTokens ?? null, post_tokens: ev.postTokens ?? null });
  }

  private async onTurnEnd(id: string): Promise<void> {
    const s = this.shifts.get(id);
    if (!s || s.state !== 'live' || this.shifts.stopDone(id) || !rotatable(s) || this.shifts.keepConversation?.(s.identity)) return;
    const p = this.pending.get(id);
    if (p && p.startedAt !== s.started_at) this.pending.delete(id);
    else if (p) return this.finish(s, p);
    const r = this.cfg.rotation;
    const context = s.context_tokens ?? 0;
    if (!r.enabled || !r.maxContextTokens || context < r.maxContextTokens) return;
    if ((this.cooldown.get(id) ?? 0) > this.store.now()) return;
    const why = this.blocker(s);
    if (why) { this.defer(s, why); return; }
    this.ask(s, context, `ה-context של המשמרת שלך הגיע ל-${k(context)} טוקנים. כתוב עכשיו \`handoff\`: מה פתוח, מה הצעד הבא, ומה מחכה למי. `
      + 'אחרי הסבב הזה המשמרת תוחלף במשמרת נקייה מה-handoff ומהזיכרון, וההודעות שלך יגיעו אליה.');
  }

  /** A turn ended while a handoff was asked for: written → rotate; not yet → wait for the next turn, up to handoffWaitMs. */
  private async finish(s: ShiftRow, p: Pending): Promise<void> {
    const handoff = this.store.db.prepare(`SELECT received_at FROM ops WHERE identity = ? AND op = 'handoff' AND received_at >= ?
      ORDER BY received_at DESC LIMIT 1`).get(s.identity, p.askedAt) as { received_at: number } | undefined;
    if (!handoff) {
      if (this.store.now() - p.askedAt < this.cfg.rotation.handoffWaitMs) return;
      this.pending.delete(s.id);
      this.cooldown.set(s.id, this.store.now() + this.cfg.rotation.handoffWaitMs * 3);
      this.store.emit('shift.rotation_skipped', s.identity, { shift: s.id, why: 'no_handoff' });
      return;
    }
    // A new turn already began (a message that waited behind this one): the stop waits for its end.
    if (s.in_turn) return;
    // The handoff turn may itself have opened an ask or a GO, or started background work: not now either.
    const why = this.blocker(s);
    // It keeps its handoff and goes when the blocker is gone.
    if (why) { this.defer(s, why); return; }
    this.pending.delete(s.id);
    await this.shifts.stop(s.id, 'rotation', s.started_at);
    const ended = this.shifts.get(s.id);
    if (ended?.end_reason !== 'rotation' || ended.started_at !== s.started_at) return;
    this.store.emit('shift.rotated', s.identity, { shift: s.id, trigger: 'cap', context_tokens: s.context_tokens });
    // Mail on the way (or a resident) gets the clean shift now; anything else starts it with its next message.
    if (this.hasPending(s.identity) || s.kind === 'resident') {
      await this.shifts.request(s.identity, { reason: 'rotation', kind: s.kind }).catch((e: Error) =>
        this.store.emit('shift.rotation_failed', s.identity, { shift: s.id, error: e.message }));
    }
  }

  private ask(s: ShiftRow, context: number, body: string): void {
    const now = this.store.now();
    this.pending.set(s.id, { startedAt: s.started_at, askedAt: now, context });
    this.store.emit('shift.rotation_asked', s.identity, { shift: s.id, for: 'cap', context_tokens: context });
    this.mailbox.tell({ msg_id: `rotate-${s.id}-${now}`, from: 'hq', to: s.identity, kind: 'system', priority: 'next', body });
  }

  private working(s: ShiftRow): string | null {
    return s.long_tool ? 'long_tool' : s.bg_tasks !== '[]' ? 'background' : null;
  }

  private blocker(s: ShiftRow): string | null {
    return this.working(s) ?? waitingOnOwner(this.store, s.identity);
  }

  private defer(s: ShiftRow, why: string): void {
    const key = `${s.id}:${s.started_at}:${why}`;
    if (this.deferred.has(key)) return;
    this.deferred.add(key);
    this.store.emit('shift.rotation_deferred', s.identity, { shift: s.id, why, for: 'cap', context_tokens: s.context_tokens });
  }

  /** Mail on the way to it, other than hq's own ask for the handoff. */
  private hasPending(identity: string): boolean {
    return hasPendingMail(this.store.db, identity, { exceptRotate: true });
  }
}
