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

export interface ReviewItem { body?: string; createdAt?: string; submittedAt?: string }

// lumo's mark is a whole line of its own too: a sentence that mentions an earlier `reviewed:` is not a review of that
// commit, and must not turn it into `changes` (task 2336).
const MARKER = new RegExp(`${REVIEWED_LINE.source}|^[ \\t]*\`?ship-step-4:[ \\t]*reviewed[ \\t]+([0-9a-f]{7,40})\`?[ \\t]*$`, 'gim');
// The one narrow review (on the fixes of the full one): after it there is no further round. A regression it found is
// fixed with a test, and the author marks that commit `fixed-after-narrow: <sha>` (01/11/2026).
// The mark is a whole line of its own: a sentence that mentions it counts for nothing.
const FIXED = /^[ \t]*`?fixed-after-narrow:[ \t]*([0-9a-f]{7,40})`?[ \t]*$/gim;

/** Comments and reviews, oldest first. A marker inside a code block (a quoted template, an example) counts for nothing. */
export function reviewItems(view: { comments?: ReviewItem[]; reviews?: ReviewItem[] }): Array<{ body: string; t: string }> {
  return [...(view.comments ?? []), ...(view.reviews ?? [])]
    .map((x, n) => ({ body: withoutCodeBlocks(x.body), t: x.createdAt ?? x.submittedAt ?? '', n }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.n - b.n));
}

/** The independent review of a PR's head, read once for the merge hook and the task view (task 2337): the latest
 * comment or review body with a `reviewed:` (or lumo's) line naming the head, the full sha or a prefix of 7 or more,
 * and the decision after it (none counts as `changes`); after a narrow review that asked for changes, the author's
 * `fixed-after-narrow: <head>`. An owner's or the designer's review does not count. null when nothing names the head;
 * `item` is the comment that decided. */
export function reviewVerdict(view: { headRefOid?: string; comments?: ReviewItem[]; reviews?: ReviewItem[] }):
  { verdict: ReviewDecision; item: { body: string; t: string } } | null {
  const oid = (view.headRefOid ?? '').toLowerCase();
  if (!oid) return null;
  let out: { verdict: ReviewDecision; item: { body: string; t: string } } | null = null;
  let narrow = false; // a narrow review was posted before this item
  for (const it of reviewItems(view).filter((x) => !isSideReview(x.body))) {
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
  }
  return out;
}

/** A `fixed-after-narrow: <head>` line on the PR, counted or not: the merge gate says why it did not count when no
 * narrow review that asked for changes was read before it. */
export function hasFixedAfterNarrow(view: { headRefOid?: string; comments?: ReviewItem[]; reviews?: ReviewItem[] }): boolean {
  const oid = (view.headRefOid ?? '').toLowerCase();
  return !!oid && reviewItems(view).some((it) => [...it.body.matchAll(FIXED)].some((m) => oid.startsWith(m[1]!.toLowerCase())));
}
