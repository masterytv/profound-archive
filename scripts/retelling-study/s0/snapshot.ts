/**
 * S0 Snapshot: freezes the eligible video list, person keys and transcript hashes (PROTOCOL section 3).
 *
 *   --dry-run (default)  computes and prints counts and the flow table. Reads only. Writes nothing.
 *   --write              inserts one rt_runs row (stage S0) and one rt_snapshot row per video, then writes
 *                        research/retelling-study/results/snapshot-manifest.csv (no names, no titles).
 *                        Only works after migration 20261207_001_retelling_study.sql has been applied.
 *
 * No model calls. Transcript text is hashed and discarded; nothing prints it.
 * Idempotent and resumable: re-running --write with the same run id and identical inputs adds only
 * missing rows; different inputs under the same run id are refused. A second S0 run id is refused once one
 * exists (the snapshot is frozen once).
 */
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, gitSha, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { DEFAULT_S0_RUN_ID, EXCLUDED_CHANNEL, MANIFEST_RELATIVE_PATH, SNAPSHOT_SEED } from '../lib/config';
import { getCutoffTs, type Env } from '../lib/env';
import { manifestCsv, manifestSha256, type SnapshotRow } from '../lib/snapshot';
import {
  createRtServiceClient, rtInsert, rtTablesExist, rtUpdateRun, selectAll, type Db,
} from '../lib/supabase';
import { checkMapPredatesCutoff, computeSnapshot, type SnapshotComputation } from './eligibility';

const OPTIONS: Record<string, OptDef> = {
  'dry-run': { type: 'boolean', help: 'compute and print counts; write nothing (default)' },
  write: { type: 'boolean', help: 'insert rt_runs + rt_snapshot rows and write the public manifest (needs the migration)' },
  'run-id': { type: 'string', help: `run id (default ${DEFAULT_S0_RUN_ID})` },
  seed: { type: 'string', help: `seed for pseudonymous person codes (default ${SNAPSHOT_SEED}; recorded in rt_runs.params)` },
};

export interface Deps {
  db?: Db;
  log?: (line: string) => void;
  env?: Env;
  /** Repo root used for the manifest path (tests pass a temp dir). */
  repoRoot?: string;
}

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

export function summarise(rows: readonly SnapshotRow[]) {
  const perPerson = new Map<string, number>();
  for (const r of rows) perPerson.set(r.person_key, (perPerson.get(r.person_key) ?? 0) + 1);
  const counts = [...perPerson.entries()];
  const column: Record<string, number> = {};
  for (const r of rows) column[r.transcript_column] = (column[r.transcript_column] ?? 0) + 1;
  return {
    videos: rows.length,
    people: perPerson.size,
    anonPeople: counts.filter(([k]) => k.startsWith('anon:')).length,
    namedPeople: counts.filter(([k]) => !k.startsWith('anon:')).length,
    people2plus: counts.filter(([k, n]) => !k.startsWith('anon:') && n >= 2).length,
    people3plus: counts.filter(([k, n]) => !k.startsWith('anon:') && n >= 3).length,
    uploadDateMissing: rows.filter((r) => r.upload_date === null).length,
    transcriptColumn: column,
  };
}

function runParams(c: SnapshotComputation, o: { cutoffTs: string; seed: string; manifestSha: string; guard: Record<string, number> }) {
  return {
    cutoff_ts: o.cutoffTs,
    excluded_channel: EXCLUDED_CHANNEL,
    person_code_seed: o.seed,
    transcript_tier_order: ['subtitles_punctuated', 'subtitles_cleaned', 'subtitles'],
    flow: c.flow.toJSON(),
    summary: summarise(c.rows),
    detail: c.detail,
    cutoff_guard_counts: o.guard,
    file_hashes: { manifest_sha256: o.manifestSha },
  };
}

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const env = deps.env ?? process.env;
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s0/snapshot.ts', 'S0 snapshot: freeze the eligible videos, person keys and transcript hashes.', OPTIONS)); return; }
  const write = parsed.values.write === true;
  if (write && parsed.values['dry-run'] === true) throw new CliError('--write and --dry-run are mutually exclusive');
  const runId = str(parsed.values['run-id']) ?? DEFAULT_S0_RUN_ID;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(runId)) throw new CliError(`bad --run-id "${runId}"`);
  const seed = str(parsed.values.seed) ?? SNAPSHOT_SEED;
  const cutoffTs = getCutoffTs(env);
  const db = deps.db ?? createRtServiceClient(env);
  const root = deps.repoRoot ?? REPO_ROOT;

  log(`S0 snapshot ${write ? '--write' : '--dry-run'}: run ${runId}, cutoff ${cutoffTs}, seed ${seed}`);

  // 1. The person map must reflect the cutoff.
  const guard = await checkMapPredatesCutoff(db, cutoffTs);
  const guardMsg = Object.entries(guard.counts).map(([t, n]) => `${t}=${n}`).join(', ');
  if (!guard.ok) {
    log(`REFUSED: rows created at or after the cutoff exist (${guardMsg}); bt_effective_person_map no longer reflects the cutoff.`);
    if (write) throw new CliError('person map changed after the cutoff; refusing to write the snapshot');
    log('  (dry-run: continuing so the counts can be seen, but the exit status will be non-zero)');
  } else {
    log(`cutoff guard ok: no link/merge/person-link rows at or after the cutoff (${guardMsg})`);
  }

  // 2. Write-mode preconditions, before the expensive read.
  let existingRun: { id: string; status: string; params: Record<string, unknown> } | null = null;
  if (write) {
    if (!(await rtTablesExist(db))) throw new CliError('rt_* tables do not exist: the owner must apply supabase/migrations/20261207_001_retelling_study.sql first');
    const { data, error } = await db.from('rt_runs').select('id, status, params').eq('stage', 'S0');
    if (error) throw new Error(`read rt_runs failed: ${error.message}`);
    const runs = (data ?? []) as unknown as Array<{ id: string; status: string; params: Record<string, unknown> }>;
    const other = runs.find((r) => r.id !== runId);
    if (other) throw new CliError(`an S0 run already exists (${other.id}); the snapshot is frozen once. Refusing to create ${runId}`);
    existingRun = runs.find((r) => r.id === runId) ?? null;
  }

  // 3. Compute.
  const comp = await computeSnapshot(db, { cutoffTs, seed, log });
  const s = summarise(comp.rows);
  log('');
  log(comp.flow.toString());
  log('');
  log(`snapshot: ${s.videos} videos, ${s.people} people (${s.namedPeople} with a name or profile, ${s.anonPeople} anonymous)`);
  log(`  named people with >= 2 videos: ${s.people2plus}; >= 3 videos: ${s.people3plus}`);
  log(`  transcript column: ${Object.entries(s.transcriptColumn).map(([k, n]) => `${k}=${n}`).join(', ')}`);
  log(`  videos with no upload date (nde_vids.date): ${s.uploadDateMissing} (created_at is used instead where a date is needed)`);
  log(`  NDE rows repeated in nde_analysis: ${comp.detail.duplicateNdeRows}`);
  const csv = manifestCsv(comp.rows);
  const manifestSha = manifestSha256(csv);
  log(`manifest: ${comp.rows.length} rows, sha256 ${manifestSha}`);

  if (!write) {
    log('');
    log('dry-run: nothing was written (no database rows, no manifest file).');
    if (!guard.ok) throw new CliError('cutoff guard failed (see above)');
    return;
  }

  // 4. Write (idempotent / resumable).
  const params = runParams(comp, { cutoffTs, seed, manifestSha, guard: guard.counts });
  const manifestPath = path.join(root, MANIFEST_RELATIVE_PATH);
  if (existingRun) {
    const prev = (existingRun.params?.file_hashes as { manifest_sha256?: string } | undefined)?.manifest_sha256;
    if (prev !== manifestSha) throw new CliError(`run ${runId} exists with a different snapshot (manifest ${prev ?? 'unknown'} vs ${manifestSha}); inputs changed, refusing`);
    log(`run ${runId} exists (status ${existingRun.status}) with the same manifest: resuming`);
  } else {
    await rtInsert(db, 'rt_runs', {
      id: runId, stage: 'S0', scope: null, snapshot_run_id: null, status: 'running',
      params, script: 's0/snapshot.ts', git_sha: gitSha(),
    }, { validateRefs: false });
    log(`inserted rt_runs ${runId}`);
  }
  const have = await selectAll<{ video_id: string; transcript_sha256: string }>(db, 'rt_snapshot', 'video_id, transcript_sha256', {
    orderBy: 'video_id', filter: (q) => q.eq('run_id', runId),
  });
  const haveMap = new Map(have.map((r) => [r.video_id, r.transcript_sha256]));
  const stale = comp.rows.filter((r) => haveMap.has(r.video_id) && haveMap.get(r.video_id) !== r.transcript_sha256);
  if (stale.length) throw new CliError(`${stale.length} stored snapshot rows have a different transcript hash than the current transcript: ${stale.slice(0, 5).map((r) => r.video_id).join(', ')}`);
  const extra = [...haveMap.keys()].filter((id) => !comp.rows.some((r) => r.video_id === id));
  if (extra.length) throw new CliError(`${extra.length} stored snapshot rows are not in the current computation (e.g. ${extra[0]}); refusing`);
  const todo = comp.rows.filter((r) => !haveMap.has(r.video_id));
  await rtInsert(db, 'rt_snapshot', todo.map((r) => ({ run_id: runId, ...r })), { chunkSize: 200 });
  log(`inserted ${todo.length} rt_snapshot rows (${haveMap.size} already present)`);

  const after = await selectAll<{ video_id: string }>(db, 'rt_snapshot', 'video_id', { orderBy: 'video_id', filter: (q) => q.eq('run_id', runId) });
  if (after.length !== comp.rows.length) throw new Error(`rt_snapshot has ${after.length} rows for ${runId}, expected ${comp.rows.length}`);

  mkdirSync(path.dirname(manifestPath), { recursive: true });
  if (existsSync(manifestPath) && readFileSync(manifestPath, 'utf8') !== csv) {
    throw new CliError(`${MANIFEST_RELATIVE_PATH} exists and differs from the snapshot; refusing to overwrite a published manifest`);
  }
  writeFileSync(manifestPath, csv);
  log(`wrote ${MANIFEST_RELATIVE_PATH}`);

  if (!existingRun || existingRun.status !== 'completed') {
    await rtUpdateRun(db, runId, { status: 'completed', finished_at: new Date().toISOString() });
  }
  log(`S0 complete: run ${runId}, ${comp.rows.length} videos frozen.`);
}

if (isDirectRun('s0/snapshot') || isDirectRun('s0\\snapshot')) runCli(main);
