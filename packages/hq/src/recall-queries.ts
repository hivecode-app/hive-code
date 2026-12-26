// The queries of one recall and how a text is scored against them. mcp-company sends the same question in several phrasings
// (`queries`, Hebrew and English) with the first one also in `query`; an older client sends only `query`.

export const MAX_QUERIES = 8;
/**
 * Of each phrasing. Every word is looked for in every text while hq waits, and the client gives up after 3 seconds: 8 phrasings
 * of 25 words over 8MB take 1 to 2. A shift's start searches with everything open for it and does not come through here (primeRecall).
 */
export const MAX_QUERY_WORDS = 25;

export interface WireQueries { queries: string[]; note?: string }

/** The phrasings to search, without repeats and within the limits; `note` says what was left out. */
export function wireQueries(query: unknown, queries: unknown): WireQueries {
  const all = [...new Set([query, ...(Array.isArray(queries) ? queries : [])]
    .filter((q): q is string => typeof q === 'string').map((q) => q.trim()).filter(Boolean))];
  const words = all.slice(0, MAX_QUERIES).map((q) => q.split(/\s+/));
  const notes = [
    ...(all.length > MAX_QUERIES ? [`only the first ${MAX_QUERIES} of ${all.length} queries were searched`] : []),
    ...(words.some((w) => w.length > MAX_QUERY_WORDS) ? [`only the first ${MAX_QUERY_WORDS} words of a longer query were searched`] : []),
  ];
  return { queries: words.map((w) => w.slice(0, MAX_QUERY_WORDS).join(' ')), ...(notes.length ? { note: notes.join('; ') } : {}) };
}

export interface Matcher {
  /** The words of the queries that are in the text; empty = not a result. */
  found(text: string): string[];
  /** The score of each result, given what was found in it and how many texts were looked at. */
  scores(results: readonly string[][], searched: number): number[];
}

/**
 * One query alone scores the number of its words that are in the text (a word said twice counts twice). Several add up, and
 * there a rare word weighs more than a common one, as in l3.ts: else the everyday words of a long first phrasing fill the
 * whole answer, and what only a later phrasing found is pushed out.
 */
export function matcher(queries: readonly string[]): Matcher {
  const words = new Map<string, number>();
  for (const q of queries) for (const t of q.toLowerCase().split(/\s+/)) if (t.length > 1) words.set(t, (words.get(t) ?? 0) + 1);
  return {
    found(text) { const lower = text.toLowerCase(); return [...words.keys()].filter((w) => lower.includes(w)); },
    scores(results, searched) {
      const inTexts = new Map<string, number>();
      for (const r of results) for (const w of r) inTexts.set(w, (inTexts.get(w) ?? 0) + 1);
      const weight = (w: string) => { const n = inTexts.get(w)!; return queries.length > 1 ? Math.log(1 + (searched - n + 0.5) / (n + 0.5)) : 1; };
      return results.map((r) => Math.round(r.reduce((sum, w) => sum + words.get(w)! * weight(w), 0) * 1000) / 1000);
    },
  };
}
