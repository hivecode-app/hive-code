// recall: the search over memory/ and the newest `remember`s and `handoff`s, on its own thread (recall-worker.ts, task 3809).
// Every shift's start searches with what is open for it, hundreds of words over 8MB of files and 2,000 records: 0.3 to 2.1 seconds
// of CPU on 24/12 with everything in memory, and as many reads as files when it is not. On hq's loop that was a frozen hq at every start.
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import type { RecallItem } from '@company/shared';
import type { Store } from './store.ts';

export interface Search { query: string; limit: number; scope: string }
export interface PrimeMemory { top?: { ref: string; body: string }; others: string[] }
export type RecallJob = { search: Search } | { prime: { query: string; project: string | null } };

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

function search(db: Database.Database, companyHome: string, { query, limit, scope }: Search): RecallItem[] {
  // A word said twice counts twice, and is looked for once.
  const terms = new Map<string, number>();
  for (const t of query.toLowerCase().split(/\s+/)) if (t.length > 1) terms.set(t, (terms.get(t) ?? 0) + 1);
  const score = (lower: string) => { let n = 0; for (const [t, w] of terms) if (lower.includes(t)) n += w; return n; };
  const items: { score: number; item: () => RecallItem }[] = [];
  const memDir = join(companyHome, 'memory');
  for (const file of walk(memDir)) {
    const rel = relative(join(memDir, '..'), file);
    if (scope.startsWith('project:') && !rel.includes(`projects/${scope.slice(8)}`)) continue;
    if (scope.startsWith('personal:') && !rel.includes(`personal/${scope.slice(9)}`)) continue;
    const text = readFileSync(file, 'utf8');
    const sc = score(text.toLowerCase());
    if (!sc) continue;
    items.push({ score: sc, item: () => {
      const words = [...terms.keys()];
      const line = text.split('\n').find((l) => { const low = l.toLowerCase(); return words.some((t) => low.includes(t)); }) ?? text.slice(0, 200);
      return { ref: rel, scope: rel.split('/')[1] ?? 'company', title: text.match(/^#\s+(.+)$/m)?.[1], text: line.slice(0, 400), score: sc };
    } });
  }
  const ops = db.prepare(`SELECT id, identity, op, args FROM ops WHERE op IN ('remember','handoff') ORDER BY received_at DESC LIMIT 2000`).all() as
    { id: string; identity: string; op: string; args: string }[];
  for (const o of ops) {
    const sc = score(o.args.toLowerCase());
    if (sc) items.push({ score: sc, item: () => ({ ref: o.id, scope: o.op === 'handoff' ? 'archive' : 'store', title: `${o.op} · ${o.identity}`, text: o.args.slice(0, 400), score: sc }) });
  }
  return items.sort((x, y) => y.score - x.score).slice(0, limit).map((i) => i.item());
}

function prime(db: Database.Database, companyHome: string, query: string, project: string | null): PrimeMemory {
  let items = search(db, companyHome, { query, limit: 8, scope: '' });
  if (project) items = [...items.filter((i) => i.ref.includes(`projects/${project}/`)), ...items.filter((i) => !i.ref.includes(`projects/${project}/`))];
  if (!items.length) return { others: [] };
  const [first, ...rest] = items;
  const body = first!.ref.startsWith('memory/') ? readFileSync(join(companyHome, first!.ref), 'utf8') : first!.text;
  return { top: { ref: first!.ref, body }, others: rest.map((i) => i.ref) };
}

/** One job, where it is called: the worker's side, and a store in memory (tests), which no second connection can open. */
export function answer(db: Database.Database, companyHome: string, job: RecallJob): RecallItem[] | PrimeMemory {
  return 'search' in job ? search(db, companyHome, job.search) : prime(db, companyHome, job.prime.query, job.prime.project);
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
  prime(p: { query: string; project: string | null }): Promise<PrimeMemory> { return this.ask({ prime: p }) as Promise<PrimeMemory>; }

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
