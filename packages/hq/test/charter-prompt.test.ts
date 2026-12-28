// The charter in a worker's prompt comes without the settings only hq reads (task 3691): `monitoring` and `live` were up to
// 24k of the 60k tokens of a shift's instructions, sent again on every call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { IdentityRow } from '../src/org.ts';
import { buildSystemPrompt, charterForPrompt } from '../src/system-prompt.ts';

const FILE = '/c/company/projects/shop.md';
const cut = (text: string) => charterForPrompt(text, FILE);
const front = (text: string) => text.match(/^---\r?\n([\s\S]*?\r?\n)---\r?\n/)![1]!;

const CHARTER = `---
project: shop
# about the steps
merge_instructions:
  - 'live: not the key'
  - monitoring: nor this
monitoring:             # observe-only
  - id: site
    note: |
      grants: []

      a line in a block
  # a comment inside
  - id: api
# about the grants
grants: []

live:
- part: web
  sha: cat x
deploy: owner-go
---

# Shop

monitoring: in the body
`;

test('monitoring and live are left out whole, one line says where to read them, and the rest is untouched', () => {
  const lines = cut(CHARTER).split('\n');
  const note = lines.findIndex((l) => l.includes(FILE));
  assert.match(lines[note]!, /^# .*`monitoring`, `live`.*comments/);
  assert.equal(lines.filter((l) => l.includes(FILE)).length, 1);
  lines.splice(note, 1);
  assert.equal(lines.join('\n'), `---
project: shop
# about the steps
merge_instructions:
  - 'live: not the key'
  - monitoring: nor this
# about the grants
grants: []

deploy: owner-go
---

# Shop

monitoring: in the body
`);
});

test('a key at the end of the frontmatter, and CRLF', () => {
  assert.match(cut('---\nproject: shop\nlive:\n  - part: web\n---\n# Shop\n'), /^---\nproject: shop\n# [^\n]*`live`[^\n]*\n---\n# Shop\n$/);
  const crlf = (t: string) => t.replaceAll('\n', '\r\n');
  assert.equal(cut(crlf(CHARTER)).replaceAll('\r\n', '\n'), cut(CHARTER));
});

test('a charter that can\'t be parsed, or has neither key, goes in as it is', () => {
  for (const text of [
    CHARTER.replace('project: shop', 'project: [shop'),
    CHARTER.replace('deploy: owner-go', 'deploy: owner-go\ndeploy: twice'),
    '# no frontmatter\nmonitoring:\n',
    '---\n- a list\n---\n# x\n',
    '---\n---\n# empty\n',
    '---\nproject: shop\n---\n# Shop\n',
    // Valid, but not cut at the key.
    '---\nproject: shop\n? live\n: - part: web\ndeploy: owner-go\n---\n# Shop\n',
    '---\nproject: shop\n&k live: []\ndeploy: owner-go\n---\n# Shop\n',
    '---\nmonitoring: &m [a]\ngrants: *m\n---\n# Shop\n',
  ]) assert.equal(cut(text), text);
});

test('a shift\'s instructions hold the charter without them, with the path of the file', () => {
  const dir = join(import.meta.dirname, '../../../fixtures/company-home/company');
  const prompt = buildSystemPrompt(dir, { id: 'shop-t1', name: 'א', title: null, team: 'shop', team_kind: 'task', source: 'runtime', project: 'shop' } as unknown as IdentityRow, 'noa');
  assert.doesNotMatch(prompt, /^monitoring:/m);
  assert.ok(prompt.includes(`You must read them in ${join(dir, 'projects', 'shop.md')}`));
  assert.match(prompt, /^merge: /m);
});

// The real charters live in the company's repo: checked when a worker runs this (its shell has COMPANY_HOME), the fixtures in CI.
const homes = [join(import.meta.dirname, '../../../fixtures/company-home'), process.env.COMPANY_HOME].filter((h): h is string => !!h);
for (const home of homes) {
  test(`every charter in ${home}: both keys are gone and every other key and the body are the file's`, () => {
    const dir = join(home, 'company', 'projects');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.md'))) {
      const text = readFileSync(join(dir, f), 'utf8');
      const { monitoring: _m, live: _l, ...rest } = parse(front(text));
      const out = cut(text);
      assert.deepEqual(parse(front(out)), rest, f);
      // The text too, comments included: the same cut by lines.
      const lines: string[] = [];
      let block: string[] | null = null;
      const src = text.split('\n');
      const end = src.indexOf('---', 1);
      src.forEach((l, n) => {
        if (n <= end && block && (n === end || /^[\w-]+:/.test(l))) {
          let k = block.length;
          while (k && /^(#.*)?$/.test(block[k - 1]!)) k--;
          lines.push(...block.slice(k));
          block = null;
        }
        if (n < end && /^(monitoring|live):/.test(l)) block = [];
        else (block ?? lines).push(l);
      });
      assert.equal(out.split('\n').filter((l) => !l.includes(FILE)).join('\n'), lines.join('\n'), f);
    }
  });
}
