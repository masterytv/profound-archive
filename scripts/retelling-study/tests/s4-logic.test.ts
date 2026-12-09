import { describe, expect, it } from 'vitest';
import { ALIGN_ORDER_SEED, RECALL_ORDER_SEED } from '../lib/config';
import { loadStagePrompt } from '../lib/rt-prompts';
import { prepareTranscript } from '../lib/quotes';
import {
  SAME_EVENT_UNVERIFIED, alignmentRows, assignmentSwapped, labelDetails, parseAlignment, shapeError, storedCode, storedError, storedSubtype, verifyQuoteInSpans, type AlignDetail,
} from '../s4/logic';
import { alignUserMessage, incompleteAnswers } from '../s4/stage';
import { OTHER_SPEAKER_LINE, experiencerText, mergeSpans } from '../s4/logic';
import { allocateRetries } from '../lib/estimate';
import { sameEventFlow, sameEventFlowLines, type FlowRow } from '../s4/flow';
import { checkRow } from './rt-checks';

const TA = 'I was driving home on the highway in the rain when the truck hit me and I saw a bright light above the road.';
const TB = 'The truck hit me on the highway and then I rose out of my body and a tall being of light spoke to me kindly.';
const ntA = prepareTranscript(TA), ntB = prepareTranscript(TB);
const schema = loadStagePrompt('align').schema;
const whole = (nt: { normalized: string }) => [{ start: 0, endExcl: nt.normalized.length }];
const spansA = whole(ntA), spansB = whole(ntB);

const mk = (side: 'A' | 'B', xs: Array<[number, string]>): AlignDetail[] =>
  labelDetails(side, xs.map(([id, quote]) => ({ id, part: 'NDE' as const, event: null, origin: 'VOLUNTEERED', text: `d${id}`, quote })));
const A = mk('A', [[11, 'driving home on the highway in the rain'], [12, 'I saw a bright light above the road']]);
const B = mk('B', [[21, 'the truck hit me on the highway'], [22, 'a tall being of light spoke to me kindly']]);

const al = (o: Record<string, unknown> = {}) => ({
  a_id: 'A1', b_id: 'B1', story_part: 'the crash', covered: true, change_code: 'CONSISTENT', similar_subtype: null,
  quote_a: 'driving home on the highway in the rain', quote_b: 'the truck hit me on the highway', ...o,
});
const answer = (alignments: unknown[], o: Record<string, unknown> = {}) => JSON.stringify({
  same_event: 'yes', event_quote_a: 'I was driving home on the highway in the rain', event_quote_b: 'The truck hit me on the highway', alignments, ...o,
});
const parse = (alignments: unknown[], o: Record<string, unknown> = {}) => parseAlignment(answer(alignments, o), 'end_turn', ntA, ntB, A, B, schema, spansA, spansB);
const rowsOf = (alignments: unknown[], o: Record<string, unknown> = {}) => {
  const p = parse(alignments, o);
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
    ['ONLY_A', true, false, null], ['ONLY_A', true, true, 'only_a_needs_only_a'], ['ONLY_B', false, true, null], ['ONLY_B', true, true, 'only_b_needs_only_b'],
    ['NOT_COVERED', true, false, null], ['NOT_COVERED', false, true, null], ['NOT_COVERED', true, true, 'not_covered_needs_exactly_one'], ['NOT_COVERED', false, false, 'not_covered_needs_exactly_one'],
    ['OTHER', true, false, null], ['OTHER', false, false, 'needs_a_detail'],
  ] as const)('%s a=%s b=%s -> %s', (code, a, b, want) => expect(shapeError(code, a, b)).toBe(want));
});

describe('blinding: the A/B assignment and the mapping back', () => {
  it('assignmentSwapped is deterministic, depends on the seed, and is close to a fair coin over many pairs', () => {
    const ids = Array.from({ length: 600 }, (_, i) => `P${String(i).padStart(4, '0')}:v${i}:w${i}`);
    const draw = (seed: string) => ids.map((id) => assignmentSwapped(seed, id));
    expect(draw(ALIGN_ORDER_SEED)).toEqual(draw(ALIGN_ORDER_SEED));
    const n = draw(ALIGN_ORDER_SEED).filter(Boolean).length;
    expect(n).toBeGreaterThan(240);
    expect(n).toBeLessThan(360);
    expect(draw(ALIGN_ORDER_SEED)).not.toEqual(draw(RECALL_ORDER_SEED));         // the recall check draws its own order
    expect(ALIGN_ORDER_SEED).not.toBe(RECALL_ORDER_SEED);
  });
  it('ONLY_A / ONLY_B map to OMITTED / NEW by which telling the model saw as A', () => {
    expect([storedCode('ONLY_A', false), storedCode('ONLY_B', false)]).toEqual(['OMITTED', 'NEW']);
    expect([storedCode('ONLY_A', true), storedCode('ONLY_B', true)]).toEqual(['NEW', 'OMITTED']);       // A was the later telling: in the later, not the earlier = NEW
    for (const c of ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OTHER', 'NOT_COVERED'] as const) expect([storedCode(c, false), storedCode(c, true)]).toEqual([c, c]);
  });
  it('SIMILAR subtypes are "B relative to A" for the model and "later relative to earlier" when stored', () => {
    expect([storedSubtype('MORE_SPECIFIC', false), storedSubtype('LESS_SPECIFIC', false), storedSubtype('OTHER_SHIFT', false), storedSubtype(null, false)]).toEqual(['MORE_SPECIFIC', 'LESS_SPECIFIC', 'OTHER_SHIFT', null]);
    expect([storedSubtype('MORE_SPECIFIC', true), storedSubtype('LESS_SPECIFIC', true), storedSubtype('OTHER_SHIFT', true), storedSubtype(null, true)]).toEqual(['LESS_SPECIFIC', 'MORE_SPECIFIC', 'OTHER_SHIFT', null]);
  });
  it('the user message names only A and B, never earlier / later / NDE / BACKSTORY, and omits the part of a detail', () => {
    const withPart = [{ ...A[0], part: 'BACKSTORY' as const, event: 'accident-1' }, { ...A[1], part: 'NDE' as const }];
    const msg = alignUserMessage(TA, TB, withPart, B);
    expect(msg).toContain('Telling A, transcript:');
    expect(msg).toContain('Telling B, transcript:');
    expect(msg).not.toMatch(/earlier|later|NDE|BACKSTORY|"part"/i);
    expect(msg).toContain('"event":"accident-1"');
    expect(loadStagePrompt('align').system).not.toMatch(/earlier|later|BACKSTORY|\bNDE or\b/i);
  });
  it('a swapped answer is mapped back: the stored a side is the earlier telling, codes and subtypes in stored terms', () => {
    // stored: A (earlier) = TA with details 11, 12; B (later) = TB with 21, 22. The model saw TB as its "A" and TA as its "B".
    const mA = mk('A', [[21, 'the truck hit me on the highway'], [22, 'a tall being of light spoke to me kindly']]);
    const mB = mk('B', [[11, 'driving home on the highway in the rain'], [12, 'I saw a bright light above the road']]);
    const doc = JSON.stringify({
      same_event: 'yes', event_quote_a: 'a tall being of light spoke to me kindly', event_quote_b: 'driving home on the highway in the rain',
      alignments: [
        { a_id: 'A1', b_id: 'B1', story_part: 'crash', covered: true, change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC', quote_a: 'the truck hit me on the highway', quote_b: 'driving home on the highway in the rain' },
        { a_id: 'A2', b_id: null, story_part: 'being', covered: true, change_code: 'ONLY_A', similar_subtype: null, quote_a: 'a tall being of light spoke to me kindly', quote_b: null },
        { a_id: null, b_id: 'B2', story_part: 'light', covered: true, change_code: 'ONLY_B', similar_subtype: null, quote_a: null, quote_b: 'I saw a bright light above the road' },
      ],
    });
    const p = parseAlignment(doc, 'end_turn', ntB, ntA, mA, mB, schema, spansB, spansA, true);
    if (p.kind !== 'ok') throw new Error(JSON.stringify(p));
    expect(p.rows.map((r) => [r.detail_id_a, r.detail_id_b, r.change_code, r.similar_subtype, r.valid, r.error])).toEqual([
      [11, 21, 'SIMILAR', 'LESS_SPECIFIC', true, null],        // the model: "its B (the earlier) is the more specific one" = the later is LESS specific
      [null, 22, 'NEW', null, true, null],                      // in the model's A (the later) only
      [12, null, 'OMITTED', null, true, null],                  // in the model's B (the earlier) only
    ]);
    expect(p.rows[0]).toMatchObject({ quote_a: 'driving home on the highway in the rain', quote_b: 'the truck hit me on the highway', quote_a_verified: true, quote_b_verified: true });
    expect(p.judgement).toMatchObject({ error: 'same_event_yes', quote_a: 'driving home on the highway in the rain', quote_b: 'a tall being of light spoke to me kindly', quote_a_verified: true, quote_b_verified: true });
  });
  it('error names that name a side follow the stored side', () => {
    const mA = mk('A', [[21, 'the truck hit me on the highway']]);
    const mB = mk('B', [[11, 'driving home on the highway in the rain']]);
    const doc = JSON.stringify({
      same_event: 'yes', event_quote_a: 'the truck hit me on the highway', event_quote_b: 'driving home on the highway in the rain',
      alignments: [{ a_id: 'A1', b_id: 'B1', story_part: 'crash', covered: true, change_code: 'CONSISTENT', similar_subtype: null, quote_a: 'the truck did not hit me at all', quote_b: 'driving home on the highway in the rain' }],
    });
    const p = parseAlignment(doc, 'end_turn', ntB, ntA, mA, mB, schema, spansB, spansA, true);
    if (p.kind !== 'ok') throw new Error(JSON.stringify(p));
    expect(p.rows[0]).toMatchObject({ valid: false, error: 'quote_b_not_found', quote_b_verified: false, quote_a_verified: true });      // the model's quote_a is the stored B side
  });
});

describe('same-event judgement', () => {
  it('yes: one judgement row (not valid, error same_event_yes, evidence verified) before the alignments', () => {
    const p = parse([al()]);
    if (p.kind !== 'ok') throw new Error('x');
    expect(p.sameEvent).toBe('yes');
    expect(p.judgement).toMatchObject({ valid: false, error: 'same_event_yes', quote_a_verified: true, quote_b_verified: true, detail_id_a: null, detail_id_b: null, change_code: null });
    expect(p.judgement.quote_a_norm_offset).toBe(0);
  });
  it.each(['no', 'unclear'] as const)('%s: only the judgement row is stored, nothing is aligned and no detail is reported left out', (v) => {
    const p = parse([al()], { same_event: v });
    if (p.kind !== 'ok') throw new Error('x');
    expect(p).toMatchObject({ sameEvent: v, rows: [] });
    const rows = alignmentRows({ run_id: 'r4', snapshot_run_id: 'r0', pair_id: 'P0001:va:vb', person_code: 'P0001', pair_kind: 'consecutive', video_id_a: 'va', video_id_b: 'vb', attempt: 1, raw_response_id: 5, model: 'm', model_version: null, prompt_hash: 'c'.repeat(64) }, p);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ valid: false, error: `same_event_${v}`, change_code: null });
  });
  it.each(['yes', 'no', 'unclear'] as const)('S3: a %s verdict whose evidence quote is not in the telling is an INVALID answer: one judgement row, error same_event_evidence_unverified, nothing aligned', (v) => {
    const p = parse([al()], { same_event: v, event_quote_b: 'nothing like it in this telling at all' });
    if (p.kind !== 'ok') throw new Error('x');
    expect(p.sameEvent).toBe('unverified');
    expect(p.rows).toEqual([]);
    expect(p.judgement).toMatchObject({ valid: false, error: SAME_EVENT_UNVERIFIED, quote_a_verified: true, quote_b_verified: false, quote_b_norm_offset: null });
    expect(SAME_EVENT_UNVERIFIED).toBe('same_event_evidence_unverified');
  });
  it('S3: evidence that exists in the transcript but outside the experiencer segments is unverified too', () => {
    const outside = parseAlignment(answer([al()]), 'end_turn', ntA, ntB, A, B, schema, [{ start: 0, endExcl: 5 }], spansB);
    if (outside.kind !== 'ok') throw new Error('x');
    expect(outside).toMatchObject({ sameEvent: 'unverified', rows: [] });
    expect(outside.judgement).toMatchObject({ quote_a_verified: false, quote_b_verified: true, error: SAME_EVENT_UNVERIFIED });
  });
  it('S3: on a swapped pair the unverified judgement row is moved to the stored sides like any other row', () => {
    const p = parseAlignment(answer([al()], { event_quote_a: 'nothing like it in this telling at all' }), 'end_turn', ntA, ntB, A, B, schema, spansA, spansB, true);
    if (p.kind !== 'ok') throw new Error('x');
    expect(p.judgement).toMatchObject({ error: SAME_EVENT_UNVERIFIED, quote_a_verified: true, quote_b_verified: false });      // model A is the stored b
    const rows = alignmentRows({ run_id: 'r4', snapshot_run_id: 'r0', pair_id: 'P1:va:vb', person_code: 'P1', pair_kind: 'consecutive', video_id_a: 'va', video_id_b: 'vb', attempt: 1, raw_response_id: 5, model: 'm', model_version: null, prompt_hash: 'c'.repeat(64) }, p);
    expect(rows).toHaveLength(1);
  });
  it('a missing same_event or evidence quote is a schema failure of the whole answer', () => {
    expect(parseAlignment(JSON.stringify({ alignments: [] }), 'end_turn', ntA, ntB, A, B, schema, spansA, spansB)).toMatchObject({ kind: 'failed', error: expect.stringMatching(/^schema: /) });
    expect(parse([al()], { same_event: 'maybe' })).toMatchObject({ kind: 'failed' });
  });
});

describe('parseAlignment', () => {
  it('a consistent pair with both quotes verified, each in its own telling', () => {
    const rows = rowsOf([al(), al({ a_id: 'A2', b_id: null, change_code: 'ONLY_A', story_part: 'light', quote_a: 'I saw a bright light above the road', quote_b: null }), al({ a_id: null, b_id: 'B2', change_code: 'ONLY_B', story_part: 'being', quote_a: null, quote_b: 'a tall being of light spoke to me kindly' })]);
    expect(rows.map((r) => [r.detail_id_a, r.detail_id_b, r.change_code, r.valid, r.error])).toEqual([[11, 21, 'CONSISTENT', true, null], [12, null, 'OMITTED', true, null], [null, 22, 'NEW', true, null]]);
    expect(rows[0]).toMatchObject({ quote_a_verified: true, quote_b_verified: true });
  });
  it('the model cannot use the stored codes OMITTED / NEW (the schema offers ONLY_A / ONLY_B)', () => {
    expect(rowsOf([al({ a_id: 'A2', b_id: null, change_code: 'OMITTED', quote_b: null })])[0].error).toMatch(/^schema: /);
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
    const f = (text: string, stop: string, la = A, lb = B) => parseAlignment(text, stop, ntA, ntB, la, lb, schema, spansA, spansB);
    expect(f('{}', 'max_tokens')).toEqual({ kind: 'failed', error: 'truncated_max_tokens' });
    expect(f('{}', 'refusal')).toEqual({ kind: 'failed', error: 'refusal' });
    expect(f('x', 'end_turn')).toEqual({ kind: 'failed', error: 'json_parse_error' });
    expect(f('{"nope":1}', 'end_turn')).toMatchObject({ kind: 'failed', error: expect.stringMatching(/^schema: /) });
    expect(f(answer([]), 'end_turn', [], [])).toEqual({ kind: 'failed', error: 'nothing_to_align' });
  });
  it('one malformed alignment is one invalid row, the rest stand', () => {
    const rows = rowsOf([al(), { a_id: 'A2' }]);
    expect(rows[0].valid).toBe(true);
    expect(rows[1].error).toMatch(/^schema: /);
  });
});

describe('S6: quotes are verified only inside the experiencer segments of their own telling', () => {
  const lenA = ntA.normalized.length;
  const cut = ntA.normalized.indexOf('when the truck');                 // first half = experiencer, second half = someone else
  const firstHalf = [{ start: 0, endExcl: cut }];
  const run = (alignments: unknown[], sa = firstHalf, sb = spansB) => {
    const p = parseAlignment(answer(alignments), 'end_turn', ntA, ntB, A, B, schema, sa, sb);
    if (p.kind !== 'ok') throw new Error(JSON.stringify(p));
    return p.rows;
  };
  it('a quote that exists in the transcript but outside the experiencer spans is NOT verified', () => {
    expect(verifyQuoteInSpans('I saw a bright light above the road', ntA, firstHalf)).toMatchObject({ verified: false, reason: 'not_in_experiencer_segment', offset: null });
    expect(verifyQuoteInSpans('I saw a bright light above the road', ntA, [{ start: 0, endExcl: lenA }])).toMatchObject({ verified: true });
    expect(verifyQuoteInSpans('driving home on the highway in the rain', ntA, firstHalf)).toMatchObject({ verified: true, offset: ntA.normalized.indexOf('driving home') });
  });
  it('a quote not in the transcript at all keeps its own reason', () => {
    expect(verifyQuoteInSpans('nothing like it in this telling at all', ntA, firstHalf).reason).toBe('not_found');
    expect(verifyQuoteInSpans('the highway', ntA, firstHalf).reason).toBe('too_short');
  });
  it('quote_a / quote_b outside the experiencer spans make the row invalid, kept with the reason', () => {
    const a = run([al({ a_id: 'A2', quote_a: 'I saw a bright light above the road', b_id: 'B1' })]);
    expect(a[0]).toMatchObject({ valid: false, quote_a_verified: false, quote_a_norm_offset: null, error: 'quote_a_not_in_experiencer_segment' });
    const b = run([al({ a_id: 'A1', b_id: 'B2', change_code: 'CONSISTENT', quote_b: 'a tall being of light spoke to me kindly' })], firstHalf, [{ start: 0, endExcl: 40 }]);       // the evidence quote B (first 40 characters) verifies, B2's quote does not
    expect(b[0]).toMatchObject({ valid: false, quote_a_verified: true, quote_b_verified: false, error: 'quote_b_not_in_experiencer_segment' });
  });
  it('no experiencer spans at all verifies nothing', () => {
    const p = parseAlignment(answer([al()]), 'end_turn', ntA, ntB, A, B, schema, [], []);
    expect(p).toMatchObject({ kind: 'ok', sameEvent: 'unverified', rows: [] });         // not even the evidence of the verdict verifies
    expect(run([al({ a_id: 'A2', quote_a: 'I saw a bright light above the road' })], firstHalf, spansB)[0]).toMatchObject({ valid: false, quote_a_verified: false });
  });
  it('a quote inside any one of several spans verifies, with the offset in the whole transcript', () => {
    const spans = [{ start: 0, endExcl: 5 }, { start: ntA.normalized.indexOf('i saw a bright'), endExcl: lenA }];
    const v = verifyQuoteInSpans('I saw a bright light above the road', ntA, spans);
    expect(v).toMatchObject({ verified: true, offset: ntA.normalized.indexOf('i saw a bright') });
  });
});

describe('N1: storedError names the stored side on swapped pairs', () => {
  it.each([
    ['only_a_needs_only_a', 'only_b_needs_only_b'], ['only_b_needs_only_b', 'only_a_needs_only_a'],
    ['quote_a_not_found', 'quote_b_not_found'], ['quote_b_too_short', 'quote_a_too_short'], ['unknown_a_id', 'unknown_b_id'], ['unknown_b_id', 'unknown_a_id'],
  ])('%s -> %s when swapped, unchanged when not', (e, swapped) => {
    expect(storedError(e, true)).toBe(swapped);
    expect(storedError(e, false)).toBe(e);
  });
  it('names without a side stay as they are', () => {
    for (const e of ['needs_both_details', 'detail_used_twice', 'detail_not_aligned', 'covered_flag_mismatch', 'schema: x', null]) expect(storedError(e, true)).toBe(e);
  });
  it('end to end: a swapped ONLY_A row with both ids reports only_b_needs_only_b (the model\'s A is the stored b)', () => {
    const p = parseAlignment(answer([al({ change_code: 'ONLY_A' })]), 'end_turn', ntA, ntB, A, B, schema, spansA, spansB, true);
    if (p.kind !== 'ok') throw new Error('x');
    expect(p.rows[0].error).toBe('only_b_needs_only_b');
    const q = parseAlignment(answer([al({ change_code: 'ONLY_A' })]), 'end_turn', ntA, ntB, A, B, schema, spansA, spansB, false);
    if (q.kind !== 'ok') throw new Error('x');
    expect(q.rows[0].error).toBe('only_a_needs_only_a');
  });
});

describe('alignmentRows: rt_alignments constraints', () => {
  const ctx = { run_id: 'r4', snapshot_run_id: 'r0', pair_id: 'P0001-1-2', person_code: 'P0001', pair_kind: 'consecutive' as const, video_id_a: 'va', video_id_b: 'vb', attempt: 1, raw_response_id: 5, model: 'm', model_version: 'm-1', prompt_hash: 'c'.repeat(64) };
  const tables = {
    rt_prompts: [{ sha256: 'c'.repeat(64) }], rt_snapshot: [{ run_id: 'r0', video_id: 'va' }, { run_id: 'r0', video_id: 'vb' }],
    rt_details: [{ id: 11, video_id: 'va' }, { id: 12, video_id: 'va' }, { id: 21, video_id: 'vb' }, { id: 22, video_id: 'vb' }],
  };
  it('valid, invalid, left-out and failure rows all fit; the key set is uniform', () => {
    const rows = alignmentRows(ctx, parse([al(), al({ a_id: 'A2', b_id: 'B2', quote_b: 'nothing like it in this telling at all' })]));
    expect(rows).toHaveLength(3);                                     // the judgement row and two alignments
    expect(rows.map((r) => checkRow('rt_alignments', r, tables))).toEqual([null, null, null]);
    const failed = alignmentRows(ctx, { kind: 'failed', error: 'json_parse_error' });
    expect(failed.map((r) => checkRow('rt_alignments', r, tables))).toEqual([null]);
    expect(Object.keys(failed[0]).sort()).toEqual(Object.keys(rows[0]).sort());
    expect(rows[0]).toMatchObject({ check_role: 'primary', pair_kind: 'consecutive', video_id_a: 'va', video_id_b: 'vb' });
  });
  it('check_role is carried through: primary by default, recall_check for the recall run', () => {
    const parsed = parse([al()]);
    expect(alignmentRows(ctx, parsed)[0].check_role).toBe('primary');
    const rc = alignmentRows(ctx, parsed, 'recall_check');
    expect(rc.every((r) => r.check_role === 'recall_check')).toBe(true);
    expect(rc.map((r) => checkRow('rt_alignments', r, tables))).toEqual([null, null, null, null]);
    expect(checkRow('rt_alignments', { ...rc[0], check_role: 'secondary' }, tables)).not.toBeNull();
  });
  it('the mirror rejects a SIMILAR row without a subtype and a NOT_COVERED row with covered = true', () => {
    const good = alignmentRows(ctx, parse([al()]))[1];
    expect(checkRow('rt_alignments', { ...good, change_code: 'SIMILAR' }, tables)).toBe('rt_alignments_subtype');
    expect(checkRow('rt_alignments', { ...good, change_code: 'NOT_COVERED', detail_id_b: null }, tables)).toBe('rt_alignments_not_covered_flag');
  });
});

describe('align-v2: experiencerText', () => {
  const T = 'Host: Welcome to the show. I was driving home in the rain, when the truck hit me! Host: wow. Then I saw a light above the road.';
  const nt = prepareTranscript(T);
  const at = (q: string) => { const v = verifyQuoteInSpans(q, nt, [{ start: 0, endExcl: nt.normalized.length }]); return { start: v.offset!, endExcl: v.offset! + v.normalizedQuote.length }; };
  it('keeps the original words of the spans, marks every gap, and joins spans that touch', () => {
    const s1 = at('I was driving home in the rain when the truck hit me'), s2 = at('Then I saw a light above the road');
    expect(experiencerText(T, [s2, s1])).toBe(`${OTHER_SPEAKER_LINE}\n\nI was driving home in the rain, when the truck hit me!\n\n${OTHER_SPEAKER_LINE}\n\nThen I saw a light above the road.`);
    const half = at('I was driving home in the rain'), rest = at('when the truck hit me');
    expect(experiencerText(T, [half, rest, s2])).toBe(`${OTHER_SPEAKER_LINE}\n\nI was driving home in the rain, when the truck hit me!\n\n${OTHER_SPEAKER_LINE}\n\nThen I saw a light above the road.`);
  });
  it('a quote copied from the shown text verifies in the spans; one across a gap does not', () => {
    const spans = [at('I was driving home in the rain when the truck hit me'), at('Then I saw a light above the road')];
    expect(verifyQuoteInSpans('driving home in the rain, when the truck', nt, spans).verified).toBe(true);
    expect(verifyQuoteInSpans('the truck hit me! Host: wow. Then I saw', nt, spans).verified).toBe(false);
  });
  it('refuses a telling without experiencer words', () => {
    expect(() => experiencerText(T, [])).toThrow(/no experiencer span/);
  });
});

describe('align-v2: incompleteAnswers', () => {
  const r = (attempt: number, error: string | null, a: number | null, b: number | null) => ({ video_id_a: 'x', video_id_b: 'y', attempt, error, detail_id_a: a, detail_id_b: b });
  it('more than 20% of the listed details left out, with a yes verdict', () => {
    const ok = [r(1, 'same_event_yes', null, null), r(1, null, 1, 2), r(1, null, 3, 4), r(1, 'detail_not_aligned', 5, null)];   // 1 of 5 = 20%: not incomplete
    expect(incompleteAnswers(ok).size).toBe(0);
    const bad = [...ok, r(1, 'detail_not_aligned', null, 6)];                                                                // 2 of 6
    expect([...incompleteAnswers(bad).values()]).toEqual([{ key: 'x_y', attempt: 1 }]);
    expect(incompleteAnswers(bad.map((x) => (x.error === 'same_event_yes' ? { ...x, error: 'same_event_no' } : x))).size).toBe(0);
    expect([...incompleteAnswers([...bad, r(2, 'same_event_yes', null, null), r(2, null, 1, 2)]).keys()]).toEqual(['x_y|1']);  // per attempt
  });
});

describe('align-v2 review fixes (2026-12-09)', () => {
  const T = 'Host: so what happened then?I grew up on a farm with my parents. Then the car hit the tree and I left my body. Host: amazing.';
  const nt = prepareTranscript(T);
  const at = (q: string) => { const v = verifyQuoteInSpans(q, nt, [{ start: 0, endExcl: nt.normalized.length }]); return { start: v.offset!, endExcl: v.offset! + v.normalizedQuote.length }; };
  // tiled: the BACKSTORY span ends where the NDE span starts
  const back = at('I grew up on a farm with my parents'), nde = at('Then the car hit the tree and I left my body');
  const tiled = [{ start: back.start, endExcl: nde.start }, nde];
  it('a quote across the join of two touching experiencer spans verifies against the merged spans (as shown), not against each alone', () => {
    const q = 'with my parents. Then the car hit the tree';
    expect(verifyQuoteInSpans(q, nt, tiled).verified).toBe(false);
    expect(verifyQuoteInSpans(q, nt, mergeSpans(tiled)).verified).toBe(true);
    expect(mergeSpans(tiled)).toEqual([{ start: back.start, endExcl: nde.endExcl }]);
    expect(experiencerText(T, tiled)).toContain('parents. Then the car');
  });
  it('a chunk shared with another speaker ("then?I") shows only the span\'s own tokens', () => {
    const shown = experiencerText(T, tiled);
    expect(shown).toBe(`${OTHER_SPEAKER_LINE}\n\ni grew up on a farm with my parents. Then the car hit the tree and I left my body.\n\n${OTHER_SPEAKER_LINE}`);
    expect(shown).not.toMatch(/then\?/);
  });
  it('incomplete answers get the retry allowance only after every other first failure', () => {
    const needs = [{ key: 'inc1', maxAttempt: 1, low: true }, { key: 'unv1', maxAttempt: 1 }, { key: 'inc2', maxAttempt: 1, low: true }, { key: 'unv2', maxAttempt: 1 }];
    expect(allocateRetries(needs, 0, 2, 'seed').allowed.sort()).toEqual(['unv1', 'unv2']);
    expect(allocateRetries(needs, 0, 3, 'seed').exhausted).toHaveLength(1);
    expect(['inc1', 'inc2']).toContain(allocateRetries(needs, 0, 3, 'seed').exhausted[0]);
  });
  it('the flow counts aligned pairs kept incomplete, and pairs whose yes was lost on a retry', () => {
    const r = (pair_id: string, attempt: number, error: string | null, valid: boolean, a: number | null = null, b: number | null = null): FlowRow => ({ pair_id, person_code: 'P1', attempt, valid, error, detail_id_a: a, detail_id_b: b });
    const rows = [
      r('P1:a:b', 1, 'same_event_yes', false), r('P1:a:b', 1, null, true, 1, 2), r('P1:a:b', 1, 'detail_not_aligned', false, 3), r('P1:a:b', 1, 'detail_not_aligned', false, null, 4),
      r('P1:a:b', 1, 'retry_allowance_exhausted_incomplete', false),
      r('P1:b:c', 1, 'same_event_yes', false), r('P1:b:c', 1, 'detail_not_aligned', false, 5), r('P1:b:c', 2, 'same_event_no', false),
    ];
    const f = sameEventFlow([{ pair_id: 'P1:a:b', person_code: 'P1' }, { pair_id: 'P1:b:c', person_code: 'P1' }], rows);
    expect(f.pairs).toMatchObject({ yes: 1, no: 1, aligned: 1, not_retried_allowance: 0 });
    expect(f.partial).toEqual({ incompleteKept: 1, missingDetails: 2, listedDetails: 4, yesLostOnRetry: 1 });
    expect(sameEventFlowLines(f).join('\n')).toMatch(/aligned but incomplete .*: 1 pairs, 2 of their 4 details left out; verdict yes on an earlier attempt but not on the final one: 1 pairs/);
  });
});
