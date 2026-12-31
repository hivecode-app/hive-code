// recall: the search over memory/ and the newest `remember`s and `handoff`s, on its own thread (recall-worker.ts, task 3809).
// Every shift's start searches with what is open for it, hundreds of words over 8MB of files and 2,000 records: 0.3 to 2.1 seconds
// of CPU on 24/12 with everything in memory, and as many reads as files when it is not. On hq's loop that was a frozen hq at every start.
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import type { RecallItem } from '@company/shared';
import { matcher } from './recall-queries.ts';
import { marksOf, recordsById, replacedBy, reviewNote } from './memory-replaced.ts';
import type { Store } from './store.ts';

/** `now`: hq's clock, for the records whose review date passed. */
export interface Search { queries: string[]; limit: number; scope: string; now: number }
export interface PrimeMemory { top?: { ref: string; body: string }; others: string[] }
export type RecallJob = { search: Search } | { prime: { query: string; project: string | null; now: number } };

/** No answer to anything for this long: the worker is replaced, and what waited fails (a shift starts without the record). */
const SILENT_MS = 20_000;
/** The longest one question waits, its turn behind others included: a shift's start goes on without the record. */
const ASK_MS = 30_000;

function* walk(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    const st = lstatSync(p); // never follow symlinks (no cycles, no escaping memory/)
    if (st.isDirectory()) yield* walk(p);
    else if (f.endsWith('.md') && st.size < 512 * 1024) yield p;
  }
}

function search(db: Database.Database, companyHome: string, { queries, limit, scope, now }: Search): RecallItem[] {
  const { found, scores } = matcher(queries);
  const hits: { words: string[]; item: () => Omit<RecallItem, 'score'> }[] = [];
  let searched = 0;
  const memDir = join(companyHome, 'memory');
  for (const file of walk(memDir)) {
    const rel = relative(join(memDir, '..'), file);
    if (scope.startsWith('project:') && !rel.includes(`projects/${scope.slice(8)}`)) continue;
    if (scope.startsWith('personal:') && !rel.includes(`personal/${scope.slice(9)}`)) continue;
    const text = readFileSync(file, 'utf8');
    searched++;
    const words = found(text);
    if (!words.length) continue;
    hits.push({ words, item: () => ({ ref: rel, scope: rel.split('/')[1] ?? 'company', title: text.match(/^#\s+(.+)$/m)?.[1],
      text: (text.split('\n').find((l) => found(l).length) ?? text.slice(0, 200)).slice(0, 400) }) });
  }
  // The owner's answers that hq logs by itself (decisions.ts) are for the owner's list: many, short, and already with whoever asked.
  const ops = db.prepare(`SELECT id, identity, op, args FROM ops WHERE op IN ('remember','handoff') AND json_extract(args, '$.auto') IS NULL ORDER BY received_at DESC LIMIT 2000`).all() as
    { id: string; identity: string; op: string; args: string }[];
  const replaced = replacedBy(db);
  for (const o of ops) {
    if (replaced.has(o.id)) continue;
    searched++;
    const words = found(o.args);
    if (words.length) hits.push({ words, item: () => ({ ref: o.id, scope: o.op === 'handoff' ? 'archive' : 'store', title: `${o.op} · ${o.identity}`, text: o.args.slice(0, 400), ...marksOf(o.id, o.args, replaced, now) }) });
  }
  const sc = scores(hits.map((h) => h.words), searched);
  return hits.map((h, n) => ({ h, score: sc[n]! })).sort((x, y) => y.score - x.score).slice(0, limit).map(({ h, score }) => ({ ...h.item(), score }));
}

function prime(db: Database.Database, companyHome: string, query: string, project: string | null, now: number): PrimeMemory {
  let items = search(db, companyHome, { queries: [query], limit: 8, scope: '', now });
  if (project) items = [...items.filter((i) => i.ref.includes(`projects/${project}/`)), ...items.filter((i) => !i.ref.includes(`projects/${project}/`))];
  if (!items.length) return { others: [] };
  const [first, ...rest] = items;
  const body = first!.ref.startsWith('memory/') ? readFileSync(join(companyHome, first!.ref), 'utf8') : first!.text;
  const note = reviewNote(first!);
  return { top: { ref: first!.ref, body: note ? `(${note})\n${body}` : body }, others: rest.map((i) => (i.review_due ? `${i.ref} (${reviewNote(i)})` : i.ref)) };
}

/** One job, where it is called: the worker's side, and a store in memory (tests), which no second connection can open. */
export function answer(db: Database.Database, companyHome: string, job: RecallJob): RecallItem[] | PrimeMemory {
  if (!('search' in job)) return prime(db, companyHome, job.prime.query, job.prime.project, job.prime.now);
  // A record asked for by its id comes first, whole.
  const { queries, limit, now } = job.search, asked = recordsById(db, queries, now);
  return [...asked, ...search(db, companyHome, job.search).filter((i) => !asked.some((x) => x.ref === i.ref))].slice(0, Math.max(limit, asked.length));
}

export class Recaller {
  private worker: Worker | null = null;
  private silent: NodeJS.Timeout | null = null;
  private next = 0;
  private stopped = false;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly store: Store;
  private readonly companyHome: string;
  private readonly silentMs: number;
  private readonly askMs: number;

  constructor(store: Store, companyHome: string, opts: { silentMs?: number; askMs?: number } = {}) {
    this.store = store;
    this.companyHome = companyHome;
    this.silentMs = opts.silentMs ?? SILENT_MS;
    this.askMs = opts.askMs ?? ASK_MS;
  }

  search(s: Search): Promise<RecallItem[]> { return this.ask({ search: s }) as Promise<RecallItem[]>; }
  prime(p: { query: string; project: string | null; now: number }): Promise<PrimeMemory> { return this.ask({ prime: p }) as Promise<PrimeMemory>; }

  private async ask(job: RecallJob): Promise<unknown> {
    if (this.store.db.memory) return answer(this.store.db, this.companyHome, job);
    if (this.stopped) throw new Error('recall: hq is stopping'); // a start that was under way: no worker outlives the store
    const w = this.worker ?? this.start();
    const id = ++this.next;
    let cap: NodeJS.Timeout | undefined;
    try {
      return await new Promise((resolve, reject) => {
        this.waiting.set(id, { resolve, reject });
        if (this.waiting.size === 1) this.watch();
        cap = setTimeout(() => {
          this.waiting.delete(id);
          if (!this.waiting.size) this.watch();
          reject(new Error(`recall: no answer to this question in ${this.askMs / 1000}s`));
        }, this.askMs);
        w.postMessage({ id, job });
      });
    } finally { clearTimeout(cap); }
  }

  /** Counts from the last answer, not from the question: a burst of starts waits its turn. */
  private watch(): void {
    if (this.silent) clearTimeout(this.silent);
    this.silent = this.waiting.size ? setTimeout(() => this.drop(new Error(`recall: no answer in ${this.silentMs / 1000}s`)), this.silentMs) : null;
    this.silent?.unref();
    // It holds the process only while something waits for it.
    if (this.waiting.size) this.worker?.ref(); else this.worker?.unref();
  }

  private start(): Worker {
    const w = new Worker(new URL('./recall-worker.ts', import.meta.url), { workerData: { file: this.store.db.name, companyHome: this.companyHome } });
    this.worker = w;
    w.on('message', (m: { id: number; value?: unknown; error?: string }) => {
      const q = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (this.worker === w) this.watch();
      if (m.error != null) q?.reject(new Error(m.error)); else q?.resolve(m.value);
    });
    const gone = (e: Error) => { if (this.worker === w) this.drop(e); };
    w.once('error', gone);
    w.once('exit', () => gone(new Error('recall: the worker ended')));
    return w;
  }

  /** The worker goes, and what waited on it fails now. The next question starts a new one. */
  private drop(why: Error): Promise<unknown> {
    const w = this.worker;
    this.worker = null;
    const waited = [...this.waiting.values()];
    this.waiting.clear();
    this.watch();
    for (const q of waited) q.reject(why);
    return w ? w.terminate() : Promise.resolve();
  }

  async stop(): Promise<void> { this.stopped = true; await this.drop(new Error('hq is stopping')); }
}
