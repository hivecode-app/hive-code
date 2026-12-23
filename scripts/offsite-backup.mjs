#!/usr/bin/env node
// The nightly copy of hq's data to another machine of the company, over ssh (task 3696): the newest finished backup of hq.db
// and the uploads. Until this, hq.db, its hourly backups and the uploads were all on one disk. Everything else a new machine
// needs is in git. Run by deploy/agent-company-offsite-backup.timer; restoring: docs/RUNBOOK.md "גיבוי בשרת נוסף".
//
//   node scripts/offsite-backup.mjs [--settings <hq.config.json>] [--state <dir>]
//
// Settings: `offsite` in hq.config.json: { ssh: "user@host", dir, identityFile?, keepDbs?, bwlimit?, reserveGb? }. Without it
// this does nothing. `dir` is absolute, or under the user's home there. In it:
//   db/hq-<stamp>.db.zst   the `keepDbs` newest
//   uploads/               what is new or changed is added. Nothing is ever deleted there
//   db/last-success        touched last, only when all of it worked and the db is under a day old
// rsync writes every file under a temporary dotted name and renames it when it is whole.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DB = /^hq-(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})Z\.db\.zst$/;   // packages/hq/src/backup.ts HOURLY
const TOGGLE = 'adi/offsite-backup';
const GB = 1024 ** 3;

export function settingsOf(config) {
  if (config?.offsite === undefined) return null;
  const s = { ssh: '', dir: '', keepDbs: 7, bwlimit: '8M', reserveGb: 10, ...config.offsite };
  const ok = /^\w[\w.-]*@[\w.-]+$/.test(s.ssh) && /^[\w./-]*\w$/.test(s.dir) && Number.isInteger(s.keepDbs) && s.keepDbs > 0
    && /^[1-9]\d*[KMG]$/.test(s.bwlimit) && s.reserveGb >= 0;
  if (!ok) throw new Error('offsite ב-hq.config.json: צריך { ssh: "user@host", dir }, ואפשר identityFile, keepDbs (מספר), bwlimit (כמו 8M), reserveGb');
  return s;
}

export function run(s, state, now = Date.now()) {
  const ssh = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30',
    ...(s.identityFile ? ['-o', 'IdentitiesOnly=yes', '-i', s.identityFile.replace(/^~/, homedir())] : [])];
  const exec = (cmd, args, ok = [0]) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 ** 2, env: { ...process.env, LC_ALL: 'C' } });
    if (!ok.includes(r.status)) throw new Error(`${cmd} נכשל (${r.status ?? r.signal ?? r.error?.message}): ${(r.stderr ?? '').trim().slice(-800)}`);
    return r.stdout;
  };
  const there = (sh) => exec(ssh[0], [...ssh.slice(1), s.ssh, sh]);
  const copy = (from, to, ...more) => exec('rsync', ['-a', '--stats', `--bwlimit=${s.bwlimit}`, '-e', ssh.join(' '), '--rsync-path=nice -n 15 rsync', ...more, from, `${s.ssh}:${s.dir}/${to}/`],
    [0, 24]);   // 24: an upload was deleted here while it ran
  // Not the uploads still being received (uploads.ts: up-<id>/ sessions and u-<id>.tmp).
  const uploads = (...more) => copy(`${join(state, 'uploads')}/`, 'uploads', '--exclude=/up-*/', '--exclude=/u-*.tmp', ...more);
  const sent = (stats) => Number(/^Total transferred file size: ([\d,]+)/m.exec(stats)[1].replaceAll(',', ''));

  const db = readdirSync(join(state, 'backups')).filter((n) => DB.test(n)).sort().at(-1);
  if (!db) throw new Error(`אין גיבוי של hq.db ב-${join(state, 'backups')}`);
  const file = join(state, 'backups', db);

  const free = Number(there(`umask 077 && mkdir -p ${s.dir}/db ${s.dir}/uploads && chmod 700 ${s.dir} && df -B1 --output=avail ${s.dir} | tail -1`));
  const need = statSync(file).size + sent(uploads('--dry-run'));
  if (!(free - need >= s.reserveGb * GB)) {
    throw new Error(`אין מספיק מקום ב-${s.ssh}: פנויים ${(free / GB).toFixed(1)}GB, צריך ${(need / GB).toFixed(1)}GB ועוד ${s.reserveGb}GB רזרבה. לא הועתק כלום`);
  }

  copy(file, 'db');
  there(`cd ${s.dir}/db && ls | grep -E '^hq-[0-9TZ-]+[.]db[.]zst$' | sort -r | tail -n +${s.keepDbs + 1} | xargs -r rm -f --`);
  const bytes = sent(uploads());
  console.log(`הועתקו ל-${s.ssh}: ${db} (${(statSync(file).size / GB).toFixed(2)}GB), ו-${(bytes / GB).toFixed(2)}GB חדשים מ-uploads`);

  if (Date.parse(db.replace(DB, '$1T$2:$3:$4Z')) < now - 86400_000) throw new Error(`הגיבוי האחרון של hq.db הוא ${db}, ישן מיממה: hq לא מגבה`);
  there(`touch ${s.dir}/db/last-success`);
}

/** The board's switch. An hq that does not answer is no reason to skip a backup. */
async function enabled(state) {
  try {
    const res = await fetch('http://127.0.0.1:7420/api/toggles', { headers: { authorization: `Bearer ${readFileSync(join(state, 'api-token'), 'utf8').trim()}` }, signal: AbortSignal.timeout(10_000) });
    return (await res.json()).toggles.find((t) => t.key === TOGGLE)?.enabled ?? true;
  } catch { return true; }
}

async function main(argv) {
  const opt = (k) => { const i = argv.indexOf(k); return i < 0 ? undefined : argv[i + 1]; };
  const state = resolve(opt('--state') ?? process.env.AGENT_COMPANY_STATE ?? join(homedir(), '.local/state/agent-company'));
  const s = settingsOf(JSON.parse(readFileSync(resolve(opt('--settings') ?? join(state, 'hq.config.json')), 'utf8')));
  if (!s) console.log('אין offsite ב-hq.config.json: אין גיבוי בשרת נוסף');
  else if (!await enabled(state)) console.log(`${TOGGLE} כבוי בלוח: לא מגבה`);
  else run(s, state);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
