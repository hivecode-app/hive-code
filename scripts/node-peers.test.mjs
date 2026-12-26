// scripts/node-peers.sh: ssh between every two machines of shifts, as the user of the shifts there. The machines are
// directories (<root>/<address>/<user> is a home), and `ssh` and `id` on the PATH are fakes that go by the real files:
// ~/.ssh/config of the machine it runs on, its key against authorized_keys of the target, and known_hosts.
import './lib/deploy-test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const SCRIPT = join(import.meta.dirname, 'node-peers.sh');
const MAIN = '127.0.0.1';
const NODES = { n2: '127.0.0.2', n3: '127.0.0.3', laptop: '127.0.0.4' };
const SHIFTS = 'dev'; // the user of the shifts, on every machine

const FAKE_ID = `#!/usr/bin/env bash
echo "\${FAKE_USER:-${SHIFTS}}"`;
const FAKE_HOSTNAME = '#!/usr/bin/env bash\necho hub';
// AT: the address this process is on. Off machines and routes that are not there: files in $ROOT/off, $ROOT/noroute.
const FAKE_SSH = `#!/usr/bin/env bash
key="" ask=1 g=""
while [[ "$1" == -* ]]; do
  case "$1" in
    -G) g=1; shift ;; -n) exec </dev/null; shift ;; -i) key="$2"; shift 2 ;;
    -o) [[ "$2" != StrictHostKeyChecking=accept-new ]] || ask=""; shift 2 ;;
  esac
done
to="$1" cmd="$2" user="" host="" jump=""
if [[ "$to" == *@* ]]; then user="\${to%%@*}"; host="\${to#*@}"
else
  # The first block of the name, like ssh.
  while read -r k v; do
    case "$k" in HostName) host="\${host:-$v}" ;; User) user="\${user:-$v}" ;; IdentityFile) key="\${key:-\${v/#\\~/$HOME}}" ;; ProxyJump) jump="$v" ;; esac
  done < <(awk -v t="$to" '$1=="Host"{on=($2==t)} on' "$HOME/.ssh/config" 2>/dev/null)
  [[ -n "$host" ]] || { echo "ssh: Could not resolve hostname $to" >&2; exit 255; }
fi
port=22; [[ "$host" == ${MAIN} ]] || port="$(cat "$ROOT/$host/port")"
[[ -z "$g" ]] || { echo "hostname $host"; echo "port $port"; exit 0; }
[[ ! -e "$ROOT/off/$host" ]] || { echo "ssh: connect to host $host: Connection timed out" >&2; exit 255; }
[[ -z "$jump" ]] || [[ "$(ssh "$jump" 'id -un')" == ${SHIFTS} ]] || exit 255
[[ -n "$jump" || ! -e "$ROOT/noroute/$AT-$host" ]] || { echo "ssh: connect to host $host: No route to host" >&2; exit 255; }
h="$host"; [[ "$port" == 22 ]] || h="[$host]:$port"
[[ -z "$ask" || "$host" == ${MAIN} ]] || ssh-keygen -F "$h" -f "$HOME/.ssh/known_hosts" >/dev/null 2>&1 || { echo "Host key verification failed." >&2; exit 255; }
home="$ROOT/$host/$user"
grep -qF -- "$(cut -d' ' -f2 "$key.pub")" "$home/.ssh/authorized_keys" 2>/dev/null || { echo "$user@$host: Permission denied (publickey)." >&2; exit 255; }
echo "$AT $user@$host" >> "$ROOT/calls"
AT="$host" HOME="$home" FAKE_USER="$user" exec bash -c "$cmd"`;

/** The main machine with a key to each node, and nothing between the nodes. The laptop: no route to it but from the main one. */
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'node-peers-'));
  const server = createServer(() => {}).listen(0, '0.0.0.0');
  await new Promise((r) => server.once('listening', r));
  const closed = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => closed.once('listening', r));
  const noPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });

  const bin = join(root, 'bin');
  for (const d of [bin, join(root, 'off'), join(root, 'noroute')]) mkdirSync(d);
  for (const [f, s] of [['ssh', FAKE_SSH], ['id', FAKE_ID], ['hostname', FAKE_HOSTNAME]]) { writeFileSync(join(bin, f), s); chmodSync(join(bin, f), 0o755); }
  const home = (addr, user = SHIFTS) => join(root, addr, user);
  const ssh = (addr, f, user) => join(home(addr, user), '.ssh', f);
  mkdirSync(join(home(MAIN), '.ssh'), { recursive: true });
  for (const [n, addr] of Object.entries(NODES)) {
    for (const u of [SHIFTS, 'root']) mkdirSync(join(home(addr, u), '.ssh'), { recursive: true });
    const port = n === 'laptop' ? noPort : server.address().port;
    writeFileSync(join(root, addr, 'port'), `${port}\n`);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', ssh(MAIN, `${n}_ed25519`)]);
    const pub = readFileSync(ssh(MAIN, `${n}_ed25519.pub`), 'utf8');
    writeFileSync(ssh(addr, 'authorized_keys'), pub.trim()); // no newline at the end: the next key must not be glued to it
    appendFileSync(ssh(MAIN, 'known_hosts'), `[${addr}]:${port} ${pub.split(' ').slice(0, 2).join(' ')}\n`);
  }
  for (const a of [NODES.n2, NODES.n3]) writeFileSync(join(root, 'noroute', `${a}-${NODES.laptop}`), '');
  const config = {
    nodeKeys: { main: { address: MAIN } },
    nodes: Object.entries(NODES).map(([name, addr]) => ({ name, ssh: `${SHIFTS}@${addr}`, identityFile: `~/.ssh/${name}_ed25519` })),
  };
  const state = join(root, 'state');
  mkdirSync(state);
  const setConfig = (c) => writeFileSync(join(state, 'hq.config.json'), JSON.stringify(c));
  setConfig(config);
  const env = (addr) => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, ROOT: root, AT: addr, HOME: home(addr), AGENT_COMPANY_STATE: state });
  const run = (...args) => {
    const r = spawnSync('bash', [SCRIPT, ...args], { env: env(MAIN), encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const start = () => new Promise((done) => spawn('bash', [SCRIPT], { env: env(MAIN), stdio: 'ignore' }).on('close', done));
  /** Who a worker on `from` is after `ssh <to>`. */
  const who = (from, to) => {
    const r = spawnSync('bash', ['-c', `ssh -n -o BatchMode=yes ${to} 'id -un'`], { env: env(NODES[from]), encoding: 'utf8' });
    return (r.stdout + r.stderr).trim();
  };
  const off = (n, is) => (is ? writeFileSync(join(root, 'off', NODES[n]), '') : rmSync(join(root, 'off', NODES[n])));
  return { root, ssh, config, setConfig, run, start, who, off };
}

test('every node reaches every other one and the main machine by name, as the user of the shifts; again changes nothing', async (t) => {
  const f = await fixture(t);
  assert.match(f.who('n3', 'n2'), /Could not resolve/);
  const r = f.run();
  assert.equal(r.code, 0, r.out);
  for (const from of ['n2', 'n3', 'laptop']) {
    for (const to of ['n2', 'n3', 'laptop', 'hub']) if (from !== to) assert.equal(f.who(from, to), SHIFTS, `${from}→${to}\n${r.out}`);
  }
  // The laptop has no route from the nodes: through the main machine. The others are direct.
  assert.match(readFileSync(f.ssh(NODES.n2, 'config'), 'utf8'), /Host laptop\n(  .*\n)*  ProxyJump hub\n/);
  assert.doesNotMatch(readFileSync(f.ssh(NODES.laptop, 'config'), 'utf8'), /ProxyJump/);
  // A key of its own per machine and target, and the main machine's key is still a line of its own.
  const keys = readFileSync(f.ssh(NODES.n2, 'authorized_keys'), 'utf8').trim().split('\n');
  assert.equal(keys.length, 3);
  assert.deepEqual(keys.slice(1).map((l) => l.split(' ')[2]).sort(), ['node-laptop-n2_ed25519', 'node-n3-n2_ed25519']);
  assert.ok(!existsSync(f.ssh(NODES.n2, 'authorized_keys', 'root')), 'nothing of root');
  assert.doesNotMatch(readFileSync(join(f.root, 'calls'), 'utf8'), /root@/);

  const files = () => Object.values(NODES).flatMap((a) => ['config', 'authorized_keys', 'known_hosts'].map((x) => readFileSync(f.ssh(a, x), 'utf8')));
  const before = files();
  assert.equal(f.run().code, 0);
  assert.deepEqual(files(), before);
});

test('a node whose key opens only root there is let in as the user of the shifts, with the same key', async (t) => {
  const f = await fixture(t);
  // Task 3704, as it was: n3 has a key named for n2, and n2 knows it as root's.
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'old', '-f', f.ssh(NODES.n3, 'n2_ed25519')]);
  const pub = readFileSync(f.ssh(NODES.n3, 'n2_ed25519.pub'), 'utf8');
  writeFileSync(f.ssh(NODES.n2, 'authorized_keys', 'root'), pub);
  writeFileSync(f.ssh(NODES.n3, 'config'), `Host ${NODES.n2}\n  User root\n  IdentityFile ~/.ssh/n2_ed25519`);
  const r = f.run('n3');
  assert.equal(r.code, 0, r.out);
  assert.equal(f.who('n3', 'n2'), SHIFTS);
  assert.ok(readFileSync(f.ssh(NODES.n2, 'authorized_keys'), 'utf8').includes(pub.trim()));
  assert.match(readFileSync(f.ssh(NODES.n3, 'config'), 'utf8'), /^Host 127\.0\.0\.2\n  User root\n  IdentityFile ~\/\.ssh\/n2_ed25519\n# node-peers /, 'what was there stays');
  // Only the links of n3, both ways.
  assert.equal(f.who('n2', 'n3'), SHIFTS);
  assert.match(f.who('n2', 'laptop'), /Could not resolve/);
});

test('a node that is off is said and skipped, and the next run links it; a name of someone else there is said, not replaced', async (t) => {
  const f = await fixture(t);
  f.off('laptop', true);
  let r = f.run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /laptop לא עונה עכשיו/);
  assert.equal(f.who('n3', 'n2'), SHIFTS);
  f.off('laptop', false);
  r = f.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(f.who('n3', 'laptop'), SHIFTS);

  const theirs = `Host n2\n  HostName ${NODES.n2}\n  User root\n  IdentityFile ~/.ssh/other\n`;
  writeFileSync(f.ssh(NODES.n3, 'config'), theirs);
  r = f.run();
  assert.equal(r.code, 1);
  assert.match(r.out, /`ssh n2` מ-n3 לא עובד אחרי ההוספה/);
  assert.ok(readFileSync(f.ssh(NODES.n3, 'config'), 'utf8').startsWith(theirs));
});

test('no nodeKeys.main: the nodes are still linked, and the missing part is said; an unknown node is an error', async (t) => {
  const f = await fixture(t);
  f.setConfig({ nodes: f.config.nodes.slice(0, 2) });
  const r = f.run();
  assert.equal(r.code, 1);
  assert.match(r.out, /אין nodeKeys\.main/);
  assert.equal(f.who('n3', 'n2'), SHIFTS);
  assert.match(f.run('mars').out, /no node mars/);
});

test('one node that is reached only through the main machine: the others get their link to the main machine too', async (t) => {
  const f = await fixture(t);
  const r = f.run('laptop');
  assert.equal(r.code, 0, r.out);
  for (const n of ['n2', 'n3']) assert.equal(f.who(n, 'laptop'), SHIFTS, r.out);
});

test('a block of ours is replaced whole; one whose end line is gone stays, and so does what comes after it', async (t) => {
  const f = await fixture(t);
  assert.equal(f.run().code, 0);
  const file = f.ssh(NODES.n3, 'config');
  const mine = 'Host mine\n  HostName mine.invalid\n';
  const good = readFileSync(file, 'utf8');
  const old = good.replace(/(Host n2\n(?:  .*\n)*?  User ).*/, '$1gone');
  assert.notEqual(old, good);
  writeFileSync(file, mine + old + mine);
  let r = f.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(f.who('n3', 'n2'), SHIFTS);
  let now = readFileSync(file, 'utf8');
  assert.equal(now.split('# node-peers n2\n').length, 2);
  assert.equal(now.split(mine).length, 3);

  writeFileSync(file, old.replace('# end node-peers n2\n', '') + mine);
  for (let i = 0; i < 2; i++) r = f.run();
  assert.equal(r.code, 1, 'the old block wins, and that is said');
  assert.match(r.out, /`ssh n2` מ-n3 לא עובד אחרי ההוספה/);
  now = readFileSync(file, 'utf8');
  assert.ok(now.includes(mine));
  assert.equal(now.split('# node-peers n2\n').length, 3, 'the broken one and one of ours, not another at every run');
});

test('two runs at once: what was in ~/.ssh/config stays, and every link works', async (t) => {
  const f = await fixture(t);
  const mine = 'Host mine\n  HostName mine.invalid\n';
  for (const a of Object.values(NODES)) writeFileSync(f.ssh(a, 'config'), mine);
  assert.deepEqual(await Promise.all([f.start(), f.start(), f.start()]), [0, 0, 0]);
  for (const [n, a] of Object.entries(NODES)) {
    const now = readFileSync(f.ssh(a, 'config'), 'utf8');
    assert.ok(now.startsWith(mine), `${n}: ${now}`);
    assert.equal(now.match(/^# node-peers /gm).length, 3, now);
    assert.deepEqual(readdirSync(join(f.ssh(a, 'config'), '..')).filter((x) => x.startsWith('config')), ['config']);
  }
  assert.equal(f.who('n3', 'n2'), SHIFTS);
});
