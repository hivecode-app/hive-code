// "Let hq finish what it is doing" for a test, without a sleep (task 2292). A sleep of 50-100 ms before the injected clock
// jumps assumed a socket round trip and the work it starts end within it; at load 28 on 8 cores they did not, and the
// clock moved past the delivery timeout while a delivery was still on its way.
import type { TestEnv } from './helpers.ts';

/** What changes when hq does anything that a test reads: its events, its messages and its shifts. */
function mark(env: Pick<TestEnv, 'hq'>): string {
  const db = env.hq.store.db;
  const ev = db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events').get() as { n: number };
  const msgs = db.prepare(`SELECT COALESCE(group_concat(id || ':' || state || ':' || COALESCE(error, '') || ':' || COALESCE(shift_id, ''), '|'), '') AS s
    FROM (SELECT * FROM messages ORDER BY id)`).get() as { s: string };
  const shifts = db.prepare(`SELECT COALESCE(group_concat(id || ':' || state, '|'), '') AS s FROM (SELECT * FROM shifts ORDER BY id)`).get() as { s: string };
  return `${ev.n}#${msgs.s}#${shifts.s}`;
}

/**
 * Resolves once hq is at rest: nothing it started in the background is still running (store.idle), and every frame a
 * connected host wrote has been read. The second is a round trip: a ping's reply comes after every frame the host wrote
 * before it, on the same ordered socket, and hq handles each frame as it reads it. Repeated until a round changes nothing,
 * since what one step ends can start the next (a host up → `live` → the flush delivers).
 */
export async function quiet(env: Pick<TestEnv, 'hq'>): Promise<void> {
  const { hq } = env;
  let before = '';
  for (let round = 0; round < 200; round++) {
    await hq.store.idle();
    for (const s of hq.shifts.active()) {
      const c = hq.shifts.connection(s.id);
      // false: no reply within its own timeout on a starved machine, or the socket closed. Both are seen by the next round.
      if (c) await c.ping().catch(() => false);
    }
    await new Promise((r) => setImmediate(r));
    await hq.store.idle();
    const now = mark(env);
    if (now === before) return;
    before = now;
  }
  throw new Error('hq never came to rest');
}
