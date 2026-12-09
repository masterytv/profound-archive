import { describe, expect, it } from 'vitest';
import { BOOTSTRAP_RESAMPLES, BOOTSTRAP_SEED } from '../s7/config';
import { bootstrapMean, bootstrapStat, mean, median, pearson, quantileSorted, ranks, spearman } from '../s7/stats';

describe('S7 stats: hand-checked values', () => {
  it('mean and median', () => {
    expect(mean([1, 2, 3, 6])).toBe(3);
    expect(mean([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it('quantile interpolates between order statistics (R type 7)', () => {
    const s = [0, 10, 20, 30, 40];
    expect(quantileSorted(s, 0)).toBe(0);
    expect(quantileSorted(s, 1)).toBe(40);
    expect(quantileSorted(s, 0.5)).toBe(20);
    expect(quantileSorted(s, 0.125)).toBe(5);      // position 0.5 between 0 and 10
    expect(() => quantileSorted([], 0.5)).toThrow();
    expect(() => quantileSorted(s, 1.5)).toThrow();
  });

  it('ranks give ties the average rank', () => {
    expect(ranks([10, 20, 20, 30])).toEqual([1, 2.5, 2.5, 4]);
    expect(ranks([3, 3, 3])).toEqual([2, 2, 2]);
  });

  it('Spearman: 1 - 6 * sum d^2 / (n (n^2 - 1)) on a small case, and monotone / reversed / constant', () => {
    // ranks of y against x: d = 0, -1, 1, 0 -> sum d^2 = 2 -> 1 - 12 / 60 = 0.8
    expect(spearman([1, 2, 3, 4], [1, 3, 2, 4])).toBeCloseTo(0.8, 12);
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 400])).toBeCloseTo(1, 12);
    expect(spearman([1, 2, 3, 4], [9, 7, 5, 3])).toBeCloseTo(-1, 12);
    expect(spearman([1, 2, 3], [5, 5, 5])).toBeNull();
    expect(spearman([1], [1])).toBeNull();
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 12);
    expect(() => pearson([1], [1, 2])).toThrow();
  });
});

describe('S7 bootstrap: seeded, deterministic, over people', () => {
  const values = [0.1, 0.4, -0.2, 0.0, 0.3, 0.25, -0.05];

  it('defaults are the recorded ones: 2,000 resamples, a recorded seed string', () => {
    expect(BOOTSTRAP_RESAMPLES).toBe(2000);
    expect(BOOTSTRAP_SEED).toMatch(/^rt-s7-/);
    const i = bootstrapMean(values, { label: 'x' });
    expect(i.resamples).toBe(2000);
    expect(i.validResamples).toBe(2000);
    expect(i.seed).toBe(BOOTSTRAP_SEED);
    expect(i.n).toBe(7);
  });

  it('the same seed and label give the identical interval; a different seed or label gives a different one', () => {
    const a = bootstrapMean(values, { label: 'x', seed: 's1' });
    const b = bootstrapMean(values, { label: 'x', seed: 's1' });
    expect(b).toEqual(a);
    expect(bootstrapMean(values, { label: 'x', seed: 's2' }).lo).not.toBe(a.lo);
    expect(bootstrapMean(values, { label: 'y', seed: 's1' }).lo).not.toBe(a.lo);
  });

  it('the estimate is the plain mean of the people, and the interval brackets it', () => {
    const i = bootstrapMean(values, { label: 'x' });
    expect(i.estimate).toBeCloseTo(mean(values)!, 12);
    expect(i.lo!).toBeLessThanOrEqual(i.estimate!);
    expect(i.hi!).toBeGreaterThanOrEqual(i.estimate!);
    expect(i.lo!).toBeGreaterThanOrEqual(Math.min(...values));
    expect(i.hi!).toBeLessThanOrEqual(Math.max(...values));
  });

  it('everyone equal: the interval collapses to that value; nobody: nulls; one person: a zero-width interval', () => {
    const same = bootstrapMean([0.2, 0.2, 0.2], { label: 'x' });
    for (const v of [same.lo, same.estimate, same.hi]) expect(v).toBeCloseTo(0.2, 12);
    const none = bootstrapMean([], { label: 'x' });
    expect([none.n, none.estimate, none.lo, none.hi]).toEqual([0, null, null, null]);
    const one = bootstrapMean([0.7], { label: 'x' });
    expect([one.n, one.lo, one.hi]).toEqual([1, 0.7, 0.7]);
  });

  it('hand-checkable: two people at 0 and 1 can only give resample means 0, 0.5 and 1', () => {
    const i = bootstrapStat([0, 1], (s) => mean([...s]), { label: 'two' });
    expect(i.estimate).toBe(0.5);
    // P(mean = 0) = P(mean = 1) = 1/4 > 2.5%, so the 2.5th and 97.5th percentiles are exactly 0 and 1
    expect(i.lo).toBe(0);
    expect(i.hi).toBe(1);
  });

  it('a statistic that is undefined in a resample is skipped and counted (a correlation with a constant sample)', () => {
    const units = [{ x: 1, y: 1 }, { x: 2, y: 2 }];
    const i = bootstrapStat(units, (s) => spearman(s.map((u) => u.x), s.map((u) => u.y)), { label: 'rho' });
    expect(i.estimate).toBeCloseTo(1, 12);
    // a resample that draws the same person twice has no variance: about half the resamples are undefined
    expect(i.validResamples).toBeGreaterThan(0);
    expect(i.validResamples).toBeLessThan(2000);
  });
});
