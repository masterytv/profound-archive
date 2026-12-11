/**
 * Helpers shared by the S2, S3 and S4 stage modules.
 */
import { MODE_TAG, PROMPT_VERSION, RETRY_ORDER_SEED, STAGE_SETTINGS, STUDY_DATE_TAG, type PaidStage, type StudyMode } from './config';
import { canonicalJson, sha256Hex } from './hash';
import { loadStagePrompt, type StagePrompt } from './rt-prompts';
import { requireEnv, type Env } from './env';
import { selectAllKeyset, type Db } from './supabase';
import type { SnapshotRow } from './snapshot';
import type { Effort } from '../../book-tally/lib/batch';
import type { RunRow } from './engine';

export function defaultRunId(stage: PaidStage, mode: StudyMode): string {
  const id = `rt-${STAGE_SETTINGS[stage].tag}-${MODE_TAG[mode]}-${STUDY_DATE_TAG}`;
  assertRunId(id);
  return id;
}

export function assertRunId(id: string): void {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error(`bad run id "${id}" (must match ^[A-Za-z0-9_-]{1,32}$; it is part of every batch custom_id)`);
}

/** Model id for a stage, from the environment only (RT_MODEL_SEGMENT for S2 and S3, RT_MODEL_ALIGN for S4). */
export function modelFor(stage: PaidStage, env: Env = process.env): string {
  return requireEnv(STAGE_SETTINGS[stage].modelEnv, env);        // only the variable this stage needs, so an S2 estimate does not need the S4 model
}

/** Stable JSON (sorted keys) hash of a plan, recorded in rt_runs.params so a changed plan is noticed. */
export function planSha256(plan: unknown): string {
  return sha256Hex(canonicalJson(plan));
}

export function snapshotMap(rows: ReadonlyArray<SnapshotRow>): Map<string, SnapshotRow> {
  return new Map(rows.map((r) => [r.video_id, r]));
}

export function chunk<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** raw_response_id -> number of rows in `table` for this run (keyset-paged; no text columns). */
export async function rowCountsByRaw(db: Db, table: string, runId: string): Promise<Map<number, number>> {
  const rows = await selectAllKeyset<{ id: number; raw_response_id: number | null }>(db, table, 'id, raw_response_id', 'id', (q) => q.eq('run_id', runId));
  const m = new Map<number, number>();
  for (const r of rows) if (r.raw_response_id != null) m.set(r.raw_response_id, (m.get(r.raw_response_id) ?? 0) + 1);
  return m;
}

export interface StageParamsInput {
  stage: PaidStage;
  mode: StudyMode;
  prompt: StagePrompt;
  maxTokens: number;
  effort: Effort;
  snapshotRunId: string;
  s1RunId: string;
  plan: unknown;
  extra?: Record<string, unknown>;
}

export function stageParams(i: StageParamsInput): Record<string, unknown> {
  return {
    stage: i.stage,
    mode: i.mode,
    prompt: { name: i.prompt.name, version: i.prompt.version, sha256: i.prompt.sha256 },
    model_env: STAGE_SETTINGS[i.stage].modelEnv,
    effort: i.effort,
    max_tokens: i.maxTokens,
    snapshot_run_id: i.snapshotRunId,
    s1_run_id: i.s1RunId,
    plan: i.plan,
    plan_sha256: planSha256(i.plan),
    retry_order_seed: RETRY_ORDER_SEED,
    ...(i.extra ?? {}),
  };
}

/** The prompt a run was planned with, re-loaded from the file and checked against the recorded hash. */
export function promptOfRun(run: Pick<RunRow, 'id' | 'params'>, name: string): StagePrompt {
  const rec = run.params.prompt as { name?: string; version?: string; sha256?: string } | undefined;
  if (!rec?.sha256) throw new Error(`run ${run.id} records no prompt hash`);
  const p = loadStagePrompt(name, rec.version ?? PROMPT_VERSION);
  if (p.sha256 !== rec.sha256) {
    throw new Error(`prompt ${name}-${p.version} on disk (${p.sha256.slice(0, 12)}) differs from the one run ${run.id} was planned with (${rec.sha256.slice(0, 12)}); prompts are never edited in place`);
  }
  return p;
}

/**
 * The NDE elements study stores its runs as stage 'S3' (rt_runs allows no other name; params.elements marks them). They hold no S3 details, so
 * every reader that accepts an S3 run refuses one of them.
 */
export function assertNotElementsRun(run: Pick<RunRow, 'id' | 'stage' | 'params'>, who: string): void {
  if (run.stage === 'S3' && run.params?.elements) throw new Error(`${who}: run ${run.id} is an NDE elements run (stage S3 only by name), not an S3 detail extraction; refusing`);
}

/** Refuses a run whose stored plan no longer hashes to the plan_sha256 recorded with it. */
export function assertPlanIntact(run: Pick<RunRow, 'id' | 'params'>): void {
  if (planSha256(run.params.plan) !== run.params.plan_sha256) throw new Error(`run ${run.id}: the stored plan does not match its recorded hash; refusing`);
}
