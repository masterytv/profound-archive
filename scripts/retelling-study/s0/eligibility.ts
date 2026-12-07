/**
 * S0 eligibility (PROTOCOL section 3 plus the two post-freeze clarifications in section 13).
 *
 * Steps, each counted for the flow diagram:
 *   0  nde_analysis.experience_type = 'nde'
 *   1  has an nde_vids row
 *   2a nde_vids.created_at is present and readable
 *   2b nde_vids.created_at < CUTOFF_TS
 *   3  channelName <> EXCLUDED_CHANNEL ("Life After Life NDE")
 *   4  has an accepted person link in the person map AS IT STOOD AT THE CUTOFF (s0/personmap.ts)
 *   5  has a transcript (book-tally tier order: punctuated, cleaned, raw)
 * Transcript text is only hashed here and discarded; it is never printed or stored.
 */
import { EXCLUDED_CHANNEL, PERSON_MAP_VIEW } from '../lib/config';
import { FlowTable } from '../lib/flow';
import { assignPersonCodes, sha256Hex, wordCount } from '../lib/hash';
import type { SnapshotRow } from '../lib/snapshot';
import { selectAll, selectAllKeyset, type Db } from '../lib/supabase';
import {
  compareMaps, rebuildPersonMap,
  type CandidateRow, type LinkDecisionRow, type LinkRow, type MapComparison, type MergeDecisionRow,
} from './personmap';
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
  /** The person map as it stood at the cutoff (rebuilt, s0/personmap.ts): video_id -> person_key. */
  personMap: ReadonlyMap<string, string>;
  /** Rebuilt map compared with the live view (expected 0 differences while nothing changed after the cutoff). */
  mapComparison?: MapComparison;
}

export interface PreTranscriptResult {
  flow: FlowTable;
  /** Videos that passed steps 0 to 4, with their person key, ordered by video id. */
  candidates: Array<{ meta: VideoMeta; person_key: string }>;
  /** Counts that explain the steps, for the report. */
  detail: { duplicateNdeRows: number; createdAtMissing: number; createdAtUnreadable: number; uploadDateMissing: number };
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function applyEligibilitySteps(input: EligibilityInputs, cutoffMs: number, excludedChannel: string = EXCLUDED_CHANNEL): PreTranscriptResult {
  const flow = new FlowTable();
  const ids = [...new Set(input.ndeVideoIds)].sort(byId);
  flow.start('0 NDE videos (nde_analysis.experience_type = nde)', ids.length, 'the study population before any cut');

  const withRow = ids.filter((id) => input.meta.has(id));
  flow.step('1 has an nde_vids row', withRow.length, 'analysed video with no video record');

  let createdAtMissing = 0;
  let createdAtUnreadable = 0;
  const readable = withRow.filter((id) => {
    const c = input.meta.get(id)!.created_at;
    if (c === null || c === undefined) { createdAtMissing++; return false; }
    if (!Number.isFinite(Date.parse(c))) { createdAtUnreadable++; return false; }
    return true;
  });
  flow.step('2a created_at present and readable', readable.length, `created_at missing (${createdAtMissing}) or not a date (${createdAtUnreadable})`);
  const beforeCutoff = readable.filter((id) => Date.parse(input.meta.get(id)!.created_at!) < cutoffMs);
  flow.step('2b ingested before the cutoff (created_at < CUTOFF_TS)', beforeCutoff.length, 'ingested at or after the cutoff');

  const notExcluded = beforeCutoff.filter((id) => input.meta.get(id)!.channelName !== excludedChannel);
  flow.step(`3 not from channel "${excludedChannel}"`, notExcluded.length, 'channel deleted from YouTube; matches the book tally');

  const linked = notExcluded.filter((id) => input.personMap.has(id));
  flow.step('4 accepted person link at the cutoff', linked.length, 'no accepted person link at the cutoff; not linked, not treated as anonymous', new Set(linked.map((id) => input.personMap.get(id)!)).size);

  const candidates = linked.map((id) => ({ meta: input.meta.get(id)!, person_key: input.personMap.get(id)! }));
  return {
    flow,
    candidates,
    detail: {
      duplicateNdeRows: input.ndeVideoIds.length - ids.length,
      createdAtMissing,
      createdAtUnreadable,
      uploadDateMissing: candidates.filter((c) => c.meta.date === null).length,
    },
  };
}

// ---- IO ---------------------------------------------------------------------------

export async function loadEligibilityInputs(db: Db, cutoffTs: string): Promise<EligibilityInputs> {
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
  // The person map as it stood at the cutoff: only rows created before it, views re-implemented in code.
  const before = (q: any) => q.lt('created_at', cutoffTs);
  const rebuilt = rebuildPersonMap({
    links: await selectAllKeyset<LinkRow & Record<string, unknown>>(db, 'bt_person_links', 'id, video_id, person_key, source, created_at', 'id', before),
    linkDecisions: await selectAllKeyset<LinkDecisionRow & Record<string, unknown>>(db, 'bt_link_decisions', 'id, link_id, decision, created_at', 'id', before),
    candidates: await selectAllKeyset<CandidateRow & Record<string, unknown>>(db, 'bt_merge_candidates', 'id, key_a, key_b, created_at', 'id', before),
    mergeDecisions: await selectAllKeyset<MergeDecisionRow & Record<string, unknown>>(db, 'bt_merge_decisions', 'id, candidate_id, decision, created_at', 'id', before),
  }, cutoffTs);
  const live = await selectAllKeyset<{ video_id: string; person_key: string }>(db, PERSON_MAP_VIEW, 'video_id, person_key', 'video_id');
  const mapComparison = compareMaps(rebuilt, new Map(live.map((r) => [r.video_id, r.person_key])));
  return { ndeVideoIds, meta, personMap: rebuilt, mapComparison };
}

export interface SnapshotComputation {
  rows: SnapshotRow[];
  flow: FlowTable;
  detail: PreTranscriptResult['detail'];
  /** Distinct people (including anon:*) in the snapshot. */
  people: number;
  /** Rebuilt (as of the cutoff) person map against the live view. */
  mapComparison: MapComparison;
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
  const inputs = await loadEligibilityInputs(db, opts.cutoffTs);
  const mc = inputs.mapComparison!;
  log(`  person map rebuilt as of the cutoff: ${mc.rebuilt} videos; the live bt_effective_person_map has ${mc.live}; ${mc.differing} videos differ (${mc.differentKey} other person, ${mc.onlyInRebuilt} only in the rebuilt map, ${mc.onlyInLive} only in the live view)`);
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
  return { rows, flow: pre.flow, detail: pre.detail, people: codes.size, mapComparison: mc };
}
