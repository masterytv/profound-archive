/**
 * S0 eligibility (PROTOCOL section 3 plus the two post-freeze clarifications in section 13).
 *
 * Steps, each counted for the flow diagram:
 *   0  nde_analysis.experience_type = 'nde'
 *   1  has an nde_vids row
 *   2  nde_vids.created_at < CUTOFF_TS
 *   3  channelName <> EXCLUDED_CHANNEL ("Life After Life NDE")
 *   4  has an accepted person link in bt_effective_person_map
 *   5  has a transcript (book-tally tier order: punctuated, cleaned, raw)
 * Transcript text is only hashed here and discarded; it is never printed or stored.
 */
import { CUTOFF_GUARDED_TABLES, EXCLUDED_CHANNEL, PERSON_MAP_VIEW } from '../lib/config';
import { FlowTable } from '../lib/flow';
import { assignPersonCodes, sha256Hex, wordCount } from '../lib/hash';
import type { SnapshotRow } from '../lib/snapshot';
import { countCreatedAtOrAfter, selectAll, selectAllKeyset, type Db } from '../lib/supabase';
import { fetchTranscripts } from '../../book-tally/lib/transcript';

export interface VideoMeta {
  videoId: string;
  created_at: string | null;
  date: string | null;
  title: string | null;
  channelName: string | null;
  description: string | null;
}

export interface EligibilityInputs {
  /** nde_analysis rows with experience_type = 'nde' (video ids, may contain repeats). */
  ndeVideoIds: readonly string[];
  /** nde_vids rows by videoId. */
  meta: ReadonlyMap<string, VideoMeta>;
  /** bt_effective_person_map: video_id -> person_key. */
  personMap: ReadonlyMap<string, string>;
}

export interface PreTranscriptResult {
  flow: FlowTable;
  /** Videos that passed steps 0 to 4, with their person key, ordered by video id. */
  candidates: Array<{ meta: VideoMeta; person_key: string }>;
  /** Counts that explain the steps, for the report. */
  detail: { duplicateNdeRows: number; createdAtMissing: number; uploadDateMissing: number };
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function applyEligibilitySteps(input: EligibilityInputs, cutoffMs: number, excludedChannel: string = EXCLUDED_CHANNEL): PreTranscriptResult {
  const flow = new FlowTable();
  const ids = [...new Set(input.ndeVideoIds)].sort(byId);
  flow.start('0 NDE videos (nde_analysis.experience_type = nde)', ids.length, 'the study population before any cut');

  const withRow = ids.filter((id) => input.meta.has(id));
  flow.step('1 has an nde_vids row', withRow.length, 'analysed video with no video record');

  let createdAtMissing = 0;
  const beforeCutoff = withRow.filter((id) => {
    const c = input.meta.get(id)!.created_at;
    if (c === null) { createdAtMissing++; return false; }
    const t = Date.parse(c);
    return Number.isFinite(t) && t < cutoffMs;
  });
  flow.step('2 ingested before the cutoff (created_at < CUTOFF_TS)', beforeCutoff.length, `ingested at or after the cutoff${createdAtMissing ? ` (or created_at missing: ${createdAtMissing})` : ''}`);

  const notExcluded = beforeCutoff.filter((id) => input.meta.get(id)!.channelName !== excludedChannel);
  flow.step(`3 not from channel "${excludedChannel}"`, notExcluded.length, 'channel deleted from YouTube; matches the book tally');

  const linked = notExcluded.filter((id) => input.personMap.has(id));
  flow.step('4 accepted person link (bt_effective_person_map)', linked.length, 'no accepted person link at the cutoff; not linked, not treated as anonymous', new Set(linked.map((id) => input.personMap.get(id)!)).size);

  const candidates = linked.map((id) => ({ meta: input.meta.get(id)!, person_key: input.personMap.get(id)! }));
  return {
    flow,
    candidates,
    detail: {
      duplicateNdeRows: input.ndeVideoIds.length - ids.length,
      createdAtMissing,
      uploadDateMissing: candidates.filter((c) => c.meta.date === null).length,
    },
  };
}

// ---- IO ---------------------------------------------------------------------------

export async function loadEligibilityInputs(db: Db): Promise<EligibilityInputs> {
  const nde = await selectAll<{ video_id: string }>(db, 'nde_analysis', 'video_id', {
    orderBy: 'video_id',
    filter: (q) => q.eq('experience_type', 'nde'),
  });
  const ndeVideoIds = nde.map((r) => r.video_id);
  const meta = new Map<string, VideoMeta>();
  const unique = [...new Set(ndeVideoIds)];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const { data, error } = await db.from('nde_vids').select('videoId, created_at, date, title, channelName, description').in('videoId', chunk);
    if (error) throw new Error(`nde_vids metadata read failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as VideoMeta[]) meta.set(r.videoId, r);
  }
  const map = await selectAllKeyset<{ video_id: string; person_key: string }>(db, PERSON_MAP_VIEW, 'video_id, person_key', 'video_id');
  return { ndeVideoIds, meta, personMap: new Map(map.map((r) => [r.video_id, r.person_key])) };
}

export interface CutoffGuardResult {
  ok: boolean;
  /** Rows created at or after the cutoff, per guarded table. */
  counts: Record<string, number>;
}

/** The person map must reflect the cutoff: no link, merge or person-link row may be newer than it. */
export async function checkMapPredatesCutoff(db: Db, cutoffTs: string): Promise<CutoffGuardResult> {
  const counts: Record<string, number> = {};
  for (const t of CUTOFF_GUARDED_TABLES) counts[t] = await countCreatedAtOrAfter(db, t, cutoffTs);
  return { ok: Object.values(counts).every((n) => n === 0), counts };
}

export interface SnapshotComputation {
  rows: SnapshotRow[];
  flow: FlowTable;
  detail: PreTranscriptResult['detail'];
  /** Distinct people (including anon:*) in the snapshot. */
  people: number;
}

/**
 * Full eligibility including the transcript step. Reads transcripts page by page, hashes them, keeps
 * only hash / column / word count. `log` receives progress lines (counts only).
 */
export async function computeSnapshot(
  db: Db,
  opts: { cutoffTs: string; seed: string; excludedChannel?: string; log?: (s: string) => void },
): Promise<SnapshotComputation> {
  const log = opts.log ?? (() => {});
  const cutoffMs = Date.parse(opts.cutoffTs);
  if (!Number.isFinite(cutoffMs)) throw new Error(`bad cutoff ${opts.cutoffTs}`);
  const inputs = await loadEligibilityInputs(db);
  const pre = applyEligibilitySteps(inputs, cutoffMs, opts.excludedChannel);
  log(`  eligible before the transcript step: ${pre.candidates.length}; reading transcripts (hash only)`);

  const hashed = new Map<string, { column: SnapshotRow['transcript_column']; sha: string; words: number }>();
  const ids = pre.candidates.map((c) => c.meta.videoId);
  let done = 0;
  for await (const { transcripts } of fetchTranscripts(db, ids, { pageSize: 20 })) {
    for (const t of transcripts) {
      hashed.set(t.videoId, { column: t.source, sha: sha256Hex(t.text), words: wordCount(t.text) });
    }
    done += 20;
    if (done % 1000 === 0) log(`  ... ${Math.min(done, ids.length)} / ${ids.length}`);
  }
  const withTranscript = pre.candidates.filter((c) => (hashed.get(c.meta.videoId)?.words ?? 0) > 0);
  pre.flow.step('5 has a transcript (punctuated, cleaned, raw)', withTranscript.length, 'no non-blank transcript in any column', new Set(withTranscript.map((c) => c.person_key)).size);

  const codes = assignPersonCodes(withTranscript.map((c) => c.person_key), opts.seed);
  const rows: SnapshotRow[] = withTranscript.map((c) => {
    const h = hashed.get(c.meta.videoId)!;
    return {
      video_id: c.meta.videoId,
      person_key: c.person_key,
      person_code: codes.get(c.person_key)!,
      transcript_column: h.column,
      transcript_sha256: h.sha,
      word_count: h.words,
      upload_date: c.meta.date,
      created_at_source: c.meta.created_at!,
      title: c.meta.title,
      channel_name: c.meta.channelName,
      description: c.meta.description,
      cutoff_ts: opts.cutoffTs,
    };
  });
  return { rows, flow: pre.flow, detail: pre.detail, people: codes.size };
}
