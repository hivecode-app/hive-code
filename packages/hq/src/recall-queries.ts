// The queries of one recall and how a text is scored against them. mcp-company sends the same question in several phrasings
// (`queries`, Hebrew and English) with the first one also in `query`; an older client sends only `query`.

export const MAX_QUERIES = 8;
/** Of each phrasing. A shift's start searches with everything open for it and does not come through here (primeRecall). */
export const MAX_QUERY_CHARS = 1000;

export interface WireQueries { queries: string[]; note?: string }

/** The phrasings to search, without repeats and within the limits; `note` says what was left out. */
export function wireQueries(query: unknown, queries: unknown): WireQueries {
  const all = [...new Set([query, ...(Array.isArray(queries) ? queries : [])]
    .filter((q): q is string => typeof q === 'string').map((q) => q.trim()).filter(Boolean))];
  const long = all.slice(0, MAX_QUERIES).some((q) => q.length > MAX_QUERY_CHARS);
  const notes = [
    ...(all.length > MAX_QUERIES ? [`only the first ${MAX_QUERIES} of ${all.length} queries were searched`] : []),
    ...(long ? [`a query over ${MAX_QUERY_CHARS} characters was searched by its start`] : []),
  ];
  return {
    queries: all.slice(0, MAX_QUERIES).map((q) => (q.length > MAX_QUERY_CHARS ? q.slice(0, MAX_QUERY_CHARS).replace(/\S+$/, '').trim() || q.slice(0, MAX_QUERY_CHARS) : q)),
    ...(notes.length ? { note: notes.join('; ') } : {}),
  };
}

export interface Scorer {
  /** 0 = no word of any query is in the text. */
  score(text: string): number;
  /** Whether a word of any query is in the line. */
  hits(line: string): boolean;
}

/** The scores of the queries add up, as in l3.ts: one point for each word of each query that is in the text. */
export function scorer(queries: readonly string[]): Scorer {
  const words = new Map<string, number>();
  for (const q of queries) for (const t of q.toLowerCase().split(/\s+/)) if (t.length > 1) words.set(t, (words.get(t) ?? 0) + 1);
  return {
    score(text) {
      const lower = text.toLowerCase();
      let n = 0;
      for (const [w, times] of words) if (lower.includes(w)) n += times;
      return n;
    },
    hits(line) { const lower = line.toLowerCase(); return [...words.keys()].some((w) => lower.includes(w)); },
  };
}
