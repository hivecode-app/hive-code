// scripts/lib/test-tmp.mjs: a script a test writes to the temp directory is not read by a package.json above it (task 3705).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO = join(import.meta.dirname, '..');
const SETUP = join(REPO, 'scripts/lib/test-tmp.mjs');

// What a test does: a fake tool with no extension, and a `.js` one, in a directory of its own under tmpdir().
const WRITER = `
const { chmodSync, mkdtempSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const dir = mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tool-'));
for (const name of ['tool', 'tool.js']) {
  writeFileSync(dir + '/' + name, "#!/usr/bin/env node\\nrequire('fs');console.log('ran')");
  chmodSync(dir + '/' + name, 0o700);
  process.stdout.write(execFileSync(dir + '/' + name, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
}
console.log(dir);`;

test('a node script written to the temp directory runs under a stray package.json of type module', () => {
  const parent = mkdtempSync(join(tmpdir(), 'stray-'));
  try {
    writeFileSync(join(parent, 'package.json'), '{"type":"module"}');
    const env = { ...process.env, TMPDIR: parent };
    delete env.COMPANY_TEST_TMP;
    const run = (...args) => spawnSync(process.execPath, [...args, '--input-type=commonjs', '-e', WRITER], { env, encoding: 'utf8' });
    assert.notEqual(run().status, 0, 'without the setup the stray package.json breaks the script');
    const before = readdirSync(parent);
    const r = run('--import', SETUP);
    assert.equal(r.status, 0, r.stderr);
    const [one, two, dir] = r.stdout.trim().split('\n');
    assert.deepEqual([one, two], ['ran', 'ran']);
    assert.ok(dir.startsWith(join(parent, 'ct-')), dir);
    assert.ok(!existsSync(dir));
    assert.deepEqual(readdirSync(parent), before, 'the run removes its directory when it ends');
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test('every npm script that runs node tests loads it', () => {
  const files = ['package.json', ...readdirSync(join(REPO, 'packages')).map((p) => `packages/${p}/package.json`)].filter((f) => existsSync(join(REPO, f)));
  let runs = 0;
  for (const f of files) {
    for (const [name, cmd] of Object.entries(JSON.parse(readFileSync(join(REPO, f), 'utf8')).scripts ?? {})) {
      if (!/\bnode\b.*--test\b/.test(cmd)) continue;
      runs++;
      assert.match(cmd, /--import \S*scripts\/lib\/test-tmp\.mjs/, `${f}: ${name}`);
    }
  }
  assert.ok(runs >= 4, `${runs} test scripts found`);
});
