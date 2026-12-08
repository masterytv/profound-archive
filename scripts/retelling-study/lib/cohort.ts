/**
 * Who is coded, in which mode (PROTOCOL sections 5, 8a and the 2026-12-07 change-log rows).
 *
 *  pilot    exactly the people in out/pilot_sample.json (PROTOCOL 8a). The file is refused unless its SHA-256 equals
 *           the one passed with --pilot-sha or recorded by an earlier pilot run; each person must still be in the
 *           S1 cohort and in the group the sample recorded. Tellings: the cap-of-4 selection of S1.
 *  full     the whole S1 cohort, the cap-of-4 selection of S1.
 *  long_run exploratory: everyone with >= LONG_RUN_MIN_TELLINGS tellings after S1 (before the cap); ALL their
 *           prepared tellings; all consecutive pairs (never pooled into C1/C2).
 *
 * The cohort is recomputed from the frozen snapshot with the S1 code (runPrepare) and checked against the recorded S1
 * run (rt_runs): same snapshot run, same thresholds and, for the full cohort, the same flow table. Transcript hashes
 * are verified against rt_snapshot by the loader before any text is used (lib/snapshot.ts).
 *
 * S2-specific exclusions (narrated readings, a target person that cannot be found confidently, no usable NDE
 * segment) are applied afterwards by applyExclusions(): a telling that leaves the study is counted as its own flow
 * step, and a person left with fewer than 2 tellings drops out (PROTOCOL section 13, 2026-12-07, decision 3).
 */
import { readFileSync } from 'fs';
import {
  CAP_SEED, DEFAULT_S0_RUN_ID, DEFAULT_S1_RUN_ID, LONG_RUN_MIN_TELLINGS, MAX_TOKENS_CAP, PILOT_GROUPS, RETRY_ALLOWANCE_EXHAUSTED, RETRY_REFUSED_BY_CAP, RT_MAX_UNBILLED_ATTEMPTS, TRUNCATED_AT_CAP_ERROR,
  UNBILLED_ATTEMPTS_EXHAUSTED, type PilotGroup, type StudyMode,
} from './config';
import { compareStr, sameJson, sha256Hex } from './hash';
import { makePairs, type TellingPair } from './pairs';
import { effectiveDateMs, type SnapshotRow } from './snapshot';
import { rtTablesExist, type Db } from './supabase';
import { loadSnapshot, makeTextLoader } from '../s1/load';
import { pilotGroup, runPrepare, type PersonOutcome, type PrepareResult } from '../s1/pipeline';

export class CohortError extends Error {
  constructor(message: string) { super(message); this.name = 'CohortError'; }
}

export interface StudyPerson {
  person_code: string;
  /** Pilot group by tellings after S1 (before the cap). */
  group: PilotGroup | null;
  /** Video ids of the tellings to code, in time order. */
  videos: string[];
}

export interface PilotSample {
  kind: string;
  seed: string;
  snapshot_run_id: string | null;
  frame: { cohort_people: number; available: Record<string, number> };
  per_group: number;
  thresholds: Record<string, unknown>;
  person_codes: Record<string, string[]>;
}

export interface S1RunInfo {
  id: string;
  status: string;
  snapshot_run_id: string | null;
  params: {
    thresholds?: Record<string, unknown>;
    flow?: unknown;
    counts?: { cohort_people?: number; pairs_consecutive?: number; pairs_first_last?: number; pilot_groups_available?: Record<string, number> };
  };
}

// ---- pilot sample file -------------------------------------------------------------------------------------

export function readPilotSampleFile(file: string): { record: PilotSample; sha256: string; text: string } {
  const text = readFileSync(file, 'utf8');
  let record: PilotSample;
  try { record = JSON.parse(text) as PilotSample; } catch { throw new CohortError(`pilot sample ${file} is not valid JSON`); }
  if (record.kind !== 'retelling-study-pilot-sample') throw new CohortError(`pilot sample ${file} is not a retelling-study pilot sample`);
  return { record, sha256: sha256Hex(text), text };
}

// ---- committed pilot sha record ---------------------------------------------------------------------------------

export interface PilotShaRecord { sha256: string; seed: string }

/** Parses research/retelling-study/results/pilot-sample.sha256: lines `sha256: <64 hex>` and `seed: <seed>` (`=` or space also accepted). */
export function parsePilotShaRecord(text: string): PilotShaRecord {
  const grab = (key: string): string | undefined => {
    const m = new RegExp(`^\\s*${key}\\s*[:= ]\\s*(\\S+)\\s*$`, 'im').exec(text);
    return m ? m[1] : undefined;
  };
  const sha = (grab('sha256') ?? '').toLowerCase();
  const seed = grab('seed');
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new CohortError('pilot-sample.sha256 has no valid "sha256: <64 hex>" line');
  if (!seed) throw new CohortError('pilot-sample.sha256 has no "seed: <seed>" line');
  return { sha256: sha, seed };
}

/** Reads the committed record; refuses when the file is missing (a pilot cannot run without it). */
export function readPilotShaRecord(file: string): PilotShaRecord {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { throw new CohortError(`the committed pilot sample record ${file} is missing; a pilot run needs it (sha256 and seed of out/pilot_sample.json)`); }
  return parsePilotShaRecord(text);
}

/**
 * The pilot sample file must hash to the committed record and carry its seed, WHATEVER the run id: a re-run under a new
 * --run-id cannot swap in another sample.
 */
export function assertCommittedPilot(actualSha: string, actualSeed: string, committed: PilotShaRecord): void {
  if (actualSha !== committed.sha256) {
    throw new CohortError(`out/pilot_sample.json hashes to ${actualSha.slice(0, 12)}... but the committed pilot-sample.sha256 records ${committed.sha256.slice(0, 12)}...; refusing`);
  }
  if (actualSeed !== committed.seed) throw new CohortError(`pilot sample seed "${actualSeed}" differs from the committed seed "${committed.seed}"; refusing`);
}

/** S3 and S4 pilot runs: the S2 run they read must have been made with the committed sample. */
export function assertUpstreamPilotSha(upstreamSha: unknown, committed: PilotShaRecord, upstreamId: string): void {
  if (typeof upstreamSha !== 'string' || upstreamSha !== committed.sha256) {
    throw new CohortError(`upstream run ${upstreamId} records pilot sample ${String(upstreamSha).slice(0, 12)}..., not the committed ${committed.sha256.slice(0, 12)}...; refusing`);
  }
}

/**
 * Decides which SHA-256 the pilot file must have. `cliSha` is --pilot-sha; `recordedSha` is the one an earlier
 * pilot run stored in rt_runs.params. When both exist they must agree. When neither exists the run is refused:
 * the first pilot run must be given the SHA that s1/pilot-sample.ts printed.
 */
export function expectedPilotSha(cliSha: string | undefined, recordedSha: string | undefined): string {
  const norm = (s: string | undefined) => (s === undefined ? undefined : s.trim().toLowerCase());
  const a = norm(cliSha);
  const b = norm(recordedSha);
  for (const v of [a, b]) if (v !== undefined && !/^[0-9a-f]{64}$/.test(v)) throw new CohortError(`not a SHA-256 (64 hex characters): ${v.slice(0, 20)}`);
  if (a && b && a !== b) throw new CohortError(`--pilot-sha does not equal the SHA-256 recorded by the earlier pilot run (${b.slice(0, 12)}...); refusing`);
  const exp = a ?? b;
  if (!exp) throw new CohortError('pilot mode needs --pilot-sha <sha256> (the value s1/pilot-sample.ts printed) the first time; none is recorded yet');
  return exp;
}

/** Refuses when the file's SHA-256 differs from the expected one. */
export function assertPilotSha(actual: string, expected: string): void {
  if (actual !== expected) {
    throw new CohortError(`pilot sample SHA-256 ${actual.slice(0, 12)}... differs from the expected ${expected.slice(0, 12)}...; refusing (the sample must be exactly the one recorded)`);
  }
}

export interface LoadPilotInput { pilotFile?: string; pilotShaFile?: string; cliSha?: string; recordedSha?: string }

/**
 * Reads out/pilot_sample.json and refuses unless it matches ALL of: the committed pilot-sample.sha256 (sha and seed,
 * whatever the run id), --pilot-sha when given, and the sha recorded by an earlier pilot run of the same id.
 */
export function loadPilotSample(i: LoadPilotInput): { record: PilotSample; sha256: string; text: string } {
  if (!i.pilotFile) throw new CohortError('pilot mode needs the pilot sample file');
  if (!i.pilotShaFile) throw new CohortError('pilot mode needs the committed pilot-sample.sha256 record');
  const pilot = readPilotSampleFile(i.pilotFile);
  assertCommittedPilot(pilot.sha256, pilot.record.seed, readPilotShaRecord(i.pilotShaFile));
  // --pilot-sha and the sha an earlier run recorded are extra checks; the committed record is the authority and is always checked.
  if (i.cliSha !== undefined || i.recordedSha !== undefined) assertPilotSha(pilot.sha256, expectedPilotSha(i.cliSha, i.recordedSha));
  return pilot;
}

// ---- recorded S1 run ----------------------------------------------------------------------------------------

export async function readS1Run(db: Db, s1RunId: string, snapshotRunId: string): Promise<S1RunInfo> {
  if (!(await rtTablesExist(db))) throw new CohortError('rt_* tables do not exist (migration not applied)');
  const { data, error } = await db.from('rt_runs').select('id, stage, status, snapshot_run_id, params').eq('id', s1RunId);
  if (error) throw new Error(`read rt_runs failed: ${error.message}`);
  const row = ((data ?? []) as unknown as Array<S1RunInfo & { stage: string }>)[0];
  if (!row) throw new CohortError(`S1 run ${s1RunId} is not recorded in rt_runs; run s1/prepare.ts --write first`);
  if (row.stage !== 'S1') throw new CohortError(`run ${s1RunId} is stage ${row.stage}, not S1`);
  if (row.status !== 'completed') throw new CohortError(`S1 run ${s1RunId} has status "${row.status}", not "completed"`);
  if (row.snapshot_run_id !== snapshotRunId) throw new CohortError(`S1 run ${s1RunId} read snapshot ${row.snapshot_run_id}, not ${snapshotRunId}`);
  return row;
}

// ---- selecting people by mode -----------------------------------------------------------------------------

export interface SelectInput {
  mode: StudyMode;
  cohort: ReadonlyArray<Pick<PersonOutcome, 'person_code' | 'prepared' | 'selected'>>;
  pilot?: PilotSample;
}

/** Pure selection of people and tellings for a mode. Throws CohortError for a pilot sample that no longer fits. */
export function selectPeople(i: SelectInput): StudyPerson[] {
  const byCode = new Map(i.cohort.map((p) => [p.person_code, p]));
  const asPerson = (p: Pick<PersonOutcome, 'person_code' | 'prepared'>, rows: ReadonlyArray<SnapshotRow>): StudyPerson => ({
    person_code: p.person_code, group: pilotGroup(p.prepared.length), videos: rows.map((r) => r.video_id),
  });
  if (i.mode === 'pilot') {
    if (!i.pilot) throw new CohortError('pilot mode needs the pilot sample');
    const out: StudyPerson[] = [];
    for (const g of PILOT_GROUPS) {
      for (const code of i.pilot.person_codes[g] ?? []) {
        const p = byCode.get(code);
        if (!p) throw new CohortError(`pilot person ${code} (group ${g}) is no longer in the S1 cohort; refusing`);
        const now = pilotGroup(p.prepared.length);
        if (now !== g) throw new CohortError(`pilot person ${code} was drawn in group ${g} but now has ${p.prepared.length} tellings (group ${now}); the S1 result changed, refusing`);
        out.push(asPerson(p, p.selected));
      }
    }
    return out.sort((a, b) => compareStr(a.person_code, b.person_code));
  }
  if (i.mode === 'full') return i.cohort.map((p) => asPerson(p, p.selected)).sort((a, b) => compareStr(a.person_code, b.person_code));
  return i.cohort
    .filter((p) => p.prepared.length >= LONG_RUN_MIN_TELLINGS)
    .map((p) => asPerson(p, p.prepared))
    .sort((a, b) => compareStr(a.person_code, b.person_code));
}

// ---- pairs ----------------------------------------------------------------------------------------------------

/**
 * Pairs to align. pilot / full: consecutive pairs in time order plus first-to-last for 3 or more tellings
 * (PROTOCOL 5, lib/pairs.ts). long_run: all consecutive pairs only (the 2026-12-07 change-log row says "all
 * consecutive pairs"; the first-to-last pair is not added, see the README's open points).
 */
export function pairsFor(mode: StudyMode, tellings: ReadonlyArray<{ video_id: string; date_ms: number }>): TellingPair[] {
  const pairs = makePairs(tellings);
  return mode === 'long_run' ? pairs.filter((p) => p.kind === 'consecutive') : pairs;
}

// ---- S2 exclusions ---------------------------------------------------------------------------------------------

export type ExclusionReason =
  | 'narrated_reading' | 'target_not_confident' | 'segmentation_failed' | 'no_nde_segment' | 'nde_quote_unverified' | 'details_failed'
  /** Failed and not retried because the run's retry allowance was used (own flow line, not a model failure). */
  | 'not_retried_allowance'
  /** Failed and not retried because the budget gate refused the retry (billed input above the counted input). */
  | 'not_retried_cap'
  /** The API gave no answer in RT_MAX_UNBILLED_ATTEMPTS tries (expired, canceled, errored without usage): nothing was billed. */
  | 'no_api_answer'
  /** S2 or S3: cut off at max_tokens although the request had the output cap (64,000), including an S2 repair attempt cut off again: excluded, not retried. */
  | 'truncated_at_cap';

/** Flow-line labels of the exclusion reasons that are not self-explanatory from their name. */
export const EXCLUSION_LABELS: Partial<Record<ExclusionReason, string>> = {
  not_retried_allowance: 'not retried: retry allowance used',
  not_retried_cap: 'not retried: retry refused by the cap',
  no_api_answer: `API gave no answer after ${RT_MAX_UNBILLED_ATTEMPTS} tries`,
  truncated_at_cap: `cut off at the ${MAX_TOKENS_CAP.toLocaleString('en-US')}-token output cap (truncated_at_cap)`,
};

/** The exclusion reason of a request that failed for good WITHOUT a model answer (final attempt only), or null. */
export function failedForGoodReason(errors: ReadonlyArray<string | null | undefined>): ExclusionReason | null {
  if (errors.includes(RETRY_ALLOWANCE_EXHAUSTED)) return 'not_retried_allowance';
  if (errors.includes(RETRY_REFUSED_BY_CAP)) return 'not_retried_cap';
  if (errors.includes(UNBILLED_ATTEMPTS_EXHAUSTED)) return 'no_api_answer';
  if (errors.includes(TRUNCATED_AT_CAP_ERROR)) return 'truncated_at_cap';
  return null;
}

export interface ExclusionResult {
  people: StudyPerson[];
  /** Tellings that left the study, by reason (each its own step in the flow diagram). */
  excluded: Record<ExclusionReason, string[]>;
  tellingsIn: number;
  tellingsOut: number;
  /** People left with fewer than 2 tellings. */
  droppedPeople: string[];
}

/**
 * Removes the excluded tellings and then the people left with fewer than 2. `excludedBy` maps a video id to the
 * reason it left (the first reason found). Videos not in `excludedBy` stay.
 */
export function applyExclusions(people: ReadonlyArray<StudyPerson>, excludedBy: ReadonlyMap<string, ExclusionReason>): ExclusionResult {
  const excluded: Record<ExclusionReason, string[]> = { narrated_reading: [], target_not_confident: [], segmentation_failed: [], no_nde_segment: [], nde_quote_unverified: [], details_failed: [], not_retried_allowance: [], not_retried_cap: [], no_api_answer: [], truncated_at_cap: [] };
  const kept: StudyPerson[] = [];
  const dropped: string[] = [];
  let tellingsIn = 0;
  for (const p of people) {
    tellingsIn += p.videos.length;
    const stay: string[] = [];
    for (const v of p.videos) {
      const why = excludedBy.get(v);
      if (why) excluded[why].push(v); else stay.push(v);
    }
    if (stay.length >= 2) kept.push({ ...p, videos: stay }); else dropped.push(p.person_code);
  }
  return { people: kept, excluded, tellingsIn, tellingsOut: kept.reduce((n, p) => n + p.videos.length, 0), droppedPeople: dropped };
}

/** One printable line per exclusion step (the S2 narrated-reading step is its own line, as required). */
export function exclusionFlowLines(r: ExclusionResult): string[] {
  const lines = [`tellings in: ${r.tellingsIn}`];
  for (const k of Object.keys(r.excluded) as ExclusionReason[]) lines.push(`  excluded, ${EXCLUSION_LABELS[k] ?? k.replace(/_/g, ' ')}: ${r.excluded[k].length}`);
  lines.push(`  people left with fewer than 2 tellings (dropped, their remaining tellings leave too): ${r.droppedPeople.length}`);
  lines.push(`tellings out: ${r.tellingsOut}`);
  return lines;
}

// ---- building the cohort from the database ----------------------------------------------------------------

export interface BuildCohortInput {
  db: Db;
  mode: StudyMode;
  snapshotRunId?: string;
  s1RunId?: string;
  pilotFile?: string;
  pilotSha?: string;
  recordedPilotSha?: string;
  /** The committed record (PILOT_SHA_RELATIVE_PATH). REQUIRED in pilot mode. */
  pilotShaFile?: string;
  log: (s: string) => void;
}

export interface BuiltCohort {
  people: StudyPerson[];
  snapshotRunId: string;
  s1: S1RunInfo;
  snapshotRows: SnapshotRow[];
  prepare: PrepareResult;
  pilot?: { sha256: string; seed: string };
  capSeed: string;
}

export async function buildStudyCohort(i: BuildCohortInput): Promise<BuiltCohort> {
  const snapshotRunId = i.snapshotRunId ?? DEFAULT_S0_RUN_ID;
  const s1RunId = i.s1RunId ?? DEFAULT_S1_RUN_ID;
  const s1 = await readS1Run(i.db, s1RunId, snapshotRunId);
  const snap = await loadSnapshot(i.db, { fromDbPreview: false, snapshotRun: snapshotRunId, log: i.log });

  let pilot: { record: PilotSample; sha256: string } | undefined;
  let rows = snap.rows;
  if (i.mode === 'pilot') {
    pilot = loadPilotSample({ pilotFile: i.pilotFile, pilotShaFile: i.pilotShaFile, cliSha: i.pilotSha, recordedSha: i.recordedPilotSha });
    if (pilot.record.snapshot_run_id !== snapshotRunId) throw new CohortError(`pilot sample was drawn from snapshot ${pilot.record.snapshot_run_id}, not ${snapshotRunId}`);
    const wanted = new Set(Object.values(pilot.record.person_codes).flat());
    rows = snap.rows.filter((r) => wanted.has(r.person_code));
    i.log(`pilot sample ${pilot.sha256.slice(0, 12)}... (seed ${pilot.record.seed}): ${wanted.size} people, ${rows.length} snapshot videos`);
  }

  const capSeed = String((s1.params.thresholds as { capSeed?: unknown } | undefined)?.capSeed ?? CAP_SEED);
  const prepare = await runPrepare({ rows, loadTexts: makeTextLoader(i.db, snap), capSeed });
  const recorded = s1.params.thresholds;
  if (recorded && !sameJson(recorded, prepare.thresholds)) {
    throw new CohortError(`S1 thresholds differ from those recorded by ${s1RunId}; refusing (recorded ${JSON.stringify(recorded)})`);
  }
  if (i.mode !== 'pilot' && s1.params.flow !== undefined && !sameJson(s1.params.flow, prepare.flow.toJSON())) {
    throw new CohortError(`the S1 flow table recomputed now differs from the one recorded by ${s1RunId}; the inputs changed, refusing`);
  }
  if (i.mode === 'pilot' && pilot) {
    const framePeople = pilot.record.frame?.cohort_people;
    const recordedPeople = s1.params.counts?.cohort_people;
    if (framePeople !== undefined && recordedPeople !== undefined && framePeople !== recordedPeople) {
      throw new CohortError(`pilot sample frame has ${framePeople} cohort people but the recorded S1 run has ${recordedPeople}; refusing`);
    }
  }
  const people = selectPeople({ mode: i.mode, cohort: prepare.cohort, pilot: pilot?.record });
  i.log(`${i.mode} cohort: ${people.length} people, ${people.reduce((n, p) => n + p.videos.length, 0)} tellings`);
  return { people, snapshotRunId, s1, snapshotRows: snap.rows, prepare, capSeed, ...(pilot ? { pilot: { sha256: pilot.sha256, seed: pilot.record.seed } } : {}) };
}

/** Time-ordered { video_id, date_ms } for a person's videos, from snapshot rows. */
export function datedVideos(videos: readonly string[], byId: ReadonlyMap<string, SnapshotRow>): Array<{ video_id: string; date_ms: number }> {
  return videos.map((v) => {
    const r = byId.get(v);
    if (!r) throw new CohortError(`video ${v} is not in the snapshot`);
    return { video_id: v, date_ms: effectiveDateMs(r) };
  });
}
