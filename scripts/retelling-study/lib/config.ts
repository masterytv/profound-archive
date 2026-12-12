/**
 * Frozen constants of the Retelling Study. ONE place; every value cites the protocol section that
 * fixes it (research/retelling-study/PROTOCOL.md). Changing a value after the freeze needs a dated
 * entry in PROTOCOL.md section 13.
 *
 * No model ids live here or anywhere else in the code: models come from RT_MODEL_SEGMENT and
 * RT_MODEL_ALIGN (lib/env.ts); the elements study (el/) adds RT_MODEL_ELEMENTS (ELEMENTS below).
 */

/** PROTOCOL section 3: the snapshot cutoff, chosen by the owner on 2026-12-07. Shared with the next tally re-run. */
export const CUTOFF_TS = '2026-12-07T00:00:00Z';

/** PROTOCOL section 13 (post-freeze clarification 1): the channel was deleted from YouTube; every video from it is excluded. */
export const EXCLUDED_CHANNEL = 'Life After Life NDE';

/** PROTOCOL section 3 and section 13 (clarification 2): only videos with an accepted person link are eligible. */
export const PERSON_MAP_VIEW = 'bt_effective_person_map';

/**
 * Tables that define the person map (PROTOCOL section 3). The map is REBUILT from rows created before
 * CUTOFF_TS (s0/personmap.ts), not read from the live view, because bt_* is append-only and later rows
 * can never be removed.
 */
export const PERSON_MAP_SOURCE_TABLES = ['bt_person_links', 'bt_link_decisions', 'bt_merge_candidates', 'bt_merge_decisions'] as const;

/**
 * ETHICS (PROTOCOL section 11): person codes are pseudonyms in a PUBLIC manifest next to video ids, so anyone
 * can map a code back to a person through the video. S7 and every report must therefore NEVER publish
 * anything per person keyed by person_code (no per-person score, rank, count, example or table row).
 * Aggregates only.
 *
 * Recorded seed for the pseudonymous person codes (S0). Overridable with --seed; the value used is stored in rt_runs.params. */
export const SNAPSHOT_SEED = 'rt-snapshot-v1';
/** Recorded seed for tie-breaks in the per-person cap (S1; PROTOCOL section 5). */
export const CAP_SEED = 'rt-cap-v1';
/** Recorded seed for the pilot sample (PROTOCOL section 8a). */
export const PILOT_SEED = 'rt-pilot-v1';

/**
 * PROTOCOL section 4.2 and section 13 (2026-12-07, duplicate rule chosen after round 2): two tellings by one
 * person are the SAME RECORDING when, on the tokens of each transcript with the first DUP_SKIP_WORDS skipped,
 * the in-order matching blocks of at least DUP_MIN_BLOCK tokens (difflib SequenceMatcher, no junk, autojunk
 * off) cover at least DUP_COVERAGE_MIN of the shorter skipped sequence AND at least one block is at least
 * DUP_LONG_RUN_MIN tokens long. The earliest upload is kept.
 */
export const DUP_SKIP_WORDS = 500;
export const DUP_MIN_BLOCK = 5;
export const DUP_COVERAGE_MIN = 0.27;
export const DUP_LONG_RUN_MIN = 50;
/** Word n-gram size of the lossless pre-filter (lib/dedup.ts explains why it cannot lose a duplicate). */
export const DUP_PREFILTER_NGRAM = 8;
/** PROTOCOL section 13 (2026-12-07, round 1): a telling needs at least this many tokens (whole transcript) to enter S1. */
export const MIN_TELLING_WORDS = 1000;
/**
 * dup-borderline.ts lists, for each of four groups, the pairs closest to the two thresholds: this many per group.
 * The run side uses a looser pre-filter floor so pairs whose longest run is just below DUP_LONG_RUN_MIN are scored too.
 */
export const DUP_BORDERLINE_PER_GROUP = 10;
export const DUP_BORDERLINE_RUN_FLOOR = 30;

/** PROTOCOL section 5: at most 4 tellings per person. */
export const CAP_PER_PERSON = 4;

/** PROTOCOL section 8a: 36 people, three equal groups, 12 each. */
export const PILOT_PER_GROUP = 12;
export const PILOT_GROUPS = ['2', '3-5', '6+'] as const;
export type PilotGroup = (typeof PILOT_GROUPS)[number];

/** PROTOCOL section 6e: a set piece is 12 or more words repeated almost word for word. */
export const SET_PIECE_MIN_WORDS = 12;

/** Public, pseudonymous manifest (PROTOCOL section 3). Relative to the repo root. */
export const MANIFEST_RELATIVE_PATH = 'research/retelling-study/results/snapshot-manifest.csv';

/** Default run ids (embedded in later batch custom_ids; must match ^[A-Za-z0-9_-]{1,32}$). */
export const DEFAULT_S0_RUN_ID = 'rt-s0-20261207';
export const DEFAULT_S1_RUN_ID = 'rt-s1-20261207';

// ---------------------------------------------------------------------------------------------------------
// S2 to S4 (paid stages). PROTOCOL sections 7, 8a, 10 and 13.
// ---------------------------------------------------------------------------------------------------------

/** PROTOCOL section 10 and the 2026-12-07 change-log row: $100 for the whole study, the pilot included. */
export const STUDY_BUDGET_USD = 100;

/** PROTOCOL section 13 (2026-12-07, after S1): everyone with this many tellings or more after S1 is coded in full (exploratory). */
export const LONG_RUN_MIN_TELLINGS = 10;

/** PROTOCOL section 8a. The pilot uses the sample recorded by s1/pilot-sample.ts. */
export const PILOT_SAMPLE_RELATIVE_PATH = 'scripts/retelling-study/out/pilot_sample.json';

/**
 * The committed record of the pilot sample (sha256 and seed). A pilot run refuses unless out/pilot_sample.json hashes to
 * the value in this file, whatever --run-id is used. Format: lines `sha256: <64 hex>` and `seed: <seed>`.
 */
export const PILOT_SHA_RELATIVE_PATH = 'research/retelling-study/results/pilot-sample.sha256';

/** PROTOCOL section 8a: the contradiction recall check re-aligns this many random pilot pairs with the other model. */
export const RECALL_PAIRS = 15;
/** Recorded seed of the recall-check pair sample. */
export const RECALL_SEED = 'rt-recall-v1';
/**
 * Seeds of the S4 blinding (PROTOCOL 13, 2026-12-07 decision 2): they decide, per pair, which telling the model sees as "A".
 * The recall check uses its own seed so the two models do not share a positional bias.
 */
export const ALIGN_ORDER_SEED = 'rt-align-order-v1';
export const RECALL_ORDER_SEED = 'rt-align-order-recall-v1';

/** Attempts per request: the first submission plus at most two retries (same rule as book-tally). */
export const RT_MAX_ATTEMPTS = 3;

/**
 * Retry allowance of a run: at most this share of its requests (rounded UP, so a small run may retry one request) may be
 * retried (up to RT_MAX_ATTEMPTS - 1 = 2 retries each). The worst case a run must fit its cap with is: every first attempt at
 * its max_tokens + this allowance of retries, each costed at its doubled max_tokens (never above MAX_TOKENS_CAP). Failures
 * beyond the allowance are not retried: they fail with `retry_allowance_exhausted` (excluded and counted in the flow; if many are excluded, stop and report to the owner).
 */
export const RETRY_SHARE_MAX = 0.1;
export const RETRY_ALLOWANCE_EXHAUSTED = 'retry_allowance_exhausted';
/** A retry the budget gate refused (billed input came in above the counted input): the request fails with this reason and the run can still complete. */
export const RETRY_REFUSED_BY_CAP = 'retry_refused_by_cap';
/**
 * Attempts that are NOT billed (expired, canceled, errored without usage) do not use the retry allowance and are retried freely, up to
 * this many attempts in all for one request (a guard against loops); then the request fails with UNBILLED_ATTEMPTS_EXHAUSTED.
 * Billed attempts stay at RT_MAX_ATTEMPTS (3) per request, so the cost bound is unchanged.
 */
export const RT_MAX_UNBILLED_ATTEMPTS = 5;
export const UNBILLED_ATTEMPTS_EXHAUSTED = 'unbilled_attempts_exhausted';
/**
 * One-time repair of the S2 pilot (owner decision 2026-12-08, `s2/segment.ts --repair-truncated`): requests whose latest attempt was
 * cut off at max_tokens BELOW the output cap are re-submitted as new attempts of the same run at REPAIR_MAX_TOKENS, once each.
 *  - REPAIR_PASS_TAG: the pass of their custom_ids (`<run>_<key>_s2r_<attempt>`); it is how a repair attempt is recognised, forever, in
 *    rt_raw_responses (nothing else marks it, and nothing is ever updated).
 *  - REPAIR_RUN_SUFFIX: the estimate and its cap are recorded in their own rt_runs row `<run id>-repair` (an rt_runs estimate is immutable),
 *    which also holds the repair batch ids so that the money in flight is counted. The raw responses and rows stay under the original run id.
 */
export const REPAIR_PASS_TAG = 's2r';
export const REPAIR_RUN_SUFFIX = '-repair';
/** Recorded seed (rt_runs.params.retry_order_seed) of the order in which first failures get the retry allowance. */
export const RETRY_ORDER_SEED = 'rt-retry-order-v1';

/**
 * "One submit at a time" (README): a submit is refused while ANOTHER run holds an unresolved pending marker younger than
 * this (its batch creation is in flight, or its response was lost and is not settled yet).
 */
export const SUBMIT_LOCK_WINDOW_MS = 15 * 60_000;

/** Prompt versions in use. A prompt is never edited in place: a change is a -v2 file with a new hash. */
export const PROMPT_VERSION = 'v1';

/**
 * The prompt version NEW S3 runs are planned with (owner decision 2026-12-09, after the pilot marking found the v1 extract prompt
 * bundled several facts into one detail: prompts/extract-v2.md states the unit rule). It is recorded in the run's params.prompt
 * (name, version, sha256). PROMPT_VERSION stays the version of everything else and the fallback for a run that recorded none, so every
 * run planned before this change (rt-s3-pilot-20261207, ...-t) is rebuilt and re-parsed with extract-v1 (lib/stage-common.ts promptOfRun
 * reads the recorded version). S2 (segment-v1) and S4 (align-v1) are unchanged.
 */
export const S3_PROMPT_VERSION = 'v2';

/**
 * The prompt version NEW S4 runs (primary) are planned with (owner decision 2026-12-09, after the S4 pilot on the split S3 run
 * rt-s4-pilot-20261209-x: 22 of 88 same-event verdicts quoted the host or narrator, and on the largest pairs the model left most details out).
 * align-v2 shows the model only the experiencer's words (s4/logic.ts experiencerText; "[another speaker]" where anyone else spoke) and asks
 * for no per-detail quotes (code takes each detail's own S3 quote). A recall check keeps its primary's prompt; stored runs are rebuilt with
 * the version they recorded (align-v1 for every S4 run before this change).
 */
export const S4_PROMPT_VERSION = 'v2';

/**
 * align-v2 runs only: an answer with same_event yes that leaves out MORE than this share of the listed details (rows 'detail_not_aligned')
 * is incomplete and asked again within the retry allowance. Not retried, it keeps its partial rows (the marker below does not exclude the pair).
 */
export const S4_INCOMPLETE_SHARE = 0.2;
/** Suffix of the "not retried" marker of an incomplete answer ('retry_allowance_exhausted_incomplete', ...): final, but not an exclusion. */
export const INCOMPLETE_MARKER_SUFFIX = '_incomplete';

/** Default stage run ids per mode (must match ^[A-Za-z0-9_-]{1,32}$; embedded in batch custom_ids). */
export const MODE_TAG = { pilot: 'pilot', full: 'full', long_run: 'long' } as const;
export type StudyMode = keyof typeof MODE_TAG;
export const STUDY_DATE_TAG = '20261207';

/**
 * Per-stage request settings. `maxTokens` is the FLOOR of max_tokens per request (the stage's minimum); the real
 * per-request max_tokens is sized from the request's expected output with headroom (requestMaxTokens below).
 * Truncated requests are retried with a doubled max_tokens, capped at MAX_TOKENS_CAP.
 * S2's floor is MAX_TOKENS_CAP itself (owner decision 2026-12-08, after the S2 pilot): 74 of its 114 answers were cut off at 16,000
 * because the reasoning tokens count as output (finished answers averaged 7,083 output tokens, the longest 15,711), so every S2 first
 * attempt (pilot, full, long-run) asks for 64,000. A request cut off even then is not retried: it is excluded as truncated_at_cap.
 * S3's and S4's floors are also MAX_TOKENS_CAP (owner decisions 2026-12-08, after the S2 and S3 pilots). No temperature is sent: the 5.5
 * models reject non-default sampling parameters (book-tally README section 2); see the README.
 */
export const STAGE_SETTINGS = {
  S2: { maxTokens: 64_000, effort: 'medium' as const, tag: 's2', promptName: 'segment', modelEnv: 'RT_MODEL_SEGMENT' },
  // S3 floor 64,000 (owner decision 2026-12-08, after the S2 pilot ran out of room at 16,000; PROTOCOL §13).
  S3: { maxTokens: 64_000, effort: 'medium' as const, tag: 's3', promptName: 'extract', modelEnv: 'RT_MODEL_SEGMENT' },
  // S4 floor 64,000 (owner decision 2026-12-08, after the S2 and S3 pilots; PROTOCOL §13).
  S4: { maxTokens: 64_000, effort: 'medium' as const, tag: 's4', promptName: 'align', modelEnv: 'RT_MODEL_ALIGN' },
};
export type PaidStage = keyof typeof STAGE_SETTINGS;

/**
 * ASSUMED output size, used only by --estimate until a pilot has run (then replace with actuals). Output tokens
 * include the model's reasoning tokens (billed as output). Deliberately on the high side.
 *   expected output tokens = thinking + units * perUnit, with units = ceil(words / wordsPerUnit)
 * S2: a unit is a segment. S3: a unit is a detail (about one per 20 words of the telling is assumed).
 * S4: a unit is an alignment row (one per listed detail; units are counted from the detail lists, not words).
 */
export const OUTPUT_ASSUMPTION = {
  // S2 (owner decision 2026-12-08): a FLAT 7,083 tokens per request = the mean output of the 40 answers of the S2 pilot
  // (rt-s2-pilot-20261207, Haiku 5.5, effort medium) that finished (end_turn). Most of it is hidden reasoning, which does not follow
  // the telling's length, so perUnit is 0. This is a floor-biased mean: the 74 answers cut off at 16,000 are not in it (they needed more),
  // so the expected cost is an under-estimate; the cost that matters is the worst case (every response at max_tokens).
  S2: { thinking: 7083, perUnit: 0, wordsPerUnit: 150 },
  S3: { thinking: 2500, perUnit: 70, wordsPerUnit: 20 },
  S4: { thinking: 3000, perUnit: 110, wordsPerUnit: 1 },
};

/** One stage's output-size model: expected output tokens = thinking + ceil(words / wordsPerUnit) x perUnit. */
export interface OutputModel { thinking: number; perUnit: number; wordsPerUnit: number }

/**
 * The output model S2 runs were estimated with BEFORE 2026-12-08 (length-based). The request lines of a run (max_tokens sized from the expected
 * output, hence the fingerprint) depend on the model, so a run must be rebuilt with the model it was estimated under: runs record it in
 * `params.output_model`, and a run recorded without one (the S2 pilot rt-s2-pilot-20261207) IS this model. Never change these numbers.
 */
export const S2_LEGACY_OUTPUT_MODEL: Readonly<OutputModel> = Object.freeze({ thinking: 1500, perUnit: 70, wordsPerUnit: 150 });
export const S2_LEGACY_OUTPUT_MODEL_ID = 'length-based-v0';
export const S2_FLAT_OUTPUT_MODEL_ID = 'flat-pilot-mean-v1';

/** `params.output_model` of a new S2 estimate: the id and the numbers of the model its requests were sized with. */
export function recordedOutputModel(model: OutputModel, id = S2_FLAT_OUTPUT_MODEL_ID): { id: string } & OutputModel {
  return { id, thinking: model.thinking, perUnit: model.perUnit, wordsPerUnit: model.wordsPerUnit };
}

/** The S2 output model a stored run was estimated with: its recorded one, or the legacy model when it records none. */
export function s2OutputModelOfRun(params: Record<string, any> | null | undefined): OutputModel {
  const rec = params?.output_model as Partial<OutputModel> | undefined;
  if (rec === undefined || rec === null) return { ...S2_LEGACY_OUTPUT_MODEL };
  const ok = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!ok(rec.thinking) || !ok(rec.perUnit) || !(typeof rec.wordsPerUnit === 'number' && rec.wordsPerUnit > 0)) {
    throw new Error(`run params.output_model is malformed: ${JSON.stringify(rec)}`);
  }
  return { thinking: rec.thinking as number, perUnit: rec.perUnit as number, wordsPerUnit: rec.wordsPerUnit };
}

/**
 * S3 output models. S3 records its model in `params.output_model` from 2026-12-08 on (before any S3 run was recorded), so a later change to
 * OUTPUT_ASSUMPTION.S3 cannot change the request lines (max_tokens, hence the fingerprint) of a recorded S3 run (MAX_TOKENS_CAP and the headroom are
 * not frozen: changing them makes a recorded run refuse with a fingerprint mismatch, which fails safe).
 * A run recorded without one is rebuilt with S3_LEGACY_OUTPUT_MODEL, the numbers OUTPUT_ASSUMPTION.S3 had then. Never change these numbers.
 */
export const S3_LEGACY_OUTPUT_MODEL: Readonly<OutputModel> = Object.freeze({ thinking: 2500, perUnit: 70, wordsPerUnit: 20 });
export const S3_OUTPUT_MODEL_ID = 's3-length-v1';

/**
 * S3 output model for runs planned with extract-v2 (owner decision 2026-12-09, reviewer item 7). The v2 unit rule splits features off
 * the event, so a telling yields about 2.5 times as many details as under v1 (one per about 8 words of the NDE and BACKSTORY text, instead
 * of one per 20). thinking and perUnit are v1's; the S3 pilot actuals under v2 should replace these assumed numbers. Recorded in
 * `params.output_model` like the v1 model (id `s3-length-v2`); a run that recorded v1's model is unchanged. Never change these numbers.
 */
export const S3_V2_OUTPUT_MODEL: Readonly<OutputModel> = Object.freeze({ thinking: 2500, perUnit: 70, wordsPerUnit: 8 });
export const S3_V2_OUTPUT_MODEL_ID = 's3-length-v2';

/**
 * S3 second pass, the split (owner decision 2026-12-09, after the model test; PROTOCOL §13). Pass 1 (extract-v2, whole telling) finds the
 * details, their quotes and their origin; the split pass then gives each alignable pass-1 detail's quote, with about 60 words around it,
 * to the same model in its own request (prompt split-v1, byte-identical to the model test's mt-extract-v1) and stores the details it
 * lists as the detail rows S4 aligns. The run is stage 'S3' (rt_runs allows no other name) with its own pass tag, prompt and run id.
 *
 *   maxTokens: the max_tokens floor. The model test's 20 Haiku answers used 45 to 629 output tokens (reasoning included).
 *   expectedOutputTokens: the modelled output per request (on the high side; the pilot's actuals should replace it).
 *   seqBase: a split row's seq is parentSeq * seqBase + k (k = the line's place in the answer); a copied pass-1 detail keeps parentSeq * seqBase.
 *   contextWords: the words shown around the marked words, as the marking page and the model test (s6/text-view.ts quoteContext).
 */
export const S3_SPLIT = Object.freeze({
  tag: 's3x', promptName: 'split', promptVersion: 'v1', maxTokens: 4000, expectedOutputTokens: 1000, seqBase: 1000, contextWords: 60,
  outputModelId: 's3-split-flat-v1',
});

/** The output model a NEW S3 plan is estimated with, by its prompt version: extract-v1 keeps OUTPUT_ASSUMPTION.S3 (id s3-length-v1), later versions use S3_V2_OUTPUT_MODEL. */
export function s3OutputModelFor(promptVersion: string): { id: string; model: OutputModel } {
  return promptVersion === 'v1'
    ? { id: S3_OUTPUT_MODEL_ID, model: { ...OUTPUT_ASSUMPTION.S3 } }
    : { id: S3_V2_OUTPUT_MODEL_ID, model: { ...S3_V2_OUTPUT_MODEL } };
}

/** Modelled output tokens (reasoning included, before the max_tokens clamp) of one S3 request, from the characters of its NDE and BACKSTORY spans (about 6 characters per word). */
export function s3ExpectedOutputTokens(comparedChars: number, model: OutputModel): number {
  return Math.ceil(model.thinking + Math.ceil(comparedChars / 6 / model.wordsPerUnit) * model.perUnit);
}

/** S4 (primary and recall check) records its output model the same way from 2026-12-08 on; none recorded = these numbers. Never change them. */
export const S4_LEGACY_OUTPUT_MODEL: Readonly<OutputModel> = Object.freeze({ thinking: 3000, perUnit: 110, wordsPerUnit: 1 });
export const S4_OUTPUT_MODEL_ID = 's4-rows-v1';

/** The output model a stored run was estimated with: its recorded `params.output_model`, or `legacy` when it records none. */
export function outputModelOfRun(params: Record<string, any> | null | undefined, legacy: Readonly<OutputModel>): OutputModel {
  const rec = params?.output_model as Partial<OutputModel> | undefined;
  if (rec === undefined || rec === null) return { ...legacy };
  const ok = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!ok(rec.thinking) || !ok(rec.perUnit) || !(typeof rec.wordsPerUnit === 'number' && rec.wordsPerUnit > 0)) {
    throw new Error(`run params.output_model is malformed: ${JSON.stringify(rec)}`);
  }
  return { thinking: rec.thinking as number, perUnit: rec.perUnit as number, wordsPerUnit: rec.wordsPerUnit };
}

/**
 * The rule that turns S2 segment rows into text spans (S3 detail checks, S3 segment_type comparison size, S4 experiencer spans).
 * Recorded per run in `params.span_rule`, exactly like `params.output_model`: a stored run is rebuilt with the rule it recorded.
 *
 *  - SPAN_RULE_LEGACY 'valid-quotes-v1': only S2 rows that are `valid` (both quotes verified) count; a span runs from the start
 *    quote to the END of the end quote. Invalid rows and the gaps between end quote and next start quote belong to no span.
 *    A run that records no span_rule IS this rule (rt-s3-pilot-20261207, rt-s4-pilot-20261207 and their estimates).
 *  - SPAN_RULE_TILED 'tiled-v1' (owner decision 2026-12-08, PROTOCOL section 13): a span runs from its verified start quote to the START of
 *    the next span; the end quote is a recorded check, not the boundary. See s3/stage.ts `segInfos`.
 * Never change the meaning of an id: a changed rule is a new id.
 */
export const SPAN_RULES = ['valid-quotes-v1', 'tiled-v1'] as const;
export type SpanRule = (typeof SPAN_RULES)[number];
export const SPAN_RULE_LEGACY: SpanRule = 'valid-quotes-v1';
export const SPAN_RULE_TILED: SpanRule = 'tiled-v1';
/** The rule every NEW S3 and S4 plan (primary and recall check) uses and records. */
export const SPAN_RULE_DEFAULT: SpanRule = SPAN_RULE_TILED;

/** The span rule a stored run was planned with: its recorded `params.span_rule`, or the legacy rule when it records none. Throws on an unknown value. */
export function spanRuleOfRun(params: Record<string, any> | null | undefined): SpanRule {
  const rec = params?.span_rule;
  if (rec === undefined || rec === null) return SPAN_RULE_LEGACY;
  if (typeof rec !== 'string' || !(SPAN_RULES as readonly string[]).includes(rec)) {
    throw new Error(`run params.span_rule is unknown: ${JSON.stringify(rec)} (known: ${SPAN_RULES.join(', ')})`);
  }
  return rec as SpanRule;
}

/**
 * The rule that decides which S2 segment an S3 DETAIL belongs to (owner decision 2026-12-08, PROTOCOL section 13). Recorded per run in
 * `params.detail_segment_rule`; a run that records none uses the legacy rule.
 *  - DETAIL_RULE_LEGACY 'named-v1': the detail belongs to the segment the model named (segment_seq); a quote that verifies in the transcript but
 *    not inside that segment is rejected as `quote_outside_segment`.
 *  - DETAIL_RULE_REASSIGN 'reassign-v1': as named-v1, except that such a quote which lies wholly inside exactly ONE other span is re-evaluated
 *    against THAT span (segment_id, segment_type, segment_type_not_compared, origin_speaker_mismatch all come from it). A quote that straddles a
 *    boundary, lies in no span, or occurs in more than one span stays rejected.
 */
export const DETAIL_SEGMENT_RULES = ['named-v1', 'reassign-v1'] as const;
export type DetailSegmentRule = (typeof DETAIL_SEGMENT_RULES)[number];
export const DETAIL_RULE_LEGACY: DetailSegmentRule = 'named-v1';
export const DETAIL_RULE_REASSIGN: DetailSegmentRule = 'reassign-v1';
/** The rule every NEW S3 plan uses and records. */
export const DETAIL_RULE_DEFAULT: DetailSegmentRule = DETAIL_RULE_REASSIGN;

/** The detail segment rule a stored run was planned with: its recorded `params.detail_segment_rule`, or the legacy rule when it records none. Throws on an unknown value. */
export function detailSegmentRuleOfRun(params: Record<string, any> | null | undefined): DetailSegmentRule {
  const rec = params?.detail_segment_rule;
  if (rec === undefined || rec === null) return DETAIL_RULE_LEGACY;
  if (typeof rec !== 'string' || !(DETAIL_SEGMENT_RULES as readonly string[]).includes(rec)) {
    throw new Error(`run params.detail_segment_rule is unknown: ${JSON.stringify(rec)} (known: ${DETAIL_SEGMENT_RULES.join(', ')})`);
  }
  return rec as DetailSegmentRule;
}

/** Conservative characters-per-token for --dry-run (offline) estimates; English text runs about 4. */
export const CHARS_PER_TOKEN = 3.5;

/**
 * The app's price table has no long-context tier. A request whose prompt exceeds this many tokens could be
 * billed at a rate the table does not know, so the estimate REFUSES (there is no override; the human decides how to handle them).
 */
export const LONG_CONTEXT_GUARD_TOKENS = 100_000;

/**
 * Output cap per request that this code asks for. The documented output limit of Haiku 5.5 (S2, S3) and Sonnet 5.5 (S4)
 * is 128K tokens; a non-streaming request above about 16K output tokens must be streamed or batched, and ours are all
 * batched. 64K is chosen (the cap book-tally's retry doubling also uses): large enough for the longest telling expected,
 * and it bounds the worst case. A request whose EXPECTED output is above it is flagged in the estimate (it is
 * expected to be truncated: split it or raise this deliberately).
 */
export const MAX_TOKENS_CAP = 64_000;
/**
 * The error stored for a request that was cut off at max_tokens although it already had the output cap (a retry cannot help), or a
 * repair attempt (REPAIR_PASS_TAG) that was cut off again. S2 turns it into the exclusion `truncated_at_cap`.
 */
export const TRUNCATED_AT_CAP_ERROR = `truncated_at_output_cap_${MAX_TOKENS_CAP}`;
/** max_tokens of a repair attempt: the cap. */
export const REPAIR_MAX_TOKENS = MAX_TOKENS_CAP;
/** max_tokens = expected output x this, between the stage floor and MAX_TOKENS_CAP (reasoning tokens vary a lot). */
export const MAX_TOKENS_HEADROOM = 2;

/** max_tokens of the first attempt of one request. Always at least min(expected output, MAX_TOKENS_CAP). */
export function requestMaxTokens(expectedOutputTokens: number, floor: number): number {
  const wanted = Math.ceil(expectedOutputTokens * MAX_TOKENS_HEADROOM);
  return Math.min(MAX_TOKENS_CAP, Math.max(floor, wanted));
}

/** Retry after `raises` truncations: doubled each time, never above MAX_TOKENS_CAP. */
export function raisedMaxTokens(base: number, raises: number): number {
  let m = base;
  for (let i = 0; i < raises; i++) m = Math.min(MAX_TOKENS_CAP, Math.max(m + 1, m * 2));
  return m;
}

/**
 * S4 align-v3 (owner decision 2026-12-09, arm H; PROTOCOL §13 row "S4 align-v3"; research/retelling-study/S4-FIX-DESIGN.md draft 2 with
 * about 50 words of context). One S4 pair becomes a chain of runs, each with ONE prompt and ONE model (s4/v3-stage.ts):
 *
 *   map (map-v2; chains whose map run used map-v1 keep its rules) -> parts (align-v3) -> contra-1 (contra-v1) -> propose (match-v1) -> code (align-v3) -> contra-2 (contra-v1) -> compose
 *
 * and a code-only composed S4 run that writes the final rt_alignments rows, all at attempt 1 (the rows s6, s7, the flow and the recall
 * comparison read). The recall check (§8a) runs map, parts, propose, code and compose on RT_MODEL_RECALL (no contra steps).
 *
 *   maxTokens       max_tokens of the FIRST attempt of every request of the step: fixed (not sized up from the expected output). Review of
 *                   2026-12-09: map 32,000; parts, propose and code 16,000; contra 8,000. A retry after a truncation doubles it (the
 *                   engine's raisedMaxTokens, up to MAX_TOKENS_CAP), as in every other stage. The spend gate counts every request at it.
 *   expectedOutput  ASSUMED output tokens per request (reasoning included), used only for the expected cost (design §4); the pilot's
 *                   actuals should replace them.
 *   passTag         the custom_id pass of the step's requests (distinct per step, contra-1 and contra-2 included).
 *   modelEnv        the variable the step's model comes from (no model id is written in code). The contra steps use RT_MODEL_CONTRA.
 */
export const S4V3 = Object.freeze({
  promptVersion: 'v3',
  steps: Object.freeze({
    map: { promptName: 'map', promptVersion: 'v2', maxTokens: 32_000, expectedOutput: 9_000, passTag: 's4m', modelEnv: 'RT_MODEL_ALIGN', suffix: 'map' },
    parts: { promptName: 'align', promptVersion: 'v3', maxTokens: 16_000, expectedOutput: 2_000, passTag: 's4a', modelEnv: 'RT_MODEL_ALIGN', suffix: 'parts' },
    contra1: { promptName: 'contra', promptVersion: 'v1', maxTokens: 8_000, expectedOutput: 2_000, passTag: 's4c', modelEnv: 'RT_MODEL_CONTRA', suffix: 'contra1' },
    propose: { promptName: 'match', promptVersion: 'v1', maxTokens: 16_000, expectedOutput: 3_000, passTag: 's4q', modelEnv: 'RT_MODEL_ALIGN', suffix: 'propose' },
    code: { promptName: 'align', promptVersion: 'v3', maxTokens: 16_000, expectedOutput: 1_500, passTag: 's4k', modelEnv: 'RT_MODEL_ALIGN', suffix: 'code' },
    contra2: { promptName: 'contra', promptVersion: 'v1', maxTokens: 8_000, expectedOutput: 2_000, passTag: 's4d', modelEnv: 'RT_MODEL_CONTRA', suffix: 'contra2' },
    // propose rule v2 only (build note 26): the proposals v2 keeps and v1 did not are decided (code2) and their CONTRADICTORY checked
    // (contra3) in runs of their own, so the code and contra-2 runs keep serving exactly the v1 proposals. Their model is the one of the
    // step they repeat: code2 that of code, contra3 that of contra-2.
    code2: { promptName: 'align', promptVersion: 'v3', maxTokens: 16_000, expectedOutput: 1_500, passTag: 's4r', modelEnv: 'RT_MODEL_ALIGN', suffix: 'code2' },
    contra3: { promptName: 'contra', promptVersion: 'v1', maxTokens: 8_000, expectedOutput: 2_000, passTag: 's4e', modelEnv: 'RT_MODEL_CONTRA', suffix: 'contra3' },
  }),
  /**
   * The rule that turns step 3's proposals into the proposals step 3 decides, per compose version (build note 26). v1 (c1): a detail with
   * more than one proposed partner loses every proposal. v2 (c2 and later): the v1 proposals, plus, among the rest, a pair proposed by BOTH
   * requests that could see it (the A-side and the B-side request) when neither detail has another such pair, plus a proposal whose two ids
   * the answer swapped (read back) when it then has no conflict; never a pair that touches a v1 proposal's detail.
   */
  proposeRules: Object.freeze({ c1: 'v1' } as Record<string, 'v1' | 'v2'>),
  proposeRuleDefault: 'v2' as 'v1' | 'v2',
  /**
   * Start quotes of the map step (map-v2 rules; a map-v1 run keeps the exact rule, build note 25). A start quote that is not an exact
   * match may still be placed by a recorded TOLERANT match: the quote has at least `minQuoteWords` words; after `fillers` (single words)
   * and `fillerPairs` are dropped from both the quote and the text, it has at least `minWordsAfterFillers` words and differs from one
   * place of that telling's experiencer spans by at most max(1, floor(`maxDiffShare` x its words)) words (word edit distance); that best
   * place is the only one (overlapping windows count as one place); and the other telling has no place as close. Event-evidence quotes
   * stay exact. An answer is bad (asked again) only when more than `maxUnknownShare` of the start quotes it gives remain unplaced.
   */
  startTolerance: Object.freeze({
    minQuoteWords: 8,
    minWordsAfterFillers: 5,
    maxDiffShare: 0.1,
    maxUnknownShare: 0.2,
    fillers: Object.freeze(['uh', 'um', 'like', 'so', 'then', 'just', 'literally', 'now']),
    fillerPairs: Object.freeze([['you', 'know'], ['i', 'mean']] as const),
  }),
  /** Story parts the map step may list (design: at most 25). */
  maxParts: 25,
  /** A part with more details than this on one side is split by code at quote offsets (both sides into the same number of units). */
  maxDetailsPerUnit: 40,
  /** Match propose: unpaired details of one side per request. */
  proposeChunk: 30,
  /** Match code: proposals per request. */
  codeChunk: 10,
  /** Words of experiencer-only context shown either side of a compared detail's quote. */
  contextWords: 50,
  /** Longest run-id base: the step runs add '-<suffix>' (at most 8 characters, '-contra1' / '-propose'), the composed run '-<compose version>', and a run id is at most 32. */
  maxBaseLength: 24,
  /**
   * The compose rules' version, the default suffix of the composed run id ('<base>-c1'). Compose is code only: when its rules change, a new
   * version composes the same completed step runs again under a new run id, and no step is paid for again.
   */
  composeVersion: 'c1',
  /** Composed rows per INSERT; --resume continues after the last complete chunk. */
  composeChunkRows: 500,
});
export type S4V3Step = keyof typeof S4V3.steps;

/**
 * S4 align-v4, "look-up" (owner decision 2026-12-10; PROTOCOL §13 row "build S4 align-v4"; research/retelling-study/S4-LOOKUP-DESIGN.md draft 2).
 * One S4 pair becomes a chain of step runs, each with ONE prompt and ONE model (s4/v4-stage.ts), on the same-event verdicts of a named,
 * completed align-v3 map run (reused, $0):
 *
 *   enrich (enrich-v1, per telling) -> lookup (lookup-v1, both directions) -> code (align-v3, unchanged) -> contra (contra-v1, unchanged) -> compose
 *
 * and a code-only composed S4 run (story_part 'v4'). Arm E re-runs the look-up at effort high under its own run id ('-lookupe') and composes
 * code-only ('-e<n>'), reusing the primary's code and contra answers. The recall check (§8a) runs the look-up only, on RT_MODEL_RECALL,
 * reusing the primary's enrich run.
 *
 *   maxTokens       max_tokens of the FIRST attempt (design §2 table); a truncation retry doubles it up to MAX_TOKENS_CAP.
 *   expectedOutput  ASSUMED output tokens per request (reasoning included), for the expected cost only (design §4).
 *   passTag         the custom_id pass of the step (distinct from every align-v3 pass).
 *   modelEnv        the variable the step's model comes from (no model id in code).
 */
export const S4V4 = Object.freeze({
  steps: Object.freeze({
    enrich: { promptName: 'enrich', promptVersion: 'v1', maxTokens: 16_000, expectedOutput: 6_000, passTag: 's4n', modelEnv: 'RT_MODEL_ALIGN', suffix: 'enrich', effort: 'medium' as const },
    lookup: { promptName: 'lookup', promptVersion: 'v1', maxTokens: 16_000, expectedOutput: 4_000, passTag: 's4l', modelEnv: 'RT_MODEL_ALIGN', suffix: 'lookup', effort: 'medium' as const },
    code: { promptName: 'align', promptVersion: 'v3', maxTokens: 16_000, expectedOutput: 1_500, passTag: 's4o', modelEnv: 'RT_MODEL_ALIGN', suffix: 'code', effort: 'medium' as const },
    contra: { promptName: 'contra', promptVersion: 'v1', maxTokens: 8_000, expectedOutput: 2_000, passTag: 's4x', modelEnv: 'RT_MODEL_CONTRA', suffix: 'contra', effort: 'medium' as const },
  }),
  /** Arm E (information only): the look-up at effort high, own run id '<base>-lookupe', own pass tag. */
  armE: Object.freeze({ suffix: 'lookupe', passTag: 's4h', effort: 'high' as const }),
  /** The recall check's look-up (Sonnet): max_tokens of the first attempt (design §2 table). */
  recallLookupMaxTokens: 12_000,
  /** Details per enrich request (the whole telling is the reference list of every request). */
  enrichChunk: 80,
  /** Heads per look-up request. */
  lookupChunk: 25,
  /** Proposals per code request (a conflict component is never split). */
  codeChunk: 10,
  /** A look-up answer is bad (asked again) only when MORE than this share of its heads fail (quote not placed, shape error, missing). */
  chunkRetryShare: 0.2,
  /** Longest self-standing enrich line, in words (counted; never a reason to refuse an answer). */
  enrichLineMaxWords: 25,
  /**
   * The tolerant rule for look-up passages: S4V3.startTolerance's numbers, restated as "the only place within the other telling's
   * experiencer text" (the align-v3 clause "and the other telling has no place as close" does not apply: a passage is always the other
   * telling's). Exact match first.
   */
  passageTolerance: S4V3.startTolerance,
  /** Words of experiencer-only context either side of a quote (as align-v3). */
  contextWords: S4V3.contextWords,
  /** A pair whose heads answer not_reached more often than this share is flagged in the flow (risk: not_reached hiding misses). */
  notReachedFlagShare: 0.5,
  /** Longest run-id base: the step runs add '-<suffix>' (at most 8 characters, '-lookupe'), and a run id is at most 32. */
  maxBaseLength: 24,
  /** Default compose version of the primary ('c1') and of arm E ('e1'). */
  composeVersion: 'c1',
  armEComposeVersion: 'e1',
  composeChunkRows: 500,
  /** supplementary rt_details seq: pair index x this + the head's place in its telling (unique per look-up run and video). */
  suppSeqStride: 10_000,
  /** Seeds of the two enrich checks (design §3), drawn from heads only. */
  seeds: Object.freeze({ enrichLines: 'rt-mark8a-enrich-v1', sameAsLinks: 'rt-mark8a-sameas-v1' }),
  /** Enrich check sizes and thresholds (design §3; Gate 3 is not scored until both pass). */
  checks: Object.freeze({ lines: { n: 100, threshold: 0.97 }, links: { n: 100, threshold: 0.95 } }),
});
export type S4V4Step = keyof typeof S4V4.steps;

/**
 * The NDE elements study (research/retelling-study/ELEMENTS-DESIGN.md; el/*.ts). One request per telling: a fixed checklist of NDE
 * elements answered with a quote, then the comparison between tellings is plain code. The checklist, its thresholds and the analysis
 * settings live in el/checklist.ts; this block holds only what the paid-run machinery needs.
 *
 *   stage            'S3': rt_runs allows no other stage name for it (S5 is reserved for the text baseline); params.elements marks the run,
 *                    exactly as params.split_of marks the S3 split run. The default run ids (rt-el-<mode>-<date>) never collide with S3's.
 *   modelEnv         the variable the model comes from (no model id in code): RT_MODEL_ELEMENTS, next to RT_MODEL_SEGMENT / RT_MODEL_ALIGN.
 *   maxTokens        FLOOR of max_tokens per request (the answer is 37 short items; the rest is reasoning); a truncation retry doubles it.
 *   expectedOutput   ASSUMED output tokens per request (reasoning included), for the estimate only; replace with the pilot's actuals.
 * No temperature is sent (the 5.5 models reject it; README).
 */
export const ELEMENTS = Object.freeze({
  stage: 'S3' as PaidStage,
  tag: 'el',
  promptName: 'elements',
  /** v1: the two pilots of 2026-12-11 (PROTOCOL 13). v2 (2026-12-12): quotes copied with fillers, only what happened during the experience, cause rules and order, confirmed host-stated cause or age, more than one experience. */
  promptVersion: 'v2',
  modelEnv: 'RT_MODEL_ELEMENTS',
  effort: 'medium' as const,
  maxTokens: 16_000,
  expectedOutput: 6_000,
  outputModelId: 'elements-flat-v1',
  dateTag: '20261211',
  /** Tellings per page of transcripts fetched while building requests. */
  page: 20,
});

/** Default run id of an elements run: rt-el-<pilot|full>-20261211 (at most 32 characters). */
export function elementsRunId(mode: StudyMode): string {
  const id = `rt-${ELEMENTS.tag}-${MODE_TAG[mode]}-${ELEMENTS.dateTag}`;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error(`bad run id "${id}"`);
  return id;
}

