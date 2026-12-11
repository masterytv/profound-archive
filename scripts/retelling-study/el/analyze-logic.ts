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
  /** True when fewer than ANALYSIS.minPeople people contribute to the denominator: the figures are then blanked (k, n, p and the intervals are empty). */
  suppressed: boolean;
}
export interface Figures {
  /** People with at least one pair in the cell. */
  people: number;
  pairs: number;
  /** The pooled counts; null when any of the three measures is suppressed (the counts would give the suppressed figures away). */
  counts: Counts | null;
  retention: Measure;
  /** Share of the later telling's described elements that were not described in the earlier one. */
  additionShare: Measure;
  overlap: Measure;
  /** Elements described in the later telling and not in the earlier one, per pair (mean); null when additionShare is suppressed. */
  additionsPerPair: number | null;
}
export type Cell = { suppressed: true; people: number; pairs: number } | ({ suppressed: false } & Figures);

const ratio = (num: (c: Counts) => number, den: (c: Counts) => number) => (cs: ReadonlyArray<Counts>): number | null => {
  let n = 0, d = 0;
  for (const c of cs) { n += num(c); d += den(c); }
  return d === 0 ? null : n / d;
};
const MIN_VALID_SHARE = 0.95;

function measure(k: number, n: number, people: ReadonlyArray<{ code: string; c: Counts }>, num: (c: Counts) => number, den: (c: Counts) => number, label: string, resamples: number): Measure {
  // SUPPRESSION is on the people behind THIS measure's denominator, not on the people who have a pair: a cell of 30 people in which one person
  // has described elements shows the retention of that one person.
  const contributing = people.filter((x) => den(x.c) > 0).length;
  if (contributing > 0 && contributing < ANALYSIS.minPeople) return { k: 0, n: 0, p: null, lo: null, hi: null, boot: null, people: contributing, suppressed: true };
  const w = wilson(k, n);
  if (n === 0) return { ...w, boot: null, people: 0, suppressed: false };
  const units = [...people].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)).map((x) => x.c);
  const b = bootstrapStat(units, ratio(num, den), { label, seed: ANALYSIS.bootstrapSeed, resamples });
  const ok = b.validResamples >= MIN_VALID_SHARE * resamples;
  return { ...w, boot: ok ? { lo: b.lo, hi: b.hi } : null, people: contributing, suppressed: false };
}

/** Figures of a set of pairs over some elements. Never per person: the per-person counts only feed the bootstrap. */
export function figuresOf(pairs: ReadonlyArray<PairData>, codes: readonly string[], label: string, opts: { volunteeredOnly?: boolean; resamples?: number } = {}): Cell {
  const resamples = opts.resamples ?? ANALYSIS.bootstrapResamples;
  const per = new Map<string, Counts>();
  let total = zeroCounts();
  for (const p of pairs) {
    const c = pairCounts(p.earlier.answer, p.later.answer, codes, { volunteeredOnly: opts.volunteeredOnly });
    total = addCounts(total, c);
    per.set(p.person_code, addCounts(per.get(p.person_code) ?? zeroCounts(), c));
  }
  const people = [...per].map(([code, c]) => ({ code, c }));
  if (people.length < ANALYSIS.minPeople) return { suppressed: true, people: people.length, pairs: pairs.length };
  const t = total;
  const retention = measure(t.DD, t.DD + t.DN, people, (c) => c.DD, (c) => c.DD + c.DN, `${label}|retention`, resamples);
  const additionShare = measure(t.ND, t.DD + t.ND, people, (c) => c.ND, (c) => c.DD + c.ND, `${label}|additions`, resamples);
  const overlap = measure(t.DD, t.DD + t.DN + t.ND, people, (c) => c.DD, (c) => c.DD + c.DN + c.ND, `${label}|overlap`, resamples);
  const anySuppressed = retention.suppressed || additionShare.suppressed || overlap.suppressed;
  return {
    suppressed: false, people: people.length, pairs: pairs.length, counts: anySuppressed ? null : t, retention, additionShare, overlap,
    additionsPerPair: pairs.length && !additionShare.suppressed ? t.ND / pairs.length : null,
  };
}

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
  withoutAnswer: Record<string, number>;
  /** Item answers over the usable tellings, by what the analysis made of them. */
  items: { described: number; not_described: number; unclear: number; invalid: number };
  askedOfDescribed: { k: number; n: number };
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
  askedShare: Record<string, Proportion>;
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
  const flow: Flow = {
    tellings: tellings.length, withAnswer: 0, withoutAnswer: {}, items: { described: 0, not_described: 0, unclear: 0, invalid: 0 }, askedOfDescribed: { k: 0, n: 0 },
    people: new Set(tellings.map((t) => t.person_code)).size, pairs: { consecutive: 0, first_last: 0 }, dateBasis: { stated: 0, upload: 0 }, lengthBasis: { experiencer: 0, transcript: 0 },
  };
  const askedBy: Record<string, { k: number; n: number }> = {};
  for (const t of tellings) {
    if (!t.answer || !t.answer.ok) { const why = t.answer && !t.answer.ok ? t.answer.reason : 'no_answer'; flow.withoutAnswer[why] = (flow.withoutAnswer[why] ?? 0) + 1; continue; }
    flow.withAnswer++;
    for (const code of NDE_ELEMENT_CODES) {
      const el = t.answer.elements.get(code);
      if (!el || !el.valid) { flow.items.invalid++; continue; }
      flow.items[el.status]++;
      if (el.status === 'described') {
        flow.askedOfDescribed.n++; if (el.asked) flow.askedOfDescribed.k++;
        const g = groupOf(code);
        const a = (askedBy[g] ??= { k: 0, n: 0 }); a.n++; if (el.asked) a.k++;
      }
    }
  }
  for (const p of pairsAll) { flow.pairs[p.kind]++; flow.dateBasis[p.dateBasis]++; flow.lengthBasis[p.lengthBasis]++; }

  const byKindAndSet = {} as Analysis['byKindAndSet'], byYears = {} as Analysis['byYears'], byLength = {} as Analysis['byLength'], volunteered = {} as Analysis['volunteered'];
  const contra = {} as Analysis['contradictionCandidates'];
  const all = NDE_ELEMENT_CODES;
  for (const kind of PAIR_KINDS) {
    const ps = pairsAll.filter((p) => p.kind === kind);
    byKindAndSet[kind] = Object.fromEntries(SETS.map((s) => [s.id, figuresOf(ps, s.codes, `${kind}|${s.id}`, { resamples })]));
    byYears[kind] = Object.fromEntries(ANALYSIS.yearBands.map((b) => [b.label, figuresOf(ps.filter((p) => yearBandOf(p.years) === b.label), all, `${kind}|years|${b.label}`, { resamples })]));
    byLength[kind] = {
      matched: figuresOf(ps.filter((p) => lengthMatched(p)), all, `${kind}|length|matched`, { resamples }),
      other: figuresOf(ps.filter((p) => !lengthMatched(p)), all, `${kind}|length|other`, { resamples }),
    };
    volunteered[kind] = figuresOf(ps, all, `${kind}|volunteered`, { volunteeredOnly: true, resamples });
    contra[kind] = contradictionCandidates(ps);
  }
  const askedShare: Record<string, Proportion> = { all: wilson(flow.askedOfDescribed.k, flow.askedOfDescribed.n) };
  for (const g of Object.keys(askedBy)) askedShare[g] = wilson(askedBy[g].k, askedBy[g].n);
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
