export const ARTIFACT_FUNNEL_PORT = '8443';

/** The documents' own origin, apart from the app's: hq.config.json's `artifactOrigin` (scripts/install.sh writes the one
 *  its address mode serves), else derived from the app's. A ts.net name has no subdomains (MagicDNS, Funnel), so there it
 *  is the same host on Funnel's port 8443. A configured origin equal to the app's would end the isolation: refused. */
export function artifactOrigin(appOrigin: string | null, configured: string | null = null): string {
  const app = new URL(appOrigin ?? 'http://localhost');
  if (configured) {
    const own = URL.canParse(configured) ? new URL(configured) : null;
    if (own && /^https?:$/.test(own.protocol) && own.origin !== app.origin) return own.origin;
    console.warn(`[hq] artifactOrigin ${JSON.stringify(configured)} is not an http(s) origin apart from the app's; deriving it from ${app.origin}`);
  }
  if (app.hostname.endsWith('.ts.net')) { app.port = ARTIFACT_FUNNEL_PORT; return app.origin; }
  app.hostname = app.hostname.startsWith('app.') ? app.hostname.replace(/^app\./, 'art.') : `art.${app.hostname}`;
  return app.origin;
}
