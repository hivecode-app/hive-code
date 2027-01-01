// Server side of the mcp-company / hooks ingest API (packages/shared/src/company-api.ts, engine lane).
//   POST /v1/ops     WalEntry → OpAck   (idempotent on entry.id; 4xx = permanent reject, 5xx = retry)
//   POST /v1/recall  RecallRequest → RecallResponse
//   POST /v1/resources {} → {text}: the machines' resources as short lines (resources.ts, read-only)
//   POST /v1/lease   {op: reserve|release|detach|attach|beat|finish, …} → LeaseReply (leases.ts: a place for a heavy command)
//   POST /v1/reach   {identity, to} → {refused, reason?}: a tell that would only bounce (a closed task's worker), refused before it is written
//   POST /v1/access  {identity, shift, resource, argv, why?, wait?} | {identity, shift, request|cancel} → AccessReply (access.ts: hq runs it in the worker's name)
//   POST /v1/handoffs              {identity, target?, url?, what?, need?, ttl_min?} → {handoff, link, inbox_id} | 409 {busy}
//   GET  /v1/handoffs/<id>?wait=ms  long-poll until it ends (browser_ask_user's wake-up, B.9)
//   POST /v1/handoffs/<id>/end     {state: done|cancelled, final_url?}  (the worker's page watcher saw it done)
//   POST /v1/deploys  {project, sha, target?, repo?, tasks?, prs?} → {deploy}: what POST /api/deploys does, without the
//                     token. scripts/deploy-report.mjs on a node (ci-host) reaches it through the ssh -R of hq.sock (nodes.ts)
//   POST /v1/browser  {op: begin|end|bye, session, pid, identity?, shift?, target?} → {ok, lost?}: the browser gateway around each
//                     call, so every tab of the shared Chrome has an owner (tab/tabs.ts). `lost`: hq closed this session's tab
// Served on the unix socket <state>/hq.sock (0600, no token: filesystem permissions are the auth) and
// on the TCP API behind the token. Every op is stored first (ops table), then applied.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { execFile } from './spawner.ts';
import { join } from 'node:path';
import {
  COMPANY_API_VERSION, g, OWNER, pre, type OpAck, type OpName, type OpNote, type Priority, type RecallRequest, type RecallResponse,
  type InboxLink, type Urgency, type WalEntry,
} from '@company/shared';
import type { Hq } from './hq.ts';
import { Recaller, type PrimeMemory } from './recall.ts';
import { noWorkers, readCharter } from './workspace.ts';
import { DOMAIN_LABEL, domainFile, domainFileProject, domainsOf, isDomain } from './domains.ts';
import { getIdentity, isStandingWorker } from './org.ts';
import { deployReportOf, DeployReportError, prNumber, taskIds } from './awaiting.ts';
import { HandoffError } from './tab/handoffs.ts';
import { HomeError } from './home.ts';
import { CardCloseError, isBareAck, waitingLine } from './mailbox.ts';
import { FILE_MODES, memoryFilePath } from './memory-files.ts';
import { blobSha, MAX_TEXT_BYTES, secretIn } from './memory-registry.ts';
import { wireQueries } from './recall-queries.ts';
import { checkReplaces, ReplaceError } from './memory-replaced.ts';
import { guarded, requestUrl } from './http-guard.ts';
import { EstimateError, longEtaWarning, parseEta, parseWhen } from './estimates.ts';
import { hhmm } from './timezone.ts';
import { AccessError } from './access.ts';
import { LeaseError } from './leases.ts';
import type { ShowArgs, ShowResult } from './artifacts.ts';
import { UploadError } from './uploads.ts';
import { autoModeRefusal, markStuck, PERMISSION_MODES, workerTask, type PermissionMode } from './permission-mode.ts';
import type { Pulled } from './remote-files.ts';
import { CODEX_LABEL, CODEX_MODEL_LABEL } from './codex-quota.ts';
import type { TaskRow } from './scheduler.ts';
import { recordSource } from './task-context.ts';
import { notClosed, recordChecks, recordClaim, type Found } from './task-proof.ts';
import { tellNotes, wasTold } from './op-notes.ts';
import { ASK_HANDOFF } from './scheduler.ts';
import { needsToLabels } from './nodes.ts';

const OPS: ReadonlySet<OpName> = new Set(['show', 'tell', 'ask', 'remember', 'handoff', 'status', 'open_team', 'close_team', 'suspend_team', 'request_go', 'open_ticket', 'compose_home', 'withdraw_ask', 'withdraw_go']);

export class IngestError extends Error {
  status: number;
  /** The reason in Hebrew, for the sender when an op is rejected. */
  he?: string;
  constructor(status: number, message: string, he?: string) { super(message); this.status = status; this.he = he; }
}

const s = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** Priority from a title like "p0: …", "P1 …" or "[p0] …" (after spaces or brackets). Only p0 and p1: the levels a lead writes to jump the queue. */
export const titlePriority = (title: string): number | undefined => {
  const m = /^[\s([{]*p([01])(?![0-9A-Za-z])/i.exec(title);
  return m ? Number(m[1]) : undefined;
};
const isDone = (a: Record<string, unknown>): boolean => a.state === 'done' || a.state === 'task_done';
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Opens a GitHub issue for open_ticket. Injected in tests; default is the gh CLI. */
export type Ticketer = (repo: string, title: string, body: string, labels: string[]) => Promise<string>;

export const ghTicketer: Ticketer = (repo, title, body, labels) => new Promise((resolve, reject) => {
  const args = ['issue', 'create', '-R', repo, '--title', title, '--body', body, ...labels.flatMap((l) => ['--label', l])];
  execFile('gh', args, { timeout: 60_000 }, (err, out, stderr) => (err ? reject(new Error((stderr || err.message).trim().slice(0, 300))) : resolve(out.trim())));
});

export class Ingest {
  private hq: Hq;
  ticketer: Ticketer;
  readonly recaller: Recaller;

  constructor(hq: Hq, ticketer: Ticketer = ghTicketer) {
    this.hq = hq;
    this.ticketer = ticketer;
    this.recaller = new Recaller(hq.store, hq.cfg.companyHome);
  }

  /** Validate, store, apply. A replayed id returns the stored ack without applying again. */
  private preparedFiles = new Map<string,string[]>();
  /** show of a path on a node: the copy here (receiveShow) that apply() stages instead of the path. */
  private preparedShow = new Map<string,{path:string;staged:string|null}>();
  private receiving = new Map<string,Promise<OpAck>>();
  /** status done: what was missing when the call came (atCall), for apply(). */
  private looked = new Map<string,{task:number;found:Found}>();
  /** The notes of the op being applied (op() is synchronous). */
  private notes: OpNote[] = [];
  /** How long the look at the call may hold the reply: less than the caller waits (mcp-company rpc.ts WAIT_MS). */
  lookMs = 3000;
  private checked(raw: unknown): { entry: WalEntry; args: Record<string, unknown>; previous?: OpAck } {
    const e = raw as Partial<WalEntry>;
    if (!e || typeof e !== 'object') throw new IngestError(400, 'body must be a WalEntry');
    if (!s(e.id) || !s(e.identity) || !s(e.op)) throw new IngestError(400, 'id, identity and op are required');
    if (!this.hq.identityExists(e.identity!)) {
      // No mailbox to tell (e.g. org.yaml not reloaded yet), so at least the board sees it.
      const err = new IngestError(400, `unknown identity ${String(e.identity)}`);
      // Best effort: a failed event write must not turn this 400 into a 500 that the WAL retries at its head forever.
      try { this.hq.store.emit('op.rejected', null, { id: e.id, shift: e.shift ?? null, op: e.op, from: e.identity, status: err.status, error: err.message }); }
      catch { /* the 400 still reaches the sender's stderr log */ }
      throw err;
    }
    const reject = (err: IngestError): never => { this.rejected(e as WalEntry, err); throw err; };
    if (e.v !== COMPANY_API_VERSION) reject(new IngestError(400, `unsupported version ${String(e.v)}`, `גרסת API לא נתמכת (${String(e.v)})`));
    if (!OPS.has(e.op as OpName)) reject(new IngestError(400, `unknown op ${String(e.op)}`, 'אין פעולה כזו'));
    const args = (e.args && typeof e.args === 'object' ? e.args : {}) as Record<string, unknown>;
    const db = this.hq.store.db;
    const prev = db.prepare('SELECT ack FROM ops WHERE id = ?').get(e.id) as { ack: string } | undefined;
    return { entry: e as WalEntry, args, previous: prev ? JSON.parse(prev.ack) as OpAck : undefined };
  }


  async drain():Promise<void>{await Promise.allSettled(this.receiving.values());}

  private async receiveFiles(raw: unknown): Promise<OpAck> {
    const {entry,args,previous}=this.checked(raw);
    if(previous)return previous;
    const existing=this.receiving.get(entry.id);if(existing)return existing;
    if(entry.op==='show'&&typeof args.path==='string'&&this.remoteShow(entry))return this.receiveShow(raw,entry,args);
    if(entry.op==='status'&&isDone(args)&&entry.listening){
      await this.atCall(entry,args);
      try{return this.op(raw);}finally{this.looked.delete(entry.id);}
    }
    if(entry.op!=='tell'||args.files==null)return this.op(raw);
    const to=s(args.to);if(!to||!s(args.body)||(to!==OWNER&&to!=='hq'&&!this.hq.identityExists(to)))return this.op(raw);
    const transfer=(async()=>{
      let files:string[]=[],applying=false;
      let pulled:Pulled={paths:[],dir:null};
      try {
        if(!Array.isArray(args.files)||args.files.some(f=>typeof f!=='string'))throw new IngestError(400,'files must be paths','files חייב להיות רשימת נתיבים');
        if(args.files.length>20)throw new IngestError(400,'at most 20 files per message','עד 20 קבצים בהודעה');
        // A worker on a node: its paths are there (remote-files.ts).
        pulled=await this.hq.remoteFiles.pull(entry.identity,entry.shift,args.files as string[],'files',s(args.ref));
        files=await this.hq.uploads.importFiles(entry.identity,pulled.paths,s(args.ref),pulled.dir??undefined);
        this.preparedFiles.set(entry.id,files);applying=true;return this.op(raw);
      }catch(err){
        await this.hq.uploads.discard(files);
        if(applying)throw err;
        throw this.fileError(entry,err,'הקובץ לא צורף');
      }finally{this.preparedFiles.delete(entry.id);this.hq.remoteFiles.done(pulled);}
    })().finally(()=>this.receiving.delete(entry.id));
    this.receiving.set(entry.id,transfer);return transfer;
  }

  /** The end of a task is checked at the end of the turn (finishByWorker). What is missing already now comes back in this call; a look that takes too long is left for then. */
  private async atCall(e: WalEntry, a: Record<string, unknown>): Promise<void> {
    const open = this.openTask(e.identity), t = open && this.hq.scheduler.task(open.id);
    if (!t) return;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), this.lookMs); timer.unref(); });
    const found = await Promise.race([this.hq.scheduler.proofAtCall(t, e.id, a).catch(() => null), late]);
    clearTimeout(timer);
    if (found) this.looked.set(e.id, { task: t.id, found });
  }

  private openTask(identity: string): { id: number } | undefined {
    return this.hq.store.db.prepare(`SELECT id FROM tasks WHERE identity = ? AND state IN ('running','resting') ORDER BY updated_at DESC LIMIT 1`).get(identity) as { id: number } | undefined;
  }

  private note(e: WalEntry, suffix: string, body: string, priority: OpNote['priority'], ref?: string): void {
    this.notes.push({ id: `${e.id}-${suffix}`, body, priority, ...(ref ? { ref } : {}) });
  }

  /** status done that cannot close, as far as it is known before the turn ends: the reason goes in the reply, and nothing waits for the end of the turn. */
  private staysOpen(e: WalEntry, a: Record<string, unknown>, task: number, found: Found | null): boolean {
    const { scheduler, mailbox, store } = this.hq, t = scheduler.task(task)!;
    const gos = mailbox.openGos(e.identity, t.started_at ?? t.created_at);
    if (gos.length) {
      this.note(e, 'go-open', scheduler.goOpen(gos[0]!), 'now', `inbox-${gos[0]!.id}`);
      store.emit('task.close_waiting', e.identity, { id: task, go: gos.map((x) => x!.id) });
      return true;
    }
    // No look in time: the end of the turn says all of it at once.
    if (!found) return false;
    const decisions = s(a.stopped)?.trim() ? null : this.hq.decisions.missing(task, e.id);
    const missing = [...found.missing, ...(decisions ? [decisions] : [])];
    if (!missing.length) return false;
    this.note(e, 'unproven', notClosed(missing), 'now');
    store.emit('task.close_unproven', e.identity, { id: task, missing: notClosed(missing) });
    return true;
  }

  /** The op's shift runs on a node; a node hq no longer has is refused in receiveShow, with the reason. */
  private remoteShow(entry: WalEntry): boolean {
    try { return this.hq.remoteFiles.nodeOf(entry.identity, entry.shift) != null; } catch { return true; }
  }

  /** show of a path on a node: pulled here first (remote-files.ts), then staged from the copy as from a local path. */
  private receiveShow(raw: unknown, entry: WalEntry, args: Record<string, unknown>): Promise<OpAck> {
    const transfer=(async()=>{
      let pulled:Pulled={paths:[],dir:null};
      try { pulled=await this.hq.remoteFiles.pull(entry.identity,entry.shift,[args.path as string],'tree'); }
      catch(err){ throw this.fileError(entry,err,'לא ניתן להציג'); }
      try { this.preparedShow.set(entry.id,{path:pulled.paths[0]!,staged:pulled.dir}); return this.op(raw); }
      finally { this.preparedShow.delete(entry.id); this.hq.remoteFiles.done(pulled); }
    })().finally(()=>this.receiving.delete(entry.id));
    this.receiving.set(entry.id,transfer);return transfer;
  }

  /** A file that could not be taken: the worker hears why (4xx); 5xx is sent again by its WAL. */
  private fileError(entry: WalEntry, err: unknown, he: string): IngestError {
    const client=['ENOENT','EACCES','EISDIR','ELOOP'].includes((err as {code?:string}).code??'');
    const error=err instanceof IngestError?err:new IngestError((err as {status?:number}).status??(client?400:500),(err as Error).message,`${he}: ${(err as Error).message}`);
    if(error.status<500)this.rejected(entry,error);
    return error;
  }

  op(raw: unknown): OpAck {
    const {entry:e,args,previous}=this.checked(raw);if(previous)return previous;
    // A conversation with a finished worker (shifts.ts `chat`) only tells. The hook refuses the rest already; what the worker
    // sent while its task was still open, and arrives late, is not of the conversation.
    const shift = this.hq.shifts.current(e.identity!);
    if (shift?.kind === 'chat' && e.op !== 'tell' && Date.parse(String(e.ts)) >= shift.started_at) {
      const err = new IngestError(403, `${e.op}: the task is closed, this is only a conversation`, `המשימה נסגרה וזו רק שיחה, אז \`${e.op}\` לא זמין. שינוי מעבירים לראש הצוות ב-\`tell\``);
      this.rejected(e, err);
      throw err;
    }
    const db=this.hq.store.db;
    let ack: OpAck;
    try {
      ack = db.transaction((): OpAck => {
        this.notes = [];
        const a = this.apply(e as WalEntry, args);
        if (this.notes.length) a.notes = this.notes;
        if (!e.listening) tellNotes(this.hq.mailbox, e, a);
        db.prepare(`INSERT INTO ops (id, identity, shift, session_id, op, args, ts, received_at, ack) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(e.id, e.identity, e.shift ?? null, e.sessionId ?? null, e.op, JSON.stringify(args), e.ts ?? null, this.hq.store.now(), JSON.stringify(a));
        return a;
      })();
    } catch (err) {
      if (err instanceof IngestError && err.status >= 400 && err.status < 500) this.rejected(e,err);
      throw err;
    }
    this.hq.store.emit(`op.${e.op}`, e.identity!, { id: e.id, shift: e.shift ?? null, args });
    if (e.op === 'open_ticket') this.hq.store.bg(this.openTicket(e as WalEntry, args), 'open_ticket');
    return ack;
  }

  /** The GitHub repo of the project a worker belongs to (its charter), for the link of a PR given as a number. */
  private repoOfWorker(identity: string): string | null {
    const t = this.hq.store.db.prepare(`SELECT project, worktree FROM tasks WHERE identity = ? AND state IN ('running','resting') ORDER BY updated_at DESC LIMIT 1`)
      .get(identity) as { project: string | null; worktree: string | null } | undefined;
    const project = t?.project ?? getIdentity(this.hq.store, identity)?.project;
    return project ? this.hq.awaiting.repoOf(project, t?.worktree ?? null) : null;
  }

  /** The company manager, someone of the project, or a worker with an open task in it. */
  private worksIn(identity: string, project: string): boolean {
    return identity === this.hq.cfg.managerId || getIdentity(this.hq.store, identity)?.project === project
      || !!this.hq.store.db.prepare(`SELECT 1 FROM tasks WHERE identity = ? AND project = ? AND started_at IS NOT NULL AND state != 'done'`).get(identity, project);
  }

  private apply(e: WalEntry, a: Record<string, unknown>): OpAck {
    const { mailbox, inbox } = this.hq;
    const need = (k: string) => { const v = s(a[k]); if (!v) throw new IngestError(400, `${e.op}: ${k} is required`, `חסר השדה \`${k}\``); return v; };
    switch (e.op) {
      case 'show': {
        try {
          const pulled = this.preparedShow.get(e.id);
          const result = this.hq.artifacts.stage(e.identity, (pulled ? { ...a, path: pulled.path } : a) as unknown as ShowArgs, e.id, pulled?.staged ?? undefined);
          return { ok: true, id: e.id, ref: result.id, result };
        } catch (err) {
          if (err instanceof UploadError) throw new IngestError(err.status, err.message, `לא ניתן להציג: ${err.message}`);
          throw err;
        }
      }
      case 'tell': {
        // mcp-company's `urgency` is the delivery priority (now|next|later); map it onto both axes.
        const pr = (['now', 'next', 'later'] as const).includes(a.urgency as Priority) ? (a.urgency as Priority) : 'next';
        const urgency: Urgency = pr === 'now' ? 'urgent' : pr === 'later' ? 'low' : 'normal';
        const to = need('to');
        // A display name ("יואב") instead of an id would wake a shift for an identity that doesn't exist.
        if (to !== OWNER && to !== 'hq' && !this.hq.identityExists(to)) {
          const n = mailbox.names;
          throw new IngestError(400, `tell: unknown identity ${to} (use the id, e.g. ${n.manager.id}, or ${OWNER} for ${n.owner.name})`,
            `ההודעה ל-"${to}" לא נשלחה: אין identity כזה. שלח שוב עם ה-id (מה שבסוגריים בכותרת ההודעה), למשל ${n.manager.id}, או ${OWNER} ${pre('ל', n.owner.name)}.`);
        }
        // For the record only: the sender says so (`fyi`), or the whole message is a thank-you or an "ok" (27/10, quota).
        const body = need('body');
        let attachments: string[] = [];
        if (a.files != null) {
          if (!Array.isArray(a.files) || a.files.some((f) => typeof f !== 'string')) throw new IngestError(400, 'files must be paths', 'files חייב להיות רשימת נתיבים');
          attachments = this.preparedFiles.get(e.id) ?? [];
          if (!this.preparedFiles.has(e.id)) throw new IngestError(400,'files require asynchronous ingest','קבצים נשלחים דרך מסלול ההודעות הרגיל');
        }
        const fresh = a.new_conversation === true;
        if (fresh) {
          const why = to === OWNER || to === 'hq' ? 'אפשר להתחיל שיחה חדשה רק אצל עובד.' : this.hq.freshConversation.refusal(to, e.identity);
          if (why) throw new IngestError(409, `tell: no new conversation for ${to}`, `${why} ההודעה עצמה לא נשלחה.`);
        }
        const m = mailbox.tell({ msg_id: e.id, from: e.identity, to, body, attachments, priority: pr, urgency, ref: s(a.ref), fyi: a.fyi === true || isBareAck(body),
          alert_hint: pr === 'now' ? null : a.fyi === true ? 'fyi' : (a.eta_min != null || a.eta_at != null) && a.eta_done !== true ? 'eta' : null });
        if (fresh) this.hq.freshConversation.start(to, e.identity);
        const estimate = this.estimate(e, a, s(a.body)?.split('\n').map((x) => x.trim()).find(Boolean)?.slice(0, 200) ?? null, false);
        return { ok: true, id: e.id, ref: m.id, ...(estimate ? { result: { estimate } } : {}) };
      }
      case 'ask': {
        const ask = mailbox.ask({ msg_id: e.id, from: e.identity, question: need('question'), headline: s(a.headline),
          options: strList(a.options), blocking: a.blocking === true });
        return { ok: true, id: e.id, ref: ask.id };
      }
      case 'withdraw_ask': {
        try {
          const r = mailbox.withdrawAsk(need('ask'), e.identity, s(a.note));
          return { ok: true, id: e.id, ref: r.id, result: { withdrawn: r.withdrawn } };
        } catch (err) {
          if (err instanceof CardCloseError) throw new IngestError(err.status, err.message, err.he);
          throw err;
        }
      }
      case 'withdraw_go': {
        const outcome = need('outcome');
        if (outcome !== 'approved_in_chat' && outcome !== 'withdrawn') {
          throw new IngestError(400, `withdraw_go: unknown outcome ${outcome}`, 'ה-`outcome` הוא `approved_in_chat` או `withdrawn`');
        }
        try {
          const r = mailbox.closeGo(need('ref'), outcome, e.identity, s(a.message), s(a.note));
          return { ok: true, id: e.id, ref: `inbox-${r.item.id}`, result: { closed: !r.already, state: r.item.state, ...(r.quote ? { quote: r.quote } : {}) } };
        } catch (err) {
          if (err instanceof CardCloseError) throw new IngestError(err.status, err.message, err.he);
          throw err;
        }
      }
      case 'request_go': {
        const what = need('what');
        // The title is what a notification and the widget say: his words, never "GO: …" (owner, 08/11).
        const headline = s(a.headline)?.trim() || goHeadline(s(a.action), what);
        // The body is shown as is (the chat card, Telegram): the PR goes in links, the risk in his words.
        const links = requestGoLinks(a, this.repoOfWorker(e.identity));
        const risk = s(a.risk) ? `סיכון: ${RISK_HE[String(a.risk)] ?? String(a.risk)}` : '';
        const past = this.hq.past([headline, what], e.identity, e.id);
        const item = inbox.add({ kind: 'go', from_identity: e.identity, title: headline.slice(0, 200), blocking: true,
          urgency: a.risk === 'high' ? 'urgent' : 'normal', ref: e.id, dedupe_key: `op:${e.id}`, headline,
          links, tasks: taskIds(a.tasks),
          // The past goes first: the card folds a long text, and this is what he decides by.
          body: [past ? `${past}\n` : '', what, s(a.pr) && !links.some((l) => l.kind === 'pr') ? `שינוי בקוד: ${String(a.pr)}` : '', risk].filter(Boolean).join('\n') });
        // Every open GO asks him by itself, a newer one hides nothing. So the worker hears what else of its own is still
        // open, and closes what this one replaces; hq closes nothing by itself. An access request is not its to close.
        const others = inbox.open().filter((i) => i.kind === 'go' && i.from_identity === e.identity && i.id !== item.id && !i.ref?.startsWith('acc-'))
          .map((i) => ({ ref: `inbox-${i.id}`, headline: i.headline ?? i.title }));
        const result = { ...(past ? { past } : {}), ...(others.length ? { open_gos: others,
          open_gos_note: 'These GO requests of yours are still open too, each asked on its own. If this one replaces any of them, close it now: withdraw_go(ref, outcome="withdrawn"). Leave open what is about something else.' } : {}) };
        return { ok: true, id: e.id, ref: `inbox-${item.id}`, ...(Object.keys(result).length ? { result } : {}) };
      }
      case 'open_ticket':
        need('repo'); need('title');
        return { ok: true, id: e.id, result: { queued: true, note: 'The ticket is being opened on GitHub. Go on with your work: the link, or why it failed, comes as a message.' } };
      case 'status': {
        // status{state: done} from a task worker closes its task (ends the shift with task_done).
        const done = isDone(a);
        // A worker on a node that needs what exists only on the main server: the task moves there (Scheduler.moveLocal).
        if (a.state === 'needs-local') {
          const t = this.hq.store.db.prepare(`SELECT id, machine FROM tasks WHERE identity = ? AND state IN ('running','resting') ORDER BY updated_at DESC LIMIT 1`)
            .get(e.identity) as { id: number; machine: string | null } | undefined;
          const there = !!t?.machine && t.machine !== 'local';
          if (t && there) this.hq.store.bg(this.hq.scheduler.moveLocal(t.id, s(a.note) ?? 'needs-local'), 'task.move_local');
          return { ok: true, id: e.id, result: { stored: true, moving: there ? t!.id : null,
            note: there ? 'בסוף הסבב המשמרת כאן נגמרת, והמשימה ממשיכה בשרת הראשי מהענף שלך' : 'המשימה כבר רצה בשרת הראשי: לא זז כלום' } };
        }
        // task-1676: `task` = "I work on this task, assigned to me, in this shift". hq binds it here and does not open
        // another session for it. Explicit only: a task is never inferred from the text or the cwd.
        const claim = a.task != null && String(a.task).trim() !== '' ? Number(/^(?:t|task-|#)?(\d+)$/i.exec(String(a.task).trim())?.[1]) : null;
        if (claim !== null) {
          if (!claim) throw new IngestError(400, `status: bad task ${String(a.task)}`, `ה-\`task\` הוא מספר המשימה, למשל \`1672\``);
          const r = this.hq.scheduler.claimTask(claim, e.identity, e.shift);
          if (!r.ok) throw new IngestError(409, `status: task ${claim} not claimed by ${e.identity}`, `המשימה לא קושרה אלייך: ${r.he}`);
        }
        const estimate = this.estimate(e, a, s(a.note) ?? null, done);
        const wake = this.wake(e, a);
        if (done) {
          const t = this.openTask(e.identity);
          const looked = this.looked.get(e.id), found = looked && looked.task === t?.id ? looked.found : null;
          if (t && taskSummary(a.summary)) this.hq.store.db.prepare('UPDATE tasks SET summary = ? WHERE id = ?').run(taskSummary(a.summary), t.id);
          if (t) recordClaim(this.hq.store, t.id, e.id, a, found);
          if (t) this.hq.decisions.fromStatus(t.id, e.identity, e.id, a.decisions, !!s(a.stopped)?.trim());
          if (t && e.listening) {
            if (this.staysOpen(e, a, t.id, found)) {
              this.hq.scheduler.holdClose(t.id);
              return { ok: true, id: e.id, result: { stored: true, task_done: null, task_open: t.id, ...(estimate ? { estimate } : {}), ...(wake ? { wake } : {}) } };
            }
            // The task may still not close (he waits for an answer, or the look did not finish), so what to write last is left for the end of the turn.
            const since = this.hq.scheduler.task(t.id)!;
            if (found && !mailbox.unanswered(e.identity, since.started_at ?? since.created_at).length && this.hq.scheduler.owesHandoff(e.identity)) this.note(e, 'handoff', ASK_HANDOFF, 'now');
          }
          // After its turn ends, and only if he isn't waiting for an answer from it (#118): else it stays open and hears why.
          if (t) this.hq.store.bg(this.hq.scheduler.finishByWorker(t.id, e.identity, e.id, () => { this.hq.awaiting.mark(t.id, a, e.identity); this.hq.estimates.close(e.identity, { all: true }); },
            doneAt(e.ts, this.hq.store.now())), 'task.complete');
          if (!t) {
            this.hq.estimates.close(e.identity, { all: true });
            // A standing worker with no task open: done means "I am finished", so its shift rests now (not a manager or a resident).
            this.hq.store.bg(this.hq.scheduler.restIdle(e.identity), 'worker.rest_on_done');
          }
          return { ok: true, id: e.id, result: { stored: true, task_done: t?.id ?? null, ...(estimate ? { estimate } : {}), ...(wake ? { wake } : {}) } };
        }
        if (a.state === 'blocked') {
          const t = workerTask(this.hq.store, e.identity, null);
          if (t && t.state !== 'done') markStuck(this.hq.store, t.id, t.permission_mode === 'auto' ? s(a.note) ?? 'חסום' : null);
        }
        return { ok: true, id: e.id, result: { stored: true, ...(estimate ? { estimate } : {}), ...(wake ? { wake } : {}) } };
      }
      case 'open_team': {
        // Phase 1: a team opened by a worker is a task team = a task in the scheduler queue (B.16). The
        // opener is who the worker reports to (labels opened-by:<id>). Deduped on ref (e.g. an issue).
        const db = this.hq.store.db;
        const own = (db.prepare('SELECT project FROM identities WHERE id = ?').get(e.identity) as { project: string | null } | undefined)?.project;
        // assignee: the project's standing worker whose domain it is (the lead picks). Without one, a temporary worker.
        const assignee = s(a.assignee)?.trim() || undefined;
        const worker = assignee ? getIdentity(this.hq.store, assignee) : undefined;
        // A Codex task (engine below) gets a fresh task worker: a standing one has its own Claude session.
        if (assignee && s(a.engine)?.trim() === 'codex') {
          throw new IngestError(400, 'open_team: a Codex task gets a fresh task worker, not an assignee',
            `משימה ל-Codex נפתחת לעובד משימה חדש, בלי \`assignee\`: לעובד קבוע יש סשן של Claude משלו`);
        }
        if (assignee && (!worker || !worker.active)) {
          throw new IngestError(400, `open_team: unknown assignee ${assignee}`, `אין עובד קבוע בשם \`${assignee}\` (ה-assignee הוא identity מ-org.yaml, למשל \`ido\`)`);
        }
        if (worker && !isStandingWorker(worker, this.hq.cfg.managerId)) {
          throw new IngestError(400, `open_team: ${assignee} is not a standing worker (lead, resident, manager or task worker)`,
            `\`${assignee}\` הוא לא עובד קבוע בצוות (ראש צוות, ${this.hq.cfg.managerId} ועובד משימה לא מקבלים משימה כ-assignee). בלי assignee נפתח עובד זמני`);
        }
        // A standing worker of a company-level permanent team (design's tom: no project) works on any project's
        // app: the task is the opener's project (or the one named), and the worktree is in that project's checkout.
        const companyWide = worker?.team_kind === 'permanent' && !worker.project;
        const project = s(a.project) ?? (worker?.project ?? own ?? undefined);
        if (worker && !companyWide && (worker.project ?? undefined) !== project) {
          throw new IngestError(400, `open_team: ${assignee} is not in project ${project ?? '(none)'}`,
            `\`${assignee}\` לא שייך לפרויקט \`${project ?? '(בלי פרויקט)'}\`${worker.project ? ` אלא ל-\`${worker.project}\`` : ''}`);
        }
        // 4xx, not a thrown 500: the WAL retries 5xx at its head forever and would hold back every later op.
        if (project != null && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(project)
          || (!existsSync(join(this.hq.cfg.companyDir, 'projects', `${project}.md`)) && !db.prepare('SELECT 1 FROM identities WHERE project = ?').get(project)))) {
          throw new IngestError(400, `open_team: unknown project ${project}`, `אין פרויקט בשם \`${project}\` (אין לו אמנה ב-company/projects/)`);
        }
        if (project != null && noWorkers(readCharter(this.hq.cfg.companyDir, project))) {
          throw new IngestError(400, `open_team: project ${project} is dormant or its charter is invalid; it gets workers only after it moves to the company`,
            `הפרויקט \`${project}\` רדום או שהאמנה שלו לא תקינה. הוא מקבל עובדים רק אחרי שהוא עובר לחברה (\`status: active\` באמנה)`);
        }
        const domain = s(a.domain)?.trim() || undefined;
        if (domain) {
          const files = this.hq.memoryFiles;
          const have = project != null ? domainsOf(files.repoDir, project) : [];
          const known = project != null && isDomain(domain)
            && (have.includes(domain) || files.pending().some((o) => o.file === domainFile(project, domain)));
          if (!known) {
            throw new IngestError(400, `open_team: no page for domain "${domain}" in project ${project ?? '(none)'}. `
              + `Pages there: ${have.join(', ') || 'none'}. Open the task without domain, or first write the page with remember (file: memory/projects/<project>/domains/<domain>.md)`);
          }
        }
        // engine: "codex" (task 836): this task's worker runs on Codex, only when the opener asks and the project's charter
        // allows it (`codex.tasks: on-request`). Claude stays the default; nothing moves to Codex by itself, and a Codex task
        // that can't run is refused here with the reason, never sent to Claude instead.
        const engine = s(a.engine)?.trim() || 'claude';
        if (engine !== 'claude' && engine !== 'codex') {
          throw new IngestError(400, `open_team: unknown engine ${engine}`, `ה-\`engine\` הוא \`claude\` (ברירת המחדל) או \`codex\``);
        }
        let codexModel: string | null = null;
        if (engine === 'codex') {
          const ch = project != null ? readCharter(this.hq.cfg.companyDir, project) : null;
          if (!ch || ch.codex.tasks !== 'on-request') {
            throw new IngestError(400, `open_team: Codex tasks are off in project ${project ?? '(none)'}`,
              `Codex לא דולק בפרויקט \`${project ?? '(בלי פרויקט)'}\`. מדליקים באמנה שלו, ב-PR: \`codex: { tasks: on-request }\`. בלי \`engine\` המשימה רצה על Claude`);
          }
          const why = this.hq.codexQuota.blocked();
          if (why) {
            throw new IngestError(409, 'open_team: Codex quota', `המשימה לא נפתחה: ${why}. היא לא עוברת ל-Claude לבד. אם לפתוח אותה על Claude, \`open_team\` שוב בלי \`engine\``);
          }
          codexModel = s(a.model)?.trim() || ch.codex.model;
        }
        const mode = s(a.permission_mode)?.trim() || undefined;
        if (mode && !PERMISSION_MODES.includes(mode)) {
          throw new IngestError(400, `open_team: unknown permission_mode ${mode}`, 'ה-`permission_mode` הוא `bypassPermissions` או `auto`');
        }
        if (mode && (assignee || engine === 'codex')) {
          throw new IngestError(400, 'open_team: permission_mode is only for a fresh Claude task worker',
            'מצב הרשאות בוחרים רק לעובד משימה חדש של Claude, בלי `assignee` ובלי `engine: codex`');
        }
        const old = mode === 'auto' ? autoModeRefusal(this.hq.cfg) : null;
        if (old) {
          throw new IngestError(409, `open_team: auto permission mode needs Claude Code ${old.min} or later; this server runs ${old.version}`,
            `מצב \`auto\` דורש Claude Code ${old.min} ומעלה, ובשרת רצה ${old.version}. אפשר לפתוח את המשימה בלי \`permission_mode\``);
        }
        // Same ticket while its task is still open → that task. A finished one is not reopened silently.
        const base = s(a.ref) ?? `team:${e.id}`;
        const open = db.prepare(`SELECT ref FROM tasks WHERE (ref = ? OR ref LIKE ? ESCAPE '\\') AND state != 'done' ORDER BY id DESC LIMIT 1`)
          .get(base, `${base.replace(/[\\%_]/g, (c) => `\\${c}`)} · %`) as { ref: string } | undefined;
        const taken = !open && db.prepare('SELECT 1 FROM tasks WHERE ref = ?').get(base);
        const ref = open?.ref ?? (taken ? `${base} · ${e.id}` : base);
        // priority: explicit 0..3 wins; else p0/p1 at the start of the title; else the scheduler's default.
        if (a.priority != null && (!Number.isInteger(a.priority) || (a.priority as number) < 0 || (a.priority as number) > 3)) {
          throw new IngestError(400, 'open_team: priority must be an integer 0..3', 'ה-`priority` חייב להיות מספר שלם בין 0 ל-3');
        }
        const priority = a.priority != null ? (a.priority as number) : titlePriority(need('name'));
        const needs = needsToLabels(a.needs, a.local === true);
        if (!needs) {
          throw new IngestError(400, 'open_team: needs must be emulator, browser or main-server',
            'ב-`needs` מותר רק `emulator`, `browser` או `main-server`. קוד, בדיקות, docker, kubectl ופריסה ל-dev יש בשני השרתים, ולכן אין צורך לסמן אותם');
        }
        const task = this.hq.scheduler.addTask({
          title: need('name'), body: need('purpose'), project, ref, priority, labels: [`opened-by:${e.identity}`, ...(s(a.repo) ? [`repo:${s(a.repo)}`] : []),
            // What a node lacks (nodes.ts NEED_LABELS): only a node that has it, or here. Default: wherever there is room.
            // `remote` (before 22/10) is ignored, and `local: true` (before 08/11) is read as main-server.
            ...needs,
            ...(domain ? [`${DOMAIN_LABEL}${domain}`] : []),
            ...(engine === 'codex' ? [CODEX_LABEL, ...(codexModel ? [`${CODEX_MODEL_LABEL}${codexModel}`] : [])] : [])],
          permission_mode: mode as PermissionMode | undefined, identity: worker?.id, for_owner: a.for_owner === true,
          // A proposal waits for him: it starts only when he presses "התחלה" in the tasks tab (POST /api/tasks/:id/start).
          ...(a.proposal === true ? { state: 'proposal' } : {}),
        });
        // What the task changes for him, in his words: the task page shows it instead of the brief, which is for the worker.
        const about = taskSummary(a.about);
        if (about && !this.hq.store.getMeta(`task-about:${task.id}`)) this.hq.store.setMeta(`task-about:${task.id}`, about);
        // A missing source or a missing end is only a warning for now, not a rejection.
        const warning = [recordSource(this.hq.store, task.id, a), recordChecks(this.hq.store, task.id, a)].filter(Boolean).join(' ');
        return { ok: true, id: e.id, ref: `task-${task.id}`, result: { task: task.id, state: task.state, ...(warning ? { warning } : {}) } };
      }
      case 'suspend_team': {
        const { scheduler } = this.hq;
        const find = (k: 'team' | 'for'): TaskRow => {
          const { task: t, ambiguous } = scheduler.findTeam(need(k));
          if (ambiguous) {
            const ids = ambiguous.map((x) => `t${x.id}`).join(', ');
            throw new IngestError(409, `suspend_team: ${s(a[k])} matches more than one open task (${ids})`, `"${s(a[k])}" מתאים לכמה משימות פתוחות (${ids}). כתבו את המזהה`);
          }
          if (!t || t.state === 'done' || t.state === 'closed') throw new IngestError(404, `suspend_team: no open task ${s(a[k])}`, `אין משימה פתוחה "${s(a[k])}"`);
          return t;
        };
        const t = find('team');
        const r = a.resume === true ? scheduler.suspensions.resume(t, e.identity) : scheduler.suspensions.suspend(t, find('for'), e.identity, s(a.reason));
        if (!r.ok) throw new IngestError(r.status, `suspend_team: ${r.why}`, r.he);
        return { ok: true, id: e.id, ref: `task-${t.id}`, result: { task: t.id, state: r.state, ...(r.state === 'suspending' ? { grace_ms: this.hq.cfg.timers.handoffGraceMs } : {}) } };
      }
      case 'close_team': {
        // Closing = completing the task: its shift stops (task_done), the worktree is preserved and removed, and
        // nothing wakes it again. A team that isn't found or isn't the caller's to close is a 4xx with the reason.
        const team = need('team');
        const reason = s(a.reason);
        const reject = (status: number, why: string, he: string): never => { throw new IngestError(status, why, he); };
        const { task: t, ambiguous } = this.hq.scheduler.findTeam(team);
        if (ambiguous) {
          const ids = ambiguous.map((x) => `t${x.id}`).join(', ');
          reject(409, `close_team: ${team} matches more than one open task (${ids})`, `הצוות "${team}" לא נסגר: השם מתאים לכמה משימות פתוחות (${ids}). סגור שוב עם המזהה.`);
        }
        if (!t) reject(404, `close_team: no team ${team}`, `הצוות "${team}" לא נסגר: אין משימה כזו. אפשר לסגור לפי מזהה (t22), לפי ה-identity של העובד (lumo-t22) או לפי השם שלו.`);
        if (!this.hq.scheduler.canCloseTeam(t!, e.identity)) {
          reject(403, `close_team: ${e.identity} may not close task ${t!.id}`, `הצוות "${team}" (t${t!.id}) לא נסגר: רק העובד שהמשימה שלו, מי שפתח אותו, המנהל שלו, המנהל של העובד (או ראש הפרויקט, כשאין מי שפתח או כשהמשימה כבר סגורה) או ${this.hq.cfg.managerId} יכולים לסגור.`);
        }
        // task-1676: its own worker closing the task it is on closes it like `status` done: after its turn, and not while
        // he waits for its answer or its GO (finishByWorker tells it why, with no force). One that never started is not
        // its to cancel: whoever opened it would not hear it was dropped.
        if (t!.identity === e.identity && t!.state !== 'done' && t!.started_at == null) {
          reject(403, `close_team: ${e.identity} may not cancel task ${t!.id}, assigned to it and not started`,
            `הצוות "${team}" (t${t!.id}) לא נסגר: המשימה עוד לא התחילה, ומי שפתח אותה לא ידע שבוטלה. אם עבדת עליה בסשן הזה, קודם \`status\` עם \`task: "${t!.id}"\` ואז סגירה. אם היא לא נחוצה, כותבים למי שפתח אותה.`);
        }
        if (t!.identity === e.identity && t!.state !== 'done') {
          if (taskSummary(a.summary)) this.hq.store.db.prepare('UPDATE tasks SET summary = ? WHERE id = ?').run(taskSummary(a.summary), t!.id);
          this.hq.store.bg(this.hq.scheduler.finishByWorker(t!.id, e.identity, e.id, () => {
            this.hq.awaiting.mark(t!.id, a, e.identity); this.hq.estimates.close(e.identity, { all: true });
          }, doneAt(e.ts, this.hq.store.now())), 'task.complete');
          return { ok: true, id: e.id, ref: `task-${t!.id}`, result: { task: t!.id, state: 'closing' } };
        }
        // He is still waiting for an answer from the worker (#118): a warning the closer may override with force.
        const left = t!.state !== 'done' && t!.identity && a.force !== true ? mailbox.unanswered(t!.identity, t!.started_at ?? t!.created_at) : [];
        if (left.length) {
          reject(409, `close_team: the owner is waiting for an answer from ${t!.identity} (${left.map((m) => m.id).join(', ')})`,
            `הצוות "${team}" (t${t!.id}) לא נסגר: ${waitingLine(left, mailbox.names.owner.name)} מ-${mailbox.label(t!.identity!)}. `
            + `כדאי שהעובד יענה ${g(mailbox.names.owner, 'לו', 'לה')} קודם. אם בכל זאת לסגור, \`close_team\` שוב עם \`force: true\`.`);
        }
        // A GO of the worker's that he has not decided: closing would leave his answer without an owner (force: handed over).
        const gos = t!.state !== 'done' && t!.identity && a.force !== true ? mailbox.openGos(t!.identity, t!.started_at ?? t!.created_at) : [];
        if (gos.length) {
          reject(409, `close_team: ${t!.identity} has an open GO (inbox ${gos.map((x) => x!.id).join(', ')})`,
            `הצוות "${team}" (t${t!.id}) לא נסגר: בקשת ה-GO "${gos[0]!.headline ?? gos[0]!.title}" (inbox ${gos[0]!.id}) של ${mailbox.label(t!.identity!)} עדיין פתוחה. `
            + `חכה להחלטה. אם בכל זאת לסגור, \`close_team\` שוב עם \`force: true\`, והבקשה והתשובה עליה יעברו אליך.`);
        }
        // The closer's line wins over the worker's: it is the last word, written for him.
        if (taskSummary(a.summary)) this.hq.store.db.prepare('UPDATE tasks SET summary = ? WHERE id = ?').run(taskSummary(a.summary), t!.id);
        // Also on a task that is already done: the lead marks what it waits for after the fact (#108).
        this.hq.awaiting.mark(t!.id, a, e.identity);
        if (t!.state === 'done') return { ok: true, id: e.id, ref: `task-${t!.id}`, result: { task: t!.id, state: 'done', already: true } };
        const worker = t!.identity;
        // A standing worker writes its handoff first (its next task starts from it); closed by the sweep after the grace.
        if (this.hq.scheduler.closeWithHandoff(t!.id, e.identity, reason)) {
          return { ok: true, id: e.id, ref: `task-${t!.id}`, result: { task: t!.id, state: 'closing', handoff_grace_ms: this.hq.cfg.timers.handoffGraceMs } };
        }
        queueMicrotask(() => {
          // The reason reaches the worker before its shift stops (same host connection, written first).
          // A standing worker's task that never started: it is busy with another one, and that shift goes on.
          const waiting = t!.started_at == null && !!worker && isStandingWorker(getIdentity(this.hq.store, worker), this.hq.cfg.managerId);
          if (worker && reason) {
            try {
              mailbox.tell({ msg_id: `${e.id}-close`, from: e.identity, to: worker, kind: 'system', priority: waiting ? 'next' : 'now', ref: e.id,
                body: waiting ? `המשימה ${t!.ref ?? `#${t!.id}`} (${t!.title}) שחיכתה לך בתור בוטלה על ידי ${mailbox.label(e.identity)}: ${reason}`
                  : `הצוות נסגר על ידי ${mailbox.label(e.identity)}: ${reason}\nהמשמרת נעצרת עכשיו.` });
            } catch { /* best effort */ }
          }
          // Closed before it started: cancelled or handed over, not finished.
          this.hq.scheduler.markCancelled(t!.id);
          this.hq.store.bg(this.hq.scheduler.completeTask(t!.id), 'task.close');
        });
        return { ok: true, id: e.id, ref: `task-${t!.id}`, result: { task: t!.id, state: 'closing' } };
      }
      case 'compose_home': {
        if (!this.hq.home.mayCompose(e.identity)) {
          const c = this.hq.home.composer();
          throw new IngestError(403, `compose_home: ${e.identity} may not compose the home screen`,
            `רק ${c ? `${this.hq.mailbox.label(c)} (\`${c}\`) ו-` : ''}${this.hq.cfg.managerId} מרכיבים את ראש מסך השיחות`);
        }
        try {
          const r = this.hq.home.compose(a.blocks, e.identity, s(a.reason));
          return { ok: true, id: e.id, ref: `home-${r.version}`, result: { version: r.version, blocks: r.blocks.length } };
        } catch (err) {
          if (err instanceof HomeError) throw new IngestError(400, `compose_home: ${err.message}`, `המתכון לא נשמר: ${err.message}`);
          throw err;
        }
      }
      case 'remember': {
        // #115: `file` updates a memory file through hq (memory-files.ts), never by editing the main checkout.
        // Routed here and only here: a `registry` the client sent is never trusted.
        delete a.registry;
        let warning: string | null;
        try { checkReplaces(this.hq.store.db, a); warning = this.hq.decisions.check(e.identity, a); } catch (err) {
          if (err instanceof ReplaceError) throw new IngestError(400, err.message, err.he);
          throw err;
        }
        if (a.file === undefined) return { ok: true, id: e.id, result: { stored: true, ...(warning ? { warning } : {}) } };
        const file = memoryFilePath(a.file);
        if (!file) throw new IngestError(400, `remember: file must be memory/<path>.md, got ${String(a.file)}`,
          `\`file\` צריך להיות נתיב יחסי לקובץ \`.md\` תחת \`memory/\`, למשל \`memory/projects/lumo-bot/open-ron.md\``);
        if (a.mode !== undefined && !(FILE_MODES as readonly unknown[]).includes(a.mode)) {
          throw new IngestError(400, `remember: mode must be append or replace`, '`mode` הוא `append` או `replace`');
        }
        need('text');
        if (a.base_sha !== undefined && !(typeof a.base_sha === 'string' && /^[0-9a-f]{7,40}$/i.test(a.base_sha))) {
          throw new IngestError(400, 'remember: base_sha must be a hex sha', '`base_sha` הוא ה-sha שחזר ב-`recall` עם הנתיב (40 תווים הקסדצימליים)');
        }
        const text = String(a.text);
        if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
          throw new IngestError(400, `remember: text is over ${MAX_TEXT_BYTES} bytes`, `הטקסט גדול מ-${MAX_TEXT_BYTES / 1024}KB`);
        }
        const secret = secretIn(text);
        if (secret) {
          throw new IngestError(400, `remember: text looks like a secret (${secret})`,
            `בטקסט יש משהו שנראה כמו סוד (${secret}). סודות לא נכנסים לקבצי זיכרון: כותבים איפה הסוד שמור, לא את הסוד עצמו`);
        }
        a.file = file;
        // A domain page goes into other workers' prompts before review, so only those who work in its project write to it.
        const pageOf = domainFileProject(file);
        if (pageOf && !this.worksIn(e.identity, pageOf)) {
          throw new IngestError(403, `remember: ${file} is a domain page of project ${pageOf}, and ${e.identity} does not work there. Send it with tell to that project's lead`);
        }
        const registry = this.hq.memoryFiles.registry;
        if (registry.isRegistry(file)) {
          const why = registry.refuse(e.identity, file);
          if (why) throw new IngestError(403, `remember: ${file} is not a registry ${e.identity} may write`, why);
          // Straight to main, through the one queue, right after this op is stored (same transaction, then a microtask).
          a.registry = true;
          queueMicrotask(() => this.hq.store.bg(registry.kick(), 'memory.registry'));
          return { ok: true, id: e.id, result: { stored: true, file, commit: 'queued' } };
        }
        return { ok: true, id: e.id, result: { stored: true, file, pr: 'pending' } };
      }
      case 'handoff': {
        const why = a.new_conversation === true ? this.hq.freshConversation.onHandoff(e.identity) : null;
        if (why) this.note(e, 'fresh-refused', why, 'next');
        return { ok: true, id: e.id, result: { stored: true } };
      }
      default:
        // remember / status: stored durably now (ops table),
        // consumed by memory consolidation, prime.json (handoff) and the board.
        return { ok: true, id: e.id, result: { stored: true } };
    }
  }

  /**
   * The `eta_*` fields of a tell or status (estimates.ts). `eta_done` and status done close the worker's open estimate with the real
   * time; eta_min|eta_at + eta_kind (+ eta_what) record a new one. The op itself is never rejected for them: a bad
   * estimate comes back as a note (op-notes.ts).
   */
  private estimate(e: WalEntry, a: Record<string, unknown>, fallbackWhat: string | null, taskDone: boolean): Record<string, unknown> | undefined {
    const { estimates, mailbox, store } = this.hq;
    const say = (suffix: string, body: string) => mailbox.tell({ msg_id: `${e.id}-${suffix}`, from: 'hq', to: e.identity, kind: 'system', priority: 'next', ref: e.id, body });
    const out: Record<string, unknown> = {};
    const what = typeof a.eta_what === 'string' ? a.eta_what.split('\n').map((x) => x.trim()).find(Boolean) : undefined;
    // status done closes them when the task really closes (finishByWorker, after the owner's questions are answered), not here.
    if (a.eta_done === true) {
      const closed = estimates.close(e.identity, { what });
      if (closed.length) out.closed = closed.map((x) => estimates.view(x));
    }
    if (taskDone) return out.closed ? out : undefined; // no new estimate with done
    // eta_done with eta_what and no time names the one it closes, it is not a new estimate (inbal-9, 09/11).
    if (a.eta_done === true && a.eta_min == null && a.eta_at == null) return out.closed ? out : undefined;
    let eta;
    const now = store.now();
    const tz = this.hq.timeZone();
    try { eta = parseEta(a, now, tz, fallbackWhat); }
    catch (err) {
      if (!(err instanceof EstimateError)) throw err;
      this.note(e, 'estimate-rejected', err.he, 'next', e.id);
      return { error: err.message };
    }
    if (eta) {
      const t = store.db.prepare(`SELECT id, project FROM tasks WHERE identity = ? AND state IN ('running','resting') ORDER BY updated_at DESC LIMIT 1`)
        .get(e.identity) as { id: number; project: string | null } | undefined;
      const own = (store.db.prepare('SELECT project FROM identities WHERE id = ?').get(e.identity) as { project: string | null } | undefined)?.project;
      const r = estimates.register({ identity: e.identity, shift: e.shift ?? null, task: t?.id ?? null, project: t?.project ?? own ?? null,
        messageId: e.op === 'tell' ? e.id : null, ...eta });
      out.id = r.estimate.id; out.updated = r.updated;
      const long = longEtaWarning(a, eta, now, tz);
      if (long) { say('estimate-long', long); out.warning = long; }
    }
    return Object.keys(out).length ? out : undefined;
  }

  /**
   * `wake_at` + `wake_reason` of a status (wakes.ts): hq wakes the worker then, whatever happened to its session meanwhile.
   * `wake_cancel` drops the ones it set. Like the estimate, a bad one does not reject the op: the reason comes back as a note.
   */
  private wake(e: WalEntry, a: Record<string, unknown>): Record<string, unknown> | undefined {
    const { wakes, store } = this.hq;
    const out: Record<string, unknown> = {};
    if (a.wake_cancel === true) out.cancelled = wakes.cancel(e.identity);
    if (a.wake_at == null || a.wake_at === '') return Object.keys(out).length ? out : undefined;
    const tz = this.hq.timeZone();
    const at = parseWhen(a.wake_at, store.now(), tz);
    const reason = s(a.wake_reason)?.split('\n').map((x) => x.trim()).find(Boolean) ?? s(a.note)?.split('\n').map((x) => x.trim()).find(Boolean);
    if (at == null || !reason) {
      const he = at == null ? '`wake_at` צריך להיות שעה עתידית בשבועיים הקרובים (HH:MM, או תאריך ושעה מלאים).' : 'חסר `wake_reason`: למה להעיר, בשורה אחת.';
      this.note(e, 'wake-rejected', `ההשכמה לא נקבעה: ${he}`, 'next', e.id);
      return { ...out, error: he };
    }
    const w = wakes.set(e.identity, at, reason, e.id);
    return { ...out, id: w.id, at: w.at, local: `${hhmm(w.at, tz)} (${tz})`, task: w.task };
  }

  /**
   * A tool call that still waits (`listening`) gets the reason as its result. With nobody waiting the WAL drops a 4xx
   * without retrying, so the sender gets it in its mailbox, or it would vanish (#69). The board gets an event.
   * Idempotent on the op id: a resend of the same rejected op does not repeat the message.
   */
  private refused = new Set<string>();
  private rejected(e: WalEntry, err: IngestError): void {
    const msgId = `${e.id}-rejected`;
    try {
      if (this.hq.mailbox.get(msgId)) return;
      const body = `\`${e.op}\` נדחה ב-hq: ${err.he ?? err.message}`;
      // A shift from before `listening` got the rejection of its open_team as the tool result too: no need to interrupt.
      if (!e.listening) this.hq.mailbox.tell({ msg_id: msgId, from: 'hq', to: e.identity, kind: 'system', priority: e.op === 'open_team' ? 'next' : 'now', ref: e.id, body });
      // One event for an op whose caller gave up on the reply and that came again.
      if (!this.refused.delete(e.id)) this.hq.store.emit('op.rejected', e.identity, { id: e.id, shift: e.shift ?? null, op: e.op, status: err.status, error: err.message, reason: body });
      if (e.listening) { if (this.refused.size > 1000) this.refused.clear(); this.refused.add(e.id); }
    } catch (x) {
      this.hq.store.emit('loop.error', null, { loop: 'op.rejected', error: x instanceof Error ? x.message : String(x) });
    }
  }

  /**
   * status done waits for the worker's turn in memory (#118): one that an hq restart cut off is finished now. A task
   * still running whose worker's latest status since it started is done, and that was not already sent back.
   */
  resumePendingDone(): number {
    const rows = this.hq.store.db.prepare(`SELECT t.id AS task, t.identity, o.id, o.args, o.ts, o.received_at FROM tasks t JOIN ops o ON o.identity = t.identity
      AND o.op = 'status' AND o.received_at >= COALESCE(t.started_at, t.created_at)
      WHERE t.state IN ('running','resting') AND t.identity IS NOT NULL
        AND o.received_at = (SELECT MAX(received_at) FROM ops x WHERE x.identity = t.identity AND x.op = 'status')`).all() as
      { task: number; identity: string; id: string; args: string; ts: string | null; received_at: number }[];
    let n = 0;
    for (const r of rows) {
      const a = JSON.parse(r.args) as Record<string, unknown>;
      // Already told why it stays open (he waits, its GO, mail after its done, what is not proven): it is acting on that, and says done again.
      if (!isDone(a) || ['waiting', 'go-open', 'mail-after', 'unproven'].some((x) => wasTold(this.hq.store, this.hq.mailbox, r.id, x))) continue;
      recordClaim(this.hq.store, r.task, r.id, a);
      this.hq.decisions.fromStatus(r.task, r.identity, r.id, a.decisions, !!s(a.stopped)?.trim());
      this.hq.store.bg(this.hq.scheduler.finishByWorker(r.task, r.identity, r.id, () => this.hq.awaiting.mark(r.task, a, r.identity), doneAt(r.ts, r.received_at)), 'task.complete');
      n++;
    }
    return n;
  }

  /** open_ticket runs after its ack is stored; tickets acked before a crash but never opened are opened now. */
  async drainPendingTickets(): Promise<number> {
    const rows = this.hq.store.db.prepare(`SELECT * FROM ops o WHERE op = 'open_ticket' AND NOT EXISTS
      (SELECT 1 FROM messages m WHERE m.id IN (o.id || '-ticket', o.id || '-ticket-failed'))`).all() as
      { id: string; identity: string; shift: string | null; session_id: string | null; args: string; ts: string | null }[];
    for (const r of rows) {
      await this.openTicket({ id: r.id, v: 1, ts: r.ts ?? '', identity: r.identity, shift: r.shift ?? '', sessionId: r.session_id, op: 'open_ticket', args: {} },
        JSON.parse(r.args) as Record<string, unknown>);
    }
    return rows.length;
  }

  private inflightTickets = new Set<string>();

  private async openTicket(e: WalEntry, a: Record<string, unknown>): Promise<void> {
    if (this.inflightTickets.has(e.id)) return;
    this.inflightTickets.add(e.id);
    try { await this.openTicketOnce(e, a); } finally { this.inflightTickets.delete(e.id); }
  }

  private async openTicketOnce(e: WalEntry, a: Record<string, unknown>): Promise<void> {
    const repo = String(a.repo), title = String(a.title);
    try {
      const url = await this.ticketer(repo, title, String(a.body ?? ''), strList(a.labels));
      this.hq.mailbox.tell({ msg_id: `${e.id}-ticket`, from: 'hq', to: e.identity, kind: 'system', ref: e.id, body: `נפתח טיקט: ${url}` });
    } catch (err) {
      this.hq.mailbox.tell({ msg_id: `${e.id}-ticket-failed`, from: 'hq', to: e.identity, kind: 'system', ref: e.id, priority: 'now',
        body: `פתיחת הטיקט "${title}" ב-${repo} נכשלה: ${(err as Error).message}` });
    }
  }

  /** Phase 1 recall: term match over memory/ in the company repo + stored remember/handoff ops. */
  async recall(raw: unknown): Promise<RecallResponse> {
    const r = raw as Partial<RecallRequest>;
    if (!r || !s(r.query)) throw new IngestError(400, 'query is required');
    const { queries, note } = wireQueries(r.query, r.queries);
    const limit = Math.min(50, Math.max(1, Number(r.limit ?? 8)));
    const now = this.hq.store.now();
    const items = await this.recaller.search({ queries, limit, scope: r.scope ?? '', now });
    return { items, ...(note ? { note } : {}) };
  }

  /**
   * recall, and when a query is a memory file path (`memory/…/open-ron.md`), that file first, whole, as it will be
   * once the updates waiting for the memory PR land (#115): what a worker reads before `remember` with `mode: replace`.
   */
  async recallWithFiles(raw: unknown): Promise<RecallResponse> {
    const res = await this.recall(raw);
    const r = raw as Partial<RecallRequest>;
    const file = [r.query, ...strList(r.queries)].map(memoryFilePath).find((f): f is string => !!f);
    if (!file) return res;
    const text = await this.hq.memoryFiles.current(file);
    // A registry also returns its base_sha, for a replace (memory-registry.ts); a file that does not exist yet has none.
    const sha = text != null && this.hq.memoryFiles.registry.isRegistry(file) ? { base_sha: blobSha(text) } : {};
    if (text == null) return res;
    return { ...res, items: [{ ref: file, scope: 'file', title: file, text, score: 100, ...sha }, ...res.items.filter((i) => i.ref !== file)] };
  }

  /** For prime.json: the top record's full body (bet 9) plus the next refs as an index. */
  primeRecall(identity: string, query: string): Promise<PrimeMemory> {
    const project = (this.hq.store.db.prepare('SELECT project FROM identities WHERE id = ?').get(identity) as { project: string | null } | undefined)?.project;
    return this.recaller.prime({ query, project: project ?? null, now: this.hq.store.now() });
  }

  /** B.9: browser-memory's browser_ask_user creates a handoff and waits on it here. */
  private async handoff(method: string, id: string | undefined, end: boolean, url: URL, readBody: () => Promise<unknown>,
    signal: AbortSignal): Promise<unknown> {
    const tab = this.hq.tab;
    if (!id && method === 'POST') {
      const b = (await readBody()) as Record<string, unknown>;
      const from = s(b.identity) ?? s(b.from) ?? null;
      if (from && !this.hq.identityExists(from) && from !== OWNER) throw new IngestError(400, `unknown identity ${from}`);
      return { ok: true, ...(await tab.create({ from, target: s(b.target), url: s(b.url), what: s(b.what), need: s(b.need),
        ttlMin: typeof b.ttl_min === 'number' ? b.ttl_min : undefined })) };
    }
    if (id && !end && method === 'GET') {
      const v = await tab.wait(id, Number(url.searchParams.get('wait') ?? 0), signal);
      if (!v) throw new IngestError(404, `no handoff ${id}`);
      return { ok: true, handoff: v };
    }
    if (id && end && method === 'POST') {
      const b = (await readBody()) as Record<string, unknown>;
      const state = s(b.state) ?? 'done';
      if (state !== 'done' && state !== 'cancelled') throw new IngestError(400, 'state must be done|cancelled');
      const v = tab.end(id, state, 'worker', s(b.final_url));
      if (!v) throw new IngestError(404, `no handoff ${id}`);
      return { ok: true, handoff: v };
    }
    throw new IngestError(405, 'method not allowed');
  }

  /** The browser gateway's report around a call (tab/tabs.ts). */
  browser(raw: unknown): { ok: true; lost?: true } {
    const b = (raw ?? {}) as Record<string, unknown>;
    const op = b.op;
    if ((op !== 'begin' && op !== 'end' && op !== 'bye') || typeof b.session !== 'string' || !Number.isInteger(b.pid)) {
      throw new IngestError(400, 'browser: op (begin|end|bye), session and pid are required');
    }
    return this.hq.browserTabs.activity({ op, session: b.session, pid: b.pid as number, identity: s(b.identity) ?? null, shift: s(b.shift) ?? null, target: s(b.target) ?? null });
  }

  /** Before a worker's tell is written (mcp-company): would it only bounce? {refused, reason} for the tool to return now. */
  reach(raw: unknown): { refused: boolean; reason?: string } {
    const b = (raw ?? {}) as { identity?: unknown; to?: unknown; ref?: unknown };
    if (typeof b.identity !== 'string' || typeof b.to !== 'string') throw new IngestError(400, 'reach: identity and to are required');
    const reason = this.hq.mailbox.refusal(b.identity, b.to, s(b.ref));
    return reason ? { refused: true, reason } : { refused: false };
  }

  async receive(raw: unknown): Promise<OpAck> {
    const e = raw as WalEntry;
    let ack: OpAck;
    try { ack = await this.receiveFiles(raw); } catch (err) {
      // A file op joins the attempt before it (`receiving`), and that one may have been listening while this one is not.
      if (!e?.listening && err instanceof IngestError && err.status < 500 && s(e?.id) && s(e?.identity) && this.hq.identityExists(e.identity)) this.rejected(e, err);
      throw err;
    }
    if (!e.listening) {
      if (e.op === 'remember') this.hq.memoryFiles.registry.stopWaiting(ack.id);
      tellNotes(this.hq.mailbox, e, ack);
    }
    else if (e.op === 'remember' && !ack.notes && (ack.result as { commit?: string } | undefined)?.commit === 'queued') {
      const note = await this.hq.memoryFiles.registry.refusedInTime(ack.id, this.lookMs);
      if (note) {
        ack = { ...ack, notes: [note] };
        this.hq.store.db.prepare('UPDATE ops SET ack = ? WHERE id = ?').run(JSON.stringify(ack), ack.id);
      }
    }
    if ((raw as WalEntry).op !== 'show') return ack;
    const result = ack.result as ShowResult;
    const warnings = await this.hq.artifacts.finish(result.id, result.version);
    const complete = { ...ack, result: { ...result, warnings } };
    this.hq.store.db.prepare('UPDATE ops SET ack = ? WHERE id = ?').run(JSON.stringify(complete), ack.id);
    return complete;
  }

  /** A deploy report from hq.sock: the same record and clearing as POST /api/deploys. */
  private deploys(body: unknown): { deploy: { id: number; cleared: number[] } } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new IngestError(400, 'body must be an object');
    let report;
    try { report = deployReportOf(body as Record<string, unknown>); } catch (e) { throw e instanceof DeployReportError ? new IngestError(400, e.message) : e; }
    const deploy = this.hq.awaiting.deployed(report);
    this.hq.store.bg(this.hq.live.refresh(report.project), 'live.refresh');
    return { deploy };
  }

  /** Route a request; returns false if the path is not ours. */
  async handle(req: IncomingMessage, res: ServerResponse, readBody: () => Promise<unknown>): Promise<boolean> {
    const url = requestUrl(req);
    if (!url) return false;
    const path = url.pathname;
    const handoff = /^\/v1\/handoffs(?:\/(h-[0-9a-f]+)(\/end)?)?$/.exec(path);
    if (!handoff && (req.method !== 'POST' || (path !== '/v1/ops' && path !== '/v1/recall' && path !== '/v1/access' && path !== '/v1/resources' && path !== '/v1/lease' && path !== '/v1/reach' && path !== '/v1/browser' && path !== '/v1/deploys'))) return false;
    let status = 200, out: unknown;
    try {
      if (handoff) {
        // A long-poll whose caller went away (tool call cancelled, gateway died) stops being a waiter.
        const gone = new AbortController();
        res.on('close', () => { if (!res.writableEnded) gone.abort(); });
        out = await this.handoff(req.method ?? 'GET', handoff[1], !!handoff[2], url, readBody, gone.signal);
      }
      else {
        const body = await readBody();
        out = path === '/v1/ops' ? await this.receive(body) : path === '/v1/deploys' ? this.deploys(body) : path === '/v1/browser' ? this.browser(body) : path === '/v1/reach' ? this.reach(body) : path === '/v1/resources' ? { text: this.hq.resources.text() } : path === '/v1/access' ? await this.hq.access.request(body) : path === '/v1/lease' ? await this.hq.leases.request(body) : await this.recallWithFiles(body);
      }
    } catch (e) {
      status = e instanceof IngestError || e instanceof HandoffError || e instanceof AccessError || e instanceof LeaseError ? e.status : (e as { status?: number }).status ?? 500;
      out = { ok: false, error: (e as Error).message, ...(e instanceof IngestError && e.he ? { reason: e.he } : {}),
        ...(e instanceof HandoffError && e.busy ? { busy: e.busy } : {}) };
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(out));
    return true;
  }
}

export function readJson(req: IncomingMessage, limit = 1 << 20): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new IngestError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new IngestError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

/** The local ingest socket: `<state>/hq.sock`, mode 0600. begin: hq's LoopWatch, so a stall names the hook or tool
 *  call that ran in it (task 2309: the workers' calls were not in `ran`). */
export async function startIngestSocket(ingest: Ingest, path: string, begin?: (what: string) => () => void): Promise<Server> {
  if (existsSync(path)) rmSync(path, { force: true }); // stale socket from a previous run
  const srv = createServer(guarded(async (req, res) => {
    const done = begin?.(`ingest ${req.method} ${req.url?.split('?')[0]}`);
    try {
      if (!(await ingest.handle(req, res, () => readJson(req)))) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
      }
    } finally { done?.(); }
  }));
  await new Promise<void>((resolve, reject) => { srv.once('error', reject); srv.listen(path, () => resolve()); });
  chmodSync(path, 0o600);
  return srv;
}

/** A task's closing line (#53): one line, trimmed, at most 200 characters; empty = none. */
export function taskSummary(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const line = v.split('\n')[0]!.trim();
  return line ? line.slice(0, 200) : null;
}

/** The links of a GO: its report and PR. A bare PR number becomes a link in the worker's project repo, when it has one. */
const RISK_HE: Record<string, string> = { low: 'נמוך', medium: 'בינוני', high: 'גבוה' };

function requestGoLinks(a: Record<string, unknown>, repo: string | null): InboxLink[] {
  const https = (v: unknown) => (typeof v === 'string' && /^https:\/\/\S+$/.test(v.trim()) ? v.trim() : null);
  const report = https(a.report);
  const n = prNumber(a.pr);
  const pr = https(a.pr) ?? (n && repo ? `https://github.com/${repo}/pull/${n}` : null);
  return [...(report ? [{ kind: 'report' as const, url: report }] : []), ...(pr ? [{ kind: 'pr' as const, url: pr }] : [])];
}

export function goHeadline(action: string | undefined, what: string): string {
  const subject = what.split('\n').find((s) => s.trim())?.trim().slice(0, 140) ?? '';
  const hebrew = /[\u0590-\u05ff]/.test(subject);
  const verbs: Record<string, [string, string]> = { release: ['לשחרר', 'Release'], deploy: ['לשחרר', 'Release'], publish: ['לפרסם', 'Publish'], run: ['להריץ', 'Run'] };
  return `${(verbs[action ?? 'deploy'] ?? verbs.deploy)![hebrew ? 0 : 1]} ${subject}?`;
}

/**
 * When a worker said done: its tool call's time (the MCP stamps the op before hq reads it from the WAL), never after hq
 * read it. The earlier of the two, so a clock that runs ahead on its machine only costs it one more turn.
 */
function doneAt(ts: string | null | undefined, received: number): number {
  const at = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(at) ? Math.min(at, received) : received;
}
