/**
 * Reads one elements run for the analysis and the marking sets: READ-ONLY (the client it uses can only select; a write would throw).
 * Transcripts are read only to count the experiencer's words (hash-checked first, counted, dropped), and by the marking builder, which
 * writes them under out/ (gitignored) for the people who mark.
 */
import { spanRuleOfRun } from '../lib/config';
import { fetchRun, type RunRow } from '../lib/engine';
import { chunk, assertPlanIntact } from '../lib/stage-common';
import { effectiveDateMs, fetchVerifiedTranscripts, readSnapshot, type SnapshotRow } from '../lib/snapshot';
import { selectAllKeyset, type Db } from '../lib/supabase';
import { extractStatedDate } from '../lib/dates';
import { readS2SegmentsFor } from '../s3/stage';
import { statedMs } from '../s7/assemble';
import { experiencerWordCount } from '../s7/load';
import { readOnlyDb } from '../s7/readonly';
import { ELEMENTS_TABLE, type ElPlan } from './stage';
import { STORED_COLUMNS, finalAnswer, type StoredElementRow } from './logic';
import type { TellingData } from './analyze-logic';

export class ElLoadError extends Error { constructor(m: string) { super(m); this.name = 'ElLoadError'; } }

export interface LoadedRun {
  run: RunRow;
  plan: ElPlan;
  snapshot: SnapshotRow[];
  rows: Map<string, StoredElementRow[]>;
  db: Db;
}

export async function loadRun(dbIn: Db, runId: string, o: { allowIncomplete?: boolean; log?: (l: string) => void } = {}): Promise<LoadedRun> {
  const db = readOnlyDb(dbIn);
  const log = o.log ?? (() => {});
  const run = await fetchRun(db, runId);
  if (!run) throw new ElLoadError(`no rt_runs row "${runId}"`);
  if (!run.params.elements) throw new ElLoadError(`run ${runId} is not an elements run`);
  if (run.status !== 'completed' && !o.allowIncomplete) throw new ElLoadError(`elements run ${runId} has status "${run.status}", not "completed" (--allow-incomplete reads what is there)`);
  assertPlanIntact(run);
  const plan = run.params.plan as ElPlan;
  const snapshotRunId = String(run.params.snapshot_run_id);
  const wanted = new Set(plan.people.flatMap((p) => p.videos));
  const snapshot = (await readSnapshot(db, snapshotRunId)).filter((r) => wanted.has(r.video_id));
  const stored = await selectAllKeyset<StoredElementRow & Record<string, unknown>>(db, ELEMENTS_TABLE, STORED_COLUMNS, 'id', (q) => q.eq('run_id', runId));
  const rows = new Map<string, StoredElementRow[]>();
  for (const r of stored) (rows.get(r.video_id) ?? rows.set(r.video_id, []).get(r.video_id)!).push(r);
  log(`elements load: run ${runId}, ${plan.people.length} people, ${wanted.size} tellings, ${stored.length} stored rows (read-only)`);
  return { run, plan, snapshot, rows, db };
}

/** Experiencer words per telling for the tellings an S2 run covers (counted and dropped; no text kept). */
export async function experiencerWords(l: LoadedRun): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const s2 = l.plan.s2_run_id;
  const videos = l.plan.people.flatMap((p) => p.videos);
  if (!s2 || videos.length === 0) return out;
  const byId = new Map(l.snapshot.map((r) => [r.video_id, r]));
  const rule = spanRuleOfRun(l.run.params);
  for (const page of chunk(videos, 20)) {
    const segs = await readS2SegmentsFor(l.db, { s2_run_id: s2 }, page);
    for await (const ts of fetchVerifiedTranscripts(l.db, page.map((v) => byId.get(v)!), { pageSize: 20 })) {
      for (const t of ts) out.set(t.videoId, experiencerWordCount(t.text, segs.get(t.videoId) ?? [], rule));
    }
  }
  return out;
}

export function tellingsOf(l: LoadedRun, words: ReadonlyMap<string, number | null>): TellingData[] {
  const snap = new Map(l.snapshot.map((r) => [r.video_id, r]));
  const out: TellingData[] = [];
  for (const p of l.plan.people) {
    for (const v of p.videos) {
      const s = snap.get(v);
      if (!s) throw new ElLoadError(`video ${v} of the plan is not in the snapshot`);
      const d = extractStatedDate(s.title, s.description, s.upload_date);
      out.push({
        video_id: v, person_code: p.person_code, date_ms: effectiveDateMs(s), stated_ms: d && d.kind === 'stated' ? statedMs(d) : null,
        experiencer_words: words.get(v) ?? null, words: s.word_count, answer: finalAnswer(v, l.rows.get(v) ?? []),
      });
    }
  }
  return out;
}
