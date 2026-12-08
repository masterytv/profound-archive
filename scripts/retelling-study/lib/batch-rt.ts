/**
 * Guarded paid submission for rt_runs: never create a paid batch without a durable, conditional record.
 * This is the book-tally protocol (scripts/book-tally/lib/batch.ts submitGuarded / resolvePending / voidPending)
 * pointed at rt_runs. The pure pieces (pending markers, custom_id rules, polling, result streaming, retry
 * classification) are imported from book-tally, not copied; only the three functions that read and
 * compare-and-set the run row are re-written here, because the originals are hard-wired to bt_runs.
 *
 *  a. compare-and-set status expected -> 'submitting' appending a durable `pending:<iso>:<n>:<sha12>` marker to
 *     batch_ids. 0 rows changed => throw; NOTHING is sent.
 *  b. batches.create with maxRetries 0 (never auto-retried: a lost response must not duplicate spend).
 *  c. record the real batch id and set status 'submitted' (retried with backoff for ~2 minutes). If that cannot
 *     be recorded the error names the batch id so a human can pass it to --adopt-batch.
 */
import type Anthropic from '@anthropic-ai/sdk';
import {
  PENDING_LOOKBACK_MS, PENDING_VOID_MIN_AGE_MS, assertValidCustomId, customIdsSha12, makePendingMarker, pollBatch,
  realBatchIds, streamResults, unresolvedMarkers,
  type BatchRequest, type MessageBatch, type PendingMarker, type PollOptions,
} from '../../book-tally/lib/batch';
import { rtUpdateRun, selectAll, type Db } from './supabase';

export { realBatchIds, unresolvedMarkers };

export interface RunState { id: string; status: string; batch_ids: string[] }

export async function readRunState(db: Db, runId: string): Promise<RunState> {
  const { data, error } = await db.from('rt_runs').select('id, status, batch_ids').eq('id', runId);
  if (error) throw new Error(`read rt_runs ${runId} failed: ${error.message}`);
  const row = (data ?? [])[0] as { id: string; status: string; batch_ids: string[] | null } | undefined;
  if (!row) throw new Error(`rt_runs ${runId} not found`);
  return { id: row.id, status: row.status, batch_ids: row.batch_ids ?? [] };
}

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export interface SubmitGuardedInput {
  db: Db;
  client: Anthropic;
  runId: string;
  /** Status the run must have right now; everything hinges on this compare-and-set. */
  expectedStatus: string;
  requests: BatchRequest[];
  now?: () => Date;
  sleep?: Sleep;
  recordRetryBudgetMs?: number;
}

export interface SubmitGuardedResult { batchId: string; marker: string }

export async function submitGuarded(i: SubmitGuardedInput): Promise<SubmitGuardedResult> {
  const { db, client, runId, expectedStatus, requests } = i;
  const sleep = i.sleep ?? defaultSleep;
  if (requests.length === 0) throw new Error('submitGuarded: no requests');
  const ids = requests.map((r) => r.custom_id);
  for (const id of ids) {
    assertValidCustomId(id);
    if (!id.startsWith(`${runId}_`)) throw new Error(`custom_id "${id}" does not start with "${runId}_"`);
  }
  if (new Set(ids).size !== ids.length) throw new Error('duplicate custom_id in requests');

  const before = await readRunState(db, runId);
  if (before.status !== expectedStatus) {
    throw new Error(`run not in expected status (concurrent or already submitted): ${runId} is "${before.status}", expected "${expectedStatus}"`);
  }
  const stale = unresolvedMarkers(before.batch_ids);
  if (stale.length > 0) {
    throw new Error(
      `run ${runId} has ${stale.length} unresolved pending submission marker(s); refusing to submit. ` +
      'Run --resume (it checks whether the batch was created) and, only if it reports not found and 30+ minutes have passed, --void-pending.',
    );
  }
  const marker = makePendingMarker(ids, (i.now ?? (() => new Date()))());
  const n = await rtUpdateRun(db, runId, { status: 'submitting', batch_ids: [...before.batch_ids, marker] }, { ifStatus: expectedStatus });
  if (n === 0) throw new Error(`run not in expected status (concurrent or already submitted): ${runId}`);

  let batch: MessageBatch;
  try {
    batch = await client.messages.batches.create({ requests }, { maxRetries: 0 });
  } catch (e) {
    throw new Error(
      `batches.create failed or its response was lost; run ${runId} stays "submitting" with marker ${marker}. ` +
      `Run --resume (it checks whether the batch was created) before ANY resubmission. Cause: ${(e as Error).message}`,
    );
  }
  await recordBatchId(db, runId, batch.id, sleep, i.recordRetryBudgetMs ?? 120_000);
  return { batchId: batch.id, marker };
}

async function recordBatchId(db: Db, runId: string, batchId: string, sleep: Sleep, budgetMs: number): Promise<void> {
  let waited = 0;
  let delay = 1000;
  let lastErr: unknown;
  for (;;) {
    try {
      const cur = await readRunState(db, runId);
      if (cur.batch_ids.includes(batchId) && cur.status !== 'submitting') return;
      const ids = cur.batch_ids.includes(batchId) ? cur.batch_ids : [...cur.batch_ids, batchId];
      const n = await rtUpdateRun(db, runId, { batch_ids: ids, status: 'submitted' }, { ifStatus: 'submitting' });
      if (n === 1) return;
      lastErr = new Error(`run ${runId} no longer "submitting" (status "${cur.status}")`);
    } catch (e) {
      lastErr = e;
    }
    if (waited >= budgetMs) break;
    const step = Math.min(delay, budgetMs - waited);
    await sleep(step);
    waited += step;
    delay *= 2;
  }
  throw new Error(
    `BATCH CREATED BUT NOT RECORDED: ${batchId} (run ${runId}). It is running and billing. ` +
    `Record it with --adopt-batch ${batchId}. Last error: ${(lastErr as Error)?.message ?? lastErr}`,
  );
}

export interface PendingResolution {
  marker: PendingMarker;
  /** 'not_found' leaves the marker UNRESOLVED (the API list can lag behind a create); callers must refuse to resubmit. */
  result: 'adopted' | 'not_found';
  batchId?: string;
}

async function batchCustomIds(client: Anthropic, batchId: string, poll?: PollOptions): Promise<string[]> {
  await pollBatch(client, batchId, poll);
  const ids: string[] = [];
  for await (const r of streamResults(client, batchId)) ids.push(r.customId);
  return ids;
}

function verifyBatchAgainstMarker(runId: string, batchId: string, ids: string[], marker: PendingMarker): void {
  const foreign = ids.filter((id) => !id.startsWith(`${runId}_`));
  if (foreign.length) throw new Error(`batch ${batchId} contains ${foreign.length} custom_id(s) not starting with "${runId}_"; refusing to adopt`);
  if (ids.length !== marker.nRequests) throw new Error(`batch ${batchId} has ${ids.length} requests, marker expects ${marker.nRequests}; refusing to adopt`);
  const sha = customIdsSha12(ids);
  if (sha !== marker.sha12) throw new Error(`batch ${batchId} custom_id hash ${sha} != marker ${marker.sha12}; refusing to adopt`);
}

function total(c: Anthropic.Messages.MessageBatchRequestCounts): number {
  return c.canceled + c.errored + c.expired + c.processing + c.succeeded;
}

async function findCandidates(client: Anthropic, marker: PendingMarker, known: ReadonlySet<string>): Promise<MessageBatch[]> {
  const since = marker.at.getTime() - PENDING_LOOKBACK_MS;
  const candidates: MessageBatch[] = [];
  for await (const b of client.messages.batches.list({ limit: 100 })) {
    if (new Date(b.created_at).getTime() < since) break;
    if (known.has(b.id)) continue;
    if (total(b.request_counts) === marker.nRequests) candidates.push(b);
  }
  return candidates;
}

export interface ResolvePendingInput {
  db: Db;
  client: Anthropic;
  runId: string;
  /** Human-chosen batch to adopt (verified before it is recorded). */
  adoptBatchId?: string;
  poll?: PollOptions;
}

/**
 * Settles every pending marker with no following real batch id by asking the API whether the batch was in fact
 * created. Call before ANY resubmission. Never auto-voids. Exactly one candidate is verified and adopted; several
 * candidates throw (the human picks with adoptBatchId); none is reported as 'not_found'.
 */
export async function resolvePending(i: ResolvePendingInput): Promise<PendingResolution[]> {
  const { db, client, runId } = i;
  const state = await readRunState(db, runId);
  const pending = unresolvedMarkers(state.batch_ids);
  if (pending.length === 0 && !i.adoptBatchId) return [];
  const known = new Set(realBatchIds(state.batch_ids));
  const results: PendingResolution[] = [];
  let ids = [...state.batch_ids];

  const record = async (marker: PendingMarker, entry: string) => {
    const at = ids.indexOf(marker.raw);
    ids = [...ids.slice(0, at + 1), entry, ...ids.slice(at + 1)];
    const fresh = await readRunState(db, runId);
    const n = await rtUpdateRun(
      db, runId,
      { batch_ids: ids, ...(fresh.status === 'submitting' ? { status: 'submitted' } : {}) },
      { ifStatus: fresh.status },
    );
    if (n === 0) throw new Error(`run ${runId} changed while recording ${entry}; retry`);
  };

  if (i.adoptBatchId) {
    const batchId = i.adoptBatchId;
    if (known.has(batchId)) throw new Error(`batch ${batchId} is already recorded on run ${runId}`);
    const batchIds = await batchCustomIds(client, batchId, i.poll);
    const sha = customIdsSha12(batchIds);
    const marker = pending.find((m) => m.sha12 === sha && m.nRequests === batchIds.length);
    if (!marker) throw new Error(`batch ${batchId} (${batchIds.length} requests, hash ${sha}) matches no unresolved marker of run ${runId}; refusing to adopt`);
    verifyBatchAgainstMarker(runId, batchId, batchIds, marker);
    await record(marker, batchId);
    return [{ marker, result: 'adopted', batchId }];
  }

  for (const marker of pending) {
    const candidates = await findCandidates(client, marker, known);
    if (candidates.length > 1) {
      throw new Error(
        `${candidates.length} batches could be the unrecorded submission for marker ${marker.raw} of run ${runId}: ` +
        candidates.map((b) => `${b.id} (created ${b.created_at})`).join(', ') + '. Choose the right one and pass it as --adopt-batch.',
      );
    }
    if (candidates.length === 0) { results.push({ marker, result: 'not_found' }); continue; }
    const batchId = candidates[0].id;
    const batchIds = await batchCustomIds(client, batchId, i.poll);
    verifyBatchAgainstMarker(runId, batchId, batchIds, marker);
    await record(marker, batchId);
    known.add(batchId);
    results.push({ marker, result: 'adopted', batchId });
  }
  return results;
}

export interface VoidPendingInput {
  db: Db;
  client: Anthropic;
  runId: string;
  /** The raw pending marker string exactly as stored in batch_ids. */
  marker: string;
  now?: () => Date;
}

/**
 * Human-triggered release of a pending marker whose batch could not be found. Refuses unless the marker is
 * unresolved, at least 30 minutes old, and a fresh listing finds no candidate batch. Writes `void:<iso>` after the
 * marker and, when nothing else is unresolved and the run is "submitting", resets it to the submittable status.
 */
export async function voidPending(i: VoidPendingInput): Promise<{ status: string; voided: string }> {
  const now = (i.now ?? (() => new Date()))();
  const state = await readRunState(i.db, i.runId);
  const marker = unresolvedMarkers(state.batch_ids).find((m) => m.raw === i.marker);
  if (!marker) throw new Error(`marker "${i.marker}" is not an unresolved pending marker of run ${i.runId}`);
  const age = now.getTime() - marker.at.getTime();
  if (age < PENDING_VOID_MIN_AGE_MS) {
    throw new Error(`refusing to void: marker is ${Math.floor(age / 60_000)} min old; wait at least ${PENDING_VOID_MIN_AGE_MS / 60_000} min (the batch list can lag behind a create)`);
  }
  const candidates = await findCandidates(i.client, marker, new Set(realBatchIds(state.batch_ids)));
  if (candidates.length > 0) {
    throw new Error(`refusing to void: ${candidates.length} batch(es) now match marker ${marker.raw}: ${candidates.map((b) => `${b.id} (created ${b.created_at})`).join(', ')}. Adopt the right one with --adopt-batch.`);
  }
  const voided = `void:${now.toISOString()}`;
  const at = state.batch_ids.indexOf(marker.raw);
  const ids = [...state.batch_ids.slice(0, at + 1), voided, ...state.batch_ids.slice(at + 1)];
  const reset = state.status === 'submitting' && unresolvedMarkers(ids).length === 0;
  const n = await rtUpdateRun(i.db, i.runId, { batch_ids: ids, ...(reset ? { status: 'estimated' } : {}) }, { ifStatus: state.status });
  if (n === 0) throw new Error(`run ${i.runId} changed while voiding; retry`);
  return { status: reset ? 'estimated' : state.status, voided };
}

/**
 * Runs OTHER than `selfRunId` that have a pending marker (a batch creation in flight or a lost response) created within
 * `windowMs` before `now`. The guard behind "one submit at a time": the check is made right before each batch is created.
 * (Not a lock: two processes that check within the same few milliseconds could both pass; the README says to run one submit at a time.)
 */
export async function otherSubmitsInFlight(db: Db, selfRunId: string | readonly string[], now: Date, windowMs: number): Promise<Array<{ runId: string; marker: string }>> {
  const rows = await selectAll<{ id: string; batch_ids: string[] | null }>(db, 'rt_runs', 'id, batch_ids', { orderBy: 'id' });
  const out: Array<{ runId: string; marker: string }> = [];
  for (const r of rows) {
    if (typeof selfRunId === 'string' ? r.id === selfRunId : selfRunId.includes(r.id)) continue;
    for (const m of unresolvedMarkers(r.batch_ids ?? [])) {
      const age = now.getTime() - m.at.getTime();
      if (age < windowMs) out.push({ runId: r.id, marker: m.raw });
    }
  }
  return out;
}
