// Questions whose answer reads a lot of hq.db, asked of a thread with a read-only connection of its own (recall.ts;
// search.ts): a page read from a loaded disk holds that thread, not hq's loop. One question at a time, in order.
import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import type { Store } from './store.ts';

export interface AskWorkerDef<Job> {
  /** Opens every error. */
  name: string;
  url: URL;
  /** Beside `file` in the worker's workerData. */
  data?: Record<string, unknown>;
  /** No answer to anything for this long: the worker is replaced, and what waited fails. */
  silentMs: number;
  /** The longest one question waits, its turn behind others included. */
  askMs: number;
  /** The same answer where it is called: a store in memory (tests), which no second connection can open. */
  here: (db: Database.Database, job: Job) => unknown;
}

export class AskWorker<Job> {
  private worker: Worker | null = null;
  private silent: NodeJS.Timeout | null = null;
  private next = 0;
  private stopped = false;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly def: AskWorkerDef<Job>;
  private readonly store: Store;

  constructor(def: AskWorkerDef<Job>, store: Store) {
    this.def = def;
    this.store = store;
  }

  async ask(job: Job): Promise<unknown> {
    if (this.store.db.memory) return this.def.here(this.store.db, job);
    if (this.stopped) throw new Error(`${this.def.name}: hq is stopping`); // a start that was under way: no worker outlives the store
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
          reject(new Error(`${this.def.name}: no answer to this question in ${this.def.askMs / 1000}s`));
        }, this.def.askMs);
        w.postMessage({ id, job });
      });
    } finally { clearTimeout(cap); }
  }

  /** Counts from the last answer, not from the question: a burst of starts waits its turn. */
  private watch(): void {
    if (this.silent) clearTimeout(this.silent);
    this.silent = this.waiting.size ? setTimeout(() => this.drop(new Error(`${this.def.name}: no answer in ${this.def.silentMs / 1000}s`)), this.def.silentMs) : null;
    this.silent?.unref();
    // It holds the process only while something waits for it.
    if (this.waiting.size) this.worker?.ref(); else this.worker?.unref();
  }

  private start(): Worker {
    const w = new Worker(this.def.url, { workerData: { file: this.store.db.name, ...this.def.data } });
    this.worker = w;
    w.on('message', (m: { id: number; value?: unknown; error?: string }) => {
      const q = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (this.worker === w) this.watch();
      if (m.error != null) q?.reject(new Error(m.error)); else q?.resolve(m.value);
    });
    const gone = (e: Error) => { if (this.worker === w) this.drop(e); };
    w.once('error', gone);
    w.once('exit', () => gone(new Error(`${this.def.name}: the worker ended`)));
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
