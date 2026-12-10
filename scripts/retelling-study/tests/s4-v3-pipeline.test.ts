/**
 * S4 align-v3 end to end on the in-memory database (constraint mirror on every insert) with a fake Anthropic client (no network, no real
 * database): map -> parts -> contra-1 -> propose -> code -> contra-2 -> compose, the failure rules, the recall check (steps 1 to 3), the
 * command line's refusals and its --dry-run estimate (no API call, no write).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { PILOT_SHA_RELATIVE_PATH, S4V3 } from '../lib/config';
import { customIdFor, fetchRun } from '../lib/engine';
import { loadStagePrompt } from '../lib/rt-prompts';
import { readSameEventFlow } from '../s4/flow';
import { s4FromRun } from '../s4/stage';
import { main } from '../s4/align-v3';
import { assertBase, composedRunId, planCompose, planV3Step, readOutcomes, readV3Review, recordCompose, stepRunId, V3NoRequests, v3StepFromRun, writeCompose } from '../s4/v3-stage';
import type { StepName } from '../s4/v3-logic';
import { buildPilotMarking } from '../s6/build-pilot-marking';
import { buildAudit } from '../s8b/build-audit';
import { loadS7 } from '../s7/load';
import { assemble } from '../s7/assemble';
import { reviewTargetId } from '../s4/v3-review';
import { alignAnswer, ENV, HAIKU, PSHA, SHAFILE, TRUNCATED, worldUpToS3, type Answerer } from './v3-world';

const BASE = 'rt-v3-t';
const COMPOSED = `${BASE}-c1`;
const START_BACK = 'So the accident happened on a rainy night';
const START_NDE = 'The doctors said my heart stopped on the table';

const mapDoc = (startNdeB: string) => JSON.stringify({
  same_event: 'yes', event_quote_a: START_NDE, event_quote_b: START_NDE,
  parts: [
    { label: 'the accident', start_quote_a: START_BACK, start_quote_b: START_BACK },
    { label: 'heart and tunnel', start_quote_a: START_NDE, start_quote_b: startNdeB },
  ],
});
const mapYes = mapDoc(START_NDE);
/** the start of telling B's second part is not in its transcript (1 of 4 starts: over 20%): a bad answer, used after the retries with B's start of that part unknown */
const mapStartUnverified = mapDoc('a start quote that is not in the transcript');
const mapUnverified = JSON.stringify({ same_event: 'yes', event_quote_a: 'words the experiencer never said at all', event_quote_b: START_NDE, parts: [] });
const pair = (a: string, b: string, code: string, sub: string | null = null) => ({ a_id: a, b_id: b, change_code: code, similar_subtype: sub });
const contraDoc = (answer: string, sub: string | null = null) => JSON.stringify({ answer, similar_subtype: sub, reason: 'x' });

/**
 * pair p0: its second part request never parses (a failed step 2); pair p3: its map evidence never verifies (a failed step 1).
 * contra-1 says not_same to every step-2 CONTRADICTORY; contra-2 says similar to p1's step-3 CONTRADICTORY and not_same to p2's.
 */
const answers: Answerer = (pass, key, _attempt, user) => {
  switch (pass) {
    case 's4m': return key === 'p3' ? mapUnverified : mapYes;
    case 's4a': return key.endsWith('-u0') ? alignAnswer(user, [pair('A1', 'B1', 'CONSISTENT')])
      : key === 'p0-u1' ? 'not json' : alignAnswer(user, [pair('A2', 'B2', 'CONTRADICTORY')]);
    case 's4q': return key.includes('-a') ? JSON.stringify({ proposals: [{ id: 'A2', candidate_id: 'B2' }, { id: 'A3', candidate_id: 'B3' }] }) : JSON.stringify({ proposals: [{ id: 'B3', candidate_id: 'A3' }] });
    case 's4k': return alignAnswer(user, [pair('A3', 'B3', 'CONTRADICTORY')], [{ id: 'A3', kind: 'aside', earlier_id: null }]);
    case 's4c': return contraDoc('not_same');
    case 's4d': return key === 'p1-c0' ? contraDoc('similar', 'OTHER_SHIFT') : contraDoc('not_same');
    default: throw new Error(`pass ${pass}`);
  }
};

/** Runs the steps (a step with nothing to send is skipped, as the command line does) and composes. */
async function runChain(w: Awaited<ReturnType<typeof worldUpToS3>>, base: string, steps: StepName[], o: { recall?: boolean; upstream?: string; env?: Record<string, string>; sampleSize?: number }) {
  const skipped: StepName[] = [];
  for (const step of steps) {
    try {
      const p = await planV3Step(w.ctx, { step, mode: 'pilot', base, upstream: step === 'map' ? o.upstream : undefined, recall: o.recall === true, pilotShaFile: SHAFILE, env: o.env ?? ENV, sampleSize: o.sampleSize });
      expect(await w.cycle(p.def, p.params)).toBe('completed');
    } catch (e) {
      if (!(e instanceof V3NoRequests)) throw e;
      skipped.push(step);
    }
  }
  const c = await planCompose(w.ctx, { mode: 'pilot', base, recall: o.recall === true, env: o.env ?? ENV });
  expect(await recordCompose(w.ctx, c, { script: 't', gitSha: null })).toBe('inserted');
  expect(await recordCompose(w.ctx, c, { script: 't', gitSha: null })).toBe('same');
  const r = await writeCompose(w.ctx, c);
  return { c, r, skipped };
}

describe('S4 align-v3 chain', () => {
  it('runs every step as its own run, composes attempt-1 rows that the S4 readers take, and follows the failure rules', async () => {
    const w = await worldUpToS3(answers);
    const { c, r, skipped } = await runChain(w, BASE, ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'], { upstream: w.s3RunId });
    expect(skipped).toEqual([]);
    expect(r.status).toBe('completed');
    expect(c.runId).toBe(COMPOSED);
    const runs = w.f.tables.rt_runs;
    // one prompt and one model per run; max_tokens fixed per step (first attempts)
    for (const step of ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'] as const) {
      const run = runs.find((x) => x.id === stepRunId(BASE, step))!;
      expect(run.status).toBe('completed');
      expect((run.params as any).prompt.name).toBe(S4V3.steps[step].promptName);
      expect((run.params as any).model_env).toBe(S4V3.steps[step].modelEnv);
      const sent = w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${stepRunId(BASE, step)}_`));
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.filter((q) => q.custom_id.endsWith('_1')).every((q) => q.params.max_tokens === S4V3.steps[step].maxTokens && q.custom_id.length <= 64)).toBe(true);
    }
    // the model only ever sees the experiencer's words, context included
    for (const q of w.client.created.flatMap((b) => b.requests).filter((x) => x.custom_id.startsWith(BASE))) {
      expect(String(q.params.messages[0].content)).not.toContain('Tell us what happened to you that night please');
    }
    const parts = w.client.created.flatMap((b) => b.requests).find((q) => q.custom_id.startsWith(`${stepRunId(BASE, 'parts')}_p1-u1_`))!;
    const user = String(parts.params.messages[0].content);
    expect(user).toContain('"description":"the heart stopped"');
    expect(user).toContain('"before":');
    expect(user).toMatch(/"quote":"I went through a tunnel toward a bright light","after":"and felt peace\."/);
    // the code step names each proposal
    const code = w.client.created.flatMap((b) => b.requests).find((q) => q.custom_id.startsWith(`${stepRunId(BASE, 'code')}_p1-q0_`))!;
    expect(String(code.params.messages[0].content)).toMatch(/Decide each of these pairs on its own:\n- A3 and B3\n/);

    const rows = w.f.tables.rt_alignments.filter((x) => x.run_id === COMPOSED);
    expect(rows.every((x) => x.attempt === 1 && x.check_role === 'primary')).toBe(true);
    const byPair = (idx: number) => rows.filter((x) => x.pair_id === (c.chain.plan.pairs[idx].pair_id));
    // p3: the map's evidence never verified (3 attempts within the allowance): excluded, judgement row only
    expect(byPair(3).map((x) => x.error)).toEqual(['same_event_evidence_unverified']);
    // p0: its second part request failed: those 4 details are invalid detail_not_aligned rows, never ONLY_A / ONLY_B; the pair stays in
    expect(byPair(0).filter((x) => x.error === 'detail_not_aligned')).toHaveLength(4);
    expect(byPair(0).filter((x) => x.valid === true).map((x) => x.change_code)).toEqual(['CONSISTENT']);
    // p1 and p2: A1-B1 by step 2; A2-B2 CONTRADICTORY unpaired by contra-1 (not_same) and NOT paired again by step 3; A3-B3 CONTRADICTORY
    // by step 3, recoded by contra-2: SIMILAR (p1) or unpaired (p2)
    const raw = new Map(w.f.tables.rt_raw_responses.map((x) => [x.id, x.run_id]));
    const hash = (name: string, v: string) => loadStagePrompt(name, v).sha256;
    const v1 = byPair(1).filter((x) => x.valid === true), v2 = byPair(2).filter((x) => x.valid === true);
    expect(v1.map((x) => x.change_code).sort()).toEqual(['CONSISTENT', 'NEW', 'OMITTED', 'SIMILAR']);
    expect(v2.map((x) => x.change_code).sort()).toEqual(['CONSISTENT', 'NEW', 'NEW', 'OMITTED', 'OMITTED']);
    for (const v of [v1, v2]) {
      expect(v.every((x) => x.covered === true && typeof x.story_part === 'string' && !String(x.story_part).startsWith('v3:'))).toBe(true);
      // each row records the step that decided it
      expect(v.find((x) => x.change_code === 'CONSISTENT')!.prompt_hash).toBe(hash('align', 'v3'));
      expect(v.find((x) => x.change_code === 'OMITTED')!.prompt_hash).toBe(hash('map', 'v2'));
      expect(raw.get(v.find((x) => x.change_code === 'CONSISTENT')!.raw_response_id)).toBe(stepRunId(BASE, 'parts'));
    }
    const sim = v1.find((x) => x.change_code === 'SIMILAR')!;
    expect(raw.get(sim.raw_response_id)).toBe(stepRunId(BASE, 'contra2'));
    expect(sim.prompt_hash).toBe(hash('contra', 'v1'));
    expect(['OTHER_SHIFT']).toContain(sim.similar_subtype);
    // the S4 flow reads the composed run like any S4 run
    const flow = await readSameEventFlow(w.f.db, COMPOSED, c.chain.plan.pairs);
    expect(flow.pairs).toMatchObject({ total: 4, yes: 3, unverified: 1, aligned: 3 });
    // every CONTRADICTORY of step 2 or 3 goes to review with step 4's answer and result, the recoded and unpaired ones included
    const composedRun = (await fetchRun(w.f.db, COMPOSED))!;
    const review = await readV3Review(w.ctx, composedRun, { recheck: true });
    expect(review.map((x) => `${x.source}:${x.contra}:${x.result}`).sort()).toEqual(['code:not_same:UNPAIRED', 'code:similar:SIMILAR', 'parts:not_same:UNPAIRED', 'parts:not_same:UNPAIRED']);
    expect((composedRun.params as any).v3).toMatchObject({ step: 'compose', compose_version: 'c1', flags: { step3_failed: [], start_unverified: [], start_tolerant: [], context_unlocated: [] } });
    // a flow line for every failure case
    const notes = r.notes.join('\n');
    expect(notes).toMatch(/SAME-EVENT FLOW: 4 pairs: same event yes 3/);
    expect(notes).toMatch(/unverified after 3 billed attempts: 1/);            // the map run's attempts, not the composed row's attempt 1
    expect(notes).toMatch(/map: 6 story parts, 6 units/);
    expect(notes).toMatch(/not placed 0 in 0 pairs/);
    expect(notes).toMatch(/parts: 6 requests; failed after retries: json_parse_error 1 -> 4 details stored as invalid 'detail_not_aligned'/);
    expect(notes).toMatch(/parts: last answers that left details out of pairs, others and unmatched: 0/);
    expect(notes).toMatch(/propose: 4 requests; failed after retries: none; proposals kept 2, same pair from both sides 2; dropped: rejected_by_contra 2/);
    expect(notes).toMatch(/code: 2 requests; .* CONTRADICTORY 2; dropped: other_in_code_step 2/);
    expect(notes).toMatch(/contra-1 .* not_same\.NDE 2/);
    expect(notes).toMatch(/contra-2 .* not_same\.NDE 1, similar\.NDE 1/);
    expect(notes).toMatch(/CONTRADICTORY for the owner's review \(§8b\): 4 \(step 2 2, step 3 2\); step 4 said keep 0, similar 1, consistent 0, not the same detail 3, failed 0; composed as CONTRADICTORY 0, SIMILAR 1, CONSISTENT 0, unpaired 3/);
    expect(notes).toMatch(/flagged pairs .*: step 3 failed 0, start quotes not placed 0, start quotes placed by the tolerant rule 0, contexts not located 0/);
    // the composed run is code only; the old S4 entry point refuses align-v3 runs
    expect(composedRun.actual_cost_usd).toBe(0);
    await expect(s4FromRun(w.ctx, composedRun)).rejects.toThrow(/align-v3 run: use s4\/align-v3\.ts/);
    // a step run is rebuilt from the runs before it (as --submit / --resume do), and an idempotent second compose writes nothing
    const again = await v3StepFromRun(w.ctx, (await fetchRun(w.f.db, stepRunId(BASE, 'propose')))!);
    expect(again.keys).toHaveLength(4);
    expect((await writeCompose(w.ctx, c)).rowsWritten).toBe(0);
    // receipts are read back as outcomes: one per request key
    expect((await readOutcomes(w.f.db, stepRunId(BASE, 'map'))).get('p3')).toMatchObject({ ok: false, error: 'same_event_evidence_unverified' });

    // compose is re-runnable: a new compose version composes the same step runs under a new run id, with no request sent
    const sentBefore = w.client.created.length;
    const c2 = await planCompose(w.ctx, { mode: 'pilot', base: BASE, recall: false, env: ENV, composeVersion: 'c2' });
    expect(c2.runId).toBe(composedRunId(BASE, 'c2'));
    expect(c2.rows.map(({ run_id: _r, ...x }) => x)).toEqual(c.rows.map(({ run_id: _r, ...x }) => x));
    expect(await recordCompose(w.ctx, c2, { script: 't', gitSha: null })).toBe('inserted');
    expect((await writeCompose(w.ctx, c2, { chunkRows: 5 })).rowsWritten).toBe(c2.rows.length);
    expect(w.client.created.length).toBe(sentBefore);
    expect(() => composedRunId(BASE, 'v2')).toThrow(/must be c1, c2/);

    // the recall check: steps 1 to 3 on RT_MODEL_RECALL, its own coin, no step 4; it compares with the primary's step-2 / step-3 view
    const renv = { ...ENV, RT_MODEL_RECALL: HAIKU };
    await expect(planV3Step(w.ctx, { step: 'map', mode: 'pilot', base: 'rt-v3r-t', upstream: COMPOSED, recall: true, env: { ...ENV, RT_MODEL_RECALL: ENV.RT_MODEL_ALIGN }, pilotShaFile: SHAFILE, sampleSize: 3 })).rejects.toThrow(/same model the primary/);
    await expect(planV3Step(w.ctx, { step: 'map', mode: 'pilot', base: 'rt-v3r-t', upstream: COMPOSED, recall: true, env: renv, sampleSize: 3 })).rejects.toThrow(/pilot-sample\.sha256/);
    await expect(planV3Step(w.ctx, { step: 'map', mode: 'pilot', base: 'rt-v3r-t', upstream: stepRunId(BASE, 'parts'), recall: true, env: renv, pilotShaFile: SHAFILE, sampleSize: 3 })).rejects.toThrow();
    const rc = await runChain(w, 'rt-v3r-t', ['map', 'parts', 'propose', 'code'], { recall: true, upstream: COMPOSED, env: renv, sampleSize: 3 });
    const RC = composedRunId('rt-v3r-t');
    const rcRun = (await fetchRun(w.f.db, RC))!;
    expect(rcRun.params.recall_check).toMatchObject({ primary_run_id: COMPOSED, model_env: 'RT_MODEL_RECALL', sample_size: 3 });
    expect(rcRun.params.order_seed).not.toBe(composedRun.params.order_seed);
    expect(w.f.tables.rt_alignments.filter((x) => x.run_id === RC).every((x) => x.check_role === 'recall_check' && x.model === HAIKU)).toBe(true);
    expect(w.f.tables.rt_runs.some((x) => String(x.id).startsWith('rt-v3r-t-contra'))).toBe(false);
    expect(rc.r.notes.join('\n')).toMatch(/RECALL CHECK \(PROTOCOL 8a\): 3 pairs/);
    expect(rc.r.notes.join('\n')).toMatch(/no step 4 in this chain/);
    await expect(planV3Step(w.ctx, { step: 'contra1', mode: 'pilot', base: 'rt-v3r-t', recall: true, env: renv })).rejects.toThrow(/has no contra1 step/);

    // the readers take the composed run, and refuse a step run
    const marking = await buildPilotMarking(w.f.db, { s2RunId: 'rt-s2-pilot-20261207', s3RunId: w.s3RunId, s4RunId: COMPOSED, recallRunId: RC, sizes: { s2: 2, s3: 2, s4: 4 }, minPerCode: 0 });
    const reviewKeys = Object.values(marking.key.items as Record<string, any>).filter((x) => x.kind === 's4_contradiction_review');
    expect(reviewKeys.map((x) => x.target_id).sort()).toEqual(review.map((x) => reviewTargetId(x.detail_id_a, x.detail_id_b)).sort());
    expect(reviewKeys.every((x) => x.target_table === null && x.ai.step4_result !== undefined)).toBe(true);
    const cards = (marking.itemsAfter.items as Array<Record<string, any>>).filter((x) => x.kind === 's4_contradiction_review');
    expect(cards.map((x) => x.step4.result).sort()).toEqual(['SIMILAR', 'UNPAIRED', 'UNPAIRED', 'UNPAIRED']);
    await expect(buildPilotMarking(w.f.db, { s2RunId: 'rt-s2-pilot-20261207', s3RunId: w.s3RunId, s4RunId: stepRunId(BASE, 'parts'), recallRunId: RC })).rejects.toThrow(/step run/);
    for (const r of w.f.tables.rt_runs as Array<Record<string, any>>) if (r.stage === 'S3' || r.stage === 'S4') r.scope = 'full';
    const audit = await buildAudit(w.f.db, { s3RunId: w.s3RunId, s4RunId: COMPOSED, sizes: { details: 2, changes: 2 } });
    const auditReview = Object.values(audit.key.items as Record<string, any>).filter((x) => x.kind === 's4_contradiction_review');
    expect(auditReview.map((x) => x.target_id).sort()).toEqual(review.map((x) => reviewTargetId(x.detail_id_a, x.detail_id_b)).sort());
    await expect(buildAudit(w.f.db, { s3RunId: w.s3RunId, s4RunId: stepRunId(BASE, 'code') })).rejects.toThrow(/step run/);
    for (const r of w.f.tables.rt_runs as Array<Record<string, any>>) if (r.stage === 'S3' || r.stage === 'S4') r.scope = 'pilot';

    // S7: an owner-confirmed contradiction counts as CONTRADICTORY whatever step 4 made of it; one not confirmed stays as composed
    await expect(loadS7(w.f.db, stepRunId(BASE, 'contra2'))).rejects.toThrow(/step run/);
    const sim1 = review.find((x) => x.result === 'SIMILAR')!, un1 = review.find((x) => x.result === 'UNPAIRED' && x.pair_id === sim1.pair_id)!;
    const mark = (n: number, it: typeof sim1, answer: string) => ({ mark_id: n, marker_id: 'owner-1', marker_role: 'owner', mark_kind: 's4_contradiction_review', target_id: reviewTargetId(it.detail_id_a, it.detail_id_b), answer });
    w.f.tables.rt_latest_marks = [mark(1, sim1, 'agree'), mark(2, un1, 'agree')];
    const { raw: s7raw } = await loadS7(w.f.db, COMPOSED);
    expect(s7raw.v3?.items).toHaveLength(4);
    const a = assemble(s7raw);
    expect(a.contradictions.v3).toMatchObject({ items: 4, confirmedRecoded: 1, confirmedUnpaired: 1, confirmedNotApplicable: 0, unreviewedRecoded: 2 });
    expect(a.contradictions).toMatchObject({ aiReported: 2, confirmed: 2 });
  }, 60_000);

  it('a truncated answer is asked again at double max_tokens within the allowance; beyond it the pair is flagged; a start not placed makes coverage unknown, never NOT_COVERED', async () => {
    const trunc: Answerer = (pass, key, attempt, user) => {
      if (pass === 's4m') return key === 'p3' ? mapStartUnverified : mapYes;
      if (pass === 's4k') return (attempt === 1 ? TRUNCATED : '') + answers(pass, key, attempt, user);
      if (pass === 's4d') return contraDoc('keep');
      return answers(pass, key, attempt, user);
    };
    const w = await worldUpToS3(trunc);
    const { c, r } = await runChain(w, 'rt-v3-x', ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'], { upstream: w.s3RunId });
    expect(r.status).toBe('completed');
    const codeSent = w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${stepRunId('rt-v3-x', 'code')}_`));
    const first = codeSent.filter((q) => q.custom_id.endsWith('_1'));
    const retried = codeSent.filter((q) => !q.custom_id.endsWith('_1'));
    // 3 code requests (p1, p2, p3), all cut off at the fixed 16,000; the allowance (10%, rounded up) is 1: one is asked again at 32,000
    expect(first.map((q) => q.params.max_tokens)).toEqual([16000, 16000, 16000]);
    expect(retried.map((q) => q.params.max_tokens)).toEqual([32000]);
    const flags = (c.params as any).v3.flags;
    expect(flags.step3_failed).toHaveLength(2);
    expect(r.notes.join('\n')).toMatch(/code: 3 requests; failed after retries: retry_allowance_exhausted 2/);
    expect(r.notes.join('\n')).toMatch(/pairs flagged because step 3 failed \(they keep their step-2 rows\): 2/);
    // p3's map answer had a start in telling B that could not be placed (3 attempts, then used): B's coverage of that part is unknown, so
    // the other telling's unpaired details there are invalid 'coverage_unknown' rows, never NOT_COVERED (map-v2, build note 25)
    const p3 = c.chain.plan.pairs[3].pair_id;
    expect(flags.start_unverified).toEqual([p3]);
    const all3 = w.f.tables.rt_alignments.filter((x) => x.run_id === c.runId && x.pair_id === p3);
    expect(all3.filter((x) => x.valid === true && x.change_code === 'NOT_COVERED')).toHaveLength(0);
    const unknown = all3.filter((x) => x.error === 'coverage_unknown');
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown.every((x) => x.valid === false && x.change_code === null && x.covered === null && x.story_part === 'heart and tunnel')).toBe(true);
    expect(r.notes.join('\n')).toMatch(/not placed 1 in 1 pairs/);
    expect(r.notes.join('\n')).toMatch(/last answers used after the retries with starts not placed: 1/);
    expect(r.notes.join('\n')).toMatch(/invalid:coverage_unknown/);
  }, 60_000);

  it('refuses out-of-order steps, foreign chains, long bases and a later step with --upstream-run', async () => {
    const w = await worldUpToS3(answers);
    expect(() => assertBase('x'.repeat(25))).toThrow(/longer than 24/);
    await expect(planV3Step(w.ctx, { step: 'parts', mode: 'pilot', base: 'rt-v3-u', recall: false, env: ENV })).rejects.toThrow(/no map run rt-v3-u-map/);
    await expect(planV3Step(w.ctx, { step: 'map', mode: 'pilot', base: 'rt-v3-u', recall: false, env: ENV, pilotShaFile: SHAFILE })).rejects.toThrow(/needs --upstream-run/);
    const p = await planV3Step(w.ctx, { step: 'map', mode: 'pilot', base: 'rt-v3-u', upstream: w.s3RunId, recall: false, env: ENV, pilotShaFile: SHAFILE });
    expect(p.def.keys).toEqual(['p0', 'p1', 'p2', 'p3']);
    expect((p.params as any).pilot_sample_sha256).toBe(PSHA);
    for (const k of p.def.keys) expect(customIdFor(p.def, k, 3).length).toBeLessThanOrEqual(64);
    // the map run is only estimated: the next step needs it completed
    await w.cycle(p.def, p.params);
    const parts = await planV3Step(w.ctx, { step: 'parts', mode: 'pilot', base: 'rt-v3-u', recall: false, env: ENV });
    await expect(planV3Step(w.ctx, { step: 'contra1', mode: 'pilot', base: 'rt-v3-u', recall: false, env: ENV })).rejects.toThrow(/rt-v3-u-parts is not recorded/);
    await expect(planV3Step(w.ctx, { step: 'parts', mode: 'pilot', base: 'rt-v3-u', upstream: 'x', recall: false, env: ENV })).rejects.toThrow(/--upstream-run goes with --step map only/);
    await expect(planV3Step(w.ctx, { step: 'parts', mode: 'pilot', base: 'rt-v3-u', recall: true, env: ENV })).rejects.toThrow(/not a recall check/);
    expect(parts.def.keys).toEqual(['p0-u0', 'p0-u1', 'p1-u0', 'p1-u1', 'p2-u0', 'p2-u1']);
    // the contra steps need RT_MODEL_CONTRA (no model id in code)
    const { RT_MODEL_CONTRA: _c, ...noContra } = ENV;
    void _c;
    await w.cycle(parts.def, parts.params);
    await expect(planV3Step(w.ctx, { step: 'contra1', mode: 'pilot', base: 'rt-v3-u', recall: false, env: noContra })).rejects.toThrow(/RT_MODEL_CONTRA/);
  }, 60_000);
});

describe('propose rule v2: code2, contra3 and compose c2 (build note 26)', () => {
  // step 2 pairs A1-B1 in every pair and nothing in the NDE part; step 3 then proposes in the NDE part:
  //  p1: A2-B2 and A3-B3 from both sides (v1 keeps both: the code run decides them)
  //  p2: as p1, plus A3-B2 from the A side: v1 drops all three; v2 adds A2-B2 and A3-B3 (both requests, no rival of that kind)
  //  p0: the A side swaps the ids of A3-B3 (v1: unknown id; v2: read back, alone)
  const proposals: Record<string, { a: Array<{ id: string; candidate_id: string }>; b: Array<{ id: string; candidate_id: string }> }> = {
    p0: { a: [{ id: 'B3', candidate_id: 'A3' }], b: [] },
    p1: { a: [{ id: 'A2', candidate_id: 'B2' }, { id: 'A3', candidate_id: 'B3' }], b: [{ id: 'B2', candidate_id: 'A2' }, { id: 'B3', candidate_id: 'A3' }] },
    p2: { a: [{ id: 'A2', candidate_id: 'B2' }, { id: 'A3', candidate_id: 'B3' }, { id: 'A3', candidate_id: 'B2' }], b: [{ id: 'B2', candidate_id: 'A2' }, { id: 'B3', candidate_id: 'A3' }] },
  };
  const v2answers: Answerer = (pass, key, _attempt, user) => {
    const p = key.split('-')[0];
    switch (pass) {
      case 's4m': return mapYes;
      case 's4a': return alignAnswer(user, key.endsWith('-u0') ? [pair('A1', 'B1', 'CONSISTENT')] : []);
      case 's4q': { const x = proposals[p] ?? { a: [], b: [] }; return JSON.stringify({ proposals: key.includes('-a') ? x.a : x.b }); }
      case 's4k': return alignAnswer(user, [pair('A2', 'B2', 'CONSISTENT'), pair('A3', 'B3', 'CONSISTENT')]);
      case 's4r': return p === 'p0' ? alignAnswer(user, [pair('A3', 'B3', 'SIMILAR', 'MORE_SPECIFIC')]) : alignAnswer(user, [pair('A2', 'B2', 'CONTRADICTORY'), pair('A3', 'B3', 'CONSISTENT')]);
      case 's4e': return contraDoc('keep');
      default: throw new Error(`pass ${pass} (${key})`);
    }
  };
  it('code2 decides only the proposals v2 adds, contra3 checks their CONTRADICTORY, c2 composes both rounds and c1 stays as it was', async () => {
    const w = await worldUpToS3(v2answers);
    const B = 'rt-v3v2-t';
    const { c: c1, skipped } = await runChain(w, B, ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'], { upstream: w.s3RunId });
    expect(skipped).toEqual(['contra1', 'contra2']);
    const sent = (step: StepName) => w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${stepRunId(B, step)}_`));
    const keyOf = (id: string, step: StepName) => id.slice(stepRunId(B, step).length + 1).replace(/_[a-z0-9]+_\d+$/, '');
    // the code run decides v1's proposals only: p1
    expect(sent('code').map((q) => keyOf(q.custom_id, 'code'))).toEqual(['p1-q0']);
    // code2 and contra3 are their own step runs, planned under rule v2, with the code / contra-2 prompt and model variable
    for (const step of ['code2', 'contra3'] as const) {
      const p = await planV3Step(w.ctx, { step, mode: 'pilot', base: B, recall: false, env: ENV });
      expect(p.def.runId).toBe(stepRunId(B, step));
      expect((p.params as any).v3).toMatchObject({ step, propose_rule: 'v2' });
      expect((p.params as any).model_env).toBe(step === 'code2' ? 'RT_MODEL_ALIGN' : 'RT_MODEL_CONTRA');
      expect((p.params as any).prompt.name).toBe(step === 'code2' ? 'align' : 'contra');
      expect(await w.cycle(p.def, p.params)).toBe('completed');
    }
    const code2 = sent('code2');
    expect(code2.map((q) => keyOf(q.custom_id, 'code2')).sort()).toEqual(['p0-q0', 'p2-q0']);
    const user = (k: string) => String(code2.find((q) => keyOf(q.custom_id, 'code2') === k)!.params.messages[0].content);
    expect(user('p2-q0')).toMatch(/Decide each of these pairs on its own:\n- A2 and B2\n- A3 and B3\n/);
    expect(user('p0-q0')).toMatch(/Decide each of these pairs on its own:\n- A3 and B3\n/);
    expect(sent('contra3').map((q) => keyOf(q.custom_id, 'contra3'))).toEqual(['p2-c0']);
    expect(sent('code2').every((q) => q.custom_id.length <= 64 && q.params.max_tokens === S4V3.steps.code2.maxTokens)).toBe(true);
    // a code2 run is rebuilt from the runs before it (as --submit / --resume do)
    expect((await v3StepFromRun(w.ctx, (await fetchRun(w.f.db, stepRunId(B, 'code2')))!)).keys.sort()).toEqual(['p0-q0', 'p2-q0']);

    // c1 (rule v1) is unchanged by the new runs: the same rows again
    const c1again = await planCompose(w.ctx, { mode: 'pilot', base: B, recall: false, env: ENV });
    expect(c1again.fingerprint).toBe(c1.fingerprint);
    expect(await recordCompose(w.ctx, c1again, { script: 't', gitSha: null })).toBe('same');
    // c2 (rule v2) composes both rounds
    const before = w.client.created.length;
    const c2 = await planCompose(w.ctx, { mode: 'pilot', base: B, recall: false, env: ENV, composeVersion: 'c2' });
    expect(await recordCompose(w.ctx, c2, { script: 't', gitSha: null })).toBe('inserted');
    const r2 = await writeCompose(w.ctx, c2);
    expect(w.client.created.length).toBe(before);
    const C2 = composedRunId(B, 'c2');
    const run2 = (await fetchRun(w.f.db, C2))!;
    expect((run2.params as any).v3).toMatchObject({ compose_version: 'c2', propose_rule: 'v2', step_runs: { code2: stepRunId(B, 'code2'), contra3: stepRunId(B, 'contra3'), contra1: null, contra2: null } });
    expect(((await fetchRun(w.f.db, composedRunId(B, 'c1')))!.params as any).v3.propose_rule).toBe('v1');
    const codes = (run: string, idx: number) => w.f.tables.rt_alignments.filter((x) => x.run_id === run && x.pair_id === c2.chain.plan.pairs[idx].pair_id && x.valid === true).map((x) => x.change_code).sort();
    const C1 = composedRunId(B, 'c1');
    expect(codes(C1, 1)).toEqual(['CONSISTENT', 'CONSISTENT', 'CONSISTENT']);
    expect(codes(C2, 1)).toEqual(codes(C1, 1));
    expect(codes(C1, 2)).toEqual(['CONSISTENT', 'NEW', 'NEW', 'OMITTED', 'OMITTED']);
    expect(codes(C2, 2)).toEqual(['CONSISTENT', 'CONSISTENT', 'CONTRADICTORY']);
    expect(codes(C2, 0)).toEqual(['CONSISTENT', 'NEW', 'OMITTED', 'SIMILAR']);
    const raw = new Map(w.f.tables.rt_raw_responses.map((x) => [x.id, x.run_id]));
    const sim = w.f.tables.rt_alignments.find((x) => x.run_id === C2 && x.change_code === 'SIMILAR')!;
    expect(raw.get(sim.raw_response_id)).toBe(stepRunId(B, 'code2'));
    // every CONTRADICTORY, code2's included, goes to review with step 4's answer (contra3)
    const review = await readV3Review(w.ctx, run2, { recheck: true });
    expect(review.map((x) => `${x.source}:${x.contra}:${x.result}`)).toEqual(['code:keep:CONTRADICTORY']);
    const notes = r2.notes.join('\n');
    expect(notes).toMatch(/propose rule v2 \(build note 26\): proposals added to v1's 3 \(both_requests 2, swapped_read_back 1\); swapped ids read back 1/);
    expect(notes).toMatch(/code2 \(step 3 on the proposals only v2 keeps\): 2 requests; failed after retries: none; pairs CONSISTENT 1, SIMILAR 1, CONTRADICTORY 1/);
    expect(notes).toMatch(/contra3 \(step 4 on code2's CONTRADICTORY\) answers by segment: keep\.NDE 1/);
    expect(notes).toMatch(/CONTRADICTORY for the owner's review \(§8b\): 1 \(step 2 0, step 3 1\)/);
    // the readers take c2 like any composed run
    const { raw: s7raw } = await loadS7(w.f.db, C2);
    expect(s7raw).toBeDefined();
    for (const r of w.f.tables.rt_runs as Array<Record<string, any>>) if (r.stage === 'S3' || r.stage === 'S4') r.scope = 'full';
    const audit = await buildAudit(w.f.db, { s3RunId: w.s3RunId, s4RunId: C2, sizes: { details: 2, changes: 2 } });
    expect(Object.values(audit.key.items as Record<string, any>).filter((x) => x.kind === 's4_contradiction_review').map((x) => x.target_id)).toEqual(review.map((x) => reviewTargetId(x.detail_id_a, x.detail_id_b)));
    for (const r of w.f.tables.rt_runs as Array<Record<string, any>>) if (r.stage === 'S3' || r.stage === 'S4') r.scope = 'pilot';
    // code2 exists only after the chain's code step, and a c2 compose needs code2 completed when it has requests
    await expect(planV3Step(w.ctx, { step: 'code2', mode: 'pilot', base: 'rt-v3none', recall: false, env: ENV })).rejects.toThrow(/no map run/);
  });
  it('a c2 compose refuses while code2 has requests but no completed run', async () => {
    const w = await worldUpToS3(v2answers);
    const B = 'rt-v3v2-u';
    await runChain(w, B, ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'], { upstream: w.s3RunId });
    await expect(planCompose(w.ctx, { mode: 'pilot', base: B, recall: false, env: ENV, composeVersion: 'c2' })).rejects.toThrow(/step run rt-v3v2-u-code2 is not recorded; run --step code2 first/);
  });
});

describe('align-v3 command line', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'rt-v3-root-'));
  mkdirSync(path.dirname(path.join(root, PILOT_SHA_RELATIVE_PATH)), { recursive: true });
  writeFileSync(path.join(root, PILOT_SHA_RELATIVE_PATH), `sha256: ${PSHA}\nseed: rt-pilot-v1\n`);

  it('--estimate --dry-run makes no API call and writes nothing', async () => {
    const w = await worldUpToS3(answers);
    const before = JSON.stringify(w.f.tables);
    const lines: string[] = [];
    await main(['--pilot', '--step', 'map', '--estimate', '--dry-run', '--budget-usd', '5', '--run-id', 'rt-v3-d', '--upstream-run', w.s3RunId], {
      db: w.f.db, env: ENV, repoRoot: root, log: (l) => lines.push(l), makeClient: () => { throw new Error('the client must not be created'); },
    });
    expect(JSON.stringify(w.f.tables)).toBe(before);
    expect(lines.join('\n')).toMatch(/characters \/ 3\.5 approximation, no API call/);
    expect(lines.join('\n')).toMatch(/TOTAL WORST CASE/);
    expect(lines.join('\n')).toMatch(/DRY RUN: nothing was written/);
  }, 60_000);

  it('refuses a missing step or base, a cap on compose, --upstream-run on a later step and --submit of compose', async () => {
    const w = await worldUpToS3(answers);
    const d = { db: w.f.db, env: ENV, repoRoot: root, log: () => undefined, makeClient: () => { throw new Error('no client'); } };
    await expect(main(['--pilot', '--estimate', '--run-id', 'b'], d)).rejects.toThrow(/--step must be one of/);
    await expect(main(['--pilot', '--estimate', '--step', 'map'], d)).rejects.toThrow(/--run-id <base> is required/);
    await expect(main(['--pilot', '--estimate', '--step', 'compose', '--run-id', 'b', '--budget-usd', '1'], d)).rejects.toThrow(/code only/);
    await expect(main(['--pilot', '--submit', '--step', 'compose', '--run-id', 'b'], d)).rejects.toThrow(/sends nothing/);
    await expect(main(['--pilot', '--estimate', '--step', 'parts', '--run-id', 'b', '--upstream-run', 'x'], d)).rejects.toThrow(/--step map --estimate only/);
    await expect(main(['--full', '--estimate', '--step', 'map', '--run-id', 'b', '--recall-check'], d)).rejects.toThrow(/pilot step/);
    await expect(main(['--pilot', '--submit', '--step', 'map', '--run-id', 'nothing-here', '--budget-usd', '1'], d)).rejects.toThrow(/no rt_runs row nothing-here-map/);
  }, 60_000);
});
