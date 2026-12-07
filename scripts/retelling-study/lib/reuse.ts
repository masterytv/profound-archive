/**
 * Long-run reuse (PROTOCOL 13, 2026-12-07 decision 4): the exploratory long run reuses the full run's S2 and S3 rows for
 * the tellings the full run already coded, and codes only the extra tellings, with the same frozen prompts. A run's
 * `params.mode` ('full' / 'long_run') tells the runs apart; a long run's plan records WHICH tellings it reuses and from
 * which runs, so every later stage reads each telling from the run that holds it.
 */
import type { StudyPerson } from './cohort';

export interface Reuse {
  /** The completed full-mode S2 run that holds the reused tellings' segments. */
  s2_run_id: string;
  /** The completed full-mode S3 run that holds their details (set from S3 on). */
  s3_run_id?: string;
  /**
   * Video ids whose DETAILS (S3) are reused from `s3_run_id`: only tellings the full S3 run actually extracted (present in the
   * full S3 plan). In the S2 plan this is the list of reused S2 tellings.
   */
  videos: string[];
  /**
   * From S3 on: the tellings whose S2 SEGMENTS are in `s2_run_id` (every telling the full S2 run coded). Wider than `videos`: a
   * telling the full S3 run did not extract is coded again by the long S3 run, but its segments are still the full S2 run's.
   * Absent in the S2 plan, where it is `videos`.
   */
  s2_videos?: string[];
}

/** The reuse of S2 rows as groupByRun wants it: the tellings whose segments sit in the reused S2 run. */
export function s2Reuse(reuse: Reuse | undefined): Pick<Reuse, 'videos'> | undefined {
  return reuse ? { videos: reuse.s2_videos ?? reuse.videos } : undefined;
}

/**
 * Long-run reuse is only valid when the full run used the SAME frozen prompt (sha256) and the SAME model id as the long run
 * would use: otherwise the long run would mix rows made by two different instruments. Refuses with both values named (shortened).
 */
export function assertReuseCompatible(full: { id: string; model: string | null; params: Record<string, any> }, prompt: { sha256: string }, model: string): void {
  const fullSha = (full.params.prompt as { sha256?: string } | undefined)?.sha256;
  if (fullSha !== prompt.sha256) {
    throw new Error(`long-run reuse refused: full run ${full.id} used prompt ${String(fullSha).slice(0, 12)}, the long run would use ${prompt.sha256.slice(0, 12)}; reuse needs the identical prompt`);
  }
  if (full.model !== model) {
    throw new Error(`long-run reuse refused: full run ${full.id} used model "${String(full.model)}", the long run would use "${model}"; reuse needs the identical model`);
  }
}

/** The tellings a long run must code itself (everything except the reused ones), order kept. */
export function ownVideos(videos: readonly string[], reuse?: Pick<Reuse, 'videos'>): string[] {
  if (!reuse) return [...videos];
  const re = new Set(reuse.videos);
  return videos.filter((v) => !re.has(v));
}

/**
 * Tellings of the long-run people that the full run already coded: per person_code, the videos that are in the full run's
 * plan for that person. A telling the full run did NOT code (the cap of 4 left it out) is an extra one.
 */
export function reusableVideos(longPeople: ReadonlyArray<StudyPerson>, fullPeople: ReadonlyArray<StudyPerson>): string[] {
  const coded = new Map(fullPeople.map((p) => [p.person_code, new Set(p.videos)]));
  const out: string[] = [];
  for (const p of longPeople) {
    const c = coded.get(p.person_code);
    if (c) for (const v of p.videos) if (c.has(v)) out.push(v);
  }
  return out;
}

/** Splits video ids by the run that holds them: own run for the extras, the reused run for the reused tellings. */
export function groupByRun(ids: readonly string[], ownRunId: string, reuse: Pick<Reuse, 'videos'> | undefined, reusedRunId: string | undefined): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const re = new Set(reuse?.videos ?? []);
  for (const v of ids) {
    const run = re.has(v) && reusedRunId ? reusedRunId : ownRunId;
    (out.get(run) ?? out.set(run, []).get(run)!).push(v);
  }
  return out;
}
