/**
 * SET_PIECE (PROTOCOL section 6e): a passage of 12 or more words repeated almost word for word across a
 * person's tellings. Found by code, not AI; the direct measure of rehearsal.
 *
 * "Almost word for word" is implemented as: identical after the book-tally normalisation (case,
 * punctuation, accents, apostrophes and whitespace ignored). One changed word breaks a run, which is
 * conservative (it can only under-count rehearsal).
 *
 * IMPORTANT: run this on the EXPERIENCER's speech only (after S2 separates the speakers), never on whole
 * transcripts, or interviewer boilerplate (intros, outros, sponsor reads) would count as the person's
 * set pieces. S1 does not run it; this is the function S2+ will call.
 */
import { SET_PIECE_MIN_WORDS } from './config';
import { tokensOf } from './text';

export interface SetPieceInput {
  id: string;
  /** The experiencer's speech in this telling. */
  text: string;
}

export interface SetPieceRun {
  /** Token offset in the normalised telling. */
  start: number;
  /** Words in the run (>= minWords). */
  length: number;
  /** Other tellings in which at least one of the run's n-grams also occurs. */
  matchedIn: string[];
}

export interface TellingSetPieces {
  id: string;
  tokens: number;
  /** Words of this telling inside any repeated run. */
  coveredTokens: number;
  /** coveredTokens / tokens (0 when empty): the rehearsal share. */
  share: number;
  runs: SetPieceRun[];
}

export function findSetPieces(tellings: readonly SetPieceInput[], minWords: number = SET_PIECE_MIN_WORDS): TellingSetPieces[] {
  if (minWords < 2) throw new Error('minWords must be at least 2');
  const toks = tellings.map((t) => tokensOf(t.text));
  // n-gram -> indices of tellings that contain it
  const where = new Map<string, Set<number>>();
  toks.forEach((tk, i) => {
    for (let p = 0; p + minWords <= tk.length; p++) {
      const g = tk.slice(p, p + minWords).join(' ');
      let s = where.get(g);
      if (!s) where.set(g, (s = new Set()));
      s.add(i);
    }
  });
  return tellings.map((t, i) => {
    const tk = toks[i];
    const covered = new Array<boolean>(tk.length).fill(false);
    const matches = new Array<Set<number> | null>(tk.length).fill(null);
    for (let p = 0; p + minWords <= tk.length; p++) {
      const s = where.get(tk.slice(p, p + minWords).join(' '))!;
      if (s.size < 2) continue;
      for (let q = p; q < p + minWords; q++) {
        covered[q] = true;
        const m = (matches[q] ??= new Set());
        for (const j of s) if (j !== i) m.add(j);
      }
    }
    const runs: SetPieceRun[] = [];
    for (let q = 0; q < tk.length; ) {
      if (!covered[q]) { q++; continue; }
      const start = q;
      const others = new Set<number>();
      while (q < tk.length && covered[q]) { matches[q]!.forEach((j) => others.add(j)); q++; }
      runs.push({ start, length: q - start, matchedIn: [...others].sort((a, b) => a - b).map((j) => tellings[j].id) });
    }
    const coveredTokens = runs.reduce((n, r) => n + r.length, 0);
    return { id: t.id, tokens: tk.length, coveredTokens, share: tk.length === 0 ? 0 : coveredTokens / tk.length, runs };
  });
}
