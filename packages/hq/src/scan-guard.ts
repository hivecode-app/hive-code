// Task 2335: hq's freezes of 3 to 30 seconds were its own queries reading history from disk on the event loop, one
// synchronous pread at a time (7ms each under load, 400ms at worst): a scan of `ops` to find three pending rows, every
// `task.state` event to answer "did this task ever run". The class, not the case: under HQ_SCAN_GUARD=1 (the test run),
// every statement hq prepares is planned first, and one that walks a whole history table with no index fails where it
// is prepared, also when it walks it through an index (`SCAN ... USING INDEX`): only a SEARCH is bounded. What it cannot
// see: a SEARCH that still reads every row of a kind (`type = ?` on events, for a question about one task); that is for
// the review.
// hq.db has no ANALYZE statistics, so the plan in a test's empty store is the plan in production.
import type { Database } from 'better-sqlite3';

/** The tables that grow with history: a statement that walks one of them reads more of the disk every day. */
export const HISTORY = ['events', 'ops', 'messages', 'resource_usage', 'probe_results', 'root_samples'] as const;

/**
 * Statements that walk a history table on purpose, by the start of their SQL, each with why. Not for a query on a hot path:
 * index it instead (see store.ts MIGRATIONS for the partial indexes and why a query must name their WHERE).
 */
export const ALLOWED: { sql: string; why: string }[] = [
  ...(['probe_results', 'root_samples'] as const).flatMap((t) => [
    { sql: `DELETE FROM ${t} WHERE rowid <= ?`, why: 'pruneOldest: as for events' },
    { sql: `SELECT rowid AS k, ts FROM ${t} ORDER BY rowid LIMIT ?`, why: 'pruneOldest: as for events' },
  ]),
  { sql: 'DELETE FROM resource_usage WHERE rowid <= ?', why: 'pruneOldest: as for events' },
  { sql: 'SELECT rowid AS k, at AS ts FROM resource_usage ORDER BY rowid LIMIT ?', why: 'pruneOldest: as for events' },
  { sql: "SELECT m.id AS message, m.from_identity AS sender, m.created_at, json_extract(a.value, '$.id') AS upload",
    why: 'the files screen: walks only messages_files, the messages that carry files, and never a row of theirs (1,550 of 138,775 in one company)' },
  { sql: 'DELETE FROM events WHERE seq <= ?',
    why: 'pruneOldest: a range on the key from the start, and every row it reads is one it deletes, a step at a time' },
  { sql: 'SELECT seq AS k, ts FROM events ORDER BY seq LIMIT ?',
    why: 'pruneOldest: in seq order, which is ts order, one step of the oldest; it stops at the first event inside the month' },
  { sql: `SELECT o.id, o.identity, o.args, o.received_at FROM ops o WHERE o.rowid IN (SELECT p.rowid FROM ops p`,
    why: 'memory files and registries: PENDING_MEMORY_OPS walks only ops_memory_file, the remembers that name a file (62 pages on 19/11), and reads a row only for one that waits' },
  { sql: `SELECT * FROM ops o WHERE op = 'open_ticket'`,
    why: 'drainPendingTickets, once at start: walks only ops_open_ticket, the tickets ever opened (180 pages on 19/11)' },
  { sql: `SELECT rowid, id, json_extract(ack, '$.result.task') AS task FROM ops WHERE op = 'open_team' AND +rowid > ?`,
    why: 'the task list (task-product.ts openOps): walks only ops_open_team, which holds the task too, so no row is read (2,537 calls, 11 ms on a cold disk on 24/11)' },
  { sql: `SELECT id, args FROM ops INDEXED BY ops_replaces`,
    why: 'which memory records were replaced (memory-replaced.ts): walks only ops_replaces, the records that replace or restore another' },
  { sql: `SELECT id, identity, args, received_at FROM ops INDEXED BY ops_decisions`,
    why: 'the decision log (decisions.ts rows): walks only ops_decisions, the recorded decisions' },
  { sql: `SELECT id, args FROM ops INDEXED BY ops_rules`,
    why: 'the "ask me next time" rules (decisions.ts rules): walks only ops_rules, the few the owner set' },
];

/**
 * The names the plan gives each history table in `sql`: itself, and the alias it has there (`FROM ops o` is `SCAN o`).
 * After FROM, JOIN, UPDATE or INTO, or a comma in a FROM list; bare, "quoted", `quoted` or [bracketed].
 */
export function historyNames(sql: string): Map<string, string> {
  const names = new Map<string, string>();
  const kw = 'WHERE|JOIN|LEFT|RIGHT|FULL|INNER|CROSS|NATURAL|ON|ORDER|GROUP|HAVING|LIMIT|SET|USING|NOT|INDEXED|VALUES|UNION|EXCEPT|INTERSECT|WINDOW|RETURNING|DEFAULT';
  const re = new RegExp(`(?:\\b(?:FROM|JOIN|UPDATE|INTO)|,)\\s*["\`\\[]?(${HISTORY.join('|')})["\`\\]]?(?![\\w.(])(?:\\s+(?:AS\\s+)?(?!(?:${kw})\\b)([A-Za-z_]\\w*))?`, 'gi');
  for (let m = re.exec(sql); m; m = re.exec(sql)) {
    names.set(m[1]!.toLowerCase(), m[1]!.toLowerCase());
    if (m[2]) names.set(m[2], m[1]!.toLowerCase());
  }
  return names;
}

/**
 * A plan line that walks all of a history table: `SCAN events`, `SCAN o` for `ops o`, and also through an index (`SCAN
 * messages USING INDEX messages_from_at` reads every row in the index's order, and a covering one every index entry). A
 * SEARCH is bounded, except a range on the key open at one end (`USING INTEGER PRIMARY KEY (rowid>?)`, or `<`) in a
 * statement with no LIMIT ([limited]): it reads from that row to the end of the table, and from 0, as a cursor kept in memory
 * is on every start, that is all of it (task 2545: /api/tasks read every `ops` row on its first call after a start). With a
 * LIMIT it stops after that many rows. Its table, or null.
 */
export function walksHistory(line: string, names: Map<string, string>, limited = false): string | null {
  const m = /^SCAN (\w+)\b/.exec(line) ?? (limited ? null : /^SEARCH (\w+) USING INTEGER PRIMARY KEY \(rowid[<>]=?\?\)$/.exec(line));
  return m ? names.get(m[1]!) ?? null : null;
}

/** `?`, `?NNN` and `:name`/`@name`/`$name` outside string literals: what to bind (all null) so the plan can be read. */
export function params(sql: string): { positional: number; named: string[] } {
  let positional = 0;
  let maxNumbered = 0;
  const named = new Set<string>();
  const re = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\?(\d+)?|[:@$]([A-Za-z_]\w*)/g;
  for (let m = re.exec(sql); m; m = re.exec(sql)) {
    if (m[0][0] === "'" || m[0][0] === '"') continue;
    if (m[0][0] === '?') { if (m[1]) maxNumbered = Math.max(maxNumbered, Number(m[1])); else positional++; } else named.add(m[2]!);
  }
  return { positional: Math.max(positional, maxNumbered), named: [...named] };
}

/** The plan of `sql`, one line per step, each with its table as SQLite names it (an alias stays as written). */
export function plan(db: Database, sql: string): string[] {
  const { positional, named } = params(sql);
  const args: unknown[] = Array(positional).fill(null);
  if (named.length) args.push(Object.fromEntries(named.map((n) => [n, null])));
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[];
  return rows.map((r) => r.detail);
}

/**
 * Whether the statement is prepared by hq's own code, not by a test reading the store to check it: the first caller outside
 * this file is not in a package's test folder (`packages/<p>/test/`), so a checkout under a folder named `test` is still judged.
 */
function fromHq(): boolean {
  const caller = (new Error().stack ?? '').split('\n').slice(1).find((l) => !l.includes('scan-guard.ts'));
  return !caller || !/[\\/]packages[\\/][^\\/]+[\\/]test[\\/]/.test(caller);
}

/**
 * Patches db.prepare: a statement whose plan walks a history table, and is not in ALLOWED, throws where it is prepared, and
 * fails the test file's process too (exit code 1), since the code under test may catch the throw. `report`: only prints.
 * `mine`: whether the statement is hq's (default: not prepared from a test file).
 */
export function guardScans(db: Database, opts: { mode?: 'throw' | 'report'; allowed?: typeof ALLOWED; mine?: () => boolean } = {}): void {
  const { mode = 'throw', allowed = ALLOWED, mine = fromHq } = opts;
  const prepare = db.prepare.bind(db);
  const seen = new Set<string>();
  (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    const stmt = prepare(sql);
    if (!seen.has(sql) && !/^\s*(EXPLAIN|PRAGMA)\b/i.test(sql) && mine()) {
      seen.add(sql);
      const flat = sql.replace(/\s+/g, ' ').trim();
      if (!allowed.some((a) => flat.startsWith(a.sql))) {
        let lines: string[] = [];
        try { lines = plan(db, sql); } catch { /* not plannable alone (e.g. a temp table not there yet): nothing to say */ }
        const names = historyNames(sql);
        const limited = /\bLIMIT\b/i.test(sql);
        for (const l of lines) {
          const t = walksHistory(l, names, limited);
          if (!t) continue;
          const msg = `scan-guard: this statement walks all of \`${t}\` (${l}). Index it, or add it to ALLOWED in scan-guard.ts with why:\n${flat}`;
          console.error(msg);
          if (mode === 'report') break;
          process.exitCode = 1;
          throw new Error(msg);
        }
      }
    }
    return stmt;
  }) as typeof db.prepare;
}
