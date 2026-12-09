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
import { assertBase, planCompose, planV3Step, readOutcomes, readV3Review, recordCompose, stepRunId, v3StepFromRun, writeCompose } from '../s4/v3-stage';
import type { StepName } from '../s4/v3-logic';
import { ENV, HAIKU, PSHA, SHAFILE, worldUpToS3, type Answerer } from './v3-world';

const BASE = 'rt-v3-t';
const START_BACK = 'So the accident happened on a rainy night';
const START_NDE = 'The doctors said my heart stopped on the table';

const mapYes = JSON.stringify({
  same_event: 'yes', event_quote_a: START_NDE, event_quote_b: START_NDE,
  parts: [
    { label: 'the accident', start_quote_a: START_BACK, start_quote_b: START_BACK },
    { label: 'heart and tunnel', start_quote_a: START_NDE, start_quote_b: START_NDE },
    { label: 'a part only telling A covers', start_quote_a: 'a quote that is not in the transcript', start_quote_b: null },
  ],
});
const mapUnverified = JSON.stringify({ same_event: 'yes', event_quote_a: 'words the experiencer never said at all', event_quote_b: START_NDE, parts: [] });
const pair = (a: string, b: string, code: string, sub: string | null = null) => ({ a_id: a, b_id: b, change_code: code, similar_subtype: sub });

/** pair p0: its second part request never parses (a failed step 2); pair p3: its map evidence never verifies (a failed step 1). */
const answers: Answerer = (pass, key) => {
  switch (pass) {
    case 's4m': return key === 'p3' ? mapUnverified : mapYes;
    case 's4a': return key.endsWith('-u0') ? JSON.stringify({ pairs: [pair('A1', 'B1', 'CONSISTENT')], others: [] })
      : key === 'p0-u1' ? 'not json' : JSON.stringify({ pairs: [pair('A2', 'B2', 'CONTRADICTORY')], others: [] });
    case 's4q': return key.includes('-a') ? JSON.stringify({ proposals: [{ id: 'A2', candidate_id: 'B2' }, { id: 'A3', candidate_id: 'B3' }] }) : JSON.stringify({ proposals: [{ id: 'B3', candidate_id: 'A3' }] });
    case 's4k': return JSON.stringify({ pairs: [pair('A3', 'B3', 'CONTRADICTORY')], others: [{ id: 'A3', kind: 'aside', earlier_id: null }] });
    case 's4c': return key.startsWith('p') && seenContra.has(key) ? JSON.stringify({ answer: 'keep', similar_subtype: null, reason: 'x' }) : (seenContra.add(key), JSON.stringify({ answer: 'not_same', similar_subtype: null, reason: 'x' }));
    default: throw new Error(`pass ${pass}`);
  }
};
/** contra-1 says not_same to the first question of each key, contra-2 (the same keys again, another run) says keep */
const seenContra = new Set<string>();

async function runChain(w: Awaited<ReturnType<typeof worldUpToS3>>, base: string, steps: StepName[], o: { recall?: boolean; upstream?: string; env?: Record<string, string>; sampleSize?: number }) {
  for (const step of steps) {
    const p = await planV3Step(w.ctx, { step, mode: 'pilot', base, upstream: step === 'map' ? o.upstream : undefined, recall: o.recall === true, pilotShaFile: SHAFILE, env: o.env ?? ENV, sampleSize: o.sampleSize });
    expect(await w.cycle(p.def, p.params)).toBe('completed');
  }
  const c = await planCompose(w.ctx, { mode: 'pilot', base, recall: o.recall === true, env: o.env ?? ENV });
  expect(await recordCompose(w.ctx, c, { script: 't', gitSha: null })).toBe('inserted');
  expect(await recordCompose(w.ctx, c, { script: 't', gitSha: null })).toBe('same');
  const r = await writeCompose(w.ctx, c);
  return { c, r };
}

describe('S4 align-v3 chain', () => {
  it('runs every step as its own run, composes attempt-1 rows that the S4 readers take, and follows the failure rules', async () => {
    seenContra.clear();
    const w = await worldUpToS3(answers);
    const { c, r } = await runChain(w, BASE, ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'], { upstream: w.s3RunId });
    expect(r.status).toBe('completed');
    const runs = w.f.tables.rt_runs;
    // one prompt and one model per run; max_tokens fixed per step
    for (const step of ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'] as const) {
      const run = runs.find((x) => x.id === stepRunId(BASE, step))!;
      expect(run.status).toBe('completed');
      expect((run.params as any).prompt.name).toBe(S4V3.steps[step].promptName);
      expect((run.params as any).model_env).toBe(S4V3.steps[step].modelEnv);
      const sent = w.client.created.flatMap((b) => b.requests).filter((q) => q.custom_id.startsWith(`${stepRunId(BASE, step)}_`));
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every((q) => q.params.max_tokens === S4V3.steps[step].maxTokens && q.custom_id.length <= 64)).toBe(true);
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

    const rows = w.f.tables.rt_alignments.filter((x) => x.run_id === BASE);
    expect(rows.every((x) => x.attempt === 1 && x.check_role === 'primary')).toBe(true);
    const byPair = (idx: number) => rows.filter((x) => x.pair_id === (c.chain.plan.pairs[idx].pair_id));
    // p3: the map's evidence never verified (3 attempts within the allowance): excluded, judgement row only
    expect(byPair(3).map((x) => x.error)).toEqual(['same_event_evidence_unverified']);
    // p0: its second part request failed: those 4 details are invalid detail_not_aligned rows, never ONLY_A / ONLY_B; the pair stays in
    expect(byPair(0).filter((x) => x.error === 'detail_not_aligned')).toHaveLength(4);
    expect(byPair(0).filter((x) => x.valid === true).map((x) => x.change_code)).toEqual(['CONSISTENT']);
    // p1, p2: A1-B1 by step 2; A2-B2 CONTRADICTORY unpaired by contra-1 (not_same) and NOT paired again by step 3; A3-B3 CONTRADICTORY by step 3, kept by contra-2
    for (const idx of [1, 2]) {
      const v = byPair(idx).filter((x) => x.valid === true);
      expect(v.map((x) => x.change_code).sort()).toEqual(['CONSISTENT', 'CONTRADICTORY', 'NEW', 'OMITTED']);
      expect(v.every((x) => x.covered === true && typeof x.story_part === 'string' && !String(x.story_part).startsWith('v3:'))).toBe(true);
      // each row records the step that decided it
      const hash = (name: string, v: string) => loadStagePrompt(name, v).sha256;
      expect(v.find((x) => x.change_code === 'CONSISTENT')!.prompt_hash).toBe(hash('align', 'v3'));
      expect(v.find((x) => x.change_code === 'OMITTED')!.prompt_hash).toBe(hash('map', 'v1'));
      const raw = new Map(w.f.tables.rt_raw_responses.map((x) => [x.id, x.run_id]));
      expect(raw.get(v.find((x) => x.change_code === 'CONTRADICTORY')!.raw_response_id)).toBe(stepRunId(BASE, 'code'));
      expect(raw.get(v.find((x) => x.change_code === 'CONSISTENT')!.raw_response_id)).toBe(stepRunId(BASE, 'parts'));
    }
    // the S4 flow reads the composed run like any S4 run
    const flow = await readSameEventFlow(w.f.db, BASE, c.chain.plan.pairs);
    expect(flow.pairs).toMatchObject({ total: 4, yes: 3, unverified: 1, aligned: 3 });
    // every CONTRADICTORY of step 2 or 3 goes to review with step 4's answer, the unpaired ones included
    const review = await readV3Review(w.ctx, (await fetchRun(w.f.db, BASE))!);
    expect(review.map((x) => `${x.source}:${x.contra}`).sort()).toEqual(['code:keep', 'code:keep', 'parts:not_same', 'parts:not_same']);
    // a flow line for every failure case
    const notes = r.notes.join('\n');
    expect(notes).toMatch(/SAME-EVENT FLOW: 4 pairs: same event yes 3/);
    expect(notes).toMatch(/unverified after 3 billed attempts: 1/);            // the map run's attempts, not the composed row's attempt 1
    expect(notes).toMatch(/map: 9 story parts, 6 units .* start quotes that did not verify: 3/);
    expect(notes).toMatch(/parts: 6 requests; failed after retries: json_parse_error 1 -> 4 details stored as invalid 'detail_not_aligned'/);
    expect(notes).toMatch(/propose: 4 requests; failed after retries: none; proposals kept 2, same pair from both sides 2; dropped: rejected_by_contra 2/);
    expect(notes).toMatch(/code: 2 requests; .* CONTRADICTORY 2; dropped: other_in_code_step 2/);
    expect(notes).toMatch(/contra-1 .* not_same\.NDE 2/);
    expect(notes).toMatch(/CONTRADICTORY for the owner's review \(§8b\): 4 \(step 2 2, step 3 2\); step 4 said keep 2, .* not the same detail 2/);
    // the composed run is code only; the old S4 entry point refuses align-v3 runs
    expect((await fetchRun(w.f.db, BASE))!.actual_cost_usd).toBe(0);
    await expect(s4FromRun(w.ctx, (await fetchRun(w.f.db, BASE))!)).rejects.toThrow(/align-v3 run: use s4\/align-v3\.ts/);
    // a step run is rebuilt from the runs before it (as --submit / --resume do), and an idempotent second compose writes nothing
    const again = await v3StepFromRun(w.ctx, (await fetchRun(w.f.db, stepRunId(BASE, 'propose')))!);
    expect(again.keys).toHaveLength(4);
    expect((await writeCompose(w.ctx, c)).rowsWritten).toBe(0);
    // receipts are read back as outcomes: one per request key
    expect((await readOutcomes(w.f.db, stepRunId(BASE, 'map'))).get('p3')).toMatchObject({ ok: false, error: 'same_event_evidence_unverified' });

    // the recall check: steps 1 to 3 on RT_MODEL_RECALL, its own coin, no step 4
    const renv = { ...ENV, RT_MODEL_RECALL: HAIKU };
    await expect(planV3Step(w.ctx, { step: 'map', mode: 'pilot', base: 'rt-v3r-t', upstream: BASE, recall: true, env: { ...ENV, RT_MODEL_RECALL: ENV.RT_MODEL_ALIGN }, sampleSize: 3 })).rejects.toThrow(/same model the primary/);
    const rc = await runChain(w, 'rt-v3r-t', ['map', 'parts', 'propose', 'code'], { recall: true, upstream: BASE, env: renv, sampleSize: 3 });
    const rcRun = (await fetchRun(w.f.db, 'rt-v3r-t'))!;
    expect(rcRun.params.recall_check).toMatchObject({ primary_run_id: BASE, model_env: 'RT_MODEL_RECALL', sample_size: 3 });
    expect(rcRun.params.order_seed).not.toBe((await fetchRun(w.f.db, BASE))!.params.order_seed);
    expect(w.f.tables.rt_alignments.filter((x) => x.run_id === 'rt-v3r-t').every((x) => x.check_role === 'recall_check' && x.model === HAIKU)).toBe(true);
    expect(w.f.tables.rt_runs.some((x) => String(x.id).startsWith('rt-v3r-t-contra'))).toBe(false);
    expect(rc.r.notes.join('\n')).toMatch(/RECALL CHECK \(PROTOCOL 8a\): 3 pairs/);
    expect(rc.r.notes.join('\n')).toMatch(/no step 4 in this chain/);
    await expect(planV3Step(w.ctx, { step: 'contra1', mode: 'pilot', base: 'rt-v3r-t', recall: true, env: renv })).rejects.toThrow(/has no contra1 step/);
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
