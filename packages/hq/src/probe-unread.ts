// A probe that can't read. A round with no answer is `unknown`: it is no failure of the service, so fail_after doesn't count
// it, and a probe whose reads all failed was silent for as long as they did (`kubectl logs` hung for hours, and the sends
// that failed meanwhile were seen by no one). One rule for every kind that doesn't tell of its own blindness (ProbeKind.ownMessages,
// ownBlind): unread for UNREAD_MS and UNREAD_ROUNDS rounds in a row is one message with what isn't seen and since when, and one
// more when it reads again. Probes that go blind in the same tick, and the others already unread on the same server, share the message.
// Pure, but for the clock it is given; probes.ts keeps the state in meta and sends the messages.
import { hhmm, tzOffsetMs } from './timezone.ts';

/** Unread for this long, and for this many rounds in a row: a probe every minute is told after 10 minutes, a slow one after its third round. */
export const UNREAD_MS = 10 * 60_000;
export const UNREAD_ROUNDS = 3;
/** When one on a server is told, the others there join its message from their second round, instead of one of their own a little later. */
const JOIN_ROUNDS = 2;

/** `since`: the first round with no answer; `at`: the last. `told`: when it was told. `back`: it reads again, and the note waits for the rest of its server. */
export interface Unread { since: number; at: number; rounds: number; error: string; told?: number; back?: number }
export type UnreadState = Record<string, Unread>;

/** What a probe sees, for the sentence "לא רואים …", the server it is read from, and who gets a copy. */
export interface UnreadOf { what: string; host: string | null; cc: string[]; prod: boolean }

/** One round of one probe: read, or not and why. A hole in the rounds (hq was down, the probes off) isn't time it failed to read: one not
 *  told yet starts again after it. */
export function noteRead(st: UnreadState, key: string, error: string | null, now: number, everyMs: number): void {
  const u = st[key];
  if (error == null) {
    if (u?.told) u.back ??= now;
    else delete st[key];
    return;
  }
  if (!u || (!u.told && now - u.at > 2 * everyMs + UNREAD_MS)) { st[key] = { since: now, at: now, rounds: 1, error }; return; }
  u.at = now;
  u.rounds++;
  u.error = error;
  delete u.back;
}

/** What is told now: the probes that went blind, or those that read again. `st` is moved along. */
export function unreadRound(st: UnreadState, of: (key: string) => UnreadOf | null, now: number): { blind: string[]; back: string[] } {
  // A probe taken out of the charter: nothing to wait for.
  for (const key of Object.keys(st)) if (!of(key)) delete st[key];
  const place = (key: string) => of(key)!.host ?? key;
  const over = Object.keys(st).filter((k) => !st[k]!.told && st[k]!.rounds >= UNREAD_ROUNDS && now - st[k]!.since >= UNREAD_MS);
  const places = new Set(over.map(place));
  const blind = Object.keys(st).filter((k) => !st[k]!.told && (over.includes(k) || (places.has(place(k)) && st[k]!.rounds >= JOIN_ROUNDS)));
  for (const k of blind) st[k]!.told = now;
  const out = new Set(Object.keys(st).filter((k) => st[k]!.told && !st[k]!.back).map(place));
  const back = Object.keys(st).filter((k) => st[k]!.back && (!out.has(place(k)) || now - st[k]!.back! >= UNREAD_MS));
  return { blind, back };
}

/** "14:24" in `tz`, with the day when it isn't today. */
function at(ts: number, now: number, tz: string): string {
  const day = (t: number) => { const d = new Date(t + tzOffsetMs(t, tz)); return `${d.getUTCDate()}/${d.getUTCMonth() + 1}`; };
  return day(ts) === day(now) ? hhmm(ts, tz) : `${hhmm(ts, tz)} ב-${day(ts)}`;
}

export function blindBody(items: { key: string; u: Unread; of: UnreadOf }[], now: number, tz: string): string {
  const server = (of: UnreadOf) => of.host ? ` השרת: ${of.host}.` : '';
  const why = (u: Unread) => u.error.replace(/\s+/g, ' ').trim().slice(0, 300) || '(אין)';
  const end = 'תקלה שם בזמן הזה לא תגיע כהתראה. זו הודעה אחת, ותבוא עוד אחת כשהקריאה חוזרת.';
  if (items.length === 1) {
    const { key, u, of } = items[0]!;
    return `לא רואים ${of.what} מ-${at(u.since, now, tz)}.${server(of)}\nהבדיקה ${key} לא הצליחה לקרוא ${u.rounds} סבבים ברצף. השגיאה האחרונה: ${why(u)}\n${end}`;
  }
  const hosts = new Set(items.map((x) => x.of.host));
  const one = hosts.size === 1 ? items[0]!.of : null;
  return [`${items.length} בדיקות לא מצליחות לקרוא.${one ? server(one) : ''}`,
    ...items.map(({ key, u, of }) => `- לא רואים ${of.what} מ-${at(u.since, now, tz)}.${one ? '' : server(of)} ${key}, ${u.rounds} סבבים ברצף. השגיאה האחרונה: ${why(u)}`),
    end].join('\n');
}

export function backBody(items: { key: string; u: Unread; of: UnreadOf }[], now: number, tz: string): string {
  const line = ({ key, u, of }: (typeof items)[number]) => `רואים שוב ${of.what} מ-${at(u.back!, now, tz)} (${key}). הקריאה נכשלה מ-${at(u.since, now, tz)}.`;
  return items.length === 1 ? line(items[0]!) : [`${items.length} בדיקות חזרו לקרוא.`, ...items.map((x) => `- ${line(x)}`)].join('\n');
}
