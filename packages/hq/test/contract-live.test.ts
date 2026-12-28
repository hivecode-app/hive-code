// Task 3645: what a merged contract changes in a running hq (Hq.reloadContract through company-sync.ts), and what waits for a
// deploy (company-installed.ts). On a real git checkout of fixtures/company-home, with the real checker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE_ROOT } from '@company/shared';
import { git, makeEnv, repo } from './helpers.ts';
import { ProbeRunner } from '../src/probes.ts';
import { installedDir, probeKindsDir } from '../src/company-installed.ts';

const SHOP = 'company/projects/shop.md';
const ORG = 'company/org.yaml';
const NEW_PROBE = '  - id: checkout\n    http: https://checkout.shop.example/healthz\n    every: 1m\n    expect: 200\n    max_latency: 2s\n    fail_after: 3\n';

async function setup(opts: { installed?: boolean } = {}) {
  const r = repo();
  const home = r.checkout;
  cpSync(join(ENGINE_ROOT, 'fixtures', 'company-home'), home, { recursive: true });
  git(home, 'add', '.'); git(home, 'commit', '--quiet', '-m', 'company'); git(home, 'push', '--quiet', 'origin', 'HEAD:main');
  const first = git(home, 'rev-parse', 'HEAD');
  // Whoever merges: another clone.
  const other = join(r.dir, 'other');
  git(r.dir, 'clone', '--quiet', join(r.dir, 'origin.git'), other);
  const env = await makeEnv({ cfg: { companyHome: home, companyDir: join(home, 'company') }, noStart: true });
  const { hq, cfg } = env;
  mkdirSync(join(cfg.stateDir, 'deploy'), { recursive: true });
  if (opts.installed !== false) mkdirSync(installedDir(cfg.stateDir));
  await hq.start({ listen: false, timers: false });
  const edit = (file: string, f: (s: string) => string) => {
    const s = readFileSync(join(other, file), 'utf8');
    const next = f(s);
    assert.notEqual(next, s, `the edit of ${file} changes it`);
    writeFileSync(join(other, file), next);
  };
  const merge = (msg = 'change') => {
    git(other, 'add', '-A'); git(other, 'commit', '--quiet', '-m', msg); git(other, 'push', '--quiet', 'origin', 'HEAD:main');
    return git(other, 'rev-parse', 'HEAD');
  };
  return {
    r, env, hq, home, other, first, edit, merge,
    head: () => git(home, 'rev-parse', 'HEAD'),
    probe: (key: string) => hq.probes.probes.find((p) => p.key === key),
    waits: () => hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'probe-%-waits-%'`).all() as { to_identity: string; body: string }[],
    done: async () => { await env.cleanup(); r.cleanup(); },
  };
}

test('a probe added, changed and removed in a merged charter: in effect after the next sync, and what the others gathered stays', async () => {
  const t = await setup();
  try {
    t.hq.store.db.prepare(`INSERT OR REPLACE INTO probe_state (probe_id, project, consecutive_failures, anomaly_open, last_run_at) VALUES ('shop/api', 'shop', 2, 0, 5), ('shop/web', 'shop', 4, 1, 6)`).run();
    t.edit(SHOP, (s) => s.replace('monitoring:   # GET בלבד, בלי טוקנים\n', (m) => m + NEW_PROBE)
      .replace('    expect: 403\n    max_latency: 2s\n    fail_after: 3', '    expect: 403\n    max_latency: 2s\n    fail_after: 7')
      .replace(/ {2}- id: admin\n(?: {4}.*\n)+/, ''));
    const sha = t.merge();
    assert.equal(t.probe('shop/checkout'), undefined);
    assert.ok(t.probe('shop/admin'));

    await t.hq.companySync.sync();
    assert.equal(t.head(), sha);
    assert.equal(t.probe('shop/checkout')?.url, 'https://checkout.shop.example/healthz');
    assert.equal(t.probe('shop/api')?.failAfter, 7);
    assert.equal(t.probe('shop/admin'), undefined);
    const st = t.hq.store.db.prepare(`SELECT consecutive_failures f, anomaly_open a, last_run_at l FROM probe_state WHERE probe_id IN ('shop/api', 'shop/web') ORDER BY probe_id`).all();
    assert.deepEqual(st.map((x) => ({ ...(x as object) })), [{ f: 2, a: 0, l: 5 }, { f: 4, a: 1, l: 6 }], 'a count toward fail_after and an open anomaly go on');

    await t.hq.companySync.sync();
  } finally { await t.done(); }
});

test('org.yaml: manager, monitoring_lead and resident are followed live; one hq.config.json sets is not', async () => {
  const t = await setup();
  try {
    const cfg = t.hq.cfg;
    const lifecycle = (id: string) => (t.hq.store.db.prepare('SELECT lifecycle l FROM identities WHERE id = ?').get(id) as { l: string }).l;
    assert.deepEqual([cfg.managerId, cfg.monitoringLeadId, cfg.capacity.residents, lifecycle('gal')], ['gal', 'hadar', ['gal'], 'resident']);
    t.hq.companySync.check = async () => null;
    t.edit(ORG, (s) => s.replace('manager: gal\nmonitoring_lead: hadar', 'manager: aviv\nmonitoring_lead: ron').replace('    resident: true\n', ''));
    t.merge();
    await t.hq.companySync.sync();
    assert.deepEqual([cfg.managerId, cfg.monitoringLeadId, cfg.capacity.residents], ['aviv', 'ron', ['aviv']]);
    assert.equal(lifecycle('gal'), 'lead');
    assert.equal(lifecycle('aviv'), 'resident');
    assert.equal(t.hq.probes.ctx.lead, 'ron');
    assert.equal(t.hq.probes.roots.lead, 'ron');
    assert.equal(t.hq.wakes['d'].managerId, 'aviv');

    cfg.monitoringLeadId = 'set-in-config';
    t.edit(ORG, (s) => s.replace('monitoring_lead: ron', 'monitoring_lead: hadar'));
    t.merge();
    await t.hq.companySync.sync();
    assert.equal(cfg.monitoringLeadId, 'set-in-config');
  } finally { await t.done(); }
});

test('a probe whose new entry this hq cannot read keeps running as it was; it and a new one are told once', async () => {
  const t = await setup();
  try {
    t.edit(SHOP, (s) => s.replace('  - id: api\n    http: https://api.shop.example/v1/products\n', '  - id: api\n    kind_of_tomorrow: x\n')
      .replace('monitoring:   # GET בלבד, בלי טוקנים\n', '$&  - id: fresh\n    kind_of_tomorrow: y\n    every: 1m\n'));
    t.hq.companySync.check = async () => null;
    t.merge();
    await t.hq.companySync.sync();
    assert.equal(t.probe('shop/api')?.url, 'https://api.shop.example/v1/products', 'still watched');
    assert.equal(t.probe('shop/fresh')?.kind, 'unsupported');
    assert.equal(t.waits().length, 1);
    assert.equal(t.waits()[0]!.to_identity, 'hadar');
    assert.match(t.waits()[0]!.body, /shop\/api.*רץ כמו קודם.*מחכה לפריסה/);
    const unsupported = t.hq.store.db.prepare(`SELECT body FROM messages WHERE id LIKE 'probe-shop/fresh-unsupported-%'`).all() as { body: string }[];
    assert.equal(unsupported.length, 1);
    assert.match(unsupported[0]!.body, /בפריסה הבאה של hq/);
    t.edit(ORG, (s) => s.replace('    name: רון\n', '    name: רון החדש\n'));
    t.merge();
    await t.hq.companySync.sync();
    assert.equal(t.waits().length, 1);
    assert.equal(t.probe('shop/api')?.kind, 'http');

    // A restart before the deploy: another hq on the same store.
    const again = new ProbeRunner(t.hq.store, t.env.cfg, t.hq.mailbox);
    again.reload();
    assert.equal(again.probes.find((p) => p.key === 'shop/api')?.url, 'https://api.shop.example/v1/products');
    assert.equal(again.probes.find((p) => p.key === 'shop/api')?.expect[0], 403);
    assert.equal(t.waits().length, 1);

    t.edit(SHOP, (s) => s.replace('kind_of_tomorrow: x\n', 'http: https://api2.shop.example/\n'));
    t.merge();
    await t.hq.companySync.sync();
    assert.equal(t.probe('shop/api')?.url, 'https://api2.shop.example/');
    assert.equal(t.hq.store.getMeta('probes.kept'), '{}');
  } finally { await t.done(); }
});

test('the probe kinds load from the copy a deploy installed, else from the company', async () => {
  const t = await setup({ installed: false });
  try {
    const { stateDir, companyDir } = t.env.cfg;
    assert.equal(probeKindsDir(stateDir, companyDir), join(companyDir, 'local', 'hq-probes'));
    mkdirSync(installedDir(stateDir));
    assert.equal(probeKindsDir(stateDir, companyDir), join(installedDir(stateDir), 'company', 'local', 'hq-probes'));
    rmSync(installedDir(stateDir), { recursive: true });
  } finally { await t.done(); }
});
