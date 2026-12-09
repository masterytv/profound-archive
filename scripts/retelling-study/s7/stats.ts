/**
 * Small, hand-checkable statistics for S7: means, medians, a seeded percentile bootstrap over PEOPLE, and Spearman correlation.
 * Pure. The RNG is the repo's seeded convention (book-tally/job2/sampling.ts: hashSeed + mulberry32, no Math.random).
 */
import { hashSeed, mulberry32 } from '../../book-tally/job2/sampling';
import { BOOTSTRAP_RESAMPLES, BOOTSTRAP_SEED } from './config';

export function mean(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Quantile of an ascending-sorted array by linear interpolation between order statistics (R type 7). */
export function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) throw new Error('quantile of an empty array');
  if (q < 0 || q > 1) throw new Error(`quantile ${q} outside [0, 1]`);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export interface BootInterval {
  /** Units (people) the statistic was computed on. */
  n: number;
  /** The statistic on the original sample. */
  estimate: number | null;
  /** 2.5th and 97.5th percentile of the bootstrap distribution. */
  lo: number | null;
  hi: number | null;
  /** Resamples asked for / resamples whose statistic was defined (a resample can lack variance, e.g. for a correlation). */
  resamples: number;
  validResamples: number;
  seed: string;
  label: string;
}

export interface BootOptions {
  /** Names the analysis; the RNG stream is seed + label, so analyses do not share draws. */
  label: string;
  seed?: string;
  resamples?: number;
}

/**
 * Percentile bootstrap resampling UNITS (people) with replacement. `units` must already be in a canonical order (callers sort by key), so the
 * result depends only on the seed, the label and the units, never on the order rows arrived in. `stat` returns null when undefined.
 */
export function bootstrapStat<T>(units: readonly T[], stat: (sample: readonly T[]) => number | null, o: BootOptions): BootInterval {
  const seed = o.seed ?? BOOTSTRAP_SEED;
  const resamples = o.resamples ?? BOOTSTRAP_RESAMPLES;
  const n = units.length;
  const base: BootInterval = { n, estimate: null, lo: null, hi: null, resamples, validResamples: 0, seed, label: o.label };
  if (n === 0) return base;
  base.estimate = stat(units);
  if (base.estimate === null) return base;
  const rnd = mulberry32(hashSeed(`${seed}|${o.label}`));
  const draws: number[] = [];
  const sample: T[] = new Array<T>(n);
  for (let b = 0; b < resamples; b++) {
    for (let i = 0; i < n; i++) sample[i] = units[Math.floor(rnd() * n)];
    const v = stat(sample);
    if (v !== null && Number.isFinite(v)) draws.push(v);
  }
  base.validResamples = draws.length;
  if (draws.length === 0) return base;
  draws.sort((a, b) => a - b);
  base.lo = quantileSorted(draws, 0.025);
  base.hi = quantileSorted(draws, 0.975);
  return base;
}

/** Bootstrap interval of the mean of one value per person. */
export function bootstrapMean(values: readonly number[], o: BootOptions): BootInterval {
  return bootstrapStat(values, (s) => mean(s), o);
}

/** Average ranks (ties share the mean of their positions), 1-based. */
export function ranks(xs: readonly number[]): number[] {
  const idx = xs.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = new Array<number>(xs.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out[idx[k][1]] = r;
    i = j + 1;
  }
  return out;
}

export function pearson(x: readonly number[], y: readonly number[]): number | null {
  if (x.length !== y.length) throw new Error('pearson: length mismatch');
  const n = x.length;
  if (n < 2) return null;
  const mx = mean(x)!, my = mean(y)!;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** Spearman rank correlation (Pearson on average ranks). Null when either variable is constant or n < 2. */
export function spearman(x: readonly number[], y: readonly number[]): number | null {
  return pearson(ranks(x), ranks(y));
}
