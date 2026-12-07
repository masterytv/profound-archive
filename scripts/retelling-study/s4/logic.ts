/**
 * S4 alignment, the pure core (PROTOCOL sections 6d, 7, 8). No database, no API.
 *
 * Input: the two tellings of a pair (A earlier, B later) and the alignable details of each (S3: valid, quote
 * verified, said by the experiencer). The model returns alignments; code then:
 *   - validates the whole answer against prompts/align-v1.schema.json (a bad answer becomes ONE invalid row);
 *   - maps the ids the model used (A1, B3, ...) back to rt_details ids; unknown ids are errors;
 *   - checks the shape rules of rt_alignments (CONSISTENT / SIMILAR / CONTRADICTORY need both details, OMITTED only
 *     A, NEW only B, NOT_COVERED exactly one and covered = false, subtype exactly when SIMILAR, ...);
 *   - verifies each quote against the transcript of ITS telling after normalisation;
 *   - adds an invalid row ('detail_not_aligned') for every listed detail the model left out;
 *   - flags a row `valid = false` (kept, reason in `error`) when anything is wrong.
 */
import { validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { verifyQuote, type NormalizedTranscript } from '../lib/quotes';

export const CHANGE_CODES = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED'] as const;
export type ChangeCode = (typeof CHANGE_CODES)[number];
export const SIMILAR_SUBTYPES = ['MORE_SPECIFIC', 'LESS_SPECIFIC', 'OTHER_SHIFT'] as const;
export type SimilarSubtype = (typeof SIMILAR_SUBTYPES)[number];

export interface AlignDetail {
  /** rt_details.id */
  id: number;
  /** 'A1', 'B3', ... as shown to the model. */
  label: string;
  part: 'NDE' | 'BACKSTORY';
  event: string | null;
  origin: string;
  text: string;
  quote: string;
}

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
  | { kind: 'ok'; rows: ParsedAlignment[] };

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

/** The shape rule of one code, as in rt_alignments_code_shape. Returns an error name or null. */
export function shapeError(code: ChangeCode, hasA: boolean, hasB: boolean): string | null {
  switch (code) {
    case 'CONSISTENT': case 'SIMILAR': case 'CONTRADICTORY': return hasA && hasB ? null : 'needs_both_details';
    case 'OMITTED': return hasA && !hasB ? null : 'omitted_needs_only_a';
    case 'NEW': return !hasA && hasB ? null : 'new_needs_only_b';
    case 'NOT_COVERED': return hasA !== hasB ? null : 'not_covered_needs_exactly_one';
    case 'OTHER': return hasA || hasB ? null : 'needs_a_detail';
  }
}

export function parseAlignment(
  text: string,
  stopReason: string | null | undefined,
  ntA: NormalizedTranscript,
  ntB: NormalizedTranscript,
  listA: ReadonlyArray<AlignDetail>,
  listB: ReadonlyArray<AlignDetail>,
  schema: JsonSchema,
): AlignParse {
  if (stopReason === 'max_tokens') return { kind: 'failed', error: 'truncated_max_tokens' };
  if (stopReason === 'refusal') return { kind: 'failed', error: 'refusal' };
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { kind: 'failed', error: 'json_parse_error' }; }
  const env = validateSchema(envelopeSchema(schema), doc);
  if (env.length) return { kind: 'failed', error: `schema: ${env[0]}` };
  const itemSchema = ((((schema.properties ?? {}) as Record<string, JsonSchema>).alignments?.items) as JsonSchema | undefined) ?? {};
  const mapA = new Map(listA.map((d) => [d.label, d]));
  const mapB = new Map(listB.map((d) => [d.label, d]));
  const used = new Set<string>();
  const rows: ParsedAlignment[] = [];

  for (const raw of (doc as { alignments: unknown[] }).alignments) {
    const row = blank();
    const errs = validateSchema(itemSchema, raw);
    if (errs.length) { rows.push({ ...row, error: `schema: ${errs[0]}` }); continue; }
    const r = raw as { a_id: string | null; b_id: string | null; story_part: string; covered: boolean; change_code: ChangeCode; similar_subtype: SimilarSubtype | null; quote_a: string | null; quote_b: string | null };
    const da = r.a_id === null ? null : mapA.get(r.a_id) ?? null;
    const db = r.b_id === null ? null : mapB.get(r.b_id) ?? null;
    row.detail_id_a = da?.id ?? null;
    row.detail_id_b = db?.id ?? null;
    row.story_part = r.story_part.trim() === '' ? null : r.story_part.trim();
    row.covered = r.covered;
    row.change_code = r.change_code;
    row.similar_subtype = r.similar_subtype;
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
    // quotes, each against the transcript of its own telling
    if (da) {
      row.quote_a = r.quote_a;
      const v = verifyQuote(r.quote_a, ntA);
      row.quote_a_verified = v.verified; row.quote_a_norm_offset = v.verified ? v.offset : null;
      if (error === null && !v.verified) error = `quote_a_${v.reason}`;
    }
    if (db) {
      row.quote_b = r.quote_b;
      const v = verifyQuote(r.quote_b, ntB);
      row.quote_b_verified = v.verified; row.quote_b_norm_offset = v.verified ? v.offset : null;
      if (error === null && !v.verified) error = `quote_b_${v.reason}`;
    }
    row.error = error;
    row.valid = error === null;
    rows.push(row);
  }
  for (const d of listA) if (!used.has(d.label)) rows.push({ ...blank(), detail_id_a: d.id, error: 'detail_not_aligned' });
  for (const d of listB) if (!used.has(d.label)) rows.push({ ...blank(), detail_id_b: d.id, error: 'detail_not_aligned' });
  if (rows.length === 0) return { kind: 'failed', error: 'nothing_to_align' };
  return { kind: 'ok', rows };
}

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

/** Rows for rt_alignments (every column of the INSERT; at least one row per answer). */
export function alignmentRows(c: AlignRowContext, parse: AlignParse): Row[] {
  const base: Row = {
    run_id: c.run_id, snapshot_run_id: c.snapshot_run_id, check_role: 'primary', pair_id: c.pair_id, person_code: c.person_code,
    pair_kind: c.pair_kind, video_id_a: c.video_id_a, video_id_b: c.video_id_b, attempt: c.attempt, model: c.model,
    model_version: c.model_version, prompt_hash: c.prompt_hash, raw_response_id: c.raw_response_id,
  };
  if (parse.kind === 'failed') return [{ ...base, ...blank(), error: parse.error }];
  return parse.rows.map((r) => ({ ...base, ...r }));
}
