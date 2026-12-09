/**
 * S3 second pass, the split (lib/config.ts S3_SPLIT; s3/split-logic.ts): plan, request building, response storage.
 *
 * The plan reads a COMPLETED pass-1 S3 run. Each alignable detail of its final rows becomes one request (key `<video>-<parent seq>`), with its
 * quote and about 60 words around it, exactly as the marking page and the model test showed them (s6/text-view.ts quoteContext). Every other
 * final pass-1 row (telling codes, SET_PIECE, details S4 does not align, failure rows) is copied into the split run when it completes, so
 * the split run is a whole S3 run: S4 and the marking tools read it like any S3 run (params carry pass 1's plan, span and detail rules).
 */
import { S3_SPLIT, STAGE_SETTINGS, detailSegmentRuleOfRun, spanRuleOfRun, type StudyMode } from '../lib/config';
import { assertUpstreamPilotSha, readPilotShaRecord, type StudyPerson } from '../lib/cohort';
import { makeRequest, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { canonicalJson, sha256Hex, wordCount } from '../lib/hash';
import { prepareTranscript, type NormalizedTranscript } from '../lib/quotes';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtInsert, selectAllKeyset, type Db } from '../lib/supabase';
import { assertPlanIntact, chunk, modelFor, promptOfRun, rowCountsByRaw, snapshotMap, stageParams } from '../lib/stage-common';
import type { Env } from '../lib/env';
import { buildView, quoteContext } from '../s6/text-view';
import { requireUpstream } from './stage';
import { SOURCE_COLUMNS, copiedRow, finalRowsOf, isSplittable, parseSplit, splitDetailRows, splitKey, splitUserMessage, type SourceRow } from './split-logic';

/** What a split run's params.plan holds besides pass 1's plan (which S4 and the marking tools read as an S3 plan). */
export interface SplitPlan {
  s2_run_id: string;
  people: StudyPerson[];
  split_of: { run_id: string; plan_sha256: string; prompt_sha256: string };
  /** Passages sent (one request each) and the hash of their identities (key + parent row id), checked when the run is rebuilt. */
  passages: number;
  passages_sha256: string;
}

export interface Passage {
  key: string;
  parent: SourceRow;
  person_code: string;
  before: string;
  marked: string;
  after: string;
}

/** Every passage of a pass-1 run, and the final rows that are copied instead (with the reason when a splittable one could not be sent). */
export interface SplitWork {
  passages: Passage[];
  copies: Array<{ row: SourceRow; error?: string }>;
  transcripts: Map<string, string>;
}

export const passagesSha = (ps: ReadonlyArray<Pick<Passage, 'key' | 'parent'>>): string => sha256Hex(canonicalJson(ps.map((p) => [p.key, p.parent.id])));

/** Reads pass 1's rows and the verified transcripts, and lays out the work. Deterministic (append-only tables, rows in id order). */
export async function splitWork(db: Db, source: RunRow, snapshotRows: ReadonlyArray<SnapshotRow>): Promise<SplitWork> {
  const plan = source.params.plan as { people: StudyPerson[]; reuse?: unknown };
  if (plan.reuse) throw new Error(`S3 run ${source.id} reuses another run's rows (long run); the split pass is not built for that yet`);
  const byId = snapshotMap(snapshotRows);
  const personOf = new Map<string, string>();
  for (const p of plan.people) for (const v of p.videos) personOf.set(v, p.person_code);
  const videos = [...personOf.keys()];
  const rowsBy = new Map<string, SourceRow[]>();
  for (const ids of chunk(videos, 100)) {
    const rows = await selectAllKeyset<SourceRow & Record<string, unknown>>(db, 'rt_details', SOURCE_COLUMNS, 'id', (q) => q.eq('run_id', source.id).in('video_id', ids as string[]));
    for (const r of rows) (rowsBy.get(r.video_id) ?? rowsBy.set(r.video_id, []).get(r.video_id)!).push(r);
  }
  const transcripts = new Map<string, string>();
  for (const page of chunk(videos, 20)) {
    const rows = page.map((v) => { const r = byId.get(v); if (!r) throw new Error(`video ${v} of the plan is not in the snapshot`); return r; });
    for await (const ts of fetchVerifiedTranscripts(db, rows, { pageSize: 20 })) for (const t of ts) transcripts.set(t.videoId, t.text);
  }
  const passages: Passage[] = [];
  const copies: SplitWork['copies'] = [];
  for (const v of videos) {
    const text = transcripts.get(v);
    if (text === undefined) throw new Error(`transcript not returned for ${v}`);
    const view = buildView(text);
    const rows = finalRowsOf(rowsBy.get(v) ?? []).sort((a, b) => a.id - b.id);
    for (const r of rows) {
      if (!isSplittable(r)) { copies.push({ row: r }); continue; }
      const q = quoteContext(view, r.quote, r.quote_norm_offset, S3_SPLIT.contextWords);
      if (!q.located) { copies.push({ row: r, error: 'split_context_not_located' }); continue; }
      passages.push({ key: splitKey(v, r.seq), parent: r, person_code: personOf.get(v)!, before: q.before, marked: q.quote, after: q.after });
    }
  }
  const keys = new Set<string>();
  for (const p of passages) { if (keys.has(p.key)) throw new Error(`two passages share the key ${p.key}`); keys.add(p.key); }
  return { passages, copies, transcripts };
}

export interface SplitStageInput {
  db: Db;
  runId: string;
  model: string;
  prompt: StagePrompt;
  snapshotRunId: string;
  work: SplitWork;
}

export type SplitStageDef = StageDef & { widened(): number };

export function makeSplitStage(i: SplitStageInput): SplitStageDef {
  const byKey = new Map(i.work.passages.map((p) => [p.key, p]));
  const nts = new Map<string, NormalizedTranscript>();
  const ntOf = (v: string): NormalizedTranscript => {
    let nt = nts.get(v);
    if (!nt) { nt = prepareTranscript(i.work.transcripts.get(v) ?? ''); nts.set(v, nt); }
    return nt;
  };
  const passageOf = (key: string): Passage => {
    const p = byKey.get(key);
    if (!p) throw new Error(`key ${key} is not a passage of the split plan`);
    return p;
  };
  let widened = 0;
  const def: SplitStageDef = {
    stage: 'S3', passTag: S3_SPLIT.tag, runId: i.runId, model: i.model, effort: STAGE_SETTINGS.S3.effort, maxTokens: S3_SPLIT.maxTokens, prompt: i.prompt,
    keys: i.work.passages.map((p) => p.key),
    widened: () => widened,
    async *build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest> {
      for (const p of i.work.passages) {
        yield makeRequest({
          def, key: p.key, person_code: p.person_code, user: splitUserMessage(p), words: wordCount(`${p.before} ${p.marked} ${p.after}`),
          expectedOutputTokens: S3_SPLIT.expectedOutputTokens, overrides,
        });
      }
    },
    requestMeta(key, attempt) {
      const p = passageOf(key);
      return { key, attempt, snapshot_run_id: i.snapshotRunId, video_id: p.parent.video_id, parent_detail_id: p.parent.id, parent_seq: p.parent.seq };
    },
    async store(input: StoreInput): Promise<number> {
      const p = passageOf(input.key);
      const c = { run_id: i.runId, snapshot_run_id: i.snapshotRunId, raw_response_id: input.rawId, model: i.model, model_version: input.modelVersion, prompt_hash: i.prompt.sha256 };
      const parse = input.failure !== null || input.message === null
        ? { kind: 'failed' as const, error: input.failure ?? 'no_response' }
        : parseSplit(input.message.content?.find((b) => b.type === 'text')?.text ?? '', input.message.stop_reason, i.prompt.schema);
      const out = splitDetailRows(c, p.parent, parse, ntOf(p.parent.video_id));
      widened += out.widened;
      await rtInsert(i.db, 'rt_details', out.rows, { validateRefs: false, chunkSize: 100_000 });
      return out.rows.length;
    },
    rowCountsByRaw: () => rowCountsByRaw(i.db, 'rt_details', i.runId),
    async finalize(): Promise<string[]> {
      // copied rows keep pass 1's prompt hash; the split rows carry split-v1's. Any row with another hash means the copy was already made.
      const have = await selectAllKeyset<{ id: number; prompt_hash: string | null }>(i.db, 'rt_details', 'id, prompt_hash', 'id', (q) => q.eq('run_id', i.runId));
      if (have.some((r) => r.prompt_hash !== i.prompt.sha256)) return ['pass-1 rows: already copied'];
      const rows = i.work.copies.map((c) => copiedRow(i.runId, i.snapshotRunId, c.row, c.error));
      await rtInsert(i.db, 'rt_details', rows, { validateRefs: false, chunkSize: 100_000 });
      const unsent = i.work.copies.filter((c) => c.error).length;
      return [`pass-1 rows copied unchanged: ${rows.length} (telling codes, set pieces, details S4 does not align${unsent ? `; ${unsent} alignable detail(s) whose words could not be placed, stored invalid as split_context_not_located` : ''})`];
    },
  };
  return def;
}

export interface PlanSplitOptions {
  mode: StudyMode;
  runId: string;
  /** The completed pass-1 S3 run. */
  sourceRunId: string;
  pilotShaFile?: string;
  env: Env;
}

export interface SplitPlanned {
  def: SplitStageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  groups: Map<string, string | null>;
  s1RunId: string;
  notes: string[];
}

export async function planSplit(ctx: EngineCtx, o: PlanSplitOptions): Promise<SplitPlanned> {
  if (o.mode === 'long_run') throw new Error('the split pass is for --pilot or --full');
  const source = await requireUpstream(ctx, o.sourceRunId, 'S3', o.mode);
  if (source.params.split_of) throw new Error(`S3 run ${source.id} is itself a split run; split pass 1's run`);
  if (source.params.reparse_of === undefined && source.params.prompt?.name !== STAGE_SETTINGS.S3.promptName) throw new Error(`S3 run ${source.id} was not made with the extract prompt`);
  if (o.mode === 'pilot') {
    if (!o.pilotShaFile) throw new Error('pilot mode needs the committed pilot-sample.sha256 record (pilotShaFile)');
    assertUpstreamPilotSha(source.params.pilot_sample_sha256, readPilotShaRecord(o.pilotShaFile), source.id);
  }
  const prompt = loadStagePrompt(S3_SPLIT.promptName, S3_SPLIT.promptVersion);
  const model = modelFor('S3', o.env);
  const snapshotRunId = String(source.params.snapshot_run_id);
  const snapshotRows = await readSnapshot(ctx.db, snapshotRunId);
  const work = await splitWork(ctx.db, source, snapshotRows);
  const srcPlan = source.params.plan as { s2_run_id: string; people: StudyPerson[] };
  const plan: SplitPlan = {
    s2_run_id: srcPlan.s2_run_id, people: srcPlan.people,
    split_of: { run_id: source.id, plan_sha256: String(source.params.plan_sha256), prompt_sha256: String(source.params.prompt?.sha256) },
    passages: work.passages.length, passages_sha256: passagesSha(work.passages),
  };
  const def = makeSplitStage({ db: ctx.db, runId: o.runId, model, prompt, snapshotRunId, work });
  const params = stageParams({
    stage: 'S3', mode: o.mode, prompt, maxTokens: S3_SPLIT.maxTokens, effort: STAGE_SETTINGS.S3.effort, snapshotRunId, s1RunId: String(source.params.s1_run_id), plan,
    extra: {
      split_of: source.id,
      output_model: { id: S3_SPLIT.outputModelId, flat_expected_output_tokens: S3_SPLIT.expectedOutputTokens },
      span_rule: spanRuleOfRun(source.params),
      detail_segment_rule: detailSegmentRuleOfRun(source.params),
      upstream_run_id: source.id, upstream_plan_sha256: source.params.plan_sha256,
      ...(source.params.pilot_sample_sha256 ? { pilot_sample_sha256: source.params.pilot_sample_sha256 } : {}),
    },
  });
  const unsent = work.copies.filter((c) => c.error).length;
  const notes = [
    `split of ${source.id}: ${work.passages.length} alignable pass-1 details, one request each; ${work.copies.length} other final rows copied when the run completes${unsent ? ` (${unsent} alignable detail(s) whose words could not be placed: copied as invalid)` : ''}`,
  ];
  return {
    def, scope: o.mode === 'pilot' ? 'pilot' : 'full', snapshotRunId, params,
    groups: new Map(srcPlan.people.map((p) => [p.person_code, p.group])), s1RunId: String(source.params.s1_run_id), notes,
  };
}

/** A recorded split run, rebuilt for --submit / --resume. Refuses when pass 1's rows no longer give the same passages. */
export async function splitFromRun(ctx: EngineCtx, run: RunRow): Promise<SplitStageDef> {
  assertPlanIntact(run);
  const plan = run.params.plan as SplitPlan;
  if (!run.params.split_of || !plan.split_of) throw new Error(`run ${run.id} is not a split run`);
  const prompt = promptOfRun(run, S3_SPLIT.promptName);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  const source = await requireUpstream(ctx, plan.split_of.run_id, 'S3', run.params.mode);
  if (String(source.params.plan_sha256) !== plan.split_of.plan_sha256) throw new Error(`pass-1 run ${source.id} no longer has the plan the split was made from`);
  const snapshotRunId = String(run.params.snapshot_run_id);
  const work = await splitWork(ctx.db, source, await readSnapshot(ctx.db, snapshotRunId));
  if (work.passages.length !== plan.passages || passagesSha(work.passages) !== plan.passages_sha256) throw new Error(`run ${run.id}: pass 1's rows no longer give the recorded passages; refusing`);
  return makeSplitStage({ db: ctx.db, runId: run.id, model: run.model, prompt, snapshotRunId, work });
}
