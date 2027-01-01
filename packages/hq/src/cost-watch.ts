// A task that costs far more than the usual one: its team lead hears once, while it still runs. Nothing is stopped or slowed.
//   cost   — the turns' own costUsd at API prices (turn_cache.cost_usd, cache-use.ts): good to compare, not a bill. It is known
//            when a turn ends, so a long turn counts only at its end. Codex reports no cost: its tasks are not watched.
//   usual  — the median of the last USUAL_TASKS tasks that ended, of the whole company. Under MIN_TASKS there is no usual yet.
//   limit  — costWatch.times (hq.config.json) times the usual, COST_TIMES by default.
// Replayed on the 80 tasks with a cost of 25–26/12/2026 (median $5.8, the most expensive $39.3), with the usual as it was at
// each turn: at 3 times it tells of 8 tasks, at 2 of 18, at 2.5 of 14 and at 4 of 3. Two more went over only in their last turn.
// The automation is `cost-watch` in org.yaml.
import { OWNER } from '@company/shared';
import type { EngineEvent } from '@company/shared';
import type { Hq } from './hq.ts';
import { openedBy } from './open-tasks.ts';
import { projectLead } from './org.ts';
import { CANCELLED_SQL, type TaskRow } from './scheduler.ts';
import type { Store } from './store.ts';

export const AUTOMATION = 'cost-watch';
export const COST_TIMES = 3;
export const MIN_TASKS = 10;
export const USUAL_TASKS = 100;
const META = (task: number) => `cost_watch.${task}`;
const NOW_MAX = 160;
const usd = (n: number) => `${n < 10 ? Number(n.toFixed(1)) : Math.round(n)}$`;

/** The median cost of the tasks that ended lately; null = too few to say what is usual. */
export function usualCost(store: Store): number | null {
  const costs = (store.db.prepare(`SELECT (SELECT SUM(cost_usd) FROM turn_cache c WHERE c.task_id = t.id) cost FROM tasks t
    WHERE t.state = 'done' AND NOT ${CANCELLED_SQL} AND EXISTS (SELECT 1 FROM turn_cache c WHERE c.task_id = t.id AND c.cost_usd > 0)
    ORDER BY t.updated_at DESC LIMIT ?`).all(USUAL_TASKS) as { cost: number }[]).map((r) => r.cost).sort((a, b) => a - b);
  if (costs.length < MIN_TASKS) return null;
  const mid = costs.length >> 1;
  return costs.length % 2 ? costs[mid]! : (costs[mid - 1]! + costs[mid]!) / 2;
}

export class CostWatch {
  private hq: Hq;
  constructor(hq: Hq) { this.hq = hq; }

  sweep(): void {
    const { store, cfg } = this.hq;
    if (!store.automationOn(AUTOMATION)) return;
    const open = (store.db.prepare(`SELECT t.*, (SELECT SUM(cost_usd) FROM turn_cache c WHERE c.task_id = t.id) cost FROM tasks t
      WHERE t.state NOT IN ('done','closed','proposal') AND t.identity IS NOT NULL`).all() as (TaskRow & { cost: number | null })[])
      .filter((t) => t.cost && store.getMeta(META(t.id)) == null);
    if (!open.length) return;
    const usual = usualCost(store);
    if (usual == null) return;
    const set = Number(cfg.costWatch?.times);
    const limit = usual * (set > 1 ? set : COST_TIMES);
    for (const t of open) if (t.cost! >= limit) this.tell(t, t.cost!, usual);
  }

  private tell(t: TaskRow, cost: number, usual: number): void {
    const { store, mailbox, cfg } = this.hq;
    const to = [t.project ? projectLead(store, t.project) : null, openedBy(t), cfg.managerId].find((id) => !!id && id !== t.identity && id !== OWNER);
    if (!to) return;
    const now = this.doing(t.id, t.identity!);
    mailbox.tell({ msg_id: `cost-t${t.id}`, from: 'hq', to, kind: 'system', priority: 'next', fyi: true, ref: `task-${t.id}`,
      body: `משימה ${t.ref ?? `#${t.id}`} (${t.title}) צרכה עד עכשיו כ-${usd(cost)} במחירון, פי ${(cost / usual).toFixed(1)} ממשימה רגילה (כ-${usd(usual)}).`
        + `${now ? `\n${now}` : ''}\nhq לא עצר ולא האט כלום, וההודעה הזאת נשלחת פעם אחת. אם העבודה התרחבה או תקועה, לכתוב ל-\`${t.identity}\`.` });
    store.setMeta(META(t.id), String(store.now()));
    store.emit('task.cost_high', t.identity, { id: t.id, cost, usual, to });
  }

  /** What its worker does on it, in the worker's own words: the last action it described, or the last thing it wrote. */
  private doing(task: number, identity: string): string | null {
    const { db } = this.hq.store;
    const rows = db.prepare(`SELECT * FROM (SELECT seq, data FROM events WHERE identity = ? AND type = 'engine.tool_use' ORDER BY seq DESC LIMIT 20)
      UNION ALL SELECT * FROM (SELECT seq, data FROM events WHERE identity = ? AND type = 'engine.text' ORDER BY seq DESC LIMIT 5) ORDER BY seq DESC`)
      .all(identity, identity) as { data: string }[];
    // A standing worker may be in another conversation meanwhile: only the shifts that worked on this task.
    const shifts = new Set(db.prepare('SELECT DISTINCT shift FROM turn_cache WHERE task_id = ?').pluck().all(task) as string[]);
    for (const r of rows) {
      const { shift, ev } = JSON.parse(r.data) as { shift: string; ev: EngineEvent };
      if (!shifts.has(shift)) continue;
      const said = ev.kind === 'text' ? ev.text : ev.kind === 'tool_use' ? (ev.input as { description?: unknown } | null)?.description : null;
      const line = typeof said === 'string' ? said.replace(/\s+/g, ' ').trim() : '';
      if (!line) continue;
      const busy = db.prepare(`SELECT 1 FROM shifts WHERE identity = ? AND state = 'live' AND in_turn = 1 AND id = ? LIMIT 1`).get(identity, shift);
      return `${busy ? 'עכשיו' : 'כרגע בין פעולות. הדבר האחרון'}: ${line.length > NOW_MAX ? `${line.slice(0, NOW_MAX - 1)}…` : line}`;
    }
    return null;
  }
}
