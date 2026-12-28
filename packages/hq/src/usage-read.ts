// The usage card's first read of the event log (usage.ts UsageFeed, task 2280), on its own thread with a read-only
// connection: two days of four event types, spread over the whole file, came cold from disk in 18.5 seconds on 19/11,
// and on hq's loop that was a frozen hq. The read stops at the MAX(seq) it saw first; hq keeps what came after.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { readRows } from './usage.ts';

const { file, since } = workerData as { file: string; since: number };
const db = new Database(file, { readonly: true, fileMustExist: true });
try {
  const last = (db.prepare('SELECT COALESCE(MAX(seq), 0) s FROM events').get() as { s: number }).s;
  parentPort!.postMessage({ rows: readRows({ db }, since, last), last });
} finally { db.close(); }
