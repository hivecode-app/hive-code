// Root signals (memory/company/monitoring/root-signals-spec.md, 26/10): the layer under the services, read-only, the same for every
// service with nothing declared per service. A `cluster:` probe in a charter names a k3s master; every round one ssh runs
// CLUSTER_SCRIPT there, which only reads: kubectl get (nodes, pods, /metrics, the kubelets' /metrics), `cat /proc/stat` and a tiny
// shell loop inside a DaemonSet pod on each node, and psql with default_transaction_read_only in the primary of every CNPG cluster:
// as `ops_ro` where that role is there with `pg_monitor` (Lumo's, lumo-app deploy/db/ops-ro-role.sql), as `postgres` elsewhere, since
// without `pg_monitor` it sees neither the other sessions in pg_stat_activity nor the text in pg_stat_statements. The limits are the same either way.
// Asked as postgres first, so a cluster without the role does not log a failed login every round.
// Findings: kubelet newer than the apiserver, one node flooding the apiserver, steal, a node getting less CPU than it used to (with steal), a
// container killed on memory in a loop, a container crash-looping, a query running long (and the analyze/vacuum just before it),
// a statement whose mean jumped (when pg_stat_statements is there), a queue whose oldest row is far older than it usually is.
// A finding that lasts reaches רותם; a root (not a symptom) that lasts OWNER_ROUNDS reaches the owner only beside a real failure of
// the service: a service probe of its project failing (http, e2e, its Alertmanager's critical alerts; failingService). A stalled queue
// or a crash loop in the cluster is not that: it may be anything in the same DB (24/11: a stale report beside a cleanup of push_audit).
// A query on the charter's `side_tables` (off the service path) stays with רותם whatever fails beside it.
// The cluster's own roots (version skew, a flood of over half the apiserver's requests) reach him after ROOT_ALONE_MS even with none.
// A namespace on the charter's `watch` (a single stateful service the others depend on, like the bots' Mongo) is also read pod by
// pod: a pod not Ready, any restart, and the disks mounted in it (df inside its first container, a PVC or a hostPath alike).
import { OWNER, pre } from '@company/shared';
import type { SshRun } from './nodes.ts';
import { cleanupOnEnd, probeSsh } from './probe-ssh.ts';
import { isNamespace } from './alertmanager.ts';
import type { Store } from './store.ts';
import type { Mailbox } from './mailbox.ts';
import type { Inbox } from './inbox.ts';

/** A queue's own age threshold, from the charter: its oldest row alerts only past `minAgeS`, instead of QUEUE_FACTOR × its median.
 *  For a queue whose rows wait on a person by design. `why` is required: a threshold nobody can explain is not kept. */
export interface QueueRule { minAgeS: number; why: string }
/** `queues`: by table (`schema.table`, as the collector names it before ` (… IS NULL)`) or by the full queue name.
 *  `side`: the charter's `side_tables`, tables off the service path, each with why (a cleanup of a diagnostics table). */
/** A namespace watched pod by pod (`watch: {<ns>: {why, disk_percent}}`): `diskPercent`, a disk mounted in its pods fuller than this. */
export interface WatchRule { why: string; diskPercent: number }
export interface ClusterSpec { ssh: string; identityFile: string | null; ignore: string[]; queues?: Record<string, QueueRule>; side?: Record<string, string>;
  watch?: Record<string, WatchRule> }

/** The rule for a queue named `schema.table (col IS NULL)`: by its full name, or by its table. */
export const queueRule = (rules: Record<string, QueueRule>, name: string): QueueRule | undefined =>
  Object.hasOwn(rules, name) ? rules[name] : (() => { const i = name.indexOf(' ('); return i > 0 && Object.hasOwn(rules, name.slice(0, i)) ? rules[name.slice(0, i)] : undefined; })();

/** The `side_tables` entry a table belongs to, as a query names it: `public.push_audit`, or bare against the table part. An entry
 *  ending in `*` is a prefix (`public.push_audit*`: its day partitions, `push_audit_ack`). */
export const sideTable = (side: Record<string, string>, table: string): string | undefined => {
  const bare = (x: string) => x.slice(x.lastIndexOf('.') + 1);
  const t = table.toLowerCase();
  const eq = (k: string, x: string) => k.endsWith('*') ? x.startsWith(k.slice(0, -1)) : k === x;
  return Object.keys(side).find((k) => { const l = k.toLowerCase(); return eq(l, t) || ((!l.includes('.') || !t.includes('.')) && eq(bare(l), bare(t))); });
};

const ageText = (s: number): string => s >= 2 * 86_400 ? `${round1(s / 86_400)} ימים` : s >= 2 * 3600 ? `${round1(s / 3600)} שעות` : `${Math.round(s / 60)} דקות`;

/** `root@host` or `host`: never something ssh could read as an option. */
export const isSshTarget = (s: string): boolean => /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(s);

/** Who psql connects as, in $U: ops_ro where it is there with pg_monitor and the socket lets it in, postgres elsewhere. */
const PG_USER = String.raw`U=postgres
if [ "$(psql -XAtq -U postgres -d postgres -c "select exists(select 1 from pg_roles where rolname = 'ops_ro' and pg_has_role(oid, 'pg_monitor', 'member'))" 2>/dev/null)" = t ]; then
  psql -XAtq -U ops_ro -d postgres -c 'select 1' >/dev/null 2>&1 && U=ops_ro
fi`;
const PG_OPTIONS = '-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000 -c max_parallel_workers_per_gather=0';

/** The collector. Everything in it only reads; `-dev` namespaces are skipped (not production). Sections start with `@@ <name>`.
 *  pg_stat_statements is one view for the whole cluster: it is read once a round, from `postgres`, without its text
 *  (`pg_stat_statements(false)`), the top 100 of every database. Reading the text reads the whole query file (27MB on lumo-db,
 *  08/12: 1.7s a round on tinode alone), so it is read only for a statement whose mean jumped (stmtTextScript). */
export const CLUSTER_SCRIPT = String.raw`set +e
K=kubectl; command -v kubectl >/dev/null 2>&1 || K="k3s kubectl"
out() { printf '\n@@ %s\n%s\n' "$1" "$2"; }
out now "$(date +%s)"
# timeout: a cache that isn't ready answers 429, and kubectl tries that again by itself, for minutes.
pods_rv() { timeout 5 $K get --raw "/api/v1/namespaces/kube-public/pods?$1" 2>/dev/null | jq -r '.metadata.resourceVersion // empty' 2>/dev/null; }
RV0=''; command -v jq >/dev/null 2>&1 && RV0=$(pods_rv limit=1)
out version "$($K version -o json 2>/dev/null | tr -d '\n ')"
NODES=$($K get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.nodeInfo.kubeletVersion}{"\t"}{.status.addresses[?(@.type=="InternalIP")].address}{"\t"}{.status.conditions[?(@.type=="Ready")].status}{"\t"}{.metadata.labels}{"\n"}{end}' 2>/dev/null)
out nodes "$NODES"
# The pods from the apiserver's watch cache (resourceVersion=0), not from the datastore: the same list, for about half the CPU of the
# master, k3s and kubectl together. A cache that is frozen or behind would hide the very pods that fail, so it is used only when it
# holds everything the datastore had when this round began: its RV (a list of a namespace with no pods, ~100 bytes) reached the
# datastore's at the start. Behind, not ready, no jq, or a list that failed: the list from the datastore, as before.
PODS=''
if [ -n "$RV0" ]; then
  for i in 1 2 3 4 5; do
    r=$(pods_rv resourceVersion=0)
    [ -n "$r" ] || break
    if [ "$r" -ge "$RV0" ] 2>/dev/null; then
      PODS=$(timeout 30 $K get --raw '/api/v1/pods?resourceVersion=0' 2>/dev/null | jq -r '.items[] | [.metadata.namespace, .metadata.name, .spec.nodeName, .metadata.ownerReferences[0].kind, .status.startTime, .status.phase,
        ([.status.containerStatuses[]? | [.name, .restartCount, .state.waiting.reason, .lastState.terminated.reason, .lastState.terminated.finishedAt, .ready] | map(if . == null then "" else tostring end) | join(",") + ";"] | join("")),
        ([.spec.containers[] | .name + "=" + (.resources.limits.memory // "") + ";"] | join(""))] | map(. // "") | join("\t")' 2>/dev/null) || PODS=''
      break
    fi
    sleep 2
  done
fi
[ -n "$PODS" ] || PODS=$($K get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"\t"}{.metadata.name}{"\t"}{.spec.nodeName}{"\t"}{.metadata.ownerReferences[0].kind}{"\t"}{.status.startTime}{"\t"}{.status.phase}{"\t"}{range .status.containerStatuses[*]}{.name}{","}{.restartCount}{","}{.state.waiting.reason}{","}{.lastState.terminated.reason}{","}{.lastState.terminated.finishedAt}{","}{.ready}{";"}{end}{"\t"}{range .spec.containers[*]}{.name}{"="}{.resources.limits.memory}{";"}{end}{"\n"}{end}' 2>/dev/null)
[ -n "$PODS" ] || PODS='!failed'
out pods "$PODS"
# $WATCH: the charter's watched namespaces (clusterScript). df in the first container of each Running pod there: its mounts, a PVC
# or a hostPath alike. A pod whose df failed prints !failed, and its disks are unknown that round.
for ns in $WATCH; do
  for pod in $(printf '%s\n' "$PODS" | awk -F'\t' -v ns="$ns" '$1==ns && $6=="Running" {print $2}'); do
    d=$($K -n "$ns" exec "$pod" --request-timeout=15s -- df -P 2>/dev/null) || d='!failed'
    out "df $ns/$pod" "$d"
  done
done
# One read of /metrics (14MB on a cluster of 2,000 pods, over a second of CPU). In k3s the apiserver and the kubelet of its node are one
# process with one /metrics: kubelet_node_name says whose, and that node's own requests are taken from here and not read again.
API=$($K get --raw /metrics 2>/dev/null | awk '/^apiserver_request_total\{/ && !/verb="WATCH"/ && !/verb="CONNECT"/ {s+=$NF; n++}
  /^rest_client_requests_total\{/ {c+=$NF; m++} /^kubelet_node_name\{/ {if (match($0, /node="[^"]+"/)) node=substr($0, RSTART+6, RLENGTH-7)}
  END {if (n) printf "%.0f", s; else printf "-"; if (m && node != "") printf " %s %.0f", node, c}')
read -r TOTAL OWN OWNREQ <<EOF
$API
EOF
out apiserver "$(printf '%s' "$TOTAL" | tr -d '-')"
T=$(mktemp -d)
${cleanupOnEnd('rm -rf "$T"')}
for n in $(printf '%s\n' "$NODES" | cut -f1); do
  ( if [ "$n" = "$OWN" ]; then m=$OWNREQ; else m=$($K get --raw "/api/v1/nodes/$n/proxy/metrics" --request-timeout=10s 2>/dev/null | grep '^rest_client_requests_total{' | awk '{s+=$NF} END {if (NR) printf "%.0f", s}'); fi
    p=$(printf '%s\n' "$PODS" | awk -F'\t' -v n="$n" '$3==n && $4=="DaemonSet" && $6=="Running" {print $1" "$2}' | head -3)
    c=""
    while read -r ns pod; do
      [ -n "$pod" ] || continue
      c=$($K -n "$ns" exec "$pod" --request-timeout=15s -- sh -c 'head -1 /proc/stat; read a b < /proc/uptime; i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; read c d < /proc/uptime; echo "bench $a $c"' 2>/dev/null) && [ -n "$c" ] && break
      c=""
    done <<EOF
$p
EOF
    printf 'requests %s\n%s\n' "$m" "$c" > "$T/$n" ) &
done
wait
for f in "$T"/*; do [ -f "$f" ] && out "node $(basename "$f")" "$(cat "$f")"; done
rm -rf "$T"
PG=$(cat <<'PGEOF'
${PG_USER}
PGOPTIONS='${PG_OPTIONS}' psql -XAtq -v ON_ERROR_STOP=1 -F "$(printf '\t')" -U "$U" -d postgres 2>/dev/null <<'SQL'
select exists(select 1 from pg_extension where extname = 'pg_stat_statements') as has_pss \gset
\if :has_pss
select 'stmt', d.datname, s.queryid, s.calls, round(s.total_exec_time)::bigint, s.rows from (select dbid, queryid, calls, total_exec_time, rows,
    row_number() over (partition by dbid order by total_exec_time desc) n from pg_stat_statements(false) where calls > 0) s
  join pg_database d on d.oid = s.dbid where s.n <= 100 order by d.datname, s.n;
select 'stmtdone';
\else
select 'nopss';
\endif
SQL
for db in $(psql -XAtq -U "$U" -d postgres -c "select datname from pg_database where not datistemplate and datallowconn and datname <> 'postgres'"); do
printf '@@@ %s\n' "$db"
PGOPTIONS='${PG_OPTIONS}' psql -XAtq -F "$(printf '\t')" -U "$U" -d "$db" 2>/dev/null <<'SQL'
select 'act', md5(left(regexp_replace(query, '\s+', ' ', 'g'), 200)), extract(epoch from now() - query_start)::int, left(regexp_replace(query, '\s+', ' ', 'g'), 200)
  from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and state = 'active' and pid <> pg_backend_pid() and now() - query_start > interval '5 seconds';
select 'maint', schemaname || '.' || relname, coalesce(extract(epoch from greatest(last_autoanalyze, last_analyze))::bigint, 0), coalesce(extract(epoch from greatest(last_autovacuum, last_vacuum))::bigint, 0)
  from pg_stat_user_tables where greatest(last_autoanalyze, last_analyze, last_autovacuum, last_vacuum) > now() - interval '2 hours';
select distinct on (n.nspname, t.relname, pg_get_expr(x.indpred, x.indrelid))
  format('select %L, %L, count(*), coalesce(extract(epoch from now() - min(c)), 0)::bigint from (select %I as c from %I.%I where %s limit 100001) q',
    'queue', n.nspname || '.' || t.relname || ' (' || done.attname || ' IS NULL)', col.attname, n.nspname, t.relname, pg_get_expr(x.indpred, x.indrelid))
from pg_index x join pg_class t on t.oid = x.indrelid join pg_namespace n on n.oid = t.relnamespace
cross join lateral (select a.attname from pg_attribute a where a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
  and a.atttypid in ('timestamptz'::regtype, 'timestamp'::regtype) and a.attname !~* '(delet|expir|archiv)'
  and pg_get_expr(x.indpred, x.indrelid) ~* ('(^|[^a-z0-9_])' || a.attname || ' IS NULL') limit 1) done
cross join lateral (select a.attname from pg_attribute a where a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
  and a.atttypid in ('timestamptz'::regtype, 'timestamp'::regtype) and a.attname ~* '^(created|created_?at|enqueued_?at|queued_?at|inserted_?at)$' order by a.attnum limit 1) col
where x.indpred is not null and n.nspname not in ('pg_catalog', 'information_schema')
order by n.nspname, t.relname, pg_get_expr(x.indpred, x.indrelid) \gexec
SQL
done
PGEOF
)
$K get clusters.postgresql.cnpg.io -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"\t"}{.metadata.name}{"\t"}{.status.currentPrimary}{"\n"}{end}' 2>/dev/null | while IFS="$(printf '\t')" read -r ns name primary; do
  [ -n "$primary" ] || continue
  case "$ns" in *-dev) continue ;; esac
  o=$($K -n "$ns" exec "$primary" -c postgres --request-timeout=60s -- bash -c "$PG" 2>/dev/null) || o=""
  case "$o" in *'@@@ '*) ;; *) o='!failed' ;; esac
  out "pg $ns/$name" "$o"
done
`;

/** The text of the statements a round found jumping, in one CNPG cluster (`ns/name`): `text\t<db>\t<queryid>\t<query>` lines,
 *  then `textdone` (without it the read failed). One read of the query file, only in a round that has such a statement. null when a name could not be passed safely. */
export function stmtTextScript(cluster: string, want: { db: string; id: string }[]): string | null {
  const [ns, name, ...rest] = cluster.split('/');
  const k8s = (x: string | undefined) => !!x && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(x);
  if (rest.length || !k8s(ns) || !k8s(name) || !want.length || want.some((w) => !/^-?\d+$/.test(w.id))) return null;
  const lit = (x: string) => `'${x.replace(/'/g, "''")}'`;
  const pairs = want.map((w) => `(${lit(w.db)}, ${w.id}::bigint)`).join(', ');
  return String.raw`set +e
K=kubectl; command -v kubectl >/dev/null 2>&1 || K="k3s kubectl"
P=$($K -n ${ns} get clusters.postgresql.cnpg.io ${name} -o jsonpath='{.status.currentPrimary}' 2>/dev/null)
[ -n "$P" ] || exit 3
PG=$(cat <<'PGEOF'
${PG_USER}
PGOPTIONS='${PG_OPTIONS}' psql -XAtq -v ON_ERROR_STOP=1 -F "$(printf '\t')" -U "$U" -d postgres 2>/dev/null <<'SQL'
select distinct on (d.datname, s.queryid) 'text', d.datname, s.queryid, left(regexp_replace(s.query, '\s+', ' ', 'g'), 200)
  from pg_stat_statements s join pg_database d on d.oid = s.dbid where (d.datname, s.queryid) in (${pairs});
select 'textdone';
SQL
PGEOF
)
$K -n ${ns} exec "$P" -c postgres --request-timeout=60s -- bash -c "$PG"
`;
}

// ---------- the snapshot ----------

/** `ready`: the node's Ready condition (null = not in the output, as from a collector before it read it). `controlPlane`: labeled
 *  `node-role.kubernetes.io/control-plane` or `master`. */
export interface NodeSample { name: string; kubelet: string; ip: string; ready?: boolean | null; controlPlane?: boolean; requests: number | null; cpu: number[] | null; benchS: number | null }
/** `ready`: the container's ready flag (null from a collector before it read it). */
export interface ContainerRow { ns: string; pod: string; node: string; owner: string; startedAt: number | null; container: string; restarts: number; waiting: string; lastReason: string; lastFinishedAt: number | null; memLimit: string; ready?: boolean | null }
/** A pod as listed, also one with no container statuses yet (Pending): `containers`, how many its spec has. */
export interface PodRow { ns: string; pod: string; node: string; phase: string; containers: number }
/** A disk mounted in a watched pod (df -P inside it), one row a filesystem: its mounts, its use in percent, what is left in KiB. */
export interface DiskRow { ns: string; pod: string; fs: string; mounts: string[]; percent: number; availKb: number }
export interface PgDb { cluster: string; db: string; active: { hash: string; secs: number; query: string }[]; maint: { table: string; analyzeAt: number; vacuumAt: number }[]; /** `query`: '' until read (RootWatch reads it only for a statement that jumped). */
  /** `rows`: pg_stat_statements' rows, returned or affected; null from a collector before it read them. */
  stmts: { id: string; calls: number; totalMs: number; rows: number | null; query: string }[] | null; queues: { name: string; depth: number; ageS: number }[] }
/** `unknown`: keys of findings this snapshot could not see (a command that failed), or prefixes when they end in `/`. They are neither seen nor missing:
 *  a round in which `kubectl exec` to the primary timed out must not close the slow query that made it time out. */
export interface Snapshot { ts: number; apiserver: string | null; nodes: NodeSample[]; containers: ContainerRow[]; apiTotal: number | null; pg: PgDb[]; unknown: string[];
  /** Every pod, and the disks of the watched ones (`df <ns>/<pod>` sections). Absent from a snapshot built without them. */
  pods?: PodRow[]; disks?: DiskRow[] }

const num = (s: string | undefined): number | null => { if (s == null || s.trim() === '') return null; const n = Number(s); return Number.isFinite(n) ? n : null; };
const time = (s: string | undefined): number | null => { if (!s) return null; const t = Date.parse(s); return Number.isFinite(t) ? t : null; };

/** The collector's output. null when it isn't one (no `@@ nodes`): the round is unknown, not healthy. */
export function parseSnapshot(text: string, fallbackTs: number): Snapshot | null {
  const sec = new Map<string, string>();
  const parts = text.split(/^@@ (.+)$/m);
  for (let i = 1; i < parts.length; i += 2) sec.set(parts[i]!.trim(), (parts[i + 1] ?? '').replace(/^\n/, '').replace(/\n+$/, ''));
  // No nodes: kubectl didn't answer (the apiserver down, a timeout). The whole round is unknown, never "everything recovered".
  if (!(sec.get('nodes') ?? '').trim()) return null;
  const unknown: string[] = [];
  const nowS = num(sec.get('now'));
  let apiserver: string | null = null;
  try { apiserver = (JSON.parse(sec.get('version') || 'null') as { serverVersion?: { gitVersion?: string } } | null)?.serverVersion?.gitVersion ?? null; } catch { /* unknown */ }
  const nodes: NodeSample[] = [];
  for (const line of (sec.get('nodes') ?? '').split('\n').filter(Boolean)) {
    const [name = '', kubelet = '', ip = '', ready = '', labels = ''] = line.split('\t');
    const body = sec.get(`node ${name}`) ?? '';
    const req = /^requests (\d+)\s*$/m.exec(body);
    const cpu = /^cpu\s+([\d ]+)$/m.exec(body);
    const bench = /^bench (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)\s*$/m.exec(body);
    nodes.push({ name, kubelet, ip: ip.split(' ')[0] ?? '', ready: ready === 'True' ? true : ready === 'False' || ready === 'Unknown' ? false : null,
      controlPlane: /"node-role\.kubernetes\.io\/(?:control-plane|master)"/.test(labels), requests: req ? Number(req[1]) : null,
      cpu: cpu ? cpu[1]!.trim().split(/\s+/).map(Number) : null,
      benchS: bench ? Math.round((Number(bench[2]) - Number(bench[1])) * 100) / 100 : null });
  }
  const containers: ContainerRow[] = [];
  const pods = sec.get('pods') ?? '';
  const podRows: PodRow[] = [];
  if (!pods.trim() || pods.trim() === '!failed') unknown.push('oom/', 'crash/', 'unready/', 'restart/', 'disk/');
  for (const line of (pods.trim() === '!failed' ? '' : pods).split('\n').filter(Boolean)) {
    const [ns = '', pod = '', node = '', owner = '', start = '', phase = '', statuses = '', limits = ''] = line.split('\t');
    const mem = new Map(limits.split(';').filter(Boolean).map((x) => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)] as const; }));
    podRows.push({ ns, pod, node, phase, containers: mem.size });
    for (const c of statuses.split(';').filter(Boolean)) {
      const [container = '', restarts = '0', waiting = '', lastReason = '', lastFinished = '', ready = ''] = c.split(',');
      containers.push({ ns, pod, node, owner, startedAt: time(start), container, restarts: Number(restarts) || 0, waiting, lastReason,
        lastFinishedAt: time(lastFinished), memLimit: mem.get(container) ?? '', ready: ready === 'true' ? true : ready === 'false' ? false : null });
    }
  }
  // df -P in a watched pod: a row a filesystem with a mount of its own (not the files the kubelet mounts in /etc and /dev, which
  // sit on the node's disk wherever the data is), never tmpfs or the container's overlay. Its mounts together, its fullest use.
  const disks: DiskRow[] = [];
  for (const [name, body] of sec) {
    if (!name.startsWith('df ')) continue;
    const [ns = '', pod = ''] = name.slice(3).split('/');
    if (body.trim() === '!failed' || !/^Filesystem\s/m.test(body)) { unknown.push(`disk/${ns}/${workload(pod)}/`); continue; }
    const byFs = new Map<string, DiskRow>();
    for (const l of body.split('\n')) {
      const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(\/.*)$/.exec(l.trim());
      if (!m || /^(tmpfs|shm|overlay|devtmpfs|none|udev)$/.test(m[1]!) || /^\/(etc|dev|proc|sys)(\/|$)/.test(m[6]!)) continue;
      const r = byFs.get(m[1]!) ?? { ns, pod, fs: m[1]!, mounts: [], percent: 0, availKb: Number(m[4]) };
      r.mounts.push(m[6]!);
      r.percent = Math.max(r.percent, Number(m[5]));
      r.availKb = Math.min(r.availKb, Number(m[4]));
      byFs.set(m[1]!, r);
    }
    disks.push(...byFs.values());
  }
  const pg: PgDb[] = [];
  for (const [name, body] of sec) {
    if (!name.startsWith('pg ')) continue;
    const c = name.slice(3);
    if (!body.includes('@@@ ')) { unknown.push(`pg-slow/${c}/`, `pg-stmt/${c}/`, `queue/${c}/`, `queue-depth/${c}/`); continue; }
    const dbs = body.split(/^@@@ (.+)$/m);
    // pg_stat_statements, read once for the cluster before the databases: `stmt\t<db>\t<queryid>\t<calls>\t<total ms>\t<rows>`, no text.
    // `stmtdone` after the rows, `nopss` without the extension; neither: the read failed, and pg-stmt is unknown in the whole cluster.
    const stmts = new Map<string, NonNullable<PgDb['stmts']>>();
    const head = (dbs[0] ?? '').split('\n');
    if (!head.includes('stmtdone') && !head.includes('nopss')) unknown.push(`pg-stmt/${c}/`);
    for (const l of head) {
      const f = l.split('\t');
      if (f[0] !== 'stmt' || f.length < 5) continue;
      if (!stmts.has(f[1]!)) stmts.set(f[1]!, []);
      stmts.get(f[1]!)!.push({ id: f[2]!, calls: Number(f[3]) || 0, totalMs: Number(f[4]) || 0, rows: num(f[5]), query: '' });
    }
    for (let i = 1; i < dbs.length; i += 2) {
      const d: PgDb = { cluster: name.slice(3), db: dbs[i]!.trim(), active: [], maint: [], stmts: stmts.get(dbs[i]!.trim()) ?? null, queues: [] };
      for (const l of (dbs[i + 1] ?? '').split('\n')) {
        const f = l.split('\t');
        if (f[0] === 'act' && f.length >= 4) d.active.push({ hash: f[1]!, secs: Number(f[2]) || 0, query: f.slice(3).join('\t') });
        else if (f[0] === 'maint' && f.length >= 4) d.maint.push({ table: f[1]!, analyzeAt: Number(f[2]) * 1000, vacuumAt: Number(f[3]) * 1000 });
        else if (f[0] === 'queue' && f.length >= 4) d.queues.push({ name: f[1]!, depth: Number(f[2]) || 0, ageS: Number(f[3]) || 0 });
      }
      pg.push(d);
    }
  }
  const apiTotal = num(sec.get('apiserver'));
  if (!apiserver) unknown.push('kubelet-skew');
  if (apiTotal == null || nodes.some((n) => n.requests == null)) unknown.push('api-source');
  for (const n of nodes) {
    if (!n.cpu) unknown.push(`steal/${n.name}`);
    if (n.benchS == null) unknown.push(`cpu/${n.name}`);
  }
  // The pod list failed: no `pods` at all, so a watched namespace is not read as empty (unknown, not "no pod").
  const podsRead = !!pods.trim() && pods.trim() !== '!failed';
  return { ts: nowS != null ? nowS * 1000 : fallbackTs, apiserver, nodes, containers, apiTotal, pg, unknown, ...(podsRead ? { pods: podRows } : {}), disks };
}

// ---------- the signals ----------

/** kubelet older than the apiserver by more than this many minors is outside the supported skew (newer is never supported). */
export const SKEW_MAX_OLDER = 3;
/** A node sending at least this many requests a minute, and API_SOURCE_FACTOR × the median node, floods the apiserver.
 *  26/10: the six 1.34 kubelets sent ~600–1,100 a minute (PATCH+GET pods/status), the others 57–151. */
export const API_SOURCE_MIN_PER_MIN = 300;
export const API_SOURCE_FACTOR = 3;
/** A control-plane node is not a worker: it runs the control plane and the cluster's own controllers, so it is measured against its
 *  own median over API_CP_BASELINE_MS, not against the workers. It floods at API_CP_FACTOR × that median, and never under
 *  API_CP_MIN_PER_MIN (the whole rule until it has BASELINE_MIN samples). tiki-bot-go's srv1000002, 07–09/11: ~130 a minute
 *  normally, bursts of 597 and 1,144 (4.5× and 8.6×) with the apiserver ok and every worker running (rotem, yoav-7:mw8c1233).
 *  Only in a cluster that has workers: when every node is control-plane they are all compared to each other, as workers. */
export const API_CP_FACTOR = 10;
export const API_CP_MIN_PER_MIN = 1500;
export const API_CP_BASELINE_MS = 3 * 86_400_000;
/** steal over a round above this. srv1000002 22–26/10 (sar, 665 samples): median 9.3%, max 23.7%; 21/10 averaged 50.5%. */
export const STEAL_MAX_PERCENT = 25;
/** The shell loop took more than this × its 24h median on the node: the node gets less than half the CPU it used to. */
export const BENCH_FACTOR = 2;
/** …and only with steal above this in the same round. The loop runs in a pod on the node, so our own load slows it too: on 27/10
 *  one node was 35% busy with 7.4% iowait during a DB move and 0% steal, and the loop on another cluster's nodes ran 0.04–0.60s by
 *  load and CPU model with 0.0% steal. Without steal a slow loop is not a finding. */
export const BENCH_STEAL_MIN_PERCENT = 3;
/** A baseline needs this many samples before anything is compared to it (an hour at `every: 5m`). */
export const BASELINE_MIN = 12;
/** Restarts of a container on OOMKilled within OOM_WINDOW_MS that make a loop. wabridge 26/10: 7 within ~10 minutes. */
export const OOM_LOOP_RESTARTS = 3;
export const OOM_WINDOW_MS = 30 * 60_000;
/** Known noise, generically: a container crash-looping with this many restarts in a pod older than CHRONIC_AGE_MS has done so
 *  for long before anyone asked (whatsapp-ai 2,213, legacy-restarter 2,005 on 26/10). It is not a new root. */
export const CHRONIC_RESTARTS = 20;
export const CHRONIC_AGE_MS = 6 * 3_600_000;
/** A client query still running after this long. botgw's Due ran ~60s each after the plan flip of 26/10 (normally < 1s). */
export const PG_SLOW_S = 10;
/** A query that ran this long in this many rounds of the day before is how that query is (a report), not a new root. */
export const PG_CHRONIC_ROUNDS = 6;
/** An analyze/vacuum on a table the query reads, this long before it, is named as the likely trigger. */
export const PG_MAINT_WINDOW_MS = 30 * 60_000;
/** pg_stat_statements: a statement's mean over a round above this × its 24h median, and at least PG_STMT_MIN_MS a call, over
 *  PG_STMT_MIN_CALLS calls. A round that returned rows is judged by its time a row too (stmtRound). */
export const PG_STMT_FACTOR = 5;
export const PG_STMT_MIN_MS = 200;
/** 30, not 5 (task 3108): on 11/12 13 calls of a rare statement, some reading cold pages from disk, jumped its mean. A round's
 *  p50 is not in pg_stat_statements, so the floor on calls is what keeps a few cold reads from being a mean. */
export const PG_STMT_MIN_CALLS = 30;
/** A queue's oldest pending row older than QUEUE_FACTOR × its 24h median age, and at least QUEUE_MIN_AGE_S. */
export const QUEUE_FACTOR = 5;
export const QUEUE_MIN_AGE_S = 600;
/** …or its depth above QUEUE_FACTOR × its 24h median and at least this (tamar, 26/10: over 2,000 is not a normal day; normally ~0). */
export const QUEUE_MIN_DEPTH = 2000;
/** A watched namespace (`watch`): a restart counts while its last termination is this recent, so one restart lasts rounds enough to be told. */
export const RESTART_WINDOW_MS = 30 * 60_000;
/** A watched namespace's disks: fuller than this unless the charter says (`disk_percent`). */
export const WATCH_DISK_PERCENT = 80;
const DAY = 86_400_000;

export type Signal = 'kubelet-skew' | 'api-source' | 'cpu-steal' | 'cpu-received' | 'oom-loop' | 'crashloop' | 'pg-slow' | 'pg-stmt' | 'queue-stall'
  | 'pod-unready' | 'pod-restart' | 'disk-full';
/** root: a cause, may reach the owner beside a failing service probe. symptom: what a cause does in the cluster, for רותם: never
 *  what brings a root to the owner (failingService is). note: a state for רותם only. */
export type Role = 'root' | 'symptom' | 'note';
export const ROLE: Record<Signal, Role> = {
  'kubelet-skew': 'root', 'api-source': 'root', 'cpu-steal': 'root', 'cpu-received': 'root', 'oom-loop': 'root',
  'crashloop': 'symptom', 'pg-slow': 'root', 'pg-stmt': 'root', 'queue-stall': 'symptom',
  // A watched service (the bots' Mongo) down or its disk full is what the services on it fail by: a root. A restart is an event.
  'pod-unready': 'root', 'pod-restart': 'symptom', 'disk-full': 'root',
};
/** Rounds in a row (a single missing round doesn't break it) before רותם hears of it. */
export const SUSTAIN: Record<Signal, number> = {
  'kubelet-skew': 2, 'api-source': 2, 'cpu-steal': 3, 'cpu-received': 3, 'oom-loop': 2, 'crashloop': 2, 'pg-slow': 2, 'pg-stmt': 2, 'queue-stall': 2,
  // A restart is told the round it is seen: it already happened, and RESTART_WINDOW_MS keeps it open after.
  'pod-unready': 2, 'pod-restart': 1, 'disk-full': 2,
};
/** A root reaches the owner after this many rounds and ROOT_OWNER_MS, and only with a service probe of its project failing beside it. */
export const OWNER_ROUNDS = 3;
export const ROOT_OWNER_MS = 10 * 60_000;
/** A root of the cluster itself (`alone`: version skew, or sources with more than API_ALONE_SHARE of the apiserver's requests)
 *  reaches the owner after this long even with no symptom over a threshold: the PATCH loop of 26/10 ran 9 days, burning the
 *  master's CPU credits, and no symptom ever crossed one (rotem, rotem-4:mvpgsoml-0pc1d8996a). */
export const ROOT_ALONE_MS = 60 * 60_000;
export const API_ALONE_SHARE = 50;
/** A finding is over after this many rounds in a row without it. */
export const CLEAR_ROUNDS = 2;
/** Rounds in a row with no answer from a cluster before רותם hears its signals are blind (15 minutes at `every: 5m`). */
export const UNKNOWN_ROUNDS = 3;

/** `alone`: reaches the owner after ROOT_ALONE_MS without a symptom. `side`: a query on the charter's `side_tables` only, for רותם only.
 *  `textless`: a statement whose text was not read, so nobody knows if it is off the service path: for רותם only until it is. */
export interface Finding { key: string; signal: Signal; subject: string; text: string; alone?: boolean; side?: boolean; textless?: boolean }
export interface Sample { key: string; value: number }

/** What the past says, from root_samples. `to` is exclusive: the round being evaluated is not in it yet. */
export interface History {
  stats(key: string, from: number, to: number): { median: number; n: number };
  sum(key: string, from: number, to: number): number;
}

const minor = (v: string | null): number | null => { const m = /^v?1\.(\d+)/.exec(v ?? ''); return m ? Number(m[1]) : null; };
const median = (xs: number[]): number => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const hhmm = (ts: number): string => new Date(ts).toISOString().slice(11, 19);
const round1 = (n: number): number => Math.round(n * 10) / 10;
/** A time that may be under a millisecond (a row's): two significant digits under 10ms, whole above. */
const ms = (n: number): number => n >= 10 ? Math.round(n) : Number(n.toPrecision(2));
/** The workload a pod belongs to, stable when the pod is recreated: `wabridge-dc5bfb87c-wgpgm` → `wabridge`. Kubernetes' random
 *  suffixes have no vowels (`node-exporter-qxjps` → `node-exporter`, not `node`). */
export const workload = (pod: string): string => pod.replace(/-[bcdfghjklmnpqrstvwxz2-9]{6,10}-[bcdfghjklmnpqrstvwxz2-9]{5}$/, '').replace(/-[bcdfghjklmnpqrstvwxz2-9]{5}$/, '');
/** The tables a query reads or writes, as written in it (`botgw.deliveries`): after FROM, JOIN, UPDATE, INTO and USING, and every
 *  item of a comma list after them (`FROM a x, b y`). */
const TABLE = String.raw`(?:"?\w+"?\.)?"?\w+"?`;
const ALIAS = String.raw`(?:\s+(?:as\s+)?(?!(?:where|on|join|inner|left|right|full|cross|natural|lateral|using|set|group|order|limit|returning|values|select|union|window|having|offset|for)\b)\w+)?`;
const TABLE_LIST = new RegExp(String.raw`\b(?:from|join|update|into|using)\s+(${TABLE}${ALIAS}(?:\s*,\s*${TABLE}${ALIAS})*)`, 'gi');
export const queryTables = (q: string): string[] => {
  const ctes = new Set([...q.matchAll(/(?:\bwith(?:\s+recursive)?|,)\s+"?(\w+)"?\s+as\s*\(/gi)].map((m) => m[1]!.toLowerCase()));
  const names = [...q.matchAll(TABLE_LIST)].flatMap((m) => m[1]!.split(',').map((x) => new RegExp(`^\\s*(${TABLE})`).exec(x)![1]!.replace(/"/g, '').toLowerCase()));
  return [...new Set(names)].filter((t) => !ctes.has(t));
};
/** The collector cuts a query at this many characters (CLUSTER_SCRIPT). */
const QUERY_CUT = 200;
const ignored = (ignore: string[], ns: string, pod: string): boolean => ignore.some((i) => i === ns || i === `${ns}/${workload(pod)}`);

/** pg_stat_statements in one database this round: the mean of every statement called PG_STMT_MIN_CALLS times since the round
 *  before, and whether it `jumped`. evaluate() reports the jumps; RootWatch reads the text of just those before it does.
 *  A call's time follows the rows it returns: on 19/12 tinode's dellog served sync pages to phones catching up after a quiet day,
 *  217ms a call against 20.4ms, at the same ~0.25ms a row (task 3402). So a round that returned rows jumps only when its time a
 *  row (Δtotal_exec_time/Δrows) jumped too, against the 24h median of that (`stmt-row:`), as well as its time a call (`stmt:`).
 *  A slower plan is slower a row; more rows is not. A round with no rows is judged a call alone; so is a round with no `rows` from
 *  the collector (one before it read them), and one whose statement has no day of time a row yet (right after the deploy, or a
 *  DELETE that rarely matches): judged as before, not blind. Fewer rows at the same time a call jumps a row but not a call, and is not a jump. */
export function stmtRound(p: PgDb | undefined, d: PgDb, h: History, now: number): {
  s: NonNullable<PgDb['stmts']>[number]; mean: number; calls: number; b: { median: number; n: number };
  /** null: no rows this round (or not read), judged by the call alone. */
  row: { mean: number; rows: number; b: { median: number; n: number } } | null; jumped: boolean }[] {
  if (!d.stmts || !p?.stmts) return [];
  const at = `${d.cluster}/${d.db}`;
  const old = new Map(p.stmts.map((s) => [s.id, s]));
  return d.stmts.flatMap((s) => {
    const o = old.get(s.id);
    if (!o || s.calls - o.calls < PG_STMT_MIN_CALLS || s.totalMs < o.totalMs) return [];
    const calls = s.calls - o.calls;
    const mean = (s.totalMs - o.totalMs) / calls;
    const b = h.stats(`stmt:${at}/${s.id}`, now - DAY, now);
    const rows = s.rows != null && o.rows != null && s.rows > o.rows ? s.rows - o.rows : 0;
    const row = rows ? { mean: (s.totalMs - o.totalMs) / rows, rows, b: h.stats(`stmt-row:${at}/${s.id}`, now - DAY, now) } : null;
    const jumped = b.n >= BASELINE_MIN / 2 && mean >= PG_STMT_MIN_MS && mean > PG_STMT_FACTOR * b.median
      && (!row || row.b.n < BASELINE_MIN / 2 || row.mean > PG_STMT_FACTOR * row.b.median);
    return [{ s, mean, calls, b, row, jumped }];
  });
}

/** One round: what is wrong now, and the samples that future rounds compare to. Pure: the history in, findings out. */
/** `open`: the findings open now. A loop that is open stays a loop when its restarts pass CHRONIC_RESTARTS: only what was
 *  already looping when we first saw it is chronic. */
/** `unknown`: more key prefixes this round could not see, beyond the snapshot's own (no steal without the round before). */
/** `queues`: the charter's own age thresholds per queue (QueueRule). `side`: its `side_tables` (ClusterSpec). `watch`: its watched namespaces. */
export function evaluate(prev: Snapshot | null, cur: Snapshot, h: History, ignore: string[] = [], open: Set<string> = new Set(), queues: Record<string, QueueRule> = {},
  side: Record<string, string> = {}, watch: Record<string, WatchRule> = {}): { findings: Finding[]; samples: Sample[]; unknown: string[] } {
  const findings: Finding[] = [];
  const samples: Sample[] = [];
  const now = cur.ts;
  const dayAgo = now - DAY;
  const unknown: string[] = [];

  // Version skew: kubelet newer than the apiserver, or too far behind it.
  const api = minor(cur.apiserver);
  const skewed = api == null ? [] : cur.nodes.filter((n) => { const k = minor(n.kubelet); return k != null && (k > api || api - k > SKEW_MAX_OLDER); });

  // Requests to the apiserver by source: each kubelet's own client counter, against the apiserver's total.
  const prevNode = new Map(prev?.nodes.map((n) => [n.name, n]) ?? []);
  const mins = prev ? (now - prev.ts) / 60_000 : 0;
  const rates = new Map<string, number>();
  if (mins >= 0.5) for (const n of cur.nodes) {
    const p = prevNode.get(n.name);
    if (n.requests != null && p?.requests != null && n.requests >= p.requests) rates.set(n.name, (n.requests - p.requests) / mins);
  }
  // Workers against the median worker; a control-plane node against its own median (API_CP_*), sampled each round for it. Only
  // beside workers: where every node is control-plane (lumo's three k3s servers run the workloads) they are the workers.
  const cp = new Set(cur.nodes.some((n) => !n.controlPlane) ? cur.nodes.filter((n) => n.controlPlane).map((n) => n.name) : []);
  const med = median([...rates].filter(([n]) => !cp.has(n)).map(([, r]) => r));
  const cpBase = new Map<string, number>();
  for (const n of cp) {
    const b = h.stats(`api:${n}`, now - API_CP_BASELINE_MS, now);
    if (b.n >= BASELINE_MIN) cpBase.set(n, b.median);
    if (rates.has(n)) samples.push({ key: `api:${n}`, value: rates.get(n)! });
  }
  const sources = [...rates].filter(([n, r]) => cp.has(n)
    ? r >= Math.max(API_CP_MIN_PER_MIN, API_CP_FACTOR * (cpBase.get(n) ?? 0))
    : r >= API_SOURCE_MIN_PER_MIN && r >= API_SOURCE_FACTOR * Math.max(med, 1)).sort((a, b) => b[1] - a[1]);
  const apiRate = prev && cur.apiTotal != null && prev.apiTotal != null && cur.apiTotal >= prev.apiTotal && mins >= 0.5 ? (cur.apiTotal - prev.apiTotal) / mins : null;
  const kubeletOf = new Map(cur.nodes.map((n) => [n.name, n.kubelet]));
  if (sources.length) {
    const sum = sources.reduce((s, [, r]) => s + r, 0);
    const share = apiRate ? Math.min(100, Math.round((100 * sum) / apiRate)) : null;
    findings.push({ key: 'api-source', signal: 'api-source', subject: `${sources.length} נודים`, alone: share != null && share > API_ALONE_SHARE,
      text: [`${sources.length} נודים מציפים את ה-apiserver: ${Math.round(sum)} בקשות לדקה${share != null ? `, ${share}% מכל הבקשות (${Math.round(apiRate!)} לדקה)` : ''}. נוד רגיל שולח ${Math.round(med)} לדקה.`,
        ...sources.map(([n, r]) => `- ${n}: ${Math.round(r)} לדקה, kubelet ${kubeletOf.get(n)}${!cp.has(n) ? '' : cpBase.has(n)
          ? `, control-plane: בדרך כלל ${Math.round(cpBase.get(n)!)} לדקה` : `, control-plane: עוד אין לו בסיס, הסף ${API_CP_MIN_PER_MIN} לדקה`}${skewed.some((s) => s.name === n) ? ` (חדש מה-apiserver ${cur.apiserver})` : ''}`)].join('\n') });
  }
  if (skewed.length) findings.push({ key: 'kubelet-skew', signal: 'kubelet-skew', subject: `${skewed.length} נודים`, alone: true,
    text: [`version skew: ${skewed.length} kubelets מחוץ לטווח הנתמך מול apiserver ${cur.apiserver} (kubelet לא יכול להיות חדש מה-apiserver, או ישן ממנו ביותר מ-${SKEW_MAX_OLDER} גרסאות):`,
      ...skewed.map((n) => `- ${n.name}: ${n.kubelet}${rates.has(n.name) ? `, ${Math.round(rates.get(n.name)!)} בקשות לדקה` : ''}`)].join('\n') });

  // CPU the machine got: steal from /proc/stat over the round, and a fixed shell loop against the node's own median. The loop is a
  // finding only with steal above BENCH_STEAL_MIN_PERCENT in the same round (our own load slows it too). A round with no steal reading
  // (no /proc/stat now or the round before, counters that went back) sees neither: unknown, so it closes nothing either.
  for (const n of cur.nodes) {
    // Ready each round, for jitter on the node (probes.ts, jitterImpact): a node not Ready while its pings jitter is an impact.
    if (n.ready != null) samples.push({ key: `ready:${n.name}`, value: n.ready ? 1 : 0 });
    const p = prevNode.get(n.name);
    let steal: number | null = null;
    let busy: number | null = null;
    if (n.cpu && p?.cpu && n.cpu.length >= 8 && p.cpu.length >= 8) {
      const d = n.cpu.slice(0, 8).map((v, i) => v - p.cpu![i]!);
      const total = d.reduce((s, v) => s + v, 0);
      if (total > 0 && d.every((v) => v >= 0)) {
        steal = (100 * d[7]!) / total;
        busy = (100 * (total - d[3]! - d[4]!)) / total;
        if (steal > STEAL_MAX_PERCENT) findings.push({ key: `steal/${n.name}`, signal: 'cpu-steal', subject: n.name,
          text: `steal ב-${n.name} (${n.ip}): ${round1(steal)}% מה-CPU בסבב האחרון (הסף ${STEAL_MAX_PERCENT}%), עסוק ${round1(busy)}%. הספק לא נותן למכונה את ה-CPU שלה.` });
      }
    }
    if (steal == null) unknown.push(`steal/${n.name}`, `cpu/${n.name}`);
    if (n.benchS != null) {
      const b = h.stats(`bench:${n.name}`, dayAgo, now);
      if (b.n >= BASELINE_MIN && b.median > 0 && n.benchS > BENCH_FACTOR * b.median && steal != null && busy != null && steal > BENCH_STEAL_MIN_PERCENT)
        findings.push({ key: `cpu/${n.name}`, signal: 'cpu-received', subject: n.name,
          text: `${n.name} (${n.ip}) מקבלת כ-${Math.round((100 * b.median) / n.benchS)}% מה-CPU שהיא מקבלת בדרך כלל: לולאה קבועה רצה ${n.benchS}s מול חציון של ${b.median}s ב-24 השעות האחרונות, steal ${round1(steal)}% בסבב, עסוק ${round1(busy)}%.` });
      samples.push({ key: `bench:${n.name}`, value: n.benchS });
    }
  }

  // OOMKilled and CrashLoop, in every namespace. Known noise: chronic loops (CHRONIC_*) and the probe's `ignore`.
  const prevC = new Map(prev?.containers.map((c) => [`${c.ns}/${c.pod}/${c.container}`, c]) ?? []);
  for (const c of cur.containers) {
    if (c.ns.endsWith('-dev') || ignored(ignore, c.ns, c.pod)) continue;
    const id = `${c.ns}/${workload(c.pod)}/${c.container}`;
    const looping = c.waiting === 'CrashLoopBackOff';
    if (looping && c.restarts >= CHRONIC_RESTARTS && c.startedAt != null && now - c.startedAt >= CHRONIC_AGE_MS
      && !open.has(`oom/${id}`) && !open.has(`crash/${id}`)) continue;
    const p = prevC.get(`${c.ns}/${c.pod}/${c.container}`);
    const delta = p ? Math.max(0, c.restarts - p.restarts) : 0;
    const oom = c.lastReason === 'OOMKilled';
    if (oom && delta > 0) samples.push({ key: `oom:${id}`, value: delta });
    const inWindow = h.sum(`oom:${id}`, now - OOM_WINDOW_MS, now) + (oom ? delta : 0);
    const recent = c.lastFinishedAt != null && now - c.lastFinishedAt <= OOM_WINDOW_MS;
    const where = `${c.ns}/${c.pod} (container ${c.container}, על ${c.node || '?'})`;
    if (oom && (inWindow >= OOM_LOOP_RESTARTS || (looping && recent && c.restarts >= OOM_LOOP_RESTARTS))) findings.push({ key: `oom/${id}`, signal: 'oom-loop', subject: `${c.ns}/${workload(c.pod)}`,
      text: `${where} נהרג על זיכרון בלולאה: OOMKilled, ${c.restarts} restarts${inWindow ? `, ${inWindow} מהם ב-${OOM_WINDOW_MS / 60_000} הדקות האחרונות` : ''}, המגבלה ${c.memLimit || 'לא מוגדרת'}${c.lastFinishedAt ? `, ההריגה האחרונה ב-${hhmm(c.lastFinishedAt)} UTC` : ''}.` });
    if (looping) findings.push({ key: `crash/${id}`, signal: 'crashloop', subject: `${c.ns}/${workload(c.pod)}`,
      text: `${where} ב-CrashLoopBackOff: ${c.restarts} restarts, הסיבה האחרונה ${c.lastReason || 'לא ידועה'}.` });
  }

  // The watched namespaces, pod by pod: not Ready (none at all too), any restart, a disk mounted in a pod over its threshold.
  // Not without the pod list (unknown), and not from a snapshot built without it.
  if (cur.pods) for (const [ns, rule] of Object.entries(watch)) {
    // A pod that ended (Succeeded, or Failed: evicted) is not the service; its replacement is. Its disk had no df this round,
    // and neither had a pod not Running: unknown, so an open disk-full is not closed without a reading.
    const pods = cur.pods.filter((p) => p.ns === ns && p.phase !== 'Succeeded' && p.phase !== 'Failed');
    // "No pod" only once the namespace had one in the last week (root_samples are kept a week): a watch merged before the
    // service is applied (mongo-main before `cluster.sh apply mongo-main`) waits for it, and a service gone is told when it goes.
    if (pods.length) samples.push({ key: `watch-pods:${ns}`, value: pods.length });
    if (!pods.length) {
      unknown.push(`disk/${ns}/`);
      if (h.sum(`watch-pods:${ns}`, now - 7 * DAY, now) > 0 || open.has(`unready/${ns}`)) findings.push({ key: `unready/${ns}`, signal: 'pod-unready', subject: ns,
        text: `אין אף פוד פעיל ב-namespace ${ns}, שבמעקב לפי האמנה (${rule.why}).` });
    }
    for (const p of pods.filter((x) => x.phase !== 'Running')) unknown.push(`disk/${ns}/${workload(p.pod)}/`);
    for (const p of pods) {
      const cs = cur.containers.filter((c) => c.ns === ns && c.pod === p.pod);
      const ready = cs.filter((c) => c.ready === true).length;
      // A collector before the ready column: a Running pod is not judged by it.
      if (p.phase === 'Running' && cs.length && cs.every((c) => c.ready == null)) continue;
      if (p.phase === 'Running' && ready >= p.containers) continue;
      const waiting = cs.filter((c) => c.ready !== true).map((c) => `${c.container}${c.waiting ? ` (${c.waiting})` : ''}`);
      findings.push({ key: `unready/${ns}/${workload(p.pod)}`, signal: 'pod-unready', subject: `${ns}/${workload(p.pod)}`,
        text: `${ns}/${p.pod} (על ${p.node || 'שום נוד'}) לא Ready: ${p.phase || 'בלי phase'}, ${ready} מתוך ${p.containers} קונטיינרים מוכנים${waiting.length ? `, לא מוכנים: ${waiting.join(', ')}` : ''}. במעקב לפי האמנה (${rule.why}).` });
    }
    for (const c of cur.containers) {
      if (c.ns !== ns || !c.restarts || c.lastFinishedAt == null || now - c.lastFinishedAt > RESTART_WINDOW_MS) continue;
      // A crash loop is the crashloop finding (and oom-loop), told once: not a restart every round.
      if (c.waiting === 'CrashLoopBackOff') continue;
      // A key a restart: one more within the window is a new finding, told again, not hidden in the one already told.
      findings.push({ key: `restart/${ns}/${workload(c.pod)}/${c.container}/${c.restarts}`, signal: 'pod-restart', subject: `${ns}/${workload(c.pod)}`,
        text: `${ns}/${c.pod} (container ${c.container}, על ${c.node || '?'}) עלה מחדש ב-${hhmm(c.lastFinishedAt)} UTC: הסיבה ${c.lastReason || 'לא ידועה'}${c.lastReason === 'OOMKilled' ? `, המגבלה ${c.memLimit || 'לא מוגדרת'}` : ''}, ${c.restarts} restarts מאז שהפוד עלה. במעקב לפי האמנה (${rule.why}).` });
    }
    for (const d of cur.disks ?? []) {
      if (d.ns !== ns || d.percent <= rule.diskPercent) continue;
      const node = cur.pods.find((p) => p.ns === ns && p.pod === d.pod)?.node;
      findings.push({ key: `disk/${ns}/${workload(d.pod)}/${d.mounts[0]}`, signal: 'disk-full', subject: `${ns}/${workload(d.pod)}`,
        text: `הדיסק של ${ns}/${d.pod} ב-${d.mounts.join(', ')} (${d.fs}${node ? `, על ${node}` : ''}) מלא ב-${d.percent}% (הסף ${rule.diskPercent}%), נשארו ${round1(d.availKb / 1024 ** 2)}GB. במעקב לפי האמנה (${rule.why}).` });
    }
  }

  // Postgres, every database of every CNPG primary. A query whose every table is on `side_tables` is off the service path: רותם's only.
  // A query the collector cut may name a table after the cut: never off the path.
  const offPath = (q: string): string | null => {
    if (q.length >= QUERY_CUT) return null;
    const hits = queryTables(q).map((t) => sideTable(side, t));
    if (!hits.length || !hits.every(Boolean)) return null;
    return `מחוץ למסלול השירות לפי האמנה (${[...new Set(hits as string[])].map((k) => `${k}: ${side[k]}`).join('; ')}): לא עולה כתקלה בשירות, גם כשבדיקת שירות נכשלת.`;
  };
  const prevDb = new Map(prev?.pg.map((d) => [`${d.cluster}/${d.db}`, d]) ?? []);
  for (const d of cur.pg) {
    const at = `${d.cluster}/${d.db}`;
    const before = (tables: string[]) => d.maint.flatMap((m) => {
      if (!tables.some((t) => m.table === t || m.table.endsWith(`.${t}`))) return [];
      return ([['analyze', m.analyzeAt], ['vacuum', m.vacuumAt]] as const).filter(([, t]) => t > 0 && t <= now && now - t <= PG_MAINT_WINDOW_MS)
        .map(([what, t]) => `${what} על ${m.table} ב-${hhmm(t)} UTC, ${Math.round((now - t) / 60_000)} דקות לפני`);
    });
    const seen = new Set<string>();
    for (const a of d.active.filter((x) => x.secs >= PG_SLOW_S).sort((x, y) => y.secs - x.secs)) {
      if (seen.has(a.hash)) continue;
      seen.add(a.hash);
      samples.push({ key: `act:${at}/${a.hash}`, value: 1 });
      if (h.sum(`act:${at}/${a.hash}`, dayAgo, now - PG_MAINT_WINDOW_MS) >= PG_CHRONIC_ROUNDS) continue;
      const m = before(queryTables(a.query));
      const off = offPath(a.query);
      findings.push({ key: `pg-slow/${at}/${a.hash}`, signal: 'pg-slow', subject: at, ...(off ? { side: true } : {}),
        text: [`שאילתה ב-${at} רצה ${a.secs} שניות (הסף ${PG_SLOW_S}): ${a.query.slice(0, 160)}${a.query.length > 160 ? '…' : ''}`,
          m.length ? `ממש לפני: ${m.join('; ')}. כנראה התוכנית של השאילתה התחלפה.` : 'לא היה analyze או vacuum על הטבלאות שלה בחצי השעה שלפני.', ...(off ? [off] : [])].join('\n') });
    }
    for (const j of stmtRound(prevDb.get(at), d, h, now)) {
      samples.push({ key: `stmt:${at}/${j.s.id}`, value: j.mean });
      if (j.row) samples.push({ key: `stmt-row:${at}/${j.s.id}`, value: j.row.mean });
      if (!j.jumped) continue;
      const { s, mean, b, calls, row } = j;
      // The text was not read (the second read failed): the finding stands, by its id, with no table to look up.
      const q = s.query || `(הטקסט לא נקרא, queryid ${s.id})`;
      const m = s.query ? before(queryTables(s.query)) : [];
      const off = s.query ? offPath(s.query) : null;
      findings.push({ key: `pg-stmt/${at}/${s.id}`, signal: 'pg-stmt', subject: at, ...(off ? { side: true } : {}), ...(s.query ? {} : { textless: true }),
        // The queryid and the round's window: two versions of a statement can share their first 160 characters (11/12, tinode's messages).
        text: [`הזמן הממוצע של שאילתה ב-${at} קפץ ל-${Math.round(mean)}ms מול ${round1(b.median)}ms ביום האחרון (${calls} קריאות בסבב): ${q.slice(0, 160)}`,
          row ? `לשורה: ${ms(row.mean)}ms מול ${row.b.n >= BASELINE_MIN / 2 ? `${ms(row.b.median)}ms ביום האחרון` : 'אין עדיין בסיס יומי לשורה'} (${row.rows} שורות בסבב, ${round1(row.rows / calls)} לקריאה).` : 'בלי שורות בסבב (או שלא נקראו): נמדד לפי קריאה בלבד.',
          `queryid ${s.id}. נמדד ממוצע הסבב, Δtotal_exec_time/Δcalls${row ? ' ו-Δtotal_exec_time/Δrows' : ''} ב-pg_stat_statements על ה-primary, מ-${new Date(prev!.ts).toISOString().slice(0, 10)} ${hhmm(prev!.ts)} עד ${hhmm(now)} UTC.`,
          m.length ? `ממש לפני: ${m.join('; ')}. כנראה התוכנית של השאילתה התחלפה.` : s.query ? 'לא היה analyze או vacuum על הטבלאות שלה בחצי השעה שלפני.' : 'בלי הטקסט אין טבלאות לבדוק בהן analyze או vacuum.', ...(off ? [off] : [])].join('\n') });
    }
    for (const q of d.queues) {
      const key = `queue-age:${at}/${q.name}`;
      const b = h.stats(key, dayAgo, now);
      samples.push({ key, value: q.ageS });
      const rule = queueRule(queues, q.name);
      if (rule) {
        // Its own threshold, no baseline: the median of a queue that waits on a person is not what normal looks like.
        if (q.ageS < rule.minAgeS) continue;
        findings.push({ key: `queue/${at}/${q.name}`, signal: 'queue-stall', subject: `${at} ${q.name}`,
          text: `התור ${q.name} ב-${at}: ${q.depth > 100_000 ? 'יותר מ-100,000' : q.depth.toLocaleString('en-US')} ממתינים, הישן ביותר בן ${ageText(q.ageS)}, מעבר לסף שלו (${ageText(rule.minAgeS)}: ${rule.why}).` });
        continue;
      }
      if (b.n < BASELINE_MIN || q.ageS < Math.max(QUEUE_MIN_AGE_S, QUEUE_FACTOR * b.median)) continue;
      findings.push({ key: `queue/${at}/${q.name}`, signal: 'queue-stall', subject: `${at} ${q.name}`,
        text: `התור ${q.name} ב-${at} עומד: ${q.depth > 100_000 ? 'יותר מ-100,000' : q.depth.toLocaleString('en-US')} ממתינים, הישן ביותר מ-${hhmm(now - q.ageS * 1000)} UTC (${Math.round(q.ageS / 60)} דקות). בדרך כלל הישן ביותר בן ${Math.round(b.median)} שניות.` });
    }
    // Depth: a queue that fills faster than it drains while its oldest is still young (a flood, not a stop).
    for (const q of d.queues) {
      const key = `queue-depth:${at}/${q.name}`;
      const b = h.stats(key, dayAgo, now);
      samples.push({ key, value: q.depth });
      if (b.n < BASELINE_MIN || q.depth < Math.max(QUEUE_MIN_DEPTH, QUEUE_FACTOR * b.median)) continue;
      if (findings.some((f) => f.key === `queue/${at}/${q.name}`)) continue; // already the stall, with its depth
      findings.push({ key: `queue-depth/${at}/${q.name}`, signal: 'queue-stall', subject: `${at} ${q.name}`,
        text: `התור ${q.name} ב-${at} מתמלא: ${q.depth > 100_000 ? 'יותר מ-100,000' : q.depth.toLocaleString('en-US')} ממתינים, בדרך כלל ${Math.round(b.median)}. הישן ביותר בן ${Math.round(q.ageS)} שניות.` });
    }
  }
  return { findings, samples, unknown };
}

// ---------- the watch ----------

const sshScript = (c: ClusterSpec, script: string, timeoutMs: number, run: SshRun = probeSsh): Promise<string> =>
  run(['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', ...(c.identityFile ? ['-i', c.identityFile] : []), c.ssh, 'bash -s'], script, timeoutMs);
/** CLUSTER_SCRIPT with the charter's watched namespaces in $WATCH (names checked when the charter is read, isNamespace). */
export const clusterScript = (c: ClusterSpec): string => `WATCH='${Object.keys(c.watch ?? {}).filter(isNamespace).join(' ')}'\n${CLUSTER_SCRIPT}`;
export const collectCluster = (c: ClusterSpec, timeoutMs: number, run: SshRun = probeSsh): Promise<string> => sshScript(c, clusterScript(c), timeoutMs, run);

interface FindingRow { cluster: string; key: string; signal: Signal; subject: string; text: string; first_seen: number; last_seen: number; rounds: number; misses: number; alone: number; lead_at: number | null; owner_at: number | null }

/** The service probes of the cluster's project that fail now (probes.ts failingService): the service path as its charter defines it.
 *  The only thing beside a root that brings it to the owner. */
export type FailingService = (cluster: string) => string[];

export class RootWatch {
  private store: Store;
  private mailbox: Mailbox;
  private inbox: Inbox | null;
  /** Whoever leads the monitoring now: set again when org.yaml loads (probes.ts reload). */
  lead: string;
  /** The last snapshot of each cluster, for the deltas (counters, restarts). In memory: after a restart the first round has no deltas. */
  private last = new Map<string, Snapshot>();
  collect: (c: ClusterSpec, timeoutMs: number) => Promise<string> = (c, t) => collectCluster(c, t);
  /** The second read of a round: the text of the statements that jumped, in one CNPG cluster (stmtTextScript). */
  collectText: (c: ClusterSpec, script: string, timeoutMs: number) => Promise<string> = (c, script, t) => sshScript(c, script, t);
  /** Statement texts already read, by `<probe cluster>\t<ns/name>/<db>/<queryid>`: a jump that lasts reads its text once. */
  private texts = new Map<string, string>();
  failingService: FailingService = () => [];

  constructor(store: Store, mailbox: Mailbox, inbox: Inbox | null, lead: string) {
    this.store = store;
    this.mailbox = mailbox;
    this.inbox = inbox;
    this.lead = lead;
  }

  private history(cluster: string): History {
    const db = this.store.db;
    return {
      stats: (key, from, to) => {
        const v = (db.prepare('SELECT value FROM root_samples WHERE cluster = ? AND key = ? AND ts >= ? AND ts < ?').all(cluster, key, from, to) as { value: number }[]).map((r) => r.value);
        return { median: median(v), n: v.length };
      },
      sum: (key, from, to) => (db.prepare('SELECT COALESCE(SUM(value), 0) s FROM root_samples WHERE cluster = ? AND key = ? AND ts >= ? AND ts < ?').get(cluster, key, from, to) as { s: number }).s,
    };
  }

  /** What this round will ask of the past, read one question at a time with a turn of the event loop between two. A round asks some
   *  220 of them, and in one go, from a disk that had none of it cached, they held hq 1.4 seconds. evaluate() is pure, so
   *  a run of it over an empty history says what it asks; what only the answers lead to is read when it is asked, as before. */
  private async readAhead(cluster: string, snap: Snapshot, spec: ClusterSpec): Promise<History> {
    const db = this.history(cluster);
    const asked = new Map<string, () => void>();
    const stats = new Map<string, ReturnType<History['stats']>>();
    const sums = new Map<string, number>();
    const id = (key: string, from: number, to: number) => `${from}\t${to}\t${key}`;
    const open = new Set((this.store.db.prepare('SELECT key FROM root_findings WHERE cluster = ?').pluck().all(cluster) as string[]));
    evaluate(this.last.get(cluster) ?? null, snap, {
      stats: (...q) => { asked.set(`stats\t${id(...q)}`, () => stats.set(id(...q), db.stats(...q))); return { median: 0, n: 0 }; },
      sum: (...q) => { asked.set(`sum\t${id(...q)}`, () => sums.set(id(...q), db.sum(...q))); return 0; },
    }, spec.ignore ?? [], open, spec.queues ?? {}, spec.side ?? {}, spec.watch ?? {});
    for (const read of asked.values()) {
      if (this.store.closed) break;
      read();
      await new Promise((r) => setImmediate(r));
    }
    return { stats: (...q) => stats.get(id(...q)) ?? db.stats(...q), sum: (...q) => sums.get(id(...q)) ?? db.sum(...q) };
  }

  /** One round on one cluster. An ssh failure or garbage is unknown: nothing opens, nothing closes. UNKNOWN_ROUNDS of them in a
   *  row tell רותם once that the cluster's signals are blind (and once when they see again). */
  async round(cluster: string, spec: ClusterSpec, timeoutMs: number, over: () => boolean = () => false): Promise<'ok' | 'unknown'> {
    let text: string | null = null, error = '';
    try { text = await this.collect(spec, timeoutMs); } catch (e) { error = (e as Error).message.slice(0, 300); }
    if (over()) return 'unknown';  // the next round may be on its way already
    const snap = text == null ? null : parseSnapshot(text, this.store.now());
    if (text != null && !snap) error = `פלט לא מובן (אין nodes: kubectl לא ענה?): ${text.trim().slice(0, 120) || '(ריק)'}`;
    const key = `roots.unknown.${cluster}`;
    const streak = Number(this.store.getMeta(key) || '0');
    if (!snap) {
      this.store.emit('roots.unknown', this.lead, { cluster, error });
      this.store.setMeta(key, String(streak + 1));
      if (streak + 1 === UNKNOWN_ROUNDS) this.mailbox.tell({ msg_id: `roots-${cluster}-blind-${this.store.now()}`, from: 'hq', to: this.lead, kind: 'system', priority: 'next',
        body: `אותות השורש של ${cluster} עיוורים: ${UNKNOWN_ROUNDS} סבבים ברצף בלי תשובה (${spec.ssh}). האחרונה: ${error}. מה שפתוח שם לא נסגר ולא נפתח עד שהם חוזרים.` });
      return 'unknown';
    }
    if (streak >= UNKNOWN_ROUNDS) this.mailbox.tell({ msg_id: `roots-${cluster}-sees-${this.store.now()}`, from: 'hq', to: this.lead, kind: 'system', priority: 'next', fyi: true,
      body: `אותות השורש של ${cluster} חזרו לראות, אחרי ${streak} סבבים בלי תשובה.` });
    if (streak) this.store.setMeta(key, '0');
    const h = await this.readAhead(cluster, snap, spec);
    await this.stmtTexts(cluster, spec, snap, timeoutMs, h);
    if (over()) return 'unknown';
    this.observe(cluster, snap, spec.ignore, spec.queues, spec.side, spec.watch, h);
    return 'ok';
  }

  /** Fills the text of the statements that jumped this round: from what was read before, the rest in one more read per CNPG
   *  cluster. Most rounds have none, and read no text at all. A failed read leaves the text empty and is tried again next round:
   *  the finding still opens, for רותם only (`textless`). */
  private async stmtTexts(cluster: string, spec: ClusterSpec, snap: Snapshot, timeoutMs: number, h: History): Promise<void> {
    const prev = this.last.get(cluster);
    const prevDb = new Map(prev?.pg.map((d) => [`${d.cluster}/${d.db}`, d]) ?? []);
    const k = (d: PgDb, id: string) => `${cluster}\t${d.cluster}/${d.db}/${id}`;
    const want = new Map<string, { db: string; id: string }[]>();
    for (const d of snap.pg) for (const j of stmtRound(prevDb.get(`${d.cluster}/${d.db}`), d, h, snap.ts)) {
      if (!j.jumped) continue;
      const t = this.texts.get(k(d, j.s.id));
      if (t != null) { j.s.query = t; continue; }
      if (!want.has(d.cluster)) want.set(d.cluster, []);
      want.get(d.cluster)!.push({ db: d.db, id: j.s.id });
    }
    for (const [c, ws] of want) {
      const script = stmtTextScript(c, ws);
      if (!script) continue;
      let text = '';
      try { text = await this.collectText(spec, script, timeoutMs); } catch (e) { this.store.emit('roots.stmt_text_failed', this.lead, { cluster, pg: c, error: (e as Error).message.slice(0, 300) }); continue; }
      if (!text.split('\n').includes('textdone')) { this.store.emit('roots.stmt_text_failed', this.lead, { cluster, pg: c, error: `no textdone: ${text.trim().slice(0, 200)}` }); continue; }
      const got = new Map<string, string>();
      for (const l of text.split('\n')) {
        const f = l.split('\t');
        if (f[0] === 'text' && f.length >= 4) got.set(`${f[1]}/${f[2]}`, f.slice(3).join('\t'));
      }
      // A statement the read did not return (gone from the view since) is remembered without text, not read again every round.
      for (const w of ws) {
        const d = snap.pg.find((x) => x.cluster === c && x.db === w.db)!;
        const s = d.stmts!.find((x) => x.id === w.id)!;
        s.query = got.get(`${w.db}/${w.id}`) ?? '';
        this.texts.set(k(d, s.id), s.query);
      }
    }
    // Only what is still in the top 100: the cache does not grow past the statements the cluster has.
    const live = new Set(snap.pg.flatMap((d) => (d.stmts ?? []).map((s) => k(d, s.id))));
    for (const key of this.texts.keys()) if (key.startsWith(`${cluster}\t`) && !live.has(key)) this.texts.delete(key);
  }

  /** Evaluate a snapshot and move the findings along: open, last, tell, close. */
  observe(cluster: string, snap: Snapshot, ignore: string[] = [], queues: Record<string, QueueRule> = {}, side: Record<string, string> = {}, watch: Record<string, WatchRule> = {}, h: History = this.history(cluster)): Finding[] {
    const prev = this.last.get(cluster) ?? null;
    const db = this.store.db;
    const rows = new Map((db.prepare('SELECT * FROM root_findings WHERE cluster = ?').all(cluster) as FindingRow[]).map((r) => [r.key, r]));
    const { findings, samples, unknown } = evaluate(prev, snap, h, ignore, new Set(rows.keys()), queues, side, watch);
    // Off the service path this round (side_tables): what is told goes only by rows seen this round, so this round's findings say it.
    const offPath = new Set(findings.filter((f) => f.side).map((f) => f.key));
    // …and a statement whose text was not read this round may be off it: it waits for its text before it goes to the owner.
    const held = new Set([...offPath, ...findings.filter((f) => f.textless).map((f) => f.key)]);
    this.last.set(cluster, snap);
    const now = snap.ts;
    const ins = db.prepare('INSERT INTO root_samples (cluster, key, ts, value) VALUES (?, ?, ?, ?)');
    const closed: FindingRow[] = [];
    db.transaction(() => {
      for (const s of samples) ins.run(cluster, s.key, now, s.value);
      for (const f of findings) {
        const r = rows.get(f.key);
        if (r) db.prepare('UPDATE root_findings SET rounds = rounds + 1, misses = 0, last_seen = ?, text = ?, subject = ?, alone = ? WHERE cluster = ? AND key = ?').run(now, f.text, f.subject, f.alone ? 1 : 0, cluster, f.key);
        else db.prepare('INSERT INTO root_findings (cluster, key, signal, subject, text, first_seen, last_seen, rounds, misses, alone) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?)')
          .run(cluster, f.key, f.signal, f.subject, f.text, now, now, f.alone ? 1 : 0);
      }
      const live = new Set(findings.map((f) => f.key));
      for (const r of rows.values()) {
        if (live.has(r.key) || [...snap.unknown, ...unknown].some((u) => r.key === u || (u.endsWith('/') && r.key.startsWith(u)))) continue;
        if (r.misses + 1 >= CLEAR_ROUNDS) { db.prepare('DELETE FROM root_findings WHERE cluster = ? AND key = ?').run(cluster, r.key); closed.push(r); }
        else db.prepare('UPDATE root_findings SET misses = misses + 1 WHERE cluster = ? AND key = ?').run(cluster, r.key);
      }
    })();
    this.tellLead(cluster, now, offPath);
    this.tellOwner(cluster, now, held);
    this.recovered(cluster, closed, now);
    this.store.emit('roots.round', this.lead, { cluster, findings: findings.map((f) => f.key) });
    return findings;
  }

  private open(cluster: string): FindingRow[] {
    return this.store.db.prepare('SELECT * FROM root_findings WHERE cluster = ? ORDER BY first_seen, key').all(cluster) as FindingRow[];
  }

  /** What lasted SUSTAIN rounds and רותם hasn't heard of: one message for the cluster, `now` when a root is in it. */
  private tellLead(cluster: string, now: number, offPath: Set<string>): void {
    const due = this.open(cluster).filter((r) => r.misses === 0 && !r.lead_at && r.rounds >= SUSTAIN[r.signal]);
    if (!due.length) return;
    // A root off the service path is not urgent: it never goes further.
    const roots = due.filter((r) => ROLE[r.signal] === 'root' && !offPath.has(r.key));
    const others = this.open(cluster).filter((r) => r.misses === 0 && !due.includes(r) && r.lead_at);
    const label = (r: FindingRow) => `${ROLE[r.signal] === 'root' ? (offPath.has(r.key) ? 'שורש מחוץ למסלול השירות' : 'שורש') : ROLE[r.signal] === 'symptom' ? 'סימפטום' : 'מצב'} (${r.signal}), מ-${hhmm(r.first_seen)} UTC, ${r.rounds} סבבים:\n${r.text}`;
    this.mailbox.tell({ msg_id: `roots-${cluster}-${now}`, from: 'hq', to: this.lead, kind: roots.length ? 'probe_anomaly' : 'system',
      ...(roots.length ? { urgency: 'urgent' as const } : {}), priority: roots.length ? 'now' : 'next',
      body: [`אותות שורש בקלאסטר ${cluster}:`, ...due.map(label),
        ...(others.length ? [['עדיין פתוחים מקודם:', ...others.map((r) => `- ${r.signal}: ${r.subject}`)].join('\n')] : []),
        roots.length ? `שורש שנמשך ${OWNER_ROUNDS} סבבים מגיע גם ${pre('ל', this.mailbox.names.owner.name)} רק כשבדיקת שירות של הפרויקט נכשלת לצידו (http, ‏e2e, התראה קריטית); תור עומד או CrashLoop בקלאסטר לא נחשבים פגיעה בשירות. version skew, או נודים עם יותר מ-${API_ALONE_SHARE}% מהבקשות ל-apiserver, מגיעים אליו אחרי ${ROOT_ALONE_MS / 60_000} דקות גם בלי סימפטום. observe-only: לא נעשתה פעולה.` : 'observe-only: לא נעשתה פעולה.'].join('\n\n') });
    const set = this.store.db.prepare('UPDATE root_findings SET lead_at = ? WHERE cluster = ? AND key = ?');
    for (const r of due) set.run(now, cluster, r.key);
    this.store.emit('roots.lead', this.lead, { cluster, keys: due.map((r) => r.key) });
  }

  /** A root that lasted, with a real failure of the service beside it (a service probe of its project failing): one urgent message
   *  to the owner. Nothing in the cluster is that: a stalled queue, a crash loop or another root in the same DB may be anything
   *  (24/11: a report nobody handled beside a cleanup of push_audit, while e2e answered 200). A root off the service path (side_tables)
   *  never. An `alone` root (the cluster's own: skew, an apiserver flood) also without a failure, once it lasted ROOT_ALONE_MS. */
  private tellOwner(cluster: string, now: number, held: Set<string>): void {
    const open = this.open(cluster).filter((r) => r.misses === 0);
    const lasted = open.filter((r) => ROLE[r.signal] === 'root' && !held.has(r.key) && !r.owner_at && r.rounds >= OWNER_ROUNDS && now - r.first_seen >= ROOT_OWNER_MS);
    if (!lasted.length) return;
    const failing = this.failingService(cluster);
    const alone = lasted.filter((r) => r.alone === 1);
    const roots = failing.length ? lasted : alone.some((r) => now - r.first_seen >= ROOT_ALONE_MS) ? alone : [];
    if (!roots.length) return;
    const set = this.store.db.prepare('UPDATE root_findings SET owner_at = ? WHERE cluster = ? AND key = ?');
    // He already has this cluster's incident open: what joined it is one quiet line, not a second alarm.
    if (open.some((r) => r.owner_at)) {
      this.mailbox.tell({ msg_id: `roots-${cluster}-owner-more-${now}`, from: this.lead, to: OWNER, priority: 'next',
        body: [`באותו קלאסטר (${cluster}) נוסף עוד שורש שנמשך:`, ...roots.map((r) => r.text)].join('\n') });
      for (const r of roots) set.run(now, cluster, r.key);
      return;
    }
    const ref = `roots-${cluster}-${roots[0]!.key}-${roots[0]!.first_seen}`;
    const minutes = Math.round((now - roots[0]!.first_seen) / 60_000);
    const body = [`תקלה בשירות, בקלאסטר ${cluster}, כבר ${minutes} דקות:`, ...roots.map((r) => r.text),
      'מה נפגע בשירות:', ...failing.map((k) => `- בדיקת השירות נכשלת: ${k}`),
      ...(failing.length ? [] : [`- אף בדיקת שירות לא נכשלת, אבל זה שורש של הקלאסטר עצמו שנמשך יותר מ-${ROOT_ALONE_MS / 60_000} דקות. כך רצה לולאת ה-PATCH של 26/10 תשעה ימים, וכילתה את ה-CPU credits של המאסטר.`]),
      `${this.mailbox.label(this.lead)} כבר על זה. רק מעקב: לא נעשתה פעולה בשירות.`].join('\n');
    this.mailbox.tell({ msg_id: `${ref}-owner`, from: this.lead, to: OWNER, kind: 'probe_anomaly', urgency: 'urgent', priority: 'now', body });
    this.inbox?.add({ kind: 'incident', urgency: 'urgent', from_identity: this.lead, ref, dedupe_key: ref,
      title: `תקלה בשירות: ${roots.map((r) => `${r.signal} ${r.subject}`).join(', ')}`, body });
    for (const r of roots) set.run(now, cluster, r.key);
    this.store.setMeta(`roots.owner_ref.${cluster}`, ref);
    this.store.emit('roots.owner', this.lead, { cluster, roots: roots.map((r) => r.key), failing });
  }

  private recovered(cluster: string, closed: FindingRow[], now: number): void {
    // A restart is an event that was told; its window ending is not a recovery.
    const told = closed.filter((r) => r.lead_at && r.signal !== 'pod-restart');
    if (told.length) this.mailbox.tell({ msg_id: `roots-${cluster}-recovered-${now}`, from: 'hq', to: this.lead, kind: 'system', priority: 'next', fyi: true,
      body: [`נסגרו בקלאסטר ${cluster} (${CLEAR_ROUNDS} סבבים בלי האות):`, ...told.map((r) => `- ${r.signal}: ${r.subject}, מ-${hhmm(r.first_seen)} עד ${hhmm(r.last_seen)} UTC`)].join('\n') });
    // His incident closes when the last root he was told of is over, with a line for each that closed on the way.
    const ownerClosed = closed.filter((x) => x.owner_at);
    if (!ownerClosed.length) return;
    const doneKey = `roots.owner_closed.${cluster}`;
    const lines = [...(this.store.getMeta(doneKey) || '').split('\n').filter(Boolean),
      ...ownerClosed.map((r) => `- ${r.signal} ${r.subject}, מ-${hhmm(r.first_seen)} עד ${hhmm(r.last_seen)} UTC`)];
    if (this.open(cluster).some((r) => r.owner_at)) { this.store.setMeta(doneKey, lines.join('\n')); return; }
    this.store.setMeta(doneKey, '');
    const key = `roots.owner_ref.${cluster}`;
    const ref = this.store.getMeta(key);
    if (!ref) return;
    this.mailbox.tell({ msg_id: `${ref}-owner-recovered`, from: this.lead, to: OWNER, priority: 'next',
      body: [`חזר לתקין בקלאסטר ${cluster}:`, ...lines].join('\n') });
    this.inbox?.resolveByRef('incident', ref);
    this.store.setMeta(key, '');
  }

  async prune(olderThanMs = 7 * DAY): Promise<void> {
    await this.store.pruneOldest('root_samples', olderThanMs);
  }
}
