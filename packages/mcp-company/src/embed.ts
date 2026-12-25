// The company server wired to hq and its WAL, without a transport: server.ts puts stdio around it, shift-host runs it in-process.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ENV, loadNames, shiftDir, statePaths } from '@company/shared';
import { postJson } from './hq-client.ts';
import type { HqTarget } from './hq-client.ts';
import { recall } from './recall.ts';
import { createServer } from './rpc.ts';
import { buildTools } from './tools.ts';
import { Wal } from './wal.ts';

const OPS_TIMEOUT_MS = 10_000;
const ACCESS_TIMEOUT_MS = 130_000;
const REACH_TIMEOUT_MS = 2_000;

/** Logs instead of throwing, and nothing here may block: in shift-host the guard and the event log share the event loop. */
export interface CompanyServer {
  /** One JSON-RPC line in, the reply line (or null for a notification) out. */
  handle(line: string): Promise<string | null>;
  pending(): number;
  /** Ends the flusher after the attempt in flight, within a second. What is left stays in the WAL. */
  stop(): Promise<void>;
}

export function companyServer(env: NodeJS.ProcessEnv, log: (msg: string) => void): CompanyServer {
  const paths = statePaths(homedir(), env[ENV.stateDir] || undefined);
  const shift = env[ENV.shift] || '_unknown';
  const identity = env[ENV.identity] || 'unknown';
  const target: HqTarget = env[ENV.hqUrl] ? { url: env[ENV.hqUrl] } : { socketPath: `${paths.root}/hq.sock` };

  const wal = new Wal({
    dir: `${shiftDir(paths, shift)}/wal`,
    transport: (entry) => postJson(target, '/v1/ops', entry, OPS_TIMEOUT_MS),
    log,
  });
  if (wal.pending().length) log(`replaying ${wal.pending().length} pending WAL entries`);
  wal.start();

  // The company (memory/ for recall, company/org.yaml for the names): COMPANY_HOME; without it COMPANY_REPO or the cwd (the engine: no company there since the split).
  const repo = env[ENV.home] || env[ENV.repo] || process.cwd();
  const names = loadNames(join(repo, 'company'));
  const rpc = createServer({
    ctx: { identity, shift, sessionId: env[ENV.sessionId] || null },
    language: names.language,
    // The names in the tool descriptions (the owner, the manager) come from the company's org.yaml.
    tools: buildTools(names),
    resources: async () => {
      const r = await postJson(target, '/v1/resources', {}, 20_000);
      if (r.status >= 200 && r.status < 300) return String((r.body as { text?: unknown }).text ?? '');
      throw new Error(`HTTP ${r.status}`);
    },
    access: async (req) => {
      // Long: hq may wait for the owner's card or for a job (about 100s), and a worker must hear the verdict in this call.
      const r = await postJson(target, '/v1/access', req, ACCESS_TIMEOUT_MS);
      if (r.status >= 200 && r.status < 300) return r.body;
      const b = (r.body ?? {}) as { error?: unknown };
      throw new Error(typeof b.error === 'string' ? b.error : `HTTP ${r.status}`);
    },
    lease: async (req) => {
      // reserve may wait for a place (~100s); a failure is the caller's to read: the work goes on without a lease.
      const r = await postJson(target, '/v1/lease', req, ACCESS_TIMEOUT_MS);
      if (r.status >= 200 && r.status < 300) return r.body;
      const b = (r.body ?? {}) as { error?: unknown };
      throw new Error(typeof b.error === 'string' ? b.error : `HTTP ${r.status}`);
    },
    reach: async (to, ref) => {
      // Short: a slow hq never holds a tell back, it only loses the early refusal (the bounce still comes).
      const r = await postJson(target, '/v1/reach', { identity, to, ref }, REACH_TIMEOUT_MS);
      return r.status >= 200 && r.status < 300 ? r.body as { refused: boolean; reason?: string } : null;
    },
    append: (e) => wal.append(e),
    waitSettled: (id, ms) => wal.waitSettled(id, ms),
    recall: (req) => recall(req, {
      transport: (r, timeoutMs) => postJson(target, '/v1/recall', r, timeoutMs),
      repo,
      stateRoot: paths.root,
      log,
    }),
    log,
  });
  return { handle: rpc.handle, pending: () => wal.pending().length, stop: () => Promise.race([wal.stop(), new Promise<void>((r) => { setTimeout(r, 1000); })]) };
}
