/**
 * The analysis and marking command lines on a stored run of the in-memory database: read-only (no insert, no update), aggregates only in the
 * report, no model answer in the blind items, the key kept in its own file, and scoring of a marks file. Outputs go to a temp folder.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { OUT_ROOT } from '../el/out-path';
import { main as analyze } from '../el/analyze';
import { main as marking } from '../el/marking';
import { planElements } from '../el/stage';
import { MODEL, ENV, SHAFILE, worldUpToS3, ASK, NDE } from './v3-world';
import { answerJson } from './el-world';

const RUN = 'rt-el-pilot-20261211';
const made: string[] = [];
/** A scratch folder inside out/ (gitignored): the scripts refuse any other place. */
const scratch = (name: string): string => { const d = mkdtempSync(path.join(OUT_ROOT, `test-${name}-`)); made.push(d); return d; };
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const GOOD = answerJson([
  { code: 'G12', status: 'described', quote: 'Then I floated above my body and saw them working on me', asked: false },
  { code: 'X01', status: 'described', quote: 'I went through a tunnel toward a bright light', asked: true },
  { code: 'F01', status: 'described', quote: 'the accident happened on a rainy night in March', asked: false, value: 'accident' },
]);

async function stored(o: { input?: 'experiencer' | 'whole'; answer?: string } = {}) {
  const w = await worldUpToS3(() => { throw new Error('no align request expected'); });
  const prev = w.client.answer;
  w.client.answer = (id, user) => (id.includes('_el_') ? (o.answer ?? GOOD) : prev(id, user));
  const p = await planElements(w.ctx, { mode: 'pilot', runId: RUN, env: { ...ENV, RT_MODEL_ELEMENTS: MODEL }, pilotShaFile: SHAFILE, s2RunId: 'rt-s2-pilot-20261207', input: o.input ?? 'experiencer' });
  expect(await w.cycle(p.def, p.params)).toBe('completed');
  const logs: string[] = [];
  return { w, logs, log: (l: string) => logs.push(l), writes: () => w.f.ops.filter((o) => o.op !== 'select').length };
}

describe('el/analyze.ts', () => {
  it('writes an aggregate report and figures, reads only, and shows nothing of any telling', async () => {
    const s = await stored();
    const out = scratch('analyze');
    const before = s.writes();
    await analyze(['--run-id', RUN, '--out', out, '--resamples', '100'], { db: s.w.f.db, log: s.log });
    expect(s.writes()).toBe(before);
    const md = readFileSync(path.join(out, 'REPORT.md'), 'utf8');
    const fig = JSON.parse(readFileSync(path.join(out, 'figures.json'), 'utf8'));
    expect(fig).toMatchObject({ run_id: RUN, resamples: 100, bootstrap_seed: 'rt-el-bootstrap-v1' });
    expect(fig.analysis.flow).toMatchObject({ tellings: 5, withAnswer: 5 });
    expect(md).toContain('not shown (fewer than 5 people behind it');               // 2 people in this world: every cell is suppressed
    for (const bad of [NDE.slice(0, 40), ASK.slice(0, 20), /\ba[12]\b|\bc[123]\b|P000\d/, /credible|embellish|inconsistent witness/i]) {
      if (typeof bad === 'string') expect(md + JSON.stringify(fig)).not.toContain(bad); else expect(md + JSON.stringify(fig)).not.toMatch(bad);
    }
  });
  it('refuses without a run id, with too few resamples, or for a run that is not complete', async () => {
    const s = await stored();
    await expect(analyze([], { db: s.w.f.db, log: s.log })).rejects.toThrow(/--run-id/);
    await expect(analyze(['--run-id', RUN, '--resamples', '5'], { db: s.w.f.db, log: s.log })).rejects.toThrow(/resamples/);
    await expect(analyze(['--run-id', 'rt-s2-pilot-20261207'], { db: s.w.f.db, log: s.log })).rejects.toThrow(/not an elements run/);
  });
});

describe('el/marking.ts', () => {
  it('--build writes items without the model answers where blind, the key in its own file, and reads only', async () => {
    const s = await stored();
    const out = scratch('mark');
    const before = s.writes();
    await marking(['--build', '--run-id', RUN, '--out', out], { db: s.w.f.db, log: s.log });
    expect(s.writes()).toBe(before);
    const items = JSON.parse(readFileSync(path.join(out, 'items.json'), 'utf8'));
    const after = JSON.parse(readFileSync(path.join(out, 'items-after.json'), 'utf8'));
    const key = JSON.parse(readFileSync(path.join(out, 'key.json'), 'utf8'));
    expect(items.items.every((i: { check: string }) => ['E1', 'E2', 'E4'].includes(i.check))).toBe(true);
    expect(after.items.every((i: { check: string }) => i.check === 'E3')).toBe(true);
    expect(after.items).toHaveLength(items.items.filter((i: { check: string }) => i.check === 'E1').length);
    const itemsText = readFileSync(path.join(out, 'items.json'), 'utf8') + readFileSync(path.join(out, 'items-after.json'), 'utf8');
    expect(itemsText).not.toMatch(/"(a[12]|c[123])"|P000\d/);
    expect(itemsText).not.toMatch(/Nothing missed|recall|precision|not_described|decoy/i);          // neutral labels: nothing says what the model answered
    expect(items.checks.E2.label).toBe('Is the element in the telling?');
    expect(items.items.filter((i: { check: string }) => i.check === 'E1').every((i: { before?: string; after?: string }) => typeof i.before === 'string' && typeof i.after === 'string')).toBe(true);
    expect(items.items.filter((i: { check: string }) => i.check === 'E2')).toHaveLength(key.sizes.E2);
    expect(Object.values(key.key).filter((k) => (k as { decoy?: boolean }).decoy)).toHaveLength(key.decoys);
    expect(Object.keys(key.key).length).toBe(items.items.length + after.items.length);
    const transcripts = JSON.parse(readFileSync(path.join(out, 'transcripts.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(transcripts).every((k) => /^T\d{3}$/.test(k))).toBe(true);
    // the marker sees the WHOLE transcript, the experiencer's passages (S2 spans) marked: the interviewer's question is there, outside the markers
    expect(Object.values(transcripts).every((t) => t.includes('Tell us what happened to you that night please') && t.includes('<<') && t.includes('>>'))).toBe(true);
    expect(Object.values(transcripts).every((t) => !/<<[^>]*Tell us what happened/.test(t))).toBe(true);
    // deterministic: a second build is byte-identical
    const out2 = scratch('mark');
    await marking(['--build', '--run-id', RUN, '--out', out2], { db: s.w.f.db, log: s.log });
    for (const f of ['items.json', 'items-after.json', 'key.json']) expect(readFileSync(path.join(out2, f), 'utf8')).toBe(readFileSync(path.join(out, f), 'utf8'));
    // --score: every E1 item marked "yes" confirms the model
    const marks = items.items.filter((i: { check: string }) => i.check === 'E1').map((i: { id: string }) => ({ item: i.id, marker_id: 'm', marker_role: 'ai_marker', answer: 'yes' }));
    const mf = path.join(out, 'marks.json');
    writeFileSync(mf, JSON.stringify(marks));
    const lines: string[] = [];
    await marking(['--score', '--run-id', RUN, '--out', out, '--marks', mf], { db: s.w.f.db, log: (l) => lines.push(l) });
    expect(lines.join('\n')).toMatch(new RegExp(`E1 .*: ${marks.length}/${marks.length} confirmed = 100.0%`));
    expect(lines.join('\n')).toMatch(/E2 .*: 0\/0 confirmed/);
  });
  it('refuses two actions or none, and --score without a marks file', async () => {
    const s = await stored();
    await expect(marking(['--run-id', RUN], { db: s.w.f.db, log: s.log })).rejects.toThrow(/exactly one/);
    await expect(marking(['--build', '--score', '--run-id', RUN], { db: s.w.f.db, log: s.log })).rejects.toThrow(/exactly one/);
    await expect(marking(['--score', '--run-id', RUN], { db: s.w.f.db, log: s.log })).rejects.toThrow(/--marks/);
  });
});

describe('writing outside out/ is refused', () => {
  it('--out must lie inside scripts/retelling-study/out/ (also through .. and through a link)', async () => {
    const s = await stored();
    const outside = mkdtempSync(path.join(os.tmpdir(), 'rt-el-outside-'));
    for (const bad of [outside, path.join(OUT_ROOT, '..', 'el-elsewhere'), OUT_ROOT, path.join(OUT_ROOT, 'x', '..', '..', 'y'), '/tmp/rt-el-never']) {
      await expect(analyze(['--run-id', RUN, '--out', bad], { db: s.w.f.db, log: s.log })).rejects.toThrow(/outside .*gitignored folder/);
      await expect(marking(['--build', '--run-id', RUN, '--out', bad], { db: s.w.f.db, log: s.log })).rejects.toThrow(/outside .*gitignored folder/);
      await expect(marking(['--score', '--run-id', RUN, '--out', bad, '--marks', 'x'], { db: s.w.f.db, log: s.log })).rejects.toThrow(/outside .*gitignored folder/);
    }
    const link = path.join(scratch('link'), 'out-link');
    symlinkSync(outside, link);
    await expect(analyze(['--run-id', RUN, '--out', path.join(link, 'sub')], { db: s.w.f.db, log: s.log })).rejects.toThrow(/outside/);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('a whole-transcript run: interviewer words and the marker\'s view', () => {
  const ASKED = answerJson([
    { code: 'G14', status: 'described', quote: 'Tell us what happened to you that night please', asked: false },
    { code: 'G12', status: 'described', quote: 'Then I floated above my body and saw them working on me', asked: false },
  ]);
  it('the default pilot input is whole; an E1 quote that is the interviewer\'s is flagged mechanically (key only) and counted when scored', async () => {
    const s = await stored({ input: 'whole', answer: ASKED });
    const out = scratch('whole');
    await marking(['--build', '--run-id', RUN, '--out', out], { db: s.w.f.db, log: s.log });
    const key = JSON.parse(readFileSync(path.join(out, 'key.json'), 'utf8')).key as Record<string, { check: string; code: string; in_experiencer_span: boolean | null }>;
    const e1 = Object.entries(key).filter(([, k]) => k.check === 'E1');
    expect(e1.filter(([, k]) => k.code === 'G14').every(([, k]) => k.in_experiencer_span === false)).toBe(true);
    expect(e1.filter(([, k]) => k.code === 'G12').every(([, k]) => k.in_experiencer_span === true)).toBe(true);
    const items = readFileSync(path.join(out, 'items.json'), 'utf8');
    expect(items).not.toMatch(/in_experiencer_span/);                              // the marker is not told
    const parsed = JSON.parse(items);
    const g14 = parsed.items.find((i: { check: string; code: string }) => i.check === 'E1' && i.code === 'G14');
    expect(g14.before + ' ' + g14.quote + ' ' + g14.after).toMatch(/Tell us what happened to you that night please/);
    const marks = parsed.items.filter((i: { check: string }) => i.check === 'E1').map((i: { id: string; code: string }) => ({ item: i.id, marker_id: 'm', marker_role: 'ai_marker', answer: i.code === 'G14' ? 'no' : 'yes' }));
    const mf = path.join(out, 'marks.json');
    writeFileSync(mf, JSON.stringify(marks));
    const lines: string[] = [];
    await marking(['--score', '--run-id', RUN, '--out', out, '--marks', mf], { db: s.w.f.db, log: (l) => lines.push(l) });
    const n = e1.length, outside = e1.filter(([, k]) => k.in_experiencer_span === false).length;
    expect(lines.join('\n')).toContain(`E1 quotes outside the experiencer's S2 spans (mechanical, host or interviewer words): ${outside} of ${n}`);
    expect(outside).toBeGreaterThan(0);
  });
  it('--score refuses a marks file with a duplicate, an unknown item or a bad E4 reading', async () => {
    const s = await stored();
    const out = scratch('refuse');
    await marking(['--build', '--run-id', RUN, '--out', out], { db: s.w.f.db, log: s.log });
    const items = JSON.parse(readFileSync(path.join(out, 'items.json'), 'utf8')).items as Array<{ id: string; check: string }>;
    const id = items.find((i) => i.check === 'E1')!.id;
    const e4 = items.find((i) => i.check === 'E4')!.id;
    const run = async (marks: unknown[]) => { const f = path.join(out, 'm.json'); writeFileSync(f, JSON.stringify(marks)); await marking(['--score', '--run-id', RUN, '--out', out, '--marks', f], { db: s.w.f.db, log: s.log }); };
    const m = (over: Record<string, unknown>) => ({ item: id, marker_id: 'm', marker_role: 'ai_marker', answer: 'yes', ...over });
    await expect(run([m({}), m({})])).rejects.toThrow(/second mark by ai_marker/);
    await expect(run([m({ item: 'E1-999' })])).rejects.toThrow(/unknown item id/);
    await expect(run([m({ marker_role: 'boss' })])).rejects.toThrow(/unknown marker_role/);
    await expect(run([m({ item: e4, answer: 'cause + age', fields: { f01: 'car crash', f02: '30' } })])).rejects.toThrow(/not in the cause list/);
  });
});

describe('el/marking.ts --build --s2-run must be the elements run\'s own world', () => {
  const S2 = 'rt-s2-pilot-20261207';
  const s2Row = (t: Awaited<ReturnType<typeof stored>>) => t.w.f.tables.rt_runs.find((r) => r.id === S2)!;
  it('refuses an S2 run of another snapshot or another mode, naming both', async () => {
    const s = await stored();
    const row = s2Row(s) as { params: Record<string, unknown> };
    const snap = row.params.snapshot_run_id;
    row.params = { ...row.params, snapshot_run_id: 'rt-snapshot-other' };
    await expect(marking(['--build', '--run-id', RUN, '--s2-run', S2, '--out', scratch('snap')], { db: s.w.f.db, log: s.log })).rejects.toThrow(/used snapshot rt-snapshot-other, but rt-el-pilot-20261211 used snapshot/);
    row.params = { ...row.params, snapshot_run_id: snap, mode: 'full' };
    await expect(marking(['--build', '--run-id', RUN, '--s2-run', S2, '--out', scratch('mode')], { db: s.w.f.db, log: s.log })).rejects.toThrow(/is mode full, but rt-el-pilot-20261211 is mode pilot/);
  });
  it('accepts the matching S2 run, and takes the span rule the S2 run records when it records one', async () => {
    const s = await stored();
    const out = scratch('rule');
    await marking(['--build', '--run-id', RUN, '--s2-run', S2, '--out', out], { db: s.w.f.db, log: s.log });
    expect(s.logs.join('\n')).toMatch(/span rule tiled-v1/);              // the S2 stage records none: the rule the elements run was planned with
    const row = s2Row(s) as { params: Record<string, unknown> };
    row.params = { ...row.params, span_rule: 'valid-quotes-v1' };
    await marking(['--build', '--run-id', RUN, '--s2-run', S2, '--out', scratch('rule2')], { db: s.w.f.db, log: s.log });
    expect(s.logs.join('\n')).toMatch(/span rule valid-quotes-v1/);
    row.params = { ...row.params, span_rule: 'nonsense' };
    await expect(marking(['--build', '--run-id', RUN, '--s2-run', S2, '--out', scratch('rule3')], { db: s.w.f.db, log: s.log })).rejects.toThrow(/span_rule is unknown/);
  });
});
