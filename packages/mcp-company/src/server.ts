#!/usr/bin/env node
// `company-mcp`: stdio MCP server, one per shift. stdout carries protocol
// only; every log line goes to stderr.
import { LineSplitter } from '@company/shared';
import { companyServer } from './embed.ts';

const env = process.env;
const log = (msg: string) => { process.stderr.write(`[company-mcp] ${msg}\n`); };

const server = companyServer(env, log);

const inFlight = new Set<Promise<void>>();
const splitter = new LineSplitter((line) => {
  const p = server.handle(line).then((reply) => {
    if (reply !== null) process.stdout.write(reply + '\n');
  }, (e) => log(`handler crashed: ${e instanceof Error ? e.stack : String(e)}`))
    .finally(() => inFlight.delete(p));
  inFlight.add(p);
}, undefined, () => log('dropped an over-long input line'));

let closing = false;
async function shutdown(why: string): Promise<void> {
  if (closing) return;
  closing = true;
  await Promise.race([Promise.all(inFlight), new Promise((r) => setTimeout(r, 5000))]);
  log(`shutting down (${why}); ${server.pending()} entries left in WAL`);
  await Promise.race([server.stop(), new Promise((r) => setTimeout(r, 1000))]);
  process.exit(0);
}

process.stdin.on('data', (c: Buffer) => {
  try { splitter.push(c); } catch (e) { log(`input error: ${e instanceof Error ? e.message : String(e)}`); }
});
process.stdin.on('end', () => { try { splitter.end(); } catch { /* ignore */ } void shutdown('stdin closed'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
