// A task that goes round in place goes to its team lead. Two signs, both told once:
//   falls   — its shift took the task and fell FALLS times in a row: hq does not start it again. The task leaves the queue
//             (needs-decision) and its messages wait, until the lead, its opener, the manager or the owner writes to the
//             worker. A start the worker never took is not a fall: the scheduler's startFailed has it.
//   repeats — the worker did the same action and got the same result REPEATS times in a row. Nothing is stopped.
// Replayed on 25–26/12/2026: 440 sessions with 13,054 tool calls held no two equal calls with an equal result in a row, and
// 90 task runs held 4 falls, each of another task. Both limits would have told nobody.
// The automation is `spin-watch` in org.yaml.
import { createHash } from 'node:crypto';
import { OWNER } from '@company/shared';
import type { EngineEvent } from '@company/shared';
import type { Hq } from './hq.ts';
import { openedBy } from './open-tasks.ts';
import { getIdentity, projectLead } from './org.ts';
import { safeCommand } from './proc.ts';
import type { TaskRow } from './scheduler.ts';
import type { ShiftRow } from './shifts.ts';

export const AUTOMATION = 'spin-watch';
export const FALLS = 3;
export const REPEATS = 4;
const PARKED = 'needs-decision';
const META = (task: number) => `spin_watch.falls.${task}`;

/** Ends that say nothing about the task: hq or a person ended the run, or the machine went down under every shift. An account or
 *  provider switch and a move between machines never get here (scheduler, onTaskShiftEnded). */
const NOT_A_FALL = new Set(['rotation', 'resurrect', 'owner_stop', 'manual', 'task', 'host_gone', 'brief_failed', 'launch_failed', 'stop_failed', 'suspended']);

const REASONS: Record<string, string> = {
  unresponsive: 'Claude הפסיק להגיב', stuck: 'המשמרת נתקעה באמצע turn', crash: 'התהליך קרס', exit: 'התהליך יצא לפני שהמשימה נסגרה',
  'crash: process gone': 'התהליך נעלם', 'crash: host unreachable': 'אין תשובה מהתהליך שמחזיק את המשמרת',
};

const WAIT_TOOLS = /^(TaskOutput|BashOutput|Monitor|ScheduleWakeup|McpTaskCheck|mcp__company__(reserve|release|resources)|mcp__browser__browser_(wait_for|ask_user))$/;
const WAIT_COMMANDS = [
  /(^|[;&|(\n]|\bdo\b)\s*(sleep|wait)\b|\bcompany-run\b/,
  /\bgh\s+(pr\s+(checks|view|status|list)|run\s+(watch|view|list)|api\s.*(check-runs|actions\/runs|\/status))/,
  /\b(npm|pnpm|yarn|bun|flutter|dart|go|cargo|make|deno|gradlew|gradle|xcodebuild)\s[^;&|]*\btest\b/,
  /\bnode\s[^;&|]*--test\b|\b(pytest|vitest|jest|playwright\s+test)\b/,
];

/** An action that is repeated on purpose: it waits for CI, tests, a reservation or background work. */
export function isWaiting(name: string, input: unknown): boolean {
  if (WAIT_TOOLS.test(name)) return true;
  const command = (input as { command?: unknown } | null)?.command;
  return name === 'Bash' && typeof command === 'string' && WAIT_COMMANDS.some((r) => r.test(command));
}

interface Call { name: string; input: unknown; what: string; key: string }
export interface Repeat extends Call { n: number }

/** Counts equal actions with an equal result in a row, in one shift's event stream. */
export class RepeatCounter {
  private calls = new Map<string, Call>();
  private last: { key: string; result: string; n: number } | null = null;

  reset(): void { this.last = null; }

  /** The run of repeats this event made longer, from REPEATS on. */
  add(ev: EngineEvent): Repeat | null {
    if (ev.kind === 'user_echo') this.last = null; // a new message is a new reason to look again
    else if (ev.kind === 'result') this.calls.clear();
    else if (ev.kind === 'tool_use') {
      const { description, ...input } = (ev.input ?? {}) as Record<string, unknown>;
      this.calls.set(ev.toolUseId, { name: ev.name, input, what: typeof description === 'string' ? description : '', key: `${ev.name} ${JSON.stringify(input)}` });
    } else if (ev.kind === 'tool_result') {
      const call = this.calls.get(ev.toolUseId);
      this.calls.delete(ev.toolUseId);
      // An image has an empty preview: whether two are equal is not known.
      if (!call || isWaiting(call.name, call.input) || (!ev.preview && call.name !== 'Bash')) { this.last = null; return null; }
      const result = `${ev.isError} ${ev.preview}`;
      this.last = this.last?.key === call.key && this.last.result === result ? { ...this.last, n: this.last.n + 1 } : { key: call.key, result, n: 1 };
      if (this.last.n >= REPEATS) return { ...call, n: this.last.n };
    }
    return null;
  }
}

interface Falls { n: number; parked?: boolean }

export class SpinWatch {
  private hq: Hq;
  private counters = new Map<string, RepeatCounter>();
  constructor(hq: Hq) {
    this.hq = hq;
    hq.scheduler.onTaskRunEnded = (t, reason, next, row) => this.runEnded(t, reason, next, row);
    // A standing worker that is on another task meanwhile hears its messages; so does one asked for a handoff by close_team.
    hq.scheduler.parked = (identity) => {
      const t = this.parkedTask(identity);
      return !!t && !t.labels.includes('"closing-at:') && !hq.store.db.prepare(`SELECT 1 FROM tasks WHERE identity = ? AND state IN ('running','resting') LIMIT 1`).get(identity);
    };
    hq.shifts.on('ended', (row) => this.counters.delete(row.id));
    hq.store.onEvent((e) => {
      if (e.type === 'message.new') this.onMessage(e.data as { from_identity: string; to_identity: string; kind: string; fyi: number });
      else if (e.type === 'task.state') {
        const d = e.data as { id: number; state: string };
        // Someone took the label off by hand, or started the worker by hand.
        if (d.state === 'running') this.release(d.id);
        else if (d.state === 'done') this.forget(d.id);
      } else if (e.type.startsWith('engine.')) this.onEngine(e.data as { shift: string; ev: EngineEvent });
    });
  }

  private falls(task: number): Falls {
    try { return JSON.parse(this.hq.store.getMeta(META(task)) ?? 'null') as Falls | null ?? { n: 0 }; } catch { return { n: 0 }; }
  }
  private forget(task: number): void { this.hq.store.db.prepare('DELETE FROM meta WHERE key = ?').run(META(task)); }

  private lead(project: string | null, worker: string, opener: string | null): string | null {
    const { store, cfg } = this.hq;
    return [project ? projectLead(store, project) : null, opener, cfg.managerId].find((id): id is string => !!id && id !== worker && id !== OWNER) ?? null;
  }

  private runEnded(t: TaskRow, reason: string, next: string, row?: { id: string; started_at: number }): void {
    if (next === 'resting') return this.forget(t.id);
    const { store, mailbox, scheduler } = this.hq;
    if (!t.identity || NOT_A_FALL.has(reason) || !store.automationOn(AUTOMATION)) return;
    if ((JSON.parse(t.labels || '[]') as string[]).includes(PARKED)) return; // stopped already, and told why
    // A node that sleeps or lost its network: its socket is the only signal there, and it says nothing about the task.
    if (reason === 'crash: host unreachable' && row && (this.hq.shifts.get(row.id)?.machine ?? 'local') !== 'local') return;
    const n = this.falls(t.id).n + 1;
    if (n < FALLS) return store.setMeta(META(t.id), JSON.stringify({ n } satisfies Falls));
    const to = this.lead(t.project, t.identity, openedBy(t));
    if (!to) return;
    store.setMeta(META(t.id), JSON.stringify({ n, parked: true } satisfies Falls));
    scheduler.setTaskLabels(t.id, [PARKED], []);
    mailbox.tell({ msg_id: `spin-t${t.id}-falls-${row?.started_at ?? store.now()}`, from: 'hq', to, kind: 'system', priority: 'next', ref: `task-${t.id}`,
      body: `משימה ${t.ref ?? `#${t.id}`} (${t.title}) התחילה, והמשמרת שלה נפלה ${n} פעמים ברצף. הסיבה האחרונה: ${REASONS[reason] ?? reason.slice(0, 300)}${row ? ` (משמרת \`${row.id}\`)` : ''}. `
        + `hq לא מקים אותה שוב לבד, והעבודה נשארה בענף וב-worktree.\nלבדוק למה היא נופלת. כדי להמשיך: \`tell\` ל-\`${t.identity}\` עם מה לשנות, והעובד קם מחדש. עד אז הודעות מאחרים אליו מחכות. כדי לוותר: \`close_team\`.` });
    store.emit('task.spin_parked', t.identity, { id: t.id, falls: n, reason, to });
  }

  private parkedTask(identity: string): TaskRow | undefined {
    const t = this.hq.store.db.prepare(`SELECT * FROM tasks WHERE identity = ? AND state IN ('queued','open','interrupted')
      AND EXISTS (SELECT 1 FROM json_each(labels) WHERE value = ?) ORDER BY id DESC LIMIT 1`).get(identity, PARKED) as TaskRow | undefined;
    return t && this.falls(t.id).parked ? t : undefined;
  }

  /** Whoever is responsible for the parked task wrote to its worker: it goes back to the queue, and the message with it. */
  private onMessage(m: { from_identity: string; to_identity: string; kind: string; fyi: number }): void {
    // While the worker is on another task, a message (that task's brief too) is about that one.
    if (m.kind === 'system' || m.fyi || !this.hq.scheduler.parked!(m.to_identity)) return;
    const t = this.parkedTask(m.to_identity);
    if (t && (m.from_identity === OWNER || this.hq.scheduler.canCloseTeam(t, m.from_identity) || m.from_identity === this.lead(t.project, t.identity!, openedBy(t)))) this.release(t.id);
  }

  private release(task: number): void {
    if (!this.falls(task).parked) return;
    this.forget(task);
    this.hq.scheduler.setTaskLabels(task, [], [PARKED]);
    this.hq.store.emit('task.spin_released', null, { id: task });
  }

  private onEngine({ shift, ev }: { shift: string; ev: EngineEvent }): void {
    let c = this.counters.get(shift);
    if (!c) this.counters.set(shift, c = new RepeatCounter());
    const hit = c.add(ev);
    if (ev.kind !== 'tool_result') return;
    const row = this.hq.shifts.get(shift);
    if (!row || this.waits(row)) c.reset();
    else if (hit) this.repeated(row, hit);
  }

  private repeated(row: ShiftRow, r: Repeat): void {
    const { store, mailbox } = this.hq;
    // Fixed per shift and action: told once, also after a restart of hq.
    const id = `spin-${row.id}-${createHash('sha1').update(r.key).digest('hex').slice(0, 10)}`;
    if (row.kind === 'foreign' || row.kind === 'chat' || mailbox.get(id) || !store.automationOn(AUTOMATION)) return;
    const t = row.task_id != null ? this.hq.scheduler.task(row.task_id) : undefined;
    const to = this.lead(t?.project ?? getIdentity(store, row.identity)?.project ?? null, row.identity, t ? openedBy(t) : null);
    if (!to) return;
    const command = (r.input as { command?: unknown }).command;
    const what = `\`${(typeof command === 'string' && safeCommand([command])) || r.name}\`${r.what ? ` (${r.what.slice(0, 120)})` : ''}`;
    mailbox.tell({ msg_id: id, from: 'hq', to, kind: 'system', priority: 'next', ...(t ? { ref: `task-${t.id}` } : {}),
      body: `${mailbox.label(row.identity)} (\`${row.identity}\`)${t ? `, במשימה ${t.ref ?? `#${t.id}`} (${t.title}),` : ''} חוזר על אותה פעולה: ${what}, ${r.n} פעמים ברצף עם אותה תוצאה. `
        + `hq לא עצר כלום. לבדוק אם העבודה תקועה, ואם כן לכתוב ל-\`${row.identity}\` מה לנסות אחרת.` });
    store.emit('task.spin_repeat', row.identity, { shift: row.id, task: t?.id ?? null, name: r.name, n: r.n, to });
  }

  /** Background work of its own still runs, or a reservation of it waits or is held: it looks again on purpose. */
  private waits(row: ShiftRow): boolean {
    return row.bg_tasks !== '[]' || !!this.hq.store.db.prepare(`SELECT 1 FROM leases WHERE (shift = ? OR identity = ?) AND state IN ('queued','granted') LIMIT 1`).get(row.id, row.identity);
  }
}
