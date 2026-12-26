// Heavy work with no reservation, found by what it uses and not by its command (task 2479). On 22/11 at 16:24 a shift ran a
// load test (`bash ./drain.sh`) on hq-host with no `reserve`: the load was 600–618 on 8 cpus for 16 minutes and hq lost the
// spawner of ci-host. The hook (packages/hooks/src/heavy.ts) knows commands by a list, and a script of a project is never on it.
// Here, every reading of the resources (every 30 seconds, on every machine hq reads), a unit that is not under a lease and
// that uses, for SUSTAIN_MS in a row, CPU_PCT of CPU, or RUNNING_MIN threads running at once, or MEM_MB of memory:
//   1. its owner hears once: stop and run it through `reserve` / `company-run`;
//   2. ESCALATE_MS later, still over on CPU or threads: hq lowers its CPU weight (CPUWeight=LOW_WEIGHT) and says so. Never a kill;
//   3. CALM_MS under every limit: the weight goes back to what it was, and the incident is over.
// A unit is a shift (company-shift@<id>.service: its identity hears) or a scope nobody owns as a unit (an ssh session,
// session-N.scope): a worktree in where its commands stand, or a project in resources.map, says whose; else the monitoring
// lead. A shift with a lease on that machine, company-run's own scope, CI and docker are not watched; nor a worker's ssh
// session on a machine where a shift elsewhere holds a lease (agent-company#650: the lease's work, reached over ssh). The thresholds
// are below. The automation is `unreserved-watch` in org.yaml.
// Task 3608: on a machine over its maxLoad (the scheduler's gate) the CPU limit is LOADED_CPU_PCT. On 22/12 hq-host stood at a
// load of 34 on 8 cpus from many runs together, each under CPU_PCT, and nobody heard. The steps are the same; only the limit is.
// Only a shift is slowed down: hq started it. A scope is someone's session, and whoever is responsible for it only hears.
// What is shown of a command never holds its arguments' values (safeCommand).
// Task 2588: a container outlives the command that started it (`docker run -d`, `compose up -d` under company-run), and its
// lease is released when the command returns. A running container whose lease ended, or that has no lease label and was
// started from a task's worktree, LEFTOVER_MS in a row with no lease of that task on the machine: whoever started it hears,
// once per container. Never a stop: a container may hold data the worker still needs.
// Task 3074: a standing service of a charter (`services:`, services.ts) on that machine is not left over, whoever started it.
import { createHash } from 'node:crypto';
import type { Hq } from './hq.ts';
import { BROWSER, OWNER_SESSIONS, type RawContainer, type Usage } from './resources.ts';
import { leaseName } from './leases.ts';
import { shiftsSlice } from './memory-limit.ts';
import { projectLead } from './org.ts';
import { LOCAL, q } from './nodes.ts';
import { safeCommand } from './proc.ts';

export const AUTOMATION = 'unreserved-watch';
/** 3 cores. In 6 hours of readings on hq-host (22/11) a shift went over this for more than 30 s 4 times, each an unreserved run. */
export const CPU_PCT = 300;
/** 1.5 cores, while the machine is over its maxLoad. Replayed on 46.6 hours of stored readings of the 3 servers (16–22/12): 20
 *  warnings instead of 7. Of the 13 it adds 7 were heavy runs; at 1.25 cores it adds 13 more, most of them focused work. */
export const LOADED_CPU_PCT = 150;
/** Threads running or in D at once: the load a unit adds. A shift at rest has 0–2; the floor is 2 per cpu, at least this. */
export const RUNNING_MIN = 16;
/** Memory (anon + shmem). The biggest shift on hq-host in those 6 hours held 3.2GB, the load test itself. */
export const MEM_MB = 4096;
export const SUSTAIN_MS = 60_000;
export const ESCALATE_MS = 2 * 60_000;
export const CALM_MS = 5 * 60_000;
export const LOW_WEIGHT = 10;
/** A unit already at this weight or below, that hq did not lower, gives way already (hq's backup child: 20). */
const YIELDS = 20;
const PREFIX = 'unreserved_watch.';

/** Task 2588: a container with no lease of its task on the machine this long is left over (company-run stopping, a `docker rm` right after, are not). */
export const LEFTOVER_MS = 5 * 60_000;
const CTR = 'unreserved_ctr.';
interface Leftover { since: number; to: string | null; told?: number }

interface State {
  since: number; reasons: string[]; to: string | null; label: string;
  warned?: number; lowered?: number; orig?: string; lowerError?: string; calm?: number;
  /** what was over is over only by the limit of a loaded machine: the machine's load, in words */
  loaded?: string;
  /** restores that failed in a row (the machine down, systemctl refused); at RESTORE_TRIES hq gives up and says so */
  restoreTries?: number;
}
const RESTORE_TRIES = 3;

/** What is over its limit in a reading, in words; empty = nothing. cpuLimit: LOADED_CPU_PCT on a machine over its maxLoad. */
export function overLimits(u: Pick<Usage, 'cpuPct' | 'running' | 'memMb'>, cpus: number | null, cpuLimit = CPU_PCT): { cpu: boolean; text: string[] } {
  const text: string[] = [];
  const runMin = Math.max(RUNNING_MIN, 2 * (cpus ?? 0));
  const cpu = (u.cpuPct ?? 0) >= cpuLimit || (u.running ?? 0) >= runMin;
  if ((u.cpuPct ?? 0) >= cpuLimit) text.push(`${(u.cpuPct! / 100).toFixed(1)} ליבות מעבד`);
  if ((u.running ?? 0) >= runMin) text.push(`${u.running} תהליכונים שרצים בבת אחת${cpus ? ` (על ${cpus} ליבות)` : ''}`);
  if (u.memMb >= MEM_MB) text.push(`${(u.memMb / 1024).toFixed(1)}GB זיכרון`);
  return { cpu, text };
}

/** A task's number from a worktree path in a scope's commands or where they stand: `.worktrees/company-t2444`, `.worktrees/t2468-apk`;
 *  also in a container's labels and mounts, which docker joins with commas. */
export function taskOfPath(text: string | undefined): number | null {
  const m = text ? /\.worktrees\/(?:[a-z-]*-)?t(\d+)(?=[-/ ,]|$)/.exec(text) : null;
  return m ? Number(m[1]) : null;
}

const unitName = (path: string) => path.split('/').pop()!;

/** A task's number in a container's name (`t2220-redroid`, `lumo-company-t2256-postgres-1`): compose names it by the worktree. */
export function taskOfName(name: string): number | null {
  const m = /(?:^|[-_])t(\d{3,})(?=[-_.]|$)/.exec(name);
  return m ? Number(m[1]) : null;
}

export class UnreservedWatch {
  private hq: Hq;
  private busy = false;
  private seen = new Map<string, number>();
  /** Only the installed hq: a dev run or a test sees the same units and must not touch them. Replaced in tests. */
  installed = shiftsSlice() !== null;
  constructor(hq: Hq) { this.hq = hq; }

  async sweep(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try { await this.run(); } finally { this.busy = false; }
  }

  private async run(): Promise<void> {
    if (!this.installed) return;
    const { store, resources } = this.hq;
    const states = this.load();
    // Off: what hq lowered goes back, and no clocks are kept, so turning it on never warns on a run that began before.
    if (!this.hq.store.automationOn(AUTOMATION)) {
      for (const [key, st] of states) if (await this.restore(key, st)) this.drop(key);
      this.hq.store.db.prepare(`DELETE FROM meta WHERE key LIKE ?`).run(`${CTR}%`);
      return;
    }
    const machines = new Set([...states.keys()].map((k) => k.split('\0')[0]!));
    for (const m of resources.machines()) machines.add(m.name);
    for (const machine of machines) {
      const r = resources.units(machine);
      // Not read now: nothing is known, so no clock moves and nothing is dropped.
      if (!r || this.seen.get(machine) === r.at) continue;
      this.seen.set(machine, r.at);
      const here = new Set<string>();
      const loaded = this.loaded(machine, r);
      for (const u of r.rows) {
        if (!u.unit || !this.watched(u)) continue;
        const key = `${machine}\0${u.unit}`;
        const st = states.get(key);
        const who = this.whose(machine, u);
        here.add(key);
        // Under a lease now (it reserved after all): what hq lowered goes back at once, and the incident is over.
        if (who.leased) { if (st && await this.restore(key, st)) this.drop(key); continue; }
        const over = overLimits(u, r.cpus, loaded ? LOADED_CPU_PCT : CPU_PCT);
        // Already given way by someone (a weight at YIELDS or below that hq did not set) counts as under the limits.
        const yields = u.weight != null && u.weight <= YIELDS && !st?.lowered;
        if (!over.text.length || yields) { if (st) await this.calm(key, st, r.at); continue; }
        if (!st) { this.save(key, { since: r.at, reasons: over.text, to: who.to, label: who.label }); continue; }
        st.reasons = over.text;
        if (loaded && !overLimits(u, r.cpus).cpu && over.cpu) st.loaded = loaded; else delete st.loaded;
        delete st.calm;
        if (!st.warned) {
          if (r.at - st.since >= SUSTAIN_MS) this.warn(machine, u, st, r.at, who.label, over.cpu);
        } else if (u.shift && !st.lowered && over.cpu && r.at - st.warned >= ESCALATE_MS) {
          await this.lower(machine, u, st, r.at);
        }
        this.save(key, st);
      }
      this.containers(machine, r.at, r.containers);
      // Not a row any more: a scope that went quiet and small is still there, and calms (its weight comes back); one that is
      // gone from a reading that was read whole ended, and what was lowered went with it.
      for (const [key, st] of states) {
        if (!key.startsWith(`${machine}\0`) || here.has(key)) continue;
        if (r.paths.has(key.slice(machine.length + 1))) await this.calm(key, st, r.at);
        else this.drop(key);
      }
    }
  }

  /** The load of a machine that is over its maxLoad (a node's own, else the capacity's), in words; null = under it, or not read. */
  private loaded(machine: string, r: { load1: number | null; cpus: number | null }): string | null {
    const max = this.hq.nodes.list.find((n) => n.def.name === machine)?.def.maxLoad ?? this.hq.cfg.capacity.maxLoad;
    return r.load1 != null && r.cpus && r.load1 / r.cpus > max ? `${r.load1.toFixed(1)} על ${r.cpus} ליבות` : null;
  }

  /** A shift, or a scope that is no unit's part; not company-run's scope, CI, docker, the owner's sessions or the browser. */
  private watched(u: Usage): boolean {
    if (u.lease != null) return false;
    if (u.kind === 'shift') return !!u.shift && this.hq.shifts.active().some((s) => s.id === u.shift && s.kind !== 'foreign');
    // An ssh with a terminal (`sshd: ran@pts/3`) is a person's; workers' ssh has none (`@notty`).
    return u.kind === 'other' && /\.scope$/.test(u.unit!) && !/(^|\/)docker-/.test(u.unit!) && u.project !== OWNER_SESSIONS && u.project !== BROWSER
      && !/sshd: \S+@pts\//.test(u.cmd ?? '');
  }

  /** Who hears, as a phrase for the message, and whether a lease on this machine covers it. */
  private whose(machine: string, u: Usage): { to: string | null; label: string; leased: boolean } {
    const { db } = this.hq.store;
    const leased = (identity: string | null, shift: string | null) => !!(identity || shift) && !!db.prepare(
      `SELECT 1 FROM leases WHERE state = 'granted' AND machine = ? AND (shift = ? OR identity = ?) LIMIT 1`).get(machine, shift, identity);
    if (u.shift) {
      const s = db.prepare(`SELECT identity FROM shifts WHERE id = ?`).get(u.shift) as { identity: string } | undefined;
      return { to: s?.identity ?? this.hq.cfg.monitoringLeadId, label: s ? `המשמרת שלך (${u.shift})` : `המשמרת ${u.shift}`, leased: leased(s?.identity ?? null, u.shift) };
    }
    const scope = unitName(u.unit!);
    const remote = this.remoteLeased(machine, u);
    const task = taskOfPath(u.cwd) ?? taskOfPath(u.cmd);
    if (task) {
      const id = this.taskOwner(task, false);
      if (id) return { to: id, label: `${scope}, שרץ בתיקייה של משימה ${task}`, leased: remote || leased(id, null) };
    }
    const uid = /user-(\d+)\.slice/.exec(u.unit!)?.[1];
    const lead = u.project ? projectLead(this.hq.store, u.project) : undefined;
    if (lead) return { to: lead, label: `${scope} של ${this.hq.projectName(u.project!)}`, leased: remote };
    return { to: this.hq.cfg.monitoringLeadId, label: `${scope}${uid ? ` (uid ${uid})` : ''}, שאף פרויקט לא רשום עליו`, leased: remote };
  }

  /**
   * agent-company#650: a worker's ssh session here (`sshd: …@notty`) while a shift on another machine holds a lease here. The
   * work of such a lease reaches this machine only over ssh, and an ssh carries neither company-run's scope nor its
   * variables, so the session is that lease's work: `reserve` with `machine: "laptop"`, then `ssh laptop emulator …` from
   * hq-host, is not "no lease" on the laptop. A shift on this machine has its own lease and its own unit; not this rule.
   */
  private remoteLeased(machine: string, u: Usage): boolean {
    if (!/sshd(?:-session)?: \S+@notty/.test(u.cmd ?? '')) return false;
    return !!this.hq.store.db.prepare(`SELECT 1 FROM leases l JOIN shifts s ON s.id = l.shift
      WHERE l.state = 'granted' AND l.machine = ? AND COALESCE(s.machine, 'local') <> l.machine LIMIT 1`).get(machine);
  }

  /**
   * Who works on a task: its live shift, else its identity, else its project's lead. closedToLead: a task that ended has no
   * one at its identity to act, so its project's lead hears (a container lives on after the task; a scope does not).
   */
  private taskOwner(task: number, closedToLead: boolean): string | null {
    const t = this.hq.store.db.prepare(`SELECT t.identity AS identity, t.project AS project, t.state AS state, (SELECT s.identity FROM shifts s WHERE s.task_id = t.id AND s.state IN ('starting','live')
      ORDER BY s.started_at DESC LIMIT 1) AS live FROM tasks t WHERE t.id = ?`).get(task) as { identity: string | null; project: string | null; state: string; live: string | null } | undefined;
    if (!t) return null;
    const lead = t.project ? projectLead(this.hq.store, t.project) ?? null : null;
    if (t.live) return t.live;
    if (closedToLead && ['done', 'closed', 'cancelled'].includes(t.state)) return lead ?? t.identity;
    return t.identity ?? lead;
  }

  /**
   * Task 2588: whose a running container is, and why it is left over; null = under a lease now, or nobody's we can tell.
   * A lease label: that lease, or another its task or worker holds on this machine now, covers it. No label: a worktree in
   * one of its labels (compose's working dir, `lumo.tree`), in a mount, or a task in its name says whose, and a lease of that
   * task or its worker here covers it.
   */
  private containerOwner(machine: string, k: RawContainer, at: number, standing: ReadonlySet<string>): { to: string | null; why: string } | null {
    const { db } = this.hq.store;
    if (standing.has(k.name)) return null;
    const held = (task: number | null, identity: string | null) => !!db.prepare(
      `SELECT 1 FROM leases WHERE state = 'granted' AND machine = ? AND ((task IS NOT NULL AND task = ?) OR identity = ?) LIMIT 1`).get(machine, task, identity);
    if (k.lease != null) {
      const l = db.prepare(`SELECT state, identity, task, released_at, release_reason FROM leases WHERE id = ?`).get(k.lease) as
        { state: string; identity: string; task: number | null; released_at: number | null; release_reason: string | null } | undefined;
      if (l && l.state !== 'released') return null;
      const task = l?.task ?? k.task ?? null, identity = l?.identity ?? k.identity ?? null;
      if (held(task, identity)) return null;
      const to = (task != null ? this.taskOwner(task, true) : null) ?? identity ?? this.hq.cfg.monitoringLeadId;
      const ago = l?.released_at != null ? Math.max(1, Math.round((at - l.released_at) / 60_000)) : null;
      return { to, why: l ? `ההזמנה ${leaseName(k.lease)} הסתיימה${ago ? ` לפני ${ago} דקות` : ''}${task != null ? ` (משימה ${task})` : ''}` : `${leaseName(k.lease)}, ש-hq לא מכיר` };
    }
    const fromPath = taskOfPath(k.labels) ?? taskOfPath(k.mounts);
    const task = fromPath ?? taskOfName(k.name);
    if (task == null) return null;
    const to = this.taskOwner(task, true);
    if (!to) return null;
    const t = db.prepare(`SELECT identity FROM tasks WHERE id = ?`).get(task) as { identity: string | null } | undefined;
    if (held(task, t?.identity ?? to)) return null;
    return { to, why: `בלי הזמנה, ${fromPath != null ? 'מהתיקייה' : 'בשם'} של משימה ${task}` };
  }

  /** The running containers of a machine's reading: a clock for each that is left over, and one message per worker when it is due. */
  private containers(machine: string, at: number, list: RawContainer[] | null): void {
    if (!list) return; // docker not read: nothing is known, no clock moves and nothing is dropped
    const states = new Map<string, Leftover>();
    for (const r of this.hq.store.db.prepare(`SELECT key, value FROM meta WHERE key LIKE ?`).all(`${CTR}${machine}\0%`) as { key: string; value: string }[]) {
      try { states.set(r.key.slice(CTR.length), JSON.parse(r.value) as Leftover); } catch { /* rewritten below or dropped */ }
    }
    const here = new Set<string>();
    const due = new Map<string, string[]>();
    const standing = new Set(this.hq.resources.servicesOn(machine).map((s) => s.name));
    for (const k of list) {
      const key = `${machine}\0${k.id.slice(0, 12)}`;
      const v = this.containerOwner(machine, k, at, standing);
      if (!v) continue;
      here.add(key);
      const st = states.get(key) ?? { since: at, to: v.to };
      st.to = v.to;
      if (!st.told && at - st.since >= LEFTOVER_MS) {
        st.told = at;
        const use = `${Math.round(k.memBytes / 1024 ** 2)}MB זיכרון${k.cpuPct >= 1 ? `, ${Math.round(k.cpuPct)}% מעבד` : ''}`;
        if (st.to) due.set(st.to, [...(due.get(st.to) ?? []), `- \`${k.name}\` (${k.id.slice(0, 12)}): ${v.why}. ${use}.`]);
        this.hq.store.emit('unreserved.container', st.to, { machine, container: k.id.slice(0, 12), name: k.name, lease: k.lease ?? null, why: v.why });
      }
      this.hq.store.setMeta(`${CTR}${key}`, JSON.stringify(st));
    }
    // Gone, or under a lease again: the incident is over (a new one starts its own clock).
    for (const key of states.keys()) if (!here.has(key)) this.hq.store.db.prepare(`DELETE FROM meta WHERE key = ?`).run(`${CTR}${key}`);
    const where = this.hq.resources.labelOf(machine);
    for (const [to, lines] of due) {
      const id = createHash('sha1').update(`${machine}\0${to}\0${at}`).digest('hex').slice(0, 10);
      this.hq.mailbox.tell({ msg_id: `unreserved-${id}-containers`, from: 'hq', to, kind: 'system', priority: 'next', body:
        `${lines.length === 1 ? 'קונטיינר רץ' : `${lines.length} קונטיינרים רצים`} ב-${where} בלי הזמנה פעילה, כבר ${LEFTOVER_MS / 60_000} דקות לפחות:
${lines.join('\n')}
\`company-run\` משחרר את ההזמנה כשהפקודה חוזרת, וקונטיינר שהיא הרימה (\`docker run -d\`, \`docker compose up -d\`) ממשיך לרוץ ולתפוס מקום שאף אחד לא רואה. אם הוא אמור לרוץ קבוע (סימולטור, תצוגה שנכנסים אליה בקישור): לרשום אותו ב-\`services:\` באמנה של הפרויקט, ואז hq לא מתריע עליו. אם הוא כבר לא נחוץ: \`docker rm -f <שם>\` או \`docker compose down\`${machine === 'local' ? '' : ` (ב-${where})`}. אם עוד צריך אותו: \`reserve\`${machine === 'local' ? '' : ` עם \`machine: "${machine}"\``} מחדש, ולהריץ את מה שמשתמש בו תחת \`company-run\`. hq לא עוצר קונטיינרים.` });
    }
  }

  private warn(machine: string, u: Usage, st: State, at: number, label: string, cpu: boolean): void {
    st.warned = at;
    st.label = label;
    const where = this.hq.resources.labelOf(machine);
    const secs = Math.round((at - st.since) / 1000);
    const cmds = [...new Set((u.cmd ?? '').split(' ;; ').map((c) => safeCommand(c.trim().split(/\s+/))).filter(Boolean))];
    const cmd = cmds.length ? `\nהפקודות שם: \`${cmds.slice(0, 5).join('\`, \`')}\`` : '';
    this.tell(st, `${st.label} ב-${where}: ${st.reasons.join(', ')} כבר ${secs} שניות, בלי הזמנה (\`reserve\`). השרת משותף לכל המשמרות, ועומס כזה תוקע את כולן ואת hq.${st.loaded ? ` השרת עמוס עכשיו (עומס ${st.loaded}), ולכן הסף ירד מ-${CPU_PCT / 100} ליבות ל-${LOADED_CPU_PCT / 100}. אם זו ריצה ממוקדת שמסתיימת בדקה הקרובה, אפשר להמשיך. אחרת:` : ''}
לעצור את הפקודה ולהריץ אותה דרך \`reserve\` ואז \`company-run --lease <lease> -- <command>\`${machine === 'local' ? '' : ` (ב-${where}: \`reserve\` עם \`machine: "${machine}"\`)`}.
${cpu && !u.shift ? 'שום דבר לא נהרג ולא מואט: hq לא הפעיל את זה.' : cpu ? `אם זה נמשך עוד ${ESCALATE_MS / 60_000} דקות, hq מוריד ל-\`${unitName(u.unit!)}\` עדיפות מעבד (\`CPUWeight=${LOW_WEIGHT}\`). שום דבר לא נהרג.` : 'שום דבר לא נהרג ולא מואט: הזיכרון הוא של כל המשמרות, ומה שמחזיק אותו צריך לעבור להזמנה.'}${cmd}`, 'warn');
    this.hq.store.emit('unreserved.warn', st.to, { machine, unit: u.unit, shift: u.shift ?? null, reasons: st.reasons, since: st.since });
  }

  private async lower(machine: string, u: Usage, st: State, at: number): Promise<void> {
    st.lowered = at;
    const sc = 'systemctl --user', unit = q(unitName(u.unit!));
    try {
      const out = await this.hq.resources.exec(machine, `set -e; o=$(${sc} show -p CPUWeight --value ${unit}); ${sc} set-property --runtime ${unit} CPUWeight=${LOW_WEIGHT}; printf '%s' "$o"`);
      await this.keepMemory(machine);
      st.orig = /^\d+$/.test(out.trim()) ? out.trim() : '';
    } catch (e) {
      st.lowerError = (e as Error).message.slice(0, 200);
    }
    const where = this.hq.resources.labelOf(machine);
    this.tell(st, st.lowerError
      ? `${st.label} ב-${where}: עדיין ${st.reasons.join(', ')} בלי הזמנה, ${Math.round((at - st.since) / 60_000)} דקות. ניסיתי להוריד ל-\`${unitName(u.unit!)}\` עדיפות מעבד ולא הצלחתי: ${st.lowerError}. לעצור את הפקודה ולהריץ אותה דרך \`reserve\` / \`company-run\`.`
      : `${st.label} ב-${where}: עדיין ${st.reasons.join(', ')} בלי הזמנה, ${Math.round((at - st.since) / 60_000)} דקות. hq הוריד ל-\`${unitName(u.unit!)}\` עדיפות מעבד (\`CPUWeight=${LOW_WEIGHT}\`): הפקודה ממשיכה לרוץ, ומקבלת מעבד רק כשאחרים לא צריכים אותו. העדיפות חוזרת אחרי ${CALM_MS / 60_000} דקות רגועות. לעצור ולהריץ דרך \`reserve\` / \`company-run\`.`, 'lower');
    this.hq.store.emit('unreserved.lowered', st.to, { machine, unit: u.unit, shift: u.shift ?? null, weight: LOW_WEIGHT, orig: st.orig ?? null, error: st.lowerError ?? null });
  }

  /** Under every limit: after CALM_MS in a row the weight goes back and the incident is over; before a warning, at once. */
  private async calm(key: string, st: State, at: number): Promise<void> {
    if (!st.warned) return this.drop(key);
    st.calm ??= at;
    if (at - st.calm < CALM_MS) return this.save(key, st);
    if (await this.restore(key, st)) this.drop(key);
  }

  /**
   * Puts back the weight hq lowered; true = done (or nothing to put back). A failure keeps the incident, and the next reading
   * tries again; after RESTORE_TRIES in a row the owner and the monitoring lead hear how to put it back by hand.
   */
  private async restore(key: string, st: State): Promise<boolean> {
    if (!st.lowered) return true; // also after a failed lowering: one that timed out may have changed the weight
    const [machine, path] = key.split('\0') as [string, string];
    const cmd = `systemctl --user set-property --runtime ${q(unitName(path))} CPUWeight=${st.orig || 100}`; // an empty CPUWeight= leaves the kernel's old weight (cpu-priority.ts)
    try {
      await this.hq.resources.exec(machine, cmd);
      await this.keepMemory(machine);
      this.hq.store.emit('unreserved.restored', st.to, { machine, unit: path, weight: st.orig || null });
      return true;
    } catch (e) {
      const error = (e as Error).message.slice(0, 200);
      st.restoreTries = (st.restoreTries ?? 0) + 1;
      this.hq.store.emit('unreserved.restore_failed', st.to, { machine, unit: path, error, tries: st.restoreTries });
      if (st.restoreTries < RESTORE_TRIES) { this.save(key, st); return false; }
      const body = `לא הצלחתי להחזיר את עדיפות המעבד של \`${unitName(path)}\` ב-${this.hq.resources.labelOf(machine)} אחרי ${RESTORE_TRIES} ניסיונות (${error}). ייתכן שהיא נשארה \`CPUWeight=${LOW_WEIGHT}\`. להחזיר ביד:\n\`${cmd}\``;
      for (const to of new Set([st.to, this.hq.cfg.monitoringLeadId])) {
        if (to) this.hq.mailbox.tell({ msg_id: `unreserved-${createHash('sha1').update(key).digest('hex').slice(0, 10)}-${st.lowered}-stuck-${to}`, from: 'hq', to, kind: 'system', priority: 'next', body });
      }
      return true;
    }
  }

  /** A weight set on a shift makes systemd rewrite the memory.high of the shifts beside it (cpu-priority.ts): what hq raised is raised again now. */
  private async keepMemory(machine: string): Promise<void> {
    // Its own sweep, seconds later, reports a failure; here one must not look like a weight that was not set.
    if (machine === LOCAL) await this.hq.memoryLimit.sweep().catch(() => {});
  }

  private tell(st: State, body: string, step: 'warn' | 'lower'): void {
    if (!st.to) return;
    const id = createHash('sha1').update(`${st.label}\0${st.since}`).digest('hex').slice(0, 10);
    this.hq.mailbox.tell({ msg_id: `unreserved-${id}-${step}`, from: 'hq', to: st.to, kind: 'system', priority: 'now', body });
  }

  private load(): Map<string, State> {
    const out = new Map<string, State>();
    for (const r of this.hq.store.db.prepare(`SELECT key, value FROM meta WHERE key LIKE ?`).all(`${PREFIX}%`) as { key: string; value: string }[]) {
      try { out.set(r.key.slice(PREFIX.length), JSON.parse(r.value) as State); } catch { this.hq.store.db.prepare(`DELETE FROM meta WHERE key = ?`).run(r.key); }
    }
    return out;
  }
  private save(key: string, st: State): void { this.hq.store.setMeta(`${PREFIX}${key}`, JSON.stringify(st)); }
  private drop(key: string): void { this.hq.store.db.prepare(`DELETE FROM meta WHERE key = ?`).run(`${PREFIX}${key}`); }
}
