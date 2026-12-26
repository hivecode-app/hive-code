import { dropAdditions, dropProductSchema } from './product-schema.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { ensureRuntimeIdentity, listProjects, listTones, parseOrg, renameTaskWorkers, syncOrg, taskWorkerName } from '../src/org.ts';
import { sessionIdFor, uuidv5 } from '../src/proc.ts';
import { ORG_YAML, makeEnv } from './helpers.ts';
import { readFileSync, writeFileSync } from 'node:fs';

// The example company (fixtures/README.md): a whole contract, as a company's own repo carries it.
const FIXTURE = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'company-home', 'company');

test('store: WAL, migrations idempotent across reopen, toggles seeded once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-store-'));
  try {
    const path = join(dir, 'hq.db');
    const s1 = new Store(path);
    assert.equal(s1.db.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(s1.schemaVersion, 69);
    s1.setToggle('probes', false);
    s1.close();
    const s2 = new Store(path);
    assert.equal(s2.schemaVersion, 69);

    assert.equal(s2.toggle('probes'), false, 'manual off survives restart');
    assert.equal(s2.toggle('scheduler'), true);
    const e = s2.emit('x', 'eli', { a: 1 });
    assert.deepEqual(s2.eventsAfter(e.seq - 1).at(-1)!.data, { a: 1 });
    s2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('org.yaml (contract shape) → identities and automation switches', () => {
  const { identities, automations } = parseOrg(ORG_YAML, [], 'yoav');
  const by = Object.fromEntries(identities.map((r) => [r.id, r]));
  assert.equal(by.yoav!.lifecycle, 'resident', 'resident: true');
  assert.equal(by.yoav!.reports_to, null, 'reports to the owner = top of the chain');
  assert.equal(by.rotem!.reports_to, 'yoav');
  assert.equal(by.rotem!.lifecycle, 'lead');
  assert.equal(by.amit!.reports_to, 'eli');
  assert.equal(by.amit!.lifecycle, 'dormant');
  assert.equal(by.amit!.symbol, 'payments');
  assert.equal(by.eli!.team, 'personal');
  assert.equal(by['ac-ceo']!.project, 'agent-company');
  assert.equal(by['ac-ceo']!.team_kind, 'project');
  assert.deepEqual(JSON.parse(by.amit!.data), { memory_domain: 'personal/finance' });
  assert.deepEqual(automations.map((a) => [a.key, a.enabled]), [['rotem/prod-probes', true], ['rotem/ci-host-heartbeat', false]]);
});

test('org.yaml (B.1 sketch shape, people inline) still parses', () => {
  const { identities } = parseOrg(`
teams:
  - id: personal
    kind: permanent
    lead: {id: eli, name: אלי, title: ראש הצוות האישי}
    members:
      - {id: amit, name: עמית, title: מומחה כספים, lifecycle: dormant}
  - id: management
    lead: {id: yoav, name: יואב}
`, ['yoav'], 'yoav');
  const by = Object.fromEntries(identities.map((r) => [r.id, r]));
  assert.equal(by.eli!.reports_to, 'yoav');
  assert.equal(by.amit!.reports_to, 'eli');
  assert.equal(by.yoav!.lifecycle, 'resident');
  assert.equal(by.yoav!.reports_to, null);
});

test('syncOrg: missing file is not fatal; removed identities are deactivated; manual switch wins over the contract', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-org-'));
  try {
    const store = new Store(':memory:');
    assert.equal(syncOrg(store, dir, [], 'yoav'), 0);
    writeFileSync(join(dir, 'org.yaml'), ORG_YAML);
    assert.equal(syncOrg(store, dir, [], 'yoav'), 5);
    assert.equal(store.toggle('rotem/prod-probes'), true);
    store.setToggle('rotem/prod-probes', false, true);
    syncOrg(store, dir, [], 'yoav');
    assert.equal(store.toggle('rotem/prod-probes'), false, '"כובה ידנית" stays off');
    writeFileSync(join(dir, 'org.yaml'), ORG_YAML.replace(/^ {2}- \{id: amit.*\n/m, ''));
    syncOrg(store, dir, [], 'yoav');
    assert.equal((store.db.prepare(`SELECT active FROM identities WHERE id = 'amit'`).get() as { active: number }).active, 0, 'deactivated, not deleted');
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a whole contract parses: org.yaml of the example company (fixtures/)', () => {
  const file = join(FIXTURE, 'org.yaml');
  const { identities, automations } = parseOrg(readFileSync(file, 'utf8'), [], 'gal');
  const by = Object.fromEntries(identities.map((r) => [r.id, r]));
  assert.equal(by.gal?.lifecycle, 'resident');
  assert.equal(by.hadar?.reports_to, 'gal');
  assert.ok(automations.some((a) => a.key === 'hadar/prod-probes'));
});

test('projects for the board: org.yaml order, names and team symbols, the charter\'s status wins, no charter falls back to org.yaml', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-projects-'));
  try {
    assert.deepEqual(listProjects(dir), [], 'no org.yaml');
    mkdirSync(join(dir, 'projects'));
    writeFileSync(join(dir, 'org.yaml'), [
      'teams:',
      '  - {id: shop-team, symbol: storefront}',
      'projects:',
      '  - id: co', '    status: dormant', '    team: co',
      '  - id: shop', '    name: החנות', '    status: dormant', '    team: shop-team',
      '  - id: lost', '    status: active',
      '  - status: active',
    ].join('\n'));
    writeFileSync(join(dir, 'projects', 'co.md'), '---\nproject: co\nstatus: active\n---\n# co\n');
    writeFileSync(join(dir, 'projects', 'shop.md'), '---\nproject: shop\nstatus: dormant\n---\n# shop\n');
    assert.deepEqual(listProjects(dir), [
      { id: 'co', name: null, status: 'active', team: 'co', symbol: null },
      { id: 'shop', name: 'החנות', status: 'dormant', team: 'shop-team', symbol: 'storefront' },
      { id: 'lost', name: null, status: 'active', team: null, symbol: null },
    ]);
    writeFileSync(join(dir, 'org.yaml'), 'projects: [');
    assert.deepEqual(listProjects(dir), [], 'a broken org.yaml is an empty list, not a crash');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('tones: a team\'s tone is its workers\', a task worker takes its project\'s, none or an unknown one is null (language-v2 §3)', async () => {
  const org = ORG_YAML
    .replace('symbol: monitor_heart, lead: rotem', 'symbol: monitor_heart, tone: slate, lead: rotem')
    .replace('symbol: group, lead: eli', 'symbol: group, tone: purple, lead: eli')
    .replace('symbol: domain, lead: ac-ceo', 'symbol: domain, tone: blue, lead: ac-ceo')
    + 'projects:\n  - {id: agent-company, team: agent-company}\n  - {id: shop, team: monitoring}\n';
  const env = await makeEnv({ org });
  try {
    const t = listTones(env.cfg.companyDir);
    assert.deepEqual([...t.teams], [['monitoring', 'slate'], ['agent-company', 'blue']], 'purple is not one of the eight');
    assert.deepEqual([...t.projects], [['agent-company', 'blue'], ['shop', 'slate']]);
    ensureRuntimeIdentity(env.hq.store, { id: 'agent-company-t7', name: 'דנה', title: 'מפתחת', project: 'agent-company', reports_to: 'ac-ceo' });
    const tone = (id: string) => env.hq.board().find((b) => b.id === id)?.tone;
    assert.deepEqual(['ac-ceo', 'agent-company-t7', 'rotem', 'eli', 'yoav'].map(tone), ['blue', 'blue', 'slate', null, null]);
  } finally { await env.cleanup(); }
});

test('a whole contract lists its projects with their charter status (the example company)', () => {
  const projects = listProjects(FIXTURE);
  assert.ok(projects.some((p) => p.id === 'engine' && p.status === 'active'));
  assert.ok(projects.some((p) => p.id === 'old-site' && p.status === 'dormant'));
  // The owner's names, not the repo ids.
  const name = (id: string) => projects.find((p) => p.id === id)?.name;
  assert.deepEqual([name('engine'), name('shop'), name('support-bot')], ['המנוע', 'החנות', 'בוט התמיכה']);
});

test('deterministic session ids: uuidv5 (RFC 4122 vector) per identity:shift', () => {
  // RFC 4122 appendix / python uuid.uuid5(NAMESPACE_DNS, "python.org")
  assert.equal(uuidv5('python.org', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'), '886313e1-3b8a-5372-9b90-0c9aee199e5d');
  assert.equal(sessionIdFor('eli', 1), sessionIdFor('eli', 1));
  assert.notEqual(sessionIdFor('eli', 1), sessionIdFor('eli', 2));
  assert.match(sessionIdFor('dana', 7), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('host-args.json for the template unit: shift and shift-no come from the store', async () => {
  const { hostArgs, shiftUnit } = await import('../src/shifts.ts');
  const args = hostArgs({ shiftId: 'yoav-3', identity: 'yoav', shiftNo: 3, sessionId: sessionIdFor('yoav', 3), resume: true,
    kind: 'resident', cwd: '/w', socketPath: '/s', taskId: null, unit: shiftUnit('yoav-3') }, '/state');
  assert.deepEqual(args, { identity: 'yoav', shift: 'yoav-3', 'shift-no': '3', 'session-id': sessionIdFor('yoav', 3), cwd: '/w', 'state-dir': '/state', resume: true });
  assert.equal(shiftUnit('yoav-3'), 'company-shift@yoav-3.service');
});

test('system prompt (L0+L1): dossier, how to reply, Authority, charter; task workers get the task-team rules', async () => {
  const { buildSystemPrompt } = await import('../src/system-prompt.ts');
  const { join } = await import('node:path');
  const companyDir = FIXTURE;
  const base = { symbol: '', team: null, team_kind: 'permanent', project: null, reports_to: null, lifecycle: 'resident', source: 'org', active: 1, data: '{}', updated_at: 0 };
  const yoav = buildSystemPrompt(companyDir, { ...base, id: 'gal', name: 'גל', title: 'מנהל החברה' }, 'gal');
  assert.match(yoav, /You are גל, מנהל החברה/);
  assert.match(yoav, /# גל · מנהל החברה/);                      // the dossier itself
  assert.match(yoav, /## The complete list of what is forbidden/);            // Authority, verbatim (directives.md)
  assert.match(yoav, /`tell`/);
  assert.match(yoav, /שירה's identity is `owner`/);
  // chat.md §2.3א: with the owner the text is the reply; no tell back, no self-narration or delivery internals.
  assert.match(yoav, /\*\*The text you write is the answer\.\*\*/);
  assert.match(yoav, /\*\*Do not answer her with `tell`\.\*\*/);   // the owner of the example company is a woman
  assert.match(yoav, /Do not summarize to yourself what you did/);
  assert.match(yoav, /the message entered the delivery queue/);
  assert.doesNotMatch(yoav, /טקסט רגיל בתשובה שלך לא מגיע לאף אחד/, 'the old rule that made every reply a tell');
  const worker = buildSystemPrompt(companyDir, { ...base, id: 'engine-t7', name: 'דנה', title: 'מפתחת', team_kind: 'task',
    project: 'engine', reports_to: 'ron', lifecycle: 'ephemeral', source: 'runtime' }, 'gal');
  assert.match(worker, /# You are דנה, מפתחת, on a task team \(`engine-t7`\)/);
  // #51: the owner's language to everyone, titles included (no owner_language in this org: English, the engine default).
  assert.match(worker, /the `description` of every tool call, which she sees on screen, .* is in English/);
  assert.match(worker, /\*\*Write every message to the owner in English\.\*\* שירה reads English/);
  assert.match(worker, /messages to teammates, task titles/);
  assert.match(worker, /\*\*Everything written to a repo or to GitHub is in English\*\*: code, comments, commits, branches, PR titles and bodies, issues/);
  assert.match(worker, /The PR title and body in English\./);
  assert.match(worker, /gh pr merge --squash/);
  // The worker runs in another project's checkout: the company skills by absolute path.
  assert.ok(worker.includes(`\`${join(companyDir, 'skills', 'reviewer', 'SKILL.md')}\``), 'absolute reviewer skill path');
  assert.ok(worker.includes(`\`${join(companyDir, 'skills', 'ship', 'SKILL.md')}\``), 'absolute ship skill path');
  assert.match(worker, /`engine-ci`/);
  assert.match(worker, /# אמנת המנוע/);                          // project charter
  assert.match(worker, /You report to `ron`/);
  // The most shared parts first (prompt cache): company, directives, how we talk, charter; the identity after them.
  const other = buildSystemPrompt(companyDir, { ...base, id: 'engine-t8', name: 'גיא', title: 'מפתח', team_kind: 'task',
    project: 'engine', reports_to: 'gal', lifecycle: 'ephemeral', source: 'runtime' }, 'gal');
  let shared = 0;
  while (shared < worker.length && worker[shared] === other[shared]) shared++;
  assert.ok(worker.slice(0, shared).includes('# אמנת המנוע'), 'two workers of a project share everything up to their identity');
  assert.ok(worker.indexOf('## How we talk') < worker.indexOf('# אמנת המנוע'));
  assert.ok(worker.indexOf('# אמנת המנוע') < worker.indexOf('# You are דנה'));
  // Opening teams for the owner is for a standing identity only; every path works on any install.
  assert.match(yoav, /for_owner: true/);
  assert.doesNotMatch(worker, /for_owner/);
  assert.doesNotMatch(worker, /~\/projects\/agent-company|copy-guide/);
  // A helper eli opens has no project: the errand itself, no worktree/PR, outward acts need the owner (#24).
  const task = { ...base, team_kind: 'task', lifecycle: 'ephemeral', source: 'runtime' };
  const eli = { ...base, id: 'eli', name: 'אלי', title: 'ראש הצוות האישי', team: 'personal', lifecycle: 'lead' };
  const helper = buildSystemPrompt(companyDir, { ...task, id: 'company-t9', name: 'איתי', title: 'עוזר אישי', reports_to: 'eli' }, 'gal', eli);
  assert.match(helper, /# You are איתי, עוזר אישי: a one-off helper/);
  assert.match(helper, /`eli` opened you/);
  assert.match(helper, /toward people outside/);
  assert.doesNotMatch(helper.split('\n\n---\n\n').at(-1)!, /git worktree|gh pr merge/); // company.md above still mentions them
  // Any other task without a project (noga's contract PRs, an owner task with no project) keeps the code-task rules.
  const noga = { ...base, id: 'noga', name: 'נגה', title: 'ראש מחלקת השיפור', team: 'improvement', lifecycle: 'lead' };
  for (const opener of [noga, undefined]) {
    const t = buildSystemPrompt(companyDir, { ...task, id: 'company-t10', name: 't10', title: 'x', reports_to: opener?.id ?? 'gal' }, 'gal', opener);
    assert.match(t, /on a task team/);
    assert.doesNotMatch(t, /a one-off helper/);
  }
});

test('host-args.json carries the system prompt file when there is one', async () => {
  const { hostArgs, shiftUnit } = await import('../src/shifts.ts');
  const args = hostArgs({ shiftId: 'yoav-3', identity: 'yoav', shiftNo: 3, sessionId: sessionIdFor('yoav', 3), resume: false,
    kind: 'resident', cwd: '/w', socketPath: '/s', taskId: null, unit: shiftUnit('yoav-3'), systemPromptFile: '/state/shifts/yoav-3/system.md' }, '/state');
  assert.equal(args['append-system-prompt-file'], '/state/shifts/yoav-3/system.md');
});

test('task workers get a human name and a title, never one a live worker already has (#51)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-names-'));
  const store = new Store(join(dir, 'hq.db'));
  const open = (id: string, n: number, state = 'running') => {
    store.db.prepare(`INSERT INTO tasks (title, state, identity, created_at, updated_at) VALUES (?, ?, ?, 0, 0)`).run(`משימה ${n}`, state, id);
  };
  try {
    const a = taskWorkerName(store, 0);
    assert.deepEqual(a, { name: 'נעמה', title: 'מפתחת' });
    ensureRuntimeIdentity(store, { id: 'agent-company-t0', ...a, project: 'agent-company', reports_to: 'adi' });
    assert.equal(taskWorkerName(store, 0).name, 'נעמה', 'a worker with no open task does not hold its name');
    open('agent-company-t0', 0);
    assert.deepEqual(taskWorkerName(store, 0), { name: 'איתי', title: 'מפתח' }, 'נעמה is taken: the next one');
    assert.deepEqual(taskWorkerName(store, 1, true), { name: 'איתי', title: 'עוזר אישי' });
    assert.equal(taskWorkerName(store, 24).name, 'איתי', 'wraps around the pool');
    // 25 open workers at once: all names distinct, the 25th gets a suffix
    const names = new Set(['נעמה']);
    for (let i = 1; i <= 24; i++) {
      const w = taskWorkerName(store, i);
      ensureRuntimeIdentity(store, { id: `agent-company-t${i}`, ...w, project: 'agent-company', reports_to: 'adi' });
      open(`agent-company-t${i}`, i);
      names.add(w.name);
    }
    assert.equal(names.size, 25);
    assert.ok(names.has('נעמה ב׳'));
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a task worker never gets a standing identity\'s name, one added to org.yaml later included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-names-'));
  const store = new Store(join(dir, 'hq.db'));
  const standing = (id: string, name: string) => store.db.prepare(`INSERT INTO identities (id, name, title, symbol, team, team_kind, project,
      reports_to, lifecycle, source, active, data, updated_at) VALUES (?, ?, 'ראש צוות', '', 'x', 'project', NULL, 'yoav', 'lead', 'org', 1, '{}', 0)`).run(id, name);
  try {
    // A whole contract (the example company): no pool name is a standing identity's, for every task id.
    syncOrg(store, FIXTURE, [], 'gal');
    const names = new Set((store.db.prepare(`SELECT name FROM identities WHERE source = 'org'`).all() as { name: string }[]).map((r) => r.name));
    assert.ok(names.has('גל') && names.has('הדר') && names.has('אביב'));
    assert.ok(names.has('מיכל'), 'מיכל is a standing identity in support-bot');
    for (let i = 0; i < 60; i++) assert.ok(!names.has(taskWorkerName(store, i).name), `task ${i}: ${taskWorkerName(store, i).name}`);
    // A task worker named מיכל from before she joined org.yaml: renamed at load, so the name is hers alone.
    ensureRuntimeIdentity(store, { id: 'lumo-bot-t7', name: 'מיכל', title: 'מפתחת', project: 'lumo-bot', reports_to: 'boaz' });
    assert.equal(renameTaskWorkers(store), 1);
    const renamed = store.db.prepare(`SELECT name, title FROM identities WHERE id = 'lumo-bot-t7'`).get() as { name: string; title: string };
    assert.ok(!names.has(renamed.name.split(' ')[0]!), renamed.name);
    assert.match(renamed.title, /^מפתח/);
    // A standing identity added later with a pool name: that name is out from now on, suffixes included.
    standing('naama', 'נעמה');
    for (let i = 0; i < 60; i++) assert.notEqual(taskWorkerName(store, i).name.split(' ')[0], 'נעמה');
    assert.equal(taskWorkerName(store, 0).name, 'איתי');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('task workers that carry a standing identity\'s name get another one, and keep their role', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-names-'));
  const store = new Store(join(dir, 'hq.db'));
  try {
    store.db.prepare(`INSERT INTO identities (id, name, title, symbol, team, team_kind, project, reports_to, lifecycle, source, active, data, updated_at)
      VALUES ('dana', 'דנה', 'מנכ"לית לומו', '', 'lumo', 'project', 'lumo', 'yoav', 'lead', 'org', 1, '{}', 0)`).run();
    ensureRuntimeIdentity(store, { id: 'lumo-t22', name: 'דנה', title: 'מפתחת', project: 'lumo', reports_to: 'dana' });
    ensureRuntimeIdentity(store, { id: 'company-t9', name: 'דנה ב׳', title: 'עוזרת אישית', project: null, reports_to: 'eli' });
    ensureRuntimeIdentity(store, { id: 'lumo-t23', name: 'אורית', title: 'מפתחת', project: 'lumo', reports_to: 'dana' });
    assert.equal(renameTaskWorkers(store), 2);
    const row = (id: string) => store.db.prepare('SELECT name, title FROM identities WHERE id = ?').get(id) as { name: string; title: string };
    assert.notEqual(row('lumo-t22').name, 'דנה');
    assert.match(row('lumo-t22').title, /^מפתח/);
    assert.doesNotMatch(row('company-t9').name, /^דנה/);
    assert.match(row('company-t9').title, /^עוזר/);
    assert.equal(row('lumo-t23').name, 'אורית', 'a name no standing identity has stays');
    assert.equal(renameTaskWorkers(store), 0, 'idempotent');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('legacy t<N> workers are renamed once at startup, helpers as helpers (#51)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-names-'));
  const store = new Store(join(dir, 'hq.db'));
  try {
    store.db.prepare(`INSERT INTO identities (id, name, title, symbol, team, team_kind, project, reports_to, lifecycle, source, active, data, updated_at)
      VALUES ('eli', 'אלי', 'ראש הצוות האישי', '', 'personal', 'personal', NULL, 'owner', 'lead', 'org', 1, '{}', 0)`).run();
    ensureRuntimeIdentity(store, { id: 'agent-company-t12', name: 't12', title: 'Tab handoff into hq', project: 'agent-company', reports_to: 'yoav' });
    ensureRuntimeIdentity(store, { id: 'company-t14', name: 't14', title: 'טופס', project: null, reports_to: 'eli' });
    assert.equal(renameTaskWorkers(store), 2);
    const row = (id: string) => store.db.prepare('SELECT name, title FROM identities WHERE id = ?').get(id) as { name: string; title: string };
    assert.doesNotMatch(row('agent-company-t12').name, /^t\d/);
    assert.match(row('agent-company-t12').title, /^מפתח/);
    assert.match(row('company-t14').title, /^עוזר/);
    assert.equal(renameTaskWorkers(store), 0, 'idempotent');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('v24: an inbox with rows from before `links` upgrades, and they have none', () => {
  const s = new Store(':memory:');
  try {
    s.db.exec('ALTER TABLE inbox DROP COLUMN links');
    s.db.exec('ALTER TABLE asks DROP COLUMN manager_note');
    for (const c of ['context_tokens', 'rest_handoff_at']) s.db.exec(`ALTER TABLE shifts DROP COLUMN ${c}`); // v30
    s.db.exec('DROP INDEX probe_results_jitter; DROP INDEX tasks_owner_done'); // v69
    for (const c of ['jitter', 'loss_percent', 'avg_ms', 'mdev_ms']) s.db.exec(`ALTER TABLE probe_results DROP COLUMN ${c}`); // v32
    s.db.exec('ALTER TABLE messages DROP COLUMN fyi'); // v34
    s.db.exec('ALTER TABLE messages DROP COLUMN first_word_at'); // v35
    s.db.exec('ALTER TABLE inbox DROP COLUMN returned_at'); // v36
    dropProductSchema(s);
    s.db.exec('ALTER TABLE probe_results DROP COLUMN dns_ms'); // v63
    s.db.exec('DROP TABLE quota_stops; ALTER TABLE wakes DROP COLUMN tries'); // v64
    s.db.exec('ALTER TABLE shifts DROP COLUMN lower_model'); // v65
    s.db.exec('ALTER TABLE shifts DROP COLUMN cli_version'); // v67
    s.db.exec('DROP TABLE answered_by_message'); // v68
    s.db.pragma('user_version = 23');
    s.db.prepare(`INSERT INTO inbox (kind, title, body, urgency, blocking, created_at) VALUES ('go', 'GO: ישן', '', 'normal', 1, 100)`).run();
    (s as unknown as { migrate(): void }).migrate();
    assert.equal(s.schemaVersion, 69);

    const row = s.db.prepare('SELECT title, links FROM inbox').get() as { title: string; links: string | null };
    assert.deepEqual(row, { title: 'GO: ישן', links: null });
  } finally { s.close(); }
});

test('v25 (#331): an ask the manager "answered" with a plain tell goes back to its asker\'s card; an explicit decision stays', () => {
  const s = new Store(':memory:');
  try {
    s.db.exec('ALTER TABLE asks DROP COLUMN manager_note');
    for (const c of ['context_tokens', 'rest_handoff_at']) s.db.exec(`ALTER TABLE shifts DROP COLUMN ${c}`); // v30
    s.db.exec('DROP INDEX probe_results_jitter; DROP INDEX tasks_owner_done'); // v69
    for (const c of ['jitter', 'loss_percent', 'avg_ms', 'mdev_ms']) s.db.exec(`ALTER TABLE probe_results DROP COLUMN ${c}`); // v32
    s.db.exec('ALTER TABLE messages DROP COLUMN fyi'); // v34
    s.db.exec('ALTER TABLE messages DROP COLUMN first_word_at'); // v35
    s.db.exec('ALTER TABLE inbox DROP COLUMN returned_at'); // v36
    dropProductSchema(s);
    s.db.exec('ALTER TABLE probe_results DROP COLUMN dns_ms'); // v63
    s.db.exec('DROP TABLE quota_stops; ALTER TABLE wakes DROP COLUMN tries'); // v64
    s.db.exec('ALTER TABLE shifts DROP COLUMN lower_model'); // v65
    s.db.exec('ALTER TABLE shifts DROP COLUMN cli_version'); // v67
    s.db.exec('DROP TABLE answered_by_message'); // v68
    s.db.pragma('user_version = 24');
    const ask = s.db.prepare(`INSERT INTO asks (id, from_identity, question, options, blocking, state, answer, answered_by, created_at, escalated_at, answered_at) VALUES (?, 'dana', 'איזה?', '["א","ב","ג"]', 1, 'answered', ?, 'manager', 1, 2, 3)`);
    const item = s.db.prepare(`INSERT INTO inbox (kind, title, body, from_identity, urgency, blocking, ref, state, resolved_at, created_at) VALUES (?, 't', '', ?, 'low', 0, ?, ?, ?, 1)`);
    ask.run('ask-plain', 'את זה אני לא יכול לענות במקומו');
    item.run('ask', 'dana', 'ask-plain', 'resolved', 3);
    item.run('escalation_note', 'yoav', 'ask-plain', 'open', null);
    ask.run('ask-explicit', 'החלטתי במקומך: כן, כי קטן');
    item.run('ask', 'dana', 'ask-explicit', 'resolved', 3);
    item.run('escalation_note', 'yoav', 'ask-explicit', 'open', null);
    (s as unknown as { migrate(): void }).migrate();
    assert.equal(s.schemaVersion, 69);

    const open = s.db.prepare(`SELECT kind, from_identity, ref FROM inbox WHERE state = 'open' ORDER BY ref, kind`).all();
    assert.deepEqual(open, [{ kind: 'escalation_note', from_identity: 'yoav', ref: 'ask-explicit' }, { kind: 'ask', from_identity: 'dana', ref: 'ask-plain' }]);
    const a = s.db.prepare(`SELECT state, answer, manager_note, options FROM asks WHERE id = 'ask-plain'`).get() as Record<string, string | null>;
    assert.deepEqual(a, { state: 'escalated', answer: null, manager_note: 'את זה אני לא יכול לענות במקומו', options: '["א","ב","ג"]' });
    assert.equal((s.db.prepare(`SELECT state FROM asks WHERE id = 'ask-explicit'`).get() as { state: string }).state, 'answered');
  } finally { s.close(); }
});

test('v48: his old message to a finished worker names the copy that was passed on; a really failed one does not', () => {
  const s = new Store(':memory:');
  try {
    s.db.exec('DROP INDEX messages_forwarded');
    s.db.exec('ALTER TABLE messages DROP COLUMN forwarded_id; ALTER TABLE messages DROP COLUMN cache_miss; ALTER TABLE messages DROP COLUMN dictated; ALTER TABLE turn_cache DROP COLUMN ttl_ms');
    for (const c of ['area', 'identities', 'rounds', 'history', 'muted_at', 'muted_by', 'muted_count', 'from_owner', 'heard']) s.db.exec(`ALTER TABLE error_signatures DROP COLUMN ${c}`); // v52, v53
    for (const c of ['token_sha', 'expires_estimated', 'expiry_told_at']) s.db.exec(`ALTER TABLE accounts DROP COLUMN ${c}`); // v54
    s.db.exec('ALTER TABLE inbox DROP COLUMN tasks'); // v57
    for (const c of ['asked_ms', 'max_ms', 'renewed_at']) s.db.exec(`ALTER TABLE leases DROP COLUMN ${c}`); // v61
    s.db.exec('ALTER TABLE probe_results DROP COLUMN dns_ms'); // v63
    s.db.exec('DROP TABLE quota_stops; ALTER TABLE wakes DROP COLUMN tries'); // v64
    s.db.exec('ALTER TABLE shifts DROP COLUMN lower_model'); // v65
    s.db.exec('ALTER TABLE shifts DROP COLUMN cli_version'); // v67
    s.db.exec('DROP TABLE answered_by_message'); // v68
    dropAdditions(s);
    s.db.pragma('user_version = 47');
    const put = s.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, created_at) VALUES (?, ?, ?, 'x', ?, 1)`);
    put.run('passed', 'owner', 'w', 'failed');
    put.run('passed-fwd', 'owner', 'eli', 'handled');
    put.run('lost', 'owner', 'w', 'failed');
    (s as unknown as { migrate(): void }).migrate();
    assert.equal(s.schemaVersion, 69);
    assert.deepEqual(s.db.prepare('SELECT id, forwarded_id FROM messages ORDER BY id').all(), [
      { id: 'lost', forwarded_id: null }, { id: 'passed', forwarded_id: 'passed-fwd' }, { id: 'passed-fwd', forwarded_id: null }]);
  } finally { s.close(); }
});

test('27/10 eli: every Claude shift starts with --model (a resume never keeps a fallback model) and its team\'s --effort', async () => {
  const { makeEnv, until } = await import('./helpers.ts');
  const { hostArgs } = await import('../src/shifts.ts');
  const env = await makeEnv();
  try {
    const { hq, launcher, cfg } = env;
    assert.deepEqual(hq.shifts.engineFor('eli'), { model: 'claude-opus-5-5', effort: 'medium' }, 'personal team');
    assert.deepEqual(hq.shifts.engineFor('yoav'), { model: 'claude-opus-5-5' }, 'no effort: the CLI default');
    // A task worker's `team` is its own id: it takes its project's team, an errand its opener's (my-company#490).
    const { ensureRuntimeIdentity } = await import('../src/org.ts');
    (cfg.engine.effortByTeam as Record<string, string>)['agent-company'] = 'high';
    ensureRuntimeIdentity(hq.store, { id: 'agent-company-t9', name: 'w', title: 'מפתח', project: 'agent-company', reports_to: 'ac-ceo' });
    ensureRuntimeIdentity(hq.store, { id: 'personal-t10', name: 'e', title: 'עוזר', project: null, reports_to: 'eli' });
    ensureRuntimeIdentity(hq.store, { id: 'personal-t11', name: 'h', title: 'עוזר', project: null, reports_to: 'agent-company-t9' });
    ensureRuntimeIdentity(hq.store, { id: 'mgmt-t12', name: 'm', title: 'עוזר', project: null, reports_to: 'yoav' });
    assert.deepEqual(hq.shifts.engineFor('agent-company-t9'), { model: 'claude-opus-5-5', effort: 'high' }, 'its project\'s team');
    assert.deepEqual(hq.shifts.engineFor('personal-t10'), { model: 'claude-opus-5-5', effort: 'medium' }, 'an errand: its opener\'s team');
    assert.deepEqual(hq.shifts.engineFor('personal-t11'), { model: 'claude-opus-5-5', effort: 'high' }, 'a helper of a task worker');
    assert.deepEqual(hq.shifts.engineFor('mgmt-t12'), { model: 'claude-opus-5-5' }, 'a team without one: the default');
    assert.deepEqual(hq.shifts.engineFor('eli'), { model: 'claude-opus-5-5', effort: 'medium' }, 'the lead is unchanged');
    await hq.shifts.request('eli', { reason: 'message' });
    await until(() => launcher.launches.length === 1, 'launched');
    const args = hostArgs(launcher.launches[0]!, cfg.stateDir);
    assert.equal(args.model, 'claude-opus-5-5');
    assert.equal(args.effort, 'medium');
    assert.equal(args.guard, undefined, 'the command hook, until the project is on the list');
    const lead = hq.store.db.prepare('SELECT id, project FROM identities WHERE project IS NOT NULL LIMIT 1').get() as { id: string; project: string };
    cfg.engine.hostGuard = [lead.project];
    assert.equal(hq.shifts.engineFor(lead.id).guard, 'host');
    assert.equal(hq.shifts.engineFor('eli').guard, undefined, 'only that project');
    assert.equal(hostArgs({ ...launcher.launches[0]!, guard: 'host' }, cfg.stateDir).guard, 'host');
    assert.equal(hostArgs({ ...launcher.launches[0]!, guard: 'host', provider: 'codex' }, cfg.stateDir).guard, undefined, 'Codex keeps its hooks');
    cfg.engine.hostGuard = [];
    assert.equal(args['company-mcp'], undefined, 'the stdio server, until the project is on the list');
    cfg.engine.hostMcp = [lead.project];
    assert.deepEqual([hq.shifts.engineFor(lead.id).companyMcp, hq.shifts.engineFor(lead.id).guard, hq.shifts.engineFor('eli').companyMcp], ['host', undefined, undefined], 'its own switch');
    assert.equal(hostArgs({ ...launcher.launches[0]!, companyMcp: 'host' }, cfg.stateDir)['company-mcp'], 'host');
    assert.equal(hostArgs({ ...launcher.launches[0]!, companyMcp: 'host', provider: 'codex' }, cfg.stateDir)['company-mcp'], undefined, 'Codex keeps the stdio server');
    cfg.engine.hostMcp = [];
    (cfg.engine as { effort: string | null }).effort = 'high';
    (cfg.engine as { model: string | null }).model = null;
    assert.deepEqual(hq.shifts.engineFor('yoav'), { effort: 'high' });
    assert.equal(hostArgs({ ...launcher.launches[0]!, provider: 'codex' }, cfg.stateDir).model, undefined, 'codex has its own model');
  } finally { await env.cleanup(); }
});

test('a worker with a model of its own starts on it, new and on resume; its task workers and everyone else on the general one (task 3804)', async () => {
  const { makeEnv, until } = await import('./helpers.ts');
  const { hostArgs } = await import('../src/shifts.ts');
  const { ensureRuntimeIdentity } = await import('../src/org.ts');
  const env = await makeEnv();
  try {
    const { hq, launcher, cfg } = env;
    assert.deepEqual(cfg.engine.modelByIdentity, {}, 'a config without the field: nobody has one');
    cfg.engine.model = 'claude-new-1[1m]';
    cfg.engine.modelByIdentity = { eli: 'claude-own-1' };
    ensureRuntimeIdentity(hq.store, { id: 'personal-t10', name: 'e', title: 'עוזר', project: null, reports_to: 'eli' });
    assert.deepEqual(hq.shifts.engineFor('eli'), { model: 'claude-own-1', effort: 'medium' }, 'the effort is still its team\'s');
    assert.deepEqual(hq.shifts.engineFor('personal-t10'), { model: 'claude-new-1[1m]', effort: 'medium' }, 'the worker alone');
    const start = async (who: string) => {
      const n = launcher.launches.length;
      await hq.shifts.request(who, { reason: 'message' });
      await until(() => launcher.launches.length === n + 1 && hq.shifts.current(who)?.state === 'live', `${who} is up`);
      const l = launcher.launches.at(-1)!;
      return [l.resume, hostArgs(l, cfg.stateDir).model];
    };
    assert.deepEqual(await start('eli'), [false, 'claude-own-1']);
    await hq.shifts.stop('eli-1', 'rest');
    await until(() => hq.shifts.get('eli-1')!.state === 'ended', 'ended');
    assert.deepEqual(await start('eli'), [true, 'claude-own-1']);
    assert.deepEqual(await start('amit'), [false, 'claude-new-1[1m]']);
  } finally { await env.cleanup(); }
});

test('v55 (#261): a message left delivered by a shift no longer up is read, closed with its task or its age, or waits again', () => {
  const s = new Store(':memory:');
  try {
    s.db.exec('ALTER TABLE inbox DROP COLUMN tasks'); // v57
    for (const c of ['asked_ms', 'max_ms', 'renewed_at']) s.db.exec(`ALTER TABLE leases DROP COLUMN ${c}`); // v61
    s.db.exec('ALTER TABLE probe_results DROP COLUMN dns_ms'); // v63
    s.db.exec('DROP TABLE quota_stops; ALTER TABLE wakes DROP COLUMN tries'); // v64
    s.db.exec('ALTER TABLE shifts DROP COLUMN lower_model'); // v65
    s.db.exec('ALTER TABLE shifts DROP COLUMN cli_version'); // v67
    s.db.exec('DROP TABLE answered_by_message'); // v68
    s.db.pragma('user_version = 54');
    const now = Date.now();
    const ident = s.db.prepare(`INSERT INTO identities (id, name, team_kind, lifecycle, source, updated_at) VALUES (?, ?, ?, ?, 'runtime', 0)`);
    for (const [id, kind, life] of [['eli', 'project', 'standing'], ['yoav', 'company', 'resident'], ['w', 'task', 'ephemeral']]) ident.run(id, id, kind, life);
    const shift = s.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, kind, started_at, last_event_at) VALUES (?, ?, ?, ?, 'work', ?, ?)`);
    shift.run('eli-1', 'eli', 1, 'ended', now - 9000, now - 1000); // its exit moved last_event_at past every delivery
    shift.run('eli-2', 'eli', 2, 'live', now - 900, now - 100);
    shift.run('w-1', 'w', 1, 'ended', now - 9000, now - 1000);
    s.db.prepare(`INSERT INTO tasks (title, state, identity, created_at, updated_at) VALUES ('נסגרה', 'done', 'w', 0, 0)`).run();
    const ev = s.db.prepare(`INSERT INTO events (ts, type, identity, data) VALUES (?, ?, ?, ?)`);
    ev.run(now - 9000, 'shift.state', 'eli', JSON.stringify({ shift: 'eli-1', state: 'starting' }));
    ev.run(now - 5000, 'engine.text', 'eli', JSON.stringify({ shift: 'eli-1' })); // it worked after 'went-on' only
    ev.run(now - 5000, 'engine.text', 'yoav', JSON.stringify({ shift: 'yoav-1' }));
    const msg = s.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, shift_id, delivered_at, held_by_cli, created_at)
      VALUES (?, 'yoav', ?, 'x', 'delivered', ?, ?, ?, ?)`);
    const day = 86_400_000;
    msg.run('went-on', 'eli', 'eli-1', now - 6000, 0, now - 2 * day); // read, however old
    msg.run('answered', 'eli', 'eli-1', now - 4000, 0, now - 4000);
    s.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, ref, created_at) VALUES ('ans', 'eli', 'yoav', 'y', 'handled', 'answered', ?)`).run(now - 3000);
    msg.run('unread', 'eli', 'eli-1', now - 4000, 0, now - 4000);
    msg.run('unread-old', 'eli', 'eli-1', now - 4000, 0, now - 2 * day); // a GO a week late is acted on late
    s.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, shift_id, delivered_at, created_at) VALUES (?, 'owner', 'eli', 'x', 'delivered', 'eli-1', ?, ?)`).run('his-late', now - 4000, now - 2 * day);
    s.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, shift_id, delivered_at, created_at) VALUES (?, 'owner', 'eli', 'x', 'delivered', 'eli-1', ?, ?)`).run('his-fresh', now - 4000, now - 4000);
    msg.run('held', 'eli', 'eli-1', now - 4000, 1, now - 4000);
    msg.run('live', 'eli', 'eli-2', now - 500, 0, now - 500);
    msg.run('closed', 'w', 'w-1', now - 4000, 0, now - 4000);
    s.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, delivered_at, created_at) VALUES ('his', 'eli', 'owner', 'z', 'delivered', 1, 0)`).run();
    (s as unknown as { migrate(): void }).migrate();
    assert.equal(s.schemaVersion, 69);
    const rows = Object.fromEntries((s.db.prepare(`SELECT id, state, shift_id, error FROM messages`).all() as { id: string; state: string; shift_id: string | null; error: string | null }[])
      .map((r) => [r.id, `${r.state}${r.shift_id ? `@${r.shift_id}` : ''}${r.error ? `: ${r.error}` : ''}`]));
    assert.deepEqual(rows, {
      'went-on': 'seen@eli-1', answered: 'seen@eli-1', ans: 'handled', unread: 'queued',
      'unread-old': 'failed@eli-1: נמסרה למשמרת שנגמרה בלי שנקראה, וישנה מכדי לשלוח אותה עכשיו',
      'his-late': 'failed@eli-1: לא נקראה בזמן, וישנה מכדי לשלוח אותה עכשיו', 'his-fresh': 'queued',
      held: 'queued', /* v66 */ live: 'delivered@eli-2', closed: 'failed@w-1: המשימה כבר נסגרה', his: 'delivered',
    });
  } finally { s.close(); }
});

test('v66: what waited for a resume that never delivers it is read, closed quietly, or waits again; his is never closed', () => {
  const s = new Store(':memory:');
  try {
    s.db.exec('ALTER TABLE shifts DROP COLUMN cli_version'); // v67
    s.db.exec('DROP TABLE answered_by_message'); // v68
    s.db.pragma('user_version = 65');
    const now = Date.now(), day = 86_400_000;
    const ident = s.db.prepare(`INSERT INTO identities (id, name, team_kind, lifecycle, source, updated_at) VALUES (?, ?, ?, 'standing', 'runtime', 0)`);
    for (const [id, kind] of [['eli', 'project'], ['w', 'task'], ['r', 'task']]) ident.run(id, id, kind);
    const shift = s.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, kind, started_at, last_event_at) VALUES (?, ?, ?, ?, 'work', ?, ?)`);
    for (const [id, who, state] of [['eli-1', 'eli', 'ended'], ['eli-2', 'eli', 'live'], ['w-1', 'w', 'ended'], ['r-1', 'r', 'ended']]) shift.run(id, who, Number(id.at(-1)), state, now - 9000, now - 1000);
    const task = s.db.prepare(`INSERT INTO tasks (title, state, identity, created_at, updated_at) VALUES ('משימה', ?, ?, 0, 0)`);
    task.run('done', 'w'); task.run('resting', 'r');
    s.db.prepare(`INSERT INTO events (ts, type, identity, data) VALUES (?, 'engine.text', 'eli', ?)`).run(now - 5000, JSON.stringify({ shift: 'eli-1' }));
    const msg = s.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, shift_id, delivered_at, held_by_cli, created_at)
      VALUES (?, ?, ?, 'x', ?, ?, ?, ?, ?)`);
    msg.run('reported', 'yoav', 'eli', 'delivered', 'eli-1', now - 6000, 1, now - 6000); // its exit said it was not read, whatever was worked on after it
    msg.run('assumed-read', 'yoav', 'eli', 'delivered', 'eli-1', now - 6000, 2, now - 6000);
    msg.run('assumed', 'yoav', 'eli', 'delivered', 'eli-1', now - 4000, 2, now - 4000);
    msg.run('answered', 'yoav', 'eli', 'delivered', 'eli-1', now - 6000, 1, now - 6000);
    s.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, body, state, ref, created_at) VALUES ('ans', 'eli', 'yoav', 'y', 'handled', 'answered', ?)`).run(now - 3000);
    msg.run('old', 'yoav', 'eli', 'delivered', 'eli-1', now - 4000, 1, now - 2 * day);
    msg.run('his-old', 'owner', 'eli', 'delivered', 'eli-1', now - 4000, 1, now - 2 * day);
    msg.run('close', 'hq', 'w', 'delivered', 'w-1', now - 4000, 1, now - 4000);
    msg.run('his-closed', 'owner', 'w', 'delivered', 'w-1', now - 4000, 1, now - 4000);
    msg.run('resting', 'yoav', 'r', 'delivered', 'r-1', now - 4000, 1, now - 4000);
    msg.run('up', 'yoav', 'eli', 'delivered', 'eli-2', now - 500, 1, now - 500); // that shift's end sorts it
    msg.run('seen-flagged', 'yoav', 'eli', 'seen', 'eli-1', now - 4000, 1, now - 4000);
    (s as unknown as { migrate(): void }).migrate();
    const rows = Object.fromEntries((s.db.prepare(`SELECT id, state, error FROM messages`).all() as { id: string; state: string; error: string | null }[])
      .map((r) => [r.id, `${r.state}${r.error ? `: ${r.error}` : ''}`]));
    assert.deepEqual(rows, {
      reported: 'queued', 'assumed-read': 'seen', assumed: 'queued', answered: 'seen', ans: 'handled',
      old: 'failed: נמסרה למשמרת שנגמרה בלי שנקראה, וישנה מכדי לשלוח אותה עכשיו', 'his-old': 'failed: לא נקראה בזמן, וישנה מכדי לשלוח אותה עכשיו',
      close: 'failed: המשימה כבר נסגרה', 'his-closed': 'queued', resting: 'queued', up: 'delivered', 'seen-flagged': 'seen',
    });
    assert.equal(s.db.prepare(`SELECT COUNT(*) FROM messages WHERE held_by_cli != 0 OR (state = 'queued' AND (shift_id IS NOT NULL OR delivered_at IS NOT NULL))`).pluck().get(), 0);
  } finally { s.close(); }
});
