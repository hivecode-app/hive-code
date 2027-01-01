// The thread that reads the tasks and his messages for the app's search (search.ts), with a read-only connection of its own.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { scan } from './search.ts';

const { file } = workerData as { file: string };
const db = new Database(file, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
parentPort!.on('message', ({ id, job }: { id: number; job: string }) => {
  try { parentPort!.postMessage({ id, value: scan(db, job) }); }
  catch (e) { parentPort!.postMessage({ id, error: (e as Error).message }); }
});
