import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAuthority, checkRemotePower } from '../src/index.ts';

const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });

// A restart of another server by mistake: every form that reaches it over ssh.
for (const c of [
  'ssh x reboot', "ssh x 'reboot -h'", 'ssh x reboot --help', "ssh x 'halt'", "ssh x 'poweroff -f'", "ssh x 'shutdown -c; reboot'",
  "ssh x 'init 0'", "ssh x 'init 6'", "ssh x 'telinit 0'", "ssh x 'telinit 6'",
  "ssh x 'systemctl reboot'", "ssh x 'systemctl --no-wall poweroff'", "ssh x 'systemctl halt'", "ssh x 'systemctl kexec'",
  "ssh x 'uptime; reboot -h >/dev/null 2>&1; uname -r'",
  "ssh x 'reboot>/dev/null 2>&1'",
  'ssh -o ConnectTimeout=5 -i ~/.ssh/k root@$ip sudo shutdown -r now',
  'ssh -tt root@1.2.3.4 reboot', 'ssh -p22 root@1.2.3.4 reboot', 'ssh -oBatchMode=yes x reboot',
  'ssh root@1.2.3.4 -p 22 reboot', 'ssh root@y -- reboot', '/usr/bin/ssh x /sbin/reboot',
  "ssh x 'uptime && reboot'", "ssh x '(sleep 5; reboot) &'", "ssh x 'reboot'&", '( ssh x reboot )', 'uptime | ssh x reboot',
  "ssh x 'sudo -u root reboot'", "ssh x 'sudo -- reboot'", 'ssh x nice reboot', "ssh x 'command reboot'",
  "ssh x \"bash -c 'reboot'\"", "ssh x 'nohup sh -c \"sleep 2; /sbin/reboot\" >/dev/null 2>&1 &'",
  "bash -c 'ssh y \"systemctl reboot\"'", "ssh a 'ssh -i k root@y \"poweroff\"'",
  'if ssh x reboot; then echo 1; fi', 'while ! ssh x reboot; do :; done', 'for ip in a b; do ssh root@$ip reboot; done',
  'timeout -k 5 20 ssh x reboot', 'x=$(ssh y reboot)', 'ssh x "uptime; $(date); reboot"', "# it's\nssh x reboot",
  "ssh x bash <<'EOF'\nuname -r\nhalt --help\nEOF", "ssh x sudo bash -s <<'EOF'\nreboot\nEOF", 'ssh x <<EOF\nreboot\nEOF',
  'ssh x <<< reboot', "bash <<'EOF'\nssh x reboot\nEOF",
  'REBOOT_OK=1 ssh x reboot', 'REBOOT_OK=x: ssh x reboot', 'echo REBOOT_OK=a:b; ssh x reboot',
]) test(`stopped: ${c}`, () => {
  const r = checkRemotePower(bash(c));
  assert.match(r ?? '', /REBOOT_OK=<server>:<why>/);
  assert.doesNotMatch(r!, /Permission authority/);
  assert.equal(checkAuthority(bash(c)), null);
});

for (const c of [
  'REBOOT_OK=x:maintenance ssh x reboot', 'REBOOT_OK="x:planned maintenance" ssh x reboot', 'cd /tmp && REBOOT_OK=x:maintenance ssh x reboot',
  'export REBOOT_OK=x:maintenance; ssh x reboot',
  "ssh x 'shutdown -c'", 'ssh x last reboot', "ssh x 'last -x reboot | head; last reboot; uptime'", "ssh x 'journalctl -g reboot'",
  "ssh x \"journalctl --grep='reboot|shutdown'\"", "ssh x 'journalctl -b -1 | grep -i -e \"reboot\" -e \"shutdown\"'",
  "ssh x 'echo reboot'", "ssh x 'echo \"reboot history\"; last'",
  "ssh x 'man reboot | head; which reboot; ls -la /sbin/reboot'", "ssh x 'command -v reboot'", 'ssh x command -V reboot',
  "ssh x 'systemctl status systemd-reboot.service; systemctl list-units | grep shutdown'", "ssh x 'systemctl restart nginx'",
  "ssh x 'sudo -n grep reboot /var/log/syslog'", "ssh x 'init 3'", 'ssh x', 'ssh reboot uptime',
  'ssh x uptime; echo "reboot done"', 'ssh x uptime && git commit -m "ssh x reboot"', 'grep -rn "ssh x reboot" docs',
  "git commit -F- <<'EOF'\nssh x reboot -h was a mistake\nEOF", "ssh x 'cat > /etc/motd' <<'EOF'\nreboot\nEOF",
  "ssh x 'bash /opt/read.sh' <<'EOF'\nreboot\nEOF",
]) test(`passes: ${c}`, () => assert.equal(checkRemotePower(bash(c)), null));

test('the mark does not open a restart of this machine', () => {
  for (const c of ['REBOOT_OK=x:maintenance reboot', 'REBOOT_OK=x:maintenance ssh x reboot; reboot', 'REBOOT_OK=x:maintenance systemctl reboot'])
    assert.match(checkAuthority(bash(c)) ?? '', /Permission authority/, c);
});

test('`command -v` runs nothing, `command` does', () => {
  assert.equal(checkAuthority(bash('command -v reboot')), null);
  assert.match(checkAuthority(bash('command -p reboot')) ?? '', /power state/);
});
