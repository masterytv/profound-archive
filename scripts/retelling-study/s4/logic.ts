/**
 * S4 alignment, the pure core (PROTOCOL sections 6d, 7, 8 and the 2026-12-07 owner decisions in section 13). No database, no API.
 *
 * Input: the two tellings of a pair and the alignable details of each (S3: valid, quote verified, said by the
 * experiencer). BLINDING: the model sees the tellings as "A" and "B" only. Which of them is the earlier one is drawn
 * deterministically from a seed (`swapped`, see assignmentSwapped) so A is not always the earlier telling, and the
 * model never sees the part (NDE / BACKSTORY) of a detail. This module works in the MODEL's labelling for everything
 * the model says (ids, quotes, ONLY_A / ONLY_B, the SIMILAR subtypes read "B relative to A") and maps the result back
 * to the stored labelling (video_id_a = the earlier telling, OMITTED / NEW, subtypes of the later telling relative to the earlier).
 *
 * The model first judges same_event (yes / no / unclear) with one short quote from each telling. Details are aligned only
 * when yes. The judgement is stored as ONE row per answer (valid = false, error 'same_event_yes' / 'same_event_no' /
 * 'same_event_unclear', the evidence quotes in quote_a / quote_b): rt_alignments has no column for it and the migration is
 * not changed. A row with such an error is a JUDGEMENT, not a failure; see s4/flow.ts.
 *
 * Code then:
 *   - validates the whole answer against the run's prompt schema (align-v1 or align-v2; a bad answer becomes ONE invalid row);
 *   - align-v2 answers give no per-detail quotes: each row carries the detail's own S3 quote, verified the same way;
 *   - maps the ids the model used (A1, B3, ...) back to rt_details ids; unknown ids are errors;
 *   - checks the shape rules of rt_alignments (CONSISTENT / SIMILAR / CONTRADICTORY need both details, OMITTED only
 *     the earlier telling's, NEW only the later's, NOT_COVERED exactly one and covered = false, subtype exactly when SIMILAR, ...);
 *   - verifies each quote against the transcript of ITS telling after normalisation, and only INSIDE the S2 segments of that
 *     telling in which the experiencer is speaking (an interviewer's words, or a phrase elsewhere in the transcript, do not count);
 *   - adds an invalid row ('detail_not_aligned') for every listed detail the model left out when same_event is yes;
 *   - flags a row `valid = false` (kept, reason in `error`) when anything is wrong.
 */
import { seedRank } from '../lib/hash';
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { verifyQuote, verifyQuoteInRange, type NormalizedTranscript, type QuoteVerification } from '../lib/quotes';
import { buildView, tokenIndexAt } from '../s6/text-view';

/** Stands where anyone but the experiencer spoke, in the transcripts align-v2 shows (prompts/align-v2.md). */
export const OTHER_SPEAKER_LINE = '[another speaker]';

/**
 * align-v2: the experiencer spans as the model sees them, merged where they touch (under tiled-v1 a span ends where the next begins, e.g.
 * BACKSTORY then NDE). Quotes of an align-v2 answer are verified against THESE spans: a quote the model copies across such a join is still
 * the experiencer's own words, shown as one paragraph (review 2026-12-09). Every merged span lies inside the experiencer's segments.
 */
export function mergeSpans(spans: ReadonlyArray<Span>): Span[] {
  const sorted = [...spans].filter((x) => x.endExcl > x.start).sort((x, y) => x.start - y.start);
  const merged: Span[] = [];
  for (const x of sorted) {
    const last = merged[merged.length - 1];
    if (last && x.start <= last.endExcl + 1) last.endExcl = Math.max(last.endExcl, x.endExcl);
    else merged.push({ ...x });
  }
  return merged;
}

/**
 * align-v2: the transcript as the model sees it, the experiencer's own words only. Each merged span (mergeSpans; normalised offsets) becomes
 * its original words, and a line OTHER_SPEAKER_LINE stands for every gap (before the first span, between spans, after the last) where
 * other words were left out. A whitespace chunk that also holds tokens outside the span (e.g. "then?I" at a change of speaker) is shown
 * as the span's own normalised tokens only, so no other speaker's word is shown. Every quote the model can copy from this text lies inside
 * one merged span, so it verifies with verifyQuoteInSpans against mergeSpans(spans); a quote across a gap does not.
 */
export function experiencerText(text: string, spans: ReadonlyArray<Span>): string {
  const v = buildView(text);
  const merged = mergeSpans(spans);
  if (merged.length === 0) throw new Error('experiencerText: no experiencer span');
  const parts: string[] = [];
  let tokAt = 0;
  for (const x of merged) {
    const from = tokenIndexAt(v, x.start), to = Math.max(from, tokenIndexAt(v, x.endExcl));
    if (to <= from) continue;
    if (from > tokAt) parts.push(OTHER_SPEAKER_LINE);
    const words: string[] = [];
    for (let t = from; t < to;) {
      const c = v.tokChunk[t];
      let e = t;
      while (e < to && v.tokChunk[e] === c) e++;
      const whole = (t === 0 || v.tokChunk[t - 1] !== c) && (e >= v.tokChunk.length || v.tokChunk[e] !== c);
      words.push(whole ? v.chunks[c] : v.tokens.slice(t, e).join(' '));
      t = e;
    }
    parts.push(words.join(' '));
    tokAt = to;
  }
  if (parts.length === 0) throw new Error('experiencerText: the experiencer spans hold no words');
  if (tokAt < v.tokens.length) parts.push(OTHER_SPEAKER_LINE);
  return parts.join('\n\n');
}

/** Stored codes (rt_alignments.change_code). */
export const CHANGE_CODES = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED'] as const;
export type ChangeCode = (typeof CHANGE_CODES)[number];
/** What the model says: the blinded ONLY_A / ONLY_B replace OMITTED / NEW (they name a telling, not its position in time). */
export type ModelCode = Exclude<ChangeCode, 'OMITTED' | 'NEW'> | 'ONLY_A' | 'ONLY_B';
export const SIMILAR_SUBTYPES = ['MORE_SPECIFIC', 'LESS_SPECIFIC', 'OTHER_SHIFT'] as const;
export type SimilarSubtype = (typeof SIMILAR_SUBTYPES)[number];
export const SAME_EVENT_VALUES = ['yes', 'no', 'unclear'] as const;
export type SameEvent = (typeof SAME_EVENT_VALUES)[number];

export interface AlignDetail {
  /** rt_details.id */
  id: number;
  /** 'A1', 'B3', ... as shown to the model (in the MODEL's labelling of the tellings). */
  label: string;
  /** Kept for code only: never shown to the model. */
  part: 'NDE' | 'BACKSTORY';
  event: string | null;
  origin: string;
  text: string;
  quote: string;
}

/** One row for rt_alignments, in the STORED labelling (a = the earlier telling). */
export interface ParsedAlignment {
  detail_id_a: number | null;
  detail_id_b: number | null;
  story_part: string | null;
  covered: boolean | null;
  change_code: ChangeCode | null;
  similar_subtype: SimilarSubtype | null;
  quote_a: string | null;
  quote_b: string | null;
  quote_a_verified: boolean;
  quote_b_verified: boolean;
  quote_a_norm_offset: number | null;
  quote_b_norm_offset: number | null;
  valid: boolean;
  error: string | null;
}

export type AlignParse =
  | { kind: 'failed'; error: string }
  | {
    kind: 'ok';
    /** 'unverified': the verdict's evidence quotes are not in the tellings' experiencer segments; the verdict is NOT used (the judgement row says so). */
    sameEvent: SameEvent | 'unverified';
    /** the judgement row (stored labelling) */
    judgement: ParsedAlignment;
    rows: ParsedAlignment[];
  };

/** Error of the judgement row of an answer whose same-event evidence quotes do not verify (an invalid answer, see parseAlignment). */
export const SAME_EVENT_UNVERIFIED = 'same_event_evidence_unverified';

/** A normalised-offset range [start, endExcl) of a transcript. */
export interface Span { start: number; endExcl: number }

export type SpanVerification = Omit<QuoteVerification, 'reason'> & { reason: QuoteVerification['reason'] | 'not_in_experiencer_segment' };

/**
 * Verifies a quote inside the given spans (the experiencer's S2 segments of one telling). Returns the verification of the
 * first span that holds it. A quote that exists in the transcript but in no span gets reason 'not_in_experiencer_segment'.
 */
export function verifyQuoteInSpans(quote: string | null | undefined, nt: NormalizedTranscript, spans: ReadonlyArray<Span>): SpanVerification {
  const whole = verifyQuote(quote, nt);
  if (!whole.verified) return whole;
  for (const sp of spans) {
    const v = verifyQuoteInRange(quote, nt, sp.start, sp.endExcl);
    if (v.verified) return v;
  }
  return { ...whole, verified: false, reason: 'not_in_experiencer_segment', offset: null };
}

/**
 * Blinding: whether the model's telling A is the LATER telling of the pair. A deterministic coin from the seed and the
 * pair id (parity of the last hex digit of the seeded rank), so it is reproducible and unrelated to the order in time.
 */
export function assignmentSwapped(seed: string, pairId: string): boolean {
  const h = seedRank(seed, pairId);
  return parseInt(h.slice(-1), 16) % 2 === 1;
}

/** Labels shown to the model, in database id order so numbering is the same when the answer is stored. */
export function labelDetails(side: 'A' | 'B', details: ReadonlyArray<Omit<AlignDetail, 'label'>>): AlignDetail[] {
  return [...details].sort((x, y) => x.id - y.id).map((d, i) => ({ ...d, label: `${side}${i + 1}` }));
}

function envelopeSchema(schema: JsonSchema): JsonSchema {
  const props = { ...((schema.properties ?? {}) as Record<string, JsonSchema>) };
  if (props.alignments) props.alignments = { ...props.alignments, items: {} };
  return { ...schema, properties: props };
}

const blank = (): ParsedAlignment => ({
  detail_id_a: null, detail_id_b: null, story_part: null, covered: null, change_code: null, similar_subtype: null, quote_a: null, quote_b: null,
  quote_a_verified: false, quote_b_verified: false, quote_a_norm_offset: null, quote_b_norm_offset: null, valid: false, error: null,
});

/** The shape rule of one code, as in rt_alignments_code_shape (both labellings). Returns an error name or null. */
export function shapeError(code: ChangeCode | ModelCode, hasA: boolean, hasB: boolean): string | null {
  switch (code) {
    case 'CONSISTENT': case 'SIMILAR': case 'CONTRADICTORY': return hasA && hasB ? null : 'needs_both_details';
    case 'OMITTED': return hasA && !hasB ? null : 'omitted_needs_only_a';
    case 'NEW': return !hasA && hasB ? null : 'new_needs_only_b';
    case 'ONLY_A': return hasA && !hasB ? null : 'only_a_needs_only_a';
    case 'ONLY_B': return !hasA && hasB ? null : 'only_b_needs_only_b';
    case 'NOT_COVERED': return hasA !== hasB ? null : 'not_covered_needs_exactly_one';
    case 'OTHER': return hasA || hasB ? null : 'needs_a_detail';
  }
}

/** The stored code of a model code. Model telling A is the later telling when `swapped`. */
export function storedCode(code: ModelCode, swapped: boolean): ChangeCode {
  if (code === 'ONLY_A') return swapped ? 'NEW' : 'OMITTED';       // in A (= the later one when swapped), not in B
  if (code === 'ONLY_B') return swapped ? 'OMITTED' : 'NEW';
  return code;
}

/** The model reads SIMILAR subtypes as "B relative to A"; stored they are "later relative to earlier". */
export function storedSubtype(sub: SimilarSubtype | null, swapped: boolean): SimilarSubtype | null {
  if (!swapped || sub === null) return sub;
  return sub === 'MORE_SPECIFIC' ? 'LESS_SPECIFIC' : sub === 'LESS_SPECIFIC' ? 'MORE_SPECIFIC' : sub;
}

/** Error names that name a side (quote_a_..., unknown_b_id) are renamed with the side when a row is moved to the stored labelling. */
export function storedError(error: string | null, swapped: boolean): string | null {
  if (!swapped || error === null) return error;
  const other = (x: string) => (x === 'a' ? 'b' : 'a');
  return error
    .replace(/^quote_([ab])_/, (_m, x: string) => `quote_${other(x)}_`)
    .replace(/^unknown_([ab])_id$/, (_m, x: string) => `unknown_${other(x)}_id`)
    .replace(/^only_([ab])_needs_only_([ab])$/, (_m, x: string, y: string) => `only_${other(x)}_needs_only_${other(y)}`);
}

/** Moves a row built in the model's A/B sides to the stored sides (a = earlier). */
export function toStored(r: ParsedAlignment, swapped: boolean): ParsedAlignment {
  if (!swapped) return r;
  return {
    ...r, error: storedError(r.error, swapped),
    detail_id_a: r.detail_id_b, detail_id_b: r.detail_id_a, quote_a: r.quote_b, quote_b: r.quote_a,
    quote_a_verified: r.quote_b_verified, quote_b_verified: r.quote_a_verified,
    quote_a_norm_offset: r.quote_b_norm_offset, quote_b_norm_offset: r.quote_a_norm_offset,
  };
}

/**
 * Parses and verifies one answer. `ntA`, `listA`, `spansA` are those of the telling the model saw as A (the EARLIER one
 * unless `swapped`); `ntB`, ... those of B. Rows come back in the stored labelling.
 */
export function parseAlignment(
  text: string,
  stopReason: string | null | undefined,
  ntA: NormalizedTranscript,
  ntB: NormalizedTranscript,
  listA: ReadonlyArray<AlignDetail>,
  listB: ReadonlyArray<AlignDetail>,
  schema: JsonSchema,
  /** Experiencer spans of the model's telling A and B (S2 segments with speaker EXPERIENCER). Quotes must lie inside them. */
  spansA: ReadonlyArray<Span>,
  spansB: ReadonlyArray<Span>,
  swapped = false,
): AlignParse {
  if (stopReason === 'max_tokens') return { kind: 'failed', error: 'truncated_max_tokens' };
  if (stopReason === 'refusal') return { kind: 'failed', error: 'refusal' };
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'failed', error: 'json_parse_error' }; }
  const env = validateSchema(envelopeSchema(schema), doc);
  if (env.length) return { kind: 'failed', error: `schema: ${env[0]}` };
  const d = doc as { same_event: SameEvent; event_quote_a: string; event_quote_b: string; alignments: unknown[] };

  // the same-event judgement, with its evidence quotes verified like every other quote
  const ja = verifyQuoteInSpans(d.event_quote_a, ntA, spansA);
  const jb = verifyQuoteInSpans(d.event_quote_b, ntB, spansB);
  // A verdict (yes, no or unclear) whose evidence is not found in the experiencer's own segments of BOTH tellings is not a usable
  // answer: it is an invalid one (error SAME_EVENT_UNVERIFIED, no alignment rows). The engine asks again within the cap
  // (StageDef.retryableAnswers); after the last attempt the pair is counted on its own flow line and excluded (s4/flow.ts).
  const evidenceOk = ja.verified && jb.verified;
  const judgement = toStored({
    ...blank(), quote_a: d.event_quote_a, quote_b: d.event_quote_b,
    quote_a_verified: ja.verified, quote_b_verified: jb.verified,
    quote_a_norm_offset: ja.verified ? ja.offset : null, quote_b_norm_offset: jb.verified ? jb.offset : null,
    valid: false, error: evidenceOk ? `same_event_${d.same_event}` : SAME_EVENT_UNVERIFIED,
  }, swapped);
  if (!evidenceOk) return { kind: 'ok', sameEvent: 'unverified', judgement, rows: [] };
  if (d.same_event !== 'yes') return { kind: 'ok', sameEvent: d.same_event, judgement, rows: [] };

  const itemSchema = ((((schema.properties ?? {}) as Record<string, JsonSchema>).alignments?.items) as JsonSchema | undefined) ?? {};
  const mapA = new Map(listA.map((x) => [x.label, x]));
  const mapB = new Map(listB.map((x) => [x.label, x]));
  const used = new Set<string>();
  const rows: ParsedAlignment[] = [];

  for (const raw of d.alignments) {
    const row = blank();
    const errs = validateSchema(itemSchema, raw);
    if (errs.length) { rows.push(toStored({ ...row, error: `schema: ${errs[0]}` }, swapped)); continue; }
    // align-v1 answers carry quote_a / quote_b (required by its schema); align-v2 answers carry none: each detail's own S3 quote is used
    const r = raw as { a_id: string | null; b_id: string | null; story_part: string; covered: boolean; change_code: ModelCode; similar_subtype: SimilarSubtype | null; quote_a?: string | null; quote_b?: string | null };
    const da = r.a_id === null ? null : mapA.get(r.a_id) ?? null;
    const db = r.b_id === null ? null : mapB.get(r.b_id) ?? null;
    row.detail_id_a = da?.id ?? null;
    row.detail_id_b = db?.id ?? null;
    row.story_part = r.story_part.trim() === '' ? null : r.story_part.trim();
    row.covered = r.covered;
    row.change_code = storedCode(r.change_code, swapped);
    row.similar_subtype = storedSubtype(r.similar_subtype, swapped);
    let error: string | null = null;
    if (r.a_id !== null && !da) error = 'unknown_a_id';
    else if (r.b_id !== null && !db) error = 'unknown_b_id';
    else if ((da && used.has(da.label)) || (db && used.has(db.label))) error = 'detail_used_twice';
    if (da) used.add(da.label);
    if (db) used.add(db.label);
    error = error ?? shapeError(r.change_code, da !== null, db !== null);
    if (error === null && row.story_part === null) error = 'empty_story_part';
    if (error === null && r.covered !== (r.change_code !== 'NOT_COVERED')) error = 'covered_flag_mismatch';
    if (error === null && (r.similar_subtype !== null) !== (r.change_code === 'SIMILAR')) error = 'subtype_mismatch';
    // quotes, each against the transcript of its own telling and only where the experiencer speaks
    if (da) {
      row.quote_a = r.quote_a === undefined ? da.quote : r.quote_a;
      const v = verifyQuoteInSpans(row.quote_a, ntA, spansA);
      row.quote_a_verified = v.verified; row.quote_a_norm_offset = v.verified ? v.offset : null;
      if (error === null && !v.verified) error = `quote_a_${v.reason}`;
    }
    if (db) {
      row.quote_b = r.quote_b === undefined ? db.quote : r.quote_b;
      const v = verifyQuoteInSpans(row.quote_b, ntB, spansB);
      row.quote_b_verified = v.verified; row.quote_b_norm_offset = v.verified ? v.offset : null;
      if (error === null && !v.verified) error = `quote_b_${v.reason}`;
    }
    row.error = error;
    row.valid = error === null;
    rows.push(toStored(row, swapped));
  }
  for (const x of listA) if (!used.has(x.label)) rows.push(toStored({ ...blank(), detail_id_a: x.id, error: 'detail_not_aligned' }, swapped));
  for (const x of listB) if (!used.has(x.label)) rows.push(toStored({ ...blank(), detail_id_b: x.id, error: 'detail_not_aligned' }, swapped));
  if (rows.length === 0) return { kind: 'failed', error: 'nothing_to_align' };
  return { kind: 'ok', sameEvent: 'yes', judgement, rows };
}

/** rt_alignments.check_role: 'recall_check' rows come from the second model's contradiction recall check (PROTOCOL 8a). */
export type CheckRole = 'primary' | 'recall_check';

export interface AlignRowContext {
  run_id: string;
  snapshot_run_id: string;
  pair_id: string;
  person_code: string;
  pair_kind: 'consecutive' | 'first_last';
  video_id_a: string;
  video_id_b: string;
  attempt: number;
  raw_response_id: number;
  model: string;
  model_version: string | null;
  prompt_hash: string;
}

type Row = Record<string, unknown>;

/** Rows for rt_alignments (every column of the INSERT; at least one row per answer): the judgement row, then the alignments. */
export function alignmentRows(c: AlignRowContext, parse: AlignParse, checkRole: CheckRole = 'primary'): Row[] {
  const base: Row = {
    run_id: c.run_id, snapshot_run_id: c.snapshot_run_id, check_role: checkRole, pair_id: c.pair_id, person_code: c.person_code,
    pair_kind: c.pair_kind, video_id_a: c.video_id_a, video_id_b: c.video_id_b, attempt: c.attempt, model: c.model,
    model_version: c.model_version, prompt_hash: c.prompt_hash, raw_response_id: c.raw_response_id,
  };
  if (parse.kind === 'failed') return [{ ...base, ...blank(), error: parse.error }];
  return [parse.judgement, ...parse.rows].map((r) => ({ ...base, ...r }));
}
