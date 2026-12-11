/**
 * The paid-run machinery shared by S2, S3 and S4: estimate -> record -> submit -> collect -> process.
 * Every stage supplies a StageDef (its keys, how to build a request, how to turn a stored response into rows);
 * everything about money, batches, raw responses and resuming lives here, once.
 *
 *  - ESTIMATE  builds every request (transcript hashes verified against rt_snapshot first), counts input tokens,
 *              prices them with the app's price table, applies the budget gate and records an 'estimated' rt_runs row.
 *  - SUBMIT    only with an explicit cap equal to the estimate's, and only when the run's worst case (every request on all
 *              permitted attempts at the max_tokens sent) fits within that cap and the cap fits the study budget together
 *              with every other run's commitment; compare-and-set locks the run before the batch is created
 *              (lib/batch-rt.ts); retries stay inside the cap, with no flag to go beyond it; one submit at a time.
 *  - COLLECT   polls the recorded batches, stores EVERY raw response in rt_raw_responses first (append-only), then
 *              parses and writes rows (one INSERT per response, all or nothing), then records actual usage and cost.
 * Transcripts flow DB -> API only; logs carry ids, counts and token totals, never text.
 */
import type Anthropic from '@anthropic-ai/sdk';
import {
  MAX_BYTES_PER_BATCH, MAX_REQUESTS_PER_BATCH, makeCustomId, parseCustomId, pollBatch, streamResults, buildParams,
  type BatchRequest, type Effort, type RequestParams,
} from '../../book-tally/lib/batch';
import { classifyOutcome } from '../../book-tally/job2/rows';
import { fingerprint } from '../../book-tally/job2/estimate';
import { MAX_TOKENS_CAP, REPAIR_MAX_TOKENS, REPAIR_PASS_TAG, REPAIR_RUN_SUFFIX, RETRY_ALLOWANCE_EXHAUSTED, RETRY_ORDER_SEED, RETRY_REFUSED_BY_CAP, RETRY_SHARE_MAX, RT_MAX_ATTEMPTS, RT_MAX_UNBILLED_ATTEMPTS, STUDY_BUDGET_USD, TRUNCATED_AT_CAP_ERROR, UNBILLED_ATTEMPTS_EXHAUSTED, SUBMIT_LOCK_WINDOW_MS, raisedMaxTokens, requestMaxTokens, type PaidStage } from './config';
import { sha256Hex } from './hash';
import {
  BudgetRefusal, allocateRetries, assertRetryBudget, assertSubmitGate, checkBudget, retryAllowanceFor, committedSpendUsd, countPromptTokens, approxTokens, estimateItems, estimateRepairItems, queuedRetriesWorstUsd,
  type BudgetCheck, type EstItem, type RetryNeed, type StageEstimate,
} from './estimate';
import { addUsageTotals, emptyTotals, formatUsd, type UsageTotals } from './model';
import type { StagePrompt } from './rt-prompts';
import { ensureStagePrompt } from './rt-prompts';
import { otherSubmitsInFlight, readRunState, realBatchIds, resolvePending, submitGuarded, unresolvedMarkers } from './batch-rt';
import { makePendingMarker, parsePendingMarker } from '../../book-tally/lib/batch';
import { rtInsert, rtInsertReturning, rtUpdateRun, selectAllKeyset, type Db } from './supabase';
import { assertRunId } from './stage-common';

/**
 * A re-parse run (s3/reparse.ts) was never submitted to the API and has no batches or raw responses of its own: nothing but `reparseRun`
 * may act on it (no submit, collect, repair, estimate again). Refuses with a clear message.
 */
export function assertNotReparse(run: Pick<RunRow, 'id' | 'params'>, action: string): void {
  const src = (run.params?.reparse_of as { run_id?: string } | undefined)?.run_id;
  if (src !== undefined) throw new EngineError(`run ${run.id} is a re-parse of ${src}: ${action} is refused; only --reparse-from ${src} --estimate / --resume apply to it (it sends nothing and has no batches)`);
}

export class EngineError extends Error {
  constructor(message: string) { super(message); this.name = 'EngineError'; }
}

export interface EngineCtx {
  db: Db;
  makeClient: () => Anthropic;
  log: (line: string) => void;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  pollMs: number;
}

export interface BuiltRequest {
  /** Video id (S2, S3) or `<video_a>_<video_b>` (S4). Becomes part of the custom_id. */
  key: string;
  person_code: string;
  attempt: number;
  /** max_tokens actually sent: sized from the expected output (requestMaxTokens), doubled once per earlier truncation. */
  maxTokens: number;
  params: RequestParams;
  /** Fingerprint line: independent of attempt and of a raised max_tokens. */
  line: string;
  /** Transcript words in the request (reporting only). */
  words: number;
  /** Modelled output (incl. reasoning) BEFORE the max_tokens clamp: estimateItems clamps it, so expected never exceeds max_tokens. */
  expectedOutputTokens: number;
  /** True for a repair attempt (custom_id pass REPAIR_PASS_TAG, max_tokens REPAIR_MAX_TOKENS). */
  repair: boolean;
}

/** A retry or a first attempt inside a re-build: the attempt number and how many truncations came before (each doubles max_tokens). */
export interface Overrides {
  attempt: number;
  raises: number;
  /** A repair attempt (or the free retry of an unbilled one): max_tokens is exactly this (never above MAX_TOKENS_CAP), not sized and not doubled. */
  maxTokens?: number;
  repair?: boolean;
}

export interface StoredMessage {
  model?: string | null;
  stop_reason?: string | null;
  content?: Array<{ type: string; text?: string }>;
  usage?: Record<string, unknown> | null;
}

export interface StoreInput {
  key: string;
  attempt: number;
  rawId: number;
  modelVersion: string | null;
  /** The stored message when the request produced one; null when it failed at request level. */
  message: StoredMessage | null;
  /** Reason when the response is unusable at request level (error, expired, truncated on the last attempt). */
  failure: string | null;
}

export interface StageDef {
  stage: PaidStage;
  passTag: string;
  runId: string;
  model: string;
  effort: Effort;
  maxTokens: number;
  prompt: StagePrompt;
  keys: string[];
  /** Yields one built request per key (all keys), verifying transcript hashes first. Overrides change attempt / max_tokens only. */
  build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest>;
  /** Metadata for rt_raw_responses.request: ids and hashes only, never text. */
  requestMeta(key: string, attempt: number): Record<string, unknown>;
  /** Parses one stored response and appends its rows (at least one row per call). Returns rows inserted. */
  store(input: StoreInput): Promise<number>;
  /** raw_response_id -> number of rows already written for it. */
  rowCountsByRaw(): Promise<Map<number, number>>;
  /**
   * Answers that parsed but are not usable and may be asked again within the attempts left (S4: a same-event verdict whose
   * evidence quotes do not verify). Each entry is the key and the attempt whose stored rows are such an answer; only the
   * newest attempt of a key matters. Retried like any other retry: inside the run's cap, at most RT_MAX_ATTEMPTS attempts.
   */
  retryableAnswers?(): Promise<ReadonlyArray<{ key: string; attempt: number; /** retried only after every other first failure (S4 align-v2 incomplete answers) */ lowPriority?: boolean }>>;
  /**
   * Records that a request whose answer is already stored (a retryable one) will NOT be retried (`reason`: RETRY_ALLOWANCE_EXHAUSTED or
   * RETRY_REFUSED_BY_CAP). Must be idempotent, and `retryableAnswers` must stop listing the answer afterwards. Stages without
   * retryable answers do not need it (failed API-level requests get their reason through `store`).
   */
  markNotRetried?(input: { key: string; attempt: number; rawId: number; modelVersion: string | null; reason: string }): Promise<void>;
  /** Optional code-only step once every request is resolved; returns log lines. */
  finalize?(): Promise<string[]>;
}

// ---- building requests ------------------------------------------------------------------------------------------

export interface MakeRequestInput {
  def: Pick<StageDef, 'model' | 'effort' | 'maxTokens' | 'prompt'>;
  key: string;
  person_code: string;
  user: string;
  words: number;
  expectedOutputTokens: number;
  overrides?: ReadonlyMap<string, Overrides>;
  /** align-v3 step runs (lib/config.ts S4V3): max_tokens is the stage's own maxTokens, not sized up from the expected output. Default false. */
  fixedMaxTokens?: boolean;
}

export function makeRequest(i: MakeRequestInput): BuiltRequest {
  const o = i.overrides?.get(i.key);
  const attempt = o?.attempt ?? 1;
  const baseMaxTokens = i.fixedMaxTokens === true ? Math.min(MAX_TOKENS_CAP, i.def.maxTokens) : requestMaxTokens(i.expectedOutputTokens, i.def.maxTokens);
  const maxTokens = o?.maxTokens !== undefined ? Math.min(MAX_TOKENS_CAP, o.maxTokens) : raisedMaxTokens(baseMaxTokens, o?.raises ?? 0);
  const params = buildParams({
    model: i.def.model, system: i.def.prompt.system, user: i.user, maxTokens, effort: i.def.effort,
    schema: i.def.prompt.schema, cacheSystem: false,
  });
  const line = [i.key, i.def.model, i.def.effort, i.def.maxTokens, baseMaxTokens, i.def.prompt.sha256, sha256Hex(i.user)].join('|');
  return { key: i.key, person_code: i.person_code, attempt, maxTokens, params, line, words: i.words, expectedOutputTokens: i.expectedOutputTokens, repair: o?.repair === true };
}

export function customIdFor(def: Pick<StageDef, 'runId' | 'passTag'>, key: string, attempt: number, repair = false): string {
  return makeCustomId({ run: def.runId, key, pass: repair ? REPAIR_PASS_TAG : def.passTag, attempt });
}

/** True for the custom_id of a repair attempt (`<run>_<key>_s2r_<attempt>`). */
export function isRepairCustomId(customId: string): boolean {
  return new RegExp(`_${REPAIR_PASS_TAG}_\\d+$`).test(customId);
}

/** The rt_runs row that records the estimate and cap of a run's repair (an estimate is immutable, so it cannot live on the run's own row). */
export function repairRunIdOf(runId: string): string {
  const id = `${runId}${REPAIR_RUN_SUFFIX}`;
  assertRunId(id);
  return id;
}

// ---- run rows ------------------------------------------------------------------------------------------------------

export interface RunRow {
  id: string;
  stage: string;
  scope: string | null;
  snapshot_run_id: string | null;
  status: string;
  model: string | null;
  effort: string | null;
  params: Record<string, any>;
  estimate: Record<string, any> | null;
  estimated_cost_usd: number | string | null;
  budget_usd: number | string | null;
  batch_ids: string[];
  actual_cost_usd?: number | string | null;
  actual_usage?: Record<string, any> | null;
}

export async function fetchRun(db: Db, id: string): Promise<RunRow | null> {
  const { data, error } = await db.from('rt_runs').select('*').eq('id', id);
  if (error) throw new Error(`read rt_runs failed: ${error.message}`);
  const r = ((data ?? []) as unknown as RunRow[])[0];
  return r ? { ...r, batch_ids: r.batch_ids ?? [] } : null;
}

// ---- estimate -------------------------------------------------------------------------------------------------------

export interface EstimateOptions {
  client: Anthropic | null;
  dryRun: boolean;
  budgetUsd: number | undefined;
  /** 'openai': no token-count call exists on that path, so the input is always counted as characters / 3.5 (never an API call). Default 'anthropic'. */
  provider?: 'anthropic' | 'openai';
}

export interface EstimateOutcome {
  est: StageEstimate;
  items: EstItem[];
  fingerprint: string;
  promptTokensByKey: Record<string, number>;
  tokenMethod: string;
  budget: BudgetCheck;
}

export async function estimateRun(ctx: EngineCtx, def: StageDef, o: EstimateOptions): Promise<EstimateOutcome> {
  const useApi = o.client !== null && !o.dryRun && o.provider !== 'openai';
  const lines: string[] = [];
  const items: EstItem[] = [];
  let pending: BuiltRequest[] = [];
  const drain = async () => {
    const batch = pending;
    pending = [];
    const counted = await Promise.all(batch.map(async (r) => (useApi ? countPromptTokens(o.client!, r.params) : approxTokens(JSON.stringify(r.params.system).length + String(r.params.messages[0].content).length))));
    batch.forEach((r, i) => items.push({ key: r.key, person_code: r.person_code, promptTokens: counted[i], outputTokens: r.expectedOutputTokens, maxTokens: r.maxTokens, words: r.words }));
  };
  for await (const r of def.build()) {
    lines.push(r.line);
    pending.push(r);
    if (pending.length >= 8) await drain();
  }
  await drain();
  if (items.length === 0) throw new EngineError('no requests could be built (nothing to estimate)');
  // a stage that asks an answer again for its content (S4) keeps every retry priced at its max_tokens even at the cap
  const est = estimateItems(def.model, items, def.maxTokens, MAX_TOKENS_CAP, def.retryableAnswers !== undefined);
  if (est.oversize.length) {
    throw new BudgetRefusal(
      `${est.oversize.length} request(s) have a prompt over the long-context guard of the price table (src/lib/ai/pricing.ts has no long-context tier): ` +
      `${est.oversize.slice(0, 10).join(', ')}${est.oversize.length > 10 ? ', ...' : ''}. Decide how to handle them before any spend.`,
    );
  }
  const committed = await committedSpendUsd(ctx.db, def.runId);
  const budget = checkBudget(est, o.budgetUsd, committed);
  const tokenMethod = useApi ? `countTokens on all ${items.length} requests (free endpoint, no spend)`
    : o.provider === 'openai' ? `characters / 3.5 approximation, no API call (OpenAI path: no token-count call; this overstates the input a little, and OpenAI's own prompt caching can only lower the bill)`
    : `characters / 3.5 approximation, no API call (${o.dryRun ? '--dry-run' : 'no client'})`;
  return {
    est, items, fingerprint: fingerprint(lines), tokenMethod, budget,
    promptTokensByKey: Object.fromEntries(items.map((i) => [i.key, i.promptTokens])),
  };
}

export function estimateLines(def: Pick<StageDef, 'stage' | 'runId' | 'model' | 'effort' | 'maxTokens'>, e: EstimateOutcome): string[] {
  const s = e.est;
  const out = [
    `ESTIMATE ${def.stage} run=${def.runId}`,
    `  ${def.model} effort=${def.effort}: ${s.requests} requests, ${s.inputTokens.toLocaleString('en-US')} input tokens (mean ${Math.round(s.meanPromptTokens).toLocaleString('en-US')}/request), ` +
      `${s.outputTokens.toLocaleString('en-US')} assumed output tokens incl. reasoning (${Math.round(s.outputTokens / Math.max(1, s.requests))}/request)`,
    `  expected cost ${formatUsd(s.expectedUsd)} (batch prices, 50% discount, no cache); first-attempt worst case ${formatUsd(s.firstAttemptWorstUsd)} ` +
      `(every response at its own max_tokens: floor ${s.maxTokens.toLocaleString('en-US')}, sized up to ${MAX_TOKENS_CAP.toLocaleString('en-US')} from the expected output; ${s.maxTokensTotal.toLocaleString('en-US')} in total)`,
    `  retry allowance: ${s.retryAllowanceRequests} of ${s.requests} requests (${RETRY_SHARE_MAX * 100}% rounded up), each up to ${RT_MAX_ATTEMPTS - 1} retries at doubled max_tokens (up to ${MAX_TOKENS_CAP.toLocaleString('en-US')}), input paid again: worst case ${formatUsd(s.retryAllowanceWorstUsd)}; failures beyond the allowance are not retried (${RETRY_ALLOWANCE_EXHAUSTED})`,
    `  TOTAL WORST CASE ${formatUsd(s.totalWorstUsd)} = first attempts ${formatUsd(s.firstAttemptWorstUsd)} + retry allowance ${formatUsd(s.retryAllowanceWorstUsd)}; the run can be submitted only when this fits the cap`,
    `  token count: ${e.tokenMethod}`,
    `  cap ${formatUsd(e.budget.budgetUsd)}; study budget ${formatUsd(e.budget.studyBudgetUsd)}, ${formatUsd(e.budget.committedUsd)} committed by other runs, ${formatUsd(e.budget.remainingStudyUsd)} left`,
  ];
  if (s.overCap.length) {
    out.push(
      `  WARNING: ${s.overCap.length} request(s) have an expected output above the per-request cap of ${MAX_TOKENS_CAP.toLocaleString('en-US')} tokens and are expected to be truncated ` +
      `(their output is counted at the cap): ${s.overCap.slice(0, 10).join(', ')}${s.overCap.length > 10 ? ', ...' : ''}`,
    );
  }
  return out;
}

// ---- recording the estimate -----------------------------------------------------------------------------------------

export interface RecordInput {
  def: StageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  outcome: EstimateOutcome;
  budgetUsd: number;
  script: string;
  gitSha: string | null;
  extraEstimate?: Record<string, unknown>;
}

export async function recordEstimate(ctx: EngineCtx, r: RecordInput): Promise<'inserted' | 'same'> {
  const e = r.outcome;
  const estimate = {
    fingerprint: e.fingerprint, token_method: e.tokenMethod, expected_usd: e.est.expectedUsd, first_attempt_worst_usd: e.est.firstAttemptWorstUsd, retry_allowance_requests: e.est.retryAllowanceRequests, retry_allowance_worst_usd: e.est.retryAllowanceWorstUsd, retry_share_max: RETRY_SHARE_MAX, retry_order_seed: RETRY_ORDER_SEED, total_worst_usd: e.est.totalWorstUsd,
    requests: e.est.requests, input_tokens: e.est.inputTokens, assumed_output_tokens: e.est.outputTokens, max_tokens: e.est.maxTokens, max_tokens_total: e.est.maxTokensTotal,
    over_cap_requests: e.est.overCap.length,
    max_attempts: RT_MAX_ATTEMPTS, prompt_tokens_by_key: e.promptTokensByKey, output_assumption: 'assumed (lib/config.ts OUTPUT_ASSUMPTION); replace with pilot actuals',
    ...(r.extraEstimate ?? {}),
  };
  const prev = await fetchRun(ctx.db, r.def.runId);
  if (prev) {
    if (prev.estimate?.fingerprint === e.fingerprint && Number(prev.budget_usd) === r.budgetUsd) return 'same';
    throw new EngineError(`run ${r.def.runId} is already recorded with different requests or a different cap (status "${prev.status}"); a run row cannot be changed, use a new --run-id`);
  }
  await rtInsert(ctx.db, 'rt_runs', {
    id: r.def.runId, stage: r.def.stage, scope: r.scope, snapshot_run_id: r.snapshotRunId, status: 'estimated',
    model: r.def.model, effort: r.def.effort, params: r.params, estimate, estimated_cost_usd: e.est.expectedUsd, budget_usd: r.budgetUsd,
    script: r.script, git_sha: r.gitSha,
  }, { validateRefs: false });
  return 'inserted';
}

// ---- state of a run ---------------------------------------------------------------------------------------------------

export interface RawRef {
  id: number;
  custom_id: string;
  attempt: number;
  batch_id: string | null;
  result_type: 'succeeded' | 'errored' | 'canceled' | 'expired';
  stop_reason: string | null;
  err_type: string | null;
  err_status: string | number | null;
  usage: Record<string, unknown> | null;
  model_version: string | null;
}

export async function fetchRawRefs(db: Db, runId: string): Promise<RawRef[]> {
  return selectAllKeyset<RawRef & Record<string, unknown>>(
    db, 'rt_raw_responses',
    'id, custom_id, attempt, batch_id, result_type, model_version, stop_reason:response->>stop_reason, err_type:response->error->error->>type, err_status:response->>status, usage:response->usage',
    'id', (q) => q.eq('run_id', runId),
  );
}

export interface KeyState {
  last: RawRef;
  /** Highest attempt number made (billed or not). */
  maxAttempt: number;
  /** Billed responses that were cut off at max_tokens (each doubles the next max_tokens). */
  truncated: number;
  /** Billed responses so far (result_type succeeded). At most RT_MAX_ATTEMPTS per request. */
  billed: number;
  /** Lowest attempt number of a billed response. */
  firstBilled: number | null;
  /** The request has a repair attempt (billed or not): it is never repaired again, and a repair attempt is not on the retry allowance. */
  repaired: boolean;
}

/** The request is on the retry allowance once it has an attempt after its first billed one. */
function onAllowance(s: KeyState): boolean {
  return s.firstBilled !== null && s.maxAttempt > s.firstBilled;
}

/** Retries that use the allowance: not a request whose only later attempts are repair attempts (those are outside it, with their own cap). */
function usesAllowance(s: KeyState): boolean {
  return onAllowance(s) && !s.repaired;
}

function keyStates(refs: readonly RawRef[], runId: string): Map<string, KeyState> {
  const by = new Map<string, KeyState>();
  for (const r of refs) {
    const p = parseCustomId(r.custom_id, runId);
    let s = by.get(p.key);
    if (!s) by.set(p.key, (s = { last: r, maxAttempt: p.attempt, truncated: 0, billed: 0, firstBilled: null, repaired: false }));
    if (p.attempt >= s.maxAttempt) { s.maxAttempt = p.attempt; s.last = r; }
    if (p.pass === REPAIR_PASS_TAG) s.repaired = true;
    if (r.result_type === 'succeeded') {
      s.billed++;
      if (s.firstBilled === null || p.attempt < s.firstBilled) s.firstBilled = p.attempt;
      if (r.stop_reason === 'max_tokens') s.truncated++;
    }
  }
  return by;
}

/** For every response: how many billed responses of its request there are up to and including it (by attempt number). */
function billedUpTo(refs: readonly RawRef[], runId: string): Map<string, number> {
  const byKey = new Map<string, Array<{ id: string; attempt: number; billed: boolean }>>();
  for (const r of refs) {
    const p = parseCustomId(r.custom_id, runId);
    (byKey.get(p.key) ?? byKey.set(p.key, []).get(p.key)!).push({ id: r.custom_id, attempt: p.attempt, billed: r.result_type === 'succeeded' });
  }
  const out = new Map<string, number>();
  for (const list of byKey.values()) {
    let n = 0;
    for (const x of list.sort((a, b) => a.attempt - b.attempt)) { if (x.billed) n++; out.set(x.id, n); }
  }
  return out;
}

/**
 * What to do with one stored response. `attempt` is the attempt number (billed or not), `billedCount` the number of billed
 * responses of the request up to and including this one.
 *  - a BILLED truncation is retried (max_tokens doubled) until RT_MAX_ATTEMPTS billed responses have been made;
 *  - an UNBILLED failure (expired, canceled, transient error without usage) is retried freely, up to RT_MAX_UNBILLED_ATTEMPTS attempts
 *    in all, then it fails with UNBILLED_ATTEMPTS_EXHAUSTED (it cost nothing, so it does not use the retry allowance);
 *  - a response truncated when it already had the output cap fails (a retry could not help).
 */
export function outcomeOf(r: RawRef, attempt: number, billedCount: number = r.result_type === 'succeeded' ? 1 : 0) {
  const status = r.err_status === null || r.err_status === undefined || r.err_status === '' ? null : Number(r.err_status);
  const input = { resultType: r.result_type, stopReason: r.stop_reason, errorType: r.err_type, errorStatus: Number.isFinite(status) ? status : null };
  if (r.result_type === 'succeeded') {
    // A repair attempt had the output cap (REPAIR_MAX_TOKENS): cut off again means truncated at the cap, final, never retried further.
    if (r.stop_reason === 'max_tokens' && isRepairCustomId(r.custom_id)) return { action: 'invalid' as const, error: TRUNCATED_AT_CAP_ERROR };
    const o = classifyOutcome({ ...input, attempt: billedCount }, RT_MAX_ATTEMPTS);
    if (o.action === 'retry' && r.stop_reason === 'max_tokens' && outputTokensOf(r) >= MAX_TOKENS_CAP) {
      return { action: 'invalid' as const, error: TRUNCATED_AT_CAP_ERROR };
    }
    return o;
  }
  const o = classifyOutcome({ ...input, attempt }, RT_MAX_UNBILLED_ATTEMPTS);
  if (o.action === 'invalid' && /_after_\d+_attempts$/.test(o.error)) return { action: 'invalid' as const, error: UNBILLED_ATTEMPTS_EXHAUSTED };
  return o;
}

type Want = 'none' | 'free' | 'continuing' | 'candidate';

/**
 * Does this request want another attempt, and what does it cost the allowance?
 *  free        its last attempt was not billed: retried without using the allowance
 *  continuing  already on the allowance (it has retried after a billed failure): keeps going
 *  candidate   its FIRST billed attempt failed (truncated, or an answer the stage marks retryable): needs allowance room
 * A response that already has a row although it is retryable carries a "not retried" marker row: final.
 */
function wantOf(key: string, s: KeyState, contentRetry: ReadonlySet<string>, counts: ReadonlyMap<number, number>): Want {
  const o = outcomeOf(s.last, s.maxAttempt, s.billed);
  if (o.action === 'retry') {
    if ((counts.get(s.last.id) ?? 0) > 0) return 'none';
    if (s.last.result_type !== 'succeeded') return onAllowance(s) ? 'continuing' : 'free';
    return onAllowance(s) ? 'continuing' : 'candidate';
  }
  if (o.action === 'answers' && contentRetry.has(`${key}|${s.maxAttempt}`) && s.billed < RT_MAX_ATTEMPTS) return onAllowance(s) ? 'continuing' : 'candidate';
  return 'none';
}

interface RetryPlan { allowed: string[]; exhausted: string[]; retried: number }

/** Which requests are retried now and which are beyond the allowance (pure; the seeded order is recorded in rt_runs.params). */
export function planRetries(i: { keys: readonly string[]; states: ReadonlyMap<string, KeyState>; contentRetry: ContentRetry; counts: ReadonlyMap<number, number>; allowance: number; seed: string; claimed?: ReadonlySet<string> }): RetryPlan {
  const free: string[] = [];
  const needs: RetryNeed[] = [];
  let retried = 0;
  for (const key of i.keys) {
    const s = i.states.get(key);
    if (!s) continue;
    if (usesAllowance(s)) retried++;
    // A request the run's repair has claimed (recorded repair estimate, not repaired yet) is the repair's to re-submit, at 64,000: it is neither
    // retried here (that would pay for it twice) nor marked as beyond the allowance.
    if (i.claimed?.has(key) && !s.repaired) continue;
    const w = wantOf(key, s, i.contentRetry, i.counts);
    if (w === 'free') free.push(key);
    else if (w === 'continuing') needs.push({ key, maxAttempt: 2 });
    else if (w === 'candidate') needs.push({ key, maxAttempt: 1, ...(i.contentRetry.low?.has(`${key}|${s.maxAttempt}`) ? { low: true } : {}) });
  }
  const a = allocateRetries(needs, retried, i.allowance, i.seed);
  const order = new Map(i.keys.map((k, n) => [k, n]));
  return { allowed: [...free, ...a.allowed].sort((x, y) => order.get(x)! - order.get(y)!), exhausted: a.exhausted, retried };
}

/** Marks requests as not retried: a failed row for an API-level failure, the stage's own marker for a stored answer. Idempotent. */
async function markNotRetried(def: StageDef, states: ReadonlyMap<string, KeyState>, counts: ReadonlyMap<number, number>, keys: readonly string[], reason: string): Promise<void> {
  for (const key of keys) {
    const s = states.get(key)!;
    const apiLevel = outcomeOf(s.last, s.maxAttempt, s.billed).action === 'retry';
    if (apiLevel) {
      if ((counts.get(s.last.id) ?? 0) === 0) await def.store({ key, attempt: s.maxAttempt, rawId: s.last.id, modelVersion: s.last.model_version, message: null, failure: reason });
    } else if (def.markNotRetried) {
      await def.markNotRetried({ key, attempt: s.maxAttempt, rawId: s.last.id, modelVersion: s.last.model_version, reason });
    }
  }
}

function outputTokensOf(r: Pick<RawRef, 'usage'>): number {
  const n = Number((r.usage as { output_tokens?: unknown } | null)?.output_tokens);
  return Number.isFinite(n) ? n : 0;
}

export function spentUsd(model: string, refs: readonly RawRef[]): number {
  const t = emptyTotals();
  for (const r of refs) if (r.usage) addUsageTotals(t, model, r.usage);
  return t.costUsd;
}

// ---- repair of truncated requests (S2 pilot, one time) -----------------------------------------------------------------

/** Output tokens a response billed (0 when unknown). */
function priorOutputTokens(r: RawRef): number {
  return outputTokensOf(r);
}

export interface RepairSelection {
  /** Requests to re-submit: latest attempt stop_reason max_tokens with output (= its max_tokens) below the cap, not repaired before, a billed attempt left. */
  targets: string[];
  /** Truncated below the cap but already repaired once: refused (a repair is made once per request). */
  alreadyRepaired: string[];
  /** Truncated below the cap but with RT_MAX_ATTEMPTS billed attempts already: a repair would be a fourth billed attempt, refused. */
  noAttemptsLeft: string[];
  overrides: Map<string, Overrides>;
}

/**
 * Which requests `--repair-truncated` may re-submit (pure). ONLY those whose LATEST attempt ended with stop_reason max_tokens at less than
 * the output cap (a truncated response used exactly its max_tokens, so billed output tokens below MAX_TOKENS_CAP means max_tokens below it),
 * that have no repair attempt yet, and that have a billed attempt left. Everything else is never touched, whatever else is wrong with it.
 */
export function selectRepairTargets(keys: readonly string[], states: ReadonlyMap<string, KeyState>): RepairSelection {
  const out: RepairSelection = { targets: [], alreadyRepaired: [], noAttemptsLeft: [], overrides: new Map() };
  for (const key of keys) {
    const s = states.get(key);
    if (!s) continue;
    const truncatedBelowCap = s.last.result_type === 'succeeded' && s.last.stop_reason === 'max_tokens' && priorOutputTokens(s.last) < MAX_TOKENS_CAP;
    if (!truncatedBelowCap && !s.repaired) continue;
    if (s.repaired) { if (truncatedBelowCap) out.alreadyRepaired.push(key); continue; }
    if (s.billed >= RT_MAX_ATTEMPTS) { out.noAttemptsLeft.push(key); continue; }
    out.targets.push(key);
    out.overrides.set(key, { attempt: s.maxAttempt + 1, raises: s.truncated, maxTokens: REPAIR_MAX_TOKENS, repair: true });
  }
  return out;
}

export interface RepairRecord {
  id: string;
  status: string;
  budgetUsd: number;
  keys: string[];
  row: RunRow;
}

/** The recorded repair of a run (its `<run>-repair` rt_runs row), or null. */
export async function fetchRepairRecord(db: Db, runId: string): Promise<RepairRecord | null> {
  // A run whose repair id would be too long can never have a repair record (recordRepairEstimate asserts the id), so it has none.
  const repairId = `${runId}${REPAIR_RUN_SUFFIX}`;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(repairId)) return null;
  const row = await fetchRun(db, repairRunIdOf(runId));
  if (!row) return null;
  const keys = (row.params?.repair as { keys?: string[] } | undefined)?.keys;
  if (!Array.isArray(keys)) throw new EngineError(`rt_runs ${row.id} records no repair keys; refusing`);
  return { id: row.id, status: row.status, budgetUsd: Number(row.budget_usd), keys, row };
}

/** Keys the run's repair has claimed: a repair estimate is recorded and the repair is not finished or abandoned (status failed / canceled). */
async function repairClaims(db: Db, runId: string): Promise<ReadonlySet<string>> {
  const rec = await fetchRepairRecord(db, runId);
  if (!rec || ['failed', 'canceled', 'completed'].includes(rec.status)) return new Set();
  return new Set(rec.keys);
}

/** The repair is the one-time repair of a PILOT run: refuses a run of any other scope. */
function assertRepairable(run: Pick<RunRow, 'id' | 'scope'>): void {
  if (run.scope !== 'pilot') throw new BudgetRefusal(`run ${run.id} is not a pilot-scope run (scope ${run.scope === null ? 'NULL' : `"${run.scope}"`}); --repair-truncated is the one-time repair of the S2 pilot only`);
}

export interface RepairEstimateOutcome extends EstimateOutcome {
  selection: RepairSelection;
  /** Repair attempts of the run so far: the spend before this repair. */
  spentUsd: number;
  attempts: Record<string, number>;
}

/**
 * ESTIMATE of the repair: rebuilds every request of the run (transcript hashes verified, fingerprint compared with the run's own estimate),
 * counts the input tokens of the requests to repair, and prices each at its input + REPAIR_MAX_TOKENS of output (batch prices). The worst case
 * must fit the cap and the whole-study budget together with what every other run commits (the run's own row is counted in `committed`, since
 * the repair is a separate row). Reads only.
 */
export async function estimateRepair(ctx: EngineCtx, def: StageDef, run: RunRow, o: EstimateOptions): Promise<RepairEstimateOutcome> {
  assertNotReparse(run, 'an S2 repair estimate');
  assertRepairable(run);
  if (!run.estimate?.fingerprint) throw new BudgetRefusal(`run ${run.id} has no stored estimate; nothing to repair`);
  if (!SUBMITTABLE.includes(run.status)) throw new EngineError(`run ${run.id} has status "${run.status}"; a repair needs a run that is still open (${SUBMITTABLE.join(', ')})`);
  const useApi = o.client !== null && !o.dryRun;
  const refs = await fetchRawRefs(ctx.db, run.id);
  const states = keyStates(refs, run.id);
  const sel = selectRepairTargets(def.keys, states);
  if (sel.alreadyRepaired.length) throw new BudgetRefusal(`${sel.alreadyRepaired.length} truncated request(s) already have a repair attempt (${sel.alreadyRepaired.slice(0, 5).join(', ')}${sel.alreadyRepaired.length > 5 ? ', ...' : ''}); a request is repaired once`);
  if (sel.targets.length === 0) throw new EngineError(`run ${run.id}: no request has a latest attempt cut off at max_tokens below ${MAX_TOKENS_CAP.toLocaleString('en-US')}; nothing to repair`);
  const want = new Set(sel.targets);
  const lines: string[] = [];
  const repairLines: string[] = [];
  const items: EstItem[] = [];
  let pending: BuiltRequest[] = [];
  const attempts: Record<string, number> = {};
  const drain = async () => {
    const batch = pending;
    pending = [];
    const counted = await Promise.all(batch.map(async (r) => (useApi ? countPromptTokens(o.client!, r.params) : approxTokens(JSON.stringify(r.params.system).length + String(r.params.messages[0].content).length))));
    batch.forEach((r, i) => {
      // expected: the model's assumption, but never less than what the truncated attempt already produced
      const expected = Math.max(r.expectedOutputTokens, priorOutputTokens(states.get(r.key)!.last));
      items.push({ key: r.key, person_code: r.person_code, promptTokens: counted[i], outputTokens: expected, maxTokens: r.maxTokens, words: r.words });
    });
  };
  for await (const r of def.build(sel.overrides)) {
    lines.push(r.line);
    if (!want.has(r.key)) continue;
    repairLines.push(`${r.line}|repair|attempt=${r.attempt}|max_tokens=${r.maxTokens}`);
    attempts[r.key] = r.attempt;
    pending.push(r);
    if (pending.length >= 8) await drain();
  }
  await drain();
  if (fingerprint(lines) !== run.estimate.fingerprint) throw new BudgetRefusal(`the requests of ${run.id} changed since its estimate (fingerprint mismatch: transcripts, prompt, model or settings differ); not repairing`);
  const est = estimateRepairItems(def.model, items, REPAIR_MAX_TOKENS);
  if (est.oversize.length) throw new BudgetRefusal(`${est.oversize.length} request(s) have a prompt over the long-context guard of the price table: ${est.oversize.slice(0, 10).join(', ')}. Decide before any spend.`);
  const committed = await committedSpendUsd(ctx.db, repairRunIdOf(run.id));
  const budget = checkBudget(est, o.budgetUsd, committed);
  const tokenMethod = useApi ? `countTokens on all ${items.length} repair requests (free endpoint, no spend)` : `characters / 3.5 approximation, no API call (${o.dryRun ? '--dry-run' : 'no client'})`;
  return {
    est, items, fingerprint: fingerprint(repairLines), tokenMethod, budget, selection: sel, attempts,
    spentUsd: spentUsd(def.model, refs), promptTokensByKey: Object.fromEntries(items.map((i) => [i.key, i.promptTokens])),
  };
}

export function repairEstimateLines(def: Pick<StageDef, 'stage' | 'runId' | 'model' | 'effort'>, e: RepairEstimateOutcome): string[] {
  const s = e.est;
  const out = [
    `REPAIR ESTIMATE ${def.stage} run=${def.runId} (record ${repairRunIdOf(def.runId)}); one-time re-submission of truncated requests`,
    `  ${def.model} effort=${def.effort}: ${s.requests} requests (latest attempt cut off at max_tokens below ${MAX_TOKENS_CAP.toLocaleString('en-US')}), each re-submitted ONCE as a new attempt at max_tokens ${REPAIR_MAX_TOKENS.toLocaleString('en-US')}`,
    `  ${s.inputTokens.toLocaleString('en-US')} input tokens (mean ${Math.round(s.meanPromptTokens).toLocaleString('en-US')}/request), ${s.outputTokens.toLocaleString('en-US')} assumed output tokens (the larger of the stage assumption and what the cut-off attempt produced)`,
    `  expected cost ${formatUsd(s.expectedUsd)} (batch prices, 50% discount, no cache)`,
    `  TOTAL WORST CASE ${formatUsd(s.totalWorstUsd)} = every response at ${REPAIR_MAX_TOKENS.toLocaleString('en-US')} output tokens + its input; no retries (a repair cut off again is excluded as ${TRUNCATED_AT_CAP_ERROR}); the repair can be submitted only when this fits the cap`,
    `  the run has spent ${formatUsd(e.spentUsd)} so far; worst case of the run after the repair ${formatUsd(e.spentUsd + s.totalWorstUsd)}`,
    `  token count: ${e.tokenMethod}`,
    `  cap ${formatUsd(e.budget.budgetUsd)}; study budget ${formatUsd(e.budget.studyBudgetUsd)}, ${formatUsd(e.budget.committedUsd)} committed by other runs (this run's own commitment included), ${formatUsd(e.budget.remainingStudyUsd)} left`,
  ];
  return out;
}

/** Records the repair estimate as its own rt_runs row (`<run>-repair`, status 'estimated'). Idempotent for the same requests and cap. */
export async function recordRepairEstimate(ctx: EngineCtx, r: { def: StageDef; run: RunRow; outcome: RepairEstimateOutcome; budgetUsd: number; script: string; gitSha: string | null }): Promise<'inserted' | 'same'> {
  const e = r.outcome;
  const id = repairRunIdOf(r.run.id);
  const keys = [...e.selection.targets].sort();
  const estimate = {
    fingerprint: e.fingerprint, token_method: e.tokenMethod, expected_usd: e.est.expectedUsd, first_attempt_worst_usd: e.est.firstAttemptWorstUsd,
    retry_allowance_requests: 0, retry_allowance_worst_usd: 0, total_worst_usd: e.est.totalWorstUsd, requests: e.est.requests, input_tokens: e.est.inputTokens,
    assumed_output_tokens: e.est.outputTokens, max_tokens: REPAIR_MAX_TOKENS, max_tokens_total: e.est.maxTokensTotal, prompt_tokens_by_key: e.promptTokensByKey,
    run_spent_usd_at_estimate: e.spentUsd, max_attempts: RT_MAX_ATTEMPTS,
    output_assumption: 'larger of lib/config.ts OUTPUT_ASSUMPTION and the output of the cut-off attempt',
  };
  const prev = await fetchRun(ctx.db, id);
  if (prev) {
    if (prev.status === 'canceled') throw new EngineError(`repair ${id} was canceled; a run row cannot be changed or re-estimated under this run id (the owner decides how to proceed)`);
    if (prev.estimate?.fingerprint === e.fingerprint && Number(prev.budget_usd) === r.budgetUsd) return 'same';
    throw new EngineError(`repair ${id} is already recorded with different requests or a different cap (status "${prev.status}"); a run row cannot be changed`);
  }
  await rtInsert(ctx.db, 'rt_runs', {
    id, stage: r.def.stage, scope: r.run.scope, snapshot_run_id: r.run.snapshot_run_id, status: 'estimated', model: r.def.model, effort: r.def.effort,
    params: {
      repair_of: r.run.id, mode: r.run.params?.mode ?? null,
      repair: {
        pass: REPAIR_PASS_TAG, max_tokens: REPAIR_MAX_TOKENS, keys, attempts: e.attempts, run_estimate_fingerprint: r.run.estimate!.fingerprint,
        selection: 'latest attempt stop_reason max_tokens with output below the cap, no repair attempt yet, fewer than RT_MAX_ATTEMPTS billed attempts',
      },
    },
    estimate, estimated_cost_usd: e.est.expectedUsd, budget_usd: r.budgetUsd, script: r.script, git_sha: r.gitSha,
  }, { validateRefs: false });
  return 'inserted';
}

/**
 * SUBMIT of the repair. Every gate of an ordinary submit applies (cap equal to the recorded cap, worst case within the cap, cap within the study
 * budget with every other run's commitment, no other submit in flight, pending markers settled, every earlier batch collected, transcripts and
 * prompt unchanged), plus: the recorded repair estimate must exist, be unsubmitted, and match the requests to repair NOW exactly (so a second
 * repair of a request is impossible: after the first one the selection no longer contains it).
 */
export async function submitRepair(ctx: EngineCtx, def: StageDef, run: RunRow, o: SubmitOptions): Promise<{ batches: number; requests: number }> {
  assertNotReparse(run, 'an S2 repair submit');
  if (o.budgetUsd === undefined) throw new BudgetRefusal('Refusing to spend: --submit needs --budget-usd <cap> equal to the cap of the repair estimate');
  assertRepairable(run);
  let rec = await fetchRepairRecord(ctx.db, run.id);
  if (!rec) throw new BudgetRefusal(`Refusing to spend: no repair estimate recorded for ${run.id} (${repairRunIdOf(run.id)}); run --estimate --repair-truncated first`);
  const unsubmitted = (r: RepairRecord) => r.status === 'estimated' && realBatchIds(r.row.batch_ids ?? []).length === 0 && unresolvedMarkers(r.row.batch_ids ?? []).length === 0;
  // a record left "submitting" by a crash is reconciled below (after the run's own pending markers are settled); anything else submitted or closed is final
  if (!unsubmitted(rec) && rec.status !== 'submitting') {
    throw new BudgetRefusal(`Refusing to spend: the repair of ${run.id} is already submitted or finished (record ${rec.id} has status "${rec.status}"); a request is repaired once`);
  }
  if (!SUBMITTABLE.includes(run.status)) throw new BudgetRefusal(`Refusing to spend: run ${run.id} has status "${run.status}"`);
  if (!run.estimate?.fingerprint) throw new BudgetRefusal(`Refusing to spend: run ${run.id} has no stored estimate`);
  if (rec.row.params?.repair && (rec.row.params.repair as { run_estimate_fingerprint?: string }).run_estimate_fingerprint !== run.estimate.fingerprint) {
    throw new BudgetRefusal(`Refusing to spend: the repair estimate ${rec.id} was made for a different estimate of ${run.id}`);
  }
  const committed = await committedSpendUsd(ctx.db, rec.id);
  const worstRecorded = rec.row.estimate?.total_worst_usd;
  assertSubmitGate({
    capUsd: o.budgetUsd, recordedCapUsd: rec.budgetUsd, committedOthersUsd: committed,
    worstCaseUsd: worstRecorded === undefined || worstRecorded === null ? null : Number(worstRecorded),
  });
  await assertNoConcurrentSubmit(ctx, run.id);
  await settlePending(ctx, def, o.adoptBatch);
  await reconcileRepairRecord(ctx, run.id);
  rec = (await fetchRepairRecord(ctx.db, run.id))!;
  if (!unsubmitted(rec)) {
    throw new BudgetRefusal(`Refusing to spend: the repair of ${run.id} is already submitted or in flight (record ${rec.id} has status "${rec.status}"); run --resume to collect and reconcile it; a request is repaired once`);
  }
  const fresh = (await fetchRun(ctx.db, run.id))!;
  const refs = await fetchRawRefs(ctx.db, run.id);
  const progress = await batchProgress(ctx.makeClient(), realBatchIds(fresh.batch_ids), refs);
  const uncollected = progress.filter((p) => !p.ended || p.stored !== p.total).map((p) => p.batchId);
  if (uncollected.length) throw new EngineError(`batch ${uncollected.join(', ')} of run ${run.id} has not been fully collected yet; run --resume first (nothing was sent)`);

  const states = keyStates(refs, run.id);
  const sel = selectRepairTargets(def.keys, states);
  const already = rec.keys.filter((k) => states.get(k)?.repaired);
  if (already.length) throw new BudgetRefusal(`Refusing to spend: ${already.length} request(s) of the recorded repair already have a repair attempt (${already.slice(0, 5).join(', ')}${already.length > 5 ? ', ...' : ''}); a request is repaired once`);
  const now = [...sel.targets].sort();
  if (now.length !== rec.keys.length || now.some((k, i) => k !== [...rec.keys].sort()[i])) {
    throw new BudgetRefusal(`Refusing to spend: the requests to repair now (${now.length}) differ from the recorded repair estimate (${rec.keys.length}); re-run --estimate --repair-truncated (a repair estimate is recorded once, use the existing record only while nothing changed)`);
  }
  const lines: string[] = [];
  const repairLines: string[] = [];
  const want = new Set(sel.targets);
  const built: Array<{ key: string; attempt: number; maxTokens: number; req: BatchRequest; size: number }> = [];
  for await (const r of def.build(sel.overrides)) {
    lines.push(r.line);
    if (!want.has(r.key)) continue;
    if (!r.repair || r.maxTokens !== REPAIR_MAX_TOKENS) throw new Error(`internal: repair request for ${r.key} is not at ${REPAIR_MAX_TOKENS} max_tokens`);
    repairLines.push(`${r.line}|repair|attempt=${r.attempt}|max_tokens=${r.maxTokens}`);
    const size = Buffer.byteLength(JSON.stringify(r.params.system ?? '')) + Buffer.byteLength(String(r.params.messages[0].content)) + 2000;
    built.push({ key: r.key, attempt: r.attempt, maxTokens: r.maxTokens, req: { custom_id: customIdFor(def, r.key, r.attempt, true), params: r.params as BatchRequest['params'] }, size });
  }
  if (fingerprint(lines) !== run.estimate.fingerprint) throw new BudgetRefusal(`Refusing to spend: the requests changed since the estimate for ${run.id} (fingerprint mismatch: transcripts, prompt, model or settings differ)`);
  if (fingerprint(repairLines) !== rec.row.estimate?.fingerprint) throw new BudgetRefusal(`Refusing to spend: the repair requests differ from the recorded repair estimate ${rec.id} (fingerprint mismatch); re-run --estimate --repair-truncated`);
  const worst = queuedRetriesWorstUsd(def.model, built.map((b) => ({ key: b.key, maxTokens: b.maxTokens })), rec.row.estimate?.prompt_tokens_by_key ?? {});
  assertRetryBudget({ capUsd: o.budgetUsd, spentUsd: 0, queuedWorstUsd: worst, committedOthersUsd: committed, studyBudgetUsd: STUDY_BUDGET_USD });

  const chunks = chunkBuilt(built);
  await ensureStagePrompt(ctx.db, def.prompt);
  ctx.log(`  ${run.id}: submitting ${built.length} REPAIR requests (max_tokens ${REPAIR_MAX_TOKENS.toLocaleString('en-US')}) in ${chunks.length} batch(es); record ${rec.id}`);
  const client = ctx.makeClient();
  let status = fresh.status;
  for (const chunk of chunks) {
    await assertNoConcurrentSubmit(ctx, run.id);
    assertSubmitGate({ capUsd: o.budgetUsd, recordedCapUsd: rec.budgetUsd, committedOthersUsd: await committedSpendUsd(ctx.db, rec.id), worstCaseUsd: Number(worstRecorded) });
    const r = await createBatchGuarded(ctx, client, run.id, status, chunk, rec);
    status = 'submitted';
    ctx.log(`  ${run.id}: repair batch ${r.batchId} created with ${chunk.length} requests`);
  }
  return { batches: chunks.length, requests: built.length };
}

/**
 * Creates one batch through submitGuarded. When the chunk holds repair requests, the repair record gets its OWN pending marker (and status
 * 'submitting') BEFORE the batch is created, so a crash between the creation and the update that records the batch id still counts the repair's
 * cap as committed (runCommitmentUsd counts an unresolved marker); `reconcileRepairRecord` (run on --resume and before any submit) later
 * resolves it from the run's own markers. The marker has the same request count and custom_id hash as the run's, which is how they are matched.
 */
async function createBatchGuarded(ctx: EngineCtx, client: Anthropic, runId: string, expectedStatus: string, chunk: BatchRequest[], rec: RepairRecord | null): Promise<{ batchId: string }> {
  const withRepair = rec !== null && chunk.some((q) => isRepairCustomId(q.custom_id));
  let recIds: string[] = [];
  let marker = '';
  if (withRepair) {
    const cur = (await fetchRun(ctx.db, rec!.id))!;
    recIds = cur.batch_ids ?? [];
    marker = makePendingMarker(chunk.map((q) => q.custom_id), ctx.now());
    const n = await rtUpdateRun(ctx.db, rec!.id, { status: 'submitting', batch_ids: [...recIds, marker] }, { ifStatus: cur.status });
    if (n === 0) throw new EngineError(`the repair record ${rec!.id} changed while submitting; nothing was sent (run --resume, then try again)`);
  }
  const r = await submitGuarded({ db: ctx.db, client, runId, expectedStatus, requests: chunk, now: ctx.now, sleep: ctx.sleep });
  if (withRepair) {
    const n = await rtUpdateRun(ctx.db, rec!.id, { status: 'submitted', batch_ids: [...recIds, marker, r.batchId] }, { ifStatus: 'submitting' });
    if (n === 0) throw new EngineError(`REPAIR BATCH ${r.batchId} CREATED (recorded on run ${runId}) but the repair record ${rec!.id} could not be updated; run --resume (it collects the batch and reconciles the record)`);
  }
  return { batchId: r.batchId };
}

/**
 * Resolves the repair record's pending markers from the run's own (the run's marker for the same chunk has the same request count and hash and is
 * followed by the real batch id once settled): the batch id (or a void marker) is copied after the record's marker. A record marker with no
 * counterpart on the run, older than the submit lock window, means the batch was never created (the run's marker is written first): it is voided.
 * Then the record's status follows its ids (submitted with a batch, estimated without). Idempotent; call after settlePending.
 */
export async function reconcileRepairRecord(ctx: EngineCtx, runId: string): Promise<boolean> {
  const rec = await fetchRepairRecord(ctx.db, runId);
  if (!rec || ['completed', 'failed', 'canceled'].includes(rec.status)) return false;
  const recIds = rec.row.batch_ids ?? [];
  const pending = unresolvedMarkers(recIds);
  if (pending.length === 0 && rec.status !== 'submitting') return false;
  const runIds = (await readRunState(ctx.db, runId)).batch_ids;
  let out = [...recIds];
  for (const m of pending) {
    const at = runIds.findIndex((e) => { const p = parsePendingMarker(e); return p !== null && p.nRequests === m.nRequests && p.sha12 === m.sha12; });
    let entry: string | null = null;
    if (at < 0) {
      if (ctx.now().getTime() - m.at.getTime() >= SUBMIT_LOCK_WINDOW_MS) entry = `void:${ctx.now().toISOString()}`;
    } else {
      const next = runIds[at + 1];
      if (next !== undefined && !next.startsWith('pending:')) entry = next;
    }
    if (entry === null || out.includes(entry)) continue;
    const i = out.indexOf(m.raw);
    out = [...out.slice(0, i + 1), entry, ...out.slice(i + 1)];
  }
  const left = unresolvedMarkers(out).length;
  const status = left > 0 ? rec.status : (realBatchIds(out).length > 0 ? 'submitted' : 'estimated');
  if (out.length === recIds.length && status === rec.status) return false;
  const n = await rtUpdateRun(ctx.db, rec.id, { batch_ids: out, status }, { ifStatus: rec.status });
  if (n === 0) throw new EngineError(`repair record ${rec.id} changed while reconciling; retry`);
  ctx.log(`  ${runId}: repair record ${rec.id} reconciled (status "${status}"${left ? `, ${left} marker(s) still unresolved` : ''})`);
  return true;
}

/**
 * `--repair-truncated --cancel`: abandons a recorded repair that has NOT been submitted (no batch, no pending marker), so no manual database edit is
 * needed. The record becomes 'canceled' (final: a run row cannot be changed or re-estimated), its claim on the waiting requests is released,
 * and it commits nothing. Refused once a batch exists or a submission is in flight.
 */
export async function cancelRepair(ctx: EngineCtx, run: RunRow): Promise<'canceled' | 'already_canceled'> {
  assertNotReparse(run, '--cancel');
  assertRepairable(run);
  const rec = await fetchRepairRecord(ctx.db, run.id);
  if (!rec) throw new EngineError(`no repair estimate is recorded for ${run.id} (${repairRunIdOf(run.id)}); nothing to cancel`);
  if (rec.status === 'canceled') return 'already_canceled';
  const ids = rec.row.batch_ids ?? [];
  if (rec.status !== 'estimated' || realBatchIds(ids).length > 0 || unresolvedMarkers(ids).length > 0) {
    throw new BudgetRefusal(`Refusing to cancel: the repair record ${rec.id} has status "${rec.status}" and holds ${realBatchIds(ids).length} batch(es) / ${unresolvedMarkers(ids).length} pending marker(s); only an unsubmitted repair can be canceled (collect with --resume)`);
  }
  const refs = await fetchRawRefs(ctx.db, run.id);
  if ([...keyStates(refs, run.id).values()].some((s) => s.repaired)) throw new BudgetRefusal(`Refusing to cancel: run ${run.id} already has repair attempts`);
  const n = await rtUpdateRun(ctx.db, rec.id, { status: 'canceled', finished_at: ctx.now().toISOString() }, { ifStatus: 'estimated' });
  if (n === 0) throw new EngineError(`repair record ${rec.id} changed while canceling; nothing was canceled`);
  return 'canceled';
}

/** Marks the repair record completed once every request it claimed has its repair attempt resolved (collected, not waiting for a free retry). */
async function settleRepairRecord(ctx: EngineCtx, def: StageDef, runId: string, refs: readonly RawRef[], states: ReadonlyMap<string, KeyState>, counts: ReadonlyMap<number, number>, allEnded: boolean): Promise<string | null> {
  const rec = await fetchRepairRecord(ctx.db, runId);
  if (!rec || ['completed', 'failed', 'canceled'].includes(rec.status) || !allEnded) return null;
  if (unresolvedMarkers(rec.row.batch_ids ?? []).length > 0) return null;
  // resolved = no answer left to wait for: the last response is final by its outcome, OR it already has a row (a request marked not retried,
  // e.g. retry_refused_by_cap, carries a failed row although its outcome is still "retry": the same rule as wantOf)
  const done = rec.keys.every((k) => {
    const s = states.get(k);
    return !!s && s.repaired && (outcomeOf(s.last, s.maxAttempt, s.billed).action !== 'retry' || (counts.get(s.last.id) ?? 0) > 0);
  });
  if (!done) return null;
  const repairRefs = refs.filter((r) => isRepairCustomId(r.custom_id));
  const totals = emptyTotals();
  for (const r of repairRefs) if (r.usage) addUsageTotals(totals, def.model, r.usage);
  // The repair's spend is part of the run's own actual cost (every raw response of the run is summed there); it is NOT counted again on the record.
  await rtUpdateRun(ctx.db, rec.id, {
    status: 'completed', finished_at: ctx.now().toISOString(), actual_cost_usd: 0,
    actual_usage: { ...totals, repair_cost_usd: totals.costUsd, counted_in_run: runId },
  }, { ifStatus: rec.status });
  return `repair ${rec.id} finished: ${repairRefs.length} repair responses, ${formatUsd(totals.costUsd)} (counted in the cost of run ${runId}, not on the record)`;
}

function chunkBuilt(sending: ReadonlyArray<{ req: BatchRequest; size: number }>): BatchRequest[][] {
  const limit = Math.floor(MAX_BYTES_PER_BATCH * 0.85);
  const chunks: BatchRequest[][] = [[]];
  let bytes = 0;
  for (const b of sending) {
    let cur = chunks[chunks.length - 1];
    if (cur.length > 0 && (cur.length >= MAX_REQUESTS_PER_BATCH || bytes + b.size > limit)) { chunks.push((cur = [])); bytes = 0; }
    cur.push(b.req);
    bytes += b.size;
  }
  return chunks;
}

// ---- submit -----------------------------------------------------------------------------------------------------------

export interface SubmitOptions {
  budgetUsd: number | undefined;
  adoptBatch?: string;
}

const SUBMITTABLE = ['estimated', 'submitting', 'submitted', 'collecting'];

export interface BatchProgress { batchId: string; ended: boolean; total: number; stored: number }

/**
 * For every recorded batch: has it ended, how many requests does it hold, how many of its results are already in
 * rt_raw_responses. A batch is fully stored only when it has ended and stored === total.
 */
export async function batchProgress(client: Anthropic, batchIds: readonly string[], refs: readonly RawRef[]): Promise<BatchProgress[]> {
  const out: BatchProgress[] = [];
  for (const batchId of batchIds) {
    const b = await client.messages.batches.retrieve(batchId);
    const c = b.request_counts;
    out.push({
      batchId, ended: b.processing_status === 'ended', total: c.succeeded + c.errored + c.expired + c.canceled + c.processing,
      stored: refs.filter((r) => r.batch_id === batchId).length,
    });
  }
  return out;
}

/** Settles any submission whose creation response was lost, before anything else (never auto-voids). */
export async function settlePending(ctx: EngineCtx, def: Pick<StageDef, 'runId'>, adoptBatchId?: string): Promise<void> {
  const state = await readRunState(ctx.db, def.runId);
  if (!adoptBatchId && unresolvedMarkers(state.batch_ids).length === 0) return;
  const res = await resolvePending({ db: ctx.db, client: ctx.makeClient(), runId: def.runId, adoptBatchId, poll: { intervalMs: ctx.pollMs, sleep: ctx.sleep } });
  for (const r of res) if (r.result === 'adopted') ctx.log(`  ${def.runId}: pending submission adopted batch ${r.batchId}`);
  const notFound = res.filter((r) => r.result !== 'adopted');
  if (notFound.length) {
    throw new EngineError(
      `run ${def.runId}: no batch found for pending marker ${notFound.map((r) => r.marker.raw).join(', ')}. Do NOT resubmit yet. ` +
      `Check the Anthropic console for a batch created around ${notFound[0].marker.iso} with ${notFound[0].marker.nRequests} requests; if one exists re-run with --adopt-batch <id>. ` +
      'If you are sure none was created and the marker is at least 30 minutes old, use --void-pending <marker>.',
    );
  }
}

/** Refuses while another run has an unresolved pending marker younger than SUBMIT_LOCK_WINDOW_MS (a submit is in flight). */
export async function assertNoConcurrentSubmit(ctx: Pick<EngineCtx, 'db' | 'now'>, runId: string): Promise<void> {
  // the run's own repair record (`<run>-repair`) carries a marker of the run's own submission: not another submit
  const busy = await otherSubmitsInFlight(ctx.db, [runId, `${runId}${REPAIR_RUN_SUFFIX}`], ctx.now(), SUBMIT_LOCK_WINDOW_MS);
  if (busy.length) {
    throw new BudgetRefusal(
      `Refusing to submit: run ${busy.map((b) => b.runId).join(', ')} has a submission in flight (pending marker created within the last ${SUBMIT_LOCK_WINDOW_MS / 60_000} minutes). ` +
      'One submit at a time: wait for it to finish (--resume of that run settles it), then try again. Nothing was sent.',
    );
  }
}

/** Retryable stored answers as `key|attempt`; `low` holds those the stage marked lowPriority (they get the allowance last). */
export type ContentRetry = ReadonlySet<string> & { low?: ReadonlySet<string> };

async function contentRetrySet(def: Pick<StageDef, 'retryableAnswers'>): Promise<ContentRetry> {
  const list = def.retryableAnswers ? await def.retryableAnswers() : [];
  const set = new Set(list.map((r) => `${r.key}|${r.attempt}`)) as Set<string> & { low?: ReadonlySet<string> };
  set.low = new Set(list.filter((r) => r.lowPriority).map((r) => `${r.key}|${r.attempt}`));
  return set;
}

export async function submitRun(ctx: EngineCtx, def: StageDef, run: RunRow, o: SubmitOptions): Promise<{ batches: number; requests: number; retries: number }> {
  assertNotReparse(run, '--submit');
  if (o.budgetUsd === undefined) throw new BudgetRefusal('Refusing to spend: --submit needs --budget-usd <cap> equal to the cap of the estimate');
  if (!SUBMITTABLE.includes(run.status)) throw new BudgetRefusal(`Refusing to spend: run ${run.id} has status "${run.status}"`);
  if (!run.estimate?.fingerprint) throw new BudgetRefusal(`Refusing to spend: run ${run.id} has no stored estimate; run --estimate first`);
  if (Number(run.budget_usd) !== o.budgetUsd) throw new BudgetRefusal(`Refusing to spend: --budget-usd ${o.budgetUsd} differs from the cap recorded with the estimate (${run.budget_usd}); re-run --estimate with the new cap`);
  const committed = await committedSpendUsd(ctx.db, run.id);
  const worstRecorded = run.estimate.total_worst_usd;
  assertSubmitGate({
    capUsd: o.budgetUsd, recordedCapUsd: Number(run.budget_usd), committedOthersUsd: committed,
    worstCaseUsd: worstRecorded === undefined || worstRecorded === null ? null : Number(worstRecorded),
  });
  await assertNoConcurrentSubmit(ctx, run.id);
  await settlePending(ctx, def, o.adoptBatch);
  await reconcileRepairRecord(ctx, run.id);
  const fresh = (await fetchRun(ctx.db, run.id))!;
  const refs = await fetchRawRefs(ctx.db, run.id);
  const progress = await batchProgress(ctx.makeClient(), realBatchIds(fresh.batch_ids), refs);
  const uncollected = progress.filter((p) => !p.ended || p.stored !== p.total).map((p) => p.batchId);
  if (uncollected.length) throw new EngineError(`batch ${uncollected.join(', ')} of run ${run.id} has not been fully collected yet; run --resume first (nothing was sent)`);

  const states = keyStates(refs, run.id);
  const only = new Map<string, Overrides>();
  const contentRetry = await contentRetrySet(def);
  const counts = await def.rowCountsByRaw();
  for (const key of def.keys) if (!states.get(key)) only.set(key, { attempt: 1, raises: 0 });
  // Retries stay inside the RETRY ALLOWANCE recorded with the estimate (only billed failures use it, in a recorded seeded order):
  // failures beyond it are not retried; they are marked here (collect marks them too, so this is idempotent).
  const allowance = Number(run.estimate.retry_allowance_requests);
  if (!Number.isFinite(allowance)) throw new BudgetRefusal(`Refusing to spend: run ${run.id} records no retry allowance; re-estimate under a new --run-id`);
  const claimed = await repairClaims(ctx.db, run.id);
  const plan = planRetries({ keys: def.keys, states, contentRetry, counts, allowance, seed: String(run.params?.retry_order_seed ?? RETRY_ORDER_SEED), claimed });
  // A free retry of an unbilled REPAIR attempt stays a repair attempt (64,000, pass s2r); every other retry doubles max_tokens as before.
  for (const key of plan.allowed) { const s = states.get(key)!; only.set(key, { attempt: s.maxAttempt + 1, raises: s.truncated, ...(s.repaired ? { maxTokens: REPAIR_MAX_TOKENS, repair: true } : {}) }); }
  if (plan.exhausted.length) {
    ctx.log(`  ${run.id}: ${plan.exhausted.length} failed request(s) are beyond the retry allowance of ${allowance} and are not retried (${RETRY_ALLOWANCE_EXHAUSTED})`);
    await markNotRetried(def, states, counts, plan.exhausted, RETRY_ALLOWANCE_EXHAUSTED);
  }
  if (only.size === 0) { ctx.log(`  ${run.id}: nothing to submit`); return { batches: 0, requests: 0, retries: 0 }; }

  // Rebuild every request: the fingerprint must equal the estimate's (transcripts, prompt, model, settings unchanged).
  const lines: string[] = [];
  const built: Array<{ key: string; attempt: number; maxTokens: number; req: BatchRequest; size: number; repair: boolean }> = [];
  for await (const r of def.build(only)) {
    lines.push(r.line);
    if (!only.has(r.key)) continue;
    const size = Buffer.byteLength(JSON.stringify(r.params.system ?? '')) + Buffer.byteLength(String(r.params.messages[0].content)) + 2000;
    built.push({ key: r.key, attempt: r.attempt, maxTokens: r.maxTokens, req: { custom_id: customIdFor(def, r.key, r.attempt, r.repair), params: r.params as BatchRequest['params'] }, size, repair: r.repair });
  }
  if (fingerprint(lines) !== run.estimate.fingerprint) {
    throw new BudgetRefusal(`Refusing to spend: the requests changed since the estimate for ${run.id} (fingerprint mismatch: transcripts, prompt, model or settings differ); re-run --estimate`);
  }
  // Every retry must fit the run's own cap (and the study budget) together with what was already spent. A retry the gate refuses (billed
  // input came in above the counted input) is NOT an error for the run: that request fails with RETRY_REFUSED_BY_CAP, so the run can complete.
  const spent = spentUsd(def.model, refs);
  const refused: string[] = [];
  let queued = 0;
  let queuedRepair = 0;
  const keep = new Set<string>();
  // The free retry of an unbilled REPAIR attempt is gated against the REPAIR record's own cap (what the repair itself has spent so far + what is queued
  // for it), not the run's cap: the run's cap was sized for the first attempts and may have no headroom left by design.
  const repairRec = built.some((b) => b.repair) ? await fetchRepairRecord(ctx.db, run.id) : null;
  const repairSpent = spentUsd(def.model, refs.filter((r) => isRepairCustomId(r.custom_id)));
  const repairCommitted = repairRec ? await committedSpendUsd(ctx.db, repairRec.id) : 0;
  for (const b of built) {
    if (b.attempt === 1) { keep.add(b.key); continue; }
    try {
      if (b.repair) {
        if (!repairRec) throw new BudgetRefusal(`no recorded repair for the repair attempt of ${b.key}`);
        const worst = queuedRetriesWorstUsd(def.model, [{ key: b.key, maxTokens: b.maxTokens }], repairRec.row.estimate?.prompt_tokens_by_key ?? run.estimate.prompt_tokens_by_key ?? {});
        assertRetryBudget({ capUsd: repairRec.budgetUsd, spentUsd: repairSpent, queuedWorstUsd: queuedRepair + worst, committedOthersUsd: repairCommitted, studyBudgetUsd: STUDY_BUDGET_USD });
        queuedRepair += worst;
      } else {
        const worst = queuedRetriesWorstUsd(def.model, [{ key: b.key, maxTokens: b.maxTokens }], run.estimate.prompt_tokens_by_key ?? {});
        assertRetryBudget({ capUsd: o.budgetUsd, spentUsd: spent, queuedWorstUsd: queued + worst, committedOthersUsd: committed, studyBudgetUsd: STUDY_BUDGET_USD });
        queued += worst;
      }
      keep.add(b.key);
    } catch (e) {
      if (!(e instanceof BudgetRefusal)) throw e;
      refused.push(b.key);
    }
  }
  if (refused.length) {
    ctx.log(`  ${run.id}: ${refused.length} retry(ies) refused by the cap (billed input above the counted input) are NOT sent; those requests fail with ${RETRY_REFUSED_BY_CAP}`);
    await markNotRetried(def, states, counts, refused, RETRY_REFUSED_BY_CAP);
  }
  const sending = built.filter((b) => keep.has(b.key));
  if (sending.length === 0) { ctx.log(`  ${run.id}: nothing to submit`); return { batches: 0, requests: 0, retries: 0 }; }
  const chunks = chunkBuilt(sending);
  const reqs = sending.map((b) => b.req);
  const retries = sending.filter((b) => b.attempt > 1);
  await ensureStagePrompt(ctx.db, def.prompt);
  ctx.log(`  ${run.id}: submitting ${reqs.length} requests (${retries.length} retries) in ${chunks.length} batch(es)`);
  const client = ctx.makeClient();
  let status = fresh.status;
  for (const chunk of chunks) {
    // ONE SUBMIT AT A TIME: look again, right before every batch is created, whether another run is mid-submission, and
    // whether the study budget still holds (another process may have submitted since the check above).
    await assertNoConcurrentSubmit(ctx, run.id);
    assertSubmitGate({
      capUsd: o.budgetUsd, recordedCapUsd: Number(run.budget_usd), committedOthersUsd: await committedSpendUsd(ctx.db, run.id),
      worstCaseUsd: Number(run.estimate.total_worst_usd),
    });
    const r = await createBatchGuarded(ctx, client, run.id, status, chunk, repairRec ?? (chunk.some((q) => isRepairCustomId(q.custom_id)) ? await fetchRepairRecord(ctx.db, run.id) : null));
    status = 'submitted';
    ctx.log(`  ${run.id}: batch ${r.batchId} created with ${chunk.length} requests`);
  }
  return { batches: chunks.length, requests: reqs.length, retries: retries.length };
}

// ---- collect + process ----------------------------------------------------------------------------------------------

export interface CollectOptions {
  /** Do not wait for a batch that has not ended yet. */
  noWait: boolean;
  adoptBatch?: string;
}

export interface CollectResult {
  status: string;
  stored: number;
  rowsWritten: number;
  unresolved: number;
  retriesPending: number;
  /** Requests claimed by a recorded repair (`--repair-truncated`) that has no repair attempt yet; they are not retried here. */
  repairPending: number;
  /** Requests that failed beyond the retry allowance: not retried, marked failed (RETRY_ALLOWANCE_EXHAUSTED), excluded and counted in the flow. */
  allowanceExhausted: string[];
  totals: UsageTotals;
  waiting: string[];
}

async function setRunStatus(ctx: EngineCtx, runId: string, from: string[], to: string): Promise<void> {
  const cur = await readRunState(ctx.db, runId);
  if (cur.status === to) return;
  if (!from.includes(cur.status)) return;
  await rtUpdateRun(ctx.db, runId, { status: to }, { ifStatus: cur.status });
}

export async function collectRun(ctx: EngineCtx, def: StageDef, run: RunRow, o: CollectOptions): Promise<CollectResult> {
  assertNotReparse(run, 'an ordinary --resume (collect)');
  if (run.status === 'canceled') throw new EngineError(`run ${run.id} is canceled`);
  if (run.status === 'completed') {
    ctx.log(`  ${run.id}: already completed; nothing to collect`);
    return { status: 'completed', stored: 0, rowsWritten: 0, unresolved: 0, retriesPending: 0, repairPending: 0, allowanceExhausted: [], totals: emptyTotals(), waiting: [] };
  }
  if (run.status === 'estimated' && realBatchIds(run.batch_ids).length === 0) throw new EngineError(`run ${run.id} was never submitted (status "estimated"); nothing to collect`);
  await settlePending(ctx, def, o.adoptBatch);
  await reconcileRepairRecord(ctx, run.id);
  const fresh = (await fetchRun(ctx.db, run.id))!;
  const client = ctx.makeClient();
  const mem = new Map<string, StoredMessage | null>();
  let stored = 0;
  const waiting: string[] = [];
  const existing = await fetchRawRefs(ctx.db, run.id);
  const have = new Set(existing.map((r) => r.custom_id));
  const progress = await batchProgress(client, realBatchIds(fresh.batch_ids), existing);

  for (const pr of progress) {
    const batchId = pr.batchId;
    if (pr.ended && pr.stored === pr.total) continue;
    await setRunStatus(ctx, run.id, ['submitted'], 'collecting');
    if (o.noWait && !pr.ended) { waiting.push(batchId); continue; }
    const b = await pollBatch(client, batchId, {
      intervalMs: ctx.pollMs, sleep: ctx.sleep,
      onTick: (x) => ctx.log(`  ${run.id}: batch ${batchId} ${x.processing_status} (done ${x.request_counts.succeeded + x.request_counts.errored + x.request_counts.expired + x.request_counts.canceled}, processing ${x.request_counts.processing})`),
    });
    let rows: Array<Record<string, unknown>> = [];
    const flush = async () => {
      if (rows.length) { await rtInsert(ctx.db, 'rt_raw_responses', rows, { validateRefs: false, chunkSize: 25 }); stored += rows.length; rows = []; }
    };
    for await (const r of streamResults(client, batchId)) {
      if (have.has(r.customId)) continue;
      const parts = parseCustomId(r.customId, run.id);
      const message = r.message as unknown as (Anthropic.Messages.Message | undefined);
      const response = message ? { ...message } : { error: r.error ?? null };
      const usage = (message?.usage ?? null) as { input_tokens?: number | null; output_tokens?: number | null } | null;
      mem.set(r.customId, message ? (message as unknown as StoredMessage) : null);
      rows.push({
        run_id: run.id, custom_id: r.customId, attempt: parts.attempt, batch_id: batchId, model: run.model,
        model_version: message?.model ?? null,
        result_type: message ? 'succeeded' : r.kind === 'errored' ? 'errored' : r.kind === 'canceled' ? 'canceled' : 'expired',
        request: { stage: def.stage, ...def.requestMeta(parts.key, parts.attempt), ...(parts.pass === REPAIR_PASS_TAG ? { repair_truncated: true, max_tokens: REPAIR_MAX_TOKENS } : {}), batch_id: batchId, requested_model: run.model, effort: def.effort, prompt_sha256: def.prompt.sha256 },
        response, input_tokens: usage?.input_tokens ?? null, output_tokens: usage?.output_tokens ?? null,
      });
      have.add(r.customId);
      if (rows.length >= 25) await flush();
    }
    await flush();
    ctx.log(`  ${run.id}: batch ${batchId} ended; ${b.request_counts.succeeded} succeeded, ${b.request_counts.errored} errored, ${b.request_counts.expired} expired`);
  }

  // Parse and store rows for every raw response that has none yet (raw responses are already safe in rt_raw_responses).
  const rowsWritten = await processResults(ctx, def, run, mem);

  const refs = await fetchRawRefs(ctx.db, run.id);
  const states = keyStates(refs, run.id);
  let counts = await def.rowCountsByRaw();
  let unresolved = 0;
  let retriesPending = 0;
  let repairPending = 0;
  const claimed = await repairClaims(ctx.db, run.id);
  const contentRetry = await contentRetrySet(def);
  // The retry allowance: failures beyond it are final. Decided only when no batch is still running (all failures are known).
  // Only BILLED failures use it; unbilled ones (expired, canceled, errored without usage) are retried freely (within RT_MAX_UNBILLED_ATTEMPTS).
  const recorded = Number(fresh.estimate?.retry_allowance_requests);
  const allowance = Number.isFinite(recorded) ? recorded : retryAllowanceFor(def.keys.length);
  const seed = String(fresh.params?.retry_order_seed ?? RETRY_ORDER_SEED);
  const exhausted = waiting.length === 0 ? planRetries({ keys: def.keys, states, contentRetry, counts, allowance, seed, claimed }).exhausted : [];
  if (exhausted.length) {
    await markNotRetried(def, states, counts, exhausted, RETRY_ALLOWANCE_EXHAUSTED);
    counts = await def.rowCountsByRaw();
  }
  const contentLeft = await contentRetrySet(def);
  for (const key of def.keys) {
    const s = states.get(key);
    if (!s) { unresolved++; continue; }
    // claimed by the recorded repair and not repaired yet: the run stays open until the repair is collected
    if (claimed.has(key) && !s.repaired) { unresolved++; repairPending++; continue; }
    const w = wantOf(key, s, contentLeft, counts);
    if (w !== 'none') { unresolved++; retriesPending++; continue; }
    if ((counts.get(s.last.id) ?? 0) === 0) unresolved++;
  }
  if (exhausted.length) ctx.log(`  ${run.id}: ${exhausted.length} failed request(s) beyond the retry allowance of ${allowance} were NOT retried: they are excluded (error ${RETRY_ALLOWANCE_EXHAUSTED}) and counted in the flow; if many are excluded, STOP and report to the owner before anything else: ${exhausted.slice(0, 20).join(', ')}${exhausted.length > 20 ? ', ...' : ''}`);
  const totals = emptyTotals();
  for (const r of refs) if (r.usage) addUsageTotals(totals, def.model, r.usage);
  let status = (await readRunState(ctx.db, run.id)).status;
  const repairNote = await settleRepairRecord(ctx, def, run.id, refs, states, counts, waiting.length === 0);
  if (repairNote) ctx.log(`  ${run.id}: ${repairNote}`);
  if (unresolved === 0 && waiting.length === 0) {
    const notes = def.finalize ? await def.finalize() : [];
    for (const n of notes) ctx.log(`  ${run.id}: ${n}`);
    const versions = [...new Set(refs.map((r) => r.model_version).filter((v): v is string => !!v))];
    await rtUpdateRun(ctx.db, run.id, {
      status: 'completed', finished_at: ctx.now().toISOString(), actual_cost_usd: totals.costUsd,
      actual_usage: { ...totals, unresolved_requests: 0 }, ...(versions.length ? { model_version: versions.join(',') } : {}),
    });
    status = 'completed';
  } else if (waiting.length === 0) {
    await rtUpdateRun(ctx.db, run.id, { actual_usage: { ...totals, unresolved_requests: unresolved }, actual_cost_usd: totals.costUsd });
  }
  return { status, stored, rowsWritten, unresolved, retriesPending, repairPending, allowanceExhausted: exhausted, totals, waiting };
}

async function fetchResponses(db: Db, ids: readonly number[]): Promise<Map<number, StoredMessage>> {
  const out = new Map<number, StoredMessage>();
  for (let i = 0; i < ids.length; i += 20) {
    const { data, error } = await db.from('rt_raw_responses').select('id, response').in('id', ids.slice(i, i + 20));
    if (error) throw new Error(`read rt_raw_responses failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as Array<{ id: number; response: StoredMessage }>) out.set(r.id, r.response);
  }
  return out;
}

/**
 * The StoreInputs of every stored raw response of `rawRunId` that is final for its request (a response whose outcome is "retry" has a later
 * attempt and gets no rows), skipping those whose raw id is in `done`. `mem` holds messages already in memory (a fresh collection).
 */
export async function storeInputsOf(db: Db, rawRunId: string, done: ReadonlyMap<number, number> | null, mem: ReadonlyMap<string, StoredMessage | null> = new Map()): Promise<StoreInput[]> {
  const refs = await fetchRawRefs(db, rawRunId);
  const todo: Array<{ ref: RawRef; key: string; attempt: number }> = [];
  const billedAt = billedUpTo(refs, rawRunId);
  for (const r of refs) {
    const p = parseCustomId(r.custom_id, rawRunId);
    if (outcomeOf(r, p.attempt, billedAt.get(r.custom_id)).action === 'retry') continue;
    if (done && (done.get(r.id) ?? 0) > 0) continue;
    todo.push({ ref: r, key: p.key, attempt: p.attempt });
  }
  if (todo.length === 0) return [];
  const need = todo.filter((t) => !mem.has(t.ref.custom_id)).map((t) => t.ref.id);
  const fromDb = need.length ? await fetchResponses(db, need) : new Map<number, StoredMessage>();
  return todo.map((t) => {
    const out = outcomeOf(t.ref, t.attempt, billedAt.get(t.ref.custom_id));
    const message = mem.has(t.ref.custom_id) ? mem.get(t.ref.custom_id)! : (fromDb.get(t.ref.id) ?? null);
    const failure = out.action === 'invalid' ? out.error : message === null || message.content === undefined ? `request_${t.ref.result_type}` : null;
    return { key: t.key, attempt: t.attempt, rawId: t.ref.id, modelVersion: t.ref.model_version, message: failure ? null : message, failure };
  });
}

/** `rawRunId`: the run whose rt_raw_responses are parsed (the run itself, except for a re-parse, which reads another run's raw responses). */
async function processResults(ctx: EngineCtx, def: StageDef, run: RunRow, mem: Map<string, StoredMessage | null>, rawRunId: string = run.id): Promise<number> {
  const inputs = await storeInputsOf(ctx.db, rawRunId, await def.rowCountsByRaw(), mem);
  let written = 0;
  for (const input of inputs) written += await def.store(input);
  if (inputs.length) ctx.log(`  ${run.id}: stored ${written} rows from ${inputs.length} responses`);
  return written;
}

/** A stage that can be re-parsed: it lists everything a re-parse of a source run must store (s3/stage.ts reparseInputs). */
export type ReparseStageDef = StageDef & { reparseInputs(source: Pick<RunRow, 'id'>): Promise<StoreInput[]> };

/**
 * RE-PARSE (zero API spend): derives the rows of `run` from the STORED raw responses of `source` (a completed run of the same stage) under the
 * rule `def` carries. Nothing is sent and nothing in rt_raw_responses is written or copied: the new rows reference the source's raw responses
 * (rt_details.raw_response_id has no run check, only the foreign key to rt_raw_responses.id). The run row is moved estimated -> collecting (the
 * crash marker) -> completed with actual cost 0; every response is one atomic INSERT and one that already has rows is skipped, so a repeated or
 * interrupted call finishes the job without duplicating anything. `o.verify` runs after the rows are written and before the run is completed;
 * when it throws the run stays "collecting".
 */
export async function reparseRun(ctx: EngineCtx, def: ReparseStageDef, source: RunRow, run: RunRow, o: { verify?: () => Promise<void> } = {}): Promise<{ status: string; responses: number; rowsWritten: number; notes: string[] }> {
  if (run.status === 'completed') {
    ctx.log(`  ${run.id}: already completed; nothing to re-parse`);
    return { status: 'completed', responses: 0, rowsWritten: 0, notes: [] };
  }
  if (run.status !== 'estimated' && run.status !== 'collecting') throw new EngineError(`run ${run.id} has status "${run.status}"; a re-parse starts from "estimated" and may continue from "collecting"`);
  if (source.status !== 'completed') throw new EngineError(`source run ${source.id} has status "${source.status}", not "completed"`);
  if (source.stage !== run.stage) throw new EngineError(`source run ${source.id} is stage ${source.stage}, not ${run.stage}`);
  if (run.status === 'estimated') await rtUpdateRun(ctx.db, run.id, { status: 'collecting' }, { ifStatus: 'estimated' });       // crash marker
  const inputs = await def.reparseInputs(source);
  const before = await def.rowCountsByRaw();
  let rowsWritten = 0;
  let parsed = 0;
  for (const input of inputs) {
    if ((before.get(input.rawId) ?? 0) > 0) continue;
    rowsWritten += await def.store(input);
    parsed++;
  }
  ctx.log(`  ${run.id}: stored ${rowsWritten} rows from ${parsed} of ${inputs.length} responses of ${source.id} (${inputs.length - parsed} already done)`);
  const counts = await def.rowCountsByRaw();
  const lacking = inputs.filter((x) => (counts.get(x.rawId) ?? 0) === 0);
  const noInput = def.keys.filter((k) => !inputs.some((x) => x.key === k));
  if (lacking.length || noInput.length) throw new EngineError(`re-parse of ${source.id} left ${lacking.length + noInput.length} request(s) without rows (${[...lacking.map((x) => x.key), ...noInput].slice(0, 5).join(', ')}); the run stays "collecting", run it again`);
  if (o.verify) await o.verify();
  const notes = def.finalize ? await def.finalize() : [];
  await rtUpdateRun(ctx.db, run.id, {
    status: 'completed', finished_at: ctx.now().toISOString(), actual_cost_usd: 0,
    actual_usage: { reparsed_from: source.id, api_calls: 0, cost_usd: 0, responses_parsed: inputs.length, responses_already_done: inputs.length - parsed },
  });
  return { status: 'completed', responses: inputs.length, rowsWritten, notes };
}

export { rtInsertReturning };
