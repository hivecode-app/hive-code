// SQLite WAL store (B.11). One process (hq) writes; migrations run on open via PRAGMA user_version.
// Every state change that a client may care about goes through `emit()` → events table (CDC, B.8) → WS.
import Database from 'better-sqlite3';
import { chmodSync, mkdirSync } from 'node:fs';
import { totalmem } from 'node:os';
import { dirname } from 'node:path';
import { DEFAULT_NAMES, pre, type HqEvent, type IdentityId } from '@company/shared';
import { ANSWERED, OLD_UNREAD, READ_WITHOUT_ECHO } from './delivery-read.ts';
import { guardScans } from './scan-guard.ts';

export type DB = Database.Database;

// hq.db is deployed (hq-host, since 19/10): every change is a new migration appended below — never an edit
// of a shipped one.
const MIGRATIONS: string[] = [
  // 1 — phase 1 schema
  `
  CREATE TABLE identities (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    symbol TEXT NOT NULL DEFAULT '',
    team TEXT,
    team_kind TEXT,                 -- permanent | project | task
    project TEXT,
    reports_to TEXT,
    lifecycle TEXT NOT NULL DEFAULT 'lead',  -- lead | resident | dormant | ephemeral
    source TEXT NOT NULL DEFAULT 'org',      -- org (company/org.yaml) | runtime (task workers)
    active INTEGER NOT NULL DEFAULT 1,
    data TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE shifts (
    id TEXT PRIMARY KEY,            -- <identity>-<n>
    identity TEXT NOT NULL REFERENCES identities(id),
    shift_no INTEGER NOT NULL,
    session_id TEXT,
    state TEXT NOT NULL,            -- starting | live | ended | dead
    kind TEXT NOT NULL DEFAULT 'work', -- work | resident | foreign | chat
    host_pid INTEGER,
    pid INTEGER,                    -- claude pid
    proc_start TEXT,                -- /proc/<pid>/stat starttime: pid + procStart = alive (B.5)
    host_seq INTEGER NOT NULL DEFAULT 0,  -- last host log seq persisted; hello.since on reconnect
    host_log_id TEXT,               -- the host's durable log id; dedupe key is (host_log_id, seq)
    spool_cursor TEXT,
    socket_path TEXT,
    unit TEXT,
    account TEXT,
    task_id INTEGER,
    machine TEXT NOT NULL DEFAULT 'local',
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT,
    last_event_at INTEGER,
    in_turn INTEGER NOT NULL DEFAULT 0,
    long_tool INTEGER NOT NULL DEFAULT 0,
    rate_limited_until INTEGER,
    stuck_since INTEGER,
    nudged_at INTEGER,
    interrupted_at INTEGER,
    dead_signals INTEGER NOT NULL DEFAULT 0,
    last_ping_ok_at INTEGER,        -- claude answered a control_request (bet 4 liveness)
    unit_released_at INTEGER,       -- the ended run's unit was disabled (won't return at boot)
    run_start_seq INTEGER,          -- seq of the latest lifecycle 'starting'; earlier frames belong to older runs
    UNIQUE (identity, shift_no)
  );
  CREATE INDEX shifts_identity ON shifts(identity, state);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,            -- msg_id: idempotency key (B.4)
    from_identity TEXT NOT NULL,
    to_identity TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'tell',
    body TEXT NOT NULL,
    urgency TEXT NOT NULL DEFAULT 'normal',
    priority TEXT NOT NULL DEFAULT 'next',
    ref TEXT,
    state TEXT NOT NULL DEFAULT 'queued',   -- queued | delivered | seen | handled | failed
    attempts INTEGER NOT NULL DEFAULT 0,
    resurrected INTEGER NOT NULL DEFAULT 0,
    held_by_cli INTEGER NOT NULL DEFAULT 0, -- 1 on a queued one: a host from before resend left it in its CLI's queue; sent again at the next start
    shift_id TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    last_attempt_at INTEGER,
    delivered_at INTEGER,
    seen_at INTEGER,
    handled_at INTEGER,
    failed_at INTEGER
  );
  CREATE INDEX messages_to ON messages(to_identity, state);
  CREATE INDEX messages_state ON messages(state, last_attempt_at);

  CREATE TABLE asks (
    id TEXT PRIMARY KEY,
    from_identity TEXT NOT NULL,
    question TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    blocking INTEGER NOT NULL DEFAULT 0,
    urgency TEXT NOT NULL DEFAULT 'normal',
    state TEXT NOT NULL DEFAULT 'open',     -- open | escalated | answered | cancelled
    answer TEXT,
    answered_by TEXT,                        -- owner | manager
    created_at INTEGER NOT NULL,
    escalated_at INTEGER,
    answered_at INTEGER
  );
  CREATE INDEX asks_state ON asks(state, blocking, created_at);

  CREATE TABLE inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    from_identity TEXT,
    urgency TEXT NOT NULL DEFAULT 'normal',
    blocking INTEGER NOT NULL DEFAULT 0,
    ref TEXT,
    dedupe_key TEXT UNIQUE,
    state TEXT NOT NULL DEFAULT 'open',      -- open | resolved | dismissed
    created_at INTEGER NOT NULL,
    resolved_at INTEGER,
    pushed_at INTEGER,
    push_error TEXT,
    acked_at INTEGER,
    telegram_at INTEGER,
    telegram_failures INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX inbox_state ON inbox(state, created_at);

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    identity TEXT,
    data TEXT NOT NULL DEFAULT 'null'
  );
  CREATE INDEX events_identity ON events(identity, seq);

  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ref TEXT UNIQUE,                         -- e.g. lumo#3711
    project TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'store',    -- store | github
    state TEXT NOT NULL DEFAULT 'queued',    -- proposal | queued | open | interrupted | running | parked | needs_decision | done
    labels TEXT NOT NULL DEFAULT '[]',
    priority INTEGER NOT NULL DEFAULT 2,     -- p0..p3
    night_weight REAL NOT NULL DEFAULT 1,
    worktree TEXT,
    carried_over INTEGER NOT NULL DEFAULT 0, -- was in last night's queue and not finished
    identity TEXT,
    shift_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER
  );
  CREATE INDEX tasks_state ON tasks(state);

  CREATE TABLE accounts (
    name TEXT PRIMARY KEY,
    email TEXT,
    org TEXT,
    plan TEXT,
    token_path TEXT,                         -- file (600) under state/accounts — never the token itself
    expires_at INTEGER,
    health TEXT NOT NULL DEFAULT 'unknown',
    five_hour_pct REAL,
    seven_day_pct REAL,
    five_hour_resets_at INTEGER,
    seven_day_resets_at INTEGER,
    snapshot_at INTEGER
  );

  CREATE TABLE toggles (
    key TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    manual INTEGER NOT NULL DEFAULT 0,       -- "כובה ידנית"
    description TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE probe_state (
    probe_id TEXT PRIMARY KEY,               -- <project>/<id>
    project TEXT NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    anomaly_open INTEGER NOT NULL DEFAULT 0,
    last_run_at INTEGER,
    last_ok_at INTEGER,
    last_status INTEGER,
    last_latency_ms INTEGER,
    last_error TEXT
  );
  CREATE TABLE probe_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    probe_id TEXT NOT NULL,
    ok INTEGER NOT NULL,
    status INTEGER,
    latency_ms INTEGER,
    error TEXT,
    ts INTEGER NOT NULL
  );
  CREATE INDEX probe_results_probe ON probe_results(probe_id, ts);

  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    keys TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_ok_at INTEGER,
    failures INTEGER NOT NULL DEFAULT 0
  );

  -- Every write from mcp-company/hooks (company-api.ts WalEntry), stored first: idempotency on id.
  CREATE TABLE ops (
    id TEXT PRIMARY KEY,
    identity TEXT NOT NULL,
    shift TEXT,
    session_id TEXT,
    op TEXT NOT NULL,
    args TEXT NOT NULL,
    ts TEXT,
    received_at INTEGER NOT NULL,
    ack TEXT NOT NULL
  );
  CREATE INDEX ops_identity ON ops(identity, op, received_at);

  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 2 — a reply the owner got as the worker's own assistant text (chat.md §2.3א): the engine messageId of
  // that text, so the app shows the streamed bubble and the stored message as one item.
  `
  ALTER TABLE messages ADD COLUMN text_ref TEXT;
  `,
  // 3 — night mode (B.16): one row per night, which tasks were in its queue, and every interval a slot sat empty
  // while the queue was not (with the reason). The morning summary is computed from these and stored on the night.
  `
  CREATE TABLE nights (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    until_at INTEGER,                        -- the hour he set; NULL = until his first message in the morning
    scope TEXT,                              -- JSON array of projects ("רק לומו"), NULL = all active
    note TEXT,                               -- the rest of what he wrote ("בלי פריסות"), passed to every night task
    started_by TEXT,
    end_reason TEXT,
    summary TEXT
  );
  CREATE TABLE night_tasks (
    night_id INTEGER NOT NULL,
    task_id INTEGER NOT NULL,
    first_seen_at INTEGER NOT NULL,
    PRIMARY KEY (night_id, task_id)
  );
  CREATE TABLE night_empty (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    night_id INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    reason TEXT NOT NULL
  );
  CREATE INDEX night_empty_night ON night_empty(night_id);
  `,
  // 4 — devices and passkeys (auth.ts, #23). Device tokens are stored as sha256 only.
  `
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );

  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    via TEXT NOT NULL,
    passkey_id TEXT REFERENCES passkeys(id),
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    revoked_at INTEGER
  );

  CREATE TABLE pair_codes (
    code_hash TEXT PRIMARY KEY,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by TEXT
  );
  `,
  // 5 — accounts manager (B.7, issue #25): a managed config dir per extra account, identity check, block window
  `
  ALTER TABLE accounts ADD COLUMN label TEXT NOT NULL DEFAULT '';
  ALTER TABLE accounts ADD COLUMN expect TEXT NOT NULL DEFAULT '';   -- the email (or its local part) he asked to connect
  ALTER TABLE accounts ADD COLUMN config_dir TEXT;                    -- NULL = the CLI's own ~/.claude login (dir-0016)
  ALTER TABLE accounts ADD COLUMN account_uuid TEXT;                  -- from /api/oauth/profile: two rows never share one
  ALTER TABLE accounts ADD COLUMN verified_at INTEGER;
  ALTER TABLE accounts ADD COLUMN blocked_until INTEGER;              -- rate limit rejected until (ms)
  ALTER TABLE accounts ADD COLUMN note TEXT;                          -- last verdict, in Hebrew, for the app
  `,
  // B.9 tab handoff (tab/handoffs.ts). The token and the phone's cookie are stored hashed.
  `
  ALTER TABLE inbox ADD COLUMN link TEXT;                             -- where "פתיחה" goes (a handoff link)
  CREATE TABLE tab_handoffs (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    from_identity TEXT,
    inbox_id INTEGER,
    target_id TEXT NOT NULL,                 -- CDP target of the tab being handed over
    own_window INTEGER NOT NULL DEFAULT 0,   -- hq opened this window, and closes it at the end
    url TEXT NOT NULL DEFAULT '',
    domain TEXT NOT NULL DEFAULT '',         -- the login lock: one live handoff per site
    what TEXT NOT NULL DEFAULT '',
    need TEXT,
    state TEXT NOT NULL DEFAULT 'live',      -- live | done | expired | closed | cancelled
    bound_hash TEXT,                         -- the first device that opened the link
    viewed INTEGER NOT NULL DEFAULT 0,       -- a phone viewport may be on the tab (cleared after a restart)
    final_url TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ended_at INTEGER,
    ended_by TEXT
  );
  CREATE INDEX tab_handoffs_live ON tab_handoffs(state, domain);
  CREATE INDEX tab_handoffs_inbox ON tab_handoffs(inbox_id);
  `,
  // v7: where the run's CLI ran. Claude Code keeps sessions per cwd: a new cwd means a new shift, not a resume.
  `ALTER TABLE shifts ADD COLUMN cwd TEXT;`,
  // v8: images the owner attaches in the app (uploads.ts). A message lists them by id, with what the app shows.
  `
  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    path TEXT NOT NULL,                      -- <state>/uploads/<id>.<ext>: what the worker opens with Read
    created_at INTEGER NOT NULL
  );
  ALTER TABLE messages ADD COLUMN attachments TEXT;                   -- JSON [{id,name,mime,bytes}], NULL = none
  `,
  // v9: the first line of a question or GO in his words ("עדכון לאפליקציה: תמונות בצ'אט"); the details fold under it.
  `
  ALTER TABLE asks ADD COLUMN headline TEXT;
  ALTER TABLE inbox ADD COLUMN headline TEXT;
  `,
  // v10: "לא עכשיו" is his, kept here: the card stays down with the others he put off, on every device and refresh (#74).
  `ALTER TABLE inbox ADD COLUMN snoozed_at INTEGER;`,
  // v11: unread and mute per conversation, his on every device (conversations.ts, as in WhatsApp). What was
  // already there when this shipped counts as read: a deploy must not light up every old conversation.
  `
  CREATE TABLE conversations (
    identity TEXT PRIMARY KEY,
    read_at INTEGER NOT NULL DEFAULT 0,      -- he read everything from this worker up to here
    muted_until INTEGER,                     -- NULL = not muted; MUTE_FOREVER = always
    alert_at INTEGER,                        -- created_at of the newest message that was allowed to alert him
    updated_at INTEGER NOT NULL
  );
  INSERT INTO conversations (identity, read_at, updated_at)
    SELECT from_identity, MAX(created_at), MAX(created_at) FROM messages WHERE to_identity = 'owner' GROUP BY from_identity;
  `,
  // v12: what a finished task did, one line in his words ("התמונות עלו"), from status done or close_team (#53).
  `ALTER TABLE tasks ADD COLUMN summary TEXT;`,
  // v13: "מה לבדוק" (awaiting.ts, #108): a finished task that waits for a deploy or for him to check something,
  // the PR it merged in (a deploy reports PRs), and every deploy that was reported.
  `
  ALTER TABLE tasks ADD COLUMN awaiting TEXT;                         -- NULL | deploy | check
  ALTER TABLE tasks ADD COLUMN awaiting_note TEXT;                    -- one line in his words
  ALTER TABLE tasks ADD COLUMN awaiting_at INTEGER;
  ALTER TABLE tasks ADD COLUMN pr TEXT;                               -- PR number in the project's repo
  CREATE INDEX tasks_awaiting ON tasks(awaiting) WHERE awaiting IS NOT NULL;
  CREATE TABLE deploys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    sha TEXT NOT NULL,
    target TEXT,                             -- hq | app | caddy | all, or the project's own word
    tasks TEXT NOT NULL DEFAULT '[]',        -- JSON task ids it reported
    prs TEXT NOT NULL DEFAULT '[]',          -- JSON PR numbers it reported
    cleared TEXT NOT NULL DEFAULT '[]',      -- JSON task ids that left "מה לבדוק" because of it
    created_at INTEGER NOT NULL
  );
  `,
  // v14: the head of his conversations screen as a recipe of blocks (home.ts). The newest row is in force; kept 200 back.
  `
  CREATE TABLE home_recipes (
    version INTEGER PRIMARY KEY AUTOINCREMENT,
    composed_by TEXT NOT NULL,
    composed_at INTEGER NOT NULL,
    reason TEXT,
    blocks TEXT NOT NULL                     -- JSON [Block], validated on the way in
  );
  `,
  // v15: `remember` with `file` (memory-files.ts): which ops went into the rolling memory PR, and which PR.
  `
  CREATE TABLE memory_file_ops (
    op_id TEXT PRIMARY KEY,
    pr TEXT,                                 -- the PR URL; NULL when the update changed nothing
    flushed_at INTEGER NOT NULL
  );
  `,
  // v16: registries (memory-registry.ts) land on main one commit each: the commit, and how the write ended.
  `
  ALTER TABLE memory_file_ops ADD COLUMN sha TEXT;        -- the commit on main; NULL when nothing was committed
  ALTER TABLE memory_file_ops ADD COLUMN outcome TEXT;    -- committed | unchanged | conflict | invalid; NULL = the rolling PR
  `,
  // v17: the tool his `now` waits for (shift-host safe-tools.ts): {tool, command?, since}. The bubble says it.
  `ALTER TABLE messages ADD COLUMN waiting_on TEXT;`,
  // v18: background work of the current run (Bash/Agent run_in_background): JSON [task_id]. Its end notifies only a
  // live process, so the watchdog does not rest a shift while it is not empty (#175).
  `ALTER TABLE shifts ADD COLUMN bg_tasks TEXT NOT NULL DEFAULT '[]';`,
  // v19: Telegram for a worker's `now` message while the app is not connected (push.ts, #204): the message still
  // owed one, and when the last one went (one per conversation until he reads it).
  `
  ALTER TABLE conversations ADD COLUMN telegram_owed TEXT;
  ALTER TABLE conversations ADD COLUMN telegram_at INTEGER;
  `,
  // v20: the machine a task's worktree and shifts are on (nodes.ts): NULL = not placed yet (here, until it gets a worktree).
  `ALTER TABLE tasks ADD COLUMN machine TEXT;`,
  // v21: the live register of time estimates (estimates.ts): what a worker promised, when, and how it ended.
  `
  CREATE TABLE estimates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity TEXT NOT NULL,
    shift TEXT,
    task INTEGER,                            -- the worker's open task when it promised; NULL = none (a standing worker between tasks)
    project TEXT,
    kind TEXT NOT NULL,                      -- small-fix | feature | investigation | report | build | deploy | release
    what TEXT NOT NULL,                      -- what will be ready, one line
    message_id TEXT,                         -- the tell that carried it; NULL = given in a status
    created_at INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    closed_at INTEGER,                       -- the real time it ended; kept when a missed one closes late
    outcome TEXT,                            -- NULL (open) | missed (past due, still open) | done | cancelled
    superseded_by INTEGER                    -- a newer estimate of the same worker on the same what; this one is kept as given
  );
  CREATE INDEX estimates_open ON estimates(identity) WHERE closed_at IS NULL;
  CREATE INDEX estimates_task ON estimates(task) WHERE task IS NOT NULL;
  CREATE INDEX estimates_kind ON estimates(project, kind, outcome);
  `,
  // v22: the reminders of an estimate (estimates.ts remind): each is sent once, the time is its mark. missed_at (= due_at) stays when a late one closes.
  `
  ALTER TABLE estimates ADD COLUMN missed_at INTEGER;
  ALTER TABLE estimates ADD COLUMN reminded_at INTEGER;
  ALTER TABLE estimates ADD COLUMN missed_told_at INTEGER;
  ALTER TABLE estimates ADD COLUMN escalated_at INTEGER;
  UPDATE estimates SET missed_at = due_at WHERE outcome = 'missed';
  `,
  // v23: error-catcher (error-watch.ts): one row per error signature, sha1(type|component|normalized message).
  `
  CREATE TABLE error_signatures (
    sig TEXT PRIMARY KEY,
    type TEXT NOT NULL,                      -- the event: turn.error | message.undelivered | api.5xx | client.error | loop.error | …
    component TEXT NOT NULL,                 -- identity / route / screen / loop
    message TEXT NOT NULL,                   -- the first raw message
    identity TEXT,
    state TEXT NOT NULL,                     -- idle (under the threshold) | pending | asked | handling | done | muted | known
    count INTEGER NOT NULL,                  -- every occurrence, ever
    cycle_count INTEGER NOT NULL,            -- this round's (since it was last asked about): the number he sees
    shown_count INTEGER NOT NULL DEFAULT 0,  -- the number his item shows now
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    cycle_start INTEGER NOT NULL,            -- the first occurrence this round counts
    pending_since INTEGER,
    window_start INTEGER NOT NULL,
    window_count INTEGER NOT NULL,
    ask_id TEXT,                             -- his item (asks.id, from hq)
    answer TEXT,
    task_id INTEGER,                         -- the task "לטפל" opened
    muted_until INTEGER,
    returned INTEGER NOT NULL DEFAULT 0,     -- this round came after its task was done
    examples TEXT NOT NULL DEFAULT '[]'      -- [{seq, ts, identity, data}]: the first ones and the latest
  );
  CREATE INDEX error_signatures_state ON error_signatures(state);
  `,
  // v-next: the links under a decision in the app ("הדוח המלא", "ה-PR"): JSON [{kind: 'report' | 'pr', url}], NULL = none.
  `ALTER TABLE inbox ADD COLUMN links TEXT;`,
  // v-next: what the manager wrote on an escalated ask without answering it (mailbox.ts tell): the card keeps its asker and buttons.
  `
  ALTER TABLE asks ADD COLUMN manager_note TEXT;
  -- Once, at deploy (#331): an ask the manager "answered" with a plain tell (no "החלטתי במקומך" line) whose escalation note
  -- is still open goes back to its asker's card, and the manager's words stay as the note.
  CREATE TEMP TABLE repair_escalated AS
    SELECT a.id FROM asks a JOIN inbox n ON n.ref = a.id AND n.kind = 'escalation_note' AND n.state = 'open'
    WHERE a.state = 'answered' AND a.answered_by = 'manager' AND a.answer NOT LIKE 'החלטתי במקומך%';
  UPDATE inbox SET state = 'open', resolved_at = NULL, acked_at = NULL WHERE kind = 'ask' AND ref IN (SELECT id FROM repair_escalated);
  UPDATE inbox SET state = 'dismissed', resolved_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE kind = 'escalation_note' AND state = 'open' AND ref IN (SELECT id FROM repair_escalated);
  UPDATE asks SET state = 'escalated', manager_note = answer, answer = NULL, answered_by = NULL, answered_at = NULL WHERE id IN (SELECT id FROM repair_escalated);
  DROP TABLE repair_escalated;
  `,
  // v26: request_access (access.ts): what a worker asked hq to run in its name, how it was decided and how it ended.
  `
  CREATE TABLE IF NOT EXISTS access_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity TEXT NOT NULL,
    shift TEXT,
    task INTEGER,
    project TEXT,
    resource TEXT NOT NULL,
    argv TEXT NOT NULL,                      -- JSON array, as the worker gave it
    shown TEXT NOT NULL,                     -- the exact command, as the card shows it
    why TEXT NOT NULL DEFAULT '',
    class TEXT,                              -- read | write | exec; NULL = never planned (unfit, denied)
    state TEXT NOT NULL,                     -- pending | running | done | failed | denied | unfit | cancelled
    approved_by TEXT,                        -- auto:read | auto:grant | auto:non-prod | owner
    inbox_id INTEGER,
    exit_code INTEGER,
    note TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS access_requests_state ON access_requests(state, created_at);
  CREATE INDEX IF NOT EXISTS access_requests_identity ON access_requests(identity, id);
  `,
  // v27: resources (resources.ts): a rolling few hours of what each machine holds, by project. "unmeasured" = parts that could not be read.
  `
  CREATE TABLE IF NOT EXISTS resource_machine (
    at INTEGER NOT NULL,
    machine TEXT NOT NULL,
    error TEXT,
    mem_total_mb INTEGER, mem_avail_mb INTEGER, load1 REAL, cpus INTEGER,
    disk_pct INTEGER, disk_free_mb INTEGER,
    unmeasured TEXT NOT NULL DEFAULT '[]',
    docker_df TEXT,
    PRIMARY KEY (machine, at)
  );
  CREATE TABLE IF NOT EXISTS resource_usage (
    at INTEGER NOT NULL,
    machine TEXT NOT NULL,
    kind TEXT NOT NULL,                      -- shift | ci | docker | other
    project TEXT,                            -- NULL = לא מזוהה
    task INTEGER,
    name TEXT NOT NULL,                      -- the cgroup or container
    mem_mb REAL,
    cpu_pct REAL
  );
  CREATE INDEX IF NOT EXISTS resource_usage_at ON resource_usage(machine, at);
  `,
  // v28: reserve/release (leases.ts): a worker's place for a heavy command on a machine, from the queue to its release.
  `
  CREATE TABLE IF NOT EXISTS leases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity TEXT NOT NULL,
    shift TEXT,
    task INTEGER,
    project TEXT,
    class TEXT NOT NULL,
    machine TEXT NOT NULL,                   -- 'local' or a node's name (nodes.ts)
    note TEXT,
    priority INTEGER NOT NULL DEFAULT 2,     -- the task's: 0 = p0, first in the queue
    mem_mb INTEGER NOT NULL,
    cpu REAL NOT NULL,
    exclusive TEXT,
    timeout_ms INTEGER NOT NULL,
    state TEXT NOT NULL,                     -- queued | granted | released
    created_at INTEGER NOT NULL,
    polled_at INTEGER NOT NULL,              -- the last time the worker asked: a queued lease nobody asks for goes away
    granted_at INTEGER,
    attached_at INTEGER,                     -- company-run took it
    beat_at INTEGER,                         -- company-run's last sign of life
    released_at INTEGER,
    release_reason TEXT,                     -- released | exited | timeout | shift-ended | connection-lost | unclaimed | abandoned | cancelled
    exit_code INTEGER
  );
  CREATE INDEX IF NOT EXISTS leases_open ON leases(state, machine, created_at);
  CREATE INDEX IF NOT EXISTS leases_shift ON leases(shift, state);
  `,
  // v29: an estimate on a task that was frozen (parked / needs-decision) closes as `frozen`, not as a broken promise (estimates.ts freezeForTask).
  `
  CREATE TABLE IF NOT EXISTS estimate_frozen (estimate_id INTEGER PRIMARY KEY, by TEXT NOT NULL);
  `,
  // v30: rotation.ts. The context of the session's last turn (usage.iterations of engine.result), and when a resting lead wrote
  // the handoff hq asked for before its rest: a wake after the cache expired starts a clean shift from it instead of a resume.
  `
  ALTER TABLE shifts ADD COLUMN context_tokens INTEGER;
  ALTER TABLE shifts ADD COLUMN rest_handoff_at INTEGER;
  `,
  // v31: one worker's messages to one identity, by time. asked.ts looked up the answer to each of his messages of the week
  // (1,100 on 25/10) through messages_to, i.e. every message to him: ~6s of a frozen hq per call, on every /api/home and
  // /api/board (the event_loop_stall of #313). conversations.ts asks the same question for his unread.
  `
  CREATE INDEX IF NOT EXISTS messages_pair ON messages(from_identity, to_identity, created_at);
  `,
  // v32: a latency sample's numbers (probes.ts). `jitter` = over avg/mdev with loss under the threshold: recorded, wakes no one,
  // and counted in the daily digest by node, whose ticket draft needs avg and mdev of the worst samples.
  `
  ALTER TABLE probe_results ADD COLUMN jitter INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE probe_results ADD COLUMN loss_percent REAL;
  ALTER TABLE probe_results ADD COLUMN avg_ms REAL;
  ALTER TABLE probe_results ADD COLUMN mdev_ms REAL;
  `,
  // v33: root signals (root-signals.ts). root_samples: what a cluster looked like each round (a queue's oldest age, a node's
  // shell-loop time, OOM restarts), the baselines the next rounds compare to. root_findings: what is wrong now, how long it has
  // lasted, and whether רותם and the owner were told.
  `
  CREATE TABLE IF NOT EXISTS root_samples (cluster TEXT NOT NULL, key TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL);
  CREATE INDEX IF NOT EXISTS root_samples_key ON root_samples(cluster, key, ts);
  CREATE TABLE IF NOT EXISTS root_findings (
    cluster TEXT NOT NULL, key TEXT NOT NULL, signal TEXT NOT NULL, subject TEXT NOT NULL, text TEXT NOT NULL,
    first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, rounds INTEGER NOT NULL, misses INTEGER NOT NULL DEFAULT 0, alone INTEGER NOT NULL DEFAULT 0,
    lead_at INTEGER, owner_at INTEGER, PRIMARY KEY (cluster, key));
  `,
  // v34: a message for the record only (an update that asks nothing of its reader): it never wakes anyone, and goes in with
  // the recipient's next turn or shift (mailbox.ts heldFyi). Not work waiting either: a queued one keeps no shift up.
  `ALTER TABLE messages ADD COLUMN fyi INTEGER NOT NULL DEFAULT 0;`,
  // v35: when the worker began to answer his message (its first streamed word after it read it): with created_at and
  // handled_at, how long he waited for a word and for the whole reply, per worker (reply-times.ts).
  `ALTER TABLE messages ADD COLUMN first_word_at INTEGER;`,
  // v36: an ask or GO he left 48 hours went back to the manager (inbox.ts returnStale): out of "מחכות לך", kept as it was.
  `ALTER TABLE inbox ADD COLUMN returned_at INTEGER;`,
  // v37: notification intent and durable coalescing, shared by web and linked phones.
  `ALTER TABLE messages ADD COLUMN alert_hint TEXT CHECK (alert_hint IN ('fyi','eta'));
   ALTER TABLE conversations ADD COLUMN alert_level TEXT;
   ALTER TABLE conversations ADD COLUMN last_sound_at INTEGER;
   ALTER TABLE conversations ADD COLUMN pending_alert TEXT;
   ALTER TABLE conversations ADD COLUMN pending_due INTEGER;
   ALTER TABLE tasks ADD COLUMN for_owner INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE tasks ADD COLUMN owner_done_at INTEGER;`,
  // v38: resumable uploads and derived representations.
  `ALTER TABLE uploads ADD COLUMN meta TEXT;
   CREATE TABLE upload_sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, upload_id TEXT);
   CREATE TABLE upload_parts (session TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE, part INTEGER NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(session, part));`,
  // v39: artifact cards survive content expiration; links are signed per version.
  `CREATE TABLE artifacts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, task_id INTEGER, title TEXT NOT NULL, latest INTEGER NOT NULL, expires_at INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, expired INTEGER NOT NULL DEFAULT 0, message_id TEXT NOT NULL, thumb TEXT);
   CREATE TABLE artifact_versions (artifact TEXT NOT NULL REFERENCES artifacts(id), version INTEGER NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL, note TEXT NOT NULL, network INTEGER NOT NULL DEFAULT 0, op_id TEXT NOT NULL UNIQUE, ready INTEGER NOT NULL DEFAULT 0, warnings TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(artifact,version));`,

  // v40: indexed task provenance and bounded task activity, without scanning the event log on polling.
  `CREATE INDEX IF NOT EXISTS tasks_identity_start ON tasks(identity, started_at);
   CREATE INDEX IF NOT EXISTS events_task_activity ON events(json_extract(data, '$.id'), seq)
     WHERE type IN ('task.new','task.state','task.awaiting','task.labels','task.priority');`,

  // v41, phase E: versioned acknowledgement, scoped to the device that gave it.
  `CREATE TABLE consents (version TEXT NOT NULL, device TEXT NOT NULL, language TEXT NOT NULL,
    accepted_at INTEGER NOT NULL, PRIMARY KEY(version, device));`,

  // v42 (task 1474): the Android app's FCM token, one per device. acked_at: the phone said it got a push (proof the token
  // works); pending_since: the oldest high-priority push it has not acked yet (push.ts fcmReachable).
  `CREATE TABLE fcm_tokens (device TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
    last_ok_at INTEGER, failures INTEGER NOT NULL DEFAULT 0, acked_at INTEGER, pending_since INTEGER);`,

  // v43, task 1476: what runs in production, read by hq itself (live.ts), and the repo of a task's PR (a number alone
  // is ambiguous in a project with two repos).
  `ALTER TABLE tasks ADD COLUMN pr_repo TEXT;                          -- owner/name of tasks.pr; NULL = not known (no guess)
   CREATE TABLE live_parts (
     project TEXT NOT NULL,
     part TEXT NOT NULL,                     -- the charter's live[].part
     repo TEXT NOT NULL,
     shas TEXT NOT NULL DEFAULT '[]',        -- JSON: every commit that part runs now; [] = unknown
     error TEXT,                             -- why it is unknown
     checked_at INTEGER NOT NULL,
     PRIMARY KEY (project, part)
   );`,

  // v44, task 1505: on 08/11 hq froze for 11 minutes (01:50-02:01). GET /api/home ran usage.ts, which read every event
  // of two days (~170k rows, 220MB of a 2.6GB log) to keep 10k of four types; with memory short and swap full the
  // pages came from a disk at 60% io pressure, on the event loop. Every `type = ?` read of the log scanned all of it
  // (access, merged, markCancelled, night, company-day), and `identity = ? AND type = ?` walked all of an identity's
  // events. Built once, at the first start after deploy (a full read of the log).
  `CREATE INDEX IF NOT EXISTS events_type ON events(type, seq);
   CREATE INDEX IF NOT EXISTS events_identity_type ON events(identity, type, seq);`,

  // v45, task 1589: owner-completions looks up a task's report by `ref` every 30s, and nothing indexed it.
  `CREATE INDEX IF NOT EXISTS messages_ref ON messages(ref);`,

  // v46: cache-use.ts. Each turn's prompt-cache use (usage of engine.result), and the cause of a turn that wrote what was
  // already there to the cache again (miss: start | resume | compact | account | idle | unknown; NULL = no miss).
  `CREATE TABLE IF NOT EXISTS turn_cache (shift TEXT NOT NULL, seq INTEGER NOT NULL, identity TEXT NOT NULL, task_id INTEGER, account TEXT,
     ts INTEGER NOT NULL, input_tokens INTEGER NOT NULL, cache_read_input_tokens INTEGER NOT NULL,
     cache_creation_input_tokens INTEGER NOT NULL, context_tokens INTEGER, miss TEXT, PRIMARY KEY (shift, seq));
   CREATE INDEX IF NOT EXISTS turn_cache_ts ON turn_cache(ts);
   CREATE INDEX IF NOT EXISTS turn_cache_identity ON turn_cache(identity, ts);`,

  // v47: permission-mode.ts. tasks.permission_mode is set at a task worker's first launch (those already started ran in
  // bypass); stuck_reason shows until the worker's next turn, stuck_at stays for the comparison. shifts.denied: the last
  // blocked action nobody heard of yet.
  `ALTER TABLE tasks ADD COLUMN permission_mode TEXT;
   ALTER TABLE tasks ADD COLUMN stuck_reason TEXT;
   ALTER TABLE tasks ADD COLUMN stuck_at INTEGER;
   ALTER TABLE shifts ADD COLUMN denied TEXT;
   ALTER TABLE turn_cache ADD COLUMN output_tokens INTEGER;
   UPDATE tasks SET permission_mode = 'bypassPermissions' WHERE started_at IS NOT NULL AND state != 'done'
     AND identity IN (SELECT id FROM identities WHERE team_kind = 'task') AND NOT EXISTS (SELECT 1 FROM json_each(labels) WHERE value = 'engine:codex');
   CREATE TABLE IF NOT EXISTS permission_denials (shift TEXT NOT NULL, tool_use_id TEXT NOT NULL, identity TEXT NOT NULL, task_id INTEGER,
     ts INTEGER NOT NULL, tool TEXT NOT NULL, command TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (shift, tool_use_id));
   CREATE INDEX IF NOT EXISTS permission_denials_task ON permission_denials(task_id, ts);`,

  // v48: his message to a worker that finished names the copy that went on to whoever is responsible (mailbox.ts
  // failClosed). The ones from before it are found once, by the copy's id.
  `ALTER TABLE messages ADD COLUMN forwarded_id TEXT;
   UPDATE messages SET forwarded_id = id || '-fwd' WHERE state = 'failed' AND from_identity = 'owner'
     AND EXISTS (SELECT 1 FROM messages f WHERE f.id = messages.id || '-fwd');
   CREATE INDEX IF NOT EXISTS messages_forwarded ON messages(forwarded_id) WHERE forwarded_id IS NOT NULL;`,

  // v49: a reply whose turn wrote its conversation to the prompt cache again says why and how much (cache-use.ts turnMiss).
  `ALTER TABLE messages ADD COLUMN cache_miss TEXT;`,

  // v50: how long what this turn wrote to the prompt cache lives (cache-use.ts ttlOf). NULL = before this version, or not reported.
  `ALTER TABLE turn_cache ADD COLUMN ttl_ms INTEGER;`,

  // v51: the owner spoke this message and a transcription wrote it. The worker is told that words may be misheard (mailbox.ts envelope).
  `ALTER TABLE messages ADD COLUMN dictated INTEGER NOT NULL DEFAULT 0;`,

  // v52, task 1725: the error-catcher's signature is the problem (type, area, message), not the worker or the message id
  // (183 signatures were 29 errors, 151 of them muted). area: accounts | messages | servers | …; identities: {identity: n};
  // rounds: how many times it came up; history: [{at, count, end, by, task}] of the rounds before; a mute has who, when,
  // and how many came since (muted_count: over MUTE_WAKE it wakes). from_owner: his message that was not delivered, never muted.
  // The old rows are grouped again by error-watch.ts regroup(), once, at the first sweep after deploy.
  `ALTER TABLE error_signatures ADD COLUMN area TEXT NOT NULL DEFAULT '';
   ALTER TABLE error_signatures ADD COLUMN identities TEXT NOT NULL DEFAULT '{}';
   ALTER TABLE error_signatures ADD COLUMN rounds INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE error_signatures ADD COLUMN history TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE error_signatures ADD COLUMN muted_at INTEGER;
   ALTER TABLE error_signatures ADD COLUMN muted_by TEXT;
   ALTER TABLE error_signatures ADD COLUMN muted_count INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE error_signatures ADD COLUMN from_owner INTEGER NOT NULL DEFAULT 0;`,

  // v53, task 1726: heard, how many rounds of a signature reached someone (not taken back by a storm), counted apart from
  // its history, which keeps only the last 20: "זו הפעם ה-N" does not go down after a storm. From the history kept so far.
  `ALTER TABLE error_signatures ADD COLUMN heard INTEGER NOT NULL DEFAULT 0;
   UPDATE error_signatures SET heard = (SELECT COUNT(*) FROM json_each(error_signatures.history) WHERE json_extract(value, '$.end') IS NOT 'storm');`,

  // v54, #398: every shift on every machine runs on the token of an account hq holds (accounts.ts setToken). token_path
  // and expires_at were there since v1 and never written. token_sha: sha256 of the file, checked at every launch (drift);
  // expires_estimated: a token from before, whose expiry is its file's mtime + a year; expiry_told_at: the reminder 14
  // days before it, once per expiry.
  `ALTER TABLE accounts ADD COLUMN token_sha TEXT;
   ALTER TABLE accounts ADD COLUMN expires_estimated INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE accounts ADD COLUMN expiry_told_at INTEGER;`,

  // v55, task 1728 (#261): a message left `delivered` by a shift that is no longer up (136 on 09/11). From here on a shift
  // that ends sorts them (mailbox.ts requeueUndelivered); these ended before that, by the same rule (delivery-read.ts).
  // Read without its echo: `seen`. Unread, to a worker whose task closed since: closed quietly, weeks late, with no
  // notice to anyone. Unread and older than a day: closed too, since sent now it would be acted on late (a GO for a
  // rollout of 02/11). The owner's own words are as late as any other's after a day, and are not closed quietly: they end
  // with OLD_UNREAD, and hq tells the owner of them as it starts (mailbox.ts tellOldUnread). Otherwise it waits again, from
  // scratch. What the CLI holds for a resume is left to the resume.
  `CREATE TEMP TABLE stale_delivered AS SELECT m.id, m.from_identity = 'owner' AS his, ${READ_WITHOUT_ECHO} AS read,
     COALESCE((SELECT t.state = 'done' FROM tasks t JOIN identities i ON i.id = t.identity
       WHERE t.identity = m.to_identity AND i.team_kind = 'task' ORDER BY t.id DESC LIMIT 1), 0) AS closed,
     m.created_at < CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 86400000 AS old
   FROM messages m WHERE m.state = 'delivered' AND m.to_identity != 'owner'
     AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.id = m.shift_id AND s.state IN ('starting','live'));
   UPDATE messages SET state = 'seen', seen_at = COALESCE(seen_at, delivered_at, created_at)
     WHERE id IN (SELECT id FROM stale_delivered WHERE read);
   UPDATE messages SET state = 'failed', failed_at = COALESCE(failed_at, delivered_at, created_at), error = 'המשימה כבר נסגרה'
     WHERE id IN (SELECT id FROM stale_delivered WHERE NOT read AND NOT his AND closed);
   UPDATE messages SET state = 'failed', failed_at = COALESCE(failed_at, delivered_at, created_at),
       error = 'נמסרה למשמרת שנגמרה בלי שנקראה, וישנה מכדי לשלוח אותה עכשיו'
     WHERE held_by_cli = 0 AND id IN (SELECT id FROM stale_delivered WHERE NOT read AND NOT his AND NOT closed AND old);
   UPDATE messages SET state = 'failed', failed_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000, error = '${OLD_UNREAD}'
     WHERE held_by_cli = 0 AND id IN (SELECT id FROM stale_delivered WHERE NOT read AND his AND old);
   UPDATE messages SET state = 'queued', shift_id = NULL, delivered_at = NULL, last_attempt_at = NULL, resurrected = 0
     WHERE held_by_cli = 0 AND id IN (SELECT id FROM stale_delivered WHERE NOT read AND NOT old AND (his OR NOT closed));
   DROP TABLE stale_delivered;`,

  // v56, task 1955: a wake at a time a worker committed to (wakes.ts), kept here and not in its session: a timer inside
  // the session (CronCreate, ScheduleWakeup, a loop) died with it when it rested or rotated. One table for the three
  // kinds: the worker's own (`status` wake_at, or its CronCreate/ScheduleWakeup turned into one by the hook), an
  // estimate's reminder (due − lead), and hq's wake of a task that rested (was scheduler.wakeResting).
  // Pending: fired_at and closed_at NULL. Fired, waiting for a turn: fired_at set, closed_at NULL.
  // outcome: taken (a turn took it) | escalated | fired (no follow-up for its kind) | replaced | cancelled.
  `CREATE TABLE IF NOT EXISTS wakes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     identity TEXT NOT NULL,
     task INTEGER,                           -- the task it was set on; it closes with it
     at INTEGER NOT NULL,
     reason TEXT NOT NULL,                   -- one line
     source TEXT NOT NULL,                   -- worker | estimate | rest
     ref TEXT,                               -- estimate: its id · worker: the op or tool_use id · rest: the message id
     created_at INTEGER NOT NULL,
     fired_at INTEGER,
     msg_id TEXT,
     escalated_to TEXT,
     closed_at INTEGER,
     outcome TEXT
   );
   CREATE INDEX IF NOT EXISTS wakes_open ON wakes(closed_at, at);
   CREATE INDEX IF NOT EXISTS wakes_identity ON wakes(identity, closed_at);
   CREATE INDEX IF NOT EXISTS wakes_ref ON wakes(ref);
   CREATE INDEX IF NOT EXISTS wakes_task ON wakes(task, source);
   -- What was open when this went in: a task that rests now is woken as if it rested now (it was, by wakeResting),
   -- and an open estimate not reminded yet gets its reminder (estimates.ts remindLead), if there is still time for it.
   INSERT INTO wakes (identity, task, at, reason, source, ref, created_at)
     SELECT t.identity, t.id, CAST(strftime('%s','now') AS INTEGER) * 1000 + 600000, 'המשימה נחה באמצע', 'rest',
       'task-' || t.id || '-rest-wake-' || t.updated_at, CAST(strftime('%s','now') AS INTEGER) * 1000
     FROM tasks t WHERE t.state = 'resting' AND t.identity IS NOT NULL;
   INSERT INTO wakes (identity, task, at, reason, source, ref, created_at)
     SELECT e.identity, e.task, e.due_at - MIN(MAX((e.due_at - e.created_at) * 0.2, 120000), 600000), e.what, 'estimate', CAST(e.id AS TEXT),
       CAST(strftime('%s','now') AS INTEGER) * 1000
     FROM estimates e WHERE e.closed_at IS NULL AND e.reminded_at IS NULL AND e.due_at > CAST(strftime('%s','now') AS INTEGER) * 1000
       AND MIN(MAX((e.due_at - e.created_at) * 0.2, 120000), 600000) < e.due_at - e.created_at;`,
  // v57, task 2145: the tasks a GO covers, as the requester named them (request_go `tasks`, a JSON array of task ids).
  // A lead's GO that bundles a release is written to him in product words, with no numbers: without this, every task
  // in it was "stuck with no GO" after 6 hours (awaiting.ts goAbout) and woke its opener for nothing.
  `ALTER TABLE inbox ADD COLUMN tasks TEXT;`,
  // v58, task 2223: who owns each tab of the shared Chrome (tab/tabs.ts). A tab is closed when its owners are gone or it was
  // left untouched, so 35 tabs of finished work no longer hold 10GB of the server (18/11/2026).
  `CREATE TABLE IF NOT EXISTS browser_tabs (
    target TEXT PRIMARY KEY,                 -- CDP target id
    kind TEXT NOT NULL,                      -- agent | person | orphan | unknown
    owners TEXT NOT NULL DEFAULT '[]',       -- JSON [{session, pid, start, identity, shift}] of the agent kind
    url TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    touched_at INTEGER NOT NULL,
    gone_at INTEGER,                         -- no longer in Chrome; kept a day to know a tab Chrome restored by its url
    closed TEXT,                             -- hq closed it: owner-gone | idle | orphan | unknown
    told INTEGER NOT NULL DEFAULT 0          -- its living owners were told (\`lost\` on their next call)
  );`,
  // Task 2287: a worker's messages newest first (mailbox.list), and his conversations' last message per worker
  // and his unread per worker (conversations.ts), by index: an OR over to and from sorted every message of that worker,
  // every time, and the unread count read every message to him for its kind (with kind in the index, none is read).
  // Partial (`created_at > 0`, true of every message): hq.db has no ANALYZE statistics, so the planner picks among
  // indexes by their shape, and a plain index on to_identity took over the queries tuned for messages_to and
  // messages_ref (pending mail, a report by its ref). Only a query that says `created_at > 0` can use these.
  `CREATE INDEX IF NOT EXISTS messages_to_at ON messages(to_identity, created_at) WHERE created_at > 0;
   CREATE INDEX IF NOT EXISTS messages_from_at ON messages(from_identity, created_at) WHERE created_at > 0;
   CREATE INDEX IF NOT EXISTS messages_to_from ON messages(to_identity, from_identity, created_at, kind) WHERE created_at > 0;`,
  // Task 2335: the history walks that froze hq for 3 to 30 seconds, read from disk one page at a time (measured on 19/11).
  // Partial, so only a query that names their WHERE uses them (see v59): the memory files' pending writes read every
  // `ops` row (13,004 pages for 3 rows; now 62, with the query in memory-files.ts), recall read every `ops` row for
  // its newest 2,000 remembers (13,810 pages; now 1,743), and the gathering window read every message ever delivered to
  // its recipient for the last one (14,090 pages; now 15). The tickets left unopened by a crash (ingest.ts
  // drainPendingTickets) read every `ops` row on each start, and so did the PR backfill (awaiting.ts backfillPrRepos), once
  // per task it fills. The company's day (company-day.ts) read every message for one day's. Built on `ops` and `messages`
  // only, none on `events`.
  `CREATE INDEX IF NOT EXISTS ops_memory_file ON ops(received_at, id) WHERE op = 'remember' AND json_extract(args, '$.file') IS NOT NULL;
   CREATE INDEX IF NOT EXISTS ops_recall ON ops(received_at) WHERE op IN ('remember','handoff');
   CREATE INDEX IF NOT EXISTS messages_to_delivered ON messages(to_identity, delivered_at) WHERE delivered_at IS NOT NULL;
   CREATE INDEX IF NOT EXISTS ops_open_ticket ON ops(id) WHERE op = 'open_ticket';
   CREATE INDEX IF NOT EXISTS ops_close_team ON ops(received_at) WHERE op = 'close_team';
   CREATE INDEX IF NOT EXISTS messages_day ON messages(created_at) WHERE kind != 'note';`,
  // Task 2482: a lease's duration as the worker asked it in reserve (`minutes`; null = the class's timeout), its upper ceiling
  // (the class's max_minutes; null on a lease from before, whose ceiling is timeout_ms), and when it went past what it asked
  // while company-run still beat and was renewed (leases.ts sweep): the worker hears that once.
  `ALTER TABLE leases ADD COLUMN asked_ms INTEGER;
   ALTER TABLE leases ADD COLUMN max_ms INTEGER;
   ALTER TABLE leases ADD COLUMN renewed_at INTEGER;`,
  // Task 2545: the task list's open_team calls (task-product.ts openOps) read every `ops` row on the first call after each
  // start: `rowid > 0` is a SEARCH by the primary key from the first row to the last (15,886 pages, 0.6 to 1 second on a cold
  // disk, more under load). On 24/11 hq froze 46 seconds on its first /api/tasks and was restarted. Partial, with the
  // task in it: the list reads the 2,537 calls from the index alone (11 ms cold).
  `CREATE INDEX IF NOT EXISTS ops_open_team ON ops(json_extract(ack, '$.result.task'), id) WHERE op = 'open_team';`,
  // Task 3002: how much of an http probe's latency was hq's own DNS lookup (probes.ts runHttpProbe; 0 from its cache, null for other kinds).
  `ALTER TABLE probe_results ADD COLUMN dns_ms INTEGER;`,
  // Task 3396: a shift Claude refused for quota mid-work (quota-stops.ts). On 18/12 a worker's turn was refused a second after a
  // change in production with a GO, every account was full, and nothing said so: the turn "ended", its messages and the
  // wakes that came after counted as taken, and no one woke it when an account opened. One row per identity while it stands:
  // the messages that went into refused turns (msgs, JSON [{id, from, body}]), who heard (told), and what was at stake.
  // A wake whose message went into such a turn fires again (wakes.tries names its new message: wake-<id>-<tries>).
  `CREATE TABLE IF NOT EXISTS quota_stops (
     identity TEXT PRIMARY KEY,
     shift_id TEXT NOT NULL,
     account TEXT,
     task INTEGER,
     at INTEGER NOT NULL,                    -- the first refused turn
     last_at INTEGER NOT NULL,               -- the latest one
     text TEXT NOT NULL,                     -- the window that ran out, in words (rate_limit's rateLimitType)
     msgs TEXT NOT NULL DEFAULT '[]',
     stakes TEXT NOT NULL DEFAULT '',
     told TEXT NOT NULL DEFAULT '[]'
   );
   ALTER TABLE wakes ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;`,
  // Task 3708: the model a run fell to after a safeguards' stop (model-switch.ts); null = the one hq started it with.
  `ALTER TABLE shifts ADD COLUMN lower_model TEXT;`,
  // Task 3719: what the CLI left in its queue waited `delivered` for a resume that never delivers it (held_by_cli 1: its exit
  // said so, 2: assumed). 49 on 23/12, all of ended shifts, 40 of them the close notes of closed tasks. By v55's rule:
  // answered, or assumed held and worked after: `seen`. To a worker whose task closed, or older than a day: closed quietly,
  // never sent late. His words are never closed quietly: they wait again, and reach the worker or whoever is responsible, or,
  // older than a day, are told to the owner (OLD_UNREAD, as in v55).
  // One whose shift is still up is sorted as that shift ends.
  `CREATE TEMP TABLE was_held AS SELECT m.id, m.from_identity = 'owner' AS his, (${ANSWERED} OR (m.held_by_cli = 2 AND ${READ_WITHOUT_ECHO})) AS read,
     COALESCE((SELECT t.state = 'done' FROM tasks t JOIN identities i ON i.id = t.identity
       WHERE t.identity = m.to_identity AND i.team_kind = 'task' ORDER BY t.id DESC LIMIT 1), 0) AS closed,
     m.created_at < CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 86400000 AS old
   FROM messages m WHERE m.state = 'delivered' AND m.held_by_cli != 0
     AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.id = m.shift_id AND s.state IN ('starting','live'));
   UPDATE messages SET held_by_cli = 0 WHERE held_by_cli != 0;
   UPDATE messages SET state = 'seen', seen_at = COALESCE(seen_at, delivered_at, created_at)
     WHERE id IN (SELECT id FROM was_held WHERE read);
   UPDATE messages SET state = 'failed', failed_at = COALESCE(failed_at, delivered_at, created_at), error = 'המשימה כבר נסגרה'
     WHERE id IN (SELECT id FROM was_held WHERE NOT read AND NOT his AND closed);
   UPDATE messages SET state = 'failed', failed_at = COALESCE(failed_at, delivered_at, created_at),
       error = 'נמסרה למשמרת שנגמרה בלי שנקראה, וישנה מכדי לשלוח אותה עכשיו'
     WHERE id IN (SELECT id FROM was_held WHERE NOT read AND NOT his AND NOT closed AND old);
   UPDATE messages SET state = 'failed', failed_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000, error = '${OLD_UNREAD}'
     WHERE id IN (SELECT id FROM was_held WHERE NOT read AND his AND old);
   UPDATE messages SET state = 'queued', shift_id = NULL, delivered_at = NULL, last_attempt_at = NULL, resurrected = 0, error = NULL
     WHERE id IN (SELECT id FROM was_held WHERE NOT read AND NOT old AND (his OR NOT closed));
   DROP TABLE was_held;`,
  // Task 3791: the Claude Code a run is on. A live run keeps the one it started with, so an update of it is over only when
  // no live shift is on an older one (model-switch.ts). Filled from the host's hello and each turn's init.
  `ALTER TABLE shifts ADD COLUMN cli_version TEXT;`,
  // #749: a message of his that became an answer is stored under the answer's id. Its own id is kept here with the message
  // it became (null: hq's own ask, which has none), so the app sending it again gets the same answer and decides nothing.
  `CREATE TABLE answered_by_message (msg_id TEXT PRIMARY KEY, message_id TEXT, at INTEGER NOT NULL) WITHOUT ROWID;`,
  // Task 3809: what the loops ask every few seconds, each read of a whole table (or of every message of his) to find a few
  // rows. With the disk busy each page is a wait on the event loop. The partial ones hold the open rows only, and match a
  // query that names their WHERE.
  `CREATE INDEX IF NOT EXISTS shifts_up ON shifts(machine) WHERE state IN ('starting','live');
   CREATE INDEX IF NOT EXISTS shifts_unit ON shifts(ended_at) WHERE state IN ('ended','dead') AND unit IS NOT NULL AND unit_released_at IS NULL;
   CREATE INDEX IF NOT EXISTS tasks_placed ON tasks(machine) WHERE (state != 'done' OR worktree IS NOT NULL);
   CREATE INDEX IF NOT EXISTS tasks_open ON tasks(updated_at) WHERE state != 'done';
   CREATE INDEX IF NOT EXISTS tasks_news ON tasks(project, state, started_at, updated_at);
   CREATE INDEX IF NOT EXISTS tasks_owner_done ON tasks(owner_done_at, state) WHERE for_owner = 1;
   CREATE INDEX IF NOT EXISTS tasks_worktree ON tasks(worktree) WHERE worktree IS NOT NULL;
   CREATE INDEX IF NOT EXISTS leases_active ON leases(created_at, id) WHERE state != 'released';
   CREATE INDEX IF NOT EXISTS asks_answered ON asks(from_identity, answered_at) WHERE state = 'answered';
   CREATE INDEX IF NOT EXISTS inbox_go ON inbox(created_at) WHERE kind = 'go';
   CREATE INDEX IF NOT EXISTS probe_results_jitter ON probe_results(probe_id, ts) WHERE jitter = 1;
   DROP INDEX IF EXISTS root_samples_key;
   CREATE INDEX IF NOT EXISTS root_samples_value ON root_samples(cluster, key, ts, value);`,
];

// Additions that belong to a name, not to a number: each runs once, after the numbered ones, whatever the version is, and is
// recorded in `meta` as `addition:<name>`. Never rename or edit a shipped one.
const ADDITIONS: { name: string; sql: string }[] = [
  // What each turn cost at API prices (cache-use.ts turnCost), for cost-watch.ts. cost_total is the CLI's running total of
  // the run as it reported it, cost_usd this turn's step of it. Turns from before are filled from the log, once.
  { name: 'turn-cost', sql: `ALTER TABLE turn_cache ADD COLUMN cost_total REAL;
     ALTER TABLE turn_cache ADD COLUMN cost_usd REAL;
     CREATE INDEX IF NOT EXISTS turn_cache_task ON turn_cache(task_id, cost_usd);
     WITH log AS (SELECT seq, type, json_extract(data, '$.shift') shift, json_extract(data, '$.seq') turn, json_extract(data, '$.ev.costUsd') cost,
         type = 'shift.state' AND json_extract(data, '$.state') = 'starting' started
       FROM events WHERE type IN ('engine.result', 'shift.state')),
     runs AS (SELECT *, SUM(started) OVER (PARTITION BY shift ORDER BY seq) run FROM log),
     steps AS (SELECT shift, turn, cost, LAG(cost) OVER (PARTITION BY shift, run ORDER BY seq) prev FROM runs
       WHERE type = 'engine.result' AND cost IS NOT NULL)
     UPDATE turn_cache SET cost_total = steps.cost, cost_usd = CASE WHEN steps.cost >= steps.prev THEN steps.cost - steps.prev ELSE steps.cost END
       FROM steps WHERE steps.shift = turn_cache.shift AND steps.turn = turn_cache.seq;` },
  // The records that replace or restore another (memory-replaced.ts replacedBy), which every recall reads: only they are walked.
  { name: 'replaced-records', sql: `CREATE INDEX IF NOT EXISTS ops_replaces ON ops(received_at)
     WHERE op = 'remember' AND (json_extract(args, '$.replaces') IS NOT NULL OR json_extract(args, '$.restores') IS NOT NULL);` },
  // The decision log and the owner's "ask me next time" rules (decisions.ts), which the app's list and every shift's start read.
  { name: 'decision-log', sql: `CREATE INDEX IF NOT EXISTS ops_decisions ON ops(received_at) WHERE op = 'remember' AND json_extract(args, '$.kind') = 'decision';
     CREATE INDEX IF NOT EXISTS ops_rules ON ops(received_at) WHERE op = 'remember' AND json_extract(args, '$.rule') IS NOT NULL;` },
  // Documents (artifacts.ts): the text is here and not in a file, so that the hourly backup has it. The owner's choices and
  // notes are by the section's title, and stay when the worker updates the document.
  { name: 'documents', sql: `ALTER TABLE artifacts ADD COLUMN kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page','doc'));
     ALTER TABLE artifact_versions ADD COLUMN markdown TEXT;
     ALTER TABLE artifact_versions ADD COLUMN minutes INTEGER;
     ALTER TABLE artifact_versions ADD COLUMN choices INTEGER;
     CREATE TABLE artifact_choices (artifact TEXT NOT NULL REFERENCES artifacts(id), section TEXT NOT NULL, choice TEXT NOT NULL, sent TEXT, PRIMARY KEY (artifact, section));
     CREATE TABLE artifact_notes (message_id TEXT PRIMARY KEY, artifact TEXT NOT NULL REFERENCES artifacts(id), section TEXT, text TEXT NOT NULL, dictated INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
     CREATE INDEX artifact_notes_of ON artifact_notes(artifact, created_at);` },
  // When hq began to compact a resting run's conversation (rotation.ts): once for each rest, also over a restart.
  { name: 'rest-compact', sql: `ALTER TABLE shifts ADD COLUMN rest_compact_at INTEGER;` },
  // Which company-run waits or runs under a lease (leases.ts): two runs of one shift are two places in the queue.
  { name: 'lease-run-key', sql: `ALTER TABLE leases ADD COLUMN run_key TEXT;` },
  // The board and the org tree read a few short columns of every task a worker ever had, off rows that hold the task's whole text:
  // 4 to 6 seconds of a frozen hq from a cold disk. From this index alone it is a few dozen pages.
  { name: 'tasks-board-stuck', sql: `DROP INDEX IF EXISTS tasks_board; -- some installs have one from before stuck_at and stuck_reason
     CREATE INDEX tasks_board ON tasks(updated_at, identity, state, title, ref, started_at, stuck_at, stuck_reason) WHERE identity IS NOT NULL;` },
  // The files screen read every message of his to find the 1% that carry files. All it needs of them is here (files.ts).
  { name: 'messages-files', sql: `CREATE INDEX IF NOT EXISTS messages_files ON messages(created_at, id, from_identity, to_identity, attachments)
     WHERE attachments IS NOT NULL;` },
];

/** SQLite's own cache of hq's connection. Its default is 2MB, so every read went to the kernel's cache, which a loaded machine takes
 *  away: in 70 minutes hq read 26GB again that it had already read, and stood still on the disk 9% of the time. These
 *  pages are hq's own memory (it has no swap). Filled as it reads, up to this:
 *  512MB, and on a machine under 8GB a sixteenth of its memory. */
const CACHE_MB = Math.round(Math.min(512, totalmem() / 2 ** 20 / 16));

/** The switches a new store starts with. `manager`: the manager's name in their descriptions (org.yaml, CompanyNames). */
export const defaultToggles = (manager: string): { key: string; enabled: boolean; description: string }[] => [
  { key: 'scheduler', enabled: true, description: 'המתזמן ממלא משבצות פנויות מהתור' },
  { key: 'residents', enabled: true, description: `התושבים (${manager}) רצים תמיד` },
  { key: 'escalation', enabled: true, description: `שאלה חוסמת שלא נענתה עוברת ${pre('ל', manager)}` },
  { key: 'push', enabled: true, description: 'התראות: מה שחסום עליך, והודעות מעובדים' },
  { key: 'backup', enabled: true, description: 'גיבוי של נתוני החברה כל שעה' },
  { key: 'company-sync', enabled: true, description: 'שינוי שאושר בחוקי החברה מגיע לעובדים לבד' },
  { key: 'dictation-live', enabled: true, description: 'הכתבה חיה: הטקסט מופיע תוך כדי דיבור' },
  { key: 'workspace-term', enabled: false, description: 'לכתוב "מרחב עבודה" במקום "חברה"' },
  { key: 'names-managers-only', enabled: false, description: 'שם רק למנהלים. לאחרים מופיע התפקיד' },
  { key: 'talk-managers-only', enabled: false, description: 'שיחה רק עם מנהלים. תשובה על שאלה מגיעה למי ששאל' },
  { key: 'new-design', enabled: true, description: 'העיצוב החדש: ניווט ומסך בית חדשים. מסך שעוד לא נבנה נפתח כמו היום' },
  { key: 'focus', enabled: false, description: 'מצב פוקוס: רק תקלה דחופה בשירות מתריעה' },
  { key: 'night', enabled: false, description: 'מצב לילה' },
];

type Listener = (e: HqEvent) => void;

/** How long the `engine.*` events are kept: what is older may be missing, a turn's result too. */
export const ENGINE_KEEP_MS = 7 * 86_400_000;

/** A step of a prune: how long it may hold the event loop, and how many rows the first one takes. */
const STEP_MS = 50;
const FIRST_STEP = 10;
/** meta: the turns from before this time are folded (foldTurnCache). */
const FOLDED = 'turn_cache.folded';

export class Store {
  readonly db: DB;
  private listeners = new Set<Listener>();
  now: () => number;

  constructor(path: string, opts: { now?: () => number; managerName?: string } = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    // The test run (HQ_SCAN_GUARD=1): a statement that walks all of a history table fails where it is prepared (scan-guard.ts).
    const guard = process.env.HQ_SCAN_GUARD;
    if (guard === '1' || guard === 'report') guardScans(this.db, { mode: guard === '1' ? 'throw' : 'report' });
    // Messages and asks are his private life (B.3 ⚠): owner-only. -wal/-shm inherit this mode.
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma(`cache_size = ${-CACHE_MB * 1024}`);
    this.now = opts.now ?? Date.now;
    this.migrate();
    this.seedToggles(opts.managerName ?? DEFAULT_NAMES.manager.name);
  }

  private migrate(): void {
    this.adoptTurnCostV52();
    const current = this.db.pragma('user_version', { simple: true }) as number;
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.db.transaction(() => {
        this.db.exec(MIGRATIONS[v]!);
        this.db.pragma(`user_version = ${v + 1}`);
      })();
    }
    for (const { name, sql } of ADDITIONS) {
      if (this.getMeta(`addition:${name}`) !== undefined) continue;
      this.db.transaction(() => {
        this.db.exec(sql);
        this.setMeta(`addition:${name}`, String(this.now()));
      })();
    }
  }

  /** #92 was on main for a short while as v52, a number that is #65's. A store that ran it has the columns and no record of
   *  the addition: it goes back to 51 with its data, so the real v52 is not skipped. */
  private adoptTurnCostV52(): void {
    const has = this.db.prepare(`SELECT 1 FROM pragma_table_info('turn_cache') WHERE name = 'cost_usd'`).get();
    if (!has || this.getMeta('addition:turn-cost') !== undefined) return;
    if (this.schemaVersion !== 52) {
      throw new Error(`hq.db is at schema ${this.schemaVersion} with the cost columns of an unreleased build (#92), so migration 52 may have been skipped. Restore a backup from before that build.`);
    }
    this.db.transaction(() => {
      this.setMeta('addition:turn-cost', String(this.now()));
      this.db.pragma('user_version = 51');
    })();
  }

  get schemaVersion(): number {
    return this.db.pragma('user_version', { simple: true }) as number;
  }

  private seedToggles(manager: string): void {
    const ins = this.db.prepare(
      'INSERT INTO toggles (key, enabled, description, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET description = excluded.description');
    // The description is the code's wording, so a store from before a copy change shows the new one too.
    for (const t of defaultToggles(manager)) ins.run(t.key, t.enabled ? 1 : 0, t.description, this.now());
  }

  /** Many small writes as one transaction: on its own, each is a commit that writes its pages to the WAL again, and on a busy disk each
   *  of those waits. Synchronous only. When `fn` throws, what it wrote until then stays, as without it. */
  together(fn: () => void): void {
    let failed: { e: unknown } | null = null;
    try {
      this.db.transaction(() => { try { fn(); } catch (e) { failed = { e }; } }).immediate(); // the lock first: a read before the first write would make a busy one fail at once, not wait
    } catch (e) { failed ??= { e }; } // the first error is the reason: a full disk ends the transaction, and the commit then fails for that
    if (failed) throw (failed as { e: unknown }).e;
  }

  // ── events / CDC ──────────────────────────────────────────────────────────
  emit(type: string, identity: IdentityId | null, data: unknown): HqEvent {
    const ts = this.now();
    const r = this.db.prepare('INSERT INTO events (ts, type, identity, data) VALUES (?, ?, ?, ?)')
      .run(ts, type, identity, JSON.stringify(data ?? null));
    const ev: HqEvent = { seq: Number(r.lastInsertRowid), ts, type, identity, data };
    for (const l of this.listeners) {
      try { l(ev); } catch { /* a broken listener must not break writers */ }
    }
    return ev;
  }

  /** Live-only notification (seq 0): streaming deltas. Never persisted, never replayed. */
  publish(type: string, identity: IdentityId | null, data: unknown): void {
    const ev: HqEvent = { seq: 0, ts: this.now(), type, identity, data };
    for (const l of this.listeners) {
      try { l(ev); } catch { /* ignore */ }
    }
  }

  onEvent(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Events after [seq], oldest first. [tail]: the newest [limit] of them (still oldest first), for a history that must
   *  end at now: a busy conversation has more than [limit] in its window, and its first ones hid its latest text (lumo-t552 25/10). */
  eventsAfter(seq: number, limit = 500, identity?: string, tail = false): HqEvent[] {
    const order = tail ? 'DESC' : 'ASC';
    const rows = (identity
      ? this.db.prepare(`SELECT * FROM events WHERE seq > ? AND identity = ? ORDER BY seq ${order} LIMIT ?`).all(seq, identity, limit)
      : this.db.prepare(`SELECT * FROM events WHERE seq > ? ORDER BY seq ${order} LIMIT ?`).all(seq, limit)) as
      { seq: number; ts: number; type: string; identity: string | null; data: string }[];
    if (tail) rows.reverse();
    return rows.map((r) => ({ ...r, data: JSON.parse(r.data) as unknown }));
  }

  /** Token deltas are only useful for live streaming/reconnect; facts are kept much longer. */
  async pruneEvents(deltaMaxAgeMs = 86_400_000, maxAgeMs = 30 * 86_400_000): Promise<void> {
    await this.pruneOldest('events', deltaMaxAgeMs, { type: 'engine.delta' });
    await this.pruneOldest('events', maxAgeMs);
  }

  /**
   * What is older than `maxAgeMs` leaves a table, oldest first, by its key: rows go in as time goes, so the read stops at
   * the first one that is not old, and never looks for `ts` across the table (events: task 1505; the samples of the
   * probes: task 3809). A step is as many rows as fit in STEP_MS: with the disk busy every page is a wait on the event loop, and a
   * fixed step of 500 rows was 2.4 seconds (24/12). Between two steps the loop gets as long as the step took. At most `maxRows` a call.
   */
  async pruneOldest(table: 'events' | 'probe_results' | 'root_samples' | 'resource_usage' | 'resource_machine', maxAgeMs: number, opts: { type?: string; batch?: number; maxRows?: number } = {}): Promise<number> {
    const { type, batch = 5000, maxRows = Infinity } = opts;
    const key = table === 'events' ? 'seq' : 'rowid';
    const ts = table.startsWith('resource_') ? 'at AS ts' : 'ts';
    const cutoff = this.now() - maxAgeMs;
    const of = type == null ? [] : [type];
    const oldest = this.db.prepare(`SELECT ${key} AS k, ${ts} FROM ${table}${type == null ? '' : ' WHERE type = ?'} ORDER BY ${key} LIMIT ?`);
    const del = this.db.prepare(`DELETE FROM ${table} WHERE ${type == null ? '' : 'type = ? AND '}${key} <= ?`);
    let n = 0;
    let size = Math.min(FIRST_STEP, batch);
    while (n < maxRows && !this.closed) {
      const t = performance.now();
      const step = Math.min(size, maxRows - n);
      const rows = oldest.all(...of, step) as { k: number; ts: number }[];
      const keep = rows.findIndex((r) => r.ts >= cutoff);
      const old = keep < 0 ? rows : rows.slice(0, keep);
      if (!old.length) break;
      n += del.run(...of, old[old.length - 1]!.k).changes;
      if (old.length < step) break;
      const ms = performance.now() - t;
      size = ms > STEP_MS ? Math.max(1, Math.floor(size / 2)) : ms < STEP_MS / 3 ? Math.min(batch, size * 2) : size;
      await new Promise((r) => setTimeout(r, Math.min(ms, 1000)));
    }
    return n;
  }

  /**
   * Turns older than `maxAgeMs` (past the longest window /api/cache answers for, 30 days) become one row for each shift,
   * task and account, with their sums: what a task cost and used so far (cost-watch.ts, permission-mode.ts) stays the same,
   * and the table grows with the shifts and not with their turns. The row is the last of them; the last two turns of a shift
   * stay as they are, for its next one (cache-use.ts recordTurn). A shift is one transaction, so a second run changes
   * nothing, and after STEP_MS the event loop gets as long as the step took. Returns how many rows went.
   */
  async foldTurnCache(maxAgeMs = 31 * 86_400_000): Promise<number> {
    const cutoff = this.now() - maxAgeMs;
    // What was folded before is not read again: only what grew old since.
    let at = { ts: Number(this.getMeta(FOLDED) ?? 0), id: 0 };
    const old = this.db.prepare('SELECT rowid AS id, ts, shift FROM turn_cache WHERE (ts, rowid) > (?, ?) AND ts < ? ORDER BY ts, rowid LIMIT 500');
    const sums = this.db.prepare(`SELECT MAX(seq) seq, identity, task_id, account, MAX(ts) ts, SUM(input_tokens) input, SUM(cache_read_input_tokens) read,
        SUM(cache_creation_input_tokens) write, SUM(output_tokens) output, SUM(cost_usd) cost FROM turn_cache
      WHERE shift = @shift AND ts < @cutoff AND seq < (SELECT seq FROM turn_cache WHERE shift = @shift ORDER BY seq DESC LIMIT 1 OFFSET 1)
      GROUP BY identity, task_id, account HAVING COUNT(*) > 1`);
    const keep = this.db.prepare(`UPDATE turn_cache SET ts = @ts, input_tokens = @input, cache_read_input_tokens = @read,
      cache_creation_input_tokens = @write, output_tokens = @output, cost_usd = @cost WHERE shift = @shift AND seq = @seq`);
    // `+identity`: by the key (shift, seq), not by the index of everything the worker ever did.
    const drop = this.db.prepare(`DELETE FROM turn_cache WHERE shift = @shift AND seq < @seq AND ts < @cutoff
      AND +identity = @identity AND task_id IS @task_id AND account IS @account`);
    const fold = this.db.transaction((shift: string) => {
      let n = 0;
      for (const g of sums.all({ shift, cutoff }) as Record<string, unknown>[]) {
        keep.run({ ...g, shift });
        n += drop.run({ ...g, shift, cutoff }).changes;
      }
      return n;
    });
    const seen = new Set<string>();
    let n = 0;
    let t = performance.now();
    while (!this.closed) {
      const rows = old.all(at.ts, at.id, cutoff) as { id: number; ts: number; shift: string }[];
      if (!rows.length) { this.setMeta(FOLDED, String(cutoff)); break; }
      at = rows.at(-1)!;
      for (const { shift } of rows) {
        if (seen.has(shift)) continue;
        seen.add(shift);
        n += fold.immediate(shift);
        const ms = performance.now() - t;
        if (ms < STEP_MS) continue;
        await new Promise((r) => setTimeout(r, Math.min(ms, 1000)));
        if (this.closed) return n;
        t = performance.now();
      }
    }
    return n;
  }

  /**
   * Task 1547: a probe's result is in probe_results for its history; in the log it is only for whoever listens live. Older
   * than `maxAgeMs` it goes, oldest first, up to `batch` rows a step with a turn of the event loop between steps and at most
   * `maxRows` a call: the first run after the change has a month of them (1.5M rows, 1.8GB), and one DELETE of all of
   * them would hold the loop past freeze-watch's 45 seconds. Each step reads the oldest by the (type, seq) index, never `ts`.
   * Returns how many went.
   */
  async pruneProbeEvents(maxAgeMs = 2 * 86_400_000, batch = 5000, maxRows = 300_000): Promise<number> {
    return this.pruneOldest('events', maxAgeMs, { type: 'probe.result', batch, maxRows });
  }

  /**
   * Task 2287: a tool call's hook (hook.PostToolUse) is read live, never from the log: not by hq, not by the app. With
   * the tool's whole output it was 1.2GB of hq.db on 19/11, a third of it, kept 30 days. Two days stay, for whoever looks
   * into a shift. Small steps (a row carries its output across overflow pages, and freeing them reads them): the first
   * runs have a month of them and catch up over a few hours.
   */
  async pruneHookEvents(maxAgeMs = 2 * 86_400_000, batch = 500, maxRows = 50_000): Promise<number> {
    return this.pruneOldest('events', maxAgeMs, { type: 'hook.PostToolUse', batch, maxRows });
  }

  /**
   * Task 2361: a worker's turns in the log (engine.other, tool_use, tool_result, text, result…) were 950MB of hq.db on
   * 19/11, kept 30 days. No reader goes back more than two days: the app's conversation (the last 2,000 of a worker),
   * the usage card (48 hours of engine.result), and the reply and delivery windows (the current turn of a live shift).
   * A week stays, for whoever looks into a fault. Every engine.* type, also one the adapter adds later: the types are
   * found one seek at a time in events_type, never by reading the rows. One budget for all of them, in the same steps
   * as the hooks (a tool's result is as big): the log grew about 85k rows a day on 08/11, all types, so the three weeks
   * the first runs find go within about a day and a half, and after that one run a hour takes what aged in it.
   */
  async pruneEngineEvents(maxAgeMs = ENGINE_KEEP_MS, batch = 500, maxRows = 50_000): Promise<number> {
    const next = this.db.prepare(`SELECT type FROM events WHERE type > ? AND type < 'engine/' ORDER BY type LIMIT 1`).pluck();
    let n = 0;
    for (let type = next.get('engine.') as string | undefined; type && n < maxRows; type = next.get(type) as string | undefined) {
      n += await this.pruneOldest('events', maxAgeMs, { type, batch, maxRows: maxRows - n });
      // A type that ended on a part of a step returns without a turn of the loop; the next one waits for one.
      await new Promise((r) => setImmediate(r));
    }
    return n;
  }

  // ── toggles ───────────────────────────────────────────────────────────────
  toggle(key: string): boolean {
    const r = this.db.prepare('SELECT enabled FROM toggles WHERE key = ?').get(key) as { enabled: number } | undefined;
    return r ? r.enabled === 1 : false;
  }

  /** The switch of an automation, whichever identity holds it in org.yaml (`<identity>/<id>`); false when none does. */
  automationOn(id: string): boolean {
    const r = this.db.prepare('SELECT enabled FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1').get(`%/${id}`) as { enabled: number } | undefined;
    return r?.enabled === 1;
  }

  setToggle(key: string, enabled: boolean, manual = true): void {
    this.db.prepare(`INSERT INTO toggles (key, enabled, manual, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, manual = excluded.manual, updated_at = excluded.updated_at`)
      .run(key, enabled ? 1 : 0, manual ? 1 : 0, this.now());
    this.emit('toggle.changed', null, { key, enabled, manual });
  }

  /** A switch that exists only with its config (a node, nodes.ts): created once, then his to flip. */
  ensureToggle(key: string, enabled: boolean, description: string): void {
    this.db.prepare('INSERT INTO toggles (key, enabled, description, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET description = excluded.description')
      .run(key, enabled ? 1 : 0, description, this.now());
  }

  toggles(): { key: string; enabled: boolean; manual: boolean; description: string; updated_at: number }[] {
    return (this.db.prepare('SELECT * FROM toggles ORDER BY key').all() as
      { key: string; enabled: number; manual: number; description: string; updated_at: number }[])
      .map((t) => ({ ...t, enabled: t.enabled === 1, manual: t.manual === 1 }));
  }

  // ── meta ──────────────────────────────────────────────────────────────────
  getMeta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  closed = false;

  /** Run fire-and-forget work: errors become visible `loop.error` events; after close() they are dropped. */
  bg(p: Promise<unknown>, what: string): void {
    this.inFlight.set(p, what);
    const done = this.onBg?.(what);
    void p.then(() => { this.inFlight.delete(p); done?.(); }, () => { this.inFlight.delete(p); done?.(); });
    p.catch((e: unknown) => {
      if (this.closed) return;
      try { this.emit('loop.error', null, { loop: what, error: e instanceof Error ? e.message : String(e) }); } catch { /* closing */ }
    });
  }

  /** Told of every bg() work as it starts; what it returns is called when the work ends. hq's LoopWatch (task 2309): a
   *  stall during startup's background work named nothing (`ran: []`). */
  onBg: ((what: string) => () => void) | null = null;

  /** What bg() started and has not ended yet, by what it is. */
  private readonly inFlight = new Map<Promise<unknown>, string>();

  /** What bg() work is still running, by name: what idle() still waits for. */
  get busy(): string[] { return [...this.inFlight.values()]; }

  /** Resolves once nothing bg() started is still running, including what that work started in turn: a test's signal that
   *  a step ran to its end, instead of a sleep that a loaded machine outlasts (task 2292). */
  async idle(): Promise<void> {
    for (;;) {
      // One turn of the event loop first: what a microtask or a callback is about to start is started.
      await new Promise((r) => setImmediate(r));
      if (!this.inFlight.size) return;
      await Promise.allSettled([...this.inFlight.keys()]);
    }
  }

  close(): void {
    this.closed = true;
    this.db.close();
  }
}
