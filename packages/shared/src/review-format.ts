// The review comment that skills/reviewer posts on a PR, read in one place: the merge hook (packages/hooks/src/merge.ts)
// and the task view (packages/hq/src/task-product.ts). The skill writes the form below; this reads it and the forms
// reviewers actually write next to it (task 2225: a narrow review on shop#58 had a heading in each language and
// `**החלטה: שינויים**`, and the merge gate did not see it).
//
//   ## Independent review · <name>        (or `## Narrow review · <name>`; one heading line, or one per language)
//   reviewed: <headRefOid>                (blank lines around the headings count for nothing, as in Markdown: task 3143)
//
//   **Decision: approve**                 (or changes; `**החלטה: …**`, אישור / שינויים and request-changes count the same)

export type ReviewDecision = 'approve' | 'changes';

// A whole line only: a sentence that quotes the marker must not count. `**Decision: approve**` or `**Decision:** approve`.
// `request-changes` is GitHub's word, and reviewers write it (task 3143: my-company #587).
const DECISION = /^\*\*(?:החלטה|decision):(?:[ \t]*(approve|changes|request[- ]changes|אישור|שינויים)\*\*|\*\*[ \t]*(approve|changes|request[- ]changes|אישור|שינויים))[ \t]*$/im;
const WORD: Record<string, ReviewDecision> = { approve: 'approve', changes: 'changes', 'request-changes': 'changes', 'request changes': 'changes', 'אישור': 'approve', 'שינויים': 'changes' };

/** `text` with its fenced code blocks (``` or ~~~) blanked: a template or an example pasted in one is not a marker.
 * An unclosed fence runs to the end, as in Markdown: what follows it counts for nothing. */
export function withoutCodeBlocks(text: string | null | undefined): string {
  let fence: string | null = null;
  return (text ?? '').replace(/\r/g, '').split('\n').map((line) => {
    const f = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { if (f && f[0] === fence[0] && f.length >= fence.length && !line.trim().slice(f.length)) fence = null; return ''; }
    if (f) { fence = f; return ''; }
    return line;
  }).join('\n');
}

/** The first decision line in `text` outside a code block, or null when it has none. */
export function reviewDecision(text: string | null | undefined): ReviewDecision | null {
  const m = DECISION.exec(withoutCodeBlocks(text));
  return m ? WORD[(m[1] ?? m[2])!.toLowerCase()] ?? null : null;
}

const NARROW_HEADING = /^##(?!#)[ \t]*(?:סקירה מצומצמת(?![\u0590-\u05ff])|narrow review\b)/i;

/** A narrow review in the skill's shape: the comment opens with its heading lines (`##`, one of them the narrow
 * heading), and the next line that is not blank is `reviewed: <sha>`. A quoted template or a mention inside text is not
 * one. Blank lines between the headings and after them are skipped (task 3143: a blank line after the heading, as
 * Markdown is written, hid the narrow review of my-company #587 and blocked its `fixed-after-narrow`). */
export function isNarrowReview(body: string | null | undefined): boolean {
  const lines = (body ?? '').replace(/\r/g, '').trimStart().split('\n');
  const hs = headings(body);
  let i = 0; let seen = 0;
  while (i < lines.length && seen < hs.length) { if (lines[i]!.trim()) seen++; i++; }
  while (i < lines.length && !lines[i]!.trim()) i++;
  return hs.some((h) => NARROW_HEADING.test(h)) && REVIEWED_LINE.test(lines[i] ?? ''); // in backticks or indented too, as reviewedSha reads it
}

const OTHER_HEADING = /^##(?!#)[ \t]*(?:owner review\b|סקירת בעלים(?![֐-׿])|design review\b|סקירת עיצוב(?![֐-׿]))/i;
const OWNER_HEADING = /^##(?!#)[ \t]*(?:owner review\b|סקירת בעלים(?![֐-׿]))/i;

/** The heading lines a comment opens with (`##`, one per language at most); blank lines between them are skipped. */
function headings(body: string | null | undefined): string[] {
  const lines = (body ?? '').replace(/\r/g, '').trimStart().split('\n');
  const out: string[] = [];
  for (const l of lines) { if (!l.trim()) continue; if (!/^##(?!#)/.test(l)) break; out.push(l); }
  return out;
}

/** An area owner's review (`## Owner review · <owner>`, the charter's owner_reviews). */
export function isOwnerReview(body: string | null | undefined): boolean {
  return headings(body).some((h) => OWNER_HEADING.test(h));
}

/** An owner's or the designer's review: its `reviewed:` and decision are theirs, not the independent review's. */
export function isSideReview(body: string | null | undefined): boolean {
  return headings(body).some((h) => OTHER_HEADING.test(h));
}

/** The lines of an owner review that may name its owner: its headings (`## Owner review · Tamar`), and an `area:` line
 *  (`area: worktrees (adi)`), which is free text and is read only when the headings name no one. */
export function ownerReviewLines(body: string | null | undefined): { headings: string; area: string } {
  const clean = withoutCodeBlocks(body);
  return { headings: headings(clean).join('\n'), area: clean.split('\n').filter((l) => /^[ \t]*(?:area|owner|תחום|בעלים):/i.test(l)).join('\n') };
}

/** `reviewed: <sha>` as a whole line of its own (spaces at the ends and backticks allowed), as the decision line is:
 * a sentence that mentions an earlier review's sha is not a review of it (task 2336). `m` flag; group 1 is the sha. */
export const REVIEWED_LINE = /^[ \t]*`?reviewed:[ \t]*([0-9a-f]{7,40})`?[ \t]*$/im;

/** The first `reviewed: <sha>` line of a review, outside a code block; null when it has none. */
export function reviewedSha(body: string | null | undefined): string | null {
  return REVIEWED_LINE.exec(withoutCodeBlocks(body))?.[1]?.toLowerCase() ?? null;
}

/** `state` and `commit` are GitHub's own, on a review submitted there. */
export interface ReviewItem { body?: string; createdAt?: string; submittedAt?: string; state?: string; commit?: { oid?: string } | null }

// lumo's mark is a whole line of its own too: a sentence that mentions an earlier `reviewed:` is not a review of that
// commit, and must not turn it into `changes` (task 2336).
const MARKER = new RegExp(`${REVIEWED_LINE.source}|^[ \\t]*\`?ship-step-4:[ \\t]*reviewed[ \\t]+([0-9a-f]{7,40})\`?[ \\t]*$`, 'gim');
// The one narrow review (on the fixes of the full one): after it there is no further round. A regression it found is
// fixed with a test, and the author marks that commit `fixed-after-narrow: <sha>` (01/11/2026).
// The mark is a whole line of its own: a sentence that mentions it counts for nothing.
const FIXED = /^[ \t]*`?fixed-after-narrow:[ \t]*([0-9a-f]{7,40})`?[ \t]*$/gim;

/** Comments and reviews, oldest first. A marker inside a code block (a quoted template, an example) counts for nothing. */
export function reviewItems(view: { comments?: ReviewItem[]; reviews?: ReviewItem[] }): Array<{ body: string; t: string; requested?: string }> {
  return [...(view.comments ?? []), ...(view.reviews ?? [])]
    .map((x, n) => ({ body: withoutCodeBlocks(x.body), t: x.createdAt ?? x.submittedAt ?? '', n,
      ...(x.state === 'CHANGES_REQUESTED' && x.commit?.oid ? { requested: x.commit.oid.toLowerCase() } : {}) }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.n - b.n));
}

// Approving is strict and asking for changes is not: a line in another shape must never approve a commit, and must never
// hide a review that asked for changes (the public review of the engine-sync branch: `reviewed: <sha> (second look)` after
// an approve on the same head was skipped, and so was a design review). So a review that names the head, in any of the ways
// people write it (bold, a list mark, a heading, words after it, a range that ends there), asks for changes unless it says
// approve: the wordings of "no" have no end, and those of approve do. Text that mentions a review is still not one.
const LEAD = '^[ \\t]*(?:(?:[-+*]|#{1,6}|\\d+[.)])[ \\t]+)?[*_`]*';
/** What may stand between the words: one run with at most one colon in it. Two neighbours that take the same characters are tried in every
 *  split of a long run, and that held the reader (hq, and the check before a merge) for seconds. */
const GAP = '[ \\t*_`(<[]*(?::[ \\t*_`(<[]*)?';
const LOOSE_REVIEWED = new RegExp(`${LEAD}reviewed(?:[ \\t]+(?:commit|head|sha|at))*${GAP}(?:(?:commit|head|sha|at)${GAP})?([0-9a-f]{7,40})(?:\\.{2,3}([0-9a-f]{7,40}))?(?![0-9a-z])`, 'gim');
const RANGE_END = /^[ \t*_`>\])]*(?:\.{2,3}|…|→|->|to\b)[ \t*_`<([]*([0-9a-f]{7,40})(?![0-9a-z])/i;
const OPENS_REVIEWED = /^\s*[*_`]*reviewed[*_`]*:/i;
/** A decision line, also with the word on the next line (`### Decision`), and what it says. */
const LOOSE_DECISION = new RegExp(`${LEAD}(?:(?:final|my)[ \\t]+)?(?:decision|verdict|החלטה)(?![\\p{L}\\p{N}])[^\\p{L}\\p{N}]*`
  + '(?:(approved?|אישור)(?![ \\t]*\\?)|changes(?![ \\t]+(?:from|asked|since|made)\\b)|(?:needs?|requires?|requests?|requested|requesting)[- ]changes|not approved?|rejected|שינויים|לא מאושר)(?![\\p{L}\\p{N}])', 'gimu');
/** What the decision lines of `text` say: approve only when none of them asks for changes. */
const looseDecision = (text: string): ReviewDecision | null => {
  const all = [...text.matchAll(LOOSE_DECISION)];
  return !all.length ? null : all.every((m) => m[1]) ? 'approve' : 'changes';
};
const REVIEW_HEADING = /^##(?!#)(?![ \t]*(?:after|before|since)\b).*(?:review\b|סקיר)/i;

/** Who a review speaks for: the independent one (full and narrow), the design review, or an owner: by `ownerOf` (the
 *  charter's names for them), else by the first word of their name in the heading. Each kind answers only for itself. */
function reviewerOf(body: string, ownerOf?: (body: string) => string | null): string {
  const h = headings(body).find((x) => OTHER_HEADING.test(x));
  if (!h) return 'independent';
  return OWNER_HEADING.test(h) ? `owner:${ownerOf?.(body) ?? /[\p{L}\p{N}_-]*[\p{L}\p{N}]/u.exec(h.replace(OWNER_HEADING, ''))?.[0].toLowerCase() ?? ''}` : 'design';
}

/** What a comment says of the head, for `changes` only. A review (a review heading, or a comment that opens with its
 *  `reviewed:` line) that names the head: the decision after the last line that names it, else the one anywhere in it (some
 *  write the decision first), else `changes`, as a strict line with no decision counts. `unnamed`: a review that asks for
 *  changes and names no commit that can be read. */
function looseVerdict(body: string, oid: string): ReviewDecision | 'unnamed' | null {
  const review = headings(body).some((h) => REVIEW_HEADING.test(h));
  const marks = [...body.matchAll(LOOSE_REVIEWED)];
  if (!marks.length) return review && looseDecision(body) === 'changes' ? 'unnamed' : null;
  let named = false;
  let out: ReviewDecision | null = null;
  marks.forEach((m, i) => {
    const to = (m[2] ?? m[1]!).toLowerCase();
    // A range written with spaces or marks (`old`..`head`, old → head) ends at the last sha.
    const end = RANGE_END.exec(body.slice(m.index + m[0].length))?.[1]?.toLowerCase();
    if (!oid.startsWith(end ?? to)) return;
    named = true;
    out = looseDecision(body.slice(m.index + m[0].length, marks[i + 1]?.index)) ?? out;
  });
  if (!named || out) return out;
  return review || OPENS_REVIEWED.test(body) ? looseDecision(body) ?? 'changes' : null;
}

/** The independent review of a PR's head, read once for the merge hook and the task view (task 2337): the latest
 * comment or review body with a `reviewed:` (or lumo's) line naming the head, the full sha or a prefix of 7 or more,
 * and the decision after it (none counts as `changes`); after a narrow review that asked for changes, the author's
 * `fixed-after-narrow: <head>`. An owner's or the designer's review never approves. null when nothing names the head;
 * `item` is the comment that decided.
 * `changes` on the head blocks whoever wrote it and however its lines are written (looseVerdict), until the same kind of
 * review approves the head in the strict form. One that names no commit counts when it came after the head was approved. */
export function reviewVerdict(view: { headRefOid?: string; comments?: ReviewItem[]; reviews?: ReviewItem[] }, ownerOf?: (body: string) => string | null):
  { verdict: ReviewDecision; item: { body: string; t: string } } | null {
  const oid = (view.headRefOid ?? '').toLowerCase();
  if (!oid) return null;
  let out: { verdict: ReviewDecision; item: { body: string; t: string } } | null = null;
  let narrow = false; // a narrow review was posted before this item
  const against = new Map<string, { body: string; t: string }>(); // who asks for changes on the head now
  for (const it of reviewItems(view)) {
    const who = reviewerOf(it.body, ownerOf);
    const said = it.requested === oid ? 'changes' : looseVerdict(it.body, oid); // requested: GitHub's own "Request changes"
    if (said === 'changes' || (said === 'unnamed' && out?.verdict === 'approve')) against.set(who, it);
    if (isSideReview(it.body)) {
      if (said === 'approve' && oid.startsWith(reviewedSha(it.body) ?? '-') && reviewDecision(it.body) === 'approve') against.delete(who);
      continue;
    }
    for (const m of it.body.matchAll(MARKER)) {
      const sha = (m[1] ?? m[2] ?? '').toLowerCase();
      if (!oid.startsWith(sha)) continue;
      if (m[2]) { out = { verdict: 'approve', item: it }; continue; } // the lumo mark: written only once the findings are closed
      out = { verdict: reviewDecision(it.body.slice(m.index! + m[0].length)) === 'approve' ? 'approve' : 'changes', item: it };
    }
    const body = it.body.replace(/\r/g, '').trimStart();
    // A fix after a narrow review that asked for changes; before one it counts for nothing.
    if (narrow) for (const m of body.matchAll(FIXED)) if (oid.startsWith(m[1]!.toLowerCase())) out = { verdict: 'approve', item: it };
    // A narrow review without an approve line asked for changes, as a full review without one does.
    if (isNarrowReview(body) && reviewDecision(body) !== 'approve') narrow = true;
    if (out?.verdict === 'approve' && out.item === it && said !== 'changes') against.delete(who);
  }
  const blocking = [...against.values()].at(-1);
  return blocking ? { verdict: 'changes', item: blocking } : out;
}

/** A `fixed-after-narrow: <head>` line on the PR, counted or not: the merge gate says why it did not count when no
 * narrow review that asked for changes was read before it. */
export function hasFixedAfterNarrow(view: { headRefOid?: string; comments?: ReviewItem[]; reviews?: ReviewItem[] }): boolean {
  const oid = (view.headRefOid ?? '').toLowerCase();
  return !!oid && reviewItems(view).some((it) => [...it.body.matchAll(FIXED)].some((m) => oid.startsWith(m[1]!.toLowerCase())));
}

/** The commit the PR was last approved on, when that is not the head: the latest independent review (or `fixed-after-narrow`
 * that counted) decides, so null when it asked for changes. Only for what the merge gate says; it approves nothing. */
export function approvedBeforeHead(view: { headRefOid?: string; comments?: ReviewItem[]; reviews?: ReviewItem[] }, ownerOf?: (body: string) => string | null): string | null {
  const oid = (view.headRefOid ?? '').toLowerCase();
  if (!oid) return null;
  for (const it of reviewItems(view).reverse()) {
    if (isSideReview(it.body)) continue;
    for (const m of [...it.body.matchAll(MARKER), ...it.body.matchAll(FIXED)].reverse()) {
      const sha = (m[1] ?? m[2]!).toLowerCase();
      if (oid.startsWith(sha)) continue;
      const verdict = reviewVerdict({ ...view, headRefOid: sha }, ownerOf)?.verdict;
      if (verdict) return verdict === 'approve' ? sha : null;
    }
  }
  return null;
}
