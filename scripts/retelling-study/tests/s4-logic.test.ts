import { describe, expect, it } from 'vitest';
import { loadStagePrompt } from '../lib/rt-prompts';
import { prepareTranscript } from '../lib/quotes';
import { alignmentRows, labelDetails, parseAlignment, shapeError, type AlignDetail } from '../s4/logic';
import { checkRow } from './rt-checks';

const TA = 'I was driving home on the highway in the rain when the truck hit me and I saw a bright light above the road.';
const TB = 'The truck hit me on the highway and then I rose out of my body and a tall being of light spoke to me kindly.';
const ntA = prepareTranscript(TA), ntB = prepareTranscript(TB);
const schema = loadStagePrompt('align').schema;

const mk = (side: 'A' | 'B', xs: Array<[number, string]>): AlignDetail[] =>
  labelDetails(side, xs.map(([id, quote]) => ({ id, part: 'NDE' as const, event: null, origin: 'VOLUNTEERED', text: `d${id}`, quote })));
const A = mk('A', [[11, 'driving home on the highway in the rain'], [12, 'I saw a bright light above the road']]);
const B = mk('B', [[21, 'the truck hit me on the highway'], [22, 'a tall being of light spoke to me kindly']]);

const al = (o: Record<string, unknown> = {}) => ({
  a_id: 'A1', b_id: 'B1', story_part: 'the crash', covered: true, change_code: 'CONSISTENT', similar_subtype: null,
  quote_a: 'driving home on the highway in the rain', quote_b: 'the truck hit me on the highway', ...o,
});
const parse = (alignments: unknown[]) => parseAlignment(JSON.stringify({ alignments }), 'end_turn', ntA, ntB, A, B, schema);
const rowsOf = (alignments: unknown[]) => {
  const p = parse(alignments);
  if (p.kind !== 'ok') throw new Error(JSON.stringify(p));
  return p.rows;
};

describe('labelDetails', () => {
  it('labels in database-id order, per side', () => {
    const l = labelDetails('B', [{ id: 9, part: 'NDE', event: null, origin: 'VOLUNTEERED', text: 'x', quote: 'q' }, { id: 3, part: 'NDE', event: null, origin: 'VOLUNTEERED', text: 'y', quote: 'q' }]);
    expect(l.map((d) => [d.label, d.id])).toEqual([['B1', 3], ['B2', 9]]);
  });
});

describe('shapeError mirrors rt_alignments_code_shape', () => {
  it.each([
    ['CONSISTENT', true, true, null], ['CONSISTENT', true, false, 'needs_both_details'],
    ['SIMILAR', true, true, null], ['CONTRADICTORY', false, true, 'needs_both_details'],
    ['OMITTED', true, false, null], ['OMITTED', true, true, 'omitted_needs_only_a'],
    ['NEW', false, true, null], ['NEW', true, true, 'new_needs_only_b'],
    ['NOT_COVERED', true, false, null], ['NOT_COVERED', false, true, null], ['NOT_COVERED', true, true, 'not_covered_needs_exactly_one'], ['NOT_COVERED', false, false, 'not_covered_needs_exactly_one'],
    ['OTHER', true, false, null], ['OTHER', false, false, 'needs_a_detail'],
  ] as const)('%s a=%s b=%s -> %s', (code, a, b, want) => expect(shapeError(code, a, b)).toBe(want));
});

describe('parseAlignment', () => {
  it('a consistent pair with both quotes verified, each in its own telling', () => {
    const rows = rowsOf([al(), al({ a_id: 'A2', b_id: null, change_code: 'OMITTED', story_part: 'light', quote_a: 'I saw a bright light above the road', quote_b: null }), al({ a_id: null, b_id: 'B2', change_code: 'NEW', story_part: 'being', quote_a: null, quote_b: 'a tall being of light spoke to me kindly' })]);
    expect(rows.map((r) => [r.detail_id_a, r.detail_id_b, r.change_code, r.valid, r.error])).toEqual([[11, 21, 'CONSISTENT', true, null], [12, null, 'OMITTED', true, null], [null, 22, 'NEW', true, null]]);
    expect(rows[0]).toMatchObject({ quote_a_verified: true, quote_b_verified: true });
  });
  it('a quote that is in the OTHER telling is not verified against this one', () => {
    const rows = rowsOf([al({ quote_a: 'the truck hit me on the highway', quote_b: 'driving home on the highway in the rain' })]);
    expect(rows[0]).toMatchObject({ valid: false, quote_a_verified: false, quote_b_verified: false, error: 'quote_a_not_found' });
  });
  it('unverified quotes are kept but flagged invalid', () => {
    expect(rowsOf([al({ quote_b: 'the truck did not hit me at all' })])[0]).toMatchObject({ valid: false, error: 'quote_b_not_found', quote_a_verified: true, quote_b_verified: false, quote_b_norm_offset: null });
    expect(rowsOf([al({ quote_a: 'the highway' })])[0].error).toBe('quote_a_too_short');
  });
  it('unknown ids, reused details, shape, flag and subtype errors', () => {
    expect(rowsOf([al({ a_id: 'A9' })])[0].error).toBe('unknown_a_id');
    expect(rowsOf([al({ b_id: 'A1' })])[0].error).toBe('unknown_b_id');
    expect(rowsOf([al(), al({ b_id: 'B2', quote_b: 'a tall being of light spoke to me kindly' })])[1].error).toBe('detail_used_twice');
    expect(rowsOf([al({ b_id: null, quote_b: null })])[0].error).toBe('needs_both_details');
    expect(rowsOf([al({ change_code: 'NOT_COVERED', b_id: null, quote_b: null })])[0].error).toBe('covered_flag_mismatch');
    expect(rowsOf([al({ change_code: 'NOT_COVERED', covered: false, b_id: null, quote_b: null })])[0].valid).toBe(true);
    expect(rowsOf([al({ change_code: 'SIMILAR', similar_subtype: null })])[0].error).toBe('subtype_mismatch');
    expect(rowsOf([al({ similar_subtype: 'MORE_SPECIFIC' })])[0].error).toBe('subtype_mismatch');
    expect(rowsOf([al({ change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' })])[0].valid).toBe(true);
    expect(rowsOf([al({ story_part: '  ' })])[0].error).toBe('empty_story_part');
  });
  it('every listed detail the model left out becomes an invalid row (nothing silently dropped)', () => {
    const rows = rowsOf([al()]);
    expect(rows).toHaveLength(3);
    expect(rows.slice(1).map((r) => [r.detail_id_a, r.detail_id_b, r.valid, r.error])).toEqual([[12, null, false, 'detail_not_aligned'], [null, 22, false, 'detail_not_aligned']]);
  });
  it('whole-answer failures', () => {
    expect(parseAlignment('{}', 'max_tokens', ntA, ntB, A, B, schema)).toEqual({ kind: 'failed', error: 'truncated_max_tokens' });
    expect(parseAlignment('{}', 'refusal', ntA, ntB, A, B, schema)).toEqual({ kind: 'failed', error: 'refusal' });
    expect(parseAlignment('x', 'end_turn', ntA, ntB, A, B, schema)).toEqual({ kind: 'failed', error: 'json_parse_error' });
    expect(parseAlignment('{"nope":1}', 'end_turn', ntA, ntB, A, B, schema)).toMatchObject({ kind: 'failed', error: expect.stringMatching(/^schema: /) });
    expect(parseAlignment('{"alignments":[]}', 'end_turn', ntA, ntB, [], [], schema)).toEqual({ kind: 'failed', error: 'nothing_to_align' });
  });
  it('one malformed alignment is one invalid row, the rest stand', () => {
    const rows = rowsOf([al(), { a_id: 'A2' }]);
    expect(rows[0].valid).toBe(true);
    expect(rows[1].error).toMatch(/^schema: /);
  });
});

describe('alignmentRows: rt_alignments constraints', () => {
  const ctx = { run_id: 'r4', snapshot_run_id: 'r0', pair_id: 'P0001-1-2', person_code: 'P0001', pair_kind: 'consecutive' as const, video_id_a: 'va', video_id_b: 'vb', attempt: 1, raw_response_id: 5, model: 'm', model_version: 'm-1', prompt_hash: 'c'.repeat(64) };
  const tables = {
    rt_prompts: [{ sha256: 'c'.repeat(64) }], rt_snapshot: [{ run_id: 'r0', video_id: 'va' }, { run_id: 'r0', video_id: 'vb' }],
    rt_details: [{ id: 11, video_id: 'va' }, { id: 12, video_id: 'va' }, { id: 21, video_id: 'vb' }, { id: 22, video_id: 'vb' }],
  };
  it('valid, invalid, left-out and failure rows all fit; the key set is uniform', () => {
    const rows = alignmentRows(ctx, { kind: 'ok', rows: rowsOf([al(), al({ a_id: 'A2', b_id: 'B2', quote_b: 'nothing like it in this telling at all' })]) });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => checkRow('rt_alignments', r, tables))).toEqual([null, null]);
    const failed = alignmentRows(ctx, { kind: 'failed', error: 'json_parse_error' });
    expect(failed.map((r) => checkRow('rt_alignments', r, tables))).toEqual([null]);
    expect(Object.keys(failed[0]).sort()).toEqual(Object.keys(rows[0]).sort());
    expect(rows[0]).toMatchObject({ check_role: 'primary', pair_kind: 'consecutive', video_id_a: 'va', video_id_b: 'vb' });
  });
  it('the mirror rejects a SIMILAR row without a subtype and a NOT_COVERED row with covered = true', () => {
    const good = alignmentRows(ctx, { kind: 'ok', rows: rowsOf([al()]) })[0];
    expect(checkRow('rt_alignments', { ...good, change_code: 'SIMILAR' }, tables)).toBe('rt_alignments_subtype');
    expect(checkRow('rt_alignments', { ...good, change_code: 'NOT_COVERED', detail_id_b: null }, tables)).toBe('rt_alignments_not_covered_flag');
  });
});
