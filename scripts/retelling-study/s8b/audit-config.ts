/**
 * PROTOCOL section 8b full-run hand check (the "audit"): constants and answer vocabularies shared by the builder, the page, the importer and the
 * scorer. No database, no data. Everything built from it lives in out/audit-8b/ (gitignored).
 *
 * What section 8b asks, after the full run:
 *   (1) EVERY AI-reported CONTRADICTORY of the full S4 run goes to the owner; only the ones the owner confirms are counted in the analysis.
 *   (2) A final random audit of 200 change codes and 100 details, to estimate full-run accuracy; these are the published figures.
 *
 * Item kinds and how each maps to rt_marks (supabase/migrations/20261207_001_retelling_study.sql; audit_change and audit_detail are in its mark_kind list):
 *
 *   kind                     target_table    target_id            shown_ai_answer  answer (rt_marks.answer)
 *   audit_detail             rt_details      rt_details.id        true             correct | incorrect | cannot_tell      (same questions as the pilot's s3_detail)
 *   audit_change             rt_alignments   rt_alignments.id     FALSE (blind)    a change code (stored labelling), NOT_SAME_DETAIL, MISSED_MATCH or cannot_tell
 *   s4_contradiction_review  rt_alignments   rt_alignments.id     true             agree | disagree | cannot_tell
 *
 * The contradiction rulings keep the PILOT's kind and target convention ('s4_contradiction_review', target_id = the rt_alignments id of the FULL S4
 * run): s7/load.ts reads exactly those rows from rt_latest_marks. The two audit kinds are new kinds, so pilot marks (s3_detail, s4_change_blind) and
 * audit marks can never be mistaken for one another, and the schema itself forces audit_change to be blind (rt_marks_blind_means_blind).
 */
import { checkFields, ORIGIN_CHOICES, YES_NO, type FieldCheck, type Kind } from '../s6/pilot-config';
import type { MarkProfile } from '../s6/import-pilot-marks';

export const FORMAT = 'rt-audit-8b-v1';
export const KEY_FORMAT = 'rt-audit-8b-key-v1';
/** Artifact collection the page saves to (doc id = uid + '__' + role + '__' + ref). Not the pilot's 'marks8a', so the two rounds never share documents. */
export const COLLECTION = 'marks8b';

export const KINDS = ['audit_detail', 'audit_change', 's4_contradiction_review'] as const;
export type AuditKind = (typeof KINDS)[number];
/** Marked without seeing any AI answer. */
export const BLIND_KINDS: readonly AuditKind[] = ['audit_change'];
/** Presented only after the marker finished every blind item they were given; their data is in items-after.json, which the page fetches only then. */
export const AFTER_BLIND_KINDS: readonly AuditKind[] = ['s4_contradiction_review'];
export const SHOWN_AI_ANSWER: Record<AuditKind, boolean> = { audit_detail: true, audit_change: false, s4_contradiction_review: true };
export const TARGET_TABLE: Record<AuditKind, 'rt_details' | 'rt_alignments'> = { audit_detail: 'rt_details', audit_change: 'rt_alignments', s4_contradiction_review: 'rt_alignments' };
/** The pilot kind whose answers an audit kind has the shape of (so the importer and the page reuse the pilot's checks). */
export const SHAPE: Record<AuditKind, 's3_detail' | 's4_change_blind' | 's4_contradiction_review'> = {
  audit_detail: 's3_detail', audit_change: 's4_change_blind', s4_contradiction_review: 's4_contradiction_review',
};

/**
 * Seeds, recorded in items.json, key.json and (as sample_id) in every rt_marks row. A changed rule is a new seed string.
 * Each draw is the lowest sha256 rank of seed and row id (lib/hash.ts seedRank), so it does not depend on the order rows arrived in.
 */
export const SEEDS = {
  /** the 100 details */
  s3: 'rt-audit8b-s3-v1',
  /** the 200 change codes: a SIMPLE random sample of the valid coded rows */
  s4: 'rt-audit8b-s4-v1',
  /** which 20% of each kind the second checker marks (ranked under seed + ':' + kind) */
  second: 'rt-audit8b-second-v1',
  /** the order the items of one kind are shown in (ranked under seed + ':' + kind) */
  order: 'rt-audit8b-order-v1',
} as const;
/** sample_id written to rt_marks, per kind. The contradiction review is a census, not a sample. */
export const SAMPLE_ID: Record<AuditKind, string> = {
  audit_detail: SEEDS.s3,
  audit_change: SEEDS.s4,
  s4_contradiction_review: 'rt-audit8b-contra-v1',
};

/** PROTOCOL 8b sample sizes. */
export const SAMPLE_SIZES = { details: 100, changes: 200 } as const;
/** The second checker marks this share of each kind (owner decision 2026-12-07, item 5: 20% of the hand-check samples), rounded up. */
export const SECOND_CHECKER_SHARE = 0.2;

// ---- who is talking, in the audit's detail question ------------------------------------------------------------------------

/**
 * What the owner can pick for "who is talking in the highlighted words": the pilot's four (ORIGIN_CHOICES: the experiencer unprompted, the
 * experiencer answering a specific question, the interviewer or host, someone else) plus "more than one person", which is never the AI's
 * label and so never counts as right.
 */
export const AUDIT_ORIGIN_CHOICES = [...ORIGIN_CHOICES, 'MIXED'] as const;

// ---- answers: validation (shared by the importer, the scorer and the page-parity test) -----------------------------------------

const bad = (error: string): FieldCheck => ({ ok: false, error });
const GOOD: FieldCheck = { ok: true, error: null };
const isIn = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

/**
 * Whether the answer fields of a saved audit mark are complete and well formed for the kind. The page applies the same rule (its copy is tested
 * against this one); the importer applies it again and refuses on a failure. audit_change and the contradiction review are the pilot's checks.
 */
export function auditCheckFields(kind: string, f: Record<string, unknown> | null | undefined): FieldCheck {
  if (!f || typeof f !== 'object') return bad('no fields');
  switch (kind) {
    case 'audit_detail':
      for (const k of ['quote_real', 'speaker_right', 'one_detail']) if (!isIn(YES_NO, f[k])) return bad(`${k} missing`);
      if (f.speaker_right === 'no' && !isIn(AUDIT_ORIGIN_CHOICES, f.correct_origin)) return bad('correct_origin missing');
      if (f.speaker_right !== 'no' && f.correct_origin != null) return bad('correct_origin given without a "no"');
      return GOOD;
    case 'audit_change': return checkFields('s4_change_blind', f);
    case 's4_contradiction_review': return checkFields('s4_contradiction_review', f);
    default: return bad(`unknown kind ${kind}`);
  }
}

/** The importer's view of this round. */
export const AUDIT_PROFILE: MarkProfile = {
  name: 'audit-8b', keyFormat: KEY_FORMAT, collection: COLLECTION, kinds: KINDS, blindKinds: BLIND_KINDS, afterBlindKinds: AFTER_BLIND_KINDS, shownAiAnswer: SHOWN_AI_ANSWER,
  check: auditCheckFields,
  shape: (kind): Kind => {
    const s = (SHAPE as Record<string, Kind | undefined>)[kind];
    if (!s) throw new Error(`unknown audit kind ${kind}`);
    return s;
  },
};
