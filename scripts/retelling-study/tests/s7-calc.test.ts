import { describe, expect, it } from 'vitest';
import { MARGIN_C1, MARGIN_C2 } from '../s7/config';
import { confirmatory, decideC1, decideC2 } from '../s7/confirmatory';
import { codeShares, newByOrigin, relation, relations, telling } from '../s7/exploratory';
import { confPerson, detailsIn, pairShare, shareKeyOf, tallyPair, type AlignedRow, type PersonData, type TellingData } from '../s7/model';
import { pair, person, rowsOf } from './s7-fixtures';

describe('S7 pair tally (PROTOCOL 6f), worked by hand', () => {
  // NDE: 3 consistent, 1 similar, 1 omitted, 1 new, 1 confirmed contradiction.
  const rows = rowsOf('NDE', { C: 3, S: 1, O: 1, N: 1, K: 1 });

  it('details = telling 1 + telling 2: 3x2 + 1x2 + 1 + 1 + 1x2 = 12, 6 in each telling', () => {
    expect(rows.reduce((s, r) => s + detailsIn(r), 0)).toBe(12);
    expect(rows.filter((r) => r.hasA).length).toBe(6);
    expect(rows.filter((r) => r.hasB).length).toBe(6);
    expect(tallyPair(rows, ['NDE']).details).toBe(12);
  });

  it('consistency = 2 x consistent / (details in telling 1 + details in telling 2) = 2 x 3 / 12 = 0.5 (the Dice coefficient)', () => {
    const p = pair({ C: 3, S: 1, O: 1, N: 1, K: 1 }, {});
    expect(pairShare(p, ['NDE'], 'CONSISTENT')).toBe(0.5);
    expect(pairShare(p, ['NDE'], 'CONTRADICTORY_CONFIRMED')).toBeCloseTo(2 / 12, 12);   // 2 x 1 / 12
    expect(pairShare(p, ['NDE'], 'SIMILAR')).toBeCloseTo(2 / 12, 12);
    expect(pairShare(p, ['NDE'], 'OMITTED')).toBeCloseTo(1 / 12, 12);                    // one detail per row
    expect(pairShare(p, ['NDE'], 'NEW')).toBeCloseTo(1 / 12, 12);
  });

  it('the shares of all keys add to 1', () => {
    const t = tallyPair(rowsOf('NDE', { C: 3, S: 1, K: 1, k: 1, U: 1, O: 2, N: 2, T: 1 }), ['NDE']);
    const total = Object.values(t.byKey).reduce((a, b) => a + b, 0);
    expect(total).toBe(t.details);
  });

  it('only owner-confirmed contradictions count as contradictions; the others stay in the denominator', () => {
    const t = tallyPair(rowsOf('NDE', { C: 1, K: 1, k: 1, U: 1 }), ['NDE']);
    expect(t.details).toBe(8);
    expect(t.byKey.CONTRADICTORY_CONFIRMED).toBe(2);
    expect(t.byKey.CONTRADICTORY_NOT_CONFIRMED).toBe(4);
    expect(t.byKey.CONSISTENT).toBe(2);
    const cannot: Pick<AlignedRow, 'code' | 'ruling'> = { code: 'CONTRADICTORY', ruling: 'cannot_tell' };
    expect(shareKeyOf(cannot)).toBe('CONTRADICTORY_NOT_CONFIRMED');
    expect(shareKeyOf({ code: 'CONTRADICTORY', ruling: null })).toBe('CONTRADICTORY_NOT_CONFIRMED');
  });

  it('volunteered only: a matched pair with one specific-question detail is out of the score, and a NEW detail given after a question is too', () => {
    const base = rowsOf('NDE', { C: 2, N: 1 });
    const mixedOrigin: AlignedRow = { code: 'CONSISTENT', hasA: true, hasB: true, part: 'NDE', originA: 'VOLUNTEERED', originB: 'SPECIFIC_Q', ruling: null };
    const newAsked: AlignedRow = { code: 'NEW', hasA: false, hasB: true, part: 'NDE', originA: null, originB: 'SPECIFIC_Q', ruling: null };
    const unclear: AlignedRow = { code: 'OMITTED', hasA: true, hasB: false, part: 'NDE', originA: 'UNCLEAR', originB: null, ruling: null };
    const t = tallyPair([...base, mixedOrigin, newAsked, unclear], ['NDE']);
    expect(t.details).toBe(5);                  // 2 x 2 + 1
    expect(t.rowsCounted).toBe(3);
    expect(t.rowsNotVolunteered).toBe(3);
    expect(t.byKey.CONSISTENT / t.details).toBeCloseTo(4 / 5, 12);
  });

  it('a row whose two details are in different parts is in neither part; a part without rows has no score', () => {
    const mixed: AlignedRow = { code: 'CONSISTENT', hasA: true, hasB: true, part: 'MIXED', originA: 'VOLUNTEERED', originB: 'VOLUNTEERED', ruling: null };
    const p = { ...pair({ C: 1 }, {}), rows: [...rowsOf('NDE', { C: 1 }), mixed] };
    expect(tallyPair(p.rows, ['NDE']).details).toBe(2);
    expect(tallyPair(p.rows, ['BACKSTORY']).details).toBe(0);
    expect(pairShare(p, ['BACKSTORY'], 'CONSISTENT')).toBeNull();
  });
});

describe('S7 person values (PREREGISTRATION: pairs are averaged within the person first)', () => {
  it('a pair missing volunteered details in either part gives no within-pair difference and is left out', () => {
    const p = person('x', [pair({ C: 1 }, {}), pair({ C: 1 }, { C: 1, O: 2 })]);
    const c = confPerson(p)!;
    expect(c.pairs).toBe(1);
    expect(c.consNde).toBe(1);
    expect(c.consBs).toBe(0.5);
    expect(confPerson(person('y', [pair({ C: 1 }, {})]))).toBeNull();
  });

  it('a person with two pairs: the person value is the mean of the two pair differences', () => {
    // pair 1: NDE 1.0, BS 0.5 -> +0.5 ; pair 2: NDE 0.5, BS 0.5 -> 0   => person difference 0.25
    const p = person('x', [pair({ C: 1 }, { C: 1, O: 2 }), pair({ C: 1, O: 2 }, { C: 1, O: 2 })]);
    const c = confPerson(p)!;
    expect(c.diffCons).toBeCloseTo(0.25, 12);
    expect(c.consNde).toBeCloseTo(0.75, 12);
    expect(c.consBs).toBeCloseTo(0.5, 12);
  });
});

describe('S7 confirmatory results on three people with known numbers', () => {
  // P1: NDE {C1, K1}: consistency 2/4 = .5, confirmed contradiction 2/4 = .5 ; BS {C1, O2}: .5 and 0   -> diffs 0 and +.5
  // P2: NDE {C1}: 1 and 0                                               ; BS {C1, K1}: .5 and .5 -> diffs +.5 and -.5
  // P3: NDE {C1, O2}: .5 and 0                                           ; BS {C1, O2}: .5 and 0  -> diffs 0 and 0
  const people = [
    person('P1', [pair({ C: 1, K: 1 }, { C: 1, O: 2 })]),
    person('P2', [pair({ C: 1 }, { C: 1, K: 1 })]),
    person('P3', [pair({ C: 1, O: 2 }, { C: 1, O: 2 })]),
  ];
  const { results } = confirmatory(people);

  it('C1: NDE mean 2/3, backstory mean 1/2, difference 1/6; n = 3 people and 3 pairs', () => {
    const c1 = results.c1;
    expect(c1.people).toBe(3);
    expect(c1.pairs).toBe(3);
    expect(c1.nde.estimate).toBeCloseTo(2 / 3, 12);
    expect(c1.backstory.estimate).toBeCloseTo(0.5, 12);
    expect(c1.diff.estimate).toBeCloseTo(1 / 6, 12);
  });

  it('C1 interval: per-person differences are 0, +0.5, 0, so resample means lie in {0, 1/6, 1/3, 1/2}; the percentile interval is [0, 0.5]', () => {
    expect(results.c1.diff.lo).toBe(0);
    expect(results.c1.diff.hi).toBeCloseTo(0.5, 12);
    expect(results.c1.decision).toBe('supports');          // whole interval above -5 points
  });

  it('C2: confirmed contradiction rate NDE 1/6, backstory 1/6, difference 0; the interval includes +1 point, so inconclusive', () => {
    const c2 = results.c2;
    expect(c2.nde.estimate).toBeCloseTo(1 / 6, 12);
    expect(c2.backstory.estimate).toBeCloseTo(1 / 6, 12);
    expect(c2.diff.estimate).toBeCloseTo(0, 12);
    expect(c2.diff.lo!).toBeLessThan(0);
    expect(c2.diff.hi!).toBeGreaterThan(MARGIN_C2);
    expect(c2.decision).toBe('inconclusive');
  });

  it('the result does not depend on the order the people arrive in, and the same seed repeats it exactly', () => {
    const rev = confirmatory([...people].reverse()).results;
    expect(rev.c1.diff).toEqual(results.c1.diff);
    expect(rev.c2.diff).toEqual(results.c2.diff);
    expect(confirmatory(people, 'another-seed').results.c1.diff.seed).toBe('another-seed');
  });
});

describe('S7 person weighting: a prolific teller counts once', () => {
  it('one person with 4 pairs and one with 1 pair: the mean is over 2 people, not 5 pairs', () => {
    const a = person('A', [pair({ C: 1 }, { C: 1, O: 2 })]);                                  // difference +0.5
    const b = person('B', Array.from({ length: 4 }, () => pair({ C: 1, O: 2 }, { C: 1, O: 2 })));  // difference 0 in each of 4 pairs
    const r = confirmatory([a, b]).results.c1;
    expect(r.people).toBe(2);
    expect(r.pairs).toBe(5);
    expect(r.diff.estimate).toBeCloseTo(0.25, 12);        // pooled over pairs it would be 0.5 / 5 = 0.1
  });

  it('adding more pairs to one person with the same per-pair values does not change the result', () => {
    const a = person('A', [pair({ C: 1 }, { C: 1, O: 2 })]);
    const b1 = person('B', [pair({ C: 1, O: 2 }, { C: 1, O: 2 })]);
    const b9 = person('B', Array.from({ length: 9 }, () => pair({ C: 1, O: 2 }, { C: 1, O: 2 })));
    expect(confirmatory([a, b9]).results.c1.diff).toEqual(confirmatory([a, b1]).results.c1.diff);
  });
});

describe('S7 decision rules (the preregistration wording)', () => {
  it('C1, margin -5 points: counts against only when the whole interval is below; inconclusive when it includes -5', () => {
    expect(MARGIN_C1).toBe(-0.05);
    expect(decideC1({ lo: -0.09, hi: -0.06 })).toBe('counts_against');
    expect(decideC1({ lo: -0.09, hi: -0.05 })).toBe('inconclusive');       // touches the margin
    expect(decideC1({ lo: -0.07, hi: 0.01 })).toBe('inconclusive');
    expect(decideC1({ lo: -0.05, hi: 0.02 })).toBe('inconclusive');
    expect(decideC1({ lo: -0.04, hi: 0.02 })).toBe('supports');
    expect(decideC1({ lo: null, hi: null })).toBeNull();
  });

  it('C2, margin +1 point: counts against only when the whole interval is above; inconclusive when it includes +1', () => {
    expect(MARGIN_C2).toBe(0.01);
    expect(decideC2({ lo: 0.02, hi: 0.05 })).toBe('counts_against');
    expect(decideC2({ lo: 0.01, hi: 0.05 })).toBe('inconclusive');         // touches the margin
    expect(decideC2({ lo: -0.02, hi: 0.03 })).toBe('inconclusive');
    expect(decideC2({ lo: -0.02, hi: 0.01 })).toBe('inconclusive');
    expect(decideC2({ lo: -0.02, hi: 0.005 })).toBe('supports');
  });
});

describe('S7 unconfirmed contradictions', () => {
  it('a rejected or unruled AI contradiction lowers neither the confirmed rate nor creates a consistent detail', () => {
    // one person, one pair: NDE {C1, k1}: 4 details; consistency 2/4 = .5, confirmed contradiction 0. BS {C1}: consistency 1, contradiction 0.
    const { results } = confirmatory([person('P', [pair({ C: 1, k: 1 }, { C: 1 })])]);
    expect(results.c1.nde.estimate).toBeCloseTo(0.5, 12);
    expect(results.c2.nde.estimate).toBe(0);
    const u = confirmatory([person('P', [pair({ C: 1, U: 1 }, { C: 1 })])]).results;
    expect(u.c2.nde.estimate).toBe(0);
    const k = confirmatory([person('P', [pair({ C: 1, K: 1 }, { C: 1 })])]).results;
    expect(k.c2.nde.estimate).toBeCloseTo(0.5, 12);
  });
});

describe('S7 rehearsal split (the rival explanation)', () => {
  it('splits at the median set-piece share: at or below / above; people with no known share are counted and left out', () => {
    const mk = (key: string, share: number | null) => person(key, [pair({ C: 1 }, { C: 1, O: 2 })], { setPieceShare: share });
    const { results } = confirmatory([mk('a', 0), mk('b', 0), mk('c', 0.1), mk('d', 0.3), mk('e', null)]);
    const r = results.rehearsal;
    expect(r.median).toBeCloseTo(0.05, 12);          // median of 0, 0, 0.1, 0.3
    expect(r.unknown).toBe(1);
    expect(r.below.c1.people).toBe(2);
    expect(r.above.c1.people).toBe(2);
    expect(results.c1.people).toBe(5);
  });

  it('with many people at 0 the median is 0: "below" is no repeated passages and "above" is some', () => {
    const mk = (key: string, share: number) => person(key, [pair({ C: 1 }, { C: 1 })], { setPieceShare: share });
    const r = confirmatory([mk('a', 0), mk('b', 0), mk('c', 0), mk('d', 0.2)]).results.rehearsal;
    expect(r.median).toBe(0);
    expect([r.below.c1.people, r.above.c1.people]).toEqual([3, 1]);
  });
});

describe('S7 exploratory calculations', () => {
  it('Spearman relation across people: length difference against the OMITTED share, perfectly monotone gives rho = 1', () => {
    const ppl = [0, 1, 2, 3].map((k) => person(`p${k}`, [pair({ C: 1, O: k }, { C: 1 }, { lengthDiffWords: 100 * (k + 1) })]));
    const r = relation(ppl, (_p, pr) => pr.lengthDiffWords, (_p, pr) => pairShare(pr, ['NDE', 'BACKSTORY'], 'OMITTED'), 'test');
    expect(r.people).toBe(4);
    expect(r.pairs).toBe(4);
    expect(r.rho.estimate).toBeCloseTo(1, 12);
  });

  it('a relation uses, per person, only the pairs where both variables exist (a pair without a stated date is not used)', () => {
    const ppl = [
      person('a', [pair({ C: 1 }, {}, { yearsStated: 1 }), pair({ C: 1, O: 2 }, {}, { yearsStated: null })]),
      person('b', [pair({ C: 1, O: 1 }, {}, { yearsStated: 2 })]),
      person('c', [pair({ C: 1, O: 2 }, {}, { yearsStated: 3 })]),
    ];
    const r = relation(ppl, (_p, pr) => pr.yearsStated, (_p, pr) => pairShare(pr, ['NDE'], 'CONSISTENT'), 'test');
    expect(r.people).toBe(3);
    expect(r.pairs).toBe(3);                                   // 2 pairs of person a would be 4
    expect(r.rho.estimate).toBeCloseTo(-1, 12);                // consistency 1, 2/3, 1/2 against years 1, 2, 3
  });

  it('relations(): the E2, E4 and E6 rows exist and carry n', () => {
    const ppl = [0, 1, 2, 3, 4].map((k) => person(`p${k}`, [pair({ C: 1, O: k }, { C: 2 }, { lengthDiffWords: 50 * k, yearsAll: k, yearsStated: k })], { snapshotVideos: 2 + (k % 3), setPieceShare: 0.01 * k }));
    const rows = relations(ppl);
    expect(rows.filter((r) => r.expectation === 'E2').map((r) => r.outcome).sort()).toEqual(['CONTRADICTORY_CONFIRMED', 'NEW', 'OMITTED']);
    expect(rows.filter((r) => r.expectation === 'E4').map((r) => `${r.covariate}:${r.part}`).sort()).toEqual([
      'years_between_stated:BACKSTORY', 'years_between_stated:NDE', 'years_between_upload:BACKSTORY', 'years_between_upload:NDE']);
    const e6 = rows.find((r) => r.expectation === 'E6')!;
    expect(e6.people).toBe(5);
    expect(rows.every((r) => r.people <= 5)).toBe(true);
  });

  it('E3: NEW share among later-telling details, volunteered against after a specific question, with the paired difference', () => {
    const row = (code: AlignedRow['code'], originB: string, hasA = code !== 'NEW'): AlignedRow => ({ code, hasA, hasB: true, part: 'NDE', originA: hasA ? 'VOLUNTEERED' : null, originB, ruling: null });
    // A: volunteered 2 (1 NEW) -> .5 ; specific 2 (2 NEW) -> 1 ; difference +.5
    // B: volunteered 2 (0 NEW) -> 0  ; specific 1 (0 NEW) -> 0 ; difference 0
    const A = person('A', [{ ...pair({}, {}), rows: [row('NEW', 'VOLUNTEERED'), row('CONSISTENT', 'VOLUNTEERED'), row('NEW', 'SPECIFIC_Q'), row('NEW', 'SPECIFIC_Q')] }]);
    const B = person('B', [{ ...pair({}, {}), rows: [row('CONSISTENT', 'VOLUNTEERED'), row('SIMILAR', 'VOLUNTEERED'), row('CONSISTENT', 'SPECIFIC_Q')] }]);
    const r = newByOrigin([A, B]);
    expect(r.people).toBe(2);
    expect(r.detailsVolunteered).toBe(4);
    expect(r.detailsSpecific).toBe(3);
    expect(r.volunteered.estimate).toBeCloseTo(0.25, 12);
    expect(r.specific.estimate).toBeCloseTo(0.5, 12);
    expect(r.diff.estimate).toBeCloseTo(0.25, 12);
  });

  const tl = (order: number, words: number | null, meaning: number, terms: string[] = [], cert = 0): TellingData => ({ order, experiencerWords: words, counts: { MEANING: meaning, CERTAINTY: cert, TEMPLATE_TERM: terms.length }, terms, setPieceWords: 0 });

  it('E5: change in a rate per 1,000 experiencer words, last minus first telling, and template terms first used later', () => {
    // person 1: 2 / 1000 words -> 3 / 500 words = 2 -> 6 per 1,000 (+4) ; terms [light] then [light, veil]: 1 of 2 first used later
    // person 2: 4 / 2000 -> 2 / 1000 = 2 -> 2 (0)                         ; terms [veil] then [veil]: 0 of 1
    const p1 = person('1', [], { tellings: [tl(0, 1000, 2, ['light']), tl(1, 500, 3, ['light', 'veil'])] });
    const p2 = person('2', [], { tellings: [tl(0, 2000, 4, ['veil']), tl(1, 1000, 2, ['veil'])] });
    const t = telling([p1, p2]);
    const m = t.trends.find((x) => x.code === 'MEANING')!;
    expect(m.lastMinusFirst.n).toBe(2);
    expect(m.lastMinusFirst.estimate).toBeCloseTo(2, 12);         // mean of +4 and 0
    expect(m.byOrder.map((b) => [b.order, b.interval.n, b.interval.estimate])).toEqual([[1, 2, 2], [2, 2, 4]]);
    expect(t.templateLater.people).toBe(2);
    expect(t.templateLater.shareFirstInLaterTelling.estimate).toBeCloseTo(0.25, 12);
  });

  it('E5: a telling with an unknown word count gives no rate, and a person with one telling has no last-minus-first', () => {
    const p1 = person('1', [], { tellings: [tl(0, null, 2), tl(1, 500, 3)] });
    const p2 = person('2', [], { tellings: [tl(0, 1000, 2)] });
    const m = telling([p1, p2]).trends.find((x) => x.code === 'MEANING')!;
    expect(m.lastMinusFirst.n).toBe(0);
    expect(m.lastMinusFirst.estimate).toBeNull();
  });

  it('E1: the mean shares over all codes add to 1 for each part', () => {
    const ppl: PersonData[] = [person('a', [pair({ C: 2, S: 1, K: 1, O: 1 }, { C: 1, N: 2, T: 1 })]), person('b', [pair({ C: 1, O: 3 }, { C: 3, k: 1 })])];
    const rows = codeShares(ppl);
    for (const part of ['NDE', 'BACKSTORY', 'BOTH'] as const) {
      const sum = rows.filter((r) => r.part === part).reduce((s, r) => s + (r.interval.estimate ?? 0), 0);
      expect(sum).toBeCloseTo(1, 12);
    }
  });
});
