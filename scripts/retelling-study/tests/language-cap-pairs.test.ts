import { describe, expect, it } from 'vitest';
import { selectCapped } from '../lib/cap';
import { checkLanguage, ENGLISH_STOP_WORDS, STOPWORD_RATIO_MIN } from '../lib/language';
import { makePairs, pairId } from '../lib/pairs';
import { tokensOf } from '../lib/text';

describe('English check by stop-word ratio', () => {
  const en = 'I think that it was the day and we were going to the hospital because my mother said that I had to go';
  const es = 'Yo creo que fue el dia en que fuimos al hospital porque mi madre dijo que tenia que ir con ella para ver al medico';
  it('English text passes, Spanish text is flagged', () => {
    const e = checkLanguage(tokensOf(en));
    const s = checkLanguage(tokensOf(es));
    expect(e.flagged).toBe(false);
    expect(e.ratio).toBeGreaterThan(0.4);
    expect(s.flagged).toBe(true);
    expect(s.ratio).toBeLessThan(STOPWORD_RATIO_MIN);
  });
  it('threshold is exclusive on the low side: ratio exactly at the minimum is kept', () => {
    const tokens = ['the', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x']; // 0.1
    expect(checkLanguage(tokens, 0.1).flagged).toBe(false);
    expect(checkLanguage(tokens, 0.11).flagged).toBe(true);
  });
  it('marks borderline cases on both sides of the threshold', () => {
    const mk = (stops: number, total: number) => [...Array(stops).fill('the'), ...Array(total - stops).fill('zzz')];
    expect(checkLanguage(mk(28, 100)).borderline).toBe(true);   // 0.28, flagged
    expect(checkLanguage(mk(28, 100)).flagged).toBe(true);
    expect(checkLanguage(mk(33, 100)).borderline).toBe(true);   // 0.33, kept
    expect(checkLanguage(mk(33, 100)).flagged).toBe(false);
    expect(checkLanguage(mk(45, 100)).borderline).toBe(false);
    expect(checkLanguage(mk(5, 100)).borderline).toBe(false);
  });
  it('an empty transcript is flagged (ratio 0), not a division error', () => {
    const c = checkLanguage([]);
    expect(c.ratio).toBe(0);
    expect(c.flagged).toBe(true);
  });
  it('the list avoids words that are common in other languages', () => {
    for (const w of ['a', 'me', 'no', 'in', 'an', 'die', 'son', 'see']) expect(ENGLISH_STOP_WORDS.has(w)).toBe(false);
  });
});

const T = (id: string, day: number) => ({ video_id: id, date_ms: Date.UTC(2010, 0, 1) + day * 86400000 });

describe('cap of 4 tellings per person', () => {
  it('keeps everything for 4 or fewer, in time order', () => {
    expect(selectCapped([T('c', 30), T('a', 1), T('b', 5)], 'p', 's').map((t) => t.video_id)).toEqual(['a', 'b', 'c']);
    expect(selectCapped([T('d', 4), T('c', 3), T('b', 2), T('a', 1)], 'p', 's')).toHaveLength(4);
  });
  it('picks earliest, latest and the two closest to 1/3 and 2/3 of the span', () => {
    // days 0..99; targets at 33 and 66
    const ts = [0, 10, 31, 40, 50, 64, 80, 99].map((d) => T(`v${d}`, d));
    const sel = selectCapped(ts, 'p', 'seed').map((t) => t.video_id);
    expect(sel).toEqual(['v0', 'v31', 'v64', 'v99']);
  });
  it('is independent of input order', () => {
    const ts = [0, 10, 31, 40, 50, 64, 80, 99].map((d) => T(`v${d}`, d));
    const a = selectCapped(ts, 'p', 'seed').map((t) => t.video_id);
    const b = selectCapped([...ts].reverse(), 'p', 'seed').map((t) => t.video_id);
    expect(b).toEqual(a);
  });
  it('the two interior picks are different even if one telling is closest to both targets', () => {
    // days 0, 50, 100, 101, 102 -> span 102, targets 34 and 68; 50 is closest to both
    const ts = [0, 50, 100, 101, 102].map((d) => T(`v${d}`, d));
    const sel = selectCapped(ts, 'p', 's').map((t) => t.video_id);
    expect(new Set(sel).size).toBe(4);
    expect(sel[0]).toBe('v0');
    expect(sel[sel.length - 1]).toBe('v102');
    expect(sel).toContain('v50');
  });
  it('ties (same date) are settled by the seed: deterministic, and the seed can change the outcome', () => {
    const ts = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => T(id, 10)); // all on the same day
    const run = (seed: string) => selectCapped(ts, 'p', seed).map((t) => t.video_id).sort();
    expect(run('s1')).toEqual(run('s1'));
    expect(run('s1')).toHaveLength(4);
    const outcomes = new Set(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'].map(run).map((x) => x.join('')));
    expect(outcomes.size).toBeGreaterThan(1);
  });
  it('ties between two interior candidates at equal distance go to the lower seed rank, not the input order', () => {
    // targets for span 0..90 are 30 and 60. candidates 20 and 40 are both 10 from 30.
    const ts = [0, 20, 40, 60, 90].map((d) => T(`v${d}`, d));
    const fwd = selectCapped(ts, 'p', 'k').map((t) => t.video_id);
    const rev = selectCapped([...ts].reverse(), 'p', 'k').map((t) => t.video_id);
    expect(fwd).toEqual(rev);
    expect(fwd).toContain('v60');
    expect(fwd.filter((id) => id === 'v20' || id === 'v40')).toHaveLength(1);
  });
  it('the person key is part of the tie-break, so the cap is not the same lottery for everyone', () => {
    const ts = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => T(id, 10));
    const picks = new Set(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'].map((k) => selectCapped(ts, k, 's').map((t) => t.video_id).sort().join('')));
    expect(picks.size).toBeGreaterThan(1);
  });
});

describe('pairs (PROTOCOL section 5)', () => {
  it('no pairs for fewer than 2 tellings; one pair for 2', () => {
    expect(makePairs([])).toEqual([]);
    expect(makePairs([T('a', 1)])).toEqual([]);
    expect(makePairs([T('b', 9), T('a', 1)])).toEqual([{ a: 'a', b: 'b', kind: 'consecutive' }]);
  });
  it('3 tellings: two consecutive pairs plus first-to-last', () => {
    expect(makePairs([T('c', 30), T('a', 1), T('b', 5)])).toEqual([
      { a: 'a', b: 'b', kind: 'consecutive' },
      { a: 'b', b: 'c', kind: 'consecutive' },
      { a: 'a', b: 'c', kind: 'first_last' },
    ]);
  });
  it('4 tellings: 3 consecutive + 1 first-last = 4 pairs', () => {
    const p = makePairs([T('a', 1), T('b', 2), T('c', 3), T('d', 4)]);
    expect(p).toHaveLength(4);
    expect(p.filter((x) => x.kind === 'first_last')).toEqual([{ a: 'a', b: 'd', kind: 'first_last' }]);
  });
  it('same-day ties are ordered by video id, so the earlier telling is deterministic', () => {
    expect(makePairs([T('zz', 1), T('aa', 1)])).toEqual([{ a: 'aa', b: 'zz', kind: 'consecutive' }]);
  });
  it('pair id format', () => {
    expect(pairId('P0007', { a: 'x', b: 'y' })).toBe('P0007:x:y');
  });
});
