/**
 * S4 stage definition: plan (the pairs of tellings), request building, response storage (PROTOCOL sections 5 to 7).
 */
import { OUTPUT_ASSUMPTION, STAGE_SETTINGS, type StudyMode } from '../lib/config';
import { applyExclusions, datedVideos, exclusionFlowLines, pairsFor, type ExclusionReason, type StudyPerson } from '../lib/cohort';
import { makeRequest, customIdFor, type BuiltRequest, type EngineCtx, type Overrides, type RunRow, type StageDef, type StoreInput } from '../lib/engine';
import { wordCount } from '../lib/hash';
import { pairId } from '../lib/pairs';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtInsert, selectAllKeyset, type Db } from '../lib/supabase';
import { chunk, defaultRunId, modelFor, promptOfRun, rowCountsByRaw, snapshotMap, stageParams, assertPlanIntact } from '../lib/stage-common';
import type { Env } from '../lib/env';
import { readS2Segments, requireUpstream } from '../s3/stage';
import { isAlignable } from '../s3/logic';
import { alignmentRows, labelDetails, parseAlignment, type AlignDetail } from './logic';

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
}

export interface StoredDetail {
  id: number;
  video_id: string;
  attempt: number;
  row_kind: string;
  seq: number;
  segment_id: number | null;
  segment_type: 'NDE' | 'BACKSTORY' | null;
  origin: string | null;
  detail_text: string | null;
  quote: string | null;
  quote_verified: boolean;
  valid: boolean;
}

const DETAIL_COLUMNS = 'id, video_id, attempt, row_kind, seq, segment_id, segment_type, origin, detail_text, quote, quote_verified, valid';

export async function readS3Details(db: Db, s3RunId: string, videoIds: readonly string[]): Promise<Map<string, StoredDetail[]>> {
  const out = new Map<string, StoredDetail[]>();
  for (const ids of chunk(videoIds, 100)) {
    const rows = await selectAllKeyset<StoredDetail & Record<string, unknown>>(db, 'rt_details', DETAIL_COLUMNS, 'id', (q) => q.eq('run_id', s3RunId).in('video_id', ids as string[]));
    for (const r of rows) (out.get(r.video_id) ?? out.set(r.video_id, []).get(r.video_id)!).push(r);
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

export function alignUserMessage(textA: string, textB: string, listA: ReadonlyArray<AlignDetail>, listB: ReadonlyArray<AlignDetail>): string {
  const json = (l: ReadonlyArray<AlignDetail>) => '[\n' + l.map((d) => '  ' + JSON.stringify({ id: d.label, part: d.part, event: d.event, origin: d.origin, text: d.text, quote: d.quote })).join(',\n') + '\n]';
  return `Telling A (the earlier telling), transcript:\n\n${textA}\n\nTelling B (the later telling), transcript:\n\n${textB}\n\nDetails of telling A (JSON):\n${json(listA)}\n\nDetails of telling B (JSON):\n${json(listB)}`;
}

export const pairKey = (a: string, b: string) => `${a}_${b}`;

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
  const a = OUTPUT_ASSUMPTION.S4;

  /** Texts and labelled detail lists of the videos in `vids` (verified transcripts; details and events from S3 / S2). */
  async function load(vids: readonly string[]) {
    const texts = new Map<string, string>();
    for (const page of chunk([...new Set(vids)], 20)) for await (const ts of fetchVerifiedTranscripts(i.db, page.map(rowOf), { pageSize: 20 })) for (const t of ts) texts.set(t.videoId, t.text);
    const details = await readS3Details(i.db, i.plan.s3_run_id, vids);
    const segs = await readS2Segments(i.db, i.plan.s2_run_id, vids);
    const eventOf = new Map<number, string | null>();
    for (const rows of segs.values()) for (const r of rows) eventOf.set(r.id, r.event_id);
    return { texts, details, eventOf };
  }

  const def: StageDef = {
    stage: 'S4', passTag: STAGE_SETTINGS.S4.tag, runId: i.runId, model: i.model, effort: i.effort, maxTokens: i.maxTokens, prompt: i.prompt, keys,
    async *build(overrides?: ReadonlyMap<string, Overrides>): AsyncGenerator<BuiltRequest> {
      for (const page of chunk(keys, 10)) {
        const vids = page.flatMap((k) => [pairs.get(k)!.a, pairs.get(k)!.b]);
        const { texts, details, eventOf } = await load(vids);
        for (const key of page) {
          const p = pairs.get(key)!;
          const ta = texts.get(p.a), tb = texts.get(p.b);
          if (ta === undefined || tb === undefined) throw new Error(`transcript not returned for pair ${key}`);
          const listA = labelDetails('A', alignableOf(details.get(p.a) ?? [], eventOf));
          const listB = labelDetails('B', alignableOf(details.get(p.b) ?? [], eventOf));
          if (listA.length + listB.length === 0) throw new Error(`pair ${key} has no alignable details`);
          const units = Math.ceil(0.75 * (listA.length + listB.length));
          yield makeRequest({
            def, key, person_code: p.person_code, user: alignUserMessage(ta, tb, listA, listB), words: wordCount(ta) + wordCount(tb),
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
        const { texts, details, eventOf } = await load([p.a, p.b]);
        const ta = texts.get(p.a), tb = texts.get(p.b);
        if (ta === undefined || tb === undefined) throw new Error(`transcript not returned for pair ${input.key}`);
        const listA = labelDetails('A', alignableOf(details.get(p.a) ?? [], eventOf));
        const listB = labelDetails('B', alignableOf(details.get(p.b) ?? [], eventOf));
        const body = input.message.content?.find((b) => b.type === 'text')?.text ?? '';
        parse = parseAlignment(body, input.message.stop_reason, prepareTranscript(ta), prepareTranscript(tb), listA, listB, i.prompt.schema);
      }
      const rows = alignmentRows(c, parse);
      await rtInsert(i.db, 'rt_alignments', rows, { validateRefs: false, chunkSize: 100_000 });
      return rows.length;
    },
    rowCountsByRaw: () => rowCountsByRaw(i.db, 'rt_alignments', i.runId),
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
  const s3 = await requireUpstream(ctx, o.s3RunId ?? defaultRunId('S3', o.mode), 'S3', o.mode);
  const s3Plan = s3.params.plan as { s2_run_id: string; people: StudyPerson[] };
  const snapshotRunId = String(s3.params.snapshot_run_id);
  const all = s3Plan.people.flatMap((p) => p.videos);
  const details = await readS3Details(ctx.db, s3.id, all);
  const excludedBy = new Map<string, ExclusionReason>();
  const noEvents = new Map<number, string | null>();
  for (const v of all) if (alignableOf(details.get(v) ?? [], noEvents).length === 0) excludedBy.set(v, 'details_failed');
  const ex = applyExclusions(s3Plan.people, excludedBy);
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  const byId = snapshotMap(rows);
  const pairs: PlannedPair[] = [];
  for (const p of ex.people) {
    for (const pr of pairsFor(o.mode, datedVideos(p.videos, byId))) {
      pairs.push({ pair_id: pairId(p.person_code, pr), person_code: p.person_code, a: pr.a, b: pr.b, kind: pr.kind });
    }
  }
  const prompt = loadStagePrompt(STAGE_SETTINGS.S4.promptName);
  const model = modelFor('S4', o.env);
  const maxTokens = o.maxTokens ?? STAGE_SETTINGS.S4.maxTokens;
  const effort = STAGE_SETTINGS.S4.effort;
  const plan: S4Plan = { s3_run_id: s3.id, s2_run_id: s3Plan.s2_run_id, people: ex.people, pairs };
  const def = makeS4Stage({ db: ctx.db, runId, model, effort, maxTokens, prompt, snapshotRunId, snapshotRows: rows, plan });
  const kinds = { consecutive: pairs.filter((p) => p.kind === 'consecutive').length, first_last: pairs.filter((p) => p.kind === 'first_last').length };
  const params = stageParams({
    stage: 'S4', mode: o.mode, prompt, maxTokens, effort, snapshotRunId, s1RunId: String(s3.params.s1_run_id), plan,
    extra: {
      upstream_run_id: s3.id, upstream_plan_sha256: s3.params.plan_sha256, pairs: kinds,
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

export async function s4FromRun(ctx: EngineCtx, run: RunRow): Promise<StageDef> {
  assertPlanIntact(run);
  const prompt = promptOfRun(run, STAGE_SETTINGS.S4.promptName);
  const snapshotRunId = String(run.params.snapshot_run_id);
  const rows = await readSnapshot(ctx.db, snapshotRunId);
  if (!run.model) throw new Error(`run ${run.id} has no model recorded`);
  return makeS4Stage({
    db: ctx.db, runId: run.id, model: run.model, effort: run.effort as 'medium', maxTokens: Number(run.params.max_tokens), prompt,
    snapshotRunId, snapshotRows: rows, plan: run.params.plan as S4Plan,
  });
}
