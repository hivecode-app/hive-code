// For the live guard checks (scripts/smoke-*-guard*.mjs): an hq that only has a queue of heavy commands. The first two answers
// are "queued", then a place. `docker` is a fake on PATH, and `company-run` is this checkout's.
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

export async function fakeQueue({ repo, stateDir, bin, mark }) {
  mkdirSync(stateDir, { recursive: true });
  if (!existsSync(join(bin, 'company-run'))) symlinkSync(join(repo, 'scripts/company-run'), join(bin, 'company-run'));
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "DOCKER RAN $*"; touch ${JSON.stringify(mark)}\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  const asked = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const b = JSON.parse(body || '{}');
      if (req.url === '/v1/lease') asked.push(b);
      const n = asked.filter((x) => x.op === 'reserve').length;
      const [status, answer] = req.url !== '/v1/lease' || b.op === 'attach' ? [503, { error: 'a fake hq' }]
        : b.op !== 'reserve' ? [200, {}]
          : [200, n < 3 ? { status: 'queued', lease: 'lease-1', position: 1, why: 'THE-REASON', when: 'soon' } : { status: 'granted', lease: 'lease-1' }];
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    });
  });
  await new Promise((r) => server.listen(join(stateDir, 'hq.sock'), r));
  return { asked, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}
