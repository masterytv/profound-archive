/**
 * NDE elements stage: plan (who is asked), request building, response storage (research/retelling-study/ELEMENTS-DESIGN.md sections 3 and 5).
 *
 * One request per telling, key = video id, pass tag 'el'. The input is the experiencer's own words (S2 spans) for tellings an S2 run
 * covers, else the whole transcript (the prompt says to count only the experiencer's own words). Everything about money, batches, raw
 * responses, retries and resuming is the shared engine's (lib/engine.ts); this module only supplies the StageDef.
 */
import { providerOfModel, type Provider } from '../lib/openai-batch';
import { ELEMENTS, SPAN_RULE_DEFAULT, spanRuleOfRun, type SpanRule, type StudyMode } from '../lib/config';
import { applyExclusions, assertUpstreamPilotSha, buildStudyCohort, exclusionFlowLines, readPilotShaRecord, type ExclusionReason, type StudyPerson } from '../lib/cohort';
import { fetchRun, makeRequest, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { requireEnv, type Env } from '../lib/env';
import { wordCount } from '../lib/hash';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtInsert, selectAllKeyset, type Db } from '../lib/supabase';
import { assertPlanIntact, chunk, promptOfRun, rowCountsByRaw, snapshotMap, stageParams } from '../lib/stage-common';
import { classifyTelling, type StoredSegment } from '../s2/logic';
import { readS2SegmentsFor } from '../s3/stage';
import { experiencerSpans } from '../s4/stage';
import { experiencerText, mergeSpans, type Span } from '../s4/logic';
import { ELEMENT_CODES, RETRY } from './checklist';
import {
  elementRows, failureRows, isRetryableAnswerError, markerRow, parseElements, userMessage, type ElementRowContext, type InputKind,
} from './logic';

export interface ElPlan {
  /** The S2 run whose segments gave the experiencer-only input of some tellings (null: none). */
  s2_run_id: string | null;
  span_rule: SpanRule;
  people: StudyPerson[];
  /** Tellings shown as EXPERIENCER_ONLY; every other telling of the plan is shown whole. */
  s2_videos: string[];
}

export const ELEMENTS_TABLE = 'rt_elements';

/** True when the elements migration is applied (the table answers a read). Any other error is rethrown. */
export async function elementsTableExists(db: Db): Promise<boolean> {
  const { error } = await db.from(ELEMENTS_TABLE).select('id').limit(1);
  if (!error) return true;
  if (/does not exist|schema cache|Could not find the table/i.test(error.message)) return false;
  throw new Error(`${ELEMENTS_TABLE} probe failed: ${error.message}`);
}

export const MIGRATION_HINT = 'supabase/migrations/20261211_001_retelling_elements.sql (written for review, NOT applied by any script: staging and production share one database)';

/**
 * The text the model is shown for one telling, and the spans a quote must lie in (null: anywhere in the transcript). A telling of the plan's
 * `s2_videos` is shown as the experiencer's own words (merged S2 spans; "[another speaker]" where anyone else spoke), every other one whole.
 */
export function shownInput(plan: ElPlan, video: string, text: string, segs: ReadonlyMap<string, StoredSegment[]>): { kind: InputKind; shown: string; spans: Span[] | null } {
  if (!plan.s2_videos.includes(video)) return { kind: 'whole', shown: text, spans: null };
  const spans = mergeSpans(experiencerSpans(segs.get(video) ?? [], plan.span_rule, text));
  if (spans.length === 0) throw new Error(`no experiencer span for ${video} in S2 run ${String(plan.s2_run_id)} (the plan expects one)`);
  return { kind: 'experiencer', shown: experiencerText(text, spans), spans };
}

export interface ElStageInput {
  db: Db;
  runId: string;
  model: string;
  prompt: StagePrompt;
  snapshotRunId: string;
  snapshotRows: ReadonlyArray<SnapshotRow>;
  plan: ElPlan;
}

export type ElStageDef = StageDef & { inputKind(video: string): InputKind };

export function makeElementsStage(i: ElStageInput): ElStageDef {
  const byId = snapshotMap(i.snapshotRows);
  const personOf = new Map<string, string>();
  const keys: string[] = [];
  for (const p of i.plan.people) for (const v of p.videos) { personOf.set(v, p.person_code); keys.push(v); }
  const s2Set = new Set(i.plan.s2_videos);
  const kindOf = (v: string): InputKind => (s2Set.has(v) ? 'experiencer' : 'whole');
  const rowOf = (v: string): SnapshotRow => {
    const r = byId.get(v);
    if (!r) throw new Error(`video ${v} of the plan is not in the snapshot`);
    return r;
  };
  const loadText = async (video: string): Promise<string> => {
    let text: string | undefined;
    for await (const ts of fetchVerifiedTranscripts(i.db, [rowOf(video)], { pageSize: 1 })) for (const t of ts) text = t.text;
    if (text === undefined) throw new Error(`transcript not returned for ${video}`);
    return text;
  };
  const s2For = (videos: string[]): Promise<Map<string, StoredSegment[]>> => (i.plan.s2_run_id && videos.some((v) => s2Set.has(v))
    ? readS2SegmentsFor(i.db, { s2_run_id: i.plan.s2_run_id }, videos.filter((v) => s2Set.has(v)))
    : Promise.resolve(new Map<string, StoredSegment[]>()));
  const ctxOf = (input: StoreInput): ElementRowContext => ({
    run_id: i.runId, snapshot_run_id: i.snapshotRunId, video_id: input.key, attempt: input.attempt, raw_response_id: input.rawId,
    model: i.model, model_version: input.modelVersion, prompt_hash: i.prompt.sha256, input_kind: kindOf(input.key),
  });
  const def: ElStageDef = {
    inputKind: kindOf,
    stage: ELEMENTS.stage, passTag: ELEMENTS.tag, runId: i.runId, model: i.model, effort: ELEMENTS.effort, maxTokens: ELEMENTS.maxTokens, prompt: i.prompt, keys,
    async *build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest> {
      for (const page of chunk(keys, ELEMENTS.page)) {
        // Transcripts are fetched page by page and checked against the frozen SHA-256 BEFORE they are used.
        const got = new Map<string, string>();
        for await (const ts of fetchVerifiedTranscripts(i.db, page.map(rowOf), { pageSize: ELEMENTS.page })) for (const t of ts) got.set(t.videoId, t.text);
        const segs = await s2For(page);
        for (const key of page) {
          const text = got.get(key);
          if (text === undefined) throw new Error(`transcript not returned for ${key}`);
          const { shown } = shownInput(i.plan, key, text, segs);
          yield makeRequest({
            def, key, person_code: personOf.get(key)!, user: userMessage(kindOf(key), shown), words: wordCount(shown),
            expectedOutputTokens: ELEMENTS.expectedOutput, overrides,
          });
        }
      }
    },
    requestMeta(key, attempt) {
      return { key, attempt, snapshot_run_id: i.snapshotRunId, s2_run_id: i.plan.s2_run_id, input_kind: kindOf(key), transcript_sha256: { [key]: rowOf(key).transcript_sha256 } };
    },
    async store(input: StoreInput): Promise<number> {
      rowOf(input.key);                                  // refuses a video that is not in the snapshot
      const c = ctxOf(input);
      let rows;
      if (input.failure !== null || input.message === null) rows = failureRows(c, input.failure ?? 'no_response');
      else {
        // Quotes are checked against the exact text that was sent: re-fetch it (hash verified) and rebuild the same view.
        const text = await loadText(input.key);
        const { spans } = shownInput(i.plan, input.key, text, await s2For([input.key]));
        const body = input.message.content?.find((b) => b.type === 'text')?.text ?? '';
        rows = elementRows(c, parseElements(body, input.message.stop_reason, prepareTranscript(text), spans, i.prompt.schema));
      }
      await rtInsert(i.db, ELEMENTS_TABLE, rows, { validateRefs: false, chunkSize: 100_000 });
      return rows.length;
    },
    rowCountsByRaw: () => rowCountsByRaw(i.db, ELEMENTS_TABLE, i.runId),
    async retryableAnswers() {
      // accepted-or-failed answers are final; a parsed-but-bad answer (not the schema, items missing, faulty items) is asked again, unless a marker says it was not
      const rows = await selectAllKeyset<{ id: number; video_id: string; attempt: number; seq: number; valid: boolean; error: string | null }>(
        i.db, ELEMENTS_TABLE, 'id, video_id, attempt, seq, valid, error', 'id', (q) => q.eq('run_id', i.runId).eq('row_kind', 'answer'),
      );
      const marked = new Set(rows.filter((r) => r.seq === 1).map((r) => `${r.video_id}|${r.attempt}`));
      return rows.filter((r) => r.seq === 0 && !r.valid && isRetryableAnswerError(r.error) && !marked.has(`${r.video_id}|${r.attempt}`)).map((r) => ({ key: r.video_id, attempt: r.attempt }));
    },
    async markNotRetried(input) {
      rowOf(input.key);
      const { count, error } = await i.db.from(ELEMENTS_TABLE).select('id', { count: 'exact', head: true }).eq('run_id', i.runId).eq('video_id', input.key).eq('attempt', input.attempt).eq('row_kind', 'answer').eq('seq', 1);
      if (error) throw new Error(`read ${ELEMENTS_TABLE} failed: ${error.message}`);
      if ((count ?? 0) > 0) return;
      const c = ctxOf({ key: input.key, attempt: input.attempt, rawId: input.rawId, modelVersion: input.modelVersion, message: null, failure: null });
      await rtInsert(i.db, ELEMENTS_TABLE, [markerRow(c, input.reason)], { validateRefs: false });
    },
  };
  return def;
}

// ---- plan -------------------------------------------------------------------------------------------------------

/**
 * Which tellings are shown as the experiencer's own words, and (pilot only) which leave. A telling an S2 run covers and classifies as usable is
 * shown as experiencer-only; one S2 does not cover is shown whole. In PILOT mode the tellings S2 excluded (narrated reading, target not found,
 * no usable NDE segment, ...) leave and a person left with fewer than 2 tellings drops out, exactly as S3 plans it, so the pilot is the same
 * set of tellings S3 and S4 used. In full mode nothing is excluded: a telling S2 could not use is simply shown whole.
 */
export function applyS2(people: ReadonlyArray<StudyPerson>, segs: ReadonlyMap<string, StoredSegment[]>, mode: StudyMode): { people: StudyPerson[]; s2Videos: string[]; notes: string[]; exclusions?: Record<string, unknown> } {
  const usable = new Set<string>();
  const excludedBy = new Map<string, ExclusionReason>();
  for (const v of people.flatMap((p) => p.videos)) {
    const rows = segs.get(v) ?? [];
    if (rows.length === 0) continue;                    // S2 does not cover this telling: shown whole
    const why = classifyTelling(rows);
    if (why) excludedBy.set(v, why); else usable.add(v);
  }
  let kept = [...people];
  const notes: string[] = [];
  let exclusions: Record<string, unknown> | undefined;
  if (mode === 'pilot') {
    const ex = applyExclusions(people, excludedBy);
    kept = ex.people;
    notes.push(...exclusionFlowLines(ex));
    exclusions = { tellings_in: ex.tellingsIn, tellings_out: ex.tellingsOut, people_dropped: ex.droppedPeople.length, by_reason: Object.fromEntries(Object.entries(ex.excluded).map(([k, v]) => [k, v.length])) };
  }
  return { people: kept, s2Videos: kept.flatMap((p) => p.videos).filter((v) => usable.has(v)), notes, ...(exclusions ? { exclusions } : {}) };
}

export interface PlanElementsOptions {
  mode: StudyMode;
  runId: string;
  snapshotRunId?: string;
  s1RunId?: string;
  pilotFile?: string;
  pilotSha?: string;
  pilotShaFile?: string;
  /** A completed S2 run: in pilot mode its plan is the sample and the tellings it excluded leave (as in S3); with `input: 'experiencer'` the tellings it covers are shown as the experiencer's own words only. */
  s2RunId?: string;
  /** What the model is shown: 'whole' (default: the full run's input condition, so the pilot measures interviewer-word leakage) or 'experiencer' (needs s2RunId). */
  input?: InputKind;
  promptVersion?: string;
  /** Who runs the model (recorded in params.provider): default by the model id prefix (lib/openai-batch.ts providerOfModel). */
  provider?: Provider;
  env: Env;
}

export interface ElPlanned {
  def: ElStageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  groups: Map<string, string | null>;
  s1RunId: string;
  notes: string[];
}

async function requireS2(ctx: EngineCtx, id: string, snapshotRunId: string | undefined, mode: StudyMode, pilotShaFile?: string): Promise<RunRow> {
  const run = await fetchRun(ctx.db, id);
  if (!run) throw new Error(`S2 run ${id} is not recorded in rt_runs`);
  if (run.stage !== 'S2') throw new Error(`run ${id} is stage ${run.stage}, not S2`);
  if (run.status !== 'completed') throw new Error(`S2 run ${id} has status "${run.status}", not "completed"`);
  assertPlanIntact(run);
  if (snapshotRunId !== undefined && String(run.params.snapshot_run_id) !== snapshotRunId) throw new Error(`S2 run ${id} used snapshot ${String(run.params.snapshot_run_id)}, not ${snapshotRunId}`);
  // the same mode in both modes (el/marking.ts refuses a mismatch too, but only after the money is spent)
  if (run.params.mode !== mode) throw new Error(`a ${mode} elements run reads a ${mode} S2 run; ${id} is mode ${String(run.params.mode)}`);
  if (mode === 'pilot') {
    if (!pilotShaFile) throw new Error('pilot mode needs the committed pilot-sample.sha256 record');
    assertUpstreamPilotSha(run.params.pilot_sample_sha256, readPilotShaRecord(pilotShaFile), id);
  }
  return run;
}

export async function planElements(ctx: EngineCtx, o: PlanElementsOptions): Promise<ElPlanned> {
  if (o.mode === 'long_run') throw new Error('the elements study has a pilot and a full run (--pilot or --full)');
  const prompt = loadStagePrompt(ELEMENTS.promptName, o.promptVersion ?? ELEMENTS.promptVersion);
  const model = requireEnv(ELEMENTS.modelEnv, o.env);
  const spanRule = SPAN_RULE_DEFAULT;
  const input: InputKind = o.input ?? 'whole';
  if (input === 'experiencer' && !o.s2RunId) throw new Error('experiencer-only input needs an S2 run (--s2-run)');
  let s2Id: string | null = null;
  let people: StudyPerson[];
  let snapshotRunId: string;
  let snapshotRows: SnapshotRow[];
  let s1RunId: string;
  let thresholds: unknown = null;
  let seeds: Record<string, unknown> = {};
  let pilotSha: string | null = null;
  const notes: string[] = [];
  let s2Videos: string[] = [];
  let exclusions: Record<string, unknown> | undefined;
  const s2 = o.s2RunId ? await requireS2(ctx, o.s2RunId, o.snapshotRunId, o.mode, o.pilotShaFile) : null;
  if (s2 && o.mode === 'pilot') {
    // The pilot is the people of the pilot S2 run (the same sample S3 and S4 read); the committed sha record was checked against that run above.
    const s2Plan = s2.params.plan as { people: StudyPerson[] };
    people = s2Plan.people.map((p) => ({ person_code: p.person_code, group: p.group, videos: [...p.videos] }));
    snapshotRunId = String(s2.params.snapshot_run_id);
    snapshotRows = await readSnapshot(ctx.db, snapshotRunId);
    s1RunId = String(s2.params.s1_run_id);
    thresholds = s2.params.thresholds ?? null;
    seeds = (s2.params.seeds as Record<string, unknown> | undefined) ?? {};
    pilotSha = typeof s2.params.pilot_sample_sha256 === 'string' ? s2.params.pilot_sample_sha256 : null;
  } else {
    let recordedPilotSha: string | undefined;
    if (o.mode === 'pilot') {
      const { data } = await ctx.db.from('rt_runs').select('id, params').eq('id', o.runId);
      recordedPilotSha = ((data ?? []) as unknown as Array<{ params: { pilot_sample_sha256?: string } }>)[0]?.params?.pilot_sample_sha256;
    }
    const cohort = await buildStudyCohort({
      db: ctx.db, mode: o.mode, snapshotRunId: o.snapshotRunId, s1RunId: o.s1RunId, pilotFile: o.pilotFile, pilotSha: o.pilotSha, pilotShaFile: o.pilotShaFile, recordedPilotSha, log: ctx.log,
    });
    people = cohort.people.map((p) => ({ person_code: p.person_code, group: p.group, videos: p.videos }));
    snapshotRunId = cohort.snapshotRunId;
    snapshotRows = cohort.snapshotRows;
    s1RunId = cohort.s1.id;
    thresholds = cohort.s1.params.thresholds ?? null;
    seeds = { cap_seed: cohort.capSeed, ...(cohort.pilot ? { pilot_seed: cohort.pilot.seed } : {}) };
    pilotSha = cohort.pilot ? cohort.pilot.sha256 : null;
    if (s2 && String(s2.params.snapshot_run_id) !== snapshotRunId) throw new Error(`S2 run ${s2.id} used snapshot ${String(s2.params.snapshot_run_id)}, not ${snapshotRunId}`);
  }
  if (s2) {
    s2Id = s2.id;
    const r = applyS2(people, await readS2SegmentsFor(ctx.db, { s2_run_id: s2.id }, people.flatMap((p) => p.videos)), o.mode);
    people = r.people;
    s2Videos = input === 'experiencer' ? r.s2Videos : [];
    notes.push(...r.notes);
    exclusions = r.exclusions;
  }
  const keys = people.flatMap((p) => p.videos);
  const plan: ElPlan = { s2_run_id: s2Id, span_rule: spanRule, people, s2_videos: s2Videos };
  const maxTokens = ELEMENTS.maxTokens;
  const def = makeElementsStage({ db: ctx.db, runId: o.runId, model, prompt, snapshotRunId, snapshotRows, plan });
  const params = stageParams({
    stage: ELEMENTS.stage, mode: o.mode, prompt, maxTokens, effort: ELEMENTS.effort, snapshotRunId, s1RunId, plan,
    extra: {
      model_env: ELEMENTS.modelEnv,                       // overrides the S3 stage's own variable that stageParams writes
      provider: o.provider ?? providerOfModel(model),     // 'openai': the Batch API of OpenAI through lib/openai-batch.ts; the requests, parse and storage are the same
      elements: {
        kind: 'nde-elements-v1', input, checklist: ELEMENT_CODES, retry: RETRY, input_kinds: { experiencer: s2Videos.length, whole: keys.length - s2Videos.length },
      },
      seeds,
      ...(pilotSha ? { pilot_sample_sha256: pilotSha } : {}),
      output_model: { id: ELEMENTS.outputModelId, flat_expected_output_tokens: ELEMENTS.expectedOutput },
      span_rule: spanRule,
      thresholds,
      ...(exclusions ? { exclusions } : {}),
    },
  });
  notes.push(`${people.length} people, ${keys.length} tellings to ask (${s2Videos.length} as the experiencer's own words from S2 run ${s2Id ?? '-'}, ${keys.length - s2Videos.length} as the whole transcript)`);
  return { def, scope: o.mode === 'pilot' ? 'pilot' : 'full', snapshotRunId, params, groups: new Map(people.map((p) => [p.person_code, p.group])), s1RunId, notes };
}

/** Rebuilds the stage from a stored run row (submit, resume). Re-checks the prompt hash and the stored plan hash; refuses while rt_elements does not exist. */
export async function elementsFromRun(ctx: EngineCtx, run: RunRow, o: { requireTable: boolean }): Promise<ElStageDef> {
  if (!run.params.elements) throw new Error(`run ${run.id} is not an elements run`);
  assertPlanIntact(run);
  if (o.requireTable && !(await elementsTableExists(ctx.db))) throw new Error(`the table ${ELEMENTS_TABLE} does not exist yet: apply ${MIGRATION_HINT} first (nothing was sent)`);
  const prompt = promptOfRun(run, ELEMENTS.promptName);
  const snapshotRunId = String(run.params.snapshot_run_id);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  spanRuleOfRun(run.params);
  return makeElementsStage({ db: ctx.db, runId: run.id, model: run.model, prompt, snapshotRunId, snapshotRows: await readSnapshot(ctx.db, snapshotRunId), plan: run.params.plan as ElPlan });
}
