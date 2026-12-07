/**
 * Shared loading for the S1 scripts: the frozen snapshot (from rt_snapshot) or, before the migration
 * exists, a read-only recomputation of the same eligibility ("preview"), plus the transcript loader.
 * Nothing here writes to the database.
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { getCutoffTs, type Env } from '../lib/env';
import { DEFAULT_S0_RUN_ID, SNAPSHOT_SEED } from '../lib/config';
import { fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { rtTablesExist, type Db } from '../lib/supabase';
import { checkMapPredatesCutoff, computeSnapshot } from '../s0/eligibility';
import { fetchTranscripts } from '../../book-tally/lib/transcript';
import { sha256Hex } from '../lib/hash';

export const OUT_DIR = path.resolve(__dirname, '..', 'out');

export interface LoadedSnapshot {
  rows: SnapshotRow[];
  /** 'db': rows come from rt_snapshot and transcripts are verified against the frozen hashes. */
  mode: 'db' | 'preview';
  snapshotRunId: string | null;
}

export interface LoadOptions {
  fromDbPreview: boolean;
  snapshotRun?: string;
  snapshotSeed?: string;
  env?: Env;
  log: (s: string) => void;
}

export async function loadSnapshot(db: Db, o: LoadOptions): Promise<LoadedSnapshot> {
  if (o.fromDbPreview) {
    const cutoffTs = getCutoffTs(o.env);
    const guard = await checkMapPredatesCutoff(db, cutoffTs);
    const msg = Object.entries(guard.counts).map(([t, n]) => `${t}=${n}`).join(', ');
    o.log(guard.ok ? `cutoff guard ok (${msg})` : `WARNING: rows created at or after the cutoff exist (${msg}); the person map no longer reflects the cutoff`);
    o.log('PREVIEW: recomputing the S0 eligibility read-only (nothing is written); no frozen hashes to verify against');
    const comp = await computeSnapshot(db, { cutoffTs, seed: o.snapshotSeed ?? SNAPSHOT_SEED, log: o.log });
    o.log(`  preview snapshot: ${comp.rows.length} videos, ${comp.people} people`);
    return { rows: comp.rows, mode: 'preview', snapshotRunId: null };
  }
  const runId = o.snapshotRun ?? DEFAULT_S0_RUN_ID;
  if (!(await rtTablesExist(db))) throw new Error('rt_* tables do not exist yet (migration not applied); use --from-db-preview to compute read-only');
  const rows = await readSnapshot(db, runId);
  o.log(`loaded frozen snapshot ${runId}: ${rows.length} videos`);
  return { rows, mode: 'db', snapshotRunId: runId };
}

/**
 * Transcript loader for the pipeline. In 'db' mode every page is verified against the frozen SHA-256
 * before use, and a mismatch stops the run (SnapshotHashMismatchError).
 */
export function makeTextLoader(db: Db, snap: LoadedSnapshot): (ids: string[]) => Promise<Map<string, string>> {
  const byId = new Map(snap.rows.map((r) => [r.video_id, r]));
  return async (ids) => {
    const out = new Map<string, string>();
    if (snap.mode === 'db') {
      for await (const page of fetchVerifiedTranscripts(db, ids.map((id) => byId.get(id)!))) for (const t of page) out.set(t.videoId, t.text);
    } else {
      for await (const { transcripts } of fetchTranscripts(db, ids, { pageSize: 20 })) for (const t of transcripts) out.set(t.videoId, t.text);
    }
    return out;
  };
}

/** Writes a file under out/ (created if needed) and returns its path and sha256. */
export function writeOut(name: string, content: string, dir: string = OUT_DIR): { file: string; sha256: string } {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return { file, sha256: sha256Hex(content) };
}
