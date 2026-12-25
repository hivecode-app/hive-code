// #526: a task's shift gets TMPDIR=/tmp/t<N>, named by its worktree, so disk-clean.mjs knows whose it is.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskTmpDir } from '../src/tmp-dir.ts';

const root = mkdtempSync(join(tmpdir(), 'tmpdir-'));
after(() => { chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); });

test('worktree של משימה: /tmp/t<N> נוצר, רק לבעלים', () => {
  assert.equal(taskTmpDir('/home/a/projects/x/.worktrees/company-t1668', root), join(root, 't1668'));
  assert.equal(statSync(join(root, 't1668')).mode & 0o777, 0o700);
  assert.equal(taskTmpDir('/home/a/projects/x/.worktrees/company-t1668', root), join(root, 't1668'), 'קיים: אותה תיקייה');
  assert.equal(taskTmpDir('/w/.worktrees/company-t12-2', root), join(root, 't12'), 'סיומת אחרי העברה');
});

test('לא worktree של משימה, או שאי אפשר לכתוב שם: בלי TMPDIR', () => {
  for (const cwd of ['/home/a/projects/x', '/w/.worktrees/tamar-fix', '/w/company-t12/sub', '/w/xcompany-t5']) assert.equal(taskTmpDir(cwd, root), undefined, cwd);
  writeFileSync(join(root, 't77'), 'file');
  assert.equal(taskTmpDir('/w/company-t77', root), undefined, 'קובץ באותו שם');
});
