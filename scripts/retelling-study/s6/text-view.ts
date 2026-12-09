/**
 * Readable views of a transcript for the marking page, and "Listen at m:ss" times. Pure; no database.
 *
 * The pipeline works in the NORMALISED transcript (lib/quotes.ts: lower case, no accents, no punctuation, single spaces) and records offsets
 * in it. A person marking needs the words as spoken and punctuated, so this module keeps the original whitespace-separated words ("chunks")
 * and, for every normalised token, which chunk it came from. An offset of the pipeline then maps to a chunk range, and the page can show
 * the original text with the span or quote marked. The mapping is CHECKED: the tokens rebuilt from the chunks must equal the normalised
 * transcript exactly; if they do not (an unusual character), the view falls back to the normalised words (form 'normalized') and says so.
 *
 * Times: nde_vids.raw_timestamped_subtitles holds caption lines with a start second. Round 2 of the duplicate check linked a passage by the
 * first words of it (build.py: the caption line where they begin, minus 3 seconds). Here the same idea, with one addition: when the first
 * words occur more than once in the captions, the occurrence nearest to where the passage sits in the transcript (as a fraction of its
 * length) is taken, instead of always the first one (book-tally's alignTimestamp takes the first).
 */
import { MIN_QUOTE_TOKENS, normalize, tokenize, verifyQuote } from '../lib/quotes';
import type { TimestampedSegment } from '../../book-tally/lib/transcript';

export interface TextView {
  form: 'readable' | 'normalized';
  /** The words as shown (original text split on whitespace; or the normalised tokens in the fallback form). */
  chunks: string[];
  /** Normalised tokens and the chunk each came from. */
  tokens: string[];
  tokChunk: number[];
  /** Character offset of each token in the normalised transcript. */
  tokStart: number[];
  normalized: string;
}

export function buildView(text: string): TextView {
  const normalized = normalize(text);
  const chunks = text.split(/\s+/).filter((c) => c !== '');
  const tokens: string[] = [];
  const tokChunk: number[] = [];
  chunks.forEach((c, ci) => { for (const t of tokenize(normalize(c))) { tokens.push(t); tokChunk.push(ci); } });
  let form: TextView['form'] = 'readable';
  let shown = chunks;
  let toks = tokens;
  let map = tokChunk;
  if (tokens.join(' ') !== normalized) {
    form = 'normalized';
    toks = tokenize(normalized);
    shown = toks;
    map = toks.map((_t, i) => i);
  }
  const tokStart: number[] = [];
  let at = 0;
  for (const t of toks) { tokStart.push(at); at += t.length + 1; }
  return { form, chunks: shown, tokens: toks, tokChunk: map, tokStart, normalized };
}

/** Index of the first token that starts at or after `offset` (tokens.length when none does). */
export function tokenIndexAt(v: TextView, offset: number): number {
  let lo = 0, hi = v.tokStart.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (v.tokStart[mid] < offset) lo = mid + 1; else hi = mid; }
  return lo;
}

const wordsOf = (v: TextView, c0: number, c1Excl: number): string => v.chunks.slice(Math.max(0, c0), Math.max(0, c1Excl)).join(' ');

export interface SpanText {
  /** Words of the span (original count of shown words). */
  words: number;
  /** The span's text; for a long span only its beginning, then `gapWords`, then `tail`. */
  head: string;
  gapWords: number;
  tail: string;
  /** A few words just before and after the span (not part of it). */
  before: string;
  after: string;
  /** Token index of the span's first token, and the number of tokens (for timing). */
  tokFrom: number;
  tokCount: number;
}

export interface SpanOptions { maxWords?: number; headWords?: number; tailWords?: number; contextWords?: number }

/** A normalised-offset span [start, endExcl) as readable text. Long spans keep their first `headWords` and last `tailWords` words. */
export function spanText(v: TextView, start: number, endExcl: number, o: SpanOptions = {}): SpanText {
  const maxWords = o.maxWords ?? 200, headWords = o.headWords ?? 110, tailWords = o.tailWords ?? 70, ctx = o.contextWords ?? 20;
  const tokFrom = tokenIndexAt(v, start);
  const tokTo = Math.max(tokFrom, tokenIndexAt(v, endExcl));
  if (tokTo <= tokFrom) return { words: 0, head: '', gapWords: 0, tail: '', before: '', after: '', tokFrom, tokCount: 0 };
  const c0 = v.tokChunk[tokFrom], c1 = v.tokChunk[tokTo - 1] + 1;
  const n = c1 - c0;
  const before = wordsOf(v, c0 - ctx, c0), after = wordsOf(v, c1, c1 + ctx);
  if (n <= maxWords) return { words: n, head: wordsOf(v, c0, c1), gapWords: 0, tail: '', before, after, tokFrom, tokCount: tokTo - tokFrom };
  return {
    words: n, head: wordsOf(v, c0, c0 + headWords), gapWords: n - headWords - tailWords, tail: wordsOf(v, c1 - tailWords, c1), before, after,
    tokFrom, tokCount: tokTo - tokFrom,
  };
}

export interface QuoteContext {
  before: string;
  /** The transcript's own words of the quote (original punctuation), or the quote as given when it could not be placed. */
  quote: string;
  after: string;
  /** Whether the quote was found where the pipeline said (false: `quote` is the model's text, no context). */
  located: boolean;
  /** Token index of the quote's first token and its token count (for timing); -1 / 0 when not located. */
  tokFrom: number;
  tokCount: number;
}

/**
 * The quote inside about `contextWords` words of its surroundings. `offsetHint` is the normalised offset the pipeline stored; it is trusted only
 * when the normalised quote really sits there on token boundaries, otherwise the first match in the transcript is used (as verifyQuote does).
 */
export function quoteContext(v: TextView, quote: string | null | undefined, offsetHint: number | null | undefined, contextWords = 60): QuoteContext {
  const raw = (quote ?? '').trim();
  const miss: QuoteContext = { before: '', quote: raw, after: '', located: false, tokFrom: -1, tokCount: 0 };
  const nq = normalize(raw);
  const n = tokenize(nq).length;
  if (n === 0) return miss;
  let at: number | null = null;
  if (typeof offsetHint === 'number' && offsetHint >= 0 && v.normalized.startsWith(nq, offsetHint)
    && (offsetHint === 0 || v.normalized[offsetHint - 1] === ' ') && (offsetHint + nq.length === v.normalized.length || v.normalized[offsetHint + nq.length] === ' ')) at = offsetHint;
  else {
    const found = verifyQuote(raw, { normalized: v.normalized });
    if (found.verified) at = found.offset;
  }
  if (at === null) return miss;
  const tokFrom = tokenIndexAt(v, at);
  if (v.tokStart[tokFrom] !== at) return miss;
  const c0 = v.tokChunk[tokFrom], c1 = v.tokChunk[tokFrom + n - 1] + 1;
  const room = Math.max(10, Math.floor((contextWords - (c1 - c0)) / 2));
  return { before: wordsOf(v, c0 - room, c0), quote: wordsOf(v, c0, c1), after: wordsOf(v, c1, c1 + room), located: true, tokFrom, tokCount: n };
}

// ---- Listen links ------------------------------------------------------------------------------------------------------------

const PREFIX_TOKENS = 6;
/** A prefix shorter than this is not matched (a short run of common words would match anywhere). */
export const MIN_TIMING_TOKENS = MIN_QUOTE_TOKENS - 1;

export interface CaptionIndex { tokens: string[]; start: number[] }

/** The caption lines as one token list with, per token, the start second of its caption line. Malformed lines are skipped. */
export function captionIndex(segments: ReadonlyArray<TimestampedSegment> | null | undefined): CaptionIndex | null {
  if (!segments || segments.length === 0) return null;
  const tokens: string[] = [], start: number[] = [];
  for (const s of segments) {
    if (!s || typeof s.text !== 'string' || !Number.isFinite(s.start)) continue;
    for (const t of tokenize(normalize(s.text))) { tokens.push(t); start.push(s.start); }
  }
  return tokens.length === 0 ? null : { tokens, start };
}

/**
 * Seconds to start listening at, for a passage whose first tokens are `prefix` and whose first token is number `tokFrom` of `totalTokens`
 * in the transcript: the start of the caption line holding the nearest occurrence of the prefix (nearest in relative position), minus 3
 * seconds (round 2's lead-in), never below 0. null when the captions are missing or the words are not found.
 */
export function listenSeconds(idx: CaptionIndex | null, prefix: readonly string[], tokFrom: number, totalTokens: number): number | null {
  if (!idx || prefix.length < MIN_TIMING_TOKENS || totalTokens <= 0 || tokFrom < 0) return null;
  const p = prefix.slice(0, PREFIX_TOKENS);
  const want = tokFrom / totalTokens;
  let best = -1, bestGap = Infinity;
  outer: for (let i = 0; i + p.length <= idx.tokens.length; i++) {
    for (let j = 0; j < p.length; j++) if (idx.tokens[i + j] !== p[j]) continue outer;
    const gap = Math.abs(i / idx.tokens.length - want);
    if (gap < bestGap) { best = i; bestGap = gap; }
  }
  if (best < 0) return null;
  return Math.max(0, Math.floor(idx.start[best]) - 3);
}

/** listenSeconds for a token range of a view. */
export function listenAt(idx: CaptionIndex | null, v: TextView, tokFrom: number): number | null {
  if (tokFrom < 0 || tokFrom >= v.tokens.length) return null;
  return listenSeconds(idx, v.tokens.slice(tokFrom, tokFrom + PREFIX_TOKENS), tokFrom, v.tokens.length);
}
