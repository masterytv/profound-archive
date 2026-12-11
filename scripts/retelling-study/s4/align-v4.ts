/**
 * S4 align-v4, "look-up" (owner decision 2026-12-10; S4-LOOKUP-DESIGN.md; lib/config.ts S4V4; s4/v4-stage.ts). Paid steps; each is
 * estimated, submitted and collected on its own, with its own cap, and only after the step before it completed. In order, with one
 * --run-id (the BASE, at most 24 characters; each step run is '<base>-<step>', the composed S4 run '<base>-c1'):
 *
 *   npx tsx scripts/retelling-study/s4/align-v4.ts --pilot --step enrich --estimate --budget-usd <cap> --run-id <base> --same-event-run <align-v3 map run>
 *   npx tsx scripts/retelling-study/s4/align-v4.ts --pilot --step enrich --submit   --budget-usd <cap> --run-id <base>
 *   npx tsx scripts/retelling-study/s4/align-v4.ts --pilot --step enrich --resume                     --run-id <base>
 *   ... the same three for --step lookup, code, contra ...
 *   npx tsx scripts/retelling-study/s4/align-v4.ts --pilot --step compose --estimate --run-id <base>   (code only, $0: records the run,
 *       nothing else)
 *   npx tsx scripts/retelling-study/s4/align-v4.ts --pilot --step compose --resume   --run-id <base>   (writes the supplementary details,
 *       then the rows; completes)
 *
 * Arm E (information only): --step lookup --arm e runs the look-up again at effort high ('<base>-lookupe'); --step compose --arm e
 * composes it as '<base>-e1' with the primary's code and contra answers for identical requests only.
 *
 * The recall check (§8a, pilot, RT_MODEL_RECALL; look-up only, on the primary's enrich answers): its own base, --recall-check, and on the
 * look-up's --estimate --upstream-run <the completed primary composed run> --same-event-run <the recall check's align-v3 map run>. When
 * it completes, --resume prints the comparison of the raw head answers (s6 builds the recall rulings from it).
 *
 * Steps code and contra may instead be answered in session (PROTOCOL §13 2026-12-11): s4/v4-insession.ts, run '<base>-<step>i', which the
 * chain then takes in place of '<base>-<step>'; this command refuses that step's API path from then on.
 *
 * --estimate counts input tokens with the free countTokens endpoint (an API call, no spend) and records an 'estimated' rt_runs row; with
 * --dry-run it makes no API call and writes nothing (characters / 3.5). Models come from RT_MODEL_ALIGN (enrich, lookup, code),
 * RT_MODEL_CONTRA (contra) and RT_MODEL_RECALL (recall check): no model id is written in code.
 */
import path from 'path';
import { PILOT_SHA_RELATIVE_PATH, S4V4 } from '../lib/config';
import { CliError, gitSha, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { createAnthropicClient } from '../lib/env';
import { collectRun, estimateLines, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx } from '../lib/engine';
import { formatUsd, priceFor } from '../lib/model';
import { createRtServiceClient, rtTablesExist } from '../lib/supabase';
import { modeOf, type CliDeps } from '../lib/stage-cli';
import {
  V4NoRequests, V4_RECALL_STEPS, V4_STEPS, planComposeV4, planV4Step, readV4RecallComparison, recordComposeV4, stepModelV4, stepRunIdV4, v4StepFromRun, v4StepOfRun, writeComposeV4,
  type Arm, type V4Step,
} from './v4-stage';

const SCRIPT = 's4/align-v4.ts';
const STEPS = [...V4_STEPS, 'compose'] as const;

export const OPTIONS: Record<string, OptDef> = {
  pilot: { type: 'boolean', help: 'the pilot cohort' },
  full: { type: 'boolean', help: 'the whole S1 cohort' },
  'long-run': { type: 'boolean', help: 'exploratory long-run set' },
  step: { type: 'string', help: `one of ${STEPS.join(', ')}` },
  'run-id': { type: 'string', help: `the chain BASE (at most ${S4V4.maxBaseLength} characters of A-Za-z0-9_-); step runs are <base>-<step>, the composed run <base>-c1` },
  'same-event-run': { type: 'string', help: 'the chain\'s first step only: the completed align-v3 map run whose same-event verdicts it uses' },
  'upstream-run': { type: 'string', help: '--recall-check --step lookup only: the completed primary align-v4 composed run' },
  'recall-check': { type: 'boolean', help: 'the §8a recall check (pilot; RT_MODEL_RECALL; look-up only)' },
  arm: { type: 'string', help: 'e: arm E, the look-up at effort high (--step lookup, then --step compose), information only' },
  effort: { type: 'string', help: 'high: the same as --arm e (the only effort that may be given)' },
  estimate: { type: 'boolean', help: 'build every request, count tokens, print the expected and worst-case cost, record the estimate; spends nothing' },
  'dry-run': { type: 'boolean', help: 'with --estimate: no API call (characters / 3.5) and no database write' },
  'budget-usd': { type: 'string', help: 'dollar cap of this step run (not for compose)' },
  submit: { type: 'boolean', help: 'SPENDS MONEY: submit the estimated step run (needs --budget-usd equal to the recorded cap)' },
  resume: { type: 'boolean', help: 'collect finished batches and store the receipts (compose: write the rows and complete the run)' },
  'no-wait': { type: 'boolean', help: 'with --resume: do not wait for batches that have not ended' },
  'poll-seconds': { type: 'string', help: 'polling interval while waiting (default 30)' },
  'adopt-batch': { type: 'string', help: 'adopt a batch whose creation response was lost (checked against the pending marker)' },
  'compose-version': { type: 'string', help: `--step compose only (default ${S4V4.composeVersion}; arm E ${S4V4.armEComposeVersion})` },
};

function cap(v: string | boolean | undefined): number | undefined {
  if (v === undefined || v === false) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new CliError('--budget-usd must be a positive number');
  return n;
}

function armOf(v: Record<string, string | boolean | undefined>): Arm {
  const arm = str(v.arm), effort = str(v.effort);
  if (arm !== undefined && arm !== 'e') throw new CliError('--arm takes e (arm E) only');
  if (effort !== undefined && effort !== 'high') throw new CliError('--effort takes high (arm E) only: the primary chain runs at its configured effort');
  return arm === 'e' || effort === 'high' ? 'e' : 'primary';
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const env = deps.env ?? process.env;
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText(SCRIPT, 'S4 align-v4 (look-up) step runs and the composed run (paid steps; estimate first).', OPTIONS)); return; }
  const v = parsed.values;
  const actions = (['estimate', 'submit', 'resume'] as const).filter((a) => v[a] === true);
  if (actions.length !== 1) throw new CliError('give exactly one of --estimate, --submit, --resume');
  const action = actions[0];
  const mode = modeOf(v);
  const step = str(v.step) as (typeof STEPS)[number] | undefined;
  if (!step || !(STEPS as readonly string[]).includes(step)) throw new CliError(`--step must be one of ${STEPS.join(', ')}`);
  const base = str(v['run-id']);
  if (!base) throw new CliError('--run-id <base> is required: every align-v4 command names its chain');
  const recall = v['recall-check'] === true;
  if (recall && mode !== 'pilot') throw new CliError('the recall check is a pilot step (PROTOCOL 8a): use --pilot');
  if (recall && !(V4_RECALL_STEPS as readonly string[]).includes(step)) throw new CliError(`the recall check runs ${V4_RECALL_STEPS.join(', ')} only (no compose: it is compared on the raw head answers)`);
  const arm = armOf(v);
  if (arm === 'e' && (recall || (step !== 'lookup' && step !== 'compose'))) throw new CliError('--arm e goes with the primary chain\'s --step lookup or --step compose only');
  if (v['dry-run'] === true && action !== 'estimate') throw new CliError('--dry-run only goes with --estimate');
  const sameEventRun = str(v['same-event-run']), upstream = str(v['upstream-run']);
  if ((sameEventRun !== undefined || upstream !== undefined) && action !== 'estimate') throw new CliError('--same-event-run and --upstream-run go with --estimate only');
  if (upstream !== undefined && !recall) throw new CliError('--upstream-run goes with --recall-check only');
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
  const flags = `--${mode === 'long_run' ? 'long-run' : mode} --step ${step} --run-id ${base}${recall ? ' --recall-check' : ''}${arm === 'e' ? ' --arm e' : ''}${composeVersion ? ` --compose-version ${composeVersion}` : ''}`;

  if (step === 'compose') {
    const dry = action === 'estimate' && v['dry-run'] === true;
    const c = await planComposeV4(ctx, { mode, base, env, composeVersion, arm });
    log(`S4 align-v4 compose ${action} (${mode}${arm === 'e' ? ', arm E' : ''}), run ${c.runId}: ${c.rows.length} rows from ${c.st.vps.length} pairs; supplementary details ${c.supp.total} (code only, no API call, $0)`);
    if (action === 'estimate') {
      if (dry) { log('DRY RUN: nothing was written to the database and no API call was made.'); return; }
      log(`  supplementary detail rows (rt_details of the look-up run, written at --resume): ${c.supp.present} already there (checked), ${c.supp.total - c.supp.present} to write`);
      const r = await recordComposeV4(ctx, c, { script: SCRIPT, gitSha: gitSha() });
      log(r === 'inserted' ? `recorded rt_runs ${c.runId} (status 'estimated', cost $0)` : `rt_runs ${c.runId} already records exactly these rows; nothing written`);
      log(`To write the rows: ${SCRIPT} ${flags} --resume`);
      return;
    }
    const r = await writeComposeV4(ctx, c);
    for (const n of r.notes) log(`  ${c.runId}: ${n}`);
    log(`${c.runId}: status ${r.status}; ${r.rowsWritten} rows written; no API call, cost $0`);
    return;
  }

  const s = step as V4Step;
  const runId = stepRunIdV4(base, s, arm);
  log(`S4 align-v4 ${step}${arm === 'e' ? ' (arm E)' : ''} ${action} (${mode}), run ${runId}`);
  if (action === 'estimate') {
    let planned: Awaited<ReturnType<typeof planV4Step>>;
    try {
      planned = await planV4Step(ctx, { step: s, mode, base, sameEventRun, upstream, recall, arm, pilotShaFile: path.join(deps.repoRoot ?? path.resolve(__dirname, '..', '..', '..'), PILOT_SHA_RELATIVE_PATH), env });
    } catch (e) {
      if (!(e instanceof V4NoRequests)) throw e;
      log(`  ${e.message}. Nothing was written and no API call was made ($0).`);
      logNext(log, mode, base, recall, s, arm);
      return;
    }
    const dry = v['dry-run'] === true;
    // the cap is checked before any token count (a count is an API call)
    if (!dry && budgetUsd === undefined) throw new CliError('--estimate needs --budget-usd (the cap of this step run) to record it');
    priceFor(planned.def.model);
    for (const n of planned.notes) log(`  ${n}`);
    const outcome = await estimateRun(ctx, planned.def, { client: dry ? null : ctx.makeClient(), dryRun: dry, budgetUsd });
    for (const l of estimateLines(planned.def, outcome)) log(l);
    if (dry) { log('DRY RUN: nothing was written to the database and no API call was made.'); return; }
    if (budgetUsd === undefined) throw new Error('unreachable: the cap was checked above');
    const res = await recordEstimate(ctx, { def: planned.def, scope: planned.scope, snapshotRunId: planned.snapshotRunId, params: planned.params, outcome, budgetUsd, script: SCRIPT, gitSha: gitSha() });
    log(res === 'inserted' ? `recorded rt_runs ${runId} (status 'estimated')` : `rt_runs ${runId} already records exactly these requests and this cap; nothing written`);
    log(`To submit: ${SCRIPT} ${flags} --submit --budget-usd ${budgetUsd}`);
    return;
  }
  const run = await fetchRun(db, runId);
  if (!run) throw new CliError(`no rt_runs row ${runId}; run --estimate first`);
  const rec = v4StepOfRun(run);
  if (run.stage !== 'S4' || rec.step !== s || !rec.chain || rec.arm !== arm) throw new CliError(`run ${runId} is not the align-v4 ${step}${arm === 'e' ? ' (arm E)' : ''} step run`);
  if ((rec.chain.role === 'recall_check') !== recall) throw new CliError(`run ${runId} ${rec.chain.role === 'recall_check' ? 'is a recall check; add --recall-check' : 'is not a recall check'}`);
  if (run.model !== stepModelV4(rec.chain, s, env)) throw new CliError(`the model in ${rec.chain.model_env[s]} differs from the one run ${runId} was estimated with; refusing (a model change needs a new estimate)`);
  const def = await v4StepFromRun(ctx, run);
  if (action === 'submit') {
    const r = await submitRun(ctx, def, run, { budgetUsd, adoptBatch: str(v['adopt-batch']) });
    log(`submitted ${r.requests} requests (${r.retries} retries) in ${r.batches} batch(es). Collect with: ${SCRIPT} ${flags} --resume`);
    return;
  }
  const res = await collectRun(ctx, def, run, { noWait: v['no-wait'] === true, adoptBatch: str(v['adopt-batch']) });
  log(`${runId}: status ${res.status}; ${res.stored} new raw responses, ${res.rowsWritten} receipts written; ${res.unresolved} unresolved requests (${res.retriesPending} waiting for a retry)`);
  log(`  usage so far: ${res.totals.requests} responses, ${res.totals.inputTokens} input, ${res.totals.outputTokens} output tokens, actual cost ${formatUsd(res.totals.costUsd)}`);
  if (res.waiting.length) log(`  still processing: ${res.waiting.join(', ')} (run --resume again later)`);
  if (res.allowanceExhausted.length) log(`  ${res.allowanceExhausted.length} request(s) failed beyond the retry allowance and were NOT retried: they follow the align-v4 failure rules and are counted in the compose flow`);
  if (res.retriesPending > 0) log(`  ${res.retriesPending} request(s) need a retry: ${SCRIPT} ${flags} --submit --budget-usd ${run.budget_usd} (retries stay within the cap)`);
  if (res.status !== 'completed') return;
  if (recall) { for (const l of (await readV4RecallComparison(ctx, base)).lines) log(`  ${l}`); return; }
  logNext(log, mode, base, recall, s, arm);
}

function logNext(log: (l: string) => void, mode: string, base: string, recall: boolean, step: V4Step, arm: Arm): void {
  const head = `${SCRIPT} --${mode === 'long_run' ? 'long-run' : mode}`;
  if (recall) return;
  if (arm === 'e') { log(`  next: ${head} --step compose --run-id ${base} --arm e --estimate`); return; }
  const i = V4_STEPS.indexOf(step);
  const next = V4_STEPS[i + 1];
  log(next ? `  next: ${head} --step ${next} --run-id ${base} --estimate --budget-usd <cap>` : `  next: ${head} --step compose --run-id ${base} --estimate`);
}

if (isDirectRun('s4/align-v4') || isDirectRun('s4\\align-v4')) runCli(main);
