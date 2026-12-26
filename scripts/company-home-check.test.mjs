import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { companyHomeFindings, liveReaders, readerHome } from './company-home-check.mjs';

const ENGINE = '/home/u/projects/agent-company';
const HOME = '/home/u/company';
const fails = (fs) => fs.filter((f) => !f.ok).map((f) => f.line);

test('no COMPANY_HOME: the engine repo carries no company, so verify-prod fails', () => {
  const f = companyHomeFindings({ home: ENGINE, engineRoot: ENGINE, hqHome: ENGINE, readers: [{ shift: 'yoav-3', home: ENGINE }] });
  assert.equal(fails(f).length, 1);
  assert.match(fails(f)[0], /COMPANY_HOME לא מוגדר.*ואין בו חברה/);
});

test('after the split: hq and every live worker read from COMPANY_HOME, or verify-prod fails and names who does not', () => {
  const exists = () => true;
  const good = companyHomeFindings({ home: HOME, engineRoot: ENGINE, hqHome: HOME, exists,
    readers: [{ shift: 'yoav-3', home: HOME }, { shift: 'eli-2', home: HOME }] });
  assert.deepEqual(fails(good), []);
  const bad = companyHomeFindings({ home: HOME, engineRoot: ENGINE, hqHome: ENGINE, exists,
    readers: [{ shift: 'yoav-3', home: HOME }, { shift: 'eli-2', home: ENGINE }] });
  assert.equal(fails(bad).length, 2);
  assert.match(fails(bad)[0], /hq קורא את החברה מ-\/home\/u\/projects\/agent-company/);
  assert.match(fails(bad)[1], /eli-2/);
  assert.doesNotMatch(fails(bad)[1], /yoav-3/);
  const missing = companyHomeFindings({ home: HOME, engineRoot: ENGINE, hqHome: HOME, readers: [], exists: (p) => p.endsWith('org.yaml') });
  assert.match(fails(missing)[0], /חסרים: memory/);
  const inside = companyHomeFindings({ home: `${ENGINE}/company-home`, engineRoot: ENGINE, hqHome: `${ENGINE}/company-home`, readers: [], exists });
  assert.match(fails(inside)[0], /בתוך repo המנוע/);
});

test('a worker reads memory from COMPANY_HOME, else COMPANY_REPO, else its cwd (mcp-company server.ts)', () => {
  assert.equal(readerHome({ COMPANY_HOME: '/h', COMPANY_REPO: '/r' }, '/c'), '/h');
  assert.equal(readerHome({ COMPANY_REPO: '/r' }, '/c'), '/r');
  assert.equal(readerHome({}, '/c'), '/c');
  assert.equal(readerHome({}, null), null);
});

const server = `node packages${sep}mcp-company${sep}src${sep}server.ts`;
const SHIFTS = '0::/user.slice/user-1001.slice/user@1001.service/app.slice/app-shifts.slice';
const unit = (shift) => `${SHIFTS}/company-shift@${shift}.service\n`;

/** A fake /proc: pid(n, { env, cmd, ns, cgroup, ppid }) adds a process; no cgroup = its cgroup cannot be read. */
function fakeProc(t) {
  const proc = mkdtempSync(join(tmpdir(), 'proc-'));
  t.after(() => rmSync(proc, { recursive: true, force: true }));
  mkdirSync(join(proc, 'self', 'ns'), { recursive: true });
  symlinkSync('mnt:[1]', join(proc, 'self', 'ns', 'mnt'));
  const pid = (n, { env = {}, cmd = server, ns = 'mnt:[1]', cgroup, ppid }) => {
    mkdirSync(join(proc, n, 'ns'), { recursive: true });
    writeFileSync(join(proc, n, 'cmdline'), cmd.replaceAll(' ', '\0'));
    writeFileSync(join(proc, n, 'environ'), Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\0'));
    symlinkSync(ns, join(proc, n, 'ns', 'mnt'));
    symlinkSync('/somewhere', join(proc, n, 'cwd'));
    if (cgroup) writeFileSync(join(proc, n, 'cgroup'), cgroup);
    if (ppid) writeFileSync(join(proc, n, 'status'), `Name:\tx\nPPid:\t${ppid}\n`);
  };
  return { proc, pid };
}

test('liveReaders: a shift in an install test container on the same host (another mount namespace) is not counted', (t) => {
  const { proc, pid } = fakeProc(t);
  pid('10', { cgroup: unit('adi-1'), env: { COMPANY_SHIFT: 'adi-1', COMPANY_HOME: '/home/ran/company' } });
  pid('11', { cgroup: unit('manager-1'), ns: 'mnt:[2]', env: { COMPANY_SHIFT: 'manager-1', COMPANY_HOME: '/home/tester/company' } });
  pid('12', { cgroup: unit('x-1'), env: { COMPANY_SHIFT: 'x-1' }, cmd: 'node something-else.js' });
  pid('13', { cgroup: unit('x-1'), env: { PATH: '/bin' } });
  // engine.hostMcp: no server process. The claude under the host counts once, and a command it runs does not.
  pid('20', { cgroup: unit('ido-4'), cmd: `node packages${sep}shift-host${sep}src${sep}cli.ts` });
  const inHost = { COMPANY_SHIFT: 'ido-4', COMPANY_HOME: '/home/ran/company', COMPANY_MCP: 'host' };
  pid('21', { cgroup: unit('ido-4'), env: inHost, cmd: 'claude -p', ppid: 20 });
  pid('22', { cgroup: unit('ido-4'), env: { ...inHost, COMPANY_HOME: '/tmp/a-test' }, cmd: 'node a-test.js', ppid: 21 });
  assert.deepEqual(liveReaders(proc), [{ shift: 'adi-1', home: '/home/ran/company' }, { shift: 'ido-4', home: '/home/ran/company' }]);
});

test('liveReaders: the company-mcp a test starts under a made-up shift is not a live worker', (t) => {
  const { proc, pid } = fakeProc(t);
  const made = { COMPANY_SHIFT: 'rotem-1', COMPANY_HOME: '/tmp/mcp-home-NlZ6SE' };
  pid('10', { cgroup: unit('dana-2'), env: { COMPANY_SHIFT: 'dana-2', COMPANY_HOME: HOME } });
  pid('11', { cgroup: unit('dana-2'), env: made });
  pid('12', { cgroup: '0::/user.slice/user-1001.slice/user@1001.service/app.slice/company-run-lease-7.scope\n', env: made });
  pid('13', { cgroup: unit('rotem-10'), env: made });
  assert.deepEqual(liveReaders(proc), [{ shift: 'dana-2', home: HOME }]);
});

test('liveReaders: a real shift that reads from the wrong place still fails, and so does one whose unit is unknown', (t) => {
  const { proc, pid } = fakeProc(t);
  pid('10', { cgroup: unit('eli-2'), env: { COMPANY_SHIFT: 'eli-2', COMPANY_HOME: ENGINE } });
  pid('11', { env: { COMPANY_SHIFT: 'noa-1', COMPANY_HOME: ENGINE } });
  pid('12', { cgroup: '0::/\n', env: { COMPANY_SHIFT: 'gal-1', COMPANY_HOME: ENGINE } });
  const readers = liveReaders(proc);
  assert.deepEqual(readers, [{ shift: 'eli-2', home: ENGINE }, { shift: 'noa-1', home: ENGINE, unattributed: true },
    { shift: 'gal-1', home: ENGINE, unattributed: true }]);
  const [line, ...rest] = fails(companyHomeFindings({ home: HOME, engineRoot: ENGINE, hqHome: HOME, exists: () => true, readers }));
  assert.equal(rest.length, 0);
  assert.match(line, /^3 משמרות.*eli-2 \([^,)]*\), noa-1 \([^)]*לא ידוע לאיזו יחידה.*gal-1 \([^)]*לא ידוע לאיזו יחידה/);
});

test('liveReaders on the real /proc: no throw, and every reader has a shift', () => {
  for (const r of liveReaders()) assert.ok(r.shift);
});
