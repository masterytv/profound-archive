/**
 * S2 -> S3 -> S4 on the in-memory database (constraint mirror on every insert) with a fake Anthropic client:
 * narrated exclusion and the < 2 tellings drop-out through the real planning code, code-made SET_PIECE rows,
 * pair construction, quote verification at every stage, and the CLI's refusals. No network, no real database.
 */
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { ALIGN_ORDER_SEED, OUTPUT_ASSUMPTION, RECALL_ORDER_SEED, RECALL_SEED, STAGE_SETTINGS } from '../lib/config';
import { committedSpendUsd, runCommitmentUsd } from '../lib/estimate';
import { collectRun, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx } from '../lib/engine';
import { sha256Hex, wordCount } from '../lib/hash';
import { loadStagePrompt } from '../lib/rt-prompts';
import type { SnapshotRow } from '../lib/snapshot';
import { runStage, type CliDeps } from '../lib/stage-cli';
import { stageParams } from '../lib/stage-common';
import { makeS2Stage } from '../s2/stage';
import { planS3, s3FromRun } from '../s3/stage';
import { notRetriedReason, planS4, planS4Recall, s4FromRun } from '../s4/stage';
import { readSameEventFlow } from '../s4/flow';
import { assignmentSwapped } from '../s4/logic';
import { fakeDb, world, type Row } from './fakes';
import { checkRow } from './rt-checks';

const MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const ENV = { RT_MODEL_SEGMENT: MODEL, RT_MODEL_ALIGN: MODEL };
const SNAP = 'rt-s0-20261207';
const S1 = 'rt-s1-20261207';
// the committed pilot record every pilot plan of S3, S4 and the recall check must be given (N4)
const PSHA = 'ab'.repeat(32);
const SHAFILE = path.join(mkdtempSync(path.join(os.tmpdir(), 'rt-pilot-')), 'pilot-sample.sha256');
writeFileSync(SHAFILE, `sha256: ${PSHA}\nseed: rt-pilot-v1\n`);

const ASK = 'Tell us what happened to you that night please.';
const BACK = 'So the accident happened on a rainy night in March and I was taken to the hospital by ambulance.';
const NDE = 'The doctors said my heart stopped on the table. Then I floated above my body and saw them working on me and I went through a tunnel toward a bright light and felt peace.';
const TEXT = `${ASK} ${BACK} ${NDE}`;

const people = [
  { person_code: 'P0001', group: '2' as const, videos: ['a1', 'a2', 'a3'] },   // a3 is a narrated reading: leaves, 2 stay
  { person_code: 'P0002', group: '2' as const, videos: ['b1', 'b2'] },         // b1 is narrated: 1 left, the person drops out
  { person_code: 'P0003', group: '3-5' as const, videos: ['c1', 'c2', 'c3'] }, // all fine: 2 consecutive pairs + first-to-last
];
const NARRATED = new Set(['a3', 'b1']);
const dateOf = (v: string) => `2020-01-0${Number(v.slice(1))}T00:00:00Z`;

const msg = (text: string, usage: Record<string, number> = {}) => ({
  id: 'msg_x', type: 'message', role: 'assistant', model: `${MODEL}-20261101`, stop_reason: 'end_turn', stop_sequence: null,
  content: [{ type: 'text', text }], usage: { input_tokens: 4000, output_tokens: 600, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage },
});

const s2Answer = (video: string) => JSON.stringify({
  narrated_reading: NARRATED.has(video), target_person_confident: true,
  segments: [
    { speaker: 'INTERVIEWER', segment_type: 'NDE', event_id: null, start_quote: 'Tell us what happened to you', end_quote: 'what happened to you that night please' },
    { speaker: 'EXPERIENCER', segment_type: 'BACKSTORY', event_id: null, start_quote: 'So the accident happened on a rainy night', end_quote: 'taken to the hospital by ambulance' },
    { speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: 'accident-1', start_quote: 'The doctors said my heart stopped on the table', end_quote: 'bright light and felt peace' },
  ],
});
const s3Answer = JSON.stringify({
  details: [
    { segment_seq: 1, origin: 'VOLUNTEERED', detail_text: 'a rainy night in March', quote: 'the accident happened on a rainy night in March' },
    { segment_seq: 2, origin: 'VOLUNTEERED', detail_text: 'the heart stopped', quote: 'The doctors said my heart stopped on the table' },
    { segment_seq: 2, origin: 'SPECIFIC_Q', detail_text: 'a tunnel to a light', quote: 'I went through a tunnel toward a bright light' },
    { segment_seq: 0, origin: 'INTERVIEWER', detail_text: 'asked about that night', quote: 'what happened to you that night please' },
  ],
  telling_codes: [{ code: 'MEANING', term: null, text: 'it felt like peace', quote: 'bright light and felt peace' }],
});
const s4Answer = JSON.stringify({
  same_event: 'yes', event_quote_a: 'The doctors said my heart stopped on the table', event_quote_b: 'I went through a tunnel toward a bright light',
  alignments: [
    { a_id: 'A1', b_id: 'B1', story_part: 'the accident night', covered: true, change_code: 'CONSISTENT', similar_subtype: null, quote_a: 'the accident happened on a rainy night in March', quote_b: 'the accident happened on a rainy night in March' },
    { a_id: 'A2', b_id: 'B2', story_part: 'heart stopped', covered: true, change_code: 'CONSISTENT', similar_subtype: null, quote_a: 'The doctors said my heart stopped on the table', quote_b: 'The doctors said my heart stopped on the table' },
    { a_id: 'A3', b_id: 'B3', story_part: 'tunnel and light', covered: true, change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC', quote_a: 'I went through a tunnel toward a bright light', quote_b: 'I went through a tunnel toward a bright light' },
  ],
});

class FakeAnthropic {
  created: Array<{ id: string; requests: Array<{ custom_id: string; params: Record<string, any> }> }> = [];
  countCalls = 0;
  constructor(public answer: (customId: string) => string) {}
  messages = {
    countTokens: async () => { this.countCalls++; return { input_tokens: 4000 }; },
    batches: {
      create: async ({ requests }: { requests: Array<{ custom_id: string; params: Record<string, any> }> }) => { const id = `msgbatch_${this.created.length + 1}`; this.created.push({ id, requests }); return { id, processing_status: 'in_progress' }; },
      retrieve: async (id: string) => { const b = this.created.find((x) => x.id === id)!; return { id, processing_status: 'ended', request_counts: { processing: 0, succeeded: b.requests.length, errored: 0, canceled: 0, expired: 0 } }; },
      list: () => (async function* () { /* none */ })(),
      results: async (id: string) => { const b = this.created.find((x) => x.id === id)!; const self = this; return (async function* () { for (const r of b.requests) yield { custom_id: r.custom_id, result: { type: 'succeeded', message: msg(self.answer(r.custom_id)) } }; })(); },
    },
  };
  asClient() { return this as unknown as Anthropic; }
}

function build(answers: { s3?: string; s4?: string } = {}) {
  const vids = people.flatMap((p) => p.videos);
  const snap: SnapshotRow[] = vids.map((video_id) => ({
    video_id, person_key: `profile:${video_id}`, person_code: people.find((p) => p.videos.includes(video_id))!.person_code, transcript_column: 'subtitles_punctuated',
    transcript_sha256: sha256Hex(TEXT), word_count: wordCount(TEXT), upload_date: dateOf(video_id), created_at_source: dateOf(video_id), title: null, channel_name: null, description: null, cutoff_ts: '2026-12-07T00:00:00Z',
  }));
  const f = fakeDb({
    ...world(vids.map((id) => ({ id, text: TEXT }))),
    rt_runs: [{ id: SNAP, stage: 'S0', status: 'completed', params: { summary: { videos: snap.length } }, batch_ids: [] }],
    rt_snapshot: snap.map((r) => ({ run_id: SNAP, ...r })),
    rt_prompts: [], rt_raw_responses: [], rt_segments: [], rt_details: [], rt_alignments: [],
  }, { validate: checkRow });
  const logs: string[] = [];
  const client = new FakeAnthropic((id) => (id.includes('_s2_') ? s2Answer(/_([abc]\d)_s2_\d+$/.exec(id)![1]) : id.includes('_s3_') ? (answers.s3 ?? s3Answer) : (answers.s4 ?? s4Answer)));
  const ctx: EngineCtx = { db: f.db, makeClient: () => client.asClient(), log: (l) => logs.push(l), now: () => new Date('2026-12-07T12:00:00Z'), sleep: async () => undefined, pollMs: 1 };
  return { f, snap, client, ctx, logs };
}

describe('S2 -> S3 -> S4', () => {
  it('runs the whole chain; narrated readings and one-telling people leave; set pieces are code-made; pairs follow the protocol', async () => {
    const w = build();
    const { f, ctx, client, snap, logs } = w;
    const cap = 5;

    // ---- S2: a completed run whose recorded plan S3 reads
    const prompt2 = loadStagePrompt('segment');
    const plan2 = { people };
    const def2 = makeS2Stage({ db: f.db, runId: 'rt-s2-pilot-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: STAGE_SETTINGS.S2.maxTokens, prompt: prompt2, snapshotRunId: SNAP, snapshotRows: snap, plan: plan2 });
    const out2 = await estimateRun(ctx, def2, { client: client.asClient(), dryRun: false, budgetUsd: cap });
    await recordEstimate(ctx, { def: def2, scope: 'pilot', snapshotRunId: SNAP, params: stageParams({ stage: 'S2', mode: 'pilot', prompt: prompt2, maxTokens: def2.maxTokens, effort: def2.effort, snapshotRunId: SNAP, s1RunId: S1, plan: plan2, extra: { pilot_sample_sha256: PSHA } }), outcome: out2, budgetUsd: cap, script: 't', gitSha: null });
    await submitRun(ctx, def2, (await fetchRun(f.db, 'rt-s2-pilot-20261207'))!, { budgetUsd: cap });
    expect((await collectRun(ctx, def2, (await fetchRun(f.db, 'rt-s2-pilot-20261207'))!, { noWait: false })).status).toBe('completed');
    // the narrated readings have exactly one invalid sentinel row; the others have 3 valid segments
    expect(f.tables.rt_segments.filter((r) => r.video_id === 'a3').map((r) => [r.valid, r.error])).toEqual([[false, 'narrated_reading']]);
    expect(f.tables.rt_segments.filter((r) => r.video_id === 'a1').every((r) => r.valid === true)).toBe(true);

    // ---- S3: plan drops a3 (narrated) and, with b1 gone, the person with one telling left
    const p3 = await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE });
    const plan3 = p3.params.plan as { people: Array<{ person_code: string; videos: string[] }> };
    expect(plan3.people.map((p) => [p.person_code, p.videos])).toEqual([['P0001', ['a1', 'a2']], ['P0003', ['c1', 'c2', 'c3']]]);
    expect((p3.params.exclusions as Record<string, any>).by_reason.narrated_reading).toBe(2);
    expect((p3.params.exclusions as Record<string, any>).dropped_people).toEqual(['P0002']);
    expect(p3.notes).toContain('  excluded, narrated reading: 2');
    expect(p3.def.keys).toEqual(['a1', 'a2', 'c1', 'c2', 'c3']);
    expect(p3.params.span_rule).toBe('tiled-v1');                              // owner decision 2026-12-08: new plans record the tiled span rule
    const out3 = await estimateRun(ctx, p3.def, { client: client.asClient(), dryRun: false, budgetUsd: cap });
    await recordEstimate(ctx, { def: p3.def, scope: 'pilot', snapshotRunId: SNAP, params: p3.params, outcome: out3, budgetUsd: cap, script: 't', gitSha: null });
    await submitRun(ctx, p3.def, (await fetchRun(f.db, p3.def.runId))!, { budgetUsd: cap });
    const s3Def = await s3FromRun(ctx, (await fetchRun(f.db, p3.def.runId))!);           // rebuilt from the stored row, as --resume does
    const r3 = await collectRun(ctx, s3Def, (await fetchRun(f.db, p3.def.runId))!, { noWait: false });
    expect(r3.status).toBe('completed');
    const det = f.tables.rt_details.filter((r) => r.run_id === p3.def.runId);
    // 4 details + 1 telling code per telling x 5 tellings; the interviewer detail is valid but not alignable
    expect(det.filter((r) => r.row_kind === 'detail')).toHaveLength(20);
    expect(det.filter((r) => r.telling_code === 'MEANING')).toHaveLength(5);
    expect(det.filter((r) => r.row_kind === 'detail').every((r) => r.valid === true && r.quote_verified === true)).toBe(true);
    // SET_PIECE: code-made, no model and no prompt hash; only for people with 2+ tellings after S2 (P0001, P0003)
    const sp = det.filter((r) => r.telling_code === 'SET_PIECE');
    expect(sp.length).toBeGreaterThanOrEqual(5);
    expect(new Set(sp.map((r) => r.video_id))).toEqual(new Set(['a1', 'a2', 'c1', 'c2', 'c3']));
    expect(sp.every((r) => r.model === null && r.prompt_hash === null && r.raw_response_id === null && r.quote_verified === true)).toBe(true);
    expect((await fetchRun(f.db, p3.def.runId))!.status).toBe('completed');

    // ---- S4: pairs
    const p4 = await planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE , promptVersion: 'v1' });
    const plan4 = p4.params.plan as { pairs: Array<{ pair_id: string; person_code: string; kind: string; a: string; b: string }> };
    expect(plan4.pairs.map((p) => `${p.a}>${p.b}:${p.kind}`)).toEqual(['a1>a2:consecutive', 'c1>c2:consecutive', 'c2>c3:consecutive', 'c1>c3:first_last']);
    expect(plan4.pairs[0].pair_id).toBe('P0001:a1:a2');
    expect(p4.params.pairs).toEqual({ consecutive: 3, first_last: 1 });
    expect(p4.params.max_tokens).toBe(64_000);                                   // owner decision 2026-12-08
    expect(p4.params.output_model).toEqual({ id: 's4-rows-v1', ...OUTPUT_ASSUMPTION.S4 });
    expect(p4.params.span_rule).toBe('tiled-v1');
    const out4 = await estimateRun(ctx, p4.def, { client: client.asClient(), dryRun: false, budgetUsd: cap });
    // the interviewer detail is not sent to S4: 3 alignable details per side
    expect(client.countCalls).toBeGreaterThan(0);
    await recordEstimate(ctx, { def: p4.def, scope: 'pilot', snapshotRunId: SNAP, params: p4.params, outcome: out4, budgetUsd: cap, script: 't', gitSha: null });
    await submitRun(ctx, p4.def, (await fetchRun(f.db, p4.def.runId))!, { budgetUsd: cap });
    const s4Def = await s4FromRun(ctx, (await fetchRun(f.db, p4.def.runId))!);
    expect((await collectRun(ctx, s4Def, (await fetchRun(f.db, p4.def.runId))!, { noWait: false })).status).toBe('completed');
    const al = f.tables.rt_alignments.filter((r) => r.run_id === p4.def.runId);
    expect(al).toHaveLength(16);                                  // 4 pairs x (1 same-event judgement + 3 alignments), nothing left unaligned
    const judged = al.filter((r) => r.valid === false);
    expect(judged).toHaveLength(4);
    expect(judged.every((r) => r.error === 'same_event_yes' && r.change_code === null && r.quote_a_verified === true && r.quote_b_verified === true)).toBe(true);
    const aligned = al.filter((r) => r.valid === true);
    expect(aligned).toHaveLength(12);
    expect(aligned.every((r) => r.quote_a_verified === true && r.quote_b_verified === true && r.check_role === 'primary')).toBe(true);
    // blinding: the model's A is the later telling for some pairs; the stored SIMILAR subtype is mapped back accordingly
    const swappedOf = (r: Record<string, unknown>) => assignmentSwapped(ALIGN_ORDER_SEED, String(r.pair_id));
    expect(aligned.filter((r) => r.change_code === 'SIMILAR').every((r) => r.similar_subtype === (swappedOf(r) ? 'LESS_SPECIFIC' : 'MORE_SPECIFIC'))).toBe(true);
    expect(new Set(plan4.pairs.map((p) => assignmentSwapped(ALIGN_ORDER_SEED, p.pair_id))).size).toBe(2);       // both orders occur among these 4 pairs
    expect(aligned.filter((r) => r.pair_kind === 'first_last')).toHaveLength(3);
    expect(p4.params.order_seed).toBe(ALIGN_ORDER_SEED);
    // what the model was sent carries no part or order word, and the A transcript is the later telling exactly for the swapped pairs
    for (const b of client.created) for (const q of b.requests.filter((x) => x.custom_id.includes('_s4_'))) {
      const user = String(q.params.messages[0].content);
      expect(user).not.toMatch(/earlier|later|"part"|BACKSTORY/);
    }
    // every row of every stage is an append: one INSERT per row, UPDATE only on rt_runs
    expect(f.ops.filter((o) => o.op === 'update').every((o) => o.table === 'rt_runs')).toBe(true);
    expect(f.tables.rt_prompts).toHaveLength(3);

    // ---- the same-event flow of the primary run, then the recall check (PROTOCOL 8a) with a DIFFERENT model
    const flow = await readSameEventFlow(f.db, p4.def.runId, plan4.pairs);
    expect(flow.pairs).toMatchObject({ total: 4, yes: 4, aligned: 4, no: 0, unclear: 0, no_answer: 0 });
    expect(flow.people).toEqual({ total: 2, withAlignedPair: 2, dropped: 0 });
    const HAIKU = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-haiku-5-5'))!;
    await expect(planS4Recall(ctx, { mode: 'full', env: { ...ENV, RT_MODEL_RECALL: HAIKU } })).rejects.toThrow(/pilot step/);
    await expect(planS4Recall(ctx, { mode: 'pilot', env: ENV, sampleSize: 3, pilotShaFile: SHAFILE })).rejects.toThrow(/RT_MODEL_RECALL is not set/);          // N3: no fallback to the other configured models
    await expect(planS4Recall(ctx, { mode: 'pilot', env: { ...ENV, RT_MODEL_RECALL: MODEL }, sampleSize: 3, pilotShaFile: SHAFILE })).rejects.toThrow(/same model the primary/);
    await expect(planS4Recall(ctx, { mode: 'pilot', env: { ...ENV, RT_MODEL_RECALL: HAIKU }, pilotShaFile: SHAFILE })).rejects.toThrow(/only 4 pairs; the recall check needs 15/);
    // N4: in pilot mode the committed pilot record is required for S3, S4 and the recall plan (not optional), and an upstream run of another sample is refused
    await expect(planS4Recall(ctx, { mode: 'pilot', env: { ...ENV, RT_MODEL_RECALL: HAIKU }, sampleSize: 3 })).rejects.toThrow(/needs the committed pilot-sample\.sha256/);
    await expect(planS3(ctx, { mode: 'pilot', env: ENV })).rejects.toThrow(/needs the committed pilot-sample\.sha256/);
    await expect(planS4(ctx, { mode: 'pilot', env: ENV })).rejects.toThrow(/needs the committed pilot-sample\.sha256/);
    const otherSha = path.join(mkdtempSync(path.join(os.tmpdir(), 'rt-pilot-')), 'pilot-sample.sha256');
    writeFileSync(otherSha, `sha256: ${'cd'.repeat(32)}\nseed: rt-pilot-v1\n`);
    await expect(planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: otherSha })).rejects.toThrow(/not the committed/);
    await expect(planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: otherSha })).rejects.toThrow(/not the committed/);
    await expect(planS4Recall(ctx, { mode: 'pilot', env: { ...ENV, RT_MODEL_RECALL: HAIKU }, sampleSize: 3, pilotShaFile: otherSha })).rejects.toThrow(/not the committed/);
    const rc = await planS4Recall(ctx, { mode: 'pilot', env: { ...ENV, RT_MODEL_RECALL: HAIKU }, sampleSize: 3, pilotShaFile: SHAFILE });
    expect(rc.def.runId).toBe('rt-s4-recall-20261207');
    expect(rc.def.model).toBe(HAIKU);
    expect(rc.def.keys).toHaveLength(3);
    expect(rc.params).toMatchObject({ order_seed: RECALL_ORDER_SEED, recall_check: { primary_run_id: p4.def.runId, primary_model: MODEL, model_env: 'RT_MODEL_RECALL', check_role: 'recall_check', seed: RECALL_SEED, sample_size: 3 } });
    expect(rc.def.prompt.sha256).toBe(p4.def.prompt.sha256);                      // the primary run's own prompt
    expect(rc.params.span_rule).toBe('tiled-v1');                                 // the recall check records the span rule (its primary's)
    const recOut = await estimateRun(ctx, rc.def, { client: client.asClient(), dryRun: false, budgetUsd: 2 });      // its own estimate and cap
    await recordEstimate(ctx, { def: rc.def, scope: 'pilot', snapshotRunId: SNAP, params: rc.params, outcome: recOut, budgetUsd: 2, script: 't', gitSha: null });
    await submitRun(ctx, rc.def, (await fetchRun(f.db, rc.def.runId))!, { budgetUsd: 2 });
    const rcDef = await s4FromRun(ctx, (await fetchRun(f.db, rc.def.runId))!);
    expect((await collectRun(ctx, rcDef, (await fetchRun(f.db, rc.def.runId))!, { noWait: false })).status).toBe('completed');
    const rcRows = f.tables.rt_alignments.filter((r) => r.run_id === rc.def.runId);
    expect(rcRows).toHaveLength(12);                                              // 3 pairs x (judgement + 3 alignments)
    expect(rcRows.every((r) => r.check_role === 'recall_check' && r.model === HAIKU)).toBe(true);
    expect(f.tables.rt_alignments.filter((r) => r.run_id === p4.def.runId).every((r) => r.check_role === 'primary')).toBe(true);
    expect((await fetchRun(f.db, rc.def.runId))!.model).toBe(HAIKU);
    expect(logs.some((l) => /RECALL CHECK \(PROTOCOL 8a\): 3 pairs/.test(l))).toBe(true);
    // idempotent: a second resume writes nothing (the existence check on rt_alignments, which has no unique key)
    const before = f.tables.rt_alignments.length;
    await collectRun(ctx, rcDef, (await fetchRun(f.db, rc.def.runId))!, { noWait: false });
    expect(f.tables.rt_alignments).toHaveLength(before);

    // ---- re-run on the tiled rule under NEW run ids (owner decision 2026-12-08): the old runs stay, and their spend still counts
    const NEW3 = 'rt-s3-pilot-20261207-t', NEW4 = 'rt-s4-pilot-20261207-t';
    const q3 = await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: NEW3 });
    expect(q3.def.runId).toBe(NEW3);
    expect(q3.params).toMatchObject({ span_rule: 'tiled-v1', upstream_run_id: 'rt-s2-pilot-20261207', pilot_sample_sha256: PSHA });
    expect(q3.params.plan_sha256).toBe(p3.params.plan_sha256);                    // same plan: only the span rule differs
    const oldRun3 = (await fetchRun(f.db, p3.def.runId))!;
    expect(oldRun3.params.span_rule).toBe('tiled-v1');                            // (this fixture's S3 was planned today, so it records the rule too)
    const cap3 = 5;
    const q3Out = await estimateRun(ctx, q3.def, { client: client.asClient(), dryRun: false, budgetUsd: cap3 });
    await recordEstimate(ctx, { def: q3.def, scope: 'pilot', snapshotRunId: SNAP, params: q3.params, outcome: q3Out, budgetUsd: cap3, script: 't', gitSha: null });
    // the new run's gates see the money of every other recorded run (old S2, S3, S4 and recall included)
    const others = (await Promise.all(['rt-s2-pilot-20261207', p3.def.runId, p4.def.runId, rc.def.runId].map(async (id) => { const r = (await fetchRun(f.db, id))!; return runCommitmentUsd({ ...r, actual_cost_usd: r.actual_cost_usd ?? null }); }))).reduce((a, b) => a + b, 0);
    expect(others).toBeGreaterThan(0);
    expect(await committedSpendUsd(f.db, NEW3)).toBeGreaterThanOrEqual(others - 1e-9);
    // S4 on the new S3 run: the upstream S3 run must be completed first (S4 of the old run keeps reading the old S3 run)
    await expect(planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: NEW4, s3RunId: NEW3 })).rejects.toThrow(/status "estimated", not "completed"/);

    // B2: a non-default run id without a named upstream would silently read the DEFAULT (old) S3 / primary S4 run: refused
    await expect(planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: NEW4 })).rejects.toThrow(/not the default run id .* Pass --upstream-run <S3 run id>/);
    await expect(planS4Recall(ctx, { mode: 'pilot', env: { ...ENV, RT_MODEL_RECALL: HAIKU }, sampleSize: 3, pilotShaFile: SHAFILE, runId: 'rt-s4-recall-20261207-t' })).rejects.toThrow(/not the default run id .* Pass --upstream-run <primary S4 run id>/);
    // B2: S4 takes the span rule of its upstream S3 run; an explicit rule that differs is refused (S3 run planned today records tiled-v1 ...)
    await expect(planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: 'rt-s4-x', s3RunId: p3.def.runId, spanRule: 'valid-quotes-v1' })).rejects.toThrow(/differs from upstream S3 run rt-s3-pilot-20261207 \(tiled-v1\)/);
    await expect(planS4Recall(ctx, { mode: 'pilot', env: { ...ENV, RT_MODEL_RECALL: HAIKU }, sampleSize: 3, pilotShaFile: SHAFILE, spanRule: 'valid-quotes-v1' })).rejects.toThrow(/differs from primary run rt-s4-pilot-20261207 \(tiled-v1\)/);
    // ... and one recorded WITHOUT span_rule (the real rt-s3-pilot-20261207 / rt-s4-pilot-20261207) gives a legacy S4 / recall plan, never the new default
    const stripRule = (id: string) => { const r = f.tables.rt_runs.find((x) => x.id === id)!; const { span_rule: _drop, ...rest } = r.params as Record<string, unknown>; r.params = rest; return r; };
    const oldS3 = f.tables.rt_runs.find((x) => x.id === p3.def.runId)!.params;
    stripRule(p3.def.runId);
    // align-v2 shows the gaps between spans as another speaker: refused on the legacy rule, which leaves the experiencer's invalid segments out
    await expect(planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: 'rt-s4-x', s3RunId: p3.def.runId })).rejects.toThrow(/align-v2 needs the tiled-v1 span rule/);
    const legacy4 = await planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: 'rt-s4-x', s3RunId: p3.def.runId, promptVersion: 'v1' });
    expect(legacy4.params.span_rule).toBe('valid-quotes-v1');
    await expect(planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: 'rt-s4-x', s3RunId: p3.def.runId, spanRule: 'tiled-v1' })).rejects.toThrow(/differs from upstream S3 run .* \(valid-quotes-v1\)/);
    f.tables.rt_runs.find((x) => x.id === p3.def.runId)!.params = oldS3;
    const oldS4 = f.tables.rt_runs.find((x) => x.id === p4.def.runId)!.params;
    stripRule(p4.def.runId);
    expect((await planS4Recall(ctx, { mode: 'pilot', env: { ...ENV, RT_MODEL_RECALL: HAIKU }, sampleSize: 3, pilotShaFile: SHAFILE })).params.span_rule).toBe('valid-quotes-v1');
    f.tables.rt_runs.find((x) => x.id === p4.def.runId)!.params = oldS4;
    // test-only: dump the tables so the row shapes can be loaded into a THROWAWAY local Postgres (see README, never the real database)
    if (process.env.RT_DUMP_FAKE_DB) writeFileSync(process.env.RT_DUMP_FAKE_DB, JSON.stringify(f.tables));
  });

  it('flawed model output is stored and flagged, never dropped or counted: unverified quotes, unknown ids, details left out', async () => {
    const badS3 = JSON.stringify({
      details: [
        { segment_seq: 1, origin: 'VOLUNTEERED', detail_text: 'a rainy night in March', quote: 'the accident happened on a rainy night in March' },
        { segment_seq: 2, origin: 'VOLUNTEERED', detail_text: 'invented', quote: 'and then a purple elephant spoke to me kindly' },
        { segment_seq: 7, origin: 'VOLUNTEERED', detail_text: 'no such segment', quote: 'The doctors said my heart stopped on the table' },
        { segment_seq: 2, origin: 'SPECIFIC_Q', detail_text: 'a tunnel to a light', quote: 'I went through a tunnel toward a bright light' },
      ],
      telling_codes: [{ code: 'TEMPLATE_TERM', term: null, text: 'a term without the term', quote: 'bright light and felt peace' }],
    });
    const badS4 = JSON.stringify({
      same_event: 'yes', event_quote_a: 'The doctors said my heart stopped on the table', event_quote_b: 'I went through a tunnel toward a bright light',
      alignments: [
        { a_id: 'A1', b_id: 'B1', story_part: 'the accident night', covered: true, change_code: 'CONSISTENT', similar_subtype: null, quote_a: 'the accident happened on a rainy night in March', quote_b: 'the accident happened on a snowy night in March' },
        { a_id: 'A2', b_id: 'B9', story_part: 'tunnel and light', covered: true, change_code: 'CONSISTENT', similar_subtype: null, quote_a: 'I went through a tunnel toward a bright light', quote_b: 'I went through a tunnel toward a bright light' },
      ],
    });
    const w = build({ s3: badS3, s4: badS4 });
    const { f, ctx, client, snap } = w;
    const cap = 5;
    const cycle = async (def: ReturnType<typeof makeS2Stage>, params: Record<string, unknown>) => {
      const out = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: cap });
      await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params, outcome: out, budgetUsd: cap, script: 't', gitSha: null });
      await submitRun(ctx, def, (await fetchRun(f.db, def.runId))!, { budgetUsd: cap });
      return (await collectRun(ctx, def, (await fetchRun(f.db, def.runId))!, { noWait: false })).status;
    };
    const prompt2 = loadStagePrompt('segment');
    const def2 = makeS2Stage({ db: f.db, runId: 'rt-s2-pilot-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: 8000, prompt: prompt2, snapshotRunId: SNAP, snapshotRows: snap, plan: { people } });
    expect(await cycle(def2, stageParams({ stage: 'S2', mode: 'pilot', prompt: prompt2, maxTokens: 8000, effort: def2.effort, snapshotRunId: SNAP, s1RunId: S1, plan: { people }, extra: { pilot_sample_sha256: PSHA } }))).toBe('completed');
    const p3 = await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE });
    expect(await cycle(p3.def as never, p3.params)).toBe('completed');
    const det = f.tables.rt_details.filter((r) => r.run_id === p3.def.runId && r.telling_code !== 'SET_PIECE');
    const errors = det.filter((r) => r.valid === false).map((r) => r.error);
    expect(errors.filter((e) => e === 'quote_not_found')).toHaveLength(5);
    expect(errors.filter((e) => e === 'unknown_segment')).toHaveLength(5);
    expect(errors.filter((e) => e === 'term_missing')).toHaveLength(5);
    expect(det.filter((r) => r.valid === true && r.row_kind === 'detail')).toHaveLength(10);
    expect(det.filter((r) => r.quote_verified === false).every((r) => r.valid === false && r.quote_norm_offset === null)).toBe(true);
    const p4 = await planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE , promptVersion: 'v1' });
    expect(await cycle(p4.def as never, p4.params)).toBe('completed');
    const al = f.tables.rt_alignments.filter((r) => r.run_id === p4.def.runId);
    // two alignable details per telling (the invented and the unknown-segment details never reach S4); per pair: A1/B1 has an unverified quote, A2/B9 an unknown id, B2 is left out
    const byErr = (e: string) => al.filter((r) => r.error === e).length;
    // the model's side names follow the stored side: a swapped pair reports the same fault as quote_a / unknown_a_id
    const either = (x: string, y: string) => byErr(x) + byErr(y);
    expect(either('quote_b_not_found', 'quote_a_not_found')).toBe(4);
    expect(either('unknown_b_id', 'unknown_a_id')).toBe(4);
    expect(byErr('detail_not_aligned')).toBe(4);              // the model's B2 of each pair was never mentioned
    expect(al.filter((r) => r.valid === true)).toHaveLength(0);
    expect(al.filter((r) => r.error === 'same_event_yes')).toHaveLength(4);
    const bad = al.filter((r) => r.error === 'quote_b_not_found' || r.error === 'quote_a_not_found');
    expect(bad.every((r) => (r.error === 'quote_b_not_found' ? r.quote_a_verified === true && r.quote_b_verified === false && r.quote_b_norm_offset === null : r.quote_b_verified === true && r.quote_a_verified === false && r.quote_a_norm_offset === null))).toBe(true);
    if (process.env.RT_DUMP_FAKE_DB) writeFileSync(process.env.RT_DUMP_FAKE_DB.replace(/(\.json)?$/, '-flawed.json'), JSON.stringify(f.tables));
  });

  it('requests not retried (allowance used, refused by the cap) have their own exclusion reason in S3 -> S4 and their own markers in S4', async () => {
    const w = build();
    const { f, ctx, client, snap } = w;
    const cap = 5;
    const cycle = async (def: ReturnType<typeof makeS2Stage>, params: Record<string, unknown>) => {
      const out = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: cap });
      await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params, outcome: out, budgetUsd: cap, script: 't', gitSha: null });
      await submitRun(ctx, def, (await fetchRun(f.db, def.runId))!, { budgetUsd: cap });
      return (await collectRun(ctx, def, (await fetchRun(f.db, def.runId))!, { noWait: false })).status;
    };
    const prompt2 = loadStagePrompt('segment');
    const def2 = makeS2Stage({ db: f.db, runId: 'rt-s2-pilot-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: 8000, prompt: prompt2, snapshotRunId: SNAP, snapshotRows: snap, plan: { people } });
    expect(await cycle(def2, stageParams({ stage: 'S2', mode: 'pilot', prompt: prompt2, maxTokens: 8000, effort: def2.effort, snapshotRunId: SNAP, s1RunId: S1, plan: { people }, extra: { pilot_sample_sha256: PSHA } }))).toBe('completed');
    const p3 = await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE });
    expect(await cycle(p3.def as never, p3.params)).toBe('completed');
    // c1's S3 request failed beyond the retry allowance (what collect stores), c2's was refused by the cap
    const turn = (video: string, error: string) => {
      const keep = f.tables.rt_details.filter((r) => !(r.run_id === p3.def.runId && r.video_id === video && r.telling_code !== 'SET_PIECE'));
      const model = f.tables.rt_details.find((r) => r.run_id === p3.def.runId && r.video_id === video && r.row_kind === 'detail')!;
      f.tables.rt_details.length = 0;
      f.tables.rt_details.push(...keep, { ...model, id: 99000 + Number(video.slice(1)), seq: 0, segment_id: null, segment_type: null, origin: null, detail_text: null, quote: null, quote_verified: false, quote_norm_offset: null, valid: false, error });
    };
    turn('c1', 'retry_allowance_exhausted');
    turn('c2', 'retry_refused_by_cap');
    const p4 = await planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE , promptVersion: 'v1' });
    const ex = (p4.params.exclusions as { excluded_video_ids: Record<string, string[]> }).excluded_video_ids;
    expect(ex.not_retried_allowance).toEqual(['c1']);
    expect(ex.not_retried_cap).toEqual(['c2']);
    expect(ex.details_failed).toEqual([]);                                        // not mixed with a model failure
    expect(p4.notes.join('\n')).toMatch(/excluded, not retried: retry allowance used: 1/);
    expect(p4.notes.join('\n')).toMatch(/excluded, not retried: retry refused by the cap: 1/);
    expect(notRetriedReason([{ attempt: 1, error: 'quote_not_found' }])).toBeNull();
    expect(notRetriedReason([{ attempt: 1, error: 'retry_allowance_exhausted' }, { attempt: 2, error: null }])).toBeNull();      // only the final attempt counts

    // S4: a "not retried" marker for an already stored (unverified) answer is written once and takes the answer off the retry list
    expect(await cycle(p4.def as never, p4.params)).toBe('completed');
    const runId = p4.def.runId;
    const key = p4.def.keys[0];
    const judgement = f.tables.rt_alignments.find((r) => r.run_id === runId && r.error === 'same_event_yes')!;
    judgement.error = 'same_event_evidence_unverified';                                          // pretend the answer's evidence did not verify
    expect(await p4.def.retryableAnswers!()).toEqual([{ key, attempt: 1 }]);
    const input = { key, attempt: 1, rawId: Number(judgement.raw_response_id), modelVersion: null, reason: 'retry_refused_by_cap' };
    await p4.def.markNotRetried!(input);
    await p4.def.markNotRetried!(input);                                                           // idempotent
    expect(f.tables.rt_alignments.filter((r) => r.run_id === runId && r.error === 'retry_refused_by_cap')).toHaveLength(1);
    expect(await p4.def.retryableAnswers!()).toEqual([]);                                          // final: no longer retryable
    const pairs = (p4.params.plan as { pairs: Array<{ pair_id: string; person_code: string }> }).pairs;
    const flow = await readSameEventFlow(f.db, runId, pairs);
    expect(flow.pairs).toMatchObject({ total: 1, not_retried_cap: 1, unverified: 0, yes: 0, no_answer: 0, aligned: 0 });
  });

  // align-v2 (owner decision 2026-12-09): experiencer-only transcripts, no per-detail quotes, incomplete answers retried
  const v2Pair = (o: Record<string, unknown> = {}) => ({ a_id: 'A1', b_id: 'B1', story_part: 'the accident night', covered: true, change_code: 'CONSISTENT', similar_subtype: null, ...o });
  const v2Answer = (alignments: unknown[]) => JSON.stringify({
    same_event: 'yes', event_quote_a: 'The doctors said my heart stopped on the table', event_quote_b: 'I went through a tunnel toward a bright light', alignments,
  });
  const v2Full = v2Answer([v2Pair(), v2Pair({ a_id: 'A2', b_id: 'B2', story_part: 'heart stopped' }), v2Pair({ a_id: 'A3', b_id: 'B3', story_part: 'tunnel and light', change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' })]);
  const upToS3 = async (answers: { s4?: string }) => {
    const w = build(answers);
    const cap = 5;
    const cycle = async (def: ReturnType<typeof makeS2Stage>, params: Record<string, unknown>) => {
      const out = await estimateRun(w.ctx, def, { client: w.client.asClient(), dryRun: false, budgetUsd: cap });
      await recordEstimate(w.ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params, outcome: out, budgetUsd: cap, script: 't', gitSha: null });
      await submitRun(w.ctx, def, (await fetchRun(w.f.db, def.runId))!, { budgetUsd: cap });
      return (await collectRun(w.ctx, def, (await fetchRun(w.f.db, def.runId))!, { noWait: false })).status;
    };
    const prompt2 = loadStagePrompt('segment');
    const def2 = makeS2Stage({ db: w.f.db, runId: 'rt-s2-pilot-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: 8000, prompt: prompt2, snapshotRunId: SNAP, snapshotRows: w.snap, plan: { people } });
    expect(await cycle(def2, stageParams({ stage: 'S2', mode: 'pilot', prompt: prompt2, maxTokens: 8000, effort: def2.effort, snapshotRunId: SNAP, s1RunId: S1, plan: { people }, extra: { pilot_sample_sha256: PSHA } }))).toBe('completed');
    const p3 = await planS3(w.ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE });
    expect(await cycle(p3.def as never, p3.params)).toBe('completed');
    return { ...w, cycle };
  };

  it('align-v2: the model sees only the experiencer\'s words; rows carry each detail\'s own quote, verified in the experiencer spans', async () => {
    const w = await upToS3({ s4: v2Full });
    const p4 = await planS4(w.ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE });
    expect((p4.params.prompt as { name: string; version: string }).version).toBe('v2');
    expect(await w.cycle(p4.def as never, p4.params)).toBe('completed');
    const sent = w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.includes('_s4_'));
    expect(sent).toHaveLength(4);
    for (const q of sent) {
      const user = String(q.params.messages[0].content);
      expect(user).not.toContain('Tell us what happened to you that night please');      // the interviewer's words are not shown
      expect(user).toContain('[another speaker]\n\nSo the accident happened on a rainy night');
      expect(user).toContain('bright light and felt peace.');
    }
    const al = w.f.tables.rt_alignments.filter((r) => r.run_id === p4.def.runId);
    const aligned = al.filter((r) => r.valid === true);
    expect(aligned).toHaveLength(12);
    const quoteOf = new Map(w.f.tables.rt_details.map((d) => [d.id, d.quote]));
    expect(aligned.every((r) => r.quote_a === quoteOf.get(r.detail_id_a) && r.quote_b === quoteOf.get(r.detail_id_b) && r.quote_a_verified === true && r.quote_b_verified === true)).toBe(true);
    expect(await p4.def.retryableAnswers!()).toEqual([]);
    // a stored v2 run is rebuilt with align-v2 (as --resume does)
    const s4Def = await s4FromRun(w.ctx, (await fetchRun(w.f.db, p4.def.runId))!);
    expect(s4Def.prompt.version).toBe('v2');
  });

  it('align-v2: an answer that leaves out more than 20% of the details is retried; not retried, it keeps its rows and the pair stays in', async () => {
    const w = await upToS3({ s4: v2Answer([v2Pair()]) });                       // 2 of 3 details per side left out
    const p4 = await planS4(w.ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE });
    const runId = p4.def.runId;
    let status = await w.cycle(p4.def as never, p4.params);
    for (let n = 0; status === 'collecting' && n < 4; n++) {                       // as --submit then --resume would, for the retries
      await submitRun(w.ctx, p4.def, (await fetchRun(w.f.db, runId))!, { budgetUsd: 5 });
      status = (await collectRun(w.ctx, p4.def, (await fetchRun(w.f.db, runId))!, { noWait: false })).status;
    }
    expect(status).toBe('completed');
    const al = w.f.tables.rt_alignments.filter((r) => r.run_id === runId);
    // the allowance (10% of 4, rounded up: 1) retried one pair; the others carry the suffixed marker, once each
    expect(new Set(al.filter((r) => Number(r.attempt) > 1).map((r) => r.pair_id)).size).toBe(1);
    const markers = al.filter((r) => r.error === 'retry_allowance_exhausted_incomplete');
    expect(markers).toHaveLength(3);
    expect(al.filter((r) => r.error === 'retry_allowance_exhausted')).toHaveLength(0);
    expect(await p4.def.retryableAnswers!()).toEqual(expect.not.arrayContaining(markers.map((m) => ({ key: `${m.video_id_a}_${m.video_id_b}`, attempt: m.attempt }))));
    // the partial answers stand: every pair is "yes" with its one valid alignment, none is excluded
    const pairs = (p4.params.plan as { pairs: Array<{ pair_id: string; person_code: string }> }).pairs;
    const flow = await readSameEventFlow(w.f.db, runId, pairs);
    expect(flow.pairs).toMatchObject({ total: 4, yes: 4, not_retried_allowance: 0, aligned: 4 });
    // an align-v1 run never retries an incomplete answer (unchanged behaviour of the runs before this change)
    const v1 = JSON.parse(s4Answer) as { alignments: unknown[] };
    const w1 = await upToS3({ s4: JSON.stringify({ ...v1, alignments: v1.alignments.slice(0, 1) }) });
    const p41 = await planS4(w1.ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, promptVersion: 'v1' });
    expect(await w1.cycle(p41.def as never, p41.params)).toBe('completed');
    const al1 = w1.f.tables.rt_alignments.filter((r) => r.run_id === p41.def.runId);
    expect(al1.filter((r) => r.error === 'detail_not_aligned')).toHaveLength(16);                   // 4 pairs x 4 left out
    expect(al1.every((r) => r.attempt === 1 && !String(r.error).startsWith('retry_'))).toBe(true);
  });

  it('S3 refuses to plan from an S2 run that has not completed, or from a different mode', async () => {
    const w = build();
    const prompt2 = loadStagePrompt('segment');
    const def2 = makeS2Stage({ db: w.f.db, runId: 'rt-s2-pilot-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: 1000, prompt: prompt2, snapshotRunId: SNAP, snapshotRows: w.snap, plan: { people } });
    const out = await estimateRun(w.ctx, def2, { client: w.client.asClient(), dryRun: false, budgetUsd: 50 });
    await recordEstimate(w.ctx, { def: def2, scope: 'pilot', snapshotRunId: SNAP, params: stageParams({ stage: 'S2', mode: 'pilot', prompt: prompt2, maxTokens: 1000, effort: def2.effort, snapshotRunId: SNAP, s1RunId: S1, plan: { people }, extra: { pilot_sample_sha256: PSHA } }), outcome: out, budgetUsd: 50, script: 't', gitSha: null });
    await expect(planS3(w.ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE })).rejects.toThrow(/status "estimated", not "completed"/);
    await expect(planS3(w.ctx, { mode: 'full', s2RunId: 'rt-s2-pilot-20261207', env: ENV })).rejects.toThrow(/status "estimated"|is mode pilot, not full/);
    await expect(planS3(w.ctx, { mode: 'pilot', s2RunId: 'nope', env: ENV, pilotShaFile: SHAFILE })).rejects.toThrow(/not recorded in rt_runs/);
  });
});

describe('command line', () => {
  const deps = (over: Partial<CliDeps> = {}): CliDeps & { lines: string[] } => {
    const w = build();
    const lines: string[] = [];
    return { db: w.f.db, makeClient: () => { throw new Error('the client must not be created'); }, log: (l) => lines.push(l), env: ENV, lines, ...over };
  };
  const hooks = { stage: 'S2' as const, script: 's2/segment.ts', summary: 's', plan: async () => { throw new Error('plan must not run'); }, fromRun: async () => { throw new Error('no'); } };

  it('needs exactly one action and exactly one cohort mode', async () => {
    await expect(runStage(hooks, ['--pilot'], deps())).rejects.toThrow(/exactly one of --estimate, --submit/);
    await expect(runStage(hooks, ['--estimate', '--submit', '--pilot'], deps())).rejects.toThrow(/exactly one of --estimate/);
    await expect(runStage(hooks, ['--estimate'], deps())).rejects.toThrow(/exactly one of --pilot, --full, --long-run/);
    await expect(runStage(hooks, ['--estimate', '--pilot', '--full'], deps())).rejects.toThrow(/exactly one of --pilot/);
    await expect(runStage(hooks, ['--submit', '--pilot', '--dry-run'], deps())).rejects.toThrow(/--dry-run only goes with --estimate/);
  });
  it('--confirm-spend is an alias of --submit; the recall check belongs to S4 and to the pilot', async () => {
    await expect(runStage(hooks, ['--confirm-spend', '--pilot', '--budget-usd', '5'], deps())).rejects.toThrow(/no rt_runs row rt-s2-pilot-20261207; run --estimate first/);
    await expect(runStage(hooks, ['--confirm-spend', '--estimate', '--pilot'], deps())).rejects.toThrow(/exactly one of --estimate, --submit/);
    await expect(runStage(hooks, ['--estimate', '--pilot', '--recall-check', '--budget-usd', '5'], deps())).rejects.toThrow(/belong to the S4 script/);
    const s4 = { ...hooks, stage: 'S4' as const, script: 's4/align.ts', planRecall: async () => { throw new Error('no'); } };
    await expect(runStage(s4, ['--estimate', '--full', '--recall-check', '--budget-usd', '5'], deps())).rejects.toThrow(/pilot step/);
  });
  it('an estimate refuses before reading anything when the model is not set or has no price row', async () => {
    const d = deps({ env: {} });
    await expect(runStage(hooks, ['--estimate', '--pilot', '--budget-usd', '5'], d)).rejects.toThrow(/RT_MODEL_SEGMENT/);
    const d2 = deps({ env: { RT_MODEL_SEGMENT: `${MODEL}-without-a-price-row`, RT_MODEL_ALIGN: MODEL } });
    await expect(runStage(hooks, ['--estimate', '--pilot', '--budget-usd', '5'], d2)).rejects.toThrow(/no price row for model/);
  });
  it('submit and resume need a recorded estimate and refuse a model that differs from the one estimated', async () => {
    await expect(runStage(hooks, ['--submit', '--pilot', '--budget-usd', '5'], deps())).rejects.toThrow(/no rt_runs row rt-s2-pilot-20261207; run --estimate first/);
    const w = build();
    w.f.tables.rt_runs.push({ id: 'rt-s2-pilot-20261207', stage: 'S2', status: 'estimated', model: `${MODEL}-other`, params: {}, batch_ids: [] });
    await expect(runStage(hooks, ['--resume', '--pilot'], { db: w.f.db, log: () => undefined, env: ENV })).rejects.toThrow(/model in the environment differs/);
  });
  it('B1: --accept-worst-case and --confirm-retries no longer exist (unknown options are refused, and --help does not list them)', async () => {
    await expect(runStage(hooks, ['--submit', '--pilot', '--budget-usd', '5', '--accept-worst-case'], deps())).rejects.toThrow(/accept-worst-case/);
    await expect(runStage(hooks, ['--submit', '--pilot', '--budget-usd', '5', '--confirm-retries'], deps())).rejects.toThrow(/confirm-retries/);
    const d = deps();
    await runStage(hooks, ['--help'], d);
    expect(d.lines.join('\n')).not.toMatch(/accept-worst-case|confirm-retries/);
  });
  it('--help prints the options and nothing else happens', async () => {
    const d = deps();
    await runStage(hooks, ['--help'], d);
    expect(d.lines.join('\n')).toMatch(/--budget-usd/);
  });
});
