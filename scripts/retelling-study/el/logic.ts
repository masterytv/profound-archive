/**
 * NDE elements study, the pure core (research/retelling-study/ELEMENTS-DESIGN.md sections 3 and 6). No database, no API.
 *
 * The model answers one checklist per telling (el/checklist.ts). Code then:
 *   - validates the whole answer against the run's JSON schema (a bad answer becomes ONE invalid 'answer' row);
 *   - requires every checklist item exactly once (missing, repeated or unknown items make the answer bad);
 *   - checks each described / unclear item's quote like S3 does (lib/quotes.ts, the book-tally rule: after normalisation a contiguous run of
 *     whole words of the transcript, at least 5 words, no fuzzy matching), and for an EXPERIENCER_ONLY input also inside the experiencer's spans;
 *   - checks the values of F01 (a cause from the list) and F02 (an age, a range or "not said");
 *   - flags an item `valid = false` (kept, reason in `error`) when anything is wrong. An unverified quote is never counted.
 * Storage (supabase/migrations/20261211_001_retelling_elements.sql, table rt_elements): one 'answer' row per answer and one 'element' row per item.
 */
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { normalize, tokenize, verifyQuote, type NormalizedTranscript } from '../lib/quotes';
import { verifyQuoteInSpans, type Span } from '../s4/logic';
import {
  AGE_PATTERN, CAUSES, ELEMENTS, ELEMENT_CODES, NOT_SAID, RETRY, STATUSES, VALUE_ITEMS, type ElementGroup, type ElementStatus,
} from './checklist';

export { normalize, tokenize };

/** What the model was shown: its own words only (S2 spans), or the whole transcript. */
export const INPUT_KINDS = ['experiencer', 'whole'] as const;
export type InputKind = (typeof INPUT_KINDS)[number];
/** The first line of the user message; the prompt names both. */
export const INPUT_TYPE_LINE: Record<InputKind, string> = { experiencer: 'INPUT TYPE: EXPERIENCER_ONLY', whole: 'INPUT TYPE: WHOLE_TRANSCRIPT' };

export function userMessage(kind: InputKind, text: string): string {
  return `${INPUT_TYPE_LINE[kind]}\n\nTRANSCRIPT:\n\n${text}`;
}

// ---- parsing ----------------------------------------------------------------------------------------------------

export interface ParsedElement {
  /** Place in the checklist (0-based). */
  seq: number;
  code: string;
  group: ElementGroup;
  status: ElementStatus;
  quote: string | null;
  asked: boolean;
  value: string | null;
  quote_verified: boolean;
  quote_norm_offset: number | null;
  valid: boolean;
  error: string | null;
}

export type ElementsParse =
  | { kind: 'failed'; error: string }
  | { kind: 'ok'; elements: ParsedElement[]; faulty: number };

/** Error strings of an answer that is asked again (the others are final). */
export const RETRYABLE_ANSWER_ERROR = /^(?:json_parse_error|schema: |elements_incomplete|elements_faulty)/;
export const isRetryableAnswerError = (e: string | null | undefined): boolean => e !== null && e !== undefined && RETRYABLE_ANSWER_ERROR.test(e);

interface RawItem { code: string; status: ElementStatus; quote: string | null; asked: boolean; value: string | null }

function valueError(code: string, status: ElementStatus, value: string | null): string | null {
  if (code === 'F01') {
    if (value === null || !(CAUSES as readonly string[]).includes(value)) return 'value_invalid';
    if (status === 'not_described' && value !== NOT_SAID) return 'value_not_said_expected';
    if (status === 'described' && value === NOT_SAID) return 'value_missing';
    return null;
  }
  if (code === 'F02') {
    if (value === null || (value !== NOT_SAID && !AGE_PATTERN.test(value))) return 'value_invalid';
    if (status === 'not_described' && value !== NOT_SAID) return 'value_not_said_expected';
    if (status === 'described' && value === NOT_SAID) return 'value_missing';
    return null;
  }
  return null;
}

/** Verifies one quote against the transcript the model saw (spans = the experiencer's spans, or null for the whole transcript). */
export function checkQuote(quote: string | null, nt: NormalizedTranscript, spans: ReadonlyArray<Span> | null): { verified: boolean; offset: number | null; error: string | null } {
  const v = spans === null ? verifyQuote(quote, nt) : verifyQuoteInSpans(quote, nt, spans);
  return v.verified ? { verified: true, offset: v.offset, error: null } : { verified: false, offset: null, error: `quote_${v.reason}` };
}

function checkItem(seq: number, raw: RawItem, nt: NormalizedTranscript, spans: ReadonlyArray<Span> | null): ParsedElement {
  const def = ELEMENTS[seq];
  const isValueItem = (VALUE_ITEMS as readonly string[]).includes(def.code);
  if (raw.status === 'not_described') {
    // "not described" carries no quote and is never "asked"; whatever else the model wrote there is dropped (it changes no count)
    const error = valueError(def.code, raw.status, isValueItem ? raw.value : null);
    return { seq, code: def.code, group: def.group, status: raw.status, quote: null, asked: false, value: isValueItem ? raw.value : null, quote_verified: false, quote_norm_offset: null, valid: error === null, error };
  }
  const q = checkQuote(raw.quote, nt, spans);
  const error = q.error ?? valueError(def.code, raw.status, isValueItem ? raw.value : null);
  return {
    seq, code: def.code, group: def.group, status: raw.status, quote: raw.quote, asked: raw.asked, value: isValueItem ? raw.value : null,
    quote_verified: q.verified, quote_norm_offset: q.offset, valid: error === null, error,
  };
}

export function parseElements(text: string, stopReason: string | null | undefined, nt: NormalizedTranscript, spans: ReadonlyArray<Span> | null, schema: JsonSchema): ElementsParse {
  if (stopReason === 'max_tokens') return { kind: 'failed', error: 'truncated_max_tokens' };
  if (stopReason === 'refusal') return { kind: 'failed', error: 'refusal' };
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'failed', error: 'json_parse_error' }; }
  const errs = validateSchema(schema, doc);
  if (errs.length) return { kind: 'failed', error: `schema: ${errs[0]}` };
  const items = (doc as { elements: RawItem[] }).elements;
  const seen = new Map<string, RawItem[]>();
  for (const it of items) (seen.get(it.code) ?? seen.set(it.code, []).get(it.code)!).push(it);
  const missing = ELEMENT_CODES.filter((c) => !seen.has(c));
  const repeated = [...seen].filter(([, v]) => v.length > 1).map(([c]) => c);
  const unknown = [...seen.keys()].filter((c) => !ELEMENT_CODES.includes(c));
  if (missing.length || repeated.length || unknown.length) {
    const part = (k: string, xs: string[]) => (xs.length ? `${k} ${xs.slice(0, 8).join(',')}${xs.length > 8 ? ',...' : ''}` : '');
    return { kind: 'failed', error: `elements_incomplete: ${[part('missing', missing), part('repeated', repeated), part('unknown', unknown)].filter(Boolean).join('; ')}` };
  }
  const elements = ELEMENT_CODES.map((c, seq) => checkItem(seq, seen.get(c)![0], nt, spans));
  return { kind: 'ok', elements, faulty: elements.filter((e) => !e.valid).length };
}

/** The error of the answer as a whole: a failed parse, or too many faulty items (asked again); null when the answer is accepted. */
export function answerError(p: ElementsParse): string | null {
  if (p.kind === 'failed') return p.error;
  // a faulty F01 / F02 (bad quote or off-list value) is always asked again: the E4 check counts an invalid value as a miss, not as missing
  const valueItemFaulty = p.elements.some((e) => (VALUE_ITEMS as readonly string[]).includes(e.code) && !e.valid);
  return p.faulty >= RETRY.minFaultyElements || valueItemFaulty ? `elements_faulty:${p.faulty}` : null;
}

// ---- rows -------------------------------------------------------------------------------------------------------

export interface ElementRowContext {
  run_id: string;
  snapshot_run_id: string;
  video_id: string;
  attempt: number;
  raw_response_id: number;
  model: string;
  model_version: string | null;
  prompt_hash: string;
  input_kind: InputKind;
}

export type Row = Record<string, unknown>;

/** Every column of rt_elements, so a bulk INSERT never has ragged keys. */
function base(c: ElementRowContext, seq: number, row_kind: 'answer' | 'element'): Row {
  return {
    run_id: c.run_id, snapshot_run_id: c.snapshot_run_id, video_id: c.video_id, attempt: c.attempt, seq, row_kind,
    item_code: null, item_group: null, status: null, quote: null, asked: false, value: null, quote_verified: false, quote_norm_offset: null,
    input_kind: row_kind === 'answer' ? c.input_kind : null,
    model: c.model, model_version: c.model_version, prompt_hash: c.prompt_hash, raw_response_id: c.raw_response_id, valid: true, error: null,
  };
}

/** Rows of one answer: the 'answer' row (seq 0) and, when it parsed, one 'element' row per checklist item (seq = place in the checklist). */
export function elementRows(c: ElementRowContext, parse: ElementsParse): Row[] {
  const err = answerError(parse);
  const answer: Row = { ...base(c, 0, 'answer'), valid: err === null, error: err };
  if (parse.kind === 'failed') return [answer];
  return [answer, ...parse.elements.map((e): Row => ({
    ...base(c, e.seq, 'element'), item_code: e.code, item_group: e.group, status: e.status, quote: e.quote, asked: e.asked, value: e.value,
    quote_verified: e.quote_verified, quote_norm_offset: e.quote_norm_offset, valid: e.valid, error: e.error,
  }))];
}

/** A request that failed without a model answer (error, expired, truncated at the cap, beyond the retry allowance): one 'answer' row. */
export function failureRows(c: ElementRowContext, failure: string): Row[] {
  return [{ ...base(c, 0, 'answer'), valid: false, error: failure }];
}

/** "Not retried" marker of a stored answer (allowance used, or the cap refused the retry): a second 'answer' row, seq 1. */
export function markerRow(c: ElementRowContext, reason: string): Row {
  return { ...base(c, 1, 'answer'), valid: false, error: reason };
}

// ---- reading stored rows ------------------------------------------------------------------------------------------

export interface StoredElementRow {
  video_id: string;
  attempt: number;
  seq: number;
  row_kind: 'answer' | 'element';
  item_code: string | null;
  item_group: string | null;
  status: string | null;
  quote: string | null;
  asked: boolean;
  value: string | null;
  quote_verified: boolean;
  input_kind: string | null;
  valid: boolean;
  error: string | null;
}

export const STORED_COLUMNS = 'id, video_id, attempt, seq, row_kind, item_code, item_group, status, quote, asked, value, quote_verified, input_kind, valid, error, raw_response_id';

export interface FinalElement {
  code: string;
  group: string;
  status: ElementStatus;
  asked: boolean;
  value: string | null;
  /** valid and, for described / unclear, quote verified. */
  valid: boolean;
  quote: string | null;
}

export type FinalAnswer =
  | { ok: true; video_id: string; attempt: number; input_kind: InputKind; faulty: number; elements: Map<string, FinalElement> }
  | { ok: false; video_id: string; reason: string };

/**
 * The answer an analysis uses for one telling: the highest attempt that has element rows (a later attempt that failed outright does not
 * replace an earlier usable one). A telling with none is excluded with the error of its newest answer row.
 */
export function finalAnswer(videoId: string, rows: ReadonlyArray<StoredElementRow>): FinalAnswer {
  const mine = rows.filter((r) => r.video_id === videoId);
  const withElements = [...new Set(mine.filter((r) => r.row_kind === 'element').map((r) => r.attempt))];
  if (withElements.length === 0) {
    const answers = mine.filter((r) => r.row_kind === 'answer').sort((a, b) => b.attempt - a.attempt || a.seq - b.seq);
    return { ok: false, video_id: videoId, reason: answers.length ? (answers[0].error ?? 'no_elements') : 'no_rows' };
  }
  const attempt = Math.max(...withElements);
  const els = mine.filter((r) => r.row_kind === 'element' && r.attempt === attempt);
  const ans = mine.find((r) => r.row_kind === 'answer' && r.attempt === attempt && r.seq === 0);
  const elements = new Map<string, FinalElement>();
  for (const r of els) {
    if (r.item_code === null || r.status === null) continue;
    elements.set(r.item_code, {
      code: r.item_code, group: r.item_group ?? '', status: r.status as ElementStatus, asked: r.asked, value: r.value, quote: r.quote,
      valid: r.valid && (r.status === 'not_described' || r.quote_verified),
    });
  }
  const kind: InputKind = ans?.input_kind === 'experiencer' ? 'experiencer' : 'whole';
  return { ok: true, video_id: videoId, attempt, input_kind: kind, faulty: [...elements.values()].filter((e) => !e.valid).length, elements };
}

/** The statuses `STATUSES` as a set, for readers that validate stored rows. */
export const STATUS_SET: ReadonlySet<string> = new Set(STATUSES);
