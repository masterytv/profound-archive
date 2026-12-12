/**
 * The elements stage end to end on the in-memory database (the constraint mirror of rt_elements runs on every insert) with a fake Anthropic
 * client: no network, no real database, no migration. Plan (pilot, with and without an S2 run), the requests it builds, storage, retries and
 * the allowance, the marker row, resuming, and the read-only loader and analysis on the result.
 */
import { describe, expect, it } from 'vitest';
import { ELEMENTS } from '../lib/config';
import { estimateRun, fetchRun, recordEstimate, submitRun, collectRun } from '../lib/engine';
import { loadStagePrompt } from '../lib/rt-prompts';
import { rtInsert } from '../lib/supabase';
import { ELEMENT_CODES } from '../el/checklist';
import { analyse } from '../el/analyze-logic';
import { loadRun, experiencerWords, tellingsOf } from '../el/load';
import { applyS2, elementsFromRun, elementsTableExists, makeElementsStage, planElements, shownInput, type ElPlan } from '../el/stage';
import { stageParams } from '../lib/stage-common';
import { INPUT_TYPE_LINE } from '../el/logic';
import { classifyTelling } from '../s2/logic';
import { requireUpstream, s3FromRun } from '../s3/stage';
import { buildCards } from '../s6/s3-cards';
import { buildAudit } from '../s8b/build-audit';
import { planS4 } from '../s4/stage';
import { ENV, MODEL, SHAFILE, worldUpToS3, type Answerer } from './v3-world';
import { answerJson, type Item } from './el-world';
import type { StoredSegment } from '../s2/logic';

const S2_ID = 'rt-s2-pilot-20261207';
const EL_ENV = { ...ENV, RT_MODEL_ELEMENTS: MODEL };
/** Three quotes that are not in the text: at the retry threshold (RETRY.minFaultyElements), so the answer is asked again. */
const BAD: Item[] = [
  { code: 'G08', status: 'described', quote: 'a dazzling golden light filled the entire room', asked: false },
  { code: 'G09', status: 'described', quote: 'every colour was sharper than any colour on earth', asked: false },
  { code: 'G06', status: 'described', quote: 'pure joy washed over all of me at once', asked: false },
];
/** One quote that is not in the text: below the threshold, so the answer is kept and only that item is invalid. */
const ONE_BAD: Item[] = [BAD[0]];
const GOOD: Item[] = [
  { code: 'G12', status: 'described', quote: 'Then I floated above my body and saw them working on me', asked: false },
  { code: 'X01', status: 'described', quote: 'I went through a tunnel toward a bright light', asked: true },
  { code: 'G05', status: 'described', quote: 'a bright light and felt peace', asked: false },
  { code: 'F01', status: 'described', quote: 'the accident happened on a rainy night in March', asked: false, value: 'accident' },
];
const INTERVIEWER_ONLY: Item[] = [{ code: 'G14', status: 'described', quote: 'Tell us what happened to you that night please', asked: false }];

/** Who gets what: `by(video, attempt)`; default is the good answer. */
type Pick = (video: string, attempt: number) => Item[] | string;
async function elWorld(pick: Pick) {
  const w = await worldUpToS3(() => { throw new Error('no align request expected'); });
  const prev = w.client.answer;
  w.client.answer = (id, user) => {
    const m = /_([abc]\d)_el_(\d+)$/.exec(id);
    if (!m) return prev(id, user);
    const r = pick(m[1], Number(m[2]));
    return typeof r === 'string' ? r : answerJson(r);
  };
  const plan = async (runId: string, s2RunId: string | undefined) => (s2RunId ? planElements(w.ctx, { mode: 'pilot', runId, env: EL_ENV, pilotShaFile: SHAFILE, s2RunId, input: 'experiencer' }) : wholePlan(runId));
  /** The plan of a run with no S2 run (every telling shown whole): built directly, the cohort builder needs a real S1 run (see README). */
  const wholePlan = (runId: string) => {
    const people = [{ person_code: 'P0001', group: '2' as const, videos: ['a1', 'a2', 'a3'] }, { person_code: 'P0003', group: '3-5' as const, videos: ['c1', 'c2', 'c3'] }];
    const prompt = loadStagePrompt(ELEMENTS.promptName, ELEMENTS.promptVersion);
    const plan: ElPlan = { s2_run_id: null, span_rule: 'S2_ONLY' as never, people, s2_videos: [] };
    const def = makeElementsStage({ db: w.f.db, runId, model: MODEL, prompt, snapshotRunId: w.snap[0] ? 'rt-s0-20261207' : '', snapshotRows: w.snap, plan });
    const params = stageParams({ stage: ELEMENTS.stage, mode: 'pilot', prompt, maxTokens: ELEMENTS.maxTokens, effort: ELEMENTS.effort, snapshotRunId: 'rt-s0-20261207', s1RunId: 'rt-s1-20261207', plan, extra: { model_env: ELEMENTS.modelEnv, elements: { kind: 'nde-elements-v1' }, output_model: { id: ELEMENTS.outputModelId, flat_expected_output_tokens: ELEMENTS.expectedOutput } } });
    return { def, params, snapshotRunId: 'rt-s0-20261207', notes: [] as string[] };
  };
  return { ...w, plan };
}
const sent = (w: Awaited<ReturnType<typeof elWorld>>, runId: string) => w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${runId}_`));
const rowsOf = (w: Awaited<ReturnType<typeof elWorld>>, runId: string) => (w.f.tables.rt_elements ?? []).filter((r) => r.run_id === runId);

describe('plan', () => {
  it('pilot with an S2 run: the experiencer-only input for tellings S2 covers, S2 exclusions applied, a stage-S3 run row marked elements', async () => {
    const w = await elWorld(() => GOOD);
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(p.def.keys).toEqual(['a1', 'a2', 'c1', 'c2', 'c3']);          // a3 and b1 are narrated readings; P0002 is left with one telling
    expect(p.def.stage).toBe('S3');
    expect(p.def.passTag).toBe('el');
    expect(p.def.model).toBe(MODEL);
    expect(p.params).toMatchObject({ stage: 'S3', mode: 'pilot', model_env: 'RT_MODEL_ELEMENTS', elements: { kind: 'nde-elements-v1', input_kinds: { experiencer: 5, whole: 0 } } });
    expect((p.params.elements as { checklist: string[] }).checklist).toEqual([...ELEMENT_CODES]);
    expect(p.def.inputKind('a1')).toBe('experiencer');
    expect(p.notes.join('\n')).toMatch(/5 tellings to ask/);
  });
  it('the default input is the whole transcript: with an S2 run the sample and exclusions are S2\'s (the same tellings), but every telling is shown whole', async () => {
    const w = await elWorld(() => GOOD);
    const p = await planElements(w.ctx, { mode: 'pilot', runId: 'rt-el-pilot-20261211', env: EL_ENV, pilotShaFile: SHAFILE, s2RunId: S2_ID });
    expect(p.def.keys).toEqual(['a1', 'a2', 'c1', 'c2', 'c3']);
    expect(p.def.inputKind('a1')).toBe('whole');
    expect(p.params).toMatchObject({ elements: { input: 'whole', input_kinds: { experiencer: 0, whole: 5 } } });
    expect((p.params.plan as { s2_run_id: string; s2_videos: string[] })).toMatchObject({ s2_run_id: S2_ID, s2_videos: [] });
    await expect(planElements(w.ctx, { mode: 'pilot', runId: 'x', env: EL_ENV, pilotShaFile: SHAFILE, input: 'experiencer' })).rejects.toThrow(/needs an S2 run/);
  });
  it('without an S2 run every telling is shown whole', async () => {
    const w = await elWorld(() => GOOD);
    const p = await w.plan('rt-el-pilot-whole', undefined);
    expect(p.def.inputKind('a1')).toBe('whole');
    expect(p.def.keys).toEqual(['a1', 'a2', 'a3', 'c1', 'c2', 'c3']);
  });
  it('refuses a missing model env, an S2 run that is not the pilot one, and a pilot elements run without the sha record', async () => {
    const w = await elWorld(() => GOOD);
    await expect(planElements(w.ctx, { mode: 'pilot', runId: 'x', env: ENV, pilotShaFile: SHAFILE })).rejects.toThrow(/RT_MODEL_ELEMENTS/);
    await expect(planElements(w.ctx, { mode: 'pilot', runId: 'x', env: EL_ENV, pilotShaFile: SHAFILE, s2RunId: 'rt-s2-nope' })).rejects.toThrow(/not recorded/);
    await expect(planElements(w.ctx, { mode: 'pilot', runId: 'x', env: EL_ENV, pilotShaFile: SHAFILE, s2RunId: 'rt-s0-20261207' })).rejects.toThrow(/not S2/);
    // the mode of the S2 run must be the elements run's mode in BOTH modes (marking refuses a mismatch too, but only after the money is spent)
    await expect(planElements(w.ctx, { mode: 'full', runId: 'x', env: EL_ENV, s2RunId: S2_ID })).rejects.toThrow(/a full elements run reads a full S2 run; .* is mode pilot/);
  });
  it('applyS2 is pure: pilot mode drops S2-excluded tellings and people left with one; full mode excludes nothing', () => {
    const seg = (speaker: string, type: string): StoredSegment => ({ video_id: 'x', attempt: 1, seq: 1, id: 1, speaker: speaker as never, segment_type: type as never, event_id: null, start_quote: 'a b c d e', end_quote: 'f g h i j', start_norm_offset: 0, end_norm_offset: 10, target_person_confident: true, valid: true, error: null });
    const usable = [seg('EXPERIENCER', 'NDE')];
    expect(classifyTelling(usable)).toBeNull();
    const people = [{ person_code: 'P1', group: '2' as const, videos: ['u1', 'u2'] }, { person_code: 'P2', group: '2' as const, videos: ['n1', 'u3'] }];
    const segs = new Map<string, StoredSegment[]>([['u1', usable], ['u2', usable], ['u3', usable], ['n1', [seg('INTERVIEWER', 'NDE')]]]);
    const pilot = applyS2(people, segs, 'pilot');
    expect(pilot.people.map((p) => p.person_code)).toEqual(['P1']);
    expect(pilot.s2Videos).toEqual(['u1', 'u2']);
    const full = applyS2(people, segs, 'full');
    expect(full.people).toHaveLength(2);
    expect(full.s2Videos).toEqual(['u1', 'u2', 'u3']);                  // n1 is not usable for S2 but is still asked: shown whole
  });
  it('shownInput: experiencer-only text and spans for an S2 telling, the whole text otherwise', () => {
    const plan: ElPlan = { s2_run_id: 'r', span_rule: 'S2_ONLY' as never, people: [], s2_videos: [] };
    expect(shownInput(plan, 'v', 'hello there world', new Map())).toEqual({ kind: 'whole', shown: 'hello there world', spans: null });
    expect(() => shownInput({ ...plan, s2_videos: ['v'] }, 'v', 'hello there world', new Map())).toThrow(/no experiencer span/);
  });
});

describe('estimate, run, store', () => {
  it('sends one request per telling with the right input and no sampling parameters, and stores answers the constraint mirror accepts', async () => {
    const w = await elWorld(() => GOOD);
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(await w.cycle(p.def, p.params)).toBe('completed');
    const reqs = sent(w, 'rt-el-pilot-20261211').filter((q) => q.custom_id.endsWith('_1'));
    expect(reqs.map((q) => q.custom_id).sort()).toEqual(['a1', 'a2', 'c1', 'c2', 'c3'].map((v) => `rt-el-pilot-20261211_${v}_el_1`));
    const prompt = loadStagePrompt(ELEMENTS.promptName, ELEMENTS.promptVersion);
    for (const q of reqs) {
      const u = String(q.params.messages[0].content);
      expect(u.split('\n')[0]).toBe(INPUT_TYPE_LINE.experiencer);
      expect(u).not.toContain('Tell us what happened to you');           // the interviewer's words are not shown
      expect(u).toContain('The doctors said my heart stopped on the table');
      expect(q.params.model).toBe(MODEL);
      expect(JSON.stringify(q.params.system)).toContain(JSON.stringify(prompt.system).slice(1, 200));
      expect(q.params.output_config.format.schema).toEqual(prompt.schema);
      for (const k of ['temperature', 'top_p', 'top_k']) expect(Object.keys(q.params)).not.toContain(k);
      expect(q.custom_id.length).toBeLessThanOrEqual(64);
    }
    const rows = rowsOf(w, 'rt-el-pilot-20261211');
    expect(rows).toHaveLength(5 * (1 + ELEMENT_CODES.length));
    expect(rows.filter((r) => r.row_kind === 'answer').every((r) => r.valid === true && r.input_kind === 'experiencer')).toBe(true);
    expect(rows.find((r) => r.video_id === 'a1' && r.item_code === 'X01')).toMatchObject({ status: 'described', asked: true, quote_verified: true, valid: true });
    expect(rows.every((r) => r.model === MODEL && r.prompt_hash === prompt.sha256)).toBe(true);
    const run = (await fetchRun(w.f.db, 'rt-el-pilot-20261211'))!;
    expect(run).toMatchObject({ stage: 'S3', status: 'completed' });
    expect(run.params.model_env).toBe('RT_MODEL_ELEMENTS');
    expect(w.f.tables.rt_prompts.some((x) => x.sha256 === prompt.sha256 && x.name === 'elements')).toBe(true);
  });

  it('a quote that is not in the experiencer words is asked again; a good second answer is the one used', async () => {
    const w = await elWorld((video, attempt) => (video === 'a2' && attempt === 1 ? BAD : GOOD));
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(await w.cycle(p.def, p.params)).toBe('completed');
    const a2 = rowsOf(w, 'rt-el-pilot-20261211').filter((r) => r.video_id === 'a2');
    expect(a2.filter((r) => r.row_kind === 'answer' && r.seq === 0).map((r) => [r.attempt, r.valid, r.error])).toEqual([[1, false, 'elements_faulty:3'], [2, true, null]]);
    expect(a2.find((r) => r.attempt === 1 && r.item_code === 'G08')).toMatchObject({ valid: false, quote_verified: false, error: 'quote_not_found' });
    expect(a2.filter((r) => r.row_kind === 'answer' && r.seq === 1)).toHaveLength(0);
    const l = await loadRun(w.f.db, 'rt-el-pilot-20261211');
    const fa = l.rows.get('a2')!;
    expect(Math.max(...fa.map((r) => r.attempt))).toBe(2);
  });

  it('one quote that is not in the text is not asked again: the answer is kept and only that item is left out', async () => {
    const w = await elWorld((video) => (video === 'a2' ? ONE_BAD.concat(GOOD) : GOOD));
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(await w.cycle(p.def, p.params)).toBe('completed');
    const a2 = rowsOf(w, 'rt-el-pilot-20261211').filter((r) => r.video_id === 'a2');
    expect(a2.filter((r) => r.row_kind === 'answer').map((r) => [r.attempt, r.seq, r.valid, r.error])).toEqual([[1, 0, true, null]]);
    expect(sent(w, 'rt-el-pilot-20261211').filter((q) => q.custom_id.includes('_a2_'))).toHaveLength(1);
    const l = await loadRun(w.f.db, 'rt-el-pilot-20261211');
    const fa = tellingsOf(l, await experiencerWords(l)).find((t) => t.video_id === 'a2')!.answer!;
    expect(fa.ok && fa.faulty).toBe(1);
    expect(fa.ok && fa.elements.get('G08')!.valid).toBe(false);
    expect(fa.ok && fa.elements.get('G12')!.valid).toBe(true);
  });

  it('the interviewer\'s words are accepted in a whole-transcript run and refused in an experiencer-only one', async () => {
    const wx = await elWorld(() => INTERVIEWER_ONLY.concat(GOOD));
    const px = await wx.plan('rt-el-pilot-20261211', S2_ID);
    await wx.cycle(px.def, px.params);
    const bad = rowsOf(wx, 'rt-el-pilot-20261211').filter((r) => r.item_code === 'G14' && r.video_id === 'a1');
    expect(bad[0]).toMatchObject({ valid: false, error: 'quote_not_in_experiencer_segment' });
    const ww = await elWorld(() => INTERVIEWER_ONLY.concat(GOOD));
    const pw = await ww.plan('rt-el-pilot-whole', undefined);
    await ww.cycle(pw.def, pw.params);
    const ok = rowsOf(ww, 'rt-el-pilot-whole').filter((r) => r.item_code === 'G14' && r.video_id === 'a1');
    expect(ok[0]).toMatchObject({ valid: true, quote_verified: true });
    expect(rowsOf(ww, 'rt-el-pilot-whole').find((r) => r.row_kind === 'answer')).toMatchObject({ input_kind: 'whole' });
    const u = String(sent(ww, 'rt-el-pilot-whole')[0].params.messages[0].content);
    expect(u.split('\n')[0]).toBe(INPUT_TYPE_LINE.whole);
    expect(u).toContain('Tell us what happened to you');
  });

  it('a telling that is always faulty is retried inside the allowance up to the attempt limit and then kept as it is, flagged', async () => {
    const w = await elWorld((video) => (video === 'c1' ? BAD : GOOD));
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(await w.cycle(p.def, p.params)).toBe('completed');
    const c1 = rowsOf(w, 'rt-el-pilot-20261211').filter((r) => r.video_id === 'c1' && r.row_kind === 'answer' && r.seq === 0);
    expect(c1.map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(c1.every((r) => r.valid === false && String(r.error).startsWith('elements_faulty'))).toBe(true);
    const l = await loadRun(w.f.db, 'rt-el-pilot-20261211');
    const words = await experiencerWords(l);
    const a = analyse(tellingsOf(l, words), { resamples: 10 });
    expect(a.flow.withAnswer).toBe(5);
    expect(a.flow.items).toBeNull();                                     // 2 people: the element-level totals are not shown
    const c1Answer = tellingsOf(l, words).find((t) => t.video_id === 'c1')!.answer!;
    expect(c1Answer.ok && c1Answer.faulty).toBe(3);                      // the faulty elements of c1 are left out of the pairs, not counted either way
  });

  it('when two tellings fail and the allowance (10% of 5 requests, rounded up = 1) covers one, the other gets a "not retried" marker, written once', async () => {
    const w = await elWorld((video, attempt) => ((video === 'a2' || video === 'c1') && attempt === 1 ? BAD : GOOD));
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(await w.cycle(p.def, p.params)).toBe('completed');
    const rows = rowsOf(w, 'rt-el-pilot-20261211');
    const markers = rows.filter((r) => r.row_kind === 'answer' && r.seq === 1);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({ valid: false, attempt: 1 });
    expect(String(markers[0].error)).toMatch(/allowance/i);
    const retried = rows.filter((r) => r.row_kind === 'answer' && r.seq === 0 && r.attempt === 2).map((r) => r.video_id);
    expect(retried).toHaveLength(1);
    expect(retried[0]).not.toBe(markers[0].video_id);
    // idempotent: marking again writes nothing
    const run = (await fetchRun(w.f.db, 'rt-el-pilot-20261211'))!;
    const def = await elementsFromRun(w.ctx, run, { requireTable: true });
    const before = (w.f.tables.rt_elements ?? []).length;
    await def.markNotRetried!({ key: String(markers[0].video_id), attempt: 1, rawId: Number(markers[0].raw_response_id), modelVersion: null, reason: 'retry_allowance_exhausted' });
    expect((w.f.tables.rt_elements ?? []).length).toBe(before);
    // retryableAnswers: the marked answer is not offered again (the retried one's attempt 1 is listed, but the engine only looks at a telling's latest attempt)
    const again = await def.retryableAnswers!();
    expect(again.map((x) => x.key)).toEqual(retried);
    expect(again.every((x) => x.attempt === 1)).toBe(true);
  });

  it('an unparseable answer is stored as one failure row and asked again; a good second answer is the one used', async () => {
    const w = await elWorld((video, attempt) => (video === 'c2' && attempt === 1 ? '{"elements": [' : GOOD));
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(await w.cycle(p.def, p.params)).toBe('completed');
    const rows = rowsOf(w, 'rt-el-pilot-20261211').filter((r) => r.video_id === 'c2');
    const answers = rows.filter((r) => r.row_kind === 'answer' && r.seq === 0);
    expect(answers.map((r) => [r.attempt, r.valid, r.error])).toEqual([[1, false, 'json_parse_error'], [2, true, null]]);
    expect(rows.filter((r) => r.attempt === 1 && r.row_kind === 'element')).toHaveLength(0);
  });

  it('an answer cut off at max_tokens is asked again at a higher cap by the engine', async () => {
    const w = await elWorld((video, attempt) => (video === 'c3' && attempt === 1 ? '<<truncated>>{"elements": [' : GOOD));
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(await w.cycle(p.def, p.params)).toBe('completed');
    const answers = rowsOf(w, 'rt-el-pilot-20261211').filter((r) => r.video_id === 'c3' && r.row_kind === 'answer' && r.seq === 0);
    expect(answers.at(-1)).toMatchObject({ valid: true, error: null });
    expect(answers.at(-1)!.attempt).toBeGreaterThan(1);
    const c3 = sent(w, 'rt-el-pilot-20261211').filter((q) => q.custom_id.includes('_c3_el_'));
    expect(c3.length).toBeGreaterThan(1);
    expect(Number(c3.at(-1)!.params.max_tokens)).toBeGreaterThan(Number(c3[0].params.max_tokens));
  });
});

describe('storage gate and the read-only side', () => {
  it('estimate needs no table; submit and resume refuse while rt_elements does not exist (nothing sent)', async () => {
    const w = await elWorld(() => GOOD);
    w.f.missing.add('rt_elements');
    expect(await elementsTableExists(w.f.db)).toBe(false);
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    const client = w.client.asClient();
    const out = await estimateRun(w.ctx, p.def, { client, dryRun: false, budgetUsd: 5 });
    await recordEstimate(w.ctx, { def: p.def, scope: 'pilot', snapshotRunId: p.snapshotRunId, params: p.params, outcome: out, budgetUsd: 5, script: 't', gitSha: null });
    const run = (await fetchRun(w.f.db, 'rt-el-pilot-20261211'))!;
    await expect(elementsFromRun(w.ctx, run, { requireTable: true })).rejects.toThrow(/apply supabase\/migrations\/20261211_001_retelling_elements.sql/);
    expect(w.client.created.filter((b) => b.requests.some((r) => r.custom_id.startsWith('rt-el-')))).toHaveLength(0);
    w.f.missing.delete('rt_elements');
    expect(await elementsTableExists(w.f.db)).toBe(true);
    const def = await elementsFromRun(w.ctx, run, { requireTable: true });
    await submitRun(w.ctx, def, run, { budgetUsd: 5 });
    expect((await collectRun(w.ctx, def, (await fetchRun(w.f.db, def.runId))!, { noWait: false })).status).toBe('completed');
  });

  it('the loader is read-only and the analysis runs on the stored run', async () => {
    const w = await elWorld(() => GOOD);
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    await w.cycle(p.def, p.params);
    const before = w.f.ops.filter((o) => o.op !== 'select').length;
    const l = await loadRun(w.f.db, 'rt-el-pilot-20261211');
    const words = await experiencerWords(l);
    expect([...words.keys()].sort()).toEqual(['a1', 'a2', 'c1', 'c2', 'c3']);
    const t = tellingsOf(l, words);
    expect(t).toHaveLength(5);
    expect(t.every((x) => x.answer && x.answer.ok)).toBe(true);
    const a = analyse(t, { resamples: 20 });
    expect(a.flow).toMatchObject({ tellings: 5, withAnswer: 5, people: 2, pairs: { consecutive: 3, first_last: 1 } });
    expect(w.f.ops.filter((o) => o.op !== 'select').length).toBe(before);
    await expect(rtInsert(l.db, 'rt_elements', [{ run_id: 'x' }])).rejects.toThrow();    // the read-only client cannot write
  });

  it('refuses an incomplete run unless asked, and a run that is not an elements run', async () => {
    const w = await elWorld(() => GOOD);
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    const out = await estimateRun(w.ctx, p.def, { client: w.client.asClient(), dryRun: false, budgetUsd: 5 });
    await recordEstimate(w.ctx, { def: p.def, scope: 'pilot', snapshotRunId: p.snapshotRunId, params: p.params, outcome: out, budgetUsd: 5, script: 't', gitSha: null });
    await expect(loadRun(w.f.db, 'rt-el-pilot-20261211')).rejects.toThrow(/not "completed"/);
    await expect(loadRun(w.f.db, S2_ID, { allowIncomplete: true })).rejects.toThrow(/not an elements run/);
    await expect(loadRun(w.f.db, 'nope')).rejects.toThrow(/no rt_runs row/);
  });
});

describe('an elements run is never taken for an S3 run', () => {
  it('requireUpstream, s3FromRun, the S3 cards and the S4 plan refuse a run marked params.elements (it has stage S3 by name only)', async () => {
    const w = await elWorld(() => GOOD);
    const p = await w.plan('rt-el-pilot-20261211', S2_ID);
    expect(await w.cycle(p.def, p.params)).toBe('completed');
    const run = (await fetchRun(w.f.db, 'rt-el-pilot-20261211'))!;
    expect(run.stage).toBe('S3');
    await expect(requireUpstream(w.ctx, run.id, 'S3', 'pilot')).rejects.toThrow(/NDE elements run/);
    await expect(s3FromRun(w.ctx, run)).rejects.toThrow(/NDE elements run/);
    await expect(buildCards(w.f.db, [run.id])).rejects.toThrow(/NDE elements run/);
    await expect(planS4(w.ctx, { mode: 'pilot', s3RunId: run.id, env: ENV, pilotShaFile: SHAFILE } as never)).rejects.toThrow(/NDE elements run/);
    await expect(buildAudit(w.f.db, { s3RunId: run.id, s4RunId: 'x', allowNonFullScope: true } as never)).rejects.toThrow(/NDE elements run/);
    // the real S3 run of the same world is still accepted
    await expect(requireUpstream(w.ctx, w.s3RunId, 'S3', 'pilot')).resolves.toMatchObject({ stage: 'S3' });
  });
});
