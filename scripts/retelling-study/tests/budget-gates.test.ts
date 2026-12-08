/**
 * Review fixes B1, S1, S2: what a run commits of the $100 study budget, the retry gate that no flag can lift, and the
 * per-request max_tokens sizing (expected output never above max_tokens; worst case never below expected).
 */
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { MAX_TOKENS_CAP, MAX_TOKENS_HEADROOM, RETRY_ORDER_SEED, RETRY_SHARE_MAX, STUDY_BUDGET_USD, raisedMaxTokens, requestMaxTokens } from '../lib/config';
import { allocateRetries, assertRetryBudget, assertSubmitGate, retryAllowanceFor, retryAllowanceWorstUsd, BudgetRefusal, checkBudget, committedSpendUsd, estimateItems, runCommitmentUsd } from '../lib/estimate';
import { compareStr, seedRank } from '../lib/hash';
import { priceFor, requestCostUsd } from '../lib/model';
import { outcomeOf, planRetries, type KeyState, type RawRef } from '../lib/engine';
import { fakeDb } from './fakes';

const PRICED = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const run = (o: Record<string, unknown>) => ({ id: 'x', stage: 'S2', status: 'submitted', estimated_cost_usd: 3, budget_usd: 60, actual_cost_usd: null, batch_ids: ['pending:2026-12-07T12:00:00.000Z:2:abcdef123456', 'msgbatch_1'], ...o });

describe('B1: runCommitmentUsd', () => {
  it('a submitted or collecting run counts max(cap, actual), not its cheap estimate', () => {
    expect(runCommitmentUsd(run({ status: 'submitted' }))).toBe(60);
    expect(runCommitmentUsd(run({ status: 'collecting', actual_cost_usd: 1.5 }))).toBe(60);
    expect(runCommitmentUsd(run({ status: 'collecting', actual_cost_usd: 75 }))).toBe(75);       // spent beyond the cap (billing above the estimate)
    expect(runCommitmentUsd(run({ status: 'failed' }))).toBe(60);
  });
  it('a completed run counts what it actually cost (the cap when no actual was recorded)', () => {
    expect(runCommitmentUsd(run({ status: 'completed', actual_cost_usd: 4.2 }))).toBe(4.2);
    expect(runCommitmentUsd(run({ status: 'completed', actual_cost_usd: 0 }))).toBe(0);
    expect(runCommitmentUsd(run({ status: 'completed', actual_cost_usd: null }))).toBe(60);
  });
  it('a voided run back at "estimated" or a "canceled" run still counts when it holds real batches', () => {
    expect(runCommitmentUsd(run({ status: 'estimated' }))).toBe(60);
    expect(runCommitmentUsd(run({ status: 'canceled', actual_cost_usd: 2 }))).toBe(60);
  });
  it('only a run with no real batch id counts nothing, whatever its status', () => {
    for (const status of ['estimated', 'canceled', 'submitting', 'failed', 'completed']) expect(runCommitmentUsd(run({ status, batch_ids: [] }))).toBe(0);
    expect(runCommitmentUsd(run({ status: 'estimated', batch_ids: ['void:2026-12-07T12:00:00.000Z:x'] }))).toBe(0);
  });
  it('a pending marker that may hide a created batch (lost response) counts too', () => {
    expect(runCommitmentUsd(run({ status: 'submitting', batch_ids: ['pending:2026-12-07T12:00:00.000Z:2:abcdef123456'] }))).toBe(60);
  });
  it('a missing cap falls back to the estimate; an S1 run counts only a recorded actual cost', () => {
    expect(runCommitmentUsd(run({ budget_usd: null, estimated_cost_usd: 7 }))).toBe(7);
    expect(runCommitmentUsd({ id: 's1', stage: 'S1', status: 'completed', estimated_cost_usd: 0, actual_cost_usd: 1.25, batch_ids: [] })).toBe(1.25);
    expect(runCommitmentUsd({ id: 's1', stage: 'S1', status: 'completed', estimated_cost_usd: 0, actual_cost_usd: null, batch_ids: [] })).toBe(0);
    expect(runCommitmentUsd({ id: 's0', stage: 'S0', status: 'completed', estimated_cost_usd: 9, actual_cost_usd: 9, batch_ids: ['b'] })).toBe(0);
  });
});

describe('B1: committedSpendUsd over the table', () => {
  it('sums the other runs, never the run itself, and never reads anything but SELECT', async () => {
    const f = fakeDb({
      rt_runs: [
        run({ id: 'a', stage: 'S2', status: 'completed', actual_cost_usd: 4.5, estimated_cost_usd: 5 }),
        run({ id: 'b', stage: 'S3', status: 'collecting', budget_usd: 10, actual_cost_usd: 2 }),          // partial collect, retries pending: counts its cap
        run({ id: 'c', stage: 'S4', status: 'estimated', batch_ids: [], budget_usd: 50 }),                  // never submitted
        run({ id: 'd', stage: 'S4', status: 'canceled', batch_ids: ['msgbatch_9'], budget_usd: 9 }),       // canceled but billed batches
        run({ id: 'e', stage: 'S4', status: 'estimated', batch_ids: ['pending:2026-12-07T12:00:00.000Z:1:aaaaaaaaaaaa', 'msgbatch_8'], budget_usd: 6 }),   // voided back to estimated, real batch
        run({ id: 'f', stage: 'S1', status: 'completed', batch_ids: [], actual_cost_usd: 0.5 }),
        run({ id: 'me', stage: 'S2', status: 'submitted', budget_usd: 99 }),
      ],
    });
    expect(await committedSpendUsd(f.db, 'me')).toBeCloseTo(4.5 + 10 + 9 + 6 + 0.5, 10);
    expect(f.ops.every((o) => o.op === 'select')).toBe(true);
  });
  it('two runs with caps 60 + 60 cannot both stand against $100: the second is refused once the first holds batches', async () => {
    const f = fakeDb({ rt_runs: [run({ id: 'first', status: 'submitted', budget_usd: 60 })] });
    const committed = await committedSpendUsd(f.db, 'second');
    expect(committed).toBe(60);
    expect(() => checkBudget({ expectedUsd: 5, totalWorstUsd: 8 }, 60, committed)).toThrow(/left of the \$100\.00 study budget/);
    expect(checkBudget({ expectedUsd: 5, totalWorstUsd: 8 }, 40, committed).remainingStudyUsd).toBe(40);
  });
  it('a partial collect with retries pending still counts its cap, and a canceled run with batches counts', async () => {
    const f = fakeDb({ rt_runs: [run({ id: 'p', status: 'collecting', budget_usd: 60, actual_cost_usd: 0.4 }), run({ id: 'q', stage: 'S3', status: 'canceled', budget_usd: 41, batch_ids: ['msgbatch_3'] })] });
    expect(await committedSpendUsd(f.db, 'other')).toBe(101);
    expect(() => checkBudget({ expectedUsd: 1, totalWorstUsd: 1 }, 1, 101)).toThrow(/more than the \$0\.0+ left/);
  });
  it('is 0 before the migration is applied', async () => {
    const f = fakeDb({});
    f.missing.add('rt_runs');
    expect(await committedSpendUsd(f.db, 'x')).toBe(0);
  });
});

describe('B1: no flag lifts the cap or the study budget', () => {
  it('a retry must fit the run\'s own cap AND, with the other runs\' commitments, the study budget (the case that used to pass with --confirm-retries is refused)', () => {
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 9, queuedWorstUsd: 5, committedOthersUsd: 50 })).toThrow(/> the run's cap \$10\.00/);
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 9, queuedWorstUsd: 5, confirmedRetries: true, committedOthersUsd: 50 } as never)).toThrow(/> the run's cap/);      // the old flag is simply ignored
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 4, queuedWorstUsd: 5, committedOthersUsd: 91.01 })).toThrow(/whole-study budget/);
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 4, queuedWorstUsd: 5, committedOthersUsd: 91.01 })).toThrow(BudgetRefusal);
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 4, queuedWorstUsd: 5, committedOthersUsd: 91 })).not.toThrow();      // exactly $100
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 1, queuedWorstUsd: 1, committedOthersUsd: 98 })).not.toThrow();
    expect(STUDY_BUDGET_USD).toBe(100);
  });
});

describe('B1: assertSubmitGate', () => {
  const g = (o: Partial<Parameters<typeof assertSubmitGate>[0]> = {}) => assertSubmitGate({ capUsd: 10, recordedCapUsd: 10, worstCaseUsd: 9.5, committedOthersUsd: 50, ...o });
  it('passes only with the recorded cap, a worst case within it, and a cap that fits beside the other runs', () => {
    expect(() => g()).not.toThrow();
    expect(() => g({ worstCaseUsd: 10 })).not.toThrow();
    expect(() => g({ committedOthersUsd: 90 })).not.toThrow();            // exactly $100
    expect(() => g({ recordedCapUsd: 11 })).toThrow(/differs from the cap recorded/);
    expect(() => g({ worstCaseUsd: 10.01 })).toThrow(/worst case \$10\.01 .* is above the cap \$10\.00; re-estimate with a cap of at least \$10\.01/);
    expect(() => g({ worstCaseUsd: null })).toThrow(/no worst case with a retry allowance/);
    expect(() => g({ committedOthersUsd: 90.01 })).toThrow(/over the \$100\.00 study budget/);
    expect(() => g({ capUsd: 0, recordedCapUsd: 0 })).toThrow(BudgetRefusal);
  });
  it('the old case (worst case 12 against a cap of 10, "accepted") is refused', () => {
    expect(() => g({ worstCaseUsd: 12 })).toThrow(BudgetRefusal);
  });
});

describe('B1: no sequence of runs can have a total worst-case exposure above $100 (retry allowance rule)', () => {
  // A seeded simulation of an operator who tries everything: estimates with random caps, request counts and costs, submits in
  // random order, failures of random size, retries in any interleaving. Failures are retried only as allocateRetries allows
  // (RETRY_SHARE_MAX of the requests); the invariants are checked after every step.
  function lcg(seed: number) { let x = seed; return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; }; }
  interface SimRun { id: string; cap: number; first: number[]; retry2: number[]; retry3: number[]; allowance: number; worst: number; submitted: boolean; spent: number; retried: Map<number, number> }      // retried: request -> attempts made (2 or 3)
  it('over 300 random sessions: sum of worst cases of submitted runs <= $100, retried requests <= 10% (rounded up), every retry fits the run\'s own cap', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = lcg(seed);
      const runs: SimRun[] = [];
      const committedOthers = (id: string) => runs.filter((r) => r.id !== id && r.submitted).reduce((n, r) => n + Math.max(r.cap, r.spent), 0);
      for (let step = 0; step < 40; step++) {
        const action = rnd();
        if (action < 0.35 || runs.length === 0) {
          const n = 1 + Math.floor(rnd() * 300);
          const first = Array.from({ length: n }, () => 0.01 + rnd() * 0.2);
          const retry2 = first.map((f) => f * (1.5 + rnd() * 2)), retry3 = first.map((f) => f * (2 + rnd() * 2));
          const retry = retry2.map((c, i) => c + retry3[i]);        // all retries of one request
          const allowance = retryAllowanceFor(n);
          const worst = first.reduce((a, b) => a + b, 0) + retryAllowanceWorstUsd(retry, allowance);
          const cap = Math.round(worst * (0.7 + rnd() * 0.9) * 100) / 100 + 0.01;
          const id = `r${runs.length}`;
          try { checkBudget({ expectedUsd: first.reduce((a, b) => a + b, 0) * 0.3, totalWorstUsd: worst }, cap, committedOthers(id)); } catch { continue; }       // not recorded
          runs.push({ id, cap, first, retry2, retry3, allowance, worst, submitted: false, spent: 0, retried: new Map() });
        } else if (action < 0.65) {
          const r = runs[Math.floor(rnd() * runs.length)];
          if (r.submitted) continue;
          try { assertSubmitGate({ capUsd: r.cap, recordedCapUsd: r.cap, worstCaseUsd: r.worst, committedOthersUsd: committedOthers(r.id) }); } catch { continue; }
          r.submitted = true;
          r.spent = r.first.reduce((a, b) => a + b, 0) * (0.2 + rnd() * 0.8);              // the first batch costs at most its worst case
        } else {
          const r = runs[Math.floor(rnd() * runs.length)];
          if (!r.submitted) continue;
          // a wave of failures: some requests (first failures, or ones already retried) want a retry; only the allowance gets one
          const failRate = rnd() * 0.5;
          const needs = r.first.map((_, i) => i).filter((i) => (r.retried.get(i) ?? 1) < 3 && (r.retried.has(i) || rnd() < failRate)).map((i) => ({ key: String(i), maxAttempt: r.retried.get(i) ?? 1 }));
          const { allowed, exhausted } = allocateRetries(needs, r.retried.size, r.allowance, RETRY_ORDER_SEED);
          expect(allowed.length + exhausted.length).toBe(needs.length);
          const queued = allowed.reduce((n, k) => n + ((r.retried.get(Number(k)) ?? 1) === 1 ? r.retry2[Number(k)] : r.retry3[Number(k)]), 0);       // one attempt each
          // the retry gate must always pass when only allowed requests are retried (spent <= first-attempt worst, retries <= allowance)
          expect(() => assertRetryBudget({ capUsd: r.cap, spentUsd: r.spent, queuedWorstUsd: queued, committedOthersUsd: committedOthers(r.id) })).not.toThrow();
          for (const k of allowed) r.retried.set(Number(k), (r.retried.get(Number(k)) ?? 1) + 1);
          r.spent += queued * rnd();                                                        // a retry batch costs at most its worst case
        }
        const submitted = runs.filter((r) => r.submitted);
        expect(submitted.reduce((n, r) => n + r.worst, 0)).toBeLessThanOrEqual(STUDY_BUDGET_USD + 1e-6);
        expect(submitted.reduce((n, r) => n + r.cap, 0)).toBeLessThanOrEqual(STUDY_BUDGET_USD + 1e-6);
        for (const r of submitted) {
          expect(r.retried.size).toBeLessThanOrEqual(r.allowance);
          expect(r.retried.size).toBeLessThanOrEqual(Math.ceil(r.first.length * 0.1 + 1e-9));
          expect(r.spent).toBeLessThanOrEqual(r.worst + 1e-6);
          expect(r.spent).toBeLessThanOrEqual(r.cap + 1e-6);
        }
      }
    }
  });
  it('the simulation is not vacuous: sessions do submit several runs and do refuse some', () => {
    let submittedRuns = 0, refused = 0;
    for (let seed = 1; seed <= 50; seed++) {
      const rnd = lcg(seed);
      let committed = 0;
      for (let i = 0; i < 6; i++) {
        const cap = 5 + rnd() * 40, worst = cap * (0.5 + rnd());
        try { assertSubmitGate({ capUsd: cap, recordedCapUsd: cap, worstCaseUsd: worst, committedOthersUsd: committed }); committed += cap; submittedRuns++; } catch { refused++; }
      }
    }
    expect(submittedRuns).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(50);
  });
});

describe('S2: max_tokens is sized per request and expected output never exceeds it', () => {
  it('requestMaxTokens: headroom over the expected output, between the stage floor and the cap', () => {
    expect(MAX_TOKENS_HEADROOM).toBe(2);
    expect(requestMaxTokens(1000, 16_000)).toBe(16_000);              // small expected output: the floor
    expect(requestMaxTokens(20_000, 16_000)).toBe(40_000);            // 2 x expected
    expect(requestMaxTokens(50_000, 16_000)).toBe(MAX_TOKENS_CAP);    // capped
    for (const e of [1, 500, 9_999, 30_000, 63_999]) expect(requestMaxTokens(e, 4_000)).toBeGreaterThanOrEqual(Math.min(e, MAX_TOKENS_CAP));
  });
  it('raisedMaxTokens doubles per truncation and stops at the cap', () => {
    expect(raisedMaxTokens(16_000, 0)).toBe(16_000);
    expect(raisedMaxTokens(16_000, 1)).toBe(32_000);
    expect(raisedMaxTokens(16_000, 2)).toBe(MAX_TOKENS_CAP);
    expect(raisedMaxTokens(16_000, 5)).toBe(MAX_TOKENS_CAP);
  });
  const item = (key: string, out: number, max: number) => ({ key, person_code: 'P0001', promptTokens: 10_000, outputTokens: out, maxTokens: max, words: 1000 });
  it('expected output is clamped to max_tokens, the worst case is never below the expected cost, and over-cap requests are flagged', () => {
    const e = estimateItems(PRICED, [item('ok', 3_000, 8_000), item('huge', 90_000, MAX_TOKENS_CAP), item('exact', 8_000, 8_000)], 8_000);
    expect(e.outputTokens).toBe(3_000 + MAX_TOKENS_CAP + 8_000);
    expect(e.firstAttemptWorstUsd).toBeGreaterThanOrEqual(e.expectedUsd);
    expect(e.overCap).toEqual(['huge']);
    expect(e.maxTokensTotal).toBe(8_000 + MAX_TOKENS_CAP + 8_000);
    // even a mis-sized request (max below expected) cannot make the expected cost exceed the worst case
    const odd = estimateItems(PRICED, [item('odd', 5_000, 1_000)], 1_000);
    expect(odd.expectedUsd).toBeCloseTo(odd.firstAttemptWorstUsd, 12);
  });
  it('worst case = every first attempt at its max_tokens + a retry allowance of 10% of the requests (rounded up), each retried twice at doubled max_tokens, input paid each time', () => {
    const price = priceFor(PRICED);
    const one = (maxTokens: number) => requestCostUsd(price, { inputTokens: 10_000, outputTokens: maxTokens });
    // 2 requests: allowance 1, spent on the dearest retry (b: 64,000 + 64,000)
    const e = estimateItems(PRICED, [item('a', 1_000, 8_000), item('b', 1_000, 40_000)], 8_000);
    expect(e.retryAllowanceRequests).toBe(1);
    expect(e.firstAttemptWorstUsd).toBeCloseTo(one(8_000) + one(40_000), 10);
    expect(e.retryAllowanceWorstUsd).toBeCloseTo(one(MAX_TOKENS_CAP) + one(MAX_TOKENS_CAP), 10);
    expect(e.totalWorstUsd).toBeCloseTo(e.firstAttemptWorstUsd + e.retryAllowanceWorstUsd, 12);
    // 20 requests: allowance 2: the two dearest
    const many = estimateItems(PRICED, Array.from({ length: 20 }, (_, i) => item(`k${i}`, 1_000, i < 2 ? 40_000 : 8_000)), 8_000);
    expect(many.retryAllowanceRequests).toBe(2);
    expect(many.retryAllowanceWorstUsd).toBeCloseTo(2 * (2 * one(MAX_TOKENS_CAP)), 10);
    // far cheaper than "every request on all attempts"
    const allAttempts = many.firstAttemptWorstUsd + 20 * (one(16_000) + one(32_000));
    expect(many.totalWorstUsd).toBeLessThan(allAttempts / 2);
  });
  it('at-cap retries: a stage WITHOUT content retries (S2, S3) prices no retry for a request already at the cap; a stage WITH content retries (S4) still prices every retry', () => {
    const price = priceFor(PRICED);
    const one = (maxTokens: number) => requestCostUsd(price, { inputTokens: 10_000, outputTokens: maxTokens });
    const atCap = [item('a', 1_000, MAX_TOKENS_CAP), item('b', 1_000, MAX_TOKENS_CAP)];
    // truncation-only stage: a request at the cap is never retried (truncated at the cap is final), so the allowance's worst case is 0
    const s2 = estimateItems(PRICED, atCap, MAX_TOKENS_CAP, MAX_TOKENS_CAP, false);
    expect(s2.retryAllowanceWorstUsd).toBe(0);
    expect(s2.totalWorstUsd).toBeCloseTo(2 * one(MAX_TOKENS_CAP), 10);
    // below the cap: 32,000 -> 64,000, then nothing more can differ
    expect(estimateItems(PRICED, [item('a', 1_000, 16_000)], 16_000, MAX_TOKENS_CAP, false).retryAllowanceWorstUsd).toBeCloseTo(one(32_000) + one(MAX_TOKENS_CAP), 10);
    // content-retry stage (S4: an answer whose evidence does not verify is asked again at the same max_tokens): both retries priced at the cap
    const s4 = estimateItems(PRICED, atCap, MAX_TOKENS_CAP, MAX_TOKENS_CAP, true);
    expect(s4.retryAllowanceRequests).toBe(1);
    expect(s4.retryAllowanceWorstUsd).toBeCloseTo(2 * one(MAX_TOKENS_CAP), 10);
    // and that is the default (conservative) when a caller does not say
    expect(estimateItems(PRICED, atCap, MAX_TOKENS_CAP).retryAllowanceWorstUsd).toBeCloseTo(2 * one(MAX_TOKENS_CAP), 10);
  });
  it('retryAllowanceFor: RETRY_SHARE_MAX of the requests rounded up, immune to floating point (0.1 x 30 = 3)', () => {
    expect(RETRY_SHARE_MAX).toBe(0.1);
    expect([0, 1, 2, 10, 11, 30, 100, 101, 1000].map(retryAllowanceFor)).toEqual([0, 1, 1, 1, 2, 3, 10, 11, 100]);
    expect(retryAllowanceWorstUsd([1, 5, 3, 2], 2)).toBe(8);
    expect(retryAllowanceWorstUsd([1], 5)).toBe(1);
  });
  it('allocateRetries: requests already on their retries continue; first failures get a retry only while the allowance has room, in the RECORDED SEEDED order (not key order)', () => {
    const n = (key: string, maxAttempt = 1) => ({ key, maxAttempt });
    const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
    const ranked = [...keys].sort((x, y) => compareStr(seedRank(RETRY_ORDER_SEED, x), seedRank(RETRY_ORDER_SEED, y)));
    const all = keys.map((k) => n(k));
    expect(allocateRetries(all, 0, 2, RETRY_ORDER_SEED)).toEqual({ allowed: ranked.slice(0, 2), exhausted: ranked.slice(2) });
    expect(allocateRetries(all, 1, 2, RETRY_ORDER_SEED)).toEqual({ allowed: ranked.slice(0, 1), exhausted: ranked.slice(1) });
    expect(allocateRetries(all, 0, 0, RETRY_ORDER_SEED)).toEqual({ allowed: [], exhausted: ranked });
    expect(ranked).not.toEqual(keys);                                                                    // the seed really reorders (key order would favour 'a')
    // another seed gives another order (so the choice is not baked into the keys), the same seed always the same
    const other = allocateRetries(all, 0, 3, 'another-seed').allowed;
    expect(allocateRetries(all, 0, 3, 'another-seed').allowed).toEqual(other);
    expect(other).not.toEqual(allocateRetries(all, 0, 3, RETRY_ORDER_SEED).allowed);
    // a request already retried is allowed whatever its rank, and counts toward the allowance
    expect(allocateRetries([n('a', 2), ...keys.slice(1).map((k) => n(k))], 1, 2, RETRY_ORDER_SEED).allowed).toEqual(['a', ranked.filter((k) => k !== 'a')[0]]);
    // stable: once the allowed ones were sent (attempt 2) the rest stays exhausted
    expect(allocateRetries(ranked.slice(2).map((k) => n(k)), 2, 2, RETRY_ORDER_SEED)).toEqual({ allowed: [], exhausted: ranked.slice(2) });
  });
  it('a request exactly at the cap is not flagged; one token above is', () => {
    expect(estimateItems(PRICED, [item('a', MAX_TOKENS_CAP, MAX_TOKENS_CAP)], 1).overCap).toEqual([]);
    expect(estimateItems(PRICED, [item('a', MAX_TOKENS_CAP + 1, MAX_TOKENS_CAP)], 1).overCap).toEqual(['a']);
  });
});

describe('unbilled attempts and the retry plan (review round 3)', () => {
  const ref = (id: number, resultType: RawRef['result_type'], o: Partial<RawRef> = {}): RawRef => ({ id, custom_id: `r_k_s2_${id}`, attempt: id, batch_id: 'b', result_type: resultType, stop_reason: resultType === 'succeeded' ? 'end_turn' : null, err_type: null, err_status: null, usage: null, model_version: null, ...o });
  const state = (last: RawRef, o: Partial<KeyState> = {}): KeyState => ({ last, maxAttempt: last.id, truncated: 0, billed: last.result_type === 'succeeded' ? 1 : 0, firstBilled: last.result_type === 'succeeded' ? last.id : null, repaired: false, ...o });

  it('outcomeOf: expired / canceled / transient errors retry up to attempt 5, then unbilled_attempts_exhausted; non-retryable errors fail at once', () => {
    for (const t of ['expired', 'canceled'] as const) {
      for (let a = 1; a <= 4; a++) expect(outcomeOf(ref(a, t), a, 0)).toMatchObject({ action: 'retry', bumpTokens: false });
      expect(outcomeOf(ref(5, t), 5, 0)).toEqual({ action: 'invalid', error: 'unbilled_attempts_exhausted' });
    }
    expect(outcomeOf(ref(4, 'errored', { err_type: 'overloaded_error' }), 4, 0)).toMatchObject({ action: 'retry' });
    expect(outcomeOf(ref(5, 'errored', { err_type: 'overloaded_error' }), 5, 0)).toEqual({ action: 'invalid', error: 'unbilled_attempts_exhausted' });
    expect(outcomeOf(ref(1, 'errored', { err_type: 'invalid_request_error', err_status: 400 }), 1, 0)).toEqual({ action: 'invalid', error: 'request_error:invalid_request_error' });
  });
  it('outcomeOf: billed truncation retries for 2 billed responses and fails on the third; the billed count, not the attempt number, decides', () => {
    const t = (id: number) => ref(id, 'succeeded', { stop_reason: 'max_tokens', usage: { output_tokens: 8000 } });
    expect(outcomeOf(t(4), 4, 1)).toMatchObject({ action: 'retry', bumpTokens: true });       // attempt 4 but only the first billed response
    expect(outcomeOf(t(3), 3, 3)).toEqual({ action: 'invalid', error: 'truncated_max_tokens' });
    expect(outcomeOf(t(1), 1, 1).action).toBe('retry');
    expect(outcomeOf(ref(1, 'succeeded', { stop_reason: 'max_tokens', usage: { output_tokens: 64_000 } }), 1, 1)).toEqual({ action: 'invalid', error: 'truncated_at_output_cap_64000' });
  });
  it('planRetries: unbilled failures are retried freely and use none of the allowance, even with the allowance at 0', () => {
    const keys = ['a', 'b', 'c'];
    const states = new Map<string, KeyState>([['a', state(ref(1, 'expired'))], ['b', state(ref(2, 'canceled'), { maxAttempt: 2 })], ['c', state(ref(1, 'succeeded', { stop_reason: 'max_tokens', usage: { output_tokens: 100 } }), { truncated: 1 })]]);
    const p = planRetries({ keys, states, contentRetry: new Set(), counts: new Map(), allowance: 0, seed: RETRY_ORDER_SEED });
    expect(p.allowed).toEqual(['a', 'b']);
    expect(p.exhausted).toEqual(['c']);                  // the billed truncation needs allowance room; there is none
    expect(p.retried).toBe(0);
  });
  it('planRetries: an unbilled attempt BEFORE the first billed one does not put a request on the allowance; one AFTER a billed failure does', () => {
    const afterExpiry = state(ref(2, 'succeeded', { stop_reason: 'max_tokens', usage: { output_tokens: 100 } }), { maxAttempt: 2, truncated: 1, firstBilled: 2 });
    const afterBilled = state(ref(3, 'expired'), { maxAttempt: 3, billed: 1, firstBilled: 1, truncated: 1 });
    const p = planRetries({ keys: ['x', 'y'], states: new Map([['x', afterExpiry], ['y', afterBilled]]), contentRetry: new Set(), counts: new Map(), allowance: 1, seed: RETRY_ORDER_SEED });
    expect(p.retried).toBe(1);                           // y only
    expect(p.allowed).toEqual(['y']);                    // y keeps its place on the allowance of 1; x (a first billed failure after an expiry) finds no room
    expect(p.exhausted).toEqual(['x']);
  });
  it('planRetries: a stored retry marker (a row already exists for the last response) means final: nothing to retry', () => {
    const last = ref(1, 'succeeded', { stop_reason: 'max_tokens', usage: { output_tokens: 100 } });
    const p = planRetries({ keys: ['a'], states: new Map([['a', state(last, { truncated: 1 })]]), contentRetry: new Set(), counts: new Map([[last.id, 1]]), allowance: 5, seed: RETRY_ORDER_SEED });
    expect(p).toMatchObject({ allowed: [], exhausted: [] });
  });
});
