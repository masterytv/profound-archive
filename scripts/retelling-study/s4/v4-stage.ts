/**
 * S4 align-v4 ("look-up"): the step runs and the composed run (s4/v4-logic.ts for the rules; lib/config.ts S4V4; S4-LOOKUP-DESIGN.md).
 * It mirrors align-v3 (s4/v3-stage.ts) and reuses its engine pieces: receipts (one rt_alignments row per stored response, story_part
 * 'v3:<key>', read back by readOutcomes), keys fixed at planning time and checked by their hash, no run for a step with nothing to send,
 * and a code-only composed run recorded at --estimate with the fingerprint of its rows and written at --resume in checked chunks.
 *
 *   <base>-enrich, <base>-lookup, <base>-code, <base>-contra       the primary chain (arm E: <base>-lookupe, the look-up at effort high)
 *   <base>-c1 (c2, ...)                                             the composed run (arm E: <base>-e1)
 *   recall check: <base>-lookup only (RT_MODEL_RECALL), on the primary's enrich answers; compared on the raw head answers
 *
 * Step 1 (same-event) is not run again: the chain takes the verdicts of a completed align-v3 map run (--same-event-run), and copies its
 * plan, coin (order_seed), snapshot, span rule and S3 upstream. Every step run records the chain in params.v4.chain; later steps are planned
 * from it and checked against it.
 *
 * Supplementary details (facts S3 never extracted, found by the look-up): rt_details rows of the look-up run that found them, keyed by
 * (video, seq). compose --estimate records only the rt_runs row: the rows, review items and fingerprint name each supplementary detail by
 * a placeholder id (negative, from its seq and telling) and the fingerprint covers its content. compose --resume writes the missing ones
 * (a row already there must be exactly the one needed; rows of other compose versions are left alone), then the rows with the placeholders
 * replaced by the rt_details ids; every refusal comes before the first insert. The readers resolve the placeholders of params.v4 by
 * (video, seq) (s4/v3-review.ts resolveV4Run). No migration (checked against supabase/migrations/20261207_001_retelling_study.sql).
 */
import { RECALL_PAIRS, RECALL_SEED, S4V4, SPAN_RULE_TILED, type S4V4Step, type SpanRule, type StudyMode } from '../lib/config';
import { fetchRun, EngineError, type EngineCtx, type RunRow, type StageDef } from '../lib/engine';
import { canonicalJson, sha256Hex } from '../lib/hash';
import { assertUpstreamPilotSha, readPilotShaRecord } from '../lib/cohort';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { readSnapshot } from '../lib/snapshot';
import { rtInsert, rtUpdateRun, selectAllKeyset, type Db } from '../lib/supabase';
import { assertPlanIntact, assertRunId, chunk, promptOfRun, stageParams } from '../lib/stage-common';
import { requireEnv, type Env } from '../lib/env';
import { readS2SegmentsFor, segInfos } from '../s3/stage';
import { sameEventFlow, sameEventFlowLines, type FlowRow } from './flow';
import { parseCustomId } from '../../book-tally/lib/batch';
import type { CheckRole } from './logic';
import { recallModelEnv, recallPlan, RecallCheckError } from './recall';
import type { S4Plan } from './stage';
import { chainState, keysSha, makeReceiptStage, readOutcomes, type StepWork, type V3Chain } from './v3-stage';
import type { ChainPair, ComposedRow, Outcome, StoredReviewItem } from './v3-logic';
import {
  applyCode, applyContra, applyEnrich, applyEnrichToPair, applyLookup, codeRequests, compareLookup, composeRowsV4, contraRequests, enrichRequests, flagsOfV4, lookupComparisonLines,
  lookupRequests, newV4Pair, rawHeadAnswers, reconcile, repeatLinks, reviewItemsStoredV4, suppDetailRow, suppKey, usedSupp, v4FlowLines, v4Side,
  type LookupComparison, type SuppDetail, type TellingEnrich, type V4Pair,
} from './v4-logic';

export type V4Step = S4V4Step;
export const V4_STEPS: readonly V4Step[] = ['enrich', 'lookup', 'code', 'contra'];
export const V4_RECALL_STEPS: readonly V4Step[] = ['lookup'];

/** What every step run of one chain records in params.v4.chain (the first step run sets it; the later ones copy it and are checked against it). */
export interface V4Chain {
  base: string;
  role: CheckRole;
  mode: StudyMode;
  order_seed: string;
  span_rule: SpanRule;
  snapshot_run_id: string;
  s1_run_id: string;
  plan: S4Plan;
  /** S3 run of the details (primary), or the primary composed run (recall check) */
  upstream_run_id: string;
  upstream_plan_sha256: unknown;
  pilot_sample_sha256?: string;
  /** the completed align-v3 map run whose same-event verdicts the chain uses, and the hash of its chain */
  same_event_run: string;
  same_event_chain_sha256: string;
  steps: V4Step[];
  model_env: Partial<Record<V4Step, string>>;
  /** the enrich run whose answers the chain uses (the primary's own, or for the recall check the primary's) */
  enrich_run: string;
  recall?: { primary_run_id: string; primary_base: string; primary_model: string; seed: string; sample_size: number; pool_pairs: number; pair_ids: string[] };
}

export type Arm = 'primary' | 'e';

export function assertBaseV4(base: string): void {
  assertRunId(base);
  if (base.length > S4V4.maxBaseLength) throw new Error(`align-v4 run base "${base}" is longer than ${S4V4.maxBaseLength} characters: its step runs ('-lookupe') would pass the 32-character run id limit`);
}

export function stepRunIdV4(base: string, step: V4Step, arm: Arm = 'primary'): string {
  if (arm === 'e' && step !== 'lookup') throw new Error('arm E re-runs the look-up only');
  const id = `${base}-${arm === 'e' ? S4V4.armE.suffix : S4V4.steps[step].suffix}`;
  assertRunId(id);
  return id;
}

/**
 * In-session answers (PROTOCOL §13 2026-12-11; s4/v4-insession.ts): a step answered by Claude Code subagents instead of the Batch API is its
 * own run '<base>-<step>i' (at most 32 characters: the base is at most 24, '-contrai' is 8), marked params.v4.answers 'in_session'. The chain
 * takes it in place of '<base>-<step>' (resolveStepRunV4). The steps that may be answered in session (enrich and look-up would also need
 * chainStateV4's enrich / look-up reads to go through the resolver).
 */
export const V4_IN_SESSION_STEPS: readonly V4Step[] = ['code', 'contra'];
export const IN_SESSION_MARK = 'in_session';

export function inSessionRunIdV4(base: string, step: V4Step): string {
  const id = `${stepRunIdV4(base, step)}i`;
  assertRunId(id);
  return id;
}

export const isInSessionRun = (run: Pick<RunRow, 'params'>): boolean => run.params?.v4?.answers === IN_SESSION_MARK;

/** An API step run has (or may have) answers: a batch id or pending marker recorded, or a raw response stored. An 'estimated' row that was never submitted has none. */
export async function apiRunHasAnswers(ctx: Pick<EngineCtx, 'db'>, run: RunRow): Promise<boolean> {
  if ((run.batch_ids ?? []).length > 0) return true;
  const { count, error } = await ctx.db.from('rt_raw_responses').select('id', { count: 'exact', head: true }).eq('run_id', run.id);
  if (error) throw new Error(`read rt_raw_responses failed: ${error.message}`);
  return (count ?? 0) > 0;
}

/**
 * The run that answers a step of a chain: the in-session run '<base>-<step>i' when it is recorded, else the API run '<base>-<step>'; null when
 * neither is. Refuses a run under the in-session id that is not marked in session, and a step that has answers from BOTH (an API run with a
 * batch or a raw response, and an in-session run). An API run that was only estimated (never submitted) does not count.
 */
export async function resolveStepRunV4(ctx: Pick<EngineCtx, 'db'>, chain: Pick<V4Chain, 'base'>, step: V4Step): Promise<{ id: string; run: RunRow; inSession: boolean } | null> {
  const apiId = stepRunIdV4(chain.base, step);
  const api = await fetchRun(ctx.db, apiId);
  if (!V4_IN_SESSION_STEPS.includes(step)) return api ? { id: apiId, run: api, inSession: false } : null;
  const insId = inSessionRunIdV4(chain.base, step);
  const ins = await fetchRun(ctx.db, insId);
  if (!ins) return api ? { id: apiId, run: api, inSession: false } : null;
  if (!isInSessionRun(ins)) throw new Error(`run ${insId} is not marked as answered in session (params.v4.answers); refusing`);
  if (api && await apiRunHasAnswers(ctx, api)) throw new Error(`step ${step} of chain ${chain.base} has answers from both the Batch API (${apiId}) and in session (${insId}); refusing: one run answers a step (tell a human)`);
  return { id: insId, run: ins, inSession: true };
}

/** The composed run: '<base>-c<n>' (primary) or '<base>-e<n>' (arm E). */
export function composedRunIdV4(base: string, version: string | undefined, arm: Arm = 'primary'): string {
  const v = version ?? (arm === 'e' ? S4V4.armEComposeVersion : S4V4.composeVersion);
  const re = arm === 'e' ? /^e[1-9][0-9]?$/ : /^c[1-9][0-9]?$/;
  if (!re.test(v)) throw new Error(`compose version "${v}" must be ${arm === 'e' ? 'e1, e2, ...' : 'c1, c2, ...'} (at most 99)`);
  const id = `${base}-${v}`;
  assertRunId(id);
  return id;
}

export const promptOfStep = (step: V4Step): StagePrompt => loadStagePrompt(S4V4.steps[step].promptName, S4V4.steps[step].promptVersion);

// ---- loading the pairs ----------------------------------------------------------------------------------------------------

async function sameEventChain(ctx: EngineCtx, runId: string): Promise<{ run: RunRow; chain: V3Chain }> {
  const run = await fetchRun(ctx.db, runId);
  if (!run) throw new Error(`same-event run ${runId} is not recorded`);
  const chain = run.params.v3?.chain as V3Chain | undefined;
  if (run.stage !== 'S4' || run.params.v3?.step !== 'map' || !chain) throw new Error(`run ${runId} is not an align-v3 map run (the same-event step align-v4 reuses)`);
  if (run.status !== 'completed') throw new Error(`same-event run ${runId} has status "${run.status}", not "completed"`);
  assertPlanIntact(run);
  return { run, chain };
}

export interface V4State {
  chain: V4Chain;
  vps: V4Pair[];
  /** the tellings of same-event pairs, in the order of their first pair, with the pair that carries their enrich receipts */
  tellings: Array<{ video: string; vp: V4Pair; side: 'A' | 'B' }>;
  enrich: Map<string, TellingEnrich>;
}

/** The pairs of a chain with the same-event step applied (align-v3's map answers), each side with its experiencer segments. */
export async function loadV4Pairs(ctx: EngineCtx, chain: V4Chain): Promise<V4State> {
  if (chain.span_rule !== SPAN_RULE_TILED) throw new Error(`align-v4 needs the ${SPAN_RULE_TILED} span rule; the chain records ${chain.span_rule}`);
  const se = await sameEventChain(ctx, chain.same_event_run);
  if (sha256Hex(canonicalJson(se.chain)) !== chain.same_event_chain_sha256) throw new Error(`same-event run ${chain.same_event_run} no longer records the chain ${chain.base} was planned with; refusing`);
  const cps: ChainPair[] = await chainState(ctx, se.chain, 'parts');
  const vids = [...new Set(chain.plan.pairs.flatMap((p) => [p.a, p.b]))];
  const segRows = await readS2SegmentsFor(ctx.db, chain.plan, vids);
  const segCache = new Map<string, ReturnType<typeof segInfos>>();
  const segsOf = (video: string, len: number) => { const hit = segCache.get(video); if (hit) return hit; const s = segInfos(segRows.get(video) ?? [], chain.span_rule, len); segCache.set(video, s); return s; };
  const vps = cps.map((cp) => newV4Pair(cp,
    v4Side('A', cp.data.A, cp.data.shownA, segsOf(cp.data.A.video, cp.data.A.nt.normalized.length)),
    v4Side('B', cp.data.B, cp.data.shownB, segsOf(cp.data.B.video, cp.data.B.nt.normalized.length))));
  const tellings: V4State['tellings'] = [];
  const seen = new Set<string>();
  for (const vp of vps) {
    if (vp.cp.verdict !== 'yes') continue;
    for (const side of ['A', 'B'] as const) { const v = (side === 'A' ? vp.A : vp.B).s.video; if (!seen.has(v)) { seen.add(v); tellings.push({ video: v, vp, side }); } }
  }
  return { chain, vps, tellings, enrich: new Map() };
}

// ---- step runs -------------------------------------------------------------------------------------------------------------

async function completedRun(ctx: EngineCtx, id: string, step: V4Step, chain: V4Chain | null): Promise<RunRow> {
  const run = await fetchRun(ctx.db, id);
  if (!run) throw new Error(`step run ${id} is not recorded; run --step ${step} first`);
  if (run.status !== 'completed') {
    const how = isInSessionRun(run)
      ? `it is answered in session: finish it with s4/v4-insession.ts --pilot --step ${step} --run-id ${run.id.replace(/-(code|contra)i$/, '')} --import --answered-by "<model> (<tool>)" (and --export --reask for missing or bad keys)`
      : `finish it first (--step ${step} --resume)`;
    throw new Error(`step run ${id} has status "${run.status}", not "completed"; ${how}`);
  }
  assertPlanIntact(run);
  if (run.params.v4?.step !== step) throw new Error(`run ${id} is not an align-v4 ${step} step run`);
  if (chain && sha256Hex(canonicalJson(run.params.v4?.chain)) !== sha256Hex(canonicalJson(chain))) throw new Error(`step run ${id} belongs to another chain than ${chain.base}; refusing`);
  return run;
}

export function requestsForV4(step: V4Step, st: V4State): StepWork[] {
  const schema = promptOfStep(step).schema;
  if (step === 'enrich') {
    return st.tellings.flatMap((t) => { const side = t.side === 'A' ? t.vp.A : t.vp.B; return enrichRequests(t.video, side.shown, side.placed, schema).map((req) => ({ pair: t.vp.cp.data.pair, req })); });
  }
  return st.vps.flatMap((vp) => (step === 'lookup' ? lookupRequests(vp, schema) : step === 'code' ? codeRequests(vp, schema) : contraRequests(vp, schema)).map((req) => ({ pair: vp.cp.data.pair, req })));
}

/** The receipts of a step run that has no run (nothing to send): no answers. */
const NONE = new Map<string, Outcome>();

/**
 * The chain state with every step BEFORE `upTo` applied ('compose': all of them), from the completed step runs. Arm E: the look-up of
 * '<base>-lookupe'; the code and contra answers are the primary's for exactly the same requests, and any other request leaves its heads
 * 'arm_e_undecided'.
 */
export async function chainStateV4(ctx: EngineCtx, chain: V4Chain, upTo: V4Step | 'compose', arm: Arm = 'primary'): Promise<V4State> {
  const st = await loadV4Pairs(ctx, chain);
  if (upTo === 'enrich') return st;
  // enrich: the chain's own run, or (recall check) the primary's, whose chain is the primary's
  const enrichRun = await completedRun(ctx, chain.enrich_run, 'enrich', chain.role === 'primary' ? chain : null);
  const eOuts = await readOutcomes(ctx.db, enrichRun.id);
  const eSchema = promptOfRun(enrichRun, S4V4.steps.enrich.promptName).schema;
  for (const t of st.tellings) {
    const side = t.side === 'A' ? t.vp.A : t.vp.B;
    // a recall-check telling the primary did not enrich (in no same-event pair of the primary): every detail is 'enrich_failed'
    const has = chain.role === 'primary' || eOuts.has(`${t.video}-e0`) || side.placed.length === 0;
    st.enrich.set(t.video, applyEnrich(t.video, side.placed.length, has ? eOuts : null, eSchema));
  }
  for (const vp of st.vps) if (vp.cp.verdict === 'yes') applyEnrichToPair(vp, st.enrich.get(vp.A.s.video)!, st.enrich.get(vp.B.s.video)!);
  if (upTo === 'lookup') return st;
  const lSchema = promptOfStep('lookup').schema;
  const lookupId = stepRunIdV4(chain.base, 'lookup', arm);
  const lNone = st.vps.every((vp) => lookupRequests(vp, lSchema).length === 0);
  const lOuts = lNone ? NONE : await readOutcomes(ctx.db, (await completedRun(ctx, lookupId, 'lookup', chain)).id);
  for (const vp of st.vps) { applyLookup(vp, lOuts, lSchema); reconcile(vp); }
  if (upTo === 'code' || chain.role === 'recall_check') return st;
  const cSchema = promptOfStep('code').schema;
  const codeOuts = await stepOutcomes(ctx, chain, st, 'code', arm);
  for (const vp of st.vps) applyCode(vp, codeOuts, cSchema, { missing: arm === 'e' ? 'undecided' : 'throw' });
  if (upTo === 'contra') return st;
  const xSchema = promptOfStep('contra').schema;
  const contraOuts = await stepOutcomes(ctx, chain, st, 'contra', arm);
  for (const vp of st.vps) applyContra(vp, contraOuts, xSchema, { missing: arm === 'e' ? 'undecided' : 'throw' });
  return st;
}

/**
 * The answers of the code or contra step: its own run (none when it had nothing to send), the in-session run in place of the API run when
 * there is one (resolveStepRunV4); arm E: the primary's for identical requests.
 */
async function stepOutcomes(ctx: EngineCtx, chain: V4Chain, st: V4State, step: 'code' | 'contra', arm: Arm): Promise<ReadonlyMap<string, Outcome>> {
  const runIdOf = async () => (await resolveStepRunV4(ctx, chain, step))?.id ?? stepRunIdV4(chain.base, step);
  if (arm === 'primary') {
    if (requestsForV4(step, st).length === 0) return NONE;
    return readOutcomes(ctx.db, (await completedRun(ctx, await runIdOf(), step, chain)).id);
  }
  const primary = await chainStateV4(ctx, chain, step, 'primary');
  const prim = requestsForV4(step, primary);
  if (prim.length === 0) return NONE;
  const outs = await readOutcomes(ctx.db, (await completedRun(ctx, await runIdOf(), step, chain)).id);
  const byUser = new Map(prim.map((w) => [sha256Hex(w.req.user), outs.get(w.req.key)]));
  const mine = new Map<string, Outcome>();
  for (const w of requestsForV4(step, st)) { const o = byUser.get(sha256Hex(w.req.user)); if (o) mine.set(w.req.key, o); }
  return mine;
}

export function stepParamsV4(chain: V4Chain, step: V4Step, arm: Arm, prompt: StagePrompt, work: ReadonlyArray<StepWork>): Record<string, unknown> {
  const s = S4V4.steps[step];
  const maxTokens = maxTokensOf(chain, step);
  return stageParams({
    stage: 'S4', mode: chain.mode, prompt, maxTokens, effort: effortOf(step, arm), snapshotRunId: chain.snapshot_run_id, s1RunId: chain.s1_run_id, plan: chain.plan,
    extra: {
      model_env: chain.model_env[step],
      output_model: { id: 's4v4-flat-v1', expected_output_tokens: s.expectedOutput, fixed_max_tokens: maxTokens },
      span_rule: chain.span_rule, order_seed: chain.order_seed, upstream_run_id: chain.upstream_run_id, upstream_plan_sha256: chain.upstream_plan_sha256,
      ...(chain.pilot_sample_sha256 ? { pilot_sample_sha256: chain.pilot_sample_sha256 } : {}),
      v4: { step, ...(arm === 'e' ? { arm: 'e' } : {}), chain, requests: work.length, keys_sha256: keysSha(work) },
    },
  });
}

const effortOf = (step: V4Step, arm: Arm) => (arm === 'e' ? S4V4.armE.effort : S4V4.steps[step].effort);
/** max_tokens of a step's first attempt: the recall check's look-up (a stronger model) has its own. */
const maxTokensOf = (chain: Pick<V4Chain, 'role'>, step: V4Step) => (chain.role === 'recall_check' && step === 'lookup' ? S4V4.recallLookupMaxTokens : S4V4.steps[step].maxTokens);

export function stepModelV4(chain: V4Chain, step: V4Step, env: Env): string {
  const name = chain.model_env[step];
  if (!name || !chain.steps.includes(step)) throw new Error(`step ${step} is not part of chain ${chain.base}`);
  return requireEnv(name, env);
}

export function makeV4StepStage(i: { db: Db; runId: string; step: V4Step; arm: Arm; chain: V4Chain; model: string; prompt: StagePrompt; work: StepWork[] }): StageDef {
  const s = S4V4.steps[i.step];
  return makeReceiptStage({
    db: i.db, runId: i.runId, step: i.arm === 'e' ? 'lookupe' : i.step, model: i.model, prompt: i.prompt, snapshotRunId: i.chain.snapshot_run_id, role: i.chain.role, work: i.work,
    settings: { passTag: i.arm === 'e' ? S4V4.armE.passTag : s.passTag, maxTokens: maxTokensOf(i.chain, i.step), expectedOutput: s.expectedOutput, effort: effortOf(i.step, i.arm) },
  });
}

export class V4NoRequests extends Error {
  constructor(public readonly step: V4Step, public readonly base: string) {
    super(`step ${step} of ${base} has no requests (nothing to send); no run is recorded for it: go on with the next step`);
    this.name = 'V4NoRequests';
  }
}

export interface V4Planned { def: StageDef; scope: 'pilot' | 'full' | null; snapshotRunId: string; params: Record<string, unknown>; notes: string[] }

export interface PlanV4Options {
  step: V4Step;
  mode: StudyMode;
  base: string;
  /** the completed align-v3 map run whose same-event verdicts the chain uses (the chain's first step only) */
  sameEventRun?: string;
  /** recall check only: the completed primary align-v4 composed run */
  upstream?: string;
  recall: boolean;
  arm?: Arm;
  pilotShaFile?: string;
  sampleSize?: number;
  env: Env;
}

/** The chain a primary enrich run, or a recall-check look-up run, starts. */
async function newChainV4(ctx: EngineCtx, o: PlanV4Options): Promise<{ chain: V4Chain; notes: string[] }> {
  if (!o.sameEventRun) throw new Error(`the chain's first step needs --same-event-run <the completed align-v3 map run>`);
  const se = await sameEventChain(ctx, o.sameEventRun);
  const mc = se.chain;
  if (mc.mode !== o.mode) throw new Error(`same-event run ${se.run.id} is mode ${mc.mode}, not ${o.mode}`);
  const common = {
    base: o.base, mode: mc.mode, order_seed: mc.order_seed, span_rule: mc.span_rule, snapshot_run_id: mc.snapshot_run_id, s1_run_id: mc.s1_run_id, plan: mc.plan,
    same_event_run: se.run.id, same_event_chain_sha256: sha256Hex(canonicalJson(mc)),
  };
  if (!o.recall) {
    if (o.upstream !== undefined) throw new Error('--upstream-run goes with --recall-check only: the primary chain takes its S3 run from the same-event run');
    if (mc.role !== 'primary') throw new Error(`same-event run ${se.run.id} is a recall check; the primary chain needs a primary map run`);
    return {
      chain: {
        ...common, role: 'primary', upstream_run_id: mc.upstream_run_id, upstream_plan_sha256: mc.upstream_plan_sha256, ...(mc.pilot_sample_sha256 ? { pilot_sample_sha256: mc.pilot_sample_sha256 } : {}),
        steps: [...V4_STEPS], model_env: Object.fromEntries(V4_STEPS.map((s) => [s, S4V4.steps[s].modelEnv])), enrich_run: stepRunIdV4(o.base, 'enrich'),
      },
      notes: [`same-event verdicts from ${se.run.id} (${mc.plan.pairs.length} pairs; S3 run ${mc.upstream_run_id})`],
    };
  }
  if (o.mode !== 'pilot') throw new RecallCheckError('the recall check is a pilot step (PROTOCOL 8a): use --pilot');
  if (!o.upstream) throw new RecallCheckError('the recall check needs --upstream-run <the completed primary align-v4 composed run>');
  const primary = await fetchRun(ctx.db, o.upstream);
  if (!primary || primary.status !== 'completed') throw new RecallCheckError(`primary run ${o.upstream} is not a completed run`);
  const pc = primary.params.v4?.chain as V4Chain | undefined;
  if (!pc || primary.params.v4?.step !== 'compose' || pc.role !== 'primary' || primary.params.v4?.arm === 'e') throw new RecallCheckError(`run ${primary.id} is not a primary align-v4 composed run`);
  if (!o.pilotShaFile) throw new RecallCheckError('the recall check needs the committed pilot-sample.sha256 record (pilotShaFile)');
  assertUpstreamPilotSha(primary.params.pilot_sample_sha256, readPilotShaRecord(o.pilotShaFile), primary.id);
  if (mc.role !== 'recall_check') throw new RecallCheckError(`same-event run ${se.run.id} is not a recall-check map run`);
  const { plan, sampled } = recallPlan(pc.plan, RECALL_SEED, o.sampleSize ?? RECALL_PAIRS);
  if (canonicalJson(plan) !== canonicalJson(mc.plan)) throw new RecallCheckError(`same-event run ${se.run.id} covers other pairs than the recall sample of ${primary.id} (seed ${RECALL_SEED}, ${RECALL_PAIRS} pairs)`);
  const lookupRun = await fetchRun(ctx.db, stepRunIdV4(pc.base, 'lookup'));
  if (!lookupRun?.model) throw new RecallCheckError(`the primary look-up run ${stepRunIdV4(pc.base, 'lookup')} has no model recorded`);
  const other = recallModelEnv(lookupRun.model, o.env);
  return {
    chain: {
      ...common, role: 'recall_check', upstream_run_id: primary.id, upstream_plan_sha256: primary.params.plan_sha256, ...(pc.pilot_sample_sha256 ? { pilot_sample_sha256: pc.pilot_sample_sha256 } : {}),
      steps: [...V4_RECALL_STEPS], model_env: { lookup: other.envName }, enrich_run: pc.enrich_run,
      recall: { primary_run_id: primary.id, primary_base: pc.base, primary_model: lookupRun.model, seed: RECALL_SEED, sample_size: sampled.length, pool_pairs: pc.plan.pairs.length, pair_ids: sampled.map((p) => p.pair_id) },
    },
    notes: [`recall check of ${primary.id} with ${other.envName}: look-up only, ${sampled.length} of ${pc.plan.pairs.length} pairs (seed ${RECALL_SEED}); same-event verdicts from ${se.run.id}; the primary's enrich answers (${pc.enrich_run})`],
  };
}

/** The chain of a base: from its first step run ('<base>-enrich'; recall check '<base>-lookup'). */
export async function chainOfV4(ctx: EngineCtx, base: string, recall: boolean): Promise<V4Chain> {
  const id = stepRunIdV4(base, recall ? 'lookup' : 'enrich');
  const run = await fetchRun(ctx.db, id);
  if (!run) throw new Error(`no ${recall ? 'look-up' : 'enrich'} run ${id}; plan --step ${recall ? 'lookup --recall-check' : 'enrich'} first`);
  const chain = run.params.v4?.chain as V4Chain | undefined;
  if (!chain) throw new Error(`run ${run.id} is not an align-v4 step run`);
  return chain;
}

export async function planV4Step(ctx: EngineCtx, o: PlanV4Options): Promise<V4Planned> {
  assertBaseV4(o.base);
  const arm = o.arm ?? 'primary';
  if (arm === 'e' && (o.step !== 'lookup' || o.recall)) throw new Error('--arm e goes with the primary chain\'s --step lookup (and compose) only');
  const first = o.recall ? 'lookup' : 'enrich';
  let chain: V4Chain, notes: string[] = [];
  const existing = await fetchRun(ctx.db, stepRunIdV4(o.base, first));
  if (o.step === first && !existing) ({ chain, notes } = await newChainV4(ctx, o));
  else {
    chain = await chainOfV4(ctx, o.base, o.recall);
    if (o.step === first && o.sameEventRun !== undefined) {
      const again = await newChainV4(ctx, o);
      if (canonicalJson(again.chain) !== canonicalJson(chain)) throw new Error(`run ${stepRunIdV4(o.base, first)} is recorded with another chain; refusing`);
    } else if (o.step !== first && (o.sameEventRun !== undefined || o.upstream !== undefined)) throw new Error('--same-event-run and --upstream-run go with the chain\'s first step only: later steps follow their chain');
  }
  if ((chain.role === 'recall_check') !== o.recall) throw new Error(`chain ${o.base} is ${chain.role === 'recall_check' ? 'a recall check: add --recall-check' : 'not a recall check'}`);
  if (chain.mode !== o.mode) throw new Error(`chain ${o.base} is mode ${chain.mode}, not ${o.mode}`);
  if (!chain.steps.includes(o.step)) throw new Error(`chain ${o.base} has no ${o.step} step (it runs ${chain.steps.join(', ')})`);
  await assertNotInSession(ctx, o.base, o.step, arm);
  const model = stepModelV4(chain, o.step, o.env);
  if (chain.recall && model === chain.recall.primary_model) throw new RecallCheckError('the recall model is the model the primary look-up used; the recall check needs a different one');
  const prompt = promptOfStep(o.step);
  const st = await chainStateV4(ctx, chain, o.step);
  const work = requestsForV4(o.step, st);
  if (work.length === 0) throw new V4NoRequests(o.step, o.base);
  const runId = stepRunIdV4(o.base, o.step, arm);
  const def = makeV4StepStage({ db: ctx.db, runId, step: o.step, arm, chain, model, prompt, work });
  const pairs = new Set(work.map((w) => w.pair.idx)).size;
  return {
    def, scope: chain.mode === 'pilot' ? 'pilot' : chain.mode === 'full' ? 'full' : null, snapshotRunId: chain.snapshot_run_id,
    params: stepParamsV4(chain, o.step, arm, prompt, work),
    notes: [...notes, `align-v4 ${o.step}${arm === 'e' ? ' (arm E)' : ''} (${prompt.name}-${prompt.version}, ${chain.model_env[o.step]}, effort ${effortOf(o.step, arm)}): ${work.length} requests${o.step === 'enrich' ? ` for ${st.tellings.length} tellings` : ''} over ${pairs} of ${st.vps.length} pairs; max_tokens ${maxTokensOf(chain, o.step).toLocaleString('en-US')} each`],
  };
}

/** The Batch API path of a step refuses once the step is answered in session (its in-session run is recorded). */
async function assertNotInSession(ctx: EngineCtx, base: string, step: V4Step, arm: Arm): Promise<void> {
  if (arm !== 'primary' || !V4_IN_SESSION_STEPS.includes(step)) return;
  const id = inSessionRunIdV4(base, step);
  if (await fetchRun(ctx.db, id)) throw new Error(`step ${step} of chain ${base} is answered in session (run ${id}); its Batch API run is not estimated, submitted or collected (PROTOCOL §13 2026-12-11)`);
}

/** A recorded step run, rebuilt for --submit / --resume. Refuses when the chain before it no longer gives the recorded requests. */
export async function v4StepFromRun(ctx: EngineCtx, run: RunRow): Promise<StageDef> {
  assertPlanIntact(run);
  const v4 = run.params.v4 as { step?: V4Step | 'compose'; arm?: 'e'; chain?: V4Chain; keys_sha256?: string } | undefined;
  if (!v4?.step || v4.step === 'compose' || !v4.chain) throw new Error(`run ${run.id} is not an align-v4 step run`);
  const step = v4.step;
  if (isInSessionRun(run)) throw new Error(`run ${run.id} was answered in session: it has no batches and is never submitted or collected (s4/v4-insession.ts)`);
  await assertNotInSession(ctx, v4.chain.base, step, v4.arm === 'e' ? 'e' : 'primary');
  const prompt = promptOfRun(run, S4V4.steps[step].promptName);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  const st = await chainStateV4(ctx, v4.chain, step);
  const work = requestsForV4(step, st);
  if (keysSha(work) !== v4.keys_sha256) throw new Error(`run ${run.id}: the runs before it no longer give the recorded requests; refusing`);
  return makeV4StepStage({ db: ctx.db, runId: run.id, step, arm: v4.arm === 'e' ? 'e' : 'primary', chain: v4.chain, model: run.model, prompt, work });
}

// ---- supplementary details -----------------------------------------------------------------------------------------------------

const SUPP_COLS = 'id, run_id, video_id, seq, attempt, row_kind, segment_id, segment_type, origin, detail_text, quote, quote_verified, quote_norm_offset, model, prompt_hash, raw_response_id, valid';
const suppCheck = (r: Record<string, unknown>) => canonicalJson(['run_id', 'video_id', 'seq', 'attempt', 'row_kind', 'segment_id', 'segment_type', 'origin', 'detail_text', 'quote', 'quote_verified', 'quote_norm_offset', 'model', 'prompt_hash', 'raw_response_id', 'valid'].map((k) => (k === 'segment_id' || k === 'raw_response_id' ? (r[k] === null || r[k] === undefined ? null : Number(r[k])) : r[k] ?? null)));

/** The rt_details rows of the supplementary details a composed run names (rows of the look-up run that found them), by video:seq. */
export function suppWant(st: V4State, lookupRunId: string): Array<{ supp: SuppDetail; row: Record<string, unknown> }> {
  return st.vps.flatMap(usedSupp).map((supp) => ({ supp, row: suppDetailRow(supp, { runId: lookupRunId, snapshotRunId: st.chain.snapshot_run_id }) }));
}

/**
 * The supplementary detail rows a compose needs, against those its look-up run holds (looked up by video and seq; rows of other compose
 * versions are legitimate and left alone). A row already there must be exactly the one this compose needs, or it refuses before
 * anything is written. `insert` false: read only (the missing ones are only counted); true: the missing ones are inserted and every id
 * is returned.
 */
export async function materializeSupp(ctx: EngineCtx, lookupRunId: string, want: ReadonlyArray<{ supp: SuppDetail; row: Record<string, unknown> }>, o: { insert: boolean }): Promise<{ ids: Map<string, number>; written: number; present: number; missing: number }> {
  const ids = new Map<string, number>();
  if (want.length === 0) return { ids, written: 0, present: 0, missing: 0 };
  const have = await selectAllKeyset<Record<string, unknown> & { id: number }>(ctx.db, 'rt_details', SUPP_COLS, 'id', (q) => q.eq('run_id', lookupRunId));
  const byKey = new Map(have.map((r) => [`${r.video_id}:${r.seq}`, r]));
  const missing: Array<Record<string, unknown>> = [];
  for (const w of want) {
    const h = byKey.get(suppKey(w.supp));
    if (!h) { missing.push(w.row); continue; }
    if (suppCheck(h) !== suppCheck(w.row)) throw new EngineError(`rt_details ${h.id} (supplementary detail ${suppKey(w.supp)} of ${lookupRunId}) is not the row this compose needs there; nothing was written; stop and tell a human (rows are append-only)`);
    ids.set(suppKey(w.supp), Number(h.id));
  }
  if (!o.insert) return { ids, written: 0, present: want.length - missing.length, missing: missing.length };
  for (const part of chunk(missing, 200)) await rtInsert(ctx.db, 'rt_details', part, { validateRefs: false });
  if (missing.length) {
    const now = await selectAllKeyset<Record<string, unknown> & { id: number }>(ctx.db, 'rt_details', 'id, video_id, seq', 'id', (q) => q.eq('run_id', lookupRunId));
    const idOf = new Map(now.map((r) => [`${r.video_id}:${r.seq}`, Number(r.id)]));
    for (const w of want) { const id = idOf.get(suppKey(w.supp)); if (id === undefined) throw new Error(`supplementary detail ${suppKey(w.supp)} was not written`); ids.set(suppKey(w.supp), id); }
  }
  return { ids, written: missing.length, present: want.length - missing.length, missing: 0 };
}

// ---- the composed run ----------------------------------------------------------------------------------------------------------

export interface ComposePlanV4 {
  runId: string;
  composeVersion: string;
  arm: Arm;
  chain: V4Chain;
  model: string;
  params: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
  fingerprint: string;
  st: V4State;
  composed: ComposedRow[];
  review: StoredReviewItem[];
  /** the supplementary detail rows the rows name (written at --resume; the rows and review items carry their placeholder ids until then) */
  suppRows: Array<{ supp: SuppDetail; row: Record<string, unknown> }>;
  supp: { written: number; present: number; total: number };
}

/**
 * The composed run as code computes it from the completed step runs, with every supplementary detail as its placeholder id: the rows, the
 * review items and the fingerprint never depend on rt_details ids (the fingerprint covers each supplementary detail's video, seq and row
 * content). Writes nothing; the supplementary rows already there are checked (read only).
 */
export async function planComposeV4(ctx: EngineCtx, o: { mode: StudyMode; base: string; env: Env; composeVersion?: string; arm?: Arm }): Promise<ComposePlanV4> {
  assertBaseV4(o.base);
  const arm = o.arm ?? 'primary';
  const runId = composedRunIdV4(o.base, o.composeVersion, arm);
  const version = runId.slice(o.base.length + 1);
  const chain = await chainOfV4(ctx, o.base, false);
  if (chain.mode !== o.mode) throw new Error(`chain ${o.base} is mode ${chain.mode}, not ${o.mode}`);
  const model = stepModelV4(chain, 'lookup', o.env);
  const st = await chainStateV4(ctx, chain, 'compose', arm);
  const lookupRunId = stepRunIdV4(o.base, 'lookup', arm);
  const suppRows = suppWant(st, lookupRunId);
  const m = await materializeSupp(ctx, lookupRunId, suppRows, { insert: false });
  const ph = new Map(suppRows.map((w) => [suppKey(w.supp), w.supp.placeholderId]));
  const composed: ComposedRow[] = [];
  const rows: Array<Record<string, unknown>> = [];
  for (const vp of st.vps) for (const r of composeRowsV4(vp, ph)) { composed.push(r); rows.push(dbRow(chain, runId, vp, r)); }
  const review = st.vps.flatMap((vp) => (vp.cp.verdict === 'yes' ? reviewItemsStoredV4(vp, ph) : []));
  const repeats = st.vps.flatMap((vp) => repeatLinks(vp).map(([r, h]) => [vp.cp.data.pair.pair_id, r, h] as [string, number, number]));
  const supplementary = suppRows.map((w) => ({ video_id: w.supp.video, seq: w.supp.seq, placeholder_id: w.supp.placeholderId, row_sha256: sha256Hex(suppCheck(w.row)) }));
  const stepRuns: Record<string, string | null> = { same_event: chain.same_event_run, enrich: chain.enrich_run };
  stepRuns.lookup = (await fetchRun(ctx.db, lookupRunId)) ? lookupRunId : null;
  // code and contra: the in-session run in place of the API run when there is one (PROTOCOL §13 2026-12-11), recorded with its model
  const answeredInSession: Record<string, { run: string; model: string | null }> = {};
  for (const s of ['code', 'contra'] as const) {
    const r = await resolveStepRunV4(ctx, chain, s);
    stepRuns[s] = r?.id ?? null;
    if (r?.inSession) answeredInSession[s] = { run: r.id, model: r.run.model };
  }
  const prompt = promptOfStep('lookup');
  const params = stageParams({
    stage: 'S4', mode: chain.mode, prompt, maxTokens: S4V4.steps.lookup.maxTokens, effort: effortOf('lookup', arm), snapshotRunId: chain.snapshot_run_id, s1RunId: chain.s1_run_id, plan: chain.plan,
    extra: {
      model_env: chain.model_env.lookup, span_rule: chain.span_rule, order_seed: chain.order_seed, upstream_run_id: chain.upstream_run_id, upstream_plan_sha256: chain.upstream_plan_sha256,
      ...(chain.pilot_sample_sha256 ? { pilot_sample_sha256: chain.pilot_sample_sha256 } : {}),
      v4: {
        step: 'compose', compose_version: version, ...(arm === 'e' ? { arm: 'e' } : {}), chain, step_runs: stepRuns, rows: rows.length, review, flags: flagsOfV4(st.vps), repeats, supplementary,
        ...(Object.keys(answeredInSession).length ? { answered_in_session: answeredInSession } : {}),
      },
    },
  });
  return {
    runId, composeVersion: version, arm, chain, model, params, rows, fingerprint: sha256Hex(canonicalJson({ rows, review, repeats, supplementary })), st, composed, review, suppRows,
    supp: { written: 0, present: m.present, total: suppRows.length },
  };
}

function dbRow(chain: V4Chain, runId: string, vp: V4Pair, r: ComposedRow): Record<string, unknown> {
  const { prov, ...rest } = r;
  const p = vp.cp.data.pair;
  return {
    run_id: runId, snapshot_run_id: chain.snapshot_run_id, check_role: chain.role, pair_id: p.pair_id, person_code: p.person_code, pair_kind: p.kind,
    video_id_a: p.a, video_id_b: p.b, attempt: 1, model: prov.model, model_version: prov.modelVersion, prompt_hash: prov.promptHash, raw_response_id: prov.rawId,
    ...rest,
  };
}

/** Records the composed run (status 'estimated', $0): its only write (the supplementary details are written at --resume). The same rows again write nothing; other rows under the id are refused. */
export async function recordComposeV4(ctx: EngineCtx, c: ComposePlanV4, o: { script: string; gitSha: string | null }): Promise<'inserted' | 'same'> {
  const prev = await fetchRun(ctx.db, c.runId);
  if (prev) {
    if (prev.estimate?.fingerprint === c.fingerprint) return 'same';
    throw new EngineError(`run ${c.runId} is already recorded with other rows (status "${prev.status}"); compose again under a new compose version, which pays for no step again`);
  }
  await rtInsert(ctx.db, 'rt_runs', {
    id: c.runId, stage: 'S4', scope: c.chain.mode === 'pilot' ? 'pilot' : c.chain.mode === 'full' ? 'full' : null, snapshot_run_id: c.chain.snapshot_run_id, status: 'estimated',
    model: c.model, effort: effortOf('lookup', c.arm), params: c.params,
    estimate: { fingerprint: c.fingerprint, composed: true, rows: c.rows.length, requests: 0, expected_usd: 0, total_worst_usd: 0, api_calls: 0, token_method: 'none: rows are composed by code from the completed step runs' },
    estimated_cost_usd: 0, budget_usd: 0, script: o.script, git_sha: o.gitSha,
  }, { validateRefs: false });
  return 'inserted';
}

export async function composeReportV4(ctx: EngineCtx, c: ComposePlanV4): Promise<string[]> {
  const pairs = c.chain.plan.pairs;
  const rows: FlowRow[] = [];
  for (const ids of chunk(pairs.map((p) => p.pair_id), 50)) {
    rows.push(...await selectAllKeyset<FlowRow & Record<string, unknown>>(ctx.db, 'rt_alignments', 'id, pair_id, person_code, attempt, valid, error, detail_id_a, detail_id_b', 'id', (q) => q.eq('run_id', c.runId).eq('check_role', c.chain.role).in('pair_id', ids as string[])));
  }
  // composed rows are all attempt 1: the billed attempts of each pair's verdict are those of its request in the same-event (map) run
  const billed = new Map<string, number>();
  const raw = await selectAllKeyset<{ id: number; custom_id: string; result_type: string } & Record<string, unknown>>(ctx.db, 'rt_raw_responses', 'id, custom_id, result_type', 'id', (q) => q.eq('run_id', c.chain.same_event_run));
  for (const r of raw) {
    if (r.result_type !== 'succeeded') continue;
    const p = pairs[Number(parseCustomId(r.custom_id, c.chain.same_event_run).key.slice(1))];
    if (p) billed.set(p.pair_id, (billed.get(p.pair_id) ?? 0) + 1);
  }
  const L = sameEventFlowLines(sameEventFlow(pairs, rows, billed));
  L.push(...v4FlowLines(c.st.vps, [...c.st.enrich.values()], c.composed, { withContra: true, armE: c.arm === 'e' }));
  const f = flagsOfV4(c.st.vps);
  L.push(`  flagged pairs (ids in params.v4.flags of ${c.runId}): enrich failed ${f.enrich_failed.length}, look-up failed ${f.lookup_failed.length}, passage ambiguous ${f.passage_ambiguous.length}, outside the parts ${f.passage_outside_parts.length}, on an unusable detail ${f.passage_unusable.length}, code failed ${f.code_failed.length}, not_reached over ${Math.round(S4V4.notReachedFlagShare * 100)}% ${f.not_reached_high.length}, contexts not located ${f.context_unlocated.length}${c.arm === 'e' ? `, arm E undecided ${f.arm_e_undecided.length}` : ''}`);
  L.push(`  supplementary detail rows (rt_details of ${stepRunIdV4(c.chain.base, 'lookup', c.arm)}): ${c.supp.total} (written now ${c.supp.written}, already there ${c.supp.present})`);
  L.push(...inSessionLinesV4(c.params));
  return L;
}

/** The composed run's steps that were answered in session (params.v4.answered_in_session), as report lines; none for an all-API chain. */
export function inSessionLinesV4(params: Record<string, any>): string[] {
  const a = (params?.v4?.answered_in_session ?? {}) as Record<string, { run: string; model: string | null }>;
  const steps = Object.entries(a);
  if (!steps.length) return [];
  return [`  steps answered in session (Claude Code subagents, not the Batch API; PROTOCOL §13 2026-12-11): ${steps.map(([s, x]) => `${s} ${x.run} (model ${x.model ?? 'not recorded'})`).join('; ')}`];
}

const COMPOSE_CHECK_COLS = 'id, pair_id, detail_id_a, detail_id_b, change_code, similar_subtype, story_part, valid, error, raw_response_id';
const checkOf = (r: Record<string, unknown>) => canonicalJson(['pair_id', 'detail_id_a', 'detail_id_b', 'change_code', 'similar_subtype', 'story_part', 'valid', 'error', 'raw_response_id'].map((k) => r[k] ?? null));

/** A composed row with its supplementary placeholder ids replaced by the written rt_details ids. */
function resolveRow(r: Record<string, unknown>, byPh: ReadonlyMap<number, number>): Record<string, unknown> {
  const id = (v: unknown) => { const n = v === null || v === undefined ? null : Number(v); if (n === null || n >= 0) return v ?? null; const real = byPh.get(n); if (real === undefined) throw new Error(`placeholder ${n} has no supplementary detail row`); return real; };
  return { ...r, detail_id_a: id(r.detail_id_a), detail_id_b: id(r.detail_id_b) };
}

/**
 * --resume of the composed run: writes the supplementary detail rows it needs (rt_details of its look-up run; only the missing ones, each
 * row already there checked for an exact match), then its rows as align-v3's writeCompose (chunks of S4V4.composeChunkRows, checked row for
 * row after an interruption), the placeholders replaced by the rt_details ids. Every refusal comes before the first insert.
 */
export async function writeComposeV4(ctx: EngineCtx, c: ComposePlanV4, o: { chunkRows?: number } = {}): Promise<{ status: string; rowsWritten: number; notes: string[] }> {
  const run = await fetchRun(ctx.db, c.runId);
  if (!run) throw new EngineError(`no rt_runs row ${c.runId}; run --step compose --estimate first`);
  if (run.status === 'completed') return { status: 'completed', rowsWritten: 0, notes: ['already completed; nothing written'] };
  if (run.status !== 'estimated' && run.status !== 'collecting') throw new EngineError(`run ${c.runId} has status "${run.status}"`);
  if (run.estimate?.fingerprint !== c.fingerprint) throw new EngineError(`run ${c.runId}: the step runs no longer give the rows recorded at --estimate; refusing`);
  const size = o.chunkRows ?? S4V4.composeChunkRows;
  const have = await selectAllKeyset<Record<string, unknown> & { id: number }>(ctx.db, 'rt_alignments', COMPOSE_CHECK_COLS, 'id', (q) => q.eq('run_id', c.runId));
  if (have.length > c.rows.length || (have.length % size !== 0 && have.length !== c.rows.length)) {
    throw new EngineError(`run ${c.runId} already holds ${have.length} rows, which is not a whole number of ${size}-row chunks of the ${c.rows.length} it should; stop and tell a human (rows are append-only)`);
  }
  const lookupRunId = stepRunIdV4(c.chain.base, 'lookup', c.arm);
  // read-only first: a supplementary row that is not exactly this compose's refuses here, before anything is written
  const pre = await materializeSupp(ctx, lookupRunId, c.suppRows, { insert: false });
  if (have.length && pre.missing) throw new EngineError(`run ${c.runId} already holds ${have.length} rows but ${pre.missing} of its supplementary detail rows are missing; stop and tell a human (rows are append-only)`);
  if (have.length) {
    const byPh = new Map(c.suppRows.map((w) => [w.supp.placeholderId, pre.ids.get(suppKey(w.supp))!]));
    have.forEach((r, i) => { if (checkOf(r) !== checkOf(resolveRow(c.rows[i], byPh))) throw new EngineError(`run ${c.runId}: stored row ${i + 1} (id ${r.id}) is not the row this compose writes there; stop and tell a human (rows are append-only)`); });
  }
  if (run.status === 'estimated') await rtUpdateRun(ctx.db, c.runId, { status: 'collecting' }, { ifStatus: 'estimated' });
  const m = await materializeSupp(ctx, lookupRunId, c.suppRows, { insert: true });
  c.supp.written = m.written; c.supp.present = m.present;
  const byPh = new Map(c.suppRows.map((w) => [w.supp.placeholderId, m.ids.get(suppKey(w.supp))!]));
  let written = 0;
  for (let i = have.length; i < c.rows.length; i += size) {
    const part = c.rows.slice(i, i + size).map((r) => resolveRow(r, byPh));
    await rtInsert(ctx.db, 'rt_alignments', part, { validateRefs: false, chunkSize: size });
    written += part.length;
  }
  const notes = await composeReportV4(ctx, c);
  if (have.length) notes.unshift(`resumed: ${have.length} rows were already written (checked row for row); wrote the remaining ${written}`);
  await rtUpdateRun(ctx.db, c.runId, { status: 'completed', finished_at: ctx.now().toISOString(), actual_cost_usd: 0, actual_usage: { composed_rows: c.rows.length, api_calls: 0, cost_usd: 0 } });
  return { status: 'completed', rowsWritten: written, notes };
}

// ---- the recall comparison -----------------------------------------------------------------------------------------------------

/**
 * The recall check compared with its primary on the RAW head answers (per head and direction), before reconcile and contra. Read-only:
 * both chains are rebuilt from their completed runs. `recallBase`: the recall chain's base.
 */
export async function readV4RecallComparison(ctx: EngineCtx, recallBase: string): Promise<{ chain: V4Chain; comparison: LookupComparison; sameEventDiffs: Array<{ pair_id: string; primary: string; recall: string }>; lines: string[] }> {
  const chain = await chainOfV4(ctx, recallBase, true);
  if (!chain.recall) throw new Error(`chain ${recallBase} is not a recall check`);
  const recall = await chainStateV4(ctx, chain, 'code');
  const primaryChain = await chainOfV4(ctx, chain.recall.primary_base, false);
  const primary = await chainStateV4(ctx, primaryChain, 'code');
  const keep = new Set(chain.recall.pair_ids);
  const comparison = compareLookup(rawHeadAnswers(primary.vps.filter((vp) => keep.has(vp.cp.data.pair.pair_id))), rawHeadAnswers(recall.vps));
  const verdict = (vps: V4Pair[]) => new Map(vps.map((vp) => [vp.cp.data.pair.pair_id, vp.cp.verdict]));
  const pv = verdict(primary.vps), rv = verdict(recall.vps);
  const sameEventDiffs = chain.recall.pair_ids.filter((id) => pv.get(id) !== rv.get(id)).map((id) => ({ pair_id: id, primary: String(pv.get(id)), recall: String(rv.get(id)) }));
  return { chain, comparison, sameEventDiffs, lines: [...lookupComparisonLines(comparison), `  same-event verdicts that differ (their heads are compared only where both said yes): ${sameEventDiffs.length} of ${chain.recall.pair_ids.length} pairs`] };
}

/** The pair id and effort a step run was planned with (for the command line's checks). */
export const v4StepOfRun = (run: RunRow): { step: V4Step | 'compose' | undefined; arm: Arm; chain: V4Chain | undefined } => ({
  step: run.params.v4?.step, arm: run.params.v4?.arm === 'e' ? 'e' : 'primary', chain: run.params.v4?.chain,
});
