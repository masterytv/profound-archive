/**
 * Imports the owner's duplicate-check marks (PROTOCOL section 13, 2026-12-07, rounds 1 and 2) into rt_marks.
 *
 * Input: the two artifact exports in scripts/retelling-study/out/ (gitignored):
 *   dup_marks_raw.jsonl   round 1, collection "dupmarks"
 *   dup_marks2_raw.jsonl  round 2, collection "dupmarks2"
 * One JSON object per line, possibly with some text in front of it. The object holds {id, data, version,
 * updatedAt}; data holds {target 'a|b', n, answer, note?, marker_role, marker_name, marker_uid, presented_at,
 * updated_at, narrated?}.
 *
 * Mapping to rt_marks (supabase/migrations/20261207_001_retelling_study.sql):
 *   run_id null; marker_id = a ROLE CODE, not the artifact's platform user id (see markerCodes: 'owner' for the one
 *   owner uid, 'second_checker_1', 'second_checker_2' ... for second checkers, numbered in order of first mark; if
 *   one role ever has two distinct uids they are numbered too: 'owner_1', 'owner_2'); marker_role as exported
 *   ('owner' | 'second_checker'); mark_kind
 *   'dup_threshold'; target_table null; target_id = target ('<video_id_a>|<video_id_b>'); sample_id 'dupcheck-r1' or
 *   'dupcheck-r2'; answer as exported; shown_ai_answer false (the marker never saw any AI answer; the migration
 *   forces false for this kind); note = the owner's note (round 1 rows get a fixed prefix, see ROUND1_NOTE_PREFIX);
 *   presented_at, created_at = the time the answer was recorded (data.updated_at); fields = {round, n,
 *   artifact_collection, artifact_id, artifact_version, narrated?}. The marker's NAME and platform user id are not
 *   stored; artifact_id is the export's row id with the user id replaced by the role code.
 *
 * "cannot_tell" (round 2): rt_marks_dup_target_shape only allows 'same_recording' and 'different_recording' for
 * dup_threshold and there is no "unsure" column, and the migration is not changed here. Those rows are therefore
 * NOT imported: they are counted and listed in the output (round, n, target). The raw export keeps them.
 *
 * Order and "latest row wins": rt_latest_marks takes the newest row per (kind, target, marker). Round-2 re-marks
 * of round-1 pairs must be newer, so rows are inserted round 1 first, and round-1 rows are refused when round-2
 * rows already exist. A round-2 "cannot_tell" for a pair the same marker answered in round 1 is refused too (the
 * round-1 row would stay the latest answer) unless --allow-stale-round1 is given.
 *
 *   (default)  dry run: parses the files and prints what would be inserted. Does not connect to the database.
 *   --check-db with the dry run: also reads rt_marks (read-only) and reports conflicts.
 *   --write    inserts, append-only (INSERT only; no update, delete or upsert exists in this folder). RE-IMPORTS ARE
 *              SAFE: a row already present with the identical (round, marker, target, answer) is skipped and
 *              counted. Refuses if an existing row for the same (round, marker, target) has a DIFFERENT answer, on the
 *              round-2-before-round-1 case above, on the stale round-1 case above, or if the rt_* tables do not exist.
 *   --marker-role owner|second_checker   import only that role's marks (marker codes are numbered over all marks
 *              first, so a code never depends on the filter).
 */
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import type { Env } from '../lib/env';
import { createRtServiceClient, rtInsert, rtTablesExist, selectAll, type Db } from '../lib/supabase';
import { OUT_DIR } from './load';

const OPTIONS: Record<string, OptDef> = {
  write: { type: 'boolean', help: 'insert the rows into rt_marks (append-only); default is a dry run' },
  'check-db': { type: 'boolean', help: 'dry run only: also read rt_marks (read-only) and report conflicts' },
  round: { type: 'string', help: 'import only round 1 or 2 (default both, round 1 first)' },
  'marker-role': { type: 'string', help: "import only this role's marks: owner or second_checker (default both)" },
  'allow-stale-round1': { type: 'boolean', help: 'allow a round-2 cannot_tell for a pair the same marker answered in round 1 (that round-1 row stays the latest answer)' },
  dir: { type: 'string', help: `folder with the two export files (default ${OUT_DIR})` },
};

export const MARK_KIND = 'dup_threshold';
export const ALLOWED_ANSWERS = ['same_recording', 'different_recording'] as const;
export const SKIPPED_ANSWER = 'cannot_tell';
export const ROUNDS = {
  1: { file: 'dup_marks_raw.jsonl', collection: 'dupmarks', sampleId: 'dupcheck-r1' },
  2: { file: 'dup_marks2_raw.jsonl', collection: 'dupmarks2', sampleId: 'dupcheck-r2' },
} as const;
export type Round = keyof typeof ROUNDS;

export const ROUND1_NOTE_PREFIX = "[Round 1: the page showed only each video's opening ~130 words (design flaw); this mark was not used to set the duplicate rule.]";

export interface ParsedMark {
  round: Round;
  n: number;
  target: string;
  answer: string;
  note: string | null;
  marker_uid: string;
  marker_role: 'owner' | 'second_checker';
  presented_at: string;
  updated_at: string;
  narrated: boolean | null;
  artifact_id: string;
  artifact_version: number | null;
}

export type MarkRow = {
  run_id: null;
  marker_id: string;
  marker_role: 'owner' | 'second_checker';
  mark_kind: typeof MARK_KIND;
  target_table: null;
  target_id: string;
  sample_id: string;
  answer: (typeof ALLOWED_ANSWERS)[number];
  fields: Record<string, unknown>;
  shown_ai_answer: false;
  note: string | null;
  presented_at: string;
  created_at: string;
};

/** The JSON object on a line that may have text in front of it; null for a blank line. Throws when none parses. */
export function parseJsonLine(line: string): unknown | null {
  const t = line.trim();
  if (t === '') return null;
  try { return JSON.parse(t); } catch { /* maybe a notice in front */ }
  for (let at = t.indexOf('{'); at >= 0; at = t.indexOf('{', at + 1)) {
    try { return JSON.parse(t.slice(at)); } catch { /* try the next brace */ }
  }
  throw new Error('no JSON object on the line');
}

const isIso = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** Parses and validates one export file. Throws one CliError listing every bad line. */
export function parseMarksFile(text: string, round: Round): { marks: ParsedMark[]; superseded: number } {
  const problems: string[] = [];
  const marks: ParsedMark[] = [];
  text.split(/\r?\n/).forEach((line, idx) => {
    const where = `${ROUNDS[round].file} line ${idx + 1}`;
    let obj: unknown;
    try { obj = parseJsonLine(line); } catch (e) { problems.push(`${where}: ${(e as Error).message}`); return; }
    if (obj === null) return;
    const o = obj as { id?: unknown; version?: unknown; data?: Record<string, unknown> };
    const d = o.data;
    if (!d || typeof d !== 'object') { problems.push(`${where}: no data object`); return; }
    const bad: string[] = [];
    if (typeof d.target !== 'string' || !/^[^|]+\|[^|]+$/.test(d.target)) bad.push('target');
    if (typeof d.answer !== 'string' || ![...ALLOWED_ANSWERS, SKIPPED_ANSWER].includes(d.answer as never)) bad.push('answer');
    if (d.marker_role !== 'owner' && d.marker_role !== 'second_checker') bad.push('marker_role');
    if (typeof d.marker_uid !== 'string' || d.marker_uid.trim() === '') bad.push('marker_uid');
    if (!Number.isInteger(d.n)) bad.push('n');
    if (!isIso(d.presented_at)) bad.push('presented_at');
    if (!isIso(d.updated_at)) bad.push('updated_at');
    if (d.note != null && typeof d.note !== 'string') bad.push('note');
    if (d.narrated != null && typeof d.narrated !== 'boolean') bad.push('narrated');
    if (typeof o.id !== 'string') bad.push('id');
    if (bad.length) { problems.push(`${where}: invalid ${bad.join(', ')}`); return; }
    marks.push({
      round, n: d.n as number, target: d.target as string, answer: d.answer as string,
      note: typeof d.note === 'string' && d.note.trim() !== '' ? d.note : null,
      marker_uid: d.marker_uid as string, marker_role: d.marker_role as ParsedMark['marker_role'],
      presented_at: new Date(d.presented_at as string).toISOString(), updated_at: new Date(d.updated_at as string).toISOString(),
      narrated: typeof d.narrated === 'boolean' ? d.narrated : null,
      artifact_id: o.id as string, artifact_version: typeof o.version === 'number' ? o.version : null,
    });
  });
  if (problems.length) throw new CliError(`cannot import:\n  ${problems.join('\n  ')}`);
  // One answer per (marker = role + uid, target) within a round: if the export holds several, the most recently recorded wins.
  const latest = new Map<string, ParsedMark>();
  for (const m of marks) {
    const k = `${markerKey(m.marker_role, m.marker_uid)}\u0000${m.target}`;
    const prev = latest.get(k);
    if (!prev || m.updated_at >= prev.updated_at) latest.set(k, m);
  }
  const kept = [...latest.values()].sort((a, b) => a.n - b.n || (a.target < b.target ? -1 : 1));
  return { marks: kept, superseded: marks.length - kept.length };
}

export type MarkerRole = ParsedMark['marker_role'];

/** Key of a marker in the code map: role and uid together (one uid under both roles is two markers). */
export function markerKey(role: MarkerRole, uid: string): string { return `${role}\u0000${uid}`; }

/**
 * Role codes for the markers, so that the platform user ids (u_...) are not stored. Per role, the distinct uids are
 * ordered by their first mark (presented_at, then updated_at, then uid). 'owner' with one uid is just 'owner';
 * second checkers are always numbered ('second_checker_1', ...); a role with two or more uids is numbered
 * ('owner_1', 'owner_2'). Returns markerKey(role, uid) -> code, so one uid that appears under both roles keeps two
 * distinct codes. Pure; independent of the order of `marks`.
 */
export function markerCodes(marks: ReadonlyArray<Pick<ParsedMark, 'marker_uid' | 'marker_role' | 'presented_at' | 'updated_at'>>): Map<string, string> {
  const first = new Map<string, { role: MarkerRole; uid: string; at: string; upd: string }>();
  for (const m of marks) {
    const k = markerKey(m.marker_role, m.marker_uid);
    const f = first.get(k);
    if (!f || m.presented_at < f.at || (m.presented_at === f.at && m.updated_at < f.upd)) first.set(k, { role: m.marker_role, uid: m.marker_uid, at: m.presented_at, upd: m.updated_at });
  }
  const out = new Map<string, string>();
  for (const role of ['owner', 'second_checker'] as const) {
    const uids = [...first.entries()].filter(([, v]) => v.role === role)
      .map(([, v]) => ({ uid: v.uid, at: v.at, upd: v.upd }))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.upd < b.upd ? -1 : a.upd > b.upd ? 1 : a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    uids.forEach((u, i) => out.set(markerKey(role, u.uid), role === 'owner' && uids.length === 1 ? 'owner' : `${role}_${i + 1}`));
  }
  return out;
}

/** Maps a parsed mark to an rt_marks row, or null when it cannot be stored (answer cannot_tell). */
export function toRow(m: ParsedMark, markerId: string): MarkRow | null {
  if (!(ALLOWED_ANSWERS as readonly string[]).includes(m.answer)) return null;
  const note = m.round === 1 ? (m.note ? `${ROUND1_NOTE_PREFIX} ${m.note}` : ROUND1_NOTE_PREFIX) : m.note;
  const fields: Record<string, unknown> = {
    round: m.round, n: m.n, artifact_collection: ROUNDS[m.round].collection, artifact_id: m.artifact_id.split(m.marker_uid).join(markerId), artifact_version: m.artifact_version,
  };
  if (m.narrated !== null) fields.narrated = m.narrated;
  return {
    run_id: null, marker_id: markerId, marker_role: m.marker_role, mark_kind: MARK_KIND, target_table: null, target_id: m.target,
    sample_id: ROUNDS[m.round].sampleId, answer: m.answer as MarkRow['answer'], fields, shown_ai_answer: false, note,
    presented_at: m.presented_at, created_at: m.updated_at,
  };
}

/** Final check on the rows: none may contain a marker's platform user id anywhere (JSON of the whole row). Throws without naming the id. */
export function assertNoMarkerUids(rows: readonly MarkRow[], marks: ReadonlyArray<Pick<ParsedMark, 'marker_uid'>>): void {
  const json = JSON.stringify(rows);
  const uids = new Set(marks.map((m) => m.marker_uid).filter((u) => u !== ''));
  for (const uid of uids) {
    if (json.includes(uid)) throw new CliError('refusing to import: a marker platform user id appears in a row to be stored (marker_id, fields or note); nothing was written');
  }
}

export interface ImportPlan {
  rows: MarkRow[];
  skipped: ParsedMark[];
  superseded: number;
  /** targets marked in both rounds (round 2 must be inserted after round 1 so it is the latest) */
  inBothRounds: string[];
  /** markerKey(role, uid) -> role code, numbered over ALL marks of the files given (before any role filter) */
  codes: Map<string, string>;
  /** round-2 cannot_tell marks (skipped) whose pair the same marker answered in round 1: that round-1 row would stay the latest */
  staleRound1: ParsedMark[];
}

/**
 * `files` holds the export text per round (any subset). `rounds` (default: all given) selects which rounds yield
 * rows; `markerRole` keeps only that role's marks. Marker codes are numbered over all marks in `files`, so they
 * do not depend on `rounds` or `markerRole` (give both files to keep the numbering stable).
 */
export function planImport(files: ReadonlyMap<Round, string>, opts: { rounds?: readonly Round[]; markerRole?: MarkerRole } = {}): ImportPlan {
  const rounds = opts.rounds ?? [1, 2];
  const parsedByRound = new Map<Round, ParsedMark[]>();
  let superseded = 0;
  for (const round of [1, 2] as const) {
    const text = files.get(round);
    if (text === undefined) continue;
    const parsed = parseMarksFile(text, round);
    if (rounds.includes(round)) superseded += parsed.superseded;
    parsedByRound.set(round, parsed.marks);
  }
  const codes = markerCodes([...parsedByRound.values()].flat());
  const code = (m: ParsedMark) => codes.get(markerKey(m.marker_role, m.marker_uid))!;
  const keep = (m: ParsedMark) => opts.markerRole === undefined || m.marker_role === opts.markerRole;
  const rows: MarkRow[] = [];
  const skipped: ParsedMark[] = [];
  const targets = new Map<Round, Set<string>>();
  for (const round of rounds) {
    const marks = (parsedByRound.get(round) ?? []).filter(keep);
    targets.set(round, new Set(marks.map((m) => m.target)));
    for (const m of marks) {
      const row = toRow(m, code(m));
      if (row) rows.push(row); else skipped.push(m);
    }
  }
  assertNoMarkerUids(rows, [...parsedByRound.values()].flat());
  const both = [...(targets.get(1) ?? [])].filter((t) => targets.get(2)?.has(t)).sort();
  const round1Answered = new Set((parsedByRound.get(1) ?? []).filter((m) => keep(m) && (ALLOWED_ANSWERS as readonly string[]).includes(m.answer)).map((m) => `${code(m)}\u0000${m.target}`));
  const staleRound1 = skipped.filter((m) => m.round === 2 && round1Answered.has(`${code(m)}\u0000${m.target}`));
  return { rows, skipped, superseded, inBothRounds: both, codes, staleRound1 };
}

export interface Conflicts {
  /** rows to insert that already exist with the identical (sample_id, marker_id, target_id, answer): skipped on a re-import */
  identical: MarkRow[];
  /** rows whose (sample_id, marker_id, target_id) exists with a DIFFERENT answer: refuse */
  different: Array<{ sample_id: string; target_id: string; have: string; want: string }>;
  /** rows that would be inserted: the plan minus the identical ones */
  toInsert: MarkRow[];
  /** round-1 rows remain to be inserted for a marker (marker_id) that already has round-2 rows */
  round2BeforeRound1: boolean;
}

/** Read-only: compares the plan with what rt_marks already holds for this mark kind and these sample ids. */
export async function findConflicts(db: Db, rows: readonly MarkRow[]): Promise<Conflicts> {
  const sampleIds = [...new Set([ROUNDS[1].sampleId, ROUNDS[2].sampleId])];
  const have = await selectAll<{ marker_id: string; target_id: string; sample_id: string; answer: string }>(db, 'rt_marks', 'id, marker_id, target_id, sample_id, answer', {
    orderBy: 'id', filter: (q) => q.eq('mark_kind', MARK_KIND).in('sample_id', sampleIds),
  });
  const key = (s: string, m: string, t: string) => `${s}\u0000${m}\u0000${t}`;
  const answers = new Map<string, Set<string>>();
  for (const h of have) {
    const k = key(h.sample_id, h.marker_id, h.target_id);
    const set = answers.get(k);
    if (set) set.add(h.answer); else answers.set(k, new Set([h.answer]));
  }
  const identical: MarkRow[] = [];
  const different: Conflicts['different'] = [];
  const toInsert: MarkRow[] = [];
  for (const r of rows) {
    const a = answers.get(key(r.sample_id, r.marker_id, r.target_id));
    if (!a) toInsert.push(r);
    else if (a.size === 1 && a.has(r.answer)) identical.push(r);
    else different.push({ sample_id: r.sample_id, target_id: r.target_id, have: [...a].sort().join('/'), want: r.answer });
  }
  // Per marker: round-1 rows of marker X are refused only when X already has round-2 rows (another marker's round 2 does not matter).
  const round1Markers = new Set(toInsert.filter((r) => r.sample_id === ROUNDS[1].sampleId).map((r) => r.marker_id));
  const round2Markers = new Set(have.filter((h) => h.sample_id === ROUNDS[2].sampleId).map((h) => h.marker_id));
  return { identical, different, toInsert, round2BeforeRound1: [...round1Markers].some((m) => round2Markers.has(m)) };
}

export interface Deps { db?: Db; log?: (line: string) => void; env?: Env; dir?: string }

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s1/import-dup-marks.ts', 'Import the duplicate-check marks (rounds 1 and 2) into rt_marks; dry run by default.', OPTIONS)); return; }
  const write = parsed.values.write === true;
  const checkDb = parsed.values['check-db'] === true;
  const allowStale = parsed.values['allow-stale-round1'] === true;
  if (write && checkDb) throw new CliError('--check-db is for the dry run; --write always checks');
  const roundArg = str(parsed.values.round);
  if (roundArg !== undefined && roundArg !== '1' && roundArg !== '2') throw new CliError(`bad --round "${roundArg}" (1 or 2)`);
  const roleArg = str(parsed.values['marker-role']);
  if (roleArg !== undefined && roleArg !== 'owner' && roleArg !== 'second_checker') throw new CliError(`bad --marker-role "${roleArg}" (owner or second_checker)`);
  const markerRole = roleArg as MarkerRole | undefined;
  const rounds: Round[] = roundArg === undefined ? [1, 2] : [Number(roundArg) as Round];
  const dir = str(parsed.values.dir) ?? deps.dir ?? OUT_DIR;

  // Both exports are read when present so that marker codes are numbered the same whatever --round is; a file for a
  // selected round must exist.
  const files = new Map<Round, string>();
  for (const r of [1, 2] as const) {
    const f = path.join(dir, ROUNDS[r].file);
    if (!existsSync(f)) { if (rounds.includes(r)) throw new CliError(`missing ${f}`); continue; }
    files.set(r, readFileSync(f, 'utf8'));
  }
  const plan = planImport(files, { rounds, markerRole });

  log(`dup-marks import (${write ? '--write' : 'dry run'}), rounds ${rounds.join(', ')}${markerRole ? `, marker role ${markerRole}` : ''}`);
  const count = (round: Round, pred: (a: string) => boolean) => plan.rows.filter((r) => r.sample_id === ROUNDS[round].sampleId && pred(r.answer)).length;
  for (const r of rounds) {
    log(`  round ${r} (${ROUNDS[r].collection}): ${count(r, () => true)} rows to insert: ${ALLOWED_ANSWERS.map((a) => `${a} ${count(r, (x) => x === a)}`).join(', ')}; skipped cannot_tell ${plan.skipped.filter((s) => s.round === r).length}`);
  }
  log(`  roles: ${[...new Set(plan.rows.map((r) => r.marker_role))].sort().join(', ') || 'none'}; markers: ${[...new Set(plan.rows.map((r) => r.marker_id))].sort().join(', ') || 'none'}; narrated flagged: ${plan.rows.filter((r) => r.fields.narrated === true).length}`);
  if (plan.superseded) log(`  ${plan.superseded} earlier answer(s) for the same marker and target in one export ignored (latest kept)`);
  if (plan.skipped.length) {
    log(`  NOT imported (answer "${SKIPPED_ANSWER}" is not allowed by rt_marks_dup_target_shape; the migration is unchanged): ${plan.skipped.length}`);
    for (const s of plan.skipped) log(`    round ${s.round} pair ${s.n}: ${s.target}${s.note ? ' (has a note in the export)' : ''}`);
  }
  if (plan.inBothRounds.length) log(`  targets marked in both rounds (round 2 is inserted after round 1 so it is the latest): ${plan.inBothRounds.join(', ')}`);
  if (plan.staleRound1.length) {
    log(`  STALE ROUND 1: ${plan.staleRound1.length} round-2 "${SKIPPED_ANSWER}" pair(s) were answered by the same marker in round 1. The cannot_tell row is not imported, so the ROUND-1 answer would stay the latest row for the pair (rt_latest_marks): ${plan.staleRound1.map((s) => `round 2 pair ${s.n} (${s.target})`).join('; ')}.`);
    log(allowStale ? '  --allow-stale-round1 given: continuing with those round-1 answers as the latest.' : `  ${write ? 'Refusing' : '--write would refuse'} unless --allow-stale-round1 is given.`);
    if (write && !allowStale) throw new CliError('refusing to import: stale round-1 answer(s) would remain the latest for a pair marked cannot_tell in round 2 (nothing was written; pass --allow-stale-round1 to accept)');
  }

  if (!write && !checkDb) { log('\nDry run: the database was not consulted and nothing was written. Use --check-db to look for conflicts, --write to insert.'); return; }

  const db = deps.db ?? createRtServiceClient(deps.env);
  if (!(await rtTablesExist(db))) {
    if (write) throw new CliError('rt_* tables do not exist: apply the migration first');
    log('\nrt_* tables do not exist yet (migration not applied): no conflicts possible. Nothing was written.');
    return;
  }
  const c = await findConflicts(db, plan.rows);
  log(`\n  already present with the identical (round, marker, target, answer): ${c.identical.length} (skipped); to insert: ${c.toInsert.length}`);
  let refuse = false;
  if (c.different.length) {
    const msg = `${c.different.length} row(s) for the same (round, marker, target) already exist in rt_marks with a different answer, e.g. ${c.different.slice(0, 3).map((e) => `${e.sample_id} ${e.target_id} (have ${e.have}, would insert ${e.want})`).join('; ')}`;
    if (write) throw new CliError(`refusing to import: ${msg} (rows are append-only; nothing was written)`);
    log(`CONFLICT: ${msg}. --write would refuse.`);
    refuse = true;
  }
  if (c.round2BeforeRound1) {
    const msg = 'round-2 marks of the same marker already exist, so inserting round 1 now would make round 1 the latest row for pairs marked in both rounds';
    if (write) throw new CliError(`refusing to import: ${msg}`);
    log(`CONFLICT: ${msg}. --write would refuse.`);
    refuse = true;
  }
  if (!write) { log(`${refuse ? '' : 'No conflicts. '}Nothing was written.`); return; }
  if (c.toInsert.length === 0) { log('nothing to insert'); return; }
  await rtInsert(db, 'rt_marks', c.toInsert, { validateRefs: false });
  log(`inserted ${c.toInsert.length} rows into rt_marks (round 1 before round 2); ${c.identical.length} already present, skipped.`);
}

if (isDirectRun('s1/import-dup-marks') || isDirectRun('s1\\import-dup-marks')) runCli(main);
