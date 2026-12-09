/**
 * Long-run reuse of the full run (PROTOCOL 13, 2026-12-07 decision 4), second review fixes:
 *  S1  reuse only the tellings the FULL S3 run actually extracted (present in its plan); the others are extracted again;
 *  S2  reuse needs the identical prompt sha256 and model id;
 *  and SET_PIECE of the long run is recomputed over ALL tellings of each person, never mixed with the full run's rows.
 * Hand-built run rows on the in-memory database; no network, no API.
 */
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { OUTPUT_ASSUMPTION, outputModelOfRun, S3_LEGACY_OUTPUT_MODEL, S3_PROMPT_VERSION, S3_V2_OUTPUT_MODEL, STAGE_SETTINGS } from '../lib/config';
import type { EngineCtx } from '../lib/engine';
import { buildStudyCohort } from '../lib/cohort';
import { sha256Hex, wordCount } from '../lib/hash';
import { prepareTranscript } from '../lib/quotes';
import { assertReuseCompatible, s2Reuse } from '../lib/reuse';
import { loadStagePrompt } from '../lib/rt-prompts';
import { stageParams } from '../lib/stage-common';
import type { SnapshotRow } from '../lib/snapshot';
import { planS2 } from '../s2/stage';
import { planS3, readS2SegmentsFor } from '../s3/stage';
import { readS3DetailsFor } from '../s4/stage';
import { fakeDb, world, type Row } from './fakes';

const MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const OTHER_MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-haiku-5-5'))!;
const ENV = { RT_MODEL_SEGMENT: MODEL, RT_MODEL_ALIGN: MODEL };
const SNAP = 'rt-s0-20261207';
const S1 = 'rt-s1-20261207';
const SHARED = 'and then I floated up above my body and I could see the doctors working on me and I felt completely peaceful and calm';
const own = (v: string) => Array.from({ length: 25 }, (_, i) => `${v}word${i}`).join(' ');
const text = (v: string) => `Hello my name is somebody and this is telling ${v} about the night of my accident in March. ${v === 'a1' || v === 'a5' ? SHARED : own(v)}. Thank you for listening to my story today.`;

const VIDEOS = ['a1', 'a2', 'a3', 'a4', 'a5'];
const person = (videos: string[]) => ({ person_code: 'P0001', group: '6+' as const, videos });

function fixture(opts: { fullS3Videos?: string[]; fullS3Model?: string; fullS3PromptSha?: string; fullSpanRule?: string | null; fullDetailRule?: string | null } = {}) {
  const snap: SnapshotRow[] = VIDEOS.map((video_id) => ({
    video_id, person_key: `profile:${video_id}`, person_code: 'P0001', transcript_column: 'subtitles_punctuated', transcript_sha256: sha256Hex(text(video_id)), word_count: wordCount(text(video_id)),
    upload_date: `2020-01-0${VIDEOS.indexOf(video_id) + 1}T00:00:00Z`, created_at_source: '2020-01-01T00:00:00Z', title: null, channel_name: null, description: null, cutoff_ts: '2026-12-07T00:00:00Z',
  }));
  const seg = (run_id: string, video_id: string, id: number): Row => {
    const nt = prepareTranscript(text(video_id));
    const endQuote = 'to my story today';
    return {
      id, run_id, video_id, attempt: 1, seq: 0, speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: 'accident-1', start_quote: 'Hello my name is somebody', end_quote: endQuote,
      start_norm_offset: 0, end_norm_offset: nt.normalized.indexOf(endQuote), target_person_confident: true, valid: true, error: null,
    };
  };
  const s2p = loadStagePrompt('segment'), s3p = loadStagePrompt('extract', S3_PROMPT_VERSION);
  const fullS2Plan = { people: [person(['a1', 'a2', 'a3', 'a4'])] };
  const longS2Plan = { people: [person(VIDEOS)], reuse: { s2_run_id: 'rt-s2-full-20261207', videos: ['a1', 'a2', 'a3', 'a4'] } };
  const fullS3Plan = { s2_run_id: 'rt-s2-full-20261207', people: [person(opts.fullS3Videos ?? ['a1', 'a2', 'a3', 'a4'])] };
  const run = (id: string, stage: string, params: Record<string, unknown>, model = MODEL) => ({ id, stage, status: 'completed', model, scope: null, batch_ids: ['msgbatch_1'], params });
  const f = fakeDb({
    ...world(VIDEOS.map((id) => ({ id, text: text(id) }))),
    rt_runs: [
      { id: SNAP, stage: 'S0', status: 'completed', params: { summary: { videos: snap.length } }, batch_ids: [] },
      run('rt-s2-full-20261207', 'S2', stageParams({ stage: 'S2', mode: 'full', prompt: s2p, maxTokens: 16000, effort: 'medium', snapshotRunId: SNAP, s1RunId: S1, plan: fullS2Plan })),
      run('rt-s2-long-20261207', 'S2', stageParams({ stage: 'S2', mode: 'long_run', prompt: s2p, maxTokens: 16000, effort: 'medium', snapshotRunId: SNAP, s1RunId: S1, plan: longS2Plan })),
      run('rt-s3-full-20261207', 'S3', {
        ...stageParams({ stage: 'S3', mode: 'full', prompt: s3p, maxTokens: 24000, effort: 'medium', snapshotRunId: SNAP, s1RunId: S1, plan: fullS3Plan }),
        ...(opts.fullS3PromptSha ? { prompt: { name: 'extract', version: S3_PROMPT_VERSION, sha256: opts.fullS3PromptSha } } : {}),
        ...(opts.fullDetailRule === null ? {} : { detail_segment_rule: opts.fullDetailRule ?? 'reassign-v1' }),
        ...(opts.fullSpanRule === null ? {} : { span_rule: opts.fullSpanRule ?? 'tiled-v1' }),       // a full run planned under the default span rule (the long run reuses its rows only under the same rule)
      }, opts.fullS3Model ?? MODEL),
    ],
    rt_snapshot: snap.map((r) => ({ run_id: SNAP, ...r })),
    rt_segments: [
      ...['a1', 'a2', 'a3', 'a4'].map((v, i) => seg('rt-s2-full-20261207', v, 100 + i)),
      seg('rt-s2-long-20261207', 'a5', 200),
    ],
    rt_prompts: [], rt_raw_responses: [], rt_details: [],
  });
  const logs: string[] = [];
  const ctx: EngineCtx = { db: f.db, makeClient: () => { throw new Error('no API in this test'); }, log: (l) => logs.push(l), now: () => new Date('2026-12-07T12:00:00Z'), sleep: async () => undefined, pollMs: 1 };
  return { f, ctx, snap };
}

describe('S2: long-run reuse needs the identical prompt sha256 and model id', () => {
  const prompt = loadStagePrompt('extract', S3_PROMPT_VERSION);
  const full = { id: 'rt-s3-full-20261207', model: MODEL, params: { prompt: { sha256: prompt.sha256 } } };
  it('passes with the same prompt and model; refuses a different prompt or model, naming both', () => {
    expect(() => assertReuseCompatible(full, prompt, MODEL)).not.toThrow();
    expect(() => assertReuseCompatible({ ...full, params: { prompt: { sha256: 'f'.repeat(64) } } }, prompt, MODEL)).toThrow(/long-run reuse refused: full run rt-s3-full-20261207 used prompt ffffffffffff/);
    expect(() => assertReuseCompatible({ ...full, model: OTHER_MODEL }, prompt, MODEL)).toThrow(/used model ".*", the long run would use ".*"; reuse needs the identical model/);
    expect(() => assertReuseCompatible({ ...full, model: null }, prompt, MODEL)).toThrow(/identical model/);
    expect(() => assertReuseCompatible({ ...full, params: {} }, prompt, MODEL)).toThrow(/identical prompt/);
  });
  it('planS3 (long run) refuses a full S3 run made with another model or another prompt, before anything is planned', async () => {
    const a = fixture({ fullS3Model: OTHER_MODEL });
    await expect(planS3(a.ctx, { mode: 'long_run', env: ENV })).rejects.toThrow(/long-run reuse refused: .*model/);
    const b = fixture({ fullS3PromptSha: 'e'.repeat(64) });
    await expect(planS3(b.ctx, { mode: 'long_run', env: ENV })).rejects.toThrow(/long-run reuse refused: .*prompt/);
  });
});

describe('long-run S3 reuse needs the identical span rule', () => {
  it('refuses a full S3 run recorded without a span rule (legacy) or with another one; accepts the same rule', async () => {
    await expect(planS3(fixture({ fullSpanRule: null }).ctx, { mode: 'long_run', env: ENV })).rejects.toThrow(/long-run reuse refused: full run rt-s3-full-20261207 used span rule valid-quotes-v1, the long run would use tiled-v1/);
    await expect(planS3(fixture({ fullSpanRule: 'tiled-v1' }).ctx, { mode: 'long_run', env: ENV, spanRule: 'valid-quotes-v1' })).rejects.toThrow(/used span rule tiled-v1, the long run would use valid-quotes-v1/);
    const legacy = await planS3(fixture({ fullSpanRule: null }).ctx, { mode: 'long_run', env: ENV, spanRule: 'valid-quotes-v1' });
    expect(legacy.params.span_rule).toBe('valid-quotes-v1');
    await expect(planS3(fixture({ fullSpanRule: 'bogus' }).ctx, { mode: 'long_run', env: ENV })).rejects.toThrow(/span_rule is unknown/);
  });
  it('the same for the detail segment rule: a full run recorded without one (named-v1) is refused, reassign-v1 accepted', async () => {
    await expect(planS3(fixture({ fullDetailRule: null }).ctx, { mode: 'long_run', env: ENV })).rejects.toThrow(/full run rt-s3-full-20261207 used detail segment rule named-v1, the long run would use reassign-v1/);
    const legacy = await planS3(fixture({ fullDetailRule: null }).ctx, { mode: 'long_run', env: ENV, detailRule: 'named-v1' });
    expect(legacy.params.detail_segment_rule).toBe('named-v1');
    expect((await planS3(fixture().ctx, { mode: 'long_run', env: ENV })).params.detail_segment_rule).toBe('reassign-v1');
    await expect(planS3(fixture({ fullDetailRule: 'x' }).ctx, { mode: 'long_run', env: ENV })).rejects.toThrow(/detail_segment_rule is unknown/);
  });
});

describe('S1: long-run S3 reuses only the tellings the full S3 run actually extracted', () => {
  it('a telling the full S2 run coded but the full S3 plan does not hold is extracted again (its segments are still read from the full S2 run)', async () => {
    const { ctx, f } = fixture({ fullS3Videos: ['a1', 'a2'] });           // the full S3 run extracted a1 and a2 only
    const p = await planS3(ctx, { mode: 'long_run', env: ENV });
    const plan = p.params.plan as { s2_run_id: string; reuse: { s2_run_id: string; s3_run_id: string; videos: string[]; s2_videos: string[] } };
    expect(plan.reuse).toEqual({ s2_run_id: 'rt-s2-full-20261207', s3_run_id: 'rt-s3-full-20261207', videos: ['a1', 'a2'], s2_videos: ['a1', 'a2', 'a3', 'a4'] });
    expect(p.def.keys).toEqual(['a3', 'a4', 'a5']);                          // a3, a4 are extracted by the long run too
    // S3 records the output model its requests were sized with (owner decision 2026-12-08)
    expect(p.params.output_model).toEqual({ id: 's3-length-v2', ...S3_V2_OUTPUT_MODEL });         // a new plan is on extract-v2, so on its output model
    expect(p.params.span_rule).toBe('tiled-v1');
    // building the requests of a3 / a4 must find their S2 segments in the FULL S2 run, a5's in the long S2 run
    const built: string[] = [];
    for await (const r of p.def.build()) built.push(r.key);
    expect(built).toEqual(['a3', 'a4', 'a5']);
    expect(f.ops.every((o) => o.op === 'select')).toBe(true);
  });
  it('with everything extracted by the full run the reuse is the full list (a1..a4) and only the extra is requested', async () => {
    const { ctx } = fixture();
    const p = await planS3(ctx, { mode: 'long_run', env: ENV });
    expect((p.params.plan as { reuse: { videos: string[] } }).reuse.videos).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(p.def.keys).toEqual(['a5']);
  });
  it('S2 rows are located by s2_videos (wider than the S3 reuse); without it by videos (the S2 plan)', async () => {
    const seg = (run_id: string, video_id: string, id: number) => ({ id, run_id, video_id, attempt: 1, seq: 0, speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: null, start_quote: 'q', end_quote: 'q', start_norm_offset: 0, end_norm_offset: 1, target_person_confident: true, valid: true, error: null });
    const f = fakeDb({ rt_segments: [seg('s2-full', 'a3', 1), seg('s2-long', 'a5', 2)] });
    const reuse = { s2_run_id: 's2-full', s3_run_id: 's3-full', videos: ['a1'], s2_videos: ['a1', 'a3'] };
    expect(s2Reuse(reuse)).toEqual({ videos: ['a1', 'a3'] });
    expect(s2Reuse({ s2_run_id: 'x', videos: ['a1'] })).toEqual({ videos: ['a1'] });
    expect(s2Reuse(undefined)).toBeUndefined();
    const segs = await readS2SegmentsFor(f.db, { s2_run_id: 's2-long', reuse }, ['a3', 'a5']);
    expect([...segs].map(([v, rows]) => [v, rows.map((r) => r.id)]).sort()).toEqual([['a3', [1]], ['a5', [2]]]);
  });
});

describe('long run: SET_PIECE is recomputed over all tellings of the person, never mixed with the full run\'s rows', () => {
  it('the long run\'s finalize writes SET_PIECE for the reused tellings too, found with the extra telling the full run never saw', async () => {
    const { ctx, f } = fixture();
    const p = await planS3(ctx, { mode: 'long_run', env: ENV });
    const notes = await p.def.finalize!();
    expect(notes[0]).toMatch(/SET_PIECE \(by code, experiencer segments only\): \d+ rows for 1 people/);
    const sp = f.tables.rt_details.filter((r) => r.telling_code === 'SET_PIECE');
    expect(sp.every((r) => r.run_id === 'rt-s3-long-20261207')).toBe(true);
    expect(new Set(sp.map((r) => r.video_id))).toEqual(new Set(['a1', 'a5']));            // the passage is shared by a1 (reused) and a5 (extra) only
    expect(sp.every((r) => r.valid === true && r.quote_verified === true)).toBe(true);
    // idempotent: a second finalize adds nothing
    const n = f.tables.rt_details.length;
    await p.def.finalize!();
    expect(f.tables.rt_details).toHaveLength(n);
  });
  it('readers never take SET_PIECE of a reused telling from the full run: the full run\'s rows are dropped, the long run\'s own are read', async () => {
    const det = (run_id: string, video_id: string, id: number, telling_code: string | null, row_kind = telling_code ? 'telling_code' : 'detail') => ({
      id, run_id, video_id, attempt: 1, row_kind, telling_code, seq: id, segment_id: null, segment_type: null, origin: telling_code ? null : 'VOLUNTEERED', detail_text: 't', quote: 'q', quote_verified: true, valid: true,
    });
    const f = fakeDb({
      rt_details: [
        det('s3-full', 'a1', 1, null), det('s3-full', 'a1', 2, 'MEANING'), det('s3-full', 'a1', 3, 'SET_PIECE'),    // the full run's SET_PIECE (over fewer tellings): must not be used
        det('s3-long', 'a1', 4, 'SET_PIECE'),                                                                         // recomputed by the long run: used
        det('s3-long', 'a5', 5, null), det('s3-long', 'a5', 6, 'SET_PIECE'),
      ],
    });
    const dets = await readS3DetailsFor(f.db, { s3_run_id: 's3-long', reuse: { s2_run_id: 's2-full', s3_run_id: 's3-full', videos: ['a1'] } }, ['a1', 'a5']);
    expect([...dets].map(([v, rows]) => [v, rows.map((r) => r.id).sort((x, y) => x - y)]).sort()).toEqual([['a1', [1, 2, 4]], ['a5', [5, 6]]]);
    // without reuse (full / pilot runs) nothing is filtered
    const plain = await readS3DetailsFor(f.db, { s3_run_id: 's3-full' }, ['a1']);
    expect(plain.get('a1')!.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(STAGE_SETTINGS.S3.promptName).toBe('extract');
  });
});

describe('S2 long-run plan (planS2) on a small synthetic S1 cohort', () => {
  // One person with 11 distinct English tellings (the long run takes people with 10 or more), the full S2 run coded the first 4.
  const STOP = ['the', 'and', 'of', 'to', 'that', 'it', 'was', 'i', 'you', 'they', 'for', 'with', 'but', 'on', 'this', 'have', 'had', 'not', 'are', 'my', 'what', 'just', 'like', 'about', 'then'];
  const bigText = (v: string, seed: number) => {
    let x = seed * 7919 + 17;
    const rnd = () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; };
    return Array.from({ length: 1200 }, (_, i) => (i % 2 === 0 ? STOP[Math.floor(rnd() * STOP.length)] : `${v}u${i}`)).join(' ');
  };
  const ids = Array.from({ length: 11 }, (_, i) => `l${i}`);
  function cohortFixture(over: { fullModel?: string; fullPromptSha?: string; s1Params?: Record<string, unknown> } = {}) {
    const texts = Object.fromEntries(ids.map((v, i) => [v, bigText(v, i + 1)]));
    const snap: SnapshotRow[] = ids.map((video_id, i) => ({
      video_id, person_key: 'profile:1', person_code: 'P0001', transcript_column: 'subtitles_punctuated', transcript_sha256: sha256Hex(texts[video_id]), word_count: wordCount(texts[video_id]),
      upload_date: `2020-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`, created_at_source: '2020-01-01T00:00:00Z', title: null, channel_name: null, description: null, cutoff_ts: '2026-12-07T00:00:00Z',
    }));
    const s2p = loadStagePrompt('segment');
    const fullPlan = { people: [{ person_code: 'P0001', group: '6+' as const, videos: ids.slice(0, 4) }] };
    const f = fakeDb({
      ...world(ids.map((id) => ({ id, text: texts[id] }))),
      rt_runs: [
        { id: SNAP, stage: 'S0', status: 'completed', params: { summary: { videos: snap.length } }, batch_ids: [] },
        { id: S1, stage: 'S1', status: 'completed', snapshot_run_id: SNAP, params: over.s1Params ?? {}, batch_ids: [] },
        {
          id: 'rt-s2-full-20261207', stage: 'S2', status: 'completed', model: over.fullModel ?? MODEL, scope: 'full', batch_ids: ['msgbatch_1'],
          params: {
            ...stageParams({ stage: 'S2', mode: 'full', prompt: s2p, maxTokens: 16000, effort: 'medium', snapshotRunId: SNAP, s1RunId: S1, plan: fullPlan }),
            ...(over.fullPromptSha ? { prompt: { name: 'segment', version: 'v1', sha256: over.fullPromptSha } } : {}),
          },
        },
      ],
      rt_snapshot: snap.map((r) => ({ run_id: SNAP, ...r })),
    });
    const ctx: EngineCtx = { db: f.db, makeClient: () => { throw new Error('no API in this test'); }, log: () => undefined, now: () => new Date('2026-12-07T12:00:00Z'), sleep: async () => undefined, pollMs: 1 };
    return { f, ctx };
  }
  it('reuses the 4 tellings the full S2 run coded, requests only the 7 extras, and records the reuse', async () => {
    const { f, ctx } = cohortFixture();
    const p = await planS2(ctx, { mode: 'long_run', env: ENV });
    const plan = p.params.plan as { people: Array<{ videos: string[] }>; reuse: { s2_run_id: string; videos: string[] } };
    expect(plan.people[0].videos).toEqual(ids);
    expect(plan.reuse).toEqual({ s2_run_id: 'rt-s2-full-20261207', videos: ids.slice(0, 4) });
    expect(p.def.keys).toEqual(ids.slice(4));
    expect(p.scope).toBeNull();
    expect(f.ops.every((o) => o.op === 'select')).toBe(true);
  });
  it('refuses when the full S2 run used another model or another prompt', async () => {
    await expect(planS2(cohortFixture({ fullModel: OTHER_MODEL }).ctx, { mode: 'long_run', env: ENV })).rejects.toThrow(/long-run reuse refused: .*model/);
    await expect(planS2(cohortFixture({ fullPromptSha: 'd'.repeat(64) }).ctx, { mode: 'long_run', env: ENV })).rejects.toThrow(/long-run reuse refused: .*prompt/);
  });
  // Postgres jsonb returns object keys in its own order (shortest key first, then by bytes): the S1 comparisons must not care.
  const jsonbOrder = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(jsonbOrder);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.length - b.length || (a < b ? 1 : -1)).map(([k, x]) => [k, jsonbOrder(x)]));
    return v;
  };
  it('S1 thresholds and flow read back from jsonb with their keys reordered still match; a changed value is refused', async () => {
    const base = cohortFixture();
    const first = await buildStudyCohort({ db: base.f.db, mode: 'long_run', log: () => undefined });
    const thresholds = first.prepare.thresholds as unknown as Record<string, unknown>;
    const flow = first.prepare.flow.toJSON();
    expect(JSON.stringify(jsonbOrder(thresholds))).not.toBe(JSON.stringify(thresholds));              // the reordering is real
    const reordered = cohortFixture({ s1Params: { thresholds: jsonbOrder(thresholds), flow: jsonbOrder(flow) } });
    await expect(buildStudyCohort({ db: reordered.f.db, mode: 'long_run', log: () => undefined })).resolves.toMatchObject({ s1: { id: S1 } });
    const badT = cohortFixture({ s1Params: { thresholds: jsonbOrder({ ...thresholds, dupMinBlock: Number(thresholds.dupMinBlock) + 1 }), flow: jsonbOrder(flow) } });
    await expect(buildStudyCohort({ db: badT.f.db, mode: 'long_run', log: () => undefined })).rejects.toThrow(/S1 thresholds differ/);
    const changedFlow = flow.map((r, n) => (n === 0 ? { ...r, remaining: r.remaining + 1 } : r));
    const badF = cohortFixture({ s1Params: { thresholds: jsonbOrder(thresholds), flow: jsonbOrder(changedFlow) } });
    await expect(buildStudyCohort({ db: badF.f.db, mode: 'long_run', log: () => undefined })).rejects.toThrow(/flow table .* differs/);
  });
});

describe('S3 output model of a stored run (owner decision 2026-12-08)', () => {
  it('a run with no recorded output_model is rebuilt with the frozen legacy S3 model; a recorded one is used as recorded', () => {
    expect(outputModelOfRun({}, S3_LEGACY_OUTPUT_MODEL)).toEqual({ thinking: 2500, perUnit: 70, wordsPerUnit: 20 });
    expect(outputModelOfRun({ output_model: { id: 'x', thinking: 9000, perUnit: 0, wordsPerUnit: 20 } }, S3_LEGACY_OUTPUT_MODEL))
      .toEqual({ thinking: 9000, perUnit: 0, wordsPerUnit: 20 });
  });
  it('a malformed recorded output_model is refused', () => {
    expect(() => outputModelOfRun({ output_model: { thinking: -1, perUnit: 0, wordsPerUnit: 20 } }, S3_LEGACY_OUTPUT_MODEL)).toThrow(/malformed/);
    expect(() => outputModelOfRun({ output_model: { thinking: 1, perUnit: 0, wordsPerUnit: 0 } }, S3_LEGACY_OUTPUT_MODEL)).toThrow(/malformed/);
  });
});
