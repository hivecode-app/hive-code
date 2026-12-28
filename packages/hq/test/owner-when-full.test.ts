// While no account takes work, a listed probe's fault goes to the owner too (owner-when-full.ts, task 3792).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv } from './helpers.ts';
import { loadProbeKinds } from '../src/probe-kit.ts';
import { CLEAN_MS, OwnerWhenFullWatch, type OwnerWhenFull } from '../src/owner-when-full.ts';
import type { InboxItemDTO } from '@company/shared';

const MIN = 60_000;
const CHARTER = '---\nmonitoring:\n' + ['api', 'slow', 'other'].map((id) => `  - {id: ${id}, http: 'http://127.0.0.1:1/${id}', every: 60s}\n`).join('') + '---\n';
const WHAT = 'חלק מהלקוחות לא מצליחים לשלם.';
const rule = (id: string, afterMs?: number): OwnerWhenFull =>
  ({ probe: `shop/${id}`, afterMs, title: 'תקלה בחנות', open: (p, ctx) => ctx.state(p.key)?.anomaly_open === 1 ? WHAT : null });

async function setup(rules = [rule('api'), rule('slow', 10 * MIN)]) {
  const e = await makeEnv({ projects: { shop: CHARTER } });
  const { hq, clock } = e;
  hq.store.setToggle(hq.probes.toggleKey, true);
  hq.store.setToggle('push', true);
  hq.probes.reload();
  hq.ownerWhenFull.rules = rules;
  const reopen = clock.now() + 3 * 3600_000;
  return { ...e, reopen,
    full: (until: number | null = reopen) => { hq.store.db.prepare('UPDATE accounts SET blocked_until = ?').run(until); },
    fault: (id: string, on: boolean) => { hq.store.db.prepare(`INSERT INTO probe_state (probe_id, project, anomaly_open) VALUES (?, 'shop', ?)
      ON CONFLICT(probe_id) DO UPDATE SET anomaly_open = excluded.anomaly_open`).run(`shop/${id}`, on ? 1 : 0); },
    sweep: (ms = 0) => { clock.advance(ms); hq.ownerWhenFull.sweep(); },
    items: () => hq.store.db.prepare(`SELECT * FROM inbox WHERE ref LIKE 'owner-when-full:%' ORDER BY id`).all() as (InboxItemDTO & { resolved_at: number | null })[] };
}

test('no account: one urgent item that is his, kept as one, and closed by itself once the probe is back to normal', async () => {
  const s = await setup();
  try {
    s.full(); s.fault('api', true);
    s.sweep(); s.sweep(MIN); s.sweep(MIN);
    assert.equal(s.items().length, 1);
    const [it] = s.items();
    assert.deepEqual([it!.kind, it!.urgency, it!.title, it!.state, it!.ref], ['incident', 'urgent', 'תקלה בחנות', 'open', 'owner-when-full:shop/api']);
    const lines = it!.body.split('\n');
    assert.equal(lines[0], WHAT);
    assert.match(lines[1]!, /^אין כרגע עובד שמטפל, המכסה נגמרה עד היום ב-\d\d:\d\d\.$/);
    // His: in what waits on him, on the channels that reach him, and not sent to the manager, who can't work either.
    assert.deepEqual(s.hq.inbox.mine().map((i) => i.id), [it!.id]);
    assert.equal(s.hq.store.db.prepare('SELECT 1 FROM messages WHERE id = ?').get(`inbox-${it!.id}-to-manager`), undefined);
    s.hq.inbox.markPushed(it!.id, null);
    assert.deepEqual(s.hq.inbox.owedTelegram({ offline: true, urgentMs: 0, ms: 0 }).map((i) => i.id), [it!.id]);
    s.fault('api', false);
    s.sweep(MIN);
    assert.equal(s.items()[0]!.state, 'open', 'not on the first clean look');
    s.sweep(CLEAN_MS);
    assert.deepEqual(s.items().map((i) => i.state), ['resolved']);
    // The next fault is a new item.
    s.fault('api', true); s.sweep(MIN);
    assert.deepEqual(s.items().map((i) => i.state), ['resolved', 'open']);
  } finally { await s.cleanup(); }
});

test('an account takes work: nothing', async () => {
  const s = await setup();
  try {
    s.fault('api', true); s.fault('slow', true);
    s.sweep(); s.sweep(30 * MIN);
    assert.equal(s.items().length, 0);
    // One refused and one open is still an account that takes work.
    s.hq.store.db.prepare(`INSERT INTO accounts (name, label, config_dir, health, blocked_until) SELECT 'second', 'second', config_dir, health, ? FROM accounts LIMIT 1`).run(s.reopen);
    s.sweep(MIN);
    assert.equal(s.items().length, 0);
  } finally { await s.cleanup(); }
});

test('a probe that is not in the list: nothing, also with no account', async () => {
  const s = await setup();
  try {
    s.full(); s.fault('other', true);
    s.sweep(); s.sweep(30 * MIN);
    assert.equal(s.items().length, 0);
  } finally { await s.cleanup(); }
});

test('a fault open before the accounts filled goes to him when they do, and its 10 minutes count from when it opened', async () => {
  const s = await setup();
  try {
    s.fault('slow', true); s.sweep(); s.sweep(6 * MIN);
    s.full(); s.fault('api', true); s.sweep();
    assert.deepEqual(s.items().map((i) => i.ref), ['owner-when-full:shop/api']);
    s.sweep(3 * MIN);
    assert.equal(s.items().length, 1, '9 minutes');
    s.sweep(MIN);
    assert.deepEqual(s.items().map((i) => i.ref), ['owner-when-full:shop/api', 'owner-when-full:shop/slow']);
  } finally { await s.cleanup(); }
});

test('a fault that passes before its 10 minutes never reaches him, and starts over when it comes back', async () => {
  const s = await setup();
  try {
    s.full(); s.fault('slow', true); s.sweep(); s.sweep(8 * MIN);
    s.fault('slow', false); s.sweep(MIN);
    s.fault('slow', true); s.sweep(MIN); s.sweep(8 * MIN);
    assert.equal(s.items().length, 0);
  } finally { await s.cleanup(); }
});

test('a fault that comes and goes is one item, over a restart too; closed by him, it stays closed', async () => {
  const s = await setup();
  try {
    s.full();
    for (let n = 0; n < 6; n++) { s.fault('api', n % 2 === 0); s.sweep(2 * MIN); }
    const old = s.hq.ownerWhenFull as unknown as { d: ConstructorParameters<typeof OwnerWhenFullWatch>[0] };
    const again = new OwnerWhenFullWatch(old.d);
    again.rules = s.hq.ownerWhenFull.rules;
    s.fault('api', true); again.sweep();
    assert.deepEqual(s.items().map((i) => i.state), ['open']);
    s.hq.inbox.resolve(s.items()[0]!.id, 'dismissed');
    s.sweep(MIN); s.sweep(30 * MIN);
    assert.deepEqual(s.items().map((i) => i.state), ['dismissed']);
  } finally { await s.cleanup(); }
});

test('an account opens while the fault is still open: the same item says who is on it, and closes with the fault', async () => {
  const s = await setup();
  try {
    s.full(); s.fault('api', true); s.sweep();
    s.full(null); s.sweep(MIN);
    assert.equal(s.items().length, 1);
    assert.match(s.items()[0]!.body, /\nהמכסה נפתחה, והטיפול חזר ל/);
    s.full(s.clock.now() + 3600_000); s.sweep(MIN);
    assert.match(s.items()[0]!.body, /\nאין כרגע עובד שמטפל/);
    s.full(null); s.fault('api', false); s.sweep(MIN); s.sweep(CLEAN_MS);
    assert.deepEqual(s.items().map((i) => i.state), ['resolved']);
  } finally { await s.cleanup(); }
});

test('no account signed in at all: his too, without an hour', async () => {
  const s = await setup();
  try {
    s.hq.store.db.prepare('UPDATE accounts SET token_sha = NULL').run();
    assert.equal(s.hq.accounts.openAccount(), null);
    s.fault('api', true); s.sweep();
    assert.match(s.items()[0]!.body, /\nאין כרגע עובד שמטפל, אין חשבון Claude מחובר\.\n/);
  } finally { await s.cleanup(); }
});

test('monitoring turned off closes the item; a rule that throws keeps it and does not stop the others', async () => {
  let broken = false;
  const s = await setup([{ ...rule('api'), open: (p, ctx) => { if (broken) throw new Error('boom'); return rule('api').open(p, ctx); } }, rule('other')]);
  try {
    s.full(); s.fault('api', true); s.sweep();
    broken = true; s.fault('other', true); s.sweep(MIN); s.sweep(MIN);
    assert.deepEqual(s.items().map((i) => [i.ref, i.state]), [['owner-when-full:shop/api', 'open'], ['owner-when-full:shop/other', 'open']]);
    assert.equal(s.hq.store.db.prepare(`SELECT COUNT(*) FROM events WHERE type = 'owner_when_full.failed'`).pluck().get(), 1);
    assert.equal(s.hq.store.db.prepare(`SELECT COUNT(*) FROM messages WHERE id LIKE 'owner-when-full-failed-shop/api-%' AND to_identity = ? AND body LIKE '%boom%'`).pluck().get(s.hq.cfg.monitoringLeadId), 1);
    s.hq.store.setToggle(s.hq.probes.toggleKey, false); s.sweep(MIN);
    assert.deepEqual(s.items().map((i) => i.state), ['dismissed', 'dismissed']);
  } finally { await s.cleanup(); }
});

test('a listed probe that is in no charter is told to the monitoring lead, once', async () => {
  const s = await setup([rule('gone')]);
  try {
    s.sweep(); s.sweep(MIN);
    const m = s.hq.store.db.prepare(`SELECT to_identity FROM messages WHERE id LIKE 'owner-when-full-missing-shop/gone-%'`).all();
    assert.deepEqual(m, [{ to_identity: s.hq.cfg.monitoringLeadId }]);
  } finally { await s.cleanup(); }
});

test('a module of the list that does not load is told to the monitoring lead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-probe-kinds-'));
  writeFileSync(join(dir, 'owner-when-full.mjs'), 'throw new Error("no such export")\n');
  const e = await makeEnv({ cfg: { probeKindsDir: dir } });
  try {
    const m = e.hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'owner-when-full-load-%'`).all() as { to_identity: string; body: string }[];
    assert.deepEqual(m.map((x) => x.to_identity), [e.hq.cfg.monitoringLeadId]);
    assert.match(m[0]!.body, /no such export/);
  } finally { await e.cleanup(); await loadProbeKinds(join(dir, 'none')); rmSync(dir, { recursive: true, force: true }); }
});

test('the list is loaded from the company\'s probe directory, also from a module with no kinds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-probe-kinds-'));
  try {
    writeFileSync(join(dir, 'list.mjs'), `export const ownerWhenFull = [{ probe: 'shop/api', title: 't', open: () => null }];\n`);
    const pk = await loadProbeKinds(dir);
    assert.deepEqual([pk.kinds, pk.ownerWhenFull.map((r) => r.probe), pk.errors], [[], ['shop/api'], []]);
  } finally { await loadProbeKinds(join(dir, 'none')); rmSync(dir, { recursive: true, force: true }); }
});
