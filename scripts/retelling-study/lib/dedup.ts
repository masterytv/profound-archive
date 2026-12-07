/** Duplicate-recording removal (PROTOCOL section 4.2). */
import { containment, jaccard } from './text';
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
  /** Jaccard similarity: the frozen rule's score. */
  score: number;
  /** Containment of the shorter text in the longer; informational only. */
  containment: number;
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
    if (best && best.score >= threshold) removals.push({ kept: best.c.video_id, removed: v.video_id, score: best.score, containment: containment(best.c.grams, v.grams) });
    else kept.push(v);
  }
  return { kept: kept.map((k) => k.video_id), removals };
}

export interface ScoredPair {
  person_code: string;
  /** Earlier upload first (ties by video id). */
  a: string;
  b: string;
  jaccard: number;
  containment: number;
  nGramsA: number;
  nGramsB: number;
}

/** Jaccard and containment for every pair of one person's videos. */
export function scoreAllPairs(videos: ReadonlyArray<DupCandidate & { person_code: string }>): ScoredPair[] {
  const ordered = [...videos].sort((x, y) => x.date_ms - y.date_ms || compareStr(x.video_id, y.video_id));
  const out: ScoredPair[] = [];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      out.push({
        person_code: ordered[i].person_code, a: ordered[i].video_id, b: ordered[j].video_id,
        jaccard: jaccard(ordered[i].grams, ordered[j].grams), containment: containment(ordered[i].grams, ordered[j].grams),
        nGramsA: ordered[i].grams.size, nGramsB: ordered[j].grams.size,
      });
    }
  }
  return out;
}

/** Pairs the frozen rule keeps (Jaccard below the threshold) although the shorter text is mostly inside the other. */
export function highContainmentPairs<T extends { jaccard: number; containment: number }>(pairs: readonly T[], jaccardThreshold: number, containmentMin = 0.5): T[] {
  return pairs.filter((p) => p.jaccard < jaccardThreshold && p.containment >= containmentMin);
}
