/**
 * S3 RE-PARSE (owner decision 2026-12-08): a new S3 run whose rows are derived from the STORED raw responses of an earlier completed S3 run under
 * another detail segment rule (lib/config.ts DETAIL_SEGMENT_RULES). Zero API spend: nothing is sent, nothing in rt_raw_responses is written. The
 * new rt_details rows reference the source's raw responses (rt_details.raw_response_id only has a foreign key to rt_raw_responses.id, no run check).
 *
 * The new run row carries the source's params (plan, plan hash, pilot sample sha, prompt, span rule, snapshot) unchanged, plus
 *   detail_segment_rule   the new rule
 *   reparse_of            { run_id, ... } the source, and what the re-parse changed (counts)
 *   reassigned_details    [[video_id, seq, from_segment_id, to_segment_id], ...] every detail whose segment changed: the model's original
 *                         segment id is kept here, and is also recoverable from the raw response (raw_response_id + seq -> segment_seq).
 * so S4 can take it as --upstream-run exactly like any S3 run.
 */
import { DETAIL_RULE_DEFAULT, detailSegmentRuleOfRun, spanRuleOfRun, type DetailSegmentRule, type StudyMode } from '../lib/config';
import { assertUpstreamPilotSha, readPilotShaRecord, CohortError } from '../lib/cohort';
import { EngineError, fetchRun, type EngineCtx, type RunRow } from '../lib/engine';
import { canonicalJson, sameJson, sha256Hex } from '../lib/hash';
import { rtInsert, selectAllKeyset } from '../lib/supabase';
import { assertRunId } from '../lib/stage-common';
import { detailRows, type ExtractParse } from './logic';
import { requireUpstream, s3FromRun, type S3StageDef } from './stage';

export interface PlanReparseOptions {
  mode: StudyMode;
  /** The NEW run id (must differ from the source). */
  runId: string;
  /** The completed S3 run whose raw responses are re-parsed. */
  sourceRunId: string;
  detailRule?: DetailSegmentRule;
  /** Committed pilot record; a pilot re-parse must descend from exactly that sample (as S3 and S4 pilot plans do). */
  pilotShaFile?: string;
}

export interface ReparsePreview {
  responses: number;
  details: number;
  validBefore: number;
  validAfter: number;
  /** Details whose segment changed under the new rule. */
  reassigned: number;
  reassignedToSameType: number;
  reassignedToOtherType: number;
  /** Of the reassigned: valid now / rejected for another reason now. */
  reassignedValid: number;
  /** `quote_outside_segment` under the source's rule. */
  outsideBefore: number;
  /** Still `quote_outside_segment` under the new rule (straddles a boundary, in no span, or occurs in several spans). */
  stillOutside: number;
  /** [video_id, detail seq, original segment id, new segment id] */
  list: Array<[string, number, number, number]>;
}

export interface ReparsePlanned {
  def: S3StageDef;
  scope: 'pilot' | 'full' | null;
  snapshotRunId: string;
  params: Record<string, unknown>;
  source: RunRow;
  preview: ReparsePreview;
  notes: string[];
}

/** The columns of a stored row a re-parse must reproduce under the source's own rule. */
const COMPARED = ['valid', 'error', 'attempt', 'segment_id', 'segment_type', 'origin', 'telling_code', 'term', 'detail_text', 'quote', 'quote_verified', 'quote_norm_offset'] as const;
type Cell = Record<(typeof COMPARED)[number], unknown>;
const SELECT_COMPARED = `id, raw_response_id, row_kind, seq, ${COMPARED.join(', ')}`;

/** The rows a parse would write for one response, by (raw response, row kind, seq). */
function cellsOf(rawId: number, attempt: number, parse: ExtractParse): Map<string, Cell> {
  const rows = detailRows({ run_id: 'x', snapshot_run_id: 'x', video_id: 'x', attempt, raw_response_id: rawId, model: 'x', model_version: null, prompt_hash: 'x' }, parse);
  return new Map(rows.map((r) => [`${rawId}|${String(r.row_kind)}|${String(r.seq)}`, Object.fromEntries(COMPARED.map((c) => [c, r[c] ?? null])) as Cell]));
}

interface DryParse {
  preview: ReparsePreview;
  /** Stored rows of the source that came from a raw response (the ones compared). */
  storedFromResponses: number;
  mismatches: number;
}

/**
 * Read-only: parses every response a re-parse stores (the final answers AND the copied not-retried failure rows, see reparseInputs) under the
 * source's own rule and under the new rule. Counts the differences between the first and the source's stored rows: every stored row that has a raw
 * response must be covered by an input, and every compared column (COMPARED) must be equal; the number of rows per response must match.
 */
async function dryParse(ctx: EngineCtx, def: S3StageDef, source: RunRow, sourceRule: DetailSegmentRule, rule: DetailSegmentRule): Promise<DryParse> {
  const inputs = await def.reparseInputs(source);
  if (inputs.length === 0) throw new EngineError(`source run ${source.id} has no stored raw responses to re-parse`);
  const stored = (await selectAllKeyset<Record<string, unknown>>(ctx.db, 'rt_details', SELECT_COMPARED, 'id', (q) => q.eq('run_id', source.id))).filter((r) => r.raw_response_id !== null);
  const storedByKey = new Map(stored.map((r) => [`${r.raw_response_id}|${r.row_kind}|${r.seq}`, r]));
  const rawIds = new Set(inputs.map((x) => x.rawId));
  const p: ReparsePreview = { responses: inputs.length, details: 0, validBefore: 0, validAfter: 0, reassigned: 0, reassignedToSameType: 0, reassignedToOtherType: 0, reassignedValid: 0, outsideBefore: 0, stillOutside: 0, list: [] };
  let mismatches = stored.filter((r) => !rawIds.has(r.raw_response_id as number)).length;       // a stored row no input accounts for
  for (const input of inputs) {
    const before = await def.parseFor(input, sourceRule);
    const after = await def.parseFor(input, rule);
    const cb = cellsOf(input.rawId, input.attempt, before);
    for (const [k, c] of cb) {
      const s = storedByKey.get(k);
      if (!s || COMPARED.some((col) => (s[col] ?? null) !== c[col])) mismatches++;
    }
    if (cb.size !== stored.filter((r) => r.raw_response_id === input.rawId).length) mismatches++;
    if (before.kind !== 'ok' || after.kind !== 'ok') continue;
    after.details.forEach((d, i) => {
      const b = before.details[i];
      p.details++;
      if (b.valid) p.validBefore++;
      if (d.valid) p.validAfter++;
      if (b.error === 'quote_outside_segment') p.outsideBefore++;
      if (d.error === 'quote_outside_segment') p.stillOutside++;
      if (d.reassigned_from_segment_id !== undefined && d.reassigned_from_segment_id !== null) {
        p.reassigned++;
        if (d.valid) p.reassignedValid++;
        if (d.segment_type !== null && d.segment_type === b.segment_type) p.reassignedToSameType++; else p.reassignedToOtherType++;
        p.list.push([input.key, d.seq, d.reassigned_from_segment_id, d.segment_id as number]);
      }
    });
  }
  p.list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  return { preview: p, storedFromResponses: stored.length, mismatches };
}

const reparseParams = (source: RunRow, sourceRule: DetailSegmentRule, p: ReparsePreview) => ({
  run_id: source.id, source_detail_segment_rule: sourceRule, source_plan_sha256: source.params.plan_sha256, raw_responses: p.responses,
  details: p.details, valid_before: p.validBefore, valid_after: p.validAfter, reassigned: p.reassigned, reassigned_same_type: p.reassignedToSameType,
  reassigned_other_type: p.reassignedToOtherType, reassigned_valid: p.reassignedValid, quote_outside_segment_before: p.outsideBefore, still_quote_outside_segment: p.stillOutside,
  api_calls: 0, cost_usd: 0,
});

export async function planS3Reparse(ctx: EngineCtx, o: PlanReparseOptions): Promise<ReparsePlanned> {
  assertRunId(o.runId);
  if (o.runId === o.sourceRunId) throw new EngineError('a re-parse needs its own run id, different from its source run');
  const rule = o.detailRule ?? DETAIL_RULE_DEFAULT;
  detailSegmentRuleOfRun({ detail_segment_rule: rule });                         // refuses an unknown value
  const source = await requireUpstream(ctx, o.sourceRunId, 'S3', o.mode);
  if (source.params.reparse_of) throw new EngineError(`run ${source.id} is itself a re-parse; give the original S3 run (the raw responses are its own)`);
  if (source.params.split_of) throw new EngineError(`run ${source.id} is a split run (second pass); it cannot be re-parsed`);
  if (o.mode === 'pilot') {
    if (!o.pilotShaFile) throw new CohortError('pilot mode needs the committed pilot-sample.sha256 record (pilotShaFile); the source S3 run must descend from exactly that sample');
    assertUpstreamPilotSha(source.params.pilot_sample_sha256, readPilotShaRecord(o.pilotShaFile), source.id);
  }
  const sourceRule = detailSegmentRuleOfRun(source.params);
  if (sourceRule === rule) throw new EngineError(`source run ${source.id} already used detail segment rule ${rule}; there is nothing to re-parse`);

  // the stage is rebuilt exactly as `--resume` rebuilds it: from the (copied) params, under the new run id and rule
  const params: Record<string, unknown> = { ...source.params, detail_segment_rule: rule };
  const def = await s3FromRun(ctx, { ...source, id: o.runId, params, status: 'estimated', batch_ids: [] });
  const d = await dryParse(ctx, def, source, sourceRule, rule);
  if (d.mismatches > 0) throw new EngineError(`re-parsing ${source.id} under its own rule (${sourceRule}) does not reproduce its ${d.storedFromResponses} stored rows that came from a response (${d.mismatches} differences in ${COMPARED.join(', ')}, or a stored row no response accounts for): the transcripts, S2 rows, prompt or code changed since it ran; refusing`);
  const p = d.preview;
  params.reparse_of = reparseParams(source, sourceRule, p);
  params.reassigned_details = p.list;
  const notes = [
    `re-parse of ${source.id} (detail segment rule ${sourceRule} -> ${rule}, span rule ${spanRuleOfRun(source.params)}): ${p.responses} stored responses, ${p.details} details, no API call, cost $0`,
    `  the source's own rule reproduces its ${d.storedFromResponses} stored rows that came from a response exactly (compared: ${COMPARED.join(', ')}); not-retried failure rows are copied; SET_PIECE rows are made again by code`,
    `  valid details ${p.validBefore} -> ${p.validAfter}; ${p.reassigned} reassigned to the span that holds their quote (${p.reassignedToSameType} same segment type, ${p.reassignedToOtherType} other type; ${p.reassignedValid} valid afterwards); ${p.outsideBefore} quote_outside_segment before, ${p.stillOutside} still`,
  ];
  return { def, scope: o.mode === 'pilot' ? 'pilot' : o.mode === 'full' ? 'full' : null, snapshotRunId: String(source.params.snapshot_run_id), params, source, preview: p, notes };
}

/**
 * Called by `--resume` after the rows are written and before the run is completed: parses again and compares what the parse gives with what
 * `--estimate` recorded in the run's params (the reassigned list and the counts), and the number of valid detail rows written with the recorded
 * valid_after. Throws (the run then stays "collecting") on any difference.
 */
export async function verifyReparse(ctx: EngineCtx, def: S3StageDef, source: RunRow, run: RunRow): Promise<void> {
  const rule = detailSegmentRuleOfRun(run.params);
  const d = await dryParse(ctx, def, source, detailSegmentRuleOfRun(source.params), rule);
  const recorded = run.params.reparse_of as Record<string, unknown> | undefined;
  const problems: string[] = [];
  if (d.mismatches > 0) problems.push(`the source's own rule no longer reproduces its stored rows (${d.mismatches} differences)`);
  if (!recorded || !sameJson(recorded, reparseParams(source, detailSegmentRuleOfRun(source.params), d.preview))) problems.push('the counts differ from params.reparse_of');
  if (!sameJson(run.params.reassigned_details, d.preview.list)) problems.push('the reassigned list differs from params.reassigned_details');
  const written = await selectAllKeyset<{ id: number; row_kind: string; valid: boolean; raw_response_id: number | null }>(ctx.db, 'rt_details', 'id, row_kind, valid, raw_response_id', 'id', (q) => q.eq('run_id', run.id));
  const validWritten = written.filter((r) => r.row_kind === 'detail' && r.valid && r.raw_response_id !== null).length;
  if (validWritten !== d.preview.validAfter) problems.push(`${validWritten} valid detail rows were written, the parse gives ${d.preview.validAfter}`);
  if (problems.length) throw new EngineError(`re-parse ${run.id} of ${source.id} does not match what its estimate recorded: ${problems.join('; ')}. The run stays "collecting"; nothing was completed. Investigate before anything reads it`);
}

/** Records the re-parse run (status 'estimated', cost and cap $0). Idempotent: the same plan again writes nothing; a different one under the same id is refused. */
export async function recordReparse(ctx: EngineCtx, r: ReparsePlanned, o: { script: string; gitSha: string | null }): Promise<'inserted' | 'same'> {
  const fingerprint = sha256Hex(canonicalJson({ reparse_of: r.params.reparse_of, rule: r.params.detail_segment_rule, plan_sha256: r.params.plan_sha256, list: r.params.reassigned_details }));
  const prev = await fetchRun(ctx.db, r.def.runId);
  if (prev) {
    if (prev.estimate?.fingerprint === fingerprint) return 'same';
    throw new EngineError(`run ${r.def.runId} is already recorded with a different re-parse (status "${prev.status}"); a run row cannot be changed, use a new --run-id`);
  }
  await rtInsert(ctx.db, 'rt_runs', {
    id: r.def.runId, stage: 'S3', scope: r.scope, snapshot_run_id: r.snapshotRunId, status: 'estimated', model: r.def.model, effort: r.def.effort,
    params: r.params,
    estimate: { fingerprint, reparse: true, requests: r.preview.responses, expected_usd: 0, total_worst_usd: 0, api_calls: 0, token_method: 'none: stored responses are re-parsed, nothing is sent' },
    estimated_cost_usd: 0, budget_usd: 0, script: o.script, git_sha: o.gitSha,
  }, { validateRefs: false });
  return 'inserted';
}
