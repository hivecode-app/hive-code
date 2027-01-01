// probe-runner (B.17), observe-only in phase 1: code, no tokens. Probes are declared in each project
// charter (company/projects/<p>.md) as a fenced ```yaml block with a top-level `probes:` list
// (frontmatter `monitoring:` from the B.17 example is accepted too). Kinds this hq doesn't know, or entries it can't read,
// are listed as unsupported with the reason and told to the monitoring lead once, never silently dropped.
// `disk` (monitoring-spec §3.2 step 4) is the first ssh-shaped probe: read-only `df`, measured from hq's machine only.
// `latency` measures network jitter to a host: `ping -c 20 -i 0.2 -q` from hq's machine (a node with jitter is a slow node, 22/10).
// `kubelet` reads a cluster over ssh (`kubectl get --raw /version`, `kubectl get nodes`) and compares each node's kubeletVersion to the
// apiserver's: a node on another version is one anomaly to the monitoring lead, held until it matches again (task 697: six 1.34 kubelets on a 1.33 master, 9 days).
// No answer (timeout, ssh failed, garbage output) is "unknown": not a failure, never counted toward fail_after.
// For latency, 100% loss is an answer (a failure); hosts that drop ICMP stay out of the charter.
// `fail_after` consecutive failures → one `now` message to the monitoring lead with the evidence; recovery → one note.
// `fail_for` (http only, 27/10): after a failure that got an answer, look again every FAIL_FOR_RETRY_MS, and a failure
// still there fail_for after the first one is crossed without waiting for fail_after (then the same witness). The retries are extra
// runs on top of `every`: they don't count toward fail_after and don't move its schedule. A timeout starts and crosses it like a
// status (the witness filters out a fault on our side). A timed-out run holds its tick for timeoutMs, so a stuck server is crossed
// at about fail_for + 2×timeout + the witness: fail_for should be well above timeout; a DNS that didn't answer (EAI_AGAIN) or unknown doesn't start or move that
// clock, and fail_after still covers it as before.
// http resolves through hq's own DNS cache (cachedLookup) and times the lookup apart (dnsMs, task 3002): over max_latency only because
// our lookup took DNS_SLOW_MS or more is unknown, and http over its budget in SHARED_SLOW_PROJECTS projects in one tick, fine from the witness, is the measurer's (sharedSlow).
// An http check that got no answer, or a slow one, while hq's own loop was frozen (watchFreezes) is asked again at once; frozen
// again, it is unknown.
// Latency (memory/company/monitoring/probe-alerts-spec.md, 26/10): over avg/mdev with the loss under its threshold is jitter,
// recorded and counted in a daily digest by node; it wakes the monitoring lead only when it lasts JITTER_SUSTAIN_ROUNDS samples in a row and it has
// an impact (jitterImpact, 28/10): a service probe of its project failing, or the node not Ready, in that window. Without one it
// is noted quietly (probe.jitter_quiet) and counted in the digest. More than SHARED_MIN_NODES nodes jittering in one round is
// a shared jitter round (sharedJitterRounds, 08/12): no one node's, so that jitter and a failure during it count to no node. Every
// latency round also pings a control outside the provider (`control:`, CONTROL_HOST by default; controlRound): a shared round with
// the control clean is the provider's nodes, with it jittering too the measurer or its path (sharedJitterKinds), a digest line each.
// Most rounds shared with a clean control CHRONIC_DAYS days in a row are listed with their nodes and worst samples. More than SHARED_MIN_NODES nodes losing pings in one round
// is one event; it reaches the owner only when it lasts past SHARED_PERSIST_MS and http fails too or there is no witness.
// Before loss wakes the monitoring lead (a shared event, or one node past fail_after), the witness pings the same nodes at once
// (task 2508: on 23/11 15 of 18 nodes "lost" pings from hq-host while ci-host saw 0%). The witness sees every one of them clean
// (witnessClean: replies and 0% loss; its avg and mdev aren't weighed, ci-host sits elsewhere in the network, task 2515): a measurement event (probe.measurer_fault, kind latency, both sides'
// readings) and one quiet note, as with http, not an urgent alert. Witness loss, a node it couldn't read, or no witness: as before.
// No PSI or load threshold decides it: a loaded measurer must not hide a real outage, so only the second point does.
// `prod: false` (http only, 03/11): its anomaly arrives at `later`, low urgency, and its failure is no impact for jitter,
// a shared event or a root signal.
// `runners` reads the GitHub Actions runner units of a machine over ssh (runners.ts): one message per enabled unit that is not active for
// longer than `max_inactive`, held until it is active again (task 2983).
// `alertmanager` reads the cluster's own critical alerts over ssh (alertmanager.ts): one message per fingerprint, held until it is gone.
// `cluster` reads the layer under the services of a whole k3s cluster over one ssh (root-signals.ts): its findings and messages are its own.
// Other kinds come from outside the engine (ProbeKind, registered by probe-kit.ts from the company's local directory): a probe of
// one of them is parsed, run, recorded and told through the hooks of its kind.
import { STALL_MS, watchFreezes } from './loop-watch.ts';
import { OWNER, pre } from '@company/shared';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { loadavg, cpus, homedir, hostname } from 'node:os';
import { execFile } from './spawner.ts';
import { memInfoMb } from './proc.ts';
import { readTimeZone, tzOffsetMs } from './timezone.ts';
import { backBody, blindBody, noteRead, unreadRound, type UnreadOf, type UnreadState } from './probe-unread.ts';
import { runSsh, q, type SshRun } from './nodes.ts';
import { probeSsh } from './probe-ssh.ts';
import { getIdentity } from './org.ts';
import { parse } from 'yaml';
import type { HqConfig } from './config.ts';
import type { Store } from './store.ts';
import { AskWorker } from './ask-worker.ts';
import type { Mailbox } from './mailbox.ts';
import type { Inbox } from './inbox.ts';
import { RootWatch, WATCH_DISK_PERCENT, isSshTarget, type ClusterSpec, type QueueRule, type WatchRule } from './root-signals.ts';
import { amRound, isNamespace, readAlertmanager, NS_TIMEOUT_S, RESOLVE_AFTER_MS, type AlertmanagerSpec, type AmReading, type AmState, type LabelSelector } from './alertmanager.ts';
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { RUNNER_MAX_INACTIVE_MS, parseRunners, runnersCommand, runnersRound, downUnits, type RunnersReading, type RunnersSpec, type RunnersState } from './runners.ts';

export interface ProbeSpec {
  key: string;              // <project>/<id>
  project: string;
  id: string;
  /** A kind of the engine, one registered (ProbeKind), or 'unsupported' (then `reason` says why). */
  kind: 'http' | 'disk' | 'latency' | 'kubelet' | 'runners' | 'cluster' | 'alertmanager' | 'unsupported' | (string & {});
  reason?: string;
  /** Unsupported because no field of it is a kind this hq has (a company's kind whose module isn't loaded): told to the lead. */
  unknownKind?: true;
  url?: string;
  disk?: { target: string; host: string | null; path: string; identityFile: string | null; maxPercent: number };  // host null = local
  /** control: the external host pinged once a round beside the nodes (CONTROL_HOST unless the charter names one), to tell the measurer from the nodes. */
  latency?: { host: string; maxAvgMs: number; maxMdevMs: number; maxLossPercent: number; control: string };
  kubelet?: { target: string; identityFile: string | null };  // ssh target of a machine with kubectl for the cluster (its master)
  runners?: RunnersSpec;     // the machine whose GitHub Actions runner units are read, over ssh
  alertmanager?: AlertmanagerSpec;  // the cluster's Alertmanager in each namespace listed, read over ssh to its master
  cluster?: ClusterSpec;     // root signals (root-signals.ts): the k3s master to read the cluster from, over ssh
  prod?: false;              // `prod: false` in the charter (http only): not production. Its anomaly arrives at `later`, low urgency, and its failure is no impact of jitter or a shared event
  method: string;
  expect: number[];
  maxLatencyMs: number | null;
  everyMs: number;
  timeoutMs: number;
  failAfter: number;
  failForMs: number | null;  // http: a failure lasting this long is crossed without waiting for fail_after (FAIL_FOR_RETRY_MS retries)
  raw: Record<string, unknown>;
}

/** How often a `fail_for` probe is looked at again while a failure is open. */
export const FAIL_FOR_RETRY_MS = 10_000;

/** The row of probe_state: a kind's hooks read it (when it last ran) and set anomaly_open themselves. */
export interface ProbeStateRow { probe_id: string; consecutive_failures: number; anomaly_open: number; last_run_at: number | null; last_ok_at: number | null }

/** What a kind's hooks get from the runner. */
export interface ProbeContext {
  store: Store;
  mailbox: Mailbox;
  /** The monitoring lead: who the probes' messages go to. */
  lead: string;
  /** Every probe of the charters, as last reloaded. */
  readonly probes: ProbeSpec[];
  /** Keys being read now (a kind may add its own, as `<key>#scan`). */
  inflight: Set<string>;
  state(key: string): ProbeStateRow | undefined;
  /** The runner's run (a test may replace it): the kind's own `run` for its probes. */
  run(p: ProbeSpec): Promise<ProbeOutcome>;
  /** Record an outcome read outside the tick, as the tick records its own (then `round`). */
  record(p: ProbeSpec, o: ProbeOutcome, now: number): void;
  /** An identity active in org.yaml. */
  known(id: string): boolean;
}

/** A probe kind that isn't the engine's (a company's own product, say): its charter field and its hooks. Registered with
 *  registerProbeKinds; probe-kit.ts loads them from the company's local directory. */
export interface ProbeKind {
  /** The charter field that declares it (`<kind>: <target>`), and the probe's `kind`. */
  kind: string;
  /** The fields this kind adds to the ProbeSpec, and its defaults for `every` and `timeout`. null: the entry is malformed (unsupported);
   *  `reason`: malformed, and what is wrong in it, in the owner's language (the unsupported probe's reason, told to the monitoring lead). */
  parse(r: Record<string, unknown>, h: { identityFile: string | null }): { fields: Record<string, unknown>; everyMs?: number; timeoutMs?: number } | { reason: string } | null;
  /** Read once: only the outcome, never a change. No answer is `unknown`. */
  run(p: ProbeSpec, ctx: ProbeContext): Promise<ProbeOutcome>;
  /** Not run by the tick: its `tick` starts its own reads (a long one doesn't hold the other probes) and records them (ctx.record). */
  alone?: boolean;
  /** The probe as it is run, by the tick and by ctx.run (what it learned since the charter, say). */
  prepare?(p: ProbeSpec, ctx: ProbeContext): ProbeSpec;
  /** Every tick, before the tick's own runs, with this kind's probes. Not awaited. */
  tick?(probes: ProbeSpec[], ctx: ProbeContext, now: number): void;
  /** After every recorded outcome, an unknown one too. */
  round?(p: ProbeSpec, o: ProbeOutcome, ctx: ProbeContext, now: number): void;
  /** Its messages are its own (round): fail_after and the recovery note don't apply. */
  ownMessages?: boolean;
  /** It tells by itself that it can't read (round), though its failures go through fail_after: the engine's message for that
   *  (probe-unread.ts) isn't sent. A kind with ownMessages is the same without it. */
  ownBlind?: boolean;
  /** For a kind without either: what isn't seen while it can't read, after "לא רואים" (the faults it watches for, not its name), the
   *  server it reads from, and who else is told. */
  unread?(p: ProbeSpec): { what: string; host?: string; cc?: string[] };
  /** Its messages follow `prod: false`. Without it, a probe of this kind with `prod: false` is unsupported, not ignored. */
  nonProd?: boolean;
  /** Its failure is a service failing: an impact for jitter in its project. */
  service?: boolean;
  /** Outcome fields that are readings: not written to the probe.result event. */
  readings?: string[];
  /** What the anomaly's head says about the probe, and the recovery note (fail_after kinds). */
  anomaly?(p: ProbeSpec): string;
  recovered?(p: ProbeSpec, o: ProbeOutcome): string;
  /** Its fields in the probes summary (the API). */
  summary?(p: ProbeSpec, ctx: ProbeContext): Record<string, unknown>;
}

const kinds = new Map<string, ProbeKind>();
/** The kinds the engine has itself, by their charter field. */
const BUILTIN_FIELDS = ['http', 'disk', 'latency', 'kubelet', 'runners', 'cluster', 'alertmanager'];

/** Registers kinds (a kind of the same name replaces the one before). One of the engine's own names is refused. */
export function registerProbeKinds(ks: ProbeKind[]): void {
  for (const k of ks) {
    if (!/^[a-z][a-z0-9_]*$/.test(k.kind) || BUILTIN_FIELDS.includes(k.kind) || k.kind === 'unsupported') throw new Error(`probe kind ${JSON.stringify(k.kind)}: not a name a kind can have`);
    kinds.set(k.kind, k);
  }
}

/** A probe's own place in its `every`, by its key (FNV-1a, mixed so keys that differ in a letter land apart): always the same, also after a restart. */
export function probePhase(key: string, everyMs: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) % everyMs;
}

/** When a probe that ran at `last` is due again. Each has its own place in the clock (probePhase), so the probes of one server don't
 *  all read it in the same second, which they did after every start of hq. Never later than `every` after the last
 *  run, so nothing is seen later than before; and never sooner than three quarters of it, so a run that was late isn't followed at once by
 *  the next, and fail_after's rounds don't bunch. */
export function nextDue(p: Pick<ProbeSpec, 'key' | 'everyMs'>, last: number): number {
  const phase = probePhase(p.key, p.everyMs);
  const slot = (Math.floor((last - phase) / p.everyMs) + 1) * p.everyMs + phase;
  if (slot - last >= p.everyMs * 0.75) return slot;
  // Off its place (hq started, a late run): back to it over a few rounds, each probe at its own pace, so those that ran together part at once.
  return last + Math.round(p.everyMs * 0.75 + 0.2 * phase);
}

/** http and latency keep one round: what they say is read from probes that ran in the same tick (sharedSlow, sharedRound, controlRound). */
const inRoundKind = (p: ProbeSpec): boolean => p.kind === 'http' || p.kind === 'latency';

export const probeKind = (kind: string): ProbeKind | undefined => kinds.get(kind);

/** The local modules that failed to load (probe-kit.ts): an unknown kind's reason says so, with the error. */
let loadErrors: { file: string; error: string }[] = [];
export function setProbeKindErrors(errors: { file: string; error: string }[]): void { loadErrors = errors; }

export function parseDuration(v: unknown, dflt: number): number {
  if (typeof v === 'number') return v * 1000;
  if (typeof v !== 'string') return dflt;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(v.trim());
  if (!m) return dflt;
  const n = Number(m[1]);
  return n * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? 's'] ?? 1000);
}

/** A cluster probe's `queues`: each a `min_age` duration and a non-empty `why`. null when any is not. */
export function clusterQueues(v: unknown): Record<string, QueueRule> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, QueueRule> = {};
  for (const [name, x] of Object.entries(v as Record<string, unknown>)) {
    const o = x && typeof x === 'object' ? x as { min_age?: unknown; why?: unknown } : null;
    const s = o ? Math.round(parseDuration(o.min_age, NaN) / 1000) : NaN;
    const why = o && typeof o.why === 'string' ? o.why.trim() : '';
    if (!name.trim() || !(s >= 1) || !why) return null;
    out[name.trim()] = { minAgeS: s, why };
  }
  return out;
}

/** A cluster probe's `side_tables`: tables off the service path, each with a written why (`public.push_audit: "…"`). null when any is not. */
export function clusterSide(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [name, why] of Object.entries(v as Record<string, unknown>)) {
    if (!/^(?:\w+\.)?\w+\*?$/.test(name.trim()) || typeof why !== 'string' || !why.trim()) return null;
    out[name.trim()] = why.trim();
  }
  return out;
}

/** A cluster probe's `watch`: namespaces read pod by pod (root-signals.ts), each with a written why and an optional `disk_percent`
 *  (1–100, WATCH_DISK_PERCENT when absent). null when any is not. */
export function clusterWatch(v: unknown): Record<string, WatchRule> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, WatchRule> = {};
  for (const [ns, x] of Object.entries(v as Record<string, unknown>)) {
    const o = x && typeof x === 'object' && !Array.isArray(x) ? x as { why?: unknown; disk_percent?: unknown } : null;
    const why = o && typeof o.why === 'string' ? o.why.trim() : '';
    const pct = o?.disk_percent == null ? WATCH_DISK_PERCENT : typeof o.disk_percent === 'number' ? o.disk_percent : NaN;
    if (!isNamespace(ns) || !why || !(pct >= 1 && pct <= 100)) return null;
    out[ns] = { why, diskPercent: pct };
  }
  return out;
}

/** `root@host:/path` or `local:/path`. null when it isn't one. */
export function parseDiskTarget(s: string): { host: string | null; path: string } | null {
  const i = s.indexOf(':');
  if (i <= 0) return null;
  const host = s.slice(0, i).trim(), path = s.slice(i + 1).trim();
  if (!path.startsWith('/') || host.startsWith('-') || /[\s\0]/.test(host)) return null;  // `-…` would reach ssh as an option
  return { host: host === 'local' ? null : host, path };
}

/** A host for ping: an address or a name, never something ping could read as an option. */
export function isPingHost(s: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(s);
}

/** A time in the charter: an ISO date or date-time (YAML may hand a Date). A date alone is midnight in Israel. NaN when it isn't one. */
export const charterTime = (v: unknown): number => {
  if (v instanceof Date) return v.getTime();
  if (typeof v !== 'string') return NaN;
  const t = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) { const utc = Date.parse(`${t}T00:00:00Z`); return utc - tzOffsetMs(utc, 'Asia/Jerusalem'); }
  return /^\d{4}-\d{2}-\d{2}T/.test(t) ? Date.parse(t) : NaN;
};

/** A missing threshold takes the default; one that is there but isn't a number is NaN, and the probe becomes unsupported (as disk does). */
export const posNum = (v: unknown, dflt: number): number => { if (v == null) return dflt; const n = typeof v === 'number' ? v : NaN; return Number.isFinite(n) && n >= 0 ? n : NaN; };

/** `{key: value}` of label names and values, at least one. null when it isn't one. */
function labelSelector(v: unknown): LabelSelector | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const e = Object.entries(v as Record<string, unknown>);
  if (!e.length || !e.every(([k, x]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && (typeof x === 'string' || typeof x === 'number'))) return null;
  return Object.fromEntries(e.map(([k, x]) => [k, String(x)]));
}

/** A list of non-empty strings. null when it isn't one. */
export const stringList = (v: unknown): string[] | null => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim()) ? v.map((x) => (x as string).trim()) : null;

export const isIdentityId = (s: string): boolean => /^[a-z][a-z0-9-]*$/.test(s);

/** Extract probe declarations from a project charter. */
export function parseCharterProbes(project: string, md: string): ProbeSpec[] {
  const lists: unknown[] = [];
  const fm = /^---\n([\s\S]*?)\n---/.exec(md);
  if (fm) {
    // A broken frontmatter must not stop hq from starting; the scheduler reports it (charter.invalid).
    let y: Record<string, unknown> = {};
    try { y = (parse(fm[1]!) ?? {}) as Record<string, unknown>; } catch { /* no probes from it */ }
    if (Array.isArray(y.monitoring)) lists.push(...y.monitoring);
    if (Array.isArray(y.probes)) lists.push(...y.probes);
  }
  for (const m of md.matchAll(/```ya?ml\n([\s\S]*?)```/g)) {
    let y: unknown;
    try { y = parse(m[1]!); } catch { continue; }
    if (y && typeof y === 'object' && Array.isArray((y as { probes?: unknown }).probes)) lists.push(...(y as { probes: unknown[] }).probes);
  }
  const out: ProbeSpec[] = [];
  for (const p of lists) {
    if (!p || typeof p !== 'object') continue;
    const r = p as Record<string, unknown>;
    const id = String(r.id ?? '');
    if (!id) continue;
    const exp = r.expect ?? 200;
    const identityFile = typeof r.identity === 'string' ? r.identity.replace(/^~(?=\/|$)/, homedir()) : null;
    const dt = typeof r.disk === 'string' ? parseDiskTarget(r.disk) : null;
    const maxPct = Number(r.max_percent);
    const disk = dt && Number.isFinite(maxPct) && maxPct > 0 && maxPct <= 100
      ? { target: String(r.disk), host: dt.host, path: dt.path, maxPercent: maxPct,
          identityFile }
      : undefined;
    // `control:` a host outside the provider (a name or an address, as latency's): not one ping could read as an option, or the probe is unsupported.
    const control = r.control == null ? CONTROL_HOST : typeof r.control === 'string' && isPingHost(r.control.trim()) ? r.control.trim() : null;
    const lt = typeof r.latency === 'string' && isPingHost(r.latency.trim()) && control
      ? { host: r.latency.trim(), maxAvgMs: posNum(r.max_avg_ms, 10), maxMdevMs: posNum(r.max_mdev_ms, 20), maxLossPercent: posNum(r.max_loss_percent, 5), control }
      : undefined;
    const latency = lt && [lt.maxAvgMs, lt.maxMdevMs, lt.maxLossPercent].every(Number.isFinite) ? lt : undefined;
    // `root@host`: never something ssh could read as an option.
    const kubelet = typeof r.kubelet === 'string' && /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(r.kubelet.trim())
      ? { target: r.kubelet.trim(), identityFile } : undefined;
    // `runners: root@host`, the same ssh target as kubelet; `machine` names it in the message (default: the host); `max_inactive` a duration.
    const maxInactiveMs = r.max_inactive == null ? RUNNER_MAX_INACTIVE_MS : parseDuration(r.max_inactive, NaN);
    const rt = typeof r.runners === 'string' && /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(r.runners.trim()) ? r.runners.trim() : null;
    const runners: RunnersSpec | undefined = rt && maxInactiveMs > 0 && (r.machine == null || (typeof r.machine === 'string' && r.machine.trim() !== ''))
      ? { target: rt, identityFile, machine: typeof r.machine === 'string' ? r.machine.trim() : rt.replace(/^.*@/, ''), maxInactiveMs } : undefined;
    // `queues: {schema.table: {min_age: 2d, why: …}}`: a queue's own age threshold (root-signals.ts QueueRule). A duration and a
    // written reason, every one: otherwise the probe is unsupported, not a queue silently left on the median.
    const queues = r.queues == null ? {} : clusterQueues(r.queues);
    // `side_tables: {schema.table: why}`: queries only on these are off the service path, and stay with רותם (root-signals.ts).
    const side = r.side_tables == null ? {} : clusterSide(r.side_tables);
    // `watch: {<ns>: {why: …, disk_percent: 80}}`: a namespace read pod by pod, not Ready, restarts and its disks (root-signals.ts).
    const watch = r.watch == null ? {} : clusterWatch(r.watch);
    const cluster: ClusterSpec | undefined = typeof r.cluster === 'string' && isSshTarget(r.cluster.trim()) && queues && side && watch
      ? { ssh: r.cluster.trim(), identityFile, ignore: Array.isArray(r.ignore) ? r.ignore.map(String) : [], ...(Object.keys(queues).length ? { queues } : {}),
          ...(Object.keys(side).length ? { side } : {}), ...(Object.keys(watch).length ? { watch } : {}) }
      : undefined;
    // fail_for is for http; anywhere else, or not a duration, the probe is unsupported (listed, not silently dropped).
    const failForMs = r.fail_for == null ? null : parseDuration(r.fail_for, NaN);
    const badFailFor = failForMs != null && (typeof r.http !== 'string' || !(failForMs > 0));
    // prod is a boolean, and `false` is for http and the kinds that follow it (ProbeKind.nonProd; the other kinds' messages are their own): otherwise unsupported, not ignored.
    const badProd = r.prod != null && (typeof r.prod !== 'boolean' || (r.prod === false && typeof r.http !== 'string' && !Object.keys(r).some((f) => kinds.get(f)?.nonProd)));
    // An explicit list of namespaces, every one a namespace name: a probe that can't say where to look is unsupported.
    // An entry is a name, or `{name, prod: false}` for a namespace that isn't production (its alerts arrive at `later`, low urgency),
    // with `quiet: [alertname, ..]` for the alerts there that tell no one. `quiet` on a production namespace, or not a list of names: unsupported.
    const nsEntries = Array.isArray(r.namespaces) ? r.namespaces.map((n) => {
      if (!n || typeof n !== 'object') return { name: String(n), prod: true, quiet: [] as string[] | null };
      const e = n as { name?: unknown; prod?: unknown; quiet?: unknown };
      const prod = e.prod !== false;
      return { name: String(e.name ?? ''), prod, quiet: e.quiet == null ? [] : prod ? null : stringList(e.quiet) };
    }) : [];
    const nss = nsEntries.map((n) => n.name);
    const amQuiet = Object.fromEntries(nsEntries.filter((n) => n.quiet?.length).map((n) => [n.name, [...new Set(n.quiet!)]]));
    const resolveAfterMs = r.resolve_after == null ? RESOLVE_AFTER_MS : parseDuration(r.resolve_after, NaN);
    // Which alerts are this probe's (alertmanager.ts): `match` a selector, `exclude` one or a list, `critical`/`warning` alertnames,
    // `notify` an identity and `cc` a list of them. Any of these there but malformed makes the probe unsupported.
    const amMatch = r.match == null ? undefined : labelSelector(r.match);
    const amExclude = r.exclude == null ? [] : (Array.isArray(r.exclude) ? r.exclude : [r.exclude]).map(labelSelector);
    const amCritical = r.critical == null ? [] : stringList(r.critical);
    const amWarning = r.warning == null ? [] : stringList(r.warning);
    const amNotify = r.notify == null ? undefined : typeof r.notify === 'string' && isIdentityId(r.notify.trim()) ? r.notify.trim() : null;
    const amCc = r.cc == null ? [] : stringList(typeof r.cc === 'string' ? [r.cc] : r.cc);
    const amService = r.service_alerts == null ? [] : stringList(r.service_alerts);
    const amOk = amMatch !== null && amExclude.every((x) => x !== null) && amCritical && amWarning && amNotify !== null && amCc && amCc.every(isIdentityId) && amService
      && !amCritical.some((n) => amWarning.includes(n)) && nsEntries.every((n) => n.quiet);
    const alertmanager: AlertmanagerSpec | undefined = typeof r.alertmanager === 'string' && isSshTarget(r.alertmanager.trim()) && nss.length && nss.every(isNamespace)
      && resolveAfterMs >= 0 && amOk
      ? { target: r.alertmanager.trim(), identityFile, namespaces: [...new Set(nss)], nonProd: [...new Set(nsEntries.filter((n) => !n.prod).map((n) => n.name))], resolveAfterMs,
          ...(amMatch ? { match: amMatch } : {}), ...(amExclude.length ? { exclude: amExclude as LabelSelector[] } : {}),
          ...(amCritical!.length ? { critical: amCritical! } : {}), ...(amWarning!.length ? { warning: amWarning! } : {}),
          ...(amNotify ? { notify: amNotify } : {}), ...(amCc!.length ? { cc: [...new Set(amCc!)].filter((c) => c !== amNotify) } : {}),
          ...(amService!.length ? { serviceAlerts: [...new Set(amService!)] } : {}), ...(Object.keys(amQuiet).length ? { quiet: amQuiet } : {}) } : undefined;
    // A registered kind is the entry's only kind: beside another one it is unsupported, not swallowed by it.
    const fields = Object.keys(r).filter((k) => r[k] != null);
    const ownKind = fields.filter((k) => kinds.has(k));
    const clash = ownKind.length > 0 && fields.filter((k) => kinds.has(k) || BUILTIN_FIELDS.includes(k)).length > 1;
    const parsed = ownKind.length === 1 && !clash ? kinds.get(ownKind[0]!)!.parse(r, { identityFile }) : null;
    const own = parsed && 'fields' in parsed ? parsed : null;
    const builtin = typeof r.http === 'string' ? 'http' : disk ? 'disk' : latency ? 'latency' : kubelet ? 'kubelet' : runners ? 'runners' : cluster ? 'cluster' : alertmanager ? 'alertmanager' : null;
    const kind = badFailFor || badProd || clash ? 'unsupported' : ownKind.length ? (own ? ownKind[0]! : 'unsupported') : builtin ?? 'unsupported';
    const named = fields.filter((k) => kinds.has(k) || BUILTIN_FIELDS.includes(k));
    const reason = kind !== 'unsupported' ? undefined
      : badFailFor ? 'fail_for הוא ל-http בלבד, ומשך חיובי'
      : badProd ? 'prod הוא true או false, ו-false רק ל-http ולסוגים שתומכים בו (tls_valid)'
      : clash ? `כמה סוגים ברשומה אחת: ${named.join(', ')}`
      : !queues ? 'queues: לכל תור צריך min_age (משך של שנייה לפחות) ו-why (הסיבה, כתובה)'
      : !side ? 'side_tables: לכל טבלה (schema.table) צריך סיבה כתובה'
      : !watch ? 'watch: לכל namespace צריך why (הסיבה, כתובה), ו-disk_percent אם יש, בין 1 ל-100'
      : parsed && 'reason' in parsed ? `הרשומה של ${named[0]} לא תקינה: ${parsed.reason}`
      : named.length ? `הרשומה של ${named[0]} לא תקינה (יעד, סף או שדה)`
      : `אין ב-hq הזה סוג probe לאף שדה ברשומה (${fields.filter((k) => k !== 'id').join(', ') || 'ריקה'}): ${loadErrors.length
        ? `מודול מקומי לא נטען (${loadErrors.map((e) => `${e.file}: ${e.error}`).join('; ')})`
        : 'סוג של מודול מקומי שלא נטען?'}`;
    out.push({
      key: `${project}/${id}`, project, id, kind, ...(reason ? { reason } : {}), ...(kind === 'unsupported' && !named.length ? { unknownKind: true as const } : {}),
      url: typeof r.http === 'string' ? r.http : undefined,
      disk, latency, kubelet, runners, cluster, alertmanager,
      ...(own && kind !== 'unsupported' ? own.fields : {}),
      // Observe-only: a probe may only read. Anything but GET/HEAD in a charter is ignored.
      method: typeof r.method === 'string' && r.method.toUpperCase() === 'HEAD' ? 'HEAD' : 'GET',
      expect: (Array.isArray(exp) ? exp : [exp]).map(Number),
      maxLatencyMs: r.max_latency_ms != null ? Number(r.max_latency_ms) : (r.max_latency != null ? parseDuration(r.max_latency, 0) : null),
      everyMs: parseDuration(r.every, own?.everyMs ?? (cluster || runners ? 300_000 : 60_000)),
      // 20 pings at 0.2s with -W 2 end within ~6s; the default leaves room so a dead host ends in ping's summary, not a kill.
      timeoutMs: parseDuration(r.timeout, own?.timeoutMs ?? (cluster ? 180_000 : latency ? 20_000 : alertmanager ? Math.max(60_000, (alertmanager.namespaces.length * NS_TIMEOUT_S + 20) * 1000) : kubelet || runners ? 30_000 : 10_000)),
      failAfter: Number(r.fail_after ?? 3),
      failForMs: badFailFor ? null : failForMs,
      ...(r.prod === false && !badProd ? { prod: false as const } : {}),
      raw: r,
    });
  }
  return out;
}

export function loadProbes(companyDir: string): ProbeSpec[] {
  const dir = join(companyDir, 'projects');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
    .flatMap((f) => parseCharterProbes(basename(f, '.md'), readFileSync(join(dir, f), 'utf8')));
}

/** `unknown`: no answer came back. Not a failure (ok is meaningless then); the runner doesn't count it. A probe that stays so is told
 *  (probe-unread.ts). `held`, with it: the source was read, and only fail_after has nothing to count.
 *  `noAnswer` (http): a DNS that didn't answer (EAI_AGAIN). A failure for fail_after as always, but it doesn't move fail_for's clock.
 *  A timeout is not noAnswer: it starts and crosses fail_for like a status. A registered kind adds its own reading fields (ProbeKind.readings).
 *  `dnsMs` (http): how much of latencyMs was our own lookup. `slow` (http): the status was right, only the latency budget failed. */
export interface ProbeOutcome { ok: boolean; status: number | null; latencyMs: number | null; error: string | null; unknown?: boolean; held?: true; noAnswer?: boolean; dnsMs?: number; slow?: true; alerts?: AmReading; percent?: number; ping?: PingStats; versions?: KubeletVersions; runners?: RunnersReading }

/** The apiserver's version and each node's kubelet version, as `kubectl` reported them ('' = the node has none yet, still registering). */
export interface KubeletVersions { master: string; nodes: Record<string, string> }

/** rtt fields are null when nothing came back (no rtt line) or, for mdev, when the ping doesn't report it (busybox). */
export interface PingStats { transmitted: number; received: number; lossPercent: number; min: number | null; avg: number | null; max: number | null; mdev: number | null }

/** The summary of `ping -q` (iputils, busybox). null when it isn't ping output. */
export function parsePing(out: string): PingStats | null {
  const c = /(\d+) packets transmitted, (\d+) (?:packets )?received,.*?(\d+(?:\.\d+)?)% packet loss/.exec(out);
  const r = /(?:rtt|round-trip) min\/avg\/max(?:\/(?:mdev|stddev))? = (\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))? ms/.exec(out);
  if (!c || Number(c[1]) === 0 || (!r && Number(c[2]) > 0)) return null;
  const n = (v: string | undefined) => v != null ? Number(v) : null;
  return { transmitted: Number(c[1]), received: Number(c[2]), lossPercent: Number(c[3]), min: n(r?.[1]), avg: n(r?.[2]), max: n(r?.[3]), mdev: n(r?.[4]) };
}

export const pingEvidence = (s: PingStats): string => s.received === 0 ? `אין אף תשובה, אובדן ${s.lossPercent}%`
  : `min/avg/max/mdev ${s.min}/${s.avg}/${s.max}/${s.mdev ?? '—'}ms, אובדן ${s.lossPercent}%`;

/** What is over the thresholds, empty when nothing is. */
export function pingBreaches(s: PingStats, t: { maxAvgMs: number; maxMdevMs: number; maxLossPercent: number }): string[] {
  return [
    ...(s.avg != null && s.avg > t.maxAvgMs ? [`avg מעל ${t.maxAvgMs}ms`] : []),
    ...(s.mdev != null && s.mdev > t.maxMdevMs ? [`mdev מעל ${t.maxMdevMs}ms`] : []),
    ...(s.lossPercent > t.maxLossPercent ? [`אובדן מעל ${t.maxLossPercent}%`] : []),
  ];
}

/** The witness saw no loss to this node: a summary, replies, and 0% loss (not only under the threshold). It judges loss only:
 *  avg and mdev from it are not weighed, since the node's thresholds are for this machine's vantage point, and ci-host sits elsewhere
 *  in the network (task 2515: 23/11, ci-host at 0% loss with avg 40–90ms and mdev 60–80ms to nodes whose thresholds are 10/20ms,
 *  so it was never "clean" and loss from hq-host woke רותם urgently). Jitter from here is its own path (jitterOnly), not this one. */
export const witnessClean = (s: PingStats | null | undefined): boolean => !!s && s.received > 0 && s.lossPercent === 0;

/** Runs ping and returns its output, also when it exits non-zero (no reply at all is exit 1). -W 2: no 10s linger after the last one. */
export type PingRun = (host: string, timeoutMs: number) => Promise<string>;
const localPing: PingRun = (host, timeoutMs) => new Promise((res, rej) =>
  execFile('ping', ['-c', '20', '-i', '0.2', '-W', '2', '-q', '--', host], { timeout: timeoutMs }, (e, out) => e && !out ? rej(e) : res(out)));

/** Read-only ping from hq's machine. Only a ping that didn't run or didn't print a summary is unknown. */
export async function runLatencyProbe(p: ProbeSpec, ping: PingRun = localPing): Promise<ProbeOutcome> {
  const l = p.latency!;
  let out: string;
  try { out = await ping(l.host, p.timeoutMs); } catch (e) { return { ok: false, unknown: true, status: null, latencyMs: null, error: (e as Error).message }; }
  const s = parsePing(out);
  if (!s) return { ok: false, unknown: true, status: null, latencyMs: null, error: `פלט ping לא מובן: ${out.trim().slice(-80) || '(ריק)'}` };
  const bad = pingBreaches(s, l);
  return { ok: !bad.length, ping: s, status: null, latencyMs: s.avg != null ? Math.round(s.avg) : null,
    error: bad.length ? `${l.host}: ${pingEvidence(s)} (${bad.join(', ')})` : null };
}

export type LocalDf = (path: string, timeoutMs: number) => Promise<string>;
const localDf: LocalDf = (path, timeoutMs) => new Promise((res, rej) =>
  execFile('df', ['--output=pcent', '--', path], { timeout: timeoutMs }, (e, out) => e ? rej(e) : res(out)));

/** Read-only `df` on the server named in the charter (or here for `local:`). Only a returned value can fail. */
export async function runDiskProbe(p: ProbeSpec, run: SshRun = probeSsh, local: LocalDf = localDf): Promise<ProbeOutcome> {
  const d = p.disk!;
  const t0 = performance.now();
  const lat = () => Math.round(performance.now() - t0);
  let out: string;
  try {
    out = d.host === null ? await local(d.path, p.timeoutMs)
      : await run(['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10',
          ...(d.identityFile ? ['-i', d.identityFile] : []), d.host, `df --output=pcent -- ${q(d.path)} | tail -1`], undefined, p.timeoutMs);
  } catch (e) { return { ok: false, unknown: true, status: null, latencyMs: lat(), error: (e as Error).message }; }
  const m = /^\s*(\d{1,3})%\s*$/.exec(out.trim().split('\n').pop() ?? '');
  if (!m || Number(m[1]) > 100) return { ok: false, unknown: true, status: null, latencyMs: lat(), error: `פלט df לא מובן: ${out.trim().slice(0, 80) || '(ריק)'}` };
  const percent = Number(m[1]);
  return { ok: percent <= d.maxPercent, percent, status: percent, latencyMs: lat(),
    error: percent > d.maxPercent ? `${percent}% בשימוש ב-${d.path} על ${d.host ?? 'local'}, הסף ${d.maxPercent}%` : null };
}

const KUBELET_SEP = '@@nodes';

/** `<gitVersion of the apiserver>` then `<node> <kubeletVersion>` per line. null when it isn't that. */
export function parseKubeletVersions(out: string): KubeletVersions | null {
  const i = out.indexOf(KUBELET_SEP);
  if (i < 0) return null;
  let master: unknown;
  try { master = (JSON.parse(out.slice(0, i)) as { gitVersion?: unknown }).gitVersion; } catch { return null; }
  if (typeof master !== 'string' || !master) return null;
  const nodes: Record<string, string> = {};
  for (const line of out.slice(i + KUBELET_SEP.length).split('\n')) {
    const m = /^(\S+)(?: (\S+))?$/.exec(line.trim());
    if (m) nodes[m[1]!] = m[2] ?? '';
  }
  return Object.keys(nodes).length ? { master, nodes } : null;
}

/** Read-only: the apiserver's version and every node's kubelet version, over ssh to the machine named in the charter. */
export async function runKubeletProbe(p: ProbeSpec, run: SshRun = probeSsh): Promise<ProbeOutcome> {
  const k = p.kubelet!;
  const t0 = performance.now();
  const lat = () => Math.round(performance.now() - t0);
  const cmd = `kubectl get --raw /version && echo ${KUBELET_SEP} && kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.nodeInfo.kubeletVersion}{"\\n"}{end}'`;
  let out: string;
  try {
    out = await run(['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10',
      ...(k.identityFile ? ['-i', k.identityFile] : []), k.target, cmd], undefined, p.timeoutMs);
  } catch (e) { return { ok: false, unknown: true, status: null, latencyMs: lat(), error: (e as Error).message }; }
  const v = parseKubeletVersions(out);
  if (!v) return { ok: false, unknown: true, status: null, latencyMs: lat(), error: `פלט kubectl לא מובן: ${out.trim().slice(0, 80) || '(ריק)'}` };
  const off = Object.entries(v.nodes).filter(([, ver]) => ver && ver !== v.master);
  return { ok: !off.length, versions: v, status: null, latencyMs: lat(),
    error: off.length ? `${off.length} נודים בגרסת kubelet שונה מהמאסטר (${v.master}): ${off.map(([n, ver]) => `${n} ${ver}`).join(', ')}` : null };
}

/** Read-only: the runner units of the machine named in the charter (runners.ts). ok when none is enabled and down past max_inactive. */
export async function runRunnersProbe(p: ProbeSpec, run: SshRun = probeSsh): Promise<ProbeOutcome> {
  const s = p.runners!;
  const t0 = performance.now();
  const lat = () => Math.round(performance.now() - t0);
  let out: string;
  try {
    out = await run(['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10',
      ...(s.identityFile ? ['-i', s.identityFile] : []), s.target, runnersCommand()], undefined, p.timeoutMs);
  } catch (e) { return { ok: false, unknown: true, status: null, latencyMs: lat(), error: (e as Error).message }; }
  const r = parseRunners(out);
  if (!r) return { ok: false, unknown: true, status: null, latencyMs: lat(), error: `פלט systemctl לא מובן: ${out.trim().slice(0, 80) || '(ריק)'}` };
  const over = downUnits(r).filter((d) => r.now - d.since >= s.maxInactiveMs);
  return { ok: !over.length, runners: r, status: null, latencyMs: lat(),
    error: over.length ? `${over.length} יחידות ראנר ב-${s.machine} כבויות מעל הסף: ${over.map((d) => `${d.unit} (${d.state})`).join(', ')}` : null };
}

/** Read-only: this probe's alerts of each namespace's Alertmanager. Unknown only when no namespace answered; one that didn't
 *  answer while others did is in `alerts` with its error (the runner keeps its alerts as they were and counts its blindness). */
export async function runAlertmanagerProbe(p: ProbeSpec, run: SshRun = probeSsh): Promise<ProbeOutcome> {
  const t0 = performance.now();
  const alerts = await readAlertmanager(p.alertmanager!, p.timeoutMs, run);
  const latencyMs = Math.round(performance.now() - t0);
  const known = Object.entries(alerts).filter((e): e is [string, Extract<AmReading[string], unknown[]>] => Array.isArray(e[1]));
  if (!known.length) return { ok: false, unknown: true, alerts, status: null, latencyMs, error: Object.values(alerts).map((v) => (v as { error: string }).error)[0] ?? null };
  const crit = known.flatMap(([ns, a]) => a.filter((x) => x.severity === 'critical').map((x) => `${ns}/${x.labels.alertname ?? '?'}`));
  const warn = known.flatMap(([ns, a]) => a.filter((x) => x.severity === 'warning').map((x) => `${ns}/${x.labels.alertname ?? '?'}`));
  // ok is production's critical: one in a `prod: false` namespace, or a warning, is in the error but doesn't fail the probe.
  const nonProd = new Set(p.alertmanager!.nonProd ?? []);
  const error = [crit.length ? `${crit.length} התראות קריטיות: ${crit.join(', ')}` : '', warn.length ? `${warn.length} אזהרות: ${warn.join(', ')}` : ''].filter(Boolean).join('; ');
  return { ok: known.every(([ns, a]) => nonProd.has(ns) || !a.some((x) => x.severity === 'critical')), alerts, status: null, latencyMs, error: error || null };
}

/** A name resolved for an http probe: every address the DNS gave (so the connection can fall back from IPv6 to IPv4, as fetch did).
 *  `ms`: how long this probe waited for it (0 from the cache). */
export interface Resolved { addresses: { address: string; family: number }[]; ms: number }
export type ProbeLookup = (host: string) => Promise<Resolved>;
type RawLookup = (host: string) => Promise<{ address: string; family: number }[]>;

/** An answer from the DNS is reused this long, so a round of probes doesn't put a query per name through the resolver. */
export const DNS_TTL_MS = 5 * 60_000;
/** A resolver that didn't answer, or is slow to, falls back to the last answer up to this old: the address didn't change because our resolver is stuck. */
export const DNS_STALE_MS = 60 * 60_000;
/** A lookup this slow is the measurer's DNS: a probe over its budget only because of it is unknown, not a failure of the service.
 *  A name we already know waits no longer than this for a new answer: the last one serves, and the query fills the cache when it comes. */
export const DNS_SLOW_MS = 1000;

/** hq's own DNS cache for the http probes (task 3002). On hq-host lookups through systemd-resolved stalled ~5s now and then
 *  (on 08/12 11:12 fourteen probes of five projects failed together at 5.1–5.3s), and each such stall read as a slow service.
 *  A fresh answer is served without a query. An expired one is asked again; a stuck or slow resolver (EAI_AGAIN, or no answer
 *  within DNS_SLOW_MS) gets the last answer while it is under DNS_STALE_MS old. A name the DNS says doesn't exist (ENOTFOUND) is
 *  dropped and fails, as before; so does a name we never resolved, whatever the resolver does. */
export function cachedLookup(raw: RawLookup, now: () => number = Date.now): ProbeLookup {
  const cache = new Map<string, { addresses: { address: string; family: number }[]; at: number }>();
  return async (host) => {
    const c = cache.get(host);
    if (c && now() - c.at < DNS_TTL_MS) return { addresses: c.addresses, ms: 0 };
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    const query = raw(host).then((addresses) => {
      if (addresses.length) cache.set(host, { addresses, at: now() });
      return addresses;
    }, (e: unknown) => {
      if ((e as { code?: string }).code === 'ENOTFOUND') cache.delete(host);
      throw e;
    });
    const stale = c && now() - c.at < DNS_STALE_MS ? c : null;
    if (!stale) return { addresses: await query, ms: ms() };
    query.catch(() => { /* answered below, or only refreshes the cache */ });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), DNS_SLOW_MS); });
    try {
      const got = await Promise.race([query, late]);
      return { addresses: got ?? stale.addresses, ms: ms() };
    } catch (e) {
      if ((e as { code?: string }).code === 'EAI_AGAIN') return { addresses: stale.addresses, ms: ms() };
      throw e;
    } finally { clearTimeout(timer); }
  };
}

const defaultLookup = cachedLookup((host) => dnsLookup(host, { all: true }));

/** One request, on the address `lookup` gave: the DNS is timed apart from the HTTP (dnsMs), and the HTTP never resolves again. */
export async function runHttpProbe(p: ProbeSpec, lookup: ProbeLookup = defaultLookup): Promise<ProbeOutcome> {
  const t0 = performance.now();
  const signal = AbortSignal.timeout(p.timeoutMs);
  const url = new URL(p.url!);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let dnsMs = 0;
  try {
    let addr: Resolved | null = null;
    if (!isIP(host)) {
      addr = await new Promise<Resolved | null>((resolve, reject) => {
        const off = () => resolve(null);
        signal.addEventListener('abort', off, { once: true });
        lookup(host).then(resolve, reject).finally(() => signal.removeEventListener('abort', off));
      });
      if (!addr) {
        // The whole budget went on our own lookup of a name we had no answer for: the service wasn't asked at all. As a DNS
        // that didn't answer (EAI_AGAIN): a failure for fail_after, so a dead resolver doesn't go silent, but not fail_for's clock.
        const dnsMs = Math.round(performance.now() - t0);
        return { ok: false, noAnswer: true, status: null, latencyMs: dnsMs, dnsMs, error: `DNS של המודד לא ענה תוך ${p.timeoutMs}ms (${host})` };
      }
      dnsMs = addr.ms;
    }
    const status = await new Promise<number>((resolve, reject) => {
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        method: p.method, signal, agent: false,
        ...(addr ? { lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) =>
          o.all ? cb(null, addr.addresses) : cb(null, addr.addresses[0]!.address, addr.addresses[0]!.family)) as never } : {}),
      }, (res) => { resolve(res.statusCode ?? 0); res.destroy(); });
      req.on('error', reject);
      req.end();
    });
    const latencyMs = Math.round(performance.now() - t0);
    const statusOk = p.expect.includes(status);
    const slow = p.maxLatencyMs != null && latencyMs > p.maxLatencyMs;
    // Over the budget only because our DNS was slow: the service answered in time, the measurer didn't ask in time.
    if (statusOk && slow && dnsMs >= DNS_SLOW_MS && latencyMs - dnsMs <= p.maxLatencyMs!) {
      return { ok: false, unknown: true, status, latencyMs, dnsMs, error: `DNS של המודד איטי: ${dnsMs}ms מתוך ${latencyMs}ms (ה-HTTP עצמו ${latencyMs - dnsMs}ms, התקציב ${p.maxLatencyMs}ms)` };
    }
    return { ok: statusOk && !slow, status, latencyMs, dnsMs, ...(statusOk && slow ? { slow: true as const } : {}),
      error: !statusOk ? `status ${status}, expected ${p.expect.join('|')}` : slow ? `latency ${latencyMs}ms > ${p.maxLatencyMs}ms${dnsMs ? ` (DNS ${dnsMs}ms)` : ''}` : null };
  } catch (e) {
    const err = e as Error & { code?: string; cause?: { code?: string } };
    // ENOTFOUND is the DNS's answer (no such name: a real fault); EAI_AGAIN is a DNS that didn't answer.
    // A timeout (of the request or the connection) is a failure like a status: a server stuck altogether is caught by fail_for,
    // and the witness is what tells a fault on our side apart (27/10).
    const code = err.code ?? err.cause?.code;
    const timeout = signal.aborted;
    const message = timeout ? `timeout after ${p.timeoutMs}ms` : err.message;
    return { ok: false, status: null, latencyMs: Math.round(performance.now() - t0), dnsMs, error: code && !timeout ? `${message} (${code})` : message,
      ...(code === 'EAI_AGAIN' ? { noAnswer: true } : {}) };
  }
}

/** What the second vantage point saw for one probe; `unavailable` = it could not be asked (then it proves nothing). */
export type WitnessOutcome = ProbeOutcome | { unavailable: string };

export type Witness = (p: ProbeSpec) => Promise<WitnessOutcome>;

/** The same check, run by curl on the witness machine. Same expectations as the probe: status and latency budget. */
export function sshWitness(w: { ssh: string; identityFile: string | null; name?: string }, run: SshRun = runSsh): Witness {
  return async (p) => {
    const secs = Math.ceil(p.timeoutMs / 1000);
    const cmd = `curl -s -o /dev/null -X ${p.method} --max-time ${secs} -w '%{http_code} %{time_total}' -- ${q(p.url!)}; true`;
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ...(w.identityFile ? ['-i', w.identityFile] : []), w.ssh, cmd];
    let out: string;
    try { out = await run(args, undefined, (secs + 15) * 1000); } catch (e) { return { unavailable: (e as Error).message }; }
    const m = /^(\d{3}) (\d+(?:\.\d+)?)$/.exec(out.trim());
    if (!m) return { unavailable: `תשובה לא מובנת מ-curl: ${out.trim().slice(0, 80)}` };
    const status = Number(m[1]);
    const latencyMs = Math.round(Number(m[2]) * 1000);
    if (status === 0) return { ok: false, status: null, latencyMs, error: 'curl לא קיבל תשובה' };
    const statusOk = p.expect.includes(status);
    const slow = p.maxLatencyMs != null && latencyMs > p.maxLatencyMs;
    return { ok: statusOk && !slow, status, latencyMs,
      error: !statusOk ? `status ${status}, expected ${p.expect.join('|')}` : slow ? `latency ${latencyMs}ms > ${p.maxLatencyMs}ms` : null };
  };
}

/** The measuring machine's own state, for the record when the fault turns out to be the measurer's. */
export function hostLoad(): { load1: number; cpus: number; freeMb: number } {
  let freeMb = -1;
  try { freeMb = Math.round(memInfoMb().availableMb); } catch { /* not linux */ }
  return { load1: Math.round(loadavg()[0]! * 100) / 100, cpus: cpus().length, freeMb };
}

/** What the witness saw pinging each host (null = no readable summary for it); `unavailable` = it could not be asked. */
export type PingWitness = (hosts: string[], timeoutMs: number) => Promise<Map<string, PingStats | null> | { unavailable: string }>;

/** The same ping as the probe, run on the witness machine for all the hosts at once, in parallel, over one ssh. */
export function sshPingWitness(w: { ssh: string; identityFile: string | null; name?: string }, run: SshRun = runSsh): PingWitness {
  return async (hosts, timeoutMs) => {
    const safe = hosts.filter(isPingHost);
    if (!safe.length) return { unavailable: 'אין כתובות לבדוק' };
    // One printf per host: each block is a single small write, so parallel blocks don't interleave.
    const cmd = `for h in ${safe.map(q).join(' ')}; do (o=$(ping -c 20 -i 0.2 -W 2 -q -- "$h" 2>&1); printf '@@ %s\\n%s\\n' "$h" "$o") & done; wait; true`;
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ...(w.identityFile ? ['-i', w.identityFile] : []), w.ssh, cmd];
    let out: string;
    try { out = await run(args, undefined, timeoutMs + 15_000); } catch (e) { return { unavailable: (e as Error).message }; }
    const seen = new Map<string, PingStats | null>();
    for (const block of out.split(/^@@ /m).slice(1)) {
      const nl = block.indexOf('\n');
      const host = (nl < 0 ? block : block.slice(0, nl)).trim();
      if (safe.includes(host)) seen.set(host, parsePing(nl < 0 ? '' : block.slice(nl + 1)));
    }
    if (![...seen.values()].some(Boolean)) return { unavailable: `תשובה לא מובנת מ-ping ב-${w.name ?? w.ssh.replace(/^.*@/, '')}: ${out.trim().slice(0, 80) || '(ריק)'}` };
    return seen;
  };
}

/** http probes of this many projects or more over their latency budget in one tick, fine from the witness, is the measurer's event (sharedSlow), counted to none of them. */
export const SHARED_SLOW_PROJECTS = 3;
/** More than this many latency probes losing pings in one round is one network event, not an alert per node. */
export const SHARED_MIN_NODES = 3;
/** A shared event reaches the owner only once it outlasted this: at `every: 5m`, into the next round. */
export const SHARED_PERSIST_MS = 5 * 60_000;
/** Latency probes due within this of one that is due run with it, so a round of latency probes is one tick. */
const ROUND_SLACK_MS = 60_000;
/** Jitter that lasts wakes: this many latency samples in a row with no clean one (loss continues the run), 30 minutes at
 *  `every: 5m`. Calibrated on 22–26/10: runs of 1–5 happened 754 times and passed by themselves; 6+ happened 7 times (spec §1). */
export const JITTER_SUSTAIN_ROUNDS = 6;
/** The daily jitter digest goes out from this hour, Israel time. */
export const DIGEST_HOUR = 6;
/** Chronic jitter: more than CHRONIC_PER_DAY jitter samples a day, CHRONIC_DAYS days in a row. */
export const CHRONIC_PER_DAY = 3;
export const CHRONIC_DAYS = 3;
const DAY_MS = 86_400_000;
/** At most this many shared jitter rounds are skipped back in one sustained run (2 hours at `every: 5m`). */
const SHARED_SKIP_MAX = 3 * JITTER_SUSTAIN_ROUNDS;
/** The control of a latency round when the charter names none: a host outside the provider, pinged from here beside the nodes.
 *  08/12: from hq-host 1.1.1.1 was 3.3ms avg, 0.6 mdev, while the provider's nodes in the same DC jumped to 65ms. */
export const CONTROL_HOST = '1.1.1.1';
/** The control's rows in probe_results: `control:<host>`, never a probe's key (those are `<project>/<id>`). */
const CONTROL_PREFIX = 'control:';
/** The control's own bar, not its nodes': a node's tight threshold (a LAN node at 0.2ms) would make every control dirty. The latency defaults. */
const CONTROL_LIMITS = { maxAvgMs: 10, maxMdevMs: 20, maxLossPercent: 5 };
/** How many of the worst samples the digest lists when on CHRONIC_DAYS days in a row more than half the rounds were shared with a clean control. */
const PROVIDER_WORST = 5;

/** Over avg or mdev only, the loss under its threshold: jitter. Recorded, counted in the digest, wakes no one. */
export const jitterOnly = (p: ProbeSpec, o: ProbeOutcome): boolean =>
  p.kind === 'latency' && !o.ok && !o.unknown && !!o.ping && o.ping.received > 0 && o.ping.lossPercent <= p.latency!.maxLossPercent;

/** A latency sample that failed on loss (100% included). */
export const lossFailed = (p: ProbeSpec, o: ProbeOutcome): boolean => p.kind === 'latency' && !o.ok && !o.unknown && !jitterOnly(p, o);

/** Kinds whose failure is a service failing: jitter while one of them fails in its project has an impact. Not latency (the
 *  network itself), disk or kubelet (a version skew or a full disk is not something jitter does). A registered kind is one when
 *  it says so (ProbeKind.service). */
const SERVICE_KINDS = new Set<ProbeSpec['kind']>(['http', 'alertmanager']);
const isService = (kind: string): boolean => SERVICE_KINDS.has(kind) || !!kinds.get(kind)?.service;

/** What the digest and the jitter's impact read of a probe: plain data, so it can be sent to the digest's thread. */
export type JitterProbe = Pick<ProbeSpec, 'key' | 'project' | 'id' | 'kind' | 'prod' | 'latency' | 'everyMs'>;

/** Rounds in (from, to] where more than SHARED_MIN_NODES latency probes jittered together: a shared event, the measurer or a
 *  shared path, not any one node (08/12: all 18 nodes of a cluster jittered in the same rounds, and each was listed as chronic).
 *  Their jitter isn't counted to the nodes: not in the digest, not in a sustained run, and a failure in them is no node's impact.
 *  A round is one tick, so its samples share a ts. */
export function sharedJitterRounds(db: Store['db'], probes: JitterProbe[], from: number, to: number): number[] {
  const keys = probes.filter((x) => x.kind === 'latency').map((x) => x.key);
  if (keys.length <= SHARED_MIN_NODES) return [];
  return (db.prepare(`SELECT ts FROM probe_results WHERE jitter = 1 AND ts > ? AND ts <= ? AND probe_id IN (${keys.map(() => '?').join(', ')})
    GROUP BY ts HAVING COUNT(*) > ? ORDER BY ts`).all(from, to, ...keys, SHARED_MIN_NODES) as { ts: number }[]).map((r) => r.ts);
}

/** The shared jitter rounds in (from, to] with what the control saw in each: true clean (the provider's nodes, the measurer is fine),
 *  false dirty (the measurer or its path), null no reading (before the control existed, or its ping didn't answer). A round's
 *  controls share its ts; with more than one host (charters that name different ones) it is clean only when every one was.
 *  By the (probe_id, ts) index: a range of `control:` ids, not LIKE. */
export function sharedJitterKinds(db: Store['db'], probes: JitterProbe[], from: number, to: number): { ts: number; control: boolean | null }[] {
  const rounds = sharedJitterRounds(db, probes, from, to);
  if (!rounds.length) return [];
  const ctl = new Map((db.prepare(`SELECT ts, MIN(ok) ok FROM probe_results WHERE probe_id >= ? AND probe_id < ? AND ts > ? AND ts <= ? GROUP BY ts`)
    .all(CONTROL_PREFIX, CONTROL_PREFIX.slice(0, -1) + ';', from, to) as { ts: number; ok: number }[]).map((r) => [r.ts, r.ok === 1]));
  return rounds.map((ts) => ({ ts, control: ctl.get(ts) ?? null }));
}

/** `t` belongs to a round of `rounds`: from a little before it up to a little before the next one (a failure in the next tick is that tick's). */
const inRound = (rounds: number[], t: number, everyMs: number): boolean => rounds.some((r) => t >= r - ROUND_SLACK_MS && t < r + everyMs - ROUND_SLACK_MS);

/** What jitter on `p` could have done in (from, to]: a failure of a service probe in its project (not one with `prod: false`), or its node not Ready in a
 *  `cluster:` probe's rounds (root-signals.ts, `ready:<node>`; the node by the vmi name in the probe's id). Oldest first.
 *  Not what happened in a shared jitter round (sharedJitterRounds): that is the event's, not the node's. */
export function jitterImpact(db: Store['db'], probes: JitterProbe[], p: JitterProbe, from: number, to: number, service = isService): { ts: number; what: string }[] {
  const shared = sharedJitterRounds(db, probes, from - p.everyMs - ROUND_SLACK_MS, to + ROUND_SLACK_MS);
  return ownImpact(db, probes, p, from, to, service).filter((x) => !inRound(shared, x.ts, p.everyMs));
}

function ownImpact(db: Store['db'], probes: JitterProbe[], p: JitterProbe, from: number, to: number, service = isService): { ts: number; what: string }[] {
  const out: { ts: number; what: string }[] = [];
  const services = probes.filter((x) => x.project === p.project && service(x.kind) && x.prod !== false).map((x) => x.key);
  if (services.length) {
    const rows = db.prepare(`SELECT probe_id, ts FROM probe_results WHERE ok = 0 AND ts > ? AND ts <= ? AND probe_id IN (${services.map(() => '?').join(', ')})`)
      .all(from, to, ...services) as { probe_id: string; ts: number }[];
    for (const r of rows) out.push({ ts: r.ts, what: `${r.probe_id} נכשל` });
  }
  const node = vpsName(p);
  const ready = db.prepare('SELECT ts FROM root_samples WHERE cluster = ? AND key = ? AND value = 0 AND ts > ? AND ts <= ?');
  for (const c of probes.filter((x) => x.kind === 'cluster')) {
    for (const r of ready.all(c.key, `ready:${node}`, from, to) as { ts: number }[]) out.push({ ts: r.ts, what: `הנוד ${node} לא Ready (${c.key})` });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** `shop/api נכשל 3 פעמים, הנוד vmi1 לא Ready פעם אחת`: impacts by what, in the order they first happened. */
const impactText = (xs: { what: string }[]): string => {
  const n = new Map<string, number>();
  for (const x of xs) n.set(x.what, (n.get(x.what) ?? 0) + 1);
  return [...n].map(([w, k]) => `${w} ${k === 1 ? 'פעם אחת' : `${k} פעמים`}`).join(', ');
};

/** `25/10` and the hour, in Israel time. */
export function israel(ts: number): { date: string; day: string; hour: number } {
  const f = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(ts).map((x) => [x.type, x.value]));
  return { date: `${f.year}-${f.month}-${f.day}`, day: `${f.day}/${f.month}`, hour: Number(f.hour) };
}

const utc = (ts: number): string => `${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const vpsName = (p: JitterProbe): string => /vmi\d+/.exec(p.id)?.[0] ?? p.id;

interface DigestRow { ok: number; jitter: number; loss_percent: number | null; avg_ms: number | null; mdev_ms: number | null; latency_ms: number | null; ts: number }

/** The daily digest (spec §4): the last 24 hours by node; a node with chronic jitter is "למעקב", or listed with its
 *  impact when the jitter had one (jitterImpact) in the days counted. Measurement only: it recommends no contact with the provider. null = no latency probes.
 *  It reads a week of every latency probe, spread over the whole table: 7 and 14 seconds from a cold disk. hq asks
 *  it of Digester, never on its loop. `service`: which kinds are a service (the registered kinds are known to hq's thread only). */
export function jitterDigest(db: Store['db'], probes: JitterProbe[], now: number, service = isService): string | null {
  const latency = probes.filter((p) => p.kind === 'latency');
  if (!latency.length) return null;
  const lines: string[] = ['סיכום jitter יומי, 24 השעות האחרונות לפי נוד:'];
  const hit: string[] = [];
  const watch: string[] = [];
  // A round where many nodes jittered together is one shared event: its samples are not counted to any node.
  const shared = new Set(sharedJitterRounds(db, probes, now - 7 * DAY_MS, now));
  for (const p of latency) {
    const rows = (db.prepare('SELECT ok, jitter, loss_percent, avg_ms, mdev_ms, latency_ms, ts FROM probe_results WHERE probe_id = ? AND ts > ? AND ts <= ?')
      .all(p.key, now - 7 * DAY_MS, now) as unknown as DigestRow[]).filter((r) => !(r.jitter === 1 && shared.has(r.ts)));
    const avg = (r: DigestRow) => r.avg_ms ?? r.latency_ms;
    const day = rows.filter((r) => r.ts > now - DAY_MS);
    const jit = day.filter((r) => r.jitter === 1).length;
    const loss = day.filter((r) => r.ok === 0 && r.jitter === 0 && r.loss_percent != null).length; // rows from before v32 carry no loss
    const maxAvg = Math.max(-1, ...day.map((r) => avg(r) ?? -1));
    lines.push(`- ${p.key} (${p.latency!.host}): jitter ${jit}, אובדן ${loss}, avg מקסימלי ${maxAvg >= 0 ? `${maxAvg}ms` : '—'}`);
    // Days counted back from now, 24 hours each; the streak is the run of days over the bar ending today.
    const perDay = Array.from({ length: 7 }, (_, i) => rows.filter((r) => r.jitter === 1 && r.ts > now - (i + 1) * DAY_MS && r.ts <= now - i * DAY_MS));
    let streak = 0;
    while (streak < perDay.length && perDay[streak]!.length > CHRONIC_PER_DAY) streak++;
    if (streak < CHRONIC_DAYS) continue;
    const days = perDay.slice(0, streak).reverse();
    // An impact counts while the node jittered: within a round of one of its jitter samples.
    const jitTs = days.flat().map((r) => r.ts);
    const impact = jitterImpact(db, probes, p, now - streak * DAY_MS - p.everyMs - ROUND_SLACK_MS, now, service)
      .filter((x) => jitTs.some((t) => x.ts >= t - ROUND_SLACK_MS && x.ts <= t + p.everyMs + ROUND_SLACK_MS));
    if (!impact.length) { watch.push(`- ${vpsName(p)} (${p.latency!.host}), ${streak} ימים ברצף, בלי כשל שירות ובלי נוד לא Ready בזמן ה-jitter.`); continue; }
    const worst = days.flat().sort((a, b) => (avg(b) ?? 0) - (avg(a) ?? 0)).slice(0, 3);
    const end = (i: number) => israel(now - (streak - 1 - i) * DAY_MS).day;
    hit.push(`- ${vpsName(p)} (${p.latency!.host}), ${streak} ימים ברצף. השפעה בזמן ה-jitter: ${impactText(impact)}.`,
      `  דגימות מעל הסף ב-24 שעות עד: ${days.map((d, i) => `${end(i)}: ${d.length}`).join(', ')}. הגרועות: ${worst.map((r) => `${utc(r.ts)} avg ${avg(r) ?? '?'}ms, mdev ${r.mdev_ms ?? '?'}ms`).join('; ')}.`);
  }
  if (hit.length) lines.push('', `jitter קבוע (יותר מ-${CHRONIC_PER_DAY} ביום, ${CHRONIC_DAYS} ימים ברצף ויותר) עם השפעה:`, ...hit);
  if (watch.length) lines.push('', 'למעקב: jitter קבוע בלי השפעה.', ...watch);
  if (!hit.length && !watch.length) lines.push('', 'אין נוד עם jitter קבוע.');
  if (shared.size) lines.push('', ...sharedLines(db, probes, now));
  return lines.join('\n');
}

/** What the digest's thread is asked: the probes as plain data, and the kinds among them that are a service. */
export interface DigestJob { probes: JitterProbe[]; services: string[]; now: number }

export const digestJob = (probes: ProbeSpec[], now: number): DigestJob => ({
  probes: probes.map(({ key, project, id, kind, prod, latency, everyMs }) => ({ key, project, id, kind, prod, latency, everyMs })),
  services: [...new Set(probes.map((p) => p.kind))].filter(isService), now });

/** One job, where it is called: the worker's side, and a store in memory (tests). */
export const answerDigest = (db: Store['db'], job: DigestJob): string | null => jitterDigest(db, job.probes, job.now, (kind) => job.services.includes(kind));

/** No one waits for the digest, and one given up on starts over: well above the 14 seconds it took from a cold, loaded disk. */
const DIGEST_WAIT_MS = 5 * 60_000;

/** `jitterDigest` on its own thread (digest-worker.ts). */
export class Digester extends AskWorker<DigestJob> {
  constructor(store: Store) {
    super({ name: 'jitter digest', url: new URL('./digest-worker.ts', import.meta.url), silentMs: DIGEST_WAIT_MS, askMs: DIGEST_WAIT_MS, here: answerDigest }, store);
  }

  digest(probes: ProbeSpec[], now: number): Promise<string | null> { return this.ask(digestJob(probes, now)) as Promise<string | null>; }
}

/** The digest's part on shared jitter rounds: a line per what the control saw (clean, dirty, no reading), for 24 hours and 7 days,
 *  and the days, nodes and worst samples when the clean ones were most of the rounds CHRONIC_DAYS days in a row. */
function sharedLines(db: Store['db'], probes: JitterProbe[], now: number): string[] {
  const kinds = sharedJitterKinds(db, probes, now - 7 * DAY_MS, now);
  const rounds = (n: number) => n === 1 ? 'סבב משותף אחד' : `${n} סבבים משותפים`;
  const count = (c: boolean | null) => {
    const xs = kinds.filter((k) => k.control === c);
    return { day: xs.filter((k) => k.ts > now - DAY_MS).length, week: xs.length };
  };
  const controls = [...new Set(probes.filter((p) => p.kind === 'latency').map((p) => p.latency!.control))].join(', ');
  const out = [`סבבים משותפים: יותר מ-${SHARED_MIN_NODES} נודים ב-jitter באותו סבב. ה-jitter בהם לא נספר לנודים, וכשל שירות בזמנם לא נזקף להם. ביקורת: ping ל-${controls} באותו סבב.`];
  const line = (c: boolean | null, what: string) => {
    const n = count(c);
    if (n.week) out.push(`- ${rounds(n.day)} ב-24 השעות האחרונות (${rounds(n.week)} ב-7 הימים) ${what}`);
  };
  line(true, 'עם ביקורת נקייה: jitter בכל צמתי הספק, המודד תקין.');
  line(false, 'שגם הביקורת בהם ב-jitter: המודד או הנתיב.');
  line(null, 'בלי מדידת ביקורת: אי אפשר להבדיל בין המודד לבין הספק.');
  // Days counted back from now, 24 hours each, as the nodes' streak: a day is over the bar when the shared rounds with a clean
  // control were more than half of its latency rounds.
  const keys = probes.filter((p) => p.kind === 'latency').map((p) => p.key);
  const all = (db.prepare(`SELECT DISTINCT ts FROM probe_results WHERE ts > ? AND ts <= ? AND probe_id IN (${keys.map(() => '?').join(', ')})`)
    .all(now - 7 * DAY_MS, now, ...keys) as { ts: number }[]).map((r) => r.ts);
  const clean = kinds.filter((k) => k.control === true).map((k) => k.ts);
  const inDay = (ts: number[], i: number) => ts.filter((t) => t > now - (i + 1) * DAY_MS && t <= now - i * DAY_MS).length;
  const perDay = Array.from({ length: 7 }, (_, i) => ({ clean: inDay(clean, i), total: inDay(all, i) }));
  let streak = 0;
  while (streak < perDay.length && perDay[streak]!.clean * 2 > perDay[streak]!.total) streak++;
  if (streak < CHRONIC_DAYS) return out;
  const from = now - streak * DAY_MS;
  const cleanSet = new Set(clean.filter((t) => t > from));
  const rows = (db.prepare(`SELECT probe_id, ts, avg_ms, latency_ms, mdev_ms FROM probe_results WHERE jitter = 1 AND ts > ? AND ts <= ? AND probe_id IN (${keys.map(() => '?').join(', ')})`)
    .all(from, now, ...keys) as { probe_id: string; ts: number; avg_ms: number | null; latency_ms: number | null; mdev_ms: number | null }[]).filter((r) => cleanSet.has(r.ts));
  const ctl = new Map((db.prepare(`SELECT ts, MAX(avg_ms) avg, MAX(mdev_ms) mdev FROM probe_results WHERE probe_id >= ? AND probe_id < ? AND ts > ? AND ts <= ? GROUP BY ts`)
    .all(CONTROL_PREFIX, CONTROL_PREFIX.slice(0, -1) + ';', from, now) as { ts: number; avg: number | null; mdev: number | null }[]).map((r) => [r.ts, r]));
  const byKey = new Map(probes.filter((p) => p.kind === 'latency').map((p) => [p.key, p]));
  const nodes = [...new Set(rows.map((r) => r.probe_id))].map((k) => byKey.get(k)!).filter(Boolean);
  const worst = [...rows].sort((a, b) => (b.avg_ms ?? b.latency_ms ?? 0) - (a.avg_ms ?? a.latency_ms ?? 0)).slice(0, PROVIDER_WORST);
  const end = (i: number) => israel(now - (streak - 1 - i) * DAY_MS).day;
  const days = perDay.slice(0, streak).reverse();
  out.push('', `${streak} ימים ברצף שבהם יותר ממחצית הסבבים היו משותפים עם ביקורת נקייה (24 שעות עד: ${days.map((d, i) => `${end(i)}: ${d.clean} מתוך ${d.total}`).join(', ')}).`,
    `- הנודים (${nodes.length}): ${nodes.map((p) => `${vpsName(p)} (${p.latency!.host})`).join(', ')}.`,
    `- ${worst.length} הדגימות הגרועות:`,
    ...worst.map((r) => {
      const c = ctl.get(r.ts);
      return `  - ${utc(r.ts)}, ${vpsName(byKey.get(r.probe_id)!)}: avg ${r.avg_ms ?? r.latency_ms ?? '?'}ms, mdev ${r.mdev_ms ?? '?'}ms; ביקורת: avg ${c?.avg ?? '?'}ms, mdev ${c?.mdev ?? '?'}ms`;
    }));
  return out;
}

/** One network event: more than SHARED_MIN_NODES latency probes lost pings in one round. Kept in meta, so a restart
 *  continues it (and closes what the owner was sent) instead of opening a second one. */
interface SharedOutage { since: number; lastRound: number; rounds: number; members: Set<string>; owner: boolean; held: boolean;
  /** Opened while the witness saw every lost node clean: a measurement event, the monitoring lead wasn't woken. Ends when the witness doesn't. */
  measurer?: boolean }
const OUTAGE_META = 'probes.shared_outage';
/** The last shared event that ended: its members' loss inside it doesn't count toward sustained jitter after it. */
const OUTAGE_LAST_META = 'probes.shared_outage_last';
/** Per latency probe (`<this>.<key>`): its loss here that the witness saw clean was already told. Cleared by a healthy sample. */
const PATH_TOLD_META = 'probes.latency_path_told';

/** An open failure of a fail_for probe: since = its first failure that got an answer, moved on by every stretch without an answer
 *  (from the answered failure before it to the one after it: the clock is frozen there); answered = the last answered failure;
 *  gap = a failure without an answer came after it; last = the last run (retry or scheduled);
 *  asked = it was crossed and the witness was asked (then only scheduled runs cross again, as with fail_after).
 *  In memory: a restart starts the clock over, which costs at most fail_for. */
interface FailFor { since: number; answered: number; gap: boolean; last: number; asked: boolean }

/** The entries of probes that run on the one before (reload), by key: a restart before the deploy keeps them running too. */
const KEPT_META = 'probes.kept';

/** The probes that can't read now (probe-unread.ts), by key. */
const UNREAD_META = 'probes.unread';

/** How long a run may take before it is given up: every read has a timeout of its own, so one still out after this never returns.
 *  One the tick waits for holds the others' results, and is a single read. One that runs alone may be a few reads in a row. */
export const runLimitMs = (p: ProbeSpec): number => p.kind === 'cluster' || kinds.get(p.kind)?.alone ? Math.max(3 * p.timeoutMs, p.timeoutMs + 90_000) : p.timeoutMs + 30_000;

export class ProbeRunner {
  probes: ProbeSpec[] = [];
  run: (p: ProbeSpec) => Promise<ProbeOutcome> = (p) => p.kind === 'disk' ? runDiskProbe(p) : p.kind === 'latency' ? runLatencyProbe(p)
    : p.kind === 'kubelet' ? runKubeletProbe(p) : p.kind === 'runners' ? runRunnersProbe(p) : p.kind === 'alertmanager' ? runAlertmanagerProbe(p)
    : kinds.has(p.kind) ? kinds.get(p.kind)!.run(p, this.ctx) : runHttpProbe(p);
  /** Second vantage point, asked before an anomaly wakes the monitoring lead. null = none configured. */
  witness: Witness | null;
  /** The same second vantage point for latency: ping from the witness machine. null = none configured (then a shared event has no witness). */
  pingWitness: PingWitness | null;
  /** The control's ping from here (controlRound). null = no control (a test that doesn't ask for one). */
  controlPing: PingRun | null = localPing;
  /** How the messages name the witness machine and this one. */
  witnessName: string;
  machine: string = hostname();
  host: () => { load1: number; cpus: number; freeMb: number } = hostLoad;
  /** How long hq's loop is frozen from now until the returned function is called (a test's own). */
  freezes: () => () => number = watchFreezes;
  /** When a run that hasn't returned is given up (a test's own). */
  limitMs: (p: ProbeSpec) => number = runLimitMs;
  /** What the registered kinds' hooks get. */
  readonly ctx: ProbeContext;
  /** Root signals of the `cluster:` probes: their own findings and messages, not probe_results. */
  readonly roots: RootWatch;
  /** The daily digest's thread. */
  readonly digester: Digester;
  private digesting = false;
  private stopping = false;
  private measurerEpisode = false;
  private outageLoaded: SharedOutage | null | undefined;
  private inflight = new Set<string>();
  private failFor = new Map<string, FailFor>();

  private store: Store;
  private cfg: HqConfig;
  private mailbox: Mailbox;
  private inbox: Inbox | null;
  constructor(store: Store, cfg: HqConfig, mailbox: Mailbox, inbox: Inbox | null = null) {
    this.store = store;
    this.cfg = cfg;
    this.mailbox = mailbox;
    this.inbox = inbox;
    this.digester = new Digester(store);
    this.witness = cfg.probeWitness ? sshWitness(cfg.probeWitness) : null;
    this.pingWitness = cfg.probeWitness ? sshPingWitness(cfg.probeWitness) : null;
    this.witnessName = cfg.probeWitness?.name ?? cfg.probeWitness?.ssh.replace(/^.*@/, '') ?? 'נקודה שנייה';
    const runner = this;  // eslint-disable-line @typescript-eslint/no-this-alias
    this.ctx = {
      store, mailbox, get lead() { return cfg.monitoringLeadId; }, inflight: this.inflight,
      get probes() { return runner.probes; },
      state: (key) => this.state(key),
      run: (p) => this.runWithin(p),
      record: (p, o, now) => { this.record(p, o, false, now); },
      known: (id) => getIdentity(this.store, id)?.active === 1,
    };
    this.roots = new RootWatch(store, mailbox, inbox, cfg.monitoringLeadId);
    this.roots.failingService = (cluster) => this.failingService(this.probes.find((p) => p.key === cluster)?.project ?? cluster.split('/')[0]!);
  }

  get toggleKey(): string { return `${this.cfg.monitoringLeadId}/prod-probes`; }

  /** The charters' probes as they are now. What a probe has gathered (probe_state, an open anomaly, its fail_for clock) is by its
   *  key and stays. `live` (company-sync.ts): hq is running, and its probe kinds are those of the last deploy. A probe that runs
   *  and whose new entry this hq can't read keeps running on the entry it had, instead of going quiet until the deploy, also over a
   *  restart in between (KEPT_META); its new entry, and a new probe hq can't read, are told once. */
  reload(opts: { live?: boolean } = {}): ProbeSpec[] {
    this.roots.lead = this.cfg.monitoringLeadId;
    const was = new Map(this.probes.map((p) => [p.key, p]));
    const keptWas = JSON.parse(this.store.getMeta(KEPT_META) || '{}') as Record<string, ProbeSpec['raw']>;
    const kept: typeof keptWas = {};
    this.probes = loadProbes(this.cfg.companyDir).map((p) => {
      if (p.kind !== 'unsupported') return p;
      const raw = (opts.live && was.get(p.key)?.kind !== 'unsupported' ? was.get(p.key)?.raw : undefined) ?? keptWas[p.key];
      const old = raw && parseCharterProbes(p.project, `---\n${JSON.stringify({ monitoring: [raw] })}\n---\n`).find((x) => x.key === p.key && x.kind !== 'unsupported');
      if (old) kept[p.key] = old.raw;
      const h = createHash('sha1').update(p.reason ?? '').digest('hex').slice(0, 8);
      if (old || (opts.live && !p.unknownKind && !was.has(p.key))) this.mailbox.tell({ msg_id: `probe-${p.key}-waits-${h}`, from: 'hq', to: this.cfg.monitoringLeadId, kind: 'system', priority: 'next',
        body: `${p.key} באמנה של ${p.project} ${old ? 'השתנה, ובינתיים רץ כמו קודם' : 'נוסף, ועוד לא רץ'}: ${p.reason}. אם זה תלוי בשינוי ב-company/local או במנוע, הוא מחכה לפריסה של hq. אחרת צריך לתקן את הרשומה.` });
      return old ?? p;
    });
    this.store.setMeta(KEPT_META, JSON.stringify(kept));
    // A clock of a probe that no longer has fail_for (or is gone) would keep its retries going.
    for (const k of this.failFor.keys()) if (!this.probes.some((p) => p.key === k && p.failForMs != null)) this.failFor.delete(k);
    const bad = this.probes.filter((p) => p.kind === 'unsupported');
    this.store.emit('probes.loaded', this.cfg.monitoringLeadId, { count: this.probes.length, unsupported: bad.map((p) => p.key), ...(Object.keys(kept).length ? { kept: Object.keys(kept) } : {}) });
    // Not silent: a probe of a kind this hq doesn't have (its module not loaded) is told once to the monitoring lead (the msg_id keeps
    // it to one per reason). A malformed entry of a known kind is in the event and the summary, with its reason.
    for (const p of bad.filter((x) => x.unknownKind)) {
      const h = createHash('sha1').update(p.reason ?? '').digest('hex').slice(0, 8);
      this.mailbox.tell({ msg_id: `probe-${p.key}-unsupported-${h}`, from: 'hq', to: this.cfg.monitoringLeadId, kind: 'system', priority: 'next',
        body: `${p.key} באמנה של ${p.project} לא רץ: ${p.reason}. אם הסוג נוסף ב-company/local/hq-probes או במנוע, הוא נטען בפריסה הבאה של hq. אחרת, לתקן את הרשומה באמנה.` });
    }
    return this.probes;
  }

  state(key: string): ProbeStateRow | undefined {
    return this.store.db.prepare('SELECT * FROM probe_state WHERE probe_id = ?').get(key) as ProbeStateRow | undefined;
  }

  /** Run every due probe. Observe-only: the only side effect outside the store is a message to רותם. */
  async tick(): Promise<void> {
    // A.6: an automation that isn't written in its team's contract doesn't exist. The switch is rotem/prod-probes.
    if (!this.store.toggle(this.toggleKey)) { this.failFor.clear(); return; }  // back on later: an old clock would cross at once
    const now = this.store.now();
    const isDue = (p: ProbeSpec, slack = 0) => {
      const last = this.state(p.key)?.last_run_at;
      return !last || (inRoundKind(p) ? now - last >= p.everyMs - slack : now >= nextDue(p, last));
    };
    // Root signals: a round per cluster, on its own (a 3-minute ssh doesn't hold the other probes back).
    for (const p of this.probes.filter((x) => x.kind === 'cluster' && !this.inflight.has(x.key) && isDue(x))) void this.clusterRound(p, now);
    // The registered kinds' own work (reads that run alone, scans): started here, never awaited.
    for (const k of kinds.values()) if (k.tick) k.tick(this.probes.filter((x) => x.kind === k.kind), this.ctx, now);
    const runnable = this.probes.filter((p) => p.kind !== 'unsupported' && p.kind !== 'cluster' && !kinds.get(p.kind)?.alone && !this.inflight.has(p.key));
    // A round of latency is one tick: one that is due takes along those almost due, and they all record this tick's time.
    const latencyDue = runnable.some((p) => p.kind === 'latency' && isDue(p));
    const due = runnable.filter((p) => isDue(p) || (latencyDue && p.kind === 'latency' && isDue(p, ROUND_SLACK_MS)));
    // fail_for: an open failure is looked at again every FAIL_FOR_RETRY_MS, until the first success (or it was crossed and
    // the witness said it is us: then the schedule goes on as with fail_after). An anomaly that is open keeps the retries, for a fast note.
    const retries = runnable.filter((p) => {
      const f = this.failFor.get(p.key);
      return !!f && p.failForMs != null && !due.includes(p) && (!f.asked || this.state(p.key)?.anomaly_open === 1) && now - f.last >= FAIL_FOR_RETRY_MS;
    });
    const crossed: ProbeSpec[] = [];
    const sustained: ProbeSpec[] = [];
    const round: { p: ProbeSpec; o: ProbeOutcome }[] = [];
    const dueLatency = due.filter((p) => p.kind === 'latency');
    const control = dueLatency.length && this.controlPing ? this.controlRound(dueLatency, now, this.controlPing) : Promise.resolve();
    const stalled: { probe: string; ms: number }[] = [];
    const ran = await Promise.all([...due.map((p) => ({ p, retry: false })), ...retries.map((p) => ({ p, retry: true }))].map(async ({ p, retry }) => {
      this.inflight.add(p.key);
      try {
        return { p, retry, o: p.kind === 'http' ? await this.runApart(p, stalled) : await this.runWithin(p) };
      } finally { this.inflight.delete(p.key); }
    }));
    if (!this.store.db.open) return;  // hq closed while a read hung
    if (stalled.length) this.store.emit('probe.measurer_fault', this.cfg.monitoringLeadId, { kind: 'hq_stall', machine: this.machine, probes: stalled });
    // Recorded once the whole tick is in, so a slowness shared by several projects is seen as one before any of them counts it.
    const outcomes = await this.sharedSlow(ran);
    // And written as one: each outcome is three rows or more, and each row on its own was a transaction with its own pages in the
    // WAL: 750 writes to the file for 35 probes, now about 165.
    this.store.together(() => {
      for (const { p, retry, o } of outcomes) {
        if (p.kind === 'latency') round.push({ p, o });
        const r = this.record(p, o, true, now, retry);
        if (r === 'crossed') crossed.push(p);
        else if (r === 'sustained') sustained.push(p);
      }
    });
    this.tellUnread(now);
    await control;
    if (round.length) await this.sharedRound(round, now);
    // After the round: a node that this round put inside a shared event has no anomaly of its own, as with loss.
    // Counted again: an event that ended this round no longer lends its loss to the run.
    for (const p of sustained) if (!this.outage?.members.has(p.key) && this.state(p.key)?.anomaly_open !== 1 && this.badRun(p, now) >= JITTER_SUSTAIN_ROUNDS) this.sustainedJitter(p, now);
    // A node inside an open shared event has no anomaly of its own: the event speaks for it.
    const own = crossed.filter((p) => !this.outage?.members.has(p.key));
    if (own.length) await this.confirm(own, round);
    // The measurer episode is about http (the witness): a disk or a jittery node failing for days must not keep it muted.
    else if (!crossed.length && !this.probes.some((p) => p.kind === 'http' && p.prod !== false && (this.state(p.key)?.consecutive_failures ?? 0) > 0)) this.measurerEpisode = false;
    this.digest(now);
  }

  /** `run` that always returns: one that hangs or throws is a round with no answer, like any other. It would hold the tick's results
   *  and stay in `inflight`, never run again and never told. What it returns later is dropped. */
  private async runWithin(p: ProbeSpec): Promise<ProbeOutcome> {
    const t0 = performance.now(), limit = this.limitMs(p);
    const none = (error: string): ProbeOutcome => ({ ok: false, unknown: true, status: null, latencyMs: Math.round(performance.now() - t0), error });
    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<ProbeOutcome>((res) => { timer = setTimeout(() => res(none(`הקריאה לא חזרה אחרי ${Math.round(limit / 1000)} שניות`)), limit); timer.unref(); });
    try { return await Promise.race([this.run(kinds.get(p.kind)?.prepare?.(p, this.ctx) ?? p), hung]); } catch (e) { return none((e as Error).message); } finally { clearTimeout(timer); }
  }

  private unreadState(): UnreadState {
    try { return (JSON.parse(this.store.getMeta(UNREAD_META) || '{}') ?? {}) as UnreadState; } catch { return {}; }  // unreadable: from now
  }

  /** One round of a probe for probe-unread.ts: read (error null), or why not. */
  private noteUnread(p: ProbeSpec, error: string | null, now: number): void {
    const st = this.unreadState();
    if (error == null && !st[p.key]) return;
    noteRead(st, p.key, error, now, p.everyMs);
    this.store.setMeta(UNREAD_META, JSON.stringify(st));
  }

  /** What a probe that can't read doesn't see, and where. */
  private unreadOf(p: ProbeSpec): UnreadOf {
    const own = kinds.get(p.kind)?.unread?.(p);
    const host = own?.host ?? p.disk?.host ?? p.latency?.host ?? p.kubelet?.target ?? p.runners?.target ?? p.alertmanager?.target ?? p.cluster?.ssh ?? (p.url && URL.canParse(p.url) ? new URL(p.url).host : null);
    const what = own?.what ?? (p.disk ? `אם הדיסק מתמלא (${p.disk.path})` : p.latency ? 'אובדן ועיכוב ברשת אל השרת' : p.kubelet ? 'אם נוד מריץ kubelet בגרסה אחרת מהמאסטר'
      : p.runners ? `אם runner של GitHub Actions נפל ב-${p.runners.machine}` : p.alertmanager ? 'את ההתראות של הקלאסטר' : p.cluster ? 'את אותות השורש של הקלאסטר'
      : p.kind === 'http' ? `אם ${p.url} עונה` : `את מה ש-${p.key} בודקת`);
    return { what, host: host ?? null, cc: own?.cc ?? [], prod: p.prod !== false };
  }

  /** The probes that can't read, and those that read again: one message each way, to the lead and the probes' cc (probe-unread.ts). */
  private tellUnread(now: number): void {
    const st = this.unreadState(), was = JSON.stringify(st);
    const spec = new Map(this.probes.map((p) => [p.key, p]));
    const of = (key: string) => { const p = spec.get(key); return p ? this.unreadOf(p) : null; };
    const { blind, back } = unreadRound(st, of, now);
    const lead = this.cfg.monitoringLeadId, tz = readTimeZone(this.cfg.companyDir);
    const send = (keys: string[], id: string, event: string, kind: 'probe_anomaly' | 'system', body: typeof blindBody) => {
      if (!keys.length) return;
      const items = keys.map((key) => ({ key, u: st[key]!, of: of(key)! }));
      const level = (xs: typeof items) => xs.some((x) => x.of.prod) ? 'next' as const : 'later' as const;
      const msg_id = `probes-${id}-${now}`;
      this.mailbox.tell({ msg_id, from: 'hq', to: lead, kind, priority: level(items), fyi: id === 'read-again', body: body(items, now, tz) });
      for (const c of new Set(items.flatMap((x) => x.of.cc))) {
        if (c === lead || getIdentity(this.store, c)?.active !== 1) continue;
        const its = items.filter((x) => x.of.cc.includes(c));
        this.mailbox.tell({ msg_id: `${msg_id}-cc-${c}`, from: 'hq', to: c, kind: 'system', priority: level(its), fyi: id === 'read-again',
          body: `העתק לידיעה: ההודעה נשלחה ${pre('ל', this.mailbox.label(lead))} (${lead}), והטיפול שם.\n${body(its, now, tz)}` });
      }
      for (const { key, u } of items) this.store.emit(event, lead, { probe: key, since: u.since, rounds: u.rounds, error: u.error, msg: msg_id });
    };
    send(blind, 'unread', 'probe.blind', 'probe_anomaly', blindBody);
    send(back, 'read-again', 'probe.reads', 'system', backBody);
    for (const k of back) delete st[k];
    if (JSON.stringify(st) !== was) this.store.setMeta(UNREAD_META, JSON.stringify(st));
  }

  /** An http probe, told apart from hq's own freezes. The request, its clock and its timeout all live on hq's loop: while the
   *  loop is frozen a service that answered in 40ms reads as a timeout or as slow. A probe that failed that way, with a freeze of
   *  STALL_MS or more inside it, is asked again at once; frozen again too, it is unknown, and counts to no service. A wrong status is
   *  the service's answer however late it was read, and always counts. */
  private async runApart(p: ProbeSpec, stalled: { probe: string; ms: number }[]): Promise<ProbeOutcome> {
    for (let again = false; ; again = true) {
      const frozen = this.freezes();
      let o: ProbeOutcome, ms: number;
      try { o = await this.runWithin(p); } finally { ms = frozen(); }
      if (o.ok || o.unknown || ms < STALL_MS || !(o.slow || o.status == null)) return o;
      stalled.push({ probe: p.key, ms });
      if (again) return { ...o, ok: false, unknown: true, slow: undefined, error: `${o.error}; hq עצמו קפא ל-${ms}ms בזמן הבדיקה: אירוע של המודד, לא של השירות` };
    }
  }

  /** http probes of SHARED_SLOW_PROJECTS or more projects over their latency budget in one tick, with the right status, look like
   *  the measurer stalling (its DNS, its CPU), not those services, which live on different servers (08/12 11:12: fourteen probes of
   *  five projects at 5.1–5.3s). Only the second point decides it, as with loss: the witness is asked for one of them per project,
   *  and only when every one is fine from there do they all become unknown, counted to no project, one event. Slow there too,
   *  no witness, or it couldn't be asked: they count as before, so a real slowness across projects still wakes someone.
   *  A status failure in the same tick is never part of it. */
  private async sharedSlow<T extends { p: ProbeSpec; o: ProbeOutcome }>(ran: T[]): Promise<T[]> {
    const slow = ran.filter(({ p, o }) => p.kind === 'http' && o.slow);
    const projects = [...new Set(slow.map(({ p }) => p.project))];
    if (projects.length < SHARED_SLOW_PROJECTS || !this.witness) return ran;
    const witness = this.witness;
    const asked = await Promise.all(projects.map(async (project) => {
      const p = slow.find((x) => x.p.project === project)!.p;
      return { p, w: await witness(p).catch((e: Error) => ({ unavailable: e.message })) };
    }));
    if (!asked.every(({ w }) => !('unavailable' in w) && w.ok)) return ran;
    const host = this.host();
    this.store.emit('probe.measurer_fault', this.cfg.monitoringLeadId, { kind: 'http_latency', machine: this.machine, projects,
      probes: slow.map(({ p, o }) => ({ probe: p.key, latency_ms: o.latencyMs, dns_ms: o.dnsMs ?? null })),
      witness: asked.map(({ p, w }) => ({ probe: p.key, latency_ms: (w as ProbeOutcome).latencyMs })), ...host });
    return ran.map((x) => !slow.includes(x) ? x : { ...x, o: { ...x.o, ok: false, unknown: true, slow: undefined,
      error: `${x.o.error}; איטיות משותפת ל-${projects.length} פרויקטים באותו סבב, ותקינים מ-${this.witnessName}: אירוע של המודד, לא של השירות` } });
  }

  /** The control of a latency round: the same ping to each control host its probes name (CONTROL_HOST by default), from here,
   *  judged by CONTROL_LIMITS. Recorded in probe_results as `control:<host>` with the round's ts, ok = clean (no avg, mdev or loss
   *  over the bar), jitter as a node's (jitterOnly), and no probe_state: it is no probe, wakes no one, and only the digest reads it.
   *  A control with no reading (no summary, or not one reply: ICMP blocked on the way out reads as 100% loss) is no measurement, not a
   *  dirty one; and a round is recorded only when every control host of it has a reading, so a clean one never stands for one unread.
   *  Never throws: a failing control must not stop the nodes' round. */
  private async controlRound(latency: ProbeSpec[], now: number, ping: PingRun): Promise<void> {
    try {
      const hosts = new Map<string, number>();
      for (const p of latency) hosts.set(p.latency!.control, Math.max(hosts.get(p.latency!.control) ?? 0, p.timeoutMs));
      const read = await Promise.all([...hosts].map(async ([host, timeoutMs]) => {
        const spec: ProbeSpec = { key: `${CONTROL_PREFIX}${host}`, project: '', id: host, kind: 'latency', method: 'GET', expect: [], maxLatencyMs: null,
          latency: { host, control: host, ...CONTROL_LIMITS }, everyMs: latency[0]!.everyMs, timeoutMs, failAfter: 0, failForMs: null, raw: {} };
        return { spec, o: await runLatencyProbe(spec, ping) };
      }));
      const unread = read.filter(({ o }) => o.unknown || !o.ping || o.ping.received === 0);
      if (unread.length) {
        for (const { spec, o } of unread) this.store.emit('probe.control_unknown', this.cfg.monitoringLeadId, { host: spec.latency!.host, error: o.error });
        return;
      }
      const ins = this.store.db.prepare(`INSERT INTO probe_results (probe_id, ok, status, latency_ms, error, ts, jitter, loss_percent, avg_ms, mdev_ms) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`);
      for (const { spec, o } of read) ins.run(spec.key, o.ok ? 1 : 0, o.latencyMs, o.error, now, jitterOnly(spec, o) ? 1 : 0, o.ping!.lossPercent, o.ping!.avg, o.ping!.mdev);
    } catch (e) {
      this.store.emit('probe.control_unknown', this.cfg.monitoringLeadId, { error: (e as Error).message });
    }
  }

  /** One round of root signals on a cluster. Its time is noted in probe_state (when it is due); its findings live in root_findings. */
  async clusterRound(p: ProbeSpec, now = this.store.now()): Promise<void> {
    this.inflight.add(p.key);
    try {
      this.store.db.prepare(`INSERT INTO probe_state (probe_id, project, last_run_at) VALUES (?, ?, ?)
        ON CONFLICT(probe_id) DO UPDATE SET last_run_at = excluded.last_run_at`).run(p.key, p.project, now);
      const limit = this.limitMs(p);
      let timer: NodeJS.Timeout | undefined;
      const hung = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`הקריאה לא חזרה אחרי ${Math.round(limit / 1000)} שניות`)), limit); });
      let over = false;  // given up: what it reads later is dropped, as with the other kinds
      try { await Promise.race([this.roots.round(p.key, p.cluster!, p.timeoutMs, () => over), hung]); } finally { over = true; clearTimeout(timer); }
      this.noteUnread(p, null, now);  // it came back: a read that failed is the round's own to tell (UNKNOWN_ROUNDS)
    } catch (e) {
      this.store.emit('roots.error', this.cfg.monitoringLeadId, { probe: p.key, error: (e as Error).message });
      this.noteUnread(p, (e as Error).message, now);
    } finally { this.inflight.delete(p.key); }
  }

  /** The daily jitter digest to the monitoring lead, once a day from DIGEST_HOUR Israel time (part of prod-probes, its switch). Read on its own thread:
   *  the tick doesn't wait for it, and while one is read the next ticks start no other. */
  private digest(now: number): void {
    const il = israel(now);
    if (il.hour < DIGEST_HOUR || this.digesting || this.stopping) return;
    const key = `probes.jitter_digest.${il.date}`;
    if (this.store.getMeta(key)) return;
    this.digesting = true;
    this.store.bg(this.sendDigest(now, il.date, key).finally(() => { this.digesting = false; }), 'probes.digest');
  }

  private async sendDigest(now: number, date: string, key: string): Promise<void> {
    let body: string | null;
    try { body = await this.digester.digest(this.probes, now); } catch (e) { if (this.stopping) return; throw e; }  // the next start sends it
    if (body) this.mailbox.tell({ msg_id: `probe-jitter-digest-${date}`, from: 'hq', to: this.cfg.monitoringLeadId, kind: 'system', priority: 'later', body });
    this.store.setMeta(key, String(now)); // after it went out: a failure tries again next tick (the msg_id keeps it to one)
    if (body) this.store.emit('probe.jitter_digest', this.cfg.monitoringLeadId, { date });
  }

  async stop(): Promise<void> { this.stopping = true; await this.digester.stop(); }

  private get outage(): SharedOutage | null {
    if (this.outageLoaded === undefined) {
      let o: SharedOutage | null = null;
      try {
        const j = JSON.parse(this.store.getMeta(OUTAGE_META) || 'null') as (Omit<SharedOutage, 'members'> & { members: string[] }) | null;
        if (j) o = { ...j, members: new Set(j.members) };
      } catch { /* unreadable: no event */ }
      this.outageLoaded = o;
    }
    return this.outageLoaded;
  }

  private set outage(o: SharedOutage | null) {
    this.outageLoaded = o;
    this.store.setMeta(OUTAGE_META, o ? JSON.stringify({ ...o, members: [...o.members] }) : '');
  }

  /** http that really fails: reached its fail_after, or has an anomaly open. One blip in the same round wakes no one. `prod: false` isn't counted. */
  private failingHttp(): ProbeSpec[] {
    return this.probes.filter((p) => {
      if (p.kind !== 'http' || p.prod === false) return false;
      const s = this.state(p.key);
      return !!s && (s.anomaly_open === 1 || s.consecutive_failures >= p.failAfter);
    });
  }

  /** What of `project`'s service fails now, a line each: the service path as its charter defines it. An http probe that isn't
   *  `prod: false` (e2e among them) past its fail_after or with an anomaly open; a registered kind marked `service` the same way;
   *  an alert of its Alertmanager named in `service_alerts` (MessageNotDelivered), open in production and not on its way out. Not
   *  any critical alert (a certificate expiring in days), and not another project's failure. */
  private failingService(project: string): string[] {
    const out: string[] = [];
    for (const p of this.probes) {
      if (p.project !== project || !isService(p.kind) || p.prod === false) continue;
      if (p.kind === 'alertmanager') {
        const names = new Set(p.alertmanager!.serviceAlerts ?? []);
        if (!names.size) continue;
        let st: Partial<AmState> = {};
        try { st = JSON.parse(this.store.getMeta(`probes.alertmanager.${p.key}`) || '{}') as Partial<AmState>; } catch { /* unreadable: nothing open */ }
        const nonProd = new Set(p.alertmanager!.nonProd ?? []);
        const open = [...new Set(Object.values(st.open ?? {}).filter((o) => names.has(o.alertname) && !o.warning && o.goneSince == null && !nonProd.has(o.ns)).map((o) => o.alertname))];
        if (open.length) out.push(`${p.key}: ${open.join(', ')}`);
        continue;
      }
      const s = this.state(p.key);
      if (s && (s.anomaly_open === 1 || s.consecutive_failures >= p.failAfter)) out.push(p.key);
    }
    return out;
  }

  /** The witness's ping to the nodes that lost here: a line per node, whether it could be asked at all, and whether it saw
   *  every one of them clean (witnessClean). `readings` by probe key, for the measurement event. */
  private async witnessPing(lost: { p: ProbeSpec; o: ProbeOutcome }[]): Promise<{ available: boolean; clean: boolean; lines: string[]; readings: Map<string, PingStats | null> }> {
    const w = this.pingWitness ? await this.pingWitness(lost.map(({ p }) => p.latency!.host), Math.max(...lost.map(({ p }) => p.timeoutMs)))
      : { unavailable: 'לא הוגדרה נקודה שנייה' };
    const name = this.witnessName;
    if ('unavailable' in w) return { available: false, clean: false, readings: new Map(), lines: [`ping מ-${name}: אין witness (${w.unavailable}).`] };
    const there = lost.map(({ p }) => ({ p, s: w.get(p.latency!.host) ?? null }));
    const alsoLost = there.filter(({ s }) => s && !witnessClean(s)).length;  // any loss there, the same bar as clean
    const read = there.filter(({ s }) => s).length;
    const clean = there.every(({ s }) => witnessClean(s));  // the line says "clean" only when the decision does (a node without a reading isn't)
    return { available: true, clean, readings: new Map(there.map(({ p, s }) => [p.key, s])), lines: [
      `ping מ-${name}: ${alsoLost} מתוך ${read} מאבדים גם משם. ${clean ? `מ-${name} הנודים תקינים: כנראה הנתיב של ${this.machine}, לא הנודים.` : alsoLost * 2 > read ? `גם ${name} רואה אובדן: כנראה בנודים או ב-the provider.` : alsoLost ? 'תמונה חלקית.' : `לא לכל הנודים יש סיכום מ-${name}, ולכן זה לא אומת משם.`}`,
      ...there.map(({ p, s }) => `- ${p.key} מ-${name}: ${s ? pingEvidence(s) : 'אין סיכום מובן'}`),
    ] };
  }

  /** Loss here that the witness saw clean: the measurer's, recorded with both sides' readings (as measurerFault does for http). */
  private latencyMeasurerEvent(lost: { p: ProbeSpec; o: ProbeOutcome }[], readings: Map<string, PingStats | null>, shared: boolean): void {
    const side = (s: PingStats | null | undefined) => s ? { loss_percent: s.lossPercent, avg_ms: s.avg, mdev_ms: s.mdev } : null;
    this.store.emit('probe.measurer_fault', this.cfg.monitoringLeadId, { kind: 'latency', shared, machine: this.machine, witness: this.witnessName,
      nodes: lost.map(({ p, o }) => ({ probe: p.key, host: p.latency!.host, here: side(o.ping), witness: side(readings.get(p.key)) })), ...this.host() });
  }

  /** The shared-event part of a body: the nodes, how many were checked, the measurer, and http at this moment. */
  private sharedFacts(lost: { p: ProbeSpec; o: ProbeOutcome }[], checked: number): string[] {
    const host = this.host();
    const http = this.probes.filter((p) => p.kind === 'http' && p.prod !== false);  // as failingHttp: production only
    const bad = this.failingHttp();
    return [
      `${lost.length} מתוך ${checked} נודים איבדו pings באותו סבב (${checked - lost.length} תקינים):`,
      ...lost.map(({ p, o }) => `- ${p.key} (${p.latency!.host}): אובדן ${o.ping?.lossPercent ?? '?'}%, avg ${o.ping?.avg ?? '—'}ms`),
      `${this.machine}, שממנו יוצאים ה-pings: load ${host.load1} על ${host.cpus} ליבות, ${host.freeMb >= 0 ? `${host.freeMb}MB RAM פנויים` : 'RAM לא ידוע'}.`,
      !http.length ? 'probes של http: אין.' : bad.length ? `probes של http: ${bad.length} מתוך ${http.length} נכשלים (${bad.map((p) => p.key).join(', ')}).`
        : `probes של http: כל ה-${http.length} תקינים. זה רמז שהבעיה בנתיב הרשת ולא בשירותים.`,
    ];
  }

  /** One round of latency probes (spec §3): more than SHARED_MIN_NODES losing pings is one event, not an alert per node. */
  private async sharedRound(round: { p: ProbeSpec; o: ProbeOutcome }[], now: number): Promise<void> {
    const known = round.filter(({ o }) => !o.unknown);
    if (known.length <= SHARED_MIN_NODES) return; // too few answers to call a shared event either way
    const lost = known.filter(({ p, o }) => lossFailed(p, o));
    const lead = this.cfg.monitoringLeadId;
    const o = this.outage;
    if (lost.length > SHARED_MIN_NODES) {
      if (!o) {
        const seen = await this.witnessPing(lost);
        this.outage = { since: now, lastRound: now, rounds: 1, members: new Set(lost.map(({ p }) => p.key)), owner: false, held: false, ...(seen.clean ? { measurer: true } : {}) };
        if (seen.clean) {
          // The witness sees every one of them clean: the measurer's path, not the nodes. Recorded, one quiet note, no alert.
          this.latencyMeasurerEvent(lost, seen.readings, true);
          this.mailbox.tell({ msg_id: `probe-shared-${now}-measurer`, from: 'hq', to: lead, kind: 'system', priority: 'next', body: [
            `אירוע מדידה על ${this.machine}, לא נפילה ברשת: ${lost.length} נודים איבדו pings מכאן, ו-${this.witnessName} רואה את כולם תקינים (0% אובדן).`,
            ...this.sharedFacts(lost, known.length), ...seen.lines,
            `לא הערתי אותך כתקלה. כל עוד זה נמשך ${this.witnessName} בודק שוב בכל סבב, ואם גם הוא יראה אובדן או לא יענה, תצא התראה דחופה.`,
          ].join('\n') });
          return;
        }
        this.sharedAlert(lost, known.length, now, seen);
        return;
      }
      if (now > o.lastRound) { o.rounds++; o.lastRound = now; }
      // A node that starts losing after the event was reported is told, or it would be silenced without anyone hearing of it.
      const joined = lost.filter(({ p }) => !o.members.has(p.key));
      for (const { p } of joined) o.members.add(p.key);
      if (joined.length) this.mailbox.tell({ msg_id: `probe-shared-${o.since}-joined-${now}`, from: 'hq', to: lead, kind: 'system', priority: 'next',
        body: [`הצטרפו ${o.measurer ? `לאירוע המדידה על ${this.machine}` : 'לנפילה המשותפת ברשת'} (עכשיו ${lost.length} מתוך ${known.length} נודים):`,
          ...joined.map(({ p, o: r }) => `- ${p.key} (${p.latency!.host}): אובדן ${r.ping?.lossPercent ?? '?'}%, avg ${r.ping?.avg ?? '—'}ms`)].join('\n') });
      this.outage = o;
      let seen: Awaited<ReturnType<ProbeRunner['witnessPing']>> | undefined;
      if (o.measurer) {
        // Still the measurer's only while the witness keeps seeing them clean, asked again every round.
        seen = await this.witnessPing(lost);
        if (seen.clean) { this.latencyMeasurerEvent(lost, seen.readings, true); return; }
        // From here it is a network event that starts now: רותם gets the urgent alert and the usual SHARED_PERSIST_MS before the
        // owner, not a clock that ran while it was only the measurer's.
        o.measurer = false;
        o.since = now;
        o.rounds = 1;
        this.outage = o;
        this.sharedAlert(lost, known.length, now, { available: seen.available, lines: [`עד עכשיו ${this.witnessName} ראה את הנודים תקינים, וזה נרשם כאירוע מדידה. בסבב הזה כבר לא.`, ...seen.lines] });
        return;
      }
      if (o.owner || o.rounds < 2 || now - o.since < SHARED_PERSIST_MS) return;
      // Lasting. The owner hears of it only when something says it is real: http failing too, or no second point to say otherwise.
      const bad = this.failingHttp();
      seen ??= await this.witnessPing(lost);
      const minutes = Math.round((now - o.since) / 60_000);
      if (bad.length || !seen.available) {
        o.owner = true;
        this.outage = o;
        const ref = `probe-shared-${o.since}`;
        const body = [`נפילה משותפת ברשת שנמשכת ${minutes} דקות.`, ...this.sharedFacts(lost, known.length), ...seen.lines,
          `${this.mailbox.label(lead)} כבר על זה. רק מעקב: לא נעשתה פעולה בשירות.`].join('\n');
        this.mailbox.tell({ msg_id: `${ref}-owner`, from: lead, to: OWNER, kind: 'probe_anomaly', urgency: 'urgent', priority: 'now', body });
        this.inbox?.add({ kind: 'incident', urgency: 'urgent', from_identity: lead, ref, dedupe_key: ref,
          title: `נפילה ברשת: ${lost.length} נודים מאבדים pings כבר ${minutes} דקות`, body });
        this.store.emit('probe.shared_outage_owner', lead, { nodes: lost.map(({ p }) => p.key), http_failing: bad.map((p) => p.key), witness: seen.available });
      } else if (!o.held) {
        o.held = true;
        this.outage = o;
        this.mailbox.tell({ msg_id: `probe-shared-${o.since}-held`, from: 'hq', to: lead, kind: 'system', priority: 'next', body: [
          `הנפילה המשותפת נמשכת ${minutes} דקות, אבל כל ה-http תקינים ו-${this.witnessName} זמין, ולכן לא יצאה התראה ${pre('ל', this.mailbox.names.owner.name)}: כנראה בעיית מדידה או נתיב.`,
          ...seen.lines].join('\n') });
      }
      return;
    }
    if (!o) return;
    this.outage = null;
    this.store.setMeta(OUTAGE_LAST_META, JSON.stringify({ end: now, members: [...o.members] }));
    const minutes = Math.round((now - o.since) / 60_000);
    const body = `${o.measurer ? `אירוע המדידה על ${this.machine}` : 'הנפילה המשותפת ברשת'} נגמר${o.measurer ? '' : 'ה'} אחרי ${minutes} דקות: בסבב האחרון ${lost.length} מתוך ${known.length} נודים איבדו pings.`;
    this.mailbox.tell({ msg_id: `probe-shared-${o.since}-recovered`, from: 'hq', to: lead, kind: 'system', priority: 'next', fyi: true, body });
    if (o.owner) {
      this.mailbox.tell({ msg_id: `probe-shared-${o.since}-owner-recovered`, from: lead, to: OWNER, priority: 'next', body: `חזר לתקין. ${body}` });
      this.inbox?.resolveByRef('incident', `probe-shared-${o.since}`);
    }
    this.store.emit('probe.shared_recovered', lead, { since: o.since, owner: o.owner, ...(o.measurer ? { measurer: true } : {}) });
  }

  /** The urgent shared-event alert to the monitoring lead (its msg_id by the event's start, so it goes out once). */
  private sharedAlert(lost: { p: ProbeSpec; o: ProbeOutcome }[], checked: number, since: number, seen: { available: boolean; lines: string[] }): void {
    const lead = this.cfg.monitoringLeadId;
    this.mailbox.tell({ msg_id: `probe-shared-${since}`, from: 'hq', to: lead, kind: 'probe_anomaly', urgency: 'urgent', priority: 'now', body: [
      'נפילה משותפת ברשת: אירוע אחד, לא התראה לכל נוד.', ...this.sharedFacts(lost, checked), ...seen.lines,
      `אם זה נמשך גם בסבב הבא (יותר מ-${SHARED_PERSIST_MS / 60_000} דקות), תצא התראה דחופה ${pre('ל', this.mailbox.names.owner.name)}, אבל רק אם נכשל גם probe של http או שאין witness.`,
    ].join('\n') });
    this.store.emit('probe.shared_outage', lead, { nodes: lost.map(({ p }) => p.key), checked, witness: seen.available });
  }

  /** More than half of the http probes failing at once points at the measurer, not at the projects. */
  private majorityFailing(): boolean {
    const http = this.probes.filter((p) => p.kind === 'http' && p.prod !== false);
    const failing = http.filter((p) => (this.state(p.key)?.consecutive_failures ?? 0) > 0).length;
    return http.length >= 2 && failing * 2 > http.length;
  }

  /** Probes that reached fail_after: ask the second vantage point before waking anyone. */
  private async confirm(crossedAll: ProbeSpec[], round: { p: ProbeSpec; o: ProbeOutcome }[] = []): Promise<void> {
    let crossed = crossedAll;
    const majority = this.majorityFailing();
    // Disk and the other kinds are measured from here only. Latency is pinged again from the witness (confirmLatency); http by curl below.
    for (const p of crossed.filter((c) => c.kind !== 'http' && c.kind !== 'latency')) this.openAnomaly(p);
    const lat = round.filter(({ p }) => p.kind === 'latency' && crossed.includes(p));
    if (lat.length) await this.confirmLatency(lat);
    crossed = crossed.filter((c) => c.kind === 'http');
    if (!crossed.length) return;
    const verdicts = await Promise.all(crossed.map(async (p) => ({ p, w: this.witness ? await this.witness(p) : { unavailable: 'לא הוגדרה נקודה שנייה' } as WitnessOutcome })));
    const measurer: typeof verdicts = [];
    for (const { p, w } of verdicts) {
      if ('unavailable' in w) {
        // Can't verify. Most probes failing together: assume the measurer and look again next round (up to twice fail_after);
        // otherwise alert with the note that nothing confirmed it.
        const fails = this.state(p.key)?.consecutive_failures ?? 0;
        if (majority && fails < p.failAfter * 2) continue;
        this.openAnomaly(p, `לא אומת מנקודה שנייה: ${w.unavailable}${majority ? ' (רוב ה-probes נכשלים יחד, ייתכן שהבעיה במודד)' : ''}`);
      } else if (w.ok) {
        // Fine from there, failing here for a long time: a broken path from here only. Not silent forever (unless most probes fail: that is the host, already recorded).
        const fails = this.state(p.key)?.consecutive_failures ?? 0;
        if (!majority && fails >= p.failAfter * 2) this.openAnomaly(p, `תקין מנקודה שנייה (status=${w.status} ${w.latencyMs}ms) אבל נכשל מ-${this.machine} ${fails} פעמים ברצף: ייתכן נתיב שבור רק משם`);
        else measurer.push({ p, w });
      } else this.openAnomaly(p, `אומת גם מנקודה שנייה: status=${w.status ?? '—'} latency=${w.latencyMs ?? '—'}ms ${w.error ?? ''}`.trim());
    }
    if (!measurer.length) this.measurerEpisode = false;
    else this.measurerFault(measurer.map(({ p, w }) => ({ p, w: w as ProbeOutcome })), majority);
  }

  /** Nodes past fail_after on loss: the witness pings them now. Clean from there → a measurement event and one quiet note per stretch
   *  (PATH_TOLD_META, so a restart doesn't tell it again), asked again next round while it lasts; loss there, no reading, or no witness → the anomaly, as before. */
  private async confirmLatency(lost: { p: ProbeSpec; o: ProbeOutcome }[]): Promise<void> {
    const seen = await this.witnessPing(lost);
    const clean = lost.filter(({ p }) => witnessClean(seen.readings.get(p.key)));
    for (const { p } of lost.filter((x) => !clean.includes(x))) {
      const s = seen.readings.get(p.key);
      this.openAnomaly(p, !seen.available ? `לא אומת מנקודה שנייה: ${seen.lines[0]}`
        : `ping מ-${this.witnessName}: ${s ? `${pingEvidence(s)}. מאומת גם משם.` : 'אין סיכום מובן, לא אומת משם.'}`);
    }
    if (!clean.length) return;
    this.latencyMeasurerEvent(clean, seen.readings, false);
    const fresh = clean.filter(({ p }) => !this.store.getMeta(`${PATH_TOLD_META}.${p.key}`));
    if (!fresh.length) return;
    for (const { p } of fresh) this.store.setMeta(`${PATH_TOLD_META}.${p.key}`, String(this.store.now()));
    this.mailbox.tell({ msg_id: `probe-measurer-latency-${this.store.now()}`, from: 'hq', to: this.cfg.monitoringLeadId, kind: 'system', priority: 'next',
      body: [
        `אירוע מדידה על ${this.machine}, לא תקלה בנודים: ${fresh.map(({ p }) => p.key).join(', ')} מאבדים pings מכאן, ו-${this.witnessName} רואה אותם תקינים (0% אובדן).`,
        ...fresh.flatMap(({ p, o }) => [`- ${p.key} מ-${this.machine}: ${o.ping ? pingEvidence(o.ping) : o.error ?? '—'}`, `- ${p.key} מ-${this.witnessName}: ${pingEvidence(seen.readings.get(p.key)!)}`]),
        `לא נפתחה חריגה ולא הערתי אותך כתקלה. ${this.witnessName} בודק שוב בכל סבב, ואם גם הוא יראה אובדן או לא יענה, תצא חריגה כרגיל.`,
      ].join('\n') });
  }

  /** The probe failed here and passed there: an incident on the measuring host, not a production anomaly. */
  private measurerFault(items: { p: ProbeSpec; w: ProbeOutcome }[], majority: boolean): void {
    const host = this.host();
    this.store.emit('probe.measurer_fault', this.cfg.monitoringLeadId, {
      machine: this.machine, probes: items.map(({ p, w }) => ({ probe: p.key, witness_status: w.status, witness_latency_ms: w.latencyMs })), majority, ...host });
    if (this.measurerEpisode) return;
    this.measurerEpisode = true;
    this.mailbox.tell({ msg_id: `probe-measurer-${this.store.now()}`, from: 'hq', to: this.cfg.monitoringLeadId, kind: 'system', priority: 'next',
      body: [
        `אירוע על ${this.machine}, לא תקלה בפרודקשן: ${items.map(({ p }) => p.key).join(', ')} נכשלו אצלנו אבל תקינים מנקודה שנייה (${this.witnessName}).`,
        ...items.map(({ p, w }) => `- ${p.key}: ${this.witnessName} status=${w.status} ${w.latencyMs}ms`),
        `המכונה: load ${host.load1} על ${host.cpus} ליבות, ${host.freeMb >= 0 ? `${host.freeMb}MB RAM פנויים` : 'RAM לא ידוע'}.${majority ? ' יותר ממחצית ה-probes נכשלו יחד.' : ''}`,
        `לא נפתחה חריגה ולא הערתי אותך כתקלה. אם זה חוזר, זה עומס על ${this.machine}.`,
      ].join('\n') });
  }

  /** Returns 'crossed' when `defer` is set and this failure reached fail_after (or lasted fail_for): the caller confirms it first.
   *  'sustained' when `defer` is set and jitter reached JITTER_SUSTAIN_ROUNDS: the caller opens it after the shared round.
   *  `retry`: a fail_for retry. It doesn't count toward fail_after and doesn't move last_run_at (the schedule of `every`). */
  record(p: ProbeSpec, o: ProbeOutcome, defer = false, now = this.store.now(), retry = false): 'crossed' | 'sustained' | undefined {
    const prev = this.state(p.key);
    const ff = p.failForMs != null ? this.failFor.get(p.key) : undefined;
    if (ff) ff.last = now;
    // Kinds that tell of their own blindness are left to it, and so is Alertmanager's (by namespace), unless its read never came back.
    const k0 = kinds.get(p.kind);
    if (!k0?.ownMessages && !k0?.ownBlind && !(p.kind === 'alertmanager' && o.alerts && o.unknown) && !(retry && o.unknown))
      this.noteUnread(p, o.unknown && !o.held ? o.error ?? 'אין תשובה' : null, now);
    if (o.unknown) {
      if (ff) ff.gap = true;  // no answer: its stretch is frozen, as a DNS that didn't answer
      // No answer is not a failure: the streak and any open anomaly stay as they were; only the attempt is noted.
      this.store.db.prepare(`INSERT INTO probe_state (probe_id, project, last_run_at, last_error) VALUES (?, ?, ?, ?)
        ON CONFLICT(probe_id) DO UPDATE SET last_run_at = excluded.last_run_at, last_error = excluded.last_error`).run(p.key, p.project, retry ? (prev?.last_run_at ?? now) : now, o.error);
      this.store.emit('probe.unknown', this.cfg.monitoringLeadId, { probe: p.key, error: o.error, ...(o.dnsMs != null ? { dns_ms: o.dnsMs } : {}) });
      if (p.kind === 'alertmanager' && o.alerts) this.alertmanagerRound(p, o.alerts, now);  // its blindness is counted from unknowns
      kinds.get(p.kind)?.round?.(p, o, this.ctx, now);  // so is a registered kind's, when it has its own
      return undefined;
    }
    // Jitter without loss is noted (ok=0, jitter=1) and doesn't advance the loss streak; alone it wakes no one until it lasts (JITTER_SUSTAIN_ROUNDS).
    const jitter = jitterOnly(p, o);
    const healthy = o.ok || jitter;
    // A stretch of loss the witness saw clean ends with a healthy sample: the next one is told again.
    if (healthy && p.kind === 'latency' && this.store.getMeta(`${PATH_TOLD_META}.${p.key}`)) this.store.setMeta(`${PATH_TOLD_META}.${p.key}`, '');
    // A retry that passes ends the retries, but the streak of scheduled failures stays (a flapping service still reaches fail_after);
    // with an anomaly open it is a recovery like any other.
    const fails = retry ? (healthy && prev?.anomaly_open === 1 ? 0 : prev?.consecutive_failures ?? 0)
      : healthy ? 0 : (prev?.consecutive_failures ?? 0) + 1;
    // fail_for's clock: started by the first failure that got an answer, ended by a success. No answer neither starts it nor crosses it.
    let lasted = false;
    if (p.failForMs != null) {
      if (healthy) this.failFor.delete(p.key);
      else if (o.noAnswer) { if (ff) ff.gap = true; }
      else if (!ff) this.failFor.set(p.key, { since: now, answered: now, gap: false, last: now, asked: false });
      else {
        if (ff.gap) ff.since += now - ff.answered;
        ff.answered = now;
        ff.gap = false;
        lasted = now - ff.since >= p.failForMs && (!retry || !ff.asked);
      }
    }
    this.store.db.prepare(`INSERT INTO probe_results (probe_id, ok, status, latency_ms, error, ts, jitter, loss_percent, avg_ms, mdev_ms, dns_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(p.key, o.ok ? 1 : 0, o.status, o.latencyMs, o.error, now, jitter ? 1 : 0, o.ping?.lossPercent ?? null, o.ping?.avg ?? null, o.ping?.mdev ?? null, o.dnsMs ?? null);
    this.store.db.prepare(`INSERT INTO probe_state (probe_id, project, consecutive_failures, last_run_at, last_ok_at, last_status, last_latency_ms, last_error)
        VALUES (@k, @project, @fails, @now, @ok_at, @status, @lat, @err)
      ON CONFLICT(probe_id) DO UPDATE SET consecutive_failures = @fails, last_run_at = @now,
        last_ok_at = COALESCE(@ok_at, last_ok_at), last_status = @status, last_latency_ms = @lat, last_error = @err`)
      .run({ k: p.key, project: p.project, fails, now: retry ? (prev?.last_run_at ?? now) : now, ok_at: o.ok ? now : null, status: o.status, lat: o.latencyMs, err: o.error });
    // The verdict, not the readings (alerts, pods, versions…): their rounds below take them from `o`, and nobody reads them
    // back from the log. One kind's result was 216KB a minute: probe.result was 1.8GB of the 2.9GB hq.db (task 1547).
    const { alerts: _a, versions: _v, runners: _r, ...verdict } = o as ProbeOutcome & Record<string, unknown>;
    const k = kinds.get(p.kind);
    for (const f of k?.readings ?? []) delete verdict[f];
    this.store.emit('probe.result', this.cfg.monitoringLeadId, { probe: p.key, ...verdict, error: verdict.error?.slice(0, 2000) ?? null });
    if (p.kind === 'kubelet') { if (o.versions) this.kubeletSkew(p, o.versions, now); return undefined; }
    if (p.kind === 'runners') { if (o.runners) this.runnersDown(p, o.runners, now); return undefined; }
    if (p.kind === 'alertmanager') { if (o.alerts) this.alertmanagerRound(p, o.alerts, now); return undefined; }
    k?.round?.(p, o, this.ctx, now);
    if (k?.ownMessages) return undefined;

    const open = prev?.anomaly_open === 1;
    if (p.kind === 'latency' && o.ok && this.store.getMeta(`probes.jitter_quiet.${p.key}`)) this.store.setMeta(`probes.jitter_quiet.${p.key}`, '');
    if (!healthy && (fails >= p.failAfter || lasted) && !open) {
      if (ff) ff.asked = true;
      if (defer) return 'crossed';
      if (!this.outage?.members.has(p.key)) this.openAnomaly(p);
    } else if (p.kind === 'latency' && !o.ok && !open && this.badRun(p, now) >= JITTER_SUSTAIN_ROUNDS) {
      if (defer) return 'sustained';
      if (!this.outage?.members.has(p.key)) this.sustainedJitter(p, now);
    } else if (o.ok && open) {
      // Only a clean sample recovers: jitter after an anomaly is not "back to normal".
      this.store.db.prepare('UPDATE probe_state SET anomaly_open = 0 WHERE probe_id = ?').run(p.key);
      this.mailbox.tell({ msg_id: `probe-${p.key}-recovered-${now}`, from: 'hq', to: this.cfg.monitoringLeadId, kind: 'system',
        priority: p.prod === false ? 'later' : 'next', fyi: true, body: p.kind === 'disk' ? `${p.key} חזר לתקין (${o.percent}% ב-${p.disk!.path} על ${p.disk!.host ?? 'local'}).`
          : p.kind === 'latency' && o.ping ? `${p.key} חזר לתקין (${p.latency!.host}: ${pingEvidence(o.ping)}).`
          : k?.recovered ? k.recovered(p, o)
          : `${p.key} חזר לתקין (status=${o.status}, ${o.latencyMs}ms).` });
      this.store.emit('probe.recovered', this.cfg.monitoringLeadId, { probe: p.key });
    }
    return undefined;
  }

  /** One anomaly per node whose kubelet is not on the apiserver's version, held until it is (or the node is gone); then one note.
   *  Nodes that go off in the same reading share one message (a master upgraded first puts every worker off at once).
   *  A node with no version yet (still registering) keeps the state it had.
   *  Not fail_after: the version doesn't flicker, and the first reading is the evidence. Not urgent: a skew is fixed by day, it doesn't wake anyone. */
  private kubeletSkew(p: ProbeSpec, v: KubeletVersions, now: number): void {
    const key = `probes.kubelet_skew.${p.key}`;
    let open: Record<string, string> = {};
    try { open = (JSON.parse(this.store.getMeta(key) || '{}') ?? {}) as Record<string, string>; } catch { /* unreadable: none open */ }
    const off: Record<string, string> = {};
    for (const [node, ver] of Object.entries(v.nodes)) {
      if (!ver) { if (node in open) off[node] = open[node]!; } else if (ver !== v.master) off[node] = ver;
    }
    const lead = this.cfg.monitoringLeadId;
    const total = Object.keys(v.nodes).length;
    const same = Object.values(v.nodes).filter((ver) => ver === v.master).length;
    const fresh = Object.entries(off).filter(([node]) => !(node in open));
    if (fresh.length) {
      this.mailbox.tell({ msg_id: `probe-${p.key}-${now}`, from: 'hq', to: lead, kind: 'probe_anomaly', priority: 'next', body: [
        `חריגה בקלאסטר: ${p.key} (${p.kubelet!.target}): ${fresh.length === 1 ? 'נוד מריץ' : `${fresh.length} נודים מריצים`} kubelet בגרסה אחרת מהמאסטר (apiserver ${v.master}):`,
        ...fresh.map(([node, ver]) => `- הנוד ${node} מריץ kubelet ${ver}`),
        `kubelet חדש מה-apiserver הוא מחוץ ל-skew הנתמך, וגם ישן יותר הוא מצב ביניים שצריך לסגור. ${same} מתוך ${total} נודים בגרסה של המאסטר.`,
        'בפעם הקודמת (משימה 697, 26/10) ששה נודים כאלה שלחו כ-68% מהבקשות ל-apiserver במשך 9 ימים.',
        `התראה אחת לנוד: עליו לא תצא עוד התראה עד שהוא חוזר לגרסה של המאסטר. שלב 1: observe-only. חקרי, ושלחי ${pre('ל', this.mailbox.names.owner.name)} הצעה. איך מצרפים נוד בגרסה של המאסטר: machines.md, קלאסטר k3s.`,
      ].join('\n') });
      this.store.emit('probe.anomaly', lead, { probe: p.key, nodes: Object.fromEntries(fresh), master: v.master });
    }
    const fixed = Object.keys(open).filter((n) => !(n in off));
    if (fixed.length) {
      this.mailbox.tell({ msg_id: `probe-${p.key}-recovered-${now}`, from: 'hq', to: lead, kind: 'system', priority: 'next', fyi: true,
        body: `${p.key}: ${fixed.map((n) => n in v.nodes ? `${n} חזר לגרסה של המאסטר (${v.master})` : `${n} כבר לא בקלאסטר`).join(', ')}.` });
      this.store.emit('probe.recovered', lead, { probe: p.key, nodes: fixed });
    }
    this.store.setMeta(key, JSON.stringify(off));
    this.store.db.prepare('UPDATE probe_state SET anomaly_open = ? WHERE probe_id = ?').run(Object.keys(off).length ? 1 : 0, p.key);
  }

  /** Runner units down past max_inactive against what was told (runners.ts): one message per unit, held until it is active again.
   *  Not fail_after: the threshold is the unit's own time down. The state is in meta, so a restart doesn't tell it again. */
  private runnersDown(p: ProbeSpec, r: RunnersReading, now: number): void {
    const key = `probes.runners.${p.key}`;
    let prev: RunnersState = {};
    try { prev = (JSON.parse(this.store.getMeta(key) || '{}') ?? {}) as RunnersState; } catch { /* unreadable: none open */ }
    const { state, messages } = runnersRound(p.key, p.runners!, prev, r, now);
    const lead = this.cfg.monitoringLeadId;
    for (const m of messages) {
      this.mailbox.tell({ msg_id: m.id, from: 'hq', to: lead, kind: m.anomaly ? 'probe_anomaly' : 'system', priority: 'next', fyi: m.event === 'probe.recovered', body: m.body });
      this.store.emit(m.event, lead, { probe: p.key, units: m.anomaly ? Object.keys(state).filter((u) => !(u in prev)) : Object.keys(prev).filter((u) => !(u in state)) });
    }
    this.store.setMeta(key, JSON.stringify(state));
    this.store.db.prepare('UPDATE probe_state SET anomaly_open = ? WHERE probe_id = ?').run(Object.keys(state).length ? 1 : 0, p.key);
  }

  /** The cluster's critical alerts against what was told (alertmanager.ts). Not fail_after: Alertmanager's rules already have their `for:`.
   *  The state is in meta, so a restart doesn't wake רותם again for what is still open. */
  private alertmanagerRound(p: ProbeSpec, reading: AmReading, now: number): void {
    const key = `probes.alertmanager.${p.key}`;
    let prev: AmState = { open: {}, blind: {} };
    try { prev = { ...prev, ...(JSON.parse(this.store.getMeta(key) || '{}') as Partial<AmState>) }; } catch { /* unreadable: nothing open */ }
    const am = p.alertmanager!;
    const { state, messages } = amRound(p.key, am.target, prev, reading, now, { toOwner: pre('ל', this.mailbox.names.owner.name), nonProd: am.nonProd, resolveAfterMs: am.resolveAfterMs, quiet: am.quiet });
    // `notify` in the charter, else רותם. An identity that isn't in org.yaml (a typo) would wake a worker that doesn't exist and no one
    // would know: its messages go to רותם, with a line that says why. Each of `cc` gets a copy (its own msg_id, so it is delivered once),
    // as a system message at `next` or `later`, never urgent: the one notified handles it, the copy doesn't send a second ask.
    const lead = this.cfg.monitoringLeadId;
    const known = (id: string) => getIdentity(this.store, id)?.active === 1;  // removed from org.yaml: active 0, the row stays
    const to = am.notify && known(am.notify) ? am.notify : lead;
    const unknown = [am.notify, ...(am.cc ?? [])].filter((id): id is string => !!id && !known(id));
    const cc = [...new Set(am.cc ?? [])].filter((id) => id !== to && known(id));
    const note = unknown.length ? `\n(באמנה ${unknown.length === 1 ? 'יש מזהה' : 'יש מזהים'} שלא פעילים ב-org.yaml: ${unknown.join(', ')}. ${am.notify && !known(am.notify) ? 'ההודעה הגיעה אלייך במקום. ' : ''}לתקן את notify/cc באמנה של ${p.project}.)` : '';
    for (const m of messages) {
      const fyi = m.event === 'probe.recovered';
      this.mailbox.tell({ msg_id: m.id, from: 'hq', to, fyi, kind: m.anomaly ? 'probe_anomaly' : 'system',
        ...(m.anomaly ? { urgency: 'urgent' as const } : m.priority === 'later' ? { urgency: 'low' as const } : {}), priority: m.priority, body: m.body + note });
      for (const c of cc) this.mailbox.tell({ msg_id: `${m.id}-cc-${c}`, from: 'hq', to: c, fyi, kind: 'system', priority: m.priority === 'later' ? 'later' : 'next',
        ...(m.priority === 'later' ? { urgency: 'low' as const } : {}),
        body: `העתק לידיעה: ההודעה נשלחה ${pre('ל', this.mailbox.label(to))} (${to}), והטיפול שם. אין צורך לפעול או לשלוח ask.\n${m.body}` });
      this.store.emit(m.event, to, { probe: p.key, msg: m.id, ...(cc.length ? { cc } : {}) });
    }
    this.store.setMeta(key, JSON.stringify(state));
    // Open in production and critical: what isn't production, or a warning, doesn't hold the probe's anomaly open.
    const nonProd = new Set(am.nonProd ?? []);
    this.store.db.prepare('UPDATE probe_state SET anomaly_open = ? WHERE probe_id = ?').run(Object.values(state.open).some((o) => !nonProd.has(o.ns) && !o.warning) ? 1 : 0, p.key);
  }

  /** Samples in a row, newest back, with no clean one (jitter or loss), up to JITTER_SUSTAIN_ROUNDS. Unknowns are not recorded here.
   *  Only samples from the last JITTER_SUSTAIN_ROUNDS intervals (a gap, like hq down, starts over), and for a node that was in the
   *  last shared event only samples after it ended: its loss there was the event's. Jitter in a shared jitter round is skipped. */
  private badRun(p: ProbeSpec, now: number): number { return this.badRows(p, now).length; }

  /** The time of the oldest sample of the run badRun counts (now when there is none). */
  private runStart(p: ProbeSpec, now: number): number { return this.badRows(p, now).at(-1)?.ts ?? now; }

  private badRows(p: ProbeSpec, now: number): { ok: number; ts: number }[] {
    // A shared jitter round is the event's: its sample is skipped, neither continuing the run nor breaking it, so the window
    // reaches one round further back for each sample skipped (up to SHARED_SKIP_MAX of them).
    const base = now - JITTER_SUSTAIN_ROUNDS * p.everyMs - ROUND_SLACK_MS;
    let floor = base - SHARED_SKIP_MAX * p.everyMs;
    try {
      const last = JSON.parse(this.store.getMeta(OUTAGE_LAST_META) || 'null') as { end: number; members: string[] } | null;
      if (last?.members.includes(p.key)) floor = Math.max(floor, last.end - 1);
    } catch { /* unreadable: no event */ }
    const shared = new Set(sharedJitterRounds(this.store.db, this.probes, floor, now));
    const rows = this.store.db.prepare('SELECT ok, jitter, ts FROM probe_results WHERE probe_id = ? AND ts > ? ORDER BY id DESC')
      .all(p.key, floor) as { ok: number; jitter: number; ts: number }[];
    const run: { ok: number; ts: number }[] = [];
    let skipped = 0;
    for (const r of rows) {
      if (r.ts <= base - skipped * p.everyMs || run.length === JITTER_SUSTAIN_ROUNDS) break;
      if (r.jitter === 1 && shared.has(r.ts)) { skipped++; continue; }
      if (r.ok === 1) break;
      run.push(r);
    }
    return run;
  }


  /** Jitter that lasted JITTER_SUSTAIN_ROUNDS: urgent only with an impact in its window (jitterImpact). Without one it is noted
   *  once per run (probe.jitter_quiet, cleared by a clean sample) and wakes no one; nothing opens, so no "recovered" follows either.
   *  Looked at again every round while it lasts: an impact that comes later opens it then. */
  private sustainedJitter(p: ProbeSpec, now: number): void {
    // The window is the run itself: from its oldest sample (a failure in the round before it, as a shared event's, is not its impact).
    const start = this.runStart(p, now);
    const impact = jitterImpact(this.store.db, this.probes, p, start - 1, now);
    const key = `probes.jitter_quiet.${p.key}`;
    if (impact.length) {
      if (this.store.getMeta(key)) this.store.setMeta(key, '');
      this.openAnomaly(p, `השפעה בזמן ה-jitter: ${impactText(impact)}.`, true);
      return;
    }
    // Once per run: the meta is the last round it was seen. A run that started after it (after a gap or a shared event) is a new one.
    const seen = Number(this.store.getMeta(key) || '0');
    this.store.setMeta(key, String(now));
    if (seen >= start) return;
    this.store.emit('probe.jitter_quiet', this.cfg.monitoringLeadId, { probe: p.key, rounds: JITTER_SUSTAIN_ROUNDS });
  }

  private openAnomaly(p: ProbeSpec, verification?: string, sustained = false): void {
    const now = this.store.now();
    const st = this.state(p.key);
    const fails = st?.consecutive_failures ?? 0;
    this.store.db.prepare('UPDATE probe_state SET anomaly_open = 1 WHERE probe_id = ?').run(p.key);
    const ff = this.failFor.get(p.key);
    const lasted = ff && p.failForMs != null && now - ff.since >= p.failForMs ? Math.round((now - ff.since) / 1000) : null;
    const recent = this.store.db.prepare('SELECT ok, status, latency_ms, error, ts FROM probe_results WHERE probe_id = ? ORDER BY ts DESC, id DESC LIMIT ?')
      .all(p.key, sustained ? JITTER_SUSTAIN_ROUNDS : lasted != null ? Math.max(p.failAfter, Math.min(10, Math.ceil(lasted * 1000 / FAIL_FOR_RETRY_MS) + 1)) : p.failAfter) as { status: number | null; latency_ms: number | null; error: string | null; ts: number }[];
    const lastOk = st?.last_ok_at ? new Date(st.last_ok_at).toISOString() : 'אף פעם (מאז שהתחלנו לבדוק)';
    // `prod: false`: the same evidence, at `later` and low urgency (03/11: not production).
    const prod = p.prod !== false;
    const head = prod ? 'חריגה בפרודקשן' : 'חריגה (לא פרודקשן, עדיפות נמוכה)';
    this.mailbox.tell({ msg_id: `probe-${p.key}-${now}`, from: 'hq', to: this.cfg.monitoringLeadId, kind: 'probe_anomaly',
      urgency: prod ? 'urgent' : 'low', priority: prod ? 'now' : 'later', body: [
        p.kind === 'disk' ? `${head}: ${p.key} (דיסק ${p.disk!.path} על ${p.disk!.host ?? 'local'}, הסף ${p.disk!.maxPercent}%)`
          : p.kind === 'latency' ? `${head}: ${p.key} (jitter ברשת אל ${p.latency!.host}: הספים avg ${p.latency!.maxAvgMs}ms, mdev ${p.latency!.maxMdevMs}ms, אובדן ${p.latency!.maxLossPercent}%)`
          : kinds.get(p.kind)?.anomaly ? `${head}: ${p.key} (${kinds.get(p.kind)!.anomaly!(p)})`
          : `${head}: ${p.key} (${p.method} ${p.url})`,
        sustained ? `jitter מתמשך עם השפעה: ${JITTER_SUSTAIN_ROUNDS} דגימות ברצף בלי דגימה תקינה (JITTER_SUSTAIN_ROUNDS), גם כשהאובדן לא הגיע ל-fail_after. תקין לאחרונה: ${lastOk}.`
          : lasted != null && fails < p.failAfter ? `נכשל ברצף ${lasted} שניות (fail_for=${p.failForMs! / 1000}s, בדיקה חוזרת כל ${FAIL_FOR_RETRY_MS / 1000} שניות), בלי לחכות ל-fail_after=${p.failAfter}. תקין לאחרונה: ${lastOk}.`
          : `${fails} כישלונות ברצף (fail_after=${p.failAfter}). תקין לאחרונה: ${lastOk}.`,
        ...(verification ? [verification] : []),
        'ראיות:',
        ...recent.map((r) => p.kind !== 'http' ? `- ${new Date(r.ts).toISOString()} ${r.error ?? ''}`.trim()
          : `- ${new Date(r.ts).toISOString()} status=${r.status ?? '—'} latency=${r.latency_ms ?? '—'}ms ${r.error ?? ''}`.trim()),
        prod ? `שלב 1: observe-only. חקרי, ושלחי ${pre('ל', this.mailbox.names.owner.name)} ask דחוף עם השערה והצעה. פעולה על הפרודקשן רק עם grant באמנה.`
          : 'האמנה מסמנת את ה-probe הזה `prod: false`: לא דחוף, ולא מעירים עליו. בודקים כשמתפנים.',
      ].join('\n') });
    this.store.emit('probe.anomaly', this.cfg.monitoringLeadId, { probe: p.key, fails, ...(sustained ? { jitter_sustained: JITTER_SUSTAIN_ROUNDS } : {}) });
  }

  summary() {
    const unread = this.unreadState();
    return this.probes.map((p) => ({ key: p.key, kind: p.kind, url: p.url ?? null, ...(p.disk ? { disk: p.disk.target } : {}), ...(p.latency ? { latency: p.latency.host } : {}),
      ...(p.reason ? { reason: p.reason } : {}),
      ...(p.kubelet ? { kubelet: p.kubelet.target } : {}), ...(p.runners ? { runners: p.runners.target, machine: p.runners.machine, max_inactive_ms: p.runners.maxInactiveMs } : {}), ...(p.cluster ? { cluster: p.cluster.ssh } : {}),
      ...(kinds.get(p.kind)?.summary?.(p, this.ctx) ?? {}),
      ...(p.alertmanager ? { alertmanager: p.alertmanager.target, namespaces: p.alertmanager.namespaces, non_prod: p.alertmanager.nonProd ?? [], resolve_after_ms: p.alertmanager.resolveAfterMs ?? RESOLVE_AFTER_MS,
        ...(p.alertmanager.match ? { match: p.alertmanager.match } : {}), ...(p.alertmanager.exclude ? { exclude: p.alertmanager.exclude } : {}),
        ...(p.alertmanager.critical ? { critical: p.alertmanager.critical } : {}), ...(p.alertmanager.warning ? { warning: p.alertmanager.warning } : {}),
        ...(p.alertmanager.notify ? { notify: p.alertmanager.notify } : {}), ...(p.alertmanager.cc ? { cc: p.alertmanager.cc } : {}),
        ...(p.alertmanager.serviceAlerts ? { service_alerts: p.alertmanager.serviceAlerts } : {}) } : {}),
      every_ms: p.everyMs, ...(p.failForMs != null ? { fail_for_ms: p.failForMs } : {}), ...(this.state(p.key) ?? {}), ...(unread[p.key] ? { unread_since: unread[p.key]!.since } : {}) }));
  }

  async prune(olderThanMs = 7 * 86_400_000): Promise<void> {
    await this.store.pruneOldest('probe_results', olderThanMs);
    await this.roots.prune(olderThanMs);
  }
}
