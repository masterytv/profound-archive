/**
 * The two confirmatory results (PREREGISTRATION.md, frozen 2026-12-07). Pure.
 *
 * Both compare NDE with BACKSTORY, volunteered details only, from the same people in the same pairs. Each person's difference is averaged
 * over their pairs; the result is the mean difference across people with a 95% percentile bootstrap interval over people
 * (2,000 resamples, recorded seed). Decision rules, as the preregistration words them:
 *
 *   C1 (consistency, margin -5 points; H1: NDE minus BACKSTORY is greater than -5 points)
 *       counts against H1   the whole 95% interval lies below -5 points
 *       inconclusive        the interval includes -5 points
 *       (supports H1)       the remaining case: the whole interval lies above -5 points
 *   C2 (confirmed contradictions, margin +1 point; H2: NDE minus BACKSTORY is at most +1 point)
 *       counts against H2   the whole 95% interval lies above +1 point
 *       inconclusive        the interval includes +1 point
 *       (supports H2)       the remaining case: the whole interval lies below +1 point
 *
 * The preregistration names "counts against" and "inconclusive" explicitly; "supports" is the case left over, and an interval that touches the margin
 * exactly counts as including it (inconclusive).
 */
import { MARGIN_C1, MARGIN_C2 } from './config';
import { bootstrapMean, bootstrapStat, mean, median, type BootInterval } from './stats';
import { byKey, confPerson, type ConfPerson, type PersonData } from './model';

export type Decision = 'supports' | 'counts_against' | 'inconclusive';

/** C1 rule: H1 is "difference greater than the margin". */
export function decideC1(i: Pick<BootInterval, 'lo' | 'hi'>, margin: number = MARGIN_C1): Decision | null {
  if (i.lo === null || i.hi === null) return null;
  if (i.hi < margin) return 'counts_against';
  if (i.lo > margin) return 'supports';
  return 'inconclusive';
}

/** C2 rule: H2 is "difference at most the margin". */
export function decideC2(i: Pick<BootInterval, 'lo' | 'hi'>, margin: number = MARGIN_C2): Decision | null {
  if (i.lo === null || i.hi === null) return null;
  if (i.lo > margin) return 'counts_against';
  if (i.hi < margin) return 'supports';
  return 'inconclusive';
}

export interface ConfResult {
  id: 'C1' | 'C2';
  margin: number;
  /** Mean per-person score in each part, and the mean paired difference (NDE minus BACKSTORY), each with its interval. */
  nde: BootInterval;
  backstory: BootInterval;
  diff: BootInterval;
  decision: Decision | null;
  people: number;
  pairs: number;
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

function one(id: 'C1' | 'C2', people: readonly ConfPerson[], label: string, seed?: string): ConfResult {
  const sel = id === 'C1'
    ? { nde: (p: ConfPerson) => p.consNde, bs: (p: ConfPerson) => p.consBs, diff: (p: ConfPerson) => p.diffCons }
    : { nde: (p: ConfPerson) => p.contraNde, bs: (p: ConfPerson) => p.contraBs, diff: (p: ConfPerson) => p.diffContra };
  const margin = id === 'C1' ? MARGIN_C1 : MARGIN_C2;
  const diff = bootstrapStat(people, (s) => mean(s.map(sel.diff)), { label: `${label}:${id}:diff`, seed });
  return {
    id, margin,
    nde: bootstrapStat(people, (s) => mean(s.map(sel.nde)), { label: `${label}:${id}:nde`, seed }),
    backstory: bootstrapStat(people, (s) => mean(s.map(sel.bs)), { label: `${label}:${id}:backstory`, seed }),
    diff,
    decision: id === 'C1' ? decideC1(diff) : decideC2(diff),
    people: people.length,
    pairs: sum(people.map((p) => p.pairs)),
  };
}

export interface RehearsalSplit {
  /** Median of the SET_PIECE share among the people in C1 / C2. */
  median: number | null;
  /** People left out of the split because their SET_PIECE share is unknown. */
  unknown: number;
  /** below: share at or below the median; above: share above the median (so that, with many people at 0, "below" is "no repeated passages"). */
  below: { c1: ConfResult; c2: ConfResult };
  above: { c1: ConfResult; c2: ConfResult };
}

export interface ConfirmatoryResults {
  c1: ConfResult;
  c2: ConfResult;
  /** PREREGISTRATION "rival explanation": both results again for people below and above the median SET_PIECE measure. Descriptive, not extra tests. */
  rehearsal: RehearsalSplit;
  peopleTotal: number;
}

export function confirmatory(persons: readonly PersonData[], seed?: string): { results: ConfirmatoryResults; people: ConfPerson[] } {
  const people = byKey(persons.map(confPerson).filter((p): p is ConfPerson => p !== null));
  const known = people.filter((p) => p.setPieceShare !== null);
  const med = median(known.map((p) => p.setPieceShare as number));
  const below = med === null ? [] : known.filter((p) => (p.setPieceShare as number) <= med);
  const above = med === null ? [] : known.filter((p) => (p.setPieceShare as number) > med);
  return {
    people,
    results: {
      c1: one('C1', people, 'all', seed),
      c2: one('C2', people, 'all', seed),
      rehearsal: {
        median: med, unknown: people.length - known.length,
        below: { c1: one('C1', below, 'rehearsal-below', seed), c2: one('C2', below, 'rehearsal-below', seed) },
        above: { c1: one('C1', above, 'rehearsal-above', seed), c2: one('C2', above, 'rehearsal-above', seed) },
      },
      peopleTotal: persons.length,
    },
  };
}

/** For tests and the report: the same bootstrap on a plain list of per-person values. */
export const meanInterval = bootstrapMean;
