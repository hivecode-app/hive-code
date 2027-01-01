#!/usr/bin/env node
// A lease for scripts/deploy.sh's heavy steps: its checks under `test-full` (task 2497) and the app's build under `build`
// (task 2536). `node scripts/lib/deploy-lease.mjs <class> [note]`.
// On 23/11 the deploy ran typecheck and npm test inside the shift that ran it, without a lease, at 3.4 cores, and hq's
// unreserved-watch warned it like any other run. The rule stays one: the deploy reserves like everyone, and waits its turn.
// stdout: the lease (lease-N) when hq gave one, else `none <why>` and the step runs without one. The waiting is on stderr.
//   granted       lease-N on stdout
//   queued        a line with the place in the queue and who holds, and the same lease is asked again until granted
//   no lease      hq does not answer, the deploy is not inside a shift (COMPANY_SHIFT; by hand from a terminal), or hq
//                 refused the request: a clear line, and the deploy goes on without a lease, as it did before there was one
// `--release lease-N`: gives back a lease the deploy took and will not run under (it stopped before the step). Quiet.
import { homedir } from 'node:os';
import { postJson } from '../../packages/mcp-company/src/hq-client.ts';

const [cls, note] = process.argv.slice(2);
if (!cls) { process.stderr.write('usage: deploy-lease.mjs <class> [note] | --release lease-N\n'); process.exit(2); }
const env = process.env;
const say = (msg) => { process.stderr.write(`הזמנה: ${msg}\n`); };
const without = (why) => {
  const line = `${why}. השלב רץ בלי הזמנה ובלי תקרה.`;
  say(line);
  process.stdout.write(`none ${line}\n`);
  process.exit(0);
};

const identity = env.COMPANY_IDENTITY, shift = env.COMPANY_SHIFT;
const root = env.COMPANY_STATE_DIR || `${homedir()}/.local/state/agent-company`;
const target = env.COMPANY_HQ_URL ? { url: env.COMPANY_HQ_URL } : { socketPath: `${root}/hq.sock` };
if (cls === '--release') {
  if (/^lease-\d+$/.test(note ?? '') && identity) await postJson(target, '/v1/lease', { op: 'release', identity, lease: note }, 10_000).catch(() => {});
  process.exit(0);
}
if (!identity || !shift) without('הפריסה לא רצה בתוך משמרת של החברה (אין COMPANY_IDENTITY או COMPANY_SHIFT), ולכן אין למי לתת הזמנה');
// hq answers within the wait it was given (90s), and a reserve that waits longer just asks again.
const WAIT_S = Number(env.DEPLOY_LEASE_WAIT_S) || 90;

let lease;
let asking = null; // the request hq has not answered yet
let stopping = false;
/** After a stop the answers are the handler's: it gives the lease back and exits. */
const unlessStopped = () => (stopping ? new Promise(() => {}) : null);
// Stopped while it waits: the place in the queue goes back now, not after hq's five minutes. hq makes the lease
// when it is asked, so a stop before the first answer waits for it, to know which one to give back.
for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
  process.once(sig, async () => {
    stopping = true;
    if (!lease) lease = (await asking?.catch(() => null))?.body?.lease;
    if (lease) await postJson(target, '/v1/lease', { op: 'release', identity, lease }, 10_000).catch(() => {});
    process.exit(code);
  });
}
let anew = 0;
for (;;) {
  let r;
  try {
    // A new lease is asked without waiting: its name comes back at once, and the wait is on the asks after it.
    asking = postJson(target, '/v1/lease', { op: 'reserve', identity, shift, ...(lease ? { wait: WAIT_S, lease } : { wait: 0, class: cls, note: note || null }) }, (WAIT_S + 30) * 1000);
    r = await asking;
    await unlessStopped();
  } catch (e) {
    await unlessStopped();
    without(`hq לא עונה (${e instanceof Error ? e.message : String(e)})`);
  }
  const b = r.body ?? {};
  const err = typeof b.error === 'string' ? b.error : `HTTP ${r.status}`;
  if (r.status >= 500) without(`hq ענה בשגיאה (${err})`);
  if (r.status < 200 || r.status >= 300) without(`hq סירב לבקשה (${err})`);
  if (b.status === 'granted' && b.lease) {
    say(`יש מקום: ${b.lease} (${cls}).`);
    process.stdout.write(`${b.lease}\n`);
    process.exit(0);
  }
  if (b.status === 'queued' && b.lease) {
    lease = b.lease;
    const parts = [b.position ? `מקום ${b.position} בתור` : 'בתור', b.holder ? `מחזיק: ${b.holder}` : null, typeof b.eta_min === 'number' ? `בערך ${b.eta_min} דקות` : null];
    say(`מחכה ל-${cls} (${lease}): ${parts.filter(Boolean).join(' · ')}`);
    continue;
  }
  // released before it ran (abandoned, the shift's leases swept): ask anew.
  if (b.status === 'released' && ++anew <= 3) { say(`${lease ?? 'ההזמנה'} הסתיימה לפני שרצה: מבקש מחדש.`); lease = undefined; continue; }
  without(`אין מקום ל-${cls}: ${typeof b.message === 'string' ? b.message : JSON.stringify(b)}`);
}
