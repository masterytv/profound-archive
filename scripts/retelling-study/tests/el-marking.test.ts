import { describe, expect, it } from 'vitest';
import { CHECKS, ELEMENT_CODES, NDE_ELEMENT_CODES } from '../el/checklist';
import {
  allocateWeighted, buildMarkingSet, candidateRows, cellsOf, confirmations, sampleE1, sampleE2, scoreMarks, tellingRefs, type Mark,
} from '../el/marking-logic';
import type { FinalAnswer, FinalElement } from '../el/logic';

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
    expect(set.sizes).toEqual({ E1: 150, E2: 150, E3: 150, E4: 60 });
    expect(JSON.stringify(buildMarkingSet(data))).toBe(JSON.stringify(set));
  });
  it('blind checks (E2, E4) carry nothing of the model; E1 carries only the quote; E3 is shown after E1', () => {
    const e2 = set.items.filter((i) => i.check === 'E2'), e4 = set.items.filter((i) => i.check === 'E4');
    expect(e2).toHaveLength(150);
    for (const i of [...e2, ...e4]) {
      expect(Object.keys(i)).not.toContain('quote');
      expect(Object.keys(i)).not.toContain('model_asked');
      expect(Object.keys(i).filter((k) => !['id', 'check', 'telling', 'code', 'element', 'counts', 'question', 'answers', 'second_checker'].includes(k))).toEqual([]);
      expect(JSON.stringify(i)).not.toMatch(/not_described|accident|"asked"|"status"|"value"/);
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
    expect(Object.keys(set.key)).toHaveLength(150 * 3 + 60);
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
  it('confirmations: E1 yes, E2 no, E3 right confirm the model; cannot_tell and unmarked are neither', () => {
    const e = (check: 'E1' | 'E2' | 'E3') => ({ check, video_id: 'v', person_code: 'P', code: 'G01', model: {} });
    expect(confirmations('E1', 'x', e('E1'), mk('x', 'yes'))).toEqual([true]);
    expect(confirmations('E1', 'x', e('E1'), mk('x', 'no'))).toEqual([false]);
    expect(confirmations('E2', 'x', e('E2'), mk('x', 'no'))).toEqual([true]);
    expect(confirmations('E2', 'x', e('E2'), mk('x', 'yes'))).toEqual([false]);
    expect(confirmations('E3', 'x', e('E3'), mk('x', 'right'))).toEqual([true]);
    expect(confirmations('E3', 'x', e('E3'), mk('x', 'cannot_tell'))).toEqual([null]);
    expect(confirmations('E1', 'x', e('E1'), undefined)).toEqual([null]);
    const k = { check: 'E4' as const, video_id: 'v', person_code: 'P', code: null, model: { f01: 'accident', f02: '30' } };
    expect(confirmations('E4', 'x', k, mk('x', 'cause + age', 'ai_marker', { f01: 'Accident', f02: '31' }))).toEqual([true, false]);
    expect(confirmations('E4', 'x', k, undefined)).toEqual([null, null]);
  });
  it('scores each check against the thresholds and counts the cannot-tell and unmarked items', () => {
    const marks: Mark[] = [];
    set.items.filter((i) => i.check === 'E1').forEach((i, n) => marks.push(mk(i.id, n < 144 ? 'yes' : n < 149 ? 'no' : 'cannot_tell')));
    set.items.filter((i) => i.check === 'E2').slice(0, 100).forEach((i) => marks.push(mk(i.id, 'no')));
    set.itemsAfter.forEach((i) => marks.push(mk(i.id, 'right')));
    const { results } = scoreMarks(set, marks);
    const r = Object.fromEntries(results.map((x) => [x.check, x]));
    expect(r.E1.score).toMatchObject({ n: 149, agree: 144, passes: true });       // 144/149 = 96.6% >= 95%
    expect(r.E1.cannotTell).toBe(1);
    expect(r.E2.score).toMatchObject({ n: 100, agree: 100, passes: true });
    expect(r.E2.unmarked).toBe(50);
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
