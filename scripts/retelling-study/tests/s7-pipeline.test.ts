import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { planSha256 } from '../lib/stage-common';
import { analyse, type AnalyseOptions } from '../s7/analyse';
import { assemble, normTerm, rulingOf, statedMs, type RawAlignment, type RawDetail, type RawS7Data } from '../s7/assemble';
import { BOOTSTRAP_RESAMPLES, FROZEN_PLAN_COMMIT, RESEARCH_DIR } from '../s7/config';
import { loadS7, S7LoadError } from '../s7/load';
import { assertNoIdentifiers, buildFlow, buildReport, buildTables, decisionText, frozenCommitIn, frozenPlanCommit, writeOutputs, type ReportMeta } from '../s7/report';
import { main } from '../s7/run';
import { writeCount, fakeDb } from './fakes';
import { IDS, makeWorld } from './s6-world';

const FULL: AnalyseOptions = { confirmatoryRun: true };

// ---- a small raw world, every number countable on paper -------------------------------------------------------------------------
// Person P0001: tellings v1a < v1b < v1c ; person P0002: v2a < v2b.
const det = (id: number, video: string, type: string | null, origin: string, extra: Partial<RawDetail> = {}): RawDetail => ({ id, video_id: video, attempt: 1, row_kind: 'detail', segment_type: type, origin, quote: 'a quote', valid: true, ...extra });
const tc = (id: number, video: string, code: string, extra: Partial<RawDetail> = {}): RawDetail => ({ id, video_id: video, attempt: 1, row_kind: 'telling_code', telling_code: code, segment_type: null, origin: null, quote: 'one two three', valid: true, ...extra });
let alId = 0;
const al = (pair_id: string, person_code: string, a: string, b: string, o: Partial<RawAlignment> = {}): RawAlignment => ({
  id: ++alId, pair_id, person_code, pair_kind: 'consecutive', video_id_a: a, video_id_b: b, attempt: 1, detail_id_a: null, detail_id_b: null, change_code: null, covered: true, valid: true, error: null, ...o,
});
const verdict = (pair_id: string, person: string, a: string, b: string, v: string, attempt = 1) => al(pair_id, person, a, b, { attempt, valid: false, error: `same_event_${v}` });

function rawWorld(): RawS7Data {
  alId = 0;
  const P1 = 'P0001', P2 = 'P0002';
  const pAB = `${P1}:v1a:v1b`, pBC = `${P1}:v1b:v1c`, pAC = `${P1}:v1a:v1c`, pXY = `${P2}:v2a:v2b`;
  const details: RawDetail[] = [
    det(1, 'v1a', 'NDE', 'VOLUNTEERED'), det(2, 'v1b', 'NDE', 'VOLUNTEERED'),            // pair AB attempt 2: CONSISTENT NDE
    det(3, 'v1a', 'BACKSTORY', 'VOLUNTEERED'), det(4, 'v1b', 'BACKSTORY', 'VOLUNTEERED'),  // CONTRADICTORY BACKSTORY (id ruled 'agree')
    det(5, 'v1a', 'NDE', 'VOLUNTEERED'),                                                 // OMITTED NDE
    det(6, 'v1b', 'NDE', 'SPECIFIC_Q'),                                                  // NEW NDE after a specific question
    det(7, 'v1a', 'NDE', 'VOLUNTEERED'), det(8, 'v1b', 'BACKSTORY', 'VOLUNTEERED'),        // a matched pair across parts (MIXED)
    det(9, 'v1a', 'NDE', 'VOLUNTEERED'),                                                 // NOT_COVERED
    det(10, 'v1a', 'NDE', 'VOLUNTEERED'), det(11, 'v1b', 'NDE', 'VOLUNTEERED'),          // attempt 1 only (superseded)
    det(20, 'v2a', 'NDE', 'VOLUNTEERED'), det(21, 'v2b', 'NDE', 'VOLUNTEERED'),
    tc(30, 'v1a', 'MEANING'), tc(31, 'v1b', 'MEANING'), tc(32, 'v1b', 'MEANING'), tc(33, 'v1a', 'TEMPLATE_TERM', { term: 'The Light!' }), tc(34, 'v1b', 'TEMPLATE_TERM', { term: 'the light' }), tc(35, 'v1b', 'TEMPLATE_TERM', { term: 'Veil' }),
    tc(36, 'v1a', 'SET_PIECE', { quote: 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12' }), tc(37, 'v1b', 'SET_PIECE', { quote: 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12' }),
    tc(38, 'v1a', 'CERTAINTY', { valid: false }),
  ];
  const alignments: RawAlignment[] = [
    // pair AB: attempt 1 said yes with one row; attempt 2 (final) says yes with these rows
    verdict(pAB, P1, 'v1a', 'v1b', 'yes', 1), al(pAB, P1, 'v1a', 'v1b', { attempt: 1, detail_id_a: 10, detail_id_b: 11, change_code: 'CONSISTENT' }),
    verdict(pAB, P1, 'v1a', 'v1b', 'yes', 2),
    al(pAB, P1, 'v1a', 'v1b', { attempt: 2, detail_id_a: 1, detail_id_b: 2, change_code: 'CONSISTENT' }),
    al(pAB, P1, 'v1a', 'v1b', { attempt: 2, detail_id_a: 3, detail_id_b: 4, change_code: 'CONTRADICTORY' }),            // id 5 below is set from the returned row
    al(pAB, P1, 'v1a', 'v1b', { attempt: 2, detail_id_a: 5, change_code: 'OMITTED' }),
    al(pAB, P1, 'v1a', 'v1b', { attempt: 2, detail_id_b: 6, change_code: 'NEW' }),
    al(pAB, P1, 'v1a', 'v1b', { attempt: 2, detail_id_a: 7, detail_id_b: 8, change_code: 'SIMILAR' }),
    al(pAB, P1, 'v1a', 'v1b', { attempt: 2, detail_id_a: 9, change_code: 'NOT_COVERED', covered: false }),
    al(pAB, P1, 'v1a', 'v1b', { attempt: 2, detail_id_a: 99, change_code: 'OMITTED' }),                              // a detail id that was never loaded
    al(pAB, P1, 'v1a', 'v1b', { attempt: 2, detail_id_a: 5, valid: false, error: 'detail_not_aligned' }),
    // pair BC: judged a different event -> excluded
    verdict(pBC, P1, 'v1b', 'v1c', 'no'),
    // pair AC (first_last): judged yes but no valid row -> not aligned
    verdict(pAC, P1, 'v1a', 'v1c', 'yes'), al(pAC, P1, 'v1a', 'v1c', { valid: false, error: 'detail_not_aligned', detail_id_a: 1 }),
    // person 2: one aligned pair with one consistent row
    verdict(pXY, P2, 'v2a', 'v2b', 'yes'), al(pXY, P2, 'v2a', 'v2b', { detail_id_a: 20, detail_id_b: 21, change_code: 'CONSISTENT' }),
  ];
  const contra = alignments.find((x) => x.change_code === 'CONTRADICTORY')!;
  return {
    plan: {
      people: [{ person_code: P1, videos: ['v1a', 'v1b', 'v1c'] }, { person_code: P2, videos: ['v2a', 'v2b'] }],
      pairs: [
        { pair_id: pAB, person_code: P1, a: 'v1a', b: 'v1b', kind: 'consecutive' }, { pair_id: pBC, person_code: P1, a: 'v1b', b: 'v1c', kind: 'consecutive' },
        { pair_id: pAC, person_code: P1, a: 'v1a', b: 'v1c', kind: 'first_last' }, { pair_id: pXY, person_code: P2, a: 'v2a', b: 'v2b', kind: 'consecutive' },
      ],
    },
    alignments, details,
    snapshot: [
      { video_id: 'v1a', upload_date: '2015-01-01T00:00:00Z', created_at_source: '2020-01-01T00:00:00Z', title: 'Interview recorded June 2014', description: null },
      { video_id: 'v1b', upload_date: '2023-01-01T00:00:00Z', created_at_source: '2023-02-01T00:00:00Z', title: 'Interview filmed 2022-06-16', description: null },
      { video_id: 'v1c', upload_date: '2024-01-01T00:00:00Z', created_at_source: '2024-02-01T00:00:00Z', title: 'No date here', description: null },
      { video_id: 'v2a', upload_date: null, created_at_source: '2019-01-01T00:00:00Z', title: 'x', description: null },
      { video_id: 'v2b', upload_date: '2021-01-01T00:00:00Z', created_at_source: '2021-02-01T00:00:00Z', title: 'x', description: null },
    ],
    reviews: new Map([[contra.id, 'agree']]),
    experiencerWords: new Map([['v1a', 1000], ['v1b', 600], ['v1c', null], ['v2a', 200], ['v2b', 300]]),
    snapshotVideos: new Map([['P0001', 5], ['P0002', 2]]),       // the snapshot holds more tellings of P0001 than the 3 coded
  };
}

describe('S7 assemble: the rules of the loader-to-model step, on a small raw world', () => {
  const raw = rawWorld();
  const a = assemble(raw);
  const p1 = a.persons.find((p) => p.key === 'P0001')!;
  const p2 = a.persons.find((p) => p.key === 'P0002')!;

  it('only pairs judged "same event: yes" with a valid row are aligned; the rest are counted, not analysed', () => {
    expect(a.sameEvent.pairs).toMatchObject({ total: 4, yes: 3, no: 1, aligned: 2 });
    expect(a.sameEvent.people).toMatchObject({ total: 2, withAlignedPair: 2, dropped: 0 });
    expect([p1.pairs.length, p2.pairs.length]).toEqual([1, 1]);
  });

  it('flow counts of rows, by part: final attempt only, each exclusion counted once', () => {
    // rows of the final attempt of pair AB (attempt 1 is superseded) + 1 of person 2
    expect(a.rows).toEqual({
      // NDE: consistent, omitted, new, not covered, the invalid detail_not_aligned row (it names detail 5) and person 2's consistent row;
      // BACKSTORY: the contradiction; neither: the mixed-part row and the row naming a detail that was never loaded
      total: { NDE: 6, BACKSTORY: 1, neither: 2 },
      invalid: { NDE: 1, BACKSTORY: 0, neither: 0 },
      missingDetail: { NDE: 0, BACKSTORY: 0, neither: 1 },
      notCovered: { NDE: 1, BACKSTORY: 0, neither: 0 },
      mixedPart: 1,
      kept: { NDE: 4, BACKSTORY: 1, neither: 0 },
      notVolunteered: { NDE: 1, BACKSTORY: 0, neither: 0 },
    });
    expect(p1.pairs[0].rows.length).toBe(5);       // kept rows incl. the MIXED one
    expect(p1.pairs[0].rows.some((r) => r.code === 'NOT_COVERED' as string)).toBe(false);
  });

  it('the part of a row comes from its details; origins are kept; a detail after a specific question is marked', () => {
    const rows = p1.pairs[0].rows;
    expect(rows.map((r) => [r.code, r.part])).toEqual([['CONSISTENT', 'NDE'], ['CONTRADICTORY', 'BACKSTORY'], ['OMITTED', 'NDE'], ['NEW', 'NDE'], ['SIMILAR', 'MIXED']]);
    expect(rows.find((r) => r.code === 'NEW')!.originB).toBe('SPECIFIC_Q');
  });

  it('owner rulings reach the contradictions: agree is confirmed; no mark is unreviewed; unknown answers are refused', () => {
    expect(a.contradictions).toEqual({ aiReported: 1, confirmed: 1, rejected: 0, cannotTell: 0, unreviewed: 0, inVolunteeredScore: 1 });
    expect(rulingOf('agree')).toBe('confirmed');
    expect(rulingOf('disagree')).toBe('rejected');
    expect(rulingOf('cannot_tell')).toBe('cannot_tell');
    expect(rulingOf(undefined)).toBe('unreviewed');
    expect(() => rulingOf('maybe')).toThrow(/unknown owner ruling/);
    const none = assemble({ ...raw, reviews: new Map() });
    expect(none.contradictions).toMatchObject({ confirmed: 0, unreviewed: 1 });
    expect(none.persons[0].pairs[0].rows.find((r) => r.code === 'CONTRADICTORY')!.ruling).toBe('unreviewed');
  });

  it('years between tellings: upload dates (8 years = 2,922 days / 365.25), stated dates only when both tellings have one; a missing upload date falls back to ingestion', () => {
    expect(p1.pairs[0].yearsAll).toBeCloseTo(8, 9);
    expect(p1.pairs[0].yearsStated).toBeCloseTo(8, 9);        // 2014-06-16 (month precision, mid-month) to 2022-06-16
    expect(p2.pairs[0].yearsAll).toBeCloseTo(731 / 365.25, 9);
    expect(p2.pairs[0].yearsStated).toBeNull();
  });

  it('stated dates are read at the middle of the period they name', () => {
    expect(statedMs({ date: '2014', precision: 'year' })).toBe(Date.UTC(2014, 6, 2));
    expect(statedMs({ date: '2014-06', precision: 'month' })).toBe(Date.UTC(2014, 5, 16));
    expect(statedMs({ date: '2014-06-09', precision: 'day' })).toBe(Date.UTC(2014, 5, 9));
  });

  it('length difference is the absolute difference of the experiencer word counts; unknown when either is missing', () => {
    expect(p1.pairs[0].lengthDiffWords).toBe(400);
    expect(p2.pairs[0].lengthDiffWords).toBe(100);
    const missing = assemble({ ...raw, experiencerWords: new Map([['v1a', 1000]]) });
    expect(missing.persons.find((p) => p.key === 'P0001')!.pairs[0].lengthDiffWords).toBeNull();
  });

  it('telling-level codes: valid rows only, per telling in time order; terms are normalised; the set-piece share is words in runs over experiencer words', () => {
    expect(p1.snapshotVideos).toBe(5);               // the person's total in the snapshot (PROTOCOL 4.6), not the 3 coded
    expect(p1.tellings.length).toBe(3);
    expect(p2.snapshotVideos).toBe(2);
    expect(p1.tellings.map((t) => t.order)).toEqual([0, 1, 2]);
    expect(p1.tellings[0].counts).toEqual({ MEANING: 1, CERTAINTY: 0, TEMPLATE_TERM: 1 });      // the invalid CERTAINTY row is not counted
    expect(p1.tellings[1].counts).toEqual({ MEANING: 2, CERTAINTY: 0, TEMPLATE_TERM: 2 });
    expect(p1.tellings[0].terms).toEqual(['the light']);
    expect(p1.tellings[1].terms).toEqual(['the light', 'veil']);
    expect(normTerm('  The  LIGHT! ')).toBe('the light');
    expect(p1.setPieceShare).toBeCloseTo(24 / 1600, 12);      // v1c has no word count and is left out of both sums
    expect(p2.setPieceShare).toBe(0);
    expect(a.tellingsTotal).toBe(5);
    expect(a.tellingsWithoutWords).toBe(1);
  });

  it('the output does not depend on the order of the rows or of the people', () => {
    const shuffled: RawS7Data = { ...raw, alignments: [...raw.alignments].reverse(), details: [...raw.details].reverse(), plan: { ...raw.plan, people: [...raw.plan.people].reverse(), pairs: [...raw.plan.pairs].reverse() } };
    const b = assemble(shuffled);
    expect(b.persons.map((p) => p.key)).toEqual(['P0001', 'P0002']);
    expect(analyse(b, FULL).confirmatory.c1.diff).toEqual(analyse(a, FULL).confirmatory.c1.diff);
  });
});

// ---- the loader and the whole run on the S6 synthetic world (no real data) -----------------------------------------------------

function loaderWorld() {
  const w = makeWorld({ people: 6, tellings: 3 });
  const s4 = w.f.tables.rt_runs.find((r) => r.id === IDS.s4)!;
  (s4.params as Record<string, unknown>).plan_sha256 = planSha256((s4.params as Record<string, unknown>).plan);
  // the owner rules on the AI-reported contradictions: first agree, second disagree, the rest are left unreviewed
  const contra = w.rowsByCode.get('CONTRADICTORY')!;
  w.f.tables.rt_latest_marks = [
    { mark_id: 1, marker_id: 'owner', marker_role: 'owner', mark_kind: 's4_contradiction_review', target_id: String(contra[0]), answer: 'agree' },
    { mark_id: 2, marker_id: 'owner', marker_role: 'owner', mark_kind: 's4_contradiction_review', target_id: String(contra[1]), answer: 'disagree' },
    { mark_id: 3, marker_id: 'second1', marker_role: 'second_checker', mark_kind: 's4_contradiction_review', target_id: String(contra[2]), answer: 'agree' },
    { mark_id: 4, marker_id: 'owner', marker_role: 'owner', mark_kind: 's4_change_blind', target_id: String(contra[2]), answer: 'CONTRADICTORY' },
  ];
  return w;
}

describe('S7 loader: read-only, on the synthetic world', () => {
  it('reads one S4 run and performs no write of any kind', async () => {
    const w = loaderWorld();
    const { raw, meta } = await loadS7(w.f.db, IDS.s4);
    expect(writeCount(w.f)).toBe(0);
    expect(w.f.ops.every((o) => o.op === 'select')).toBe(true);
    expect(meta).toMatchObject({ run_id: IDS.s4, snapshot_run_id: IDS.snap, s3_run_id: IDS.s3, s2_run_id: IDS.s2, span_rule: 'tiled-v1', model: 'm1' });
    expect(raw.plan.people.length).toBe(6);
    expect(raw.alignments.every((r) => r.pair_id.length > 0)).toBe(true);
    // the recall run's rows are never read as primary rows
    expect(raw.alignments.length).toBe(w.f.tables.rt_alignments.filter((r) => r.run_id === IDS.s4 && r.check_role === 'primary').length);
  });

  it('measures each telling\'s experiencer words from the S2 spans (4 experiencer regions of 400 words) and takes only the owner\'s rulings by alignment id', async () => {
    const w = loaderWorld();
    const { raw } = await loadS7(w.f.db, IDS.s4);
    for (const v of w.videos) expect(raw.experiencerWords.get(v)).toBe(1600);
    const contra = w.rowsByCode.get('CONTRADICTORY')!;
    expect([...raw.reviews.entries()].sort((x, y) => x[0] - y[0])).toEqual([[contra[0], 'agree'], [contra[1], 'disagree']].sort((x, y) => (x[0] as number) - (y[0] as number)));
  });

  it('refuses a recall-check run, a run that is not S4 or not completed, and a missing run', async () => {
    const w = loaderWorld();
    await expect(loadS7(w.f.db, IDS.recall)).rejects.toThrow(/recall-check/);
    await expect(loadS7(w.f.db, IDS.s3)).rejects.toThrow(/not S4/);
    await expect(loadS7(w.f.db, 'nope')).rejects.toThrow(S7LoadError);
    w.f.tables.rt_runs.find((r) => r.id === IDS.s4)!.status = 'running';
    await expect(loadS7(w.f.db, IDS.s4)).rejects.toThrow(/not "completed"/);
  });

  it('refuses a run whose stored plan no longer matches its recorded hash', async () => {
    const w = makeWorld({ people: 2 });
    await expect(loadS7(w.f.db, IDS.s4)).rejects.toThrow();     // the world records no plan_sha256
  });

  it('refuses more than one owner marker id', async () => {
    const w = loaderWorld();
    w.f.tables.rt_latest_marks.push({ mark_id: 9, marker_id: 'owner2', marker_role: 'owner', mark_kind: 's4_contradiction_review', target_id: String(w.rowsByCode.get('CONTRADICTORY')![3]), answer: 'agree' });
    await expect(loadS7(w.f.db, IDS.s4)).rejects.toThrow(/more than one owner/);
  });
});

describe('S7 end to end on the synthetic world: aggregates only', () => {
  const meta = (run: ReportMeta['run']): ReportMeta => ({ run, frozen: { commit: FROZEN_PLAN_COMMIT, source: 'test' }, codeGitSha: 'abc1234', seed: 'rt-s7-bootstrap-v1', resamples: BOOTSTRAP_RESAMPLES });

  it('main() writes REPORT.md and tables/*.csv, no write to the database, and no person code, video id or pair id appears in any output', async () => {
    const w = loaderWorld();
    const out = mkdtempSync(path.join(os.tmpdir(), 's7-'));
    const lines: string[] = [];
    await main(['--s4-run', IDS.s4, '--out', out], { db: w.f.db, log: (l) => lines.push(l), gitSha: 'abc1234' });
    expect(writeCount(w.f)).toBe(0);
    const dir = path.join(out, IDS.s4);
    const names = readdirSync(path.join(dir, 'tables')).sort();
    expect(names).toEqual(['code_shares.csv', 'confirmatory.csv', 'contradiction_review.csv', 'flow.csv', 'new_by_origin.csv', 'reference_wardell.csv', 'relations.csv', 'row_flow.csv', 'telling_codes.csv']);
    const texts = [readFileSync(path.join(dir, 'REPORT.md'), 'utf8'), ...names.map((n) => readFileSync(path.join(dir, 'tables', n), 'utf8')), lines.join('\n')];
    const ids = [...w.people.map((p) => p.person_code), ...w.videos, ...w.pairs.map((p) => p.pair_id)];
    for (const t of texts) for (const id of ids) expect(t.includes(id)).toBe(false);
    expect(texts[0]).not.toMatch(/P\d{4}/);
  });

  it('the report carries the label, the frozen-plan commit, n and intervals, flow counts, both confirmatory results, the rehearsal split and the TODOs', async () => {
    const w = loaderWorld();
    const { raw, meta: runMeta } = await loadS7(w.f.db, IDS.s4);
    const a = assemble(raw);
    const results = analyse(a, FULL);
    const flow = buildFlow(results);
    const md = buildReport(results, meta(runMeta), flow);
    expect(md).toContain('hand-checked, not peer-reviewed');
    expect(md).toContain(FROZEN_PLAN_COMMIT);
    expect(md).toContain('2,000 resamples');
    expect(md).toContain('### C1.');
    expect(md).toContain('### C2.');
    expect(md).toContain('Rival explanation: heavy rehearsal');
    expect(md).toContain('Flow: how many pairs and people each step leaves');
    expect(md).toContain('33.6%');
    expect(md).toContain('1.4%');
    expect(md).toContain('not a control');
    expect(md).toContain('TODO: the S5');
    expect(md).toContain('TODO: the within and between-person');
    expect(md).toContain(`${results.confirmatory.c1.people}`);
    expect(md).toMatch(/provisional/);                      // contradictions without a ruling remain
    // flow rows add up (FlowTable refuses an increase)
    expect(flow[0].remaining).toBe(a.sameEvent.pairs.total);
    expect(flow[flow.length - 1].remaining).toBe(results.usable.pairs);
  });

  it('writeOutputs refuses output that contains an identifier, and assertNoIdentifiers names the output but not the id', () => {
    const ids = { personCodes: ['P0001'], videoIds: ['abcdefghijk'], pairIds: ['P0001:abcdefghijk:lmnopqrstuv'] };
    expect(() => assertNoIdentifiers({ 'a.csv': 'x,y\n1,2\n' }, ids)).not.toThrow();
    expect(() => assertNoIdentifiers({ 'a.csv': 'person P0001 scored' }, ids)).toThrow(/a\.csv/);
    expect(() => assertNoIdentifiers({ 'b.md': 'video abcdefghijk' }, ids)).toThrow(/identifier/);
    try { assertNoIdentifiers({ 'a.csv': 'P0001' }, ids); } catch (e) { expect(String((e as Error).message)).not.toContain('P0001'); }
  });

  it('the CSV tables hold n and an interval for every estimate, and values only as aggregates', async () => {
    const w = loaderWorld();
    const { raw } = await loadS7(w.f.db, IDS.s4);
    const results = analyse(assemble(raw), FULL);
    const t = buildTables(results, buildFlow(results));
    const conf = t['confirmatory.csv'].trim().split('\n');
    expect(conf[0]).toBe('analysis,group,people,pairs,nde,nde_lo,nde_hi,backstory,backstory_lo,backstory_hi,diff_nde_minus_backstory,diff_lo,diff_hi,margin,decision,decision_note,analysis_status');
    expect(conf.length).toBe(1 + 2 + 4);          // C1 and C2 for all, below and above
    expect(conf[1].split(',')[2]).toBe(String(results.confirmatory.c1.people));
    expect(t['code_shares.csv'].trim().split('\n').length).toBe(1 + 3 * 7);
  });

  it('is deterministic: the same input and seed give byte-identical tables and report', async () => {
    const w = loaderWorld();
    const { raw, meta: runMeta } = await loadS7(w.f.db, IDS.s4);
    const one = analyse(assemble(raw), FULL), two = analyse(assemble(raw), FULL);
    expect(buildReport(one, meta(runMeta), buildFlow(one))).toBe(buildReport(two, meta(runMeta), buildFlow(two)));
    expect(buildTables(one, buildFlow(one))).toEqual(buildTables(two, buildFlow(two)));
    const three = analyse(assemble(raw), { confirmatoryRun: true, seed: 'another-seed' });
    expect(buildTables(three, buildFlow(three))['confirmatory.csv']).not.toBe(buildTables(one, buildFlow(one))['confirmatory.csv']);
  });

  it('requires --s4-run', async () => {
    await expect(main([], { db: fakeDb().db, log: () => {} })).rejects.toThrow(/--s4-run/);
  });

  it('decision wording follows the preregistration', () => {
    expect(decisionText('C1', 'counts_against')).toBe('Counts against H1: the whole 95% interval lies below -5.0 points.');
    expect(decisionText('C1', 'inconclusive')).toBe('Inconclusive: the 95% interval includes -5.0 points.');
    expect(decisionText('C1', 'supports')).toMatch(/lies above -5\.0 points/);
    expect(decisionText('C2', 'counts_against')).toBe('Counts against H2: the whole 95% interval lies above +1.0 point.');
    expect(decisionText('C2', 'inconclusive')).toBe('Inconclusive: the 95% interval includes +1.0 point.');
  });
});

describe('S7 frozen plan and wording rules', () => {
  it('both plan files carry the commit that s7/config.ts records, and frozenPlanCommit reads it from them', () => {
    expect(frozenCommitIn(readFileSync(path.join(RESEARCH_DIR, 'PROTOCOL.md'), 'utf8'))).toBe(FROZEN_PLAN_COMMIT);
    expect(frozenCommitIn(readFileSync(path.join(RESEARCH_DIR, 'PREREGISTRATION.md'), 'utf8'))).toBe(FROZEN_PLAN_COMMIT);
    expect(frozenPlanCommit()).toEqual({ commit: FROZEN_PLAN_COMMIT, source: 'PROTOCOL.md and PREREGISTRATION.md' });
    expect(frozenCommitIn('no hash here')).toBeNull();
  });

  it('the margins and the bootstrap size in code are the preregistered ones', () => {
    const pre = readFileSync(path.join(RESEARCH_DIR, 'PREREGISTRATION.md'), 'utf8').replace(/\s+/g, ' ');
    expect(pre).toContain('greater than −5 percentage');
    expect(pre).toContain('at most +1 percentage');
    expect(BOOTSTRAP_RESAMPLES).toBe(2000);
  });

  it('the words PROTOCOL 11 forbids appear in no S7 source file, test or output', async () => {
    const banned = [['cred', 'ible'].join(''), ['embel', 'lished'].join(''), ['inconsis', 'tent witness'].join('')];
    const dirs = [path.resolve(__dirname, '..', 's7'), __dirname];
    const files = dirs.flatMap((d) => readdirSync(d).filter((f) => (d === __dirname ? /^s7-/.test(f) : true) && /\.ts$/.test(f)).map((f) => path.join(d, f)));
    expect(files.length).toBeGreaterThan(8);
    for (const f of files) for (const w of banned) expect(readFileSync(f, 'utf8').toLowerCase().includes(w), `${f} contains a forbidden word`).toBe(false);
    const w = loaderWorld();
    const { raw, meta: runMeta } = await loadS7(w.f.db, IDS.s4);
    const results = analyse(assemble(raw), FULL);
    const text = buildReport(results, { run: runMeta, frozen: { commit: FROZEN_PLAN_COMMIT, source: 'test' }, codeGitSha: null, seed: 's', resamples: 2000 }, buildFlow(results)) + Object.values(buildTables(results, buildFlow(results))).join('\n');
    for (const word of banned) expect(text.toLowerCase().includes(word)).toBe(false);
    expect(existsSync(path.resolve(__dirname, '..', 's7', 'run.ts'))).toBe(true);
  });

  it('writeOutputs writes under <out>/<run id>/ and nowhere else', async () => {
    const w = loaderWorld();
    const { raw, meta: runMeta } = await loadS7(w.f.db, IDS.s4);
    const results = analyse(assemble(raw), FULL);
    const out = mkdtempSync(path.join(os.tmpdir(), 's7w-'));
    const r = writeOutputs(results, { run: runMeta, frozen: { commit: FROZEN_PLAN_COMMIT, source: 'test' }, codeGitSha: null, seed: 's', resamples: 2000 }, out, { personCodes: [], videoIds: [], pairIds: [] });
    expect(r.dir).toBe(path.join(out, IDS.s4));
    expect(r.files.every((f) => f.startsWith(r.dir))).toBe(true);
    expect(r.files.length).toBe(10);
  });
});
