import { existsSync, mkdtempSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { MIN_TELLING_WORDS, PILOT_PER_GROUP } from '../lib/config';
import { sha256Hex } from '../lib/hash';
import { assertSnapshotComplete, IncompleteSnapshotError, manifestCsv, manifestSha256, SnapshotHashMismatchError, type SnapshotRow } from '../lib/snapshot';
import { main as s0 } from '../s0/snapshot';
import { main as prepare } from '../s1/prepare';
import { BORDERLINE_GROUPS, longestRunExcerpt, main as dupBorderline, pickBorderline, scorePersonPairs } from '../s1/dup-borderline';
import { main as pilotMain } from '../s1/pilot-sample';
import { dupPairsCsv, pilotGroup, runPrepare, samplePilot, shortTellingsCsv } from '../s1/pipeline';
import { english, fakeDb, writeCount, world, words, type Vid } from './fakes';

let n = 0;
function row(id: string, person: string, code: string, day: number, over: Partial<SnapshotRow> = {}): SnapshotRow {
  n++;
  return {
    video_id: id, person_key: person, person_code: code, transcript_column: 'subtitles_punctuated', transcript_sha256: sha256Hex(id),
    word_count: 100, upload_date: new Date(Date.UTC(2015, 0, 1 + day)).toISOString(), created_at_source: '2026-01-01T00:00:00Z',
    title: `T${n}`, channel_name: 'c', description: null, cutoff_ts: '2026-12-07T00:00:00Z', ...over,
  };
}
const ES = 'yo creo que fue el dia en que fuimos al hospital porque mi madre dijo que tenia que ir con ella para ver al medico y despues volvimos a casa por la tarde';
/** Spanish text of about n words. */
const spanish = (n: number) => Array.from({ length: Math.ceil(n / 30) }, () => ES).join(' ');
/** Long enough for the 1,000-word minimum. */
const L = 1100;

describe('runPrepare: flow, minimum length, duplicates, language, cap', () => {
  const rows = [
    row('a1', 'profile:1', 'P0001', 1), row('a2', 'profile:1', 'P0001', 50), row('a3', 'profile:1', 'P0001', 100),   // a2 duplicates a1
    row('b1', 'profile:2', 'P0002', 1), row('b2', 'profile:2', 'P0002', 9),                                          // b2 is Spanish
    row('c1', 'profile:3', 'P0003', 1),                                                                              // single video
    row('z1', 'anon:z1', 'P0004', 1),                                                                                // anonymous
    ...['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((id, i) => row(id, 'profile:4', 'P0005', i * 20)),                   // 6 distinct tellings
    row('d7', 'profile:4', 'P0005', 130),                                                                            // under 1,000 words
  ];
  const texts = new Map<string, string>([
    ['a1', english('a', L)], ['a2', english('a', L)], ['a3', english('q', L)],
    ['b1', english('b', L)], ['b2', spanish(L)],
    ['c1', english('c', L)], ['z1', english('z', L)],
    ...['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((id) => [id, english(id, L)] as [string, string]),
    ['d7', english('d7', MIN_TELLING_WORDS - 1)],
  ]);
  const loader = (asked: string[][]) => async (ids: string[]) => { asked.push(ids); return new Map(ids.map((i) => [i, texts.get(i)!])); };

  it('reproduces the flow step by step, with removed + remaining adding up', async () => {
    const r = await runPrepare({ rows, loadTexts: loader([]) });
    const t = r.flow.rows.map((x) => [x.step.split(' ')[0], x.removed, x.remaining, x.people]);
    expect(t).toEqual([
      ['S0', null, 14, 5],   // 14 videos, 5 people
      ['1', 1, 13, 4],       // anon removed
      ['1b', 1, 12, 3],      // c1's person had one video
      ['1c', 1, 11, 3],      // d7 has 999 words
      ['2', 1, 10, 3],       // a2 duplicate of a1
      ['3', 1, 9, 3],        // b2 Spanish
      ['4', 1, 8, 2],        // b1 alone -> person b dropped
      ['5', 2, 6, 2],        // person 4 capped from 6 to 4 -> removes 2
    ]);
    for (let i = 1; i < r.flow.rows.length; i++) expect(r.flow.rows[i].removed).toBe(r.flow.rows[i - 1].remaining - r.flow.rows[i].remaining);
    expect(r.flow.rows[3].step).toBe('1c fewer than 1000 words');
  });
  it('excludes tellings under 1,000 words before duplicate detection and lists them', async () => {
    const r = await runPrepare({ rows, loadTexts: loader([]) });
    expect(r.shortTellings).toEqual([{ video_id: 'd7', person_code: 'P0005', words: 999 }]);
    expect(shortTellingsCsv(r.shortTellings)).toBe('video_id,person_code,words\nd7,P0005,999\n');
    expect(r.dupPairs.some((p) => p.a === 'd7' || p.b === 'd7')).toBe(false);
    expect(r.language.some((l) => l.video_id === 'd7')).toBe(false);
  });
  it('exactly 1,000 words is long enough; 999 is not; the count uses the duplicate-rule tokenizer on the whole transcript', async () => {
    const two = [row('e1', 'profile:7', 'P0007', 1), row('e2', 'profile:7', 'P0007', 2), row('e3', 'profile:7', 'P0007', 3)];
    const tt = new Map([['e1', english('e1', 1000)], ['e2', english('e2', 999)], ['e3', `${english('e3', 997)} it's don\u2019t caf\u00e9 \u4e2d\u6587`]]);
    const r = await runPrepare({ rows: two, loadTexts: async (ids) => new Map(ids.map((i) => [i, tt.get(i)!])) });
    expect(r.shortTellings.map((x) => [x.video_id, x.words])).toEqual([['e2', 999]]);
    // e3: 997 + "it's" + "dont" + "cafe" = 1000 tokens (the Chinese characters are dropped, not counted)
    expect(r.cohort[0].prepared.map((x) => x.video_id)).toEqual(['e1', 'e3']);
  });
  it('logs each duplicate removal (kept, removed, coverage, longest run) and each language decision', async () => {
    const r = await runPrepare({ rows, loadTexts: loader([]) });
    expect(r.dupRemovals).toEqual([{ kept: 'a1', removed: 'a2', coverage: 1, longest_run: L - 500, words_kept: L, words_removed: L, group_size: 2, linked_via: [], evidence_with: 'a1', person_code: 'P0001' }]);
    const es = r.language.find((l) => l.video_id === 'b2')!;
    expect(es.flagged).toBe(true);
    expect(r.language.find((l) => l.video_id === 'b1')!.flagged).toBe(false);
    expect(r.language.some((l) => l.video_id === 'a2')).toBe(false);   // a duplicate is removed before the language check
  });
  it('reports every pair that passed the pre-filter, with coverage, longest run and word counts', async () => {
    const r = await runPrepare({ rows, loadTexts: loader([]) });
    expect(r.dupPairs).toHaveLength(1);                                // different interviews fail the pre-filter and are not listed
    expect(r.dupPairs[0]).toMatchObject({ person_code: 'P0001', a: 'a1', b: 'a2', coverage: 1, longest_run: L - 500, words_a: L, words_b: L, same: true });
    const csv = dupPairsCsv(r.dupPairs);
    expect(csv.split('\n')[0]).toBe('person_code,video_id_a,video_id_b,upload_date_a,upload_date_b,coverage,longest_run,words_a,words_b,same_recording');
    expect(csv).toMatch(/^P0001,a1,a2,2015-01-02T00:00:00\.000Z,2015-02-20T00:00:00\.000Z,1\.0000,600,1100,1100,true$/m);
    expect(csv).not.toMatch(/(^|,)T\d+(,|$)/m);                         // no titles
    expect(r.thresholds).toMatchObject({ dupSkipWords: 500, dupMinBlock: 5, dupCoverageMin: 0.27, dupLongRunMin: 50, minTellingWords: 1000 });
  });
  it('never reads transcripts of anonymous speakers or single-video people', async () => {
    const asked: string[][] = [];
    await runPrepare({ rows, loadTexts: loader(asked) });
    const all = asked.flat();
    expect(all).not.toContain('z1');
    expect(all).not.toContain('c1');
    expect(all).toContain('a1');
  });
  it('keeps the cohort (>= 2 prepared tellings) with capped selections in time order', async () => {
    const r = await runPrepare({ rows, loadTexts: loader([]) });
    expect(r.cohort.map((p) => [p.person_code, p.nSnapshot, p.prepared.length, p.selected.length])).toEqual([['P0001', 3, 2, 2], ['P0005', 7, 6, 4]]);
    const d = r.cohort.find((p) => p.person_code === 'P0005')!;
    // days 0,20,...,100: targets at 33.3 and 66.7 -> the tellings on days 40 and 60
    expect(d.selected.map((x) => x.video_id)).toEqual(['d1', 'd3', 'd4', 'd6']);
  });
  it('is deterministic and independent of input order and batch size', async () => {
    const a = await runPrepare({ rows, loadTexts: loader([]) });
    const b = await runPrepare({ rows: [...rows].reverse(), loadTexts: loader([]), batchVideos: 2 });
    const sig = (r: typeof a) => JSON.stringify([r.flow.rows, r.shortTellings, r.dupRemovals, r.dupPairs, r.cohort.map((p) => [p.person_code, p.selected.map((x) => x.video_id)])]);
    expect(sig(b)).toBe(sig(a));
  });
  it('the cap seed only matters for ties', async () => {
    const tied = ['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => row(id, 'profile:9', 'P0009', 5));
    const tt = new Map(tied.map((r) => [r.video_id, english(r.video_id, L)]));
    const load = async (ids: string[]) => new Map(ids.map((i) => [i, tt.get(i)!]));
    const sel = async (seed: string) => (await runPrepare({ rows: tied, loadTexts: load, capSeed: seed })).cohort[0].selected.map((x) => x.video_id).join();
    expect(await sel('x')).toBe(await sel('x'));
    const seen = new Set(await Promise.all(['s1', 's2', 's3', 's4', 's5', 's6', 's7'].map(sel)));
    expect(seen.size).toBeGreaterThan(1);
  });
  it('fails loudly if the loader does not return a transcript', async () => {
    await expect(runPrepare({ rows, loadTexts: async () => new Map() })).rejects.toThrow(/transcript not returned/);
  });
  it('a clip cut from a longer interview is removed as the same recording; the same words with a different intro are not skipped', async () => {
    const longText = english('L', 3000);
    const clipText = `intro one two three ${longText.split(' ').slice(1000, 2100).join(' ')}`;
    const rs = [row('long', 'profile:1', 'P0001', 1), row('clip', 'profile:1', 'P0001', 40), row('other', 'profile:1', 'P0001', 90)];
    const t = new Map([['long', longText], ['clip', clipText], ['other', english('O', L)]]);
    const r = await runPrepare({ rows: rs, loadTexts: async (ids) => new Map(ids.map((i) => [i, t.get(i)!])) });
    expect(r.dupRemovals).toHaveLength(1);
    expect(r.dupRemovals[0]).toMatchObject({ kept: 'long', removed: 'clip', coverage: 1 });
    expect(r.cohort[0].prepared.map((x) => x.video_id)).toEqual(['long', 'other']);
  });
});

describe('pilot sample', () => {
  const cohort = (counts: Record<string, number>) => Object.entries(counts).map(([code, k]) => ({ person_code: code, prepared: Array(k).fill(null) as SnapshotRow[] }));
  const frame = [
    ...Array.from({ length: 20 }, (_, i) => [`A${String(i).padStart(3, '0')}`, 2] as const),
    ...Array.from({ length: 20 }, (_, i) => [`B${String(i).padStart(3, '0')}`, 3 + (i % 3)] as const),   // 3..5
    ...Array.from({ length: 20 }, (_, i) => [`C${String(i).padStart(3, '0')}`, 6 + (i % 4)] as const),   // 6..9
  ];
  const c = cohort(Object.fromEntries(frame));
  it('groups by tellings: 2; 3-5; 6+', () => {
    expect([1, 2, 3, 5, 6, 38].map(pilotGroup)).toEqual([null, '2', '3-5', '3-5', '6+', '6+']);
  });
  it('draws 12 per group, 36 in total, deterministically for a seed', () => {
    const a = samplePilot(c, 'seed-1');
    expect(a.picks).toHaveLength(36);
    for (const g of ['2', '3-5', '6+']) expect(a.picks.filter((p) => p.group === g)).toHaveLength(PILOT_PER_GROUP);
    expect(a.shortfall).toEqual([]);
    expect(samplePilot(c, 'seed-1').picks).toEqual(a.picks);
    expect(samplePilot([...c].reverse(), 'seed-1').picks).toEqual(a.picks);
    expect(samplePilot(c, 'seed-2').picks.map((p) => p.person_code)).not.toEqual(a.picks.map((p) => p.person_code));
  });
  it('every pick is in the group its tellings say, with no duplicates', () => {
    const a = samplePilot(c, 's');
    expect(new Set(a.picks.map((p) => p.person_code)).size).toBe(36);
    for (const p of a.picks) expect(pilotGroup(p.n_tellings)).toBe(p.group);
  });
  it('reports a shortfall instead of silently sampling fewer', () => {
    const small = samplePilot(cohort({ A1: 2, A2: 2, B1: 3 }), 's');
    expect(small.shortfall.map((s) => s.group)).toEqual(['2', '3-5', '6+']);
    expect(small.available).toEqual({ '2': 2, '3-5': 1, '6+': 0 });
  });
});

describe('duplicate-threshold borderline pairs', () => {
  const mk = (id: string, coverage: number, longest_run: number) => ({ a: id, b: `${id}x`, coverage, longest_run });
  const grid = [
    ...Array.from({ length: 30 }, (_, i) => mk(`c${String(i).padStart(2, '0')}`, 0.10 + i * 0.01, 80)),      // run ok, coverage 0.10 .. 0.39
    ...Array.from({ length: 30 }, (_, i) => mk(`r${String(i).padStart(2, '0')}`, 0.50, 30 + i)),            // coverage ok, run 30 .. 59
  ];
  const by = (g: string, r: ReturnType<typeof pickBorderline>) => r.filter((x) => x.group === g).map((x) => x.pair);

  it('picks the pairs just below and just at or above each of the two thresholds, nearest first', () => {
    const r = pickBorderline(grid, undefined, 5);
    expect(BORDERLINE_GROUPS).toEqual(['coverage_below', 'coverage_at_or_above', 'run_below', 'run_at_or_above']);
    by('coverage_below', r).forEach((p, k) => expect(p.coverage).toBeCloseTo(0.26 - k * 0.01, 12));
    expect(by('coverage_below', r)).toHaveLength(5);
    expect(by('coverage_at_or_above', r)[0].coverage).toBeCloseTo(0.27, 12);       // 0.27 itself is "at or above"
    expect(by('coverage_at_or_above', r).map((p) => p.coverage)).toEqual([...by('coverage_at_or_above', r).map((p) => p.coverage)].sort((x, y) => x - y));
    expect(by('run_below', r).map((p) => p.longest_run)).toEqual([49, 48, 47, 46, 45]);
    expect(by('run_at_or_above', r).map((p) => p.longest_run)).toEqual([50, 51, 52, 53, 54]);
  });
  it('lists a pair once, returns fewer when a group lacks pairs, and breaks ties by video id', () => {
    const r = pickBorderline([mk('b', 0.26, 60), mk('a', 0.26, 60), mk('c', 0.30, 60)], undefined, 5);
    expect(r.map((x) => [x.group, x.pair.a])).toEqual([['coverage_below', 'a'], ['coverage_below', 'b'], ['coverage_at_or_above', 'c']]);
    expect(new Set(r.map((x) => x.pair.a)).size).toBe(r.length);
    expect(pickBorderline([], undefined, 5)).toEqual([]);
  });
  it('scorePersonPairs scores every pair that passes the pre-filter, earlier upload first, among tellings of >= 1,000 words', () => {
    const rs = [row('v2', 'profile:1', 'P0001', 9), row('v1', 'profile:1', 'P0001', 1), row('v3', 'profile:1', 'P0001', 20), row('v4', 'profile:1', 'P0001', 30)];
    const t = new Map([['v1', english('s', L)], ['v2', english('s', L)], ['v3', english('o', L)], ['v4', english('s', 600)]]);
    const p = scorePersonPairs(rs, t);
    expect(p.map((x) => [x.a, x.b, x.coverage, x.same])).toEqual([['v1', 'v2', 1, true]]);   // v3 differs; v4 is too short and is left out
  });
  it('scorePersonPairs throws on a missing transcript instead of treating it as empty', () => {
    const rs = [row('v1', 'profile:1', 'P0001', 1), row('v2', 'profile:1', 'P0001', 9)];
    expect(() => scorePersonPairs(rs, new Map([['v1', english('s', L)]]))).toThrow(/transcript not returned for v2/);
  });
  it('longestRunExcerpt returns the longest shared run, capped, or empty', () => {
    const a = `${english('p', 600)} ${words('shared', 40)} ${english('q', 50)}`;
    const b = `${english('r', 600)} ${words('shared', 40)} ${english('t', 50)}`;
    expect(longestRunExcerpt(a, b).split(' ')).toHaveLength(30);
    expect(longestRunExcerpt(a, b, undefined, 10)).toBe(words('shared', 10));
    expect(longestRunExcerpt(english('u', 700), english('v', 700))).toBe('');
  });
});

// ---- end to end on a fake database ------------------------------------------------------

describe('S1 scripts on a fake database', () => {
  const vids: Vid[] = [
    { id: 'a1', person: 'profile:1', text: english('a', L), description: 'Her new book is out now', date: '2015-01-01T00:00:00Z', title: 'Interview (2015)' },
    { id: 'a2', person: 'profile:1', text: english('a', L), date: '2016-01-01T00:00:00Z' },        // duplicate of a1
    { id: 'a3', person: 'profile:1', text: english('q', L), date: '2019-01-01T00:00:00Z', description: 'Recorded in March 2018' },
    { id: 'b1', person: 'named:b', text: english('b', L), date: '2015-06-01T00:00:00Z' },
    { id: 'b2', person: 'named:b', text: english('c', L), date: '2017-06-01T00:00:00Z' },
    { id: 'b3', person: 'named:b', text: english('d', L), date: '2020-06-01T00:00:00Z' },
    { id: 's1', person: 'profile:2', text: english('s', L) },
    { id: 'z1', person: 'anon:z1', text: english('z', L) },
  ];
  const profiles = [{ id: 1, bio: null, summary: 'Keynote speaker and healer', offerings: [] }, { id: 2, bio: null, summary: null, offerings: null }];
  const setup = () => {
    const f = fakeDb(world(vids, { experiencer_profiles: profiles }));
    const out = mkdtempSync(path.join(os.tmpdir(), 'rt-s1-'));
    const root = mkdtempSync(path.join(os.tmpdir(), 'rt-root-'));
    const logs: string[] = [];
    const log = (l: string) => logs.push(l);
    return { f, out, root, logs, log };
  };

  it('--from-db-preview computes everything read-only: no writes of any kind, files only under out/', async () => {
    const t = setup();
    await prepare(['--from-db-preview'], { db: t.f.db, log: t.log, outDir: t.out, env: {} });
    expect(writeCount(t.f)).toBe(0);
    const txt = t.logs.join('\n');
    expect(txt).toMatch(/PREVIEW/);
    expect(txt).toMatch(/2 duplicate recordings/);
    expect(txt).toMatch(/1c fewer than 1000 words/);
    expect(txt).toMatch(/tellings under 1000 words excluded: 0/);
    expect(txt).toMatch(/same-person pairs passing the lossless pre-filter: 1 .*1 of them are the same recording/);
    expect(txt).toMatch(/in 1 duplicate groups \(0 are chains/);
    expect(txt).toMatch(/P\d+ a1 a2 coverage 1\.000 longest run 600 words 1100\/1100 SAME RECORDING/);
    expect(existsSync(path.join(t.out, 'dup_pairs_scored.csv'))).toBe(true);
    expect(existsSync(path.join(t.out, 's1_short_tellings.csv'))).toBe(true);
    expect(existsSync(path.join(t.out, 'dup_high_containment_pairs.csv'))).toBe(false);
    expect(txt).toMatch(/pairs to compare: 3 consecutive \+ 1 first-to-last = 4/);   // a: 2 tellings -> 1 pair; b: 3 -> 2 + 1
    expect(txt).toMatch(/book or speaking mention.*: 1/);
    for (const f of ['s1_cohort.csv', 's1_selected_tellings.csv', 's1_duplicates_removed.csv', 's1_language_flags.csv']) expect(existsSync(path.join(t.out, f))).toBe(true);
    const tellings = readFileSync(path.join(t.out, 's1_selected_tellings.csv'), 'utf8');
    expect(tellings).toMatch(/stated|inferred/);
    expect(tellings).not.toMatch(/Interview|profile:|named:|anon:/);     // no titles, names or person keys
    expect(readFileSync(path.join(t.out, 's1_cohort.csv'), 'utf8')).not.toMatch(/profile:|named:/);
    expect(readFileSync(path.join(t.out, 's1_duplicates_removed.csv'), 'utf8')).toMatch(/person_code,video_kept,video_removed,coverage,longest_run,words_kept,words_removed,group_size,evidence_with,linked_via\nP\d+,a1,a2,1\.0000,600,1100,1100,2,a1,direct/);
  });
  it('--write is refused in preview mode', async () => {
    const t = setup();
    await expect(prepare(['--from-db-preview', '--write'], { db: t.f.db, log: t.log, outDir: t.out, env: {} })).rejects.toThrow(/not allowed with --from-db-preview/);
    expect(writeCount(t.f)).toBe(0);
  });
  it('without the migration, the frozen-snapshot mode explains and --from-db-preview still works', async () => {
    const t = setup();
    t.f.missing.add('rt_runs'); t.f.missing.add('rt_snapshot');
    await expect(prepare([], { db: t.f.db, log: t.log, outDir: t.out, env: {} })).rejects.toThrow(/migration not applied/);
    await expect(prepare(['--from-db-preview'], { db: t.f.db, log: t.log, outDir: t.out, env: {} })).resolves.toBeUndefined();
  });
  it('after S0 --write, S1 reads the frozen snapshot; --write adds one rt_runs row; a rerun is a no-op', async () => {
    const t = setup();
    await s0(['--write'], { db: t.f.db, repoRoot: t.root, log: t.log, env: {} });
    const before = t.f.ops.filter((o) => o.op !== 'select').length;
    await prepare(['--write'], { db: t.f.db, log: t.log, outDir: t.out, env: {} });
    const s1 = t.f.tables.rt_runs.find((r) => r.id === 'rt-s1-20261207')!;
    expect(s1).toMatchObject({ stage: 'S1', snapshot_run_id: 'rt-s0-20261207', status: 'completed' });
    expect(t.f.ops.filter((o) => o.op !== 'select').length - before).toBe(2);     // one insert + one bookkeeping update
    expect(t.f.tables.rt_snapshot).toHaveLength(8);                                 // untouched
    const after = t.f.ops.filter((o) => o.op !== 'select').length;
    await prepare(['--write'], { db: t.f.db, log: t.log, outDir: t.out, env: {} });
    expect(t.f.ops.filter((o) => o.op !== 'select').length).toBe(after);
  });
  it('S1 stops with a hash error if a transcript changed after the snapshot', async () => {
    const t = setup();
    await s0(['--write'], { db: t.f.db, repoRoot: t.root, log: t.log, env: {} });
    t.f.tables.nde_vids.find((r) => r.videoId === 'b2')!.subtitles_punctuated = 'edited after the freeze';
    await expect(prepare([], { db: t.f.db, log: t.log, outDir: t.out, env: {} })).rejects.toBeInstanceOf(SnapshotHashMismatchError);
    await expect(pilotMain(['--allow-short'], { db: t.f.db, log: t.log, outDir: t.out, env: {} })).rejects.toBeInstanceOf(SnapshotHashMismatchError);
  });
  it('dup-borderline writes the pairs file (ids, titles, dates, coverage, longest run, excerpt) and nothing to the database', async () => {
    const t = setup();
    await dupBorderline(['--from-db-preview'], { db: t.f.db, log: t.log, outDir: t.out, env: {} });
    expect(writeCount(t.f)).toBe(0);
    const csv = readFileSync(path.join(t.out, 'dup_borderline_pairs.csv'), 'utf8');
    expect(csv.split('\n')[0]).toBe('group,coverage,longest_run,video_id_a,video_id_b,target_id,person_code,title_a,title_b,upload_date_a,upload_date_b,words_a,words_b,same_recording,shared_excerpt');
    expect(csv).toMatch(/^coverage_at_or_above,1\.0000,600,a1,a2,a1\|a2,P\d+,/m);       // the duplicate
    expect(t.logs.join('\n')).toMatch(/1 same-person pairs passed the pre-filter .*; 1 are the same recording/);
    expect(t.logs.join('\n')).toMatch(/WARNING: fewer than 10 pairs/);               // far fewer than 10 per group in this tiny world
  });
  it('pilot-sample refuses a short group unless allowed, prints the seed and writes the list without names', async () => {
    const t = setup();
    await expect(pilotMain(['--from-db-preview'], { db: t.f.db, log: t.log, outDir: t.out, env: {} })).rejects.toThrow(/not enough people for the pilot/);
    expect(t.logs.join('\n')).toMatch(/pilot seed: rt-pilot-v1/);
    await pilotMain(['--from-db-preview', '--allow-short', '--seed', 'my-seed'], { db: t.f.db, log: t.log, outDir: t.out, env: {} });
    expect(t.logs.join('\n')).toMatch(/seed my-seed/);
    const csv = readFileSync(path.join(t.out, 'pilot_sample.csv'), 'utf8');
    expect(csv.split('\n')[0]).toBe('person_code,group,n_tellings,seed');
    expect(csv).not.toMatch(/profile:|named:/);
    expect(csv.trim().split('\n')).toHaveLength(3);                  // 2 people (a: 2 tellings, b: 3)
    expect(writeCount(t.f)).toBe(0);
  });
});

describe('S1 refuses an incomplete snapshot', () => {
  const rowsOf = (n: number): SnapshotRow[] => Array.from({ length: n }, (_, i) => row(`v${i}`, 'profile:1', 'P0001', i));
  const runFor = (rows: SnapshotRow[], over: Record<string, unknown> = {}) => ({
    id: 'rt-s0-20261207', stage: 'S0', status: 'completed',
    params: { summary: { videos: rows.length }, file_hashes: { manifest_sha256: manifestSha256(manifestCsv(rows)) } }, ...over,
  }) as Parameters<typeof assertSnapshotComplete>[1];

  it('accepts a completed run whose row count and manifest hash match', () => {
    const rows = rowsOf(3);
    expect(() => assertSnapshotComplete('r', runFor(rows), rows)).not.toThrow();
  });
  it('refuses when there is no run row', () => {
    expect(() => assertSnapshotComplete('r', null, rowsOf(3))).toThrow(/no rt_runs row/);
  });
  it('refuses a run that is not completed (an interrupted S0 --write)', () => {
    const rows = rowsOf(3);
    expect(() => assertSnapshotComplete('r', runFor(rows, { status: 'running' }), rows)).toThrow(/status is "running"/);
    expect(() => assertSnapshotComplete('r', runFor(rows, { status: 'failed' }), rows)).toThrow(IncompleteSnapshotError);
  });
  it('refuses when the row count differs from the video count the run recorded', () => {
    const rows = rowsOf(3);
    expect(() => assertSnapshotComplete('r', runFor(rows), rows.slice(0, 2))).toThrow(/2 rows but the run recorded 3/);
  });
  it('refuses when the stored rows no longer hash to the recorded manifest', () => {
    const rows = rowsOf(3);
    const tampered = rows.map((r, i) => (i === 1 ? { ...r, word_count: r.word_count + 1 } : r));
    expect(() => assertSnapshotComplete('r', runFor(rows), tampered)).toThrow(/manifest hash/);
  });
  it('refuses a run that did not record its video count; skips the hash check when none was recorded', () => {
    const rows = rowsOf(2);
    expect(() => assertSnapshotComplete('r', { id: 'r', stage: 'S0', status: 'completed', params: {} }, rows)).toThrow(/did not record its video count/);
    expect(() => assertSnapshotComplete('r', { id: 'r', stage: 'S0', status: 'completed', params: { summary: { videos: 2 } } }, rows)).not.toThrow();
  });
  it('refuses a run that is not an S0 run and reports every reason at once', () => {
    const rows = rowsOf(3);
    try { assertSnapshotComplete('r', runFor(rows, { stage: 'S1', status: 'running' }), rows.slice(1)); } catch (e) {
      expect((e as IncompleteSnapshotError).reasons).toHaveLength(4);
      return;
    }
    throw new Error('expected a refusal');
  });

  const vids: Vid[] = [
    { id: 'a1', person: 'profile:1', text: english('a', L), date: '2015-01-01T00:00:00Z' },
    { id: 'a2', person: 'profile:1', text: english('b', L), date: '2016-01-01T00:00:00Z' },
    { id: 'a3', person: 'profile:1', text: english('c', L), date: '2017-01-01T00:00:00Z' },
  ];
  const frozen = async () => {
    const f = fakeDb(world(vids));
    const out = mkdtempSync(path.join(os.tmpdir(), 'rt-inc-'));
    const root = mkdtempSync(path.join(os.tmpdir(), 'rt-incroot-'));
    await s0(['--write'], { db: f.db, repoRoot: root, log: () => {}, env: {} });
    return { f, out, run: (argv: string[] = []) => prepare(argv, { db: f.db, log: () => {}, outDir: out, env: {} }) };
  };
  it('prepare, dup-borderline and pilot-sample all refuse a snapshot whose S0 run is still "running"', async () => {
    const t = await frozen();
    t.f.tables.rt_runs[0].status = 'running';
    await expect(t.run()).rejects.toThrow(/not "completed"/);
    await expect(dupBorderline([], { db: t.f.db, log: () => {}, outDir: t.out, env: {} })).rejects.toBeInstanceOf(IncompleteSnapshotError);
    await expect(pilotMain(['--allow-short'], { db: t.f.db, log: () => {}, outDir: t.out, env: {} })).rejects.toBeInstanceOf(IncompleteSnapshotError);
  });
  it('prepare refuses when snapshot rows are missing', async () => {
    const t = await frozen();
    t.f.tables.rt_snapshot.pop();
    await expect(t.run()).rejects.toThrow(/2 rows but the run recorded 3/);
  });
  it('prepare refuses when a snapshot row was altered (manifest hash)', async () => {
    const t = await frozen();
    t.f.tables.rt_snapshot[0].word_count = 12345;
    await expect(t.run()).rejects.toThrow(/manifest hash/);
  });
  it('prepare refuses an unknown snapshot run id', async () => {
    const t = await frozen();
    await expect(t.run(['--snapshot-run', 'nope'])).rejects.toThrow(/no rt_runs row/);
  });
  it('a completed, intact snapshot is accepted', async () => {
    const t = await frozen();
    await expect(t.run()).resolves.toBeUndefined();
  });
  it('an S1 run left "running" with identical outputs is finished, not ignored; a failed one is refused', async () => {
    const t = await frozen();
    await t.run(['--write']);
    const s1 = t.f.tables.rt_runs.find((r) => r.id === 'rt-s1-20261207')!;
    s1.status = 'running'; s1.finished_at = null;
    await t.run(['--write']);
    expect(s1.status).toBe('completed');
    expect(s1.finished_at).not.toBeNull();
    s1.status = 'failed';
    await expect(t.run(['--write'])).rejects.toThrow(/status "failed"/);
    s1.status = 'running';
    // jsonb returns keys in its own order: a re-ordered but equal file_hashes is the same run; a changed value is refused
    const fh = (s1.params as { file_hashes: Record<string, string> }).file_hashes;
    const orig = { ...fh };
    (s1.params as { file_hashes: Record<string, string> }).file_hashes = Object.fromEntries(Object.entries(orig).reverse());
    s1.status = 'running';
    await t.run(['--write']);
    expect(s1.status).toBe('completed');
    s1.status = 'running';
    (s1.params as { file_hashes: Record<string, string> }).file_hashes = { ...Object.fromEntries(Object.entries(orig).reverse()), tellings: 'x' };
    await expect(t.run(['--write'])).rejects.toThrow(/different outputs/);
  });
});

describe('pilot sample record for the S2 run', () => {
  it('writes pilot_sample.json (seed, frame, person codes per group) and prints its SHA-256', async () => {
    const vids: Vid[] = ['a', 'b'].flatMap((p) => [1, 2, 3].map((i) => ({ id: `${p}${i}`, person: `profile:${p === 'a' ? 1 : 2}`, text: english(`${p}${i}`, L), date: `201${i}-01-01T00:00:00Z` })));
    const f = fakeDb(world(vids));
    const out = mkdtempSync(path.join(os.tmpdir(), 'rt-pj-'));
    const logs: string[] = [];
    await pilotMain(['--from-db-preview', '--allow-short', '--seed', 'abc'], { db: f.db, log: (l) => logs.push(l), outDir: out, env: {} });
    const json = readFileSync(path.join(out, 'pilot_sample.json'), 'utf8');
    const rec = JSON.parse(json);
    expect(rec).toMatchObject({ kind: 'retelling-study-pilot-sample', seed: 'abc', snapshot_mode: 'preview', per_group: 12 });
    expect(rec.person_codes['3-5']).toHaveLength(2);
    expect(rec.person_codes['2']).toEqual([]);
    expect(json).not.toMatch(/profile:|named:/);
    expect(logs.join('\n')).toContain(`pilot sample SHA-256 (record this in the S2 pilot run's rt_runs.params): ${sha256Hex(json)}`);
    // deterministic: same inputs and seed give the same bytes
    const out2 = mkdtempSync(path.join(os.tmpdir(), 'rt-pj2-'));
    await pilotMain(['--from-db-preview', '--allow-short', '--seed', 'abc'], { db: f.db, log: () => {}, outDir: out2, env: {} });
    expect(readFileSync(path.join(out2, 'pilot_sample.json'), 'utf8')).toBe(json);
  });
});
