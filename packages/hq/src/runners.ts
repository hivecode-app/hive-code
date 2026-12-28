// `runners` probe (task 2983): the GitHub Actions runner units of a machine, read over ssh. An enabled unit that has not been
// active for longer than `max_inactive` (1h by default) is one message to the monitoring lead: which unit, on which machine, since when.
// Background: on 06/12/2026 three runner units on ci-host were stopped with a plain `systemctl stop` (load 14) and stayed down 32 hours;
// enabled, `Result=success`, nothing caught it, and a lumo-app job waited.
// Observe-only: `systemctl list-units`, `list-unit-files` and `show`, never a start. A unit that isn't enabled (retired on purpose) isn't counted.
// "Not active since" is the last time it left `active` (ActiveExitTimestamp); one never active since boot counts from the boot.
// A unit restarting in a loop that reaches `active` each time is not caught here: that is a crash, not a stopped unit.
import { pre } from '@company/shared';
import { q } from './nodes.ts';

/** The unit name patterns of a runner: the ones we install (`gha-runner-*`, templates and their instances too), the ones of a
 *  company project (`actions-runner-*`), and the ones GitHub's svc.sh installs (`actions.runner.*`). */
export const RUNNER_PATTERNS = ['gha-runner*', 'actions-runner*', 'actions.runner.*'];

export const RUNNER_MAX_INACTIVE_MS = 3_600_000;

export interface RunnersSpec { target: string; identityFile: string | null; machine: string; maxInactiveMs: number }

export interface RunnerUnit { unit: string; active: string; sub: string; enabled: boolean; since: number | null }

/** One reading: the machine's clock, its boot, and every runner unit it has. */
export interface RunnersReading { now: number; boot: number; units: RunnerUnit[] }

const SEP = '@@runners';

/** Every runner unit, loaded or enabled (a template itself, `x@.service`, is not a unit that runs), then `show` of each. The machine's
 *  own clock and boot, so a skew between it and hq doesn't move the hour. With no unit at all, `show` is not called: alone it shows the manager.
 *  A systemctl that failed exits non-zero (ssh fails, the reading is unknown), never an empty list that would read as "no runners" and close
 *  what is open. `list-unit-files` exits 1 when nothing matches, with nothing on stdout: that alone is no match. `list-units` (where the
 *  template instances come from) exits 0 then, so any failure of it is one. */
export function runnersCommand(): string {
  const pats = RUNNER_PATTERNS.map(q).join(' ');
  return [
    `a=$(systemctl list-units --all --no-legend --plain --type=service -- ${pats}) || exit 3`,
    `b=$(systemctl list-unit-files --no-legend --plain --type=service --state=enabled -- ${pats}) || [ -z "$b" ] || exit 3`,
    `u=$(printf '%s\\n%s\\n' "$a" "$b" | awk '$1 ~ /\\.service$/ && $1 !~ /@\\.service$/ {print $1}' | sort -u)`,
    `echo "${SEP} $(date +%s) $(awk '/^btime/ {print $2}' /proc/stat)"`,
    `if [ -n "$u" ]; then systemctl show --timestamp=unix -p Id,ActiveState,SubState,UnitFileState,ActiveExitTimestamp -- $u || exit 3; fi`,
  ].join('; ');
}

/** The output of runnersCommand. null when it isn't that. */
export function parseRunners(out: string): RunnersReading | null {
  const i = out.indexOf(SEP);
  if (i < 0) return null;
  const rest = out.slice(i + SEP.length);
  const m = /^ (\d+) (\d+)\s*\n?/.exec(rest);
  if (!m) return null;
  const units: RunnerUnit[] = [];
  for (const block of rest.slice(m[0].length).split(/\n\s*\n/)) {
    const f: Record<string, string> = {};
    for (const line of block.split('\n')) { const e = line.indexOf('='); if (e > 0) f[line.slice(0, e).trim()] = line.slice(e + 1).trim(); }
    if (!f.Id || !f.ActiveState) continue;
    const ts = /^@(\d+)$/.exec(f.ActiveExitTimestamp ?? '');
    units.push({ unit: f.Id, active: f.ActiveState, sub: f.SubState ?? '', enabled: f.UnitFileState === 'enabled' || f.UnitFileState === 'enabled-runtime',
      since: ts ? Number(ts[1]) * 1000 : null });
  }
  return { now: Number(m[1]) * 1000, boot: Number(m[2]) * 1000, units };
}

/** Enabled and not active (nor reloading): since when, by the machine's clock. */
export function downUnits(r: RunnersReading): { unit: string; state: string; since: number }[] {
  return r.units.filter((u) => u.enabled && u.active !== 'active' && u.active !== 'reloading')
    .map((u) => ({ unit: u.unit, state: `${u.active}/${u.sub}`, since: u.since ?? r.boot }));
}

/** What is open, by unit: since when it is down (the machine's clock). */
export type RunnersState = Record<string, number>;

export interface RunnersMessage { id: string; anomaly: boolean; body: string; event: string }

/** `06/12 21:39 שעון ישראל (19:39Z)`. */
export function whenText(ts: number): string {
  const f = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(ts).map((x) => [x.type, x.value]));
  return `${f.day}/${f.month} ${f.hour}:${f.minute} שעון ישראל (${new Date(ts).toISOString().slice(11, 16)}Z)`;
}

/** `דקה`, `40 דקות`, `שעה`, `שעתיים`, `32 שעות` (rounded down). */
export const durationText = (ms: number): string => {
  const min = Math.floor(ms / 60_000), h = Math.floor(min / 60);
  return min < 60 ? (min === 1 ? 'דקה' : `${min} דקות`) : h === 1 ? 'שעה' : h === 2 ? 'שעתיים' : `${h} שעות`;
};

/** One reading against what is open: a message for the units that crossed `max_inactive` now (together), a note for each that is back,
 *  or no longer enabled, or gone. A unit down but under the threshold opens nothing yet. */
export function runnersRound(key: string, spec: RunnersSpec, prev: RunnersState, r: RunnersReading, now: number): { state: RunnersState; messages: RunnersMessage[] } {
  const down = downUnits(r);
  const state: RunnersState = {};
  const fresh: typeof down = [];
  // A unit whose `since` moved was active again in between: its stretch is closed (the note), and the new one is timed on its own.
  const again = new Set<string>();
  for (const d of down) {
    // Never active since a reboot (since is the boot), and open from before it: the same stretch, it didn't come back.
    if (prev[d.unit] === d.since || (d.unit in prev && d.since === r.boot && prev[d.unit]! <= r.boot)) state[d.unit] = prev[d.unit]!;
    else {
      if (d.unit in prev) again.add(d.unit);
      if (r.now - d.since >= spec.maxInactiveMs) { state[d.unit] = d.since; fresh.push(d); }
    }
  }
  const messages: RunnersMessage[] = [];
  if (fresh.length) {
    const one = fresh.length === 1;
    messages.push({ id: `probe-${key}-${now}`, anomaly: true, event: 'probe.anomaly', body: [
      `${one ? 'יחידת ראנר' : `${fresh.length} יחידות ראנר`} של GitHub Actions ב-${spec.machine} ${one ? 'כבויה' : 'כבויות'} יותר ${pre('מ', durationText(spec.maxInactiveMs))}:`,
      ...fresh.map((d) => `- ${d.unit} (${d.state}) ב-${spec.machine}, כבויה מ-${whenText(d.since)}, כבר ${durationText(r.now - d.since)}`),
      one ? `היחידה enabled, ולכן היא אמורה לרוץ: jobs שמחכים לה לא ירוצו. הודעה אחת ליחידה, עד שהיא חוזרת להיות active.`
        : `היחידות enabled, ולכן הן אמורות לרוץ: jobs שמחכים להן לא ירוצו. הודעה אחת ליחידה, עד שהיא חוזרת להיות active.`,
      `ניטור בלבד, בלי הפעלה אוטומטית. מחזירים ב-\`systemctl start <unit>\` ב-${spec.machine} (${spec.target}), או \`systemctl disable\` אם הוצאה בכוונה.`,
    ].join('\n') });
  }
  const byUnit = new Map(r.units.map((u) => [u.unit, u]));
  const closed = Object.keys(prev).filter((u) => !(u in state) || again.has(u));
  if (closed.length) {
    const line = (u: string) => {
      const x = byUnit.get(u);
      const was = `כבויה מ-${whenText(prev[u]!)}`;
      return `- ${u}: ${!x ? 'כבר לא קיימת' : !x.enabled ? 'כבר לא enabled, ויצאה מהמעקב' : again.has(u) ? 'חזרה להיות active ונכבתה שוב' : 'חזרה להיות active'} (${was})`;
    };
    messages.push({ id: `probe-${key}-recovered-${now}`, anomaly: false, event: 'probe.recovered',
      body: [`${key}: ההתראה על ראנרים ב-${spec.machine} נסגרה:`, ...closed.map(line)].join('\n') });
  }
  return { state, messages };
}
