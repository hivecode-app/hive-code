// Task 3645: a contract merged to the company's main loads in a running hq, after check:contract, without a deploy. On a real
// git checkout of fixtures/company-home, with the real checker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE_ROOT } from '@company/shared';
import { git, makeEnv, repo, until } from './helpers.ts';
import { ProbeRunner } from '../src/probes.ts';
import { BUSY_TOLD_MS, installedDir, LOADED_FILE, probeKindsDir } from '../src/contract-reload.ts';

const SHOP = 'company/projects/shop.md';
const ORG = 'company/org.yaml';
const NEW_PROBE = '  - id: checkout\n    http: https://checkout.shop.example/healthz\n    every: 1m\n    expect: 200\n    max_latency: 2s\n    fail_after: 3\n';

async function setup(opts: { installed?: boolean; automation?: boolean } = {}) {
  const r = repo();
  const home = r.checkout;
  cpSync(join(ENGINE_ROOT, 'fixtures', 'company-home'), home, { recursive: true });
  if (opts.automation !== false) {
    const org = readFileSync(join(home, ORG), 'utf8');
    writeFileSync(join(home, ORG), org.replace('      - id: night-scheduler\n', '      - id: contract-reload\n        what: טוען אמנות\n        when: כל 2 דקות\n        enabled: true\n      - id: night-scheduler\n'));
  }
  git(home, 'add', '.'); git(home, 'commit', '--quiet', '-m', 'company'); git(home, 'push', '--quiet', 'origin', 'HEAD:main');
  const first = git(home, 'rev-parse', 'HEAD');
  // Whoever merges: another clone.
  const other = join(r.dir, 'other');
  git(r.dir, 'clone', '--quiet', join(r.dir, 'origin.git'), other);
  const env = await makeEnv({ cfg: { companyHome: home, companyDir: join(home, 'company') }, noStart: true });
  const { hq, cfg } = env;
  mkdirSync(join(cfg.stateDir, 'deploy'), { recursive: true });
  if (opts.installed !== false) {
    mkdirSync(installedDir(cfg.stateDir));
    writeFileSync(join(cfg.stateDir, 'deploy', 'company.sha'), `${first}\n`);
  }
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
    loadedFile: () => readFileSync(join(cfg.stateDir, LOADED_FILE), 'utf8').trim(),
    probe: (key: string) => hq.probes.probes.find((p) => p.key === key),
    events: (type: string) => hq.store.db.prepare('SELECT data FROM events WHERE type = ? ORDER BY seq').all(type).map((e) => JSON.parse((e as { data: string }).data)),
    refusals: () => hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'contract-refused-%' ORDER BY created_at, rowid`).all() as { to_identity: string; body: string }[],
    waits: () => hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id LIKE 'probe-%-waits-%'`).all() as { to_identity: string; body: string }[],
    done: async () => { await env.cleanup(); r.cleanup(); },
  };
}

test('a probe added, changed and removed in a merged charter: in effect at the next sweep, and what the others gathered stays', async () => {
  const t = await setup();
  try {
    assert.equal(t.loadedFile(), t.first, 'the start says what it loaded');
    t.hq.store.db.prepare(`INSERT OR REPLACE INTO probe_state (probe_id, project, consecutive_failures, anomaly_open, last_run_at) VALUES ('shop/api', 'shop', 2, 0, 5), ('shop/web', 'shop', 4, 1, 6)`).run();
    t.edit(SHOP, (s) => s.replace('monitoring:   # GET בלבד, בלי טוקנים\n', (m) => m + NEW_PROBE)
      .replace('    expect: 403\n    max_latency: 2s\n    fail_after: 3', '    expect: 403\n    max_latency: 2s\n    fail_after: 7')
      .replace(/ {2}- id: admin\n(?: {4}.*\n)+/, ''));
    const sha = t.merge();
    assert.equal(t.probe('shop/checkout'), undefined);
    assert.ok(t.probe('shop/admin'));

    await t.hq.contractReload.sweep();
    assert.equal(t.head(), sha);
    assert.equal(t.loadedFile(), sha);
    assert.equal(t.probe('shop/checkout')?.url, 'https://checkout.shop.example/healthz');
    assert.equal(t.probe('shop/api')?.failAfter, 7);
    assert.equal(t.probe('shop/admin'), undefined);
    const st = t.hq.store.db.prepare(`SELECT consecutive_failures f, anomaly_open a, last_run_at l FROM probe_state WHERE probe_id IN ('shop/api', 'shop/web') ORDER BY probe_id`).all();
    assert.deepEqual(st.map((x) => ({ ...(x as object) })), [{ f: 2, a: 0, l: 5 }, { f: 4, a: 1, l: 6 }], 'a count toward fail_after and an open anomaly go on');
    assert.deepEqual(t.events('contract.loaded'), [{ from: t.first, to: sha, waiting_deploy: [] }]);

    await t.hq.contractReload.sweep();
    assert.equal(t.events('contract.loaded').length, 1, 'nothing new, nothing done');
    assert.deepEqual(t.refusals(), []);
  } finally { await t.done(); }
});

test('org.yaml: an identity changed there reaches the store', async () => {
  const t = await setup();
  try {
    t.edit(ORG, (s) => s.replace('    name: רון\n', '    name: רון החדש\n'));
    t.merge();
    await t.hq.contractReload.sweep();
    assert.equal((t.hq.store.db.prepare(`SELECT name FROM identities WHERE id = 'ron'`).get() as { name: string }).name, 'רון החדש');
  } finally { await t.done(); }
});

test('org.yaml: manager, monitoring_lead and resident are followed live; one hq.config.json sets is not', async () => {
  const t = await setup();
  try {
    const cfg = t.hq.cfg;
    const lifecycle = (id: string) => (t.hq.store.db.prepare('SELECT lifecycle l FROM identities WHERE id = ?').get(id) as { l: string }).l;
    assert.deepEqual([cfg.managerId, cfg.monitoringLeadId, cfg.capacity.residents, lifecycle('gal')], ['gal', 'hadar', ['gal'], 'resident']);
    t.hq.contractReload.check = async () => [];
    t.edit(ORG, (s) => s.replace('manager: gal\nmonitoring_lead: hadar', 'manager: aviv\nmonitoring_lead: ron').replace('    resident: true\n', ''));
    t.merge();
    await t.hq.contractReload.sweep();
    assert.deepEqual([cfg.managerId, cfg.monitoringLeadId, cfg.capacity.residents], ['aviv', 'ron', ['aviv']]);
    assert.equal(lifecycle('gal'), 'lead');
    assert.equal(lifecycle('aviv'), 'resident');
    assert.equal(t.hq.probes.ctx.lead, 'ron');
    assert.equal(t.hq.probes.roots.lead, 'ron');
    assert.equal(t.hq.wakes['d'].managerId, 'aviv');

    cfg.monitoringLeadId = 'set-in-config';
    t.edit(ORG, (s) => s.replace('monitoring_lead: ron', 'monitoring_lead: hadar'));
    t.merge();
    await t.hq.contractReload.sweep();
    assert.equal(cfg.monitoringLeadId, 'set-in-config');
  } finally { await t.done(); }
});

test('a contract check:contract refuses: not checked out, told once however many commits land on it, and loaded once fixed', async () => {
  const t = await setup();
  try {
    t.edit(SHOP, (s) => s.replace('ceo: aviv\n', 'ceo: nobody-here\n').replace('monitoring:   # GET בלבד, בלי טוקנים\n', (m) => m + NEW_PROBE));
    t.merge('broken');
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), t.first, 'the checkout did not move: a restart comes up on the good one');
    assert.equal(t.loadedFile(), t.first);
    assert.equal(t.probe('shop/checkout'), undefined);
    const [m] = t.refusals();
    assert.equal(m?.to_identity, 'gal');
    assert.match(m!.body, /check:contract[\s\S]*nobody-here/);

    await t.hq.contractReload.sweep();
    writeFileSync(join(t.other, 'memory', 'note.md'), 'x\n');
    t.merge('memory on top of it');
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), t.first);
    assert.equal(t.refusals().length, 1, 'once');

    t.edit(SHOP, (s) => s.replace('ceo: nobody-here\n', 'ceo: aviv\n'));
    const fixed = t.merge('fixed');
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), fixed);
    assert.ok(t.probe('shop/checkout'));

    t.edit(SHOP, (s) => s.replace('ceo: aviv\n', 'ceo: nobody-here\n'));
    t.merge('broken again');
    await t.hq.contractReload.sweep();
    assert.equal(t.refusals().length, 2, 'the same fault after it was fixed is a new one');
  } finally { await t.done(); }
});

test('a check that did not run is not a verdict: nothing moves, nobody is told, and the next sweep tries again', async () => {
  const t = await setup();
  try {
    t.edit(ORG, (s) => s.replace('    name: רון\n', '    name: רון החדש\n'));
    const sha = t.merge();
    const real = t.hq.contractReload.check;
    t.hq.contractReload.check = async () => { throw new Error('timeout'); };
    await assert.rejects(t.hq.contractReload.sweep(), /timeout/);
    assert.equal(t.head(), t.first);
    assert.deepEqual(t.refusals(), []);
    t.hq.contractReload.check = real;
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), sha);
  } finally { await t.done(); }
});

test('a local change, a local commit or another branch: nothing is overwritten, told on the second round', async () => {
  const t = await setup();
  try {
    t.edit(ORG, (s) => s.replace('    name: רון\n', '    name: רון החדש\n'));
    const sha = t.merge();
    writeFileSync(join(t.home, 'memory', 'mine.md'), 'mine\n');
    await t.hq.contractReload.sweep();
    assert.equal(t.refusals().length, 0, 'the middle of something');
    await t.hq.contractReload.sweep();
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), t.first);
    assert.equal(readFileSync(join(t.home, 'memory', 'mine.md'), 'utf8'), 'mine\n');
    assert.equal(t.refusals().length, 1);
    assert.match(t.refusals()[0]!.body, /שינויים מקומיים[\s\S]*mine\.md/);

    git(t.home, 'add', '.'); git(t.home, 'commit', '--quiet', '-m', 'local');
    const local = t.head();
    await t.hq.contractReload.sweep(); await t.hq.contractReload.sweep();
    assert.equal(t.head(), local);
    assert.match(t.refusals()[1]!.body, /fast-forward/);

    git(t.home, 'checkout', '--quiet', '-b', 'side', t.first);
    await t.hq.contractReload.sweep(); await t.hq.contractReload.sweep();
    assert.equal(t.head(), t.first);
    assert.match(t.refusals()[2]!.body, /side/);

    git(t.home, 'checkout', '--quiet', '-B', 'main', t.first);
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), sha);
  } finally { await t.done(); }
});

test('a deploy in progress holds the lock: the checkout moves only after it', async () => {
  const t = await setup();
  try {
    t.edit(ORG, (s) => s.replace('    name: רון\n', '    name: רון החדש\n'));
    const sha = t.merge();
    const lock = join(t.env.cfg.stateDir, 'deploy', 'lock');
    const held = join(t.r.dir, 'held');
    const p = spawn('bash', ['-c', 'exec 9>"$1"; flock 9; touch "$2"; read -r _', 'bash', lock, held], { stdio: ['pipe', 'ignore', 'ignore'] });
    const over = new Promise((res) => p.on('exit', res));
    await until(() => existsSync(held), 'the lock is held');
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), t.first);
    assert.deepEqual(t.refusals(), []);
    t.env.clock.advance(BUSY_TOLD_MS);
    await t.hq.contractReload.sweep(); await t.hq.contractReload.sweep();
    assert.equal(t.refusals().length, 1, 'a lock nobody lets go of is told, once');
    p.stdin.end('\n');
    await over;
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), sha);
  } finally { await t.done(); }
});

test('memory alone moves the checkout and reloads nothing; company/local is there, and said to wait for a deploy', async () => {
  const t = await setup();
  try {
    const loads = () => t.events('probes.loaded').length;
    const before = loads();
    writeFileSync(join(t.other, 'memory', 'note.md'), 'x\n');
    const memory = t.merge('memory');
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), memory);
    assert.equal(t.loadedFile(), memory);
    assert.equal(loads(), before);

    mkdirSync(join(t.other, 'company', 'local', 'hq-probes'), { recursive: true });
    writeFileSync(join(t.other, 'company', 'local', 'hq-probes', 'new.mjs'), 'export const kinds = [];\n');
    const sha = t.merge('local');
    await t.hq.contractReload.sweep();
    assert.deepEqual(t.events('contract.loaded'), [{ from: memory, to: sha, waiting_deploy: ['company/local/hq-probes/new.mjs'] }]);
    assert.equal(readFileSync(join(t.env.cfg.stateDir, 'deploy', 'company.sha'), 'utf8').trim(), t.first, 'what a deploy installed is the deploy\'s to say');
  } finally { await t.done(); }
});

test('a probe whose new entry this hq cannot read keeps running as it was; it and a new one are told once', async () => {
  const t = await setup();
  try {
    t.edit(SHOP, (s) => s.replace('  - id: api\n    http: https://api.shop.example/v1/products\n', '  - id: api\n    kind_of_tomorrow: x\n')
      .replace('monitoring:   # GET בלבד, בלי טוקנים\n', '$&  - id: fresh\n    kind_of_tomorrow: y\n    every: 1m\n'));
    t.hq.contractReload.check = async () => [];
    t.merge();
    await t.hq.contractReload.sweep();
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
    await t.hq.contractReload.sweep();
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
    await t.hq.contractReload.sweep();
    assert.equal(t.probe('shop/api')?.url, 'https://api2.shop.example/');
    assert.equal(t.hq.store.getMeta('probes.kept'), '{}');
  } finally { await t.done(); }
});

test('a load that throws puts the checkout and the contract back, told once', async () => {
  const t = await setup();
  try {
    t.edit(SHOP, (s) => s.replace('monitoring:   # GET בלבד, בלי טוקנים\n', (m) => m + NEW_PROBE));
    t.merge();
    const real = t.hq.probes.reload.bind(t.hq.probes);
    let broken = true;
    t.hq.probes.reload = (o) => { if (broken) { broken = false; throw new Error('boom'); } return real(o); };
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), t.first);
    assert.equal(t.loadedFile(), t.first);
    assert.equal(t.probe('shop/checkout'), undefined);
    assert.match(t.refusals()[0]!.body, /boom/);
    await t.hq.contractReload.sweep();
    assert.equal(t.head(), t.first, 'not tried again on the same commit');
    assert.equal(t.refusals().length, 1);
  } finally { await t.done(); }
});

test('no installed copy, or no automation in org.yaml: the contract waits for the deploy, as before', async () => {
  for (const o of [{ installed: false }, { automation: false }]) {
    const t = await setup(o);
    try {
      t.edit(ORG, (s) => s.replace('    name: רון\n', '    name: רון החדש\n'));
      t.merge();
      await t.hq.contractReload.sweep();
      assert.equal(t.head(), t.first);
      assert.deepEqual(t.refusals(), []);
    } finally { await t.done(); }
  }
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
