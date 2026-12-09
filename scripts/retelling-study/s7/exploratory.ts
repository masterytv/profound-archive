/**
 * Exploratory results (PROTOCOL 9; PREREGISTRATION "Expected direction"). Pure. Everything here is reported as exploratory, with
 * no claim of statistical confirmation. The unit is still the person: pairs are averaged within a person first, and every interval
 * is a 95% percentile bootstrap over people.
 *
 * NOT built here (no input exists in the rt_* schema; see report.ts "Not computed"):
 *   TODO(S5): the S5 text-similarity scores and their correlation with the S4 consistency scores (E7). rt_runs allows stage 'S5' but no
 *             rt_* table holds similarity scores yet.
 *   TODO(NDE-scale): the "AI-generated transcript score" sanity check. The existing AI NDE Scale totals live in nde_analysis, which is
 *             not an rt_* table (S7 reads rt_* only); the within / between-person comparison with a length control is not built.
 */
import { bootstrapStat, mean, spearman, type BootInterval } from './stats';
import {
  PARTS, SHARE_KEYS, TELLING_CODES, byKey, pairShare, personMeanN, tallyPair,
  type PairData, type Part, type PersonData, type ShareKey, type TellingCode,
} from './model';

// ---- shares of each code (E1) ----------------------------------------------------------------------------------------

export interface ShareRow {
  part: Part | 'BOTH';
  key: ShareKey;
  people: number;
  pairs: number;
  /** Counted details over all pairs of the people included (for the reader; not the unit of analysis). */
  details: number;
  interval: BootInterval;
}

const partsOf = (p: Part | 'BOTH'): readonly Part[] => (p === 'BOTH' ? PARTS : [p]);

/** Mean per-person share of each code (E1: most differences are OMITTED and NEW, not CONTRADICTORY). */
export function codeShares(persons: readonly PersonData[], seed?: string): ShareRow[] {
  const out: ShareRow[] = [];
  for (const part of ['NDE', 'BACKSTORY', 'BOTH'] as const) {
    for (const key of SHARE_KEYS) {
      const f = (pr: PairData) => pairShare(pr, partsOf(part), key);
      const units = byKey(persons.map((p) => ({ key: p.key, ...personMeanN(p, f) })).filter((u) => u.mean !== null));
      const details = persons.reduce((s, p) => s + p.pairs.reduce((t, pr) => t + tallyPair(pr.rows, partsOf(part)).details, 0), 0);
      out.push({
        part, key, people: units.length, pairs: units.reduce((s, u) => s + u.pairs, 0), details,
        interval: bootstrapStat(units, (s) => mean(s.map((u) => u.mean as number)), { label: `shares:${part}:${key}`, seed }),
      });
    }
  }
  return out;
}

// ---- Spearman relations (E2, E4, E6, and the rest of PROTOCOL 9's first bullet) ---------------------------------------------

export type Covariate = 'length_difference_words' | 'years_between_upload' | 'years_between_stated' | 'videos_in_snapshot' | 'set_piece_share';

export interface RelationRow {
  /** The PREREGISTRATION expectation this row speaks to ('-' when it is a plain exploratory row). */
  expectation: string;
  covariate: Covariate;
  outcome: string;
  part: Part | 'BOTH' | '-';
  people: number;
  pairs: number;
  rho: BootInterval;
}

type PairNum = (p: PersonData, pr: PairData) => number | null;

const COVARIATES: Array<{ id: Covariate; of: PairNum }> = [
  { id: 'length_difference_words', of: (_p, pr) => pr.lengthDiffWords },
  { id: 'years_between_upload', of: (_p, pr) => pr.yearsAll },
  { id: 'years_between_stated', of: (_p, pr) => pr.yearsStated },
  { id: 'videos_in_snapshot', of: (p) => p.snapshotVideos },
  { id: 'set_piece_share', of: (p) => p.setPieceShare },
];

/**
 * One Spearman relation across people. Each person contributes one x and one y: the means over their pairs for which BOTH are defined.
 * Interval: bootstrap over people (a resample with a constant variable has no correlation and is not counted; validResamples says how many were).
 */
export function relation(persons: readonly PersonData[], x: PairNum, y: PairNum, label: string, seed?: string): { people: number; pairs: number; rho: BootInterval } {
  const units: Array<{ key: string; x: number; y: number; pairs: number }> = [];
  for (const p of persons) {
    let sx = 0, sy = 0, n = 0;
    for (const pr of p.pairs) { const a = x(p, pr), b = y(p, pr); if (a !== null && b !== null) { sx += a; sy += b; n++; } }
    if (n > 0) units.push({ key: p.key, x: sx / n, y: sy / n, pairs: n });
  }
  const sorted = byKey(units);
  return {
    people: sorted.length, pairs: sorted.reduce((s, u) => s + u.pairs, 0),
    rho: bootstrapStat(sorted, (s) => spearman(s.map((u) => u.x), s.map((u) => u.y)), { label, seed }),
  };
}

const OUTCOMES: ShareKey[] = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY_CONFIRMED', 'OMITTED', 'NEW', 'OTHER'];

export function relations(persons: readonly PersonData[], seed?: string): RelationRow[] {
  const rows: RelationRow[] = [];
  const expectationOf = (cov: Covariate, key: ShareKey, part: Part | 'BOTH'): string => {
    if (cov === 'length_difference_words' && (key === 'OMITTED' || key === 'NEW' || key === 'CONTRADICTORY_CONFIRMED')) return 'E2';
    if ((cov === 'years_between_upload' || cov === 'years_between_stated') && key === 'CONSISTENT' && part !== 'BOTH') return 'E4';
    return '-';
  };
  for (const cov of COVARIATES) {
    for (const part of ['BOTH', 'NDE', 'BACKSTORY'] as const) {
      // NDE / BACKSTORY rows are kept only for the one question the preregistration asks by part (E4: consistency over years)
      if (part !== 'BOTH' && !(cov.id === 'years_between_upload' || cov.id === 'years_between_stated')) continue;
      for (const key of OUTCOMES) {
        if (part !== 'BOTH' && key !== 'CONSISTENT') continue;
        const r = relation(persons, cov.of, (_p, pr) => pairShare(pr, partsOf(part), key), `rel:${cov.id}:${part}:${key}`, seed);
        rows.push({ expectation: expectationOf(cov.id, key, part), covariate: cov.id, outcome: key, part, people: r.people, pairs: r.pairs, rho: r.rho });
      }
    }
  }
  // E6: SET_PIECE repetition against the number of videos in the frozen snapshot (before de-duplication)
  const e6 = relation(persons, (p) => p.snapshotVideos, (p) => p.setPieceShare, 'rel:videos_in_snapshot:set_piece_share', seed);
  rows.push({ expectation: 'E6', covariate: 'videos_in_snapshot', outcome: 'SET_PIECE_SHARE', part: '-', people: e6.people, pairs: e6.pairs, rho: e6.rho });
  return rows;
}

// ---- E3: NEW after specific questions against volunteered speech -----------------------------------------------------------

export interface NewByOrigin {
  /** Share of the LATER telling's volunteered details that are NEW, and of its specific-question details that are NEW, and their paired difference. */
  volunteered: BootInterval;
  specific: BootInterval;
  diff: BootInterval;
  /** People with both rates defined, and the details behind the rates (for the reader). */
  people: number;
  detailsVolunteered: number;
  detailsSpecific: number;
}

/**
 * E3. In each pair, among the details of the later telling that sit in covered rows (NOT_COVERED left out), the share that is NEW,
 * separately for details the person volunteered and for details given after a specific question. Both parts pooled. A person's rate is the
 * mean over their pairs where the rate is defined; the difference is taken within people who have both. This is the one analysis that
 * uses SPECIFIC_Q details (PROTOCOL 6f: "analysed separately").
 */
export function newByOrigin(persons: readonly PersonData[], seed?: string): NewByOrigin {
  const rate = (pr: PairData, origin: 'VOLUNTEERED' | 'SPECIFIC_Q'): { r: number | null; d: number } => {
    let d = 0, k = 0;
    for (const r of pr.rows) if (r.part !== 'MIXED' && r.hasB && r.originB === origin) { d++; if (r.code === 'NEW') k++; }
    return { r: d === 0 ? null : k / d, d };
  };
  const units = byKey(persons.map((p) => {
    const v = personMeanN(p, (pr) => rate(pr, 'VOLUNTEERED').r).mean;
    const s = personMeanN(p, (pr) => rate(pr, 'SPECIFIC_Q').r).mean;
    return { key: p.key, v, s };
  }).filter((u): u is { key: string; v: number; s: number } => u.v !== null && u.s !== null));
  let dv = 0, ds = 0;
  for (const p of persons) for (const pr of p.pairs) { dv += rate(pr, 'VOLUNTEERED').d; ds += rate(pr, 'SPECIFIC_Q').d; }
  return {
    people: units.length, detailsVolunteered: dv, detailsSpecific: ds,
    volunteered: bootstrapStat(units, (s) => mean(s.map((u) => u.v)), { label: 'e3:volunteered', seed }),
    specific: bootstrapStat(units, (s) => mean(s.map((u) => u.s)), { label: 'e3:specific', seed }),
    diff: bootstrapStat(units, (s) => mean(s.map((u) => u.s - u.v)), { label: 'e3:diff', seed }),
  };
}

// ---- E5: MEANING, CERTAINTY, TEMPLATE_TERM over the tellings ---------------------------------------------------------------

export interface TrendRow {
  code: TellingCode;
  /** Rate per 1,000 experiencer words, last telling minus first telling, within people with at least two tellings and a known rate in both. */
  lastMinusFirst: BootInterval;
  /** Mean rate per 1,000 words at the k-th telling (k = 1, 2, ...), over people who have a k-th telling with a known rate. */
  byOrder: Array<{ order: number; interval: BootInterval }>;
}

export interface TemplateLater {
  /** Per person: distinct terms that first appear after the first telling, as a share of the person's distinct terms. People with at least one term. */
  shareFirstInLaterTelling: BootInterval;
  people: number;
}

const ratePer1000 = (count: number, words: number | null): number | null => (words === null || words <= 0 ? null : (1000 * count) / words);

export function telling(persons: readonly PersonData[], seed?: string): { trends: TrendRow[]; templateLater: TemplateLater } {
  const trends: TrendRow[] = TELLING_CODES.map((code) => {
    const firstLast = byKey(persons.flatMap((p) => {
      const t = [...p.tellings].sort((a, b) => a.order - b.order);
      if (t.length < 2) return [];
      const a = ratePer1000(t[0].counts[code], t[0].experiencerWords), b = ratePer1000(t[t.length - 1].counts[code], t[t.length - 1].experiencerWords);
      return a === null || b === null ? [] : [{ key: p.key, d: b - a }];
    }));
    const maxOrder = Math.max(-1, ...persons.flatMap((p) => p.tellings.map((t) => t.order)));
    const byOrder: TrendRow['byOrder'] = [];
    for (let k = 0; k <= maxOrder; k++) {
      const units = byKey(persons.flatMap((p) => {
        const t = p.tellings.find((x) => x.order === k);
        const r = t ? ratePer1000(t.counts[code], t.experiencerWords) : null;
        return r === null ? [] : [{ key: p.key, r }];
      }));
      if (units.length) byOrder.push({ order: k + 1, interval: bootstrapStat(units, (s) => mean(s.map((u) => u.r)), { label: `e5:${code}:order${k + 1}`, seed }) });
    }
    return { code, lastMinusFirst: bootstrapStat(firstLast, (s) => mean(s.map((u) => u.d)), { label: `e5:${code}:last-first`, seed }), byOrder };
  });
  const later = byKey(persons.flatMap((p) => {
    const t = [...p.tellings].sort((a, b) => a.order - b.order);
    const firstSeen = new Map<string, number>();
    t.forEach((x, i) => { for (const term of x.terms) if (!firstSeen.has(term)) firstSeen.set(term, i); });
    if (firstSeen.size === 0) return [];
    return [{ key: p.key, s: [...firstSeen.values()].filter((i) => i > 0).length / firstSeen.size }];
  }));
  return {
    trends,
    templateLater: { people: later.length, shareFirstInLaterTelling: bootstrapStat(later, (s) => mean(s.map((u) => u.s)), { label: 'e5:template-first-later', seed }) },
  };
}
