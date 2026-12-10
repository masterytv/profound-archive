/**
 * A small S2 -> S3 world for the align-v3 and align-v4 tests (the same world as tests/pipeline.test.ts): three people, one narrated reading, a fake
 * Anthropic client whose answer depends on the request's custom_id. Not a *.test.ts file, so vitest does not collect it.
 */
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import type Anthropic from '@anthropic-ai/sdk';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { STAGE_SETTINGS } from '../lib/config';
import { collectRun, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx, type StageDef } from '../lib/engine';
import { sha256Hex, wordCount } from '../lib/hash';
import { loadStagePrompt } from '../lib/rt-prompts';
import type { SnapshotRow } from '../lib/snapshot';
import { stageParams } from '../lib/stage-common';
import { makeS2Stage } from '../s2/stage';
import { planS3 } from '../s3/stage';
import { fakeDb, world } from './fakes';
import { checkRow } from './rt-checks';

export const MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
export const HAIKU = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-haiku-5-5'))!;
export const ENV = { RT_MODEL_SEGMENT: MODEL, RT_MODEL_ALIGN: MODEL, RT_MODEL_CONTRA: MODEL };
export const SNAP = 'rt-s0-20261207';
export const S1 = 'rt-s1-20261207';
export const PSHA = 'ab'.repeat(32);
export const SHAFILE = path.join(mkdtempSync(path.join(os.tmpdir(), 'rt-pilot-v3-')), 'pilot-sample.sha256');
writeFileSync(SHAFILE, `sha256: ${PSHA}\nseed: rt-pilot-v1\n`);

export const ASK = 'Tell us what happened to you that night please.';
export const BACK = 'So the accident happened on a rainy night in March and I was taken to the hospital by ambulance.';
export const NDE = 'The doctors said my heart stopped on the table. Then I floated above my body and saw them working on me and I went through a tunnel toward a bright light and felt peace.';
export const TEXT = `${ASK} ${BACK} ${NDE}`;

export const people = [
  { person_code: 'P0001', group: '2' as const, videos: ['a1', 'a2', 'a3'] },
  { person_code: 'P0002', group: '2' as const, videos: ['b1', 'b2'] },
  { person_code: 'P0003', group: '3-5' as const, videos: ['c1', 'c2', 'c3'] },
];
const NARRATED = new Set(['a3', 'b1']);
const dateOf = (v: string) => `2020-01-0${Number(v.slice(1))}T00:00:00Z`;

/** An answer that starts with TRUNCATED comes back cut off at max_tokens (stop_reason 'max_tokens', output = max_tokens). */
export const TRUNCATED = '<<truncated>>';
export const msg = (text: string, maxTokens = 600) => {
  const cut = text.startsWith(TRUNCATED);
  return {
    id: 'msg_x', type: 'message', role: 'assistant', model: `${MODEL}-20261101`, stop_reason: cut ? 'max_tokens' : 'end_turn', stop_sequence: null,
    content: [{ type: 'text', text: cut ? text.slice(TRUNCATED.length) : text }], usage: { input_tokens: 4000, output_tokens: cut ? maxTokens : 600, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
};
/** The detail ids ("A3", "B5") of a request's user message, in order. */
export const idsIn = (user: string): string[] => [...user.matchAll(/"id":"([AB]\d+)"/g)].map((m) => m[1]);
/** An align-v3 answer that lists every id of the request not in pairs or others under unmatched (the prompt asks for exactly that). */
export function alignAnswer(user: string, pairs: Array<{ a_id: string; b_id: string } & Record<string, unknown>>, others: Array<{ id: string } & Record<string, unknown>> = []): string {
  const ids = new Set(idsIn(user));
  const p = pairs.filter((x) => ids.has(x.a_id) && ids.has(x.b_id));
  const o = others.filter((x) => ids.has(x.id));
  const used = new Set([...p.flatMap((x) => [x.a_id, x.b_id]), ...o.map((x) => x.id)]);
  return JSON.stringify({ pairs: p, others: o, unmatched: [...ids].filter((x) => !used.has(x)) });
}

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

/** The custom_id parts the fake client answers by: the pass tag and the request key. */
export type Answerer = (pass: string, key: string, attempt: number, user: string) => string;

export class FakeAnthropic {
  created: Array<{ id: string; requests: Array<{ custom_id: string; params: Record<string, any> }> }> = [];
  countCalls = 0;
  constructor(public answer: (customId: string, user: string) => string) {}
  messages = {
    countTokens: async () => { this.countCalls++; return { input_tokens: 4000 }; },
    batches: {
      create: async ({ requests }: { requests: Array<{ custom_id: string; params: Record<string, any> }> }) => { const id = `msgbatch_${this.created.length + 1}`; this.created.push({ id, requests }); return { id, processing_status: 'in_progress' }; },
      retrieve: async (id: string) => { const b = this.created.find((x) => x.id === id)!; return { id, processing_status: 'ended', request_counts: { processing: 0, succeeded: b.requests.length, errored: 0, canceled: 0, expired: 0 } }; },
      list: () => (async function* () { /* none */ })(),
      results: async (id: string) => { const b = this.created.find((x) => x.id === id)!; const self = this; return (async function* () { for (const r of b.requests) yield { custom_id: r.custom_id, result: { type: 'succeeded', message: msg(self.answer(r.custom_id, String(r.params.messages?.[0]?.content ?? '')), r.params.max_tokens) } }; })(); },
    },
  };
  asClient() { return this as unknown as Anthropic; }
}

/** S0 snapshot, S2 and S3 completed (pilot), and a client that answers align-v3 requests with `v3`. */
export async function worldUpToS3(v3: Answerer) {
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
  const client = new FakeAnthropic((id, user) => {
    if (id.includes('_s2_')) return s2Answer(/_([abc]\d)_s2_\d+$/.exec(id)![1]);
    if (id.includes('_s3_')) return s3Answer;
    const m = /^.+?-(?:map|parts|contra1|propose|code|contra2|code2|contra3|enrich|lookup|lookupe|contra)_(.+)_([a-z0-9]+)_(\d+)$/.exec(id);
    if (!m) throw new Error(`unexpected custom_id ${id}`);
    return v3(m[2], m[1], Number(m[3]), user);
  });
  const ctx: EngineCtx = { db: f.db, makeClient: () => client.asClient(), log: (l) => logs.push(l), now: () => new Date('2026-12-09T12:00:00Z'), sleep: async () => undefined, pollMs: 1 };
  const cap = 5;
  /** estimate (countTokens on the fake client), record, submit and collect, then submit and collect again while retries are pending */
  const cycle = async (def: StageDef, params: Record<string, unknown>, budget = cap) => {
    const out = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: budget });
    await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params, outcome: out, budgetUsd: budget, script: 't', gitSha: null });
    await submitRun(ctx, def, (await fetchRun(f.db, def.runId))!, { budgetUsd: budget });
    let status = (await collectRun(ctx, def, (await fetchRun(f.db, def.runId))!, { noWait: false })).status;
    for (let n = 0; status !== 'completed' && n < 4; n++) {
      await submitRun(ctx, def, (await fetchRun(f.db, def.runId))!, { budgetUsd: budget });
      status = (await collectRun(ctx, def, (await fetchRun(f.db, def.runId))!, { noWait: false })).status;
    }
    return status;
  };
  const prompt2 = loadStagePrompt('segment');
  const def2 = makeS2Stage({ db: f.db, runId: 'rt-s2-pilot-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: 8000, prompt: prompt2, snapshotRunId: SNAP, snapshotRows: snap, plan: { people } });
  if (await cycle(def2, stageParams({ stage: 'S2', mode: 'pilot', prompt: prompt2, maxTokens: 8000, effort: def2.effort, snapshotRunId: SNAP, s1RunId: S1, plan: { people }, extra: { pilot_sample_sha256: PSHA } })) !== 'completed') throw new Error('S2 did not complete');
  const p3 = await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE });
  if (await cycle(p3.def as never, p3.params) !== 'completed') throw new Error('S3 did not complete');
  return { f, snap, client, ctx, logs, cycle, s3RunId: p3.def.runId };
}
