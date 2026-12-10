/**
 * S4 align-v3, arm H (owner decision 2026-12-09; lib/config.ts S4V3; s4/v3-stage.ts). Paid steps; each is estimated, submitted and
 * collected on its own, with its own cap, and only after the step before it completed. In order, with one --run-id (the BASE, at most 24
 * characters; each step run is '<base>-<step>', the composed S4 run '<base>-c1', or '<base>-c2', ... with --compose-version):
 *
 *   npx tsx scripts/retelling-study/s4/align-v3.ts --pilot --step map --estimate --budget-usd <cap> --run-id <base> --upstream-run <S3 run>
 *   npx tsx scripts/retelling-study/s4/align-v3.ts --pilot --step map --submit   --budget-usd <cap> --run-id <base>
 *   npx tsx scripts/retelling-study/s4/align-v3.ts --pilot --step map --resume                     --run-id <base>
 *   ... the same three for --step parts, contra1, propose, code, contra2 ...
 *   npx tsx scripts/retelling-study/s4/align-v3.ts --pilot --step compose --estimate --run-id <base>       (code only, $0: records the run)
 *   npx tsx scripts/retelling-study/s4/align-v3.ts --pilot --step compose --resume   --run-id <base>       (writes the rows, completes)
 *
 * The recall check (§8a, pilot, RT_MODEL_RECALL; steps map, parts, propose, code, then compose): add --recall-check, give it its own base,
 * and give --step map --upstream-run <the completed primary composed run, '<base>-c1'>.
 *
 * Compose is code only: when its rules change, compose the same step runs again with --compose-version c2 (a new composed run id); no step
 * is paid for again. The readers (s6, s7, s8b) take the composed run id.
 *
 * Propose rule v2 (build note 26; compose c2 and later, lib/config.ts S4V3.proposeRules): after contra2, two more paid steps decide only the
 * proposals v2 keeps and v1 did not, then compose c2 reads every step:
 *
 *   ... --step code2   --estimate --budget-usd <cap> / --submit / --resume      (RT_MODEL_ALIGN, the code step's model)
 *   ... --step contra3 --estimate --budget-usd <cap> / --submit / --resume      (RT_MODEL_CONTRA; often nothing to send)
 *   ... --step compose --compose-version c2 --estimate / --resume
 *
 * --estimate counts input tokens with the free countTokens endpoint (an API call, no spend) and records an 'estimated' rt_runs row; with
 * --dry-run it makes no API call and writes nothing (characters / 3.5). Models come from RT_MODEL_ALIGN (map, parts, propose, code),
 * RT_MODEL_CONTRA (contra1, contra2) and RT_MODEL_RECALL (recall check): no model id is written in code.
 */
import path from 'path';
import { PILOT_SHA_RELATIVE_PATH, S4V3 } from '../lib/config';
import { CliError, gitSha, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { createAnthropicClient } from '../lib/env';
import { collectRun, estimateLines, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx } from '../lib/engine';
import { formatUsd, priceFor } from '../lib/model';
import { createRtServiceClient, rtTablesExist } from '../lib/supabase';
import { modeOf, type CliDeps } from '../lib/stage-cli';
import { V3NoRequests, chainHasStep, modelEnvOf, planCompose, planV3Step, recordCompose, stepModel, stepOrder, stepRunId, v3StepFromRun, writeCompose, type V3Chain } from './v3-stage';
import type { StepName } from './v3-logic';

const SCRIPT = 's4/align-v3.ts';
const STEPS = ['map', 'parts', 'contra1', 'propose', 'code', 'contra2', 'code2', 'contra3', 'compose'] as const;

/** The step after `step` in a chain (v2's code2 / contra3 after its own steps), or compose; and the compose version to give then. */
function nextStep(chain: Pick<V3Chain, 'steps'> | undefined, step: StepName): { next: StepName | 'compose'; composeVersion: string | null } {
  const order = stepOrder('v2').filter((s) => (chain ? chainHasStep(chain, s) : true));
  const i = order.indexOf(step);
  const next = i >= 0 ? order[i + 1] : undefined;
  if (next === undefined) return { next: 'compose', composeVersion: 'c2' };
  // after the chain's own steps: compose c1 (rule v1), or go on with code2 for rule v2
  return { next, composeVersion: null };
}

export const OPTIONS: Record<string, OptDef> = {
  pilot: { type: 'boolean', help: 'the pilot cohort' },
  full: { type: 'boolean', help: 'the whole S1 cohort' },
  'long-run': { type: 'boolean', help: 'exploratory long-run set' },
  step: { type: 'string', help: `one of ${STEPS.join(', ')}` },
  'run-id': { type: 'string', help: `the chain BASE (at most ${S4V3.maxBaseLength} characters of A-Za-z0-9_-): the composed run's id; step runs are <base>-<step>` },
  'upstream-run': { type: 'string', help: '--step map only: the completed S3 run (primary) or the completed primary composed run (--recall-check)' },
  'recall-check': { type: 'boolean', help: 'the §8a recall check (pilot; RT_MODEL_RECALL; steps map, parts, propose, code, compose)' },
  estimate: { type: 'boolean', help: 'build every request, count tokens, print the expected and worst-case cost, record the estimate; spends nothing' },
  'dry-run': { type: 'boolean', help: 'with --estimate: no API call (characters / 3.5) and no database write' },
  'budget-usd': { type: 'string', help: 'dollar cap of this step run (not for compose)' },
  submit: { type: 'boolean', help: 'SPENDS MONEY: submit the estimated step run (needs --budget-usd equal to the recorded cap)' },
  resume: { type: 'boolean', help: 'collect finished batches and store the receipts (compose: write the rows and complete the run)' },
  'no-wait': { type: 'boolean', help: 'with --resume: do not wait for batches that have not ended' },
  'poll-seconds': { type: 'string', help: 'polling interval while waiting (default 30)' },
  'adopt-batch': { type: 'string', help: 'adopt a batch whose creation response was lost (checked against the pending marker)' },
  'compose-version': { type: 'string', help: `--step compose only: the compose version, the suffix of the composed run id (default ${S4V3.composeVersion}; c2, c3, ... to compose the same step runs again under new rules)` },
};

function cap(v: string | boolean | undefined): number | undefined {
  if (v === undefined || v === false) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new CliError('--budget-usd must be a positive number');
  return n;
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const env = deps.env ?? process.env;
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText(SCRIPT, 'S4 align-v3 step runs and the composed run (paid steps; estimate first).', OPTIONS)); return; }
  const v = parsed.values;
  const actions = (['estimate', 'submit', 'resume'] as const).filter((a) => v[a] === true);
  if (actions.length !== 1) throw new CliError('give exactly one of --estimate, --submit, --resume');
  const action = actions[0];
  const mode = modeOf(v);
  const step = str(v.step) as (typeof STEPS)[number] | undefined;
  if (!step || !(STEPS as readonly string[]).includes(step)) throw new CliError(`--step must be one of ${STEPS.join(', ')}`);
  const base = str(v['run-id']);
  if (!base) throw new CliError('--run-id <base> is required: every align-v3 command names its chain');
  const recall = v['recall-check'] === true;
  if (recall && mode !== 'pilot') throw new CliError('the recall check is a pilot step (PROTOCOL 8a): use --pilot');
  if (v['dry-run'] === true && action !== 'estimate') throw new CliError('--dry-run only goes with --estimate');
  if (str(v['upstream-run']) !== undefined && !(step === 'map' && action === 'estimate')) throw new CliError('--upstream-run goes with --step map --estimate only');
  const budgetUsd = cap(v['budget-usd']);
  if (step === 'compose' && budgetUsd !== undefined) throw new CliError('the composed run is code only ($0): no --budget-usd');
  if (step === 'compose' && action === 'submit') throw new CliError('the composed run sends nothing: use --estimate (records it) and --resume (writes the rows)');
  const composeVersion = str(v['compose-version']);
  if (composeVersion !== undefined && step !== 'compose') throw new CliError('--compose-version goes with --step compose only');
  const db = deps.db ?? createRtServiceClient(deps.env);
  const pollSeconds = Number(str(v['poll-seconds']) ?? 30);
  const ctx: EngineCtx = {
    db, makeClient: deps.makeClient ?? (() => createAnthropicClient(env).client), log, now: deps.now ?? (() => new Date()),
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), pollMs: pollSeconds * 1000,
  };
  if (!(await rtTablesExist(db))) throw new CliError('rt_* tables do not exist yet (migration not applied)');
  const flags = `--${mode === 'long_run' ? 'long-run' : mode} --step ${step} --run-id ${base}${recall ? ' --recall-check' : ''}${composeVersion ? ` --compose-version ${composeVersion}` : ''}`;

  if (step === 'compose') {
    const c = await planCompose(ctx, { mode, base, recall, env, composeVersion });
    log(`S4 align-v3 compose ${action} (${mode}), run ${c.runId}: ${c.rows.length} rows from ${c.cps.length} pairs (code only, no API call, $0)`);
    if (action === 'estimate') {
      if (v['dry-run'] === true) { log('DRY RUN: nothing was written to the database and no API call was made.'); return; }
      const r = await recordCompose(ctx, c, { script: SCRIPT, gitSha: gitSha() });
      log(r === 'inserted' ? `recorded rt_runs ${c.runId} (status 'estimated', cost $0)` : `rt_runs ${c.runId} already records exactly these rows; nothing written`);
      log(`To write the rows: ${SCRIPT} ${flags} --resume`);
      return;
    }
    const r = await writeCompose(ctx, c);
    for (const n of r.notes) log(`  ${c.runId}: ${n}`);
    log(`${c.runId}: status ${r.status}; ${r.rowsWritten} rows written; no API call, cost $0`);
    return;
  }

  const runId = stepRunId(base, step as StepName);
  log(`S4 align-v3 ${step} ${action} (${mode}), run ${runId}`);
  if (action === 'estimate') {
    let planned: Awaited<ReturnType<typeof planV3Step>>;
    try {
      planned = await planV3Step(ctx, { step: step as StepName, mode, base, upstream: str(v['upstream-run']), recall, pilotShaFile: path.join(deps.repoRoot ?? path.resolve(__dirname, '..', '..', '..'), PILOT_SHA_RELATIVE_PATH), env });
    } catch (e) {
      if (!(e instanceof V3NoRequests)) throw e;
      const mapRun = await fetchRun(db, stepRunId(base, 'map'));
      log(`  ${e.message}. Nothing was written and no API call was made ($0).`);
      logNext(log, mode, base, recall, mapRun?.params.v3?.chain as V3Chain | undefined, step as StepName);
      return;
    }
    priceFor(planned.def.model);
    for (const n of planned.notes) log(`  ${n}`);
    const dry = v['dry-run'] === true;
    const outcome = await estimateRun(ctx, planned.def, { client: dry ? null : ctx.makeClient(), dryRun: dry, budgetUsd });
    for (const l of estimateLines(planned.def, outcome)) log(l);
    if (dry) { log('DRY RUN: nothing was written to the database and no API call was made.'); return; }
    if (budgetUsd === undefined) throw new CliError('--estimate needs --budget-usd (the cap of this step run) to record it');
    const res = await recordEstimate(ctx, { def: planned.def, scope: planned.scope, snapshotRunId: planned.snapshotRunId, params: planned.params, outcome, budgetUsd, script: SCRIPT, gitSha: gitSha() });
    log(res === 'inserted' ? `recorded rt_runs ${runId} (status 'estimated')` : `rt_runs ${runId} already records exactly these requests and this cap; nothing written`);
    log(`To submit: ${SCRIPT} ${flags} --submit --budget-usd ${budgetUsd}`);
    return;
  }
  const run = await fetchRun(db, runId);
  if (!run) throw new CliError(`no rt_runs row ${runId}; run --estimate first`);
  const chain = run.params.v3?.chain as V3Chain | undefined;
  if (run.stage !== 'S4' || run.params.v3?.step !== step || !chain) throw new CliError(`run ${runId} is not the align-v3 ${step} step run`);
  if ((chain.role === 'recall_check') !== recall) throw new CliError(`run ${runId} ${chain.role === 'recall_check' ? 'is a recall check; add --recall-check' : 'is not a recall check'}`);
  if (run.model !== stepModel(chain, step as StepName, env)) throw new CliError(`the model in ${modelEnvOf(chain, step as StepName)} differs from the one run ${runId} was estimated with; refusing (a model change needs a new estimate)`);
  const def = await v3StepFromRun(ctx, run);
  if (action === 'submit') {
    const r = await submitRun(ctx, def, run, { budgetUsd, adoptBatch: str(v['adopt-batch']) });
    log(`submitted ${r.requests} requests (${r.retries} retries) in ${r.batches} batch(es). Collect with: ${SCRIPT} ${flags} --resume`);
    return;
  }
  const res = await collectRun(ctx, def, run, { noWait: v['no-wait'] === true, adoptBatch: str(v['adopt-batch']) });
  log(`${runId}: status ${res.status}; ${res.stored} new raw responses, ${res.rowsWritten} receipts written; ${res.unresolved} unresolved requests (${res.retriesPending} waiting for a retry)`);
  log(`  usage so far: ${res.totals.requests} responses, ${res.totals.inputTokens} input, ${res.totals.outputTokens} output tokens, actual cost ${formatUsd(res.totals.costUsd)}`);
  if (res.waiting.length) log(`  still processing: ${res.waiting.join(', ')} (run --resume again later)`);
  if (res.allowanceExhausted.length) log(`  ${res.allowanceExhausted.length} request(s) failed beyond the retry allowance and were NOT retried (${'retry_allowance_exhausted'}): they follow the align-v3 failure rules and are counted in the compose flow`);
  if (res.retriesPending > 0) log(`  ${res.retriesPending} request(s) need a retry: ${SCRIPT} ${flags} --submit --budget-usd ${run.budget_usd} (retries stay within the cap)`);
  if (res.status === 'completed') logNext(log, mode, base, recall, chain, step as StepName);
}

function logNext(log: (l: string) => void, mode: string, base: string, recall: boolean, chain: V3Chain | undefined, step: StepName): void {
  const head = `${SCRIPT} --${mode === 'long_run' ? 'long-run' : mode}`;
  const tail = `--run-id ${base}${recall ? ' --recall-check' : ''} --estimate`;
  const { next, composeVersion } = nextStep(chain, step);
  if (next === 'compose') { log(`  next: ${head} --step compose ${tail} --compose-version ${composeVersion}`); return; }
  if (chain && chain.steps.includes(step) && !chain.steps.includes(next)) log(`  next: ${head} --step compose ${tail} (c1, propose rule v1), or for propose rule v2: ${head} --step ${next} ${tail} --budget-usd <cap>`);
  else log(`  next: ${head} --step ${next} ${tail} --budget-usd <cap>`);
}

if (isDirectRun('s4/align-v3') || isDirectRun('s4\\align-v3')) runCli(main);
