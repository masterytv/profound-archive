/**
 * Snapshot row type, manifest, and the shared hash check that every later stage calls.
 * (PROTOCOL section 3: "If a hash no longer matches, the code stops.")
 */
import { sha256Hex } from './hash';
import { fetchTranscripts, type Transcript } from '../../book-tally/lib/transcript';
import { selectAll, type Db } from './supabase';

export interface SnapshotRow {
  video_id: string;
  person_key: string;
  person_code: string;
  transcript_column: 'subtitles_punctuated' | 'subtitles_cleaned' | 'subtitles';
  transcript_sha256: string;
  word_count: number;
  upload_date: string | null;
  created_at_source: string;
  title: string | null;
  channel_name: string | null;
  description: string | null;
  cutoff_ts: string;
}

/** Upload date, falling back to ingestion time when nde_vids.date is missing (counted and reported by callers). */
export function effectiveDateMs(r: Pick<SnapshotRow, 'upload_date' | 'created_at_source'>): number {
  return Date.parse(r.upload_date ?? r.created_at_source);
}

export const SNAPSHOT_COLUMNS =
  'video_id, person_key, person_code, transcript_column, transcript_sha256, word_count, upload_date, created_at_source, title, channel_name, description, cutoff_ts';

export class IncompleteSnapshotError extends Error {
  constructor(public readonly runId: string, public readonly reasons: readonly string[]) {
    super(`snapshot run "${runId}" is not a complete frozen snapshot; refusing to use it: ${reasons.join('; ')}`);
    this.name = 'IncompleteSnapshotError';
  }
}

export interface SnapshotRunRow {
  id: string;
  stage: string;
  status: string;
  params: { summary?: { videos?: number }; file_hashes?: { manifest_sha256?: string } } | null;
}

/**
 * A frozen snapshot is usable only if its S0 run is 'completed', the rt_snapshot row count equals the
 * video count the run recorded (params.summary.videos), and (when the run recorded one) the manifest
 * rebuilt from the stored rows has the recorded SHA-256. Throws IncompleteSnapshotError listing every reason.
 */
export function assertSnapshotComplete(runId: string, run: SnapshotRunRow | null, rows: ReadonlyArray<SnapshotRow>): void {
  if (!run) throw new IncompleteSnapshotError(runId, ['no rt_runs row with this id']);
  const why: string[] = [];
  if (run.stage !== 'S0') why.push(`run stage is ${run.stage}, not S0`);
  if (run.status !== 'completed') why.push(`run status is "${run.status}", not "completed" (an interrupted S0 --write must be finished first)`);
  const expected = run.params?.summary?.videos;
  if (typeof expected !== 'number') why.push('the run did not record its video count (params.summary.videos)');
  else if (rows.length !== expected) why.push(`rt_snapshot has ${rows.length} rows but the run recorded ${expected}`);
  const recorded = run.params?.file_hashes?.manifest_sha256;
  if (recorded !== undefined && manifestSha256(manifestCsv(rows)) !== recorded) why.push('manifest hash of the stored rows differs from the recorded one');
  if (why.length) throw new IncompleteSnapshotError(runId, why);
}

/** Reads the frozen snapshot of one S0 run, ordered by video_id, and refuses an incomplete one. */
export async function readSnapshot(db: Db, runId: string): Promise<SnapshotRow[]> {
  const { data, error } = await db.from('rt_runs').select('id, stage, status, params').eq('id', runId);
  if (error) throw new Error(`read rt_runs failed: ${error.message}`);
  const run = ((data ?? []) as unknown as SnapshotRunRow[])[0] ?? null;
  const rows = await selectAll<SnapshotRow>(db, 'rt_snapshot', SNAPSHOT_COLUMNS, {
    orderBy: 'video_id',
    filter: (q) => q.eq('run_id', runId),
  });
  assertSnapshotComplete(runId, run, rows);
  return rows;
}

// ---- manifest (public, pseudonymous: no names, no titles) --------------------------

export const MANIFEST_HEADER = 'video_id,person_code,transcript_sha256,word_count,upload_date';

/** CSV text of the public manifest. Sorted by video_id; upload_date is the ISO instant or empty. */
export function manifestCsv(rows: ReadonlyArray<Pick<SnapshotRow, 'video_id' | 'person_code' | 'transcript_sha256' | 'word_count' | 'upload_date'>>): string {
  const lines = [...rows]
    .sort((a, b) => (a.video_id < b.video_id ? -1 : a.video_id > b.video_id ? 1 : 0))
    .map((r) => [r.video_id, r.person_code, r.transcript_sha256, String(r.word_count), r.upload_date ? new Date(r.upload_date).toISOString() : ''].join(','));
  return [MANIFEST_HEADER, ...lines].join('\n') + '\n';
}

export function manifestSha256(csv: string): string {
  return sha256Hex(csv);
}

// ---- hash verification -------------------------------------------------------------

export class SnapshotHashMismatchError extends Error {
  constructor(public readonly mismatches: ReadonlyArray<{ video_id: string; reason: string }>) {
    super(
      `snapshot hash check FAILED for ${mismatches.length} video(s); stopping. ` +
      mismatches.slice(0, 10).map((m) => `${m.video_id} (${m.reason})`).join(', ') +
      (mismatches.length > 10 ? ', ...' : ''),
    );
    this.name = 'SnapshotHashMismatchError';
  }
}

/**
 * Pure check: every expected video has a transcript, from the frozen column, whose SHA-256 equals the
 * frozen hash. Throws SnapshotHashMismatchError otherwise. Never reports transcript text.
 */
export function verifySnapshotHash(
  expected: ReadonlyArray<Pick<SnapshotRow, 'video_id' | 'transcript_sha256' | 'transcript_column'>>,
  transcripts: ReadonlyArray<Pick<Transcript, 'videoId' | 'text' | 'source'>>,
): void {
  const have = new Map(transcripts.map((t) => [t.videoId, t]));
  const bad: Array<{ video_id: string; reason: string }> = [];
  for (const e of expected) {
    const t = have.get(e.video_id);
    if (!t) bad.push({ video_id: e.video_id, reason: 'transcript missing' });
    else if (t.source !== e.transcript_column) bad.push({ video_id: e.video_id, reason: `column changed (${e.transcript_column} -> ${t.source})` });
    else if (sha256Hex(t.text) !== e.transcript_sha256) bad.push({ video_id: e.video_id, reason: 'text hash differs' });
  }
  if (bad.length) throw new SnapshotHashMismatchError(bad);
}

/**
 * Fetches transcripts (book-tally tier order) for snapshot rows page by page and verifies each page
 * against the frozen hashes BEFORE yielding it. Later stages read transcripts only through this.
 */
export async function* fetchVerifiedTranscripts(
  db: Db,
  rows: ReadonlyArray<SnapshotRow>,
  opts: { pageSize?: number; withTimestamps?: boolean } = {},
): AsyncGenerator<Transcript[]> {
  const byId = new Map(rows.map((r) => [r.video_id, r]));
  const ids = [...byId.keys()];
  // withTimestamps (S6 marking pages only) also reads raw_timestamped_subtitles for the "Listen at" links; the hash check is on the text alone.
  for await (const { transcripts, missing } of fetchTranscripts(db, ids, { pageSize: opts.pageSize ?? 20, ...(opts.withTimestamps ? { withTimestamps: true } : {}) })) {
    const pageIds = new Set([...transcripts.map((t) => t.videoId), ...missing]);
    verifySnapshotHash([...pageIds].map((id) => byId.get(id)!), transcripts);
    yield transcripts;
  }
}

/** Convenience: verify every row (hash only, text discarded). Throws on the first page with a mismatch. */
export async function verifySnapshotHashDb(db: Db, rows: ReadonlyArray<SnapshotRow>): Promise<number> {
  let n = 0;
  for await (const page of fetchVerifiedTranscripts(db, rows)) n += page.length;
  return n;
}
