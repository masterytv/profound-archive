import { describe, expect, it } from 'vitest';
import { dedupPerson } from '../lib/dedup';
import { DUP_JACCARD_THRESHOLD, DUP_NGRAM } from '../lib/config';
import { containment, jaccard, ngramSet, sharedExcerpt, tokensOf } from '../lib/text';
import { words } from './fakes';

const grams = (t: string) => ngramSet(tokensOf(t), DUP_NGRAM);

describe('word 8-gram sets and Jaccard', () => {
  it('builds n-grams over normalised tokens (case, punctuation, apostrophes ignored)', () => {
    const g = ngramSet(tokensOf("I didn't, I DON'T; know the thing."), 3);
    expect([...g]).toEqual(['i didnt i', 'didnt i dont', 'i dont know', 'dont know the', 'know the thing']);
  });
  it('fewer tokens than n gives an empty set', () => {
    expect(ngramSet(tokensOf('one two three'), 8).size).toBe(0);
  });
  it('identical texts score 1, disjoint texts 0, empty-vs-empty 0', () => {
    const a = grams(words('a', 30));
    expect(jaccard(a, grams(words('a', 30)))).toBe(1);
    expect(jaccard(a, grams(words('b', 30)))).toBe(0);
    expect(jaccard(new Set(), new Set())).toBe(0);
  });
  it('computes |A and B| / |A or B| exactly', () => {
    // 20 words -> 13 eight-grams. Second text shares the first 15 words (8 grams) then diverges (13 grams).
    const a = grams(words('x', 20));
    const b = grams(words('x', 15) + ' ' + words('y', 5));
    expect(a.size).toBe(13);
    expect(b.size).toBe(13);
    const inter = 8; // grams starting at positions 0..7 of the shared 15 words
    expect(jaccard(a, b)).toBeCloseTo(inter / (13 + 13 - inter), 12);
  });
  it('is symmetric', () => {
    const a = grams(words('x', 20));
    const b = grams(words('x', 12) + ' ' + words('y', 30));
    expect(jaccard(a, b)).toBe(jaccard(b, a));
  });
  it('sharedExcerpt returns the longest shared run (capped), or empty when none', () => {
    const a = tokensOf(words('p', 5) + ' ' + words('s', 20) + ' ' + words('q', 5));
    const b = tokensOf(words('r', 7) + ' ' + words('s', 20) + ' ' + words('t', 3));
    expect(sharedExcerpt(a, b, 8, 30).split(' ')).toHaveLength(20);
    expect(sharedExcerpt(a, b, 8, 10).split(' ')).toHaveLength(10);
    expect(sharedExcerpt(tokensOf(words('u', 12)), tokensOf(words('v', 12)), 8)).toBe('');
  });
});

describe('duplicate recordings: keep the earliest upload', () => {
  const D = (id: string, day: number, text: string) => ({ video_id: id, date_ms: Date.UTC(2020, 0, day), grams: grams(text) });
  const base = words('s', 60);

  it('removes the later copy and logs kept / removed / score', () => {
    const r = dedupPerson([D('late', 9, base), D('early', 2, base)], DUP_JACCARD_THRESHOLD);
    expect(r.kept).toEqual(['early']);
    expect(r.removals).toEqual([{ kept: 'early', removed: 'late', score: 1, containment: 1 }]);
  });
  it('threshold is inclusive: a score of exactly 0.50 is a duplicate, just below is not', () => {
    // Build sets with a known score: 10 shared grams of 20 total (union) -> 0.5. Use raw sets.
    const mk = (n: number, tag: string) => new Set(Array.from({ length: n }, (_, i) => `${tag}${i}`));
    const shared = mk(10, 's');
    const a = new Set([...shared, ...mk(5, 'a')]);   // 15
    const b = new Set([...shared, ...mk(5, 'b')]);   // 15 -> inter 10, union 20 -> 0.5
    expect(jaccard(a, b)).toBe(0.5);
    const at = dedupPerson([{ video_id: 'a', date_ms: 1, grams: a }, { video_id: 'b', date_ms: 2, grams: b }], 0.5);
    expect(at.removals).toHaveLength(1);
    const c = new Set([...shared, ...mk(6, 'c')]);   // 16 -> union 21 -> 0.476
    const below = dedupPerson([{ video_id: 'a', date_ms: 1, grams: a }, { video_id: 'c', date_ms: 2, grams: c }], 0.5);
    expect(below.removals).toHaveLength(0);
    expect(below.kept).toEqual(['a', 'c']);
  });
  it('different interviews are both kept', () => {
    const r = dedupPerson([D('a', 1, words('a', 60)), D('b', 2, words('b', 60))], 0.5);
    expect(r.kept).toEqual(['a', 'b']);
    expect(r.removals).toEqual([]);
  });
  it('earliest of a cluster of three survives regardless of input order; ties on date go to the lower id', () => {
    const r = dedupPerson([D('v3', 5, base), D('v1', 1, base), D('v2', 3, base)], 0.5);
    expect(r.kept).toEqual(['v1']);
    expect(r.removals.map((x) => x.removed).sort()).toEqual(['v2', 'v3']);
    const tie = dedupPerson([D('zz', 1, base), D('aa', 1, base)], 0.5);
    expect(tie.kept).toEqual(['aa']);
  });
  it('compares only against kept videos: a chain A~B, B~C with A not like C keeps A and C', () => {
    const w = words('w', 180);
    const toks = w.split(' ');
    const A = toks.slice(0, 120).join(' ');
    const B = toks.slice(30, 150).join(' ');
    const C = toks.slice(60, 180).join(' ');
    const sAB = jaccard(grams(A), grams(B));
    const sBC = jaccard(grams(B), grams(C));
    const sAC = jaccard(grams(A), grams(C));
    expect(sAB).toBeGreaterThanOrEqual(0.5);
    expect(sBC).toBeGreaterThanOrEqual(0.5);
    expect(sAC).toBeLessThan(0.5);
    const r = dedupPerson([D('A', 1, A), D('B', 2, B), D('C', 3, C)], 0.5);
    expect(r.kept).toEqual(['A', 'C']);
    expect(r.removals).toEqual([{ kept: 'A', removed: 'B', score: sAB, containment: containment(grams(A), grams(B)) }]);
  });
});
