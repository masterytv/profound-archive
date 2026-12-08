/**
 * S2 segmentation, the pure core (PROTOCOL sections 6b, 7, 13). No database, no API.
 *
 * The model returns, per telling: narrated_reading, target_person_confident and an ordered list of segments
 * (speaker, segment_type, event_id, start_quote, end_quote). Code then:
 *   - validates the whole answer against prompts/segment-v1.schema.json (a bad answer becomes ONE invalid row);
 *   - verifies each quote against the transcript after normalisation (lib/quotes.ts, the book-tally rule), the start
 *     quote at or after the end of the previous segment, the end quote at or after its own start quote;
 *   - flags a segment `valid = false` (kept, with the reason in `error`) when anything is wrong.
 *
 * How the facts that rt_segments has no column for are stored (the migration is not changed):
 *   narrated reading   ONE row, seq 0, valid = false, error = 'narrated_reading' (speaker / type / quotes null).
 *   failed answer      ONE row, seq 0, valid = false, error = the reason (json_parse_error, schema: ..., no_segments, ...).
 *   target not found   every segment row carries target_person_confident = false.
 * start_norm_offset is the offset of the start quote in the normalised transcript; end_norm_offset is the offset of
 * the END quote (its start). The span of a segment ends at end_norm_offset + length of the normalised end quote.
 */
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { normalize, quoteEnd, verifyQuote, verifyQuoteInRange, type NormalizedTranscript } from '../lib/quotes';
import { failedForGoodReason, type ExclusionReason } from '../lib/cohort';
import { TRUNCATED_AT_CAP_ERROR } from '../lib/config';

export const SEGMENT_SPEAKERS = ['EXPERIENCER', 'INTERVIEWER', 'OTHER'] as const;
export const SEGMENT_TYPES = ['NDE', 'BACKSTORY', 'AFTER', 'OTHER'] as const;
export type Speaker = (typeof SEGMENT_SPEAKERS)[number];
export type SegmentType = (typeof SEGMENT_TYPES)[number];

export const EVENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,59}$/;

export interface ParsedSegment {
  seq: number;
  speaker: Speaker;
  segment_type: SegmentType;
  event_id: string | null;
  start_quote: string;
  end_quote: string;
  start_quote_verified: boolean;
  end_quote_verified: boolean;
  start_norm_offset: number | null;
  end_norm_offset: number | null;
  valid: boolean;
  error: string | null;
}

export type SegmentParse =
  | { kind: 'failed'; error: string }
  | { kind: 'narrated' }
  | { kind: 'ok'; targetConfident: boolean; segments: ParsedSegment[] };

/** Parses and verifies one S2 answer. `stopReason` is the API's stop_reason of the response. */
export function parseSegmentation(text: string, stopReason: string | null | undefined, nt: NormalizedTranscript, schema: JsonSchema): SegmentParse {
  if (stopReason === 'max_tokens') return { kind: 'failed', error: 'truncated_max_tokens' };
  if (stopReason === 'refusal') return { kind: 'failed', error: 'refusal' };
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'failed', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'failed', error: `schema: ${errs[0]}` };
  const d = doc as { narrated_reading: boolean; target_person_confident: boolean; segments: Array<Record<string, unknown>> };
  if (d.narrated_reading) return { kind: 'narrated' };
  if (d.segments.length === 0) return { kind: 'failed', error: 'no_segments' };

  const segments: ParsedSegment[] = [];
  let cursor = 0;
  d.segments.forEach((raw, seq) => {
    const s = raw as { speaker: Speaker; segment_type: SegmentType; event_id: string | null; start_quote: string; end_quote: string };
    let error: string | null = null;
    // start quote: first at or after the end of the previous good segment
    let sv = verifyQuoteInRange(s.start_quote, nt, cursor);
    let startOutOfOrder = false;
    if (!sv.verified) {
      const anywhere = verifyQuote(s.start_quote, nt);
      if (anywhere.verified) { sv = anywhere; startOutOfOrder = true; }
    }
    // end quote: at or after the start quote
    let ev = sv.verified && !startOutOfOrder ? verifyQuoteInRange(s.end_quote, nt, sv.offset!) : verifyQuote(s.end_quote, nt);
    let endOutOfOrder = false;
    if (!ev.verified && sv.verified) {
      const anywhere = verifyQuote(s.end_quote, nt);
      if (anywhere.verified) { ev = anywhere; endOutOfOrder = true; }
    }
    if (s.event_id !== null && !EVENT_ID_PATTERN.test(s.event_id)) error = 'bad_event_id';
    else if (!sv.verified) error = `start_quote_${sv.reason}`;
    else if (!ev.verified) error = `end_quote_${ev.reason}`;
    else if (startOutOfOrder) error = 'start_quote_out_of_order';
    else if (endOutOfOrder) error = 'end_quote_before_start';
    const valid = error === null;
    segments.push({
      seq, speaker: s.speaker, segment_type: s.segment_type, event_id: s.event_id, start_quote: s.start_quote, end_quote: s.end_quote,
      start_quote_verified: sv.verified, end_quote_verified: ev.verified,
      start_norm_offset: sv.verified ? sv.offset : null, end_norm_offset: ev.verified ? ev.offset : null,
      valid, error,
    });
    if (valid) cursor = quoteEnd(ev);
  });
  return { kind: 'ok', targetConfident: d.target_person_confident, segments };
}

/** Exclusive end offset of a stored segment in the normalised transcript. */
export function segmentSpanEnd(endQuote: string, endNormOffset: number): number {
  return endNormOffset + normalize(endQuote).length;
}

export interface SegmentRowContext {
  run_id: string;
  snapshot_run_id: string;
  video_id: string;
  attempt: number;
  raw_response_id: number;
  model: string;
  model_version: string | null;
  prompt_hash: string;
}

type Row = Record<string, unknown>;

/** Rows for rt_segments (every column of the INSERT; at least one row per answer). */
export function segmentRows(c: SegmentRowContext, parse: SegmentParse): Row[] {
  const base = (seq: number): Row => ({
    run_id: c.run_id, snapshot_run_id: c.snapshot_run_id, video_id: c.video_id, attempt: c.attempt, seq,
    model: c.model, model_version: c.model_version, prompt_hash: c.prompt_hash, raw_response_id: c.raw_response_id,
  });
  const empty = (seq: number, error: string): Row => ({
    ...base(seq), speaker: null, segment_type: null, event_id: null, start_quote: null, end_quote: null,
    start_quote_verified: false, end_quote_verified: false, start_norm_offset: null, end_norm_offset: null,
    quote_verified: false, target_person_confident: null, valid: false, error,
  });
  if (parse.kind === 'failed') return [empty(0, parse.error)];
  if (parse.kind === 'narrated') return [empty(0, 'narrated_reading')];
  return parse.segments.map((s) => ({
    ...base(s.seq), speaker: s.speaker, segment_type: s.segment_type, event_id: s.event_id,
    start_quote: s.start_quote, end_quote: s.end_quote,
    start_quote_verified: s.start_quote_verified, end_quote_verified: s.end_quote_verified,
    start_norm_offset: s.start_norm_offset, end_norm_offset: s.end_norm_offset,
    quote_verified: s.start_quote_verified && s.end_quote_verified,
    target_person_confident: parse.targetConfident, valid: s.valid, error: s.error,
  }));
}

export interface StoredSegment {
  video_id: string;
  attempt: number;
  seq: number;
  id: number;
  speaker: Speaker | null;
  segment_type: SegmentType | null;
  event_id: string | null;
  start_quote: string | null;
  end_quote: string | null;
  start_norm_offset: number | null;
  end_norm_offset: number | null;
  target_person_confident: boolean | null;
  valid: boolean;
  error: string | null;
}

/**
 * Why a telling leaves the study after S2, or null when it stays. Rows are those of ONE video; only the highest
 * attempt present is used. Order: narrated reading, segmentation failed, target person not found, then the NDE check:
 * a valid EXPERIENCER segment of type NDE keeps the telling; otherwise 'nde_quote_unverified' when an experiencer NDE
 * segment was marked but its quotes failed verification, 'segmentation_failed' when nothing valid came back, and
 * 'no_nde_segment' when valid segments exist but none is an experiencer NDE segment.
 */
export function classifyTelling(rows: ReadonlyArray<StoredSegment>): ExclusionReason | null {
  if (rows.length === 0) return 'segmentation_failed';
  const attempt = Math.max(...rows.map((r) => r.attempt));
  const cur = rows.filter((r) => r.attempt === attempt);
  // failed with no model answer (not retried: allowance used / refused by the cap; or the API gave none in 5 tries): their own exclusion steps, not a segmentation failure
  const gone = failedForGoodReason(cur.map((r) => r.error));
  if (gone) return gone;
  if (cur.some((r) => r.error === 'narrated_reading')) return 'narrated_reading';
  // cut off at the output cap (also a repair attempt cut off again): its own flow step, not a generic segmentation failure
  if (cur.some((r) => r.error === TRUNCATED_AT_CAP_ERROR)) return 'truncated_at_cap';
  if (cur.every((r) => !r.valid) && cur.some((r) => r.speaker === null)) return 'segmentation_failed';
  if (cur.some((r) => r.target_person_confident === false)) return 'target_not_confident';
  const valid = cur.filter((r) => r.valid);
  const isNde = (r: StoredSegment) => r.speaker === 'EXPERIENCER' && r.segment_type === 'NDE';
  if (valid.some(isNde)) return null;
  // No usable NDE segment. Say WHY: the model did mark an experiencer NDE segment but its quotes failed verification
  // (nde_quote_unverified), against no NDE segment found at all (no_nde_segment) or nothing usable in the answer.
  if (cur.some((r) => !r.valid && isNde(r) && /quote/.test(r.error ?? ''))) return 'nde_quote_unverified';
  if (valid.length === 0) return 'segmentation_failed';
  return 'no_nde_segment';
}
