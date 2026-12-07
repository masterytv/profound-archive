/**
 * Review fixes B1, S1, S2: what a run commits of the $100 study budget, the retry gate that no flag can lift, and the
 * per-request max_tokens sizing (expected output never above max_tokens; worst case never below expected).
 */
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { MAX_TOKENS_CAP, MAX_TOKENS_HEADROOM, STUDY_BUDGET_USD, raisedMaxTokens, requestMaxTokens } from '../lib/config';
import { assertRetryBudget, BudgetRefusal, checkBudget, committedSpendUsd, estimateItems, runCommitmentUsd } from '../lib/estimate';
import { fakeDb } from './fakes';

const PRICED = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const run = (o: Record<string, unknown>) => ({ id: 'x', stage: 'S2', status: 'submitted', estimated_cost_usd: 3, budget_usd: 60, actual_cost_usd: null, batch_ids: ['pending:2026-12-07T12:00:00.000Z:2:abcdef123456', 'msgbatch_1'], ...o });

describe('B1: runCommitmentUsd', () => {
  it('a submitted or collecting run counts max(cap, actual), not its cheap estimate', () => {
    expect(runCommitmentUsd(run({ status: 'submitted' }))).toBe(60);
    expect(runCommitmentUsd(run({ status: 'collecting', actual_cost_usd: 1.5 }))).toBe(60);
    expect(runCommitmentUsd(run({ status: 'collecting', actual_cost_usd: 75 }))).toBe(75);       // spent beyond the cap with --confirm-retries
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
    expect(() => checkBudget({ expectedUsd: 5, firstAttemptWorstUsd: 8 }, 60, committed)).toThrow(/left of the \$100\.00 study budget/);
    expect(checkBudget({ expectedUsd: 5, firstAttemptWorstUsd: 8 }, 40, committed).remainingStudyUsd).toBe(40);
  });
  it('a partial collect with retries pending still counts its cap, and a canceled run with batches counts', async () => {
    const f = fakeDb({ rt_runs: [run({ id: 'p', status: 'collecting', budget_usd: 60, actual_cost_usd: 0.4 }), run({ id: 'q', stage: 'S3', status: 'canceled', budget_usd: 41, batch_ids: ['msgbatch_3'] })] });
    expect(await committedSpendUsd(f.db, 'other')).toBe(101);
    expect(() => checkBudget({ expectedUsd: 1, firstAttemptWorstUsd: 1 }, 1, 101)).toThrow(/more than the \$0\.0+ left/);
  });
  it('is 0 before the migration is applied', async () => {
    const f = fakeDb({});
    f.missing.add('rt_runs');
    expect(await committedSpendUsd(f.db, 'x')).toBe(0);
  });
});

describe('S1: --confirm-retries lifts the cap, never the study budget', () => {
  it('without the flag the cap applies; with it only the study budget does', () => {
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 9, queuedWorstUsd: 5 })).toThrow(/Re-run with --confirm-retries/);
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 9, queuedWorstUsd: 5, confirmedRetries: true, committedOthersUsd: 50 })).not.toThrow();
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 9, queuedWorstUsd: 5, confirmedRetries: true, committedOthersUsd: 86.5 })).toThrow(/whole-study budget \(no flag overrides this\)/);
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 9, queuedWorstUsd: 5, confirmedRetries: true, committedOthersUsd: 86 })).not.toThrow();      // exactly $100
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 1, queuedWorstUsd: 1, committedOthersUsd: 98 })).not.toThrow();                             // within cap and budget
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 1, queuedWorstUsd: 1, committedOthersUsd: 98.5 })).toThrow(BudgetRefusal);
    expect(STUDY_BUDGET_USD).toBe(100);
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
  it('a request exactly at the cap is not flagged; one token above is', () => {
    expect(estimateItems(PRICED, [item('a', MAX_TOKENS_CAP, MAX_TOKENS_CAP)], 1).overCap).toEqual([]);
    expect(estimateItems(PRICED, [item('a', MAX_TOKENS_CAP + 1, MAX_TOKENS_CAP)], 1).overCap).toEqual(['a']);
  });
});
