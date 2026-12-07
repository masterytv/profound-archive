/**
 * Frozen constants of the Retelling Study. ONE place; every value cites the protocol section that
 * fixes it (research/retelling-study/PROTOCOL.md). Changing a value after the freeze needs a dated
 * entry in PROTOCOL.md section 13.
 *
 * No model ids live here or anywhere else in the code: models come from RT_MODEL_SEGMENT and
 * RT_MODEL_ALIGN (lib/env.ts).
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

/** PROTOCOL section 4.2: duplicate recordings. Jaccard on word 8-gram sets. */
export const DUP_NGRAM = 8;
export const DUP_JACCARD_THRESHOLD = 0.5;
/** PROTOCOL section 4.2: pairs written for the by-hand check of the threshold, each side of it. */
export const DUP_BORDERLINE_PER_SIDE = 15;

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
