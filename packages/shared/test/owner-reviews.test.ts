import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inArea, inPaths, isOwnerReview, isSideReview, ownerReviewsOfRepo, ownersNamed, regionFiles, reviewedSha, reviewOwner } from '../src/index.ts';

const RULE = {
  reviewer: 'lior', area: 'delivery', paths: ['packages/hq/src/mailbox.ts', 'docs/inv/'], doc: null, waitMinutes: 30,
  regions: ['the copies: pendingFor in scheduler.ts (restIdle)', 'packages/hq/src/wakes.ts: a wake', 'docs/spec/B-architecture.md B.4'],
};

test('regions name files; a bare name matches at any path, a path only itself', () => {
  assert.deepEqual(regionFiles(RULE), ['scheduler.ts', 'packages/hq/src/wakes.ts', 'docs/spec/B-architecture.md']);
  assert.ok(inArea(RULE, 'packages/hq/src/scheduler.ts'));
  assert.ok(inArea(RULE, 'packages/hq/src/wakes.ts'));
  assert.ok(!inArea(RULE, 'other/wakes.ts'));
  assert.ok(inArea(RULE, 'docs/inv/x.md'), 'a path that ends with / is a folder');
  assert.ok(!inArea(RULE, 'packages/hq/src/mailbox.test.ts'));
  assert.ok(inPaths(RULE, 'packages/hq/src/mailbox.ts'));
  assert.ok(!inPaths(RULE, 'packages/hq/src/scheduler.ts'), 'a region is not a path');
});

test('an owner review: its heading, the owner it names, its reviewed sha', () => {
  const body = `## Owner review\nreviewed: ${'a'.repeat(40)}\narea: worktrees (adi)\n\n**Decision: approve**\n\nmor's region is untouched`;
  assert.ok(isOwnerReview(body));
  assert.ok(isSideReview('## Design review · Noa\nreviewed: abcdef1'));
  assert.ok(!isOwnerReview('## Independent review · x\n\nan owner review is needed'));
  const aliases = { adi: ['adi', 'עדי'], lior: ['lior', 'ליאור'] };
  assert.equal(reviewOwner(body, aliases), 'adi', 'the body text does not name the owner');
  assert.equal(reviewOwner(`## Owner review · Tamar\nreviewed: abcdef1\narea: accounts (tamar); lior's region untouched`, { ...aliases, tamar: ['tamar'] }), 'tamar',
    'the heading wins over the area line');
  assert.equal(reviewOwner('## Owner review\narea: adi and lior', aliases), null, 'two owners on the area line: neither');
  assert.equal(reviewOwner('## Owner review · adi, lior', aliases), null, 'two in the heading: neither');
  assert.deepEqual(ownersNamed('## סקירת בעלים · ליאור', aliases), ['lior']);
  assert.deepEqual(ownersNamed('## Owner review · Liora', aliases), []);
  assert.equal(reviewedSha(body), 'a'.repeat(40));
  assert.equal(reviewedSha('```\nreviewed: abcdef1\n```'), null);
  assert.equal(reviewedSha('ראיתי את reviewed: abcdef1 הקודם\nreviewed: 1234567\n'), '1234567', 'a mention inside a sentence is not the mark (task 2336)');
  assert.equal(reviewedSha('  `reviewed: ABCDEF1`  '), 'abcdef1');
});

test('ownerReviewsOfRepo: the charter of the repo, and the owners by id and name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-reviews-'));
  mkdirSync(join(dir, 'projects'));
  writeFileSync(join(dir, 'projects', 'p.md'), '---\nrepo: O/R\nowner_reviews:\n  - reviewer: lior\n    area: delivery\n    paths: [a.ts]\n---\n# p\n');
  writeFileSync(join(dir, 'projects', 'q.md'), '---\nrepo: o/q\n---\n');
  writeFileSync(join(dir, 'org.yaml'), 'identities:\n  - id: lior\n    name: ליאור\n  - id: dan\n    name: דן\n');
  const g = ownerReviewsOfRepo(dir, 'o/r');
  assert.deepEqual(g.rules.map((r) => r.reviewer), ['lior']);
  assert.deepEqual(g.aliases, { lior: ['lior', 'ליאור'] });
  assert.deepEqual(ownerReviewsOfRepo(dir, 'o/q').rules, []);
  assert.deepEqual(ownerReviewsOfRepo(join(dir, 'none'), 'o/r'), { rules: [], aliases: {} });
});
