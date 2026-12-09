import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, readdirSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { addCarry, buildPilotMarking, main } from '../s6/build-pilot-marking';
import { ALIGN_ORDER_SEED } from '../lib/config';
import { assignmentSwapped } from '../s4/logic';
import { SEEDS, SHOWN_AI_ANSWER, TARGET_TABLE } from '../s6/pilot-config';
import { writeCount } from './fakes';
import { IDS, makeWorld } from './s6-world';

const opts = { s2RunId: IDS.s2, s3RunId: IDS.s3, s4RunId: IDS.s4, recallRunId: IDS.recall };
const CODES = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED'];

type KeyItem = { kind: string; target_id: string; target_table: string | null; sample_id: string; shown_ai_answer: boolean; second_checker: boolean; n: number; swapped?: boolean; ai?: Record<string, any>; person_code?: string };
const keyItems = (r: { key: Record<string, unknown> }) => r.key.items as Record<string, KeyItem>;
const itemsOf = (r: { items: Record<string, unknown> }) => r.items.items as Array<Record<string, any>>;
const afterOf = (r: { itemsAfter: Record<string, unknown> }) => r.itemsAfter.items as Array<Record<string, any>>;

describe('build-pilot-marking: sample sizes, pools and what is read', () => {
  const w = makeWorld();
  it('builds the full-size sample (60 / 100 / 150) and reads nothing but selects', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const k = keyItems(r);
    const count = (kind: string) => Object.values(k).filter((x) => x.kind === kind).length;
    expect(count('s2_span')).toBe(60);
    expect(count('s3_detail')).toBe(100);
    expect(count('s4_change_blind')).toBe(150);
    expect(writeCount(w.f)).toBe(0);
    expect((r.key.pools as Record<string, number>).s2_spans).toBe(w.videos.length * 6);
    expect(r.report.join('\n')).toMatch(/S4 allocation/);
  });
  it('the S2 pool is every span of every telling; the target is the rt_segments id', async () => {
    const r = await buildPilotMarking(w.f.db, { ...opts, sizes: { s2: 200, s3: 5, s4: 20 }, minPerCode: 2 });
    const s2 = Object.values(keyItems(r)).filter((x) => x.kind === 's2_span');
    expect(s2).toHaveLength(w.videos.length * 6);            // asking for more than there is gives all of them
    const segIds = new Set((w.f.tables.rt_segments as Array<{ id: number }>).map((x) => x.id));
    expect(s2.every((x) => segIds.has(Number(x.target_id)) && x.target_table === 'rt_segments')).toBe(true);
    const spans = itemsOf(r).filter((i) => i.kind === 's2_span');
    expect(spans.every((i) => ['EXPERIENCER', 'INTERVIEWER'].includes(i.ai.speaker))).toBe(true);
    expect(spans.some((i) => i.ai.segment_type === 'AFTER')).toBe(true);        // every type is in the pool, not only the compared ones
  });
  it('the S3 pool is valid detail rows only: no telling-code rows (SET_PIECE, MEANING), no invalid rows', async () => {
    const r = await buildPilotMarking(w.f.db, { ...opts, sizes: { s2: 5, s3: 100000, s4: 20 }, minPerCode: 2 });
    const picked = Object.values(keyItems(r)).filter((x) => x.kind === 's3_detail').map((x) => Number(x.target_id));
    const rows = new Map((w.f.tables.rt_details as Array<Record<string, any>>).map((d) => [d.id as number, d]));
    expect(picked.length).toBeGreaterThan(100);
    for (const id of picked) { const d = rows.get(id)!; expect(d.row_kind).toBe('detail'); expect(d.valid).toBe(true); expect(d.telling_code).toBeNull(); }
    const eligible = [...rows.values()].filter((d) => d.row_kind === 'detail' && d.valid).length;
    expect(picked).toHaveLength(eligible);
    expect(r.report.join('\n')).toMatch(/S3: pool \d+ valid detail rows \(origins: .*SPECIFIC_Q.*VOLUNTEERED/);
  });
  it('S3 items carry the AI origin and segment type, the detail text and the quote with its context; blind S4 items do not carry any code', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const s3 = itemsOf(r).filter((i) => i.kind === 's3_detail');
    for (const i of s3) {
      expect(i.ai.origin).toBeTruthy();
      expect(i.detail_text).toMatch(/^detail text \d+$/);
      expect(i.ctx.located).toBe(true);
      expect(i.ctx.quote.split(' ').length).toBeGreaterThanOrEqual(8);
      expect(i.listen_t === null || Number.isInteger(i.listen_t)).toBe(true);
    }
    expect(s3.filter((i) => i.listen_t !== null).length).toBeGreaterThan(90);          // captions exist for every video of the world
  });
});

describe('build-pilot-marking: S4 stratification', () => {
  const w = makeWorld();
  it('covers every code, takes min(count, 10) first, shares the rest in proportion, and records the allocation in key.json', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const s4 = Object.values(keyItems(r)).filter((x) => x.kind === 's4_change_blind');
    const byCode = new Map<string, number>();
    for (const x of s4) byCode.set(x.ai!.code, (byCode.get(x.ai!.code) ?? 0) + 1);
    const pool = Object.fromEntries(CODES.map((c) => [c, (w.rowsByCode.get(c) ?? []).length]));
    const alloc = (r.key.s4_sampling as { allocation: { take: Record<string, number>; counts: Record<string, number>; floor: Record<string, number> } }).allocation;
    expect(alloc.counts).toEqual(pool);
    for (const c of CODES) {
      expect(byCode.get(c) ?? 0).toBe(alloc.take[c]);
      expect(alloc.take[c]).toBeGreaterThanOrEqual(Math.min(pool[c], 10));
      expect(alloc.floor[c]).toBe(Math.min(pool[c], 10));
      expect(alloc.take[c]).toBeLessThanOrEqual(pool[c]);
    }
    expect(s4).toHaveLength(150);
    // every sampled row is a real primary row with the code the key says
    for (const x of s4) expect(w.codeOfRow.get(Number(x.target_id))).toBe(x.ai!.code);
    expect((r.key.s4_sampling as { rule: string }).rule).toMatch(/min\(count, k\)/);
  });
  it('every CONTRADICTORY row of the run is in the review, and the review is the whole of it', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const contra = new Set(w.rowsByCode.get('CONTRADICTORY'));
    const rv = Object.values(keyItems(r)).filter((x) => x.kind === 's4_contradiction_review');
    expect(rv).toHaveLength(contra.size);
    expect(rv.every((x) => contra.has(Number(x.target_id)))).toBe(true);
    expect(afterOf(r).filter((i) => i.kind === 's4_contradiction_review')).toHaveLength(contra.size);
  });
  it('uses only the final attempt of a pair and only valid rows', async () => {
    const w2 = makeWorld({ people: 2, tellings: 2, rowsPerPair: 12 });
    const rows = w2.f.tables.rt_alignments as Array<Record<string, any>>;
    const first = rows.find((x) => x.check_role === 'primary' && x.valid)!;
    // an earlier attempt-0-like state: mark one pair's rows attempt 1 and add a later attempt 2 that is a judgement only
    rows.push({ ...rows.find((x) => x.pair_id === first.pair_id && x.error === 'same_event_yes' && x.run_id === IDS.s4)!, id: 99999, attempt: 2, error: 'same_event_no' });
    const r = await buildPilotMarking(w2.f.db, { ...opts, sizes: { s2: 5, s3: 5, s4: 1000 } });
    const picked = Object.values(keyItems(r)).filter((x) => x.kind === 's4_change_blind').map((x) => Number(x.target_id));
    expect(picked.every((id) => (rows.find((x) => x.id === id) as Record<string, any>).pair_id !== first.pair_id)).toBe(true);
    expect(picked.every((id) => (rows.find((x) => x.id === id) as Record<string, any>).valid === true)).toBe(true);
  });
});

describe('build-pilot-marking: blinding', () => {
  const w = makeWorld();
  it('the blind items hold no AI answer anywhere: no code, no subtype, no pair id, no person code, no coin, no stored detail rows', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const blind = itemsOf(r).filter((i) => i.kind === 's4_change_blind');
    expect(blind).toHaveLength(150);
    const FORBIDDEN_KEYS = /^(ai|code|change_code|similar_subtype|subtype|swapped|pair_id|person_code|order_seed|primary|recall|type|verdict|title|channel|date|segment_type|part)$/;
    const keysIn = (o: unknown, acc: string[] = []): string[] => {
      if (Array.isArray(o)) o.forEach((x) => keysIn(x, acc));
      else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { acc.push(k); keysIn(v, acc); }
      return acc;
    };
    for (const i of blind) {
      expect(keysIn(i).filter((k) => FORBIDDEN_KEYS.test(k))).toEqual([]);
      const json = JSON.stringify(i);
      for (const c of [...CODES, 'ONLY_A', 'ONLY_B', 'MORE_SPECIFIC', 'LESS_SPECIFIC', 'OTHER_SHIFT']) expect(json).not.toContain(c);
      expect(json).not.toMatch(/P\d{4}/);
      expect(Object.keys(i).sort()).toEqual(['a', 'b', 'kind', 'n', 'ref', 'second_checker', 'target_id']);
      // NDE vs BACKSTORY is the confirmatory contrast and is hidden from the S4 model (PROTOCOL 13, 2026-12-07, decision 2): no story part, segment type or event id on a blind item
      expect(json).not.toMatch(/story_part|story part|segment_type|NDE|BACKSTORY|"event"/i);
    }
    // the whole items.json outside the codebook: nothing of the review or recall sections is in it
    const text = JSON.stringify(r.items.items);          // the codebook (definitions) is the only other place a code is named
    expect(text).not.toMatch(/CONSISTENT|CONTRADICTORY|OMITTED|NOT_COVERED|ONLY_A|ONLY_B/);
    expect((r.items.items as Array<{ kind: string }>).some((i) => i.kind === 'recall_ruling' || i.kind === 's4_contradiction_review')).toBe(false);
  });
  it('keeps story_part and one_sided in key.json, and story_part on the (not blind) review items', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const keyBlind = Object.values(r.key.items as Record<string, Record<string, unknown>>).filter((i) => i.kind === 's4_change_blind');
    expect(keyBlind.every((i) => 'story_part' in i && typeof i.one_sided === 'boolean')).toBe(true);
    expect(keyBlind.some((i) => i.one_sided === true) && keyBlind.some((i) => i.one_sided === false)).toBe(true);
    const review = afterOf(r).filter((i) => i.kind === 's4_contradiction_review');
    expect(review.length).toBeGreaterThan(0);
    expect(review.every((i) => 'story_part' in i)).toBe(true);
  });
  it('shows the model its A and B: the stored earlier / later telling swapped by the pair\'s coin, with the detail of that telling on that side', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const rows = new Map((w.f.tables.rt_alignments as Array<Record<string, any>>).map((x) => [x.id as number, x]));
    const details = new Map((w.f.tables.rt_details as Array<Record<string, any>>).map((x) => [x.id as number, x]));
    let swappedSeen = 0, straightSeen = 0;
    for (const i of itemsOf(r).filter((x) => x.kind === 's4_change_blind')) {
      const row = rows.get(Number(i.target_id))!;
      const sw = assignmentSwapped(ALIGN_ORDER_SEED, row.pair_id);
      const k = keyItems(r)[i.ref];
      expect(k.swapped).toBe(sw);
      sw ? swappedSeen++ : straightSeen++;
      const [va, da, vb, db] = sw ? [row.video_id_b, row.detail_id_b, row.video_id_a, row.detail_id_a] : [row.video_id_a, row.detail_id_a, row.video_id_b, row.detail_id_b];
      expect(i.a.video_id).toBe(va); expect(i.b.video_id).toBe(vb);
      expect(i.a.present).toBe(da !== null); expect(i.b.present).toBe(db !== null);
      if (da !== null) expect(i.a.detail_text).toBe(details.get(da)!.detail_text);
      if (db !== null) expect(i.b.detail_text).toBe(details.get(db)!.detail_text);
      // the key keeps the AI code in both labellings
      const code = k.ai!.code as string;
      if (code === 'OMITTED') expect(k.ai!.code_ab).toBe(sw ? 'ONLY_B' : 'ONLY_A');
      if (code === 'NEW') expect(k.ai!.code_ab).toBe(sw ? 'ONLY_A' : 'ONLY_B');
    }
    expect(swappedSeen).toBeGreaterThan(10);
    expect(straightSeen).toBeGreaterThan(10);
  });
  it('the key records, per kind, the table, target, sample id and whether an AI answer was shown (false only for the blind kind)', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const seen = new Set<string>();
    for (const x of Object.values(keyItems(r))) {
      seen.add(x.kind);
      expect(x.shown_ai_answer).toBe(SHOWN_AI_ANSWER[x.kind as keyof typeof SHOWN_AI_ANSWER]);
      if (x.kind !== 'recall_ruling' || x.target_table) expect(x.target_table).toBe(TARGET_TABLE[x.kind as keyof typeof TARGET_TABLE]);
    }
    expect([...seen].sort()).toEqual(['recall_ruling', 's2_span', 's3_detail', 's4_change_blind', 's4_contradiction_review']);
    expect(Object.values(keyItems(r)).filter((x) => x.kind === 's4_change_blind').every((x) => x.shown_ai_answer === false)).toBe(true);
    expect(Object.values(keyItems(r)).find((x) => x.kind === 's2_span')!.sample_id).toBe(SEEDS.s2);
    expect(Object.values(keyItems(r)).find((x) => x.kind === 's4_change_blind')!.sample_id).toBe(SEEDS.s4);
  });
});

describe('build-pilot-marking: time codes on every item', () => {
  const w = makeWorld({ people: 2, tellings: 2, rowsPerPair: 14 });
  const small = { ...opts, sizes: { s2: 5, s3: 5, s4: 20 }, minPerCode: 2 };
  const blind = (r: { items: Record<string, unknown> }) => itemsOf(r).filter((i) => i.kind === 's4_change_blind');
  it('every card side that has text carries a time code by default, the blind ones too (the owner asked); --no-blind-links turns them off for the blind section only', async () => {
    const dflt = await buildPilotMarking(w.f.db, small);
    expect(dflt.items.blind_links).toBe(true);
    for (const i of blind(dflt)) for (const s of [i.a, i.b].filter((x) => x.present)) { expect(s.has_times).toBe(true); expect(Number.isInteger(s.listen_t)).toBe(true); }
    for (const i of itemsOf(dflt).filter((x) => x.kind === 's2_span' || x.kind === 's3_detail')) { expect(i.has_times).toBe(true); expect(Number.isInteger(i.listen_t)).toBe(true); }
    for (const i of afterOf(dflt).filter((x) => x.kind === 's4_contradiction_review')) for (const s of [i.a, i.b]) expect(Number.isInteger(s.listen_t)).toBe(true);
    const off = await buildPilotMarking(w.f.db, { ...small, blindLinks: false });
    expect(off.items.blind_links).toBe(false);
    for (const i of blind(off)) for (const s of [i.a, i.b]) { expect('listen_t' in s).toBe(false); expect('has_times' in s).toBe(false); }
    expect(afterOf(off).filter((i) => i.kind === 's4_contradiction_review').every((i) => 'listen_t' in i.a)).toBe(true);   // the review is not blind
    expect(itemsOf(off).filter((x) => x.kind === 's2_span').every((i) => Number.isInteger(i.listen_t))).toBe(true);
  });
  it('a segment has a start and an end time, the end not before the start', async () => {
    const r = await buildPilotMarking(w.f.db, small);
    const spans = itemsOf(r).filter((i) => i.kind === 's2_span');
    expect(spans.length).toBeGreaterThan(0);
    for (const i of spans) { expect(Number.isInteger(i.listen_end)).toBe(true); expect(i.listen_end).toBeGreaterThanOrEqual(i.listen_t); }
    // in the world a caption line holds 8 words and lasts 5 seconds, so a segment of 400 words lasts about 250 seconds
    expect(spans.some((i) => i.listen_end - i.listen_t > 100)).toBe(true);
  });
  it('a video without caption times is flagged on every side and item that shows its text, and the report counts them per section', async () => {
    const w2 = makeWorld({ people: 2, tellings: 2, rowsPerPair: 14, noCaptionsFor: [0, 1] });
    const r = await buildPilotMarking(w2.f.db, small);
    const none = new Set(w2.videos.slice(0, 2));
    const flagged = (x: Record<string, any>) => x.has_times === false;
    for (const i of itemsOf(r).filter((x) => x.kind === 's2_span' || x.kind === 's3_detail')) { expect(flagged(i)).toBe(none.has(i.video_id)); if (flagged(i)) expect(i.listen_t).toBeNull(); }
    for (const i of blind(r)) for (const s of [i.a, i.b].filter((x) => x.present)) { expect(flagged(s)).toBe(none.has(s.video_id)); if (flagged(s)) expect(s.listen_t).toBeNull(); }
    const text = r.report.join('\n');
    expect(text).toMatch(/time codes: videos without caption times: 2 /);
    for (const kind of ['s2_span', 's3_detail', 's4_change_blind', 's4_contradiction_review', 'recall_ruling']) expect(text).toContain(`  ${kind}: `);
    const nums = (kind: string) => { const m = new RegExp(`  ${kind}: (\\d+) items; time codes exact (\\d+), approximate (\\d+), none (\\d+)`).exec(text)!; return { items: +m[1], exact: +m[2], approx: +m[3], none: +m[4] }; };
    const s2 = nums('s2_span');
    expect(s2.none).toBe(itemsOf(r).filter((i) => i.kind === 's2_span' && none.has(i.video_id)).length);
    expect(s2.exact + s2.approx + s2.none).toBe(s2.items);
    const b = nums('s4_change_blind');
    expect(b.none).toBe(blind(r).filter((i) => [i.a, i.b].some((s) => s.present && none.has(s.video_id))).length);
    expect(b.none).toBeGreaterThan(0);
    expect(b.exact + b.approx + b.none).toBe(b.items);
  });
  it('a video that HAS caption times always gets a time code: exact, else approximate (the nearest matched caption line before the passage, flagged); only a video without captions has none', async () => {
    const plain = await buildPilotMarking(makeWorld({ people: 2, tellings: 2, rowsPerPair: 14 }).f.db, small);
    const garbled = await buildPilotMarking(makeWorld({ people: 2, tellings: 2, rowsPerPair: 14, garbleEvery: 3 }).f.db, small);
    const exactBy = new Map(itemsOf(plain).filter((i) => i.kind !== 's4_change_blind').map((i) => [i.ref, i]));
    let approx = 0;
    for (const i of itemsOf(garbled).filter((x) => x.kind === 's2_span' || x.kind === 's3_detail')) {
      expect(Number.isInteger(i.listen_t), i.ref).toBe(true);                         // never "none" when the video has captions
      const e = exactBy.get(i.ref)!;                                                  // the same item (same sample) with every caption line intact
      expect(e.t_approx).toBeUndefined();
      if (i.t_approx) {
        approx++;
        expect(i.listen_t).toBeLessThanOrEqual(e.listen_t);                          // the link lands before the passage, never after it
        expect(e.listen_t - i.listen_t).toBeLessThanOrEqual(45);                      // by at most one anchor gap (30 s) and a skipped line or two
      } else expect(i.listen_t).toBe(e.listen_t);
      if (i.kind === 's2_span') { expect(i.listen_end).toBeGreaterThanOrEqual(i.listen_t); if (i.listen_end !== e.listen_end) expect(i.end_approx).toBe(true); else expect(i.end_approx).toBeUndefined(); expect(i.listen_end).toBeGreaterThanOrEqual(e.listen_end); }
    }
    expect(approx).toBeGreaterThan(0);
    for (const i of itemsOf(garbled).filter((x) => x.kind === 's4_change_blind')) for (const s of [i.a, i.b].filter((x) => x.present)) expect(Number.isInteger(s.listen_t)).toBe(true);
    const text = garbled.report.join('\n');
    expect(text).toMatch(/s2_span: 5 items; time codes exact \d+, approximate [1-9]\d*, none 0/);
    // a world with no captions at all: every item has none, and says so
    const w3 = makeWorld({ people: 2, tellings: 2, rowsPerPair: 14, noCaptionsFor: [0, 1, 2, 3] });
    const r3 = await buildPilotMarking(w3.f.db, small);
    expect(r3.report.join('\n')).toMatch(/s2_span: 5 items; time codes exact 0, approximate 0, none 5 \(5 in a video without caption times\)/);
    for (const i of itemsOf(r3).filter((x) => x.kind === 's2_span')) { expect(i.listen_t).toBeNull(); expect(i.t_approx).toBeUndefined(); }
  });
  it('the transcript view has paragraph marks about every 30 seconds with a time code each, and none without captions', async () => {
    const r = await buildPilotMarking(w.f.db, small);
    const tr = r.transcripts as { videos: Record<string, string>; marks: Record<string, Array<[number, number | null]>> };
    for (const [v, text] of Object.entries(tr.videos)) {
      const marks = tr.marks[v];
      expect(marks.length).toBeGreaterThan(5);
      expect(marks[0][0]).toBe(0);
      for (let k = 1; k < marks.length; k++) { expect(marks[k][0]).toBeGreaterThan(marks[k - 1][0]); expect(marks[k][0]).toBeLessThan(text.length); expect(text[marks[k][0] - 1]).toBe(' '); }
      const secs = marks.map((m) => m[1]);
      expect(secs.every((x) => x !== null)).toBe(true);
      for (let k = 1; k < secs.length; k++) expect((secs[k] as number) - (secs[k - 1] as number)).toBeGreaterThanOrEqual(30);
    }
    const w2 = makeWorld({ people: 2, tellings: 2, rowsPerPair: 14, noCaptionsFor: [0, 1, 2, 3] });
    const r2 = await buildPilotMarking(w2.f.db, small);
    const tr2 = r2.transcripts as { marks: Record<string, Array<[number, number | null]>> };
    for (const m of Object.values(tr2.marks)) { expect(m.length).toBeGreaterThan(0); expect(m.every((x) => x[1] === null)).toBe(true); }
  });
  it('the transcripts cover the videos of every card (sections 1 and 2 as well)', async () => {
    const r = await buildPilotMarking(w.f.db, small);
    const tr = r.transcripts as { videos: Record<string, string> };
    for (const i of itemsOf(r).filter((x) => x.kind === 's2_span' || x.kind === 's3_detail')) expect(typeof tr.videos[i.video_id]).toBe('string');
  });
});

describe('build-pilot-marking: the sample is the same as before the page was rewritten', () => {
  const sig = (xs: string[]) => createHash('sha256').update(xs.join('\n')).digest('hex').slice(0, 16);
  const nums = (r: { items: Record<string, unknown>; itemsAfter: Record<string, unknown> }) => [...itemsOf(r), ...afterOf(r)].map((i) => `${i.ref}#${i.n}#${i.second_checker}`).sort();
  // hashes of the sorted refs and of ref#number#second_checker, taken from the code before the rewrite (same seeds, same synthetic world)
  it('draws exactly the same refs, numbers and second-checker flags (default size)', async () => {
    const r = await buildPilotMarking(makeWorld().f.db, opts);
    expect(Object.keys(keyItems(r)).length).toBe(324);
    expect(sig(Object.keys(keyItems(r)).sort())).toBe('ed7ce8ec8a314a36');
    expect(sig(nums(r))).toBe('bb2bba3156ed9fde');
  });
  it('draws exactly the same refs, numbers and second-checker flags (small world and sample)', async () => {
    const r = await buildPilotMarking(makeWorld({ people: 2, tellings: 2, rowsPerPair: 14 }).f.db, { ...opts, sizes: { s2: 5, s3: 5, s4: 20 }, minPerCode: 2 });
    expect(Object.keys(keyItems(r)).length).toBe(34);
    expect(sig(Object.keys(keyItems(r)).sort())).toBe('3a16d114e20f1792');
    expect(sig(nums(r))).toBe('81f120877d8da377');
  });
  it('compareSample says identical / different, and main refuses to overwrite files of a different sample unless told to', async () => {
    const w = makeWorld({ people: 2, tellings: 2, rowsPerPair: 14 });
    const a = ['--s2-run', IDS.s2, '--s3-run', IDS.s3, '--s4-run', IDS.s4, '--recall-run', IDS.recall];
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rt-mark-'));
    const logs: string[] = [];
    await main(['--out-dir', dir, ...a], { db: w.f.db, log: (l) => logs.push(l) });
    expect(logs.join('\n')).toMatch(/no earlier items\.json/);
    const before = readFileSync(path.join(dir, 'items.json'), 'utf8');
    logs.length = 0;
    await main(['--out-dir', dir, ...a], { db: w.f.db, log: (l) => logs.push(l) });                 // same database: identical sample
    expect(logs.join('\n')).toMatch(/sample: IDENTICAL/);
    expect(readFileSync(path.join(dir, 'items.json'), 'utf8')).toBe(before);
    // a different sample (another size) is refused, and the files are untouched
    await expect(main(['--out-dir', dir, ...a, '--dry-run'], { db: makeWorld({ people: 3, tellings: 2, rowsPerPair: 14 }).f.db, log: (l) => logs.push(l) })).resolves.toBeUndefined();
    expect(logs.join('\n')).toMatch(/sample: DIFFERENT/);
    await expect(main(['--out-dir', dir, ...a], { db: makeWorld({ people: 3, tellings: 2, rowsPerPair: 14 }).f.db, log: () => {} })).rejects.toThrow(/sampled items differ/);
    expect(readFileSync(path.join(dir, 'items.json'), 'utf8')).toBe(before);
    await main(['--out-dir', dir, ...a, '--allow-new-sample'], { db: makeWorld({ people: 3, tellings: 2, rowsPerPair: 14 }).f.db, log: () => {} });
    expect(readFileSync(path.join(dir, 'items.json'), 'utf8')).not.toBe(before);
  });
});

describe('build-pilot-marking: second checker, recall rulings, determinism', () => {
  const w = makeWorld();
  it('flags 20% (rounded up) of each kind, in items.json and items-after.json', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const all = [...itemsOf(r), ...afterOf(r)];
    const per = (kind: string) => all.filter((i) => i.kind === kind);
    expect(per('s2_span').filter((i) => i.second_checker)).toHaveLength(12);
    expect(per('s3_detail').filter((i) => i.second_checker)).toHaveLength(20);
    expect(per('s4_change_blind').filter((i) => i.second_checker)).toHaveLength(30);
    for (const kind of ['s4_contradiction_review', 'recall_ruling']) expect(per(kind).filter((i) => i.second_checker)).toHaveLength(Math.ceil(per(kind).length * 0.2));
    const sections = r.items.sections as Record<string, { n: number; n_second: number }>;
    expect(sections.s4_change_blind).toEqual({ n: 150, n_second: 30 });
    expect(sections.recall_ruling.n).toBe(per('recall_ruling').length);
  });
  it('the recall rulings are the disagreements: same-event differences, recall-only and primary-only contradictions', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const rc = afterOf(r).filter((i) => i.kind === 'recall_ruling');
    const types = rc.map((i) => i.type);
    expect(types.filter((t) => t === 'same_event')).toHaveLength(1);
    expect(types.filter((t) => t === 'recall_only')).toHaveLength(1);
    expect(types.filter((t) => t === 'primary_only').length).toBeGreaterThanOrEqual(1);
    const ro = rc.find((i) => i.type === 'recall_only')!;
    expect(ro.recall).toMatchObject({ kind: 'paired', code: 'CONTRADICTORY' });
    expect(ro.primary).toMatchObject({ kind: 'paired', code: 'SIMILAR' });
    const po = rc.find((i) => i.type === 'primary_only' && i.recall.kind === 'paired')!;
    expect(po.primary).toMatchObject({ kind: 'paired', code: 'CONTRADICTORY' });
    expect(po.recall).toMatchObject({ kind: 'paired', code: 'CONSISTENT' });
    const se = rc.find((i) => i.type === 'same_event')!;
    expect(se.primary.verdict).toBe('yes');
    expect(se.recall.verdict).toBe('no');
    const k = keyItems(r);
    expect(k[se.ref].target_table).toBeNull();
    expect(k[se.ref].target_id).toMatch(/^same_event:P\d{4}:/);
    expect(k[ro.ref].target_table).toBe('rt_alignments');
  });
  it('is deterministic: the same database gives byte-identical files, independent of the order rows are stored in', async () => {
    const a = await buildPilotMarking(w.f.db, opts);
    const b = await buildPilotMarking(w.f.db, opts);
    expect(JSON.stringify(b.items)).toBe(JSON.stringify(a.items));
    expect(JSON.stringify(b.key)).toBe(JSON.stringify(a.key));
    expect(JSON.stringify(b.itemsAfter)).toBe(JSON.stringify(a.itemsAfter));
    const w2 = makeWorld();
    for (const t of ['rt_alignments', 'rt_details', 'rt_segments']) w2.f.tables[t].reverse();
    const c = await buildPilotMarking(w2.f.db, opts);
    expect(JSON.stringify(c.items)).toBe(JSON.stringify(a.items));
    expect(JSON.stringify(c.key)).toBe(JSON.stringify(a.key));
    expect(a.items.build_id).toBe(c.items.build_id);
  });
  it('a long span shows its start and end with the gap, the sample keeps numbering 1..n per kind', async () => {
    const r = await buildPilotMarking(w.f.db, opts);
    const spans = itemsOf(r).filter((i) => i.kind === 's2_span');
    expect(spans.map((i) => i.n).sort((x, y) => x - y)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    const long = spans.find((i) => i.span.gap_words > 0)!;
    expect(long.span.words).toBe(long.span.head.split(' ').length + long.span.gap_words + long.span.tail.split(' ').length);
  });
  it('refuses a run that does not fit: wrong span rule, wrong upstream, a recall run that checks another primary', async () => {
    const w2 = makeWorld({ people: 2, tellings: 2, rowsPerPair: 8 });
    const runs = w2.f.tables.rt_runs as Array<Record<string, any>>;
    runs.find((x) => x.id === IDS.s3)!.params.span_rule = 'valid-quotes-v1';
    await expect(buildPilotMarking(w2.f.db, opts)).rejects.toThrow(/span rule/);
    const w3 = makeWorld({ people: 2, tellings: 2, rowsPerPair: 8 });
    (w3.f.tables.rt_runs as Array<Record<string, any>>).find((x) => x.id === IDS.recall)!.params.recall_check.primary_run_id = 'other';
    await expect(buildPilotMarking(w3.f.db, opts)).rejects.toThrow(/checks other/);
    const w4 = makeWorld({ people: 2, tellings: 2, rowsPerPair: 8 });
    (w4.f.tables.rt_runs as Array<Record<string, any>>).find((x) => x.id === IDS.s4)!.status = 'running';
    await expect(buildPilotMarking(w4.f.db, opts)).rejects.toThrow(/not "completed"/);
  });
  it('a video with no captions gets no listen time; the page data still builds', async () => {
    const w2 = makeWorld({ noCaptionsFor: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] });
    const r = await buildPilotMarking(w2.f.db, { ...opts, sizes: { s2: 6, s3: 6, s4: 20 }, minPerCode: 2 });
    expect(itemsOf(r).filter((i) => i.kind === 's2_span' || i.kind === 's3_detail').every((i) => i.listen_t === null)).toBe(true);
    expect(r.report.join('\n')).toMatch(/0 of 12 videos have timestamped captions/);
  });
});

describe('build-pilot-marking: files', () => {
  it('main writes items.json, items-after.json, transcripts.json and key.json under the given folder, and nothing with --dry-run', async () => {
    const w = makeWorld({ people: 2, tellings: 2, rowsPerPair: 14 });
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rt-mark-'));
    const logs: string[] = [];
    await main(['--out-dir', dir, '--s2-run', IDS.s2, '--s3-run', IDS.s3, '--s4-run', IDS.s4, '--recall-run', IDS.recall, '--dry-run'], { db: w.f.db, log: (l) => logs.push(l) });
    expect(readdirSync(dir)).toEqual([]);
    await main(['--out-dir', dir, '--s2-run', IDS.s2, '--s3-run', IDS.s3, '--s4-run', IDS.s4, '--recall-run', IDS.recall], { db: w.f.db, log: (l) => logs.push(l) });
    expect(readdirSync(dir).sort()).toEqual(['items-after.json', 'items.json', 'key.json', 'transcripts.json']);
    const items = JSON.parse(readFileSync(path.join(dir, 'items.json'), 'utf8'));
    const tr = JSON.parse(readFileSync(path.join(dir, 'transcripts.json'), 'utf8'));
    expect(items.has_transcripts).toBe(true);
    expect(tr.build_id).toBe(items.build_id);
    const s4 = items.items.filter((i: { kind: string }) => i.kind === 's4_change_blind');
    for (const i of s4) for (const s of [i.a, i.b]) expect(typeof tr.videos[s.video_id]).toBe('string');
    expect(tr.videos[s4[0].a.video_id]).toMatch(/\.|,/);                  // the readable text keeps its punctuation
    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'rt-mark-'));
    await main(['--out-dir', dir2, '--no-transcripts', '--s2-run', IDS.s2, '--s3-run', IDS.s3, '--s4-run', IDS.s4, '--recall-run', IDS.recall], { db: w.f.db, log: () => {} });
    expect(readdirSync(dir2).sort()).toEqual(['items-after.json', 'items.json', 'key.json']);
    expect(JSON.parse(readFileSync(path.join(dir2, 'items.json'), 'utf8')).has_transcripts).toBe(false);
    expect(writeCount(w.f)).toBe(0);
  });
});

describe('addCarry: marks of unchanged items carry over from an earlier build', () => {
  const pair = async () => {
    const w = makeWorld({ people: 4, tellings: 3, rowsPerPair: 34 });
    const prev = await buildPilotMarking(w.f.db, { ...opts, sizes: { s2: 10, s3: 10, s4: 40 }, minPerCode: 3 });
    const next = JSON.parse(JSON.stringify(prev)) as typeof prev;
    next.items.build_id = 'newbuild00000001'; next.key.build_id = 'newbuild00000001';
    return { prev, next };
  };
  it('adds carry_from to items.json and key.json when every item of the kind is byte-identical', async () => {
    const { prev, next } = await pair();
    const c = addCarry(next, prev, ['s2_span']);
    expect(c.n).toBe(10);
    expect(next.items.carry_from).toEqual([{ build_id: prev.items.build_id, kinds: ['s2_span'] }]);
    expect(next.key.carry_from).toEqual(next.items.carry_from);
  });
  it('refuses when an item of the kind changed (in items.json or in key.json), when the sample differs, for after-blind kinds, and for the same build', async () => {
    const { prev, next } = await pair();
    const items = next.items.items as Array<{ ref: string; kind: string; ai?: unknown }>;
    const s3 = items.find((i) => i.kind === 's3_detail')!;
    s3.ai = 'changed';
    expect(() => addCarry(next, prev, ['s3_detail'])).toThrow(/differ between the builds/);
    const k2 = items.find((i) => i.kind === 's2_span')!.ref;
    (next.key.items as Record<string, Record<string, unknown>>)[k2].target_id = '999';
    expect(() => addCarry(next, prev, ['s2_span'])).toThrow(/differ between the builds/);
    const fewer = JSON.parse(JSON.stringify(prev)) as typeof prev;
    fewer.items.build_id = 'newbuild00000002'; fewer.key.build_id = 'newbuild00000002';
    fewer.items.items = (fewer.items.items as Array<{ kind: string }>).filter((i, n) => i.kind !== 's4_change_blind' || n % 2 === 0);
    expect(() => addCarry(fewer, prev, ['s4_change_blind'])).toThrow(/other items/);
    expect(() => addCarry(next, prev, ['recall_ruling'])).toThrow(/cannot carry over/);
    expect(() => addCarry(prev, prev, ['s2_span'])).toThrow(/same build_id/);
  });
});
