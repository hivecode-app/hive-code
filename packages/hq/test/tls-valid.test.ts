import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcp, type AddressInfo, type Server as TcpServer } from 'node:net';
import { createSecureContext, createServer, type SecureContext } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv, until } from './helpers.ts';
import { parseCharterProbes, registerProbeKinds, type ProbeSpec } from '../src/probes.ts';
import { RETRY_MS, pending, readServed, runTlsValid, tlsValidKind, validRound, type Served, type TlsValidSpec, type ValidState } from '../src/tls-valid.ts';

registerProbeKinds([tlsValidKind]);

const DAY = 86_400_000, NAME = 'api.shop.test';
const charter = (entry: string) => `---\nmonitoring:\n  - ${entry}\n---\n# shop\n`;
const probe = (entry: string): ProbeSpec & { tls_valid?: TlsValidSpec } => parseCharterProbes('shop', charter(entry))[0]!;
const EMPTY: ValidState = { wrong: {}, out: {} };

let dir: string, trusted: SecureContext;
const pem = (n: string) => readFileSync(join(dir, n), 'utf8');
const ssl = (...a: string[]) => execFileSync('openssl', a, { cwd: dir, stdio: 'pipe' });
const KEY = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
const ca = (name: string) => ssl('req', '-x509', ...KEY, '-keyout', `${name}.key`, '-out', `${name}.pem`, '-days', '3650', '-subj', `/CN=${name}`);
function leaf(name: string, by: string, days: number, cn: string, san: string): void {
  writeFileSync(join(dir, `${name}.ext`), `subjectAltName=DNS:${san}\n`);
  ssl('req', ...KEY, '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${cn}`);
  ssl('x509', '-req', '-in', `${name}.csr`, '-CA', `${by}.pem`, '-CAkey', `${by}.key`, '-CAcreateserial', '-out', `${name}.pem`, '-days', String(days), '-extfile', `${name}.ext`);
}
const servers: TcpServer[] = [];
async function listen(s: TcpServer): Promise<number> {
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
}
const context = (name: string) => createSecureContext({ key: pem(`${name}.key`), cert: pem(`${name}.pem`) });
/** An ingress: `name`'s certificate for its SNI, its default one for any other or none. */
async function serve(name: string, cn = NAME): Promise<number> {
  const s = createServer({ key: pem('default.key'), cert: pem('default.pem'), SNICallback: (sni, cb) => cb(null, context(sni === cn ? name : 'default')) }, (c) => c.end());
  s.on('tlsClientError', () => {});
  return listen(s);
}
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'tls-valid-'));
  ca('good-ca'); ca('strange-ca');
  leaf('fine', 'good-ca', 90, NAME, NAME);
  leaf('wild', 'good-ca', 90, 'x', '*.shop.test');
  leaf('strange', 'strange-ca', 90, NAME, NAME);
  leaf('other', 'good-ca', 90, NAME, 'other.test');  // the CN alone matches
  leaf('soon', 'good-ca', 5, NAME, NAME);
  ssl('req', '-x509', ...KEY, '-keyout', 'default.key', '-out', 'default.pem', '-days', '365', '-subj', '/CN=TRAEFIK DEFAULT CERT', '-addext', 'subjectAltName=DNS:abc.traefik.default');
  trusted = createSecureContext({ ca: pem('good-ca.pem') });
});
after(() => { for (const s of servers) s.close(); rmSync(dir, { recursive: true, force: true }); });

const read = (port: number, now = Date.now(), timeoutMs = 5000, servername = NAME, ctx: SecureContext | undefined = trusted) => readServed({ host: '127.0.0.1', port, servername }, 14, timeoutMs, now, ctx);
const faults = (r: Served) => { assert.ok(!('error' in r), JSON.stringify(r)); return Object.keys(r.faults).sort(); };

test('tls_valid: the charter entry, its defaults and what makes it unsupported', () => {
  const p = probe(`{id: t, tls_valid: {endpoints: [{host: ${NAME}}, {host: 10.0.0.1, servername: ${NAME}}, {host: "2001:db8::1", port: 8443, servername: ${NAME}}]}, cc: dana}`);
  assert.equal(p.kind, 'tls_valid', p.reason);
  assert.deepEqual(p.tls_valid, { endpoints: [{ host: NAME, port: 443, servername: NAME }, { host: '10.0.0.1', port: 443, servername: NAME }, { host: '2001:db8::1', port: 8443, servername: NAME }], minDays: 14, cc: ['dana'] });
  assert.equal(p.everyMs, 3_600_000);
  assert.equal(probe(`{id: t, tls_valid: {endpoints: [{host: ${NAME}}]}, min_days: 20}`).tls_valid!.minDays, 20);
  const bad = (e: string) => { const x = probe(e); assert.equal(x.kind, 'unsupported', e); return x.reason!; };
  assert.match(bad('{id: t, tls_valid: {endpoints: [{host: 10.0.0.1}]}}'), /servername/);
  assert.match(bad(`{id: t, tls_valid: {endpoints: [{host: ${NAME}, servername: 10.0.0.1}]}}`), /servername/);
  for (const e of ['{}', '{endpoints: []}', '{endpoints: ["a:443"]}', '{endpoints: [null]}', '{endpoints: [{host: a, sni: b}]}', '{endpoints: [{host: a}], x: 1}']) assert.match(bad(`{id: t, tls_valid: ${e}}`), /endpoints/);
  assert.match(bad('{id: t, tls_valid: {endpoints: [{host: a, port: 70000}]}}'), /פורט/);
  assert.match(bad('{id: t, tls_valid: {endpoints: [{host: a}]}, min_days: soon}'), /min_days/);
  assert.equal(probe('{id: t, tls_valid: {endpoints: [{host: a}]}, prod: false}').prod, false);
  assert.match(bad("{id: t, tls_valid: {endpoints: [{host: a}]}, prod: 'no'}"), /prod/);
});

test('tls_valid: a certificate an ordinary client accepts, at an IP, by the name sent in the SNI', async () => {
  assert.deepEqual(faults(await read(await serve('fine'))), []);
  assert.deepEqual(faults(await read(await serve('wild'))), []);
});

test('tls_valid: an unknown CA, a name that is not in it, the default certificate, one that is about to run out or has', async () => {
  const strange = await read(await serve('strange'));
  assert.deepEqual(faults(strange), ['chain']);
  assert.match((strange as { cert: string }).cert, /^"api\.shop\.test" \(הנפיק strange-ca, עד /);
  const other = await read(await serve('other'));
  assert.deepEqual(faults(other), ['name']);
  assert.match(JSON.stringify(other), /לא מתאימה לשם api\.shop\.test. השמות שבה: other\.test/);
  assert.deepEqual(faults(await read(await serve('fine'), Date.now(), 5000, 'gone.shop.test')), ['chain', 'default', 'name']);
  const soon = await serve('soon');
  assert.deepEqual(faults(await read(soon)), ['soon']);
  assert.match(JSON.stringify(await read(soon)), /כנראה החידוש נכשל/);
  assert.deepEqual(faults(await read(soon, Date.now() + 6 * DAY)), ['expired']);
});

test('tls_valid: the CAs are the system\'s: a certificate of a CA made here is not trusted by default', async () => {
  const r = await readServed({ host: '127.0.0.1', port: await serve('fine'), servername: NAME }, 14, 5000, Date.now());
  assert.deepEqual(faults(r), ['chain']);
});

test('tls_valid: refused, silent and cut off are no answer, not a wrong certificate', async () => {
  const gone = createTcp(), port = await listen(gone);
  await new Promise<void>((r) => gone.close(() => r()));
  assert.match((await read(port) as { error: string }).error, /ECONNREFUSED/);
  assert.match((await read(await listen(createTcp(() => {})), Date.now(), 200) as { error: string }).error, /לא ענה/);
  assert.ok('error' in await read(await listen(createTcp((c) => c.destroy()))));
});

test('tls_valid: told after fail_after in a row, again when what is wrong changes, and closed by a good certificate only', () => {
  const way = { at: '10.0.0.1:443', servername: NAME, direct: true };
  const w = (...f: string[]): Served => ({ ...way, cert: '"x"', code: null, faults: Object.fromEntries(f.map((x) => [x, x])) }), out: Served = { ...way, error: 'ECONNREFUSED' };
  let state = EMPTY, now = 0;
  const step = (r: Served, prod = true) => { const x = validRound('shop/t', state, [r], 3, prod, ++now); state = x.state; return x.messages.map((m) => `${m.event}${m.urgent ? '!' : ''}`); };
  assert.deepEqual(step(w('chain')), []);
  assert.ok(pending(state));
  assert.deepEqual(step(w()), [], 'a single bad read is told to nobody');
  assert.ok(!pending(state));
  assert.deepEqual([step(w('chain')), step(w('chain')), step(w('chain')), step(w('chain'))], [[], [], ['probe.anomaly!'], []]);
  // No answer is its own count: the wrong certificate stays open under it.
  assert.deepEqual([step(out), step(out), step(out), step(out)], [[], [], ['probe.blind'], []]);
  assert.ok(!pending(state));
  assert.deepEqual(step(w('chain')), ['probe.reads']);
  assert.deepEqual(step(w()), ['probe.recovered']);
  // Running out isn't urgent; for one read in a rollout it is another certificate, and that alone isn't told.
  assert.deepEqual([step(w('soon')), step(w('soon')), step(w('soon'))], [[], [], ['probe.anomaly']]);
  assert.deepEqual([step(w('default', 'name')), step(w('soon'))], [[], []]);
  assert.deepEqual([step(w('expired')), step(w('expired')), step(w('expired'))], [[], [], ['probe.anomaly!']]);
  state = EMPTY;
  assert.deepEqual([step(w('name'), false), step(w('name'), false), step(w('name'), false)], [[], [], ['probe.anomaly']], 'prod: false');
  // Another fault each time is as wrong as the same one.
  state = EMPTY;
  assert.deepEqual([step(w('expired')), step(w('name')), step(w('soon')), step(w('name'))], [[], [], ['probe.anomaly'], []]);
  state = EMPTY;
  assert.deepEqual([step(w('expired')), step(w('name')), step(w('expired')), step(w('name'))], [[], [], ['probe.anomaly!'], []]);
  // Untold, and then no answer: the retries end once that is told.
  state = EMPTY;
  for (const r of [w('name'), out, out, out]) step(r);
  assert.ok(!pending(state));
});

test('tls_valid: urgent when the name itself is wrong or every address of its own is, not when one of them is', () => {
  const W = (host: string, wrong: boolean, servername = NAME): Served => ({ at: host, servername, direct: host !== servername, cert: '"x"', code: wrong ? 'CODE' : null, faults: wrong ? { chain: 'c' } : {} });
  const told = (r: Served[], prev = EMPTY) => validRound('shop/t', prev, r, 1, true, 1);
  const one = told([W(NAME, false), W('10.0.0.1', true), W('10.0.0.2', false)]);
  assert.deepEqual(one.messages.map((m) => m.urgent), [false]);
  assert.match(one.messages[0]!.body, /^shop\/t: לקוח שמנסה את הכתובת הזו מקבל סירוב, ועובר לאחרת אם יש לו\..*api\.shop\.test/);
  assert.match(one.messages[0]!.body, /מה לא תקין: c \[CODE\]$/m);
  const both = told([W(NAME, false), W('10.0.0.1', true), W('10.0.0.2', true)], one.state);
  assert.deepEqual(both.messages.map((m) => m.urgent), [true]);
  assert.match(both.messages[0]!.body, /לקוחות לא יכולים להתחבר ל-api\.shop\.test בדרך הזו: 2 כתובות[^]*- 10\.0\.0\.1:[^]*- 10\.0\.0\.2:/);
  assert.deepEqual(told([W(NAME, true), W('10.0.0.1', false), W('10.0.0.2', false)]).messages.map((m) => m.urgent), [true]);
  // Two names are two messages, each by its own ways.
  const two = told([W('a.test', true, 'a.test'), W('10.0.0.1', true, 'b.test'), W('10.0.0.2', false, 'b.test')]);
  assert.deepEqual(two.messages.map((m) => m.urgent), [true, false]);
  assert.equal(new Set(two.messages.map((m) => m.id)).size, 2);
  const here = told([{ at: 'a', servername: 'a', direct: false, error: 'x', here: true }]).messages;
  assert.match(here[0]!.body, /במכונה של hq ולא בכתובות/);
});

test('tls_valid in hq: every hour, a failure is tried again soon, and the message says where, what was served and what is wrong', async () => {
  const good = await serve('fine'), stray = await serve('fine', 'nobody.test'), gone = createTcp(), closed = await listen(gone);
  await new Promise<void>((r) => gone.close(() => r()));
  const env = await makeEnv({ projects: { shop: charter(`{id: t, tls_valid: {endpoints: [${[good, stray, closed].map((p) => `{host: 127.0.0.1, port: ${p}, servername: ${NAME}}`).join(', ')}]}, cc: [eli]}`) } });
  const { hq, clock } = env;
  try {
    clock.advance(Date.now() - clock.now());
    let reads = 0;
    hq.probes.run = (p) => { reads++; return runTlsValid(p, clock.now(), trusted); };
    const to = (id: string) => hq.store.db.prepare(`SELECT kind, body, priority FROM messages WHERE to_identity = ? AND id LIKE 'probe-shop/t-%' AND id NOT LIKE 'probe-shop/t-dev%'`).all(id) as { kind: string; body: string; priority: string }[];
    const round = async (ms: number) => { clock.advance(ms); await hq.probes.tick(); await until(() => !hq.probes.ctx.inflight.size); };
    await round(0);
    await round(RETRY_MS);
    assert.equal(to('rotem').length, 0);
    await round(RETRY_MS);
    const [bad, out, ...rest] = to('rotem').sort((a) => a.body.includes('בלי תשובה') ? 1 : -1);
    assert.equal(rest.length, 0);
    assert.equal(bad!.priority, 'next', 'one address of three');
    assert.match(bad!.body, new RegExp(`- 127\\.0\\.0\\.1:${stray} \\(בשם api\\.shop\\.test\\): הוגשה "TRAEFIK DEFAULT CERT" .*תעודת ברירת המחדל.*לא מתאימה לשם.*\\[DEPTH_ZERO_SELF_SIGNED_CERT\\]`));
    assert.ok(!bad!.body.includes(`:${good} `) && !bad!.body.includes(`:${closed} `));
    assert.equal(out!.priority, 'next');
    assert.match(out!.body, new RegExp(`:${closed} .*ECONNREFUSED.*3 ניסיונות`));
    assert.equal(to('eli').length, 2);
    await round(RETRY_MS);
    assert.equal(reads, 3, 'told: back to once an hour');
    await round(3_600_000);
    assert.equal(reads, 4);
    assert.equal(to('rotem').length, 2);
    const sum = hq.probes.summary().find((x) => x.key === 'shop/t') as Record<string, unknown>;
    assert.equal((sum.wrong as unknown[]).length, 1);
    assert.equal((sum.unread as unknown[]).length, 1);
    // `prod: false` from the charter reaches the message.
    hq.probes.probes = parseCharterProbes('shop', charter(`{id: t-dev, prod: false, fail_after: 1, tls_valid: {endpoints: [{host: 127.0.0.1, port: ${stray}, servername: ${NAME}}]}}`));
    await round(0);
    assert.deepEqual(hq.store.db.prepare(`SELECT priority FROM messages WHERE id LIKE 'probe-shop/t-dev-%'`).all().map((m) => (m as { priority: string }).priority), ['later']);
  } finally { await env.cleanup(); }
});
