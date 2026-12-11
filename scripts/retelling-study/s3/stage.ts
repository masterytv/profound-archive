/**
 * S3 stage definition: plan (the usable tellings of S2), request building, response storage, SET_PIECE by code.
 */
import { RETRY_ALLOWANCE_EXHAUSTED, RETRY_REFUSED_BY_CAP, DETAIL_RULE_DEFAULT, detailSegmentRuleOfRun, OUTPUT_ASSUMPTION, outputModelOfRun, recordedOutputModel, S3_LEGACY_OUTPUT_MODEL, s3ExpectedOutputTokens, s3OutputModelFor, SPAN_RULE_DEFAULT, SPAN_RULE_LEGACY, SPAN_RULE_TILED, spanRuleOfRun, S3_PROMPT_VERSION, STAGE_SETTINGS, type DetailSegmentRule, type OutputModel, type SpanRule, type StudyMode } from '../lib/config';
import { assertReuseCompatible, groupByRun, ownVideos, s2Reuse, type Reuse } from '../lib/reuse';
import { applyExclusions, assertUpstreamPilotSha, readPilotShaRecord, exclusionFlowLines, type ExclusionReason, type StudyPerson } from '../lib/cohort';
import { makeRequest, fetchRawRefs, fetchRun, storeInputsOf, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { wordCount } from '../lib/hash';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtInsert, selectAllKeyset, type Db } from '../lib/supabase';
import { assertNotElementsRun, assertPlanIntact, chunk, defaultRunId, modelFor, promptOfRun, rowCountsByRaw, snapshotMap, stageParams } from '../lib/stage-common';
import type { Env } from '../lib/env';
import { classifyTelling, segmentSpanEnd, type StoredSegment } from '../s2/logic';
import { detailRows, parseExtraction, setPieceDetailRows, setPieceRows, type ExtractParse, type SegInfo, type SetPieceTelling } from './logic';

export interface S3Plan {
  /** The S2 run of THIS mode (for the long run: the long S2 run, which holds only the extra tellings). */
  s2_run_id: string;
  people: StudyPerson[];
  /** Long run only: tellings reused from the full run's S2 and S3 rows. These are not requested again. */
  reuse?: Reuse;
}

const SEG_COLUMNS = 'id, video_id, attempt, seq, speaker, segment_type, event_id, start_quote, end_quote, start_norm_offset, end_norm_offset, target_person_confident, valid, error';

/** S2 segment rows of the given videos (every attempt present; callers pick the highest). */
export async function readS2Segments(db: Db, s2RunId: string, videoIds: readonly string[]): Promise<Map<string, StoredSegment[]>> {
  const out = new Map<string, StoredSegment[]>();
  for (const ids of chunk(videoIds, 100)) {
    const rows = await selectAllKeyset<StoredSegment & Record<string, unknown>>(db, 'rt_segments', SEG_COLUMNS, 'id', (q) => q.eq('run_id', s2RunId).in('video_id', ids as string[]));
    for (const r of rows) (out.get(r.video_id) ?? out.set(r.video_id, []).get(r.video_id)!).push(r);
  }
  return out;
}

/** S2 rows of the given videos, each read from the run that holds it (the long run reuses the full run's rows). */
export async function readS2SegmentsFor(db: Db, src: { s2_run_id: string; reuse?: Reuse }, videoIds: readonly string[]): Promise<Map<string, StoredSegment[]>> {
  const out = new Map<string, StoredSegment[]>();
  for (const [run, ids] of groupByRun(videoIds, src.s2_run_id, s2Reuse(src.reuse), src.reuse?.s2_run_id)) {
    for (const [v, rows] of await readS2Segments(db, run, ids)) out.set(v, rows);
  }
  return out;
}

/**
 * S2 error strings that concern ONLY the end quote (s2/logic.ts parseSegmentation: `end_quote_${reason}` with reason empty / too_short /
 * not_found, and `end_quote_before_start`). S2 assigns these BEFORE `start_quote_out_of_order`, so such a row can still carry a start offset
 * that S2 found only by its anywhere-in-the-transcript fallback (before its cursor). A row with one of these errors therefore starts a span
 * only when its start offset is at or after the S2 cursor (see segInfos); the error string alone does not prove the start was in order.
 */
export const END_QUOTE_ONLY_ERRORS: ReadonlySet<string> = new Set(['end_quote_empty', 'end_quote_too_short', 'end_quote_not_found', 'end_quote_before_start']);

/** What the tiled rule did with the rows of one telling (counts of cases; for measuring on real data and for tests). */
export interface TiledStats {
  /** Spans produced. */
  spans: number;
  /** End-error rows left out because their start offset lies before the S2 cursor (S2's out-of-order fallback found it). */
  behindCursor: number;
  /** End-error rows left out because their start is not after the previous kept start (a repeated phrase matched earlier). */
  notAfterPrevious: number;
  /** End-error rows dropped because a LATER valid row starts at or before them (the valid row passed every S2 check and wins). */
  collisionDropped: number;
  /** Speaker-change rule: spans cut at their own verified end quote. */
  cutAtVerifiedEnd: number;
  /** Speaker-change rule: spans whose end quote is unverified, cut at the start of the first other-speaker row that starts no span. */
  cutAtRowStart: number;
  /** Speaker-change rule: spans that should have been cut but kept the tiled boundary (end unverified and no usable offset). */
  keptTiledBoundary: number;
}

const hasStart = (r: StoredSegment): boolean => !!r.speaker && !!r.segment_type && r.start_norm_offset !== null;
const isCompleteValid = (r: StoredSegment): boolean => r.valid && hasStart(r) && r.end_norm_offset !== null && r.end_quote !== null;

/**
 * The tiled rule (see segInfos). Pure; also returns what it did.
 *
 * 1. Replay S2's cursor (s2/logic.ts parseSegmentation). S2 walks the segments in order with `cursor = 0`; a start quote is searched at or
 *    after the cursor, and ONLY a row with valid = true (every check passed) moves the cursor, to the end of its end quote
 *    (`quoteEnd(ev)` = `segmentSpanEnd`). A start found only before the cursor is the out-of-order fallback: S2 then stores the offset anyway
 *    but with an error, and `end_quote_*` is assigned before `start_quote_out_of_order`, so an end-error row may hide an out-of-order start.
 *    Conversely a start found at or after the cursor is in order. So: a valid row starts a span; an end-error row starts a span only when
 *    its start offset >= the cursor at its seq.
 * 2. Collision: an end-error row does not move the cursor, so a LATER valid row N can start at or before it (N's phrase occurs between the
 *    cursor and the end-error row's start). The valid row passed every S2 check, so N wins and the end-error rows at or after N's start are dropped.
 *    Among end-error rows with no valid row involved, a row whose start is not after the previous kept start is dropped.
 * 3. Span i = [start_i, start_{i+1}); the last ends at `normalizedLength`.
 * 4. Speaker change: a row that starts no span but has a speaker different from the preceding kept span's speaker (non-null speaker, seq
 *    after that span and before the next kept span) means the tiled boundary would put the other speaker's words inside this span. Then the
 *    span ends at its own verified end (segmentSpanEnd of its end quote, never beyond the tiled boundary) and the text from there to the
 *    next kept start is in no span. If the span's end quote is unverified it ends at the start offset of the first such row, when that offset is
 *    known and lies inside (span start, tiled boundary]; otherwise it keeps the tiled boundary.
 */
export function tiledSpans(rows: ReadonlyArray<StoredSegment>, normalizedLength: number): { spans: SegInfo[]; stats: TiledStats } {
  const stats: TiledStats = { spans: 0, behindCursor: 0, notAfterPrevious: 0, collisionDropped: 0, cutAtVerifiedEnd: 0, cutAtRowStart: 0, keptTiledBoundary: 0 };
  if (rows.length === 0) return { spans: [], stats };
  const attempt = Math.max(...rows.map((r) => r.attempt));
  const cur = rows.filter((r) => r.attempt === attempt).sort((a, b) => a.seq - b.seq);
  const kept: StoredSegment[] = [];
  let cursor = 0;
  for (const r of cur) {
    if (isCompleteValid(r)) {
      const n = r.start_norm_offset!;
      while (kept.length > 0 && !kept[kept.length - 1].valid && kept[kept.length - 1].start_norm_offset! >= n) { kept.pop(); stats.collisionDropped++; }
      if (kept.length > 0 && kept[kept.length - 1].start_norm_offset! >= n) { stats.notAfterPrevious++; continue; }       // cannot happen with S2 output (n >= cursor > earlier valid starts); defensive
      kept.push(r);
      cursor = segmentSpanEnd(r.end_quote!, r.end_norm_offset!);
    } else if (hasStart(r) && r.error !== null && END_QUOTE_ONLY_ERRORS.has(r.error)) {
      const n = r.start_norm_offset!;
      if (n < cursor) { stats.behindCursor++; continue; }
      if (kept.length > 0 && n <= kept[kept.length - 1].start_norm_offset!) { stats.notAfterPrevious++; continue; }
      kept.push(r);
    }
  }
  const keptIds = new Set(kept.map((r) => r.id));
  const spans = kept.map((r, i): SegInfo => {
    const start = r.start_norm_offset!;
    const next = i + 1 < kept.length ? kept[i + 1] : null;
    const tiledEnd = next ? next.start_norm_offset! : normalizedLength;
    if (tiledEnd < start) throw new Error(`segment ${r.id} starts at ${start} after the end of the normalised transcript (${normalizedLength}); the transcript differs from the one S2 read`);
    let end = tiledEnd;
    const others = cur.filter((o) => o.speaker !== null && !keptIds.has(o.id) && o.seq > r.seq && (next === null || o.seq < next.seq) && o.speaker !== r.speaker);
    if (others.length > 0) {
      if (r.valid) { end = Math.min(segmentSpanEnd(r.end_quote!, r.end_norm_offset!), tiledEnd); stats.cutAtVerifiedEnd++; }
      else {
        const at = others.find((o) => o.start_norm_offset !== null && o.start_norm_offset > start && o.start_norm_offset <= tiledEnd);
        if (at) { end = at.start_norm_offset!; stats.cutAtRowStart++; } else stats.keptTiledBoundary++;
      }
    }
    return { id: r.id, seq: r.seq, speaker: r.speaker!, segment_type: r.segment_type!, event_id: r.event_id, start, endExcl: end, start_quote: r.start_quote ?? '' };
  });
  stats.spans = spans.length;
  return { spans, stats };
}

/**
 * S2 segment rows of one video as text spans, in seq order, under the span rule the run recorded (lib/config.ts SPAN_RULES).
 * Only the rows of the final (highest) attempt are used. `normalizedLength` is the length of the NORMALISED transcript
 * (prepareTranscript(text).normalized.length), the offsets' coordinate system; the tiled rule needs it for the last span (legacy ignores it).
 *
 *  'valid-quotes-v1' (legacy): rows with valid = true; span = [start, end of the end quote).
 *  'tiled-v1': span = [start, start of the next span) for rows that start a span (valid rows, and end-quote-error rows whose start is in
 *     order); rows that start no span join the preceding span, except that an other-speaker row ends the preceding span at its own verified
 *     end. Full definition at tiledSpans.
 */
export function segInfos(rows: ReadonlyArray<StoredSegment>, rule: SpanRule, normalizedLength?: number): SegInfo[] {
  if (rows.length === 0) return [];
  if (rule === SPAN_RULE_LEGACY) {
    const attempt = Math.max(...rows.map((r) => r.attempt));
    return rows
      .filter((r) => r.attempt === attempt && r.valid && r.speaker && r.segment_type && r.start_norm_offset !== null && r.end_norm_offset !== null && r.end_quote !== null)
      .map((r) => ({
        id: r.id, seq: r.seq, speaker: r.speaker!, segment_type: r.segment_type!, event_id: r.event_id,
        start: r.start_norm_offset!, endExcl: segmentSpanEnd(r.end_quote!, r.end_norm_offset!), start_quote: r.start_quote ?? '',
      }))
      .sort((a, b) => a.seq - b.seq);
  }
  if (rule !== SPAN_RULE_TILED) throw new Error(`unknown span rule "${String(rule)}"`);
  if (normalizedLength === undefined || !Number.isInteger(normalizedLength) || normalizedLength < 0) {
    throw new Error(`span rule ${SPAN_RULE_TILED} needs the length of the normalised transcript (for the last span)`);
  }
  return tiledSpans(rows, normalizedLength).spans;
}

/** segInfos for a telling's text: the normalised length is computed only for the rule that needs it. */
export function spansOfTelling(rows: ReadonlyArray<StoredSegment>, rule: SpanRule, text: string): SegInfo[] {
  return segInfos(rows, rule, rule === SPAN_RULE_TILED ? prepareTranscript(text).normalized.length : undefined);
}

export function segmentListing(segs: ReadonlyArray<SegInfo>): string {
  const lines = segs.map((s) => {
    const open = s.start_quote.replace(/\s+/g, ' ').trim().split(' ').slice(0, 8).join(' ');
    return `[${s.seq}] ${s.speaker} | ${s.segment_type} | event: ${s.event_id ?? 'none'} | starts: "${open}"`;
  });
  return `Segments already marked in this transcript (number, speaker, segment_type, event, opening words):\n${lines.join('\n')}\n\nTranscript:\n\n`;
}

export interface S3StageInput {
  db: Db;
  runId: string;
  model: string;
  effort: (typeof STAGE_SETTINGS)['S3']['effort'];
  /** Output model the requests are sized with; a new plan records it in params.output_model, a stored run is rebuilt with it. */
  outputModel?: OutputModel;
  /** Span rule the segments are turned into spans with; a new plan records it in params.span_rule, a stored run is rebuilt with it. */
  spanRule: SpanRule;
  /** Which segment a detail belongs to (lib/config.ts DETAIL_SEGMENT_RULES); a new plan records it in params.detail_segment_rule, a stored run is rebuilt with it. */
  detailRule: DetailSegmentRule;
  maxTokens: number;
  prompt: StagePrompt;
  snapshotRunId: string;
  snapshotRows: ReadonlyArray<SnapshotRow>;
  plan: S3Plan;
}

/** An S3 stage that can also parse a stored response WITHOUT writing (the re-parse estimate), under any detail rule. */
export type S3StageDef = StageDef & {
  parseFor(input: StoreInput, rule?: DetailSegmentRule): Promise<ExtractParse>;
  /**
   * Everything a re-parse of `source` must store: the final stored responses (parsed again under this stage's rules) AND the failure rows the source
   * wrote for requests that were NOT retried (retry_allowance_exhausted / retry_refused_by_cap are stored against a response whose outcome is
   * "retry", which is not parsable): those are copied as the same failure. Any other stored row of the source that no input accounts for is refused.
   */
  reparseInputs(source: Pick<RunRow, 'id'>): Promise<StoreInput[]>;
};

export function makeS3Stage(i: S3StageInput): S3StageDef {
  const byId = snapshotMap(i.snapshotRows);
  const personOf = new Map<string, string>();
  const keys: string[] = [];
  for (const p of i.plan.people) for (const v of p.videos) { personOf.set(v, p.person_code); }
  for (const p of i.plan.people) keys.push(...ownVideos(p.videos, i.plan.reuse));      // the long run codes only the extra tellings
  const rowOf = (v: string): SnapshotRow => {
    const r = byId.get(v);
    if (!r) throw new Error(`video ${v} of the plan is not in the snapshot`);
    return r;
  };
  const a = i.outputModel ?? OUTPUT_ASSUMPTION.S3;
  /** The parse of one stored response, as `store` writes it (nothing is written here). */
  const parseFor = async (input: StoreInput, rule: DetailSegmentRule = i.detailRule): Promise<ExtractParse> => {
    if (input.failure !== null || input.message === null) return { kind: 'failed', error: input.failure ?? 'no_response' };
    const row = rowOf(input.key);
    let text: string | undefined;
    for await (const ts of fetchVerifiedTranscripts(i.db, [row], { pageSize: 1 })) for (const t of ts) text = t.text;
    if (text === undefined) throw new Error(`transcript not returned for ${input.key}`);
    const nt = prepareTranscript(text);
    const segs = spansOfTelling((await readS2SegmentsFor(i.db, i.plan, [input.key])).get(input.key) ?? [], i.spanRule, text);
    const body = input.message.content?.find((b) => b.type === 'text')?.text ?? '';
    return parseExtraction(body, input.message.stop_reason, nt, segs, i.prompt.schema, rule);
  };
  const def: S3StageDef = {
    parseFor,
    async reparseInputs(source) {
      const inputs = await storeInputsOf(i.db, source.id, null);
      const covered = new Set(inputs.map((x) => x.rawId));
      const stored = await selectAllKeyset<{ id: number; video_id: string; raw_response_id: number | null; attempt: number; row_kind: string; seq: number; valid: boolean; error: string | null }>(
        i.db, 'rt_details', 'id, video_id, raw_response_id, attempt, row_kind, seq, valid, error', 'id', (q) => q.eq('run_id', source.id),
      );
      const byRaw = new Map<number, typeof stored>();
      for (const r of stored) if (r.raw_response_id !== null && !covered.has(r.raw_response_id)) (byRaw.get(r.raw_response_id) ?? byRaw.set(r.raw_response_id, []).get(r.raw_response_id)!).push(r);
      if (byRaw.size === 0) return inputs;
      const versions = new Map((await fetchRawRefs(i.db, source.id)).map((r) => [r.id, r.model_version]));
      const extra: StoreInput[] = [];
      for (const [rawId, rows] of byRaw) {
        const one = rows.length === 1 ? rows[0] : null;
        if (!one || one.row_kind !== 'detail' || one.seq !== 0 || one.valid || (one.error !== RETRY_ALLOWANCE_EXHAUSTED && one.error !== RETRY_REFUSED_BY_CAP)) {
          throw new Error(`source run ${source.id}: raw response ${rawId} has ${rows.length} stored row(s) (first: ${rows[0].row_kind} seq ${rows[0].seq}, error ${String(rows[0].error)}) that are neither a parsable final answer nor a not-retried marker; refusing to re-parse`);
        }
        extra.push({ key: one.video_id, attempt: one.attempt, rawId, modelVersion: versions.get(rawId) ?? null, message: null, failure: one.error });
      }
      return [...inputs, ...extra];
    },
    stage: 'S3', passTag: STAGE_SETTINGS.S3.tag, runId: i.runId, model: i.model, effort: i.effort, maxTokens: i.maxTokens, prompt: i.prompt, keys,
    async *build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest> {
      for (const page of chunk(keys, 20)) {
        const got = new Map<string, string>();
        for await (const ts of fetchVerifiedTranscripts(i.db, page.map(rowOf), { pageSize: 20 })) for (const t of ts) got.set(t.videoId, t.text);
        const segsByVideo = await readS2SegmentsFor(i.db, i.plan, page);       // an extra telling of the long run may have its segments in the full S2 run
        for (const key of page) {
          const text = got.get(key);
          if (text === undefined) throw new Error(`transcript not returned for ${key}`);
          const segs = spansOfTelling(segsByVideo.get(key) ?? [], i.spanRule, text);
          if (segs.length === 0) throw new Error(`no valid S2 segments for ${key} in run ${i.plan.s2_run_id}`);
          const comparedChars = segs.filter((s) => s.segment_type === 'NDE' || s.segment_type === 'BACKSTORY').reduce((n, s) => n + (s.endExcl - s.start), 0);
          yield makeRequest({
            def, key, person_code: personOf.get(key)!, user: segmentListing(segs) + text, words: wordCount(text),
            expectedOutputTokens: s3ExpectedOutputTokens(comparedChars, a), overrides,
          });
        }
      }
    },
    requestMeta(key, attempt) {
      return { key, attempt, snapshot_run_id: i.snapshotRunId, s2_run_id: i.plan.s2_run_id, transcript_sha256: { [key]: rowOf(key).transcript_sha256 } };
    },
    async store(input: StoreInput): Promise<number> {
      rowOf(input.key);                                  // refuses a video that is not in the snapshot
      const c = {
        run_id: i.runId, snapshot_run_id: i.snapshotRunId, video_id: input.key, attempt: input.attempt, raw_response_id: input.rawId,
        model: i.model, model_version: input.modelVersion, prompt_hash: i.prompt.sha256,
      };
      const parse = await parseFor(input);
      const rows = detailRows(c, parse);
      await rtInsert(i.db, 'rt_details', rows, { validateRefs: false, chunkSize: 100_000 });
      return rows.length;
    },
    rowCountsByRaw: () => rowCountsByRaw(i.db, 'rt_details', i.runId),
    async finalize(): Promise<string[]> {
      const have = new Set((await selectAllKeyset<{ id: number; video_id: string }>(
        i.db, 'rt_details', 'id, video_id', 'id', (q) => q.eq('run_id', i.runId).eq('telling_code', 'SET_PIECE'),
      )).map((r) => r.video_id));
      let people = 0;
      let rowsOut = 0;
      for (const p of i.plan.people) {
        if (p.videos.some((v) => have.has(v))) continue;
        const texts = new Map<string, string>();
        for (const page of chunk(p.videos, 20)) for await (const ts of fetchVerifiedTranscripts(i.db, page.map(rowOf), { pageSize: 20 })) for (const t of ts) texts.set(t.videoId, t.text);
        const segsBy = await readS2SegmentsFor(i.db, i.plan, p.videos);
        const tellings: SetPieceTelling[] = p.videos.map((v) => {
          const nt = prepareTranscript(texts.get(v) ?? '');
          return {
            video_id: v, nt,
            experiencerSpans: segInfos(segsBy.get(v) ?? [], i.spanRule, nt.normalized.length).filter((s) => s.speaker === 'EXPERIENCER').map((s) => ({ id: s.id, start: s.start, endExcl: s.endExcl })),
          };
        });
        const rows = setPieceDetailRows({ run_id: i.runId, snapshot_run_id: i.snapshotRunId }, setPieceRows(tellings));
        if (rows.length) { await rtInsert(i.db, 'rt_details', rows, { validateRefs: false, chunkSize: 100_000 }); people++; rowsOut += rows.length; }
      }
      return [`SET_PIECE (by code, experiencer segments only): ${rowsOut} rows for ${people} people`];
    },
  };
  return def;
}

export interface PlanS3Options {
  mode: StudyMode;
  runId?: string;
  s2RunId?: string;
  maxTokens?: number;
  /** Span rule of the new run (default SPAN_RULE_DEFAULT = tiled-v1); recorded in params.span_rule. */
  spanRule?: SpanRule;
  /** Detail segment rule of the new run (default DETAIL_RULE_DEFAULT = reassign-v1); recorded in params.detail_segment_rule. */
  detailRule?: DetailSegmentRule;
  /** Prompt version of the new run (default S3_PROMPT_VERSION = v2); recorded in params.prompt.version. Pass 'v1' only to reproduce a v1 plan. */
  promptVersion?: string;
  /** Committed pilot record; when given (the CLI always gives it) the S2 run must have used exactly that sample. */
  pilotShaFile?: string;
  /** Long run: the completed full-mode S3 run whose rows are reused (default rt-s3-full-20261207). */
  fullS3RunId?: string;
  env: Env;
}

export interface S3Planned {
  def: StageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  groups: Map<string, string | null>;
  s1RunId: string;
  notes: string[];
}

/** The completed S2 run S3 reads. Refuses anything else. */
export async function requireUpstream(ctx: EngineCtx, id: string, stage: 'S2' | 'S3' | 'S4', mode: StudyMode): Promise<RunRow> {
  const run = await fetchRun(ctx.db, id);
  if (!run) throw new Error(`upstream run ${id} is not recorded in rt_runs`);
  if (run.stage !== stage) throw new Error(`upstream run ${id} is stage ${run.stage}, not ${stage}`);
  assertNotElementsRun(run, `upstream run ${id}`);
  if (run.status !== 'completed') throw new Error(`upstream run ${id} has status "${run.status}", not "completed"; finish it first (--resume)`);
  if (run.params.mode !== mode) throw new Error(`upstream run ${id} is mode ${String(run.params.mode)}, not ${mode}`);
  assertPlanIntact(run);
  return run;
}

export async function planS3(ctx: EngineCtx, o: PlanS3Options): Promise<S3Planned> {
  const runId = o.runId ?? defaultRunId('S3', o.mode);
  const spanRule = o.spanRule ?? SPAN_RULE_DEFAULT;
  spanRuleOfRun({ span_rule: spanRule });                       // refuses an unknown value
  const detailRule = o.detailRule ?? DETAIL_RULE_DEFAULT;
  detailSegmentRuleOfRun({ detail_segment_rule: detailRule });  // refuses an unknown value
  const s2 = await requireUpstream(ctx, o.s2RunId ?? defaultRunId('S2', o.mode), 'S2', o.mode);
  if (o.mode === 'pilot') {
    if (!o.pilotShaFile) throw new Error('pilot mode needs the committed pilot-sample.sha256 record (pilotShaFile); the S2 run must descend from exactly that sample');
    assertUpstreamPilotSha(s2.params.pilot_sample_sha256, readPilotShaRecord(o.pilotShaFile), s2.id);
  }
  const s2Plan = s2.params.plan as { people: StudyPerson[]; reuse?: Reuse };
  const snapshotRunId = String(s2.params.snapshot_run_id);
  const all = s2Plan.people.flatMap((p) => p.videos);
  const segs = await readS2SegmentsFor(ctx.db, { s2_run_id: s2.id, reuse: s2Plan.reuse }, all);
  const excludedBy = new Map<string, ExclusionReason>();
  for (const v of all) { const why = classifyTelling(segs.get(v) ?? []); if (why) excludedBy.set(v, why); }
  const ex = applyExclusions(s2Plan.people, excludedBy);
  const notes = exclusionFlowLines(ex);
  const prompt = loadStagePrompt(STAGE_SETTINGS.S3.promptName, o.promptVersion ?? S3_PROMPT_VERSION);
  const model = modelFor('S3', o.env);
  const maxTokens = o.maxTokens ?? STAGE_SETTINGS.S3.maxTokens;
  const effort = STAGE_SETTINGS.S3.effort;
  let reuse: Reuse | undefined;
  if (o.mode === 'long_run') {
    if (!s2Plan.reuse) throw new Error(`long-run S2 run ${s2.id} records no reuse of the full run; re-plan S2`);
    const full = await requireUpstream(ctx, o.fullS3RunId ?? defaultRunId('S3', 'full'), 'S3', 'full');
    const fullPlan = full.params.plan as S3Plan;
    if (fullPlan.s2_run_id !== s2Plan.reuse.s2_run_id) throw new Error(`full S3 run ${full.id} read S2 run ${fullPlan.s2_run_id}, not ${s2Plan.reuse.s2_run_id} that the long-run S2 reuses`);
    if (String(full.params.snapshot_run_id) !== snapshotRunId) throw new Error(`full S3 run ${full.id} used snapshot ${String(full.params.snapshot_run_id)}, not ${snapshotRunId}`);
    assertReuseCompatible(full, prompt, model);
    // The reused details were checked against the spans of the FULL run's rule; mixing rules inside one run would make its quotes incomparable.
    const fullRule = spanRuleOfRun(full.params);
    if (fullRule !== spanRule) throw new Error(`long-run reuse refused: full run ${full.id} used span rule ${fullRule}, the long run would use ${spanRule}; reuse needs the identical span rule`);
    const fullDetailRule = detailSegmentRuleOfRun(full.params);
    if (fullDetailRule !== detailRule) throw new Error(`long-run reuse refused: full run ${full.id} used detail segment rule ${fullDetailRule}, the long run would use ${detailRule}; reuse needs the identical detail segment rule`);
    // Reuse only what the full S3 run actually extracted (its plan, after its own exclusions and person drops). A telling it did
    // not extract (for example its person had too few usable tellings there) is extracted again by this run.
    const kept = new Set(ex.people.flatMap((p) => p.videos));
    const extractedByFull = new Set(fullPlan.people.flatMap((p) => p.videos));
    reuse = {
      s2_run_id: s2Plan.reuse.s2_run_id, s3_run_id: full.id,
      videos: s2Plan.reuse.videos.filter((v) => kept.has(v) && extractedByFull.has(v)),
      s2_videos: [...s2Plan.reuse.videos],
    };
  }
  const plan: S3Plan = { s2_run_id: s2.id, people: ex.people, ...(reuse ? { reuse } : {}) };
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  const om = s3OutputModelFor(prompt.version);               // extract-v1: the v1 model; extract-v2: the denser v2 model
  const outputModel = om.model;
  const def = makeS3Stage({ db: ctx.db, runId, model, effort, maxTokens, prompt, snapshotRunId, snapshotRows: rows, plan, outputModel, spanRule, detailRule });
  const params = stageParams({
    stage: 'S3', mode: o.mode, prompt, maxTokens, effort, snapshotRunId, s1RunId: String(s2.params.s1_run_id), plan,
    extra: {
      output_model: recordedOutputModel(outputModel, om.id),
      span_rule: spanRule,
      detail_segment_rule: detailRule,
      upstream_run_id: s2.id, upstream_plan_sha256: s2.params.plan_sha256,
      ...(s2.params.pilot_sample_sha256 ? { pilot_sample_sha256: s2.params.pilot_sample_sha256 } : {}),
      exclusions: {
        tellings_in: ex.tellingsIn, tellings_out: ex.tellingsOut, people_dropped: ex.droppedPeople.length,
        by_reason: Object.fromEntries(Object.entries(ex.excluded).map(([k, v]) => [k, v.length])),
        excluded_video_ids: ex.excluded, dropped_people: ex.droppedPeople,
      },
    },
  });
  return {
    def, scope: o.mode === 'pilot' ? 'pilot' : o.mode === 'full' ? 'full' : null, snapshotRunId, params,
    groups: new Map(ex.people.map((p) => [p.person_code, p.group])), s1RunId: String(s2.params.s1_run_id), notes,
  };
}

export async function s3FromRun(ctx: EngineCtx, run: RunRow): Promise<S3StageDef> {
  assertNotElementsRun(run, 'S3');
  if (run.params.split_of) throw new Error(`run ${run.id} is a split run (second pass); use s3/split.ts`);
  assertPlanIntact(run);
  const prompt = promptOfRun(run, STAGE_SETTINGS.S3.promptName);
  const snapshotRunId = String(run.params.snapshot_run_id);
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  return makeS3Stage({
    db: ctx.db, runId: run.id, model: run.model, effort: run.effort as 'medium', maxTokens: Number(run.params.max_tokens), prompt,
    snapshotRunId, snapshotRows: rows, plan: run.params.plan as S3Plan,
    outputModel: outputModelOfRun(run.params, S3_LEGACY_OUTPUT_MODEL),
    spanRule: spanRuleOfRun(run.params),                 // none recorded = the legacy rule (rt-s3-pilot-20261207)
    detailRule: detailSegmentRuleOfRun(run.params),      // none recorded = named-v1 (rt-s3-pilot-20261207, rt-s3-pilot-20261207-t)
  });
}
