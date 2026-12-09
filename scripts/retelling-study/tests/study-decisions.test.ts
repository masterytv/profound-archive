/**
 * Pilot sample record, same-event flow, recall check pieces, display names and long-run reuse (the review fixes and the
 * 2026-12-07 owner decisions in PROTOCOL section 13). Pure functions and the in-memory database only.
 */
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { EXCLUSION_LABELS, assertCommittedPilot, failedForGoodReason, assertUpstreamPilotSha, CohortError, loadPilotSample, parsePilotShaRecord, readPilotShaRecord } from '../lib/cohort';
import { sha256Hex } from '../lib/hash';
import { cleanDisplayName, loadDisplayNames, nameFromKey, s2UserPrefix } from '../lib/names';
import { groupByRun, ownVideos, reusableVideos } from '../lib/reuse';
import { readS2SegmentsFor } from '../s3/stage';
import { notRetriedReason, readS3DetailsFor } from '../s4/stage';
import { judgementOf, pairStates, readSameEventFlow, sameEventFlow, sameEventFlowLines, type FlowRow } from '../s4/flow';
import { compareRecall, recallModelEnv, recallParams, recallPlan, recallReportLines, sampleRecallPairs, RecallCheckError } from '../s4/recall';
import { fakeDb } from './fakes';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'rt-dec-'));
const SAMPLE = JSON.stringify({ kind: 'retelling-study-pilot-sample', seed: 'rt-pilot-v1', snapshot_run_id: 'rt-s0-20261207', frame: { cohort_people: 5, available: {} }, per_group: 1, thresholds: {}, person_codes: { '2': ['P0001'] } }, null, 2) + '\n';
const SHA = sha256Hex(SAMPLE);

describe('committed pilot sample record (research/retelling-study/results/pilot-sample.sha256)', () => {
  const setup = (record: string | null, sample = SAMPLE) => {
    const dir = tmp();
    const sampleFile = path.join(dir, 'pilot_sample.json');
    const shaFile = path.join(dir, 'pilot-sample.sha256');
    writeFileSync(sampleFile, sample);
    if (record !== null) writeFileSync(shaFile, record);
    return { sampleFile, shaFile };
  };
  it('parses "sha256: <hex>" and "seed: <seed>" lines (also = or a space, any case of the hex)', () => {
    expect(parsePilotShaRecord(`sha256: ${SHA}\nseed: rt-pilot-v1\n`)).toEqual({ sha256: SHA, seed: 'rt-pilot-v1' });
    expect(parsePilotShaRecord(`seed=abc\nSHA256 ${SHA.toUpperCase()}`)).toEqual({ sha256: SHA, seed: 'abc' });
    expect(() => parsePilotShaRecord('sha256: abc\nseed: x')).toThrow(/no valid "sha256/);
    expect(() => parsePilotShaRecord(`sha256: ${SHA}`)).toThrow(/no "seed/);
  });
  it('the pilot loads when the file matches the record, whatever --pilot-sha or an earlier run recorded', () => {
    const t = setup(`sha256: ${SHA}\nseed: rt-pilot-v1\n`);
    expect(loadPilotSample({ pilotFile: t.sampleFile, pilotShaFile: t.shaFile }).sha256).toBe(SHA);
    expect(loadPilotSample({ pilotFile: t.sampleFile, pilotShaFile: t.shaFile, cliSha: SHA, recordedSha: SHA }).sha256).toBe(SHA);
  });
  it('refuses a sample whose sha differs from the record, even when --pilot-sha or the earlier run agrees with the new file (so a new --run-id cannot swap the sample)', () => {
    const other = SAMPLE.replace('"per_group": 1', '"per_group": 2');
    const t = setup(`sha256: ${SHA}\nseed: rt-pilot-v1\n`, other);
    const otherSha = sha256Hex(other);
    expect(() => loadPilotSample({ pilotFile: t.sampleFile, pilotShaFile: t.shaFile })).toThrow(CohortError);
    expect(() => loadPilotSample({ pilotFile: t.sampleFile, pilotShaFile: t.shaFile, cliSha: otherSha, recordedSha: otherSha })).toThrow(/committed pilot-sample\.sha256 records/);
  });
  it('refuses a different seed, a missing record file, and a call without the record', () => {
    expect(() => assertCommittedPilot(SHA, 'other-seed', { sha256: SHA, seed: 'rt-pilot-v1' })).toThrow(/seed/);
    const t = setup(null);
    expect(() => loadPilotSample({ pilotFile: t.sampleFile, pilotShaFile: t.shaFile })).toThrow(/is missing/);
    expect(() => readPilotShaRecord(t.shaFile)).toThrow(/is missing/);
    expect(() => loadPilotSample({ pilotFile: t.sampleFile })).toThrow(/needs the committed pilot-sample\.sha256/);
  });
  it('S3 and S4 pilots refuse an upstream run made with another sample', () => {
    expect(() => assertUpstreamPilotSha(SHA, { sha256: SHA, seed: 's' }, 'rt-s2-pilot')).not.toThrow();
    expect(() => assertUpstreamPilotSha('f'.repeat(64), { sha256: SHA, seed: 's' }, 'rt-s2-pilot')).toThrow(/not the committed/);
    expect(() => assertUpstreamPilotSha(undefined, { sha256: SHA, seed: 's' }, 'rt-s2-pilot')).toThrow(CohortError);
  });
});

describe('same-event flow', () => {
  const pairs = [
    { pair_id: 'P1:a:b', person_code: 'P1' }, { pair_id: 'P1:b:c', person_code: 'P1' },
    { pair_id: 'P2:d:e', person_code: 'P2' }, { pair_id: 'P3:f:g', person_code: 'P3' }, { pair_id: 'P4:h:i', person_code: 'P4' },
  ];
  const row = (pair_id: string, error: string | null, valid = false, attempt = 1): FlowRow => ({ pair_id, person_code: pair_id.split(':')[0], attempt, valid, error });
  const rows: FlowRow[] = [
    row('P1:a:b', 'same_event_yes'), row('P1:a:b', null, true), row('P1:a:b', 'detail_not_aligned'),
    row('P1:b:c', 'same_event_no'),
    row('P2:d:e', 'same_event_unclear'),
    row('P3:f:g', 'same_event_yes'),                    // yes but nothing valid: not an aligned pair
    // P4: no rows at all (failed answer / never answered)
  ];
  const unverified = [{ pair_id: 'P5:j:k', person_code: 'P5' }];
  it('counts yes / no / unclear / no answer, excluded pairs, and people left without an aligned pair', () => {
    const f = sameEventFlow(pairs, rows);
    expect(f.pairs).toEqual({ total: 5, yes: 2, no: 1, unclear: 1, unverified: 0, not_retried_allowance: 0, not_retried_cap: 0, no_api_answer: 0, no_answer: 1, aligned: 1 });
    expect(f.alignedPairIds).toEqual(['P1:a:b']);
    expect(f.people).toEqual({ total: 4, withAlignedPair: 1, dropped: 3 });
    expect(f.droppedPeople).toEqual(['P2', 'P3', 'P4']);
    expect(sameEventFlowLines(f).join('\n')).toMatch(/same event yes 2 \(aligned 1\), no 1, unclear 1, no usable answer 1[\s\S]*excluded from C1\/C2: 4 pairs.*dropped \(no aligned pair\): 3/);
  });
  it('S3: a verdict whose evidence stayed unverified after its billed attempts is its own flow line: excluded, counted as neither yes, no nor unclear', () => {
    const f = sameEventFlow([...pairs, ...unverified], [...rows, row('P5:j:k', 'same_event_evidence_unverified', false, 1), row('P5:j:k', 'same_event_evidence_unverified', false, 2), row('P5:j:k', 'same_event_evidence_unverified', false, 3)]);
    expect(f.pairs).toEqual({ total: 6, yes: 2, no: 1, unclear: 1, unverified: 1, not_retried_allowance: 0, not_retried_cap: 0, no_api_answer: 0, no_answer: 1, aligned: 1 });
    expect(f.unverifiedAttempts).toEqual({ 3: 1 });
    expect(f.alignedPairIds).toEqual(['P1:a:b']);
    expect(f.droppedPeople).toEqual(['P2', 'P3', 'P4', 'P5']);
    const text = sameEventFlowLines(f).join('\n');
    expect(text).toMatch(/same event yes 2 \(aligned 1\), no 1, unclear 1, no usable answer 1/);
    expect(text).toMatch(/same-event evidence unverified: 1 pairs.*unverified after 3 billed attempts: 1/);
    expect(judgementOf('same_event_evidence_unverified')).toBe('unverified');
  });
  it('own flow lines for requests that were NOT retried: allowance used / refused by the cap (not no_answer, not unverified)', () => {
    const rs = [{ pair_id: 'P6:l:m', person_code: 'P6' }, { pair_id: 'P7:n:o', person_code: 'P7' }, { pair_id: 'P8:p:q', person_code: 'P8' }, { pair_id: 'P9:r:s', person_code: 'P9' }];
    // P9: the API gave no answer in 5 tries (unbilled): its own line
    const f = sameEventFlow(rs, [
      row('P6:l:m', 'retry_allowance_exhausted', false, 1),                                        // API-level failure, allowance used: a failed row
      row('P7:n:o', 'same_event_evidence_unverified', false, 1), row('P7:n:o', 'retry_refused_by_cap', false, 1),   // an unverified answer, then the marker (final, wins)
      row('P8:p:q', 'same_event_evidence_unverified', false, 1), row('P8:p:q', 'same_event_evidence_unverified', false, 2),
      row('P9:r:s', 'unbilled_attempts_exhausted', false, 5),
    ]);
    expect(f.pairs).toMatchObject({ total: 4, not_retried_allowance: 1, not_retried_cap: 1, unverified: 1, no_answer: 0, no_api_answer: 1, yes: 0, aligned: 0 });
    expect(f.unverifiedAttempts).toEqual({ 2: 1 });
    expect(judgementOf('retry_allowance_exhausted')).toBe('not_retried_allowance');
    expect(judgementOf('unbilled_attempts_exhausted')).toBe('no_api_answer');
    const text = sameEventFlowLines(f).join('\n');
    expect(text).toMatch(/not retried: retry allowance used: 1 pairs; not retried: retry refused by the cap: 1 pairs/);
    expect(text).toMatch(/unverified after 2 billed attempts: 1/);
    expect(text).toMatch(/API gave no answer after 5 tries: 1 pairs/);
  });
  it('"unverified after N billed attempts" counts billed attempts including truncated ones (they store no answer row)', async () => {
    // pair P5: attempt 1 truncated (billed, no answer rows), attempt 2 answered with unverified evidence; plus one unbilled expiry in between
    const p = [{ pair_id: 'P5:j:k', person_code: 'P5', a: 'j', b: 'k' }];       // the request key is the two video ids: j_k
    const answered = [row('P5:j:k', 'same_event_evidence_unverified', false, 3)];
    expect(sameEventFlow(p, answered).unverifiedAttempts).toEqual({ 1: 1 });                      // without the raw responses only the stored answer is known
    expect(sameEventFlow(p, answered, new Map([['P5:j:k', 2]])).unverifiedAttempts).toEqual({ 2: 1 });
    const mk = (customId: string, resultType: string, id: number) => ({ id, run_id: 'rt-s4-x', custom_id: customId, result_type: resultType });
    const f = fakeDb({
      rt_alignments: answered.map((r, n) => ({ id: n + 1, run_id: 'rt-s4-x', check_role: 'primary', ...r })),
      rt_raw_responses: [mk('rt-s4-x_j_k_s4_1', 'expired', 1), mk('rt-s4-x_j_k_s4_2', 'succeeded', 2), mk('rt-s4-x_j_k_s4_3', 'succeeded', 3)],
    });
    const flow = await readSameEventFlow(f.db, 'rt-s4-x', p);
    expect(flow.unverifiedAttempts).toEqual({ 2: 1 });                                          // the expired attempt was not billed
    expect(sameEventFlowLines(flow).join('\n')).toMatch(/unverified after 2 billed attempts: 1/);
  });
  it('S3: an unverified first attempt followed by a verified second one counts as the second (only the highest attempt counts)', () => {
    const st = pairStates(unverified, [row('P5:j:k', 'same_event_evidence_unverified', false, 1), row('P5:j:k', 'same_event_yes', false, 2), row('P5:j:k', null, true, 2)]);
    expect(st.get('P5:j:k')).toEqual({ person_code: 'P5', verdict: 'yes', validRows: 1, attempts: 2, listed: 0, missing: 0, yesEarlier: false });
    const last = pairStates(unverified, [row('P5:j:k', 'same_event_yes', false, 1), row('P5:j:k', 'same_event_evidence_unverified', false, 2)]);
    expect(last.get('P5:j:k')!.verdict).toBe('unverified');
    expect(last.get('P5:j:k')!.yesEarlier).toBe(true);                     // counted in the flow as a yes lost on a retry
  });
  it('only the highest attempt of a pair counts', () => {
    const st = pairStates([pairs[0]], [row('P1:a:b', 'same_event_no', false, 1), row('P1:a:b', 'same_event_yes', false, 2), row('P1:a:b', null, true, 2)]);
    expect(st.get('P1:a:b')).toEqual({ person_code: 'P1', verdict: 'yes', validRows: 1, attempts: 2, listed: 0, missing: 0, yesEarlier: false });
  });
  it('a person with one aligned pair stays even when their other pairs are judged no', () => {
    const f = sameEventFlow(pairs.slice(0, 2), [row('P1:a:b', 'same_event_yes'), row('P1:a:b', null, true), row('P1:b:c', 'same_event_no')]);
    expect(f.people).toEqual({ total: 1, withAlignedPair: 1, dropped: 0 });
  });
});

describe('recall check pieces', () => {
  const pool = Array.from({ length: 40 }, (_, i) => ({ pair_id: `P${i % 12}:v${i}:w${i}`, person_code: `P${i % 12}`, a: `v${i}`, b: `w${i}`, kind: 'consecutive' as const }));
  it('samples a seeded subset, independent of the input order, 15 by default', () => {
    const a = sampleRecallPairs(pool, 'rt-recall-v1', 15);
    expect(a).toHaveLength(15);
    expect(sampleRecallPairs([...pool].reverse(), 'rt-recall-v1', 15)).toEqual(a);
    expect(sampleRecallPairs(pool, 'another-seed', 15).map((p) => p.pair_id)).not.toEqual(a.map((p) => p.pair_id));
    expect(new Set(a.map((p) => p.pair_id)).size).toBe(15);
  });
  it('the recall plan keeps the primary s3/s2 runs and the sampled pairs only; refuses a pool smaller than the sample', () => {
    const primary = { s3_run_id: 'rt-s3-pilot', s2_run_id: 'rt-s2-pilot', people: [...new Set(pool.map((p) => p.person_code))].map((c) => ({ person_code: c, group: '2' as const, videos: [] })), pairs: pool };
    const { plan, sampled } = recallPlan(primary, 'rt-recall-v1', 15);
    expect(plan.pairs).toEqual(sampled);
    expect(plan.s3_run_id).toBe('rt-s3-pilot');
    expect(new Set(plan.people.map((p) => p.person_code))).toEqual(new Set(sampled.map((p) => p.person_code)));
    expect(() => recallPlan({ ...primary, pairs: pool.slice(0, 14) })).toThrow(RecallCheckError);
    expect(recallParams({ primaryRunId: 'x', primaryModel: 'm', modelEnv: 'RT_MODEL_RECALL', seed: 's', sampleSize: 15, poolSize: 40, pairIds: ['b', 'a'] })).toMatchObject({ check_role: 'recall_check', pool_pairs: 40 });
  });
  it('N3: the recall model must be set explicitly in RT_MODEL_RECALL and differ from the primary model; no fallback to the other models', () => {
    // opaque ids on purpose: the code never needs to know which is Haiku or Sonnet
    expect(recallModelEnv('m-small', { RT_MODEL_ALIGN: 'm-small', RT_MODEL_SEGMENT: 'm-small', RT_MODEL_RECALL: 'm-big' })).toEqual({ envName: 'RT_MODEL_RECALL', model: 'm-big' });
    expect(() => recallModelEnv('m-small', { RT_MODEL_ALIGN: 'm-small', RT_MODEL_SEGMENT: 'm-big' })).toThrow(/RT_MODEL_RECALL is not set/);       // used to fall back to RT_MODEL_SEGMENT
    expect(() => recallModelEnv('m-big', { RT_MODEL_ALIGN: 'm-small', RT_MODEL_SEGMENT: 'm-big' })).toThrow(RecallCheckError);
    expect(() => recallModelEnv('m-small', {})).toThrow(/RT_MODEL_RECALL is not set/);
    expect(() => recallModelEnv('m-small', { RT_MODEL_RECALL: '   ' })).toThrow(/RT_MODEL_RECALL is not set/);
    expect(() => recallModelEnv('m-small', { RT_MODEL_ALIGN: 'm-small', RT_MODEL_SEGMENT: 'm-big', RT_MODEL_RECALL: 'm-small' })).toThrow(/same model the primary/);
  });
  it('compares CONTRADICTORY detail pairs and same-event verdicts; every disagreement is listed with ids only', () => {
    const r = (pair_id: string, a: number | null, b: number | null, change_code: string | null, valid = true, attempt = 1, error: string | null = null) => ({ pair_id, attempt, detail_id_a: a, detail_id_b: b, change_code, valid, error });
    const primary = [
      r('p1', null, null, null, false, 1, 'same_event_yes'), r('p1', 1, 2, 'CONTRADICTORY'), r('p1', 3, 4, 'CONTRADICTORY'),
      r('p2', null, null, null, false, 1, 'same_event_yes'), r('p2', 5, 6, 'CONSISTENT'),
      r('p3', null, null, null, false, 1, 'same_event_yes'), r('p3', 7, 8, 'CONSISTENT'),
    ];
    const recall = [
      r('p1', null, null, null, false, 1, 'same_event_yes'), r('p1', 1, 2, 'CONTRADICTORY'), r('p1', 3, 4, 'CONSISTENT'),     // 3-4: primary only
      r('p2', null, null, null, false, 1, 'same_event_yes'), r('p2', 5, 6, 'CONTRADICTORY'),                                  // recall only
      r('p3', null, null, null, false, 1, 'same_event_no'),                                                                    // verdict differs
    ];
    const c = compareRecall(['p3', 'p1', 'p2'], primary, recall);
    expect(c).toMatchObject({ pairs: 3, both: 1, recallOnly: [{ pair_id: 'p2', detail_id_a: 5, detail_id_b: 6 }], primaryOnly: [{ pair_id: 'p1', detail_id_a: 3, detail_id_b: 4 }] });
    expect(c.sameEventDiffs).toEqual([{ pair_id: 'p3', primary: 'yes', recall: 'no' }]);
    expect(c.pairsWithoutAnswer).toEqual({ primary: [], recall: [] });          // a judgement counts as an answer
    const text = recallReportLines(c).join('\n');
    expect(text).toMatch(/3 pairs; CONTRADICTORY by both models: 1; recall check only \(possible misses\): 1; primary only: 1/);
    expect(text).toMatch(/recall-only  p2  detail A 5  detail B 6/);
    expect(text).toMatch(/same-event verdict differs  p3  primary yes  recall check no/);
    expect(compareRecall(['p9'], [], []).pairsWithoutAnswer).toEqual({ primary: ['p9'], recall: ['p9'] });
  });
});

describe('experiencer display name for S2', () => {
  it('cleans to one short line, without quotes or control characters', () => {
    expect(cleanDisplayName('  Jane \n "Q"  Public\u0000 ')).toBe('Jane Q Public');
    expect(cleanDisplayName('x')).toBeNull();
    expect(cleanDisplayName(null)).toBeNull();
    expect(cleanDisplayName('a'.repeat(300))).toHaveLength(80);
    expect(nameFromKey('named:jane-doe')).toBe('jane doe');
    expect(nameFromKey('anon:v1')).toBeNull();
  });
  it('profile persons come from experiencer_profiles, others from nde_vids.experiencerFullName of that video, named keys last; anon has none', async () => {
    const f = fakeDb({
      experiencer_profiles: [{ id: 7, full_name: 'Pat Profile' }, { id: 8, full_name: '' }],
      nde_vids: [{ videoId: 'v1', experiencerFullName: 'Ignored Because Profile Wins' }, { videoId: 'v2', experiencerFullName: 'Vic Video' }, { videoId: 'v3', experiencerFullName: null }, { videoId: 'v4', experiencerFullName: null }, { videoId: 'v5', experiencerFullName: 'Profile Blank' }],
    });
    const m = await loadDisplayNames(f.db, [
      { video_id: 'v1', person_key: 'profile:7' }, { video_id: 'v2', person_key: 'named:vic-video' }, { video_id: 'v3', person_key: 'named:nina-named' },
      { video_id: 'v4', person_key: 'anon:v4' }, { video_id: 'v5', person_key: 'profile:8' },
    ]);
    expect(Object.fromEntries(m)).toEqual({ v1: 'Pat Profile', v2: 'Vic Video', v3: 'nina named', v4: null, v5: 'Profile Blank' });
    expect(f.ops.every((o) => o.op === 'select')).toBe(true);
  });
  it('the message starts with the name, or says it is not known', () => {
    expect(s2UserPrefix('Pat Profile')).toBe('Experiencer name (from the public video listing): Pat Profile\n\nTranscript:\n\n');
    expect(s2UserPrefix(null)).toMatch(/: not known\n\nTranscript:/);
  });
});

describe('long-run reuse of the full run', () => {
  const full = [{ person_code: 'P1', group: '6+' as const, videos: ['a1', 'a2', 'a3', 'a4'] }, { person_code: 'P2', group: '6+' as const, videos: ['b1', 'b2', 'b3', 'b4'] }];
  const long = [{ person_code: 'P1', group: '6+' as const, videos: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'] }, { person_code: 'P3', group: '6+' as const, videos: ['c1', 'c2'] }];
  it('reuses what the full run coded for the same person and codes only the extras', () => {
    const re = reusableVideos(long, full);
    expect(re).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(long.map((p) => ownVideos(p.videos, { videos: re }))).toEqual([['a5', 'a6'], ['c1', 'c2']]);
    expect(ownVideos(['x', 'y'], undefined)).toEqual(['x', 'y']);
  });
  it('a telling the full run holds under ANOTHER person is not reused', () => {
    expect(reusableVideos([{ person_code: 'P9', group: '6+', videos: ['a1', 'z1'] }], full)).toEqual([]);
  });
  it('groups ids by the run that holds them', () => {
    expect([...groupByRun(['a1', 'a5', 'c1'], 'long', { videos: ['a1'] }, 'full')]).toEqual([['full', ['a1']], ['long', ['a5', 'c1']]]);
    expect([...groupByRun(['a1'], 'long', undefined, undefined)]).toEqual([['long', ['a1']]]);
  });
  it('S2 segments and S3 details are read from the run that holds each telling', async () => {
    const seg = (run_id: string, video_id: string, id: number) => ({ id, run_id, video_id, attempt: 1, seq: 0, speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: null, start_quote: 'q', end_quote: 'q', start_norm_offset: 0, end_norm_offset: 1, target_person_confident: true, valid: true, error: null });
    const det = (run_id: string, video_id: string, id: number) => ({ id, run_id, video_id, attempt: 1, row_kind: 'detail', seq: 1, segment_id: id, segment_type: 'NDE', origin: 'VOLUNTEERED', detail_text: 't', quote: 'q', quote_verified: true, valid: true });
    const f = fakeDb({
      rt_segments: [seg('s2-full', 'a1', 1), seg('s2-long', 'a5', 2), seg('s2-long', 'a1', 3)],           // a stray long-run row for a reused video must not be read
      rt_details: [det('s3-full', 'a1', 10), det('s3-long', 'a5', 11), det('s3-long', 'a1', 12)],
    });
    const reuse = { s2_run_id: 's2-full', s3_run_id: 's3-full', videos: ['a1'] };
    const segs = await readS2SegmentsFor(f.db, { s2_run_id: 's2-long', reuse }, ['a1', 'a5']);
    expect([...segs].map(([v, rows]) => [v, rows.map((r) => r.id)]).sort()).toEqual([['a1', [1]], ['a5', [2]]]);
    const dets = await readS3DetailsFor(f.db, { s3_run_id: 's3-long', reuse }, ['a1', 'a5']);
    expect([...dets].map(([v, rows]) => [v, rows.map((r) => r.id)]).sort()).toEqual([['a1', [10]], ['a5', [11]]]);
  });
});

describe('requests that failed without a model answer have their own exclusion reasons (S2, S3, S4)', () => {
  it('failedForGoodReason maps the four final failures; anything else is not one of them', () => {
    expect(failedForGoodReason(['retry_allowance_exhausted'])).toBe('not_retried_allowance');
    expect(failedForGoodReason([null, 'retry_refused_by_cap'])).toBe('not_retried_cap');
    expect(failedForGoodReason(['unbilled_attempts_exhausted'])).toBe('no_api_answer');
    expect(failedForGoodReason(['truncated_at_output_cap_64000'])).toBe('truncated_at_cap');   // an S3 telling cut off at the cap
    expect(failedForGoodReason(['json_parse_error', null, undefined])).toBeNull();
    expect(EXCLUSION_LABELS.no_api_answer).toBe('API gave no answer after 5 tries');
  });
  it('S3 -> S4: the final attempt of a telling decides; no_api_answer is not details_failed', () => {
    expect(notRetriedReason([{ attempt: 5, error: 'unbilled_attempts_exhausted' }])).toBe('no_api_answer');
    expect(notRetriedReason([{ attempt: 1, error: 'unbilled_attempts_exhausted' }, { attempt: 2, error: null }])).toBeNull();
    expect(notRetriedReason([])).toBeNull();
    expect(notRetriedReason([{ attempt: 1, error: 'truncated_at_output_cap_64000' }])).toBe('truncated_at_cap');
  });
});
