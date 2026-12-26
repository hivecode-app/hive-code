// What is around a task (task-context.ts): the page at the end of its message, its source, and the system prompt that stays the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { WalEntry } from '@company/shared';
import { makeEnv, until } from './helpers.ts';
import { TASK_CONTEXT_MAX, sourceOf } from '../src/task-context.ts';

const CHARTER = '---\nproject: agent-company\nstatus: active\n---\n# The charter\n\nThe lead: Eli.\n\n## What the project is\n\nA server that runs agents.\n\nMore about it.\n\n## Deploy\n\nBy hand.\n';
const OTHER = '---\nproject: other\nstatus: active\n---\n# Other\n';
let n = 0;

async function env(charter = CHARTER) {
  const e = await makeEnv({ noStart: true, projects: { 'agent-company': charter, other: OTHER } });
  await e.hq.start({ listen: false, timers: false });
  const op = (name: string, args: Record<string, unknown>) => e.hq.ingest.op({ id: `c:${++n}`, v: 1, ts: new Date().toISOString(), identity: 'yoav', shift: 'yoav-1',
    sessionId: null, op: name, args } as WalEntry);
  const open = (args: Record<string, unknown> = {}) => op('open_team', { name: 'שעות שקט בהתראות', purpose: 'THE BRIEF', project: 'agent-company', done_when: ['אין צליל בלילה'], ...args }).result as { task: number; warning?: string };
  const decide = (text: string, extra: Record<string, unknown> = {}) => op('remember', { scope: 'project', project: 'agent-company', kind: 'decision', text, ...extra });
  const add = (title: string, state: string, extra: { project?: string; labels?: string[]; summary?: string } = {}) => {
    const t = e.hq.scheduler.addTask({ title, state, project: extra.project ?? 'agent-company', labels: extra.labels ?? [] });
    if (extra.summary) e.hq.store.db.prepare('UPDATE tasks SET summary = ? WHERE id = ?').run(extra.summary, t.id);
    return t.id;
  };
  const page = (id: number) => e.hq.scheduler.taskContext(e.hq.scheduler.task(id)!);
  const launched = async (task: number) => {
    await e.hq.scheduler.fill();
    await until(() => e.hq.scheduler.task(task)!.state === 'running', 5000, 'running');
    const l = e.launcher.launches.find((x) => x.taskId === task)!;
    const body = e.hq.mailbox.list(l.identity).find((m) => m.id.startsWith(`task-${task}-`))!.body;
    return { body, system: readFileSync(l.systemPromptFile!, 'utf8'), identity: l.identity };
  };
  return { ...e, op, open, decide, add, page, launched };
}
const owner = (e: Awaited<ReturnType<typeof env>>, id: string, body: string) => e.hq.mailbox.tell({ msg_id: id, from: 'owner', to: 'yoav', body });

test('open_team without a source opens the task and says what is missing; a whole source says nothing', async () => {
  const e = await env();
  try {
    const bare = e.open();
    assert.ok(e.hq.scheduler.task(bare.task), 'not blocked');
    assert.match(bare.warning!, /`source_kind` and `source`.*`goal`.*proposal: true/);
    assert.equal(sourceOf(e.hq.store, bare.task), null);

    owner(e, 'm-1', 'תשתיקו אותן בלילה');
    assert.equal(e.open({ source_kind: 'quote', source: '«תשתיקו אותן בלילה»', source_ref: 'm-1', goal: 'לילה בלי הפרעות' }).warning, undefined);
    assert.equal(e.open({ source_kind: 'rule', source: 'No sound at night', goal: 'לילה בלי הפרעות' }).warning, undefined, 'a rule needs no message');
    assert.match(e.open({ source_kind: 'quote', source: 'x', goal: 'y' }).warning!, /`source_ref`/);
    const wrong = e.open({ source_kind: 'quote', source: 'x', source_ref: 'm-1, m-404', goal: 'y' });
    assert.match(wrong.warning!, /no message of the owner with the id m-404\./);
    assert.match(e.open({ source_kind: 'quote', source: 'תכבו אותן', source_ref: 'm-1', goal: 'y' }).warning!, /not word for word in m-1/);
    assert.equal(e.open({ source_kind: 'quote', source: 'תשתיקו... בלילה!', source_ref: 'm-1', goal: 'y' }).warning, undefined, 'a shortened quote');
    assert.equal(e.open({ source_kind: 'quote', source: '...אותן בלילה...', source_ref: 'm-1', goal: 'y' }).warning, undefined, 'cut at its ends');
    assert.match(e.open({ source_kind: 'quote', source: '...', source_ref: 'm-1', goal: 'y' }).warning!, /not verified/, 'a quote with no words');
    assert.equal(e.open({ proposal: true }).warning, undefined, 'a proposal has no source by nature');
    assert.match((await e.page(wrong.task))!, /The owner, as whoever opened the task quoted \(not verified\): «x»/);
  } finally { await e.cleanup(); }
});

test('the same ticket opened again keeps the source it has, and gets no warning for it', async () => {
  const e = await env();
  try {
    const a = e.open({ ref: 'o/r#1', source_kind: 'goal', source: 'first', goal: 'g' });
    const b = e.open({ ref: 'o/r#1' });
    assert.equal(b.task, a.task);
    assert.equal(b.warning, undefined);
    assert.equal(sourceOf(e.hq.store, a.task)!.text, 'first');
    e.open({ ref: 'o/r#1', source_kind: 'goal', source: 'second', goal: 'other' });
    assert.deepEqual([sourceOf(e.hq.store, a.task)!.text, sourceOf(e.hq.store, a.task)!.goal], ['first', 'g']);

    const half = e.open({ ref: 'o/r#2', goal: 'g' });
    assert.match(half.warning!, /`source`/);
    assert.equal(e.open({ ref: 'o/r#2', source_kind: 'rule', source: 'the rule' }).warning, undefined, 'the missing part is filled in');
    assert.match((await e.page(half.task))!, /- Goal: g\n- A standing rule: the rule/);
  } finally { await e.cleanup(); }
});

test('the page: purpose, why, related decisions and the tasks beside it, last in the message', async () => {
  const e = await env();
  try {
    owner(e, 'm-1', 'תשתיקו אותן בלילה');
    e.decide('שעות שקט: מ-22:00 עד 07:00', { quote: 'מעשר בלילה' });
    e.decide('התראות על תקלה תמיד עם צליל');
    e.decide('שעות שקט בהתראות של פרויקט אחר', { project: 'other' });
    e.op('remember', { scope: 'project', project: 'agent-company', kind: 'fact', text: 'שעות שקט בהתראות נמדדו' });
    const open = e.add('עיצוב מסך ההתראות', 'parked');
    const idea = e.add('רעיון לצליל', 'proposal');
    const closed = e.add('התראה כפולה', 'done', { summary: 'כל התראה מגיעה פעם אחת' });
    e.add('בוטלה', 'done', { labels: ['cancelled'] });
    e.add('של פרויקט אחר', 'parked', { project: 'other' });
    const old = e.add('ישנה', 'done');
    e.hq.store.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(e.hq.store.now() - 10 * 86_400_000, old);

    const id = e.open({ source_kind: 'quote', source: 'תשתיקו אותן בלילה', source_ref: 'm-1', goal: 'לילה בלי הפרעות' }).task;
    const { body } = await e.launched(id);
    const page = body.slice(body.indexOf('# Around this task'));
    assert.ok(body.indexOf('THE BRIEF') < body.indexOf('# Around this task'), 'after the brief');
    assert.match(page, /The task above decides; this is only background/);
    assert.match(page, /\*\*The project\*\*\nA server that runs agents\.\n/);
    assert.ok(!page.includes('More about it'));
    assert.match(page, /- Goal: לילה בלי הפרעות\n- The owner: «תשתיקו אותן בלילה» \(m-1\)/);
    assert.match(page, /שעות שקט: מ-22:00 עד 07:00 The owner: «מעשר בלילה»/);
    assert.ok(!page.includes('תקלה תמיד עם צליל'), 'one word in common is not related');
    assert.ok(!page.includes('פרויקט אחר'), 'another project\'s decisions and tasks stay out');
    assert.ok(!page.includes('נמדדו'), 'decisions only');
    assert.ok(page.includes(`- t${open} · parked · עיצוב מסך ההתראות`));
    assert.ok(page.includes(`- t${idea} · proposal, not approved · רעיון לצליל`));
    assert.match(page, new RegExp(`- t${closed} · \\d{4}-\\d\\d-\\d\\d · התראה כפולה: כל התראה מגיעה פעם אחת`));
    assert.ok(!page.includes('בוטלה') && !page.includes('ישנה'));
    assert.ok(!page.includes(`- t${id} ·`), 'not itself');
  } finally { await e.cleanup(); }
});

test('an answer to a question: the words of the question are not the owner\'s', async () => {
  const e = await env();
  try {
    const ask = e.op('ask', { question: 'לכבות הכול?', headline: 'כיבוי ההתראות', options: ['רק בלילה'] }).ref!;
    e.hq.mailbox.answer(ask, 'רק בלילה', 'owner');
    const from = (source: string, n = '') => e.open({ source_kind: 'quote', source, source_ref: `${ask}-answer${n}`, goal: 'y' }).warning;
    assert.equal(from('רק בלילה'), undefined);
    // Put back and answered again: the second answer has an id of its own.
    e.hq.store.db.prepare(`UPDATE asks SET state = 'open' WHERE id = ?`).run(ask);
    e.hq.mailbox.answer(ask, 'בעצם תמיד', 'owner');
    assert.equal(from('בעצם תמיד', '-2'), undefined);
    assert.match(from('רק בלילה', '-2')!, /not word for word/, 'the first answer is not in the second');
    assert.equal(from('רק בלילה'), undefined, 'the first one stays');
    assert.match(from('כיבוי ההתראות')!, /not word for word/);
  } finally { await e.cleanup(); }
});

test('the title of a card he answered is not his words; what he wrote on it is', async () => {
  const e = await env();
  try {
    const go = (headline: string) => Number(e.op('request_go', { what: 'הכול', headline }).ref!.slice('inbox-'.length));
    const from = (source: string, ref: string) => e.open({ source_kind: 'quote', source, source_ref: ref, goal: 'y' }).warning;
    const title = 'לשחרר לשרת: "הכתבה": מהר';

    const no = e.hq.mailbox.reply(go(title), 'לא, עוד מוקדם').message!.id;
    assert.match(from('לשחרר לשרת', no)!, /not word for word/);
    assert.match(from('מהר', no)!, /not word for word/, 'also the end of a title with quotes and colons');
    const free = e.hq.mailbox.reply(go(title), 'קודם תבדקו בטלפון, ואז נדבר').message!.id;
    assert.match(from('לשחרר לשרת', free)!, /not word for word/);
    assert.equal(from('קודם תבדקו בטלפון', free), undefined);

    const id = go(title);
    const done = e.hq.mailbox.complete(id, { note: 'GO, אבל רק לשרת' }).message!.id;
    assert.match(from('לשחרר לשרת', done)!, /not word for word/);
    assert.equal(from('אבל רק לשרת', done), undefined);
    const bare = e.hq.mailbox.complete(go(title)).message!.id;
    assert.match(from('לשחרר לשרת', bare)!, /not word for word/);

    // Passed on to whoever answers for a closed worker: the note around it is hq's, the words are still his.
    e.hq.store.db.prepare(`INSERT INTO messages (id, from_identity, to_identity, kind, body, created_at) VALUES ('m-7', 'owner', 'yoav', 'tell', 'תכבו בלילה', 1),
      ('m-7-fwd', 'owner', 'yoav', 'tell', 'רן כתב ל-עובד, שכבר נסגר (המשימה הסתיימה), ולכן זה מגיע אליך:\nתכבו בלילה', 1)`).run();
    assert.match(from('המשימה הסתיימה', 'm-7-fwd')!, /not word for word/);
    assert.equal(from('תכבו בלילה', 'm-7-fwd'), undefined);
  } finally { await e.cleanup(); }
});

test('common words do not make a decision related', async () => {
  const e = await env();
  try {
    e.decide('The colour of the button for the login');
    const id = e.open({ name: 'Backups for the server and the disk' }).task;
    assert.ok(!(await e.page(id))!.includes('colour'));
  } finally { await e.cleanup(); }
});

test('no data, no page; a part without data has no heading', async () => {
  const e = await env('---\nproject: agent-company\nstatus: active\n---\n# The charter\n');
  try {
    const id = e.open().task;
    const { body } = await e.launched(id);
    assert.ok(!body.includes('Around this task'));
    e.add('עיצוב', 'parked');
    const page = (await e.page(id))!;
    assert.match(page, /\*\*Open tasks beside it\*\*/);
    assert.ok(!/The project\*\*|Why this task|Decisions|Closed lately/.test(page));
  } finally { await e.cleanup(); }
});

test('the page has a ceiling, and what does not fit goes from the end', async () => {
  const e = await env();
  try {
    const long = 'שעות שקט בהתראות '.repeat(60);
    for (let i = 0; i < 12; i++) { e.decide(`${i} ${long}`, { quote: long }); e.add(`${i} ${long}`, 'parked'); e.add(`${i} ${long}`, 'done', { summary: long }); }
    const id = e.open({ source_kind: 'goal', source: long.repeat(2), goal: long }).task;
    const page = (await e.page(id))!;
    assert.ok(page.length <= TASK_CONTEXT_MAX && page.length > TASK_CONTEXT_MAX / 2, `${page.length}`);
    assert.match(page, /Why this task exists/);
  } finally { await e.cleanup(); }
});

test('the system prompt is the same with a full page and with an empty one', async () => {
  const e = await env();
  try {
    const bare = e.open({ name: 'א' }).task;
    const a = await e.launched(bare);
    e.decide('שעות שקט בהתראות: מ-22:00');
    const full = e.open({ source_kind: 'rule', source: 'SOURCE TEXT', goal: 'GOAL TEXT' }).task;
    const b = await e.launched(full);
    assert.match(b.body, /SOURCE TEXT[\s\S]*Decisions that may be related/);
    assert.ok(!b.system.includes('SOURCE TEXT') && !b.system.includes('GOAL TEXT') && !b.system.includes('Around this task'));
    const cut = (s: string) => s.slice(0, s.indexOf('# You are'));
    assert.ok(cut(a.system).includes('# The charter'));
    assert.equal(cut(b.system), cut(a.system), 'the part every worker of the project shares, byte for byte');
  } finally { await e.cleanup(); }
});

test('a page that cannot be put together does not hold the task: it starts without it, with an event', async () => {
  const e = await env();
  try {
    const id = e.open().task;
    e.hq.ingest.recall = () => { throw new Error('search is down'); };
    const { body } = await e.launched(id);
    assert.ok(body.includes('THE BRIEF') && !body.includes('Around this task'));
    const ev = e.hq.store.db.prepare(`SELECT data FROM events WHERE type = 'task.context_failed'`).get() as { data: string };
    assert.match(ev.data, /search is down/);
  } finally { await e.cleanup(); }
});
