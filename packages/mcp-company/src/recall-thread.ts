// The thread of localRecallInThread (recall.ts).
import { parentPort, workerData } from 'node:worker_threads';
import { localRecall } from './recall.ts';

parentPort!.postMessage(localRecall(...workerData as Parameters<typeof localRecall>));
