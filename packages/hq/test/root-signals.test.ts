import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv, until, wakesFor } from './helpers.ts';
import { parseCharterProbes } from '../src/probes.ts';
import { parseSnapshot, evaluate, workload, queryTables, isSshTarget, clusterScript, CLUSTER_SCRIPT, type History, type Snapshot } from '../src/root-signals.ts';

// The three roots of 26/10/2026 that no alert caught (m-1793030059228-29), replayed from what was measured that day:
// (1) six kubelets 1.34 against apiserver 1.33 on the shared cluster: task-697's per-node PATCH/min and the apiserver's
//     request mix (GET pods 34.2% + PATCH pods/status 34.1%: the loop is 68% of the apiserver's requests; with the six nodes'
//     normal traffic they send 78%), and the per-node rates measured after the fix (task-710).
// (2) botgw.deliveries on lumo-prod: autovacuum 15:32:33 and autoanalyze 15:32:40 (pg_stat_user_tables), oldest pending
//     15:33:01, 18,094 waiting at 15:50 and 26,314 at 15:56:11, Due running ~a minute (tamar, dana), ANALYZE at 15:55:59.
// (3) wabridge-dc5bfb87c-wgpgm on lumo-prod: OOMKilled 7 times on a 256Mi limit, the last at 15:51:07, CrashLoopBackOff (rotem).

const T = (hms: string) => Date.parse(`2026-10-26T${hms}Z`);
const S = (hms: string) => Math.round(T(hms) / 1000);
const MIN = 60_000;

/** Collector output (the format CLUSTER_SCRIPT prints), built from the parts a case needs. */
function out(o: { ts: number; api?: string; nodes?: { name: string; v: string; ip: string; ready?: string; cp?: boolean; req?: number; cpu?: number[]; bench?: number }[];
  pods?: string[]; apiTotal?: number; pg?: Record<string, Record<string, string[]>> }): string {
  const s: string[] = [`@@ now\n${Math.round(o.ts / 1000)}`];
  if (o.api) s.push(`@@ version\n${JSON.stringify({ serverVersion: { major: '1', minor: o.api.split('.')[1], gitVersion: o.api } })}`);
  // A cluster always has a node; with none the round is unknown (kubectl didn't answer).
  const nodes = o.nodes?.length ? o.nodes : [{ name: 'vmi1000003', v: 'v1.34.3+k3s1', ip: '203.0.113.15' }];
  s.push(`@@ nodes\n${nodes.map((n) => `${n.name}\t${n.v}\t${n.ip}${n.ready != null || n.cp != null ? `\t${n.ready ?? ''}` : ''}${n.cp != null
    ? `\t${JSON.stringify({ 'kubernetes.io/hostname': n.name, ...(n.cp ? { 'node-role.kubernetes.io/control-plane': 'true', 'node-role.kubernetes.io/master': 'true' } : {}) })}` : ''}`).join('\n')}`);
  s.push(`@@ pods\n${(o.pods ?? []).join('\n')}`);
  if (o.apiTotal != null) s.push(`@@ apiserver\n${o.apiTotal}`);
  for (const n of o.nodes ?? []) s.push(`@@ node ${n.name}\nrequests ${n.req ?? ''}\n${n.cpu ? `cpu  ${n.cpu.join(' ')}\n` : ''}${n.bench != null ? `bench 1000.00 ${(1000 + n.bench).toFixed(2)}` : ''}`);
  // A case writes a statement as `stmt\t<id>\t<calls>\t<total>\t<query>` in its database, or `stmtr\t<id>\t<calls>\t<total>\t<rows>\t<query>`
  // with its rows (a `stmt` is as from a collector before it read them); the collector prints it once for the cluster, before the
  // databases and without its text. The text is what RootWatch reads for a jump (TEXTS, filled by snap).
  const isStmt = (x: string) => x.startsWith('stmt\t') || x.startsWith('stmtr\t');
  for (const [c, dbs] of Object.entries(o.pg ?? {})) {
    const stmts = Object.entries(dbs).flatMap(([db, l]) => l.filter(isStmt).map((x) => {
      const [kind, id, calls, total, ...rest] = x.split('\t');
      const rows = kind === 'stmtr' ? `\t${rest.shift()}` : '';
      TEXTS.set(`${c}/${db}/${id}`, rest.join('\t'));
      return `stmt\t${db}\t${id}\t${calls}\t${total}${rows}`;
    }));
    s.push(`@@ pg ${c}\n${[...stmts, stmts.length ? 'stmtdone' : 'nopss', ...Object.entries(dbs).map(([db, l]) => `@@@ ${db}\n${l.filter((x) => !isStmt(x)).join('\n')}`)].join('\n')}`);
  }
  return `\n${s.join('\n')}\n`;
}
const TEXTS = new Map<string, string>();
/** The snapshot, with the text of its statements as RootWatch would have read it. */
const snap = (text: string) => {
  const r = parseSnapshot(text, 0)!;
  for (const d of r.pg) for (const x of d.stmts ?? []) x.query = TEXTS.get(`${d.cluster}/${d.db}/${x.id}`) ?? '';
  return r;
};

async function rootEnv(failing: string[] = []) {
  const env = await makeEnv();
  const w = env.hq.probes.roots;
  w.failingService = () => failing;
  /** The service probes failing from now on (failingService). */
  const fail = (keys: string[]) => { failing = keys; };
  const to = (who: string) => env.hq.store.db.prepare('SELECT kind, priority, urgency, body FROM messages WHERE to_identity = ? ORDER BY rowid').all(who) as { kind: string; priority: string; urgency: string; body: string }[];
  const open = () => (env.hq.store.db.prepare('SELECT key, rounds FROM root_findings ORDER BY key').all() as { key: string; rounds: number }[]).map((r) => r.key);
  return { env, w, to, open, fail };
}

// ---------- (1) kubelet 1.34 against apiserver 1.33: the PATCH loop ----------

// The shared cluster on 26/10 (task-697's table): name, kubelet, IP. Requests a minute after the fix (measured 16:07 UTC).
const OLD = [
  ['srv1000002', 'v1.33.6+k3s1', '203.0.113.13', 151], ['vmi1000001', 'v1.33.6+k3s1', '203.0.113.32', 122],
  ['vmi1000002', 'v1.34.4+k3s1', '203.0.113.33', 139], ['vmi1000004', 'v1.33.6+k3s1', '203.0.113.20', 116],
  ['vmi1000005', 'v1.33.6+k3s1', '203.0.113.21', 120], ['vmi1000006', 'v1.33.6+k3s1', '203.0.113.37', 116],
  ['vmi1000007', 'v1.33.6+k3s1', '203.0.113.36', 124], ['vmi1000008', 'v1.33.6+k3s1', '203.0.113.22', 124],
  ['vmi1000009', 'v1.34.3+k3s1', '203.0.113.30', 57], ['vmi1000010', 'v1.34.3+k3s1', '203.0.113.38', 125],
  ['vmi1000011', 'v1.34.3+k3s1', '203.0.113.31', 124], ['vmi1000012', 'v1.34.4+k3s1', '203.0.113.35', 127],
  ['vmi1000013', 'v1.34.4+k3s1', '203.0.113.23', 126], ['vmi1000015', 'v1.33.6+k3s1', '203.0.113.28', 128],
  ['vmi1000016', 'v1.33.6+k3s1', '203.0.113.34', 59], ['vmi1000017', 'v1.33.6+k3s1', '203.0.113.24', 116],
  ['vmi1000018', 'v1.33.6+k3s1', '203.0.113.25', 128], ['vmi1000019', 'v1.33.6+k3s1', '203.0.113.26', 115],
] as const;
// task-697: PATCH pods/status a minute per 1.34 node; each PATCH comes after a GET of the pod (the loop is GET + PATCH).
const PATCH_PER_MIN: Record<string, number> = { vmi1000011: 489, vmi1000013: 462, vmi1000010: 470, vmi1000012: 452, vmi1000002: 411, vmi1000009: 169 };
const API_AFTER_FIX = 2283; // apiserver requests a minute after the fix, WATCH/CONNECT excluded (16:07 UTC)

/** The shared cluster, a round every 5 minutes from 14:00: counters (kubelet requests, apiserver total, the master's /proc/stat) add up.
 *  `loop`: the 1.34 kubelets still loop. `steal`: the master's steal that round (18.1% during the loop, 7.2% after: task-697). */
class OldCluster {
  private m = -5;
  private req = new Map<string, number>();
  private api = 0;
  private cpu = [0, 0, 0, 0, 0, 0, 0, 0];
  next(loop: boolean, steal = loop ? 18.1 : 7.2, fixed = !loop): string {
    this.m += 5;
    const mins = this.m === 0 ? 0 : 5;
    for (const [n, , , base] of OLD) this.req.set(n, (this.req.get(n) ?? 1e6) + mins * (base + (loop ? 2 * (PATCH_PER_MIN[n] ?? 0) : 0)));
    this.api += mins * (API_AFTER_FIX + (loop ? 2 * Object.values(PATCH_PER_MIN).reduce((x, y) => x + y, 0) : 0));
    const ticks = 8 * 100 * 60 * mins; // 8 cores, 100 ticks a second
    this.cpu = this.cpu.map((v, i) => v + Math.round(ticks * ([0.17, 0, 0, 0.83 - steal / 100, 0, 0, 0, steal / 100][i]!)));
    return out({ ts: T('14:00:00') + this.m * MIN, api: 'v1.33.6+k3s1', apiTotal: 5e7 + this.api,
      nodes: OLD.map(([name, v, ip]) => ({ name, v: fixed ? 'v1.33.6+k3s1' : v, ip, req: this.req.get(name), cpu: name === 'srv1000002' ? this.cpu : undefined })) });
  }
}

test('(1) kubelet 1.34 vs apiserver 1.33: the six nodes flood the apiserver; רותם hears of it in the second round, the owner after an hour with no symptom', async () => {
  const { env, w, to, open } = await rootEnv();
  try {
    const c = new OldCluster();
    w.observe('tiki-bot-go/cluster', snap(c.next(true)));
    assert.deepEqual(open(), ['kubelet-skew'], 'first round: no deltas yet, only the versions');
    w.observe('tiki-bot-go/cluster', snap(c.next(true)));
    assert.deepEqual(open(), ['api-source', 'kubelet-skew']);
    assert.equal(to('rotem').length, 1, 'skew lasted two rounds');
    assert.equal(to('rotem')[0]!.priority, 'now');
    assert.match(to('rotem')[0]!.body, /version skew: 6 kubelets מחוץ לטווח הנתמך מול apiserver v1\.33\.6\+k3s1/);
    w.observe('tiki-bot-go/cluster', snap(c.next(true)));
    const m = to('rotem').at(-1)!;
    assert.equal(m.kind, 'probe_anomaly');
    assert.equal(m.priority, 'now');
    assert.match(m.body, /6 נודים מציפים את ה-apiserver: 5604 בקשות לדקה, 78% מכל הבקשות \(7189 לדקה\)\. נוד רגיל שולח 126 לדקה/);
    assert.match(m.body, /vmi1000011: 1102 לדקה, kubelet v1\.34\.3\+k3s1 \(חדש מה-apiserver v1\.33\.6\+k3s1\)/);
    assert.match(m.body, /vmi1000009: 395 לדקה/);
    assert.doesNotMatch(m.body, /vmi1000001:/, 'a 1.33 node is not a source');
    // The master's steal that day was 18.1% (task-697): under the threshold, so no symptom. The loop is the cluster's own root and
    // its sources send more than half the requests: an hour from the first round (14:00) it reaches the owner anyway (rotem).
    for (let i = 0; i < 9; i++) w.observe('tiki-bot-go/cluster', snap(c.next(true))); // 14:15–14:55
    assert.equal(to('owner').length, 0);
    assert.ok(!open().some((k) => k.startsWith('steal/')));
    w.observe('tiki-bot-go/cluster', snap(c.next(true))); // 15:00
    const o = to('owner');
    assert.equal(o.length, 1, 'skew and the flood together, one message');
    assert.equal(o[0]!.urgency, 'urgent');
    assert.match(o[0]!.body, /כבר 60 דקות:\nversion skew: 6 kubelets[\s\S]*6 נודים מציפים את ה-apiserver/);
    assert.match(o[0]!.body, /אף בדיקת שירות לא נכשלת, אבל זה שורש של הקלאסטר עצמו שנמשך יותר מ-60 דקות/);
    w.observe('tiki-bot-go/cluster', snap(c.next(true)));
    assert.equal(to('owner').length, 1, 'once');
    // The fix (15:15–15:26): every kubelet on 1.33.6, the rates back to normal. Two clean rounds close it.
    w.observe('tiki-bot-go/cluster', snap(c.next(false)));
    w.observe('tiki-bot-go/cluster', snap(c.next(false)));
    assert.deepEqual(open(), []);
    assert.match(to('rotem').at(-1)!.body, /נסגרו בקלאסטר tiki-bot-go\/cluster[\s\S]*api-source: 6 נודים/);
    assert.match(to('owner').at(-1)!.body, /חזר לתקין בקלאסטר tiki-bot-go\/cluster:\n- api-source 6 נודים, מ-14:05:00 עד 15:05:00 UTC\n- kubelet-skew 6 נודים, מ-14:00:00/);
    assert.equal(env.hq.inbox.open().filter((i) => i.kind === 'incident').length, 0);
  } finally { await env.cleanup(); }
});

test('(1) a flood with steal over the threshold on the master: the steal is not a failure of the service, so the hour holds', async () => {
  const { env, w, to } = await rootEnv();
  try {
    const c = new OldCluster();
    for (let i = 0; i < 12; i++) w.observe('c', snap(c.next(true, 30))); // 14:00–14:55
    assert.equal(to('owner').length, 0, 'steal is a root of its own, not what the service suffers');
    w.observe('c', snap(c.next(true, 30))); // 15:00
    assert.equal(to('owner').length, 1);
    assert.match(to('owner')[0]!.body, /אף בדיקת שירות לא נכשלת, אבל זה שורש של הקלאסטר עצמו/);
  } finally { await env.cleanup(); }
});

test('(1) a flood of under half the requests and no skew stays with רותם', async () => {
  const { env, w, to } = await rootEnv();
  try {
    const none: History = { stats: () => ({ median: 0, n: 0 }), sum: () => 0 };
    const c = new OldCluster();
    const a = snap(c.next(true)), b = snap(c.next(true));
    b.apiTotal = a.apiTotal! + 5 * 20_000; // 5604 of 20,000 a minute: 28%
    const f = evaluate(a, b, none).findings.find((x) => x.signal === 'api-source')!;
    assert.match(f.text, /28% מכל הבקשות/);
    assert.equal(f.alone, false);
    void w; void to;
  } finally { await env.cleanup(); }
});

// tiki-bot-go, 07–09/11: srv1000002 is the master (control-plane, metrics-server, fleet-agent, lumo-bot-user-worker-controller).
// It sends ~133 a minute normally (09/11) and burst to 1,144 (07/11 22:48, 33% of 3,487) and 597 (08/11 20:37, 17% of 3,595) with
// the apiserver ok and every worker running. The workers sent ~133–170 a minute.
const TIKI_WORKERS = ['vmi1000001', 'vmi1000002', 'vmi1000004', 'vmi1000005', 'vmi1000006', 'vmi1000007', 'vmi1000008', 'vmi1000009', 'vmi1000010'];
function tikiRound(master: number, worker = 150, flooding: Record<string, number> = {}, apiPerMin = 3500): [Snapshot, Snapshot] {
  const at = (m: number) => snap(out({ ts: T('20:30:00') + m * MIN, api: 'v1.33.6+k3s1', apiTotal: 1e8 + m * apiPerMin, nodes: [
    { name: 'srv1000002', v: 'v1.33.6+k3s1', ip: '203.0.113.13', ready: 'True', cp: true, req: 1e6 + m * master },
    ...TIKI_WORKERS.map((name, i) => ({ name, v: 'v1.33.6+k3s1', ip: `10.0.0.${i + 2}`, ready: 'True', cp: false, req: 1e6 + m * (flooding[name] ?? worker) }))] }));
  return [at(0), at(5)];
}
const apiSource = (r: [Snapshot, Snapshot], h: History) => evaluate(r[0], r[1], h).findings.find((f) => f.signal === 'api-source');

test('api-source: the master is measured against its own median; its bursts of 07/11 and 08/11 are not a flood', () => {
  const none: History = { stats: () => ({ median: 0, n: 0 }), sum: () => 0 };
  const usual: History = { stats: (k) => k === 'api:srv1000002' ? { median: 133, n: 864 } : { median: 0, n: 0 }, sum: () => 0 };
  const r = tikiRound(1144);
  assert.equal(r[1].nodes[0]!.controlPlane, true);
  assert.equal(r[1].nodes[1]!.controlPlane, false);
  for (const h of [none, usual]) {
    assert.equal(apiSource(tikiRound(1144, 133), h), undefined, '07/11: 1,144 a minute, 33%');
    assert.equal(apiSource(tikiRound(597, 170), h), undefined, '08/11: 597 a minute, 17%');
  }
  // Its rate is sampled each round (the baseline of the rounds to come); a worker's is not.
  const keys = evaluate(r[0], r[1], none).samples.map((s) => s.key);
  assert.ok(keys.includes('api:srv1000002'));
  assert.ok(!keys.some((k) => k.startsWith('api:vmi')));
  assert.equal(evaluate(r[0], r[1], none).samples.find((s) => s.key === 'api:srv1000002')!.value, 1144);
});

test('api-source: a master that jumps to API_CP_FACTOR × its own median floods; with no baseline yet, the fixed floor', () => {
  const usual: History = { stats: (k) => k === 'api:srv1000002' ? { median: 133, n: 864 } : { median: 0, n: 0 }, sum: () => 0 };
  const f = apiSource(tikiRound(3000, 150, {}, 5000), usual)!;
  assert.ok(f);
  assert.match(f.text, /1 נודים מציפים את ה-apiserver: 3000 בקשות לדקה, 60% מכל הבקשות/);
  assert.match(f.text, /- srv1000002: 3000 לדקה, kubelet v1\.33\.6\+k3s1, control-plane: בדרך כלל 133 לדקה/);
  assert.match(f.text, /נוד רגיל שולח 150 לדקה/, 'the usual node is a worker');
  assert.equal(f.alone, true, 'over half the requests: the 50% rule holds for the master too');
  // Its own median is what counts: 1,600 is a flood for a master that sends 133, not for one that sends 400.
  assert.ok(apiSource(tikiRound(1600), usual));
  assert.equal(apiSource(tikiRound(1600), { stats: () => ({ median: 400, n: 864 }), sum: () => 0 }), undefined);
  // An hour of history is not a baseline yet: only the floor, API_CP_MIN_PER_MIN.
  const thin: History = { stats: () => ({ median: 133, n: 5 }), sum: () => 0 };
  assert.equal(apiSource(tikiRound(1400), thin), undefined);
  assert.match(apiSource(tikiRound(1600), thin)!.text, /control-plane: עוד אין לו בסיס, הסף 1500 לדקה/);
});

test('api-source: a worker is measured against the other workers as before, and the master does not lift their median', () => {
  const none: History = { stats: () => ({ median: 0, n: 0 }), sum: () => 0 };
  const f = apiSource(tikiRound(1144, 140, { vmi1000008: 900 }), none)!;
  assert.match(f.text, /1 נודים מציפים את ה-apiserver: 900 בקשות לדקה/);
  assert.match(f.text, /- vmi1000008: 900 לדקה, kubelet v1\.33\.6\+k3s1$/m);
  assert.doesNotMatch(f.text, /srv1000002/);
  assert.equal(apiSource(tikiRound(133, 140, { vmi1000008: 400 }), none), undefined, 'under 3× the usual worker');
});

test('api-source: where every node is control-plane (lumo: three k3s servers that run the workloads), they are compared to each other', () => {
  const none: History = { stats: () => ({ median: 0, n: 0 }), sum: () => 0 };
  const at = (m: number) => snap(out({ ts: T('20:30:00') + m * MIN, api: 'v1.33.6+k3s1', apiTotal: 1e8 + m * 3000, nodes: [900, 150, 150].map((r, i) =>
    ({ name: `vmi${i + 1}`, v: 'v1.33.6+k3s1', ip: `10.0.1.${i + 1}`, ready: 'True', cp: true, req: 1e6 + m * r })) }));
  const r = evaluate(at(0), at(5), none);
  const f = r.findings.find((x) => x.signal === 'api-source')!;
  assert.match(f.text, /1 נודים מציפים את ה-apiserver: 900 בקשות לדקה, 30% מכל הבקשות \(3000 לדקה\)\. נוד רגיל שולח 150 לדקה/);
  assert.match(f.text, /- vmi1: 900 לדקה, kubelet v1\.33\.6\+k3s1$/m);
  assert.ok(!r.samples.some((s) => s.key.startsWith('api:')));
});

test('(1) the same loop with an http probe failing beside it reaches the owner at 10 minutes, once; what joins is one quiet line; recovery closes his item', async () => {
  const { env, w, to } = await rootEnv(['tiki-bot-go/entry-health']);
  try {
    const c = new OldCluster();
    for (let i = 0; i < 2; i++) w.observe('c', snap(c.next(true)));
    assert.equal(to('owner').length, 0, 'two rounds are not yet three');
    w.observe('c', snap(c.next(true))); // 14:10: the skew lasted 3 rounds, 10 minutes
    const o = to('owner');
    assert.equal(o.length, 1);
    assert.equal(o[0]!.kind, 'probe_anomaly');
    assert.equal(o[0]!.urgency, 'urgent');
    assert.match(o[0]!.body, /תקלה בשירות, בקלאסטר c, כבר 10 דקות:\nversion skew: 6 kubelets/);
    assert.match(o[0]!.body, /מה נפגע בשירות:\n- בדיקת השירות נכשלת: tiki-bot-go\/entry-health/);
    assert.equal(env.hq.inbox.open().filter((i) => i.kind === 'incident').length, 1);
    w.observe('c', snap(c.next(true))); // 14:15: the flood lasted too
    assert.equal(to('owner').length, 2);
    assert.equal(to('owner')[1]!.priority, 'next');
    assert.match(to('owner')[1]!.body, /באותו קלאסטר \(c\) נוסף עוד שורש שנמשך:\n6 נודים מציפים את ה-apiserver/);
    w.observe('c', snap(c.next(true)));
    assert.equal(to('owner').length, 2, 'nothing more');
    assert.equal(env.hq.inbox.open().filter((i) => i.kind === 'incident').length, 1);
    w.observe('c', snap(c.next(false)));
    w.observe('c', snap(c.next(false)));
    assert.match(to('owner').at(-1)!.body, /חזר לתקין בקלאסטר c:\n- api-source[\s\S]*- kubelet-skew/);
    assert.equal(env.hq.inbox.open().filter((i) => i.kind === 'incident').length, 0);
  } finally { await env.cleanup(); }
});

test('Ready: each node\'s condition is a ready:<node> sample, 1 or 0; a collector without the column records none', () => {
  const s1 = snap(out({ ts: 600_000, nodes: [{ name: 'vmi1', v: 'v1.33.6+k3s1', ip: '10.0.0.1', ready: 'True' }, { name: 'vmi2', v: 'v1.33.6+k3s1', ip: '10.0.0.2', ready: 'Unknown' }, { name: 'vmi3', v: 'v1.33.6+k3s1', ip: '10.0.0.3' }] }));
  assert.deepEqual(s1.nodes.map((n) => n.ready), [true, false, null]);
  const { samples } = evaluate(null, s1, { stats: () => ({ median: 0, n: 0 }), sum: () => 0 });
  assert.deepEqual(samples.filter((x) => x.key.startsWith('ready:')), [{ key: 'ready:vmi1', value: 1 }, { key: 'ready:vmi2', value: 0 }]);
});

test('steal: the master at 50.5% (its average on 21/10) is a root after three rounds; 23.7% (the max of 22–26/10) is not', async () => {
  const { env, w, to, open } = await rootEnv();
  try {
    const c = new OldCluster();
    for (let i = 0; i < 3; i++) w.observe('c', snap(c.next(false, 23.7)));
    assert.deepEqual(open(), []);
    for (let i = 0; i < 3; i++) w.observe('c', snap(c.next(false, 50.5)));
    assert.deepEqual(open(), ['steal/srv1000002']);
    assert.match(to('rotem').at(-1)!.body, /steal ב-srv1000002 \(203\.0\.113\.13\): 50\.5% מה-CPU בסבב האחרון \(הסף 25%\)/);
  } finally { await env.cleanup(); }
});

// ---------- (2) autoanalyze flips the plan of botgw's Due, botgw.deliveries stops ----------

// The Due query as botgw sends it (botgw/store/postgres.go), the first 200 characters, as pg_stat_activity shows them.
const DUE = 'WITH RECURSIVE b AS ( SELECT min(bot) AS bot FROM botgw.deliveries WHERE NOT failed AND delivered_at IS NULL UNION ALL SELECT (SELECT min(bot) FROM botgw.deliveries WHERE NOT failed AND delivered_at IS NULL AND bot > b.bot) FROM b WH';
const Q = 'botgw.deliveries (delivered_at IS NULL)';
/** lumo-prod/lumo-db, db tinode, at `hms`. maint: the times pg_stat_user_tables showed that day. */
function lumoDb(at: string | number, o: { depth: number; oldest?: string; due?: number; analyze?: string }) {
  const ts = typeof at === 'number' ? at : T(at);
  return out({ ts, nodes: [], pg: { 'lumo-prod/lumo-db': { tinode: [
    ...(o.due != null ? [`act\t${'a'.repeat(32)}\t${o.due}\t${DUE}`] : []),
    ...(ts >= T('15:32:40') ? [`maint\tbotgw.deliveries\t${S(o.analyze ?? '15:32:40')}\t${S('15:32:33')}`] : []),
    `queue\t${Q}\t${o.depth}\t${o.oldest ? Math.round((ts - T(o.oldest)) / 1000) : 2}`,
    `queue\tpublic.reports (handledat IS NULL)\t0\t0`,
  ] } } });
}

test('(2) autoanalyze then a Due running a minute is a root, the stalled queue beside it for רותם: רותם at 15:40, the owner only once e2e fails, closed after the ANALYZE', async () => {
  const { env, w, to, open, fail } = await rootEnv();
  try {
    // A normal hour before: the queue near 0, the oldest ~2 seconds (tamar: "ביום רגיל התור קרוב ל-0", 2s from creation).
    for (let i = 0; i <= 12; i++) w.observe('lumo/cluster', snap(lumoDb(T('14:30:00') + i * 5 * MIN, { depth: 3 })));
    assert.deepEqual(open(), []);
    // 15:35–15:50: Due runs ~a minute each call; the oldest stays 15:33:01; depth grows (18,094 at 15:50, measured).
    w.observe('lumo/cluster', snap(lumoDb('15:35:00', { depth: 2100, oldest: '15:33:01', due: 52 })));
    // The oldest is 2 minutes old, not yet a stall; but 2,100 waiting against ~3 is the queue filling: a symptom already.
    assert.deepEqual(open(), [`pg-slow/lumo-prod/lumo-db/tinode/${'a'.repeat(32)}`, `queue-depth/lumo-prod/lumo-db/tinode/${Q}`]);
    w.observe('lumo/cluster', snap(lumoDb('15:40:00', { depth: 7400, oldest: '15:33:01', due: 47 })));
    const r = to('rotem').at(-1)!;
    assert.equal(r.priority, 'now');
    assert.match(r.body, /שאילתה ב-lumo-prod\/lumo-db\/tinode רצה 47 שניות \(הסף 10\): WITH RECURSIVE b AS/);
    assert.match(r.body, /ממש לפני: analyze על botgw\.deliveries ב-15:32:40 UTC, 7 דקות לפני; vacuum על botgw\.deliveries ב-15:32:33 UTC, 7 דקות לפני\. כנראה התוכנית של השאילתה התחלפה/);
    w.observe('lumo/cluster', snap(lumoDb('15:45:00', { depth: 12700, oldest: '15:33:01', due: 58 })));
    assert.ok(open().includes(`queue/lumo-prod/lumo-db/tinode/${Q}`));
    assert.equal(to('owner').length, 0, 'root three rounds, 10 minutes, but a stalled queue in the cluster is not a failure of the service');
    // 15:47 the messages are late enough for the end-to-end probe to fail (it was caught at 15:47 that day).
    fail(['lumo/e2e']);
    w.observe('lumo/cluster', snap(lumoDb('15:50:00', { depth: 18094, oldest: '15:33:01', due: 55 })));
    const o = to('owner');
    assert.equal(o.length, 1, 'the root, with the service failing beside it');
    assert.match(o[0]!.body, /תקלה בשירות, בקלאסטר lumo\/cluster, כבר 15 דקות:\nשאילתה ב-lumo-prod\/lumo-db\/tinode רצה 55 שניות/);
    assert.match(o[0]!.body, /מה נפגע בשירות:\n- בדיקת השירות נכשלת: lumo\/e2e/);
    assert.doesNotMatch(o[0]!.body, /התור botgw\.deliveries/, 'the queue is רותם\'s evidence, not what he is told failed');
    w.observe('lumo/cluster', snap(lumoDb('15:55:00', { depth: 25100, oldest: '15:33:01', due: 49 })));
    assert.equal(to('owner').length, 1);
    // 15:55:59 ANALYZE (GO): 15:59:26 the queue is 0, no long Due (tamar).
    w.observe('lumo/cluster', snap(lumoDb('16:00:00', { depth: 0, analyze: '15:55:59' })));
    w.observe('lumo/cluster', snap(lumoDb('16:05:00', { depth: 0, analyze: '15:55:59' })));
    assert.deepEqual(open(), []);
    assert.match(to('owner').at(-1)!.body, /חזר לתקין בקלאסטר lumo\/cluster:\n- pg-slow lumo-prod\/lumo-db\/tinode/);
    assert.match(to('rotem').at(-1)!.body, /queue-stall: lumo-prod\/lumo-db\/tinode botgw\.deliveries/);
  } finally { await env.cleanup(); }
});

test('queues: a queue whose oldest is always old (reports nobody handles) is its own baseline, never a stall; no baseline yet, no alert', () => {
  const h = (median: number, n: number): History => ({ stats: () => ({ median, n }), sum: () => 0 });
  const s = snap(out({ ts: T('16:00:00'), pg: { 'lumo-prod/lumo-db': { tinode: ['queue\tpublic.reports (handledat IS NULL)\t3\t887953'] } } }));
  assert.equal(evaluate(null, s, h(880_000, 288)).findings.length, 0);
  assert.equal(evaluate(null, s, h(0, 5)).findings.length, 0, 'an hour of samples is needed first');
  assert.equal(evaluate(null, s, h(2, 288)).findings[0]!.signal, 'queue-stall');
});

test('queues: a queue with its own threshold in the charter alerts only past it, with no baseline; one without behaves as before', () => {
  const h = (median: number, n: number): History => ({ stats: () => ({ median, n }), sum: () => 0 });
  const rules = { 'public.reports': { minAgeS: 172_800, why: 'דיווח מחכה למפעיל אנושי' } };
  const at = (ageS: number, q = 'public.reports (handledat IS NULL)') => snap(out({ ts: T('16:00:00'), pg: { 'p/db': { app: [`queue\t${q}\t3\t${ageS}`] } } }));
  // Under its threshold: nothing, even though the median would have called it a stall (and even with no baseline at all).
  assert.equal(evaluate(null, at(172_000), h(2, 288), [], new Set(), rules).findings.length, 0);
  assert.equal(evaluate(null, at(172_000), h(0, 0), [], new Set(), rules).findings.length, 0);
  // Over it: a stall, from the first round, saying the threshold and why.
  for (const b of [h(2, 288), h(0, 0)]) {
    const f = evaluate(null, at(200_000), b, [], new Set(), rules).findings;
    assert.deepEqual(f.map((x) => x.key), ['queue/p/db/app/public.reports (handledat IS NULL)']);
    assert.match(f[0]!.text, /2\.3 ימים, מעבר לסף שלו \(2 ימים: דיווח מחכה למפעיל אנושי\)/);
  }
  // Matched by the full name too; still sampled, so the history stays whole.
  assert.equal(evaluate(null, at(1_000), h(2, 288), [], new Set(), { 'public.reports (handledat IS NULL)': rules['public.reports'] }).findings.length, 0);
  assert.deepEqual(evaluate(null, at(1_000), h(2, 288), [], new Set(), rules).samples.map((x) => x.key), ['queue-age:p/db/app/public.reports (handledat IS NULL)', 'queue-depth:p/db/app/public.reports (handledat IS NULL)']);
  // Another queue in the same db, with no rule: as today (5× the median, at least 10 minutes, a baseline first).
  const other = 'app.jobs (done_at IS NULL)';
  assert.equal(evaluate(null, at(1_000, other), h(2, 288), [], new Set(), rules).findings[0]!.key, `queue/p/db/app/${other}`);
  assert.equal(evaluate(null, at(500, other), h(2, 288), [], new Set(), rules).findings.length, 0);
  assert.equal(evaluate(null, at(1_000, other), h(2, 5), [], new Set(), rules).findings.length, 0);
});

test('charter: `queues` on a cluster probe needs a min_age and a written why for every queue, or the probe is unsupported', () => {
  const md = (q: string) => `# lumo\n\n\`\`\`yaml\nprobes:\n  - {id: cluster, cluster: root@203.0.113.15, queues: ${q}}\n\`\`\`\n`;
  const [ok] = parseCharterProbes('lumo', md('{public.reports: {min_age: 2d, why: "waits on a person"}}'));
  assert.equal(ok!.kind, 'cluster');
  assert.deepEqual(ok!.cluster!.queues, { 'public.reports': { minAgeS: 172_800, why: 'waits on a person' } });
  for (const bad of ['{public.reports: {min_age: 2d}}', '{public.reports: {min_age: 2d, why: " "}}', '{public.reports: {min_age: soon, why: x}}', '{public.reports: {min_age: 300ms, why: x}}', '[public.reports]']) {
    const [p] = parseCharterProbes('lumo', md(bad));
    assert.equal(p!.kind, 'unsupported', bad);
    assert.match(p!.reason!, /^queues: /, bad);
  }
  assert.equal(parseCharterProbes('lumo', md('{}'))[0]!.cluster!.queues, undefined);
});

test('pg: a query that is slow every day (a report) is not a root; pg_stat_statements: a mean 5× its median after an analyze is', () => {
  const s = snap(out({ ts: T('16:00:00'), pg: { 'p/db': { app: [`act\th1\t40\tSELECT count(*) FROM public.messages`] } } }));
  const chronic: History = { stats: () => ({ median: 0, n: 0 }), sum: (k) => k.startsWith('act:') ? 20 : 0 };
  assert.equal(evaluate(null, s, chronic).findings.length, 0);
  const fresh: History = { stats: () => ({ median: 0, n: 0 }), sum: () => 0 };
  assert.equal(evaluate(null, s, fresh).findings[0]!.signal, 'pg-slow');
  // No cluster of ours has pg_stat_statements loaded (26/10): this part is ready for when it is.
  const st = (ts: number, calls: number, total: number) => snap(out({ ts, pg: { 'p/db': { app: [
    `maint\tbotgw.deliveries\t${S('15:32:40')}\t0`, `stmt\t-412\t${calls}\t${total}\tSELECT * FROM botgw.deliveries WHERE bot = $1`] } } }));
  const base: History = { stats: () => ({ median: 4, n: 288 }), sum: () => 0 };
  const jump = evaluate(st(T('15:35:00'), 1000, 4000), st(T('15:40:00'), 1100, 4000 + 100 * 900), base);
  assert.equal(jump.findings[0]!.signal, 'pg-stmt');
  assert.match(jump.findings[0]!.text, /קפץ ל-900ms מול 4ms ביום האחרון \(100 קריאות בסבב\)/);
  assert.match(jump.findings[0]!.text, /analyze על botgw\.deliveries ב-15:32:40 UTC, 7 דקות לפני/);
  // Which statement and over what: two versions of a statement can share the first 160 characters (11/12, tinode's messages).
  assert.match(jump.findings[0]!.text, /queryid -412\. נמדד ממוצע הסבב, Δtotal_exec_time\/Δcalls ב-pg_stat_statements על ה-primary, מ-\d{4}-\d{2}-\d{2} 15:35:00 עד 15:40:00 UTC\./);
  assert.equal(evaluate(st(T('15:35:00'), 1000, 4000), st(T('15:40:00'), 1100, 4000 + 100 * 6), base).findings.length, 0);
  // 11/12: 13 calls of a rare statement, some reading cold pages, are not a mean to wake anyone on (PG_STMT_MIN_CALLS 30).
  assert.equal(evaluate(st(T('15:35:00'), 1000, 4000), st(T('15:40:00'), 1013, 4000 + 13 * 900), base).findings.length, 0);
  assert.equal(evaluate(st(T('15:35:00'), 1000, 4000), st(T('15:40:00'), 1030, 4000 + 30 * 900), base).findings[0]!.signal, 'pg-stmt');
});

test('19/12: pg-stmt by the time a row: dellog serving more rows a call is not a jump, the same rows 10× slower a row is (task 3404)', () => {
  // tinode's dellog, 23:20–23:30Z: sync pages to phones catching up after a quiet day. 237 calls at 217ms against 20.4ms the day
  // before, at the same ~0.25ms a row (task 3402): ~868 rows a call this round, ~82 a call on a normal day.
  const DELLOG = 'SELECT topic, deletedfor, delid, low, hi FROM dellog WHERE topic = $1 AND delid > $2 ORDER BY delid LIMIT $3';
  const st = (ts: number, calls: number, total: number, rows: number) => snap(out({ ts, pg: { 'lumo-prod/lumo-db': { tinode: [
    `stmtr\t-332459158390232745\t${calls}\t${total}\t${rows}\t${DELLOG}`] } } }));
  const day: History = { stats: (k) => k.startsWith('stmt-row:') ? { median: 0.25, n: 288 } : { median: 20.4, n: 288 }, sum: () => 0 };
  const from = st(T('23:20:00'), 50_000, 1_000_000, 4_000_000);
  const rows = Math.round(237 * 217 / 0.25);
  const sync = evaluate(from, st(T('23:30:00'), 50_237, 1_000_000 + 237 * 217, 4_000_000 + rows), day);
  assert.equal(sync.findings.length, 0, '217ms a call, 0.25ms a row: more rows, not slower');
  assert.ok(sync.samples.some((x) => x.key === 'stmt-row:lumo-prod/lumo-db/tinode/-332459158390232745' && Math.abs(x.value - 0.25) < 0.001));
  assert.ok(sync.samples.some((x) => x.key === 'stmt:lumo-prod/lumo-db/tinode/-332459158390232745' && Math.round(x.value) === 217));
  // The same rows, 10× slower a row: a slower plan. Both measures are in the message.
  const slow = evaluate(from, st(T('23:30:00'), 50_237, 1_000_000 + rows * 2.5, 4_000_000 + rows), day);
  assert.equal(slow.findings[0]!.signal, 'pg-stmt');
  assert.match(slow.findings[0]!.text, /קפץ ל-2170ms מול 20\.4ms ביום האחרון \(237 קריאות בסבב\)/);
  assert.match(slow.findings[0]!.text, new RegExp(`לשורה: 2\\.5ms מול 0\\.25ms ביום האחרון \\(${rows} שורות בסבב, 868 לקריאה\\)`));
  assert.match(slow.findings[0]!.text, /Δtotal_exec_time\/Δcalls ו-Δtotal_exec_time\/Δrows ב-pg_stat_statements/);
  // A normal day's rows a call, 10× slower a row: 204ms a call, over the floor of 200, and a jump both ways.
  assert.equal(evaluate(from, st(T('23:30:00'), 50_237, 1_000_000 + 237 * 204, 4_000_000 + 237 * 81.6), day).findings[0]!.signal, 'pg-stmt');
  // Fewer rows at the same time a call: a row costs more, a call does not; not a jump.
  assert.equal(evaluate(from, st(T('23:30:00'), 50_237, 1_000_000 + 237 * 20, 4_000_000 + 237), day).findings.length, 0);
  // No rows this round (a DELETE that matched nothing, a lock): judged a call alone, as before.
  const none = evaluate(from, st(T('23:30:00'), 50_237, 1_000_000 + 237 * 217, 4_000_000), day);
  assert.equal(none.findings[0]!.signal, 'pg-stmt');
  assert.match(none.findings[0]!.text, /בלי שורות בסבב \(או שלא נקראו\): נמדד לפי קריאה בלבד/);
  assert.ok(!none.samples.some((x) => x.key.startsWith('stmt-row:')));
  // No day of `stmt-row:` yet (right after the deploy, or a DELETE that rarely matches rows): judged a call alone, as before.
  const fresh: History = { stats: (k) => k.startsWith('stmt-row:') ? { median: 0, n: 2 } : { median: 20.4, n: 288 }, sum: () => 0 };
  const thin = evaluate(from, st(T('23:30:00'), 50_237, 1_000_000 + rows * 2.5, 4_000_000 + rows), fresh);
  assert.equal(thin.findings[0]!.signal, 'pg-stmt');
  assert.match(thin.findings[0]!.text, /לשורה: 2\.5ms מול אין עדיין בסיס יומי לשורה/);
  // The collector's line carries the rows; without them (an older collector) a round is judged a call alone.
  const parsed = parseSnapshot('\n@@ nodes\nn1\tv1\t10.0.0.1\n@@ pg lumo-prod/lumo-db\nstmt\ttinode\t-1\t10\t40\t900\nstmt\ttinode\t-2\t10\t40\nstmtdone\n@@@ tinode\n', 0)!;
  assert.deepEqual(parsed.pg[0]!.stmts!.map((x) => x.rows), [900, null]);
});

// ---------- (3) wabridge killed on memory in a loop ----------

const wabridge = (restarts: number, last: string, waiting = 'CrashLoopBackOff') =>
  `lumo-prod\twabridge-dc5bfb87c-wgpgm\tvmi1000003\tReplicaSet\t2026-10-25T12:02:00Z\tRunning\twabridge,${restarts},${restarts ? `${waiting},OOMKilled,2026-10-26T${last}Z` : ',,'};\twabridge=256Mi;`;
// Real rows from the collector that day (task-710, 16:05 UTC): tinode-0's one restart at the fence, and the shared cluster's chronic loops.
const TINODE = 'lumo-prod\tlumo-tinode-0\tvmi1000003\tStatefulSet\t2026-10-26T15:00:21Z\tRunning\ttinode,1,,Error,2026-10-26T15:40:39Z;\ttinode=2Gi;';
const NOISE = [
  'default\twhatsapp-ai-5c4577cd5-4z96d\tvmi1000012\tReplicaSet\t2026-10-18T17:01:51Z\tRunning\twhatsapp-ai,2214,CrashLoopBackOff,Error,2026-10-26T16:03:28Z;\twhatsapp-ai=512Mi;',
  'default\tlegacy-restarter-74d5cc5956-258tp\tvmi1000002\tReplicaSet\t2026-10-19T12:32:47Z\tRunning\tcontainer-0,2005,CrashLoopBackOff,Error,2026-10-26T15:59:52Z;\tcontainer-0=;',
];

test('(3) wabridge OOMKilled in a loop on 256Mi: a root with its CrashLoop beside it; רותם at 15:50, the owner once a critical alert fires; the chronic loops and tinode stay quiet', async () => {
  const { env, w, to, open, fail } = await rootEnv();
  try {
    const at = (hms: string, rows: string[]) => w.observe('lumo/cluster', snap(out({ ts: T(hms), pods: [TINODE, ...NOISE, ...rows] })));
    at('15:40:00', [wabridge(0, '')]);
    assert.deepEqual(open(), [], 'tinode restarted once on the fence; the chronic loops are noise');
    at('15:45:00', [wabridge(4, '15:44:31')]);
    assert.deepEqual(open(), ['crash/lumo-prod/wabridge/wabridge', 'oom/lumo-prod/wabridge/wabridge']);
    at('15:50:00', [wabridge(6, '15:48:12')]);
    const r = to('rotem').at(-1)!;
    assert.equal(r.priority, 'now');
    assert.match(r.body, /lumo-prod\/wabridge-dc5bfb87c-wgpgm \(container wabridge, על vmi1000003\) נהרג על זיכרון בלולאה: OOMKilled, 6 restarts, 6 מהם ב-30 הדקות האחרונות, המגבלה 256Mi, ההריגה האחרונה ב-15:48:12 UTC/);
    assert.match(r.body, /סימפטום \(crashloop\)/);
    at('15:55:00', [wabridge(7, '15:51:07')]);
    assert.equal(to('owner').length, 0, 'its own CrashLoop is not a failure of the service');
    // The cluster's Alertmanager has a critical alert open in production (messages not delivered): the service fails.
    fail(['lumo/alertmanager: MessageNotDelivered']);
    at('15:57:00', [wabridge(7, '15:51:07')]);
    const o = to('owner');
    assert.equal(o.length, 1);
    assert.match(o[0]!.body, /כבר 12 דקות:\nlumo-prod\/wabridge-dc5bfb87c-wgpgm[\s\S]*המגבלה 256Mi, ההריגה האחרונה ב-15:51:07 UTC/);
    assert.match(o[0]!.body, /מה נפגע בשירות:\n- בדיקת השירות נכשלת: lumo\/alertmanager: MessageNotDelivered/);
    assert.doesNotMatch(o[0]!.body, /whatsapp-ai|legacy|tinode/);
    // 15:53:39 the new pod with 1Gi (GO): a new pod name, the same workload, no restarts.
    const fixed = 'lumo-prod\twabridge-9bb5dbf7d-jq7j2\tvmi1000003\tReplicaSet\t2026-10-26T15:53:39Z\tRunning\twabridge,0,,,;\twabridge=1Gi;';
    at('16:00:00', [fixed]);
    at('16:05:00', [fixed]);
    assert.deepEqual(open(), []);
    assert.match(to('owner').at(-1)!.body, /חזר לתקין בקלאסטר lumo\/cluster:\n- oom-loop lumo-prod\/wabridge/);
  } finally { await env.cleanup(); }
});

test('OOM/CrashLoop: `ignore` in the charter silences a workload or a namespace; one OOM is not a loop', () => {
  const none: History = { stats: () => ({ median: 0, n: 0 }), sum: () => 0 };
  const s = snap(out({ ts: T('15:50:00'), pods: [wabridge(6, '15:48:12')] }));
  assert.equal(evaluate(null, s, none).findings.length, 2);
  assert.equal(evaluate(null, s, none, ['lumo-prod/wabridge']).findings.length, 0);
  assert.equal(evaluate(null, s, none, ['lumo-prod']).findings.length, 0);
  const once = snap(out({ ts: T('15:50:00'), pods: [wabridge(1, '15:48:12', '')] }));
  assert.equal(evaluate(null, once, none).findings.length, 0);
});

// ---------- the rest ----------

test('the real collector output of 26/10 (lumo cluster, 16:05 UTC) parses: nodes, CPU, the loop, every pod, queues; nothing wrong in it', () => {
  const s = parseSnapshot(readFileSync(join(import.meta.dirname, 'fixtures', 'root-signals', 'lumo-26-10.txt'), 'utf8'), 0)!;
  assert.equal(s.apiserver, 'v1.34.3+k3s1');
  assert.deepEqual(s.nodes.map((n) => [n.name, n.kubelet, n.ip]), [['vmi1000003', 'v1.34.3+k3s1', '203.0.113.15'], ['vmi1000014', 'v1.34.3+k3s1', '203.0.113.29'], ['vmi1000020', 'v1.34.3+k3s1', '203.0.113.27']]);
  assert.equal(s.nodes[0]!.requests, 533496);
  assert.equal(s.nodes[0]!.cpu!.length, 10);
  assert.equal(s.nodes[0]!.benchS, 2.37);
  assert.ok(s.containers.some((c) => c.pod === 'lumo-tinode-0' && c.lastReason === 'Error' && c.restarts === 1 && c.memLimit === '2Gi'));
  assert.deepEqual(s.pg.map((d) => `${d.cluster}/${d.db}`), ['lumo-prod/lumo-db/app', 'lumo-prod/lumo-db/tinode', 'lumobot/lumobot-db/lumobot']);
  assert.deepEqual(s.pg[1]!.queues.map((q) => q.name), [Q, 'public.reports (handledat IS NULL)']);
  assert.ok(s.pg[1]!.maint.some((m) => m.table === 'botgw.deliveries'));
  assert.equal(evaluate(null, s, { stats: () => ({ median: 0, n: 0 }), sum: () => 0 }).findings.length, 0);
  assert.equal(parseSnapshot('Permission denied (publickey)', 0), null, 'not collector output: unknown');
});

test('skew: kubelet newer than the apiserver, or more than 3 minors older; helpers', () => {
  const none: History = { stats: () => ({ median: 0, n: 0 }), sum: () => 0 };
  const s = (v: string) => evaluate(null, snap(out({ ts: 0, api: 'v1.33.6+k3s1', nodes: [{ name: 'n', v, ip: '1' }] })), none).findings.map((f) => f.signal);
  assert.deepEqual(s('v1.34.3+k3s1'), ['kubelet-skew']);
  assert.deepEqual(s('v1.30.1+k3s1'), [], '3 older is supported');
  assert.deepEqual(s('v1.29.1+k3s1'), ['kubelet-skew']);
  assert.equal(workload('wabridge-dc5bfb87c-wgpgm'), 'wabridge');
  assert.equal(workload('node-exporter-qxjps'), 'node-exporter');
  assert.equal(workload('lumo-tinode-0'), 'lumo-tinode-0');
  assert.deepEqual(queryTables(DUE), ['botgw.deliveries']);
  assert.ok(isSshTarget('root@203.0.113.13'));
  assert.ok(!isSshTarget('-oProxyCommand=x'));
  assert.ok(!/\b(delete|drop|insert|update|alter|create|truncate|apply|patch|scale|cordon|drain)\b/i.test(CLUSTER_SCRIPT.replace(/default_transaction_read_only|pg_stat_user_tables|last_autovacuum|autovacuum|lastState|last_vacuum|last_autoanalyze|last_analyze|rest_client_requests_total/g, '')),
    'the collector only reads');
});

/** /proc/stat counters for a node whose round had `steal`% steal and `busy`% busy (the rest idle), 1,000 ticks a round. */
class NodeCpu {
  private cpu = [0, 0, 0, 0, 0, 0, 0, 0];
  next(steal: number, busy: number): number[] {
    const user = busy - steal;
    this.cpu = this.cpu.map((v, i) => v + Math.round(10 * ([user, 0, 0, 100 - busy, 0, 0, 0, steal][i]!)));
    return this.cpu;
  }
}

test('a node getting less CPU: the shell loop at more than twice its median with steal over 3% in the round, three rounds', async () => {
  const { env, w, open, to } = await rootEnv();
  try {
    const c = new NodeCpu();
    const at = (m: number, bench: number, steal = 0, busy = 20) =>
      w.observe('c', snap(out({ ts: T('10:00:00') + m * MIN, nodes: [{ name: 'vmi1', v: 'v1.33.6', ip: '10.0.0.1', bench, cpu: c.next(steal, busy) }] })));
    for (let i = 0; i < 12; i++) at(i * 5, 0.3);
    at(60, 0.5, 10, 40);
    assert.deepEqual(open(), []);
    for (const m of [65, 70, 75]) at(m, 0.9, 12, 60);
    assert.deepEqual(open(), ['cpu/vmi1']);
    assert.match(to('rotem').at(-1)!.body, /vmi1 \(10\.0\.0\.1\) מקבלת כ-33% מה-CPU שהיא מקבלת בדרך כלל: לולאה קבועה רצה 0\.9s מול חציון של 0\.3s ב-24 השעות האחרונות, steal 12% בסבב, עסוק 60%/);
    for (const m of [80, 85, 90]) w.observe('c', snap(out({ ts: T('10:00:00') + m * MIN, nodes: [{ name: 'vmi1', v: 'v1.33.6', ip: '10.0.0.1', bench: 0.9 }] })));
    assert.deepEqual(open(), ['cpu/vmi1'], 'a round with no steal reading is unknown: it closes nothing');
  } finally { await env.cleanup(); }
});

test('a slow shell loop with steal at or under 3%, or no steal reading, is not a finding (vmi1000014 27/10: 35% busy, 0% steal, a DB move)', async () => {
  const { env, w, open } = await rootEnv();
  try {
    const c = new NodeCpu();
    const at = (m: number, bench: number, steal: number, busy: number, cpu = true) =>
      w.observe('c', snap(out({ ts: T('10:00:00') + m * MIN, nodes: [{ name: 'vmi1', v: 'v1.33.6', ip: '10.0.0.1', bench, cpu: cpu ? c.next(steal, busy) : undefined }] })));
    for (let i = 0; i < 12; i++) at(i * 5, 0.3, 0, 10);
    for (const m of [60, 65, 70, 75]) at(m, 0.9, 0, 35);
    assert.deepEqual(open(), []);
    for (const m of [80, 85, 90, 95]) at(m, 0.9, 3, 35);
    assert.deepEqual(open(), [], 'steal at the threshold is not over it');
    for (const m of [100, 105, 110, 115]) at(m, 0.9, 0, 0, false);
    assert.deepEqual(open(), [], 'no steal reading, no finding');
  } finally { await env.cleanup(); }
});

test('charter: a `cluster:` probe runs a round over ssh every 5m by default; an ssh failure is unknown and changes nothing', async () => {
  const md = '# lumo\n\n```yaml\nprobes:\n  - {id: cluster, cluster: root@203.0.113.15, identity: ~/.ssh/lumo-cluster_ed25519, ignore: [default/whatsapp-ai]}\n  - {id: bad, cluster: "-oProxyCommand=x"}\n```\n';
  const [p, bad] = parseCharterProbes('lumo', md);
  assert.equal(p!.kind, 'cluster');
  assert.equal(p!.everyMs, 300_000);
  assert.equal(p!.timeoutMs, 180_000);
  assert.deepEqual(p!.cluster!.ignore, ['default/whatsapp-ai']);
  assert.match(p!.cluster!.identityFile!, /\/\.ssh\/lumo-cluster_ed25519$/);
  assert.equal(bad!.kind, 'unsupported');
  const env = await makeEnv({ projects: { lumo: md } });
  try {
    const { hq } = env;
    const calls: string[] = [];
    let fail = false;
    hq.probes.roots.collect = async (c) => { calls.push(c.ssh); if (fail) throw new Error('ssh exit 255'); return out({ ts: hq.store.now(), pods: [wabridge(6, '15:48:12')] }); };
    await hq.probes.tick();
    await until(() => (hq.store.db.prepare('SELECT COUNT(*) n FROM root_findings').get() as { n: number }).n === 2);
    assert.deepEqual(calls, ['root@203.0.113.15']);
    await hq.probes.tick();
    assert.equal(calls.length, 1, 'not due again within 5 minutes');
    fail = true;
    env.clock.advance(5 * MIN);
    await hq.probes.tick();
    await until(() => (hq.store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'roots.unknown'`).get() as { n: number }).n === 1);
    const rows = hq.store.db.prepare('SELECT rounds, misses FROM root_findings').all() as { rounds: number; misses: number }[];
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ rounds: 1, misses: 0 }, { rounds: 1, misses: 0 }], 'unknown: nothing moved');
  } finally { await env.cleanup(); }
});

// ---------- the review of #325 ----------

test('blind rounds close nothing: the apiserver down (no nodes), the primary not answering, pods failing; three in a row tell רותם once', async () => {
  const { env, w, to, open } = await rootEnv();
  try {
    const at = (hms: string, o: { depth: number; oldest?: string; due?: number }) => w.observe('lumo/cluster', snap(lumoDb(hms, o)));
    for (let i = 0; i <= 12; i++) w.observe('lumo/cluster', snap(lumoDb(T('14:30:00') + i * 5 * MIN, { depth: 3 })));
    at('15:35:00', { depth: 2100, oldest: '15:33:01', due: 52 });
    at('15:40:00', { depth: 7400, oldest: '15:33:01', due: 47 });
    at('15:45:00', { depth: 12700, oldest: '15:33:01', due: 58 });
    const before = open();
    assert.ok(before.includes(`queue/lumo-prod/lumo-db/tinode/${Q}`) && before.some((k) => k.startsWith('pg-slow/')));
    // The primary didn't answer `kubectl exec` (60s): the pg section is `!failed`. Twice: nothing closes.
    const failed = out({ ts: T('15:50:00'), pods: [TINODE] }).replace(/$/, '\n@@ pg lumo-prod/lumo-db\n!failed\n');
    w.observe('lumo/cluster', snap(failed));
    w.observe('lumo/cluster', snap(failed.replace(`${S('15:50:00')}`, `${S('15:55:00')}`)));
    assert.deepEqual(open(), before);
    assert.ok(!to('owner').some((m) => /חזר לתקין/.test(m.body)));
    // The apiserver down: no nodes. parseSnapshot says unknown, and round() counts it.
    assert.equal(parseSnapshot('\n@@ now\n1\n@@ version\n\n@@ nodes\n\n@@ pods\n!failed\n@@ apiserver\n\n', 0), null);
    w.collect = async () => '\n@@ now\n1\n@@ version\n\n@@ nodes\n\n@@ pods\n!failed\n@@ apiserver\n\n';
    for (let i = 0; i < 4; i++) assert.equal(await w.round('lumo/cluster', { ssh: 'root@203.0.113.15', identityFile: null, ignore: [] }, 1000), 'unknown');
    assert.deepEqual(open(), before);
    const blind = to('rotem').filter((m) => /עיוורים/.test(m.body));
    assert.equal(blind.length, 1, 'once, at the third');
    assert.match(blind[0]!.body, /אותות השורש של lumo\/cluster עיוורים: 3 סבבים ברצף בלי תשובה \(root@203\.0\.113\.15\)/);
    w.collect = async () => lumoDb('16:10:00', { depth: 0 });
    await w.round('lumo/cluster', { ssh: 'root@203.0.113.15', identityFile: null, ignore: [] }, 1000);
    assert.ok(to('rotem').some((m) => /חזרו לראות, אחרי 4 סבבים/.test(m.body)));
    assert.deepEqual(wakesFor(env.hq, '%-sees-%'), { waits: 1, wakes: 0 });
  } finally { await env.cleanup(); }
});

test('a new OOM loop in an old pod stays a loop past 20 restarts; one that was looping when first seen is the noise; -dev is not production', async () => {
  const { env, w, open } = await rootEnv();
  try {
    const row = (restarts: number, last: string) => `lumo-prod\twabridge-dc5bfb87c-wgpgm\tvmi1000003\tReplicaSet\t2026-10-25T12:02:00Z\tRunning\twabridge,${restarts},CrashLoopBackOff,OOMKilled,2026-10-26T${last}Z;\twabridge=256Mi;`;
    const dev = 'lumo-dev\tlumo-tinode-0\tvmi1000003\tStatefulSet\t2026-10-26T15:30:00Z\tRunning\ttinode,5,CrashLoopBackOff,Error,2026-10-26T15:58:00Z;\ttinode=1Gi;';
    w.observe('c', snap(out({ ts: T('16:00:00'), pods: [row(4, '15:59:00'), dev] })));
    assert.deepEqual(open(), ['crash/lumo-prod/wabridge/wabridge', 'oom/lumo-prod/wabridge/wabridge']);
    w.observe('c', snap(out({ ts: T('17:20:00'), pods: [row(19, '17:19:00'), dev] })));
    w.observe('c', snap(out({ ts: T('17:25:00'), pods: [row(20, '17:24:00'), dev] })));
    w.observe('c', snap(out({ ts: T('17:30:00'), pods: [row(21, '17:29:00'), dev] })));
    assert.deepEqual(open(), ['crash/lumo-prod/wabridge/wabridge', 'oom/lumo-prod/wabridge/wabridge'], 'still open: not noise');
  } finally { await env.cleanup(); }
});

test('the owner\'s "back to normal" names every root of his incident, also one that closed before the last', async () => {
  const { env, w, to } = await rootEnv(['tiki-bot-go/entry-health']);
  try {
    const c = new OldCluster();
    for (let i = 0; i < 4; i++) w.observe('c', snap(c.next(true))); // skew 14:10, the flood joins 14:15
    assert.equal(to('owner').length, 2);
    // The flood stops (kubelets still 1.34): the flood closes first, the skew stays.
    w.observe('c', snap(c.next(false, 7.2, false)));
    w.observe('c', snap(c.next(false, 7.2, false)));
    assert.ok(!to('owner').some((m) => /חזר לתקין/.test(m.body)), 'the skew is still open');
    w.observe('c', snap(c.next(false, 7.2, true)));
    w.observe('c', snap(c.next(false, 7.2, true)));
    const done = to('owner').at(-1)!.body;
    assert.match(done, /חזר לתקין בקלאסטר c:\n- api-source 6 נודים[\s\S]*\n- kubelet-skew 6 נודים/);
    assert.deepEqual(wakesFor(env.hq, '%-recovered-%'), { waits: 2, wakes: 0 });
  } finally { await env.cleanup(); }
});

test('queue depth: a queue filling to 5× its usual depth, over 2,000, with a young oldest is a symptom too', () => {
  const h: History = { stats: (k) => k.startsWith('queue-depth:') ? { median: 40, n: 288 } : { median: 2, n: 288 }, sum: () => 0 };
  const at = (depth: number) => evaluate(null, snap(out({ ts: T('16:00:00'), pg: { 'p/db': { app: [`queue\t${Q}\t${depth}\t3`] } } })), h).findings;
  assert.deepEqual(at(1500).map((f) => f.key), []);
  const f = at(26314);
  assert.deepEqual(f.map((x) => x.key), [`queue-depth/p/db/app/${Q}`]);
  assert.match(f[0]!.text, /מתמלא: 26,314 ממתינים, בדרך כלל 40/);
});

test('CLUSTER_SCRIPT: psql connects as ops_ro only where the role is there with pg_monitor and the socket lets it in', () => {
  const pg = CLUSTER_SCRIPT.slice(CLUSTER_SCRIPT.indexOf("PG=$(cat <<'PGEOF'\n") + 18, CLUSTER_SCRIPT.indexOf('\nPGEOF\n'));
  const dir = mkdtempSync(join(tmpdir(), 'pg-user-'));
  try {
    // A psql that logs who it connected as, says whether ops_ro is a pg_monitor member ($MON), lets ops_ro in or not ($PEER), and has one database.
    writeFileSync(join(dir, 'psql'), `#!/bin/sh
u=; prev=; for a in "$@"; do [ "$prev" = -U ] && u=$a; prev=$a; done
echo "$u" >> "$LOG"
case "$*" in *pg_has_role*) echo "$MON" ;; *'select 1'*) [ "$u" != ops_ro ] || [ "$PEER" = ok ] || exit 2 ;; *datname*) [ "$u" != ops_ro ] || [ "$PEER" = ok ] || exit 2; echo db1 ;; esac
cat >/dev/null
`);
    chmodSync(join(dir, 'psql'), 0o755);
    const users = (mon: string, peer: string) => {
      const log = join(dir, `log-${mon}-${peer}`);
      execFileSync('bash', ['-c', pg], { env: { PATH: `${dir}:${process.env.PATH}`, LOG: log, MON: mon, PEER: peer } });
      return readFileSync(log, 'utf8').trim().split('\n');
    };
    // postgres asks, ops_ro is tried, then pg_stat_statements once from postgres, the list of databases, and db1.
    assert.deepEqual(users('t', 'ok'), ['postgres', 'ops_ro', 'ops_ro', 'ops_ro', 'ops_ro'], 'asked as postgres, tried, then every query as ops_ro');
    assert.deepEqual(users('f', 'ok'), ['postgres', 'postgres', 'postgres', 'postgres'], 'no pg_monitor (or no role): never tries ops_ro, so no failed login');
    assert.deepEqual(users('t', 'no'), ['postgres', 'ops_ro', 'postgres', 'postgres', 'postgres'], 'the socket refuses ops_ro (no pg_ident line): postgres');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLUSTER_SCRIPT: pg_stat_statements is read once a round, from postgres and without its text, however many databases (08/12: 1.7s a round on tinode)', () => {
  const pg = CLUSTER_SCRIPT.slice(CLUSTER_SCRIPT.indexOf("PG=$(cat <<'PGEOF'\n") + 18, CLUSTER_SCRIPT.indexOf('\nPGEOF\n'));
  const dir = mkdtempSync(join(tmpdir(), 'pg-pss-'));
  try {
    // A psql with three databases that logs the database of every statement it is given that reads pg_stat_statements.
    writeFileSync(join(dir, 'psql'), `#!/bin/sh
d=; prev=; for a in "$@"; do [ "$prev" = -d ] && d=$a; prev=$a; done
case "$*" in *pg_has_role*) echo f ;; *datname*) printf 'app\\nwaverify\\ntinode\\n' ;; esac
in=$(cat)
case "$in" in *pg_stat_statements*) echo "$d" >> "$LOG"; printf '%s\\n' "$in" >> "$LOG.sql" ;; esac
`);
    chmodSync(join(dir, 'psql'), 0o755);
    const log = join(dir, 'log');
    execFileSync('bash', ['-c', pg], { env: { PATH: `${dir}:${process.env.PATH}`, LOG: log } });
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['postgres'], 'one read for the cluster, none per database');
    const sql = readFileSync(`${log}.sql`, 'utf8');
    assert.match(sql, /from pg_stat_statements\(false\)/);
    assert.match(sql, /partition by dbid order by total_exec_time desc\) n[\s\S]*s\.n <= 100/, 'the top 100 of every database');
    assert.doesNotMatch(sql, /\bquery\b/, 'no text');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a round reads statement text only for a jump, once while it lasts; a failed read still opens the finding', async () => {
  const { env, w, open, to } = await rootEnv();
  try {
    const spec = { ssh: 'root@203.0.113.15', identityFile: null, ignore: [] };
    const reads: string[] = [];
    w.collectText = async (_c, script) => {
      reads.push(script);
      return `text\ttinode\t-77\t${PUSH_AUDIT}\ntext\ttinode\t999\tnot asked for\ntextdone\n`;
    };
    let calls = 1000, total = 4000, m = 0;
    const round = async (ms: number) => {
      calls += 100; total += 100 * ms;
      const ts = Date.parse('2026-11-24T10:40:00Z') + m++ * 5 * MIN;
      w.collect = async () => out({ ts, pg: { 'lumo-prod/lumo-db': { app: [`stmt\t5\t${calls}\t${4 * calls}\tSELECT 1`], tinode: [`stmt\t-77\t${calls}\t${total}\t${PUSH_AUDIT}`] } } });
      assert.equal(await w.round('lumo/cluster', spec, 1000), 'ok');
    };
    for (let i = 0; i < 12; i++) await round(4);
    assert.equal(reads.length, 0, 'no jump, no text read');
    // The past is read before the round is judged, a turn of the loop between two questions: none is left for observe().
    const db = env.hq.store.db, prepare = db.prepare.bind(db), observe = w.observe.bind(w);
    let past = 0, inObserve = 0;
    db.prepare = ((sql: string) => { if (/FROM root_samples/.test(sql)) past++; return prepare(sql); }) as typeof db.prepare;
    w.observe = (...a) => { const before = past; try { return observe(...a); } finally { inObserve += past - before; } };
    try { await round(4); } finally { db.prepare = prepare as typeof db.prepare; w.observe = observe; }
    assert.ok(past > 0);
    assert.equal(inObserve, 0);
    for (let i = 0; i < 4; i++) await round(900);
    assert.equal(reads.length, 1, 'read once, then from what was read');
    assert.match(reads[0]!, /-n lumo-prod get clusters\.postgresql\.cnpg\.io lumo-db /);
    assert.match(reads[0]!, /in \(\('tinode', -77::bigint\)\)/, 'only the statement that jumped');
    assert.doesNotMatch(reads[0]!, /'app'/);
    assert.deepEqual(open(), ['pg-stmt/lumo-prod/lumo-db/tinode/-77']);
    assert.ok(to('rotem').some((m) => /שורש \(pg-stmt\)[\s\S]*DELETE FROM push_audit/.test(m.body)));
  } finally { await env.cleanup(); }
  {
    const { env, w, open } = await rootEnv();
    try {
      w.collectText = async () => { throw new Error('ssh exit 255'); };
      let calls = 1000, total = 4000;
      for (let i = 0; i < 16; i++) {
        calls += 100; total += 100 * (i < 12 ? 4 : 900);
        const ts = Date.parse('2026-11-24T10:40:00Z') + i * 5 * MIN;
        w.collect = async () => out({ ts, pg: { 'lumo-prod/lumo-db': { tinode: [`stmt\t-77\t${calls}\t${total}\tx`] } } });
        await w.round('lumo/cluster', { ssh: 'root@203.0.113.15', identityFile: null, ignore: [] }, 1000);
      }
      assert.deepEqual(open(), ['pg-stmt/lumo-prod/lumo-db/tinode/-77']);
      const text = (env.hq.store.db.prepare('SELECT text FROM root_findings').get() as { text: string }).text;
      assert.match(text, /\(הטקסט לא נקרא, queryid -77\)/);
    } finally { await env.cleanup(); }
  }
});

test('a jump whose text was not read stays with רותם, even beside a failing service: it may be on side_tables; once read, it goes by its text', async () => {
  const side = { 'public.push_audit': 'ניקוי של טבלת diagnostics' };
  const spec = { ssh: 'root@203.0.113.15', identityFile: null, ignore: [], side };
  /** 20 rounds, the mean 4ms then 900ms from the 13th; `read(n)` answers the n-th text read. */
  const run = async (query: string, read: (n: number) => string) => {
    const r = await rootEnv(['lumo/e2e']);
    let n = 0, calls = 1000, total = 4000;
    r.w.collectText = async () => read(n++);
    for (let i = 0; i < 20; i++) {
      calls += 100; total += 100 * (i < 12 ? 4 : 900);
      const ts = Date.parse('2026-11-24T10:40:00Z') + i * 5 * MIN;
      r.w.collect = async () => out({ ts, pg: { 'lumo-prod/lumo-db': { tinode: [`stmt\t-77\t${calls}\t${total}\tx`] } } });
      await r.w.round('lumo/cluster', spec, 1000);
    }
    const failed = (r.env.hq.store.db.prepare(`SELECT count(*) n FROM events WHERE type = 'roots.stmt_text_failed'`).get() as { n: number }).n;
    return { ...r, reads: n, failed, query };
  };
  // psql failed on the server (statement_timeout under load, exit 0 without ON_ERROR_STOP before): no `textdone`, nothing cached.
  {
    const { env, to, open, reads, failed } = await run(PUSH_AUDIT, () => '');
    try {
      assert.deepEqual(open(), ['pg-stmt/lumo-prod/lumo-db/tinode/-77']);
      assert.equal(to('owner').length, 0, 'without its text nobody knows it is off the service path');
      assert.equal(reads, 8, 'tried again every round');
      assert.equal(failed, 8);
    } finally { await env.cleanup(); }
  }
  // Read on the third try: on side_tables, still nothing to the owner; on the message path, the owner, with its text.
  {
    const { env, to, reads } = await run(PUSH_AUDIT, (n) => n < 2 ? '' : `text\ttinode\t-77\t${PUSH_AUDIT}\ntextdone\n`);
    try {
      assert.equal(reads, 3);
      assert.equal(to('owner').length, 0);
      // רותם heard of it while it had no text yet (two rounds); the finding now says where it is.
      assert.ok(to('rotem').some((m) => /\(pg-stmt\)[\s\S]*הטקסט לא נקרא, queryid -77/.test(m.body)));
      assert.match((env.hq.store.db.prepare('SELECT text FROM root_findings').get() as { text: string }).text, /DELETE FROM push_audit[\s\S]*מחוץ למסלול השירות לפי האמנה/);
    } finally { await env.cleanup(); }
  }
  {
    const q = 'UPDATE messages SET seq = $1 WHERE topic = $2';
    const { env, to } = await run(q, (n) => n < 2 ? '' : `text\ttinode\t-77\t${q}\ntextdone\n`);
    try {
      const o = to('owner');
      assert.equal(o.length, 1);
      assert.match(o[0]!.body, /UPDATE messages SET seq/);
    } finally { await env.cleanup(); }
  }
});

test('pg_stat_statements read failed (no stmtdone, no nopss): pg-stmt is unknown in the cluster, an open jump is not closed', () => {
  const body = (head: string) => `\n@@ now\n1\n@@ nodes\nn1\tv1.33.6\t10.0.0.1\n@@ pg lumo-prod/lumo-db\n${head}@@@ app\n@@@ tinode\n`;
  assert.ok(parseSnapshot(body(''), 0)!.unknown.includes('pg-stmt/lumo-prod/lumo-db/'));
  assert.ok(!parseSnapshot(body('nopss\n'), 0)!.unknown.includes('pg-stmt/lumo-prod/lumo-db/'));
  const ok = parseSnapshot(body('stmt\ttinode\t-77\t10\t40\nstmtdone\n'), 0)!;
  assert.ok(!ok.unknown.includes('pg-stmt/lumo-prod/lumo-db/'));
  assert.deepEqual(ok.pg.map((d) => d.stmts?.length ?? null), [null, 1]);
});

// ---------- 24/11/2026: a root beside something that is not the service failing ----------
// lumo-db/tinode from 11:36Z: the mean of `DELETE FROM push_audit …` (cleaning a diagnostics table) jumped, and after three rounds
// hq brought it to the owner as an incident (inbox 1929) with a "symptom": a report waiting since 18/11 on public.reports, past its
// own two days. The same DB, unrelated to the query, and e2e answered 200 (dana-14:mwun93tw-01c43f34ad). lumo-d02: production is
// messages getting through.

const PUSH_AUDIT = `DELETE FROM push_audit WHERE created_at < now() - interval '7 days'`;
const REPORTS = 'public.reports (handledat IS NULL)';
const REPORTS_RULE = { 'public.reports': { minAgeS: 172_800, why: 'דיווח מחכה למפעיל אנושי' } };
/** lumo-db/tinode a round every 5 minutes from 10:40Z on 24/11: the cleanup at ~4ms a call, ~900ms from 11:36 (`from`), the report waiting since 18/11. */
class LumoDb {
  private m = 0;
  private calls = 1000;
  private total = 4000;
  private query: string;
  private from: number;
  constructor(query = PUSH_AUDIT, from = Date.parse('2026-11-24T11:36:00Z')) { this.query = query; this.from = from; }
  next(): Snapshot {
    const ts = Date.parse('2026-11-24T10:40:00Z') + this.m * 5 * MIN;
    this.m++;
    this.calls += 100;
    this.total += 100 * (ts >= this.from ? 900 : 4);
    return snap(out({ ts, pg: { 'lumo/lumo-db': { tinode: [
      `stmt\t-77\t${this.calls}\t${this.total}\t${this.query}`,
      `queue\t${REPORTS}\t1\t${Math.round((ts - Date.parse('2026-11-18T09:12:00Z')) / 1000)}`] } } }));
  }
}

test('24/11: pg-stmt on push_audit, a report past its two days in the same DB, e2e fine: רותם hears of both, the owner of nothing', async () => {
  const { env, w, to, open } = await rootEnv();
  try {
    const db = new LumoDb();
    for (let i = 0; i < 20; i++) w.observe('lumo/cluster', db.next(), [], REPORTS_RULE); // 10:40–12:15
    assert.deepEqual(open(), ['pg-stmt/lumo/lumo-db/tinode/-77', `queue/lumo/lumo-db/tinode/${REPORTS}`], 'both open, both seen');
    assert.ok(to('rotem').some((m) => /שורש \(pg-stmt\)[\s\S]*DELETE FROM push_audit/.test(m.body)));
    assert.ok(to('rotem').some((m) => /סימפטום \(queue-stall\)[\s\S]*public\.reports/.test(m.body)));
    assert.equal(to('owner').length, 0, 'a stalled queue in the same DB is not a failure of the service');
    assert.equal(env.hq.inbox.open().filter((i) => i.kind === 'incident').length, 0);
  } finally { await env.cleanup(); }
});

test('side_tables: a query only on tables off the service path stays with רותם, not urgent, even with e2e failing; a query on the path does not', async () => {
  const side = { 'public.push_audit': 'ניקוי של טבלת diagnostics, לא במסלול ההודעה' };
  {
    const { env, w, to, open } = await rootEnv(['lumo/e2e']);
    try {
      const db = new LumoDb();
      for (let i = 0; i < 20; i++) w.observe('lumo/cluster', db.next(), [], REPORTS_RULE, side);
      assert.ok(open().includes('pg-stmt/lumo/lumo-db/tinode/-77'));
      const r = to('rotem').find((m) => /push_audit/.test(m.body))!;
      assert.match(r.body, /שורש מחוץ למסלול השירות \(pg-stmt\)/);
      assert.match(r.body, /מחוץ למסלול השירות לפי האמנה \(public\.push_audit: ניקוי של טבלת diagnostics, לא במסלול ההודעה\)/);
      assert.equal(r.priority, 'next', 'a root that goes no further is not urgent');
      assert.equal(to('owner').length, 0);
      assert.equal(env.hq.inbox.open().filter((i) => i.kind === 'incident').length, 0);
    } finally { await env.cleanup(); }
  }
  {
    // The same jump on the message path itself, while e2e fails: the owner, with what fails.
    const { env, w, to } = await rootEnv(['lumo/e2e']);
    try {
      const db = new LumoDb('UPDATE messages SET seq = $1 WHERE topic = $2');
      for (let i = 0; i < 20; i++) w.observe('lumo/cluster', db.next(), [], REPORTS_RULE, side);
      const o = to('owner');
      assert.equal(o.length, 1);
      assert.match(o[0]!.body, /תקלה בשירות, בקלאסטר lumo\/cluster[\s\S]*UPDATE messages SET seq[\s\S]*מה נפגע בשירות:\n- בדיקת השירות נכשלת: lumo\/e2e/);
      assert.doesNotMatch(o[0]!.body, /public\.reports/, 'the report is not what failed');
    } finally { await env.cleanup(); }
  }
  // A query with one table on the list and one off it is on the path; bare and qualified names match each other.
  const none: History = { stats: () => ({ median: 4, n: 288 }), sum: () => 0 };
  const st = (ts: number, calls: number, total: number, q: string) => snap(out({ ts, pg: { 'p/db': { app: [`stmt\t1\t${calls}\t${total}\t${q}`] } } }));
  const f = (q: string, s: Record<string, string>) => evaluate(st(T('15:35:00'), 1000, 4000, q), st(T('15:40:00'), 1100, 4000 + 100 * 900, q), none, [], new Set(), {}, s).findings[0]!;
  assert.equal(f(PUSH_AUDIT, side).side, true);
  assert.equal(f('DELETE FROM public.push_audit WHERE id = $1', { push_audit: 'x' }).side, true);
  assert.equal(f('DELETE FROM push_audit USING messages m JOIN topics t ON true', side).side, undefined);
  assert.equal(f('DELETE FROM push_audit a USING messages m WHERE a.id = m.id', side).side, undefined, 'a table after USING');
  assert.equal(f('SELECT count(*) FROM push_audit a, messages m WHERE a.topic = m.topic', side).side, undefined, 'a table in a comma list');
  assert.equal(f(`DELETE FROM push_audit WHERE id IN (${'1, '.repeat(70)}1)`.slice(0, 200), side).side, undefined, 'cut by the collector: a table may be after the cut');
  assert.equal(f('DELETE FROM other.push_audit WHERE id = $1', side).side, undefined, 'another schema');
  // A prefix: the day partitions and the acks, not a table that only shares the start of a word elsewhere.
  const prefix = { 'public.push_audit*': 'x' };
  assert.equal(f('DELETE FROM push_audit_p20261124 WHERE id = $1', prefix).side, true);
  assert.equal(f('DELETE FROM public.push_audit_ack WHERE id = $1', prefix).side, true);
  assert.equal(f('DELETE FROM push_audits_log USING messages m', prefix).side, undefined);
});

test('failingService: the service probes of the cluster\'s own project, e2e and a critical alert included; not `prod: false`, not another project', async () => {
  const charter = (name: string, probes: string) => `# ${name}\n\n\`\`\`yaml\nprobes:\n${probes}\`\`\`\n`;
  const env = await makeEnv({ projects: {
    lumo: charter('lumo', [
      '  - {id: e2e, http: https://e2e.example.test/healthz, fail_after: 10}',
      '  - {id: site, http: https://example.test/healthz, prod: false}',
      '  - {id: alertmanager, alertmanager: root@203.0.113.15, namespaces: [lumo, {name: lumo-dev, prod: false}], service_alerts: [MessageNotDelivered]}',
      '  - {id: cluster, cluster: root@203.0.113.15, side_tables: {public.push_audit: "ניקוי"}}', ''].join('\n')),
    other: charter('other', '  - {id: api, http: https://other.example.test/}\n') } });
  try {
    const { hq } = env;
    assert.deepEqual(hq.probes.probes.find((p) => p.key === 'lumo/cluster')!.cluster!.side, { 'public.push_audit': 'ניקוי' });
    const set = (key: string, fails: number, anomaly = 0) => hq.store.db.prepare('INSERT OR REPLACE INTO probe_state (probe_id, project, consecutive_failures, anomaly_open) VALUES (?, ?, ?, ?)')
      .run(key, key.split('/')[0], fails, anomaly);
    const failing = () => hq.probes.roots.failingService('lumo/cluster');
    set('other/api', 9, 1);
    set('lumo/site', 9, 1);
    set('lumo/e2e', 3);
    set('lumo/alertmanager', 9, 1);
    const am = (open: Record<string, { ns: string; alertname: string; warning?: true; goneSince?: number }>) =>
      hq.store.setMeta('probes.alertmanager.lumo/alertmanager', JSON.stringify({ open, blind: {} }));
    // A critical alert that is not the service failing (a certificate expiring in days), one in a namespace that isn't production,
    // and MessageNotDelivered on its way out: none of them.
    am({ a: { ns: 'lumo', alertname: 'CertExpiring' }, b: { ns: 'lumo-dev', alertname: 'MessageNotDelivered' }, c: { ns: 'lumo', alertname: 'MessageNotDelivered', goneSince: 1 } });
    assert.deepEqual(failing(), [], 'another project, prod: false, e2e under its fail_after, no service alert open');
    set('lumo/e2e', 10);
    assert.deepEqual(failing(), ['lumo/e2e']);
    am({ a: { ns: 'lumo', alertname: 'CertExpiring' }, d: { ns: 'lumo', alertname: 'MessageNotDelivered' } });
    assert.deepEqual(failing(), ['lumo/e2e', 'lumo/alertmanager: MessageNotDelivered'], 'named, so the owner reads which alert');
  } finally { await env.cleanup(); }
});

test('charter: `side_tables` on a cluster probe needs a table name and a written why for each, or the probe is unsupported', () => {
  const md = (v: string) => `# lumo\n\n\`\`\`yaml\nprobes:\n  - {id: cluster, cluster: root@203.0.113.15, side_tables: ${v}}\n\`\`\`\n`;
  for (const bad of ['{public.push_audit: " "}', '{public.push_audit: {why: x}}', '[public.push_audit]', '{"a b": x}']) {
    const [p] = parseCharterProbes('lumo', md(bad));
    assert.equal(p!.kind, 'unsupported', bad);
    assert.match(p!.reason!, /^side_tables: /, bad);
  }
  assert.equal(parseCharterProbes('lumo', md('{}'))[0]!.cluster!.side, undefined);  const am = (v: string) => parseCharterProbes('lumo', `# lumo\n\n\`\`\`yaml\nprobes:\n  - {id: am, alertmanager: root@203.0.113.15, namespaces: [lumo], service_alerts: ${v}}\n\`\`\`\n`)[0]!;
  assert.deepEqual(am('[MessageNotDelivered]').alertmanager!.serviceAlerts, ['MessageNotDelivered']);
  for (const bad of ['MessageNotDelivered', '[" "]', '[{a: 1}]']) assert.equal(am(bad).kind, 'unsupported', bad);
});

// ---------- watch: a namespace read pod by pod (the bots' Mongo, task 3430) ----------

// mongo-main on vmi1000003 (new-lumo-bot infra/cluster-a services/mongo-main.statefulset.yaml): mongod and the guard, data on a hostPath.
const MONGO = (o: { phase?: string; ready?: string; restarts?: number; reason?: string; at?: string; waiting?: string } = {}) =>
  `mongo-main\tmongo-main-0\tvmi1000003\tStatefulSet\t2026-12-21T09:00:00Z\t${o.phase ?? 'Running'}\tmongod,${o.restarts ?? 0},${o.waiting ?? ''},${o.reason ?? ''},${o.at ? `2026-12-21T${o.at}Z` : ''},${o.ready ?? 'true'};guard,0,,,,true;\tmongod=12Gi;guard=64Mi;`;
const DF = (pct: number) => `Filesystem     1024-blocks      Used Available Capacity Mounted on
overlay          405200000  47290000 357910000      12% /
tmpfs                65536         0     65536       0% /dev
/dev/sda3        405200000 ${Math.round(4052000 * pct)} ${Math.round(4052000 * (100 - pct))}      ${pct}% /data/db
tmpfs              1048576         4   1048572       1% /key
/dev/sda3        405200000 ${Math.round(4052000 * pct)} ${Math.round(4052000 * (100 - pct))}      ${pct}% /etc/hosts
shm                  65536         0     65536       0% /dev/shm`;
const WATCH = { 'mongo-main': { why: 'ה-Mongo של כל הבוטים', diskPercent: 80 } };
const watched = (ts: number, pods: string[], df: string | null = DF(12)) =>
  snap(`${out({ ts, pods })}${df == null ? '' : `@@ df mongo-main/mongo-main-0\n${df}\n`}`);

test('watch: a pod not Ready, none at all, a restart and a disk over its threshold, in the watched namespace only', () => {
  const none: History = { stats: () => ({ median: 0, n: 0 }), sum: (k) => k === 'watch-pods:mongo-main' ? 1 : 0 };
  const keys = (s: Snapshot, w: Record<string, { why: string; diskPercent: number }> = WATCH) => evaluate(null, s, none, [], new Set(), {}, {}, w).findings.map((f) => f.key);
  const ts = Date.parse('2026-12-21T10:00:00Z');
  assert.deepEqual(keys(watched(ts, [MONGO()])), [], 'Ready, no restart, the disk at 12%');
  const d = watched(ts, [MONGO()]).disks!;
  assert.deepEqual(d.map((x) => ({ fs: x.fs, mounts: x.mounts, percent: x.percent })), [{ fs: '/dev/sda3', mounts: ['/data/db'], percent: 12 }], 'the data disk; not tmpfs, the overlay or the files in /etc');
  const unready = evaluate(null, watched(ts, [MONGO({ ready: 'false' })]), none, [], new Set(), {}, {}, WATCH).findings;
  assert.deepEqual(unready.map((f) => [f.key, f.signal]), [['unready/mongo-main/mongo-main-0', 'pod-unready']]);
  assert.match(unready[0]!.text, /mongo-main\/mongo-main-0 \(על vmi1000003\) לא Ready: Running, 1 מתוך 2 קונטיינרים מוכנים, לא מוכנים: mongod\. במעקב לפי האמנה \(ה-Mongo של כל הבוטים\)/);
  // Pending, before any container status: its spec's two containers, none ready.
  const pending = 'mongo-main\tmongo-main-0\t\tStatefulSet\t\tPending\t\tmongod=12Gi;guard=64Mi;';
  assert.match(evaluate(null, watched(ts, [pending], null), none, [], new Set(), {}, {}, WATCH).findings[0]!.text, /\(על שום נוד\) לא Ready: Pending, 0 מתוך 2/);
  assert.deepEqual(keys(watched(ts, [TINODE], null)), ['unready/mongo-main'], 'the StatefulSet gone: no pod at all (a pod elsewhere: the list was read)');
  // One restart on OOMKilled 20 minutes ago: told (one is not an oom-loop); 40 minutes ago it is over.
  const oom = evaluate(null, watched(ts, [MONGO({ restarts: 1, reason: 'OOMKilled', at: '09:40:00' })]), none, [], new Set(), {}, {}, WATCH).findings;
  assert.deepEqual(oom.map((f) => f.key), ['restart/mongo-main/mongo-main-0/mongod/1']);
  assert.match(oom[0]!.text, /עלה מחדש ב-09:40:00 UTC: הסיבה OOMKilled, המגבלה 12Gi, 1 restarts/);
  assert.deepEqual(keys(watched(ts, [MONGO({ restarts: 1, reason: 'Error', at: '09:20:00' })])), []);
  const full = evaluate(null, watched(ts, [MONGO()], DF(85)), none, [], new Set(), {}, {}, WATCH).findings;
  assert.deepEqual(full.map((f) => [f.key, f.signal]), [['disk/mongo-main/mongo-main-0//data/db', 'disk-full']]);
  assert.match(full[0]!.text, /הדיסק של mongo-main\/mongo-main-0 ב-\/data\/db \(\/dev\/sda3, על vmi1000003\) מלא ב-85% \(הסף 80%\), נשארו 58GB/);
  assert.deepEqual(keys(watched(ts, [MONGO()], DF(85)), { 'mongo-main': { why: 'x', diskPercent: 90 } }), [], 'its own threshold');
  assert.deepEqual(keys(watched(ts, [MONGO({ ready: 'false', restarts: 1, reason: 'OOMKilled', at: '09:40:00' })], DF(85)), {}), [], 'not watched: one OOM is no loop, as before');
  // A collector before the ready column: a Running pod is not judged by it.
  assert.deepEqual(keys(watched(ts, [MONGO().replace(/,true;/g, ';')])), []);
});

test('watch: a df that failed leaves the disk unknown, so an open disk-full is not closed; the pod list failing leaves all three unknown', async () => {
  const { env, w, to, open } = await rootEnv();
  try {
    const at = (min: number, pods: string[], df: string | null) => w.observe('bots/cluster', watched(Date.parse('2026-12-21T10:00:00Z') + min * MIN, pods, df), [], {}, {}, WATCH);
    at(0, [MONGO()], DF(90));
    assert.equal(to('rotem').length, 0, 'not after one round');
    at(5, [MONGO()], DF(90));
    const r = to('rotem').at(-1)!;
    assert.equal(r.priority, 'now', 'a disk filling under the bots is a root');
    assert.match(r.body, /שורש \(disk-full\)[\s\S]*מלא ב-90%/);
    at(10, [MONGO()], '!failed');
    at(15, [MONGO()], '!failed');
    assert.deepEqual(open(), ['disk/mongo-main/mongo-main-0//data/db'], 'unknown: not closed');
    at(20, [MONGO()], DF(70));
    at(25, [MONGO()], DF(70));
    assert.deepEqual(open(), []);
    assert.match(to('rotem').at(-1)!.body, /נסגרו[\s\S]*disk-full: mongo-main\/mongo-main/);
    // A restart is told the round it is seen.
    at(30, [MONGO({ restarts: 1, reason: 'OOMKilled', at: '10:29:00' })], DF(12));
    assert.match(to('rotem').at(-1)!.body, /סימפטום \(pod-restart\)[\s\S]*הסיבה OOMKilled/);
  } finally { await env.cleanup(); }
  const s = parseSnapshot(out({ ts: 0, pods: ['!failed'] }), 0)!;
  assert.ok(['unready/', 'restart/', 'disk/'].every((u) => s.unknown.includes(u)));
});

test('charter: `watch` on a cluster probe needs a namespace name and a written why for each; disk_percent 1–100, 80 by default; the collector gets them in $WATCH', () => {
  const md = (v: string) => `# tiki\n\n\`\`\`yaml\nprobes:\n  - {id: cluster, cluster: root@203.0.113.15, watch: ${v}}\n\`\`\`\n`;
  const [p] = parseCharterProbes('tiki', md('{mongo-main: {why: "ה-Mongo של הבוטים"}, other: {why: x, disk_percent: 90}}'));
  assert.equal(p!.kind, 'cluster');
  assert.deepEqual(p!.cluster!.watch, { 'mongo-main': { why: 'ה-Mongo של הבוטים', diskPercent: 80 }, other: { why: 'x', diskPercent: 90 } });
  for (const bad of ['{mongo-main: {}}', '{mongo-main: {why: " "}}', '{Mongo_Bots: {why: x}}', '{mongo-main: {why: x, disk_percent: 0}}', '{mongo-main: {why: x, disk_percent: "90"}}', '[mongo-main]', '{mongo-main: x}']) {
    const [b] = parseCharterProbes('tiki', md(bad));
    assert.equal(b!.kind, 'unsupported', bad);
    assert.match(b!.reason!, /^watch: /, bad);
  }
  assert.equal(clusterScript(p!.cluster!).split('\n')[0], "WATCH='mongo-main other'");
  assert.equal(clusterScript({ ssh: 'root@x', identityFile: null, ignore: [] }).split('\n')[0], "WATCH=''");
});

test('CLUSTER_SCRIPT: df runs only in the Running pods of the watched namespaces, and a failed one says !failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-df-'));
  try {
    // A kubectl with two watched pods (one Running, one Pending) and one elsewhere; exec into mongo-main-1 fails.
    writeFileSync(join(dir, 'kubectl'), `#!/bin/sh
case "$*" in
  *"get nodes"*) printf 'vmi1\\tv1.33.6+k3s1\\t10.0.0.1\\tTrue\\t{}\\n' ;;
  *"get pods -A"*) printf 'mongo-main\\tmongo-main-0\\tvmi1\\tStatefulSet\\tx\\tRunning\\t\\t\\nmongo-main\\tmongo-main-1\\tvmi1\\tStatefulSet\\tx\\tRunning\\t\\t\\nmongo-main\\tmongo-main-2\\t\\tStatefulSet\\tx\\tPending\\t\\t\\ndefault\\tweb-0\\tvmi1\\tStatefulSet\\tx\\tRunning\\t\\t\\n' ;;
  *"exec mongo-main-0"*) echo "$*" >> "$LOG"; printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda3 100 12 88 12%% /data/db\\n' ;;
  *exec*) echo "$*" >> "$LOG"; exit 1 ;;
esac
`);
    chmodSync(join(dir, 'kubectl'), 0o755);
    const log = join(dir, 'log');
    const o = execFileSync('bash', ['-c', clusterScript({ ssh: 'x', identityFile: null, ignore: [], watch: { 'mongo-main': { why: 'x', diskPercent: 80 } } })],
      { env: { PATH: `${dir}:${process.env.PATH}`, LOG: log } }).toString();
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').filter((l) => / df -P$/.test(l)),
      ['-n mongo-main exec mongo-main-0 --request-timeout=15s -- df -P', '-n mongo-main exec mongo-main-1 --request-timeout=15s -- df -P']);
    const s = parseSnapshot(o, 0)!;
    assert.deepEqual(s.disks!.map((d) => [d.pod, d.mounts, d.percent]), [['mongo-main-0', ['/data/db'], 12]]);
    assert.ok(s.unknown.includes('disk/mongo-main/mongo-main-1/'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('watch, the review of #705: a failed pod list is no "no pod"; each restart is told; a pod not Running keeps its disk unknown; an evicted pod is not the service', async () => {
  const none: History = { stats: () => ({ median: 0, n: 0 }), sum: (k) => k === 'watch-pods:mongo-main' ? 1 : 0 };
  const ev = (s: Snapshot) => evaluate(null, s, none, [], new Set(), {}, {}, WATCH);
  const ts = Date.parse('2026-12-21T10:00:00Z');
  const failed = parseSnapshot(out({ ts, pods: ['!failed'] }), 0)!;
  assert.equal(failed.pods, undefined);
  assert.deepEqual(ev(failed).findings, [], 'the pod list failed: unknown, not an empty namespace');
  const evicted = 'mongo-main\tmongo-main-0\tvmi1000003\tStatefulSet\t2026-12-21T09:00:00Z\tFailed\tmongod,0,,,,false;\tmongod=12Gi;';
  assert.deepEqual(ev(watched(ts, [evicted], null)).findings.map((f) => f.key), ['unready/mongo-main'], 'only an evicted pod: no live pod');
  const { env, w, to, open } = await rootEnv();
  try {
    const at = (min: number, pods: string[], df: string | null) => w.observe('bots/cluster', watched(ts + min * MIN, pods, df), [], {}, {}, WATCH);
    at(0, [MONGO({ restarts: 1, reason: 'Error', at: '09:59:00' })], DF(12));
    at(5, [MONGO({ restarts: 2, reason: 'Error', at: '10:04:00' })], DF(12));
    assert.equal(to('rotem').filter((m) => /pod-restart/.test(m.body)).length, 2, 'the second restart is told too');
    at(10, [MONGO()], DF(90));
    at(15, [MONGO()], DF(90));
    assert.ok(open().includes('disk/mongo-main/mongo-main-0//data/db'));
    // The pod leaves Running: no df, the disk stays open, not "recovered".
    at(20, [MONGO({ phase: 'Pending', ready: 'false' })], null);
    at(25, [MONGO({ phase: 'Pending', ready: 'false' })], null);
    assert.ok(open().includes('disk/mongo-main/mongo-main-0//data/db'));
    assert.ok(!to('rotem').some((m) => /נסגרו[\s\S]*disk-full/.test(m.body)));
  } finally { await env.cleanup(); }
});

test('watch: before the service is applied the namespace has never had a pod, and that is no finding; once it had one, its absence is', async () => {
  const { env, w, to, open } = await rootEnv();
  try {
    const ts = Date.parse('2026-12-21T08:00:00Z');
    const at = (min: number, pods: string[], df: string | null) => w.observe('bots/cluster', watched(ts + min * MIN, pods, df), [], {}, {}, WATCH);
    at(0, [TINODE], null);
    at(5, [TINODE], null);
    assert.deepEqual(open(), [], 'merged before `cluster.sh apply mongo-main`: nothing');
    at(10, [TINODE, MONGO()], DF(12));
    at(15, [TINODE], null);
    at(20, [TINODE], null);
    assert.deepEqual(open(), ['unready/mongo-main']);
    assert.match(to('rotem').at(-1)!.body, /אין אף פוד פעיל ב-namespace mongo-main/);
  } finally { await env.cleanup(); }
});

test('watch, the narrow review of #705: a crash loop is told once, not a restart a round; a restart closes with no "נסגרו"; "no pod" stays open past a week; an evicted pod of a Deployment does not blind the live one\'s disk', async () => {
  const { env, w, to, open } = await rootEnv();
  try {
    const ts = Date.parse('2026-12-21T10:00:00Z');
    const at = (min: number, pods: string[], df: string | null) => w.observe('bots/cluster', watched(ts + min * MIN, pods, df), [], {}, {}, WATCH);
    for (let i = 0; i < 8; i++) {
      const hhmm = new Date(ts + (i * 5 - 1) * MIN).toISOString().slice(11, 19);
      at(i * 5, [MONGO({ restarts: i + 1, reason: 'Error', at: hhmm, waiting: 'CrashLoopBackOff', ready: 'false' })], null);
    }
    const msgs = to('rotem');
    assert.ok(msgs.length <= 2, `a crash loop of 40 minutes: ${msgs.length} messages`);
    assert.ok(!msgs.some((m) => /pod-restart/.test(m.body)));
    // One restart, then quiet: told once, its window ends with no message.
    at(60, [MONGO({ restarts: 9, reason: 'OOMKilled', at: '10:59:00' })], DF(12));
    const n = to('rotem').length;
    for (let i = 13; i < 22; i++) at(i * 5, [MONGO({ restarts: 9, reason: 'OOMKilled', at: '10:59:00' })], DF(12));
    assert.ok(!to('rotem').slice(n).some((m) => /pod-restart/.test(m.body)), 'no "נסגרו" for a restart');
  } finally { await env.cleanup(); }
  const none: History = { stats: () => ({ median: 0, n: 0 }), sum: () => 0 };
  const ts = Date.parse('2026-12-21T10:00:00Z');
  const empty = watched(ts, [TINODE], null);
  assert.deepEqual(evaluate(null, empty, none, [], new Set(['unready/mongo-main']), {}, {}, WATCH).findings.map((f) => f.key), ['unready/mongo-main'], 'open stays open with no sample left');
  const dep = { web: { why: 'x', diskPercent: 80 } };
  const live = 'web\tweb-5c4577cd5-4z96d\tvmi1000003\tReplicaSet\t2026-12-21T09:00:00Z\tRunning\tweb,0,,,,true;\tweb=1Gi;';
  const evicted = 'web\tweb-5c4577cd5-7xk2p\tvmi1000003\tReplicaSet\t2026-12-20T09:00:00Z\tFailed\tweb,0,,,,false;\tweb=1Gi;';
  const s = snap(`${out({ ts, pods: [live, evicted] })}@@ df web/web-5c4577cd5-4z96d\n${DF(12)}\n`);
  assert.ok(!evaluate(null, s, none, [], new Set(), {}, {}, dep).unknown.some((u) => u.startsWith('disk/web/')), 'the evicted pod does not make the live disk unknown');
});

/** CLUSTER_SCRIPT against a kubectl that pretends: the datastore's RV, the cache's per call (the last repeats), the two lists of the pods, /metrics. */
function runCluster(o: { stored?: string; rvs: string[]; cache?: unknown; jq?: boolean }): { out: string; calls: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'cluster-rv-'));
  try {
    writeFileSync(join(dir, 'rvs'), o.rvs.join('\n') + '\n');
    writeFileSync(join(dir, 'cache'), typeof o.cache === 'string' ? o.cache : JSON.stringify(o.cache ?? { items: [] }));
    writeFileSync(join(dir, 'metrics'), 'apiserver_request_total{verb="GET"} 100\napiserver_request_total{verb="WATCH"} 7\napiserver_request_total{verb="CONNECT"} 9\n'
      + 'kubelet_node_name{node="m1"} 1\nrest_client_requests_total{code="200"} 40\nrest_client_requests_total{code="404"} 2\n');
    writeFileSync(join(dir, 'kubectl'), `#!/bin/bash
echo "$*" >> ${dir}/log
case "$*" in
  *"get nodes"*) printf 'm1\\tv1.33.6+k3s1\\t10.0.0.1\\tTrue\\t{}\\nw1\\tv1.33.6+k3s1\\t10.0.0.2\\tTrue\\t{}\\n' ;;
  *"namespaces/kube-public/pods?limit=1"*) echo '{"metadata":{"resourceVersion":"${o.stored ?? '100'}"},"items":[]}' ;;
  *"namespaces/kube-public/pods?resourceVersion=0"*) r=$(head -1 ${dir}/rvs); [ "$r" != hangs ] || exec /bin/sleep 60; [ $(wc -l < ${dir}/rvs) -le 1 ] || sed -i 1d ${dir}/rvs; [ -n "$r" ] && echo "{\\"metadata\\":{\\"resourceVersion\\":\\"$r\\"},\\"items\\":[]}" ;;
  *"/api/v1/pods?resourceVersion=0"*) cat ${dir}/cache ;;
  *"get pods -A"*) printf 'default\\tstored\\tw1\\tReplicaSet\\t2026-12-27T10:00:00Z\\tRunning\\tc,0,,,,true;\\tc=1Gi;\\n' ;;
  *"nodes/w1/proxy/metrics"*) echo 'rest_client_requests_total{code="200"} 5' ;;
  *"nodes/m1/proxy/metrics"*) echo 'rest_client_requests_total{code="200"} 999' ;;
  *"--raw /metrics"*) cat ${dir}/metrics ;;
esac`);
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\n');
    chmodSync(join(dir, 'kubectl'), 0o755); chmodSync(join(dir, 'sleep'), 0o755);
    if (o.jq === false) { writeFileSync(join(dir, 'jq'), '#!/bin/sh\nexit 127\n'); chmodSync(join(dir, 'jq'), 0o755); }
    const out = execFileSync('bash', ['-c', CLUSTER_SCRIPT], { env: { PATH: `${dir}:${process.env.PATH}` } }).toString();
    return { out, calls: readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('CLUSTER_SCRIPT: the pods come from the watch cache only when it holds all the datastore had when the round began; behind, frozen, not ready or cut short, from the datastore', () => {
  const cache = { items: [
    { metadata: { namespace: 'default', name: 'cached', ownerReferences: [{ kind: 'DaemonSet' }] }, spec: { nodeName: 'w1', containers: [{ name: 'a', resources: { limits: { memory: '1Gi' } } }, { name: 'b' }] },
      status: { phase: 'Running', startTime: '2026-12-27T10:00:00Z', containerStatuses: [
        { name: 'a', restartCount: 4, ready: false, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled', finishedAt: '2026-12-27T11:00:00Z' } } },
        { name: 'b', restartCount: 0, ready: true, state: { running: {} }, lastState: {} }] } },
    { metadata: { namespace: 'default', name: 'new' }, spec: { containers: [{ name: 'a' }] }, status: { phase: 'Pending' } }] };
  const names = (r: { out: string }) => parseSnapshot(r.out, 0)!.pods!.map((p) => p.pod);
  const moving = runCluster({ rvs: ['98', '99', '103'], cache });
  assert.deepEqual(names(moving), ['cached', 'new'], 'the cache caught up on the third look');
  assert.ok(!moving.calls.some((c) => c.startsWith('get pods -A')), 'the datastore is not read');
  const s = parseSnapshot(moving.out, 0)!;
  assert.deepEqual(s.containers.map((c) => [c.container, c.owner, c.restarts, c.waiting, c.lastReason, c.lastFinishedAt, c.ready, c.memLimit]), [
    ['a', 'DaemonSet', 4, 'CrashLoopBackOff', 'OOMKilled', Date.parse('2026-12-27T11:00:00Z'), false, '1Gi'], ['b', 'DaemonSet', 0, '', '', null, true, '']]);
  assert.deepEqual(s.pods!.map((p) => [p.node, p.phase, p.containers]), [['w1', 'Running', 2], ['', 'Pending', 1]]);
  assert.deepEqual(names(runCluster({ rvs: ['100'], cache })), ['cached', 'new'], 'a quiet cluster: the RV stands, level with the datastore');
  assert.deepEqual(names(runCluster({ stored: '200', rvs: ['100', '103', '106', '109', '112', '115'], cache })), ['stored'], 'moving, but behind the datastore');
  const frozen = runCluster({ rvs: ['99'], cache });
  assert.deepEqual(names(frozen), ['stored'], 'a frozen cache is not believed');
  assert.ok(!frozen.calls.some((c) => c.includes('/api/v1/pods?resourceVersion=0')));
  assert.deepEqual(names(runCluster({ rvs: [''], cache })), ['stored'], 'a cache that is not ready');
  const t0 = Date.now();
  assert.deepEqual(names(runCluster({ rvs: ['hangs'], cache })), ['stored'], 'not ready, and kubectl keeps trying');
  assert.ok(Date.now() - t0 < 30_000, `${Date.now() - t0}ms`);
  assert.deepEqual(names(runCluster({ rvs: ['100', '103'], cache: JSON.stringify(cache).slice(0, 300) })), ['stored'], 'a list cut short');
  assert.deepEqual(names(runCluster({ rvs: ['100', '103'], cache, jq: false })), ['stored'], 'no jq');
});

test('CLUSTER_SCRIPT: one read of /metrics gives the apiserver total and its own node\'s requests; the other nodes are read as before', () => {
  const r = runCluster({ rvs: ['100', '101'] });
  const s = parseSnapshot(r.out, 0)!;
  assert.equal(s.apiTotal, 100, 'without WATCH and CONNECT');
  assert.deepEqual(s.nodes.map((n) => [n.name, n.requests]), [['m1', 42], ['w1', 5]]);
  assert.equal(r.calls.filter((c) => c === 'get --raw /metrics').length, 1);
  assert.ok(!r.calls.some((c) => c.includes('nodes/m1/proxy')), 'the apiserver\'s own node is not read again');
});
