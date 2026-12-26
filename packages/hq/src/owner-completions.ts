import { OWNER } from '@company/shared';
import { OWN_WORDS } from './inbox.ts';
import type { Store } from './store.ts';
import type { Mailbox } from './mailbox.ts';
import type { TaskRow } from './scheduler.ts';
import { proofLines, taskProof } from './task-proof.ts';

/** Of each store: the tasks he already heard about, by the time they were done (one that is done again is a new report). */
const reportedBy = new WeakMap<Store, Map<number, number>>();

/** Give the opener ten minutes to report; a fixed message id makes retries and duplicate closes harmless. */
export function ownerCompletions(store: Store, mailbox: Mailbox): void {
  // Every task of his that ever finished comes back here (842 on 24/12), every 30 seconds: the list is read from its index alone, and one
  // that was reported is not looked up again (task 3809).
  const done = store.db.prepare(`SELECT id, owner_done_at FROM tasks WHERE for_owner = 1 AND +state IN ('done','closed')
    AND owner_done_at IS NOT NULL AND owner_done_at <= ?`).all(store.now() - 10 * 60_000) as { id: number; owner_done_at: number }[];
  let settled = reportedBy.get(store);
  if (!settled) reportedBy.set(store, settled = new Map());
  const byId = store.db.prepare('SELECT * FROM tasks WHERE id = ?');
  const byRef = store.db.prepare(`SELECT 1 FROM messages WHERE ref = ? AND to_identity = ? AND kind = 'tell' LIMIT 1`);
  const byOpener = store.db.prepare(`SELECT 1 FROM messages WHERE from_identity = ? AND to_identity = ? AND created_at >= ? AND created_at <= ? AND kind = 'tell' AND ${OWN_WORDS('id')} LIMIT 1`);
  for (const d of done) {
    if (settled.get(d.id) === d.owner_done_at) continue;
    const task = byId.get(d.id) as TaskRow;
    const opener = (JSON.parse(task.labels) as string[]).find((s) => s.startsWith('opened-by:'))?.slice(10);
    if (!opener || task.awaiting === 'check' || task.awaiting === 'verify' || !task.summary) continue;
    // Two lookups, not one OR: as one statement it walked all of the owner's messages for every task, 2.8GB of reads on the event loop every 30s (task 1589).
    const reported = byRef.get(`task-${task.id}`, OWNER) ?? byOpener.get(opener, OWNER, task.owner_done_at!, task.owner_done_at! + 10 * 60_000);
    if (reported) { settled.set(d.id, d.owner_done_at); continue; }
    mailbox.tell({ msg_id: `task-${task.id}-owner-complete`, from: opener, to: OWNER,
      ref: `task-${task.id}`, body: `הסתיים: ${task.summary}${proofLines(taskProof(store, task.id))}` });
  }
}
