/**
 * S7 loader: reads the rt_* tables of one completed S4 run, READ-ONLY (select only; the guarded client has no other verb for non-rt
 * tables and this module never calls insert or update). It returns RawS7Data for assemble.ts and the run's recorded metadata.
 *
 * What it reads, for one S4 run id:
 *   rt_runs            the S4 run (status must be completed; its recorded plan must still hash to plan_sha256) and its recorded settings
 *   rt_alignments      check_role 'primary' rows of the run (every attempt)
 *   rt_details         the details and telling codes of the S3 run the plan names (and the reused run of a long run), via s4/stage.ts
 *   rt_snapshot        dates, titles and descriptions of the run's snapshot (through readSnapshot, which refuses an incomplete snapshot), and each person's
 *                      number of videos in it, before de-duplication (PROTOCOL 4.6)
 *   rt_segments        S2 spans, to measure each telling's experiencer word count
 *   rt_latest_marks    the owner's s4_contradiction_review rulings, only for the run's own CONTRADICTORY alignment ids (latest owner mark per id);
 *                      for an align-v3 composed run, for its recorded review items, keyed by detail pair ('v3cx:<a>:<b>', s4/v3-review.ts)
 *   nde_vids           transcripts, ONLY to count the experiencer's words; each page is checked against the frozen SHA-256 first, the text is
 *                      discarded after counting, and no text is stored or printed.
 */
import { assertPlanIntact, chunk } from '../lib/stage-common';
import { spanRuleOfRun, type SpanRule } from '../lib/config';
import { prepareTranscript } from '../lib/quotes';
import { tokensOf } from '../lib/text';
import { fetchVerifiedTranscripts, readSnapshot } from '../lib/snapshot';
import { selectAllKeyset, type Db } from '../lib/supabase';
import { readS3DetailsFor, type S4Plan } from '../s4/stage';
import { readS2SegmentsFor, segInfos } from '../s3/stage';
import type { StoredSegment } from '../s2/logic';
import type { RawAlignment, RawDetail, RawS7Data } from './assemble';
import { readOnlyDb } from './readonly';
import { V3_REVIEW_TARGET_PREFIX, detailKey, isV4Run, resolveV4Run, reviewTargetId, v3ReviewOf, v4RepeatsOf, v4SupplementaryOf } from '../s4/v3-review';

export class S7LoadError extends Error {
  constructor(message: string) { super(message); this.name = 'S7LoadError'; }
}

export interface RunMeta {
  run_id: string;
  snapshot_run_id: string;
  s3_run_id: string;
  s2_run_id: string;
  scope: string | null;
  /** The model id recorded on the S4 run (read from the database, never written in code), and the version the API reported. */
  model: string | null;
  model_version: string | null;
  prompt_sha256: string | null;
  span_rule: SpanRule;
  cutoff_ts: string | null;
  git_sha: string | null;
  /**
   * Whether this run can give the confirmatory analysis: PROTOCOL 8b (every result comes from the full re-run) and PROTOCOL 13, 2026-12-07
   * decision 1 (the long run is never pooled into C1 or C2). Only a run with scope 'full' that is not a long run qualifies.
   */
  confirmatory: boolean;
  /** Why not, when it does not. */
  notConfirmatoryReason: string | null;
  /** align-v4: steps answered in session instead of the Batch API (PROTOCOL §13 2026-12-11), with the run and the model recorded; absent otherwise. */
  answered_in_session?: Record<string, { run: string; model: string | null }>;
}

/** Words in the experiencer's spans of one telling (PROTOCOL 4.4: the unit of length). Null when S2 left no usable segment. */
export function experiencerWordCount(text: string, segmentRows: ReadonlyArray<StoredSegment>, rule: SpanRule): number | null {
  const nt = prepareTranscript(text);
  const spans = segInfos(segmentRows, rule, nt.normalized.length).filter((s) => s.speaker === 'EXPERIENCER');
  if (spans.length === 0) return null;
  let words = 0;
  for (const s of spans) {
    // the same tokenizer as the set-piece words (lib/text.ts tokensOf = tokenize(normalize(text)))
    words += tokensOf(nt.normalized.slice(s.start, s.endExcl)).length;
  }
  return words;
}

export interface Loaded { raw: RawS7Data; meta: RunMeta }

export async function loadS7(dbIn: Db, s4RunId: string, log: (line: string) => void = () => {}): Promise<Loaded> {
  const db = readOnlyDb(dbIn);          // S7 can only select: a write would throw
  // ---- the run ----
  const { data: runData, error: runErr } = await db.from('rt_runs').select('id, stage, scope, status, model, model_version, params, git_sha, snapshot_run_id').eq('id', s4RunId);
  if (runErr) throw new S7LoadError(`read rt_runs failed: ${runErr.message}`);
  const run0 = ((runData ?? []) as unknown as Array<{ id: string; stage: string; scope: string | null; status: string; model: string | null; model_version: string | null; params: Record<string, any>; git_sha: string | null; snapshot_run_id: string | null }>)[0];
  if (!run0) throw new S7LoadError(`no rt_runs row "${s4RunId}"`);
  // align-v4: its supplementary details' placeholder ids resolved to their rt_details ids (SELECT only)
  const run = await resolveV4Run(db, run0);
  if (run.stage !== 'S4') throw new S7LoadError(`run ${s4RunId} is stage ${run.stage}, not S4`);
  if (run.status !== 'completed') throw new S7LoadError(`S4 run ${s4RunId} has status "${run.status}", not "completed"`);
  if (run.params.recall_check) throw new S7LoadError(`run ${s4RunId} is a recall-check run; S7 reads the primary S4 run`);
  if (run.params.v3 && run.params.v3.step !== 'compose') throw new S7LoadError(`run ${s4RunId} is an align-v3 ${String(run.params.v3.step)} step run; S7 reads the composed run (<base>-c1 or a later compose version)`);
  if (!run.params.v3 && run.params.v4 && run.params.v4.step !== 'compose') throw new S7LoadError(`run ${s4RunId} is an align-v4 ${String(run.params.v4.step)} step run; S7 reads the composed run (<base>-c1 or a later compose version)`);
  if (!run.params.v3 && run.params.v4?.arm === 'e') throw new S7LoadError(`run ${s4RunId} is align-v4 arm E (information only, PROTOCOL 13); S7 reads the primary composed run`);
  assertPlanIntact(run);
  const plan = run.params.plan as S4Plan;
  if (!plan || !Array.isArray(plan.pairs) || !Array.isArray(plan.people)) throw new S7LoadError(`S4 run ${s4RunId} records no plan`);
  const snapshotRunId = String(run.params.snapshot_run_id ?? run.snapshot_run_id);
  const spanRule = spanRuleOfRun(run.params);
  const videos = [...new Set(plan.people.flatMap((p) => p.videos))].sort();
  log(`S7 load: S4 run ${s4RunId}, ${plan.people.length} people, ${plan.pairs.length} planned pairs, ${videos.length} tellings (read-only)`);

  // ---- alignments (primary) ----
  const alignments = await selectAllKeyset<RawAlignment & Record<string, unknown>>(
    db, 'rt_alignments', 'id, pair_id, person_code, pair_kind, video_id_a, video_id_b, attempt, detail_id_a, detail_id_b, change_code, covered, valid, error', 'id',
    (q) => q.eq('run_id', s4RunId).eq('check_role', 'primary'),
  );
  if (alignments.length === 0) throw new S7LoadError(`run ${s4RunId} has no primary rt_alignments rows`);

  // ---- details and telling codes ----
  const byVideo = await readS3DetailsFor(db, { s3_run_id: plan.s3_run_id, reuse: plan.reuse }, videos);
  const details: RawDetail[] = [...byVideo.values()].flat().map((d) => ({
    id: d.id, video_id: d.video_id, attempt: d.attempt, row_kind: d.row_kind, telling_code: d.telling_code ?? null,
    segment_type: d.segment_type, origin: d.origin, quote: d.quote, valid: d.valid, term: null,
  }));
  // TEMPLATE_TERM rows carry their term in a column the shared reader does not select
  const termIds = details.filter((d) => d.telling_code === 'TEMPLATE_TERM').map((d) => d.id);
  const termOf = new Map<number, string | null>();
  for (const ids of chunk(termIds, 200)) {
    const { data, error } = await db.from('rt_details').select('id, term').in('id', ids);
    if (error) throw new S7LoadError(`read rt_details terms failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as Array<{ id: number; term: string | null }>) termOf.set(r.id, r.term);
  }
  for (const d of details) if (termOf.has(d.id)) d.term = termOf.get(d.id) ?? null;
  // align-v4: the supplementary details its rows name (rt_details rows of its look-up run, origin UNCLEAR; never in S3's own counts)
  const suppIds = v4SupplementaryOf(run) ?? [];
  for (const ids of chunk(suppIds, 200)) {
    const { data, error } = await db.from('rt_details').select('id, video_id, attempt, row_kind, telling_code, segment_type, origin, quote, valid').in('id', ids);
    if (error) throw new S7LoadError(`read rt_details (supplementary) failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as RawDetail[]) details.push({ ...r, telling_code: r.telling_code ?? null, term: null });
  }
  if (suppIds.length) log(`S7 load: ${suppIds.length} supplementary details of the align-v4 look-up (origin UNCLEAR)`);

  // ---- snapshot (dates, titles, descriptions) ----
  const allSnapshot = await readSnapshot(db, snapshotRunId);
  const wanted = new Set(videos);
  const snapRows = allSnapshot.filter((r) => wanted.has(r.video_id));
  // PROTOCOL 4.6: a person's number of videos in the snapshot = their raw rt_snapshot rows (before de-duplication, the language check and the 1,000-word minimum) (read from the frozen snapshot itself; nothing from S1 is needed)
  const snapshotVideos = new Map<string, number>();
  for (const r of allSnapshot) snapshotVideos.set(r.person_code, (snapshotVideos.get(r.person_code) ?? 0) + 1);
  const cutoff = snapRows[0]?.cutoff_ts ?? null;

  // ---- experiencer word counts (transcripts are hash-checked, counted, and dropped) ----
  const experiencerWords = new Map<string, number | null>();
  for (const page of chunk(snapRows, 20)) {
    const segs = await readS2SegmentsFor(db, { s2_run_id: plan.s2_run_id, reuse: plan.reuse }, page.map((r) => r.video_id));
    for await (const ts of fetchVerifiedTranscripts(db, page, { pageSize: 20 })) {
      for (const t of ts) experiencerWords.set(t.videoId, experiencerWordCount(t.text, segs.get(t.videoId) ?? [], spanRule));
    }
  }

  // ---- the owner's rulings on AI-reported contradictions ----
  // only the marks that target this run's AI-reported contradictions (latest mark per target and marker, from the view), read in chunks of ids
  const v3Items = v3ReviewOf(run);
  const contradictionIds = v3Items !== null
    ? [...new Set(v3Items.map((it) => reviewTargetId(it.detail_id_a, it.detail_id_b)))]
    : alignments.filter((a) => a.valid && a.change_code === 'CONTRADICTORY').map((a) => String(a.id));
  const marks: Array<{ mark_id: number; marker_id: string; marker_role: string; target_id: string; answer: string } & Record<string, unknown>> = [];
  for (const ids of chunk(contradictionIds, 200)) {
    marks.push(...await selectAllKeyset<{ mark_id: number; marker_id: string; marker_role: string; target_id: string; answer: string } & Record<string, unknown>>(
      db, 'rt_latest_marks', 'mark_id, marker_id, marker_role, mark_kind, target_id, answer', 'mark_id', (q) => q.eq('mark_kind', 's4_contradiction_review').in('target_id', ids),
    ));
  }
  const owners = [...new Set(marks.filter((m) => m.marker_role === 'owner').map((m) => m.marker_id))];
  if (owners.length > 1) throw new S7LoadError(`more than one owner marker id in rt_latest_marks (${owners.length}); S7 reads one owner's rulings`);
  const reviews = new Map<number, string>();
  const v3Reviews = new Map<string, string>();
  for (const m of marks) {
    if (m.marker_role !== 'owner') continue;
    if (v3Items !== null) {
      const k = /^v3cx:(\d+):(\d+)$/.exec(m.target_id);
      if (k && m.target_id.startsWith(V3_REVIEW_TARGET_PREFIX)) v3Reviews.set(detailKey(Number(k[1]), Number(k[2])), m.answer);
    } else if (/^\d+$/.test(m.target_id)) reviews.set(Number(m.target_id), m.answer);
  }

  const raw: RawS7Data = {
    plan: { people: plan.people.map((p) => ({ person_code: p.person_code, videos: p.videos })), pairs: plan.pairs },
    alignments, details,
    snapshot: snapRows.map((r) => ({ video_id: r.video_id, upload_date: r.upload_date, created_at_source: r.created_at_source, title: r.title, description: r.description })),
    reviews, experiencerWords, snapshotVideos,
    ...(v3Items !== null ? { v3: { items: v3Items, reviews: v3Reviews, ...(isV4Run(run) ? { repeats: v4RepeatsOf(run)!, supplementary: new Set(suppIds) } : {}) } } : {}),
  };
  const isLong = run.params.mode === 'long_run' || plan.reuse !== undefined;
  const notConfirmatoryReason = isLong ? 'a long-run run (exploratory, never pooled into C1 or C2)' : run.scope !== 'full' ? `scope ${run.scope ?? 'none'}, not the full run` : null;
  const meta: RunMeta = {
    run_id: run.id, snapshot_run_id: snapshotRunId, s3_run_id: plan.s3_run_id, s2_run_id: plan.s2_run_id, scope: run.scope,
    model: run.model, model_version: run.model_version, prompt_sha256: (run.params.prompt as { sha256?: string } | undefined)?.sha256 ?? null,
    span_rule: spanRule, cutoff_ts: cutoff, git_sha: run.git_sha,
    confirmatory: notConfirmatoryReason === null, notConfirmatoryReason,
    ...(isV4Run(run) && run.params.v4.answered_in_session ? { answered_in_session: run.params.v4.answered_in_session as Record<string, { run: string; model: string | null }> } : {}),
  };
  return { raw, meta };
}
