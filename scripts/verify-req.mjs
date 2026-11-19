// One HTTP request of scripts/verify-prod.mjs. A request that got no answer is status 0, and says why (e.name,
// e.cause?.code and its message) and after how long, on its own line. Task 2309: on 19/11/2026 "/api/app/latest ענה 0"
// rolled back two deploys while hq was up and answering, and the old req() swallowed the error, so nothing said whether
// it was a timeout, ECONNRESET or ECONNREFUSED.
// Task 2363: it was UND_ERR_SOCKET "other side closed" after 3 ms. fetch keeps an idle connection per origin and trusts
// the server's `Keep-Alive: timeout=5` to drop it in time, but its timer cannot fire while verify-prod blocks the event
// loop (apksigner, the APK's sha256). The server closed the connection meanwhile, and the next request went out on it.
// So an idempotent request whose connection dropped before any answer is sent once more, on a new connection.

// Only what verify-prod sends without a body and without a side effect; a POST (pairing spends its code) is sent once.
const IDEMPOTENT = new Set(['GET', 'HEAD']);
/** The pooled connection was already closed by the other side: nothing of the request was answered. */
const STALE = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']);

/** fetch, never throws: no answer is a response with status 0 and `reason`. log: where the reason is printed. */
export async function req(url, init = {}, log = console.log) {
  const method = (init.method ?? 'GET').toUpperCase();
  const t0 = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000), ...init });
    } catch (e) {
      const cause = ` ${[e.cause?.code, e.cause?.message].filter(Boolean).join(' ') || e.message}`;
      const reason = `${e.name}:${cause}, אחרי ${Date.now() - t0} ms`;
      if (attempt === 1 && IDEMPOTENT.has(method) && STALE.has(e.cause?.code)) {
        log(`  ${method} ${url}: החיבור נסגר לפני תשובה (${reason}), ניסיון שני בחיבור חדש`);
        continue;
      }
      log(`  ${method} ${url} לא נענה: ${reason}`);
      return { status: 0, reason, headers: new Headers(), text: async () => reason, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
    }
  }
}
