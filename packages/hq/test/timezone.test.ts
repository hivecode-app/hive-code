// #121: one time zone, org.yaml `timezone`. Changing it moves the night, the home screen's morning,
// the hours hq writes and what the app is told, without a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv, ORG_YAML, until } from './helpers.ts';
import { buildRoutes } from '../src/api.ts';
import { clockOf, FALLBACK_TIME_ZONE, readTimeZone } from '../src/timezone.ts';

const org = (tz: string | null) => `${ORG_YAML}${tz ? `timezone: ${tz}\n` : ''}`;

test('changing timezone in org.yaml changes the night, the hours and /api/board', async () => {
  const env = await makeEnv({ org: org('Asia/Jerusalem') });
  try {
    const { hq, clock, cfg } = env;
    const setTz = (tz: string | null) => writeFileSync(join(cfg.companyDir, 'org.yaml'), org(tz));
    const boardTz = () => {
      const [, , h] = buildRoutes(hq).find(([m, re]) => m === 'GET' && re.test('/api/board'))!;
      const { name, offset_min } = (h({} as never) as { timezone: { name: string; offset_min: number } }).timezone;
      return { name, offset_min };
    };

    clock.t = Date.UTC(2026, 9, 20, 20, 0); // 23:00 Jerusalem (UTC+3), 03:00 Bangkok (UTC+7)
    assert.equal(hq.timeZone(), 'Asia/Jerusalem');
    assert.deepEqual(boardTz(), { name: 'Asia/Jerusalem', offset_min: 180 });
    hq.mailbox.tell({ msg_id: 'n-1', to: 'yoav', body: 'לילה עד 7' });
    await until(() => !!hq.night.current());
    assert.equal(hq.night.current()!.until_at, Date.UTC(2026, 9, 21, 4, 0), '07:00 Jerusalem');
    hq.night.end('test');

    setTz('Asia/Bangkok');
    assert.equal(hq.timeZone(), 'Asia/Bangkok', 'read live, no restart');
    assert.deepEqual(boardTz(), { name: 'Asia/Bangkok', offset_min: 420 });
    hq.mailbox.tell({ msg_id: 'n-2', to: 'yoav', body: 'לילה עד 7' });
    await until(() => !!hq.night.current());
    const night = hq.night.current()!;
    assert.equal(night.until_at, Date.UTC(2026, 9, 21, 0, 0), '07:00 Bangkok');
    clock.t = Date.UTC(2026, 9, 21, 0, 0);
    // The morning summary writes Bangkok hours: started 03:00, ended 07:00.
    assert.match(hq.night.end('test')!.text, /לילה 03:00 עד 07:00/);
  } finally { await env.cleanup(); }
});

test('org.yaml without a valid timezone: UTC, never the machine zone', async () => {
  const env = await makeEnv({ org: org('Mars/Olympus') });
  try {
    assert.equal(readTimeZone(env.cfg.companyDir), FALLBACK_TIME_ZONE);
    writeFileSync(join(env.cfg.companyDir, 'org.yaml'), org(null));
    assert.equal(env.hq.timeZone(), 'UTC');
    assert.deepEqual(env.hq.clock(), { name: 'UTC', offset_min: 0, offsets: [{ from: Date.UTC(new Date(env.hq.store.now()).getUTCFullYear() - 3, 0, 1), offset_min: 0 }] });
  } finally { await env.cleanup(); }
});

test('the app gets the offsets around now: a January time and an April time in Jerusalem each have their own', () => {
  // 24/11/2026: winter in Israel (+2). The app gets that, and every change three years each way.
  const now = Date.UTC(2026, 10, 24, 9, 0);
  const c = clockOf('Asia/Jerusalem', now);
  assert.equal(c.offset_min, 120);
  const at = (ts: number) => [...c.offsets].reverse().find((o) => o.from <= ts)!.offset_min;
  assert.equal(at(Date.UTC(2027, 0, 15, 12)), 120, 'January: winter');
  assert.equal(at(Date.UTC(2027, 3, 15, 12)), 180, 'April: summer');
  assert.equal(at(Date.UTC(2026, 6, 1)), 180, 'last July, before the change of 25/10');
  // The changes themselves, to the second: Friday 26/03/2027 02:00 (+2) and Sunday 31/10/2027 02:00 (+3) back to 01:00.
  assert.ok(c.offsets.some((o) => o.from === Date.UTC(2027, 2, 26, 0, 0) && o.offset_min === 180));
  assert.ok(c.offsets.some((o) => o.from === Date.UTC(2027, 9, 30, 23, 0) && o.offset_min === 120));
  assert.equal(c.offsets[0]!.from, Date.UTC(2023, 0, 1), 'from 1 January, three years back');
  assert.ok(c.offsets.at(-1)!.from < Date.UTC(2030, 0, 1), 'to three years ahead');
  // A zone with no daylight saving: one stretch.
  assert.deepEqual(clockOf('Asia/Bangkok', now).offsets, [{ from: Date.UTC(2023, 0, 1), offset_min: 420 }]);
});
