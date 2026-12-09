/**
 * S3 second pass, the split: the pure core (owner decision 2026-12-09, after the model test; PROTOCOL §13; lib/config.ts S3_SPLIT).
 * No database, no API.
 *
 * Pass 1 (extract-v2 over the whole telling) gives details with a verified quote, a segment and an origin. The split pass sends each
 * alignable pass-1 detail's quote ("the marked words"), with the words around it, to the model in its own request; the model lists the
 * details stated in the marked words (detail_text + quote), under the same unit rule. Code then:
 *   - takes segment, segment type and origin from the parent detail (the split pass sees no segments and no speakers);
 *   - requires each line's quote to be a run of whole words of the parent's quote (normalised, as every quote check in this study);
 *   - widens a quote shorter than the study's 5-word minimum (lib/quotes.ts MIN_QUOTE_TOKENS) to 5 words of the parent's quote around it,
 *     by code, so every stored quote still meets the rule; the model's own quote stays in the stored raw response;
 *   - verifies the final quote inside the parent quote's place in the transcript;
 *   - stores a failed request, an unusable answer or an empty list as ONE invalid row of the parent, never as nothing.
 * In a split run every row is stored as attempt 1 (rows are only ever written for a request's final answer, so they cannot collide);
 * the attempt that produced a row is the one of its raw response. That keeps "the final attempt of a telling" (S4, S6, S7, S8b) correct
 * although each telling's details come from many requests.
 */
import { S3_SPLIT } from '../lib/config';
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { MIN_QUOTE_TOKENS, normalize, tokenize, verifyQuoteInRange, type NormalizedTranscript } from '../lib/quotes';
import { isAlignable } from './logic';

/** A stored pass-1 row, every column a copy needs. */
export interface SourceRow {
  id: number;
  video_id: string;
  attempt: number;
  seq: number;
  row_kind: 'detail' | 'telling_code';
  segment_id: number | null;
  segment_type: 'NDE' | 'BACKSTORY' | null;
  origin: string | null;
  telling_code: string | null;
  term: string | null;
  detail_text: string | null;
  quote: string | null;
  quote_verified: boolean;
  quote_norm_offset: number | null;
  model: string | null;
  model_version: string | null;
  prompt_hash: string | null;
  raw_response_id: number | null;
  valid: boolean;
  error: string | null;
}

export const SOURCE_COLUMNS = 'id, video_id, attempt, seq, row_kind, segment_id, segment_type, origin, telling_code, term, detail_text, quote, quote_verified, quote_norm_offset, model, model_version, prompt_hash, raw_response_id, valid, error';

/**
 * The rows of one telling that count: the model's rows of its final attempt, plus the code-made SET_PIECE rows (always attempt 1,
 * also when the telling's answer was retried; the same rule as s7/assemble.ts).
 */
export function finalRowsOf<T extends Pick<SourceRow, 'attempt' | 'telling_code'>>(rows: readonly T[]): T[] {
  const model = rows.filter((r) => r.telling_code !== 'SET_PIECE');
  const top = model.length ? Math.max(...model.map((r) => r.attempt)) : 0;
  return rows.filter((r) => r.telling_code === 'SET_PIECE' || r.attempt === top);
}

/** A pass-1 detail the split pass works on: alignable, with a verified quote and an offset. */
export function isSplittable(r: SourceRow): boolean {
  return r.row_kind === 'detail' && isAlignable(r) && r.quote_norm_offset !== null && r.segment_id !== null && r.segment_type !== null && r.detail_text !== null && r.quote !== null;
}

/** The request key of a passage (part of the batch custom_id): the video and the parent's seq. */
export const splitKey = (videoId: string, parentSeq: number): string => `${videoId}-${parentSeq}`;

/** The seq of the k-th line of a parent (k from 0). Refuses a parent seq or a line count that would leave the parent's block. */
export function splitSeq(parentSeq: number, k: number): number {
  if (!Number.isInteger(parentSeq) || parentSeq < 0 || parentSeq * S3_SPLIT.seqBase >= 1_000_000) throw new Error(`parent seq ${parentSeq} is out of the split range (seq x ${S3_SPLIT.seqBase} must stay below the SET_PIECE base 1,000,000)`);
  if (!Number.isInteger(k) || k < 0 || k >= S3_SPLIT.seqBase) throw new Error(`line ${k} of parent seq ${parentSeq}: a parent can hold at most ${S3_SPLIT.seqBase} lines`);
  return parentSeq * S3_SPLIT.seqBase + k;
}

/** The user message: the same three blocks as the model test (mt/core.ts userMessage). */
export function splitUserMessage(p: { before: string; marked: string; after: string }): string {
  return `WORDS BEFORE:\n${p.before}\n\nMARKED WORDS:\n${p.marked}\n\nWORDS AFTER:\n${p.after}`;
}

export interface SplitLine { detail_text: string; quote: string }
export type SplitParse = { kind: 'failed'; error: string } | { kind: 'ok'; lines: SplitLine[] };

/** Parses one answer against the split schema. A bad envelope is a failure; a bad line is kept and flagged (splitDetailRows). */
export function parseSplit(text: string, stopReason: string | null | undefined, schema: JsonSchema): SplitParse {
  if (stopReason === 'max_tokens') return { kind: 'failed', error: 'truncated_max_tokens' };
  if (stopReason === 'refusal') return { kind: 'failed', error: 'refusal' };
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'failed', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'failed', error: `schema: ${errs[0]}` };
  const lines = (doc as { details: SplitLine[] }).details;
  if (lines.length === 0) return { kind: 'failed', error: 'no_details_returned' };
  return { kind: 'ok', lines };
}

/**
 * The quote a line is stored with: the line's quote when it is a run of whole words of the parent's (normalised) quote; when it has fewer than
 * MIN_QUOTE_TOKENS words, the MIN_QUOTE_TOKENS-word window of the parent's quote that starts at it (or, near the parent's end, ends there),
 * cut from `marked` (the transcript's own words, punctuation and case kept) when given and it matches the parent's quote word for word.
 * A short quote that occurs twice in the parent is anchored at its first occurrence.
 */
export function lineQuote(parentNorm: string, quote: string, marked?: string): { quote: string; widened: boolean } | { error: string } {
  const p = tokenize(parentNorm);
  const q = tokenize(normalize(quote));
  if (q.length === 0) return { error: 'quote_empty' };
  let at = -1;
  outer: for (let i = 0; i + q.length <= p.length; i++) {
    for (let j = 0; j < q.length; j++) if (p[i + j] !== q[j]) continue outer;
    at = i; break;
  }
  if (at < 0) return { error: 'quote_not_in_marked_words' };
  if (q.length >= MIN_QUOTE_TOKENS) return { quote, widened: false };
  if (p.length < MIN_QUOTE_TOKENS) return { error: 'marked_words_too_short' };
  const start = Math.min(at, p.length - MIN_QUOTE_TOKENS);
  // the transcript's own words (as the marking page showed them) when they normalise to the parent's quote token for token; else the normalised words
  if (marked !== undefined) {
    const chunks = marked.split(/\s+/).filter((c) => c !== '');
    const tokChunk: number[] = [];
    const toks: string[] = [];
    chunks.forEach((c, ci) => { for (const t of tokenize(normalize(c))) { toks.push(t); tokChunk.push(ci); } });
    if (toks.join(' ') === p.join(' ')) return { quote: chunks.slice(tokChunk[start], tokChunk[start + MIN_QUOTE_TOKENS - 1] + 1).join(' '), widened: true };
  }
  return { quote: p.slice(start, start + MIN_QUOTE_TOKENS).join(' '), widened: true };
}

export interface SplitRowContext {
  run_id: string;
  snapshot_run_id: string;
  raw_response_id: number;
  model: string;
  model_version: string | null;
  prompt_hash: string;
}

type Row = Record<string, unknown>;

function splitBase(c: SplitRowContext, parent: SourceRow, seq: number): Row {
  return {
    run_id: c.run_id, snapshot_run_id: c.snapshot_run_id, video_id: parent.video_id, attempt: 1, seq, row_kind: 'detail',
    segment_id: parent.segment_id, segment_type: parent.segment_type, origin: parent.origin, telling_code: null, term: null,
    detail_text: null, quote: null, quote_verified: false, quote_norm_offset: null,
    model: c.model, model_version: c.model_version, prompt_hash: c.prompt_hash, raw_response_id: c.raw_response_id, valid: true, error: null,
  };
}

/**
 * rt_details rows of one answer. `nt` is the parent's normalised transcript; the parent's quote must still sit at its stored offset
 * (else every line is refused as parent_quote_moved: the transcript is not the one pass 1 read).
 */
export function splitDetailRows(c: SplitRowContext, parent: SourceRow, parse: SplitParse, nt: NormalizedTranscript, marked?: string): { rows: Row[]; widened: number } {
  if (parse.kind === 'failed') return { rows: [{ ...splitBase(c, parent, splitSeq(parent.seq, 0)), valid: false, error: parse.error }], widened: 0 };
  const parentNorm = normalize(parent.quote ?? '');
  const from = parent.quote_norm_offset ?? -1;
  const moved = from < 0 || nt.normalized.slice(from, from + parentNorm.length) !== parentNorm;
  let widened = 0;
  const rows = parse.lines.map((l, k): Row => {
    const base = splitBase(c, parent, splitSeq(parent.seq, k));
    const text = l.detail_text.trim();
    const bad = (error: string): Row => ({ ...base, detail_text: text || null, quote: l.quote, valid: false, error });
    if (moved) return bad('parent_quote_moved');
    if (text === '') return bad('empty_detail_text');
    const q = lineQuote(parentNorm, l.quote, marked);
    if ('error' in q) return bad(q.error);
    const v = verifyQuoteInRange(q.quote, nt, from, from + parentNorm.length);
    if (!v.verified) return bad(`quote_${v.reason}`);
    if (q.widened) widened++;
    return { ...base, detail_text: text, quote: q.quote, quote_verified: true, quote_norm_offset: v.offset, valid: true, error: null };
  });
  return { rows, widened };
}

/**
 * A pass-1 row copied into the split run unchanged except run, attempt (always 1, see the header) and, for a detail, seq (its block:
 * parentSeq x seqBase). Provenance (model, prompt hash, raw response) stays pass 1's. `error` overrides valid / error (a passage that
 * could not be sent).
 */
export function copiedRow(runId: string, snapshotRunId: string, r: SourceRow, error?: string): Row {
  return {
    run_id: runId, snapshot_run_id: snapshotRunId, video_id: r.video_id, attempt: 1, seq: r.row_kind === 'detail' ? splitSeq(r.seq, 0) : r.seq, row_kind: r.row_kind,
    segment_id: r.segment_id, segment_type: r.segment_type, origin: r.origin, telling_code: r.telling_code, term: r.term, detail_text: r.detail_text,
    quote: r.quote, quote_verified: r.quote_verified, quote_norm_offset: r.quote_norm_offset, model: r.model, model_version: r.model_version,
    prompt_hash: r.prompt_hash, raw_response_id: r.raw_response_id, valid: error ? false : r.valid, error: error ?? r.error,
  };
}
