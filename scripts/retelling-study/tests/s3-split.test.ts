/**
 * S3 second pass, the split (lib/config.ts S3_SPLIT; s3/split-logic.ts; s3/split-stage.ts): the prompt is the model test's, quotes stay
 * inside the parent's words, short quotes are widened by code to the 5-word rule, failures leave one invalid row, every row is attempt 1,
 * and the split run feeds S4 like any S3 run. In-memory database with the constraint mirror; fake Anthropic client; no network.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { S3_SPLIT, STAGE_SETTINGS } from '../lib/config';
import { collectRun, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx } from '../lib/engine';
import { sha256Hex, wordCount } from '../lib/hash';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt } from '../lib/rt-prompts';
import type { SnapshotRow } from '../lib/snapshot';
import { stageParams } from '../lib/stage-common';
import { MT_SCHEMA, systemPrompt } from '../mt/core';
import { makeS2Stage } from '../s2/stage';
import { planS3, s3FromRun } from '../s3/stage';
import { finalRowsOf, lineQuote, parseSplit, splitDetailRows, splitSeq, type SourceRow } from '../s3/split-logic';
import { planSplit, splitFromRun, splitReport } from '../s3/split-stage';
import { main as splitMain } from '../s3/split';
import { planS4, s4FromRun } from '../s4/stage';
import { fakeDb, world } from './fakes';
import { checkRow } from './rt-checks';

const PROMPTS = path.join(__dirname, '..', 'prompts');

describe('split-v1 prompt', () => {
  it('is byte for byte the system prompt the model test sent (mt-extract-v1, built from extract-v2), and its schema is the test\'s', () => {
    const p = loadStagePrompt('split', 'v1');
    expect(p.system).toBe(systemPrompt(readFileSync(path.join(PROMPTS, 'extract-v2.md'), 'utf8')));
    expect(p.system).toBe(p.template);
    expect(sha256Hex(p.system)).toBe('1a88fcd77a7cac651cb5b1938d8819a0638dec2cd765834bcf732a6d42756f23');   // prompt_sha256 of the test's Haiku calls
    expect(p.schema).toEqual(MT_SCHEMA);
  });
});

describe('split logic', () => {
  const parent = 'the accident happened on a rainy night in march';
  it('keeps a quote of 5+ words of the marked words as given', () => {
    expect(lineQuote(parent, 'happened on a rainy night')).toEqual({ quote: 'happened on a rainy night', widened: false });
    expect(lineQuote(parent, 'Happened, on a RAINY night!')).toEqual({ quote: 'Happened, on a RAINY night!', widened: false });
  });
  it('widens a shorter quote to 5 words of the marked words from where it starts, or ending at the last word', () => {
    expect(lineQuote(parent, 'the accident happened')).toEqual({ quote: 'the accident happened on a', widened: true });
    expect(lineQuote(parent, 'in March')).toEqual({ quote: 'a rainy night in march', widened: true });
    expect(lineQuote(parent, 'happened')).toEqual({ quote: 'happened on a rainy night', widened: true });
    expect(lineQuote(parent, 'rainy')).toEqual({ quote: 'a rainy night in march', widened: true });
  });
  it('a widened quote is cut from the transcript\'s own words when they are given', () => {
    const marked = 'the accident happened, on a rainy night in March';
    expect(lineQuote(parent, 'in March', marked)).toEqual({ quote: 'a rainy night in March', widened: true });
    expect(lineQuote(parent, 'the accident', marked)).toEqual({ quote: 'the accident happened, on a', widened: true });
    expect(lineQuote(parent, 'in March', 'other words entirely')).toEqual({ quote: 'a rainy night in march', widened: true });   // no match: the normalised words
  });
  it('the completion report counts lines and the passages left with no valid line, by reason', () => {
    const P = (video_id: string, seq: number) => ({ parent: { video_id, seq } as SourceRow });
    const notes = splitReport([P('v', 0), P('v', 1), P('w', 0)], [
      { video_id: 'v', seq: 0, row_kind: 'detail', valid: true, error: null }, { video_id: 'v', seq: 1, row_kind: 'detail', valid: true, error: null },
      { video_id: 'v', seq: 1000, row_kind: 'detail', valid: false, error: 'refusal' },
      { video_id: 'w', seq: 0, row_kind: 'detail', valid: false, error: 'no_details_returned' },
    ]);
    expect(notes[0]).toBe('split: 3 passages -> 4 lines, 2 valid (0.67 per passage); invalid lines 2');
    expect(notes[1]).toMatch(/2 passage\(s\) kept NO valid line.*no_details_returned 1, refusal 1/);
  });
  it('refuses a quote that is not whole words of the marked words', () => {
    expect(lineQuote(parent, 'a purple door')).toEqual({ error: 'quote_not_in_marked_words' });
    expect(lineQuote(parent, 'acci')).toEqual({ error: 'quote_not_in_marked_words' });
    expect(lineQuote(parent, '  ')).toEqual({ error: 'quote_empty' });
    expect(lineQuote('a short one', 'short')).toEqual({ error: 'marked_words_too_short' });
  });
  it('a line\'s seq is parent x 1000 + k, and both stay in range', () => {
    expect(splitSeq(0, 0)).toBe(0);
    expect(splitSeq(7, 3)).toBe(7003);
    expect(() => splitSeq(1000, 0)).toThrow(/split range/);
    expect(() => splitSeq(2, 1000)).toThrow(/at most 1000 lines/);
  });
  it('parses only a full answer; an empty list, a truncation or bad JSON is a failure', () => {
    const s = MT_SCHEMA as never;
    expect(parseSplit('{"details":[{"detail_text":"x","quote":"y"}]}', 'end_turn', s)).toEqual({ kind: 'ok', lines: [{ detail_text: 'x', quote: 'y' }] });
    expect(parseSplit('{"details":[]}', 'end_turn', s)).toEqual({ kind: 'failed', error: 'no_details_returned' });
    expect(parseSplit('{"details":[]}', 'max_tokens', s)).toEqual({ kind: 'failed', error: 'truncated_max_tokens' });
    expect(parseSplit('nope', 'end_turn', s)).toEqual({ kind: 'failed', error: 'json_parse_error' });
    expect(parseSplit('{"lines":[]}', 'end_turn', s).kind).toBe('failed');
  });
  it('rows inherit segment and origin, verify inside the parent, and a failure is one invalid row', () => {
    const text = 'Before that. So the accident happened on a rainy night in March and I was taken away. The accident happened again later.';
    const nt = prepareTranscript(text);
    const at = nt.normalized.indexOf('the accident happened on a rainy');
    const p: SourceRow = {
      id: 9, video_id: 'v1', attempt: 2, seq: 4, row_kind: 'detail', segment_id: 11, segment_type: 'BACKSTORY', origin: 'SPECIFIC_Q', telling_code: null, term: null,
      detail_text: 'whole', quote: 'the accident happened on a rainy night in March', quote_verified: true, quote_norm_offset: at, model: 'm', model_version: null,
      prompt_hash: 'h', raw_response_id: 1, valid: true, error: null,
    };
    const c = { run_id: 'r', snapshot_run_id: 's', raw_response_id: 5, model: 'm2', model_version: 'mv', prompt_hash: 'h2' };
    const ok = splitDetailRows(c, p, { kind: 'ok', lines: [
      { detail_text: 'the accident happened', quote: 'The accident happened' },
      { detail_text: 'it was at night', quote: 'on a rainy night' },
      { detail_text: 'a door', quote: 'a purple door' },
    ] }, nt);
    expect(ok.widened).toBe(2);
    expect(ok.rows.map((r) => [r.seq, r.attempt, r.valid, r.error, r.segment_id, r.segment_type, r.origin])).toEqual([
      [4000, 1, true, null, 11, 'BACKSTORY', 'SPECIFIC_Q'], [4001, 1, true, null, 11, 'BACKSTORY', 'SPECIFIC_Q'], [4002, 1, false, 'quote_not_in_marked_words', 11, 'BACKSTORY', 'SPECIFIC_Q'],
    ]);
    expect(ok.rows[0].quote_norm_offset).toBe(at);                        // the first "the accident happened", inside the parent; not the later one
    expect(ok.rows[0].quote).toBe('the accident happened on a');   // no marked words given: the normalised words
    expect(ok.rows[1].quote_norm_offset).toBe(nt.normalized.indexOf('happened on a rainy') + 'happened '.length);
    const failed = splitDetailRows(c, p, { kind: 'failed', error: 'refusal' }, nt);
    expect(failed.rows).toHaveLength(1);
    expect(failed.rows[0]).toMatchObject({ seq: 4000, valid: false, error: 'refusal', origin: 'SPECIFIC_Q', raw_response_id: 5, prompt_hash: 'h2' });
    const moved = splitDetailRows(c, { ...p, quote_norm_offset: 0 }, { kind: 'ok', lines: [{ detail_text: 'x', quote: 'the accident happened on a' }] }, nt);
    expect(moved.rows[0]).toMatchObject({ valid: false, error: 'parent_quote_moved' });
  });
  it('the final rows of a telling: the model rows of the last attempt, plus SET_PIECE (always attempt 1)', () => {
    const rows = [{ attempt: 1, telling_code: null }, { attempt: 2, telling_code: null }, { attempt: 1, telling_code: 'SET_PIECE' }, { attempt: 2, telling_code: 'MEANING' }];
    expect(finalRowsOf(rows)).toEqual([rows[1], rows[2], rows[3]]);
  });
});

// ---- the whole chain on the in-memory database ------------------------------------------------------------------------------

const MODEL = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
const ENV = { RT_MODEL_SEGMENT: MODEL, RT_MODEL_ALIGN: MODEL };
const SNAP = 'rt-s0-20261207';
const S1 = 'rt-s1-20261207';
const PSHA = 'ab'.repeat(32);
const SHAFILE = path.join(mkdtempSync(path.join(os.tmpdir(), 'rt-pilot-')), 'pilot-sample.sha256');
writeFileSync(SHAFILE, `sha256: ${PSHA}\nseed: rt-pilot-v1\n`);
const SPLIT = 'rt-s3x-pilot-t';

const TEXT = 'Tell us what happened to you that night please. So the accident happened on a rainy night in March and I was taken to the hospital by ambulance. The doctors said my heart stopped on the table. Then I floated above my body and saw them working on me and I went through a tunnel toward a bright light and felt peace.';
const people = [{ person_code: 'P0001', group: '2' as const, videos: ['a1', 'a2'] }];

const msg = (text: string) => ({
  id: 'msg_x', type: 'message', role: 'assistant', model: `${MODEL}-20261101`, stop_reason: 'end_turn', stop_sequence: null,
  content: [{ type: 'text', text }], usage: { input_tokens: 2100, output_tokens: 400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
});
const s2Answer = JSON.stringify({
  narrated_reading: false, target_person_confident: true,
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
const splitAnswer = (customId: string): string => {
  const seq = Number(/-(\d+)_s3x_\d+$/.exec(customId)![1]);
  const lines = [
    [{ detail_text: 'the accident happened', quote: 'the accident happened' }, { detail_text: 'the accident was on a rainy night', quote: 'on a rainy night' }, { detail_text: 'the accident was in March', quote: 'in March' }],
    [{ detail_text: 'the doctors said the heart stopped on the table', quote: 'The doctors said my heart stopped on the table' }],
    [{ detail_text: 'the speaker went through a tunnel', quote: 'I went through a tunnel' }, { detail_text: 'the tunnel led toward a bright light', quote: 'toward a bright light' }, { detail_text: 'a door', quote: 'a purple door' }],
  ][seq];
  return JSON.stringify({ details: lines });
};
const s4Answer = JSON.stringify({ same_event: 'yes', event_quote_a: 'The doctors said my heart stopped on the table', event_quote_b: 'The doctors said my heart stopped on the table', alignments: [] });

class FakeAnthropic {
  created: Array<{ id: string; requests: Array<{ custom_id: string; params: Record<string, any> }> }> = [];
  messages = {
    countTokens: async () => ({ input_tokens: 2100 }),
    batches: {
      create: async ({ requests }: { requests: Array<{ custom_id: string; params: Record<string, any> }> }) => { const id = `msgbatch_${this.created.length + 1}`; this.created.push({ id, requests }); return { id, processing_status: 'in_progress' }; },
      retrieve: async (id: string) => { const b = this.created.find((x) => x.id === id)!; return { id, processing_status: 'ended', request_counts: { processing: 0, succeeded: b.requests.length, errored: 0, canceled: 0, expired: 0 } }; },
      list: () => (async function* () { /* none */ })(),
      results: async (id: string) => {
        const b = this.created.find((x) => x.id === id)!;
        const answer = (cid: string) => (cid.includes('_s2_') ? s2Answer : cid.includes('_s3x_') ? splitAnswer(cid) : cid.includes('_s3_') ? s3Answer : s4Answer);
        return (async function* () { for (const r of b.requests) yield { custom_id: r.custom_id, result: { type: 'succeeded', message: msg(answer(r.custom_id)) } }; })();
      },
    },
  };
  asClient() { return this as unknown as Anthropic; }
}

describe('split run on the in-memory database', () => {
  it('S2 -> S3 pass 1 -> split -> S4: one request per alignable detail, the rest copied, every row attempt 1, S4 aligns the split details', async () => {
    const vids = people.flatMap((p) => p.videos);
    const snap: SnapshotRow[] = vids.map((video_id) => ({
      video_id, person_key: `profile:${video_id}`, person_code: 'P0001', transcript_column: 'subtitles_punctuated', transcript_sha256: sha256Hex(TEXT), word_count: wordCount(TEXT),
      upload_date: `2020-01-0${video_id.slice(1)}T00:00:00Z`, created_at_source: `2020-01-0${video_id.slice(1)}T00:00:00Z`, title: null, channel_name: null, description: null, cutoff_ts: '2026-12-07T00:00:00Z',
    }));
    const f = fakeDb({
      ...world(vids.map((id) => ({ id, text: TEXT }))),
      rt_runs: [{ id: SNAP, stage: 'S0', status: 'completed', params: { summary: { videos: snap.length } }, batch_ids: [] }],
      rt_snapshot: snap.map((r) => ({ run_id: SNAP, ...r })),
      rt_prompts: [], rt_raw_responses: [], rt_segments: [], rt_details: [], rt_alignments: [],
    }, { validate: checkRow });
    const client = new FakeAnthropic();
    const logs: string[] = [];
    const ctx: EngineCtx = { db: f.db, makeClient: () => client.asClient(), log: (l) => logs.push(l), now: () => new Date('2026-12-09T12:00:00Z'), sleep: async () => undefined, pollMs: 1 };
    const cap = 5;
    const run = async (def: Parameters<typeof estimateRun>[1], params: Record<string, unknown>) => {
      const out = await estimateRun(ctx, def, { client: client.asClient(), dryRun: false, budgetUsd: cap });
      await recordEstimate(ctx, { def, scope: 'pilot', snapshotRunId: SNAP, params, outcome: out, budgetUsd: cap, script: 't', gitSha: null });
      await submitRun(ctx, def, (await fetchRun(f.db, def.runId))!, { budgetUsd: cap });
      return out;
    };

    const prompt2 = loadStagePrompt('segment');
    const def2 = makeS2Stage({ db: f.db, runId: 'rt-s2-pilot-20261207', model: MODEL, effort: STAGE_SETTINGS.S2.effort, maxTokens: STAGE_SETTINGS.S2.maxTokens, prompt: prompt2, snapshotRunId: SNAP, snapshotRows: snap, plan: { people } });
    await run(def2, stageParams({ stage: 'S2', mode: 'pilot', prompt: prompt2, maxTokens: def2.maxTokens, effort: def2.effort, snapshotRunId: SNAP, s1RunId: S1, plan: { people }, extra: { pilot_sample_sha256: PSHA } }));
    expect((await collectRun(ctx, def2, (await fetchRun(f.db, def2.runId))!, { noWait: false })).status).toBe('completed');

    const p3 = await planS3(ctx, { mode: 'pilot', env: ENV, pilotShaFile: SHAFILE });
    await run(p3.def, p3.params);
    expect((await collectRun(ctx, await s3FromRun(ctx, (await fetchRun(f.db, p3.def.runId))!), (await fetchRun(f.db, p3.def.runId))!, { noWait: false })).status).toBe('completed');

    // ---- the split: 3 alignable details per telling (the interviewer's is not sent)
    await expect(planSplit(ctx, { mode: 'pilot', runId: SPLIT, sourceRunId: 'rt-s2-pilot-20261207', pilotShaFile: SHAFILE, env: ENV })).rejects.toThrow(/stage S2, not S3/);
    await expect(planSplit(ctx, { mode: 'pilot', runId: SPLIT, sourceRunId: p3.def.runId, pilotShaFile: SHAFILE, env: { ...ENV, RT_MODEL_SEGMENT: 'claude-other-model' } })).rejects.toThrow(/the split runs the same model/);
    const ps = await planSplit(ctx, { mode: 'pilot', runId: SPLIT, sourceRunId: p3.def.runId, pilotShaFile: SHAFILE, env: ENV });
    expect(ps.def.keys).toEqual(['a1-0', 'a1-1', 'a1-2', 'a2-0', 'a2-1', 'a2-2']);
    expect(ps.def.passTag).toBe('s3x');
    expect(ps.params.split_of).toBe(p3.def.runId);
    expect(ps.params.span_rule).toBe(p3.params.span_rule);
    expect(ps.params.detail_segment_rule).toBe(p3.params.detail_segment_rule);
    expect((ps.params.plan as { people: unknown }).people).toEqual((p3.params.plan as { people: unknown }).people);
    const out = await run(ps.def, ps.params);
    expect(out.items.every((it) => it.maxTokens === S3_SPLIT.maxTokens)).toBe(true);
    const sent = client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.includes('_s3x_'));
    expect(sent).toHaveLength(6);
    expect(sent[0].params.system).toEqual(expect.anything());
    const user0 = String(sent[0].params.messages[0].content);
    expect(user0).toMatch(/^WORDS BEFORE:\n.*\n\nMARKED WORDS:\nthe accident happened on a rainy night in March\n\nWORDS AFTER:\n/s);
    await expect(s3FromRun(ctx, (await fetchRun(f.db, SPLIT))!)).rejects.toThrow(/split run/);
    expect(logs.join('\n')).not.toMatch(/kept NO valid line/);
    const rs = await collectRun(ctx, await splitFromRun(ctx, (await fetchRun(f.db, SPLIT))!), (await fetchRun(f.db, SPLIT))!, { noWait: false });
    expect(rs.status).toBe('completed');

    const rows = f.tables.rt_details.filter((r) => r.run_id === SPLIT);
    const a1 = rows.filter((r) => r.video_id === 'a1');
    expect(rows.every((r) => r.attempt === 1)).toBe(true);
    expect(logs.some((l) => /split: 6 passages -> 14 lines, 12 valid \(2.00 per passage\); invalid lines 2/.test(l))).toBe(true);
    expect(a1.find((r) => r.seq === 0)!.quote).toBe('the accident happened on a');   // widened from the transcript's own words
    expect(a1.find((r) => r.seq === 2)!.quote).toBe('a rainy night in March');
    const det = a1.filter((r) => r.row_kind === 'detail').sort((x, y) => Number(x.seq) - Number(y.seq));
    expect(det.map((r) => [r.seq, r.valid, r.error, r.origin])).toEqual([
      [0, true, null, 'VOLUNTEERED'], [1, true, null, 'VOLUNTEERED'], [2, true, null, 'VOLUNTEERED'],
      [1000, true, null, 'VOLUNTEERED'],
      [2000, true, null, 'SPECIFIC_Q'], [2001, true, null, 'SPECIFIC_Q'], [2002, false, 'quote_not_in_marked_words', 'SPECIFIC_Q'],
      [3000, true, null, 'INTERVIEWER'],                                     // copied from pass 1, not split
    ]);
    expect(det.filter((r) => r.seq !== 3000).every((r) => r.prompt_hash === ps.def.prompt.sha256)).toBe(true);
    expect(a1.filter((r) => r.row_kind === 'telling_code').map((r) => r.telling_code).sort()).toEqual(expect.arrayContaining(['MEANING', 'SET_PIECE']));
    // finalize is idempotent: a second resume copies nothing again
    const before = f.tables.rt_details.length;
    await collectRun(ctx, await splitFromRun(ctx, (await fetchRun(f.db, SPLIT))!), (await fetchRun(f.db, SPLIT))!, { noWait: false });
    expect(f.tables.rt_details.length).toBe(before);

    // ---- S4 reads the split run as its S3 run: 6 split details per telling are sent (the door line is invalid, the interviewer's not alignable)
    const p4 = await planS4(ctx, { mode: 'pilot', s3RunId: SPLIT, env: ENV, pilotShaFile: SHAFILE , promptVersion: 'v1' });
    await run(p4.def, p4.params);
    const s4req = client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.includes('_s4_'));
    expect(s4req).toHaveLength(1);
    const user4 = String(s4req[0].params.messages[0].content);
    expect(user4.match(/"text":/g)).toHaveLength(12);
    expect(user4).toContain('the accident was on a rainy night');
    expect(user4).not.toContain('a door');
    expect((await collectRun(ctx, await s4FromRun(ctx, (await fetchRun(f.db, p4.def.runId))!), (await fetchRun(f.db, p4.def.runId))!, { noWait: false })).status).toBe('completed');
  });
});

describe('split command line', () => {
  it('needs its own --run-id, and --upstream-run for the estimate; pass-1-only options are refused', async () => {
    await expect(splitMain(['--pilot', '--estimate', '--budget-usd', '5'], {})).rejects.toThrow(/explicit --run-id/);
    await expect(splitMain(['--pilot', '--estimate', '--budget-usd', '5', '--run-id', SPLIT], {})).rejects.toThrow(/--upstream-run/);
    await expect(splitMain(['--pilot', '--estimate', '--run-id', SPLIT, '--upstream-run', 'x', '--reparse-from', 'y'], {})).rejects.toThrow(/does not apply/);
  });
});
