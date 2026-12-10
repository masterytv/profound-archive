/**
 * S4 stage definition: plan (the pairs of tellings), request building, response storage (PROTOCOL sections 5 to 7).
 */
import { ALIGN_ORDER_SEED, OUTPUT_ASSUMPTION, RECALL_ORDER_SEED, RECALL_PAIRS, RECALL_SEED, RETRY_ALLOWANCE_EXHAUSTED, RETRY_REFUSED_BY_CAP, STAGE_SETTINGS, SPAN_RULE_TILED, S4_PROMPT_VERSION, S4_INCOMPLETE_SHARE, INCOMPLETE_MARKER_SUFFIX, outputModelOfRun, recordedOutputModel, S4_LEGACY_OUTPUT_MODEL, S4_OUTPUT_MODEL_ID, spanRuleOfRun, type OutputModel, type SpanRule, type StudyMode } from '../lib/config';
import { groupByRun, type Reuse } from '../lib/reuse';
import { applyExclusions, assertUpstreamPilotSha, datedVideos, readPilotShaRecord, exclusionFlowLines, failedForGoodReason, pairsFor, type ExclusionReason, type StudyPerson } from '../lib/cohort';
import { makeRequest, customIdFor, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { wordCount } from '../lib/hash';
import { pairId } from '../lib/pairs';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtInsert, selectAllKeyset, type Db } from '../lib/supabase';
import { chunk, defaultRunId, modelFor, promptOfRun, rowCountsByRaw, snapshotMap, stageParams, assertPlanIntact } from '../lib/stage-common';
import type { Env } from '../lib/env';
import { readS2SegmentsFor, requireUpstream, spansOfTelling } from '../s3/stage';
import type { StoredSegment } from '../s2/logic';
import { isAlignable } from '../s3/logic';
import { readSameEventFlow, sameEventFlowLines } from './flow';
import { readRecallComparison, recallModelEnv, recallParams, recallPlan, recallReportLines, RecallCheckError } from './recall';
import { SAME_EVENT_UNVERIFIED, alignmentRows, assignmentSwapped, experiencerText, labelDetails, mergeSpans, parseAlignment, type AlignDetail, type CheckRole, type Span } from './logic';

export interface PlannedPair {
  pair_id: string;
  person_code: string;
  a: string;
  b: string;
  kind: 'consecutive' | 'first_last';
}

export interface S4Plan {
  s3_run_id: string;
  s2_run_id: string;
  people: StudyPerson[];
  pairs: PlannedPair[];
  /** Long run only: tellings whose S2 / S3 rows come from the full run (this plan's s2_run_id / s3_run_id hold only the extras). */
  reuse?: Reuse;
}

export interface StoredDetail {
  id: number;
  video_id: string;
  attempt: number;
  row_kind: string;
  telling_code?: string | null;
  seq: number;
  segment_id: number | null;
  segment_type: 'NDE' | 'BACKSTORY' | null;
  origin: string | null;
  detail_text: string | null;
  quote: string | null;
  quote_verified: boolean;
  /** S3's own normalised offset of the quote (align-v3 places the detail and its context there) */
  quote_norm_offset?: number | null;
  valid: boolean;
  error?: string | null;
}

const DETAIL_COLUMNS = 'id, video_id, attempt, row_kind, telling_code, seq, segment_id, segment_type, origin, detail_text, quote, quote_verified, quote_norm_offset, valid, error';

export async function readS3Details(db: Db, s3RunId: string, videoIds: readonly string[]): Promise<Map<string, StoredDetail[]>> {
  const out = new Map<string, StoredDetail[]>();
  for (const ids of chunk(videoIds, 100)) {
    const rows = await selectAllKeyset<StoredDetail & Record<string, unknown>>(db, 'rt_details', DETAIL_COLUMNS, 'id', (q) => q.eq('run_id', s3RunId).in('video_id', ids as string[]));
    for (const r of rows) (out.get(r.video_id) ?? out.set(r.video_id, []).get(r.video_id)!).push(r);
  }
  return out;
}

/**
 * rt_details of the given videos, each read from the run that holds it (the long run reuses the full run's rows).
 * SET_PIECE is the exception: it depends on ALL tellings of a person, so for a reused telling the full run's SET_PIECE rows
 * (computed over the full run's fewer tellings) are dropped and the long run's own rows (recomputed over every telling of the
 * person by code, s3 finalize) are read instead. Never a mix of the two.
 */
export async function readS3DetailsFor(db: Db, src: { s3_run_id: string; reuse?: Reuse }, videoIds: readonly string[]): Promise<Map<string, StoredDetail[]>> {
  const out = new Map<string, StoredDetail[]>();
  const reusedRun = src.reuse?.s3_run_id;
  const reusedIds: string[] = [];
  for (const [run, ids] of groupByRun(videoIds, src.s3_run_id, src.reuse, reusedRun)) {
    const fromReused = run !== src.s3_run_id;
    if (fromReused) reusedIds.push(...ids);
    for (const [v, rows] of await readS3Details(db, run, ids)) out.set(v, fromReused ? rows.filter((r) => r.telling_code !== 'SET_PIECE') : rows);
  }
  if (reusedIds.length) {
    for (const [v, rows] of await readS3Details(db, src.s3_run_id, reusedIds)) {
      const sp = rows.filter((r) => r.telling_code === 'SET_PIECE');
      if (sp.length) out.set(v, [...(out.get(v) ?? []), ...sp]);
    }
  }
  return out;
}

/** Alignable details of one telling (final attempt), in rt_details id order, without labels. */
export function alignableOf(rows: ReadonlyArray<StoredDetail>, eventOfSegment: ReadonlyMap<number, string | null>): Array<Omit<AlignDetail, 'label'>> {
  if (rows.length === 0) return [];
  const attempt = Math.max(...rows.map((r) => r.attempt));
  return rows
    .filter((r) => r.attempt === attempt && r.row_kind === 'detail' && isAlignable(r) && r.segment_type !== null && r.quote !== null && r.detail_text !== null)
    .map((r) => ({
      id: r.id, part: r.segment_type!, event: r.segment_id !== null ? (eventOfSegment.get(r.segment_id) ?? null) : null,
      origin: r.origin!, text: r.detail_text!, quote: r.quote!,
    }));
}

/**
 * The user message. BLINDED (PROTOCOL 13, 2026-12-07 decision 2): the tellings are "A" and "B" only, nothing says which is earlier,
 * and a detail's part (NDE / BACKSTORY) is not in the JSON (it stays in `AlignDetail.part`, for code).
 */
export function alignUserMessage(textA: string, textB: string, listA: ReadonlyArray<AlignDetail>, listB: ReadonlyArray<AlignDetail>): string {
  const json = (l: ReadonlyArray<AlignDetail>) => '[\n' + l.map((d) => '  ' + JSON.stringify({ id: d.label, event: d.event, origin: d.origin, text: d.text, quote: d.quote })).join(',\n') + '\n]';
  return `Telling A, transcript:\n\n${textA}\n\nTelling B, transcript:\n\n${textB}\n\nDetails of telling A (JSON):\n${json(listA)}\n\nDetails of telling B (JSON):\n${json(listB)}`;
}

/** 'not_retried_allowance' / 'not_retried_cap' / 'no_api_answer' when the final attempt of a telling's S3 request failed without a model answer; else null. */
export function notRetriedReason(rows: ReadonlyArray<Pick<StoredDetail, 'attempt' | 'error'>>): ExclusionReason | null {
  if (rows.length === 0) return null;
  const top = Math.max(...rows.map((r) => r.attempt));
  const cur = rows.filter((r) => r.attempt === top);
  return failedForGoodReason(cur.map((r) => r.error));
}

export const pairKey = (a: string, b: string) => `${a}_${b}`;

/**
 * align-v2: answers (pair and attempt) with a same_event_yes judgement that left out MORE than S4_INCOMPLETE_SHARE of the listed details.
 * Listed = the distinct details named by the answer's rows (every listed detail has a row: aligned, invalid or 'detail_not_aligned').
 */
export function incompleteAnswers(rows: ReadonlyArray<{ video_id_a: string; video_id_b: string; attempt: number; error: string | null; detail_id_a: number | null; detail_id_b: number | null }>): Map<string, { key: string; attempt: number }> {
  const by = new Map<string, { key: string; attempt: number; yes: boolean; listed: Set<string>; missing: number }>();
  for (const r of rows) {
    const k = `${pairKey(r.video_id_a, r.video_id_b)}|${r.attempt}`;
    const g = by.get(k) ?? by.set(k, { key: pairKey(r.video_id_a, r.video_id_b), attempt: r.attempt, yes: false, listed: new Set(), missing: 0 }).get(k)!;
    if (r.error === 'same_event_yes') g.yes = true;
    if (r.detail_id_a !== null) g.listed.add(`a${r.detail_id_a}`);
    if (r.detail_id_b !== null) g.listed.add(`b${r.detail_id_b}`);
    if (r.error === 'detail_not_aligned') g.missing++;
  }
  const out = new Map<string, { key: string; attempt: number }>();
  for (const [k, g] of by) if (g.yes && g.listed.size > 0 && g.missing / g.listed.size > S4_INCOMPLETE_SHARE) out.set(k, { key: g.key, attempt: g.attempt });
  return out;
}

export interface S4StageInput {
  db: Db;
  runId: string;
  model: string;
  effort: (typeof STAGE_SETTINGS)['S4']['effort'];
  maxTokens: number;
  prompt: StagePrompt;
  snapshotRunId: string;
  snapshotRows: ReadonlyArray<SnapshotRow>;
  plan: S4Plan;
  /** Seed of the A/B assignment (which telling the model sees as A). Recorded in rt_runs.params. */
  orderSeed?: string;
  /** Output model the requests are sized with; a new plan records it in params.output_model, a stored run is rebuilt with it. */
  outputModel?: OutputModel;
  /** Span rule the experiencer spans are built with; a new plan records it in params.span_rule, a stored run is rebuilt with it. */
  spanRule: SpanRule;
  /** 'recall_check' for the second model's re-alignment of sampled pilot pairs (PROTOCOL 8a); default 'primary'. */
  checkRole?: CheckRole;
  /** Code-only report once every request of a run is resolved (the recall check prints its disagreements here). */
  finalize?: () => Promise<string[]>;
}

/** The experiencer's spans of one telling under a span rule (the only places an S4 quote may be found). */
export function experiencerSpans(rows: ReadonlyArray<StoredSegment>, rule: SpanRule, text: string): Span[] {
  return spansOfTelling(rows, rule, text).filter((x) => x.speaker === 'EXPERIENCER').map((x) => ({ start: x.start, endExcl: x.endExcl }));
}

/** Rows already stored for one raw response of this run (rt_alignments has no unique key, see the README). */
async function storedRowCount(db: Db, runId: string, rawId: number): Promise<number> {
  const { count, error } = await db.from('rt_alignments').select('id', { count: 'exact', head: true }).eq('run_id', runId).eq('raw_response_id', rawId);
  if (error) throw new Error(`read rt_alignments failed: ${error.message}`);
  return count ?? 0;
}

export function makeS4Stage(i: S4StageInput): StageDef {
  const byId = snapshotMap(i.snapshotRows);
  const rowOf = (v: string): SnapshotRow => {
    const r = byId.get(v);
    if (!r) throw new Error(`video ${v} of the plan is not in the snapshot`);
    return r;
  };
  const pairs = new Map(i.plan.pairs.map((p) => [pairKey(p.a, p.b), p]));
  const keys = [...pairs.keys()];
  const a = i.outputModel ?? OUTPUT_ASSUMPTION.S4;
  const role: CheckRole = i.checkRole ?? 'primary';
  const orderSeed = i.orderSeed ?? ALIGN_ORDER_SEED;
  /** align-v2 and later: experiencer-only transcripts, and incomplete answers are retried (S4_INCOMPLETE_SHARE). */
  const experiencerOnly = i.prompt.version !== 'v1';

  /** Texts and labelled detail lists of the videos in `vids` (verified transcripts; details and events from S3 / S2). */
  async function load(vids: readonly string[]) {
    const texts = new Map<string, string>();
    for (const page of chunk([...new Set(vids)], 20)) for await (const ts of fetchVerifiedTranscripts(i.db, page.map(rowOf), { pageSize: 20 })) for (const t of ts) texts.set(t.videoId, t.text);
    const details = await readS3DetailsFor(i.db, i.plan, vids);
    const segs = await readS2SegmentsFor(i.db, i.plan, vids);
    const eventOf = new Map<number, string | null>();
    for (const rows of segs.values()) for (const r of rows) eventOf.set(r.id, r.event_id);
    // Where the experiencer is speaking, per telling: the only places a quote may be found (S2 segments of the final attempt).
    const spans = new Map<string, Span[]>();
    for (const [v, rows] of segs) {
      const text = texts.get(v);
      if (text === undefined) throw new Error(`transcript not returned for ${v}`);
      spans.set(v, experiencerSpans(rows, i.spanRule, text));
    }
    return { texts, details, eventOf, spans };
  }

  const def: StageDef = {
    stage: 'S4', passTag: STAGE_SETTINGS.S4.tag, runId: i.runId, model: i.model, effort: i.effort, maxTokens: i.maxTokens, prompt: i.prompt, keys,
    async *build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest> {
      for (const page of chunk(keys, 10)) {
        const vids = page.flatMap((k) => [pairs.get(k)!.a, pairs.get(k)!.b]);
        const { texts, details, eventOf, spans } = await load(vids);
        for (const key of page) {
          const p = pairs.get(key)!;
          const ta = texts.get(p.a), tb = texts.get(p.b);
          if (ta === undefined || tb === undefined) throw new Error(`transcript not returned for pair ${key}`);
          // blinding: the model's A is the later telling for about half of the pairs (drawn from the seed), mapped back in store()
          const swapped = assignmentSwapped(orderSeed, p.pair_id);
          const [mva, mvb] = swapped ? [p.b, p.a] : [p.a, p.b];
          const listA = labelDetails('A', alignableOf(details.get(mva) ?? [], eventOf));
          const listB = labelDetails('B', alignableOf(details.get(mvb) ?? [], eventOf));
          if (listA.length + listB.length === 0) throw new Error(`pair ${key} has no alignable details`);
          const units = Math.ceil(0.75 * (listA.length + listB.length));
          // align-v2: the model sees only the experiencer's words (PROTOCOL 13, 2026-12-09); align-v1 runs are rebuilt as they were sent
          const shown = (v: string, t: string) => (experiencerOnly ? experiencerText(t, spans.get(v) ?? []) : t);
          const sa = shown(mva, swapped ? tb : ta), sb = shown(mvb, swapped ? ta : tb);
          yield makeRequest({
            def, key, person_code: p.person_code, user: alignUserMessage(sa, sb, listA, listB), words: wordCount(sa) + wordCount(sb),
            expectedOutputTokens: Math.ceil(a.thinking + units * a.perUnit), overrides,
          });
        }
      }
    },
    requestMeta(key, attempt) {
      const p = pairs.get(key);
      if (!p) throw new Error(`unknown pair ${key}`);
      return {
        key, attempt, pair_id: p.pair_id, snapshot_run_id: i.snapshotRunId, s3_run_id: i.plan.s3_run_id,
        transcript_sha256: { [p.a]: rowOf(p.a).transcript_sha256, [p.b]: rowOf(p.b).transcript_sha256 },
      };
    },
    async store(input: StoreInput): Promise<number> {
      const p = pairs.get(input.key);
      if (!p) throw new Error(`unknown pair ${input.key}`);
      const c = {
        run_id: i.runId, snapshot_run_id: i.snapshotRunId, pair_id: p.pair_id, person_code: p.person_code, pair_kind: p.kind,
        video_id_a: p.a, video_id_b: p.b, attempt: input.attempt, raw_response_id: input.rawId, model: i.model, model_version: input.modelVersion,
        prompt_hash: i.prompt.sha256,
      };
      let parse;
      if (input.failure !== null || input.message === null) {
        parse = { kind: 'failed' as const, error: input.failure ?? 'no_response' };
      } else {
        const { texts, details, eventOf, spans } = await load([p.a, p.b]);
        const ta = texts.get(p.a), tb = texts.get(p.b);
        if (ta === undefined || tb === undefined) throw new Error(`transcript not returned for pair ${input.key}`);
        const swapped = assignmentSwapped(orderSeed, p.pair_id);
        const [mva, mvb] = swapped ? [p.b, p.a] : [p.a, p.b];
        const listA = labelDetails('A', alignableOf(details.get(mva) ?? [], eventOf));
        const listB = labelDetails('B', alignableOf(details.get(mvb) ?? [], eventOf));
        const body = input.message.content?.find((b) => b.type === 'text')?.text ?? '';
        // align-v2: quotes are checked against the spans as shown (merged where they touch; s4/logic.ts mergeSpans)
        const shownSpans = (v: string) => (experiencerOnly ? mergeSpans(spans.get(v) ?? []) : spans.get(v) ?? []);
        parse = parseAlignment(body, input.message.stop_reason, prepareTranscript(swapped ? tb : ta), prepareTranscript(swapped ? ta : tb), listA, listB, i.prompt.schema, shownSpans(mva), shownSpans(mvb), swapped);
      }
      // rt_alignments has no unique key: look for rows of this response first, so a second --resume that overlaps the first
      // (or a re-run after a lost reply) cannot insert them twice; and check afterwards that nobody else did meanwhile.
      const already = await storedRowCount(i.db, i.runId, input.rawId);
      if (already > 0) return already;
      const rows = alignmentRows(c, parse, role);
      await rtInsert(i.db, 'rt_alignments', rows, { validateRefs: false, chunkSize: 100_000 });
      const after = await storedRowCount(i.db, i.runId, input.rawId);
      if (after !== rows.length) {
        throw new Error(`rt_alignments holds ${after} rows for raw response ${input.rawId} of run ${i.runId} but ${rows.length} were just written: two --resume processes overlapped. Stop all runs of this script and tell a human (rows are append-only; the lowest ids are the first write).`);
      }
      return rows.length;
    },
    rowCountsByRaw: () => rowCountsByRaw(i.db, 'rt_alignments', i.runId),
    async retryableAnswers() {
      // unverified-evidence answers, and (align-v2) incomplete ones, minus those already marked "not retried" (allowance used / refused by
      // the cap; an incomplete answer's marker carries INCOMPLETE_MARKER_SUFFIX): those are final
      const markers = [RETRY_ALLOWANCE_EXHAUSTED, RETRY_REFUSED_BY_CAP];
      const rows = await selectAllKeyset<{ id: number; video_id_a: string; video_id_b: string; attempt: number; error: string | null; detail_id_a: number | null; detail_id_b: number | null }>(
        i.db, 'rt_alignments', 'id, video_id_a, video_id_b, attempt, error, detail_id_a, detail_id_b', 'id',
        (q) => experiencerOnly ? q.eq('run_id', i.runId) : q.eq('run_id', i.runId).in('error', [SAME_EVENT_UNVERIFIED, ...markers]),
      );
      const id = (r: { video_id_a: string; video_id_b: string; attempt: number }) => `${pairKey(r.video_id_a, r.video_id_b)}|${r.attempt}`;
      const isMarker = (e: string | null) => e !== null && markers.some((m) => e === m || e === m + INCOMPLETE_MARKER_SUFFIX);
      const final = new Set(rows.filter((r) => isMarker(r.error)).map(id));
      const want = new Map<string, { key: string; attempt: number; lowPriority?: boolean }>();
      for (const r of rows) if (r.error === SAME_EVENT_UNVERIFIED) want.set(id(r), { key: pairKey(r.video_id_a, r.video_id_b), attempt: r.attempt });
      if (experiencerOnly) {
        // an incomplete answer stays in if not retried; an unverified one is excluded: unverified answers get the allowance first (engine)
        for (const [k, a] of incompleteAnswers(rows)) if (!want.has(k)) want.set(k, { ...a, lowPriority: true });
      }
      return [...want].filter(([k]) => !final.has(k)).map(([, a]) => a);
    },
    async markNotRetried(input) {
      const p = pairs.get(input.key);
      if (!p) throw new Error(`unknown pair ${input.key}`);
      // an incomplete answer (it has a same_event_yes judgement; an unverified one has none) keeps its partial rows: its marker is suffixed,
      // so the flow (s4/flow.ts judgementOf) does not read it as an exclusion
      const { count: yes, error: e1 } = await i.db.from('rt_alignments').select('id', { count: 'exact', head: true }).eq('run_id', i.runId).eq('raw_response_id', input.rawId).eq('error', 'same_event_yes');
      if (e1) throw new Error(`read rt_alignments failed: ${e1.message}`);
      const reason = (yes ?? 0) > 0 ? input.reason + INCOMPLETE_MARKER_SUFFIX : input.reason;
      const { count, error } = await i.db.from('rt_alignments').select('id', { count: 'exact', head: true }).eq('run_id', i.runId).eq('raw_response_id', input.rawId).eq('error', reason);
      if (error) throw new Error(`read rt_alignments failed: ${error.message}`);
      if ((count ?? 0) > 0) return;
      const c = {
        run_id: i.runId, snapshot_run_id: i.snapshotRunId, pair_id: p.pair_id, person_code: p.person_code, pair_kind: p.kind,
        video_id_a: p.a, video_id_b: p.b, attempt: input.attempt, raw_response_id: input.rawId, model: i.model, model_version: input.modelVersion, prompt_hash: i.prompt.sha256,
      };
      await rtInsert(i.db, 'rt_alignments', alignmentRows(c, { kind: 'failed', error: reason }, role), { validateRefs: false, chunkSize: 100_000 });
    },
    ...(i.finalize ? { finalize: i.finalize } : {}),
  };
  // custom_ids must satisfy the API pattern for every key (run id + key + pass + attempt)
  for (const k of keys) customIdFor(def, k, RT_MAX_ATTEMPTS_FOR_ID);
  return def;
}

const RT_MAX_ATTEMPTS_FOR_ID = 3;

export interface PlanS4Options {
  mode: StudyMode;
  runId?: string;
  s3RunId?: string;
  maxTokens?: number;
  /** Optional assertion: the span rule the caller expects. S4 always uses (and records) the rule of its upstream S3 run (the primary run for the recall check) and throws when this differs. */
  spanRule?: SpanRule;
  /** Committed pilot record; when given (the CLI always gives it) the S3 run must descend from exactly that sample. */
  pilotShaFile?: string;
  /** Prompt version of a NEW primary run; default S4_PROMPT_VERSION. Not a CLI option: tests use it to keep checking align-v1 runs. */
  promptVersion?: string;
  env: Env;
}

export interface S4Planned {
  def: StageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  groups: Map<string, string | null>;
  s1RunId: string;
  notes: string[];
}

export async function planS4(ctx: EngineCtx, o: PlanS4Options): Promise<S4Planned> {
  const runId = o.runId ?? defaultRunId('S4', o.mode);
  // A non-default run id with no named upstream would read the DEFAULT (old) S3 run: the new run must name its S3 run explicitly.
  if (o.runId !== undefined && o.runId !== defaultRunId('S4', o.mode) && o.s3RunId === undefined) {
    throw new Error(`S4 run ${o.runId} is not the default run id (${defaultRunId('S4', o.mode)}) and no upstream S3 run is given: it would read ${defaultRunId('S3', o.mode)}. Pass --upstream-run <S3 run id>`);
  }
  const s3 = await requireUpstream(ctx, o.s3RunId ?? defaultRunId('S3', o.mode), 'S3', o.mode);
  // S4 checks quotes against the spans of the S3 run's rule: it follows its upstream S3 run, and refuses an explicit rule that differs.
  const upstreamRule = spanRuleOfRun(s3.params);
  if (o.spanRule !== undefined && o.spanRule !== upstreamRule) throw new Error(`S4 span rule ${o.spanRule} differs from upstream S3 run ${s3.id} (${upstreamRule}); S4 uses its upstream's rule`);
  const spanRule = upstreamRule;
  if (o.mode === 'pilot') {
    if (!o.pilotShaFile) throw new Error('pilot mode needs the committed pilot-sample.sha256 record (pilotShaFile); the S3 run must descend from exactly that sample');
    assertUpstreamPilotSha(s3.params.pilot_sample_sha256, readPilotShaRecord(o.pilotShaFile), s3.id);
  }
  const s3Plan = s3.params.plan as { s2_run_id: string; people: StudyPerson[]; reuse?: Reuse };
  const snapshotRunId = String(s3.params.snapshot_run_id);
  const all = s3Plan.people.flatMap((p) => p.videos);
  const details = await readS3DetailsFor(ctx.db, { s3_run_id: s3.id, reuse: s3Plan.reuse }, all);
  const excludedBy = new Map<string, ExclusionReason>();
  const noEvents = new Map<number, string | null>();
  for (const v of all) {
    const rows = details.get(v) ?? [];
    if (alignableOf(rows, noEvents).length > 0) continue;
    excludedBy.set(v, notRetriedReason(rows) ?? 'details_failed');
  }
  const ex = applyExclusions(s3Plan.people, excludedBy);
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  const byId = snapshotMap(rows);
  const pairs: PlannedPair[] = [];
  for (const p of ex.people) {
    for (const pr of pairsFor(o.mode, datedVideos(p.videos, byId))) {
      pairs.push({ pair_id: pairId(p.person_code, pr), person_code: p.person_code, a: pr.a, b: pr.b, kind: pr.kind });
    }
  }
  const prompt = loadStagePrompt(STAGE_SETTINGS.S4.promptName, o.promptVersion ?? S4_PROMPT_VERSION);
  // align-v2 shows the gaps between experiencer spans as another speaker: only true under the tiled rule (the legacy rule leaves the
  // experiencer's own invalid segments out of the spans)
  if (prompt.version !== 'v1' && spanRule !== SPAN_RULE_TILED) throw new Error(`align-${prompt.version} needs the ${SPAN_RULE_TILED} span rule; upstream S3 run ${s3.id} uses ${spanRule}`);
  const model = modelFor('S4', o.env);
  const maxTokens = o.maxTokens ?? STAGE_SETTINGS.S4.maxTokens;
  const effort = STAGE_SETTINGS.S4.effort;
  const plan: S4Plan = { s3_run_id: s3.id, s2_run_id: s3Plan.s2_run_id, people: ex.people, pairs, ...(s3Plan.reuse ? { reuse: s3Plan.reuse } : {}) };
  const outputModel = { ...OUTPUT_ASSUMPTION.S4 };
  const def = makeS4Stage({ db: ctx.db, runId, model, effort, maxTokens, prompt, snapshotRunId, snapshotRows: rows, plan, outputModel, spanRule, orderSeed: ALIGN_ORDER_SEED, finalize: async () => sameEventFlowLines(await readSameEventFlow(ctx.db, runId, pairs)) });
  const kinds = { consecutive: pairs.filter((p) => p.kind === 'consecutive').length, first_last: pairs.filter((p) => p.kind === 'first_last').length };
  const params = stageParams({
    stage: 'S4', mode: o.mode, prompt, maxTokens, effort, snapshotRunId, s1RunId: String(s3.params.s1_run_id), plan,
    extra: {
      output_model: recordedOutputModel(outputModel, S4_OUTPUT_MODEL_ID),
      span_rule: spanRule,
      upstream_run_id: s3.id, upstream_plan_sha256: s3.params.plan_sha256, pairs: kinds, order_seed: ALIGN_ORDER_SEED,
      ...(s3.params.pilot_sample_sha256 ? { pilot_sample_sha256: s3.params.pilot_sample_sha256 } : {}),
      exclusions: { tellings_in: ex.tellingsIn, tellings_out: ex.tellingsOut, people_dropped: ex.droppedPeople.length, excluded_video_ids: ex.excluded },
    },
  });
  return {
    def, scope: o.mode === 'pilot' ? 'pilot' : o.mode === 'full' ? 'full' : null, snapshotRunId, params,
    groups: new Map(ex.people.map((p) => [p.person_code, p.group])), s1RunId: String(s3.params.s1_run_id),
    notes: [...exclusionFlowLines(ex), `pairs: ${kinds.consecutive} consecutive + ${kinds.first_last} first-to-last = ${pairs.length}`],
  };
}

export interface RecallRunParams {
  primary_run_id: string;
  primary_model: string;
  model_env: string;
  check_role: 'recall_check';
  seed: string;
  sample_size: number;
  pair_ids: string[];
}

/**
 * The recall check of PROTOCOL 8a (pilot only): a separate rt_runs row that re-aligns a seeded sample of 15 pairs of the
 * completed primary pilot run with a DIFFERENT model than the primary used (RT_MODEL_RECALL, else the other configured model), with the primary run's own prompt and its own estimate and cap. Rows are stored with check_role 'recall_check'.
 */
export async function planS4Recall(ctx: EngineCtx, o: PlanS4Options & { primaryRunId?: string; sampleSize?: number }): Promise<S4Planned> {
  if (o.mode !== 'pilot') throw new RecallCheckError('the recall check is a pilot step (PROTOCOL 8a): use --pilot');
  const runId = o.runId ?? defaultRunId('S4', 'pilot').replace('-pilot-', '-recall-');
  if (o.runId !== undefined && o.runId !== defaultRunId('S4', 'pilot').replace('-pilot-', '-recall-') && o.primaryRunId === undefined) {
    throw new RecallCheckError(`recall run ${o.runId} is not the default run id and no primary S4 run is given: it would sample from ${defaultRunId('S4', o.mode)}. Pass --upstream-run <primary S4 run id>`);
  }
  const primary = await requireUpstream(ctx, o.primaryRunId ?? defaultRunId('S4', o.mode), 'S4', 'pilot');
  if (!o.pilotShaFile) throw new RecallCheckError('the recall check needs the committed pilot-sample.sha256 record (pilotShaFile); the primary run must descend from exactly that sample');
  assertUpstreamPilotSha(primary.params.pilot_sample_sha256, readPilotShaRecord(o.pilotShaFile), primary.id);
  if (primary.params.recall_check) throw new RecallCheckError(`run ${primary.id} is itself a recall check; give the primary S4 pilot run`);
  if (primary.params.v3) throw new RecallCheckError(`run ${primary.id} is an align-v3 run: its recall check is s4/align-v3.ts --recall-check`);
  if (primary.params.v4) throw new RecallCheckError(`run ${primary.id} is an align-v4 run: its recall check is s4/align-v4.ts --recall-check`);
  if (runId === primary.id) throw new RecallCheckError('the recall check needs its own run id, different from the primary run');
  if (!primary.model) throw new RecallCheckError(`primary run ${primary.id} has no model recorded`);
  const other = recallModelEnv(primary.model, o.env);
  const prompt = promptOfRun(primary, STAGE_SETTINGS.S4.promptName);        // exactly the primary run's prompt
  const snapshotRunId = String(primary.params.snapshot_run_id);
  const { plan, sampled } = recallPlan(primary.params.plan as S4Plan, RECALL_SEED, o.sampleSize ?? RECALL_PAIRS);
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  const maxTokens = o.maxTokens ?? STAGE_SETTINGS.S4.maxTokens;
  const effort = STAGE_SETTINGS.S4.effort;
  const seed = RECALL_SEED;
  const pairIds = sampled.map((p) => p.pair_id);
  const primaryId = primary.id;
  const finalize = async () => recallReportLines(await readRecallComparison(ctx.db, runId, primaryId, pairIds));
  const outputModel = { ...OUTPUT_ASSUMPTION.S4 };
  // the recall check re-aligns the primary's pairs: same span rule as the primary, so the two models are checked against the same spans
  const spanRule = spanRuleOfRun(primary.params);
  if (o.spanRule !== undefined && o.spanRule !== spanRule) throw new RecallCheckError(`recall span rule ${o.spanRule} differs from primary run ${primary.id} (${spanRule}); the recall check uses its primary's rule`);
  const def = makeS4Stage({ db: ctx.db, runId, model: other.model, effort, maxTokens, prompt, snapshotRunId, snapshotRows: rows, plan, outputModel, spanRule, checkRole: 'recall_check', finalize, orderSeed: RECALL_ORDER_SEED });
  const params = stageParams({
    stage: 'S4', mode: 'pilot', prompt, maxTokens, effort, snapshotRunId, s1RunId: String(primary.params.s1_run_id), plan,
    extra: {
      output_model: recordedOutputModel(outputModel, S4_OUTPUT_MODEL_ID),
      span_rule: spanRule,
      upstream_run_id: primary.params.upstream_run_id, upstream_plan_sha256: primary.params.upstream_plan_sha256, order_seed: RECALL_ORDER_SEED,
      ...(primary.params.pilot_sample_sha256 ? { pilot_sample_sha256: primary.params.pilot_sample_sha256 } : {}),
      recall_check: recallParams({ primaryRunId: primary.id, primaryModel: primary.model, modelEnv: other.envName, seed, sampleSize: sampled.length, poolSize: (primary.params.plan as S4Plan).pairs.length, pairIds }),
    },
  });
  return {
    def, scope: 'pilot', snapshotRunId, params,
    groups: new Map(plan.people.map((p) => [p.person_code, p.group])), s1RunId: String(primary.params.s1_run_id),
    notes: [`recall check of ${primary.id} (${primary.model}) with ${other.envName}: ${sampled.length} of ${(primary.params.plan as S4Plan).pairs.length} pilot pairs, seed ${seed}`],
  };
}

export async function s4FromRun(ctx: EngineCtx, run: RunRow): Promise<StageDef> {
  if (run.params.v3) throw new Error(`run ${run.id} is an align-v3 run: use s4/align-v3.ts`);
  if (run.params.v4) throw new Error(`run ${run.id} is an align-v4 run: use s4/align-v4.ts`);
  assertPlanIntact(run);
  const recall = run.params.recall_check as RecallRunParams | undefined;
  const prompt = promptOfRun(run, STAGE_SETTINGS.S4.promptName);
  const snapshotRunId = String(run.params.snapshot_run_id);
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  return makeS4Stage({
    db: ctx.db, runId: run.id, model: run.model, effort: run.effort as 'medium', maxTokens: Number(run.params.max_tokens), prompt,
    snapshotRunId, snapshotRows: rows, plan: run.params.plan as S4Plan, orderSeed: String(run.params.order_seed ?? ALIGN_ORDER_SEED),
    outputModel: outputModelOfRun(run.params, S4_LEGACY_OUTPUT_MODEL),
    spanRule: spanRuleOfRun(run.params),                 // none recorded = the legacy rule (rt-s4-pilot-20261207)
    ...(recall ? {
      checkRole: 'recall_check' as const,
      finalize: async () => recallReportLines(await readRecallComparison(ctx.db, run.id, recall.primary_run_id, recall.pair_ids)),
    } : { finalize: async () => sameEventFlowLines(await readSameEventFlow(ctx.db, run.id, (run.params.plan as S4Plan).pairs)) }),
  });
}

/** Read-only: the disagreement list of a recall run (`--recall-report`). */
export async function recallReport(ctx: EngineCtx, run: RunRow): Promise<string[]> {
  const recall = run.params.recall_check as RecallRunParams | undefined;
  if (!recall) throw new RecallCheckError(`run ${run.id} is not a recall check`);
  return recallReportLines(await readRecallComparison(ctx.db, run.id, recall.primary_run_id, recall.pair_ids));
}
