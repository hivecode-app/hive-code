// `owner_reviews` in a charter (task 1724), read in one place: hq (workspace.ts, the worker's instructions) and the
// merge hook (packages/hooks/src/merge.ts), which checks that every owner's approve covers the PR's head (task 2308).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ownerReviewLines } from './review-format.ts';

/**
 * The standing owner of an area (accounts, message delivery, worktrees) approves every PR that touches the area's files
 * (`paths`) or one of its regions in a shared file (`regions`, by name: the worker and the reviewer check them), like the
 * design review but with no small-PR fallback: these are the files that broke again after every patch. `doc`: the area's
 * invariants page, which a PR that changes behavior there updates too.
 */
export interface OwnerReview { reviewer: string; area: string; paths: string[]; regions: string[]; doc: string | null; waitMinutes: number }

/** Only a whole one counts: a reviewer, an area and at least one path. */
export function parseOwnerReviews(v: unknown): OwnerReview[] {
  const s = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  const list = (x: unknown) => (Array.isArray(x) ? x : []).map(s).filter((y): y is string => !!y);
  return (Array.isArray(v) ? v : []).flatMap((x): OwnerReview[] => {
    const o = (x ?? {}) as Record<string, unknown>;
    const reviewer = s(o.reviewer), area = s(o.area), paths = list(o.paths);
    if (!reviewer || !area || !paths.length) return [];
    const wait = typeof o.wait_minutes === 'number' && o.wait_minutes > 0 ? o.wait_minutes : 30;
    return [{ reviewer, area, paths, regions: list(o.regions), doc: s(o.doc), waitMinutes: wait }];
  });
}

const FILE = /[\w.-]+(?:\/[\w.-]+)*\.(?:ts|tsx|js|mjs|dart|md|sh|json|ya?ml)\b/g;

/** The files a region names (`packages/hq/src/nodes.ts`, or a bare `wakes.ts`). A region is a part of a file, and only
 *  its owner and the reviewer can tell which part; a commit that touches the file counts as touching the region. */
export function regionFiles(o: OwnerReview): string[] {
  return [...new Set(o.regions.flatMap((r) => r.match(FILE) ?? []))];
}

const hit = (entry: string, file: string): boolean => (entry.endsWith('/') ? file.startsWith(entry) : file === entry);

/** `file` (a repo path) is one of the area's `paths`. */
export function inPaths(o: OwnerReview, file: string): boolean {
  return o.paths.some((p) => hit(p, file));
}

/** `file` is one of the area's paths, or a file one of its regions is in. */
export function inArea(o: OwnerReview, file: string): boolean {
  if (inPaths(o, file)) return true;
  const base = file.slice(file.lastIndexOf('/') + 1);
  return regionFiles(o).some((r) => (r.includes('/') ? file === r || file.endsWith(`/${r}`) : base === r));
}

const frontmatter = (text: string): Record<string, unknown> => {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  return ((m ? parse(m[1]!) : {}) ?? {}) as Record<string, unknown>;
};

/** The owner_reviews of the charter whose `repo` is `repo` (owner/name), and the names each owner goes by in a review
 *  heading: the identity id and its `name` in org.yaml. None: []. A broken file counts as none of it. */
export function ownerReviewsOfRepo(companyDir: string, repo: string): { rules: OwnerReview[]; aliases: Record<string, string[]> } {
  const want = repo.toLowerCase();
  let rules: OwnerReview[] = [];
  let files: string[] = [];
  try { files = readdirSync(join(companyDir, 'projects')).filter((f) => f.endsWith('.md')); } catch { /* no company */ }
  for (const f of files) {
    try {
      const fm = frontmatter(readFileSync(join(companyDir, 'projects', f), 'utf8'));
      if (typeof fm.repo === 'string' && fm.repo.toLowerCase() === want) { rules = parseOwnerReviews(fm.owner_reviews); break; }
    } catch { /* a broken charter: check:contract catches it */ }
  }
  const aliases: Record<string, string[]> = {};
  for (const r of rules) aliases[r.reviewer] = [r.reviewer];
  if (rules.length) {
    try {
      const org = (parse(readFileSync(join(companyDir, 'org.yaml'), 'utf8')) ?? {}) as Record<string, unknown>;
      const people = [
        ...(Array.isArray(org.identities) ? org.identities : []),
        ...(Array.isArray(org.teams) ? org.teams.flatMap((t: { lead?: unknown; members?: unknown }) => [t?.lead, ...(Array.isArray(t?.members) ? t.members : [])]) : []),
      ] as Array<{ id?: unknown; name?: unknown } | null>;
      for (const p of people) if (p && typeof p.id === 'string' && aliases[p.id] && typeof p.name === 'string' && p.name.trim()) aliases[p.id]!.push(p.name.trim());
    } catch { /* ids only */ }
  }
  return { rules, aliases };
}

/** Which owners a review's title names, by id or name as a whole word (`## Owner review · Tamar`, `area: worktrees (adi)`). */
export function ownersNamed(title: string, aliases: Record<string, string[]>): string[] {
  const t = title.toLowerCase();
  const word = (a: string) => new RegExp(`(?<![\\p{L}\\p{N}_-])${a.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_-])`, 'u');
  return Object.entries(aliases).filter(([, names]) => names.some((n) => word(n).test(t))).map(([id]) => id);
}

/** The one owner an owner review is by: the one its headings name, or, when they name no one, the one its `area:` line
 *  names. A review that names two owners there counts for neither: it cannot approve an area for someone else. */
export function reviewOwner(body: string | null | undefined, aliases: Record<string, string[]>): string | null {
  const { headings, area } = ownerReviewLines(body);
  const named = ownersNamed(headings, aliases);
  const owners = named.length ? named : ownersNamed(area, aliases);
  return owners.length === 1 ? owners[0]! : null;
}
