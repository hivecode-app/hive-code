import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv, until, wakesFor } from './helpers.ts';
import { parseCharterProbes, registerProbeKinds, type ProbeSpec } from '../src/probes.ts';
import type { SshRun } from '../src/nodes.ts';
import { K3S_FILES, RETRY_MS, levelOf, parseEndpoint, readTls, thresholds, tlsExpiryKind, tlsOutcome, tlsRound, withHttpProbes, type Expiring, type TlsExpirySpec, type TlsState } from '../src/tls-expiry.ts';

registerProbeKinds([tlsExpiryKind]);

const DAY = 86_400_000;
const charter = (entry: string) => `---\nmonitoring:\n  - ${entry}\n---\n# shop\n`;
const probe = (entry: string): ProbeSpec & { tls_expiry?: TlsExpirySpec } => parseCharterProbes('shop', charter(entry))[0]!;
const spec = (entry: string): TlsExpirySpec => { const p = probe(entry); assert.equal(p.kind, 'tls_expiry', p.reason); return p.tls_expiry!; };
const EMPTY: TlsState = { open: {}, blind: {} };

// Two chains made here: one whose CA runs out first (22/12), one whose leaf does.
let dir: string;
const file = (n: string) => join(dir, n);
const pem = (n: string) => readFileSync(file(n), 'utf8');
function chain(name: string, caDays: number, leafDays: number): void {
  const ssl = (...a: string[]) => execFileSync('openssl', a, { cwd: dir, stdio: 'pipe' });
  ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${name}-ca.key`, '-out', `${name}-ca.pem`, '-days', String(caDays), '-subj', `/CN=${name} root`);
  ssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
  ssl('x509', '-req', '-in', `${name}.csr`, '-CA', `${name}-ca.pem`, '-CAkey', `${name}-ca.key`, '-CAcreateserial', '-out', `${name}.pem`, '-days', String(leafDays));
}
const servers: Server[] = [];
async function serve(name: string, opts: object = {}): Promise<string> {
  const s = createServer({ key: pem(`${name}.key`), cert: pem(`${name}.pem`) + pem(`${name}-ca.pem`), ...opts }, (c) => c.end());
  s.on('tlsClientError', () => {});
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `127.0.0.1:${(s.address() as AddressInfo).port}`;
}
before(() => { dir = mkdtempSync(join(tmpdir(), 'tls-expiry-')); chain('old-ca', 200, 1000); chain('old-leaf', 3650, 200); });
after(() => { for (const s of servers) s.close(); rmSync(dir, { recursive: true, force: true }); });

test('tls_expiry: the charter entry, its defaults and what makes it unsupported', () => {
  const p = probe('{id: t, tls_expiry: {endpoints: ["kafka.shop.test:9093"], cluster: root@10.0.0.1, pods: [{ns: shop, from: deploy/api, path: /app/ca.pem}], dates: {store: {expires: 2027-03-01, why: "store certificate"}}}, cc: dana}');
  assert.equal(p.kind, 'tls_expiry');
  assert.equal(p.everyMs, DAY);
  assert.deepEqual(p.tls_expiry!.warnDays, [30, 7]);
  assert.deepEqual(p.tls_expiry!.files, K3S_FILES);
  assert.deepEqual(p.tls_expiry!.pods, [{ ns: 'shop', from: 'deploy/api', container: null, path: '/app/ca.pem' }]);
  assert.equal(p.tls_expiry!.dates.store!.at, Date.parse('2027-02-28T22:00:00Z'), 'midnight in Israel');
  assert.deepEqual(p.tls_expiry!.cc, ['dana']);
  assert.deepEqual(parseEndpoint('[::1]:6443'), { host: '::1', port: 6443 });
  const bad = (e: string) => probe(e).reason ?? '(supported)';
  assert.match(bad('{id: t, tls_expiry: {}}'), /בלי מה לקרוא/);
  assert.match(bad('{id: t, tls_expiry: {endpoints: [shop.test]}}'), /host:port/);
  assert.match(bad('{id: t, tls_expiry: {endpoints: ["-x:443"]}}'), /host:port/);
  assert.match(bad('{id: t, tls_expiry: {cluster: "-oProxyCommand=x"}}'), /cluster/);
  assert.match(bad('{id: t, tls_expiry: {endpoints: ["a:1"], files: [/x]}}'), /צריך גם cluster/);
  assert.match(bad('{id: t, tls_expiry: {cluster: a, pods: [{ns: shop, from: api, path: /x}]}}'), /pods/);
  assert.match(bad('{id: t, tls_expiry: {dates: {x: {expires: soon, why: y}}}}'), /dates/);
  assert.match(bad('{id: t, tls_expiry: {dates: {x: {expires: 2027-01-01}}}}'), /dates/);
  assert.match(bad('{id: t, tls_expiry: {endpoint: ["a:1"]}}'), /שדה לא מוכר/);
  assert.match(bad('{id: t, tls_expiry: {endpoints: ["a:1"]}, warn_days: []}'), /warn_days/);
  assert.match(bad('{id: t, tls_expiry: {endpoints: ["a:1"]}, ignore: {"a:1": ""}}'), /ignore/);
  assert.match(bad('{id: t, tls_expiry: {endpoints: ["a:1"]}, renewed: {"a:1": {before: 7d}}}'), /renewed/);
});

test('tls_expiry: an endpoint on any port, the whole chain: a CA that ran out under a leaf that is valid, and the other way around', async () => {
  const ca = await serve('old-ca'), leaf = await serve('old-leaf');
  const s = spec(`{id: t, tls_expiry: {endpoints: ["${ca}", "${leaf}"]}}`);
  const r = await readTls(s, 5000);
  assert.deepEqual(r.unread, []);
  assert.deepEqual(r.certs.map((c) => `${c.name} ${c.ca}`).sort(), ['old-ca false', 'old-ca root true', 'old-leaf false', 'old-leaf root true']);
  const at = (days: number) => tlsRound('shop/t', s, EMPTY, r, 3, Date.now() + days * DAY).messages;
  assert.deepEqual(at(100), [], 'far from the end');
  const [m] = at(201);
  assert.equal(m!.urgent, true);
  assert.match(m!.body, /2 תאריכי תפוגה/);
  assert.match(m!.body, new RegExp(`- old-ca root \\(CA\\): פגה ב-.* איפה: ${ca}`));
  assert.match(m!.body, new RegExp(`- old-leaf: פגה ב-.* איפה: ${leaf}`));
  assert.doesNotMatch(m!.body, /- old-ca:|old-leaf root/);
  assert.equal(at(175)[0]!.urgent, false, 'the first threshold is not urgent');
});

test('tls_expiry: a server that wants a client certificate still shows its own; one that does not answer is unread', async () => {
  const mutual = await serve('old-ca', { requestCert: true, rejectUnauthorized: true, ca: pem('old-ca-ca.pem'), maxVersion: 'TLSv1.2' });
  const gone = await serve('old-ca');
  await new Promise((r) => servers.pop()!.close(r));
  const r = await readTls(spec(`{id: t, tls_expiry: {endpoints: ["${mutual}", "${gone}"]}}`), 5000);
  assert.equal(r.certs.length, 2);
  assert.deepEqual(r.unread.map((u) => u.src), [`endpoint:${gone}`]);
  assert.match(r.unread[0]!.error, /ECONNREFUSED/);
  const silent = (await import('node:net')).createServer(() => {});
  await new Promise<void>((ok) => silent.listen(0, '127.0.0.1', ok));
  const mute = await readTls(spec(`{id: t, tls_expiry: {endpoints: ["127.0.0.1:${(silent.address() as AddressInfo).port}"]}}`), 5000, undefined, 200);
  silent.close();
  assert.match(mute.unread[0]!.error, /לא ענה/);
});

test('tls_expiry: http_probes adds the https addresses the charters already probe', async () => {
  const probes = parseCharterProbes('shop', charter(['{id: a, http: "https://shop.test/health"}', '{id: b, http: "https://shop.test/other"}', '{id: c, http: "https://api.shop.test:8443/"}',
    '{id: d, http: "http://10.0.0.1/"}', '{id: t, tls_expiry: {endpoints: ["kafka.shop.test:9093"], http_probes: true}}'].join('\n  - ')));
  const s = (probes.find((p) => p.id === 't') as { tls_expiry?: TlsExpirySpec }).tls_expiry!;
  assert.deepEqual(withHttpProbes(s, probes).endpoints, ['kafka.shop.test:9093', 'shop.test:443', 'api.shop.test:8443']);
  assert.match(JSON.stringify((await readTls(withHttpProbes({ ...s, endpoints: [] }, []), 5000)).unread), /אין באמנות/, 'none is not all is well');
  assert.equal((await readTls({ ...s, endpoints: ['a_b.test:443'] }, 5000)).unread.length, 1, 'one bad address is its own');
  assert.deepEqual(withHttpProbes({ ...s, httpProbes: false }, probes).endpoints, ['kafka.shop.test:9093']);
});

test('tls_expiry: a file on hq\'s machine, with a certificate in a JSON; one that is gone is said', async () => {
  writeFileSync(file('client.json'), JSON.stringify({ broker: 'x', ca: pem('old-ca-ca.pem') }));
  const r = await readTls(spec(`{id: t, tls_expiry: {local_files: ["${file('client.json')}", /nowhere/ca.json]}}`), 5000);
  assert.deepEqual(r.certs.map((c) => [c.name, c.places[0]!.place]), [['old-ca root', `local:${file('client.json')}`]]);
  assert.deepEqual(r.unread.map((u) => u.src), ['local:/nowhere/ca.json']);
  assert.match(probe('{id: t, tls_expiry: {local_files: [x.json]}}').reason!, /local_files/);
});

/** The reader itself, run by this machine's python3 with a kubectl that answers from files. */
function fakeMaster(objects: { secret: object[]; configmap: object[] }): SshRun {
  const bin = join(dir, `bin-${Math.random().toString(36).slice(2)}`);
  mkdirSync(bin);
  writeFileSync(join(bin, 'secrets'), JSON.stringify({ items: objects.secret }));
  writeFileSync(join(bin, 'configmaps'), JSON.stringify({ items: objects.configmap }));
  writeFileSync(join(bin, 'kubectl'), `#!/bin/sh
case "$*" in
  "get secrets "*) cat ${bin}/secrets;;
  "get configmaps "*) cat ${bin}/configmaps;;
  "get nodes "*) echo '{"items":[{"metadata":{"name":"n1"},"status":{"addresses":[{"type":"InternalIP","address":"127.0.0.99"}]}}]}';;
  *"exec deploy/api"*) cat ${file('old-ca-ca.pem')};;
  *) echo "no such pod" >&2; exit 1;;
esac
`);
  chmodSync(join(bin, 'kubectl'), 0o755);
  return (args, input) => new Promise((res, rej) => {
    const c = spawn('sh', ['-c', args.at(-1)!], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => code ? rej(new Error(err)) : res(out));
    c.stdin.end(input);
  });
}
const b64 = (s: string) => Buffer.from(s).toString('base64');
const obj = (name: string, data: Record<string, string>, meta: object = {}) => ({ metadata: { namespace: 'shop', name, ...meta }, data });

test('tls_expiry: a cluster: Secrets, ConfigMaps, a kubeconfig inside one, files, a pod; no private key leaves it, and what it cannot read is said', async () => {
  const kubeconfig = `users:\n- user:\n    client-certificate-data: ${b64(pem('old-leaf.pem'))}\n    client-key-data: ${b64(pem('old-leaf.key'))}\n`;
  const run = fakeMaster({
    secret: [obj('kafka-ca', { 'ca.crt': b64(pem('old-ca-ca.pem')) }), obj('site-tls', { 'tls.crt': b64(pem('old-ca.pem')), 'tls.key': b64(pem('old-ca.key')) }, { annotations: { 'cert-manager.io/certificate-name': 'site' } }),
      obj('store', { 'trust.jks': b64('\u0001\u0002') }), obj('password', { p: b64('hunter2') }),
      obj('escaped', { json: b64(JSON.stringify({ ca: pem('old-leaf-ca.pem') })) }), obj('broken', { ca: b64('-----BEGIN CERTIFICATE-----\nsee the wiki') }),
      obj('der', { key: Buffer.from([0x30, 0x82, 0, 2, 7, 7]).toString('base64') })],
    configmap: [obj('kc', { config: kubeconfig })],
  });
  let raw = '';
  const s = spec(`{id: t, tls_expiry: {cluster: root@m, files: ["${dir}/old-leaf-c*.pem", /nowhere/*.crt], pods: [{ns: shop, from: deploy/api, path: /app/ca.pem}, {ns: shop, from: deploy/gone, path: /app/ca.pem}]}}`);
  const r = await readTls(s, 20_000, async (a, i, t) => (raw = await run(a, i, t)));
  const places = (name: string) => r.certs.find((c) => c.name === name)?.places.map((p) => p.place).sort();
  assert.deepEqual(places('old-ca root'), ['pod:shop/deploy/api:/app/ca.pem', 'secret:shop/kafka-ca/ca.crt']);
  assert.deepEqual(places('old-ca'), ['secret:shop/site-tls/tls.crt']);
  assert.equal(r.certs.find((c) => c.name === 'old-ca')!.places[0]!.by, 'cert-manager');
  assert.deepEqual(places('old-leaf'), ['configmap:shop/kc/config'], 'inside a kubeconfig');
  assert.deepEqual(places('old-leaf root'), [`file:${dir}/old-leaf-ca.pem`, 'secret:shop/escaped/json'], 'and with \\n escaped, inside a JSON');
  assert.doesNotMatch(raw, /PRIVATE KEY|hunter2/);
  assert.ok(!raw.includes(b64(pem('old-leaf.key')).slice(0, 40)));
  assert.deepEqual(r.unread.map((u) => u.src).sort(), ['cluster:file:/nowhere/*.crt', 'cluster:kubelet:n1', 'cluster:pod:shop/deploy/gone:/app/ca.pem', 'cluster:secrets:secret:shop/broken/ca', 'cluster:secrets:secret:shop/der/key', 'cluster:secrets:secret:shop/store/trust.jks']);
  // Each is taken out by the name of its place, as a certificate there would be.
  const quiet = { ...s, ignore: { 'file:/nowhere/*.crt': 'x', 'kubelet:n1': 'x', 'pod:shop/deploy/gone:*': 'x', 'secret:shop/*': 'x' } };
  assert.deepEqual(tlsRound('shop/t', quiet, EMPTY, r, 1, 0).state.blind, {});
  // A broken certificate beside a good one isn't covered by it.
  const half = await readTls(s, 20_000, fakeMaster({ secret: [obj('bundle', { 'ca.crt': b64(`${pem('old-ca-ca.pem')}-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n`) })], configmap: [] }));
  assert.ok(half.certs.some((c) => c.name === 'old-ca root') && half.unread.some((u) => u.src === 'cluster:secrets:secret:shop/bundle/ca.crt'));
  // An empty list is not "nothing expires", and a read that was cut short isn't a whole one.
  const none = await readTls(s, 20_000, fakeMaster({ secret: [], configmap: [] }));
  assert.ok(['cluster:secrets', 'cluster:configmaps'].every((x) => none.unread.some((u) => u.src === x)));
  const cut = await readTls(s, 20_000, async () => raw.split('\n').slice(0, 2).join('\n'));
  assert.ok(cut.unread.some((u) => u.src === 'cluster'));
});

const cert = (id: string, days: number, o: Partial<Expiring> = {}): Expiring => ({ id, name: id, until: days * DAY, lifeDays: 365, ca: false, places: [{ place: `secret:shop/${id}/tls.crt`, src: 'cluster:secrets' }], ...o });

test('tls_expiry: a certificate renewed by itself is told only when its renewal is late', () => {
  const s = spec('{id: t, tls_expiry: {cluster: root@m}, renewed: {"secret:shop/odd/*": {before: 10d, why: "its operator"}}}');
  const by = (b: 'cert-manager' | 'cnpg') => ({ lifeDays: 90, places: [{ place: 'secret:shop/x/tls.crt', src: 'cluster:secrets', by: b }] });
  assert.deepEqual(thresholds(s, cert('hand', 0)), [30, 7]);
  assert.deepEqual(thresholds(s, cert('cm', 0, by('cert-manager'))), [22.5, 7]);
  assert.deepEqual(thresholds(s, cert('site', 0, { lifeDays: 90 })), [22.5, 7], 'an ACME certificate behind a site');
  assert.deepEqual(thresholds(s, cert('db', 0, by('cnpg'))), [5.25]);
  assert.deepEqual(thresholds(s, cert('odd', 0)), [7.5, 7]);
  assert.equal(levelOf(s, cert('cm', 29, by('cert-manager')), 0), 0);
  assert.equal(levelOf(s, cert('cm', 22, by('cert-manager')), 0), 1);
  // Copied by hand to a place no one renews: told as one that isn't.
  const copy = cert('odd', 29, { places: [{ place: 'secret:shop/odd/tls.crt', src: 'cluster:secrets' }, { place: 'pod:shop/deploy/api:/ca.pem', src: 'cluster:pod:x' }] });
  assert.equal(levelOf(s, copy, 0), 1);
});

test('tls_expiry: one message per threshold, a note when it is replaced everywhere, and an ignored place is out', () => {
  const s = spec('{id: t, tls_expiry: {cluster: root@m}, ignore: {"secret:shop/old-*": "left over"}}');
  let state = EMPTY;
  const step = (certs: Expiring[], day: number, unread: { src: string; error: string }[] = []) => {
    const r = tlsRound('shop/t', s, state, { certs, unread }, 3, day * DAY);
    state = r.state;
    return r.messages;
  };
  const c = cert('kafka', 100, { ca: true });
  assert.deepEqual([60, 80, 94, 101].map((d) => tlsRound('shop/t', s, EMPTY, { certs: [c], unread: [] }, 3, d * DAY).messages[0]?.urgent), [undefined, false, true, true], '30 days warn, 7 are urgent');
  const told = [60, 70, 80, 93, 95, 100, 120].map((d) => step([c, cert('old-x', 1)], d).length);
  assert.deepEqual(told, [0, 1, 0, 1, 1, 1, 1], 'once at 30 days, daily from 7 days on');
  assert.equal(step([c], 120.1).length, 0, 'not twice a day');
  // Not seen because the cluster didn't answer: still open.
  assert.match(step([], 121, [{ src: 'cluster', error: 'x' }])[0]!.body, /kafka \(CA\): פגה/, 'and it still comes back daily');
  assert.ok(state.open.kafka);
  // Nor when only its own place wasn't read.
  assert.deepEqual(step([], 121.1, [{ src: 'cluster:secrets:secret:shop/kafka/tls.crt', error: 'x' }]), []);
  assert.ok(state.open.kafka);
  const [note] = step([cert('new', 900)], 122);
  assert.equal(note!.anomaly, false);
  assert.match(note!.body, /נסגרה[\s\S]*- kafka/);
  assert.deepEqual(state.open, {});
});

test('tls_expiry: an open certificate crosses its thresholds also while its source is not read', () => {
  const s = spec('{id: t, tls_expiry: {cluster: root@m}}'), out = [{ src: 'cluster', error: 'x' }];
  let state = tlsRound('shop/t', s, EMPTY, { certs: [cert('kafka', 100)], unread: [] }, 3, 75 * DAY).state;
  const step = (day: number) => { const r = tlsRound('shop/t', s, state, { certs: [], unread: out }, 99, day * DAY); state = r.state; return r.messages.map((m) => m.urgent); };
  assert.deepEqual([80, 94, 94.1, 95, 101].map(step), [[], [true], [], [true], [true]]);
});

test('tls_expiry: a source that does not answer is told once after fail_after tries, and once when it reads again', () => {
  const s = spec('{id: t, tls_expiry: {endpoints: ["a.test:9093"], cluster: root@m}}');
  let state = EMPTY;
  const step = (srcs: string[]) => { const r = tlsRound('shop/t', s, state, { certs: [], unread: srcs.map((src) => ({ src, error: 'ECONNREFUSED' })) }, 3, 0); state = r.state; return r.messages.map((m) => m.body); };
  assert.deepEqual([step(['endpoint:a.test:9093']), step(['endpoint:a.test:9093'])], [[], []]);
  const [b] = step(['endpoint:a.test:9093']);
  assert.match(b!, /לא מצליח לקרוא מקור אחד[\s\S]*endpoint:a\.test:9093: ECONNREFUSED \(3 ניסיונות/);
  assert.deepEqual(step(['endpoint:a.test:9093']), []);
  assert.match(step([])[0]!, /נקראו שוב, או הוסרו\): endpoint:a\.test:9093/);
  // Under a cluster that is wholly out, one node's blindness isn't "back".
  for (let i = 0; i < 3; i++) step(['cluster:kubelet:n1']);
  assert.deepEqual(step(['cluster']), []);
  assert.ok(state.blind['cluster:kubelet:n1']!.told);
});

test('tls_expiry in hq: read once a day, the lead and cc are told, an unread source is retried soon, a known date counts', async () => {
  const at = await serve('old-ca');
  const env = await makeEnv({ projects: { shop: charter(`{id: t, tls_expiry: {endpoints: ["${at}"], dates: {store: {expires: 2036-01-01, why: "store certificate"}}}, cc: [eli, nobody]}`) } });
  const { hq, clock } = env;
  try {
    let reads = 0, down = false;
    clock.advance(Date.now() + 201 * DAY - clock.now());
    hq.probes.run = async (p) => { reads++; const s = (p as { tls_expiry?: TlsExpirySpec }).tls_expiry!; return tlsOutcome(p, down ? { certs: [], unread: [{ src: `endpoint:${at}`, error: 'ECONNREFUSED' }] } : await readTls(s, 5000), clock.now(), 1); };
    const to = (id: string) => hq.store.db.prepare(`SELECT kind, body, priority FROM messages WHERE to_identity = ? AND id LIKE 'probe-shop/t-%' ORDER BY created_at`).all(id) as { kind: string; body: string; priority: string }[];
    const round = async (ms: number) => { clock.advance(ms); await hq.probes.tick(); await until(() => !hq.probes.ctx.inflight.size); };
    await round(0);
    assert.equal(to('rotem').length, 1);
    assert.equal(to('rotem')[0]!.kind, 'probe_anomaly');
    assert.equal(to('rotem')[0]!.priority, 'now');
    assert.match(to('rotem')[0]!.body, /old-ca root \(CA\): פגה/);
    assert.equal(to('eli').length, 1);
    assert.match(to('rotem')[0]!.body, /cc שלא קיים ב-org\.yaml ולא קיבל: nobody/);
    await round(DAY / 2);
    assert.equal(reads, 1);
    down = true;
    await round(DAY / 2);
    for (let i = 0; i < 4; i++) await round(RETRY_MS);
    assert.equal(reads, 4, 'three tries, then back to once a day');
    // One not told yet, under a source that is wholly out and was told, doesn't keep the fast retries going.
    const key = 'probes.tls_expiry.shop/t', kept = hq.store.getMeta(key)!, b = (told: boolean) => ({ since: 0, tries: 1, told, error: 'x' });
    hq.store.setMeta(key, JSON.stringify({ open: {}, blind: { cluster: b(true), 'cluster:kubelet:n1': b(false) } }));
    await round(RETRY_MS);
    assert.equal(reads, 4);
    hq.store.setMeta(key, kept);
    // The urgent one comes back daily, also while its source isn't read, and once more after it reads again.
    const told = (re: RegExp) => to('rotem').filter((m) => re.test(m.body)).length;
    assert.deepEqual([told(/old-ca root \(CA\): פגה/), told(/לא מצליח לקרוא/)], [2, 1]);
    down = false;
    await round(DAY);
    assert.deepEqual([told(/old-ca root \(CA\): פגה/), told(/לא מצליח לקרוא/), told(/נקראו שוב/)], [3, 1, 1]);
    assert.deepEqual([wakesFor(hq, '%-reads-%'), wakesFor(hq, '%-blind-%')], [{ waits: 2, wakes: 0 }, { waits: 0, wakes: 2 }], 'the lead and the cc');
    down = true;
    await round(DAY);
    const sum = hq.probes.summary().find((x) => x.key === 'shop/t') as Record<string, unknown>;
    assert.equal((sum.unread as unknown[]).length, 1);
    assert.equal((hq.store.db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'probe.result' AND data LIKE '%BEGIN CERT%'`).get() as { n: number }).n, 0);
  } finally { await env.cleanup(); }
});
