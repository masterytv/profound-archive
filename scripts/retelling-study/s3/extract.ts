/**
 * S3 Extract (PROTOCOL sections 6a, 6c, 6e, 7). One request per usable telling of a completed S2 run; SET_PIECE is added
 * by code when the run completes.
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/s3/extract.ts \
 *     --pilot --estimate --budget-usd 10
 */
import { isDirectRun, runCli } from '../lib/cli';
import { runStage, type CliDeps } from '../lib/stage-cli';
import { planS3, s3FromRun, type S3StageDef } from './stage';
import { planS3Reparse, recordReparse, verifyReparse, type ReparsePlanned } from './reparse';

export async function main(argv: string[], deps: CliDeps = {}): Promise<void> {
  await runStage({
    stage: 'S3', script: 's3/extract.ts', summary: 'S3 detail extraction: details with quotes and origin, telling-level codes (paid; estimate first).',
    plan: (ctx, a) => planS3(ctx, { mode: a.mode, runId: a.runId, s2RunId: a.upstream, maxTokens: a.maxTokens, pilotShaFile: a.pilotShaFile, env: a.env }),
    fromRun: (ctx, run) => s3FromRun(ctx, run),
    reparse: {
      plan: (ctx, a) => planS3Reparse(ctx, a),
      record: (ctx, planned, o) => recordReparse(ctx, planned as ReparsePlanned, o),
      verify: (ctx, def, source, run) => verifyReparse(ctx, def as S3StageDef, source, run),
    },
  }, argv, deps);
}

if (isDirectRun('s3/extract') || isDirectRun('s3\\extract')) runCli(main);
