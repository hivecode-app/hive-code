// One HTTP request of scripts/verify-prod.mjs. A request that got no answer is status 0, and says why (e.name,
// e.cause?.code and its message) and after how long, on its own line. Task 2309: on 19/11/2026 "/api/app/latest ענה 0"
// rolled back two deploys while hq was up and answering, and the old req() swallowed the error, so nothing said whether
// it was a timeout, ECONNRESET or ECONNREFUSED.
/** fetch, never throws: no answer is a response with status 0 and `reason`. log: where the reason is printed. */
export async function req(url, init = {}, log = console.log) {
  const t0 = Date.now();
  try {
    return await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000), ...init });
  } catch (e) {
    const cause = ` ${[e.cause?.code, e.cause?.message].filter(Boolean).join(' ') || e.message}`;
    const reason = `${e.name}:${cause}, אחרי ${Date.now() - t0} ms`;
    log(`  ${init.method ?? 'GET'} ${url} לא נענה: ${reason}`);
    return { status: 0, reason, headers: new Headers(), text: async () => reason, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  }
}
