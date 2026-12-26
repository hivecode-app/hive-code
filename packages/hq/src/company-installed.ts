// The part of the company that only a deploy of hq puts into effect: its probe kinds and the machine's own steps
// (company/local), whose tests run in the deploy, and hq.config.json, which the deploy installs. Their files move in the
// checkout with the rest (company-sync.ts), so hq and drift-check read them from the copy the last deploy installed
// (scripts/lib/company-installed.sh) and not from the checkout: a restart in between never runs a module no deploy tested.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Paths of the company that only a deploy puts into effect. The same list in scripts/lib/company-installed.sh. */
export const DEPLOY_ONLY = ['company/local', 'company/hq.config.json'];

/** The copy of DEPLOY_ONLY the last deploy installed. */
export const installedDir = (stateDir: string): string => join(stateDir, 'deploy', 'company-installed');
/** Where the company's probe kinds load from: the installed copy, or the company itself when there is none. */
export const probeKindsDir = (stateDir: string, companyDir: string): string =>
  join(existsSync(installedDir(stateDir)) ? join(installedDir(stateDir), 'company') : companyDir, 'local', 'hq-probes');
