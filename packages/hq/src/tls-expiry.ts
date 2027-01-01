// `tls_expiry`: which certificates, and known expiry dates, are about to run out? On 22/12/2026 at 15:00 the self-signed CA and the
// broker certificate of the shared Kafka ran out together; the date had been written in a survey two months before, no task was
// opened, and a service fell with thousands of deliveries (task 3604). Observe-only, once a day.
// What it reads, each a source of its own (the charter names them, dir-0050):
// - `endpoints: [host:port]`: a TLS handshake from hq's machine, any port (a broker, a database, an apiserver, a site). The whole
//   chain the server sends counts, not only the leaf, and an untrusted or expired chain is read like any other. Not STARTTLS.
// - `http_probes: true`: the address of every `http:` probe on https, in all the charters, as an endpoint: a site added there is read here
//   too, with nothing to write twice.
// - `local_files: [path]`: files on hq's own machine (`~/` allowed), a certificate inside a JSON too: a CA a tool of ours carries.
// - `cluster: root@<master>`: one read-only ssh that runs CLUSTER_READER there: every certificate in every Secret and ConfigMap (a
//   kubeconfig inside one too), the serving certificate of each node's kubelet, and `files` (globs on the master, k3s's own by
//   default). Only certificates leave the machine, never a private key or another value.
// - `pods: [{ns, from: deploy/x, path, container?}]`: a certificate baked into an image, `cat` in a running pod. A CA a client carries is
//   in no handshake: that is what broke on 22/12.
// - `dates: {name: {expires, why}}`: what can't be read (a token, a store certificate, a contract), its date written by hand.
// `warn_days` (30 and 7 by default): one message per certificate as it crosses each, and one when it runs out; from
// the last threshold it is urgent and told again every day until it is replaced. A certificate that is
// renewed by itself is not told in its normal window: it is late only past RENEW_LATE of the time its renewer leaves it (cert-manager
// and ACME: a third of its life; CloudNativePG: 7 days; `renewed: {place: {before, why}}` for another one).
// `ignore: {place: why}`: a place whose certificate doesn't matter (left over, unused). `*` matches anything in both.
// One certificate in many places is one line with all of them. Known by its fingerprint: replaced everywhere, it closes with a note;
// left in one place, it stays open there.
// A source that didn't answer is never read as "nothing expires": after `fail_after` tries, RETRY_MS apart, it is told once, with what
// isn't seen, and once more when it reads again. A certificate of it that is open stays open.
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { connect, type ConnectionOptions } from 'node:tls';
import { isIP } from 'node:net';
import { pre } from '@company/shared';
import { q, type SshRun } from './nodes.ts';
import { probeSsh } from './probe-ssh.ts';
import { charterTime, isIdentityId, parseDuration, stringList, type ProbeContext, type ProbeKind, type ProbeOutcome, type ProbeSpec } from './probes.ts';

const DAY = 86_400_000;
export const WARN_DAYS = [30, 7];
/** A source that didn't answer is tried again after this, not a day later, until it is told. */
export const RETRY_MS = 10 * 60_000;
/** An urgent one is told again daily until it is replaced. Under a day, as a reading may come a little early. */
const REPEAT_MS = 20 * 3_600_000;
/** A certificate renewed by itself is late when less than this part of its renewal window is left. */
const RENEW_LATE = 0.75;
/** A certificate that lives no longer than this is renewed by software (ACME: 90 days at most), a third of its life before the end. */
export const SHORT_LIFE_DAYS = 100;
const CNPG_WINDOW_DAYS = 7;
export const K3S_FILES = ['/var/lib/rancher/k3s/server/tls/*.crt', '/var/lib/rancher/k3s/server/tls/etcd/*.crt', '/var/lib/rancher/k3s/agent/*.crt'];

export interface PodFile { ns: string; from: string; container: string | null; path: string }
export interface TlsExpirySpec {
  endpoints: string[];
  httpProbes: boolean;
  localFiles: string[];
  cluster: string | null;
  identityFile: string | null;
  files: string[];
  pods: PodFile[];
  dates: Record<string, { at: number; why: string }>;
  /** Days before the end, the largest first. */
  warnDays: number[];
  renewed: Record<string, { days: number; why: string }>;
  ignore: Record<string, string>;
  cc: string[];
}
type Probe = ProbeSpec & { tls_expiry?: TlsExpirySpec };

/** Where a certificate was seen. `src` is the source it was read from: `endpoint:…`, `cluster:…`, `date:…`. */
export interface Place { place: string; src: string; by?: 'cert-manager' | 'cnpg' | null }
export interface Expiring { id: string; name: string; until: number; lifeDays: number | null; ca: boolean; places: Place[] }
/** `place`: as a certificate read there would be named, so `ignore` takes it out by the same name. */
export interface TlsReading { certs: Expiring[]; unread: { src: string; error: string; place?: string | null }[] }

/** Runs on the master with its own python3 (stdlib only): argv[1] is {files, pods}. A JSON line per certificate, and one per source it
 *  couldn't read. A source with nothing in it is unread too: a glob that stopped matching must not look like "nothing expires". */
export const CLUSTER_READER = String.raw`
import base64, glob, json, re, socket, ssl, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
PEM = re.compile(rb'-----BEGIN (?:TRUSTED )?CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END (?:TRUSTED )?CERTIFICATE-----')
B64 = re.compile(rb'[A-Za-z0-9+/]{300,}={0,2}')
cfg = json.loads(sys.argv[1])
def pems(b, depth=0):
    b = b.replace(b'\\r', b'').replace(b'\\n', b'\n')  # inside a JSON or an env value
    out = [m.decode() for m in PEM.findall(b)]
    if depth < 2:
        for m in B64.findall(b):
            try: x = base64.b64decode(m + b'=' * (-len(m) % 4))
            except Exception: continue
            if b'-----BEGIN' in x: out += pems(x, depth + 1)
    return out
def markers(b): return b.count(b'-----BEGIN CERTIFICATE') + b.count(b'-----BEGIN TRUSTED CERTIFICATE')
def say(**k): sys.stdout.write(json.dumps(k) + '\n')
def bad(src, e, place=None): say(src=src, error=str(e).strip()[-300:] or 'no output', place=place)
def run(*a, timeout=60):
    r = subprocess.run(a, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if r.returncode: raise Exception(r.stderr.decode(errors='replace') or 'exit %d' % r.returncode)
    return r.stdout
def objects(kind):
    src = 'cluster:' + kind + 's'
    try:
        args = ['kubectl', 'get', kind + 's', '-A', '-o', 'json']
        if kind == 'secret': args += ['--field-selector', 'type!=helm.sh/release.v1']
        items = json.loads(run(*args))['items']
        if not items: return bad(src, 'empty list')
    except Exception as e: return bad(src, e)
    for it in items:
        m = it['metadata']
        an, lb = m.get('annotations') or {}, m.get('labels') or {}
        by = 'cert-manager' if 'cert-manager.io/certificate-name' in an else 'cnpg' if lb.get('app.kubernetes.io/managed-by') == 'cloudnative-pg' else None
        data = [(k, v, kind == 'secret') for k, v in (it.get('data') or {}).items()] + [(k, v, True) for k, v in (it.get('binaryData') or {}).items()]
        for k, v, b64 in data:
            place = '%s:%s/%s/%s' % (kind, m['namespace'], m['name'], k)
            try: b = base64.b64decode(v) if b64 else v.encode()
            except Exception as e: bad(src + ':' + place, e, place); continue
            found = pems(b)
            for p in found: say(src=src, place=place, by=by, pem=p)
            if not b: continue
            if markers(b) > len(found): bad(src + ':' + place, 'a certificate marker with no certificate in it', place); continue
            if found: continue
            # Said, not sent: what is not PEM may as well be a private key.
            if k.endswith(('.jks', '.p12', '.pfx')) or b[:4] == b'\xfe\xed\xfe\xed': bad(src + ':' + place, 'keystore: its certificates need its password', place)
            elif b[:2] == b'\x30\x82' and int.from_bytes(b[2:4], 'big') + 4 == len(b): bad(src + ':' + place, 'binary DER (a certificate, a keystore or a key): only PEM is read', place)
objects('secret')
objects('configmap')
try:
    nodes = json.loads(run('kubectl', 'get', 'nodes', '-o', 'json'))['items']
    if not nodes: raise Exception('empty list')
except Exception as e: bad('cluster:kubelet', e); nodes = []
def kubelet(n):
    name = n['metadata']['name']
    src = 'cluster:kubelet:' + name
    try:
        ips = [a['address'] for a in n['status']['addresses'] if a['type'] == 'InternalIP']
        ip = next((i for i in ips if ':' not in i), ips[0])
        ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
        with socket.create_connection((ip, 10250), 10) as s, ctx.wrap_socket(s) as t: der = t.getpeercert(True)
        say(src=src, place='kubelet:' + name, pem=ssl.DER_cert_to_PEM_cert(der))
    except Exception as e: bad(src, e, 'kubelet:' + name)
with ThreadPoolExecutor(8) as x: list(x.map(kubelet, nodes))
for g in cfg['files']:
    src, seen = 'cluster:file:' + g, 0
    for f in sorted(glob.glob(g)):
        try:
            with open(f, 'rb') as h: b = h.read()
            found = pems(b)
            if not found or markers(b) > len(found): bad(src + ':file:' + f, 'a file with no certificate, or a broken one', 'file:' + f)
        except Exception as e: bad(src + ':file:' + f, e, 'file:' + f); continue
        for p in found: seen += 1; say(src=src, place='file:' + f, pem=p)
    if not seen: bad(src, 'no certificate in ' + g, 'file:' + g)
for d in cfg['pods']:
    place = 'pod:%s/%s:%s' % (d['ns'], d['from'], d['path'])
    src = 'cluster:' + place
    try:
        b = run('kubectl', '-n', d['ns'], 'exec', d['from'], *(['-c', d['container']] if d['container'] else []), '--', 'cat', d['path'], timeout=30)
        found = pems(b)
        for p in found: say(src=src, place=place, pem=p)
        if not found or markers(b) > len(found): raise Exception('no certificate, or a broken one, in ' + d['path'])
    except Exception as e: bad(src, e, place)
say(done=True)
`;

const PEM = /-----BEGIN (?:TRUSTED )?CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END (?:TRUSTED )?CERTIFICATE-----/g;

const daysLeft = (until: number, now: number): number => (until - now) / DAY;
export const errorText = (e: unknown): string => ((e as NodeJS.ErrnoException)?.code ? `${(e as NodeJS.ErrnoException).code}: ` : '') + String((e as Error)?.message ?? e).trim().split('\n').slice(-2).join(' ').slice(0, 300);

/** In place of the addresses of `http_probes` when the charters have none: unread, not "nothing expires". */
const NO_SITES = 'http_probes';
/** The certificates a server sends, in DER, the leaf first. Whatever the client thinks of them, and also when the server then ends the
 *  handshake (a client certificate it asked for): they were already sent. */
export function readEndpoint(target: string, timeoutMs: number): Promise<{ certs: Buffer[] } | { error: string }> {
  const at = parseEndpoint(target);
  if (!at) return Promise.resolve({ error: target === NO_SITES ? 'אין באמנות אף probe של http על https' : 'לא כתובת של host:port' });
  return handshake({ ...at, ...(isIP(at.host) ? {} : { servername: at.host }) }, timeoutMs);
}

/** One TLS handshake that never refuses the server's certificates. `broke`: why it didn't end, though they were sent. `chain`: why
 *  they don't lead to a CA of `opts` (null: they do), meaningless when it broke. The name is the caller's to check (tls-valid.ts). */
export function handshake(opts: ConnectionOptions, timeoutMs: number): Promise<{ certs: Buffer[]; broke: string | null; chain: string | null } | { error: string }> {
  return new Promise((res) => {
    const s = connect({ ...opts, rejectUnauthorized: false, checkServerIdentity: () => undefined });
    let done = false;
    const end = (error: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const certs: Buffer[] = [], seen = new Set<string>();
      try {
        for (let c = s.getPeerCertificate(true); c?.raw && !seen.has(c.fingerprint256); c = c.issuerCertificate) { seen.add(c.fingerprint256); certs.push(c.raw); }
      } catch { /* no handshake */ }
      const chain = s.authorized ? null : String(s.authorizationError ?? 'UNKNOWN');
      s.destroy();
      res(certs.length ? { certs, broke: error, chain } : { error: error ?? 'השרת לא שלח תעודה' });
    };
    const timer = setTimeout(() => end(`לא ענה תוך ${Math.round(timeoutMs / 1000)} שניות`), timeoutMs);
    s.once('secureConnect', () => end(null));
    s.on('error', (e) => end(errorText(e)));
    s.once('close', () => end('החיבור נסגר לפני שנשלחה תעודה'));
  });
}

export function parseEndpoint(s: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9a-fA-F:]+)\]|([A-Za-z0-9][A-Za-z0-9.-]*)):(\d{1,5})$/.exec(s);
  const port = m ? Number(m[3]) : 0;
  return m && port > 0 && port < 65_536 ? { host: m[1] ?? m[2]!, port } : null;
}

/** One reading of everything the charter names. Each source fails on its own. */
export async function readTls(s: TlsExpirySpec, timeoutMs: number, ssh: SshRun = probeSsh, endpointTimeoutMs = 15_000): Promise<TlsReading> {
  const certs = new Map<string, Expiring>();
  const unread: TlsReading['unread'] = [];
  const add = (raw: string | Buffer, p: Place) => {
    let c: X509Certificate;
    try { c = new X509Certificate(raw); } catch (e) { unread.push({ src: `${p.src}:${p.place}`, error: `תעודה שלא נקראת: ${errorText(e)}`, place: p.place }); return; }
    const until = Date.parse(c.validTo), from = Date.parse(c.validFrom);
    const x = certs.get(c.fingerprint256) ?? { id: c.fingerprint256, name: certName(c), until, lifeDays: (until - from) / DAY, ca: c.ca, places: [] };
    if (!x.places.some((y) => y.place === p.place)) x.places.push(p);
    certs.set(x.id, x);
  };
  await Promise.all([
    ...s.endpoints.map(async (e) => {
      const r = await readEndpoint(e, endpointTimeoutMs), src = `endpoint:${e}`;
      if ('error' in r) unread.push({ src, error: r.error, place: e });
      else for (const c of r.certs) add(c, { place: e, src });
    }),
    ...s.localFiles.map(async (f) => {
      const place = `local:${f}`;
      try {
        const text = (await readFile(f.replace(/^~(?=\/)/, homedir()), 'utf8')).replaceAll('\\r', '').replaceAll('\\n', '\n'), found = text.match(PEM);
        if (!found) throw new Error('אין בקובץ תעודה');
        for (const c of found) add(c, { place, src: place });
        if (text.match(/-----BEGIN (?:TRUSTED )?CERTIFICATE/g)!.length > found.length) throw new Error('יש בקובץ תעודה פגומה');
      } catch (e) { unread.push({ src: place, error: errorText(e), place }); }
    }),
    (async () => {
      if (!s.cluster) return;
      const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', ...(s.identityFile ? ['-i', s.identityFile] : []),
        s.cluster, `python3 -I - ${q(JSON.stringify({ files: s.files, pods: s.pods }))}`];
      let done = false;
      try {
        for (const line of (await ssh(args, CLUSTER_READER, timeoutMs)).split('\n').filter(Boolean)) {
          const o = JSON.parse(line) as { done?: true; src: string; error?: string; place: string | null; pem: string; by?: Place['by'] };
          if (o.done) done = true;
          else if (o.error != null) unread.push({ src: o.src, error: o.error, place: o.place });
          else add(o.pem, { place: o.place!, src: o.src, ...(o.by ? { by: o.by } : {}) });
        }
        if (!done) unread.push({ src: 'cluster', error: 'הקריאה נקטעה באמצע' });
      } catch (e) { unread.push({ src: 'cluster', error: `ssh אל ${s.cluster}: ${errorText(e)}` }); }
    })(),
  ]);
  for (const [name, d] of Object.entries(s.dates)) certs.set(`date:${name}`, { id: `date:${name}`, name, until: d.at, lifeDays: null, ca: false, places: [{ place: d.why, src: `date:${name}` }] });
  return { certs: [...certs.values()], unread };
}

export const certName = (c: X509Certificate): string => {
  const f = (k: string) => new RegExp(`^${k}=(.+)$`, 'm').exec(c.subject ?? '')?.[1];
  return f('CN') ?? c.subjectAltName?.split(',')[0]?.replace(/^DNS:/, '') ?? f('O') ?? '(בלי שם)';
};

const glob = (pattern: string, s: string): boolean => new RegExp(`^${pattern.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(s);

/** The spec with the https addresses of the charters' own http probes added to its endpoints (`http_probes`). */
export function withHttpProbes(s: TlsExpirySpec, probes: ProbeSpec[]): TlsExpirySpec {
  if (!s.httpProbes) return s;
  const sites = probes.filter((p) => p.kind === 'http' && p.url?.startsWith('https:')).flatMap((p) => {
    try { const u = new URL(p.url!); return [`${u.hostname}:${u.port || 443}`]; } catch { return []; }
  });
  return { ...s, endpoints: [...new Set([...s.endpoints, ...(sites.length ? sites : [NO_SITES])])] };
}

/** The days before the end at which this certificate is told, the largest first. */
export function thresholds(s: TlsExpirySpec, c: Expiring): number[] {
  const own = c.places.map((p) => Object.entries(s.renewed).find(([k]) => glob(k, p.place))?.[1].days);
  // The same certificate renewed in one place and copied by hand to another: the copy isn't renewed, so it is told as one that isn't.
  const windows = c.places.map((p, i) => own[i] ?? (p.by === 'cnpg' ? CNPG_WINDOW_DAYS : c.lifeDays != null && (p.by === 'cert-manager' || c.lifeDays <= SHORT_LIFE_DAYS) ? c.lifeDays / 3 : null));
  const window = windows.includes(null) ? null : Math.max(...windows as number[]);
  return [...new Set(s.warnDays.map((d) => window == null ? d : Math.min(d, window * RENEW_LATE)))].sort((a, b) => b - a);
}

/** 0: far. 1..n: past that many of its thresholds. n+1: run out. */
export function levelOf(s: TlsExpirySpec, c: Expiring, now: number, t: number[] = thresholds(s, c)): number {
  return c.until <= now ? t.length + 1 : t.filter((d) => daysLeft(c.until, now) <= d).length;
}

/** What is open: the certificates told (and when last), by fingerprint, and the sources that don't answer. In meta, so a restart doesn't tell it again. */
export interface TlsState {
  open: Record<string, { level: number; told: number; warn: number[]; cert: Expiring }>;
  blind: Record<string, { since: number; tries: number; told: boolean; error: string }>;
}
export interface TlsMessage { id: string; anomaly: boolean; urgent: boolean; low?: boolean; body: string; event: string }

const dateFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const when = (ts: number): string => dateFmt.format(ts).replace(',', '');
export const left = (until: number, now: number): string => {
  const d = Math.floor(Math.abs(daysLeft(until, now)));
  const text = d === 0 ? 'פחות מיום' : d === 1 ? 'יום' : d === 2 ? 'יומיים' : `${d} ימים`;
  return until <= now ? `פגה ב-${when(until)}, לפני ${text}` : `פגה ב-${when(until)}, בעוד ${text}`;
};
const MAX_PLACES = 8;
const line = (c: Expiring, now: number): string => {
  const places = c.places.map((p) => p.place);
  return `- ${c.name}${c.ca ? ' (CA)' : ''}: ${left(c.until, now)}. ${c.id.startsWith('date:') ? '' : 'איפה: '}${places.slice(0, MAX_PLACES).join(', ')}${places.length > MAX_PLACES ? ` ועוד ${places.length - MAX_PLACES}` : ''}`;
};

/** One reading against what is open. */
export function tlsRound(key: string, s: TlsExpirySpec, prev: TlsState, r: TlsReading, failAfter: number, now: number): { state: TlsState; messages: TlsMessage[]; due: Expiring[] } {
  const ignored = (place: string) => Object.keys(s.ignore).some((k) => glob(k, place));
  const certs = r.certs.map((c) => ({ ...c, places: c.places.filter((p) => !ignored(p.place)) })).filter((c) => c.places.length);
  const unread = r.unread.filter((u) => !ignored(u.src) && !(u.place && ignored(u.place)));
  const messages: TlsMessage[] = [];
  const state: TlsState = { open: {}, blind: {} };
  const due: Expiring[] = [], tell: Expiring[] = [];
  let urgent = false;
  // The last threshold is urgent, the ones before it only warn. With one threshold, only what ran out is.
  const urgentDays = s.warnDays.length > 1 ? s.warnDays.at(-1)! : 0;
  const weigh = (c: Expiring, warn: number[]) => {
    const level = levelOf(s, c, now, warn), was = prev.open[c.id];
    if (!level && !was) return;
    const o = state.open[c.id] = { level: Math.max(level, was?.level ?? 0), told: was?.told ?? now, warn, cert: c };
    const pressing = daysLeft(c.until, now) <= urgentDays;
    if (level > (was?.level ?? 0) || (pressing && now - o.told >= REPEAT_MS)) { tell.push(c); o.told = now; urgent ||= pressing; }
  };
  const seen = new Set(certs.map((c) => c.id));
  for (const c of certs) {
    if (!levelOf(s, c, now)) continue;
    due.push(c);
    // An unread source may hold it too: its places are kept, so it doesn't close while one of them isn't seen.
    const kept = (prev.open[c.id]?.cert.places ?? []).filter((p) => hidden(`${p.src}:${p.place}`, unread) && !c.places.some((x) => x.place === p.place));
    weigh({ ...c, places: [...c.places, ...kept] }, thresholds(s, c));
  }
  // Open, and not seen because its source isn't read: its date didn't change, so it crosses its thresholds and comes back all the same.
  for (const [id, o] of Object.entries(prev.open)) if (!seen.has(id) && o.cert.places.some((p) => hidden(`${p.src}:${p.place}`, unread))) weigh(o.cert, o.warn);
  for (const l of [due, tell]) l.sort((a, b) => a.until - b.until);
  if (tell.length) messages.push({ id: `probe-${key}-${now}`, anomaly: true, urgent, event: 'probe.anomaly', body: [
    `${key}: ${tell.length === 1 ? 'תאריך תפוגה אחד קרוב או עבר' : `${tell.length} תאריכי תפוגה קרובים או שעברו`}:`,
    ...tell.map((c) => line(c, now)),
    'תעודה שפגה לא מפילה חיבור פתוח: השירות נופל כשהוא מתחבר מחדש, גם שעות אחר כך. כשמחליפים CA, מחליפים אותו גם אצל כל מי שמאמת מולו.',
    `ניטור בלבד. הודעה אחת בכל סף (${s.warnDays.join(' ו-')} ימים, ובתפוגה). ${s.warnDays.length > 1 ? 'מהסף האחרון' : 'אחרי התפוגה'} היא חוזרת כל יום, עד שהתעודה מוחלפת בכל המקומות. מי שאחראי על המקום פותח משימה עם תאריך היעד.`,
  ].join('\n') });
  const closed: string[] = [];
  for (const [id, o] of Object.entries(prev.open)) {
    if (state.open[id]) continue;
    closed.push(`- ${o.cert.name} (${o.cert.until <= now ? 'פגה' : 'הייתה פגה'} ב-${when(o.cert.until)})`);
  }
  if (closed.length) messages.push({ id: `probe-${key}-recovered-${now}`, anomaly: false, urgent: false, event: 'probe.recovered',
    body: [`${key}: ההתראה על תפוגה נסגרה, כי זה כבר לא נמצא באף מקום שנבדק (הוחלף, הוסר או יצא מהמעקב):`, ...closed].join('\n') });

  const blindNow: string[] = [];
  for (const u of unread) {
    const was = prev.blind[u.src];
    const b = state.blind[u.src] = { since: was?.since ?? now, tries: (was?.tries ?? 0) + 1, told: was?.told ?? false, error: u.error };
    if (!b.told && b.tries >= failAfter) { b.told = true; blindNow.push(u.src); }
  }
  if (blindNow.length) messages.push({ id: `probe-${key}-blind-${now}`, anomaly: true, urgent: false, event: 'probe.blind', body: [
    `${key} לא מצליח לקרוא ${blindNow.length === 1 ? 'מקור אחד' : `${blindNow.length} מקורות`}, ותעודה שפגה שם לא תיראה:`,
    ...blindNow.map((x) => `- ${x}: ${state.blind[x]!.error} (${state.blind[x]!.tries} ניסיונות, מ-${when(state.blind[x]!.since)})`),
    'זו ההודעה היחידה עד שהמקור נקרא שוב. מקור שכבר לא קיים מורידים מהאמנה.',
  ].join('\n') });
  // Under a source that is wholly unread (`cluster`), its own ones weren't tried: they stay as they were.
  const back: string[] = [];
  for (const [src, b] of Object.entries(prev.blind)) {
    if (state.blind[src]) continue;
    if (hidden(src, unread)) state.blind[src] = b;
    else if (b.told) back.push(src);
  }
  if (back.length) messages.push({ id: `probe-${key}-reads-${now}`, anomaly: false, urgent: false, event: 'probe.reads', body: `${key}: כבר לא ברשימת המקורות שלא נקראים (נקראו שוב, או הוסרו): ${back.join(', ')}.` });
  return { state, messages, due };
}

/** A source not seen in this reading: unread itself, or under one that is. */
const hidden = (src: string, unread: { src: string }[]): boolean => unread.some((u) => src === u.src || src.startsWith(`${u.src}:`));

/** The messages of a round to the monitoring lead and to `cc`, and an event for each. */
export function tellTls(p: ProbeSpec, messages: TlsMessage[], ccs: string[], ctx: ProbeContext, counts: Record<string, number>): void {
  const cc = ccs.filter((x) => x !== ctx.lead), unknownCc = cc.filter((x) => !ctx.known(x));
  for (const m of messages) {
    const body = unknownCc.length ? `${m.body}\n(cc שלא קיים ב-org.yaml ולא קיבל: ${unknownCc.join(', ')})` : m.body;
    for (const to of [ctx.lead, ...cc.filter((x) => ctx.known(x))]) {
      ctx.mailbox.tell({ msg_id: to === ctx.lead ? m.id : `${m.id}-${to}`, from: 'hq', to, kind: m.anomaly ? 'probe_anomaly' : 'system', priority: m.urgent ? 'now' : m.low ? 'later' : 'next', fyi: m.event === 'probe.recovered' || m.event === 'probe.reads', ...(m.urgent ? { urgency: 'urgent' as const } : m.low ? { urgency: 'low' as const } : {}),
        body: to === ctx.lead ? `${body}${cc.length > unknownCc.length ? `\nנשלח גם ${pre('ל', cc.filter((x) => ctx.known(x)).join(', '))}.` : ''}` : body });
    }
    ctx.store.emit(m.event, ctx.lead, { probe: p.key, ...counts });
  }
}

const metaKey = (key: string) => `probes.tls_expiry.${key}`;
const readState = (ctx: ProbeContext, key: string): TlsState => {
  try { const s = JSON.parse(ctx.store.getMeta(metaKey(key)) || 'null') as TlsState | null; if (s?.open && s.blind) return s; } catch { /* unreadable: from now */ }
  return { open: {}, blind: {} };
};

type Outcome = ProbeOutcome & { tls?: TlsReading };

/** `{place: value}` with a parsed value each. null when it isn't one, or one value isn't. */
function entries<T>(v: unknown, one: (x: unknown) => T | null): Record<string, T> | null {
  if (v == null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, T> = {};
  for (const [k, x] of Object.entries(v)) { const y = one(x); if (!k.trim() || y == null) return null; out[k.trim()] = y; }
  return out;
}
const text = (v: unknown): string | null => typeof v === 'string' && v.trim() ? v.trim() : null;
const isPath = (s: string): boolean => /^\/[^\s'"]+$/.test(s);

export const tlsExpiryKind: ProbeKind = {
  kind: 'tls_expiry',
  parse(r, h) {
    const t = r.tls_expiry as Record<string, unknown>;
    if (!t || typeof t !== 'object' || Array.isArray(t)) return { reason: 'tls_expiry הוא {endpoints, http_probes, local_files, cluster, files, pods, dates}, לפחות אחד מ-endpoints, http_probes, local_files, cluster ו-dates' };
    const extra = Object.keys(t).filter((k) => !['endpoints', 'http_probes', 'local_files', 'cluster', 'files', 'pods', 'dates'].includes(k));
    if (extra.length) return { reason: `שדה לא מוכר ב-tls_expiry: ${extra.join(', ')}` };
    const endpoints = t.endpoints == null ? [] : stringList(t.endpoints);
    if (!endpoints || !endpoints.every(parseEndpoint)) return { reason: 'endpoints היא רשימה של host:port' };
    if (t.http_probes != null && typeof t.http_probes !== 'boolean') return { reason: 'http_probes הוא true או false' };
    const httpProbes = t.http_probes === true;
    const localFiles = t.local_files == null ? [] : stringList(t.local_files);
    if (!localFiles || !localFiles.every((f) => isPath(f.replace(/^~(?=\/)/, '')) && !f.includes('*'))) return { reason: 'local_files היא רשימה של נתיבים מלאים במכונה של hq (מותר ~/, לא *)' };
    const cluster = t.cluster == null ? null : text(t.cluster);
    if (t.cluster != null && !(cluster && /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(cluster))) return { reason: 'cluster הוא יעד ssh של ה-master (root@host)' };
    const files = t.files == null ? (cluster ? K3S_FILES : []) : stringList(t.files);
    if (!files || !files.every(isPath)) return { reason: 'files היא רשימה של נתיבים מלאים על ה-master (מותר *)' };
    const pods = t.pods == null ? [] : Array.isArray(t.pods) ? t.pods.map((x): PodFile | null => {
      const p = (x ?? {}) as Record<string, unknown>;
      const name = (v: unknown) => typeof v === 'string' && /^[a-z0-9][a-z0-9.-]*$/.test(v);
      return name(p.ns) && typeof p.from === 'string' && /^(?:deploy|sts|ds|pod)\/[a-z0-9][a-z0-9.-]*$/.test(p.from) && typeof p.path === 'string' && isPath(p.path) && (p.container == null || name(p.container))
        ? { ns: p.ns as string, from: p.from, container: (p.container as string | undefined) ?? null, path: p.path } : null;
    }) : null;
    if (!pods || pods.some((p) => !p)) return { reason: 'pods: לכל אחד צריך ns, ‏from (deploy/x, sts/x, ds/x או pod/x) ו-path מלא' };
    if (!cluster && (t.files != null || pods.length)) return { reason: 'files ו-pods נקראים דרך ה-master: צריך גם cluster' };
    const dates = entries(t.dates, (x) => {
      const o = (x ?? {}) as { expires?: unknown; why?: unknown };
      const at = charterTime(o.expires), why = text(o.why);
      return Number.isFinite(at) && why ? { at, why } : null;
    });
    if (!dates) return { reason: 'dates: לכל שם צריך expires (2027-01-31) ו-why (מה זה ואיך מחדשים)' };
    if (!endpoints.length && !httpProbes && !localFiles.length && !cluster && !Object.keys(dates).length) return { reason: 'tls_expiry בלי מה לקרוא: צריך endpoints, http_probes, local_files, cluster או dates' };
    const warnDays = r.warn_days == null ? WARN_DAYS : Array.isArray(r.warn_days) && r.warn_days.length && r.warn_days.every((d) => typeof d === 'number' && d > 0) ? [...new Set(r.warn_days as number[])].sort((a, b) => b - a) : null;
    if (!warnDays) return { reason: 'warn_days היא רשימה של ימים ([30, 7])' };
    const renewed = entries(r.renewed, (x) => {
      const o = (x ?? {}) as { before?: unknown; why?: unknown };
      const ms = parseDuration(o.before, NaN), why = text(o.why);
      return ms > 0 && why ? { days: ms / DAY, why } : null;
    });
    if (!renewed) return { reason: 'renewed: לכל מקום צריך before (כמה זמן לפני התפוגה הוא מתחדש לבד) ו-why' };
    const ignore = entries(r.ignore, text);
    if (!ignore) return { reason: 'ignore: לכל מקום צריך סיבה כתובה' };
    const cc = r.cc == null ? [] : stringList(typeof r.cc === 'string' ? [r.cc] : r.cc);
    if (!cc || !cc.every(isIdentityId)) return { reason: 'cc הוא מזהה או רשימת מזהים' };
    const tls_expiry: TlsExpirySpec = { endpoints: [...new Set(endpoints)], httpProbes, localFiles: [...new Set(localFiles)], cluster, identityFile: h.identityFile, files, pods: pods as PodFile[], dates, warnDays, renewed, ignore, cc: [...new Set(cc)] };
    return { fields: { tls_expiry }, everyMs: DAY, timeoutMs: 300_000 };
  },
  async run(p, ctx) {
    const s = withHttpProbes((p as Probe).tls_expiry!, ctx.probes), t0 = performance.now();
    const tls = await readTls(s, p.timeoutMs);
    return tlsOutcome(p, tls, ctx.store.now(), Math.round(performance.now() - t0));
  },
  alone: true,
  ownMessages: true,
  readings: ['tls'],
  tick(probes, ctx, now) {
    for (const p of probes) {
      const last = ctx.state(p.key)?.last_run_at;
      // A source that doesn't answer is tried again soon, until it is told.
      // One under a source that is wholly out waits for that one.
      const blind = readState(ctx, p.key).blind, srcs = Object.keys(blind).map((src) => ({ src }));
      const every = Object.entries(blind).some(([src, b]) => !b.told && !hidden(src, srcs.filter((x) => x.src !== src))) ? Math.min(RETRY_MS, p.everyMs) : p.everyMs;
      if (ctx.inflight.has(p.key) || (last && now - last < every)) continue;
      ctx.inflight.add(p.key);
      void ctx.run(p).then((o) => ctx.record(p, o, ctx.store.now()), (e: Error) => ctx.record(p, { ok: false, unknown: true, status: null, latencyMs: null, error: e.message }, ctx.store.now()))
        .finally(() => ctx.inflight.delete(p.key));
    }
  },
  round(p, o, ctx, now) {
    const s = withHttpProbes((p as Probe).tls_expiry!, ctx.probes), prev = readState(ctx, p.key);
    // The read itself broke: every source of the charter is unread, so it is told as they are.
    const reading = (o as Outcome).tls ?? { certs: [], unread: [...s.endpoints.map((e) => `endpoint:${e}`), ...s.localFiles.map((f) => `local:${f}`), ...(s.cluster ? ['cluster'] : []), ...Object.keys(s.dates).map((d) => `date:${d}`)].map((src) => ({ src, error: o.error ?? '(אין)' })) };
    const { state, messages, due } = tlsRound(p.key, s, prev, reading, p.failAfter, now);
    tellTls(p, messages, s.cc, ctx, { open: Object.keys(state.open).length, blind: Object.keys(state.blind).length });
    ctx.store.setMeta(metaKey(p.key), JSON.stringify(state));
    if ((o as Outcome).tls) last.set(p.key, { read_at: now, certs: reading.certs.length, due: due.map((c) => ({ name: c.name, until: c.until, places: c.places.map((x) => x.place) })) });
  },
  summary(p, ctx) {
    const s = withHttpProbes((p as Probe).tls_expiry!, ctx.probes), st = readState(ctx, p.key);
    return { tls_expiry: { endpoints: s.endpoints, cluster: s.cluster, pods: s.pods.length, dates: Object.keys(s.dates).length }, warn_days: s.warnDays,
      unread: Object.entries(st.blind).map(([src, b]) => ({ src, since: b.since, error: b.error })), ...(last.get(p.key) ? { last_tls: last.get(p.key) } : {}) };
  },
};

/** The last reading of each probe, for the summary (in memory: a restart shows it again after the next read). */
const last = new Map<string, { read_at: number; certs: number; due: { name: string; until: number; places: string[] }[] }>();

/** The verdict of a reading: ok when nothing is due and every source answered. No source answered at all is no answer. */
export function tlsOutcome(p: ProbeSpec, tls: TlsReading, now: number, latencyMs: number): Outcome {
  const s = (p as Probe).tls_expiry!;
  const { due, state } = tlsRound(p.key, s, { open: {}, blind: {} }, tls, Infinity, now);
  const blind = Object.entries(state.blind);
  return { ok: !due.length && !blind.length, ...(!tls.certs.length && blind.length ? { unknown: true } : {}), status: null, latencyMs, tls,
    error: [...due.map((c) => `${c.name} ${left(c.until, now)}`), ...blind.map(([src, b]) => `${src} לא נקרא: ${b.error}`)].join('; ').slice(0, 1000) || null };
}
