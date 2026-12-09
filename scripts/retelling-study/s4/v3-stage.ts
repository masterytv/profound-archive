/**
 * S4 align-v3: the step runs and the composed run (s4/v3-logic.ts for the rules; lib/config.ts S4V3; S4-FIX-DESIGN.md).
 *
 * Each step is its OWN rt_runs row (stage 'S4'), with one prompt and one model, planned from the finished runs before it:
 *
 *   <base>-map, <base>-parts, <base>-contra1, <base>-propose, <base>-code, <base>-contra2      (recall check: no contra runs)
 *
 * A step run's requests are fixed when it is planned: its keys are derived from the completed runs before it, recorded with their hash,
 * and checked again when the run is rebuilt for --submit / --resume. A step run writes ONE receipt row per stored response into
 * rt_alignments (valid = false; story_part 'v3:<key>'; error 'v3_ok', 'v3_bad:<reason>' for an answer that parsed badly, the engine's failure,
 * or a "not retried" marker). The answers themselves stay in rt_raw_responses: the chain re-parses them, with the same code, when it plans the
 * next step and when it composes. Readers never read a step run.
 *
 * The composed run <base> is code-only (no request, $0): --estimate records it with the fingerprint of the rows it will write, --resume
 * writes them (every row at attempt 1, one INSERT) and completes it. It is an ordinary S4 run for s6, s7, the flow and the recall comparison.
 * Each row records where its decision came from (raw_response_id, prompt_hash, model, model_version of that step); story_part is the part
 * label only. No migration: rt_alignments takes every row as it is (checked against supabase/migrations/20261207_001_retelling_study.sql).
 */
import { RECALL_ORDER_SEED, RECALL_PAIRS, RECALL_SEED, RETRY_ALLOWANCE_EXHAUSTED, RETRY_REFUSED_BY_CAP, S4V3, STAGE_SETTINGS, SPAN_RULE_TILED, type S4V3Step, type SpanRule, type StudyMode } from '../lib/config';
import { makeRequest, customIdFor, fetchRun, EngineError, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { canonicalJson, sha256Hex } from '../lib/hash';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtInsert, rtUpdateRun, selectAllKeyset, type Db } from '../lib/supabase';
import { assertPlanIntact, assertRunId, chunk, promptOfRun, rowCountsByRaw, snapshotMap, stageParams } from '../lib/stage-common';
import { requireEnv, type Env } from '../lib/env';
import { readS2SegmentsFor, requireUpstream } from '../s3/stage';
import { sameEventFlow, sameEventFlowLines, type FlowRow } from './flow';
import { parseCustomId } from '../../book-tally/lib/batch';
import { assignmentSwapped, experiencerText, mergeSpans, type CheckRole } from './logic';
import { readRecallComparison, recallModelEnv, recallParams, recallPlan, recallReportLines, RecallCheckError } from './recall';
import { alignableOf, experiencerSpans, planS4, readS3DetailsFor, type PlannedPair, type S4Plan } from './stage';
import {
  PRIMARY_STEPS, RECALL_STEPS, applyCode, applyContra, applyMap, applyParts, applyPropose, buildSide, codeRequests, composeRows, contraRequests, mapRequests, newChainPair,
  partsRequests, proposeRequests, reviewItemsStored, v3FlowLines, type ChainPair, type ComposedRow, type Outcome, type StepName, type StepRequest, type V3PairData,
} from './v3-logic';

/** What every run of one chain records in params.v3.chain (the map run sets it; the later runs copy it and are checked against it). */
export interface V3Chain {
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
  steps: StepName[];
  /** the variable each step's model comes from */
  model_env: Partial<Record<StepName, string>>;
  recall?: { primary_run_id: string; primary_model: string; seed: string; sample_size: number; pool_pairs: number; pair_ids: string[] };
}

export const STEP_ORDER: readonly StepName[] = PRIMARY_STEPS;

export function stepRunId(base: string, step: StepName): string {
  const id = `${base}-${S4V3.steps[step as S4V3Step].suffix}`;
  assertRunId(id);
  return id;
}

export function assertBase(base: string): void {
  assertRunId(base);
  if (base.length > S4V3.maxBaseLength) throw new Error(`align-v3 run base "${base}" is longer than ${S4V3.maxBaseLength} characters: its step runs ('-contra1', '-propose') would pass the 32-character run id limit`);
}

const promptOf = (step: StepName): StagePrompt => loadStagePrompt(S4V3.steps[step].promptName, S4V3.steps[step].promptVersion);

// ---- pair data ----------------------------------------------------------------------------------------------------------

/** Loads every pair of the chain: verified transcripts, experiencer spans and text, alignable details placed and labelled, one coin per pair. */
export async function loadChainPairs(db: Db, chain: V3Chain, snapshotRows: ReadonlyArray<SnapshotRow>): Promise<ChainPair[]> {
  if (chain.span_rule !== SPAN_RULE_TILED) throw new Error(`align-v3 needs the ${SPAN_RULE_TILED} span rule (experiencer-only text); the chain records ${chain.span_rule}`);
  const byId = snapshotMap(snapshotRows);
  const vids = [...new Set(chain.plan.pairs.flatMap((p) => [p.a, p.b]))];
  const texts = new Map<string, string>();
  for (const page of chunk(vids, 20)) {
    const rows = page.map((v) => { const r = byId.get(v); if (!r) throw new Error(`video ${v} of the plan is not in the snapshot`); return r; });
    for await (const ts of fetchVerifiedTranscripts(db, rows, { pageSize: 20 })) for (const t of ts) texts.set(t.videoId, t.text);
  }
  const details = await readS3DetailsFor(db, chain.plan, vids);
  const segs = await readS2SegmentsFor(db, chain.plan, vids);
  const none = new Map<number, string | null>();
  const side = (label: 'A' | 'B', v: string) => {
    const text = texts.get(v);
    if (text === undefined) throw new Error(`transcript not returned for ${v}`);
    const spans = experiencerSpans(segs.get(v) ?? [], chain.span_rule, text);
    const shown = experiencerText(text, spans);
    const ds = alignableOf(details.get(v) ?? [], none).map((d) => ({ id: d.id, part: d.part, text: d.text, quote: d.quote }));
    return { s: buildSide(label, v, prepareTranscript(text), mergeSpans(spans), shown, ds), shown };
  };
  return chain.plan.pairs.map((p: PlannedPair, idx) => {
    const swapped = assignmentSwapped(chain.order_seed, p.pair_id);
    const [va, vb] = swapped ? [p.b, p.a] : [p.a, p.b];
    const A = side('A', va), B = side('B', vb);
    if (A.s.details.length + B.s.details.length === 0) throw new Error(`pair ${idx} has no alignable details`);
    const data: V3PairData = { pair: { idx, pair_id: p.pair_id, person_code: p.person_code, kind: p.kind, a: p.a, b: p.b }, swapped, A: A.s, B: B.s, shownA: A.shown, shownB: B.shown };
    return newChainPair(data);
  });
}

// ---- reading a step run's outcomes ----------------------------------------------------------------------------------------

const MARKERS = [RETRY_ALLOWANCE_EXHAUSTED, RETRY_REFUSED_BY_CAP];
const RECEIPT_COLS = 'id, story_part, attempt, error, raw_response_id, model, model_version, prompt_hash';
interface Receipt { id: number; story_part: string | null; attempt: number; error: string | null; raw_response_id: number | null; model: string; model_version: string | null; prompt_hash: string }
export const receiptKey = (key: string) => `v3:${key}`;
const keyOfReceipt = (r: Pick<Receipt, 'story_part'>) => (r.story_part ?? '').startsWith('v3:') ? r.story_part!.slice(3) : null;

/** The final answer of every request of a COMPLETED step run: the text of a usable one, else its error ('v3_bad:' taken off) or marker. */
export async function readOutcomes(db: Db, runId: string): Promise<Map<string, Outcome>> {
  const rows = await selectAllKeyset<Receipt & Record<string, unknown>>(db, 'rt_alignments', RECEIPT_COLS, 'id', (q) => q.eq('run_id', runId));
  const byKey = new Map<string, Receipt[]>();
  for (const r of rows) { const k = keyOfReceipt(r); if (k === null) throw new Error(`run ${runId} holds a row that is not an align-v3 receipt (id ${r.id})`); (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(r); }
  const want = new Map<string, Receipt>();
  const out = new Map<string, Outcome>();
  for (const [k, rs] of byKey) {
    const top = Math.max(...rs.map((r) => r.attempt));
    const cur = rs.filter((r) => r.attempt === top);
    const marker = cur.find((r) => r.error !== null && MARKERS.includes(r.error));
    const rec = cur.find((r) => r !== marker) ?? cur[0];
    const prov = rec.raw_response_id === null ? null : { rawId: rec.raw_response_id, promptHash: rec.prompt_hash, model: rec.model, modelVersion: rec.model_version };
    if (marker) { out.set(k, { ok: false, error: marker.error!, prov }); continue; }
    if (rec.error === 'v3_ok' && prov) { want.set(k, rec); continue; }
    out.set(k, { ok: false, error: (rec.error ?? 'v3_unknown').replace(/^v3_bad:/, ''), prov });
  }
  const ids = [...want.values()].map((r) => r.raw_response_id!) ;
  const text = new Map<number, string>();
  for (const page of chunk(ids, 20)) {
    const { data, error } = await db.from('rt_raw_responses').select('id, response').in('id', page);
    if (error) throw new Error(`read rt_raw_responses failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as Array<{ id: number; response: { content?: Array<{ type: string; text?: string }> } }>) text.set(r.id, r.response?.content?.find((b) => b.type === 'text')?.text ?? '');
  }
  for (const [k, r] of want) {
    const t = text.get(r.raw_response_id!);
    if (t === undefined) throw new Error(`run ${runId}: raw response ${r.raw_response_id} of ${k} not found`);
    out.set(k, { ok: true, text: t, prov: { rawId: r.raw_response_id!, promptHash: r.prompt_hash, model: r.model, modelVersion: r.model_version } });
  }
  return out;
}

// ---- the chain state ----------------------------------------------------------------------------------------------------

export function requestsFor(step: StepName, cp: ChainPair): StepRequest[] {
  const schema = promptOf(step).schema;
  switch (step) {
    case 'map': return mapRequests(cp, schema);
    case 'parts': return partsRequests(cp, schema);
    case 'contra1': return contraRequests(cp, 'parts', schema);
    case 'propose': return proposeRequests(cp, schema);
    case 'code': return codeRequests(cp, schema);
    case 'contra2': return contraRequests(cp, 'code', schema);
  }
}

async function completedStepRun(ctx: EngineCtx, chain: V3Chain, step: StepName): Promise<RunRow> {
  const id = stepRunId(chain.base, step);
  const run = await fetchRun(ctx.db, id);
  if (!run) throw new Error(`step run ${id} is not recorded; run --step ${step} first`);
  if (run.status !== 'completed') throw new Error(`step run ${id} has status "${run.status}", not "completed"; finish it first (--step ${step} --resume)`);
  assertPlanIntact(run);
  if (sha256Hex(canonicalJson(run.params.v3?.chain)) !== sha256Hex(canonicalJson(chain))) throw new Error(`step run ${id} belongs to another chain than ${chain.base}-map; refusing`);
  return run;
}

/**
 * The chain state with every step BEFORE `upTo` applied ('compose': all of them), from the completed step runs. A step the chain does not
 * have (the recall check's contra steps) lists its CONTRADICTORY for review without an answer.
 */
export async function chainState(ctx: EngineCtx, chain: V3Chain, upTo: StepName | 'compose', snapshotRows?: ReadonlyArray<SnapshotRow>): Promise<ChainPair[]> {
  const cps = await loadChainPairs(ctx.db, chain, snapshotRows ?? await readSnapshot(ctx.db, chain.snapshot_run_id));
  for (const step of STEP_ORDER) {
    if (step === upTo) break;
    const has = chain.steps.includes(step);
    if (!has) {
      if (step === 'contra1') for (const cp of cps) applyContra(cp, 'parts', null, promptOf(step).schema);
      if (step === 'contra2') for (const cp of cps) applyContra(cp, 'code', null, promptOf(step).schema);
      continue;
    }
    // a step with no request at all (no CONTRADICTORY to check, nothing left to propose) has no run: it is applied with no answers
    const none = cps.every((cp) => requestsFor(step, cp).length === 0);
    const outs = none ? new Map<string, Outcome>() : await readOutcomes(ctx.db, (await completedStepRun(ctx, chain, step)).id);
    const schema = promptOf(step).schema;
    for (const cp of cps) {
      switch (step) {
        case 'map': applyMap(cp, outs.get(`p${cp.data.pair.idx}`), schema); break;
        case 'parts': applyParts(cp, outs, schema); break;
        case 'contra1': applyContra(cp, 'parts', outs, schema); break;
        case 'propose': applyPropose(cp, outs, schema); break;
        case 'code': applyCode(cp, outs, schema); break;
        case 'contra2': applyContra(cp, 'code', outs, schema); break;
      }
    }
  }
  return cps;
}

// ---- a step run -----------------------------------------------------------------------------------------------------------

export interface StepWork { pair: V3PairData['pair']; req: StepRequest }

export const keysSha = (work: ReadonlyArray<StepWork>) => sha256Hex(canonicalJson(work.map((w) => [w.req.key, sha256Hex(w.req.user)])));

export interface StepStageInput {
  db: Db;
  runId: string;
  step: StepName;
  model: string;
  prompt: StagePrompt;
  snapshotRunId: string;
  role: CheckRole;
  work: StepWork[];
}

async function storedRowCount(db: Db, runId: string, rawId: number, error?: string): Promise<number> {
  let q = db.from('rt_alignments').select('id', { count: 'exact', head: true }).eq('run_id', runId).eq('raw_response_id', rawId);
  if (error !== undefined) q = q.eq('error', error);
  const { count, error: e } = await q;
  if (e) throw new Error(`read rt_alignments failed: ${e.message}`);
  return count ?? 0;
}

export function makeStepStage(i: StepStageInput): StageDef {
  const s = S4V3.steps[i.step];
  const byKey = new Map(i.work.map((w) => [w.req.key, w]));
  const workOf = (key: string) => { const w = byKey.get(key); if (!w) throw new Error(`key ${key} is not a request of ${i.runId}`); return w; };
  const base = (key: string, attempt: number, rawId: number, modelVersion: string | null) => {
    const p = workOf(key).pair;
    return {
      run_id: i.runId, snapshot_run_id: i.snapshotRunId, check_role: i.role, pair_id: p.pair_id, person_code: p.person_code, pair_kind: p.kind,
      video_id_a: p.a, video_id_b: p.b, attempt, raw_response_id: rawId, model: i.model, model_version: modelVersion, prompt_hash: i.prompt.sha256,
      detail_id_a: null, detail_id_b: null, story_part: receiptKey(key), covered: null, change_code: null, similar_subtype: null, quote_a: null, quote_b: null,
      quote_a_verified: false, quote_b_verified: false, quote_a_norm_offset: null, quote_b_norm_offset: null, valid: false,
    };
  };
  const def: StageDef = {
    stage: 'S4', passTag: s.passTag, runId: i.runId, model: i.model, effort: STAGE_SETTINGS.S4.effort, maxTokens: s.maxTokens, prompt: i.prompt,
    keys: i.work.map((w) => w.req.key),
    async *build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest> {
      for (const w of i.work) {
        yield makeRequest({ def, key: w.req.key, person_code: w.pair.person_code, user: w.req.user, words: w.req.words, expectedOutputTokens: s.expectedOutput, overrides, fixedMaxTokens: true });
      }
    },
    requestMeta(key, attempt) {
      const w = workOf(key);
      return { key, attempt, step: i.step, pair_id: w.pair.pair_id, snapshot_run_id: i.snapshotRunId, user_sha256: sha256Hex(w.req.user) };
    },
    async store(input: StoreInput): Promise<number> {
      const w = workOf(input.key);
      let error: string;
      if (input.failure !== null || input.message === null) error = input.failure ?? 'no_response';
      else {
        const r = w.req.check(input.message.content?.find((b) => b.type === 'text')?.text ?? '');
        error = r.ok ? 'v3_ok' : `v3_bad:${r.error}`;
      }
      if (await storedRowCount(i.db, i.runId, input.rawId) > 0) return storedRowCount(i.db, i.runId, input.rawId);
      await rtInsert(i.db, 'rt_alignments', [{ ...base(input.key, input.attempt, input.rawId, input.modelVersion), error }], { validateRefs: false });
      return 1;
    },
    rowCountsByRaw: () => rowCountsByRaw(i.db, 'rt_alignments', i.runId),
    async retryableAnswers() {
      // an answer that parsed badly (unverified same-event evidence, no verified part start, bad JSON, ...) is asked again within the
      // allowance, unless it already carries a "not retried" marker
      const rows = await selectAllKeyset<Receipt & Record<string, unknown>>(i.db, 'rt_alignments', RECEIPT_COLS, 'id', (q) => q.eq('run_id', i.runId));
      const id = (r: Receipt) => `${keyOfReceipt(r)}|${r.attempt}`;
      const final = new Set(rows.filter((r) => r.error !== null && MARKERS.includes(r.error)).map(id));
      const top = new Map<string, number>();
      for (const r of rows) { const k = keyOfReceipt(r)!; top.set(k, Math.max(top.get(k) ?? 0, r.attempt)); }
      return rows.filter((r) => (r.error ?? '').startsWith('v3_bad:') && top.get(keyOfReceipt(r)!) === r.attempt && !final.has(id(r))).map((r) => ({ key: keyOfReceipt(r)!, attempt: r.attempt }));
    },
    async markNotRetried(input) {
      if (await storedRowCount(i.db, i.runId, input.rawId, input.reason) > 0) return;
      await rtInsert(i.db, 'rt_alignments', [{ ...base(input.key, input.attempt, input.rawId, input.modelVersion), error: input.reason }], { validateRefs: false });
    },
  };
  for (const k of def.keys) customIdFor(def, k, 3);       // every custom_id fits the API's 64 characters, at every attempt
  return def;
}

// ---- planning --------------------------------------------------------------------------------------------------------------

export interface V3Planned {
  def: StageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  notes: string[];
}

export interface PlanV3Options {
  step: StepName;
  mode: StudyMode;
  base: string;
  /** map step only: the completed S3 run (primary), or the completed primary composed run (recall check) */
  upstream?: string;
  recall: boolean;
  pilotShaFile?: string;
  sampleSize?: number;
  env: Env;
}

/** The chain a new map run starts: the pairs of the S3 run (primary, as planS4 makes them), or the seeded recall sample of a primary chain. */
async function newChain(ctx: EngineCtx, o: PlanV3Options): Promise<{ chain: V3Chain; notes: string[] }> {
  if (!o.upstream) throw new Error(o.recall ? 'the recall map step needs --upstream-run <the completed primary composed run>' : 'the map step needs --upstream-run <the completed S3 run>');
  if (!o.recall) {
    const p = await planS4(ctx, { mode: o.mode, runId: stepRunId(o.base, 'map'), s3RunId: o.upstream, pilotShaFile: o.pilotShaFile, env: o.env });
    const params = p.params as Record<string, any>;
    return {
      chain: {
        base: o.base, role: 'primary', mode: o.mode, order_seed: String(params.order_seed), span_rule: params.span_rule as SpanRule, snapshot_run_id: p.snapshotRunId, s1_run_id: p.s1RunId,
        plan: params.plan as S4Plan, upstream_run_id: o.upstream, upstream_plan_sha256: params.upstream_plan_sha256,
        ...(params.pilot_sample_sha256 ? { pilot_sample_sha256: String(params.pilot_sample_sha256) } : {}),
        steps: [...PRIMARY_STEPS], model_env: Object.fromEntries(PRIMARY_STEPS.map((s) => [s, S4V3.steps[s].modelEnv])),
      },
      notes: p.notes,
    };
  }
  if (o.mode !== 'pilot') throw new RecallCheckError('the recall check is a pilot step (PROTOCOL 8a): use --pilot');
  const primary = await requireUpstream(ctx, o.upstream, 'S4', 'pilot');
  const pc = primary.params.v3?.chain as V3Chain | undefined;
  if (!pc || primary.params.v3?.step !== 'compose' || pc.role !== 'primary') throw new RecallCheckError(`run ${primary.id} is not a primary align-v3 composed run`);
  if (!primary.model) throw new RecallCheckError(`primary run ${primary.id} has no model recorded`);
  const other = recallModelEnv(primary.model, o.env);
  const { plan, sampled } = recallPlan(pc.plan, RECALL_SEED, o.sampleSize ?? RECALL_PAIRS);
  return {
    chain: {
      ...pc, base: o.base, role: 'recall_check', order_seed: RECALL_ORDER_SEED, plan, upstream_run_id: primary.id, upstream_plan_sha256: primary.params.plan_sha256,
      steps: [...RECALL_STEPS], model_env: Object.fromEntries(RECALL_STEPS.map((s) => [s, other.envName])),
      recall: { primary_run_id: primary.id, primary_model: primary.model, seed: RECALL_SEED, sample_size: sampled.length, pool_pairs: pc.plan.pairs.length, pair_ids: sampled.map((p) => p.pair_id) },
    },
    notes: [`recall check of ${primary.id} with ${other.envName}: ${sampled.length} of ${pc.plan.pairs.length} pairs, seed ${RECALL_SEED}, steps 1 to 3 only`],
  };
}

async function chainOf(ctx: EngineCtx, base: string): Promise<V3Chain> {
  const map = await fetchRun(ctx.db, stepRunId(base, 'map'));
  if (!map) throw new Error(`no map run ${stepRunId(base, 'map')}; plan --step map first`);
  const chain = map.params.v3?.chain as V3Chain | undefined;
  if (!chain) throw new Error(`run ${map.id} is not an align-v3 map run`);
  return chain;
}

function stepParams(chain: V3Chain, step: StepName, prompt: StagePrompt, work: ReadonlyArray<StepWork>): Record<string, unknown> {
  const s = S4V3.steps[step];
  return stageParams({
    stage: 'S4', mode: chain.mode, prompt, maxTokens: s.maxTokens, effort: STAGE_SETTINGS.S4.effort, snapshotRunId: chain.snapshot_run_id, s1RunId: chain.s1_run_id, plan: chain.plan,
    extra: {
      model_env: chain.model_env[step],
      output_model: { id: 's4v3-flat-v1', expected_output_tokens: s.expectedOutput, fixed_max_tokens: s.maxTokens },
      span_rule: chain.span_rule, order_seed: chain.order_seed, upstream_run_id: chain.upstream_run_id, upstream_plan_sha256: chain.upstream_plan_sha256,
      ...(chain.pilot_sample_sha256 ? { pilot_sample_sha256: chain.pilot_sample_sha256 } : {}),
      v3: { step, chain, requests: work.length, keys_sha256: keysSha(work) },
    },
  });
}

/** The model of a step, from its variable only (RT_MODEL_ALIGN, RT_MODEL_CONTRA or, in the recall check, RT_MODEL_RECALL). */
export function stepModel(chain: V3Chain, step: StepName, env: Env): string {
  const name = chain.model_env[step];
  if (!name) throw new Error(`step ${step} is not part of chain ${chain.base}`);
  return requireEnv(name, env);
}

export async function planV3Step(ctx: EngineCtx, o: PlanV3Options): Promise<V3Planned> {
  assertBase(o.base);
  let chain: V3Chain, notes: string[] = [];
  if (o.step === 'map') ({ chain, notes } = await newChain(ctx, o));
  else {
    if (o.upstream !== undefined) throw new Error('--upstream-run goes with --step map only: later steps follow their chain');
    chain = await chainOf(ctx, o.base);
  }
  if ((chain.role === 'recall_check') !== o.recall) throw new Error(`chain ${o.base} is ${chain.role === 'recall_check' ? 'a recall check: add --recall-check' : 'not a recall check'}`);
  if (chain.mode !== o.mode) throw new Error(`chain ${o.base} is mode ${chain.mode}, not ${o.mode}`);
  if (!chain.steps.includes(o.step)) throw new Error(`chain ${o.base} has no ${o.step} step (the recall check runs ${RECALL_STEPS.join(', ')})`);
  const model = stepModel(chain, o.step, o.env);
  if (chain.recall && model === chain.recall.primary_model) throw new RecallCheckError('the recall model is the model the primary run used; the recall check needs a different one');
  const prompt = promptOf(o.step);
  const snapshotRows = await readSnapshot(ctx.db, chain.snapshot_run_id);
  const cps = await chainState(ctx, chain, o.step, snapshotRows);
  const work = cps.flatMap((cp) => requestsFor(o.step, cp).map((req) => ({ pair: cp.data.pair, req })));
  if (work.length === 0) throw new Error(`step ${o.step} of ${o.base} has no requests (nothing to send); go on with the next step`);
  const runId = stepRunId(o.base, o.step);
  const def = makeStepStage({ db: ctx.db, runId, step: o.step, model, prompt, snapshotRunId: chain.snapshot_run_id, role: chain.role, work });
  return {
    def, scope: chain.mode === 'pilot' ? 'pilot' : chain.mode === 'full' ? 'full' : null, snapshotRunId: chain.snapshot_run_id,
    params: stepParams(chain, o.step, prompt, work),
    notes: [...notes, `align-v3 ${o.step} (${prompt.name}-${prompt.version}, ${chain.model_env[o.step]}): ${work.length} requests over ${new Set(work.map((w) => w.pair.idx)).size} of ${cps.length} pairs; max_tokens ${S4V3.steps[o.step].maxTokens.toLocaleString('en-US')} each`],
  };
}

/** A recorded step run, rebuilt for --submit / --resume. Refuses when the chain before it no longer gives the recorded requests. */
export async function v3StepFromRun(ctx: EngineCtx, run: RunRow): Promise<StageDef> {
  assertPlanIntact(run);
  const v3 = run.params.v3 as { step?: StepName; chain?: V3Chain; keys_sha256?: string } | undefined;
  if (!v3?.step || v3.step === ('compose' as never) || !v3.chain) throw new Error(`run ${run.id} is not an align-v3 step run`);
  const step = v3.step;
  const prompt = promptOfRun(run, S4V3.steps[step].promptName);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  const cps = await chainState(ctx, v3.chain, step);
  const work = cps.flatMap((cp) => requestsFor(step, cp).map((req) => ({ pair: cp.data.pair, req })));
  if (keysSha(work) !== v3.keys_sha256) throw new Error(`run ${run.id}: the runs before it no longer give the recorded requests; refusing`);
  return makeStepStage({ db: ctx.db, runId: run.id, step, model: run.model, prompt, snapshotRunId: v3.chain.snapshot_run_id, role: v3.chain.role, work });
}

// ---- the composed run --------------------------------------------------------------------------------------------------------

export interface ComposePlan {
  runId: string;
  chain: V3Chain;
  model: string;
  params: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
  fingerprint: string;
  cps: ChainPair[];
  composed: ComposedRow[];
}

function dbRow(chain: V3Chain, runId: string, p: V3PairData['pair'], r: ComposedRow): Record<string, unknown> {
  const { prov, ...rest } = r;
  return {
    run_id: runId, snapshot_run_id: chain.snapshot_run_id, check_role: chain.role, pair_id: p.pair_id, person_code: p.person_code, pair_kind: p.kind,
    video_id_a: p.a, video_id_b: p.b, attempt: 1, model: prov.model, model_version: prov.modelVersion, prompt_hash: prov.promptHash, raw_response_id: prov.rawId,
    ...rest,
  };
}

export async function planCompose(ctx: EngineCtx, o: { mode: StudyMode; base: string; recall: boolean; env: Env }): Promise<ComposePlan> {
  assertBase(o.base);
  const chain = await chainOf(ctx, o.base);
  if ((chain.role === 'recall_check') !== o.recall) throw new Error(`chain ${o.base} is ${chain.role === 'recall_check' ? 'a recall check: add --recall-check' : 'not a recall check'}`);
  if (chain.mode !== o.mode) throw new Error(`chain ${o.base} is mode ${chain.mode}, not ${o.mode}`);
  const model = stepModel(chain, 'map', o.env);
  const cps = await chainState(ctx, chain, 'compose');
  const composed: ComposedRow[] = [];
  const rows: Array<Record<string, unknown>> = [];
  for (const cp of cps) for (const r of composeRows(cp)) { composed.push(r); rows.push(dbRow(chain, o.base, cp.data.pair, r)); }
  const prompt = promptOf('parts');
  const stepRuns: Record<string, string | null> = {};
  for (const s of chain.steps) stepRuns[s] = (await fetchRun(ctx.db, stepRunId(o.base, s))) ? stepRunId(o.base, s) : null;       // null: the step had no request
  const params = stageParams({
    stage: 'S4', mode: chain.mode, prompt, maxTokens: S4V3.steps.parts.maxTokens, effort: STAGE_SETTINGS.S4.effort, snapshotRunId: chain.snapshot_run_id, s1RunId: chain.s1_run_id, plan: chain.plan,
    extra: {
      model_env: chain.model_env.map, span_rule: chain.span_rule, order_seed: chain.order_seed, upstream_run_id: chain.upstream_run_id, upstream_plan_sha256: chain.upstream_plan_sha256,
      ...(chain.pilot_sample_sha256 ? { pilot_sample_sha256: chain.pilot_sample_sha256 } : {}),
      v3: { step: 'compose', chain, step_runs: stepRuns, rows: rows.length },
      ...(chain.recall ? {
        recall_check: recallParams({ primaryRunId: chain.recall.primary_run_id, primaryModel: chain.recall.primary_model, modelEnv: String(chain.model_env.map), seed: chain.recall.seed, sampleSize: chain.recall.sample_size, poolSize: chain.recall.pool_pairs, pairIds: chain.recall.pair_ids }),
      } : {}),
    },
  });
  return { runId: o.base, chain, model, params, rows, fingerprint: sha256Hex(canonicalJson(rows)), cps, composed };
}

/** Records the composed run (status 'estimated', cost and cap $0). The same rows again write nothing; different ones under the id are refused. */
export async function recordCompose(ctx: EngineCtx, c: ComposePlan, o: { script: string; gitSha: string | null }): Promise<'inserted' | 'same'> {
  const prev = await fetchRun(ctx.db, c.runId);
  if (prev) {
    if (prev.estimate?.fingerprint === c.fingerprint) return 'same';
    throw new EngineError(`run ${c.runId} is already recorded with other rows (status "${prev.status}"); a run row cannot be changed, use a new base`);
  }
  await rtInsert(ctx.db, 'rt_runs', {
    id: c.runId, stage: 'S4', scope: c.chain.mode === 'pilot' ? 'pilot' : c.chain.mode === 'full' ? 'full' : null, snapshot_run_id: c.chain.snapshot_run_id, status: 'estimated',
    model: c.model, effort: STAGE_SETTINGS.S4.effort, params: c.params,
    estimate: { fingerprint: c.fingerprint, composed: true, rows: c.rows.length, requests: 0, expected_usd: 0, total_worst_usd: 0, api_calls: 0, token_method: 'none: rows are composed by code from the completed step runs' },
    estimated_cost_usd: 0, budget_usd: 0, script: o.script, git_sha: o.gitSha,
  }, { validateRefs: false });
  return 'inserted';
}

/** The flow and review lines of a composed run (counts only). */
export async function composeReport(ctx: EngineCtx, c: ComposePlan): Promise<string[]> {
  const pairs = c.chain.plan.pairs;
  // composed rows are all attempt 1: the billed attempts of each pair's verdict are those of its map request
  const rows: FlowRow[] = [];
  for (const ids of chunk(pairs.map((p) => p.pair_id), 50)) {
    rows.push(...await selectAllKeyset<FlowRow & Record<string, unknown>>(ctx.db, 'rt_alignments', 'id, pair_id, person_code, attempt, valid, error, detail_id_a, detail_id_b', 'id', (q) => q.eq('run_id', c.runId).eq('check_role', c.chain.role).in('pair_id', ids as string[])));
  }
  const mapRun = stepRunId(c.chain.base, 'map');
  const billed = new Map<string, number>();
  const raw = await selectAllKeyset<{ id: number; custom_id: string; result_type: string } & Record<string, unknown>>(ctx.db, 'rt_raw_responses', 'id, custom_id, result_type', 'id', (q) => q.eq('run_id', mapRun));
  for (const r of raw) {
    if (r.result_type !== 'succeeded') continue;
    const p = pairs[Number(parseCustomId(r.custom_id, mapRun).key.slice(1))];
    if (p) billed.set(p.pair_id, (billed.get(p.pair_id) ?? 0) + 1);
  }
  const L = sameEventFlowLines(sameEventFlow(pairs, rows, billed));
  L.push(...v3FlowLines(c.cps, c.composed, c.chain.steps.includes('contra1')));
  if (c.chain.recall) L.push(...recallReportLines(await readRecallComparison(ctx.db, c.runId, c.chain.recall.primary_run_id, c.chain.recall.pair_ids)));
  return L;
}

/** --resume of the composed run: checks the rows against the recorded fingerprint, writes them in one INSERT, completes the run. */
export async function writeCompose(ctx: EngineCtx, c: ComposePlan): Promise<{ status: string; rowsWritten: number; notes: string[] }> {
  const run = await fetchRun(ctx.db, c.runId);
  if (!run) throw new EngineError(`no rt_runs row ${c.runId}; run --step compose --estimate first`);
  if (run.status === 'completed') return { status: 'completed', rowsWritten: 0, notes: ['already completed; nothing written'] };
  if (run.status !== 'estimated' && run.status !== 'collecting') throw new EngineError(`run ${c.runId} has status "${run.status}"`);
  if (run.estimate?.fingerprint !== c.fingerprint) throw new EngineError(`run ${c.runId}: the step runs no longer give the rows recorded at --estimate; refusing`);
  if (run.status === 'estimated') await rtUpdateRun(ctx.db, c.runId, { status: 'collecting' }, { ifStatus: 'estimated' });
  const { count, error } = await ctx.db.from('rt_alignments').select('id', { count: 'exact', head: true }).eq('run_id', c.runId);
  if (error) throw new Error(`read rt_alignments failed: ${error.message}`);
  let written = 0;
  if ((count ?? 0) === 0) { await rtInsert(ctx.db, 'rt_alignments', c.rows, { validateRefs: false, chunkSize: 100_000 }); written = c.rows.length; }
  else if (count !== c.rows.length) throw new EngineError(`run ${c.runId} already holds ${count} rows, not the ${c.rows.length} it should; stop and tell a human (rows are append-only)`);
  const notes = await composeReport(ctx, c);
  await rtUpdateRun(ctx.db, c.runId, { status: 'completed', finished_at: ctx.now().toISOString(), actual_cost_usd: 0, actual_usage: { composed_rows: c.rows.length, api_calls: 0, cost_usd: 0 } });
  return { status: 'completed', rowsWritten: written, notes };
}

/** Every CONTRADICTORY of step 2 or 3 of a composed run, with step 4's answer (stored labelling; ids only). For the §8b review and s6. */
export async function readV3Review(ctx: EngineCtx, composedRun: RunRow): Promise<ReturnType<typeof reviewItemsStored>> {
  const chain = composedRun.params.v3?.chain as V3Chain | undefined;
  if (!chain || composedRun.params.v3?.step !== 'compose') throw new Error(`run ${composedRun.id} is not an align-v3 composed run`);
  return (await chainState(ctx, chain, 'compose')).flatMap(reviewItemsStored);
}

