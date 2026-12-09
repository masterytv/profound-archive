/** S7 review fixes: SET_PIECE attempts, the confirmatory gate, small cells, videos in the snapshot, rows by part, resamples, read-only client. Synthetic data only. */
import { mkdtempSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { planSha256 } from '../lib/stage-common';
import { analyse, type AnalyseOptions } from '../s7/analyse';
import { assemble, type Assembled, type RawDetail, type RawS7Data } from '../s7/assemble';
import { BOOTSTRAP_SEED, FROZEN_PLAN_COMMIT } from '../s7/config';
import { gateOf, NOT_CONFIRMATORY_LABEL } from '../s7/gate';
import { experiencerWordCount, loadS7 } from '../s7/load';
import type { PersonData } from '../s7/model';
import { readOnlyDb } from '../s7/readonly';
import { buildFlow, buildReport, buildTables, intervalShown, rehearsalGroupsHidden, SMALL, type ReportMeta } from '../s7/report';
import { fakeDb, writeCount } from './fakes';
import { pair, person } from './s7-fixtures';
import { IDS, makeWorld } from './s6-world';
import { tokensOf } from '../lib/text';
import type { StoredSegment } from '../s2/logic';

const FULL: AnalyseOptions = { confirmatoryRun: true };
const words12 = 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12';
const tc = (id: number, video: string, code: string, attempt: number, extra: Partial<RawDetail> = {}): RawDetail => ({ id, video_id: video, attempt, row_kind: 'telling_code', telling_code: code, segment_type: null, origin: null, quote: 'one two three', valid: true, ...extra });

/** A minimal raw world: two people, one aligned pair each, one consistent NDE row each. */
function tinyRaw(extraDetails: RawDetail[] = [], o: { uploadNullFor?: string } = {}): RawS7Data {
  const det = (id: number, video: string): RawDetail => ({ id, video_id: video, attempt: 1, row_kind: 'detail', segment_type: 'NDE', origin: 'VOLUNTEERED', quote: 'q', valid: true });
  const mk = (code: string, a: string, b: string, ida: number, idb: number) => [
    { id: ida * 10, pair_id: `${code}:${a}:${b}`, person_code: code, pair_kind: 'consecutive' as const, video_id_a: a, video_id_b: b, attempt: 1, detail_id_a: null, detail_id_b: null, change_code: null, covered: null, valid: false, error: 'same_event_yes' },
    { id: ida * 10 + 1, pair_id: `${code}:${a}:${b}`, person_code: code, pair_kind: 'consecutive' as const, video_id_a: a, video_id_b: b, attempt: 1, detail_id_a: ida, detail_id_b: idb, change_code: 'CONSISTENT', covered: true, valid: true, error: null },
  ];
  const snap = (v: string, y: number) => ({ video_id: v, upload_date: v === o.uploadNullFor ? null : `${y}-01-01T00:00:00Z`, created_at_source: `${y + 1}-06-01T00:00:00Z`, title: 'x', description: null });
  return {
    plan: { people: [{ person_code: 'P0001', videos: ['va1', 'va2'] }, { person_code: 'P0002', videos: ['vb1', 'vb2'] }], pairs: [
      { pair_id: 'P0001:va1:va2', person_code: 'P0001', a: 'va1', b: 'va2', kind: 'consecutive' }, { pair_id: 'P0002:vb1:vb2', person_code: 'P0002', a: 'vb1', b: 'vb2', kind: 'consecutive' }] },
    alignments: [...mk('P0001', 'va1', 'va2', 1, 2), ...mk('P0002', 'vb1', 'vb2', 3, 4)],
    details: [det(1, 'va1'), det(2, 'va2'), det(3, 'vb1'), det(4, 'vb2'), ...extraDetails],
    snapshot: [snap('va1', 2015), snap('va2', 2016), snap('vb1', 2017), snap('vb2', 2018)],
    reviews: new Map(), experiencerWords: new Map([['va1', 1000], ['va2', 1000], ['vb1', 200], ['vb2', 300]]),
    snapshotVideos: new Map([['P0001', 2], ['P0002', 2]]),
  };
}

describe('S7 fix 1: SET_PIECE rows of a retried telling are not lost', () => {
  const raw = tinyRaw([
    // telling vb1: S3 answered twice. The model's rows carry attempt 1 (superseded) and 2; the SET_PIECE row is made by code and is ALWAYS attempt 1.
    tc(40, 'vb1', 'MEANING', 1), tc(41, 'vb1', 'MEANING', 2), tc(42, 'vb1', 'MEANING', 2), tc(43, 'vb1', 'SET_PIECE', 1, { quote: words12 }),
    // a telling answered once: both kinds at attempt 1
    tc(44, 'va1', 'MEANING', 1), tc(45, 'va1', 'SET_PIECE', 1, { quote: words12 }),
  ]);
  const a = assemble(raw);

  it('the final attempt is taken over the model rows only; every valid SET_PIECE row is kept', () => {
    const vb1 = a.persons.find((p) => p.key === 'P0002')!.tellings.find((t) => t.order === 0)!;
    expect(vb1.counts.MEANING).toBe(2);              // the attempt-2 rows only (attempt 1 is superseded)
    expect(vb1.setPieceWords).toBe(12);              // taken over all rows' final attempt (2) this would be 0
    expect(a.persons.find((p) => p.key === 'P0002')!.setPieceShare).toBeCloseTo(12 / 500, 12);
    expect(a.persons.find((p) => p.key === 'P0001')!.setPieceShare).toBeCloseTo(12 / 2000, 12);
  });

  it('an invalid SET_PIECE row (quote not verified) is not counted, and the set-piece words use the same tokenizer as the word counts', () => {
    const b = assemble(tinyRaw([tc(50, 'va1', 'SET_PIECE', 1, { quote: "don't stop believing now ok", valid: true }), tc(51, 'va1', 'SET_PIECE', 1, { quote: words12, valid: false })]));
    expect(b.persons.find((p) => p.key === 'P0001')!.tellings[0].setPieceWords).toBe(tokensOf("don't stop believing now ok").length);
  });
});

describe('S7 fix 2, 3, 4: who gets a decision', () => {
  it('only a full, non-long run with the recorded seed and no unreviewed contradictions gets both decisions', () => {
    const open = gateOf({ confirmatoryRun: true, seed: BOOTSTRAP_SEED, unreviewed: 0 });
    expect(open).toMatchObject({ banners: [], c1: true, c2: true, c2Provisional: null, status: 'preregistered analysis' });
    const pilot = gateOf({ confirmatoryRun: false, notConfirmatoryReason: 'scope pilot', seed: BOOTSTRAP_SEED, unreviewed: 0 });
    expect(pilot).toMatchObject({ banners: [NOT_CONFIRMATORY_LABEL], c1: false, c2: false });
    expect(NOT_CONFIRMATORY_LABEL).toBe('NOT the confirmatory analysis (pilot / long-run data)');
    const seed = gateOf({ confirmatoryRun: true, seed: 'x', unreviewed: 0 });
    expect(seed).toMatchObject({ banners: ['not the preregistered analysis (seed x)'], c1: false, c2: false });
    const prov = gateOf({ confirmatoryRun: true, seed: BOOTSTRAP_SEED, unreviewed: 4 });
    expect(prov).toMatchObject({ c1: true, c2: false, c2Provisional: 'PROVISIONAL: no decision until every contradiction has a ruling (4 unreviewed)' });
  });

  it('the loader marks a pilot run, a scope-less run and a long run as not confirmatory, and a full run as confirmatory', async () => {
    const mk = (patch: (run: Record<string, any>) => void) => {
      const w = makeWorld({ people: 2, tellings: 3 });
      const run = w.f.tables.rt_runs.find((r) => r.id === IDS.s4)! as Record<string, any>;
      patch(run);
      run.params.plan_sha256 = planSha256(run.params.plan);
      w.f.tables.rt_latest_marks = [];
      return w;
    };
    const pilot = (await loadS7(mk((r) => { r.scope = 'pilot'; r.params.mode = 'pilot'; }).f.db, IDS.s4)).meta;
    expect(pilot.confirmatory).toBe(false);
    expect(pilot.notConfirmatoryReason).toMatch(/pilot/);
    const full = (await loadS7(mk((r) => { r.scope = 'full'; r.params.mode = 'full'; }).f.db, IDS.s4)).meta;
    expect(full).toMatchObject({ confirmatory: true, notConfirmatoryReason: null });
    const long = (await loadS7(mk((r) => { r.scope = 'full'; r.params.mode = 'long_run'; }).f.db, IDS.s4)).meta;
    expect(long.confirmatory).toBe(false);
    expect(long.notConfirmatoryReason).toMatch(/long-run/);
    const reuse = (await loadS7(mk((r) => { r.scope = 'full'; r.params.mode = 'full'; r.params.plan.reuse = { s2_run_id: IDS.s2, videos: [] }; }).f.db, IDS.s4)).meta;
    expect(reuse.confirmatory).toBe(false);
  });

  // six people, each pair NDE all consistent (1.0), backstory consistent + 2 omitted (0.5): C1 difference +50 points, C2 difference 0
  const six = (n = 6): PersonData[] => Array.from({ length: n }, (_, i) => person(`P000${i + 1}`, [pair({ C: 1 }, { C: 1, O: 2 })], { snapshotVideos: 3, setPieceShare: i < 3 ? 0 : 0.1 }));
  const meta = (confirmatory: boolean): ReportMeta => ({ run: { run_id: 'rt-s4-x', snapshot_run_id: 's', s3_run_id: 's3', s2_run_id: 's2', scope: confirmatory ? 'full' : 'pilot', model: 'm', model_version: null, prompt_sha256: null, span_rule: 'tiled-v1', cutoff_ts: null, git_sha: null, confirmatory, notConfirmatoryReason: confirmatory ? null : 'scope pilot, not the full run' }, frozen: { commit: FROZEN_PLAN_COMMIT, source: 'test' }, codeGitSha: null, seed: BOOTSTRAP_SEED, resamples: 2000 });
  const asm = (persons: PersonData[], unreviewed = 0): Assembled => ({
    persons, sameEvent: { pairs: { total: persons.length, yes: persons.length, no: 0, unclear: 0, unverified: 0, not_retried_allowance: 0, not_retried_cap: 0, no_api_answer: 0, no_answer: 0, aligned: persons.length }, unverifiedAttempts: {}, people: { total: persons.length, withAlignedPair: persons.length, dropped: 0 }, partial: { incompleteKept: 0, missingDetails: 0, listedDetails: 0, yesLostOnRetry: 0 }, alignedPairIds: [], droppedPeople: [] },
    rows: { total: { NDE: 0, BACKSTORY: 0, neither: 0 }, invalid: { NDE: 0, BACKSTORY: 0, neither: 0 }, missingDetail: { NDE: 0, BACKSTORY: 0, neither: 0 }, notCovered: { NDE: 0, BACKSTORY: 0, neither: 0 }, mixedPart: 0, kept: { NDE: 0, BACKSTORY: 0, neither: 0 }, notVolunteered: { NDE: 0, BACKSTORY: 0, neither: 0 } },
    contradictions: { aiReported: unreviewed, confirmed: 0, rejected: 0, cannotTell: 0, unreviewed, inVolunteeredScore: unreviewed },
    tellingsWithoutWords: 0, tellingsTotal: persons.length * 2, tellingsDatedFromIngestion: 0, pairsDatedFromIngestion: 0, peopleWithoutSnapshotCount: 0,
  });
  const DECISION = /Supports H|Counts against H|Inconclusive:/;
  const render = (res: ReturnType<typeof analyse>, confirmatory: boolean) => { const flow = buildFlow(res); return { md: buildReport(res, meta(confirmatory), flow), csv: buildTables(res, flow) }; };

  it('the confirmatory run prints both decisions', () => {
    const { md, csv } = render(analyse(asm(six()), FULL), true);
    expect(md).toContain('Supports H1: the whole 95% interval lies above -5.0 points.');
    expect(md).toContain('Supports H2');
    expect(csv['confirmatory.csv']).toContain(',supports,');
    expect(md).not.toContain(NOT_CONFIRMATORY_LABEL);
  });

  it('a pilot or long-run run: labelled NOT the confirmatory analysis, and no decision anywhere (report, tables)', () => {
    const { md, csv } = render(analyse(asm(six()), { confirmatoryRun: false, notConfirmatoryReason: 'a long-run run' }), false);
    expect(md).toContain('**NOT the confirmatory analysis (pilot / long-run data)**');
    expect(md).not.toMatch(DECISION);
    for (const [name, text] of Object.entries(csv)) expect(text, name).toContain('NOT the confirmatory analysis (pilot / long-run data)');   // every table carries the label
    expect(csv['confirmatory.csv']).not.toMatch(/,(supports|counts_against|inconclusive),/);
  });

  it('C2 with unreviewed contradictions: PROVISIONAL, no C2 decision in the report or the table; C1 unaffected', () => {
    const res = analyse(asm(six(), 3), FULL);
    const { md, csv } = render(res, true);
    expect(md).toContain('PROVISIONAL: no decision until every contradiction has a ruling (3 unreviewed)');
    expect(md).toContain('Supports H1');
    expect(md).not.toContain('Supports H2');
    const rows = csv['confirmatory.csv'].trim().split('\n');
    expect(rows[1]).toContain(',supports,');                 // C1
    expect(rows[2]).not.toMatch(/,(supports|counts_against|inconclusive),/);   // C2
    expect(rows[2]).toContain('PROVISIONAL');
  });

  it('a non-default seed: every output labelled "not the preregistered analysis (seed X)" and no decisions', () => {
    const res = analyse(asm(six()), { confirmatoryRun: true, seed: 'my-seed' });
    expect(res.seed).toBe('my-seed');
    const { md, csv } = render(res, true);
    expect(md).toContain('**not the preregistered analysis (seed my-seed)**');
    expect(md).not.toMatch(DECISION);
    for (const text of Object.values(csv)) expect(text).toContain('not the preregistered analysis (seed my-seed)');
  });

  it('the default seed is the preregistered one when none is given', () => {
    expect(analyse(asm(six()), FULL).seed).toBe(BOOTSTRAP_SEED);
  });

  // ---- fix 5: small cells ----
  it('a group, relation or cell with fewer than 5 people shows "fewer than 5 people" instead of its figures', () => {
    // the rehearsal split of 6 people (3 + 3): both groups are small. With 4 people the whole confirmatory result is small.
    const res = analyse(asm(six()), FULL);
    const { md, csv } = render(res, true);
    const rowOf = (name: string) => csv['confirmatory.csv'].trim().split('\n').filter((l) => l.includes(name));
    expect(rowOf('median set-piece share').length).toBe(4);
    for (const l of rowOf('median set-piece share')) expect(l).toContain(',<5,<5,');
    expect(md).toMatch(/\| at or below the median set-piece share \| fewer than 5 people \| fewer than 5 people \| - \|/);
    expect(rowOf('all people')[0]).toContain(',6,6,');       // 6 people are shown

    const small = analyse(asm(six(4)), FULL);
    const r2 = render(small, true);
    expect(r2.md).toContain(SMALL);
    expect(r2.csv['confirmatory.csv'].trim().split('\n')[1]).toContain(',<5,<5,');
    expect(r2.md).not.toMatch(DECISION);                                     // a result of 4 people has no decision
    for (const l of r2.csv['relations.csv'].trim().split('\n').slice(1)) expect(l).toContain(',<5,<5,');
    for (const l of r2.csv['code_shares.csv'].trim().split('\n').slice(1)) expect(l).toContain(',<5,<5,<5,');
    expect(r2.csv['flow.csv']).toContain('<5');
    expect(r2.md).not.toContain('NDE minus backstory | Margin\n| --- | --- | --- | --- | --- | --- | --- |\n| consistency | 4');
  });

  it('complementary suppression: an 11 against 1 rehearsal split shows neither group (no number, no people count) so nothing can be got by subtraction', () => {
    // 12 people; 11 at share 0 (median 0 -> "at or below") and 1 above. The one above has a different backstory so that its figures differ from the rest.
    const ppl = Array.from({ length: 12 }, (_, i) => person(`P${String(i + 1).padStart(4, '0')}`, [i === 11 ? pair({ C: 1 }, { C: 1, O: 1 }) : pair({ C: 1 }, { C: 1, O: 2 })], { setPieceShare: i === 11 ? 0.2 : 0 }));
    const res = analyse(asm(ppl), FULL);
    const rh = res.confirmatory.rehearsal;
    expect([rh.below.c1.people, rh.above.c1.people]).toEqual([11, 1]);       // the split is what the test says it is
    expect(rehearsalGroupsHidden(rh)).toBe(true);
    const { md, csv } = render(res, true);
    const lines = csv['confirmatory.csv'].trim().split('\n');
    expect(lines).toHaveLength(1 + 2 + 4);
    expect(lines[1]).toContain(',all people,12,');                            // the all-people row is shown
    const groupLines = lines.filter((l) => l.includes('median set-piece share'));
    expect(groupLines).toHaveLength(4);
    for (const l of groupLines) {
      const cells = l.split(',');
      expect(cells.slice(2, 4)).toEqual(['<5', '<5']);                        // neither group's people nor pairs
      expect(cells.slice(4, 13).every((x) => x === '')).toBe(true);           // no estimate, no interval
      expect(l).not.toMatch(/,(11|1),/);
      expect(l).not.toMatch(/,(supports|counts_against|inconclusive),/);
    }
    // the report: both group rows carry only the label, and the all-people row is the only place with the 12
    const groupMd = md.split('\n').filter((l) => l.startsWith('| at or below the median set-piece share') || l.startsWith('| above the median set-piece share'));
    expect(groupMd).toHaveLength(2);
    for (const l of groupMd) expect(l).toMatch(/^\| [^|]+ \| fewer than 5 people \| fewer than 5 people \| - \| fewer than 5 people \| - \|$/);
    expect(md).toContain('Both groups are hidden');
    // the small group's own figure appears nowhere in the report or the table (checked in the rival-explanation section, where the groups are shown; the big group's own figure is close to the all-people figure, so it is checked through the group rows above)
    const one = rh.above.c1.diff.estimate as number;
    expect(Math.abs(one - (res.confirmatory.c1.diff.estimate as number))).toBeGreaterThan(0.05);   // the fixture does make the small group's figure distinctive
    const rival = md.slice(md.indexOf('### Rival explanation'), md.indexOf('## Exploratory results'));
    expect(rival).not.toContain((one * 100).toFixed(1));
    expect(csv['confirmatory.csv']).not.toContain(String(one));
    expect(md).not.toMatch(/\b11 people\b|\b1 person\b/);
  });

  it('complementary suppression: a small non-zero count of people with an unknown share also hides both groups, and zero does not', () => {
    const mk = (n: number, unknown: number) => Array.from({ length: n }, (_, i) => person(`P${String(i + 1).padStart(4, '0')}`, [pair({ C: 1 }, { C: 1, O: 2 })], { setPieceShare: i < unknown ? null : (i % 2 === 0 ? 0 : 0.1) }));
    // 13 people, 2 unknown: 11 known split 6 / 5 (both groups >= 5), but 13 - 6 - 5 = 2 would give the unknown count away
    const hidden = analyse(asm(mk(13, 2)), FULL);
    expect(hidden.confirmatory.rehearsal.unknown).toBe(2);
    expect(Math.min(hidden.confirmatory.rehearsal.below.c1.people, hidden.confirmatory.rehearsal.above.c1.people)).toBeGreaterThanOrEqual(5);
    expect(rehearsalGroupsHidden(hidden.confirmatory.rehearsal)).toBe(true);
    const r = render(hidden, true);
    expect(r.md).toContain(`People with an unknown share: ${SMALL}.`);
    for (const l of r.csv['confirmatory.csv'].trim().split('\n').filter((x) => x.includes('median set-piece share'))) expect(l).toContain(',<5,<5,');
    // 12 people, none unknown, 6 / 6: shown
    const shown = analyse(asm(mk(12, 0)), FULL);
    expect(rehearsalGroupsHidden(shown.confirmatory.rehearsal)).toBe(false);
    const r2 = render(shown, true);
    for (const l of r2.csv['confirmatory.csv'].trim().split('\n').filter((x) => x.includes('median set-piece share'))) expect(l).not.toContain('<5');
    expect(r2.md).not.toContain('Both groups are hidden');
  });

  it('per-telling-number rates: a telling number that fewer than 5 people have is not shown', () => {
    const tl = (order: number) => ({ order, experiencerWords: 1000, counts: { MEANING: 2, CERTAINTY: 0, TEMPLATE_TERM: 0 }, terms: [], setPieceWords: 0 });
    const ppl = Array.from({ length: 6 }, (_, i) => person(`P000${i + 1}`, [pair({ C: 1 }, { C: 1 })], { tellings: i < 3 ? [tl(0), tl(1), tl(2), tl(3)] : [tl(0), tl(1), tl(2)] }));
    const res = analyse(asm(ppl), FULL);
    const { md, csv } = render(res, true);
    expect(md).toMatch(/MEANING by telling number: #1: [^;]*\(n=6\); #2: [^;]*\(n=6\); #3: [^;]*\(n=6\); #4: fewer than 5 people/);
    const lines = csv['telling_codes.csv'].trim().split('\n').filter((l) => l.startsWith('MEANING,mean rate,4,'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(',<5,');
  });

  it('E3 and the reference table are suppressed under 5 people, and shown at 5', () => {
    const row = (code: 'NEW' | 'CONSISTENT', o: string) => ({ code, hasA: code !== 'NEW', hasB: true, part: 'NDE' as const, originA: code !== 'NEW' ? 'VOLUNTEERED' : null, originB: o, ruling: null });
    const mk = (n: number) => Array.from({ length: n }, (_, i) => person(`P000${i + 1}`, [{ ...pair({}, {}), rows: [row('NEW', 'VOLUNTEERED'), row('CONSISTENT', 'VOLUNTEERED'), row('NEW', 'SPECIFIC_Q'), row('CONSISTENT', 'SPECIFIC_Q')] }]));
    const four = render(analyse(asm(mk(4)), FULL), true);
    expect(four.md).toContain(`Not shown: ${SMALL} have both rates.`);
    expect(four.csv['new_by_origin.csv']).toContain('<5');
    const five = render(analyse(asm(mk(5)), FULL), true);
    expect(five.md).not.toContain('Not shown:');
    expect(five.md).toContain('specific minus volunteered');
  });
});

describe('S7 fix 6: the videos in the snapshot is the snapshot total', () => {
  it('the loader counts each person\'s rows of the frozen snapshot; the model carries that, not the cap-limited plan count', async () => {
    const w = makeWorld({ people: 3, tellings: 3 });
    const run = w.f.tables.rt_runs.find((r) => r.id === IDS.s4)!;
    (run.params as Record<string, unknown>).plan_sha256 = planSha256((run.params as Record<string, unknown>).plan);
    // the snapshot of the world holds the 3 coded tellings per person; add 2 more snapshot rows for P0001 (tellings the cap of 4 or S1 left out)
    for (const v of ['extra1', 'extra2']) w.f.tables.rt_snapshot.push({ ...w.f.tables.rt_snapshot[0], video_id: v, person_code: 'P0001' });
    (w.f.tables.rt_runs.find((r) => r.id === IDS.snap)!.params as any).summary.videos = w.f.tables.rt_snapshot.length;
    w.f.tables.rt_latest_marks = [];
    const { raw } = await loadS7(w.f.db, IDS.s4);
    expect(raw.snapshotVideos.get('P0001')).toBe(5);
    expect(raw.snapshotVideos.get('P0002')).toBe(3);
    const a = assemble(raw);
    expect(a.persons.find((p) => p.key === 'P0001')!.snapshotVideos).toBe(5);
    expect(a.persons.find((p) => p.key === 'P0001')!.tellings.length).toBe(3);
  });

  it('a person with an unknown snapshot count has no videos in the snapshot, and is counted', () => {
    const raw = { ...tinyRaw(), snapshotVideos: new Map([['P0001', 4]]) };
    const a = assemble(raw);
    expect(a.persons.find((p) => p.key === 'P0002')!.snapshotVideos).toBeNull();
    expect(a.peopleWithoutSnapshotCount).toBe(1);
  });
});

describe('S7 fix 7: invalid alignment rows by part', () => {
  it('invalid rows are counted under NDE or BACKSTORY from the details they name, and shown in the flow table and CSV', () => {
    const raw = tinyRaw();
    raw.details.push({ id: 7, video_id: 'va1', attempt: 1, row_kind: 'detail', segment_type: 'BACKSTORY', origin: 'VOLUNTEERED', quote: 'q', valid: true });
    raw.alignments.push(
      { id: 900, pair_id: 'P0001:va1:va2', person_code: 'P0001', pair_kind: 'consecutive', video_id_a: 'va1', video_id_b: 'va2', attempt: 1, detail_id_a: 7, detail_id_b: null, change_code: null, covered: null, valid: false, error: 'detail_not_aligned' },
      { id: 901, pair_id: 'P0001:va1:va2', person_code: 'P0001', pair_kind: 'consecutive', video_id_a: 'va1', video_id_b: 'va2', attempt: 1, detail_id_a: 1, detail_id_b: 2, change_code: 'CONSISTENT', covered: true, valid: false, error: 'quote_a_not_found' },
    );
    const a = assemble(raw);
    expect(a.rows.invalid).toEqual({ NDE: 1, BACKSTORY: 1, neither: 0 });
    const res = analyse(a, FULL);
    const md = buildReport(res, { run: { run_id: 'r', snapshot_run_id: 's', s3_run_id: 's3', s2_run_id: 's2', scope: 'full', model: null, model_version: null, prompt_sha256: null, span_rule: 'tiled-v1', cutoff_ts: null, git_sha: null, confirmatory: true, notConfirmatoryReason: null }, frozen: { commit: FROZEN_PLAN_COMMIT, source: 't' }, codeGitSha: null, seed: BOOTSTRAP_SEED, resamples: 2000 }, buildFlow(res));
    expect(md).toContain('| not valid (detail not aligned, quote not verified, ...) | 1 | 1 | 0 | 2 |');
    expect(buildTables(res, buildFlow(res))['row_flow.csv']).toContain('"not valid (detail not aligned, quote not verified, ...)",1,1,0,2,');
  });
});

describe('S7 fix 8: bootstrap resamples shown per correlation; no interval under 1,900 of 2,000', () => {
  it('intervalShown: 1,900 of 2,000 is the line', () => {
    const i = (v: number) => ({ validResamples: v, resamples: 2000, estimate: 0.3 });
    expect(intervalShown(i(2000))).toBe(true);
    expect(intervalShown(i(1900))).toBe(true);
    expect(intervalShown(i(1899))).toBe(false);
    expect(intervalShown({ validResamples: 2000, resamples: 2000, estimate: null })).toBe(false);
  });

  it('REPORT.md shows valid resamples for each correlation, and drops the interval (report and CSV) when too few are valid', () => {
    const ppl = Array.from({ length: 6 }, (_, i) => person(`P000${i + 1}`, [pair({ C: 1, O: i }, { C: 1 }, { lengthDiffWords: 100 * (i + 1) })]));
    const res = analyse(asm0(ppl), FULL);
    const ok = res.relations.find((r) => r.covariate === 'length_difference_words' && r.outcome === 'OMITTED')!;
    expect(ok.rho.validResamples).toBeGreaterThan(0);
    // make one relation look poorly defined
    ok.rho = { ...ok.rho, validResamples: 1500 };
    const flow = buildFlow(res);
    const md = buildReport(res, { run: { run_id: 'r', snapshot_run_id: 's', s3_run_id: 's3', s2_run_id: 's2', scope: 'full', model: null, model_version: null, prompt_sha256: null, span_rule: 'tiled-v1', cutoff_ts: null, git_sha: null, confirmatory: true, notConfirmatoryReason: null }, frozen: { commit: FROZEN_PLAN_COMMIT, source: 't' }, codeGitSha: null, seed: BOOTSTRAP_SEED, resamples: 2000 }, flow);
    expect(md).toContain('Valid resamples');
    expect(md).toMatch(/\| E2 \| length_difference_words \| OMITTED \| BOTH \| 6 \| 6 \| [-0-9.]+ \(interval not shown: 1500 of 2000 resamples valid\) \| 1500 of 2000 \|/);
    const csv = buildTables(res, flow)['relations.csv'].trim().split('\n');
    const head = csv[0].split(',');
    const row = csv.find((l) => l.startsWith('E2,length_difference_words,OMITTED,BOTH'))!.split(',');
    expect(row[head.indexOf('lo')]).toBe('');
    expect(row[head.indexOf('hi')]).toBe('');
    expect(row[head.indexOf('valid_resamples')]).toBe('1500');
    expect(row[head.indexOf('spearman_rho')]).not.toBe('');
  });
  const asm0 = (persons: PersonData[]): Assembled => ({
    persons, sameEvent: { pairs: { total: persons.length, yes: persons.length, no: 0, unclear: 0, unverified: 0, not_retried_allowance: 0, not_retried_cap: 0, no_api_answer: 0, no_answer: 0, aligned: persons.length }, unverifiedAttempts: {}, people: { total: persons.length, withAlignedPair: persons.length, dropped: 0 }, partial: { incompleteKept: 0, missingDetails: 0, listedDetails: 0, yesLostOnRetry: 0 }, alignedPairIds: [], droppedPeople: [] },
    rows: { total: { NDE: 0, BACKSTORY: 0, neither: 0 }, invalid: { NDE: 0, BACKSTORY: 0, neither: 0 }, missingDetail: { NDE: 0, BACKSTORY: 0, neither: 0 }, notCovered: { NDE: 0, BACKSTORY: 0, neither: 0 }, mixedPart: 0, kept: { NDE: 0, BACKSTORY: 0, neither: 0 }, notVolunteered: { NDE: 0, BACKSTORY: 0, neither: 0 } },
    contradictions: { aiReported: 0, confirmed: 0, rejected: 0, cannotTell: 0, unreviewed: 0, inVolunteeredScore: 0 },
    tellingsWithoutWords: 0, tellingsTotal: 0, tellingsDatedFromIngestion: 0, pairsDatedFromIngestion: 0, peopleWithoutSnapshotCount: 0,
  });
});

describe('S7 fix 9: tellings dated from ingestion time are labelled and counted', () => {
  it('a telling with no upload date is dated from created_at_source; it is counted in the flow and its pair is flagged', () => {
    const a = assemble(tinyRaw([], { uploadNullFor: 'va2' }));
    expect(a.tellingsDatedFromIngestion).toBe(1);
    expect(a.pairsDatedFromIngestion).toBe(1);
    const p1 = a.persons.find((p) => p.key === 'P0001')!;
    expect(p1.pairs[0].datedFromIngestion).toBe(true);
    expect(p1.tellings.map((t) => t.dateSource).sort()).toEqual(['ingestion', 'upload']);
    expect(a.persons.find((p) => p.key === 'P0002')!.pairs[0].datedFromIngestion).toBe(false);
    // 2015-01-01 upload against 2017-06-01 ingestion: 2.4 years, not 1
    expect(p1.pairs[0].yearsAll!).toBeCloseTo((Date.parse('2017-06-01T00:00:00Z') - Date.parse('2015-01-01T00:00:00Z')) / (365.25 * 86400000), 9);
    const res = analyse(a, FULL);
    const md = buildReport(res, { run: { run_id: 'r', snapshot_run_id: 's', s3_run_id: 's3', s2_run_id: 's2', scope: 'full', model: null, model_version: null, prompt_sha256: null, span_rule: 'tiled-v1', cutoff_ts: null, git_sha: null, confirmatory: true, notConfirmatoryReason: null }, frozen: { commit: FROZEN_PLAN_COMMIT, source: 't' }, codeGitSha: null, seed: BOOTSTRAP_SEED, resamples: 2000 }, buildFlow(res));
    expect(md).toContain('dated from their ingestion time instead');
    expect(md).toContain(': 1 of 4;');
  });
});

describe('S7 fix 10: the client can only select', () => {
  it('insert, update, upsert, delete and rpc all throw; select works; unknown client members are refused', async () => {
    const f = fakeDb({ rt_runs: [{ id: 'r' }] });
    const ro = readOnlyDb(f.db);
    expect(() => (ro.from('rt_runs') as any).insert({ id: 'x' })).toThrow(/read-only/);
    expect(() => (ro.from('rt_runs') as any).update({ id: 'x' })).toThrow(/read-only/);
    expect(() => (ro.from('rt_runs') as any).upsert({ id: 'x' })).toThrow(/read-only/);
    expect(() => (ro.from('rt_runs') as any).delete()).toThrow(/read-only/);
    expect(() => (ro as any).rpc('anything')).toThrow(/read-only/);
    expect(() => (ro as any).auth).toThrow(/read-only/);
    const { data } = await ro.from('rt_runs').select('id');
    expect(data).toEqual([{ id: 'r' }]);
    expect(writeCount(f)).toBe(0);
  });
});

describe('S7 fix 11: one tokenizer for experiencer words and set-piece words', () => {
  it('experiencerWordCount equals tokensOf over the experiencer span (apostrophes, punctuation)', () => {
    const text = "Alpha don't BETA, gamma. Delta epsilon zeta!";
    const seg = (over: Partial<StoredSegment>): StoredSegment => ({ id: 1, video_id: 'v', attempt: 1, seq: 0, speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: null, start_quote: 'alpha dont beta gamma delta', end_quote: 'gamma delta epsilon zeta', start_norm_offset: 0, end_norm_offset: 16, target_person_confident: true, valid: true, error: null, ...over } as StoredSegment);
    expect(experiencerWordCount(text, [seg({})], 'tiled-v1')).toBe(tokensOf(text).length);
    expect(experiencerWordCount(text, [seg({})], 'tiled-v1')).toBe(7);
    expect(experiencerWordCount(text, [seg({ speaker: 'INTERVIEWER' })], 'tiled-v1')).toBeNull();
  });
});

describe('S7 fix 12: only the marks that target this run\'s contradictions are read', () => {
  it('a mark on another row, or another run\'s owner marker id, is never read (no false "more than one owner")', async () => {
    const w = makeWorld({ people: 3, tellings: 3 });
    const run = w.f.tables.rt_runs.find((r) => r.id === IDS.s4)!;
    (run.params as Record<string, unknown>).plan_sha256 = planSha256((run.params as Record<string, unknown>).plan);
    const contra = w.rowsByCode.get('CONTRADICTORY')!;
    const consistent = w.rowsByCode.get('CONSISTENT')![0];
    w.f.tables.rt_latest_marks = [
      { mark_id: 1, marker_id: 'owner', marker_role: 'owner', mark_kind: 's4_contradiction_review', target_id: String(contra[0]), answer: 'agree' },
      { mark_id: 2, marker_id: 'other-owner', marker_role: 'owner', mark_kind: 's4_contradiction_review', target_id: String(consistent), answer: 'agree' },
      { mark_id: 3, marker_id: 'other-owner', marker_role: 'owner', mark_kind: 's4_contradiction_review', target_id: '99999', answer: 'agree' },
    ];
    const { raw } = await loadS7(w.f.db, IDS.s4);
    expect([...raw.reviews.keys()]).toEqual([contra[0]]);
    expect(writeCount(w.f)).toBe(0);
  });
});
