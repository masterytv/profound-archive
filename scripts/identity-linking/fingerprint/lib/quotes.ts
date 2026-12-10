/**
 * Quote checking for identity-linking answers (PLAN.md §5.4). Pure: no database, no API.
 *
 * Port, so the two copies can be compared later:
 *  - exact matching and normalisation: scripts/book-tally/lib/quote.ts (imported, not copied);
 *  - the tolerant rule: scripts/retelling-study/s4/v3-logic.ts (placeStart, dropFillers, bestPlaces) and the
 *    S4V3.startTolerance values in scripts/retelling-study/lib/config.ts, both at commit 2a7678c on
 *    claude/intelligent-gates-9pfm8m. The algorithm is unchanged; what differs is what "own text" and "other text"
 *    are: here own = the experiencer's tiled span of one video, other = the rest of that video's transcript.
 *
 * Outcomes per quote (il_quotes.match): exact | tolerant | outside_span | failed.
 *  - exact: the normalised quote is a whole-token run inside the allowed span(s).
 *  - tolerant: not exact, but at least 8 words (5 after fillers), at most max(1, floor(10%)) word edits from ONE place
 *    in the allowed span(s), and strictly closer than anywhere in the competing text.
 *  - outside_span: found exactly (or tolerantly) only outside the allowed span(s): someone else's words.
 *  - failed: anything else (empty, too short, not found, or more than one equally good place).
 */
import { normalize, prepareTranscript, verifyQuote, type NormalizedTranscript } from '../../../book-tally/lib/quote';

export const QUOTE_RULE_VERSION = 'il-quote-v1';

export const TOLERANCE = Object.freeze({
  minQuoteWords: 8,
  minWordsAfterFillers: 5,
  maxDiffShare: 0.1,
  fillers: Object.freeze(['uh', 'um', 'like', 'so', 'then', 'just', 'literally', 'now']),
  fillerPairs: Object.freeze([['you', 'know'], ['i', 'mean']] as const),
});

export interface Span { start: number; endExcl: number }

export type QuoteMatch = 'exact' | 'tolerant' | 'outside_span' | 'failed';

export interface QuoteCheck {
  match: QuoteMatch;
  /** Normalised offset of the match (exact or tolerant, or where it was found outside the span), else null. */
  offset: number | null;
  /** Word edits of a tolerant match (0 for exact), else null. */
  wordEdits: number | null;
  /** Why it failed, for counting only. */
  reason?: 'empty' | 'too_short' | 'not_found' | 'not_unique';
}

interface Tok { t: string; at: number }

/** Every token of the normalised transcript with its offset. */
export function tokensOf(nt: NormalizedTranscript): Tok[] {
  const text = nt.normalized;
  const all: Tok[] = [];
  for (let j = 0, i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === ' ') {
      if (i > j) all.push({ t: text.slice(j, i), at: j });
      j = i + 1;
    }
  }
  return all;
}

export function dropFillers<T extends { t: string }>(xs: readonly T[]): T[] {
  const one = new Set<string>(TOLERANCE.fillers);
  const out: T[] = [];
  for (let i = 0; i < xs.length; i++) {
    if (i + 1 < xs.length && TOLERANCE.fillerPairs.some(([x, y]) => xs[i].t === x && xs[i + 1].t === y)) { i++; continue; }
    if (one.has(xs[i].t)) continue;
    out.push(xs[i]);
  }
  return out;
}

/** Best (lowest word edit distance) places of `q` in `toks`, any start and end: every [from, to] token range at that cost. */
export function bestPlaces(q: readonly string[], toks: readonly Tok[]): { cost: number; places: Array<[number, number]> } {
  const n = q.length;
  let D = Array.from({ length: n + 1 }, (_, i) => i), S = new Array<number>(n + 1).fill(0);
  let cost = Number.POSITIVE_INFINITY;
  let places: Array<[number, number]> = [];
  for (let j = 0; j < toks.length; j++) {
    const D2 = new Array<number>(n + 1), S2 = new Array<number>(n + 1);
    D2[0] = 0; S2[0] = j + 1;
    for (let i = 1; i <= n; i++) {
      let c = D[i - 1] + (q[i - 1] === toks[j].t ? 0 : 1), st = S[i - 1];
      if (D[i] + 1 < c) { c = D[i] + 1; st = S[i]; }
      if (D2[i - 1] + 1 < c) { c = D2[i - 1] + 1; st = S2[i - 1]; }
      D2[i] = c; S2[i] = st;
    }
    D = D2; S = S2;
    if (D[n] < cost) { cost = D[n]; places = []; }
    if (D[n] === cost && S[n] <= j) places.push([S[n], j]);
  }
  return { cost, places };
}

const inSpans = (start: number, end: number, spans: readonly Span[]) => spans.some((s) => start >= s.start && end <= s.endExcl);

/** Complement of `spans` within [0, len). */
export function complement(spans: readonly Span[], len: number): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  let at = 0;
  for (const s of sorted) {
    if (s.start > at) out.push({ start: at, endExcl: s.start });
    at = Math.max(at, s.endExcl);
  }
  if (at < len) out.push({ start: at, endExcl: len });
  return out;
}

/** Exact occurrences (normalised offsets) of a normalised quote at token boundaries. */
function exactOffsets(nq: string, nt: NormalizedTranscript): number[] {
  const hay = ' ' + nt.normalized + ' ';
  const needle = ' ' + nq + ' ';
  const out: number[] = [];
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

export interface PreparedText { nt: NormalizedTranscript; toks: Tok[] }

export function prepare(text: string): PreparedText {
  const nt = prepareTranscript(text);
  return { nt, toks: tokensOf(nt) };
}

function spanToks(p: PreparedText, spans: readonly Span[]): Tok[][] {
  return spans.map((sp) => dropFillers(p.toks.filter((x) => x.at >= sp.start && x.at + x.t.length <= sp.endExcl)));
}

/**
 * Checks one quote against the allowed spans of one transcript. With `tolerant: false` only exact matches count
 * (outside_span still reported). `spans` empty means nothing is allowed (every find is outside_span).
 */
export function checkQuote(quote: string | null | undefined, p: PreparedText, spans: readonly Span[], o: { tolerant?: boolean } = {}): QuoteCheck {
  const ex = verifyQuote(quote, p.nt);
  if (ex.reason === 'empty') return { match: 'failed', offset: null, wordEdits: null, reason: 'empty' };
  if (ex.reason === 'too_short') return { match: 'failed', offset: null, wordEdits: null, reason: 'too_short' };
  const len = p.nt.normalized.length;
  if (ex.verified) {
    const offs = exactOffsets(ex.normalizedQuote, p.nt);
    const inside = offs.find((at) => inSpans(at, at + ex.normalizedQuote.length, spans));
    if (inside !== undefined) return { match: 'exact', offset: inside, wordEdits: 0 };
    return { match: 'outside_span', offset: offs[0] ?? null, wordEdits: 0 };
  }
  if (o.tolerant === false) return { match: 'failed', offset: null, wordEdits: null, reason: 'not_found' };

  const raw = normalize(quote ?? '').split(' ').filter((x) => x !== '');
  const q = dropFillers(raw.map((t) => ({ t }))).map((x) => x.t);
  if (raw.length < TOLERANCE.minQuoteWords || q.length < TOLERANCE.minWordsAfterFillers) {
    return { match: 'failed', offset: null, wordEdits: null, reason: 'too_short' };
  }
  const maxD = Math.max(1, Math.floor(TOLERANCE.maxDiffShare * q.length));
  const own = spanToks(p, spans);
  const other = spanToks(p, complement(spans, len));
  let best = Number.POSITIVE_INFINITY;
  let cands: Array<{ span: number; from: number; to: number }> = [];
  own.forEach((toks, span) => {
    const r = bestPlaces(q, toks);
    if (r.cost < best) { best = r.cost; cands = []; }
    if (r.cost === best) for (const [from, to] of r.places) cands.push({ span, from, to });
  });
  const otherBest = other.length ? Math.min(...other.map((toks) => bestPlaces(q, toks).cost)) : Number.POSITIVE_INFINITY;
  if (best > maxD || cands.length === 0) {
    // not close enough inside; report outside_span when it is close enough elsewhere (someone else's words)
    if (otherBest <= maxD) return { match: 'outside_span', offset: null, wordEdits: otherBest };
    return { match: 'failed', offset: null, wordEdits: null, reason: 'not_found' };
  }
  // one place only: the best windows must all overlap (a window one word longer or shorter at the same spot is the same place)
  cands.sort((x, y) => x.span - y.span || x.from - y.from);
  let reach = cands[0].to;
  for (const c of cands.slice(1)) {
    if (c.span !== cands[0].span || c.from > reach) return { match: 'failed', offset: null, wordEdits: null, reason: 'not_unique' };
    reach = Math.max(reach, c.to);
  }
  // strictly closer than anywhere in the competing text
  if (otherBest < best) return { match: 'outside_span', offset: null, wordEdits: otherBest };
  if (otherBest === best) return { match: 'failed', offset: null, wordEdits: null, reason: 'not_unique' };
  const pick = [...cands].sort((x, y) => Math.abs(x.to - x.from + 1 - q.length) - Math.abs(y.to - y.from + 1 - q.length) || x.from - y.from)[0];
  return { match: 'tolerant', offset: own[pick.span][pick.from].at, wordEdits: best };
}

// ---- span tiling (tiled-v1, as in the Retelling Study) ----------------------------------------------------------------

export interface StartPlacement { speakerIdx: number; at: number | null; how: QuoteMatch }

/**
 * Places each told experiencer's start quote in the whole transcript (exact, else tolerant with the rest of the
 * transcript as competing text, i.e. unique in the video), then tiles: a span runs from that start to the next
 * placed start (or the end). Experiencers whose start cannot be placed get no span (null).
 */
export function tileSpans(starts: ReadonlyArray<{ speakerIdx: number; quote: string | null }>, p: PreparedText): { placements: StartPlacement[]; spans: Map<number, Span | null> } {
  const whole: Span[] = [{ start: 0, endExcl: p.nt.normalized.length }];
  const placements = starts.map((s) => {
    const c = checkQuote(s.quote, p, whole);
    const at = c.match === 'exact' || c.match === 'tolerant' ? c.offset : null;
    return { speakerIdx: s.speakerIdx, at, how: at === null ? ('failed' as const) : c.match };
  });
  const placed = placements.filter((x) => x.at !== null).sort((a, b) => (a.at as number) - (b.at as number));
  const spans = new Map<number, Span | null>();
  for (const s of starts) spans.set(s.speakerIdx, null);
  placed.forEach((x, i) => {
    const end = i + 1 < placed.length ? (placed[i + 1].at as number) : p.nt.normalized.length;
    spans.set(x.speakerIdx, { start: x.at as number, endExcl: Math.max(end, x.at as number) });
  });
  return { placements, spans };
}
