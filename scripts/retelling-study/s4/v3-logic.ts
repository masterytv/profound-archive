/**
 * S4 align-v3, the pure core (owner decision 2026-12-09, arm H; research/retelling-study/S4-FIX-DESIGN.md; lib/config.ts S4V3). No database,
 * no API. One pair of tellings goes through a chain of steps, each its own run (s4/v3-stage.ts):
 *
 *   1 map      same-event verdict, and the story parts with a verified START quote in each telling (or null: that telling does not cover
 *              the part). Code assigns every detail to a part by its S3 quote offset; a part with more than 40 details on one side is
 *              split by code at quote offsets into units (both sides into the same number of units, never by segment type).
 *   2 parts    one request per unit with details on both sides: one-to-one pairs (CONSISTENT / SIMILAR / CONTRADICTORY) and OTHER
 *              (repeat / correction with the id of the earlier detail, checked by code; aside without one).
 *   4 contra-1 one request per CONTRADICTORY of step 2 (RT_MODEL_CONTRA): keep, similar, consistent or not_same. A SECOND OPINION FOR
 *              REVIEW, not a filter: the code stays CONTRADICTORY (only the owner's confirmation counts, C2) except for not_same, which
 *              unpairs the two details so step 3 can look again. Every CONTRADICTORY goes to review with this answer (reviewItems).
 *   3 propose  details still unpaired in unit k of one telling against the unpaired ones of units k-1, k, k+1 of the other (chunks of 30):
 *              possible matches only. Code drops unknown ids, pairs step 4 called not_same, and every proposal of a detail proposed with
 *              two different partners (conflicts); a step-2 pair always wins (only unpaired details are shown).
 *     code     the remaining proposals, coded by the align-v3 prompt with their quotes and context (chunks of 10); only proposed pairs count.
 *              A pair found this way takes the story part of the EARLIER telling's detail.
 *   4 contra-2 as contra-1, for the CONTRADICTORY of the code step (not_same unpairs; no further step).
 *   compose    the final rt_alignments rows (judgement row + one row per alignable detail), all at attempt 1.
 *
 * Blinding as align-v2: one recorded A/B coin per pair (assignmentSwapped) for every step; the model never sees the part (NDE / BACKSTORY),
 * the order or a date; every text it sees is the experiencer-only transcript (s4/logic.ts experiencerText), context included.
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
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import type { NormalizedTranscript } from '../lib/quotes';
import { buildView, quoteContext, type TextView } from '../s6/text-view';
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
  /** about S4V3.contextWords words of the experiencer-only text either side of the quote */
  before: string;
  after: string;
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

/** About `words` words either side of a quote, from the experiencer-only text the model sees (no other speaker's words). */
export function contextOf(view: TextView, quote: string, words: number = S4V3.contextWords): { before: string; after: string } {
  const q = quoteContext(view, quote, null, wordCount(quote) + 2 * words);
  return q.located ? { before: q.before, after: q.after } : { before: '', after: '' };
}

/** One side of a pair: details placed in the experiencer's spans, labelled in quote order, each with its context. */
export function buildSide(
  side: 'A' | 'B', video: string, nt: NormalizedTranscript, mergedSpans: Span[], shown: string,
  details: ReadonlyArray<{ id: number; part: 'NDE' | 'BACKSTORY'; text: string; quote: string }>,
): V3Side {
  const view = buildView(shown);
  const placed = details.map((d) => {
    const v = verifyQuoteInSpans(d.quote, nt, mergedSpans);
    return { ...d, offset: v.verified ? v.offset : null, ...contextOf(view, d.quote) };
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
  /** the model says this telling covers the part (a start quote was given, verified or not) */
  coversA: boolean;
  coversB: boolean;
  /** verified start offsets (null: none given, or it did not verify) */
  startA: number | null;
  startB: number | null;
}

export interface MapEvidence {
  sameEvent: SameEvent;
  quoteA: string; quoteB: string;
  offsetA: number | null; offsetB: number | null;
}

export type MapParse =
  | { kind: 'bad'; error: string; evidence: MapEvidence | null }
  | { kind: 'ok'; evidence: MapEvidence; parts: MapPart[]; startsUnverified: { a: number; b: number } };

export function parseMap(text: string, schema: JsonSchema, A: V3Side, B: V3Side): MapParse {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error', evidence: null }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}`, evidence: null };
  const d = doc as { same_event: SameEvent; event_quote_a: string; event_quote_b: string; parts: Array<{ label: string; start_quote_a: string | null; start_quote_b: string | null }> };
  const ja = verifyQuoteInSpans(d.event_quote_a, A.nt, A.spans), jb = verifyQuoteInSpans(d.event_quote_b, B.nt, B.spans);
  const evidence: MapEvidence = { sameEvent: d.same_event, quoteA: d.event_quote_a, quoteB: d.event_quote_b, offsetA: ja.verified ? ja.offset : null, offsetB: jb.verified ? jb.offset : null };
  if (!ja.verified || !jb.verified) return { kind: 'bad', error: SAME_EVENT_UNVERIFIED, evidence };
  if (d.same_event !== 'yes') return { kind: 'ok', evidence, parts: [], startsUnverified: { a: 0, b: 0 } };
  if (d.parts.length === 0) return { kind: 'bad', error: 'map_no_parts', evidence };
  if (d.parts.length > S4V3.maxParts) return { kind: 'bad', error: 'map_too_many_parts', evidence };
  const unv = { a: 0, b: 0 };
  const parts: MapPart[] = [];
  for (const [k, p] of d.parts.entries()) {
    const label = p.label.trim();
    if (label === '') return { kind: 'bad', error: 'map_empty_label', evidence };
    const start = (q: string | null, s: V3Side, key: 'a' | 'b'): number | null => {
      if (q === null) return null;
      const v = verifyQuoteInSpans(q, s.nt, s.spans);
      if (!v.verified) { unv[key]++; return null; }
      return v.offset;
    };
    parts.push({ k, label, coversA: p.start_quote_a !== null, coversB: p.start_quote_b !== null, startA: start(p.start_quote_a, A, 'a'), startB: start(p.start_quote_b, B, 'b') });
  }
  // every detail must fall into a part: each telling needs at least one verified start
  if (!parts.some((p) => p.startA !== null) || !parts.some((p) => p.startB !== null)) return { kind: 'bad', error: 'map_no_verified_start', evidence };
  return { kind: 'ok', evidence, parts, startsUnverified: unv };
}

export interface Unit {
  /** place in the unit order (the neighbours of step 3 are u-1 and u+1) */
  u: number;
  /** the map part it comes from, and the part's label (stored as story_part) */
  k: number;
  label: string;
  coversA: boolean;
  coversB: boolean;
  a: V3Detail[];
  b: V3Detail[];
}

/** k of the part a detail falls into: the last verified start at or before its offset, else the first start of that telling. */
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
    for (let j = 0; j < n; j++) units.push({ u: units.length, k: p.k, label: p.label, coversA: p.coversA, coversB: p.coversB, a: sa[j], b: sb[j] });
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

export function codeUserMessage(a: ReadonlyArray<V3Detail>, b: ReadonlyArray<V3Detail>): string {
  return `Possible matches to decide. Details of telling A (JSON):\n${list(a)}\n\nDetails of telling B (JSON):\n${list(b)}`;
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

export type AlignV3Parse = { kind: 'bad'; error: string } | { kind: 'ok'; pairs: CodedPair[]; others: OtherClaim[]; dropped: Dropped };

/**
 * An align-v3 answer (parts and code steps). `allowed`: the code step's proposals (pairLabel); a pair outside them is dropped. `allowOthers`:
 * false in the code step (an OTHER there is dropped and counted: the lists are proposals, not a part).
 */
export function parseAlignV3(text: string, schema: JsonSchema, listA: ReadonlyArray<V3Detail>, listB: ReadonlyArray<V3Detail>, o: { allowed?: ReadonlySet<string>; allowOthers: boolean }): AlignV3Parse {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}` };
  const d = doc as { pairs: Array<{ a_id: string; b_id: string; change_code: PairCode; similar_subtype: SimilarSubtype | null }>; others: Array<{ id: string; kind: OtherKind; earlier_id: string | null }> };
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
  return { kind: 'ok', pairs, others, dropped };
}

export type ProposeParse = { kind: 'bad'; error: string } | { kind: 'ok'; proposals: Array<{ x: V3Detail; y: V3Detail }>; dropped: Dropped };

export function parsePropose(text: string, schema: JsonSchema, xs: ReadonlyArray<V3Detail>, ys: ReadonlyArray<V3Detail>): ProposeParse {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}` };
  const d = doc as { proposals: Array<{ id: string; candidate_id: string }> };
  const mx = new Map(xs.map((x) => [x.label, x])), my = new Map(ys.map((y) => [y.label, y]));
  const used = new Set<string>();
  const dropped: Dropped = {};
  const proposals: Array<{ x: V3Detail; y: V3Detail }> = [];
  for (const p of d.proposals) {
    const x = mx.get(p.id), y = my.get(p.candidate_id);
    if (!x || !y) { bump(dropped, 'proposal_unknown_id'); continue; }
    if (used.has(x.label) || used.has(y.label)) { bump(dropped, 'proposal_reuses_detail'); continue; }
    used.add(x.label); used.add(y.label);
    proposals.push({ x, y });
  }
  return { kind: 'ok', proposals, dropped };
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

/** The final answer of one request of a step run, as read back from the database (s4/v3-stage.ts readOutcomes). */
export type Outcome = { ok: true; text: string; prov: Prov } | { ok: false; error: string; prov: Prov | null };

export type StepName = 'map' | 'parts' | 'contra1' | 'propose' | 'code' | 'contra2';
export const PRIMARY_STEPS: readonly StepName[] = ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'];
/** The recall check (§8a) runs steps 1 to 3 only, so it stays independent of step 4's model. */
export const RECALL_STEPS: readonly StepName[] = ['map', 'parts', 'propose', 'code'];

export interface FinalPair extends CodedPair {
  source: 'parts' | 'code';
  /** stored as story_part */
  storyPart: string;
  prov: Prov;
  /** step 4's answer, when asked */
  contra: ContraAnswer | 'failed' | null;
  contraSubtype: SimilarSubtype | null;
}

/** One CONTRADICTORY of step 2 or 3, for the owner's review (§8b), with step 4's answer (also when step 4 unpaired it). */
export interface ReviewItem { a: V3Detail; b: V3Detail; source: 'parts' | 'code'; contra: ContraAnswer | 'failed' | null; contraSubtype: SimilarSubtype | null; storyPart: string }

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
  /** pairs step 4 called not_same (step 3 may not pair them again) */
  rejected: Set<string>;
  review: ReviewItem[];
  proposals: Array<{ a: V3Detail; b: V3Detail }>;
  /** a propose or code request of this pair failed: it keeps its step-2 rows and is flagged */
  step3Failed: boolean;
  counts: Dropped;
}

export function newChainPair(data: V3PairData): ChainPair {
  return {
    data, verdict: null, mapError: null, mapProv: null, evidence: null, units: [], unitOf: new Map(), unplaced: [], failedUnits: new Map(),
    pairs: new Map(), others: new Map(), rejected: new Set(), review: [], proposals: [], step3Failed: false, counts: {},
  };
}

/** A request of a step: its key, the user message and how its answer is parsed (the same function the run's store() and the chain use). */
export interface StepRequest { key: string; user: string; words: number; check(text: string): { ok: true } | { ok: false; error: string } }

const K = (cp: ChainPair) => `p${cp.data.pair.idx}`;
const words = (s: string) => wordCount(s);
const pairedLabels = (cp: ChainPair) => { const s = new Set<string>(); for (const p of cp.pairs.values()) { s.add(p.a.label); s.add(p.b.label); } return s; };

// step 1
export function mapRequests(cp: ChainPair, schema: JsonSchema): StepRequest[] {
  const user = mapUserMessage(cp.data.shownA, cp.data.shownB);
  return [{ key: K(cp), user, words: words(cp.data.shownA) + words(cp.data.shownB), check: (t) => { const r = parseMap(t, schema, cp.data.A, cp.data.B); return r.kind === 'ok' ? { ok: true } : { ok: false, error: r.error }; } }];
}

export function applyMap(cp: ChainPair, out: Outcome | undefined, schema: JsonSchema): void {
  if (!out) throw new Error(`map step has no answer for pair ${cp.data.pair.idx}`);
  cp.mapProv = out.prov;
  if (!out.ok) {
    cp.verdict = out.error === SAME_EVENT_UNVERIFIED ? 'unverified' : 'failed';
    cp.mapError = out.error;
    bump(cp.counts, out.error === SAME_EVENT_UNVERIFIED ? 'map.unverified' : `map.failed.${out.error}`);
    return;
  }
  const r = parseMap(out.text, schema, cp.data.A, cp.data.B);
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
  bump(cp.counts, 'map.start_unverified', r.startsUnverified.a + r.startsUnverified.b);
  bump(cp.counts, 'map.details_unplaced', cp.unplaced.length);
}

// step 2
export function partsRequests(cp: ChainPair, schema: JsonSchema): StepRequest[] {
  if (cp.verdict !== 'yes') return [];
  return cp.units.filter((u) => u.a.length > 0 && u.b.length > 0).map((u) => {
    const user = partsUserMessage(u.label, u.a, u.b);
    return { key: `${K(cp)}-u${u.u}`, user, words: words(user), check: (t: string) => { const r = parseAlignV3(t, schema, u.a, u.b, { allowOthers: true }); return r.kind === 'ok' ? { ok: true as const } : { ok: false as const, error: r.error }; } };
  });
}

export function applyParts(cp: ChainPair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema): void {
  for (const req of partsRequests(cp, schema)) {
    const u = cp.units[Number(req.key.split('-u')[1])];
    const out = outs.get(req.key);
    if (!out) throw new Error(`parts step has no answer for ${req.key}`);
    bump(cp.counts, 'parts.requests');
    if (!out.ok) { cp.failedUnits.set(u.u, out.prov); bump(cp.counts, `parts.failed.${out.error}`); bump(cp.counts, 'parts.failed_details', u.a.length + u.b.length); continue; }
    const r = parseAlignV3(out.text, schema, u.a, u.b, { allowOthers: true });
    if (r.kind !== 'ok') throw new Error(`parts answer ${req.key} was stored as usable but does not parse now (${r.error}); refusing`);
    for (const [k, n] of Object.entries(r.dropped)) bump(cp.counts, `parts.dropped.${k}`, n);
    for (const p of r.pairs) {
      cp.pairs.set(pairLabel(p.a.label, p.b.label), { ...p, source: 'parts', storyPart: u.label, prov: out.prov, contra: null, contraSubtype: null });
      bump(cp.counts, `parts.pair.${p.code}`);
    }
    for (const o of r.others) {
      cp.others.set(o.d.label, { ...o, prov: out.prov, storyPart: u.label });
      bump(cp.counts, o.error ? `other.invalid.${o.error}` : `other.valid.${o.kind}`);
    }
  }
}

// step 4 (contra-1 after parts, contra-2 after code)
function contraTargets(cp: ChainPair, source: 'parts' | 'code'): FinalPair[] {
  return [...cp.pairs.values()].filter((p) => p.source === source && p.code === 'CONTRADICTORY')
    .sort((x, y) => labelNo(x.a.label) - labelNo(y.a.label) || labelNo(x.b.label) - labelNo(y.b.label));
}

export function contraRequests(cp: ChainPair, source: 'parts' | 'code', schema: JsonSchema): StepRequest[] {
  return contraTargets(cp, source).map((p, n) => {
    const user = contraUserMessage(p.a, p.b);
    return { key: `${K(cp)}-c${n}`, user, words: words(user), check: (t: string) => { const r = parseContra(t, schema); return r.kind === 'ok' ? { ok: true as const } : { ok: false as const, error: r.error }; } };
  });
}

/** Applies step 4. `outs` null: the chain has no step 4 (the recall check); the CONTRADICTORY are listed for review without an answer. */
export function applyContra(cp: ChainPair, source: 'parts' | 'code', outs: ReadonlyMap<string, Outcome> | null, schema: JsonSchema): void {
  const step = source === 'parts' ? 'contra1' : 'contra2';
  for (const [n, p] of contraTargets(cp, source).entries()) {
    if (outs === null) { cp.review.push({ a: p.a, b: p.b, source, contra: null, contraSubtype: null, storyPart: p.storyPart }); continue; }
    const out = outs.get(`${K(cp)}-c${n}`);
    if (!out) throw new Error(`${step} has no answer for ${K(cp)}-c${n}`);
    const seg = (sideOfEarlier(cp, p)).part;
    if (!out.ok) {
      p.contra = 'failed';
      bump(cp.counts, `${step}.failed.${out.error}`);
      bump(cp.counts, `${step}.answer.failed.${seg}`);
    } else {
      const r = parseContra(out.text, schema);
      if (r.kind !== 'ok') throw new Error(`${step} answer ${K(cp)}-c${n} was stored as usable but does not parse now (${r.error}); refusing`);
      p.contra = r.answer;
      p.contraSubtype = r.subtype;
      bump(cp.counts, `${step}.answer.${r.answer}.${seg}`);
      if (r.answer === 'not_same') { const k = pairLabel(p.a.label, p.b.label); cp.pairs = new Map([...cp.pairs].filter(([x]) => x !== k)); cp.rejected.add(k); }
    }
    cp.review.push({ a: p.a, b: p.b, source, contra: p.contra, contraSubtype: p.contraSubtype, storyPart: p.storyPart });
  }
}

/** The detail of the EARLIER telling in a model-labelled pair (stored a): model A unless the pair is swapped. */
function sideOfEarlier(cp: ChainPair, p: { a: V3Detail; b: V3Detail }): V3Detail {
  return cp.data.swapped ? p.b : p.a;
}

// step 3: propose
/** Unpaired details that step 3 may pair: placed, not in a failed unit, not paired, not an OTHER (valid or not). */
function eligible(cp: ChainPair): Set<string> {
  const paired = pairedLabels(cp);
  const out = new Set<string>();
  for (const u of cp.units) {
    if (cp.failedUnits.has(u.u)) continue;
    for (const d of [...u.a, ...u.b]) if (!paired.has(d.label) && !cp.others.has(d.label)) out.add(d.label);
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

export function applyPropose(cp: ChainPair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema): void {
  const raw: Array<{ a: V3Detail; b: V3Detail }> = [];
  for (const req of proposeRequests(cp, schema)) {
    const out = outs.get(req.key);
    if (!out) throw new Error(`propose step has no answer for ${req.key}`);
    bump(cp.counts, 'propose.requests');
    if (!out.ok) { cp.step3Failed = true; bump(cp.counts, `propose.failed.${out.error}`); continue; }
    const { xs, ys } = proposeLists(cp, req.key);
    const r = parsePropose(out.text, schema, xs, ys);
    if (r.kind !== 'ok') throw new Error(`propose answer ${req.key} was stored as usable but does not parse now (${r.error}); refusing`);
    for (const [k, n] of Object.entries(r.dropped)) bump(cp.counts, `propose.dropped.${k}`, n);
    for (const p of r.proposals) raw.push(sideOf(p.x.label) === 'A' ? { a: p.x, b: p.y } : { a: p.y, b: p.x });
  }
  // the same pair proposed from both sides is one proposal
  const uniq = new Map<string, { a: V3Detail; b: V3Detail }>();
  for (const p of raw) {
    const k = pairLabel(p.a.label, p.b.label);
    if (uniq.has(k)) bump(cp.counts, 'propose.duplicate');
    else uniq.set(k, p);
  }
  // step 4 said these are not the same detail: not paired again
  const open = [...uniq].filter(([k]) => { const no = cp.rejected.has(k); if (no) bump(cp.counts, 'propose.dropped.rejected_by_contra'); return !no; }).map(([, p]) => p);
  // a detail proposed with two different partners: every proposal of it is dropped (conflict)
  const partners = new Map<string, number>();
  for (const p of open) for (const l of [p.a.label, p.b.label]) partners.set(l, (partners.get(l) ?? 0) + 1);
  const kept: Array<{ a: V3Detail; b: V3Detail }> = [];
  for (const p of open) {
    if ((partners.get(p.a.label) ?? 0) > 1 || (partners.get(p.b.label) ?? 0) > 1) bump(cp.counts, 'propose.dropped.conflict');
    else kept.push(p);
  }
  kept.sort((x, y) => labelNo(x.a.label) - labelNo(y.a.label) || labelNo(x.b.label) - labelNo(y.b.label));
  cp.proposals = kept;
  bump(cp.counts, 'propose.kept', kept.length);
}

// step 3: code
function codeChunks(cp: ChainPair): Array<Array<{ a: V3Detail; b: V3Detail }>> {
  const out: Array<Array<{ a: V3Detail; b: V3Detail }>> = [];
  for (let i = 0; i < cp.proposals.length; i += S4V3.codeChunk) out.push(cp.proposals.slice(i, i + S4V3.codeChunk));
  return out;
}
const codeLists = (chunk: ReadonlyArray<{ a: V3Detail; b: V3Detail }>) => ({
  a: [...chunk.map((p) => p.a)].sort((x, y) => labelNo(x.label) - labelNo(y.label)),
  b: [...chunk.map((p) => p.b)].sort((x, y) => labelNo(x.label) - labelNo(y.label)),
  allowed: new Set(chunk.map((p) => pairLabel(p.a.label, p.b.label))),
});

export function codeRequests(cp: ChainPair, schema: JsonSchema): StepRequest[] {
  return codeChunks(cp).map((chunk, n) => {
    const l = codeLists(chunk);
    const user = codeUserMessage(l.a, l.b);
    return { key: `${K(cp)}-q${n}`, user, words: words(user), check: (t: string) => { const r = parseAlignV3(t, schema, l.a, l.b, { allowed: l.allowed, allowOthers: false }); return r.kind === 'ok' ? { ok: true as const } : { ok: false as const, error: r.error }; } };
  });
}

export function applyCode(cp: ChainPair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema): void {
  for (const [n, chunk] of codeChunks(cp).entries()) {
    const out = outs.get(`${K(cp)}-q${n}`);
    if (!out) throw new Error(`code step has no answer for ${K(cp)}-q${n}`);
    bump(cp.counts, 'code.requests');
    if (!out.ok) { cp.step3Failed = true; bump(cp.counts, `code.failed.${out.error}`); continue; }
    const l = codeLists(chunk);
    const r = parseAlignV3(out.text, schema, l.a, l.b, { allowed: l.allowed, allowOthers: false });
    if (r.kind !== 'ok') throw new Error(`code answer ${K(cp)}-q${n} was stored as usable but does not parse now (${r.error}); refusing`);
    for (const [k, c] of Object.entries(r.dropped)) bump(cp.counts, `code.dropped.${k}`, c);
    for (const p of r.pairs) {
      // a pair found by step 3 takes the story part of the earlier telling's detail
      const storyPart = cp.unitOf.get(sideOfEarlier(cp, p).label)!.label;
      cp.pairs.set(pairLabel(p.a.label, p.b.label), { ...p, source: 'code', storyPart, prov: out.prov, contra: null, contraSubtype: null });
      bump(cp.counts, `code.pair.${p.code}`);
    }
  }
  if (cp.step3Failed) bump(cp.counts, 'step3.flagged_pairs');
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
      // unpaired: ONLY_A / ONLY_B when the other telling covers the part (step 1), otherwise NOT_COVERED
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

/** Step-4 review items of a pair in the STORED labelling (detail ids of the earlier / later telling). */
export function reviewItemsStored(cp: ChainPair): Array<{ pair_id: string; detail_id_a: number; detail_id_b: number; source: 'parts' | 'code'; contra: ContraAnswer | 'failed' | null; contra_subtype: SimilarSubtype | null; story_part: string }> {
  return cp.review.map((r) => {
    const [a, b] = cp.data.swapped ? [r.b, r.a] : [r.a, r.b];
    // step 4 reads subtypes as "B relative to A" like step 2: stored as later relative to earlier
    return { pair_id: cp.data.pair.pair_id, detail_id_a: a.id, detail_id_b: b.id, source: r.source, contra: r.contra, contra_subtype: storedSubtype(r.contraSubtype, cp.data.swapped), story_part: r.storyPart };
  });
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
  const L = [
    `ALIGN-V3 FLOW: ${cps.length} pairs; map verdict yes ${n('map.verdict.yes')}, no ${n('map.verdict.no')}, unclear ${n('map.verdict.unclear')}; evidence unverified after retries ${n('map.unverified')} (excluded)`,
    `  map step failed after retries (pair excluded, counted as no usable answer): ${show('map.failed.')}`,
    `  map: ${n('map.parts')} story parts, ${n('map.units')} units (${n('map.split_parts')} parts split at over ${S4V3.maxDetailsPerUnit} details on one side); start quotes that did not verify: ${n('map.start_unverified')}; details that could not be placed (invalid 'detail_not_placed'): ${n('map.details_unplaced')}`,
    `  parts: ${n('parts.requests')} requests; failed after retries: ${show('parts.failed.')} -> ${n('parts.failed_details')} details stored as invalid 'detail_not_aligned' (never ONLY_A / ONLY_B; the pair stays in)`,
    `  parts: pairs CONSISTENT ${n('parts.pair.CONSISTENT')}, SIMILAR ${n('parts.pair.SIMILAR')}, CONTRADICTORY ${n('parts.pair.CONTRADICTORY')}; entries dropped by code: ${show('parts.dropped.')}`,
    `  OTHER valid: ${show('other.valid.')}; OTHER invalid (stored as invalid rows, never recoded): ${show('other.invalid.')}`,
  ];
  if (withContra) {
    L.push(`  contra-1 (step 4 on step-2 CONTRADICTORY; second opinion for review, not a filter) answers by segment of the earlier telling's detail: ${show('contra1.answer.')}; failed after retries (kept, to review): ${show('contra1.failed.')}`);
  }
  L.push(
    `  propose: ${n('propose.requests')} requests; failed after retries: ${show('propose.failed.')}; proposals kept ${n('propose.kept')}, same pair from both sides ${n('propose.duplicate')}; dropped: ${show('propose.dropped.')}`,
    `  code: ${n('code.requests')} requests; failed after retries: ${show('code.failed.')}; pairs CONSISTENT ${n('code.pair.CONSISTENT')}, SIMILAR ${n('code.pair.SIMILAR')}, CONTRADICTORY ${n('code.pair.CONTRADICTORY')}; dropped: ${show('code.dropped.')}`,
    `  pairs flagged because step 3 failed (they keep their step-2 rows): ${n('step3.flagged_pairs')}`,
  );
  if (withContra) L.push(`  contra-2 (step 4 on step-3 CONTRADICTORY) answers by segment: ${show('contra2.answer.')}; failed after retries (kept, to review): ${show('contra2.failed.')}`);
  const ans = (x: ReviewItem['contra']) => review.filter((r) => r.contra === x).length;
  L.push(`  CONTRADICTORY for the owner's review (§8b): ${review.length} (step 2 ${review.filter((r) => r.source === 'parts').length}, step 3 ${review.filter((r) => r.source === 'code').length})` +
    (withContra ? `; step 4 said keep ${ans('keep')}, similar ${ans('similar')}, consistent ${ans('consistent')}, not the same detail ${ans('not_same')} (unpaired), failed ${ans('failed')}` : '; no step 4 in this chain'));
  const codes = new Map<string, number>();
  for (const r of rows) { const k = r.valid ? String(r.change_code) : `invalid:${r.error}`; codes.set(k, (codes.get(k) ?? 0) + 1); }
  L.push(`  composed rows: ${[...codes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return L;
}
