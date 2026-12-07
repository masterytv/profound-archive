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

/** Reads the frozen snapshot of one S0 run, ordered by video_id. */
export async function readSnapshot(db: Db, runId: string): Promise<SnapshotRow[]> {
  const rows = await selectAll<SnapshotRow>(db, 'rt_snapshot', SNAPSHOT_COLUMNS, {
    orderBy: 'video_id',
    filter: (q) => q.eq('run_id', runId),
  });
  if (rows.length === 0) throw new Error(`no rt_snapshot rows for run "${runId}"`);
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
  opts: { pageSize?: number } = {},
): AsyncGenerator<Transcript[]> {
  const byId = new Map(rows.map((r) => [r.video_id, r]));
  const ids = [...byId.keys()];
  for await (const { transcripts, missing } of fetchTranscripts(db, ids, { pageSize: opts.pageSize ?? 20 })) {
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
