/**
 * S4 align-v4 ("look-up"), the pure core (owner decision 2026-12-10; research/retelling-study/S4-LOOKUP-DESIGN.md; lib/config.ts S4V4).
 * No database, no API. It reuses the align-v3 machinery (s4/v3-logic.ts) wherever it can: the pair data (sides, placed and labelled
 * details with their context), the same-event verdicts of a recorded align-v3 map run, the align-v3 code prompt and parser, contra-v1 and
 * its recoding rule, the Outcome / Prov types and the stored labelling.
 *
 *   step 1  same-event   the map answers of a recorded align-v3 map run, applied as align-v3 applies them (its story parts are not used)
 *   step 2  enrich       per TELLING (keys '<video>-e<chunk>', chunks of S4V4.enrichChunk): a self-standing line, kind (fact / correction /
 *                        aside), corrects and same_as for every placed detail, numbered D1..Dn in quote order. A chain of same_as resolves
 *                        to its first detail, the HEAD. A chunk that fails after the retries: its details are invalid 'enrich_failed'.
 *   step 3  look-up      per pair and direction (keys 'p<idx>-a<chunk>' / 'p<idx>-b<chunk>', chunks of S4V4.lookupChunk heads): every head
 *                        of one telling against the other telling's whole experiencer-only text. Quotes are placed exactly, else by the
 *                        tolerant rule ("the only place within the searched text"); a quote that cannot be placed fails its own head only
 *                        ('lookup_quote_unverified'); the answer is bad (retried) when more than 20% of its heads fail, and the last answer
 *                        after the retries is used head by head. A verified passage is linked to the searched telling's head whose S3 quote
 *                        it overlaps most (a repeat maps to its head); a tie, or exact words that occur more than once, is ambiguous; no
 *                        overlap makes a SUPPLEMENTARY detail candidate (a passage outside NDE / BACKSTORY: 'lookup_passage_outside_parts').
 *   step 4  reconcile    code: a mutual link with the same answer and subtype, touched by no other link, is final. Everything else with a
 *                        link (disagreements, one-direction links, supplementary candidates, one-to-one conflicts) goes to the align-v3
 *                        code prompt, one component per request group (keys 'p<idx>-q<n>'), a conflict with only its conflicting
 *                        proposals. A conflicted head's own passage is a supplementary pair of its own, in a separate request of the same
 *                        step (keys 'p<idx>-s<n>'), used only when the conflict was decided and left the head unpaired. A head left
 *                        unpaired is coded by its own answer; an unconfirmed same / changed / contradicts whose code request failed is
 *                        invalid 'code_failed'.
 *   step 5  contra       contra-v1 on every CONTRADICTORY (keys 'p<idx>-c<n>'), recoding as align-v3 does; every one goes to review.
 *   compose              one row per detail of a same-event pair (story_part 'v4'); repeats take their head's code ('repeat_of:<id>').
 *
 * Everything here works in the MODEL's labelling of align-v3 (A / B from the recorded coin); rows are moved to the stored labelling at the
 * end. Subtypes are always "B relative to A": the B -> A direction's subtype is inverted as soon as it is read.
 */
import { S4V4 } from '../lib/config';
import { wordCount } from '../lib/hash';
import { normalize } from '../lib/quotes';
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import type { SegInfo } from '../s3/logic';
import { buildView, type TextView } from '../s6/text-view';
import { storedCode, storedSubtype, toStored, verifyQuoteInSpans, type ChangeCode, type ParsedAlignment, type SimilarSubtype } from './logic';
import {
  DETAIL_UNACCOUNTED, bestPlaces, checkAlignV3, codeUserMessage, contextAt, contraUserMessage, dropFillers, lastAnswer, occurrences, pairLabel, parseAlignV3, parseContra, spanTokens,
  type ChainPair, type ComposedRow, type ContraAnswer, type Dropped, type Outcome, type PairCode, type Prov, type ReviewResult, type StepRequest, type StoredReviewItem, type V3Detail, type V3Side,
} from './v3-logic';

export const bump = (m: Dropped, k: string, n = 1) => { if (n !== 0) m[k] = (m[k] ?? 0) + n; };
const labelNo = (label: string) => Number(label.slice(1));
const words = (s: string) => wordCount(s);

/** Typed invalid tags of the composed rows (each counted in the flow). */
export const ENRICH_FAILED = 'enrich_failed';
export const LOOKUP_FAILED = 'lookup_failed';
export const LOOKUP_QUOTE_UNVERIFIED = 'lookup_quote_unverified';
export const LOOKUP_PASSAGE_OUTSIDE = 'lookup_passage_outside_parts';
export const LOOKUP_PASSAGE_AMBIGUOUS = 'lookup_passage_ambiguous';
/** The passage lies (mostly) on a detail of the searched telling that cannot be linked: its enrich failed, or it is a correction / aside. */
export const LOOKUP_PASSAGE_UNUSABLE = 'lookup_passage_on_unusable_detail';
export const ARM_E_UNDECIDED = 'arm_e_undecided';
/** A head with a verified same / changed / contradicts whose code request failed after retries (or left it unaccounted for). */
export const CODE_FAILED = 'code_failed';
export const DETAIL_NOT_PLACED = 'detail_not_placed';
/** The look-up answer is bad (retried) when more than S4V4.chunkRetryShare of its heads fail. */
export const LOOKUP_FAILED_SHARE = 'lookup_failed_share';
export const V4_STORY_PART = 'v4';
export const REPEAT_PREFIX = 'repeat_of:';
export const CORRECTION_PREFIX = 'correction_of:';
export const ASIDE = 'aside';

// ---- sides ------------------------------------------------------------------------------------------------------------

/** One telling of a pair as align-v4 sees it: the align-v3 side, the text the model sees, and the experiencer's S2 segments. */
export interface V4Side {
  side: 'A' | 'B';
  s: V3Side;
  shown: string;
  view: TextView;
  /** experiencer segments with their S2 id and type (for a supplementary detail's segment) */
  segs: ReadonlyArray<Pick<SegInfo, 'id' | 'segment_type' | 'start' | 'endExcl' | 'speaker'>>;
  /** the placed details, D1..Dn (label number = D number) */
  placed: V3Detail[];
}

export function v4Side(side: 'A' | 'B', s: V3Side, shown: string, segs: V4Side['segs']): V4Side {
  const placed = s.details.filter((d) => d.offset !== null);
  placed.forEach((d, i) => { if (labelNo(d.label) !== i + 1) throw new Error(`side ${side} of ${s.video}: placed detail ${d.label} is not D${i + 1}`); });
  return { side, s, shown, view: buildView(shown), segs: segs.filter((g) => g.speaker === 'EXPERIENCER'), placed };
}

// ---- step 2: enrich -----------------------------------------------------------------------------------------------------

export type EnrichKind = 'fact' | 'correction' | 'aside';
export interface EnrichEntry { line: string; kind: EnrichKind; corrects: number | null; sameAs: number | null }
export interface EnrichInfo extends EnrichEntry { prov: Prov; long: boolean }

/** The enrich result of one telling: per D number its entry (or its failure) and its head (facts only). */
export interface TellingEnrich {
  video: string;
  size: number;
  info: Map<number, EnrichInfo>;
  failed: Map<number, Prov | null>;
  /** facts only: D number -> D number of its head (itself for a head) */
  head: Map<number, number>;
  counts: Dropped;
}

export const enrichKey = (video: string, c: number) => `${video}-e${c}`;
const dId = (n: number) => `D${n}`;
const dNo = (id: string): number | null => (/^D[1-9][0-9]*$/.test(id) ? Number(id.slice(1)) : null);

export function enrichChunks(size: number): number[][] {
  const out: number[][] = [];
  for (let i = 1; i <= size; i += S4V4.enrichChunk) out.push(Array.from({ length: Math.min(S4V4.enrichChunk, size - i + 1) }, (_, k) => i + k));
  return out;
}

export function enrichUserMessage(shown: string, placed: ReadonlyArray<V3Detail>, chunk: ReadonlyArray<number>): string {
  const ref = placed.map((d, i) => '  ' + JSON.stringify({ id: dId(i + 1), description: d.text })).join(',\n');
  const now = chunk.map((n) => '  ' + JSON.stringify({ id: dId(n), description: placed[n - 1].text, quote: placed[n - 1].quote })).join(',\n');
  return `Transcript of the telling (only the experiencer's own words):\n\n${shown}\n\nReference list, every detail of this telling (JSON):\n[\n${ref}\n]\n\nDetails to rewrite now (JSON):\n[\n${now}\n]`;
}

export type EnrichParse = { kind: 'bad'; error: string } | { kind: 'ok'; entries: Map<number, EnrichEntry>; dropped: Dropped };

/** An enrich answer: every chunk id exactly once, links to an EARLIER detail of the telling, corrects exactly on a correction. */
export function parseEnrich(text: string, schema: JsonSchema, chunk: ReadonlyArray<number>): EnrichParse {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}` };
  const d = doc as { details: Array<{ id: string; line: string; kind: EnrichKind; corrects: string | null; same_as: string | null }> };
  const want = new Set(chunk);
  const entries = new Map<number, EnrichEntry>();
  const dropped: Dropped = {};
  for (const e of d.details) {
    const n = dNo(e.id);
    if (n === null || !want.has(n)) return { kind: 'bad', error: 'enrich_unknown_id' };
    if (entries.has(n)) return { kind: 'bad', error: 'enrich_duplicate_id' };
    const link = (x: string | null): number | null | 'bad' => { if (x === null) return null; const m = dNo(x); return m === null || m >= n ? 'bad' : m; };
    const corrects = link(e.corrects), sameAs = link(e.same_as);
    if (corrects === 'bad' || sameAs === 'bad') return { kind: 'bad', error: 'enrich_link_not_earlier' };
    if ((e.kind === 'correction') !== (corrects !== null)) return { kind: 'bad', error: e.kind === 'correction' ? 'enrich_correction_without_target' : 'enrich_corrects_on_non_correction' };
    if (e.kind !== 'fact' && sameAs !== null) bump(dropped, 'same_as_on_non_fact');
    entries.set(n, { line: e.line, kind: e.kind, corrects, sameAs: e.kind === 'fact' ? sameAs : null });
  }
  for (const n of chunk) if (!entries.has(n)) return { kind: 'bad', error: 'enrich_missing_id' };
  return { kind: 'ok', entries, dropped };
}

export function checkEnrich(text: string, schema: JsonSchema, chunk: ReadonlyArray<number>): { ok: true } | { ok: false; error: string } {
  const r = parseEnrich(text, schema, chunk);
  return r.kind === 'ok' ? { ok: true } : { ok: false, error: r.error };
}

export function enrichRequests(video: string, shown: string, placed: ReadonlyArray<V3Detail>, schema: JsonSchema): StepRequest[] {
  return enrichChunks(placed.length).map((chunk, c) => {
    const user = enrichUserMessage(shown, placed, chunk);
    return { key: enrichKey(video, c), user, words: words(user), check: (t: string) => checkEnrich(t, schema, chunk) };
  });
}

/**
 * The enrich result of one telling from its run's outcomes (`outs` null: the telling was not enriched, e.g. a recall-check telling that is
 * in no same-event pair of the primary chain: every detail is 'enrich_failed'). A chunk without a usable answer (a last bad answer
 * included) fails. Heads: a fact whose same_as names a failed detail or a correction / aside is its own head (counted).
 */
export function applyEnrich(video: string, size: number, outs: ReadonlyMap<string, Outcome> | null, schema: JsonSchema): TellingEnrich {
  const te: TellingEnrich = { video, size, info: new Map(), failed: new Map(), head: new Map(), counts: {} };
  for (const [c, chunk] of enrichChunks(size).entries()) {
    const out = outs?.get(enrichKey(video, c));
    if (outs !== null && !out) throw new Error(`enrich step has no answer for ${enrichKey(video, c)}`);
    if (!out || !out.ok) {
      for (const n of chunk) te.failed.set(n, out?.prov ?? null);
      bump(te.counts, out ? `enrich.failed.${out.error}` : 'enrich.failed.not_enriched');
      bump(te.counts, 'enrich.failed_details', chunk.length);
      continue;
    }
    const r = parseEnrich(out.text, schema, chunk);
    if (r.kind !== 'ok') throw new Error(`enrich answer ${enrichKey(video, c)} was stored as usable but does not parse now (${r.error}); refusing`);
    for (const [k, v] of Object.entries(r.dropped)) bump(te.counts, `enrich.dropped.${k}`, v);
    for (const [n, e] of r.entries) {
      const long = words(e.line) > S4V4.enrichLineMaxWords;
      if (long) bump(te.counts, 'enrich.line_over_max_words');
      te.info.set(n, { ...e, prov: out.prov, long });
    }
  }
  for (let n = 1; n <= size; n++) {
    const e = te.info.get(n);
    if (!e) continue;
    bump(te.counts, `enrich.kind.${e.kind}`);
    if (e.kind !== 'fact') continue;
    if (e.sameAs === null) { te.head.set(n, n); bump(te.counts, 'enrich.heads'); continue; }
    const t = te.info.get(e.sameAs);
    if (!t || t.kind !== 'fact') { te.head.set(n, n); bump(te.counts, 'enrich.heads'); bump(te.counts, 'enrich.link_to_failed_or_non_fact'); continue; }
    te.head.set(n, te.head.get(e.sameAs)!);
    bump(te.counts, 'enrich.repeats');
  }
  return te;
}

export const isHead = (te: TellingEnrich, n: number) => te.head.get(n) === n;
export const headsOf = (te: TellingEnrich): number[] => [...te.head].filter(([n, h]) => n === h).map(([n]) => n).sort((x, y) => x - y);

// ---- step 3: look-up ----------------------------------------------------------------------------------------------------

export type LookupAnswer = 'same' | 'changed' | 'contradicts' | 'not_said' | 'not_reached';
const LINKING: ReadonlySet<LookupAnswer> = new Set(['same', 'changed', 'contradicts']);
export const codeOfAnswer = (a: LookupAnswer): PairCode | null => (a === 'same' ? 'CONSISTENT' : a === 'changed' ? 'SIMILAR' : a === 'contradicts' ? 'CONTRADICTORY' : null);
export const invertSubtype = (s: SimilarSubtype | null): SimilarSubtype | null => storedSubtype(s, true);

/** A verified passage of the searched telling (normalised offsets [at, end)). `quote`: as it will be stored (exact: the model's words; tolerant: the transcript's normalised words there). */
export interface Passage { at: number; end: number; quote: string; how: 'exact' | 'tolerant'; multi: boolean }

/** Where a look-up quote is in the searched telling: exact first, else the tolerant rule of map-v2 restated as "the only place within the searched text". */
export function placePassage(quote: string, searched: V3Side): Passage | null {
  const v = verifyQuoteInSpans(quote, searched.nt, searched.spans);
  if (v.verified && v.offset !== null) {
    const nq = normalize(quote);
    const inSp = (o: number) => searched.spans.some((sp) => o >= sp.start && o + nq.length <= sp.endExcl);
    const n = occurrences(searched.nt.normalized, nq).filter(inSp).length;
    return { at: v.offset, end: v.offset + nq.length, quote, how: 'exact', multi: n > 1 };
  }
  const st = S4V4.passageTolerance;
  const raw = normalize(quote).split(' ').filter((x) => x !== '');
  const q = dropFillers(raw.map((t) => ({ t }))).map((x) => x.t);
  if (raw.length < st.minQuoteWords || q.length < st.minWordsAfterFillers) return null;
  const maxD = Math.max(1, Math.floor(st.maxDiffShare * q.length));
  let best = Number.POSITIVE_INFINITY;
  let cands: Array<{ span: number; from: number; to: number }> = [];
  const toks = spanTokens(searched);
  toks.forEach((ts, span) => {
    const r = bestPlaces(q, ts);
    if (r.cost < best) { best = r.cost; cands = []; }
    if (r.cost === best) for (const [from, to] of r.places) cands.push({ span, from, to });
  });
  if (best > maxD || cands.length === 0) return null;
  cands.sort((x, y) => x.span - y.span || x.from - y.from);
  let reach = cands[0].to;
  for (const c of cands.slice(1)) {
    if (c.span !== cands[0].span || c.from > reach) return null;
    reach = Math.max(reach, c.to);
  }
  const pick = [...cands].sort((x, y) => Math.abs(x.to - x.from + 1 - q.length) - Math.abs(y.to - y.from + 1 - q.length) || x.from - y.from)[0];
  const from = toks[pick.span][pick.from], to = toks[pick.span][pick.to];
  const end = to.at + to.t.length;
  return { at: from.at, end, quote: searched.nt.normalized.slice(from.at, end), how: 'tolerant', multi: false };
}

export interface HeadOk { ok: true; answer: LookupAnswer; /** as answered: the SEARCHED telling relative to the facts' telling */ subtype: SimilarSubtype | null; passage: Passage | null; bLine: string | null }
export type HeadParse = HeadOk | { ok: false; tag: typeof LOOKUP_FAILED | typeof LOOKUP_QUOTE_UNVERIFIED; why: string };
export type LookupParse = { kind: 'bad'; error: string } | { kind: 'ok'; heads: Map<number, HeadParse>; failed: number; dropped: Dropped };

/** A look-up answer, head by head. `heads`: D numbers of the chunk; `searched`: the telling the quotes come from. */
export function parseLookup(text: string, schema: JsonSchema, heads: ReadonlyArray<number>, searched: V3Side): LookupParse {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'bad', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'bad', error: `schema: ${errs[0]}` };
  const d = doc as { answers: Array<{ id: string; answer: LookupAnswer; subtype: SimilarSubtype | null; quote: string | null; b_line: string | null }> };
  const want = new Set(heads);
  const dropped: Dropped = {};
  const seen = new Map<number, number>();
  for (const a of d.answers) { const n = dNo(a.id); if (n !== null && want.has(n)) seen.set(n, (seen.get(n) ?? 0) + 1); else bump(dropped, 'unknown_id'); }
  const out = new Map<number, HeadParse>();
  for (const a of d.answers) {
    const n = dNo(a.id);
    if (n === null || !want.has(n) || out.has(n)) continue;
    if (seen.get(n)! > 1) { out.set(n, { ok: false, tag: LOOKUP_FAILED, why: 'duplicate_id' }); continue; }
    if ((a.subtype !== null) !== (a.answer === 'changed')) { out.set(n, { ok: false, tag: LOOKUP_FAILED, why: 'subtype_mismatch' }); continue; }
    if (a.answer === 'not_reached') {
      if (a.quote !== null) bump(dropped, 'quote_on_not_reached');
      out.set(n, { ok: true, answer: 'not_reached', subtype: null, passage: null, bLine: null });
      continue;
    }
    if (a.quote === null || a.quote.trim() === '') { out.set(n, { ok: false, tag: a.answer === 'not_said' ? LOOKUP_QUOTE_UNVERIFIED : LOOKUP_FAILED, why: 'quote_missing' }); continue; }
    if (LINKING.has(a.answer) && (a.b_line === null || a.b_line.trim() === '')) { out.set(n, { ok: false, tag: LOOKUP_FAILED, why: 'b_line_missing' }); continue; }
    const passage = placePassage(a.quote, searched);
    if (!passage) { out.set(n, { ok: false, tag: LOOKUP_QUOTE_UNVERIFIED, why: 'quote_not_placed' }); continue; }
    if (passage.how === 'tolerant') bump(dropped, 'quote_tolerant');
    out.set(n, { ok: true, answer: a.answer, subtype: a.subtype, passage, bLine: a.answer === 'not_said' ? null : a.b_line });
  }
  for (const n of heads) if (!out.has(n)) out.set(n, { ok: false, tag: LOOKUP_FAILED, why: 'missing_id' });
  const failed = [...out.values()].filter((h) => !h.ok).length;
  return { kind: 'ok', heads: out, failed, dropped };
}

export function checkLookup(r: LookupParse, chunkSize: number): { ok: true } | { ok: false; error: string } {
  if (r.kind === 'bad') return { ok: false, error: r.error };
  return r.failed > S4V4.chunkRetryShare * chunkSize ? { ok: false, error: LOOKUP_FAILED_SHARE } : { ok: true };
}

const factJson = (d: V3Detail, n: number, line: string) => JSON.stringify({ id: dId(n), line, before: d.before, quote: d.quote, after: d.after });

export function lookupUserMessage(facts: ReadonlyArray<{ d: V3Detail; n: number; line: string }>, searchedShown: string): string {
  return `Facts of telling A (JSON):\n[\n${facts.map((f) => '  ' + factJson(f.d, f.n, f.line)).join(',\n')}\n]\n\nTelling B, transcript:\n\n${searchedShown}`;
}

// ---- the pair state -----------------------------------------------------------------------------------------------------

export type Dir = 'a' | 'b';
const ownOf = (dir: Dir): 'A' | 'B' => (dir === 'a' ? 'A' : 'B');
const dirOf = (side: 'A' | 'B'): Dir => (side === 'A' ? 'a' : 'b');
const otherSide = (side: 'A' | 'B'): 'A' | 'B' => (side === 'A' ? 'B' : 'A');

export type Link = { kind: 'none' } | { kind: 'head'; n: number } | { kind: 'supp' } | { kind: 'ambiguous' } | { kind: 'outside' } | { kind: 'unusable' };

/** A supplementary detail candidate: the verified passage of a head's look-up, in the OTHER telling. */
export interface SuppDetail {
  /** the telling the passage is in */
  side: 'A' | 'B';
  /** D number of the head (in the other telling) whose look-up found it */
  of: number;
  /** rt_details.seq: pair index * S4V4.suppSeqStride + the head's D number (unique per look-up run and telling) */
  seq: number;
  video: string;
  passage: Passage;
  bLine: string;
  segmentId: number;
  segmentType: 'NDE' | 'BACKSTORY';
  /** the look-up response that found it */
  prov: Prov;
  /** its placeholder id (negative; see suppPlaceholder), replaced by the rt_details id when the composed run's rows are written */
  placeholderId: number;
}

/**
 * The placeholder id of a supplementary detail: negative, unique in a run (seq holds the pair index and the head's D number; the side
 * tells the two tellings of a pair apart) and independent of the database, so the composed run's fingerprint and parameters never
 * depend on rt_details ids.
 */
export const suppPlaceholder = (seq: number, side: 'A' | 'B'): number => -(2 * seq + (side === 'A' ? 1 : 2));

/** The final look-up result of one head (subtype already "B relative to A"). */
export type HeadResult =
  | { ok: false; tag: string; prov: Prov | null }
  | { ok: true; answer: LookupAnswer; subtype: SimilarSubtype | null; passage: Passage | null; bLine: string | null; link: Link; supp: SuppDetail | null; prov: Prov };

export type V4Item = { side: 'A' | 'B'; kind: 'head'; n: number } | { side: 'A' | 'B'; kind: 'supp'; of: number };
export const itemKey = (x: V4Item) => (x.kind === 'head' ? `${x.side}${x.n}` : `${x.side}s${x.of}`);

export interface V4FinalPair {
  a: V4Item;
  b: V4Item;
  code: PairCode;
  subtype: SimilarSubtype | null;
  source: 'lookup' | 'code';
  prov: Prov;
  contra: ContraAnswer | 'failed' | null;
  contraSubtype: SimilarSubtype | null;
}

export interface V4ReviewItem { a: V4Item; b: V4Item; source: 'lookup' | 'code'; contra: ContraAnswer | 'failed' | null; contraSubtype: SimilarSubtype | null; result: ReviewResult; resultSubtype: SimilarSubtype | null }

/** One group of proposals for the code prompt (a component of links never split across requests). */
export interface CodeGroup { proposals: Array<{ a: V4Item; b: V4Item }>; heads: V4Item[] }

export interface V4Pair {
  cp: ChainPair;
  A: V4Side;
  B: V4Side;
  enrich: { A: TellingEnrich; B: TellingEnrich } | null;
  look: { A: Map<number, HeadResult>; B: Map<number, HeadResult> } | null;
  codeGroups: CodeGroup[];
  /** conflicted heads' own supplementary pairs (design §2 step 3), each decided in a code request of its own (keys '-s<n>') */
  altGroups: CodeGroup[];
  /** a conflicted head's own supplementary detail (its verified passage), by the head's item key */
  altSupp: Map<string, SuppDetail>;
  /** conflicted heads whose own passage is outside NDE / BACKSTORY (invalid 'lookup_passage_outside_parts' when the conflict leaves them unpaired) */
  altOutside: Set<string>;
  /** heads whose code request failed or left them unaccounted for (an unconfirmed same / changed / contradicts: invalid 'code_failed') */
  codeFailedHeads: Set<string>;
  /** arm E: heads of a code / contra request that the primary did not decide */
  undecided: Set<string>;
  pairs: V4FinalPair[];
  review: V4ReviewItem[];
  counts: Dropped;
  flags: { enrichFailed: boolean; lookupFailed: boolean; ambiguous: boolean; outside: boolean; unusable: boolean; codeFailed: boolean; notReachedHigh: boolean; undecided: boolean };
}

export function newV4Pair(cp: ChainPair, A: V4Side, B: V4Side): V4Pair {
  return {
    cp, A, B, enrich: null, look: null, codeGroups: [], altGroups: [], altSupp: new Map(), altOutside: new Set(), codeFailedHeads: new Set(), undecided: new Set(), pairs: [], review: [], counts: {},
    flags: { enrichFailed: false, lookupFailed: false, ambiguous: false, outside: false, unusable: false, codeFailed: false, notReachedHigh: false, undecided: false },
  };
}

const K = (vp: V4Pair) => `p${vp.cp.data.pair.idx}`;
const sideData = (vp: V4Pair, s: 'A' | 'B') => (s === 'A' ? vp.A : vp.B);
const enrichOf = (vp: V4Pair, s: 'A' | 'B') => { if (!vp.enrich) throw new Error(`pair ${vp.cp.data.pair.idx}: enrich not applied`); return vp.enrich[s]; };
const lookOf = (vp: V4Pair, s: 'A' | 'B') => { if (!vp.look) throw new Error(`pair ${vp.cp.data.pair.idx}: look-up not applied`); return vp.look[s]; };

/** Sets the tellings' enrich results on a same-event pair (counts are per telling, kept with the telling; flags per pair). */
export function applyEnrichToPair(vp: V4Pair, A: TellingEnrich, B: TellingEnrich): void {
  if (A.size !== vp.A.placed.length || B.size !== vp.B.placed.length) throw new Error(`pair ${vp.cp.data.pair.idx}: enrich sizes do not match the placed details`);
  vp.enrich = { A, B };
  vp.flags.enrichFailed = A.failed.size + B.failed.size > 0;
}

/** The head line shown in look-up, code and contra: the enrich line. */
function headDetail(vp: V4Pair, side: 'A' | 'B', n: number): V3Detail {
  const d = sideData(vp, side).placed[n - 1];
  return { ...d, text: enrichOf(vp, side).info.get(n)!.line };
}

/** Look-up requests of a pair, direction a (A's heads against B) then b. */
export function lookupRequests(vp: V4Pair, schema: JsonSchema): StepRequest[] {
  if (vp.cp.verdict !== 'yes') return [];
  const out: StepRequest[] = [];
  for (const side of ['A', 'B'] as const) {
    const heads = headsOf(enrichOf(vp, side));
    const searched = sideData(vp, otherSide(side));
    for (let c = 0, i = 0; i < heads.length; c++, i += S4V4.lookupChunk) {
      const chunk = heads.slice(i, i + S4V4.lookupChunk);
      const user = lookupUserMessage(chunk.map((n) => ({ d: sideData(vp, side).placed[n - 1], n, line: enrichOf(vp, side).info.get(n)!.line })), searched.shown);
      out.push({ key: `${K(vp)}-${dirOf(side)}${c}`, user, words: words(user), check: (t: string) => checkLookup(parseLookup(t, schema, chunk, searched.s), chunk.length) });
    }
  }
  return out;
}

/** The experiencer segment holding a normalised offset. */
function segAt(side: V4Side, at: number) {
  return side.segs.find((g) => at >= g.start && at < g.endExcl) ?? null;
}

/**
 * Links a verified passage of `searched` to its heads: the one head whose S3 quote (or a repeat's) it overlaps most. A tie, or exact
 * words that occur more than once in the searched telling, is ambiguous; no overlap: a supplementary candidate (outside NDE / BACKSTORY:
 * 'outside').
 */
export function linkPassage(p: Passage, searched: V4Side, te: TellingEnrich): Link {
  if (p.multi) return { kind: 'ambiguous' };
  const best = new Map<number, number>();
  let unusable = 0;
  for (const [i, d] of searched.placed.entries()) {
    const n = i + 1, h = te.head.get(n);
    if (d.offset === null) continue;
    const end = d.offset + normalize(d.quote).length;
    const ov = Math.min(end, p.end) - Math.max(d.offset, p.at);
    if (ov <= 0) continue;
    // a detail with no head (its enrich failed, or a correction / aside) cannot be linked; a passage that is mostly on one is unusable
    if (h === undefined) unusable = Math.max(unusable, ov);
    else best.set(h, Math.max(best.get(h) ?? 0, ov));
  }
  if (unusable > 0 && unusable >= Math.max(0, ...best.values())) return { kind: 'unusable' };
  if (best.size === 0) {
    const g = segAt(searched, p.at);
    return g && (g.segment_type === 'NDE' || g.segment_type === 'BACKSTORY') ? { kind: 'supp' } : { kind: 'outside' };
  }
  const top = Math.max(...best.values());
  const at = [...best].filter(([, v]) => v === top);
  return at.length === 1 ? { kind: 'head', n: at[0][0] } : { kind: 'ambiguous' };
}

/**
 * Applies the look-up answers of a pair (both directions). A chunk without a usable answer: its last answer, when it was bad only for the
 * share of failed heads, is used head by head; otherwise every head of the chunk is 'lookup_failed'.
 */
export function applyLookup(vp: V4Pair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema): void {
  if (vp.cp.verdict !== 'yes') return;
  vp.look = { A: new Map(), B: new Map() };
  for (const side of ['A', 'B'] as const) {
    const heads = headsOf(enrichOf(vp, side));
    const searched = sideData(vp, otherSide(side));
    const te = enrichOf(vp, otherSide(side));
    for (let c = 0, i = 0; i < heads.length; c++, i += S4V4.lookupChunk) {
      const chunk = heads.slice(i, i + S4V4.lookupChunk);
      const key = `${K(vp)}-${dirOf(side)}${c}`;
      const out = outs.get(key);
      if (!out) throw new Error(`look-up step has no answer for ${key}`);
      bump(vp.counts, 'lookup.requests');
      const got = out.ok ? { text: out.text, prov: out.prov, last: false } : (() => { const l = lastAnswer(out, LOOKUP_FAILED_SHARE); return l ? { ...l, last: true } : null; })();
      if (got === null) {
        for (const n of chunk) lookOf(vp, side).set(n, { ok: false, tag: LOOKUP_FAILED, prov: out.prov });
        bump(vp.counts, `lookup.failed.${out.ok ? 'none' : out.error}`);
        bump(vp.counts, `lookup.invalid.${LOOKUP_FAILED}`, chunk.length);
        continue;
      }
      const r = parseLookup(got.text, schema, chunk, searched.s);
      if (r.kind !== 'ok') throw new Error(`look-up answer ${key} was stored as usable but does not parse now (${r.error}); refusing`);
      if (got.last) bump(vp.counts, 'lookup.last_answer_over_failed_share');
      for (const [k, v] of Object.entries(r.dropped)) bump(vp.counts, `lookup.dropped.${k}`, v);
      for (const n of chunk) {
        const h = r.heads.get(n)!;
        if (!h.ok) { lookOf(vp, side).set(n, { ok: false, tag: h.tag, prov: got.prov }); bump(vp.counts, `lookup.invalid.${h.tag}`); bump(vp.counts, `lookup.head_failed.${h.why}`); continue; }
        // subtypes are stored "B relative to A": the B -> A direction's answer is "A relative to B", so it is inverted here
        const subtype = side === 'A' ? h.subtype : invertSubtype(h.subtype);
        let link: Link = { kind: 'none' };
        let supp: SuppDetail | null = null;
        if (LINKING.has(h.answer) && h.passage) {
          link = linkPassage(h.passage, searched, te);
          if (link.kind === 'supp') {
            const g = segAt(searched, h.passage.at)!;
            const seq = vp.cp.data.pair.idx * S4V4.suppSeqStride + n;
            supp = { side: otherSide(side), of: n, seq, video: searched.s.video, passage: h.passage, bLine: h.bLine!, segmentId: g.id, segmentType: g.segment_type as 'NDE' | 'BACKSTORY', prov: got.prov, placeholderId: suppPlaceholder(seq, otherSide(side)) };
          }
          bump(vp.counts, `lookup.link.${link.kind}`);
        }
        bump(vp.counts, `lookup.answer.${h.answer}`);
        lookOf(vp, side).set(n, { ok: true, answer: h.answer, subtype, passage: h.passage, bLine: h.bLine, link, supp, prov: got.prov });
      }
    }
  }
  const all = [...vp.look.A.values(), ...vp.look.B.values()];
  vp.flags.lookupFailed = all.some((h) => !h.ok);
  vp.flags.ambiguous = all.some((h) => h.ok && h.link.kind === 'ambiguous');
  vp.flags.outside = all.some((h) => h.ok && h.link.kind === 'outside');
  vp.flags.unusable = all.some((h) => h.ok && h.link.kind === 'unusable');
  const nr = all.filter((h) => h.ok && h.answer === 'not_reached').length;
  bump(vp.counts, 'lookup.heads', all.length);
  vp.flags.notReachedHigh = all.length > 0 && nr / all.length > S4V4.notReachedFlagShare;
}

// ---- step 4: reconcile and the code prompt ---------------------------------------------------------------------------------

interface Edge { from: V4Item & { kind: 'head' }; to: V4Item & { kind: 'head' }; code: PairCode; subtype: SimilarSubtype | null }

function edgesOf(vp: V4Pair): Edge[] {
  const out: Edge[] = [];
  for (const side of ['A', 'B'] as const) {
    for (const [n, h] of lookOf(vp, side)) {
      if (!h.ok || h.link.kind !== 'head') continue;
      out.push({ from: { side, kind: 'head', n }, to: { side: otherSide(side), kind: 'head', n: h.link.n }, code: codeOfAnswer(h.answer)!, subtype: h.subtype });
    }
  }
  return out;
}

/** Proposals in the model's labelling: a is telling A's item, b telling B's. */
const orient = (x: V4Item, y: V4Item): { a: V4Item; b: V4Item } => (x.side === 'A' ? { a: x, b: y } : { a: y, b: x });

/**
 * Reconcile by code (no request). Final: a mutual link with the same answer and subtype that no other link touches. Code groups: every
 * other component of links, with each head's supplementary candidate. A conflicted head (the head it links to is also linked with another
 * head; design §2 step 3) goes to the code prompt with only the conflicting proposals; its own verified passage is a supplementary pair of
 * its own, sent in a separate code request ('-s<n>') and used only when the conflict leaves the head unpaired (a passage outside NDE /
 * BACKSTORY: the head is invalid 'lookup_passage_outside_parts' instead).
 */
export function reconcile(vp: V4Pair): void {
  vp.pairs = []; vp.codeGroups = []; vp.altGroups = []; vp.altSupp = new Map(); vp.altOutside = new Set();
  if (vp.cp.verdict !== 'yes' || !vp.look) return;
  const edges = edgesOf(vp);
  const parent = new Map<string, string>();
  const find = (k: string): string => { let r = k; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(k, r); return r; };
  const add = (k: string) => { if (!parent.has(k)) parent.set(k, k); };
  const nodes = new Map<string, V4Item & { kind: 'head' }>();
  for (const e of edges) { for (const x of [e.from, e.to]) { add(itemKey(x)); nodes.set(itemKey(x), x); } parent.set(find(itemKey(e.from)), find(itemKey(e.to))); }
  // heads with a supplementary candidate are nodes too (their own component when nothing links them)
  for (const side of ['A', 'B'] as const) for (const [n, h] of lookOf(vp, side)) if (h.ok && h.supp) { const x: V4Item & { kind: 'head' } = { side, kind: 'head', n }; add(itemKey(x)); nodes.set(itemKey(x), x); }
  const comps = new Map<string, string[]>();
  for (const k of nodes.keys()) (comps.get(find(k)) ?? comps.set(find(k), []).get(find(k))!).push(k);
  const neighbours = new Map<string, Set<string>>();
  for (const e of edges) for (const [x, y] of [[e.from, e.to], [e.to, e.from]] as const) (neighbours.get(itemKey(x)) ?? neighbours.set(itemKey(x), new Set()).get(itemKey(x))!).add(itemKey(y));
  const order = (k: string) => { const x = nodes.get(k)!; return (x.side === 'A' ? 0 : 1e6) + x.n; };
  const groups: CodeGroup[] = [];
  const alts: CodeGroup[] = [];
  for (const keys of [...comps.values()].sort((x, y) => Math.min(...x.map(order)) - Math.min(...y.map(order)))) {
    keys.sort((x, y) => order(x) - order(y));
    const es = edges.filter((e) => keys.includes(itemKey(e.from)));
    if (keys.length === 2 && es.length === 2) {
      const [e1, e2] = es;
      const agree = e1.code === e2.code && e1.subtype === e2.subtype && !keys.some((k) => { const h = lookOf(vp, nodes.get(k)!.side).get(nodes.get(k)!.n); return h?.ok && h.supp; });
      if (agree) {
        const ea = e1.from.side === 'A' ? e1 : e2;
        const prov = (lookOf(vp, 'A').get(ea.from.n) as Extract<HeadResult, { ok: true }>).prov;
        vp.pairs.push({ ...orient(e1.from, e1.to), code: e1.code, subtype: e1.subtype, source: 'lookup', prov, contra: null, contraSubtype: null });
        bump(vp.counts, `reconcile.final_by_code.${e1.code}`);
        continue;
      }
      bump(vp.counts, 'reconcile.to_code.disagree');
    } else if (keys.length === 2 && es.length === 1) bump(vp.counts, 'reconcile.to_code.one_direction');
    else if (keys.length > 2) bump(vp.counts, 'reconcile.to_code.conflict');
    const proposals: Array<{ a: V4Item; b: V4Item }> = [];
    const seen = new Set<string>();
    const propose = (x: V4Item, y: V4Item) => { const p = orient(x, y); const k = pairLabel(itemKey(p.a), itemKey(p.b)); if (!seen.has(k)) { seen.add(k); proposals.push(p); } };
    for (const e of es) propose(e.from, e.to);
    for (const k of keys) {
      const x = nodes.get(k)!;
      const h = lookOf(vp, x.side).get(x.n);
      if (!h || !h.ok) continue;
      if (h.supp) { propose(x, { side: otherSide(x.side), kind: 'supp', of: x.n }); bump(vp.counts, 'reconcile.to_code.supplementary'); continue; }
      // conflicted: the head it links to is also linked with another head; its own passage is its fallback, decided on its own
      if (h.link.kind === 'head' && h.passage && (neighbours.get(itemKey({ side: otherSide(x.side), kind: 'head', n: h.link.n }))?.size ?? 0) > 1) {
        const searched = sideData(vp, otherSide(x.side));
        const g = segAt(searched, h.passage.at);
        if (g && (g.segment_type === 'NDE' || g.segment_type === 'BACKSTORY')) {
          const seq = vp.cp.data.pair.idx * S4V4.suppSeqStride + x.n;
          vp.altSupp.set(k, { side: otherSide(x.side), of: x.n, seq, video: searched.s.video, passage: h.passage, bLine: h.bLine!, segmentId: g.id, segmentType: g.segment_type as 'NDE' | 'BACKSTORY', prov: h.prov, placeholderId: suppPlaceholder(seq, otherSide(x.side)) });
          alts.push({ proposals: [orient(x, { side: otherSide(x.side), kind: 'supp', of: x.n })], heads: [x] });
          bump(vp.counts, 'reconcile.conflict_supplementary');
        } else {
          vp.altOutside.add(k);
          bump(vp.counts, 'reconcile.conflict_passage_outside');
        }
      }
    }
    groups.push({ proposals, heads: keys.map((k) => nodes.get(k)!) });
  }
  vp.codeGroups = groups;
  vp.altGroups = alts;
}

/** Groups packed into requests of at most S4V4.codeChunk proposals (a larger group is a request of its own). */
function packGroups(gs: ReadonlyArray<CodeGroup>): CodeGroup[][] {
  const out: CodeGroup[][] = [];
  let cur: CodeGroup[] = [], n = 0;
  for (const g of gs) {
    if (cur.length && n + g.proposals.length > S4V4.codeChunk) { out.push(cur); cur = []; n = 0; }
    cur.push(g); n += g.proposals.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * The code requests of a pair with their keys: the code groups ('<pair>-q<n>'), then the conflicted heads' own supplementary pairs
 * ('<pair>-s<n>'; one proposal per head, never in a request with that head's conflict, so each is decided independently).
 */
export function codeChunksOf(vp: V4Pair): Array<{ key: string; groups: CodeGroup[]; alt: boolean }> {
  return [
    ...packGroups(vp.codeGroups).map((groups, n) => ({ key: `${K(vp)}-q${n}`, groups, alt: false })),
    ...packGroups(vp.altGroups).map((groups, n) => ({ key: `${K(vp)}-s${n}`, groups, alt: true })),
  ];
}

/** The V3Detail the code / contra prompt sees for an item (heads: the enrich line; supplementary: b_line and the passage with its context). */
export function itemDetail(vp: V4Pair, x: V4Item): V3Detail {
  if (x.kind === 'head') return headDetail(vp, x.side, x.n);
  const s = suppOf(vp, x);
  const side = sideData(vp, x.side);
  return { id: s.placeholderId, label: '', part: s.segmentType, text: s.bLine, quote: s.passage.quote, offset: s.passage.at, ...contextAt(side.view, s.passage.quote, s.passage.at, side.s.nt, side.s.spans) };
}

export function suppOf(vp: V4Pair, x: V4Item & { kind: 'supp' }): SuppDetail {
  const h = lookOf(vp, otherSide(x.side)).get(x.of);
  const alt = vp.altSupp.get(`${otherSide(x.side)}${x.of}`);
  if (alt) return alt;
  if (!h || !h.ok || !h.supp) throw new Error(`pair ${vp.cp.data.pair.idx}: no supplementary detail for ${itemKey(x)}`);
  return h.supp;
}

/** Local labels of one code request: A1.. / B1.. by offset (heads and supplementary details of each telling). */
function codeLists(vp: V4Pair, groups: ReadonlyArray<CodeGroup>) {
  const items = new Map<string, V4Item>();
  for (const g of groups) for (const p of g.proposals) { items.set(itemKey(p.a), p.a); items.set(itemKey(p.b), p.b); }
  const det = new Map<string, V3Detail>();
  const lists = { A: [] as V3Detail[], B: [] as V3Detail[] };
  for (const side of ['A', 'B'] as const) {
    const xs = [...items.values()].filter((x) => x.side === side).map((x) => ({ x, d: itemDetail(vp, x) }));
    xs.sort((p, q) => (p.d.offset ?? 0) - (q.d.offset ?? 0) || itemKey(p.x).localeCompare(itemKey(q.x)));
    xs.forEach(({ x, d }, i) => { const l = { ...d, label: `${side}${i + 1}` }; det.set(itemKey(x), l); lists[side].push(l); });
  }
  const pairs = groups.flatMap((g) => g.proposals).map((p) => ({ a: det.get(itemKey(p.a))!, b: det.get(itemKey(p.b))! }));
  const back = new Map<string, V4Item>([...items].map(([k, x]) => [det.get(k)!.label, x]));
  return { a: lists.A, b: lists.B, pairs, allowed: new Set(pairs.map((p) => pairLabel(p.a.label, p.b.label))), back };
}

export function codeRequests(vp: V4Pair, schema: JsonSchema): StepRequest[] {
  return codeChunksOf(vp).map(({ key, groups }) => {
    const l = codeLists(vp, groups);
    const user = codeUserMessage(l.a, l.b, l.pairs);
    return { key, user, words: words(user), check: (t: string) => checkAlignV3(parseAlignV3(t, schema, l.a, l.b, { allowed: l.allowed, allowOthers: false })) };
  });
}

/**
 * Applies the code prompt's answers. A failed request (or the ids a last answer left unaccounted for): those heads are 'code failed' (an
 * unconfirmed same / changed / contradicts becomes invalid 'code_failed' in compose; not_said / not_reached keep their own codes) and the
 * pair is flagged. `missing` 'undecided' (arm E): a request with no answer leaves its heads 'arm_e_undecided'.
 *
 * A conflicted head's own supplementary pair ('-s' requests) is used only when its conflict request was answered and left the head
 * unpaired: then the supplementary pair's own answer decides (paired; not paired: one-sided, overruled; failed: 'code_failed'; arm E with
 * no answer: undecided). A conflict request that failed, or left the head unaccounted for, makes the head 'code_failed' whatever its
 * supplementary pair's answer (the conflict was not decided).
 */
export function applyCode(vp: V4Pair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema, o: { missing?: 'throw' | 'undecided' } = {}): void {
  type Alt = { state: 'paired'; pair: V4FinalPair } | { state: 'rejected' | 'failed' | 'missing' };
  const alt = new Map<string, Alt>();
  for (const { key, groups, alt: isAlt } of codeChunksOf(vp)) {
    const out = outs.get(key);
    const heads = groups.flatMap((g) => g.heads);
    if (!out) {
      if (o.missing !== 'undecided') throw new Error(`code step has no answer for ${key}`);
      bump(vp.counts, 'code.undecided_requests');
      if (isAlt) { for (const x of heads) alt.set(itemKey(x), { state: 'missing' }); continue; }
      for (const x of heads) vp.undecided.add(itemKey(x));
      vp.flags.undecided = true;
      continue;
    }
    bump(vp.counts, isAlt ? 'code.requests_conflict_supplementary' : 'code.requests');
    const got = out.ok ? { text: out.text, prov: out.prov, last: false } : (() => { const l = lastAnswer(out, DETAIL_UNACCOUNTED); return l ? { ...l, last: true } : null; })();
    if (got === null) {
      bump(vp.counts, `code.failed.${out.ok ? 'none' : out.error}`);
      if (isAlt) { for (const x of heads) alt.set(itemKey(x), { state: 'failed' }); continue; }
      for (const x of heads) vp.codeFailedHeads.add(itemKey(x));
      vp.flags.codeFailed = true;
      continue;
    }
    const l = codeLists(vp, groups);
    const r = parseAlignV3(got.text, schema, l.a, l.b, { allowed: l.allowed, allowOthers: false });
    if (r.kind !== 'ok') throw new Error(`code answer ${key} was stored as usable but does not parse now (${r.error}); refusing`);
    for (const [k, c] of Object.entries(r.dropped)) bump(vp.counts, `code.dropped.${k}`, c);
    if (got.last) bump(vp.counts, 'code.last_answer_with_unaccounted');
    bump(vp.counts, 'code.unaccounted_items', r.unaccounted.length);
    if (isAlt) {
      for (const x of heads) alt.set(itemKey(x), { state: 'rejected' });
      for (const d of r.unaccounted) { const x = l.back.get(d.label)!; if (x.kind === 'head') alt.set(itemKey(x), { state: 'failed' }); }
      for (const p of r.pairs) {
        const a = l.back.get(p.a.label)!, b = l.back.get(p.b.label)!;
        const head = a.kind === 'head' ? a : b;
        alt.set(itemKey(head), { state: 'paired', pair: { a, b, code: p.code, subtype: p.subtype, source: 'code', prov: got.prov, contra: null, contraSubtype: null } });
      }
      continue;
    }
    for (const d of r.unaccounted) { const x = l.back.get(d.label)!; if (x.kind === 'head') vp.codeFailedHeads.add(itemKey(x)); }
    if (r.unaccounted.length) vp.flags.codeFailed = true;
    for (const p of r.pairs) {
      const a = l.back.get(p.a.label)!, b = l.back.get(p.b.label)!;
      vp.pairs.push({ a, b, code: p.code, subtype: p.subtype, source: 'code', prov: got.prov, contra: null, contraSubtype: null });
      bump(vp.counts, `code.pair.${p.code}${a.kind === 'supp' || b.kind === 'supp' ? '.supplementary' : ''}`);
    }
  }
  // resolve the conflicted heads: the conflict's answer first, then their own supplementary pair
  const paired = new Set(vp.pairs.flatMap((p) => [itemKey(p.a), itemKey(p.b)]));
  for (const g of vp.altGroups) for (const x of g.heads) {
    const k = itemKey(x);
    if (paired.has(k)) { bump(vp.counts, 'code.conflict_supplementary.unused_paired_by_conflict'); continue; }
    if (vp.undecided.has(k)) { bump(vp.counts, 'code.conflict_supplementary.unused_conflict_undecided'); continue; }
    if (vp.codeFailedHeads.has(k)) { bump(vp.counts, 'code.conflict_supplementary.unused_conflict_failed'); continue; }
    const a = alt.get(k);
    if (!a) throw new Error(`pair ${vp.cp.data.pair.idx}: no answer state for the supplementary pair of ${k}`);
    bump(vp.counts, `code.conflict_supplementary.${a.state}`);
    if (a.state === 'paired') { vp.pairs.push(a.pair); bump(vp.counts, `code.pair.${a.pair.code}.supplementary`); }
    else if (a.state === 'failed') { vp.codeFailedHeads.add(k); vp.flags.codeFailed = true; }
    else if (a.state === 'missing') { vp.undecided.add(k); vp.flags.undecided = true; }
  }
  // a conflicted head left unpaired with its own passage outside NDE / BACKSTORY becomes invalid in compose: its pair is flagged
  for (const k of vp.altOutside) if (!paired.has(k) && !vp.undecided.has(k) && !vp.codeFailedHeads.has(k)) vp.flags.outside = true;
}

// ---- step 5: contra ---------------------------------------------------------------------------------------------------------

const itemOrder = (x: V4Item) => (x.kind === 'head' ? x.n : 1e5 + x.of);
function contraTargets(vp: V4Pair): V4FinalPair[] {
  return vp.pairs.filter((p) => p.code === 'CONTRADICTORY').sort((x, y) => itemOrder(x.a) - itemOrder(y.a) || itemOrder(x.b) - itemOrder(y.b));
}

export function contraRequests(vp: V4Pair, schema: JsonSchema): StepRequest[] {
  return contraTargets(vp).map((p, n) => {
    const user = contraUserMessage({ ...itemDetail(vp, p.a), label: 'A1' }, { ...itemDetail(vp, p.b), label: 'B1' });
    return { key: `${K(vp)}-c${n}`, user, words: words(user), check: (t: string) => { const r = parseContra(t, schema); return r.kind === 'ok' ? { ok: true as const } : { ok: false as const, error: r.error }; } };
  });
}

/** As align-v3 (§13): the answer recodes the pair; not_same unpairs it; failed keeps CONTRADICTORY; every one goes to review. */
export function applyContra(vp: V4Pair, outs: ReadonlyMap<string, Outcome>, schema: JsonSchema, o: { missing?: 'throw' | 'undecided' } = {}): void {
  for (const [n, p] of contraTargets(vp).entries()) {
    const key = `${K(vp)}-c${n}`;
    const item = (result: ReviewResult, resultSubtype: SimilarSubtype | null): V4ReviewItem => ({ a: p.a, b: p.b, source: p.source, contra: p.contra, contraSubtype: p.contraSubtype, result, resultSubtype });
    const out = outs.get(key);
    if (!out) {
      if (o.missing !== 'undecided') throw new Error(`contra step has no answer for ${key}`);
      for (const x of [p.a, p.b]) if (x.kind === 'head') vp.undecided.add(itemKey(x));
      vp.pairs = vp.pairs.filter((q) => q !== p);
      vp.flags.undecided = true;
      bump(vp.counts, 'contra.undecided');
      continue;
    }
    if (!out.ok) { p.contra = 'failed'; bump(vp.counts, `contra.failed.${out.error}`); vp.review.push(item('CONTRADICTORY', null)); continue; }
    const r = parseContra(out.text, schema);
    if (r.kind !== 'ok') throw new Error(`contra answer ${key} was stored as usable but does not parse now (${r.error}); refusing`);
    p.contra = r.answer; p.contraSubtype = r.subtype;
    bump(vp.counts, `contra.answer.${r.answer}`);
    if (r.answer === 'not_same') { vp.pairs = vp.pairs.filter((q) => q !== p); vp.review.push(item('UNPAIRED', null)); continue; }
    if (r.answer === 'similar') { p.code = 'SIMILAR'; p.subtype = r.subtype; }
    else if (r.answer === 'consistent') { p.code = 'CONSISTENT'; p.subtype = null; }
    if (r.answer !== 'keep') p.prov = out.prov;
    vp.review.push(item(p.code, p.subtype));
  }
}

/** No contra step in the chain (none to send): every CONTRADICTORY is listed for review as it stands. */
export function listContraForReview(vp: V4Pair): void {
  for (const p of contraTargets(vp)) vp.review.push({ a: p.a, b: p.b, source: p.source, contra: null, contraSubtype: null, result: 'CONTRADICTORY', resultSubtype: null });
}

// ---- compose -----------------------------------------------------------------------------------------------------------------

/** The supplementary details a pair's rows and review items name (written at the composed run's --resume, before its rows). */
export function usedSupp(vp: V4Pair): SuppDetail[] {
  const out = new Map<string, SuppDetail>();
  for (const x of [...vp.pairs, ...vp.review].flatMap((p) => [p.a, p.b])) if (x.kind === 'supp') out.set(itemKey(x), suppOf(vp, x));
  return [...out.values()].sort((x, y) => x.seq - y.seq || x.side.localeCompare(y.side));
}

export const suppKey = (s: Pick<SuppDetail, 'video' | 'seq'>) => `${s.video}:${s.seq}`;
export type SuppIds = ReadonlyMap<string, number>;

const blankRow = (): ParsedAlignment => ({
  detail_id_a: null, detail_id_b: null, story_part: V4_STORY_PART, covered: null, change_code: null, similar_subtype: null, quote_a: null, quote_b: null,
  quote_a_verified: false, quote_b_verified: false, quote_a_norm_offset: null, quote_b_norm_offset: null, valid: false, error: null,
});

/** An item's detail id, quote and offset as stored (a supplementary detail: its written id). */
function itemRef(vp: V4Pair, x: V4Item, ids: SuppIds): { id: number; quote: string; offset: number | null } {
  if (x.kind === 'head') { const d = sideData(vp, x.side).placed[x.n - 1]; return { id: d.id, quote: d.quote, offset: d.offset }; }
  const s = suppOf(vp, x);
  const id = ids.get(suppKey(s));
  if (id === undefined) throw new Error(`pair ${vp.cp.data.pair.idx}: supplementary detail ${suppKey(s)} has no id`);
  return { id, quote: s.passage.quote, offset: s.passage.at };
}

function withRef(r: ParsedAlignment, side: 'A' | 'B', ref: { id: number; quote: string; offset: number | null }): ParsedAlignment {
  const verified = ref.offset !== null;
  return side === 'A'
    ? { ...r, detail_id_a: ref.id, quote_a: ref.quote, quote_a_verified: verified, quote_a_norm_offset: ref.offset }
    : { ...r, detail_id_b: ref.id, quote_b: ref.quote, quote_b_verified: verified, quote_b_norm_offset: ref.offset };
}

/** The model-labelled row of a head (null: it has none of its own; every head gets one). */
interface HeadRow { row: ParsedAlignment; prov: Prov; partner: { side: 'A' | 'B'; ref: { id: number; quote: string; offset: number | null } } | null }

/**
 * The composed rows of one pair in the stored labelling: the judgement row first (as align-v3), then, for a same-event pair, exactly one
 * row per detail of both tellings: pairs, one-sided heads, repeats (their head's code, error 'repeat_of:<head id>'), corrections and asides
 * (OTHER), and the typed invalid rows.
 */
export function composeRowsV4(vp: V4Pair, ids: SuppIds): ComposedRow[] {
  const cp = vp.cp;
  const sw = cp.data.swapped;
  const fallback = cp.mapProv;
  if (!fallback) throw new Error(`pair ${cp.data.pair.idx} has no map answer to compose from`);
  const ev = cp.evidence;
  const judgement: ParsedAlignment = {
    ...blankRow(), story_part: null,
    ...(ev ? { quote_a: ev.quoteA, quote_b: ev.quoteB, quote_a_verified: ev.offsetA !== null, quote_b_verified: ev.offsetB !== null, quote_a_norm_offset: ev.offsetA, quote_b_norm_offset: ev.offsetB } : {}),
    error: cp.verdict === 'yes' || cp.verdict === 'no' || cp.verdict === 'unclear' ? `same_event_${cp.verdict}` : cp.mapError ?? 'v3_map_failed',
  };
  const rows: ComposedRow[] = [{ ...toStored(judgement, sw), prov: fallback }];
  if (cp.verdict !== 'yes') return rows;
  const done = new Set<number>();
  const push = (r: ParsedAlignment, prov: Prov, detailIds: number[]) => {
    for (const id of detailIds) { if (done.has(id)) throw new Error(`detail ${id} of pair ${cp.data.pair.idx} would get two rows`); done.add(id); }
    rows.push({ ...toStored(r, sw), prov });
  };
  // the row of every head first (pairs once), then the repeats copy their head's
  const headRows = new Map<string, HeadRow>();
  const pairOf = new Map<string, V4FinalPair>();
  for (const p of vp.pairs) for (const x of [p.a, p.b]) { if (pairOf.has(itemKey(x))) throw new Error(`pair ${cp.data.pair.idx}: ${itemKey(x)} is in two final pairs`); pairOf.set(itemKey(x), p); }
  const pairRows: Array<{ r: ParsedAlignment; prov: Prov; ids: number[] }> = [];
  for (const p of [...vp.pairs].sort((x, y) => itemOrder(x.a) - itemOrder(y.a))) {
    const ra = itemRef(vp, p.a, ids), rb = itemRef(vp, p.b, ids);
    const r = withRef(withRef({ ...blankRow(), covered: true, change_code: p.code as ChangeCode, similar_subtype: storedSubtype(p.subtype, sw), valid: true }, 'A', ra), 'B', rb);
    pairRows.push({ r, prov: p.prov, ids: [ra.id, rb.id] });
    if (p.a.kind === 'head') headRows.set(itemKey(p.a), { row: r, prov: p.prov, partner: { side: 'B', ref: rb } });
    if (p.b.kind === 'head') headRows.set(itemKey(p.b), { row: r, prov: p.prov, partner: { side: 'A', ref: ra } });
  }
  for (const pr of pairRows) push(pr.r, pr.prov, pr.ids);
  const onlyCode = (side: 'A' | 'B'): ChangeCode => storedCode(side === 'A' ? 'ONLY_A' : 'ONLY_B', sw);
  for (const side of ['A', 'B'] as const) {
    const te = enrichOf(vp, side);
    for (const n of headsOf(te)) {
      const x: V4Item = { side, kind: 'head', n };
      if (pairOf.has(itemKey(x))) continue;
      const ref = itemRef(vp, x, ids);
      const h = lookOf(vp, side).get(n);
      if (!h) throw new Error(`pair ${cp.data.pair.idx}: head ${itemKey(x)} has no look-up result`);
      let r: ParsedAlignment, prov: Prov;
      if (vp.undecided.has(itemKey(x))) { r = withRef({ ...blankRow(), error: ARM_E_UNDECIDED }, side, ref); prov = h.ok ? h.prov : h.prov ?? fallback; bump(vp.counts, `compose.invalid.${ARM_E_UNDECIDED}`); }
      else if (!h.ok) { r = withRef({ ...blankRow(), error: h.tag }, side, ref); prov = h.prov ?? fallback; }
      else if (LINKING.has(h.answer) && (h.link.kind === 'ambiguous' || h.link.kind === 'outside' || h.link.kind === 'unusable')) {
        const tag = h.link.kind === 'ambiguous' ? LOOKUP_PASSAGE_AMBIGUOUS : h.link.kind === 'outside' ? LOOKUP_PASSAGE_OUTSIDE : LOOKUP_PASSAGE_UNUSABLE;
        r = withRef({ ...blankRow(), error: tag }, side, ref); prov = h.prov;
      } else if (LINKING.has(h.answer) && vp.codeFailedHeads.has(itemKey(x))) {
        // its link was not decided: a verified same / changed / contradicts is never turned into OMITTED / NEW by a failed request
        r = withRef({ ...blankRow(), error: CODE_FAILED }, side, ref); prov = h.prov; bump(vp.counts, `compose.invalid.${CODE_FAILED}`);
      } else if (LINKING.has(h.answer) && vp.altOutside.has(itemKey(x))) {
        // a conflicted head the conflict left unpaired, whose own passage is outside NDE / BACKSTORY
        r = withRef({ ...blankRow(), error: LOOKUP_PASSAGE_OUTSIDE }, side, ref); prov = h.prov; bump(vp.counts, 'compose.invalid.conflict_passage_outside');
      } else if (h.answer === 'not_reached') {
        r = withRef({ ...blankRow(), covered: false, change_code: 'NOT_COVERED', valid: true }, side, ref); prov = h.prov;
      } else {
        if (LINKING.has(h.answer)) bump(vp.counts, 'compose.one_sided.overruled');
        r = withRef({ ...blankRow(), covered: true, change_code: onlyCode(side), valid: true }, side, ref); prov = h.prov;
      }
      headRows.set(itemKey(x), { row: r, prov, partner: null });
      push(r, prov, [ref.id]);
    }
  }
  for (const side of ['A', 'B'] as const) {
    const te = enrichOf(vp, side);
    for (const [i, d] of sideData(vp, side).placed.entries()) {
      const n = i + 1;
      if (done.has(d.id)) continue;
      const e = te.info.get(n);
      const ref = { id: d.id, quote: d.quote, offset: d.offset };
      if (!e) { push(withRef({ ...blankRow(), error: ENRICH_FAILED }, side, ref), te.failed.get(n) ?? fallback, [d.id]); continue; }
      if (e.kind !== 'fact') {
        const error = e.kind === 'correction' ? `${CORRECTION_PREFIX}${sideData(vp, side).placed[e.corrects! - 1].id}` : ASIDE;
        push(withRef({ ...blankRow(), covered: true, change_code: 'OTHER', valid: true, error }, side, ref), e.prov, [d.id]);
        continue;
      }
      const h = te.head.get(n)!;
      const hr = headRows.get(itemKey({ side, kind: 'head', n: h }));
      if (!hr) throw new Error(`pair ${cp.data.pair.idx}: repeat ${side}${n} has no head row`);
      const head = sideData(vp, side).placed[h - 1];
      let r = withRef({ ...hr.row, ...(side === 'A' ? { detail_id_a: null, quote_a: null, quote_a_verified: false, quote_a_norm_offset: null } : { detail_id_b: null, quote_b: null, quote_b_verified: false, quote_b_norm_offset: null }) }, side, ref);
      // the head row is already in the stored labelling only when pushed: hr.row is the model-labelled row, so it is copied as it is
      r = { ...r, error: hr.row.valid ? `${REPEAT_PREFIX}${head.id}` : hr.row.error };
      bump(vp.counts, hr.row.valid ? 'compose.repeats_coded' : 'compose.repeats_invalid');
      push(r, hr.prov, [d.id]);
    }
  }
  for (const side of ['A', 'B'] as const) for (const d of sideData(vp, side).s.details) {
    if (done.has(d.id)) continue;
    if (d.offset !== null) throw new Error(`pair ${cp.data.pair.idx}: placed detail ${d.label} got no row`);
    push(withRef({ ...blankRow(), error: DETAIL_NOT_PLACED }, side, { id: d.id, quote: d.quote, offset: null }), fallback, [d.id]);
  }
  const all = [...vp.A.s.details, ...vp.B.s.details];
  const missing = all.filter((d) => !done.has(d.id));
  if (missing.length) throw new Error(`pair ${cp.data.pair.idx}: ${missing.length} detail(s) got no row; refusing`);
  return rows;
}

/** Review items in the STORED labelling (ids resolved; subtypes "later relative to earlier"). */
export function reviewItemsStoredV4(vp: V4Pair, ids: SuppIds): StoredReviewItem[] {
  const sw = vp.cp.data.swapped;
  return vp.review.map((r) => {
    const ra = itemRef(vp, r.a, ids).id, rb = itemRef(vp, r.b, ids).id;
    const [a, b] = sw ? [rb, ra] : [ra, rb];
    return {
      pair_id: vp.cp.data.pair.pair_id, detail_id_a: a, detail_id_b: b, source: r.source, contra: r.contra, contra_subtype: storedSubtype(r.contraSubtype, sw),
      result: r.result, result_subtype: storedSubtype(r.resultSubtype, sw), story_part: V4_STORY_PART,
    };
  });
}

/** The repeat links of a pair in the stored labelling: repeat detail id -> head detail id (S7, s6). */
export function repeatLinks(vp: V4Pair): Array<[number, number]> {
  if (!vp.enrich) return [];
  const out: Array<[number, number]> = [];
  for (const side of ['A', 'B'] as const) {
    const te = vp.enrich[side];
    for (const [n, h] of te.head) if (n !== h) out.push([sideData(vp, side).placed[n - 1].id, sideData(vp, side).placed[h - 1].id]);
  }
  return out.sort((x, y) => x[0] - y[0]);
}

/** One supplementary detail as an rt_details row (written by the look-up run it came from). */
export function suppDetailRow(s: SuppDetail, o: { runId: string; snapshotRunId: string }): Record<string, unknown> {
  return {
    run_id: o.runId, snapshot_run_id: o.snapshotRunId, video_id: s.video, attempt: 1, seq: s.seq, row_kind: 'detail', segment_id: s.segmentId, segment_type: s.segmentType,
    origin: 'UNCLEAR', telling_code: null, term: null, detail_text: s.bLine, quote: s.passage.quote, quote_verified: true, quote_norm_offset: s.passage.at,
    model: s.prov.model, model_version: s.prov.modelVersion, prompt_hash: s.prov.promptHash, raw_response_id: s.prov.rawId, valid: true, error: null,
  };
}

// ---- flags and flow -------------------------------------------------------------------------------------------------------

export interface V4Flags { enrich_failed: string[]; lookup_failed: string[]; passage_ambiguous: string[]; passage_outside_parts: string[]; passage_unusable: string[]; code_failed: string[]; not_reached_high: string[]; context_unlocated: string[]; arm_e_undecided: string[] }

export function flagsOfV4(vps: ReadonlyArray<V4Pair>): V4Flags {
  const ids = (f: (vp: V4Pair) => boolean) => vps.filter(f).map((vp) => vp.cp.data.pair.pair_id).sort();
  return {
    enrich_failed: ids((vp) => vp.flags.enrichFailed), lookup_failed: ids((vp) => vp.flags.lookupFailed), passage_ambiguous: ids((vp) => vp.flags.ambiguous),
    passage_outside_parts: ids((vp) => vp.flags.outside), passage_unusable: ids((vp) => vp.flags.unusable), code_failed: ids((vp) => vp.flags.codeFailed), not_reached_high: ids((vp) => vp.flags.notReachedHigh),
    context_unlocated: ids((vp) => vp.cp.contextUnlocated > 0), arm_e_undecided: ids((vp) => vp.flags.undecided),
  };
}

/** Per-pair not_reached rate (heads answered not_reached / heads looked up, both directions), for the flow. Pairs ids are not printed. */
export function notReachedRates(vps: ReadonlyArray<V4Pair>): number[] {
  return vps.filter((vp) => vp.look).map((vp) => { const all = [...vp.look!.A.values(), ...vp.look!.B.values()]; return all.length ? all.filter((h) => h.ok && h.answer === 'not_reached').length / all.length : 0; });
}

export function sumCountsV4(vps: ReadonlyArray<V4Pair>, tellings: ReadonlyArray<TellingEnrich>): Dropped {
  const out: Dropped = {};
  for (const te of tellings) for (const [k, n] of Object.entries(te.counts)) bump(out, k, n);
  for (const vp of vps) { for (const [k, n] of Object.entries(vp.counts)) bump(out, k, n); for (const [k, n] of Object.entries(vp.cp.counts)) if (k.startsWith('map.verdict.') || k.startsWith('map.failed.') || k === 'map.unverified') bump(out, k, n); }
  return out;
}

/** Printable flow lines of the align-v4 chain (counts only, no ids). */
export function v4FlowLines(vps: ReadonlyArray<V4Pair>, tellings: ReadonlyArray<TellingEnrich>, rows: ReadonlyArray<ParsedAlignment>, o: { withContra: boolean; armE?: boolean }): string[] {
  const c = sumCountsV4(vps, tellings);
  const n = (k: string) => c[k] ?? 0;
  const show = (p: string) => { const xs = Object.entries(c).filter(([k]) => k.startsWith(p)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k.slice(p.length)} ${v}`); return xs.length ? xs.join(', ') : 'none'; };
  const f = flagsOfV4(vps);
  const rates = notReachedRates(vps).sort((x, y) => x - y);
  const median = rates.length ? rates[Math.floor((rates.length - 1) / 2)] : null;
  const review = vps.flatMap((vp) => vp.review);
  const supp = vps.reduce((s, vp) => s + usedSupp(vp).length, 0);
  const L = [
    `ALIGN-V4 FLOW${o.armE ? ' (arm E: look-up at effort high)' : ''}: ${vps.length} pairs; same-event yes ${n('map.verdict.yes')}, no ${n('map.verdict.no')}, unclear ${n('map.verdict.unclear')}; evidence unverified ${n('map.unverified')}; map failed: ${show('map.failed.')} (excluded)`,
    `  enrich: ${tellings.length} tellings; kinds ${show('enrich.kind.')}; heads ${n('enrich.heads')}, repeats ${n('enrich.repeats')} (same_as to a failed detail or a correction / aside, made its own head: ${n('enrich.link_to_failed_or_non_fact')}); lines over ${S4V4.enrichLineMaxWords} words (counted, not refused) ${n('enrich.line_over_max_words')}; dropped: ${show('enrich.dropped.')}`,
    `  enrich failed after retries: ${show('enrich.failed.')} -> ${n('enrich.failed_details')} details invalid '${ENRICH_FAILED}' (${f.enrich_failed.length} pairs flagged)`,
    `  look-up: ${n('lookup.requests')} requests, ${n('lookup.heads')} heads; failed after retries: ${show('lookup.failed.')}; last answers used head by head (over ${Math.round(S4V4.chunkRetryShare * 100)}% of heads failed): ${n('lookup.last_answer_over_failed_share')}`,
    `  look-up answers: ${show('lookup.answer.')}; invalid heads: ${show('lookup.invalid.')} (why: ${show('lookup.head_failed.')}); quotes placed by the tolerant rule ${n('lookup.dropped.quote_tolerant')}; other dropped: ${show('lookup.dropped.')}`,
    `  look-up links: ${show('lookup.link.')} (ambiguous: ${f.passage_ambiguous.length} pairs flagged; outside NDE / BACKSTORY: ${f.passage_outside_parts.length} pairs flagged; on a detail that cannot be linked (enrich failed, correction or aside): ${f.passage_unusable.length} pairs flagged)`,
    `  not_reached per pair: median ${median === null ? 'n/a' : `${(median * 100).toFixed(1)}%`}, max ${rates.length ? `${(rates[rates.length - 1] * 100).toFixed(1)}%` : 'n/a'}; pairs above ${Math.round(S4V4.notReachedFlagShare * 100)}% (flagged) ${f.not_reached_high.length}`,
    `  reconcile: final by code ${show('reconcile.final_by_code.')}; to the code prompt: ${show('reconcile.to_code.')}; conflicted heads with their own supplementary pair ${n('reconcile.conflict_supplementary')}, with their own passage outside NDE / BACKSTORY ${n('reconcile.conflict_passage_outside')}`,
    `  code: ${n('code.requests')} requests + ${n('code.requests_conflict_supplementary')} for conflicted heads' own supplementary pairs; failed after retries: ${show('code.failed.')}; pairs ${show('code.pair.')}; dropped: ${show('code.dropped.')}; last answers with ids left out ${n('code.last_answer_with_unaccounted')} (${n('code.unaccounted_items')} items); pairs flagged ${f.code_failed.length}`,
    `  conflicted heads' own supplementary pairs: ${show('code.conflict_supplementary.')}`,
    `  a link not confirmed: one-sided (overruled) ${n('compose.one_sided.overruled')}; invalid '${CODE_FAILED}' (code request failed) ${n(`compose.invalid.${CODE_FAILED}`)}; invalid '${LOOKUP_PASSAGE_OUTSIDE}' (conflicted, own passage outside) ${n('compose.invalid.conflict_passage_outside')}`,
  ];
  if (o.withContra) L.push(`  contra: answers ${show('contra.answer.')}; failed after retries (kept CONTRADICTORY): ${show('contra.failed.')}`);
  if (o.armE) L.push(`  arm E: code requests the primary did not decide ${n('code.undecided_requests')}, contra requests ${n('contra.undecided')} -> rows '${ARM_E_UNDECIDED}' ${n(`compose.invalid.${ARM_E_UNDECIDED}`)} (unscorable)`);
  L.push(
    `  supplementary details used in pairs: ${supp}; repeats coded with their head ${n('compose.repeats_coded')}, repeats of an invalid head ${n('compose.repeats_invalid')}`,
    `  CONTRADICTORY for the owner's review (§8b): ${review.length} (final by code ${review.filter((r) => r.source === 'lookup').length}, code prompt ${review.filter((r) => r.source === 'code').length}); composed as CONTRADICTORY ${review.filter((r) => r.result === 'CONTRADICTORY').length}, SIMILAR ${review.filter((r) => r.result === 'SIMILAR').length}, CONSISTENT ${review.filter((r) => r.result === 'CONSISTENT').length}, unpaired ${review.filter((r) => r.result === 'UNPAIRED').length}`,
  );
  const codes = new Map<string, number>();
  for (const r of rows) {
    if (r.story_part !== V4_STORY_PART) continue;
    const k = r.valid ? `${r.change_code}${(r.error ?? '').startsWith(REPEAT_PREFIX) ? ' (repeat)' : ''}` : `invalid:${r.error}`;
    codes.set(k, (codes.get(k) ?? 0) + 1);
  }
  L.push(`  composed rows: ${[...codes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return L;
}

// ---- recall comparison (raw head answers) -------------------------------------------------------------------------------------

export type RawHeadAnswer = LookupAnswer | 'failed';
export interface HeadAnswerRow { pair_id: string; head_id: number; /** the head's telling: 'earlier' or 'later' */ telling: 'earlier' | 'later'; answer: RawHeadAnswer }

/** The raw look-up answers of a chain, per head and direction (before reconcile and contra). */
export function rawHeadAnswers(vps: ReadonlyArray<V4Pair>): HeadAnswerRow[] {
  const out: HeadAnswerRow[] = [];
  for (const vp of vps) {
    if (!vp.look) continue;
    for (const side of ['A', 'B'] as const) {
      const earlier = (side === 'A') !== vp.cp.data.swapped;
      for (const [n, h] of vp.look[side]) out.push({ pair_id: vp.cp.data.pair.pair_id, head_id: sideData(vp, side).placed[n - 1].id, telling: earlier ? 'earlier' : 'later', answer: h.ok ? h.answer : 'failed' });
    }
  }
  return out.sort((x, y) => x.pair_id.localeCompare(y.pair_id) || x.head_id - y.head_id);
}

export interface LookupComparison {
  /** heads looked up by both runs */
  heads: number;
  agree: number;
  /** primary answer -> recall answer -> count */
  matrix: Record<string, Record<string, number>>;
  onlyPrimary: number;
  onlyRecall: number;
  /** exactly one of the two runs said contradicts (the recall rulings) */
  contradictsDiscordant: Array<HeadAnswerRow & { primary: RawHeadAnswer; recall: RawHeadAnswer }>;
}

export function compareLookup(primary: ReadonlyArray<HeadAnswerRow>, recall: ReadonlyArray<HeadAnswerRow>): LookupComparison {
  const key = (r: HeadAnswerRow) => `${r.pair_id}|${r.head_id}`;
  const P = new Map(primary.map((r) => [key(r), r]));
  const R = new Map(recall.map((r) => [key(r), r]));
  const pairs = new Set(recall.map((r) => r.pair_id));
  const c: LookupComparison = { heads: 0, agree: 0, matrix: {}, onlyPrimary: 0, onlyRecall: 0, contradictsDiscordant: [] };
  for (const [k, r] of R) {
    const p = P.get(k);
    if (!p) { c.onlyRecall++; continue; }
    c.heads++;
    if (p.answer === r.answer) c.agree++;
    (c.matrix[p.answer] ??= {})[r.answer] = (c.matrix[p.answer]?.[r.answer] ?? 0) + 1;
    if ((p.answer === 'contradicts') !== (r.answer === 'contradicts')) c.contradictsDiscordant.push({ ...r, primary: p.answer, recall: r.answer });
  }
  for (const [k, p] of P) if (pairs.has(p.pair_id) && !R.has(k)) c.onlyPrimary++;
  return c;
}

export function lookupComparisonLines(c: LookupComparison): string[] {
  const kinds: RawHeadAnswer[] = ['same', 'changed', 'contradicts', 'not_said', 'not_reached', 'failed'];
  return [
    `RECALL (look-up, raw head answers): ${c.heads} heads looked up by both runs; same answer ${c.agree}${c.heads ? ` (${((c.agree / c.heads) * 100).toFixed(1)}%)` : ''}; heads only the primary looked up ${c.onlyPrimary}, only the recall run ${c.onlyRecall}`,
    ...kinds.filter((p) => c.matrix[p]).map((p) => `  primary ${p}: recall ${kinds.filter((r) => c.matrix[p][r]).map((r) => `${r} ${c.matrix[p][r]}`).join(', ')}`),
    `  exactly one run said contradicts (recall rulings): ${c.contradictsDiscordant.length} (recall only ${c.contradictsDiscordant.filter((x) => x.recall === 'contradicts').length}, primary only ${c.contradictsDiscordant.filter((x) => x.primary === 'contradicts').length})`,
  ];
}
