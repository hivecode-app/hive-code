// The company's checkout follows origin/main (company-sync.ts): a merged contract change reaches a new shift's prompt by
// itself, and anything local in the checkout stops the move and is told.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { WalEntry } from '@company/shared';
import { recordPrMerged } from '../src/merged.ts';
import { FAIL_NOTIFY_AFTER, runCheck, TOGGLE } from '../src/company-sync.ts';
import { RemoteWorkspaces } from '../src/nodes.ts';
import { git, makeEnv, ORG_YAML, until } from './helpers.ts';

/** COMPANY_HOME as a checkout of a bare origin, and a second clone where PRs are merged from. */
async function env(check: (home: string) => Promise<string | null> = async () => null) {
  const e = await makeEnv({ noStart: true, deps: { contractCheck: check } });
  const home = e.dir;
  const outside = mkdtempSync(join(tmpdir(), 'company-origin-'));
  const origin = join(outside, 'origin.git');
  const other = join(outside, 'other');
  writeFileSync(join(home, 'company', 'company.md'), '# The company\n');
  writeFileSync(join(home, 'company', 'directives.md'), '# Directives\n');
  writeFileSync(join(home, 'memory', 'README.md'), '# Memory\n');
  git(home, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(join(home, '.git', 'info', 'exclude'), '/*\n!/company\n!/memory\n/company/local\n');
  git(home, 'add', '.');
  git(home, 'commit', '--quiet', '-m', 'Set up the company');
  git(outside, 'clone', '--quiet', '--bare', home, origin);
  git(home, 'remote', 'add', 'origin', origin);
  git(outside, 'clone', '--quiet', origin, other);
  await e.hq.start({ listen: false, timers: false });
  const merge = (file: string, text: string) => {
    mkdirSync(join(other, file, '..'), { recursive: true });
    writeFileSync(join(other, file), text);
    git(other, 'add', '-f', '.');
    git(other, 'commit', '--quiet', '-m', `change ${file}`);
    git(other, 'push', '--quiet', 'origin', 'HEAD:main');
    return git(other, 'rev-parse', 'HEAD');
  };
  const told = () => (e.hq.store.db.prepare(`SELECT id, body FROM messages WHERE id LIKE 'company-sync-%' AND to_identity = 'yoav' ORDER BY rowid`).all() as { id: string; body: string }[]);
  return { ...e, home, merge, told, head: () => git(home, 'rev-parse', 'HEAD'),
    async cleanup() { await e.cleanup(); rmSync(outside, { recursive: true, force: true }); } };
}

test('a directive merged to the company repo is in the prompt of the next shift, with nothing done by hand', async () => {
  const e = await env();
  try {
    e.hq.mailbox.tell({ to: 'yoav', body: 'hi' });
    await until(() => e.launcher.launches.length > 0, 5000, 'the manager to run');
    const live = e.launcher.launches[0]!;
    const sha = e.merge('company/directives.md', '# Directives\n\n## dir-0012 · A task that is already done\n');
    recordPrMerged(e.hq.store, { repo: 'company', number: 2, title: 'dir-0012', project: null, by: 'yoav' });
    await until(() => e.head() === sha, 5000, 'the checkout to move');
    await e.hq.companySync.sync();

    e.hq.ingest.op({ id: 'y:1', v: 1, ts: new Date().toISOString(), identity: 'yoav', shift: 'yoav-1', sessionId: null, op: 'open_team',
      args: { name: 'New', purpose: 'y', project: 'agent-company' } } as WalEntry);
    await e.hq.scheduler.fill();
    await until(() => e.launcher.launches.some((l) => l.taskId != null), 5000, 'launch');
    const l = e.launcher.launches.find((x) => x.taskId != null)!;
    assert.match(readFileSync(l.systemPromptFile!, 'utf8'), /dir-0012/);
    assert.deepEqual(e.told(), []);
    assert.equal(e.launcher.hosts.get(live.shiftId)!.closed, false, 'the shift that ran goes on');
  } finally { await e.cleanup(); }
});

test('org.yaml that changed is loaded without a restart, after the check; a memory commit keeps everything', async () => {
  const checked: string[] = [];
  const e = await env(async (home) => { checked.push(git(home, 'rev-parse', 'HEAD')); return null; });
  try {
    const sha = e.merge('company/org.yaml', `${ORG_YAML}  - {id: dana, name: דנה, title: כותבת, symbol: edit, team: personal, reports_to: eli, lifecycle: dormant}\n`);
    assert.equal(e.hq.identityExists('dana'), false);
    const r = await e.hq.companySync.sync();
    assert.equal(r.state, 'advanced');
    assert.equal(r.restart, undefined);
    assert.deepEqual(checked, [sha]);
    assert.equal(e.hq.identityExists('dana'), true);
    assert.equal((await e.hq.companySync.sync()).state, 'current');
    assert.equal(checked.length, 1, 'the same commit is not checked every round');
  } finally { await e.cleanup(); }
});

test('org.yaml values hq reads only at start: the manager hears that hq needs a restart, once', async () => {
  const e = await env();
  try {
    e.merge('company/org.yaml', ORG_YAML.replace('monitoring_lead: rotem', 'monitoring_lead: eli'));
    assert.equal((await e.hq.companySync.sync()).restart, true);
    e.merge('memory/a.md', 'a\n');
    await e.hq.companySync.sync();
    assert.equal(e.told().length, 1);
    assert.match(e.told()[0]!.body, /systemctl --user restart agent-company-hq/);
  } finally { await e.cleanup(); }
});

test('a local change: the checkout does not move, the change stays, and the manager hears it once per contract change', async () => {
  const e = await env();
  try {
    const before = e.head();
    const local = '# The company\n\nedited here\n';
    writeFileSync(join(e.home, 'company', 'company.md'), local);
    await e.hq.companySync.sync();
    assert.deepEqual(e.told(), [], 'nothing waits, nothing to say');

    e.merge('company/directives.md', '# Directives\n\n## dir-0012\n'); // another file: git alone would have moved
    const r = await e.hq.companySync.sync();
    assert.equal(r.state, 'blocked');
    assert.equal(e.head(), before);
    assert.equal(readFileSync(join(e.home, 'company', 'company.md'), 'utf8'), local);
    assert.equal(e.told().length, 1);
    assert.match(e.told()[0]!.body, /company\/company\.md/);

    e.merge('memory/open.md', 'registry\n');
    await e.hq.companySync.sync();
    assert.equal(e.told().length, 1, 'a memory commit is not a new problem');
    const sha = e.merge('company/directives.md', '# Directives\n\n## dir-0013\n');
    await e.hq.companySync.sync();
    assert.equal(e.told().length, 2, 'another contract change waits');

    git(e.home, 'stash', 'push', '--quiet', '-m', 'aside');
    assert.equal((await e.hq.companySync.sync()).state, 'advanced');
    assert.equal(e.head(), sha);
  } finally { await e.cleanup(); }
});

test('commits of its own, another branch, and a file git would overwrite: each stops the move and is told', async () => {
  const e = await env();
  try {
    const start = e.head();
    const blocked = async (what: RegExp) => {
      const head = e.head();
      const r = await e.hq.companySync.sync();
      assert.equal(r.state, 'blocked');
      assert.equal(e.head(), head);
      assert.match(r.reason!, what);
    };
    // Ignored by git, so `git status` is clean and a plain merge would overwrite it.
    mkdirSync(join(e.home, 'company', 'local'));
    writeFileSync(join(e.home, 'company', 'local', 'x.env'), 'mine\n');
    e.merge('company/local/x.env', 'theirs\n');
    await blocked(/git סירב/);
    assert.equal(readFileSync(join(e.home, 'company', 'local', 'x.env'), 'utf8'), 'mine\n');

    git(e.home, 'checkout', '--quiet', '-b', 'side');
    await blocked(/`side`/);
    git(e.home, 'checkout', '--quiet', '--detach');
    await blocked(/מנותק/);
    git(e.home, 'checkout', '--quiet', 'main');
    git(e.home, 'commit', '--quiet', '--allow-empty', '-m', 'local');
    await blocked(/commits שלא ב-`origin\/main`/);
    assert.notEqual(e.head(), start);
    assert.equal(e.told().length, 3, 'the wrong branch and the detached head are one problem');
  } finally { await e.cleanup(); }
});

test('a merged contract that fails the check: told once, org.yaml is not loaded, and the fix is loaded by itself', async () => {
  let errors: string | null = 'company/org.yaml: bad';
  const e = await env(async () => errors);
  try {
    e.merge('company/org.yaml', ORG_YAML.replace(/ {2}- \{id: amit.*\n/, ''));
    const r = await e.hq.companySync.sync();
    assert.equal(r.state, 'invalid');
    assert.equal(e.hq.board().some((i) => i.id === 'amit'), true, 'the team as it was');
    e.merge('memory/a.md', 'a\n');
    await e.hq.companySync.sync();
    assert.equal(e.told().length, 1);
    assert.match(e.told()[0]!.body, /org\.yaml: bad/);
    errors = null;
    e.merge('company/company.md', '# The company, fixed\n');
    assert.equal((await e.hq.companySync.sync()).state, 'advanced');
    assert.equal(e.hq.board().some((i) => i.id === 'amit'), false);
  } finally { await e.cleanup(); }
});

test('a check that did not run is not a broken contract: tried again next round, told only when it keeps failing', async () => {
  let fails = 1;
  const e = await env(async () => { if (fails-- > 0) throw new Error('timed out'); return null; });
  try {
    e.merge('company/org.yaml', ORG_YAML.replace(/ {2}- \{id: amit.*\n/, ''));
    await assert.rejects(e.hq.companySync.sync(), /timed out/);
    assert.deepEqual(e.told(), []);
    await e.hq.companySync.sync();
    assert.equal(e.hq.board().some((i) => i.id === 'amit'), false, 'loaded on the next round');

    e.hq.reloadContract = () => { throw new Error('cannot load'); };
    e.merge('company/company.md', '# Again\n');
    for (let i = 0; i < FAIL_NOTIFY_AFTER + 1; i++) await assert.rejects(e.hq.companySync.sync(), /cannot load/);
    assert.equal(e.told().length, 1);
    assert.match(e.told()[0]!.body, /cannot load/);
  } finally { await e.cleanup(); }
});

test('a round does not settle for a fetch that began before it', async () => {
  const e = await env();
  try {
    const { memoryFiles, companySync } = e.hq;
    const run = memoryFiles.run;
    let fetched = () => {};
    const done = new Promise<void>((r) => { fetched = r; });
    let release = () => {};
    const hold = new Promise<void>((r) => { release = r; });
    let first = true;
    memoryFiles.run = async (cmd, args, cwd) => {
      const out = await run(cmd, args, cwd);
      if (args[0] === 'fetch' && first) { first = false; fetched(); await hold; }
      return out;
    };
    const early = memoryFiles.fetch();
    await done;
    const sha = e.merge('company/directives.md', '# Directives\n\n## dir-0012\n');
    const round = companySync.sync();
    setTimeout(release, 200);
    assert.equal((await round).head, sha);
    await early;
  } finally { await e.cleanup(); }
});

test('off, setup pending and no remote do nothing; `company sync` works with the switch off; a dead remote is told after a few rounds', async () => {
  const e = await env();
  try {
    const sha = e.merge('company/directives.md', '# Directives\n\n## dir-0012\n');
    e.hq.store.setToggle(TOGGLE, false);
    assert.equal((await e.hq.companySync.sync()).state, 'off');
    assert.notEqual(e.head(), sha);
    assert.equal((await e.hq.companySync.sync(true)).state, 'advanced');
    e.hq.store.setToggle(TOGGLE, true);

    git(e.home, 'remote', 'set-url', 'origin', join(e.home, 'gone.git'));
    for (let i = 0; i < FAIL_NOTIFY_AFTER + 1; i++) await assert.rejects(e.hq.companySync.sync());
    assert.equal(e.told().length, 1);
    git(e.home, 'remote', 'remove', 'origin');
    assert.equal((await e.hq.companySync.sync()).state, 'none');
    writeFileSync(join(e.home, 'company', 'org.yaml'), `setup: pending\n${ORG_YAML}`);
    assert.equal((await e.hq.companySync.sync()).reason, 'setup is pending');
  } finally { await e.cleanup(); }
});

test('calls during a round share one more round, which sees what was merged meanwhile', async () => {
  let sha = '';
  let rounds = 0;
  const e = await env(async () => { if (++rounds === 1) sha = e.merge('company/directives.md', '# Directives\n\n## dir-0013\n'); return null; });
  try {
    e.merge('company/directives.md', '# Directives\n\n## dir-0012\n');
    const s = e.hq.companySync;
    const [, b, c] = await Promise.all([s.sync(), s.sync(), s.sync()]);
    assert.equal(b, c);
    assert.equal(b.head, sha);
    assert.equal(rounds, 2);
  } finally { await e.cleanup(); }
});

test('a node is sent the commit the checkout moved to', async () => {
  const e = await env();
  try {
    const sha = e.merge('company/directives.md', '# Directives\n\n## dir-0012\n');
    const ws = new RemoteWorkspaces({} as never, e.cfg.companyHome, '/engine');
    assert.notEqual(await ws.companySha(), sha);
    await e.hq.companySync.sync();
    assert.equal(await ws.companySha(), sha);
  } finally { await e.cleanup(); }
});

test('runCheck: the real contract check passes the starter, and gives the errors of a broken one without its warnings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'company-check-'));
  try {
    cpSync(resolve(import.meta.dirname, '../../../starter'), dir, { recursive: true });
    assert.equal(await runCheck(dir), null);
    writeFileSync(join(dir, 'memory', 'broken.md'), '[x](nowhere.md)\n');
    const errors = await runCheck(dir);
    assert.match(errors!, /nowhere\.md/);
    assert.doesNotMatch(errors!, /^warn/m);
    const script = join(dir, 'check.mjs');
    for (const dies of ["process.kill(process.pid, 'SIGKILL'); setInterval(() => {}, 1000);", "throw new Error('no yaml');"]) {
      writeFileSync(script, dies);
      await assert.rejects(runCheck(dir, script), /did not run/, dies);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
