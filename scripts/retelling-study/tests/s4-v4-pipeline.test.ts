/**
 * S4 align-v4 end to end on the in-memory database (constraint mirror on every insert) with a fake Anthropic client (no network, no real
 * database): an align-v3 map run for the same-event verdicts, then enrich -> lookup -> code -> contra -> compose, arm E, the recall check
 * (look-up only, compared on the raw head answers), the failure rules, and the command line's refusals and --dry-run (no API call, no write).
 */
import { describe, expect, it } from 'vitest';
import { S4V4 } from '../lib/config';
import { fetchRun } from '../lib/engine';
import { rtInsert } from '../lib/supabase';
import { loadStagePrompt } from '../lib/rt-prompts';
import { main } from '../s4/align-v4';
import { planCompose, planV3Step, recordCompose, writeCompose, V3NoRequests } from '../s4/v3-stage';
import type { StepName } from '../s4/v3-logic';
import { assertBaseV4, composedRunIdV4, planComposeV4, planV4Step, readV4RecallComparison, recordComposeV4, stepRunIdV4, V4NoRequests, v4StepFromRun, writeComposeV4, type V4Step } from '../s4/v4-stage';
import { loadS7 } from '../s7/load';
import { resolveV4Run, v4SupplementaryOf } from '../s4/v3-review';
import { assemble } from '../s7/assemble';
import { alignAnswer, ENV, HAIKU, SHAFILE, worldUpToS3, type Answerer } from './v3-world';
import { buildPilotMarking, isRecallAppend, V4_RECALL_NOT_RUN } from '../s6/build-pilot-marking';
import { parseKey, planImport } from '../s6/import-pilot-marks';
import { S4_V4_SEED } from '../s6/pilot-config';
import { scorePilot, scoreLines, type LatestMark } from '../s6/score-pilot';

const SE = 'rt-v4se';
const BASE = 'rt-v4-t';
const RECALL_SE = 'rt-v4ser';
const RECALL = 'rt-v4-r';
const START_BACK = 'So the accident happened on a rainy night';
const START_NDE = 'The doctors said my heart stopped on the table';
const Q1 = 'the accident happened on a rainy night in March';
const Q2 = 'The doctors said my heart stopped on the table';
const FLOATED = 'Then I floated above my body and saw them working';
const mapYes = JSON.stringify({
  same_event: 'yes', event_quote_a: START_NDE, event_quote_b: START_NDE,
  parts: [{ label: 'the accident', start_quote_a: START_BACK, start_quote_b: START_BACK }, { label: 'heart and tunnel', start_quote_a: START_NDE, start_quote_b: START_NDE }],
});

const idsOf = (user: string, re: RegExp) => [...user.matchAll(re)].map((m) => m[1]);
const ans = (id: string, answer: string, quote: string | null, subtype: string | null = null, bLine: string | null = 'b line') => ({ id, answer, subtype, quote, b_line: answer === 'not_said' || answer === 'not_reached' ? null : bLine });

/**
 * enrich: D3 repeats D2 in every telling; telling c1's answer never parses (enrich_failed). Look-up, by pair index:
 *   p0  D2 contradicts both ways (final by code; contra keeps it)
 *   p1  A's D1 finds a passage no detail covers (a supplementary candidate, decided by the code prompt); D2 same / changed (disagree)
 *   p2  A's D1 not_said, B's not_reached; A's D2 quote is not in the transcript (1 of 2 heads failed: a bad answer, used head by head after
 *       the retries), B's D2 not_said
 *   other pairs: D1 same both ways (final), D2 same / changed MORE_SPECIFIC (to the code prompt)
 * The world's pairs: p0 a1-a2, p1 c1-c2, p2 c2-c3, p3 c1-c3 (c1's enrich fails: passages that land on its details cannot be linked).
 * arm E: as the primary, except p0's B -> A D2 changed (a disagreement the primary's code run never decided: arm_e_undecided).
 */
function v4Answers(armE = false): Answerer {
  return (pass, key, _attempt, user) => {
    switch (pass) {
      case 's4m': return mapYes;
      case 's4a': return alignAnswer(user, []);
      case 's4q': return JSON.stringify({ proposals: [] });
      case 's4n': {
        if (key.startsWith('c1-')) return 'not json';
        const now = user.slice(user.indexOf('Details to rewrite now'));
        return JSON.stringify({ details: idsOf(now, /"id":"(D\d+)"/g).map((id) => ({ id, line: `line of ${id}`, kind: 'fact', corrects: null, same_as: id === 'D3' ? 'D2' : null })) });
      }
      case 's4l': case 's4h': {
        const [p, dir] = [Number(/^p(\d+)-/.exec(key)![1]), key.split('-')[1][0]];
        const ids = idsOf(user.slice(0, user.indexOf('Telling B, transcript')), /"id":"(D\d+)"/g);
        return JSON.stringify({ answers: ids.map((id) => {
          if (id === 'D1') {
            if (p === 1 && dir === 'a') return ans(id, 'same', FLOATED, null, 'floated above the body');
            if (p === 2) return dir === 'a' ? ans(id, 'not_said', Q1) : ans(id, 'not_reached', null);
            return ans(id, 'same', Q1);
          }
          if (p === 0) return armE && dir === 'b' ? ans(id, 'changed', Q2, 'LESS_SPECIFIC') : ans(id, 'contradicts', Q2);
          if (p === 2) return dir === 'a' ? ans(id, 'same', 'words that are nowhere in this transcript at all') : ans(id, 'not_said', Q2);
          return dir === 'a' ? ans(id, 'same', Q2) : ans(id, 'changed', Q2, 'MORE_SPECIFIC');
        }) });
      }
      case 's4o': {
        // pairs listed one by one: a supplementary side (its description is the b_line) is CONSISTENT, anything else SIMILAR
        const listed = [...user.matchAll(/^- (A\d+) and (B\d+)$/gm)].map((m) => [m[1], m[2]]);
        const desc = (id: string) => (new RegExp(`"id":"${id}","description":"([^"]*)"`).exec(user) ?? [])[1] ?? '';
        const used = new Set<string>();
        const pairs: Array<Record<string, unknown>> = [];
        for (const [a, b] of [...listed].sort((x, y) => Number(desc(y[1]).includes('floated')) - Number(desc(x[1]).includes('floated')))) {
          if (used.has(a) || used.has(b)) continue;
          used.add(a); used.add(b);
          pairs.push(desc(b).includes('floated') ? { a_id: a, b_id: b, change_code: 'CONSISTENT', similar_subtype: null } : { a_id: a, b_id: b, change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' });
        }
        return alignAnswer(user, pairs as never);
      }
      case 's4x': return JSON.stringify({ answer: 'keep', similar_subtype: null, reason: 'x' });
      default: throw new Error(`pass ${pass}`);
    }
  };
}

async function runV3(w: Awaited<ReturnType<typeof worldUpToS3>>, base: string, steps: StepName[], o: { recall?: boolean; upstream?: string; env?: Record<string, string>; sampleSize?: number; compose?: boolean }) {
  for (const step of steps) {
    try {
      const p = await planV3Step(w.ctx, { step, mode: 'pilot', base, upstream: step === 'map' ? o.upstream : undefined, recall: o.recall === true, pilotShaFile: SHAFILE, env: o.env ?? ENV, sampleSize: o.sampleSize });
      expect(await w.cycle(p.def, p.params)).toBe('completed');
    } catch (e) { if (!(e instanceof V3NoRequests)) throw e; }
  }
  if (o.compose) { const c = await planCompose(w.ctx, { mode: 'pilot', base, recall: false, env: o.env ?? ENV }); await recordCompose(w.ctx, c, { script: 't', gitSha: null }); await writeCompose(w.ctx, c); }
}

async function runV4(w: Awaited<ReturnType<typeof worldUpToS3>>, base: string, steps: V4Step[], o: { sameEventRun?: string; recall?: boolean; upstream?: string; arm?: 'e'; env?: Record<string, string>; sampleSize?: number }) {
  const skipped: V4Step[] = [];
  for (const [i, step] of steps.entries()) {
    try {
      const p = await planV4Step(w.ctx, { step, mode: 'pilot', base, sameEventRun: i === 0 ? o.sameEventRun : undefined, upstream: o.upstream, recall: o.recall === true, arm: o.arm, pilotShaFile: SHAFILE, env: o.env ?? ENV, sampleSize: o.sampleSize });
      expect(await w.cycle(p.def, p.params)).toBe('completed');
    } catch (e) { if (!(e instanceof V4NoRequests)) throw e; skipped.push(step); }
  }
  return skipped;
}

const RECALL_ENV = { ...ENV, RT_MODEL_RECALL: HAIKU };

async function world() {
  const w = await worldUpToS3(v4Answers());
  // the same-event step: a completed align-v3 chain (its map run is what align-v4 reuses), and a v3 recall check of it for the recall map
  await runV3(w, SE, ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'], { upstream: w.s3RunId, compose: true });
  return w;
}

describe('S4 align-v4 chain', () => {
  it('runs enrich, look-up, code and contra as their own runs on the same-event verdicts of an align-v3 map run, and composes rows the readers take', async () => {
    const w = await world();
    expect(await runV4(w, BASE, ['enrich', 'lookup', 'code', 'contra'], { sameEventRun: `${SE}-map` })).toEqual([]);
    for (const step of ['enrich', 'lookup', 'code', 'contra'] as const) {
      const run = (await fetchRun(w.f.db, stepRunIdV4(BASE, step)))!;
      expect(run.status).toBe('completed');
      expect((run.params as any).prompt.name).toBe(S4V4.steps[step].promptName);
      expect((run.params as any).model_env).toBe(S4V4.steps[step].modelEnv);
      expect((run.params as any).v4.chain.same_event_run).toBe(`${SE}-map`);
      expect(run.effort).toBe('medium');
      const sent = w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${stepRunIdV4(BASE, step)}_`));
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.filter((q) => q.custom_id.endsWith('_1')).every((q) => q.params.max_tokens === S4V4.steps[step].maxTokens && q.custom_id.length <= 64)).toBe(true);
    }
    // blinding: the model never sees the interviewer's words, the order, a date or a part
    const v4Sent = w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${BASE}-`));
    for (const q of v4Sent) {
      const u = String(q.params.messages[0].content);
      expect(u).not.toContain('Tell us what happened to you that night please');
      expect(u).not.toMatch(/NDE|BACKSTORY|earlier|later|2020-/);
    }
    // enrich: one request per telling (keys per telling), with the reference list and the chunk
    const enrich = v4Sent.filter((q) => q.custom_id.startsWith(`${BASE}-enrich_`) && q.custom_id.endsWith('_1'));
    const tellingsSent = new Set(enrich.map((q) => /_(.+)-e0_/.exec(q.custom_id)![1]));
    expect(enrich.length).toBe(tellingsSent.size);
    expect(String(enrich[0].params.messages[0].content)).toMatch(/Reference list, every detail of this telling \(JSON\):\n\[\n {2}\{"id":"D1","description":"a rainy night in March"\}/);
    // look-up: the facts carry the ENRICH line and the S3 quote with context; B's whole experiencer-only text follows
    const look = v4Sent.find((q) => q.custom_id.startsWith(`${BASE}-lookup_p1-a0_`))!;
    expect(String(look.params.messages[0].content)).toMatch(/\{"id":"D1","line":"line of D1","before":".*","quote":"the accident happened on a rainy night in March","after":/);
    expect(String(look.params.messages[0].content)).toContain(`Telling B, transcript:\n\n`);
    // repeats are not looked up: D3 repeats D2
    expect(String(look.params.messages[0].content)).not.toContain('"id":"D3"');

    // the composed run from the command line: --estimate records only its rt_runs row; --resume writes the supplementary details, then the rows
    const cli = async (argv: string) => { const logs: string[] = []; await main(argv.split(' '), { db: w.f.db, env: ENV, log: (l) => logs.push(l), makeClient: () => { throw new Error('compose makes no API call'); } }); return logs.join('\n'); };
    const lookupRows = () => w.f.tables.rt_details.filter((x) => x.run_id === stepRunIdV4(BASE, 'lookup'));
    const count = () => ({ runs: w.f.tables.rt_runs.length, details: w.f.tables.rt_details.length, alignments: w.f.tables.rt_alignments.length });
    const n0 = count();
    expect(await cli(`--pilot --step compose --run-id ${BASE} --estimate`)).toMatch(/recorded rt_runs rt-v4-t-c1 \(status 'estimated', cost \$0\)/);
    expect(count()).toEqual({ ...n0, runs: n0.runs + 1 });                                             // only the rt_runs row
    const c = await planComposeV4(w.ctx, { mode: 'pilot', base: BASE, env: ENV });
    expect(c.runId).toBe(`${BASE}-c1`);
    expect(c.supp.total).toBeGreaterThan(0);
    expect(c.suppRows.every((x) => x.supp.placeholderId < 0)).toBe(true);
    expect(c.params).toEqual((await fetchRun(w.f.db, c.runId))!.params);                          // placeholders: the same parameters every time
    expect((await fetchRun(w.f.db, c.runId))!.estimate!.fingerprint).toBe(c.fingerprint);
    expect(await recordComposeV4(w.ctx, c, { script: 't', gitSha: null })).toBe('same');
    expect(await cli(`--pilot --step compose --run-id ${BASE} --estimate`)).toMatch(/already records exactly these rows; nothing written/);
    // a supplementary detail row another compose wrote for another detail is left alone (rows of other compose versions are legitimate)
    const other = { ...c.suppRows[0].row, seq: 999_999, detail_text: 'a passage another compose needed' };
    await rtInsert(w.f.db, 'rt_details', other, { validateRefs: false });
    const resumed = await cli(`--pilot --step compose --run-id ${BASE} --resume`);
    expect(resumed).toMatch(/rt-v4-t-c1: status completed; \d+ rows written; no API call, cost \$0/);
    expect(resumed).toMatch(/ALIGN-V4 FLOW/);
    expect(resumed).toMatch(/enrich failed after retries: json_parse_error 1 -> 3 details invalid 'enrich_failed'/);
    expect(resumed).toMatch(new RegExp(`supplementary detail rows \\(rt_details of ${BASE}-lookup\\): ${c.supp.total} \\(written now ${c.supp.total}, already there 0\\)`));
    expect(lookupRows().length).toBe(c.supp.total + 1);
    expect(await cli(`--pilot --step compose --run-id ${BASE} --resume`)).toMatch(/already completed; nothing written/);
    // another compose version of the same step runs: the supplementary rows are there already (checked), nothing new is written for them
    const cv2 = await planComposeV4(w.ctx, { mode: 'pilot', base: BASE, env: ENV, composeVersion: 'c2' });
    expect(cv2.supp).toMatchObject({ present: c.supp.total, total: c.supp.total });
    await recordComposeV4(w.ctx, cv2, { script: 't', gitSha: null });
    expect((await writeComposeV4(w.ctx, cv2)).status).toBe('completed');
    expect(cv2.supp).toMatchObject({ written: 0, present: c.supp.total });
    expect(lookupRows().length).toBe(c.supp.total + 1);
    expect(w.f.tables.rt_alignments.filter((x) => x.run_id === cv2.runId).map((x) => [x.detail_id_a, x.detail_id_b, x.change_code, x.error]))
      .toEqual(w.f.tables.rt_alignments.filter((x) => x.run_id === c.runId).map((x) => [x.detail_id_a, x.detail_id_b, x.change_code, x.error]));

    const rows = w.f.tables.rt_alignments.filter((x) => x.run_id === c.runId);
    const pairs = c.chain.plan.pairs;
    const byPair = (i: number) => rows.filter((x) => x.pair_id === pairs[i].pair_id && x.story_part === 'v4');
    const hash = (name: string, v: string) => loadStagePrompt(name, v).sha256;
    // p0: D2 contradicts both ways -> CONTRADICTORY by code, kept by contra, its repeat D3 takes the same code with the same partner
    const p0 = byPair(0).filter((x) => x.valid);
    const contra = p0.filter((x) => x.change_code === 'CONTRADICTORY');
    expect(contra).toHaveLength(3);                          // head pair + the two repeats (one per side)
    expect(contra.filter((x) => String(x.error ?? '').startsWith('repeat_of:'))).toHaveLength(2);
    expect(contra.find((x) => x.error === null)!.prompt_hash).toBe(hash('lookup', 'v1'));
    expect(p0.filter((x) => x.change_code === 'CONSISTENT')).toHaveLength(1);
    // review: every CONTRADICTORY with contra's answer, keyed by detail pair; repeats are not separate review items
    const review = (c.params as any).v4.review as Array<Record<string, unknown>>;
    expect(review.filter((x) => x.pair_id === pairs[0].pair_id)).toEqual([expect.objectContaining({ source: 'lookup', contra: 'keep', result: 'CONTRADICTORY', story_part: 'v4' })]);
    // p1: the supplementary passage was paired by the code prompt: a new rt_details row of the look-up run (origin UNCLEAR, verified)
    const supp = lookupRows().filter((x) => x.seq !== 999_999);
    expect(supp.length).toBe(c.supp.total);
    expect(supp.length).toBeGreaterThan(0);
    expect(supp.every((x) => x.origin === 'UNCLEAR' && x.quote_verified === true && x.valid === true && x.detail_text === 'floated above the body' && x.prompt_hash === hash('lookup', 'v1'))).toBe(true);
    const p1 = byPair(1);
    const suppRow = p1.find((x) => supp.some((s) => s.id === x.detail_id_a || s.id === x.detail_id_b))!;
    expect(suppRow).toMatchObject({ change_code: 'CONSISTENT', covered: true, valid: true, prompt_hash: hash('align', 'v3') });
    expect(p1.filter((x) => x.valid)).toEqual([suppRow]);
    // c2's other heads found passages on c1's details, whose enrich failed: they cannot be linked (invalid, counted, flagged)
    expect(p1.filter((x) => x.error === 'lookup_passage_on_unusable_detail')).toHaveLength(2);
    // p2 (c2 earlier): A's D1 not_said -> OMITTED; B's D1 not_reached -> NOT_COVERED (covered false); A's D2 quote not placed -> invalid
    // lookup_quote_unverified (never not_said), and its repeat carries the same tag; B's D2 not_said -> NEW, its repeat NEW 'repeat_of:'
    const ids = (v: string) => w.f.tables.rt_details.filter((x) => x.video_id === v && x.run_id === w.s3RunId && x.row_kind === 'detail' && x.valid).map((x) => x.id as number).sort((x, y) => x - y);
    const [c2, c3] = [ids('c2'), ids('c3')];
    const p2 = byPair(2).map((x) => [x.detail_id_a, x.detail_id_b, x.change_code, x.covered, x.error]);
    expect(p2).toEqual(expect.arrayContaining([
      [c2[0], null, 'OMITTED', true, null], [null, c3[0], 'NOT_COVERED', false, null],
      [c2[1], null, null, null, 'lookup_quote_unverified'], [c2[2], null, null, null, 'lookup_quote_unverified'],
      [null, c3[1], 'NEW', true, null], [null, c3[2], 'NEW', true, `repeat_of:${c3[1]}`],
    ]));
    expect(p2).toHaveLength(6);
    // c1's enrich failed: its details are invalid enrich_failed rows wherever c1 is a side
    const c1Pairs = pairs.map((p, i) => [p, i] as const).filter(([p]) => p.a === 'c1' || p.b === 'c1');
    for (const [, i] of c1Pairs) expect(byPair(i).filter((x) => x.error === 'enrich_failed')).toHaveLength(3);
    // every row: one per detail, attempt 1, story_part v4; flags recorded by pair id
    expect(rows.every((x) => x.attempt === 1)).toBe(true);
    const flags = (c.params as any).v4.flags;
    expect(flags.enrich_failed.length).toBe(c1Pairs.length);
    expect(flags.lookup_failed).toContain(pairs[2].pair_id);
    expect((c.params as any).v4.repeats.length).toBeGreaterThan(0);

    // S7 reads the composed run; distinct details per code (repeats cannot double-count)
    const { raw } = await loadS7(w.f.db, c.runId);
    expect(raw.details.some((d) => supp.some((s) => s.id === d.id))).toBe(true);
    const a = assemble(raw);
    expect(a.rows.total.NDE + a.rows.total.BACKSTORY + a.rows.total.neither).toBeGreaterThan(0);

    // arm E: the look-up at effort high, composed with the primary's code and contra answers for identical requests only
    w.client.answer = ((orig) => (id: string, user: string) => (id.includes('-lookupe_') ? (() => { const m = /^.+?-lookupe_(.+)_([a-z0-9]+)_(\d+)$/.exec(id)!; return v4Answers(true)(m[2], m[1], Number(m[3]), user); })() : orig(id, user)))(w.client.answer);
    expect(await runV4(w, BASE, ['lookup'], { arm: 'e' })).toEqual([]);
    const lookupe = (await fetchRun(w.f.db, stepRunIdV4(BASE, 'lookup', 'e')))!;
    expect(lookupe.effort).toBe('high');
    expect((lookupe.params as any).v4.arm).toBe('e');
    expect(w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${BASE}-lookupe_`)).every((q) => JSON.stringify(q.params).includes('"high"'))).toBe(true);
    const e = await planComposeV4(w.ctx, { mode: 'pilot', base: BASE, env: ENV, arm: 'e' });
    expect(e.runId).toBe(`${BASE}-e1`);
    await recordComposeV4(w.ctx, e, { script: 't', gitSha: null });
    await writeComposeV4(w.ctx, e);
    const eRows = w.f.tables.rt_alignments.filter((x) => x.run_id === e.runId);
    expect(eRows.filter((x) => x.pair_id === pairs[0].pair_id && x.error === 'arm_e_undecided').length).toBe(4);   // both D2 heads + their repeats
    expect(eRows.filter((x) => x.pair_id === pairs[3].pair_id).map((x) => [x.detail_id_a, x.detail_id_b, x.change_code])).toEqual(rows.filter((x) => x.pair_id === pairs[3].pair_id).map((x) => [x.detail_id_a, x.detail_id_b, x.change_code]));

    // the recall check: look-up only on the primary's enrich answers, its own same-event run, compared on the raw head answers
    await runV3(w, RECALL_SE, ['map'], { recall: true, upstream: `${SE}-c1`, env: RECALL_ENV, sampleSize: 2 });
    expect(await runV4(w, RECALL, ['lookup'], { recall: true, sameEventRun: `${RECALL_SE}-map`, upstream: c.runId, env: RECALL_ENV, sampleSize: 2 })).toEqual([]);
    const rl = (await fetchRun(w.f.db, stepRunIdV4(RECALL, 'lookup')))!;
    expect(rl.model).toBe(HAIKU);
    expect((rl.params as any).model_env).toBe('RT_MODEL_RECALL');
    expect(w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${RECALL}-lookup_`) && q.custom_id.endsWith('_1')).every((q) => q.params.max_tokens === S4V4.recallLookupMaxTokens)).toBe(true);
    // no enrich request of its own
    expect(w.client.created.flatMap((b) => b.requests).some((q) => q.custom_id.startsWith(`${RECALL}-enrich`))).toBe(false);
    const cmp = await readV4RecallComparison(w.ctx, RECALL);
    expect(cmp.comparison.heads).toBeGreaterThan(0);
    expect(cmp.comparison.agree).toBe(cmp.comparison.heads);          // the same answerer: every raw head answer agrees
    expect(cmp.lines[0]).toMatch(/^RECALL \(look-up, raw head answers\)/);
    // S6 marking on the composed run: heads only, one_sided from the code, a supplementary side shows its passage, the enrich checks, arm E
    const S2 = 'rt-s2-pilot-20261207';
    // the recall check and arm E are optional: without them, no recall rulings; built again with them, the same build id and the same items
    // (recall rulings appended, arm E only in the key), so marks already made stay valid and the sample is not drawn again
    const bare = await buildPilotMarking(w.f.db, { s2RunId: S2, s3RunId: w.s3RunId, s4RunId: c.runId, sizes: { s2: 2, s3: 2, s4: 150 }, minPerCode: 0, withTranscripts: false });
    expect(bare.report).toContain(V4_RECALL_NOT_RUN);
    expect(V4_RECALL_NOT_RUN).toBe('recall: not run (after Gate 3, PROTOCOL §13 2026-12-10)');
    expect((bare.itemsAfter.items as Array<{ kind: string }>).filter((x) => x.kind === 'recall_ruling')).toEqual([]);
    expect(bare.key.recall).toEqual({ align_v4: true, run: false, note: V4_RECALL_NOT_RUN });
    await expect(buildPilotMarking(w.f.db, { s2RunId: S2, s3RunId: w.s3RunId, s4RunId: e.runId, recallRunId: RECALL })).rejects.toThrow(/arm E/);
    await expect(buildPilotMarking(w.f.db, { s2RunId: S2, s3RunId: w.s3RunId, s4RunId: c.runId, recallRunId: RECALL, armERunId: c.runId })).rejects.toThrow(/not an align-v4 arm E/);
    const marking = await buildPilotMarking(w.f.db, { s2RunId: S2, s3RunId: w.s3RunId, s4RunId: c.runId, recallRunId: RECALL, armERunId: e.runId, sizes: { s2: 2, s3: 2, s4: 150 }, minPerCode: 0, withTranscripts: false });
    const again2 = await buildPilotMarking(w.f.db, { s2RunId: S2, s3RunId: w.s3RunId, s4RunId: c.runId, recallRunId: RECALL, armERunId: e.runId, sizes: { s2: 2, s3: 2, s4: 150 }, minPerCode: 0, withTranscripts: false });
    expect(JSON.stringify(again2)).toBe(JSON.stringify(marking));             // deterministic
    expect(marking.key.build_id).toBe(bare.key.build_id);
    expect(marking.items.items).toEqual(bare.items.items);
    expect((marking.itemsAfter.items as Array<{ kind: string }>).filter((x) => x.kind !== 'recall_ruling')).toEqual(bare.itemsAfter.items);
    const strip = (k: Record<string, any>) => Object.fromEntries(Object.entries(k).map(([ref, x]) => { const { arm_e: _e, arm_e_unscorable: _u, ...rest } = x; return [ref, rest]; }));
    expect(strip(marking.key.items as Record<string, any>)).toEqual(strip(bare.key.items as Record<string, any>));
    // main writes over the files in place only when the new build just appends recall rulings to the same build
    const fakeRc = { ref: 'rc-se-000000000000', kind: 'recall_ruling', n: 1, second_checker: false };
    const withRc = { items: marking.items, itemsAfter: { ...marking.itemsAfter, items: [...(marking.itemsAfter.items as unknown[]), fakeRc] } };
    expect(isRecallAppend({ items: bare.items, itemsAfter: bare.itemsAfter }, withRc)).toBe(true);
    expect(isRecallAppend(withRc, withRc)).toBe(false);                                                // nothing appended
    const moved = { ...withRc, items: { ...marking.items, items: (marking.items.items as Array<Record<string, unknown>>).map((x, i) => (i === 0 ? { ...x, n: 999 } : x)) } };
    expect(isRecallAppend({ items: bare.items, itemsAfter: bare.itemsAfter }, moved)).toBe(false);   // an earlier item changed
    expect(isRecallAppend({ items: { ...bare.items, build_id: 'other' }, itemsAfter: bare.itemsAfter }, withRc)).toBe(false);
    const keyItems = marking.key.items as Record<string, any>;
    const blind = Object.entries(keyItems).filter(([, x]) => x.kind === 's4_change_blind');
    const rowById = new Map(rows.map((x) => [String(x.id), x]));
    const heads = rows.filter((x) => x.valid && x.change_code !== null && !String(x.error ?? '').startsWith('repeat_of:'));
    expect(blind.map(([, x]) => x.target_id).sort()).toEqual(heads.map((x) => String(x.id)).sort());       // every head (the pool is small), no repeat
    expect(blind.every(([, x]) => x.sample_id === S4_V4_SEED && x.one_sided === !['CONSISTENT', 'SIMILAR', 'CONTRADICTORY'].includes(x.ai.code))).toBe(true);
    expect(blind.every(([, x]) => rowById.get(x.target_id)!.change_code === x.ai.code)).toBe(true);
    const suppKeyed = blind.filter(([, x]) => x.supplementary === true);
    expect(suppKeyed.map(([, x]) => x.target_id)).toEqual([String(suppRow.id)]);
    const suppCard = (marking.items.items as Array<Record<string, any>>).find((x) => x.ref === `s4-${suppRow.id}`)!;
    const suppSide = [suppCard.a, suppCard.b].find((x) => x.supplementary === true)!;
    expect(suppSide).toMatchObject({ present: true, detail_text: supp[0].quote, origin: null });
    expect(JSON.stringify(suppCard)).not.toContain('floated above the body');                         // no model line on the card
    // arm E: p0's D2 heads were left undecided (unscorable); p3 is identical to the primary
    const armOf = (i: number) => blind.filter(([, x]) => x.pair_id === pairs[i].pair_id).map(([, x]) => x);
    expect(armOf(0).filter((x) => x.arm_e === null && /arm_e_undecided/.test(x.arm_e_unscorable))).toHaveLength(1);
    // elsewhere arm E agrees with the primary, except the supplementary item: arm E's own look-up run holds its own passage row (another id)
    const rest = blind.filter(([, x]) => x.pair_id !== pairs[0].pair_id).map(([, x]) => x);
    expect(rest.length).toBeGreaterThan(1);
    expect(rest.every((x) => (x.supplementary ? x.arm_e === null && x.arm_e_unscorable === 'arm E pairs these details differently' : x.arm_e?.code === x.ai.code))).toBe(true);
    // the enrich checks: s3_detail items with their own seeds and v4 targets, in enrich-checks.json, not on the page
    const checks = Object.entries(keyItems).filter(([, x]) => x.check !== undefined).map(([ref, x]) => ({ ref, ...x }));
    const lineChecks = checks.filter((x) => x.check === 'enrich_line'), linkChecks = checks.filter((x) => x.check === 'enrich_link');
    expect(lineChecks.length).toBeGreaterThan(0);
    expect(linkChecks.length).toBeGreaterThan(0);
    expect(checks.every((x) => x.kind === 's3_detail' && x.target_table === null && x.shown_ai_answer === true)).toBe(true);
    expect(lineChecks.every((x) => x.sample_id === S4V4.seeds.enrichLines && x.target_id.startsWith(`v4el:${BASE}-enrich:`))).toBe(true);
    expect(linkChecks.every((x) => x.sample_id === S4V4.seeds.sameAsLinks && x.target_id.startsWith(`v4sl:${BASE}-enrich:`))).toBe(true);
    expect((marking.items.items as Array<Record<string, any>>).some((x) => x.check !== undefined)).toBe(false);
    expect((marking.enrichChecks!.items as unknown[]).length).toBe(checks.length);
    expect(Object.keys(marking.enrichChecks!.texts as Record<string, string>).length).toBeGreaterThan(0);
    expect(Object.keys(marking.enrichChecks!.texts as Record<string, string>)).not.toContain('c1');   // c1's enrich failed: no head, no link
    expect(marking.key.recall).toMatchObject({ align_v4: true, run: true, chain: RECALL, contradicts_discordant: 0 });

    // import: an enrich check is an s3_detail mark (answer correct / incorrect), stored with its own sample id; then the score
    const t0 = '2026-12-10T10:00:00.000Z';
    const exportOf = (verdictOf: (ref: string) => string) => Object.entries(keyItems).filter(([, x]) => x.kind === 's4_change_blind' || x.check !== undefined).map(([ref, x], i) => JSON.stringify({
      id: `m${i}`, version: 1, data: {
        build_id: marking.key.build_id, ref, kind: x.kind, target_id: x.target_id, n: x.n, marker_role: 'owner', marker_uid: 'uid-owner-1', presented_at: t0, updated_at: t0, complete: true, note: null,
        fields: x.check !== undefined ? { verdict: verdictOf(ref) } : { code: x.ai.code_ab, ...(x.ai.code === 'SIMILAR' ? { subtype: x.ai.subtype_ab } : {}) },
      },
    })).join('\n');
    const key = parseKey(JSON.stringify(marking.key));
    const plan = planImport(exportOf(() => 'yes'), key);
    const enrichRows = plan.rows.filter((x) => checks.some((k) => k.target_id === x.target_id));
    expect(enrichRows.length).toBe(checks.length);
    expect(enrichRows.every((x) => x.mark_kind === 's3_detail' && x.answer === 'correct' && x.target_table === null && x.sample_id !== 'rt-mark8a-s3-v1')).toBe(true);
    expect(() => planImport(exportOf(() => 'maybe'), key)).toThrow(/verdict missing/);
    const latest = (p: typeof plan): LatestMark[] => p.rows.map((x) => ({ marker_id: x.marker_id, marker_role: x.marker_role, mark_kind: x.mark_kind, target_id: x.target_id, answer: x.answer, fields: x.fields }));
    const ok = scorePilot(latest(plan), key);
    expect(ok.enrich!.pass).toBe(true);
    expect(ok.s3Quote).toMatchObject({ items: 2, marked: 0 });                                         // the enrich checks are not Gate 1 / 2 items
    expect(ok.speaker.s3).toMatchObject({ items: 2, marked: 0 });
    expect(ok.s4.scorable).toBe(true);
    expect(ok.s4.overall!.conservative.p).toBe(1);
    expect(ok.s4.overall!.pass).toBe(ok.s4.overall!.conservative.lo! >= 0.8);                   // a verdict exists (the Wilson bound decides on so few items)
    expect(ok.s4.supplementary!.items).toBe(1);
    expect(ok.s4.armE).toMatchObject({ items: blind.length, unscorable: blind.filter(([, x]) => x.arm_e === null).length, primaryOnly: 0 });
    const oneNo = lineChecks[0].ref;
    const bad = scorePilot(latest(planImport(exportOf((ref) => (ref === oneNo ? 'no' : 'yes')), key)), key);
    expect(bad.enrich!.pass).toBe(false);
    expect(bad.s4.scorable).toBe(false);
    expect(bad.s4.overall!.pass).toBeUndefined();
    expect(scoreLines(bad).join('\n')).toMatch(/GATE 3, S4 agreement, overall .*: NOT SCORABLE until both enrich checks pass/);
    expect(scoreLines(ok).join('\n')).toMatch(/arm E \(look-up at effort high; information only\): scorable on/);

    // rebuilt from its run, a step gives the recorded requests
    await expect(v4StepFromRun(w.ctx, (await fetchRun(w.f.db, stepRunIdV4(BASE, 'code')))!)).resolves.toBeTruthy();
  }, 120_000);

  it('the composed run refuses before any write: another fingerprint under its id, a supplementary row that differs; no orphan rows', async () => {
    const w = await world();
    expect(await runV4(w, BASE, ['enrich', 'lookup', 'code', 'contra'], { sameEventRun: `${SE}-map` })).toEqual([]);
    const cli = (argv: string) => main(argv.split(' '), { db: w.f.db, env: ENV, log: () => undefined, makeClient: () => { throw new Error('compose makes no API call'); } });
    const count = () => ({ runs: w.f.tables.rt_runs.length, details: w.f.tables.rt_details.length, alignments: w.f.tables.rt_alignments.length });
    const c = await planComposeV4(w.ctx, { mode: 'pilot', base: BASE, env: ENV });
    expect(c.suppRows.length).toBeGreaterThan(0);
    // another run already under the id (another fingerprint): --estimate and --resume refuse, and nothing is written
    await recordComposeV4(w.ctx, { ...c, fingerprint: 'other' }, { script: 't', gitSha: null });
    const n0 = count();
    await expect(cli(`--pilot --step compose --run-id ${BASE} --estimate`)).rejects.toThrow(/already recorded with other rows/);
    await expect(cli(`--pilot --step compose --run-id ${BASE} --resume`)).rejects.toThrow(/no longer give the rows recorded at --estimate/);
    expect(count()).toEqual(n0);
    // a supplementary detail row that is not exactly this compose's: --estimate of a new version refuses before recording anything, and
    // --resume of a recorded one refuses before its first insert (no supplementary row, no alignment row, the run stays 'estimated')
    const c3 = await planComposeV4(w.ctx, { mode: 'pilot', base: BASE, env: ENV, composeVersion: 'c3' });
    await recordComposeV4(w.ctx, c3, { script: 't', gitSha: null });
    await rtInsert(w.f.db, 'rt_details', { ...c.suppRows[0].row, detail_text: 'not the line this compose needs' }, { validateRefs: false });
    const n1 = count();
    await expect(cli(`--pilot --step compose --run-id ${BASE} --compose-version c4 --estimate`)).rejects.toThrow(/is not the row this compose needs there; nothing was written/);
    await expect(cli(`--pilot --step compose --run-id ${BASE} --compose-version c3 --resume`)).rejects.toThrow(/is not the row this compose needs there; nothing was written/);
    expect(count()).toEqual(n1);
    expect((await fetchRun(w.f.db, c3.runId))!.status).toBe('estimated');
    // the readers refuse a run whose supplementary details were never written
    const run3 = (await fetchRun(w.f.db, c3.runId))!;
    expect(() => v4SupplementaryOf(run3)).toThrow(/resolveV4Run/);
    await expect(resolveV4Run(w.f.db, { ...run3, params: { ...run3.params, v4: { ...(run3.params as any).v4, supplementary: [{ video_id: 'zz', seq: 1, placeholder_id: -3 }] } } })).rejects.toThrow(/has no rt_details row/);
  }, 60_000);

  it('run ids and bases', () => {
    expect(() => assertBaseV4('x'.repeat(25))).toThrow(/longer than 24/);
    expect(stepRunIdV4('x'.repeat(24), 'lookup', 'e')).toHaveLength(32);
    expect(composedRunIdV4('b', undefined)).toBe('b-c1');
    expect(composedRunIdV4('b', undefined, 'e')).toBe('b-e1');
    expect(() => composedRunIdV4('b', 'c1', 'e')).toThrow(/e1, e2/);
    expect(() => stepRunIdV4('b', 'code', 'e')).toThrow(/look-up only/);
  });

  it('the command line refuses wrong combinations, and --dry-run makes no API call and writes nothing', async () => {
    const w = await world();
    const run = (argv: string) => main(argv.split(' '), { db: w.f.db, env: ENV, log: () => undefined, makeClient: () => { throw new Error('no client in a dry run'); } });
    await expect(run('--pilot --step code --run-id x --arm e --estimate')).rejects.toThrow(/--arm e goes with/);
    await expect(run('--pilot --step enrich --run-id x --effort low --estimate')).rejects.toThrow(/--effort takes high/);
    await expect(run('--pilot --step code --run-id x --recall-check --estimate')).rejects.toThrow(/recall check runs lookup only/);
    await expect(run('--pilot --step compose --run-id x --estimate --budget-usd 1')).rejects.toThrow(/code only/);
    await expect(run(`--pilot --step enrich --run-id ${BASE} --upstream-run y --estimate`)).rejects.toThrow(/--upstream-run goes with --recall-check only/);
    const before = { runs: w.f.tables.rt_runs.length, raw: w.f.tables.rt_raw_responses.length, batches: w.client.created.length, count: w.client.countCalls };
    const logs: string[] = [];
    await main(`--pilot --step enrich --run-id ${BASE} --same-event-run ${SE}-map --estimate --dry-run --budget-usd 2`.split(' '), { db: w.f.db, env: ENV, log: (l) => logs.push(l), makeClient: () => { throw new Error('no client in a dry run'); } });
    expect(logs.join('\n')).toMatch(/DRY RUN: nothing was written/);
    expect({ runs: w.f.tables.rt_runs.length, raw: w.f.tables.rt_raw_responses.length, batches: w.client.created.length, count: w.client.countCalls }).toEqual(before);
    // the cap is checked before any token count (a count is an API call): no client is made, nothing is counted or written
    await expect(run(`--pilot --step enrich --run-id ${BASE} --same-event-run ${SE}-map --estimate`)).rejects.toThrow(/needs --budget-usd/);
    expect({ runs: w.f.tables.rt_runs.length, raw: w.f.tables.rt_raw_responses.length, batches: w.client.created.length, count: w.client.countCalls }).toEqual(before);
    // later steps need the chain's first run
    await expect(run(`--pilot --step lookup --run-id ${BASE} --estimate --dry-run --budget-usd 2`)).rejects.toThrow(/no enrich run/);
  }, 60_000);
});
