/** Duplicate-recording removal (PROTOCOL section 4.2). */
import { jaccard } from './text';
import { compareStr } from './hash';

export interface DupCandidate {
  video_id: string;
  /** Upload time (ms since epoch); the earliest upload is kept. */
  date_ms: number;
  grams: ReadonlySet<string>;
}

export interface DupRemoval {
  kept: string;
  removed: string;
  score: number;
}

/**
 * Within ONE person's videos: videos are taken in upload order (ties by video id). A video is removed
 * when its Jaccard similarity to an already-kept video is >= threshold; the kept video with the highest
 * score is logged (earliest kept wins a tie). Comparing only against kept videos means a chain A~B, B~C
 * with A !~ C keeps A and C. The earliest upload of every cluster therefore always survives.
 */
export function dedupPerson(videos: readonly DupCandidate[], threshold: number): { kept: string[]; removals: DupRemoval[] } {
  const ordered = [...videos].sort((a, b) => a.date_ms - b.date_ms || compareStr(a.video_id, b.video_id));
  const kept: DupCandidate[] = [];
  const removals: DupRemoval[] = [];
  for (const v of ordered) {
    let best: { c: DupCandidate; score: number } | null = null;
    for (const k of kept) {
      const score = jaccard(k.grams, v.grams);
      if (best === null || score > best.score) best = { c: k, score };
    }
    if (best && best.score >= threshold) removals.push({ kept: best.c.video_id, removed: v.video_id, score: best.score });
    else kept.push(v);
  }
  return { kept: kept.map((k) => k.video_id), removals };
}
