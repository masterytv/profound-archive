/** Postgres jsonb returns object keys in its own order: values read back from it are compared and hashed canonically. */
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sameJson, sha256Hex } from '../lib/hash';
import { planSha256 } from '../lib/stage-common';

describe('canonicalJson / sameJson', () => {
  const recorded = { capSeed: 's', dupMinBlock: 5, nested: { b: [1, { y: 2, x: 1 }], a: null }, stopWordMin: 3 };
  // the order Postgres jsonb gives back: shorter keys first, then bytewise
  const fromJsonb = { b: undefined, nested: { a: null, b: [1, { x: 1, y: 2 }] }, capSeed: 's', stopWordMin: 3, dupMinBlock: 5 };
  it('key order, at any depth, does not matter', () => {
    expect(JSON.stringify(recorded)).not.toBe(JSON.stringify(fromJsonb));
    expect(sameJson(recorded, fromJsonb)).toBe(true);
    expect(canonicalJson(recorded)).toBe('{"capSeed":"s","dupMinBlock":5,"nested":{"a":null,"b":[1,{"x":1,"y":2}]},"stopWordMin":3}');
  });
  it('a changed value, a missing key, an extra key or a different array order is a difference', () => {
    expect(sameJson(recorded, { ...fromJsonb, dupMinBlock: 6 })).toBe(false);
    expect(sameJson(recorded, { ...fromJsonb, extra: 1 })).toBe(false);
    expect(sameJson({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameJson({ a: 1 }, { a: '1' })).toBe(false);
    expect(sameJson({ a: 1, b: 2 }, { a: 1 })).toBe(false);
  });
  it('a hash over a jsonb round-tripped plan equals the hash of the original (planSha256 is canonical)', () => {
    const plan = { people: [{ person_code: 'P1', group: '6+', videos: ['a', 'b'] }], reuse: { s2_run_id: 'x', videos: ['a'] } };
    const back = { reuse: { videos: ['a'], s2_run_id: 'x' }, people: [{ group: '6+', videos: ['a', 'b'], person_code: 'P1' }] };
    expect(planSha256(back)).toBe(planSha256(plan));
    expect(planSha256(plan)).toBe(sha256Hex(canonicalJson(plan)));
    expect(planSha256({ ...plan, people: [{ ...plan.people[0], videos: ['b', 'a'] }] })).not.toBe(planSha256(plan));
  });
});

describe('no value read back from jsonb is compared with a plain JSON.stringify', () => {
  const root = path.resolve(__dirname, '..');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const f = path.join(dir, n);
    return statSync(f).isDirectory() ? (n === 'tests' || n === 'node_modules' ? [] : files(f)) : f.endsWith('.ts') ? [f] : [];
  });
  it('no source file compares JSON.stringify(...) with ===, !==, or hashes it without canonicalJson', () => {
    const bad = files(root).filter((f) => /JSON\.stringify\([^\n]*\)\s*[!=]==|[!=]==\s*JSON\.stringify\(/.test(readFileSync(f, 'utf8')));
    expect(bad.map((f) => path.relative(root, f))).toEqual([]);
    const hashed = files(root).filter((f) => /sha256Hex\(\s*JSON\.stringify\(/.test(readFileSync(f, 'utf8')));
    expect(hashed.map((f) => path.relative(root, f))).toEqual([]);
  });
});
