/**
 * S4 Align (PROTOCOL sections 6d, 7, 8). One request per pair of tellings of a completed S3 run (consecutive pairs plus
 * first-to-last; for the long-run set all consecutive pairs). Every CONTRADICTORY goes to the owner (S6).
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/s4/align.ts \
 *     --pilot --estimate --budget-usd 25
 */
import { isDirectRun, runCli } from '../lib/cli';
import { runStage, type CliDeps } from '../lib/stage-cli';
import { planS4, s4FromRun } from './stage';

export async function main(argv: string[], deps: CliDeps = {}): Promise<void> {
  await runStage({
    stage: 'S4', script: 's4/align.ts', summary: 'S4 pairwise alignment with AI-CONS change codes (paid; estimate first).',
    plan: (ctx, a) => planS4(ctx, { mode: a.mode, runId: a.runId, s3RunId: a.upstream, maxTokens: a.maxTokens, env: a.env }),
    fromRun: (ctx, run) => s4FromRun(ctx, run),
  }, argv, deps);
}

if (isDirectRun('s4/align') || isDirectRun('s4\\align')) runCli(main);
