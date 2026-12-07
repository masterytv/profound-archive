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
 * Canonical JSON: object keys sorted recursively (by code unit), arrays in their order, undefined-valued properties dropped
 * (as JSON.stringify does). Postgres jsonb stores keys in its own order, so a value read back from a jsonb column must
 * NEVER be compared or hashed with a plain JSON.stringify; use this (or sameJson) for every such comparison and hash.
 */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(sortKeysDeep(v));
}

/** Two JSON values are equal when their canonical forms are (key order does not matter, array order does). */
export function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort(compareStr)) if (o[k] !== undefined) out[k] = sortKeysDeep(o[k]);
    return out;
  }
  return v;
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
