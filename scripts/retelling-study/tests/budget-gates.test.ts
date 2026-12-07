/**
 * Review fixes B1, S1, S2: what a run commits of the $100 study budget, the retry gate that no flag can lift, and the
 * per-request max_tokens sizing (expected output never above max_tokens; worst case never below expected).
 */
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { MAX_TOKENS_CAP, MAX_TOKENS_HEADROOM, STUDY_BUDGET_USD, raisedMaxTokens, requestMaxTokens } from '../lib/config';
import { assertRetryBudget, assertSubmitGate, BudgetRefusal, checkBudget, committedSpendUsd, estimateItems, runCommitmentUsd } from '../lib/estimate';
import { priceFor, requestCostUsd } from '../lib/model';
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
    expect(() => checkBudget({ expectedUsd: 5, allAttemptsWorstUsd: 8 }, 60, committed)).toThrow(/left of the \$100\.00 study budget/);
    expect(checkBudget({ expectedUsd: 5, allAttemptsWorstUsd: 8 }, 40, committed).remainingStudyUsd).toBe(40);
  });
  it('a partial collect with retries pending still counts its cap, and a canceled run with batches counts', async () => {
    const f = fakeDb({ rt_runs: [run({ id: 'p', status: 'collecting', budget_usd: 60, actual_cost_usd: 0.4 }), run({ id: 'q', stage: 'S3', status: 'canceled', budget_usd: 41, batch_ids: ['msgbatch_3'] })] });
    expect(await committedSpendUsd(f.db, 'other')).toBe(101);
    expect(() => checkBudget({ expectedUsd: 1, allAttemptsWorstUsd: 1 }, 1, 101)).toThrow(/more than the \$0\.0+ left/);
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
    expect(() => g({ worstCaseUsd: null })).toThrow(/no worst case over all attempts/);
    expect(() => g({ committedOthersUsd: 90.01 })).toThrow(/over the \$100\.00 study budget/);
    expect(() => g({ capUsd: 0, recordedCapUsd: 0 })).toThrow(BudgetRefusal);
  });
  it('the old case (worst case 12 against a cap of 10, "accepted") is refused', () => {
    expect(() => g({ worstCaseUsd: 12 })).toThrow(BudgetRefusal);
  });
});

describe('B1: no sequence of runs can have a total worst-case exposure above $100', () => {
  // A seeded simulation of an operator who tries everything: estimates with random caps and worst cases, submits in random order,
  // retries, in any interleaving. The only things allowed are what the gates allow; the invariant is checked after every step.
  function lcg(seed: number) { let x = seed; return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; }; }
  interface SimRun { id: string; cap: number; worst: number; submitted: boolean; spent: number }
  it('over 300 random sessions: sum of worst cases of submitted runs <= $100, and every retry keeps spend within its own cap', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = lcg(seed);
      const runs: SimRun[] = [];
      const committedOthers = (id: string) => runs.filter((r) => r.id !== id && r.submitted).reduce((n, r) => n + Math.max(r.cap, r.spent), 0);
      for (let step = 0; step < 40; step++) {
        const action = rnd();
        if (action < 0.35 || runs.length === 0) {
          const cap = Math.round(rnd() * 70 * 100) / 100 + 0.01;
          const worst = Math.round(cap * (0.3 + rnd() * 1.2) * 100) / 100;
          const id = `r${runs.length}`;
          try { checkBudget({ expectedUsd: Math.min(worst, cap) * 0.2, allAttemptsWorstUsd: worst }, cap, committedOthers(id)); } catch { continue; }       // not recorded
          runs.push({ id, cap, worst, submitted: false, spent: 0 });
        } else if (action < 0.7) {
          const r = runs[Math.floor(rnd() * runs.length)];
          if (r.submitted) continue;
          try { assertSubmitGate({ capUsd: r.cap, recordedCapUsd: r.cap, worstCaseUsd: r.worst, committedOthersUsd: committedOthers(r.id) }); } catch { continue; }
          r.submitted = true;
          r.spent = r.worst * rnd() * 0.5;              // first batch
        } else {
          const r = runs[Math.floor(rnd() * runs.length)];
          if (!r.submitted) continue;
          const queued = rnd() * r.worst * 0.5;
          try { assertRetryBudget({ capUsd: r.cap, spentUsd: r.spent, queuedWorstUsd: queued, committedOthersUsd: committedOthers(r.id) }); } catch { continue; }
          r.spent += queued * rnd();                    // a retry batch costs at most its worst case
        }
        const submitted = runs.filter((r) => r.submitted);
        expect(submitted.reduce((n, r) => n + r.worst, 0)).toBeLessThanOrEqual(STUDY_BUDGET_USD + 1e-6);
        expect(submitted.reduce((n, r) => n + r.cap, 0)).toBeLessThanOrEqual(STUDY_BUDGET_USD + 1e-6);
        for (const r of submitted) expect(r.spent).toBeLessThanOrEqual(r.cap + 1e-6);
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
  it('the worst case over all attempts prices every request on all 3 attempts at the doubled max_tokens, input paid each time', () => {
    const price = priceFor(PRICED);
    const e = estimateItems(PRICED, [item('a', 1_000, 8_000), item('b', 1_000, 40_000)], 8_000);
    const one = (maxTokens: number) => requestCostUsd(price, { inputTokens: 10_000, outputTokens: maxTokens });
    expect(e.allAttemptsWorstUsd).toBeCloseTo(one(8_000) + one(16_000) + one(32_000) + one(40_000) + one(MAX_TOKENS_CAP) + one(MAX_TOKENS_CAP), 10);
    expect(e.allAttemptsWorstUsd).toBeGreaterThan(e.firstAttemptWorstUsd * 2);
  });
  it('a request exactly at the cap is not flagged; one token above is', () => {
    expect(estimateItems(PRICED, [item('a', MAX_TOKENS_CAP, MAX_TOKENS_CAP)], 1).overCap).toEqual([]);
    expect(estimateItems(PRICED, [item('a', MAX_TOKENS_CAP + 1, MAX_TOKENS_CAP)], 1).overCap).toEqual(['a']);
  });
});
