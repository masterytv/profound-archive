import { existsSync, mkdtempSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { CUTOFF_TS, EXCLUDED_CHANNEL, MANIFEST_RELATIVE_PATH } from '../lib/config';
import { assignPersonCodes, sha256Hex, wordCount } from '../lib/hash';
import {
  fetchVerifiedTranscripts, manifestCsv, SnapshotHashMismatchError, verifySnapshotHash, type SnapshotRow,
} from '../lib/snapshot';
import { applyEligibilitySteps, computeSnapshot } from '../s0/eligibility';
import { main as s0 } from '../s0/snapshot';
import { CUTOFF, fakeDb, insertedInto, updateCount, world, writeCount, type Row, type Vid } from './fakes';

const vids: Vid[] = [
  { id: 'a1', person: 'profile:1', text: 'one two three four five' },
  { id: 'a2', person: 'profile:1', text: 'six seven eight', date: null },
  { id: 'b1', person: 'named:x', text: '', cleaned: 'cleaned text here' },        // falls to the cleaned column
  { id: 'c1', person: 'profile:2', nde: false },                                   // not an NDE: not in the study population
  { id: 'd1', person: 'profile:3', created: '2026-12-07T00:00:00Z' },              // ingested exactly at the cutoff: out
  { id: 'd2', person: 'profile:3', created: '2026-12-06T23:59:59Z' },              // one second before: in
  { id: 'e1', person: 'profile:4', channel: EXCLUDED_CHANNEL },
  { id: 'f1', person: null },                                                       // no accepted person link
  { id: 'g1', person: 'profile:5', text: '   ', cleaned: null, raw: null },        // no transcript
  { id: 'h1', person: 'profile:6', created: null },                                // created_at missing
  { id: 'i1', person: 'anon:i1', text: null, raw: 'only the raw column' },                     // anonymous, kept in the snapshot
];
const extra = { nde_analysis: [...world(vids).nde_analysis, { video_id: 'ghost', experience_type: 'nde' }] };

describe('S0 eligibility steps and flow counts', () => {
  it('counts every exclusion step for the flow diagram', async () => {
    const f = fakeDb({ ...world(vids), ...extra });
    const comp = await computeSnapshot(f.db, { cutoffTs: CUTOFF, seed: 's' });
    const rows = comp.flow.rows.map((r) => [r.step.split(' ')[0], r.remaining, r.removed]);
    expect(rows).toEqual([
      ['0', 11, null],   // c1 is not an NDE; ghost counts (it is in nde_analysis)
      ['1', 10, 1],      // ghost has no nde_vids row
      ['2a', 9, 1],      // h1: no created_at
      ['2b', 8, 1],      // d1: ingested exactly at the cutoff
      ['3', 7, 1],       // e1: channel excluded
      ['4', 6, 1],       // f1: no accepted link
      ['5', 5, 1],       // g1: no transcript
    ]);
  });
  it('keeps exactly the eligible videos', async () => {
    const f = fakeDb({ ...world(vids), ...extra });
    const comp = await computeSnapshot(f.db, { cutoffTs: CUTOFF, seed: 's' });
    expect(comp.rows.map((r) => r.video_id).sort()).toEqual(['a1', 'a2', 'b1', 'd2', 'i1']);
    expect(comp.people).toBe(4); // profile:1, named:x, profile:3, anon:i1
  });
  it('records transcript column, SHA-256 of the exact text and word count', async () => {
    const f = fakeDb({ ...world(vids), ...extra });
    const comp = await computeSnapshot(f.db, { cutoffTs: CUTOFF, seed: 's' });
    const by = new Map(comp.rows.map((r) => [r.video_id, r]));
    expect(by.get('a1')).toMatchObject({ transcript_column: 'subtitles_punctuated', transcript_sha256: sha256Hex('one two three four five'), word_count: 5 });
    expect(by.get('b1')).toMatchObject({ transcript_column: 'subtitles_cleaned', transcript_sha256: sha256Hex('cleaned text here'), word_count: 3 });
    expect(by.get('i1')).toMatchObject({ transcript_column: 'subtitles' });
    expect(by.get('a2')!.upload_date).toBeNull();
    expect(by.get('a1')!.cutoff_ts).toBe(CUTOFF);
    // the exact text, not a trimmed one: a trailing newline changes the hash
    expect(sha256Hex('one two three four five\n')).not.toBe(sha256Hex('one two three four five'));
  });
  it('an unparsable created_at is its own flow step, separate from "at or after the cutoff"', () => {
    const m = (id: string, created: string | null) => [id, { videoId: id, created_at: created, date: null, title: null, channelName: 'c', description: null }] as const;
    const r = applyEligibilitySteps({
      ndeVideoIds: ['a', 'b', 'c', 'd'],
      meta: new Map([m('a', 'not a date'), m('b', null), m('c', '2026-12-08T00:00:00Z'), m('d', '2026-01-01T00:00:00Z')]),
      personMap: new Map([['a', 'p'], ['b', 'p'], ['c', 'p'], ['d', 'p']]),
    }, Date.parse(CUTOFF));
    const rows = r.flow.rows.map((x) => [x.step.split(' ')[0], x.removed, x.remaining]);
    expect(rows).toEqual([['0', null, 4], ['1', 0, 4], ['2a', 2, 2], ['2b', 1, 1], ['3', 0, 1], ['4', 0, 1]]);
    expect(r.flow.rows[2].reason).toMatch(/missing \(1\).*not a date \(1\)/);
    expect(r.detail).toMatchObject({ createdAtMissing: 1, createdAtUnreadable: 1 });
  });
  it('the channel and cutoff cuts are exact', () => {
    const meta = (id: string, created: string | null, channelName: string) => [id, { videoId: id, created_at: created, date: null, title: null, channelName, description: null }] as const;
    const r = applyEligibilitySteps({
      ndeVideoIds: ['x', 'y', 'z', 'w'],
      meta: new Map([meta('x', '2026-12-06T23:59:59Z', 'Life After Life NDE '), meta('y', '2026-12-07T00:00:00Z', 'ok'), meta('z', '2026-12-06T23:59:59Z', 'ok'), meta('w', '2026-12-06T23:59:59Z', 'life after life nde')]),
      personMap: new Map([['x', 'p'], ['y', 'p'], ['z', 'p'], ['w', 'p']]),
    }, Date.parse(CUTOFF));
    // exact channel match only: a trailing space or different case is a different channel
    expect(r.candidates.map((c) => c.meta.videoId)).toEqual(['w', 'x', 'z']);
  });
  it('person codes are deterministic, order-independent, seed-dependent and pseudonymous', () => {
    const keys = ['profile:1', 'named:jane doe', 'anon:v1', 'profile:22'];
    const a = assignPersonCodes(keys, 'seed');
    const b = assignPersonCodes([...keys].reverse(), 'seed');
    expect([...a.entries()].sort()).toEqual([...b.entries()].sort());
    expect([...a.values()].sort()).toEqual(['P0001', 'P0002', 'P0003', 'P0004']);
    const c = assignPersonCodes(keys, 'another seed');
    expect([...c.entries()]).not.toEqual([...a.entries()]);
    for (const code of a.values()) expect(code).not.toMatch(/jane|profile|anon/i);
    expect(wordCount('  a  b\nc ')).toBe(3);
  });
});

describe('the person map is rebuilt as of the cutoff', () => {
  it('matches the live view when nothing changed after the cutoff (0 videos differ)', async () => {
    const f = fakeDb({ ...world(vids), ...extra });
    const comp = await computeSnapshot(f.db, { cutoffTs: CUTOFF, seed: 's' });
    expect(comp.mapComparison).toMatchObject({ differing: 0, onlyInRebuilt: 0, onlyInLive: 0, differentKey: 0 });
    expect(comp.mapComparison.rebuilt).toBe(comp.mapComparison.live);
  });
  it('rows created after the cutoff are ignored, not refused: the snapshot keeps the cutoff-day map and reports the drift', async () => {
    const w = world(vids);
    // after the cutoff someone rejected the link of a1 and the live view lost it
    w.bt_link_decisions.push({ id: 99, link_id: 1, decision: 'reject', created_at: '2026-12-07T08:00:00Z' });
    w.bt_effective_person_map = w.bt_effective_person_map.filter((r) => r.video_id !== 'a1');
    // and a brand new link was accepted after the cutoff for a video that had none
    w.bt_person_links.push({ id: 100, video_id: 'f1', person_key: 'profile:50', source: 'profile_video_ids', created_at: '2026-12-07T09:00:00Z' });
    w.bt_link_decisions.push({ id: 100, link_id: 100, decision: 'accept', created_at: '2026-12-07T09:00:00Z' });
    w.bt_effective_person_map.push({ video_id: 'f1', person_key: 'profile:50' });
    const f = fakeDb({ ...w, ...extra });
    const comp = await computeSnapshot(f.db, { cutoffTs: CUTOFF, seed: 's' });
    expect(comp.rows.map((r) => r.video_id).sort()).toEqual(['a1', 'a2', 'b1', 'd2', 'i1']);   // a1 stays in, f1 stays out
    expect(comp.mapComparison).toMatchObject({ differing: 2, onlyInRebuilt: 1, onlyInLive: 1, differentKey: 0 });
  });
});

describe('S0 snapshot CLI', () => {
  const setup = (extraTables: Record<string, unknown[]> = {}) => {
    const f = fakeDb({ ...world(vids), ...extra, ...(extraTables as Record<string, Row[]>) });
    const root = mkdtempSync(path.join(os.tmpdir(), 'rt-s0-'));
    const logs: string[] = [];
    const run = (argv: string[], db = f.db) => s0(argv, { db, repoRoot: root, log: (l) => logs.push(l), env: {} });
    return { f, root, logs, run, manifest: path.join(root, MANIFEST_RELATIVE_PATH) };
  };

  it('--dry-run (the default) prints the flow table and writes nothing: no rows, no file', async () => {
    const t = setup();
    await t.run([]);
    expect(writeCount(t.f)).toBe(0);
    expect(existsSync(t.manifest)).toBe(false);
    const out = t.logs.join('\n');
    expect(out).toMatch(/step\s+removed\s+remaining/);
    expect(out).toMatch(/dry-run: nothing was written/);
    // no titles, no transcript text in the output
    expect(out).not.toMatch(/Title a1|one two three/);
  });
  it('dry-run works before the migration exists (rt tables missing)', async () => {
    const t = setup();
    t.f.missing.add('rt_runs'); t.f.missing.add('rt_snapshot');
    await expect(t.run(['--dry-run'])).resolves.toBeUndefined();
  });
  it('--write and --dry-run together are refused', async () => {
    const t = setup();
    await expect(t.run(['--write', '--dry-run'])).rejects.toThrow(/mutually exclusive/);
  });
  it('--write before the migration says so and writes nothing', async () => {
    const t = setup();
    t.f.missing.add('rt_runs');
    await expect(t.run(['--write'])).rejects.toThrow(/apply .*20261207_001_retelling_study\.sql/);
    expect(writeCount(t.f)).toBe(0);
    expect(existsSync(t.manifest)).toBe(false);
  });
  it('--write is not blocked by link or merge rows created after the cutoff; the drift count is stored in rt_runs.params', async () => {
    const t = setup({
      bt_person_links: [...world(vids).bt_person_links, { id: 500, video_id: 'f1', person_key: 'profile:50', source: 'profile_video_ids', created_at: '2026-12-07T08:00:00Z' }],
      bt_link_decisions: [...world(vids).bt_link_decisions, { id: 500, link_id: 500, decision: 'accept', created_at: '2026-12-07T08:00:00Z' }],
      bt_effective_person_map: [...world(vids).bt_effective_person_map, { video_id: 'f1', person_key: 'profile:50' }],
    });
    await t.run(['--write']);
    expect(t.f.tables.rt_snapshot).toHaveLength(5);
    const p = t.f.tables.rt_runs[0].params as { person_map: { differing: number; onlyInLive: number; rebuilt: number } };
    expect(p.person_map).toMatchObject({ differing: 1, onlyInLive: 1 });
    expect(t.logs.join('\n')).toMatch(/1 videos differ \(the live map changed after the cutoff/);
  });
  it('dry-run prints the rebuilt-vs-live comparison, 0 differences when nothing drifted', async () => {
    const t = setup();
    await t.run([]);
    expect(t.logs.join('\n')).toMatch(/person map rebuilt as of the cutoff: \d+ videos; the live bt_effective_person_map has \d+; 0 videos differ/);
    expect(t.logs.join('\n')).toMatch(/0 videos differ \(as expected\)/);
    expect(writeCount(t.f)).toBe(0);
  });
  it('--write inserts one rt_runs row and one rt_snapshot row per video, then the manifest; only bookkeeping is updated', async () => {
    const t = setup();
    await t.run(['--write']);
    expect(insertedInto(t.f, 'rt_runs')).toBe(1);
    expect(insertedInto(t.f, 'rt_snapshot')).toBe(5);
    expect(updateCount(t.f)).toBe(1);
    const run = t.f.tables.rt_runs[0];
    expect(run).toMatchObject({ id: 'rt-s0-20261207', stage: 'S0', snapshot_run_id: null, status: 'completed' });
    expect((run.params as { cutoff_ts: string; person_code_seed: string }).cutoff_ts).toBe(CUTOFF_TS);
    expect((run.params as { person_code_seed: string }).person_code_seed).toBe('rt-snapshot-v1');
    expect((run.params as { person_map: { differing: number } }).person_map.differing).toBe(0);
    expect((run.params as { summary: { videos: number } }).summary.videos).toBe(5);
    const csv = readFileSync(t.manifest, 'utf8');
    expect(csv.split('\n')[0]).toBe('video_id,person_code,transcript_sha256,word_count,upload_date');
    expect(csv.trim().split('\n')).toHaveLength(6);
    expect(csv).not.toMatch(/Title|profile:|named:|anon:|one two/);   // no titles, names, person keys or text
    expect((run.params as { file_hashes: { manifest_sha256: string } }).file_hashes.manifest_sha256).toBe(sha256Hex(csv));
    for (const r of t.f.tables.rt_snapshot) expect(r.person_code).toMatch(/^P\d{4}$/);
  });
  it('is idempotent: a second --write with unchanged inputs adds nothing and leaves the manifest identical', async () => {
    const t = setup();
    await t.run(['--write']);
    const before = readFileSync(t.manifest, 'utf8');
    const ops = t.f.ops.filter((o) => o.op !== 'select').length;
    await t.run(['--write']);
    expect(t.f.ops.filter((o) => o.op !== 'select').length).toBe(ops);
    expect(readFileSync(t.manifest, 'utf8')).toBe(before);
    expect(t.f.tables.rt_snapshot).toHaveLength(5);
  });
  it('resumes: after a partial write only the missing rows are inserted', async () => {
    const t = setup();
    await t.run(['--write']);
    t.f.tables.rt_snapshot.splice(2);                      // pretend the process died after 2 rows
    t.f.tables.rt_runs[0].status = 'running';
    await t.run(['--write']);
    expect(t.f.tables.rt_snapshot).toHaveLength(5);
    expect(t.f.tables.rt_runs[0].status).toBe('completed');
  });
  it('refuses when the inputs changed under the same run id', async () => {
    const t = setup();
    await t.run(['--write']);
    t.f.tables.nde_vids.find((r) => r.videoId === 'a1')!.subtitles_punctuated = 'one two three four five six';
    await expect(t.run(['--write'])).rejects.toThrow(/inputs changed/);
  });
  it('refuses a second S0 run id: the snapshot is frozen once', async () => {
    const t = setup();
    await t.run(['--write']);
    await expect(t.run(['--write', '--run-id', 'other'])).rejects.toThrow(/frozen once/);
    expect(t.f.tables.rt_runs).toHaveLength(1);
  });
  it('refuses to overwrite a published manifest that differs', async () => {
    const t = setup();
    await t.run(['--write']);
    const { writeFileSync } = await import('fs');
    writeFileSync(t.manifest, 'tampered\n');
    t.f.tables.rt_runs[0].status = 'running';
    await expect(t.run(['--write'])).rejects.toThrow(/differs from the snapshot/);
  });
});

describe('snapshot manifest and hash verification', () => {
  const row = (id: string, text: string, col: SnapshotRow['transcript_column'] = 'subtitles_punctuated') => ({ video_id: id, transcript_sha256: sha256Hex(text), transcript_column: col });
  const tr = (id: string, text: string, source: 'subtitles_punctuated' | 'subtitles_cleaned' | 'subtitles' = 'subtitles_punctuated') => ({ videoId: id, text, source });

  it('passes when every hash and column matches', () => {
    expect(() => verifySnapshotHash([row('a', 'hello world')], [tr('a', 'hello world')])).not.toThrow();
  });
  it('STOPS with an error on a hash mismatch, naming the video but never the text', () => {
    let err: unknown;
    try { verifySnapshotHash([row('a', 'hello world')], [tr('a', 'hello worlds SECRET TEXT')]); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SnapshotHashMismatchError);
    expect((err as Error).message).toMatch(/a \(text hash differs\)/);
    expect((err as Error).message).not.toMatch(/SECRET|hello/);
  });
  it('stops when the transcript is missing or the column changed', () => {
    expect(() => verifySnapshotHash([row('a', 'x y')], [])).toThrow(/transcript missing/);
    expect(() => verifySnapshotHash([row('a', 'x y')], [tr('a', 'x y', 'subtitles_cleaned')])).toThrow(/column changed/);
  });
  it('reports every mismatch, not just the first', () => {
    try { verifySnapshotHash([row('a', '1'), row('b', '2'), row('c', '3')], [tr('a', 'x'), tr('b', '2'), tr('c', 'y')]); } catch (e) {
      expect((e as SnapshotHashMismatchError).mismatches.map((m) => m.video_id)).toEqual(['a', 'c']);
      return;
    }
    throw new Error('expected a mismatch error');
  });
  it('fetchVerifiedTranscripts verifies each page before yielding it', async () => {
    const rows = [{ video_id: 'a1', transcript_sha256: sha256Hex('good text'), transcript_column: 'subtitles_punctuated' }] as SnapshotRow[];
    const ok = fakeDb({ nde_vids: [{ videoId: 'a1', subtitles_punctuated: 'good text' }] });
    const pages: string[] = [];
    for await (const p of fetchVerifiedTranscripts(ok.db, rows)) pages.push(...p.map((t) => t.text));
    expect(pages).toEqual(['good text']);
    const changed = fakeDb({ nde_vids: [{ videoId: 'a1', subtitles_punctuated: 'edited text' }] });
    await expect((async () => { for await (const _ of fetchVerifiedTranscripts(changed.db, rows)) void _; })()).rejects.toBeInstanceOf(SnapshotHashMismatchError);
  });
  it('manifest CSV is sorted, has the five public columns and no titles or names', () => {
    const csv = manifestCsv([
      { video_id: 'b', person_code: 'P0002', transcript_sha256: 'h2', word_count: 7, upload_date: '2020-01-01T00:00:00Z' },
      { video_id: 'a', person_code: 'P0001', transcript_sha256: 'h1', word_count: 5, upload_date: null },
    ]);
    expect(csv).toBe('video_id,person_code,transcript_sha256,word_count,upload_date\na,P0001,h1,5,\nb,P0002,h2,7,2020-01-01T00:00:00.000Z\n');
  });
});
