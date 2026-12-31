// "Done" with proof (task-proof.ts): what must be true at the end, what the worker says about it, and what hq checks before it closes a task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WalEntry } from '@company/shared';
import { charter, git, makeEnv, repo, until } from './helpers.ts';
import { ownerCompletions } from '../src/owner-completions.ts';
import { TaskCatalog } from '../src/task-product.ts';
import { proofLines, taskProof } from '../src/task-proof.ts';
import { MODEL_FRESH } from '../src/shifts.ts';
import { buildTools, languageProblem, validateArgs } from '../../mcp-company/src/tools.ts';

const PR = 'https://github.com/hive-owner/proj/pull/7';
let n = 0;

async function env() {
  const r = repo();
  const asked: string[] = [];
  /** What GitHub answers, by path; an Error is thrown. */
  const github = new Map<string, unknown>();
  const e = await makeEnv({ noStart: true, projects: { proj: charter(r.checkout) }, deps: { ghApi: async (args) => {
    asked.push(args[0]!);
    const key = args[0]!.includes('/commits/') ? 'commit' : args[0]!;
    const a = github.get(key);
    if (a instanceof Error) throw a;
    if (a === undefined) throw new Error('error connecting to api.github.com');
    return JSON.stringify(a);
  } } });
  await e.hq.start({ listen: false, timers: false });
  const op = (identity: string, name: string, args: Record<string, unknown>) => {
    const id = `p:${++n}`;
    return { ...e.hq.ingest.op({ id, v: 1, ts: new Date().toISOString(), identity, shift: `${identity}-1`, sessionId: null, op: name, args } as WalEntry), id };
  };
  const open = (args: Record<string, unknown> = {}) => op('yoav', 'open_team', { name: 'תמונות בצ\'אט', purpose: 'THE BRIEF', project: 'proj', ...args }).result as { task: number; warning?: string };
  /** Opens it and waits for its worker. */
  const start = async (args: Record<string, unknown> = {}) => {
    const id = open(args).task;
    await e.hq.scheduler.fill();
    await until(() => e.hq.scheduler.task(id)!.state === 'running', 5000, 'running');
    const t = e.hq.scheduler.task(id)!, worker = t.identity!;
    /** status done; what came of it: 'done', or the message that came back. */
    const done = async (a: Record<string, unknown> = {}): Promise<string> => {
      const r = op(worker, 'status', { state: 'done', decisions: [], summary: 'תמונות עולות גם מהטלפון', ...a });
      await until(() => e.hq.scheduler.task(id)!.state === 'done' || !!e.hq.mailbox.get(`${r.id}-unproven`), 5000, 'an answer to done');
      return e.hq.mailbox.get(`${r.id}-unproven`)?.body ?? 'done';
    };
    const commit = () => { writeFileSync(join(t.worktree!, 'a.txt'), `${++n}`); git(t.worktree!, 'add', '.'); git(t.worktree!, 'commit', '--quiet', '-m', 'work'); };
    return { id, worker, dir: t.worktree!, done, commit, proof: () => taskProof(e.hq.store, id), state: () => e.hq.scheduler.task(id)!.state };
  };
  return { ...e, checkout: r.checkout, open, start, op, github, asked, cleanup: async () => { await e.cleanup(); r.cleanup(); } };
}

test('open_team: no end is a warning and not a block; more than three keep the first three', async () => {
  const e = await env();
  try {
    const source = { source_kind: 'rule', source: 'r', goal: 'g' };
    assert.match(e.open(source).warning!, /without `done_when`/);
    assert.equal(e.open({ ...source, done_when: ['תמונה מהטלפון מופיעה'] }).warning, undefined);
    assert.equal(e.open({ proposal: true }).warning, undefined);
    const many = e.open({ ...source, done_when: ['א', 'ב', ' ', 'ג', 'ד'] });
    assert.match(many.warning!, /first 3/);
    assert.match(e.open().warning!, /`source`.*`done_when`/, 'both warnings');
    const bare = e.open({ ...source, ref: 'o/r#1' });
    assert.equal(e.open({ ref: 'o/r#1', done_when: ['א'] }).warning, undefined, 'the same ticket fills in what was missing');
    e.open({ ref: 'o/r#1', done_when: ['ב'] });
    e.op('yoav', 'close_team', { team: `t${bare.task}` });
    assert.deepEqual(taskProof(e.hq.store, bare.task)!.checks.map((c) => c.text), ['א'], 'and does not replace it');
  } finally { await e.cleanup(); }
});

test('the end is in the task\'s message and never in the system prompt', async () => {
  const e = await env();
  try {
    const t = await e.start({ done_when: ['תמונה מהטלפון מופיעה'] });
    const l = e.launcher.launches.find((x) => x.taskId === t.id)!;
    const body = e.hq.mailbox.list(t.worker).find((m) => m.id.startsWith(`task-${t.id}-`))!.body;
    assert.match(body, /THE BRIEF[\s\S]*\*\*Done when:\*\*\n1\. תמונה מהטלפון מופיעה\n/);
    assert.ok(!body.includes('No code in this task'));
    assert.ok(!readFileSync(l.systemPromptFile!, 'utf8').includes('תמונה מהטלפון'));
  } finally { await e.cleanup(); }
});

test('a task that a safeguards\' stop took out of its conversation starts again without its brief, nor what quotes it', async () => {
  const e = await env();
  try {
    const t = await e.start({ done_when: ['THE END'], source_kind: 'goal', source: 'THE SOURCE', goal: 'THE GOAL', no_code: true });
    const sent = () => e.hq.mailbox.list(t.worker).filter((m) => m.id.startsWith(`task-${t.id}-`)).map((m) => m.body);
    assert.match(sent().join(), /THE BRIEF[\s\S]*THE END[\s\S]*THE SOURCE/, 'the first time it has all of it');
    const before = new Set(sent());
    await e.hq.shifts.stop(e.hq.scheduler.task(t.id)!.shift_id!, 'rest');
    await until(() => e.hq.scheduler.task(t.id)!.state !== 'running', 5000, 'its run is over');
    // The conversation that was stopped: a shift of the task that ended for that (fresh-conversation.ts).
    e.hq.store.db.prepare(`INSERT INTO shifts (id, identity, shift_no, task_id, state, kind, end_reason, started_at) VALUES (?, ?, 0, ?, 'ended', 'work', ?, 1)`).run(`${t.worker}-0`, t.worker, t.id, MODEL_FRESH);
    e.hq.store.db.prepare(`UPDATE tasks SET state = 'queued' WHERE id = ?`).run(t.id);
    e.clock.advance(3600_000); // past the backoff of a restart
    await e.hq.scheduler.fill();
    await until(() => sent().some((b) => !before.has(b)), 5000, 'the message of the next run');
    const again = sent().find((b) => !before.has(b))!;
    assert.doesNotMatch(again, /THE BRIEF|THE END|THE SOURCE|THE GOAL|תמונות בצ/);
    assert.match(again, /No code in this task[\s\S]*1 condition\(s\) are recorded[\s\S]*ask whoever opened the task/, 'how it closes, it still hears');
    await until(() => e.hq.scheduler.task(t.id)!.state === 'running', 5000, 'it runs again');
    const back = await t.done({});
    assert.match(back, /was not closed[\s\S]*1\. \(text left out\)[\s\S]*ask whoever opened the task/);
    assert.doesNotMatch(back, /THE END/, 'nor does the refusal to close quote it');
    assert.equal(await t.done({ proof: [{ proven: true, how: 'x' }] }), 'done');
  } finally { await e.cleanup(); }
});

test('what is missing from the proof comes back, and "not proven" closes', async () => {
  const e = await env();
  try {
    const t = await e.start({ done_when: ['תמונה מופיעה', 'גם בלי קליטה'] });
    const back = await t.done({ proof: [{ proven: true, how: 'שלחתי תמונה' }] });
    assert.match(back, /was not closed[\s\S]*`proof` does not say about:\n {2}2\. גם בלי קליטה\n/);
    assert.ok(!back.includes('1. תמונה'));
    assert.equal(t.state(), 'running');
    assert.match(await t.done({ proof: [{ proven: true }, { proven: false }] }), /1\. תמונה מופיעה/, 'proven with no word on how');
    assert.equal(await t.done({ proof: [{ proven: true, how: 'שלחתי תמונה' }, { proven: false, how: 'אין מכשיר' }], not_checked: ['טלפון אמיתי'] }), 'done');
    assert.deepEqual(t.proof(), { checks: [{ text: 'תמונה מופיעה', proven: true, how: 'שלחתי תמונה' }, { text: 'גם בלי קליטה', proven: false, how: 'אין מכשיר' }],
      not_checked: ['טלפון אמיתי'], stopped: null, unverified: [], unmet: [] });
    const item = await new TaskCatalog(e.hq).item(e.hq.scheduler.task(t.id)!, undefined, false);
    assert.deepEqual(item.proof, t.proof(), 'the task page gets it');
  } finally { await e.cleanup(); }
});

test('uncommitted work keeps the task open, with the files', async () => {
  const e = await env();
  try {
    const t = await e.start();
    writeFileSync(join(t.dir, 'left.txt'), 'x');
    const back = await t.done();
    assert.match(back, /1 uncommitted file\(s\)[\s\S]*`\?\? left\.txt`[\s\S]*`stopped`/);
    assert.equal(t.state(), 'running');
    rmSync(join(t.dir, 'left.txt'));
    assert.equal(await t.done(), 'done', 'nothing changed in the code: no PR is asked for');
    assert.equal(t.proof(), null, 'a small task with nothing to say has no proof to show');
    assert.deepEqual(e.asked, [], 'and GitHub is not asked');
  } finally { await e.cleanup(); }
});

test('a reported PR has to be merged', async () => {
  const e = await env();
  try {
    const t = await e.start();
    t.commit();
    const path = 'repos/hive-owner/proj/pulls/7';
    e.github.set(path, { merged: false, state: 'open' });
    assert.match(await t.done({ pr: PR }), /not merged \(it is open\): https:\/\/github\.com\/hive-owner\/proj\/pull\/7/);
    e.github.set(path, new Error('gh: Not Found (HTTP 404)'));
    assert.match(await t.done({ pr: '#7' }), /does not exist: https:\/\/github\.com\/hive-owner\/proj\/pull\/7/, 'a bare number is in the project\'s repo');
    e.github.set(path, { merged: true, state: 'closed' });
    e.github.set('commit', [{ url: PR, merged: true, state: 'closed' }]);
    assert.equal(await t.done({ pr: PR }), 'done');
    assert.equal(t.proof(), null, 'verified, so there is nothing to tell him');
  } finally { await e.cleanup(); }
});

test('commits made after the reported PR was merged hold the task too', async () => {
  const e = await env();
  try {
    const t = await e.start();
    t.commit();
    e.github.set('repos/hive-owner/proj/pulls/7', { merged: true, state: 'closed' });
    e.github.set('commit', new Error('gh: No commit found for SHA (HTTP 422)'));
    assert.match(await t.done({ pr: PR }), /last commit is in no PR/);
  } finally { await e.cleanup(); }
});

test('main taken in after a squash merge does not hold the task; work beyond main does', async () => {
  const e = await env();
  try {
    const t = await e.start();
    const main = (file: string, text: string) => {
      writeFileSync(join(e.checkout, file), text); git(e.checkout, 'add', '.'); git(e.checkout, 'commit', '--quiet', '-m', 'main'); git(e.checkout, 'push', '--quiet', 'origin', 'HEAD:main');
    };
    const takeMain = () => { git(t.dir, 'fetch', '--quiet', 'origin'); git(t.dir, 'merge', '--quiet', '--no-edit', 'origin/main'); };
    t.commit();
    e.github.set('repos/hive-owner/proj/pulls/7', { merged: true, state: 'closed' });
    e.github.set('commit', new Error('gh: No commit found for SHA (HTTP 422)'));
    main('b.txt', 'of others');
    takeMain();
    assert.match(await t.done({ pr: PR }), /last commit is in no PR[\s\S]*merge `origin\/main`/, 'its own work is not in main');
    main('a.txt', readFileSync(join(t.dir, 'a.txt'), 'utf8'));
    takeMain();
    main('b.txt', 'main moved on');
    git(t.dir, 'fetch', '--quiet', 'origin');
    writeFileSync(join(t.dir, 'left.txt'), 'x');
    assert.match(await t.done({ pr: PR }), /1 uncommitted file/);
    rmSync(join(t.dir, 'left.txt'));
    assert.equal(await t.done({ pr: PR }), 'done');
    assert.equal(t.proof(), null);
  } finally { await e.cleanup(); }
});

test('a held task that its lead closes says what was missing', async () => {
  const e = await env();
  try {
    const t = await e.start({ done_when: ['תמונה מופיעה'] });
    writeFileSync(join(t.dir, 'left.txt'), 'x');
    e.github.set('repos/hive-owner/proj/pulls/7', { merged: false, state: 'open' });
    assert.match(await t.done({ pr: PR, proof: [{ proven: true, how: 'שלחתי' }] }), /wait and send it once it is merged/);
    e.op('yoav', 'close_team', { team: `t${t.id}` });
    await until(() => t.state() === 'done', 5000, 'closed by the lead');
    assert.deepEqual(t.proof()!.unmet, ['files', 'pr']);
    assert.match(proofLines(t.proof()), /השינוי עוד לא נכנס לקוד\n.*נשארה עבודה שלא נשמרה|נשארה עבודה שלא נשמרה\n.*השינוי עוד לא נכנס לקוד/);
  } finally { await e.cleanup(); }
});

test('a condition that came later is named in the proof, and never dropped silently', async () => {
  const e = await env();
  try {
    const t = await e.start();
    assert.match(await t.done({ proof: [{ proven: false, how: 'אין מכשיר' }] }), /1 item\(s\) in `proof`[\s\S]*"check"/);
    assert.equal(await t.done({ proof: [{ check: 'תמונה מופיעה', proven: false, how: 'אין מכשיר' }] }), 'done');
    assert.deepEqual(t.proof()!.checks, [{ text: 'תמונה מופיעה', proven: false, how: 'אין מכשיר' }]);
  } finally { await e.cleanup(); }
});

test('an item answers the condition its `check` names, not the one in its place', async () => {
  const e = await env();
  try {
    const t = await e.start({ done_when: ['תמונה מופיעה', 'גם בלי קליטה'] });
    const later = { check: 'גם בווידאו', proven: true, how: 'שלחתי סרטון' }, second = { check: 'גם בלי קליטה', proven: false, how: 'אין מכשיר' };
    const back = await t.done({ proof: [later] });
    assert.match(back, /1\. תמונה מופיעה\n {2}2\. גם בלי קליטה\n/);
    assert.equal(await t.done({ proof: [later, second, { proven: true, how: 'שלחתי תמונה' }] }), 'done');
    assert.deepEqual(t.proof()!.checks, [{ text: 'תמונה מופיעה', proven: true, how: 'שלחתי תמונה' },
      { text: 'גם בלי קליטה', proven: false, how: 'אין מכשיר' }, { text: 'גם בווידאו', proven: true, how: 'שלחתי סרטון' }]);
    const copied = await e.start({ done_when: ['תמונה מופיעה', 'גם בלי קליטה.'] });
    assert.match(e.hq.mailbox.list(copied.worker).find((m) => m.id.startsWith(`task-${copied.id}-`))!.body, /exact text in `check`/);
    assert.equal(await copied.done({ proof: [{ ...second, check: '2. גם בלי קליטה' }, { check: '1. תמונה מופיעה.', proven: true, how: 'שלחתי תמונה' }] }), 'done', 'copied with its number');
    assert.deepEqual(copied.proof()!.checks, [{ text: 'תמונה מופיעה', proven: true, how: 'שלחתי תמונה' }, { text: 'גם בלי קליטה.', proven: false, how: 'אין מכשיר' }]);
  } finally { await e.cleanup(); }
});

test('an item without `check` is not lost when the lead closes the held task', async () => {
  const e = await env();
  try {
    const t = await e.start();
    assert.match(await t.done({ proof: [{ proven: false, how: 'אין מכשיר' }] }), /Name it/);
    e.op('yoav', 'close_team', { team: `t${t.id}` });
    await until(() => t.state() === 'done', 5000, 'closed by the lead');
    assert.deepEqual(t.proof()!.checks, [{ text: 'אין מכשיר', proven: false, how: null }]);
  } finally { await e.cleanup(); }
});

test('a named item that is proven with no word on how is asked for the how, not for a name', async () => {
  const e = await env();
  try {
    const t = await e.start();
    const back = await t.done({ proof: [{ check: 'תמונה מופיעה', proven: true }] });
    assert.match(back, /whether it was proven and how:\n {2}"תמונה מופיעה"\n/);
    assert.ok(!back.includes('Name it'));
  } finally { await e.cleanup(); }
});

test('no PR reported: commits of its own need a merged one, found by the last commit', async () => {
  const e = await env();
  try {
    const t = await e.start();
    t.commit();
    e.github.set('commit', new Error('gh: No commit found for SHA (HTTP 422)'));
    assert.match(await t.done(), /1 commit\(s\) that are not in `main`/);
    e.github.set('commit', [{ url: PR, merged: false, state: 'open' }]);
    assert.match(await t.done(), /PR of your work is not merged \(it is open\)/);
    e.github.set('commit', [{ url: PR, merged: true, state: 'closed' }]);
    assert.equal(await t.done(), 'done');
  } finally { await e.cleanup(); }
});

test('GitHub does not answer: asked twice, then the task closes and he sees it was not verified', async () => {
  const e = await env();
  try {
    const t = await e.start();
    assert.equal(await t.done({ pr: PR }), 'done');
    assert.equal(e.asked.length, 2);
    assert.deepEqual(t.proof()!.unverified, ['pr']);
  } finally { await e.cleanup(); }
});

test('stopped on purpose closes with work left, and he sees why', async () => {
  const e = await env();
  try {
    const t = await e.start({ done_when: ['תמונה מופיעה'], for_owner: true });
    writeFileSync(join(t.dir, 'left.txt'), 'x');
    assert.equal(await t.done({ stopped: 'הניסוי לא הצדיק את עצמו', not_checked: ['א', 'ב', 'ג'] }), 'done');
    assert.equal(t.proof()!.stopped, 'הניסוי לא הצדיק את עצמו');
    e.clock.advance(11 * 60_000);
    ownerCompletions(e.hq.store, e.hq.mailbox);
    assert.equal(e.hq.mailbox.get(`task-${t.id}-owner-complete`)!.body,
      'הסתיים: תמונות עולות גם מהטלפון\nנעצרה בכוונה: הניסוי לא הצדיק את עצמו\nלא הוכח: תמונה מופיעה\nלא נבדק: א · ב ועוד 1');
  } finally { await e.cleanup(); }
});

test('a task with no code: told so, and neither files nor commits hold it; a PR it does report is checked', async () => {
  const e = await env();
  try {
    const t = await e.start({ no_code: true });
    assert.match(e.hq.mailbox.list(t.worker).find((m) => m.id.startsWith(`task-${t.id}-`))!.body, /No code in this task/);
    t.commit();
    writeFileSync(join(t.dir, 'notes.md'), 'x');
    e.github.set('repos/hive-owner/proj/pulls/7', { merged: false, state: 'open' });
    assert.match(await t.done({ pr: PR }), /not merged/);
    assert.equal(await t.done(), 'done');
  } finally { await e.cleanup(); }
});

test('a done sent back is not finished by a restart, and a fault in the check does not hold a task', async () => {
  const e = await env();
  try {
    const t = await e.start({ done_when: ['תמונה מופיעה'] });
    await t.done();
    assert.equal(e.hq.ingest.resumePendingDone(), 0);
    const get = e.hq.store.getMeta.bind(e.hq.store);
    let broken = true;
    e.hq.store.getMeta = (k) => { if (broken && k === `task-checks:${t.id}`) { broken = false; throw new Error('broken'); } return get(k); };
    assert.equal(await t.done(), 'done');
    assert.deepEqual(t.proof()!.unverified, ['pr', 'files']);
    assert.ok(e.hq.store.db.prepare(`SELECT 1 FROM events WHERE type = 'task.proof_failed'`).get());
  } finally { await e.cleanup(); }
});

test('the tools take the fields, and what he reads is in his language', () => {
  const tool = (name: string) => buildTools().find((x) => x.name === name)!;
  const status = { state: 'done', proof: [{ proven: true, how: 'שלחתי תמונה מהטלפון' }], not_checked: ['טלפון אמיתי'], stopped: 'הניסוי ירד' };
  assert.equal(validateArgs(tool('status'), status), null);
  assert.equal(languageProblem(tool('status'), status, 'he'), null);
  const en = 'I sent a photo from the phone and it showed up in the chat';
  assert.match(languageProblem(tool('status'), { ...status, proof: [{ proven: true, how: en }] }, 'he')!, /status\.proof/);
  assert.match(languageProblem(tool('status'), { ...status, proof: [{ check: en, proven: false }] }, 'he')!, /status\.proof/);
  assert.match(languageProblem(tool('status'), { ...status, not_checked: [en] }, 'he')!, /status\.not_checked/);
  assert.match(languageProblem(tool('open_team'), { name: 'x', purpose: 'y', done_when: [en] }, 'he')!, /open_team\.done_when/);
  assert.equal(languageProblem(tool('handoff'), { state: 'x', not_checked: [en] }, 'he'), null, 'a handoff is for the worker itself');
});
