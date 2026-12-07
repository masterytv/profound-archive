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
import { CHARS_PER_TOKEN, LONG_CONTEXT_GUARD_TOKENS, MAX_TOKENS_CAP, STUDY_BUDGET_USD, type PilotGroup } from './config';
import { realBatchIds, unresolvedMarkers } from './batch-rt';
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
export function estimateItems(model: string, items: readonly EstItem[], floorMaxTokens: number, cap = MAX_TOKENS_CAP): StageEstimate {
  const price = priceFor(model);
  let input = 0, output = 0, expected = 0, worst = 0, maxTotal = 0;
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
    if (it.promptTokens > LONG_CONTEXT_GUARD_TOKENS) oversize.push(it.key);
    if (it.outputTokens > cap) overCap.push(it.key);
  }
  return {
    model, requests: items.length, inputTokens: input, outputTokens: output, expectedUsd: expected,
    firstAttemptWorstUsd: worst, maxTokens: floorMaxTokens, maxTokensTotal: maxTotal,
    meanPromptTokens: items.length ? input / items.length : 0, oversize, overCap,
  };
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
 * Throws unless spent + queued worst case stays within the approved cap. --confirm-retries lifts the CAP only: even
 * confirmed, this run's spend + queued worst case plus what other runs have committed must stay within the
 * whole-study budget (`committedOthersUsd`; omitted = 0, which only tests may do).
 */
export function assertRetryBudget(b: { capUsd: number; spentUsd: number; queuedWorstUsd: number; confirmedRetries?: boolean; committedOthersUsd?: number; studyBudgetUsd?: number }): void {
  const projected = b.spentUsd + b.queuedWorstUsd;
  const study = b.studyBudgetUsd ?? STUDY_BUDGET_USD;
  const others = b.committedOthersUsd ?? 0;
  if (projected + others > study + 1e-9) {
    throw new BudgetRefusal(
      `retry budget exceeded the whole-study budget (no flag overrides this): spent ${formatUsd(b.spentUsd)} + queued worst case ${formatUsd(b.queuedWorstUsd)} + ${formatUsd(others)} committed by other runs = ${formatUsd(projected + others)} > ${formatUsd(study)}`,
    );
  }
  if (projected <= b.capUsd + 1e-9 || b.confirmedRetries === true) return;
  throw new BudgetRefusal(
    `retry budget exceeded: spent ${formatUsd(b.spentUsd)} + queued worst case ${formatUsd(b.queuedWorstUsd)} = ${formatUsd(projected)} > cap ${formatUsd(b.capUsd)}. ` +
    'Re-run with --confirm-retries to go beyond the cap.',
  );
}

// ---- budget gate --------------------------------------------------------------------------------------------

export interface BudgetCheck {
  budgetUsd: number;
  committedUsd: number;
  studyBudgetUsd: number;
  remainingStudyUsd: number;
  /** True when the first batch could cost more than the cap if every response hit max_tokens. */
  worstCaseAboveCap: boolean;
}

/**
 * The estimate is refused when: the cap is not a positive number; the cap is more than what is left of the
 * whole-study budget after the money already committed; or the EXPECTED cost exceeds the cap. A first-attempt worst
 * case above the cap is not refused here (reported, and --accept-worst-case is then needed to submit).
 */
export function checkBudget(est: Pick<StageEstimate, 'expectedUsd' | 'firstAttemptWorstUsd'>, budgetUsd: number | undefined, committedUsd: number, studyBudgetUsd = STUDY_BUDGET_USD): BudgetCheck {
  if (budgetUsd === undefined) throw new BudgetRefusal('--budget-usd <cap> is required (an explicit dollar cap for this run)');
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new BudgetRefusal(`--budget-usd must be a positive number of USD (got ${budgetUsd})`);
  const remaining = studyBudgetUsd - committedUsd;
  if (budgetUsd > remaining + 1e-9) {
    throw new BudgetRefusal(`cap ${formatUsd(budgetUsd)} is more than the ${formatUsd(Math.max(0, remaining))} left of the ${formatUsd(studyBudgetUsd)} study budget (${formatUsd(committedUsd)} already committed by other runs)`);
  }
  if (est.expectedUsd > budgetUsd + 1e-9) {
    throw new BudgetRefusal(`expected cost ${formatUsd(est.expectedUsd)} exceeds the cap ${formatUsd(budgetUsd)}; refusing`);
  }
  return {
    budgetUsd, committedUsd, studyBudgetUsd, remainingStudyUsd: remaining,
    worstCaseAboveCap: est.firstAttemptWorstUsd > budgetUsd + 1e-9,
  };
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
