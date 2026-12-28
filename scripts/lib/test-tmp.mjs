// A temp directory of its own for a test run (task 3705). node decides whether a script with no extension, or `.js`, is
// CommonJS or ESM by the nearest package.json above it. On 23/12 a stray /tmp/package.json with "type": "module" turned
// the fake `libreoffice` a test had written under /tmp into ESM, and a deploy of hq failed on it. Here tmpdir() becomes a
// new directory with an empty package.json: the lookup stops there, and node treats the scripts as if none was above.
//
// Loaded with `--import` by the npm test scripts, and by packages/hq/test/helpers.ts for a test file run by itself.
// The first process of the run makes the directory and removes it when it exits; its children inherit it.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.env.COMPANY_TEST_TMP === undefined || process.env.COMPANY_TEST_TMP !== process.env.TMPDIR) {
  // A short name: the tests' unix sockets live under it, and a socket path is limited to 107 bytes.
  const dir = mkdtempSync(join(tmpdir(), 'ct-'));
  writeFileSync(join(dir, 'package.json'), '{}\n');
  process.env.TMPDIR = process.env.COMPANY_TEST_TMP = dir;
  process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* a process the tests left still writes there */ } });
}
