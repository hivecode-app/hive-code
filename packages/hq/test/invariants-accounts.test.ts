// The accounts and quota invariants: one test per line of that page, by the
// same name. Each checks the rule on every machine a shift can run on, not one incident. A skipped one is a rule the
// code breaks today; its reason names the issue or the report (task 1716, accounts annex).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineEvent, UsageReply } from '@company/shared';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import type { Profile } from '../src/accounts.ts';
import type { ShiftRow } from '../src/shifts.ts';

const MIN = 60_000;
const SWEEP_MS = 10 * MIN;
const PRIMARY: Profile = { email: 'owner-account@example.com', accountUuid: 'uuid-primary', org: 'Ran', plan: 'max' };
const SECOND: Profile = { email: 'hive-owner@example.com', accountUuid: 'uuid-second', org: 'Ran', plan: 'max' };
const ACCOUNTS = [
  { name: 'owner-account', label: 'החשבון הראשי', expect: 'owner-account@example.com', managed: false },
  { name: 'hive-owner', label: 'hive-owner', expect: 'hive-owner', managed: true },
];
const NODE = 'n2';

/** Two connected accounts, both with room, the automation on. Usage reads come from `usage`. */
async function env() {
  const claudeHome = mkdtempSync(join(tmpdir(), 'claude-home-'));
  const usage = new Map<string, Partial<UsageReply>>();
  const deps = {
    profile: async (dir: string | null) => (dir == null ? PRIMARY : SECOND),
    usage: async (a: { name: string }) => ({ fiveHour: 10, sevenDay: 20, resetsAt: {}, raw: null, ...usage.get(a.name) }),
    login: () => { throw new Error('no login in these tests'); },
  };
  const e = await makeEnv({ cfg: { claudeHome, accounts: ACCOUNTS }, deps: { accounts: deps } });
  e.hq.store.setToggle('yoav/accounts', true);
  await until(() => e.hq.accounts.get('owner-account')!.health === 'ok', 2000, 'start verify');
  e.hq.store.db.prepare(`UPDATE accounts SET health = 'ok' WHERE name = 'hive-owner'`).run();
  await e.hq.accounts.refresh();
  // The fake launcher runs a node's host here too: its socket needs no ssh forward.
  e.hq.shifts.nodes = { forward: async () => {} };
  return { ...e, usage, acct: e.hq.accounts };
}

/** A live shift: here, or on the node (its task is placed there, as the scheduler does). */
async function shift(e: TestEnv, identity: string, machine: 'local' | typeof NODE): Promise<ShiftRow> {
  let taskId: number | undefined;
  if (machine !== 'local') {
    const now = e.clock.now();
    taskId = Number(e.hq.store.db.prepare(`INSERT INTO tasks (title, state, identity, machine, created_at, updated_at, started_at)
      VALUES ('t', 'running', ?, ?, ?, ?, ?)`).run(identity, machine, now, now, now).lastInsertRowid);
  }
  const row = await e.hq.shifts.request(identity, { reason: 'manual', kind: 'work', taskId });
  await until(() => e.hq.shifts.get(row.id)?.state === 'live', 2000, `${identity} live`);
  assert.equal(e.hq.shifts.get(row.id)!.machine, machine);
  return e.hq.shifts.get(row.id)!;
}

const reject = (e: TestEnv, row: ShiftRow, resetsAt: number) =>
  e.launcher.hosts.get(row.id)!.event({ kind: 'rate_limit', status: 'rejected', rateLimitType: 'seven_day', resetsAt, sevenDay: 1 } as EngineEvent);

const fullWeek = (e: Awaited<ReturnType<typeof env>>, name: string) =>
  e.usage.set(name, { fiveHour: 10, sevenDay: 100, resetsAt: { sevenDay: new Date(e.clock.now() + 3 * 24 * 3600_000).toISOString() } });

test('every Claude shift runs on an account that is a row in accounts, on any machine', { skip: '#398, דוח 1716 נספח חשבונות: node:<name>' }, async () => {
  const e = await env();
  try {
    const names = e.acct.rows().map((r) => r.name);
    for (const [id, m] of [['rotem', 'local'], ['eli', NODE]] as const) {
      const s = await shift(e, id, m);
      assert.ok(names.includes(s.account ?? ''), `${m}: ${s.account} is not a row in accounts`);
      assert.equal(e.launcher.launches.find((l) => l.shiftId === s.id)!.account, s.account);
    }
  } finally { await e.cleanup(); }
});

test('a new shift on any machine starts on an account with room while there is one', { skip: '#398, דוח 1716 נספח חשבונות: shifts.ts nodeAccount' }, async () => {
  const e = await env();
  try {
    fullWeek(e, 'owner-account');
    await e.acct.refresh();
    assert.equal(e.acct.allFull(), false);
    for (const [id, m] of [['rotem', 'local'], ['eli', NODE]] as const) {
      const s = await shift(e, id, m);
      assert.equal(s.account, 'hive-owner', `${m}: started on ${s.account}`);
    }
  } finally { await e.cleanup(); }
});

test('rate_limit rejected on any machine blocks the account and emits account.exhausted', { skip: '#398, דוח 1716 נספח חשבונות: onFrame בולע node:<name>' }, async () => {
  const e = await env();
  try {
    // The automation off: nothing moves, so each machine's rejection is seen on its own.
    e.hq.store.setToggle('yoav/accounts', false);
    for (const [id, m] of [['rotem', 'local'], ['eli', NODE]] as const) {
      e.hq.store.db.prepare('UPDATE accounts SET blocked_until = NULL').run();
      const s = await shift(e, id, m);
      const account = s.account;
      const resetsAt = Math.floor(e.clock.now() / 1000) + 3600;
      reject(e, s, resetsAt);
      const exhausted = () => e.hq.store.db.prepare(`SELECT data FROM events WHERE type = 'account.exhausted' AND data LIKE ?`).get(`%"shift":"${s.id}"%`) as { data: string } | undefined;
      await until(() => !!exhausted(), 2000, `${m}: account.exhausted`);
      const blocked = e.acct.rows().find((r) => r.name === JSON.parse(exhausted()!.data).account);
      assert.ok(blocked, `${m}: exhausted names a row in accounts`);
      assert.ok(e.acct.blocked(blocked), `${m}: blocked`);
      assert.equal(blocked.blocked_until, resetsAt * 1000);
      assert.equal(blocked.name, account);
    }
  } finally { await e.cleanup(); }
});

test('a rejected shift on any machine is on another account with room within one quota sweep', { skip: '#398, דוח 1716 נספח חשבונות: 09/11 ci-host' }, async () => {
  const e = await env();
  try {
    for (const [id, m] of [['rotem', 'local'], ['eli', NODE]] as const) {
      e.hq.store.db.prepare('UPDATE accounts SET blocked_until = NULL').run();
      e.acct.setPinned('owner-account');
      const s = await shift(e, id, m);
      e.acct.setPinned(null);
      assert.equal(s.account, 'owner-account', `${m}: starts on the account that runs out`);
      reject(e, s, Math.floor(e.clock.now() / 1000) + 3 * 3600);
      // The live switch, or at the latest the next sweep (rebalance).
      e.clock.advance(SWEEP_MS);
      await new Promise((r) => setTimeout(r, 50));
      await e.acct.refresh();
      await until(() => e.hq.shifts.get(s.id)?.account === 'hive-owner' && e.hq.shifts.get(s.id)?.state === 'live', 3000, `${m}: on hive-owner`);
      assert.equal(e.launcher.launches.at(-1)!.machine, m, 'still where its work is');
      assert.equal(e.launcher.launches.at(-1)!.resume, true, 'same session');
    }
  } finally { await e.cleanup(); }
});

test('all accounts full raises exactly one inbox item, and the first account back closes it', async () => {
  const e = await env();
  try {
    const items = () => e.hq.store.db.prepare(`SELECT state FROM inbox WHERE ref = 'accounts-all-full'`).all() as { state: string }[];
    const back = () => e.hq.store.db.prepare(`SELECT 1 FROM messages WHERE id LIKE 'accounts-all-full-back-%'`).all();
    fullWeek(e, 'owner-account');
    await e.acct.refresh();
    assert.equal(items().length, 0, 'one full and one open is not "all full"');
    fullWeek(e, 'hive-owner');
    for (let i = 0; i < 3; i++) { await e.acct.refresh(); e.clock.advance(SWEEP_MS); }
    assert.deepEqual(items(), [{ state: 'open' }], 'one item, however many sweeps');
    assert.equal(back().length, 0);
    // Its week resets.
    e.clock.advance(4 * 24 * 3600_000);
    e.usage.set('hive-owner', { fiveHour: 0, sevenDay: 0 });
    await e.acct.refresh();
    await e.acct.refresh();
    assert.deepEqual(items(), [{ state: 'resolved' }]);
    assert.equal(back().length, 1, 'one "חזרנו"');
  } finally { await e.cleanup(); }
});

test('the same Claude account twice counts as one account of capacity', async () => {
  const e = await env();
  try {
    // hive-owner turns out to be the main account again (same account_uuid): its room is not the company's.
    e.hq.store.db.prepare(`UPDATE accounts SET account_uuid = ? WHERE name = 'hive-owner'`).run(PRIMARY.accountUuid);
    assert.deepEqual(e.acct.capacity().map((r) => r.name), ['owner-account']);
    fullWeek(e, 'owner-account');
    await e.acct.refresh();
    assert.equal(e.acct.allFull(), true);
    assert.notEqual(e.acct.pick()?.name, 'hive-owner');
  } finally { await e.cleanup(); }
});

test('an account blocked until a future time is not shown as ok', { skip: 'דוח 1716 נספח חשבונות: health=ok לחשבון חסום עד 14/11' }, async () => {
  const e = await env();
  try {
    fullWeek(e, 'owner-account');
    await e.acct.refresh();
    assert.ok(e.acct.blocked(e.acct.get('owner-account')!));
    const shown = e.acct.view().accounts.find((a) => a.name === 'owner-account')!;
    assert.notEqual(shown.health, 'ok');
    // Open again after its reset: ok again.
    e.usage.set('owner-account', { fiveHour: 0, sevenDay: 0 });
    e.clock.advance(4 * 24 * 3600_000);
    await e.acct.refresh();
    assert.equal(e.acct.view().accounts.find((a) => a.name === 'owner-account')!.health, 'ok');
  } finally { await e.cleanup(); }
});

test('a limit error is known only when every account is full, otherwise it is a fault', async () => {
  const e = await env();
  try {
    (e.hq.mailbox as unknown as { deliver: () => Promise<void> }).deliver = async () => {};
    e.hq.store.setToggle('adi/error-catcher', true, false);
    writeFileSync(join(e.cfg.companyDir, 'projects', 'agent-company.md'),
      '---\nproject: agent-company\nstatus: active\nowner_reviews:\n  - {reviewer: tamar, area: accounts, doc: docs/invariants/accounts.md, paths: [packages/hq/src/accounts.ts]}\n---\n');
    await e.hq.errorWatch.sweep();
    // One problem, whoever hits it: its state, and what reached the owner.
    const state = () => (e.hq.store.db.prepare(`SELECT state FROM error_signatures WHERE type = 'turn.error'`).get() as { state: string } | undefined)?.state;
    const toTamar = () => e.hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = 'tamar' AND id LIKE 'error-recur-%'`).all() as { body: string }[];
    const limitError = (who: string) => e.hq.store.emit('turn.error', who, { identity: who, text: "You've hit your weekly limit · resets Nov 14, 4am (UTC)" });

    // Every account full: expected, counted only (the all-full item tells him).
    fullWeek(e, 'owner-account');
    fullWeek(e, 'hive-owner');
    await e.acct.refresh();
    assert.equal(e.acct.allFull(), true);
    limitError('asaf-38');
    await e.hq.errorWatch.sweep();
    assert.equal(state(), 'known');

    // One account's week resets, and a shift still hits the limit: a loop, a fault that reaches the owner.
    e.clock.advance(4 * 24 * 3600_000);
    fullWeek(e, 'owner-account');
    e.usage.set('hive-owner', { fiveHour: 0, sevenDay: 0 });
    await e.acct.refresh();
    await e.acct.refresh();
    assert.equal(e.acct.allFull(), false);
    // The account with room is the one the worker's own shift was on (its read lags behind the limit), or the worker is
    // on Codex, which never moves to Claude: still known.
    const ranOn = (who: string, account: string) => e.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, account, started_at)
      VALUES (?, ?, 1, 'ended', ?, ?)`).run(`${who}-1`, who, account, e.clock.now());
    ranOn('yoav', 'hive-owner');
    ranOn('eli', 'codex');
    limitError('yoav');
    limitError('eli');
    e.clock.advance(3 * MIN);
    await e.hq.errorWatch.sweep();
    assert.equal(state(), 'known', 'no other account has room for them');
    e.clock.advance(MIN);
    limitError('tamar-60');
    e.clock.advance(3 * MIN);
    await e.hq.errorWatch.sweep();
    assert.notEqual(state(), 'known', 'an open account and a shift on the limit is a bug');
    assert.equal(toTamar().length, 1, 'the owner of accounts hears of it');
    assert.match(toTamar()[0]!.body, /לולאה ולא מגבלה/);

    // Every account full again: the next one is counted on the same item, nothing new is asked or told.
    const asked = () => (e.hq.store.db.prepare(`SELECT COUNT(*) n FROM asks WHERE id LIKE 'err-%'`).get() as { n: number }).n;
    const before = asked();
    fullWeek(e, 'hive-owner');
    await e.acct.refresh();
    assert.equal(e.acct.allFull(), true);
    limitError('asaf-38');
    e.clock.advance(3 * MIN);
    await e.hq.errorWatch.sweep();
    assert.equal(asked(), before);
    assert.equal(toTamar().length, 1);
    const last = e.hq.store.db.prepare(`SELECT data FROM events WHERE type = 'error.caught' ORDER BY seq DESC LIMIT 1`).get() as { data: string };
    assert.equal(JSON.parse(last.data).known, true);
  } finally { await e.cleanup(); }
});

test('every connected account has a known login expiry', { skip: 'דוח 1716 נספח חשבונות: B.7 תפוגה, expires_at לא נכתב' }, async () => {
  // The real profile reader over real credential files: what the CLI writes holds the expiry.
  const claudeHome = join(mkdtempSync(join(tmpdir(), 'home-')), '.claude');
  const exp = Date.UTC(2026, 11, 1);
  const creds = (dir: string, p: Profile, cache: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', expiresAt: exp, subscriptionType: 'max' } }));
    writeFileSync(cache, JSON.stringify({ oauthAccount: { emailAddress: p.email, accountUuid: p.accountUuid } }));
  };
  creds(claudeHome, PRIMARY, `${claudeHome}.json`);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
  const e = await makeEnv({ cfg: { claudeHome, accounts: ACCOUNTS }, deps: { accounts: { usage: async () => ({ fiveHour: 0, sevenDay: 0, resetsAt: {}, raw: null }) } } });
  try {
    const managed = join(e.cfg.stateDir, 'accounts', 'hive-owner');
    creds(managed, SECOND, join(managed, '.claude.json'));
    await e.hq.accounts.verify('owner-account');
    await e.hq.accounts.verify('hive-owner');
    const rows = e.hq.store.db.prepare('SELECT name, health, expires_at FROM accounts').all() as { name: string; health: string; expires_at: number | null }[];
    assert.equal(rows.filter((r) => r.health === 'ok').length, 2);
    for (const r of rows) assert.equal(r.expires_at, exp, `${r.name}: expiry known`);
  } finally { globalThis.fetch = realFetch; await e.cleanup(); }
});

test('the usage card never reads the whole event log after its first answer', async () => {
  const e = await env();
  try {
    const { hq, clock } = e;
    const names = (id: string) => hq.mailbox.label(id);
    hq.usageFeed.usage(['owner-account', 'hive-owner'], names);
    const read: string[] = [];
    const prepare = hq.store.db.prepare.bind(hq.store.db);
    hq.store.db.prepare = ((sql: string) => { read.push(sql); return prepare(sql); }) as typeof prepare;
    try {
      // A day of quota reads and turns, read each minute as the home does.
      for (let i = 0; i < 6; i++) {
        hq.store.emit('engine.result', 'eli', { shift: 'eli-1', ev: { kind: 'result', costUsd: 1 } });
        clock.advance(MIN);
        await e.acct.refresh();
        hq.usageFeed.usage(['owner-account', 'hive-owner'], names);
      }
    } finally { hq.store.db.prepare = prepare; }
    assert.deepEqual(read.filter((s) => /FROM events/.test(s)), [], 'no scan of the event log');
  } finally { await e.cleanup(); }
});
