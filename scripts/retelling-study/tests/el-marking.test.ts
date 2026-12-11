import { describe, expect, it } from 'vitest';
import { CHECKS, ELEMENT_CODES, NDE_ELEMENT_CODES } from '../el/checklist';
import {
  MarksError, allocateWeighted, buildMarkingSet, candidateRows, cellsOf, confirmations, markedTranscript, sampleDecoys, sampleE1, sampleE2, scoreMarks, secondChecker, tellingRefs, validateMarks,
  type KeyEntry, type Mark,
} from '../el/marking-logic';
import type { FinalAnswer, FinalElement } from '../el/logic';
import { prepareTranscript, quoteEnd, verifyQuote } from '../lib/quotes';

function synthetic(n: number): Array<{ person_code: string; answer: FinalAnswer }> {
  return Array.from({ length: n }, (_, i) => {
    const elements = new Map<string, FinalElement>();
    ELEMENT_CODES.forEach((code, j) => {
      const described = (i + j) % 5 === 0;
      const f = code === 'F01' ? (described ? 'accident' : 'not said') : code === 'F02' ? (described ? '30' : 'not said') : null;
      elements.set(code, { code, group: '', status: described ? 'described' : 'not_described', asked: described && j % 3 === 0, value: f, valid: true, quote: described ? `a quote that has the words ${code} here` : null });
    });
    return { person_code: `P${i % 20}`, answer: { ok: true as const, video_id: `v${i}`, attempt: 1, input_kind: 'whole' as const, faulty: 0, elements } };
  });
}
const data = synthetic(60);

describe('allocateWeighted', () => {
  const order = ['a', 'b', 'c', 'd'];
  it('shares the total in proportion to the weights', () => {
    expect(allocateWeighted({ a: 1, b: 1, c: 2, d: 0 }, { a: 99, b: 99, c: 99, d: 99 }, 8, order)).toEqual({ a: 2, b: 2, c: 4, d: 0 });
  });
  it('never exceeds a cap and gives the remainder to the others', () => {
    const r = allocateWeighted({ a: 1, b: 1, c: 1, d: 1 }, { a: 1, b: 99, c: 99, d: 99 }, 10, order);
    expect(r.a).toBe(1);
    expect(r.a + r.b + r.c + r.d).toBe(10);
  });
  it('largest remainder, ties to the earlier code, and the whole total is used', () => {
    const r = allocateWeighted({ a: 1, b: 1, c: 1, d: 0 }, { a: 9, b: 9, c: 9, d: 9 }, 10, order);
    expect(r).toEqual({ a: 4, b: 3, c: 3, d: 0 });
  });
  it('takes fewer than asked only when the caps run out; equal weights when none has weight', () => {
    expect(allocateWeighted({ a: 1 }, { a: 2, b: 1 }, 10, ['a', 'b'])).toEqual({ a: 2, b: 0 });
    expect(allocateWeighted({}, { a: 5, b: 5 }, 6, ['a', 'b'])).toEqual({ a: 3, b: 3 });
    expect(allocateWeighted({}, { a: 0, b: 0 }, 6, ['a', 'b'])).toEqual({ a: 0, b: 0 });
  });
});

describe('samples', () => {
  const cells = cellsOf(data);
  it('cellsOf leaves out the frame items, invalid answers and unusable tellings', () => {
    expect(cells.some((c) => c.code.startsWith('F'))).toBe(false);
    expect(cells).toHaveLength(60 * 33);
    const bad = synthetic(1);
    (bad[0].answer as Extract<FinalAnswer, { ok: true }>).elements.get('G01')!.valid = false;
    expect(cellsOf([...bad, { person_code: 'Z', answer: { ok: false, video_id: 'x', reason: 'r' } }])).toHaveLength(32);
  });
  it('E1: 150 described cells, at least 3 of every element, deterministic under the seed, a different seed gives another draw', () => {
    const s = sampleE1(cells);
    expect(s.cells).toHaveLength(CHECKS.E1.n);
    expect(s.cells.every((c) => c.status === 'described')).toBe(true);
    for (const code of NDE_ELEMENT_CODES) expect(s.cells.filter((c) => c.code === code).length, code).toBeGreaterThanOrEqual(3);
    expect(sampleE1(cells).cells.map((c) => `${c.video_id}|${c.code}`)).toEqual(s.cells.map((c) => `${c.video_id}|${c.code}`));
    expect(sampleE1(cells, 150, 3, 'other-seed').cells.map((c) => `${c.video_id}|${c.code}`)).not.toEqual(s.cells.map((c) => `${c.video_id}|${c.code}`));
    expect(new Set(s.cells.map((c) => `${c.video_id}|${c.code}`)).size).toBe(150);
  });
  it('E1 takes everything when fewer cells than asked exist', () => {
    const few = cellsOf(synthetic(3));
    const s = sampleE1(few);
    expect(s.cells).toHaveLength(few.filter((c) => c.status === 'described').length);
  });
  it('E2: 150 not_described cells, deterministic, never a described one', () => {
    const s = sampleE2(cells);
    expect(s.cells).toHaveLength(CHECKS.E2.n);
    expect(s.cells.every((c) => c.status === 'not_described')).toBe(true);
    expect(sampleE2(cells).cells.map((c) => `${c.video_id}|${c.code}`)).toEqual(s.cells.map((c) => `${c.video_id}|${c.code}`));
  });
  it('tellingRefs are opaque, unique and stable', () => {
    const r = tellingRefs(['v1', 'v2', 'v3', 'v1']);
    expect(r.size).toBe(3);
    expect([...r.values()].every((x) => /^T\d{3}$/.test(x))).toBe(true);
    expect(new Set(r.values()).size).toBe(3);
    expect([...tellingRefs(['v3', 'v2', 'v1']).entries()].sort()).toEqual([...r.entries()].sort());
  });
});

describe('the marking set', () => {
  const set = buildMarkingSet(data);
  it('has the sizes of the design and is deterministic', () => {
    expect(set.sizes).toEqual({ E1: 150, E2: 165, E3: 150, E4: 60 });       // E2: 150 "not described" answers and 15 decoys
    expect(set.decoys).toBe(15);
    expect(JSON.stringify(buildMarkingSet(data))).toBe(JSON.stringify(set));
  });
  it('blind checks (E2, E4) carry nothing of the model; E1 carries only the quote; E3 is shown after E1', () => {
    const e2 = set.items.filter((i) => i.check === 'E2'), e4 = set.items.filter((i) => i.check === 'E4');
    expect(e2).toHaveLength(165);
    for (const i of [...e2, ...e4]) {
      expect(Object.keys(i)).not.toContain('quote');
      expect(Object.keys(i)).not.toContain('model_asked');
      expect(Object.keys(i).filter((k) => !['id', 'check', 'telling', 'code', 'element', 'counts', 'question', 'answers', 'second_checker', 'vocabulary'].includes(k))).toEqual([]);
      expect(JSON.stringify({ ...i, vocabulary: undefined })).not.toMatch(/not_described|accident|"asked"|"status"|"value"/);
    }
    const e1 = set.items.filter((i) => i.check === 'E1');
    expect(e1).toHaveLength(150);
    expect(e1.every((i) => typeof i.quote === 'string' && i.quote.length > 0 && i.model_asked === undefined)).toBe(true);
    expect(set.itemsAfter).toHaveLength(150);
    expect(set.itemsAfter.every((i) => i.check === 'E3' && typeof i.model_asked === 'boolean')).toBe(true);
  });
  it('items reveal no video id or person code; the key is the only place that has them', () => {
    const text = JSON.stringify([set.items, set.itemsAfter]);
    expect(text).not.toMatch(/"v\d+"|\bv\d{1,2}\b|\bP\d+\b/);
    expect(Object.keys(set.key)).toHaveLength(150 + 165 + 150 + 60);
    expect(Object.values(set.key).every((k) => /^v\d+$/.test(k.video_id) && /^P\d+$/.test(k.person_code))).toBe(true);
    for (const i of [...set.items, ...set.itemsAfter]) expect(set.key[i.id]).toBeDefined();
  });
  it('about 20% of every check is marked by the second checker', () => {
    for (const c of ['E1', 'E2', 'E3', 'E4'] as const) {
      const all = [...set.items, ...set.itemsAfter].filter((i) => i.check === c);
      const share = all.filter((i) => i.second_checker).length / all.length;
      expect(share, c).toBeGreaterThanOrEqual(0.15);
      expect(share, c).toBeLessThanOrEqual(0.25);
    }
  });
  it('item order does not follow the checklist or the telling order', () => {
    const codes = set.items.filter((i) => i.check === 'E1').map((i) => i.code);
    expect(codes).not.toEqual([...codes].sort());
  });
});

describe('scoring marks', () => {
  const set = buildMarkingSet(data);
  const mk = (id: string, answer: string, role: Mark['marker_role'] = 'ai_marker', fields?: Mark['fields']): Mark => ({ item: id, marker_id: role, marker_role: role, answer, ...(fields ? { fields } : {}) });
  const entry = (check: 'E1' | 'E2' | 'E3'): KeyEntry => ({ check, video_id: 'v', person_code: 'P', code: 'G01', model: {} });
  it('confirmations: E1 yes, E2 no, E3 right confirm the model; cannot_tell and unmarked are neither', () => {
    expect(confirmations('E1', 'x', entry('E1'), mk('x', 'yes'))).toEqual([true]);
    expect(confirmations('E1', 'x', entry('E1'), mk('x', 'no'))).toEqual([false]);
    expect(confirmations('E2', 'x', entry('E2'), mk('x', 'no'))).toEqual([true]);
    expect(confirmations('E2', 'x', entry('E2'), mk('x', 'yes'))).toEqual([false]);
    expect(confirmations('E3', 'x', entry('E3'), mk('x', 'right'))).toEqual([true]);
    expect(confirmations('E3', 'x', entry('E3'), mk('x', 'cannot_tell'))).toEqual([null]);
    expect(confirmations('E1', 'x', entry('E1'), undefined)).toEqual([null]);
  });
  it('E4: the cause and the age are compared with the marker\'s readings; an INVALID model value is never confirmed', () => {
    const k = (m: KeyEntry['model']): KeyEntry => ({ check: 'E4', video_id: 'v', person_code: 'P', code: null, model: m });
    const good = k({ f01: 'accident', f02: '30', f01_valid: true, f02_valid: true });
    expect(confirmations('E4', 'x', good, mk('x', 'cause + age', 'ai_marker', { f01: 'Accident', f02: '31' }))).toEqual([true, false]);
    expect(confirmations('E4', 'x', good, undefined)).toEqual([null, null]);
    // the model wrote something outside the vocabulary: recorded as invalid, so even a marker who reads the same words does not confirm it
    const bad = k({ f01: 'a car crash', f02: 'thirty', f01_valid: false, f02_valid: false });
    expect(confirmations('E4', 'x', bad, mk('x', 'cause + age', 'ai_marker', { f01: 'a car crash', f02: 'thirty' }))).toEqual([false, false]);
    // "not said" from the model, marker also reads nothing said: confirmed
    expect(confirmations('E4', 'x', k({ f01: 'not said', f02: 'not said', f01_valid: true, f02_valid: true }), mk('x', 'cause + age', 'ai_marker', { f01: null, f02: 'not said' }))).toEqual([true, true]);
  });
  it('the E4 items carry the cause list and the age format; the key marks an invalid model value invalid', () => {
    const e4 = set.items.filter((i) => i.check === 'E4');
    expect(e4.every((i) => i.vocabulary!.F01.includes('cardiac arrest') && i.vocabulary!.F01.includes('not said') && /whole number/.test(i.vocabulary!.F02))).toBe(true);
    expect(e4[0].question).toMatch(/not said/);
    const bad = synthetic(1);
    const el = (bad[0].answer as Extract<FinalAnswer, { ok: true }>).elements;
    el.get('F01')!.value = 'a car crash';
    el.get('F02')!.valid = false;
    const s2 = buildMarkingSet(bad);
    const k = Object.values(s2.key).find((x) => x.check === 'E4')!;
    expect(k.model).toMatchObject({ f01: 'a car crash', f01_valid: false, f02_valid: false });
  });
  it('scores each check against the thresholds and counts the cannot-tell and unmarked items; decoys are not in the E2 score', () => {
    const marks: Mark[] = [];
    set.items.filter((i) => i.check === 'E1').forEach((i, n) => marks.push(mk(i.id, n < 144 ? 'yes' : n < 149 ? 'no' : 'cannot_tell')));
    const e2 = set.items.filter((i) => i.check === 'E2');
    const real = e2.filter((i) => !set.key[i.id].decoy), decoys = e2.filter((i) => set.key[i.id].decoy);
    expect(real).toHaveLength(150);
    expect(decoys).toHaveLength(15);
    real.slice(0, 100).forEach((i) => marks.push(mk(i.id, 'no')));
    decoys.forEach((i, n) => marks.push(mk(i.id, n < 12 ? 'yes' : 'no')));
    set.itemsAfter.forEach((i) => marks.push(mk(i.id, 'right')));
    const { results } = scoreMarks(set, marks);
    const r = Object.fromEntries(results.map((x) => [x.check, x]));
    expect(r.E1.score).toMatchObject({ n: 149, agree: 144, passes: true });       // 144/149 = 96.6% >= 95%
    expect(r.E1.cannotTell).toBe(1);
    expect(r.E2.score).toMatchObject({ n: 100, agree: 100, passes: true });
    expect(r.E2.unmarked).toBe(50);
    expect(r.E2.decoys).toEqual({ n: 15, found: 12 });
    expect(r.E3.score).toMatchObject({ n: 150, passes: true });
    expect(r.E4.score).toMatchObject({ n: 0, passes: null });
  });
  it('the second checker gives agreement and kappa on the items both marked', () => {
    const second = set.items.filter((i) => i.check === 'E1' && i.second_checker);
    const marks: Mark[] = [];
    set.items.filter((i) => i.check === 'E1').forEach((i) => marks.push(mk(i.id, 'yes')));
    second.forEach((i, n) => marks.push(mk(i.id, n === 0 ? 'no' : 'yes', 'owner')));
    const { agreement } = scoreMarks(set, marks);
    expect(agreement.E1.n).toBe(second.length);
    expect(agreement.E1.agreement).toBeCloseTo((second.length - 1) / second.length, 12);
  });
  it('E4 agreement is between the two markers\' own readings of the fields, not their agreement with the model', () => {
    const e4 = set.items.filter((i) => i.check === 'E4').slice(0, 6);
    const marks: Mark[] = [];
    // both markers disagree with the model in the same way on every item (the model says "accident"/"30" or "not said"): confirmation would agree, readings do not
    e4.forEach((i, n) => {
      marks.push(mk(i.id, 'cause + age', 'ai_marker', { f01: 'illness', f02: '40' }));
      marks.push(mk(i.id, 'cause + age', 'owner', { f01: n % 2 === 0 ? 'illness' : 'drowning', f02: '40' }));
    });
    const { agreement } = scoreMarks(set, marks);
    expect(agreement.E4.n).toBe(12);                                          // 6 items x 2 fields
    expect(agreement.E4.agreement).toBeCloseTo(9 / 12, 12);                   // f01 differs on 3 of 6, f02 never
    // had it been computed on "confirmed the model" it would be 1 (both are wrong against the model on every field they read)
  });
});

describe('marks that cannot be scored are refused', () => {
  const set = buildMarkingSet(data);
  const id1 = set.items.find((i) => i.check === 'E1')!.id;
  const mk = (over: Partial<Mark>): Mark => ({ item: id1, marker_id: 'm', marker_role: 'ai_marker', answer: 'yes', ...over });
  it('a second mark of one role for the same item, an unknown item, an unknown role and an answer outside the item\'s answers', () => {
    expect(() => validateMarks(set.key, [mk({}), mk({ answer: 'no' })])).toThrow(/second mark by ai_marker for the same item/);
    expect(() => validateMarks(set.key, [mk({ item: 'E1-999' })])).toThrow(/unknown item id/);
    expect(() => validateMarks(set.key, [mk({ marker_role: 'robot' as never })])).toThrow(/unknown marker_role "robot"/);
    expect(() => validateMarks(set.key, [mk({ answer: 'maybe' })])).toThrow(/not one of yes, no, cannot_tell/);
    expect(() => scoreMarks(set, [mk({}), mk({})])).toThrow(MarksError);
    expect(() => validateMarks(set.key, [mk({}), mk({ marker_role: 'owner' })])).not.toThrow();      // the owner may mark the same item once
  });
  it('E4 readings must use the cause list and the age format', () => {
    const e4 = set.items.find((i) => i.check === 'E4')!.id;
    const m = (fields: Mark['fields']): Mark => ({ item: e4, marker_id: 'm', marker_role: 'ai_marker', answer: 'cause + age', fields });
    expect(() => validateMarks(set.key, [m({ f01: 'a car crash', f02: '30' })])).toThrow(/f01 "a car crash" is not in the cause list/);
    expect(() => validateMarks(set.key, [m({ f01: 'accident', f02: 'about thirty' })])).toThrow(/f02 "about thirty" is not an age/);
    expect(() => validateMarks(set.key, [m({ f01: 'Accident', f02: '30-35' })])).not.toThrow();
    expect(() => validateMarks(set.key, [m({ f01: null, f02: 'not said' })])).not.toThrow();
  });
});

describe('decoys, second checkers, and the transcript the marker sees', () => {
  const cells = cellsOf(data);
  it('decoys are described cells outside the E1 sample, seeded, and recorded in the key only', () => {
    const e1 = sampleE1(cells);
    const d = sampleDecoys(cells, e1.cells);
    expect(d).toHaveLength(15);
    expect(d.every((c) => c.status === 'described')).toBe(true);
    const used = new Set(e1.cells.map((c) => `${c.video_id}|${c.code}`));
    expect(d.every((c) => !used.has(`${c.video_id}|${c.code}`))).toBe(true);
    expect(sampleDecoys(cells, e1.cells).map((c) => c.video_id + c.code)).toEqual(d.map((c) => c.video_id + c.code));
    const set = buildMarkingSet(data);
    const flagged = Object.values(set.key).filter((k) => k.decoy);
    expect(flagged).toHaveLength(15);
    expect(JSON.stringify(set.items)).not.toContain('decoy');
    expect(flagged.every((k) => k.model.status === 'described')).toBe(true);
  });
  it('never picks an E1 cell as a decoy: with too few other described cells there are fewer decoys', () => {
    const small = cellsOf(synthetic(3));
    const e1 = small.filter((c) => c.status === 'described').slice(0, 5);
    const d = sampleDecoys(small, e1);
    const used = new Set(e1.map((c) => `${c.video_id}|${c.code}`));
    expect(d.every((c) => !used.has(`${c.video_id}|${c.code}`))).toBe(true);
    const available = small.filter((c) => c.status === 'described' && !used.has(`${c.video_id}|${c.code}`)).length;
    expect(d).toHaveLength(Math.min(15, available));
    expect(sampleDecoys(small, small.filter((c) => c.status === 'described'))).toEqual([]);      // every described cell is in E1: none left
  });
  it('E2 scoring does not assume 15 decoys: with none in the key the score is the same and the decoy line reads 0 of 0', () => {
    const set = buildMarkingSet(synthetic(3));
    const keep = (id: string) => !set.key[id].decoy;
    const key = Object.fromEntries(Object.entries(set.key).filter(([id]) => keep(id)));
    const items = set.items.filter((i) => keep(i.id));
    const marks: Mark[] = items.filter((i) => key[i.id].check === 'E2').map((i) => ({ item: i.id, marker_id: 'm', marker_role: 'ai_marker' as const, answer: 'no' }));
    const r = scoreMarks({ key, items, itemsAfter: set.itemsAfter }, marks).results.find((x) => x.check === 'E2')!;
    expect(r.decoys).toEqual({ n: 0, found: 0 });
    expect(r.score.n).toBe(marks.length);
    expect(r.score.agree).toBe(marks.length);
  });
  it('an age range compares the same with or without spaces around the dash (and with an en dash)', () => {
    const set = buildMarkingSet(synthetic(4));
    const [id, entry] = Object.entries(set.key).find(([, k]) => k.check === 'E4')!;
    entry.model = { ...entry.model, f01: 'accident', f01_valid: true, f02: '30-35', f02_valid: true };
    const agree = (f02: string) => scoreMarks({ key: set.key, items: set.items, itemsAfter: set.itemsAfter }, [{ item: id, marker_id: 'm', marker_role: 'ai_marker', answer: 'cause + age', fields: { f01: 'accident', f02 } }]).results.find((r) => r.check === 'E4')!.score.agree;
    for (const f of ['30-35', '30 - 35', ' 30- 35', '30\u201335']) expect(agree(f), f).toBe(2);               // both fields agree
    expect(agree('30-36')).toBe(1);               // only the cause
    expect(() => validateMarks(set.key, [{ item: id, marker_id: 'm', marker_role: 'ai_marker', answer: 'cause + age', fields: { f01: 'accident', f02: '30 - 35' } }])).not.toThrow();
  });
  it('the second-checker share is CHECKS.secondCheckerShare (20%, rounded up) of each kind, seeded', () => {
    const ids = Array.from({ length: 150 }, (_, i) => `E1-${String(i + 1).padStart(3, '0')}`);
    expect(secondChecker(ids, 'E1').size).toBe(30);
    expect(secondChecker(ids.slice(0, 7), 'E4').size).toBe(2);
    expect([...secondChecker(ids, 'E1')]).toEqual([...secondChecker(ids, 'E1')]);
    expect(secondChecker([], 'E1').size).toBe(0);
  });
  it('markedTranscript: the whole text with the experiencer\'s passages between << and >>, so the interviewer\'s words and cut passages stay visible', () => {
    const text = 'Can you tell me what happened that night. I was in the hospital and then I floated up. Did you see a light? Yes there was a bright light. Thank you so much for telling us.';
    const nt = prepareTranscript(text);
    const a = verifyQuote('I was in the hospital and then I floated up', nt);
    const b = verifyQuote('Yes there was a bright light', nt);
    const spans = [{ start: a.offset!, endExcl: quoteEnd(a) }, { start: b.offset!, endExcl: quoteEnd(b) }];
    const out = markedTranscript(text, spans);
    expect(out).toBe('Can you tell me what happened that night. << I was in the hospital and then I floated up. >> Did you see a light? << Yes there was a bright light. >> Thank you so much for telling us.');
    expect(markedTranscript(text, null)).toBe(text);
    expect(markedTranscript(text, [])).toBe(text);
  });
});

describe('contradiction candidate rows', () => {
  it('lists the pairs behind the counts with their quotes (a review file, not a report)', () => {
    const [a, b] = synthetic(2);
    const A = a.answer as Extract<FinalAnswer, { ok: true }>, B = b.answer as Extract<FinalAnswer, { ok: true }>;
    A.elements.set('F01', { ...A.elements.get('F01')!, status: 'described', value: 'accident', quote: 'a quote about the accident here' });
    B.elements.set('F01', { ...B.elements.get('F01')!, status: 'described', value: 'illness', quote: 'a quote about the illness here' });
    const rows = candidateRows([{ kind: 'consecutive', earlier: { video_id: 'v0', answer: A }, later: { video_id: 'v1', answer: B } }]);
    expect(rows.filter((r) => r.item === 'F01')).toEqual([{ pair_kind: 'consecutive', video_id_a: 'v0', video_id_b: 'v1', item: 'F01', value_a: 'accident', value_b: 'illness', quote_a: 'a quote about the accident here', quote_b: 'a quote about the illness here' }]);
  });
});
