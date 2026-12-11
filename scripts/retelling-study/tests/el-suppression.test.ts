import { describe, expect, it } from 'vitest';
import { ANALYSIS, ELEMENT_CODES, NDE_ELEMENT_CODES } from '../el/checklist';
import {
  analyse, buildPairs, complementary, lengthMatched, pairCounts, yearBandOf, PAIR_KINDS,
  type Analysis, type Cell, type PairKind, type Slot, type TellingData,
} from '../el/analyze-logic';
import type { FinalAnswer, FinalElement } from '../el/logic';
import { contradictionCandidates } from '../el/analyze-logic';
import { reportMarkdown } from '../el/report';

const DAY = 86400000;
const MIN = ANALYSIS.minPeople;

function answer(video: string, described: string[], asked: string[] = []): FinalAnswer {
  const elements = new Map<string, FinalElement>();
  for (const code of ELEMENT_CODES) {
    const d = described.includes(code);
    elements.set(code, { code, group: '', status: d ? 'described' : 'not_described', asked: d && asked.includes(code), value: null, valid: true, quote: d ? 'a quote of five words' : null });
  }
  return { ok: true, video_id: video, attempt: 1, input_kind: 'whole', faulty: 0, elements };
}
interface Opt { gapDays?: number; lenA?: number; lenB?: number; asked?: string[]; third?: string[] }
function person(code: string, a: string[], b: string[], o: Opt = {}): TellingData[] {
  const t0 = Date.UTC(2020, 0, 1);
  const gap = (o.gapDays ?? 400) * DAY;
  const mk = (n: number, at: number, words: number, d: string[]): TellingData => ({
    video_id: `${code}-${n}`, person_code: code, date_ms: at, stated_ms: null, experiencer_words: null, words, answer: answer(`${code}-${n}`, d, o.asked ?? []),
  });
  const out = [mk(1, t0, o.lenA ?? 1000, a), mk(2, t0 + gap, o.lenB ?? 1000, b)];
  if (o.third) out.push(mk(3, t0 + 2 * gap, o.lenB ?? 1000, o.third));
  return out;
}

// ---- the truth, computed independently of the analysis: who stands behind a row, and what the partitions are ---------------------------------

type Row = { id: string; cell: Cell; who: Set<string> };
interface Partition { name: string; kind: PairKind; total: Cell; rows: Row[] }

/** The people a blanked row would hide: those with a pair holding DD, DN or ND over the NDE elements. */
function whoOf(pairs: ReturnType<typeof buildPairs>, codes: readonly string[]): Set<string> {
  const s = new Set<string>(), withPair = new Set<string>();
  for (const p of pairs) {
    withPair.add(p.person_code);
    const c = pairCounts(p.earlier.answer, p.later.answer, codes);
    if (c.DD + c.DN + c.ND > 0) s.add(p.person_code);
  }
  // a row with fewer than MIN people having a pair is withheld whatever it holds: a reader cannot tell which of those people hold anything
  return withPair.size < MIN ? withPair : s;
}
function partitions(ts: TellingData[], a: Analysis): Partition[] {
  const all = buildPairs(ts);
  const out: Partition[] = [];
  const groupCodes = (g: string) => ELEMENT_CODES.filter((c) => c.startsWith(g));
  for (const kind of PAIR_KINDS) {
    const ps = all.filter((p) => p.kind === kind);
    const total = a.byKindAndSet[kind].all;
    out.push({
      name: 'element groups', kind, total, rows: [
        { id: 'greyson', cell: a.byKindAndSet[kind].greyson, who: whoOf(ps, groupCodes('G')) },
        { id: 'other', cell: a.byKindAndSet[kind].other, who: whoOf(ps, groupCodes('X')) },
        { id: 'distressing', cell: a.byKindAndSet[kind].distressing, who: whoOf(ps, groupCodes('D')) },
      ],
    });
    out.push({
      name: 'year bands', kind, total, rows: ANALYSIS.yearBands.map((b) => ({ id: b.label, cell: a.byYears[kind][b.label], who: whoOf(ps.filter((p) => yearBandOf(p.years) === b.label), NDE_ELEMENT_CODES) })),
    });
    out.push({
      name: 'length matched / other', kind, total, rows: [
        { id: 'matched', cell: a.byLength[kind].matched, who: whoOf(ps.filter((p) => lengthMatched(p)), NDE_ELEMENT_CODES) },
        { id: 'other', cell: a.byLength[kind].other, who: whoOf(ps.filter((p) => !lengthMatched(p)), NDE_ELEMENT_CODES) },
      ],
    });
  }
  return out;
}
/**
 * A blanked value is recoverable when it equals the shown total minus the shown siblings (exactly one blanked row with anybody behind it), or when
 * the sum of the blanked rows is known and fewer than MIN people are behind that sum. Returns the offending partition names.
 */
function leaks(ps: Partition[]): string[] {
  const bad: string[] = [];
  for (const p of ps) {
    if (p.total.suppressed) continue;                                     // nothing to subtract from
    const hidden = p.rows.filter((r) => r.cell.suppressed && r.who.size > 0);
    if (hidden.length === 0) continue;
    const behind = new Set<string>();
    for (const r of hidden) for (const w of r.who) behind.add(w);
    if (hidden.length === 1 || behind.size < MIN) bad.push(`${p.kind}/${p.name}: ${hidden.map((r) => r.id).join('+')} (${behind.size} people)`);
  }
  return bad;
}

/** The reviewer's leak case. */
function reviewerCase(): TellingData[] {
  const ts: TellingData[] = [];
  ts.push(...person('S0', ['G01', 'D01'], ['G01', 'D01']), ...person('S1', ['G01', 'D01'], ['G01']));       // 2 people describe D01
  for (let i = 0; i < 10; i++) ts.push(...person('P' + i, ['G01', 'G02', 'X01'], ['G01', 'X01', 'G05']));   // 10 people with G01/G02/X01
  ts.push(...person('L0', ['G03'], ['G03'], { gapDays: 4000 }), ...person('L1', ['G03'], [], { gapDays: 4000 })); // 2 people with a long gap
  return ts;
}

describe('no blanked value can be recovered as the total minus the shown siblings', () => {
  it("the reviewer's case: D01 from 2 people, a long gap from 2 people", () => {
    const ts = reviewerCase();
    const a = analyse(ts, { resamples: 50 });
    const c = a.byKindAndSet.consecutive;
    expect(c.all.suppressed).toBe(false);
    expect(c.distressing.suppressed).toBe(true);                 // 2 people behind it
    // the next-smallest sibling is blanked with it, so the pair is not total minus the one shown sibling
    expect([c.greyson, c.other].filter((x) => x.suppressed)).toHaveLength(1);
    expect(c.other.suppressed).toBe(true);                      // 10 people against 14 for the Greyson topics
    const long = a.byYears.consecutive;
    const blanked = Object.values(long).filter((x) => x.suppressed);
    expect(blanked.length).toBeGreaterThanOrEqual(2);           // the 2-person band and its next-smallest sibling
    expect(leaks(partitions(ts, a))).toEqual([]);
  });
  it('the three partitions (element groups, year bands, length matched / other) all hold, with a length-unmatched small group too', () => {
    const ts = reviewerCase();
    // 2 people whose tellings differ much in length: the "other" row of the length partition
    ts.push(...person('M0', ['G07'], ['G07'], { lenA: 1000, lenB: 4000 }), ...person('M1', ['G07'], [], { lenA: 1000, lenB: 4000 }));
    const a = analyse(ts, { resamples: 50 });
    const ps = partitions(ts, a);
    expect(ps.map((p) => p.name)).toEqual(['element groups', 'year bands', 'length matched / other', 'element groups', 'year bands', 'length matched / other']);
    const length = ps.find((p) => p.name === 'length matched / other' && p.kind === 'consecutive')!;
    expect(length.rows.find((r) => r.id === 'other')!.cell.suppressed).toBe(true);
    expect(length.rows.find((r) => r.id === 'matched')!.cell.suppressed).toBe(true);   // blanked with it: not total minus the other
    expect(leaks(ps)).toEqual([]);
  });
  it('a blanked cell never carries a figure: no counts, no measure, no per-pair mean', () => {
    const a = analyse(reviewerCase(), { resamples: 50 });
    const blank = a.byKindAndSet.consecutive.distressing;
    expect(Object.keys(blank).sort()).toEqual(['pairs', 'people', 'suppressed']);
  });
  it('holds over 400 seeded random datasets (both pair kinds, small and large groups, several gaps and lengths)', () => {
    let seed = 20261211;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    const pool = ['G01', 'G02', 'G03', 'G05', 'X01', 'X02', 'D01', 'D02'];
    const subset = () => pool.filter(() => rnd() < 0.4);
    let blankedCells = 0, withBlankedTotalShown = 0;
    for (let run = 0; run < 400; run++) {
      const n = 2 + Math.floor(rnd() * 16);
      const ts: TellingData[] = [];
      for (let i = 0; i < n; i++) {
        // groups of people share a profile so that some rows have 1 to 4 people behind them
        const prof = rnd() < 0.5 ? pick([['G01', 'D01'], ['D02'], ['X01', 'X02'], ['G03']]) : subset();
        ts.push(...person(`R${run}-${i}`, rnd() < 0.5 ? prof : subset(), rnd() < 0.5 ? prof : subset(), {
          gapDays: pick([100, 400, 900, 2000, 4000]), lenA: pick([1000, 1100, 3000]), lenB: pick([1000, 1150, 3500]), third: rnd() < 0.3 ? subset() : undefined,
        }));
      }
      const a = analyse(ts, { resamples: 10 });
      const ps = partitions(ts, a);
      expect(leaks(ps), `run ${run}`).toEqual([]);
      for (const p of ps) { blankedCells += p.rows.filter((r) => r.cell.suppressed).length; if (!p.total.suppressed && p.rows.some((r) => r.cell.suppressed)) withBlankedTotalShown++; }
    }
    expect(withBlankedTotalShown).toBeGreaterThan(100);        // the loop really exercised the suppression
    expect(blankedCells).toBeGreaterThan(500);
  });
});

describe('a cell is shown whole or not at all', () => {
  const people = (a: Analysis): Cell[] => [
    ...PAIR_KINDS.flatMap((k) => [...Object.values(a.byKindAndSet[k]), ...Object.values(a.byYears[k]), a.byLength[k].matched, a.byLength[k].other, a.volunteered[k]]),
  ];
  it('retention, additions and overlap are shown together, each with 0 or at least 5 people, or none of them is', () => {
    const datasets = [reviewerCase(), (() => {
      const ts: TellingData[] = [];
      for (let i = 0; i < 3; i++) ts.push(...person('R' + i, ['G01'], i === 0 ? ['G01'] : []));
      for (let i = 0; i < 8; i++) ts.push(...person('Q' + i, [], ['G02']));
      return ts;
    })()];
    for (const ts of datasets) {
      for (const cell of people(analyse(ts, { resamples: 50 }))) {
        if (cell.suppressed) { expect(Object.keys(cell).sort()).toEqual(['pairs', 'people', 'suppressed']); continue; }
        for (const m of [cell.retention, cell.additionShare, cell.overlap]) expect(m.people === 0 || m.people >= MIN).toBe(true);
        expect(cell.additionsPerPair === null || typeof cell.additionsPerPair === 'number').toBe(true);
      }
    }
  });
  it('3 people behind retention and 8 behind additions: the whole cell is blanked, so overlap and additions per pair cannot give retention away', () => {
    const ts: TellingData[] = [];
    for (let i = 0; i < 3; i++) ts.push(...person('R' + i, ['G01'], i === 0 ? ['G01'] : []));      // retention denominator: 3 people (DD 1, DN 2)
    for (let i = 0; i < 8; i++) ts.push(...person('Q' + i, [], ['G02']));                         // additions only: 8 people
    const a = analyse(ts, { resamples: 50 });
    const cell = a.byKindAndSet.consecutive.all;
    expect(cell.suppressed).toBe(true);
    expect(JSON.stringify(cell)).not.toMatch(/retention|additionShare|overlap|additionsPerPair|counts/);
  });
  it('the same case with 5 people behind every measure is shown whole', () => {
    const ts: TellingData[] = [];
    for (let i = 0; i < 5; i++) ts.push(...person('R' + i, ['G01'], i === 0 ? ['G01'] : []));
    for (let i = 0; i < 8; i++) ts.push(...person('Q' + i, [], ['G02']));
    const cell = analyse(ts, { resamples: 50 }).byKindAndSet.consecutive.all;
    expect(cell.suppressed).toBe(false);
    if (!cell.suppressed) { expect(cell.retention.people).toBe(5); expect(cell.additionShare.people).toBe(9); expect(cell.counts.DD).toBe(1); }
  });
  it('30 people but one contributes to a measure: the whole cell is blanked (the people behind the measure, not the people with a pair)', () => {
    const ts = [...person('ONE', ['G01'], ['G01']), ...Array.from({ length: 29 }, (_, i) => person('N' + i, [], [])).flat()];
    const cell = analyse(ts, { resamples: 50 }).byKindAndSet.consecutive.all;
    expect(cell.suppressed).toBe(true);
    if (cell.suppressed) expect(cell.people).toBe(30);
  });
  it('5 people behind a measure: shown', () => {
    const ts = Array.from({ length: 5 }, (_, i) => person('P' + i, ['G01', 'G02'], ['G01', 'G03'])).flat();
    const cell = analyse(ts, { resamples: 50 }).byKindAndSet.consecutive.all;
    expect(cell.suppressed).toBe(false);
  });
  it('the report prints a blanked cell as withheld and no figure of it', () => {
    const a = analyse(reviewerCase(), { resamples: 50 });
    const md = reportMarkdown(a, { runId: 'r', model: null, promptSha256: null, scope: null, s2RunId: null });
    expect(md).toContain('not shown (fewer than 5 people behind it');
    expect(md).not.toMatch(/credible|embellish|inconsistent witness/i);
  });
});

const hidden = (x: unknown): boolean => typeof x === 'object' && x !== null && (x as { suppressed?: boolean }).suppressed === true;

describe('askedShare and the flow totals', () => {
  it('a group with 2 people behind it is blanked, and its next-smallest sibling with it', () => {
    const ts: TellingData[] = [];
    ts.push(...person('S0', ['G01', 'D01'], ['G01', 'D01'], { asked: ['D01'] }), ...person('S1', ['G01', 'D01'], ['G01']));
    for (let i = 0; i < 10; i++) ts.push(...person('P' + i, ['G01', 'G02', 'X01'], ['G01', 'X01']));
    const a = analyse(ts, { resamples: 20 });
    expect(hidden(a.askedShare.all)).toBe(false);
    expect(a.askedShare.distressing).toMatchObject({ suppressed: true, people: 2 });
    expect(a.askedShare.other).toMatchObject({ suppressed: true });                    // 10 people against 12 for the Greyson topics
    expect(hidden(a.askedShare.greyson)).toBe(false);
    expect(a.flow.items).not.toBeNull();
  });
  it('askedShare.all and the flow totals are not shown when fewer than 5 people have a described answer', () => {
    const ts = [...person('A', ['G01'], ['G01']), ...person('B', ['G01'], ['G02']), ...Array.from({ length: 10 }, (_, i) => person('N' + i, [], [])).flat()];
    const a = analyse(ts, { resamples: 20 });
    expect(a.askedShare.all).toMatchObject({ suppressed: true, people: 2 });
    expect(a.flow.items).toBeNull();
    expect(a.flow.askedOfDescribed).toBeNull();
  });
  it('askedShare.all and the flow totals are not shown when the run has fewer than 5 people', () => {
    const a = analyse([...person('A', ['G01'], ['G01']), ...person('B', ['G01'], ['G02']), ...person('C', ['G01'], ['G02'])], { resamples: 20 });
    expect(hidden(a.askedShare.all)).toBe(true);
    expect(a.flow.items).toBeNull();
    expect(a.flow.askedOfDescribed).toBeNull();
    expect(a.flow.people).toBe(3);
    const md = reportMarkdown(a, { runId: 'r', model: null, promptSha256: null, scope: null, s2RunId: null });
    expect(md).toContain('not shown (fewer than 5 people behind it');
  });
  it('with 5 people who describe things everything is shown', () => {
    const a = analyse(Array.from({ length: 6 }, (_, i) => person('P' + i, ['G01', 'X01'], ['G01'], { asked: ['G01'] })).flat(), { resamples: 20 });
    expect(a.flow.items).not.toBeNull();
    expect(hidden(a.askedShare.all)).toBe(false);
    expect(hidden(a.askedShare.greyson)).toBe(false);
  });
});

describe('contradiction candidates keep their own rule', () => {
  it('counts are hidden when 1 to 4 people are behind them, and the people count stays', () => {
    const ts = [...person('A', ['G01'], ['G01']), ...person('B', ['G01'], ['G01'])];
    const c = contradictionCandidates(buildPairs(ts).filter((p) => p.kind === 'consecutive'));
    expect(c.people['X09/X10']).toBe(2);
    expect(c.pairsCompared['X09/X10']).toBeNull();
    expect(c.candidates['X09/X10']).toBeNull();
    expect(c.pairsCompared.F01).toBe(0);                  // nobody there: a zero is not a small count of people
  });
});

describe('complementary suppression, rule by rule', () => {
  const s = (people: string[], blank = false): Slot => ({ who: new Set(people), blank });
  const ids = (n: number, p: string) => Array.from({ length: n }, (_, i) => p + i);
  it('nothing blanked: nothing changes', () => {
    const rows = [s(ids(6, 'a')), s(ids(7, 'b'))];
    complementary(rows);
    expect(rows.map((r) => r.blank)).toEqual([false, false]);
  });
  it('one blanked row: the next-smallest sibling goes with it', () => {
    const rows = [s(ids(12, 'a')), s(ids(2, 'b'), true), s(ids(6, 'c'))];
    complementary(rows);
    expect(rows.map((r) => r.blank)).toEqual([false, true, true]);
  });
  it('ties go to the earlier row', () => {
    const rows = [s(ids(2, 'a'), true), s(ids(8, 'b')), s(ids(8, 'c'))];
    complementary(rows);
    expect(rows.map((r) => r.blank)).toEqual([true, true, false]);
  });
  it('several blanked rows with fewer than 5 people behind them together: one more sibling is blanked', () => {
    const rows = [s(['x'], true), s(['y', 'z'], true), s(ids(9, 'c')), s(ids(15, 'd'))];
    complementary(rows);
    expect(rows.map((r) => r.blank)).toEqual([true, true, true, false]);
  });
  it('several blanked rows with at least 5 people behind them together: stable', () => {
    const rows = [s(ids(3, 'a'), true), s(ids(3, 'b'), true), s(ids(9, 'c'))];
    complementary(rows);
    expect(rows.map((r) => r.blank)).toEqual([true, true, false]);
  });
  it('the same person behind two blanked rows is counted once', () => {
    const rows = [s(ids(3, 'a'), true), s(ids(3, 'a'), true), s(ids(9, 'c')), s(ids(20, 'd'))];
    complementary(rows);
    expect(rows.map((r) => r.blank)).toEqual([true, true, true, false]);
  });
  it('a row with nobody behind it hides nothing and is not blanked as a sibling', () => {
    const rows = [s([], true), s(ids(8, 'b')), s([])];
    complementary(rows);
    expect(rows.map((r) => r.blank)).toEqual([true, false, false]);
  });
  it('it runs until stable and stops when no sibling is left', () => {
    const rows = [s(['a'], true), s(['b']), s(['c'])];
    complementary(rows);
    expect(rows.map((r) => r.blank)).toEqual([true, true, true]);
  });
});
