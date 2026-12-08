/**
 * The command line shared by s2/segment.ts, s3/extract.ts and s4/align.ts.
 *
 *   --estimate --budget-usd <cap>   build every request, count tokens, print the expected cost per stage and the total,
 *                                   refuse when it exceeds the cap, record an 'estimated' rt_runs row
 *                                   (with --dry-run: no API call, no database write)
 *   --submit --budget-usd <cap>     the only way to spend money; the cap must equal the estimate's (PROTOCOL section 7 calls
 *                                   it --confirm-spend, which is accepted as an alias). Refused unless the run's worst case
 *                                   (every first attempt + the retry allowance of 10% of the requests) fits the cap. One submit at a time.
 *   --resume                        collect finished batches, store raw responses, parse, write rows, record actual cost
 *   --adopt-batch / --void-pending  recovery after a lost submission response
 *   --recall-check (S4, pilot)      the contradiction recall check of PROTOCOL 8a: a separate run that re-aligns 15 seeded pilot
 *                                   pairs with the other model; --upstream-run is then the primary S4 pilot run
 *   --recall-report                 read-only: the disagreements of a recall run, for the owner
 *   --repair-truncated (S2, --pilot) with --estimate / --submit / --cancel: the ONE-TIME repair of the S2 pilot (owner decision 2026-12-08). Re-submits, as new
 *                                   attempts of the same run, only the requests whose latest attempt was cut off at max_tokens below 64,000, each once,
 *                                   at max_tokens 64,000. Same gates as any run: its own estimate and cap (recorded as rt_runs `<run>-repair`), then --submit
 *                                   with the same cap. Collect with the ordinary --resume; --cancel abandons an unsubmitted repair. There is no other way to raise max_tokens of an existing run.
 *   --reparse-from <S3 run> (S3 only; --pilot or --full; needs a NEW --run-id): derives a new S3 run from the STORED raw responses of a completed
 *                                   S3 run under the current detail segment rule (reassign-v1). No API call, no spend, no --budget-usd: --estimate (dry
 *                                   parse; records the run row at $0, or nothing with --dry-run), then --resume (writes the rows, completes the run).
 * Exactly one of --pilot / --full / --long-run picks the cohort. Nothing here ever updates or deletes an existing row.
 */
import path from 'path';
import type Anthropic from '@anthropic-ai/sdk';
import { PILOT_SAMPLE_RELATIVE_PATH, PILOT_SHA_RELATIVE_PATH, STUDY_BUDGET_USD, STUDY_DATE_TAG, type PaidStage, type StudyMode } from './config';
import { CliError, gitSha, helpText, parseCli, str, type OptDef } from './cli';
import { createAnthropicClient, requireEnv, type Env } from './env';
import {
  assertNotReparse, cancelRepair, collectRun, estimateLines, estimateRepair, estimateRun, fetchRun, recordEstimate, recordRepairEstimate, repairEstimateLines, repairRunIdOf, reparseRun, submitRepair, submitRun,
  type EngineCtx, type ReparseStageDef, type RunRow, type StageDef,
} from './engine';
import { formatProjection, projectFullFromPilot } from './estimate';
import { formatUsd, priceFor, requestCostUsd } from './model';
import { voidPending } from './batch-rt';
import { rtTablesExist, createRtServiceClient, type Db } from './supabase';
import { defaultRunId, modelFor } from './stage-common';

export interface Planned {
  def: StageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  groups: Map<string, string | null>;
  s1RunId: string;
  notes: string[];
}

export interface PlanArgs {
  mode: StudyMode;
  runId?: string;
  upstream?: string;
  maxTokens?: number;
  snapshotRunId?: string;
  s1RunId?: string;
  pilotSha?: string;
  pilotFile?: string;
  /** research/retelling-study/results/pilot-sample.sha256 (the committed record of the pilot sample). */
  pilotShaFile?: string;
  recallCheck?: boolean;
  env: Env;
}

export interface StageHooks {
  stage: PaidStage;
  script: string;
  summary: string;
  plan(ctx: EngineCtx, a: PlanArgs): Promise<Planned>;
  fromRun(ctx: EngineCtx, run: RunRow, env: Env): Promise<StageDef>;
  /** S4 only: the recall check of PROTOCOL 8a (planned with the OTHER model, see s4/recall.ts). */
  planRecall?(ctx: EngineCtx, a: PlanArgs): Promise<Planned>;
  recallReport?(ctx: EngineCtx, run: RunRow): Promise<string[]>;
  /** S3 only: the re-parse of a completed run's stored raw responses under another detail segment rule (s3/reparse.ts). */
  reparse?: {
    plan(ctx: EngineCtx, a: { mode: StudyMode; runId: string; sourceRunId: string; pilotShaFile: string }): Promise<{ def: StageDef; scope: 'pilot' | 'full' | null; snapshotRunId: string; params: Record<string, unknown>; notes: string[] }>;
    record(ctx: EngineCtx, planned: never, o: { script: string; gitSha: string | null }): Promise<'inserted' | 'same'>;
    /** After the rows are written, before the run is completed: compares what the parse gives with what the estimate recorded; throws on a difference. */
    verify(ctx: EngineCtx, def: ReparseStageDef, source: RunRow, run: RunRow): Promise<void>;
  };
}

export interface CliDeps {
  db?: Db;
  makeClient?: () => Anthropic;
  log?: (line: string) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  env?: Env;
  /** Repo root for the pilot sample (tests point it at a temp dir). */
  repoRoot?: string;
}

export const OPTIONS: Record<string, OptDef> = {
  pilot: { type: 'boolean', help: 'the 36 people of out/pilot_sample.json (S2 needs --pilot-sha the first time)' },
  full: { type: 'boolean', help: 'the whole S1 cohort (cap of 4 tellings per person)' },
  'long-run': { type: 'boolean', help: 'exploratory: everyone with 10 or more tellings after S1, all tellings, all consecutive pairs' },
  'pilot-sha': { type: 'string', help: 'SHA-256 of out/pilot_sample.json (printed by s1/pilot-sample.ts); the run refuses if the file differs' },
  'run-id': { type: 'string', help: 'run id (default rt-<stage>-<mode>-20261207); at most 32 characters of A-Za-z0-9_-' },
  'upstream-run': { type: 'string', help: 'S3: the completed S2 run; S4: the completed S3 run (default: the same mode)' },
  'snapshot-run': { type: 'string', help: 'frozen S0 run (default rt-s0-20261207)' },
  's1-run': { type: 'string', help: 'recorded S1 run (default rt-s1-20261207)' },
  estimate: { type: 'boolean', help: 'print the cost estimate and record it; spends nothing' },
  'dry-run': { type: 'boolean', help: 'with --estimate: no API call (characters/3.5 approximation) and no database write' },
  'budget-usd': { type: 'string', help: `explicit dollar cap for this run (whole-study budget ${STUDY_BUDGET_USD})` },
  'max-tokens': { type: 'string', help: 'FLOOR of max_tokens per request (default per stage); each request is sized up from its expected output, capped at 64,000; part of the estimate' },
  submit: { type: 'boolean', help: 'SPENDS MONEY: submit the estimated requests (needs --budget-usd equal to the estimate cap)' },
  'confirm-spend': { type: 'boolean', help: 'alias of --submit (the name PROTOCOL section 7 uses)' },
  'repair-truncated': { type: 'boolean', help: 'S2 --pilot only, with --estimate or --submit: ONE-TIME repair: re-submit once, at max_tokens 64,000, the requests whose latest attempt was cut off at max_tokens below 64,000 (own estimate and cap; collect with --resume)' },
  cancel: { type: 'boolean', help: 'with --repair-truncated: abandon a RECORDED but UNSUBMITTED repair (sets rt_runs <run>-repair to canceled; refused once it holds a batch). Final: the repair cannot be re-estimated under this run id' },
  'recall-check': { type: 'boolean', help: 'S4, with --pilot: the contradiction recall check (PROTOCOL 8a): 15 seeded pilot pairs re-aligned by the OTHER model; --upstream-run = the primary S4 run' },
  'recall-report': { type: 'boolean', help: 'read-only: print the recall run\'s disagreements with the primary run (ids only)' },
  'reparse-from': { type: 'string', help: 'S3 only, with --estimate or --resume and a NEW --run-id: re-derive the rows from the STORED raw responses of this completed S3 run under the current detail segment rule (no API call, $0)' },
  resume: { type: 'boolean', help: 'collect finished batches and store the results (never submits)' },
  'no-wait': { type: 'boolean', help: 'with --resume: do not wait for batches that have not ended' },
  'poll-seconds': { type: 'string', help: 'polling interval while waiting (default 30)' },
  'adopt-batch': { type: 'string', help: 'adopt a batch whose creation response was lost (checked against the pending marker)' },
  'void-pending': { type: 'string', help: 'release a pending marker whose batch could not be found (30+ minutes old, re-checked)' },
};

function numOpt(v: string | boolean | undefined, name: string): number | undefined {
  if (v === undefined || v === false) return undefined;
  const n = typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) throw new CliError(`--${name} must be a positive number`);
  return n;
}

export function modeOf(values: Record<string, string | boolean | undefined>): StudyMode {
  const picked = (['pilot', 'full', 'long-run'] as const).filter((k) => values[k] === true);
  if (picked.length !== 1) throw new CliError('give exactly one of --pilot, --full, --long-run');
  return picked[0] === 'long-run' ? 'long_run' : picked[0];
}

export async function runStage(hooks: StageHooks, argv: string[], deps: CliDeps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const env = deps.env ?? process.env;
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText(hooks.script, hooks.summary, OPTIONS)); return; }
  const v = parsed.values;
  const actions = ([
    v.estimate === true && 'estimate', (v.submit === true || v['confirm-spend'] === true) && 'submit', v.resume === true && 'resume',
    str(v['void-pending']) !== undefined && 'void-pending', v['recall-report'] === true && 'recall-report', v.cancel === true && 'cancel',
  ].filter(Boolean)) as Array<'estimate' | 'submit' | 'resume' | 'void-pending' | 'recall-report' | 'cancel'>;
  if (actions.length !== 1) throw new CliError('give exactly one of --estimate, --submit (or --confirm-spend), --resume, --void-pending <marker>, --recall-report (or --repair-truncated --cancel)');
  if (v.cancel === true && v['repair-truncated'] !== true) throw new CliError('--cancel goes only with --repair-truncated (it cancels a recorded, unsubmitted repair)');
  const action = actions[0];
  const mode = modeOf(v);
  const recall = v['recall-check'] === true || action === 'recall-report';
  if (recall && (hooks.stage !== 'S4' || !hooks.planRecall)) throw new CliError('--recall-check and --recall-report belong to the S4 script (s4/align.ts)');
  if (recall && mode !== 'pilot') throw new CliError('the recall check is a pilot step (PROTOCOL 8a): use --pilot');
  const runId = str(v['run-id']) ?? (recall ? `rt-s4-recall-${STUDY_DATE_TAG}` : defaultRunId(hooks.stage, mode));
  const budgetUsd = numOpt(v['budget-usd'], 'budget-usd');
  if (v['dry-run'] === true && action !== 'estimate') throw new CliError('--dry-run only goes with --estimate');
  const pollSeconds = numOpt(v['poll-seconds'], 'poll-seconds') ?? 30;
  const db = deps.db ?? createRtServiceClient(deps.env);
  const ctx: EngineCtx = {
    db, makeClient: deps.makeClient ?? (() => createAnthropicClient(env).client), log, now: deps.now ?? (() => new Date()),
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), pollMs: pollSeconds * 1000,
  };
  log(`${hooks.stage} ${action} (${mode}), run ${runId}`);
  // a run under a non-default id must be named again on every later command (submit, resume): the hints below say so
  const idFlag = ((!recall && runId !== defaultRunId(hooks.stage, mode)) || (recall && runId !== `rt-s4-recall-${STUDY_DATE_TAG}`)) ? ` --run-id ${runId}` : '';

  const reparseFrom = str(v['reparse-from']);
  if (reparseFrom !== undefined) {
    if (!hooks.reparse || hooks.stage !== 'S3') throw new CliError('--reparse-from belongs to the S3 script (s3/extract.ts)');
    if (action !== 'estimate' && action !== 'resume') throw new CliError('--reparse-from goes with --estimate or --resume only (a re-parse spends nothing: there is no --submit)');
    if (mode === 'long_run') throw new CliError('--reparse-from is for --pilot or --full');
    if (str(v['run-id']) === undefined) throw new CliError('--reparse-from needs an explicit --run-id: the re-parse is a NEW run');
    if (v['budget-usd'] !== undefined || v['max-tokens'] !== undefined || v['recall-check'] === true || v['repair-truncated'] === true) throw new CliError('--reparse-from spends nothing and sends nothing: no --budget-usd, --max-tokens, --recall-check or --repair-truncated');
    if (action === 'estimate') {
      if (!(await rtTablesExist(db))) throw new CliError('rt_* tables do not exist yet (migration not applied)');
      const root = deps.repoRoot ?? path.resolve(__dirname, '..', '..', '..');
      const planned = await hooks.reparse.plan(ctx, { mode, runId, sourceRunId: reparseFrom, pilotShaFile: path.join(root, PILOT_SHA_RELATIVE_PATH) });
      for (const n of planned.notes) log(`  ${n}`);
      if (v['dry-run'] === true) { log('DRY RUN: nothing was written to the database and no API call was made.'); return; }
      const res = await hooks.reparse.record(ctx, planned as never, { script: hooks.script, gitSha: gitSha() });
      log(res === 'inserted' ? `recorded rt_runs ${runId} (status 'estimated', cost $0)` : `rt_runs ${runId} already records exactly this re-parse; nothing written`);
      log(`To write the rows: ${hooks.script} --${mode} --reparse-from ${reparseFrom} --resume --run-id ${runId}`);
      return;
    }
    const run = await fetchRun(db, runId);
    if (!run) throw new CliError(`no rt_runs row ${runId}; run --reparse-from ${reparseFrom} --estimate first`);
    if (run.stage !== hooks.stage) throw new CliError(`run ${runId} is stage ${run.stage}, not ${hooks.stage}`);
    const recorded = (run.params.reparse_of as { run_id?: string } | undefined)?.run_id;
    if (recorded !== reparseFrom) throw new CliError(`run ${runId} ${recorded ? `re-parses ${recorded}, not ${reparseFrom}` : 'is not a re-parse'}`);
    const source = await fetchRun(db, reparseFrom);
    if (!source) throw new CliError(`no rt_runs row ${reparseFrom}`);
    const def = (await hooks.fromRun(ctx, run, env)) as ReparseStageDef;
    if (typeof def.reparseInputs !== 'function') throw new CliError('this stage cannot be re-parsed');
    const res = await reparseRun(ctx, def, source, run, { verify: () => hooks.reparse!.verify(ctx, def, source, run) });
    for (const n of res.notes) log(`  ${runId}: ${n}`);
    log(`${runId}: status ${res.status}; ${res.responses} stored responses of ${reparseFrom} parsed, ${res.rowsWritten} rows written; no API call, cost $0`);
    return;
  }

  if (v['repair-truncated'] === true) {
    if (hooks.stage !== 'S2') throw new CliError('--repair-truncated belongs to the S2 script (s2/segment.ts) and is a one-time repair of the S2 pilot');
    if (mode !== 'pilot') throw new CliError('--repair-truncated is the one-time repair of the S2 pilot: use --pilot');
    if (action !== 'estimate' && action !== 'submit' && action !== 'cancel') throw new CliError('--repair-truncated goes with --estimate, --submit or --cancel only; collect the repair with the ordinary --resume');
    if (numOpt(v['max-tokens'], 'max-tokens') !== undefined) throw new CliError('--repair-truncated always uses max_tokens 64,000; --max-tokens is not accepted');
    await runRepair(hooks, ctx, { action, runId, budgetUsd, dry: v['dry-run'] === true, env, adoptBatch: str(v['adopt-batch']) });
    return;
  }

  if (action === 'estimate') {
    if (await rtTablesExist(db)) assertNotReparse((await fetchRun(db, runId)) ?? { id: runId, params: {} }, '--estimate');
    if (!(await rtTablesExist(db))) throw new CliError('rt_* tables do not exist yet (migration not applied)');
    if (!recall) priceFor(modelFor(hooks.stage, env));          // refuses here, before anything is read, when the price table has no row
    const root = deps.repoRoot ?? path.resolve(__dirname, '..', '..', '..');
    const planArgs: PlanArgs = {
      mode, runId, upstream: str(v['upstream-run']), maxTokens: numOpt(v['max-tokens'], 'max-tokens'), snapshotRunId: str(v['snapshot-run']),
      s1RunId: str(v['s1-run']), pilotSha: str(v['pilot-sha']), pilotFile: path.join(root, PILOT_SAMPLE_RELATIVE_PATH),
      pilotShaFile: path.join(root, PILOT_SHA_RELATIVE_PATH), recallCheck: recall, env,
    };
    const planned = await (recall ? hooks.planRecall!(ctx, planArgs) : hooks.plan(ctx, planArgs));
    priceFor(planned.def.model);                                // the recall check's model is the other one: checked once it is known
    for (const n of planned.notes) log(`  ${n}`);
    const dry = v['dry-run'] === true;
    const outcome = await estimateRun(ctx, planned.def, { client: dry ? null : ctx.makeClient(), dryRun: dry, budgetUsd });
    for (const l of estimateLines(planned.def, outcome)) log(l);
    if (mode === 'pilot') {
      const s1 = await fetchRun(db, planned.s1RunId);
      const sizes = (s1?.params.counts as { pilot_groups_available?: Record<string, number> } | undefined)?.pilot_groups_available;
      if (sizes) {
        const price = priceFor(planned.def.model);
        const proj = projectFullFromPilot(
          outcome.items.map((it) => ({ person_code: it.person_code, group: (planned.groups.get(it.person_code) ?? null) as never, usd: requestCostUsd(price, { inputTokens: it.promptTokens, outputTokens: Math.min(it.outputTokens, it.maxTokens) }) })),
          sizes,
        );
        for (const l of formatProjection(hooks.stage, proj)) log(l);
        log(`  (the whole-study budget is ${formatUsd(STUDY_BUDGET_USD)}; compare the projection with what is left before running the full cohort)`);
      } else log('  projection: the recorded S1 run has no pilot group sizes; not projected');
    }
    if (dry) { log('DRY RUN: nothing was written to the database and no API call was made.'); return; }
    const res = await recordEstimate(ctx, {
      def: planned.def, scope: planned.scope, snapshotRunId: planned.snapshotRunId, params: planned.params, outcome, budgetUsd: budgetUsd!,
      script: hooks.script, gitSha: gitSha(),
    });
    log(res === 'inserted' ? `recorded rt_runs ${runId} (status 'estimated')` : `rt_runs ${runId} already records exactly these requests and this cap; nothing written`);
    log(`To submit: ${hooks.script} --${mode === 'long_run' ? 'long-run' : mode} --submit --budget-usd ${budgetUsd}${recall ? ' --recall-check' : ''}${idFlag}`);
    return;
  }

  const run = await fetchRun(db, runId);
  if (!run) throw new CliError(`no rt_runs row ${runId}; run --estimate first`);
  assertNotReparse(run, hooks.script + ' ' + action);
  if (run.stage !== hooks.stage) throw new CliError(`run ${runId} is stage ${run.stage}, not ${hooks.stage}`);
  const recallParams = run.params.recall_check as { model_env?: string } | undefined;
  if (recall !== (recallParams !== undefined)) throw new CliError(`run ${runId} ${recallParams ? 'is a recall check; use --recall-check' : 'is not a recall check'}`);
  const envModel = recallParams ? requireEnv(String(recallParams.model_env), env) : modelFor(hooks.stage, env);
  if (run.model !== envModel) throw new CliError(`the model in the environment differs from the one run ${runId} was estimated with; refusing (a model change needs a new estimate)`);
  const def = await hooks.fromRun(ctx, run, env);

  if (action === 'recall-report') {
    for (const l of await hooks.recallReport!(ctx, run)) log(l);
    return;
  }
  if (action === 'void-pending') {
    const r = await voidPending({ db, client: ctx.makeClient(), runId, marker: str(v['void-pending'])!, now: ctx.now });
    log(`voided pending marker ${r.voided}; run status now "${r.status}"`);
    return;
  }
  if (action === 'submit') {
    const r = await submitRun(ctx, def, run, { budgetUsd, adoptBatch: str(v['adopt-batch']) });
    log(`submitted ${r.requests} requests (${r.retries} retries) in ${r.batches} batch(es). Collect with: ${hooks.script} --${mode === 'long_run' ? 'long-run' : mode}${recall ? ' --recall-check' : ''} --resume${idFlag}`);
    return;
  }
  // resume
  const res = await collectRun(ctx, def, run, { noWait: v['no-wait'] === true, adoptBatch: str(v['adopt-batch']) });
  log(`${runId}: status ${res.status}; ${res.stored} new raw responses, ${res.rowsWritten} rows written; ${res.unresolved} unresolved requests (${res.retriesPending} waiting for a retry${res.repairPending ? `, ${res.repairPending} waiting for the recorded repair` : ''})`);
  if (res.repairPending > 0) log(`  ${res.repairPending} request(s) are claimed by the recorded repair (${repairRunIdOf(runId)}): not retried here; ${hooks.script} --pilot --repair-truncated --submit --budget-usd <the repair cap> sends them`);
  log(`  usage so far: ${res.totals.requests} responses, ${res.totals.inputTokens} input, ${res.totals.outputTokens} output tokens, actual cost ${formatUsd(res.totals.costUsd)}`);
  if (res.waiting.length) log(`  still processing: ${res.waiting.join(', ')} (run --resume again later)`);
  if (res.allowanceExhausted.length > 0) log(`  ${res.allowanceExhausted.length} request(s) failed beyond the retry allowance and were NOT retried (error retry_allowance_exhausted): they are excluded and counted in the flow. If many are excluded, STOP and report to the owner before anything else`);
  if (res.retriesPending > 0) log(`  ${res.retriesPending} request(s) need a retry: ${hooks.script} --${mode === 'long_run' ? 'long-run' : mode} --submit --budget-usd ${run.budget_usd}${recall ? ' --recall-check' : ''}${idFlag} (retries stay within the cap; there is no flag to go beyond it)`);
}

/** `--repair-truncated`: estimate or submit the one-time repair of a run's truncated requests (lib/engine.ts estimateRepair / submitRepair). */
async function runRepair(
  hooks: StageHooks, ctx: EngineCtx,
  o: { action: 'estimate' | 'submit' | 'cancel'; runId: string; budgetUsd: number | undefined; dry: boolean; env: Env; adoptBatch: string | undefined },
): Promise<void> {
  const { log, db } = ctx;
  if (!(await rtTablesExist(db))) throw new CliError('rt_* tables do not exist yet (migration not applied)');
  const run = await fetchRun(db, o.runId);
  if (!run) throw new CliError(`no rt_runs row ${o.runId}; there is nothing to repair`);
  assertNotReparse(run, '--repair-truncated');
  if (run.stage !== hooks.stage) throw new CliError(`run ${o.runId} is stage ${run.stage}, not ${hooks.stage}`);
  if (run.model !== modelFor(hooks.stage, o.env)) throw new CliError(`the model in the environment differs from the one run ${o.runId} was estimated with; refusing (a model change needs a new estimate)`);
  const def = await hooks.fromRun(ctx, run, o.env);
  priceFor(def.model);
  const script = hooks.script;
  if (o.action === 'cancel') {
    const r = await cancelRepair(ctx, run);
    log(r === 'canceled' ? `canceled ${repairRunIdOf(o.runId)}: no batch was ever created; the waiting requests are released (the record is final)` : `${repairRunIdOf(o.runId)} is already canceled; nothing written`);
    return;
  }
  if (o.action === 'submit') {
    const r = await submitRepair(ctx, def, run, { budgetUsd: o.budgetUsd, adoptBatch: o.adoptBatch });
    log(`submitted ${r.requests} repair requests in ${r.batches} batch(es). Collect with: ${script} --pilot --resume`);
    return;
  }
  const outcome = await estimateRepair(ctx, def, run, { client: o.dry ? null : ctx.makeClient(), dryRun: o.dry, budgetUsd: o.budgetUsd });
  for (const l of repairEstimateLines(def, outcome)) log(l);
  if (o.dry) { log('DRY RUN: nothing was written to the database and no API call was made.'); return; }
  const res = await recordRepairEstimate(ctx, { def, run, outcome, budgetUsd: o.budgetUsd!, script, gitSha: gitSha() });
  log(res === 'inserted' ? `recorded rt_runs ${repairRunIdOf(o.runId)} (status 'estimated')` : `rt_runs ${repairRunIdOf(o.runId)} already records exactly these requests and this cap; nothing written`);
  log(`To submit: ${script} --pilot --repair-truncated --submit --budget-usd ${o.budgetUsd}${o.runId !== defaultRunId(hooks.stage, 'pilot') ? ` --run-id ${o.runId}` : ''}`);
}
