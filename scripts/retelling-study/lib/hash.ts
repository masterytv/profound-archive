/** Hashing helpers: transcript hashes, seeded (deterministic) ranking, pseudonymous person codes. */
import { createHash } from 'crypto';

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest('hex');
}

/** Whitespace-delimited token count of the exact text (the word_count recorded in the snapshot). */
export function wordCount(text: string): number {
  const t = text.trim();
  return t === '' ? 0 : t.split(/\s+/).length;
}

/**
 * Deterministic pseudo-random rank for tie-breaks and sampling: sha256(seed NUL part1 NUL part2 ...).
 * Smaller hex string sorts first. Independent of input order, so the result depends only on the seed
 * and the ids, never on the order rows happened to arrive in.
 */
export function seedRank(seed: string, ...parts: string[]): string {
  return sha256Hex([seed, ...parts].join('\0'));
}

export function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Pseudonymous person codes P0001, P0002, ... assigned in order of seedRank(seed, person_key).
 * Deterministic for a given (seed, set of keys); input order does not matter; at least 4 digits.
 */
export function assignPersonCodes(personKeys: Iterable<string>, seed: string): Map<string, string> {
  const keys = [...new Set(personKeys)];
  const ranked = keys
    .map((k) => ({ k, r: seedRank(seed, k) }))
    .sort((a, b) => compareStr(a.r, b.r) || compareStr(a.k, b.k));
  const width = Math.max(4, String(ranked.length).length);
  return new Map(ranked.map((x, i) => [x.k, `P${String(i + 1).padStart(width, '0')}`]));
}
