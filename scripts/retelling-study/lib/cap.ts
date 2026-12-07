/**
 * Per-person cap on tellings (PROTOCOL section 5): at most `cap` (4) tellings per person: the earliest,
 * the latest, and the ones closest to evenly spaced in time between them. Ties are broken by a
 * recorded seed, so the choice is reproducible and not by input order.
 */
import { CAP_PER_PERSON } from './config';
import { compareStr, seedRank } from './hash';
import { byTime, type PairTelling } from './pairs';

/**
 * Returns the selected tellings in time order. With `cap` = 4 the interior targets are at 1/3 and 2/3
 * of the time span between the earliest and the latest. Targets are filled one after the other from the
 * remaining interior tellings; a telling closest to a target by time wins, and equal distances (or equal
 * dates) are settled by seedRank(seed, personKey, video_id). Earliest and latest ties on date are
 * settled the same way.
 */
export function selectCapped<T extends PairTelling>(
  tellings: readonly T[],
  personKey: string,
  seed: string,
  cap: number = CAP_PER_PERSON,
): T[] {
  if (cap < 2) throw new Error('cap must be at least 2');
  const rank = (t: T) => seedRank(seed, personKey, t.video_id);
  const sorted = [...tellings].sort((x, y) => x.date_ms - y.date_ms || compareStr(rank(x), rank(y)) || compareStr(x.video_id, y.video_id));
  if (sorted.length <= cap) return byTime(sorted);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  let interior = sorted.slice(1, -1);
  const chosen: T[] = [first, last];
  const span = last.date_ms - first.date_ms;
  for (let i = 1; i <= cap - 2; i++) {
    const target = first.date_ms + (span * i) / (cap - 1);
    let best: T | null = null;
    for (const t of interior) {
      if (best === null) { best = t; continue; }
      const dt = Math.abs(t.date_ms - target);
      const db = Math.abs(best.date_ms - target);
      if (dt < db || (dt === db && compareStr(rank(t), rank(best)) < 0)) best = t;
    }
    chosen.push(best!);
    interior = interior.filter((t) => t !== best);
  }
  return byTime(chosen);
}
