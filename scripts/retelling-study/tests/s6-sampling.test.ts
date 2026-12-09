import { describe, expect, it } from 'vitest';
import { seedRank } from '../lib/hash';
import { allocateStrata, rankSample, secondCheckerCount, secondCheckerIds, shuffled } from '../s6/sampling';
import { S4_MIN_PER_CODE, SEEDS } from '../s6/pilot-config';

const ids = Array.from({ length: 500 }, (_, i) => String(i + 1));
const CODES = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED'];

describe('seeded sampling', () => {
  it('takes the n smallest seeded ranks and is the same whatever order the candidates arrive in', () => {
    const a = rankSample(ids, (x) => x, SEEDS.s2, 60);
    const b = rankSample([...ids].reverse(), (x) => x, SEEDS.s2, 60);
    const c = rankSample([...ids].sort(() => 0.5 - Math.random()), (x) => x, SEEDS.s2, 60);
    expect(a).toHaveLength(60);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    const expected = [...ids].sort((x, y) => (seedRank(SEEDS.s2, x) < seedRank(SEEDS.s2, y) ? -1 : 1)).slice(0, 60);
    expect(a).toEqual(expected);
  });
  it('is stable across calls and changes with the seed; a different seed gives a different draw', () => {
    const a = rankSample(ids, (x) => x, SEEDS.s3, 100);
    expect(rankSample(ids, (x) => x, SEEDS.s3, 100)).toEqual(a);
    expect(rankSample(ids, (x) => x, SEEDS.s2, 100)).not.toEqual(a);
    expect(new Set(a).size).toBe(100);
  });
  it('a prefix property: asking for fewer gives the first of the same ranking; fewer candidates than n gives them all; duplicates count once', () => {
    const big = rankSample(ids, (x) => x, SEEDS.s2, 60);
    expect(rankSample(ids, (x) => x, SEEDS.s2, 10)).toEqual(big.slice(0, 10));
    expect(rankSample(['1', '2', '3', '3'], (x) => x, SEEDS.s2, 10)).toHaveLength(3);
    expect(rankSample([], (x) => x, SEEDS.s2, 10)).toEqual([]);
  });
  it('shuffled keeps every item and depends only on the seed', () => {
    const s = shuffled(ids, (x) => x, `${SEEDS.order}:s2_span`);
    expect([...s].sort()).toEqual([...ids].sort());
    expect(shuffled([...ids].reverse(), (x) => x, `${SEEDS.order}:s2_span`)).toEqual(s);
  });
  it('the seed strings are the recorded ones', () => {
    expect([SEEDS.s2, SEEDS.s3, SEEDS.s4]).toEqual(['rt-mark8a-s2-v1', 'rt-mark8a-s3-v1', 'rt-mark8a-s4-v1']);
  });
});

describe('S4 stratified allocation', () => {
  const counts = { CONSISTENT: 700, SIMILAR: 300, CONTRADICTORY: 14, OMITTED: 400, NEW: 350, OTHER: 5, NOT_COVERED: 90 };
  it('gives every code min(count, k) first, then shares the rest in proportion to what is left; allocates exactly 150', () => {
    const a = allocateStrata(counts, 150, S4_MIN_PER_CODE, CODES);
    expect(a.allocated).toBe(150);
    expect(Object.values(a.take).reduce((x, y) => x + y, 0)).toBe(150);
    for (const c of CODES) expect(a.floor[c]).toBe(Math.min(counts[c as keyof typeof counts], 10));
    expect(a.floor.OTHER).toBe(5);                                 // a code with fewer than k items is taken whole
    expect(a.take.OTHER).toBe(5);
    expect(a.take.CONTRADICTORY).toBeGreaterThanOrEqual(10);       // every code is covered
    for (const c of CODES) { expect(a.take[c]).toBeGreaterThanOrEqual(Math.min(counts[c as keyof typeof counts], 10)); expect(a.take[c]).toBeLessThanOrEqual(counts[c as keyof typeof counts]); }
    // proportional on the remainder: 150 - (60 + 5) = 85 slots shared over the leftovers
    const left = CODES.map((c) => counts[c as keyof typeof counts] - a.floor[c]);
    const leftSum = left.reduce((x, y) => x + y, 0);
    CODES.forEach((c, i) => expect(Math.abs(a.extra[c] - (85 * left[i]) / leftSum)).toBeLessThan(1));
    expect(Object.values(a.extra).reduce((x, y) => x + y, 0)).toBe(85);
  });
  it('is deterministic and independent of the order the counts arrive in', () => {
    const a = allocateStrata(counts, 150, 10, CODES);
    const shuffledCounts = Object.fromEntries(Object.entries(counts).reverse());
    expect(allocateStrata(shuffledCounts, 150, 10, CODES)).toEqual(a);
  });
  it('takes everything when the pool is no bigger than the total, and never exceeds a code\'s size', () => {
    const small = { CONSISTENT: 40, SIMILAR: 30, CONTRADICTORY: 3, OMITTED: 20, NEW: 15, OTHER: 2, NOT_COVERED: 10 };
    const a = allocateStrata(small, 150, 10, CODES);
    expect(a.take).toEqual(small);
    expect(a.allocated).toBe(120);
    const tight = allocateStrata({ CONSISTENT: 11, SIMILAR: 300, CONTRADICTORY: 12, OMITTED: 300, NEW: 300, OTHER: 12, NOT_COVERED: 300 }, 100, 10, CODES);
    expect(tight.allocated).toBe(100);
    expect(tight.take.CONSISTENT).toBeLessThanOrEqual(11);
  });
  it('a code with no rows gets nothing and the others fill the total; k too big for the total is refused', () => {
    const a = allocateStrata({ CONSISTENT: 400, SIMILAR: 400, CONTRADICTORY: 0, OMITTED: 400, NEW: 400, OTHER: 0, NOT_COVERED: 400 }, 150, 10, CODES);
    expect(a.take.CONTRADICTORY).toBe(0);
    expect(a.allocated).toBe(150);
    expect(() => allocateStrata({ CONSISTENT: 400, SIMILAR: 400, CONTRADICTORY: 400, OMITTED: 400, NEW: 400, OTHER: 400, NOT_COVERED: 400 }, 50, 10, CODES)).toThrow(/minimum per code/);
  });
});

describe('second checker subset', () => {
  it('is 20% of each kind rounded up, seeded, and a subset of the kind', () => {
    expect([60, 100, 150, 8, 1, 0, 11].map((n) => secondCheckerCount(n))).toEqual([12, 20, 30, 2, 1, 0, 3]);
    const refs = Array.from({ length: 150 }, (_, i) => `s4-${i}`);
    const a = secondCheckerIds(refs, SEEDS.second, 's4_change_blind');
    expect(a.size).toBe(30);
    expect([...a].every((r) => refs.includes(r))).toBe(true);
    expect(secondCheckerIds([...refs].reverse(), SEEDS.second, 's4_change_blind')).toEqual(a);
    expect([...secondCheckerIds(refs, SEEDS.second, 's2_span')].sort()).not.toEqual([...a].sort());   // the kind is part of the seed
  });
});
