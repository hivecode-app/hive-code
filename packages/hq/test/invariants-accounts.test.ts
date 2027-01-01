// The accounts and quota invariants: a test per rule. Each checks the rule on every machine a shift can run on, not one incident. A skipped one is a rule the
// code breaks today; its reason names the issue or the report (task 1716, accounts annex).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LineSplitter, decodeHostFrame, encodeFrame, type EngineEvent, type HostToHq, type UsageReply } from '@company/shared';
import { makeEnv, until, type TestEnv } from './helpers.ts';
import { quiet } from './quiet.ts';
import type { Profile, TokenProbe } from '../src/accounts.ts';
import { RemoteLauncher, RemoteNode, type SshRun } from '../src/nodes.ts';
import { hostArgs, type LaunchSpec, type ShiftRow } from '../src/shifts.ts';
import { HOLD_MS } from '../src/quota-stops.ts';
import { usage } from '../src/usage.ts';
import { buildEnv } from '@company/adapter';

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
async function env(o: { listen?: boolean } = {}) {
  const claudeHome = mkdtempSync(join(tmpdir(), 'claude-home-'));
  const usage = new Map<string, Partial<UsageReply>>();
  // What one tiny run on a token answers (accounts.ts probeToken), by token.
  const probes = new Map<string, TokenProbe>();
  // The accounts whose login does not read (readProfile throws on an emptied one).
  const noLogin = new Set<string>();
  const deps = {
    profile: async (dir: string | null) => {
      if (noLogin.has(dir == null ? 'owner-account' : 'hive-owner')) throw new Error('אין accessToken ב-.credentials.json');
      return dir == null ? PRIMARY : SECOND;
    },
    usage: async (a: { name: string }) => ({ fiveHour: 10, sevenDay: 20, resetsAt: {}, raw: null, ...usage.get(a.name) }),
    login: () => { throw new Error('no login in these tests'); },
    probe: async (t: string) => probes.get(t) ?? { sevenDayResetsAt: null, error: 'Failed to authenticate: OAuth token revoked.' },
  };
  const e = await makeEnv({ cfg: { claudeHome, accounts: ACCOUNTS }, deps: { accounts: deps }, noStart: o.listen });
  if (o.listen) await e.hq.start({ listen: true, timers: false });
  e.hq.store.setToggle('yoav/accounts', true);
  await until(() => e.hq.accounts.get('owner-account')!.health === 'ok', 'start verify');
  e.hq.store.db.prepare(`UPDATE accounts SET health = 'ok' WHERE name = 'hive-owner'`).run();
  await e.hq.accounts.refresh();
  // The fake launcher runs a node's host here too: its socket needs no ssh forward.
  e.hq.shifts.nodes = { forward: async () => {} };
  return { ...e, usage, probes, noLogin, claudeHome, acct: e.hq.accounts };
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
  await until(() => e.hq.shifts.get(row.id)?.state === 'live', `${identity} live`);
  assert.equal(e.hq.shifts.get(row.id)!.machine, machine);
  return e.hq.shifts.get(row.id)!;
}

const reject = (e: TestEnv, row: ShiftRow, resetsAt: number) =>
  e.launcher.hosts.get(row.id)!.event({ kind: 'rate_limit', status: 'rejected', rateLimitType: 'seven_day', resetsAt, sevenDay: 1 } as EngineEvent);

const fullWeek = (e: Awaited<ReturnType<typeof env>>, name: string) =>
  e.usage.set(name, { fiveHour: 10, sevenDay: 100, resetsAt: { sevenDay: new Date(e.clock.now() + 3 * 24 * 3600_000).toISOString() } });

test('every Claude shift runs on an account that is a row in accounts, on any machine', async () => {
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

test('a new shift on any machine starts on an account with room while there is one', async () => {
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

test('rate_limit rejected on any machine blocks the account and emits account.exhausted', async () => {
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
      await until(() => !!exhausted(), `${m}: account.exhausted`);
      const blocked = e.acct.rows().find((r) => r.name === JSON.parse(exhausted()!.data).account);
      assert.ok(blocked, `${m}: exhausted names a row in accounts`);
      assert.ok(e.acct.blocked(blocked), `${m}: blocked`);
      assert.equal(blocked.blocked_until, resetsAt * 1000);
      assert.equal(blocked.name, account);
    }
  } finally { await e.cleanup(); }
});

test('a rejected shift on any machine is on another account with room within one quota sweep', async () => {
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
      await quiet(e);
      await e.acct.refresh();
      await until(() => e.hq.shifts.get(s.id)?.account === 'hive-owner' && e.hq.shifts.get(s.id)?.state === 'live', `${m}: on hive-owner`);
      // Its own last launch: the other machine's shift moves too (it was on the account that ran out).
      const last = e.launcher.launches.filter((l) => l.shiftId === s.id).at(-1)!;
      assert.equal(last.machine, m, 'still where its work is');
      assert.equal(last.resume, true, 'same session');
      assert.equal(last.account, 'hive-owner');
      assert.equal(last.oauthTokenFile, e.acct.tokenPath('hive-owner'), 'on that account\'s token');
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

test('an account blocked until a future time is not shown as ok', async () => {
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

test('every connected account has a known login expiry', async () => {
  const e = await env();
  try {
    const DAY = 24 * 3600_000;
    const weekly = (name: string, at: number) => e.usage.set(name, { resetsAt: { sevenDay: new Date(at).toISOString() } });
    weekly('owner-account', e.clock.now() + 2 * DAY);
    weekly('hive-owner', e.clock.now() + 5 * DAY);
    await e.acct.refresh();
    // A new token (claude setup-token): a year. One from before: its file's mtime + a year, marked as an estimate.
    e.probes.set('sk-ant-oat01-new-owner-token', { sevenDayResetsAt: e.clock.now() + 2 * DAY, error: null });
    e.probes.set('sk-ant-oat01-old-hive-token', { sevenDayResetsAt: e.clock.now() + 5 * DAY, error: null });
    await e.acct.setToken('owner-account', 'sk-ant-oat01-new-owner-token');
    const old = e.clock.now() + 200 * DAY;
    await e.acct.setToken('hive-owner', 'sk-ant-oat01-old-hive-token', { expiresAt: old, estimated: true });
    assert.equal(e.acct.get('owner-account')!.expires_at, e.clock.now() + 365 * DAY);
    assert.equal(e.acct.get('hive-owner')!.expires_at, old);
    assert.deepEqual(e.acct.view().accounts.map((a) => a.token?.estimated), [false, true]);
    // An account without a token is not connected: not ok, and nothing runs on it.
    e.hq.store.db.prepare(`UPDATE accounts SET token_sha = NULL WHERE name = 'hive-owner'`).run();
    await e.acct.verify('hive-owner');
    assert.equal(e.acct.get('hive-owner')!.health, 'needs_token');
    assert.deepEqual(e.acct.capacity().map((r) => r.name), ['owner-account']);
    for (const r of e.acct.rows()) if (r.health === 'ok') assert.ok(r.expires_at != null && r.expires_at > e.clock.now(), `${r.name}: expiry known`);
  } finally { await e.cleanup(); }
});

test('an account without a config dir takes a token', async () => {
  const e = await env();
  try {
    const DAY = 24 * 3600_000;
    // The main account has no config dir. With no token it is not usable, so its quota is not read and its weekly reset
    // is not known (11/11).
    e.usage.set('owner-account', { resetsAt: {} });
    e.usage.set('hive-owner', { resetsAt: { sevenDay: new Date(e.clock.now() + 5 * DAY).toISOString() } });
    await e.acct.refresh();
    assert.equal(e.acct.get('owner-account')!.config_dir, null);
    assert.equal(e.acct.get('owner-account')!.seven_day_resets_at, null);
    // Another account's token is still not its own.
    e.probes.set('sk-ant-oat01-hive-token', { sevenDayResetsAt: e.clock.now() + 5 * DAY + 1000, error: null });
    await assert.rejects(e.acct.setToken('owner-account', 'sk-ant-oat01-hive-token'), /שייך לחשבון hive-owner/);
    // Its own token goes in, and the reset the run named is kept.
    e.probes.set('sk-ant-oat01-owner-token', { sevenDayResetsAt: e.clock.now() + 2 * DAY, error: null });
    const r = await e.acct.setToken('owner-account', 'sk-ant-oat01-owner-token');
    assert.equal(r.seven_day_resets_at, e.clock.now() + 2 * DAY);
    assert.ok(e.acct.usable(r));
    // A quota read with no weekly reset in it keeps the one the run named.
    await e.acct.refresh();
    assert.equal(e.acct.get('owner-account')!.seven_day_resets_at, e.clock.now() + 2 * DAY);
    // Once it passed, a read with no reset moves it to the same hour next week, never to nothing.
    e.clock.advance(3 * DAY);
    await e.acct.refresh();
    assert.equal(e.acct.get('owner-account')!.seven_day_resets_at, e.clock.now() + 6 * DAY);
  } finally { await e.cleanup(); }
});

test('a subscription disabled for payment marks the account disabled, skips it, and the manager hears at once', async () => {
  const e = await env();
  try {
    // Whoever holds the automation in org.yaml.
    e.hq.store.db.prepare(`DELETE FROM toggles WHERE key = 'yoav/accounts'`).run();
    e.hq.store.setToggle('manager/accounts', true);
    (e.hq.mailbox as unknown as { deliver: () => Promise<void> }).deliver = async () => {};
    for (const [id, m] of [['rotem', 'local'], ['eli', NODE]] as const) {
      e.hq.store.db.prepare(`UPDATE accounts SET health = 'ok', note = NULL`).run();
      e.acct.setPinned('owner-account');
      const s = await shift(e, id, m);
      e.acct.setPinned(null);
      assert.equal(s.account, 'owner-account');
      const text = 'Your organization has disabled Claude subscription access. Please contact your administrator.';
      e.launcher.hosts.get(s.id)!.event({ kind: 'result', subtype: 'success', isError: true, text } as EngineEvent);
      await until(() => e.acct.get('owner-account')!.health === 'disabled', `${m}: disabled`);
      assert.ok(!e.acct.usable(e.acct.get('owner-account')!), 'not capacity');
      assert.notEqual(e.acct.pick()?.name, 'owner-account');
      assert.equal(e.acct.view().accounts[0]!.health, 'disabled');
      const told = () => e.hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = ? AND id LIKE 'account-disabled-owner-account-%'`).all(e.cfg.managerId) as { body: string }[];
      await until(() => told().length >= 1, 'the manager hears');
      assert.match(told().at(-1)!.body, /^חשבון החשבון הראשי נחסם, צריך תשלום/);
      // Its shift moves to the account with room, where its work is.
      await until(() => e.hq.shifts.get(s.id)?.account === 'hive-owner' && e.hq.shifts.get(s.id)?.state === 'live', `${m}: moved`);
      // The profile read every sweep does not undo it; only a run on its token that works again does.
      await e.acct.verify('owner-account');
      assert.equal(e.acct.get('owner-account')!.health, 'disabled');
      e.clock.advance(MIN);
      // The same text replayed after a restart is history: it marks nothing.
      e.hq.store.db.prepare(`UPDATE accounts SET health = 'ok', note = NULL WHERE name = 'owner-account'`).run();
      (e.acct as unknown as { onFrame(r: ShiftRow, f: unknown, live: boolean): void }).onFrame(e.hq.shifts.get(s.id)!,
        { t: 'event', seq: 1, ts: '', ev: { kind: 'result', subtype: 'success', isError: true, text } }, false);
      assert.equal(e.acct.get('owner-account')!.health, 'ok', 'a replayed frame does not disable');
    }
    assert.equal((e.hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'account-disabled-%'`).get() as { n: number }).n, 2, 'once per time it turns off');
    e.probes.set('sk-ant-oat01-test-owner-account', { sevenDayResetsAt: e.clock.now() + 3600_000, error: null });
    await e.acct.refresh();
    assert.equal(e.acct.get('owner-account')!.health, 'ok');
  } finally { await e.cleanup(); }
});

test('no account to run on raises exactly one urgent item, and the first usable account closes it', async () => {
  const e = await env();
  try {
    const items = () => e.hq.store.db.prepare(`SELECT state, urgency, body FROM inbox WHERE ref = 'accounts-none-usable'`).all() as { state: string; urgency: string; body: string }[];
    // The automation off too: launches fail either way.
    e.hq.store.setToggle('yoav/accounts', false);
    e.usage.set('owner-account', { resetsAt: { sevenDay: new Date(e.clock.now() + 2 * 24 * 3600_000).toISOString() } });
    await e.acct.refresh();
    e.hq.store.db.prepare(`UPDATE accounts SET token_sha = NULL`).run();
    assert.equal(items().length, 0);
    for (const n of ['owner-account', 'hive-owner']) await e.acct.verify(n);
    await assert.rejects(e.hq.shifts.request('rotem', { reason: 'manual', kind: 'work' }), /אין חשבון Claude עם טוקן/);
    for (let i = 0; i < 3; i++) { await e.acct.verify('owner-account'); e.acct.watchFull(); }
    assert.equal(items().length, 1, 'one item, however many checks');
    assert.equal(items()[0]!.state, 'open');
    assert.equal(items()[0]!.urgency, 'urgent');
    assert.match(items()[0]!.body, /החשבון הראשי: אין טוקן להפעלה/);
    assert.equal(e.acct.allFull(), false, 'not "all full": nothing there is capacity at all');
    // A token comes in: the item closes by itself, and work starts again.
    e.probes.set('sk-ant-oat01-owner-again', { sevenDayResetsAt: e.clock.now() + 2 * 24 * 3600_000, error: null });
    await e.acct.setToken('owner-account', 'sk-ant-oat01-owner-again');
    assert.deepEqual(items().map((i) => i.state), ['resolved']);
    await shift(e, 'rotem', 'local');
  } finally { await e.cleanup(); }
});

test('the usage card never reads the whole event log after its first answer', async () => {
  const e = await env();
  try {
    const { hq, clock } = e;
    const names = (id: string) => hq.mailbox.label(id);
    await hq.usageFeed.warm();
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

/** A task's worker is on a live shift, or a message queued to it will wake it. */
const tended = (e: TestEnv, identity: string) => {
  const cur = e.hq.shifts.current(identity);
  if (cur && (cur.state === 'live' || cur.state === 'starting')) return true;
  return !!e.hq.store.db.prepare(`SELECT 1 FROM messages WHERE to_identity = ? AND state = 'queued'`).get(identity);
};

test('an account switch never leaves an open task with no live shift and nothing queued to wake it', async () => {
  const e = await env();
  try {
    // A task on the node, with a worktree there: every look at it there goes through the background (worktreeForSpawn).
    let release!: () => void;
    let gate: Promise<void> = Promise.resolve();
    let looks = 0;
    const ws = { checkout: () => null, create: async () => { throw new Error('no'); }, close: async () => ({ removed: true, preserved: null, branchDeleted: false, ignored: [] }),
      ensure: async () => { looks++; await gate; return true as const; } };
    (e.hq.scheduler as unknown as { remoteWs: Map<string, typeof ws> }).remoteWs.set(NODE, ws);
    const now = e.clock.now();
    const identity = 'eli';
    const taskId = Number(e.hq.store.db.prepare(`INSERT INTO tasks (title, state, identity, machine, worktree, created_at, updated_at, started_at)
      VALUES ('t', 'running', ?, ?, '/srv/proj/.worktrees/company-t1', ?, ?, ?)`).run(identity, NODE, now, now, now).lastInsertRowid);
    e.acct.setPinned('owner-account');
    await assert.rejects(e.hq.shifts.request(identity, { reason: 'manual', kind: 'work', taskId }), /being brought back/);
    await until(() => !e.hq.scheduler.restoringFor(identity), 'first look');
    const s = await e.hq.shifts.request(identity, { reason: 'manual', kind: 'work', taskId });
    await until(() => e.hq.shifts.get(s.id)?.state === 'live', 'live');
    e.acct.setPinned(null);

    // The worktree is being looked at again (its last look is old) when the account runs out.
    e.clock.advance(5 * MIN);
    gate = new Promise((r) => { release = r; });
    reject(e, e.hq.shifts.get(s.id)!, Math.floor(e.clock.now() / 1000) + 3 * 3600);
    await until(() => looks === 2, 'looking at the worktree');
    assert.ok(tended(e, identity), 'while the look runs');
    release();
    await until(() => e.hq.shifts.current(identity)?.account === 'hive-owner' && e.hq.shifts.current(identity)?.state === 'live', 'on hive-owner once the look is done');

    // A look that does not end in time: no switch now, and the running shift stays (the next sweep tries again).
    e.hq.store.db.prepare('UPDATE accounts SET blocked_until = NULL').run();
    await until(() => !e.hq.scheduler.restoringFor(identity), 'the look done');
    e.hq.store.db.prepare(`UPDATE messages SET state = 'handled' WHERE to_identity = ? AND state = 'queued'`).run(identity);
    let cur = e.hq.shifts.current(identity)!;
    e.clock.advance(5 * MIN);
    gate = new Promise((r) => { release = r; });
    e.hq.shifts.relaunchWaitMs = 100;
    await assert.rejects(e.acct.move(cur, 'owner-account', 'בדיקה.'), /being brought back/);
    assert.equal(e.hq.shifts.current(identity)?.id, cur.id);
    assert.equal(e.hq.shifts.current(identity)?.started_at, cur.started_at, 'the same run, not stopped');
    assert.equal(e.hq.shifts.current(identity)?.state, 'live');
    release();
    await until(() => !e.hq.scheduler.restoringFor(identity), 'the slow look done');
    e.hq.store.db.prepare(`UPDATE messages SET state = 'handled' WHERE to_identity = ? AND state = 'queued'`).run(identity);

    // The start after the stop fails anyway (the launch here): a message waits, and its delivery brings the task back.
    e.hq.shifts.relaunchWaitMs = 3 * MIN;
    (e.hq.scheduler as unknown as { lastCheck: Map<number, unknown> }).lastCheck.set(taskId, { path: '/srv/proj/.worktrees/company-t1', at: e.clock.now(), check: { state: 'ok', path: '/srv/proj/.worktrees/company-t1' } });
    cur = e.hq.shifts.current(identity)!;
    e.launcher.fail = true;
    await assert.rejects(e.acct.move(cur, 'owner-account', 'בדיקה.'));
    const wake = e.hq.store.db.prepare(`SELECT id FROM messages WHERE to_identity = ? AND state = 'queued' AND id LIKE 'account-switch-%-wake'`).pluck().get(identity) as string | undefined;
    assert.ok(wake, 'stopped and not started again: the switch\'s wake message is queued');
    e.launcher.fail = false;
    await e.hq.mailbox.deliver(wake, true);
    await until(() => e.hq.shifts.current(identity)?.state === 'live', 'woken by the message');
  } finally { await e.cleanup(); }
});

test('the first GET /api/home after a start never reads the event log on hq\'s loop, however big the log is', async () => {
  const e = await env();
  try {
    const { hq, clock } = e;
    // Two busy days of turns, each with its text, as on hq-host: the card's first read is all of them.
    const now = clock.now();
    const ins = hq.store.db.prepare(`INSERT INTO events (ts, type, identity, data) VALUES (?, 'engine.result', 'eli', ?)`);
    const text = 'x'.repeat(200);
    hq.store.db.transaction(() => {
      for (let i = 0; i < 40_000; i++) ins.run(now - 47 * 60 * MIN + i * 2_800, JSON.stringify({ shift: 'eli-1', ev: { kind: 'result', costUsd: i / 100, text } }));
    })();
    const read: string[] = [];
    const prepare = hq.store.db.prepare.bind(hq.store.db);
    // What the answer costs, counted in rows read rather than in wall time: a loaded machine slows the same work down.
    let rows = 0;
    hq.store.db.prepare = ((sql: string) => {
      read.push(sql);
      const st = prepare(sql);
      const all = st.all.bind(st); const get = st.get.bind(st); const iterate = st.iterate.bind(st);
      st.all = ((...a: unknown[]) => { const r = all(...(a as [])); rows += r.length; return r; }) as typeof st.all;
      st.get = ((...a: unknown[]) => { const r = get(...(a as [])); if (r !== undefined) rows++; return r; }) as typeof st.get;
      st.iterate = (function* (...a: unknown[]) { for (const r of iterate(...(a as []))) { rows++; yield r; } }) as typeof st.iterate;
      return st;
    }) as typeof prepare;
    let first;
    try { first = hq.home.current(); } finally { hq.store.db.prepare = prepare; }
    // The board's "restarting" (board.ts endedQ) is the one other read of the log here: one worker's shift.state rows.
    const endedQ = /^SELECT 1 FROM events WHERE type = 'shift\.state' AND identity = \?\s+AND json_extract\(data, '\$\.state'\) IN \('ended', 'dead'\) LIMIT 1$/;
    assert.deepEqual(read.filter((s) => /FROM events/.test(s) && !endedQ.test(s)), [], 'the log is read on its own thread, not on the loop');
    assert.ok(rows < 1_000, `the first answer returned ${rows} rows, of a log of 40,000`);
    assert.equal(first.usage, undefined, 'no usage card until that read is back');
    // What hq writes while it runs, before and after the last row the thread read: each kept, once.
    let back = false;
    const warm = hq.usageFeed.warm().then(() => { back = true; });
    for (let i = 0; !back; i++) {
      hq.store.emit('engine.result', 'eli', { shift: 'eli-1', ev: { kind: 'result', costUsd: 400 + i } });
      await new Promise((r) => setImmediate(r));
    }
    await warm;
    const names = (id: string) => hq.mailbox.label(id);
    assert.deepEqual(hq.usageFeed.usage(['owner-account'], names), usage(hq.store, ['owner-account'], names), 'the same as a read of the whole log');
    assert.ok(hq.home.current().usage!.people.length, 'and then the card is there');
  } finally { await e.cleanup(); }
});

test('a blocked account takes no start and no resume, whatever the automation and the pin, while another is open', async () => {
  // 21/11 (feab273d2be6): pinned to the account that ran out, the automation off, and every message woke the worker on it.
  for (const auto of [false, true]) {
    const e = await env();
    try {
      e.hq.store.setToggle('yoav/accounts', false);
      e.hq.store.setMeta('work.settings', JSON.stringify({ parallel: e.cfg.capacity.maxSlots, autoAccounts: auto }));
      e.acct.setPinned('owner-account');
      const s = await shift(e, 'rotem', 'local');
      assert.equal(s.account, 'owner-account');
      reject(e, s, Math.floor(e.clock.now() / 1000) + 24 * 3600);
      await until(() => e.acct.blocked(e.acct.get('owner-account')!), `auto ${auto}: blocked`);
      await e.hq.shifts.stop(s.id, 'rest', s.started_at);
      const launched = e.launcher.launches.length;
      const errors = () => e.hq.store.db.prepare(`SELECT COUNT(*) FROM events WHERE type = 'turn.error'`).pluck().get() as number;
      const before = errors();
      e.hq.mailbox.tell({ msg_id: `wake-${auto}`, from: 'yoav', to: 'rotem', priority: 'next', body: 'בוקר' });
      await until(() => e.hq.shifts.current('rotem')?.state === 'live', `auto ${auto}: rotem up`);
      await quiet(e);
      assert.equal(e.hq.shifts.current('rotem')!.account, 'hive-owner', `auto ${auto}: up on the open account`);
      assert.deepEqual(e.launcher.launches.slice(launched).map((l) => l.account), ['hive-owner'], `auto ${auto}: no launch on the blocked one`);
      assert.equal(errors(), before, `auto ${auto}: no turn.error`);
      assert.equal(e.acct.pinned(), 'owner-account', 'the pin stays as he set it');
    } finally { await e.cleanup(); }
  }
});

test('a message for a live shift on a blocked account brings it up on an open account, same session, the automation off too', async () => {
  for (const auto of [false, true]) {
    const e = await env();
    try {
      e.hq.store.setToggle('yoav/accounts', false);
      e.hq.store.setMeta('work.settings', JSON.stringify({ parallel: e.cfg.capacity.maxSlots, autoAccounts: auto }));
      e.acct.setPinned('owner-account');
      const s = await shift(e, 'rotem', 'local');
      assert.equal(s.account, 'owner-account');
      reject(e, s, Math.floor(e.clock.now() / 1000) + 24 * 3600);
      await until(() => e.acct.blocked(e.acct.get('owner-account')!), `auto ${auto}: blocked`);
      await quiet(e);
      // The automation off: hq moves nothing on its own, the shift is still live on the account that ran out.
      assert.equal(e.hq.shifts.get(s.id)!.state, 'live', `auto ${auto}: not moved by the rejection`);
      assert.equal(e.hq.shifts.get(s.id)!.account, 'owner-account');
      const launched = e.launcher.launches.length;
      const errors = () => e.hq.store.db.prepare(`SELECT COUNT(*) FROM events WHERE type = 'turn.error'`).pluck().get() as number;
      const before = errors();
      e.hq.mailbox.tell({ msg_id: `live-${auto}`, from: 'yoav', to: 'rotem', priority: 'next', body: 'בוקר' });
      await until(() => e.hq.shifts.current('rotem')?.account === 'hive-owner' && e.hq.shifts.current('rotem')?.state === 'live', `auto ${auto}: on hive-owner`);
      await until(() => ['delivered', 'handled', 'seen'].includes(e.hq.mailbox.get(`live-${auto}`)?.state ?? ''), `auto ${auto}: delivered`);
      const sent = e.hq.store.db.prepare('SELECT shift_id FROM messages WHERE id = ?').pluck().get(`live-${auto}`);
      assert.equal(sent, e.hq.shifts.current('rotem')!.id, `auto ${auto}: delivered to the shift on the open account`);
      const after = e.launcher.launches.slice(launched);
      assert.deepEqual(after.map((l) => l.account), ['hive-owner'], `auto ${auto}: no launch on the blocked one`);
      assert.equal(after[0]!.resume, true, 'same session');
      assert.equal(errors(), before, `auto ${auto}: no turn.error`);
      assert.equal(e.acct.pinned(), 'owner-account', 'the pin stays as he set it');
    } finally { await e.cleanup(); }
  }
});

/** Every account blocked until tomorrow (a weekly limit, as on 21/11), with no rejection to read. */
const blockAll = (e: TestEnv) => e.hq.store.db.prepare('UPDATE accounts SET blocked_until = ?').run(e.clock.now() + 24 * 3600_000);
const sentTo = (e: TestEnv, msgId: string) => [...e.launcher.hosts.values()].flatMap((h) => h.sent).filter((x) => x.msgId === msgId).length;
const turnErrors = (e: TestEnv) => e.hq.store.db.prepare(`SELECT COUNT(*) FROM events WHERE type = 'turn.error'`).pluck().get() as number;
const failures = (e: TestEnv) => e.hq.store.db.prepare(`SELECT COUNT(*) FROM inbox WHERE kind IN ('delivery_failure', 'shift_failure')`).pluck().get() as number;
/** Sweeps past the delivery windows (60s → resurrection → failed), as hq's clock would. */
async function pastWindows(e: TestEnv) {
  for (let i = 0; i < 4; i++) { e.clock.advance(70_000); await e.hq.mailbox.sweep(); await quiet(e); }
}

test('every account blocked by the meter: a message still goes into a turn, nothing parks (רן 26/11)', async () => {
  for (const live of [false, true]) {
    const e = await env();
    try {
      e.hq.store.setToggle('yoav/accounts', false);
      if (live) await shift(e, 'rotem', 'local');
      blockAll(e);
      const id = `meter-${live}`;
      e.hq.mailbox.tell({ msg_id: id, from: 'yoav', to: 'rotem', priority: 'next', body: 'בוקר' });
      await until(() => sentTo(e, id) === 1, `live ${live}: delivered while every account reads blocked`);
      assert.equal(e.acct.parkedUntil(), null, 'never parks');
      assert.doesNotMatch(e.hq.mailbox.get(id)!.error ?? '', /חונה על מכסה/, `live ${live}: no park note`);
      assert.ok(e.hq.shifts.current('rotem'), `live ${live}: a shift runs it`);
    } finally { await e.cleanup(); }
  }
});

test('a live shift on a blocked account whose move fails is stopped and comes up on the open account, never a turn there', async () => {
  const e = await env();
  try {
    e.hq.store.setToggle('yoav/accounts', false);
    e.acct.setPinned('owner-account');
    const s = await shift(e, 'rotem', 'local');
    reject(e, s, Math.floor(e.clock.now() / 1000) + 24 * 3600);
    await until(() => e.acct.blocked(e.acct.get('owner-account')!), 'blocked');
    await quiet(e);
    // Every move fails, for good (a worktree check that keeps timing out): no park with no bound.
    e.hq.shifts.relaunch = async () => { throw new Error('worktree check timed out'); };
    const errs = turnErrors(e);
    e.hq.mailbox.tell({ msg_id: 'move-fails', from: 'yoav', to: 'rotem', priority: 'next', body: 'בוקר' });
    await until(() => sentTo(e, 'move-fails') === 1, 'delivered on the open account');
    const last = e.launcher.launches.at(-1)!;
    assert.equal(last.account, 'hive-owner', 'up again on the open account');
    assert.equal(last.resume, true, 'same session');
    assert.equal(e.hq.shifts.current('rotem')!.account, 'hive-owner');
    assert.ok(e.hq.store.db.prepare(`SELECT 1 FROM events WHERE type = 'account.switch_failed'`).get(), 'the failed move is in the log');
    await pastWindows(e);
    assert.equal(sentTo(e, 'move-fails'), 1, 'once');
    assert.equal(turnErrors(e), errs, 'no turn.error');
    assert.equal(failures(e), 0, 'no failure item');
  } finally { await e.cleanup(); }
});

/** Claude's answer to a turn it refused for quota (18/12: "You've hit your weekly limit · resets Dec 20, 1pm (Europe/Berlin)").
 *  It comes after the rejected rate_limit; the stop opens from that frame, not from these words. */
const refuse = (e: TestEnv, row: ShiftRow) => e.launcher.hosts.get(row.id)!.event({ kind: 'result', subtype: 'success', isError: true,
  text: "You've hit your weekly limit · resets Dec 20, 1pm (Europe/Berlin)", numTurns: 1, durationMs: 1000 } as EngineEvent);
const told = (e: TestEnv, like: string) => e.hq.store.db.prepare(`SELECT to_identity, urgency, body FROM messages WHERE id LIKE ? ORDER BY to_identity`)
  .all(like) as { to_identity: string; urgency: string; body: string }[];

test('a shift Claude refuses for quota mid-work: who depends on it hears, its wake goes again, and it goes on on an open account', async () => {
  for (const open of [false, true]) {
    const e = await env();
    try {
      const now = e.clock.now();
      // rotem, on a task eli opened in agent-company (lead ac-ceo), after a GO, with a wake of its own: 18/12 as it was.
      const task = Number(e.hq.store.db.prepare(`INSERT INTO tasks (title, project, state, identity, labels, created_at, updated_at, started_at)
        VALUES ('שינוי בפרוד', 'agent-company', 'running', 'rotem', '["opened-by:eli"]', ?, ?, ?)`).run(now, now, now).lastInsertRowid);
      e.acct.setPinned('owner-account');
      const s0 = await e.hq.shifts.request('rotem', { reason: 'manual', kind: 'work', taskId: task });
      await until(() => e.hq.shifts.get(s0.id)?.state === 'live', 'live');
      e.acct.setPinned(null);
      e.hq.store.db.prepare(`INSERT INTO inbox (kind, title, from_identity, state, created_at, resolved_at) VALUES ('go', 'להוציא שרת הודעות', 'rotem', 'resolved', ?, ?)`).run(now, now);
      const wake = e.hq.wakes.set('rotem', now, 'לשחרר את 0.3.363');
      // The other account: refused a while ago until tomorrow (all full), or open.
      const reopen = now + 18 * 3600_000;
      if (!open) e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = ? WHERE name = 'hive-owner'`).run(reopen);
      e.hq.wakes.sweep();
      await until(() => ['delivered', 'seen', 'handled'].includes(e.hq.mailbox.get(`wake-${wake.id}`)?.state ?? ''), `open ${open}: the wake reached it`);
      // Two words from the lead in the same turn: it answered one before Claude refused it (18/12: dana's, handled at 11:27:35).
      for (const id of ['lead-answered', 'lead-waiting']) e.hq.mailbox.tell({ msg_id: id, from: 'ac-ceo', to: 'rotem', priority: 'now', body: `שאלה ${id}` });
      await until(() => ['lead-answered', 'lead-waiting'].every((id) => e.hq.mailbox.get(id)?.delivered_at), `open ${open}: delivered`);
      e.hq.store.db.prepare(`UPDATE messages SET state = 'handled', handled_at = ? WHERE id = 'lead-answered'`).run(e.clock.now());
      const s = e.hq.shifts.get(s0.id)!;
      // Claude refuses the turn the wake started: the account's week ran out. Only the rejected rate_limit, no words and no
      // result: the run is stopped (a move) or hangs, and the rejection counts once HOLD_MS passed with nothing after it.
      reject(e, s, Math.floor(now / 1000) + 3 * 24 * 3600);
      await quiet(e);
      if (!e.hq.quotaStops.get('rotem')) {
        assert.equal(told(e, 'quota-stop-rotem-%').length, 0, `open ${open}: nobody hears before the turn did not go on`);
        e.clock.advance(HOLD_MS);
        e.hq.quotaStops.sweep();
      }
      await until(() => told(e, 'quota-stop-rotem-%').length >= 3, `open ${open}: who depends on it heard`);
      await quiet(e);
      const alerts = told(e, 'quota-stop-rotem-%');
      assert.deepEqual(alerts.map((m) => m.to_identity), ['ac-ceo', 'eli', 'yoav'], 'the opener, the lead, and the manager: there is a GO');
      for (const a of alerts) {
        assert.equal(a.urgency, 'urgent', 'a GO and a wake are at stake');
        assert.match(a.body, /אחרי GO/);
        assert.match(a.body, open ? /עוברת אליו/ : /אין חשבון פנוי/);
      }
      const w = e.hq.wakes.get(wake.id)!;
      if (open) {
        // The move to the open account stopped the run and carried what it had not handled into the resumed one: the wake
        // goes into a turn there, so it is not put back (it would come twice).
        await until(() => e.hq.shifts.current('rotem')?.account === 'hive-owner', 'moved');
        await until(() => ['delivered', 'seen', 'handled'].includes(e.hq.mailbox.get(`wake-${wake.id}`)?.state ?? ''), 'the wake went into the moved run');
        assert.equal(w.tries, 0, 'not put back');
      } else {
        // The wake was not taken: it goes again when the first account reopens, and the opener hears when.
        assert.equal(w.tries, 1, 'put back');
        assert.equal(w.fired_at, null, 'pending again');
        assert.equal(w.at, reopen, 'when the first account reopens');
        assert.equal(told(e, `wake-${wake.id}-quota-%`).map((m) => m.to_identity).join(), 'eli');
      }
      if (!open) {
        assert.match(e.hq.store.db.prepare(`SELECT body FROM inbox WHERE ref = 'accounts-all-full' AND state = 'open'`).pluck().get() as string,
          /נעצרו באמצע עבודה[\s\S]*רותם/, 'the owner\'s item names what stopped');
        // Nothing goes on until an account opens: a sweep sends nothing.
        e.hq.quotaStops.sweep();
        e.hq.wakes.sweep();
        assert.equal(e.hq.mailbox.get(`quota-stop-rotem-${e.hq.quotaStops.get('rotem')!.at}-resume`), undefined);
        e.clock.advance(reopen - e.clock.now() + 1000);
      }
      const at = e.hq.quotaStops.get('rotem')!.at;
      e.hq.quotaStops.sweep();
      e.hq.wakes.sweep();
      // It goes on, on the same session, on the open account, with the wake again.
      await until(() => e.hq.shifts.current('rotem')?.account === 'hive-owner' && e.hq.shifts.current('rotem')?.state === 'live', `open ${open}: on hive-owner`);
      if (!open) await until(() => sentTo(e, `wake-${wake.id}-1`) === 1, 'the wake again');
      const last = e.launcher.launches.at(-1)!;
      assert.equal(last.account, 'hive-owner');
      assert.equal(last.resume, true, 'same session');
      // Also when it moved by itself (open): the move does not say it stopped mid-work, or what to check before it goes on.
      await until(() => !e.hq.quotaStops.get('rotem'), `open ${open}: the stop is over`);
      const resume = e.hq.mailbox.get(`quota-stop-rotem-${at}-resume`);
      assert.ok(resume, `open ${open}: one message that it stopped mid-work`);
      assert.match(resume!.body, /לבדוק את המצב בפועל/, 'and what to check before it goes on');
      if (!open) {
        assert.match(resume!.body, new RegExp(`wake-${wake.id}`), 'the wake it did not handle is named');
        assert.match(resume!.body, /lead-waiting/, 'and the word it did not answer');
        assert.doesNotMatch(resume!.body, /lead-answered/, 'not the one it answered before the refusal');
      }
      assert.deepEqual(told(e, `quota-stop-rotem-${at}-back-%`).map((m) => m.to_identity), ['ac-ceo', 'eli', 'yoav'], 'who heard of the stop hears it goes on');
    } finally { await e.cleanup(); }
  }
});

test('the manager stopped on quota, or a message of the owner\'s went into a refused turn: the owner hears it at once (task 2603)', async () => {
  const e = await env();
  try {
    e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = ? WHERE name = 'hive-owner'`).run(e.clock.now() + 6 * 3600_000);
    e.acct.setPinned('owner-account');
    const y = await shift(e, 'yoav', 'local');
    e.hq.mailbox.tell({ msg_id: 'his-word', to: 'yoav', priority: 'next', body: 'מה המצב עם השרת?' });
    await until(() => ['delivered', 'seen', 'handled'].includes(e.hq.mailbox.get('his-word')?.state ?? ''), 'delivered');
    reject(e, y, Math.floor(e.clock.now() / 1000) + 3 * 24 * 3600);
    // A background subagent of an earlier turn finishes meanwhile: that is not this turn going on.
    e.launcher.hosts.get(y.id)!.event({ kind: 'tool_result', toolUseId: 'tu-0', isError: false, preview: 'done' } as EngineEvent);
    e.launcher.hosts.get(y.id)!.event({ kind: 'tool_use', toolUseId: 'tu-1', name: 'Read', input: {}, parentToolUseId: 'tu-0' } as EngineEvent);
    refuse(e, y);
    await until(() => told(e, 'quota-stop-yoav-%-owner').length === 1, 'the owner heard');
    const [m] = told(e, 'quota-stop-yoav-%-owner');
    assert.equal(m!.to_identity, 'owner');
    assert.equal(m!.urgency, 'urgent');
    assert.match(m!.body, /לא הגיע להודעה שלך/);
    assert.match(m!.body, /ממשיך לבד ב-/, 'with when it goes on');
    assert.deepEqual(told(e, 'quota-stop-yoav-%').map((x) => x.to_identity), ['owner'], 'nobody else: the manager has no manager, and his owner is not a mailbox');
  } finally { await e.cleanup(); }
});

test('what the refused turn held was answered before the stop ended: no message that opens one more turn', async () => {
  // `text`: in the turn after the move; `tells`: with tell; `one`: only one of the two; `sweep`: a short tell to each, and no turn worked yet.
  for (const how of ['text', 'tells', 'one', 'sweep'] as const) {
    const e = await env();
    try {
      e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = ? WHERE name = 'hive-owner'`).run(e.clock.now() + 18 * 3600_000);
      e.acct.setPinned('owner-account');
      const s = await shift(e, 'rotem', 'local');
      const host = e.launcher.hosts.get(s.id)!;
      for (const id of ['his-1', 'his-2']) {
        e.hq.mailbox.tell({ msg_id: id, to: 'rotem', priority: 'now', body: `שאלה ${id}` });
        await until(() => !!e.hq.mailbox.get(id)?.delivered_at, `${id} delivered`);
        host.deliveryState(id, 'started');
        await until(() => e.hq.mailbox.get(id)?.state === 'seen', `${id} seen`);
      }
      reject(e, s, Math.floor(e.clock.now() / 1000) + 3 * 24 * 3600);
      refuse(e, s);
      await until(() => !!e.hq.quotaStops.get('rotem'), 'stopped');
      const at = e.hq.quotaStops.get('rotem')!.at;
      e.clock.advance(60_000);
      if (how === 'text') {
        e.hq.mailbox.tell({ msg_id: `account-switch-${s.id}-1`, from: 'hq', to: 'rotem', priority: 'now', body: 'המשך מאיפה שעצרת.' });
        await until(() => !!e.hq.mailbox.get(`account-switch-${s.id}-1`)?.delivered_at, 'sent on');
        host.deliveryState(`account-switch-${s.id}-1`, 'started');
        await until(() => e.hq.mailbox.get(`account-switch-${s.id}-1`)?.state === 'seen', 'read');
        host.event({ kind: 'text', text: 'תשובה', messageId: 'msg_1' } as EngineEvent);
      } else for (const id of how === 'one' ? ['his-1'] : ['his-1', 'his-2']) e.hq.mailbox.tell({ msg_id: `a-${id}`, from: 'rotem', to: 'owner', ref: id, body: 'ממשיך' });
      if (how === 'sweep') {
        e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = NULL WHERE name = 'hive-owner'`).run();
        e.hq.quotaStops.sweep();
      } else host.event({ kind: 'result', subtype: 'success', isError: false, text: '', numTurns: 1, durationMs: 1000 } as EngineEvent);
      await until(() => !e.hq.quotaStops.get('rotem'), `${how}: the stop is over`);
      await quiet(e);
      const resume = e.hq.mailbox.get(`quota-stop-rotem-${at}-resume`);
      if (how === 'text' || how === 'tells') assert.equal(resume, undefined, `${how}: nothing left to say`);
      else {
        assert.match(resume!.body, /לבדוק את המצב בפועל/, `${how}: what was cut may be half done`);
        assert.doesNotMatch(resume!.body, /his-1/, 'not what it answered');
        if (how === 'one') assert.match(resume!.body, /his-2/, 'what still waits');
      }
    } finally { await e.cleanup(); }
  }
});

test('a turn works while its wake waits for an account (credit the owner added): the stop is over and the wake goes now', async () => {
  const e = await env();
  try {
    const reopen = e.clock.now() + 18 * 3600_000;
    e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = ? WHERE name = 'hive-owner'`).run(reopen);
    e.acct.setPinned('owner-account');
    const s = await shift(e, 'rotem', 'local');
    const wake = e.hq.wakes.set('rotem', e.clock.now(), 'לבדוק את הפריסה');
    e.hq.wakes.sweep();
    await until(() => !!e.hq.mailbox.get(`wake-${wake.id}`)?.delivered_at, 'the wake reached it');
    reject(e, s, Math.floor(e.clock.now() / 1000) + 3 * 24 * 3600);
    refuse(e, s);
    await until(() => e.hq.wakes.get(wake.id)?.tries === 1, 'requeued');
    assert.equal(e.hq.wakes.get(wake.id)!.at, reopen, 'it waits for the first account to reopen');
    assert.equal(e.hq.store.db.prepare(`SELECT COUNT(*) FROM quota_stops`).pluck().get(), 1, 'one stop: the words after the frame open nothing more');
    e.clock.advance(60_000);
    // The owner added credit: the next turn works on the same account.
    e.launcher.hosts.get(s.id)!.event({ kind: 'result', subtype: 'success', isError: false, text: 'בוצע', numTurns: 1, durationMs: 1000 } as EngineEvent);
    await until(() => !e.hq.quotaStops.get('rotem'), 'the stop is over');
    assert.equal(e.hq.wakes.get(wake.id)!.at, e.clock.now(), 'the wake goes now, not at the reopening');
  } finally { await e.cleanup(); }
});

test('turns Claude rejected that go on on overage credit are nothing, also a long one: no stop, no alert, no wake again', async () => {
  const e = await env();
  try {
    e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = ? WHERE name = 'hive-owner'`).run(e.clock.now() + 18 * 3600_000);
    e.acct.setPinned('owner-account');
    const s = await shift(e, 'rotem', 'local');
    const now = e.clock.now();
    const task = Number(e.hq.store.db.prepare(`INSERT INTO tasks (title, project, state, identity, labels, created_at, updated_at, started_at)
      VALUES ('שינוי בפרוד', 'agent-company', 'running', 'rotem', '["opened-by:eli"]', ?, ?, ?)`).run(now, now, now).lastInsertRowid);
    e.hq.store.db.prepare('UPDATE shifts SET task_id = ? WHERE id = ?').run(task, s.id);
    for (const reason of ['לבדוק את הפריסה', 'לשחרר את 0.3.363']) {
      const w = e.hq.wakes.set('rotem', e.clock.now(), reason);
      e.hq.wakes.sweep();
      await until(() => !!e.hq.mailbox.get(`wake-${w.id}`)?.delivered_at, `${reason}: reached it`);
      // Rejected twice in the turn, and the turn goes on and ends well.
      reject(e, s, Math.floor(e.clock.now() / 1000) + 3 * 24 * 3600);
      reject(e, s, Math.floor(e.clock.now() / 1000) + 3 * 24 * 3600);
      e.launcher.hosts.get(s.id)!.event({ kind: 'result', subtype: 'success', isError: false, text: 'בוצע', numTurns: 1, durationMs: 1000 } as EngineEvent);
      await quiet(e);
      assert.equal(e.hq.wakes.get(w.id)!.tries, 0, `${reason}: taken, not put back`);
      e.clock.advance(HOLD_MS + 60_000);
      e.hq.quotaStops.sweep();
    }
    // A long turn on credit (a build, a rollout): it runs a tool after the rejection, and its result is far off.
    reject(e, s, Math.floor(e.clock.now() / 1000) + 3 * 24 * 3600);
    e.launcher.hosts.get(s.id)!.event({ kind: 'tool_use', toolUseId: 'tu-1', name: 'Bash', input: { command: 'npm run build' } } as EngineEvent);
    await quiet(e);
    e.clock.advance(HOLD_MS * 5);
    e.hq.quotaStops.sweep();
    await quiet(e);
    assert.equal(e.hq.quotaStops.get('rotem'), undefined, 'no stop');
    assert.deepEqual(told(e, 'quota-stop-%'), [], 'nobody alerted');
    assert.deepEqual(told(e, 'wake-%-quota-%'), [], 'nobody told a wake was not taken');
  } finally { await e.cleanup(); }
});

const ROOT = join(import.meta.dirname, '..', '..', '..');
const FAKE_CLAUDE = join(ROOT, 'packages/adapter/test/fixtures/fake-claude.mjs');

/** A machine as hq-host and ci-host are: HOME with an empty ~/.claude login, and a `claude` on the PATH that stands in for
 *  the owner's CLI. It answers with the token it ran on; with none it falls to ~/.claude and fails as on 22/11. */
function machine(): { dir: string; home: string; bin: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), 'inv-claude-'));
  const home = join(dir, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), '{}');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh
if [ -n "\${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then echo "ran-on:$CLAUDE_CODE_OAUTH_TOKEN"; exit 0; fi
grep -q accessToken "$HOME/.claude/.credentials.json" 2>/dev/null && { echo "ran-on:~/.claude"; exit 0; }
echo "OAuth session expired and could not be refreshed" >&2; exit 1
`);
  chmodSync(join(bin, 'claude'), 0o755);
  return { dir, home, bin, env: { HOME: home, PATH: `${bin}:/usr/local/bin:/usr/bin:/bin:${dirname(process.execPath)}` } };
}

/**
 * The real shift-host (shift-host cli.ts) from the flags hq wrote for a shift, on the stand-in CLI, whose Bash drops
 * CLAUDE_CODE_* as the real one does, on a machine(). Returns what `cmd` printed in the shift's Bash.
 */
async function bashInShift(args: Record<string, unknown>, cmd: string): Promise<string> {
  const { dir, env } = machine();
  chmodSync(FAKE_CLAUDE, 0o755);
  const argsFile = join(dir, 'host-args.json');
  // Its own state dir and cwd: the fake launcher of this hq listens on the shift's socket path.
  writeFileSync(argsFile, JSON.stringify({ ...args, 'state-dir': join(dir, 'state'), cwd: dir }));
  const host = spawn(process.execPath, [join(ROOT, 'packages/shift-host/src/cli.ts'), '--args-file', argsFile,
    '--claude-bin', FAKE_CLAUDE, '--settings', join(dir, 'settings.json'), '--mcp-config', join(dir, 'mcp.json')],
  { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  host.stderr.on('data', (d) => { err += String(d); });
  try {
    const sock = join(dir, 'state', 'shifts', `${String(args.shift)}.sock`);
    await until(() => err.includes(' socket '), `shift-host up (${err})`);
    const c = createConnection(sock);
    const frames: HostToHq[] = [];
    const sp = new LineSplitter((l) => { const f = decodeHostFrame(l); if (f) frames.push(f); });
    c.on('data', (d) => sp.push(d));
    c.write(encodeFrame({ t: 'hello', v: 1, client: 'inv', logId: null, since: 0 }));
    await until(() => frames.some((f) => f.t === 'live'), 'live');
    c.write(encodeFrame({ t: 'send', id: 'c1', msgId: 'm-bash', text: `BASH ${cmd}`, priority: 'next' }));
    let text = '';
    await until(() => {
      const r = frames.find((f) => f.t === 'event' && f.ev.kind === 'result') as Extract<HostToHq, { t: 'event' }> | undefined;
      if (r) text = String((r.ev as { text?: string }).text ?? '');
      return !!r;
    }, 'the Bash turn ends');
    c.end();
    return text;
  } finally { host.kill('SIGTERM'); }
}

test('a claude a shift runs from its Bash, on any machine, runs on the shift\'s account token, never on ~/.claude', async () => {
  const e = await env();
  try {
    e.probes.set('sk-ant-oat01-owner-a', { sevenDayResetsAt: e.clock.now() + 2 * 24 * 3600_000, error: null });
    await e.acct.setToken('owner-account', 'sk-ant-oat01-owner-a');
    e.hq.store.db.prepare(`UPDATE accounts SET health = 'needs_token', token_sha = NULL WHERE name = 'hive-owner'`).run();
    const tokenOf = (s: LaunchSpec) => readFileSync(s.oauthTokenFile!, 'utf8').trim();

    // Here: the flags hq's launcher passes (TemplateLauncher writes hostArgs).
    const local = await shift(e, 'rotem', 'local');
    const here = e.launcher.launches.findLast((l) => l.shiftId === local.id)!;
    assert.equal(here.account, 'owner-account');
    const args = hostArgs(here, e.hq.cfg.stateDir);
    assert.match(await bashInShift(args, 'claude -p hi'), new RegExp(`EXIT:0\\nran-on:${tokenOf(here)}`));
    // A script the shift runs, in a shell of its own, the same.
    assert.match(await bashInShift(args, `sh -c 'claude -p hi'`), new RegExp(`EXIT:0\\nran-on:${tokenOf(here)}`));
    // The account's token changes (a new one in, setToken): the next call runs on it, with no new shift.
    e.probes.set('sk-ant-oat01-owner-b', { sevenDayResetsAt: e.clock.now() + 2 * 24 * 3600_000, error: null });
    await e.acct.setToken('owner-account', 'sk-ant-oat01-owner-b');
    assert.match(await bashInShift(args, 'claude -p hi'), /EXIT:0\nran-on:sk-ant-oat01-owner-b/);
    // An account that never had a token: the shift's own login (here an empty one, so the CLI itself says so).
    const none = await bashInShift({ ...args, 'oauth-token-file': undefined }, 'claude -p hi');
    assert.doesNotMatch(none, /ran-on/);
    assert.match(none, /OAuth session expired/);

    // On a node: the flags RemoteLauncher writes there, with the account's token file there.
    const there = mkdtempSync(join(tmpdir(), 'inv-node-'));
    const run: SshRun = (sshArgs, input) => new Promise((res, rej) => {
      const cmd = sshArgs.at(-1)!;
      if (cmd.includes('systemctl') || sshArgs.includes('-O')) return res('');
      const p = spawn('bash', ['-c', cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => { out += String(d); });
      p.on('close', (code) => (code === 0 ? res(out) : rej(new Error(`exit ${code}`))));
      // A command that reads no stdin may exit before the write: EPIPE under a loaded full suite (22/11), not a failure.
      p.stdin.on('error', () => {});
      p.stdin.end(input ?? '');
    });
    const node = new RemoteNode({ name: NODE, ssh: 'n2.test', projects: [], maxSlots: 1, maxLoad: 1, identityFile: null }, there, run);
    node.spawnMaster = () => spawn('sleep', ['60'], { stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      const remote = await shift(e, 'eli', NODE);
      const spec = e.launcher.launches.findLast((l) => l.shiftId === remote.id)!;
      await new RemoteLauncher(node, there).launch(spec);
      const written = JSON.parse(readFileSync(join(there, 'shifts', spec.shiftId, 'host-args.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(written['oauth-token-file'], join(there, 'accounts', 'owner-account', 'oauth-token'));
      assert.match(await bashInShift(written, 'claude -p hi'), /EXIT:0\nran-on:sk-ant-oat01-owner-b/);
    } finally { node.close(); }
  } finally { await e.cleanup(); }
});

test('a claude outside a shift runs on the account hq chooses, never on ~/.claude', async () => {
  const e = await env({ listen: true });
  try {
    e.probes.set('sk-ant-oat01-owner-c', { sevenDayResetsAt: e.clock.now() + 2 * 24 * 3600_000, error: null });
    await e.acct.setToken('owner-account', 'sk-ant-oat01-owner-c');
    e.hq.store.db.prepare(`UPDATE accounts SET health = 'needs_token', token_sha = NULL WHERE name = 'hive-owner'`).run();
    const m = machine();
    // hq's state dir as a unit outside a shift reads it: its port and its api-token.
    const st = join(m.dir, 'state');
    mkdirSync(st);
    writeFileSync(join(st, 'hq.config.json'), JSON.stringify({ port: e.hq.port }));
    copyFileSync(join(e.cfg.stateDir, 'api-token'), join(st, 'api-token'));
    // `company-claude` (install.sh): a link to bin/claude.
    const link = join(m.dir, 'company-claude');
    symlinkSync(join(ROOT, 'packages/adapter/bin/claude'), link);
    // Not spawnSync: hq answers on this process's loop.
    const run = (envOver: NodeJS.ProcessEnv) => new Promise<{ status: number | null; stdout: string; stderr: string }>((res) => {
      const p = spawn(link, ['-p', 'hi'], { env: { ...m.env, ...envOver }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      p.stdout.on('data', (d) => { stdout += String(d); });
      p.stderr.on('data', (d) => { stderr += String(d); });
      p.on('close', (status) => res({ status, stdout, stderr }));
    });
    const ok = await run({ COMPANY_STATE_DIR: st });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), 'ran-on:sk-ant-oat01-owner-c');
    // No hq on the machine (ci-host): an error, not ~/.claude.
    const none = await run({ COMPANY_STATE_DIR: join(m.dir, 'nothing') });
    assert.notEqual(none.status, 0);
    assert.doesNotMatch(none.stdout, /ran-on/);
    // No account with a token: hq says so, and nothing runs.
    e.hq.store.db.prepare(`UPDATE accounts SET health = 'needs_token', token_sha = NULL`).run();
    const empty = await run({ COMPANY_STATE_DIR: st });
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /hq chose no account/);
  } finally { await e.cleanup(); }
});

test('an installation with no tokens: a claude in a shift\'s Bash, and one outside a shift, run on the login', async () => {
  const e = await env({ listen: true });
  try {
    e.hq.store.db.prepare(`UPDATE accounts SET token_path = NULL, token_sha = NULL`).run();
    e.acct.setPinned('owner-account');
    const { env: m, dir } = machine();
    // The login the CLI finds: its config dir, and that no token came along.
    writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\necho "login:${CLAUDE_CONFIG_DIR:-default} token:${CLAUDE_CODE_OAUTH_TOKEN:-none}"\n');
    const st = join(dir, 'state');
    mkdirSync(st);
    writeFileSync(join(st, 'hq.config.json'), JSON.stringify({ port: e.hq.port }));
    copyFileSync(join(e.cfg.stateDir, 'api-token'), join(st, 'api-token'));
    const run = (envOver: NodeJS.ProcessEnv) => new Promise<string>((res) => {
      const p = spawn(join(ROOT, 'packages/adapter/bin/claude'), ['-p', 'hi'], { env: { ...m, ...envOver }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => { out += String(d); });
      p.stderr.on('data', (d) => { out += String(d); });
      p.on('close', () => res(out.trim()));
    });
    assert.equal(await run({ COMPANY_STATE_DIR: st }), 'login:default token:none', 'the main account: ~/.claude');
    e.acct.setPinned('hive-owner');
    assert.equal(await run({ COMPANY_STATE_DIR: st }), `login:${e.acct.get('hive-owner')!.config_dir} token:none`, 'a managed one: its config dir');
    // In a shift, with no hq to ask: the login of the shift itself (buildEnv).
    const { buildEnv } = await import('../../adapter/src/spec.ts');
    const spec = { identity: 'a', shift: 'a-1', sessionId: 'S', resume: false, cwd: '/', settingsFile: '', stateRoot: join(dir, 'none') };
    assert.equal(await run(buildEnv(spec, m)), 'login:default token:none');
    assert.equal(await run(buildEnv({ ...spec, configDir: '/cfg/x' }, m)), 'login:/cfg/x token:none');
    assert.equal(buildEnv({ ...spec, oauthToken: 't', oauthTokenFile: '/t' }, { ...m, COMPANY_ACCOUNT_LOGIN: 'default' }).COMPANY_ACCOUNT_LOGIN, undefined, 'an account with a token: never the login');
  } finally { await e.cleanup(); }
});

test('no tokens, and a shift on a node\'s own login: a pin does not restart it in a loop, and its quota opens no stop here', async () => {
  const e = await env();
  try {
    e.hq.store.db.prepare(`UPDATE accounts SET token_path = NULL, token_sha = NULL`).run();
    const s = await shift(e, 'eli', NODE);
    assert.equal(s.account, `node:${NODE}`);
    const launches = e.launcher.launches.length;
    e.acct.setPinned('hive-owner');
    e.launcher.hosts.get(s.id)!.push({ t: 'lifecycle', ts: new Date(e.clock.now()).toISOString(), state: 'idle' } as never);
    await quiet(e);
    assert.equal(e.launcher.launches.length, launches, 'it stays where it is');
    assert.equal(told(e, 'account-switch-%').length, 0);
    reject(e, s, Math.floor(e.clock.now() / 1000) + 3600);
    await quiet(e);
    e.clock.advance(HOLD_MS);
    e.hq.quotaStops.sweep();
    assert.equal(e.hq.quotaStops.get('eli'), undefined, 'an account open here opens nothing there');
  } finally { await e.cleanup(); }
});

test('the wrapper runs the CLI in COMPANY_CLAUDE_BIN before a claude on the PATH, and fails when it cannot run (task 3218)', () => {
  // hq-host: /usr/bin/claude (the owner's npm-global) is on the PATH, and a process that set COMPANY_CLAUDE_BIN (small-apps
  // computer_friend) ran on it. The machine's PATH claude here stands for that one.
  const m = machine();
  const pinned = join(m.dir, 'pinned-claude');
  writeFileSync(pinned, '#!/bin/sh\necho "pinned-on:$CLAUDE_CODE_OAUTH_TOKEN"\n');
  chmodSync(pinned, 0o755);
  const wrapper = join(ROOT, 'packages/adapter/bin/claude');
  const run = (over: NodeJS.ProcessEnv) => spawnSync(wrapper, ['-p', 'hi'],
    { env: { ...m.env, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-given', ...over }, encoding: 'utf8' });
  const set = run({ COMPANY_CLAUDE_BIN: pinned });
  assert.equal(set.status, 0, set.stderr);
  assert.equal(set.stdout.trim(), 'pinned-on:sk-ant-oat01-given');
  // Not set: the next claude on the PATH, as before.
  assert.equal(run({}).stdout.trim(), 'ran-on:sk-ant-oat01-given');
  // Set to what cannot run (missing, a directory, not executable, this wrapper): an error, not the PATH's claude.
  const plain = join(m.dir, 'plain');
  writeFileSync(plain, '#!/bin/sh\necho no\n');
  for (const bad of [join(m.dir, 'missing'), m.dir, plain, wrapper]) {
    const r = run({ COMPANY_CLAUDE_BIN: bad });
    assert.equal(r.status, 127, `${bad}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /ran-on/);
    assert.match(r.stderr, /COMPANY_CLAUDE_BIN/);
  }
});

test('a session that goes on on another account is not stopped by the CLI\'s account check, in a shift and through the wrapper (task 3708)', async () => {
  // Since 2.1.341 `claude -p --resume` may stop when the session is another account's. hq moves a shift between accounts on
  // the same session (rule 4), and the CLI drops CLAUDE_CODE_* from its Bash, so both places set the variable themselves.
  const m = machine();
  const cli = join(m.dir, 'cli');
  writeFileSync(cli, `#!/bin/sh
case " $* " in *" --resume "*) [ "\${CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG:-}" = 1 ] || { echo "This session belongs to another account" >&2; exit 1; };; esac
echo "ran-on:$CLAUDE_CODE_OAUTH_TOKEN"
`);
  chmodSync(cli, 0o755);
  const args = ['-p', '--resume', 's-1', 'hi'];
  const spec = { identity: 'eli', shift: 'eli-1', sessionId: 's-1', resume: true, cwd: m.dir, settingsFile: '', stateRoot: m.dir, oauthToken: 'sk-ant-oat01-second' };
  // The shift's own CLI. A parent's value is dropped with the rest of its CLAUDE_CODE_*, and ours is set after it.
  const own = spawnSync(cli, args, { env: buildEnv(spec, { ...m.env, CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '0' }), encoding: 'utf8' });
  assert.equal(own.status, 0, own.stderr);
  assert.equal(own.stdout.trim(), 'ran-on:sk-ant-oat01-second');
  // A `claude -p --resume` from its Bash: the environment has no CLAUDE_CODE_*, the wrapper sets it. The same with a token given.
  const tok = join(m.dir, 'tok');
  writeFileSync(tok, 'sk-ant-oat01-file\n');
  const wrapper = join(ROOT, 'packages/adapter/bin/claude');
  for (const [over, want] of [[{ COMPANY_OAUTH_TOKEN_FILE: tok }, 'sk-ant-oat01-file'], [{ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-given' }, 'sk-ant-oat01-given']] as const) {
    const r = spawnSync(wrapper, args, { env: { ...m.env, COMPANY_CLAUDE_BIN: cli, ...over }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `ran-on:${want}`);
  }
});

test('nothing in the engine runs the claude CLI by name, so every run is on an account (bin/claude, or a token passed)', () => {
  // A new caller here goes through bin/claude, or passes the account's token itself (accounts.ts, engine.ts usage): a
  // `claude -p` by name from a unit or a script outside a shift would sign in with ~/.claude. In a shift, bin/claude is
  // first on the PATH, so a caller in any repo is caught at run time. Read line by line, comments left out. Not caught:
  // the name in a variable first (`const bin = 'claude'; spawn(bin)`, onboarding.ts reads ~/.claude's status that way).
  const allowed: Record<string, string> = {
    // The instructions to a Codex task worker: its `claude -p` runs in its shift, through bin/claude on its PATH.
    'packages/adapter/src/codex-process.ts': 'a Codex shift',
  };
  const files = execFileSync('git', ['ls-files', ':(glob)packages/*/src/**', 'scripts', 'deploy', 'packages/shift-host/systemd'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter((f) => f && !/\.(md|arb|json)$|\.test\.[mc]?[jt]s$/.test(f) && !(f in allowed));
  assert.ok(files.some((f) => f.startsWith('packages/hq/src/')), 'the engine\'s code is read');
  const byName = [
    /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync)\(\s*['"`]claude['"`]/,
    /(^|[\s;&|(`'"=/])claude\b[^\n]*\s(-p|--print)\b/,
  ];
  // The pinned binary by its path, written whole or joined, current or a version, skips bin/claude even in a shift, and
  // signs in with ~/.claude (15/12: the small-apps bench on ci-host, and scripts/memory-keywords.mjs).
  const byPath = [
    /claude\/(current|\d+\.\d+\.\d+)\/claude\b/,
    /['"`](current|\d+\.\d+\.\d+)['"`]\s*,\s*['"`]claude['"`]/,
    /PINNED_VERSION\s*,\s*['"`]claude['"`]/,
  ];
  const pathAllowed: Record<string, string> = {
    // resolveClaudeBin: the launcher, login and the canary reach the binary only through it, with a token (or the canary's exception).
    'packages/adapter/src/binary.ts': 'the resolver',
    // `--version` only, for the doctor's report: no model call, no account.
    'scripts/company-doctor.mjs': '--version',
  };
  const hits = files.flatMap((f) => readFileSync(join(ROOT, f), 'utf8').split('\n')
    .map((line, i) => ({ line, at: `${f}:${i + 1}` }))
    .filter(({ line }) => !/^\s*(\/\/|\/\*|\*|#)/.test(line)
      && (byName.some((r) => r.test(line)) || (!(f in pathAllowed) && byPath.some((r) => r.test(line)))))
    .map(({ at }) => at));
  assert.deepEqual(hits, [], 'runs claude by name, outside an account');
});

test('the accounts key opens choose and refused only, and every other route turns it away', async () => {
  const e = await env({ listen: true });
  try {
    const key = readFileSync(join(e.cfg.stateDir, 'accounts-key'), 'utf8').trim();
    assert.notEqual(key, readFileSync(join(e.cfg.stateDir, 'api-token'), 'utf8').trim(), 'its own key, not api-token');
    const call = (method: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${e.hq.port}${path}`, {
      method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const chose = await call('POST', '/api/accounts/choose');
    assert.equal(chose.status, 200);
    const { name } = await chose.json() as { name: string };
    assert.equal((await call('POST', `/api/accounts/${name}/refused`, { why: 'rate_limit' })).status, 200);
    // One of every kind: the accounts themselves, a token in, the owner's home and conversations, messages, tasks, devices,
    // uploads and artifacts (raw routes, before the JSON table), dictation, onboarding.
    for (const [m, p] of [['GET', '/api/accounts'], ['PUT', `/api/accounts/${name}/token`], ['PUT', '/api/accounts/pinned'],
      ['POST', `/api/accounts/${name}/verify`], ['POST', `/api/accounts/${name}/login`], ['POST', '/api/accounts/refresh'],
      ['GET', `/api/accounts/choose`], ['GET', '/api/home'], ['GET', '/api/conversations'], ['POST', '/api/messages'], ['GET', '/api/tasks'],
      ['GET', '/api/devices'], ['POST', '/api/devices/pair'], ['POST', '/api/uploads'], ['GET', '/api/artifacts/a-1/thumb'],
      ['POST', '/api/dictate/transcribe'], ['GET', '/api/nothing-here']] as const) {
      assert.equal((await call(m, p, m === 'GET' ? undefined : {})).status, 403, `${m} ${p}`);
    }
    // The live stream too: an upgrade with the key is refused.
    const ws = await new Promise<string>((res) => {
      const s = createConnection(e.hq.port!, '127.0.0.1', () => s.write(`GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
        + `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer ${key}\r\n\r\n`));
      let got = ''; s.on('data', (d) => { got += String(d); s.end(); }); s.on('close', () => res(got)); s.on('error', () => res(got));
    });
    assert.match(ws, /^HTTP\/1\.1 403/);
    // A service holds only this key (COMPANY_HQ_KEY_FILE), no api-token: the wrapper chooses and reports with it.
    type Svc = NodeJS.ProcessEnv;
    const { chooseAccount, reportRefused } = await import(join(ROOT, 'packages/adapter/bin/account-token-file.mjs')) as {
      chooseAccount(env: Svc): Promise<{ name: string; token_file: string }>;
      reportRefused(name: string, why: string, until: number | undefined, env: Svc): Promise<{ account: string }>;
    };
    const st = mkdtempSync(join(tmpdir(), 'svc-state-'));
    writeFileSync(join(st, 'hq.config.json'), JSON.stringify({ port: e.hq.port }));
    const keyFile = join(st, 'svc-key');
    writeFileSync(keyFile, key + '\n');
    const svc = { COMPANY_STATE_DIR: st, COMPANY_HQ_KEY_FILE: keyFile };
    const c = await chooseAccount(svc);
    assert.equal(c.token_file, e.acct.get(c.name)!.token_path);
    assert.equal((await reportRefused(c.name, 'rate_limit', undefined, svc)).account, c.name);
    await assert.rejects(chooseAccount({ COMPANY_STATE_DIR: st }), /no hq on this machine/, 'no key, no api-token: an error');
  } finally { await e.cleanup(); }
});

test('a run outside a shift that Claude refused makes the next choose skip its account', async () => {
  const e = await env({ listen: true });
  try {
    (e.hq.mailbox as unknown as { deliver: () => Promise<void> }).deliver = async () => {};
    const key = readFileSync(join(e.cfg.stateDir, 'accounts-key'), 'utf8').trim();
    const call = async (path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${e.hq.port}${path}`, { method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, b: await r.json() as Record<string, unknown> };
    };
    const first = (await call('/api/accounts/choose')).b.name as string;
    const other = first === 'owner-account' ? 'hive-owner' : 'owner-account';
    const tok = (n: string) => readFileSync(e.acct.get(n)!.token_path!, 'utf8').trim();
    const runs = (n: string, p: TokenProbe) => e.probes.set(tok(n), p);
    const next = () => e.clock.advance(5 * MIN);
    const week = 7 * 24 * 3600_000;
    // rate_limit, and a run on the token is rejected too: blocked until the reset it names, as a shift's rejection.
    runs(first, { sevenDayResetsAt: e.clock.now() + 3 * 24 * 3600_000, error: null, status: 'rejected' });
    const reset = e.clock.now() + 2 * 3600_000;
    const r = await call(`/api/accounts/${first}/refused`, { why: 'rate_limit', until: Math.floor(reset / 1000) });
    assert.equal(r.status, 200);
    assert.equal(r.b.blocked_until, reset);
    assert.ok(e.hq.store.db.prepare(`SELECT 1 FROM events WHERE type = 'account.exhausted'`).get(), 'account.exhausted');
    assert.equal((await call('/api/accounts/choose')).b.name, other);
    // An `until` in the past is no reset: an hour, not the probe's weekly reset (a five-hour window refused). A year: a week.
    next(); e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = NULL`).run();
    assert.equal((await call(`/api/accounts/${first}/refused`, { why: 'rate_limit', until: 1 })).b.blocked_until, e.clock.now() + 3600_000);
    next(); e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = NULL`).run();
    await call(`/api/accounts/${first}/refused`, { why: 'rate_limit', until: e.clock.now() + 365 * 24 * 3600_000 });
    assert.equal(e.acct.get(first)!.blocked_until, e.clock.now() + week);
    e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = NULL`).run();
    // A report the token's run does not confirm changes nothing: a rate_limit the run passes, a 401 on a token that runs,
    // and failures that are not its login (an overloaded API, a quota text with a 401 in its numbers, no answer).
    for (const [why, p] of [['rate_limit', { sevenDayResetsAt: e.clock.now() + 3600_000, error: null, status: 'allowed' }],
      ['auth', { sevenDayResetsAt: e.clock.now() + 3600_000, error: null }],
      ['auth', { sevenDayResetsAt: null, error: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"},"request_id":"req_0114014019"}' }],
      ['auth', { sevenDayResetsAt: null, error: 'Claude AI usage limit reached|1765401600' }],
      ['auth', { sevenDayResetsAt: null, error: 'אין תשובה' }]] as const) {
      next();
      runs(first, p);
      const b = (await call(`/api/accounts/${first}/refused`, { why })).b;
      assert.equal(b.checked, true, `${why} ${p.error}: checked`);
      assert.equal(b.health, 'ok', `${why} ${p.error}: unchanged`);
      assert.equal((await call('/api/accounts/choose')).b.name, first, `${why} ${p.error}: still chosen`);
    }
    // A loop of reports is one run on the token per account per five minutes.
    assert.equal((await call(`/api/accounts/${first}/refused`, { why: 'auth' })).b.checked, false);
    // auth, and the run fails on its login too: needs_token without its sha, the next choose skips it, and its owner hears.
    next();
    runs(first, { sevenDayResetsAt: null, error: 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}' });
    assert.equal((await call(`/api/accounts/${first}/refused`, { why: 'auth' })).b.health, 'needs_token');
    assert.equal(e.acct.get(first)!.token_sha, null);
    assert.equal((await call('/api/accounts/choose')).b.name, other);
    // The owner of accounts (tamar in the charter; this test's company has none, so its manager).
    assert.ok(e.hq.store.db.prepare(`SELECT 1 FROM messages WHERE to_identity = ? AND id LIKE 'account-token-refused-${first}-%'`).get(e.cfg.managerId), 'its owner hears');
    // Bad input: no such account, no such reason.
    assert.equal((await call('/api/accounts/nobody/refused', { why: 'auth' })).status, 404);
    assert.equal((await call(`/api/accounts/${other}/refused`, { why: 'tired' })).status, 400);
  } finally { await e.cleanup(); }
});

test('a run outside a shift skips the accounts it was just refused on, in that choice only, and gets one back when none other is open', async () => {
  const e = await env({ listen: true });
  try {
    const key = readFileSync(join(e.cfg.stateDir, 'accounts-key'), 'utf8').trim();
    const choose = async (body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${e.hq.port}/api/accounts/choose`, { method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, name: (await r.json() as { name?: string }).name };
    };
    const first = (await choose()).name!;
    const other = first === 'owner-account' ? 'hive-owner' : 'owner-account';
    const state = () => e.hq.store.db.prepare(`SELECT name, health, blocked_until, token_sha FROM accounts ORDER BY name`).all();
    const before = state();
    // Skipped: the other account, and nothing about the skipped one changes; the next choice without skip gets it again.
    assert.deepEqual(await choose({ skip: [first] }), { status: 200, name: other });
    assert.deepEqual(state(), before, 'a skip changes no account');
    assert.equal((await choose()).name, first);
    // A pin does not bring the skipped account back, with the automation off too.
    e.acct.setPinned(first);
    assert.equal((await choose({ skip: [first] })).name, other);
    e.hq.store.setMeta('work.settings', JSON.stringify({ parallel: e.cfg.capacity.maxSlots, autoAccounts: false }));
    assert.equal((await choose({ skip: [first] })).name, other, 'the automation off');
    e.acct.setPinned(null);
    // No other open account (the other blocked, or skipped too): the skipped one comes back, not a 503.
    e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = ? WHERE name = ?`).run(e.clock.now() + 3600_000, other);
    assert.deepEqual(await choose({ skip: [first] }), { status: 200, name: first });
    e.hq.store.db.prepare(`UPDATE accounts SET blocked_until = NULL`).run();
    const both = await choose({ skip: [first, other] });
    assert.equal(both.status, 200);
    assert.ok([first, other].includes(both.name!), 'every open account skipped: one of them');
    assert.equal((await choose({ skip: ['nobody'] })).status, 200, 'a name hq does not know is ignored');
    assert.equal((await choose({ skip: first })).status, 400, 'skip is a list');
    // The one left drifts as choose reads it: the skipped account, not a 503.
    writeFileSync(e.acct.get(other)!.token_path!, 'sk-ant-oat01-not-what-hq-wrote');
    assert.deepEqual(await choose({ skip: [first] }), { status: 200, name: first }, 'drift on the other: the skipped one');
    // The wrapper passes it.
    const { chooseAccount } = await import(join(ROOT, 'packages/adapter/bin/account-token-file.mjs')) as {
      chooseAccount(env: NodeJS.ProcessEnv, o?: { skip?: string[] }): Promise<{ name: string }> };
    const st = mkdtempSync(join(tmpdir(), 'svc-state-'));
    writeFileSync(join(st, 'hq.config.json'), JSON.stringify({ port: e.hq.port }));
    writeFileSync(join(st, 'svc-key'), key + '\n');
    const svc = { COMPANY_STATE_DIR: st, COMPANY_HQ_KEY_FILE: join(st, 'svc-key') };
    assert.equal((await chooseAccount(svc, { skip: [first] })).name, first, 'the other is gone: the skipped one');
    e.probes.set('sk-ant-oat01-other-back', { sevenDayResetsAt: e.clock.now() + 2 * 24 * 3600_000, error: null });
    await e.acct.setToken(other, 'sk-ant-oat01-other-back');
    assert.equal((await chooseAccount(svc, { skip: [first] })).name, other);
  } finally { await e.cleanup(); }
});

/** A login as `claude auth login` leaves it, and as the CLI leaves it once its refresh is refused (invalid_grant). */
function writeLogin(dir: string, expiresAt: number, state: 'alive' | 'empty' = 'alive') {
  const t = state === 'alive' ? 'sk-ant-test-login' : '';
  writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: t, refreshToken: t,
    expiresAt: state === 'alive' ? expiresAt : 0, refreshTokenExpiresAt: expiresAt } }));
}

test('a login that is about to expire is told once ahead, and one that fell is told at once, once per fall', async () => {
  const DAY = 24 * 3600_000;
  for (const name of ['owner-account', 'hive-owner']) {
    const e = await env();
    try {
      (e.hq.mailbox as unknown as { deliver: () => Promise<void> }).deliver = async () => {};
      const dir = name === 'owner-account' ? e.claudeHome : e.acct.get('hive-owner')!.config_dir!;
      const label = e.acct.get(name)!.label;
      // The owner of accounts (tamar in the charter; this test's company has none, so its manager).
      const said = (what: string) => e.hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = ? AND id LIKE ?`)
        .all(e.cfg.managerId, `account-login-${what}-${name}-%`) as { body: string }[];
      const sweep = async () => { await e.acct.refresh(); await e.hq.store.idle(); };
      const restart = () => e.acct.sync();
      await sweep();
      assert.equal(said('down').length, 0, `${name}: no login there yet is not a fall`);

      const end = e.clock.now() + 30 * DAY;
      writeLogin(dir, end);
      await sweep();
      assert.equal(said('expiry').length, 0, `${name}: a month ahead, nothing`);
      e.clock.advance(26 * DAY);
      for (let i = 0; i < 3; i++) { await sweep(); restart(); }
      // The CLI refreshed it: the same login, its expiry a second off.
      writeLogin(dir, end + 1000);
      await sweep();
      assert.equal(said('expiry').length, 1, `${name}: one reminder`);
      assert.match(said('expiry')[0]!.body, new RegExp(label));

      // It expires, and the CLI empties it only an hour later: one fall. The automation off too.
      e.hq.store.setToggle('yoav/accounts', false);
      e.clock.advance(4 * DAY + MIN);
      e.acct.watchFull();
      assert.equal(said('down').length, 1, `${name}: told as it expires`);
      e.noLogin.add(name);
      writeLogin(dir, end + 1000, 'empty');
      e.hq.store.setToggle('yoav/accounts', true);
      for (let i = 0; i < 3; i++) { e.clock.advance(SWEEP_MS); await sweep(); restart(); }
      assert.equal(said('down').length, 1, `${name}: once per fall`);
      assert.match(said('down')[0]!.body, new RegExp(`${label}.*פגה.*מה נפגע`));

      // A new login: the account's note is gone, and its own reminder and fall are told again.
      e.noLogin.delete(name);
      const next = e.clock.now() + 30 * DAY;
      writeLogin(dir, next);
      await sweep();
      assert.equal(e.acct.get(name)!.health, 'ok');
      assert.equal(e.acct.get(name)!.note, null);
      e.clock.advance(26 * DAY);
      await sweep();
      assert.equal(said('expiry').length, 2, `${name}: the new login's own reminder`);
      // Emptied before its end (revoked).
      writeLogin(dir, next, 'empty');
      await sweep();
      await sweep();
      assert.equal(said('down').length, 2, `${name}: the second fall`);
      assert.match(said('down')[1]!.body, /התרוקנה/);
      assert.ok(!said('down').concat(said('expiry')).some((m) => m.body.includes('sk-ant')), 'no token in a message');
    } finally { await e.cleanup(); }
  }
});

test('a managed account whose login is gone keeps taking shifts on its token, and an old percentage never holds it', async () => {
  const e = await env();
  try {
    const DAY = 24 * 3600_000;
    const hive = () => e.acct.get('hive-owner')!;
    await e.acct.verify('hive-owner');
    // Its week ran out by the last read there was (18/12), and then its login fell.
    fullWeek(e, 'hive-owner');
    e.usage.set('owner-account', { fiveHour: 10, sevenDay: 86 });
    await e.acct.refresh();
    e.noLogin.add('hive-owner');
    writeLogin(hive().config_dir!, e.clock.now(), 'empty');
    // get_usage on an emptied login answers with no numbers.
    e.usage.set('hive-owner', { fiveHour: null, sevenDay: null });
    await e.acct.verify('hive-owner');
    await e.acct.refresh();
    assert.equal(hive().health, 'needs_login');
    assert.ok(e.acct.usable(hive()), 'its token runs');
    assert.ok(e.acct.full(hive()), 'still full until its reset');
    assert.equal(e.acct.pick()!.name, 'owner-account');
    // Its week resets, with nobody to read it: the 100% is not known any more, and it is the one with room.
    e.clock.advance(3 * DAY + MIN);
    await e.acct.refresh();
    assert.equal(hive().seven_day_pct, null);
    assert.ok(!e.acct.full(hive()));
    assert.equal(e.acct.pick()!.name, 'hive-owner');
    // A new token names the new week's reset: last week's 100% does not come back with it.
    const newWeek = e.clock.now() - MIN + 7 * DAY;
    e.probes.set('sk-ant-oat01-hive-new-week', { sevenDayResetsAt: newWeek, error: null, status: 'allowed' });
    await e.acct.setToken('hive-owner', 'sk-ant-oat01-hive-new-week');
    assert.equal(hive().seven_day_resets_at, newWeek);
    assert.equal(hive().seven_day_pct, null);
    assert.equal(e.acct.pick()!.name, 'hive-owner');
    const s = await shift(e, 'rotem', 'local');
    assert.equal(s.account, 'hive-owner');

    // The shift's own frames are its numbers now, and a sweep that reads nothing leaves them.
    const host = e.launcher.hosts.get(s.id)!;
    const reset = Math.floor((e.clock.now() + 2 * DAY) / 1000);
    host.event({ kind: 'rate_limit', status: 'allowed_warning', rateLimitType: 'seven_day', resetsAt: reset, sevenDay: 0.8 } as EngineEvent);
    await until(() => hive().seven_day_pct === 80, 'the frame counts');
    assert.equal(hive().seven_day_resets_at, reset * 1000);
    await e.acct.refresh();
    assert.equal(hive().seven_day_pct, 80);
    // A five-hour percentage with no reset known does not live on frames that do not give it.
    e.hq.store.db.prepare(`UPDATE accounts SET five_hour_pct = 100, five_hour_resets_at = NULL WHERE name = 'hive-owner'`).run();
    host.event({ kind: 'rate_limit', status: 'allowed_warning', rateLimitType: 'seven_day', resetsAt: reset, sevenDay: 0.81 } as EngineEvent);
    await until(() => hive().seven_day_pct === 81, 'the next frame');
    assert.equal(hive().five_hour_pct, null);

    // A real rejection still blocks it, until its reset only.
    e.hq.store.setToggle('yoav/accounts', false);
    reject(e, e.hq.shifts.get(s.id)!, reset);
    await until(() => e.acct.blocked(hive()), 'blocked');
    await e.acct.refresh();
    assert.ok(e.acct.blocked(hive()), 'a sweep with nothing read does not open it');
    assert.equal(e.acct.pick()!.name, 'owner-account');
    e.clock.advance(2 * DAY + MIN);
    assert.ok(!e.acct.full(hive()));

    // What blocks as before, the login gone or not: another account's login, a payment, no token, never connected.
    const as = async (sql: string) => {
      e.hq.store.db.prepare(`UPDATE accounts SET ${sql} WHERE name = 'hive-owner'`).run();
      await e.acct.verify('hive-owner');
      return e.acct.usable(hive());
    };
    for (const h of ['wrong_account', 'disabled', 'needs_token']) {
      assert.equal(await as(`health = '${h}'`), false, h);
      assert.equal(hive().health, h, `${h} stays`);
    }
    assert.equal(await as(`health = 'needs_login', email = 'someone-else@example.com'`), false, 'the last login read was another account');
    assert.equal(await as(`health = 'needs_login', email = NULL`), false, 'never verified');
    assert.equal(await as(`email = 'hive-owner@example.com'`), true);
    assert.equal(await as(`token_sha = NULL`), false, 'no token');
  } finally { await e.cleanup(); }
});

test('a blocked account whose quota reads free opens only when a run on its token is allowed', async () => {
  const e = await env();
  try {
    const DAY = 24 * 3600_000;
    const name = 'owner-account';
    const row = () => e.acct.get(name)!;
    const token = readFileSync(row().token_path!, 'utf8').trim();
    const until2 = e.clock.now() + 2 * DAY;
    const block = () => e.hq.store.db.prepare('UPDATE accounts SET blocked_until = ? WHERE name = ?').run(until2, name);
    const deps = (e.acct as unknown as { deps: { probe: (t: string) => Promise<TokenProbe>; usage: (a: { name: string }) => Promise<UsageReply> } }).deps;
    const runs: string[] = [];
    let answer: () => Promise<TokenProbe> = async () => ({ sevenDayResetsAt: until2, error: null, status: 'allowed' });
    deps.probe = async (t) => { runs.push(t); return answer(); };
    const sweep = async () => { runs.length = 0; await e.acct.refresh(); };

    // Not blocked: a sweep runs nothing.
    await sweep();
    assert.equal(runs.length, 0, 'an open account is not probed');

    // Free by the meter, and the run is refused, fails, says nothing or does not come back: it stays, one run a sweep.
    block();
    for (const [what, a] of [
      ['rejected', async () => ({ sevenDayResetsAt: until2, error: null, status: 'rejected' })],
      ['an error', async () => ({ sevenDayResetsAt: until2, error: 'overloaded', status: 'allowed' })],
      ['no status', async () => ({ sevenDayResetsAt: until2, error: null })],
      ['no answer', async () => { throw new Error('spawn failed'); }],
    ] as [string, () => Promise<TokenProbe>][]) {
      answer = a;
      await sweep();
      assert.equal(row().blocked_until, until2, `${what}: still blocked`);
      assert.deepEqual(runs, [token], `${what}: one run, on its own token`);
    }

    // A full window: blocked, and no run. Also the week of one model, which the probe's model would not see.
    answer = async () => ({ sevenDayResetsAt: until2, error: null, status: 'allowed' });
    const reset = new Date(until2).toISOString();
    for (const u of [{ fiveHour: 10, sevenDay: 100, resetsAt: { sevenDay: reset } }, { fiveHour: 100, sevenDay: 20, resetsAt: { fiveHour: reset } },
      { fiveHour: 10, sevenDay: 20, raw: { rate_limits: { seven_day_opus: null, seven_day_sonnet: null,
        limits: [{ kind: 'weekly_scoped', percent: 100, scope: { model: { display_name: 'Fable' } }, scope_key: 'fable' }] } } }] as Partial<UsageReply>[]) {
      e.usage.set(name, u);
      await sweep();
      assert.ok(e.acct.blocked(row()), 'a full window: still blocked');
      assert.equal(runs.length, 0, 'a full window: no run');
    }
    // What holds it is the latest: a full five hours does not shorten a longer rejection, and with both windows full it is the week.
    const inHour = new Date(e.clock.now() + 3600_000).toISOString(), week = e.clock.now() + 4 * DAY;
    e.usage.set(name, { fiveHour: 100, sevenDay: 20, resetsAt: { fiveHour: inHour } });
    await sweep();
    assert.equal(row().blocked_until, until2, 'the longer rejection stays');
    e.usage.set(name, { fiveHour: 100, sevenDay: 100, resetsAt: { fiveHour: inHour, sevenDay: new Date(week).toISOString() } });
    await sweep();
    assert.equal(row().blocked_until, week, 'both full: the later reset');
    block();
    // A read that failed says nothing either.
    const read = deps.usage;
    deps.usage = async () => { throw new Error('get_usage timed out'); };
    await sweep();
    assert.ok(e.acct.blocked(row()));
    assert.equal(runs.length, 0);
    // A rejection that comes while the quota is read is not erased by the read, nor by a run that began before it.
    e.usage.delete(name);
    e.hq.store.db.prepare('UPDATE accounts SET blocked_until = NULL').run();
    answer = async () => ({ sevenDayResetsAt: until2, error: null, status: 'rejected' });
    deps.usage = async (a) => { if (a.name === name) block(); return read(a); };
    await sweep();
    assert.equal(row().blocked_until, until2, 'a rejection during the read stays');
    deps.usage = read;
    answer = async () => {
      e.hq.store.db.prepare('UPDATE accounts SET blocked_until = ? WHERE name = ?').run(until2 + DAY, name);
      return { sevenDayResetsAt: until2, error: null, status: 'allowed' };
    };
    await sweep();
    assert.equal(row().blocked_until, until2 + DAY, 'a rejection during the run stays');

    // Every account was full, and he reset this one at claude.ai: it opens at the sweep, the item closes, and "back" is told once.
    block();
    fullWeek(e, 'hive-owner');
    answer = async () => ({ sevenDayResetsAt: until2, error: null, status: 'rejected' });
    await sweep();
    const incident = () => e.hq.inbox.open().filter((i) => i.ref === 'accounts-all-full').length;
    assert.equal(incident(), 1, 'all full');
    answer = async () => ({ sevenDayResetsAt: until2, error: null, status: 'allowed_warning' });
    await sweep();
    assert.equal(row().blocked_until, null, 'open');
    assert.equal(runs.length, 1);
    assert.equal(e.acct.openAccount()!.name, name, 'what waits for an open account goes on');
    assert.equal(incident(), 0);
    assert.equal((e.hq.store.db.prepare(`SELECT count(*) AS n FROM messages WHERE id LIKE 'accounts-all-full-back-%'`).get() as { n: number }).n, 1);
    const s = await shift(e, 'rotem', 'local');
    assert.equal(s.account, name);
  } finally { await e.cleanup(); }
});
