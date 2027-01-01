// `backup`: is the newest backup at a storage target fresh? It reads what the backup left (the product), not whether its script
// ran: on 17-20/12/2026 the Mongo backup failed 7 times in a row, killed by its timer's SIGTERM before its own `trap ERR` could
// alert, and nobody heard (task 3434). One read-only `rclone lsjson` of the target in the charter, from hq's machine (or over ssh
// to `via`), never from the script that makes the backup. The target, its threshold and what counts as a whole backup are in the
// charter only (dir-0050): `backup: <remote>:<path>`, `max_age`, and `min_bytes`/`parts`/`match`/`unit`/`settle`.
// A backup is one file (`unit: file`) or a folder right under the target (`unit: dir`, the default: its size is the sum of its
// files and its time is its newest file's). Only a whole one counts: its name matching `match`, at least `min_bytes`, every one
// of its `parts` (a subfolder or a file in it, `name: min size`: barman's `backup.info`, written last, or each database's dump)
// there and at least its size, and its newest file `settle` old (a folder is uploaded file by file: one still being written
// looks almost whole). The probe fails when the newest whole one is older than `max_age`.
// rclone that ran and failed (a key revoked, a bucket gone) is an answer, a failure: a probe that can't see the backups must not
// stay quiet. A folder not found (rclone exit 3) is an empty target. Only ssh to `via` failing, a timeout or output it can't read
// is unknown, and unknown doesn't count toward fail_after: so unknown in a row for longer than `max_age` is told to the monitoring
// lead once as blindness (the backups could be failing unseen), and once more when it reads again.
// The time of a file is rclone's ModTime: in B2 and Drive that is the source file's time (src_last_modified), so the age and
// `settle` are counted from the dump, not from the end of the upload: an upload longer than `settle` can look whole before it
// ends (its `parts` and `min_bytes` still hold it), and a backup's age is the age of its data.
// `since` (a date): a backup that starts then is not late before since + max_age (a new one, before its first run).
// The listing is recursive (--fast-list: one B2 call per 1000 objects, a class C transaction): point the target at the backups,
// not at a WAL archive, and keep `every` at the default 30m or more.
import { execFile } from './spawner.ts';
import { q } from './nodes.ts';
import { boundedCommand, remoteSeconds } from './probe-ssh.ts';
import { homedir } from 'node:os';
import { nextDue, parseDuration, type ProbeContext, type ProbeKind, type ProbeOutcome, type ProbeSpec } from './probes.ts';

export interface BackupSpec {
  /** `<remote>:<path>`, as rclone names it. */
  target: string;
  /** ssh target to run rclone on (its own rclone config); null = here, on hq's machine. */
  via: string | null;
  identityFile: string | null;
  /** rclone's --config; null = rclone's default for the user hq runs as. */
  config: string | null;
  unit: 'dir' | 'file';
  match: string | null;
  minBytes: number;
  /** dir: subfolders or files the folder must hold, each at least its bytes (0: there at all). */
  parts: Record<string, number>;
  settleMs: number;
  maxAgeMs: number;
  /** A new backup's first run: before since + max_age a missing or old one isn't a failure. null = none. */
  since: number | null;
}

/** The newest whole backup and what it was read from. */
export interface BackupReading { units: number; whole: number; newest: { name: string; at: number; bytes: number } | null;
  /** The newest unit of all, when it isn't whole (a run that failed half way): the evidence, with what it lacks. */
  partial: { name: string; at: number; bytes: number; lacks: string } | null;
  /** Entries that weren't a file with a time: skipped, and said in the evidence. */
  skipped: number }

type Probe = ProbeSpec & { backup?: BackupSpec };

/** What rclone printed, or why not. `unknown`: no answer (ssh to `via` failed, the timeout killed it), not a failure. */
export type RcloneResult = { out: string } | { error: string; code: number | string | null; unknown: boolean };
export type RcloneRun = (s: BackupSpec, args: string[], timeoutMs: number) => Promise<RcloneResult>;

const SIZE_UNITS: Record<string, number> = { '': 1, B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** `min_bytes`: a number of bytes, or `500M`, `3G` (binary). NaN when it is neither. */
export function parseSize(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : NaN;
  const m = typeof v === 'string' ? /^(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?$/i.exec(v.trim()) : null;
  return m ? Number(m[1]) * SIZE_UNITS[m[2]!.toUpperCase()]! : NaN;
}

/** An rclone remote and path that no shell or rclone could read as an option: `name:` then a path without quotes or spaces. */
const isTarget = (s: string): boolean => /^[A-Za-z0-9_][A-Za-z0-9_.-]*:[A-Za-z0-9_./@=+,-]*$/.test(s) && !s.includes('..');
const isPart = (s: string): boolean => /^[^/\s]+$/.test(s);
const isSsh = (s: string): boolean => /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(s);

export function rcloneArgs(s: BackupSpec): string[] {
  return ['lsjson', '-R', '--files-only', '--no-mimetype', '--fast-list', ...(s.config ? ['--config', s.config] : []), s.target];
}

export const runRclone: RcloneRun = (s, args, timeoutMs) => new Promise((res) => {
  const ssh = s.via ? ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10',
    ...(s.identityFile ? ['-i', s.identityFile] : []), s.via, boundedCommand(['rclone', ...args].map(q).join(' '), remoteSeconds(timeoutMs))] : null;
  execFile(ssh ? 'ssh' : 'rclone', ssh ?? args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 << 20 }, (e, out, stderr) => {
    if (!e) return res({ out });
    const error = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500) || e.message;
    // Too big to read is an answer, about the charter: the target lists more than the backups.
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return res({ error: `הרשימה של ${s.target} גדולה מ-64MB: לכוון את היעד לתיקיית הגיבויים`, code: e.code, unknown: false });
    // 124, 137: it was ended on `via` (probe-ssh.ts), a moment before ssh would be here.
    if (e.killed || e.signal || (s.via && (e.code === 124 || e.code === 137))) return res({ error: `לא ענה תוך ${Math.round(timeoutMs / 1000)} שניות`, code: null, unknown: true });
    if (s.via && e.code === 255) return res({ error: `ssh אל ${s.via}: ${error}`, code: 255, unknown: true });
    if (e.code === 'ENOENT') return res({ error: 'rclone לא מותקן על המכונה של hq', code: 'ENOENT', unknown: false });
    res({ error, code: e.code ?? null, unknown: false });
  });
});

/** The backups in an `rclone lsjson -R --files-only` listing. null when it isn't one. */
export function readBackups(s: BackupSpec, out: string, now: number): BackupReading | null {
  let list: unknown;
  try { list = JSON.parse(out); } catch { return null; }
  if (!Array.isArray(list)) return null;
  const re = s.match ? new RegExp(s.match) : null;
  const units = new Map<string, { at: number; bytes: number; parts: Map<string, number> }>();
  let skipped = 0;
  for (const f of list as { Path?: unknown; Size?: unknown; ModTime?: unknown }[]) {
    const at = typeof f?.ModTime === 'string' ? Date.parse(f.ModTime) : NaN;
    if (typeof f?.Path !== 'string' || !Number.isFinite(at)) { skipped++; continue; }
    const slash = f.Path.indexOf('/');
    // dir: a file right under the target is no backup's.
    if (s.unit === 'dir' && slash < 0) continue;
    const name = s.unit === 'dir' ? f.Path.slice(0, slash) : f.Path;
    const size = typeof f.Size === 'number' && f.Size > 0 ? f.Size : 0;
    const u = units.get(name) ?? { at: 0, bytes: 0, parts: new Map<string, number>() };
    u.at = Math.max(u.at, at);
    u.bytes += size;
    if (s.unit === 'dir') { const part = f.Path.slice(slash + 1).split('/')[0]!; u.parts.set(part, (u.parts.get(part) ?? 0) + size); }
    units.set(name, u);
  }
  const lacks = (u: { at: number; bytes: number; parts: Map<string, number> }): string | null => {
    if (u.bytes < s.minBytes) return `${bytes(u.bytes)}, פחות מ-min_bytes ${bytes(s.minBytes)}`;
    const short = Object.entries(s.parts).filter(([n, min]) => !u.parts.has(n) || u.parts.get(n)! < min)
      .map(([n, min]) => u.parts.has(n) ? `${n} ${bytes(u.parts.get(n)!)} מתוך ${bytes(min)} לפחות` : `אין ${n}`);
    if (short.length) return short.join(', ');
    return now - u.at < s.settleMs ? `עוד נכתב (הקובץ האחרון לפני ${age(now - u.at)}, settle ${age(s.settleMs)})` : null;
  };
  const all = [...units].filter(([name]) => !re || re.test(name)).map(([name, u]) => ({ name, ...u, lacks: lacks(u) }))
    .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
  const whole = all.filter((u) => u.lacks == null);
  const top = all[0];
  return { units: all.length, whole: whole.length, newest: whole[0] ? { name: whole[0].name, at: whole[0].at, bytes: whole[0].bytes } : null,
    partial: top && top.lacks != null ? { name: top.name, at: top.at, bytes: top.bytes, lacks: top.lacks } : null, skipped };
}

const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** dd/MM HH:mm, Israel time. */
export const israelTime = (ts: number): string => fmt.format(ts).replace(',', '');
/** 13h, 2d 4h, 45m. */
export function age(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${m % 60 ? ` ${m % 60}m` : ''}` : `${Math.floor(h / 24)}d ${h % 24}h`;
}
export function bytes(n: number): string {
  for (const [u, k] of [['T', 1024 ** 4], ['G', 1024 ** 3], ['M', 1024 ** 2], ['K', 1024]] as const) if (n >= k) return `${(n / k).toFixed(1)}${u}B`;
  return `${n}B`;
}

/** One read of the target: ok when its newest whole backup is no older than max_age. */
export async function runBackupProbe(p: Probe, now: number, run: RcloneRun = runRclone): Promise<ProbeOutcome & { ageMs?: number; newest?: string; newestAt?: number; bytes?: number }> {
  const s = p.backup!;
  const t0 = performance.now();
  const lat = () => Math.round(performance.now() - t0);
  const r = await run(s, rcloneArgs(s), p.timeoutMs);
  if ('error' in r && r.unknown) return { ok: false, unknown: true, status: null, latencyMs: lat(), error: r.error };
  // exit 3: the folder isn't there. An empty target: no backup at all.
  const out = 'out' in r ? r.out : r.code === 3 ? '[]' : null;
  if (out == null) return { ok: false, status: null, latencyMs: lat(), error: `rclone לא קרא את ${s.target} (exit ${(r as { code: unknown }).code}): ${(r as { error: string }).error}` };
  const b = readBackups(s, out, now);
  if (!b) return { ok: false, unknown: true, status: null, latencyMs: lat(), error: `פלט rclone לא מובן: ${out.trim().slice(0, 80) || '(ריק)'}` };
  const skipped = b.skipped ? ` ${b.skipped} רשומות בלי נתיב או זמן דולגו.` : '';
  // Before a new backup's first run is due, nothing is late yet.
  const early = s.since != null && now < s.since + s.maxAgeMs;
  const partial = b.partial ? ` החדש ביותר, ${b.partial.name} מ-${israelTime(b.partial.at)}, לא שלם: ${b.partial.lacks}.` : '';
  if (!b.newest) return { ok: early, status: null, latencyMs: lat(),
    error: early ? null : `אין ב-${s.target} גיבוי שלם (${b.units} ${s.unit === 'dir' ? 'תיקיות' : 'קבצים'}${wholeRule(s)}).${partial}${skipped}` };
  const ageMs = Math.max(0, now - b.newest.at);
  const ok = ageMs <= s.maxAgeMs || early;
  return { ok, status: null, latencyMs: lat(), ageMs, newest: b.newest.name, newestAt: b.newest.at, bytes: b.newest.bytes,
    error: ok ? null : `הגיבוי השלם האחרון ב-${s.target} הוא ${b.newest.name} מ-${israelTime(b.newest.at)}, לפני ${age(ageMs)} (הסף ${age(s.maxAgeMs)}).${partial}${skipped}` };
}

const wholeRule = (s: BackupSpec): string => [s.match ? `match ${s.match}` : '', s.minBytes ? `min_bytes ${bytes(s.minBytes)}` : '',
  ...Object.entries(s.parts).map(([n, min]) => min ? `${n} לפחות ${bytes(min)}` : n)]
  .filter(Boolean).map((x, i) => (i ? ', ' : ', שלם הוא ') + x).join('');

/** Unknown in a row for longer than max_age: the probe can't see the backups, and unknown never reaches fail_after. Told once,
 *  and once more when it reads again. In meta (`<key>`: since when, and whether it was told), so a restart doesn't tell it again. */
function blindness(p: Probe, o: ProbeOutcome, ctx: ProbeContext, now: number): void {
  const key = `probes.backup_blind.${p.key}`;
  const st = ((): { since: number; told: boolean } | null => {
    try { return JSON.parse(ctx.store.getMeta(key) || 'null') as { since: number; told: boolean } | null; } catch { return null; }  // unreadable: from now
  })();
  const s = p.backup!;
  if (!o.unknown) {
    if (st?.told) ctx.mailbox.tell({ msg_id: `probe-${p.key}-reads-${now}`, from: 'hq', to: ctx.lead, kind: 'system', priority: 'next', fyi: true,
      body: `${p.key} קורא שוב את ${s.target}${o.ok ? ', והגיבוי טרי' : ''}.` });
    if (st) ctx.store.setMeta(key, '');
    return;
  }
  if (!st) { ctx.store.setMeta(key, JSON.stringify({ since: now, told: false })); return; }
  if (st.told || now - st.since < s.maxAgeMs) return;
  ctx.mailbox.tell({ msg_id: `probe-${p.key}-blind-${st.since}`, from: 'hq', to: ctx.lead, kind: 'probe_anomaly', priority: 'next', body: [
    `${p.key} לא מצליח לקרוא את ${s.target} כבר ${age(now - st.since)}, יותר מהסף של הגיבוי (${age(s.maxAgeMs)}): אם הגיבוי נכשל בזמן הזה, לא נשמע עליו.`,
    `השגיאה האחרונה: ${o.error ?? '(אין)'}`,
    'קריאה בלי תשובה לא נספרת ל-fail_after, ולכן זו ההודעה היחידה עד שהוא קורא שוב.',
  ].join('\n') });
  ctx.store.emit('probe.blind', ctx.lead, { probe: p.key, since: st.since, error: o.error });
  ctx.store.setMeta(key, JSON.stringify({ ...st, told: true }));
}

/** The last reading of each probe, for the summary (in memory: a restart shows it again after the next read). */
const last = new Map<string, { age_ms: number | null; newest: string | null; read_at: number; error: string | null }>();

export const backupKind: ProbeKind = {
  kind: 'backup',
  parse(r, h) {
    const target = typeof r.backup === 'string' ? r.backup.trim() : '';
    if (!isTarget(target)) return { reason: 'backup הוא <remote>:<path> של rclone, בלי רווחים ומרכאות' };
    const maxAgeMs = parseDuration(r.max_age, NaN);
    if (!(maxAgeMs > 0)) return { reason: 'max_age חובה: משך (13h, 26h)' };
    const via = r.via == null ? null : typeof r.via === 'string' && isSsh(r.via.trim()) ? r.via.trim() : undefined;
    if (via === undefined) return { reason: 'via הוא יעד ssh (root@host)' };
    // A full path; `~/` is hq's home, so only without `via`.
    const config = r.rclone_config == null ? null : typeof r.rclone_config === 'string' && /^(?:\/|~\/)[^\s'"]*$/.test(r.rclone_config.trim()) && !(via && r.rclone_config.trim().startsWith('~'))
      ? r.rclone_config.trim().replace(/^~(?=\/)/, homedir()) : undefined;
    if (config === undefined) return { reason: 'rclone_config הוא נתיב מלא (עם via: מתחיל ב-/)' };
    const unit = r.unit == null ? 'dir' : r.unit === 'dir' || r.unit === 'file' ? r.unit : null;
    if (!unit) return { reason: 'unit הוא dir או file' };
    const minBytes = r.min_bytes == null ? 0 : parseSize(r.min_bytes);
    if (!Number.isFinite(minBytes)) return { reason: 'min_bytes הוא מספר בתים, או 500M, 3G' };
    const match = r.match == null ? null : typeof r.match === 'string' && r.match.trim() ? r.match.trim() : undefined;
    if (match === undefined) return { reason: 'match הוא ביטוי רגולרי' };
    if (match) try { new RegExp(match); } catch { return { reason: `match לא ביטוי רגולרי תקין: ${match}` }; }
    // `parts: {name: min size}` (a list of names: there at all), dir only.
    const pv = r.parts;
    const parts = pv == null ? {} : unit !== 'dir' ? null
      : Array.isArray(pv) ? (pv.every((n) => typeof n === 'string' && isPart(n)) ? Object.fromEntries(pv.map((n: string) => [n, 0])) : null)
      : pv && typeof pv === 'object' ? Object.fromEntries(Object.entries(pv as Record<string, unknown>).map(([n, v]) => [n, isPart(n) ? parseSize(v ?? 0) : NaN])) : null;
    if (!parts || !Object.values(parts).every(Number.isFinite)) return { reason: 'parts הוא {שם: גודל מינימלי} של תת-תיקיות או קבצים בתיקייה, ל-unit: dir בלבד' };
    const settleMs = r.settle == null ? 0 : parseDuration(r.settle, NaN);
    if (!(settleMs >= 0)) return { reason: 'settle הוא משך (1h)' };
    const since = r.since == null ? null : Date.parse(r.since instanceof Date ? r.since.toISOString() : String(r.since));
    if (since != null && !Number.isFinite(since)) return { reason: 'since הוא תאריך ושעה (2026-12-22T02:00+02:00)' };
    const backup: BackupSpec = { target, via, identityFile: h.identityFile, config, unit, match, minBytes, parts, settleMs, maxAgeMs, since };
    return { fields: { backup }, everyMs: 30 * 60_000, timeoutMs: 120_000 };
  },
  run: (p, ctx) => runBackupProbe(p as Probe, ctx.store.now()),
  ownBlind: true,
  // A listing of a big bucket takes long: it doesn't hold the tick of the other probes.
  alone: true,
  tick(probes, ctx, now) {
    for (const p of probes) {
      const st = ctx.state(p.key);
      if (ctx.inflight.has(p.key) || (st?.last_run_at && now < nextDue(p, st.last_run_at))) continue;
      ctx.inflight.add(p.key);
      void ctx.run(p).then((o) => ctx.record(p, o, ctx.store.now()), (e: Error) => ctx.record(p, { ok: false, unknown: true, status: null, latencyMs: null, error: e.message }, ctx.store.now()))
        .finally(() => ctx.inflight.delete(p.key));
    }
  },
  round(p, o, ctx, now) {
    blindness(p as Probe, o, ctx, now);
    const x = o as ProbeOutcome & { ageMs?: number; newest?: string };
    // No answer: the last age read stays, with why this read had none.
    const prev = last.get(p.key);
    last.set(p.key, o.unknown && prev ? { ...prev, error: o.error } : { age_ms: x.ageMs ?? null, newest: x.newest ?? null, read_at: now, error: o.error });
  },
  anomaly: (p) => { const s = (p as Probe).backup!; return `גיבוי ב-${s.target}: הגיבוי השלם האחרון ותיק מ-${age(s.maxAgeMs)}`; },
  recovered: (p, o) => {
    const x = o as ProbeOutcome & { ageMs?: number; newest?: string };
    return `${p.key} חזר לתקין: הגיבוי השלם האחרון ב-${(p as Probe).backup!.target} הוא ${x.newest}, לפני ${age(x.ageMs ?? 0)}.`;
  },
  summary(p) {
    const s = (p as Probe).backup!;
    return { backup: s.target, ...(s.via ? { via: s.via } : {}), max_age_ms: s.maxAgeMs, ...(last.get(p.key) ? { last_backup: last.get(p.key) } : {}) };
  },
};
