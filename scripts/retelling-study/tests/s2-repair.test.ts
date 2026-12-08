/**
 * The S2 floor of 64,000 and the one-time repair of truncated S2 requests (`--repair-truncated`, owner decision 2026-12-08).
 * In-memory database + fake Anthropic client: no network, no real API, no real database.
 */
import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { MAX_TOKENS_CAP, OUTPUT_ASSUMPTION, REPAIR_MAX_TOKENS, RETRY_ORDER_SEED, S2_LEGACY_OUTPUT_MODEL, STAGE_SETTINGS, TRUNCATED_AT_CAP_ERROR, recordedOutputModel, s2OutputModelOfRun, type OutputModel } from '../lib/config';
import {
  cancelRepair, collectRun, estimateRepair, estimateRun, fetchRun, isRepairCustomId, outcomeOf, planRetries, reconcileRepairRecord, recordEstimate, recordRepairEstimate,
  repairRunIdOf, selectRepairTargets, submitRepair, submitRun, type EngineCtx, type KeyState, type RawRef,
} from '../lib/engine';
import { BudgetRefusal, estimateItems, estimateRepairItems, runCommitmentUsd } from '../lib/estimate';
import { applyExclusions, EXCLUSION_LABELS, type ExclusionReason } from '../lib/cohort';
import { stageParams } from '../lib/stage-common';
import { compareStr, seedRank, sha256Hex, wordCount } from '../lib/hash';
import { priceFor, requestCostUsd } from '../lib/model';
import { loadStagePrompt } from '../lib/rt-prompts';
import type { SnapshotRow } from '../lib/snapshot';
import { runStage, type StageHooks } from '../lib/stage-cli';
import { realBatchIds } from '../lib/batch-rt';
import { parseCustomId } from '../../book-tally/lib/batch';
import { makeS2Stage, s2FromRun } from '../s2/stage';
import { classifyTelling } from '../s2/logic';
import { readS2Segments } from '../s3/stage';
import { world, fakeDb, type FakeDb, type Row } from './fakes';
import { checkRow } from './rt-checks';

const MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const SNAP = 'rt-s0-20261207';
const PILOT_FLOOR = 16_000;                       // what the S2 pilot ran with
const TEXT =
  'So the accident happened on a rainy night in March and I was taken to the hospital by ambulance. ' +
  'The doctors said my heart stopped on the table. ' +
  'Then I floated above my body and saw them working on me and I went through a tunnel toward a bright light and felt peace.';
const goodAnswer = JSON.stringify({
  narrated_reading: false, target_person_confident: true,
  segments: [
    { speaker: 'EXPERIENCER', segment_type: 'BACKSTORY', event_id: null, start_quote: 'So the accident happened on a rainy night', end_quote: 'taken to the hospital by ambulance' },
    { speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: 'accident-1', start_quote: 'The doctors said my heart stopped on the table', end_quote: 'bright light and felt peace' },
  ],
});

type Result = { type: 'succeeded'; message: unknown } | { type: 'errored'; error: unknown } | { type: 'expired' };
const msg = (text: string, stop = 'end_turn', usage: Record<string, number> = {}) => ({
  id: 'msg_x', type: 'message', role: 'assistant', model: `${MODEL}-20261101`, stop_reason: stop, stop_sequence: null,
  content: [{ type: 'text', text }], usage: { input_tokens: 5000, output_tokens: 700, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage },
});
const truncated = (outputTokens: number): Result => ({ type: 'succeeded', message: msg('{"narrated_reading":', 'max_tokens', { output_tokens: outputTokens }) });
const good = (): Result => ({ type: 'succeeded', message: msg(goodAnswer) });

class FakeAnthropic {
  created: Array<{ id: string; requests: Array<{ custom_id: string; params: Record<string, any> }> }> = [];
  counted = 0;
  constructor(public responder: (customId: string, params: Record<string, any>) => Result = () => good(), public tokens = 5000) {}
  messages = {
    countTokens: async () => { this.counted++; return { input_tokens: this.tokens }; },
    batches: {
      create: async ({ requests }: { requests: Array<{ custom_id: string; params: Record<string, any> }> }) => {
        const id = `msgbatch_${this.created.length + 1}`;
        this.created.push({ id, requests });
        return { id, processing_status: 'in_progress' };
      },
      retrieve: async (id: string) => {
        const b = this.created.find((x) => x.id === id)!;
        return { id, processing_status: 'ended', request_counts: { processing: 0, succeeded: b.requests.length, errored: 0, canceled: 0, expired: 0 } };
      },
      list: () => (async function* () { /* nothing hidden */ })(),
      results: async (id: string) => {
        const b = this.created.find((x) => x.id === id)!;
        const self = this;
        return (async function* () { for (const r of b.requests) yield { custom_id: r.custom_id, result: self.responder(r.custom_id, r.params) }; })();
      },
    },
  };
  asClient() { return this as unknown as Anthropic; }
}

const snapRows = (texts: Record<string, string>): SnapshotRow[] =>
  Object.entries(texts).map(([video_id, text]) => ({
    video_id, person_key: `profile:${video_id}`, person_code: 'P0001', transcript_column: 'subtitles_punctuated', transcript_sha256: sha256Hex(text), word_count: wordCount(text),
    upload_date: '2020-01-01T00:00:00Z', created_at_source: '2020-01-01T00:00:00Z', title: null, channel_name: null, description: null, cutoff_ts: '2026-12-07T00:00:00Z',
  }));

function setup(texts: Record<string, string>) {
  const snap = snapRows(texts);
  const seed: Record<string, Row[]> = {
    ...world(Object.entries(texts).map(([id, text]) => ({ id, text }))),
    rt_runs: [{ id: SNAP, stage: 'S0', status: 'completed', params: { summary: { videos: snap.length } }, batch_ids: [] }],
    rt_snapshot: snap.map((r) => ({ run_id: SNAP, ...r })),
    rt_prompts: [], rt_raw_responses: [], rt_segments: [],
  };
  const f: FakeDb = fakeDb(seed, { validate: (table, row, tables) => checkRow(table, row, tables) });
  const logs: string[] = [];
  const ctxFor = (client: FakeAnthropic): EngineCtx => ({
    db: f.db, makeClient: () => client.asClient(), log: (l) => logs.push(l), now: () => new Date('2026-12-08T12:00:00Z'), sleep: async () => undefined, pollMs: 1,
  });
  const defFor = (runId: string, maxTokens: number, outputModel?: OutputModel) => makeS2Stage({
    db: f.db, runId, model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens, prompt: loadStagePrompt('segment'), snapshotRunId: SNAP, snapshotRows: snap, outputModel,
    plan: { people: [{ person_code: 'P0001', group: '2', videos: Object.keys(texts) }] },
  });
  return { f, logs, ctxFor, defFor, texts, snap };
}

const keysOf = (n: number) => Array.from({ length: n }, (_, i) => `v${String(i + 1).padStart(2, '0')}`);
const nonSelectOps = (f: FakeDb) => f.ops.filter((o) => o.op !== 'select');
const price = () => priceFor(MODEL);
const worstOf = (n: number, input = 5000) => n * requestCostUsd(price(), { inputTokens: input, outputTokens: REPAIR_MAX_TOKENS });

/**
 * The pilot, in miniature: 12 tellings, the first attempt of v01 and v02 finishes, the other 10 are cut off at 16,000. The retry allowance is
 * 10% of 12, rounded up = 2: two of the 10 are left waiting for a retry, 8 are marked retry_allowance_exhausted. Nothing is resubmitted.
 */
async function pilotInMiniature(opts: { repair?: (customId: string) => Result; tight?: boolean; billFirst?: number } = {}) {
  const keys = keysOf(12);
  const s = setup(Object.fromEntries(keys.map((k) => [k, TEXT])));
  const runId = 'rt-s2-rp';
  const client = new FakeAnthropic((id) => {
    if (isRepairCustomId(id)) return opts.repair ? opts.repair(id) : good();
    // opts.billFirst: the first answers are billed with this many input tokens (a run that has spent its cap's headroom)
    if (/_v0[12]_s2_1$/.test(id)) return opts.billFirst ? { type: 'succeeded', message: msg(goodAnswer, 'end_turn', { input_tokens: opts.billFirst }) } : good();
    return truncated(16_000);
  });
  const ctx = s.ctxFor(client);
  const def = s.defFor(runId, PILOT_FLOOR);
  // tight: the run's cap is exactly its worst case rounded up to the cent (so the run has no headroom beyond its own worst case)
  const probe = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: 50 });
  const cap = opts.tight ? Math.ceil(probe.est.totalWorstUsd * 100) / 100 : 20;
  const outcome = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: cap });
  await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params: { snapshot_run_id: SNAP }, outcome, budgetUsd: cap, script: 't', gitSha: null });
  await submitRun(ctx, def, (await fetchRun(s.f.db, runId))!, { budgetUsd: cap });
  const first = await collectRun(ctx, def, (await fetchRun(s.f.db, runId))!, { noWait: false });
  const ranked = keys.filter((k) => k !== 'v01' && k !== 'v02').sort((x, y) => compareStr(seedRank(RETRY_ORDER_SEED, x), seedRank(RETRY_ORDER_SEED, y)));
  return { s, client, ctx, def, runId, cap, keys, first, waiting: ranked.slice(0, 2), exhausted: ranked.slice(2), truncatedKeys: ranked };
}

const run = async (s: ReturnType<typeof setup>, id: string) => (await fetchRun(s.f.db, id))!;

describe('S2 starts at max_tokens 64,000', () => {
  it('the S2 and S3 floors are the cap (64,000); S4 keeps its floor; the cap itself is not raised', () => {
    expect(STAGE_SETTINGS.S2.maxTokens).toBe(64_000);
    expect(STAGE_SETTINGS.S2.maxTokens).toBe(MAX_TOKENS_CAP);
    expect(MAX_TOKENS_CAP).toBe(64_000);
    expect(STAGE_SETTINGS.S3.maxTokens).toBe(64_000);
    expect(STAGE_SETTINGS.S4.maxTokens).toBe(16_000);
  });
  it('every S2 first attempt is sent with max_tokens 64,000, whatever the length of the telling; the estimate prices that worst case and keeps an expected cost', async () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 97}`).join(' ');
    const s = setup({ v01: TEXT, v02: words(20_000) });
    const client = new FakeAnthropic();
    const ctx = s.ctxFor(client);
    const def = s.defFor('rt-s2-f1', STAGE_SETTINGS.S2.maxTokens);
    const out = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: 20 });
    expect(out.items.map((i) => i.maxTokens)).toEqual([64_000, 64_000]);
    // the assumed output is the pilot's observed mean of finished answers, flat (reasoning does not follow the length)
    expect(OUTPUT_ASSUMPTION.S2).toMatchObject({ thinking: 7083, perUnit: 0 });
    expect(out.items.map((i) => i.outputTokens)).toEqual([7083, 7083]);
    const one = (o: number) => requestCostUsd(price(), { inputTokens: 5000, outputTokens: o });
    expect(out.est.expectedUsd).toBeCloseTo(2 * one(7083), 12);
    expect(out.est.firstAttemptWorstUsd).toBeCloseTo(2 * one(64_000), 12);
    // a request at the cap is never retried, so the retry allowance adds nothing to the worst case
    expect(out.est.retryAllowanceWorstUsd).toBe(0);
    expect(out.est.totalWorstUsd).toBeCloseTo(2 * one(64_000), 12);
    await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params: { snapshot_run_id: SNAP }, outcome: out, budgetUsd: 20, script: 't', gitSha: null });
    await submitRun(ctx, def, await run(s, 'rt-s2-f1'), { budgetUsd: 20 });
    expect(client.created[0].requests.map((r) => r.params.max_tokens)).toEqual([64_000, 64_000]);
  });
});

describe('repair selection (selectRepairTargets): only the latest attempt cut off below the cap', () => {
  const ref = (id: number, o: Partial<RawRef> = {}): RawRef => ({
    id, custom_id: `r_k_s2_${id}`, attempt: id, batch_id: 'b', result_type: 'succeeded', stop_reason: 'max_tokens', err_type: null, err_status: null,
    usage: { output_tokens: 16_000 }, model_version: null, ...o,
  });
  const st = (last: RawRef, o: Partial<KeyState> = {}): KeyState => ({ last, maxAttempt: last.id, truncated: 1, billed: 1, firstBilled: 1, repaired: false, ...o });

  it('selects a latest attempt that ended max_tokens below 64,000, with the repair attempt, max_tokens and pass the repair will use', () => {
    const sel = selectRepairTargets(['a'], new Map([['a', st(ref(1))]]));
    expect(sel.targets).toEqual(['a']);
    expect(sel.overrides.get('a')).toEqual({ attempt: 2, raises: 1, maxTokens: 64_000, repair: true });
  });
  it('never selects anything else: finished, cut off AT the cap, unbilled, errored, refused, or whose latest attempt is a finished retry of an earlier cut-off', () => {
    const states = new Map<string, KeyState>([
      ['finished', st(ref(1, { stop_reason: 'end_turn' }), { truncated: 0 })],
      ['at-cap', st(ref(1, { usage: { output_tokens: 64_000 } }))],
      ['expired', st(ref(2, { result_type: 'expired', stop_reason: null, usage: null }), { billed: 0, firstBilled: null, truncated: 0 })],
      ['errored', st(ref(1, { result_type: 'errored', stop_reason: null, usage: null }), { billed: 0, firstBilled: null, truncated: 0 })],
      ['refusal', st(ref(1, { stop_reason: 'refusal' }), { truncated: 0 })],
      ['retry-finished', st(ref(2, { stop_reason: 'end_turn' }), { maxAttempt: 2, billed: 2, truncated: 1 })],
      ['cut-off', st(ref(1))],
    ]);
    const sel = selectRepairTargets([...states.keys()], states);
    expect(sel.targets).toEqual(['cut-off']);
    expect(sel.alreadyRepaired).toEqual([]);
  });
  it('a request whose retry (attempt 2, 32,000) was also cut off is selected on its LATEST attempt, as attempt 3', () => {
    const sel = selectRepairTargets(['a'], new Map([['a', st(ref(2, { usage: { output_tokens: 32_000 } }), { maxAttempt: 2, billed: 2, truncated: 2 })]]));
    expect(sel.overrides.get('a')).toMatchObject({ attempt: 3, maxTokens: 64_000, repair: true });
  });
  it('refuses a second repair of a request: one with a repair attempt is never selected again, cut off again or not', () => {
    const again = st(ref(2, { custom_id: 'r_k_s2r_2', usage: { output_tokens: 64_000 } }), { maxAttempt: 2, billed: 2, truncated: 2, repaired: true });
    const odd = st(ref(2, { custom_id: 'r_k_s2r_2', usage: { output_tokens: 20_000 } }), { maxAttempt: 2, billed: 2, truncated: 2, repaired: true });   // cannot happen at 64K, but still refused
    const sel = selectRepairTargets(['a', 'b'], new Map([['a', again], ['b', odd]]));
    expect(sel.targets).toEqual([]);
    expect(sel.alreadyRepaired).toEqual(['b']);
  });
  it('never makes a fourth billed attempt', () => {
    const sel = selectRepairTargets(['a'], new Map([['a', st(ref(3), { maxAttempt: 3, billed: 3, truncated: 3 })]]));
    expect(sel.targets).toEqual([]);
    expect(sel.noAttemptsLeft).toEqual(['a']);
  });
  it('a repair attempt cut off again is final: truncated at the cap, never retried', () => {
    const r = ref(2, { custom_id: 'r_k_s2r_2', usage: { output_tokens: 63_990 } });         // even if the usage said less than the cap
    expect(isRepairCustomId(r.custom_id)).toBe(true);
    expect(isRepairCustomId('r_k_s2_2')).toBe(false);
    expect(outcomeOf(r, 2, 2)).toEqual({ action: 'invalid', error: TRUNCATED_AT_CAP_ERROR });
    expect(outcomeOf({ ...r, stop_reason: 'end_turn' }, 2, 2)).toEqual({ action: 'answers' });
  });
});

describe('the repair estimate and its recording', () => {
  it('selects exactly the truncated requests, including the ones waiting for a retry; prices every one at 64,000 output + its input; records an rt_runs row, writes nothing else, calls no paid API', async () => {
    const w = await pilotInMiniature();
    expect(w.first).toMatchObject({ status: 'collecting', unresolved: 2, retriesPending: 2 });
    expect(w.first.allowanceExhausted.sort()).toEqual([...w.exhausted].sort());
    const client = new FakeAnthropic();
    const ctx = w.s.ctxFor(client);
    const before = nonSelectOps(w.s.f).length;
    const e = await estimateRepair(ctx, w.def, await run(w.s, w.runId), { client: client.asClient(), dryRun: false, budgetUsd: 20 });
    expect([...e.selection.targets].sort()).toEqual([...w.truncatedKeys].sort());          // all 10: the 8 excluded AND the 2 waiting for a retry
    expect(e.selection.targets).toHaveLength(10);
    expect(e.items.every((i) => i.maxTokens === 64_000)).toBe(true);
    expect(e.est.requests).toBe(10);
    expect(e.est.totalWorstUsd).toBeCloseTo(worstOf(10), 10);
    expect(e.est.retryAllowanceRequests).toBe(0);
    expect(e.est.expectedUsd).toBeGreaterThan(0);
    expect(e.est.expectedUsd).toBeLessThanOrEqual(e.est.totalWorstUsd);
    expect(client.created).toHaveLength(0);                                                  // counting tokens is the free endpoint; nothing was submitted
    expect(nonSelectOps(w.s.f)).toHaveLength(before);                                        // an estimate alone writes nothing
    const res = await recordRepairEstimate(ctx, { def: w.def, run: await run(w.s, w.runId), outcome: e, budgetUsd: 20, script: 't', gitSha: null });
    expect(res).toBe('inserted');
    const rec = await fetchRun(w.s.f.db, repairRunIdOf(w.runId));
    expect(rec).toMatchObject({ id: 'rt-s2-rp-repair', stage: 'S2', status: 'estimated', scope: 'pilot', model: MODEL });
    expect(Number(rec!.budget_usd)).toBe(20);
    expect(Number(rec!.estimate!.total_worst_usd)).toBeCloseTo(worstOf(10), 10);
    expect((rec!.params.repair as { keys: string[] }).keys).toEqual([...w.truncatedKeys].sort());
    expect(rec!.params.repair_of).toBe(w.runId);
    expect(nonSelectOps(w.s.f).slice(before)).toEqual([{ table: 'rt_runs', op: 'insert', n: 1 }]);
    // recording the same estimate again is a no-op; with another cap it is refused
    expect(await recordRepairEstimate(ctx, { def: w.def, run: await run(w.s, w.runId), outcome: e, budgetUsd: 20, script: 't', gitSha: null })).toBe('same');
    await expect(recordRepairEstimate(ctx, { def: w.def, run: await run(w.s, w.runId), outcome: e, budgetUsd: 21, script: 't', gitSha: null })).rejects.toThrow(/already recorded with different requests or a different cap/);
  });
  it('is refused when the worst case does not fit the cap, or the cap does not fit the study budget (counting the run itself as committed)', async () => {
    const w = await pilotInMiniature();
    const ctx = w.s.ctxFor(w.client);
    const r = await run(w.s, w.runId);
    const worst = worstOf(10);
    await expect(estimateRepair(ctx, w.def, r, { client: w.client.asClient(), dryRun: false, budgetUsd: worst - 0.01 })).rejects.toThrow(/exceeds the cap|worst case/);
    await expect(estimateRepair(ctx, w.def, r, { client: w.client.asClient(), dryRun: false, budgetUsd: undefined })).rejects.toThrow(/--budget-usd <cap> is required/);
    // the run's own commitment (its cap, 20) and another run's are counted against the $100 study budget
    w.s.f.tables.rt_runs.push({ id: 'other', stage: 'S3', status: 'completed', estimated_cost_usd: 70, actual_cost_usd: 70, batch_ids: ['b'] });
    await expect(estimateRepair(ctx, w.def, r, { client: w.client.asClient(), dryRun: false, budgetUsd: 20 })).rejects.toThrow(/left of the \$100\.00 study budget/);
  });
  it('--dry-run (no client) counts nothing and records nothing', async () => {
    const w = await pilotInMiniature();
    const before = nonSelectOps(w.s.f).length;
    const e = await estimateRepair(w.s.ctxFor(w.client), w.def, await run(w.s, w.runId), { client: null, dryRun: true, budgetUsd: 20 });
    expect(e.tokenMethod).toMatch(/approximation, no API call/);
    expect(nonSelectOps(w.s.f)).toHaveLength(before);
    expect(w.client.created).toHaveLength(1);                                                // only the pilot's own batch
  });
});

describe('submit of the repair goes through the same gates', () => {
  async function estimatedRepair(cap = 20) {
    const w = await pilotInMiniature();
    const ctx = w.s.ctxFor(w.client);
    const e = await estimateRepair(ctx, w.def, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: cap });
    await recordRepairEstimate(ctx, { def: w.def, run: await run(w.s, w.runId), outcome: e, budgetUsd: cap, script: 't', gitSha: null });
    return { ...w, ctx, e, cap };
  }
  it('refuses without a recorded estimate, without --budget-usd, with a cap that differs from the recorded one; sends nothing', async () => {
    const w = await pilotInMiniature();
    const ctx = w.s.ctxFor(w.client);
    const r = await run(w.s, w.runId);
    const batches = w.client.created.length;
    await expect(submitRepair(ctx, w.def, r, { budgetUsd: 20 })).rejects.toThrow(/no repair estimate recorded/);
    const e = await estimateRepair(ctx, w.def, r, { client: w.client.asClient(), dryRun: false, budgetUsd: 20 });
    await recordRepairEstimate(ctx, { def: w.def, run: r, outcome: e, budgetUsd: 20, script: 't', gitSha: null });
    await expect(submitRepair(ctx, w.def, r, { budgetUsd: undefined })).rejects.toThrow(/needs --budget-usd/);
    await expect(submitRepair(ctx, w.def, r, { budgetUsd: 25 })).rejects.toThrow(/differs from the cap recorded/);
    expect(w.client.created).toHaveLength(batches);
  });
  it('refuses when the recorded worst case is above the cap (hand-edited record), or when the cap no longer fits the study budget; sends nothing', async () => {
    const w = await estimatedRepair();
    const r = await run(w.s, w.runId);
    const recRow = w.s.f.tables.rt_runs.find((x) => x.id === repairRunIdOf(w.runId))!;
    const batches = w.client.created.length;
    const saved = (recRow.estimate as Record<string, unknown>).total_worst_usd;
    (recRow.estimate as Record<string, unknown>).total_worst_usd = 20.01;
    await expect(submitRepair(w.ctx, w.def, r, { budgetUsd: 20 })).rejects.toThrow(/worst case \$20\.01 .* is above the cap \$20\.00/);
    delete (recRow.estimate as Record<string, unknown>).total_worst_usd;
    await expect(submitRepair(w.ctx, w.def, r, { budgetUsd: 20 })).rejects.toThrow(/no worst case/);
    (recRow.estimate as Record<string, unknown>).total_worst_usd = saved;
    w.s.f.tables.rt_runs.push({ id: 'other', stage: 'S3', status: 'completed', estimated_cost_usd: 90, actual_cost_usd: 90, batch_ids: ['b'] });
    await expect(submitRepair(w.ctx, w.def, r, { budgetUsd: 20 })).rejects.toThrow(/over the \$100\.00 study budget/);
    expect(w.client.created).toHaveLength(batches);
  });
  it('refuses when the transcripts, prompt or settings changed since the run\'s estimate (fingerprint), or when a repair estimate was made for another estimate', async () => {
    const w = await estimatedRepair();
    const r = await run(w.s, w.runId);
    const changed = w.s.defFor(w.runId, PILOT_FLOOR - 1000);
    const batches = w.client.created.length;
    await expect(submitRepair(w.ctx, changed, r, { budgetUsd: 20 })).rejects.toThrow(/fingerprint mismatch/);
    expect(w.client.created).toHaveLength(batches);
  });
  it('refuses while another run has a submission in flight, and while an earlier batch is not collected', async () => {
    const w = await estimatedRepair();
    const r = await run(w.s, w.runId);
    w.s.f.tables.rt_runs.push({ id: 'busy', stage: 'S3', status: 'submitting', estimated_cost_usd: 1, batch_ids: ['pending:2026-12-08T11:55:00.000Z:2:abcdef123456'] });
    await expect(submitRepair(w.ctx, w.def, r, { budgetUsd: 20 })).rejects.toThrow(/submission in flight/);
    expect(w.client.created).toHaveLength(1);
  });
  it('submits exactly the 10 truncated requests as attempt 2, pass s2r, max_tokens 64,000, once; the 2 waiting for a retry are in it and are NOT also retried the ordinary way', async () => {
    const w = await estimatedRepair();
    // before the repair is submitted, an ordinary submit must not retry the 2 that wait for a retry: the recorded repair has claimed them
    const ordinary = await submitRun(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap });
    expect(ordinary).toEqual({ batches: 0, requests: 0, retries: 0 });
    expect(w.client.created).toHaveLength(1);
    // ... and a resume reports them as waiting for the repair, not as waiting for a retry, and does not mark them beyond the allowance
    const rsm = await collectRun(w.ctx, w.def, await run(w.s, w.runId), { noWait: false });
    expect(rsm).toMatchObject({ status: 'collecting', retriesPending: 0, repairPending: 10, allowanceExhausted: [] });
    expect(rsm.unresolved).toBe(10);
    const rowsBefore = w.s.f.tables.rt_segments.filter((x) => w.waiting.includes(String(x.video_id)));
    expect(rowsBefore).toEqual([]);                                                          // the 2 waiting have no rows (not marked exhausted)
    const r = await submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap });
    expect(r).toEqual({ batches: 1, requests: 10 });
    const sent = w.client.created[1].requests;
    expect(sent).toHaveLength(10);
    expect(sent.map((q) => parseCustomId(q.custom_id, w.runId).key).sort()).toEqual([...w.truncatedKeys].sort());
    for (const q of sent) {
      expect(parseCustomId(q.custom_id, w.runId)).toMatchObject({ pass: 's2r', attempt: 2 });
      expect(q.params.max_tokens).toBe(64_000);
    }
    expect(w.waiting.every((k) => sent.some((q) => parseCustomId(q.custom_id, w.runId).key === k))).toBe(true);
    // bookkeeping: the run is submitted again; the repair record holds the batch id and is submitted
    expect((await run(w.s, w.runId)).status).toBe('submitted');
    const rec = await fetchRun(w.s.f.db, repairRunIdOf(w.runId));
    expect(rec).toMatchObject({ status: 'submitted', batch_ids: [expect.stringMatching(/^pending:/), 'msgbatch_2'] });
    expect(realBatchIds((await run(w.s, w.runId)).batch_ids)).toEqual(['msgbatch_1', 'msgbatch_2']);          // the repair batch is recorded on the run, so --resume collects it
    // ... and the 40-good-answers-style rows of the first attempts are untouched: no UPDATE of anything but rt_runs
    expect(w.s.f.ops.filter((o) => o.op === 'update' && o.table !== 'rt_runs')).toEqual([]);
  });
  it('refuses a second repair of the same requests: after the submit, before the collect, and after the collect', async () => {
    const w = await estimatedRepair();
    await submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap });
    expect(w.client.created).toHaveLength(2);
    // a. submitted, not collected: the record is submitted, the batch is uncollected
    await expect(submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap })).rejects.toThrow(/already submitted or finished/);
    // b. collected: still refused, and a new estimate finds nothing to repair
    await collectRun(w.ctx, w.def, await run(w.s, w.runId), { noWait: false });
    await expect(submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap })).rejects.toThrow(/already submitted or finished/);
    await expect(estimateRepair(w.ctx, w.def, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: 20 })).rejects.toThrow(/status "completed"|nothing to repair/);
    // c. even with the record reset to "estimated" (hand-edited), the requests carry a repair attempt: refused
    const recRow = w.s.f.tables.rt_runs.find((x) => x.id === repairRunIdOf(w.runId))!;
    recRow.status = 'estimated'; recRow.batch_ids = [];
    const runRow = w.s.f.tables.rt_runs.find((x) => x.id === w.runId)!;
    runRow.status = 'collecting';
    await expect(submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap })).rejects.toThrow(/already have a repair attempt/);
    expect(w.client.created).toHaveLength(2);
  });
  it('refuses when what is to be repaired changed since the estimate', async () => {
    const w = await estimatedRepair();
    const recRow = w.s.f.tables.rt_runs.find((x) => x.id === repairRunIdOf(w.runId))!;
    (recRow.params as { repair: { keys: string[] } }).repair.keys = (recRow.params as { repair: { keys: string[] } }).repair.keys.slice(1);
    await expect(submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap })).rejects.toThrow(/differ from the recorded repair estimate/);
    expect(w.client.created).toHaveLength(1);
  });
  it('refuses a run that is completed (nothing open to repair into)', async () => {
    const w = await estimatedRepair();
    w.s.f.tables.rt_runs.find((x) => x.id === w.runId)!.status = 'completed';
    await expect(submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap })).rejects.toThrow(/status "completed"/);
  });
});

describe('after the repair is collected: one bucket per request, by the latest attempt', () => {
  const buckets = async (w: Awaited<ReturnType<typeof pilotInMiniature>>) => {
    const segs = await readS2Segments(w.s.f.db, w.runId, w.keys);
    const excludedBy = new Map<string, ExclusionReason>();
    for (const v of w.keys) { const why = classifyTelling(segs.get(v) ?? []); if (why) excludedBy.set(v, why); }
    const ex = applyExclusions([{ person_code: 'P0001', group: '2', videos: w.keys } as never], excludedBy);
    return { ex, segs };
  };
  async function repaired(repair: (id: string) => Result) {
    const w = await pilotInMiniature({ repair });
    const ctx = w.s.ctxFor(w.client);
    const e = await estimateRepair(ctx, w.def, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: 20 });
    await recordRepairEstimate(ctx, { def: w.def, run: await run(w.s, w.runId), outcome: e, budgetUsd: 20, script: 't', gitSha: null });
    return { ...w, ctx };
  }

  it('before the repair: 8 requests are excluded as retry_allowance_exhausted, 2 wait', async () => {
    const w = await pilotInMiniature();
    const { ex } = await buckets(w);
    expect(ex.excluded.not_retried_allowance.sort()).toEqual([...w.exhausted].sort());
    expect(ex.excluded.segmentation_failed.sort()).toEqual([...w.waiting].sort());            // the 2 without rows yet are counted as failed, never lost
  });
  it('a successful repair replaces the retry_allowance_exhausted exclusion; the good answers stay; every request ends in exactly one bucket; the run completes', async () => {
    const w = await repaired(() => good());
    await submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 });
    const rawBefore = JSON.stringify(w.s.f.tables.rt_raw_responses.filter((r) => r.attempt === 1));
    const segBefore = JSON.stringify(w.s.f.tables.rt_segments.filter((r) => r.attempt === 1));
    const res = await collectRun(w.ctx, w.def, await run(w.s, w.runId), { noWait: false });
    expect(res).toMatchObject({ status: 'completed', unresolved: 0, retriesPending: 0, repairPending: 0 });
    const { ex } = await buckets(w);
    expect(ex.excluded.not_retried_allowance).toEqual([]);
    expect(ex.excluded.truncated_at_cap).toEqual([]);
    expect(ex.tellingsOut).toBe(12);                                                          // all 12 tellings stay: 2 first-attempt answers + 10 repaired
    const total = Object.values(ex.excluded).reduce((n, l) => n + l.length, 0) + ex.tellingsOut;
    expect(total).toBe(ex.tellingsIn);
    // the repaired rows are new attempt-2 rows under the same run id; attempt-1 rows (raw and segments) are exactly as they were
    expect(w.s.f.tables.rt_raw_responses.filter((r) => r.attempt === 2)).toHaveLength(10);
    expect(w.s.f.tables.rt_raw_responses.every((r) => r.run_id === w.runId)).toBe(true);
    expect(JSON.stringify(w.s.f.tables.rt_raw_responses.filter((r) => r.attempt === 1))).toBe(rawBefore);
    expect(JSON.stringify(w.s.f.tables.rt_segments.filter((r) => r.attempt === 1))).toBe(segBefore);
    expect(w.s.f.ops.filter((o) => o.op === 'update' && o.table !== 'rt_runs')).toEqual([]);
    // the repair record is closed; its spend is part of the run's own actual cost, not counted twice
    const rec = await fetchRun(w.s.f.db, repairRunIdOf(w.runId));
    expect(rec).toMatchObject({ status: 'completed' });
    expect(Number(rec!.actual_cost_usd)).toBe(0);
    expect((rec!.actual_usage as { counted_in_run: string }).counted_in_run).toBe(w.runId);
    expect((rec!.actual_usage as { repair_cost_usd: number }).repair_cost_usd).toBeGreaterThan(0);
    expect(Number((await run(w.s, w.runId)).actual_cost_usd)).toBeGreaterThan(Number((rec!.actual_usage as { repair_cost_usd: number }).repair_cost_usd));
  });
  it('a repair that fails again (cut off at 64,000) stays excluded with the clear reason truncated_at_cap, is not retried further, and the counts still add up', async () => {
    const failing = new Set<string>();
    const w = await repaired((id) => (failing.has(parseCustomId(id, 'rt-s2-rp').key) ? truncated(64_000) : good()));
    // three of the repaired requests fail again: one that was excluded as exhausted (two of them) and one that was waiting for a retry
    const f1 = w.exhausted[0], f2 = w.exhausted[1], f3 = w.waiting[0];
    [f1, f2, f3].forEach((k) => failing.add(k));
    await submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 });
    const res = await collectRun(w.ctx, w.def, await run(w.s, w.runId), { noWait: false });
    expect(res).toMatchObject({ status: 'completed', unresolved: 0, retriesPending: 0, repairPending: 0 });
    const { ex } = await buckets(w);
    expect(ex.excluded.truncated_at_cap.sort()).toEqual([f1, f2, f3].sort());
    expect(ex.excluded.not_retried_allowance).toEqual([]);                                    // the exhausted ones are now judged by their repair, good or bad
    expect(ex.tellingsOut).toBe(9);
    const total = Object.values(ex.excluded).reduce((n, l) => n + l.length, 0) + ex.tellingsOut;
    expect(total).toBe(ex.tellingsIn);
    expect(w.s.f.tables.rt_segments.filter((r) => r.video_id === f1 && r.attempt === 2)).toMatchObject([{ valid: false, error: TRUNCATED_AT_CAP_ERROR }]);
    // not retried further: nothing to submit, a second repair is refused, no third attempt exists
    const batches = w.client.created.length;
    expect(await submitRun(w.ctx, w.def, { ...(await run(w.s, w.runId)), status: 'collecting' }, { budgetUsd: 20 })).toEqual({ batches: 0, requests: 0, retries: 0 });
    expect(w.client.created).toHaveLength(batches);
    expect(w.s.f.tables.rt_raw_responses.filter((r) => String(r.custom_id).includes(`_${f1}_`))).toHaveLength(2);
    expect(w.s.f.tables.rt_raw_responses.filter((r) => r.attempt === 3)).toHaveLength(0);
  });
  it('an unbilled repair attempt (expired) is re-sent as a repair attempt at 64,000, not as an ordinary doubled retry; the repair is not on the retry allowance', async () => {
    let expired = true;
    const w = await repaired((id) => (expired && parseCustomId(id, 'rt-s2-rp').key === 'v03' ? ({ type: 'expired' } as Result) : good()));
    await submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 });
    const r1 = await collectRun(w.ctx, w.def, await run(w.s, w.runId), { noWait: false });
    expect(r1).toMatchObject({ status: 'collecting', unresolved: 1, retriesPending: 1 });
    expect(r1.allowanceExhausted).toEqual([]);
    expired = false;
    const sent = await submitRun(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 });
    expect(sent).toEqual({ batches: 1, requests: 1, retries: 1 });
    const q = w.client.created[2].requests[0];
    expect(parseCustomId(q.custom_id, w.runId)).toMatchObject({ key: 'v03', pass: 's2r', attempt: 3 });
    expect(q.params.max_tokens).toBe(64_000);
    expect(await collectRun(w.ctx, w.def, await run(w.s, w.runId), { noWait: false })).toMatchObject({ status: 'completed', unresolved: 0 });
    expect((await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!.status).toBe('completed');
  });
});

describe('planRetries and the repair', () => {
  const ref = (id: number, o: Partial<RawRef> = {}): RawRef => ({
    id, custom_id: `r_k_s2_${id}`, attempt: id, batch_id: 'b', result_type: 'succeeded', stop_reason: 'max_tokens', err_type: null, err_status: null,
    usage: { output_tokens: 16_000 }, model_version: null, ...o,
  });
  const st = (last: RawRef, o: Partial<KeyState> = {}): KeyState => ({ last, maxAttempt: last.id, truncated: 1, billed: 1, firstBilled: 1, repaired: false, ...o });

  it('a request claimed by the repair is neither retried nor marked beyond the allowance; unclaimed ones behave as before', () => {
    const states = new Map([['a', st(ref(1))], ['b', st(ref(1))]]);
    const base = { keys: ['a', 'b'], states, contentRetry: new Set<string>(), counts: new Map<number, number>(), seed: RETRY_ORDER_SEED };
    expect(planRetries({ ...base, allowance: 1, claimed: new Set(['a']) })).toMatchObject({ allowed: ['b'], exhausted: [] });
    expect(planRetries({ ...base, allowance: 0, claimed: new Set(['a', 'b']) })).toMatchObject({ allowed: [], exhausted: [] });
    expect(planRetries({ ...base, allowance: 0 })).toMatchObject({ allowed: [], exhausted: ['a', 'b'].sort((x, y) => compareStr(seedRank(RETRY_ORDER_SEED, x), seedRank(RETRY_ORDER_SEED, y))) });
  });
  it('a repair attempt does not count as a request on the retry allowance', () => {
    const rep = st(ref(2, { custom_id: 'r_k_s2r_2', stop_reason: 'end_turn' }), { maxAttempt: 2, billed: 2, repaired: true });
    expect(planRetries({ keys: ['a'], states: new Map([['a', rep]]), contentRetry: new Set(), counts: new Map(), allowance: 1, seed: RETRY_ORDER_SEED }).retried).toBe(0);
  });
});

describe('estimateRepairItems', () => {
  it('worst case = every response at 64,000 + its input; no retry allowance', () => {
    const e = estimateRepairItems(MODEL, [
      { key: 'a', person_code: 'P1', promptTokens: 5000, outputTokens: 16_000, maxTokens: 64_000, words: 10 },
      { key: 'b', person_code: 'P1', promptTokens: 9000, outputTokens: 20_000, maxTokens: 64_000, words: 10 },
    ]);
    expect(e.retryAllowanceRequests).toBe(0);
    expect(e.retryAllowanceWorstUsd).toBe(0);
    expect(e.totalWorstUsd).toBeCloseTo(requestCostUsd(price(), { inputTokens: 5000, outputTokens: 64_000 }) + requestCostUsd(price(), { inputTokens: 9000, outputTokens: 64_000 }), 12);
    expect(e.expectedUsd).toBeLessThan(e.totalWorstUsd);
  });
});

describe('the command line of the repair', () => {
  async function cli(argv: string[], w: Awaited<ReturnType<typeof pilotInMiniature>>, stage: 'S2' | 'S3' = 'S2') {
    const out: string[] = [];
    const hooks: StageHooks = {
      stage, script: 's2/segment.ts', summary: 't', plan: async () => { throw new Error('plan must not be called'); }, fromRun: async () => w.def,
    };
    await runStage(hooks, argv, { db: w.s.f.db, makeClient: () => w.client.asClient(), log: (l) => out.push(l), env: { RT_MODEL_SEGMENT: MODEL }, now: () => new Date('2026-12-08T12:00:00Z'), sleep: async () => undefined });
    return out.join('\n');
  }
  const base = ['--pilot', '--run-id', 'rt-s2-rp'];

  it('estimate, then submit with the same cap, then the ordinary --resume collects; without the estimate or with another cap, submit is refused', async () => {
    const w = await pilotInMiniature();
    await expect(cli([...base, '--repair-truncated', '--submit', '--budget-usd', '20'], w)).rejects.toThrow(/no repair estimate recorded/);
    const est = await cli([...base, '--repair-truncated', '--estimate', '--budget-usd', '20'], w);
    expect(est).toMatch(/REPAIR ESTIMATE S2 run=rt-s2-rp/);
    expect(est).toMatch(/10 requests/);
    expect(est).toMatch(/TOTAL WORST CASE \$/);
    expect(est).toMatch(/recorded rt_runs rt-s2-rp-repair \(status 'estimated'\)/);
    expect(est).toMatch(/To submit: s2\/segment\.ts --pilot --repair-truncated --submit --budget-usd 20 --run-id rt-s2-rp/);
    await expect(cli([...base, '--repair-truncated', '--submit', '--budget-usd', '19'], w)).rejects.toThrow(/differs from the cap recorded/);
    const sub = await cli([...base, '--repair-truncated', '--submit', '--budget-usd', '20'], w);
    expect(sub).toMatch(/submitted 10 repair requests in 1 batch\(es\)/);
    const rsm = await cli([...base, '--resume'], w);
    expect(rsm).toMatch(/status completed/);
    expect(w.client.created).toHaveLength(2);
  });
  it('--dry-run estimates offline and writes nothing', async () => {
    const w = await pilotInMiniature();
    const n = nonSelectOps(w.s.f).length;
    const out = await cli([...base, '--repair-truncated', '--estimate', '--dry-run', '--budget-usd', '20'], w);
    expect(out).toMatch(/DRY RUN: nothing was written/);
    expect(nonSelectOps(w.s.f)).toHaveLength(n);
  });
  it('is narrow: S2 and --pilot only, --estimate or --submit only, no --max-tokens, no override flag exists', async () => {
    const w = await pilotInMiniature();
    await expect(cli(['--full', '--run-id', 'rt-s2-rp', '--repair-truncated', '--estimate', '--budget-usd', '20'], w)).rejects.toThrow(/use --pilot/);
    await expect(cli([...base, '--repair-truncated', '--resume'], w)).rejects.toThrow(/--estimate, --submit or --cancel only/);
    await expect(cli([...base, '--repair-truncated', '--estimate', '--max-tokens', '32000', '--budget-usd', '20'], w)).rejects.toThrow(/always uses max_tokens 64,000/);
    await expect(cli([...base, '--repair-truncated', '--estimate', '--budget-usd', '20'], w, 'S3')).rejects.toThrow(/belongs to the S2 script/);
    await expect(cli([...base, '--repair-truncated', '--estimate', '--force', '--budget-usd', '20'], w)).rejects.toThrow();
    // only the requests whose latest attempt is cut off below 64,000 are ever in it: nothing finished, nothing else
    const out = await cli([...base, '--repair-truncated', '--estimate', '--dry-run', '--budget-usd', '20'], w);
    expect(out).toMatch(/\(latest attempt cut off at max_tokens below 64,000\)/);
  });
});

describe('BudgetRefusal is what the gates throw', () => {
  it('the repair gates throw BudgetRefusal (no money moved), not a generic error', async () => {
    const w = await pilotInMiniature();
    await expect(submitRepair(w.s.ctxFor(w.client), w.def, await run(w.s, w.runId), { budgetUsd: 20 })).rejects.toBeInstanceOf(BudgetRefusal);
  });
});

// ---- review round: output model of a stored run, content-retry pricing, repair-retry gate, settle, crash marker, cancel ------------------------

describe('B1: a stored run is rebuilt with the output model it was estimated under', () => {
  it('s2OutputModelOfRun: no recorded model = the legacy length-based one; a recorded one round-trips; a malformed one is refused', () => {
    expect(s2OutputModelOfRun({})).toEqual({ thinking: 1500, perUnit: 70, wordsPerUnit: 150 });
    expect(s2OutputModelOfRun(undefined)).toEqual({ ...S2_LEGACY_OUTPUT_MODEL });
    const flat = recordedOutputModel(OUTPUT_ASSUMPTION.S2);
    expect(flat).toMatchObject({ id: 'flat-pilot-mean-v1', thinking: 7083, perUnit: 0 });
    expect(s2OutputModelOfRun({ output_model: flat })).toEqual({ thinking: 7083, perUnit: 0, wordsPerUnit: 150 });
    expect(() => s2OutputModelOfRun({ output_model: { thinking: 'x' } })).toThrow(/malformed/);
    expect(Object.isFrozen(S2_LEGACY_OUTPUT_MODEL)).toBe(true);
  });

  async function legacyPilot() {
    // v02 is over 13,800 words: under the legacy model 2 x (1500 + ceil(words/150) x 70) is above 16,000, so the pilot sized it above its floor
    const filler = Array.from({ length: 14_100 }, (_, i) => `w${i % 97}`).join(' ');
    const texts = { v01: TEXT, v02: `${TEXT} ${filler}`, v03: TEXT, v04: TEXT };
    const longMax = 2 * (S2_LEGACY_OUTPUT_MODEL.thinking + Math.ceil(wordCount(texts.v02) / S2_LEGACY_OUTPUT_MODEL.wordsPerUnit) * S2_LEGACY_OUTPUT_MODEL.perUnit);
    expect(longMax).toBeGreaterThan(PILOT_FLOOR);
    const s = setup(texts);
    const runId = 'rt-s2-lg';
    const client = new FakeAnthropic((id) => {
      if (isRepairCustomId(id)) return good();
      if (/_v01_s2_1$/.test(id)) return good();
      return /_v02_s2_1$/.test(id) ? truncated(longMax) : truncated(16_000);          // each at the max_tokens it was sent with
    });
    const ctx = s.ctxFor(client);
    const legacy = { ...S2_LEGACY_OUTPUT_MODEL };
    const def = s.defFor(runId, PILOT_FLOOR, legacy);
    const outcome = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: 20 });
    // the estimate recorded for the real pilot: no output_model in params
    const plan = { people: [{ person_code: 'P0001', group: '2' as const, videos: Object.keys(texts) }] };
    const params = stageParams({ stage: 'S2', mode: 'pilot', prompt: loadStagePrompt('segment'), maxTokens: PILOT_FLOOR, effort: STAGE_SETTINGS.S2.effort, snapshotRunId: SNAP, s1RunId: 'rt-s1-20261207', plan });
    expect(params.output_model).toBeUndefined();
    await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params, outcome, budgetUsd: 20, script: 't', gitSha: null });
    await submitRun(ctx, def, await run(s, runId), { budgetUsd: 20 });
    await collectRun(ctx, def, await run(s, runId), { noWait: false });
    return { s, client, ctx, runId, outcome, longMax };
  }

  it('the legacy pilot really sized a long telling above its floor, so the new flat model would change its fingerprint', async () => {
    const w = await legacyPilot();
    expect(w.outcome.items.find((i) => i.key === 'v02')!.maxTokens).toBe(w.longMax);
    expect(w.longMax).toBeGreaterThan(16_000);
    expect(w.outcome.est.maxTokensTotal).toBe(3 * 16_000 + w.longMax);
    // rebuilt with the CURRENT default model: a different fingerprint (the bug the reviewer found)
    const wrong = w.s.defFor(w.runId, PILOT_FLOOR);
    await expect(estimateRepair(w.ctx, wrong, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: 20 })).rejects.toThrow(/fingerprint mismatch/);
  });
  it('repair estimate and submit rebuilt from the stored run (s2FromRun, no recorded output model) match the pilot fingerprints; the attempt above 16K is selected by its billed output', async () => {
    const w = await legacyPilot();
    const def = await s2FromRun(w.ctx, await run(w.s, w.runId), {});
    const e = await estimateRepair(w.ctx, def, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: 20 });
    expect([...e.selection.targets].sort()).toEqual(['v02', 'v03', 'v04']);               // v02's max_tokens was above 16K: still selected
    expect(e.selection.overrides.get('v02')).toMatchObject({ attempt: 2, maxTokens: 64_000, repair: true });
    expect(e.items.every((i) => i.maxTokens === 64_000)).toBe(true);
    await recordRepairEstimate(w.ctx, { def, run: await run(w.s, w.runId), outcome: e, budgetUsd: 20, script: 't', gitSha: null });
    await expect(submitRun(w.ctx, def, await run(w.s, w.runId), { budgetUsd: 20 })).resolves.toEqual({ batches: 0, requests: 0, retries: 0 });   // ordinary submit: fingerprint ok, nothing to send
    const sent = await submitRepair(w.ctx, def, await run(w.s, w.runId), { budgetUsd: 20 });
    expect(sent).toEqual({ batches: 1, requests: 3 });
    expect(w.client.created[1].requests.map((q) => q.params.max_tokens)).toEqual([64_000, 64_000, 64_000]);
    expect(await collectRun(w.ctx, def, await run(w.s, w.runId), { noWait: false })).toMatchObject({ status: 'completed', unresolved: 0 });
  });
  it('a NEW estimate records the output model it was sized with, and a run that records it is rebuilt with it', async () => {
    const s = setup({ v01: TEXT, v02: TEXT });
    const flat = recordedOutputModel(OUTPUT_ASSUMPTION.S2);
    const client = new FakeAnthropic();
    const ctx = s.ctxFor(client);
    const def = s.defFor('rt-s2-nm', STAGE_SETTINGS.S2.maxTokens, flat);
    const outcome = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: 20 });
    const plan = { people: [{ person_code: 'P0001', group: '2' as const, videos: ['v01', 'v02'] }] };
    const params = stageParams({ stage: 'S2', mode: 'pilot', prompt: loadStagePrompt('segment'), maxTokens: STAGE_SETTINGS.S2.maxTokens, effort: STAGE_SETTINGS.S2.effort, snapshotRunId: SNAP, s1RunId: 'rt-s1-20261207', plan, extra: { output_model: flat } });
    await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params, outcome, budgetUsd: 20, script: 't', gitSha: null });
    const rebuilt = await s2FromRun(ctx, await run(s, 'rt-s2-nm'), {});
    const again = await estimateRun(ctx, rebuilt, { client: client.asClient(), dryRun: false, budgetUsd: 20 });
    expect(again.fingerprint).toBe(outcome.fingerprint);
  });
});

describe('S1: content-retry stages keep pricing retries at the cap', () => {
  it('estimateRun passes contentRetries for a stage with retryableAnswers (S4), not for one without (S2)', async () => {
    const s = setup({ v01: TEXT, v02: TEXT });
    const client = new FakeAnthropic();
    const def = s.defFor('rt-s2-cr', STAGE_SETTINGS.S2.maxTokens);
    const plain = await estimateRun(s.ctxFor(client), def, { client: client.asClient(), dryRun: false, budgetUsd: 20 });
    const withContent = await estimateRun(s.ctxFor(client), { ...def, retryableAnswers: async () => [] }, { client: client.asClient(), dryRun: false, budgetUsd: 20 });
    const one = requestCostUsd(price(), { inputTokens: 5000, outputTokens: 64_000 });
    expect(plain.est.retryAllowanceWorstUsd).toBe(0);
    expect(withContent.est.retryAllowanceWorstUsd).toBeCloseTo(2 * one, 12);       // allowance 1 request, 2 retries, each at the cap
    expect(withContent.est.firstAttemptWorstUsd).toBeCloseTo(plain.est.firstAttemptWorstUsd, 12);
  });
  it('estimateItems at the cap: priced for content retries, free for truncation-only stages', () => {
    const it1 = { key: 'a', person_code: 'P', promptTokens: 5000, outputTokens: 100, maxTokens: MAX_TOKENS_CAP, words: 1 };
    expect(estimateItems(MODEL, [it1], MAX_TOKENS_CAP, MAX_TOKENS_CAP, true).retryAllowanceWorstUsd).toBeGreaterThan(0);
    expect(estimateItems(MODEL, [it1], MAX_TOKENS_CAP, MAX_TOKENS_CAP, false).retryAllowanceWorstUsd).toBe(0);
  });
});

describe('S2: a free retry of an expired repair attempt is gated by the repair record, and the record closes', () => {
  /** A pilot whose run has no headroom: cap = its worst case to the cent, and its first answers were billed far more input than counted. */
  async function noHeadroom(failAt: { key: string }) {
    const perMillion = requestCostUsd(price(), { inputTokens: 1_000_000, outputTokens: 0 });
    // first answers billed with enough input to take the run well past its own cap
    const w = await pilotInMiniature({ tight: true, billFirst: Math.ceil((8 / perMillion) * 1_000_000), repair: (id) => { const p = parseCustomId(id, 'rt-s2-rp'); return p.key === failAt.key && p.attempt === 2 ? ({ type: 'expired' } as Result) : good(); } });
    return w;
  }
  const runSpent = (w: Awaited<ReturnType<typeof pilotInMiniature>>) => w.s.f.tables.rt_raw_responses.reduce((n, r) => n + requestCostUsd(price(), { inputTokens: Number((r.response as any)?.usage?.input_tokens ?? 0), outputTokens: Number((r.response as any)?.usage?.output_tokens ?? 0) }), 0);

  it('sends the free retry as a repair attempt at 64,000 although the pilot run itself is over its cap; the repair record holds its marker and batch', async () => {
    const w = await noHeadroom({ key: 'v03' });
    const retryWorst = requestCostUsd(price(), { inputTokens: 5000, outputTokens: 64_000 });
    expect(runSpent(w) + retryWorst).toBeGreaterThan(w.cap);                                // precondition: the run's own cap has no room for it (the old gate refused here)
    expect(runSpent(w) + 20).toBeLessThan(100);
    const ctx = w.s.ctxFor(w.client);
    const e = await estimateRepair(ctx, w.def, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: 20 });
    await recordRepairEstimate(ctx, { def: w.def, run: await run(w.s, w.runId), outcome: e, budgetUsd: 20, script: 't', gitSha: null });
    await submitRepair(ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 });
    const r1 = await collectRun(ctx, w.def, await run(w.s, w.runId), { noWait: false });
    expect(r1).toMatchObject({ status: 'collecting', unresolved: 1, retriesPending: 1 });
    const sent = await submitRun(ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap });
    expect(sent).toEqual({ batches: 1, requests: 1, retries: 1 });
    expect(parseCustomId(w.client.created[2].requests[0].custom_id, w.runId)).toMatchObject({ key: 'v03', pass: 's2r', attempt: 3 });
    const rec = (await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!;
    expect(rec.status).toBe('submitted');
    expect(rec.batch_ids).toEqual([expect.stringMatching(/^pending:/), 'msgbatch_2', expect.stringMatching(/^pending:/), 'msgbatch_3']);
    expect(await collectRun(ctx, w.def, await run(w.s, w.runId), { noWait: false })).toMatchObject({ status: 'completed', unresolved: 0 });
    expect((await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!.status).toBe('completed');
  });
  it('is refused by the REPAIR record\'s cap when that has no room (and the key fails as retry_refused_by_cap); the record still closes, because the key has a row', async () => {
    const w = await noHeadroom({ key: 'v03' });
    const ctx = w.s.ctxFor(w.client);
    const e = await estimateRepair(ctx, w.def, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: 20 });
    await recordRepairEstimate(ctx, { def: w.def, run: await run(w.s, w.runId), outcome: e, budgetUsd: 20, script: 't', gitSha: null });
    await submitRepair(ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 });
    await collectRun(ctx, w.def, await run(w.s, w.runId), { noWait: false });
    // the repair has spent a little; give its record a cap with no room for another 64,000-token request (an in-memory edit of the record)
    w.s.f.tables.rt_runs.find((x) => x.id === repairRunIdOf(w.runId))!.budget_usd = 0.01;
    const sent = await submitRun(ctx, w.def, await run(w.s, w.runId), { budgetUsd: w.cap });
    expect(sent).toEqual({ batches: 0, requests: 0, retries: 0 });
    expect(w.s.logs.join('\n')).toMatch(/1 retry\(ies\) refused by the cap/);
    expect(w.client.created).toHaveLength(2);
    expect(w.s.f.tables.rt_segments.filter((x) => x.video_id === 'v03' && x.attempt === 2)).toMatchObject([{ valid: false, error: 'retry_refused_by_cap' }]);
    // the key has a row but its last response is still an unbilled failure ("retry" by outcome): the record must close all the same
    const done = await collectRun(ctx, w.def, await run(w.s, w.runId), { noWait: false });
    expect(done).toMatchObject({ status: 'completed', unresolved: 0 });
    expect((await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!.status).toBe('completed');
  });
});

describe('S3: the repair record is marked before the batch exists, and --resume reconciles it', () => {
  async function estimatedForCrash() {
    const w = await pilotInMiniature();
    const ctx = w.s.ctxFor(w.client);
    const e = await estimateRepair(ctx, w.def, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: 20 });
    await recordRepairEstimate(ctx, { def: w.def, run: await run(w.s, w.runId), outcome: e, budgetUsd: 20, script: 't', gitSha: null });
    return { ...w, ctx };
  }
  /** Makes the update that records the batch id on the repair record fail, like a crash right after batches.create. */
  function crashAfterCreate(w: Awaited<ReturnType<typeof estimatedForCrash>>) {
    const state = { armed: true };
    const realFrom = w.s.f.db.from.bind(w.s.f.db);
    (w.s.f.db as any).from = (table: string) => {
      const q = realFrom(table) as any;
      if (table !== 'rt_runs') return q;
      const update = q.update.bind(q);
      q.update = (patch: Record<string, any>) => {
        if (state.armed && patch.status === 'submitted' && Array.isArray(patch.batch_ids) && patch.batch_ids.length === 2 && String(patch.batch_ids[0]).startsWith('pending:') && String(patch.batch_ids.at(-1)).startsWith('msgbatch_')) throw new Error('simulated crash');
        return update(patch);
      };
      return q;
    };
    return state;
  }

  it('a crash between batches.create and the record update still counts the repair\'s cap as committed; a second submit is refused; --resume reconciles and collects', async () => {
    const w = await estimatedForCrash();
    const crash = crashAfterCreate(w);
    const before = runCommitmentUsd((await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))! as never);
    expect(before).toBe(0);                                                                   // estimated, no batch: commits nothing
    await expect(submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 })).rejects.toThrow(/simulated crash/);
    expect(w.client.created).toHaveLength(2);                                                 // the batch exists
    const rec = (await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!;
    expect(rec.status).toBe('submitting');
    expect(rec.batch_ids).toEqual([expect.stringMatching(/^pending:/)]);                      // no batch id recorded on it ...
    expect(runCommitmentUsd(rec as never)).toBe(20);                                          // ... yet its cap counts against the study budget
    crash.armed = false;                                                                      // the process is back up
    // no second repair, and no other submit mistakes the record's marker for another submission in flight
    await expect(submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 })).rejects.toThrow(/already submitted or in flight|uncollected|not been fully collected/);
    expect(w.client.created).toHaveLength(2);
    const res = await collectRun(w.ctx, w.def, await run(w.s, w.runId), { noWait: false });
    expect(res).toMatchObject({ status: 'completed', unresolved: 0, repairPending: 0 });
    expect(w.s.logs.join('\n')).toMatch(/repair record rt-s2-rp-repair reconciled \(status "submitted"\)/);
    const done = (await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!;
    expect(done.status).toBe('completed');
    expect(done.batch_ids).toEqual([expect.stringMatching(/^pending:/), 'msgbatch_2']);
  });
  it('a record marker with no counterpart on the run, older than the lock window, means no batch was created: it is voided and the record is submittable again; a young one is left alone', async () => {
    const w = await estimatedForCrash();
    const row = w.s.f.tables.rt_runs.find((x) => x.id === repairRunIdOf(w.runId))!;
    row.status = 'submitting';
    row.batch_ids = ['pending:2026-12-08T11:59:00.000Z:10:abcdef123456'];                      // 1 minute before ctx.now (12:00)
    expect(await reconcileRepairRecord(w.ctx, w.runId)).toBe(false);
    expect((await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!.status).toBe('submitting');
    row.batch_ids = ['pending:2026-12-08T11:00:00.000Z:10:abcdef123456'];                      // an hour before
    expect(await reconcileRepairRecord(w.ctx, w.runId)).toBe(true);
    const rec = (await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!;
    expect(rec.status).toBe('estimated');
    expect(rec.batch_ids).toEqual(['pending:2026-12-08T11:00:00.000Z:10:abcdef123456', expect.stringMatching(/^void:/)]);
    expect(await submitRepair(w.ctx, w.def, await run(w.s, w.runId), { budgetUsd: 20 })).toEqual({ batches: 1, requests: 10 });
  });
});

describe('nits: pilot scope only, --cancel, the label from the constant', () => {
  it('the repair is refused for a run that is not pilot-scope', async () => {
    const w = await pilotInMiniature();
    w.s.f.tables.rt_runs.find((x) => x.id === w.runId)!.scope = 'full';
    await expect(estimateRepair(w.s.ctxFor(w.client), w.def, await run(w.s, w.runId), { client: w.client.asClient(), dryRun: false, budgetUsd: 20 })).rejects.toThrow(/not a pilot-scope run/);
    await expect(submitRepair(w.s.ctxFor(w.client), w.def, await run(w.s, w.runId), { budgetUsd: 20 })).rejects.toThrow(/not a pilot-scope run/);
    await expect(cancelRepair(w.s.ctxFor(w.client), await run(w.s, w.runId))).rejects.toThrow(/not a pilot-scope run/);
  });
  it('EXCLUSION_LABELS.truncated_at_cap is derived from MAX_TOKENS_CAP', () => {
    expect(EXCLUSION_LABELS.truncated_at_cap).toBe(`cut off at the ${MAX_TOKENS_CAP.toLocaleString('en-US')}-token output cap (truncated_at_cap)`);
  });
  async function cli(argv: string[], w: Awaited<ReturnType<typeof pilotInMiniature>>) {
    const out: string[] = [];
    const hooks: StageHooks = { stage: 'S2', script: 's2/segment.ts', summary: 't', plan: async () => { throw new Error('no'); }, fromRun: async () => w.def };
    await runStage(hooks, argv, { db: w.s.f.db, makeClient: () => w.client.asClient(), log: (l) => out.push(l), env: { RT_MODEL_SEGMENT: MODEL }, now: () => new Date('2026-12-08T12:00:00Z'), sleep: async () => undefined });
    return out.join('\n');
  }
  const base = ['--pilot', '--run-id', 'rt-s2-rp'];

  it('--repair-truncated --cancel abandons a recorded, unsubmitted repair: the claim is released, nothing is committed, the record is final', async () => {
    const w = await pilotInMiniature();
    await cli([...base, '--repair-truncated', '--estimate', '--budget-usd', '20'], w);
    // claimed: an ordinary submit sends nothing
    expect(await submitRun(w.s.ctxFor(w.client), w.def, await run(w.s, w.runId), { budgetUsd: 20 })).toMatchObject({ requests: 0 });
    const out = await cli([...base, '--repair-truncated', '--cancel'], w);
    expect(out).toMatch(/canceled rt-s2-rp-repair: no batch was ever created/);
    const rec = (await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!;
    expect(rec.status).toBe('canceled');
    expect(runCommitmentUsd(rec as never)).toBe(0);
    expect(await cli([...base, '--repair-truncated', '--cancel'], w)).toMatch(/already canceled/);
    // released: the 2 waiting requests are retried the ordinary way again
    expect(await submitRun(w.s.ctxFor(w.client), w.def, await run(w.s, w.runId), { budgetUsd: 20 })).toMatchObject({ requests: 2, retries: 2 });
    // final: no new estimate and no submit under this run id
    await expect(cli([...base, '--repair-truncated', '--submit', '--budget-usd', '20'], w)).rejects.toThrow(/already submitted or finished/);
  });
  it('--cancel is refused once the repair holds a batch (or a pending marker), and without --repair-truncated, and with nothing recorded', async () => {
    const w = await pilotInMiniature();
    await expect(cli([...base, '--repair-truncated', '--cancel'], w)).rejects.toThrow(/nothing to cancel/);
    await cli([...base, '--repair-truncated', '--estimate', '--budget-usd', '20'], w);
    await cli([...base, '--repair-truncated', '--submit', '--budget-usd', '20'], w);
    await expect(cli([...base, '--repair-truncated', '--cancel'], w)).rejects.toThrow(/only an unsubmitted repair can be canceled/);
    await expect(cli([...base, '--cancel'], w)).rejects.toThrow(/only with --repair-truncated|goes only with --repair-truncated/);
    expect((await fetchRun(w.s.f.db, repairRunIdOf(w.runId)))!.status).toBe('submitted');
  });
});
