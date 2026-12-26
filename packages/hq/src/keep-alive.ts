// How long hq keeps an idle keep-alive connection open. Caddy's reverse_proxy keeps an idle connection to hq for
// up to 2 minutes (its http transport's `keepalive`, default 2m) and reuses it, while Node closes one after 5 s
// (keepAliveTimeout). A request Caddy sends on a connection hq closes at that moment gets no answer, and the phone
// sees a 502. Task 2363: the same race failed the deploy check on /api/app/latest four times in a week. So hq
// outlives the proxy: the proxy is the one that closes an idle connection, and it never writes on one hq closed.
// Only idle connections are kept: headersTimeout and requestTimeout still bound a request that started.
import type { Server } from 'node:http';

/** Caddy's default idle keep-alive to an upstream (reverse_proxy, transport http, `keepalive`). */
export const PROXY_IDLE_MS = 120_000;
/** hq's keepAliveTimeout: longer than the proxy's, with a margin for a busy event loop. */
export const KEEP_ALIVE_MS = PROXY_IDLE_MS + 10_000;

/** Sets keepAliveTimeout on a server that sits behind the proxy. */
export function outliveProxy<S extends Server>(server: S): S {
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  return server;
}
