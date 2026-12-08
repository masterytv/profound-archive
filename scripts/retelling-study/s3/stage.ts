/**
 * S3 stage definition: plan (the usable tellings of S2), request building, response storage, SET_PIECE by code.
 */
import { OUTPUT_ASSUMPTION, outputModelOfRun, recordedOutputModel, S3_LEGACY_OUTPUT_MODEL, S3_OUTPUT_MODEL_ID, STAGE_SETTINGS, type OutputModel, type StudyMode } from '../lib/config';
import { assertReuseCompatible, groupByRun, ownVideos, s2Reuse, type Reuse } from '../lib/reuse';
import { applyExclusions, assertUpstreamPilotSha, readPilotShaRecord, exclusionFlowLines, type ExclusionReason, type StudyPerson } from '../lib/cohort';
import { makeRequest, fetchRun, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { wordCount } from '../lib/hash';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtInsert, selectAllKeyset, type Db } from '../lib/supabase';
import { assertPlanIntact, chunk, defaultRunId, modelFor, promptOfRun, rowCountsByRaw, snapshotMap, stageParams } from '../lib/stage-common';
import type { Env } from '../lib/env';
import { classifyTelling, segmentSpanEnd, type StoredSegment } from '../s2/logic';
import { detailRows, parseExtraction, setPieceDetailRows, setPieceRows, type SegInfo, type SetPieceTelling } from './logic';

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

/** Valid, verified segments of the final attempt, with span offsets, in seq order. */
export function segInfos(rows: ReadonlyArray<StoredSegment>): SegInfo[] {
  if (rows.length === 0) return [];
  const attempt = Math.max(...rows.map((r) => r.attempt));
  return rows
    .filter((r) => r.attempt === attempt && r.valid && r.speaker && r.segment_type && r.start_norm_offset !== null && r.end_norm_offset !== null && r.end_quote !== null)
    .map((r) => ({
      id: r.id, seq: r.seq, speaker: r.speaker!, segment_type: r.segment_type!, event_id: r.event_id,
      start: r.start_norm_offset!, endExcl: segmentSpanEnd(r.end_quote!, r.end_norm_offset!), start_quote: r.start_quote ?? '',
    }))
    .sort((a, b) => a.seq - b.seq);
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
  maxTokens: number;
  prompt: StagePrompt;
  snapshotRunId: string;
  snapshotRows: ReadonlyArray<SnapshotRow>;
  plan: S3Plan;
}

export function makeS3Stage(i: S3StageInput): StageDef {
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
  const def: StageDef = {
    stage: 'S3', passTag: STAGE_SETTINGS.S3.tag, runId: i.runId, model: i.model, effort: i.effort, maxTokens: i.maxTokens, prompt: i.prompt, keys,
    async *build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest> {
      for (const page of chunk(keys, 20)) {
        const got = new Map<string, string>();
        for await (const ts of fetchVerifiedTranscripts(i.db, page.map(rowOf), { pageSize: 20 })) for (const t of ts) got.set(t.videoId, t.text);
        const segsByVideo = await readS2SegmentsFor(i.db, i.plan, page);       // an extra telling of the long run may have its segments in the full S2 run
        for (const key of page) {
          const text = got.get(key);
          if (text === undefined) throw new Error(`transcript not returned for ${key}`);
          const segs = segInfos(segsByVideo.get(key) ?? []);
          if (segs.length === 0) throw new Error(`no valid S2 segments for ${key} in run ${i.plan.s2_run_id}`);
          const comparedChars = segs.filter((s) => s.segment_type === 'NDE' || s.segment_type === 'BACKSTORY').reduce((n, s) => n + (s.endExcl - s.start), 0);
          const units = Math.ceil(comparedChars / 6 / a.wordsPerUnit);
          yield makeRequest({
            def, key, person_code: personOf.get(key)!, user: segmentListing(segs) + text, words: wordCount(text),
            expectedOutputTokens: Math.ceil(a.thinking + units * a.perUnit), overrides,
          });
        }
      }
    },
    requestMeta(key, attempt) {
      return { key, attempt, snapshot_run_id: i.snapshotRunId, s2_run_id: i.plan.s2_run_id, transcript_sha256: { [key]: rowOf(key).transcript_sha256 } };
    },
    async store(input: StoreInput): Promise<number> {
      const row = rowOf(input.key);
      const c = {
        run_id: i.runId, snapshot_run_id: i.snapshotRunId, video_id: input.key, attempt: input.attempt, raw_response_id: input.rawId,
        model: i.model, model_version: input.modelVersion, prompt_hash: i.prompt.sha256,
      };
      let parse;
      if (input.failure !== null || input.message === null) {
        parse = { kind: 'failed' as const, error: input.failure ?? 'no_response' };
      } else {
        let text: string | undefined;
        for await (const ts of fetchVerifiedTranscripts(i.db, [row], { pageSize: 1 })) for (const t of ts) text = t.text;
        if (text === undefined) throw new Error(`transcript not returned for ${input.key}`);
        const segs = segInfos((await readS2SegmentsFor(i.db, i.plan, [input.key])).get(input.key) ?? []);
        const body = input.message.content?.find((b) => b.type === 'text')?.text ?? '';
        parse = parseExtraction(body, input.message.stop_reason, prepareTranscript(text), segs, i.prompt.schema);
      }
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
        const tellings: SetPieceTelling[] = p.videos.map((v) => ({
          video_id: v, nt: prepareTranscript(texts.get(v) ?? ''),
          experiencerSpans: segInfos(segsBy.get(v) ?? []).filter((s) => s.speaker === 'EXPERIENCER').map((s) => ({ id: s.id, start: s.start, endExcl: s.endExcl })),
        }));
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
  if (run.status !== 'completed') throw new Error(`upstream run ${id} has status "${run.status}", not "completed"; finish it first (--resume)`);
  if (run.params.mode !== mode) throw new Error(`upstream run ${id} is mode ${String(run.params.mode)}, not ${mode}`);
  assertPlanIntact(run);
  return run;
}

export async function planS3(ctx: EngineCtx, o: PlanS3Options): Promise<S3Planned> {
  const runId = o.runId ?? defaultRunId('S3', o.mode);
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
  const prompt = loadStagePrompt(STAGE_SETTINGS.S3.promptName);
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
  const outputModel = { ...OUTPUT_ASSUMPTION.S3 };
  const def = makeS3Stage({ db: ctx.db, runId, model, effort, maxTokens, prompt, snapshotRunId, snapshotRows: rows, plan, outputModel });
  const params = stageParams({
    stage: 'S3', mode: o.mode, prompt, maxTokens, effort, snapshotRunId, s1RunId: String(s2.params.s1_run_id), plan,
    extra: {
      output_model: recordedOutputModel(outputModel, S3_OUTPUT_MODEL_ID),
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

export async function s3FromRun(ctx: EngineCtx, run: RunRow): Promise<StageDef> {
  assertPlanIntact(run);
  const prompt = promptOfRun(run, STAGE_SETTINGS.S3.promptName);
  const snapshotRunId = String(run.params.snapshot_run_id);
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  return makeS3Stage({
    db: ctx.db, runId: run.id, model: run.model, effort: run.effort as 'medium', maxTokens: Number(run.params.max_tokens), prompt,
    snapshotRunId, snapshotRows: rows, plan: run.params.plan as S3Plan,
    outputModel: outputModelOfRun(run.params, S3_LEGACY_OUTPUT_MODEL),
  });
}
