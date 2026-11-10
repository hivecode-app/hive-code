// task-1813: a red nightly check reaches whoever owns it, not a ticket. A nightly workflow that opened an issue on GitHub
// when red was a ticket opened automatically; a failure goes to the owner of the area instead. So hq reads instead of
// the workflow writing:
// every CHECK_EVERY_MS, for each charter with `ci_nightly:` (workspace.ts CiNightly), the latest runs of that workflow
// on the default branch. A completed run, scheduled or manual, that did not succeed is one message to `to`, with the
// link and the failing step; a re-run of the same run is not told again, and the first green run after a red one is
// one short line at priority `later` (hq's notes always wake: mailbox.ts). A manual run that was cancelled (by hand, or
// by GitHub when a newer one queued in its concurrency group) is not red. A schedule that has not started a run for MISSING_AFTER_MS (a runner gone, the cron
// disabled by GitHub after 60 quiet days) is one message a day: a night that did not run is not a green one.
// Pull rather than push: the workflow needs no hq token, and a runner that is down still gets noticed.
// The automation is `ci-nightly` under `to` in org.yaml; off (or absent), nothing is read and nothing is told. Runs
// that started before it was switched on are not news. Only one identity can hold it (automation ids are unique).
import { execFile } from 'node:child_process';
import type { Hq } from './hq.ts';
import { noWorkers, readCharter, type CiNightly } from './workspace.ts';

export const AUTOMATION = 'ci-nightly';
export const CHECK_EVERY_MS = 15 * 60_000;
/** A daily cron that has not started a run for this long missed a night (a run can start hours late on a busy GitHub). */
export const MISSING_AFTER_MS = 26 * 3600_000;
/** A read failing this long is one system message to `to` a day: an alert that cannot read is not quiet. */
export const BLIND_AFTER_MS = 60 * 60_000;
const RED = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);
const META = 'ci_nightly.';

export interface NightlyRun { id: number; event: string; status: string; conclusion: string | null; sha: string; createdAt: number; url: string }
export interface NightlyApi {
  /** The latest runs of `workflow` on `branch`, newest first, of the events that count (schedule, workflow_dispatch). */
  runs(c: CiNightly): Promise<NightlyRun[]>;
  /** The names of the failed steps of a run, as `job › step`. */
  failedSteps(repo: string, runId: number): Promise<string[]>;
}

function gh(args: string[]): Promise<string> {
  return new Promise((res, rej) => execFile('gh', args, { timeout: 30_000, maxBuffer: 8 << 20 }, (e, out) => (e ? rej(e) : res(String(out)))));
}

export const realApi: NightlyApi = {
  async runs(c) {
    const out: NightlyRun[] = [];
    for (const event of ['schedule', 'workflow_dispatch']) {
      const lines = await gh(['api', `repos/${c.repo}/actions/workflows/${encodeURIComponent(c.workflow)}/runs?branch=${encodeURIComponent(c.branch)}&event=${event}&per_page=10`,
        '--jq', '.workflow_runs[] | {id, event, status, conclusion, sha: .head_sha, at: .created_at, url: .html_url}']);
      for (const l of lines.split('\n').filter(Boolean)) {
        const r = JSON.parse(l) as { id: number; event: string; status: string; conclusion: string | null; sha: string; at: string; url: string };
        out.push({ id: r.id, event: r.event, status: r.status, conclusion: r.conclusion, sha: r.sha, createdAt: Date.parse(r.at), url: r.url });
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  },
  async failedSteps(repo, runId) {
    const lines = await gh(['api', `repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=50`, '--jq',
      '.jobs[] | select(.conclusion != "success" and .conclusion != "skipped") | . as $j | ([.steps[]? | select(.conclusion == "failure" or .conclusion == "cancelled") | .name] | if length == 0 then [""] else . end)[] | "\\($j.name)\\t\\(.)"']);
    return lines.split('\n').filter(Boolean).map((l) => { const [job, step] = l.split('\t'); return step ? `${job} › ${step}` : job!; });
  },
};

const hours = (ms: number) => Math.round(ms / 3600_000);
const ago = (ms: number) => ms < 2 * 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))} דקות` : `${hours(ms)} שעות`;

export class CiNightlyWatch {
  private hq: Hq;
  api: NightlyApi;
  constructor(hq: Hq, api: NightlyApi = realApi) { this.hq = hq; this.api = api; }

  /** Every charter with `ci_nightly:`, by project. */
  watched(): { project: string; c: CiNightly }[] {
    const out: { project: string; c: CiNightly }[] = [];
    for (const p of this.hq.projects()) {
      const ch = readCharter(this.hq.cfg.companyDir, p.id);
      if (ch?.ciNightly && !noWorkers(ch)) out.push({ project: p.id, c: ch.ciNightly });
    }
    return out;
  }

  async sweep(): Promise<void> {
    for (const { project, c } of this.watched()) {
      const key = `${META}${project}.`;
      const { store } = this.hq;
      // Off: forget where it started, so switching it on never tells of runs from before.
      if (!store.toggle(`${c.to}/${AUTOMATION}`)) { store.setMeta(`${key}from`, ''); store.setMeta(`${key}red`, ''); continue; }
      const now = store.now();
      const from = Number(store.getMeta(`${key}from`) || 0) || now;
      if (from === now) store.setMeta(`${key}from`, String(now));
      try {
        const runs = await this.api.runs(c);
        await this.checkRed(project, c, runs, from);
        this.checkMissing(project, c, runs, from, now);
        this.readOk(project);
      } catch (e) {
        this.readFailed(project, c, (e as Error).message);
      }
    }
  }

  private async checkRed(project: string, c: CiNightly, runs: NightlyRun[], from: number): Promise<void> {
    const { store, mailbox } = this.hq;
    const repo = c.repo.replace(/^[^/]+\//, '');
    const redKey = `${META}${project}.red`;
    // Oldest first, so two nights read in one sweep arrive in order.
    for (const r of [...runs].reverse()) {
      if (r.status !== 'completed' || !r.conclusion || r.createdAt < from) continue;
      // Green after a red one: one short line, so the owner knows main is fixed.
      if (r.conclusion === 'success') {
        // The red one as `<id>:<created>`: a later run, or a re-run of that same run, that passed.
        const [redId, redAt] = (store.getMeta(redKey) || ':').split(':').map(Number);
        if (!redAt || (r.id !== redId && r.createdAt <= redAt)) continue;
        store.setMeta(redKey, '');
        store.emit('ci_nightly.green', c.to, { project, run: r.id });
        mailbox.tell({ msg_id: `ci-nightly-${project}-${r.id}-green`, from: 'hq', to: c.to, priority: 'later',
          body: `\`${c.workflow}\` ב-${repo} על ${c.branch} ירוקה שוב: ${r.url}` });
        continue;
      }
      if (!RED.has(r.conclusion) || (r.conclusion === 'cancelled' && r.event !== 'schedule')) continue;
      // One message a run: a re-run keeps its run's created_at, so the newest one told is the mark.
      const told = `${META}${project}.told`;
      if (r.createdAt <= Number(store.getMeta(told) || 0)) continue;
      let steps: string[] = [];
      try { steps = await this.api.failedSteps(c.repo, r.id); } catch { /* the link is enough */ }
      store.setMeta(told, String(r.createdAt));
      store.setMeta(redKey, `${r.id}:${r.createdAt}`);
      const kind = r.event === 'schedule' ? 'הריצה הלילית' : 'ריצה ידנית';
      store.emit('ci_nightly.red', c.to, { project, run: r.id, conclusion: r.conclusion, event: r.event });
      mailbox.tell({ msg_id: `ci-nightly-${project}-${r.id}`, from: 'hq', to: c.to, priority: 'next', body: [
        `${kind} של \`${c.workflow}\` ב-${repo} על ${c.branch} אדומה (${r.conclusion}): ${r.url}`,
        `commit: ${r.sha.slice(0, 7)}`,
        ...(steps.length ? [`נכשל: ${steps.slice(0, 5).join(', ')}`] : []),
        'לתקן, או לפתוח משימה.',
      ].join('\n') });
    }
  }

  private checkMissing(project: string, c: CiNightly, runs: NightlyRun[], from: number, now: number): void {
    const { store, mailbox } = this.hq;
    const last = runs.find((r) => r.event === 'schedule')?.createdAt ?? 0;
    const since = Math.max(last, from);
    if (now - since < MISSING_AFTER_MS) return;
    const day = new Date(now).toISOString().slice(0, 10);
    const key = `${META}${project}.missing`;
    if (store.getMeta(key) === day) return;
    store.setMeta(key, day);
    store.emit('ci_nightly.missing', c.to, { project, last: last || null });
    mailbox.tell({ msg_id: `ci-nightly-${project}-missing-${day}`, from: 'hq', to: c.to, priority: 'next', body: [
      last ? `הריצה הלילית של \`${c.workflow}\` ב-${c.repo.replace(/^[^/]+\//, '')} לא התחילה כבר ${ago(now - last)}.` : `לא מצאתי אף ריצה לילית של \`${c.workflow}\` ב-${c.repo.replace(/^[^/]+\//, '')} מאז שהתחלתי לקרוא (${ago(now - from)}).`,
      'לילה שלא רץ הוא לא לילה ירוק. כדאי לבדוק שה-runner מחובר, ושה-schedule לא כובה ב-GitHub (אחרי 60 יום בלי פעילות GitHub מכבה אותו).',
    ].join('\n') });
  }

  private readOk(project: string): void { this.hq.store.setMeta(`${META}${project}.fail`, ''); }

  private readFailed(project: string, c: CiNightly, message: string): void {
    const { store, mailbox } = this.hq;
    const err = message.slice(0, 200);
    store.emit('ci_nightly.error', c.to, { project, error: err });
    const now = store.now();
    const key = `${META}${project}.fail`;
    const since = Number(store.getMeta(key) || 0) || now;
    store.setMeta(key, String(since));
    if (now - since < BLIND_AFTER_MS) return;
    const day = new Date(now).toISOString().slice(0, 10);
    if (store.getMeta(`${key}.told`) === day) return;
    store.setMeta(`${key}.told`, day);
    mailbox.tell({ msg_id: `ci-nightly-${project}-blind-${day}`, from: 'hq', to: c.to, kind: 'system', priority: 'later',
      body: `\`${AUTOMATION}\` לא מצליח לקרוא את הריצות של \`${c.workflow}\` ב-${c.repo} כבר ${ago(now - since)}: ${err}. עד שזה מתוקן לילה אדום לא יגיע אליך.` });
  }
}
