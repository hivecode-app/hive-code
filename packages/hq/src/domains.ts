// A domain is a part of a project (notifications, payments). Its page holds what a worker cannot read from the code, and a
// task that names the domain (open_team `domain`) starts with that page in its prompt. Kept as a label, like the engine.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const DOMAIN_LABEL = 'domain:';
/** Characters of a page that go into the prompt: it is there on every turn, so a page is short or it is cut. */
export const DOMAIN_PAGE_MAX = 6000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,40}$/;

export const isDomain = (d: string): boolean => SLUG.test(d);
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const domainsDir = (project: string): string => {
  if (!PROJECT.test(project)) throw new Error(`not a project name: ${project} (domain pages)`);
  return `memory/projects/${project}/domains`;
};
export const domainFile = (project: string, domain: string): string => {
  if (!isDomain(domain)) throw new Error(`not a domain name: ${domain}`);
  return `${domainsDir(project)}/${domain}.md`;
};
/** The project whose domain page (or their index) a memory path is, else null. */
export const domainFileProject = (file: string): string | null => /^memory\/projects\/([^/]+)\/domains\//.exec(file)?.[1] ?? null;

/** The domains of a project that have a page in the checkout. */
export function domainsOf(repoDir: string, project: string): string[] {
  const dir = join(repoDir, domainsDir(project));
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).filter(isDomain).sort();
}

/** A task's labels (the JSON column) → its domain. Labels also come from GitHub issues (night.ts), so the name is checked here too. */
export function domainOf(labels: string | null | undefined): string | null {
  let l: string[]; try { l = JSON.parse(labels || '[]'); } catch { return null; }
  const d = l.find((x) => x.startsWith(DOMAIN_LABEL))?.slice(DOMAIN_LABEL.length);
  return d && isDomain(d) ? d : null;
}

/** The page as the last part of the worker's prompt. */
export function domainSection(project: string, domain: string, page: string): string {
  const file = domainFile(project, domain);
  const body = page.trim();
  const text = body.length > DOMAIN_PAGE_MAX
    ? `${body.slice(0, DOMAIN_PAGE_MAX)}\n\n(The page was cut at ${DOMAIN_PAGE_MAX} characters. The rest: \`recall\` with \`${file}\`. It needs shortening.)`
    : body;
  return [
    `# The domain of your task: \`${domain}\``,
    '',
    `This is \`${file}\`: what earlier workers in this domain learned. Where it disagrees with the code, the code is right and the page needs a fix.`,
    'Before you finish: something the next worker here must know, and could not see in the code, goes in with `remember`, `file` = that path '
    + '(`append` one line; to correct a line, `recall` the path and `replace`). Nothing new: write nothing.',
    '',
    text,
  ].join('\n');
}
