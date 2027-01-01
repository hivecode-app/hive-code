// The checkpoints of hq.db's WAL, on their own thread with their own connection (checkpoint.ts, task 3809). PASSIVE: it
// waits for no lock and holds none that hq's writes or reads need; what is written while it runs is left for the next round.
import { fdatasyncSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

const { file, everyMs, foldPages, foldMs } = workerData as { file: string; everyMs: number; foldPages: number; foldMs: number };
const db = new Database(file, { fileMustExist: true });
db.pragma('synchronous = NORMAL'); // as hq's: the WAL is synced before its pages go into the db, the db before the WAL starts over
db.pragma('wal_autocheckpoint = 0');

// SQLite leaves the fsync of hq.db to whoever folds the last frame. When hq wrote during a round that is hq, on its loop, for
// every page folded here: up to 8 seconds on a busy disk. So it is done here, on the descriptor SQLite itself holds: to open and
// close hq.db here would drop the locks SQLite has on it in this process. Looked up each time: another connection may have closed.
const path = realpathSync(file);
const sync = (): boolean => {
  try {
    const fd = readdirSync('/proc/self/fd').find((n) => { try { return readlinkSync(`/proc/self/fd/${n}`) === path; } catch { return false; } });
    if (!fd) return false;
    fdatasyncSync(Number(fd));
    return true;
  } catch { return false; } // no /proc, or closed just now: hq's fold syncs
};

/** Rounds in a row, at most. */
const TRIES = 5;
let again: NodeJS.Immediate | null = null;

const round = (tries: number) => {
  again = null;
  const from = performance.now();
  const [r] = db.pragma('wal_checkpoint(PASSIVE)') as { log: number; checkpointed: number }[];
  const synced = sync();
  const ms = performance.now() - from;
  // A long round: the next one folds what was written during it. Not in a loop: a stop comes in between.
  if (r!.log > foldPages && ms > foldMs && tries < TRIES) { again = setImmediate(round, tries + 1); return; }
  parentPort!.postMessage({ frames: r!.log, checkpointed: r!.checkpointed, ms, tries, synced });
};
// The next round counts from hq's answer to this one: hq may fold what is left, and a round here at that moment refuses it (one
// checkpoint at a time). On an interval, rounds longer than it came back to back, and the WAL never started over.
let timer = setTimeout(round, everyMs, 1);
parentPort!.on('message', (m) => {
  clearTimeout(timer);
  if (m === 'next') { timer = setTimeout(round, everyMs, 1); return; }
  if (again) clearImmediate(again);
  db.close();
  parentPort!.close();
});
