// Query shape and SERP overlap checks for web_search (sites/web-search.ts,
// sites/bing-search.ts, web-api.ts): complex boolean queries degrade on Bing,
// and an off-topic SERP fallback must not trigger page reads or Haiku calls.

const SITE_OP = /(?:^|\s)(?:site|inurl|intitle|filetype):\S+/gi;
export const COMPLEX_BOOLEAN_QUERY = /\([^)]*\bOR\b[^)]*\)/;

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "how", "why",
  "when", "where", "who", "are", "was", "were", "about", "into", "over",
  "after", "before", "between", "under", "again", "then", "once", "here",
  "there", "all", "any", "both", "each", "few", "more", "most", "other",
  "some", "such", "only", "own", "same", "than", "too", "very", "can",
  "will", "just", "should", "now", "best", "new", "top", "list", "guide",
  "review", "price", "cost", "news", "latest", "vs",
]);

export function isComplexBooleanQuery(query: string): boolean {
  return COMPLEX_BOOLEAN_QUERY.test(query) || (query.match(/\bOR\b/g)?.length ?? 0) >= 2;
}

export function simplifyForBing(query: string): string {
  if (!isComplexBooleanQuery(query)) return query;
  const simplified = query
    .replace(/[()]/g, " ")
    .replace(/\b(?:OR|AND)\b/g, " ")
    .replace(/"/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 10)
    .join(" ");
  return simplified || query.trim();
}

export function queryTerms(query: string): string[] {
  const cleaned = query
    .replace(SITE_OP, " ")
    .replace(/\b(?:OR|AND|NOT)\b/g, " ")
    .toLowerCase();
  const words = cleaned.match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((w) => w.length >= 3 && !/^(?:19|20)\d\d$/.test(w) && !STOPWORDS.has(w)))];
}

export function resultsOverlapQuery(
  query: string,
  results: { title: string; url: string; snippet: string }[],
): boolean {
  const terms = queryTerms(query);
  if (terms.length < 2 || results.length === 0) return true;
  return results.slice(0, 5).some((r) => {
    const hay = `${r.title} ${r.snippet} ${r.url}`.toLowerCase();
    return terms.some((term) => hay.includes(term));
  });
}
