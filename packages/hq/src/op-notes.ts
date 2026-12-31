// What the worker must hear about an op that was accepted (a status done that does not close, an estimate that was not recorded).
// It is in the op's ack: a tool call that still waits (`listening`) gets it as its result, and with nobody waiting it goes as a
// message. The ack is stored, so an op sent again carries the same notes.
import type { OpAck, OpNote, WalEntry } from '@company/shared';
import type { Mailbox } from './mailbox.ts';
import type { Store } from './store.ts';

/** The notes as messages. The id of a note is the id of its message, so a second time changes nothing. */
export function tellNotes(mailbox: Mailbox, e: WalEntry, ack: OpAck): void {
  for (const n of ack.notes ?? []) mailbox.tell({ msg_id: n.id, from: 'hq', to: e.identity, kind: 'system', priority: n.priority, ...(n.ref ? { ref: n.ref } : {}), body: n.body });
}

export function noteOf(store: Store, op: string, suffix: string): OpNote | undefined {
  const row = store.db.prepare('SELECT ack FROM ops WHERE id = ?').get(op) as { ack: string } | undefined;
  return row && (JSON.parse(row.ack) as OpAck).notes?.find((n) => n.id === `${op}-${suffix}`);
}

/** The worker heard it, in the reply or as a message. */
export const wasTold = (store: Store, mailbox: Mailbox, op: string, suffix: string): boolean => !!mailbox.get(`${op}-${suffix}`) || !!noteOf(store, op, suffix);
