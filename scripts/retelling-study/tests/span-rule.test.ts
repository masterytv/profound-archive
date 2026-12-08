/**
 * The tiled span rule (owner decision 2026-12-08, PROTOCOL 13) and its reproducibility mechanism: `params.span_rule`.
 * Synthetic rows and transcripts only; in-memory database; no network, no API.
 */
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { SPAN_RULE_DEFAULT, SPAN_RULE_LEGACY, SPAN_RULE_TILED, spanRuleOfRun } from '../lib/config';
import type { EngineCtx, RunRow } from '../lib/engine';
import { sha256Hex, wordCount } from '../lib/hash';
import { normalize, prepareTranscript } from '../lib/quotes';
import { loadStagePrompt } from '../lib/rt-prompts';
import { stageParams } from '../lib/stage-common';
import type { SnapshotRow } from '../lib/snapshot';
import type { StoredSegment } from '../s2/logic';
import { planS3, s3FromRun, segInfos, tiledSpans, END_QUOTE_ONLY_ERRORS } from '../s3/stage';
import { experiencerSpans, s4FromRun } from '../s4/stage';
import { fakeDb, world, type Row } from './fakes';

const MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const ENV = { RT_MODEL_SEGMENT: MODEL, RT_MODEL_ALIGN: MODEL };

/** A stored S2 row with just the fields the span rule reads; start / end offsets are given directly. */
let nextId = 1;
const row = (o: Partial<StoredSegment> & { seq: number }): StoredSegment => ({
  video_id: 'v', attempt: 1, id: nextId++, speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: null,
  start_quote: 'some start quote here now', end_quote: 'some end quote here now', start_norm_offset: 0, end_norm_offset: 0,
  target_person_confident: true, valid: true, error: null, ...o,
});
const spans = (rows: StoredSegment[], len = 1000) => segInfos(rows, SPAN_RULE_TILED, len).map((s) => [s.seq, s.start, s.endExcl]);

describe('segInfos, tiled-v1', () => {
  it('fills the gaps: a span runs to the START of the next span, not to its own end quote', () => {
    const rows = [
      row({ seq: 0, start_norm_offset: 10, end_norm_offset: 30, end_quote: 'twenty chars of end' }),     // end quote would give 49: legacy leaves 49..100 uncovered
      row({ seq: 1, start_norm_offset: 100, end_norm_offset: 150, end_quote: 'end quote of the second' }),
    ];
    expect(spans(rows, 400)).toEqual([[0, 10, 100], [1, 100, 400]]);
    expect(segInfos(rows, SPAN_RULE_LEGACY).map((s) => [s.start, s.endExcl])).toEqual([[10, 30 + normalize('twenty chars of end').length], [100, 150 + normalize('end quote of the second').length]]);
  });
  it('rows with only an END-quote problem still start a span (and keep id, speaker, type, event)', () => {
    const rows = [
      row({ seq: 0, start_norm_offset: 0, end_norm_offset: 5 }),
      row({ seq: 1, start_norm_offset: 40, end_norm_offset: null, end_quote: 'too short', valid: false, error: 'end_quote_too_short', speaker: 'INTERVIEWER', segment_type: 'OTHER', event_id: 'ev-1' }),
      row({ seq: 2, start_norm_offset: 80, end_norm_offset: null, valid: false, error: 'end_quote_not_found' }),
      row({ seq: 3, start_norm_offset: 120, end_norm_offset: 20, valid: false, error: 'end_quote_before_start' }),
    ];
    expect(spans(rows, 200)).toEqual([[0, 0, 40], [1, 40, 80], [2, 80, 120], [3, 120, 200]]);
    const s1 = segInfos(rows, SPAN_RULE_TILED, 200)[1];
    expect(s1).toMatchObject({ id: rows[1].id, speaker: 'INTERVIEWER', segment_type: 'OTHER', event_id: 'ev-1', start_quote: 'some start quote here now' });
    expect([...END_QUOTE_ONLY_ERRORS].sort()).toEqual(['end_quote_before_start', 'end_quote_empty', 'end_quote_not_found', 'end_quote_too_short']);
  });
  it('rows with a START-quote problem (or any other error) start no span: their text joins the preceding span', () => {
    const rows = [
      row({ seq: 0, start_norm_offset: 0 }),
      row({ seq: 1, start_norm_offset: null, end_norm_offset: null, valid: false, error: 'start_quote_not_found' }),
      row({ seq: 2, start_norm_offset: null, valid: false, error: 'start_quote_too_short' }),
      row({ seq: 3, start_norm_offset: 55, valid: false, error: 'start_quote_out_of_order' }),      // has an offset, but is out of order: no span start
      row({ seq: 4, start_norm_offset: 70, valid: false, error: 'bad_event_id' }),
      row({ seq: 5, start_norm_offset: 90 }),
    ];
    expect(spans(rows, 300)).toEqual([[0, 0, 90], [5, 90, 300]]);
  });
  it('text before the first start belongs to no span; the last span ends at the normalised transcript length', () => {
    const rows = [row({ seq: 0, start_norm_offset: null, valid: false, error: 'start_quote_not_found' }), row({ seq: 1, start_norm_offset: 25 })];
    expect(spans(rows, 77)).toEqual([[1, 25, 77]]);
    expect(spans([row({ seq: 0, start_norm_offset: 25 })], 25)).toEqual([[0, 25, 25]]);
  });
  it('out-of-order start offsets (a repeated phrase matched earlier): a row not after the previous start starts no span; result sorted by seq', () => {
    const rows = [
      row({ seq: 2, start_norm_offset: 200 }),                                  // given out of order on purpose
      row({ seq: 0, start_norm_offset: 10 }),
      row({ seq: 1, start_norm_offset: 150, valid: false, error: 'end_quote_not_found' }),
      row({ seq: 3, start_norm_offset: 120 }),                                  // before seq 2's start: skipped
      row({ seq: 4, start_norm_offset: 200 }),                                  // equal to seq 2's start: skipped
      row({ seq: 5, start_norm_offset: 260 }),
    ];
    expect(spans(rows, 300)).toEqual([[0, 10, 150], [1, 150, 200], [2, 200, 260], [5, 260, 300]]);
  });
  it('uses the final attempt only, and rows without speaker or segment type never start a span', () => {
    const rows = [
      row({ seq: 0, attempt: 1, start_norm_offset: 0 }), row({ seq: 1, attempt: 1, start_norm_offset: 50 }),
      row({ seq: 0, attempt: 2, start_norm_offset: 5 }),
      row({ seq: 1, attempt: 2, start_norm_offset: 60, speaker: null, valid: false, error: 'narrated_reading' }),
    ];
    expect(spans(rows, 100)).toEqual([[0, 5, 100]]);
    expect(segInfos([], SPAN_RULE_TILED, 100)).toEqual([]);
  });
  it('needs the transcript length (refuses without it) and refuses a start beyond it', () => {
    expect(() => segInfos([row({ seq: 0 })], SPAN_RULE_TILED)).toThrow(/needs the length of the normalised transcript/);
    expect(() => segInfos([row({ seq: 0, start_norm_offset: 500 })], SPAN_RULE_TILED, 100)).toThrow(/after the end of the normalised transcript/);
    expect(() => segInfos([row({ seq: 0 })], 'nope' as never, 100)).toThrow(/unknown span rule/);
  });
  it('B1: an end-error row whose start offset lies BEFORE the S2 cursor (S2 found it by its out-of-order fallback) starts no span', () => {
    // valid A is [100, 400): the end quote has 17 normalised characters, at offset 383. B's start phrase occurs only at 250 (inside A), so S2 stored
    // end_quote_too_short (assigned before start_quote_out_of_order) together with the out-of-order offset 250.
    const endQuote = 'abcde fghij klmno';
    const rows = [
      row({ seq: 0, start_norm_offset: 100, end_quote: endQuote, end_norm_offset: 383 }),
      row({ seq: 1, start_norm_offset: 250, end_norm_offset: null, valid: false, error: 'end_quote_too_short' }),
    ];
    expect(spans(rows, 1000)).toEqual([[0, 100, 1000]]);
    expect(tiledSpans(rows, 1000).stats).toMatchObject({ spans: 1, behindCursor: 1 });
    // the same row AT or after the cursor is in order and starts a span
    for (const at of [400, 650]) {
      const ok = [rows[0], row({ seq: 1, start_norm_offset: at, end_norm_offset: null, valid: false, error: 'end_quote_too_short' })];
      expect(spans(ok, 1000)).toEqual([[0, 100, at], [1, at, 1000]]);
    }
  });
  it('the S2 cursor moves only on VALID rows (an end-error row does not move it), and not on bad_event_id rows', () => {
    const q = 'abcde fghij klmno';                                                           // 17 normalised characters
    const rows = [
      row({ seq: 0, start_norm_offset: 0, end_quote: q, end_norm_offset: 83 }),                                       // valid, cursor -> 100
      row({ seq: 1, start_norm_offset: 150, end_norm_offset: null, valid: false, error: 'end_quote_not_found' }),     // end error: cursor stays 100
      row({ seq: 2, start_norm_offset: 120, valid: false, error: 'bad_event_id', end_quote: q, end_norm_offset: 400 }),  // not valid: no span, cursor stays
      row({ seq: 3, start_norm_offset: 110, end_norm_offset: null, valid: false, error: 'end_quote_empty' }),         // 110 >= cursor 100, but not after kept start 150
    ];
    expect(spans(rows, 500)).toEqual([[0, 0, 150], [1, 150, 500]]);
    expect(tiledSpans(rows, 500).stats).toMatchObject({ behindCursor: 0, notAfterPrevious: 1 });
  });
  it('S2 collision: a later VALID row that starts at or before a preceding end-error row wins; the end-error row is dropped (possible, because an end-error row does not move the cursor)', () => {
    const q = 'abcde fghij klmno';
    const base = row({ seq: 0, start_norm_offset: 0, end_quote: q, end_norm_offset: 3 });                            // valid, cursor -> 20
    const r = row({ seq: 1, start_norm_offset: 300, end_norm_offset: null, valid: false, error: 'end_quote_too_short' }); // in order (300 >= 20)
    for (const n of [200, 300]) {                                                                  // N before R, and N exactly at R's start
      const valid = row({ seq: 2, start_norm_offset: n, end_quote: q, end_norm_offset: n + 30 });
      expect(spans([base, r, valid], 500)).toEqual([[0, 0, n], [2, n, 500]]);
      expect(tiledSpans([base, r, valid], 500).stats.collisionDropped).toBe(1);
    }
    // two end-error rows before N: both at or after N's start are dropped, one before it stays
    const r0 = row({ seq: 1, start_norm_offset: 100, end_norm_offset: null, valid: false, error: 'end_quote_not_found' });
    const r1 = row({ seq: 2, start_norm_offset: 400, end_norm_offset: null, valid: false, error: 'end_quote_not_found' });
    const n = row({ seq: 3, start_norm_offset: 250, end_quote: q, end_norm_offset: 280 });
    expect(spans([base, r0, r1, n], 500)).toEqual([[0, 0, 100], [1, 100, 250], [3, 250, 500]]);
  });
  it('speaker change: a start-failed row of ANOTHER speaker ends the preceding span at its own verified end; text up to the next start is in no span', () => {
    const q = 'abcde fghij klmno';
    const rows = [
      row({ seq: 0, start_norm_offset: 0, end_quote: q, end_norm_offset: 43 }),                                         // valid, ends at 60
      row({ seq: 1, speaker: 'INTERVIEWER', segment_type: 'OTHER', start_norm_offset: null, end_norm_offset: null, valid: false, error: 'start_quote_too_short' }),
      row({ seq: 2, start_norm_offset: 100, end_quote: q, end_norm_offset: 150 }),
    ];
    expect(spans(rows, 400)).toEqual([[0, 0, 60], [2, 100, 400]]);
    expect(tiledSpans(rows, 400).stats).toMatchObject({ cutAtVerifiedEnd: 1, cutAtRowStart: 0, keptTiledBoundary: 0 });
    // the same row with the SAME speaker is merged into the preceding span (tiled boundary)
    expect(spans([rows[0], { ...rows[1], speaker: 'EXPERIENCER' }, rows[2]], 400)).toEqual([[0, 0, 100], [2, 100, 400]]);
    // the last span is cut too
    expect(spans([rows[0], rows[1]], 400)).toEqual([[0, 0, 60]]);
    // a row of the other speaker that is not after the span (before the first kept start) changes nothing; a null-speaker sentinel never cuts
    expect(spans([rows[1], row({ seq: 2, start_norm_offset: 100, end_quote: q, end_norm_offset: 150 })], 400)).toEqual([[2, 100, 400]]);
    expect(spans([rows[0], { ...rows[1], speaker: null, segment_type: null }, rows[2]], 400)).toEqual([[0, 0, 100], [2, 100, 400]]);
  });
  it('speaker change, end quote unverified: the span ends at the start of the first other-speaker row when its offset is known and inside the span; else the tiled boundary', () => {
    const endErr = row({ seq: 0, start_norm_offset: 10, end_norm_offset: null, valid: false, error: 'end_quote_too_short' });
    const next = row({ seq: 3, start_norm_offset: 200, end_quote: 'abcde fghij klmno', end_norm_offset: 230 });
    const other = (o: Partial<StoredSegment>) => row({ seq: 1, speaker: 'INTERVIEWER', segment_type: 'OTHER', valid: false, error: 'start_quote_out_of_order', end_norm_offset: null, ...o });
    const run = (o: Partial<StoredSegment>) => tiledSpans([endErr, other(o), next], 400);
    expect(run({ start_norm_offset: 70 }).spans.map((s) => [s.seq, s.start, s.endExcl])).toEqual([[0, 10, 70], [3, 200, 400]]);
    expect(run({ start_norm_offset: 70 }).stats).toMatchObject({ cutAtRowStart: 1, cutAtVerifiedEnd: 0, keptTiledBoundary: 0 });
    for (const bad of [null, 5, 10, 250]) {                                                                  // unknown, before the span, at its start, beyond the next start
      const r = run({ start_norm_offset: bad, error: bad === null ? 'start_quote_not_found' : 'start_quote_out_of_order' });
      expect(r.spans.map((s) => [s.seq, s.start, s.endExcl])).toEqual([[0, 10, 200], [3, 200, 400]]);
      expect(r.stats).toMatchObject({ cutAtRowStart: 0, keptTiledBoundary: 1 });
    }
    // the first other-speaker row with a usable offset is the one used
    const two = tiledSpans([endErr, other({ start_norm_offset: null, error: 'start_quote_not_found' }), other({ seq: 2, start_norm_offset: 90 }), next], 400);
    expect(two.spans[0].endExcl).toBe(90);
  });
  it('legacy rule is unchanged: invalid rows and rows without an end offset are dropped, span ends at the end quote', () => {
    const rows = [
      row({ seq: 0, start_norm_offset: 0, end_norm_offset: 20, end_quote: 'abc def ghi jkl mno' }),
      row({ seq: 1, start_norm_offset: 40, end_norm_offset: null, valid: false, error: 'end_quote_too_short' }),
      row({ seq: 2, start_norm_offset: 80, end_norm_offset: 90, end_quote: 'pqr stu vwx yz abc' }),
    ];
    expect(segInfos(rows, SPAN_RULE_LEGACY).map((s) => [s.seq, s.start, s.endExcl])).toEqual([[0, 0, 20 + 19], [2, 80, 90 + 18]]);
  });
});

describe('spanRuleOfRun', () => {
  it('a run with no recorded span_rule is the legacy rule; the default for new plans is tiled-v1', () => {
    expect(spanRuleOfRun({})).toBe('valid-quotes-v1');
    expect(spanRuleOfRun(null)).toBe('valid-quotes-v1');
    expect(spanRuleOfRun({ span_rule: null })).toBe('valid-quotes-v1');
    expect(spanRuleOfRun({ span_rule: 'tiled-v1' })).toBe('tiled-v1');
    expect(spanRuleOfRun({ span_rule: 'valid-quotes-v1' })).toBe('valid-quotes-v1');
    expect(SPAN_RULE_DEFAULT).toBe('tiled-v1');
  });
  it('an unknown value throws', () => {
    expect(() => spanRuleOfRun({ span_rule: 'tiled-v2' })).toThrow(/span_rule is unknown/);
    expect(() => spanRuleOfRun({ span_rule: 7 })).toThrow(/span_rule is unknown/);
    expect(() => spanRuleOfRun({ span_rule: '' })).toThrow(/span_rule is unknown/);
  });
});

// ---- stage level: a new plan records tiled-v1, a stored run is rebuilt with what it recorded -------------------------------

const SNAP = 'rt-s0-20261207';
const S1 = 'rt-s1-20261207';
const TEXT = 'Hello my name is somebody and this is my first telling here today. Then the accident happened on a rainy night in March and I went to the hospital. The doctors said my heart stopped on the table and I floated above. Thank you all for listening to my story today.';
const at = (nt: string, q: string) => nt.indexOf(normalize(q));

function fixture() {
  const vids = ['v1', 'v2'];
  const nt = prepareTranscript(TEXT).normalized;
  const snap: SnapshotRow[] = vids.map((video_id, i) => ({
    video_id, person_key: `profile:${video_id}`, person_code: 'P0001', transcript_column: 'subtitles_punctuated', transcript_sha256: sha256Hex(TEXT), word_count: wordCount(TEXT),
    upload_date: `2020-01-0${i + 1}T00:00:00Z`, created_at_source: '2020-01-01T00:00:00Z', title: null, channel_name: null, description: null, cutoff_ts: '2026-12-07T00:00:00Z',
  }));
  let id = 1;
  const seg = (video_id: string, seq: number, o: Partial<Row>): Row => ({
    id: id++, run_id: 'rt-s2-full-20261207', video_id, attempt: 1, seq, speaker: 'EXPERIENCER', segment_type: 'BACKSTORY', event_id: null,
    start_quote: null, end_quote: null, start_norm_offset: null, end_norm_offset: null, target_person_confident: true, valid: true, error: null, ...o,
  });
  const segsOf = (v: string): Row[] => [
    seg(v, 0, { start_quote: 'Hello my name is somebody', end_quote: 'my first telling here today', start_norm_offset: at(nt, 'Hello my name is somebody'), end_norm_offset: at(nt, 'my first telling here today') }),
    // end quote too short: invalid, but its start quote is verified
    seg(v, 1, { start_quote: 'Then the accident happened on a rainy night', end_quote: 'the hospital', start_norm_offset: at(nt, 'Then the accident happened on a rainy night'), end_norm_offset: null, valid: false, error: 'end_quote_too_short' }),
    seg(v, 2, { segment_type: 'NDE', event_id: 'accident-1', start_quote: 'The doctors said my heart stopped on the table', end_quote: 'and I floated above', start_norm_offset: at(nt, 'The doctors said my heart stopped on the table'), end_norm_offset: at(nt, 'and I floated above') }),
    seg(v, 3, { speaker: 'INTERVIEWER', segment_type: 'OTHER', start_quote: 'Thank you all for', end_quote: 'x', start_norm_offset: null, valid: false, error: 'start_quote_too_short' }),
  ];
  const s2p = loadStagePrompt('segment');
  const plan2 = { people: [{ person_code: 'P0001', group: '2' as const, videos: vids }] };
  const f = fakeDb({
    ...world(vids.map((v) => ({ id: v, text: TEXT }))),
    rt_runs: [
      { id: SNAP, stage: 'S0', status: 'completed', params: { summary: { videos: snap.length } }, batch_ids: [] },
      { id: 'rt-s2-full-20261207', stage: 'S2', status: 'completed', model: MODEL, scope: null, batch_ids: ['msgbatch_1'], params: stageParams({ stage: 'S2', mode: 'full', prompt: s2p, maxTokens: 64000, effort: 'medium', snapshotRunId: SNAP, s1RunId: S1, plan: plan2 }) },
    ],
    rt_snapshot: snap.map((r) => ({ run_id: SNAP, ...r })),
    rt_segments: vids.flatMap(segsOf),
    rt_prompts: [], rt_raw_responses: [], rt_details: [],
  });
  const ctx: EngineCtx = { db: f.db, makeClient: () => { throw new Error('no API in this test'); }, log: () => undefined, now: () => new Date('2026-12-08T12:00:00Z'), sleep: async () => undefined, pollMs: 1 };
  return { f, ctx };
}

const storedRun = (id: string, stage: string, params: Record<string, unknown>): RunRow => ({
  id, stage, scope: null, snapshot_run_id: SNAP, status: 'estimated', model: MODEL, effort: 'medium', params, estimate: null, estimated_cost_usd: null, budget_usd: null, batch_ids: [],
});

async function userMessages(def: { build: () => AsyncGenerator<{ key: string; params: Record<string, any> }> }): Promise<string[]> {
  const out: string[] = [];
  for await (const r of def.build()) out.push(String(r.params.messages[0].content));
  return out;
}

describe('S3 plan and rebuild with the span rule', () => {
  it('a new plan records span_rule tiled-v1 by default; the segment listing then holds the end-quote-invalid segment', async () => {
    const { ctx } = fixture();
    const p = await planS3(ctx, { mode: 'full', env: ENV });
    expect(p.params.span_rule).toBe('tiled-v1');
    const [m] = await userMessages(p.def);
    expect(m).toMatch(/\[0\] EXPERIENCER \| BACKSTORY/);
    expect(m).toMatch(/\[1\] EXPERIENCER \| BACKSTORY \| event: none \| starts: "Then the accident happened on a rainy night"/);
    expect(m).toMatch(/\[2\] EXPERIENCER \| NDE \| event: accident-1/);
    expect(m).not.toMatch(/\[3\]/);                                          // start quote too short: no segment of its own
  });
  it('a stored run WITHOUT span_rule is rebuilt with the legacy rule (the end-quote-invalid segment is not listed); the plan hash is the same', async () => {
    const { ctx } = fixture();
    const p = await planS3(ctx, { mode: 'full', env: ENV });
    const { span_rule: _drop, ...legacyParams } = p.params;
    expect(legacyParams.plan_sha256).toBe(p.params.plan_sha256);
    const legacy = await s3FromRun(ctx, storedRun(p.def.runId, 'S3', legacyParams));
    const [m] = await userMessages(legacy);
    expect(m).not.toMatch(/\[1\]/);
    expect(m).toMatch(/\[0\] EXPERIENCER/);
    expect(m).toMatch(/\[2\] EXPERIENCER \| NDE/);
    // the same run with the recorded rule is rebuilt tiled; an explicit legacy planning option is recorded as such
    const tiled = await s3FromRun(ctx, storedRun(p.def.runId, 'S3', p.params));
    expect((await userMessages(tiled))[0]).toMatch(/\[1\] EXPERIENCER/);
    expect((await planS3(ctx, { mode: 'full', env: ENV, spanRule: 'valid-quotes-v1' })).params.span_rule).toBe('valid-quotes-v1');
  });
  it('an unknown recorded or requested span_rule throws', async () => {
    const { ctx } = fixture();
    const p = await planS3(ctx, { mode: 'full', env: ENV });
    await expect(s3FromRun(ctx, storedRun(p.def.runId, 'S3', { ...p.params, span_rule: 'tiled-v9' }))).rejects.toThrow(/span_rule is unknown/);
    await expect(planS3(ctx, { mode: 'full', env: ENV, spanRule: 'bogus' as never })).rejects.toThrow(/span_rule is unknown/);
  });
  it('tiled spans cover the transcript from the first start to its end, with no uncovered gap between spans', async () => {
    const nt = prepareTranscript(TEXT).normalized;
    const { f } = fixture();
    const rows = (f.tables.rt_segments as unknown as StoredSegment[]).filter((r) => r.video_id === 'v1');
    // the fixture's seq 3 is an INTERVIEWER row whose start quote failed: the speaker rule ends the NDE span at its own end quote
    const withInterviewer = segInfos(rows, SPAN_RULE_TILED, nt.length);
    expect(withInterviewer.map((s) => s.seq)).toEqual([0, 1, 2]);
    expect(withInterviewer[2].endExcl).toBe(at(nt, 'and I floated above') + normalize('and I floated above').length);
    // without it the tiled spans cover the transcript from the first start to its end
    const tiled = segInfos(rows.filter((r) => r.seq !== 3), SPAN_RULE_TILED, nt.length);
    expect(tiled.map((s) => s.seq)).toEqual([0, 1, 2]);
    expect(tiled[0].start).toBe(0);
    for (let i = 0; i + 1 < tiled.length; i++) expect(tiled[i].endExcl).toBe(tiled[i + 1].start);
    expect(tiled[tiled.length - 1].endExcl).toBe(nt.length);
    const legacy = segInfos(rows, SPAN_RULE_LEGACY);
    const covered = (xs: Array<{ start: number; endExcl: number }>) => xs.reduce((n, s) => n + s.endExcl - s.start, 0);
    expect(covered(tiled)).toBe(nt.length);
    expect(covered(legacy)).toBeLessThan(covered(tiled));
  });
});

describe('S4 experiencer spans follow the run\'s span rule', () => {
  it('a legacy run builds legacy spans (valid rows only, end of the end quote); a tiled run builds tiled ones, for the experiencer only', () => {
    const { f } = fixture();
    const rows = (f.tables.rt_segments as unknown as StoredSegment[]).filter((r) => r.video_id === 'v1');
    const nt = prepareTranscript(TEXT).normalized;
    const legacy = experiencerSpans(rows, SPAN_RULE_LEGACY, TEXT);
    const tiled = experiencerSpans(rows, SPAN_RULE_TILED, TEXT);
    expect(legacy).toEqual([
      { start: at(nt, 'Hello my name is somebody'), endExcl: at(nt, 'my first telling here today') + normalize('my first telling here today').length },
      { start: at(nt, 'The doctors said my heart stopped on the table'), endExcl: at(nt, 'and I floated above') + normalize('and I floated above').length },
    ]);
    expect(tiled).toHaveLength(3);                                           // the end-quote-invalid backstory segment is a span now
    expect(tiled[0].endExcl).toBe(tiled[1].start);
    expect(tiled[0].endExcl).toBeGreaterThan(legacy[0].endExcl);
    expect(tiled[2]).toEqual({ start: legacy[1].start, endExcl: legacy[1].endExcl });       // cut at its end quote by the speaker rule (seq 3 is an interviewer row)
  });
});

describe('S4 rebuild with the span rule', () => {
  const run4 = (params: Record<string, unknown>) => storedRun('rt-s4-x', 'S4', {
    ...stageParams({ stage: 'S4', mode: 'pilot', prompt: loadStagePrompt('align'), maxTokens: 64000, effort: 'medium', snapshotRunId: SNAP, s1RunId: S1, plan: { s3_run_id: 's3', s2_run_id: 's2', people: [], pairs: [] } }),
    ...params,
  });
  it('none recorded is accepted (legacy), a known value is accepted, an unknown one throws', async () => {
    const { ctx } = fixture();
    await expect(s4FromRun(ctx, run4({}))).resolves.toBeDefined();
    await expect(s4FromRun(ctx, run4({ span_rule: 'tiled-v1' }))).resolves.toBeDefined();
    await expect(s4FromRun(ctx, run4({ span_rule: 'tiled-v0' }))).rejects.toThrow(/span_rule is unknown/);
  });
});
