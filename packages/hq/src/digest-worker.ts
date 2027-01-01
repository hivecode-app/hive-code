// The thread that reads a week of the latency probes for the daily jitter digest (probes.ts Digester), with a read-only
// connection of its own.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { answerDigest, type DigestJob } from './probes.ts';

const { file } = workerData as { file: string };
const db = new Database(file, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
parentPort!.on('message', ({ id, job }: { id: number; job: DigestJob }) => {
  try { parentPort!.postMessage({ id, value: answerDigest(db, job) }); }
  catch (e) { parentPort!.postMessage({ id, error: (e as Error).message }); }
});
