/**
 * S4 contradiction recall check (PROTOCOL section 8a, pilot only).
 *
 *   "On 15 random pilot pairs, a second, different model independently looks for contradictions the first one
 *    missed. The owner rules on every disagreement. This estimates how many contradictions the pipeline misses."
 *
 * What this produces:
 *   - a separate rt_runs row (stage S4, scope pilot, its own estimate and cap, params.recall_check) whose requests are
 *     the same align prompt on a seeded sample of 15 of the pilot's pairs, sent to a DIFFERENT model than the primary
 *     run used (RT_MODEL_RECALL, which must be set); its A/B order is drawn with its own seed;
 *   - rt_alignments rows with check_role = 'recall_check' (the migration's allowed value) under that run id;
 *   - a code-only disagreement list for the owner (ids only, never text): details the recall model codes CONTRADICTORY
 *     that the primary run did not (possible misses), and details the primary run coded CONTRADICTORY that the recall
 *     model did not. Both kinds go to the owner (S6). Counting of misses is done on the owner's rulings, not here.
 *
 * Nothing here updates or deletes a row, and the primary run is only read.
 */
import { RECALL_PAIRS, RECALL_SEED } from '../lib/config';
import { compareStr, seedRank } from '../lib/hash';
import { readEnv, type Env } from '../lib/env';
import { selectAllKeyset, type Db } from '../lib/supabase';
import { chunk, planSha256 } from '../lib/stage-common';
import type { StudyPerson } from '../lib/cohort';
import { judgementOf, pairStates, type PairVerdict } from './flow';
import type { PlannedPair, S4Plan } from './stage';
import { v3ReviewOf, withContradictions } from './v3-review';

export class RecallCheckError extends Error {
  constructor(message: string) { super(message); this.name = 'RecallCheckError'; }
}

/** The `n` pairs with the lowest seeded rank (sha256 of seed and pair id). Deterministic; independent of input order. */
export function sampleRecallPairs<T extends { pair_id: string }>(pairs: ReadonlyArray<T>, seed: string, n: number): T[] {
  const uniq = [...new Map(pairs.map((p) => [p.pair_id, p])).values()];
  return uniq
    .map((p) => ({ p, r: seedRank(seed, p.pair_id) }))
    .sort((x, y) => compareStr(x.r, y.r) || compareStr(x.p.pair_id, y.p.pair_id))
    .slice(0, n)
    .map((x) => x.p)
    .sort((x, y) => compareStr(x.pair_id, y.pair_id));
}

export type RecallEnvName = 'RT_MODEL_RECALL' | 'RT_MODEL_ALIGN' | 'RT_MODEL_SEGMENT';

/**
 * The model of the recall check: RT_MODEL_RECALL, which MUST be set explicitly and MUST differ from the model the primary
 * run used (PROTOCOL 13, 2026-12-07 decision 5: primary on Haiku -> recall on Sonnet, and the reverse). There is no fallback
 * to the other configured models: a silent choice of the second model is how a recall check ends up not independent.
 * No model id is written in the code.
 */
export function recallModelEnv(primaryModel: string, env: Env): { envName: RecallEnvName; model: string } {
  const explicit = readEnv('RT_MODEL_RECALL', env);
  if (explicit === undefined) throw new RecallCheckError('RT_MODEL_RECALL is not set: the recall check needs an explicitly chosen second model (different from the primary run\'s)');
  if (explicit === primaryModel) throw new RecallCheckError('RT_MODEL_RECALL is the same model the primary run used; the recall check needs a different one');
  return { envName: 'RT_MODEL_RECALL', model: explicit };
}

export interface RecallParamsInput {
  primaryRunId: string;
  primaryModel: string;
  modelEnv: string;
  seed: string;
  sampleSize: number;
  poolSize: number;
  pairIds: string[];
}

/** rt_runs.params.recall_check of the recall run. */
export function recallParams(i: RecallParamsInput): Record<string, unknown> {
  return {
    primary_run_id: i.primaryRunId, primary_model: i.primaryModel, model_env: i.modelEnv, check_role: 'recall_check',
    seed: i.seed, sample_size: i.sampleSize, pool_pairs: i.poolSize, pair_ids: i.pairIds, pair_ids_sha256: planSha256(i.pairIds),
  };
}

/** The recall plan: the sampled pairs of the primary plan and the people they belong to. */
export function recallPlan(primary: S4Plan, seed = RECALL_SEED, n = RECALL_PAIRS): { plan: S4Plan; sampled: PlannedPair[] } {
  if (primary.pairs.length < n) throw new RecallCheckError(`the primary run has only ${primary.pairs.length} pairs; the recall check needs ${n}`);
  const sampled = sampleRecallPairs(primary.pairs, seed, n);
  const codes = new Set(sampled.map((p) => p.person_code));
  const people: StudyPerson[] = primary.people.filter((p) => codes.has(p.person_code));
  return { plan: { s3_run_id: primary.s3_run_id, s2_run_id: primary.s2_run_id, people, pairs: sampled }, sampled };
}

// ---- disagreements ---------------------------------------------------------------------------------------------------

export interface AlignRowLite {
  pair_id: string;
  attempt: number;
  detail_id_a: number | null;
  detail_id_b: number | null;
  change_code: string | null;
  valid: boolean;
  error?: string | null;
}

export interface Disagreement {
  pair_id: string;
  detail_id_a: number;
  detail_id_b: number;
}

export interface RecallComparison {
  pairs: number;
  /** Detail pairs coded CONTRADICTORY by both. */
  both: number;
  /** CONTRADICTORY in the recall check only: contradictions the primary run may have missed. */
  recallOnly: Disagreement[];
  /** CONTRADICTORY in the primary run only. */
  primaryOnly: Disagreement[];
  /** Pairs on which the two models gave a different same-event verdict (the owner rules on these too). */
  sameEventDiffs: Array<{ pair_id: string; primary: PairVerdict; recall: PairVerdict }>;
  /** Pairs where one side has no valid answer at all (the owner decides what to do with them). */
  pairsWithoutAnswer: { primary: string[]; recall: string[] };
}

/** Valid CONTRADICTORY detail pairs of the highest attempt of each pair. */
function contradictions(rows: ReadonlyArray<AlignRowLite>): { byPair: Map<string, Set<string>>; answered: Set<string> } {
  const top = new Map<string, number>();
  for (const r of rows) top.set(r.pair_id, Math.max(top.get(r.pair_id) ?? 0, r.attempt));
  const byPair = new Map<string, Set<string>>();
  const answered = new Set<string>();
  for (const r of rows) {
    if (r.attempt !== top.get(r.pair_id)) continue;
    const j = judgementOf(r.error ?? null);
    if (r.valid || j === 'yes' || j === 'no' || j === 'unclear') answered.add(r.pair_id);
    if (r.valid && r.change_code === 'CONTRADICTORY' && r.detail_id_a !== null && r.detail_id_b !== null) {
      (byPair.get(r.pair_id) ?? byPair.set(r.pair_id, new Set()).get(r.pair_id)!).add(`${r.detail_id_a}:${r.detail_id_b}`);
    }
  }
  return { byPair, answered };
}

/** Compares the CONTRADICTORY detail pairs of the primary run and the recall check on the sampled pairs. Pure. */
export function compareRecall(pairIds: ReadonlyArray<string>, primary: ReadonlyArray<AlignRowLite>, recall: ReadonlyArray<AlignRowLite>): RecallComparison {
  const P = contradictions(primary), R = contradictions(recall);
  const out: RecallComparison = { pairs: pairIds.length, both: 0, recallOnly: [], primaryOnly: [], sameEventDiffs: [], pairsWithoutAnswer: { primary: [], recall: [] } };
  const vp = pairStates(pairIds.map((id) => ({ pair_id: id, person_code: '' })), primary.map((r) => ({ ...r, person_code: '', error: r.error ?? null })));
  const vr = pairStates(pairIds.map((id) => ({ pair_id: id, person_code: '' })), recall.map((r) => ({ ...r, person_code: '', error: r.error ?? null })));
  const dis = (pair_id: string, k: string): Disagreement => { const [a, b] = k.split(':').map(Number); return { pair_id, detail_id_a: a, detail_id_b: b }; };
  for (const id of [...pairIds].sort(compareStr)) {
    if (vp.get(id)!.verdict !== vr.get(id)!.verdict) out.sameEventDiffs.push({ pair_id: id, primary: vp.get(id)!.verdict, recall: vr.get(id)!.verdict });
    if (!P.answered.has(id)) out.pairsWithoutAnswer.primary.push(id);
    if (!R.answered.has(id)) out.pairsWithoutAnswer.recall.push(id);
    const p = P.byPair.get(id) ?? new Set<string>(), r = R.byPair.get(id) ?? new Set<string>();
    for (const k of [...r].sort()) { if (p.has(k)) out.both++; else out.recallOnly.push(dis(id, k)); }
    for (const k of [...p].sort()) if (!r.has(k)) out.primaryOnly.push(dis(id, k));
  }
  return out;
}

/** Printable report: counts and ids only (pair ids carry person codes: never publish this per person, PROTOCOL 11). */
export function recallReportLines(c: RecallComparison): string[] {
  const L = [
    `RECALL CHECK (PROTOCOL 8a): ${c.pairs} pairs; CONTRADICTORY by both models: ${c.both}; recall check only (possible misses): ${c.recallOnly.length}; primary only: ${c.primaryOnly.length}`,
    '  The owner rules on EVERY disagreement below (S6). ids only; pair ids contain person codes, so keep this list out of public files.',
  ];
  for (const d of c.sameEventDiffs) L.push(`  same-event verdict differs  ${d.pair_id}  primary ${d.primary}  recall check ${d.recall}`);
  for (const d of c.recallOnly) L.push(`  recall-only  ${d.pair_id}  detail A ${d.detail_id_a}  detail B ${d.detail_id_b}`);
  for (const d of c.primaryOnly) L.push(`  primary-only ${d.pair_id}  detail A ${d.detail_id_a}  detail B ${d.detail_id_b}`);
  if (c.pairsWithoutAnswer.primary.length) L.push(`  no valid primary answer for: ${c.pairsWithoutAnswer.primary.join(', ')}`);
  if (c.pairsWithoutAnswer.recall.length) L.push(`  no valid recall answer for: ${c.pairsWithoutAnswer.recall.join(', ')}`);
  return L;
}

const COLS = 'id, pair_id, attempt, detail_id_a, detail_id_b, change_code, valid, error';

async function readRows(db: Db, runId: string, role: 'primary' | 'recall_check', pairIds: readonly string[]): Promise<AlignRowLite[]> {
  const out: AlignRowLite[] = [];
  for (const ids of chunk(pairIds, 50)) {
    out.push(...await selectAllKeyset<AlignRowLite & Record<string, unknown>>(db, 'rt_alignments', COLS, 'id', (q) => q.eq('run_id', runId).eq('check_role', role).in('pair_id', ids as string[])));
  }
  return out;
}

/**
 * The primary rows the recall check is compared with. An align-v3 primary's step 4 recodes or unpairs some step-2 / step-3 CONTRADICTORY;
 * the recall check has no step 4, so every recorded review item is put back as CONTRADICTORY first (s4/v3-review.ts): steps 1 to 3 against
 * steps 1 to 3.
 */
export function primaryRowsForRecall<T extends AlignRowLite & { id: number }>(primaryRun: { id: string; params: Record<string, any> }, rows: ReadonlyArray<T>): T[] {
  if (primaryRun.params?.v4) throw new Error(`run ${primaryRun.id} is an align-v4 run: its recall check is compared on the raw head answers (s4/v4-stage.ts readV4RecallComparison)`);
  const items = v3ReviewOf(primaryRun);
  if (items === null) return [...rows];
  return withContradictions(rows.map((r) => ({ ...r, valid: r.valid === true })), items, () => true).rows;
}

/** Read-only: compares a recall run with its primary run, from rt_alignments. */
export async function readRecallComparison(db: Db, recallRunId: string, primaryRunId: string, pairIds: readonly string[]): Promise<RecallComparison> {
  const [primary, recall] = [await readRows(db, primaryRunId, 'primary', pairIds), await readRows(db, recallRunId, 'recall_check', pairIds)];
  const { data, error } = await db.from('rt_runs').select('id, params').eq('id', primaryRunId);
  if (error) throw new Error(`read rt_runs failed: ${error.message}`);
  const run = ((data ?? []) as unknown as Array<{ id: string; params: Record<string, any> }>)[0];
  if (!run) throw new Error(`no rt_runs row ${primaryRunId}`);
  return compareRecall(pairIds, primaryRowsForRecall(run, primary as Array<AlignRowLite & { id: number }>), recall);
}
