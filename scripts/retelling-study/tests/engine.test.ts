/**
 * The whole paid-stage machinery (estimate -> submit -> resume) for S2 against an in-memory database whose inserts are
 * checked by a mirror of the migration's constraints, and a fake Anthropic client. No network, no real API, no real database.
 */
import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { OUTPUT_ASSUMPTION, STAGE_SETTINGS } from '../lib/config';
import {
  collectRun, estimateLines, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx, type RunRow,
} from '../lib/engine';
import { BudgetRefusal } from '../lib/estimate';
import { sha256Hex, wordCount } from '../lib/hash';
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
  const defFor = (runId: string, maxTokens = STAGE_SETTINGS.S2.maxTokens) => makeS2Stage({
    db: f.db, runId, model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens, prompt: loadStagePrompt('segment'), snapshotRunId: SNAP, snapshotRows: snap,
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
    const out = Math.ceil(OUTPUT_ASSUMPTION.S2.thinking + Math.ceil(words / OUTPUT_ASSUMPTION.S2.wordsPerUnit) * OUTPUT_ASSUMPTION.S2.perUnit);
    expect(outcome.est).toMatchObject({ requests: 2, inputTokens: 10_000, outputTokens: 2 * out });
    expect(outcome.est.expectedUsd).toBeCloseTo(2 * requestCostUsd(priceFor(MODEL), { inputTokens: 5000, outputTokens: out }), 12);
    expect(outcome.est.firstAttemptWorstUsd).toBeCloseTo(2 * requestCostUsd(priceFor(MODEL), { inputTokens: 5000, outputTokens: STAGE_SETTINGS.S2.maxTokens }), 12);
    const run = await fetchRun(s.f.db, 'rt-s2-t1');
    expect(run).toMatchObject({ stage: 'S2', status: 'estimated', model: MODEL, scope: 'pilot' });
    expect(Number(run!.budget_usd)).toBe(5);
    expect(nonSelectOps(s.f).map((o) => o.table)).toEqual(['rt_runs']);
    expect(estimateLines(s.defFor('rt-s2-t1'), outcome).join('\n')).toMatch(/expected cost \$[\d.]+ .*first-attempt worst case/);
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
    await expect(submitRun(s.ctxFor(client), def, run, { budgetUsd: 5, acceptWorstCase: true, confirmRetries: false })).rejects.toBeInstanceOf(SnapshotHashMismatchError);
    expect(client.created).toHaveLength(0);
    expect(client.counted.length).toBe(before);       // the page failing verification was never counted either
    expect(nonSelectOps(s.f)).toHaveLength(opsBefore);
  });
});

describe('submit guards', () => {
  const sub = (s: ReturnType<typeof setup>, client: FakeAnthropic, def: ReturnType<typeof s.defFor>, run: RunRow, o: Partial<Parameters<typeof submitRun>[3]> = {}) =>
    submitRun(s.ctxFor(client), def, run, { budgetUsd: 5, acceptWorstCase: true, confirmRetries: false, ...o });
  it('needs an explicit cap equal to the recorded one, a recorded estimate, and --accept-worst-case when the worst case exceeds the cap', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { def } = await estimated(s, client, 'rt-s2-g1', 0.1);              // expected ~ cents, worst case ~ $0.17
    const run = (await fetchRun(s.f.db, 'rt-s2-g1'))!;
    await expect(sub(s, client, def, run, { budgetUsd: undefined })).rejects.toThrow(/needs --budget-usd/);
    await expect(sub(s, client, def, run, { budgetUsd: 50 })).rejects.toThrow(/differs from the cap recorded/);
    await expect(sub(s, client, def, run, { budgetUsd: 0.1, acceptWorstCase: false })).rejects.toThrow(/worst case .* above the cap/);
    expect(client.created).toHaveLength(0);
    expect(s.f.tables.rt_prompts).toHaveLength(0);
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
    const changed = s.defFor('rt-s2-g3', STAGE_SETTINGS.S2.maxTokens - 1000);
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
    const r = await submitRun(e.ctx, e.def, run, { budgetUsd: cap, acceptWorstCase: true, confirmRetries: false });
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
    await expect(submitRun(ctx, def, run, { budgetUsd: 5, acceptWorstCase: true, confirmRetries: false })).rejects.toThrow(/status "completed"/);
    expect(client.created).toHaveLength(1);
  });
  it('a second submit while the first batch is uncollected is refused (no double spend)', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { ctx, def } = await submitted(s, client, 'rt-s2-r4');
    const run = (await fetchRun(s.f.db, 'rt-s2-r4'))!;
    await expect(submitRun(ctx, def, run, { budgetUsd: 5, acceptWorstCase: true, confirmRetries: false })).rejects.toThrow(/not been fully collected/);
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
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q1'))!, { budgetUsd: cap, acceptWorstCase: true, confirmRetries: false });
    const r1 = await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q1'))!, { noWait: false });
    expect(r1).toMatchObject({ status: 'collecting', unresolved: 1, retriesPending: 1 });
    const r2 = await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q1'))!, { budgetUsd: cap, acceptWorstCase: true, confirmRetries: false });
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
  it('retries beyond the cap are refused unless --confirm-retries', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => (id.includes('_v1_') ? { type: 'succeeded', message: msg('{', 'max_tokens', { output_tokens: 16000 }) } : { type: 'succeeded', message: msg(goodAnswer) }));
    const cap = 0.1;       // the first batch fits (expected ~ cents); a retry at doubled max_tokens does not
    const e = await estimated(s, client, 'rt-s2-q2', cap);
    await submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q2'))!, { budgetUsd: cap, acceptWorstCase: true, confirmRetries: false });
    await collectRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-q2'))!, { noWait: false });
    const run = (await fetchRun(s.f.db, 'rt-s2-q2'))!;
    await expect(submitRun(e.ctx, e.def, run, { budgetUsd: cap, acceptWorstCase: true, confirmRetries: false })).rejects.toThrow(BudgetRefusal);
    expect(client.created).toHaveLength(1);
    const ok = await submitRun(e.ctx, e.def, run, { budgetUsd: cap, acceptWorstCase: true, confirmRetries: true });
    expect(ok.retries).toBe(1);
  });
});

describe('lost submission response', () => {
  it('a pending marker blocks resubmission; --void-pending refuses a marker younger than 30 minutes', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const e = await estimated(s, client, 'rt-s2-p1', 5);
    const real = client.messages.batches.create;
    client.messages.batches.create = async (a: Parameters<typeof real>[0]) => { await real(a); throw new Error('connection reset'); };
    await expect(submitRun(e.ctx, e.def, (await fetchRun(s.f.db, 'rt-s2-p1'))!, { budgetUsd: 5, acceptWorstCase: true, confirmRetries: false })).rejects.toThrow(/response was lost/);
    const run = (await fetchRun(s.f.db, 'rt-s2-p1'))!;
    expect(run.status).toBe('submitting');
    expect(run.batch_ids).toHaveLength(1);
    expect(run.batch_ids[0]).toMatch(/^pending:/);
    client.messages.batches.create = real;
    await expect(submitRun(e.ctx, e.def, run, { budgetUsd: 5, acceptWorstCase: true, confirmRetries: false })).rejects.toThrow(/no batch found for pending marker [\s\S]*Do NOT resubmit/);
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
    await submitRun(a.ctx, a.def, await run(s, 'rt-s2-b1a'), { budgetUsd: 60, acceptWorstCase: false, confirmRetries: false });
    await expect(submitRun(b.ctx, b.def, await run(s, 'rt-s2-b1b'), { budgetUsd: 60, acceptWorstCase: false, confirmRetries: false })).rejects.toThrow(/over the \$100\.00 study budget/);
    await expect(estimated(s, client, 'rt-s2-b1c', 60)).rejects.toThrow(/left of the \$100\.00 study budget/);
    expect(client.created).toHaveLength(1);
  });
  it('a partial collect with a retry pending still counts the cap of its run, not the few cents spent', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => (id.includes('_v1_') ? { type: 'succeeded', message: msg('{"narrated_reading":', 'max_tokens', { output_tokens: 16000 }) } : { type: 'succeeded', message: msg(goodAnswer) }));
    const e = await estimated(s, client, 'rt-s2-b2', 5);
    await submitRun(e.ctx, e.def, await run(s, 'rt-s2-b2'), { budgetUsd: 5, acceptWorstCase: true, confirmRetries: false });
    const r = await collectRun(e.ctx, e.def, await run(s, 'rt-s2-b2'), { noWait: false });
    expect(r).toMatchObject({ status: 'collecting', retriesPending: 1 });
    const cur = await run(s, 'rt-s2-b2');
    expect(Number(cur.actual_cost_usd)).toBeLessThan(0.2);
    const { committedSpendUsd } = await import('../lib/estimate');
    expect(await committedSpendUsd(s.f.db, 'someone-else')).toBe(5);
  });
  it('--accept-worst-case lifts the cap only: refused when the worst case plus other runs exceeds the study budget', async () => {
    const s = setup();
    const client = new FakeAnthropic();
    const { def } = await estimated(s, client, 'rt-s2-b3', 0.1);           // worst case ~ $0.17 above the cap of $0.10
    s.f.tables.rt_runs.push({ id: 'other', stage: 'S3', status: 'collecting', estimated_cost_usd: 1, budget_usd: 99.85, actual_cost_usd: 1, batch_ids: ['msgbatch_x'] });
    const cur = await run(s, 'rt-s2-b3');
    await expect(submitRun(s.ctxFor(client), def, cur, { budgetUsd: 0.1, acceptWorstCase: true, confirmRetries: false })).rejects.toThrow(/even with --accept-worst-case/);
    expect(client.created).toHaveLength(0);
    // with room left the same flag works
    s.f.tables.rt_runs.find((r) => r.id === 'other')!.budget_usd = 50;
    await expect(submitRun(s.ctxFor(client), def, cur, { budgetUsd: 0.1, acceptWorstCase: true, confirmRetries: false })).resolves.toMatchObject({ requests: 2 });
  });
  it('--confirm-retries lifts the cap only: a retry that would take the study over $100 is refused even with the flag', async () => {
    const s = setup();
    const client = new FakeAnthropic((id) => (id.includes('_v1_') ? { type: 'succeeded', message: msg('{', 'max_tokens', { output_tokens: 16000 }) } : { type: 'succeeded', message: msg(goodAnswer) }));
    const cap = 0.1;
    const e = await estimated(s, client, 'rt-s2-b4', cap);
    await submitRun(e.ctx, e.def, await run(s, 'rt-s2-b4'), { budgetUsd: cap, acceptWorstCase: true, confirmRetries: false });
    await collectRun(e.ctx, e.def, await run(s, 'rt-s2-b4'), { noWait: false });
    s.f.tables.rt_runs.push({ id: 'other', stage: 'S3', status: 'submitted', estimated_cost_usd: 1, budget_usd: 99.8, actual_cost_usd: null, batch_ids: ['msgbatch_x'] });
    await expect(submitRun(e.ctx, e.def, await run(s, 'rt-s2-b4'), { budgetUsd: cap, acceptWorstCase: true, confirmRetries: true })).rejects.toThrow(/whole-study budget \(no flag overrides this\)/);
    expect(client.created).toHaveLength(1);
    s.f.tables.rt_runs.find((r) => r.id === 'other')!.budget_usd = 10;
    await expect(submitRun(e.ctx, e.def, await run(s, 'rt-s2-b4'), { budgetUsd: cap, acceptWorstCase: true, confirmRetries: true })).resolves.toMatchObject({ retries: 1 });
  });
  it('max_tokens is sized per request from its expected output; expected output never exceeds it; a request expected above the cap is flagged', async () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 97}`).join(' ');
    const s = setup({ texts: { v1: TEXT, v2: words(20_000), v3: words(140_000) } });
    const client = new FakeAnthropic();
    const ctx = s.ctxFor(client);
    const def = s.defFor('rt-s2-b5', 1000);                                   // a small floor so the sizing shows
    const out = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: 50 });
    const a = OUTPUT_ASSUMPTION.S2;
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
    const def = makeS2Stage({ db: s.f.db, runId: 'rt-s2-long-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: STAGE_SETTINGS.S2.maxTokens, prompt: loadStagePrompt('segment'), snapshotRunId: SNAP, snapshotRows: s.snap, plan });
    expect(def.keys).toEqual(['v3']);
    const client = new FakeAnthropic();
    const out = await estimateRun(s.ctxFor(client), def, { client: client.asClient(), dryRun: false, budgetUsd: 5 });
    expect(out.est.requests).toBe(1);
    expect(client.counted).toHaveLength(1);
  });
});
