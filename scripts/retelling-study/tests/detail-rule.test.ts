/**
 * The detail segment rule 'reassign-v1' (owner decision 2026-12-08) and the zero-spend re-parse run that applies it to the STORED raw responses
 * of an earlier S3 run. Synthetic transcripts and answers only; in-memory database; no network, no API (the client factory throws).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { DETAIL_RULE_DEFAULT, DETAIL_RULE_LEGACY, DETAIL_RULE_REASSIGN, detailSegmentRuleOfRun, S3_PROMPT_VERSION } from '../lib/config';
import { cancelRepair, collectRun, fetchRun, reparseRun, storeInputsOf, submitRun, type EngineCtx } from '../lib/engine';
import { sha256Hex, wordCount } from '../lib/hash';
import { normalize, prepareTranscript } from '../lib/quotes';
import { loadStagePrompt } from '../lib/rt-prompts';
import type { SnapshotRow } from '../lib/snapshot';
import { ensureStagePrompt } from '../lib/rt-prompts';
import { stageParams } from '../lib/stage-common';
import { planS3, s3FromRun } from '../s3/stage';
import { parseExtraction, type SegInfo } from '../s3/logic';
import { planS3Reparse, recordReparse, verifyReparse } from '../s3/reparse';
import { main as extractMain } from '../s3/extract';
import { fakeDb, world, type Row } from './fakes';
import { checkRow } from './rt-checks';

const MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const ENV = { RT_MODEL_SEGMENT: MODEL, RT_MODEL_ALIGN: MODEL };
const SNAP = 'rt-s0-20261207';
const S1 = 'rt-s1-20261207';
const PSHA = 'ab'.repeat(32);
const SHAFILE = path.join(mkdtempSync(path.join(os.tmpdir(), 'rt-pilot-')), 'pilot-sample.sha256');
writeFileSync(SHAFILE, `sha256: ${PSHA}\nseed: rt-pilot-v1\n`);

// ---- the transcript: six contiguous segments -----------------------------------------------------------------------------
const SENT = {
  a: 'Welcome to the show tell us about the night you nearly died.',                                                       // 0 INTERVIEWER NDE
  b: 'So the accident happened on a rainy night in March and I was taken to the hospital by ambulance.',                   // 1 EXPERIENCER BACKSTORY
  b2: 'My family had been waiting at home all evening for news.',                                                         // 2 EXPERIENCER BACKSTORY (adjacent, same type)
  c: 'The doctors said my heart stopped on the table and then I floated above my body.',                                  // 3 EXPERIENCER NDE
  d: 'Afterwards my life was never quite the same again for me and I was taken to the hospital by ambulance twice more.',  // 4 EXPERIENCER AFTER
  e: 'Thank you so much for sharing that with all of us today.',                                                          // 5 INTERVIEWER OTHER
};
const ORDER = ['a', 'b', 'b2', 'c', 'd', 'e'] as const;
const KINDS: Array<{ speaker: 'EXPERIENCER' | 'INTERVIEWER'; segment_type: 'NDE' | 'BACKSTORY' | 'AFTER' | 'OTHER' }> = [
  { speaker: 'INTERVIEWER', segment_type: 'NDE' }, { speaker: 'EXPERIENCER', segment_type: 'BACKSTORY' }, { speaker: 'EXPERIENCER', segment_type: 'BACKSTORY' },
  { speaker: 'EXPERIENCER', segment_type: 'NDE' }, { speaker: 'EXPERIENCER', segment_type: 'AFTER' }, { speaker: 'INTERVIEWER', segment_type: 'OTHER' },
];
const TEXT = ORDER.map((k) => SENT[k]).join(' ');
const NT = prepareTranscript(TEXT);
const words = (s: string) => s.replace(/[.,]/g, '').split(/\s+/);
const startQuote = (k: keyof typeof SENT) => words(SENT[k]).slice(0, 6).join(' ');
const endQuote = (k: keyof typeof SENT) => words(SENT[k]).slice(-6).join(' ');
const at = (q: string) => NT.normalized.indexOf(normalize(q));

/** The tiled spans of the six segments, as S3 sees them (ids 1..6, seq 0..5). */
const SEGS: SegInfo[] = ORDER.map((k, i) => ({
  id: i + 1, seq: i, ...KINDS[i], event_id: null, start: at(startQuote(k)),
  endExcl: i + 1 < ORDER.length ? at(startQuote(ORDER[i + 1])) : NT.normalized.length, start_quote: startQuote(k),
}));
const SCHEMA = loadStagePrompt('extract').schema;

type Det = { segment_seq: number; origin: string; detail_text: string; quote: string };
const det = (segment_seq: number, quote: string, origin = 'VOLUNTEERED'): Det => ({ segment_seq, origin, detail_text: `detail about ${quote.slice(0, 20)}`, quote });
const answer = (details: Det[], codes: unknown[] = []) => JSON.stringify({ details, telling_codes: codes });
const parse = (details: Det[], rule?: Parameters<typeof parseExtraction>[5], codes: unknown[] = []) => {
  const p = parseExtraction(answer(details, codes), 'end_turn', NT, SEGS, SCHEMA, rule);
  if (p.kind !== 'ok') throw new Error(p.error);
  return p;
};

const DETAILS: Det[] = [
  det(3, 'the accident happened on a rainy night in March'),                          // 0 named NDE, quote in BACKSTORY b (other type)
  det(1, 'The doctors said my heart stopped on the table'),                           // 1 named BACKSTORY, quote in NDE c (other type)
  det(1, 'my life was never quite the same again'),                                   // 2 quote in AFTER d: type not compared
  det(3, 'tell us about the night you nearly died', 'INTERVIEWER'),                   // 3 quote in the INTERVIEWER NDE span a, origin INTERVIEWER: fine
  det(3, 'tell us about the night you nearly died', 'VOLUNTEERED'),                   // 4 same quote, origin VOLUNTEERED: origin_speaker_mismatch
  det(3, 'waiting at home all evening for news The doctors said my heart'),           // 5 straddles the b2 / c boundary: stays rejected
  det(0, 'I floated above my body'),                                                  // 6 named a (NDE), quote in c (NDE, not adjacent)
  det(1, 'waiting at home all evening for news'),                                     // 7 named b, quote in b2 (BACKSTORY, adjacent, same type)
  det(3, 'then I floated above my body'),                                             // 8 inside the named segment: untouched
  det(3, 'I was taken to the hospital by ambulance'),                                 // 9 occurs in b AND d: ambiguous, stays rejected
  det(3, 'nothing like this sentence appears in the telling at all'),                 // 10 not in the transcript: quote_not_found
];

describe('parseExtraction: detail segment rule', () => {
  it('rules: legacy named-v1, default reassign-v1, none recorded = legacy, unknown throws', () => {
    expect(DETAIL_RULE_LEGACY).toBe('named-v1');
    expect(DETAIL_RULE_DEFAULT).toBe(DETAIL_RULE_REASSIGN);
    expect(detailSegmentRuleOfRun({})).toBe('named-v1');
    expect(detailSegmentRuleOfRun(null)).toBe('named-v1');
    expect(detailSegmentRuleOfRun({ detail_segment_rule: 'reassign-v1' })).toBe('reassign-v1');
    expect(() => detailSegmentRuleOfRun({ detail_segment_rule: 'reassign-v2' })).toThrow(/detail_segment_rule is unknown/);
    expect(() => detailSegmentRuleOfRun({ detail_segment_rule: 3 })).toThrow(/detail_segment_rule is unknown/);
  });

  it('legacy named-v1 (also the default of parseExtraction): every quote outside its named segment is quote_outside_segment', () => {
    for (const rule of [undefined, 'named-v1' as const]) {
      const d = parse(DETAILS, rule).details;
      expect(d.map((x) => x.error)).toEqual([
        // 3 and 6 name a segment of the other speaker than their origin: the old check order puts origin_speaker_mismatch first
        'quote_outside_segment', 'quote_outside_segment', 'quote_outside_segment', 'origin_speaker_mismatch', 'quote_outside_segment', 'quote_outside_segment',
        'origin_speaker_mismatch', 'quote_outside_segment', null, 'quote_outside_segment', 'quote_not_found',
      ]);
      expect(d.every((x) => x.reassigned_from_segment_id === undefined)).toBe(true);
      expect(d[0]).toMatchObject({ segment_id: 4, segment_type: 'NDE', quote_verified: true });          // the named segment, as before
    }
  });

  it('reassign-v1: a quote wholly inside exactly one other span is judged against THAT span', () => {
    const d = parse(DETAILS, 'reassign-v1').details;
    // 0: to the adjacent-or-not BACKSTORY segment b (other type than named): segment and type from b
    expect(d[0]).toMatchObject({ segment_id: 2, segment_type: 'BACKSTORY', valid: true, error: null, quote_verified: true, reassigned_from_segment_id: 4 });
    // 1: named BACKSTORY, found in the NDE segment c
    expect(d[1]).toMatchObject({ segment_id: 4, segment_type: 'NDE', valid: true, error: null, reassigned_from_segment_id: 2 });
    // 2: found in an AFTER span: type is re-evaluated -> segment_type_not_compared, segment_type null
    expect(d[2]).toMatchObject({ segment_id: 5, segment_type: null, valid: false, error: 'segment_type_not_compared', reassigned_from_segment_id: 2 });
    // 3: found in the interviewer's NDE span, origin INTERVIEWER: consistent, valid
    expect(d[3]).toMatchObject({ segment_id: 1, segment_type: 'NDE', valid: true, error: null, origin: 'INTERVIEWER', reassigned_from_segment_id: 4 });
    // 4: same quote claimed as the experiencer's (VOLUNTEERED): the origin / speaker check is made against the interviewer span
    expect(d[4]).toMatchObject({ segment_id: 1, segment_type: 'NDE', valid: false, error: 'origin_speaker_mismatch', reassigned_from_segment_id: 4 });
    // 5: straddles a boundary: stays rejected, still reported against the named segment
    expect(d[5]).toMatchObject({ segment_id: 4, valid: false, error: 'quote_outside_segment' });
    expect(d[5].reassigned_from_segment_id).toBeUndefined();
    // 6: named interviewer segment a, quote in the non-adjacent NDE span c: same type, valid (the named segment's speaker no longer matters)
    expect(d[6]).toMatchObject({ segment_id: 4, segment_type: 'NDE', valid: true, error: null, reassigned_from_segment_id: 1 });
    // 7: adjacent, same type
    expect(d[7]).toMatchObject({ segment_id: 3, segment_type: 'BACKSTORY', valid: true, error: null, reassigned_from_segment_id: 2 });
    // 8: inside its named segment: untouched
    expect(d[8]).toMatchObject({ segment_id: 4, valid: true, error: null });
    expect(d[8].reassigned_from_segment_id).toBeUndefined();
    // 9: the phrase occurs in two spans (b and d): ambiguous, stays rejected
    expect(d[9]).toMatchObject({ segment_id: 4, valid: false, error: 'quote_outside_segment' });
    // 10: not in the transcript: unchanged
    expect(d[10]).toMatchObject({ valid: false, error: 'quote_not_found' });
  });

  it('a quote that is in no span at all stays rejected (text before the first span / left out by the speaker rule)', () => {
    const [first, ...rest] = SEGS;
    const p = parseExtraction(answer([det(1, 'Welcome to the show tell us about the night')]), 'end_turn', NT, rest, SCHEMA, 'reassign-v1');
    expect(first.id).toBe(1);
    expect(p.kind === 'ok' && p.details[0]).toMatchObject({ valid: false, error: 'quote_outside_segment' });
  });

  it('telling codes are not affected: they never name a segment and already take the span that holds their quote', () => {
    const codes = [{ code: 'MEANING', term: null, text: 'floating felt like freedom', quote: 'I floated above my body' }];
    for (const rule of ['named-v1', 'reassign-v1'] as const) {
      const c = parse([det(3, 'then I floated above my body')], rule, codes).codes;
      expect(c[0]).toMatchObject({ segment_id: 4, valid: true, error: null });
    }
  });
});

// ---- stage level: the re-parse run --------------------------------------------------------------------------------------------------------

const SRC = 'rt-s3-pilot-20261207-t';
const NEW = 'rt-s3-pilot-20261207-r';
const VIDS = ['v1', 'v2'];

/** `exhausted`: the request of v2 was cut off at max_tokens and never retried (the retry allowance was used): its only response is a "retry" outcome with a stored not-retried marker row. */
async function fixture(opts: { exhausted?: boolean } = {}) {
  const snap: SnapshotRow[] = VIDS.map((video_id, i) => ({
    video_id, person_key: `profile:${video_id}`, person_code: 'P0001', transcript_column: 'subtitles_punctuated', transcript_sha256: sha256Hex(TEXT), word_count: wordCount(TEXT),
    upload_date: `2020-01-0${i + 1}T00:00:00Z`, created_at_source: '2020-01-01T00:00:00Z', title: null, channel_name: null, description: null, cutoff_ts: '2026-12-07T00:00:00Z',
  }));
  const s2p = loadStagePrompt('segment');
  const plan2 = { people: [{ person_code: 'P0001', group: '2' as const, videos: VIDS }] };
  let id = 1;
  const seg = (video_id: string, k: number): Row => {
    const key = ORDER[k];
    const sq = startQuote(key), eq = endQuote(key);
    return {
      id: id++, run_id: 'rt-s2-pilot-20261207', video_id, attempt: 1, seq: k, ...KINDS[k], event_id: k === 3 ? 'accident-1' : null, start_quote: sq, end_quote: eq,
      start_norm_offset: at(sq), end_norm_offset: at(eq), target_person_confident: true, valid: true, error: null,
    };
  };
  const f = fakeDb({
    ...world(VIDS.map((v) => ({ id: v, text: TEXT }))),
    rt_runs: [
      { id: SNAP, stage: 'S0', status: 'completed', params: { summary: { videos: snap.length } }, batch_ids: [] },
      { id: 'rt-s2-pilot-20261207', stage: 'S2', status: 'completed', model: MODEL, scope: 'pilot', batch_ids: ['msgbatch_1'], params: stageParams({ stage: 'S2', mode: 'pilot', prompt: s2p, maxTokens: 64000, effort: 'medium', snapshotRunId: SNAP, s1RunId: S1, plan: plan2, extra: { pilot_sample_sha256: PSHA } }) },
    ],
    rt_snapshot: snap.map((r) => ({ run_id: SNAP, ...r })),
    rt_segments: VIDS.flatMap((v) => ORDER.map((_, k) => seg(v, k))),
    rt_prompts: [], rt_raw_responses: [], rt_details: [],
  }, { validate: checkRow });
  const clientCalls: string[] = [];
  const logs: string[] = [];
  const ctx: EngineCtx = { db: f.db, makeClient: () => { clientCalls.push('makeClient'); throw new Error('no API in this test'); }, log: (l) => logs.push(l), now: () => new Date('2026-12-08T12:00:00Z'), sleep: async () => undefined, pollMs: 1 };

  // the SOURCE run, as the legacy rule recorded it: plan it (named-v1), store a completed run row, the raw responses and the rows the legacy parse writes
  const p = await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: SRC, detailRule: 'named-v1', promptVersion: 'v1' });   // the legacy source ran on extract-v1
  const { detail_segment_rule: _drop, ...legacyParams } = p.params;                       // a real old run records no detail_segment_rule
  f.tables.rt_runs.push({ id: SRC, stage: 'S3', scope: 'pilot', snapshot_run_id: SNAP, status: 'completed', model: MODEL, effort: 'medium', params: legacyParams, estimate: { fingerprint: 'x' }, estimated_cost_usd: 0.3, budget_usd: 1, batch_ids: ['msgbatch_9'], actual_cost_usd: 0.3 });
  const body = answer(DETAILS, [{ code: 'MEANING', term: null, text: 'floating felt like freedom', quote: 'I floated above my body' }]);
  VIDS.forEach((v, i) => f.tables.rt_raw_responses.push({
    id: i + 1, run_id: SRC, custom_id: `${SRC}_${v}_s3_1`, attempt: 1, batch_id: 'msgbatch_9', model: MODEL, model_version: `${MODEL}-20261101`, result_type: 'succeeded', request: {},
    response: { id: 'msg', type: 'message', role: 'assistant', model: MODEL, stop_reason: opts.exhausted && v === 'v2' ? 'max_tokens' : 'end_turn', content: [{ type: 'text', text: opts.exhausted && v === 'v2' ? '{"details": [' : body }], usage: { input_tokens: 4000, output_tokens: 600 } },
    input_tokens: 4000, output_tokens: 600,
  }));
  await ensureStagePrompt(f.db, loadStagePrompt('extract', 'v1'));
  const srcRun = (await fetchRun(f.db, SRC))!;
  const srcDef = await s3FromRun(ctx, srcRun);
  for (const input of await storeInputsOf(f.db, SRC, null)) await srcDef.store(input);
  if (opts.exhausted) await srcDef.store({ key: 'v2', attempt: 1, rawId: 2, modelVersion: `${MODEL}-20261101`, message: null, failure: 'retry_allowance_exhausted' });      // what markNotRetried writes
  await srcDef.finalize!();
  f.ops.length = 0;
  return { f, ctx, logs, clientCalls, srcRun };
}

const srcOf = (f: { tables: Record<string, Row[]> }) => f.tables.rt_runs.find((r) => r.id === SRC) as never;
const detailsOf = (f: { tables: Record<string, Row[]> }, run: string) => f.tables.rt_details.filter((r) => r.run_id === run);

describe('re-parse run (zero API spend)', () => {
  it('the source run (no detail_segment_rule recorded) is rebuilt with the legacy rule; its rows are the legacy ones', async () => {
    const { f, ctx, srcRun } = await fixture();
    expect(srcRun.params.detail_segment_rule).toBeUndefined();
    expect((await s3FromRun(ctx, srcRun)).parseFor).toBeTypeOf('function');
    const rows = detailsOf(f, SRC).filter((r) => r.row_kind === 'detail' && r.video_id === 'v1');
    expect(rows.filter((r) => r.valid)).toHaveLength(1);                                    // only the untouched detail 8 is valid under named-v1
    expect(rows.filter((r) => r.error === 'quote_outside_segment').length).toBeGreaterThan(5);
  });

  it('plans a re-parse: copies plan / hashes / span rule, records the rule, the source and every reassignment; no API call, nothing written', async () => {
    const { f, ctx, clientCalls, srcRun } = await fixture();
    const r = await planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE });
    expect(r.def.runId).toBe(NEW);
    expect(r.params).toMatchObject({
      detail_segment_rule: 'reassign-v1', span_rule: 'tiled-v1', plan_sha256: srcRun.params.plan_sha256, pilot_sample_sha256: PSHA,
      upstream_run_id: 'rt-s2-pilot-20261207', mode: 'pilot', snapshot_run_id: SNAP,
    });
    expect(r.params.plan).toEqual(srcRun.params.plan);
    // per video 7 of the 11 details are reassigned (0, 1, 2, 3, 4, 6, 7); 5 of them become valid (0, 1, 3, 6, 7); 5 and 9 stay quote_outside_segment
    const reparse = r.params.reparse_of as Record<string, unknown>;
    expect(reparse).toMatchObject({ run_id: SRC, source_detail_segment_rule: 'named-v1', raw_responses: 2, api_calls: 0, cost_usd: 0, reassigned: 14, details: 22, valid_before: 2, valid_after: 12, reassigned_valid: 10 });
    expect(reparse.quote_outside_segment_before).toBe(2 * 7);
    expect(reparse.still_quote_outside_segment).toBe(2 * 2);
    const list = r.params.reassigned_details as Array<[string, number, number, number]>;
    expect(list).toHaveLength(14);
    expect(list.filter((x) => x[0] === 'v1')[0]).toEqual(['v1', 0, 4, 2]);                  // detail 0: model named segment id 4, the quote lies in segment id 2
    expect(clientCalls).toEqual([]);
    expect(f.ops.filter((o) => o.op !== 'select')).toEqual([]);                              // planning writes nothing
    expect(r.notes.join('\n')).toMatch(/reproduces its \d+ stored rows that came from a response exactly/);
  });

  it('prompt version: a new S3 plan uses extract-v2 and records it; a v1 source, its rebuild and its re-parse keep extract-v1 (hash and version recorded)', async () => {
    const { ctx, srcRun } = await fixture();
    const v1 = loadStagePrompt('extract', 'v1'), v2 = loadStagePrompt('extract', 'v2');
    expect(S3_PROMPT_VERSION).toBe('v2');
    expect(v1.sha256).not.toBe(v2.sha256);
    // the source run was planned explicitly on v1 and records it
    expect(srcRun.params.prompt).toEqual({ name: 'extract', version: 'v1', sha256: v1.sha256 });
    // a NEW plan with no prompt option is on v2 and records name, version and hash
    const fresh = await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: 'rt-s3-pilot-v2test' });
    expect(fresh.params.prompt).toEqual({ name: 'extract', version: 'v2', sha256: v2.sha256 });
    expect(fresh.params.output_model).toEqual({ id: 's3-length-v2', thinking: 2500, perUnit: 70, wordsPerUnit: 8 });      // the denser v2 output model is recorded with it
    expect(srcRun.params.output_model).toEqual({ id: 's3-length-v1', thinking: 2500, perUnit: 70, wordsPerUnit: 20 });   // the v1 source keeps its own
    expect((fresh.def as { prompt: { sha256: string } }).prompt.sha256).toBe(v2.sha256);
    // rebuilding the v1 run from its stored row (resume / collect) loads v1, not the current default
    expect((await s3FromRun(ctx, srcRun)).prompt.sha256).toBe(v1.sha256);
    // the re-parse copies the source's prompt record and rebuilds with v1
    const r = await planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE });
    expect(r.params.prompt).toEqual({ name: 'extract', version: 'v1', sha256: v1.sha256 });
    expect(r.def.prompt.sha256).toBe(v1.sha256);
    // a run recorded with v2 is rebuilt with v2
    expect((await s3FromRun(ctx, { ...srcRun, params: { ...srcRun.params, prompt: fresh.params.prompt } })).prompt.sha256).toBe(v2.sha256);
    // a recorded hash that no longer matches the file is refused
    await expect(s3FromRun(ctx, { ...srcRun, params: { ...srcRun.params, prompt: { name: 'extract', version: 'v2', sha256: v1.sha256 } } })).rejects.toThrow(/never edited in place/);
  });

  it('records the run at $0, writes the rows from the stored raw responses (no API, FK to the SOURCE raw rows), then completes; idempotent and resumable', async () => {
    const { f, ctx, clientCalls, logs } = await fixture();
    const planned = await planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE });
    expect(await recordReparse(ctx, planned, { script: 't', gitSha: null })).toBe('inserted');
    expect(await recordReparse(ctx, planned, { script: 't', gitSha: null })).toBe('same');
    const rec = (await fetchRun(f.db, NEW))!;
    expect(rec).toMatchObject({ stage: 'S3', status: 'estimated', model: MODEL, estimated_cost_usd: 0, budget_usd: 0, batch_ids: [] });
    expect(rec.params.detail_segment_rule).toBe('reassign-v1');
    // a different plan under the same id is refused
    await expect(recordReparse(ctx, { ...planned, params: { ...planned.params, reassigned_details: [] } }, { script: 't', gitSha: null })).rejects.toThrow(/already recorded with a different re-parse/);

    const source = (await fetchRun(f.db, SRC))!;
    const def = await s3FromRun(ctx, rec);                                                  // rebuilt from the stored row, as --resume does
    const rawBefore = f.tables.rt_raw_responses.length;
    f.ops.length = 0;                                                                       // only what the re-parse itself writes
    const res = await reparseRun(ctx, def, source, rec);
    expect(res.status).toBe('completed');
    expect(clientCalls).toEqual([]);
    expect(f.tables.rt_raw_responses).toHaveLength(rawBefore);                              // no raw response is copied or written
    expect(f.ops.filter((o) => o.op === 'insert').every((o) => o.table === 'rt_details')).toBe(true);
    expect(f.ops.filter((o) => o.op === 'update').every((o) => o.table === 'rt_runs')).toBe(true);
    const done = (await fetchRun(f.db, NEW))!;
    expect(done).toMatchObject({ status: 'completed', actual_cost_usd: 0 });
    expect(done.actual_usage).toMatchObject({ reparsed_from: SRC, api_calls: 0, cost_usd: 0, responses_parsed: 2 });
    // rows: same shape as the source's, new rule's verdicts, raw_response_id of the source's responses
    const rows = detailsOf(f, NEW).filter((r) => r.row_kind === 'detail' && r.video_id === 'v1');
    expect(rows).toHaveLength(11);
    expect(rows.every((r) => [1, 2].includes(r.raw_response_id as number))).toBe(true);
    expect(rows.filter((r) => r.valid)).toHaveLength(6);                                    // detail 8 as before, plus the reassigned 0, 1, 3, 6, 7
    const bySeq = new Map(rows.map((r) => [r.seq, r]));
    expect(bySeq.get(0)).toMatchObject({ segment_id: 2, segment_type: 'BACKSTORY', valid: true });
    expect(bySeq.get(2)).toMatchObject({ valid: false, error: 'segment_type_not_compared', segment_type: null });
    expect(bySeq.get(4)).toMatchObject({ valid: false, error: 'origin_speaker_mismatch' });
    expect(bySeq.get(5)).toMatchObject({ valid: false, error: 'quote_outside_segment' });
    // SET_PIECE (by code) is written for the new run too, from the same spans
    expect(detailsOf(f, NEW).some((r) => r.telling_code === 'SET_PIECE')).toBe(detailsOf(f, SRC).some((r) => r.telling_code === 'SET_PIECE'));
    expect(logs.join('\n')).toMatch(/stored \d+ rows from 2 of 2 responses of rt-s3-pilot-20261207-t/);
    // the source run and its rows are untouched
    expect(detailsOf(f, SRC).filter((r) => r.valid && r.row_kind === 'detail' && r.video_id === 'v1')).toHaveLength(1);
    expect((await fetchRun(f.db, SRC))!.status).toBe('completed');
    // idempotent: a second call writes nothing
    const n = f.tables.rt_details.length;
    expect((await reparseRun(ctx, def, source, done)).status).toBe('completed');
    expect(f.tables.rt_details).toHaveLength(n);
  });

  it('a source with a NOT-RETRIED request (allowance exhausted): the failure row is copied for it, the run completes, and the estimate notices nothing missing', async () => {
    const w = await fixture({ exhausted: true });
    const { f, ctx } = w;
    expect((await storeInputsOf(f.db, SRC, null)).map((x) => x.key)).toEqual(['v1']);          // the retry-outcome response alone is not a parsable input
    const planned = await planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE });
    expect(planned.preview.responses).toBe(2);                                                   // v1's answer + v2's copied failure
    expect(planned.params.reparse_of).toMatchObject({ raw_responses: 2, details: 11, reassigned: 7 });
    await recordReparse(ctx, planned, { script: 't', gitSha: null });
    const rec = (await fetchRun(f.db, NEW))!;
    const res = await reparseRun(ctx, await s3FromRun(ctx, rec), (await fetchRun(f.db, SRC))!, rec, { verify: () => verifyReparse(ctx, planned.def, srcOf(f), rec) });
    expect(res).toMatchObject({ status: 'completed', responses: 2 });
    const marker = detailsOf(f, NEW).filter((r) => r.video_id === 'v2' && r.row_kind === 'detail');
    expect(marker).toHaveLength(1);
    expect(marker[0]).toMatchObject({ valid: false, error: 'retry_allowance_exhausted', raw_response_id: 2, attempt: 1, seq: 0 });
    const old = detailsOf(f, SRC).filter((r) => r.video_id === 'v2' && r.row_kind === 'detail');
    expect(old).toHaveLength(1);
    expect(old[0]).toMatchObject({ valid: false, error: 'retry_allowance_exhausted', raw_response_id: 2, attempt: 1 });
    expect((await fetchRun(f.db, NEW))!.status).toBe('completed');
  });

  it('a stored source row on a response that is neither a final answer nor a not-retried marker is refused at --estimate (symmetric check)', async () => {
    const { f, ctx } = await fixture({ exhausted: true });
    f.tables.rt_details.find((r) => r.run_id === SRC && r.video_id === 'v2' && r.row_kind === 'detail')!.error = 'something_else';
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE })).rejects.toThrow(/neither a parsable final answer nor a not-retried marker/);
  });

  it('the reproduction check compares segment_type, quote_verified, origin, telling_code, term, detail_text and quote as well', async () => {
    for (const [col, val] of [['segment_type', 'BACKSTORY'], ['quote_verified', false], ['origin', 'SPECIFIC_Q'], ['detail_text', 'changed'], ['quote', 'changed quote here now ok'], ['attempt', 2]] as const) {
      const { f, ctx } = await fixture();
      const row = f.tables.rt_details.find((r) => r.run_id === SRC && r.video_id === 'v1' && r.row_kind === 'detail' && r.seq === 8)!;
      row[col] = val;
      await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE }), col).rejects.toThrow(/does not reproduce its \d+ stored rows .*segment_type.*telling_code.*term.*detail_text.*quote/);
    }
    const { f, ctx } = await fixture();
    f.tables.rt_details.find((r) => r.run_id === SRC && r.row_kind === 'telling_code' && r.telling_code === 'MEANING')!.telling_code = 'CERTAINTY';
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE })).rejects.toThrow(/does not reproduce/);
  });

  it('completion checks the parse against what --estimate recorded: a changed reassigned list or count leaves the run "collecting"; fixing it lets --resume finish', async () => {
    const { f, ctx } = await fixture();
    const planned = await planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE });
    await recordReparse(ctx, planned, { script: 't', gitSha: null });
    const row = f.tables.rt_runs.find((r) => r.id === NEW)!;
    const good = JSON.parse(JSON.stringify(row.params));
    const attempt = async () => {
      const rec = (await fetchRun(f.db, NEW))!;
      const def = await s3FromRun(ctx, rec);
      return reparseRun(ctx, def, (await fetchRun(f.db, SRC))!, rec, { verify: () => verifyReparse(ctx, def as never, srcOf(f), rec) });
    };
    (row.params as Record<string, any>).reassigned_details = (row.params as Record<string, any>).reassigned_details.slice(1);
    await expect(attempt()).rejects.toThrow(/does not match what its estimate recorded: the reassigned list differs/);
    expect((await fetchRun(f.db, NEW))!.status).toBe('collecting');
    (row.params as Record<string, any>).reassigned_details = good.reassigned_details;
    (row.params as Record<string, any>).reparse_of = { ...good.reparse_of, reassigned: good.reparse_of.reassigned + 1 };
    await expect(attempt()).rejects.toThrow(/the counts differ from params\.reparse_of/);
    expect((await fetchRun(f.db, NEW))!.status).toBe('collecting');
    (row.params as Record<string, any>).reparse_of = good.reparse_of;
    expect((await attempt()).status).toBe('completed');                                          // the rows written meanwhile are kept; nothing is duplicated
    const cells = detailsOf(f, NEW).map((r) => `${r.video_id}|${r.row_kind}|${r.seq}|${r.attempt}`);
    expect(new Set(cells).size).toBe(cells.length);
  });

  it('resumes after a crash: a run left "collecting" with the rows of one response finishes without duplicating them', async () => {
    const { f, ctx } = await fixture();
    const planned = await planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE });
    await recordReparse(ctx, planned, { script: 't', gitSha: null });
    const rec = (await fetchRun(f.db, NEW))!;
    const def = await s3FromRun(ctx, rec);
    const inputs = await storeInputsOf(f.db, SRC, null);
    await def.store(inputs[0]);                                                              // first response written ...
    f.tables.rt_runs.find((r) => r.id === NEW)!.status = 'collecting';                       // ... then the crash marker was left behind
    const source = (await fetchRun(f.db, SRC))!;
    const res = await reparseRun(ctx, def, source, (await fetchRun(f.db, NEW))!);
    expect(res.status).toBe('completed');
    expect(detailsOf(f, NEW).filter((r) => r.row_kind === 'detail')).toHaveLength(22);
    const cells = detailsOf(f, NEW).map((r) => `${r.video_id}|${r.row_kind}|${r.seq}|${r.attempt}`);
    expect(new Set(cells).size).toBe(cells.length);
  });

  it('refuses: same id as source, already-reassign source, a re-parse as source, pilot without the sha record, another sample, unknown rule, a source that is not reproduced', async () => {
    const { f, ctx } = await fixture();
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: SRC, sourceRunId: SRC, pilotShaFile: SHAFILE })).rejects.toThrow(/own run id/);
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC })).rejects.toThrow(/needs the committed pilot-sample\.sha256/);
    const other = path.join(mkdtempSync(path.join(os.tmpdir(), 'rt-pilot-')), 'pilot-sample.sha256');
    writeFileSync(other, `sha256: ${'cd'.repeat(32)}\nseed: rt-pilot-v1\n`);
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: other })).rejects.toThrow(/not the committed/);
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE, detailRule: 'bogus' as never })).rejects.toThrow(/detail_segment_rule is unknown/);
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE, detailRule: 'named-v1' })).rejects.toThrow(/already used detail segment rule named-v1/);
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: 'nope', pilotShaFile: SHAFILE })).rejects.toThrow(/not recorded in rt_runs/);
    await expect(planS3Reparse(ctx, { mode: 'full', runId: NEW, sourceRunId: SRC })).rejects.toThrow(/is mode pilot, not full/);
    // a source whose stored rows the legacy parse does not reproduce (e.g. a row was changed) is refused
    const row = f.tables.rt_details.find((r) => r.run_id === SRC && r.row_kind === 'detail' && r.valid === true)!;
    row.valid = false;
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE })).rejects.toThrow(/does not reproduce its \d+ stored rows/);
    row.valid = true;
    // a re-parse cannot be the source of another
    const planned = await planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE });
    f.tables.rt_runs.push({ id: NEW, stage: 'S3', scope: 'pilot', snapshot_run_id: SNAP, status: 'completed', model: MODEL, effort: 'medium', params: planned.params, estimate: null, estimated_cost_usd: 0, budget_usd: 0, batch_ids: [] });
    await expect(planS3Reparse(ctx, { mode: 'pilot', runId: 'rt-s3-x', sourceRunId: NEW, pilotShaFile: SHAFILE })).rejects.toThrow(/is itself a re-parse/);
  });

  it('a new S3 plan records reassign-v1 by default; an explicit legacy rule is recorded as such; an unknown one throws; S3 from a stored run with the rule uses it', async () => {
    const { ctx } = await fixture();
    expect((await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: 'rt-s3-new' })).params.detail_segment_rule).toBe('reassign-v1');
    expect((await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: 'rt-s3-new', detailRule: 'named-v1' })).params.detail_segment_rule).toBe('named-v1');
    await expect(planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, detailRule: 'x' as never })).rejects.toThrow(/detail_segment_rule is unknown/);
  });

  it('S4 does not depend on the detail rule: it follows its upstream S3 run for the span rule only (the re-parse copies span_rule and the plan)', async () => {
    const { f, ctx } = await fixture();
    const planned = await planS3Reparse(ctx, { mode: 'pilot', runId: NEW, sourceRunId: SRC, pilotShaFile: SHAFILE });
    await recordReparse(ctx, planned, { script: 't', gitSha: null });
    const rec = (await fetchRun(f.db, NEW))!;
    await reparseRun(ctx, await s3FromRun(ctx, rec), (await fetchRun(f.db, SRC))!, rec);
    const { planS4 } = await import('../s4/stage');
    const p4 = await planS4(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE, runId: 'rt-s4-pilot-20261207-r', s3RunId: NEW , promptVersion: 'v1' });
    expect(p4.params).toMatchObject({ span_rule: 'tiled-v1', upstream_run_id: NEW, pilot_sample_sha256: PSHA });
    expect(p4.params.detail_segment_rule).toBeUndefined();
  });
});

describe('CLI: --reparse-from', () => {
  const argv = (extra: string[]) => ['--pilot', '--reparse-from', SRC, '--run-id', NEW, ...extra];
  const run = async (extra: string[], w: Awaited<ReturnType<typeof fixture>>, o: { root?: string } = {}) => {
    const lines: string[] = [];
    const root = o.root ?? mkdtempSync(path.join(os.tmpdir(), 'rt-root-'));
    if (!o.root) { const dir = path.join(root, 'research/retelling-study/results'); mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, 'pilot-sample.sha256'), `sha256: ${PSHA}\nseed: rt-pilot-v1\n`); }
    await extractMain(argv(extra), { db: w.f.db, makeClient: w.ctx.makeClient, log: (l) => lines.push(l), now: w.ctx.now, sleep: w.ctx.sleep, env: {}, repoRoot: root });
    return lines.join('\n');
  };

  it('--estimate --dry-run writes nothing; --estimate records the $0 run; --resume writes the rows; no API client is ever created and no model env is needed', async () => {
    const w = await fixture();
    const dry = await run(['--estimate', '--dry-run'], w);
    expect(dry).toMatch(/no API call, cost \$0/);
    expect(dry).toMatch(/DRY RUN: nothing was written/);
    expect(await fetchRun(w.f.db, NEW)).toBeNull();
    const est = await run(['--estimate'], w);
    expect(est).toMatch(/recorded rt_runs rt-s3-pilot-20261207-r \(status 'estimated', cost \$0\)/);
    expect(est).toMatch(/To write the rows: s3\/extract\.ts --pilot --reparse-from rt-s3-pilot-20261207-t --resume --run-id rt-s3-pilot-20261207-r/);
    expect(await run(['--estimate'], w)).toMatch(/already records exactly this re-parse; nothing written/);
    const done = await run(['--resume'], w);
    expect(done).toMatch(/status completed; 2 stored responses of rt-s3-pilot-20261207-t parsed, \d+ rows written; no API call, cost \$0/);
    expect((await fetchRun(w.f.db, NEW))!.status).toBe('completed');
    expect(w.clientCalls).toEqual([]);
    expect(await run(['--resume'], w)).toMatch(/already completed/);
  });

  it('on a re-parse run every other action is refused: plain --resume, --submit, --estimate, collecting, repair; the run is untouched', async () => {
    const w = await fixture();
    await run(['--estimate'], w);
    const plain = (extra: string[]) => extractMain(['--pilot', '--run-id', NEW, ...extra], { db: w.f.db, makeClient: w.ctx.makeClient, log: () => undefined, env: { RT_MODEL_SEGMENT: MODEL }, repoRoot: mkdtempSync(path.join(os.tmpdir(), 'rt-root-')) });
    await expect(plain(['--resume'])).rejects.toThrow(/is a re-parse of rt-s3-pilot-20261207-t: s3\/extract\.ts resume is refused; only --reparse-from rt-s3-pilot-20261207-t --estimate \/ --resume apply/);
    await expect(plain(['--submit', '--budget-usd', '5'])).rejects.toThrow(/is a re-parse of rt-s3-pilot-20261207-t/);
    await expect(plain(['--estimate', '--dry-run'])).rejects.toThrow(/is a re-parse of rt-s3-pilot-20261207-t/);
    await expect(plain(['--void-pending', 'x'])).rejects.toThrow(/is a re-parse of/);
    const rec = (await fetchRun(w.f.db, NEW))!;
    const def = await s3FromRun(w.ctx, rec);
    await expect(collectRun(w.ctx, def, rec, { noWait: true })).rejects.toThrow(/is a re-parse of/);
    await expect(submitRun(w.ctx, def, rec, { budgetUsd: 1 })).rejects.toThrow(/is a re-parse of/);
    await expect(cancelRepair(w.ctx, rec)).rejects.toThrow(/is a re-parse of/);
    expect((await fetchRun(w.f.db, NEW))!.status).toBe('estimated');
    expect(w.clientCalls).toEqual([]);
  });

  it('refuses what a re-parse must not do', async () => {
    const w = await fixture();
    const root = mkdtempSync(path.join(os.tmpdir(), 'rt-root-'));
    mkdirSync(path.join(root, 'research/retelling-study/results'), { recursive: true });
    writeFileSync(path.join(root, 'research/retelling-study/results/pilot-sample.sha256'), `sha256: ${PSHA}\nseed: rt-pilot-v1\n`);
    await expect(run(['--submit'], w, { root })).rejects.toThrow(/--estimate or --resume only/);
    await expect(run(['--estimate', '--budget-usd', '5'], w, { root })).rejects.toThrow(/spends nothing/);
    await expect(extractMain(['--pilot', '--reparse-from', SRC, '--estimate'], { db: w.f.db, makeClient: w.ctx.makeClient, log: () => undefined, env: {}, repoRoot: root })).rejects.toThrow(/needs an explicit --run-id/);
    await expect(extractMain(['--long-run', '--reparse-from', SRC, '--run-id', NEW, '--estimate'], { db: w.f.db, makeClient: w.ctx.makeClient, log: () => undefined, env: {}, repoRoot: root })).rejects.toThrow(/--pilot or --full/);
    await expect(run(['--resume'], w, { root })).rejects.toThrow(/run --reparse-from .* --estimate first/);
    expect(w.clientCalls).toEqual([]);
  });
});
