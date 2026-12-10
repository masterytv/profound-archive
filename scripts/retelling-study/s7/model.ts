/**
 * S7 data model and the pair-level calculation (PROTOCOL 6f, 9). Pure: no database, no files.
 *
 * What is counted (every rule here is written in the README, "S7 analysis"):
 *  - A pair is one aligned pair of tellings (same event judged "yes", at least one valid alignment row). Its rows are the valid
 *    alignment rows of the pair's final attempt. NOT_COVERED rows are left out of every rate (PROTOCOL 6d).
 *  - The part (NDE or BACKSTORY) of a row is the segment_type of the detail(s) it holds, kept by code (the model never saw it). A row
 *    whose two details have different parts is MIXED and is in neither part.
 *  - VOLUNTEERED only (PROTOCOL 6f, 13 row of 2026-12-07): a row counts toward the score of a part only when EVERY detail in it was
 *    volunteered. A matched pair with one volunteered and one specific-question detail is out of the volunteered score.
 *  - Score of a code in a pair and part = (details in rows with that code) / (details in all counted rows). For the two-detail codes this is
 *    exactly the Dice coefficient 2 x matches / (details in telling 1 + details in telling 2) of PROTOCOL 6f; for OMITTED and NEW (one detail
 *    per row) it is the share of the pair's details, so the shares of all codes add to 1.
 *  - CONTRADICTORY counts only when the owner confirmed it (PROTOCOL 8b). An AI-reported contradiction that is rejected, "can't tell" or not
 *    yet reviewed stays among the pair's details (denominator) and in no numerator except CONTRADICTORY_NOT_CONFIRMED.
 */
export const PARTS = ['NDE', 'BACKSTORY'] as const;
export type Part = (typeof PARTS)[number];

/** The codes that enter the rates (NOT_COVERED does not: PROTOCOL 6d). */
export const RATE_CODES = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER'] as const;
export type RateCode = (typeof RATE_CODES)[number];

/** Shares of a pair's details. CONTRADICTORY is split into what the owner confirmed and what the AI reported but was not confirmed. */
export const SHARE_KEYS = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY_CONFIRMED', 'CONTRADICTORY_NOT_CONFIRMED', 'OMITTED', 'NEW', 'OTHER'] as const;
export type ShareKey = (typeof SHARE_KEYS)[number];

/** Owner ruling on an AI-reported CONTRADICTORY row (rt_marks s4_contradiction_review: agree / disagree / cannot_tell / no mark yet). */
export type Ruling = 'confirmed' | 'rejected' | 'cannot_tell' | 'unreviewed';

export interface AlignedRow {
  code: RateCode;
  hasA: boolean;
  hasB: boolean;
  part: Part | 'MIXED';
  originA: string | null;
  originB: string | null;
  /** Only for CONTRADICTORY rows. */
  ruling: Ruling | null;
  /**
   * align-v4 rows only (absent for align-v1 to v3, whose counting is unchanged): the detail ids, which side is a repeat of an earlier detail
   * (it took its head's code), and whether a side is a supplementary detail (found by the look-up, origin UNCLEAR).
   */
  v4?: { idA: number | null; idB: number | null; repeat: 'a' | 'b' | null; supplementary: boolean };
}

export interface PairData {
  kind: 'consecutive' | 'first_last';
  rows: AlignedRow[];
  /** Years between the two tellings by upload date (the upper bound on the recording date); null when a date is missing. */
  yearsAll: number | null;
  /** Years between the two tellings when BOTH have a stated recording date (PROTOCOL 4.5); else null. */
  yearsStated: number | null;
  /** Absolute difference of the two tellings' experiencer word counts; null when either is unknown. */
  lengthDiffWords: number | null;
  /** Either telling has no upload date and is dated from its ingestion time (counted in the flow; its years between tellings is approximate). */
  datedFromIngestion?: boolean;
}

export type TellingCode = 'MEANING' | 'CERTAINTY' | 'TEMPLATE_TERM';
export const TELLING_CODES: readonly TellingCode[] = ['MEANING', 'CERTAINTY', 'TEMPLATE_TERM'];

export interface TellingData {
  /** 0-based position of the telling in the person's time order. */
  order: number;
  experiencerWords: number | null;
  /** Valid telling-code rows of the telling (PROTOCOL 6e), counted per mention. */
  counts: Record<TellingCode, number>;
  /** Normalised TEMPLATE_TERM terms mentioned in the telling. */
  terms: string[];
  /** Words inside SET_PIECE runs (by code, experiencer segments only). */
  setPieceWords: number;
  /** 'ingestion': no upload date, dated from nde_vids.created_at. */
  dateSource?: 'upload' | 'ingestion';
}

export interface PersonData {
  /** Opaque in-memory key (the person code). It is NEVER written to an output. */
  key: string;
  /** The person's number of videos in the frozen snapshot (before de-duplication; one recording posted on several channels counts more than once) (PROTOCOL 4.6); raw rt_snapshot rows, so videos and not tellings, and not the capped number coded; null when unknown. */
  snapshotVideos: number | null;
  /** SET_PIECE words / experiencer words over the person's tellings (the rehearsal measure); null when unknown. */
  setPieceShare: number | null;
  pairs: PairData[];
  tellings: TellingData[];
}

export const isVolunteeredOnly = (r: AlignedRow): boolean => (!r.hasA || r.originA === 'VOLUNTEERED') && (!r.hasB || r.originB === 'VOLUNTEERED');
export const detailsIn = (r: AlignedRow): number => (r.hasA ? 1 : 0) + (r.hasB ? 1 : 0);

export interface PairTally {
  /** Details in the counted rows (the Dice denominator: details in telling 1 + details in telling 2). */
  details: number;
  /** Details in the rows of each share key. */
  byKey: Record<ShareKey, number>;
  rowsCounted: number;
  /** Rows of the part left out of the volunteered-only score because a detail came after a specific question or is unclear. */
  rowsNotVolunteered: number;
}

const zeroKeys = (): Record<ShareKey, number> => ({ CONSISTENT: 0, SIMILAR: 0, CONTRADICTORY_CONFIRMED: 0, CONTRADICTORY_NOT_CONFIRMED: 0, OMITTED: 0, NEW: 0, OTHER: 0 });

export function shareKeyOf(r: Pick<AlignedRow, 'code' | 'ruling'>): ShareKey {
  if (r.code !== 'CONTRADICTORY') return r.code;
  return r.ruling === 'confirmed' ? 'CONTRADICTORY_CONFIRMED' : 'CONTRADICTORY_NOT_CONFIRMED';
}

/**
 * Tally of one pair over the given parts (one part, or both pooled), volunteered details only. align-v4 rows (r.v4 set): each DISTINCT
 * detail is counted once per share key (a repeat takes its head's code and names the same partner, so per-row counting would count the
 * partner twice; with one-to-one links this equals Dice). Rows of align-v1 to v3 have no ids here and are counted per row, as before.
 */
export function tallyPair(rows: ReadonlyArray<AlignedRow>, parts: readonly Part[]): PairTally {
  const t: PairTally = { details: 0, byKey: zeroKeys(), rowsCounted: 0, rowsNotVolunteered: 0 };
  const seen = new Map<ShareKey, Set<number>>();
  for (const r of rows) {
    if (r.part === 'MIXED' || !parts.includes(r.part)) continue;
    if (!isVolunteeredOnly(r)) { t.rowsNotVolunteered++; continue; }
    const key = shareKeyOf(r);
    let d = detailsIn(r);
    if (r.v4) {
      const s = seen.get(key) ?? seen.set(key, new Set()).get(key)!;
      d = 0;
      for (const id of [r.hasA ? r.v4.idA : null, r.hasB ? r.v4.idB : null]) if (id !== null && !s.has(id)) { s.add(id); d++; }
    }
    t.details += d;
    t.byKey[key] += d;
    t.rowsCounted++;
  }
  return t;
}

/**
 * The AI-CONS sensitivity reading of align-v4 rows (S4-LOOKUP-DESIGN.md §6): a repeat is OTHER, on its own side only, instead of taking
 * its head's code. Rows without a repeat are unchanged.
 */
export function repeatsAsOther(rows: ReadonlyArray<AlignedRow>): AlignedRow[] {
  return rows.map((r) => {
    if (!r.v4?.repeat) return r;
    const a = r.v4.repeat === 'a';
    return {
      ...r, code: 'OTHER', ruling: null, hasA: a, hasB: !a, originA: a ? r.originA : null, originB: a ? null : r.originB,
      v4: { ...r.v4, idA: a ? r.v4.idA : null, idB: a ? null : r.v4.idB, supplementary: false },
    };
  });
}

export function personsRepeatsAsOther(persons: readonly PersonData[]): PersonData[] {
  return persons.map((p) => ({ ...p, pairs: p.pairs.map((pr) => ({ ...pr, rows: repeatsAsOther(pr.rows) })) }));
}

/** The share of one key in a pair over the given parts, or null when the pair has no counted detail there. */
export function pairShare(pair: PairData, parts: readonly Part[], key: ShareKey): number | null {
  const t = tallyPair(pair.rows, parts);
  return t.details === 0 ? null : t.byKey[key] / t.details;
}

/** Mean over a person's pairs of f(pair), skipping pairs where f is null; null when no pair is usable. */
export function personMean(p: PersonData, f: (pair: PairData) => number | null): number | null {
  let s = 0, n = 0;
  for (const pr of p.pairs) { const v = f(pr); if (v !== null) { s += v; n++; } }
  return n === 0 ? null : s / n;
}

/** Same, but also returns how many pairs were used. */
export function personMeanN(p: PersonData, f: (pair: PairData) => number | null): { mean: number | null; pairs: number } {
  let s = 0, n = 0;
  for (const pr of p.pairs) { const v = f(pr); if (v !== null) { s += v; n++; } }
  return { mean: n === 0 ? null : s / n, pairs: n };
}

/** A person with usable confirmatory data: at least one pair with volunteered details in BOTH parts. */
export interface ConfPerson {
  key: string;
  pairs: number;
  setPieceShare: number | null;
  consNde: number; consBs: number; diffCons: number;
  contraNde: number; contraBs: number; diffContra: number;
}

/**
 * PREREGISTRATION C1 / C2 inputs of one person. For every pair that has volunteered details in both NDE and BACKSTORY, the pair's NDE
 * score minus its BACKSTORY score; the person's value is the mean of these over their pairs (consecutive pairs and the first-to-last pair).
 * A pair missing either part cannot give a within-pair difference and is left out; a person with no such pair is out of C1 and C2.
 */
export function confPerson(p: PersonData): ConfPerson | null {
  let n = 0, cN = 0, cB = 0, kN = 0, kB = 0;
  for (const pr of p.pairs) {
    const a = tallyPair(pr.rows, ['NDE']);
    const b = tallyPair(pr.rows, ['BACKSTORY']);
    if (a.details === 0 || b.details === 0) continue;
    n++;
    cN += a.byKey.CONSISTENT / a.details;
    cB += b.byKey.CONSISTENT / b.details;
    kN += a.byKey.CONTRADICTORY_CONFIRMED / a.details;
    kB += b.byKey.CONTRADICTORY_CONFIRMED / b.details;
  }
  if (n === 0) return null;
  const consNde = cN / n, consBs = cB / n, contraNde = kN / n, contraBs = kB / n;
  return { key: p.key, pairs: n, setPieceShare: p.setPieceShare, consNde, consBs, diffCons: consNde - consBs, contraNde, contraBs, diffContra: contraNde - contraBs };
}

export const byKey = <T extends { key: string }>(xs: readonly T[]): T[] => [...xs].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
