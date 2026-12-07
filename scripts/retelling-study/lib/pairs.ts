/** Pairs of tellings to compare (PROTOCOL section 5). */
export interface PairTelling {
  video_id: string;
  date_ms: number;
}

export interface TellingPair {
  /** The earlier telling. */
  a: string;
  /** The later telling. */
  b: string;
  kind: 'consecutive' | 'first_last';
}

export function byTime<T extends PairTelling>(tellings: readonly T[]): T[] {
  return [...tellings].sort((x, y) => x.date_ms - y.date_ms || (x.video_id < y.video_id ? -1 : x.video_id > y.video_id ? 1 : 0));
}

/**
 * Consecutive pairs in time order (first to second, second to third, ...), plus the first-to-last
 * pair, as the longest gap, for anyone with 3 or more tellings. Fewer than 2 tellings gives no pairs.
 * Ties on date are ordered by video id so the result is deterministic.
 */
export function makePairs(tellings: readonly PairTelling[]): TellingPair[] {
  const t = byTime(tellings);
  const pairs: TellingPair[] = [];
  for (let i = 0; i + 1 < t.length; i++) pairs.push({ a: t[i].video_id, b: t[i + 1].video_id, kind: 'consecutive' });
  if (t.length >= 3) pairs.push({ a: t[0].video_id, b: t[t.length - 1].video_id, kind: 'first_last' });
  return pairs;
}

/** Pair id stored in rt_alignments: <person_code>:<video_id_a>:<video_id_b>. */
export function pairId(personCode: string, p: Pick<TellingPair, 'a' | 'b'>): string {
  return `${personCode}:${p.a}:${p.b}`;
}
