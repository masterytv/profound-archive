/**
 * Imports the section 8a pilot marks (S6) into rt_marks. Same patterns as s1/import-dup-marks.ts: a dry run by default, role codes instead of
 * names or platform user ids, append-only INSERT, re-imports are safe, refusals on conflicts.
 *
 *   s6/import-pilot-marks.ts <export.jsonl> [--key out/pilot-marking/key.json] [--check-db] [--write] [--marker-role owner|second_checker]
 *
 * Input: the export of the page's collection "marks8a", one JSON object per line (possibly with a notice in front): {id, data, version,
 * updatedAt}. A mark's data: {build_id, ref, kind, target_id, n, marker_role, marker_name, marker_uid, presented_at, updated_at, complete,
 * fields, note}. A marker's unlock record: {kind: '_unlock', build_id, marker_role, marker_uid, unlocked_at}.
 *
 * Mapping to rt_marks (supabase/migrations/20261207_001_retelling_study.sql):
 *   run_id null; marker_id = a ROLE CODE (markerCodes of import-dup-marks: 'owner', 'second_checker_1', ...), marker_role as exported;
 *   mark_kind = the kind; target_table / target_id / sample_id from key.json (never trusted from the page); answer: see pilot-config.ts;
 *   fields = the structured answers plus {build_id, ref, artifact_collection, artifact_id (user id replaced by the role code), artifact_version};
 *   shown_ai_answer from pilot-config.ts (false for s4_change_blind; the importer refuses anything else); note = the owner's note;
 *   presented_at = first shown, created_at = when the answer was last recorded. NAMES AND PLATFORM USER IDS ARE NOT STORED.
 *
 * s4_change_blind: the owner answered in the model's labelling (A / B). The row is stored in the STORED labelling so that it compares directly with
 * rt_alignments.change_code: ONLY_A / ONLY_B become OMITTED / NEW by the pair's recorded coin (key.json swapped), the SIMILAR subtype is turned
 * to "later relative to earlier". The answer as marked is kept in fields.
 *
 * Refuses (nothing written) on: a bad line; a mark whose build_id differs from key.json; a ref that is not in key.json, or whose kind or target
 * differs; a second checker's mark of an item not given to the second checker; fields that do not pass pilot-config.ts checkFields; a
 * rt_marks row for the same (kind, marker, target) with a DIFFERENT answer. BLIND ORDER (the contradiction review and the recall rulings show AI
 * answers, so they must come after the blind section): refuses when a marker has such marks and (a) has no unlock record, (b) did not answer
 * every blind item they were given before unlocking, or (c) changed a blind answer after unlocking. --allow-blind-order-violations imports them
 * anyway and tags those rows fields.blind_order_violation.
 * Incomplete drafts (complete: false) are skipped and counted.
 *
 *   (default)   dry run: parses and checks, prints the rows that would be inserted, does not connect to the database.
 *   --check-db  with the dry run: also reads rt_marks (read-only) and reports conflicts.
 *   --write     inserts (INSERT only). A row already present with the same answer and fields is skipped and counted.
 */
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import type { Env } from '../lib/env';
import { sameJson } from '../lib/hash';
import { createRtServiceClient, rtInsert, rtTablesExist, selectAllKeyset, type Db } from '../lib/supabase';
import { markerCodes, markerKey, parseJsonLine, type MarkerRole } from '../s1/import-dup-marks';
import { PILOT_MARKING_DIR } from './build-pilot-marking';
import { AFTER_BLIND_KINDS, BLIND_KINDS, COLLECTION, KEY_FORMAT, KINDS, SHOWN_AI_ANSWER, blindCodesFor, checkEnrichFields, checkFields, enrichCheckAnswer, isEnrichCheck, summaryAnswer, type BlindCode, type FieldCheck, type Kind, type ShownSides } from './pilot-config';
import { storedCode, storedSubtype, type SimilarSubtype } from '../s4/logic';

const OPTIONS: Record<string, OptDef> = {
  key: { type: 'string', help: `key.json of the build the marks were made on (default ${path.join(PILOT_MARKING_DIR, 'key.json')})` },
  write: { type: 'boolean', help: 'insert the rows into rt_marks (append-only); default is a dry run' },
  'check-db': { type: 'boolean', help: 'dry run only: also read rt_marks (read-only) and report conflicts' },
  'marker-role': { type: 'string', help: "import only this role's marks: owner or second_checker (codes are numbered over all marks first)" },
  'allow-blind-order-violations': { type: 'boolean', help: 'import review / recall marks of a marker who did not finish the blind section first (rows are tagged)' },
};

/**
 * What differs between the marking rounds that use this importer: the pilot (section 8a, the default) and the full-run audit (section 8b, s8b/audit-config.ts).
 * Kinds are plain strings here; `shape` says which pilot kind an answer has the shape of (the audit's 'audit_change' is an 's4_change_blind' answer).
 */
export interface MarkProfile {
  name: string;
  keyFormat: string;
  collection: string;
  kinds: readonly string[];
  blindKinds: readonly string[];
  afterBlindKinds: readonly string[];
  shownAiAnswer: Readonly<Record<string, boolean>>;
  /** The answer fields complete and well formed for the kind. */
  check: (kind: string, fields: Record<string, unknown> | null | undefined) => FieldCheck;
  shape: (kind: string) => Kind;
}

export const PILOT_PROFILE: MarkProfile = {
  name: 'pilot', keyFormat: KEY_FORMAT, collection: COLLECTION, kinds: KINDS, blindKinds: BLIND_KINDS, afterBlindKinds: AFTER_BLIND_KINDS, shownAiAnswer: SHOWN_AI_ANSWER,
  check: (kind, f) => checkFields(kind as Kind, f), shape: (kind) => kind as Kind,
};

export interface KeyItem {
  kind: string; target_table: string | null; target_id: string; sample_id: string; shown_ai_answer: boolean; second_checker: boolean; n: number;
  swapped?: boolean; ai?: Record<string, unknown>;
  /** s4_change_blind: one side has no detail (present:false), so the present side settles which telling is A or B. */
  one_sided?: boolean;
  /** s4_change_blind: which sides of the card hold a detail, in the model's A / B (the card offers only the answers that fit). */
  shown_sides?: ShownSides;
  /** align-v4 enrich check (an s3_detail item that is not a Gate 1 / 2 item): 'enrich_line' or 'enrich_link' */
  check?: string;
  /** align-v4 s4_change_blind: a side is a supplementary detail (the other telling's verified passage) */
  supplementary?: boolean;
  /** align-v4 s4_change_blind with an arm E run: arm E's answer for exactly this detail pair, or why the mark cannot score arm E */
  arm_e?: { code: string; subtype: string | null } | null;
  arm_e_unscorable?: string;
}
/** carry_from: marks of these kinds made on these earlier builds count on this one (the builder checked the items are byte-identical). */
export interface Key { format: string; build_id: string; items: Record<string, KeyItem>; carry_from?: Array<{ build_id: string; kinds: string[] }> }

export interface Mark {
  ref: string; kind: string; target_id: string; build_id: string; marker_role: MarkerRole; marker_uid: string; marker_name?: string;
  presented_at: string; updated_at: string; complete: boolean; fields: Record<string, unknown>; note: string | null; artifact_id: string; artifact_version: number | null;
}
export interface Unlock { build_id: string; marker_role: MarkerRole; marker_uid: string; unlocked_at: string }

export interface MarkRow {
  run_id: null; marker_id: string; marker_role: MarkerRole; mark_kind: string; target_table: string | null; target_id: string; sample_id: string;
  answer: string; fields: Record<string, unknown>; shown_ai_answer: boolean; note: string | null; presented_at: string; created_at: string;
}

const isIso = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const iso = (v: string) => new Date(v).toISOString();

export function parseKey(text: string, profile: MarkProfile = PILOT_PROFILE): Key {
  let k: Key;
  try { k = JSON.parse(text) as Key; } catch { throw new CliError('key.json is not valid JSON'); }
  if (k.format !== profile.keyFormat || typeof k.build_id !== 'string' || !k.items || typeof k.items !== 'object') throw new CliError(`key.json is not a ${profile.keyFormat} file`);
  if (k.carry_from !== undefined && (!Array.isArray(k.carry_from) || k.carry_from.some((c) => !c || typeof c.build_id !== 'string' || c.build_id === k.build_id || !Array.isArray(c.kinds) || c.kinds.some((x) => typeof x !== 'string' || x === '_unlock' || profile.afterBlindKinds.includes(x))))) throw new CliError('key.json has an invalid carry_from');
  return k;
}

/** Parses the export. Throws one CliError listing every bad line. Later answers of one marker for one ref replace earlier ones. */
export function parseExport(text: string, key: Key, profile: MarkProfile = PILOT_PROFILE): { marks: Mark[]; unlocks: Unlock[]; superseded: number; problems: string[]; earlierBuild: number } {
  const carry = key.carry_from ?? [];
  let earlierBuild = 0;
  const problems: string[] = [];
  const all: Mark[] = [];
  const unlocks: Unlock[] = [];
  text.split(/\r?\n/).forEach((line, idx) => {
    const where = `line ${idx + 1}`;
    let obj: unknown;
    try { obj = parseJsonLine(line); } catch (e) { problems.push(`${where}: ${(e as Error).message}`); return; }
    if (obj === null) return;
    const o = obj as { id?: unknown; version?: unknown; data?: Record<string, unknown> };
    const d = o.data;
    if (!d || typeof d !== 'object') { problems.push(`${where}: no data object`); return; }
    const badFor: string[] = [];
    if (d.build_id !== key.build_id) {
      const entry = carry.find((c) => c.build_id === d.build_id);
      // a mark of an earlier build this key names: it counts when its kind carries over, otherwise it is left out and counted (never an error)
      if (entry && !(d.kind !== '_unlock' && typeof d.kind === 'string' && entry.kinds.includes(d.kind))) { earlierBuild++; return; }
    }
    if (d.build_id !== key.build_id && !carry.some((c) => c.build_id === d.build_id)) badFor.push(`build_id (the mark was made on another build than key.json ${key.build_id})`);
    if (d.marker_role !== 'owner' && d.marker_role !== 'second_checker') badFor.push('marker_role');
    if (typeof d.marker_uid !== 'string' || d.marker_uid.trim() === '') badFor.push('marker_uid');
    if (typeof o.id !== 'string') badFor.push('id');
    if (d.kind === '_unlock') {
      if (!isIso(d.unlocked_at)) badFor.push('unlocked_at');
      if (badFor.length) { problems.push(`${where}: invalid unlock record: ${badFor.join(', ')}`); return; }
      unlocks.push({ build_id: String(d.build_id), marker_role: d.marker_role as MarkerRole, marker_uid: String(d.marker_uid), unlocked_at: iso(d.unlocked_at as string) });
      return;
    }
    if (typeof d.kind !== 'string' || !profile.kinds.includes(d.kind)) badFor.push('kind');
    const item = typeof d.ref === 'string' ? key.items[d.ref] : undefined;
    if (!item) badFor.push(`ref (${String(d.ref)} is not in key.json)`);
    else {
      if (item.kind !== d.kind) badFor.push('kind (differs from key.json for this ref)');
      if (String(d.target_id) !== item.target_id) badFor.push('target_id (differs from key.json for this ref)');
    }
    if (!isIso(d.presented_at)) badFor.push('presented_at');
    if (!isIso(d.updated_at)) badFor.push('updated_at');
    if (d.note != null && typeof d.note !== 'string') badFor.push('note');
    if (typeof d.complete !== 'boolean') badFor.push('complete');
    if (!d.fields || typeof d.fields !== 'object' || Array.isArray(d.fields)) badFor.push('fields');
    if (badFor.length) { problems.push(`${where}: invalid ${badFor.join(', ')}`); return; }
    if (d.marker_role === 'second_checker' && !item!.second_checker) { problems.push(`${where}: a second checker marked ${String(d.ref)}, which was not given to the second checker`); return; }
    all.push({
      ref: d.ref as string, kind: d.kind as string, target_id: String(d.target_id), build_id: String(d.build_id), marker_role: d.marker_role as MarkerRole, marker_uid: d.marker_uid as string, marker_name: typeof d.marker_name === 'string' ? d.marker_name : undefined,
      presented_at: iso(d.presented_at as string), updated_at: iso(d.updated_at as string), complete: d.complete as boolean, fields: d.fields as Record<string, unknown>,
      note: typeof d.note === 'string' && d.note.trim() !== '' ? d.note : null, artifact_id: o.id as string, artifact_version: typeof o.version === 'number' ? o.version : null,
    });
  });
  const latest = new Map<string, Mark>();
  for (const m of all) {
    const k = `${markerKey(m.marker_role, m.marker_uid)}\u0000${m.ref}`;
    const prev = latest.get(k);
    if (!prev || m.updated_at >= prev.updated_at) latest.set(k, m);
  }
  const marks = [...latest.values()].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : a.marker_uid < b.marker_uid ? -1 : 1));
  return { marks, unlocks, superseded: all.length - marks.length, problems, earlierBuild };
}

/** The A / B code the owner gave, in the stored labelling (OMITTED / NEW; later relative to earlier). */
export function toStoredAnswer(code: BlindCode, swapped: boolean): string {
  if (code === 'ONLY_A' || code === 'ONLY_B') return storedCode(code, swapped);
  if (code === 'CANNOT_TELL') return 'cannot_tell';
  return code;
}

/** The answer of a complete, checked mark, and the fields to store (without the artifact bookkeeping). */
export function answerAndFields(m: Pick<Mark, 'kind' | 'fields'>, item: KeyItem, profile: MarkProfile = PILOT_PROFILE): { answer: string; fields: Record<string, unknown> } {
  const f = m.fields;
  switch (profile.shape(m.kind)) {
    case 's2_span': {
      const ai = item.ai as { speaker?: string; segment_type?: string } | undefined;
      if (f.correct_speaker != null && f.correct_speaker === ai?.speaker) throw new CliError(`${item.target_id}: correct_speaker equals the AI's speaker although the answer was "no"`);
      if (f.correct_type != null && f.correct_type === ai?.segment_type) throw new CliError(`${item.target_id}: correct_type equals the AI's type although the answer was "no"`);
      return { answer: summaryAnswer('s2_span', f), fields: { speaker_right: f.speaker_right, type_right: f.type_right, ...(f.correct_speaker != null ? { correct_speaker: f.correct_speaker } : {}), ...(f.correct_type != null ? { correct_type: f.correct_type } : {}) } };
    }
    case 's3_detail': {
      if (isEnrichCheck(item.check)) return { answer: enrichCheckAnswer(f), fields: { check: item.check, verdict: f.verdict } };
      const ai = item.ai as { origin?: string | null } | undefined;
      if (f.correct_origin != null && f.correct_origin === ai?.origin) throw new CliError(`${item.target_id}: correct_origin equals the AI's label although the answer was "no"`);
      return { answer: summaryAnswer('s3_detail', f), fields: { quote_real: f.quote_real, speaker_right: f.speaker_right, one_detail: f.one_detail, ...(f.correct_origin != null ? { correct_origin: f.correct_origin } : {}) } };
    }
    case 's4_change_blind': {
      const swapped = item.swapped === true;
      const sub = f.subtype == null ? null : (f.subtype as SimilarSubtype);
      return {
        answer: toStoredAnswer(f.code as BlindCode, swapped),
        fields: { code_as_marked: f.code, subtype_as_marked: sub, subtype: storedSubtype(sub, swapped), model_telling_a: swapped ? 'later' : 'earlier' },
      };
    }
    case 's4_contradiction_review': {
      const swapped = item.swapped === true;
      const sub = f.subtype == null ? null : (f.subtype as SimilarSubtype);
      return {
        answer: String(f.verdict),
        fields: f.verdict === 'disagree'
          ? { owner_code: toStoredAnswer(f.code as BlindCode, swapped), code_as_marked: f.code, subtype_as_marked: sub, subtype: storedSubtype(sub, swapped), model_telling_a: swapped ? 'later' : 'earlier' }
          : {},
      };
    }
    case 'recall_ruling':
      return { answer: String(f.ruling), fields: { type: (item.ai as { type?: string } | undefined)?.type ?? null } };
  }
}

export type Violation = 'no_unlock_record' | 'blind_incomplete_at_unlock' | 'blind_changed_after_unlock';

export interface Plan {
  rows: MarkRow[];
  incomplete: Mark[];
  superseded: number;
  /** records made on an earlier build named in key.carry_from whose kind does not carry over (left out) */
  earlierBuild: number;
  codes: Map<string, string>;
  /** per marker code: why its review / recall marks break the blind order */
  violations: Array<{ marker: string; violation: Violation; refs: string[] }>;
}

/**
 * Checks and maps the marks. Pure. `allowViolations` imports the marks of a marker that broke the blind order and tags their rows
 * (fields.blind_order_violation); otherwise those marks make planImport throw.
 */
export function planImport(text: string, key: Key, opts: { markerRole?: MarkerRole; allowViolations?: boolean; profile?: MarkProfile } = {}): Plan {
  const profile = opts.profile ?? PILOT_PROFILE;
  const { marks, unlocks, superseded, problems, earlierBuild } = parseExport(text, key, profile);
  if (problems.length) throw new CliError(`cannot import:\n  ${problems.join('\n  ')}`);
  const codes = markerCodes(marks);
  const codeOf = (m: { marker_role: MarkerRole; marker_uid: string }) => codes.get(markerKey(m.marker_role, m.marker_uid))!;
  const incomplete = marks.filter((m) => !m.complete);
  const complete = marks.filter((m) => m.complete);
  const rows: MarkRow[] = [];
  const bad: string[] = [];
  for (const m of complete) {
    const enrich = profile.shape(m.kind) === 's3_detail' && isEnrichCheck(key.items[m.ref]?.check);
    const check = enrich ? checkEnrichFields(m.fields) : profile.check(m.kind, m.fields);
    if (!check.ok) { bad.push(`${m.ref}: ${check.error}`); continue; }
    const shown = key.items[m.ref]?.shown_sides;
    if (profile.shape(m.kind) === 's4_change_blind' && shown !== undefined && !blindCodesFor(shown).includes(m.fields.code as BlindCode)) bad.push(`${m.ref}: the answer ${String(m.fields.code)} is not offered on a card that shows ${shown === 'ab' ? 'both tellings' : shown === '' ? 'neither telling' : `Telling ${shown.toUpperCase()} only`}`);
  }
  if (bad.length) throw new CliError(`cannot import: marks marked complete whose answers do not pass the check:\n  ${bad.join('\n  ')}`);

  // blind order, per marker
  const violations: Plan['violations'] = [];
  const byMarker = new Map<string, Mark[]>();
  for (const m of complete) (byMarker.get(markerKey(m.marker_role, m.marker_uid)) ?? byMarker.set(markerKey(m.marker_role, m.marker_uid), []).get(markerKey(m.marker_role, m.marker_uid))!).push(m);
  const violationRefs = new Map<string, Violation>();
  for (const [mk, ms] of byMarker) {
    const after = ms.filter((m) => profile.afterBlindKinds.includes(m.kind));
    if (after.length === 0) continue;
    const role = ms[0].marker_role;
    const code = codeOf(ms[0]);
    const unlock = unlocks.filter((u) => markerKey(u.marker_role, u.marker_uid) === mk).sort((a, b) => (a.unlocked_at < b.unlocked_at ? -1 : 1))[0];
    const blindItems = Object.entries(key.items).filter(([, it]) => profile.blindKinds.includes(it.kind) && (role === 'owner' || it.second_checker)).map(([ref]) => ref);
    const blindMarks = new Map(ms.filter((m) => profile.blindKinds.includes(m.kind)).map((m) => [m.ref, m]));
    let v: Violation | null = null;
    let refs: string[] = [];
    if (!unlock) { v = 'no_unlock_record'; refs = after.map((m) => m.ref); }
    else {
      const missing = blindItems.filter((r) => !blindMarks.has(r));
      const late = [...blindMarks.values()].filter((b) => b.updated_at > unlock.unlocked_at).map((b) => b.ref);
      if (missing.length) { v = 'blind_incomplete_at_unlock'; refs = missing; } else if (late.length) { v = 'blind_changed_after_unlock'; refs = late; }
    }
    if (v) {
      violations.push({ marker: code, violation: v, refs });
      for (const m of after) violationRefs.set(`${mk}\u0000${m.ref}`, v);
      if (v === 'blind_changed_after_unlock') for (const r of refs) violationRefs.set(`${mk}\u0000${r}`, v);
    }
  }
  if (violations.length && !opts.allowViolations) {
    throw new CliError(`refusing to import: the blind order was broken (the review / recall marks show AI answers and must come after the blind section): ${violations.map((x) => `${x.marker}: ${x.violation} (${x.refs.length} item(s))`).join('; ')}. Nothing was written. --allow-blind-order-violations imports them tagged.`);
  }

  for (const m of complete) {
    if (opts.markerRole !== undefined && m.marker_role !== opts.markerRole) continue;
    const item = key.items[m.ref];
    const code = codeOf(m);
    const { answer, fields } = answerAndFields(m, item, profile);
    if (item.shown_ai_answer !== profile.shownAiAnswer[m.kind]) throw new CliError(`key.json says shown_ai_answer ${String(item.shown_ai_answer)} for ${m.ref}, but ${m.kind} must be ${String(profile.shownAiAnswer[m.kind])}`);
    const tag = violationRefs.get(`${markerKey(m.marker_role, m.marker_uid)}\u0000${m.ref}`);
    rows.push({
      run_id: null, marker_id: code, marker_role: m.marker_role, mark_kind: m.kind, target_table: item.target_table, target_id: item.target_id, sample_id: item.sample_id,
      answer, shown_ai_answer: profile.shownAiAnswer[m.kind], note: m.note, presented_at: m.presented_at, created_at: m.updated_at,
      fields: {
        ...fields, build_id: m.build_id, ref: m.ref, artifact_collection: profile.collection, artifact_id: m.artifact_id.split(m.marker_uid).join(code), artifact_version: m.artifact_version,
        ...(tag ? { blind_order_violation: tag } : {}),
      },
    });
  }
  assertClean(rows, marks);
  return { rows, incomplete: incomplete.filter((m) => opts.markerRole === undefined || m.marker_role === opts.markerRole), superseded, earlierBuild, codes, violations };
}

/** No row may hold a marker's platform user id or the name typed on the page. Throws without naming either. */
export function assertClean(rows: readonly MarkRow[], marks: ReadonlyArray<Pick<Mark, 'marker_uid' | 'marker_name'>>): void {
  const json = JSON.stringify(rows);
  for (const s of new Set(marks.flatMap((m) => [m.marker_uid, m.marker_name ?? '']).filter((x) => x.trim().length >= 3))) {
    if (json.includes(s)) throw new CliError('refusing to import: a marker platform user id or name appears in a row to be stored; nothing was written');
  }
}

export interface Conflicts {
  identical: MarkRow[];
  different: Array<{ kind: string; target_id: string; marker_id: string; have: string; want: string }>;
  toInsert: MarkRow[];
}

const BOOKKEEPING = ['artifact_id', 'artifact_version'] as const;
const comparable = (f: Record<string, unknown>) => Object.fromEntries(Object.entries(f).filter(([k]) => !(BOOKKEEPING as readonly string[]).includes(k)));

/** Read-only: compares the rows with what rt_marks already holds for these kinds. */
export async function findConflicts(db: Db, rows: readonly MarkRow[], profile: MarkProfile = PILOT_PROFILE): Promise<Conflicts> {
  const have = await selectAllKeyset<{ id: number; marker_id: string; mark_kind: string; target_id: string; answer: string; fields: Record<string, unknown> }>(
    db, 'rt_marks', 'id, marker_id, mark_kind, target_id, answer, fields', 'id', (q) => q.in('mark_kind', [...profile.kinds]),
  );
  const key = (k: string, m: string, t: string) => `${k}\u0000${m}\u0000${t}`;
  const by = new Map<string, typeof have>();
  for (const h of have) (by.get(key(h.mark_kind, h.marker_id, h.target_id)) ?? by.set(key(h.mark_kind, h.marker_id, h.target_id), []).get(key(h.mark_kind, h.marker_id, h.target_id))!).push(h);
  const identical: MarkRow[] = [], toInsert: MarkRow[] = [];
  const different: Conflicts['different'] = [];
  for (const r of rows) {
    const existing = by.get(key(r.mark_kind, r.marker_id, r.target_id));
    if (!existing) { toInsert.push(r); continue; }
    // the newest stored row is the one that counts (rt_latest_marks)
    const last = existing[existing.length - 1];
    if (last.answer === r.answer && sameJson(comparable(last.fields ?? {}), comparable(r.fields))) identical.push(r);
    else different.push({ kind: r.mark_kind, target_id: r.target_id, marker_id: r.marker_id, have: last.answer, want: r.answer });
  }
  return { identical, different, toInsert };
}

export interface Deps { db?: Db; log?: (line: string) => void; env?: Env }

/** What a round's command line says about itself (the pilot's is below; the audit's is in s8b/import-audit-marks.ts). */
export interface ImportCli { profile: MarkProfile; script: string; summary: string; keyFile: string; buildHint: string; label: string }

export async function runImport(argv: string[], deps: Deps, cli: ImportCli): Promise<void> {
  const profile = cli.profile;
  const log = deps.log ?? ((l: string) => console.log(l));
  const file = argv[0] !== undefined && !argv[0].startsWith('--') ? argv[0] : undefined;
  const parsed = parseCli(file ? argv.slice(1) : argv, OPTIONS);
  if (parsed.help) { log(helpText(`${cli.script} <export.jsonl>`, cli.summary, OPTIONS)); return; }
  if (!file) throw new CliError('give the path of the exported marks (JSONL) as the first argument');
  const write = parsed.values.write === true, checkDb = parsed.values['check-db'] === true;
  if (write && checkDb) throw new CliError('--check-db is for the dry run; --write always checks');
  const roleArg = str(parsed.values['marker-role']);
  if (roleArg !== undefined && roleArg !== 'owner' && roleArg !== 'second_checker') throw new CliError(`bad --marker-role "${roleArg}" (owner or second_checker)`);
  const keyFile = str(parsed.values.key) ?? cli.keyFile;
  if (!existsSync(file)) throw new CliError(`missing ${file}`);
  if (!existsSync(keyFile)) throw new CliError(`missing ${keyFile}: run ${cli.buildHint} first`);
  const key = parseKey(readFileSync(keyFile, 'utf8'), profile);
  const plan = planImport(readFileSync(file, 'utf8'), key, { markerRole: roleArg as MarkerRole | undefined, allowViolations: parsed.values['allow-blind-order-violations'] === true, profile });

  log(`${cli.label} marks import (${write ? '--write' : 'dry run'}), build ${key.build_id}${roleArg ? `, marker role ${roleArg}` : ''}`);
  for (const kind of profile.kinds) {
    const rs = plan.rows.filter((r) => r.mark_kind === kind);
    const answers = new Map<string, number>();
    for (const r of rs) answers.set(r.answer, (answers.get(r.answer) ?? 0) + 1);
    log(`  ${kind}: ${rs.length} rows${rs.length ? ` (${[...answers].sort(([a], [b]) => (a < b ? -1 : 1)).map(([a, n]) => `${a} ${n}`).join(', ')})` : ''}`);
  }
  log(`  markers: ${[...new Set(plan.rows.map((r) => r.marker_id))].sort().join(', ') || 'none'}; incomplete drafts skipped: ${plan.incomplete.length}${plan.superseded ? `; ${plan.superseded} earlier answer(s) replaced by a later one in the export` : ''}${plan.earlierBuild ? `; ${plan.earlierBuild} record(s) of an earlier build left out (kind does not carry over)` : ''}`);
  for (const v of plan.violations) log(`  BLIND ORDER: ${v.marker}: ${v.violation} (${v.refs.length} item(s)); rows tagged because --allow-blind-order-violations was given`);

  if (!write && !checkDb) { log('\nDry run: the database was not consulted and nothing was written. Use --check-db to look for conflicts, --write to insert.'); return; }
  const db = deps.db ?? createRtServiceClient(deps.env);
  if (!(await rtTablesExist(db))) {
    if (write) throw new CliError('rt_* tables do not exist: apply the migration first');
    log('\nrt_* tables do not exist yet: no conflicts possible. Nothing was written.');
    return;
  }
  const c = await findConflicts(db, plan.rows, profile);
  log(`\n  already present with the same answer: ${c.identical.length} (skipped); to insert: ${c.toInsert.length}`);
  if (c.different.length) {
    const msg = `${c.different.length} row(s) already in rt_marks for the same (kind, marker, target) with a different answer, e.g. ${c.different.slice(0, 3).map((e) => `${e.kind} ${e.target_id} (have ${e.have}, would insert ${e.want})`).join('; ')}`;
    if (write) throw new CliError(`refusing to import: ${msg} (rows are append-only; nothing was written)`);
    log(`CONFLICT: ${msg}. --write would refuse.`);
    return;
  }
  if (!write) { log('No conflicts. Nothing was written.'); return; }
  if (c.toInsert.length === 0) { log('nothing to insert'); return; }
  await rtInsert(db, 'rt_marks', c.toInsert as unknown as Record<string, unknown>[], { validateRefs: false });
  log(`inserted ${c.toInsert.length} rows into rt_marks; ${c.identical.length} already present, skipped.`);
}

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  return runImport(argv, deps, { profile: PILOT_PROFILE, script: 's6/import-pilot-marks.ts', summary: 'Import the section 8a pilot marks into rt_marks; dry run by default.', keyFile: path.join(PILOT_MARKING_DIR, 'key.json'), buildHint: 's6/build-pilot-marking.ts', label: 'pilot' });
}

if (isDirectRun('s6/import-pilot-marks') || isDirectRun('s6\\import-pilot-marks')) runCli(main);
