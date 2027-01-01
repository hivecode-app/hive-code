// `tls_valid`: would an ordinary client accept the certificate this address serves now? Two addresses an app connects to by
// IP served their ingress's default certificate, and nobody knew: a probe by name goes wherever DNS points, not to each address.
// Beside `tls_expiry`, which asks another question ("what runs out soon", once a day) and reads untrusted chains on purpose.
// `endpoints: [{host, port: 443, servername: host}]`: one handshake each, from hq's machine, with `servername` as the SNI. An IP needs
// a `servername` of its own. A certificate is wrong when its chain doesn't lead to a CA of the system, when it isn't for
// `servername`, when it is a server's default one, or when the leaf has less than `min_days` (14) left.
// An address that gave no certificate, or broke off the handshake, is neither right nor wrong: it is told apart, not urgent.
// Every hour. A failure of either sort is tried again RETRY_MS later and told after `fail_after` in a row: once, again when one that was
// running out is wrong, and a note when it is over. Urgent: the name itself is wrong, or every address given for it is; one of several isn't,
// nor is one only running out. `prod: false`: all of it at `later`, low urgency.
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import tls, { type SecureContext } from 'node:tls';
import { isIdentityId, nextDue, posNum, stringList, type ProbeContext, type ProbeKind, type ProbeOutcome, type ProbeSpec } from './probes.ts';
import { SHORT_LIFE_DAYS, certName, errorText, handshake, left, parseEndpoint, tellTls, when, type TlsMessage } from './tls-expiry.ts';

const DAY = 86_400_000;
export const MIN_DAYS = 14;
/** An address that failed is tried again after this, not an hour later, until it is told. */
export const RETRY_MS = 5 * 60_000;
/** What an ingress serves when it has no certificate for the name: Traefik's and ingress-nginx's own. */
const DEFAULT_CERT = /^(?:TRAEFIK DEFAULT CERT|Kubernetes Ingress Controller Fake Certificate)$/i;

export interface Endpoint { host: string; port: number; servername: string }
export interface TlsValidSpec { endpoints: Endpoint[]; minDays: number; cc: string[] }
type Probe = ProbeSpec & { tls_valid?: TlsValidSpec };

/** What is wrong with a certificate. */
export type Fault = 'default' | 'chain' | 'name' | 'expired' | 'soon';
/** One address: the certificate it served and its faults (`code`: the chain's, OpenSSL's), or why none was read (`here`: hq's own fault, not
 *  the address's). */
export type Served = Way & ({ cert: string; faults: Partial<Record<Fault, string>>; code: string | null } | { error: string; here?: true });
/** `direct`: an address of its own, not the name. */
interface Way { at: string; servername: string; direct: boolean }

const address = (e: Endpoint): string => {
  const at = `${isIP(e.host) === 6 ? `[${e.host}]` : e.host}:${e.port}`;
  return e.servername === e.host ? at : `${at} (בשם ${e.servername})`;
};

const way = (e: Endpoint): Way => ({ at: address(e), servername: e.servername, direct: e.host !== e.servername });

let system: SecureContext | null = null;
/** The system's CAs, not the ones built into Node. Node reads them once per process, so a CA added to the machine counts from hq's next start. None at all is an error: every certificate would look wrong. */
function systemCas(): SecureContext {
  if (system) return system;
  const ca = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : [];
  if (!ca.length) throw new Error('לא נמצאו ה-CA של המערכת במכונה של hq');
  return system = tls.createSecureContext({ ca });
}

const CHAIN: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: 'חתומה בידי עצמה',
  SELF_SIGNED_CERT_IN_CHAIN: 'ה-CA שלה לא מוכר',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'ה-CA שלה לא מוכר, או שחסרה תעודת ביניים',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'ה-CA שלה לא מוכר, או שחסרה תעודת ביניים',
  CERT_HAS_EXPIRED: 'תעודה בשרשרת פגה',
  CERT_NOT_YET_VALID: 'תעודה בשרשרת עוד לא בתוקף',
};

/** One handshake with one address. `secureContext`: the CAs, the system's by default. */
export async function readServed(e: Endpoint, minDays: number, timeoutMs: number, now: number, secureContext?: SecureContext): Promise<Served> {
  const w = way(e);
  try {
    const r = await handshake({ host: e.host, port: e.port, servername: e.servername, secureContext: secureContext ?? systemCas() }, timeoutMs);
    if ('error' in r) return { ...w, error: r.error };
    if (r.broke) return { ...w, error: `נשלחה תעודה, אבל החיבור לא הושלם: ${r.broke}` };
    const c = new X509Certificate(r.certs[0]!), name = certName(c), until = Date.parse(c.validTo);
    const faults: Partial<Record<Fault, string>> = {};
    if (DEFAULT_CERT.test(name)) faults.default = 'תעודת ברירת המחדל של השרת';
    if (until <= now) faults.expired = left(until, now);
    else if (until - now < minDays * DAY) faults.soon = `${left(until, now)} (הסף ${minDays} ימים)${until - Date.parse(c.validFrom) <= SHORT_LIFE_DAYS * DAY ? '. היא הייתה אמורה להתחדש לבד, אז כנראה החידוש נכשל' : ''}`;
    // An expired leaf is said once, by its date.
    const code = faults.expired && r.chain === 'CERT_HAS_EXPIRED' ? null : r.chain;
    if (code) faults.chain = `לא מאומתת מול ה-CA של המערכת${CHAIN[code] ? `: ${CHAIN[code]}` : ''}`;
    // By its SAN alone, as clients do today: a CN isn't enough.
    if (!c.checkHost(e.servername, { subject: 'never' })) faults.name = `לא מתאימה לשם ${e.servername}. השמות שבה: ${names(c)}`;
    return { ...w, cert: `"${name}" (הנפיק ${/^(?:O|CN)=(.+)$/m.exec(c.issuer ?? '')?.[1] ?? 'לא ידוע'}, עד ${when(until)})`, faults, code };
  } catch (x) { return { ...w, error: errorText(x), here: true }; }
}

const names = (c: X509Certificate): string => {
  const all = c.subjectAltName?.split(', ').map((x) => x.replace(/^[^:]+:/, '')) ?? [];
  return all.length ? `${all.slice(0, 5).join(', ')}${all.length > 5 ? ` ועוד ${all.length - 5}` : ''}` : '(אין)';
};

/** By address. A certificate that is wrong and an address that doesn't answer are two counts: neither closes or feeds the other. In
 *  meta, so a restart doesn't tell it again. */
export interface ValidState {
  /** `bad`: failed reads in a row of either sort, `count`: of this `sort` (no answers in between not counted in both). `told`: the sort
   *  last told, '' before any. */
  wrong: Record<string, { since: number; sort: Sort; bad: number; count: number; told: Sort | ''; text: string }>;
  out: Record<string, { since: number; count: number; told: boolean; error: string }>;
}
/** `soon`: only running out, clients still accept it. */
type Sort = 'wrong' | 'soon';
const EMPTY = (): ValidState => ({ wrong: {}, out: {} });

/** Is one to be tried again soon: failed, and not told yet. One that stopped answering waits for its answer. */
export const pending = (s: ValidState): boolean => Object.entries(s.wrong).some(([at, w]) => w.told !== w.sort && !s.out[at]) || Object.values(s.out).some((o) => !o.told);

/** One reading of every address against what is open. An address no longer in the charter leaves without a word. */
export function validRound(key: string, prev: ValidState, read: Served[], failAfter: number, prod: boolean, now: number): { state: ValidState; messages: TlsMessage[] } {
  const state = EMPTY();
  const wrong: Served[] = [], soon: string[] = [], fine: string[] = [], out: string[] = [], here: string[] = [], back: string[] = [];
  for (const r of read) {
    const w = prev.wrong[r.at], o = prev.out[r.at];
    if ('error' in r) {
      const n = state.out[r.at] = { since: o?.since ?? now, count: (o?.count ?? 0) + 1, told: o?.told ?? false, error: r.error };
      if (!n.told && n.count >= failAfter) { n.told = true; (r.here ? here : out).push(`- ${r.at}: ${r.error} (${n.count} ניסיונות, מ-${when(n.since)})`); }
      if (w) state.wrong[r.at] = w;
      continue;
    }
    const faults = Object.keys(r.faults), served = `הוגשה ${r.cert}`;
    if (o?.told) back.push(`- ${r.at}: ${faults.length ? `${served}, והיא לא תקינה. ההודעה עליה נפרדת` : `${served}, והיא תקינה`}`);
    if (!faults.length) {
      if (w?.told) fine.push(`- ${r.at}: ${served}`);
      continue;
    }
    const sort: Sort = faults.join() === 'soon' ? 'soon' : 'wrong';
    const text = `- ${r.at}: ${served}. מה לא תקין: ${Object.values(r.faults).join('; ')}${r.code ? ` [${r.code}]` : ''}`;
    const n = state.wrong[r.at] = { since: w?.since ?? now, sort, bad: (w?.bad ?? 0) + 1, count: w?.sort === sort ? w.count + 1 : 1, told: w?.told ?? '' as const, text };
    // The first time by any failures in a row; from one sort to the other by its own, so a certificate told as running out isn't told as a
    // wrong one for a moment in a rollout.
    if (n.told !== sort && (n.told ? n.count : n.bad) >= failAfter) { n.told = sort; if (sort === 'soon') soon.push(text); else wrong.push(r); }
  }
  const messages: TlsMessage[] = [];
  const say = (id: string, event: string, anomaly: boolean, urgent: boolean, lines: string[], head: string, ...tail: string[]) => {
    if (lines.length) messages.push({ id: `probe-${key}${id}-${now}`, anomaly, urgent: urgent && prod, ...(prod ? {} : { low: true }), event, body: [`${key}: ${head}`, ...lines, ...tail].join('\n') });
  };
  const at = (l: unknown[]) => l.length === 1 ? 'כתובת אחת' : `${l.length} כתובות`;
  const once = 'ניטור בלבד. ההודעה לא חוזרת כל עוד זה נמשך, ותבוא הודעה כשזה נגמר.';
  const isWrong = (r: Served) => state.wrong[r.at]?.told === 'wrong';
  for (const name of new Set(wrong.map((r) => r.servername))) {
    // The ways to one name: the name itself, and each address of its own. One such address is a way less; the name, or all of them, is urgent.
    const ways = read.filter((r) => r.servername === name), direct = ways.filter((r) => r.direct);
    const urgent = ways.some((r) => !r.direct && isWrong(r)) || (direct.length > 0 && direct.every(isWrong));
    const told = urgent ? ways.filter(isWrong) : wrong.filter((r) => r.servername === name);
    say(`-${name}`, 'probe.anomaly', true, urgent, told.map((r) => state.wrong[r.at]!.text),
      urgent ? `לקוחות לא יכולים להתחבר ל-${name} בדרך הזו: ${at(told)} עם תעודת אבטחה לא תקינה. לבדוק בשרת שם למה לא הוגשה התעודה של ${name}.`
        : `לקוח שמנסה ${told.length === 1 ? 'את הכתובת הזו' : 'את הכתובות האלה'} מקבל סירוב, ועובר לאחרת אם יש לו. לבדוק בשרת שם למה לא הוגשה התעודה של ${name}.`, once);
  }
  say('-soon', 'probe.anomaly', true, false, soon, `${at(soon)} עם תעודת אבטחה שעומדת לפוג. כרגע היא עוד תקינה:`, once);
  say('-out', 'probe.blind', true, false, out, `${at(out)} בלי תשובה. זה כישלון חיבור, ולא ידוע אם התעודה שם תקינה:`, 'זו ההודעה היחידה עד שיש שוב תשובה.');
  say('-here', 'probe.blind', true, false, here, 'הבדיקה לא רצה, בגלל תקלה במכונה של hq ולא בכתובות. לא ידוע אם התעודות תקינות:', 'זו ההודעה היחידה עד שהבדיקה רצה שוב.');
  say('-recovered', 'probe.recovered', false, false, fine, 'התעודה שוב תקינה:');
  say('-reads', 'probe.reads', false, false, back, 'יש שוב תשובה:');
  return { state, messages };
}

const metaKey = (key: string) => `probes.tls_valid.${key}`;
const readState = (ctx: ProbeContext, key: string): ValidState => {
  try { const s = JSON.parse(ctx.store.getMeta(metaKey(key)) || 'null') as ValidState | null; if (s?.wrong && s.out) return s; } catch { /* unreadable: from now */ }
  return EMPTY();
};

type Outcome = ProbeOutcome & { served?: Served[] };

/** Every address of a probe at once. No address answered at all is no answer. */
export async function runTlsValid(p: ProbeSpec, now: number, secureContext?: SecureContext): Promise<Outcome> {
  const s = (p as Probe).tls_valid!, t0 = performance.now();
  const served = await Promise.all(s.endpoints.map((e) => readServed(e, s.minDays, p.timeoutMs, now, secureContext)));
  const bad = served.flatMap((r) => 'error' in r ? [`${r.at}: ${r.error}`] : Object.keys(r.faults).length ? [`${r.at}: ${Object.values(r.faults).join('; ')}`] : []);
  return { ok: !bad.length, ...(served.every((r) => 'error' in r) ? { unknown: true } : {}), status: null, latencyMs: Math.round(performance.now() - t0), served, error: bad.join(' | ').slice(0, 1000) || null };
}

const SHAPE = 'tls_valid הוא {endpoints: [{host, port, servername}]}';
const isName = (v: unknown): v is string => typeof v === 'string' && !isIP(v) && /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(v);

export const tlsValidKind: ProbeKind = {
  kind: 'tls_valid',
  parse(r) {
    const t = r.tls_valid as Record<string, unknown>;
    if (!t || typeof t !== 'object' || Object.keys(t).some((k) => k !== 'endpoints') || !Array.isArray(t.endpoints) || !t.endpoints.length) return { reason: SHAPE };
    const endpoints = new Map<string, Endpoint>();
    for (const x of t.endpoints as unknown[]) {
      const e = (x ?? {}) as Record<string, unknown>;
      if (typeof x !== 'object' || Object.keys(e).some((k) => !['host', 'port', 'servername'].includes(k)) || typeof e.host !== 'string') return { reason: SHAPE };
      const at = parseEndpoint(`${isIP(e.host) === 6 ? `[${e.host}]` : e.host}:${String(e.port ?? 443)}`);
      if (!at) return { reason: `לא כתובת ופורט: ${e.host}:${String(e.port ?? 443)}` };
      const servername = e.servername ?? at.host;
      if (!isName(servername)) return { reason: `ל-${e.host} צריך servername: השם שהתעודה אמורה להתאים לו, לא IP` };
      const one = { ...at, servername };
      endpoints.set(address(one), one);
    }
    const minDays = posNum(r.min_days, MIN_DAYS);
    if (!Number.isFinite(minDays)) return { reason: 'min_days הוא מספר ימים (14)' };
    const cc = r.cc == null ? [] : stringList(typeof r.cc === 'string' ? [r.cc] : r.cc);
    if (!cc || !cc.every(isIdentityId)) return { reason: 'cc הוא מזהה או רשימת מזהים' };
    const tls_valid: TlsValidSpec = { endpoints: [...endpoints.values()], minDays, cc: [...new Set(cc)] };
    return { fields: { tls_valid }, everyMs: 3_600_000, timeoutMs: 15_000 };
  },
  run: (p, ctx) => runTlsValid(p, ctx.store.now()),
  // An address that doesn't answer takes its whole timeout: it doesn't hold the tick of the other probes.
  alone: true,
  ownMessages: true,
  nonProd: true,
  readings: ['served'],
  tick(probes, ctx, now) {
    for (const p of probes) {
      const last = ctx.state(p.key)?.last_run_at;
      if (ctx.inflight.has(p.key) || (last && now < (pending(readState(ctx, p.key)) ? last + Math.min(RETRY_MS, p.everyMs) : nextDue(p, last)))) continue;
      ctx.inflight.add(p.key);
      void ctx.run(p).then((o) => ctx.record(p, o, ctx.store.now()), (e: Error) => ctx.record(p, { ok: false, unknown: true, status: null, latencyMs: null, error: e.message }, ctx.store.now()))
        .finally(() => ctx.inflight.delete(p.key));
    }
  },
  round(p, o, ctx, now) {
    const s = (p as Probe).tls_valid!;
    // The read itself broke: no address answered.
    const read = (o as Outcome).served ?? s.endpoints.map((e): Served => ({ ...way(e), error: o.error ?? '(אין)', here: true }));
    const { state, messages } = validRound(p.key, readState(ctx, p.key), read, p.failAfter, p.prod !== false, now);
    tellTls(p, messages, s.cc, ctx, { wrong: Object.keys(state.wrong).length, out: Object.keys(state.out).length });
    ctx.store.setMeta(metaKey(p.key), JSON.stringify(state));
  },
  summary(p, ctx) {
    const s = (p as Probe).tls_valid!, st = readState(ctx, p.key);
    return { tls_valid: s.endpoints.map(address), min_days: s.minDays,
      wrong: Object.entries(st.wrong).map(([at, w]) => ({ at, since: w.since, told: w.told === w.sort, text: w.text })), unread: Object.entries(st.out).map(([src, x]) => ({ src, since: x.since, error: x.error })) };
  },
};
