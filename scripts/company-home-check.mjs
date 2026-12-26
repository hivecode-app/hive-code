// verify-prod's check that hq and every live worker read the company (contract, memory) from COMPANY_HOME, and not
// from the engine repo, which carries no company since the split's last step (docs/generic/PLAN.md §1 step 3): a
// reader left on the engine reads nothing, silently. Pure: verify-prod passes in what it read from /proc.
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join, sep } from 'node:path';

/** Where a live company-mcp reads memory from: COMPANY_HOME, else COMPANY_REPO, else its cwd (mcp-company server.ts). */
export const readerHome = (env, cwd) => env.COMPANY_HOME || env.COMPANY_REPO || cwd || null;

const inside = (p, root) => p === root || p.startsWith(root + sep);

/**
 * home: the COMPANY_HOME production resolves; engineRoot: this checkout; hqHome: where hq reads it (its config, its env);
 * readers: [{ shift, home, unattributed? }] per live company-mcp. Returns [{ ok, line }] in Hebrew.
 */
export function companyHomeFindings({ home, engineRoot, hqHome, readers, exists = existsSync }) {
  const out = [];
  const add = (ok, good, bad = good) => out.push({ ok, line: ok ? good : bad });
  const split = home !== engineRoot;
  if (!split) add(false, '', `COMPANY_HOME לא מוגדר: hq ומי שקורא את החברה מחפשים אותה ב-repo המנוע (${engineRoot}), ואין בו חברה`);
  else {
    add(!inside(home, engineRoot), `COMPANY_HOME הוא ${home}, מחוץ ל-repo המנוע`, `COMPANY_HOME (${home}) בתוך repo המנוע (${engineRoot})`);
    const missing = ['company/org.yaml', 'memory'].filter((f) => !exists(join(home, f)));
    add(!missing.length, `ב-${home} יש company/org.yaml ו-memory/`, `ב-${home} חסרים: ${missing.join(', ')}`);
  }
  add(hqHome === home, `hq קורא את החברה מ-${home}`, `hq קורא את החברה מ-${hqHome}, ולא מ-${home}`);
  const wrong = readers.filter((r) => r.home !== home);
  if (!readers.length) add(true, 'אין משמרות חיות: אין עובד לבדוק מאיפה הוא קורא זיכרון');
  else add(!wrong.length, `כל ${readers.length} המשמרות החיות קוראות זיכרון מ-${home}`,
    `${wrong.length} משמרות קוראות זיכרון לא מ-${home}: ${wrong.map((r) => `${r.shift} (${r.home ?? 'לא ידוע'}${r.unattributed ? ', לא ידוע לאיזו יחידה התהליך שייך' : ''})`).join(', ')}. `
    + 'הפעלה מחדש של המשמרת מתקנת (systemctl --user restart company-shift@<shift>)');
  return out;
}

/** The claude of a shift whose host answers the company tools itself (engine.hostMcp): it has the environment the host reads
 *  by. Its own children inherit COMPANY_MCP, so only a direct child of the host counts. */
function inHostReader(pid, env, proc) {
  if (env.COMPANY_MCP !== 'host') return false;
  const ppid = /^PPid:\s+(\d+)/m.exec(readFileSync(`${proc}/${pid}/status`, 'utf8'))?.[1];
  return !!ppid && readFileSync(`${proc}/${ppid}/cmdline`, 'utf8').includes(`shift-host${sep}src${sep}cli.ts`);
}

/** Whether a process runs in the unit of the shift it names: true, false (its cgroup is another unit's), or null when its
 *  cgroup cannot be read or names no unit. */
function inShiftUnit(pid, shift, proc) {
  let units;
  try { units = readFileSync(`${proc}/${pid}/cgroup`, 'utf8').split(/[/\n]/).filter((s) => /\.(service|scope)$/.test(s)); } catch { return null; }
  return units.length ? units.includes(`company-shift@${shift}.service`) : null;
}

/** Who reads the company for each live worker of this user, its company-mcp process or its shift-host: the shift and where it
 *  reads memory from. Linux /proc.
 *  Only processes in this one's mount namespace: an install test's container on the same host (its own
 *  manager-1, its own COMPANY_HOME) shows up in /proc too, and is not a shift of this company.
 *  And only processes in the unit of the shift they name: a test a worker runs starts a company-mcp under a made-up shift, in
 *  the worker's own unit or in company-run's scope. One whose unit is unknown still counts, marked unattributed. */
export function liveReaders(proc = '/proc') {
  const out = [];
  let pids = [];
  try { pids = readdirSync(proc).filter((p) => /^\d+$/.test(p)); } catch { return out; }
  let mine = null;
  try { mine = readlinkSync(`${proc}/self/ns/mnt`); } catch { /* no namespaces here: every process counts */ }
  for (const pid of pids) {
    try {
      const cmd = readFileSync(`${proc}/${pid}/cmdline`, 'utf8');
      const env = procEnv(pid, proc);
      if (!env.COMPANY_SHIFT) continue;
      if (!cmd.includes(`mcp-company${sep}src${sep}server.ts`) && !inHostReader(pid, env, proc)) continue;
      if (mine && readlinkSync(`${proc}/${pid}/ns/mnt`) !== mine) continue;
      const inUnit = inShiftUnit(pid, env.COMPANY_SHIFT, proc);
      if (inUnit === false) continue;
      let cwd = null;
      try { cwd = readlinkSync(`${proc}/${pid}/cwd`); } catch { /* gone */ }
      if (!existsSync(`${proc}/${pid}`)) continue; // exited while it was being read
      out.push({ shift: env.COMPANY_SHIFT, home: readerHome(env, cwd), ...(inUnit === null ? { unattributed: true } : {}) });
    } catch { /* not ours, or gone */ }
  }
  return out;
}

/** A process's environment from /proc, or {} (gone, not ours). */
export function procEnv(pid, proc = '/proc') {
  try {
    return Object.fromEntries(readFileSync(`${proc}/${pid}/environ`, 'utf8').split('\0').filter(Boolean)
      .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
  } catch { return {}; }
}
