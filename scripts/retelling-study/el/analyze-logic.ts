/**
 * NDE elements study, analysis arithmetic (ELEMENTS-DESIGN.md section 6). Pure: no database, no API. GROUP LEVEL ONLY (PROTOCOL 11): nothing
 * here returns a figure for one person; cells with fewer than ANALYSIS.minPeople people are marked suppressed and carry no numbers.
 *
 * For every pair of tellings by one person (consecutive pairs, and first-to-last; they are never pooled with each other) and every element:
 *   D  described in that telling (valid answer, quote verified)
 *   N  not described (valid answer)
 *   M  missing: no usable answer for the telling, an invalid item (e.g. its quote is not in the text) or, by default, an `unclear` item.
 *      A pair-element with M on either side is left out; it is neither described nor not described.
 * With E = the earlier telling and L = the later one:
 *   DD  retained    DN  not mentioned again    ND  added    NN  in neither
 *   retention = DD / (DD + DN)                      of the elements described in E, the share described again in L
 *   additions = ND (count), and its share of L's described elements = ND / (DD + ND)
 *   overlap   = DD / (DD + DN + ND)                 shared elements over all described in either
 * Each proportion gets a Wilson 95% interval (book-tally lib/stats.ts; it treats elements as independent, so it is too narrow) and a
 * person-level bootstrap interval (resampling people, s7/stats.ts), which is the honest one.
 */
import { wilson, cohensKappa, percentAgreement, type Pair, type Proportion } from '../../book-tally/lib/stats';
import { makePairs } from '../lib/pairs';
import { bootstrapStat } from '../s7/stats';
import { ANALYSIS, NDE_ELEMENT_CODES, codesOfGroup, groupOf, type ElementGroup } from './checklist';
import type { FinalAnswer, FinalElement } from './logic';

export type State = 'D' | 'N' | 'M';
export type PairKind = 'consecutive' | 'first_last';
export const PAIR_KINDS: readonly PairKind[] = ['consecutive', 'first_last'];

export interface TellingData {
  video_id: string;
  person_code: string;
  /** Upload date (or ingestion time when there is none), ms. */
  date_ms: number;
  /** Stated recording date from the title or description (S7's rule), ms, or null. */
  stated_ms: number | null;
  /** Words of the experiencer in the telling (S2), or null when no S2 run covers it. */
  experiencer_words: number | null;
  /** Words of the whole transcript (snapshot). */
  words: number;
  answer: FinalAnswer | null;
}

export function stateOf(el: FinalElement | undefined, unclearAs: 'missing' | 'not_described' = ANALYSIS.unclearAs): State {
  if (!el || !el.valid) return 'M';
  if (el.status === 'described') return 'D';
  if (el.status === 'not_described') return 'N';
  return unclearAs === 'not_described' ? 'N' : 'M';
}

export interface Counts { DD: number; DN: number; ND: number; NN: number; missing: number }
export const zeroCounts = (): Counts => ({ DD: 0, DN: 0, ND: 0, NN: 0, missing: 0 });
export function addCounts(a: Counts, b: Counts): Counts {
  return { DD: a.DD + b.DD, DN: a.DN + b.DN, ND: a.ND + b.ND, NN: a.NN + b.NN, missing: a.missing + b.missing };
}

/**
 * The counts of one pair over `codes`. `volunteeredOnly` conditions on the EARLIER telling only: an element the earlier telling described only because
 * a question named it (asked) leaves the pair (M). The later telling's `asked` is not used: a later mention counts as retained whether or not it was
 * asked (conditioning on the later telling's `asked` would filter on the outcome and bias retention downward).
 */
export function pairCounts(e: FinalAnswer | null, l: FinalAnswer | null, codes: readonly string[], opts: { volunteeredOnly?: boolean } = {}): Counts {
  const c = zeroCounts();
  for (const code of codes) {
    const a = e && e.ok ? e.elements.get(code) : undefined;
    const b = l && l.ok ? l.elements.get(code) : undefined;
    let sa = stateOf(a), sb = stateOf(b);
    if (opts.volunteeredOnly && sa === 'D' && a!.asked) sa = 'M';       // earlier telling only (see above)
    if (sa === 'M' || sb === 'M') c.missing++;
    else if (sa === 'D' && sb === 'D') c.DD++;
    else if (sa === 'D') c.DN++;
    else if (sb === 'D') c.ND++;
    else c.NN++;
  }
  return c;
}

// ---- pairs ----------------------------------------------------------------------------------------------------------

export interface PairData {
  person_code: string;
  kind: PairKind;
  earlier: TellingData;
  later: TellingData;
  /** Years between the tellings, and whether stated recording dates (both given) or upload dates gave it. */
  years: number;
  dateBasis: 'stated' | 'upload';
  /** Story length of each telling as compared: experiencer words when BOTH have them, else whole-transcript words. */
  lenA: number;
  lenB: number;
  lengthBasis: 'experiencer' | 'transcript';
}

const MS_PER_YEAR = 365.25 * 86400000;

/** Pairs of every person's tellings (PROTOCOL 5: consecutive in time order, plus first-to-last for 3 or more). Tellings without a usable answer still make pairs (they count as missing). */
export function buildPairs(tellings: ReadonlyArray<TellingData>): PairData[] {
  const byPerson = new Map<string, TellingData[]>();
  for (const t of tellings) (byPerson.get(t.person_code) ?? byPerson.set(t.person_code, []).get(t.person_code)!).push(t);
  const out: PairData[] = [];
  for (const [person, ts] of [...byPerson].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const by = new Map(ts.map((t) => [t.video_id, t]));
    for (const p of makePairs(ts.map((t) => ({ video_id: t.video_id, date_ms: t.date_ms })))) {
      const e = by.get(p.a)!, l = by.get(p.b)!;
      const stated = e.stated_ms !== null && l.stated_ms !== null;
      const years = Math.abs((stated ? l.stated_ms! - e.stated_ms! : l.date_ms - e.date_ms)) / MS_PER_YEAR;
      const exp = e.experiencer_words !== null && l.experiencer_words !== null;
      out.push({
        person_code: person, kind: p.kind, earlier: e, later: l, years, dateBasis: stated ? 'stated' : 'upload',
        lenA: exp ? e.experiencer_words! : e.words, lenB: exp ? l.experiencer_words! : l.words, lengthBasis: exp ? 'experiencer' : 'transcript',
      });
    }
  }
  return out;
}

/** Length-matched: the two story lengths differ by at most `share` of the longer one (design: 20%). */
export function lengthMatched(p: Pick<PairData, 'lenA' | 'lenB'>, share = ANALYSIS.lengthMatchMaxShare): boolean {
  const hi = Math.max(p.lenA, p.lenB), lo = Math.min(p.lenA, p.lenB);
  return hi > 0 && (hi - lo) / hi <= share + 1e-12;
}

export function yearBandOf(years: number): string {
  const b = ANALYSIS.yearBands.find((x) => years >= x.from && years < x.to);
  return b ? b.label : ANALYSIS.yearBands[ANALYSIS.yearBands.length - 1].label;
}

// ---- figures -----------------------------------------------------------------------------------------------------------

export interface Interval { lo: number | null; hi: number | null }
export interface Measure extends Proportion {
  /** Person-level bootstrap interval of the same ratio (null when too few valid resamples). */
  boot: Interval | null;
  /** People who contribute to this measure's denominator. */
  people: number;
}
export interface Figures {
  /** People with at least one pair in the cell. */
  people: number;
  pairs: number;
  retention: Measure;
  /** Share of the later telling's described elements that were not described in the earlier one. */
  additionShare: Measure;
  overlap: Measure;
  /** Elements described in the later telling and not in the earlier one, per pair (mean). */
  additionsPerPair: number | null;
}
/**
 * A cell is shown whole or not at all (see `blankFor` and `complementary` below): when ANY of its three measures has 1 to 4 people behind its
 * denominator the whole cell is blanked, because the three measures give each other away (overlap = DD / (DD+DN+ND), additions = ND / (DD+ND),
 * retention = DD / (DD+DN)); and a cell is also blanked when it would be the one blanked row of a partition whose total is shown.
 */
export type Cell = { suppressed: true; people: number; pairs: number } | ({ suppressed: false } & Figures);

const ratio = (num: (c: Counts) => number, den: (c: Counts) => number) => (cs: ReadonlyArray<Counts>): number | null => {
  let n = 0, d = 0;
  for (const c of cs) { n += num(c); d += den(c); }
  return d === 0 ? null : n / d;
};
const MIN_VALID_SHARE = 0.95;

/** One measure of a cell, and the people behind its denominator. */
function measure(k: number, n: number, people: ReadonlyArray<{ code: string; c: Counts }>, num: (c: Counts) => number, den: (c: Counts) => number, label: string, resamples: number): Measure {
  const contributing = people.filter((x) => den(x.c) > 0).length;
  const w = wilson(k, n);
  if (n === 0) return { ...w, boot: null, people: 0 };
  const units = [...people].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)).map((x) => x.c);
  const b = bootstrapStat(units, ratio(num, den), { label, seed: ANALYSIS.bootstrapSeed, resamples });
  const ok = b.validResamples >= MIN_VALID_SHARE * resamples;
  return { ...w, boot: ok ? { lo: b.lo, hi: b.hi } : null, people: contributing };
}

/** The three measures of a cell, in the order the suppression passes go through them. */
export const MEASURES = ['retention', 'additionShare', 'overlap'] as const;
export type MeasureName = (typeof MEASURES)[number];
/** The people behind each measure's denominator (retention: DD+DN; additions: DD+ND; overlap: DD+DN+ND). */
export type Who = Record<MeasureName, ReadonlySet<string>>;
const DEN: Record<MeasureName, (c: Counts) => number> = { retention: (c) => c.DD + c.DN, additionShare: (c) => c.DD + c.ND, overlap: (c) => c.DD + c.DN + c.ND };
const NUM: Record<MeasureName, (c: Counts) => number> = { retention: (c) => c.DD, additionShare: (c) => c.ND, overlap: (c) => c.DD };

function whoOf(per: ReadonlyMap<string, Counts>): Who {
  const out = {} as Record<MeasureName, Set<string>>;
  for (const m of MEASURES) out[m] = new Set([...per].filter(([, c]) => DEN[m](c) > 0).map(([code]) => code));
  return out;
}

/** What the suppression passes need of one row of a partition: the people behind each of its measures, and whether it is blanked. */
export interface Slot { who: Who; blank: boolean }

/** A computed cell with what the suppression passes need. */
export interface RawCell extends Slot {
  cell: Cell;
  people: number;
  pairs: number;
}

/** Per-person counts of a set of pairs over some elements: the per-person counts only feed the bootstrap and the people sets, never the output. */
function perPerson(pairs: ReadonlyArray<PairData>, count: (p: PairData) => Counts): Map<string, Counts> {
  const per = new Map<string, Counts>();
  for (const p of pairs) per.set(p.person_code, addCounts(per.get(p.person_code) ?? zeroCounts(), count(p)));
  return per;
}

/** Figures of a set of pairs over some elements, before the complementary pass. */
export function figuresRaw(pairs: ReadonlyArray<PairData>, codes: readonly string[], label: string, opts: { volunteeredOnly?: boolean; resamples?: number } = {}): RawCell {
  const resamples = opts.resamples ?? ANALYSIS.bootstrapResamples;
  const per = perPerson(pairs, (p) => pairCounts(p.earlier.answer, p.later.answer, codes, { volunteeredOnly: opts.volunteeredOnly }));
  const who = whoOf(per);
  const people = [...per].map(([code, c]) => ({ code, c }));
  const total = people.reduce((t, x) => addCounts(t, x.c), zeroCounts());
  const blankCell: Cell = { suppressed: true, people: people.length, pairs: pairs.length };
  if (people.length < ANALYSIS.minPeople) return { cell: blankCell, who, people: people.length, pairs: pairs.length, blank: true };
  const t = total;
  const ms = Object.fromEntries(MEASURES.map((m) => [m, measure(NUM[m](t), DEN[m](t), people, NUM[m], DEN[m], `${label}|${m === 'additionShare' ? 'additions' : m}`, resamples)])) as Record<MeasureName, Measure>;
  // SUPPRESSION is on the people behind each measure's denominator (not on the people who have a pair), and one blanked measure blanks the cell
  const few = MEASURES.some((m) => ms[m].people > 0 && ms[m].people < ANALYSIS.minPeople);
  return {
    cell: few ? blankCell : { suppressed: false, people: people.length, pairs: pairs.length, retention: ms.retention, additionShare: ms.additionShare, overlap: ms.overlap, additionsPerPair: pairs.length ? t.ND / pairs.length : null },
    who, people: people.length, pairs: pairs.length, blank: few,
  };
}

/** Figures of a set of pairs over some elements (a cell that has too few people behind a measure is blanked). */
export function figuresOf(pairs: ReadonlyArray<PairData>, codes: readonly string[], label: string, opts: { volunteeredOnly?: boolean; resamples?: number } = {}): Cell {
  return figuresRaw(pairs, codes, label, opts).cell;
}

/**
 * The slice a volunteered-only cell leaves out of the "all" cell: the elements the EARLIER telling described only because a question named them. It is
 * never published, so it is always a hidden row; the pass below blanks the volunteered cell when too few people stand behind it for any measure.
 */
export function askedSlice(pairs: ReadonlyArray<PairData>, codes: readonly string[]): Slot {
  const per = perPerson(pairs, (p) => {
    const all = pairCounts(p.earlier.answer, p.later.answer, codes), vol = pairCounts(p.earlier.answer, p.later.answer, codes, { volunteeredOnly: true });
    return { DD: all.DD - vol.DD, DN: all.DN - vol.DN, ND: all.ND - vol.ND, NN: all.NN - vol.NN, missing: all.missing - vol.missing };
  });
  return { who: whoOf(per), blank: true };
}

/**
 * COMPLEMENTARY SUPPRESSION for one partition: rows whose figures add up to a total that is shown, or that can be rebuilt from another partition's
 * shown rows, so the total is always treated as known. A hidden row's figures are the total minus the shown siblings, and the SUM of the hidden rows is
 * known when several are hidden. The sum is worked out PER MEASURE (retention, additions, overlap), so for every measure the people behind the hidden
 * rows together must be none (the hidden rows hold nothing of it) or at least minPeople. When that fails for some measure, the fewest shown siblings
 * that repair it are blanked as well: among the siblings with anybody behind a failing measure, the smallest set of rows after which every measure holds
 * (ties: the fewest people hidden, then the earlier rows). When no set of siblings repairs it, every sibling with somebody behind a failing measure is
 * blanked, and the hidden rows then hold every person of the total for that measure, which is too small and blanked by its own rule. Repeated until stable.
 */
export function complementary(rows: ReadonlyArray<Slot>, minPeople: number = ANALYSIS.minPeople): void {
  const failingOf = (blank: (i: number) => boolean): MeasureName[] => MEASURES.filter((m) => {
    const behind = new Set<string>();
    rows.forEach((r, i) => { if (blank(i)) for (const w of r.who[m]) behind.add(w); });
    return behind.size > 0 && behind.size < minPeople;
  });
  for (;;) {
    const failing = failingOf((i) => rows[i].blank);
    if (failing.length === 0) return;
    const cand = rows.map((r, i) => i).filter((i) => !rows[i].blank && failing.some((m) => rows[i].who[m].size > 0));
    if (cand.length === 0) return;
    let best: number[] | null = null;
    let bestPeople = 0;
    for (let mask = 1; mask < 1 << cand.length; mask++) {
      const pick = cand.filter((_, j) => mask & (1 << j));
      if (failingOf((i) => rows[i].blank || pick.includes(i)).length > 0) continue;
      const people = pick.reduce((n, i) => n + MEASURES.reduce((k, m) => k + rows[i].who[m].size, 0), 0);
      if (best === null || pick.length < best.length || (pick.length === best.length && people < bestPeople)) { best = pick; bestPeople = people; }
    }
    for (const i of best ?? cand) rows[i].blank = true;
  }
}

const finalCell = (r: RawCell): Cell => (r.blank ? { suppressed: true, people: r.people, pairs: r.pairs } : r.cell);

// ---- the whole analysis ---------------------------------------------------------------------------------------------------

export const SETS: ReadonlyArray<{ id: string; label: string; codes: readonly string[] }> = [
  { id: 'all', label: 'all 33 NDE elements (G, X, D)', codes: NDE_ELEMENT_CODES },
  { id: 'greyson', label: 'the 16 Greyson topics (G01-G16)', codes: codesOfGroup('greyson') },
  { id: 'other', label: 'other features (X01-X13)', codes: codesOfGroup('other') },
  { id: 'distressing', label: 'distressing features (D01-D04)', codes: codesOfGroup('distressing') },
];

export interface Flow {
  tellings: number;
  withAnswer: number;
  /** Tellings without a usable answer, by reason. A reason with 1 to 4 tellings is merged into 'other_reasons'; while that is still 1 to 4 the smallest shown reason is folded in too (complementary), and it is null only when nothing is left to fold in. */
  withoutAnswer: Record<string, number | null>;
  /** Item answers over the usable tellings, by what the analysis made of them. */
  /** Null when fewer than minPeople people have an answer to show or described anything (an element-level total of a handful of people). */
  items: { described: number; not_described: number; unclear: number; invalid: number } | null;
  askedOfDescribed: { k: number; n: number } | null;
  people: number;
  pairs: Record<PairKind, number>;
  dateBasis: Record<'stated' | 'upload', number>;
  lengthBasis: Record<'experiencer' | 'transcript', number>;
}

export interface Analysis {
  flow: Flow;
  byKindAndSet: Record<PairKind, Record<string, Cell>>;
  byYears: Record<PairKind, Record<string, Cell>>;
  byLength: Record<PairKind, { matched: Cell; other: Cell }>;
  volunteered: Record<PairKind, Cell>;
  /** Share of described answers that were `asked` (overall, by element group). */
  askedShare: Record<string, Proportion | { suppressed: true; people: number }>;
  /** Element-level contradiction candidates: counts of pairs, to be reviewed by a person (at least N). */
  contradictionCandidates: Record<PairKind, ContradictionCounts>;
}

/** Per check: pairs compared, candidate pairs and the people in the compared pairs. Pairs and candidates are null when 1 to 4 people are behind them. */
export interface ContradictionCounts { pairsCompared: Record<string, number | null>; candidates: Record<string, number | null>; people: Record<string, number> }

/** F01 values both given and different; F02 ages both given and different; X09 (sent back) in one telling and X10 (chose) in the other. Counts only. */
export function contradictionCandidates(pairs: ReadonlyArray<PairData>): ContradictionCounts {
  const compared: Record<string, number> = { F01: 0, F02: 0, 'X09/X10': 0 };
  const cand: Record<string, number> = { F01: 0, F02: 0, 'X09/X10': 0 };
  const who: Record<string, Set<string>> = { F01: new Set(), F02: new Set(), 'X09/X10': new Set() };
  const ok = (t: TellingData): t is TellingData & { answer: Extract<FinalAnswer, { ok: true }> } => t.answer !== null && t.answer.ok;
  for (const p of pairs) {
    if (!ok(p.earlier) || !ok(p.later)) continue;
    for (const f of ['F01', 'F02'] as const) {
      const a = p.earlier.answer.elements.get(f), b = p.later.answer.elements.get(f);
      if (a && b && a.valid && b.valid && a.status === 'described' && b.status === 'described') { compared[f]++; who[f].add(p.person_code); if (a.value !== b.value) cand[f]++; }
    }
    const e = p.earlier.answer.elements, l = p.later.answer.elements;
    const st = (m: typeof e, c: string) => stateOf(m.get(c));
    const [a9, a10, b9, b10] = [st(e, 'X09'), st(e, 'X10'), st(l, 'X09'), st(l, 'X10')];
    if (a9 !== 'M' && a10 !== 'M' && b9 !== 'M' && b10 !== 'M') {
      compared['X09/X10']++; who['X09/X10'].add(p.person_code);
      if ((a9 === 'D' && a10 === 'N' && b9 === 'N' && b10 === 'D') || (a9 === 'N' && a10 === 'D' && b9 === 'D' && b10 === 'N')) cand['X09/X10']++;
    }
  }
  const hide = (k: string) => who[k].size > 0 && who[k].size < ANALYSIS.minPeople;
  return {
    pairsCompared: Object.fromEntries(Object.keys(compared).map((k) => [k, hide(k) ? null : compared[k]])),
    candidates: Object.fromEntries(Object.keys(cand).map((k) => [k, hide(k) ? null : cand[k]])),
    people: Object.fromEntries(Object.keys(who).map((k) => [k, who[k].size])),
  };
}

export function analyse(tellings: ReadonlyArray<TellingData>, opts: { resamples?: number } = {}): Analysis {
  const resamples = opts.resamples ?? ANALYSIS.bootstrapResamples;
  const pairsAll = buildPairs(tellings);
  const items = { described: 0, not_described: 0, unclear: 0, invalid: 0 };
  const flow: Flow = {
    tellings: tellings.length, withAnswer: 0, withoutAnswer: {}, items, askedOfDescribed: { k: 0, n: 0 },
    people: new Set(tellings.map((t) => t.person_code)).size, pairs: { consecutive: 0, first_last: 0 }, dateBasis: { stated: 0, upload: 0 }, lengthBasis: { experiencer: 0, transcript: 0 },
  };
  const askedBy: Record<string, { k: number; n: number }> = {};
  const describedBy: Record<string, Set<string>> = {};          // people with a described answer, by element group (the people behind each askedShare)
  const describedAny = new Set<string>();
  for (const t of tellings) {
    if (!t.answer || !t.answer.ok) { const why = t.answer && !t.answer.ok ? t.answer.reason : 'no_answer'; flow.withoutAnswer[why] = (flow.withoutAnswer[why] ?? 0) + 1; continue; }
    flow.withAnswer++;
    for (const code of NDE_ELEMENT_CODES) {
      const el = t.answer.elements.get(code);
      if (!el || !el.valid) { items.invalid++; continue; }
      items[el.status]++;
      if (el.status === 'described') {
        flow.askedOfDescribed!.n++; if (el.asked) flow.askedOfDescribed!.k++;
        const g = groupOf(code);
        const a = (askedBy[g] ??= { k: 0, n: 0 }); a.n++; if (el.asked) a.k++;
        (describedBy[g] ??= new Set()).add(t.person_code);
        describedAny.add(t.person_code);
      }
    }
  }
  {
    const small = Object.entries(flow.withoutAnswer).filter(([, n]) => (n ?? 0) > 0 && (n ?? 0) < ANALYSIS.minPeople);
    if (small.length > 0) {
      let merged = flow.withoutAnswer.other_reasons ?? 0;
      for (const [why, n] of small) { if (why !== 'other_reasons') { merged += n ?? 0; delete flow.withoutAnswer[why]; } }
      // Complementary, as for the cells: tellings - withAnswer is published, so a lone hidden count could be got back by
      // subtraction. While the merged count is still 1 to 4, fold the smallest shown reason into it as well.
      while (merged < ANALYSIS.minPeople) {
        const shown = Object.entries(flow.withoutAnswer).filter(([why, n]) => why !== 'other_reasons' && (n ?? 0) > 0)
          .sort(([a, x], [b, y]) => (x ?? 0) - (y ?? 0) || a.localeCompare(b));
        if (shown.length === 0) break; // nothing left to fold in: the hidden count is the published total itself
        merged += shown[0][1] ?? 0; delete flow.withoutAnswer[shown[0][0]];
      }
      flow.withoutAnswer.other_reasons = merged < ANALYSIS.minPeople ? null : merged;
    }
  }
  for (const p of pairsAll) { flow.pairs[p.kind]++; flow.dateBasis[p.dateBasis]++; flow.lengthBasis[p.lengthBasis]++; }

  const byKindAndSet = {} as Analysis['byKindAndSet'], byYears = {} as Analysis['byYears'], byLength = {} as Analysis['byLength'], volunteered = {} as Analysis['volunteered'];
  const contra = {} as Analysis['contradictionCandidates'];
  const all = NDE_ELEMENT_CODES;
  for (const kind of PAIR_KINDS) {
    const ps = pairsAll.filter((p) => p.kind === kind);
    // Three partitions of the "all elements" cell: the element groups, the year bands, length-matched or not. Each is made complementary.
    const sets = SETS.map((s) => ({ id: s.id, raw: figuresRaw(ps, s.codes, `${kind}|${s.id}`, { resamples }) }));
    complementary(sets.filter((x) => x.id !== 'all').map((x) => x.raw));
    const years = ANALYSIS.yearBands.map((b) => ({ id: b.label, raw: figuresRaw(ps.filter((p) => yearBandOf(p.years) === b.label), all, `${kind}|years|${b.label}`, { resamples }) }));
    complementary(years.map((x) => x.raw));
    const matched = figuresRaw(ps.filter((p) => lengthMatched(p)), all, `${kind}|length|matched`, { resamples });
    const other = figuresRaw(ps.filter((p) => !lengthMatched(p)), all, `${kind}|length|other`, { resamples });
    complementary([matched, other]);
    byKindAndSet[kind] = Object.fromEntries(sets.map((x) => [x.id, finalCell(x.raw)]));
    byYears[kind] = Object.fromEntries(years.map((x) => [x.id, finalCell(x.raw)]));
    byLength[kind] = { matched: finalCell(matched), other: finalCell(other) };
    // volunteered-only = all minus the asked slice (never published): a two-row partition of "all", made complementary like the others
    const vol = figuresRaw(ps, all, `${kind}|volunteered`, { volunteeredOnly: true, resamples });
    complementary([vol, askedSlice(ps, all)]);
    volunteered[kind] = finalCell(vol);
    contra[kind] = contradictionCandidates(ps);
  }

  // The element-level totals of the flow and the asked share: shown only when at least minPeople people stand behind them; the group shares are
  // a partition of the overall share and get the same complementary pass.
  const enough = flow.people >= ANALYSIS.minPeople && !(describedAny.size > 0 && describedAny.size < ANALYSIS.minPeople);
  const groups = ['greyson', 'other', 'distressing'];
  const slots: Slot[] = groups.map((g) => {
    const w = describedBy[g] ?? new Set<string>();
    return { who: { retention: w, additionShare: w, overlap: w }, blank: w.size > 0 && w.size < ANALYSIS.minPeople };
  });
  complementary(slots);
  const askedShare: Analysis['askedShare'] = {};
  if (enough) {
    askedShare.all = wilson(flow.askedOfDescribed!.k, flow.askedOfDescribed!.n);
    groups.forEach((g, i) => {
      if (slots[i].blank) askedShare[g] = { suppressed: true, people: slots[i].who.retention.size };
      else if (askedBy[g]) askedShare[g] = wilson(askedBy[g].k, askedBy[g].n);
    });
  } else {
    askedShare.all = { suppressed: true, people: describedAny.size };
    flow.items = null;
    flow.askedOfDescribed = null;
  }
  return { flow, byKindAndSet, byYears, byLength, volunteered, askedShare, contradictionCandidates: contra };
}

// ---- agreement of the pilot checks (E1-E4) -----------------------------------------------------------------------------------

export interface CheckScore {
  n: number;
  agree: number;
  /** Proportion of the model's answers the marker confirmed. */
  proportion: Proportion;
  threshold: number;
  passes: boolean | null;
}

/** Share of items the marker confirmed, with a Wilson interval and a verdict against the threshold (the lower end must not decide: the point estimate does, as in §8a). */
export function scoreCheck(confirmed: ReadonlyArray<boolean>, threshold: number): CheckScore {
  const n = confirmed.length, agree = confirmed.filter(Boolean).length;
  return { n, agree, proportion: wilson(agree, n), threshold, passes: n === 0 ? null : agree / n >= threshold };
}

/** Agreement between the two markers on the items both marked (a kappa needs both). */
export function markerAgreement(pairs: ReadonlyArray<Pair>): { n: number; agreement: number | null; kappa: number | null } {
  const k = cohensKappa(pairs);
  return { n: pairs.length, agreement: percentAgreement(pairs), kappa: k.kappa };
}

export type { ElementGroup };
