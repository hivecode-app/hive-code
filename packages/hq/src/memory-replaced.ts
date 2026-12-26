// Records of `remember` that a newer one replaced, and records whose review date passed.
// Nothing is deleted and nothing else is stored: which record is in force is read from the ops themselves. `replaces` takes
// records out of recall and of what a shift starts with, `restores` brings them back; for each record the last word counts.
import type Database from 'better-sqlite3';
import type { RecallItem } from '@company/shared';

type Db = Database.Database;
type Args = Record<string, unknown>;

const MAX_IDS = 20;
const MAX_RECORD_CHARS = 20_000;

/** A bad `replaces`, `restores` or `review_at`: the message for the log, and the reason for the sender. */
export class ReplaceError extends Error {
  readonly he: string;
  constructor(message: string, he: string) { super(message); this.he = he; }
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Every replaced record and the record that replaced it. */
export function replacedBy(db: Db): Map<string, string> {
  const rows = db.prepare(`SELECT id, args FROM ops INDEXED BY ops_replaces WHERE op = 'remember'
    AND (json_extract(args, '$.replaces') IS NOT NULL OR json_extract(args, '$.restores') IS NOT NULL)
    ORDER BY received_at, rowid`).all() as { id: string; args: string }[];
  const by = new Map<string, string>();
  for (const r of rows) {
    const a = JSON.parse(r.args) as Args;
    for (const id of ids(a.replaces)) by.set(id, r.id);
    for (const id of ids(a.restores)) by.delete(id);
  }
  return by;
}

/** What replaced a record, then what replaced that, up to the one in force. Empty for a record in force. */
export function chainOf(by: ReadonlyMap<string, string>, id: string): string[] {
  const chain: string[] = [];
  for (let next = by.get(id); next && next !== id && !chain.includes(next); next = by.get(next)) chain.push(next);
  return chain;
}

/** The checks at the door. A wrong id must not pass in silence: the old record would stay in force. */
export function checkReplaces(db: Db, a: Args): void {
  const list = (k: 'replaces' | 'restores'): string[] => {
    const v = a[k];
    if (v === undefined || v === null || (Array.isArray(v) && !v.length)) { delete a[k]; return []; }
    if (!Array.isArray(v) || v.length > MAX_IDS || v.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new ReplaceError(`remember: ${k} must be a list of 1 to ${MAX_IDS} record ids`, `\`${k}\` הוא רשימה של 1 עד ${MAX_IDS} מזהי רשומות, כמו ה-\`ref\` שחזר ב-\`recall\``);
    }
    return a[k] = [...new Set((v as string[]).map((x) => x.trim()))];
  };
  const replaces = list('replaces'), restores = list('restores');
  if (replaces.length || restores.length) {
    const by = replacedBy(db);
    for (const id of [...replaces, ...restores]) {
      const row = db.prepare(`SELECT args FROM ops WHERE id = ? AND op = 'remember'`).get(id) as { args: string } | undefined;
      if (!row) {
        throw new ReplaceError(`remember: no record ${id}`,
          `אין רשומת זיכרון \`${id}\`. מעתיקים את ה-\`ref\` כמו שחזר ב-\`recall\`. קובץ זיכרון מתקנים עם \`file\`, והנחיה (\`dir-…\`) ב-PR לחוזה`);
      }
      if ((JSON.parse(row.args) as Args).file !== undefined) {
        throw new ReplaceError(`remember: ${id} is an update of a memory file, correct the file`, `\`${id}\` הוא עדכון של קובץ זיכרון. מתקנים את הקובץ עצמו, עם \`file\``);
      }
    }
    const both = replaces.find((id) => restores.includes(id));
    if (both) throw new ReplaceError(`remember: ${both} is in both replaces and restores`, `\`${both}\` מופיע גם ב-\`replaces\` וגם ב-\`restores\``);
    for (const id of replaces) {
      const now = chainOf(by, id).at(-1);
      if (now && !replaces.includes(now)) {
        throw new ReplaceError(`remember: ${id} was already replaced, ${now} is in force`,
          `\`${id}\` כבר הוחלפה, והרשומה בתוקף היא \`${now}\`. קוראים אותה ב-\`recall\`, ואם היא זו שהשתנתה שולחים שוב עם המזהה שלה`);
      }
    }
    const inForce = restores.find((id) => !by.has(id));
    if (inForce) throw new ReplaceError(`remember: ${inForce} is in force, there is nothing to restore`, `\`${inForce}\` בתוקף, אין מה להחזיר`);
  }
  if (a.review_at === undefined || a.review_at === null) { delete a.review_at; return; }
  const at = a.review_at;
  if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(at) || Number.isNaN(Date.parse(at)) || day(Date.parse(at)) !== at) {
    throw new ReplaceError('remember: review_at must be a date, YYYY-MM-DD', '`review_at` הוא תאריך בצורה YYYY-MM-DD');
  }
  if (a.file !== undefined) {
    throw new ReplaceError('remember: review_at is for a record, not for a memory file', '`review_at` הוא לרשומה ולא לקובץ זיכרון. בקובץ כותבים את התאריך בטקסט');
  }
}

/** What a recall says about a record besides its text. A record it replaced and that was restored since is not listed. */
export function marksOf(id: string, args: string, by: ReadonlyMap<string, string>, now: number): Pick<RecallItem, 'replaces' | 'restores' | 'review_due'> {
  const a = JSON.parse(args) as Args;
  const replaces = ids(a.replaces).filter((old) => by.get(old) === id);
  const restores = ids(a.restores).filter((old) => !by.has(old));
  return {
    ...(replaces.length ? { replaces } : {}),
    ...(restores.length ? { restores } : {}),
    ...(typeof a.review_at === 'string' && a.review_at <= day(now) ? { review_due: a.review_at } : {}),
  };
}

/** The records whose ids were asked for, whole. A replaced one says by what, and the one in force comes right after it, with what that one restored. */
export function recordsById(db: Db, queries: readonly string[], now: number): RecallItem[] {
  const by = replacedBy(db);
  const out = new Map<string, RecallItem>();
  const add = (id: string): string[] => {
    const o = db.prepare(`SELECT id, identity, op, args FROM ops WHERE id = ? AND op IN ('remember','handoff')`).get(id) as
      { id: string; identity: string; op: string; args: string } | undefined;
    if (!o) return [];
    const chain = chainOf(by, id);
    if (!out.has(id)) {
      out.set(id, {
        ref: id, scope: o.op === 'handoff' ? 'archive' : 'store',
        title: `${o.op} · ${o.identity}${chain.length ? ` · REPLACED, history only. In force: ${chain.at(-1)}` : ''}`,
        text: o.args.length > MAX_RECORD_CHARS ? `${o.args.slice(0, MAX_RECORD_CHARS)}…` : o.args, score: 100,
        ...marksOf(id, o.args, by, now), ...(chain.length ? { replaced_by: chain } : {}),
      });
    }
    return chain;
  };
  for (const q of queries) { const last = add(q).at(-1); if (last) { add(last); for (const id of out.get(last)?.restores ?? []) add(id); } }
  return [...out.values()];
}

export const reviewNote = (i: Pick<RecallItem, 'review_due'>): string => (i.review_due ? `review date ${i.review_due} passed, check before you rely on it` : '');
