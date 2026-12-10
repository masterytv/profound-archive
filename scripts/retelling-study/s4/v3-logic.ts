/**
 * S4 align-v3, the pure core (owner decision 2026-12-09, arm H; research/retelling-study/S4-FIX-DESIGN.md; lib/config.ts S4V3). No database,
 * no API. One pair of tellings goes through a chain of steps, each its own run (s4/v3-stage.ts):
 *
 *   1 map      same-event verdict, and the story parts with a START quote in each telling (or null: that telling does not cover the part).
 *              map-v2 rules (build note 25): a start quote is placed exactly, else by a recorded tolerant match (S4V3.startTolerance); one
 *              that stays unplaced makes that part's start UNKNOWN in that telling: its details fall in the part before, and the other
 *              telling's unpaired details in that part are invalid 'coverage_unknown' rows (never NOT_COVERED / OMITTED / NEW). The answer
 *              is bad (retried) only when more than 20% of its starts stay unplaced; the last answer after the retries is used the same way.
 *              map-v1 runs keep their rules: exact starts only, one unverified start makes the answer bad, and in the last answer after
 *              the retries that part counts as not covered. Part labels naming a year or the order of the tellings make the answer bad. Code assigns every detail to a part by its own S3 quote offset; a part with more than 40
 *              details on one side is split by code at quote offsets into units (both sides into the same number of units, never by type).
 *   2 parts    one request per unit with details on both sides: one-to-one pairs (CONSISTENT / SIMILAR / CONTRADICTORY), OTHER (repeat /
 *              correction with the id of the earlier detail, checked by code; aside without one) and unmatched. A detail in none of the
 *              three makes the answer bad (retried); in the last answer it is an invalid 'detail_not_accounted' row, never a change code.
 *   4 contra-1 one request per CONTRADICTORY of step 2 (RT_MODEL_CONTRA), and the answer RECODES the pair (§13 row): keep stays
 *              CONTRADICTORY, similar -> SIMILAR with its subtype, consistent -> CONSISTENT, not_same -> both details unpaired (step 3 may
 *              not pair them again). EVERY step-2 / step-3 CONTRADICTORY still goes to the owner's review with step 4's answer and result,
 *              and an owner-confirmed one counts as CONTRADICTORY in S7 whatever step 4 made of it (s4/v3-review.ts).
 *   3 propose  details still unpaired in unit k of one telling against the unpaired ones of units k-1, k, k+1 of the other (chunks of 30):
 *              possible matches only. Code drops unknown ids, pairs step 4 called not_same, and, by ONE conflict rule, every proposal of a
 *              detail proposed with more than one partner; a step-2 pair always wins (only unpaired details are shown).
 *     code     the remaining proposals, listed one by one ("A3 and B5") with both details' quotes and context (chunks of 10); the model
 *              decides each (a pair, or both ids under unmatched); only proposed pairs count. A pair found this way takes the story part
 *              of the EARLIER telling's detail.
 *   4 contra-2 as contra-1, for the CONTRADICTORY of the code step (not_same: both details coded by coverage; no further step).
 *   compose    the final rt_alignments rows (judgement row + one row per alignable detail), all at attempt 1.
 *
 * Blinding as align-v2: one recorded A/B coin per pair (assignmentSwapped) for every step; the model never sees the part (NDE / BACKSTORY),
 * the order or a date; every text it sees is the experiencer-only transcript (s4/logic.ts experiencerText), context included (located at
 * the detail's own occurrence of its quote; not found: no context, counted, pair flagged).
 * Everything here works in the MODEL's labelling; rows are moved to the stored labelling (a = earlier) by toStored at the end.
 *
 * Failure rules (design §2, "When a step fails"; a failed step never turns into "changed"):
 *   map fails          the pair is excluded and counted (its judgement row carries the error, like an unverified verdict)
 *   a parts request    its details are invalid 'detail_not_aligned' rows, never ONLY_A / ONLY_B; the pair stays in
 *   propose / code     the pair keeps its step-2 rows and is flagged and counted
 *   contra             CONTRADICTORY is kept and goes to review (it does anyway)
 */
import { S4V3 } from '../lib/config';
import { wordCount } from '../lib/hash';
import { normalize } from '../lib/quotes';
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import type { NormalizedTranscript } from '../lib/quotes';
import { buildView, quoteContext, tokenIndexAt, type TextView } from '../s6/text-view';
import { SAME_EVENT_UNVERIFIED, storedCode, storedSubtype, toStored, verifyQuoteInSpans, type ChangeCode, type ParsedAlignment, type SameEvent, type SimilarSubtype, type Span } from './logic';

// ---- pair data -------------------------------------------------------------------------------------------------------

export interface V3Detail {
  /** rt_details.id */
  id: number;
  /** 'A3' / 'B7': pair-wide, in the order of the quote in that telling (a lower number comes earlier) */
  label: string;
  /** code only, never shown */
  part: 'NDE' | 'BACKSTORY';
  text: string;
  quote: string;
  /** normalised offset of the quote inside the experiencer's (merged) spans; null when it is in none (the detail cannot be placed) */
  offset: number | null;
  /** about S4V3.contextWords words of the experiencer-only text either side of the quote, at the detail's OWN occurrence of it */
  before: string;
  after: string;
  /** false: that occurrence could not be found in the experiencer-only text; no context is shown (counted, and the pair is flagged) */
  contextLocated: boolean;
}

export interface V3Side { video: string; nt: NormalizedTranscript; spans: Span[]; details: V3Detail[] }

export interface V3Pair {
  idx: number;
  pair_id: string;
  person_code: string;
  kind: 'consecutive' | 'first_last';
  /** stored labelling: a = the earlier telling */
  a: string;
  b: string;
}

export interface V3PairData {
  pair: V3Pair;
  /** model telling A is the LATER telling */
  swapped: boolean;
  A: V3Side;
  B: V3Side;
  /** experiencer-only transcripts as the model sees them */
  shownA: string;
  shownB: string;
}

/** Word-bounded start offsets of a normalised quote in a normalised text. */
export function occurrences(hay: string, nq: string): number[] {
  const out: number[] = [];
  if (nq === '') return out;
  const H = ' ' + hay + ' ', N = ' ' + nq + ' ';
  for (let j = H.indexOf(N); j >= 0; j = H.indexOf(N, j + 1)) out.push(j);
  return out;
}

const inSpans = (at: number, len: number, spans: ReadonlyArray<Span>) => spans.some((sp) => at >= sp.start && at + len <= sp.endExcl);

/**
 * Where a detail is: S3's own offset of its quote when the quote is there and inside an experiencer span, otherwise the first occurrence
 * inside the spans (null: in none, the detail cannot be placed).
 */
export function detailOffset(quote: string, hint: number | null | undefined, nt: NormalizedTranscript, spans: ReadonlyArray<Span>): number | null {
  const nq = normalize(quote);
  if (typeof hint === 'number' && occurrences(nt.normalized, nq).includes(hint) && inSpans(hint, nq.length, spans)) return hint;
  const v = verifyQuoteInSpans(quote, nt, spans);
  return v.verified ? v.offset : null;
}

/**
 * About `words` words either side of the detail's OWN occurrence of its quote, from the experiencer-only text the model sees (no other
 * speaker's words). The experiencer-only text holds the span words in order, so the detail's occurrence is the k-th one there, k being its
 * rank among the occurrences inside the spans of the full transcript. Not found: no context, located false.
 */
export function contextAt(view: TextView, quote: string, offset: number | null, nt: NormalizedTranscript, spans: ReadonlyArray<Span>, words: number = S4V3.contextWords): { before: string; after: string; contextLocated: boolean } {
  const none = { before: '', after: '', contextLocated: false };
  if (offset === null) return none;
  const nq = normalize(quote);
  const rank = occurrences(nt.normalized, nq).filter((o) => o < offset && inSpans(o, nq.length, spans)).length;
  const at = occurrences(view.normalized, nq)[rank];
  if (at === undefined) return none;
  const q = quoteContext(view, quote, at, wordCount(quote) + 2 * words);
  if (!q.located || q.tokFrom !== tokenIndexAt(view, at)) return none;
  return { before: q.before, after: q.after, contextLocated: true };
}

/** One side of a pair: details placed in the experiencer's spans, labelled in quote order, each with its context. */
export function buildSide(
  side: 'A' | 'B', video: string, nt: NormalizedTranscript, mergedSpans: Span[], shown: string,
  details: ReadonlyArray<{ id: number; part: 'NDE' | 'BACKSTORY'; text: string; quote: string; offsetHint?: number | null }>,
): V3Side {
  const view = buildView(shown);
  const placed = details.map(({ offsetHint, ...d }) => {
    const offset = detailOffset(d.quote, offsetHint, nt, mergedSpans);
    return { ...d, offset, ...contextAt(view, d.quote, offset, nt, mergedSpans) };
  });
  placed.sort((x, y) => (x.offset ?? Number.MAX_SAFE_INTEGER) - (y.offset ?? Number.MAX_SAFE_INTEGER) || x.id - y.id);
  return { video, nt, spans: mergedSpans, details: placed.map((d, i) => ({ ...d, label: `${side}${i + 1}` })) };
}

const labelNo = (label: string) => Number(label.slice(1));
const sideOf = (label: string) => label[0] as 'A' | 'B';
export const pairLabel = (a: string, b: string) => `${a}|${b}`;

// ---- step 1: map --------------------------------------------------------------------------------------------------------

export interface MapPart {
  k: number;
  label: string;
  /** this telling covers the part: ONLY when its start quote was placed (exact or tolerant; coverage is never taken from a quote code could not find) */
  coversA: boolean;
  coversB: boolean;
  /** start offsets used to place details (null: none given, or it could not be placed; a map-v2 first part with an unknown start: the telling's start) */
  startA: number | null;
  startB: number | null;
  /** map-v2: a start quote was given but could not be placed, so whether this telling covers the part is unknown (never "not covered") */
  unknownA?: boolean;
  unknownB?: boolean;
}

/** Which rules a map answer is read with: those of the prompt its run used (map-v1: exact starts only; map-v2: tolerant starts, unknown coverage). */
export type MapRules = 'v1' | 'v2';
export const mapRulesOf = (promptVersion: string): MapRules => (promptVersion === 'v1' ? 'v1' : 'v2');

// ---- tolerant start quotes (map-v2) ------------------------------------------------------------------------------------

export interface Tok { t: string; at: number }
const spanToks = new WeakMap<V3Side, Tok[][]>();

/** The experiencer's tokens of one telling, span by span, with their normalised offsets, filler words dropped. */
export function spanTokens(s: V3Side): Tok[][] {
  const hit = spanToks.get(s);
  if (hit) return hit;
  const text = s.nt.normalized;
  const all: Tok[] = [];
  for (let j = 0, i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === ' ') { if (i > j) all.push({ t: text.slice(j, i), at: j }); j = i + 1; }
  }
  const out = s.spans.map((sp) => dropFillers(all.filter((x) => x.at >= sp.start && x.at + x.t.length <= sp.endExcl)));
  spanToks.set(s, out);
  return out;
}

export function dropFillers<T extends { t: string }>(xs: readonly T[]): T[] {
  const st = S4V3.startTolerance;
  const one = new Set<string>(st.fillers);
  const out: T[] = [];
  for (let i = 0; i < xs.length; i++) {
    if (i + 1 < xs.length && st.fillerPairs.some(([x, y]) => xs[i].t === x && xs[i + 1].t === y)) { i++; continue; }
    if (one.has(xs[i].t)) continue;
    out.push(xs[i]);
  }
  return out;
}

/** Best (lowest word edit distance) places of `q` in `toks`, any start and end (approximate matching): every [from, to] token range at that cost. */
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

export type StartHow = 'exact' | 'tolerant' | 'unknown';

/**
 * Where a map-v2 start quote begins in `own` (normalised offset), or null. Exact first (verifyQuoteInSpans); else the tolerant rule of
 * S4V3.startTolerance: at least 8 words, at least 5 after fillers, at most max(1, floor(10% of them)) words different from ONE place of
 * own's experiencer spans (overlapping best windows are one place), and strictly closer than any place of the other telling.
 */
export function placeStart(quote: string, own: V3Side, other: V3Side): { at: number | null; how: StartHow } {
  const v = verifyQuoteInSpans(quote, own.nt, own.spans);
  if (v.verified) return { at: v.offset, how: 'exact' };
  const st = S4V3.startTolerance;
  const raw = normalize(quote).split(' ').filter((x) => x !== '');
  const q = dropFillers(raw.map((t) => ({ t }))).map((x) => x.t);
  if (raw.length < st.minQuoteWords || q.length < st.minWordsAfterFillers) return { at: null, how: 'unknown' };
  const maxD = Math.max(1, Math.floor(st.maxDiffShare * q.length));
  let best = Number.POSITIVE_INFINITY;
  let cands: Array<{ span: number; from: number; to: number }> = [];
  spanTokens(own).forEach((toks, span) => {
    const r = bestPlaces(q, toks);
    if (r.cost < best) { best = r.cost; cands = []; }
    if (r.cost === best) for (const [from, to] of r.places) cands.push({ span, from, to });
  });
  if (best > maxD || cands.length === 0) return { at: null, how: 'unknown' };
  // one place only: the best windows must all overlap (a window one word longer or shorter at the same spot is the same place)
  cands.sort((x, y) => x.span - y.span || x.from - y.from);
  let reach = cands[0].to;
  for (const c of cands.slice(1)) {
    if (c.span !== cands[0].span || c.from > reach) return { at: null, how: 'unknown' };
    reach = Math.max(reach, c.to);
  }
  // not as close in the other telling (a quote taken from the other telling is never placed here)
  const otherBest = Math.min(...spanTokens(other).map((toks) => bestPlaces(q, toks).cost));
  if (otherBest <= best) return { at: null, how: 'unknown' };
  const pick = [...cands].sort((x, y) => Math.abs(x.to - x.from + 1 - q.length) - Math.abs(y.to - y.from + 1 - q.length) || x.from - y.from)[0];
  return { at: spanTokens(own)[pick.span][pick.from].at, how: 'tolerant' };
}

export const MAP_START_UNVERIFIED = 'map_start_unverified';
/** An unpaired detail of a part whose start in the OTHER telling could not be placed (map-v2): invalid, never NOT_COVERED / OMITTED / NEW. */
export const COVERAGE_UNKNOWN = 'coverage_unknown';
export const MAP_LABEL_LEAK = 'map_label_order_or_date';

/** A part label may not name a year or the order of the tellings ("first telling", "later version", "1998"): checked by code. */
export function labelLeaks(label: string): boolean {
  return /\b(1[5-9]\d\d|20\d\d)\b/.test(label)
    || /\b(first|second|third|earlier|later|previous|next|last|latest|older|newer|original)\s+(telling|tellings|talk|talks|version|versions)\b/i.test(label);
}

export interface MapEvidence {
  sameEvent: SameEvent;
  quoteA: string; quoteB: string;
  offsetA: number | null; offsetB: number | null;
}

export interface StartCounts { a: number; b: number }
export type MapParse =
  | { kind: 'bad'; error: string; evidence: MapEvidence | null }
  | { kind: 'ok'; evidence: MapEvidence; parts: MapPart[]; startsUnverified: StartCounts; startsTolerant: StartCounts; startsGiven: StartCounts };

/**
 * A map answer. map-v1 rules: a start quote that does not verify exactly makes the answer BAD (map_start_unverified: asked again within the
 * retry allowance); `acceptUnverifiedStarts` (the last answer after the retries) uses it all the same, with that part's coverage false in
 * that telling. map-v2 rules (default): placeStart (exact or tolerant); a start that stays unplaced is UNKNOWN (unknownA / unknownB, never
 * "not covered"; the telling's first part with a start given takes the telling's start); the answer is BAD only when more than
 * S4V3.startTolerance.maxUnknownShare of the starts it gives stay unplaced, and `acceptUnverifiedStarts` lifts that too. Every other check
 * applies under both.
 */
export function parseMap(text: string, schema: JsonSchema, A: V3Side, B: V3Side, o: { acceptUnverifiedStarts?: boolean; rules?: MapRules } = {}): MapParse {
  const rules = o.rules ?? 'v2';
  const zero = () => ({ a: 0, b: 0 });
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error', evidence: null }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}`, evidence: null };
  const d = doc as { same_event: SameEvent; event_quote_a: string; event_quote_b: string; parts: Array<{ label: string; start_quote_a: string | null; start_quote_b: string | null }> };
  const ja = verifyQuoteInSpans(d.event_quote_a, A.nt, A.spans), jb = verifyQuoteInSpans(d.event_quote_b, B.nt, B.spans);
  const evidence: MapEvidence = { sameEvent: d.same_event, quoteA: d.event_quote_a, quoteB: d.event_quote_b, offsetA: ja.verified ? ja.offset : null, offsetB: jb.verified ? jb.offset : null };
  if (!ja.verified || !jb.verified) return { kind: 'bad', error: SAME_EVENT_UNVERIFIED, evidence };
  if (d.same_event !== 'yes') return { kind: 'ok', evidence, parts: [], startsUnverified: zero(), startsTolerant: zero(), startsGiven: zero() };
  if (d.parts.length === 0) return { kind: 'bad', error: 'map_no_parts', evidence };
  if (d.parts.length > S4V3.maxParts) return { kind: 'bad', error: 'map_too_many_parts', evidence };
  const unv = zero(), tol = zero(), given = zero();
  const parts: MapPart[] = [];
  for (const [k, p] of d.parts.entries()) {
    const label = p.label.trim();
    if (label === '') return { kind: 'bad', error: 'map_empty_label', evidence };
    if (labelLeaks(label)) return { kind: 'bad', error: MAP_LABEL_LEAK, evidence };
    const start = (q: string | null, s: V3Side, other: V3Side, key: 'a' | 'b'): { at: number | null; unknown: boolean } => {
      if (q === null) return { at: null, unknown: false };
      given[key]++;
      if (rules === 'v1') {
        const v = verifyQuoteInSpans(q, s.nt, s.spans);
        if (!v.verified) { unv[key]++; return { at: null, unknown: false }; }
        return { at: v.offset, unknown: false };
      }
      const r = placeStart(q, s, other);
      if (r.how === 'tolerant') tol[key]++;
      if (r.how === 'unknown') { unv[key]++; return { at: null, unknown: true }; }
      return { at: r.at, unknown: false };
    };
    const sa = start(p.start_quote_a, A, B, 'a'), sb = start(p.start_quote_b, B, A, 'b');
    parts.push({ k, label, coversA: sa.at !== null, coversB: sb.at !== null, startA: sa.at, startB: sb.at, ...(rules === 'v2' ? { unknownA: sa.unknown, unknownB: sb.unknown } : {}) });
  }
  // every detail must fall into a part: each telling needs at least one placed start
  if (!parts.some((p) => p.startA !== null) || !parts.some((p) => p.startB !== null)) return { kind: 'bad', error: 'map_no_verified_start', evidence };
  const tooMany = rules === 'v1'
    ? unv.a + unv.b > 0
    : unv.a + unv.b > S4V3.startTolerance.maxUnknownShare * (given.a + given.b);
  if (tooMany && o.acceptUnverifiedStarts !== true) return { kind: 'bad', error: MAP_START_UNVERIFIED, evidence };
  if (rules === 'v2') {
    // the telling's first part with a start given, when that start is unknown, begins at the telling's start (its details have no part before)
    for (const [key, s] of [['A', A], ['B', B]] as const) {
      const first = parts.find((p) => p[`unknown${key}`] || p[`start${key}`] !== null);
      if (first && first[`unknown${key}`]) first[`start${key}`] = s.spans.length ? Math.min(...s.spans.map((sp) => sp.start)) : 0;
    }
  }
  return { kind: 'ok', evidence, parts, startsUnverified: unv, startsTolerant: tol, startsGiven: given };
}

export interface Unit {
  /** place in the unit order (the neighbours of step 3 are u-1 and u+1) */
  u: number;
  /** the map part it comes from, and the part's label (stored as story_part) */
  k: number;
  label: string;
  coversA: boolean;
  coversB: boolean;
  /** map-v2: that telling's start of the part could not be placed: its coverage is unknown */
  unknownA: boolean;
  unknownB: boolean;
  a: V3Detail[];
  b: V3Detail[];
}

/** k of the part a detail falls into: the last placed start at or before its offset, else the first start of that telling (a part whose start is unknown in that telling gets none of its details: they fall in the part before). */
function partOf(offset: number, starts: ReadonlyArray<{ at: number; k: number }>): number {
  let k = starts[0].k;
  for (const s of starts) if (s.at <= offset) k = s.k;
  return k;
}

function slices<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let j = 0; j < n; j++) out.push(xs.slice(Math.floor((j * xs.length) / n), Math.floor(((j + 1) * xs.length) / n)));
  return out;
}

/** Details to parts to units (design: a part over S4V3.maxDetailsPerUnit details on one side is split at quote offsets). */
export function buildUnits(parts: ReadonlyArray<MapPart>, A: V3Side, B: V3Side): { units: Unit[]; unplacedA: V3Detail[]; unplacedB: V3Detail[]; splitParts: number } {
  const startsOf = (key: 'startA' | 'startB') => parts.filter((p) => p[key] !== null).map((p) => ({ at: p[key] as number, k: p.k })).sort((x, y) => x.at - y.at || x.k - y.k);
  const sA = startsOf('startA'), sB = startsOf('startB');
  const byK = new Map<number, { a: V3Detail[]; b: V3Detail[] }>(parts.map((p) => [p.k, { a: [], b: [] }]));
  const unplacedA: V3Detail[] = [], unplacedB: V3Detail[] = [];
  for (const d of A.details) if (d.offset === null || sA.length === 0) unplacedA.push(d); else byK.get(partOf(d.offset, sA))!.a.push(d);
  for (const d of B.details) if (d.offset === null || sB.length === 0) unplacedB.push(d); else byK.get(partOf(d.offset, sB))!.b.push(d);
  const units: Unit[] = [];
  let splitParts = 0;
  for (const p of parts) {
    const g = byK.get(p.k)!;
    if (g.a.length + g.b.length === 0) continue;
    const n = Math.max(1, Math.ceil(Math.max(g.a.length, g.b.length) / S4V3.maxDetailsPerUnit));
    if (n > 1) splitParts++;
    const sa = slices(g.a, n), sb = slices(g.b, n);
    for (let j = 0; j < n; j++) units.push({ u: units.length, k: p.k, label: p.label, coversA: p.coversA, coversB: p.coversB, unknownA: p.unknownA === true, unknownB: p.unknownB === true, a: sa[j], b: sb[j] });
  }
  return { units, unplacedA, unplacedB, splitParts };
}

// ---- user messages ----------------------------------------------------------------------------------------------------

const detailJson = (d: V3Detail) => JSON.stringify({ id: d.label, description: d.text, before: d.before, quote: d.quote, after: d.after });
const list = (ds: ReadonlyArray<V3Detail>) => '[\n' + ds.map((d) => '  ' + detailJson(d)).join(',\n') + '\n]';

export function mapUserMessage(shownA: string, shownB: string): string {
  return `Telling A, transcript:\n\n${shownA}\n\nTelling B, transcript:\n\n${shownB}`;
}

export function partsUserMessage(label: string, a: ReadonlyArray<V3Detail>, b: ReadonlyArray<V3Detail>): string {
  return `Part of the story: ${JSON.stringify(label)}\n\nDetails of telling A (JSON):\n${list(a)}\n\nDetails of telling B (JSON):\n${list(b)}`;
}

/** The code step: the proposed pairs are listed one by one, and the model decides each (pairs, or both ids under unmatched). */
export function codeUserMessage(a: ReadonlyArray<V3Detail>, b: ReadonlyArray<V3Detail>, pairs: ReadonlyArray<{ a: V3Detail; b: V3Detail }>): string {
  const lines = pairs.map((p) => `- ${p.a.label} and ${p.b.label}`).join('\n');
  return `Possible matches to decide. Decide each of these pairs on its own:\n${lines}\n\nDetails of telling A (JSON):\n${list(a)}\n\nDetails of telling B (JSON):\n${list(b)}`;
}

export function proposeUserMessage(side: 'A' | 'B', xs: ReadonlyArray<V3Detail>, ys: ReadonlyArray<V3Detail>): string {
  const other = side === 'A' ? 'B' : 'A';
  return `First list: details of telling ${side} not matched yet (JSON):\n${list(xs)}\n\nSecond list: unmatched details of telling ${other} in the same part of the story and the parts just before and after it (JSON):\n${list(ys)}`;
}

export function contraUserMessage(a: V3Detail, b: V3Detail): string {
  return `Detail of telling A (JSON):\n${detailJson(a)}\n\nDetail of telling B (JSON):\n${detailJson(b)}`;
}

// ---- answers of steps 2, 3 and 4 --------------------------------------------------------------------------------------

export type PairCode = 'CONSISTENT' | 'SIMILAR' | 'CONTRADICTORY';
export interface CodedPair { a: V3Detail; b: V3Detail; code: PairCode; subtype: SimilarSubtype | null }
export type OtherKind = 'repeat' | 'correction' | 'aside';
export interface OtherClaim { d: V3Detail; kind: OtherKind; earlier: V3Detail | null; error: string | null }
export type Dropped = Record<string, number>;
const bump = (m: Dropped, k: string, n = 1) => { m[k] = (m[k] ?? 0) + n; };

/** A detail of the lists that the answer puts in none of pairs, others and unmatched: the answer is bad (asked again within the allowance). */
export const DETAIL_UNACCOUNTED = 'detail_unaccounted';

export type AlignV3Parse =
  | { kind: 'bad'; error: string }
  | { kind: 'ok'; pairs: CodedPair[]; others: OtherClaim[]; unmatched: V3Detail[]; unaccounted: V3Detail[]; dropped: Dropped };

/**
 * An align-v3 answer (parts and code steps). `allowed`: the code step's proposals (pairLabel); a pair outside them is dropped. `allowOthers`:
 * false in the code step (an OTHER there is dropped and counted: the lists are proposals, not a part). Every detail of the two lists must be
 * in exactly one of pairs, others and unmatched; the ones in none come back as `unaccounted` (checkAlignV3 makes that a bad answer).
 */
export function parseAlignV3(text: string, schema: JsonSchema, listA: ReadonlyArray<V3Detail>, listB: ReadonlyArray<V3Detail>, o: { allowed?: ReadonlySet<string>; allowOthers: boolean }): AlignV3Parse {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}` };
  const d = doc as { pairs: Array<{ a_id: string; b_id: string; change_code: PairCode; similar_subtype: SimilarSubtype | null }>; others: Array<{ id: string; kind: OtherKind; earlier_id: string | null }>; unmatched: string[] };
  const mA = new Map(listA.map((x) => [x.label, x])), mB = new Map(listB.map((x) => [x.label, x]));
  const used = new Set<string>();
  const dropped: Dropped = {};
  const pairs: CodedPair[] = [];
  for (const p of d.pairs) {
    const a = mA.get(p.a_id), b = mB.get(p.b_id);
    if (!a || !b) { bump(dropped, 'pair_unknown_id'); continue; }
    if ((p.similar_subtype !== null) !== (p.change_code === 'SIMILAR')) { bump(dropped, 'pair_subtype_mismatch'); continue; }
    if (used.has(a.label) || used.has(b.label)) { bump(dropped, 'pair_reuses_detail'); continue; }
    if (o.allowed && !o.allowed.has(pairLabel(a.label, b.label))) { bump(dropped, 'pair_not_proposed'); continue; }
    used.add(a.label); used.add(b.label);
    pairs.push({ a, b, code: p.change_code, subtype: p.similar_subtype });
  }
  const others: OtherClaim[] = [];
  const all = new Map([...mA, ...mB]);
  for (const x of d.others) {
    if (!o.allowOthers) { bump(dropped, 'other_in_code_step'); continue; }
    const det = all.get(x.id);
    if (!det) { bump(dropped, 'other_unknown_id'); continue; }
    if (used.has(det.label)) { bump(dropped, pairs.some((p) => p.a === det || p.b === det) ? 'other_on_paired_detail' : 'other_reuses_detail'); continue; }
    used.add(det.label);
    let error: string | null = null;
    let earlier: V3Detail | null = null;
    if (x.kind === 'aside') { if (x.earlier_id !== null) error = 'other_invalid_aside_with_id'; }
    else if (x.earlier_id === null) error = 'other_invalid_no_earlier_id';
    else {
      earlier = all.get(x.earlier_id) ?? null;
      if (!earlier) error = 'other_invalid_unknown_earlier_id';
      else if (sideOf(earlier.label) !== sideOf(det.label)) error = 'other_invalid_earlier_other_telling';
      else if (labelNo(earlier.label) >= labelNo(det.label)) error = 'other_invalid_earlier_not_earlier';
    }
    others.push({ d: det, kind: x.kind, earlier, error });
  }
  const unmatched: V3Detail[] = [];
  const listed = new Set<string>();
  for (const id of d.unmatched) {
    const det = all.get(id);
    if (!det) { bump(dropped, 'unmatched_unknown_id'); continue; }
    if (used.has(id)) { bump(dropped, 'unmatched_also_coded'); continue; }
    if (listed.has(id)) { bump(dropped, 'unmatched_repeated'); continue; }
    listed.add(id);
    unmatched.push(det);
  }
  const unaccounted = [...listA, ...listB].filter((x) => !used.has(x.label) && !listed.has(x.label));
  return { kind: 'ok', pairs, others, unmatched, unaccounted, dropped };
}

/** The store check of a parts or code answer: usable only when every detail is accounted for. */
export function checkAlignV3(r: AlignV3Parse): { ok: true } | { ok: false; error: string } {
  if (r.kind === 'bad') return { ok: false, error: r.error };
  return r.unaccounted.length > 0 ? { ok: false, error: DETAIL_UNACCOUNTED } : { ok: true };
}

/**
 * `swapped`: proposals whose id names a detail of the candidate list and whose candidate_id one of the first list (the two ids swapped),
 * read back as x / y. They are counted in dropped.proposal_unknown_id as well, as every rule before v2 does: only propose rule v2 uses them.
 */
export type ProposeParse = { kind: 'bad'; error: string } | { kind: 'ok'; proposals: Array<{ x: V3Detail; y: V3Detail }>; swapped: Array<{ x: V3Detail; y: V3Detail }>; dropped: Dropped };

/** Proposals with known ids. Conflicts (a detail proposed with two partners) are left to applyPropose's one rule. */
export function parsePropose(text: string, schema: JsonSchema, xs: ReadonlyArray<V3Detail>, ys: ReadonlyArray<V3Detail>): ProposeParse {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}` };
  const d = doc as { proposals: Array<{ id: string; candidate_id: string }> };
  const mx = new Map(xs.map((x) => [x.label, x])), my = new Map(ys.map((y) => [y.label, y]));
  const dropped: Dropped = {};
  const proposals: Array<{ x: V3Detail; y: V3Detail }> = [];
  const swapped: Array<{ x: V3Detail; y: V3Detail }> = [];
  for (const p of d.proposals) {
    const x = mx.get(p.id), y = my.get(p.candidate_id);
    if (!x || !y) {
      bump(dropped, 'proposal_unknown_id');
      const sx = mx.get(p.candidate_id), sy = my.get(p.id);
      if (sx && sy) swapped.push({ x: sx, y: sy });
      continue;
    }
    proposals.push({ x, y });
  }
  return { kind: 'ok', proposals, swapped, dropped };
}

export type ContraAnswer = 'keep' | 'similar' | 'consistent' | 'not_same';
export type ContraParse = { kind: 'bad'; error: string } | { kind: 'ok'; answer: ContraAnswer; subtype: SimilarSubtype | null };

export function parseContra(text: string, schema: JsonSchema): ContraParse {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}` };
  const d = doc as { answer: ContraAnswer; similar_subtype: SimilarSubtype | null };
  if ((d.similar_subtype !== null) !== (d.answer === 'similar')) return { kind: 'bad', error: 'contra_subtype_mismatch' };
  return { kind: 'ok', answer: d.answer, subtype: d.similar_subtype };
}

// ---- the chain state of one pair ---------------------------------------------------------------------------------------

/** Where a row's decision came from: the raw response, prompt and model of the step that decided it. */
export interface Prov { rawId: number; promptHash: string; model: string; modelVersion: string | null }

/**
 * The final answer of one request of a step run, as read back from the database (s4/v3-stage.ts readOutcomes). A failed one carries `cause`
 * (the parse error of its last answer, when a "not retried" marker is its error) and, when there was an answer, its `text`: the chain still
 * uses that last answer for the failures code can handle (lastAnswer).
 */
export type Outcome = { ok: true; text: string; prov: Prov } | { ok: false; error: string; prov: Prov | null; cause?: string; text?: string };

/** The text of a failed request's last answer when it failed only for `cause` (code then handles that failure), else null. */
export function lastAnswer(out: Outcome, cause: string): { text: string; prov: Prov } | null {
  if (out.ok || out.text === undefined || out.prov === null) return null;
  return (out.cause ?? out.error) === cause ? { text: out.text, prov: out.prov } : null;
}

export type StepName = 'map' | 'parts' | 'contra1' | 'propose' | 'code' | 'contra2' | 'code2' | 'contra3';
export const PRIMARY_STEPS: readonly StepName[] = ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'];
/**
 * Propose rule v2 only (build note 26): the extra step runs after a chain's own steps. code2 decides the proposals v2 keeps and v1 did not;
 * contra3 checks the CONTRADICTORY code2 finds. Each repeats a step of the chain (`V2_STEP_OF`), with that step's prompt and model.
 */
export const V2_STEPS: readonly StepName[] = ['code2', 'contra3'];
export const V2_STEP_OF: Readonly<Partial<Record<StepName, StepName>>> = { code2: 'code', contra3: 'contra2' };

/** v1: a detail with more than one proposed partner loses every proposal (c1). v2: v1's proposals plus two-request winners and swapped ids read back. */
export type ProposeRule = 'v1' | 'v2';
/** The round of step 3 a pair comes from: 1 = the code run (v1's proposals), 2 = the code2 run (the proposals only v2 keeps). */
export type CodeRound = 1 | 2;
/** The recall check (§8a) runs steps 1 to 3 only, so it stays independent of step 4's model. */
export const RECALL_STEPS: readonly StepName[] = ['map', 'parts', 'propose', 'code'];

export interface FinalPair extends CodedPair {
  source: 'parts' | 'code';
  /** source 'code': the round of step 3 it comes from (parts: 1) */
  round: CodeRound;
  /** stored as story_part */
  storyPart: string;
  prov: Prov;
  /** step 4's answer, when asked */
  contra: ContraAnswer | 'failed' | null;
  contraSubtype: SimilarSubtype | null;
}

/** What a CONTRADICTORY of step 2 or 3 became after step 4 (its code on the composed row, or UNPAIRED: both details coded as unpaired). */
export type ReviewResult = PairCode | 'UNPAIRED';

/** One CONTRADICTORY of step 2 or 3, for the owner's review (§8b), with step 4's answer and what it made of the pair (also when it unpaired it). */
export interface ReviewItem {
  a: V3Detail; b: V3Detail; source: 'parts' | 'code'; contra: ContraAnswer | 'failed' | null; contraSubtype: SimilarSubtype | null; storyPart: string;
  result: ReviewResult; resultSubtype: SimilarSubtype | null;
}

export interface ChainPair {
  data: V3PairData;
  /** null until the map step is applied */
  verdict: null | 'yes' | 'no' | 'unclear' | 'unverified' | 'failed';
  mapError: string | null;
  mapProv: Prov | null;
  evidence: MapEvidence | null;
  units: Unit[];
  unitOf: Map<string, Unit>;
  unplaced: V3Detail[];
  /** units whose parts request failed: their details are invalid rows */
  failedUnits: Map<number, Prov | null>;
  pairs: Map<string, FinalPair>;
  others: Map<string, OtherClaim & { prov: Prov; storyPart: string }>;
  /** details a last answer (after the retries) put in none of pairs, others and unmatched: invalid 'detail_not_accounted' rows */
  unaccounted: Map<string, Prov>;
  /** pairs step 4 called not_same (step 3 may not pair them again) */
  rejected: Set<string>;
  review: ReviewItem[];
  proposals: Array<{ a: V3Detail; b: V3Detail }>;
  /** propose rule v2 only: the proposals v2 keeps and v1 did not (decided by code2, never by the code run) */
  proposals2: Array<{ a: V3Detail; b: V3Detail }>;
  /** a propose or code request of this pair failed: it keeps its step-2 rows and is flagged */
  step3Failed: boolean;
  /** the map answer used had start quotes that could not be placed (map-v2: those starts are unknown; map-v1: those parts count as not covered) */
  startUnverified: boolean;
  /** start quotes of the map answer used that were placed by the tolerant rule (map-v2) */
  startTolerant: number;
  /** details whose context could not be located at their own occurrence */
  contextUnlocated: number;
  counts: Dropped;
}

export function newChainPair(data: V3PairData): ChainPair {
  const unlocated = [...data.A.details, ...data.B.details].filter((d) => d.offset !== null && !d.contextLocated).length;
  const counts: Dropped = {};
  if (unlocated) bump(counts, 'context.unlocated', unlocated);
  return {
    data, verdict: null, mapError: null, mapProv: null, evidence: null, units: [], unitOf: new Map(), unplaced: [], failedUnits: new Map(),
    pairs: new Map(), others: new Map(), unaccounted: new Map(), rejected: new Set(), review: [], proposals: [], proposals2: [], step3Failed: false,
    startUnverified: false, startTolerant: 0, contextUnlocated: unlocated, counts,
  };
}

/** A request of a step: its key, the user message and how its answer is parsed (the same function the run's store() and the chain use). */
export interface StepRequest { key: string; user: string; words: number; check(text: string): { ok: true } | { ok: false; error: string } }

const K = (cp: ChainPair) => `p${cp.data.pair.idx}`;
const words = (s: string) => wordCount(s);
const pairedLabels = (cp: ChainPair) => { const s = new Set<string>(); for (const p of cp.pairs.values()) { s.add(p.a.label); s.add(p.b.label); } return s; };

// step 1
export function mapRequests(cp: ChainPair, schema: JsonSchema, rules: MapRules = 'v2'): StepRequest[] {
  const user = mapUserMessage(cp.data.shownA, cp.data.shownB);
  return [{ key: K(cp), user, words: words(cp.data.shownA) + words(cp.data.shownB), check: (t) => { const r = parseMap(t, schema, cp.data.A, cp.data.B, { rules }); return r.kind === 'ok' ? { ok: true } : { ok: false, error: r.error }; } }];
}

/** `rules`: those of the prompt the map run used (mapRulesOf its prompt version). */
export function applyMap(cp: ChainPair, out: Outcome | undefined, schema: JsonSchema, rules: MapRules = 'v2'): void {
  if (!out) throw new Error(`map step has no answer for pair ${cp.data.pair.idx}`);
  cp.mapProv = out.prov;
  let text: string;
  if (out.ok) text = out.text;
  else {
    // the last answer after the retries: start quotes that could not be placed are only a coverage problem (map-v2: unknown; map-v1: not covered; counted)
    const last = lastAnswer(out, MAP_START_UNVERIFIED);
    if (last === null) {
      cp.verdict = out.error === SAME_EVENT_UNVERIFIED ? 'unverified' : 'failed';
      cp.mapError = out.error;
      bump(cp.counts, out.error === SAME_EVENT_UNVERIFIED ? 'map.unverified' : `map.failed.${out.error}`);
      return;
    }
    text = last.text;
    bump(cp.counts, 'map.last_answer_with_unverified_starts');
  }
  const r = parseMap(text, schema, cp.data.A, cp.data.B, { acceptUnverifiedStarts: !out.ok, rules });
  if (r.kind !== 'ok') throw new Error(`map answer of pair ${cp.data.pair.idx} was stored as usable but does not parse now (${r.error}); refusing`);
  cp.evidence = r.evidence;
  cp.verdict = r.evidence.sameEvent;
  bump(cp.counts, `map.verdict.${r.evidence.sameEvent}`);
  if (r.evidence.sameEvent !== 'yes') return;
  const u = buildUnits(r.parts, cp.data.A, cp.data.B);
  cp.units = u.units;
  for (const unit of u.units) for (const d of [...unit.a, ...unit.b]) cp.unitOf.set(d.label, unit);
  cp.unplaced = [...u.unplacedA, ...u.unplacedB];
  bump(cp.counts, 'map.parts', r.parts.length);
  bump(cp.counts, 'map.units', u.units.length);
  bump(cp.counts, 'map.split_parts', u.splitParts);
  const unv = r.startsUnverified.a + r.startsUnverified.b, tol = r.startsTolerant.a + r.startsTolerant.b;
  bump(cp.counts, 'map.starts_given', r.startsGiven.a + r.startsGiven.b);
  bump(cp.counts, 'map.start_unverified', unv);
  bump(cp.counts, 'map.start_tolerant', tol);
  cp.startUnverified = unv > 0;
  cp.startTolerant = tol;
  if (unv > 0) bump(cp.counts, 'map.pairs_with_unverified_starts');
  if (tol > 0) bump(cp.counts, 'map.pairs_with_tolerant_starts');
  bump(cp.counts, 'map.details_unplaced', cp.unplaced.length);
}

// step 2
export function partsRequests(cp: ChainPair, schema: JsonSchema): StepRequest[] {
  if (cp.verdict !== 'yes') return [];
  return cp.units.filter((u) => u.a.length > 0 && u.b.length > 0).map((u) => {
    const user = partsUserMessage(u.label, u.a, u.b);
    return { key: `${K(cp)}-u${u.u}`, user, words: words(user), check: (t: string) => checkAlignV3(parseAlignV3(t, schema, u.a, u.b, { allowOthers: true })) };
  });
}

/** The text a parts / code step uses: a usable answer, or the last answer of one that left details unaccounted for. */
function alignText(out: Outcome): { text: string; prov: Prov; last: boolean } | null {
  if (out.ok) return { text: out.text, prov: out.prov, last: false };
  const l = lastAnswer(out, DETAIL_UNACCOUNTED);
  return l ? { ...l, last: true } : null;
}

export function applyParts(cp: ChainPair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema): void {
  for (const req of partsRequests(cp, schema)) {
    const u = cp.units[Number(req.key.split('-u')[1])];
    const out = outs.get(req.key);
    if (!out) throw new Error(`parts step has no answer for ${req.key}`);
    bump(cp.counts, 'parts.requests');
    const got = alignText(out);
    if (got === null) { cp.failedUnits.set(u.u, out.prov); bump(cp.counts, `parts.failed.${out.ok ? 'none' : out.error}`); bump(cp.counts, 'parts.failed_details', u.a.length + u.b.length); continue; }
    const r = parseAlignV3(got.text, schema, u.a, u.b, { allowOthers: true });
    if (r.kind !== 'ok') throw new Error(`parts answer ${req.key} was stored as usable but does not parse now (${r.error}); refusing`);
    for (const [k, n] of Object.entries(r.dropped)) bump(cp.counts, `parts.dropped.${k}`, n);
    if (got.last) bump(cp.counts, 'parts.last_answer_with_unaccounted');
    for (const d of r.unaccounted) cp.unaccounted.set(d.label, got.prov);
    bump(cp.counts, 'parts.unaccounted_details', r.unaccounted.length);
    for (const p of r.pairs) {
      cp.pairs.set(pairLabel(p.a.label, p.b.label), { ...p, source: 'parts', round: 1, storyPart: u.label, prov: got.prov, contra: null, contraSubtype: null });
      bump(cp.counts, `parts.pair.${p.code}`);
    }
    for (const o of r.others) {
      cp.others.set(o.d.label, { ...o, prov: got.prov, storyPart: u.label });
      bump(cp.counts, o.error ? `other.invalid.${o.error}` : `other.valid.${o.kind}`);
    }
  }
}

// step 4 (contra-1 after parts, contra-2 after code)
function contraTargets(cp: ChainPair, source: 'parts' | 'code', round: CodeRound): FinalPair[] {
  return [...cp.pairs.values()].filter((p) => p.source === source && (source === 'parts' || p.round === round) && p.code === 'CONTRADICTORY')
    .sort((x, y) => labelNo(x.a.label) - labelNo(y.a.label) || labelNo(x.b.label) - labelNo(y.b.label));
}

/** `round`: step 3's round whose CONTRADICTORY are checked (source 'code': 1 = contra-2, 2 = contra3). */
export function contraRequests(cp: ChainPair, source: 'parts' | 'code', schema: JsonSchema, round: CodeRound = 1): StepRequest[] {
  return contraTargets(cp, source, round).map((p, n) => {
    const user = contraUserMessage(p.a, p.b);
    return { key: `${K(cp)}-c${n}`, user, words: words(user), check: (t: string) => { const r = parseContra(t, schema); return r.kind === 'ok' ? { ok: true as const } : { ok: false as const, error: r.error }; } };
  });
}

/** The segment of a pair for the step-4 results: NDE or BACKSTORY when both details are in it, MIXED otherwise (reported apart). */
const segOf = (p: { a: V3Detail; b: V3Detail }) => (p.a.part === p.b.part ? p.a.part : 'MIXED');

/**
 * Applies step 4 (§13 row, owner's decision): the answer RECODES the pair. keep: CONTRADICTORY stays; similar: SIMILAR with its subtype;
 * consistent: CONSISTENT; not_same: the two details are unpaired (code then codes each by coverage; step 3 may not pair them again).
 * A failed request keeps CONTRADICTORY. EVERY CONTRADICTORY of step 2 or 3 goes to the owner's review with step 4's answer and result.
 * `outs` null: the chain has no step 4 (the recall check); the CONTRADICTORY are listed for review without an answer.
 */
export function applyContra(cp: ChainPair, source: 'parts' | 'code', outs: ReadonlyMap<string, Outcome> | null, schema: JsonSchema, round: CodeRound = 1): void {
  const step = source === 'parts' ? 'contra1' : round === 1 ? 'contra2' : 'contra3';
  for (const [n, p] of contraTargets(cp, source, round).entries()) {
    const item = (result: ReviewResult, resultSubtype: SimilarSubtype | null): ReviewItem => ({ a: p.a, b: p.b, source, contra: p.contra, contraSubtype: p.contraSubtype, storyPart: p.storyPart, result, resultSubtype });
    if (outs === null) { cp.review.push(item('CONTRADICTORY', null)); continue; }
    const out = outs.get(`${K(cp)}-c${n}`);
    if (!out) throw new Error(`${step} has no answer for ${K(cp)}-c${n}`);
    const seg = segOf(p);
    if (!out.ok) {
      p.contra = 'failed';
      bump(cp.counts, `${step}.failed.${out.error}`);
      bump(cp.counts, `${step}.answer.failed.${seg}`);
      cp.review.push(item('CONTRADICTORY', null));
      continue;
    }
    const r = parseContra(out.text, schema);
    if (r.kind !== 'ok') throw new Error(`${step} answer ${K(cp)}-c${n} was stored as usable but does not parse now (${r.error}); refusing`);
    p.contra = r.answer;
    p.contraSubtype = r.subtype;
    bump(cp.counts, `${step}.answer.${r.answer}.${seg}`);
    if (r.answer === 'not_same') {
      const k = pairLabel(p.a.label, p.b.label);
      cp.pairs = new Map([...cp.pairs].filter(([x]) => x !== k));
      cp.rejected.add(k);
      cp.review.push(item('UNPAIRED', null));
      continue;
    }
    if (r.answer === 'similar') { p.code = 'SIMILAR'; p.subtype = r.subtype; }
    else if (r.answer === 'consistent') { p.code = 'CONSISTENT'; p.subtype = null; }
    // the composed row of a recoded pair records where its code came from: step 4's answer
    if (r.answer !== 'keep') p.prov = out.prov;
    cp.review.push(item(p.code, p.subtype));
  }
}

/** The detail of the EARLIER telling in a model-labelled pair (stored a): model A unless the pair is swapped. */
function sideOfEarlier(cp: ChainPair, p: { a: V3Detail; b: V3Detail }): V3Detail {
  return cp.data.swapped ? p.b : p.a;
}

// step 3: propose
/** Unpaired details that step 3 may pair: placed, not in a failed unit, not paired, not an OTHER (valid or not), not left unaccounted for. */
function eligible(cp: ChainPair): Set<string> {
  const paired = pairedLabels(cp);
  const out = new Set<string>();
  for (const u of cp.units) {
    if (cp.failedUnits.has(u.u)) continue;
    for (const d of [...u.a, ...u.b]) if (!paired.has(d.label) && !cp.others.has(d.label) && !cp.unaccounted.has(d.label)) out.add(d.label);
  }
  return out;
}

export function proposeRequests(cp: ChainPair, schema: JsonSchema): StepRequest[] {
  if (cp.verdict !== 'yes') return [];
  const ok = eligible(cp);
  const out: StepRequest[] = [];
  for (const side of ['A', 'B'] as const) {
    for (const u of cp.units) {
      const xs = (side === 'A' ? u.a : u.b).filter((d) => ok.has(d.label));
      if (xs.length === 0) continue;
      const ys = cp.units.filter((v) => Math.abs(v.u - u.u) <= 1).flatMap((v) => (side === 'A' ? v.b : v.a)).filter((d) => ok.has(d.label));
      if (ys.length === 0) continue;
      for (let c = 0; c * S4V3.proposeChunk < xs.length; c++) {
        const chunk = xs.slice(c * S4V3.proposeChunk, (c + 1) * S4V3.proposeChunk);
        const user = proposeUserMessage(side, chunk, ys);
        out.push({ key: `${K(cp)}-${side.toLowerCase()}${u.u}-${c}`, user, words: words(user), check: (t: string) => { const r = parsePropose(t, schema, chunk, ys); return r.kind === 'ok' ? { ok: true as const } : { ok: false as const, error: r.error }; } });
      }
    }
  }
  return out;
}

/** Re-derives a request's lists from its key (the same lists proposeRequests built). */
function proposeLists(cp: ChainPair, key: string): { xs: V3Detail[]; ys: V3Detail[] } {
  const m = /-([ab])(\d+)-(\d+)$/.exec(key)!;
  const side = m[1] === 'a' ? 'A' : 'B', u = cp.units[Number(m[2])], c = Number(m[3]);
  const ok = eligible(cp);
  const xs = (side === 'A' ? u.a : u.b).filter((d) => ok.has(d.label)).slice(c * S4V3.proposeChunk, (c + 1) * S4V3.proposeChunk);
  const ys = cp.units.filter((v) => Math.abs(v.u - u.u) <= 1).flatMap((v) => (side === 'A' ? v.b : v.a)).filter((d) => ok.has(d.label));
  return { xs, ys };
}

/**
 * Step 3's proposals. Rule v1 (c1), ONE conflict rule: a detail proposed with more than one partner (in one answer or across answers) has
 * every proposal of it dropped, counted. The same pair proposed twice (from both sides) is one proposal; a pair step 4 called not_same is
 * dropped. Its result is cp.proposals, decided by the code run, under every rule.
 *
 * Rule v2 (c2 and later; build note 26) adds cp.proposals2, decided by the code2 run. Exactly two requests can see a pair: the A-side request
 * of its A detail and the B-side request of its B detail (neighbouring units, both ways). Among the open pairs (proposed, swapped ids read
 * back, not rejected by step 4), v2 adds a pair that v1 did not keep when neither detail is in a v1 proposal and EITHER neither detail has
 * another partner (only a pair read back from swapped ids can be such) OR both requests proposed it and neither detail has another pair
 * both requests proposed. Everything else stays dropped. So v2's proposals are v1's plus additions, all one-to-one.
 */
export function applyPropose(cp: ChainPair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema, rule: ProposeRule = 'v1'): void {
  const raw: Array<{ a: V3Detail; b: V3Detail; key: string; swapped: boolean }> = [];
  const asPair = (p: { x: V3Detail; y: V3Detail }) => (sideOf(p.x.label) === 'A' ? { a: p.x, b: p.y } : { a: p.y, b: p.x });
  for (const req of proposeRequests(cp, schema)) {
    const out = outs.get(req.key);
    if (!out) throw new Error(`propose step has no answer for ${req.key}`);
    bump(cp.counts, 'propose.requests');
    if (!out.ok) { cp.step3Failed = true; bump(cp.counts, `propose.failed.${out.error}`); continue; }
    const { xs, ys } = proposeLists(cp, req.key);
    const r = parsePropose(out.text, schema, xs, ys);
    if (r.kind !== 'ok') throw new Error(`propose answer ${req.key} was stored as usable but does not parse now (${r.error}); refusing`);
    for (const [k, n] of Object.entries(r.dropped)) bump(cp.counts, `propose.dropped.${k}`, n);
    for (const p of r.proposals) raw.push({ ...asPair(p), key: req.key, swapped: false });
    for (const p of r.swapped) raw.push({ ...asPair(p), key: req.key, swapped: true });
  }
  // rule v1, on the proposals as given (swapped ids are not read back)
  const uniq = new Map<string, { a: V3Detail; b: V3Detail }>();
  for (const p of raw) {
    if (p.swapped) continue;
    const k = pairLabel(p.a.label, p.b.label);
    if (uniq.has(k)) bump(cp.counts, 'propose.duplicate');
    else uniq.set(k, { a: p.a, b: p.b });
  }
  const open = [...uniq].filter(([k]) => { const no = cp.rejected.has(k); if (no) bump(cp.counts, 'propose.dropped.rejected_by_contra'); return !no; }).map(([, p]) => p);
  const partners = new Map<string, number>();
  for (const p of open) for (const l of [p.a.label, p.b.label]) partners.set(l, (partners.get(l) ?? 0) + 1);
  const kept: Array<{ a: V3Detail; b: V3Detail }> = [];
  for (const p of open) {
    if ((partners.get(p.a.label) ?? 0) > 1 || (partners.get(p.b.label) ?? 0) > 1) bump(cp.counts, 'propose.dropped.conflict');
    else kept.push(p);
  }
  const byLabels = (x: { a: V3Detail; b: V3Detail }, y: { a: V3Detail; b: V3Detail }) => labelNo(x.a.label) - labelNo(y.a.label) || labelNo(x.b.label) - labelNo(y.b.label);
  kept.sort(byLabels);
  cp.proposals = kept;
  bump(cp.counts, 'propose.kept', kept.length);
  cp.proposals2 = [];
  if (rule === 'v1') return;

  // rule v2: votes are the requests that proposed a pair (swapped ids read back)
  bump(cp.counts, 'propose.v2.pairs');
  const votes = new Map<string, { a: V3Detail; b: V3Detail; keys: Set<string>; swappedOnly: boolean }>();
  for (const p of raw) {
    const k = pairLabel(p.a.label, p.b.label);
    const v = votes.get(k) ?? votes.set(k, { a: p.a, b: p.b, keys: new Set(), swappedOnly: true }).get(k)!;
    v.keys.add(p.key);
    if (!p.swapped) v.swappedOnly = false;
  }
  bump(cp.counts, 'propose.v2.swapped_read_back', raw.filter((p) => p.swapped).length);
  const open2 = [...votes].filter(([k]) => !cp.rejected.has(k)).map(([, v]) => v);
  const all2 = new Map<string, number>(), two = new Map<string, number>();
  for (const v of open2) for (const l of [v.a.label, v.b.label]) {
    all2.set(l, (all2.get(l) ?? 0) + 1);
    if (v.keys.size >= 2) two.set(l, (two.get(l) ?? 0) + 1);
  }
  const used = new Set(kept.flatMap((p) => [p.a.label, p.b.label]));
  const keptKeys = new Set(kept.map((p) => pairLabel(p.a.label, p.b.label)));
  const added: Array<{ a: V3Detail; b: V3Detail }> = [];
  for (const v of open2) {
    if (keptKeys.has(pairLabel(v.a.label, v.b.label))) continue;
    if (used.has(v.a.label) || used.has(v.b.label)) { bump(cp.counts, 'propose.v2.dropped.touches_v1_proposal'); continue; }
    const alone = all2.get(v.a.label) === 1 && all2.get(v.b.label) === 1;
    const winner = v.keys.size >= 2 && two.get(v.a.label) === 1 && two.get(v.b.label) === 1;
    if (alone) { added.push({ a: v.a, b: v.b }); bump(cp.counts, v.swappedOnly ? 'propose.v2.added.swapped_read_back' : 'propose.v2.added.alone'); }
    else if (winner) { added.push({ a: v.a, b: v.b }); bump(cp.counts, 'propose.v2.added.both_requests'); }
    else bump(cp.counts, v.keys.size >= 2 ? 'propose.v2.dropped.both_requests_but_another' : 'propose.v2.dropped.one_request_in_conflict');
  }
  added.sort(byLabels);
  cp.proposals2 = added;
  bump(cp.counts, 'propose.v2.added', added.length);
}

// step 3: code
/** Round 1 (the code run) decides v1's proposals, round 2 (the code2 run, rule v2 only) the proposals only v2 keeps: each run chunks its own list. */
function codeChunks(cp: ChainPair, round: CodeRound): Array<Array<{ a: V3Detail; b: V3Detail }>> {
  const list = round === 1 ? cp.proposals : cp.proposals2;
  const out: Array<Array<{ a: V3Detail; b: V3Detail }>> = [];
  for (let i = 0; i < list.length; i += S4V3.codeChunk) out.push(list.slice(i, i + S4V3.codeChunk));
  return out;
}
const codeLists = (chunk: ReadonlyArray<{ a: V3Detail; b: V3Detail }>) => ({
  a: [...chunk.map((p) => p.a)].sort((x, y) => labelNo(x.label) - labelNo(y.label)),
  b: [...chunk.map((p) => p.b)].sort((x, y) => labelNo(x.label) - labelNo(y.label)),
  allowed: new Set(chunk.map((p) => pairLabel(p.a.label, p.b.label))),
});

export function codeRequests(cp: ChainPair, schema: JsonSchema, round: CodeRound = 1): StepRequest[] {
  return codeChunks(cp, round).map((chunk, n) => {
    const l = codeLists(chunk);
    const user = codeUserMessage(l.a, l.b, chunk);
    return { key: `${K(cp)}-q${n}`, user, words: words(user), check: (t: string) => checkAlignV3(parseAlignV3(t, schema, l.a, l.b, { allowed: l.allowed, allowOthers: false })) };
  });
}

/** `round` 1: the code run (counts 'code.'); 2: the code2 run (rule v2; counts 'code2.'). A failed request of either flags the pair. */
export function applyCode(cp: ChainPair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema, round: CodeRound = 1): void {
  const step = round === 1 ? 'code' : 'code2';
  const wasFlagged = cp.step3Failed;
  for (const [n, chunk] of codeChunks(cp, round).entries()) {
    const out = outs.get(`${K(cp)}-q${n}`);
    if (!out) throw new Error(`${step} step has no answer for ${K(cp)}-q${n}`);
    bump(cp.counts, `${step}.requests`);
    const got = alignText(out);
    if (got === null) { cp.step3Failed = true; bump(cp.counts, `${step}.failed.${out.ok ? 'none' : out.error}`); continue; }
    const l = codeLists(chunk);
    const r = parseAlignV3(got.text, schema, l.a, l.b, { allowed: l.allowed, allowOthers: false });
    if (r.kind !== 'ok') throw new Error(`${step} answer ${K(cp)}-q${n} was stored as usable but does not parse now (${r.error}); refusing`);
    for (const [k, c] of Object.entries(r.dropped)) bump(cp.counts, `${step}.dropped.${k}`, c);
    if (got.last) bump(cp.counts, `${step}.last_answer_with_unaccounted`);
    for (const d of r.unaccounted) cp.unaccounted.set(d.label, got.prov);
    bump(cp.counts, `${step}.unaccounted_details`, r.unaccounted.length);
    for (const p of r.pairs) {
      // a pair found by step 3 takes the story part of the earlier telling's detail
      const storyPart = cp.unitOf.get(sideOfEarlier(cp, p).label)!.label;
      const k = pairLabel(p.a.label, p.b.label);
      if (cp.pairs.has(k)) throw new Error(`${step} answer ${K(cp)}-q${n} pairs ${k}, which is already paired; refusing`);
      cp.pairs.set(k, { ...p, source: 'code', round, storyPart, prov: got.prov, contra: null, contraSubtype: null });
      bump(cp.counts, `${step}.pair.${p.code}`);
    }
  }
  if (round === 1 ? cp.step3Failed : cp.step3Failed && !wasFlagged) bump(cp.counts, 'step3.flagged_pairs');
}

// ---- compose ------------------------------------------------------------------------------------------------------------

export type ComposedRow = ParsedAlignment & { prov: Prov };

const blankRow = (): ParsedAlignment => ({
  detail_id_a: null, detail_id_b: null, story_part: null, covered: null, change_code: null, similar_subtype: null, quote_a: null, quote_b: null,
  quote_a_verified: false, quote_b_verified: false, quote_a_norm_offset: null, quote_b_norm_offset: null, valid: false, error: null,
});

/** The row of one detail (model side) with its own S3 quote. */
function withDetail(r: ParsedAlignment, d: V3Detail): ParsedAlignment {
  const verified = d.offset !== null;
  return sideOf(d.label) === 'A'
    ? { ...r, detail_id_a: d.id, quote_a: d.quote, quote_a_verified: verified, quote_a_norm_offset: d.offset }
    : { ...r, detail_id_b: d.id, quote_b: d.quote, quote_b_verified: verified, quote_b_norm_offset: d.offset };
}

/**
 * The final rows of one pair, in the stored labelling: the judgement row first (flow-compatible: 'same_event_yes' / ..., or the map's error),
 * then, for a yes pair, exactly one row per alignable detail.
 */
export function composeRows(cp: ChainPair): ComposedRow[] {
  const sw = cp.data.swapped;
  const fallbackProv = cp.mapProv;
  if (!fallbackProv) throw new Error(`pair ${cp.data.pair.idx} has no map answer to compose from`);
  const ev = cp.evidence;
  const judgement: ParsedAlignment = {
    ...blankRow(),
    ...(ev ? { quote_a: ev.quoteA, quote_b: ev.quoteB, quote_a_verified: ev.offsetA !== null, quote_b_verified: ev.offsetB !== null, quote_a_norm_offset: ev.offsetA, quote_b_norm_offset: ev.offsetB } : {}),
    error: cp.verdict === 'yes' || cp.verdict === 'no' || cp.verdict === 'unclear' ? `same_event_${cp.verdict}` : cp.mapError ?? 'v3_map_failed',
  };
  const rows: ComposedRow[] = [{ ...toStored(judgement, sw), prov: fallbackProv }];
  if (cp.verdict !== 'yes') return rows;
  const done = new Set<string>();
  const push = (r: ParsedAlignment, prov: Prov, ds: V3Detail[]) => { for (const d of ds) { if (done.has(d.label)) throw new Error(`detail ${d.label} of pair ${cp.data.pair.idx} would get two rows`); done.add(d.label); } rows.push({ ...toStored(r, sw), prov }); };
  for (const p of [...cp.pairs.values()].sort((x, y) => labelNo(x.a.label) - labelNo(y.a.label))) {
    const r = withDetail(withDetail({ ...blankRow(), story_part: p.storyPart, covered: true, change_code: p.code as ChangeCode, similar_subtype: storedSubtype(p.subtype, sw), valid: true }, p.a), p.b);
    push(r, p.prov, [p.a, p.b]);
  }
  for (const o of [...cp.others.values()].sort((x, y) => x.d.label.localeCompare(y.d.label))) {
    const r = withDetail({ ...blankRow(), story_part: o.storyPart, covered: o.error ? null : true, change_code: o.error ? null : 'OTHER', valid: o.error === null, error: o.error }, o.d);
    push(r, o.prov, [o.d]);
  }
  for (const d of cp.unplaced) push(withDetail({ ...blankRow(), error: 'detail_not_placed' }, d), fallbackProv, [d]);
  for (const u of cp.units) {
    const failed = cp.failedUnits.has(u.u);
    for (const d of [...u.a, ...u.b]) {
      if (done.has(d.label)) continue;
      if (failed) { push(withDetail({ ...blankRow(), story_part: u.label, error: 'detail_not_aligned' }, d), cp.failedUnits.get(u.u) ?? fallbackProv, [d]); continue; }
      // a last answer left it out of every list: invalid, never a change code
      const lost = cp.unaccounted.get(d.label);
      if (lost) { push(withDetail({ ...blankRow(), story_part: u.label, error: 'detail_not_accounted' }, d), lost, [d]); continue; }
      // map-v2: the other telling's start of this part could not be placed, so whether it covers the part is unknown: no change code
      if (sideOf(d.label) === 'A' ? u.unknownB : u.unknownA) { push(withDetail({ ...blankRow(), story_part: u.label, error: COVERAGE_UNKNOWN }, d), fallbackProv, [d]); continue; }
      // unpaired: ONLY_A / ONLY_B when the other telling covers the part (a placed start in step 1), otherwise NOT_COVERED
      const otherCovers = sideOf(d.label) === 'A' ? u.coversB : u.coversA;
      const code: ChangeCode = otherCovers ? storedCode(sideOf(d.label) === 'A' ? 'ONLY_A' : 'ONLY_B', sw) : 'NOT_COVERED';
      // toStored swaps sides but not codes: the code is already the stored one
      push(withDetail({ ...blankRow(), story_part: u.label, covered: otherCovers, change_code: code, valid: true }, d), fallbackProv, [d]);
    }
  }
  const all = [...cp.data.A.details, ...cp.data.B.details];
  const missing = all.filter((d) => !done.has(d.label));
  if (missing.length) throw new Error(`pair ${cp.data.pair.idx}: ${missing.length} detail(s) got no row; refusing`);
  return rows;
}

/** One review item in the STORED labelling (detail ids of the earlier / later telling), as the composed run records it in params.v3.review. */
export interface StoredReviewItem {
  pair_id: string;
  detail_id_a: number;
  detail_id_b: number;
  /** 'parts' (step 2) or 'code' (step 3); align-v4 (s4/v4-logic.ts): 'lookup' (final by code from the look-up) or 'code' (the code prompt) */
  source: 'parts' | 'code' | 'lookup';
  contra: ContraAnswer | 'failed' | null;
  contra_subtype: SimilarSubtype | null;
  /** the code the composed row carries after step 4, or UNPAIRED (both details coded as unpaired) */
  result: ReviewResult;
  result_subtype: SimilarSubtype | null;
  story_part: string;
}

/** Step-4 review items of a pair in the STORED labelling. Subtypes are "later relative to earlier", as on every stored row. */
export function reviewItemsStored(cp: ChainPair): StoredReviewItem[] {
  return cp.review.map((r) => {
    const [a, b] = cp.data.swapped ? [r.b, r.a] : [r.a, r.b];
    return {
      pair_id: cp.data.pair.pair_id, detail_id_a: a.id, detail_id_b: b.id, source: r.source, contra: r.contra, contra_subtype: storedSubtype(r.contraSubtype, cp.data.swapped),
      result: r.result, result_subtype: storedSubtype(r.resultSubtype, cp.data.swapped), story_part: r.storyPart,
    };
  });
}

/** Pairs to look at (S8 of the review): the composed run records their ids in params.v3.flags. */
export interface V3Flags { step3_failed: string[]; start_unverified: string[]; start_tolerant: string[]; context_unlocated: string[] }

export function flagsOf(cps: ReadonlyArray<ChainPair>): V3Flags {
  const ids = (f: (cp: ChainPair) => boolean) => cps.filter(f).map((cp) => cp.data.pair.pair_id).sort();
  return { step3_failed: ids((cp) => cp.step3Failed), start_unverified: ids((cp) => cp.startUnverified), start_tolerant: ids((cp) => cp.startTolerant > 0), context_unlocated: ids((cp) => cp.contextUnlocated > 0) };
}

// ---- flow -----------------------------------------------------------------------------------------------------------------

export function sumCounts(cps: ReadonlyArray<ChainPair>): Dropped {
  const out: Dropped = {};
  for (const cp of cps) for (const [k, n] of Object.entries(cp.counts)) bump(out, k, n);
  return out;
}

/** Printable flow lines of the align-v3 chain: one line per failure case and per code-made decision (counts only, no ids). */
export function v3FlowLines(cps: ReadonlyArray<ChainPair>, rows: ReadonlyArray<ParsedAlignment>, withContra: boolean): string[] {
  const c = sumCounts(cps);
  const n = (k: string) => c[k] ?? 0;
  const byPrefix = (p: string) => Object.entries(c).filter(([k]) => k.startsWith(p)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k.slice(p.length)} ${v}`);
  const show = (p: string) => { const xs = byPrefix(p); return xs.length ? xs.join(', ') : 'none'; };
  const review = cps.flatMap((cp) => cp.review);
  const f = flagsOf(cps);
  const L = [
    `ALIGN-V3 FLOW: ${cps.length} pairs; map verdict yes ${n('map.verdict.yes')}, no ${n('map.verdict.no')}, unclear ${n('map.verdict.unclear')}; evidence unverified after retries ${n('map.unverified')} (excluded)`,
    `  map step failed after retries (pair excluded, counted as no usable answer): ${show('map.failed.')}`,
    `  map: ${n('map.parts')} story parts, ${n('map.units')} units (${n('map.split_parts')} parts split at over ${S4V3.maxDetailsPerUnit} details on one side); details that could not be placed (invalid 'detail_not_placed'): ${n('map.details_unplaced')}`,
    `  map: start quotes given ${n('map.starts_given')}; placed by the tolerant rule (map-v2) ${n('map.start_tolerant')} in ${n('map.pairs_with_tolerant_starts')} pairs (pairs flagged); not placed ${n('map.start_unverified')} in ${n('map.pairs_with_unverified_starts')} pairs (pairs flagged; map-v2: that start is unknown, its details fall in the part before and the other telling's unpaired details there are invalid '${COVERAGE_UNKNOWN}'; map-v1: that part counts as not covered); last answers used after the retries with starts not placed: ${n('map.last_answer_with_unverified_starts')}`,
    `  context: details whose context could not be located at their own occurrence (shown without context; pairs flagged): ${n('context.unlocated')} in ${f.context_unlocated.length} pairs`,
    `  parts: ${n('parts.requests')} requests; failed after retries: ${show('parts.failed.')} -> ${n('parts.failed_details')} details stored as invalid 'detail_not_aligned' (never ONLY_A / ONLY_B; the pair stays in)`,
    `  parts: last answers that left details out of pairs, others and unmatched: ${n('parts.last_answer_with_unaccounted')} -> ${n('parts.unaccounted_details')} details stored as invalid 'detail_not_accounted'`,
    `  parts: pairs CONSISTENT ${n('parts.pair.CONSISTENT')}, SIMILAR ${n('parts.pair.SIMILAR')}, CONTRADICTORY ${n('parts.pair.CONTRADICTORY')}; entries dropped by code: ${show('parts.dropped.')}`,
    `  OTHER valid: ${show('other.valid.')}; OTHER invalid (stored as invalid rows, never recoded): ${show('other.invalid.')}`,
  ];
  if (withContra) {
    L.push(`  contra-1 (step 4 on step-2 CONTRADICTORY; recodes the pair, and every one goes to review) answers by segment of the pair (MIXED: its details are in different segments): ${show('contra1.answer.')}; failed after retries (kept CONTRADICTORY): ${show('contra1.failed.')}`);
  }
  L.push(
    `  propose: ${n('propose.requests')} requests; failed after retries: ${show('propose.failed.')}; proposals kept ${n('propose.kept')}, same pair from both sides ${n('propose.duplicate')}; dropped: ${show('propose.dropped.')}`,
    `  code: ${n('code.requests')} requests; failed after retries: ${show('code.failed.')}; pairs CONSISTENT ${n('code.pair.CONSISTENT')}, SIMILAR ${n('code.pair.SIMILAR')}, CONTRADICTORY ${n('code.pair.CONTRADICTORY')}; dropped: ${show('code.dropped.')}`,
    `  code: last answers that left proposals undecided: ${n('code.last_answer_with_unaccounted')} -> ${n('code.unaccounted_details')} details stored as invalid 'detail_not_accounted'`,
    `  pairs flagged because step 3 failed (they keep their step-2 rows): ${n('step3.flagged_pairs')}`,
  );
  if (withContra) L.push(`  contra-2 (step 4 on step-3 CONTRADICTORY) answers by segment: ${show('contra2.answer.')}; failed after retries (kept CONTRADICTORY): ${show('contra2.failed.')}`);
  if (n('propose.v2.pairs') > 0) {
    L.push(
      `  propose rule v2 (build note 26): proposals added to v1's ${n('propose.v2.added')} (${show('propose.v2.added.')}); swapped ids read back ${n('propose.v2.swapped_read_back')} (also in v1's proposal_unknown_id); still dropped: ${show('propose.v2.dropped.')}`,
      `  code2 (step 3 on the proposals only v2 keeps): ${n('code2.requests')} requests; failed after retries: ${show('code2.failed.')}; pairs CONSISTENT ${n('code2.pair.CONSISTENT')}, SIMILAR ${n('code2.pair.SIMILAR')}, CONTRADICTORY ${n('code2.pair.CONTRADICTORY')}; dropped: ${show('code2.dropped.')}; last answers that left proposals undecided: ${n('code2.last_answer_with_unaccounted')} -> ${n('code2.unaccounted_details')} details stored as invalid 'detail_not_accounted'`,
    );
    if (withContra) L.push(`  contra3 (step 4 on code2's CONTRADICTORY) answers by segment: ${show('contra3.answer.')}; failed after retries (kept CONTRADICTORY): ${show('contra3.failed.')}`);
  }
  const ans = (x: ReviewItem['contra']) => review.filter((r) => r.contra === x).length;
  const res = (x: ReviewResult) => review.filter((r) => r.result === x).length;
  L.push(`  CONTRADICTORY for the owner's review (§8b): ${review.length} (step 2 ${review.filter((r) => r.source === 'parts').length}, step 3 ${review.filter((r) => r.source === 'code').length})` +
    (withContra
      ? `; step 4 said keep ${ans('keep')}, similar ${ans('similar')}, consistent ${ans('consistent')}, not the same detail ${ans('not_same')}, failed ${ans('failed')}; composed as CONTRADICTORY ${res('CONTRADICTORY')}, SIMILAR ${res('SIMILAR')}, CONSISTENT ${res('CONSISTENT')}, unpaired ${res('UNPAIRED')} (an owner-confirmed one counts as CONTRADICTORY in S7 whatever step 4 made of it)`
      : '; no step 4 in this chain'));
  const codes = new Map<string, number>();
  for (const r of rows) { const k = r.valid ? String(r.change_code) : `invalid:${r.error}`; codes.set(k, (codes.get(k) ?? 0) + 1); }
  L.push(`  composed rows: ${[...codes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return L;
}
