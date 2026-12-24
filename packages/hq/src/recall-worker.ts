// The thread that answers recall (recall.ts, task 3809), with a read-only connection of its own. One question at a time.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { answer, type RecallJob } from './recall.ts';

const { file, companyHome } = workerData as { file: string; companyHome: string };
const db = new Database(file, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
parentPort!.on('message', ({ id, job }: { id: number; job: RecallJob }) => {
  try { parentPort!.postMessage({ id, value: answer(db, companyHome, job) }); }
  catch (e) { parentPort!.postMessage({ id, error: (e as Error).message }); }
});
