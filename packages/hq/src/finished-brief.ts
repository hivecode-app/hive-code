// What a finished task worker answers from once its prompt cache expired (shifts.ts `chat`): its task, its handoff, its last
// report and what it said with the owner. A worker that left no handoff gets what hq has on record instead, marked as that,
// and nothing is written for it. The transcripts stay out of the conversation: they become a log it searches.
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { OWNER } from '@company/shared';
import type { Store } from './store.ts';

const TASK_CHARS = 6000, HANDOFF_CHARS = 10_000, REPORT_CHARS = 3000, MESSAGE_CHARS = 1000, MESSAGES = 12, LAST_TEXTS = 8, STEPS_AFTER = 5;
const LOG_LINE = 1000, LOG_ENTRY = 6000;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… [cut, ${s.length - n} more characters]` : s);
const when = (ts: number) => `${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
/** Quoted, so that a heading or an instruction inside it does not read as one of the brief's own. */
const quote = (s: string) => s.trim().split('\n').map((l) => `> ${l}`).join('\n');

export function handoffYaml(a: Record<string, unknown>): string {
  // `new_conversation` started this very conversation: not an instruction to it.
  return Object.entries(a).filter(([k, v]) => k !== 'new_conversation' && v != null && v !== '' && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => Array.isArray(v) ? `${k}:\n${v.map((x) => `  - ${String(x)}`).join('\n')}` : `${k}: ${String(v)}`).join('\n');
}

/** When a task ended. updated_at moves with a label or what it waits for; the type list is the index's (events_task_activity). */
export function closedAt(store: Store, task: { id: number; updated_at: number }): number {
  return (store.db.prepare(`SELECT ${closedTs('?')}`).pluck().get(task.id) as number | null) ?? task.updated_at;
}
/** When a task was last closed, as SQL (null = no event says): `id` is the task's id there. By
 *  events_task_activity, which a bare column would rule out (its affinity): `+t.id`, or a bound `?`. */
export const closedTs = (id: string) => `(SELECT ts FROM events WHERE type IN ('task.new','task.state','task.awaiting','task.labels','task.priority')
    AND json_extract(data, '$.id') = ${id} AND type = 'task.state' AND json_extract(data, '$.state') = 'done' ORDER BY seq DESC LIMIT 1)`;

interface Handoff { args: string; received_at: number }

/** A worker's last handoff, and whether it covers its work up to [until]: a few steps after it (a last check, a cleanup) do not count. */
export function lastHandoff(store: Store, identity: string, until: number): (Handoff & { covers: boolean }) | null {
  const h = store.db.prepare(`SELECT args, received_at FROM ops WHERE identity = ? AND op = 'handoff' ORDER BY received_at DESC, rowid DESC LIMIT 1`).get(identity) as Handoff | undefined;
  if (!h) return null;
  const after = store.db.prepare(`SELECT COUNT(*) FROM events WHERE identity = ? AND type = 'engine.tool_use' AND ts > ? AND ts <= ?
    AND json_extract(data, '$.ev.name') NOT LIKE 'mcp__company__%' AND json_extract(data, '$.ev.name') != 'ToolSearch'`).pluck().get(identity, h.received_at, until) as number;
  return { ...h, covers: after <= STEPS_AFTER };
}

export function finishedBrief(store: Store, identity: string, log: string | null): string {
  const db = store.db;
  const t = db.prepare(`SELECT id, ref, title, body, project, summary, pr, started_at, updated_at FROM tasks WHERE identity = ? ORDER BY id DESC LIMIT 1`).get(identity) as
    { id: number; ref: string | null; title: string; body: string | null; project: string | null; summary: string | null; pr: string | null; started_at: number | null; updated_at: number };
  const parts = [[`## The task (#${t.id})`, '', `- Title: ${t.title}`, ...(t.project ? [`- Project: ${t.project}`] : []), ...(t.ref ? [`- Ref: ${t.ref}`] : []), ...(t.pr ? [`- PR: ${t.pr}`] : []),
    ...(t.started_at ? [`- Started: ${when(t.started_at)}`] : []), ...(t.summary ? [`- The line the owner got when it closed: ${t.summary}`] : []),
    ...(t.body?.trim() ? ['', 'As it was given to you:', '', quote(cut(t.body, TASK_CHARS))] : [])].join('\n')];

  const end = closedAt(store, t);
  const handoff = lastHandoff(store, identity, end);
  if (handoff) {
    parts.push(`## Your handoff, written ${when(handoff.received_at)}\n\n${handoff.covers ? '' : 'You went on working after it, so it does not cover the end of the task.\n\n'}${
      quote(cut(handoffYaml(JSON.parse(handoff.args) as Record<string, unknown>), HANDOFF_CHARS))}`);
  }
  if (!handoff?.covers) {
    const texts = (db.prepare(`SELECT ts, json_extract(data, '$.ev.text') AS text FROM events WHERE identity = ? AND type = 'engine.text' AND ts <= ?
      AND json_extract(data, '$.ev.parentToolUseId') IS NULL AND trim(coalesce(json_extract(data, '$.ev.text'), '')) != '' ORDER BY seq DESC LIMIT ${LAST_TEXTS}`)
      .all(identity, end) as { ts: number; text: string }[]).reverse();
    parts.push([handoff ? '## After that handoff' : '## You left no handoff', '',
      'What follows is only what hq has on record, word for word. It is not a summary, and it is partial: for anything else, search the work log, or say that you do not know.',
      ...(texts.length ? ['', 'The last things you wrote while working:', '', ...texts.map((e) => `${when(e.ts)}\n${quote(cut(e.text, MESSAGE_CHARS))}\n`)] : [])].join('\n'));
  }

  const report = db.prepare(`SELECT to_identity, body, created_at FROM messages WHERE from_identity = ? AND to_identity NOT IN (?, 'hq') AND kind = 'tell' AND created_at <= ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(identity, OWNER, end) as { to_identity: string; body: string; created_at: number } | undefined;
  if (report) parts.push(`## Your last report, to \`${report.to_identity}\`, ${when(report.created_at)}\n\n${quote(cut(report.body, REPORT_CHARS))}`);

  const talk = db.prepare(`SELECT from_identity, body, created_at, dictated FROM messages WHERE ((from_identity = @o AND to_identity = @i) OR (from_identity = @i AND to_identity = @o))
    AND kind NOT IN ('system','note') AND state != 'queued' AND forwarded_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ${MESSAGES}`).all({ o: OWNER, i: identity }) as { from_identity: string; body: string; created_at: number; dictated: number }[];
  if (talk.length) {
    parts.push(`## Your conversation with the owner so far, the last messages\n\n${talk.reverse()
      .map((m) => `${m.from_identity === OWNER ? 'The owner' : 'You'}${m.dictated ? ' (dictated)' : ''}, ${when(m.created_at)}\n${quote(cut(m.body, MESSAGE_CHARS))}`).join('\n\n')}`);
  }

  parts.push(log ? `## The work log\n\n\`${log}\`: all you wrote and ran in this task, in order, with the results (long ones are cut). It is big. Each entry opens with \`### <time> · you | message | tool <name> | result\`.`
    : '## The work log\n\nThere is none: the transcript is gone. What is not above, you do not know.');
  return parts.join('\n\n');
}

interface Block { type?: string; text?: string; name?: string; input?: unknown; content?: unknown; is_error?: boolean }

const plain = (content: unknown): string => (typeof content === 'string' ? content
  : Array.isArray(content) ? (content as Block[]).map((b) => (b.type === 'text' ? b.text ?? '' : `[${b.type ?? 'block'}]`)).join('\n') : '');

/** The start and the end of a long entry, and no line longer than Read and Grep show whole. */
function entry(head: string, text: string): string {
  const body = text.length > LOG_ENTRY ? `${text.slice(0, LOG_ENTRY * 2 / 3)}\n[… ${text.length - LOG_ENTRY} characters cut …]\n${text.slice(-LOG_ENTRY / 3)}` : text;
  const lines = body.split('\n').flatMap((l) => (l.length > LOG_LINE ? l.match(new RegExp(`.{1,${LOG_LINE}}`, 'gu')) ?? [] : [l]));
  return `### ${head}\n${lines.join('\n')}\n\n`;
}

/** The transcripts of a worker's sessions as one readable file, oldest first. False = there is none. */
export async function writeWorkLog(transcripts: string[], out: string): Promise<boolean> {
  const files = transcripts.filter((f) => existsSync(f));
  if (!files.length) return false;
  const w = createWriteStream(out, { mode: 0o600 });
  const failed = once(w, 'error').then(([e]) => { throw e; });
  failed.catch(() => {});
  const put = async (s: string) => { if (!w.write(s)) await Promise.race([once(w, 'drain'), failed]); };
  for (const f of files) {
    for await (const line of createInterface({ input: createReadStream(f, 'utf8'), crlfDelay: Infinity })) {
      let o: { type?: string; timestamp?: string; isSidechain?: boolean; isMeta?: boolean; message?: { content?: unknown } };
      try { o = JSON.parse(line) as typeof o; } catch { continue; } // a torn last line
      if ((o.type !== 'assistant' && o.type !== 'user') || o.isSidechain || o.isMeta) continue;
      const at = (o.timestamp ?? '').slice(0, 16).replace('T', ' ');
      const content = o.message?.content;
      if (typeof content === 'string') { await put(entry(`${at} · ${o.type === 'user' ? 'message' : 'you'}`, content)); continue; }
      for (const b of Array.isArray(content) ? content as Block[] : []) {
        if (b.type === 'text' && b.text?.trim()) await put(entry(`${at} · ${o.type === 'user' ? 'message' : 'you'}`, b.text));
        else if (b.type === 'tool_use') {
          const i = (b.input ?? {}) as Record<string, unknown>;
          await put(entry(`${at} · tool ${b.name}`, Object.entries(i).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')));
        } else if (b.type === 'tool_result') await put(entry(`${at} · result${b.is_error ? ' (error)' : ''}`, plain(b.content)));
      }
    }
  }
  w.end();
  await Promise.race([once(w, 'finish'), failed]);
  return true;
}
