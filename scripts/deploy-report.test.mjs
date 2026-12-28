import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployedPrs, hqTarget, partOf, prOf, send, tasksOf } from './deploy-report.mjs';

test('partOf: app, caddy, nothing for docs, hq for the rest', () => {
  assert.equal(partOf('packages/app/lib/main.dart'), 'app');
  assert.equal(partOf('deploy/caddy/agent-company.caddy'), 'caddy');
  assert.equal(partOf('docs/SPEC.md'), null);
  assert.equal(partOf('README.md'), null);
  assert.equal(partOf('packages/hq/src/api.ts'), 'hq');
  assert.equal(partOf('company/org.yaml'), 'hq');
  assert.equal(partOf('deploy/agent-company-hq.service'), 'hq');
});

test('prOf: only a squash merge subject', () => {
  assert.equal(prOf('hq: מה לבדוק (#108)'), '108');
  assert.equal(prOf('hq: הודעת סגירה (#99) (#101)'), '101');
  assert.equal(prOf('wip'), null);
});

test('deployedPrs: a PR is live only when every part it touches is', () => {
  const commits = [
    { sha: 'c3', subject: 'app and hq (#3)', files: ['packages/app/a.dart', 'packages/hq/src/x.ts'] },
    { sha: 'c2', subject: 'app only (#2)', files: ['packages/app/a.dart'] },
    { sha: 'c1', subject: 'hq only (#1)', files: ['packages/hq/src/x.ts'] },
    { sha: 'c0', subject: 'docs (#0)', files: ['docs/SPEC.md'] },
    { sha: 'cx', subject: 'not a PR', files: ['packages/hq/src/x.ts'] },
  ];
  // hq deployed at c3, the app still at an old release (before c2).
  const live = (part) => part === 'hq';
  assert.deepEqual(deployedPrs(commits, live), ['1', '0']);
  assert.deepEqual(deployedPrs(commits, () => true), ['3', '2', '1', '0']);
});

test('tasksOf: company-t<id> branches of the deployed PRs', () => {
  const merged = [{ number: 108, headRefName: 'company-t64' }, { number: 99, headRefName: 'fix-x' }, { number: 7, headRefName: 'company-t3' }];
  assert.deepEqual(tasksOf(['108', '99'], merged), [64]);
});

test('hqTarget: the token API when there is a token, else hq.sock (a node: ci-host), else nothing (task 3515)', () => {
  const none = () => null;
  assert.deepEqual(hqTarget({ HQ_TOKEN: 't' }, '/s', () => true, none), { url: 'http://127.0.0.1:7420', token: 't' });
  assert.deepEqual(hqTarget({ HQ_TOKEN: 't', HQ_URL: 'http://h:1' }, '/s', () => true, none), { url: 'http://h:1', token: 't' });
  assert.deepEqual(hqTarget({}, '/s', () => true, (f) => (f === '/s/api-token' ? 'file' : null)),
    { url: 'http://127.0.0.1:7420', token: 'file' }, "hq's own server: the token file, as before");
  assert.deepEqual(hqTarget({}, '/s', (f) => f === '/s/hq.sock', none), { socket: '/s/hq.sock' });
  assert.equal(hqTarget({}, '/s', () => false, none), null);
});

test('send: over hq.sock, POST /v1/deploys with the report and no token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-report-'));
  const socket = join(dir, 'hq.sock');
  let got;
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      got = { method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ deploy: { id: 1, cleared: [7] } }));
    });
  });
  await new Promise((r) => srv.listen(socket, r));
  try {
    const report = { project: 'agent-company', sha: 'abc', target: 'hq', prs: ['12'], tasks: [7] };
    const res = await send({ socket }, report);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text).deploy.cleared, [7]);
    assert.deepEqual(got, { method: 'POST', url: '/v1/deploys', auth: undefined, body: report });
  } finally {
    await new Promise((r) => srv.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
