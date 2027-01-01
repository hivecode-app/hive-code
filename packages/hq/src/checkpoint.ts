// The WAL's checkpoints off hq's event loop (task 3809). SQLite runs one inside the commit that takes the WAL past 1,000
// pages: an fsync of the WAL, the pages written into hq.db, an fsync of hq.db, all inside one synchronous call. On a calm disk
// that is 14 to 350 ms (task 2335); on a busy one it is seconds, about once in 40 seconds, on whatever hq was doing. Here a worker
// thread does it (checkpoint-worker.ts) and hq's own connection never does. While a reader holds the WAL (the hourly
// backup) no checkpoint can finish, here or there: the WAL grows until it lets go, as before.
// What stops the WAL from growing without a bound: SQLite starts it over only when nothing was written since the last page
// was folded, and hq writes while the worker folds. So past FOLD_PAGES the worker repeats its round, each over only what was
// written during the one before, until one takes FOLD_MS at most; then hq folds the little that is left itself, on the only
// connection that writes. After a longer round, only past CAP_PAGES: what was written during it once cost hq 8 seconds on a busy disk. Nor
// while a reader holds the WAL: it would not start over, and all that waited for the reader would be folded here. And a worker
// that dies, or says nothing for SILENT_MS, gives the checkpoints back to hq's own commits, with an event.
import { Worker } from 'node:worker_threads';
import type { Store } from './store.ts';

/** A round every minute: 5MB of WAL at 300 events a minute. A round also costs hq's next write one fsync (the header of
 *  a WAL that starts over), so not more often. */
export const EVERY_MS = 60_000;
const SILENT_MS = 15 * 60_000;
/** SQLite's own default, back on when there is no worker. */
export const AUTO_PAGES = 1000;

/** 16MB of WAL. */
const FOLD_PAGES = 4000;
const FOLD_MS = 100;
/** 64MB: what a disk that stays slow may grow it to. */
const CAP_PAGES = 16_000;

/** `ms`: how long the last round took; `tries`: how many ran in a row; `synced`: hq.db was synced there. */
export interface Checkpoint { frames: number; checkpointed: number; ms: number; tries: number; synced: boolean }

export class Checkpointer {
  private worker: Worker | null = null;
  private silent: NodeJS.Timeout | null = null;
  private readonly store: Store;
  private readonly everyMs: number;
  private readonly silentMs: number;
  private readonly foldPages: number;
  private readonly foldMs: number;
  private readonly capPages: number;
  /** Told of every round (a test waits on it). */
  onRound: ((c: Checkpoint) => void) | null = null;

  constructor(store: Store, opts: { everyMs?: number; silentMs?: number; foldPages?: number; foldMs?: number; capPages?: number } = {}) {
    this.store = store;
    this.everyMs = opts.everyMs ?? EVERY_MS;
    this.silentMs = opts.silentMs ?? SILENT_MS;
    this.foldPages = opts.foldPages ?? FOLD_PAGES;
    this.foldMs = opts.foldMs ?? FOLD_MS;
    this.capPages = opts.capPages ?? CAP_PAGES;
  }

  start(): void {
    if (this.worker || this.store.db.memory) return;
    let w: Worker;
    try { w = new Worker(new URL('./checkpoint-worker.ts', import.meta.url), { workerData: { file: this.store.db.name, everyMs: this.everyMs, foldPages: this.foldPages, foldMs: this.foldMs } }); }
    catch (e) { this.down((e as Error).message); return; }
    this.worker = w;
    this.store.db.pragma('wal_autocheckpoint = 0');
    let why = 'the worker ended';
    const alive = () => {
      if (this.silent) clearTimeout(this.silent);
      this.silent = setTimeout(() => { why = `no round in ${Math.round(this.silentMs / 60_000)} minutes`; void w.terminate(); }, this.silentMs);
      this.silent.unref();
    };
    alive();
    w.on('message', (c: Checkpoint) => {
      alive();
      const due = c.frames > (c.ms <= this.foldMs ? this.foldPages : this.capPages) && c.checkpointed === c.frames;
      if (due && !this.store.closed) this.store.db.pragma('wal_checkpoint(PASSIVE)');
      // Only now: a round of the worker's own while hq folds would refuse hq's. Never after a stop: it would hold the thread for one more.
      if (this.worker === w) w.postMessage('next');
      this.onRound?.(c);
    });
    w.once('error', (e) => { why = e.message; });
    w.once('exit', () => { if (this.worker === w) { this.worker = null; this.down(why); } });
    w.unref(); // after the listeners: a 'message' listener refs it again
  }

  /** The checkpoints go back to hq's own commits. */
  private down(why: string): void {
    if (this.silent) clearTimeout(this.silent);
    this.silent = null;
    if (this.store.closed) return;
    this.store.db.pragma(`wal_autocheckpoint = ${AUTO_PAGES}`);
    this.store.emit('hq.checkpointer_down', null, { why });
  }

  /** Before the store closes: the last connection to close folds the WAL into hq.db, as before. */
  async stop(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    if (this.silent) clearTimeout(this.silent);
    this.silent = null;
    if (!w) return;
    const ended = new Promise<void>((r) => w.once('exit', () => r()));
    w.ref(); // or the process may end here, before the store closes
    w.postMessage('stop');
    await ended;
  }
}
