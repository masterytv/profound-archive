/**
 * The analysis and marking command lines on a stored run of the in-memory database: read-only (no insert, no update), aggregates only in the
 * report, no model answer in the blind items, the key kept in its own file, and scoring of a marks file. Outputs go to a temp folder.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { main as analyze } from '../el/analyze';
import { main as marking } from '../el/marking';
import { planElements } from '../el/stage';
import { MODEL, ENV, SHAFILE, worldUpToS3, ASK, NDE } from './v3-world';
import { answerJson } from './el-world';

const RUN = 'rt-el-pilot-20261211';
const GOOD = answerJson([
  { code: 'G12', status: 'described', quote: 'Then I floated above my body and saw them working on me', asked: false },
  { code: 'X01', status: 'described', quote: 'I went through a tunnel toward a bright light', asked: true },
  { code: 'F01', status: 'described', quote: 'the accident happened on a rainy night in March', asked: false, value: 'accident' },
]);

async function stored() {
  const w = await worldUpToS3(() => { throw new Error('no align request expected'); });
  const prev = w.client.answer;
  w.client.answer = (id, user) => (id.includes('_el_') ? GOOD : prev(id, user));
  const p = await planElements(w.ctx, { mode: 'pilot', runId: RUN, env: { ...ENV, RT_MODEL_ELEMENTS: MODEL }, pilotShaFile: SHAFILE, s2RunId: 'rt-s2-pilot-20261207' });
  expect(await w.cycle(p.def, p.params)).toBe('completed');
  const logs: string[] = [];
  return { w, logs, log: (l: string) => logs.push(l), writes: () => w.f.ops.filter((o) => o.op !== 'select').length };
}

describe('el/analyze.ts', () => {
  it('writes an aggregate report and figures, reads only, and shows nothing of any telling', async () => {
    const s = await stored();
    const out = mkdtempSync(path.join(os.tmpdir(), 'rt-el-out-'));
    const before = s.writes();
    await analyze(['--run-id', RUN, '--out', out, '--resamples', '100'], { db: s.w.f.db, log: s.log });
    expect(s.writes()).toBe(before);
    const md = readFileSync(path.join(out, 'REPORT.md'), 'utf8');
    const fig = JSON.parse(readFileSync(path.join(out, 'figures.json'), 'utf8'));
    expect(fig).toMatchObject({ run_id: RUN, resamples: 100, bootstrap_seed: 'rt-el-bootstrap-v1' });
    expect(fig.analysis.flow).toMatchObject({ tellings: 5, withAnswer: 5 });
    expect(md).toContain('not shown (fewer than 5 people)');               // 2 people in this world: every cell is suppressed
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
    const out = mkdtempSync(path.join(os.tmpdir(), 'rt-el-mark-'));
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
    expect(itemsText).not.toMatch(/"(a[12]|c[123])"|P000\d|accident"/);
    expect(Object.keys(key.key).length).toBe(items.items.length + after.items.length);
    const transcripts = JSON.parse(readFileSync(path.join(out, 'transcripts.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(transcripts).every((k) => /^T\d{3}$/.test(k))).toBe(true);
    expect(Object.values(transcripts).every((t) => !t.includes('Tell us what happened to you'))).toBe(true);       // the experiencer-only text the model saw
    // deterministic: a second build is byte-identical
    const out2 = mkdtempSync(path.join(os.tmpdir(), 'rt-el-mark-'));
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
