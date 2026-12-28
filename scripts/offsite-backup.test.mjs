import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { run, settingsOf } from './offsite-backup.mjs';

// A real rsync, over an `ssh` that runs the command here instead of on another machine.
const bin = mkdtempSync(join(tmpdir(), 'offsite-bin-'));
writeFileSync(join(bin, 'ssh'), '#!/bin/bash\nwhile [[ $1 == -* ]]; do shift 2; done\nshift\nexec bash -c "$*"\n', { mode: 0o755 });
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
const made = [bin];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const NOW = Date.parse('2026-12-23T22:00:00Z');
const DAY = 86400_000;
const nameAt = (ms) => `hq-${new Date(ms).toISOString().slice(0, 19).replace(/:/g, '')}Z.db.zst`;

function setup(more = {}) {
  const home = mkdtempSync(join(tmpdir(), 'offsite-')); made.push(home);
  const state = join(home, 'state'), dir = join(home, 'there/copy');
  mkdirSync(join(state, 'backups'), { recursive: true }); mkdirSync(join(state, 'uploads/u-1.mp3.d'), { recursive: true });
  writeFileSync(join(state, 'uploads/u-1.mp3'), 'sound'); writeFileSync(join(state, 'uploads/u-1.mp3.d/transcript.txt'), 'words');
  const backup = (ms) => writeFileSync(join(state, 'backups', nameAt(ms)), `db ${ms}`);
  backup(NOW - 3600_000);
  return { state, dir, backup, s: settingsOf({ offsite: { ssh: 'me@there', dir, reserveGb: 0, ...more } }) };
}

test('settingsOf: בלי offsite אין גיבוי, והגדרה שגויה נעצרת', () => {
  assert.equal(settingsOf({}), null);
  const ok = { ssh: 'a@b', dir: 'x' };
  assert.equal(settingsOf({ offsite: ok }).keepDbs, 7);
  for (const bad of [{ dir: 'x' }, { ssh: 'a@b' }, { ...ok, dir: 'x; rm' }, { ...ok, dir: '/' }, { ...ok, ssh: '-oX@y' }, { ...ok, keepDbs: 0 }, { ...ok, bwlimit: '0' }]) {
    assert.throws(() => settingsOf({ offsite: bad }), /offsite/);
  }
});

test('מעתיק את הגיבוי השלם האחרון ואת uploads, לתיקייה סגורה', () => {
  const { state, dir, s, backup } = setup();
  backup(NOW - 7200_000);
  writeFileSync(join(state, 'backups', `.${nameAt(NOW)}`), 'half'); writeFileSync(join(state, 'backups/hq-before-x.db.zst'), 'other');
  mkdirSync(join(state, 'uploads/up-9')); writeFileSync(join(state, 'uploads/up-9/part'), 'half'); writeFileSync(join(state, 'uploads/u-9.tmp'), 'half');
  run(s, state, NOW);
  assert.deepEqual(readdirSync(join(dir, 'db')).sort(), [nameAt(NOW - 3600_000), 'last-success']);
  assert.equal(readFileSync(join(dir, 'db', nameAt(NOW - 3600_000)), 'utf8'), `db ${NOW - 3600_000}`);
  assert.deepEqual(readdirSync(join(dir, 'uploads'), { recursive: true }).sort(), ['u-1.mp3', 'u-1.mp3.d', 'u-1.mp3.d/transcript.txt']);
  assert.equal(readFileSync(join(dir, 'uploads/u-1.mp3'), 'utf8'), 'sound');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.ok(existsSync(join(dir, 'db/last-success')));
});

test('נשארים keepDbs האחרונים, קובץ אחר לא נמחק, ומה שנמחק כאן נשאר שם', () => {
  const { state, dir, s, backup } = setup({ keepDbs: 2 });
  run(s, state, NOW);
  writeFileSync(join(dir, 'db/notes.txt'), 'x');
  rmSync(join(state, 'uploads/u-1.mp3'));
  for (const d of [1, 2]) { backup(NOW + d * DAY); run(s, state, NOW + d * DAY); }
  assert.deepEqual(readdirSync(join(dir, 'db')).sort(), [nameAt(NOW + DAY), nameAt(NOW + 2 * DAY), 'last-success', 'notes.txt']);
  assert.ok(existsSync(join(dir, 'uploads/u-1.mp3')));
});

test('אין מספיק מקום: עוצר לפני שהועתק משהו', () => {
  const { state, dir, s } = setup({ reserveGb: 1e9 });
  assert.throws(() => run(s, state, NOW), /אין מספיק מקום/);
  assert.deepEqual([...readdirSync(join(dir, 'db')), ...readdirSync(join(dir, 'uploads'))], []);
});

test('hq הפסיק לגבות, או ש-uploads חסרה: נכשל בלי סימון הצלחה', () => {
  const a = setup();
  assert.throws(() => run(a.s, a.state, NOW + 2 * DAY), /לא מגבה/);
  assert.equal(readdirSync(join(a.dir, 'db')).length, 1);
  assert.equal(existsSync(join(a.dir, 'db/last-success')), false);
  const b = setup();
  rmSync(join(b.state, 'uploads'), { recursive: true });
  assert.throws(() => run(b.s, b.state, NOW), /rsync נכשל/);
  assert.equal(existsSync(join(b.dir, 'db/last-success')), false);
});
