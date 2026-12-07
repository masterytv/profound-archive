/**
 * Pilot sample (PROTOCOL section 8a): 36 people chosen at random within three equal groups by the number
 * of distinct tellings left after duplicate removal and the English check (2; 3 to 5; 6 or more), 12 in
 * each. The seed is printed and recorded in the output. Writes scripts/retelling-study/out/pilot_sample.csv
 * (person_code, group, n_tellings; no names). Read-only on the database; no model calls.
 *
 * Note: the protocol draws the pilot from the eligible cohort, which is final only after S2 event
 * matching. This uses the S1 cohort (people with >= 2 prepared tellings) as the frame.
 */
import { DEFAULT_S0_RUN_ID, PILOT_GROUPS, PILOT_PER_GROUP, PILOT_SEED, SNAPSHOT_SEED } from '../lib/config';
import { helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { csvText } from '../lib/csv';
import type { Env } from '../lib/env';
import { createRtServiceClient, type Db } from '../lib/supabase';
import { loadSnapshot, makeTextLoader, writeOut, OUT_DIR } from './load';
import { runPrepare, samplePilot } from './pipeline';

const OPTIONS: Record<string, OptDef> = {
  'from-db-preview': { type: 'boolean', help: 'compute the S0 eligibility read-only instead of reading rt_snapshot' },
  'snapshot-run': { type: 'string', help: `frozen S0 run to read (default ${DEFAULT_S0_RUN_ID})` },
  'snapshot-seed': { type: 'string', help: `person-code seed, preview only (default ${SNAPSHOT_SEED})` },
  seed: { type: 'string', help: `pilot sampling seed (default ${PILOT_SEED})` },
  'allow-short': { type: 'boolean', help: 'write the sample even if a group has fewer than 12 people' },
};

export interface Deps { db?: Db; log?: (l: string) => void; env?: Env; outDir?: string }

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s1/pilot-sample.ts', 'Draw the 36-person pilot sample (12 per group).', OPTIONS)); return; }
  const seed = str(parsed.values.seed) ?? PILOT_SEED;
  const db = deps.db ?? createRtServiceClient(deps.env);
  log(`pilot seed: ${seed}`);
  const snap = await loadSnapshot(db, {
    fromDbPreview: parsed.values['from-db-preview'] === true, snapshotRun: str(parsed.values['snapshot-run']), snapshotSeed: str(parsed.values['snapshot-seed']), env: deps.env, log,
  });
  const prep = await runPrepare({ rows: snap.rows, loadTexts: makeTextLoader(db, snap) });
  log(prep.flow.toString());
  const { picks, available, shortfall } = samplePilot(prep.cohort, seed, PILOT_PER_GROUP);
  log(`people available per group (tellings after dedup/language): 2: ${available['2']}, 3-5: ${available['3-5']}, 6+: ${available['6+']}`);
  if (shortfall.length && parsed.values['allow-short'] !== true) {
    throw new Error(`not enough people for the pilot: ${shortfall.map((s) => `group ${s.group} has ${s.available}, needs ${s.wanted}`).join('; ')} (use --allow-short to write what exists)`);
  }
  const out = writeOut('pilot_sample.csv', csvText(['person_code', 'group', 'n_tellings', 'seed'], picks.map((p) => [p.person_code, p.group, p.n_tellings, seed])), deps.outDir ?? OUT_DIR);
  // Machine-readable record for the S2 pilot run (rt_runs.params): seed, frame sizes, selected person codes. Deterministic content.
  const record = {
    kind: 'retelling-study-pilot-sample',
    seed,
    snapshot_run_id: snap.snapshotRunId,
    snapshot_mode: snap.mode,
    frame: { cohort_people: prep.cohort.length, available },
    per_group: PILOT_PER_GROUP,
    thresholds: prep.thresholds,
    person_codes: Object.fromEntries(PILOT_GROUPS.map((g) => [g, picks.filter((p) => p.group === g).map((p) => p.person_code)])),
  };
  const json = writeOut('pilot_sample.json', JSON.stringify(record, null, 2) + '\n', deps.outDir ?? OUT_DIR);
  log(`wrote ${json.file}`);
  log(`pilot sample SHA-256 (record this in the S2 pilot run's rt_runs.params): ${json.sha256}`);
  log(`wrote ${out.file}: ${picks.length} people (${['2', '3-5', '6+'].map((g) => `${g}: ${picks.filter((p) => p.group === g).length}`).join(', ')}); seed ${seed}`);
  log('Nothing was written to the database.');
}

if (isDirectRun('s1/pilot-sample') || isDirectRun('s1\\pilot-sample')) runCli(main);
