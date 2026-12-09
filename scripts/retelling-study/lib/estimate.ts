/**
 * Cost estimate, budget refusal and the full-run projection (PROTOCOL section 10; $100 for the whole study, pilot
 * included, section 13). Pure functions: no database, no API (the caller supplies counted tokens).
 *
 * Tokens: `--estimate` counts the input tokens of EVERY built request with the free token-counting endpoint
 * (client.messages.countTokens, the same call book-tally uses; it bills nothing). `--dry-run` makes no API call and
 * uses a documented conservative approximation, characters / 3.5 (English runs about 4 characters per token), which
 * overstates the input. Only the OUTPUT side is modelled (reasoning tokens are billed as output): see
 * OUTPUT_ASSUMPTION in lib/config.ts.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { CHARS_PER_TOKEN, LONG_CONTEXT_GUARD_TOKENS, MAX_TOKENS_CAP, RETRY_SHARE_MAX, RT_MAX_ATTEMPTS, STUDY_BUDGET_USD, raisedMaxTokens, type PilotGroup } from './config';
import { realBatchIds, unresolvedMarkers } from './batch-rt';
import { compareStr, seedRank } from './hash';
import { formatUsd, priceFor, requestCostUsd } from './model';
import { rtTablesExist, selectAll, type Db } from './supabase';

export class BudgetRefusal extends Error {
  constructor(message: string) { super(message); this.name = 'BudgetRefusal'; }
}

export interface EstItem {
  key: string;
  person_code: string;
  /** Counted (or approximated) prompt tokens of the whole request. */
  promptTokens: number;
  /** Modelled output tokens including reasoning (unclamped; estimateItems clamps it to maxTokens). */
  outputTokens: number;
  /** max_tokens of the request's first attempt. */
  maxTokens: number;
  /** Size measure of the request (transcript words), for the report. */
  words: number;
}

export interface StageEstimate {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  /** Expected cost: counted input + modelled output, one attempt per request, batch rates. */
  expectedUsd: number;
  /** Every request once, every response at max_tokens: the most the first batch can cost. */
  firstAttemptWorstUsd: number;
  /** Requests that may be retried (RETRY_SHARE_MAX of the requests, rounded up); failures beyond it are not retried. */
  retryAllowanceRequests: number;
  /**
   * Worst case of the retry allowance: the `retryAllowanceRequests` most expensive requests, each retried RT_MAX_ATTEMPTS - 1
   * times at its doubled max_tokens (never above MAX_TOKENS_CAP), the input paid again each time.
   */
  retryAllowanceWorstUsd: number;
  /**
   * The WORST CASE of the whole run = every first attempt at its max_tokens + the retry allowance's worst case.
   * A run may be submitted only when this fits within its recorded cap.
   */
  totalWorstUsd: number;
  /** The stage's max_tokens floor (the request sizes are in `maxTokensTotal`, and per request in the items). */
  maxTokens: number;
  /** Sum of the per-request max_tokens of the first attempt. */
  maxTokensTotal: number;
  meanPromptTokens: number;
  /** Requests whose prompt exceeds LONG_CONTEXT_GUARD_TOKENS (the estimate refuses). */
  oversize: string[];
  /** Requests whose EXPECTED output is above the per-request cap (MAX_TOKENS_CAP): expected to be truncated; flagged, not refused. */
  overCap: string[];
}

export function approxTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Free token-counting endpoint (no spend). */
export async function countPromptTokens(client: Anthropic, p: Anthropic.Messages.MessageCreateParamsNonStreaming): Promise<number> {
  const r = await client.messages.countTokens({
    model: p.model, system: p.system, messages: p.messages, output_config: p.output_config,
  });
  return r.input_tokens;
}

/**
 * Throws PriceMissingError (via priceFor) when the model has no row in src/lib/ai/pricing.ts.
 * Invariant: a request's modelled output never exceeds its max_tokens (the model cannot write more), so the
 * worst case is always at least the expected cost. A request whose raw expected output is above `cap` is flagged.
 */
/** Requests a run may retry: RETRY_SHARE_MAX of them, rounded up (the epsilon keeps 0.1 x 30 at 3). */
export function retryAllowanceFor(requests: number): number {
  return Math.max(0, Math.ceil(requests * RETRY_SHARE_MAX - 1e-9));
}

/** The worst case of retrying `allowance` requests: the most expensive `allowance` entries of `retryCosts` (the cost of ALL retries of one request). */
export function retryAllowanceWorstUsd(retryCosts: readonly number[], allowance: number): number {
  return [...retryCosts].sort((a, b) => b - a).slice(0, Math.max(0, allowance)).reduce((s, c) => s + c, 0);
}

export function estimateItems(model: string, items: readonly EstItem[], floorMaxTokens: number, cap = MAX_TOKENS_CAP, contentRetries = true): StageEstimate {
  const price = priceFor(model);
  let input = 0, output = 0, expected = 0, worst = 0, maxTotal = 0;
  const retryCosts: number[] = [];
  const oversize: string[] = [];
  const overCap: string[] = [];
  for (const it of items) {
    const maxTokens = Math.max(1, it.maxTokens);
    const out = Math.min(it.outputTokens, maxTokens);
    input += it.promptTokens;
    output += out;
    maxTotal += maxTokens;
    expected += requestCostUsd(price, { inputTokens: it.promptTokens, outputTokens: out });
    worst += requestCostUsd(price, { inputTokens: it.promptTokens, outputTokens: maxTokens });
    // A retry after a TRUNCATION exists only while a larger max_tokens can cure it: a request that already has the output cap is never retried
    // for that (outcomeOf fails it as truncated at the cap). So, for a stage whose only billed retries are truncations (`contentRetries` false: S2, S3),
    // such a request adds nothing here (S2, whose floor is the cap, would otherwise be overstated by ~20%). A stage with CONTENT retries
    // (S4: an answer whose evidence does not verify is asked again, at the same max_tokens, raised or not) keeps pricing every retry at
    // max(its max_tokens, the raised one): the default, and the conservative one.
    let again = 0;
    let m = maxTokens;
    for (let k = 1; k < RT_MAX_ATTEMPTS && (contentRetries || m < cap); k++) {
      m = Math.max(m, raisedMaxTokens(m, 1));
      again += requestCostUsd(price, { inputTokens: it.promptTokens, outputTokens: m });
    }
    retryCosts.push(again);
    if (it.promptTokens > LONG_CONTEXT_GUARD_TOKENS) oversize.push(it.key);
    if (it.outputTokens > cap) overCap.push(it.key);
  }
  const allowance = retryAllowanceFor(items.length);
  const allowanceWorst = retryAllowanceWorstUsd(retryCosts, allowance);
  return {
    model, requests: items.length, inputTokens: input, outputTokens: output, expectedUsd: expected,
    firstAttemptWorstUsd: worst, retryAllowanceRequests: allowance, retryAllowanceWorstUsd: allowanceWorst, totalWorstUsd: worst + allowanceWorst, maxTokens: floorMaxTokens, maxTokensTotal: maxTotal,
    meanPromptTokens: items.length ? input / items.length : 0, oversize, overCap,
  };
}

/**
 * The estimate of a REPAIR batch (lib/engine.ts estimateRepair): every item is a single re-submission at `maxTokens` (the cap), once, with no
 * retries of its own, so the worst case is every response at max_tokens plus its input, and there is no retry allowance.
 */
export function estimateRepairItems(model: string, items: readonly EstItem[], cap = MAX_TOKENS_CAP): StageEstimate {
  const e = estimateItems(model, items, cap, cap, false);
  return { ...e, retryAllowanceRequests: 0, retryAllowanceWorstUsd: 0, totalWorstUsd: e.firstAttemptWorstUsd };
}

/** Worst-case cost of queued retry requests, each priced on its OWN counted prompt tokens. */
export function queuedRetriesWorstUsd(
  model: string,
  retries: ReadonlyArray<{ key: string; maxTokens: number }>,
  promptTokensByKey: Readonly<Record<string, number>>,
): number {
  const price = priceFor(model);
  const all = Object.values(promptTokensByKey);
  const fallback = all.length ? Math.max(...all) : 0;
  if (fallback === 0 && retries.length > 0) throw new Error("the run's estimate has no counted prompt tokens; re-estimate before retrying");
  return retries.reduce((s, r) => s + requestCostUsd(price, { inputTokens: promptTokensByKey[r.key] ?? fallback, outputTokens: r.maxTokens }), 0);
}

/**
 * Throws unless spent + queued worst case stays within the run's OWN recorded cap, and, together with what the other runs
 * commit, within the whole-study budget. There is no flag that lifts either limit: a retry never goes beyond the cap.
 */
export function assertRetryBudget(b: { capUsd: number; spentUsd: number; queuedWorstUsd: number; committedOthersUsd: number; studyBudgetUsd?: number }): void {
  const projected = b.spentUsd + b.queuedWorstUsd;
  const study = b.studyBudgetUsd ?? STUDY_BUDGET_USD;
  if (projected > b.capUsd + 1e-9) {
    throw new BudgetRefusal(
      `retry budget exceeded: spent ${formatUsd(b.spentUsd)} + queued worst case ${formatUsd(b.queuedWorstUsd)} = ${formatUsd(projected)} > the run's cap ${formatUsd(b.capUsd)}. ` +
      'Retries never go beyond the cap; the unresolved requests stay as they are (invalid rows).',
    );
  }
  if (projected + b.committedOthersUsd > study + 1e-9) {
    throw new BudgetRefusal(
      `retry budget exceeded the whole-study budget: spent ${formatUsd(b.spentUsd)} + queued worst case ${formatUsd(b.queuedWorstUsd)} + ${formatUsd(b.committedOthersUsd)} committed by other runs = ${formatUsd(projected + b.committedOthersUsd)} > ${formatUsd(study)}`,
    );
  }
}

export interface RetryNeed { key: string; maxAttempt: number; /** a low-priority first failure gets room only after every other one (S4 align-v2 incomplete answers) */ low?: boolean }

/**
 * Who may be retried. `needs` are the requests that want a retry, in the stage's key order, each with the attempts made so far;
 * `retriedRequests` is how many requests of the run have already been retried at least once (the allowance counts requests).
 * A request already on its retries keeps going (it is inside the allowance already); a request that failed its first billed attempt
 * gets a retry only while the allowance has room, low-priority ones last, each group in the order of the recorded `seed` (seedRank of the key); the rest are `exhausted` and are not retried (they fail with
 * RETRY_ALLOWANCE_EXHAUSTED). Pure and stable: before a retry batch is sent the first `allowance - retried` candidates are
 * allowed; once it is sent they have attempts > 1, the allowance is full and every remaining candidate stays exhausted.
 */
export function allocateRetries(needs: ReadonlyArray<RetryNeed>, retriedRequests: number, allowance: number, seed: string): { allowed: string[]; exhausted: string[] } {
  const allowed: string[] = [];
  const exhausted: string[] = [];
  let room = Math.max(0, allowance - retriedRequests);
  for (const n of needs) if (n.maxAttempt > 1) allowed.push(n.key);
  // first failures: in the order of a recorded seed (not key order, which would favour the same videos every time)
  const first = needs.filter((n) => n.maxAttempt <= 1).map((n) => ({ key: n.key, low: n.low === true ? 1 : 0, r: seedRank(seed, n.key) })).sort((a, b) => a.low - b.low || compareStr(a.r, b.r) || compareStr(a.key, b.key));
  for (const f of first) { if (room > 0) { allowed.push(f.key); room--; } else exhausted.push(f.key); }
  return { allowed, exhausted };
}

/**
 * The submit gate, one pure function (the engine calls it; tests drive it directly). A run may be submitted only when
 *  1. the cap given now equals the cap recorded with the estimate;
 *  2. its WORST CASE (every first attempt at its max_tokens + the retry allowance, RETRY_SHARE_MAX of the requests) fits within that cap;
 *  3. its cap plus every other run's commitment fits within the whole-study budget.
 * No flag lifts any of the three: with 2 and 3, the sum of the worst cases of all submitted runs can never exceed the budget
 * (each run's worst case <= its cap, and the caps of runs holding batches sum to at most the budget).
 */
export function assertSubmitGate(g: { capUsd: number; recordedCapUsd: number; worstCaseUsd: number | null; committedOthersUsd: number; studyBudgetUsd?: number }): void {
  const study = g.studyBudgetUsd ?? STUDY_BUDGET_USD;
  if (!Number.isFinite(g.capUsd) || g.capUsd <= 0) throw new BudgetRefusal(`Refusing to spend: the cap must be a positive number of USD (got ${g.capUsd})`);
  if (g.recordedCapUsd !== g.capUsd) throw new BudgetRefusal(`Refusing to spend: --budget-usd ${g.capUsd} differs from the cap recorded with the estimate (${g.recordedCapUsd}); re-run --estimate with the new cap`);
  if (g.worstCaseUsd === null || !Number.isFinite(g.worstCaseUsd)) throw new BudgetRefusal('Refusing to spend: the recorded estimate has no worst case with a retry allowance (recorded by an older version); re-estimate under a new --run-id');
  if (g.worstCaseUsd > g.capUsd + 1e-9) {
    throw new BudgetRefusal(`Refusing to spend: the worst case ${formatUsd(g.worstCaseUsd)} (every first attempt at its max_tokens plus the retry allowance) is above the cap ${formatUsd(g.capUsd)}; re-estimate with a cap of at least ${formatUsd(g.worstCaseUsd)} (no flag accepts a worst case above the cap)`);
  }
  if (g.committedOthersUsd + g.capUsd > study + 1e-9) {
    throw new BudgetRefusal(`Refusing to spend: cap ${formatUsd(g.capUsd)} plus ${formatUsd(g.committedOthersUsd)} committed by other runs is over the ${formatUsd(study)} study budget`);
  }
}

// ---- budget gate --------------------------------------------------------------------------------------------

export interface BudgetCheck {
  budgetUsd: number;
  committedUsd: number;
  studyBudgetUsd: number;
  remainingStudyUsd: number;
  /** The worst case of the run: first attempts + retry allowance (always within the cap: the estimate is refused otherwise). */
  worstCaseUsd: number;
}

/**
 * The estimate is refused when: the cap is not a positive number; the cap is more than what is left of the
 * whole-study budget after the money already committed; the EXPECTED cost exceeds the cap; or the WORST CASE (all
 * requests, all permitted attempts, at the max_tokens sent) exceeds the cap. A run whose worst case does not fit its cap
 * is not recorded: re-estimate with a larger cap (there is no flag to accept it).
 */
export function checkBudget(est: Pick<StageEstimate, 'expectedUsd' | 'totalWorstUsd'>, budgetUsd: number | undefined, committedUsd: number, studyBudgetUsd = STUDY_BUDGET_USD): BudgetCheck {
  if (budgetUsd === undefined) throw new BudgetRefusal('--budget-usd <cap> is required (an explicit dollar cap for this run)');
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new BudgetRefusal(`--budget-usd must be a positive number of USD (got ${budgetUsd})`);
  const remaining = studyBudgetUsd - committedUsd;
  if (budgetUsd > remaining + 1e-9) {
    throw new BudgetRefusal(`cap ${formatUsd(budgetUsd)} is more than the ${formatUsd(Math.max(0, remaining))} left of the ${formatUsd(studyBudgetUsd)} study budget (${formatUsd(committedUsd)} already committed by other runs)`);
  }
  if (est.expectedUsd > budgetUsd + 1e-9) {
    throw new BudgetRefusal(`expected cost ${formatUsd(est.expectedUsd)} exceeds the cap ${formatUsd(budgetUsd)}; refusing`);
  }
  if (est.totalWorstUsd > budgetUsd + 1e-9) {
    throw new BudgetRefusal(
      `the worst case ${formatUsd(est.totalWorstUsd)} (every first attempt at its max_tokens plus the retry allowance) exceeds the cap ${formatUsd(budgetUsd)}; ` +
      `re-estimate with a cap of at least ${formatUsd(est.totalWorstUsd)} (${formatUsd(Math.max(0, remaining))} of the study budget is left), or split the run`,
    );
  }
  return { budgetUsd, committedUsd, studyBudgetUsd, remainingStudyUsd: remaining, worstCaseUsd: est.totalWorstUsd };
}

export interface CommitRow {
  id?: string;
  stage: string;
  status: string;
  estimated_cost_usd: number | string | null;
  budget_usd?: number | string | null;
  actual_cost_usd: number | string | null;
  batch_ids?: string[] | null;
}

const asNum = (v: number | string | null | undefined): number | null => (v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * What one run commits of the study budget (pure; the unit of committedSpendUsd).
 *  - S2 to S4: nothing when the run has no real batch id (and no unresolved pending marker, which may hide a created
 *    batch), WHATEVER its status: a run voided back to 'estimated' or 'canceled' that holds billed batches still counts.
 *  - a completed run counts its actual cost (its cap when no actual was recorded);
 *  - any other run counts max(cap, actual so far): it may still collect, retry and bill up to its cap.
 *  - S1 (cheap AI for dates) counts its recorded actual cost, if any.
 */
export function runCommitmentUsd(r: CommitRow): number {
  const actual = asNum(r.actual_cost_usd);
  const est = asNum(r.estimated_cost_usd) ?? 0;
  const cap = asNum(r.budget_usd);
  if (r.stage === 'S1') return actual !== null ? Math.max(actual, 0) : 0;
  if (!['S2', 'S3', 'S4'].includes(r.stage)) return 0;
  const ids = r.batch_ids ?? [];
  if (realBatchIds(ids).length === 0 && unresolvedMarkers(ids).length === 0) return 0;
  if (r.status === 'completed') return actual !== null ? Math.max(actual, 0) : Math.max(cap ?? 0, est);
  return Math.max(cap ?? est, actual ?? 0, 0);
}

/** Money already committed by runs OTHER than `excludeRunId` (see runCommitmentUsd). */
export async function committedSpendUsd(db: Db, excludeRunId: string): Promise<number> {
  if (!(await rtTablesExist(db))) return 0;
  const rows = await selectAll<CommitRow & { id: string }>(
    db, 'rt_runs', 'id, stage, status, estimated_cost_usd, budget_usd, actual_cost_usd, batch_ids', { orderBy: 'id' },
  );
  let sum = 0;
  for (const r of rows) if (r.id !== excludeRunId) sum += runCommitmentUsd(r);
  return sum;
}

// ---- projection ------------------------------------------------------------------------------------------------

export interface GroupProjection {
  group: PilotGroup;
  pilotPeople: number;
  fullPeople: number;
  meanUsdPerPerson: number;
  projectedUsd: number;
}

/**
 * Projects the full-cohort cost of a stage from the pilot's per-person costs: the mean expected cost per person in
 * each pilot group (2 / 3-5 / 6+ tellings) times the number of people in that group in the full S1 cohort
 * (rt_runs.params.counts.pilot_groups_available of the recorded S1 run). Groups, not one pooled mean, because the
 * cap of 4 makes a person with 3 to 5 tellings cost about twice a person with 2.
 */
export function projectFullFromPilot(
  pilot: ReadonlyArray<{ person_code: string; group: PilotGroup | null; usd: number }>,
  fullGroupSizes: Readonly<Record<string, number>>,
): { total: number; groups: GroupProjection[]; missingGroups: string[] } {
  const by = new Map<PilotGroup, Map<string, number>>();
  for (const p of pilot) {
    if (!p.group) continue;
    const m = by.get(p.group) ?? new Map<string, number>();
    m.set(p.person_code, (m.get(p.person_code) ?? 0) + p.usd);
    by.set(p.group, m);
  }
  const groups: GroupProjection[] = [];
  const missing: string[] = [];
  for (const [g, people] of by) {
    const mean = [...people.values()].reduce((a, b) => a + b, 0) / people.size;
    const full = fullGroupSizes[g];
    if (full === undefined) { missing.push(g); continue; }
    groups.push({ group: g, pilotPeople: people.size, fullPeople: full, meanUsdPerPerson: mean, projectedUsd: mean * full });
  }
  groups.sort((a, b) => (a.group < b.group ? -1 : 1));
  return { total: groups.reduce((s, g) => s + g.projectedUsd, 0), groups, missingGroups: missing };
}

export function formatProjection(label: string, p: ReturnType<typeof projectFullFromPilot>): string[] {
  const out = [`  projected full cohort, ${label}: ${formatUsd(p.total)} (from the pilot people's mean cost per person, by group)`];
  for (const g of p.groups) out.push(`    group ${g.group}: ${g.fullPeople} people x ${formatUsd(g.meanUsdPerPerson)} (mean of ${g.pilotPeople} pilot people) = ${formatUsd(g.projectedUsd)}`);
  if (p.missingGroups.length) out.push(`    no recorded full-cohort size for group(s) ${p.missingGroups.join(', ')}; not projected`);
  return out;
}
