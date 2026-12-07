import { describe, expect, it } from 'vitest';
import { loadStagePrompt } from '../lib/rt-prompts';
import { prepareTranscript } from '../lib/quotes';
import { SET_PIECE_MIN_WORDS } from '../lib/config';
import { detailRows, isAlignable, parseExtraction, setPieceDetailRows, setPieceRows, SET_PIECE_SEQ_BASE, type SegInfo } from '../s3/logic';
import { checkRow } from './rt-checks';

const TEXT =
  'Tell us what happened that night. ' +                                                                             // interviewer
  'The doctors said my heart stopped on the table and I floated above my body and saw them working on me. ' +         // experiencer NDE
  'Was there a tunnel? ' +                                                                                           // interviewer
  'I went through a tunnel toward a bright light and felt a peace I cannot describe. ' +                              // experiencer NDE
  'Before that I was a carpenter and I lived in a small town in Ohio with my wife.';                                 // experiencer backstory
const nt = prepareTranscript(TEXT);
const schema = loadStagePrompt('extract').schema;

function span(start: string, end: string): { start: number; endExcl: number } {
  const s = nt.normalized.indexOf(start.toLowerCase().replace(/[?.,]/g, ''));
  const e = nt.normalized.indexOf(end.toLowerCase().replace(/[?.,]/g, ''));
  if (s < 0 || e < 0) throw new Error('fixture span');
  return { start: s, endExcl: e + end.toLowerCase().replace(/[?.,]/g, '').length };
}
const segs: SegInfo[] = [
  { id: 101, seq: 0, speaker: 'INTERVIEWER', segment_type: 'NDE', event_id: null, ...span('Tell us what happened', 'that night'), start_quote: 'Tell us what happened that night' },
  { id: 102, seq: 1, speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: 'ohio-1', ...span('The doctors said', 'working on me'), start_quote: 'The doctors said' },
  { id: 103, seq: 2, speaker: 'INTERVIEWER', segment_type: 'NDE', event_id: null, ...span('Was there a tunnel', 'tunnel'), start_quote: 'Was there a tunnel' },
  { id: 104, seq: 3, speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: 'ohio-1', ...span('I went through a tunnel', 'I cannot describe'), start_quote: 'I went through' },
  { id: 105, seq: 4, speaker: 'EXPERIENCER', segment_type: 'AFTER', event_id: null, ...span('Before that I was a carpenter', 'wife'), start_quote: 'Before that I was' },
];
const det = (o: Record<string, unknown> = {}) => ({
  segment_seq: 1, origin: 'VOLUNTEERED', detail_text: 'floated above the body', quote: 'I floated above my body and saw them working on me', ...o,
});
const code = (o: Record<string, unknown> = {}) => ({ code: 'MEANING', term: null, text: 'it was peace', quote: 'felt a peace I cannot describe', ...o });
const run = (details: unknown[], codes: unknown[] = []) => {
  const p = parseExtraction(JSON.stringify({ details, telling_codes: codes }), 'end_turn', nt, segs, schema);
  if (p.kind !== 'ok') throw new Error(JSON.stringify(p));
  return p;
};

describe('parseExtraction: details', () => {
  it('a good detail is valid, linked to its segment, and carries the segment type and offset', () => {
    const p = run([det()]);
    expect(p.details[0]).toMatchObject({ valid: true, error: null, segment_id: 102, segment_type: 'NDE', origin: 'VOLUNTEERED', quote_verified: true });
    expect(p.details[0].quote_norm_offset).toBeGreaterThanOrEqual(segs[1].start);
  });
  it('a quote that is not in the transcript is kept, flagged invalid and unverified', () => {
    const p = run([det({ quote: 'I floated above the ceiling and saw them working on me' })]);
    expect(p.details[0]).toMatchObject({ valid: false, quote_verified: false, quote_norm_offset: null, error: 'quote_not_found' });
    expect(run([det({ quote: 'I floated above' })]).details[0].error).toBe('quote_too_short');
  });
  it('a real quote that lies outside the named segment is flagged (it is not that segment\'s)', () => {
    const p = run([det({ quote: 'I went through a tunnel toward a bright light' })]);
    expect(p.details[0]).toMatchObject({ valid: false, error: 'quote_outside_segment', quote_verified: true });
  });
  it('unknown segment, AFTER segment (not stored as a detail), and origin / speaker mismatches', () => {
    expect(run([det({ segment_seq: 9 })]).details[0]).toMatchObject({ valid: false, error: 'unknown_segment', segment_id: null });
    expect(run([det({ segment_seq: 4, quote: 'I was a carpenter and I lived in a small town' })]).details[0]).toMatchObject({ valid: false, error: 'segment_type_not_compared', segment_type: null, segment_id: 105 });
    expect(run([det({ origin: 'INTERVIEWER' })]).details[0].error).toBe('origin_speaker_mismatch');
    expect(run([det({ segment_seq: 2, origin: 'VOLUNTEERED', quote: 'Was there a tunnel' })]).details[0].error).toBe('origin_speaker_mismatch');
    expect(run([det({ segment_seq: 2, origin: 'INTERVIEWER', quote: 'was there a tunnel' })]).details[0].error).not.toBe('origin_speaker_mismatch');
    expect(run([det({ origin: 'UNCLEAR' })]).details[0].valid).toBe(true);
    expect(run([det({ detail_text: '   ' })]).details[0].error).toBe('empty_detail_text');
  });
});

describe('parseExtraction: telling codes', () => {
  it('MEANING / CERTAINTY / TEMPLATE_TERM, located in an experiencer segment', () => {
    const p = run([], [code(), code({ code: 'TEMPLATE_TERM', term: 'tunnel', text: 'uses "tunnel"', quote: 'I went through a tunnel toward a bright light' })]);
    expect(p.codes.map((c) => [c.code, c.term, c.valid, c.segment_id])).toEqual([['MEANING', null, true, 104], ['TEMPLATE_TERM', 'tunnel', true, 104]]);
  });
  it('TEMPLATE_TERM without a term, term on another code, unverified quote, quote in an interviewer segment', () => {
    expect(run([], [code({ code: 'TEMPLATE_TERM', term: null })]).codes[0].error).toBe('term_missing');
    expect(run([], [code({ term: 'tunnel' })]).codes[0]).toMatchObject({ term: null, valid: true });
    expect(run([], [code({ quote: 'felt a calm I cannot describe at all' })]).codes[0]).toMatchObject({ valid: false, error: 'quote_not_found' });
    expect(run([], [code({ quote: 'Tell us what happened that night' })]).codes[0].error).toBe('quote_not_in_experiencer_segment');
  });
});

describe('parseExtraction: whole-answer failures', () => {
  it('truncation, refusal, bad JSON and schema violations become one failure', () => {
    expect(parseExtraction('{}', 'max_tokens', nt, segs, schema)).toEqual({ kind: 'failed', error: 'truncated_max_tokens' });
    expect(parseExtraction('{}', 'refusal', nt, segs, schema)).toEqual({ kind: 'failed', error: 'refusal' });
    expect(parseExtraction('[', 'end_turn', nt, segs, schema)).toEqual({ kind: 'failed', error: 'json_parse_error' });
    expect(parseExtraction('{"details":[]}', 'end_turn', nt, segs, schema)).toMatchObject({ kind: 'failed', error: expect.stringMatching(/^schema: / ) });
  });
  it('one malformed item invalidates only that item', () => {
    const p = parseExtraction(JSON.stringify({ details: [det(), { segment_seq: 1, origin: 'MAYBE', detail_text: 'x', quote: 'y' }], telling_codes: [] }), 'end_turn', nt, segs, schema);
    if (p.kind !== 'ok') throw new Error('expected ok');
    expect(p.details.map((d) => d.valid)).toEqual([true, false]);
    expect(p.details[1].error).toMatch(/^schema: /);
  });
});

describe('detailRows: rt_details constraints', () => {
  const ctx = { run_id: 'r3', snapshot_run_id: 'r0', video_id: 'v1', attempt: 1, raw_response_id: 7, model: 'm', model_version: 'm-1', prompt_hash: 'b'.repeat(64) };
  const tables = {
    rt_prompts: [{ sha256: 'b'.repeat(64) }], rt_raw_responses: [{ id: 7 }], rt_snapshot: [{ run_id: 'r0', video_id: 'v1' }],
    rt_segments: segs.map((s) => ({ id: s.id, video_id: 'v1' })),
  };
  const check = (rows: Array<Record<string, unknown>>) => rows.map((r) => checkRow('rt_details', r, tables));
  it('detail rows, telling-code rows, invalid rows and the failure sentinel all fit', () => {
    const rows = detailRows(ctx, run([det(), det({ quote: 'nonsense that is nowhere in it at all' }), det({ segment_seq: 9 })], [code(), code({ code: 'TEMPLATE_TERM', term: null })]));
    expect(rows).toHaveLength(5);
    expect(check(rows)).toEqual([null, null, null, null, null]);
    expect(rows.map((r) => r.valid)).toEqual([true, false, false, true, false]);
    expect(rows[3]).toMatchObject({ row_kind: 'telling_code', telling_code: 'MEANING', detail_text: 'it was peace', segment_type: null, origin: null });
    const failed = detailRows(ctx, { kind: 'failed', error: 'json_parse_error' });
    expect(check(failed)).toEqual([null]);
    expect(detailRows(ctx, run([], []))).toMatchObject([{ valid: false, error: 'no_details_returned' }]);
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(Object.keys(rows[0]).sort());   // no ragged keys in a bulk insert
  });
});

describe('isAlignable', () => {
  const base = { valid: true, quote_verified: true, origin: 'VOLUNTEERED', row_kind: 'detail' };
  it('only valid, verified, experiencer-origin details are aligned', () => {
    expect(isAlignable(base)).toBe(true);
    expect(isAlignable({ ...base, origin: 'SPECIFIC_Q' })).toBe(true);
    expect(isAlignable({ ...base, origin: 'INTERVIEWER' })).toBe(false);
    expect(isAlignable({ ...base, origin: 'UNCLEAR' })).toBe(false);
    expect(isAlignable({ ...base, valid: false })).toBe(false);
    expect(isAlignable({ ...base, quote_verified: false })).toBe(false);
    expect(isAlignable({ ...base, row_kind: 'telling_code' })).toBe(false);
  });
});

describe('setPieceRows: SET_PIECE by code, experiencer segments only', () => {
  const passage = 'I remember the light was warm and the air felt like home and I did not want to come back to my body at all';  // > 12 words
  const mk = (id: string, text: string) => {
    const t = prepareTranscript(text);
    return { video_id: id, nt: t, experiencerSpans: [{ id: Number(id.replace(/\D/g, '')) * 10, start: 0, endExcl: t.normalized.length }] };
  };
  it('the minimum is 12 words (PROTOCOL 6e)', () => expect(SET_PIECE_MIN_WORDS).toBe(12));
  it('a passage repeated in two tellings is found in both, verified and located in a segment', () => {
    const rows = setPieceRows([mk('v1', `First part about the hospital. ${passage}. Then more.`), mk('v2', `Something else entirely, and then ${passage}!`)]);
    expect(rows.map((r) => r.video_id).sort()).toEqual(['v1', 'v2']);
    for (const r of rows) {
      expect(r).toMatchObject({ quote_verified: true, seq: SET_PIECE_SEQ_BASE });
      expect(r.words).toBeGreaterThanOrEqual(SET_PIECE_MIN_WORDS);
      expect(r.segment_id).not.toBeNull();
    }
  });
  it('a passage that appears once, or only below the minimum, is not a set piece', () => {
    expect(setPieceRows([mk('v1', passage), mk('v2', 'nothing in common with it whatsoever here')])).toEqual([]);
    expect(setPieceRows([mk('v1', 'the light was warm and the air felt like home'), mk('v2', 'the light was warm and the air felt like home too')])).toEqual([]);
  });
  it('a repeat that runs across two segments does not join them (interviewer text between is never searched)', () => {
    const half1 = 'the light was warm and the air felt like home';             // 10 words
    const half2 = 'and I did not want to come back to my body';                // 11 words
    const t = prepareTranscript(`${half1} INTERVIEWER SAYS SOMETHING ${half2}`);
    const s1 = t.normalized.indexOf('the light'), e1 = s1 + half1.length;
    const s2 = t.normalized.indexOf('and i did'), e2 = s2 + half2.length;
    const split = { video_id: 'v1', nt: t, experiencerSpans: [{ id: 11, start: s1, endExcl: e1 }, { id: 12, start: s2, endExcl: e2 }] };
    expect(setPieceRows([split, mk('v2', `${half1} ${half2}`)])).toEqual([]);   // 21 contiguous words in v2, but never contiguous in v1's own segments
  });
  it('rows fit rt_details (no model, no prompt hash, code-made)', () => {
    const rows = setPieceDetailRows({ run_id: 'r3', snapshot_run_id: 'r0' }, setPieceRows([mk('v1', passage), mk('v2', `x ${passage}`)]));
    const tables = { rt_snapshot: [{ run_id: 'r0', video_id: 'v1' }, { run_id: 'r0', video_id: 'v2' }], rt_segments: [{ id: 10, video_id: 'v1' }, { id: 20, video_id: 'v2' }] };
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => checkRow('rt_details', r, tables))).toEqual([null, null]);
    expect(rows[0]).toMatchObject({ telling_code: 'SET_PIECE', model: null, prompt_hash: null, raw_response_id: null, valid: true });
  });
});
