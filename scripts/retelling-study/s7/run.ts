/**
 * S7 Analysis (PROTOCOL 9; PREREGISTRATION.md). READ-ONLY: it selects from rt_* tables and writes files only; the client it uses cannot insert, update, upsert, delete or call rpc. No model call, no database write.
 *
 *   npx tsx scripts/retelling-study/s7/run.ts --s4-run <S4 run id> [--out scripts/retelling-study/out/s7] [--seed <string>]
 *
 * Output (AGGREGATES ONLY, PROTOCOL 11): <out>/<run id>/REPORT.md and <out>/<run id>/tables/*.csv. The default folder is gitignored.
 * The bootstrap is 2,000 resamples (PROTOCOL 9) and is not an option; the seed is recorded in the report. The frozen-plan commit hash is read
 * from PROTOCOL.md and PREREGISTRATION.md.
 *
 * This script is not run on real data until the owner has reviewed it.
 */
import path from 'path';
import { CliError, gitSha, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { createRtServiceClient, type Db } from '../lib/supabase';
import { assemble } from './assemble';
import { analyse } from './analyse';
import { BOOTSTRAP_SEED, DEFAULT_S7_OUT } from './config';
import { loadS7 } from './load';
import { readOnlyDb } from './readonly';
import { shownDecision, isSmall, SMALL } from './report';
import { defaultMeta, writeOutputs } from './report';

const OPTIONS: Record<string, OptDef> = {
  's4-run': { type: 'string', help: 'the completed primary S4 run to analyse (required)' },
  out: { type: 'string', help: `output folder (default ${DEFAULT_S7_OUT}, gitignored); files go under <out>/<run id>/` },
  seed: { type: 'string', help: `bootstrap seed (default ${BOOTSTRAP_SEED}); recorded in the report` },
};

export interface Deps { db?: Db; log?: (line: string) => void; gitSha?: string | null }

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s7/run.ts', 'S7 analysis: confirmatory and exploratory results from one S4 run (read-only; aggregates only).', OPTIONS)); return; }
  const runId = str(parsed.values['s4-run']);
  if (!runId) throw new CliError('--s4-run <S4 run id> is required');
  const seed = str(parsed.values.seed) ?? BOOTSTRAP_SEED;
  const outDir = path.resolve(str(parsed.values.out) ?? DEFAULT_S7_OUT);
  const db = readOnlyDb(deps.db ?? createRtServiceClient());       // select only: any write verb or rpc throws

  const { raw, meta } = await loadS7(db, runId, log);
  const assembled = assemble(raw);
  const results = analyse(assembled, { seed, confirmatoryRun: meta.confirmatory, notConfirmatoryReason: meta.notConfirmatoryReason });
  const written = writeOutputs(results, defaultMeta(meta, deps.gitSha !== undefined ? deps.gitSha : gitSha(), seed), outDir, {
    personCodes: raw.plan.people.map((p) => p.person_code),
    videoIds: [...new Set(raw.plan.people.flatMap((p) => p.videos))],
    pairIds: raw.plan.pairs.map((p) => p.pair_id),
  });
  log(`wrote ${written.files.length} files under ${written.dir} (aggregates only)`);
  // the log carries the same gating as the report: a decision only when the run, the seed and the rulings allow it, and never for a cell under 5 people
  const c = results.confirmatory;
  const line = (id: 'C1' | 'C2', x: typeof c.c1) => `${id}: ${isSmall(x.people) ? SMALL : `${shownDecision(id, x, results.gate).decision ?? shownDecision(id, x, results.gate).text} (people ${x.people})`}`;
  log(`status: ${results.gate.status}`);
  log(`${line('C1', c.c1)}; ${line('C2', c.c2)}`);
}

if (isDirectRun('s7/run') || isDirectRun('s7\\run')) runCli(main);
