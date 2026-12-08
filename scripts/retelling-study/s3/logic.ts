/**
 * S3 detail extraction, the pure core (PROTOCOL sections 6a, 6c, 6e, 7). No database, no API.
 *
 * The model returns details (segment_seq, origin, detail_text, quote) and telling-level codes (MEANING, CERTAINTY,
 * TEMPLATE_TERM). Code then:
 *   - validates the whole answer against prompts/extract-v1.schema.json (a bad answer becomes ONE invalid row);
 *   - takes the detail's segment_type from the S2 segment it names and requires NDE or BACKSTORY (the only types
 *     rt_details can hold: AFTER and OTHER details are not stored);
 *   - checks the origin against the segment's speaker (INTERVIEWER origin only in an interviewer / other segment;
 *     VOLUNTEERED / SPECIFIC_Q only in an experiencer segment; UNCLEAR anywhere);
 *   - verifies each quote against the transcript after normalisation, for a detail INSIDE its segment;
 *   - flags a row `valid = false` (kept, reason in `error`) when anything is wrong. An unverified quote is never counted.
 * SET_PIECE is found by code (setPieceRows), never by the model.
 */
import { DETAIL_RULE_LEGACY, DETAIL_RULE_REASSIGN, SET_PIECE_MIN_WORDS, type DetailSegmentRule } from '../lib/config';
import { findSetPieces } from '../lib/setpiece';
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { normalize, tokenize, verifyQuote, verifyQuoteInRange, type NormalizedTranscript } from '../lib/quotes';
import type { Speaker, SegmentType } from '../s2/logic';

export const ORIGINS = ['VOLUNTEERED', 'SPECIFIC_Q', 'INTERVIEWER', 'UNCLEAR'] as const;
export type Origin = (typeof ORIGINS)[number];
export const AI_TELLING_CODES = ['MEANING', 'CERTAINTY', 'TEMPLATE_TERM'] as const;
export type AiTellingCode = (typeof AI_TELLING_CODES)[number];

/** A valid S2 segment as S3 sees it. start / endExcl are offsets in the normalised transcript. */
export interface SegInfo {
  id: number;
  seq: number;
  speaker: Speaker;
  segment_type: SegmentType;
  event_id: string | null;
  start: number;
  endExcl: number;
  start_quote: string;
}

export interface ParsedDetail {
  seq: number;
  segment_id: number | null;
  segment_type: 'NDE' | 'BACKSTORY' | null;
  origin: Origin | null;
  detail_text: string | null;
  quote: string | null;
  quote_verified: boolean;
  quote_norm_offset: number | null;
  valid: boolean;
  error: string | null;
  /** reassign-v1 only: the segment the model named, when the quote was found wholly inside another span and the detail was re-evaluated against that one. */
  reassigned_from_segment_id?: number | null;
}

export interface ParsedCode {
  seq: number;
  segment_id: number | null;
  code: AiTellingCode | null;
  term: string | null;
  text: string | null;
  quote: string | null;
  quote_verified: boolean;
  quote_norm_offset: number | null;
  valid: boolean;
  error: string | null;
}

export type ExtractParse =
  | { kind: 'failed'; error: string }
  | { kind: 'ok'; details: ParsedDetail[]; codes: ParsedCode[] };

function itemSchema(schema: JsonSchema, field: string): JsonSchema {
  const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
  return ((props[field]?.items) as JsonSchema | undefined) ?? {};
}

function envelopeSchema(schema: JsonSchema): JsonSchema {
  const props = { ...((schema.properties ?? {}) as Record<string, JsonSchema>) };
  for (const k of Object.keys(props)) if (props[k].type === 'array') props[k] = { ...props[k], items: {} };
  return { ...schema, properties: props };
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export function parseExtraction(text: string, stopReason: string | null | undefined, nt: NormalizedTranscript, segs: ReadonlyArray<SegInfo>, schema: JsonSchema, detailRule: DetailSegmentRule = DETAIL_RULE_LEGACY): ExtractParse {
  if (stopReason === 'max_tokens') return { kind: 'failed', error: 'truncated_max_tokens' };
  if (stopReason === 'refusal') return { kind: 'failed', error: 'refusal' };
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'failed', error: 'json_parse_error' }; }
  const env = validateSchema(envelopeSchema(schema), doc);
  if (env.length) return { kind: 'failed', error: `schema: ${env[0]}` };
  const d = doc as { details: unknown[]; telling_codes: unknown[] };
  const bySeq = new Map(segs.map((s) => [s.seq, s]));
  const dSchema = itemSchema(schema, 'details');
  const cSchema = itemSchema(schema, 'telling_codes');

  const details = d.details.map((raw, seq): ParsedDetail => {
    const bad = (error: string, extra: Partial<ParsedDetail> = {}): ParsedDetail => ({
      seq, segment_id: null, segment_type: null, origin: null, detail_text: null, quote: null, quote_verified: false, quote_norm_offset: null, valid: false, error, ...extra,
    });
    const errs = validateSchema(dSchema, raw);
    if (errs.length) return bad(`schema: ${errs[0]}`);
    const r = raw as { segment_seq: number; origin: Origin; detail_text: string; quote: string };
    const seg = bySeq.get(r.segment_seq);
    const base = { detail_text: r.detail_text, quote: r.quote, origin: r.origin };
    if (!seg) return bad('unknown_segment', base);
    // quote: inside the named segment; a quote found elsewhere in the transcript is real but is not that segment's
    let target = seg;
    let reassignedFrom: number | null = null;
    let v = verifyQuoteInRange(r.quote, nt, seg.start, seg.endExcl);
    let reason: string | null = null;
    if (!v.verified) {
      const any = verifyQuote(r.quote, nt);
      if (any.verified) {
        v = any; reason = 'quote_outside_segment';
        if (detailRule === DETAIL_RULE_REASSIGN) {
          // wholly inside exactly one OTHER span (spans do not overlap, so a quote in two spans is a phrase that occurs twice: ambiguous, stays rejected)
          const holders = segs.filter((s) => s !== seg && verifyQuoteInRange(r.quote, nt, s.start, s.endExcl).verified);
          if (holders.length === 1) {
            target = holders[0];
            v = verifyQuoteInRange(r.quote, nt, target.start, target.endExcl);
            reason = null;
            reassignedFrom = seg.id;
          }
        }
      } else reason = `quote_${any.reason}`;
    }
    // segment type and speaker checks are made against the span that holds the detail (the named one, or the one the quote was found in)
    const segFields = { segment_id: target.id, segment_type: target.segment_type === 'NDE' || target.segment_type === 'BACKSTORY' ? target.segment_type : null };
    let error: string | null = null;
    if (segFields.segment_type === null) error = 'segment_type_not_compared';
    else if (r.origin === 'INTERVIEWER' ? target.speaker === 'EXPERIENCER' : r.origin !== 'UNCLEAR' && target.speaker !== 'EXPERIENCER') error = 'origin_speaker_mismatch';
    else if (r.detail_text.trim() === '') error = 'empty_detail_text';
    error = error ?? reason;
    return {
      seq, ...base, ...segFields, detail_text: r.detail_text.trim(), quote_verified: v.verified, quote_norm_offset: v.verified ? v.offset : null, valid: error === null, error,
      ...(reassignedFrom !== null ? { reassigned_from_segment_id: reassignedFrom } : {}),
    };
  });

  const codes = d.telling_codes.map((raw, seq): ParsedCode => {
    const bad = (error: string): ParsedCode => ({ seq, segment_id: null, code: null, term: null, text: null, quote: null, quote_verified: false, quote_norm_offset: null, valid: false, error });
    const errs = validateSchema(cSchema, raw);
    if (errs.length) return bad(`schema: ${errs[0]}`);
    const r = raw as { code: AiTellingCode; term: string | null; text: string; quote: string };
    const v = verifyQuote(r.quote, nt);
    const seg = v.verified ? segs.find((s) => v.offset! >= s.start && v.offset! + v.normalizedQuote.length <= s.endExcl) : undefined;
    let error: string | null = null;
    const term = r.code === 'TEMPLATE_TERM' ? (str(r.term)?.trim() || null) : null;
    if (r.code === 'TEMPLATE_TERM' && term === null) error = 'term_missing';
    else if (r.text.trim() === '') error = 'empty_text';
    else if (!v.verified) error = `quote_${v.reason}`;
    else if (!seg || seg.speaker !== 'EXPERIENCER') error = 'quote_not_in_experiencer_segment';
    return {
      seq, segment_id: seg?.id ?? null, code: r.code, term, text: r.text.trim(), quote: r.quote,
      quote_verified: v.verified, quote_norm_offset: v.verified ? v.offset : null, valid: error === null, error,
    };
  });
  return { kind: 'ok', details, codes };
}

export interface DetailRowContext {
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

/** Every column of rt_details, so a bulk INSERT never has ragged keys. */
function detailBase(c: DetailRowContext, seq: number, row_kind: 'detail' | 'telling_code'): Row {
  return {
    run_id: c.run_id, snapshot_run_id: c.snapshot_run_id, video_id: c.video_id, attempt: c.attempt, seq, row_kind,
    segment_id: null, segment_type: null, origin: null, telling_code: null, term: null, detail_text: null, quote: null,
    quote_verified: false, quote_norm_offset: null, model: c.model, model_version: c.model_version, prompt_hash: c.prompt_hash,
    raw_response_id: c.raw_response_id, valid: true, error: null,
  };
}

/** Rows for rt_details from one answer; at least one row per answer (an empty answer is one invalid row). */
export function detailRows(c: DetailRowContext, parse: ExtractParse): Row[] {
  if (parse.kind === 'failed') return [{ ...detailBase(c, 0, 'detail'), valid: false, error: parse.error }];
  const rows: Row[] = [];
  for (const d of parse.details) {
    rows.push({
      ...detailBase(c, d.seq, 'detail'), segment_id: d.segment_id, segment_type: d.segment_type, origin: d.origin, detail_text: d.detail_text,
      quote: d.quote, quote_verified: d.quote_verified, quote_norm_offset: d.quote_norm_offset, valid: d.valid, error: d.error,
    });
  }
  for (const k of parse.codes) {
    rows.push({
      ...detailBase(c, k.seq, 'telling_code'), segment_id: k.segment_id, telling_code: k.code, term: k.term, detail_text: k.text,
      quote: k.quote, quote_verified: k.quote_verified, quote_norm_offset: k.quote_norm_offset, valid: k.valid, error: k.error,
    });
  }
  if (rows.length === 0) return [{ ...detailBase(c, 0, 'detail'), valid: false, error: 'no_details_returned' }];
  return rows;
}

/**
 * A detail S4 may align: valid, quote verified, and said by the experiencer (VOLUNTEERED or SPECIFIC_Q).
 * INTERVIEWER details are never the experiencer's; UNCLEAR ones are reported and excluded (PROTOCOL 6c).
 */
export function isAlignable(d: { valid: boolean; quote_verified: boolean; origin: string | null; row_kind?: string }): boolean {
  return d.valid && d.quote_verified && (d.origin === 'VOLUNTEERED' || d.origin === 'SPECIFIC_Q') && (d.row_kind === undefined || d.row_kind === 'detail');
}

// ---- SET_PIECE (by code) -------------------------------------------------------------------------------------

/** seq offset of SET_PIECE rows, so they can never collide with the model's telling-code seqs of the same video. */
export const SET_PIECE_SEQ_BASE = 1_000_000;

export interface SetPieceTelling {
  video_id: string;
  /** Normalised transcript of the telling. */
  nt: NormalizedTranscript;
  /** Valid EXPERIENCER segments of the telling (S2). */
  experiencerSpans: ReadonlyArray<{ id: number; start: number; endExcl: number }>;
}

export interface SetPieceRow {
  video_id: string;
  seq: number;
  segment_id: number | null;
  words: number;
  also_in: string[];
  quote: string;
  quote_verified: boolean;
  quote_norm_offset: number | null;
  detail_text: string;
}

/**
 * Set pieces (PROTOCOL 6e): runs of SET_PIECE_MIN_WORDS or more words repeated almost word for word (after the
 * book-tally normalisation) in at least two of one person's tellings, searched ONLY in the experiencer's own
 * segments, so interviewer boilerplate never counts as rehearsal. Each experiencer segment is one chunk and every
 * chunk gets a unique break token, so a run can never join two segments (it would not be contiguous in the transcript).
 */
export function setPieceRows(tellings: ReadonlyArray<SetPieceTelling>, minWords: number = SET_PIECE_MIN_WORDS): SetPieceRow[] {
  const rows: SetPieceRow[] = [];
  const inputs = tellings.map((t, ti) => {
    const chunks = t.experiencerSpans.map((sp, ci) => ({ sp, text: t.nt.normalized.slice(sp.start, sp.endExcl), brk: `zzbreak${ti}x${ci}` }));
    return { t, chunks, text: chunks.map((c) => `${c.text} ${c.brk}`).join(' ') };
  });
  const found = findSetPieces(inputs.map((x) => ({ id: x.t.video_id, text: x.text })), minWords);
  found.forEach((f, ti) => {
    const { t, chunks } = inputs[ti];
    const tokens = tokenize(normalize(inputs[ti].text));
    let n = 0;
    for (const run of f.runs) {
      const words = tokens.slice(run.start, run.start + run.length);
      if (words.some((w) => w.startsWith('zzbreak'))) continue;     // cannot happen (break tokens are unique), kept as a guard
      const quote = words.join(' ');
      const v = verifyQuote(quote, t.nt);
      const at = v.verified ? v.offset! : null;
      const seg = at === null ? undefined : chunks.find((c) => at >= c.sp.start && at + v.normalizedQuote.length <= c.sp.endExcl)?.sp;
      rows.push({
        video_id: t.video_id, seq: SET_PIECE_SEQ_BASE + n++, segment_id: seg?.id ?? null, words: run.length, also_in: run.matchedIn,
        quote, quote_verified: v.verified, quote_norm_offset: at,
        detail_text: `repeated passage of ${run.length} words, also in ${run.matchedIn.length} other telling(s) of this person`,
      });
    }
  });
  return rows;
}

/** rt_details rows for SET_PIECE: made by code, so no model and no prompt hash (the only kind the CHECK allows without them). */
export function setPieceDetailRows(c: { run_id: string; snapshot_run_id: string }, pieces: ReadonlyArray<SetPieceRow>): Row[] {
  return pieces.map((p) => ({
    run_id: c.run_id, snapshot_run_id: c.snapshot_run_id, video_id: p.video_id, attempt: 1, seq: p.seq, row_kind: 'telling_code',
    segment_id: p.segment_id, segment_type: null, origin: null, telling_code: 'SET_PIECE', term: null, detail_text: p.detail_text,
    quote: p.quote, quote_verified: p.quote_verified, quote_norm_offset: p.quote_norm_offset, model: null, model_version: null,
    prompt_hash: null, raw_response_id: null, valid: p.quote_verified, error: p.quote_verified ? null : 'quote_not_verified',
  }));
}
