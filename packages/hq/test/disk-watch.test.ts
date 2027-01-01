// task-382: the disk at 80% (task 2741) is cleaned at once; at 92% after the cleaning it becomes one urgent item with the biggest consumers.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv as make } from './helpers.ts';
import { consumersCmd, localPaths, parseConsumers, parseBytes, type Machine } from '../src/disk-watch.ts';

// Each hq here runs (noStart: false): it is closed at the end, or its timers keep the run up (an incident wakes the manager).
const envs: Awaited<ReturnType<typeof make>>[] = [];
const makeEnv = async (...a: Parameters<typeof make>) => { const e = await make(...a); envs.push(e); return e; };
after(async () => { for (const e of envs) await e.cleanup(); });

const ORG = (on: boolean) => `
version: 1
owner: ran
owner_name: רן
owner_gender: male
manager: yoav
monitoring_lead: rotem
timezone: Asia/Bangkok
teams:
  - {id: management, kind: permanent, symbol: account_tree, lead: yoav, members: []}
identities:
  - id: yoav
    name: יואב
    title: מנהל החברה
    symbol: explore
    team: management
    reports_to: ran
    lifecycle: always-on
    resident: true
    automations:
      - {id: disk-watch, what: דיסק מלא, enabled: ${on}}
`;
const MIN = 60_000;

function fake(name: string, pcts: number[], log: string[]): Machine {
  let i = 0;
  return {
    name,
    usage: async () => ({ pct: pcts[Math.min(i, pcts.length - 1)]!, freeMb: 900 }),
    clean: async (closed) => { log.push(`clean ${name} closed=${closed.join(',')}`); i++; return { freed: 5 * 1024 ** 3, steps: [] }; },
    consumers: async () => [{ name: 'docker images', bytes: 55 * 1024 ** 3 }, { name: '/tmp', bytes: 7 * 1024 ** 3 }],
  };
}

test('מתחת ל-80%: לא נוגעים בכלום', async () => {
  const { hq } = await makeEnv({ org: ORG(true), noStart: false });
  const log: string[] = [];
  hq.diskWatch.machines = () => [fake('local', [79], log)];
  await hq.diskWatch.sweep();
  assert.deepEqual(log, []);
  assert.equal(hq.inbox.open().filter((i) => i.kind === 'incident').length, 0);
});

test('80%: ניקוי מיידי, ואם ירד אין פריט; לא יותר מפעם ב-30 דקות', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(true), noStart: false });
  const log: string[] = [];
  hq.diskWatch.machines = () => [fake('local', [80, 70, 82, 82], log)];
  await hq.diskWatch.sweep();
  assert.equal(log.length, 1);
  assert.equal(hq.inbox.open().filter((i) => i.kind === 'incident').length, 0);
  clock.t += 5 * MIN;
  await hq.diskWatch.sweep();
  assert.equal(log.length, 1, 'עוד לא עברו 30 דקות');
  clock.t += 30 * MIN;
  await hq.diskWatch.sweep();
  assert.equal(log.length, 2);
});

test('92% גם אחרי הניקוי: פריט דחוף אחד עם הצרכנים הגדולים, לא כפול', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(true), noStart: false });
  const log: string[] = [];
  hq.diskWatch.machines = () => [fake('local', [96, 94], log)];
  await hq.diskWatch.sweep();
  clock.t += 5 * MIN;
  await hq.diskWatch.sweep();
  const items = hq.inbox.open().filter((i) => i.kind === 'incident');
  assert.equal(items.length, 1);
  assert.equal(items[0]!.urgency, 'urgent');
  assert.match(items[0]!.title, /94%/);
  assert.match(items[0]!.body, /55\.0GB · docker images/);
});

test('92%: גם הבעלים של האוטומציה מקבל הודעה דחופה (משימה 1531), ושוב פעם אחת ב-97%', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(true), noStart: false });
  const log: string[] = [];
  let pct = 94;
  const m = fake('local', [94], log);
  hq.diskWatch.machines = () => [{ ...m, usage: async () => ({ pct, freeMb: 900 }) }];
  const told = () => hq.mailbox.list('yoav').filter((x) => x.from_identity === 'hq' && x.id.startsWith('disk-local-'));
  await hq.diskWatch.sweep();
  assert.equal(told().length, 1);
  assert.equal(told()[0]!.priority, 'now');
  assert.match(told()[0]!.body, /94%[\s\S]*55\.0GB · docker images[\s\S]*97%/);
  clock.t += 5 * MIN;
  await hq.diskWatch.sweep();
  assert.equal(told().length, 1, 'not again at the same level the same day');
  pct = 98;
  clock.t += 5 * MIN;
  await hq.diskWatch.sweep();
  assert.equal(told().length, 2);
  assert.equal(hq.inbox.open().filter((i) => i.kind === 'incident').length, 2);
});

test('localPaths: ה-worktree_dir של כל אמנה, הגיבויים ו-hq.db, רק מה שקיים; consumersCmd מצטט אותם', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const d = mkdtempSync(join(tmpdir(), 'lp-'));
  try {
    mkdirSync(join(d, 'company', 'projects'), { recursive: true });
    mkdirSync(join(d, "it's", '.wt'), { recursive: true });
    mkdirSync(join(d, 'state', 'backups'), { recursive: true });
    writeFileSync(join(d, 'company', 'projects', 'p.md'), `---\nproject: p\nstatus: active\ncheckouts:\n  - path: ${join(d, "it's")}\nworktree_dir: .wt\n---\n`);
    const paths = localPaths(join(d, 'company'), join(d, 'state'));
    assert.deepEqual(paths.sort(), [join(d, "it's", '.wt'), join(d, 'state', 'backups')].sort());
    assert.ok(consumersCmd(paths).includes(`'${join(d, "it")}'\\''s/.wt'`));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('כבוי: לא קוראים ולא מנקים', async () => {
  const { hq } = await makeEnv({ org: ORG(false), noStart: false });
  const log: string[] = [];
  hq.diskWatch.machines = () => [fake('local', [99], log)];
  await hq.diskWatch.sweep();
  assert.deepEqual(log, []);
});

test('צומת שלא עונה לא מפיל את הבדיקה של השאר', async () => {
  const { hq } = await makeEnv({ org: ORG(true), noStart: false });
  const log: string[] = [];
  const dead: Machine = { name: 'n2', usage: async () => { throw new Error('down'); }, clean: async () => { throw new Error(); }, consumers: async () => [] };
  hq.diskWatch.machines = () => [dead, fake('local', [90, 60], log)];
  await hq.diskWatch.sweep();
  assert.equal(log.length, 1);
});

test('parseConsumers: du ו-docker, הגדול קודם', () => {
  const rows = parseConsumers('2048\t/tmp\n10\t/home/x/.cache\ndocker\tImages\t55.2GB\ndocker\tBuild Cache\t43GB\n');
  assert.deepEqual(rows.map((r) => r.name), ['docker images', 'docker build cache', '/tmp', '/home/x/.cache']);
  assert.equal(parseBytes('512MB'), 512 * 1024 ** 2);
});

test('צומת ב-93%: הניקוי והפריט על שמו, וניקוי שנכשל נאמר בגוף הפריט', async () => {
  const { hq } = await makeEnv({ org: ORG(true), noStart: false });
  const m = fake('n2', [93], []);
  m.clean = async () => { throw new Error('boom'); };
  hq.diskWatch.machines = () => [m];
  await hq.diskWatch.sweep();
  await hq.diskWatch.sweep();
  const items = hq.inbox.open().filter((i) => i.kind === 'incident');
  assert.equal(items.length, 1);
  assert.match(items[0]!.title, /n2/);
  assert.match(items[0]!.body, /נכשל/);
});

test('remoteMachine: df, והניקוי עם רשימה ב-quoting', async () => {
  const { remoteMachine } = await import('../src/disk-watch.ts');
  const cmds: string[] = [];
  const r = remoteMachine('n2', async (c) => { cmds.push(c); return c.startsWith('df') ? '94% 812M\n' : '{"freed":1,"steps":[]}\n'; });
  assert.deepEqual(await r.usage(), { pct: 94, freeMb: 812 });
  await r.clean([3, 7]);
  assert.match(cmds[1]!, /--closed-tasks '3,7'/);
});

test('disk_clean "company": the cleaning is told to stay inside the company, and frees nothing it cannot name', async () => {
  const { cleanArgs, cleanResult, remoteMachine } = await import('../src/disk-watch.ts');
  assert.ok(cleanArgs([3], 'company').includes('--company-only'));
  assert.ok(!cleanArgs([3], 'machine').includes('--company-only'));
  assert.deepEqual(cleanResult('{"removed":["a"]}\n'), { freed: 0, steps: [{ name: 'company', freed: 0, note: 'a' }] });
  const cmds: string[] = [];
  await remoteMachine('n2', async (c) => { cmds.push(c); return '{"removed":[]}\n'; }, 'company').clean([3]);
  assert.match(cmds[0]!, /--company-only/);
});

test('the whole machine is cleaned only where hq.config.json says so: not by default, and not on a value nobody knows', async () => {
  const { readFileSync } = await import('node:fs');
  const e = await makeEnv({ noStart: true });
  assert.equal(e.hq.cfg.diskClean, 'company');
  const { cleanArgs, remoteMachine } = await import('../src/disk-watch.ts');
  assert.ok(cleanArgs([3], undefined as never).includes('--company-only'));
  assert.ok(cleanArgs([3], 'Machine' as never, true).includes('--company-only'), 'a typing mistake cleans less, not more');
  assert.ok(!cleanArgs([3], 'company', true).includes('--volumes'));
  const cmds: string[] = [];
  await remoteMachine('n2', async (c) => { cmds.push(c); return '{"removed":[]}\n'; }).clean([3]);
  assert.match(cmds[0]!, /--company-only/, 'a node, with nothing said');
  // The daily timer runs the script itself, without hq.
  assert.match(readFileSync(new URL('../../../deploy/agent-company-disk-clean.service', import.meta.url), 'utf8'), /^ExecStart=.*disk-clean\.mjs .*--as-configured/m);
  assert.match(readFileSync(new URL('../../../scripts/install.sh', import.meta.url), 'utf8'), /^c\.diskClean \?\?= 'company';$/m);
});

test('docker volumes נמחקים בשרת, ולא בלפטופ (node שהוא portable) (משימה 3730)', async () => {
  const { DiskWatch } = await import('../src/disk-watch.ts');
  const cmds: Record<string, string> = {};
  const node = (name: string, portable?: boolean) => ({ def: { name, portable }, exec: async (c: string) => { cmds[name] = c; return '{"freed":0,"steps":[]}'; } });
  const hq = { cfg: { stateDir: '/tmp', companyDir: '/tmp', diskClean: 'machine' }, nodes: { list: [node('ci-host2'), node('laptop', true)] } } as unknown as ConstructorParameters<typeof DiskWatch>[0];
  for (const m of new DiskWatch(hq).machines().filter((x) => x.name !== 'local')) await m.clean([3]);
  assert.match(cmds['ci-host2']!, / --volumes /);
  assert.doesNotMatch(cmds.laptop!, /--volumes/);
});

test('80%: /tmp של משימה שנסגרה לפני יותר משעתיים נשלח לניקוי, שנסגרה עכשיו לא (#527)', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(true), noStart: false });
  const add = (state: string, at: number) => Number(hq.store.db.prepare(`INSERT INTO tasks (title, state, created_at, updated_at) VALUES ('x', ?, 0, ?)`).run(state, at).lastInsertRowid);
  const old = add('done', clock.t - 3 * 60 * MIN);
  add('done', clock.t - 30 * MIN);
  add('running', clock.t - 3 * 60 * MIN);
  const log: string[] = [];
  hq.diskWatch.machines = () => [fake('local', [88, 70], log)];
  await hq.diskWatch.sweep();
  assert.deepEqual(log, [`clean local closed=${old}`]);
});

test('סף אחד: hq מנקה מאותו אחוז שהסקריפט רואה בו לחץ, 80% כמו בדיקת הניטור (משימה 2741)', async () => {
  const { CLEAN_AT } = await import('../src/disk-watch.ts');
  const { PRESSED_AT } = await import('../../../scripts/disk-clean.mjs');
  assert.equal(CLEAN_AT, PRESSED_AT);
  assert.equal(CLEAN_AT, 80);
});

test('a node over the threshold: the worktrees no task holds there go before the generic cleaning, and only on that machine', async () => {
  const { hq } = await makeEnv({ org: ORG(true), noStart: false });
  const log: string[] = [];
  hq.leftovers.sweepNode = async (name) => { log.push(`leftovers ${name}`); return null; };
  hq.diskWatch.machines = () => [fake('n2', [85, 70], log), fake('n3', [50], log)];
  await hq.diskWatch.sweep();
  assert.deepEqual(log, ['leftovers n2', 'clean n2 closed=']);
});

test('a node whose leftovers\' sweep hangs is cleaned all the same', async () => {
  const { hq } = await makeEnv({ org: ORG(true), noStart: false });
  const log: string[] = [];
  hq.leftovers.sweepNode = () => new Promise(() => {});
  hq.diskWatch.leftoversWaitMs = 20;
  hq.diskWatch.machines = () => [fake('n2', [95, 94], log)];
  await hq.diskWatch.sweep();
  assert.deepEqual(log, ['clean n2 closed=']);
  assert.equal(hq.inbox.open().filter((i) => i.kind === 'incident').length, 1, 'and the alert comes');
});
