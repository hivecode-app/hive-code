// Dictation for the app (#27): POST /api/dictate/transcribe. The app sends the audio with its own
// device token (checked by api.ts like every other route); hq forwards it to dictate-server
// (~/projects/dictate-server, 127.0.0.1:8790) with dictate-server's token, which never leaves the server.
// The token comes from DICTATE_TOKEN in ~/.config/agent-company/hq.env (deploy/agent-company-hq.service).
import { request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface DictateConfig {
  /** dictate-server's address; null = no dictation on this hq (the mic answers 503). */
  url: string | null;
  token: string | null;
  /** The live dictation (dictate-live.ts): the account (`accounts[].name`) whose login it goes on. null = off, and the app's mic
   *  goes on through `url` as before. */
  live?: { account: string | null };
}

/** The limit Caddy had before hq took this over: about 13 minutes of 16 kHz mono PCM16. */
export const DICTATE_MAX_BYTES = 25 * 1024 * 1024;
/** Nothing moves to or from dictate-server for this long: a minute of audio takes it a few seconds. The app waits a little longer
 *  (dictation.dart `answerTimeout`), so it hears why. */
export const dictateService = { timeoutMs: 30_000 };

/** Is there a dictate-server to send a recording to? Without it, and with no live dictation to try again on, a 503 carries
 *  `code: NO_SERVICE`, and the app does not offer to try again. */
export const transcribes = (cfg: DictateConfig): boolean => !!cfg.url && !!cfg.token;
export const NO_SERVICE = 'no_dictate_server';
/** dictate-server does not accept hq's credential: trying again gives the same answer. */
export const REFUSED = 'dictate_refused';
/** dictate-server took too long. */
export const TIMED_OUT = 'dictate_timeout';

/** `live`: the live dictation is on, so a kept recording has a way to text also with no dictate-server. */
export function proxyDictate(cfg: DictateConfig, live: boolean, req: IncomingMessage, res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const fail = (status: number, error: string, code?: string) => {
      if (settled) return;
      settled = true;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error, code }));
      resolve();
    };
    const none = (error: string) => { req.resume(); fail(503, error, live ? undefined : NO_SERVICE); }; // read to the end, or the phone sees a broken connection
    if (!cfg.url) return none('dictation is not configured on this hq (dictate.url)');
    if (!cfg.token) return none('dictation is not configured on this hq (DICTATE_TOKEN)');
    if (Number(req.headers['content-length'] ?? 0) > DICTATE_MAX_BYTES) { req.resume(); return fail(413, 'recording too large'); }
    const headers: Record<string, string> = { authorization: `Bearer ${cfg.token}` };
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
    const up = request(new URL('/transcribe', cfg.url), { method: 'POST', headers, timeout: dictateService.timeoutMs }, (r) => {
      // A 401 from dictate-server is about hq's credential, not the device: the app must not read it as "sign in again".
      if (r.statusCode === 401) { r.resume(); return fail(502, 'dictate-server rejected the credential of hq', REFUSED); }
      if (settled) return void r.resume();
      settled = true;
      res.writeHead(r.statusCode ?? 502, { 'content-type': r.headers['content-type'] ?? 'application/json', 'cache-control': 'no-store' });
      r.pipe(res);
      r.on('end', () => resolve());
      r.on('error', () => { res.destroy(); resolve(); });
    });
    up.on('timeout', () => { fail(504, 'dictate-server did not answer in time', TIMED_OUT); up.destroy(); });
    // The phone gave up (app closed, network gone): stop the upstream call too.
    req.on('aborted', () => { up.destroy(); settled = true; resolve(); });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    up.on('error', () => fail(502, 'dictation service unavailable'));
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= DICTATE_MAX_BYTES) return;
      fail(413, 'recording too large');
      req.unpipe(up);
      up.destroy();
      req.resume();
    });
    req.pipe(up);
  });
}
