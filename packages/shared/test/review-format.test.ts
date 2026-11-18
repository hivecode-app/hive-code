import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNarrowReview, reviewDecision, withoutCodeBlocks } from '../src/index.ts';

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
  assert.equal(isNarrowReview(`## Narrow review\n\nreviewed: ${sha}`), false);
});

test('code blocks: blanked, closed only by a matching fence, and an unclosed one runs to the end', () => {
  assert.equal(reviewDecision('```\n**Decision: approve**\n```'), null);
  assert.equal(reviewDecision('````\n```\n**Decision: approve**\n````\n**Decision: changes**'), 'changes');
  assert.equal(reviewDecision('```\nx\n**Decision: approve**'), null);
  assert.equal(withoutCodeBlocks('a\n~~~\nb\n~~~\nc'), 'a\n\n\n\nc');
  assert.equal(isNarrowReview(`##Narrow review\nreviewed: ${'c'.repeat(7)}`), true);
  assert.equal(isNarrowReview(`### Narrow review\nreviewed: ${'c'.repeat(7)}`), false);
});
