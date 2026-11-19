// The review comment that skills/reviewer posts on a PR, read in one place: the merge hook (packages/hooks/src/merge.ts)
// and the task view (packages/hq/src/task-product.ts). The skill writes the form below; this reads it and the forms
// reviewers actually write next to it (task 2225: a narrow review on shop#58 had a heading in each language and
// `**החלטה: שינויים**`, and the merge gate did not see it).
//
//   ## Independent review · <name>        (or `## Narrow review · <name>`; one heading line, or one per language)
//   reviewed: <headRefOid>
//
//   **Decision: approve**                 (or changes; `**החלטה: …**`, and אישור / שינויים, count the same)

export type ReviewDecision = 'approve' | 'changes';

// A whole line only: a sentence that quotes the marker must not count. `**Decision: approve**` or `**Decision:** approve`.
const DECISION = /^\*\*(?:החלטה|decision):(?:[ \t]*(approve|changes|אישור|שינויים)\*\*|\*\*[ \t]*(approve|changes|אישור|שינויים))[ \t]*$/im;
const WORD: Record<string, ReviewDecision> = { approve: 'approve', changes: 'changes', 'אישור': 'approve', 'שינויים': 'changes' };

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
 * heading), and the line right after them is `reviewed: <sha>`. A quoted template or a mention inside text is not one. */
export function isNarrowReview(body: string | null | undefined): boolean {
  const lines = (body ?? '').replace(/\r/g, '').trimStart().split('\n');
  let i = 0; let narrow = false;
  while (i < lines.length && /^##(?!#)/.test(lines[i]!)) { if (NARROW_HEADING.test(lines[i]!)) narrow = true; i++; }
  return narrow && /^reviewed:[ \t]*[0-9a-f]{7,40}[ \t]*$/i.test(lines[i] ?? '');
}

const OTHER_HEADING = /^##(?!#)[ \t]*(?:owner review\b|סקירת בעלים(?![֐-׿])|design review\b|סקירת עיצוב(?![֐-׿]))/i;
const OWNER_HEADING = /^##(?!#)[ \t]*(?:owner review\b|סקירת בעלים(?![֐-׿]))/i;

/** The heading lines a comment opens with (`##`, one per language at most). */
function headings(body: string | null | undefined): string[] {
  const lines = (body ?? '').replace(/\r/g, '').trimStart().split('\n');
  const out: string[] = [];
  for (const l of lines) { if (!/^##(?!#)/.test(l)) break; out.push(l); }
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
