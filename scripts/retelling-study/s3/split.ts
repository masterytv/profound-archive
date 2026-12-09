/**
 * S3 second pass, the split (owner decision 2026-12-09; lib/config.ts S3_SPLIT; s3/split-stage.ts). Paid; estimate first.
 * Every command names the split run and, for the estimate, the completed pass-1 S3 run it splits:
 *
 *   npx tsx scripts/retelling-study/s3/split.ts --pilot --estimate --budget-usd 5 --run-id rt-s3x-pilot-20261209 --upstream-run rt-s3-pilot-20261209-v2
 *   npx tsx scripts/retelling-study/s3/split.ts --pilot --submit   --budget-usd 5 --run-id rt-s3x-pilot-20261209
 *   npx tsx scripts/retelling-study/s3/split.ts --pilot --resume                  --run-id rt-s3x-pilot-20261209
 *
 * S4 then reads the split run as its S3 run (--upstream-run rt-s3x-pilot-20261209).
 */
import { CliError, isDirectRun, runCli } from '../lib/cli';
import { runStage, type CliDeps } from '../lib/stage-cli';
import { planSplit, splitFromRun } from './split-stage';

export async function main(argv: string[], deps: CliDeps = {}): Promise<void> {
  const has = (flag: string) => argv.includes(flag) || argv.some((a) => a.startsWith(`${flag}=`));
  if (!has('--help') && !has('-h')) {
    // the shared CLI's default run id is pass 1's (rt-s3-<mode>-...): a split run must always be named
    if (!has('--run-id')) throw new CliError('the split pass needs an explicit --run-id (its own run, never pass 1\'s)');
    if (has('--estimate') && !has('--upstream-run')) throw new CliError('--estimate needs --upstream-run <the completed pass-1 S3 run>');
    for (const f of ['--reparse-from', '--recall-check', '--repair-truncated', '--long-run', '--max-tokens', '--snapshot-run', '--s1-run', '--pilot-sha']) if (has(f)) throw new CliError(`${f} does not apply to the split pass`);
  }
  await runStage({
    stage: 'S3', script: 's3/split.ts', summary: 'S3 second pass: each alignable pass-1 detail split under the unit rule, one request per detail (paid; estimate first).',
    plan: async (ctx, a) => {
      if (!a.runId || !a.upstream) throw new CliError('--run-id and --upstream-run are required');
      return planSplit(ctx, { mode: a.mode, runId: a.runId, sourceRunId: a.upstream, pilotShaFile: a.pilotShaFile, env: a.env });
    },
    fromRun: (ctx, run) => splitFromRun(ctx, run),
  }, argv, deps);
}

if (isDirectRun('s3/split') || isDirectRun('s3\\split')) runCli(main);
