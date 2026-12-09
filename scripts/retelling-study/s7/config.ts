/**
 * S7 constants. Everything here is fixed by research/retelling-study/PREREGISTRATION.md and PROTOCOL.md section 9 (frozen 2026-12-07),
 * or is a recorded analysis seed. No database, no data.
 */
import path from 'path';

/** PROTOCOL 9: 95% bootstrap intervals, resampling people, 2,000 resamples. */
export const BOOTSTRAP_RESAMPLES = 2000;
/** Recorded seed of every bootstrap (PROTOCOL 9). Each analysis draws its own stream: the seed is salted with the analysis label. A changed seed is a new string. */
export const BOOTSTRAP_SEED = 'rt-s7-bootstrap-v1';

/** PREREGISTRATION C1: non-inferiority margin, consistency NDE minus BACKSTORY, in proportion units (-5 percentage points). */
export const MARGIN_C1 = -0.05;
/** PREREGISTRATION C2: non-inferiority margin, confirmed-contradiction rate NDE minus BACKSTORY (+1 percentage point). */
export const MARGIN_C2 = 0.01;

/** PROTOCOL 9 and PREREGISTRATION: the published ordinary-memory reference (Wardell et al. 2025). A reference point, not a matched control. */
export const WARDELL_REFERENCE = {
  consistent: 0.336,
  contradictory: 0.014,
  citation: 'Wardell et al. 2025, Behavior Research Methods',
  note: 'written everyday memories, two weeks old, retold eight weeks apart: a reference point, not a matched control',
} as const;

/** PROTOCOL 12: the label every results page carries. */
export const REPORT_LABEL = 'hand-checked, not peer-reviewed';

/** Days per year used for "years between tellings". */
export const DAYS_PER_YEAR = 365.25;

/** Default output folder: scripts/retelling-study/out/s7 (gitignored). */
export const DEFAULT_S7_OUT = path.resolve(__dirname, '..', 'out', 's7');

/** research/retelling-study, where the frozen plan lives. */
export const RESEARCH_DIR = path.resolve(__dirname, '..', '..', '..', 'research', 'retelling-study');

/** The frozen-plan commit written at the top of PROTOCOL.md and PREREGISTRATION.md (a test checks both files still say so). */
export const FROZEN_PLAN_COMMIT = '39b9d9a4f95151ed33d07bfadb3526a28a5025bc';

/** PROTOCOL 11 (aggregates only): any reported cell, group or relation with fewer people than this is not shown. */
export const MIN_PEOPLE = 5;
/** A bootstrap interval is shown only when at least this share of the resamples gave a defined statistic (1,900 of 2,000). */
export const MIN_VALID_RESAMPLE_SHARE = 0.95;
