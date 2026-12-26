// #526: a task's shift gets TMPDIR=/tmp/t<N>, named by its worktree, so disk-clean.mjs knows whose it is.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TMP_MARK, taskTmpDir } from '../src/tmp-dir.ts';

const root = mkdtempSync(join(tmpdir(), 'tmpdir-'));
after(() => { chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); });

test('worktree של משימה: /tmp/t<N> נוצר, רק לבעלים', () => {
  assert.equal(taskTmpDir('/home/a/projects/x/.worktrees/company-t1668', root), join(root, 't1668'));
  assert.equal(statSync(join(root, 't1668')).mode & 0o777, 0o700);
  assert.equal(taskTmpDir('/home/a/projects/x/.worktrees/company-t1668', root), join(root, 't1668'), 'קיים: אותה תיקייה');
  assert.equal(taskTmpDir('/w/.worktrees/company-t12-2', root), join(root, 't12'), 'סיומת אחרי העברה');
});

test('only a directory made here is marked, with its worktree; one that was there is used and stays unmarked', () => {
  const mark = (n: number) => join(root, `t${n}`, TMP_MARK);
  assert.equal(taskTmpDir('/w/.worktrees/company-t31-2', root), join(root, 't31'));
  assert.equal(readFileSync(mark(31), 'utf8'), '/w/.worktrees/company-t31\n', 'the task, without what a move adds');
  mkdirSync(join(root, 't32')); writeFileSync(join(root, 't32', 'work.txt'), 'x');
  assert.equal(taskTmpDir('/w/.worktrees/company-t32', root), join(root, 't32'));
  assert.equal(existsSync(mark(32)), false);
  taskTmpDir('/other/.worktrees/company-t31', root); // another checkout's task with the same number
  assert.equal(readFileSync(mark(31), 'utf8'), '/w/.worktrees/company-t31\n');
});

test('לא worktree של משימה, או שאי אפשר לכתוב שם: בלי TMPDIR', () => {
  for (const cwd of ['/home/a/projects/x', '/w/.worktrees/tamar-fix', '/w/company-t12/sub', '/w/xcompany-t5']) assert.equal(taskTmpDir(cwd, root), undefined, cwd);
  writeFileSync(join(root, 't77'), 'file');
  assert.equal(taskTmpDir('/w/company-t77', root), undefined, 'קובץ באותו שם');
});
