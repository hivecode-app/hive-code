// scripts/install.sh: what can run here without installing anything. The full run (an Ubuntu 24.04 container with
// systemd, up to the QR and a green verify-prod) is manual: the PR that changes the installer says how.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactOrigin } from '../packages/hq/src/artifact-origin.ts';

const script = join(dirname(fileURLToPath(import.meta.url)), 'install.sh');

test('install.sh parses', () => {
  execFileSync('bash', ['-n', script]);
});

test('a machine that misses a requirement stops at step 1 and writes nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-test-'));
  try {
    const r = spawnSync('bash', [script, '--accept-full-access'], {
      encoding: 'utf8', env: { ...process.env, HOME: home, INSTALL_MIN_MEM_GB: '100000', XDG_CONFIG_HOME: '' },
    });
    if (process.getuid?.() === 0) { assert.equal(r.status, 1); return; }
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /זיכרון: \d+GB, צריך 100000GB/);
    assert.doesNotMatch(r.stdout, /2\/8/);
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('units set up by hand (hq-host: symlinks, or files without the mark) stop it at step 1, before any write', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-test-'));
  try {
    const units = join(home, '.config', 'systemd', 'user');
    mkdirSync(units, { recursive: true });
    writeFileSync(join(home, 'hq.service'), '[Service]\n');
    symlinkSync(join(home, 'hq.service'), join(units, 'agent-company-hq.service'));
    writeFileSync(join(units, 'company-shift@.service'), '[Service]\n');
    const r = spawnSync('bash', [script, '--accept-full-access'], {
      encoding: 'utf8', env: { ...process.env, HOME: home, INSTALL_MIN_MEM_GB: '1', XDG_CONFIG_HOME: '' },
    });
    if (process.getuid?.() === 0) return;
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /agent-company-hq\.service קיים ולא נוצר על ידי ההתקנה/);
    assert.match(r.stderr, /company-shift@\.service קיים ולא נוצר על ידי ההתקנה/);
    assert.doesNotMatch(r.stdout, /2\/8/);
    assert.deepEqual(readdirSync(home).sort(), ['.config', 'hq.service']);
    assert.deepEqual(readdirSync(join(home, '.config')), ['systemd']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('--help works without the script file (curl | bash)', () => {
  const r = spawnSync('bash', ['-s', '--', '--help'], { input: readFileSync(script), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--address funnel\|tunnel\|domain\|local/);
});

test('an unknown flag is refused before anything runs', () => {
  const r = spawnSync('bash', [script, '--nope'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});

test('the pinned downloads carry full hashes', () => {
  const src = readFileSync(script, 'utf8');
  for (const a of ['amd64', 'arm64']) {
    assert.match(src, new RegExp(`CADDY_SHA512_${a}='[0-9a-f]{128}'`));
    assert.match(src, new RegExp(`CLOUDFLARED_SHA256_${a}='[0-9a-f]{64}'`));
  }
});

test('--from-tarball is an option', () => {
  const r = spawnSync('bash', [script, '--help'], { encoding: 'utf8' });
  assert.match(r.stdout, /--from-tarball FILE/);
});

test('release.sh parses and refuses a version that is not X.Y.Z', () => {
  const release = join(dirname(script), 'release.sh');
  execFileSync('bash', ['-n', release]);
  const r = spawnSync('bash', [release, 'v0.1'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /scripts\/release\.sh <X\.Y\.Z>/);
  const next = args => spawnSync('bash', [release, ...args], { encoding: 'utf8', env: { ...process.env, FLUTTER: '/nonexistent' } }).stderr;
  assert.match(next(['1.2.3-next.abc1234']), /scripts\/release\.sh <X\.Y\.Z>/);
  assert.doesNotMatch(next(['1.2.3-next.abc1234', '--no-publish']), /scripts\/release\.sh <X\.Y\.Z>/);
});

test('dry run prints exactly the app acknowledgement in both languages and writes nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-copy-'));
  try {
    for (const language of ['en', 'he']) {
      const arb = JSON.parse(readFileSync(join(dirname(script), `../packages/app/lib/l10n/app_${language}.arb`), 'utf8'));
      const r = spawnSync('bash', [script, '--dry-run', '--language', language], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      assert.equal(r.status, 0, r.stderr);
      for (let i = 14; i <= 21; i++) if (i !== 16 && i !== 18) assert.ok(r.stdout.split('\n').includes(arb[`approvedCopy${i}`]), `copy ${language} ${i}`);
      assert.ok(r.stdout.split('\n').includes(arb.setupCommandAccess));
      assert.ok(r.stdout.split('\n').includes(arb.setupTokenAccess));
      assert.ok(r.stdout.split('\n').includes(arb.setupTermsBody));
      assert.match(r.stdout, /MIT/);
      assert.doesNotMatch(r.stdout, /telegram/i);
    }
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the units it writes hold the shifts back like the engine\'s own: hq first when memory or CPU runs out', () => {
  const systemd = join(dirname(script), '..', 'packages/shift-host/systemd');
  const text = readFileSync(script, 'utf8');
  const written = (unit) => {
    const from = text.indexOf(`write_unit ${unit} "$MARK`);
    assert.notEqual(from, -1, `${unit} is written`);
    return text.slice(from, text.indexOf('\nWantedBy=default.target"', from));
  };
  const limits = (unit) => unit.split('\n').filter((l) => /^(CPUWeight|Nice|OOMScoreAdjust|Slice|MemoryHigh|MemoryMax|MemorySwapMax|OOMPolicy)=/.test(l)).sort();
  const hq = limits(readFileSync(join(dirname(script), '..', 'deploy/agent-company-hq.service'), 'utf8'));
  const shift = limits(readFileSync(join(systemd, 'company-shift@.service'), 'utf8'));
  assert.ok(hq.length && shift.length);
  assert.deepEqual(limits(written('agent-company-hq.service')), hq);
  assert.deepEqual(limits(written('company-shift@.service')), shift);
  assert.match(text, /write_unit app-shifts\.slice "\$MARK\n\$\(cat "\$ENGINE\/packages\/shift-host\/systemd\/app-shifts\.slice"\)"/);
});

/** Runs the installer's own step 6 (the address and the Caddyfile) and the hq.config.json of step 7, in a temporary home,
 *  with stand-ins for what reaches outside: Caddy, tailscale, getcap and the DNS answer. */
function configure({ address, domain = '', dns = {} }) {
  const home = mkdtempSync(join(tmpdir(), 'install-address-'));
  try {
    const src = readFileSync(script, 'utf8');
    const between = (from, to) => {
      const a = src.indexOf(from), b = src.indexOf(to, a);
      assert.ok(a >= 0 && b > a, `${from} … ${to}`);
      return src.slice(a, b);
    };
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const fake = (path, body) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); };
    fake(join(bin, 'getcap'), 'echo cap_net_bind_service');
    fake(join(bin, 'tailscale'), `echo '{"BackendState":"Running","Self":{"DNSName":"box.tail1.ts.net."}}'`);
    fake(join(home, 'fake-caddy'), 'exit 0');
    writeFileSync(join(home, 'dns.cjs'), `const answers = ${JSON.stringify(dns)};
const answer = (type) => async (name) => {
  const a = answers[name]?.[type] ?? answers[name]?.error ?? (answers[name] ? 'ENODATA' : 'ENOTFOUND');
  if (typeof a === 'string') throw Object.assign(new Error(a), { code: a });
  return a;
};
Object.assign(require('dns').promises, { resolveSoa: answer('soa'), resolveCname: answer('cname') });`);
    const run = [
      'set -euo pipefail',
      between("MARK='", '# Versioned copy shared'),
      'step() { :; }; say() { printf "%s\\n" "$*"; }; done_() { :; }; die() { printf "%s\\n" "$@" >&2; exit 1; }',
      'record_get() { :; }; record_set() { :; }',
      between('dns_zone_top() {', '[ "$(id -u)" -ne 0 ]'),
      'arch=amd64; address="$1"; domain="$2"; company_home="$HOME/company"',
      'mkdir -p "$BIN" "$ENGINE" "$STATE"; mv "$HOME/fake-caddy" "$BIN/caddy-$CADDY_VERSION"',
      between('# ── 6. the public address', '# ── the browser'),
      between('cfg_changed="$(node - ', 'done_ "hq.config.json:'),
    ].join('\n');
    const r = spawnSync('bash', ['-c', run, 'install', address, domain], {
      encoding: 'utf8', env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: '', NODE_OPTIONS: `--require ${join(home, 'dns.cjs')}` },
    });
    if (r.status !== 0) return { status: r.status, stderr: r.stderr };
    return {
      status: 0, stdout: r.stdout,
      caddyfile: readFileSync(join(home, '.config/agent-company/Caddyfile'), 'utf8'),
      cfg: JSON.parse(readFileSync(join(home, '.local/state/agent-company/hq.config.json'), 'utf8')),
    };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

/** The documents' site: signed paths to hq, everything else refused. The same body as deploy/caddy's, which
 *  packages/hq/test/artifacts.test.ts runs in a real Caddy. */
const documentsBody = () => {
  const site = readFileSync(join(dirname(script), '../deploy/caddy/agent-company.caddy'), 'utf8');
  return site.slice(site.indexOf('art.hq.example.com {') + 'art.hq.example.com {'.length).trimEnd();
};

const cloudflare = { soa: { nsname: 'ada.ns.cloudflare.com' } }, registry = { soa: { nsname: 'ns1.ns.il' } };
const modes = [
  { name: 'funnel', args: { address: 'funnel' }, app: 'https://box.tail1.ts.net', art: 'https://box.tail1.ts.net:8443', site: 'http://:7481', local: true },
  { name: 'domain', args: { address: 'domain', domain: 'HQ.example.com' }, app: 'https://hq.example.com', art: 'https://art.hq.example.com', site: 'art.hq.example.com' },
  { name: 'domain, app.', args: { address: 'domain', domain: 'app.example.com' }, app: 'https://app.example.com', art: 'https://art.app.example.com', site: 'art.app.example.com' },
  { name: 'tunnel, inside a zone', args: { address: 'tunnel', domain: 'hq.example.com', dns: { 'hq.example.com': {} } }, app: 'https://hq.example.com', art: 'https://art-hq.example.com', site: 'http://art-hq.example.com:7480', local: true },
  { name: 'tunnel, a name not created yet', args: { address: 'tunnel', domain: 'hq.example.com', dns: { 'example.com': cloudflare } }, app: 'https://hq.example.com', art: 'https://art-hq.example.com', site: 'http://art-hq.example.com:7480', local: true },
  { name: 'tunnel, a CNAME to a zone top', args: { address: 'tunnel', domain: 'hq.example.com', dns: { 'hq.example.com': { cname: ['example.com'], ...cloudflare } } }, app: 'https://hq.example.com', art: 'https://art-hq.example.com', site: 'http://art-hq.example.com:7480', local: true },
  { name: 'tunnel, app.', args: { address: 'tunnel', domain: 'app.example.com', dns: { 'app.example.com': {} } }, app: 'https://app.example.com', art: 'https://art.example.com', site: 'http://art.example.com:7480', local: true },
  { name: 'tunnel, the top of a zone', args: { address: 'tunnel', domain: 'example.co.il', dns: { 'example.co.il': cloudflare, 'co.il': registry } }, app: 'https://example.co.il', art: 'https://art.example.co.il', site: 'http://art.example.co.il:7480', local: true },
  { name: 'local', args: { address: 'local' }, app: 'http://localhost:7480', art: 'http://art.localhost:7480', site: 'http://art.localhost:7480', local: true },
];
for (const m of modes) {
  test(`documents (${m.name}): hq signs links on ${m.art}, and Caddy answers there with signed paths only`, () => {
    const r = configure(m.args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.cfg.auth.appUrl, m.app);
    assert.equal(r.cfg.artifactOrigin, m.art);
    assert.equal(artifactOrigin(r.cfg.auth.appUrl, r.cfg.artifactOrigin), m.art);
    assert.notEqual(new URL(m.art).origin, new URL(m.app).origin);
    const sites = r.caddyfile.split(`\n${m.site} {`);
    assert.equal(sites.length, 2, r.caddyfile);
    assert.equal(sites[1].trimEnd(), `${m.local ? '\n\tbind 127.0.0.1' : ''}${documentsBody()}`);
    assert.equal(r.caddyfile.includes('auto_https off'), m.args.address !== 'domain');
  });
}

test('a tunnel on a domain that is not delegated, or whose DNS does not answer, stops rather than guess a name that may belong to someone else', () => {
  for (const dns of [{ 'co.il': registry }, { 'example.co.il': { error: 'ETIMEOUT' }, 'co.il': registry }, { 'co.il': { error: 'ESERVFAIL' } }]) {
    const r = configure({ address: 'tunnel', domain: 'example.co.il', dns });
    assert.equal(r.status, 1, JSON.stringify(dns));
    assert.match(r.stderr, /example\.co\.il/);
  }
});
