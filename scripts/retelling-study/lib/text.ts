/**
 * Word-sequence helpers for duplicate detection (PROTOCOL section 4.2). Tokens come from the book-tally
 * normaliser (Unicode, accents, case, punctuation, whitespace), so quotes and n-grams are comparable.
 */
import { normalize, tokenize } from '../../book-tally/lib/quote';

export function tokensOf(text: string): string[] {
  return tokenize(normalize(text));
}

/** Set of word n-grams, each joined by a single space. Fewer than n tokens gives an empty set. */
export function ngramSet(tokens: readonly string[], n: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= tokens.length; i++) out.add(tokens.slice(i, i + n).join(' '));
  return out;
}

/** |A intersect B| / |A union B|. Two empty sets give 0 (no evidence of sameness). */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const g of small) if (big.has(g)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Containment |A intersect B| / min(|A|, |B|): how much of the SHORTER text is inside the other. Used only to
 * show clips of a longer interview that the frozen Jaccard rule keeps; it never decides a removal.
 * An empty set gives 0.
 */
export function containment(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const min = Math.min(a.size, b.size);
  if (min === 0) return 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const g of small) if (big.has(g)) inter++;
  return inter / min;
}

/**
 * Longest contiguous run of words shared by two token lists that contains at least one n-gram,
 * as text, capped at maxWords. Used only as a short excerpt for the by-hand duplicate check.
 * Returns '' when they share no n-gram.
 */
export function sharedExcerpt(a: readonly string[], b: readonly string[], n: number, maxWords = 30): string {
  if (a.length < n || b.length < n) return '';
  const index = new Map<string, number[]>();
  for (let j = 0; j + n <= b.length; j++) {
    const g = b.slice(j, j + n).join(' ');
    const list = index.get(g);
    if (list) { if (list.length < 8) list.push(j); } else index.set(g, [j]);
  }
  let bestLen = 0;
  let bestStart = -1;
  for (let i = 0; i + n <= a.length; ) {
    const js = index.get(a.slice(i, i + n).join(' '));
    if (!js) { i++; continue; }
    let runLen = 0;
    for (const j of js) {
      let k = 0;
      while (i + k < a.length && j + k < b.length && a[i + k] === b[j + k]) k++;
      if (k > runLen) runLen = k;
    }
    if (runLen > bestLen) { bestLen = runLen; bestStart = i; }
    i += Math.max(1, runLen - n + 1);
  }
  return bestStart < 0 ? '' : a.slice(bestStart, bestStart + Math.min(bestLen, maxWords)).join(' ');
}
