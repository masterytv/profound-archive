/**
 * Builds the data of the section 8a pilot marking page (S6). READ-ONLY on the database (the guarded client: select only) and no model call.
 * Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/s6/build-pilot-marking.ts [options]
 *
 * Reads the completed pilot runs (defaults in pilot-config.ts DEFAULT_RUNS), draws the marking sample with fixed seeds and writes, under
 * scripts/retelling-study/out/pilot-marking/ (gitignored: it holds transcript text, quotes, titles, person codes and the answer key):
 *
 *   items.json         the page data: the S2 spans, the S3 details and the blind S4 items (NO AI code of an S4 item appears in it)
 *   items-after.json   the contradiction review and the recall rulings (they show AI answers); the page fetches it only after the marker
 *                      has answered every blind item they were given
 *   transcripts.json   the readable transcripts of the videos of the S4 items (so a marker can check coverage); --no-transcripts omits it
 *   key.json           the answer key: AI answers for the blind items, sampling metadata, target ids, the S4 allocation. Never publish it.
 *
 * Sample definitions (also in the README):
 *   s2_span     60 spans drawn at random from EVERY span (any speaker, any type) of the tellings in the plan of the S3 run, spans made with the
 *               span rule the run recorded (tiled-v1; s3/stage.ts spansOfTelling), rows of each telling's final S2 attempt.
 *   s3_detail   100 details drawn at random from the VALID detail rows (row_kind 'detail', valid = true) of the final attempt of each telling in
 *               the S3 run, whatever the origin (VOLUNTEERED, SPECIFIC_Q, INTERVIEWER, UNCLEAR). Telling-code rows (MEANING, CERTAINTY,
 *               TEMPLATE_TERM, SET_PIECE) are not details and are left out.
 *   s4_change_blind  150 valid change-coded rows of the final attempt of each pair of the primary S4 run (check_role primary), allocated
 *               across the seven codes: each code first gets min(count, 10), the rest is shared in proportion to what is left of each code.
 *   s4_contradiction_review  EVERY valid CONTRADICTORY row of that run. An align-v3 composed run instead: EVERY step-2 / step-3
 *               CONTRADICTORY it recorded (params.v3.review), with step 4's answer and the code it left on the card, whatever step 4 made
 *               of it; target_id 'v3cx:<detail a>:<detail b>' (s4/v3-review.ts), target_table null, so the ruling survives a re-compose.
 *   recall_ruling  every disagreement of the recall check (s4/recall.ts compareRecall): a different same-event verdict, a CONTRADICTORY of
 *               the recall model that the primary run lacks, a CONTRADICTORY of the primary run that the recall model lacks.
 *   second checker: a seeded 20% (rounded up) of each kind, flagged `second_checker` in the items.
 *
 * An align-v4 composed run (research/retelling-study/S4-LOOKUP-DESIGN.md section 3) changes the S4 parts only:
 *   s4_change_blind  drawn from HEADS only (a repeat row, error 'repeat_of:<head>', shares its head's answer), same allocation rule, seed
 *               S4_V4_SEED; one_sided is set from the AI code (not from a missing detail id); a side that is a supplementary detail (the other
 *               telling's verified passage, an rt_details row of the look-up run) shows that passage with its context and no model line, and the
 *               key flags the item `supplementary`. With --arm-e-run, the key holds arm E's answer for exactly the same detail pair, or why the
 *               mark cannot score arm E.
 *   enrich checks   100 head lines (seed rt-mark8a-enrich-v1) and 100 same_as links (seed rt-mark8a-sameas-v1) of the chain's enrich run, in
 *               enrich-checks.json (with each telling's experiencer-only text) and in key.json as s3_detail items with `check`; not on the page.
 *   recall_ruling  optional (the recall check runs after Gate 3, PROTOCOL §13 2026-12-10). --recall-run names the recall chain's base: every
 *               head where exactly one of the two look-ups said contradicts (raw head answers, target
 *               'v4rc:<recall look-up run>:<pair>:<head detail id>'), and every same-event verdict that differs. Without it: no recall
 *               items and the report says "recall: not run". Added later, the same build is rebuilt with --recall-run (and --arm-e-run): the
 *               build id leaves both out, every other item comes out identical, and main writes over the files in place only when the new
 *               build just appends recall rulings (isRecallAppend); marks already made keep their build id.
 *
 * Deterministic: the same database state gives byte-identical files (no timestamps; build_id is a hash of the seeds, runs and target ids;
 * align-v4: without the recall check and arm E).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { ALIGN_ORDER_SEED, DETAIL_RULE_REASSIGN, S4V4, SPAN_RULE_TILED, detailSegmentRuleOfRun, spanRuleOfRun } from '../lib/config';
import { fetchRun, type EngineCtx, type RunRow } from '../lib/engine';
import { canonicalJson, compareStr, sha256Hex } from '../lib/hash';
import { assertNotElementsRun, chunk } from '../lib/stage-common';
import { readSnapshot, fetchVerifiedTranscripts, type SnapshotRow } from '../lib/snapshot';
import { createRtServiceClient, selectAllKeyset, type Db } from '../lib/supabase';
import type { TimestampedSegment } from '../../book-tally/lib/transcript';
import { readS2SegmentsFor, spansOfTelling } from '../s3/stage';
import type { StoredSegment } from '../s2/logic';
import { compareRecall, primaryRowsForRecall, type AlignRowLite } from '../s4/recall';
import { assertComposedIfV3, isV4Run, resolveV4Run, reviewTargetId, v3ReviewOf, v4SupplementaryOf } from '../s4/v3-review';
import { chainStateV4, inSessionLinesV4, readV4RecallComparison, type V4Chain } from '../s4/v4-stage';
import { REPEAT_PREFIX, headsOf } from '../s4/v4-logic';
import type { StoredReviewItem } from '../s4/v3-logic';
import { pairStates, judgementOf, type PairVerdict } from '../s4/flow';
import { assignmentSwapped, storedCode, storedSubtype, type ChangeCode, type ModelCode, type SimilarSubtype } from '../s4/logic';
import {
  AFTER_BLIND_KINDS, CODEBOOK, COLLECTION, DEFAULT_RUNS, ENRICH_CHECK_QUESTIONS, FORMAT, KEY_FORMAT, SAMPLE_ID, SAMPLE_SIZES, S4_MIN_PER_CODE, S4_V4_SEED, SEEDS, SECOND_CHECKER_SHARE, SHOWN_AI_ANSWER, TARGET_TABLE,
  type EnrichCheck, type Kind,
} from './pilot-config';
import { allocateStrata, rankSample, secondCheckerIds, shuffled, type Allocation } from './sampling';
import { buildView, captionIndex, makeTimeCoder, quoteContext, spanText, transcriptMarks, type CaptionIndex, type QuoteContext, type SpanText, type TextView } from './text-view';
import { OUT_DIR as RT_OUT_DIR } from '../s1/load';

export const PILOT_MARKING_DIR = path.join(RT_OUT_DIR, 'pilot-marking');

const OPTIONS: Record<string, OptDef> = {
  's2-run': { type: 'string', help: `the S2 run (default ${DEFAULT_RUNS.s2})` },
  's3-run': { type: 'string', help: `the S3 re-parse run, span rule tiled-v1, detail rule reassign-v1 (default ${DEFAULT_RUNS.s3})` },
  's4-run': { type: 'string', help: `the primary S4 run (default ${DEFAULT_RUNS.s4})` },
  'recall-run': { type: 'string', help: `the S4 recall-check run (default ${DEFAULT_RUNS.recall}); for an align-v4 --s4-run: the recall chain's base (optional; leave it out until the recall check has run, then build again with it to append its rulings)` },
  'arm-e-run': { type: 'string', help: 'align-v4 only: the arm E composed run (<base>-e1); the key then holds arm E\'s answer for each blind item it can be scored on' },
  'out-dir': { type: 'string', help: `output folder (default ${PILOT_MARKING_DIR}; keep it under out/, which is gitignored)` },
  'no-blind-links': { type: 'boolean', help: 'leave the time codes and "Listen" links off the blind S4 items (they are on by default at the owner\'s request; the YouTube page shows the upload date, which reveals which telling is earlier, and the page asks the marker not to look at it)' },
  'previous': { type: 'string', help: 'folder holding the files of an earlier build to compare the sample with (default: the output folder)' },
  'allow-new-sample': { type: 'boolean', help: 'write even when the sampled items differ from the earlier files (without it the build refuses: the sample is fixed once published)' },
  'no-transcripts': { type: 'boolean', help: 'do not write transcripts.json (the page then offers no full-transcript view)' },
  'only-pairs': { type: 'string', help: 'calibration builds only: comma-separated pair ids; the S4 blind sample and the contradiction review come from these pairs only (keep --out-dir separate; never published)' },
  's2-size': { type: 'string', help: `S2 sample size (default ${SAMPLE_SIZES.s2}; 0 for a calibration build)` },
  's3-size': { type: 'string', help: `S3 sample size (default ${SAMPLE_SIZES.s3}; 0 for a calibration build)` },
  's4-size': { type: 'string', help: `S4 blind sample size (default ${SAMPLE_SIZES.s4})` },
  'dry-run': { type: 'boolean', help: 'read and sample, print the counts, write no file' },
  'carry-marks-from': { type: 'string', help: 'folder holding an earlier build whose marks of --carry-kinds stay valid on this one (the page shows them and the import accepts them); refused unless every item of those kinds is byte-identical in items.json and key.json' },
  'carry-kinds': { type: 'string', help: 'comma-separated kinds whose marks carry over from --carry-marks-from (e.g. s2_span); blind kinds only' },
};

// ---- rows as read -----------------------------------------------------------------------------------------------------------

interface DetailRow {
  id: number; video_id: string; attempt: number; seq: number; row_kind: string; segment_id: number | null; segment_type: 'NDE' | 'BACKSTORY' | null; origin: string | null;
  telling_code: string | null; detail_text: string | null; quote: string | null; quote_verified: boolean; quote_norm_offset: number | null; valid: boolean; error: string | null;
}
const DETAIL_COLS = 'id, video_id, attempt, seq, row_kind, segment_id, segment_type, origin, telling_code, detail_text, quote, quote_verified, quote_norm_offset, valid, error';

interface AlignRow extends AlignRowLite {
  id: number; person_code: string; pair_kind: string; video_id_a: string; video_id_b: string; story_part: string | null; covered: boolean | null;
  similar_subtype: SimilarSubtype | null; quote_a: string | null; quote_b: string | null; quote_a_norm_offset: number | null; quote_b_norm_offset: number | null;
}
const ALIGN_COLS = 'id, pair_id, person_code, pair_kind, video_id_a, video_id_b, attempt, detail_id_a, detail_id_b, story_part, covered, change_code, similar_subtype, quote_a, quote_b, quote_a_norm_offset, quote_b_norm_offset, valid, error';

async function loadRun(db: Db, id: string, stage: 'S2' | 'S3' | 'S4'): Promise<RunRow> {
  const run = await fetchRun(db, id);
  if (!run) throw new CliError(`run ${id} is not recorded in rt_runs`);
  if (run.stage !== stage) throw new CliError(`run ${id} is stage ${run.stage}, not ${stage}`);
  if (run.status !== 'completed') throw new CliError(`run ${id} has status "${run.status}", not "completed"`);
  assertNotElementsRun(run, 'pilot marking');
  return run;
}

/** Rows of the highest attempt of each group (a telling, or a pair). */
function finalAttempt<T extends { attempt: number }>(rows: readonly T[], groupOf: (r: T) => string): T[] {
  const top = new Map<string, number>();
  for (const r of rows) top.set(groupOf(r), Math.max(top.get(groupOf(r)) ?? 0, r.attempt));
  return rows.filter((r) => r.attempt === top.get(groupOf(r)));
}

// ---- output shapes (page data) ----------------------------------------------------------------------------------------------

export interface Ctx { before: string; quote: string; after: string; located: boolean }
const ctxOf = (c: QuoteContext): Ctx => ({ before: c.before, quote: c.quote, after: c.after, located: c.located });

export interface Side {
  present: boolean;
  video_id: string;
  /** whether the video has caption times at all (absent: time codes are switched off for this card) */
  has_times?: boolean;
  detail_text?: string;
  origin?: string | null;
  event?: string | null;
  ctx?: Ctx;
  listen_t?: number | null;
  /** align-v4: this side is a supplementary detail; detail_text is then the verified passage itself (no model line) */
  supplementary?: boolean;
}

export interface BuildOptions {
  s2RunId?: string; s3RunId?: string; s4RunId?: string; recallRunId?: string;
  /** align-v4: the arm E composed run */
  armERunId?: string;
  sizes?: { s2: number; s3: number; s4: number };
  minPerCode?: number;
  withTranscripts?: boolean;
  /** Calibration builds only: restrict the S4 blind pool and the contradiction review to these pairs (default: every pair of the run). */
  pairIds?: readonly string[];
  /** false: the blind S4 items carry no time codes or listen links. Default true (the owner asked for a time code on every item; the page asks the marker not to look at the YouTube upload date). */
  blindLinks?: boolean;
}

export interface BuildResult {
  items: Record<string, unknown>;
  itemsAfter: Record<string, unknown>;
  transcripts: Record<string, unknown> | null;
  key: Record<string, unknown>;
  /** align-v4: the enrich checks (the marker's data; null for other runs) */
  enrichChecks: Record<string, unknown> | null;
  report: string[];
}

const CODE_ORDER: readonly ChangeCode[] = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED'];

/** Reads the runs, draws the samples, and returns the page data and the key (no file is written here). */
export async function buildPilotMarking(db: Db, o: BuildOptions = {}): Promise<BuildResult> {
  const ids: { s2: string; s3: string; s4: string; recall: string | null } = { s2: o.s2RunId ?? DEFAULT_RUNS.s2, s3: o.s3RunId ?? DEFAULT_RUNS.s3, s4: o.s4RunId ?? DEFAULT_RUNS.s4, recall: o.recallRunId ?? DEFAULT_RUNS.recall };
  const sizes = o.sizes ?? SAMPLE_SIZES;
  const minPerCode = o.minPerCode ?? S4_MIN_PER_CODE;
  const report: string[] = [];

  // ---- the runs, and what they must agree on
  const s2 = await loadRun(db, ids.s2, 'S2');
  const s3 = await loadRun(db, ids.s3, 'S3');
  const s4 = await resolveV4Run(db, await loadRun(db, ids.s4, 'S4'));
  const v4 = isV4Run(s4);
  // align-v4: the recall check is optional (it runs after Gate 3, PROTOCOL §13 2026-12-10); a later build with --recall-run appends its
  // rulings to the same build (the build id and every other item do not depend on it; see main)
  if (v4 && o.recallRunId === undefined) ids.recall = null;
  if (!v4 && o.armERunId !== undefined) throw new CliError('--arm-e-run goes with an align-v4 composed run only');
  // align-v4: the recall check is a look-up step run compared on raw head answers (below), not a run of rows
  const rc = v4 ? null : await loadRun(db, ids.recall!, 'S4');
  assertComposedIfV3(s4, 's6 pilot marking');
  if (rc) assertComposedIfV3(rc, 's6 pilot marking');
  if (v4 && s4.params.v4.arm === 'e') throw new CliError(`run ${s4.id} is align-v4 arm E (information only): give the primary composed run as --s4-run and this one as --arm-e-run`);
  const v3Review = v3ReviewOf(s4);
  const s3Plan = s3.params.plan as { s2_run_id: string; people: Array<{ person_code: string; videos: string[] }>; reuse?: unknown };
  if (spanRuleOfRun(s3.params) !== SPAN_RULE_TILED) throw new CliError(`S3 run ${s3.id} used span rule ${spanRuleOfRun(s3.params)}, not ${SPAN_RULE_TILED}`);
  if (detailSegmentRuleOfRun(s3.params) !== DETAIL_RULE_REASSIGN) throw new CliError(`S3 run ${s3.id} used detail segment rule ${detailSegmentRuleOfRun(s3.params)}, not ${DETAIL_RULE_REASSIGN}`);
  if (s3Plan.reuse) throw new CliError(`S3 run ${s3.id} reuses rows of another run (long run); the pilot marking expects a pilot run`);
  if (s3Plan.s2_run_id !== s2.id) throw new CliError(`S3 run ${s3.id} read S2 run ${s3Plan.s2_run_id}, not ${s2.id}`);
  const s4Plan = s4.params.plan as { s3_run_id: string; pairs: Array<{ pair_id: string; person_code: string; a: string; b: string; kind: string }> };
  if (s4Plan.s3_run_id !== s3.id) throw new CliError(`S4 run ${s4.id} read S3 run ${s4Plan.s3_run_id}, not ${s3.id}`);
  if (spanRuleOfRun(s4.params) !== SPAN_RULE_TILED) throw new CliError(`S4 run ${s4.id} used span rule ${spanRuleOfRun(s4.params)}, not ${SPAN_RULE_TILED}`);
  const recallParams = rc ? rc.params.recall_check as { primary_run_id: string; pair_ids: string[]; seed?: string } | undefined : undefined;
  if (rc && !recallParams) throw new CliError(`run ${rc.id} is not a recall check (no params.recall_check)`);
  if (rc && recallParams!.primary_run_id !== s4.id) throw new CliError(`recall run ${rc.id} checks ${recallParams!.primary_run_id}, not ${s4.id}`);
  // align-v4: the chain (read-only rebuilds from the completed step runs; no model call)
  const ctx: EngineCtx = { db, makeClient: () => { throw new Error('the marking build makes no model call'); }, log: () => undefined, now: () => new Date(0), sleep: async () => undefined, pollMs: 0 };
  const v4Chain = v4 ? (s4.params.v4.chain as V4Chain) : null;
  const v4Recall = v4 && ids.recall !== null ? await readV4RecallComparison(ctx, ids.recall.replace(/-lookup$/, '')) : null;
  if (v4Recall && v4Recall.chain.recall?.primary_run_id !== s4.id) throw new CliError(`recall chain ${v4Recall.chain.base} checks ${String(v4Recall.chain.recall?.primary_run_id)}, not ${s4.id}`);
  const armE = o.armERunId !== undefined ? await resolveV4Run(db, await loadRun(db, o.armERunId, 'S4')) : null;
  if (armE) {
    if (!isV4Run(armE) || armE.params.v4.step !== 'compose' || armE.params.v4.arm !== 'e') throw new CliError(`run ${armE.id} is not an align-v4 arm E composed run`);
    if ((armE.params.v4.chain as V4Chain).base !== v4Chain!.base) throw new CliError(`arm E run ${armE.id} belongs to chain ${(armE.params.v4.chain as V4Chain).base}, not ${v4Chain!.base}`);
  }
  const snapshotRunId = String(s3.params.snapshot_run_id);
  if (String(s4.params.snapshot_run_id) !== snapshotRunId) throw new CliError('the S3 and S4 runs use different snapshots');
  const orderSeed = String(s4.params.order_seed ?? ALIGN_ORDER_SEED);
  const personOf = new Map<string, string>();
  for (const p of s3Plan.people) for (const v of p.videos) personOf.set(v, p.person_code);
  const videos = [...personOf.keys()].sort(compareStr);
  report.push(`runs: S2 ${s2.id}, S3 ${s3.id}, S4 ${s4.id} (${s4.model ?? 'model not recorded'}), recall ${rc ? rc.id : v4Recall ? `chain ${v4Recall.chain.base} (align-v4 look-up)` : 'not run'}; snapshot ${snapshotRunId}; ${videos.length} tellings of ${s3Plan.people.length} people${armE ? `; arm E ${armE.id}` : ''}`);
  // align-v4: steps answered in session (PROTOCOL §13 2026-12-11) are named in the report and in key.align_v4.answered_in_session
  const answeredInSession = v4 ? (s4.params.v4.answered_in_session as Record<string, { run: string; model: string | null }> | undefined) ?? null : null;
  if (answeredInSession) report.push(...inSessionLinesV4(s4.params).map((l) => l.trim()));

  // ---- transcripts (verified against the frozen hashes, as every stage does), views and caption times
  const snapshot = await readSnapshot(db, snapshotRunId);
  const snapById = new Map(snapshot.map((r) => [r.video_id, r]));
  const rowsOf = (vs: readonly string[]): SnapshotRow[] => vs.map((v) => { const r = snapById.get(v); if (!r) throw new CliError(`video ${v} is not in snapshot ${snapshotRunId}`); return r; });
  const views = new Map<string, TextView>();
  const captions = new Map<string, CaptionIndex | null>();
  for (const page of chunk(videos, 20)) {
    for await (const ts of fetchVerifiedTranscripts(db, rowsOf(page), { pageSize: 20, withTimestamps: true })) {
      for (const t of ts) {
        views.set(t.videoId, buildView(t.text));
        captions.set(t.videoId, captionIndex(t.timestamped as TimestampedSegment[] | null | undefined));
      }
    }
  }
  const missingText = videos.filter((v) => !views.has(v));
  if (missingText.length) throw new CliError(`no transcript returned for ${missingText.length} video(s), e.g. ${missingText.slice(0, 3).join(', ')}`);
  const view = (v: string): TextView => views.get(v)!;
  const { hasTimes, timeAt, timeFields, endAt } = makeTimeCoder(view, captions);
  const normalizedFormVideos = [...views].filter(([, w]) => w.form === 'normalized').map(([v]) => v);
  if (normalizedFormVideos.length) report.push(`NOTE: ${normalizedFormVideos.length} video(s) are shown in normalised form (their original words could not be mapped one-to-one onto the normalised transcript)`);
  const noCaptions = videos.filter((v) => !captions.get(v));
  report.push(`caption times: ${videos.length - noCaptions.length} of ${videos.length} videos have timestamped captions${noCaptions.length ? `; no "Listen" link for ${noCaptions.length}` : ''}`);

  // ---- S2 spans
  const segRows = await readS2SegmentsFor(db, { s2_run_id: s2.id }, videos);
  const eventOfSegment = new Map<number, string | null>();
  for (const rows of segRows.values()) for (const r of rows) eventOfSegment.set(r.id, r.event_id);
  interface SpanCand { id: number; video_id: string; seq: number; speaker: string; segment_type: string; start: number; endExcl: number }
  const spanPool: SpanCand[] = [];
  for (const v of videos) {
    const rows: StoredSegment[] = segRows.get(v) ?? [];
    const text = view(v).normalized;
    for (const s of spansOfTelling(rows, SPAN_RULE_TILED, text)) spanPool.push({ id: s.id, video_id: v, seq: s.seq, speaker: s.speaker, segment_type: s.segment_type, start: s.start, endExcl: s.endExcl });
  }
  const s2Pick = rankSample(spanPool, (s) => String(s.id), SEEDS.s2, sizes.s2);
  report.push(`S2: pool ${spanPool.length} spans, sampled ${s2Pick.length} (seed ${SEEDS.s2})`);

  // ---- S3 details
  const detailRows: DetailRow[] = [];
  for (const ids2 of chunk(videos, 50)) detailRows.push(...await selectAllKeyset<DetailRow & Record<string, unknown>>(db, 'rt_details', DETAIL_COLS, 'id', (q) => q.eq('run_id', s3.id).in('video_id', ids2)));
  const detailPool = finalAttempt(detailRows, (r) => r.video_id).filter((r) => r.row_kind === 'detail' && r.valid && r.telling_code === null && r.detail_text !== null && r.quote !== null && r.segment_type !== null);
  const s3Pick = rankSample(detailPool, (d) => String(d.id), SEEDS.s3, sizes.s3);
  report.push(`S3: pool ${detailPool.length} valid detail rows (origins: ${countBy(detailPool, (d) => d.origin ?? 'none')}), sampled ${s3Pick.length} (seed ${SEEDS.s3})`);

  // ---- S4 primary rows
  const alignRows = await selectAllKeyset<AlignRow & Record<string, unknown>>(db, 'rt_alignments', ALIGN_COLS, 'id', (q) => q.eq('run_id', s4.id).eq('check_role', 'primary'));
  const aTop = finalAttempt(alignRows, (r) => r.pair_id);
  const isCoded = (r: AlignRow) => r.valid && r.change_code !== null && judgementOf(r.error ?? null) === null;
  // align-v4: heads only (a repeat row shares its head's answer, so at most one row per repeat group is drawn)
  const isRepeat = (r: AlignRow) => (r.error ?? '').startsWith(REPEAT_PREFIX);
  const onlyPairs = o.pairIds && o.pairIds.length ? new Set(o.pairIds) : null;
  if (onlyPairs) { const known = new Set(aTop.map((r) => r.pair_id)); const missing = [...onlyPairs].filter((p) => !known.has(p)); if (missing.length) throw new Error(`--only-pairs: not pairs of S4 run ${s4.id}: ${missing.join(', ')}`); }
  const inPairs = (pair: string) => onlyPairs === null || onlyPairs.has(pair);
  const codedPool = aTop.filter((r) => isCoded(r) && !(v4 && isRepeat(r)) && inPairs(r.pair_id));
  if (onlyPairs) report.push(`calibration build: S4 items limited to ${onlyPairs.size} pair(s)`);
  if (v4) report.push(`S4 align-v4: ${aTop.filter((r) => isCoded(r) && isRepeat(r)).length} valid repeat rows left out of the blind pool (heads only)`);
  const s4Seed = v4 ? S4_V4_SEED : SEEDS.s4;
  const counts: Record<string, number> = Object.fromEntries(CODE_ORDER.map((c) => [c, 0]));
  for (const r of codedPool) counts[r.change_code!] = (counts[r.change_code!] ?? 0) + 1;
  const alloc: Allocation = allocateStrata(counts, sizes.s4, minPerCode, CODE_ORDER);
  const s4Pick: AlignRow[] = [];
  for (const c of CODE_ORDER) s4Pick.push(...rankSample(codedPool.filter((r) => r.change_code === c), (r) => String(r.id), s4Seed, alloc.take[c]));
  const contradictions = codedPool.filter((r) => r.change_code === 'CONTRADICTORY').sort((a, b) => a.id - b.id);
  // align-v3: the review is every step-2 / step-3 CONTRADICTORY the composed run recorded, not the composed rows' CONTRADICTORY
  const v3Items: StoredReviewItem[] = v3Review === null ? [] : [...v3Review].filter((x) => inPairs(x.pair_id)).sort((x, y) => x.detail_id_a - y.detail_id_a || x.detail_id_b - y.detail_id_b);
  if (v3Review !== null) report.push(`S4 align-v3 review items: ${v3Items.length} (step 4 left CONTRADICTORY ${v3Items.filter((x) => x.result === 'CONTRADICTORY').length}, SIMILAR ${v3Items.filter((x) => x.result === 'SIMILAR').length}, CONSISTENT ${v3Items.filter((x) => x.result === 'CONSISTENT').length}, unpaired ${v3Items.filter((x) => x.result === 'UNPAIRED').length})`);
  report.push(`S4: pool ${codedPool.length} valid coded rows in ${new Set(codedPool.map((r) => r.pair_id)).size} pairs; counts ${CODE_ORDER.map((c) => `${c} ${counts[c]}`).join(', ')}`);
  report.push(`S4 allocation (k=${minPerCode}, total ${sizes.s4}): ${CODE_ORDER.map((c) => `${c} ${alloc.take[c]}`).join(', ')}; allocated ${alloc.allocated}; CONTRADICTORY for review: ${v3Review === null ? contradictions.length : v3Items.length}`);

  // ---- recall disagreements
  const pairIds = [...(recallParams?.pair_ids ?? v4Recall?.chain.recall!.pair_ids ?? [])].sort(compareStr);
  const recallAll: AlignRow[] = [];
  if (rc) for (const ids2 of chunk(pairIds, 50)) recallAll.push(...await selectAllKeyset<AlignRow & Record<string, unknown>>(db, 'rt_alignments', ALIGN_COLS, 'id', (q) => q.eq('run_id', rc.id).eq('check_role', 'recall_check').in('pair_id', ids2)));
  // an align-v3 primary is compared on its step-2 / step-3 view: the recall check has no step 4 (s4/recall.ts primaryRowsForRecall)
  const primaryOfPairs = rc ? primaryRowsForRecall(s4, alignRows.filter((r) => pairIds.includes(r.pair_id))) : [];
  const cmp = rc ? compareRecall(pairIds, primaryOfPairs, recallAll) : null;
  if (cmp) report.push(`recall: ${cmp.pairs} pairs; CONTRADICTORY by both ${cmp.both}; recall only ${cmp.recallOnly.length}; primary only ${cmp.primaryOnly.length}; same-event verdict differs ${cmp.sameEventDiffs.length}; pairs without a valid answer: primary ${cmp.pairsWithoutAnswer.primary.length}, recall ${cmp.pairsWithoutAnswer.recall.length}`);
  else if (v4Recall) report.push(...v4Recall.lines);
  else report.push(V4_RECALL_NOT_RUN);

  // ---- details behind the S4 rows (the S3 rows the alignments name)
  const need = new Set<number>();
  for (const r of [...s4Pick, ...(v3Review === null ? contradictions : [])]) { if (r.detail_id_a !== null) need.add(r.detail_id_a); if (r.detail_id_b !== null) need.add(r.detail_id_b); }
  for (const it of v3Items) { need.add(it.detail_id_a); need.add(it.detail_id_b); }
  if (cmp) for (const d of [...cmp.recallOnly, ...cmp.primaryOnly]) { need.add(d.detail_id_a); need.add(d.detail_id_b); }
  if (v4Recall) for (const d of v4Recall.comparison.contradictsDiscordant) need.add(d.head_id);
  // align-v4: the supplementary details are rows of the composed run's look-up run, not of the S3 run
  const suppIds = new Set(v4SupplementaryOf(s4) ?? []);
  const lookupRunId = v4 ? String(s4.params.v4.step_runs?.lookup ?? '') : '';
  const detailById = new Map<number, DetailRow>();
  for (const [runOfRows, wanted] of [[s3.id, [...need].filter((i) => !suppIds.has(i))], [lookupRunId, [...need].filter((i) => suppIds.has(i))]] as const) {
    for (const idc of chunk([...wanted].sort((a, b) => a - b), 100)) {
      for (const r of await selectAllKeyset<DetailRow & Record<string, unknown>>(db, 'rt_details', DETAIL_COLS, 'id', (q) => q.eq('run_id', runOfRows).in('id', idc))) detailById.set(r.id, r);
    }
  }
  const missingDetails = [...need].filter((i) => !detailById.has(i));
  if (missingDetails.length) throw new CliError(`${missingDetails.length} detail row(s) named by S4 rows are not in S3 run ${s3.id}${v4 ? ` (or, supplementary, in look-up run ${lookupRunId})` : ''}, e.g. ${missingDetails.slice(0, 5).join(', ')}`);

  const eventOfDetail = (d: DetailRow): string | null => (d.segment_id !== null ? eventOfSegment.get(d.segment_id) ?? null : null);
  const side = (video_id: string, detailId: number | null, links = true, withEvent = true): Side => {
    if (detailId === null) return { present: false, video_id };
    const d = detailById.get(detailId)!;
    const q = quoteContext(view(video_id), d.quote, d.quote_norm_offset, 60);
    // align-v4 supplementary side: the verified passage with its context; no model line (design section 3: the card does not show the model's framing)
    if (suppIds.has(detailId)) return { present: true, video_id, supplementary: true, detail_text: d.quote ?? '', origin: null, ...(withEvent ? { event: eventOfDetail(d) } : {}), ctx: ctxOf(q), ...(links ? { has_times: hasTimes(video_id), ...timeFields(timeAt(video_id, q.tokFrom)) } : {}) };
    return { present: true, video_id, detail_text: d.detail_text ?? '', origin: d.origin, ...(withEvent ? { event: eventOfDetail(d) } : {}), ctx: ctxOf(q), ...(links ? { has_times: hasTimes(video_id), ...timeFields(timeAt(video_id, q.tokFrom)) } : {}) };
  };

  // ---- assemble
  type Item = Record<string, unknown> & { ref: string; kind: Kind };
  const keyItems: Record<string, Record<string, unknown>> = {};
  const mk = (kind: Kind, ref: string, targetId: string, targetTable: string | null, extraItem: Record<string, unknown>, extraKey: Record<string, unknown>, ai: Record<string, unknown> | null): Item => {
    if (keyItems[ref]) throw new Error(`duplicate ref ${ref}`);
    keyItems[ref] = { kind, target_table: targetTable, target_id: targetId, sample_id: SAMPLE_ID[kind], shown_ai_answer: SHOWN_AI_ANSWER[kind], ...(ai ? { ai } : {}), ...extraKey };
    return { ref, kind, target_id: targetId, ...extraItem };
  };

  const s2Items = s2Pick.map((sp): Item => {
    const v = view(sp.video_id), t: SpanText = spanText(v, sp.start, sp.endExcl);
    const sn = snapById.get(sp.video_id)!;
    const t0 = timeAt(sp.video_id, t.tokFrom), t1 = endAt(sp.video_id, t, t0);
    return mk('s2_span', `s2-${sp.id}`, String(sp.id), TARGET_TABLE.s2_span, {
      video_id: sp.video_id, title: sn.title, channel: sn.channel_name, has_times: hasTimes(sp.video_id), ...timeFields(t0), listen_end: t1 ? t1.t : null, ...(t1?.approx ? { end_approx: true } : {}),
      ai: { speaker: sp.speaker, segment_type: sp.segment_type },
      span: { words: t.words, head: t.head, gap_words: t.gapWords, tail: t.tail, before: t.before, after: t.after },
    }, { video_id: sp.video_id, person_code: personOf.get(sp.video_id), seq: sp.seq }, { speaker: sp.speaker, segment_type: sp.segment_type });
  });

  const s3Items = s3Pick.map((d): Item => {
    const q = quoteContext(view(d.video_id), d.quote, d.quote_norm_offset, 60);
    const sn = snapById.get(d.video_id)!;
    return mk('s3_detail', `s3-${d.id}`, String(d.id), TARGET_TABLE.s3_detail, {
      video_id: d.video_id, title: sn.title, channel: sn.channel_name, has_times: hasTimes(d.video_id), ...timeFields(timeAt(d.video_id, q.tokFrom)),
      detail_text: d.detail_text, ctx: ctxOf(q), ai: { origin: d.origin, segment_type: d.segment_type },
    }, { video_id: d.video_id, person_code: personOf.get(d.video_id), seq: d.seq, quote_located: q.located }, { origin: d.origin, segment_type: d.segment_type });
  });

  /** The A and B of the model's view of a stored row (a = earlier): A is the later telling when the pair's coin says swapped. */
  const modelSides = (r: AlignRow, links = true, blind = false) => {
    const swapped = assignmentSwapped(orderSeed, r.pair_id);
    const [va, da, vb, db2] = swapped ? [r.video_id_b, r.detail_id_b, r.video_id_a, r.detail_id_a] : [r.video_id_a, r.detail_id_a, r.video_id_b, r.detail_id_b];
    return { swapped, a: side(va, da, links, !blind), b: side(vb, db2, links, !blind) };   // blind: no event id either (a free-text slug could name the story part)
  };
  const aiOf = (r: AlignRow, swapped: boolean) => {
    const code = r.change_code as ChangeCode;
    const codeAb: ModelCode | ChangeCode = code === 'OMITTED' ? (swapped ? 'ONLY_B' : 'ONLY_A') : code === 'NEW' ? (swapped ? 'ONLY_A' : 'ONLY_B') : code;
    return { code, subtype: r.similar_subtype, code_ab: codeAb, subtype_ab: storedSubtype(r.similar_subtype, swapped) };
  };

  /** One align-v3 review card: the step-2 / step-3 CONTRADICTORY, with step 4's answer and the code it left (model labelling on the card). */
  function v3ReviewCard(it: StoredReviewItem): Item {
    const pr = s4Plan.pairs.find((p) => p.pair_id === it.pair_id);
    if (!pr) throw new Error(`review item of pair ${it.pair_id} is not in the plan of S4 run ${s4.id}`);
    const r = { pair_id: it.pair_id, video_id_a: pr.a, video_id_b: pr.b, detail_id_a: it.detail_id_a, detail_id_b: it.detail_id_b } as AlignRow;
    const m = modelSides(r);
    const step4 = { answer: it.contra, result: it.result, result_subtype_ab: storedSubtype(it.result_subtype, m.swapped) };
    const blind = s4Pick.find((x) => x.detail_id_a === it.detail_id_a && x.detail_id_b === it.detail_id_b);
    return mk('s4_contradiction_review', `rv-v3-${it.detail_id_a}-${it.detail_id_b}`, reviewTargetId(it.detail_id_a, it.detail_id_b), null, {
      story_part: it.story_part, a: m.a, b: m.b, ai: { code: 'CONTRADICTORY' }, step4,
    }, {
      pair_id: it.pair_id, person_code: pr.person_code, pair_kind: pr.kind, swapped: m.swapped, order_seed: orderSeed, video_id_a: pr.a, video_id_b: pr.b,
      also_in_blind_sample: blind !== undefined, v3: { source: it.source, step4_answer: it.contra, result: it.result, result_subtype: it.result_subtype },
    }, { code: 'CONTRADICTORY', subtype: null, code_ab: 'CONTRADICTORY', subtype_ab: null, step4_answer: it.contra, step4_result: it.result, step4_result_subtype: it.result_subtype });
  }

  // align-v4 arm E: its answer for exactly the same detail pair (the mark decides it); otherwise the mark cannot score arm E
  const armERows = armE ? finalAttempt(await selectAllKeyset<AlignRow & Record<string, unknown>>(db, 'rt_alignments', ALIGN_COLS, 'id', (q) => q.eq('run_id', armE.id).eq('check_role', 'primary')), (r) => r.pair_id) : [];
  const armEOf = (r: AlignRow): Record<string, unknown> => {
    if (!armE) return {};
    const same = armERows.filter((e) => e.pair_id === r.pair_id && e.detail_id_a === r.detail_id_a && e.detail_id_b === r.detail_id_b);
    const coded = same.find((e) => isCoded(e));
    if (coded) return { arm_e: { code: coded.change_code, subtype: coded.similar_subtype } };
    const touching = armERows.filter((e) => e.pair_id === r.pair_id && ((r.detail_id_a !== null && e.detail_id_a === r.detail_id_a) || (r.detail_id_b !== null && e.detail_id_b === r.detail_id_b)));
    const invalid = [...same, ...touching].find((e) => !isCoded(e));
    return { arm_e: null, arm_e_unscorable: invalid ? `arm E left a detail without a code (${invalid.error ?? 'no code'})` : 'arm E pairs these details differently' };
  };
  const TWO_SIDED: readonly string[] = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY'];
  const s4Items = s4Pick.map((r): Item => {
    const m = modelSides(r, o.blindLinks !== false, true);
    const v4Key = v4 ? { sample_id: s4Seed, supplementary: [r.detail_id_a, r.detail_id_b].some((x) => x !== null && suppIds.has(x)), ...armEOf(r) } : {};
    return mk('s4_change_blind', `s4-${r.id}`, String(r.id), TARGET_TABLE.s4_change_blind, {
      a: m.a, b: m.b,     // no story_part: NDE vs BACKSTORY is the confirmatory contrast and PROTOCOL 13 (2026-12-07, decision 2) hides it from the S4 model
    }, {
      pair_id: r.pair_id, person_code: r.person_code, pair_kind: r.pair_kind, swapped: m.swapped, order_seed: orderSeed, video_id_a: r.video_id_a, video_id_b: r.video_id_b, story_part: r.story_part,
      // align-v4: one_sided comes from the code (design section 3), not from a missing detail id
      one_sided: v4 ? !TWO_SIDED.includes(String(r.change_code)) : r.detail_id_a === null || r.detail_id_b === null, shown_sides: `${m.a.present ? 'a' : ''}${m.b.present ? 'b' : ''}`, ...v4Key,
    }, aiOf(r, m.swapped));
  });

  const reviewItems = v3Review !== null ? v3Items.map((it) => v3ReviewCard(it)) : contradictions.map((r): Item => {
    const m = modelSides(r);
    return mk('s4_contradiction_review', `rv-${r.id}`, String(r.id), TARGET_TABLE.s4_contradiction_review, {
      story_part: r.story_part, a: m.a, b: m.b, ai: { code: 'CONTRADICTORY' },
    }, { pair_id: r.pair_id, person_code: r.person_code, pair_kind: r.pair_kind, swapped: m.swapped, order_seed: orderSeed, video_id_a: r.video_id_a, video_id_b: r.video_id_b, also_in_blind_sample: s4Pick.some((x) => x.id === r.id) }, aiOf(r, m.swapped));
  });

  // recall rulings (stored labelling: earlier telling first; the two models used different A/B coins, so A / B would mislead here)
  const pairInfo = new Map(s4Plan.pairs.map((p) => [p.pair_id, p]));
  const topOf = (rows: readonly AlignRow[]) => finalAttempt(rows, (r) => r.pair_id);
  const primaryTop = topOf(primaryOfPairs), recallTop = topOf(recallAll);
  const verdicts = {
    primary: pairStates(pairIds.map((id) => ({ pair_id: id, person_code: '' })), primaryOfPairs.map((r) => ({ ...r, error: r.error ?? null }))),
    recall: pairStates(pairIds.map((id) => ({ pair_id: id, person_code: '' })), recallAll.map((r) => ({ ...r, error: r.error ?? null }))),
  };
  const answerOf = (rows: readonly AlignRow[], pair: string, a: number, b: number, which: 'primary' | 'recall') => {
    const mine = rows.filter((r) => r.pair_id === pair && r.valid && r.change_code !== null && judgementOf(r.error ?? null) === null);
    const both = mine.find((r) => r.detail_id_a === a && r.detail_id_b === b);
    if (both) return { kind: 'paired', code: both.change_code, subtype: both.similar_subtype, story_part: both.story_part };
    const ra = mine.find((r) => r.detail_id_a === a), rb = mine.find((r) => r.detail_id_b === b);
    if (ra || rb) return { kind: 'split', earlier_code: ra?.change_code ?? null, later_code: rb?.change_code ?? null, paired_with_other: [ra, rb].some((x) => x && x.detail_id_a !== null && x.detail_id_b !== null) };
    return { kind: 'none', same_event: verdicts[which].get(pair)!.verdict as PairVerdict };
  };
  const recallItems: Item[] = [];
  const addDetailRuling = (type: 'recall_only' | 'primary_only', d: { pair_id: string; detail_id_a: number; detail_id_b: number }) => {
    const rows = type === 'recall_only' ? recallTop : primaryTop;
    const row = rows.find((r) => r.pair_id === d.pair_id && r.valid && r.change_code === 'CONTRADICTORY' && r.detail_id_a === d.detail_id_a && r.detail_id_b === d.detail_id_b);
    if (!row) throw new Error(`recall item ${type} ${d.pair_id} ${d.detail_id_a}:${d.detail_id_b}: its CONTRADICTORY row was not found in the final attempt`);
    const pr = pairInfo.get(d.pair_id);
    if (!pr) throw new Error(`recall pair ${d.pair_id} is not in the plan of S4 run ${s4.id}`);
    const primary = answerOf(primaryTop, d.pair_id, d.detail_id_a, d.detail_id_b, 'primary'), recall = answerOf(recallTop, d.pair_id, d.detail_id_a, d.detail_id_b, 'recall');
    // an align-v3 primary's step-2 / step-3 CONTRADICTORY may have no row of its own after step 4: its ruling is keyed by the detail pair
    const v3Primary = v3Review !== null && type === 'primary_only';
    const ref = v3Primary ? `rc-po-v3-${d.detail_id_a}-${d.detail_id_b}` : `rc-${type === 'recall_only' ? 'ro' : 'po'}-${row.id}`;
    recallItems.push(mk('recall_ruling', ref, v3Primary ? reviewTargetId(d.detail_id_a, d.detail_id_b) : String(row.id), v3Primary ? null : TARGET_TABLE.recall_ruling, {
      type, story_part: row.story_part, earlier: side(pr.a, d.detail_id_a), later: side(pr.b, d.detail_id_b), primary, recall,
    }, { type, pair_id: d.pair_id, person_code: pr.person_code, video_id_a: pr.a, video_id_b: pr.b, row_run_id: type === 'recall_only' ? rc!.id : s4.id }, { type, primary, recall }));
  };
  if (cmp) for (const d of cmp.recallOnly) addDetailRuling('recall_only', d);
  if (cmp) for (const d of cmp.primaryOnly) addDetailRuling('primary_only', d);
  // align-v4: a head where exactly one look-up said contradicts (raw head answers); the other telling is searched whole, so it shows no detail
  if (v4Recall) {
    const recallLookup = `${v4Recall.chain.base}-lookup`;
    for (const d of [...v4Recall.comparison.contradictsDiscordant].sort((x, y) => compareStr(x.pair_id, y.pair_id) || x.head_id - y.head_id)) {
      const pr = pairInfo.get(d.pair_id);
      if (!pr) throw new Error(`recall pair ${d.pair_id} is not in the plan of S4 run ${s4.id}`);
      const type = d.recall === 'contradicts' ? 'recall_only' : 'primary_only';
      const earlier = d.telling === 'earlier' ? side(pr.a, d.head_id) : { present: false, video_id: pr.a };
      const later = d.telling === 'later' ? side(pr.b, d.head_id) : { present: false, video_id: pr.b };
      recallItems.push(mk('recall_ruling', `rc-v4-${d.head_id}-${sha256Hex(d.pair_id).slice(0, 8)}`, `v4rc:${recallLookup}:${d.pair_id}:${d.head_id}`, null, {
        type, story_part: null, earlier, later, primary: { kind: 'lookup', answer: d.primary }, recall: { kind: 'lookup', answer: d.recall },
      }, { type, pair_id: d.pair_id, person_code: pr.person_code, video_id_a: pr.a, video_id_b: pr.b, head_id: d.head_id, head_telling: d.telling, row_run_id: recallLookup }, { type, primary: d.primary, recall: d.recall }));
    }
  }
  for (const d of cmp ? cmp.sameEventDiffs : v4Recall?.sameEventDiffs ?? []) {
    const pr = pairInfo.get(d.pair_id);
    if (!pr) throw new Error(`recall pair ${d.pair_id} is not in the plan of S4 run ${s4.id}`);
    const judgement = (rows: readonly AlignRow[]) => rows.find((r) => r.pair_id === d.pair_id && judgementOf(r.error ?? null) !== null && !['not_retried_allowance', 'not_retried_cap', 'no_api_answer'].includes(judgementOf(r.error ?? null)!));
    const ev = (r: AlignRow | undefined) => (r ? {
      earlier: ctxOf(quoteContext(view(pr.a), r.quote_a, r.quote_a_norm_offset, 40)), later: ctxOf(quoteContext(view(pr.b), r.quote_b, r.quote_b_norm_offset, 40)),
    } : null);
    const jp = judgement(primaryTop), jr = judgement(recallTop);
    recallItems.push(mk('recall_ruling', `rc-se-${sha256Hex(d.pair_id).slice(0, 12)}`, `same_event:${d.pair_id}`, null, {
      type: 'same_event', earlier: { present: true, video_id: pr.a, listen_t: null }, later: { present: true, video_id: pr.b, listen_t: null },
      primary: { verdict: d.primary, evidence: ev(jp) }, recall: { verdict: d.recall, evidence: ev(jr) },
    }, { type: 'same_event', pair_id: d.pair_id, person_code: pr.person_code, video_id_a: pr.a, video_id_b: pr.b }, { type: 'same_event', primary: d.primary, recall: d.recall }));
  }

  // ---- order, second checker, numbering
  const finish = (kind: Kind, list: Item[]): Item[] => {
    const second = secondCheckerIds(list.map((x) => x.ref), SEEDS.second, kind);
    return shuffled(list, (x) => x.ref, `${SEEDS.order}:${kind}`).map((x, i) => {
      keyItems[x.ref].n = i + 1;
      keyItems[x.ref].second_checker = second.has(x.ref);
      return { ...x, n: i + 1, second_checker: second.has(x.ref) };
    });
  };
  const s2F = finish('s2_span', s2Items), s3F = finish('s3_detail', s3Items), s4F = finish('s4_change_blind', s4Items);
  const rvF = finish('s4_contradiction_review', reviewItems), rcF = finish('recall_ruling', recallItems);

  // ---- align-v4: the two enrich checks (heads' lines, same_as links), from the chain's enrich answers; s3_detail marks with their own sample_id
  const enrich = v4 ? await enrichCheckItems(ctx, v4Chain!, mk) : null;
  if (enrich) report.push(...enrich.report);
  const finishCheck = (check: EnrichCheck, list: Item[]): Item[] => {
    const second = secondCheckerIds(list.map((x) => x.ref), SEEDS.second, check);
    return shuffled(list, (x) => x.ref, `${SEEDS.order}:${check}`).map((x, i) => {
      keyItems[x.ref].n = i + 1;
      keyItems[x.ref].second_checker = second.has(x.ref);
      return { ...x, n: i + 1, second_checker: second.has(x.ref) };
    });
  };
  const elF = enrich ? finishCheck('enrich_line', enrich.lines) : [], slF = enrich ? finishCheck('enrich_link', enrich.links) : [];

  const v4Ids = v4 ? { s4_seed: s4Seed, enrich_seeds: S4V4.seeds, arm_e: armE?.id ?? null } : null;
  // align-v4: the build id leaves out the recall check and arm E (both optional, both added later by a build that keeps the same id): it
  // names the sample, which never depends on them; their items (recall rulings) and key fields (arm E) are appended
  const buildId = v4Ids
    ? sha256Hex(canonicalJson({ FORMAT, SEEDS, ids: { ...ids, recall: null }, sizes, minPerCode, refs: Object.keys(keyItems).filter((r) => keyItems[r].kind !== 'recall_ruling').sort(compareStr), v4: { s4_seed: v4Ids.s4_seed, enrich_seeds: v4Ids.enrich_seeds } })).slice(0, 16)
    : sha256Hex(canonicalJson({ FORMAT, SEEDS, ids, sizes, minPerCode, refs: Object.keys(keyItems).sort(compareStr) })).slice(0, 16);
  const count = (xs: Item[]) => ({ n: xs.length, n_second: xs.filter((x) => x.second_checker).length });

  // transcripts of the videos behind the items (coverage cannot be judged from two quotes; time codes and a search box on every card)
  let transcripts: Record<string, unknown> | null = null;
  if (o.withTranscripts !== false) {
    const vs = new Set<string>();
    for (const x of [...s2F, ...s3F]) vs.add(String(x.video_id));      // the cards of sections 1 and 2 offer the full transcript too (the owner asked for time codes and a search box everywhere)
    for (const x of [...s4F, ...rvF, ...rcF]) {
      for (const k of ['a', 'b', 'earlier', 'later'] as const) { const s = (x as Record<string, unknown>)[k] as { video_id?: string } | undefined; if (s?.video_id) vs.add(s.video_id); }
    }
    const vsSorted = [...vs].sort(compareStr);
    transcripts = {
      format: FORMAT, build_id: buildId,
      videos: Object.fromEntries(vsSorted.map((v) => [v, view(v).chunks.join(' ')])),
      /** per video: [character offset in that text, second | null] where each paragraph starts (about every 30 seconds; null: no time code) */
      marks: Object.fromEntries(vsSorted.map((v) => [v, transcriptMarks(captions.get(v) ?? null, view(v))])),
    };
  }

  const items = {
    format: FORMAT, build_id: buildId, collection: COLLECTION, seeds: SEEDS, runs: ids, sizes, has_transcripts: transcripts !== null, blind_links: o.blindLinks !== false, recall_pairs: cmp ? cmp.pairs : pairIds.length,
    ...(v4Ids ? { align_v4: v4Ids } : {}),
    sections: {
      s2_span: count(s2F), s3_detail: count(s3F), s4_change_blind: count(s4F),
      s4_contradiction_review: count(rvF), recall_ruling: count(rcF),
    },
    after_blind: { file: 'items-after.json', kinds: AFTER_BLIND_KINDS },
    codebook: CODEBOOK,
    items: [...s2F, ...s3F, ...s4F],
  };
  const itemsAfter = { format: FORMAT, build_id: buildId, items: [...rvF, ...rcF] };
  const key = {
    format: KEY_FORMAT, build_id: buildId, collection: COLLECTION, seeds: SEEDS, runs: ids, snapshot_run_id: snapshotRunId, sizes, second_checker_share: SECOND_CHECKER_SHARE,
    s4_order_seed: orderSeed,
    pools: { s2_spans: spanPool.length, s3_details: detailPool.length, s4_coded_rows: codedPool.length, s4_contradictory: v3Review === null ? contradictions.length : v3Items.length },
    s4_sampling: {
      rule: 'every code gets min(count, k); the remaining slots are shared in proportion to what is left of each code (count - min(count, k)), by largest remainder',
      allocation: alloc,
      weights: Object.fromEntries(CODE_ORDER.map((c) => [c, alloc.take[c] > 0 ? counts[c] / alloc.take[c] : null])),
    },
    recall: cmp
      ? { pairs: cmp.pairs, both: cmp.both, recall_only: cmp.recallOnly.length, primary_only: cmp.primaryOnly.length, same_event_differs: cmp.sameEventDiffs.length, pairs_without_answer: cmp.pairsWithoutAnswer }
      : v4Recall
        ? { align_v4: true, run: true, chain: v4Recall.chain.base, pairs: pairIds.length, heads: v4Recall.comparison.heads, agree: v4Recall.comparison.agree, only_primary: v4Recall.comparison.onlyPrimary, only_recall: v4Recall.comparison.onlyRecall, contradicts_discordant: v4Recall.comparison.contradictsDiscordant.length, same_event_differs: v4Recall.sameEventDiffs.length }
        : { align_v4: true, run: false, note: V4_RECALL_NOT_RUN },
    ...(v4Ids ? {
      align_v4: {
        ...v4Ids, ...(answeredInSession ? { answered_in_session: answeredInSession } : {}), repeats_left_out_of_blind_pool: aTop.filter((r) => isCoded(r) && isRepeat(r)).length,
        blind_supplementary: s4F.filter((x) => keyItems[x.ref].supplementary === true).length,
        arm_e_scorable: armE ? s4F.filter((x) => keyItems[x.ref].arm_e != null).length : null,
        enrich_checks: { lines: elF.length, links: slF.length, pools: enrich!.pools, thresholds: S4V4.checks },
      },
    } : {}),
    items: Object.fromEntries(Object.entries(keyItems).sort(([x], [y]) => compareStr(x, y))),
  };
  report.push(...missingTimeReport({ s2_span: s2F, s3_detail: s3F, s4_change_blind: s4F, s4_contradiction_review: rvF, recall_ruling: rcF }, noCaptions, o.blindLinks !== false));
  report.push(`build_id ${buildId}; items: S2 ${s2F.length}, S3 ${s3F.length}, S4 blind ${s4F.length}, contradiction review ${rvF.length}, recall rulings ${rcF.length}; second checker: ${[s2F, s3F, s4F, rvF, rcF].map((x) => count(x).n_second).join('/')}`);
  if (v4) report.push(`align-v4: blind items with a supplementary side ${(key.align_v4 as { blind_supplementary: number }).blind_supplementary}; enrich checks: lines ${elF.length}, links ${slF.length}${armE ? `; arm E scorable on ${(key.align_v4 as { arm_e_scorable: number }).arm_e_scorable} of ${s4F.length} blind items` : ''}`);
  const enrichChecks = enrich ? {
    format: FORMAT, build_id: buildId, enrich_run: v4Chain!.enrich_run, questions: ENRICH_CHECK_QUESTIONS, answer_field: { verdict: ['yes', 'no', 'cannot_tell'] },
    note: 'Marked before Gate 3 is scored (design section 3). Each item is an s3_detail mark of key.json (its ref); the marker sees the telling\'s whole experiencer-only text (texts).',
    texts: enrich.texts, items: [...elF, ...slF],
  } : null;
  return { items, itemsAfter, transcripts, key, enrichChecks, report };
}

type MkFn = (kind: Kind, ref: string, targetId: string, targetTable: string | null, extraItem: Record<string, unknown>, extraKey: Record<string, unknown>, ai: Record<string, unknown> | null) => Record<string, unknown> & { ref: string; kind: Kind };

/**
 * align-v4 enrich checks (design section 3): 100 heads' lines (seed S4V4.seeds.enrichLines) and 100 same_as links (seed S4V4.seeds.sameAsLinks)
 * of the chain's enrich answers, over every enriched telling. A link is a fact whose same_as names an earlier fact and was used (a link to a
 * failed detail, a correction or an aside made the detail its own head and is not a link). Each item shows the S3 line and quote with its context;
 * texts holds each sampled telling's whole experiencer-only text (the text the enrich model saw).
 */
async function enrichCheckItems(ctx: EngineCtx, chain: V4Chain, mk: MkFn) {
  const st = await chainStateV4(ctx, chain, 'lookup');
  type Cand = { key: string; video: string; make: () => Record<string, unknown> & { ref: string; kind: Kind } };
  const lines: Cand[] = [], links: Cand[] = [];
  const shownOf = new Map<string, string>();
  for (const t of st.tellings) {
    const te = st.enrich.get(t.video)!;
    const side = t.side === 'A' ? t.vp.A : t.vp.B;
    shownOf.set(t.video, side.shown);
    const det = (n: number) => side.placed[n - 1];
    const card = (n: number) => { const d = det(n); return { detail_id: d.id, s3_line: d.text, line: te.info.get(n)!.line, ctx: { before: d.before, quote: d.quote, after: d.after, located: true } }; };
    for (const n of headsOf(te)) {
      const d = det(n);
      lines.push({ key: String(d.id), video: t.video, make: () => mk('s3_detail', `el-${d.id}`, `v4el:${chain.enrich_run}:${d.id}`, null, { check: 'enrich_line', video_id: t.video, ...card(n) }, { check: 'enrich_line', sample_id: S4V4.seeds.enrichLines, video_id: t.video, detail_id: d.id }, { line: te.info.get(n)!.line }) });
    }
    for (const [n, e] of te.info) {
      if (e.kind !== 'fact' || e.sameAs === null || te.head.get(n) === n || !te.head.has(n)) continue;
      const d = det(n), to = det(e.sameAs);
      links.push({ key: `${d.id}:${to.id}`, video: t.video, make: () => mk('s3_detail', `sl-${d.id}-${to.id}`, `v4sl:${chain.enrich_run}:${d.id}:${to.id}`, null, { check: 'enrich_link', video_id: t.video, a: card(e.sameAs!), b: card(n) }, { check: 'enrich_link', sample_id: S4V4.seeds.sameAsLinks, video_id: t.video, detail_id: d.id, same_as_detail_id: to.id }, { line_a: te.info.get(e.sameAs!)!.line, line_b: te.info.get(n)!.line }) });
    }
  }
  const lPick = rankSample(lines, (c) => c.key, S4V4.seeds.enrichLines, S4V4.checks.lines.n);
  const kPick = rankSample(links, (c) => c.key, S4V4.seeds.sameAsLinks, S4V4.checks.links.n);
  const vids = [...new Set([...lPick, ...kPick].map((c) => c.video))].sort(compareStr);
  return {
    lines: lPick.map((c) => c.make()), links: kPick.map((c) => c.make()), pools: { heads: lines.length, links: links.length },
    texts: Object.fromEntries(vids.map((v) => [v, shownOf.get(v)!])),
    report: [`align-v4 enrich checks (enrich run ${chain.enrich_run}): pool ${lines.length} heads, sampled ${lPick.length} (seed ${S4V4.seeds.enrichLines}); pool ${links.length} same_as links, sampled ${kPick.length} (seed ${S4V4.seeds.sameAsLinks})`],
  };
}

/**
 * Per section, how many cards have an exact time code on every text side, an approximate one on at least one (the passage's words were not found in
 * the captions, so the nearest matched caption line before it is used), or none on at least one side (the video has no caption times).
 */
export function missingTimeReport(sections: Record<string, ReadonlyArray<Record<string, unknown>>>, videosWithoutCaptions: readonly string[], blindLinks: boolean, blindKind = 's4_change_blind'): string[] {
  const out: string[] = [`time codes: videos without caption times: ${videosWithoutCaptions.length}${videosWithoutCaptions.length ? ` (${videosWithoutCaptions.join(', ')})` : ''}`];
  for (const [kind, items] of Object.entries(sections)) {
    if (kind === blindKind && !blindLinks) { out.push(`  ${kind}: time codes switched off (--no-blind-links)`); continue; }
    let exact = 0, approx = 0, none = 0, noCaptions = 0;
    for (const i of items) {
      const sides: Array<Record<string, unknown>> = 'span' in i || 'detail_text' in i ? [i] : (['a', 'b', 'earlier', 'later'] as const).map((k) => i[k] as Record<string, unknown> | undefined).filter((x): x is Record<string, unknown> => !!x && (x.present === true) && typeof x.detail_text === 'string');
      const missing = sides.some((x) => x.listen_t === null || x.listen_t === undefined);
      if (missing) { none++; if (sides.some((x) => x.has_times === false)) noCaptions++; }
      else if (sides.some((x) => x.t_approx === true || x.end_approx === true)) approx++;
      else exact++;
    }
    out.push(`  ${kind}: ${items.length} items; time codes exact ${exact}, approximate ${approx}, none ${none}${none ? ` (${noCaptions} in a video without caption times)` : ''}`);
  }
  return out;
}

function countBy<T>(xs: readonly T[], f: (x: T) => string): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(f(x), (m.get(f(x)) ?? 0) + 1);
  return [...m].sort(([a], [b]) => compareStr(a, b)).map(([k, n]) => `${k} ${n}`).join(', ');
}

// ---- the sample is fixed once published --------------------------------------------------------------------------------------

/** ref -> "number|second checker" of every item of a build (items.json and items-after.json). */
export type SampleSignature = Map<string, string>;

export function sampleOf(items: Record<string, unknown>, itemsAfter: Record<string, unknown>): SampleSignature {
  const m: SampleSignature = new Map();
  for (const file of [items, itemsAfter]) for (const i of (file.items ?? []) as Array<{ ref: string; n: number; second_checker: boolean }>) m.set(i.ref, `${i.n}|${i.second_checker}`);
  return m;
}

/** The signature of the files already in `dir` (null when there are none). Reads refs and numbers only. */
export function readSample(dir: string): SampleSignature | null {
  const a = path.join(dir, 'items.json'), b = path.join(dir, 'items-after.json');
  if (!existsSync(a) || !existsSync(b)) return null;
  try { return sampleOf(JSON.parse(readFileSync(a, 'utf8')) as Record<string, unknown>, JSON.parse(readFileSync(b, 'utf8')) as Record<string, unknown>); } catch { return null; }
}

export function compareSample(prev: SampleSignature | null, now: SampleSignature): { none: boolean; same: boolean; added: number; removed: number; changed: number; line: (dir: string) => string } {
  if (!prev) return { none: true, same: true, added: 0, removed: 0, changed: 0, line: () => 'sample: no earlier items.json / items-after.json to compare with' };
  const added = [...now.keys()].filter((r) => !prev.has(r)).length, removed = [...prev.keys()].filter((r) => !now.has(r)).length;
  const changed = [...now].filter(([r, sig]) => prev.has(r) && prev.get(r) !== sig).length;
  const same = added === 0 && removed === 0 && changed === 0;
  return { none: false, same, added, removed, changed, line: (dir) => `sample: ${same ? `IDENTICAL to the files in ${dir}: the same ${now.size} items, with the same numbers and second-checker flags` : `DIFFERENT from the files in ${dir}: ${added} new, ${removed} no longer sampled, ${changed} with another number or second-checker flag`}` };
}

/** The report line (and key.recall note) of an align-v4 build without its recall check. */
export const V4_RECALL_NOT_RUN = 'recall: not run (after Gate 3, PROTOCOL §13 2026-12-10)';

/**
 * align-v4: a build that only APPENDS recall rulings to the files in place (the same build id, every earlier item unchanged, only
 * recall_ruling items added) is the same sample: the recall check or arm E was added after the first build. Reads refs and kinds only.
 */
export function isRecallAppend(prev: { items: Record<string, unknown>; itemsAfter: Record<string, unknown> } | null, now: { items: Record<string, unknown>; itemsAfter: Record<string, unknown> }): boolean {
  if (!prev || prev.items.build_id !== now.items.build_id || !now.items.align_v4) return false;
  const sig = (f: { items: Record<string, unknown>; itemsAfter: Record<string, unknown> }) => {
    const m = new Map<string, string>();
    for (const file of [f.items, f.itemsAfter]) for (const i of (file.items ?? []) as Array<{ ref: string; kind: string; n: number; second_checker: boolean }>) m.set(i.ref, `${i.kind}|${i.n}|${i.second_checker}`);
    return m;
  };
  const p = sig(prev), n = sig(now);
  if ([...p].some(([r, x]) => n.get(r) !== x)) return false;
  const added = [...n].filter(([r]) => !p.has(r));
  return added.length > 0 && added.every(([, x]) => x.startsWith('recall_ruling|')) && ![...p.values()].some((x) => x.startsWith('recall_ruling|'));
}

// ---- marks that carry over from an earlier build --------------------------------------------------------------------------------

/** Kinds whose marks may carry over: blind kinds only (an after-blind mark depends on the unlock of its own build). */
export const CARRYABLE_KINDS: readonly string[] = ['s2_span', 's3_detail', 's4_change_blind'];
export interface CarryEntry { build_id: string; kinds: string[] }

/**
 * Lets the marks of `kinds` made on an earlier build count on this one. Refused (throws) unless, for each kind, the earlier and the new build
 * hold the same refs and every such item is byte-identical in items.json and in key.json: a carried mark then answers exactly the card it was
 * made on. Adds `carry_from` to items.json and key.json (the earlier build's own carry_from entries are kept, narrowed to `kinds`). Pure.
 */
export function addCarry(r: Pick<BuildResult, 'items' | 'key'>, prev: { items: Record<string, unknown>; key: Record<string, unknown> }, kinds: readonly string[]): { carry: CarryEntry[]; n: number } {
  if (kinds.length === 0) throw new CliError('--carry-kinds is empty');
  for (const k of kinds) if (!CARRYABLE_KINDS.includes(k)) throw new CliError(`marks of ${k} cannot carry over (only ${CARRYABLE_KINDS.join(', ')})`);
  const prevId = String(prev.items.build_id), prevKeyId = String(prev.key.build_id);
  if (prevId !== prevKeyId) throw new CliError(`the earlier items.json (${prevId}) and key.json (${prevKeyId}) are from different builds`);
  if (prevId === String(r.items.build_id)) throw new CliError('the earlier build has the same build_id as this one; nothing to carry');
  type It = { ref: string; kind: string };
  const byRef = (xs: unknown) => new Map(((xs ?? []) as It[]).map((i) => [i.ref, i]));
  const pItems = byRef(prev.items.items), nItems = byRef(r.items.items);
  const pKey = (prev.key.items ?? {}) as Record<string, { kind: string }>, nKey = (r.key.items ?? {}) as Record<string, { kind: string }>;
  let n = 0;
  for (const k of kinds) {
    const pRefs = [...pItems.values()].filter((i) => i.kind === k).map((i) => i.ref).sort(compareStr);
    const nRefs = [...nItems.values()].filter((i) => i.kind === k).map((i) => i.ref).sort(compareStr);
    if (pRefs.length === 0) throw new CliError(`the earlier build has no ${k} items`);
    if (canonicalJson(pRefs) !== canonicalJson(nRefs)) throw new CliError(`${k}: the earlier build samples other items than this one; its marks cannot carry over`);
    const same = (a: unknown, b: unknown) => a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b);
    const diff = pRefs.filter((ref) => !same(pItems.get(ref), nItems.get(ref)) || !same(pKey[ref], nKey[ref]));
    if (diff.length) throw new CliError(`${k}: ${diff.length} item(s) differ between the builds (in items.json or key.json); their marks cannot carry over`);
    n += pRefs.length;
  }
  const earlier = ((prev.items.carry_from ?? []) as CarryEntry[]).map((c) => ({ build_id: c.build_id, kinds: c.kinds.filter((k) => kinds.includes(k)) })).filter((c) => c.kinds.length);
  const carry: CarryEntry[] = [{ build_id: prevId, kinds: [...kinds] }, ...earlier];
  r.items.carry_from = carry;
  r.key.carry_from = carry;
  return { carry, n };
}

export interface Deps { db?: Db; log?: (line: string) => void }

/** The sample sizes from --s2-size / --s3-size / --s4-size (whole numbers >= 0), defaulting to PROTOCOL 8a's. */
export function sizesOf(v: Record<string, string | boolean | undefined>): { s2: number; s3: number; s4: number } {
  const n = (k: string, d: number) => { const x = str(v[k]); if (x === undefined) return d; if (!/^\d+$/.test(x)) throw new CliError(`--${k} must be a whole number >= 0`); return Number(x); };
  return { s2: n('s2-size', SAMPLE_SIZES.s2), s3: n('s3-size', SAMPLE_SIZES.s3), s4: n('s4-size', SAMPLE_SIZES.s4) };
}

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s6/build-pilot-marking.ts', 'Build the section 8a pilot marking data (read-only on the database; writes under out/pilot-marking/).', OPTIONS)); return; }
  const outDir = path.resolve(str(parsed.values['out-dir']) ?? PILOT_MARKING_DIR);
  const dry = parsed.values['dry-run'] === true;
  const db = deps.db ?? createRtServiceClient();
  const r = await buildPilotMarking(db, {
    s2RunId: str(parsed.values['s2-run']), s3RunId: str(parsed.values['s3-run']), s4RunId: str(parsed.values['s4-run']), recallRunId: str(parsed.values['recall-run']), armERunId: str(parsed.values['arm-e-run']),
    withTranscripts: parsed.values['no-transcripts'] !== true, blindLinks: parsed.values['no-blind-links'] !== true,
    pairIds: (str(parsed.values['only-pairs']) ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    sizes: sizesOf(parsed.values),
  });
  for (const l of r.report) log(l);
  const prevDir = path.resolve(str(parsed.values.previous) ?? outDir);
  const cmp = compareSample(readSample(prevDir), sampleOf(r.items, r.itemsAfter));
  log(cmp.line(prevDir));
  const carryDir = str(parsed.values['carry-marks-from']);
  const carryKinds = (str(parsed.values['carry-kinds']) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (carryDir !== undefined || carryKinds.length) {
    if (carryDir === undefined || carryKinds.length === 0) throw new CliError('--carry-marks-from and --carry-kinds go together');
    const d = path.resolve(carryDir);
    const read = (f: string) => { const p = path.join(d, f); if (!existsSync(p)) throw new CliError(`${p} not found`); return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>; };
    const c = addCarry(r, { items: read('items.json'), key: read('key.json') }, carryKinds);
    log(`carry-over: the marks of ${carryKinds.join(', ')} made on build ${c.carry[0].build_id} count on this build (${c.n} items, byte-identical in both builds)${c.carry.length > 1 ? `; also from ${c.carry.slice(1).map((x) => x.build_id).join(', ')}` : ''}`);
  }
  const prevFiles = (() => { const a = path.join(prevDir, 'items.json'), b = path.join(prevDir, 'items-after.json'); if (!existsSync(a) || !existsSync(b)) return null; try { return { items: JSON.parse(readFileSync(a, 'utf8')) as Record<string, unknown>, itemsAfter: JSON.parse(readFileSync(b, 'utf8')) as Record<string, unknown> }; } catch { return null; } })();
  const append = !cmp.same && isRecallAppend(prevFiles, { items: r.items, itemsAfter: r.itemsAfter });
  if (append) log(`sample: the same build ${String(r.items.build_id)} with ${cmp.added} recall rulings appended (align-v4: every earlier item and number unchanged; marks made on it stay valid)`);
  if (dry) { log('dry run: no file written'); return; }
  if (!cmp.same && !cmp.none && !append && parsed.values['allow-new-sample'] !== true) throw new CliError(`the sampled items differ from the earlier files in ${prevDir}; nothing was written. The sample is fixed once published: restore the earlier files or pass --allow-new-sample if a new sample is intended.`);
  mkdirSync(outDir, { recursive: true });
  const files: Array<[string, unknown]> = [['items.json', r.items], ['items-after.json', r.itemsAfter], ['key.json', r.key]];
  if (r.transcripts) files.push(['transcripts.json', r.transcripts]);
  if (r.enrichChecks) files.push(['enrich-checks.json', r.enrichChecks]);
  for (const [name, data] of files) {
    const text = JSON.stringify(data);
    writeFileSync(path.join(outDir, name), text);
    log(`wrote ${path.join(outDir, name)} (${(text.length / 1024).toFixed(0)} KB)`);
  }
  log(`items.json, items-after.json and transcripts.json go on the page; key.json (the answer key) stays on this machine.${r.enrichChecks ? ' enrich-checks.json is the align-v4 enrich checks\' data (for the marker; not on the page).' : ''}`);
}

if (isDirectRun('s6/build-pilot-marking') || isDirectRun('s6\\build-pilot-marking')) runCli(main);
