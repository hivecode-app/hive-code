import type { Store } from '../src/store.ts';
/** Migration replay fixtures start before phase A. */
export function dropProductSchema(store: Store) {
  dropAdditions(store);
  for (const table of ['live_parts','fcm_tokens','consents','artifact_versions','artifacts','upload_parts','upload_sessions']) store.db.exec(`DROP TABLE IF EXISTS ${table}`);
  store.db.exec('DROP INDEX IF EXISTS messages_forwarded');
  for (const [table, columns] of Object.entries({messages:['dictated','alert_hint','forwarded_id','cache_miss'],inbox:['tasks'],tasks:['for_owner','owner_done_at','pr_repo','permission_mode','stuck_reason','stuck_at'],shifts:['denied'],turn_cache:['output_tokens','ttl_ms'],uploads:['meta'],conversations:['alert_level','last_sound_at','pending_alert','pending_due'],error_signatures:['area','identities','rounds','history','muted_at','muted_by','muted_count','from_owner','heard'],accounts:['token_sha','expires_estimated','expiry_told_at'],leases:['asked_ms','max_ms','renewed_at']})) {
    const have = new Set((store.db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(c=>c.name));
    for (const column of columns) if (have.has(column)) store.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
}
/** As v51 left it: before the migrations of v52 on, and before the additions. */
export function dropAfterV51(store: Store) {
  dropAdditions(store);
  for (const [table, columns] of Object.entries({
    error_signatures: ['area', 'identities', 'rounds', 'history', 'muted_at', 'muted_by', 'muted_count', 'from_owner', 'heard'], // v52, v53
    accounts: ['token_sha', 'expires_estimated', 'expiry_told_at'], // v54
    inbox: ['tasks'], leases: ['asked_ms', 'max_ms', 'renewed_at'], probe_results: ['dns_ms'], // v57, v61, v63
    wakes: ['tries'], shifts: ['lower_model', 'cli_version'], // v64, v65, v67
  })) for (const c of columns) store.db.exec(`ALTER TABLE ${table} DROP COLUMN ${c}`);
  store.db.exec('DROP TABLE quota_stops; DROP TABLE answered_by_message'); // v64, v68
}
/** As before the additions that go by name (store.ts ADDITIONS). */
export function dropAdditions(store: Store) {
  store.db.exec(`ALTER TABLE shifts DROP COLUMN rest_compact_at; ALTER TABLE leases DROP COLUMN run_key; DROP INDEX turn_cache_task; DROP INDEX tasks_board; DROP INDEX ops_replaces; DROP INDEX ops_decisions; DROP INDEX ops_rules; DROP TABLE artifact_notes; DROP TABLE artifact_choices; ALTER TABLE artifact_versions DROP COLUMN markdown; ALTER TABLE artifact_versions DROP COLUMN minutes; ALTER TABLE artifact_versions DROP COLUMN choices; ALTER TABLE artifacts DROP COLUMN kind; ALTER TABLE turn_cache DROP COLUMN cost_total; ALTER TABLE turn_cache DROP COLUMN cost_usd;
    DELETE FROM meta WHERE key LIKE 'addition:%'`);
}
