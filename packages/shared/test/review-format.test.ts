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
