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
 * The composed run <base>-<compose version> (default S4V3.composeVersion, 'c1') is code-only (no request, $0): --estimate records it with
 * the fingerprint of the rows it will write, --resume writes them (every row at attempt 1, in chunks of S4V3.composeChunkRows; a --resume
 * after an interruption checks the chunks already written and continues after them) and completes it. When the compose rules change, a new
 * compose version composes the same completed step runs again: no step is paid for again. It is an ordinary S4 run for s6, s7, the flow and
 * the recall comparison, and it records in params.v3 the review items of every step-2 / step-3 CONTRADICTORY (with step 4's answer and
 * result; s4/v3-review.ts) and the flagged pair ids (step 3 failed, unverified starts, unlocated contexts).
 * Each row records where its decision came from (raw_response_id, prompt_hash, model, model_version of that step); story_part is the part
 * label only. No migration: rt_alignments takes every row as it is (checked against supabase/migrations/20261207_001_retelling_study.sql).
 */
import { RECALL_ORDER_SEED, RECALL_PAIRS, RECALL_SEED, RETRY_ALLOWANCE_EXHAUSTED, RETRY_REFUSED_BY_CAP, S4V3, STAGE_SETTINGS, SPAN_RULE_TILED, type S4V3Step, type SpanRule, type StudyMode } from '../lib/config';
import { makeRequest, customIdFor, fetchRun, EngineError, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { canonicalJson, sha256Hex } from '../lib/hash';
import { assertUpstreamPilotSha, readPilotShaRecord } from '../lib/cohort';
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
  PRIMARY_STEPS, RECALL_STEPS, V2_STEPS, V2_STEP_OF, applyCode, applyContra, applyMap, applyParts, applyPropose, buildSide, codeRequests, composeRows, contraRequests, flagsOf, mapRequests, mapRulesOf, newChainPair,
  partsRequests, proposeRequests, reviewItemsStored, v3FlowLines, type ChainPair, type ComposedRow, type Outcome, type ProposeRule, type StepName, type StepRequest, type StoredReviewItem, type V3PairData,
} from './v3-logic';
import { v3ReviewOf } from './v3-review';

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

/** The order the chain applies its steps in under a propose rule: v2 adds code2 and contra3 after the chain's own steps (build note 26). */
export function stepOrder(rule: ProposeRule): readonly StepName[] {
  return rule === 'v2' ? [...PRIMARY_STEPS, ...V2_STEPS] : PRIMARY_STEPS;
}

/** Whether a chain has a step: its own steps, and under rule v2 code2 / contra3 where it has the step they repeat (code / contra2). */
export function chainHasStep(chain: Pick<V3Chain, 'steps'>, step: StepName): boolean {
  const of = V2_STEP_OF[step];
  return of ? chain.steps.includes(of) : chain.steps.includes(step);
}

/** The variable a step's model comes from: code2 and contra3 take that of the step they repeat. */
export function modelEnvOf(chain: Pick<V3Chain, 'model_env'>, step: StepName): string | undefined {
  return chain.model_env[V2_STEP_OF[step] ?? step];
}

/** The propose rule of a compose version (lib/config.ts S4V3.proposeRules): c1 v1, later versions v2 unless listed. */
export function proposeRuleOf(composeVersion: string): ProposeRule {
  return S4V3.proposeRules[composeVersion] ?? S4V3.proposeRuleDefault;
}

/** The propose rule a step is planned and rebuilt under: code2 and contra3 exist only under v2; every other step does not depend on it. */
export const ruleOfStep = (step: StepName): ProposeRule => (V2_STEPS.includes(step) ? 'v2' : 'v1');

export function stepRunId(base: string, step: StepName): string {
  const id = `${base}-${S4V3.steps[step as S4V3Step].suffix}`;
  assertRunId(id);
  return id;
}

/** The composed run of a chain: '<base>-<compose version>' (a version is c1, c2, ...). */
export function composedRunId(base: string, version: string = S4V3.composeVersion): string {
  if (!/^c[1-9][0-9]?$/.test(version)) throw new Error(`compose version "${version}" must be c1, c2, ... (at most c99)`);
  const id = `${base}-${version}`;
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
    const rows = details.get(v) ?? [];
    const hint = new Map(rows.map((r) => [r.id, r.quote_norm_offset ?? null]));
    const ds = alignableOf(rows, none).map((d) => ({ id: d.id, part: d.part, text: d.text, quote: d.quote, offsetHint: hint.get(d.id) ?? null }));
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

/**
 * The final answer of every request of a COMPLETED step run: the text of a usable one, else its error ('v3_bad:' taken off) or marker, with
 * the parse error of its last answer as `cause` and, when there was an answer, its text (the chain uses it for the failures code handles).
 */
export async function readOutcomes(db: Db, runId: string): Promise<Map<string, Outcome>> {
  const rows = await selectAllKeyset<Receipt & Record<string, unknown>>(db, 'rt_alignments', RECEIPT_COLS, 'id', (q) => q.eq('run_id', runId));
  const byKey = new Map<string, Receipt[]>();
  for (const r of rows) { const k = keyOfReceipt(r); if (k === null) throw new Error(`run ${runId} holds a row that is not an align-v3 receipt (id ${r.id})`); (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(r); }
  const want = new Map<string, Receipt>();
  const bad = new Map<string, { error: string; cause: string; rec: Receipt }>();
  const out = new Map<string, Outcome>();
  for (const [k, rs] of byKey) {
    const top = Math.max(...rs.map((r) => r.attempt));
    const cur = rs.filter((r) => r.attempt === top);
    const marker = cur.find((r) => r.error !== null && MARKERS.includes(r.error));
    const rec = cur.find((r) => r !== marker) ?? cur[0];
    const prov = rec.raw_response_id === null ? null : { rawId: rec.raw_response_id, promptHash: rec.prompt_hash, model: rec.model, modelVersion: rec.model_version };
    if (!marker && rec.error === 'v3_ok' && prov) { want.set(k, rec); continue; }
    const cause = rec !== marker ? (rec.error ?? 'v3_unknown').replace(/^v3_bad:/, '') : marker.error!;
    const error = marker ? marker.error! : cause;
    // a bad answer (it parsed, but failed a check) keeps its text for the chain; an engine failure (no answer) has none
    if (prov && (rec.error ?? '').startsWith('v3_bad:')) bad.set(k, { error, cause, rec });
    else out.set(k, { ok: false, error, prov, cause });
  }
  const ids = [...want.values(), ...[...bad.values()].map((b) => b.rec)].map((r) => r.raw_response_id!);
  const text = new Map<number, string>();
  for (const page of chunk(ids, 20)) {
    const { data, error } = await db.from('rt_raw_responses').select('id, response').in('id', page);
    if (error) throw new Error(`read rt_raw_responses failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as Array<{ id: number; response: { content?: Array<{ type: string; text?: string }> } }>) text.set(r.id, r.response?.content?.find((b) => b.type === 'text')?.text ?? '');
  }
  const provOf = (r: Receipt) => ({ rawId: r.raw_response_id!, promptHash: r.prompt_hash, model: r.model, modelVersion: r.model_version });
  for (const [k, r] of want) {
    const t = text.get(r.raw_response_id!);
    if (t === undefined) throw new Error(`run ${runId}: raw response ${r.raw_response_id} of ${k} not found`);
    out.set(k, { ok: true, text: t, prov: provOf(r) });
  }
  for (const [k, b] of bad) {
    const t = text.get(b.rec.raw_response_id!);
    if (t === undefined) throw new Error(`run ${runId}: raw response ${b.rec.raw_response_id} of ${k} not found`);
    out.set(k, { ok: false, error: b.error, cause: b.cause, prov: provOf(b.rec), text: t });
  }
  return out;
}

// ---- the chain state ----------------------------------------------------------------------------------------------------

/** `mapPrompt`: the map step's prompt (a recorded map run's own; default: the configured one), whose version decides its rules. */
export function requestsFor(step: StepName, cp: ChainPair, mapPrompt?: StagePrompt): StepRequest[] {
  const schema = step === 'map' && mapPrompt ? mapPrompt.schema : promptOf(step).schema;
  switch (step) {
    case 'map': { const p = mapPrompt ?? promptOf('map'); return mapRequests(cp, p.schema, mapRulesOf(p.version)); }
    case 'parts': return partsRequests(cp, schema);
    case 'contra1': return contraRequests(cp, 'parts', schema);
    case 'propose': return proposeRequests(cp, schema);
    case 'code': return codeRequests(cp, schema);
    case 'contra2': return contraRequests(cp, 'code', schema);
    case 'code2': return codeRequests(cp, schema, 2);
    case 'contra3': return contraRequests(cp, 'code', schema, 2);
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
export async function chainState(ctx: EngineCtx, chain: V3Chain, upTo: StepName | 'compose', snapshotRows?: ReadonlyArray<SnapshotRow>, rule: ProposeRule = 'v1'): Promise<ChainPair[]> {
  const order = stepOrder(rule);
  if (upTo !== 'compose' && !order.includes(upTo)) throw new Error(`step ${upTo} exists only under propose rule v2`);
  const cps = await loadChainPairs(ctx.db, chain, snapshotRows ?? await readSnapshot(ctx.db, chain.snapshot_run_id));
  for (const step of order) {
    if (step === upTo) break;
    const has = chainHasStep(chain, step);
    if (!has) {
      if (step === 'contra1') for (const cp of cps) applyContra(cp, 'parts', null, promptOf(step).schema);
      if (step === 'contra2') for (const cp of cps) applyContra(cp, 'code', null, promptOf(step).schema);
      if (step === 'contra3') for (const cp of cps) applyContra(cp, 'code', null, promptOf(step).schema, 2);
      continue;
    }
    // a step with no request at all (no CONTRADICTORY to check, nothing left to propose) has no run: it is applied with no answers
    const none = step !== 'map' && cps.every((cp) => requestsFor(step, cp).length === 0);
    const run = none ? null : await completedStepRun(ctx, chain, step);
    const outs = run ? await readOutcomes(ctx.db, run.id) : new Map<string, Outcome>();
    // the map answers are read with the rules of the prompt the map run used (map-v1: exact starts; map-v2: tolerant, unknown coverage)
    const mapPrompt = step === 'map' && run ? promptOfRun(run, S4V3.steps.map.promptName) : null;
    const schema = mapPrompt ? mapPrompt.schema : promptOf(step).schema;
    for (const cp of cps) {
      switch (step) {
        case 'map': applyMap(cp, outs.get(`p${cp.data.pair.idx}`), schema, mapRulesOf(mapPrompt!.version)); break;
        case 'parts': applyParts(cp, outs, schema); break;
        case 'contra1': applyContra(cp, 'parts', outs, schema); break;
        case 'propose': applyPropose(cp, outs, schema, rule); break;
        case 'code': applyCode(cp, outs, schema); break;
        case 'contra2': applyContra(cp, 'code', outs, schema); break;
        case 'code2': applyCode(cp, outs, schema, 2); break;
        case 'contra3': applyContra(cp, 'code', outs, schema, 2); break;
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
  return makeReceiptStage({ ...i, settings: { passTag: s.passTag, maxTokens: s.maxTokens, expectedOutput: s.expectedOutput, effort: STAGE_SETTINGS.S4.effort } });
}

/** The settings of a receipt-writing step run (align-v3's from S4V3.steps; align-v4 passes its own, s4/v4-stage.ts). */
export interface ReceiptStageSettings { passTag: string; maxTokens: number; expectedOutput: number; effort: StageDef['effort'] }

/**
 * A step run that writes one receipt row per stored response (align-v3 and align-v4 share it: the receipts, retries and "not retried"
 * markers are the same, so readOutcomes reads both). `step` is recorded in each request's metadata only.
 */
export function makeReceiptStage(i: Omit<StepStageInput, 'step'> & { step: string; settings: ReceiptStageSettings }): StageDef {
  const s = i.settings;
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
    stage: 'S4', passTag: s.passTag, runId: i.runId, model: i.model, effort: s.effort, maxTokens: s.maxTokens, prompt: i.prompt,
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
  /** map step only: the completed S3 run (primary), or the completed primary composed run (recall check, '<base>-c1') */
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
  // as align-v2 (s4/stage.ts planS4Recall): the primary must descend from exactly the committed pilot sample
  if (!o.pilotShaFile) throw new RecallCheckError('the recall check needs the committed pilot-sample.sha256 record (pilotShaFile); the primary run must descend from exactly that sample');
  assertUpstreamPilotSha(primary.params.pilot_sample_sha256, readPilotShaRecord(o.pilotShaFile), primary.id);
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
      model_env: modelEnvOf(chain, step),
      output_model: { id: 's4v3-flat-v1', expected_output_tokens: s.expectedOutput, fixed_max_tokens: s.maxTokens },
      span_rule: chain.span_rule, order_seed: chain.order_seed, upstream_run_id: chain.upstream_run_id, upstream_plan_sha256: chain.upstream_plan_sha256,
      ...(chain.pilot_sample_sha256 ? { pilot_sample_sha256: chain.pilot_sample_sha256 } : {}),
      v3: { step, chain, requests: work.length, keys_sha256: keysSha(work), ...(ruleOfStep(step) === 'v2' ? { propose_rule: 'v2' } : {}) },
    },
  });
}

/** The model of a step, from its variable only (RT_MODEL_ALIGN, RT_MODEL_CONTRA or, in the recall check, RT_MODEL_RECALL). */
export function stepModel(chain: V3Chain, step: StepName, env: Env): string {
  const name = modelEnvOf(chain, step);
  if (!name || !chainHasStep(chain, step)) throw new Error(`step ${step} is not part of chain ${chain.base}`);
  return requireEnv(name, env);
}

/**
 * A step with no request at all in this chain (no CONTRADICTORY to check, nothing left to propose or decide): no run is recorded for it, and
 * the chain applies it with no answers (chainState). The command line reports it and names the next step; it is not an error.
 */
export class V3NoRequests extends Error {
  constructor(public readonly step: StepName, public readonly base: string) {
    super(`step ${step} of ${base} has no requests (nothing to send); no run is recorded for it: go on with the next step`);
    this.name = 'V3NoRequests';
  }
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
  if (!chainHasStep(chain, o.step)) throw new Error(`chain ${o.base} has no ${o.step} step (the recall check runs ${RECALL_STEPS.join(', ')}${chain.steps.includes('code') ? ' and, under propose rule v2, code2' : ''})`);
  const model = stepModel(chain, o.step, o.env);
  if (chain.recall && model === chain.recall.primary_model) throw new RecallCheckError('the recall model is the model the primary run used; the recall check needs a different one');
  const prompt = promptOf(o.step);
  const snapshotRows = await readSnapshot(ctx.db, chain.snapshot_run_id);
  const cps = await chainState(ctx, chain, o.step, snapshotRows, ruleOfStep(o.step));
  const work = cps.flatMap((cp) => requestsFor(o.step, cp).map((req) => ({ pair: cp.data.pair, req })));
  if (work.length === 0) throw new V3NoRequests(o.step, o.base);
  const runId = stepRunId(o.base, o.step);
  const def = makeStepStage({ db: ctx.db, runId, step: o.step, model, prompt, snapshotRunId: chain.snapshot_run_id, role: chain.role, work });
  return {
    def, scope: chain.mode === 'pilot' ? 'pilot' : chain.mode === 'full' ? 'full' : null, snapshotRunId: chain.snapshot_run_id,
    params: stepParams(chain, o.step, prompt, work),
    notes: [...notes, `align-v3 ${o.step} (${prompt.name}-${prompt.version}, ${modelEnvOf(chain, o.step)}${ruleOfStep(o.step) === 'v2' ? ', propose rule v2' : ''}): ${work.length} requests over ${new Set(work.map((w) => w.pair.idx)).size} of ${cps.length} pairs; max_tokens ${S4V3.steps[o.step].maxTokens.toLocaleString('en-US')} each`],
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
  const cps = await chainState(ctx, v3.chain, step, undefined, ruleOfStep(step));
  const work = cps.flatMap((cp) => requestsFor(step, cp, step === 'map' ? prompt : undefined).map((req) => ({ pair: cp.data.pair, req })));
  if (keysSha(work) !== v3.keys_sha256) throw new Error(`run ${run.id}: the runs before it no longer give the recorded requests; refusing`);
  return makeStepStage({ db: ctx.db, runId: run.id, step, model: run.model, prompt, snapshotRunId: v3.chain.snapshot_run_id, role: v3.chain.role, work });
}

// ---- the composed run --------------------------------------------------------------------------------------------------------

export interface ComposePlan {
  runId: string;
  composeVersion: string;
  chain: V3Chain;
  model: string;
  params: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
  fingerprint: string;
  cps: ChainPair[];
  composed: ComposedRow[];
  review: StoredReviewItem[];
}

function dbRow(chain: V3Chain, runId: string, p: V3PairData['pair'], r: ComposedRow): Record<string, unknown> {
  const { prov, ...rest } = r;
  return {
    run_id: runId, snapshot_run_id: chain.snapshot_run_id, check_role: chain.role, pair_id: p.pair_id, person_code: p.person_code, pair_kind: p.kind,
    video_id_a: p.a, video_id_b: p.b, attempt: 1, model: prov.model, model_version: prov.modelVersion, prompt_hash: prov.promptHash, raw_response_id: prov.rawId,
    ...rest,
  };
}

export async function planCompose(ctx: EngineCtx, o: { mode: StudyMode; base: string; recall: boolean; env: Env; composeVersion?: string }): Promise<ComposePlan> {
  assertBase(o.base);
  const version = o.composeVersion ?? S4V3.composeVersion;
  const runId = composedRunId(o.base, version);
  const chain = await chainOf(ctx, o.base);
  if ((chain.role === 'recall_check') !== o.recall) throw new Error(`chain ${o.base} is ${chain.role === 'recall_check' ? 'a recall check: add --recall-check' : 'not a recall check'}`);
  if (chain.mode !== o.mode) throw new Error(`chain ${o.base} is mode ${chain.mode}, not ${o.mode}`);
  const model = stepModel(chain, 'map', o.env);
  const rule = proposeRuleOf(version);
  const cps = await chainState(ctx, chain, 'compose', undefined, rule);
  const composed: ComposedRow[] = [];
  const rows: Array<Record<string, unknown>> = [];
  for (const cp of cps) for (const r of composeRows(cp)) { composed.push(r); rows.push(dbRow(chain, runId, cp.data.pair, r)); }
  const review = cps.flatMap(reviewItemsStored);
  const prompt = promptOf('parts');
  const stepRuns: Record<string, string | null> = {};
  for (const s of stepOrder(rule).filter((x) => chainHasStep(chain, x))) stepRuns[s] = (await fetchRun(ctx.db, stepRunId(o.base, s))) ? stepRunId(o.base, s) : null;       // null: the step had no request
  const params = stageParams({
    stage: 'S4', mode: chain.mode, prompt, maxTokens: S4V3.steps.parts.maxTokens, effort: STAGE_SETTINGS.S4.effort, snapshotRunId: chain.snapshot_run_id, s1RunId: chain.s1_run_id, plan: chain.plan,
    extra: {
      model_env: chain.model_env.map, span_rule: chain.span_rule, order_seed: chain.order_seed, upstream_run_id: chain.upstream_run_id, upstream_plan_sha256: chain.upstream_plan_sha256,
      ...(chain.pilot_sample_sha256 ? { pilot_sample_sha256: chain.pilot_sample_sha256 } : {}),
      v3: { step: 'compose', compose_version: version, propose_rule: rule, chain, step_runs: stepRuns, rows: rows.length, review, flags: flagsOf(cps) },
      ...(chain.recall ? {
        recall_check: recallParams({ primaryRunId: chain.recall.primary_run_id, primaryModel: chain.recall.primary_model, modelEnv: String(chain.model_env.map), seed: chain.recall.seed, sampleSize: chain.recall.sample_size, poolSize: chain.recall.pool_pairs, pairIds: chain.recall.pair_ids }),
      } : {}),
    },
  });
  return { runId, composeVersion: version, chain, model, params, rows, fingerprint: sha256Hex(canonicalJson({ rows, review })), cps, composed, review };
}

/** Records the composed run (status 'estimated', cost and cap $0). The same rows again write nothing; different ones under the id are refused. */
export async function recordCompose(ctx: EngineCtx, c: ComposePlan, o: { script: string; gitSha: string | null }): Promise<'inserted' | 'same'> {
  const prev = await fetchRun(ctx.db, c.runId);
  if (prev) {
    if (prev.estimate?.fingerprint === c.fingerprint) return 'same';
    throw new EngineError(`run ${c.runId} is already recorded with other rows (status "${prev.status}"); a run row cannot be changed: compose again under a new compose version (--compose-version c2, ...), which pays for no step again`);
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
  const f = flagsOf(c.cps);
  L.push(`  flagged pairs (ids recorded in params.v3.flags of ${c.runId}): step 3 failed ${f.step3_failed.length}, start quotes not placed ${f.start_unverified.length}, start quotes placed by the tolerant rule ${f.start_tolerant.length}, contexts not located ${f.context_unlocated.length}`);
  if (c.chain.recall) L.push(...recallReportLines(await readRecallComparison(ctx.db, c.runId, c.chain.recall.primary_run_id, c.chain.recall.pair_ids)));
  return L;
}

/** The columns that identify a composed row when a --resume checks the chunks already written (no key column in rt_alignments). */
const COMPOSE_CHECK_COLS = 'id, pair_id, detail_id_a, detail_id_b, change_code, similar_subtype, story_part, valid, error, raw_response_id';
const checkOf = (r: Record<string, unknown>) => canonicalJson(['pair_id', 'detail_id_a', 'detail_id_b', 'change_code', 'similar_subtype', 'story_part', 'valid', 'error', 'raw_response_id'].map((k) => r[k] ?? null));

/**
 * --resume of the composed run: checks the rows against the recorded fingerprint, writes them in chunks of S4V3.composeChunkRows (one
 * INSERT each, in a fixed order) and completes the run. After an interruption, --resume reads the rows already there: they must be exactly
 * the first whole chunks, row for row, and it writes the rest. Anything else stops it (rows are append-only).
 */
export async function writeCompose(ctx: EngineCtx, c: ComposePlan, o: { chunkRows?: number } = {}): Promise<{ status: string; rowsWritten: number; notes: string[] }> {
  const run = await fetchRun(ctx.db, c.runId);
  if (!run) throw new EngineError(`no rt_runs row ${c.runId}; run --step compose --estimate first`);
  if (run.status === 'completed') return { status: 'completed', rowsWritten: 0, notes: ['already completed; nothing written'] };
  if (run.status !== 'estimated' && run.status !== 'collecting') throw new EngineError(`run ${c.runId} has status "${run.status}"`);
  if (run.estimate?.fingerprint !== c.fingerprint) throw new EngineError(`run ${c.runId}: the step runs no longer give the rows recorded at --estimate; refusing`);
  if (run.status === 'estimated') await rtUpdateRun(ctx.db, c.runId, { status: 'collecting' }, { ifStatus: 'estimated' });
  const size = o.chunkRows ?? S4V3.composeChunkRows;
  const have = await selectAllKeyset<Record<string, unknown> & { id: number }>(ctx.db, 'rt_alignments', COMPOSE_CHECK_COLS, 'id', (q) => q.eq('run_id', c.runId));
  if (have.length > c.rows.length || (have.length % size !== 0 && have.length !== c.rows.length)) {
    throw new EngineError(`run ${c.runId} already holds ${have.length} rows, which is not a whole number of ${size}-row chunks of the ${c.rows.length} it should; stop and tell a human (rows are append-only)`);
  }
  have.forEach((r, i) => { if (checkOf(r) !== checkOf(c.rows[i])) throw new EngineError(`run ${c.runId}: stored row ${i + 1} (id ${r.id}) is not the row this compose writes there; stop and tell a human (rows are append-only)`); });
  let written = 0;
  for (let i = have.length; i < c.rows.length; i += size) {
    const part = c.rows.slice(i, i + size);
    await rtInsert(ctx.db, 'rt_alignments', part, { validateRefs: false, chunkSize: size });
    written += part.length;
  }
  const notes = await composeReport(ctx, c);
  if (have.length) notes.unshift(`resumed: ${have.length} rows were already written (checked row for row); wrote the remaining ${written}`);
  await rtUpdateRun(ctx.db, c.runId, { status: 'completed', finished_at: ctx.now().toISOString(), actual_cost_usd: 0, actual_usage: { composed_rows: c.rows.length, api_calls: 0, cost_usd: 0 } });
  return { status: 'completed', rowsWritten: written, notes };
}

/**
 * Every CONTRADICTORY of step 2 or 3 of a composed run, with step 4's answer and result (stored labelling; ids only), as the composed run
 * recorded it (covered by its fingerprint). For the §8b review, s6 and s7. `recheck`: also rebuild the chain from the step runs and refuse
 * when it no longer gives the same items.
 */
export async function readV3Review(ctx: EngineCtx, composedRun: RunRow, o: { recheck?: boolean } = {}): Promise<StoredReviewItem[]> {
  const items = v3ReviewOf(composedRun);
  if (items === null) throw new Error(`run ${composedRun.id} is not an align-v3 composed run`);
  if (o.recheck) {
    const rule = (composedRun.params.v3.propose_rule as ProposeRule | undefined) ?? 'v1';
    const again = (await chainState(ctx, composedRun.params.v3.chain as V3Chain, 'compose', undefined, rule)).flatMap(reviewItemsStored);
    if (canonicalJson(again) !== canonicalJson(items)) throw new Error(`run ${composedRun.id}: its step runs no longer give the review items it recorded; refusing`);
  }
  return items;
}

