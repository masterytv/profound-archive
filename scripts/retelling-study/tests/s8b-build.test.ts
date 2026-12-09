import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { seedRank, compareStr } from '../lib/hash';
import { compareSample, sampleOf } from '../s6/build-pilot-marking';
import { secondCheckerCount } from '../s6/sampling';
import { SAMPLE_ID, SAMPLE_SIZES, SEEDS, SHOWN_AI_ANSWER, TARGET_TABLE } from '../s8b/audit-config';
import { buildAudit, main } from '../s8b/build-audit';
import { writeCount } from './fakes';
import { IDS, makeFullWorld, RUNS } from './s8b-world';

const opts = { s3RunId: RUNS.s3, s4RunId: RUNS.s4 };

type KeyItem = { kind: string; target_id: string; target_table: string | null; sample_id: string; shown_ai_answer: boolean; second_checker: boolean; n: number; swapped?: boolean; one_sided?: boolean; shown_sides?: string; also_in_blind_sample?: boolean; ai?: Record<string, any> };
const keyItems = (r: { key: Record<string, unknown> }) => r.key.items as Record<string, KeyItem>;
const itemsOf = (r: { items: Record<string, unknown> }) => r.items.items as Array<Record<string, any>>;
const afterOf = (r: { itemsAfter: Record<string, unknown> }) => r.itemsAfter.items as Array<Record<string, any>>;
const ofKind = (r: { key: Record<string, unknown> }, kind: string) => Object.values(keyItems(r)).filter((x) => x.kind === kind);

describe('build-audit: sample sizes, pools and what is read', () => {
  const w = makeFullWorld();
  it('draws 100 details and 200 change codes (the PROTOCOL 8b sizes), and reads nothing but selects', async () => {
    const r = await buildAudit(w.f.db, opts);
    expect(SAMPLE_SIZES).toEqual({ details: 100, changes: 200 });
    expect(ofKind(r, 'audit_detail')).toHaveLength(100);
    expect(ofKind(r, 'audit_change')).toHaveLength(200);
    expect(writeCount(w.f)).toBe(0);
    expect(r.report.join('\n')).toMatch(/change codes: sampled 200 \(simple random, no stratification, seed rt-audit8b-s4-v1\)/);
    expect(r.report.join('\n')).toMatch(/details: pool \d+ valid detail rows/);
  });
  it('targets, tables, sample ids and the blind flag follow the kind (audit_change is blind; the schema forces it)', async () => {
    const r = await buildAudit(w.f.db, opts);
    const detailIds = new Set((w.f.tables.rt_details as Array<{ id: number }>).map((x) => x.id));
    const alignIds = new Set((w.f.tables.rt_alignments as Array<{ id: number }>).map((x) => x.id));
    for (const x of Object.values(keyItems(r))) {
      expect(x.target_table).toBe((TARGET_TABLE as Record<string, string>)[x.kind]);
      expect(x.sample_id).toBe((SAMPLE_ID as Record<string, string>)[x.kind]);
      expect(x.shown_ai_answer).toBe((SHOWN_AI_ANSWER as Record<string, boolean>)[x.kind]);
      expect((x.kind === 'audit_detail' ? detailIds : alignIds).has(Number(x.target_id))).toBe(true);
    }
    expect(ofKind(r, 'audit_change').every((x) => x.shown_ai_answer === false)).toBe(true);
    expect(SAMPLE_ID.audit_detail).toBe('rt-audit8b-s3-v1');
    expect(SAMPLE_ID.audit_change).toBe('rt-audit8b-s4-v1');
    expect(SAMPLE_ID.s4_contradiction_review).toBe('rt-audit8b-contra-v1');
  });
  it('the detail pool is valid detail rows only: no telling-code rows, no invalid rows', async () => {
    const r = await buildAudit(w.f.db, { ...opts, sizes: { details: 100000, changes: 5 } });
    const rows = new Map((w.f.tables.rt_details as Array<Record<string, any>>).map((d) => [d.id as number, d]));
    const picked = ofKind(r, 'audit_detail').map((x) => rows.get(Number(x.target_id))!);
    for (const d of picked) { expect(d.row_kind).toBe('detail'); expect(d.valid).toBe(true); expect(d.telling_code).toBeNull(); }
    expect(picked).toHaveLength([...rows.values()].filter((d) => d.row_kind === 'detail' && d.valid).length);
  });
  it('asking for more than the pool holds gives all of it and says so', async () => {
    const r = await buildAudit(w.f.db, { ...opts, sizes: { details: 100000, changes: 100000 } });
    expect(ofKind(r, 'audit_change').length).toBe((r.key.pools as Record<string, number>).coded_rows);
    expect(r.report.join('\n')).toMatch(/NOTE: the pool holds fewer than 100000 coded rows/);
  });
});

describe('the change codes are a SIMPLE random sample (no stratification)', () => {
  const w = makeFullWorld();
  it('is exactly the 200 lowest sha256 ranks of seed and row id over the valid coded rows of pairs judged the same event', async () => {
    const r = await buildAudit(w.f.db, opts);
    const pool = [...w.codeOfRow.keys()];
    const expected = pool.map((id) => ({ id, r: seedRank(SEEDS.s4, String(id)) })).sort((a, b) => compareStr(a.r, b.r) || a.id - b.id).slice(0, 200).map((x) => String(x.id));
    expect(ofKind(r, 'audit_change').map((x) => x.target_id).sort()).toEqual([...expected].sort());
    expect((r.key.pools as Record<string, number>).coded_rows).toBe(pool.length);
  });
  it('does not force a minimum per code: the sample counts are whatever the draw gave, and the key records pool and sample counts for every code', async () => {
    const r = await buildAudit(w.f.db, opts);
    const sampling = r.key.sampling as { pool_counts_by_code: Record<string, number>; sample_counts_by_code: Record<string, number> };
    const total = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
    expect(total(sampling.sample_counts_by_code)).toBe(200);
    expect(total(sampling.pool_counts_by_code)).toBe((r.key.pools as Record<string, number>).coded_rows);
    for (const [code, ids] of w.rowsByCode) expect(sampling.pool_counts_by_code[code]).toBe(ids.length);
    // the largest code stays the largest: a stratified draw would flatten this
    const big = Object.entries(sampling.pool_counts_by_code).sort(([, a], [, b]) => b - a)[0][0];
    const bigSample = Object.entries(sampling.sample_counts_by_code).sort(([, a], [, b]) => b - a)[0][0];
    expect(bigSample).toBe(big);
  });
  it('does not depend on the order the rows arrive in, and the same database gives byte-identical files', async () => {
    const a = await buildAudit(w.f.db, opts);
    const w2 = makeFullWorld();
    for (const t of ['rt_alignments', 'rt_details'] as const) (w2.f.tables[t] as unknown[]).reverse();
    const b = await buildAudit(w2.f.db, opts);
    expect(JSON.stringify(b.items)).toBe(JSON.stringify(a.items));
    expect(JSON.stringify(b.itemsAfter)).toBe(JSON.stringify(a.itemsAfter));
    expect(JSON.stringify(b.key)).toBe(JSON.stringify(a.key));
    const again = await buildAudit(w.f.db, opts);
    expect(JSON.stringify(again.items)).toBe(JSON.stringify(a.items));
    expect((a.items as { build_id: string }).build_id).toMatch(/^[0-9a-f]{16}$/);
  });
  it('a pair judged "not the same event" contributes no row to the pool (S7 aligns only same-event pairs)', async () => {
    const w3 = makeFullWorld();
    const pr = w3.pairs[5];
    for (const row of w3.f.tables.rt_alignments as Array<Record<string, any>>) if (row.pair_id === pr.pair_id && row.check_role === 'primary' && row.error === 'same_event_yes') row.error = 'same_event_no';
    const r = await buildAudit(w3.f.db, { ...opts, sizes: { details: 5, changes: 100000 } });
    const pairOf = new Map((w3.f.tables.rt_alignments as Array<Record<string, any>>).map((x) => [String(x.id), x.pair_id as string]));
    expect(ofKind(r, 'audit_change').some((x) => pairOf.get(x.target_id) === pr.pair_id)).toBe(false);
    expect((r.key.pools as Record<string, number>).coded_rows).toBe(w3.codeOfRow.size - 34);
  });
});

describe('EVERY AI-reported CONTRADICTORY goes to the owner', () => {
  const w = makeFullWorld();
  it('the contradiction review holds every valid CONTRADICTORY row of the run, whatever the sample drew', async () => {
    const r = await buildAudit(w.f.db, { ...opts, sizes: { details: 5, changes: 10 } });
    const all = (w.rowsByCode.get('CONTRADICTORY') ?? []).map(String).sort();
    expect(all.length).toBeGreaterThan(5);
    expect(afterOf(r).map((x) => x.target_id).sort()).toEqual(all);
    expect(ofKind(r, 's4_contradiction_review').map((x) => x.target_id).sort()).toEqual(all);
    expect((r.key.pools as Record<string, number>).contradictory).toBe(all.length);
    expect(afterOf(r).every((x) => x.ai.code === 'CONTRADICTORY')).toBe(true);
  });
  it('a row that was also drawn into the blind 200 is flagged, and is in both lists (the sample stays simple random)', async () => {
    const r = await buildAudit(w.f.db, opts);
    const blind = new Set(ofKind(r, 'audit_change').map((x) => x.target_id));
    const flagged = ofKind(r, 's4_contradiction_review').filter((x) => x.also_in_blind_sample);
    expect(flagged.every((x) => blind.has(x.target_id))).toBe(true);
    expect(ofKind(r, 's4_contradiction_review').filter((x) => !x.also_in_blind_sample).every((x) => !blind.has(x.target_id))).toBe(true);
  });
  it('an invalid CONTRADICTORY row, or one of an earlier attempt, is not in the census', async () => {
    const w2 = makeFullWorld();
    const rows = w2.f.tables.rt_alignments as Array<Record<string, any>>;
    const victim = rows.find((x) => x.change_code === 'CONTRADICTORY' && x.check_role === 'primary')!;
    victim.valid = false;
    const r = await buildAudit(w2.f.db, opts);
    expect(afterOf(r).map((x) => x.target_id)).not.toContain(String(victim.id));
    expect(afterOf(r)).toHaveLength((w2.rowsByCode.get('CONTRADICTORY') ?? []).length - 1);
  });
});

describe('blind cards carry nothing that reveals the AI answer, the date, the title or the story part', () => {
  const w = makeFullWorld();
  it('a blind item holds only its number, flags, target and two sides; no AI code, subtype, pair id, person code, title, channel, date, story part, event or segment type', async () => {
    const r = await buildAudit(w.f.db, opts);
    const blind = itemsOf(r).filter((i) => i.kind === 'audit_change');
    expect(blind).toHaveLength(200);
    for (const i of blind) {
      expect(Object.keys(i).sort()).toEqual(['a', 'b', 'kind', 'n', 'ref', 'second_checker', 'target_id']);
      for (const s of [i.a, i.b]) expect(Object.keys(s).every((k) => ['present', 'video_id', 'has_times', 'detail_text', 'ctx', 'listen_t', 't_approx'].includes(k))).toBe(true);
    }
    const json = JSON.stringify(blind);
    expect(json).not.toMatch(/"(ai|story_part|title|channel|event|origin|segment_type|pair_id|person_code|swapped|change_code|code_ab|subtype|upload_date)"/);
    expect(json).not.toMatch(/Title of|Some Channel|2020-0|P000\d|story part \d|CONTRADICTORY|CONSISTENT|OMITTED|NOT_COVERED/);
    const stored = new Set(Object.values(keyItems(r)).filter((x) => x.kind === 'audit_change').map((x) => x.target_id));
    for (const i of blind) expect(stored.has(i.target_id)).toBe(true);        // the answer key is elsewhere and keyed by the same ids
  });
  it('the AI code, the coin and the story part are in key.json only', async () => {
    const r = await buildAudit(w.f.db, opts);
    for (const x of ofKind(r, 'audit_change')) {
      expect(['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED']).toContain(x.ai!.code);
      expect(typeof x.swapped).toBe('boolean');
      expect(['ab', 'a', 'b', '']).toContain(x.shown_sides);
    }
  });
  it('the review and detail items carry no event label or segment type; detail cards show the AI origin (they are not blind)', async () => {
    const r = await buildAudit(w.f.db, opts);
    expect(JSON.stringify(afterOf(r))).not.toMatch(/"(event|segment_type|origin|title|upload_date)"/);
    const details = itemsOf(r).filter((i) => i.kind === 'audit_detail');
    for (const i of details) { expect(['VOLUNTEERED', 'SPECIFIC_Q']).toContain(i.ai.origin); expect(i.detail_text).toMatch(/^detail text \d+$/); expect(i.ctx.located).toBe(true); expect(i.title).toMatch(/^Title of vid/); }
  });
  it('--no-blind-links removes time codes from the blind cards only', async () => {
    const r = await buildAudit(w.f.db, { ...opts, blindLinks: false });
    for (const i of itemsOf(r).filter((x) => x.kind === 'audit_change')) for (const s of [i.a, i.b]) expect(Object.keys(s).some((k) => k === 'listen_t' || k === 'has_times')).toBe(false);
    for (const i of itemsOf(r).filter((x) => x.kind === 'audit_detail')) expect(typeof i.listen_t).toBe('number');
    expect((r.items as { blind_links: boolean }).blind_links).toBe(false);
  });
});

describe('every card has a time code (or says why not)', () => {
  it('with captions: every detail, every present side of every blind and review card has a numeric time; the blind note flag is on', async () => {
    const w = makeFullWorld();
    const r = await buildAudit(w.f.db, opts);
    const sides = (i: Record<string, any>) => [i.a, i.b].filter((s) => s && s.present);
    for (const i of itemsOf(r).filter((x) => x.kind === 'audit_detail')) { expect(i.has_times).toBe(true); expect(typeof i.listen_t).toBe('number'); }
    for (const i of [...itemsOf(r).filter((x) => x.kind === 'audit_change'), ...afterOf(r)]) for (const s of sides(i)) { expect(s.has_times).toBe(true); expect(typeof s.listen_t).toBe('number'); expect(s.listen_t).toBeGreaterThanOrEqual(0); }
    expect((r.items as { blind_links: boolean }).blind_links).toBe(true);
    expect(r.report.join('\n')).toMatch(/audit_detail: 100 items; time codes exact \d+, approximate \d+, none 0/);
  });
  it('a video without caption times says so (has_times false, no time); the build report counts them', async () => {
    const w = makeFullWorld({ noCaptionsFor: [0, 1, 2, 3] });
    const r = await buildAudit(w.f.db, opts);
    const bad = itemsOf(r).filter((i) => i.kind === 'audit_detail' && ['vid0t0', 'vid0t1', 'vid0t2', 'vid1t0'].includes(i.video_id));
    expect(bad.length).toBeGreaterThan(0);
    for (const i of bad) { expect(i.has_times).toBe(false); expect(i.listen_t).toBeNull(); }
    expect(r.report.join('\n')).toMatch(/videos without caption times: [1-9]/);
  });
  it('when the exact words are not in the captions the time is approximate ("at about") and still present', async () => {
    const w = makeFullWorld({ garbleEvery: 2 });
    const r = await buildAudit(w.f.db, opts);
    const all = [...itemsOf(r).filter((i) => i.kind === 'audit_detail')];
    expect(all.some((i) => i.t_approx === true)).toBe(true);
    for (const i of all) expect(typeof i.listen_t === 'number' || i.has_times === false).toBe(true);
    expect(r.report.join('\n')).toMatch(/approximate [1-9]/);
  });
});

describe('second checker, order, transcripts, and the sample being fixed once published', () => {
  const w = makeFullWorld();
  it('a seeded 20% (rounded up) of each kind is flagged for the second checker; the order is a seeded permutation numbered 1..n', async () => {
    const r = await buildAudit(w.f.db, opts);
    const sec = r.items.sections as Record<string, { n: number; n_second: number }>;
    expect(sec.audit_detail).toEqual({ n: 100, n_second: 20 });
    expect(sec.audit_change).toEqual({ n: 200, n_second: 40 });
    expect(sec.s4_contradiction_review.n_second).toBe(secondCheckerCount(sec.s4_contradiction_review.n));
    for (const kind of ['audit_detail', 'audit_change']) {
      const ns = itemsOf(r).filter((i) => i.kind === kind).map((i) => i.n).sort((a: number, b: number) => a - b);
      expect(ns).toEqual(Array.from({ length: ns.length }, (_, k) => k + 1));
    }
    expect(SEEDS.second).toBe('rt-audit8b-second-v1');
    expect(SEEDS.order).toBe('rt-audit8b-order-v1');
  });
  it('transcripts.json holds only the videos behind the cards, with time marks', async () => {
    const r = await buildAudit(w.f.db, { ...opts, sizes: { details: 3, changes: 3 } });
    const t = r.transcripts as { videos: Record<string, string>; marks: Record<string, unknown[]> };
    const seen = new Set<string>();
    for (const i of [...itemsOf(r), ...afterOf(r)]) { if (i.video_id) seen.add(i.video_id); for (const k of ['a', 'b']) if (i[k]?.video_id) seen.add(i[k].video_id); }
    expect(Object.keys(t.videos).sort()).toEqual([...seen].sort());
    expect(Object.keys(t.videos).length).toBeLessThan(w.videos.length + 1);
    expect(Object.keys(t.marks)).toEqual(Object.keys(t.videos));
    expect((await buildAudit(w.f.db, { ...opts, withTranscripts: false })).transcripts).toBeNull();
  });
  it('compares a new build with the files of an earlier one: identical on the same data, different on another seed of data', async () => {
    const a = await buildAudit(w.f.db, opts);
    const b = await buildAudit(w.f.db, opts);
    expect(compareSample(sampleOf(a.items, a.itemsAfter), sampleOf(b.items, b.itemsAfter)).same).toBe(true);
    const c = await buildAudit(w.f.db, { ...opts, sizes: { details: 100, changes: 150 } });
    expect(compareSample(sampleOf(a.items, a.itemsAfter), sampleOf(c.items, c.itemsAfter)).same).toBe(false);
  });
});

describe('the runs it will accept', () => {
  it('refuses a run that is not full scope (unless told it is a rehearsal), not completed, of the wrong stage, or from another S3 run', async () => {
    const pilot = makeFullWorld();
    for (const x of pilot.f.tables.rt_runs as Array<Record<string, unknown>>) if (x.id === IDS.s4) x.scope = 'pilot';
    await expect(buildAudit(pilot.f.db, opts)).rejects.toThrow(/scope pilot, not "full"/);
    await expect(buildAudit(pilot.f.db, { ...opts, allowNonFullScope: true })).resolves.toBeTruthy();
    const w = makeFullWorld();
    await expect(buildAudit(w.f.db, { s3RunId: IDS.s2, s4RunId: IDS.s4 })).rejects.toThrow(/is stage S2, not S3/);
    await expect(buildAudit(w.f.db, { s3RunId: IDS.s3, s4RunId: 'rt-nope' })).rejects.toThrow(/not recorded/);
    const running = makeFullWorld();
    for (const x of running.f.tables.rt_runs as Array<Record<string, unknown>>) if (x.id === IDS.s4) x.status = 'running';
    await expect(buildAudit(running.f.db, opts)).rejects.toThrow(/not "completed"/);
    const other = makeFullWorld();
    for (const x of other.f.tables.rt_runs as Array<Record<string, any>>) if (x.id === IDS.s4) x.params.plan.s3_run_id = 'rt-s3-other';
    await expect(buildAudit(other.f.db, opts)).rejects.toThrow(/read S3 run rt-s3-other/);
    const recall = makeFullWorld();
    await expect(buildAudit(recall.f.db, { s3RunId: IDS.s3, s4RunId: IDS.recall })).rejects.toThrow(/recall check/);
    const reuse = makeFullWorld();
    for (const x of reuse.f.tables.rt_runs as Array<Record<string, any>>) if (x.id === IDS.s3) x.params.plan.reuse = { run_id: 'x' };
    await expect(buildAudit(reuse.f.db, opts)).rejects.toThrow(/reuses rows/);
  });
});

describe('the command', () => {
  it('needs both run ids (there are no defaults)', async () => {
    await expect(main([], { log: () => {} })).rejects.toThrow(/--s3-run and --s4-run/);
    await expect(main(['--s3-run', 'x'], { log: () => {} })).rejects.toThrow(/--s3-run and --s4-run/);
  });
  it('--dry-run writes no file; a real run writes items, items-after, key and transcripts, and a second run on other data refuses to overwrite', async () => {
    const w = makeFullWorld();
    const dir = mkdtempSync(path.join(os.tmpdir(), 's8b-'));
    const logs: string[] = [];
    const base = ['--s3-run', RUNS.s3, '--s4-run', RUNS.s4, '--out-dir', dir];
    await main([...base, '--dry-run'], { db: w.f.db, log: (l) => logs.push(l) });
    expect(readdirSync(dir)).toEqual([]);
    expect(logs.join('\n')).toMatch(/dry run: no file written/);
    await main(base, { db: w.f.db, log: (l) => logs.push(l) });
    expect(readdirSync(dir).sort()).toEqual(['items-after.json', 'items.json', 'key.json', 'transcripts.json']);
    const items = JSON.parse(readFileSync(path.join(dir, 'items.json'), 'utf8'));
    expect(items.format).toBe('rt-audit-8b-v1');
    expect(items.collection).toBe('marks8b');
    expect(JSON.stringify(items)).not.toMatch(/"change_code"|service_role|sk-ant/);
    const before = readFileSync(path.join(dir, 'items.json'), 'utf8');
    await main(base, { db: w.f.db, log: (l) => logs.push(l) });
    expect(readFileSync(path.join(dir, 'items.json'), 'utf8')).toBe(before);
    expect(logs.join('\n')).toMatch(/sample: IDENTICAL/);
    writeFileSync(path.join(dir, 'items.json'), JSON.stringify({ ...items, items: items.items.slice(1) }));
    await expect(main(base, { db: w.f.db, log: () => {} })).rejects.toThrow(/sampled items differ/);
    expect(writeCount(w.f)).toBe(0);
  });
});
