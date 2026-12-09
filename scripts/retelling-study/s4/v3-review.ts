/**
 * align-v3 for the readers (s6 pilot marking, s8b audit, s7 load and assemble, the recall comparison). Pure: no database, no API.
 *
 * Step 4 recodes the step-2 / step-3 CONTRADICTORY (§13 row, owner's decision): keep stays CONTRADICTORY, similar -> SIMILAR, consistent
 * -> CONSISTENT, not_same -> both details unpaired. Every one of them still goes to the owner's review with step 4's answer and result, and
 * the composed run records them in params.v3.review (s4/v3-stage.ts planCompose). So the readers take the review items from there, not from
 * the composed rows' CONTRADICTORY, and a review ruling is keyed by the DETAIL pair (reviewTargetId), never by a composed row id: it stays
 * valid when the same step runs are composed again under a new compose version, and it can name a pair that has no row of its own any more.
 *
 * withContradictions puts chosen review items back into a pair's composed rows as CONTRADICTORY: every item for the recall comparison (the
 * recall check has no step 4, so the primary's step-2 / step-3 view is compared), and in S7 the ones the owner CONFIRMED, which count as
 * CONTRADICTORY whatever step 4 made of them.
 */
import type { StoredReviewItem, V3Flags } from './v3-logic';

/** rt_marks.target_id of the owner's ruling on an align-v3 review item: the stored detail ids, earlier telling first (no person code). */
export const V3_REVIEW_TARGET_PREFIX = 'v3cx:';
export const reviewTargetId = (detailIdA: number, detailIdB: number): string => `${V3_REVIEW_TARGET_PREFIX}${detailIdA}:${detailIdB}`;
export const detailKey = (detailIdA: number, detailIdB: number): string => `${detailIdA}:${detailIdB}`;

interface RunLike { id: string; params: Record<string, any> }

export const isV3Run = (run: RunLike): boolean => run.params?.v3 !== undefined && run.params?.v3 !== null;

/**
 * Readers take an align-v3 run only when it is a COMPOSED run: a step run's rows are receipts (story_part 'v3:<key>'), not alignments.
 * `who` names the reader in the message.
 */
export function assertComposedIfV3(run: RunLike, who: string): void {
  if (isV3Run(run) && run.params.v3.step !== 'compose') {
    throw new Error(`${who}: run ${run.id} is an align-v3 ${String(run.params.v3.step)} step run; give the composed run (<base>-${'c1'} or another compose version) instead`);
  }
}

/** The review items an align-v3 composed run recorded (null: not an align-v3 run). */
export function v3ReviewOf(run: RunLike): StoredReviewItem[] | null {
  if (!isV3Run(run)) return null;
  assertComposedIfV3(run, 'align-v3 review');
  const items = run.params.v3.review as StoredReviewItem[] | undefined;
  if (!Array.isArray(items)) throw new Error(`align-v3 composed run ${run.id} records no review items (params.v3.review)`);
  return items;
}

export function v3FlagsOf(run: RunLike): V3Flags | null {
  if (!isV3Run(run)) return null;
  return (run.params.v3.flags as V3Flags | undefined) ?? null;
}

/** The fields withContradictions reads and writes. */
export interface ContraRowLike {
  id: number;
  pair_id: string;
  detail_id_a: number | null;
  detail_id_b: number | null;
  change_code: string | null;
  valid: boolean;
  similar_subtype?: string | null;
  covered?: boolean | null;
}

export interface WithContradictions<T> {
  rows: T[];
  /** items whose composed row was recoded by step 4 (SIMILAR / CONSISTENT), now CONTRADICTORY again */
  recoded: number;
  /** items step 4 unpaired: their two one-sided rows replaced by one CONTRADICTORY row (id: minus the earlier detail's row id) */
  rejoined: number;
  /** items that could not be put back: one of the details is now in another pair, or a row is missing (counted, left as composed) */
  notApplicable: StoredReviewItem[];
}

/**
 * Puts the chosen review items back as CONTRADICTORY rows. `rows` are the composed rows of the pairs concerned (one attempt). An item whose
 * row is still CONTRADICTORY (keep, failed, or no step 4) needs nothing. Pure: returns new rows; the input is not changed.
 */
export function withContradictions<T extends ContraRowLike>(rows: ReadonlyArray<T>, items: ReadonlyArray<StoredReviewItem>, pick: (it: StoredReviewItem) => boolean): WithContradictions<T> {
  let out: T[] = [...rows];
  let recoded = 0, rejoined = 0;
  const notApplicable: StoredReviewItem[] = [];
  for (const it of items) {
    if (!pick(it)) continue;
    const mine = (r: T) => r.pair_id === it.pair_id && r.valid;
    const both = out.find((r) => mine(r) && r.detail_id_a === it.detail_id_a && r.detail_id_b === it.detail_id_b);
    if (both) {
      if (both.change_code === 'CONTRADICTORY') continue;
      out = out.map((r) => (r === both ? { ...r, change_code: 'CONTRADICTORY', similar_subtype: null } : r));
      recoded++;
      continue;
    }
    const ra = out.find((r) => mine(r) && r.detail_id_a === it.detail_id_a && r.detail_id_b === null);
    const rb = out.find((r) => mine(r) && r.detail_id_a === null && r.detail_id_b === it.detail_id_b);
    if (!ra || !rb) { notApplicable.push(it); continue; }
    const joined = { ...ra, id: -ra.id, detail_id_b: it.detail_id_b, change_code: 'CONTRADICTORY', similar_subtype: null, covered: true } as T;
    out = [...out.filter((r) => r !== ra && r !== rb), joined];
    rejoined++;
  }
  return { rows: out, recoded, rejoined, notApplicable };
}
