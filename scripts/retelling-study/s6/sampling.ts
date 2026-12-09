/**
 * Seeded sampling for the section 8a pilot marking. Pure; no database. Uses the repo's seeded-rank helper (lib/hash.ts seedRank:
 * sha256 of seed and id, smaller sorts first), so the result depends only on the seed and the ids, never on the order the rows arrived in.
 */
import { compareStr, seedRank } from '../lib/hash';
import { SECOND_CHECKER_SHARE } from './pilot-config';

/** The `n` ids with the smallest seeded rank, in rank order (ties broken by id). Fewer than `n` when there are fewer candidates. */
export function rankSample<T>(items: readonly T[], idOf: (t: T) => string, seed: string, n: number): T[] {
  const seen = new Set<string>();
  const uniq = items.filter((t) => { const id = idOf(t); if (seen.has(id)) return false; seen.add(id); return true; });
  return uniq
    .map((t) => ({ t, id: idOf(t), r: seedRank(seed, idOf(t)) }))
    .sort((a, b) => compareStr(a.r, b.r) || compareStr(a.id, b.id))
    .slice(0, Math.max(0, n))
    .map((x) => x.t);
}

/** Presentation order: every item, ordered by its seeded rank under `seed`. */
export function shuffled<T>(items: readonly T[], idOf: (t: T) => string, seed: string): T[] {
  return rankSample(items, idOf, seed, items.length);
}

export interface Allocation {
  /** total slots asked for and slots actually allocated (fewer only when the pool is smaller) */
  total: number;
  allocated: number;
  minPerCode: number;
  /** pool size per code */
  counts: Record<string, number>;
  /** min(count, k) per code */
  floor: Record<string, number>;
  /** share of the remaining slots, per code */
  extra: Record<string, number>;
  /** floor + extra */
  take: Record<string, number>;
}

/**
 * Stratified allocation across codes.
 *   1. every code gets min(count, k);
 *   2. the remaining slots (total minus step 1) are shared in proportion to what is left of each code (count - min(count, k)),
 *      by largest remainder; ties go to the code earlier in `order`. A code never gets more than it has.
 * When the pool holds no more than `total` items, everything is taken.
 * Throws when step 1 alone needs more than `total` slots (k too big for the number of codes).
 */
export function allocateStrata(counts: Readonly<Record<string, number>>, total: number, k: number, order: readonly string[]): Allocation {
  const codes = [...new Set([...order, ...Object.keys(counts)])];
  const cnt: Record<string, number> = Object.fromEntries(codes.map((c) => [c, counts[c] ?? 0]));
  const pool = codes.reduce((s, c) => s + cnt[c], 0);
  const floor: Record<string, number> = Object.fromEntries(codes.map((c) => [c, Math.min(cnt[c], k)]));
  const extra: Record<string, number> = Object.fromEntries(codes.map((c) => [c, 0]));
  const sum = (o: Record<string, number>) => codes.reduce((s, c) => s + o[c], 0);
  if (pool <= total) {
    for (const c of codes) { floor[c] = cnt[c]; }
    return { total, allocated: pool, minPerCode: k, counts: cnt, floor, extra, take: { ...floor } };
  }
  if (sum(floor) > total) throw new Error(`allocateStrata: the minimum per code (${k}) needs ${sum(floor)} slots, more than the ${total} asked for`);
  const left = total - sum(floor);
  const cap = Object.fromEntries(codes.map((c) => [c, cnt[c] - floor[c]])) as Record<string, number>;
  const capSum = sum(cap);
  if (left > 0 && capSum > 0) {
    const quota = codes.map((c, i) => ({ c, i, q: (left * cap[c]) / capSum }));
    for (const x of quota) extra[x.c] = Math.floor(x.q + 1e-9);
    let rest = left - sum(extra);
    const byRemainder = [...quota].sort((a, b) => (b.q - Math.floor(b.q + 1e-9)) - (a.q - Math.floor(a.q + 1e-9)) || a.i - b.i);
    for (const x of byRemainder) {
      if (rest <= 0) break;
      if (extra[x.c] < cap[x.c]) { extra[x.c]++; rest--; }
    }
  }
  const take = Object.fromEntries(codes.map((c) => [c, floor[c] + extra[c]])) as Record<string, number>;
  return { total, allocated: sum(take), minPerCode: k, counts: cnt, floor, extra, take };
}

/** How many items of a kind the second checker marks: 20%, rounded up (none when the kind is empty). */
export function secondCheckerCount(n: number, share = SECOND_CHECKER_SHARE): number {
  return n <= 0 ? 0 : Math.ceil(n * share - 1e-9);
}

/** The ids the second checker marks: a seeded subset of the ids of one kind (the rank is taken under seed + kind). */
export function secondCheckerIds(ids: readonly string[], seed: string, kind: string): Set<string> {
  return new Set(rankSample(ids, (x) => x, `${seed}:${kind}`, secondCheckerCount(ids.length)));
}
