import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { wilson } from '../../book-tally/lib/stats';
import { parseKey, type Key } from '../s6/import-pilot-marks';
import type { LatestMark } from '../s6/score-pilot';
import { AUDIT_PROFILE } from '../s8b/audit-config';
import { buildAudit } from '../s8b/build-audit';
import { main, scoreAudit, scoreLines } from '../s8b/score-audit';
import { RUNS, makeFullWorld } from './s8b-world';

let key: Key;
beforeAll(async () => {
  const w = makeFullWorld();
  const r = await buildAudit(w.f.db, { s3RunId: RUNS.s3, s4RunId: RUNS.s4, sizes: { details: 20, changes: 60 } });
  key = parseKey(JSON.stringify(r.key), AUDIT_PROFILE);
});

const refsOf = (kind: string) => Object.entries(key.items).filter(([, i]) => i.kind === kind).map(([r]) => r).sort();
const mk = (ref: string, answer: string, fields: Record<string, unknown> = {}, role = 'owner', marker = role === 'owner' ? 'owner' : 'second_checker_1'): LatestMark =>
  ({ marker_id: marker, marker_role: role, mark_kind: key.items[ref].kind, target_id: key.items[ref].target_id, answer, fields });
/** Wilson 95% written out independently of lib/stats. */
function wilsonRef(k: number, n: number): [number, number] {
  const z = 1.959963984540054, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
  return [c - h, c + h];
}
const detailFields = (q: string, s: string, o: string, extra: Record<string, unknown> = {}) => ({ quote_real: q, speaker_right: s, one_detail: o, ...extra });
const detailAnswer = (f: Record<string, unknown>) => { const v = [f.quote_real, f.speaker_right, f.one_detail]; return v.includes('no') ? 'incorrect' : v.every((x) => x === 'yes') ? 'correct' : 'cannot_tell'; };
const detailMark = (ref: string, f: Record<string, unknown>) => mk(ref, detailAnswer(f), f);

describe('details: quote, speaker (who spoke), one fact', () => {
  it('counts each question with n and a Wilson interval; can\'t tell is not correct and stays in the denominator', () => {
    const refs = refsOf('audit_detail');
    expect(refs).toHaveLength(20);
    const rows = refs.map((r, i) => detailMark(r, detailFields(i < 15 ? 'yes' : i < 18 ? 'no' : 'cannot_tell', 'yes', i % 5 === 0 ? 'no' : 'yes')));
    const s = scoreAudit(rows, key);
    const q = s.details!.quote;
    expect(q.conservative).toMatchObject({ k: 15, n: 20 });
    expect(q.cannotTell).toBe(2);
    expect(q.answered).toMatchObject({ k: 15, n: 18 });
    const [lo, hi] = wilsonRef(15, 20);
    expect(q.conservative.lo).toBeCloseTo(lo, 12);
    expect(q.conservative.hi).toBeCloseTo(hi, 12);
    expect(wilson(15, 20).lo).toBeCloseTo(lo, 12);
    expect(s.details!.oneDetail.conservative.k).toBe(16);
    expect(s.details!.speaker.conservative).toMatchObject({ k: 20, n: 20 });
    expect(s.details!.allRight.conservative.k).toBe(rows.filter((m) => m.answer === 'correct').length);
    expect(s.complete).toBe(false);                                    // the other sections are not marked
  });
  it('speaker is scored on who spoke: another origin with the same speaker is right; the interviewer, someone else, more than one person and can\'t tell are not; UNCLEAR is never right', () => {
    const refs = refsOf('audit_detail');
    const k2 = JSON.parse(JSON.stringify(key)) as Key;
    const [a, b, c, d, e, f, g] = refs;
    for (const r of [a, b, c, d, e, f]) k2.items[r].ai = { origin: 'VOLUNTEERED' };
    k2.items[g].ai = { origin: 'UNCLEAR' };
    const rows = [
      detailMark(a, detailFields('yes', 'yes', 'yes')),                                              // the whole label is right
      detailMark(b, detailFields('yes', 'no', 'yes', { correct_origin: 'SPECIFIC_Q' })),             // same speaker (the experiencer): right
      detailMark(c, detailFields('yes', 'no', 'yes', { correct_origin: 'INTERVIEWER' })),            // wrong speaker
      detailMark(d, detailFields('yes', 'no', 'yes', { correct_origin: 'MIXED' })),                  // more than one person: not right
      detailMark(e, detailFields('yes', 'cannot_tell', 'yes')),                                      // can't tell: not right
      detailMark(f, detailFields('yes', 'no', 'yes', { correct_origin: 'OTHER_PERSON' })),           // someone else
      detailMark(g, detailFields('yes', 'yes', 'yes')),                                              // AI said UNCLEAR: never right, even if the owner says yes
    ];
    const s = scoreAudit(rows, k2);
    expect(s.details!.speaker.conservative).toMatchObject({ k: 2, n: 7 });
    expect(s.details!.whole.conservative).toMatchObject({ k: 2, n: 7 });
    expect(s.details!.speaker.cannotTell).toBe(1);
    expect(s.details!.unclear).toBe(1);
  });
});

describe('change codes: the simple random sample is scored as drawn', () => {
  const ownerRows = (agreeFirst: number) => refsOf('audit_change').map((r, i) => mk(r, i < agreeFirst ? String(key.items[r].ai!.code) : 'OTHER_X'));
  it('agreement is the share of marked rows whose stored code equals the AI code, with n and Wilson; unmarked rows are not in the denominator', () => {
    const refs = refsOf('audit_change');
    expect(refs).toHaveLength(60);
    const rows = ownerRows(51).map((m, i) => (i >= 51 ? { ...m, answer: m.answer === String(key.items[refs[i]].ai!.code) ? 'cannot_tell' : 'CANNOT_X' } : m));
    const s = scoreAudit(rows.slice(0, 40), key);
    const ag = rows.slice(0, 40).filter((m, i) => m.answer === String(key.items[refs[i]].ai!.code)).length;
    expect(s.changes!.overall.conservative).toMatchObject({ k: ag, n: 40 });
    expect(s.changes!.overall.items).toBe(60);
    expect(s.changes!.overall.unmarked).toBe(20);
    expect(s.complete).toBe(false);
  });
  it('85% agreement on 60 gives the Wilson interval of the maths; can\'t tell counts against; MISSED_MATCH on a one-sided pair is a disagreement and is counted', () => {
    const refs = refsOf('audit_change');
    const oneSided = refs.filter((r) => key.items[r].one_sided === true);
    expect(oneSided.length).toBeGreaterThan(2);
    const rows: LatestMark[] = refs.map((r, i) => {
      const ai = String(key.items[r].ai!.code);
      if (i < 51) return mk(r, ai);
      if (i === 51) return mk(r, 'cannot_tell');
      if (r === oneSided[0] || r === oneSided[1]) return mk(r, 'MISSED_MATCH');
      return mk(r, ai === 'CONSISTENT' ? 'SIMILAR' : 'CONSISTENT');
    });
    const s = scoreAudit(rows, key);
    const k = rows.filter((m, i) => m.answer === String(key.items[refs[i]].ai!.code)).length;
    const [lo, hi] = wilsonRef(k, 60);
    expect(s.changes!.overall.conservative.k).toBe(k);
    expect(s.changes!.overall.conservative.lo).toBeCloseTo(lo, 12);
    expect(s.changes!.overall.conservative.hi).toBeCloseTo(hi, 12);
    expect(s.changes!.overall.cannotTell).toBe(1);
    expect(s.changes!.overall.answered.n).toBe(59);
    expect(s.changes!.missedMatch.n).toBe(rows.filter((m) => m.answer === 'MISSED_MATCH').length);
    expect(s.changes!.missedMatch.ofOneSidedMarked).toBe(oneSided.length);
  });
  it('subsets of a simple random sample are valid samples of the subset: two-sided / one-sided / rates-only / per code add up', () => {
    const refs = refsOf('audit_change');
    const rows = refs.map((r) => mk(r, String(key.items[r].ai!.code)));
    const s = scoreAudit(rows, key);
    const c = s.changes!;
    expect(c.twoSided!.items + c.oneSided!.items).toBe(60);
    expect(c.ratesOnly!.items).toBe(refs.filter((r) => key.items[r].ai!.code !== 'NOT_COVERED').length);
    expect(c.perCode.reduce((a, x) => a + x.sampled, 0)).toBe(60);
    expect(c.perCode.every((x) => x.metric.conservative.k === x.metric.conservative.n)).toBe(true);
    expect(c.overall.conservative.p).toBe(1);
    expect(c.confusion!.counts.every((row, i) => row.every((n, j) => (i === j ? n >= 0 : n === 0)))).toBe(true);
    expect(c.perCode.map((x) => x.pool).every((n) => n > 0)).toBe(true);        // the pool sizes come from the key
    expect(c.pool).toBe((key as unknown as { pools: { coded_rows: number } }).pools.coded_rows);
  });
  it('SIMILAR subtype agreement counts only rows both coded SIMILAR, in the stored labelling', () => {
    const refs = refsOf('audit_change').filter((r) => key.items[r].ai!.code === 'SIMILAR');
    expect(refs.length).toBeGreaterThan(2);
    const rows = refs.map((r, i) => mk(r, 'SIMILAR', { subtype: i === 0 ? 'OTHER_SHIFT' : String(key.items[r].ai!.subtype) }));
    const s = scoreAudit(rows, key);
    const same = refs.filter((r, i) => i !== 0 || key.items[r].ai!.subtype === 'OTHER_SHIFT').length;
    expect(s.changes!.similarSubtype).toMatchObject({ k: same, n: refs.length });
  });
});

describe('the contradiction census', () => {
  it('counts confirmed, disagreed, can\'t tell and not-yet-ruled over every AI-reported CONTRADICTORY, with the owner\'s code when they disagreed', () => {
    const refs = refsOf('s4_contradiction_review');
    expect(refs.length).toBeGreaterThan(6);
    const rows = refs.slice(0, 6).map((r, i) => mk(r, i < 3 ? 'agree' : i === 3 ? 'cannot_tell' : 'disagree', i >= 4 ? { owner_code: i === 4 ? 'SIMILAR' : 'CONSISTENT' } : {}));
    const c = scoreAudit(rows, key).contradictions!;
    expect(c.total).toBe(refs.length);
    expect(c.ruled).toBe(6);
    expect(c.confirmed.conservative).toMatchObject({ k: 3, n: 6 });
    expect(c.disagreed).toBe(2);
    expect(c.cannotTell).toBe(1);
    expect(c.notRuled).toBe(refs.length - 6);
    expect(c.ownerCodeWhenDisagree).toEqual({ SIMILAR: 1, CONSISTENT: 1 });
    expect(c.alsoBlind).toBe(refs.filter((r) => (key.items[r] as { also_in_blind_sample?: boolean }).also_in_blind_sample === true).length);
  });
});

describe('completeness, second checkers, and the printed report', () => {
  const everything = (): LatestMark[] => [
    ...refsOf('audit_detail').map((r) => detailMark(r, detailFields('yes', 'yes', 'yes'))),
    ...refsOf('audit_change').map((r) => mk(r, String(key.items[r].ai!.code))),
    ...refsOf('s4_contradiction_review').map((r) => mk(r, 'agree')),
  ];
  it('is complete only when every item of every section is marked', () => {
    expect(scoreAudit(everything(), key).complete).toBe(true);
    expect(scoreAudit(everything().slice(1), key).complete).toBe(false);
    expect(scoreAudit([], key).complete).toBe(false);
  });
  it('only the owner is scored; a second checker gives kappa and never changes the figures; two owner ids refuse', () => {
    const second = refsOf('audit_detail').filter((r) => key.items[r].second_checker);
    const sc = second.map((r, i) => mk(r, 'incorrect', detailFields(i === 0 ? 'no' : 'yes', 'yes', 'yes'), 'second_checker'));
    const base = scoreAudit(everything(), key);
    const withSecond = scoreAudit([...everything(), ...sc], key);
    expect(withSecond.details!.quote.conservative).toEqual(base.details!.quote.conservative);
    expect(withSecond.secondCheckers).toBe(1);
    const k = withSecond.kappa.find((x) => x.kind === 'audit_detail' && x.question === 'quote real')!;
    expect(k.n).toBe(second.length);
    expect(k.observed).toBeCloseTo((second.length - 1) / second.length, 12);
    expect(base.kappa).toEqual([]);
    expect(() => scoreAudit([...everything(), { ...mk(refsOf('audit_detail')[0], 'correct', detailFields('yes', 'yes', 'yes')), marker_id: 'owner_2' }], key)).toThrow(/more than one owner/);
  });
  it('prints n and a Wilson interval on every figure, says NOT FINAL while partial, has no pass / fail, and keeps the wording the study allows', () => {
    const partial = scoreLines(scoreAudit(everything().slice(0, 30), key)).join('\n');
    expect(partial).toMatch(/NOT FINAL/);
    expect(partial).toMatch(/PARTIAL/);
    const full = scoreLines(scoreAudit(everything(), key)).join('\n');
    expect(full).not.toMatch(/NOT FINAL|PARTIAL/);
    expect(full).toMatch(/quote is real[^\n]*: 20\/20 = 100\.0% \(Wilson 95%: 8[0-9]\.\d% to 100\.0%\)/);
    expect(full).toMatch(/change-code agreement[^\n]*: 60\/60 = 100\.0% \(Wilson 95%/);
    expect(full).toMatch(/CONTRADICTORY[\s\S]*Wilson 95%/);
    expect(full).not.toMatch(/\b(PASS|FAIL)\b/);
    expect(full).toMatch(/simple random sample, no stratification, from a pool of 408/);
    expect(full).toMatch(/no second-checker marks: one person did the checking/);
    const banned = [['cred', 'ible'], ['embel', 'lished'], ['inconsistent', ' witness']].map((p) => new RegExp(p.join(''), 'i'));
    for (const re of banned) expect(re.test(full)).toBe(false);
  });
  it('the command reads the key and the marks it is given, prints the figures and writes the JSON on request (aggregates only)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 's8b-score-'));
    const keyFile = path.join(dir, 'key.json'), out = path.join(dir, 'score.json');
    writeFileSync(keyFile, JSON.stringify(key));
    const logs: string[] = [];
    await main(['--key', keyFile, '--json', out], { rows: everything(), log: (l) => logs.push(l) });
    expect(logs.join('\n')).toMatch(/FULL-RUN AUDIT \(PROTOCOL 8b\)/);
    const j = JSON.parse(readFileSync(out, 'utf8'));
    expect(j.complete).toBe(true);
    expect(JSON.stringify(j)).not.toMatch(/vid\dt\d|P000\d|detail text/);
    await expect(main(['--key', path.join(dir, 'missing.json')], { rows: [], log: () => {} })).rejects.toThrow(/s8b\/build-audit\.ts/);
  });
});
