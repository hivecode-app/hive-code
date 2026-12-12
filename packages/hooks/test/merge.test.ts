import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkMerge, detectMerges, MAX_DEPTH, verdictFor, type GhRun, type OwnersFor } from '../src/index.ts';
import { bashWrite, lex } from '../src/guard.ts';

const W = process.cwd(); // a directory that exists
const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const approve = (sha: string) => `## סקירה\n\nreviewed: ${sha}\n\n**החלטה: approve**\n`;
const changes = (sha: string) => `reviewed: ${sha}\n**החלטה: changes**\n`;
const gh = (view: object): GhRun => async () => JSON.stringify(view);
const view = (comments: Array<{ body: string; createdAt: string }>, headRefOid = SHA) => ({ headRefOid, comments, reviews: [] });

test('detectMerges: every form of the merge command', () => {
  const t = (c: string) => detectMerges(c, '/w').map(({ repo, ref, cwd }) => ({ repo, ref, cwd }));
  assert.deepEqual(t('gh pr merge 5 --squash --delete-branch'), [{ repo: undefined, ref: '5', cwd: '/w' }]);
  assert.deepEqual(t('gh pr merge --squash'), [{ repo: undefined, ref: undefined, cwd: '/w' }]);
  assert.deepEqual(t('gh pr merge 5 --repo o/r --squash'), [{ repo: 'o/r', ref: '5', cwd: '/w' }]);
  assert.equal(t('gh pr merge 5 -R o/r')[0]!.repo, 'o/r');
  assert.equal(t('gh pr merge 5 --repo=o/r')[0]!.repo, 'o/r');
  assert.deepEqual(t('gh pr merge https://github.com/o/r/pull/7 --auto'), [{ repo: 'o/r', ref: '7', cwd: '/w' }]);
  assert.deepEqual(t('gh api -X PUT repos/o/r/pulls/9/merge -f merge_method=squash'), [{ repo: 'o/r', ref: '9', cwd: '/w' }]);
  assert.equal(t('gh api --method PUT /repos/o/r/pulls/9/merge')[0]!.ref, '9');
  assert.equal(t('gh api -XPUT repos/o/r/pulls/9/merge')[0]!.ref, '9');
  assert.equal(t('cd /x && FOO=1 gh pr merge 3')[0]!.cwd, '/x');
  assert.equal(t('npm test && gh pr merge 3 -b "x"; gh pr merge 4').length, 2);
  assert.equal(t('echo "$(gh pr merge 3)"').length, 1);
  assert.equal(t('/usr/bin/gh pr merge 3').length, 1);
});

test('detectMerges: other commands are not merges', () => {
  for (const c of ['gh pr view 5', 'gh pr merge-status', 'git merge main', 'echo gh pr merge 5', 'gh api repos/o/r/pulls/9', 'gh pr comment 5 --body "gh pr merge"', 'ls'])
    assert.deepEqual(detectMerges(c, '/w'), [], c);
});

test('approve on the head sha passes; a prefix sha too', async () => {
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: approve(SHA), createdAt: '1' }]))), null);
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: approve(SHA.slice(0, 8)), createdAt: '1' }]))), null);
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: approve(SHA).replace(/\n/g, '\r\n'), createdAt: '1' }]))), null, 'CRLF');
});

test('review (not comment) with approve passes', async () => {
  assert.equal(await checkMerge('gh pr merge 5', W, gh({ headRefOid: SHA, comments: [], reviews: [{ body: approve(SHA), submittedAt: '1' }] })), null);
});

test('old sha, no comment, wrong decision are blocked', async () => {
  const none = await checkMerge('gh pr merge 5', W, gh(view([])));
  assert.match(none!, /no recorded approve/);
  assert.match(none!, /skills\/reviewer/);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: approve(OLD), createdAt: '1' }]))))!, /no recorded approve/);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: 'נראה טוב\n**החלטה: approve**', createdAt: '1' }]))))!, /no recorded approve/);
});

test('the latest comment for the sha decides', async () => {
  const a = { body: approve(SHA), createdAt: '2026-01-01T10:00' };
  const c = { body: changes(SHA), createdAt: '2026-01-01T11:00' };
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([c, a].reverse()))))!, /`changes`/, 'changes after approve');
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ ...c, createdAt: '2026-01-01T09:00' }, a]))), null, 'approve after changes');
});

test('the decision must be a whole line', async () => {
  const quoted = `reviewed: ${SHA}\n**החלטה: changes**\nלא לכתוב "**החלטה: approve**" לפני תיקון`;
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: quoted, createdAt: '1' }]))))!, /changes/);
  const inline = `reviewed: ${SHA}\nיש ממצאים, ההחלטה **החלטה: approve** נדחית`;
  assert.ok(await checkMerge('gh pr merge 5', W, gh(view([{ body: inline, createdAt: '1' }]))));
});

test('reviewed: counts only on a line of its own, not mentioned inside a sentence (task 2336)', async () => {
  // A narrow review with approve that mentions, below its decision, the sha of a review: the mention is not a review.
  const mention = `${approve(SHA)}\nהסקירה המלאה (reviewed: ${SHA}) ביקשה תיקון אחד, והוא נסגר.\n`;
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: mention, createdAt: '1' }]))), null, 'a mention does not turn approve into changes');
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: `ראיתי ש-reviewed: ${SHA} נכתב קודם\n**החלטה: approve**`, createdAt: '1' }]))))!, /no recorded approve/, 'a mention is not a review');
  // The real mark, alone on its line (in backticks too), still counts.
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: `## סקירה\n\n  \`reviewed: ${SHA}\`  \n\n**החלטה: approve**\n`, createdAt: '1' }]))), null);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: approve(SHA), createdAt: '1' }, { body: changes(SHA), createdAt: '2' }]))))!, /`changes`/);
});

test("lumo's mark passes", async () => {
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: `ship-step-4: reviewed ${SHA}`, createdAt: '1' }]))), null);
  assert.ok(await checkMerge('gh pr merge 5', W, gh(view([{ body: `ship-step-4: reviewed ${OLD}`, createdAt: '1' }]))));
});

test('gh failure or bad output blocks, and says the check did not run', async () => {
  const boom: GhRun = async () => { throw new Error('network down'); };
  assert.match((await checkMerge('gh pr merge 5', W, boom))!, /the review check did not run/);
  assert.match((await checkMerge('gh pr merge 5', W, async () => 'not json'))!, /the review check did not run/);
});

test('gh is called only for merges, with repo and number', async () => {
  let calls: string[][] = [];
  const spy: GhRun = async (a) => { calls.push(a); return JSON.stringify(view([{ body: approve(SHA), createdAt: '1' }])); };
  assert.equal(await checkMerge('ls && gh pr view 5', W, spy), null);
  assert.equal(calls.length, 0);
  await checkMerge('gh pr merge 5 --repo o/r', W, spy);
  assert.deepEqual(calls[0], ['pr', 'view', '5', '--repo', 'o/r', '--json', 'headRefOid,url,files,changedFiles,comments,reviews']);
  calls = [];
  await checkMerge('gh pr merge --squash', W, spy);
  assert.deepEqual(calls[0], ['pr', 'view', '--json', 'headRefOid,url,files,changedFiles,comments,reviews']);
});

test('verdictFor without a head sha is null', () => assert.equal(verdictFor({ comments: [] }), null));

test('wrapped merges are detected', () => {
  for (const c of ['bash -c "gh pr merge 5"', 'eval "gh pr merge 5"', 'if true; then gh pr merge 5; fi', '{ gh pr merge 5; }', '! gh pr merge 5',
    'while true; do gh pr merge 5; done', 'timeout 20 gh pr merge 5', 'sudo gh pr merge 5', 'nohup gh pr merge 5', 'time gh pr merge 5', 'env -i gh pr merge 5',
    'echo 5 | xargs -I{} gh pr merge {}', 'G=gh; $G pr merge 5', 'gh api repos/o/r/pulls/5/merge?x=1 -X PUT'])
    assert.ok(detectMerges(c, '/w').length >= 1, c);
  assert.equal(detectMerges('GH_REPO=o/other gh pr merge 5', '/w')[0]!.repo, 'o/other');
  assert.equal(detectMerges('gh api repos/:owner/:repo/pulls/5/merge -X PUT', '/w')[0]!.repo, undefined);
  assert.ok(detectMerges("gh api graphql -f query='mutation{mergePullRequest(input:{pullRequestId:\"x\"}){clientMutationId}}'", '/w')[0]!.unverifiable);
});

test('graphql merge is blocked; "xreviewed:" is not a mark', async () => {
  assert.match((await checkMerge("gh api graphql -f query='mutation{mergePullRequest(input:{})}'", W, gh(view([]))))!, /graphql/);
  assert.ok(await checkMerge('gh pr merge 5', W, gh(view([{ body: `xreviewed: ${SHA}\n**החלטה: approve**`, createdAt: '1' }]))));
});

const enoent = (): GhRun => async () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); };

test('checkMerge: a cd into a missing directory', async () => {
  const none = () => false;
  const calls: string[] = [];
  const rec: GhRun = async (_a, c) => { calls.push(c); return JSON.stringify(view([{ body: approve(SHA), createdAt: '1' }])); };
  // repo unknown without the directory: blocked, and the message says so
  const r = await checkMerge('cd /nope/x && gh pr merge 5', '/hook', rec, none);
  assert.match(r!, /the directory \/nope\/x does not exist, so the repo cannot be identified; add `-R owner\/repo`/);
  assert.equal(calls.length, 0);
  // repo known via -R or GH_REPO: gh runs from the hook's own cwd
  assert.equal(await checkMerge('cd /nope/x && gh pr merge 5 -R o/r', '/hook', rec, () => true), null);
  assert.equal(await checkMerge('cd /nope/x && gh pr merge 5 -R o/r', '/hook', rec, (p) => p !== '/nope/x'), null);
  assert.equal(await checkMerge('cd /nope/x && GH_REPO=o/r gh pr merge 5', '/hook', rec, (p) => p !== '/nope/x'), null);
  assert.deepEqual(calls.slice(1), ['/hook', '/hook']);
});

test('checkMerge: ENOENT tells a missing gh from a missing directory', async () => {
  const missingGh = await checkMerge('gh pr merge 5', W, enoent(), () => true);
  assert.match(missingGh!, /`gh` is not on PATH/);
  const missingDir = await checkMerge('gh pr merge 5 -R o/r', W, enoent(), () => false);
  assert.match(missingDir!, /the directory .* does not exist/);
  assert.doesNotMatch(missingDir!, /not on PATH/);
});

test('after the narrow review: the author marks the fix of a regression, and that is the last round', async () => {
  const full = { body: changes(OLD), createdAt: '2026-01-01T09:00' };
  const narrow = { body: `## סקירה מצומצמת · נ\nreviewed: ${'c'.repeat(40)}\n\n**החלטה: changes**\n`, createdAt: '2026-01-01T10:00' };
  const fixed = { body: `## תיקון אחרי הסקירה המצומצמת\nfixed-after-narrow: ${SHA}\n`, createdAt: '2026-01-01T11:00' };
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([full, narrow, fixed]))), null);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, fixed]))))!, /no recorded approve/, 'no narrow review before it');
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, narrow, { ...fixed, body: `fixed-after-narrow: ${OLD}` }]))))!, /no recorded approve/, 'another commit');
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, { ...fixed, createdAt: '2026-01-01T09:30' }, narrow]))))!, /no recorded approve/, 'the mark before the narrow review');
  const narrowNoSha = { ...narrow, body: '## סקירה מצומצמת\n**החלטה: changes**\n' };
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, narrowNoSha, fixed]))))!, /no recorded approve/, 'a heading without a reviewed commit');
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, narrow, fixed, { body: changes(SHA), createdAt: '2026-01-01T12:00' }]))))!, /`changes`/, 'a later changes on the head wins');
});

test('the English markers count like the Hebrew ones: `**Decision: …**` and `## Narrow review`', async () => {
  const en = (sha: string, d: string) => `## Independent review · Noa\n\nreviewed: ${sha}\n\n**Decision: ${d}**\n`;
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: en(SHA, 'approve'), createdAt: '1' }]))), null);
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: `reviewed: ${SHA}\n**DECISION: Approve**`, createdAt: '1' }]))), null, 'case-insensitive');
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: en(SHA, 'changes'), createdAt: '1' }]))))!, /`changes`/);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: `reviewed: ${SHA}\nThe **Decision: approve** waits`, createdAt: '1' }]))))!, /no recorded approve/, 'inside a sentence');
  const full = { body: en(OLD, 'changes'), createdAt: '2026-01-01T09:00' };
  const narrow = { body: `## Narrow review · Noa\nreviewed: ${'c'.repeat(40)}\n\n**Decision: changes**\n`, createdAt: '2026-01-01T10:00' };
  const fixed = { body: `fixed-after-narrow: ${SHA}\n`, createdAt: '2026-01-01T11:00' };
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([full, narrow, fixed]))), null);
  const notNarrow = { ...narrow, body: `## Narrow reviewer notes\nreviewed: ${'c'.repeat(40)}\n\n**Decision: changes**\n` };
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, notNarrow, fixed]))))!, /no recorded approve/, 'another heading');
  const mixed = { ...narrow, body: `## Narrow review · Noa\nreviewed: ${'c'.repeat(40)}\n\n**החלטה: changes**\n` };
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([full, mixed, fixed]))), null, 'an English heading with a Hebrew decision');
});

test('fixed-after-narrow counts only after a real narrow review that asked for changes, and only as a whole line', async () => {
  const fixed = { body: `fixed-after-narrow: ${SHA}`, createdAt: '2026-01-01T11:00' };
  const at = (body: string) => ({ body, createdAt: '2026-01-01T10:00' });
  const blocked = async (items: Array<{ body: string; createdAt: string }>, why: string) =>
    assert.match((await checkMerge('gh pr merge 5', W, gh(view(items))))!, /no recorded approve/, why);
  // a full review that quotes the format in a code block is not a narrow review
  await blocked([at(`## סקירה בלתי תלויה · ס\nreviewed: ${OLD}\n\n**החלטה: changes**\n\n\`\`\`\n## סקירה מצומצמת · x\nreviewed: ${OLD}\n\`\`\`\n`), fixed], 'quoted template');
  await blocked([at(`## סקירה מצומצמת · נ\nreviewed: ${OLD}\n\n**החלטה: approve**\n`), fixed], 'a narrow approve: new code needs its own review');
  await blocked([at(`## סקירה מצומצמת · נ\nreviewed: ${OLD}\n\n**החלטה: changes**\n`), { ...fixed, body: `לא לכתוב fixed-after-narrow: ${SHA} עדיין` }], 'inside a sentence');
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([at(`## סקירה מצומצמת · נ\r\nreviewed: ${OLD}\r\n\r\n**החלטה: changes**\r\n`), { ...fixed, body: `## תיקון\n\`fixed-after-narrow: ${SHA}\`\n` }]))), null, 'CRLF and backticks');
});

// The skill's own templates (~/company/company/skills/reviewer/SKILL.md, "The output"), filled in as a reviewer fills them.
const skillFull = (sha: string, d: string) => `## Independent review · Noa\nreviewed: ${sha}\n\n**Decision: ${d}**\n\n### Findings\n1. [medium] a.ts:3 · x\n\n### What I checked\n- npm test → ok\n`;
const skillNarrow = (sha: string, d: string) => `## Narrow review · Noa\nreviewed: ${sha}\n\n**Decision: ${d}**\n\n### Findings\n1. [medium] a.ts:3 · x\n\n### What I checked\n- npm test → ok\n`;

test("the skill's templates pass the gate as written", async () => {
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: skillFull(SHA, 'approve'), createdAt: '1' }]))), null);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: skillFull(SHA, 'changes'), createdAt: '1' }]))))!, /`changes`/);
  const full = { body: skillFull(OLD, 'changes'), createdAt: '2026-01-01T09:00' };
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([full, { body: skillNarrow(SHA, 'approve'), createdAt: '2026-01-01T10:00' }]))), null);
  const narrow = { body: skillNarrow('c'.repeat(40), 'changes'), createdAt: '2026-01-01T10:00' };
  const fixed = { body: `## After the narrow review\nfixed-after-narrow: ${SHA}\n`, createdAt: '2026-01-01T11:00' };
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([full, narrow, fixed]))), null);
});

test('shop#58: a narrow review with a heading in each language and `**החלטה: שינויים**` lets fixed-after-narrow through', async () => {
  // The comments of the PR as posted (findings cut short), 18/11/2026.
  const full = { body: `## Independent review · Claude (סוקר בלתי תלוי, t2193)\nreviewed: ce5da26b4fcf52c496e1793fae73f2ae2fc40723\n\n**Decision: changes**\n\n### Findings\n1. [medium] \`publisher.ts:317\` · …\n`, createdAt: '2026-11-18T14:27:29Z' };
  const narrow = { body: `## סקירה מצומצמת\n## Narrow review · Claude (סוקר בלתי תלוי, t2193)\nreviewed: 2eef467ae43403e998235195a6eda75e655909fd\n\n**החלטה: שינויים**\n\nהדיף שנסקר: \`ce5da26..2eef467\`\n\n### ממצאים\n1. [medium] …\n`, createdAt: '2026-11-18T14:40:26Z' };
  const fixed = { body: `## אחרי הסקירה המצומצמת\n\nfixed-after-narrow: 9b99f52316802eebbf13532f6c93c35788addc7f\n\nהממצאים תוקנו ב-\`a5e472c\`.\n`, createdAt: '2026-11-18T18:02:23Z' };
  const head = '9b99f52316802eebbf13532f6c93c35788addc7f';
  assert.equal(await checkMerge('gh pr merge 58', W, gh(view([full, narrow, fixed], head))), null);
  assert.equal(verdictFor({ headRefOid: '2eef467ae43403e998235195a6eda75e655909fd', comments: [full, narrow] }), 'changes', 'שינויים is changes');
});

test('the Hebrew decision words: אישור approves, שינויים asks for changes', async () => {
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: `## סקירה בלתי תלויה · נ\nreviewed: ${SHA}\n\n**החלטה: אישור**\n`, createdAt: '1' }]))), null);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: `reviewed: ${SHA}\n**החלטה: שינויים**`, createdAt: '1' }]))))!, /`changes`/);
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: `reviewed: ${SHA}\n**Decision:** approve`, createdAt: '1' }]))), null, 'bold on the label');
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: `reviewed: ${SHA}\nההחלטה **החלטה: אישור** תבוא`, createdAt: '1' }]))))!, /no recorded approve/, 'inside a sentence');
});

test('two heading lines count as a narrow review only when one of them is the narrow heading and `reviewed:` follows them', async () => {
  const full = { body: skillFull(OLD, 'changes'), createdAt: '2026-01-01T09:00' };
  const fixed = { body: `fixed-after-narrow: ${SHA}`, createdAt: '2026-01-01T11:00' };
  const at = (body: string) => ({ body, createdAt: '2026-01-01T10:00' });
  const C = 'c'.repeat(40);
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([full, at(`## Narrow review · x\n## סקירה מצומצמת · x\nreviewed: ${C}\n**Decision: changes**`), fixed]))), null);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, at(`## Independent review\n## Notes\nreviewed: ${C}\n**Decision: changes**`), fixed]))))!, /no recorded approve/, 'no narrow heading');
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, at(`## Narrow review\n## Notes\ntext\nreviewed: ${C}\n**Decision: changes**`), fixed]))))!, /no recorded approve/, 'reviewed: not right after the headings');
});

test('a decision or a mark inside a code block counts for nothing', async () => {
  const fence = (s: string) => `\`\`\`\n${s}\n\`\`\``;
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: `reviewed: ${SHA}\n\n${fence('**Decision: approve**')}\n`, createdAt: '1' }]))))!, /no recorded approve|`changes`/, 'decision in a fence');
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: `## x\n~~~md\nreviewed: ${SHA}\n**Decision: approve**\n~~~\n`, createdAt: '1' }]))))!, /no recorded approve/, 'the whole template in a fence');
  assert.equal(await checkMerge('gh pr merge 5', W, gh(view([{ body: `${fence(`**Decision: changes**`)}\nreviewed: ${SHA}\n\n**Decision: approve**\n`, createdAt: '1' }]))), null, 'the real line after an example');
  const full = { body: skillFull(OLD, 'changes'), createdAt: '2026-01-01T09:00' };
  const narrow = { body: skillNarrow('c'.repeat(40), 'changes'), createdAt: '2026-01-01T10:00' };
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([full, narrow, { body: fence(`fixed-after-narrow: ${SHA}`), createdAt: '2026-01-01T11:00' }]))))!, /no recorded approve/, 'the mark in a fence');
});

// 17-19/11: `[[ … ]]`, `((…))` and an unclosed backtick come back from lex as one word equal to the whole text, and the
// scan ran on it again forever (RangeError); the hook then blocked commands with no merge in them.
test('detectMerges: a word that is the whole command is not scanned again', () => {
  for (const c of [
    '` \\', '(`;\n#aa', '[[ a b ]]', '(( x + 1 ))', 'echo `x y',
    // from hooks-errors.log
    'until s=$(gh run view 1234567 -R o/r --json status,conclusion --jq \'.status+" "+.conclusion\'); [[ $s == completed* ]]; do sleep 30; done; echo "$s"',
    'until s=$(gh run view 1 --json status,conclusion -q \'.status+" "+.conclusion\' 2>/dev/null) && [[ "$s" == completed* ]]; do sleep 30; done; echo "CI: $s"',
    "BODY=$(cat <<'EOF'\n## Narrow review\nreviewed: abc\n- `x`: `'$reason: stuck'` and `y`\nEOF\n) && gh pr comment 229 --body \"$BODY\" && gh pr view 229 --json comments -q '.comments[-1].url'",
  ]) assert.deepEqual(detectMerges(c, '/w'), [], c);
  assert.equal(detectMerges('until [[ $(gh pr checks 5) == *pass* ]]; do sleep 30; done; gh pr merge 5 --squash', '/w')[0]!.ref, '5');
});

test('detectMerges: a merge nested in bash -c and $(…) is still found; past MAX_DEPTH it is unverifiable', async () => {
  assert.equal(detectMerges(`bash -c "cd /x && bash -c 'gh pr merge 7 --squash'"`, '/w')[0]!.ref, '7');
  assert.equal(detectMerges('sh -c "echo \\"$(eval \'gh pr merge 8\')\\""', '/w')[0]!.ref, '8');
  const nest = (n: number, inner: string): string => (n ? `echo $(${nest(n - 1, inner)})` : inner);
  assert.equal(detectMerges(nest(MAX_DEPTH, 'gh pr merge 9'), '/w')[0]!.ref, '9');
  assert.deepEqual(detectMerges(nest(MAX_DEPTH + 3, 'gh pr merge 9'), '/w').map((t) => t.unverifiable), ['depth']);
  assert.deepEqual(detectMerges(nest(MAX_DEPTH + 3, 'gh run view 9'), '/w'), []);
  assert.match((await checkMerge(nest(40, 'gh pr merge 9'), W, gh(view([]))))!, /nested more than/);
  assert.deepEqual(detectMerges(nest(5000, 'true'), '/w'), [], 'deep nesting: no RangeError');
});

test('fuzz: detectMerges, lex and bashWrite end on any input (fixed seed)', () => {
  let seed = 0x2257;
  const rnd = (): number => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  const parts = ['`', '\\', ' ', '\n', '(', ')', '((', '[[', ']]', '$(', '"', "'", ';', '#', '|', '&&', '<<', 'EOF', 'a', 'bash -c ', 'eval ', 'gh pr merge 5', 'cd /x', '=', '{', '}', '$', '>'];
  for (let n = 0; n < 4000; n++) {
    let c = ''; const len = 1 + Math.floor(rnd() * 14);
    for (let k = 0; k < len; k++) c += parts[Math.floor(rnd() * parts.length)];
    assert.doesNotThrow(() => { detectMerges(c, '/w'); lex(c); bashWrite(c, '/w', '/r', '/h'); }, JSON.stringify(c));
  }
});

// Review of #587: bash runs `$(…)` and backticks inside `[[…]]`, `((…))` and `$((…))` too.
test('a merge inside [[ … ]], (( … )) and $(( … )) is found', () => {
  for (const c of [
    '[[ $(gh pr merge 5 --squash) == x ]]',
    'until [[ "$(gh pr merge 5 --squash 2>&1)" == *Merged* ]]; do sleep 30; done',
    'true && [[ `gh pr merge 5` ]]',
    '(( $(gh pr merge 5 | wc -l) > 0 ))',
    'echo $(( $(gh pr merge 5 | wc -l) + 1 ))',
    '[[ -n $([[ x ]] && gh pr merge 5) ]]',
  ]) assert.equal(detectMerges(c, '/w')[0]?.ref, '5', c);
  assert.equal(detectMerges('gh pr view 1; [[ -n $(gh api -X PUT repos/o/r/pulls/5/merge) ]]', '/w')[0]?.ref, '5');
  const nest = (n: number, inner: string): string => (n ? `echo $(${nest(n - 1, inner)})` : inner);
  assert.deepEqual(detectMerges(nest(20, 'gh pr "merge" 9'), '/w').map((t) => t.unverifiable), ['depth'], 'quotes past the cap');
});

test('bashWrite: a write inside [[ … ]] is seen; past the nesting cap it blocks; arithmetic is no redirect', () => {
  assert.match(bashWrite('[[ -n $(echo x > a) ]]', '/r', '/r', '/h')!, /\/r\/a/);
  assert.equal(bashWrite('(( a > 3 )) && [[ $b > c ]]', '/r', '/r', '/h'), null);
  const nest = (n: number, inner: string): string => (n ? `echo $(${nest(n - 1, inner)})` : inner);
  assert.match(bashWrite(nest(20, 'echo x > /tmp/f'), '/w', '/r', '/h')!, /nested more than/);
  assert.equal(bashWrite(nest(5, 'echo x > /tmp/f'), '/w', '/r', '/h'), null);
});

// Task 2308: on #595 the gate merged with Tamar's owner approval on 51200c6 while the head was 6686696, whose commits
// touched his area (nodes.ts, shifts.ts). An owner's approve covers the head only when nothing in their area changed since.
const TAMAR = {
  reviewer: 'tamar', area: 'accounts and quota', paths: ['packages/hq/src/accounts.ts'], doc: null, waitMinutes: 30,
  regions: ['packages/hq/src/nodes.ts: the login of a shift on another machine', 'packages/hq/src/shifts.ts: choosing the account'],
};
const LIOR = { reviewer: 'lior', area: 'message delivery', paths: ['packages/hq/src/mailbox.ts'], doc: null, waitMinutes: 30, regions: ['pendingFor in scheduler.ts'] };
const gate = (self?: string): OwnersFor => (repo) => (repo === 'o/r' ? { rules: [TAMAR, LIOR], aliases: { tamar: ['tamar', 'תמר'], lior: ['lior', 'ליאור'] }, self } : null);
const ownerOk = (who: string, sha: string) => `## Owner review · ${who}\n\n**Decision: approve**\n\nreviewed: ${sha}\n`;
const narrowOk = { body: `## Narrow review · ס\nreviewed: ${SHA}\n\n**Decision: approve**\n`, createdAt: '2026-01-01T12:00' };
/** gh for one PR of o/r: the view, and `compare` answering with `since` (the files changed after the old sha). */
const pr = (comments: Array<{ body: string; createdAt: string }>, since: string[] | Error = [], files: string[] = ['packages/hq/src/x.ts'], shown = 100) => {
  const calls: string[][] = [];
  const run: GhRun = async (a) => {
    calls.push(a);
    if (a[0] === 'api' && a[1] === '--paginate') return files.join('\n');
    if (a[0] === 'api') { if (since instanceof Error) throw since; return since.join('\n') + '\n'; }
    return JSON.stringify({ headRefOid: SHA, url: 'https://github.com/o/r/pull/5', files: files.slice(0, shown).map((path) => ({ path })), changedFiles: files.length, comments, reviews: [] });
  };
  return { run, calls };
};
const merge = (p: { run: GhRun }, self?: string) => checkMerge('gh pr merge 5', W, p.run, () => true, gate(self));

test('an owner approval on an old commit, with commits since in their area, blocks (#595)', async () => {
  const p = pr([{ body: ownerOk('Tamar', OLD), createdAt: '2026-01-01T10:00' }, narrowOk], ['packages/hq/src/nodes.ts', 'packages/hq/src/spawner.ts']);
  const r = await merge(p);
  assert.match(r!, /owner approval of `tamar`.*`bbbbbbb`.*packages\/hq\/src\/nodes\.ts/);
  assert.match(r!, new RegExp(`reviewed: ${SHA}`));
  assert.deepEqual(p.calls[1], ['api', `repos/o/r/compare/${OLD}...${SHA}`, '--jq', '.files[].filename']);
  // a region named by a bare file name (`scheduler.ts`) counts at any path
  assert.ok(await merge(pr([{ body: ownerOk('Lior', OLD), createdAt: '1' }, narrowOk], ['packages/hq/src/scheduler.ts'])));
});

test('an owner approval on an old commit holds when the commits since leave their area alone', async () => {
  assert.equal(await merge(pr([{ body: ownerOk('Tamar', OLD), createdAt: '1' }, narrowOk], ['packages/hq/src/spawner.ts'])), null);
  assert.equal(await merge(pr([{ body: ownerOk('Tamar', SHA), createdAt: '1' }, narrowOk], new Error('not called'))), null, 'on the head');
});

test('the owner is named by id, by name, or on an `area:` line; the latest of theirs decides', async () => {
  const adiStyle = `## Owner review\nreviewed: ${OLD}\narea: delivery (lior)\n\n**Decision: approve**\n`;
  assert.ok(await merge(pr([{ body: adiStyle, createdAt: '1' }, narrowOk], ['packages/hq/src/scheduler.ts'])));
  assert.ok(await merge(pr([{ body: ownerOk('תמר', OLD), createdAt: '1' }, narrowOk], ['packages/hq/src/shifts.ts'])));
  const later = [{ body: ownerOk('Tamar', OLD), createdAt: '1' }, { body: ownerOk('Tamar', SHA), createdAt: '2' }, narrowOk];
  assert.equal(await merge(pr(later, ['packages/hq/src/nodes.ts'])), null);
  const changesLast = [{ body: ownerOk('Tamar', SHA), createdAt: '1' }, { body: `## Owner review · Tamar\nreviewed: ${SHA}\n\n**Decision: changes**\n`, createdAt: '2' }, narrowOk];
  assert.match((await merge(pr(changesLast)))!, /latest owner review of `tamar`.*`changes`/);
});

test('an owner review without `reviewed:` does not say which version it approved', async () => {
  const r = await merge(pr([{ body: '## Owner review · Lior\n\n**Decision: approve**\n', createdAt: '1' }, narrowOk]));
  assert.match(r!, /`lior`.*no `reviewed: <sha>` line/);
});

test("a PR in an owner's paths needs their review; the owner merging their own PR skips it", async () => {
  const p = () => pr([narrowOk], [], ['packages/hq/src/accounts.ts']);
  assert.match((await merge(p()))!, /area of `tamar`.*accounts\.ts.*no `## Owner review`/);
  assert.equal(await merge(p(), 'tamar'), null);
  assert.equal(await merge(pr([narrowOk])), null, 'no owner path, no owner review: nothing to check');
  assert.equal(await checkMerge('gh pr merge 5', W, p().run, () => true), null, 'no charter: no owners');
});

test('compare that fails blocks', async () => {
  assert.match((await merge(pr([{ body: ownerOk('Tamar', OLD), createdAt: '1' }, narrowOk], new Error('HTTP 404'))))!, /could not be read \(HTTP 404\)/);
});

test("an owner's or the designer's review is not the independent review", async () => {
  for (const h of ['## Owner review · Tamar', '## סקירת בעלים · תמר', '## Design review · Noa'])
    assert.match((await checkMerge('gh pr merge 5', W, gh(view([{ body: `${h}\nreviewed: ${SHA}\n\n**Decision: approve**\n`, createdAt: '1' }]))))!, /no recorded approve/, h);
});

test("an owner review counts only for its one owner: another owner's name on its area line approves nothing for them", async () => {
  const tamarNamesLior = `## Owner review · tamar\nreviewed: ${SHA}\narea: accounts (tamar); lior's region untouched\n\n**Decision: approve**\n`;
  assert.match((await merge(pr([{ body: tamarNamesLior, createdAt: '1' }, narrowOk], [], ['packages/hq/src/mailbox.ts'])))!, /area of `lior`/);
  const both = `## Owner review\nreviewed: ${SHA}\narea: tamar and lior\n\n**Decision: approve**\n`;
  assert.match((await merge(pr([{ body: both, createdAt: '1' }, narrowOk], [], ['packages/hq/src/mailbox.ts'])))!, /area of `lior`/);
});

test('past the first 100 files of a PR the list is read in full; a compare of 300 files blocks', async () => {
  const many = [...Array.from({ length: 120 }, (_, i) => `f${i}.ts`), 'packages/hq/src/accounts.ts'];
  const p = pr([narrowOk], [], many);
  assert.match((await merge(p))!, /area of `tamar`.*accounts\.ts/);
  assert.deepEqual(p.calls[1], ['api', '--paginate', 'repos/o/r/pulls/5/files', '--jq', '.[].filename']);
  const wide = Array.from({ length: 300 }, (_, i) => `g${i}.ts`);
  assert.match((await merge(pr([{ body: ownerOk('Tamar', OLD), createdAt: '1' }, narrowOk], wide)))!, /300\+ files changed since it/);
});

test('a fixed-after-narrow with no narrow review read before it says why it did not count', async () => {
  const fixed = { body: `fixed-after-narrow: ${SHA}`, createdAt: '2026-01-01T11:00' };
  const narrowApprove = { body: `## Narrow review · x\n\nreviewed: ${OLD}\n\n**Decision: approve**\n`, createdAt: '2026-01-01T10:00' };
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([narrowApprove, fixed]))))!, /no narrow review that asked for changes was read/);
  assert.match((await checkMerge('gh pr merge 5', W, gh(view([narrowApprove]))))!, /No comment or review was found/);
});
