/**
 * S2 Segment (PROTOCOL sections 6b, 7; narrated readings, section 13). One request per telling, Message Batches API.
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/s2/segment.ts \
 *     --pilot --pilot-sha <sha256> --estimate --budget-usd 5
 *
 * See lib/stage-cli.ts for the options and scripts/retelling-study/README.md for the pilot walk-through.
 */
import { isDirectRun, runCli } from '../lib/cli';
import { runStage, type CliDeps } from '../lib/stage-cli';
import { planS2, s2FromRun } from './stage';

export async function main(argv: string[], deps: CliDeps = {}): Promise<void> {
  await runStage({
    stage: 'S2', script: 's2/segment.ts', summary: 'S2 segmentation: speakers, segment types, narrated-reading flag (paid; estimate first).',
    plan: (ctx, a) => planS2(ctx, { mode: a.mode, runId: a.runId, snapshotRunId: a.snapshotRunId, s1RunId: a.s1RunId, pilotFile: a.pilotFile, pilotSha: a.pilotSha, pilotShaFile: a.pilotShaFile, maxTokens: a.maxTokens, env: a.env }),
    fromRun: (ctx, run, env) => s2FromRun(ctx, run, env),
  }, argv, deps);
}

if (isDirectRun('s2/segment') || isDirectRun('s2\\segment')) runCli(main);
