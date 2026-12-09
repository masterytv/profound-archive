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

export interface CaptionIndex { tokens: string[]; start: number[]; /** end second of each token's caption line (start + duration) */ end: number[] }

/** The caption lines as one token list with, per token, the start second of its caption line. Malformed lines are skipped. */
export function captionIndex(segments: ReadonlyArray<TimestampedSegment> | null | undefined): CaptionIndex | null {
  if (!segments || segments.length === 0) return null;
  const tokens: string[] = [], start: number[] = [], end: number[] = [];
  for (const s of segments) {
    if (!s || typeof s.text !== 'string' || !Number.isFinite(s.start)) continue;
    const e = s.start + (Number.isFinite(s.duration) && s.duration > 0 ? s.duration : 0);
    for (const t of tokenize(normalize(s.text))) { tokens.push(t); start.push(s.start); end.push(e); }
  }
  return tokens.length === 0 ? null : { tokens, start, end };
}

/** Index in the captions of the occurrence of `p` nearest (in relative position) to `want` (0..1); -1 when there is none. */
function nearestOccurrence(idx: CaptionIndex, p: readonly string[], want: number): number {
  let best = -1, bestGap = Infinity;
  outer: for (let i = 0; i + p.length <= idx.tokens.length; i++) {
    for (let j = 0; j < p.length; j++) if (idx.tokens[i + j] !== p[j]) continue outer;
    const gap = Math.abs(i / idx.tokens.length - want);
    if (gap < bestGap) { best = i; bestGap = gap; }
  }
  return best;
}

/**
 * Seconds to start listening at, for a passage whose first tokens are `prefix` and whose first token is number `tokFrom` of `totalTokens`
 * in the transcript: the start of the caption line holding the nearest occurrence of the prefix (nearest in relative position), minus 3
 * seconds (round 2's lead-in), never below 0. null when the captions are missing or the words are not found.
 */
export function listenSeconds(idx: CaptionIndex | null, prefix: readonly string[], tokFrom: number, totalTokens: number): number | null {
  if (!idx || prefix.length < MIN_TIMING_TOKENS || totalTokens <= 0 || tokFrom < 0) return null;
  const best = nearestOccurrence(idx, prefix.slice(0, PREFIX_TOKENS), tokFrom / totalTokens);
  if (best < 0) return null;
  return Math.max(0, Math.floor(idx.start[best]) - 3);
}

/**
 * Seconds at which a passage of `tokCount` tokens starting at token `tokFrom` of the view ends: the end of the caption line holding the last
 * words of it (the nearest occurrence of its last up to 6 tokens, as for the start). null when the captions are missing or the words are not found.
 */
export function listenEndSeconds(idx: CaptionIndex | null, v: TextView, tokFrom: number, tokCount: number): number | null {
  if (!idx || tokFrom < 0 || tokCount <= 0 || tokFrom + tokCount > v.tokens.length) return null;
  const n = Math.min(PREFIX_TOKENS, tokCount);
  if (n < MIN_TIMING_TOKENS) return null;
  const from = tokFrom + tokCount - n;
  const best = nearestOccurrence(idx, v.tokens.slice(from, from + n), from / v.tokens.length);
  if (best < 0) return null;
  return Math.ceil(idx.end[best + n - 1]);
}

/** listenSeconds for a token range of a view. */
export function listenAt(idx: CaptionIndex | null, v: TextView, tokFrom: number): number | null {
  if (tokFrom < 0 || tokFrom >= v.tokens.length) return null;
  return listenSeconds(idx, v.tokens.slice(tokFrom, tokFrom + PREFIX_TOKENS), tokFrom, v.tokens.length);
}

// ---- anchors, the fallback for a passage whose words are not found, and time codes for the full-transcript view -------------------------

/** A caption line matched into the transcript: the token it starts at and its start second. */
export interface Anchor { tok: number; sec: number }

/**
 * Caption lines placed in the transcript, about every `everySec` seconds: the first words of a caption line are matched against the transcript
 * (nearest occurrence in relative position, never going backwards); a line whose words are not found is skipped, so no anchor is guessed.
 */
export function captionAnchors(idx: CaptionIndex | null, v: TextView, everySec = 30): Anchor[] {
  if (!idx || v.tokens.length === 0) return [];
  const positions = new Map<string, number[]>();
  v.tokens.forEach((t, j) => { const l = positions.get(t); if (l) l.push(j); else positions.set(t, [j]); });
  const out: Anchor[] = [];
  let lastTok = -1, lastSec = -Infinity;
  for (let i = 0; i < idx.tokens.length; i++) {
    if (i > 0 && idx.start[i] === idx.start[i - 1]) continue;                         // only the first token of a caption line
    if (lastTok >= 0 && idx.start[i] - lastSec < everySec) continue;
    const p = idx.tokens.slice(i, i + PREFIX_TOKENS);
    if (p.length < MIN_TIMING_TOKENS) break;
    const want = (i / idx.tokens.length) * v.tokens.length;
    let best = -1, bestGap = Infinity;
    for (const j of positions.get(p[0]) ?? []) {
      if (j <= lastTok || j + p.length > v.tokens.length) continue;
      let ok = true;
      for (let k = 1; k < p.length; k++) if (v.tokens[j + k] !== p[k]) { ok = false; break; }
      if (ok && Math.abs(j - want) < bestGap) { best = j; bestGap = Math.abs(j - want); }
    }
    if (best < 0) continue;
    out.push({ tok: best, sec: Math.max(0, Math.floor(idx.start[i])) });
    lastTok = best; lastSec = idx.start[i];
  }
  return out;
}

/**
 * Approximate "listen at" for a passage whose own words were not found in the captions: the nearest anchor at or before its first token,
 * minus the same 3 seconds of lead-in, so the link lands before the passage, never after it (the passage starts at most one anchor gap later).
 * Before the first anchor: second 0. null when there are no anchors, and null (no time code rather than a wrong one) when the anchor used
 * carries a later second than the anchor after it: anchors out of order mean one was matched at the wrong place.
 */
export function approxStartSeconds(anchors: readonly Anchor[], tokFrom: number): number | null {
  if (anchors.length === 0 || tokFrom < 0) return null;
  let sec = 0, k = -1;
  for (let i = 0; i < anchors.length; i++) { if (anchors[i].tok <= tokFrom) { sec = anchors[i].sec; k = i; } else break; }
  if (k >= 0 && k + 1 < anchors.length && anchors[k].sec > anchors[k + 1].sec) return null;
  return Math.max(0, sec - 3);
}

/**
 * Approximate end of a passage whose last token is `tokLast`: the start of the first anchor after it (the passage ended before that line began,
 * give or take the line itself), else `videoEnd` (the end of the last caption line). Never before the true end.
 */
export function approxEndSeconds(anchors: readonly Anchor[], tokLast: number, videoEnd: number | null): number | null {
  for (const a of anchors) if (a.tok > tokLast) return a.sec;
  return videoEnd === null ? null : Math.ceil(videoEnd);
}

/** The end second of the last caption line (null without captions). */
export const captionsEnd = (idx: CaptionIndex | null): number | null => (idx ? idx.end[idx.end.length - 1] : null);

/** [character offset in the readable text (chunks joined by one space), second | null]: where each paragraph of the transcript view starts. */
export type TranscriptMark = [number, number | null];

/**
 * Paragraph starts for the full-transcript view. With captions: one at each anchor (about every `everySec` seconds). Without captions: a paragraph
 * every `plainWords` words and no time.
 */
export function transcriptMarks(idx: CaptionIndex | null, v: TextView, opts: { everySec?: number; plainWords?: number } = {}): TranscriptMark[] {
  const plainWords = opts.plainWords ?? 100;
  const chunkAt: number[] = [];
  let at = 0;
  for (const c of v.chunks) { chunkAt.push(at); at += c.length + 1; }
  if (v.chunks.length === 0) return [];
  const marks: TranscriptMark[] = [];
  if (!idx) {
    for (let c = 0; c < v.chunks.length; c += plainWords) marks.push([chunkAt[c], null]);
    return marks;
  }
  let lastOffset = -1;
  for (const a of captionAnchors(idx, v, opts.everySec ?? 30)) {
    const offset = chunkAt[v.tokChunk[a.tok]];
    if (offset <= lastOffset) continue;
    marks.push([offset, a.sec]);
    lastOffset = offset;
  }
  if (marks.length === 0 || marks[0][0] > 0) marks.unshift([0, null]);                // text before the first matched caption line has no time
  return marks;
}

/**
 * The time of a passage on the page, per video: shared by the pilot (s6) and the full-run audit (s8b) builders.
 *   timeAt:  exact (the caption line holding its first words), else, for a video that has caption times, approximate (the nearest matched caption line
 *            before it: the link lands before the passage); null when the video has no caption times at all.
 *   endAt:   when the passage ends (exact from its last words, else the next matched caption line), only if not before where it starts.
 */
export function makeTimeCoder(view: (videoId: string) => TextView, captions: ReadonlyMap<string, CaptionIndex | null>) {
  const anchorCache = new Map<string, Anchor[]>();
  const anchorsOf = (v: string): Anchor[] => { let a = anchorCache.get(v); if (!a) { a = captionAnchors(captions.get(v) ?? null, view(v)); anchorCache.set(v, a); } return a; };
  const hasTimes = (v: string): boolean => captions.get(v) !== null && captions.get(v) !== undefined;
  const timeAt = (v: string, tokFrom: number): { t: number; approx: boolean } | null => {
    if (tokFrom < 0 || !hasTimes(v)) return null;
    const exact = listenAt(captions.get(v) ?? null, view(v), tokFrom);
    if (exact !== null) return { t: exact, approx: false };
    const t = approxStartSeconds(anchorsOf(v), tokFrom);
    return t === null ? null : { t, approx: true };
  };
  const timeFields = (x: { t: number; approx: boolean } | null) => ({ listen_t: x ? x.t : null, ...(x?.approx ? { t_approx: true } : {}) });
  const endAt = (v: string, t: { tokFrom: number; tokCount: number }, start: { t: number } | null): { t: number; approx: boolean } | null => {
    if (!start || !hasTimes(v)) return null;
    const e = listenEndSeconds(captions.get(v) ?? null, view(v), t.tokFrom, t.tokCount);
    if (e !== null) return e >= start.t ? { t: e, approx: false } : null;
    const f = approxEndSeconds(anchorsOf(v), t.tokFrom + t.tokCount - 1, captionsEnd(captions.get(v) ?? null));
    return f !== null && f >= start.t ? { t: f, approx: true } : null;
  };
  return { hasTimes, timeAt, timeFields, endAt };
}
