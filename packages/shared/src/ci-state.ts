// The checks of a PR's head commit, as `gh pr view --json statusCheckRollup` returns them: one reading for the merge gate
// (hooks/merge.ts) and for hq, which tells a worker when they finished (hq/ci-watch.ts).
/** One entry of `statusCheckRollup`: a CheckRun (`name`, `status`, `conclusion`) or a StatusContext (`context`, `state`). */
export interface Check {
  __typename?: string; name?: string; workflowName?: string; status?: string; conclusion?: string | null;
  context?: string; state?: string; startedAt?: string; completedAt?: string; detailsUrl?: string;
}

export interface CiState { failing: string[]; running: string[]; cancelled: string[]; unknown: string[] }
/** One check that counts on the commit. `name` is safe to put in a text a worker reads. */
export interface CiRun { name: string; verdict: 'pass' | 'failing' | 'running' | 'cancelled' | 'unknown'; url: string | null }

const CI_PASS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
/** A newer run that ended like this did not check the commit, so it does not replace a cancelled one. */
const NO_VERDICT = new Set(['SKIPPED', 'NEUTRAL', 'CANCELLED']);
const CI_FAIL = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);
const CI_RUNNING = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED', 'EXPECTED']);

/** Check names come from the repo's workflows and outside services, and go into the text a worker reads. */
export const cleanCheckName = (x: string): string => {
  const t = x.replace(/[^\p{L}\p{N} ._/():,#@+·-]/gu, '?');
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
};

/** The checks that count on the head commit, from `statusCheckRollup`. Within one workflow run only the latest attempt of a
 *  check counts. Two runs (push and pull_request) are two checks, or a pass would hide a failure; only a cancelled run gives
 *  way to a newer one. A state we do not know is `unknown`, which blocks: no fail-open. An empty list is a repo with no CI. */
export function ciRuns(rollup: Check[]): CiRun[] {
  const latest = new Map<string, { c: Check; t: string; base: string }>();
  for (const c of rollup) {
    const isStatus = c.__typename === 'StatusContext' || (c.name === undefined && c.context !== undefined);
    const base = isStatus ? `status:${c.context ?? ''}` : `check:${c.workflowName ?? ''}/${c.name ?? ''}`;
    const key = `${base}#${/\/actions\/runs\/(\d+)/.exec(c.detailsUrl ?? '')?.[1] ?? ''}`;
    // A run that has not finished always counts: one still in the queue has no start time and would lose to the old run.
    const t = !isStatus && (c.status ?? '').toUpperCase() !== 'COMPLETED' ? '~' : c.startedAt ?? c.completedAt ?? '';
    const prev = latest.get(key);
    if (!prev || prev.t <= t) latest.set(key, { c, t, base });
  }
  const runs = [...latest.values()];
  return runs.flatMap(({ c, t, base }): CiRun[] => {
    const isStatus = c.__typename === 'StatusContext' || (c.name === undefined && c.context !== undefined);
    const name = cleanCheckName(isStatus ? (c.context ?? '?') : c.workflowName ? `${c.workflowName} / ${c.name ?? '?'}` : (c.name ?? '?'));
    const status = (c.status ?? '').toUpperCase();
    const v = isStatus ? (c.state ?? '').toUpperCase()
      : status !== 'COMPLETED' ? status : (c.conclusion ?? '').toUpperCase();
    const url = /^https:\/\/[^\s<>`]+$/.test(c.detailsUrl ?? '') ? c.detailsUrl! : null;
    if (CI_PASS.has(v)) return [{ name, verdict: 'pass', url }];
    if (CI_FAIL.has(v)) return [{ name, verdict: 'failing', url }];
    if (CI_RUNNING.has(v)) return [{ name, verdict: 'running', url }];
    if (v === 'CANCELLED') return runs.some((r) => r.base === base && r.t > t && !NO_VERDICT.has((r.c.conclusion ?? '').toUpperCase())) ? [] : [{ name, verdict: 'cancelled', url }];
    return [{ name: `${name} (${cleanCheckName(v) || 'no state'})`, verdict: 'unknown', url }];
  });
}

/** The same, as the names in each state that blocks a merge. */
export function ciState(rollup: Check[]): CiState {
  const runs = ciRuns(rollup);
  const of = (v: CiRun['verdict']) => runs.filter((r) => r.verdict === v).map((r) => r.name);
  return { failing: of('failing'), running: of('running'), cancelled: of('cancelled'), unknown: of('unknown') };
}
