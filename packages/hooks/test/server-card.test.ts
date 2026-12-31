import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serversDirOf } from '@company/shared';
import { cardText, localScripts } from '../src/index.ts';

const SERVERS = `
clusters:
  shop: {owner: ron, map: https://example.com/map}
servers:
  - {name: box-1, ip: 192.0.2.1, cluster: shop, role: the web server}
  - {name: box-2, ip: 192.0.2.2, cluster: shop, notes: [{text: לא לאתחל, until: 2099-01-01, by: dana}, {text: פג, until: 2020-01-01}]}
  - {name: box-3, ip: 192.0.2.3, cluster: shop}
  - {name: box-4, ip: 192.0.2.4, cluster: shop}
`;
const FAULTS = `
actions: {move: [העבר, העביר]}
faults:
  - {id: a, date: 2026-12-04, what: "ניסינו ב-04/12", rule: לא מעבירים, enforced: "no", servers: [box-1], components: [web-1], actions: [move], link: "https://example.com/1"}
  - {id: b, date: 2026-11-04, what: דיסק מלא, enforced: alert, servers: [box-1]}
  - {id: c, date: 2026-12-01, what: פודים בלי שרת, enforced: "no", cluster: shop, actions: [cordon]}
`;

function company(): { home: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), 'card-'));
  const home = join(root, 'home');
  mkdirSync(serversDirOf(home), { recursive: true });
  writeFileSync(join(serversDirOf(home), 'servers.yaml'), SERVERS);
  writeFileSync(join(serversDirOf(home), 'faults.yaml'), FAULTS);
  return { home, state: join(root, 'state') };
}
const CLI = new URL('../src/cli.ts', import.meta.url).pathname;
function hook(c: { home: string; state: string }, payload: object, event = 'PreToolUse', shift = 'eli-1'): Promise<{ code: number | null; out: string; card: string | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'hook', event], { env: { PATH: process.env.PATH ?? '', HOME: join(c.state, 'h'), COMPANY_STATE_DIR: c.state, COMPANY_HOME: c.home, COMPANY_SHIFT: shift, COMPANY_IDENTITY: 'eli' }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, card: out ? (JSON.parse(out) as { hookSpecificOutput: { additionalContext?: string } }).hookSpecificOutput.additionalContext ?? null : null }));
    child.stdin.end(JSON.stringify(payload));
  });
}
const bash = (command: string, o: object = {}) => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/tmp', ...o });
const tell = (body: string) => ({ tool_name: 'mcp__company__tell', tool_input: { to: 'dana', body }, cwd: '/tmp' });

test('which calls have a text to look up', () => {
  const b = (c: string) => cardText(bash(c));
  assert.equal(b('ls box-1'), null);
  assert.equal(b('git commit -m "box-1"'), null);
  assert.ok(b('ssh root@box-1 uptime')!.includes('box-1'));
  assert.ok(!b('ssh root@box-1 "kubectl get pods"')!.includes('box-1'), 'the way to the cluster');
  assert.ok(!b('ssh -i k box-1 kubectl get pods')!.includes('box-1'));
  assert.ok(b('ssh box-1 kubectl drain box-2')!.includes('box-2'));
  assert.ok(b('ssh box-1 kubectl drain box-1')!.includes('box-1'), 'the way there and the target');
  // Decided for each ssh by itself: the host stays when anything but kubectl runs on it.
  assert.ok(b('ssh root@box-1 reboot; kubectl get nodes')!.includes('box-1'));
  assert.ok(b('ssh root@box-1 "systemctl restart k3s && kubectl get nodes"')!.includes('box-1'));
  const two = b('ssh box-1 reboot && ssh root@box-2 kubectl get nodes')!;
  assert.ok(two.includes('box-1') && !two.includes('box-2'));
  assert.ok(!b('ssh root@box-1 "KUBECONFIG=/x sudo k3s kubectl get pods | grep web | head -3"')!.includes('box-1'));
  assert.ok(!b("ssh box-1 'bash -s' <<'E'\nkubectl get pods\nE")!.includes('box-1'));
  assert.ok(b("ssh box-1 'bash -s' <<'E'\nkubectl get pods\nreboot\nE")!.includes('box-1'));
  assert.ok(!b('X=$(ssh root@box-1 "kubectl get pods")')!.includes('box-1'));
  assert.ok(b('X=$(ssh root@box-1 "uptime"); kubectl get pods')!.includes('box-1'));
  assert.ok(!b("ssh box-1 'for p in a b; do kubectl logs $p; done'")!.includes('box-1'));
  assert.match(cardText({ tool_name: 'mcp__company__request_access', tool_input: { argv: ['kubectl', 'delete', 'pod', 'web-1'] } })!, /delete pod web-1/);
  assert.equal(b("cat > a.md <<'E'\nssh box-1 kubectl\nE\necho done"), null, 'a document, not a command');
  assert.ok(b("ssh box-2 bash -s <<'E'\nsystemctl restart k3s # box-1\nE")!.includes('box-1'), 'a heredoc that runs');
  assert.equal(cardText({ tool_name: 'mcp__company__tell', tool_input: { to: 'box-1', body: 'שלום' } }), 'שלום');
  assert.equal(cardText({ tool_name: 'mcp__company__request_go', tool_input: { what: 'box-1' } }), null, 'hq answers that one');
  assert.equal(cardText({ tool_name: 'Write', tool_input: { content: 'box-1' } }), null);
});

test('a local script the command runs is read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'card-s-'));
  writeFileSync(join(dir, 'move.sh'), '#!/bin/bash\n# 01/01: box-9 was moved\nkubectl cordon box-1\n');
  writeFileSync(join(dir, 'plain.sh'), 'echo box-1\n');
  assert.deepEqual(localScripts('cd /a && ./x.sh y | bash z.sh; ssh h bash -s < q.sh', '/w'), ['/a/x.sh', '/a/z.sh', '/a/q.sh']);
  assert.deepEqual(localScripts('cat ./x.sh', '/w'), []);
  const t = cardText({ ...bash('bash move.sh box-2'), cwd: dir })!;
  assert.match(t, /cordon box-1/);
  assert.match(t, /box-2/, 'what it is given to work on');
  assert.ok(!t.includes('box-9'));
  assert.equal(cardText({ ...bash('bash plain.sh'), cwd: dir }), null);
  assert.equal(cardText({ ...bash('bash missing.sh'), cwd: dir }), null);
});

test('once per server in a shift; again after a compaction, when a row changed, and for a subagent', async () => {
  const c = company();
  const first = await hook(c, bash('ssh box-1 uptime'));
  assert.match(first.card!, /box-1: the web server · cluster shop · owner ron · map https:\/\/example\.com\/map/);
  assert.match(first.card!, /04\/12\/2026 \[box-1\]: ניסינו ב-04\/12 \| Rule since: לא מעבירים \(not enforced, up to you\) \| https/);
  assert.match(first.card!, /דיסק מלא/);
  assert.ok(!first.card!.includes('פודים'), 'a fault of the whole cluster needs its action');
  assert.ok(first.card!.split('\n').length <= 10);
  assert.ok(!first.out.includes('permissionDecision'), 'never a verdict');
  assert.equal((await hook(c, bash('ssh box-1 uptime'))).out, '');
  assert.match((await hook(c, bash('kubectl cordon box-1'))).card!, /פודים בלי שרת/, 'a fault not shown yet');
  assert.ok((await hook(c, bash('ssh box-1 uptime', { agent_id: 'sub-1' }))).card, 'a subagent has its own conversation');
  assert.ok((await hook(c, bash('ssh box-1 uptime'), 'PreToolUse', 'eli-2')).card, 'another shift');
  await hook(c, { hook_event_name: 'PostCompact', compact_summary: 'x', agent_id: 'sub-1' }, 'PostCompact');
  assert.ok((await hook(c, bash('ssh box-1 uptime', { agent_id: 'sub-1' }))).card, 'a subagent lost its cards to its own compaction');
  assert.equal((await hook(c, bash('ssh box-1 uptime'))).out, '', 'the worker did not');
  await hook(c, { hook_event_name: 'PostCompact', compact_summary: 'x' }, 'PostCompact');
  assert.ok((await hook(c, bash('ssh box-1 uptime'))).card);
  writeFileSync(join(serversDirOf(c.home), 'faults.yaml'), FAULTS.replace('דיסק מלא', 'דיסק מלא לגמרי'));
  const again = await hook(c, bash('ssh box-1 uptime'));
  assert.match(again.card!, /דיסק מלא לגמרי/);
  assert.ok(!again.card!.includes('ניסינו'), 'only what changed');
  const spool = join(c.state, 'shifts', 'eli-1', 'spool');
  const events = readdirSync(spool).flatMap((f) => readFileSync(join(spool, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; payload: { servers?: string[]; faults?: string[] } })).filter((e) => e.event === 'PreToolUse.server-card');
  assert.deepEqual(events[0]!.payload, { tool: 'Bash', servers: ['box-1'], faults: ['a', 'b'], notes: 0 });
});

test('a message that names a server gets the card, and a list of servers gets only what fits it', async () => {
  const c = company();
  const card = (await hook(c, tell('להעביר את web-1 מ-box-2'))).card!;
  assert.match(card, /note until 01\/01\/2099 \(dana\): לא לאתחל/);
  assert.ok(!card.includes('פג'), 'a note past its end');
  assert.match(card, /ניסינו/);
  assert.equal((await hook(c, tell('box-3 בסדר'), 'PreToolUse', 'eli-3')).out, '', 'nothing known: no card');
  assert.equal((await hook(c, tell('box-1 box-2 box-3 box-4 בסדר'), 'PreToolUse', 'eli-4')).out, '');
  assert.match((await hook(c, tell('box-1 box-2 box-3 box-4, להעביר את web-1'), 'PreToolUse', 'eli-4')).card!, /ניסינו/);
  assert.match((await hook(c, tell('שלום'), 'PreToolUse', 'eli-5')).out, /^$/);
});

test('a card is 10 lines at most, also with notes on several servers', async () => {
  const c = company();
  const notes = '[{text: אחת, until: 2099-01-01}, {text: שתיים, until: 2099-01-01}]';
  writeFileSync(join(serversDirOf(c.home), 'servers.yaml'), `servers:\n${[1, 2, 3].map((n) => `  - {name: box-${n}, notes: ${notes}}`).join('\n')}\n`);
  const card = (await hook(c, bash('ssh box-1 uptime; ssh box-2 uptime; ssh box-3 uptime'))).card!;
  assert.ok(card.split('\n').length <= 10, card);
  assert.match(card, /אחת \(1 more in servers\.yaml\)/);
  assert.match(card, /ניסינו|דיסק מלא/);
});

test('with no list, a broken list or a state that cannot be written, the call goes on in silence', async () => {
  const c = company();
  const none = { home: join(c.home, 'nope'), state: c.state };
  assert.deepEqual(await hook(none, bash('ssh box-1 uptime')), { code: 0, out: '', card: null });
  writeFileSync(join(serversDirOf(c.home), 'servers.yaml'), 'servers: [');
  writeFileSync(join(serversDirOf(c.home), 'faults.yaml'), '\u0000{{');
  assert.deepEqual(await hook(c, bash('ssh box-1 uptime')), { code: 0, out: '', card: null });
  const d = company();
  mkdirSync(d.state, { recursive: true });
  writeFileSync(join(d.state, 'shifts'), 'a file where the directory should be');
  assert.deepEqual(await hook(d, bash('ssh box-1 uptime')), { code: 0, out: '', card: null });
  assert.ok(existsSync(join(d.state, 'hooks-errors.log')), 'silent to the worker, logged for us');
  // The queue's note and the card come together.
  const both = (await hook(company(), bash('ssh box-1 "docker build -t x ."'))).card!;
  assert.match(both, /company-run/); assert.match(both, /the web server/);
});

const SETTLED = `
actions: {move: [העבר, העביר]}
faults:
  - {id: s, date: 2026-12-05, what: פנינו לספק ולא עזר, rule: לא פונים לספק, enforced: alert, components: [ExampleHost, אקזמפל], actions: [פנייה, פניה, טיקט, ticket], settled: "הבעלים, 05/12/2026: «לא פונים»"}
  - {id: a, date: 2026-12-04, what: ניסינו, enforced: "no", servers: [box-1], components: [web-1], actions: [move]}
`;
const ask = (question: string, o: object = {}) => ({ tool_name: 'mcp__company__ask', tool_input: { question, headline: 'שאלה', options: ['כן', 'לא'] }, cwd: '/tmp', ...o });
const verdict = (out: string) => (out ? (JSON.parse(out) as { hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput : {});

test('an ask the owner already decided comes back once with the rule and his words, and the second one goes out', async () => {
  const c = company();
  writeFileSync(join(serversDirOf(c.home), 'faults.yaml'), SETTLED);
  const q = ask('לשלוח ל-ExampleHost פנייה על שרת שמאבד חבילות?');
  const first = verdict((await hook(c, q)).out);
  assert.equal(first.permissionDecision, 'deny');
  assert.match(first.permissionDecisionReason!, /לא פונים לספק \| הבעלים, 05\/12\/2026: «לא פונים»/);
  assert.match(first.permissionDecisionReason!, /send the same ask again and it goes out/);
  assert.equal(verdict((await hook(c, q)).out).permissionDecision, undefined, 'the second goes out');
  // A card in between keeps it.
  await hook(c, tell('box-1 למטה'));
  assert.equal(verdict((await hook(c, q)).out).permissionDecision, undefined);
  assert.equal(verdict((await hook(c, ask('טיקט ב-ExampleHost?', { agent_id: 'sub-1' }))).out).permissionDecision, 'deny', 'a subagent has its own conversation');
  await hook(c, { hook_event_name: 'PostCompact', compact_summary: 'x' }, 'PostCompact');
  assert.equal(verdict((await hook(c, q)).out).permissionDecision, 'deny', 'after a compaction it is not in the conversation');
  const spool = join(c.state, 'shifts', 'eli-1', 'spool');
  const events = readdirSync(spool).flatMap((f) => readFileSync(join(spool, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; payload: { faults?: string[] } }));
  assert.deepEqual(events.filter((e) => e.event === 'PreToolUse.settled-ask').map((e) => e.payload), [{ faults: ['s'] }, { faults: ['s'] }, { faults: ['s'] }]);
  assert.equal(events.filter((e) => e.event === 'PreToolUse.denied').length, 0);
});

test('only an ask on a settled row comes back, and a fault in the check lets the question out', async () => {
  const c = company();
  writeFileSync(join(serversDirOf(c.home), 'faults.yaml'), SETTLED);
  const passes = async (p: object, shift: string, on = c) => assert.equal(verdict((await hook(on, p, 'PreToolUse', shift)).out).permissionDecision, undefined);
  await passes(ask('להוסיף זיכרון לשרת ב-ExampleHost?'), 'p-1');
  await passes(ask('לפתוח טיקט ב-GitHub?'), 'p-2');
  await passes(ask('להעביר את web-1 מ-box-1?'), 'p-3'); // a row that is not settled is a card
  await passes(tell('פנייה ל-ExampleHost'), 'p-4');
  const q = ask('פנייה ל-ExampleHost?');
  const d = company();
  writeFileSync(join(serversDirOf(d.home), 'faults.yaml'), SETTLED);
  mkdirSync(d.state, { recursive: true });
  writeFileSync(join(d.state, 'shifts'), 'a file where the directory should be');
  await passes(q, 'p-5', d);
  writeFileSync(join(serversDirOf(c.home), 'faults.yaml'), 'faults: [');
  await passes(q, 'p-6');
});
