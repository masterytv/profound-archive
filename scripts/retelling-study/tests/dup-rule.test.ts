import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  DUP_COVERAGE_MIN, DUP_LONG_RUN_MIN, DUP_MIN_BLOCK, DUP_SKIP_WORDS, MIN_TELLING_WORDS,
} from '../lib/config';
import { matchingBlocks, mergeAdjacent, type Block } from '../lib/difflib';
import {
  alignSkipped, alignTokens, DEFAULT_DUP_RULE, dedupPerson, isSameRecording, prefilterPasses, prepareDocs, type DupCandidate,
} from '../lib/dedup';
import { dupTokens } from '../lib/text';

interface Fixtures {
  skip: number;
  min_block: number;
  blocks: Array<{ name: string; a: string[]; b: string[]; blocks: number[][] }>;
  merge: Array<{ raw: number[][]; merged: number[][] }>;
  tokens: Array<{ text: string; tokens: string[] }>;
  rule: Array<{ name: string; text_a: string; text_b: string; words_a: number; words_b: number; coverage: number; longest: number; same: boolean }>;
}
// Expected values come from running Python difflib (tests/fixtures/make_difflib_fixtures.py).
const FX: Fixtures = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'difflib_fixtures.json'), 'utf8'));
const asTriples = (bl: Block[]) => bl.map((b) => [b.i, b.j, b.size]);

describe('frozen constants (PROTOCOL section 13, 2026-12-07)', () => {
  it('has the values the owner chose', () => {
    expect([DUP_SKIP_WORDS, DUP_MIN_BLOCK, DUP_COVERAGE_MIN, DUP_LONG_RUN_MIN, MIN_TELLING_WORDS]).toEqual([500, 5, 0.27, 50, 1000]);
    expect(DEFAULT_DUP_RULE).toEqual({ skipWords: 500, minBlock: 5, coverageMin: 0.27, longRunMin: 50 });
    expect(FX.skip).toBe(DUP_SKIP_WORDS);
    expect(FX.min_block).toBe(DUP_MIN_BLOCK);
  });
});

describe('dupTokens (the calibration tokenizer)', () => {
  it('equals the Python tokenizer on every fixture string', () => {
    expect(FX.tokens.length).toBeGreaterThan(10);
    for (const c of FX.tokens) expect(dupTokens(c.text), JSON.stringify(c.text)).toEqual(c.tokens);
  });
  it('spot checks: apostrophes stay, non-ASCII is dropped (not split), digits count, empty gives []', () => {
    expect(dupTokens("I didn't, I DON'T; know.")).toEqual(['i', "didn't", 'i', "don't", 'know']);
    expect(dupTokens('café naïve')).toEqual(['cafe', 'naive']);
    expect(dupTokens('didn’t')).toEqual(['didnt']);
    expect(dupTokens('2026-12-07 and 3.14')).toEqual(['2026', '12', '07', 'and', '3', '14']);
    expect(dupTokens('')).toEqual([]);
    expect(dupTokens('中文 ...')).toEqual([]);
  });
});

describe('difflib port: identical to Python SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks()', () => {
  it('matches every fixture block for block, sentinel included', () => {
    expect(FX.blocks.length).toBeGreaterThan(70);
    for (const c of FX.blocks) expect(asTriples(matchingBlocks(c.a, c.b)), c.name).toEqual(c.blocks);
  });
  it('covers the tricky cases explicitly (empty inputs, repeated words, ties)', () => {
    const names = new Set(FX.blocks.map((c) => c.name));
    for (const n of ['both_empty', 'a_empty', 'b_empty', 'repeated_words', 'repeated_words_2', 'tie_earliest_i', 'tie_earliest_j', 'tie_two_equal_runs', 'stutter']) expect(names.has(n), n).toBe(true);
    expect(asTriples(matchingBlocks([], []))).toEqual([[0, 0, 0]]);
    expect(asTriples(matchingBlocks(['x'], []))).toEqual([[1, 0, 0]]);
    // tie: two equal longest runs -> the one starting earliest in a, then earliest in b
    expect(asTriples(matchingBlocks([...'xyzqxyz'], [...'xyz']))).toEqual([[0, 0, 3], [7, 3, 0]]);
    expect(asTriples(matchingBlocks([...'abXcd'], [...'cdYab']))).toEqual([[0, 3, 2], [5, 5, 0]]);
  });
  it('works on numbers as well as strings', () => {
    const a = [1, 2, 3, 4, 5, 9, 9, 1, 2, 3];
    const b = [9, 1, 2, 3, 4, 5, 7, 1, 2, 3];
    expect(asTriples(matchingBlocks(a, b))).toEqual(asTriples(matchingBlocks(a.map(String), b.map(String))));
    expect(matchingBlocks(Int32Array.from(a), Int32Array.from(b))).toEqual(matchingBlocks(a, b));
  });
  it('the adjacent-block merge equals the CPython loop on the fixture lists', () => {
    for (const c of FX.merge) expect(asTriples(mergeAdjacent(c.raw.map(([i, j, size]) => ({ i, j, size })))), JSON.stringify(c.raw)).toEqual(c.merged);
    // touching in both sequences merges; touching in one only does not
    expect(asTriples(mergeAdjacent([{ i: 0, j: 0, size: 3 }, { i: 3, j: 3, size: 2 }]))).toEqual([[0, 0, 5]]);
    expect(asTriples(mergeAdjacent([{ i: 0, j: 0, size: 3 }, { i: 3, j: 4, size: 2 }]))).toEqual([[0, 0, 3], [3, 4, 2]]);
  });
  it('is deterministic and does not carry state between calls (reused work arrays are cleared)', () => {
    const c = FX.blocks.find((x) => x.name.startsWith('random_8'))!;
    const first = matchingBlocks(c.a, c.b);
    matchingBlocks(['a', 'a', 'a'], ['a', 'a']);
    expect(matchingBlocks(c.a, c.b)).toEqual(first);
  });
});

describe('the rule on synthetic transcripts (expected values from the Python calibration code)', () => {
  it('coverage, longest run and the decision agree with Python on every case', () => {
    expect(FX.rule.length).toBeGreaterThanOrEqual(12);
    for (const c of FX.rule) {
      const ta = dupTokens(c.text_a), tb = dupTokens(c.text_b);
      expect(ta.length, c.name).toBe(c.words_a);
      expect(tb.length, c.name).toBe(c.words_b);
      const al = alignTokens(ta, tb);
      expect(al.longestRun, c.name).toBe(c.longest);
      expect(al.coverage, c.name).toBe(c.coverage);          // same float arithmetic: sum / min, no rounding
      expect(isSameRecording(al), c.name).toBe(c.same);
    }
  });
  it('thresholds are inclusive: coverage exactly 0.27 and a run of exactly 50 are same recordings; 161/600 and a run of 49 are not', () => {
    const by = Object.fromEntries(FX.rule.map((c) => [c.name, c]));
    expect(by.boundary_coverage_exactly_027.coverage).toBe(0.27);
    expect(by.boundary_coverage_exactly_027.same).toBe(true);
    expect(by.coverage_just_under_027.same).toBe(false);
    expect(by.run_exactly_50.longest).toBe(50);
    expect(by.run_exactly_50.same).toBe(true);
    expect(by.run_exactly_49.same).toBe(false);
  });
  it('a shared intro, a clip inside a longer interview, and both conditions being needed', () => {
    const by = Object.fromEntries(FX.rule.map((c) => [c.name, c]));
    expect(by.shared_intro_only.same).toBe(false);            // the first 500 words are skipped
    expect(by.clip_inside_long.same).toBe(true);              // coverage is against the shorter transcript
    expect(by.many_short_runs_no_long_run.coverage).toBeGreaterThan(0.27);
    expect(by.many_short_runs_no_long_run.same).toBe(false);  // coverage alone is not enough
    expect(by.stutter_plus_run.longest).toBeGreaterThanOrEqual(50);
    expect(by.stutter_plus_run.same).toBe(false);             // a long run alone is not enough
  });
  it('alignSkipped counts only blocks of >= minBlock and handles empty sequences', () => {
    expect(alignSkipped([], [], 5)).toMatchObject({ coverage: 0, longestRun: 0, matched: 0, shorter: 0 });
    const a = [...'abcdeXfghijYk'], b = [...'abcdeZfghijWk'];
    expect(alignSkipped(a, b, 5)).toMatchObject({ matched: 10, longestRun: 5, shorter: 13 });
    expect(alignSkipped(a, b, 6)).toMatchObject({ matched: 0, longestRun: 0 });
  });
});

// ---- pre-filter ----------------------------------------------------------------------------------

/** Small deterministic PRNG (mulberry32). */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

describe('lossless pre-filter: a pair that fails it can never be a same recording', () => {
  // small skip so that thousands of random pairs run quickly; the argument does not depend on the skip length
  const rule = { ...DEFAULT_DUP_RULE, skipWords: 20 };
  function randomPair(rnd: () => number): [string[], string[]] {
    const vocab = 3 + Math.floor(rnd() * 40);                 // tiny vocabularies give many accidental 8-grams and runs
    const tok = (n: number) => Array.from({ length: n }, () => `w${Math.floor(rnd() * vocab)}`);
    const uniq = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag}${i}`);
    const pieces: Array<[string[], string[]]> = [];
    const nShared = Math.floor(rnd() * 5);
    for (let k = 0; k < nShared; k++) {
      const len = 25 + Math.floor(rnd() * 50);                 // runs straddling the 50-word line
      const run = Array.from({ length: len }, () => `s${Math.floor(rnd() * 5000)}`);
      pieces.push([run, run]);
    }
    const a: string[] = tok(20), b: string[] = tok(20);
    for (const [ra, rb] of pieces) {
      const noiseA = rnd() < 0.5 ? tok(Math.floor(rnd() * 80)) : uniq(Math.floor(rnd() * 80), `a${a.length}_`);
      const noiseB = rnd() < 0.5 ? tok(Math.floor(rnd() * 80)) : uniq(Math.floor(rnd() * 80), `b${b.length}_`);
      a.push(...noiseA, ...ra); b.push(...noiseB, ...rb);
    }
    a.push(...tok(Math.floor(rnd() * 150))); b.push(...tok(Math.floor(rnd() * 150)));
    return [a, b];
  }

  it('over 600 random pairs: not passing the pre-filter implies not same, in both directions; passing is never wrong the other way', () => {
    const rnd = prng(12345);
    let same = 0, filtered = 0, passedNotSame = 0;
    for (let n = 0; n < 600; n++) {
      const [a, b] = randomPair(rnd);
      const [da, db] = prepareDocs([{ video_id: 'a', date_ms: 0, tokens: a }, { video_id: 'b', date_ms: 1, tokens: b }], rule);
      const al = alignTokens(a, b, rule);
      const isSame = isSameRecording(al, rule);
      const pass = prefilterPasses(da, db, rule.longRunMin);
      const passRev = prefilterPasses(db, da, rule.longRunMin);
      if (isSame) { same++; expect(pass, `pair ${n}`).toBe(true); expect(passRev, `pair ${n} reversed`).toBe(true); }
      if (!pass) { filtered++; expect(isSame, `pair ${n}`).toBe(false); expect(al.longestRun, `pair ${n}`).toBeLessThan(rule.longRunMin); }
      if (pass && !isSame) passedNotSame++;
      // the general statement behind it: a run of L tokens needs L - 7 consecutive hits
      for (const floor of [8, 20, 30]) if (al.longestRun >= floor) expect(prefilterPasses(da, db, floor), `pair ${n} floor ${floor}`).toBe(true);
    }
    // the test is not vacuous: it saw same pairs, filtered pairs, and pairs that pass the filter but are not same
    expect(same).toBeGreaterThan(20);
    expect(filtered).toBeGreaterThan(100);
    expect(passedNotSame).toBeGreaterThan(0);
  });
  it('passes a pair with a run of exactly 50 and fails one whose longest run is 49 (43 consecutive 8-gram hits needed)', () => {
    const u = (n: number, t: string) => Array.from({ length: n }, (_, i) => `${t}${i}`);
    const run = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`);
    const mk = (n: number) => prepareDocs([{ video_id: 'a', date_ms: 0, tokens: [...u(30, 'p'), ...run(n), ...u(30, 'q')] }, { video_id: 'b', date_ms: 1, tokens: [...u(30, 'x'), ...run(n), ...u(30, 'y')] }], { ...DEFAULT_DUP_RULE, skipWords: 0 });
    const [a50, b50] = mk(50), [a49, b49] = mk(49);
    expect(prefilterPasses(a50, b50)).toBe(true);
    expect(prefilterPasses(a49, b49)).toBe(false);
    expect(prefilterPasses(a49, b49, 49)).toBe(true);
  });
  it('lets everything through when the floor is shorter than one 8-gram (the argument gives nothing there)', () => {
    const [x, y] = prepareDocs([{ video_id: 'a', date_ms: 0, tokens: ['a', 'b', 'c'] }, { video_id: 'b', date_ms: 1, tokens: ['a', 'b', 'c'] }], { ...DEFAULT_DUP_RULE, skipWords: 0 });
    expect(prefilterPasses(x, y, 7)).toBe(true);
    expect(prefilterPasses(x, y, 8)).toBe(false);
  });
});

// ---- dedupPerson ----------------------------------------------------------------------------------

describe('dedupPerson: earliest upload kept', () => {
  const rule = { ...DEFAULT_DUP_RULE, skipWords: 10 };
  const seq = (tag: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => `${tag}${from + i}`);
  const D = (id: string, day: number, tokens: string[]): DupCandidate => ({ video_id: id, date_ms: Date.UTC(2020, 0, day), tokens });
  const base = seq('s', 200);

  it('removes the later copy and logs kept, removed, coverage, longest run and word counts', () => {
    const r = dedupPerson([D('late', 9, base), D('early', 2, base)], rule, { personCode: 'P1' });
    expect(r.kept).toEqual(['early']);
    expect(r.removals).toEqual([{ kept: 'early', removed: 'late', coverage: 1, longest_run: 190, words_kept: 200, words_removed: 200, group_size: 2, linked_via: [], evidence_with: 'early' }]);
    expect(r.groups).toEqual([{ kept: 'early', members: ['early', 'late'], chain: false, indirect: 0 }]);
    expect(r.pairs).toEqual([{ person_code: 'P1', a: 'early', b: 'late', coverage: 1, longest_run: 190, words_a: 200, words_b: 200, same: true }]);
  });
  it('different interviews are both kept and are not even scored (they fail the pre-filter)', () => {
    const r = dedupPerson([D('a', 1, seq('a', 200)), D('b', 2, seq('b', 200))], rule);
    expect(r.kept).toEqual(['a', 'b']);
    expect(r.removals).toEqual([]);
    expect(r.pairs).toEqual([]);
  });
  it('a clip cut from a longer interview is the same recording; the earlier upload is kept whichever is longer', () => {
    const long = seq('L', 600);
    const clip = ['intro1', 'intro2', ...long.slice(100, 300)];
    const early = dedupPerson([D('long', 1, long), D('clip', 5, clip)], rule);
    expect(early.kept).toEqual(['long']);
    const late = dedupPerson([D('clip', 1, clip), D('long', 5, long)], rule);
    expect(late.kept).toEqual(['clip']);
  });
  it('needs BOTH conditions: enough coverage with only short runs, or a long run with too little coverage, is kept', () => {
    // 12 runs of 30 words in 600 skipped words of fresh filler: coverage 0.6 but no run of 50
    const fill = (tag: string, n: number) => seq(tag, n);
    const shortRuns = Array.from({ length: 12 }, (_, i) => seq(`r${i}_`, 30));
    const build = (tag: string) => [...seq('pre', 10), ...shortRuns.flatMap((r, i) => [...fill(`${tag}f${i}_`, 20), ...r])];
    const r1 = dedupPerson([D('a', 1, build('a')), D('b', 2, build('b'))], rule);
    expect(r1.removals).toEqual([]);
    expect(r1.pairs).toHaveLength(0);         // longest run 30 < 43 consecutive hits needed: filtered out
    // one run of 60 inside 600 skipped words: coverage 0.1
    const lone = seq('lone', 60);
    const x = [...seq('pre', 10), ...seq('xa', 270), ...lone, ...seq('xb', 270)];
    const y = [...seq('pre', 10), ...seq('ya', 270), ...lone, ...seq('yb', 270)];
    const r2 = dedupPerson([D('a', 1, x), D('b', 2, y)], rule);
    expect(r2.removals).toEqual([]);
    expect(r2.pairs).toHaveLength(1);
    expect(r2.pairs[0]).toMatchObject({ longest_run: 60, same: false });
    expect(r2.pairs[0].coverage).toBeCloseTo(60 / 600, 12);
  });
  it('earliest of a cluster of three survives regardless of input order; ties on date go to the lower id', () => {
    const r = dedupPerson([D('v3', 5, base), D('v1', 1, base), D('v2', 3, base)], rule);
    expect(r.kept).toEqual(['v1']);
    expect(r.removals.map((x) => x.removed).sort()).toEqual(['v2', 'v3']);
    expect(dedupPerson([D('zz', 1, base), D('aa', 1, base)], rule).kept).toEqual(['aa']);
  });
  // A chain of windows over one long text: neighbouring windows overlap, windows two apart do not.
  const w = seq('w', 2000);
  const win = (k: number) => w.slice(k * 120, k * 120 + 200);          // window k covers w[120k, 120k+200): overlap with k+1 is 80 words, with k+2 none
  const ids = ['A', 'B', 'C', 'D', 'E'];
  const chainVideos = (n: number, days: number[]) => ids.slice(0, n).map((id, k) => D(id, days[k], win(k)));
  const permutations = <T,>(xs: T[]): T[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));

  it('chains are one recording: A~B, B~C with A not like C keeps only the earliest (A); C is removed via B', () => {
    const r = dedupPerson(chainVideos(3, [1, 2, 3]), rule);
    const ab = r.pairs.find((p) => p.a === 'A' && p.b === 'B')!;
    const bc = r.pairs.find((p) => p.a === 'B' && p.b === 'C')!;
    expect(ab.same).toBe(true);
    expect(bc.same).toBe(true);
    expect(r.pairs.find((p) => p.a === 'A' && p.b === 'C')).toBeUndefined();   // no overlap at all
    expect(r.kept).toEqual(['A']);
    expect(r.removals).toEqual([
      { kept: 'A', removed: 'B', coverage: ab.coverage, longest_run: ab.longest_run, words_kept: 200, words_removed: 200, group_size: 3, linked_via: [], evidence_with: 'A' },
      { kept: 'A', removed: 'C', coverage: bc.coverage, longest_run: bc.longest_run, words_kept: 200, words_removed: 200, group_size: 3, linked_via: ['B'], evidence_with: 'B' },
    ]);
    expect(r.groups).toEqual([{ kept: 'A', members: ['A', 'B', 'C'], chain: true, indirect: 1 }]);
  });
  it('the earliest video matching both others (B!~C) is still one group: a chain with the kept video in the middle, nobody linked indirectly', () => {
    // A~B and A~C but B and C overlap nothing: B-A-C is a chain with the kept video in the middle
    const a = seq('x', 300);
    const r = dedupPerson([D('A', 1, a.slice(0, 300)), D('B', 2, [...seq('hh', 10), ...a.slice(10, 150), ...seq('b', 100)]), D('C', 3, [...seq('hh', 10), ...seq('c', 100), ...a.slice(160, 300)])], rule);
    expect(r.kept).toEqual(['A']);
    expect(r.groups).toEqual([{ kept: 'A', members: ['A', 'B', 'C'], chain: true, indirect: 0 }]);
    expect(r.removals.map((x) => x.linked_via)).toEqual([[], []]);
  });
  it('groups of 4 and 5 in a line: one video kept, linked_via runs from the kept video to the removed one', () => {
    const r4 = dedupPerson(chainVideos(4, [1, 2, 3, 4]), rule);
    expect(r4.kept).toEqual(['A']);
    expect(r4.groups).toEqual([{ kept: 'A', members: ['A', 'B', 'C', 'D'], chain: true, indirect: 2 }]);
    expect(r4.removals.map((x) => [x.removed, x.linked_via, x.evidence_with, x.group_size])).toEqual([['B', [], 'A', 4], ['C', ['B'], 'B', 4], ['D', ['B', 'C'], 'C', 4]]);
    const r5 = dedupPerson(chainVideos(5, [1, 2, 3, 4, 5]), rule);
    expect(r5.kept).toEqual(['A']);
    expect(r5.removals.map((x) => [x.removed, x.linked_via])).toEqual([['B', []], ['C', ['B']], ['D', ['B', 'C']], ['E', ['B', 'C', 'D']]]);
  });
  it('the earliest upload may be in the middle of the chain: it is kept, both ends are removed', () => {
    // upload order C < B < D < A < E, chain order A-B-C-D-E: the earliest (C) sits in the middle
    const r = dedupPerson(ids.map((id, k) => D(id, [4, 2, 1, 3, 5][k], win(k))), rule);
    expect(r.kept).toEqual(['C']);
    expect(r.groups).toEqual([{ kept: 'C', members: ['C', 'B', 'D', 'A', 'E'], chain: true, indirect: 2 }]);
    const by = Object.fromEntries(r.removals.map((x) => [x.removed, x]));
    expect(by.B.linked_via).toEqual([]);
    expect(by.D.linked_via).toEqual([]);
    expect(by.A.linked_via).toEqual(['B']);
    expect(by.E.linked_via).toEqual(['D']);
    expect(by.A.kept).toBe('C');
  });
  it('independent chains and unrelated videos stay separate groups', () => {
    const other = seq('o', 400);
    const r = dedupPerson([...chainVideos(3, [1, 2, 3]), D('X', 4, other), D('Y', 5, other), D('Z', 6, seq('zz', 200))], rule);
    expect(r.kept).toEqual(['A', 'X', 'Z']);
    expect(r.groups.map((g) => [g.kept, g.members, g.chain])).toEqual([['A', ['A', 'B', 'C'], true], ['X', ['X', 'Y'], false]]);
  });
  it('the result is identical for every input order of a 5-chain (all 120 permutations)', () => {
    const vids = chainVideos(5, [3, 1, 4, 2, 5]);
    const ref = JSON.stringify(dedupPerson(vids, rule, { personCode: 'P' }));
    const perms = permutations(vids);
    expect(perms).toHaveLength(120);
    for (const p of perms) expect(JSON.stringify(dedupPerson(p, rule, { personCode: 'P' }))).toBe(ref);
  });
  it('when a video matches two others the group is still one: the earliest is kept and the removed ones name their evidence', () => {
    // VV shares 80 words with each of two videos that are not like each other
    const P = seq('pp', 80), Q = seq('qq', 80);
    const KA = [...seq('hd', 10), ...P, ...seq('fa', 100)], KB = [...seq('hd', 10), ...Q, ...seq('fb', 100)];
    const VV = [...seq('hd', 10), ...P, ...Q];                                   // 160 skipped words: 80 from each
    const t = dedupPerson([D('KA', 1, KA), D('KB', 2, KB), D('VV', 3, VV)], rule);
    expect(t.pairs.filter((p) => p.b === 'VV').map((p) => p.coverage)).toEqual([0.5, 0.5]);
    expect(t.kept).toEqual(['KA']);
    expect(t.removals).toEqual([
      { kept: 'KA', removed: 'KB', coverage: 0.5, longest_run: 80, words_kept: 190, words_removed: 190, group_size: 3, linked_via: ['VV'], evidence_with: 'VV' },
      { kept: 'KA', removed: 'VV', coverage: 0.5, longest_run: 80, words_kept: 190, words_removed: 170, group_size: 3, linked_via: [], evidence_with: 'KA' },
    ]);
  });
  it('is independent of input order', () => {
    const o = seq('o', 300);
    const vids = [D('x', 1, o.slice(0, 200)), D('y', 2, o.slice(100, 300)), D('z', 3, seq('zz', 200)), D('t', 4, o.slice(0, 200))];
    const a = dedupPerson(vids, rule), b = dedupPerson([...vids].reverse(), rule);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });
  it('the real defaults skip 500 words: a copy of only the first 500 words is not a duplicate', () => {
    const head = seq('h', 500);
    const x = [...head, ...seq('xa', 600)], y = [...head, ...seq('ya', 600)];
    expect(dedupPerson([D('x', 1, x), D('y', 2, y)]).kept).toEqual(['x', 'y']);
    const z = [...seq('za', 500), ...x.slice(500)];
    expect(dedupPerson([D('x', 1, x), D('z', 2, z)]).kept).toEqual(['x']);
  });
});
