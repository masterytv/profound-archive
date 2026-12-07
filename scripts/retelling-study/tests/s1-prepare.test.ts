import { existsSync, mkdtempSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { PILOT_PER_GROUP } from '../lib/config';
import { sha256Hex } from '../lib/hash';
import { SnapshotHashMismatchError, type SnapshotRow } from '../lib/snapshot';
import { main as s0 } from '../s0/snapshot';
import { main as prepare } from '../s1/prepare';
import { main as dupBorderline, pickBorderline, scorePersonPairs } from '../s1/dup-borderline';
import { main as pilotMain } from '../s1/pilot-sample';
import { pilotGroup, runPrepare, samplePilot } from '../s1/pipeline';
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
const ES = 'yo creo que fue el dia en que fuimos al hospital porque mi madre dijo que tenia que ir con ella para ver al medico y despues volvimos a casa por la tarde'.repeat(1);

describe('runPrepare: flow, duplicates, language, cap', () => {
  const rows = [
    row('a1', 'profile:1', 'P0001', 1), row('a2', 'profile:1', 'P0001', 50), row('a3', 'profile:1', 'P0001', 100),   // a2 duplicates a1
    row('b1', 'profile:2', 'P0002', 1), row('b2', 'profile:2', 'P0002', 9),                                          // b2 is Spanish
    row('c1', 'profile:3', 'P0003', 1),                                                                              // single video
    row('z1', 'anon:z1', 'P0004', 1),                                                                                // anonymous
    ...['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((id, i) => row(id, 'profile:4', 'P0005', i * 20)),                   // 6 distinct tellings
  ];
  const texts = new Map<string, string>([
    ['a1', english('a', 80)], ['a2', english('a', 80)], ['a3', english('q', 80)],
    ['b1', english('b', 80)], ['b2', ES],
    ['c1', english('c', 80)], ['z1', english('z', 80)],
    ...['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((id) => [id, english(id, 80)] as [string, string]),
  ]);
  const loader = (asked: string[][]) => async (ids: string[]) => { asked.push(ids); return new Map(ids.map((i) => [i, texts.get(i)!])); };

  it('reproduces the flow step by step, with removed + remaining adding up', async () => {
    const r = await runPrepare({ rows, loadTexts: loader([]) });
    const t = r.flow.rows.map((x) => [x.step.split(' ')[0], x.removed, x.remaining, x.people]);
    expect(t).toEqual([
      ['S0', null, 13, 5],   // 13 videos, 5 people
      ['1', 1, 12, 4],       // anon removed
      ['1b', 1, 11, 3],      // c1's person had one video
      ['2', 1, 10, 3],       // a2 duplicate of a1
      ['3', 1, 9, 3],        // b2 Spanish
      ['4', 1, 8, 2],        // b1 alone -> person b dropped
      ['5', 2, 6, 2],        // person 4 capped from 6 to 4 -> removes 2
    ]);
    for (let i = 1; i < r.flow.rows.length; i++) expect(r.flow.rows[i].removed).toBe(r.flow.rows[i - 1].remaining - r.flow.rows[i].remaining);
  });
  it('logs each duplicate removal (kept, removed, score) and each language decision', async () => {
    const r = await runPrepare({ rows, loadTexts: loader([]) });
    expect(r.dupRemovals).toEqual([{ kept: 'a1', removed: 'a2', score: 1, person_code: 'P0001' }]);
    const es = r.language.find((l) => l.video_id === 'b2')!;
    expect(es.flagged).toBe(true);
    expect(r.language.find((l) => l.video_id === 'b1')!.flagged).toBe(false);
    expect(r.language.some((l) => l.video_id === 'a2')).toBe(false);   // a duplicate is removed before the language check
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
    expect(r.cohort.map((p) => [p.person_code, p.nSnapshot, p.prepared.length, p.selected.length])).toEqual([['P0001', 3, 2, 2], ['P0005', 6, 6, 4]]);
    const d = r.cohort.find((p) => p.person_code === 'P0005')!;
    // days 0,20,...,100: targets at 33.3 and 66.7 -> the tellings on days 40 and 60
    expect(d.selected.map((x) => x.video_id)).toEqual(['d1', 'd3', 'd4', 'd6']);
  });
  it('is deterministic and independent of input order and batch size', async () => {
    const a = await runPrepare({ rows, loadTexts: loader([]) });
    const b = await runPrepare({ rows: [...rows].reverse(), loadTexts: loader([]), batchVideos: 2 });
    const sig = (r: typeof a) => JSON.stringify([r.flow.rows, r.dupRemovals, r.cohort.map((p) => [p.person_code, p.selected.map((x) => x.video_id)])]);
    expect(sig(b)).toBe(sig(a));
  });
  it('the cap seed only matters for ties', async () => {
    const tied = ['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => row(id, 'profile:9', 'P0009', 5));
    const tt = new Map(tied.map((r) => [r.video_id, english(r.video_id, 80)]));
    const load = async (ids: string[]) => new Map(ids.map((i) => [i, tt.get(i)!]));
    const sel = async (seed: string) => (await runPrepare({ rows: tied, loadTexts: load, capSeed: seed })).cohort[0].selected.map((x) => x.video_id).join();
    expect(await sel('x')).toBe(await sel('x'));
    const seen = new Set(await Promise.all(['s1', 's2', 's3', 's4', 's5', 's6', 's7'].map(sel)));
    expect(seen.size).toBeGreaterThan(1);
  });
  it('fails loudly if the loader does not return a transcript', async () => {
    await expect(runPrepare({ rows, loadTexts: async () => new Map() })).rejects.toThrow(/transcript not returned/);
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
  const mk = (id: string, score: number) => ({ a: id, b: `${id}x`, score });
  it('picks the 15 just below and the 15 at or above 0.50, nearest first', () => {
    const pairs = Array.from({ length: 100 }, (_, i) => mk(`p${String(i).padStart(3, '0')}`, i / 100));   // 0.00 .. 0.99
    const { below, atOrAbove } = pickBorderline(pairs, 0.5, 15);
    expect(below).toHaveLength(15);
    expect(atOrAbove).toHaveLength(15);
    expect(below[0].score).toBe(0.49);
    expect(below[14].score).toBeCloseTo(0.35, 12);
    expect(atOrAbove[0].score).toBe(0.5);                     // exactly 0.50 is "at or above"
    expect(atOrAbove[14].score).toBeCloseTo(0.64, 12);
    expect(Math.max(...below.map((p) => p.score))).toBeLessThan(0.5);
  });
  it('returns fewer when a side lacks pairs, and breaks score ties by video id', () => {
    const r = pickBorderline([mk('b', 0.4), mk('a', 0.4), mk('c', 0.6)], 0.5, 15);
    expect(r.below.map((p) => p.a)).toEqual(['a', 'b']);
    expect(r.atOrAbove).toHaveLength(1);
  });
  it('scorePersonPairs scores every pair of one person, earlier upload first', () => {
    const rs = [row('v2', 'profile:1', 'P0001', 9), row('v1', 'profile:1', 'P0001', 1), row('v3', 'profile:1', 'P0001', 20)];
    const t = new Map([['v1', words('s', 40)], ['v2', words('s', 40)], ['v3', words('o', 40)]]);
    const p = scorePersonPairs(rs, t);
    expect(p.map((x) => [x.a, x.b, x.score])).toEqual([['v1', 'v2', 1], ['v1', 'v3', 0], ['v2', 'v3', 0]]);
  });
});

// ---- end to end on a fake database ------------------------------------------------------

describe('S1 scripts on a fake database', () => {
  const vids: Vid[] = [
    { id: 'a1', person: 'profile:1', text: english('a', 90), description: 'Her new book is out now', date: '2015-01-01T00:00:00Z', title: 'Interview (2015)' },
    { id: 'a2', person: 'profile:1', text: english('a', 90), date: '2016-01-01T00:00:00Z' },        // duplicate of a1
    { id: 'a3', person: 'profile:1', text: english('q', 90), date: '2019-01-01T00:00:00Z', description: 'Recorded in March 2018' },
    { id: 'b1', person: 'named:b', text: english('b', 90), date: '2015-06-01T00:00:00Z' },
    { id: 'b2', person: 'named:b', text: english('c', 90), date: '2017-06-01T00:00:00Z' },
    { id: 'b3', person: 'named:b', text: english('d', 90), date: '2020-06-01T00:00:00Z' },
    { id: 's1', person: 'profile:2', text: english('s', 90) },
    { id: 'z1', person: 'anon:z1', text: english('z', 90) },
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
    expect(txt).toMatch(/pairs to compare: 3 consecutive \+ 1 first-to-last = 4/);   // a: 2 tellings -> 1 pair; b: 3 -> 2 + 1
    expect(txt).toMatch(/book or speaking mention.*: 1/);
    for (const f of ['s1_cohort.csv', 's1_selected_tellings.csv', 's1_duplicates_removed.csv', 's1_language_flags.csv']) expect(existsSync(path.join(t.out, f))).toBe(true);
    const tellings = readFileSync(path.join(t.out, 's1_selected_tellings.csv'), 'utf8');
    expect(tellings).toMatch(/stated|inferred/);
    expect(tellings).not.toMatch(/Interview|profile:|named:|anon:/);     // no titles, names or person keys
    expect(readFileSync(path.join(t.out, 's1_cohort.csv'), 'utf8')).not.toMatch(/profile:|named:/);
    expect(readFileSync(path.join(t.out, 's1_duplicates_removed.csv'), 'utf8')).toMatch(/a1,a2,1\.0000/);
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
  it('dup-borderline writes the pairs file (ids, titles, dates, score, excerpt) and nothing to the database', async () => {
    const t = setup();
    await dupBorderline(['--from-db-preview'], { db: t.f.db, log: t.log, outDir: t.out, env: {} });
    expect(writeCount(t.f)).toBe(0);
    const csv = readFileSync(path.join(t.out, 'dup_borderline_pairs.csv'), 'utf8');
    expect(csv.split('\n')[0]).toBe('side,jaccard,video_id_a,video_id_b,target_id,person_code,title_a,title_b,upload_date_a,upload_date_b,ngrams_a,ngrams_b,shared_excerpt');
    expect(csv).toMatch(/at_or_above,1\.0000,a1,a2,a1\|a2,/);       // the duplicate
    expect(csv).toMatch(/below,0\.0000/);
    expect(t.logs.join('\n')).toMatch(/WARNING: only/);               // far fewer than 15 per side in this tiny world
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
