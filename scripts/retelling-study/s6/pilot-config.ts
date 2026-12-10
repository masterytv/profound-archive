/**
 * PROTOCOL section 8a pilot marking (S6): the constants and answer vocabularies that the builder, the page, the importer
 * and the scorer all share. No database, no data. Everything here is code; anything built from it lives in out/pilot-marking/.
 *
 * Item kinds and how each maps to rt_marks (supabase/migrations/20261207_001_retelling_study.sql):
 *
 *   kind                     target_table    target_id            shown_ai_answer  answer (rt_marks.answer)
 *   s2_span                  rt_segments     rt_segments.id       true             correct | incorrect | cannot_tell
 *   s3_detail                rt_details      rt_details.id        true             correct | incorrect | cannot_tell
 *   s4_change_blind          rt_alignments   rt_alignments.id     FALSE (blind)    a change code (stored labelling), NOT_SAME_DETAIL or cannot_tell
 *   s4_contradiction_review  rt_alignments   rt_alignments.id     true             agree | disagree | cannot_tell
 *   recall_ruling            rt_alignments   rt_alignments.id     true             primary_right | recall_right | both_wrong | cannot_tell
 *                            (a same-event verdict difference has no single row: target_table null, target_id 'same_event:<pair_id>')
 *
 * The structured answers (which question was answered how) go in rt_marks.fields.
 */
import type { SegmentType, Speaker } from '../s2/logic';
import { SEGMENT_SPEAKERS, SEGMENT_TYPES } from '../s2/logic';
import { SIMILAR_SUBTYPES, type SimilarSubtype } from '../s4/logic';

export const FORMAT = 'rt-pilot-marking-v2';
export const KEY_FORMAT = 'rt-pilot-marking-key-v2';
/** Artifact collection the page saves to (one collection for every kind; doc id = uid + '__' + role + '__' + ref). */
export const COLLECTION = 'marks8a';

export const KINDS = ['s2_span', 's3_detail', 's4_change_blind', 's4_contradiction_review', 'recall_ruling'] as const;
export type Kind = (typeof KINDS)[number];
/** Marked without seeing any AI answer (rt_marks_blind_means_blind). */
export const BLIND_KINDS: readonly Kind[] = ['s4_change_blind'];
/** Presented only after the marker finished every blind item they were given; their data is in items-after.json, which the page fetches only then. */
export const AFTER_BLIND_KINDS: readonly Kind[] = ['s4_contradiction_review', 'recall_ruling'];
export const SHOWN_AI_ANSWER: Record<Kind, boolean> = {
  s2_span: true, s3_detail: true, s4_change_blind: false, s4_contradiction_review: true, recall_ruling: true,
};
export const TARGET_TABLE: Record<Kind, 'rt_segments' | 'rt_details' | 'rt_alignments'> = {
  s2_span: 'rt_segments', s3_detail: 'rt_details', s4_change_blind: 'rt_alignments', s4_contradiction_review: 'rt_alignments', recall_ruling: 'rt_alignments',
};

/** Seeds, recorded in items.json, key.json and (as sample_id) in every rt_marks row. A changed rule is a new seed string. */
export const SEEDS = {
  s2: 'rt-mark8a-s2-v1',
  s3: 'rt-mark8a-s3-v1',
  s4: 'rt-mark8a-s4-v1',
  /** which 20% of each kind the second checker marks */
  second: 'rt-mark8a-second-v1',
  /** the order the items of one kind are shown in */
  order: 'rt-mark8a-order-v1',
} as const;
/** sample_id written to rt_marks, per kind. The contradiction review and the recall rulings are censuses, not samples. */
export const SAMPLE_ID: Record<Kind, string> = {
  s2_span: SEEDS.s2,
  s3_detail: SEEDS.s3,
  s4_change_blind: SEEDS.s4,
  s4_contradiction_review: 'rt-mark8a-s4-contra-v1',
  recall_ruling: 'rt-mark8a-recall-v1',
};

/**
 * align-v4 (research/retelling-study/S4-LOOKUP-DESIGN.md section 3): the blind S4 sample of an align-v4 composed run is drawn with the same
 * allocation rule under a new seed (heads only: a repeat shares its head's answer), and is recorded under that seed as its sample_id.
 */
export const S4_V4_SEED = `${SEEDS.s4}-align-v4`;

/**
 * The two enrich checks of align-v4 (design section 3), marked before Gate 3 is scored. Stored as mark_kind s3_detail with their own sample_id
 * (the check's seed) and target_table null; target_id 'v4el:<enrich run>:<detail id>' (a head's line) or 'v4sl:<enrich run>:<detail id>:<the
 * detail its same_as names>' (a repeat link). Score-pilot leaves them out of Gates 1 and 2. Answer field: verdict yes | no | cannot_tell;
 * rt_marks.answer correct | incorrect | cannot_tell.
 */
export const ENRICH_CHECKS = ['enrich_line', 'enrich_link'] as const;
export type EnrichCheck = (typeof ENRICH_CHECKS)[number];
export const ENRICH_CHECK_QUESTIONS: Readonly<Record<EnrichCheck, string>> = {
  enrich_line: 'Does this line say only what the speaker said, with nothing added or changed?',
  enrich_link: 'Do the two details state the same piece of information?',
};
export const isEnrichCheck = (v: unknown): v is EnrichCheck => typeof v === 'string' && (ENRICH_CHECKS as readonly string[]).includes(v);

/** PROTOCOL 8a sample sizes. */
export const SAMPLE_SIZES = { s2: 60, s3: 100, s4: 150 } as const;
/** S4 allocation: every code gets min(count, k) first, the rest is shared in proportion to what is left of each code. */
export const S4_MIN_PER_CODE = 10;
/** The second checker marks this share of each kind (PROTOCOL 8a: 20%), rounded up. */
export const SECOND_CHECKER_SHARE = 0.2;

export const DEFAULT_RUNS = {
  s2: 'rt-s2-pilot-20261207',
  s3: 'rt-s3-pilot-20261207-r',
  s4: 'rt-s4-pilot-20261207-r',
  recall: 'rt-s4-recall-20261207-r',
} as const;

/** Pass thresholds of PROTOCOL 8a (written down before any result was seen). */
export const THRESHOLDS = {
  s3QuoteValidity: 0.97,
  speakerAttribution: 0.90,
  s4Agreement: 0.85,
  s4AgreementWilsonLower: 0.80,
} as const;

// ---- the S4 codebook as the owner sees it ------------------------------------------------------------------------------

/**
 * What the owner can pick for a blind S4 item: the model's labelling (A / B, not earlier / later), the codes of prompts/align-v1.md, plus two
 * answers that are not in that codebook: NOT_SAME_DETAIL (the AI matched two different things) and MISSED_MATCH (the AI found no match in the
 * other telling but there is one; it never equals an AI code, so it counts as a disagreement).
 */
export const BLIND_CODES = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'ONLY_A', 'ONLY_B', 'OTHER', 'NOT_COVERED', 'NOT_SAME_DETAIL', 'MISSED_MATCH', 'CANNOT_TELL'] as const;
export type BlindCode = (typeof BLIND_CODES)[number];
/** Codes a stored rt_alignments row can have, plus the answers that are not a code. */
export const STORED_ANSWERS = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED', 'NOT_SAME_DETAIL', 'MISSED_MATCH', 'cannot_tell'] as const;

/** Which sides of a card hold a detail, in the model's A / B: 'ab' both, 'a' only A, 'b' only B, '' neither. */
export type ShownSides = 'ab' | 'a' | 'b' | '';
/** The codes a card offers, by what it shows. A two-sided card offers the comparison codes; a one-sided card offers "what happened to the detail in the other telling". */
export function blindCodesFor(shown: ShownSides): readonly BlindCode[] {
  if (shown === 'ab') return ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'NOT_SAME_DETAIL', 'OTHER', 'CANNOT_TELL'];
  if (shown === 'a') return ['ONLY_A', 'NOT_COVERED', 'MISSED_MATCH', 'OTHER', 'CANNOT_TELL'];
  if (shown === 'b') return ['ONLY_B', 'NOT_COVERED', 'MISSED_MATCH', 'OTHER', 'CANNOT_TELL'];
  return ['NOT_COVERED', 'MISSED_MATCH', 'OTHER', 'CANNOT_TELL'];
}

export interface CodebookEntry {
  code: BlindCode;
  /** The button text. "{other}" stands for the letter of the telling that has no detail on a one-sided card. */
  label: string;
  /** One plain sentence under the button. */
  definition: string;
  /** two-sided cards, one-sided cards, or both */
  cards: 'two' | 'one' | 'both';
  subtypes?: ReadonlyArray<{ code: SimilarSubtype; label: string; definition: string }>;
}

/** Plain wording of the codes of PROTOCOL 6d / prompts/align-v1.md, with A / B in place of earlier / later. No code name is shown to the owner. */
export const CODEBOOK: readonly CodebookEntry[] = [
  { code: 'CONSISTENT', label: 'Same, maybe in different words', definition: 'Both tellings say the same thing about this. Different wording is fine.', cards: 'two' },
  {
    code: 'SIMILAR', label: 'Same detail, but changed in degree or exactness', definition: 'Clearly the same detail, but one telling says it more strongly, more weakly, or more precisely ("furious" against "annoyed").', cards: 'two',
    subtypes: [
      { code: 'MORE_SPECIFIC', label: 'B is more specific', definition: 'Telling B gives the more precise or fuller version of the same detail.' },
      { code: 'LESS_SPECIFIC', label: 'B is less specific', definition: 'Telling B gives the vaguer or thinner version of the same detail.' },
      { code: 'OTHER_SHIFT', label: 'B changes it another way', definition: 'Telling B changes the strength or character of the detail, in a way that is not about how precise it is.' },
    ],
  },
  { code: 'CONTRADICTORY', label: 'They cannot both be true', definition: 'The two versions cannot both be true of the same moment. Different wording, level of detail or emphasis is not a contradiction.', cards: 'two' },
  { code: 'NOT_SAME_DETAIL', label: 'Not the same detail: the AI matched two different things', definition: 'The two details are about different things, so they should not have been put side by side.', cards: 'two' },
  { code: 'ONLY_A', label: 'Telling {other} covers this part of the story but never mentions this detail', definition: 'Telling {other} does talk about this stretch of the story, and the detail is simply not there.', cards: 'one' },
  { code: 'ONLY_B', label: 'Telling {other} covers this part of the story but never mentions this detail', definition: 'Telling {other} does talk about this stretch of the story, and the detail is simply not there.', cards: 'one' },
  { code: 'NOT_COVERED', label: 'Telling {other} does not cover this part of the story at all', definition: 'Telling {other} skips this whole stretch of the story, so it could not have mentioned the detail.', cards: 'one' },
  { code: 'MISSED_MATCH', label: 'Telling {other} does mention it: the AI missed the match', definition: 'The detail is in Telling {other} after all (search its transcript); the AI failed to match it.', cards: 'one' },
  { code: 'OTHER', label: 'A repetition, self-correction or aside, not a real detail', definition: 'The person repeats themselves, corrects themselves, or goes off on a side remark.', cards: 'both' },
  { code: 'CANNOT_TELL', label: "Can't tell", definition: 'You cannot decide from what is shown, even after reading the transcripts.', cards: 'both' },
];

/** The codes an owner may give when they disagree that a (two-sided) pair is CONTRADICTORY. */
export const REVIEW_OWNER_CODES: readonly BlindCode[] = blindCodesFor('ab').filter((c) => c !== 'CONTRADICTORY' && c !== 'CANNOT_TELL');

/** Who is talking in a segment: the AI's three labels, and "more than one person" (only ever the owner's answer). */
export const SPEAKER_CHOICES = [...SEGMENT_SPEAKERS, 'MIXED'] as const;
/** Who said a detail and how it came up: the AI's labels for it (UNCLEAR excluded: the owner always names one), and "someone else". */
export const ORIGIN_CHOICES = ['VOLUNTEERED', 'SPECIFIC_Q', 'INTERVIEWER', 'OTHER_PERSON'] as const;
/**
 * Who spoke, for an AI origin label or an owner's choice: the experiencer said it unprompted or in answer to a question (VOLUNTEERED, SPECIFIC_Q),
 * the interviewer said it, someone else said it. UNCLEAR names no speaker. Gate 2 scores the S3 speaker on this, not on the whole label.
 */
export const ORIGIN_SPEAKER: Readonly<Record<string, 'EXPERIENCER' | 'INTERVIEWER' | 'OTHER' | null>> = {
  VOLUNTEERED: 'EXPERIENCER', SPECIFIC_Q: 'EXPERIENCER', INTERVIEWER: 'INTERVIEWER', OTHER_PERSON: 'OTHER', UNCLEAR: null,
};

export const YES_NO = ['yes', 'no', 'cannot_tell'] as const;
export type YesNo = (typeof YES_NO)[number];
export const REVIEW_VERDICTS = ['agree', 'disagree', 'cannot_tell'] as const;
export const RECALL_RULINGS = ['primary_right', 'recall_right', 'both_wrong', 'cannot_tell'] as const;

// ---- answers: validation (shared by the importer, the scorer and the page-parity test) ---------------------------------------

export interface FieldCheck { ok: boolean; error: string | null }
const bad = (error: string): FieldCheck => ({ ok: false, error });
const GOOD: FieldCheck = { ok: true, error: null };
const isIn = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

/**
 * Whether the answer fields of a saved mark are complete and well formed for the kind. The page applies the same rule (its copy is
 * tested against this one); the importer applies it again and refuses on a failure.
 */
export function checkFields(kind: Kind, f: Record<string, unknown> | null | undefined): FieldCheck {
  if (!f || typeof f !== 'object') return bad('no fields');
  switch (kind) {
    case 's2_span': {
      if (!isIn(YES_NO, f.speaker_right)) return bad('speaker_right missing');
      if (!isIn(YES_NO, f.type_right)) return bad('type_right missing');
      if (f.speaker_right === 'no' && !isIn(SPEAKER_CHOICES, f.correct_speaker)) return bad('correct_speaker missing');
      if (f.speaker_right !== 'no' && f.correct_speaker != null) return bad('correct_speaker given without a "no"');
      if (f.type_right === 'no' && !isIn(SEGMENT_TYPES, f.correct_type)) return bad('correct_type missing');
      if (f.type_right !== 'no' && f.correct_type != null) return bad('correct_type given without a "no"');
      return GOOD;
    }
    case 's3_detail':
      for (const k of ['quote_real', 'speaker_right', 'one_detail']) if (!isIn(YES_NO, f[k])) return bad(`${k} missing`);
      if (f.speaker_right === 'no' && !isIn(ORIGIN_CHOICES, f.correct_origin)) return bad('correct_origin missing');
      if (f.speaker_right !== 'no' && f.correct_origin != null) return bad('correct_origin given without a "no"');
      return GOOD;
    case 's4_change_blind': {
      if (!isIn(BLIND_CODES, f.code)) return bad('code missing');
      if (f.code === 'SIMILAR' && !isIn(SIMILAR_SUBTYPES, f.subtype)) return bad('subtype missing for SIMILAR');
      if (f.code !== 'SIMILAR' && f.subtype != null) return bad('subtype given without SIMILAR');
      return GOOD;
    }
    case 's4_contradiction_review': {
      if (!isIn(REVIEW_VERDICTS, f.verdict)) return bad('verdict missing');
      if (f.verdict === 'disagree' && !isIn(REVIEW_OWNER_CODES, f.code)) return bad('the code you would give is missing');
      if (f.verdict === 'disagree' && f.code === 'SIMILAR' && !isIn(SIMILAR_SUBTYPES, f.subtype)) return bad('subtype missing for SIMILAR');
      if (f.verdict !== 'disagree' && (f.code != null || f.subtype != null)) return bad('code given without "disagree"');
      if (f.code !== 'SIMILAR' && f.subtype != null) return bad('subtype given without SIMILAR');
      return GOOD;
    }
    case 'recall_ruling':
      return isIn(RECALL_RULINGS, f.ruling) ? GOOD : bad('ruling missing');
  }
}

/** The answer fields of an align-v4 enrich check (an s3_detail mark whose key item names a check). */
export function checkEnrichFields(f: Record<string, unknown> | null | undefined): FieldCheck {
  if (!f || typeof f !== 'object') return bad('no fields');
  if (!isIn(YES_NO, f.verdict)) return bad('verdict missing');
  for (const k of Object.keys(f)) if (k !== 'verdict') return bad(`unexpected field ${k} for an enrich check`);
  return GOOD;
}

/** rt_marks.answer of an enrich check: yes -> correct, no -> incorrect. */
export const enrichCheckAnswer = (f: Record<string, unknown>): string => (f.verdict === 'yes' ? 'correct' : f.verdict === 'no' ? 'incorrect' : 'cannot_tell');

/** The rt_marks.answer of a complete mark for the kinds whose answer is a summary of several fields or a plain word. */
export function summaryAnswer(kind: Kind, f: Record<string, unknown>): string {
  switch (kind) {
    case 's2_span': {
      const v = [f.speaker_right, f.type_right];
      return v.includes('no') ? 'incorrect' : v.every((x) => x === 'yes') ? 'correct' : 'cannot_tell';
    }
    case 's3_detail': {
      const v = [f.quote_real, f.speaker_right, f.one_detail];
      return v.includes('no') ? 'incorrect' : v.every((x) => x === 'yes') ? 'correct' : 'cannot_tell';
    }
    case 's4_contradiction_review': return String(f.verdict);
    case 'recall_ruling': return String(f.ruling);
    case 's4_change_blind': throw new Error('s4_change_blind has no summary answer: it needs the A/B labelling of the item (see the importer)');
  }
}

export type { SegmentType, Speaker };
