/**
 * S4 Align (PROTOCOL sections 6d, 7, 8). One request per pair of tellings of a completed S3 run (consecutive pairs plus
 * first-to-last; for the long-run set all consecutive pairs). Every CONTRADICTORY goes to the owner (S6).
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/s4/align.ts \
 *     --pilot --estimate --budget-usd 25
 *
 * The contradiction recall check of PROTOCOL 8a (pilot only, after the primary pilot run completed):
 *   ... s4/align.ts --pilot --recall-check --estimate --budget-usd 5      (then --submit / --resume, then --recall-report)
 */
import { isDirectRun, runCli } from '../lib/cli';
import { runStage, type CliDeps } from '../lib/stage-cli';
import { planS4, planS4Recall, recallReport, s4FromRun } from './stage';

export async function main(argv: string[], deps: CliDeps = {}): Promise<void> {
  await runStage({
    stage: 'S4', script: 's4/align.ts', summary: 'S4 pairwise alignment with AI-CONS change codes (paid; estimate first).',
    plan: (ctx, a) => planS4(ctx, { mode: a.mode, runId: a.runId, s3RunId: a.upstream, maxTokens: a.maxTokens, pilotShaFile: a.pilotShaFile, env: a.env }),
    fromRun: (ctx, run) => s4FromRun(ctx, run),
    planRecall: (ctx, a) => planS4Recall(ctx, { mode: a.mode, runId: a.runId, primaryRunId: a.upstream, maxTokens: a.maxTokens, pilotShaFile: a.pilotShaFile, env: a.env }),
    recallReport: (ctx, run) => recallReport(ctx, run),
  }, argv, deps);
}

if (isDirectRun('s4/align') || isDirectRun('s4\\align')) runCli(main);
