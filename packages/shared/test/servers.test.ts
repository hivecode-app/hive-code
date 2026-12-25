import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeNotes, mentionedServers, mentions, parseFaults, parseServers, pastText, withoutPast, readServersData, serversDirOf, specificFaults } from '../src/index.ts';

const SERVERS = `
clusters:
  shop: {owner: ron, map: https://example.com/map, runbook: https://example.com/runbook}
servers:
  - {name: box-1, ip: 192.0.2.1, cluster: shop, role: the shop's web server}
  - {name: box-2, ip: 192.0.2.2, cluster: shop, owner: dana, notes: [{text: לא לאתחל, until: 2026-12-25, by: dana}, {text: בלי תאריך}]}
  - {name: lab, aliases: [lab-host]}
  - {ip: 192.0.2.9}
`;
const FAULTS = `
actions:
  move: [העבר, העביר]
faults:
  - {id: move-web, date: 2026-12-04, what: "ניסינו ב-04/12, הוחזר באותו יום", rule: לא מעבירים לשם, enforced: no, servers: [box-1, box-2], components: [web-1], actions: [move], link: "https://example.com/1"}
  - {id: cordon, date: 2026-12-01, what: פודים נשארו בלי שרת, enforced: "no", cluster: shop, actions: [cordon]}
  - {id: label, date: 2026-12-22, what: שארד זז, enforced: "no", cluster: shop, signals: [shard-avoid]}
  - {id: proxy, date: 2026-12-02, what: הפרוקסי נפל, enforced: alert, cluster: shop, components: [proxy], actions: [restart]}
  - {date: yesterday, what: x}
`;
const data = () => { const s = parseServers(SERVERS), f = parseFaults(FAULTS); return { servers: s.servers, faults: f.faults, problems: [...s.problems, ...f.problems] }; };
const ids = (t: string) => specificFaults(t, data()).map((f) => f.id);

test('a broken row, or a note with no end, is left out and said, and the rest is read', () => {
  const d = data();
  assert.deepEqual(d.servers.map((s) => s.name), ['box-1', 'box-2', 'lab']);
  assert.equal(d.servers[0]!.owner, 'ron', 'from the cluster');
  assert.equal(d.servers[1]!.owner, 'dana');
  assert.deepEqual(d.servers[1]!.notes.map((n) => n.text), ['לא לאתחל']);
  assert.equal(activeNotes(d.servers[1]!, '2026-12-25').length, 1);
  assert.equal(activeNotes(d.servers[1]!, '2026-12-26').length, 0);
  assert.equal(d.faults.length, 4);
  assert.equal(d.faults[0]!.enforced, 'no', 'yaml 1.2: a bare no is a word');
  assert.equal(d.problems.length, 3);
  for (const bad of ['', 'a: [', '- x', 'servers: 3\nfaults: 3']) { assert.deepEqual(parseServers(bad).servers, []); assert.deepEqual(parseFaults(bad).faults, []); }
});

test('names are bounded, Hebrew words match inside others', () => {
  assert.ok(mentions('kubectl delete pod shop-web-1-0', 'web-1'));
  assert.ok(!mentions('web-12', 'web-1'));
  assert.ok(!mentions('kubectl uncordon box-1', 'cordon'));
  assert.ok(mentions('להעברה', 'העבר'));
  assert.deepEqual(mentionedServers('ssh root@192.0.2.1', data().servers).map((s) => s.name), ['box-1']);
  assert.deepEqual(mentionedServers('192.0.2.11 or 1192.0.2.1', data().servers), []);
  assert.deepEqual(mentionedServers('BOX-2, lab-host', data().servers).map((s) => s.name), ['box-2', 'lab']);
});

test('a fault is specific with two of place, component, action, or with a signal', () => {
  assert.deepEqual(ids('להעביר את web-1 ל-box-2'), ['move-web']);
  assert.deepEqual(ids('להעביר את web-1'), ['move-web']);
  assert.deepEqual(ids('box-2 איטי'), []);
  assert.deepEqual(ids('kubectl cordon box-1'), ['cordon'], 'the cluster of the server');
  assert.deepEqual(ids('kubectl cordon lab'), []);
  assert.deepEqual(ids('box-2: web-1 איטי'), ['move-web'], 'a named server and the component');
  assert.deepEqual(ids('kubectl -n shop get pods proxy, box-1'), [], 'the cluster and a component of it, with no action');
  assert.deepEqual(ids('kubectl label node x shard-avoid=0'), ['label']);
});

test('what an approval request says: the past, or nothing at all', () => {
  const p = pastText('להעביר את web-1 מ-box-1 ל-box-2', data())!;
  assert.deepEqual(p.faults, ['move-web']);
  assert.equal(p.text, '**מה קרה כאן בעבר**\n- 04/12/2026: ניסינו ב-04/12, הוחזר באותו יום. הכלל מאז: לא מעבירים לשם. [פרטים](https://example.com/1)');
  assert.equal(pastText('לשחרר גרסה', data()), null);
  assert.equal(withoutPast(`${p.text}\n\nמה מבקשים`), 'מה מבקשים', 'a notification shows the request');
  assert.equal(withoutPast('בקשה\n\nרגילה'), 'בקשה\n\nרגילה');
});

test('read from the company home; with no files, empty and no throw', () => {
  const home = mkdtempSync(join(tmpdir(), 'servers-'));
  assert.deepEqual(readServersData(home).servers, []);
  mkdirSync(serversDirOf(home), { recursive: true });
  writeFileSync(join(serversDirOf(home), 'faults.yaml'), FAULTS);
  assert.equal(readServersData(home).faults.length, 4);
  mkdirSync(join(serversDirOf(home), 'servers.yaml'));
  assert.deepEqual(readServersData(home).servers, []);
});
