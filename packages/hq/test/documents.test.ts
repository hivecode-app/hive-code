import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docMinutes, docSections, docWarnings } from '../src/artifact-doc.ts';
import { unverified } from '../src/task-context.ts';
import { ARTIFACT_TTL, type ShowArgs } from '../src/artifacts.ts';
import { ORG_YAML, makeEnv, pairDevice } from './helpers.ts';

const DOC = `# מה לקחת מאפטו

פתיח.

## צבעים

טקסט.

[choice: לקחת | לא לקחת]

## כפתורים

[choice: לקחת | לא לקחת]

### גודל

\`\`\`
## לא כותרת
[choice: א | ב]
\`\`\`
`;

async function docEnv() {
  const env = await makeEnv({ noStart: true, org: `${ORG_YAML}owner_language: he\n` });
  await env.hq.start({ listen: true, timers: false });
  const base = `http://127.0.0.1:${env.hq.port}`, admin = readFileSync(join(env.cfg.stateDir, 'api-token'), 'utf8').trim(), device = pairDevice(env.hq);
  const call = async (method: string, path: string, body?: unknown, token = device) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, headers: r.headers, body: (() => { try { return JSON.parse(text); } catch { return text; } })() as any };
  };
  let n = 0;
  const show = async (args: Omit<ShowArgs, 'title'> & { title?: string }) => {
    const shown = env.hq.artifacts.stage('eli', { title: 'מסמך', ...args }, `doc-${++n}`);
    return { ...shown, warnings: await env.hq.artifacts.finish(shown.id, shown.version) };
  };
  return { ...env, call, admin, show };
}

test('sections: every heading but the title, told apart when repeated, with a choice only from outside code', () => {
  assert.deepEqual(docSections(DOC), [
    { title: 'צבעים', options: ['לקחת', 'לא לקחת'] }, { title: 'כפתורים', options: ['לקחת', 'לא לקחת'] }, { title: 'גודל', options: [] }]);
  assert.deepEqual(docSections('## A\n## A\n[choice: one]\n[choice: x | y | x]\n# B').map((s) => [s.title, s.options.length]), [['A', 0], ['A (2)', 2], ['B', 0]]);
  assert.deepEqual(docSections('## A\n## A\n## A (2)\n## A').map((s) => s.title), ['A', 'A (2)', 'A (2) (2)', 'A (3)']);
  assert.equal(docMinutes('מילה '.repeat(1000)), 5);
  assert.equal(docMinutes(''), 1);
});

test('warnings name what will not show as the worker meant', () => {
  const warnings = docWarnings('[choice: A | B]\n## S\n[choice: A]\n![x](https://e.com/a.png)\n![x](gone.png)\n![x](a.svg)\ntext ![x](a.png)\n<b>bold</b>\n`<b>`', '/nowhere').join('\n');
  for (const w of [/belongs under a heading/, /2 to 4 different options/, /not loaded from the network/, /not found next to index\.md: gone\.png/, /must be PNG/, /line of its own/, /HTML shows as plain text/]) assert.match(warnings, w);
  assert.deepEqual(docWarnings(DOC, '/nowhere'), []);
  assert.match(docWarnings('## S\n[choice: A | B]\n[choice: C | D]', '/nowhere').join(), /one choice, this one shows as text: \[choice: C/);
});

test('a line made to be slow is read in linear time', () => {
  const n = 100_000;
  for (const line of [`# a${' '.repeat(n)}b`, `#${' '.repeat(n)}a\rb`, `#${' '.repeat(n)}a\u2028b`, `[choice: a${' '.repeat(n)}`, `[choice:${' '.repeat(n)}`, '![](a'.repeat(n / 5), '!['.repeat(n / 2), ']('.repeat(n / 2), '<b '.repeat(n / 3), '`'.repeat(n), '## A\n'.repeat(n / 5)]) {
    const from = performance.now();
    docSections(line); docWarnings(line, '/nowhere'); docMinutes(line);
    assert.ok(performance.now() - from < 1500, `${line.slice(0, 12)}: ${Math.round(performance.now() - from)}ms`);
  }
});

test('a document from text, a file or a directory; versions keep their own text; a page and a document do not trade places', async () => {
  const env = await docEnv(), dir = mkdtempSync(join(tmpdir(), 'doc-'));
  try {
    const first = await env.show({ markdown: DOC });
    const card = env.hq.mailbox.get(`artifact-${first.id}`)!;
    assert.match(card.body, /מסמך · נשמר בלי הגבלת זמן/);
    assert.equal(card.artifact!.kind, 'doc'); assert.equal(card.artifact!.choices, 2); assert.equal(card.artifact!.minutes, 1);
    writeFileSync(join(dir, 'new.md'), '# חדש\n\n<script>alert(1)</script>');
    const second = await env.show({ path: join(dir, 'new.md'), id: first.id });
    assert.equal(second.version, 2); assert.match(second.warnings.join(), /HTML shows as plain text/);
    assert.match(readFileSync(join(env.hq.artifacts.version(first.id, 2)!.path, 'index.html'), 'utf8'), /&lt;script&gt;/);
    assert.match((await env.call('GET', `/api/artifacts/${first.id}/document`)).body.document.markdown, /# חדש/);
    assert.equal((await env.call('GET', `/api/artifacts/${first.id}/document?version=1`)).body.document.markdown, DOC);
    assert.equal((await env.call('GET', `/api/artifacts/${first.id}/document?version=9`)).status, 404);
    await assert.rejects(env.show({ html: '<p>x</p>', id: first.id }), /is a document/);
    const page = await env.show({ html: '<p>x</p>' });
    await assert.rejects(env.show({ markdown: '# x', id: page.id }), /is a page/);
    assert.equal((await env.call('GET', `/api/artifacts/${page.id}/document`)).status, 404);
    await assert.rejects(env.show({ markdown: ' \n' }), /empty/);
    await assert.rejects(env.show({ markdown: 'x'.repeat(1024 * 1024 + 1) }), /1MB/);
    await assert.rejects(env.show({ markdown: '# x', html: '<p>' }), /exactly one/);
    assert.deepEqual((await env.call('GET', '/api/files?kind=documents')).body.files.map((f: any) => f.id), [first.id]);
    assert.deepEqual((await env.call('GET', '/api/files?kind=apps')).body.files.map((f: any) => f.id), [page.id]);
  } finally { await env.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test('a document stays after thirty days, a page does not', async () => {
  const env = await docEnv();
  try {
    const doc = await env.show({ markdown: DOC }), page = await env.show({ html: '<p>x</p>' });
    env.clock.advance(ARTIFACT_TTL * 12); env.hq.artifacts.sweep();
    assert.equal(env.hq.artifacts.get(page.id)!.expired, 1);
    assert.equal(env.hq.artifacts.get(doc.id)!.expired, 0);
    assert.ok(existsSync(env.hq.artifacts.version(doc.id, 1)!.path));
    assert.equal((await env.call('GET', `/api/artifacts/${doc.id}`)).body.artifact.expired, false);
    assert.equal((await env.call('GET', `/api/artifacts/${doc.id}/document`)).status, 200);
    assert.throws(() => env.hq.artifacts.keep(doc.id, false), /always kept/);
  } finally { await env.cleanup(); }
});

test('an image comes from the document\'s own directory, of its version, and from nowhere else', async () => {
  const env = await docEnv(), dir = mkdtempSync(join(tmpdir(), 'doc-img-'));
  try {
    mkdirSync(join(dir, 'img'));
    writeFileSync(join(dir, 'index.md'), '# x\n\n![a](img/a%20b.png)'); writeFileSync(join(dir, 'img', 'a b.png'), 'png'); writeFileSync(join(dir, 'secret.txt'), 'no');
    const doc = await env.show({ path: dir });
    assert.deepEqual(doc.warnings, []);
    const image = (src: string, version = 1) => env.call('GET', `/api/artifacts/${doc.id}/image?version=${version}&src=${encodeURIComponent(src)}`);
    const ok = await image('img/a%20b.png');
    assert.equal(ok.status, 200); assert.equal(ok.headers.get('content-type'), 'image/png'); assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    for (const src of ['secret.txt', '../v1/../../../api-token', '/etc/passwd', '../../x.png', 'gone.png', '%', '']) assert.equal((await image(src)).status, 404, src);
    assert.equal((await image('img/a%20b.png', 2)).status, 404);
    const outside = join(dir, 'outside.png'); writeFileSync(outside, 'x');
    symlinkSync(outside, join(env.hq.artifacts.version(doc.id, 1)!.path, 'link.png'));
    assert.equal((await image('link.png')).status, 404);
    assert.equal((await env.call('GET', `/api/artifacts/${doc.id}/image?version=1&src=img/a%20b.png`, undefined, 'nope')).status, 401);
  } finally { await env.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test('a note reaches the worker with the section\'s name, once, and never answers a question that is open', async () => {
  const env = await docEnv();
  try {
    const doc = await env.show({ markdown: DOC });
    const ask = env.hq.mailbox.ask({ from: 'eli', question: 'להמשיך?', blocking: false } as any);
    const send = (body: object, token?: string) => env.call('POST', `/api/artifacts/${doc.id}/notes`, { version: 1, msg_id: 'note-1', ...body }, token);
    const sent = await send({ section: 'צבעים', text: ' כהה מדי ', dictated: true });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const m = env.hq.mailbox.get('note-1')!;
    assert.equal(m.body, '> מסמך: מסמך · גרסה 1 · סעיף: צבעים\n\nכהה מדי');
    assert.equal(m.to_identity, 'eli'); assert.equal(m.from_identity, 'owner'); assert.equal(m.ref, `artifact-${doc.id}`); assert.equal(!!m.dictated, true);
    assert.equal(env.hq.mailbox.getAsk(ask.id)!.state, 'open');
    await send({ section: 'צבעים', text: 'כהה מדי' });
    await send({ msg_id: 'note-2', text: 'על הכול' });
    assert.equal(env.hq.mailbox.get('note-2')!.body, '> מסמך: מסמך · גרסה 1\n\nעל הכול');
    const { notes } = (await env.call('GET', `/api/artifacts/${doc.id}/document`)).body.document;
    assert.deepEqual(notes.map((x: any) => [x.section, x.text, x.dictated]), [['צבעים', 'כהה מדי', true], [null, 'על הכול', false]]);
    assert.equal((await send({ msg_id: 'n3', section: 'אין כזה', text: 'x' })).status, 400);
    assert.equal((await send({ msg_id: 'n4', text: '  ' })).status, 400);
    assert.equal((await send({ msg_id: 'n5', text: 'x' }, env.admin)).status, 403, 'a worker never writes as the owner');
  } finally { await env.cleanup(); }
});

test('choices are saved as he marks, reach the worker only when sent, and stay in the next version', async () => {
  const env = await docEnv();
  try {
    const doc = await env.show({ markdown: DOC });
    const at = `/api/artifacts/${doc.id}`, mark = (section: string, choice: string | null, token?: string) => env.call('PUT', `${at}/choice`, { version: 1, section, choice }, token);
    const choices = async () => (await env.call('GET', `${at}/document`)).body.document.choices;
    const inbox = () => env.hq.mailbox.list('eli').filter((m) => m.from_identity === 'owner').length, before = inbox();
    assert.equal((await env.call('POST', `${at}/choices/send`, { version: 1, msg_id: 'c0' })).status, 400, 'nothing to send');
    assert.equal((await mark('צבעים', 'לקחת')).status, 200);
    await mark('כפתורים', 'לקחת'); await mark('כפתורים', null);
    assert.deepEqual(await choices(), [{ section: 'צבעים', choice: 'לקחת', sent: null }]);
    assert.equal(inbox(), before);
    assert.equal((await mark('צבעים', 'אולי')).status, 400);
    assert.equal((await mark('גודל', 'לקחת')).status, 400);
    assert.equal((await mark('צבעים', 'לא לקחת', env.admin)).status, 403);
    assert.equal((await env.call('POST', `${at}/choices/send`, { version: 1, msg_id: 'c1' }, env.admin)).status, 403);
    assert.equal((await env.call('POST', `${at}/choices/send`, { version: 1, msg_id: 'c1' })).status, 200);
    assert.equal(env.hq.mailbox.get('c1')!.body, '> מסמך: מסמך · גרסה 1 · הבחירות\n> - צבעים: **לקחת**\n> עוד לא סומנו: 1 מתוך 2');
    assert.deepEqual(await choices(), [{ section: 'צבעים', choice: 'לקחת', sent: 'לקחת' }]);
    assert.match(unverified(env.hq.store, 'לקחת', 'c1') ?? '', /not word for word/, 'the options are not his words');
    await mark('צבעים', 'לא לקחת'); await mark('צבעים', null);
    assert.deepEqual(await choices(), [{ section: 'צבעים', choice: 'לקחת', sent: 'לקחת' }], 'back to what the worker has');
    await env.show({ markdown: DOC + '\n## חדש\n', id: doc.id });
    await mark('צבעים', 'לא לקחת');
    assert.deepEqual(await choices(), [{ section: 'צבעים', choice: 'לא לקחת', sent: 'לקחת' }]);
  } finally { await env.cleanup(); }
});
