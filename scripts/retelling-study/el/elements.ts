/**
 * NDE elements study, the paid stage (research/retelling-study/ELEMENTS-DESIGN.md; el/checklist.ts; el/stage.ts). One request per telling,
 * Batch API (Anthropic's, or OpenAI's with a gpt-* model: lib/openai-batch.ts), no sampling parameter, model from RT_MODEL_ELEMENTS (no model id in code). Estimate first; nothing is sent without --submit.
 *
 * The model is shown the WHOLE transcript by default (the full run's input condition, so the pilot measures interviewer-word leakage); add
 * --s2-run <pilot S2 run> to make the pilot exactly the S2 to S4 sample (tellings S2 excluded leave), and --input experiencer to show the experiencer's words only.
 *
 *   npx tsx scripts/retelling-study/el/elements.ts --pilot --estimate --budget-usd 3                                    # token count (free endpoint), records the estimate
 *   npx tsx scripts/retelling-study/el/elements.ts --pilot --estimate --dry-run --budget-usd 3                         # no API call, nothing written
 *   npx tsx scripts/retelling-study/el/elements.ts --pilot --submit --budget-usd 3                                      # SPENDS MONEY (cap = the estimate's)
 *   npx tsx scripts/retelling-study/el/elements.ts --pilot --resume                                                     # collect, parse, store; retries (--submit again) stay in the cap
 *   npx tsx scripts/retelling-study/el/elements.ts --full  --estimate --budget-usd <cap>                                # the whole cohort, after the pilot checks pass
 *
 *   RT_MODEL_ELEMENTS=<an OpenAI model id> npx tsx scripts/retelling-study/el/elements.ts --pilot --run-id <a new run id> --s2-run rt-s2-pilot-20261207 --estimate --budget-usd 1   # OpenAI Batch API
 *
 * Default run ids: rt-el-pilot-20261211 and rt-el-full-20261211 (never an S3 run's id); name another with --run-id on EVERY command of that run.
 * Storage: rt_elements (migration written, not applied by any script; --estimate works before it, --submit and --resume need it).
 */
import path from 'path';
import { ELEMENTS, PILOT_SAMPLE_RELATIVE_PATH, PILOT_SHA_RELATIVE_PATH, STUDY_BUDGET_USD, elementsRunId } from '../lib/config';
import { CliError, gitSha, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { createAnthropicClient, requireEnv } from '../lib/env';
import { createOpenAIBatchClient, providerOfModel, resolveProvider, type Provider } from '../lib/openai-batch';
import { collectRun, estimateLines, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx } from '../lib/engine';
import { formatProjection, projectFullFromPilot } from '../lib/estimate';
import { formatUsd, priceFor, requestCostUsd } from '../lib/model';
import { voidPending } from '../lib/batch-rt';
import { createRtServiceClient, rtTablesExist } from '../lib/supabase';
import { modeOf, type CliDeps } from '../lib/stage-cli';
import type { InputKind } from './logic';
import { ELEMENTS_TABLE, MIGRATION_HINT, elementsFromRun, elementsTableExists, planElements } from './stage';

const SCRIPT = 'el/elements.ts';

export const OPTIONS: Record<string, OptDef> = {
  pilot: { type: 'boolean', help: 'the pilot cohort (the pilot sample, the same people as S2 to S4)' },
  full: { type: 'boolean', help: 'the whole S1 cohort (cap of 4 tellings per person)' },
  'run-id': { type: 'string', help: `run id (default rt-${ELEMENTS.tag}-<mode>-${ELEMENTS.dateTag}); at most 32 characters of A-Za-z0-9_-; name it on every command of the run` },
  'input': { type: 'string', help: "what the model is shown: 'whole' (default; the full run's condition, so the pilot measures interviewer-word leakage) or 'experiencer' (the experiencer's own words from the S2 run; needs --s2-run)" },
  's2-run': { type: 'string', help: 'a completed S2 run. Pilot: its plan is the sample and the tellings S2 excluded leave, as in S3 (the same 98 tellings as S2 to S4). With --input experiencer it also supplies the experiencer-only text' },
  'pilot-sha': { type: 'string', help: 'SHA-256 of out/pilot_sample.json (the committed record is always checked as well)' },
  'snapshot-run': { type: 'string', help: 'frozen S0 run (default rt-s0-20261207)' },
  's1-run': { type: 'string', help: 'recorded S1 run (default rt-s1-20261207)' },
  provider: { type: 'string', help: "'anthropic' or 'openai' (default: by the model id prefix: gpt-*, o<digit>* and chatgpt-* go to OpenAI's Batch API, with the OpenAI key from the environment); recorded with the run, a stored run keeps it" },
  'prompt-version': { type: 'string', help: `prompt version of a NEW run (default ${ELEMENTS.promptVersion}); a stored run keeps the one it recorded` },
  estimate: { type: 'boolean', help: 'build every request, count tokens, print the expected and worst-case cost, record the estimate; spends nothing' },
  'dry-run': { type: 'boolean', help: 'with --estimate: no API call (characters / 3.5) and no database write' },
  'budget-usd': { type: 'string', help: `explicit dollar cap of this run (whole-study budget ${STUDY_BUDGET_USD})` },
  submit: { type: 'boolean', help: 'SPENDS MONEY: submit the estimated requests (needs --budget-usd equal to the recorded cap)' },
  resume: { type: 'boolean', help: 'collect finished batches, store raw responses, parse and write the rows (never submits)' },
  'no-wait': { type: 'boolean', help: 'with --resume: do not wait for batches that have not ended' },
  'poll-seconds': { type: 'string', help: 'polling interval while waiting (default 30)' },
  'adopt-batch': { type: 'string', help: 'adopt a batch whose creation response was lost (checked against the pending marker)' },
  'void-pending': { type: 'string', help: 'release a pending marker whose batch could not be found (30+ minutes old, re-checked)' },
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
  if (parsed.help) { log(helpText(SCRIPT, 'NDE elements study: one checklist answer per telling (paid; estimate first).', OPTIONS)); return; }
  const v = parsed.values;
  const actions: Array<'estimate' | 'submit' | 'resume' | 'void-pending'> = [];
  for (const a of ['estimate', 'submit', 'resume'] as const) if (v[a] === true) actions.push(a);
  if (str(v['void-pending']) !== undefined) actions.push('void-pending');
  if (actions.length !== 1) throw new CliError('give exactly one of --estimate, --submit, --resume, --void-pending <marker>');
  const action = actions[0];
  const mode = modeOf(v);
  if (mode === 'long_run') throw new CliError('the elements study has --pilot and --full only');
  if (v['dry-run'] === true && action !== 'estimate') throw new CliError('--dry-run only goes with --estimate');
  if (action !== 'estimate') for (const f of ['input', 's2-run', 'pilot-sha', 'snapshot-run', 's1-run', 'prompt-version', 'provider']) if (v[f] !== undefined) throw new CliError(`--${f} goes with --estimate only (a stored run keeps what it recorded)`);
  const runId = str(v['run-id']) ?? elementsRunId(mode);
  const budgetUsd = cap(v['budget-usd']);
  const db = deps.db ?? createRtServiceClient(deps.env);
  const pollSeconds = Number(str(v['poll-seconds']) ?? 30);
  let provider: Provider = 'anthropic';           // set below, once the model (estimate) or the stored run (the rest) is known
  const ctx: EngineCtx = {
    db, makeClient: deps.makeClient ?? (() => (provider === 'openai' ? createOpenAIBatchClient(env) : createAnthropicClient(env).client)), log, now: deps.now ?? (() => new Date()),
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), pollMs: pollSeconds * 1000,
  };
  const idFlag = runId !== elementsRunId(mode) ? ` --run-id ${runId}` : '';
  const flags = `--${mode}${idFlag}`;
  log(`elements ${action} (${mode}), run ${runId}`);
  if (!(await rtTablesExist(db))) throw new CliError('rt_* tables do not exist yet (migration not applied)');

  if (action === 'estimate') {
    const root = deps.repoRoot ?? path.resolve(__dirname, '..', '..', '..');
    const inputArg = str(v.input) ?? 'whole';
    if (inputArg !== 'whole' && inputArg !== 'experiencer') throw new CliError("--input is 'whole' or 'experiencer'");
    const input: InputKind = inputArg;
    if (input === 'experiencer' && str(v['s2-run']) === undefined) throw new CliError('--input experiencer needs --s2-run');
    const model = requireEnv(ELEMENTS.modelEnv, env);
    priceFor(model);                                      // refuses here, before anything is read, when the price table has no row for the model
    try { provider = resolveProvider(model, str(v.provider)); } catch (e) { throw new CliError((e as Error).message); }
    log(`  provider ${provider}, model ${model}`);
    const planned = await planElements(ctx, {
      mode, runId, provider, snapshotRunId: str(v['snapshot-run']), s1RunId: str(v['s1-run']), pilotSha: str(v['pilot-sha']), s2RunId: str(v['s2-run']), input,
      pilotFile: path.join(root, PILOT_SAMPLE_RELATIVE_PATH), pilotShaFile: path.join(root, PILOT_SHA_RELATIVE_PATH), promptVersion: str(v['prompt-version']), env,
    });
    for (const n of planned.notes) log(`  ${n}`);
    const dry = v['dry-run'] === true;
    if (budgetUsd === undefined) throw new CliError('--estimate needs --budget-usd (the cap of this run; a dry run checks the estimate against it, a real one records it)');     // checked before any token count (a count is an API call)
    const outcome = await estimateRun(ctx, planned.def, { client: dry || provider === 'openai' ? null : ctx.makeClient(), dryRun: dry, budgetUsd, provider });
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
        for (const l of formatProjection('elements', proj)) log(l);
        const exp = (planned.params.elements as { input_kinds: { experiencer: number } }).input_kinds.experiencer;
        log(`  (the whole-study budget is ${formatUsd(STUDY_BUDGET_USD)}${exp > 0 ? "; the full run's tellings are mostly shown whole, so its real input is larger than this projection of the pilot's experiencer-only mix" : ''})`);
      }
    }
    if (!(await elementsTableExists(db))) log(`  NOTE: the table ${ELEMENTS_TABLE} does not exist yet. The estimate does not need it; --submit and --resume do: apply ${MIGRATION_HINT} first.`);
    if (dry) { log('DRY RUN: nothing was written to the database and no API call was made.'); return; }
    const res = await recordEstimate(ctx, {
      def: planned.def, scope: planned.scope, snapshotRunId: planned.snapshotRunId, params: planned.params, outcome, budgetUsd: budgetUsd!, script: SCRIPT, gitSha: gitSha(),
    });
    log(res === 'inserted' ? `recorded rt_runs ${runId} (status 'estimated')` : `rt_runs ${runId} already records exactly these requests and this cap; nothing written`);
    log(`To submit: ${SCRIPT} ${flags} --submit --budget-usd ${budgetUsd}`);
    return;
  }

  const run = await fetchRun(db, runId);
  if (!run) throw new CliError(`no rt_runs row ${runId}; run --estimate first`);
  if (run.stage !== ELEMENTS.stage || !run.params.elements) throw new CliError(`run ${runId} is not an elements run`);
  provider = run.params.provider === 'openai' || run.params.provider === 'anthropic' ? run.params.provider : providerOfModel(run.model ?? '');
  if (run.model !== requireEnv(ELEMENTS.modelEnv, env)) throw new CliError(`the model in ${ELEMENTS.modelEnv} differs from the one run ${runId} was estimated with; refusing (a model change needs a new estimate)`);
  if (action === 'void-pending') {
    const r = await voidPending({ db, client: ctx.makeClient(), runId, marker: str(v['void-pending'])!, now: ctx.now });
    log(`voided pending marker ${r.voided}; run status now "${r.status}"`);
    return;
  }
  const def = await elementsFromRun(ctx, run, { requireTable: true });
  if (action === 'submit') {
    const r = await submitRun(ctx, def, run, { budgetUsd, adoptBatch: str(v['adopt-batch']) });
    log(`submitted ${r.requests} requests (${r.retries} retries) in ${r.batches} batch(es). Collect with: ${SCRIPT} ${flags} --resume`);
    return;
  }
  const res = await collectRun(ctx, def, run, { noWait: v['no-wait'] === true, adoptBatch: str(v['adopt-batch']) });
  log(`${runId}: status ${res.status}; ${res.stored} new raw responses, ${res.rowsWritten} rows written; ${res.unresolved} unresolved requests (${res.retriesPending} waiting for a retry)`);
  log(`  usage so far: ${res.totals.requests} responses, ${res.totals.inputTokens} input, ${res.totals.outputTokens} output tokens, actual cost ${formatUsd(res.totals.costUsd)}`);
  if (res.waiting.length) log(`  still processing: ${res.waiting.join(', ')} (run --resume again later)`);
  if (res.allowanceExhausted.length) log(`  ${res.allowanceExhausted.length} request(s) failed beyond the retry allowance and were NOT retried (retry_allowance_exhausted): they are left out of the analysis and counted in its flow. If many, STOP and report to the owner`);
  if (res.retriesPending > 0) log(`  ${res.retriesPending} request(s) need a retry: ${SCRIPT} ${flags} --submit --budget-usd ${run.budget_usd} (retries stay within the cap)`);
  if (res.status === 'completed') log(`  next: el/analyze.ts --run-id ${runId} (aggregates only), el/marking.ts --run-id ${runId} (pilot checks E1 to E4)`);
}

if (isDirectRun('el/elements') || isDirectRun('el\\elements')) runCli(main);
