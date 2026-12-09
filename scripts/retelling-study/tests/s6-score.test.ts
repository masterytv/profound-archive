import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { cohensKappa, wilson } from '../../book-tally/lib/stats';
import { buildPilotMarking } from '../s6/build-pilot-marking';
import { parseKey, type Key } from '../s6/import-pilot-marks';
import { main, metricLine, readLatestMarks, scoreLines, scorePilot, weightedAgreement, type LatestMark } from '../s6/score-pilot';
import { fakeDb, writeCount } from './fakes';
import { IDS, makeWorld } from './s6-world';

let key: Key;
beforeAll(async () => {
  const w = makeWorld();
  const r = await buildPilotMarking(w.f.db, { s2RunId: IDS.s2, s3RunId: IDS.s3, s4RunId: IDS.s4, recallRunId: IDS.recall });
  key = parseKey(JSON.stringify(r.key));
});

const refs = (kind: string) => Object.entries(key.items).filter(([, i]) => i.kind === kind).map(([r]) => r).sort();
let mid = 0;
function mark(ref: string, answer: string, fields: Record<string, unknown> = {}, role = 'owner', marker = role === 'owner' ? 'owner' : 'second_checker_1'): LatestMark & { mark_id: number } {
  const it = key.items[ref];
  return { mark_id: ++mid, marker_id: marker, marker_role: role, mark_kind: it.kind, target_id: it.target_id, answer, fields };
}
const s3Fields = (q: string, s = 'yes', o = 'yes') => ({ quote_real: q, speaker_right: s, one_detail: o });
function s3Marks(yes: number, no: number, ct: number, speakerYes = 100, role = 'owner'): LatestMark[] {
  return refs('s3_detail').map((r, i) => {
    const q = i < yes ? 'yes' : i < yes + no ? 'no' : i < yes + no + ct ? 'cannot_tell' : 'yes';
    return mark(r, q === 'yes' ? 'correct' : 'incorrect', s3Fields(q, i < speakerYes ? 'yes' : 'no'), role);
  });
}
const approx = (a: number | null, b: number, d = 1e-9) => expect(Math.abs((a as number) - b)).toBeLessThan(d);

describe('Wilson and kappa (the book-tally helpers the score uses)', () => {
  it('Wilson 95% matches the closed form', () => {
    const z = 1.959963984540054;
    const closed = (k: number, n: number) => { const p = k / n; const d = 1 + z * z / n; const c = (p + z * z / (2 * n)) / d; const h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d; return [c - h, c + h]; };
    for (const [k, n] of [[85, 100], [97, 100], [128, 150], [3, 10], [60, 60]] as const) {
      const w = wilson(k, n);
      approx(w.lo, closed(k, n)[0]); approx(w.hi, Math.min(1, closed(k, n)[1])); approx(w.p, k / n);
    }
    approx(wilson(85, 100).lo, 0.7672, 5e-4);                      // known value: 85/100 -> 76.7% to 90.7%
    approx(wilson(85, 100).hi, 0.9069, 5e-4);
    expect(wilson(0, 0).p).toBeNull();
  });
  it('Cohen kappa of a known table: [[20,5],[10,15]] gives po 0.7, pe 0.5, kappa 0.4', () => {
    const pairs: Array<readonly [string, string]> = [...Array(20).fill(['y', 'y']), ...Array(5).fill(['y', 'n']), ...Array(10).fill(['n', 'y']), ...Array(15).fill(['n', 'n'])];
    const k = cohensKappa(pairs);
    approx(k.observed, 0.7); approx(k.expected, 0.5); approx(k.kappa, 0.4);
  });
  it('the weighted estimate: pool shares times the agreement of each code, Kish effective n', () => {
    const w = weightedAgreement([{ pool: 100, n: 10, agree: 9 }, { pool: 50, n: 10, agree: 5 }]);
    approx(w.p, (100 / 150) * 0.9 + (50 / 150) * 0.5);
    approx(w.nEff, 18);
    expect(weightedAgreement([]).p).toBeNull();
    expect(weightedAgreement([{ pool: 10, n: 0, agree: 0 }]).p).toBeNull();
  });
});

describe('S3 quote validity and the speaker readings', () => {
  it('quote validity passes at exactly 97% and fails at 96%; can\'t tell counts as not valid but is also shown among answered', () => {
    const pass = scorePilot([...s3Marks(97, 2, 1)], key).s3Quote!;
    expect(pass.conservative).toMatchObject({ k: 97, n: 100 });
    expect(pass.pass).toBe(true);
    expect(pass.cannotTell).toBe(1);
    expect(pass.answered).toMatchObject({ k: 97, n: 99 });
    const fail = scorePilot([...s3Marks(96, 3, 1)], key).s3Quote!;
    expect(fail.pass).toBe(false);
    expect(fail.final).toBe(true);
  });
  it('a missing mark is not in the denominator, and no pass / fail is computed until every item is marked: the verdict is "pending"', () => {
    const ms = s3Marks(100, 0, 0).slice(0, 80);
    const s = scorePilot(ms, key).s3Quote!;
    expect(s.marked).toBe(80);
    expect(s.unmarked).toBe(20);
    expect(s.final).toBe(false);
    expect(s.pass).toBeUndefined();
    expect(s.pending).toBe(true);
    expect(metricLine(s).join('\n')).toMatch(/pending .*marked 80 of 100/);
    expect(metricLine(s).join('\n')).not.toMatch(/PASS|FAIL/);
    const bad = scorePilot(s3Marks(50, 50, 0).slice(0, 80), key).s3Quote!;     // even a hopeless partial figure gives no FAIL
    expect(bad.pass).toBeUndefined();
  });
  it('THE gate lines: quote validity >= 97% with "can\'t tell" not valid; speaker attribution needs S2 AND S3 each >= 90%; S4 overall', () => {
    const s2 = (right: number) => refs('s2_span').map((r, i) => mark(r, 'x', { speaker_right: i < right ? 'yes' : 'no', type_right: 'yes' }));
    const lines = (s: ReturnType<typeof scorePilot>) => scoreLines(s).filter((l) => /^  GATE \d/.test(l));
    const ok = scorePilot([...s2(60), ...s3Marks(97, 2, 1)], key);
    expect(ok.s3Quote!.pass).toBe(true);                                   // 97 yes, 2 no, 1 can't tell: 97 of 100
    const l1 = lines(ok);
    expect(l1).toHaveLength(3);
    expect(l1[0]).toMatch(/GATE 1, quote validity.*>= 97\.0%.*: PASS \(97\.0%\)/);
    expect(l1[1]).toMatch(/GATE 2, speaker attribution.*: PASS/);
    expect(l1[2]).toMatch(/GATE 3.*: pending/);                           // no S4 marks yet
    const ct = scorePilot([...s2(60), ...s3Marks(96, 0, 4)], key);          // 96 valid + 4 can't tell
    expect(ct.s3Quote!.pass).toBe(false);
    expect(lines(ct)[0]).toMatch(/: FAIL \(96\.0%\)/);
    const spk = scorePilot([...s2(60), ...s3Marks(100, 0, 0, 89)], key);    // S3 speaker 89% fails although S2 is 100% (pooled is 93%)
    expect(spk.speaker.allPass).toBe(false);
    expect(lines(spk)[1]).toMatch(/GATE 2.*: FAIL/);
    expect(spk.speaker.pooled!.pass).toBeUndefined();                      // pooled has no threshold now
    const spk2 = scorePilot([...s2(53), ...s3Marks(100, 0, 0, 100)], key);  // S2 88.3%
    expect(spk2.speaker.allPass).toBe(false);
    const part = scorePilot([...s2(60), ...s3Marks(100, 0, 0, 100).slice(0, 90)], key);
    expect(part.speaker.allPass).toBeNull();                               // S3 not fully marked: pending
    expect(lines(part)[1]).toMatch(/GATE 2.*: pending/);
    expect(scorePilot([...s2(50), ...s3Marks(100, 0, 0, 100).slice(0, 90)], key).speaker.allPass).toBe(false);   // a final failure is not hidden by a pending part
  });
  it('speaker attribution: the gate is S2 and S3 each at 90%; the pooled figure is printed for information', () => {
    const s2 = refs('s2_span').map((r, i) => mark(r, 'incorrect', { speaker_right: i < 55 ? 'yes' : 'no', type_right: 'yes' }));
    const s = scorePilot([...s2, ...s3Marks(100, 0, 0, 85)], key);
    expect(s.speaker.s2).toMatchObject({ conservative: { k: 55, n: 60 }, pass: true });
    expect(s.speaker.s3).toMatchObject({ conservative: { k: 85, n: 100 }, pass: false });
    expect(s.speaker.pooled).toMatchObject({ conservative: { k: 140, n: 160 } });
    expect(s.speaker.pooled!.threshold).toBeUndefined();
    expect(s.speaker.allPass).toBe(false);
    const all = scorePilot([...refs('s2_span').map((r) => mark(r, 'correct', { speaker_right: 'yes', type_right: 'yes' })), ...s3Marks(100, 0, 0, 100)], key);
    expect(all.speaker.allPass).toBe(true);
    const text = scoreLines(s).join('\n');
    expect(text).toMatch(/pooled figure and the whole-label figure are for information only/);
    expect(text).toMatch(/both S2 and S3 reach the threshold: NO/);
  });
  it('S3 speaker = WHO SPOKE: the AI label maps to a speaker, and naming another origin with the same speaker is still right; the whole label is printed for information', () => {
    const s3 = refs('s3_detail');
    const k2 = JSON.parse(JSON.stringify(key)) as Key;
    // 40 VOLUNTEERED, 20 SPECIFIC_Q, 20 INTERVIEWER, 20 UNCLEAR
    s3.forEach((r, i) => { (k2.items[r].ai as Record<string, unknown>).origin = i < 40 ? 'VOLUNTEERED' : i < 60 ? 'SPECIFIC_Q' : i < 80 ? 'INTERVIEWER' : 'UNCLEAR'; });
    const m = (i: number, speaker: string, origin?: string) => mark(s3[i], 'x', { quote_real: 'yes', speaker_right: speaker, one_detail: 'yes', ...(origin ? { correct_origin: origin } : {}) });
    const marks: LatestMark[] = [];
    // VOLUNTEERED (0..39): 10 yes; 10 no -> SPECIFIC_Q (same speaker: right); 5 no -> INTERVIEWER; 5 no -> OTHER_PERSON; 5 no without an origin; 5 can't tell
    for (let i = 0; i < 40; i++) marks.push(i < 10 ? m(i, 'yes') : i < 20 ? m(i, 'no', 'SPECIFIC_Q') : i < 25 ? m(i, 'no', 'INTERVIEWER') : i < 30 ? m(i, 'no', 'OTHER_PERSON') : i < 35 ? m(i, 'no') : m(i, 'cannot_tell'));
    // SPECIFIC_Q (40..59): 10 yes; 5 no -> VOLUNTEERED (right); 5 no -> INTERVIEWER
    for (let i = 40; i < 60; i++) marks.push(i < 50 ? m(i, 'yes') : i < 55 ? m(i, 'no', 'VOLUNTEERED') : m(i, 'no', 'INTERVIEWER'));
    // INTERVIEWER (60..79): 10 yes; 5 no -> INTERVIEWER-equivalent cannot occur on the page but would be right; 5 no -> VOLUNTEERED
    for (let i = 60; i < 80; i++) marks.push(i < 70 ? m(i, 'yes') : i < 75 ? m(i, 'no', 'INTERVIEWER') : m(i, 'no', 'VOLUNTEERED'));
    // UNCLEAR (80..99): never right, whatever the owner says
    for (let i = 80; i < 100; i++) marks.push(i < 90 ? m(i, 'yes') : i < 95 ? m(i, 'no', 'INTERVIEWER') : m(i, 'cannot_tell'));
    const s2 = refs('s2_span').map((r) => mark(r, 'x', { speaker_right: 'yes', type_right: 'yes' }));
    const sc = scorePilot([...s2, ...marks], k2);
    // right: 10 + 10 (VOLUNTEERED) + 10 + 5 (SPECIFIC_Q) + 10 + 5 (INTERVIEWER) + 0 (UNCLEAR) = 50
    expect(sc.speaker.s3).toMatchObject({ conservative: { k: 50, n: 100 }, pass: false, cannotTell: 10 });
    // the whole label: only the owner's own "yes" counts: 10 + 10 + 10 + 10 = 40
    expect(sc.speaker.s3Whole).toMatchObject({ conservative: { k: 40, n: 100 } });
    expect(sc.speaker.s3Whole!.threshold).toBeUndefined();
    expect(sc.speaker.pooled).toMatchObject({ conservative: { k: 60 + 50, n: 160 } });
    expect(sc.speaker.allPass).toBe(false);
    const text = scoreLines(sc).join('\n');
    expect(text).toMatch(/speaker right, S3 details \(who spoke\): 50\/100/);
    expect(text).toMatch(/S3 whole label right \(who spoke AND unprompted vs asked; for information, no threshold\): 40\/100/);
    expect(text).toMatch(/UNCLEAR|unclear is never right/);
    // an owner who answers "unprompted" -> "answering a question" everywhere does not lower the gate
    const all = s3.map((_r, i) => (i < 50 ? m(i, 'no', 'SPECIFIC_Q') : m(i, 'yes')));
    const k3 = JSON.parse(JSON.stringify(key)) as Key;
    s3.forEach((r, i) => { (k3.items[r].ai as Record<string, unknown>).origin = i < 50 ? 'VOLUNTEERED' : 'SPECIFIC_Q'; });
    const g = scorePilot([...s2, ...all], k3);
    expect(g.speaker.s3).toMatchObject({ conservative: { k: 100, n: 100 }, pass: true });
    expect(g.speaker.s3Whole).toMatchObject({ conservative: { k: 50, n: 100 } });
    expect(g.speaker.allPass).toBe(true);
  });
  it('the other questions are reported without a threshold', () => {
    const s = scorePilot([...refs('s2_span').map((r, i) => mark(r, 'x', { speaker_right: 'yes', type_right: i < 50 ? 'yes' : 'no' })), ...s3Marks(100, 0, 0)], key);
    expect(s.extra.s2Type).toMatchObject({ conservative: { k: 50, n: 60 } });
    expect(s.extra.s2Type!.pass).toBeUndefined();
    expect(s.extra.s3OneDetail).toMatchObject({ conservative: { k: 100, n: 100 } });
  });
});

describe('S4 agreement', () => {
  const blind = () => refs('s4_change_blind');
  const ai = (r: string) => String(key.items[r].ai!.code);
  const wrong = (c: string) => (c === 'CONSISTENT' ? 'SIMILAR' : 'CONSISTENT');
  function s4Marks(right: number, cannotTell = 0): LatestMark[] {
    return blind().map((r, i) => mark(r, i < right ? ai(r) : i < right + cannotTell ? 'cannot_tell' : wrong(ai(r)), {}));
  }
  it('passes only when the agreement is 85% or more AND the Wilson lower bound is 80% or more', () => {
    const a = scorePilot(s4Marks(128), key).s4.overall!;
    expect(a.conservative).toMatchObject({ k: 128, n: 150 });
    expect(a.conservative.p).toBeGreaterThanOrEqual(0.85);
    expect(a.conservative.lo!).toBeLessThan(0.8);
    expect(a.pass).toBe(false);                                // 85.3% but the lower bound is below 80%
    const b = scorePilot(s4Marks(140), key).s4.overall!;
    expect(b.conservative.lo!).toBeGreaterThanOrEqual(0.8);
    expect(b.pass).toBe(true);
    const c = scorePilot(s4Marks(120), key).s4.overall!;
    expect(c.pass).toBe(false);
  });
  it('prints agreement for two-sided and one-sided rows beside the overall figure; the overall stays the gate', () => {
    const one = (r: string) => key.items[r].one_sided === true;
    expect(blind().some(one)).toBe(true);
    expect(blind().some((r) => !one(r))).toBe(true);
    const ms = blind().map((r) => mark(r, one(r) ? wrong(ai(r)) : ai(r), {}));          // right on every two-sided row, wrong on every one-sided row
    const s = scorePilot(ms, key).s4;
    expect(s.twoSided!.conservative.p).toBe(1);
    expect(s.oneSided!.conservative.p).toBe(0);
    expect(s.twoSided!.items + s.oneSided!.items).toBe(150);
    expect(s.twoSided!.pass).toBeUndefined();                                         // for information: no threshold
    expect(s.overall!.conservative.k).toBe(s.twoSided!.items);
    const text = scoreLines(scorePilot(ms, key)).join('\n');
    expect(text).toMatch(/for information: S4 agreement, two-sided pairs.*100\.0%/);
    expect(text).toMatch(/for information: S4 agreement, one-sided pairs.*0\.0%/);
  });
  it('counts "can\'t tell" as not in agreement and also gives the answered-only figure', () => {
    const o = scorePilot(s4Marks(140, 5), key).s4.overall!;
    expect(o.conservative).toMatchObject({ k: 140, n: 150 });
    expect(o.cannotTell).toBe(5);
    expect(o.answered).toMatchObject({ k: 140, n: 145 });
  });
  it('gives agreement per AI code with n and Wilson, the confusion matrix and the population-weighted figure', () => {
    const s = scorePilot(s4Marks(140), key).s4;
    const pc = s.perCode;
    expect(pc.map((x) => x.code).sort()).toEqual(['CONSISTENT', 'CONTRADICTORY', 'NEW', 'NOT_COVERED', 'OMITTED', 'OTHER', 'SIMILAR']);
    expect(pc.reduce((n, x) => n + x.sampled, 0)).toBe(150);
    expect(pc.reduce((n, x) => n + x.metric.conservative.k, 0)).toBe(140);
    expect(s.confusion!.counts.flat().reduce((x, y) => x + y, 0)).toBe(150);
    expect(s.weighted!.p).not.toBeNull();
    expect(s.weighted!.nEff!).toBeGreaterThan(10);
    expect(pc.find((x) => x.code === 'CONSISTENT')!.pool).toBeGreaterThan(100);
  });
  it('SIMILAR subtype agreement is computed on the items both coded SIMILAR, in the stored labelling', () => {
    const sims = blind().filter((r) => ai(r) === 'SIMILAR');
    const ms = blind().map((r) => (ai(r) === 'SIMILAR' ? mark(r, 'SIMILAR', { subtype: sims.indexOf(r) % 2 === 0 ? key.items[r].ai!.subtype : 'OTHER_SHIFT' === key.items[r].ai!.subtype ? 'MORE_SPECIFIC' : 'OTHER_SHIFT' }) : mark(r, ai(r))));
    const sub = scorePilot(ms, key).s4.similarSubtype!;
    expect(sub.n).toBe(sims.length);
    expect(sub.k).toBe(Math.ceil(sims.length / 2));
  });
});

describe('contradiction review, recall rulings, second checker', () => {
  it('reports the agreement of the owner with the AI on every CONTRADICTORY, and the code given on a disagreement', () => {
    const rv = refs('s4_contradiction_review');
    const ms = rv.map((r, i) => (i === 0 ? mark(r, 'disagree', { owner_code: 'OMITTED' }) : i === 1 ? mark(r, 'cannot_tell', {}) : mark(r, 'agree', {})));
    const s = scorePilot(ms, key).contradictionReview;
    expect(s.agree!.conservative).toMatchObject({ k: rv.length - 2, n: rv.length });
    expect(s.agree!.answered).toMatchObject({ k: rv.length - 2, n: rv.length - 1 });
    expect(s.ownerCodeWhenDisagree).toEqual({ OMITTED: 1 });
  });
  it('summarises the recall rulings by type and counts confirmed misses', () => {
    const rc = refs('recall_ruling');
    const ms = rc.map((r) => mark(r, key.items[r].ai!.type === 'recall_only' ? 'recall_right' : key.items[r].ai!.type === 'primary_only' ? 'primary_right' : 'both_wrong', {}));
    const s = scorePilot(ms, key).recall;
    expect(s.total).toBe(rc.length);
    expect(s.marked).toBe(rc.length);
    expect(s.byType.recall_only).toMatchObject({ total: 1, recall_right: 1 });
    expect(s.byType.same_event).toMatchObject({ total: 1, both_wrong: 1 });
    expect(s.missedByPrimary).toEqual({ confirmed: 1, ofRecallOnly: 1 });
  });
  it('without second-checker marks the report says one person did the checking; with them it gives kappa and observed agreement', () => {
    const owner = s3Marks(60, 40, 0);
    expect(scoreLines(scorePilot(owner, key)).join('\n')).toMatch(/one person did the checking/);
    const second = refs('s3_detail').filter((r) => key.items[r].second_checker);
    expect(second).toHaveLength(20);
    const theirs = second.map((r, i) => mark(r, 'x', s3Fields(i < 8 ? 'yes' : 'no'), 'second_checker'));
    const s = scorePilot([...owner, ...theirs], key);
    expect(s.secondCheckers).toBe(1);
    const k = s.kappa.find((x) => x.kind === 's3_detail' && x.question === 'quote real')!;
    expect(k.n).toBe(20);
    const ownerOf = (r: string) => owner.find((m) => m.target_id === key.items[r].target_id)!.fields!.quote_real as string;
    const expected = cohensKappa(second.map((r, i) => [ownerOf(r), i < 8 ? 'yes' : 'no'] as const));
    approx(k.kappa, expected.kappa as number);
    approx(k.observed, expected.observed as number);
    expect(scoreLines(s).join('\n')).toMatch(/kappa/);
  });
  it('refuses to score when two owner marker ids are present, and ignores marks of targets that are not in this build', () => {
    const r = refs('s3_detail')[0];
    expect(() => scorePilot([mark(r, 'x', s3Fields('yes'), 'owner', 'owner'), mark(r, 'x', s3Fields('yes'), 'owner', 'owner_2')], key)).toThrow(/more than one owner/);
    const stray: LatestMark = { marker_id: 'owner', marker_role: 'owner', mark_kind: 's3_detail', target_id: '99999999', answer: 'correct', fields: s3Fields('yes') };
    expect(scorePilot([stray], key).s3Quote!.marked).toBe(0);
  });
});

describe('output and reading', () => {
  it('the printed report is aggregate only: no ref, video id, person code or target id', () => {
    const owner = s3Marks(97, 3, 0);
    const text = scoreLines(scorePilot(owner, key)).join('\n');
    expect(text).not.toMatch(/P\d{4}|vid\d|s3-\d|s4-\d|rc-/);
    expect(text).toMatch(/PASS|FAIL/);
  });
  it('reads rt_latest_marks (select only) and prints through main; --json writes the figures', async () => {
    const f = fakeDb({ rt_latest_marks: s3Marks(97, 3, 0) as unknown as Array<Record<string, unknown>> });
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rt-sc-'));
    const keyFile = path.join(dir, 'key.json');
    writeFileSync(keyFile, JSON.stringify(key));
    const logs: string[] = [];
    await main(['--key', keyFile, '--json', path.join(dir, 's.json')], { db: f.db, log: (l) => logs.push(l) });
    expect(writeCount(f)).toBe(0);
    expect(logs.join('\n')).toMatch(/S3 quote validity[\s\S]*97\/100 = 97\.0%[\s\S]*PASS/);
    expect((await readLatestMarks(f.db)).length).toBe(100);
  });
});
