import { describe, expect, it } from 'vitest';
import { ELEMENT_CODES, ELEMENTS, RETRY, buildSchema } from '../el/checklist';
import {
  answerError, checkQuote, elementRows, failureRows, finalAnswer, isRetryableAnswerError, markerRow, parseElements, userMessage,
  type ElementRowContext, type StoredElementRow,
} from '../el/logic';
import { prepareTranscript, quoteEnd, verifyQuote } from '../lib/quotes';
import type { JsonSchema } from '../lib/rt-prompts';
import { answerJson } from './el-world';

const schema = buildSchema() as unknown as JsonSchema;
const ASK = 'Can you tell me what you remember about that night in the hospital please.';
const SAID = 'I floated above my body and saw the doctors working on me. Then I went through a tunnel toward a bright light and felt complete peace. I was 34 years old when my heart stopped on the table.';
const TEXT = `${ASK} ${SAID}`;
const nt = prepareTranscript(TEXT);
const said = verifyQuote(SAID, nt);
const SPANS = [{ start: said.offset!, endExcl: quoteEnd(said) }];
const parse = (given: Parameters<typeof answerJson>[0], spans: typeof SPANS | null = null, stop = 'end_turn') => parseElements(answerJson(given), stop, nt, spans, schema);
const byCode = (p: ReturnType<typeof parse>, code: string) => { if (p.kind !== 'ok') throw new Error('not ok'); return p.elements.find((e) => e.code === code)!; };

describe('parseElements', () => {
  it('accepts a full answer, every item once in checklist order, quotes verified with an offset', () => {
    const p = parse([
      { code: 'G12', status: 'described', quote: 'I floated above my body and saw the doctors', asked: false },
      { code: 'X01', status: 'described', quote: 'Then I went through a tunnel toward a bright light', asked: true },
      { code: 'F02', status: 'described', quote: 'I was 34 years old when my heart stopped', value: '34' },
      { code: 'F01', status: 'described', quote: 'when my heart stopped on the table', value: 'cardiac arrest' },
    ]);
    expect(p.kind).toBe('ok');
    if (p.kind !== 'ok') return;
    expect(p.elements.map((e) => e.code)).toEqual([...ELEMENT_CODES]);
    expect(p.elements.map((e) => e.seq)).toEqual(ELEMENT_CODES.map((_, i) => i));
    expect(p.faulty).toBe(0);
    expect(answerError(p)).toBeNull();
    const g = byCode(p, 'G12');
    expect(g).toMatchObject({ status: 'described', quote_verified: true, valid: true, group: 'greyson' });
    expect(g.quote_norm_offset).toBeGreaterThanOrEqual(0);
    expect(byCode(p, 'X01').asked).toBe(true);
    expect(byCode(p, 'F02').value).toBe('34');
    expect(byCode(p, 'G01')).toMatchObject({ status: 'not_described', quote: null, asked: false, valid: true });
  });

  it('ignores case, punctuation, curly apostrophes and line breaks in a quote (S3 rules)', () => {
    const p = parse([{ code: 'G08', status: 'described', quote: 'a BRIGHT light,\nand felt complete  peace!', asked: false }]);
    expect(byCode(p, 'G08')).toMatchObject({ valid: true, quote_verified: true });
    const t2 = prepareTranscript("I didn't know what it was but I couldn’t stop looking at the light");
    expect(checkQuote('i didn’t know what it was', t2, null).verified).toBe(true);
  });

  it('flags a quote that is not in the text, is too short, or is empty (item invalid, answer asked again)', () => {
    const p = parse([
      { code: 'G08', status: 'described', quote: 'a dazzling golden light filled the entire room', asked: false },
      { code: 'G05', status: 'described', quote: 'complete peace', asked: false },
      { code: 'G06', status: 'unclear', quote: '', asked: false },
    ]);
    expect(byCode(p, 'G08')).toMatchObject({ valid: false, quote_verified: false, error: 'quote_not_found' });
    expect(byCode(p, 'G05')).toMatchObject({ valid: false, error: 'quote_too_short' });
    expect(byCode(p, 'G06')).toMatchObject({ valid: false, error: 'quote_empty' });
    if (p.kind !== 'ok') throw new Error();
    expect(p.faulty).toBe(3);
    expect(answerError(p)).toBe('elements_faulty:3');
    expect(isRetryableAnswerError(answerError(p))).toBe(true);
    expect(RETRY.minFaultyElements).toBe(3);                              // v2: one or two faulty items keep the answer (see the row-building tests)
  });

  it('in an experiencer-only input a quote must lie inside the experiencer spans; in a whole transcript anywhere', () => {
    const interviewer = 'Can you tell me what you remember about that night';
    const inSpan = parse([{ code: 'G12', status: 'described', quote: 'I floated above my body and saw the doctors', asked: false }], SPANS);
    expect(byCode(inSpan, 'G12').valid).toBe(true);
    const outside = parse([{ code: 'G12', status: 'described', quote: interviewer, asked: false }], SPANS);
    expect(byCode(outside, 'G12')).toMatchObject({ valid: false, error: 'quote_not_in_experiencer_segment' });
    const whole = parse([{ code: 'G12', status: 'described', quote: interviewer, asked: false }], null);
    expect(byCode(whole, 'G12').valid).toBe(true);
  });

  it('drops the quote and the asked flag of a not_described item', () => {
    const p = parse([{ code: 'G09', status: 'not_described', quote: 'something the model should not have written here', asked: true }]);
    expect(byCode(p, 'G09')).toMatchObject({ status: 'not_described', quote: null, asked: false, valid: true });
  });

  it('F01 / F02 value rules', () => {
    const f = (code: 'F01' | 'F02', status: 'described' | 'not_described' | 'unclear', value: string | null) =>
      byCode(parse([{ code, status, quote: status === 'not_described' ? null : 'I was 34 years old when my heart stopped', value }]), code);
    expect(f('F01', 'described', 'cardiac arrest').valid).toBe(true);
    expect(f('F01', 'described', 'a car crash')).toMatchObject({ valid: false, error: 'value_invalid' });
    expect(f('F01', 'described', 'not said')).toMatchObject({ valid: false, error: 'value_missing' });
    expect(f('F01', 'not_described', 'accident')).toMatchObject({ valid: false, error: 'value_not_said_expected' });
    expect(f('F02', 'described', '34').valid).toBe(true);
    expect(f('F02', 'described', '30-35').valid).toBe(true);
    expect(f('F02', 'described', 'thirty four')).toMatchObject({ valid: false, error: 'value_invalid' });
    expect(f('F02', 'not_described', 'not said').valid).toBe(true);
    // a value on any other item is ignored
    expect(byCode(parse([{ code: 'G01', status: 'not_described', value: 'accident' }]), 'G01').value).toBeNull();
  });

  it('fails the whole answer on truncation, refusal, bad JSON, schema violations and a wrong set of items', () => {
    expect(parseElements(answerJson([]), 'max_tokens', nt, null, schema)).toEqual({ kind: 'failed', error: 'truncated_max_tokens' });
    expect(parseElements('', 'refusal', nt, null, schema)).toEqual({ kind: 'failed', error: 'refusal' });
    expect(parseElements('{"elements": [', 'end_turn', nt, null, schema)).toEqual({ kind: 'failed', error: 'json_parse_error' });
    const s = parseElements('{"elements": "none"}', 'end_turn', nt, null, schema);
    expect(s).toMatchObject({ kind: 'failed' });
    expect((s as { error: string }).error).toMatch(/^schema: /);
    expect(parseElements(JSON.stringify({ elements: [{ code: 'G01', status: 'maybe', quote: null, asked: false, value: null }] }), 'end_turn', nt, null, schema)).toMatchObject({ kind: 'failed' });
    const doc = JSON.parse(answerJson([])) as { elements: Array<Record<string, unknown>> };
    const missing = parseElements(JSON.stringify({ elements: doc.elements.slice(1) }), 'end_turn', nt, null, schema);
    expect(missing).toEqual({ kind: 'failed', error: 'elements_incomplete: missing G01' });
    const twice = parseElements(JSON.stringify({ elements: [...doc.elements, doc.elements[0]] }), 'end_turn', nt, null, schema);
    expect((twice as { error: string }).error).toBe('elements_incomplete: repeated G01');
    const unknown = parseElements(JSON.stringify({ elements: [...doc.elements, { ...doc.elements[0], code: 'Z99' }] }), 'end_turn', nt, null, schema);
    expect((unknown as { error: string }).error).toMatch(/^schema: .*code/);   // the enum of the schema refuses an unknown code first
    expect(isRetryableAnswerError('elements_incomplete: missing G01')).toBe(true);
    expect(isRetryableAnswerError('json_parse_error')).toBe(true);
    expect(isRetryableAnswerError('schema: x')).toBe(true);
    expect(isRetryableAnswerError('truncated_max_tokens')).toBe(false);
    expect(isRetryableAnswerError('refusal')).toBe(false);
    expect(isRetryableAnswerError(null)).toBe(false);
  });

  it('a clean answer is accepted below the faulty threshold', () => {
    expect(answerError(parse([]))).toBeNull();
  });
});

describe('userMessage', () => {
  it('starts with the input type line the prompt names', () => {
    expect(userMessage('experiencer', 'abc').split('\n')[0]).toBe('INPUT TYPE: EXPERIENCER_ONLY');
    expect(userMessage('whole', 'abc').split('\n')[0]).toBe('INPUT TYPE: WHOLE_TRANSCRIPT');
    expect(userMessage('whole', 'abc')).toContain('TRANSCRIPT:\n\nabc');
  });
});

const ctx: ElementRowContext = { run_id: 'r1', snapshot_run_id: 's0', video_id: 'v1', attempt: 1, raw_response_id: 7, model: 'm', model_version: 'm-1', prompt_hash: 'h'.repeat(64), input_kind: 'experiencer' };

describe('row building', () => {
  it('writes one answer row (seq 0) and one element row per item with every column present', () => {
    const p = parse([{ code: 'G12', status: 'described', quote: 'I floated above my body and saw the doctors', asked: false }]);
    const rows = elementRows(ctx, p);
    expect(rows).toHaveLength(1 + ELEMENTS.length);
    expect(rows[0]).toMatchObject({ row_kind: 'answer', seq: 0, valid: true, error: null, input_kind: 'experiencer', item_code: null });
    expect(rows[1]).toMatchObject({ row_kind: 'element', seq: 0, item_code: 'G01', item_group: 'greyson', input_kind: null });
    const keys = new Set(rows.flatMap((r) => Object.keys(r)));
    for (const r of rows) expect(Object.keys(r).sort()).toEqual([...keys].sort());
    expect(rows.find((r) => r.item_code === 'F01')).toMatchObject({ item_group: 'frame', value: 'not said' });
  });
  it('one or two faulty items: the answer is accepted (not asked again) and only those items are invalid', () => {
    expect(RETRY.minFaultyElements).toBe(3);
    const one = parse([{ code: 'G08', status: 'described', quote: 'a dazzling golden light filled the entire room', asked: false }]);
    expect(one.kind === 'ok' && one.faulty).toBe(1);
    expect(answerError(one)).toBeNull();
    const rows = elementRows(ctx, one);
    expect(rows[0]).toMatchObject({ valid: true, error: null });
    expect(rows.find((r) => r.item_code === 'G08')).toMatchObject({ valid: false, quote_verified: false, error: 'quote_not_found' });
    expect(rows.filter((r) => r.row_kind === 'element' && r.valid === false)).toHaveLength(1);
    const two = parse([
      { code: 'G08', status: 'described', quote: 'a dazzling golden light filled the entire room', asked: false },
      { code: 'G09', status: 'described', quote: 'every colour was sharper than any colour on earth', asked: false },
    ]);
    expect(answerError(two)).toBeNull();
  });
  it('a faulty F01 or F02 alone is asked again (E4 would count an invalid value as a miss)', () => {
    const offList = parse([{ code: 'F01', status: 'described', quote: 'when my heart stopped on the table', asked: false, value: 'overdose' }]);
    expect(byCode(offList, 'F01')).toMatchObject({ valid: false, error: 'value_invalid' });
    expect(answerError(offList)).toBe('elements_faulty:1');
    const badQuote = parse([{ code: 'F02', status: 'described', quote: 'I was thirty four years old that spring', asked: false, value: '34' }]);
    expect(byCode(badQuote, 'F02')).toMatchObject({ valid: false, error: 'quote_not_found' });
    expect(answerError(badQuote)).toBe('elements_faulty:1');
  });
  it('three faulty items: the answer row says why and the answer is asked again', () => {
    const rows = elementRows(ctx, parse([
      { code: 'G08', status: 'described', quote: 'a dazzling golden light filled the entire room', asked: false },
      { code: 'G09', status: 'described', quote: 'every colour was sharper than any colour on earth', asked: false },
      { code: 'G06', status: 'described', quote: 'pure joy washed over all of me at once', asked: false },
    ]));
    expect(rows[0]).toMatchObject({ valid: false, error: 'elements_faulty:3' });
    expect(isRetryableAnswerError(String(rows[0].error))).toBe(true);
  });
  it('a failed parse, a failure and a marker are single answer rows', () => {
    const failed = elementRows(ctx, { kind: 'failed', error: 'json_parse_error' });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ valid: false, error: 'json_parse_error' });
    expect(failureRows(ctx, 'errored')[0]).toMatchObject({ row_kind: 'answer', seq: 0, valid: false, error: 'errored' });
    expect(markerRow(ctx, 'retry_allowance_used')).toMatchObject({ row_kind: 'answer', seq: 1, valid: false, error: 'retry_allowance_used' });
  });
});

describe('finalAnswer', () => {
  const stored = (c: ElementRowContext, rows: ReturnType<typeof elementRows>): StoredElementRow[] => rows.map((r) => r as unknown as StoredElementRow);
  const good = (attempt: number) => stored({ ...ctx, attempt }, elementRows({ ...ctx, attempt }, parse([{ code: 'G12', status: 'described', quote: 'I floated above my body and saw the doctors', asked: false }])));
  it('takes the highest attempt that has element rows, and ignores a later outright failure', () => {
    const rows = [...good(1), ...stored(ctx, failureRows({ ...ctx, attempt: 2 }, 'errored'))];
    const f = finalAnswer('v1', rows);
    expect(f.ok).toBe(true);
    if (!f.ok) return;
    expect(f.attempt).toBe(1);
    expect(f.elements.size).toBe(ELEMENTS.length);
    expect(f.elements.get('G12')).toMatchObject({ status: 'described', valid: true });
    expect(f.input_kind).toBe('experiencer');
    expect(f.faulty).toBe(0);
    const f2 = finalAnswer('v1', [...good(1), ...good(2)]);
    expect(f2.ok && f2.attempt).toBe(2);
  });
  it('counts a described item with an unverified quote as not valid', () => {
    const rows = stored(ctx, elementRows(ctx, parse([{ code: 'G08', status: 'described', quote: 'a dazzling golden light filled the entire room', asked: false }])));
    const f = finalAnswer('v1', rows);
    expect(f.ok && f.elements.get('G08')!.valid).toBe(false);
    expect(f.ok && f.faulty).toBe(1);
  });
  it('a telling with no element rows is excluded with the error of its newest answer row; none at all is no_rows', () => {
    expect(finalAnswer('v1', stored(ctx, failureRows(ctx, 'truncated_max_tokens')))).toEqual({ ok: false, video_id: 'v1', reason: 'truncated_max_tokens' });
    expect(finalAnswer('v1', [])).toEqual({ ok: false, video_id: 'v1', reason: 'no_rows' });
    expect(finalAnswer('other', good(1))).toEqual({ ok: false, video_id: 'other', reason: 'no_rows' });
  });
});
