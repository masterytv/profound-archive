import { describe, expect, it } from 'vitest';
import { loadStagePrompt } from '../lib/rt-prompts';
import { prepareTranscript } from '../lib/quotes';
import { classifyTelling, parseSegmentation, segmentRows, segmentSpanEnd, type StoredSegment } from '../s2/logic';
import { checkRow } from './rt-checks';

const TEXT =
  'So the accident happened on a rainy night in March and I was taken to the hospital by ambulance. ' +
  'Tell us what happened next. The doctors said my heart stopped on the table. ' +
  'Then I floated above my body and saw them working on me. Was there a tunnel? I went through a tunnel toward a bright light and felt peace. ' +
  'Later I woke up in intensive care and recovered slowly over many months.';
const nt = prepareTranscript(TEXT);
const schema = loadStagePrompt('segment').schema;

const seg = (o: Record<string, unknown> = {}) => ({
  speaker: 'EXPERIENCER', segment_type: 'BACKSTORY', event_id: null,
  start_quote: 'So the accident happened on a rainy night', end_quote: 'taken to the hospital by ambulance', ...o,
});
const answer = (segments: unknown[], o: Record<string, unknown> = {}) => JSON.stringify({ narrated_reading: false, target_person_confident: true, segments, ...o });
const ok = (segments: unknown[], o: Record<string, unknown> = {}) => {
  const p = parseSegmentation(answer(segments, o), 'end_turn', nt, schema);
  if (p.kind !== 'ok') throw new Error(`expected ok, got ${JSON.stringify(p)}`);
  return p;
};
const ctx = { run_id: 'r2', snapshot_run_id: 'r0', video_id: 'v1', attempt: 1, raw_response_id: 7, model: 'm', model_version: 'm-1', prompt_hash: 'a'.repeat(64) };

describe('parseSegmentation', () => {
  it('verifies start and end quotes and records offsets in the normalised transcript', () => {
    const p = ok([seg(), seg({ speaker: 'INTERVIEWER', segment_type: 'NDE', start_quote: 'Tell us what happened next', end_quote: 'Tell us what happened next' }),
      seg({ segment_type: 'NDE', event_id: 'car-accident-1987', start_quote: 'The doctors said my heart stopped on the table', end_quote: 'bright light and felt peace' })]);
    expect(p.segments.map((s) => [s.seq, s.valid, s.error, s.start_quote_verified, s.end_quote_verified])).toEqual([[0, true, null, true, true], [1, true, null, true, true], [2, true, null, true, true]]);
    expect(p.segments[0].start_norm_offset).toBe(0);
    expect(nt.normalized.slice(p.segments[2].start_norm_offset!, segmentSpanEnd('bright light and felt peace', p.segments[2].end_norm_offset!))).toContain('heart stopped on the table');
  });
  it('a quote that is not in the transcript is kept but flagged invalid (never counted)', () => {
    const p = ok([seg({ start_quote: 'So the accident happened on a snowy night' })]);
    expect(p.segments[0]).toMatchObject({ valid: false, error: 'start_quote_not_found', start_quote_verified: false, start_norm_offset: null, end_quote_verified: true });
    expect(ok([seg({ end_quote: 'taken to the clinic by ambulance' })]).segments[0]).toMatchObject({ valid: false, error: 'end_quote_not_found', end_quote_verified: false });
    expect(ok([seg({ end_quote: 'too short' })]).segments[0]).toMatchObject({ valid: false, error: 'end_quote_too_short' });
  });
  it('segments must be in order: a start quote before the previous end is out of order, a real quote is still flagged verified', () => {
    const p = ok([seg({ segment_type: 'NDE', start_quote: 'Then I floated above my body', end_quote: 'bright light and felt peace' }), seg()]);
    expect(p.segments[0].valid).toBe(true);
    expect(p.segments[1]).toMatchObject({ valid: false, error: 'start_quote_out_of_order', start_quote_verified: true });
  });
  it('an end quote before the start quote is flagged', () => {
    const p = ok([seg({ start_quote: 'Then I floated above my body', end_quote: 'taken to the hospital by ambulance' })]);
    expect(p.segments[0]).toMatchObject({ valid: false, error: 'end_quote_before_start' });
  });
  it('event_id must be a short lowercase label', () => {
    expect(ok([seg({ event_id: 'Car Accident' })]).segments[0]).toMatchObject({ valid: false, error: 'bad_event_id' });
    expect(ok([seg({ event_id: 'car-accident-1987' })]).segments[0].valid).toBe(true);
  });
  it('narrated_reading short-circuits: no segments are stored', () => {
    expect(parseSegmentation(answer([seg()], { narrated_reading: true }), 'end_turn', nt, schema)).toEqual({ kind: 'narrated' });
  });
  it('whole-answer failures: truncation, refusal, bad JSON, schema violations, no segments', () => {
    expect(parseSegmentation('{}', 'max_tokens', nt, schema)).toEqual({ kind: 'failed', error: 'truncated_max_tokens' });
    expect(parseSegmentation('{}', 'refusal', nt, schema)).toEqual({ kind: 'failed', error: 'refusal' });
    expect(parseSegmentation('not json', 'end_turn', nt, schema)).toEqual({ kind: 'failed', error: 'json_parse_error' });
    expect(parseSegmentation('{"segments":[]}', 'end_turn', nt, schema)).toMatchObject({ kind: 'failed', error: expect.stringMatching(/^schema: /) });
    expect(parseSegmentation(answer([seg({ speaker: 'HOST' })]), 'end_turn', nt, schema)).toMatchObject({ kind: 'failed', error: expect.stringMatching(/^schema: /) });
    expect(parseSegmentation(answer([seg({ extra: 1 })]), 'end_turn', nt, schema)).toMatchObject({ kind: 'failed', error: expect.stringMatching(/unexpected property/) });
    expect(parseSegmentation(answer([]), 'end_turn', nt, schema)).toEqual({ kind: 'failed', error: 'no_segments' });
  });
});

describe('segmentRows: every row satisfies the rt_segments constraints', () => {
  const tables = {
    rt_prompts: [{ sha256: 'a'.repeat(64) }],
    rt_raw_responses: [{ id: 7 }],
    rt_snapshot: [{ run_id: 'r0', video_id: 'v1' }],
  };
  const check = (rows: Array<Record<string, unknown>>) => rows.map((r) => checkRow('rt_segments', r, tables));
  it('a good answer', () => {
    const rows = segmentRows(ctx, ok([seg(), seg({ segment_type: 'NDE', start_quote: 'The doctors said my heart stopped on the table', end_quote: 'bright light and felt peace' })]));
    expect(rows).toHaveLength(2);
    expect(check(rows)).toEqual([null, null]);
    expect(rows[0]).toMatchObject({ target_person_confident: true, quote_verified: true, valid: true, error: null, prompt_hash: 'a'.repeat(64), raw_response_id: 7 });
  });
  it('invalid segments (unverified, out of order) and the sentinel rows also fit', () => {
    const bad = segmentRows(ctx, ok([seg({ start_quote: 'So the accident happened on a snowy night' }), seg({ end_quote: 'taken to the clinic by ambulance' })]));
    expect(check(bad)).toEqual([null, null]);
    expect(bad.map((r) => [r.valid, r.quote_verified])).toEqual([[false, false], [false, false]]);
    const narrated = segmentRows(ctx, { kind: 'narrated' });
    expect(narrated).toHaveLength(1);
    expect(narrated[0]).toMatchObject({ seq: 0, valid: false, error: 'narrated_reading', speaker: null, target_person_confident: null });
    expect(check(narrated)).toEqual([null]);
    const failed = segmentRows(ctx, { kind: 'failed', error: 'json_parse_error' });
    expect(check(failed)).toEqual([null]);
  });
  it('the mirror itself rejects a valid row without a speaker or with an inconsistent quote flag', () => {
    const good = segmentRows(ctx, ok([seg()]))[0];
    expect(checkRow('rt_segments', { ...good, speaker: null }, tables)).toBe('rt_segments_valid_complete');
    expect(checkRow('rt_segments', { ...good, quote_verified: false }, tables)).toBe('rt_segments_quote_flag');
    expect(checkRow('rt_segments', { ...good, start_norm_offset: null }, tables)).toBe('rt_segments_verified_has_offset');
    expect(checkRow('rt_segments', { ...good, segment_type: 'MIDDLE' }, tables)).toBe('segment_type');
  });
});

const stored = (o: Partial<StoredSegment>): StoredSegment => ({
  video_id: 'v1', attempt: 1, seq: 0, id: 1, speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: null, start_quote: 'a', end_quote: 'b',
  start_norm_offset: 0, end_norm_offset: 5, target_person_confident: true, valid: true, error: null, ...o,
});

describe('classifyTelling: who leaves the study after S2', () => {
  it('narrated reading, failed segmentation, target not found, no NDE segment, or stays', () => {
    expect(classifyTelling([stored({ valid: false, error: 'narrated_reading', speaker: null, segment_type: null, target_person_confident: null })])).toBe('narrated_reading');
    expect(classifyTelling([stored({ valid: false, error: 'json_parse_error', speaker: null, segment_type: null, target_person_confident: null })])).toBe('segmentation_failed');
    expect(classifyTelling([])).toBe('segmentation_failed');
    expect(classifyTelling([stored({ target_person_confident: false }), stored({ seq: 1, id: 2, target_person_confident: false })])).toBe('target_not_confident');
    expect(classifyTelling([stored({ segment_type: 'BACKSTORY' }), stored({ seq: 1, id: 2, speaker: 'INTERVIEWER' })])).toBe('no_nde_segment');
    // an experiencer NDE segment WAS marked but its quotes failed verification: its own reason, not 'no_nde_segment'
    expect(classifyTelling([stored({ valid: false, error: 'start_quote_not_found' })])).toBe('nde_quote_unverified');
    expect(classifyTelling([stored({ segment_type: 'BACKSTORY' }), stored({ seq: 1, id: 2, valid: false, error: 'end_quote_not_found' })])).toBe('nde_quote_unverified');
    // invalid for another reason, or not an experiencer NDE segment: nothing usable came back
    expect(classifyTelling([stored({ valid: false, error: 'bad_event_id' })])).toBe('segmentation_failed');
    // requests that were not retried have their own steps (never segmentation_failed); only the final attempt counts
    const gone = { valid: false, speaker: null, segment_type: null, target_person_confident: null };
    expect(classifyTelling([stored({ ...gone, error: 'retry_allowance_exhausted' })])).toBe('not_retried_allowance');
    expect(classifyTelling([stored({ ...gone, error: 'retry_refused_by_cap' })])).toBe('not_retried_cap');
    expect(classifyTelling([stored({ ...gone, error: 'unbilled_attempts_exhausted' })])).toBe('no_api_answer');          // nothing was billed: own step, not a segmentation failure
    expect(classifyTelling([stored({ ...gone, error: 'retry_allowance_exhausted', attempt: 1 }), stored({ id: 2, attempt: 2 })])).toBeNull();
    expect(classifyTelling([stored({ segment_type: 'BACKSTORY', valid: false, error: 'start_quote_not_found' })])).toBe('segmentation_failed');
    // a valid NDE segment next to a failed one keeps the telling
    expect(classifyTelling([stored({}), stored({ seq: 1, id: 2, valid: false, error: 'start_quote_not_found' })])).toBeNull();
    expect(classifyTelling([stored({}), stored({ seq: 1, id: 2, valid: false, error: 'x' })])).toBeNull();
  });
  it('uses only the highest attempt', () => {
    expect(classifyTelling([stored({ attempt: 1, valid: false, error: 'narrated_reading', speaker: null, segment_type: null }), stored({ attempt: 2 })])).toBeNull();
  });
});
