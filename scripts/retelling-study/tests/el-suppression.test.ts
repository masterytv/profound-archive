import { describe, expect, it } from 'vitest';
import { ANALYSIS, ELEMENT_CODES, NDE_ELEMENT_CODES } from '../el/checklist';
import {
  analyse, buildPairs, complementary, lengthMatched, pairCounts, yearBandOf, PAIR_KINDS,
  type Analysis, type Cell, type Counts, type PairData, type PairKind, type Slot, type TellingData,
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
interface Opt { gapDays?: number; lenA?: number; lenB?: number; asked?: string[]; /** Elements of the EARLIER telling that were described only because a question named them. */ askedEarlier?: string[]; third?: string[] }
function person(code: string, a: string[], b: string[], o: Opt = {}): TellingData[] {
  const t0 = Date.UTC(2020, 0, 1);
  const gap = (o.gapDays ?? 400) * DAY;
  const mk = (n: number, at: number, words: number, d: string[]): TellingData => ({
    video_id: `${code}-${n}`, person_code: code, date_ms: at, stated_ms: null, experiencer_words: null, words, answer: answer(`${code}-${n}`, d, n === 1 && o.askedEarlier ? o.askedEarlier : o.asked ?? []),
  });
  const out = [mk(1, t0, o.lenA ?? 1000, a), mk(2, t0 + gap, o.lenB ?? 1000, b)];
  if (o.third) out.push(mk(3, t0 + 2 * gap, o.lenB ?? 1000, o.third));
  return out;
}

// ---- the truth, computed independently of the analysis: who stands behind a row for each measure, and what the partitions are ----------------------

type M = 'retention' | 'additionShare' | 'overlap';
const MS: readonly M[] = ['retention', 'additionShare', 'overlap'];
const DEN: Record<M, (c: Counts) => number> = { retention: (c) => c.DD + c.DN, additionShare: (c) => c.DD + c.ND, overlap: (c) => c.DD + c.DN + c.ND };
const NUM: Record<M, (c: Counts) => number> = { retention: (c) => c.DD, additionShare: (c) => c.ND, overlap: (c) => c.DD };
type Truth = Record<M, { who: Set<string>; k: number; n: number }>;
/** The people and the pooled k / n behind each measure of a set of pairs (`counts` gives one pair's counts). */
function truthOf(pairs: ReturnType<typeof buildPairs>, counts: (p: PairData) => Counts): Truth {
  const out = Object.fromEntries(MS.map((m) => [m, { who: new Set<string>(), k: 0, n: 0 }])) as Truth;
  for (const p of pairs) {
    const c = counts(p);
    for (const m of MS) { out[m].k += NUM[m](c); out[m].n += DEN[m](c); if (DEN[m](c) > 0) out[m].who.add(p.person_code); }
  }
  return out;
}
const allCounts = (p: PairData): Counts => pairCounts(p.earlier.answer, p.later.answer, NDE_ELEMENT_CODES);
const volCounts = (p: PairData): Counts => pairCounts(p.earlier.answer, p.later.answer, NDE_ELEMENT_CODES, { volunteeredOnly: true });
const askedCounts = (p: PairData): Counts => { const a = allCounts(p), v = volCounts(p); return { DD: a.DD - v.DD, DN: a.DN - v.DN, ND: a.ND - v.ND, NN: a.NN - v.NN, missing: a.missing - v.missing }; };
const groupCounts = (g: string) => (p: PairData): Counts => pairCounts(p.earlier.answer, p.later.answer, ELEMENT_CODES.filter((c) => c.startsWith(g)));

/** A row of a partition: what was published (null: never published, the asked slice) and what is truly behind it. */
interface Row { id: string; cell: Cell | null; truth: Truth }
interface Partition { name: string; kind: PairKind; total: Cell; rows: Row[] }
const published = (c: Cell | null, m: M): { k: number; n: number } | null => (c && !c.suppressed ? { k: c[m].k, n: c[m].n } : null);

function partitions(ts: TellingData[], a: Analysis): Partition[] {
  const all = buildPairs(ts);
  const out: Partition[] = [];
  for (const kind of PAIR_KINDS) {
    const ps = all.filter((p) => p.kind === kind);
    const total = a.byKindAndSet[kind].all;
    out.push({
      name: 'element groups', kind, total, rows: [
        { id: 'greyson', cell: a.byKindAndSet[kind].greyson, truth: truthOf(ps, groupCounts('G')) },
        { id: 'other', cell: a.byKindAndSet[kind].other, truth: truthOf(ps, groupCounts('X')) },
        { id: 'distressing', cell: a.byKindAndSet[kind].distressing, truth: truthOf(ps, groupCounts('D')) },
      ],
    });
    out.push({ name: 'year bands', kind, total, rows: ANALYSIS.yearBands.map((b) => ({ id: b.label, cell: a.byYears[kind][b.label], truth: truthOf(ps.filter((p) => yearBandOf(p.years) === b.label), allCounts) })) });
    out.push({
      name: 'length matched / other', kind, total, rows: [
        { id: 'matched', cell: a.byLength[kind].matched, truth: truthOf(ps.filter((p) => lengthMatched(p)), allCounts) },
        { id: 'other', cell: a.byLength[kind].other, truth: truthOf(ps.filter((p) => !lengthMatched(p)), allCounts) },
      ],
    });
    out.push({
      name: 'volunteered / asked slice', kind, total, rows: [
        { id: 'volunteered', cell: a.volunteered[kind], truth: truthOf(ps, volCounts) },
        { id: 'asked slice', cell: null, truth: truthOf(ps, askedCounts) },                // never published
      ],
    });
  }
  return out;
}
/**
 * For every partition whose total is shown and every measure: the total minus the shown siblings is what the hidden rows hold (checked against the
 * truth), and the people behind it must be none or at least MIN. Returns what breaks that.
 */
function leaks(ps: Partition[]): string[] {
  const bad: string[] = [];
  for (const p of ps) {
    if (p.total.suppressed) continue;                                     // nothing to subtract from
    for (const m of MS) {
      const t = published(p.total, m)!;
      let k = t.k, n = t.n;
      for (const r of p.rows) { const x = published(r.cell, m); if (x) { k -= x.k; n -= x.n; } }
      const hidden = p.rows.filter((r) => !published(r.cell, m));
      const behind = new Set<string>();
      let hk = 0, hn = 0;
      for (const r of hidden) { for (const w of r.truth[m].who) behind.add(w); hk += r.truth[m].k; hn += r.truth[m].n; }
      if (k !== hk || n !== hn) bad.push(`${p.kind}/${p.name}/${m}: the partition does not add up (${k}/${n} against ${hk}/${hn})`);
      if (behind.size > 0 && behind.size < MIN) bad.push(`${p.kind}/${p.name}/${m}: ${k}/${n} recoverable, ${hidden.map((r) => r.id).join('+')} (${behind.size} people)`);
    }
  }
  return bad;
}

/** The reviewer's first leak case. */
function reviewerCase(): TellingData[] {
  const ts: TellingData[] = [];
  ts.push(...person('S0', ['G01', 'D01'], ['G01', 'D01']), ...person('S1', ['G01', 'D01'], ['G01']));       // 2 people describe D01
  for (let i = 0; i < 10; i++) ts.push(...person('P' + i, ['G01', 'G02', 'X01'], ['G01', 'X01', 'G05']));   // 10 people with G01/G02/X01
  ts.push(...person('L0', ['G03'], ['G03'], { gapDays: 4000 }), ...person('L1', ['G03'], [], { gapDays: 4000 })); // 2 people with a long gap
  return ts;
}
/** Third review, case 1: 2 people had G03 described earlier only when asked; one keeps it, one drops it. */
function askedSliceCase(): TellingData[] {
  const ts: TellingData[] = [];
  ts.push(...person('A0', ['G01', 'G03'], ['G01', 'G03'], { askedEarlier: ['G03'] }), ...person('A1', ['G01', 'G03'], ['G01'], { askedEarlier: ['G03'] }));
  for (let i = 0; i < 10; i++) ts.push(...person('P' + i, ['G01', 'G02', 'X01'], ['G01', 'X01', 'G05']));
  return ts;
}
/** Third review, case 2: other has 3 retention people, distressing 5 add-only people (0 retention people). */
function perMeasureCase(): TellingData[] {
  const ts: TellingData[] = [];
  for (let i = 0; i < 12; i++) ts.push(...person('P' + i, ['G01', 'G02'], ['G01']));
  for (let i = 0; i < 3; i++) ts.push(...person('R' + i, ['G01', 'X01'], i === 0 ? ['G01', 'X01'] : ['G01']));
  for (let i = 0; i < 5; i++) ts.push(...person('D' + i, ['G01'], ['G01', 'D01']));
  return ts;
}
const analyseFor = (ts: TellingData[]) => analyse(ts, { resamples: 50 });

describe('no blanked value can be recovered as the total minus the shown siblings', () => {
  it("the reviewer's case: D01 from 2 people, a long gap from 2 people", () => {
    const ts = reviewerCase();
    const a = analyseFor(ts);
    const c = a.byKindAndSet.consecutive;
    expect(c.all.suppressed).toBe(false);
    expect(c.distressing.suppressed).toBe(true);                 // 2 people behind it
    expect(c.other.suppressed).toBe(true);                      // and its next-smallest sibling: 10 people against 14 for the Greyson topics
    expect(c.greyson.suppressed).toBe(false);
    expect(Object.values(a.byYears.consecutive).filter((x) => x.suppressed).length).toBeGreaterThanOrEqual(2);
    expect(leaks(partitions(ts, a))).toEqual([]);
  });
  it('third review, case 1: volunteered is all minus the asked slice, so 2 people behind the slice blank the volunteered cell', () => {
    const ts = askedSliceCase();
    const a = analyseFor(ts);
    const all = a.byKindAndSet.consecutive.all;
    expect(all.suppressed).toBe(false);
    expect(a.volunteered.consecutive.suppressed).toBe(true);
    // the reviewer's subtraction: all minus volunteered is 1 / 2 (retention of the 2 people). Nothing is left to subtract.
    expect(JSON.stringify(a.volunteered.consecutive)).not.toMatch(/retention|additionShare|overlap/);
    const slice = partitions(ts, a).find((p) => p.name.startsWith('volunteered') && p.kind === 'consecutive')!.rows[1];
    expect(slice.truth.retention).toMatchObject({ k: 1, n: 2 });                       // the value that must not come out
    expect(leaks(partitions(ts, a))).toEqual([]);
  });
  it('the asked slice with 5 or more people behind every measure leaves the volunteered cell shown', () => {
    const ts: TellingData[] = [];
    for (let i = 0; i < 6; i++) ts.push(...person('A' + i, ['G01', 'G03'], ['G01', 'G03'], { askedEarlier: ['G03'] }));
    for (let i = 0; i < 8; i++) ts.push(...person('P' + i, ['G01', 'G02'], ['G01', 'G05']));
    const a = analyseFor(ts);
    expect(a.volunteered.consecutive.suppressed).toBe(false);
    expect(leaks(partitions(ts, a))).toEqual([]);
  });
  it('third review, case 2: the people behind a hidden row are counted per measure (3 retention people hidden, 5 add-only people shown)', () => {
    const ts = perMeasureCase();
    const a = analyseFor(ts);
    const c = a.byKindAndSet.consecutive;
    expect(c.other.suppressed).toBe(true);                       // 3 retention people
    expect(c.greyson.suppressed).toBe(true);                     // blanked with it: the retention of the hidden rows needs 5 people behind it
    expect(c.all.suppressed).toBe(false);
    expect(leaks(partitions(ts, a))).toEqual([]);
  });
  it('the three partitions (element groups, year bands, length matched / other) all hold, with a length-unmatched small group too', () => {
    const ts = reviewerCase();
    ts.push(...person('M0', ['G07'], ['G07'], { lenA: 1000, lenB: 4000 }), ...person('M1', ['G07'], [], { lenA: 1000, lenB: 4000 }));
    const a = analyseFor(ts);
    const ps = partitions(ts, a);
    expect(ps.map((p) => p.name)).toEqual(['element groups', 'year bands', 'length matched / other', 'volunteered / asked slice', 'element groups', 'year bands', 'length matched / other', 'volunteered / asked slice']);
    const length = ps.find((p) => p.name === 'length matched / other' && p.kind === 'consecutive')!;
    expect(length.rows.find((r) => r.id === 'other')!.cell!.suppressed).toBe(true);
    expect(length.rows.find((r) => r.id === 'matched')!.cell!.suppressed).toBe(true);   // blanked with it: not total minus the other
    expect(leaks(ps)).toEqual([]);
  });
  it('a blanked cell never carries a figure, and no cell carries pooled counts (NN, missing included)', () => {
    const a = analyseFor(reviewerCase());
    expect(Object.keys(a.byKindAndSet.consecutive.distressing).sort()).toEqual(['pairs', 'people', 'suppressed']);
    expect(JSON.stringify(a)).not.toMatch(/"counts"|"NN"|"missing"/);
  });
  const randomDatasets = (runs: number, mix: { asked: boolean; sparse: boolean }): TellingData[][] => {
    let seed = 20261211;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    const pool = ['G01', 'G02', 'G03', 'G05', 'X01', 'X02', 'D01', 'D02'];
    const subset = () => pool.filter(() => rnd() < 0.4);
    const sets: TellingData[][] = [];
    for (let run = 0; run < runs; run++) {
      const n = 2 + Math.floor(rnd() * 16);
      const ts: TellingData[] = [];
      for (let i = 0; i < n; i++) {
        // people share profiles so that some rows have 1 to 4 people behind them; add-only and retention-only people give rows with a measure but not another
        const prof = rnd() < 0.5 ? pick([['G01', 'D01'], ['D02'], ['X01', 'X02'], ['G03']]) : subset();
        let a = rnd() < 0.5 ? prof : subset(), b = rnd() < 0.5 ? prof : subset();
        if (mix.sparse) { const r = rnd(); if (r < 0.2) a = []; else if (r < 0.4) b = []; }       // add-only / retention-only
        const earlier = a;
        ts.push(...person(`R${run}-${i}`, a, b, {
          gapDays: pick([100, 400, 900, 2000, 4000]), lenA: pick([1000, 1100, 3000]), lenB: pick([1000, 1150, 3500]), third: rnd() < 0.3 ? subset() : undefined,
          askedEarlier: mix.asked && rnd() < 0.5 ? earlier.filter(() => rnd() < 0.35) : [],
        }));
      }
      if (mix.sparse && rnd() < 0.5) {
        // a cohort of 5 or 6 people who only ADD an element of one group, next to 2 to 4 who describe an element of another group (and may keep it)
        const addEl = pick(['D01', 'X01', 'G05']), keepEl = pick(['D02', 'X02', 'G03'].filter((x) => x !== addEl));
        for (let i = 0; i < 5 + Math.floor(rnd() * 2); i++) ts.push(...person(`A${run}-${i}`, [], [addEl], { gapDays: pick([100, 400, 2000]) }));
        for (let i = 0; i < 2 + Math.floor(rnd() * 3); i++) ts.push(...person(`K${run}-${i}`, [keepEl], rnd() < 0.5 ? [keepEl] : [], { gapDays: pick([100, 400, 2000]) }));
      }
      sets.push(ts);
    }
    return sets;
  };
  it('holds over 400 seeded random datasets with asked-only elements and add-only / retention-only people: per measure, per partition, volunteered slice included', () => {
    let hiddenRows = 0, withBlankedTotalShown = 0, sliceBlanks = 0, perMeasureGaps = 0;
    randomDatasets(400, { asked: true, sparse: true }).forEach((ts, run) => {
      const a = analyseFor(ts);
      const ps = partitions(ts, a);
      expect(leaks(ps), `run ${run}`).toEqual([]);
      for (const p of ps) {
        hiddenRows += p.rows.filter((r) => r.cell && r.cell.suppressed).length;
        if (!p.total.suppressed && p.rows.some((r) => r.cell && r.cell.suppressed)) withBlankedTotalShown++;
        if (p.name.startsWith('volunteered') && !p.total.suppressed && p.rows[0].cell!.suppressed && p.rows[1].truth.retention.who.size > 0 && p.rows[1].truth.retention.who.size < MIN) sliceBlanks++;
        if (p.rows.some((r) => MS.some((m) => r.truth[m].who.size > 0 && r.truth[m].who.size < MIN) && MS.some((m) => r.truth[m].who.size >= MIN))) perMeasureGaps++;
      }
    });
    expect(withBlankedTotalShown).toBeGreaterThan(100);        // the loop really exercised the suppression
    expect(hiddenRows).toBeGreaterThan(500);
    expect(sliceBlanks).toBeGreaterThan(5);                    // volunteered cells blanked because of a small asked slice
    expect(perMeasureGaps).toBeGreaterThan(50);                // rows with 1 to 4 people behind one measure and 5 or more behind another (the case a union-of-people check misses)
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
    if (!cell.suppressed) { expect(cell.retention.people).toBe(5); expect(cell.additionShare.people).toBe(9); expect(cell.retention.k).toBe(1); }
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

describe('complementary suppression, rule by rule (per measure)', () => {
  const ids = (n: number, p: string) => Array.from({ length: n }, (_, i) => p + i);
  /** A row with the same people behind all three measures, or `by` per measure. */
  const s = (people: string[], blank = false, by: Partial<Record<M, string[]>> = {}): Slot => ({
    who: { retention: new Set(by.retention ?? people), additionShare: new Set(by.additionShare ?? people), overlap: new Set(by.overlap ?? people) }, blank,
  });
  const blanks = (rows: Slot[]) => rows.map((r) => r.blank);
  it('nothing blanked: nothing changes', () => {
    const rows = [s(ids(6, 'a')), s(ids(7, 'b'))];
    complementary(rows);
    expect(blanks(rows)).toEqual([false, false]);
  });
  it('one blanked row: the next-smallest sibling goes with it', () => {
    const rows = [s(ids(12, 'a')), s(ids(2, 'b'), true), s(ids(6, 'c'))];
    complementary(rows);
    expect(blanks(rows)).toEqual([false, true, true]);
  });
  it('ties go to the earlier row', () => {
    const rows = [s(ids(2, 'a'), true), s(ids(8, 'b')), s(ids(8, 'c'))];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, true, false]);
  });
  it('several blanked rows with fewer than 5 people behind them together: one more sibling is blanked', () => {
    const rows = [s(['x'], true), s(['y', 'z'], true), s(ids(9, 'c')), s(ids(15, 'd'))];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, true, true, false]);
  });
  it('several blanked rows with at least 5 people behind them together: stable', () => {
    const rows = [s(ids(3, 'a'), true), s(ids(3, 'b'), true), s(ids(9, 'c'))];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, true, false]);
  });
  it('the same person behind two blanked rows is counted once', () => {
    const rows = [s(ids(3, 'a'), true), s(ids(3, 'a'), true), s(ids(9, 'c')), s(ids(20, 'd'))];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, true, true, false]);
  });
  it('a row with nobody behind it hides nothing and is not blanked as a sibling', () => {
    const rows = [s([], true), s(ids(8, 'b')), s([])];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, false, false]);
  });
  it('it runs until stable and stops when no sibling is left', () => {
    const rows = [s(['a'], true), s(['b']), s(['c'])];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, true, true]);
  });
  it('per measure: a hidden row with 3 retention people and a shown sibling with 5 add-only people: the fewest rows that repair it are blanked (only the big one)', () => {
    const other = s(ids(3, 'r'), true, { retention: ids(3, 'r'), additionShare: ['r0'], overlap: ids(3, 'r') });
    const distressing = s(ids(5, 'd'), false, { retention: [], additionShare: ids(5, 'd'), overlap: ids(5, 'd') });
    const greyson = s(ids(12, 'p'), false, { retention: ids(12, 'p'), additionShare: ids(12, 'p'), overlap: ids(12, 'p') });
    const rows = [greyson, other, distressing];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, true, false]);               // the add-only people repair additions and overlap but not retention: the big row is needed, and enough
  });
  it('per measure: the union over all measures is not what counts (5 add-only people do not cover a hidden row of 3 retention people)', () => {
    const rows = [s([], true, { retention: ['a', 'b', 'c'] }), s(ids(5, 'd'), true, { retention: [], additionShare: ids(5, 'd'), overlap: ids(5, 'd') }), s(ids(9, 'g'))];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, true, true]);
  });
  it('a sibling with nobody behind the failing measure cannot help and is left alone', () => {
    const rows = [s([], true, { retention: ['a', 'b'] }), s(ids(9, 'x'), false, { retention: [] })];
    complementary(rows);
    expect(blanks(rows)).toEqual([true, false]);
  });
});
