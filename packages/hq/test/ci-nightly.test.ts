// task-1813: a red nightly run (or a night that did not run) of a charter's `ci_nightly` → one message to `to`, no GitHub issue.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv as make } from './helpers.ts';
import { MISSING_AFTER_MS, BLIND_AFTER_MS, type NightlyApi, type NightlyRun } from '../src/ci-nightly.ts';
import { ciNightly } from '../src/workspace.ts';

const envs: Awaited<ReturnType<typeof make>>[] = [];
const makeEnv = async (...a: Parameters<typeof make>) => { const e = await make(...a); envs.push(e); return e; };
after(async () => { for (const e of envs) await e.cleanup(); });

const ORG = (on: boolean) => `
version: 1
owner: ran
owner_name: רן
owner_gender: male
manager: yoav
monitoring_lead: rotem
timezone: Asia/Jerusalem
teams:
  - {id: management, kind: permanent, symbol: account_tree, lead: yoav, members: []}
  - {id: apps, kind: project, symbol: apps, lead: gil, members: []}
projects:
  - {id: apps, team: apps}
identities:
  - id: yoav
    name: יואב
    title: מנהל החברה
    symbol: explore
    team: management
    reports_to: ran
    lifecycle: always-on
    resident: true
  - id: gil
    name: גיל
    title: ראש צוות
    symbol: apps
    team: apps
    reports_to: yoav
    lifecycle: always-on
    automations:
      - {id: ci-nightly, what: לילה אדום, enabled: ${on}}
`;
const CHARTER = `---
project: apps
repo: acme/apps
checkouts:
  - {name: apps, path: /tmp/none, default_branch: main}
ci_nightly:
  workflow: ci.yml
  to: gil
---
`;
const MIN = 60_000;
const HOUR = 60 * MIN;

interface State { runs: NightlyRun[]; fail?: boolean; calls: number }
const fake = (st: State): NightlyApi => ({
  async runs(c) { st.calls++; if (st.fail) throw new Error('HTTP 502'); assert.deepEqual(c, { repo: 'acme/apps', workflow: 'ci.yml', branch: 'main', to: 'gil' }); return [...st.runs].sort((a, b) => b.createdAt - a.createdAt); },
  async failedSteps() { return ['check_all › tool/check_all.sh']; },
});
const run = (id: number, at: number, conclusion: string | null, event = 'schedule'): NightlyRun =>
  ({ id, event, status: conclusion ? 'completed' : 'in_progress', conclusion, sha: `abcdef${id}0000`, createdAt: at, url: `https://github.com/acme/apps/actions/runs/${id}` });
const toGil = (hq: any) => hq.mailbox.list('gil').filter((m: any) => m.to_identity === 'gil' && m.from_identity === 'hq');

test('ciNightly: רק שלם נספר; ה-repo וה-branch מהאמנה', () => {
  assert.deepEqual(ciNightly({ workflow: 'ci.yml', to: 'gil' }, 'acme/apps', 'main'), { repo: 'acme/apps', workflow: 'ci.yml', branch: 'main', to: 'gil' });
  assert.equal(ciNightly({ workflow: 'ci.yml' }, 'acme/apps', 'main'), null);
  assert.equal(ciNightly({ to: 'gil' }, 'acme/apps', 'main'), null);
  assert.equal(ciNightly(undefined, 'acme/apps', 'main'), null);
});

test('לילה אדום: הודעה אחת לגיל עם קישור והצעד שנכשל; ירוק ומה שלפני ההדלקה לא', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(true), projects: { apps: CHARTER } });
  const t0 = clock.t;
  const st: State = { runs: [run(1, t0 - 30 * HOUR, 'failure'), run(2, t0 - 6 * HOUR, 'success')], calls: 0 };
  hq.ciNightly.api = fake(st);
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 0, 'אדום מלפני ההדלקה אינו חדשות');
  clock.t += 20 * HOUR;
  st.runs.push(run(3, clock.t - HOUR, null));
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 0, 'ריצה שעוד רצה');
  st.runs[2] = run(3, clock.t - HOUR, 'failure');
  await hq.ciNightly.sweep();
  await hq.ciNightly.sweep();
  const msgs = toGil(hq);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].body, /^הריצה הלילית של `ci.yml` ב-apps על main אדומה \(failure\): https:\/\/github.com\/acme\/apps\/actions\/runs\/3/);
  assert.match(msgs[0].body, /commit: abcdef3/);
  assert.match(msgs[0].body, /נכשל: check_all › tool\/check_all.sh/);
  // A manual run cancelled (by hand, or by GitHub's concurrency) is not red; a nightly one cut by its timeout is.
  clock.t += 30 * MIN;
  st.runs.push(run(7, clock.t, 'cancelled', 'workflow_dispatch'));
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 1);
  clock.t += 30 * MIN;
  st.runs.push(run(4, clock.t, 'timed_out', 'workflow_dispatch'));
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 2);
  assert.ok(toGil(hq).some((m: any) => /^ריצה ידנית של `ci.yml`.*\(timed_out\)/.test(m.body)));
  // A re-run of the same run (same id, run_attempt 2) that fails again: the same night, not told again.
  st.runs[4] = run(4, clock.t, 'failure', 'workflow_dispatch');
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 2);
  // Green after red: one short line at priority later, once. Here the re-run of the same red run passed.
  clock.t += HOUR;
  st.runs[4] = run(4, st.runs[4]!.createdAt, 'success', 'workflow_dispatch');
  await hq.ciNightly.sweep();
  await hq.ciNightly.sweep();
  const green = toGil(hq).filter((m: any) => /ירוקה שוב/.test(m.body));
  assert.equal(green.length, 1);
  assert.equal(green[0].priority, 'later');
  assert.match(green[0].body, /^`ci.yml` ב-apps על main ירוקה שוב: https:\/\/github.com\/acme\/apps\/actions\/runs\/4/);
  assert.equal(toGil(hq).length, 3);
  // Green after green: nothing.
  clock.t += HOUR;
  st.runs.push(run(6, clock.t, 'success'));
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 3);
});

test('כבוי: לא קורא ולא שולח; הדלקה מחדש לא מספרת על מה שהיה לפניה', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(false), projects: { apps: CHARTER } });
  const st: State = { runs: [], calls: 0 };
  hq.ciNightly.api = fake(st);
  st.runs.push(run(1, clock.t, 'failure'));
  await hq.ciNightly.sweep();
  assert.equal(st.calls, 0);
  clock.t += HOUR;
  hq.store.setToggle('gil/ci-nightly', true);
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 0);
});

test('כיבוי שוכח גם את האדום: אחרי הדלקה מחדש, ירוק לא מדווח על אדום מלפני הכיבוי', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(true), projects: { apps: CHARTER } });
  const st: State = { runs: [], calls: 0 };
  hq.ciNightly.api = fake(st);
  await hq.ciNightly.sweep();
  clock.t += HOUR;
  st.runs.push(run(1, clock.t, 'failure'));
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 1);
  hq.store.setToggle('gil/ci-nightly', false);
  await hq.ciNightly.sweep();
  clock.t += HOUR;
  hq.store.setToggle('gil/ci-nightly', true);
  await hq.ciNightly.sweep();
  clock.t += HOUR;
  st.runs.push(run(2, clock.t, 'success'));
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 1);
});

test('לילה שלא רץ: הודעה אחת ביום אחרי 26 שעות בלי ריצה מתוזמנת', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(true), projects: { apps: CHARTER } });
  const st: State = { runs: [run(1, clock.t - 2 * HOUR, 'success')], calls: 0 };
  hq.ciNightly.api = fake(st);
  await hq.ciNightly.sweep();
  clock.t += MISSING_AFTER_MS - HOUR;
  await hq.ciNightly.sweep();
  assert.equal(toGil(hq).length, 0, 'נמדד מההדלקה, לא מהריצה שלפניה');
  clock.t += 2 * HOUR;
  await hq.ciNightly.sweep();
  clock.t += 15 * MIN;
  await hq.ciNightly.sweep();
  const msgs = toGil(hq);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].body, /^הריצה הלילית של `ci.yml` ב-apps לא התחילה כבר 29 שעות/);
});

test('קריאה שנכשלת: אירוע כל פעם, הודעת מערכת אחת אחרי שעה', async () => {
  const { hq, clock } = await makeEnv({ org: ORG(true), projects: { apps: CHARTER } });
  const st: State = { runs: [], calls: 0, fail: true };
  hq.ciNightly.api = fake(st);
  for (let t = 0; t <= BLIND_AFTER_MS + 15 * MIN; t += 15 * MIN) { await hq.ciNightly.sweep(); clock.t += 15 * MIN; }
  const msgs = toGil(hq);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].kind, 'system');
  assert.match(msgs[0].body, /HTTP 502/);
  assert.ok(hq.store.db.prepare(`SELECT 1 FROM events WHERE type = 'ci_nightly.error'`).get());
});
