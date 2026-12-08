/**
 * S2 stage definition: plan (who is coded), request building, response storage (PROTOCOL section 7).
 */
import { OUTPUT_ASSUMPTION, recordedOutputModel, s2OutputModelOfRun, STAGE_SETTINGS, type OutputModel, type StudyMode } from '../lib/config';
import { buildStudyCohort, type StudyPerson } from '../lib/cohort';
import { makeRequest, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { wordCount } from '../lib/hash';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtInsert, type Db } from '../lib/supabase';
import { assertPlanIntact, chunk, defaultRunId, modelFor, promptOfRun, rowCountsByRaw, snapshotMap, stageParams } from '../lib/stage-common';
import type { Env } from '../lib/env';
import { loadDisplayNames, s2UserPrefix } from '../lib/names';
import { assertReuseCompatible, ownVideos, reusableVideos, type Reuse } from '../lib/reuse';
import { requireUpstream } from '../s3/stage';
import { parseSegmentation, segmentRows } from './logic';

export interface S2Plan {
  /** ALL tellings of each person (downstream stages read them all). */
  people: StudyPerson[];
  /** Long run only: tellings the full run already coded; their S2 rows are reused, not requested again. */
  reuse?: Reuse;
}

export interface S2StageInput {
  db: Db;
  runId: string;
  model: string;
  effort: (typeof STAGE_SETTINGS)['S2']['effort'];
  maxTokens: number;
  prompt: StagePrompt;
  snapshotRunId: string;
  snapshotRows: ReadonlyArray<SnapshotRow>;
  plan: S2Plan;
  /**
   * The output model the requests are sized with (max_tokens, hence the fingerprint). A new plan uses the current OUTPUT_ASSUMPTION.S2 and records
   * it in params.output_model; a stored run is rebuilt with the model it recorded (none recorded = the legacy length-based model).
   */
  outputModel?: OutputModel;
}

export function makeS2Stage(i: S2StageInput): StageDef {
  const byId = snapshotMap(i.snapshotRows);
  const personOf = new Map<string, string>();
  const keys: string[] = [];
  for (const p of i.plan.people) for (const v of p.videos) personOf.set(v, p.person_code);
  for (const p of i.plan.people) keys.push(...ownVideos(p.videos, i.plan.reuse));        // the long run codes only the extra tellings
  const rowOf = (v: string): SnapshotRow => {
    const r = byId.get(v);
    if (!r) throw new Error(`video ${v} of the plan is not in the snapshot`);
    return r;
  };
  const a = i.outputModel ?? OUTPUT_ASSUMPTION.S2;
  const def: StageDef = {
    stage: 'S2', passTag: STAGE_SETTINGS.S2.tag, runId: i.runId, model: i.model, effort: i.effort, maxTokens: i.maxTokens, prompt: i.prompt, keys,
    async *build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest> {
      for (const page of chunk(keys, 20)) {
        // Transcripts are fetched page by page and checked against the frozen SHA-256 BEFORE they are used.
        const got = new Map<string, string>();
        for await (const ts of fetchVerifiedTranscripts(i.db, page.map(rowOf), { pageSize: 20 })) for (const t of ts) got.set(t.videoId, t.text);
        // The experiencer's display name (public video listing / profile) goes to the API only; never logged or stored.
        const names = await loadDisplayNames(i.db, page.map(rowOf));
        for (const key of page) {
          const text = got.get(key);
          if (text === undefined) throw new Error(`transcript not returned for ${key}`);
          const words = wordCount(text);
          yield makeRequest({
            def, key, person_code: personOf.get(key)!, user: s2UserPrefix(names.get(key) ?? null) + text, words,
            expectedOutputTokens: Math.ceil(a.thinking + Math.ceil(words / a.wordsPerUnit) * a.perUnit), overrides,
          });
        }
      }
    },
    requestMeta(key, attempt) {
      return { key, attempt, snapshot_run_id: i.snapshotRunId, transcript_sha256: { [key]: rowOf(key).transcript_sha256 } };
    },
    async store(input: StoreInput): Promise<number> {
      const row = rowOf(input.key);
      const ctxRow = {
        run_id: i.runId, snapshot_run_id: i.snapshotRunId, video_id: input.key, attempt: input.attempt,
        raw_response_id: input.rawId, model: i.model, model_version: input.modelVersion, prompt_hash: i.prompt.sha256,
      };
      let parse;
      if (input.failure !== null || input.message === null) {
        parse = { kind: 'failed' as const, error: input.failure ?? 'no_response' };
      } else {
        // Quotes are checked against the exact text that was sent: re-fetch it and verify the frozen hash again.
        let text: string | undefined;
        for await (const ts of fetchVerifiedTranscripts(i.db, [row], { pageSize: 1 })) for (const t of ts) text = t.text;
        if (text === undefined) throw new Error(`transcript not returned for ${input.key}`);
        const body = input.message.content?.find((b) => b.type === 'text')?.text ?? '';
        parse = parseSegmentation(body, input.message.stop_reason, prepareTranscript(text), i.prompt.schema);
      }
      const rows = segmentRows(ctxRow, parse);
      await rtInsert(i.db, 'rt_segments', rows, { validateRefs: false, chunkSize: 100_000 });
      return rows.length;
    },
    rowCountsByRaw: () => rowCountsByRaw(i.db, 'rt_segments', i.runId),
  };
  return def;
}

export interface PlanS2Options {
  mode: StudyMode;
  runId?: string;
  snapshotRunId?: string;
  s1RunId?: string;
  pilotFile?: string;
  pilotSha?: string;
  pilotShaFile?: string;
  /** Long run: the completed full-mode S2 run whose rows are reused (default rt-s2-full-20261207). */
  fullS2RunId?: string;
  maxTokens?: number;
  env: Env;
}

export interface S2Planned {
  def: StageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  groups: Map<string, string | null>;
  s1RunId: string;
  notes: string[];
}

export async function planS2(ctx: EngineCtx, o: PlanS2Options): Promise<S2Planned> {
  const runId = o.runId ?? defaultRunId('S2', o.mode);
  const prompt = loadStagePrompt(STAGE_SETTINGS.S2.promptName);
  const model = modelFor('S2', o.env);
  // A pilot SHA recorded by an earlier pilot run of this id must match the one passed now.
  let recordedPilotSha: string | undefined;
  if (o.mode === 'pilot') {
    const { data } = await ctx.db.from('rt_runs').select('id, params').eq('id', runId);
    recordedPilotSha = ((data ?? []) as unknown as Array<{ params: { pilot_sample_sha256?: string } }>)[0]?.params?.pilot_sample_sha256;
  }
  const cohort = await buildStudyCohort({
    db: ctx.db, mode: o.mode, snapshotRunId: o.snapshotRunId, s1RunId: o.s1RunId, pilotFile: o.pilotFile, pilotSha: o.pilotSha, pilotShaFile: o.pilotShaFile, recordedPilotSha, log: ctx.log,
  });
  const plan: S2Plan = { people: cohort.people.map((p) => ({ person_code: p.person_code, group: p.group, videos: p.videos })) };
  if (o.mode === 'long_run') {
    // PROTOCOL 13 (2026-12-07, decision 4): reuse the full run's S2 rows for tellings it already coded; code only the extras.
    const full = await requireUpstream(ctx, o.fullS2RunId ?? defaultRunId('S2', 'full'), 'S2', 'full');
    assertReuseCompatible(full, prompt, model);
    if (String(full.params.snapshot_run_id) !== cohort.snapshotRunId) throw new Error(`full S2 run ${full.id} used snapshot ${String(full.params.snapshot_run_id)}, not ${cohort.snapshotRunId}`);
    plan.reuse = { s2_run_id: full.id, videos: reusableVideos(plan.people, (full.params.plan as S2Plan).people) };
    ctx.log(`long run: ${plan.reuse.videos.length} tellings reused from ${full.id}; ${plan.people.flatMap((p) => ownVideos(p.videos, plan.reuse)).length} extra tellings to code`);
  }
  const maxTokens = o.maxTokens ?? STAGE_SETTINGS.S2.maxTokens;
  const effort = STAGE_SETTINGS.S2.effort;
  const outputModel = { ...OUTPUT_ASSUMPTION.S2 };
  const def = makeS2Stage({ db: ctx.db, runId, model, effort, maxTokens, prompt, snapshotRunId: cohort.snapshotRunId, snapshotRows: cohort.snapshotRows, plan, outputModel });
  const params = stageParams({
    stage: 'S2', mode: o.mode, prompt, maxTokens, effort, snapshotRunId: cohort.snapshotRunId, s1RunId: cohort.s1.id, plan,
    extra: {
      seeds: { cap_seed: cohort.capSeed, ...(cohort.pilot ? { pilot_seed: cohort.pilot.seed } : {}) },
      ...(cohort.pilot ? { pilot_sample_sha256: cohort.pilot.sha256 } : {}),
      output_model: recordedOutputModel(outputModel),
      thresholds: cohort.s1.params.thresholds ?? null,
      narrated_reading: 'S2 flags it; such tellings leave the study and a person left with < 2 tellings drops out (applied when S3 is planned)',
    },
  });
  return {
    def, scope: o.mode === 'pilot' ? 'pilot' : o.mode === 'full' ? 'full' : null, snapshotRunId: cohort.snapshotRunId, params,
    groups: new Map(plan.people.map((p) => [p.person_code, p.group])), s1RunId: cohort.s1.id,
    notes: [`${plan.people.length} people, ${def.keys.length} tellings to code${plan.reuse ? ` (${plan.reuse.videos.length} reused from ${plan.reuse.s2_run_id})` : ''}`],
  };
}

/** Rebuilds the stage from a stored run row (submit, resume). Re-checks the prompt hash and the stored plan hash. */
export async function s2FromRun(ctx: EngineCtx, run: RunRow, env: Env): Promise<StageDef> {
  void env;
  assertPlanIntact(run);
  const prompt = promptOfRun(run, STAGE_SETTINGS.S2.promptName);
  const snapshotRunId = String(run.params.snapshot_run_id);
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  return makeS2Stage({
    db: ctx.db, runId: run.id, model: run.model, effort: run.effort as 'medium', maxTokens: Number(run.params.max_tokens), prompt,
    snapshotRunId, snapshotRows: rows, plan: run.params.plan as S2Plan,
    // the requests are rebuilt with the output model the run was estimated under (a run that records none is the legacy length-based model)
    outputModel: s2OutputModelOfRun(run.params),
  });
}
