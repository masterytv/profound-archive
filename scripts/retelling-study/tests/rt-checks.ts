/**
 * A TypeScript mirror of the CHECK / FOREIGN KEY constraints of supabase/migrations/20261207_001_retelling_study.sql for
 * the tables the paid stages write (rt_prompts, rt_raw_responses, rt_segments, rt_details, rt_alignments). Used as the
 * `validate` hook of the in-memory fake database so a row of the wrong shape fails a test the way it would fail in
 * Postgres. (The real constraints were also run against a throwaway local Postgres cluster; see the README.)
 * Returns the name of the first violated constraint, or null.
 */
import type { Row } from './fakes';

const isNull = (v: unknown) => v === null || v === undefined;
const nonBlank = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
const oneOf = (v: unknown, xs: readonly string[]) => isNull(v) || xs.includes(String(v));

export function checkRow(table: string, r: Row, tables: Record<string, Row[]>): string | null {
  const rows = (t: string) => tables[t] ?? [];
  switch (table) {
    case 'rt_prompts':
      if (!/^[0-9a-f]{64}$/.test(String(r.sha256))) return 'rt_prompts sha256 pattern';
      if (!/^v[0-9]+$/.test(String(r.version))) return 'rt_prompts version pattern';
      if (isNull(r.name) || isNull(r.template)) return 'rt_prompts not null';
      if (rows(table).some((x) => x.name === r.name && x.version === r.version)) return 'rt_prompts_name_version_key';
      return null;
    case 'rt_raw_responses':
      if (!oneOf(r.result_type, ['succeeded', 'errored', 'canceled', 'expired']) || isNull(r.result_type)) return 'rt_raw_responses result_type';
      if (isNull(r.response)) return 'rt_raw_responses response not null';
      if (!(Number(r.attempt ?? 1) >= 1)) return 'rt_raw_responses attempt';
      if (!rows('rt_runs').some((x) => x.id === r.run_id)) return 'rt_raw_responses run fk';
      return null;
    case 'rt_segments': {
      if (!oneOf(r.speaker, ['EXPERIENCER', 'INTERVIEWER', 'OTHER'])) return 'speaker';
      if (!oneOf(r.segment_type, ['NDE', 'BACKSTORY', 'AFTER', 'OTHER'])) return 'segment_type';
      if (isNull(r.model) || isNull(r.prompt_hash)) return 'rt_segments not null';
      const valid = r.valid ?? true;
      if (valid && !(!isNull(r.speaker) && !isNull(r.segment_type) && nonBlank(r.start_quote) && nonBlank(r.end_quote))) return 'rt_segments_valid_complete';
      if (r.quote_verified !== (r.start_quote_verified === true && r.end_quote_verified === true)) return 'rt_segments_quote_flag';
      if ((r.start_quote_verified && isNull(r.start_norm_offset)) || (r.end_quote_verified && isNull(r.end_norm_offset))) return 'rt_segments_verified_has_offset';
      if (!rows('rt_prompts').some((x) => x.sha256 === r.prompt_hash)) return 'rt_segments prompt fk';
      if (!isNull(r.raw_response_id) && !rows('rt_raw_responses').some((x) => x.id === r.raw_response_id)) return 'rt_segments raw fk';
      if (!rows('rt_snapshot').some((x) => x.run_id === r.snapshot_run_id && x.video_id === r.video_id)) return 'rt_segments_snapshot_fk';
      return null;
    }
    case 'rt_details': {
      if (!oneOf(r.row_kind, ['detail', 'telling_code']) || isNull(r.row_kind)) return 'row_kind';
      if (!oneOf(r.segment_type, ['NDE', 'BACKSTORY'])) return 'rt_details segment_type';
      if (!oneOf(r.origin, ['VOLUNTEERED', 'SPECIFIC_Q', 'INTERVIEWER', 'UNCLEAR'])) return 'origin';
      if (!oneOf(r.telling_code, ['MEANING', 'CERTAINTY', 'TEMPLATE_TERM', 'SET_PIECE'])) return 'telling_code';
      const valid = r.valid ?? true;
      const shape =
        (r.row_kind === 'detail' && isNull(r.telling_code) && (!valid || (!isNull(r.segment_id) && !isNull(r.segment_type) && !isNull(r.origin) && !isNull(r.detail_text)))) ||
        (r.row_kind === 'telling_code' && isNull(r.segment_type) && isNull(r.origin) && (!valid || !isNull(r.telling_code)));
      if (!shape) return 'rt_details_kind_shape';
      if (valid && !nonBlank(r.quote)) return 'rt_details_valid_has_quote';
      if (valid && r.telling_code === 'TEMPLATE_TERM' && isNull(r.term)) return 'rt_details_term_needed';
      if (r.quote_verified && isNull(r.quote_norm_offset)) return 'rt_details_verified_has_offset';
      if (r.telling_code !== 'SET_PIECE' && (isNull(r.model) || isNull(r.prompt_hash))) return 'rt_details_model_needed';
      if (!isNull(r.prompt_hash) && !rows('rt_prompts').some((x) => x.sha256 === r.prompt_hash)) return 'rt_details prompt fk';
      if (!isNull(r.raw_response_id) && !rows('rt_raw_responses').some((x) => x.id === r.raw_response_id)) return 'rt_details raw fk';
      if (!rows('rt_snapshot').some((x) => x.run_id === r.snapshot_run_id && x.video_id === r.video_id)) return 'rt_details_snapshot_fk';
      if (!isNull(r.segment_id) && !rows('rt_segments').some((x) => x.id === r.segment_id && x.video_id === r.video_id)) return 'rt_details_segment_fk';
      return null;
    }
    case 'rt_alignments': {
      if (!oneOf(r.check_role, ['primary', 'recall_check'])) return 'check_role';
      if (!oneOf(r.pair_kind, ['consecutive', 'first_last']) || isNull(r.pair_kind)) return 'pair_kind';
      if (!/^P[0-9]{4,}$/.test(String(r.person_code))) return 'person_code';
      if (!oneOf(r.change_code, ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED'])) return 'change_code';
      if (!oneOf(r.similar_subtype, ['MORE_SPECIFIC', 'LESS_SPECIFIC', 'OTHER_SHIFT'])) return 'similar_subtype';
      if (r.video_id_a === r.video_id_b) return 'rt_alignments_distinct_videos';
      const valid = r.valid ?? true;
      const a = !isNull(r.detail_id_a), b = !isNull(r.detail_id_b);
      if (valid && !(!isNull(r.change_code) && !isNull(r.story_part) && !isNull(r.covered) && (a || b))) return 'rt_alignments_valid_complete';
      if (valid && (r.change_code === 'NOT_COVERED') !== (r.covered === false)) return 'rt_alignments_not_covered_flag';
      if (valid && (!isNull(r.similar_subtype)) !== (r.change_code === 'SIMILAR')) return 'rt_alignments_subtype';
      if (valid) {
        const ok =
          ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY'].includes(String(r.change_code)) ? a && b :
          r.change_code === 'OMITTED' ? a && !b :
          r.change_code === 'NEW' ? !a && b :
          r.change_code === 'NOT_COVERED' ? a !== b : true;
        if (!ok) return 'rt_alignments_code_shape';
        if ((a && isNull(r.quote_a)) || (b && isNull(r.quote_b))) return 'rt_alignments_quotes_present';
      }
      if ((r.quote_a_verified && isNull(r.quote_a_norm_offset)) || (r.quote_b_verified && isNull(r.quote_b_norm_offset))) return 'rt_alignments_verified_has_offset';
      if (isNull(r.model) || isNull(r.prompt_hash)) return 'rt_alignments not null';
      if (!rows('rt_prompts').some((x) => x.sha256 === r.prompt_hash)) return 'rt_alignments prompt fk';
      for (const [vid, did] of [['video_id_a', 'detail_id_a'], ['video_id_b', 'detail_id_b']] as const) {
        if (!rows('rt_snapshot').some((x) => x.run_id === r.snapshot_run_id && x.video_id === r[vid])) return `rt_alignments ${vid} snapshot fk`;
        if (!isNull(r[did]) && !rows('rt_details').some((x) => x.id === r[did] && x.video_id === r[vid])) return `rt_alignments ${did} fk`;
      }
      return null;
    }
    case 'rt_elements':
      return checkElementsRow(r, tables);
    default:
      return null;
  }
}

/** Mirror of the CHECK / FOREIGN KEY constraints of supabase/migrations/20261211_001_retelling_elements.sql (rt_elements; written, not applied). Returns the name of the first violated one, or null. */
export function checkElementsRow(r: Row, tables: Record<string, Row[]>): string | null {
  const rows = (t: string) => tables[t] ?? [];
  if (!(Number(r.attempt ?? 1) >= 1) || !(Number(r.seq) >= 0)) return 'rt_elements attempt / seq';
  if (!['answer', 'element'].includes(String(r.row_kind))) return 'row_kind';
  if (!isNull(r.item_code) && !/^[A-Z][0-9]{2}$/.test(String(r.item_code))) return 'item_code';
  if (!oneOf(r.item_group, ['greyson', 'other', 'distressing', 'frame'])) return 'item_group';
  if (!oneOf(r.status, ['described', 'not_described', 'unclear'])) return 'status';
  if (!oneOf(r.input_kind, ['experiencer', 'whole'])) return 'input_kind';
  const valid = r.valid ?? true;
  const shape =
    (r.row_kind === 'answer' && isNull(r.item_code) && isNull(r.item_group) && isNull(r.status) && isNull(r.quote) && isNull(r.value)) ||
    (r.row_kind === 'element' && !isNull(r.item_code) && !isNull(r.item_group) && !isNull(r.status) && isNull(r.input_kind));
  if (!shape) return 'rt_elements_kind_shape';
  if (!valid && isNull(r.error)) return 'rt_elements_invalid_says_why';
  if (valid && r.row_kind === 'element' && r.status !== 'not_described' && !(nonBlank(r.quote) && r.quote_verified === true)) return 'rt_elements_valid_has_quote';
  if (r.status === 'not_described' && (!isNull(r.quote) || r.asked === true)) return 'rt_elements_not_described_plain';
  if (r.quote_verified && isNull(r.quote_norm_offset)) return 'rt_elements_verified_has_offset';
  if (isNull(r.model) || isNull(r.prompt_hash)) return 'rt_elements not null';
  if (isNull(r.asked)) return 'rt_elements asked not null';
  if (!rows('rt_runs').some((x) => x.id === r.run_id)) return 'rt_elements run fk';
  if (!rows('rt_prompts').some((x) => x.sha256 === r.prompt_hash)) return 'rt_elements prompt fk';
  if (!isNull(r.raw_response_id) && !rows('rt_raw_responses').some((x) => x.id === r.raw_response_id)) return 'rt_elements raw fk';
  if (!rows('rt_snapshot').some((x) => x.run_id === r.snapshot_run_id && x.video_id === r.video_id)) return 'rt_elements_snapshot_fk';
  return null;
}



