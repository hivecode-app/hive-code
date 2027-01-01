// One source for the limits of a shift, on hq's machine and on every other one. A unit that node-install.sh wrote by itself had none
// of them, and one shift there took all the memory and the swap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const REPO = join(import.meta.dirname, '..');
const SRC = join(REPO, 'packages/shift-host/systemd');
const TEMPLATE = join(SRC, 'company-shift@.service');
const lines = (text) => text.split('\n').filter((l) => l && !l.startsWith('#'));
/** The slice systemd gives them by itself, so a limit reaches a shift that is already running (lib/shift-unit.sh). */
const SLICE = { user: 'app-company\\x2dshift.slice', system: 'system-company\\x2dshift.slice' };
/** What names the machine; every other line has to be the main server's. */
const OWN = /^(Description|WorkingDirectory|ExecStart|WantedBy|Slice|MemoryHigh|Environment=(HOME|PATH|IS_SANDBOX))=/;
const shared = (text) => lines(text).filter((l) => !OWN.test(l));

/** node-install.sh <node> --update against a home that is also the node, its engine step stubbed: what it leaves there. */
function update({ own, gb = 24 }) {
  const h = mkdtempSync(join(tmpdir(), 'shift-unit-'));
  const units = own ? join(h, '.config/systemd/user') : join(h, 'etc-systemd-system');
  const log = join(h, 'systemctl.log');
  mkdirSync(join(h, 'bin'), { recursive: true });
  mkdirSync(join(h, '.local/state/agent-company'), { recursive: true });
  writeFileSync(join(h, '.local/state/agent-company/hq.config.json'), JSON.stringify({ nodes: [{ name: 'n1', ssh: 'u@n1', ownLogin: own }] }));
  // The engine's own steps are not what is checked here (engine-repo.test.mjs): a command of theirs answers, and does nothing.
  // The home in PATH of a login there is the real one's, so `bash -lc` answers a fixed one.
  writeFileSync(join(h, 'bin/ssh'), `#!/bin/bash
c="\${@: -1}"
case "$c" in
  *"/proc/meminfo"*) printf '${gb * 1024 * 1024}' ;;
  *"bash -lc"*) printf '/opt/its/own/bin:/usr/bin' ;;
  *"tar -C"*|*"bash -s"*) c="\${c//\\/etc\\/systemd\\/system/${units}}"; exec bash -c "export PATH=${h}/bin:$PATH; \${c#*; }" ;;
  *) [ -t 0 ] || true ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(h, 'bin/systemctl'), `#!/bin/bash\necho "$*" >>"${log}"\n`, { mode: 0o755 });
  const r = spawnSync('bash', [join(REPO, 'scripts/node-install.sh'), 'n1', '--update'], {
    encoding: 'utf8', env: { ...process.env, HOME: h, AGENT_COMPANY_STATE: join(h, '.local/state/agent-company'), PATH: `${join(h, 'bin')}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const read = (f) => (existsSync(join(units, f)) ? readFileSync(join(units, f), 'utf8') : null);
  return { h, out: r.stdout, log: readFileSync(log, 'utf8'), unit: read('company-shift@.service'), slice: read(SLICE[own ? 'user' : 'system']), node: read(`${SLICE[own ? 'user' : 'system']}.d/node.conf`) };
}

for (const own of [true, false]) {
  test(`a node's shift unit (${own ? 'user' : 'system'}) has every line of the main server's, the limits included`, () => {
    const n = update({ own });
    const main = readFileSync(TEMPLATE, 'utf8');
    assert.deepEqual(shared(n.unit), shared(main));
    for (const l of [`Slice=${SLICE[own ? 'user' : 'system']}`, 'MemoryHigh=8192M', 'MemorySwapMax=1G', 'OOMPolicy=continue', 'OOMScoreAdjust=500', 'Nice=5']) assert.ok(lines(n.unit).includes(l), l);
    assert.equal(n.slice, readFileSync(join(SRC, 'app-shifts.slice'), 'utf8'), 'the slice: the same file');
    assert.equal(n.node, readFileSync(join(SRC, 'app-shifts.node.conf'), 'utf8'));
    assert.match(n.log, own ? /^--user daemon-reload$/m : /^daemon-reload$/m);
    const has = (l) => assert.ok(lines(n.unit).includes(l), `${l}\n${n.unit}`);
    has('Description=agent-company shift %i (node n1)');
    has(`Environment=HOME=${n.h}`);
    has(`WorkingDirectory=${n.h}`);
    has(`ExecStart=/usr/bin/env node ${n.h}/projects/agent-company/packages/shift-host/src/cli.ts --args-file ${n.h}/.local/state/agent-company/shifts/%i/host-args.json`);
    has(own ? `Environment=PATH=${n.h}/.local/share/agent-company/bin:/opt/its/own/bin:/usr/bin` : 'Environment=PATH=/usr/local/bin:/usr/bin:/bin');
    has(own ? 'WantedBy=default.target' : 'WantedBy=multi-user.target');
    assert.equal(lines(n.unit).includes('Environment=IS_SANDBOX=1'), !own);
  });
}

test('node-install.sh and deploy.sh hold no unit of a shift of their own', () => {
  for (const f of ['scripts/node-install.sh', 'scripts/deploy.sh']) {
    assert.doesNotMatch(readFileSync(join(REPO, f), 'utf8'), /^(\[Service\]|\[Slice\]|MemoryHigh=|OOMScoreAdjust=|Slice=)/m, f);
  }
});

test("a node's ceiling is under the main server's, and on 24G holds one shift at its own ceiling with 1.5G for the others", () => {
  const pct = (f, k) => Number(new RegExp(`^${k}=(\\d+)%$`, 'm').exec(readFileSync(join(SRC, f), 'utf8'))[1]);
  assert.ok(pct('app-shifts.node.conf', 'MemoryHigh') < pct('app-shifts.slice', 'MemoryHigh'));
  assert.ok(pct('app-shifts.node.conf', 'MemoryMax') < pct('app-shifts.slice', 'MemoryMax'));
  assert.ok(pct('app-shifts.node.conf', 'MemoryHigh') / 100 * 24 >= 8 + 1.5);
});

test('on a small node a shift meets its own limit before the ceiling of all of them', () => {
  const pct = Number(/^MemoryHigh=(\d+)%$/m.exec(readFileSync(join(SRC, 'app-shifts.node.conf'), 'utf8'))[1]);
  for (const [gb, want] of [[8, 2730], [16, 5461], [24, 8192], [64, 8192]]) {
    const high = Number(/^MemoryHigh=(\d+)M$/m.exec(update({ own: true, gb }).unit)[1]);
    assert.equal(high, want, `${gb}G`);
    assert.ok(high < gb * 1024 * pct / 100, `${gb}G`);
  }
});

test('a node whose memory was not read gets no unit with a guessed limit', () => {
  const r = spawnSync('bash', ['-c', `source "${REPO}/scripts/lib/shift-unit.sh"; shift_memory_high_node ""`], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /was not read/);
});

test('a template that lost a line the node needs is refused, not written half', () => {
  const bad = join(mkdtempSync(join(tmpdir(), 'shift-unit-')), 't.service');
  writeFileSync(bad, readFileSync(TEMPLATE, 'utf8').replace(/^ExecStart=.*$/m, ''));
  const r = spawnSync('bash', ['-c', `source "${REPO}/scripts/lib/shift-unit.sh"; shift_unit_node "$1" n1 /h /e /s /bin user 8192M`, '_', bad], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not as expected/);
});
