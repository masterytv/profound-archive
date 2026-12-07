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
  /** Video ids coded by those runs and reused here. */
  videos: string[];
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
