/**
 * The whole paid-stage machinery (estimate -> submit -> resume) for S2 against an in-memory database whose inserts are
 * checked by a mirror of the migration's constraints, and a fake Anthropic client. No network, no real API, no real database.
 */
import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { RETRY_ORDER_SEED, S2_LEGACY_OUTPUT_MODEL, STAGE_SETTINGS } from '../lib/config';
import {
  collectRun, estimateLines, fetchRepairRecord, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx, type RunRow,
} from '../lib/engine';
import { BudgetRefusal } from '../lib/estimate';
import { compareStr, seedRank, sha256Hex, wordCount } from '../lib/hash';
import { priceFor, requestCostUsd } from '../lib/model';
import { loadStagePrompt } from '../lib/rt-prompts';
import { SnapshotHashMismatchError, type SnapshotRow } from '../lib/snapshot';
import { realBatchIds, voidPending } from '../lib/batch-rt';
import { parseCustomId } from '../../book-tally/lib/batch';
import { makeS2Stage } from '../s2/stage';
import { world, fakeDb, type FakeDb, type Row } from './fakes';
import { checkRow } from './rt-checks';

const MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const SNAP = 'rt-s0-20261207';
/** The floor these generic engine tests run S2 with: the stage floor is now 64,000 (the cap), which leaves no room to show a doubling. */
const TEST_FLOOR = 16_000;
/**
 * These tests exercise the engine (sizing, retries, gates), not the S2 numbers. They size S2 requests with the length-dependent output model that
 * S2 used before the pilot, injected into makeS2Stage (the real default is now a flat 7,083 tokens per request, see lib/config.ts and
 * tests/s2-repair.test.ts), so that the per-request sizing and the "expected above the cap" flag can still be shown with short synthetic texts.
 */
const LEGACY_S2_OUTPUT = { ...S2_LEGACY_OUTPUT_MODEL };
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

class FakeAnthropic {
  created: Array<{ id: string; requests: Array<{ custom_id: string; params: Record<string, any> }> }> = [];
  counted: Array<Record<string, any>> = [];
  constructor(public responder: (customId: string, params: Record<string, any>) => Result = () => ({ type: 'succeeded', message: msg(goodAnswer) }), public tokens = 5000) {}
  messages = {
    countTokens: async (p: Record<string, any>) => { this.counted.push(p); return { input_tokens: this.tokens }; },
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

function setup(opts: { texts?: Record<string, string>; fail?: { table: string; times: number } } = {}) {
  const texts = opts.texts ?? { v1: TEXT, v2: TEXT };
  const snap = snapRows(texts);
  const seed: Record<string, Row[]> = {
    ...world(Object.entries(texts).map(([id, text]) => ({ id, text }))),
    rt_runs: [{ id: SNAP, stage: 'S0', status: 'completed', params: { summary: { videos: snap.length } }, batch_ids: [] }],
    rt_snapshot: snap.map((r) => ({ run_id: SNAP, ...r })),
    rt_prompts: [], rt_raw_responses: [], rt_segments: [],
  };
  let failures = opts.fail?.times ?? 0;
  const f: FakeDb = fakeDb(seed, {
    validate: (table, row, tables) => {
      if (opts.fail && table === opts.fail.table && failures > 0) { failures--; return 'injected failure'; }
      return checkRow(table, row, tables);
    },
  });
  const logs: string[] = [];
  const ctxFor = (client: FakeAnthropic): EngineCtx => ({
    db: f.db, makeClient: () => client.asClient(), log: (l) => logs.push(l), now: () => new Date('2026-12-07T12:00:00Z'), sleep: async () => undefined, pollMs: 1,
  });
  const defFor = (runId: string, maxTokens = TEST_FLOOR) => makeS2Stage({
    db: f.db, runId, model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens, prompt: loadStagePrompt('segment'), snapshotRunId: SNAP, snapshotRows: snap, outputModel: LEGACY_S2_OUTPUT,
    plan: { people: [{ person_code: 'P0001', group: '2', videos: Object.keys(texts) }] },
  });
  return { f, logs, ctxFor, defFor, snap };
}

/** estimate (with the free countTokens endpoint) + record */
async function estimated(s: ReturnType<typeof setup>, client: FakeAnthropic, runId: string, cap: number, maxTokens?: number) {
  const ctx = s.ctxFor(client);
  const def = s.defFor(runId, maxTokens);
  const outcome = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: cap });
  await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params: { snapshot_run_id: SNAP }, outcome, budgetUsd: cap, script: 'test', gitSha: null });
  return { ctx, def, outcome };
}

const nonSelectOps = (f: FakeDb) => f.ops.filter((o) => o.op !== 'select');

describe('estimate', () => {
  it('counts tokens with the free endpoint for every request, prices them at batch rates, spends nothing, writes one rt_runs row', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { outcome } = await estimated(s, client, 'rt-s2-t1', 5);
    expect(client.counted).toHaveLength(2);
    expect(client.created).toHaveLength(0);
    expect(outcome.tokenMethod).toMatch(/countTokens on all 2 requests \(free endpoint, no spend\)/);
    const words = wordCount(TEXT);
    const out = Math.ceil(LEGACY_S2_OUTPUT.thinking + Math.ceil(words / LEGACY_S2_OUTPUT.wordsPerUnit) * LEGACY_S2_OUTPUT.perUnit);
    expect(outcome.est).toMatchObject({ requests: 2, inputTokens: 10_000, outputTokens: 2 * out });
    expect(outcome.est.expectedUsd).toBeCloseTo(2 * requestCostUsd(priceFor(MODEL), { inputTokens: 5000, outputTokens: out }), 12);
    expect(outcome.est.firstAttemptWorstUsd).toBeCloseTo(2 * requestCostUsd(priceFor(MODEL), { inputTokens: 5000, outputTokens: TEST_FLOOR }), 12);
    const run = await fetchRun(s.f.db, 'rt-s2-t1');
    expect(run).toMatchObject({ stage: 'S2', status: 'estimated', model: MODEL, scope: 'pilot' });
    expect(Number(run!.budget_usd)).toBe(5);
    expect(nonSelectOps(s.f).map((o) => o.table)).toEqual(['rt_runs']);
    expect(estimateLines(s.defFor('rt-s2-t1'), outcome).join('\n')).toMatch(/expected cost \$[\d.]+ .*first-attempt worst case/);
    // worst case of the whole run: both first attempts at 16,000 + a retry allowance of 1 request (10% rounded up) retried twice (32,000 + 64,000), input paid each time
    const price = priceFor(MODEL);
    const cost = (m: number) => requestCostUsd(price, { inputTokens: 5000, outputTokens: m });
    const retry = cost(32_000) + cost(64_000);
    expect(outcome.est).toMatchObject({ retryAllowanceRequests: 1 });
    expect(outcome.est.retryAllowanceWorstUsd).toBeCloseTo(retry, 10);
    expect(outcome.est.totalWorstUsd).toBeCloseTo(2 * cost(16_000) + retry, 10);
    expect(run!.estimate).toMatchObject({ retry_allowance_requests: 1, retry_share_max: 0.1 });
    expect(Number(run!.estimate!.total_worst_usd)).toBeCloseTo(2 * cost(16_000) + retry, 10);
    const lines = estimateLines(s.defFor('rt-s2-t1'), outcome).join('\n');
    expect(lines).toMatch(/expected cost \$[\d.]+ .*first-attempt worst case \$[\d.]+/);
    expect(lines).toMatch(/retry allowance: 1 of 2 requests \(10% rounded up\).*worst case \$[\d.]+.*retry_allowance_exhausted/);
    expect(lines).toMatch(/TOTAL WORST CASE \$[\d.]+ = first attempts \$[\d.]+ \+ retry allowance \$[\d.]+/);
  });
  it('the request carries no temperature, a JSON-schema output format, the static system prompt and the model from the stage', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    await estimated(s, client, 'rt-s2-t2', 5);
    const p = client.counted[0];
    expect(p.model).toBe(MODEL);
    expect(p).not.toHaveProperty('temperature');
    expect(p.output_config?.format?.type).toBe('json_schema');
    expect(JSON.stringify(p.system)).toContain('S2, segmentation');
  });
  it('--dry-run style: no client, no API call, characters / 3.5', async () => {
    const s = setup();
    const ctx = s.ctxFor(new FakeAnthropic());
    const o = await estimateRun(ctx, s.defFor('rt-s2-t3'), { client: null, dryRun: true, budgetUsd: 5 });
    expect(o.tokenMethod).toMatch(/no API call/);
    expect(o.est.inputTokens).toBeGreaterThan(0);
    expect(nonSelectOps(s.f)).toEqual([]);
  });
  it('refuses a cap below the expected cost, a missing cap, and a cap over the study budget', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const ctx = s.ctxFor(client);
    await expect(estimateRun(ctx, s.defFor('rt-s2-t4'), { client: client.asClient(), dryRun: false, budgetUsd: 0.0001 })).rejects.toThrow(/exceeds the cap/);
    // the expected cost fits ($0.1) but the worst case over all attempts does not: refused, nothing is recorded, the message names the cap needed
    await expect(estimateRun(ctx, s.defFor('rt-s2-t4'), { client: client.asClient(), dryRun: false, budgetUsd: 0.1 })).rejects.toThrow(/the worst case \$[\d.]+ .*exceeds the cap \$0\.1000; re-estimate with a cap of at least/);
    await expect(estimateRun(ctx, s.defFor('rt-s2-t4'), { client: client.asClient(), dryRun: false, budgetUsd: undefined })).rejects.toThrow(/--budget-usd <cap> is required/);
    await expect(estimateRun(ctx, s.defFor('rt-s2-t4'), { client: client.asClient(), dryRun: false, budgetUsd: 100.01 })).rejects.toThrow(/study budget/);
    expect(nonSelectOps(s.f)).toEqual([]);
  });
  it('refuses a prompt over the long-context guard (the price table has no long-context tier)', async () => {
    const s = setup();
    const client = new FakeAnthropic(undefined, 100_001);
    await expect(estimateRun(s.ctxFor(client), s.defFor('rt-s2-t5'), { client: client.asClient(), dryRun: false, budgetUsd: 50 })).rejects.toThrow(/long-context guard/);
  });
  it('recording is idempotent for the same requests and cap; a different cap or different requests is refused, never overwritten', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const a = await estimated(s, client, 'rt-s2-t6', 5);
    expect(await recordEstimate(a.ctx, { def: a.def, scope: 'pilot', snapshotRunId: SNAP, params: {}, outcome: a.outcome, budgetUsd: 5, script: 't', gitSha: null })).toBe('same');
    await expect(recordEstimate(a.ctx, { def: a.def, scope: 'pilot', snapshotRunId: SNAP, params: {}, outcome: a.outcome, budgetUsd: 6, script: 't', gitSha: null })).rejects.toThrow(/already recorded with different requests or a different cap/);
    expect(s.f.tables.rt_runs.filter((r) => r.id === 'rt-s2-t6')).toHaveLength(1);
  });
});

describe('transcript hashes are verified before any text is sent', () => {
  it('a changed transcript stops the estimate and the submit with no API call and no write', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { def } = await estimated(s, client, 'rt-s2-h1', 5);
    const before = client.counted.length;
    // the live transcript changes after the freeze
    (s.f.tables.nde_vids.find((r) => r.videoId === 'v2') as Row).subtitles_punctuated = `${TEXT} edited`;
    const opsBefore = nonSelectOps(s.f).length;
    await expect(estimateRun(s.ctxFor(client), s.defFor('rt-s2-h2'), { client: client.asClient(), dryRun: false, budgetUsd: 5 })).rejects.toBeInstanceOf(SnapshotHashMismatchError);
    const run = (await fetchRun(s.f.db, 'rt-s2-h1'))!;
    await expect(submitRun(s.ctxFor(client), def, run, { budgetUsd: 5 })).rejects.toBeInstanceOf(SnapshotHashMismatchError);
    expect(client.created).toHaveLength(0);
    expect(client.counted.length).toBe(before);       // the page failing verification was never counted either
    expect(nonSelectOps(s.f)).toHaveLength(opsBefore);
  });
});

describe('submit guards', () => {
  const sub = (s: ReturnType<typeof setup>, client: FakeAnthropic, def: ReturnType<typeof s.defFor>, run: RunRow, o: Partial<Parameters<typeof submitRun>[3]> = {}) =>
    submitRun(s.ctxFor(client), def, run, { budgetUsd: 5, ...o });
  it('needs an explicit cap equal to the recorded one and a worst case within it; no option accepts a worst case above the cap', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { def } = await estimated(s, client, 'rt-s2-g1', 5);
    const run = (await fetchRun(s.f.db, 'rt-s2-g1'))!;
    await expect(sub(s, client, def, run, { budgetUsd: undefined })).rejects.toThrow(/needs --budget-usd/);
    await expect(sub(s, client, def, run, { budgetUsd: 50 })).rejects.toThrow(/differs from the cap recorded/);
    // a recorded estimate whose worst case is above the cap (hand-edited in this in-memory table) is refused, whatever else is passed
    (s.f.tables.rt_runs.find((r) => r.id === 'rt-s2-g1')!.estimate as Record<string, unknown>).total_worst_usd = 5.01;
    await expect(sub(s, client, def, (await fetchRun(s.f.db, 'rt-s2-g1'))!)).rejects.toThrow(/worst case \$5\.01 .* is above the cap \$5\.00; re-estimate with a cap of at least/);
    // an estimate recorded without the worst case over all attempts (older version) is refused too
    delete (s.f.tables.rt_runs.find((r) => r.id === 'rt-s2-g1')!.estimate as Record<string, unknown>).total_worst_usd;
    await expect(sub(s, client, def, (await fetchRun(s.f.db, 'rt-s2-g1'))!)).rejects.toThrow(/no worst case with a retry allowance/);
    expect(client.created).toHaveLength(0);
    expect(s.f.tables.rt_prompts).toHaveLength(0);
  });
  it('has no --accept-worst-case / --confirm-retries: the submit options are the cap and an adopted batch only', () => {
    const o: Parameters<typeof submitRun>[3] = { budgetUsd: 5 };
    expect(Object.keys(o)).toEqual(['budgetUsd']);
  });
  it('refuses when other runs already commit the study budget', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { def } = await estimated(s, client, 'rt-s2-g2', 5);
    s.f.tables.rt_runs.push({ id: 'other', stage: 'S3', status: 'completed', estimated_cost_usd: 99, actual_cost_usd: 98, batch_ids: ['b'] });
    const run = (await fetchRun(s.f.db, 'rt-s2-g2'))!;
    await expect(sub(s, client, def, run)).rejects.toThrow(/over the \$100\.00 study budget/);
    expect(client.created).toHaveLength(0);
  });
  it('refuses when the requests changed since the estimate (fingerprint)', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    await estimated(s, client, 'rt-s2-g3', 5);
    const run = (await fetchRun(s.f.db, 'rt-s2-g3'))!;
    const changed = s.defFor('rt-s2-g3', TEST_FLOOR - 1000);
    await expect(sub(s, client, changed, run)).rejects.toThrow(/fingerprint mismatch/);
    expect(client.created).toHaveLength(0);
  });
  it('a run that was never estimated cannot be submitted', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const def = s.defFor('rt-s2-g4');
    await expect(sub(s, client, def, { id: 'rt-s2-g4', stage: 'S2', scope: null, snapshot_run_id: SNAP, status: 'estimated', model: MODEL, effort: 'medium', params: {}, estimate: null, estimated_cost_usd: 1, budget_usd: 5, batch_ids: [] })).rejects.toThrow(/no stored estimate/);
  });
});

describe('submit then resume', () => {
  async function submitted(s: ReturnType<typeof setup>, client: FakeAnthropic, runId: string, cap = 5, maxTokens?: number) {
    const e = await estimated(s, client, runId, cap, maxTokens);
    const run = (await fetchRun(s.f.db, runId))!;
    const r = await submitRun(e.ctx, e.def, run, { budgetUsd: cap });
    return { ...e, r };
  }
  it('submits one batch with custom_ids under the run id, records the batch id and the prompt, then collects, parses, stores and prices', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { ctx, def, r } = await submitted(s, client, 'rt-s2-r1');
    expect(r).toEqual({ batches: 1, requests: 2, retries: 0 });
    expect(client.created[0].requests.every((q) => q.custom_id.startsWith('rt-s2-r1_'))).toBe(true);
    expect(client.created[0].requests.every((q) => !('temperature' in q.params))).toBe(true);
    let run = (await fetchRun(s.f.db, 'rt-s2-r1'))!;
    expect(run.status).toBe('submitted');
    expect(realBatchIds(run.batch_ids)).toEqual(['msgbatch_1']);
    expect(run.batch_ids[0]).toMatch(/^pending:2026-12-07T12:00:00\.000Z:2:[0-9a-f]{12}$/);      // the durable marker written BEFORE batches.create stays as the audit trail
    expect(s.f.tables.rt_prompts.map((p) => p.sha256)).toEqual([def.prompt.sha256]);

    const res = await collectRun(ctx, def, run, { noWait: false });
    expect(res).toMatchObject({ status: 'completed', stored: 2, rowsWritten: 4, unresolved: 0, retriesPending: 0 });
    expect(s.f.tables.rt_raw_responses).toHaveLength(2);
    expect(s.f.tables.rt_segments).toHaveLength(4);
    expect(s.f.tables.rt_segments.every((x) => x.valid === true && x.quote_verified === true)).toBe(true);
    run = (await fetchRun(s.f.db, 'rt-s2-r1'))!;
    expect(run.status).toBe('completed');
    const per = requestCostUsd(priceFor(MODEL), { inputTokens: 5000, outputTokens: 700 });
    expect(Number(run.actual_cost_usd)).toBeCloseTo(2 * per, 10);
    expect((run as unknown as { actual_usage: Record<string, number> }).actual_usage).toMatchObject({ requests: 2, inputTokens: 10_000, outputTokens: 1400, unresolved_requests: 0 });
    expect((run as unknown as { model_version: string }).model_version).toBe(`${MODEL}-20261101`);
  });
  it('only appends: the sole UPDATEs are to rt_runs, and never touch an existing table', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { ctx, def } = await submitted(s, client, 'rt-s2-r2');
    await collectRun(ctx, def, (await fetchRun(s.f.db, 'rt-s2-r2'))!, { noWait: false });
    const written = nonSelectOps(s.f);
    expect(new Set(written.map((o) => o.table))).toEqual(new Set(['rt_runs', 'rt_prompts', 'rt_raw_responses', 'rt_segments']));
    expect(written.filter((o) => o.op === 'update').every((o) => o.table === 'rt_runs')).toBe(true);
  });
  it('resume is idempotent: a second --resume writes nothing, and submitting a completed run sends nothing', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { ctx, def } = await submitted(s, client, 'rt-s2-r3');
    await collectRun(ctx, def, (await fetchRun(s.f.db, 'rt-s2-r3'))!, { noWait: false });
    const n = nonSelectOps(s.f).length;
    const again = await collectRun(ctx, def, (await fetchRun(s.f.db, 'rt-s2-r3'))!, { noWait: false });
    expect(again).toMatchObject({ status: 'completed', stored: 0, rowsWritten: 0 });
    expect(nonSelectOps(s.f)).toHaveLength(n);
    const run = (await fetchRun(s.f.db, 'rt-s2-r3'))!;
    await expect(submitRun(ctx, def, run, { budgetUsd: 5 })).rejects.toThrow(/status "completed"/);
    expect(client.created).toHaveLength(1);
  });
  it('a second submit while the first batch is uncollected is refused (no double spend)', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { ctx, def } = await submitted(s, client, 'rt-s2-r4');
    const run = (await fetchRun(s.f.db, 'rt-s2-r4'))!;
    await expect(submitRun(ctx, def, run, { budgetUsd: 5 })).rejects.toThrow(/not been fully collected/);
    expect(client.created).toHaveLength(1);
  });
  it('raw responses are stored BEFORE parsing: when writing parsed rows fails, the raw responses are safe and a later resume finishes without re-storing them', async () => {
    const s = setup({ fail: { table: 'rt_segments', times: 1 } });
    const client = new FakeAnthropic();
    const { ctx, def } = await submitted(s, client, 'rt-s2-r5');
    await expect(collectRun(ctx, def, (await fetchRun(s.f.db, 'rt-s2-r5'))!, { noWait: false })).rejects.toThrow(/injected failure/);
    expect(s.f.tables.rt_raw_responses).toHaveLength(2);
    expect(s.f.tables.rt_segments.length).toBeLessThan(4);
    expect((await fetchRun(s.f.db, 'rt-s2-r5'))!.status).not.toBe('completed');
    const res = await collectRun(ctx, def, (await fetchRun(s.f.db, 'rt-s2-r5'))!, { noWait: false });
    expect(res).toMatchObject({ status: 'completed', stored: 0, unresolved: 0 });
    expect(s.f.tables.rt_raw_responses).toHaveLength(2);
    expect(s.f.tables.rt_segments).toHaveLength(4);
    expect(client.created).toHaveLength(1);
  });
  it('an unparsable answer is kept as raw response plus one invalid row, and the run still completes', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => ({ type: 'succeeded', message: msg(id.endsWith('v1_1') || id.includes('_v1_') ? 'not json' : goodAnswer) }));
    const { ctx, def } = await submitted(s, client, 'rt-s2-r6');
    const res = await collectRun(ctx, def, (await fetchRun(s.f.db, 'rt-s2-r6'))!, { noWait: false });
    expect(res.status).toBe('completed');
    const bad = s.f.tables.rt_segments.filter((x) => x.valid === false);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({ video_id: 'v1', error: 'json_parse_error', quote_verified: false });
    expect(s.f.tables.rt_raw_responses).toHaveLength(2);
  });
  it('a quote that is not in the transcript is stored but flagged invalid, not counted', async () => {
    const s = setup();
    const wrong = JSON.stringify({ narrated_reading: false, target_person_confident: true, segments: [{ speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: null, start_quote: 'a completely different sentence about snow', end_quote: 'bright light and felt peace' }] });
    const client = new FakeAnthropic(() => ({ type: 'succeeded', message: msg(wrong) }));
    const { ctx, def } = await submitted(s, client, 'rt-s2-r7');
    await collectRun(ctx, def, (await fetchRun(s.f.db, 'rt-s2-r7'))!, { noWait: false });
    expect(s.f.tables.rt_segments).toHaveLength(2);
    expect(s.f.tables.rt_segments.every((x) => x.valid === false && x.quote_verified === false && x.error === 'start_quote_not_found')).toBe(true);
  });
  it('--no-wait leaves a batch that has not ended alone', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { ctx, def } = await submitted(s, client, 'rt-s2-r8');
    const realRetrieve = client.messages.batches.retrieve;
    client.messages.batches.retrieve = async (id: string) => ({ ...(await realRetrieve(id)), processing_status: 'in_progress', request_counts: { processing: 2, succeeded: 0, errored: 0, canceled: 0, expired: 0 } });
    const res = await collectRun(ctx, def, (await fetchRun(s.f.db, 'rt-s2-r8'))!, { noWait: true });
    expect(res.waiting).toEqual(['msgbatch_1']);
    expect(res.status).not.toBe('completed');
    expect(s.f.tables.rt_raw_responses).toHaveLength(0);
  });
});

describe('retries', () => {
  it('a truncated answer is stored, then retried once with doubled max_tokens as attempt 2, within the cap; completes after the retry', async () => {
    const s = setup();
    let first = true;
    const client = new FakeAnthropic((id) => {
      if (first && id.includes('_v1_')) { first = false; return { type: 'succeeded', message: msg('{"narrated_reading":', 'max_tokens', { output_tokens: 16000 }) }; }
      return { type: 'succeeded', message: msg(goodAnswer) };
    });
    const cap = 5;
    const e = await estimated(s, client, 'rt-s2-q1', cap, 8000);
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q1'))!, { budgetUsd: cap });
    const r1 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q1'))!, { noWait: false });
    expect(r1).toMatchObject({ status: 'collecting', unresolved: 1, retriesPending: 1 });
    const r2 = await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q1'))!, { budgetUsd: cap });
    expect(r2).toEqual({ batches: 1, requests: 1, retries: 1 });
    const retryReq = client.created[1].requests[0];
    expect(parseCustomId(retryReq.custom_id, 'rt-s2-q1')).toMatchObject({ key: 'v1', attempt: 2 });
    expect(retryReq.params.max_tokens).toBe(16_000);
    const r3 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q1'))!, { noWait: false });
    expect(r3.status).toBe('completed');
    expect(s.f.tables.rt_raw_responses).toHaveLength(3);
    expect(s.f.tables.rt_raw_responses.map((x) => x.attempt).sort()).toEqual([1, 1, 2]);
    expect(s.f.tables.rt_segments.filter((x) => x.video_id === 'v1').every((x) => x.attempt === 2)).toBe(true);
  });
  it('a retry beyond the run\'s own cap is not sent, there is no flag that allows it, and that request fails with retry_refused_by_cap so the run can still complete', async () => {
    const s = setup();
    // every response bills 10 million input tokens (the estimate assumed 5,000): the cap is spent by the first batch
    const client = new FakeAnthropic((id) => (id.includes('_v1_') ? { type: 'succeeded', message: msg('{', 'max_tokens', { output_tokens: 16000, input_tokens: 10_000_000 }) } : { type: 'succeeded', message: msg(goodAnswer) }));
    const cap = 5;
    const e = await estimated(s, client, 'rt-s2-q2', cap);
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q2'))!, { budgetUsd: cap });
    const r1 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q2'))!, { noWait: false });
    expect(r1).toMatchObject({ status: 'collecting', retriesPending: 1 });
    const run = (await fetchRun(s.f.db, 'rt-s2-q2'))!;
    // the retry does not fit the cap: not sent, marked, nothing to submit
    expect(await submitRun(e.ctx, e.def, run, { budgetUsd: cap, confirmRetries: true } as never)).toEqual({ batches: 0, requests: 0, retries: 0 });
    expect(client.created).toHaveLength(1);
    expect(s.logs.join('\n')).toMatch(/1 retry\(ies\) refused by the cap .* fail with retry_refused_by_cap/);
    expect(s.f.tables.rt_segments.filter((x) => x.video_id === 'v1')).toMatchObject([{ valid: false, error: 'retry_refused_by_cap', attempt: 1 }]);
    // resume now completes the run (it is never stuck), and sending again does nothing
    const r2 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q2'))!, { noWait: false });
    expect(r2).toMatchObject({ status: 'completed', unresolved: 0, retriesPending: 0 });
    expect(client.created).toHaveLength(1);
  });
  it('N2: a response truncated when it already had the 64,000-token output cap is not retried: it fails with a clear reason and the run completes', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => (id.includes('_v1_') ? { type: 'succeeded', message: msg('{"narrated_reading":', 'max_tokens', { output_tokens: 64_000 }) } : { type: 'succeeded', message: msg(goodAnswer) }));
    const cap = 20;
    const e = await estimated(s, client, 'rt-s2-q3', cap, 64_000);
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q3'))!, { budgetUsd: cap });
    const res = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q3'))!, { noWait: false });
    expect(res).toMatchObject({ status: 'completed', unresolved: 0, retriesPending: 0 });
    expect(s.f.tables.rt_segments.filter((x) => x.video_id === 'v1')).toMatchObject([{ valid: false, error: 'truncated_at_output_cap_64000', attempt: 1 }]);
    expect(client.created).toHaveLength(1);
  });
  it('the retry allowance: of 100 requests 10 may be retried; the 11th failure is NOT retried, it is marked failed (retry_allowance_exhausted) and reported', async () => {
    const texts = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`v${i}`, TEXT]));
    const s = setup({ texts });
    // v0..v10 (11 requests) are truncated on their first attempt; every retry answers well
    const client = new FakeAnthropic((id) => (/_v(\d|10)_s2_1$/.test(id) ? { type: 'succeeded', message: msg('{"narrated_reading":', 'max_tokens', { output_tokens: 16000 }) } : { type: 'succeeded', message: msg(goodAnswer) }));
    const cap = 30;
    const e = await estimated(s, client, 'rt-s2-q5', cap);
    expect(e.outcome.est.retryAllowanceRequests).toBe(10);
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q5'))!, { budgetUsd: cap });
    const r1 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q5'))!, { noWait: false });
    // the order in which first failures get the allowance is seeded (recorded in params), not key order: the last-ranked of the 11 is left out
    const failing = Array.from({ length: 11 }, (_, i) => `v${i}`).sort((x, y) => compareStr(seedRank(RETRY_ORDER_SEED, x), seedRank(RETRY_ORDER_SEED, y)));
    const left = failing[10];
    expect((await fetchRun(s.f.db, 'rt-s2-q5'))!.estimate).toMatchObject({ retry_order_seed: RETRY_ORDER_SEED });
    expect(r1).toMatchObject({ status: 'collecting', retriesPending: 10, unresolved: 10, allowanceExhausted: [left] });
    expect(s.f.tables.rt_segments.filter((x) => x.video_id === left)).toMatchObject([{ valid: false, error: 'retry_allowance_exhausted', attempt: 1 }]);
    expect(s.logs.join('\n')).toMatch(new RegExp(`1 failed request\\(s\\) beyond the retry allowance of 10 were NOT retried: they are excluded \\(error retry_allowance_exhausted\\).*STOP and report to the owner.*${left}`));
    expect(s.logs.join('\n')).not.toMatch(/follow-up/);
    const sent = await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q5'))!, { budgetUsd: cap });
    expect(sent).toEqual({ batches: 1, requests: 10, retries: 10 });
    expect(client.created[1].requests.map((q) => parseCustomId(q.custom_id, 'rt-s2-q5').key).sort()).toEqual(failing.slice(0, 10).sort());
    const r2 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q5'))!, { noWait: false });
    expect(r2).toMatchObject({ status: 'completed', unresolved: 0, retriesPending: 0 });
    expect(s.f.tables.rt_raw_responses.filter((r) => String(r.custom_id).includes(`_${left}_`))).toHaveLength(1);       // never asked again
    // submitting again sends nothing more and writes nothing new
    const n = nonSelectOps(s.f).length;
    await expect(submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q5'))!, { budgetUsd: cap })).rejects.toThrow(/status "completed"/);
    expect(nonSelectOps(s.f)).toHaveLength(n);
    expect(client.created).toHaveLength(2);
  });
  it('unbilled attempts (expired) do not use the retry allowance: all 11 of 100 are retried, none marked retry_allowance_exhausted', async () => {
    const texts = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`v${i}`, TEXT]));
    const s = setup({ texts });
    const client = new FakeAnthropic((id) => (/_v(\d|10)_s2_1$/.test(id) ? { type: 'expired' } as Result : { type: 'succeeded', message: msg(goodAnswer) }));
    const cap = 30;
    const e = await estimated(s, client, 'rt-s2-u1', cap);
    expect(e.outcome.est.retryAllowanceRequests).toBe(10);
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u1'))!, { budgetUsd: cap });
    const r1 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u1'))!, { noWait: false });
    expect(r1).toMatchObject({ status: 'collecting', retriesPending: 11, unresolved: 11, allowanceExhausted: [] });
    expect(await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u1'))!, { budgetUsd: cap })).toEqual({ batches: 1, requests: 11, retries: 11 });
    const r2 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u1'))!, { noWait: false });
    expect(r2).toMatchObject({ status: 'completed', unresolved: 0, allowanceExhausted: [] });
    expect(s.f.tables.rt_segments.some((x) => x.error === 'retry_allowance_exhausted')).toBe(false);
    expect(s.logs.join('\n')).not.toMatch(/NOT retried/);
  });
  it('an unbilled failure is retried up to 5 attempts in all, then fails as unbilled_attempts_exhausted (never as retry_allowance_exhausted), and the run completes', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => (id.includes('_v1_') ? { type: 'expired' } as Result : { type: 'succeeded', message: msg(goodAnswer) }));
    const cap = 5;
    const e = await estimated(s, client, 'rt-s2-u2', cap);
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u2'))!, { budgetUsd: cap });
    let last: Awaited<ReturnType<typeof collectRun>> | undefined;
    for (let i = 0; i < 5; i++) {
      last = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u2'))!, { noWait: false });
      if (last.status === 'completed') break;
      expect(last).toMatchObject({ unresolved: 1, retriesPending: 1 });
      await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u2'))!, { budgetUsd: cap });
    }
    expect(last).toMatchObject({ status: 'completed', unresolved: 0, retriesPending: 0, allowanceExhausted: [] });
    expect(s.f.tables.rt_raw_responses.filter((r) => String(r.custom_id).includes('_v1_')).map((r) => r.attempt).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(s.f.tables.rt_segments.filter((x) => x.video_id === 'v1')).toMatchObject([{ valid: false, error: 'unbilled_attempts_exhausted', attempt: 5 }]);
    expect(client.created).toHaveLength(5);
    // nothing more is sent once it is final
    await expect(submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u2'))!, { budgetUsd: cap })).rejects.toThrow(/status "completed"/);
  });
  it('an unbilled failure followed by a truncation: the truncation is the first billed failure and does use the allowance, with max_tokens raised once', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => {
      if (id.endsWith('_v1_s2_1')) return { type: 'expired' } as Result;
      if (id.endsWith('_v1_s2_2')) return { type: 'succeeded', message: msg('{"narrated_reading":', 'max_tokens', { output_tokens: 16000 }) };
      return { type: 'succeeded', message: msg(goodAnswer) };
    });
    const cap = 8;
    const e = await estimated(s, client, 'rt-s2-u3', cap, 8000);
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u3'))!, { budgetUsd: cap });
    await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u3'))!, { noWait: false });
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u3'))!, { budgetUsd: cap });
    expect(client.created[1].requests[0].params.max_tokens).toBe(8000);                         // the expiry cost nothing and raised nothing
    await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u3'))!, { noWait: false });
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u3'))!, { budgetUsd: cap });
    expect(client.created[2].requests[0].params.max_tokens).toBe(16_000);
    expect(parseCustomId(client.created[2].requests[0].custom_id, 'rt-s2-u3')).toMatchObject({ key: 'v1', attempt: 3 });
    expect(await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-u3'))!, { noWait: false })).toMatchObject({ status: 'completed', unresolved: 0 });
  });
  it('an answer the stage marks retryable (retryableAnswers) is asked again within the attempts and the cap, then left as it is', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const cap = 20;
    const e = await estimated(s, client, 'rt-s2-q4', cap);
    // stand-in for the S4 rule "same-event evidence unverified": v1's answer is unusable on every attempt
    const def = { ...e.def, retryableAnswers: async () => {
      const top = Math.max(0, ...s.f.tables.rt_raw_responses.filter((r) => String(r.custom_id).includes('_v1_')).map((r) => Number(r.attempt)));
      return top > 0 ? [{ key: 'v1', attempt: top }] : [];
    } };
    await submitRun(e.ctx, def, (await fetchRun(s.f.db, 'rt-s2-q4'))!, { budgetUsd: cap });
    const r1 = await collectRun(e.ctx, def, (await fetchRun(s.f.db, 'rt-s2-q4'))!, { noWait: false });
    expect(r1).toMatchObject({ status: 'collecting', unresolved: 1, retriesPending: 1 });
    expect(await submitRun(e.ctx, def, (await fetchRun(s.f.db, 'rt-s2-q4'))!, { budgetUsd: cap })).toEqual({ batches: 1, requests: 1, retries: 1 });
    expect(parseCustomId(client.created[1].requests[0].custom_id, 'rt-s2-q4')).toMatchObject({ key: 'v1', attempt: 2 });
    expect(client.created[1].requests[0].params.max_tokens).toBe(client.created[0].requests.find((r) => r.custom_id.includes('_v1_'))!.params.max_tokens);     // not truncated: max_tokens not raised
    await collectRun(e.ctx, def, (await fetchRun(s.f.db, 'rt-s2-q4'))!, { noWait: false });
    await submitRun(e.ctx, def, (await fetchRun(s.f.db, 'rt-s2-q4'))!, { budgetUsd: cap });
    const r3 = await collectRun(e.ctx, def, (await fetchRun(s.f.db, 'rt-s2-q4'))!, { noWait: false });
    expect(r3).toMatchObject({ status: 'completed', unresolved: 0, retriesPending: 0 });          // attempt 3 is the last: no fourth
    expect(s.f.tables.rt_raw_responses.filter((r) => String(r.custom_id).includes('_v1_')).map((r) => r.attempt).sort()).toEqual([1, 2, 3]);
    expect(client.created).toHaveLength(3);
  });
});

describe('lost submission response', () => {
  it('a pending marker blocks resubmission; --void-pending refuses a marker younger than 30 minutes', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const e = await estimated(s, client, 'rt-s2-p1', 5);
    const real = client.messages.batches.create;
    client.messages.batches.create = async (a: Parameters<typeof real>[0]) => { await real(a); throw new Error('connection reset'); };
    await expect(submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-p1'))!, { budgetUsd: 5 })).rejects.toThrow(/response was lost/);
    const run = (await fetchRun(s.f.db, 'rt-s2-p1'))!;
    expect(run.status).toBe('submitting');
    expect(run.batch_ids).toHaveLength(1);
    expect(run.batch_ids[0]).toMatch(/^pending:/);
    client.messages.batches.create = real;
    await expect(submitRun(e.ctx, e.def, run, { budgetUsd: 5 })).rejects.toThrow(/no batch found for pending marker [\s\S]*Do NOT resubmit/);
    await expect(voidPending({ db: s.f.db, client: client.asClient(), runId: 'rt-s2-p1', marker: run.batch_ids[0], now: () => new Date('2026-12-07T12:05:00Z') })).rejects.toThrow(/refusing to void: marker is 5 min old/);
    expect(client.created).toHaveLength(1);
  });
});

describe('budget gates (review B1, S1, S2)', () => {
  const run = async (s: ReturnType<typeof setup>, id: string) => (await fetchRun(s.f.db, id))!;
  it('two runs estimated at caps 60 + 60: the first submits, the second is refused at submit and a new estimate is refused too', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const a = await estimated(s, client, 'rt-s2-b1a', 60);
    const b = await estimated(s, client, 'rt-s2-b1b', 60);              // neither holds a batch yet: both estimates stand
    await submitRun(a.ctx, a.def, await run(s, 'rt-s2-b1a'), { budgetUsd: 60 });
    await expect(submitRun(b.ctx, b.def, await run(s, 'rt-s2-b1b'), { budgetUsd: 60 })).rejects.toThrow(/over the \$100\.00 study budget/);
    await expect(estimated(s, client, 'rt-s2-b1c', 60)).rejects.toThrow(/left of the \$100\.00 study budget/);
    expect(client.created).toHaveLength(1);
  });
  it('a partial collect with a retry pending still counts the cap of its run, not the few cents spent', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => (id.includes('_v1_') ? { type: 'succeeded', message: msg('{"narrated_reading":', 'max_tokens', { output_tokens: 16000 }) } : { type: 'succeeded', message: msg(goodAnswer) }));
    const e = await estimated(s, client, 'rt-s2-b2', 5);
    await submitRun(e.ctx, e.def, await run(s, 'rt-s2-b2'), { budgetUsd: 5 });
    const r = await collectRun(e.ctx, e.def, await run(s, 'rt-s2-b2'), { noWait: false });
    expect(r).toMatchObject({ status: 'collecting', retriesPending: 1 });
    const cur = await run(s, 'rt-s2-b2');
    expect(Number(cur.actual_cost_usd)).toBeLessThan(0.2);
    const { committedSpendUsd } = await import('../lib/estimate');
    expect(await committedSpendUsd(s.f.db, 'someone-else')).toBe(5);
  });
  it('a worst case above the cap is refused at submit even with room left in the study budget, and nothing is sent', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { def } = await estimated(s, client, 'rt-s2-b3', 5);
    (s.f.tables.rt_runs.find((r) => r.id === 'rt-s2-b3')!.estimate as Record<string, unknown>).total_worst_usd = 7;
    await expect(submitRun(s.ctxFor(client), def, await run(s, 'rt-s2-b3'), { budgetUsd: 5 })).rejects.toThrow(/worst case \$7\.00 .* above the cap \$5\.00/);
    expect(client.created).toHaveLength(0);
  });
  it('a retry is refused when other runs now commit so much that the cap no longer fits the study budget', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => (id.includes('_v1_') ? { type: 'succeeded', message: msg('{', 'max_tokens', { output_tokens: 16000 }) } : { type: 'succeeded', message: msg(goodAnswer) }));
    const cap = 5;
    const e = await estimated(s, client, 'rt-s2-b4', cap);
    await submitRun(e.ctx, e.def, await run(s, 'rt-s2-b4'), { budgetUsd: cap });
    await collectRun(e.ctx, e.def, await run(s, 'rt-s2-b4'), { noWait: false });
    s.f.tables.rt_runs.push({ id: 'other', stage: 'S3', status: 'submitted', estimated_cost_usd: 1, budget_usd: 99.8, actual_cost_usd: null, batch_ids: ['msgbatch_x'] });
    await expect(submitRun(e.ctx, e.def, await run(s, 'rt-s2-b4'), { budgetUsd: cap })).rejects.toThrow(/over the \$100\.00 study budget/);
    expect(client.created).toHaveLength(1);
    s.f.tables.rt_runs.find((r) => r.id === 'other')!.budget_usd = 10;
    await expect(submitRun(e.ctx, e.def, await run(s, 'rt-s2-b4'), { budgetUsd: cap })).resolves.toMatchObject({ retries: 1 });
  });
  it('N5, one submit at a time: refused while another run has a pending marker younger than 15 minutes; allowed once it is older (its cap still counts)', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const e = await estimated(s, client, 'rt-s2-n5', 5);
    const fresh = 'pending:2026-12-07T11:55:00.000Z:2:abcdef123456';     // now is 12:00, 5 minutes old
    s.f.tables.rt_runs.push({ id: 'busy', stage: 'S3', status: 'submitting', estimated_cost_usd: 1, budget_usd: 10, actual_cost_usd: null, batch_ids: [fresh] });
    await expect(submitRun(e.ctx, e.def, await run(s, 'rt-s2-n5'), { budgetUsd: 5 })).rejects.toThrow(/Refusing to submit: run busy has a submission in flight[\s\S]*One submit at a time/);
    expect(client.created).toHaveLength(0);
    expect(nonSelectOps(s.f).filter((o) => o.table !== 'rt_runs')).toEqual([]);           // nothing but the estimate row was written
    s.f.tables.rt_runs.find((r) => r.id === 'busy')!.batch_ids = ['pending:2026-12-07T11:30:00.000Z:2:abcdef123456'];     // 30 minutes old
    await expect(submitRun(e.ctx, e.def, await run(s, 'rt-s2-n5'), { budgetUsd: 5 })).resolves.toMatchObject({ requests: 2 });
  });
  it('max_tokens is sized per request from its expected output; expected output never exceeds it; a request expected above the cap is flagged', async () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 97}`).join(' ');
    const s = setup({ texts: { v1: TEXT, v2: words(20_000), v3: words(140_000) } });
    const client = new FakeAnthropic();
    const ctx = s.ctxFor(client);
    const def = s.defFor('rt-s2-b5', 1000);                                   // a small floor so the sizing shows
    const out = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: 50 });
    const a = LEGACY_S2_OUTPUT;
    const expected = (w: number) => Math.ceil(a.thinking + Math.ceil(w / a.wordsPerUnit) * a.perUnit);
    const byKey = Object.fromEntries(out.items.map((i) => [i.key, i]));
    expect(byKey.v1.maxTokens).toBe(1000 > expected(wordCount(TEXT)) * 2 ? 1000 : expected(wordCount(TEXT)) * 2);
    expect(byKey.v2.maxTokens).toBe(expected(20_000) * 2);
    expect(byKey.v3.maxTokens).toBe(64_000);                                  // 2 x expected is above the cap: capped
    expect(byKey.v3.outputTokens).toBeGreaterThan(64_000);                    // the raw expectation is above the cap...
    expect(out.est.overCap).toEqual(['v3']);                                  // ...so it is flagged
    for (const it of out.items) expect(Math.min(it.outputTokens, it.maxTokens)).toBeLessThanOrEqual(it.maxTokens);
    expect(out.est.outputTokens).toBe(out.items.reduce((n, it) => n + Math.min(it.outputTokens, it.maxTokens), 0));
    expect(out.est.firstAttemptWorstUsd).toBeGreaterThanOrEqual(out.est.expectedUsd);
    expect(out.est.totalWorstUsd).toBeGreaterThan(out.est.firstAttemptWorstUsd);
    expect(estimateLines(def, out).join('\n')).toMatch(/WARNING: 1 request\(s\) have an expected output above the per-request cap of 64,000 tokens.*v3/);
  });
});

describe('S2 request content and long-run reuse (PROTOCOL 13, 2026-12-07 decisions 3 and 4)', () => {
  it('every S2 request starts with the experiencer display name (or says it is not known); the name is neither stored nor logged', async () => {
    const s = setup();
    (s.f.tables.nde_vids.find((r) => r.videoId === 'v1') as Row).experiencerFullName = 'Vic Video';
    const client = new FakeAnthropic();
    const ctx = s.ctxFor(client);
    const e = await estimateRun(ctx, s.defFor('rt-s2-n1'), { client: client.asClient(), dryRun: false, budgetUsd: 5 });
    await recordEstimate(ctx, { def: s.defFor('rt-s2-n1'), scope: 'pilot', snapshotRunId: SNAP, params: { snapshot_run_id: SNAP }, outcome: e, budgetUsd: 5, script: 't', gitSha: null });
    const users = client.counted.map((p) => String(p.messages[0].content));
    expect(users.filter((u) => u.startsWith('Experiencer name (from the public video listing): Vic Video\n\nTranscript:\n\n'))).toHaveLength(1);
    expect(users.filter((u) => u.startsWith('Experiencer name (from the public video listing): not known\n\nTranscript:\n\n'))).toHaveLength(1);
    expect(JSON.stringify(s.f.tables.rt_runs)).not.toContain('Vic Video');
    expect(s.logs.join('\n')).not.toContain('Vic Video');
  });
  it('a long-run S2 plan requests only the extra tellings; the reused ones are not built, estimated or sent', async () => {
    const s = setup({ texts: { v1: TEXT, v2: TEXT, v3: TEXT } });
    const plan = { people: [{ person_code: 'P0001', group: '6+' as const, videos: ['v1', 'v2', 'v3'] }], reuse: { s2_run_id: 'rt-s2-full-20261207', videos: ['v1', 'v2'] } };
    const def = makeS2Stage({ db: s.f.db, runId: 'rt-s2-long-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: STAGE_SETTINGS.S2.maxTokens, prompt: loadStagePrompt('segment'), snapshotRunId: SNAP, snapshotRows: s.snap, plan, outputModel: LEGACY_S2_OUTPUT });
    expect(def.keys).toEqual(['v3']);
    const client = new FakeAnthropic();
    const out = await estimateRun(s.ctxFor(client), def, { client: client.asClient(), dryRun: false, budgetUsd: 5 });
    expect(out.est.requests).toBe(1);
    expect(client.counted).toHaveLength(1);
  });
});

describe('repair record of a long run id', () => {
  it('a run id too long for a "-repair" record has no repair record (no throw)', async () => {
    const f = fakeDb({ rt_runs: [] });
    await expect(fetchRepairRecord(f.db, 'rt-s4v3-pilot-1210-contra1')).resolves.toBeNull();
    await expect(fetchRepairRecord(f.db, 'rt-s4v3-pilot-1210-contra3')).resolves.toBeNull();   // build note 26: 26 characters, "-repair" would make 33
    await expect(fetchRepairRecord(f.db, 'rt-s4v3-pilot-1210-code2')).resolves.toBeNull();     // 31 with "-repair": looked up, none recorded
  });
});
