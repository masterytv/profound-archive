import { describe, expect, it } from 'vitest';
import { wilson } from '../../book-tally/lib/stats';
import { ANALYSIS, ELEMENT_CODES, NDE_ELEMENT_CODES } from '../el/checklist';
import {
  analyse, buildPairs, contradictionCandidates, figuresOf, lengthMatched, markerAgreement, pairCounts, scoreCheck, stateOf, yearBandOf,
  type Cell, type TellingData,
} from '../el/analyze-logic';
import type { FinalAnswer, FinalElement } from '../el/logic';
import { reportMarkdown } from '../el/report';

const DAY = 86400000;
interface Spec { described?: string[]; asked?: string[]; unclear?: string[]; invalid?: string[]; values?: Record<string, string> }
function answer(video: string, s: Spec = {}): FinalAnswer {
  const elements = new Map<string, FinalElement>();
  for (const code of ELEMENT_CODES) {
    const described = s.described?.includes(code) ?? false;
    const unclear = s.unclear?.includes(code) ?? false;
    elements.set(code, {
      code, group: '', status: unclear ? 'unclear' : described ? 'described' : 'not_described', asked: described && (s.asked?.includes(code) ?? false),
      value: s.values?.[code] ?? null, valid: !(s.invalid?.includes(code) ?? false), quote: described || unclear ? 'a quote of five words' : null,
    });
  }
  return { ok: true, video_id: video, attempt: 1, input_kind: 'whole', faulty: s.invalid?.length ?? 0, elements };
}
interface Opt { gapDays?: number; lenA?: number; lenB?: number; a?: Spec; b?: Spec; third?: Spec; statedGapDays?: number }
/** A person with 2 tellings (3 with `third`). */
function person(code: string, o: Opt = {}): TellingData[] {
  const t0 = Date.UTC(2020, 0, 1);
  const mk = (n: number, at: number, words: number, spec: Spec | undefined, stated: number | null): TellingData => ({
    video_id: `${code}-${n}`, person_code: code, date_ms: at, stated_ms: stated, experiencer_words: null, words, answer: spec === undefined ? null : answer(`${code}-${n}`, spec),
  });
  const gap = (o.gapDays ?? 400) * DAY;
  const out = [mk(1, t0, o.lenA ?? 1000, o.a ?? {}, o.statedGapDays !== undefined ? t0 : null), mk(2, t0 + gap, o.lenB ?? 1000, o.b ?? {}, o.statedGapDays !== undefined ? t0 + o.statedGapDays * DAY : null)];
  if (o.third) out.push(mk(3, t0 + 2 * gap, o.lenB ?? 1000, o.third, null));
  return out;
}
const A: Spec = { described: ['G01', 'G02', 'G03', 'G04'] };
const B: Spec = { described: ['G01', 'G02', 'G05'] };
const many = (n: number, f: (i: number) => Opt, prefix = 'P') => Array.from({ length: n }, (_, i) => person(`${prefix}${i}`, f(i))).flat();
const shown = (c: Cell) => { if (c.suppressed) throw new Error('suppressed'); return c; };

describe('stateOf and pairCounts', () => {
  it('described / not described / missing; unclear and invalid are missing unless the sensitivity reading says otherwise', () => {
    const a = answer('a', { described: ['G01'], unclear: ['G02'], invalid: ['G03'] });
    expect(stateOf(a.ok ? a.elements.get('G01') : undefined)).toBe('D');
    expect(stateOf(a.ok ? a.elements.get('G04') : undefined)).toBe('N');
    expect(stateOf(a.ok ? a.elements.get('G02') : undefined)).toBe('M');
    expect(stateOf(a.ok ? a.elements.get('G02') : undefined, 'not_described')).toBe('N');
    expect(stateOf(a.ok ? a.elements.get('G03') : undefined)).toBe('M');
    expect(stateOf(undefined)).toBe('M');
  });
  it('counts DD, DN, ND, NN and missing over the codes asked about', () => {
    const e = answer('e', { described: ['G01', 'G02', 'G03'], unclear: ['G10'] });
    const l = answer('l', { described: ['G01', 'G04'], invalid: ['G11'] });
    const c = pairCounts(e, l, ['G01', 'G02', 'G03', 'G04', 'G05', 'G10', 'G11']);
    expect(c).toEqual({ DD: 1, DN: 2, ND: 1, NN: 1, missing: 2 });
    expect(pairCounts(null, l, ['G01'])).toEqual({ DD: 0, DN: 0, ND: 0, NN: 0, missing: 1 });
    expect(pairCounts({ ok: false, video_id: 'x', reason: 'r' }, l, ['G01']).missing).toBe(1);
  });
  it('volunteered-only: an element described only because a question named it leaves the pair', () => {
    const e = answer('e', { described: ['G01', 'G02'], asked: ['G01'] });
    const l = answer('l', { described: ['G01', 'G02'] });
    expect(pairCounts(e, l, ['G01', 'G02'])).toMatchObject({ DD: 2, missing: 0 });
    expect(pairCounts(e, l, ['G01', 'G02'], { volunteeredOnly: true })).toMatchObject({ DD: 1, missing: 1 });
  });
});

describe('figures: retention, additions, overlap with Wilson intervals', () => {
  const tellings = many(10, () => ({ a: A, b: B }));
  const a = analyse(tellings, { resamples: 200 });
  const all = shown(a.byKindAndSet.consecutive.all);
  it('uses 10 people x (2 described again, 2 not mentioned, 1 added, 28 in neither)', () => {
    expect(all.people).toBe(10);
    expect(all.pairs).toBe(10);
    expect(all.counts!).toEqual({ DD: 20, DN: 20, ND: 10, NN: 280, missing: 0 });
    expect(NDE_ELEMENT_CODES).toHaveLength(33);
  });
  it('retention = DD/(DD+DN), additions = ND/(DD+ND), overlap = DD/(DD+DN+ND)', () => {
    expect(all.retention).toMatchObject({ k: 20, n: 40, p: 0.5 });
    expect(all.additionShare).toMatchObject({ k: 10, n: 30 });
    expect(all.additionShare.p).toBeCloseTo(1 / 3, 12);
    expect(all.overlap).toMatchObject({ k: 20, n: 50, p: 0.4 });
    expect(all.additionsPerPair).toBe(1);
  });
  it('the Wilson interval is the book-tally one', () => {
    const w = wilson(20, 40);
    expect(all.retention.lo).toBeCloseTo(w.lo!, 12);
    expect(all.retention.hi).toBeCloseTo(w.hi!, 12);
    expect(all.retention.lo!).toBeCloseTo(0.3519, 3);
    expect(all.retention.hi!).toBeCloseTo(0.6481, 3);
    expect(all.retention.boot).not.toBeNull();     // every person has the same ratio here, so the bootstrap interval is a point
    expect(all.retention.boot!.lo).toBeCloseTo(0.5, 9);
    expect(all.retention.boot!.hi).toBeCloseTo(0.5, 9);
  });
  it('splits by element group: Greyson holds the five, the others hold none (n = 0, no interval)', () => {
    expect(shown(a.byKindAndSet.consecutive.greyson).counts!).toMatchObject({ DD: 20, DN: 20, ND: 10, NN: 110 });
    const other = shown(a.byKindAndSet.consecutive.other);
    expect(other.counts!).toMatchObject({ DD: 0, DN: 0, ND: 0, NN: 130 });
    expect(other.retention).toMatchObject({ n: 0, p: null, lo: null, boot: null });
    expect(shown(a.byKindAndSet.consecutive.distressing).counts!.NN).toBe(40);
  });
  it('is deterministic: the same input gives the same bootstrap numbers', () => {
    expect(JSON.stringify(analyse(tellings, { resamples: 200 }))).toBe(JSON.stringify(a));
  });
  it('the flow counts tellings, items and the share of described elements that were asked', () => {
    const f = analyse(many(5, () => ({ a: { described: ['G01', 'X01'], asked: ['X01'], invalid: ['G02'], unclear: ['G03'] }, b: A })), { resamples: 100 }).flow;
    expect(f).toMatchObject({ tellings: 10, withAnswer: 10, people: 5, pairs: { consecutive: 5, first_last: 0 } });
    expect(f.items.invalid).toBe(5);
    expect(f.items.unclear).toBe(5);
    expect(f.askedOfDescribed).toEqual({ k: 5, n: 5 * 2 + 5 * 4 });
  });
});

describe('pairs and kinds', () => {
  it('consecutive pairs and first_last (for 3 or more tellings) are separate and never pooled', () => {
    const t = many(5, () => ({ a: A, b: B, third: A }));
    const kinds = buildPairs(t).map((p) => p.kind);
    expect(kinds.filter((k) => k === 'consecutive')).toHaveLength(10);
    expect(kinds.filter((k) => k === 'first_last')).toHaveLength(5);
    const a = analyse(t, { resamples: 100 });
    expect(a.flow.pairs).toEqual({ consecutive: 10, first_last: 5 });
    expect(shown(a.byKindAndSet.first_last.all).counts!).toMatchObject({ DD: 20, DN: 0, ND: 0 });
    expect(shown(a.byKindAndSet.consecutive.all).counts!).toMatchObject({ DD: 20, DN: 15, ND: 15 })    // A to B: 10 / 10 / 5, B to A: 10 / 5 / 10;
  });
  it('years between: stated dates when both tellings have one, else upload dates', () => {
    const [p] = buildPairs(person('X', { gapDays: 365, statedGapDays: 3 * 365 }));
    expect(p.dateBasis).toBe('stated');
    expect(p.years).toBeCloseTo((3 * 365) / 365.25, 9);
    const [q] = buildPairs(person('Y', { gapDays: 365 }));
    expect(q.dateBasis).toBe('upload');
    expect(q.years).toBeCloseTo(365 / 365.25, 9);
  });
});

describe('length matched and year bands', () => {
  it('matched means the lengths differ by at most 20% of the longer one', () => {
    expect(lengthMatched({ lenA: 1000, lenB: 800 })).toBe(true);
    expect(lengthMatched({ lenA: 800, lenB: 1000 })).toBe(true);
    expect(lengthMatched({ lenA: 1000, lenB: 799 })).toBe(false);
    expect(lengthMatched({ lenA: 0, lenB: 0 })).toBe(false);
    expect(ANALYSIS.lengthMatchMaxShare).toBe(0.2);
  });
  it('splits the pairs into matched and the rest', () => {
    const t = many(10, (i) => ({ a: A, b: i < 5 ? B : A, lenA: 1000, lenB: i < 5 ? 900 : 600 }));
    const a = analyse(t, { resamples: 100 });
    expect(shown(a.byLength.consecutive.matched).counts!).toMatchObject({ DD: 10, DN: 10, ND: 5 });
    expect(shown(a.byLength.consecutive.other).counts!).toMatchObject({ DD: 20, DN: 0, ND: 0 });
  });
  it('band edges: 1, 3 and 7 years start the next band', () => {
    expect(yearBandOf(0.99)).toBe('under 1 year');
    expect(yearBandOf(1)).toBe('1 to under 3 years');
    expect(yearBandOf(2.99)).toBe('1 to under 3 years');
    expect(yearBandOf(3)).toBe('3 to under 7 years');
    expect(yearBandOf(7)).toBe('7 years or more');
    expect(yearBandOf(40)).toBe('7 years or more');
  });
  it('puts every pair into its band', () => {
    const t = many(10, (i) => ({ a: A, b: B, gapDays: i < 5 ? 200 : 4 * 365 }));
    const a = analyse(t, { resamples: 100 });
    expect(shown(a.byYears.consecutive['under 1 year']).pairs).toBe(5);
    expect(shown(a.byYears.consecutive['3 to under 7 years']).pairs).toBe(5);
    expect(a.byYears.consecutive['1 to under 3 years']).toMatchObject({ suppressed: true, people: 0 });
  });
});

describe('volunteered only', () => {
  it('conditions on the EARLIER telling only: an element the earlier telling gave only when asked leaves the pair', () => {
    const t = many(5, () => ({ a: { described: ['G01', 'G02', 'G03', 'G04'], asked: ['G01'] }, b: { described: ['G01', 'G02'] } }));
    const v = shown(analyse(t, { resamples: 100 }).volunteered.consecutive);
    expect(v.counts!).toMatchObject({ DD: 5, DN: 10, ND: 0, missing: 5 });
    expect(v.retention).toMatchObject({ k: 5, n: 15 });
  });
  it('a later mention that was asked still counts as retained (the later telling\'s asked is not an exclusion)', () => {
    const t = many(5, () => ({ a: { described: ['G01', 'G02'] }, b: { described: ['G01', 'G02'], asked: ['G01', 'G02'] } }));
    const v = shown(analyse(t, { resamples: 100 }).volunteered.consecutive);
    expect(v.counts!).toMatchObject({ DD: 10, DN: 0, ND: 0, missing: 0 });
    expect(v.retention).toMatchObject({ k: 10, n: 10, p: 1 });
    // the same pair read the other way round (earlier asked) leaves the element out instead
    const u = shown(analyse(many(5, () => ({ a: { described: ['G01', 'G02'], asked: ['G01', 'G02'] }, b: { described: ['G01', 'G02'] } })), { resamples: 100 }).volunteered.consecutive);
    expect(u.counts!).toMatchObject({ DD: 0, missing: 2 * 5 });
    expect(u.retention.n).toBe(0);
    // pairCounts directly
    const e = answer('e', { described: ['G01'], asked: ['G01'] }), l = answer('l', { described: ['G01'], asked: ['G01'] });
    expect(pairCounts(l, e, ['G01'], { volunteeredOnly: true }).missing).toBe(1);
    expect(pairCounts(answer('x', { described: ['G01'] }), l, ['G01'], { volunteeredOnly: true })).toMatchObject({ DD: 1, missing: 0 });
  });
});

describe('small cells are suppressed on the people behind each measure', () => {
  // 30 people have pairs; only one of them described anything, so the retention, additions and overlap of the cell all rest on that one person
  const t = [...many(29, () => ({ a: {}, b: {} }), 'N'), ...person('ONLY', { a: A, b: B })];
  const a = analyse(t, { resamples: 100 });
  it('blanks every measure of the cell and withholds the pooled counts', () => {
    const c = shown(a.byKindAndSet.consecutive.all);
    expect(c.people).toBe(30);
    for (const m of [c.retention, c.additionShare, c.overlap]) {
      expect(m).toMatchObject({ suppressed: true, people: 1, k: 0, n: 0, p: null, lo: null, hi: null, boot: null });
    }
    expect(c.counts).toBeNull();
    expect(c.additionsPerPair).toBeNull();
    const md = reportMarkdown(a, { runId: 'r', model: null, promptSha256: null, scope: null, s2RunId: null });
    expect(md).toContain('not shown (fewer than 5 people behind it)');
    expect(md).not.toMatch(/\(2\/4;|\(1\/3;|\(2\/5;/);                  // the one person's 2 of 4 retained, 1 of 3 added, 2 of 5 overlap
    expect(JSON.stringify(a.byKindAndSet.consecutive.all)).not.toMatch(/"DD":2|"k":2/);
  });
  it('shows a measure once 5 people stand behind its denominator, and each measure on its own count', () => {
    // 5 people have an earlier-described element (retention), but only 2 of them have a later one that is new (additions)
    const t2 = [
      ...many(3, () => ({ a: { described: ['G01'] }, b: { described: ['G01'] } }), 'R'),
      ...many(2, () => ({ a: { described: ['G01'] }, b: { described: ['G01', 'G05'] } }), 'S'),
      ...many(25, () => ({ a: {}, b: {} }), 'Z'),
    ];
    const c = shown(analyse(t2, { resamples: 100 }).byKindAndSet.consecutive.all);
    expect(c.people).toBe(30);
    expect(c.retention).toMatchObject({ suppressed: false, people: 5, k: 5, n: 5 });
    expect(c.additionShare).toMatchObject({ suppressed: false, people: 5 });     // the denominator is DD + ND: all 5 people have a DD
    expect(c.additionShare.k).toBe(2);
    // additions where ND exists for 2 people but DD for none of the others: the denominator people are those with DD or ND
    const t3 = [...many(2, () => ({ a: {}, b: { described: ['G05'] } }), 'N'), ...many(28, () => ({ a: {}, b: {} }), 'Z')];
    const d = shown(analyse(t3, { resamples: 100 }).byKindAndSet.consecutive.all);
    expect(d.additionShare).toMatchObject({ suppressed: true, people: 2 });
    expect(d.retention).toMatchObject({ suppressed: false, n: 0, people: 0 });
  });
  it('contradiction candidate counts are withheld when fewer than 5 people are in the compared pairs', () => {
    const base = (i: number) => ({ a: { described: ['F01'], values: { F01: 'accident' } }, b: { described: ['F01'], values: { F01: i === 0 ? 'illness' : 'accident' } } });
    const few = [...many(4, (i) => base(i), 'C'), ...many(26, () => ({ a: {}, b: {} }), 'Z')];
    const c4 = contradictionCandidates(buildPairs(few));
    expect(c4.people.F01).toBe(4);
    expect(c4.pairsCompared.F01).toBeNull();
    expect(c4.candidates.F01).toBeNull();
    expect(c4.pairsCompared.F02).toBe(0);                                          // nobody compared: 0 is shown, not hidden
    const five = [...many(5, (i) => base(i), 'C'), ...many(25, () => ({ a: {}, b: {} }), 'Z')];
    const c5 = contradictionCandidates(buildPairs(five));
    expect(c5.pairsCompared.F01).toBe(5);
    expect(c5.candidates.F01).toBe(1);
    const md = reportMarkdown(analyse(few, { resamples: 100 }), { runId: 'r', model: null, promptSha256: null, scope: null, s2RunId: null });
    expect(md).toContain('- F01: not shown (fewer than 5 people behind it)');
  });
});

describe('suppression and reporting rules', () => {
  it('a cell with fewer than 5 people is not computed', () => {
    const c = figuresOf(buildPairs(many(4, () => ({ a: A, b: B }))), NDE_ELEMENT_CODES, 'x', { resamples: 10 });
    expect(c).toEqual({ suppressed: true, people: 4, pairs: 4 });
    expect(figuresOf(buildPairs(many(5, () => ({ a: A, b: B }))), NDE_ELEMENT_CODES, 'x', { resamples: 10 }).suppressed).toBe(false);
  });
  it('tellings without a usable answer still make pairs and count as missing; the flow says why they are out', () => {
    const t = many(8, () => ({ a: A, b: B }));
    t[1] = { ...t[1], answer: { ok: false, video_id: t[1].video_id, reason: 'truncated_max_tokens' } };
    t[3] = { ...t[3], answer: null };
    const a = analyse(t, { resamples: 100 });
    expect(a.flow.withoutAnswer).toEqual({ truncated_max_tokens: 1, no_answer: 1 });
    expect(shown(a.byKindAndSet.consecutive.all).counts!.missing).toBe(66);
  });
  it('the report is aggregates only and uses none of the banned words', () => {
    const a = analyse(many(6, () => ({ a: A, b: B })), { resamples: 100 });
    const md = reportMarkdown(a, { runId: 'rt-el-pilot-x', model: 'm', promptSha256: 'ab'.repeat(32), scope: 'pilot', s2RunId: 'rt-s2-pilot-x' });
    expect(md).not.toMatch(/credible|embellish|inconsistent witness/i);
    expect(md).not.toMatch(/\bP[0-9]+-[0-9]\b|\bP[0-9]+\b/);       // no person code or video id
    expect(md).toContain('described again');
    expect(md).toContain('Wilson');
    const small = reportMarkdown(analyse(many(3, () => ({ a: A, b: B })), { resamples: 10 }), { runId: 'r', model: null, promptSha256: null, scope: null, s2RunId: null });
    expect(small).toContain('not shown (fewer than 5 people)');
  });
});

describe('element-level contradiction candidates (counts only)', () => {
  it('counts F01 / F02 values that differ and X09 here / X10 there, for a person to review', () => {
    const t = [
      ...many(5, () => ({ a: { described: ['F01', 'F02', 'X09'], values: { F01: 'accident', F02: '30' } }, b: { described: ['F01', 'F02', 'X10'], values: { F01: 'surgery or anaesthesia', F02: '30' } } }), 'A'),
      ...many(5, () => ({ a: { described: ['F01', 'F02'], values: { F01: 'accident', F02: '30' } }, b: { described: ['F01', 'F02'], values: { F01: 'accident', F02: '31' } } }), 'B'),
    ];
    const c = contradictionCandidates(buildPairs(t));
    expect(c.pairsCompared).toEqual({ F01: 10, F02: 10, 'X09/X10': 10 });
    expect(c.candidates).toEqual({ F01: 5, F02: 5, 'X09/X10': 5 });
    expect(c.people).toEqual({ F01: 10, F02: 10, 'X09/X10': 10 });
  });
});

describe('pass-check scoring', () => {
  it('share confirmed with a Wilson interval and a verdict against the threshold', () => {
    const s = scoreCheck([...Array(144).fill(true), ...Array(6).fill(false)], 0.95);
    expect(s).toMatchObject({ n: 150, agree: 144, threshold: 0.95, passes: true });
    expect(s.proportion.p).toBeCloseTo(0.96, 12);
    expect(scoreCheck([...Array(142).fill(true), ...Array(8).fill(false)], 0.95).passes).toBe(false);
    expect(scoreCheck([], 0.95)).toMatchObject({ n: 0, passes: null });
  });
  it('agreement and kappa of two markers', () => {
    const pairs = [
      ['y', 'y'], ['y', 'y'], ['n', 'n'], ['n', 'n'], ['y', 'n'], ['n', 'y'],
    ] as Array<[string, string]>;
    const r = markerAgreement(pairs);
    expect(r.n).toBe(6);
    expect(r.agreement).toBeCloseTo(4 / 6, 12);
    expect(r.kappa).toBeCloseTo(1 / 3, 12);
  });
});
