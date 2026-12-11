/**
 * NDE elements study, the analysis (ELEMENTS-DESIGN.md section 6). READ-ONLY on the database (the client can only select), no API call,
 * aggregates only (PROTOCOL 11): retention, additions and overlap per pair kind with Wilson and people-bootstrap intervals, by element group,
 * by years between tellings, length-matched pairs against the rest, volunteered-only retention, and counts of element-level contradiction
 * candidates. Writes REPORT.md and figures.json under out/el/<run id>/ (gitignored) and prints the same figures. Never a per-person figure.
 *
 *   npx tsx scripts/retelling-study/el/analyze.ts --run-id rt-el-pilot-20261211
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { createRtServiceClient, type Db } from '../lib/supabase';
import { ANALYSIS } from './checklist';
import { analyse } from './analyze-logic';
import { experiencerWords, loadRun, tellingsOf } from './load';
import { underOut } from './out-path';
import { reportMarkdown } from './report';

const SCRIPT = 'el/analyze.ts';
export const EL_OUT_ROOT = path.resolve(__dirname, '..', 'out', 'el');

const OPTIONS: Record<string, OptDef> = {
  'run-id': { type: 'string', help: 'the completed elements run to analyse (required)' },
  out: { type: 'string', help: `output folder (default scripts/retelling-study/out/el/<run id>; gitignored)` },
  resamples: { type: 'string', help: `bootstrap resamples (default ${ANALYSIS.bootstrapResamples}; fewer only for a quick look, it is recorded in figures.json)` },
  'allow-incomplete': { type: 'boolean', help: 'read a run that is not completed yet (a look, not a result)' },
};

export async function main(argv: string[], deps: { db?: Db; log?: (l: string) => void } = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText(SCRIPT, 'NDE elements study: group-level analysis (read-only, aggregates only).', OPTIONS)); return; }
  const runId = str(parsed.values['run-id']);
  if (!runId) throw new CliError('--run-id <elements run> is required');
  const resamples = parsed.values.resamples === undefined ? ANALYSIS.bootstrapResamples : Number(str(parsed.values.resamples));
  if (!Number.isInteger(resamples) || resamples < 100) throw new CliError('--resamples must be an integer of at least 100');
  const outDir = underOut(str(parsed.values.out) ?? path.join(EL_OUT_ROOT, runId));       // refused before anything is read
  const db = deps.db ?? createRtServiceClient();
  const loaded = await loadRun(db, runId, { allowIncomplete: parsed.values['allow-incomplete'] === true, log });
  const tellings = tellingsOf(loaded, await experiencerWords(loaded));
  const analysis = analyse(tellings, { resamples });
  const md = reportMarkdown(analysis, {
    runId, model: loaded.run.model, promptSha256: (loaded.run.params.prompt as { sha256?: string } | undefined)?.sha256 ?? null,
    scope: loaded.run.scope, s2RunId: loaded.plan.s2_run_id,
  });
  const out = outDir;
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'REPORT.md'), md);
  writeFileSync(path.join(out, 'figures.json'), JSON.stringify({ run_id: runId, resamples, bootstrap_seed: ANALYSIS.bootstrapSeed, analysis }, (_k, v) => (v === Infinity ? 'Infinity' : v), 2) + '\n');
  log(md);
  log(`written: ${path.join(out, 'REPORT.md')} and figures.json (aggregates only; the folder is gitignored)`);
}

if (isDirectRun('el/analyze') || isDirectRun('el\\analyze')) runCli(main);
