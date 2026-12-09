/**
 * A small synthetic world for the S6 (section 8a marking) tests: made-up transcripts, S2 segments, S3 details, S4 alignments and a recall run,
 * in the in-memory fake database. Not a *.test.ts file. No real text: every word is generated.
 */
import { sha256Hex } from '../lib/hash';
import { normalize, tokenize } from '../lib/quotes';
import { fakeDb, type FakeDb, type Row } from './fakes';

export const IDS = { snap: 'rt-s0-test', s2: 'rt-s2-t', s3: 'rt-s3-t', s4: 'rt-s4-t', recall: 'rt-s4-recall-t' };

/** Region layout of a transcript: 6 regions of 400 tokens. */
const REGIONS: Array<{ speaker: 'EXPERIENCER' | 'INTERVIEWER'; type: 'NDE' | 'BACKSTORY' | 'AFTER' | 'OTHER' }> = [
  { speaker: 'EXPERIENCER', type: 'NDE' }, { speaker: 'INTERVIEWER', type: 'OTHER' }, { speaker: 'EXPERIENCER', type: 'BACKSTORY' },
  { speaker: 'EXPERIENCER', type: 'NDE' }, { speaker: 'INTERVIEWER', type: 'OTHER' }, { speaker: 'EXPERIENCER', type: 'AFTER' },
];
const REGION = 400;
const DETAIL_REGIONS = [0, 2, 3];

export interface World {
  f: FakeDb;
  videos: string[];
  people: Array<{ person_code: string; videos: string[] }>;
  pairs: Array<{ pair_id: string; person_code: string; a: string; b: string; kind: 'consecutive' | 'first_last' }>;
  texts: Map<string, string>;
  /** the expected stored code of each primary alignment row id */
  codeOfRow: Map<number, string>;
  /** primary alignment row ids by code */
  rowsByCode: Map<string, number[]>;
  recallPairIds: string[];
}

export interface WorldOptions {
  people?: number;
  /** tellings per person */
  tellings?: number;
  /** alignment rows per pair */
  rowsPerPair?: number;
  /** drop the timestamps of this video index (no captions) */
  noCaptionsFor?: number[];
  /** garble every n-th caption line (its words are not the transcript's, so a passage starting near it is not found in the captions) */
  garbleEvery?: number;
}

const CYCLE = [
  ...Array(14).fill('CONSISTENT'), ...Array(8).fill('SIMILAR'), 'CONTRADICTORY', ...Array(6).fill('OMITTED'), ...Array(5).fill('NEW'),
  ...Array(2).fill('OTHER'), ...Array(4).fill('NOT_COVERED'),
] as string[];
const SUBTYPES = ['MORE_SPECIFIC', 'LESS_SPECIFIC', 'OTHER_SHIFT'];

function transcriptOf(video: string): string {
  const words: string[] = [];
  for (let i = 0; i < REGION * REGIONS.length; i++) {
    let w = `${video.replace(/[^a-z0-9]/gi, '')}x${i}`;
    if (i % 7 === 6) w += ',';
    if (i % 19 === 18) w += '.';
    if (i % 23 === 5) w = w[0].toUpperCase() + w.slice(1);
    words.push(w);
  }
  return words.join(' ');
}

export function makeWorld(o: WorldOptions = {}): World {
  const nPeople = o.people ?? 4, nTell = o.tellings ?? 3, rows = o.rowsPerPair ?? 34;
  const people: World['people'] = [];
  const videos: string[] = [];
  for (let p = 0; p < nPeople; p++) {
    const vs = Array.from({ length: nTell }, (_, t) => `vid${p}t${t}`);
    people.push({ person_code: `P${String(p + 1).padStart(4, '0')}`, videos: vs });
    videos.push(...vs);
  }
  const texts = new Map(videos.map((v) => [v, transcriptOf(v)]));
  const norm = new Map(videos.map((v) => [v, tokenize(normalize(texts.get(v)!))]));
  const startOf = (v: string, tok: number) => norm.get(v)!.slice(0, tok).reduce((s, t) => s + t.length + 1, 0);
  const quoteAt = (v: string, tok: number, n = 8) => norm.get(v)!.slice(tok, tok + n).join(' ');

  const segments: Row[] = [];
  const segIdOf = new Map<string, number[]>();
  let segId = 0;
  for (const v of videos) {
    const ids: number[] = [];
    REGIONS.forEach((r, seq) => {
      const from = seq * REGION, last = from + REGION - 6;
      segId++; ids.push(segId);
      segments.push({
        id: segId, run_id: IDS.s2, snapshot_run_id: IDS.snap, video_id: v, attempt: 1, seq, speaker: r.speaker, segment_type: r.type, event_id: null,
        start_quote: quoteAt(v, from, 6), end_quote: quoteAt(v, last, 6), start_norm_offset: startOf(v, from), end_norm_offset: startOf(v, last),
        target_person_confident: true, valid: true, error: null,
      });
    });
    segIdOf.set(v, ids);
  }

  // details are made by the alignment rows that name them; each video hands out token slots in its experiencer NDE / BACKSTORY regions
  const details: Row[] = [];
  const slot = new Map<string, number>();
  let detailId = 0;
  const addDetail = (v: string, origin = 'VOLUNTEERED'): number => {
    const n = slot.get(v) ?? 0; slot.set(v, n + 1);
    const region = DETAIL_REGIONS[n % DETAIL_REGIONS.length];
    const tok = region * REGION + 20 + 12 * Math.floor(n / DETAIL_REGIONS.length);
    detailId++;
    details.push({
      id: detailId, run_id: IDS.s3, snapshot_run_id: IDS.snap, video_id: v, attempt: 1, seq: detailId, row_kind: 'detail', segment_id: segIdOf.get(v)![region], segment_type: REGIONS[region].type,
      origin, telling_code: null, term: null, detail_text: `detail text ${detailId}`, quote: quoteAt(v, tok), quote_verified: true, quote_norm_offset: startOf(v, tok), valid: true, error: null,
    });
    return detailId;
  };

  const pairs: World['pairs'] = [];
  for (const p of people) {
    const t = p.videos;
    for (let i = 0; i + 1 < t.length; i++) pairs.push({ pair_id: `${p.person_code}:${t[i]}:${t[i + 1]}`, person_code: p.person_code, a: t[i], b: t[i + 1], kind: 'consecutive' });
    if (t.length >= 3) pairs.push({ pair_id: `${p.person_code}:${t[0]}:${t[t.length - 1]}`, person_code: p.person_code, a: t[0], b: t[t.length - 1], kind: 'first_last' });
  }

  const primary: Row[] = [];
  const recall: Row[] = [];
  const codeOfRow = new Map<number, string>();
  const rowsByCode = new Map<string, number[]>();
  let alignId = 0;
  const recallPairIds = pairs.slice(0, 4).map((x) => x.pair_id);
  const base = (pr: World['pairs'][number], run: string, role: string, model: string): Row => ({
    run_id: run, snapshot_run_id: IDS.snap, check_role: role, pair_id: pr.pair_id, person_code: pr.person_code, pair_kind: pr.kind, video_id_a: pr.a, video_id_b: pr.b, attempt: 1,
    model, model_version: null, prompt_hash: 'h', raw_response_id: 1, created_at: '2026-12-08T00:00:00Z',
  });
  const blank = { detail_id_a: null, detail_id_b: null, story_part: null, covered: null, change_code: null, similar_subtype: null, quote_a: null, quote_b: null, quote_a_verified: false, quote_b_verified: false, quote_a_norm_offset: null, quote_b_norm_offset: null };
  pairs.forEach((pr, pi) => {
    const judgement = (run: string, role: string, model: string, verdict: string): Row => ({
      ...base(pr, run, role, model), ...blank, id: ++alignId, valid: false, error: `same_event_${verdict}`,
      quote_a: quoteAt(pr.a, 40), quote_b: quoteAt(pr.b, 40), quote_a_verified: true, quote_b_verified: true, quote_a_norm_offset: startOf(pr.a, 40), quote_b_norm_offset: startOf(pr.b, 40),
    });
    primary.push(judgement(IDS.s4, 'primary', 'm1', 'yes'));
    const inRecall = recallPairIds.includes(pr.pair_id);
    const recallIndex = recallPairIds.indexOf(pr.pair_id);
    recall.push(...(inRecall ? [judgement(IDS.recall, 'recall_check', 'm2', recallIndex === 2 ? 'no' : 'yes')] : []));
    for (let r = 0; r < rows; r++) {
      let code = CYCLE[(pi * 7 + r * 3) % CYCLE.length];
      if (pi === 0 && r === 3) code = 'CONTRADICTORY';        // primary-only contradiction (the recall model says CONSISTENT)
      if (pi === 1 && r === 4) code = 'SIMILAR';              // recall-only contradiction (the recall model says CONTRADICTORY)
      if (pi === 0 && r === 4) code = 'CONSISTENT';
      const both = !['OMITTED', 'NEW', 'NOT_COVERED'].includes(code);
      const aOnly = code === 'OMITTED' || (code === 'NOT_COVERED' && r % 2 === 0), bOnly = code === 'NEW' || (code === 'NOT_COVERED' && !aOnly);
      const da = both || aOnly ? addDetail(pr.a, r % 11 === 0 ? 'SPECIFIC_Q' : 'VOLUNTEERED') : null;
      const db = both || bOnly ? addDetail(pr.b) : null;
      const sub = code === 'SIMILAR' ? SUBTYPES[(pi + r) % 3] : null;
      const qa = da ? details[da - 1] : null, qb = db ? details[db - 1] : null;
      const row = (run: string, role: string, model: string, c: string, s: string | null): Row => ({
        ...base(pr, run, role, model), id: ++alignId, detail_id_a: da, detail_id_b: db, story_part: `story part ${r % 5}`, covered: c !== 'NOT_COVERED', change_code: c, similar_subtype: s,
        quote_a: qa ? qa.quote : null, quote_b: qb ? qb.quote : null, quote_a_verified: !!qa, quote_b_verified: !!qb,
        quote_a_norm_offset: qa ? qa.quote_norm_offset : null, quote_b_norm_offset: qb ? qb.quote_norm_offset : null, valid: true, error: null,
      });
      const pRow = row(IDS.s4, 'primary', 'm1', code, sub);
      primary.push(pRow);
      codeOfRow.set(pRow.id as number, code);
      (rowsByCode.get(code) ?? rowsByCode.set(code, []).get(code)!).push(pRow.id as number);
      if (inRecall && recallIndex !== 2) {
        let rc = code, rs = sub;
        if (pi === 0 && r === 3) { rc = 'CONSISTENT'; rs = null; }
        if (pi === 1 && r === 4) { rc = 'CONTRADICTORY'; rs = null; }
        recall.push(row(IDS.recall, 'recall_check', 'm2', rc, rs));
      }
    }
  });

  const snapshot: Row[] = videos.map((v, i) => ({
    run_id: IDS.snap, video_id: v, person_key: `anon:${v}`, person_code: people.find((p) => p.videos.includes(v))!.person_code, transcript_column: 'subtitles_punctuated',
    transcript_sha256: sha256Hex(texts.get(v)!), word_count: REGION * REGIONS.length, upload_date: `2020-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`, created_at_source: '2020-02-01T00:00:00Z',
    title: `Title of ${v}`, channel_name: 'Some Channel', description: null, cutoff_ts: '2026-12-07T00:00:00Z',
  }));
  const vids: Row[] = videos.map((v, i) => {
    const words = texts.get(v)!.split(' ');
    const lines = [];
    for (let k = 0; k < words.length; k += 8) lines.push({ start: 5 * (k / 8), duration: 5, text: o.garbleEvery && (k / 8) % o.garbleEvery === 1 ? words.slice(k, k + 8).map((_w, j) => `zz${k + j}`).join(' ') : words.slice(k, k + 8).join(' ') });
    return { videoId: v, subtitles_punctuated: texts.get(v)!, subtitles_cleaned: null, subtitles: null, raw_timestamped_subtitles: (o.noCaptionsFor ?? []).includes(i) ? null : { data: lines }, title: v };
  });
  const plan = (extra: Record<string, unknown>) => ({ people: people.map((p) => ({ ...p, group: 'g' })), ...extra });
  const runs: Row[] = [
    { id: IDS.snap, stage: 'S0', status: 'completed', params: { summary: { videos: videos.length } }, batch_ids: [] },
    { id: IDS.s2, stage: 'S2', status: 'completed', snapshot_run_id: IDS.snap, model: 'm1', params: { mode: 'pilot', snapshot_run_id: IDS.snap, plan: plan({}) }, batch_ids: [] },
    { id: IDS.s3, stage: 'S3', status: 'completed', snapshot_run_id: IDS.snap, model: 'm1', params: { mode: 'pilot', snapshot_run_id: IDS.snap, span_rule: 'tiled-v1', detail_segment_rule: 'reassign-v1', plan: plan({ s2_run_id: IDS.s2 }) }, batch_ids: [] },
    { id: IDS.s4, stage: 'S4', status: 'completed', snapshot_run_id: IDS.snap, model: 'm1', params: { mode: 'pilot', snapshot_run_id: IDS.snap, span_rule: 'tiled-v1', plan: plan({ s3_run_id: IDS.s3, s2_run_id: IDS.s2, pairs }) }, batch_ids: [] },
    { id: IDS.recall, stage: 'S4', status: 'completed', snapshot_run_id: IDS.snap, model: 'm2', params: { mode: 'pilot', snapshot_run_id: IDS.snap, span_rule: 'tiled-v1', plan: plan({ s3_run_id: IDS.s3, s2_run_id: IDS.s2, pairs }), recall_check: { primary_run_id: IDS.s4, pair_ids: recallPairIds, seed: 'rt-recall-v1' } }, batch_ids: [] },
  ];
  // telling-code rows and an invalid detail row that the S3 sample must never pick
  const extra: Row[] = [];
  for (const v of videos) {
    for (const [i, c] of ['MEANING', 'SET_PIECE'].entries()) {
      detailId++;
      extra.push({ id: detailId, run_id: IDS.s3, snapshot_run_id: IDS.snap, video_id: v, attempt: 1, seq: 900 + i, row_kind: 'telling_code', segment_id: null, segment_type: null, origin: null, telling_code: c, term: null, detail_text: 'telling code row', quote: quoteAt(v, 5), quote_verified: true, quote_norm_offset: startOf(v, 5), valid: true, error: null });
    }
    detailId++;
    extra.push({ id: detailId, run_id: IDS.s3, snapshot_run_id: IDS.snap, video_id: v, attempt: 1, seq: 950, row_kind: 'detail', segment_id: null, segment_type: null, origin: null, telling_code: null, term: null, detail_text: null, quote: null, quote_verified: false, quote_norm_offset: null, valid: false, error: 'quote_not_found' });
  }
  const f = fakeDb({ rt_runs: runs, rt_snapshot: snapshot, rt_segments: segments, rt_details: [...details, ...extra], rt_alignments: [...primary, ...recall], nde_vids: vids, rt_marks: [] });
  return { f, videos, people, pairs, texts, codeOfRow, rowsByCode, recallPairIds };
}
