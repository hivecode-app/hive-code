// A task's domain: open_team names it, and its page (memory/projects/<p>/domains/<d>.md) is in the worker's prompt, whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WalEntry } from '@company/shared';
import { makeEnv, until, git, repo } from './helpers.ts';
import { DOMAIN_PAGE_MAX, domainFile, domainOf } from '../src/domains.ts';

const CHARTER = '---\nproject: agent-company\nstatus: active\n---\n# The charter\n';
const PAGE = '# Notifications\n\n- Never send the same notification twice.\n';

const op = (name: string, args: Record<string, unknown>, id: string) =>
  ({ id, v: 1, ts: new Date().toISOString(), identity: 'yoav', shift: 'yoav-1', sessionId: null, op: name, args }) as WalEntry;

async function env(pages: Record<string, string> = { notifications: PAGE }) {
  const e = await makeEnv({ noStart: true, projects: { 'agent-company': CHARTER } });
  const dir = join(e.hq.memoryFiles.repoDir, 'memory/projects/agent-company/domains');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'INDEX.md'), '# Domains\n');
  writeFileSync(join(dir, '../lessons.md'), '# Lessons of agent-company\n');
  for (const [d, text] of Object.entries(pages)) writeFileSync(join(dir, `${d}.md`), text);
  await e.hq.start({ listen: false, timers: false });
  const open = (args: Record<string, unknown>, id: string) =>
    (e.hq.ingest.op(op('open_team', { name: 'Quiet hours', purpose: 'y', project: 'agent-company', ...args }, id)).result as { task: number }).task;
  const launched = async (task: number) => {
    await e.hq.scheduler.fill();
    await until(() => e.launcher.launches.some((l) => l.taskId === task), 5000, 'launch');
    const l = e.launcher.launches.find((x) => x.taskId === task)!;
    const prime = JSON.parse(readFileSync(join(e.cfg.stateDir, 'shifts', l.shiftId, 'prime.json'), 'utf8'));
    return { prompt: readFileSync(l.systemPromptFile!, 'utf8'), prime };
  };
  return { ...e, open, launched };
}

test('a task with a domain: the worker gets the page whole, last in its prompt, and no record picked by words', async () => {
  const e = await env();
  try {
    const id = e.open({ domain: 'notifications' }, 'd:1');
    assert.equal(domainOf(e.hq.scheduler.task(id)!.labels), 'notifications');
    const { prompt, prime } = await e.launched(id);
    assert.ok(prompt.includes(PAGE.trim()));
    assert.ok(prompt.includes(domainFile('agent-company', 'notifications')), 'where to write what it learned');
    assert.ok(prompt.indexOf('# The charter') < prompt.indexOf(PAGE.trim()), 'after everything shared, so the shared part stays cached');
    assert.equal(prime.topRecord, undefined);
  } finally { await e.cleanup(); }
});

test('a task without a domain gets the prompt it always had', async () => {
  const e = await env();
  try {
    const { prompt, prime } = await e.launched(e.open({}, 'd:1'));
    assert.ok(!prompt.includes('Never send the same notification twice'));
    assert.ok(!prompt.includes('/domains/'));
    assert.match(prompt.trimEnd().split('\n\n---\n\n').at(-1)!, /^# You are .*on a task team/, 'the identity is last, after the charter');
    assert.ok(prompt.includes('# The charter'));
    assert.ok(prime.topRecord, 'still picked by words');
  } finally { await e.cleanup(); }
});

test('a domain with no page is refused, with the ones there are; so is a path or a missing project', async () => {
  const e = await env();
  try {
    assert.throws(() => e.open({ domain: 'payments' }, 'd:1'), (err: any) => err.status === 400 && /notifications/.test(err.message));
    for (const [n, bad] of ['../../../company/org', 'a/b', 'INDEX', ''].entries()) {
      if (bad) assert.throws(() => e.open({ domain: bad }, `d:bad${n}`), (err: any) => err.status === 400, bad);
    }
    assert.equal(e.hq.store.db.prepare('SELECT count(*) AS n FROM tasks').get()!['n' as never], 0);
  } finally { await e.cleanup(); }
});

test('what one worker learned reaches the next one before anything is merged', async () => {
  const e = await env();
  try {
    e.hq.ingest.op(op('remember', { scope: 'project', kind: 'trap', project: 'agent-company', file: domainFile('agent-company', 'notifications'), text: '- iOS drops a badge of 0.' }, 'r:1'));
    const { prompt } = await e.launched(e.open({ domain: 'notifications' }, 'd:1'));
    assert.ok(prompt.includes('Never send the same notification twice'), 'the page itself, not only the addition');
    assert.ok(prompt.includes('iOS drops a badge of 0'));
  } finally { await e.cleanup(); }
});

test('with a remote, the page is read from main, not from a checkout left behind', async () => {
  const r = repo();
  const e = await env();
  try {
    const file = domainFile('agent-company', 'notifications');
    mkdirSync(join(r.checkout, file, '..'), { recursive: true });
    writeFileSync(join(r.checkout, file), '# Notifications\n\n- merged fact\n');
    git(r.checkout, 'add', '.'); git(r.checkout, 'commit', '--quiet', '-m', 'page'); git(r.checkout, 'push', '--quiet', 'origin', 'HEAD:main');
    writeFileSync(join(r.checkout, file), '# Notifications\n\n- stale fact\n');
    e.hq.memoryFiles.repoDir = r.checkout;
    const text = await e.hq.memoryFiles.domainPage('agent-company', 'notifications');
    assert.match(text!, /merged fact/);
  } finally { await e.cleanup(); }
});

test('a page that grew too long is cut, and says so', async () => {
  const e = await env({ notifications: `# Notifications\n${'- a line\n'.repeat(DOMAIN_PAGE_MAX)}` });
  try {
    const { prompt } = await e.launched(e.open({ domain: 'notifications' }, 'd:1'));
    assert.match(prompt, /cut at \d+ characters/);
    assert.ok(prompt.length < 60_000);
  } finally { await e.cleanup(); }
});

test('a label from outside (a GitHub issue) cannot point the page at another file', async () => {
  for (const bad of ['../../../../company/org', 'a/b', '..', 'INDEX', '']) {
    assert.equal(domainOf(JSON.stringify([`domain:${bad}`])), null, bad);
  }
  const e = await env();
  try {
    await assert.rejects(e.hq.memoryFiles.domainPage('agent-company', '../lessons'), /domain/);
    await assert.rejects(e.hq.memoryFiles.domainPage('../projects/agent-company', 'notifications'), /domain/);
  } finally { await e.cleanup(); }
});

test('a domain page is written only from its own project, or by the manager: it goes into other workers\' prompts', async () => {
  const e = await env();
  try {
    const file = domainFile('agent-company', 'notifications');
    const write = (identity: string, id: string) =>
      e.hq.ingest.op({ ...op('remember', { scope: 'project', kind: 'fact', file, text: `- from ${identity}` }, id), identity });
    assert.throws(() => write('eli', 'w:1'), (err: any) => err.status === 403 && /agent-company/.test(err.message));
    write('yoav', 'w:2');
    const { prompt } = await e.launched(e.open({ domain: 'notifications' }, 'd:1'));
    const worker = e.launcher.launches.at(-1)!.identity;
    write(worker, 'w:3');
    const page = await e.hq.memoryFiles.domainPage('agent-company', 'notifications');
    assert.ok(page!.includes('- from yoav') && page!.includes(`- from ${worker}`));
    assert.ok(!page!.includes('- from eli') && !prompt.includes('- from eli'));
  } finally { await e.cleanup(); }
});
