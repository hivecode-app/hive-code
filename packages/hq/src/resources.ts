// Resources, stage 1 (memory/projects/agent-company/resources-design.md §4): who holds the memory, the CPU and the disk of each
// machine, by project. On 22/10 four of five failures came from what hq does not run (a project's docker, a CI runner, a
// Gradle daemon left after a build), and nobody knew whose it was. Every 30 seconds, per machine, hq reads the disk, the
// memory and load, `memory.current` / `cpu.stat` of each systemd unit in /sys/fs/cgroup, and `docker stats` / `docker system df`,
// each with a short timeout, and attributes what it finds to a project:
//   company-shift@<id>.service → the shift's task → its project;
//   ci-<project>.slice         → the project (or a run of its id's words: ci-small); the innermost such slice;
//   a docker container         → a standing service of a charter (services.ts), its compose project, or the `resources.map` table of hq.config.json;
//   anything else              → "לא מזוהה", always shown, with the cgroup's name.
// Memory is anon + shmem from `memory.stat` (not `memory.current`, which includes cache) so the holders add up to what "used" says.
// A part that failed to read is "לא נמדד" (`unmeasured`), never "fine" (principle 5). Samples are kept for a few hours.
import { execFile } from './spawner.ts';
import { hostname } from 'node:os';
import type { Hq } from './hq.ts';
import { q } from './nodes.ts';
import { parseBytes } from './disk-watch.ts';
import { BUSY_REASON, keptForOthers, TURN_REASON } from './scheduler.ts';
import type { LeaseView } from './leases.ts';
import type { Throttled } from './memory-limit.ts';
import { readCharter } from './workspace.ts';
import type { Service } from './services.ts';

export const SAMPLE_EVERY_MS = 30_000;
/** What the running shifts held together this lately, they may need again (shiftsMb). */
export const PEAK_MS = 30 * 60_000;
export const KEEP_MS = 6 * 3600_000;
/** A cgroup smaller than this (and not a shift or a CI slice) is not worth a row. */
const MIN_OTHER_MB = 32;
const MB = 1024 ** 2;

export type Kind = 'shift' | 'ci' | 'docker' | 'other';
/** Parts of a machine's reading that can be missing. */
export type Part = 'disk' | 'memory' | 'cgroups' | 'docker' | 'docker-df' | 'threads';

/** cmd: a scope's first command lines, " ;; " between them (an outer .scope only); matched by `cmd:` keys of resources.map. */
/** weight: its cpu.weight, absent when its parent does not share CPU by weight; cwd: the working directories of those commands. */
export interface RawCgroup { path: string; memBytes: number; cpuUsec: number | null; cmd?: string; weight?: number; cwd?: string }
/** Task 2588, from `docker ps`: the labels company-run's docker puts (lease, task, worker), and for one without them the traces of a
 *  task: all of its labels as one text (compose's working dir, a project's own such as `lumo.tree=<worktree>`) and the sources
 *  of its mounts (a worktree in either says whose). */
export interface RawContainer {
  id: string; name: string; memBytes: number; cpuPct: number; compose: string | null;
  lease?: number; task?: number; identity?: string; labels?: string; mounts?: string;
}
export interface Raw {
  mem?: { totalMb: number; availMb: number; load1: number; cpus: number };
  disk?: { pct: number; freeMb: number };
  cgroups?: RawCgroup[];
  containers?: RawContainer[];
  dockerDf?: { type: string; sizeMb: number; reclaimableMb: number }[];
  /** task 2479: threads running or in D, by the cgroup they are in (not its parents) */
  threads?: { path: string; n: number }[];
  /** parts that ran and failed (rc other than "not installed"), or whose output was unreadable */
  unmeasured: Part[];
}

export interface Usage {
  kind: Kind; project: string | null; task: number | null; name: string; memMb: number; cpuPct: number | null;
  /** Task 2479, not stored: what the unreserved watch acts on. unit: the cgroup; shift / lease: whose unit it is; running: its
   *  threads running or in D now (null = not read); weight: its cpu.weight; cwd: where a scope's commands stand. */
  unit?: string; shift?: string; lease?: number; running?: number | null; weight?: number | null; cwd?: string; cmd?: string;
}

// ── The reading script: sections, each with its own timeout, so one slow part costs only itself ──────────────────────────

export const FAST = String.raw`
run() { n=$1; t=$2; shift 2; printf '##%s\n' "$n"; timeout "$t" "$@"; printf '##rc %s %s\n' "$n" "$?"; }
meminfo() { grep -E '^(MemTotal|MemAvailable):' /proc/meminfo && cut -d' ' -f1 /proc/loadavg && nproc; }
cgroups() {
  cd /sys/fs/cgroup || return 1
  find . -mindepth 2 -maxdepth 7 -type d \( -name '*.service' -o -name '*.scope' -o -name 'ci-*.slice' \) 2>/dev/null | while IFS= read -r d; do
    m=''; c=''; a=''; sh=''
    read -r m < "$d/memory.current" 2>/dev/null || continue
    # anon + shmem, not memory.current: that one counts page cache, which the kernel gives back, and so adds up to more than "used"
    while read -r k v; do case $k in anon) a=$v;; shmem) sh=$v;; esac; done < "$d/memory.stat" 2>/dev/null
    [ -n "$a" ] && m=$((a + \${sh:-0}))
    while read -r k v; do [ "$k" = usage_usec ] && c=$v; done < "$d/cpu.stat" 2>/dev/null
    # a scope (an ssh or desktop session) has no name of its own: its first commands say whose it is (resources.map "cmd:").
    # Only an outer one: inside a unit it is never counted on its own.
    x=''; w=''; wd=''
    { read -r w < "$d/cpu.weight"; } 2>/dev/null # no file: the parent does not share CPU by weight (app-shifts.slice)
    # Task 2479: every outer scope with processes, whatever its memory (a load test can hold the machine on little), and where
    # they stand: a worktree in the path says whose task it is, for a session that came in over ssh.
    case $d in */docker-*|*.service/*|*.scope/*) ;; *.scope) if [ -n "$m" ]; then
      n=0; while [ $n -lt 12 ] && read -r p; do n=$((n + 1)); l=$(head -c 300 "/proc/$p/cmdline" 2>/dev/null | tr '\0\t\n' '   '); [ -n "$l" ] && x="$x$l ;; "
        cw=$(readlink "/proc/$p/cwd" 2>/dev/null); case " ;; $wd" in *" ;; $cw ;; "*) ;; *) [ -n "$cw" ] && wd="$wd$cw ;; ";; esac; done < "$d/cgroup.procs" 2>/dev/null
    fi;; esac
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "\${d#./}" "$m" "$c" "$x" "$w" "$wd"
  done
}
# Task 2479: the threads running or in D now, by cgroup. That is what the load is: on 22/11 a load test in a shift held the
# load at 600 on 8 cpus for 16 minutes while its cgroup used one or two cores. grep -s: a thread that ends midway is not an error.
threads() {
  grep -s -H '' /proc/[0-9]*/cgroup /proc/[0-9]*/task/[0-9]*/stat | awk '
    { i = index($0, ":"); f = substr($0, 1, i - 1); l = substr($0, i + 1); split(f, a, "/") }
    f ~ /\/cgroup$/ { if (l ~ /^0::\//) cg[a[3]] = substr(l, 5); next }
    { s = l; sub(/^.*\) /, "", s); st = substr(s, 1, 1); if ((st == "R" || st == "D") && (a[3] in cg)) n[cg[a[3]]]++ }
    END { for (k in n) printf "%s\t%d\n", k, n[k] }'
}
export -f meminfo cgroups threads
run memory 5 bash -c meminfo
run disk 5 df -Pk /
run cgroups 12 bash -c cgroups
run threads 10 bash -c threads
`.replace(/\\\$/g, '$');

/** `docker system df` walks images and volumes: heavy on a big disk, so it is asked every DF_EVERY_MS, not every sample. */
const DF_EVERY_MS = 5 * 60_000;
const dockerScript = (withDf: boolean) => String.raw`
run() { n=$1; t=$2; shift 2; printf '##%s\n' "$n"; timeout "$t" "$@"; printf '##rc %s %s\n' "$n" "$?"; }
run docker-ps 8 docker ps --no-trunc --format '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "company.lease"}}\t{{.Label "company.task"}}\t{{.Label "company.identity"}}\t{{.Labels}}\t{{.Mounts}}'
run docker 15 docker stats --no-stream --format '{{.ID}}\t{{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}'
` + (withDf ? String.raw`run docker-df 20 docker system df --format '{{.Type}}\t{{.Size}}\t{{.Reclaimable}}'
` : '');

type Run = (script: string, timeoutMs: number) => Promise<string>;

/** Splits the sections of a script's output: name → {body, rc}. A section without its `##rc` line never finished. */
export function sections(out: string): Map<string, { body: string; rc: number | null }> {
  const res = new Map<string, { body: string; rc: number | null }>();
  let cur: string | null = null, buf: string[] = [];
  for (const line of out.split('\n')) {
    const rc = /^##rc (\S+) (\d+)$/.exec(line);
    const head = /^##([\w-]+)$/.exec(line);
    if (rc) { if (cur === rc[1]) res.set(cur, { body: buf.join('\n'), rc: Number(rc[2]) }); cur = null; buf = []; }
    else if (head) { if (cur) res.set(cur, { body: buf.join('\n'), rc: null }); cur = head[1]!; buf = []; }
    else if (cur) buf.push(line);
  }
  if (cur) res.set(cur, { body: buf.join('\n'), rc: null });
  return res;
}

const NOT_INSTALLED = 127;

/** FAST and DOCKER outputs → Raw. A part with rc != 0 or unreadable text is `unmeasured`; docker not installed is simply absent. */
export function parseRaw(fast: string | null, docker: string | null): Raw {
  const raw: Raw = { unmeasured: [] };
  const bad = (p: Part) => { if (!raw.unmeasured.includes(p)) raw.unmeasured.push(p); };
  if (fast == null) raw.unmeasured.push('memory', 'disk', 'cgroups', 'threads');
  else {
    const s = sections(fast);
    const mem = s.get('memory');
    if (mem?.rc === 0) {
      const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(mem.body)?.[1] ?? NaN);
      const [load1, cpus] = mem.body.trim().split('\n').slice(-2).map(Number);
      const v = { totalMb: Math.floor(kb('MemTotal') / 1024), availMb: Math.floor(kb('MemAvailable') / 1024), load1: load1 ?? NaN, cpus: cpus ?? NaN };
      if (Object.values(v).every(Number.isFinite)) raw.mem = v; else bad('memory');
    } else bad('memory');
    const disk = s.get('disk');
    const cols = disk?.rc === 0 ? disk.body.trim().split('\n').pop()!.trim().split(/\s+/) : [];
    // Filesystem 1024-blocks Used Available Capacity Mounted-on
    if (cols.length >= 6 && /^\d+%$/.test(cols[4]!)) raw.disk = { pct: parseInt(cols[4]!, 10), freeMb: Math.floor(Number(cols[3]) / 1024) };
    else bad('disk');
    const cg = s.get('cgroups');
    if (cg?.rc === 0 || (cg?.rc === 1 && cg.body.trim())) { // `while read … continue` may leave rc 1 on the last unreadable cgroup
      raw.cgroups = cg.body.split('\n').flatMap((l) => {
        const [path, m, c, x, w, wd] = l.split('\t');
        return path && /^\d+$/.test(m ?? '') ? [{ path, memBytes: Number(m), cpuUsec: /^\d+$/.test(c ?? '') ? Number(c) : null, ...(x?.trim() ? { cmd: x.trim() } : {}),
          ...(/^\d+$/.test(w ?? '') ? { weight: Number(w) } : {}), ...(wd?.trim() ? { cwd: wd.trim() } : {}) }] : [];
      });
    } else bad('cgroups');
    const th = s.get('threads');
    if (th?.rc === 0) {
      raw.threads = th.body.split('\n').flatMap((l) => {
        const [path, n] = l.split('\t');
        return path && /^\d+$/.test(n ?? '') ? [{ path, n: Number(n) }] : [];
      });
    } else bad('threads');
  }
  if (docker != null) {
    const s = sections(docker);
    const ps = s.get('docker-ps'), st = s.get('docker'), df = s.get('docker-df');
    if (ps?.rc !== NOT_INSTALLED && st?.rc !== NOT_INSTALLED) {
      if (ps?.rc === 0 && st?.rc === 0) {
        // `--no-trunc` for the whole mount sources; `docker stats` names a container by the first 12 of its id.
        const info = new Map(ps.body.split('\n').map((l) => l.split('\t')).filter((p) => p[0]).map(([id, compose, lease, task, identity, labels, mounts]) => [id!.slice(0, 12), {
          compose: compose || null,
          ...(/^lease-\d+$/.test(lease ?? '') ? { lease: Number(lease!.slice(6)) } : {}), ...(/^\d+$/.test(task ?? '') ? { task: Number(task) } : {}),
          ...(identity ? { identity } : {}), ...(labels ? { labels } : {}), ...(mounts ? { mounts } : {}),
        }] as const));
        raw.containers = st.body.split('\n').flatMap((l) => {
          const [id, name, mem, cpu] = l.split('\t');
          if (!id || !name) return [];
          // "0B / 0B" is a real zero (a stopped-looking container); text that is not a size at all is a failed read, not a zero.
          if (!/^[\d.]+\s*[kKMGT]?i?B\b/.test(mem ?? '') || Number.isNaN(parseFloat(cpu ?? ''))) { bad('docker'); return []; }
          return [{ id, name, memBytes: parseBytes(mem!), cpuPct: parseFloat(cpu!), compose: null, ...info.get(id.slice(0, 12)) }];
        });
      } else bad('docker');
      if (df?.rc === 0) {
        raw.dockerDf = df.body.split('\n').flatMap((l) => {
          const [type, size, rec] = l.split('\t');
          return type && size ? [{ type, sizeMb: Math.round(parseBytes(size) / MB), reclaimableMb: Math.round(parseBytes(rec ?? '') / MB) }] : [];
        });
      } else if (df) bad('docker-df'); // not asked this time (see DF_EVERY_MS) is not a failure
    }
  } else bad('docker');
  return raw;
}

// ── Attribution ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface AttrCtx {
  /** shift id → its task and project (a shift without a task: the identity's project, else null) */
  shift: (id: string) => { task: number | null; project: string | null; title?: string | null } | null;
  /** project ids of org.yaml */
  projects: ReadonlySet<string>;
  /** resources.map: an exact name (a cgroup's last segment, a container, a compose project) → project id. A key `<machine>:<name>`
   *  holds on that machine only and wins over the bare name (user@1000.service is the owner's desktop on the laptop, not elsewhere);
   *  a key `cmd:<text>` (or `<machine>:cmd:<text>`) takes a scope whose command lines contain the text (a session has no stable name).
   *  Order: names (the machine's, then bare), then commands (the machine's, then bare), then the defaults. */
  map: Readonly<Record<string, string>>;
  /** docker was read: its containers are counted from `docker stats`, so their scopes in the cgroup tree are not counted again */
  dockerRead: boolean;
  /** lease number → its task and project: company-run's scope (`company-run-lease-N.scope`) is the work of that task */
  lease?: (id: number) => { task: number | null; project: string | null; title?: string | null; class: string } | null;
  /** Task 3074: a container's name → the project whose standing service it is on this machine (a charter's `services:`); null = none */
  service?: (name: string) => string | null;
}

/** Pseudo-project for what is not a project of org.yaml but is known: the owner's own Claude sessions. */
export const OWNER_SESSIONS = 'owner-sessions';
/** Pseudo-project for the shared browser (Chrome, its Playwright and its screen): a row of its own, not "the company" (task 2223).
 *  Its units are named per machine in `resources.map` (`"chrome-personal.service": "browser"`). */
export const BROWSER = 'browser';
/** What the company runs on a machine by the unit's own name (hq's user, the browser, a deploy runner) is per machine:
 *  `resources.map` in hq.config.json. The default knows only the owner's remote sessions. */
const DEFAULT_PATTERNS: [RegExp, string][] = [[/^claude-remote@.+\.service$/, OWNER_SESSIONS]];
/** Project of a unit by default, from its last path segment. */
const defaultOf = (last: string): string | null => DEFAULT_PATTERNS.find(([re]) => re.test(last))?.[1] ?? null;
/** The company's own project: a shift with no task and no project (a permanent worker, the manager) is the company's. */
const COMPANY = 'agent-company';

const UNIT = /\.(service|scope)$/;
const CI_SLICE = /^ci-.+\.slice$/;

/** Raw cgroups and containers → rows. The cgroup tree is nested: only the outermost unit of a kind is counted, never a unit and its children. */
export function attribute(raw: Raw, ctx: AttrCtx, prev: Map<string, { usec: number; at: number; sig?: string }>, machine: string, now: number): Usage[] {
  const out: Usage[] = [];
  const byName = (n: string) => ctx.map[`${machine}:${n}`] ?? ctx.map[n];
  const byCmd = (cmd: string | undefined) => {
    if (!cmd) return null;
    let hit: string | null = null;
    for (const [k, v] of Object.entries(ctx.map)) {
      const m = /^(?:(.+?):)?cmd:(.+)$/.exec(k);
      if (!m || !cmd.includes(m[2]!)) continue;
      if (m[1] === machine) return v;
      if (m[1] === undefined) hit ??= v;
    }
    return hit;
  };
  const mapped = (names: (string | null | undefined)[], cmd?: string) => {
    for (const n of names) if (n && byName(n)) return byName(n)!;
    const c = byCmd(cmd);
    if (c) return c;
    for (const n of names) { const d = n && defaultOf(n.split('/').pop()!); if (d) return d; }
    return null;
  };
  /** sig: what was taken out of usec (the inner CI slices); when it changes, the last reading is not comparable. */
  const cpuOf = (path: string, usec: number | null, sig?: string): number | null => {
    if (usec == null) return null;
    const key = `${machine}\0${path}`;
    const was = prev.get(key);
    prev.set(key, { usec, at: now, ...(sig ? { sig } : {}) });
    return was && was.sig === sig && now > was.at && usec >= was.usec ? Math.round(((usec - was.usec) / 1000 / (now - was.at)) * 1000) / 10 : null;
  };
  // A unit that holds shifts or CI slices (hq runs shifts as user units: user@1000.service/app.slice/company-shift@X.service) already
  // contains their memory: only its remainder is its own, never the whole again.
  // Task 2477: company-run's scope sits beside the shift, not inside it (user@1001.service/app.slice/company-run-lease-N.scope),
  // and with it what the command started (a Gradle daemon): the lease says whose it is.
  const counted = (raw.cgroups ?? []).filter((c) => /(^|\/)(company-shift@.+\.service|company-run-lease-\d+\.scope|ci-.+\.slice)$/.test(c.path));
  // Task 2479: a unit's running threads are those in it and below it, less what is counted on its own inside it.
  const running = (path: string, inside: RawCgroup[] = []): number | null => (raw.threads ? raw.threads.reduce((n, t) =>
    n + ((t.path === path || t.path.startsWith(`${path}/`)) && !inside.some((x) => t.path === x.path || t.path.startsWith(`${x.path}/`)) ? t.n : 0), 0) : null);
  const act = (c: RawCgroup, inside?: RawCgroup[]) => ({ unit: c.path, running: running(c.path, inside), weight: c.weight ?? null, ...(c.cwd ? { cwd: c.cwd } : {}), ...(c.cmd ? { cmd: c.cmd } : {}) });
  // Task 3273: a CI slice's project. Its name, `ci-<slug>.slice`: resources.map, then a project id, then a run of whole words of
  // exactly one project id (ci-small → small-apps, ci-company → agent-company). Two projects with that run: not guessed. A slice
  // is named by whoever set up the runner for a project, so a word of one project's id is that project's (ci-he → voice-bot too).
  // Not from the runners inside: on ci-host their folders are another user's, and some have none (gha-runner-ci-host@a).
  const ciOwner = (last: string): string | null => {
    const slug = last.slice(3, -'.slice'.length);
    const hit = mapped([last, slug]) ?? (ctx.projects.has(slug) ? slug : null);
    if (hit) return hit;
    const words = (id: string) => `-${id}-`.includes(`-${slug}-`);
    const some = [...ctx.projects].filter(words);
    return some.length === 1 ? some[0]! : null;
  };
  const ciSlices = (raw.cgroups ?? []).filter((c) => CI_SLICE.test(c.path.split('/').pop()!)).map((c) => ({ c, path: c.path, project: ciOwner(c.path.split('/').pop()!) }));
  for (const c of raw.cgroups ?? []) {
    const seg = c.path.split('/');
    const last = seg[seg.length - 1]!;
    const memMb = Math.round((c.memBytes / MB) * 10) / 10;
    const shiftAt = seg.findIndex((s) => /^company-shift@.+\.service$/.test(s));
    const ciAt = seg.findIndex((s) => /^ci-.+\.slice$/.test(s));
    const dockerAt = seg.findIndex((s) => /^docker-[0-9a-f]{12,}\.scope$/.test(s));
    const leaseAt = seg.findIndex((s) => /^company-run-lease-\d+\.scope$/.test(s));
    if (leaseAt >= 0 && shiftAt < 0) {
      if (leaseAt !== seg.length - 1) continue;
      const lease = Number(/(\d+)\.scope$/.exec(last)![1]);
      const hit = ctx.lease?.(lease);
      out.push({ kind: 'shift', project: hit ? (hit.project ?? COMPANY) : null, task: hit?.task ?? null, name: hit ? `${hit.class} של ${hit.title ? `עבודה על ${hit.title}` : 'עבודה'}` : c.path, memMb, cpuPct: cpuOf(c.path, c.cpuUsec), ...act(c), lease });
    } else if (shiftAt >= 0) {
      if (shiftAt !== seg.length - 1) continue;
      const id = /^company-shift@(.+)\.service$/.exec(last)![1]!;
      const hit = ctx.shift(id);
      out.push({ kind: 'shift', project: hit ? (hit.project ?? COMPANY) : null, task: hit?.task ?? null, name: hit ? (hit.title ? `עבודה על ${hit.title}` : 'עבודה') : c.path, memMb, cpuPct: cpuOf(c.path, c.cpuUsec), ...act(c), shift: id });
    } else if (ciAt >= 0) {
      if (!CI_SLICE.test(last)) continue; // a unit inside a slice is the slice's
      // Task 3273: systemd nests a slice by the dashes in its name (ci-lumo-bot.slice sits in ci-lumo.slice), so the innermost
      // slice with an owner holds its memory, and an outer one counts only what is left. A slice with no owner under another
      // slice is the outer one's.
      const project = ciOwner(last);
      if (!project && seg.slice(0, -1).some((s) => CI_SLICE.test(s))) continue;
      const owned = ciSlices.filter((x) => x.path.startsWith(`${c.path}/`) && x.project);
      const inner = owned.filter((x) => !owned.some((y) => y !== x && x.path.startsWith(`${y.path}/`))).map((x) => x.c);
      const own = Math.max(0, memMb - Math.round((inner.reduce((n, x) => n + x.memBytes, 0) / MB) * 10) / 10);
      // the CPU of the inner slices is theirs too: their rows read it
      const usec = c.cpuUsec == null || inner.some((x) => x.cpuUsec == null) ? null : c.cpuUsec - inner.reduce((n, x) => n + x.cpuUsec!, 0);
      // an inner slice that started again (its counter went down) left what it used in the outer's: not comparable either
      const reset = inner.some((x) => x.cpuUsec != null && x.cpuUsec < (prev.get(`${machine}\0${x.path}`)?.usec ?? 0));
      const cpuPct = cpuOf(c.path, usec, inner.length ? inner.map((x) => x.path).join('\n') + (reset ? '\n!' : '') : undefined);
      const a = act(c, inner);
      // only the parent of owned slices (ci-voice.slice), with nothing of its own running: they are the rows
      if (inner.length && own < MIN_OTHER_MB && (cpuPct ?? 0) < 1 && !a.running) continue;
      out.push({ kind: 'ci', project, task: null, name: project ? `בדיקות של ${project}` : c.path, memMb: own, cpuPct, ...a });
    } else if (dockerAt >= 0) {
      if (ctx.dockerRead) continue;
      if (dockerAt === seg.length - 1) out.push({ kind: 'docker', project: null, task: null, name: c.path, memMb, cpuPct: cpuOf(c.path, c.cpuUsec) });
    } else if (UNIT.test(last) && seg.findIndex((s) => UNIT.test(s)) === seg.length - 1) {
      const project = mapped([last, c.path], c.cmd);
      const inside = counted.filter((x) => x.path.startsWith(`${c.path}/`) && !counted.some((y) => y !== x && x.path.startsWith(`${y.path}/`)));
      const own = Math.max(0, memMb - Math.round((inside.reduce((n, x) => n + x.memBytes, 0) / MB) * 10) / 10);
      // A scope's CPU is read whatever its memory (task 2479): a load test can hold the machine on little memory.
      const cpuPct = cpuOf(c.path, c.cpuUsec);
      const a = act(c, inside);
      const busy = !inside.length && ((cpuPct ?? 0) >= 100 || (a.running ?? 0) >= 8);
      if (project || own >= MIN_OTHER_MB || busy) out.push({ kind: 'other', project, task: null, name: inside.length ? `${c.path} (בלי העבודות והבדיקות שבתוכו)` : c.path, memMb: own, cpuPct, ...a });
    }
  }
  for (const k of raw.containers ?? []) {
    // A standing service is its project's, by its charter, and its row is named by the container alone (view() finds it so).
    const svc = ctx.service?.(k.name) ?? null;
    const project = svc ?? mapped([k.name, k.compose]) ?? (k.compose && ctx.projects.has(k.compose) ? k.compose : null);
    out.push({ kind: 'docker', project, task: null, name: k.compose && !svc ? `${k.name} (${k.compose})` : k.name, memMb: Math.round((k.memBytes / MB) * 10) / 10, cpuPct: k.cpuPct });
  }
  return out;
}

// ── Machines ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Machine {
  /** `local` for this one, else the node's / witness's name */
  name: string;
  /** null = not to be read now (a node that is off or down); `why` says it */
  run: Run | null;
  why?: string;
}

function localRun(script: string, timeoutMs: number): Promise<string> {
  return new Promise((res, rej) => execFile('bash', ['-c', script], { timeout: timeoutMs, maxBuffer: 8 << 20 }, (e, out) => (e && !out ? rej(e) : res(String(out)))));
}

/** ssh to a witness host (no master), the same way probes.ts reaches it. */
function sshRun(ssh: string, identityFile: string | null): Run {
  return (script, timeoutMs) => new Promise((res, rej) => {
    const args = [...(identityFile ? ['-i', identityFile] : []), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', ssh, `bash -c ${q(script)}`];
    execFile('ssh', args, { timeout: timeoutMs, maxBuffer: 8 << 20 }, (e, out) => (e && !out ? rej(e) : res(String(out))));
  });
}

export interface MachineView {
  name: string;
  label: string;
  /** false = no reading yet, or an old one: nothing below is a measurement of now */
  measured: boolean;
  at: number | null;
  error: string | null;
  unmeasured: Part[];
  mem: { total_mb: number; avail_mb: number; used_mb: number } | null;
  load1: number | null;
  cpus: number | null;
  /** Task 2278: cpus idle on average over the last minute, as reserve's gate reads them; null = not known */
  cpu_free: number | null;
  disk: { pct: number; free_mb: number } | null;
  docker_df: { type: string; size_mb: number; reclaimable_mb: number }[] | null;
  /** who holds what, by project, biggest first; project null = לא מזוהה */
  holders: { project: string | null; name: string; mem_mb: number; cpu_pct: number | null; count: number; kinds: Kind[] }[];
  /** the unidentified, one row each, with their cgroup / container name */
  unidentified: { kind: Kind; name: string; mem_mb: number }[];
  /** Task 3074: the standing services of the charters on this machine; running null = docker not read now, so not known */
  services: { name: string; project: string; port: number | null; what: string | null; running: boolean | null; mem_mb: number | null }[];
}

/** A task held back for the machine: for whom it waits (a sentence) and in how many minutes it is expected to start; null = not known. */
export interface WaitingTask { task: number; ref: string | null; title: string; project: string | null; waiting_min: number; waiting_for: string | null; eta_min: number | null }
export interface ResourcesView { at: number; machines: MachineView[]; waiting: WaitingTask[]; leases: LeaseView[];
  /** the workers of `local` that the kernel slows down for memory now (memory-limit.ts) */
  throttled: Throttled[] }

export class Resources {
  private hq: Hq;
  /** Replaced in tests. */
  machines: () => Machine[];
  private prev = new Map<string, { usec: number; at: number; sig?: string }>();
  private dfAt = new Map<string, number>();
  private label: string;
  /** Task 2479: each machine's newest reading as read, with what is not stored (the unit, its threads); the unreserved watch's. */
  private latest = new Map<string, { at: number; load1: number | null; cpus: number | null; rows: Usage[]; paths: Set<string>; containers: RawContainer[] | null }>();
  /** The memory of each shift at the readings of the last PEAK_MS, oldest first (shiftsMb). */
  private past = new Map<string, { at: number; mb: Map<string, number> }[]>();

  constructor(hq: Hq, machines?: () => Machine[]) {
    this.hq = hq;
    this.label = hostname();
    this.machines = machines ?? (() => {
      const w = hq.cfg.probeWitness;
      const nodes = hq.nodes.list.map((n): Machine => (n.status?.up ? { name: n.def.name, run: (s, t) => n.exec(`bash -c ${q(s)}`, undefined, t) }
        : { name: n.def.name, run: null, why: n.status?.error ?? 'כבוי או שלא נבדק' }));
      // Task 2479: the witness is ci-host, and so is a node. Read twice under one name, two readings a second apart became each
      // other's CPU baseline (a shift there "used" 47,000%). The node's reading is the machine's; the witness only stands in
      // while the node is down.
      const witness = w && !nodes.some((n) => n.name === (w.name ?? 'witness') && n.run) ? [{ name: w.name ?? 'witness', run: sshRun(w.ssh, w.identityFile) }] : [];
      return [{ name: 'local', run: localRun }, ...nodes.filter((n) => !witness.some((x) => x.name === n.name)), ...witness];
    });
  }

  /** Task 3074: every standing service in the charters (`services:`), its machine resolved: its own, else the charter's, else here. */
  services(): Service[] {
    const out: Service[] = [];
    for (const p of this.hq.projects()) {
      const ch = readCharter(this.hq.cfg.companyDir, p.id);
      for (const d of ch?.services ?? []) out.push({ ...d, project: p.id, machine: d.machine ?? ch!.machine ?? 'local' });
    }
    return out;
  }

  /** The standing services on a machine: named in the charter by hq's name for it (`local`, a node), or for hq's own server
   *  also by its host name (`hq-host`, as charters write `machine:`). all: services() already read, for a loop over machines. */
  servicesOn(machine: string, all: Service[] = this.services()): Service[] {
    return all.filter((s) => s.machine === machine || s.machine === this.labelOf(machine));
  }

  private ctx(dockerRead: boolean, machine: string): AttrCtx {
    const { db } = this.hq.store;
    const q1 = db.prepare(`SELECT s.task_id AS task, COALESCE(t.project, i.project) AS project, t.title AS title FROM shifts s
      LEFT JOIN tasks t ON t.id = s.task_id LEFT JOIN identities i ON i.id = s.identity WHERE s.id = ?`);
    const q2 = db.prepare(`SELECT l.task AS task, COALESCE(l.project, t.project) AS project, t.title AS title, l.class AS class FROM leases l
      LEFT JOIN tasks t ON t.id = l.task WHERE l.id = ?`);
    return {
      shift: (id) => (q1.get(id) as { task: number | null; project: string | null; title: string | null } | undefined) ?? null,
      projects: new Set(this.hq.projects().map((p) => p.id)),
      map: this.hq.cfg.resources.map,
      dockerRead,
      lease: (id) => (q2.get(id) as { task: number | null; project: string | null; title: string | null; class: string } | undefined) ?? null,
      service: (() => { const on = this.servicesOn(machine); return (name: string) => on.find((s) => s.name === name)?.project ?? null; })(),
    };
  }

  /** One reading of every machine, in parallel. Never throws: a machine that fails is stored as not measured. */
  async sample(): Promise<void> {
    await Promise.all(this.machines().map((m) => this.sampleOne(m).catch((e: Error) => (this.latest.delete(m.name), this.store(m.name, { unmeasured: ['memory', 'disk', 'cgroups', 'docker'] }, [], e.message)))));
  }

  private async sampleOne(m: Machine): Promise<void> {
    if (!m.run) { this.latest.delete(m.name); return this.store(m.name, { unmeasured: ['memory', 'disk', 'cgroups', 'docker'] }, [], m.why ?? 'לא נקרא'); }
    const now0 = this.hq.store.now();
    const withDf = now0 - (this.dfAt.get(m.name) ?? 0) >= DF_EVERY_MS;
    if (withDf) this.dfAt.set(m.name, now0);
    const [fast, docker] = await Promise.all([m.run(FAST, 30_000).catch((e: Error) => e), m.run(dockerScript(withDf), 40_000).catch((e: Error) => e)]);
    const err = (v: string | Error) => (v instanceof Error ? v : null);
    const raw = parseRaw(err(fast) ? null : (fast as string), err(docker) ? null : (docker as string));
    if (err(docker) && !err(fast)) raw.unmeasured = [...new Set([...raw.unmeasured, 'docker' as Part])];
    const error = err(fast) ? err(fast)!.message.slice(0, 300) : null;
    const at = this.hq.store.now();
    const rows = attribute(raw, this.ctx(!!raw.containers, m.name), this.prev, m.name, at);
    // Units that are gone (a shift that ended) leave the CPU baseline too.
    const live = new Set((raw.cgroups ?? []).map((c) => `${m.name}\0${c.path}`));
    for (const k of this.prev.keys()) if (k.startsWith(`${m.name}\0`) && !live.has(k)) this.prev.delete(k);
    if (!withDf && !raw.dockerDf) raw.dockerDf = this.lastDf(m.name); // not asked this time: the last answer stays
    this.store(m.name, raw, rows, error);
    if (!error && raw.cgroups) {
      // docker not installed is no containers; docker that did not answer is not known (null)
      const containers = raw.unmeasured.includes('docker') ? null : raw.containers ?? [];
      this.latest.set(m.name, { at, load1: raw.mem?.load1 ?? null, cpus: raw.mem?.cpus ?? null, rows, paths: new Set(raw.cgroups.map((c) => c.path)), containers });
      this.past.set(m.name, [...(this.past.get(m.name) ?? []).filter((p) => p.at >= at - PEAK_MS), { at, mb: new Map(rows.flatMap((u) => (u.shift != null ? [[u.shift, u.memMb] as const] : []))) }]);
    } else this.latest.delete(m.name);
  }

  /** The newest reading of a machine's units, if it was read whole (cgroups) in the last 3 samples; null = not known now.
   *  paths: every cgroup that exists, also those too small or quiet for a row; containers: the running ones (null = docker not read). */
  units(machine: string): { at: number; load1: number | null; cpus: number | null; rows: Usage[]; paths: Set<string>; containers: RawContainer[] | null } | null {
    const r = this.latest.get(machine);
    return r && this.hq.store.now() - r.at <= 3 * SAMPLE_EVERY_MS ? r : null;
  }

  /** What these shifts hold on a machine by the newest reading, and the most they held together in the last PEAK_MS (0 when hq just started). */
  shiftsMb(machine: string, ids: ReadonlySet<string>): { now: Map<string, number>; peakMb: number } {
    const now = this.units(machine) ? this.past.get(machine)?.at(-1)?.mb : undefined;
    const sum = (mb: ReadonlyMap<string, number>) => [...mb].reduce((n, [id, x]) => n + (ids.has(id) ? x : 0), 0);
    return { now: new Map(now), peakMb: Math.max(0, ...(this.past.get(machine) ?? []).filter((p) => p.at >= this.hq.store.now() - PEAK_MS).map((p) => sum(p.mb))) };
  }

  /** Runs a short script on a machine hq reads (here, a node, the witness): the unreserved watch's priority change. */
  async exec(machine: string, script: string, timeoutMs = 15_000): Promise<string> {
    const m = this.machines().find((x) => x.name === machine);
    if (!m?.run) throw new Error(m ? (m.why ?? 'לא נקרא') : `אין מכונה ${machine}`);
    return m.run(script, timeoutMs);
  }

  /** The label of a machine, as the app shows it. */
  labelOf(machine: string): string { return machine === 'local' ? this.label : machine; }

  private lastDf(machine: string): Raw['dockerDf'] {
    const r = this.hq.store.db.prepare(`SELECT docker_df FROM resource_machine WHERE machine = ? ORDER BY at DESC LIMIT 1`).get(machine) as { docker_df: string | null } | undefined;
    return r?.docker_df ? JSON.parse(r.docker_df) : undefined;
  }

  private store(machine: string, raw: Raw, rows: Usage[], error: string | null): void {
    const { db } = this.hq.store;
    const at = this.hq.store.now();
    db.transaction(() => {
      db.prepare(`INSERT OR REPLACE INTO resource_machine (at, machine, error, mem_total_mb, mem_avail_mb, load1, cpus, disk_pct, disk_free_mb, unmeasured, docker_df)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(at, machine, error, raw.mem?.totalMb ?? null, raw.mem?.availMb ?? null, raw.mem?.load1 ?? null, raw.mem?.cpus ?? null,
        raw.disk?.pct ?? null, raw.disk?.freeMb ?? null, JSON.stringify(raw.unmeasured), raw.dockerDf ? JSON.stringify(raw.dockerDf) : null);
      const ins = db.prepare(`INSERT INTO resource_usage (at, machine, kind, project, task, name, mem_mb, cpu_pct) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const r of rows) ins.run(at, machine, r.kind, r.project, r.task, r.name, r.memMb, r.cpuPct);
    })();
  }

  /** What is past KEEP_MS goes once an hour (hq.ts), oldest first in steps. With every sample it was a few old pages to read from the
   *  disk inside the sample's transaction, every 30 seconds for each machine, and up to 630ms of a frozen hq. */
  async prune(): Promise<void> {
    await this.hq.store.pruneOldest('resource_usage', KEEP_MS);
    await this.hq.store.pruneOldest('resource_machine', KEEP_MS);
  }

  /** The newest reading of each machine, grouped by project. A reading older than 3 samples counts as not measured. */
  view(): ResourcesView {
    const { db } = this.hq.store;
    const now = this.hq.store.now();
    const names = [...new Set([...this.machines().map((m) => m.name), ...(db.prepare(`SELECT DISTINCT machine FROM resource_machine`).all() as { machine: string }[]).map((r) => r.machine)])];
    const allServices = this.services();
    const machines: MachineView[] = names.map((name) => {
      const label = name === 'local' ? this.label : name;
      const r = db.prepare(`SELECT * FROM resource_machine WHERE machine = ? ORDER BY at DESC LIMIT 1`).get(name) as
        { at: number; error: string | null; mem_total_mb: number | null; mem_avail_mb: number | null; load1: number | null; cpus: number | null;
          disk_pct: number | null; disk_free_mb: number | null; unmeasured: string; docker_df: string | null } | undefined;
      const declared = this.servicesOn(name, allServices);
      const services = (known: boolean, rows: { kind: Kind; name: string; mem_mb: number }[]) => declared.map((s) => {
        const row = rows.find((u) => u.kind === 'docker' && u.name === s.name);
        return { name: s.name, project: s.project, port: s.port, what: s.what, running: known ? !!row : null, mem_mb: row?.mem_mb ?? null };
      });
      if (!r) return { name, label, measured: false, at: null, error: 'עוד לא נקרא (אין קריאה אחת שנשמרה)', unmeasured: ['memory', 'disk', 'cgroups', 'docker'], mem: null, load1: null, cpus: null, cpu_free: null, disk: null, docker_df: null, holders: [], unidentified: [], services: services(false, []) };
      // threads: only the unreserved watch reads them, and the app shows no figure that would be missing
      const unmeasured = (JSON.parse(r.unmeasured) as Part[]).filter((p) => p !== 'threads');
      const stale = now - r.at > 3 * SAMPLE_EVERY_MS;
      const rows = db.prepare(`SELECT kind, project, name, mem_mb, cpu_pct FROM resource_usage WHERE machine = ? AND at = ?`).all(name, r.at) as
        { kind: Kind; project: string | null; name: string; mem_mb: number; cpu_pct: number | null }[];
      const by = new Map<string, MachineView['holders'][number]>();
      for (const u of rows) {
        const key = u.project ?? '';
        const h = by.get(key) ?? { project: u.project, name: u.project ? (u.project === OWNER_SESSIONS ? `הסשנים של ${this.hq.mailbox.names.owner.name}` : u.project === BROWSER ? 'הדפדפן' : this.hq.projectName(u.project)) : 'לא מזוהה', mem_mb: 0, cpu_pct: null, count: 0, kinds: [] };
        h.mem_mb = Math.round((h.mem_mb + u.mem_mb) * 10) / 10;
        if (u.cpu_pct != null) h.cpu_pct = Math.round(((h.cpu_pct ?? 0) + u.cpu_pct) * 10) / 10;
        h.count++;
        if (!h.kinds.includes(u.kind)) h.kinds.push(u.kind);
        by.set(key, h);
      }
      return {
        name, label, measured: !stale && !r.error, at: r.at, error: stale ? `אין קריאה חדשה מ-${new Date(r.at).toISOString().slice(11, 19)}` : r.error, unmeasured,
        mem: r.mem_total_mb != null ? { total_mb: r.mem_total_mb, avail_mb: r.mem_avail_mb!, used_mb: r.mem_total_mb - r.mem_avail_mb! } : null,
        load1: r.load1, cpus: r.cpus, cpu_free: this.cpuFree(name), disk: r.disk_pct != null ? { pct: r.disk_pct, free_mb: r.disk_free_mb! } : null,
        docker_df: r.docker_df ? (JSON.parse(r.docker_df) as { type: string; sizeMb: number; reclaimableMb: number }[]).map((d) => ({ type: d.type, size_mb: d.sizeMb, reclaimable_mb: d.reclaimableMb })) : null,
        holders: [...by.values()].sort((a, b) => b.mem_mb - a.mem_mb),
        unidentified: rows.filter((u) => !u.project).sort((a, b) => b.mem_mb - a.mem_mb).map((u) => ({ kind: u.kind, name: u.name, mem_mb: u.mem_mb })),
        // docker not read, or an old reading: whether it runs is not known (principle 5), not "down"
        services: services(!stale && !r.error && !unmeasured.includes('docker'), rows),
      };
    });
    const { scheduler } = this.hq;
    const slots = scheduler.slots();
    const local = machines.find((m) => m.name === 'local');
    const turn = { waiting_for: 'משימה דחופה אחרת עולה עכשיו', eta_min: null };
    const busyFor = { load: this.busy(local, 'load'), memory: this.busy(local, 'memory') };
    const waiting = scheduler.queue().map((t) => ({ t, why: scheduler.waitReason(t, slots) })).filter(({ why }) => why === BUSY_REASON || why === TURN_REASON)
      .map(({ t, why }) => ({ t, busy: why === TURN_REASON ? turn : busyFor[scheduler.heldFor(t, slots)] }))
      .map(({ t, busy }): WaitingTask => ({ task: t.id, ref: t.ref ?? null, title: t.title, project: t.project ?? null, waiting_min: Math.max(0, Math.round((now - (t.created_at ?? now)) / 60_000)), waiting_for: busy.waiting_for, eta_min: busy.eta_min }));
    return { at: now, machines, waiting, leases: this.hq.leases.active(), throttled: this.hq.memoryLimit.throttled() };
  }

  private cpuFree(machine: string): number | null {
    const c = this.hq.leases.cpuNow(machine);
    return c ? Math.round((c.idlePct / 100) * c.cpus * 10) / 10 : null;
  }

  /**
   * What a task held back for the machine waits for, in his words. Memory: who holds the most. Load: who uses the most CPU, and no
   * estimate. An estimate only when the holder is a project that holds a lease on the machine: the lease's expected end is then
   * that holder's; for an unidentified one, or any other, hq has no honest estimate and says none.
   */
  busy(local: MachineView | undefined = this.view().machines.find((m) => m.name === 'local'), why: 'memory' | 'load' = this.hq.scheduler.slots().pressure === 'load' ? 'load' : 'memory'): { reason: 'memory' | 'load'; waiting_for: string | null; eta_min: number | null } {
    const gb = (mb: number) => `${(mb / 1024).toFixed(1)}GB`;
    const holders = local?.measured ? local.holders : [];
    if (why === 'load') {
      const top = [...holders].filter((h) => h.cpu_pct != null).sort((a, b) => b.cpu_pct! - a.cpu_pct!)[0];
      return { reason: 'load', waiting_for: top ? `${top.project ? top.name : 'צרכן לא מזוהה'} משתמש ב-${Math.round(top.cpu_pct!)}% מעבד` : null, eta_min: null };
    }
    const slots = this.hq.scheduler.slots();
    if (keptForOthers(this.hq.cfg, slots)) return { reason: 'memory', waiting_for: `${gb(slots.heldMb!)} שמורים לבדיקות, לבניות ולעובדים שכבר רצים`, eta_min: null };
    const top = holders[0];
    const next = this.hq.leases.nextFree('local');
    const who = top ? (top.project ? `${top.name} מחזיק ${gb(top.mem_mb)}` : `צרכן לא מזוהה מחזיק ${gb(top.mem_mb)}`) : null;
    return { reason: 'memory', waiting_for: who, eta_min: next && top?.project && next.project === top.project ? next.eta_min : null };
  }

  /** "מי מחזיק" in a line, for the machine `local`: `לומו 6.1GB · החברה 9GB · לא מזוהה 3GB (name)`. null = nothing read. */
  holdersLine(machine = 'local', top = 5): string | null {
    const m = this.view().machines.find((x) => x.name === machine);
    if (!m) return null;
    if (!m.measured || !m.at) return 'לא נמדד: אין קריאה עדכנית של הפרויקטים';
    const gb = (mb: number) => `${(mb / 1024).toFixed(1)}GB`;
    const miss = m.unmeasured.filter((p) => p === 'cgroups' || p === 'docker');
    const lines = m.holders.slice(0, top).map((h) => (h.project
      ? `${h.name} ${gb(h.mem_mb)}`
      : `לא מזוהה ${gb(h.mem_mb)} (${m.unidentified.slice(0, 2).map((u) => u.name).join(', ')})`));
    if (miss.length) lines.push(`לא נמדד: ${miss.join(', ')}`);
    return lines.length ? lines.join(' · ') : null;
  }

  /** `, 6 לשוניות: 4 של עבודות, 1 של רן, 1 לא ידועה` for the browser's row; empty before hq read Chrome. */
  private tabsNote(): string {
    const t = this.hq.browserTabs.summary();
    if (!t) return '';
    const parts = [t.agent && `${t.agent} של עבודות`, t.person && `${t.person} של ${this.hq.mailbox.names.owner.name}`,
      t.orphan && `${t.orphan} בלי בעלים`, t.unknown && `${t.unknown} לא ידועות`].filter(Boolean);
    return `, ${t.open === 1 ? 'לשונית אחת' : `${t.open} לשוניות`}${parts.length ? `: ${parts.join(', ')}` : ''}`;
  }

  /** The worker's tool: short lines per machine, who holds what by project, who waits. */
  text(): string {
    const v = this.view();
    const gb = (mb: number) => `${(mb / 1024).toFixed(1)}`;
    const lines: string[] = [];
    for (const m of v.machines) {
      if (!m.at) { lines.push(`${m.label}: לא נמדד (אין קריאה עדיין)`); continue; }
      const head = [
        m.mem ? `זיכרון ${gb(m.mem.used_mb)} מתוך ${gb(m.mem.total_mb)}GB` : 'זיכרון: לא נמדד',
        m.load1 != null && m.cpus ? `עומס ${m.load1.toFixed(1)} על ${m.cpus} ליבות${m.cpu_free != null ? `, פנויות ${m.cpu_free.toFixed(1)} בדקה האחרונה` : ''}` : 'עומס: לא נמדד',
        m.disk ? `דיסק ${m.disk.pct}% (פנוי ${gb(m.disk.free_mb)}GB)` : 'דיסק: לא נמדד',
      ].join(' · ');
      lines.push(`${m.label}${m.measured ? '' : ` (לא נמדד עכשיו: ${m.error ?? 'בלי פרטים'})`}: ${head}`);
      const miss = m.unmeasured.filter((p) => p !== 'memory' && p !== 'disk');
      if (miss.length) lines.push(`  לא נמדד: ${miss.join(', ')}`);
      for (const h of m.holders.slice(0, 6)) {
        const tabs = h.project === BROWSER && m.name === 'local' ? this.tabsNote() : '';
        lines.push(`  ${h.project ? h.name : 'לא מזוהה'}: ${gb(h.mem_mb)}GB${h.cpu_pct != null ? `, מעבד ${h.cpu_pct}%` : ''} (${h.count} ${h.kinds.join('/')})${tabs}`);
      }
      for (const u of m.unidentified.slice(0, 4)) lines.push(`  לא מזוהה · ${u.name} · ${gb(u.mem_mb)}GB`);
      for (const s of m.services) {
        const state = s.running == null ? 'לא נמדד' : s.running ? (s.mem_mb != null ? `רץ, ${gb(s.mem_mb)}GB` : 'רץ') : 'לא רץ';
        lines.push(`  שירות קבוע · ${s.name} של ${this.hq.projectName(s.project)}${s.port ? `, פורט ${s.port}` : ''}${s.what ? ` (${s.what})` : ''}: ${state}`);
      }
      if (m.docker_df?.length) lines.push(`  docker בדיסק: ${m.docker_df.map((d) => `${d.type} ${gb(d.size_mb)}GB`).join(', ')}`);
    }
    if (v.throttled.length) lines.push(`מואטים בגלל זיכרון: ${v.throttled.map((t) => `${t.name} (${gb(t.mem_mb)}GB, ${t.since_min} דקות)`).join(' · ')}`);
    if (v.waiting.length) lines.push(`מחכים למקום: ${v.waiting.map((w) => `${w.ref ?? `#${w.task}`} ${w.title} (${w.waiting_min} דקות)`).join(' · ')}`);
    else lines.push('אף אחד לא מחכה למקום.');
    // Task 2278: a worker that waits for a lease sees here for what: the lease before it, the memory or the CPU.
    const queued = v.leases.filter((l) => l.state === 'queued');
    if (queued.length) lines.push(`הזמנות בתור: ${queued.map((l) => `${l.id} ${l.class} ב-${l.machine === 'local' ? this.label : l.machine} (${l.age_min} דקות${l.waiting_for ? `, מחכה ל: ${l.waiting_for}` : ''})`).join(' · ')}`);
    return lines.join('\n');
  }
}
