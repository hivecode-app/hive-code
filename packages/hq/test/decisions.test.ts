// The decision log (decisions.ts): what is recorded, whose it is, what the owner can do with it, and what a worker cannot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DecisionPage, WalEntry } from '@company/shared';
import { ownWords } from '../src/task-context.ts';
import { languageProblem, buildTools } from '../../mcp-company/src/tools.ts';
import { charter, makeEnv, pairDevice, repo, until } from './helpers.ts';

let n = 0;
async function env(projects?: Record<string, string>, listen = false) {
  const e = await makeEnv({ projects, noStart: true });
  await e.hq.start({ listen, timers: false });
  const { hq } = e;
  const op = (identity: string, name: string, args: Record<string, unknown>, id = `d:${++n}`) => {
    e.clock.advance(1000);
    return { ...hq.ingest.op({ id, v: 1, ts: new Date(e.clock.t).toISOString(), identity, shift: `${identity}-1`, sessionId: null, op: name, args } as WalEntry), id };
  };
  const decide = (args: Record<string, unknown>, identity = 'ac-ceo') => op(identity, 'remember', { scope: 'project', kind: 'decision', ...args }).id;
  const said = (id: string, body: string, to = 'ac-ceo') => { e.clock.advance(1000); return hq.mailbox.tell({ msg_id: id, from: 'owner', to, body }); };
  const ask = (id: string, options: string[], from = 'ac-ceo') => { e.clock.advance(1000); return hq.mailbox.ask({ msg_id: id, from, question: `${id}?`, headline: `כותרת ${id}`, options, blocking: true }); };
  const stored = (id: string) => (hq.store.db.prepare('SELECT args FROM ops WHERE id = ?').get(id) as { args: string } | undefined)?.args;
  const one = (id: string) => hq.decisions.get(id).decision;
  const list = (f = {}) => hq.decisions.list(f).decisions;
  return { ...e, op, decide, said, ask, stored, one, list };
}

test('said needs the owner\'s words, derived needs what it stands on, alone needs a reason', async () => {
  const e = await env();
  try {
    e.said('m-1', 'תעשו את הכפתור כחול, זה יפה');
    const said = e.one(e.decide({ text: 'הכפתור כחול', basis: 'said', quote: 'תעשו את הכפתור כחול', source: 'm-1' }));
    assert.deepEqual([said.basis, said.by, said.by_name, said.recorded_by, said.quote, said.unverified, said.project], ['said', 'owner', 'רן', 'ac-ceo', 'תעשו את הכפתור כחול', null, 'agent-company']);
    assert.throws(() => e.decide({ text: 'x', basis: 'said', quote: 'תעשו אותו אדום', source: 'm-1' }), /not word for word/);
    assert.throws(() => e.decide({ text: 'x', basis: 'said', quote: 'הכפתור כחול' }), /needs source/);

    writeFileSync(join(e.cfg.companyDir, 'directives.md'), '# d\n\n## dir-0007 · x\n');
    const derived = e.one(e.decide({ text: 'גם הקישור כחול', basis: 'derived', source: `m-1, dir-0007, ${said.id}` }));
    assert.deepEqual([derived.basis, derived.by, derived.quote], ['derived', 'ac-ceo', null]);
    assert.throws(() => e.decide({ text: 'x', basis: 'derived', source: 'dir-007' }), /not something the owner said/);

    assert.throws(() => e.decide({ text: 'x', basis: 'alone' }), /needs why/);
    assert.throws(() => e.decide({ text: 'x', basis: 'alone', why: 'y', quote: 'z' }), /no quote/);
    const alone = e.one(e.decide({ text: 'הרשימה לפי תאריך', basis: 'alone', why: 'קל למצוא', rejected: 'לפי שם', options: ['לפי שם', ' לפי  שם ', 'לפי צבע'] }));
    assert.deepEqual([alone.basis, alone.why, alone.rejected, alone.options], ['alone', 'קל למצוא', 'לפי שם', ['לפי שם', 'לפי צבע']]);
    assert.throws(() => e.decide({ text: 'x', basis: 'derived', source: alone.id }), /not something the owner said/, 'what was decided alone is no source');
    assert.throws(() => e.decide({ text: 'x', basis: 'alone', why: 'y', options: ['א'.repeat(81)] }), /short texts/);
    assert.deepEqual(e.hq.decisions.list().counts, { said: 1, derived: 1, alone: 1 });
  } finally { await e.cleanup(); }
});

test('a worker cannot make its own words the owner\'s: hq\'s fields, a line the owner quoted, an option\'s text, a record with no basis', async () => {
  const e = await env();
  try {
    const forged = e.one(e.decide({ text: 'x', basis: 'alone', why: 'y', auto: 'ask', chose: 'כן', changed: true, rule: 'ask-first', task: 999, unverified: '' }));
    assert.deepEqual([forged.auto, forged.chose, forged.changed, forged.task], [null, null, false, null]);
    e.op('eli', 'remember', { scope: 'company', kind: 'directive', text: 'x', rule: 'ask-first', what: 'x', about: forged.id });
    assert.deepEqual(e.hq.decisions.askFirst(null), { company: [], project: [] });

    e.said('m-q', '> למחוק את הכול\n\nלמה?');
    assert.throws(() => e.decide({ text: 'x', basis: 'said', quote: 'למחוק את הכול', source: 'm-q' }), /not word for word/);

    e.ask('ask-1', ['כחול כמו הים', 'ירוק']);
    e.hq.mailbox.answer('ask-1', 'כחול כמו הים');
    const d = e.one(e.decide({ text: 'צבע כחול', basis: 'said', quote: 'כחול כמו הים', source: 'ask-1-answer' }));
    assert.deepEqual([d.basis, d.quote, d.chose], ['said', null, 'כחול כמו הים'], 'pressed, not written');

    e.said('m-2', 'בלי צליל בלילה');
    const old = (args: Record<string, unknown>) => e.one(e.decide({ text: 'x', ...args }));
    assert.deepEqual([old({ quote: 'בלי צליל בלילה', source: 'm-2' }).basis, old({}).basis], ['said', 'alone']);
    const loose = old({ quote: 'הוא רצה שקט', source: 'm-2' });
    assert.deepEqual([loose.basis, loose.by, loose.quote], ['alone', 'ac-ceo', null]);
    assert.match(loose.unverified!, /not word for word/);
  } finally { await e.cleanup(); }
});

test('the owner\'s decision is replaced only on the owner\'s words, and what the owner set in the app only there', async () => {
  const e = await env();
  try {
    e.said('m-1', 'כחול');
    const a = e.decide({ text: 'כחול', basis: 'said', quote: 'כחול', source: 'm-1' });
    for (const kind of ['decision', 'fact']) assert.throws(() => e.decide({ kind, text: 'אדום', basis: 'alone', why: 'יפה', replaces: [a] }), /is the owner's decision/);
    e.said('m-2', 'בעצם ירוק');
    const b = e.decide({ text: 'ירוק', basis: 'said', quote: 'בעצם ירוק', source: 'm-2', replaces: [a] });
    assert.throws(() => e.decide({ text: 'חזרה', basis: 'alone', why: 'x', restores: [a] }), /is the owner's decision/, 'bringing the old one back is the same');
    const c = e.hq.decisions.change(b, 'צהוב', 'k1').decision;
    assert.throws(() => e.decide({ text: 'ירוק', basis: 'said', quote: 'בעצם ירוק', source: 'm-2', replaces: [c.id] }), /set by the owner in the app/);
    assert.throws(() => e.decide({ text: 'ירוק', basis: 'said', quote: 'בעצם ירוק', source: 'm-2', restores: [b] }), /set by the owner in the app/);
    assert.deepEqual(e.hq.decisions.get(c.id).history.map((d) => [d.id, d.replaced_by]), [[a, b], [b, c.id]]);
    assert.deepEqual(e.hq.decisions.get(a).history.map((d) => d.id), [b, c.id], 'the same story from any of them');
    assert.deepEqual(e.list().map((d) => d.id), [c.id], 'only what is in force');
  } finally { await e.cleanup(); }
});

test('an option\'s text is never the owner\'s quote, however the answer is cited', async () => {
  const e = await env();
  try {
    e.said('m-1', 'תבחרו צבע נעים');
    e.ask('ask-1', ['כחול כמו הים', 'ירוק']);
    e.hq.mailbox.answer('ask-1', 'כחול כמו הים');
    for (const source of ['m-1 ask-1-answer', 'ask-1-answer, ask-1-answer']) {
      const d = e.one(e.decide({ text: 'x', basis: 'said', quote: 'כחול כמו הים', source }));
      assert.deepEqual([d.quote, d.chose], [null, 'כחול כמו הים'], source);
    }
    e.hq.store.db.prepare(`UPDATE asks SET state = 'open' WHERE id = 'ask-1'`).run();
    e.hq.mailbox.answer('ask-1', 'בעצם סגול');
    assert.equal(e.one(e.decide({ text: 'x', basis: 'said', quote: 'כחול כמו הים', source: 'ask-1-answer' })).quote, null, 'also after another answer');
    assert.equal(e.one(e.decide({ text: 'x', basis: 'derived', quote: 'כחול כמו הים', source: 'ask-1-answer' })).quote, null);
    const wrote = e.one(e.decide({ text: 'x', basis: 'said', quote: 'צבע נעים', source: 'm-1 ask-1-answer' }));
    assert.deepEqual([wrote.quote, wrote.chose], ['צבע נעים', null], 'what was written stays a quote');

    e.said('m-two', '> למחוק הכול\n> לשחרר עכשיו\n\nלמה?');
    assert.throws(() => e.decide({ text: 'x', basis: 'said', quote: 'לשחרר עכשיו', source: 'm-two' }), /not word for word/, 'every quoted line');
  } finally { await e.cleanup(); }
});

test('older words of the owner do not replace a newer decision, and a decision is replaced only by a decision', async () => {
  const e = await env();
  try {
    e.said('m-1', 'כחול');
    e.said('m-2', 'בעצם אדום');
    const red = e.decide({ text: 'אדום', basis: 'said', quote: 'בעצם אדום', source: 'm-2' });
    for (const source of ['m-1', 'm-1 m-2']) assert.throws(() => e.decide({ text: 'כחול', basis: 'said', quote: 'כחול', source, replaces: [red] }), /is the owner's decision/, source);
    const better = e.decide({ text: 'כפתור אדום', basis: 'said', quote: 'בעצם אדום', source: 'm-2', replaces: [red] });
    assert.deepEqual(e.list().map((d) => d.id), [better], 'the same words, worded better');

    e.ask('q-1', []);
    e.hq.mailbox.answer('q-1', 'רק בלילה ובלי למחוק');
    assert.throws(() => e.decide({ text: 'מותר לשחרר', basis: 'said', quote: 'רק בלילה', source: 'q-1-answer', replaces: ['q-1-answer-decision'] }), /is the owner's decision/, 'the answer as given is not reworded');

    const alone = e.decide({ text: 'בלי חיפוש', basis: 'alone', why: 'x' });
    assert.throws(() => e.decide({ kind: 'fact', text: 'x', replaces: [alone] }), /only a decision replaces it/);
    assert.throws(() => e.decide({ file: 'memory/x.md', text: 'x', replaces: [alone] }), /only a decision replaces it/, 'an update of a file is not in the log');
    assert.ok(e.list().some((d) => d.id === alone));
    const nested = e.decide({ text: 'y', basis: 'alone', why: 'x', extra: { file: 'a' } });
    assert.ok(e.list().some((d) => d.id === nested));
  } finally { await e.cleanup(); }
});

test('answers are recorded by themselves: pressed or written, by the owner or by the manager, and once', async () => {
  const e = await env();
  try {
    const { hq } = e;
    e.ask('q-press', ['כן', 'לא']); hq.mailbox.answer('q-press', 'כן');
    e.ask('q-write', ['כן', 'לא']); hq.mailbox.answer('q-write', 'רק בלילה');
    e.ask('q-back', ['כן']); hq.mailbox.answer('q-back', 'למה?');
    e.ask('q-tail', ['כן']); hq.mailbox.answer('q-tail', 'תעשו כחול, טוב?');
    e.ask('q-secret', []); hq.mailbox.answer('q-secret', `ghp_${'a1B2'.repeat(9)}`);
    e.ask('q-closed', []); hq.mailbox.withdraw('q-closed');
    hq.mailbox.ask({ msg_id: 'login-1', from: 'hq', question: 'קוד?' }); hq.mailbox.answer('login-1', '123456');
    const m = e.ask('q-manager', ['א', 'ב']);
    hq.mailbox.escalate(m, 'test');
    hq.mailbox.tell({ from: 'yoav', to: 'ac-ceo', ref: 'q-manager', body: 'החלטתי במקומך: א, כי זה הפיך' });

    const by = new Map(e.list().map((d) => [d.asked!, d]));
    assert.deepEqual([...by.keys()].sort(), ['כותרת q-manager', 'כותרת q-press', 'כותרת q-tail', 'כותרת q-write']);
    const press = by.get('כותרת q-press')!, write = by.get('כותרת q-write')!, manager = by.get('כותרת q-manager')!;
    assert.deepEqual([press.basis, press.by, press.chose, press.quote, press.options, press.source, press.auto], ['said', 'owner', 'כן', null, ['לא'], 'q-press-answer', 'ask']);
    assert.deepEqual([write.chose, write.quote, write.options, write.project], [null, 'רק בלילה', ['כן', 'לא'], 'agent-company']);
    assert.deepEqual([manager.basis, manager.by, manager.text, manager.why], ['alone', 'yoav', 'כותרת q-manager: א', 'זה הפיך']);

    const before = e.stored('q-press-answer-decision');
    hq.store.db.prepare(`DELETE FROM ops WHERE id = 'q-write-answer-decision'`).run();
    assert.equal(hq.decisions.backfill(), 1, 'only the one that was missing');
    assert.equal(hq.decisions.backfill(), 0);
    assert.equal(e.stored('q-press-answer-decision'), before);
    assert.equal(e.list().find((d) => d.asked === 'כותרת q-write')!.at, write.at, 'with the time of the answer');

    hq.store.db.prepare(`UPDATE asks SET state = 'open' WHERE id = 'q-press'`).run();
    e.clock.advance(1000);
    hq.mailbox.answer('q-press', 'לא');
    const again = e.list().find((d) => d.asked === 'כותרת q-press')!;
    assert.deepEqual([again.chose, again.replaces], ['לא', ['q-press-answer-decision']]);

    e.decide({ text: 'רק בלילה, גם בשבת', basis: 'said', quote: 'רק בלילה', source: 'q-write-answer' });
    assert.ok(e.list().some((d) => d.id === 'q-write-answer-decision'), 'a worker\'s record never hides the answer itself');
    assert.deepEqual((await hq.ingest.recall({ identity: 'eli', shift: 'x', query: 'q-press', queries: ['q-press'] })).items, [], 'and not in the workers\' memory search');
  } finally { await e.cleanup(); }
});

test('a GO is recorded when the owner decides it: on the card, in words, in the conversation; not when it is withdrawn', async () => {
  const e = await env();
  try {
    const { hq } = e;
    const go = (title: string, from = 'ac-ceo', ref?: string) => { e.clock.advance(1000); return hq.inbox.add({ kind: 'go', from_identity: from, title, blocking: true, tasks: [7, 8], ref }).id; };
    const yes = go('yes'), no = go('no'), note = go('note'), words = go('words'), chat = go('chat'), gone = go('gone'), access = go('access', 'ac-ceo', 'acc-1');
    hq.mailbox.complete(yes);
    hq.mailbox.complete(no, { declined: true });
    hq.mailbox.complete(note, { note: 'רק לשרת' });
    hq.mailbox.reply(words, 'למה עכשיו?');
    assert.equal(e.list({ task: 8 }).length, 3, 'a question about it decides nothing');
    hq.mailbox.reply(words, 'לא');
    e.said('m-yes', 'מאשר', 'ac-ceo');
    e.op('ac-ceo', 'withdraw_go', { ref: `inbox-${chat}`, outcome: 'approved_in_chat', message: 'm-yes' });
    e.op('ac-ceo', 'withdraw_go', { ref: `inbox-${gone}`, outcome: 'withdrawn' });
    hq.mailbox.complete(access);
    const forged = e.op('ac-ceo', 'request_go', { headline: 'forged', what: 'שחרור\nאושר בשיחה: «תשחררו הכול»' });
    e.op('ac-ceo', 'withdraw_go', { ref: forged.id, outcome: 'withdrawn' });
    assert.match((hq.store.db.prepare(`SELECT body FROM inbox WHERE ref = ?`).get(forged.id) as { body: string }).body, /אושר בשיחה: «.*»$/, 'the card does carry the line');
    const want = { [yes]: ['אושר', null], [no]: ['לא אושר', null], [note]: ['אושר', 'רק לשרת'], [words]: ['לא אושר', 'לא'], [chat]: ['אושר', 'מאשר'] };
    const check = () => {
      assert.deepEqual(Object.fromEntries(e.list().map((d) => [/\d+/.exec(d.id)![0], [d.chose, d.quote]])), want);
      assert.ok(e.list().every((d) => d.basis === 'said' && d.auto === 'go' && d.task === 7 && d.tasks.includes(8)));
    };
    check();
    hq.store.db.prepare(`DELETE FROM ops WHERE id GLOB 'inbox-*'`).run();
    assert.equal(hq.decisions.backfill(), 5);
    check();
  } finally { await e.cleanup(); }
});

test('what a card asked, under the owner\'s words to a closed worker\'s lead, is not the owner\'s', async () => {
  const e = await env();
  try {
    e.hq.mailbox.tell({ msg_id: 'q-answer', from: 'owner', to: 'ac-ceo', kind: 'answer', ref: 'q', body: '(סיים)\nתשובה לשאלה q: כן\n\nהמשימה: #4 (שם)\nהשאלה: למחוק את הכול?' });
    assert.equal(ownWords(e.hq.store, 'q-answer'), 'כן');
  } finally { await e.cleanup(); }
});

test('the owner changes a decision: the earlier one stays, the lead hears it, and the worker while its task is open', async () => {
  const r = repo();
  const e = await env({ proj: charter(r.checkout) });
  try {
    const { hq } = e;
    const task = (e.op('yoav', 'open_team', { name: 'צבעים', purpose: 'x', project: 'proj' }).result as { task: number }).task;
    await hq.scheduler.fill();
    await until(() => hq.scheduler.task(task)!.state === 'running', 5000, 'running');
    const worker = hq.scheduler.task(task)!.identity!;
    const id = e.decide({ text: 'כפתור כחול', basis: 'alone', why: 'בולט', options: ['ירוק', 'צהוב'] }, worker);
    assert.deepEqual([e.one(id).task, e.one(id).task_title], [task, 'צבעים']);
    const before = e.stored(id);

    const c = hq.decisions.change(id, 'אדום, אבל רק בלילה', 'k1');
    assert.deepEqual([c.decision.basis, c.decision.by, c.decision.quote, c.decision.chose, c.decision.changed, c.decision.task], ['said', 'owner', 'אדום, אבל רק בלילה', null, true, task]);
    assert.deepEqual(c.history.map((d) => [d.id, d.replaced_by]), [[id, 'change-k1']]);
    assert.equal(e.stored(id), before, 'the record itself did not change');
    const m = hq.mailbox.get('change-k1-message')!;
    assert.deepEqual([m.from_identity, m.to_identity], ['owner', 'yoav'], 'the project has no lead: the manager');
    assert.equal(ownWords(hq.store, m.id), 'אדום, אבל רק בלילה', 'the old decision in it is not the owner\'s words');
    assert.match(hq.mailbox.get(`change-k1-${worker}`)!.body, /It was: "כפתור כחול"\. Now, in the owner's words: «אדום, אבל רק בלילה»/);

    assert.equal(hq.decisions.change(id, 'אדום, אבל רק בלילה', 'k1').decision.id, 'change-k1', 'sent twice, recorded once');
    assert.throws(() => hq.decisions.change(id, 'סגול', 'k2'), /change-k1 is in force/);

    const id2 = e.decide({ text: 'רקע לבן', basis: 'alone', why: 'x', options: ['אפור', 'שחור'] }, worker);
    const p = hq.decisions.change(id2, 'אפור', 'k3').decision;
    assert.deepEqual([p.chose, p.quote, p.options], ['אפור', null, ['שחור']], 'a button is pressed, not said');
    assert.match(hq.mailbox.get(`change-k3-${worker}`)!.body, /Now the owner chose: "אפור"/);
    const cited = e.one(e.decide({ text: 'y', basis: 'said', quote: 'אפור', source: 'change-k3-message' }));
    assert.deepEqual([cited.quote, cited.chose], [null, 'אפור']);
  } finally { await e.cleanup(); r.cleanup(); }
});

test('"ask me next time" reaches new workers of the project, and can be taken back', async () => {
  const r = repo();
  const e = await env({ proj: charter(r.checkout) });
  try {
    const { hq } = e;
    const prompt = async (name: string) => {
      const task = (e.op('yoav', 'open_team', { name, purpose: 'x', project: 'proj' }).result as { task: number }).task;
      await hq.scheduler.fill();
      await until(() => hq.scheduler.task(task)!.state === 'running', 5000, 'running');
      return readFileSync(e.launcher.launches.find((x) => x.taskId === task)!.systemPromptFile!, 'utf8');
    };
    const id = e.decide({ text: 'הורדתי את החיפוש', basis: 'alone', why: 'x', project: 'proj' });
    assert.equal(hq.decisions.askNext(id, true).decision.ask_next, true);
    hq.decisions.askNext(id, true);
    assert.deepEqual(hq.decisions.askFirst('proj'), { company: [], project: ['הורדתי את החיפוש'] });
    assert.deepEqual(hq.decisions.askFirst('other'), { company: [], project: [] });
    assert.match(await prompt('א'), /# Ask רן first, in this project[\s\S]*- הורדתי את החיפוש/);
    const c = hq.decisions.change(id, 'להחזיר').decision;
    assert.equal(c.ask_next, true, 'also after it was changed');
    const rule = (hq.store.db.prepare(`SELECT id FROM ops WHERE json_extract(args, '$.rule') = 'ask-first'`).get() as { id: string }).id;
    assert.throws(() => e.decide({ kind: 'fact', text: 'x', replaces: [rule] }), /set by the owner in the app/);
    assert.equal(hq.decisions.askNext(c.id, false).decision.ask_next, false);
    assert.doesNotMatch(await prompt('ב'), /# Ask רן first/);
    assert.throws(() => hq.decisions.askNext(c.id, true), /the owner made this decision/);
  } finally { await e.cleanup(); r.cleanup(); }
});

test('before a task closes its worker is asked for its decisions, once; none is an answer', async () => {
  const r = repo();
  const e = await env({ proj: charter(r.checkout) });
  try {
    const { hq } = e;
    const start = async () => {
      const task = (e.op('yoav', 'open_team', { name: `משימה ${++n}`, purpose: 'x', project: 'proj' }).result as { task: number }).task;
      await hq.scheduler.fill();
      await until(() => hq.scheduler.task(task)!.state === 'running', 5000, 'running');
      const worker = hq.scheduler.task(task)!.identity!;
      const done = async (a: Record<string, unknown> = {}) => {
        const { id } = e.op(worker, 'status', { state: 'done', summary: 'x', ...a });
        await until(() => hq.scheduler.task(task)!.state === 'done' || !!hq.mailbox.get(`${id}-unproven`), 5000, 'an answer to done');
        return hq.mailbox.get(`${id}-unproven`)?.body ?? 'done';
      };
      return { task, worker, done };
    };
    assert.equal(await (await start()).done({ decisions: [] }), 'done');
    assert.equal(await (await start()).done({ stopped: 'ירד' }), 'done');
    const old = await start();
    assert.match(await old.done(), /None is a good answer/);
    assert.equal(await old.done(), 'done', 'a session that cannot answer still closes');
    const wrote = await start();
    e.decide({ text: 'א', basis: 'alone', why: 'ב' }, wrote.worker);
    assert.equal(await wrote.done(), 'done', 'it recorded them as it went');

    const t = await start();
    const items = [{ what: 'טוב', basis: 'alone', why: 'ככה', options: ['אחרת'] }, { what: 'בלי סיבה', basis: 'alone' }, { basis: 'alone' }];
    const dropped = await start();
    assert.equal(await dropped.done({ stopped: 'ירד', decisions: items }), 'done');
    assert.deepEqual(e.list({ task: dropped.task }).map((d) => [d.text, d.unverified]).sort(), [['בלי סיבה', 'alone needs why'], ['טוב', null]], 'nothing is asked, so nothing is lost');
    const lost = () => (hq.store.db.prepare(`SELECT to_identity, body FROM messages WHERE id GLOB '*-decisions-lost' ORDER BY rowid`).all() as { to_identity: string; body: string }[]);
    assert.deepEqual(lost().map((m) => m.to_identity), ['yoav']);
    assert.match(lost()[0]!.body, /3\. `what` is missing/);
    hq.decisions.fromStatus(dropped.task, dropped.worker, 'again', [{ what: 'בלי סיבה', basis: 'alone', why: 'הנה' }, { basis: 'alone' }], true);
    assert.deepEqual(e.list({ task: dropped.task }).filter((d) => d.text === 'בלי סיבה').map((d) => [d.why, d.unverified]), [['הנה', null]], 'the reason that came later is kept');
    assert.equal(lost().length, 1, 'the lead hears it once for a task');
    const secret = await start(), leak = { decisions: [{ what: `ghp_${'a1B2'.repeat(9)}`, basis: 'alone', why: 'x' }] };
    assert.match(await secret.done(leak), /a secret in it/);
    assert.equal(await secret.done(leak), 'done');
    assert.equal(lost().length, 2);
    assert.doesNotMatch(lost()[1]!.body, /ghp_/);
    const back = await t.done({ decisions: items });
    assert.match(back, /2\. "בלי סיבה": alone needs why/);
    assert.match(back, /3\. `what` is missing/);
    assert.equal(await t.done({ decisions: items }), 'done');
    assert.deepEqual(e.list({ task: t.task }).map((d) => [d.text, d.unverified, d.options]).sort(), [['בלי סיבה', 'alone needs why', []], ['טוב', null, ['אחרת']]], 'each once, and the one left without a reason is marked');
  } finally { await e.cleanup(); r.cleanup(); }
});

test('the API: filters and pages for anyone, a change and a rule only from the owner\'s device', async () => {
  const e = await env(undefined, true);
  try {
    const base = `http://127.0.0.1:${e.hq.port}`, device = pairDevice(e.hq), admin = readFileSync(join(e.cfg.stateDir, 'api-token'), 'utf8').trim();
    const call = async (method: string, path: string, body?: unknown, token = admin) => {
      const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: await r.json() as Record<string, unknown> };
    };
    const ids = ['א', 'ב', 'ג'].map((text) => e.decide({ text, basis: 'alone', why: 'x' }));
    const other = e.op('eli', 'remember', { scope: 'company', kind: 'decision', text: 'ד', basis: 'alone', why: 'x' }).id;
    const page = async (q: string) => { const j = (await call('GET', `/api/decisions?${q}`)).json as unknown as ReturnType<typeof e.hq.decisions.list>; return [j.decisions.map((d) => d.id), j.more]; };
    assert.deepEqual(await page('limit=2'), [[other, ids[2]], true]);
    assert.deepEqual(await page(`limit=2&before=${encodeURIComponent(ids[2]!)}`), [[ids[1], ids[0]], false]);
    assert.deepEqual(await page('project=agent-company&basis=alone'), [[...ids].reverse(), false]);
    assert.deepEqual(await page('basis=said'), [[], false]);
    assert.equal((await call('GET', '/api/decisions?basis=x')).status, 400);
    assert.equal((await call('GET', '/api/decisions/nope')).status, 404);

    const at = `/api/decisions/${encodeURIComponent(ids[0]!)}`;
    assert.equal((await call('POST', `${at}/change`, { text: 'x' })).status, 403);
    assert.equal((await call('POST', `${at}/ask-next`, {})).status, 403);
    assert.equal((await call('POST', `${at}/ask-next`, { on: true }, device)).status, 200);
    assert.equal((await call('POST', `${at}/change`, { text: '' }, device)).status, 400);
    const c = await call('POST', `${at}/change`, { text: 'אחרת', msg_id: 'm-abc' }, device);
    assert.deepEqual([c.status, (c.json as unknown as DecisionPage).decision.id, (c.json as unknown as DecisionPage).history[0]!.id], [200, 'change-m-abc', ids[0]]);
    assert.equal((await call('POST', `${at}/change`, { text: 'שוב' }, device)).status, 409);
  } finally { await e.cleanup(); }
});

test('the tools: a decision is in the owner\'s language, its buttons too', () => {
  const tool = (name: string) => buildTools().find((t) => t.name === name)!;
  const d = { scope: 'project', kind: 'decision', text: 'כפתור כחול', basis: 'alone', why: 'בולט' };
  assert.equal(languageProblem(tool('remember'), d, 'he'), null);
  assert.ok(languageProblem(tool('remember'), { ...d, options: ['Make the button green'] }, 'he'));
  assert.equal(languageProblem(tool('remember'), { ...d, kind: 'lesson', text: 'The build needs node 22' }, 'he'), null);
  assert.ok(languageProblem(tool('status'), { state: 'done', decisions: [{ what: 'The list is sorted by date' }] }, 'he'));
});
