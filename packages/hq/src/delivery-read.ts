// When a `delivered` message counts as read without its echo. One rule for
// the end of a shift (mailbox.ts requeueUndelivered) and for the v55 migration (store.ts), so the two never drift.
// No imports: store.ts loads it while it builds its migrations.

/**
 * SQL over messages m: there is evidence the worker read it, though its CLI never echoed `started` (Codex never does,
 * #448). Either it answered it (a message of its with `ref` to it), or its shift worked after it was delivered: the
 * engine wrote text, called a tool or ended a turn after the event of the delivery, in the event log's order (two can
 * share a millisecond). Not `last_event_at`: a lifecycle frame (the exit itself) moves it. The search starts at the
 * shift's first `shift.state`, so it reads that shift's events only.
 */
const SHIFT_START = `COALESCE((SELECT MIN(x.seq) FROM events x WHERE x.identity = m.to_identity AND x.type = 'shift.state'
  AND json_extract(x.data, '$.shift') = m.shift_id), 0)`;
const DELIVERED_SEQ = `(SELECT MAX(y.seq) FROM events y WHERE y.identity = m.to_identity AND y.type = 'message.state' AND y.seq > ${SHIFT_START}
  AND json_extract(y.data, '$.id') = m.id AND json_extract(y.data, '$.state') = 'delivered')`;
/** It answered it: the one evidence that holds even when what the CLI still queues is not known. */
export const ANSWERED = `EXISTS (SELECT 1 FROM messages r WHERE r.ref = m.id AND r.from_identity = m.to_identity)`;
export const READ_WITHOUT_ECHO = `(${ANSWERED}
  OR EXISTS (SELECT 1 FROM events e WHERE e.identity = m.to_identity AND e.type IN ('engine.text','engine.tool_use','engine.result')
    AND e.seq > COALESCE(${DELIVERED_SEQ}, ${SHIFT_START}) AND json_extract(e.data, '$.shift') = m.shift_id
    AND e.ts >= COALESCE(m.delivered_at, 0)))`;

/** Why an owner's message a migration found unread, older than a day, was not sent again (store.ts v55, v66). The owner is told of these once (mailbox.ts tellOldUnread). */
export const OLD_UNREAD = 'לא נקראה בזמן, וישנה מכדי לשלוח אותה עכשיו';
