import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { CAP_PER_PERSON, LONG_CONTEXT_GUARD_TOKENS, LONG_RUN_MIN_TELLINGS, STUDY_BUDGET_USD } from '../lib/config';
import {
  applyExclusions, assertPilotSha, CohortError, exclusionFlowLines, expectedPilotSha, pairsFor, readPilotSampleFile, selectPeople, type PilotSample, type StudyPerson,
} from '../lib/cohort';
import {
  approxTokens, assertRetryBudget, BudgetRefusal, checkBudget, committedSpendUsd, estimateItems, formatProjection, projectFullFromPilot, queuedRetriesWorstUsd,
} from '../lib/estimate';
import { PriceMissingError, priceFor, requestCostUsd, usageCostUsd } from '../lib/model';
import { sha256Hex } from '../lib/hash';
import { fakeDb } from './fakes';

// Ids come from the app's own price table so no model id is written in this file either.
const PRICED = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const UNPRICED = `${PRICED}-not-in-the-price-table-zz`;

describe('price lookup and batch arithmetic', () => {
  it('reads the app price table and halves it for batch calls', () => {
    const p = priceFor(PRICED);
    expect(p).toBe(MODEL_PRICES[PRICED]);
    // per-million rates times tokens, then x0.5
    expect(requestCostUsd(p, { inputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(p.inputPerM * 0.5, 10);
    expect(requestCostUsd(p, { inputTokens: 0, outputTokens: 1_000_000 })).toBeCloseTo(p.outputPerM * 0.5, 10);
    expect(requestCostUsd(p, { inputTokens: 10_000, outputTokens: 1_000 })).toBeCloseTo((10_000 * p.inputPerM + 1_000 * p.outputPerM) / 1e6 / 2, 12);
  });
  it('a dated snapshot of a priced model resolves; an unknown model throws PriceMissingError instead of guessing', () => {
    expect(priceFor(`${PRICED}-20261101`)).toBe(MODEL_PRICES[PRICED]);
    expect(() => priceFor(UNPRICED)).toThrow(PriceMissingError);
    expect(() => priceFor(UNPRICED)).toThrow(/refusing to estimate/);
    expect(() => priceFor(UNPRICED, {})).toThrow(PriceMissingError);
  });
  it('actual usage cost (batch rate, cache fields)', () => {
    const p = priceFor(PRICED);
    expect(usageCostUsd(PRICED, { input_tokens: 2_000, output_tokens: 500 })).toBeCloseTo((2_000 * p.inputPerM + 500 * p.outputPerM) / 2e6, 12);
    expect(() => usageCostUsd(UNPRICED, { input_tokens: 1, output_tokens: 1 })).toThrow(PriceMissingError);
  });
});

describe('estimateItems', () => {
  const mk = (n: number, prompt: number, out: number, max: number) =>
    Array.from({ length: n }, (_, i) => ({ key: `k${i}`, person_code: `P000${i}`, promptTokens: prompt, outputTokens: out, maxTokens: max, words: 1000 }));
  it('expected = counted input + assumed output; worst = every response at max_tokens; both at batch rates', () => {
    const p = priceFor(PRICED);
    const e = estimateItems(PRICED, mk(10, 10_000, 2_000, 16_000), 16_000);
    const one = (inp: number, out: number) => (inp * p.inputPerM + out * p.outputPerM) / 2e6;
    expect(e).toMatchObject({ requests: 10, inputTokens: 100_000, outputTokens: 20_000, maxTokens: 16_000, meanPromptTokens: 10_000, oversize: [] });
    expect(e.expectedUsd).toBeCloseTo(10 * one(10_000, 2_000), 10);
    expect(e.firstAttemptWorstUsd).toBeCloseTo(10 * one(10_000, 16_000), 10);
    expect(e.firstAttemptWorstUsd).toBeGreaterThan(e.expectedUsd);
  });
  it('a hand-computed case at $2 / $10 per million before the 50% batch discount', () => {
    if (!(MODEL_PRICES[PRICED].inputPerM === 2 && MODEL_PRICES[PRICED].outputPerM === 10)) return;   // table moved; the generic test above still holds
    expect(estimateItems(PRICED, mk(1, 10_000, 1_000, 8_000), 8_000).expectedUsd).toBeCloseTo(0.015, 12);   // 10k x $1 + 1k x $5 per million
  });
  it('flags requests over the long-context guard', () => {
    expect(estimateItems(PRICED, mk(2, LONG_CONTEXT_GUARD_TOKENS + 1, 100, 1000), 1000).oversize).toEqual(['k0', 'k1']);
    expect(estimateItems(PRICED, mk(2, LONG_CONTEXT_GUARD_TOKENS, 100, 1000), 1000).oversize).toEqual([]);
  });
  it('refuses a model without a price row', () => expect(() => estimateItems(UNPRICED, mk(1, 1, 1, 1), 1)).toThrow(PriceMissingError));
  it('the offline approximation overstates (characters / 3.5)', () => {
    expect(approxTokens(3500)).toBe(1000);
    expect(approxTokens(3501)).toBe(1001);
  });
});

describe('budget refusal', () => {
  const est = { expectedUsd: 12, firstAttemptWorstUsd: 30 };
  it('requires an explicit positive cap', () => {
    expect(() => checkBudget(est, undefined, 0)).toThrow(/--budget-usd <cap> is required/);
    for (const bad of [0, -5, NaN, Infinity]) expect(() => checkBudget(est, bad, 0)).toThrow(BudgetRefusal);
  });
  it('refuses when the expected cost is over the cap', () => {
    expect(() => checkBudget(est, 11.99, 0)).toThrow(/expected cost \$12\.00 exceeds the cap \$11\.99/);
    expect(checkBudget(est, 12, 0).budgetUsd).toBe(12);
  });
  it('refuses a cap above what is left of the $100 study budget (other runs counted)', () => {
    expect(STUDY_BUDGET_USD).toBe(100);
    expect(() => checkBudget(est, 101, 0)).toThrow(/left of the \$100\.00 study budget/);
    expect(() => checkBudget(est, 40, 70)).toThrow(/\$30\.00 left/);
    expect(checkBudget(est, 30, 70).remainingStudyUsd).toBe(30);
  });
  it('a first-attempt worst case above the cap is reported, not refused', () => {
    expect(checkBudget(est, 20, 0).worstCaseAboveCap).toBe(true);
    expect(checkBudget(est, 40, 0).worstCaseAboveCap).toBe(false);
  });
  it('retries: spent + queued worst case must stay within the cap unless confirmed', () => {
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 6, queuedWorstUsd: 5 })).toThrow(/retry budget exceeded/);
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 6, queuedWorstUsd: 4 })).not.toThrow();
    expect(() => assertRetryBudget({ capUsd: 10, spentUsd: 6, queuedWorstUsd: 5, confirmedRetries: true })).not.toThrow();
  });
  it('queued retries are priced on their own counted prompts at max_tokens', () => {
    const p = priceFor(PRICED);
    const usd = queuedRetriesWorstUsd(PRICED, [{ key: 'a', maxTokens: 32_000 }, { key: 'b', maxTokens: 32_000 }], { a: 10_000, b: 20_000, c: 1 });
    expect(usd).toBeCloseTo(((10_000 + 20_000) * p.inputPerM + 64_000 * p.outputPerM) / 2e6, 10);
    expect(() => queuedRetriesWorstUsd(PRICED, [{ key: 'a', maxTokens: 1 }], {})).toThrow(/re-estimate/);
  });
  it('committed spend counts other S2-S4 runs once submitted (actual, else estimate), never S1, estimated-only or canceled runs, nor itself', async () => {
    const f = fakeDb({
      rt_runs: [
        { id: 'a', stage: 'S2', status: 'completed', estimated_cost_usd: 5, actual_cost_usd: 4.5 },
        { id: 'b', stage: 'S3', status: 'submitted', estimated_cost_usd: 7, actual_cost_usd: null },
        { id: 'c', stage: 'S4', status: 'estimated', estimated_cost_usd: 50, actual_cost_usd: null },
        { id: 'd', stage: 'S4', status: 'canceled', estimated_cost_usd: 9, actual_cost_usd: null },
        { id: 'e', stage: 'S1', status: 'completed', estimated_cost_usd: 0, actual_cost_usd: 0 },
        { id: 'me', stage: 'S2', status: 'submitted', estimated_cost_usd: 3, actual_cost_usd: null },
      ],
    });
    expect(await committedSpendUsd(f.db, 'me')).toBeCloseTo(11.5, 10);
    expect(f.ops.every((o) => o.op === 'select')).toBe(true);
  });
});

describe('projection of the full cohort from the pilot', () => {
  it('mean cost per pilot person in each group times the full group size', () => {
    const pilot = [
      { person_code: 'P1', group: '2' as const, usd: 0.2 }, { person_code: 'P2', group: '2' as const, usd: 0.4 },
      { person_code: 'P3', group: '3-5' as const, usd: 1 }, { person_code: 'P3', group: '3-5' as const, usd: 1 },     // two requests of one person add up
      { person_code: 'P4', group: '6+' as const, usd: 3 },
    ];
    const r = projectFullFromPilot(pilot, { '2': 100, '3-5': 10, '6+': 2 });
    expect(r.groups.map((g) => [g.group, g.pilotPeople, g.meanUsdPerPerson, g.projectedUsd])).toEqual([['2', 2, 0.30000000000000004, 30.000000000000004], ['3-5', 1, 2, 20], ['6+', 1, 3, 6]]);
    expect(r.total).toBeCloseTo(56, 10);
    expect(projectFullFromPilot(pilot, { '2': 100 }).missingGroups).toEqual(['3-5', '6+']);
    expect(formatProjection('S2', r)[0]).toMatch(/projected full cohort, S2: \$56\.00/);
  });
});

// ---- cohort ---------------------------------------------------------------------------------------------------

const vid = (code: string, i: number) => ({ person_code: code, video_id: `${code}-v${i}` }) as never;
const person = (code: string, prepared: number, selected = Math.min(prepared, CAP_PER_PERSON)) => ({
  person_code: code, prepared: Array.from({ length: prepared }, (_, i) => vid(code, i)), selected: Array.from({ length: selected }, (_, i) => vid(code, i)),
}) as never;
const cohort = [person('P0001', 2), person('P0002', 4), person('P0003', 7), person('P0004', 12), person('P0005', 10), person('P0006', 3)];
const sample: PilotSample = {
  kind: 'retelling-study-pilot-sample', seed: 's', snapshot_run_id: 'rt-s0-20261207', per_group: 1, thresholds: {},
  frame: { cohort_people: cohort.length, available: {} }, person_codes: { '2': ['P0001'], '3-5': ['P0002'], '6+': ['P0003'] },
};

describe('selectPeople by mode', () => {
  it('pilot: exactly the sampled people, capped tellings, in person-code order', () => {
    const r = selectPeople({ mode: 'pilot', cohort, pilot: sample });
    expect(r.map((p) => [p.person_code, p.group, p.videos.length])).toEqual([['P0001', '2', 2], ['P0002', '3-5', 4], ['P0003', '6+', 4]]);
  });
  it('pilot refuses a missing person, a changed group, and a missing sample', () => {
    expect(() => selectPeople({ mode: 'pilot', cohort, pilot: { ...sample, person_codes: { ...sample.person_codes, '2': ['P0099'] } } })).toThrow(/no longer in the S1 cohort/);
    expect(() => selectPeople({ mode: 'pilot', cohort, pilot: { ...sample, person_codes: { ...sample.person_codes, '2': ['P0002'] } } })).toThrow(/now has 4 tellings/);
    expect(() => selectPeople({ mode: 'pilot', cohort })).toThrow(CohortError);
  });
  it('full: everyone, at most 4 tellings each', () => {
    const r = selectPeople({ mode: 'full', cohort });
    expect(r.map((p) => p.videos.length)).toEqual([2, 4, 4, 4, 4, 3]);
  });
  it('long_run: only people with 10+ tellings after S1, with ALL their tellings', () => {
    expect(LONG_RUN_MIN_TELLINGS).toBe(10);
    const r = selectPeople({ mode: 'long_run', cohort });
    expect(r.map((p) => [p.person_code, p.videos.length])).toEqual([['P0004', 12], ['P0005', 10]]);
  });
});

describe('pairsFor', () => {
  const t = [1, 2, 3, 4].map((i) => ({ video_id: `v${i}`, date_ms: i * 1000 }));
  it('pilot / full: consecutive pairs plus first-to-last for 3+ tellings', () => {
    expect(pairsFor('full', t).map((p) => `${p.a}>${p.b}:${p.kind}`)).toEqual(['v1>v2:consecutive', 'v2>v3:consecutive', 'v3>v4:consecutive', 'v1>v4:first_last']);
    expect(pairsFor('pilot', t.slice(0, 2))).toHaveLength(1);
  });
  it('long_run: consecutive only', () => {
    expect(pairsFor('long_run', t).map((p) => p.kind)).toEqual(['consecutive', 'consecutive', 'consecutive']);
  });
  it('time order, not input order', () => {
    expect(pairsFor('full', [t[2], t[0], t[1]]).map((p) => `${p.a}>${p.b}`)).toEqual(['v1>v2', 'v2>v3', 'v1>v3']);
  });
});

describe('S2 exclusions: narrated readings leave first, then people with fewer than 2 tellings', () => {
  const people: StudyPerson[] = [
    { person_code: 'P0001', group: '2', videos: ['a1', 'a2'] },
    { person_code: 'P0002', group: '3-5', videos: ['b1', 'b2', 'b3'] },
    { person_code: 'P0003', group: '2', videos: ['c1', 'c2'] },
  ];
  it('drops the narrated telling and leaves a person with 1 telling out of the study altogether', () => {
    const r = applyExclusions(people, new Map([['a1', 'narrated_reading'], ['b3', 'no_nde_segment'], ['c2', 'target_not_confident']] as const));
    expect(r.people.map((p) => [p.person_code, p.videos])).toEqual([['P0002', ['b1', 'b2']]]);
    expect(r.droppedPeople).toEqual(['P0001', 'P0003']);
    expect(r.excluded.narrated_reading).toEqual(['a1']);
    expect(r.excluded.no_nde_segment).toEqual(['b3']);
    expect(r.excluded.target_not_confident).toEqual(['c2']);
    expect([r.tellingsIn, r.tellingsOut]).toEqual([7, 2]);
  });
  it('exactly 2 left stays; nothing excluded changes nothing', () => {
    expect(applyExclusions(people, new Map([['b1', 'segmentation_failed']] as const)).people.map((p) => p.person_code)).toEqual(['P0001', 'P0002', 'P0003']);
    const none = applyExclusions(people, new Map());
    expect(none.people).toEqual(people);
    expect(none.droppedPeople).toEqual([]);
  });
  it('the narrated-reading step is its own line in the flow', () => {
    const lines = exclusionFlowLines(applyExclusions(people, new Map([['a1', 'narrated_reading']] as const)));
    expect(lines).toContain('  excluded, narrated reading: 1');
    expect(lines[0]).toBe('tellings in: 7');
    expect(lines.at(-1)).toBe('tellings out: 5');
  });
});

describe('pilot sample SHA', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rt-pilot-'));
  const file = path.join(dir, 'pilot_sample.json');
  const text = JSON.stringify(sample, null, 2) + '\n';
  writeFileSync(file, text);
  const sha = sha256Hex(text);
  it('the file hash is the SHA-256 of its exact bytes', () => expect(readPilotSampleFile(file).sha256).toBe(sha));
  it('--pilot-sha or a recorded sha is needed; they must agree and be hex', () => {
    expect(expectedPilotSha(sha, undefined)).toBe(sha);
    expect(expectedPilotSha(undefined, sha)).toBe(sha);
    expect(expectedPilotSha(sha.toUpperCase(), sha)).toBe(sha);
    expect(() => expectedPilotSha(undefined, undefined)).toThrow(/needs --pilot-sha/);
    expect(() => expectedPilotSha('f'.repeat(64), sha)).toThrow(/does not equal the SHA-256 recorded/);
    expect(() => expectedPilotSha('abc', undefined)).toThrow(/not a SHA-256/);
  });
  it('refuses a file whose hash differs (one byte changed)', () => {
    expect(() => assertPilotSha(sha, sha)).not.toThrow();
    writeFileSync(file, text.replace('"seed": "s"', '"seed": "t"'));
    const changed = readPilotSampleFile(file).sha256;
    expect(changed).not.toBe(sha);
    expect(() => assertPilotSha(changed, sha)).toThrow(/differs from the expected/);
  });
  it('refuses a file that is not a pilot sample', () => {
    writeFileSync(file, '{"kind":"other"}');
    expect(() => readPilotSampleFile(file)).toThrow(/not a retelling-study pilot sample/);
    writeFileSync(file, 'not json');
    expect(() => readPilotSampleFile(file)).toThrow(/not valid JSON/);
  });
});
