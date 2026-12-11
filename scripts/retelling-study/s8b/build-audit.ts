/**
 * Builds the data of the section 8b full-run hand-check page (the "audit"). READ-ONLY on the database (the guarded client: select only) and no model
 * call. Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment. It can only be run after the full S3 and S4 runs are
 * completed: there are no default run ids.
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/s8b/build-audit.ts --s3-run <id> --s4-run <id> [options]
 *
 * Writes, under scripts/retelling-study/out/audit-8b/ (gitignored: it holds transcript text, quotes, titles, person codes and the answer key):
 *
 *   items.json         the page data: the 100 details and the 200 blind change codes (NO AI code of a blind item appears in it)
 *   items-after.json   the contradiction review (shows AI answers); the page fetches it only after the marker has answered every blind item
 *   transcripts.json   the readable transcripts of the videos behind the cards; --no-transcripts omits it
 *   key.json           the answer key: AI answers, sampling metadata, target ids, pool sizes. Never publish it.
 *
 * Sample definitions (PROTOCOL 8b; also in the README):
 *   audit_detail   100 details drawn AT RANDOM (simple random sample, seed rt-audit8b-s3-v1) from the VALID detail rows (row_kind 'detail', valid)
 *                  of the final attempt of each telling in the full S3 run, whatever the origin. Telling-code rows are not details.
 *   audit_change   200 valid change-coded rows drawn AT RANDOM (simple random sample, seed rt-audit8b-s4-v1, NO stratification) from the final
 *                  attempt of every pair of the full primary S4 run whose same-event verdict is "yes" (the pairs S7 aligns), all seven codes. Simple
 *                  random so that the agreement estimates the accuracy of the whole run; rows of any subset (one code, two-sided pairs) are then
 *                  themselves a simple random sample of that subset.
 *   s4_contradiction_review  EVERY valid CONTRADICTORY row of those rows. A row that was also drawn into the 200 is marked blind first.
 *                  An align-v3 composed run instead: EVERY step-2 / step-3 CONTRADICTORY it recorded (params.v3.review) in the pairs judged the
 *                  same event, with step 4's answer and the code it left on the card; target_id 'v3cx:<detail a>:<detail b>', target_table null
 *                  (s4/v3-review.ts), the key s7 reads the ruling by.
 *   second checker: a seeded 20% (rounded up) of each kind (rt-audit8b-second-v1), flagged `second_checker` in the items.
 *
 * Deterministic: the same database state gives byte-identical files (no timestamps; build_id is a hash of the seeds, runs and target ids).
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { ALIGN_ORDER_SEED, DETAIL_RULE_REASSIGN, SPAN_RULE_TILED, detailSegmentRuleOfRun, spanRuleOfRun } from '../lib/config';
import { fetchRun, type RunRow } from '../lib/engine';
import { canonicalJson, compareStr, sha256Hex } from '../lib/hash';
import { assertNotElementsRun, chunk } from '../lib/stage-common';
import { readSnapshot, fetchVerifiedTranscripts, type SnapshotRow } from '../lib/snapshot';
import { createRtServiceClient, selectAllKeyset, type Db } from '../lib/supabase';
import type { TimestampedSegment } from '../../book-tally/lib/transcript';
import { pairStates, judgementOf } from '../s4/flow';
import { assignmentSwapped, storedSubtype, type ChangeCode, type ModelCode } from '../s4/logic';
import { assertComposedIfV3, reviewTargetId, v3ReviewOf } from '../s4/v3-review';
import type { StoredReviewItem } from '../s4/v3-logic';
import { compareSample, missingTimeReport, readSample, sampleOf, type Ctx, type Side } from '../s6/build-pilot-marking';
import { rankSample, secondCheckerIds, shuffled } from '../s6/sampling';
import { buildView, captionIndex, makeTimeCoder, quoteContext, transcriptMarks, type CaptionIndex, type QuoteContext, type TextView } from '../s6/text-view';
import { OUT_DIR as RT_OUT_DIR } from '../s1/load';
import { AFTER_BLIND_KINDS, COLLECTION, FORMAT, KEY_FORMAT, SAMPLE_ID, SAMPLE_SIZES, SECOND_CHECKER_SHARE, SEEDS, SHOWN_AI_ANSWER, TARGET_TABLE, type AuditKind } from './audit-config';
import { CODEBOOK } from '../s6/pilot-config';

export const AUDIT_DIR = path.join(RT_OUT_DIR, 'audit-8b');

const OPTIONS: Record<string, OptDef> = {
  's3-run': { type: 'string', help: 'the completed FULL S3 run (span rule tiled-v1, detail rule reassign-v1; required)' },
  's4-run': { type: 'string', help: 'the completed FULL primary S4 run that read that S3 run (required)' },
  'out-dir': { type: 'string', help: `output folder (default ${AUDIT_DIR}; keep it under out/, which is gitignored)` },
  'no-blind-links': { type: 'boolean', help: 'leave the time codes and "Listen" links off the blind change codes (on by default at the owner\'s request; the YouTube page shows the upload date, which reveals which telling is earlier, and the page asks the marker not to look at it)' },
  'previous': { type: 'string', help: 'folder holding the files of an earlier build to compare the sample with (default: the output folder)' },
  'allow-new-sample': { type: 'boolean', help: 'write even when the sampled items differ from the earlier files (without it the build refuses: the sample is fixed once published)' },
  'allow-pilot-scope': { type: 'boolean', help: 'accept runs whose scope is not "full" (for a rehearsal on pilot runs; never for the published audit)' },
  'no-transcripts': { type: 'boolean', help: 'do not write transcripts.json (the page then offers no full-transcript view)' },
  'dry-run': { type: 'boolean', help: 'read and sample, print the counts, write no file' },
};

// ---- rows as read -----------------------------------------------------------------------------------------------------------

interface DetailRow {
  id: number; video_id: string; attempt: number; seq: number; row_kind: string; segment_id: number | null; segment_type: 'NDE' | 'BACKSTORY' | null; origin: string | null;
  telling_code: string | null; detail_text: string | null; quote: string | null; quote_verified: boolean; quote_norm_offset: number | null; valid: boolean; error: string | null;
}
const DETAIL_COLS = 'id, video_id, attempt, seq, row_kind, segment_id, segment_type, origin, telling_code, detail_text, quote, quote_verified, quote_norm_offset, valid, error';

interface AlignRow {
  id: number; pair_id: string; person_code: string; pair_kind: string; video_id_a: string; video_id_b: string; attempt: number; detail_id_a: number | null; detail_id_b: number | null;
  story_part: string | null; covered: boolean | null; change_code: string | null; similar_subtype: 'MORE_SPECIFIC' | 'LESS_SPECIFIC' | 'OTHER_SHIFT' | null;
  valid: boolean; error: string | null;
}
const ALIGN_COLS = 'id, pair_id, person_code, pair_kind, video_id_a, video_id_b, attempt, detail_id_a, detail_id_b, story_part, covered, change_code, similar_subtype, valid, error';

async function loadRun(db: Db, id: string, stage: 'S3' | 'S4', allowNonFull: boolean): Promise<RunRow> {
  const run = await fetchRun(db, id);
  if (!run) throw new CliError(`run ${id} is not recorded in rt_runs`);
  if (run.stage !== stage) throw new CliError(`run ${id} is stage ${run.stage}, not ${stage}`);
  if (run.status !== 'completed') throw new CliError(`run ${id} has status "${run.status}", not "completed"`);
  assertNotElementsRun(run, 's8b audit');
  if (run.scope !== 'full' && !allowNonFull) throw new CliError(`run ${id} has scope ${String(run.scope)}, not "full": the audit is for the full run (--allow-pilot-scope for a rehearsal)`);
  return run;
}

/** Rows of the highest attempt of each group (a telling, or a pair). */
function finalAttempt<T extends { attempt: number }>(rows: readonly T[], groupOf: (r: T) => string): T[] {
  const top = new Map<string, number>();
  for (const r of rows) top.set(groupOf(r), Math.max(top.get(groupOf(r)) ?? 0, r.attempt));
  return rows.filter((r) => r.attempt === top.get(groupOf(r)));
}

export const CODE_ORDER: readonly ChangeCode[] = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED'];

export interface BuildOptions {
  s3RunId: string; s4RunId: string;
  sizes?: { details: number; changes: number };
  withTranscripts?: boolean;
  /** false: the blind change codes carry no time codes or listen links. Default true. */
  blindLinks?: boolean;
  allowNonFullScope?: boolean;
}

export interface BuildResult {
  items: Record<string, unknown>;
  itemsAfter: Record<string, unknown>;
  transcripts: Record<string, unknown> | null;
  key: Record<string, unknown>;
  report: string[];
}

const ctxOf = (c: QuoteContext): Ctx => ({ before: c.before, quote: c.quote, after: c.after, located: c.located });

/** Reads the runs, draws the samples, and returns the page data and the key (no file is written here). */
export async function buildAudit(db: Db, o: BuildOptions): Promise<BuildResult> {
  const sizes = o.sizes ?? SAMPLE_SIZES;
  const report: string[] = [];

  // ---- the runs, and what they must agree on
  const s3 = await loadRun(db, o.s3RunId, 'S3', o.allowNonFullScope === true);
  const s4 = await loadRun(db, o.s4RunId, 'S4', o.allowNonFullScope === true);
  const s3Plan = s3.params.plan as { s2_run_id: string; people: Array<{ person_code: string; videos: string[] }>; reuse?: unknown };
  if (spanRuleOfRun(s3.params) !== SPAN_RULE_TILED) throw new CliError(`S3 run ${s3.id} used span rule ${spanRuleOfRun(s3.params)}, not ${SPAN_RULE_TILED}`);
  if (detailSegmentRuleOfRun(s3.params) !== DETAIL_RULE_REASSIGN) throw new CliError(`S3 run ${s3.id} used detail segment rule ${detailSegmentRuleOfRun(s3.params)}, not ${DETAIL_RULE_REASSIGN}`);
  if (s3Plan.reuse) throw new CliError(`S3 run ${s3.id} reuses rows of another run (long run); the audit expects the main full run`);
  const s4Plan = s4.params.plan as { s3_run_id: string; pairs: Array<{ pair_id: string; person_code: string; a: string; b: string; kind: string }> };
  if (s4Plan.s3_run_id !== s3.id) throw new CliError(`S4 run ${s4.id} read S3 run ${s4Plan.s3_run_id}, not ${s3.id}`);
  if (spanRuleOfRun(s4.params) !== SPAN_RULE_TILED) throw new CliError(`S4 run ${s4.id} used span rule ${spanRuleOfRun(s4.params)}, not ${SPAN_RULE_TILED}`);
  if (s4.params.recall_check) throw new CliError(`run ${s4.id} is a recall check, not a primary S4 run`);
  assertComposedIfV3(s4, 's8b audit');
  // align-v4 (supplementary details, repeats as one ruling per head) is not wired into the full-run audit yet: refuse rather than mis-draw
  if (s4.params.v4) throw new CliError(`run ${s4.id} is an align-v4 run: the section 8b audit does not read align-v4 runs yet (supplementary details and repeats need their own draw)`);
  const v3Review = v3ReviewOf(s4);
  const snapshotRunId = String(s3.params.snapshot_run_id);
  if (String(s4.params.snapshot_run_id) !== snapshotRunId) throw new CliError('the S3 and S4 runs use different snapshots');
  const orderSeed = String(s4.params.order_seed ?? ALIGN_ORDER_SEED);
  const personOf = new Map<string, string>();
  for (const p of s3Plan.people) for (const v of p.videos) personOf.set(v, p.person_code);
  const videos = [...personOf.keys()].sort(compareStr);
  report.push(`runs: S3 ${s3.id}, S4 ${s4.id} (${s4.model ?? 'model not recorded'}); snapshot ${snapshotRunId}; ${videos.length} tellings of ${s3Plan.people.length} people`);

  // ---- S3 details: the pool is every valid detail row of the final attempt of each telling
  const detailRows: DetailRow[] = [];
  for (const ids of chunk(videos, 50)) detailRows.push(...await selectAllKeyset<DetailRow & Record<string, unknown>>(db, 'rt_details', DETAIL_COLS, 'id', (q) => q.eq('run_id', s3.id).in('video_id', ids)));
  const detailPool = finalAttempt(detailRows, (r) => r.video_id).filter((r) => r.row_kind === 'detail' && r.valid && r.telling_code === null && r.detail_text !== null && r.quote !== null && r.segment_type !== null);
  const detailPick = rankSample(detailPool, (d) => String(d.id), SEEDS.s3, sizes.details);
  report.push(`details: pool ${detailPool.length} valid detail rows (origins: ${countBy(detailPool, (d) => d.origin ?? 'none')}), sampled ${detailPick.length} (simple random, seed ${SEEDS.s3})`);

  // ---- S4 primary rows of the pairs S7 aligns (same-event verdict yes)
  const alignRows = await selectAllKeyset<AlignRow & Record<string, unknown>>(db, 'rt_alignments', ALIGN_COLS, 'id', (q) => q.eq('run_id', s4.id).eq('check_role', 'primary'));
  const states = pairStates(s4Plan.pairs.map((p) => ({ pair_id: p.pair_id, person_code: p.person_code })), alignRows.map((r) => ({ ...r, error: r.error ?? null })));
  const aTop = finalAttempt(alignRows, (r) => r.pair_id);
  const isCoded = (r: AlignRow) => r.valid && r.change_code !== null && judgementOf(r.error ?? null) === null && states.get(r.pair_id)?.verdict === 'yes';
  const codedPool = aTop.filter(isCoded);
  const counts: Record<string, number> = Object.fromEntries(CODE_ORDER.map((c) => [c, 0]));
  for (const r of codedPool) counts[r.change_code!] = (counts[r.change_code!] ?? 0) + 1;
  const changePick = rankSample(codedPool, (r) => String(r.id), SEEDS.s4, sizes.changes);
  const pickCounts: Record<string, number> = Object.fromEntries(CODE_ORDER.map((c) => [c, 0]));
  for (const r of changePick) pickCounts[r.change_code!]++;
  const contradictions = codedPool.filter((r) => r.change_code === 'CONTRADICTORY').sort((a, b) => a.id - b.id);
  // align-v3: every recorded step-2 / step-3 CONTRADICTORY of the pairs judged the same event, whatever step 4 made of it
  const v3Items: StoredReviewItem[] = v3Review === null ? [] : v3Review.filter((it) => states.get(it.pair_id)?.verdict === 'yes').sort((x, y) => x.detail_id_a - y.detail_id_a || x.detail_id_b - y.detail_id_b);
  const reviewCount = v3Review === null ? contradictions.length : v3Items.length;
  report.push(`change codes: pool ${codedPool.length} valid coded rows in ${new Set(codedPool.map((r) => r.pair_id)).size} pairs; counts ${CODE_ORDER.map((c) => `${c} ${counts[c]}`).join(', ')}`);
  report.push(`change codes: sampled ${changePick.length} (simple random, no stratification, seed ${SEEDS.s4}); sample counts ${CODE_ORDER.map((c) => `${c} ${pickCounts[c]}`).join(', ')}; CONTRADICTORY for review (all): ${reviewCount}${v3Review === null ? '' : ` (align-v3 review items; step 4 left CONTRADICTORY ${v3Items.filter((x) => x.result === 'CONTRADICTORY').length}, SIMILAR ${v3Items.filter((x) => x.result === 'SIMILAR').length}, CONSISTENT ${v3Items.filter((x) => x.result === 'CONSISTENT').length}, unpaired ${v3Items.filter((x) => x.result === 'UNPAIRED').length})`}`);
  if (changePick.length < sizes.changes) report.push(`NOTE: the pool holds fewer than ${sizes.changes} coded rows, so every row is in the sample`);
  if (detailPick.length < sizes.details) report.push(`NOTE: the pool holds fewer than ${sizes.details} details, so every detail is in the sample`);

  // ---- details behind the S4 rows (the S3 rows the alignments name)
  const need = new Set<number>();
  const pairOf = new Map(s4Plan.pairs.map((p) => [p.pair_id, p]));
  const v3Rows = v3Items.map((it) => {
    const pr = pairOf.get(it.pair_id);
    if (!pr) throw new CliError(`review item of pair ${it.pair_id} is not in the plan of S4 run ${s4.id}`);
    return { it, pr, r: { id: -1, pair_id: it.pair_id, person_code: pr.person_code, pair_kind: pr.kind, video_id_a: pr.a, video_id_b: pr.b, attempt: 1, detail_id_a: it.detail_id_a, detail_id_b: it.detail_id_b, story_part: it.story_part, covered: true, change_code: 'CONTRADICTORY', similar_subtype: null, valid: true, error: null } as AlignRow };
  });
  const reviewRows: AlignRow[] = v3Review === null ? contradictions : v3Rows.map((x) => x.r);
  for (const r of [...changePick, ...reviewRows]) { if (r.detail_id_a !== null) need.add(r.detail_id_a); if (r.detail_id_b !== null) need.add(r.detail_id_b); }
  const detailById = new Map<number, DetailRow>(detailPick.map((d) => [d.id, d]));
  const missing = [...need].filter((i) => !detailById.has(i)).sort((a, b) => a - b);
  for (const idc of chunk(missing, 100)) {
    for (const r of await selectAllKeyset<DetailRow & Record<string, unknown>>(db, 'rt_details', DETAIL_COLS, 'id', (q) => q.eq('run_id', s3.id).in('id', idc))) detailById.set(r.id, r);
  }
  const missingDetails = [...need].filter((i) => !detailById.has(i));
  if (missingDetails.length) throw new CliError(`${missingDetails.length} detail row(s) named by S4 rows are not in S3 run ${s3.id}, e.g. ${missingDetails.slice(0, 5).join(', ')}`);

  // ---- transcripts (verified against the frozen hashes, as every stage does) of the videos behind the cards only
  const wanted = new Set<string>();
  for (const d of detailPick) wanted.add(d.video_id);
  for (const r of [...changePick, ...reviewRows]) { wanted.add(r.video_id_a); wanted.add(r.video_id_b); }
  const wantedVideos = [...wanted].sort(compareStr);
  const unknown = wantedVideos.filter((v) => !personOf.has(v));
  if (unknown.length) throw new CliError(`${unknown.length} video(s) named by the sampled rows are not in the plan of S3 run ${s3.id}, e.g. ${unknown.slice(0, 3).join(', ')}`);
  const snapshot = await readSnapshot(db, snapshotRunId);
  const snapById = new Map(snapshot.map((r) => [r.video_id, r]));
  const rowsOf = (vs: readonly string[]): SnapshotRow[] => vs.map((v) => { const r = snapById.get(v); if (!r) throw new CliError(`video ${v} is not in snapshot ${snapshotRunId}`); return r; });
  const views = new Map<string, TextView>();
  const captions = new Map<string, CaptionIndex | null>();
  for (const page of chunk(wantedVideos, 20)) {
    for await (const ts of fetchVerifiedTranscripts(db, rowsOf(page), { pageSize: 20, withTimestamps: true })) {
      for (const t of ts) {
        views.set(t.videoId, buildView(t.text));
        captions.set(t.videoId, captionIndex(t.timestamped as TimestampedSegment[] | null | undefined));
      }
    }
  }
  const missingText = wantedVideos.filter((v) => !views.has(v));
  if (missingText.length) throw new CliError(`no transcript returned for ${missingText.length} video(s), e.g. ${missingText.slice(0, 3).join(', ')}`);
  const view = (v: string): TextView => views.get(v)!;
  const { hasTimes, timeAt, timeFields } = makeTimeCoder(view, captions);
  const normalizedFormVideos = [...views].filter(([, w]) => w.form === 'normalized').map(([v]) => v);
  if (normalizedFormVideos.length) report.push(`NOTE: ${normalizedFormVideos.length} video(s) are shown in normalised form (their original words could not be mapped one-to-one onto the normalised transcript)`);
  const noCaptions = wantedVideos.filter((v) => !captions.get(v));
  report.push(`caption times: ${wantedVideos.length - noCaptions.length} of ${wantedVideos.length} videos behind the cards have timestamped captions${noCaptions.length ? `; no "Listen" link for ${noCaptions.length}` : ''}`);

  /** One side of a card. There is never an event label (a free-text slug could name the story part). */
  const side = (video_id: string, detailId: number | null, links = true): Side => {
    if (detailId === null) return { present: false, video_id };
    const d = detailById.get(detailId)!;
    const q = quoteContext(view(video_id), d.quote, d.quote_norm_offset, 60);
    return { present: true, video_id, detail_text: d.detail_text ?? '', ctx: ctxOf(q), ...(links ? { has_times: hasTimes(video_id), ...timeFields(timeAt(video_id, q.tokFrom)) } : {}) };
  };

  // ---- assemble
  type Item = Record<string, unknown> & { ref: string; kind: AuditKind };
  const keyItems: Record<string, Record<string, unknown>> = {};
  const mk = (kind: AuditKind, ref: string, targetId: string, extraItem: Record<string, unknown>, extraKey: Record<string, unknown>, ai: Record<string, unknown> | null, targetTable: string | null = TARGET_TABLE[kind]): Item => {
    if (keyItems[ref]) throw new Error(`duplicate ref ${ref}`);
    keyItems[ref] = { kind, target_table: targetTable, target_id: targetId, sample_id: SAMPLE_ID[kind], shown_ai_answer: SHOWN_AI_ANSWER[kind], ...(ai ? { ai } : {}), ...extraKey };
    return { ref, kind, target_id: targetId, ...extraItem };
  };

  const detailItems = detailPick.map((d): Item => {
    const q = quoteContext(view(d.video_id), d.quote, d.quote_norm_offset, 60);
    const sn = snapById.get(d.video_id)!;
    return mk('audit_detail', `d-${d.id}`, String(d.id), {
      video_id: d.video_id, title: sn.title, channel: sn.channel_name, has_times: hasTimes(d.video_id), ...timeFields(timeAt(d.video_id, q.tokFrom)),
      detail_text: d.detail_text, ctx: ctxOf(q), ai: { origin: d.origin },
    }, { video_id: d.video_id, person_code: personOf.get(d.video_id), seq: d.seq, quote_located: q.located, segment_type: d.segment_type }, { origin: d.origin, segment_type: d.segment_type });
  });

  /** The A and B of the model's view of a stored row (a = earlier): A is the later telling when the pair's coin says swapped. */
  const modelSides = (r: AlignRow, links: boolean) => {
    const swapped = assignmentSwapped(orderSeed, r.pair_id);
    const [va, da, vb, db2] = swapped ? [r.video_id_b, r.detail_id_b, r.video_id_a, r.detail_id_a] : [r.video_id_a, r.detail_id_a, r.video_id_b, r.detail_id_b];
    return { swapped, a: side(va, da, links), b: side(vb, db2, links) };
  };
  const aiOf = (r: AlignRow, swapped: boolean) => {
    const code = r.change_code as ChangeCode;
    const codeAb: ModelCode | ChangeCode = code === 'OMITTED' ? (swapped ? 'ONLY_B' : 'ONLY_A') : code === 'NEW' ? (swapped ? 'ONLY_A' : 'ONLY_B') : code;
    return { code, subtype: r.similar_subtype, code_ab: codeAb, subtype_ab: storedSubtype(r.similar_subtype, swapped) };
  };

  const changeItems = changePick.map((r): Item => {
    const m = modelSides(r, o.blindLinks !== false);
    return mk('audit_change', `c-${r.id}`, String(r.id), {
      a: m.a, b: m.b,     // no story_part, no title, no date, no segment type, no event, no AI code
    }, { pair_id: r.pair_id, person_code: r.person_code, pair_kind: r.pair_kind, swapped: m.swapped, order_seed: orderSeed, video_id_a: r.video_id_a, video_id_b: r.video_id_b, story_part: r.story_part, one_sided: r.detail_id_a === null || r.detail_id_b === null, shown_sides: `${m.a.present ? 'a' : ''}${m.b.present ? 'b' : ''}` }, aiOf(r, m.swapped));
  });

  const pickedIds = new Set(changePick.map((x) => x.id));
  const reviewItems = v3Review !== null ? v3Rows.map(({ it, r }): Item => {
    const m = modelSides(r, true);
    const step4 = { answer: it.contra, result: it.result, result_subtype_ab: storedSubtype(it.result_subtype, m.swapped) };
    return mk('s4_contradiction_review', `rv-v3-${it.detail_id_a}-${it.detail_id_b}`, reviewTargetId(it.detail_id_a, it.detail_id_b), {
      story_part: it.story_part, a: m.a, b: m.b, ai: { code: 'CONTRADICTORY' }, step4,
    }, {
      pair_id: r.pair_id, person_code: r.person_code, pair_kind: r.pair_kind, swapped: m.swapped, order_seed: orderSeed, video_id_a: r.video_id_a, video_id_b: r.video_id_b,
      also_in_blind_sample: changePick.some((x) => x.detail_id_a === it.detail_id_a && x.detail_id_b === it.detail_id_b), v3: { source: it.source, step4_answer: it.contra, result: it.result, result_subtype: it.result_subtype },
    }, { code: 'CONTRADICTORY', subtype: null, code_ab: 'CONTRADICTORY', subtype_ab: null, step4_answer: it.contra, step4_result: it.result, step4_result_subtype: it.result_subtype }, null);
  }) : contradictions.map((r): Item => {
    const m = modelSides(r, true);
    return mk('s4_contradiction_review', `rv-${r.id}`, String(r.id), {
      story_part: r.story_part, a: m.a, b: m.b, ai: { code: 'CONTRADICTORY' },
    }, { pair_id: r.pair_id, person_code: r.person_code, pair_kind: r.pair_kind, swapped: m.swapped, order_seed: orderSeed, video_id_a: r.video_id_a, video_id_b: r.video_id_b, also_in_blind_sample: pickedIds.has(r.id) }, aiOf(r, m.swapped));
  });

  // ---- order, second checker, numbering
  const finish = (kind: AuditKind, list: Item[]): Item[] => {
    const second = secondCheckerIds(list.map((x) => x.ref), SEEDS.second, kind);
    return shuffled(list, (x) => x.ref, `${SEEDS.order}:${kind}`).map((x, i) => {
      keyItems[x.ref].n = i + 1;
      keyItems[x.ref].second_checker = second.has(x.ref);
      return { ...x, n: i + 1, second_checker: second.has(x.ref) };
    });
  };
  const dF = finish('audit_detail', detailItems), cF = finish('audit_change', changeItems), rvF = finish('s4_contradiction_review', reviewItems);

  const ids = { s3: s3.id, s4: s4.id };
  const buildId = sha256Hex(canonicalJson({ FORMAT, SEEDS, ids, sizes, refs: Object.keys(keyItems).sort(compareStr) })).slice(0, 16);
  const count = (xs: Item[]) => ({ n: xs.length, n_second: xs.filter((x) => x.second_checker).length });

  let transcripts: Record<string, unknown> | null = null;
  if (o.withTranscripts !== false) {
    transcripts = {
      format: FORMAT, build_id: buildId,
      videos: Object.fromEntries(wantedVideos.map((v) => [v, view(v).chunks.join(' ')])),
      /** per video: [character offset in that text, second | null] where each paragraph starts (about every 30 seconds; null: no time code) */
      marks: Object.fromEntries(wantedVideos.map((v) => [v, transcriptMarks(captions.get(v) ?? null, view(v))])),
    };
  }

  const items = {
    format: FORMAT, build_id: buildId, collection: COLLECTION, seeds: SEEDS, runs: ids, sizes, has_transcripts: transcripts !== null, blind_links: o.blindLinks !== false,
    sections: { audit_detail: count(dF), audit_change: count(cF), s4_contradiction_review: count(rvF) },
    after_blind: { file: 'items-after.json', kinds: AFTER_BLIND_KINDS },
    codebook: CODEBOOK,
    items: [...dF, ...cF],
  };
  const itemsAfter = { format: FORMAT, build_id: buildId, items: rvF };
  const key = {
    format: KEY_FORMAT, build_id: buildId, collection: COLLECTION, seeds: SEEDS, runs: ids, snapshot_run_id: snapshotRunId, sizes, second_checker_share: SECOND_CHECKER_SHARE,
    s4_order_seed: orderSeed,
    pools: { details: detailPool.length, coded_rows: codedPool.length, contradictory: reviewCount, coded_pairs: new Set(codedPool.map((r) => r.pair_id)).size, people: s3Plan.people.length, tellings: videos.length },
    sampling: {
      details: 'simple random sample of the valid detail rows of the final attempt of each telling (lowest seeded sha256 rank)',
      changes: 'simple random sample (no stratification) of the valid change-coded rows of the final attempt of every pair judged the same event (lowest seeded sha256 rank)',
      pool_counts_by_code: counts, sample_counts_by_code: pickCounts,
    },
    items: Object.fromEntries(Object.entries(keyItems).sort(([x], [y]) => compareStr(x, y))),
  };
  report.push(...missingTimeReport({ audit_detail: dF, audit_change: cF, s4_contradiction_review: rvF }, noCaptions, o.blindLinks !== false, 'audit_change'));
  report.push(`build_id ${buildId}; items: details ${dF.length}, blind change codes ${cF.length}, contradiction review ${rvF.length}; second checker: ${[dF, cF, rvF].map((x) => count(x).n_second).join('/')}`);
  return { items, itemsAfter, transcripts, key, report };
}

function countBy<T>(xs: readonly T[], f: (x: T) => string): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(f(x), (m.get(f(x)) ?? 0) + 1);
  return [...m].sort(([a], [b]) => compareStr(a, b)).map(([k, n]) => `${k} ${n}`).join(', ');
}

export interface Deps { db?: Db; log?: (line: string) => void }

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s8b/build-audit.ts', 'Build the section 8b full-run audit data (read-only on the database; writes under out/audit-8b/).', OPTIONS)); return; }
  const s3Run = str(parsed.values['s3-run']), s4Run = str(parsed.values['s4-run']);
  if (!s3Run || !s4Run) throw new CliError('give --s3-run and --s4-run: the ids of the completed full S3 run and the full primary S4 run (there are no defaults)');
  const outDir = path.resolve(str(parsed.values['out-dir']) ?? AUDIT_DIR);
  const dry = parsed.values['dry-run'] === true;
  const db = deps.db ?? createRtServiceClient();
  const r = await buildAudit(db, { s3RunId: s3Run, s4RunId: s4Run, withTranscripts: parsed.values['no-transcripts'] !== true, blindLinks: parsed.values['no-blind-links'] !== true, allowNonFullScope: parsed.values['allow-pilot-scope'] === true });
  for (const l of r.report) log(l);
  const prevDir = path.resolve(str(parsed.values.previous) ?? outDir);
  const cmp = compareSample(readSample(prevDir), sampleOf(r.items, r.itemsAfter));
  log(cmp.line(prevDir));
  if (dry) { log('dry run: no file written'); return; }
  if (!cmp.same && !cmp.none && parsed.values['allow-new-sample'] !== true) throw new CliError(`the sampled items differ from the earlier files in ${prevDir}; nothing was written. The sample is fixed once published: restore the earlier files or pass --allow-new-sample if a new sample is intended.`);
  mkdirSync(outDir, { recursive: true });
  const files: Array<[string, unknown]> = [['items.json', r.items], ['items-after.json', r.itemsAfter], ['key.json', r.key]];
  if (r.transcripts) files.push(['transcripts.json', r.transcripts]);
  for (const [name, data] of files) {
    const text = JSON.stringify(data);
    writeFileSync(path.join(outDir, name), text);
    log(`wrote ${path.join(outDir, name)} (${(text.length / 1024).toFixed(0)} KB)`);
  }
  log('items.json, items-after.json and transcripts.json go on the page; key.json (the answer key) stays on this machine.');
}

if (isDirectRun('s8b/build-audit') || isDirectRun('s8b\\build-audit')) runCli(main);

