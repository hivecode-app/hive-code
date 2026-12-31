// This machine is over its maxLoad (the scheduler's gate, so new tasks wait) and stays there. On 26/12 the load was 18–25 on
// 8 cpus for more than 15 minutes, tasks did not start, and nobody was told. Every reading of the resources:
//   1. LOADED_MS in a row over: the lead of the project whose shifts, leases, CI and containers use the most CPU hears, once,
//      with each worker of the project and its busiest commands (safeCommand: no arguments that could hold a secret);
//   2. SOLVE_MS after that, still over: one message to the owner;
//   3. CALM_MS under: the incident is over, and a new one starts from the beginning.
// Nothing is slowed down or stopped here. The automation is `load-watch` in org.yaml.
import { readdirSync, readFileSync } from 'node:fs';
import { OWNER } from '@company/shared';
import type { Hq } from './hq.ts';
import { projectLead } from './org.ts';
import { safeCommand } from './proc.ts';
import { SAMPLE_EVERY_MS, type Usage } from './resources.ts';

export const AUTOMATION = 'load-watch';
export const LOADED_MS = 5 * 60_000;
export const SOLVE_MS = 15 * 60_000;
export const CALM_MS = 5 * 60_000;
/** A project under one core does not explain a loaded machine: the monitoring lead hears instead. */
const PROJECT_PCT = 100;
const WORKERS = 6;
const COMMANDS = 3;
const META = 'load_watch';

interface State { since: number; last: number; told?: number; to?: string; project?: string; owner?: boolean; calm?: number }

export interface BusyProc { cgroup: string; pct: number; argv: string[] }

function cpuTicks(): Map<string, number> {
  const out = new Map<string, number>();
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ');
      out.set(pid, Number(f[11]) + Number(f[12]));
    } catch { /* ended meanwhile */ }
  }
  return out;
}

/** The processes that use CPU now, busiest first, measured over `ms`. A tick is 10 ms on every Linux. */
export async function busyProcs(ms = 2000): Promise<BusyProc[]> {
  const before = cpuTicks(), at = performance.now();
  await new Promise((r) => setTimeout(r, ms));
  const after = cpuTicks(), took = performance.now() - at;
  const busy = [...after].flatMap(([pid, t]) => { const pct = ((t - (before.get(pid) ?? t)) * 1000) / took; return pct >= 5 ? [{ pid, pct }] : []; });
  return busy.sort((a, b) => b.pct - a.pct).slice(0, 60).flatMap(({ pid, pct }) => {
    try {
      const cgroup = /^0::\/(.*)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, 'utf8'))?.[1] ?? '';
      return [{ cgroup, pct, argv: readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) }];
    } catch { return []; }
  });
}

const cores = (pct: number) => (pct / 100).toFixed(1);

export class LoadWatch {
  private hq: Hq;
  private busy = false;
  /** Replaced in tests. */
  procs: () => Promise<BusyProc[]> = () => busyProcs();
  constructor(hq: Hq) { this.hq = hq; }

  async sweep(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try { await this.run(); } finally { this.busy = false; }
  }

  private async run(): Promise<void> {
    const { store, resources, cfg } = this.hq;
    if (!store.automationOn(AUTOMATION)) return this.drop();
    const r = resources.units('local');
    if (!r || r.load1 == null || !r.cpus) return;
    let st = this.load();
    if (st?.last === r.at) return;
    const over = r.load1 / r.cpus > cfg.capacity.maxLoad;
    // Readings that stopped for a while (hq was down) prove nothing about the time between them: the clocks skip it.
    const gap = st ? r.at - st.last : 0;
    if (st && gap > 3 * SAMPLE_EVERY_MS) {
      st.since += gap;
      if (st.told) st.told += gap;
      if (st.calm) st.calm += gap;
    }
    if (!over) {
      if (!st) return;
      st.calm ??= r.at;
      if (!st.told || r.at - st.calm >= CALM_MS) return this.drop();
      return this.save({ ...st, last: r.at });
    }
    st ??= { since: r.at, last: r.at };
    st.last = r.at;
    delete st.calm;
    if (!st.told && r.at - st.since >= LOADED_MS) await this.tellLead(st, r.at, r.load1, r.cpus, r.rows);
    else if (st.told && !st.owner && r.at - st.told >= SOLVE_MS) this.tellOwner(st, r.at, r.load1, r.cpus);
    this.save(st);
  }

  private async tellLead(st: State, at: number, load: number, cpus: number, rows: Usage[]): Promise<void> {
    const { store, mailbox, cfg } = this.hq;
    // `other` is left out: the user manager's row counts the shifts inside it a second time.
    const known = new Set(this.hq.projects().map((p) => p.id));
    const mine = rows.filter((u) => u.kind !== 'other' && u.project && known.has(u.project) && (u.cpuPct ?? 0) > 0);
    const by = new Map<string, number>();
    for (const u of mine) by.set(u.project!, (by.get(u.project!) ?? 0) + u.cpuPct!);
    const top = [...by].sort((a, b) => b[1] - a[1])[0];
    const project = top && top[1] >= PROJECT_PCT ? top[0] : undefined;
    const to = (project && projectLead(store, project)) || cfg.monitoringLeadId;
    const shown = mine.filter((u) => !project || u.project === project).sort((a, b) => b.cpuPct! - a.cpuPct!).slice(0, WORKERS);
    const procs = await this.procs().catch((): BusyProc[] => []);
    const lines = shown.map((u) => {
      const cmds = u.unit ? [...new Set(procs.filter((p) => p.cgroup === u.unit || p.cgroup.startsWith(`${u.unit}/`)).map((p) => safeCommand(p.argv)).filter(Boolean))].slice(0, COMMANDS) : [];
      return `- ${this.who(u)}: ${cores(u.cpuPct!)} ליבות${cmds.length ? `, \`${cmds.join('`, `')}\`` : ''}`;
    });
    const mins = Math.round((at - st.since) / 60_000);
    st.told = at;
    st.to = to;
    if (project) st.project = project;
    mailbox.tell({ msg_id: `load-${st.since}`, from: 'hq', to, kind: 'system', priority: 'next', body:
      `השרת עמוס כבר ${mins} דקות (עומס ${load.toFixed(1)} על ${cpus} ליבות), ומשימות חדשות מחכות. ${project ? `הכי הרבה מעבד לוקח ${this.hq.projectName(project)}: ${cores(top![1])} ליבות.` : 'רוב העומס לא שייך לאף פרויקט רשום.'}${lines.length ? `\n${lines.join('\n')}` : ''}
לבדוק מה מזה נחוץ עכשיו: לעצור ריצות מיותרות או כפולות, ולהריץ סקריפט כבד דרך \`company-run -- <הסקריפט>\`, כדי שיחכה בתור. hq לא עוצר כלום. אם העומס לא יורד תוך ${SOLVE_MS / 60_000} דקות, ${mailbox.names.owner.name} מקבל על זה הודעה אחת.` });
    store.emit('load.lead', to, { load, cpus, project: project ?? null, since: st.since });
  }

  private tellOwner(st: State, at: number, load: number, cpus: number): void {
    const { store, mailbox, cfg } = this.hq;
    const mins = Math.round((at - st.since) / 60_000);
    st.owner = true;
    // Not an inbox incident: those go to the manager (inbox.ts forOwner), and this one is for him.
    mailbox.tell({ msg_id: `load-${st.since}-owner`, from: cfg.monitoringLeadId, to: OWNER, priority: 'next', body:
      `השרת עמוס כבר ${mins} דקות, ומשימות חדשות מחכות. העומס הוא ${load.toFixed(1)} על ${cpus} ליבות.${st.project ? ` הכי הרבה מעבד לקח ${this.hq.projectName(st.project)}.` : ''} פניתי על זה אל ${mailbox.label(st.to!)} לפני ${Math.round((at - st.told!) / 60_000)} דקות, והעומס לא ירד. שום דבר לא נעצר.` });
    store.emit('load.owner', st.to ?? null, { load, cpus, project: st.project ?? null, since: st.since });
  }

  private who(u: Usage): string {
    const { db } = this.hq.store;
    const row = (u.lease != null ? db.prepare('SELECT identity FROM leases WHERE id = ?').get(u.lease)
      : u.shift ? db.prepare('SELECT identity FROM shifts WHERE id = ?').get(u.shift) : undefined) as { identity: string } | undefined;
    if (!row) return u.name;
    const task = u.task ? ` (משימה ${u.task})` : '';
    return `${this.hq.mailbox.label(row.identity)}${task}${u.lease != null ? ', עם הזמנה' : ''}`;
  }

  private load(): State | null {
    try { return JSON.parse(this.hq.store.getMeta(META) ?? 'null') as State | null; } catch { return null; }
  }
  private save(st: State): void { this.hq.store.setMeta(META, JSON.stringify(st)); }
  private drop(): void { this.hq.store.db.prepare('DELETE FROM meta WHERE key = ?').run(META); }
}
