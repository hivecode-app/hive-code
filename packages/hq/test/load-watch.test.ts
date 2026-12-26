import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { makeEnv } from './helpers.ts';
import { busyProcs, CALM_MS, LOADED_MS, SOLVE_MS } from '../src/load-watch.ts';
import { safeCommand } from '../src/proc.ts';
import type { Usage } from '../src/resources.ts';

const TICK = 30_000;
const ORG = `
version: 1
owner: ran
owner_name: רן
owner_gender: male
manager: yoav
monitoring_lead: rotem
timezone: Asia/Bangkok
teams:
  - {id: management, kind: permanent, symbol: account_tree, lead: yoav, members: []}
  - {id: lumo, kind: project, project: lumo, symbol: bolt, lead: dana, members: []}
  - {id: apto, kind: project, project: apto, symbol: home, lead: gil, members: []}
identities:
  - {id: yoav, name: יואב, title: מנהל, symbol: explore, team: management, reports_to: ran, lifecycle: always-on, resident: true, automations: [{id: load-watch, what: עומס, enabled: true}]}
  - {id: rotem, name: רותם, title: ניטור, symbol: monitor_heart, team: management, reports_to: yoav, lifecycle: dormant}
  - {id: eli, name: אלי, title: מפתח, symbol: build, team: management, reports_to: yoav, lifecycle: dormant}
  - {id: dana, name: דנה, title: ראש צוות, symbol: bolt, team: lumo, reports_to: yoav, lifecycle: lead}
  - {id: gil, name: גיל, title: ראש צוות, symbol: home, team: apto, reports_to: yoav, lifecycle: lead}
projects:
  - {id: lumo, name: לומו, status: active, team: lumo}
  - {id: apto, name: אפטו, status: active, team: apto}
`;

const row = (over: Partial<Usage>): Usage => ({ kind: 'shift', project: 'lumo', task: null, name: 'עבודה', memMb: 300, cpuPct: 0, ...over });

async function setup(rows: Usage[]) {
  const env = await makeEnv({ org: ORG, projects: { lumo: '---\nproject: lumo\nstatus: active\ncheckouts: []\nceo: dana\n---\n', apto: '---\nproject: apto\nstatus: active\ncheckouts: []\nceo: gil\n---\n' } });
  const { hq, clock } = env;
  hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, state, started_at) VALUES ('eli-1', 'eli', 1, 'live', 1)`).run();
  const box = { load: 20, rows };
  hq.resources.units = () => ({ at: clock.t, load1: box.load, cpus: 8, rows: box.rows, paths: new Set(), containers: [] });
  hq.loadWatch.procs = async () => [
    { cgroup: 'app/company-shift@eli-1.service', pct: 190, argv: ['/usr/bin/node', '/w/node_modules/.bin/jest', '--token', 'hunter2'] },
    { cgroup: 'app/company-shift@eli-1.service/sub', pct: 90, argv: ['npm run build'] },
    { cgroup: 'app/company-shift@eli-10.service', pct: 90, argv: ['other'] },
  ];
  const run = async (ms: number) => { for (let t = 0; t < ms; t += TICK) { clock.advance(TICK); await hq.loadWatch.sweep(); } };
  const told = (to: string) => (hq.store.db.prepare(`SELECT body FROM messages WHERE to_identity = ? AND id LIKE 'load-%' ORDER BY created_at`).all(to) as { body: string }[]).map((r) => r.body);
  const all = () => (hq.store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE id LIKE 'load-%'`).get() as { n: number }).n;
  return { env, hq, clock, box, run, told, all };
}

const BUSY = [
  row({ shift: 'eli-1', unit: 'app/company-shift@eli-1.service', task: 7, cpuPct: 280 }),
  row({ kind: 'docker', name: 'lumo-db', cpuPct: 40 }),
  row({ project: 'apto', name: 'בדיקות של אפטו', kind: 'ci', cpuPct: 200 }),
  row({ kind: 'other', project: 'apto', name: 'user@1001.service', cpuPct: 700 }),
];

test('five minutes over: the lead of the project that uses the most hears once, with workers and commands and no secret', async () => {
  const { env, run, told, all } = await setup(BUSY);
  try {
    await run(LOADED_MS);
    assert.equal(all(), 0, 'the first reading over starts the clock');
    await run(TICK);
    const [body] = told('dana');
    assert.match(body!, /השרת עמוס כבר 5 דקות \(עומס 20\.0 על 8 ליבות\).*לומו: 3\.2 ליבות/);
    assert.match(body!, /- אלי \(משימה 7\): 2\.8 ליבות, `node jest`, `npm run build`\n- lumo-db: 0\.4 ליבות/);
    assert.doesNotMatch(body!, /hunter2|other|אפטו/);
    await run(SOLVE_MS - TICK);
    assert.equal(all(), 1, 'once, and nobody else');
  } finally { await env.cleanup(); }
});

test('still over 15 minutes after the lead heard: the owner hears, once; after five calm minutes a new load starts over', async () => {
  const { env, box, run, told, all } = await setup(BUSY);
  try {
    await run(LOADED_MS + TICK + SOLVE_MS);
    assert.equal(told('owner').length, 1);
    assert.match(told('owner')[0]!, /השרת עמוס כבר 20 דקות.*לומו.*אל דנה לפני 15 דקות/);
    await run(60 * 60_000);
    assert.equal(all(), 2);
    box.load = 5;
    await run(CALM_MS + TICK);
    box.load = 20;
    await run(LOADED_MS + TICK);
    assert.equal(told('dana').length, 2);
  } finally { await env.cleanup(); }
});

test('a load that drops in time tells nobody; a short dip after the message is the same load; off keeps no clock', async () => {
  const { env, hq, box, run, all } = await setup(BUSY);
  try {
    await run(LOADED_MS - TICK);
    box.load = 12; // 1.5 a cpu is maxLoad itself
    await run(TICK);
    box.load = 20;
    await run(LOADED_MS);
    assert.equal(all(), 0);
    await run(TICK);
    assert.equal(all(), 1);
    box.load = 5;
    await run(CALM_MS - TICK);
    box.load = 20;
    await run(LOADED_MS + TICK);
    assert.equal(all(), 1);
    hq.store.setToggle('yoav/load-watch', false);
    await run(TICK);
    assert.equal(hq.store.getMeta('load_watch') ?? null, null);
    hq.store.setToggle('yoav/load-watch', true);
    await run(LOADED_MS);
    assert.equal(all(), 1);
  } finally { await env.cleanup(); }
});

test('time with no readings is not time under load', async () => {
  const { env, clock, run, all } = await setup(BUSY);
  try {
    await run(TICK);
    clock.advance(60 * 60_000);
    await run(TICK);
    assert.equal(all(), 0);
  } finally { await env.cleanup(); }
});

test('hq that was down after the lead heard does not count that time against them', async () => {
  const { env, clock, run, told } = await setup(BUSY);
  try {
    await run(LOADED_MS + TICK);
    clock.advance(3 * 60 * 60_000);
    await run(SOLVE_MS - TICK);
    assert.deepEqual(told('owner'), []);
    await run(2 * TICK);
    assert.match(told('owner')[0]!, /כבר 2\d דקות.*לפני 15 דקות/);
  } finally { await env.cleanup(); }
});

test('no project explains the load: the monitoring lead hears', async () => {
  const { env, run, told } = await setup([row({ project: null, name: 'x', cpuPct: 700 })]);
  try {
    await run(LOADED_MS + TICK);
    assert.match(told('rotem')[0]!, /לא שייך לאף פרויקט/);
  } finally { await env.cleanup(); }
});

test('safeCommand shows the program and plain words, never a value', () => {
  const cases: [string[], string][] = [
    [['/usr/bin/node', '--test', '--max-old-space-size=4096', '/a/b/x.test.ts'], 'node x.test.ts'],
    [['node', '--eval', 'secret'], 'node'],
    [['npm run test:contract'], 'npm run test:contract'],
    [['flutter', 'test', 'test/a_test.dart'], 'flutter test a_test.dart'],
    [['bash', '-c', 'export KEY=abc'], 'bash'],
    [['curl', 'https://user:pw@host/x'], 'curl'],
    [['env', 'TOKEN=abc', 'x'], 'env'],
    [['tool', 'login', 'hunter'], 'tool'],
    [['mysql', '-phunter2'], 'mysql'],
    [['tool', 'AbC123xyz'], 'tool'],
    [['postgres: ran lumo [local]'], 'postgres'],
    [['sqlplus', 'scott/tiger@orcl'], 'sqlplus'],
    [['smbclient', '//srv/share', 'hunter'], 'smbclient'],
    [['curl', 'hooks.slack.com/services/T0/B0/abcdef'], 'curl'],
    [['tool', 'run', 'hunter'], 'tool run'],
    [[], ''],
  ];
  for (const [argv, want] of cases) assert.equal(safeCommand(argv), want);
});

test('busyProcs sees a process that burns CPU, with its cgroup and command', async () => {
  const p = spawn(process.execPath, ['-e', 'for(;;);'], { stdio: 'ignore' });
  try {
    const mine = (await busyProcs(500)).find((x) => x.argv.includes('for(;;);'));
    assert.ok(mine && mine.pct >= 5);
  } finally { p.kill('SIGKILL'); }
});
