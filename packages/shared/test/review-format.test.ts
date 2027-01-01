import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasFixedAfterNarrow, isNarrowReview, isOwnerReview, isSideReview, reviewDecision, reviewVerdict, withoutCodeBlocks } from '../src/index.ts';

test('reviewDecision: a whole decision line in either language and either word', () => {
  assert.equal(reviewDecision('**Decision: approve**'), 'approve');
  assert.equal(reviewDecision('x\n**החלטה: changes**\n'), 'changes');
  assert.equal(reviewDecision('**החלטה: אישור**'), 'approve');
  assert.equal(reviewDecision('**החלטה: שינויים**'), 'changes');
  assert.equal(reviewDecision('**Decision:** approve'), 'approve');
  assert.equal(reviewDecision('**DECISION: Changes**\r\n'), 'changes');
  assert.equal(reviewDecision('the **Decision: approve** waits'), null);
  assert.equal(reviewDecision('**Decision: approve'), null);
  assert.equal(reviewDecision('**Decision: maybe**'), null);
  assert.equal(reviewDecision(undefined), null);
});

test('isNarrowReview: heading lines, one of them narrow, then `reviewed:`', () => {
  const sha = 'c'.repeat(40);
  assert.equal(isNarrowReview(`## Narrow review · x\nreviewed: ${sha}\n`), true);
  assert.equal(isNarrowReview(`\n## סקירה מצומצמת\n## Narrow review · x\nreviewed: ${sha}`), true);
  assert.equal(isNarrowReview(`## סקירה מצומצמתת\nreviewed: ${sha}`), false);
  assert.equal(isNarrowReview(`## Independent review\nreviewed: ${sha}\n\`\`\`\n## Narrow review\nreviewed: ${sha}\n\`\`\``), false);
  assert.equal(isNarrowReview(`## Narrow review\n\nreviewed: ${sha}`), true);
});

test('code blocks: blanked, closed only by a matching fence, and an unclosed one runs to the end', () => {
  assert.equal(reviewDecision('```\n**Decision: approve**\n```'), null);
  assert.equal(reviewDecision('````\n```\n**Decision: approve**\n````\n**Decision: changes**'), 'changes');
  assert.equal(reviewDecision('```\nx\n**Decision: approve**'), null);
  assert.equal(withoutCodeBlocks('a\n~~~\nb\n~~~\nc'), 'a\n\n\n\nc');
  assert.equal(isNarrowReview(`##Narrow review\nreviewed: ${'c'.repeat(7)}`), true);
  assert.equal(isNarrowReview(`### Narrow review\nreviewed: ${'c'.repeat(7)}`), false);
});

test('my-company #587: a blank line after the heading, `request-changes`, then fixed-after-narrow approves the head', () => {
  // The comments of the PR as posted, 12/12/2026 (the prose of the findings cut short; every line the gate reads kept).
  const full = { body: '## Independent review · reviewer\n\nreviewed: 70ff614a8d6bb2ffa1a3fa20851c803f4a11af74\n\n### מה בדקתי\n- …\n\n### ממצאים\n1. **בינוני: …**\n\n**Decision: request-changes**\n', createdAt: '2026-12-12T19:26:18Z' };
  const narrow = { body: '## Narrow review · reviewer\n\nreviewed: 1be5b3a0b476c2c8a1f4081f286331424a500d41\n\n### מה בדקתי\n`git diff 70ff614a..1be5b3a0`: …\n\n### ממצאים\n1. **בינוני: …**\n   - …\n\n**Decision: request-changes**\n', createdAt: '2026-12-12T19:27:18Z' };
  const fixed = { body: 'fixed-after-narrow: ad637206b0f237e31b34b7af8a73a88c4eeba7e7', createdAt: '2026-12-12T19:27:51Z' };
  assert.equal(isNarrowReview(narrow.body), true);
  assert.equal(reviewDecision(narrow.body), 'changes');
  assert.equal(reviewVerdict({ headRefOid: 'ad637206b0f237e31b34b7af8a73a88c4eeba7e7', comments: [full, narrow, fixed] })?.verdict, 'approve');
  assert.equal(reviewVerdict({ headRefOid: '1be5b3a0b476c2c8a1f4081f286331424a500d41', comments: [full, narrow] })?.verdict, 'changes');
});

test('blank lines between and after the headings count for nothing; a narrow review with no decision asked for changes', () => {
  const sha = 'c'.repeat(40);
  const head = 'd'.repeat(40);
  assert.equal(isNarrowReview(`## סקירה מצומצמת\n\n## Narrow review · x\n\n\nreviewed: ${sha}`), true);
  assert.equal(isNarrowReview(`## Narrow review · x\n\ntext\nreviewed: ${sha}`), false);
  assert.equal(isNarrowReview(`## Narrow review · x\n\n\`reviewed: ${sha}\`\n`), true, 'in backticks');
  assert.equal(isNarrowReview(`## Narrow review · x\n  reviewed: ${sha}\n`), true, 'indented');
  assert.equal(isSideReview(`## Owner review · tamar\n\n## סקירת בעלים\nreviewed: ${sha}`), true);
  assert.equal(isOwnerReview(`\n## סקירה בלתי תלויה\n\n## Owner review · tamar\n`), true);
  assert.equal(reviewDecision('**Decision: request changes**'), 'changes');
  const items = (narrowDecision: string) => [
    { body: `## Narrow review · x\n\nreviewed: ${sha}\n\n${narrowDecision}`, createdAt: '1' },
    { body: `fixed-after-narrow: ${head}`, createdAt: '2' },
  ];
  assert.equal(reviewVerdict({ headRefOid: head, comments: items('') })?.verdict, 'approve', 'no decision line');
  assert.equal(reviewVerdict({ headRefOid: head, comments: items('**Decision: approve**') }), null, 'a narrow approve');
  assert.equal(hasFixedAfterNarrow({ headRefOid: head, comments: items('**Decision: approve**') }), true);
  assert.equal(hasFixedAfterNarrow({ headRefOid: sha, comments: items('') }), false);
});

const HEAD = 'd'.repeat(40);
const BEFORE = 'e'.repeat(40);
/** Bodies as the comments of one PR, a minute apart. */
const on = (...bodies: string[]) => ({ headRefOid: HEAD, comments: bodies.map((body, i) => ({ body, createdAt: `2026-01-01T10:0${i}` })) });
const approved = `## Independent review · Ada\nreviewed: ${HEAD}\n\n**Decision: approve**\n`;

test('`changes` on the head blocks after an approve, however its lines are written', () => {
  assert.equal(reviewVerdict(on(approved))?.verdict, 'approve');
  for (const lines of [
    `reviewed: ${HEAD} (second look)\n\n**Decision: changes**`,
    `**reviewed: ${HEAD}**\n\n**Decision: changes**`,
    `**reviewed:** \`${HEAD}\`\n\n**Decision:** changes, see the two notes`,
    `Reviewed ${HEAD.slice(0, 7)}\nDecision: changes`,
    `- reviewed: ${HEAD}\n- Decision: request changes`,
    `### reviewed: ${HEAD.slice(0, 12)}, again\n### Decision: Changes requested`.replace('Changes requested', 'requested changes'),
    `reviewed commit: ${HEAD}\n**החלטה: שינויים**`,
    // The decision before the line, none at all, in words nobody listed, on the next line, and a range that ends at the head.
    `**Decision: changes**\n\nreviewed: ${HEAD} (second look)`,
    `reviewed: ${HEAD} (second look)\n\n1. [severe] a.ts:3 loses the row`,
    ...['**Decision: needs changes**', '**Decision: not approved**', '**Decision: ❌ changes**', '**Verdict: changes**', '**Decision: not yet**', '### Decision\n\nchanges']
      .map((d) => `reviewed: ${HEAD} (second look)\n\n${d}`),
    `reviewed: ${BEFORE}..${HEAD}\n\n**Decision: changes**`,
    ...[`\`${BEFORE}\`..\`${HEAD}\``, `${BEFORE} .. ${HEAD}`, `${BEFORE} → ${HEAD}`, `commit ${HEAD}`].map((r) => `reviewed: ${r}\n\n**Decision: changes**`),
    `Reviewed at ${HEAD}\n\nNeeds work.`,
    `reviewed: ${HEAD} - ${BEFORE} was the one before\n\n**Decision: changes**`,
    `reviewed: ${HEAD}\n\nDecision: approve? no, changes needed`,
  ]) {
    const late = `## Independent review · Bob\n${lines}\n`;
    const v = reviewVerdict(on(approved, late));
    assert.equal(v?.verdict, 'changes', lines);
    assert.equal(v?.item.body.trim(), late.trim(), 'the one that blocks is the one named');
  }
});

test('`changes` of the design review or of an area owner blocks too, until the same one approves the head', () => {
  for (const [who, other] of [['Design review · Noa', 'Owner review · Tamar'], ['Owner review · Tamar', 'Owner review · Lior'], ['סקירת עיצוב · נועה', 'Owner review · Tamar']]) {
    const says = (heading: string, decision: string, tail = '') => `## ${heading}\nreviewed: ${HEAD}${tail}\n\n**Decision: ${decision}**\n`;
    assert.equal(reviewVerdict(on(approved, says(who!, 'changes')))?.verdict, 'changes', who);
    assert.equal(reviewVerdict(on(approved, `## ${who}\n**Decision: changes**\n\nreviewed: ${HEAD}\n`))?.verdict, 'changes', `${who}: the decision first`);
    assert.equal(reviewVerdict(on(approved, `## ${who}\nreviewed: ${HEAD}\n\n1. The button is cut.\n`))?.verdict, 'changes', `${who}: findings and no decision`);
    assert.equal(reviewVerdict(on(approved, `## ${who}\n**Decision: approve**\n\nreviewed: ${HEAD}\n`))?.verdict, 'approve', `${who}: approve first`);
    assert.equal(reviewVerdict(on(says(who!, 'changes'), approved))?.verdict, 'changes', `${who}: an independent approve does not answer for it`);
    assert.equal(reviewVerdict(on(approved, says(who!, 'changes'), says(other!, 'approve')))?.verdict, 'changes', `${who}: nor does ${other}`);
    assert.equal(reviewVerdict(on(approved, says(who!, 'changes'), says(who!, 'approve', ' (second look)')))?.verdict, 'changes', 'approving is strict');
    assert.equal(reviewVerdict(on(approved, says(who!, 'changes'), says(who!, 'approve')))?.verdict, 'approve', who);
  }
  assert.equal(reviewVerdict(on(`## Design review · Noa\nreviewed: ${HEAD}\n\n**Decision: approve**\n`)), null, 'it never approves a PR by itself');
});

test('`changes` that names no commit, and GitHub\'s own "Request changes", block as well', () => {
  const unnamed = '## Independent review · Bob\n\n**Decision: changes**\n';
  assert.equal(reviewVerdict(on(approved, unnamed))?.verdict, 'changes');
  assert.equal(reviewVerdict(on(unnamed, approved))?.verdict, 'approve', 'before the approve: about an earlier commit');
  const pressed = (oid: string) => ({ ...on(approved), reviews: [{ body: 'Two things to fix.', submittedAt: '2026-01-01T11:00', state: 'CHANGES_REQUESTED', commit: { oid } }] });
  assert.equal(reviewVerdict(pressed(HEAD))?.verdict, 'changes');
  assert.equal(reviewVerdict(pressed(BEFORE))?.verdict, 'approve');
});

test('what does not block: an earlier commit, a sentence, a quote, a code block; a strict approve after it clears', () => {
  const late = `## Independent review · Bob\nreviewed: ${HEAD} (second look)\n\n**Decision: changes**\n`;
  assert.equal(reviewVerdict(on(approved, late, approved))?.verdict, 'approve');
  assert.equal(reviewVerdict(on(approved, late, approved.replace(`reviewed: ${HEAD}`, `**reviewed: ${HEAD}**`)))?.verdict, 'changes', 'approving stays strict');
  for (const body of [
    `## Independent review · Bob\nreviewed: ${BEFORE} (second look)\n\n**Decision: changes**\n`,
    `The one that says reviewed: ${HEAD} had Decision: changes, and it is fixed.`,
    `> reviewed: ${HEAD}\n> **Decision: changes**`,
    `\`\`\`\nreviewed: ${HEAD}\n**Decision: changes**\n\`\`\``,
    'Decision: changes to the docs come later',
    `Fixed what the last review asked.\nReviewed ${HEAD} again myself.`,
    `## Narrow review · Bob\nreviewed: ${HEAD}..${BEFORE}\n\n**Decision: changes**\n`,
    `## Narrow review · Bob\nreviewed: ${HEAD} → ${BEFORE}\n\n**Decision: changes**\n`,
    `## After the review\n- Reviewed ${HEAD} myself, all green\n`,
    `${approved}\nVerdict: changes from the first round are all closed\n`,
    `${approved}\n### Decision\n\nChanges asked for in round one are in.\n`,
  ]) assert.equal(reviewVerdict(on(approved, body))?.verdict, 'approve', body);
});

test('a long run of spaces or marks after `reviewed` does not hold the reader (it runs in hq too)', () => {
  for (const run of [' ', '*']) {
    const t = performance.now();
    reviewVerdict({ headRefOid: 'a'.repeat(40), comments: [{ body: `## Independent review · x\nreviewed${run.repeat(20_000)}!\n**Decision: changes**`, createdAt: '2026-01-01' }] });
    assert.ok(performance.now() - t < 500, JSON.stringify(run));
  }
});

test('a long run after `reviewed` does not hide a review that asks for changes', () => {
  const head = 'a'.repeat(40), sp = ' '.repeat(41);
  const ok = `## Independent review · x\nreviewed: ${head}\n**Decision: approve**`;
  const verdict = (...bodies: string[]) => reviewVerdict({ headRefOid: head, comments: bodies.map((body, i) => ({ body, createdAt: `2026-01-0${i + 1}` })) });
  const approved = verdict(ok);
  for (const no of [`reviewed:${sp}${head} (second look)\nVerdict: changes`, `reviewed${sp}:${head}\nVerdict: changes`, `reviewed${sp}commit${sp}:${sp}${head}\nVerdict: changes`])
    assert.notDeepEqual(verdict(ok, no), approved, no.slice(0, 30));
});
