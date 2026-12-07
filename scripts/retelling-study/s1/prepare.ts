/**
 * S1 Prepare: code only, no AI (PROTOCOL sections 4 and 5). Reads the frozen snapshot (or, before the
 * migration exists, recomputes the same eligibility read-only with --from-db-preview), then:
 * minimum length, duplicates, English check, people with >= 2 tellings, cap of 4, teller profile, stated recording
 * dates (regex), and counts the pairs. Prints the flow table. SET_PIECE (lib/setpiece.ts) is NOT run
 * here: it needs the experiencer's speech from S2.
 *
 * Database writes: none, except ONE rt_runs row (stage S1) with --write (needs the migration and a
 * frozen S0 run; refused in preview mode). Files go to scripts/retelling-study/out/ (gitignored); they
 * hold video ids and pseudonymous person codes only, no names and no titles.
 */
import { CAP_SEED, DEFAULT_S0_RUN_ID, DEFAULT_S1_RUN_ID, PILOT_GROUPS, SNAPSHOT_SEED } from '../lib/config';
import { CliError, gitSha, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { csvText } from '../lib/csv';
import { sameJson } from '../lib/hash';
import { extractStatedDate } from '../lib/dates';
import type { Env } from '../lib/env';
import { makePairs } from '../lib/pairs';
import { careerMention, offeringsNonEmpty, profileTexts, type CareerMention } from '../lib/profile';
import { effectiveDateMs } from '../lib/snapshot';
import { createRtServiceClient, rtInsert, rtTablesExist, rtUpdateRun, type Db } from '../lib/supabase';
import { loadSnapshot, makeTextLoader, writeOut, OUT_DIR } from './load';
import { dupPairsCsv, pilotGroup, runPrepare, shortTellingsCsv, type PrepareResult } from './pipeline';

const OPTIONS: Record<string, OptDef> = {
  'from-db-preview': { type: 'boolean', help: 'compute the S0 eligibility read-only instead of reading rt_snapshot (no writes of any kind to the database)' },
  'snapshot-run': { type: 'string', help: `frozen S0 run to read (default ${DEFAULT_S0_RUN_ID})` },
  'snapshot-seed': { type: 'string', help: `person-code seed, preview only (default ${SNAPSHOT_SEED}); must equal the S0 seed` },
  'cap-seed': { type: 'string', help: `seed for the cap-of-4 tie-breaks (default ${CAP_SEED})` },
  write: { type: 'boolean', help: 'insert one rt_runs row (stage S1). Needs the migration and an S0 run; not allowed with --from-db-preview' },
  'run-id': { type: 'string', help: `S1 run id (default ${DEFAULT_S1_RUN_ID})` },
};

export interface Deps {
  db?: Db;
  log?: (line: string) => void;
  env?: Env;
  outDir?: string;
}

interface ProfileFlags { bio: CareerMention; description: CareerMention; hasProfile: boolean; offerings: boolean }

async function readProfileFlags(db: Db, result: PrepareResult): Promise<Map<string, ProfileFlags>> {
  const ids = new Map<number, string>();
  for (const p of result.cohort) {
    const m = /^profile:(\d+)$/.exec(p.person_key);
    if (m) ids.set(Number(m[1]), p.person_key);
  }
  const profiles = new Map<string, { bio: string | null; summary: string | null; offerings: unknown }>();
  const list = [...ids.keys()];
  for (let i = 0; i < list.length; i += 200) {
    const { data, error } = await db.from('experiencer_profiles').select('id, bio, summary, offerings').in('id', list.slice(i, i + 200));
    if (error) throw new Error(`experiencer_profiles read failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as Array<{ id: number; bio: string | null; summary: string | null; offerings: unknown }>) {
      profiles.set(ids.get(Number(r.id))!, r);
    }
  }
  return new Map(result.cohort.map((p) => {
    const prof = profiles.get(p.person_key);
    return [p.person_key, {
      hasProfile: prof !== undefined,
      bio: prof ? careerMention(profileTexts(prof)) : { book: false, speaking: false },
      offerings: prof ? offeringsNonEmpty(prof.offerings) : false,
      description: { book: false, speaking: false },
    }];
  }));
}

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s1/prepare.ts', 'S1 prepare: duplicates, language, cap, teller profile, stated dates (code only).', OPTIONS)); return; }
  const preview = parsed.values['from-db-preview'] === true;
  const write = parsed.values.write === true;
  if (preview && write) throw new CliError('--write is not allowed with --from-db-preview (preview writes nothing)');
  const runId = str(parsed.values['run-id']) ?? DEFAULT_S1_RUN_ID;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(runId)) throw new CliError(`bad --run-id "${runId}"`);
  const capSeed = str(parsed.values['cap-seed']) ?? CAP_SEED;
  const outDir = deps.outDir ?? OUT_DIR;
  const db = deps.db ?? createRtServiceClient(deps.env);

  log(`S1 prepare (${preview ? 'preview from the database, read-only' : 'frozen snapshot'}${write ? ', --write' : ''}), cap seed ${capSeed}`);
  if (write && !(await rtTablesExist(db))) throw new CliError('rt_* tables do not exist: apply the migration first');

  const snap = await loadSnapshot(db, {
    fromDbPreview: preview, snapshotRun: str(parsed.values['snapshot-run']), snapshotSeed: str(parsed.values['snapshot-seed']), env: deps.env, log,
  });
  const result = await runPrepare({ rows: snap.rows, loadTexts: makeTextLoader(db, snap), capSeed });

  // ---- teller profile (step 6) ----
  const flags = await readProfileFlags(db, result);
  for (const p of result.cohort) flags.get(p.person_key)!.description = careerMention(snap.rows.filter((r) => r.person_key === p.person_key).map((r) => r.description));
  const careerAny = result.cohort.filter((p) => { const f = flags.get(p.person_key)!; return f.bio.book || f.bio.speaking || f.description.book || f.description.speaking; }).length;

  // ---- stated dates (step 8, regex part) ----
  const selectedRows = result.cohort.flatMap((p) => p.selected.map((r) => ({ p, r, d: extractStatedDate(r.title, r.description, r.upload_date) })));
  const stated = selectedRows.filter((x) => x.d?.kind === 'stated').length;
  const inferred = selectedRows.filter((x) => x.d?.kind === 'inferred').length;

  // ---- pairs ----
  let consecutive = 0;
  let firstLast = 0;
  for (const p of result.cohort) {
    for (const pr of makePairs(p.selected.map((r) => ({ video_id: r.video_id, date_ms: effectiveDateMs(r) })))) {
      if (pr.kind === 'consecutive') consecutive++; else firstLast++;
    }
  }

  // ---- outputs ----
  const groupCount: Record<string, number> = { '2': 0, '3-5': 0, '6+': 0 };
  for (const p of result.cohort) groupCount[pilotGroup(p.prepared.length)!]++;
  const files = {
    cohort: writeOut('s1_cohort.csv', csvText(
      ['person_code', 'n_snapshot', 'n_prepared', 'n_selected', 'pilot_group', 'has_profile', 'bio_book', 'bio_speaking', 'offerings_listed', 'desc_book', 'desc_speaking'],
      result.cohort.map((p) => { const f = flags.get(p.person_key)!; return [p.person_code, p.nSnapshot, p.prepared.length, p.selected.length, pilotGroup(p.prepared.length), f.hasProfile, f.bio.book, f.bio.speaking, f.offerings, f.description.book, f.description.speaking]; }),
    ), outDir),
    tellings: writeOut('s1_selected_tellings.csv', csvText(
      ['person_code', 'video_id', 'upload_date', 'stated_date', 'precision', 'kind', 'source', 'cue'],
      selectedRows.map(({ p, r, d }) => [p.person_code, r.video_id, r.upload_date ?? '', d?.date ?? '', d?.precision ?? '', d?.kind ?? 'upload_only', d?.source ?? '', d?.cue ?? '']),
    ), outDir),
    short: writeOut('s1_short_tellings.csv', shortTellingsCsv(result.shortTellings), outDir),
    duplicates: writeOut('s1_duplicates_removed.csv', csvText(
      ['person_code', 'video_kept', 'video_removed', 'coverage', 'longest_run', 'words_kept', 'words_removed', 'group_size', 'evidence_with', 'linked_via'],
      result.dupRemovals.map((d) => [d.person_code, d.kept, d.removed, d.coverage.toFixed(4), d.longest_run, d.words_kept, d.words_removed, d.group_size, d.evidence_with, d.linked_via.length ? d.linked_via.join(' > ') : 'direct']),
    ), outDir),
    dupPairs: writeOut('dup_pairs_scored.csv', dupPairsCsv(result.dupPairs), outDir),
    language: writeOut('s1_language_flags.csv', csvText(
      ['video_id', 'person_code', 'stopword_ratio', 'tokens', 'status'],
      result.language.filter((l) => l.flagged || l.borderline).map((l) => [l.video_id, l.person_code, l.ratio.toFixed(4), l.tokens, `${l.flagged ? 'excluded' : 'kept'}${l.borderline ? '_borderline' : ''}`]),
    ), outDir),
  };

  // ---- report ----
  log('');
  log(result.flow.toString());
  log('');
  const t = result.thresholds;
  log(`tellings under ${t.minTellingWords} words excluded: ${result.shortTellings.length} (listed in ${files.short.file})`);
  log(`duplicate rule: skip the first ${t.dupSkipWords} words; blocks of >= ${t.dupMinBlock} words cover >= ${t.dupCoverageMin} of the shorter transcript AND a block of >= ${t.dupLongRunMin} words`);
  const chains = result.dupGroups.filter((g) => g.chain).length;
  log(`duplicates removed: ${result.dupRemovals.length} in ${result.dupGroups.length} duplicate groups (${chains} are chains: not every pair of members matches; ${result.dupGroups.reduce((n, g) => n + g.indirect, 0)} removed videos match the kept video only through another member); kept video, removed video, evidence pair scores and linked_via in ${files.duplicates.file}`);
  const sameCount = result.dupPairs.filter((p) => p.same).length;
  log(`same-person pairs passing the lossless pre-filter: ${result.dupPairs.length} (coverage and longest run for each in ${files.dupPairs.file}); ${sameCount} of them are the same recording`);
  for (const p of result.dupPairs) log(`  ${p.person_code} ${p.a} ${p.b} coverage ${p.coverage.toFixed(3)} longest run ${p.longest_run} words ${p.words_a}/${p.words_b} ${p.same ? 'SAME RECORDING' : 'different'}`);
  const flagged = result.language.filter((l) => l.flagged);
  const border = result.language.filter((l) => l.borderline);
  log(`language: ${result.language.length} videos checked, ${flagged.length} excluded (ratio < ${result.thresholds.stopWordMin}); ${border.length} borderline (within 0.05 of the threshold), listed in ${files.language.file}`);
  for (const l of border.sort((a, b) => a.ratio - b.ratio).slice(0, 40)) log(`  ${l.flagged ? 'EXCLUDED' : 'kept    '} ${l.video_id} ratio ${l.ratio.toFixed(3)} (${l.tokens} words)`);
  if (border.length > 40) log(`  ... ${border.length - 40} more in the file`);
  log(`teller profile: ${result.cohort.length} people; book or speaking mention (profile or description): ${careerAny}`);
  log(`stated recording dates (regex, selected tellings): ${stated} stated, ${inferred} inferred (bracketed year), ${selectedRows.length - stated - inferred} upload only, of ${selectedRows.length}`);
  log(`pairs to compare: ${consecutive} consecutive + ${firstLast} first-to-last = ${consecutive + firstLast}`);
  log(`pilot groups available (tellings after dedup/language): ${PILOT_GROUPS.map((g) => `${g}: ${groupCount[g]}`).join(', ')}`);
  log('SET_PIECE: not run (needs the experiencer speech from S2; see lib/setpiece.ts)');
  log(`files: ${Object.values(files).map((f) => f.file).join(', ')}`);

  if (!write) { log('\nnothing written to the database.'); return; }
  if (snap.mode !== 'db' || !snap.snapshotRunId) throw new CliError('--write needs a frozen snapshot');
  const params = {
    snapshot_run_id: snap.snapshotRunId,
    thresholds: result.thresholds,
    flow: result.flow.toJSON(),
    counts: { cohort_people: result.cohort.length, short_tellings_excluded: result.shortTellings.length, duplicates_removed: result.dupRemovals.length, duplicate_groups: result.dupGroups.length, duplicate_chains: chains, duplicate_indirect_removals: result.dupGroups.reduce((n, g) => n + g.indirect, 0), pairs_passing_prefilter: result.dupPairs.length, pairs_same_recording: sameCount, language_excluded: flagged.length, language_borderline: border.length, pairs_consecutive: consecutive, pairs_first_last: firstLast, pilot_groups_available: groupCount },
    file_hashes: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.sha256])),
  };
  const { data, error } = await db.from('rt_runs').select('id, status, params').eq('id', runId);
  if (error) throw new Error(`read rt_runs failed: ${error.message}`);
  const prev = ((data ?? []) as unknown as Array<{ id: string; status: string; params: { file_hashes?: unknown } }>)[0];
  if (prev) {
    if (!sameJson(prev.params.file_hashes, params.file_hashes)) throw new CliError(`run ${runId} already recorded with different outputs; refusing (use a new --run-id if the inputs legitimately changed)`);
    if (prev.status === 'completed') {
      log(`run ${runId} already recorded with identical outputs (status completed); nothing to do`);
    } else if (prev.status === 'running') {
      // An earlier --write inserted the row and stopped before the bookkeeping update. The outputs are identical, so finish it.
      await rtUpdateRun(db, runId, { status: 'completed', finished_at: new Date().toISOString() });
      log(`run ${runId} was left "${prev.status}" with identical outputs; marked completed`);
    } else {
      throw new CliError(`run ${runId} has status "${prev.status}"; refusing to touch it (use a new --run-id)`);
    }
    return;
  }
  await rtInsert(db, 'rt_runs', { id: runId, stage: 'S1', scope: null, snapshot_run_id: snap.snapshotRunId, status: 'running', params, script: 's1/prepare.ts', git_sha: gitSha() }, { validateRefs: false });
  await rtUpdateRun(db, runId, { status: 'completed', finished_at: new Date().toISOString() });
  log(`recorded rt_runs ${runId}`);
}

if (isDirectRun('s1/prepare') || isDirectRun('s1\\prepare')) runCli(main);
