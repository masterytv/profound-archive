/**
 * align-v3 for the readers (s6 pilot marking, s8b audit, s7 load and assemble, the recall comparison). Pure (no database, no API), except
 * resolveV4Run, which reads the ids of an align-v4 run's supplementary details (SELECT only).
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
import { selectAllKeyset, type Db } from '../lib/supabase';
import type { StoredReviewItem, V3Flags } from './v3-logic';

/** rt_marks.target_id of the owner's ruling on an align-v3 review item: the stored detail ids, earlier telling first (no person code). */
export const V3_REVIEW_TARGET_PREFIX = 'v3cx:';
export const reviewTargetId = (detailIdA: number, detailIdB: number): string => `${V3_REVIEW_TARGET_PREFIX}${detailIdA}:${detailIdB}`;
export const detailKey = (detailIdA: number, detailIdB: number): string => `${detailIdA}:${detailIdB}`;

interface RunLike { id: string; params: Record<string, any> }

/**
 * align-v4 (s4/v4-stage.ts) records its chain under params.v4 and keeps align-v3's review model: the same StoredReviewItem list in
 * params.v4.review and the same 'v3cx:<a>:<b>' ruling key. The readers below take either namespace.
 */
const alignNs = (run: RunLike): Record<string, any> | null => run.params?.v3 ?? run.params?.v4 ?? null;

/** An align-v3 or align-v4 run (step or composed): its review items are keyed by detail pair. */
export const isV3Run = (run: RunLike): boolean => alignNs(run) !== null;
export const isV4Run = (run: RunLike): boolean => (run.params?.v3 === undefined || run.params?.v3 === null) && run.params?.v4 !== undefined && run.params?.v4 !== null;

/**
 * Readers take an align-v3 / v4 run only when it is a COMPOSED run: a step run's rows are receipts (story_part 'v3:<key>'), not alignments.
 * `who` names the reader in the message.
 */
export function assertComposedIfV3(run: RunLike, who: string): void {
  const ns = alignNs(run);
  if (ns !== null && ns.step !== 'compose') {
    const v = isV4Run(run) ? 'align-v4' : 'align-v3';
    throw new Error(`${who}: run ${run.id} is an ${v} ${String(ns.step)} step run; give the composed run (<base>-${'c1'} or another compose version) instead`);
  }
}

/** The review items an align-v3 / v4 composed run recorded (null: not such a run). */
export function v3ReviewOf(run: RunLike): StoredReviewItem[] | null {
  const ns = alignNs(run);
  if (ns === null) return null;
  assertComposedIfV3(run, 'align-v3 review');
  const items = ns.review as StoredReviewItem[] | undefined;
  if (!Array.isArray(items)) throw new Error(`align-v3 composed run ${run.id} records no review items (params.${isV4Run(run) ? 'v4' : 'v3'}.review)`);
  if (isV4Run(run) && items.some((x) => x.detail_id_a < 0 || x.detail_id_b < 0)) throw new Error(`align-v4 composed run ${run.id}: its review items name supplementary details by placeholder; read the run through resolveV4Run first`);
  return items;
}

/**
 * An align-v4 composed run as the readers take it: the placeholder ids its parameters give its supplementary details (params.v4.review,
 * params.v4.supplementary) replaced by their rt_details ids, read by video and seq from its look-up run (written at its --resume; the
 * rows were checked for an exact match then, and rows are append-only). Any other run is returned as it is. SELECT only.
 */
export async function resolveV4Run<T extends RunLike>(db: Db, run: T): Promise<T> {
  if (!isV4Run(run) || run.params.v4.step !== 'compose') return run;
  const xs = run.params.v4.supplementary as Array<{ video_id: string; seq: number; placeholder_id: number }> | undefined;
  if (!Array.isArray(xs)) throw new Error(`align-v4 composed run ${run.id} records no supplementary details (params.v4.supplementary)`);
  const lookup = String(run.params.v4.step_runs?.lookup ?? '');
  const byPh = new Map<number, number>();
  if (xs.length) {
    if (!lookup) throw new Error(`align-v4 composed run ${run.id} names supplementary details but records no look-up run`);
    const have = await selectAllKeyset<{ id: number; video_id: string; seq: number } & Record<string, unknown>>(db, 'rt_details', 'id, video_id, seq', 'id', (q) => q.eq('run_id', lookup));
    const idOf = new Map(have.map((r) => [`${r.video_id}:${r.seq}`, Number(r.id)]));
    for (const x of xs) {
      const id = idOf.get(`${x.video_id}:${x.seq}`);
      if (id === undefined) throw new Error(`align-v4 composed run ${run.id}: supplementary detail ${x.video_id}:${x.seq} has no rt_details row in ${lookup} (the composed run's --resume writes it)`);
      byPh.set(Number(x.placeholder_id), id);
    }
  }
  const real = (id: number) => { if (id >= 0) return id; const r = byPh.get(id); if (r === undefined) throw new Error(`align-v4 composed run ${run.id}: placeholder ${id} is not one of its supplementary details`); return r; };
  const review = ((run.params.v4.review ?? []) as StoredReviewItem[]).map((x) => ({ ...x, detail_id_a: real(x.detail_id_a), detail_id_b: real(x.detail_id_b) }));
  const supplementary = xs.map((x) => ({ ...x, detail_id: byPh.get(Number(x.placeholder_id))! }));
  return { ...run, params: { ...run.params, v4: { ...run.params.v4, review, supplementary } } };
}

/** align-v4 composed run: repeat detail id -> its head's detail id (one owner ruling on a head applies to its repeats). Null: not align-v4. */
export function v4RepeatsOf(run: RunLike): Map<number, number> | null {
  if (!isV4Run(run)) return null;
  assertComposedIfV3(run, 'align-v4 repeats');
  const xs = run.params.v4.repeats as Array<[string, number, number]> | undefined;
  if (!Array.isArray(xs)) throw new Error(`align-v4 composed run ${run.id} records no repeat links (params.v4.repeats)`);
  return new Map(xs.map(([, r, h]) => [Number(r), Number(h)]));
}

/** align-v4 composed run: the ids of the supplementary details its rows name (rt_details rows of its look-up run). Null: not align-v4. */
export function v4SupplementaryOf(run: RunLike): number[] | null {
  if (!isV4Run(run)) return null;
  const xs = run.params.v4.supplementary as Array<{ detail_id?: number }> | undefined;
  if (!Array.isArray(xs)) throw new Error(`align-v4 composed run ${run.id} records no supplementary details (params.v4.supplementary)`);
  if (xs.some((x) => typeof x.detail_id !== 'number')) throw new Error(`align-v4 composed run ${run.id}: its supplementary details carry placeholder ids; read the run through resolveV4Run first`);
  return xs.map((x) => Number(x.detail_id));
}

/** The ruling key of a row's detail pair, a repeat replaced by its head on either side (align-v4: one ruling per head). */
export function headPair(a: number | null, b: number | null, repeats: ReadonlyMap<number, number> | null | undefined): [number | null, number | null] {
  if (!repeats) return [a, b];
  return [a === null ? null : repeats.get(a) ?? a, b === null ? null : repeats.get(b) ?? b];
}

export function v3FlagsOf(run: RunLike): V3Flags | null {
  if (run.params?.v3 === undefined || run.params?.v3 === null) return null;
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

/**
 * align-v4: withContradictions, then the repeats of each chosen item's two heads follow it (a repeat took its head's code and names the
 * same partner, so it is CONTRADICTORY with that partner again). `heads`: repeat -> head (v4RepeatsOf).
 */
export function withContradictionsV4<T extends ContraRowLike>(rows: ReadonlyArray<T>, items: ReadonlyArray<StoredReviewItem>, pick: (it: StoredReviewItem) => boolean, heads: ReadonlyMap<number, number>): WithContradictions<T> {
  const w = withContradictions(rows, items, pick);
  let out = w.rows;
  for (const it of items) {
    if (!pick(it) || w.notApplicable.includes(it)) continue;
    out = out.map((r) => {
      if (r.pair_id !== it.pair_id || !r.valid) return r;
      if (r.detail_id_a !== null && heads.get(r.detail_id_a) === it.detail_id_a && (r.detail_id_b === null || r.detail_id_b === it.detail_id_b)) return { ...r, detail_id_b: it.detail_id_b, change_code: 'CONTRADICTORY', similar_subtype: null, covered: true };
      if (r.detail_id_b !== null && heads.get(r.detail_id_b) === it.detail_id_b && (r.detail_id_a === null || r.detail_id_a === it.detail_id_a)) return { ...r, detail_id_a: it.detail_id_a, change_code: 'CONTRADICTORY', similar_subtype: null, covered: true };
      return r;
    });
  }
  return { ...w, rows: out };
}
