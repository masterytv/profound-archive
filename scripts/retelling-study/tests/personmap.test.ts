import { describe, expect, it } from 'vitest';
import {
  canonicalKeys, compareCanonical, compareMaps, rebuildPersonMap,
  type CandidateRow, type LinkDecisionRow, type LinkRow, type MergeDecisionRow,
} from '../s0/personmap';

const CUT = '2026-12-07T00:00:00Z';
const OLD = '2026-06-01T00:00:00Z';
const NEW = '2026-12-07T08:00:00Z';

let lid = 0, did = 0, cid = 0, mid = 0;
const link = (video_id: string, person_key: string, source = 'profile_video_ids', created_at = OLD, id = ++lid): LinkRow => ({ id, video_id, person_key, source, created_at });
const dec = (link_id: number, decision: string, created_at = OLD, id = ++did): LinkDecisionRow => ({ id, link_id, decision, created_at });
const cand = (key_a: string, key_b: string, created_at = OLD, id = ++cid): CandidateRow => ({ id, key_a, key_b, created_at });
const mdec = (candidate_id: number, decision: string, created_at = OLD, id = ++mid): MergeDecisionRow => ({ id, candidate_id, decision, created_at });
const build = (o: Partial<Parameters<typeof rebuildPersonMap>[0]>) => rebuildPersonMap({ links: [], linkDecisions: [], candidates: [], mergeDecisions: [], ...o }, CUT);

describe('person map rebuilt as of the cutoff: link decisions', () => {
  it('only accepted links count; no decision (pending), reject and revert do not', () => {
    const l = [link('v1', 'profile:1', undefined, OLD, 1), link('v2', 'profile:2', undefined, OLD, 2), link('v3', 'profile:3', undefined, OLD, 3), link('v4', 'profile:4', undefined, OLD, 4)];
    const m = build({ links: l, linkDecisions: [dec(1, 'accept', OLD, 1), dec(2, 'reject', OLD, 2), dec(3, 'accept', OLD, 3), dec(3, 'revert', OLD, 4)] });
    expect([...m.entries()]).toEqual([['v1', 'profile:1']]);
  });
  it('the latest decision (highest id) wins, so a reversal undoes an acceptance and a re-accept restores it', () => {
    const l = [link('v1', 'profile:1', undefined, OLD, 1)];
    expect(build({ links: l, linkDecisions: [dec(1, 'accept', OLD, 1), dec(1, 'reject', OLD, 2)] }).size).toBe(0);
    expect(build({ links: l, linkDecisions: [dec(1, 'accept', OLD, 1), dec(1, 'reject', OLD, 2), dec(1, 'accept', OLD, 3)] }).get('v1')).toBe('profile:1');
  });
  it('decisions made at or after the cutoff are ignored: the earlier state stands', () => {
    const l = [link('v1', 'profile:1', undefined, OLD, 1)];
    expect(build({ links: l, linkDecisions: [dec(1, 'accept', OLD, 1), dec(1, 'reject', NEW, 2)] }).get('v1')).toBe('profile:1');
    expect(build({ links: l, linkDecisions: [dec(1, 'accept', CUT, 1)] }).size).toBe(0);      // exactly at the cutoff is not before it
    expect(build({ links: l, linkDecisions: [dec(1, 'reject', OLD, 1), dec(1, 'accept', NEW, 2)] }).size).toBe(0);
  });
  it('links created at or after the cutoff are ignored even if accepted', () => {
    const l = [link('v1', 'profile:1', undefined, NEW, 1)];
    expect(build({ links: l, linkDecisions: [dec(1, 'accept', OLD, 1)] }).size).toBe(0);
  });
  it('source precedence for a video with several accepted links, then lowest link id', () => {
    const l = [
      link('v1', 'anon:v1', 'baseline', OLD, 1),
      link('v1', 'named:x', 'transcript_self_name', OLD, 2),
      link('v1', 'named:y', 'exact_name_match', OLD, 3),
      link('v1', 'profile:7', 'profile_video_ids', OLD, 4),
      link('v2', 'named:a', 'exact_name_match', OLD, 6),
      link('v2', 'named:b', 'exact_name_match', OLD, 5),
    ];
    const m = build({ links: l, linkDecisions: l.map((x) => dec(x.id, 'accept', OLD, x.id)) });
    expect(m.get('v1')).toBe('profile:7');
    expect(m.get('v2')).toBe('named:b');      // same source: lowest link id (5)
  });
  it('unknown sources rank together with baseline, so the lowest link id decides between them', () => {
    const l = [link('v3', 'named:c', 'something_new', OLD, 8), link('v3', 'anon:v3', 'baseline', OLD, 7)];
    expect(build({ links: l, linkDecisions: l.map((x) => dec(x.id, 'accept', OLD, x.id)) }).get('v3')).toBe('anon:v3');
  });
});

describe('person map rebuilt as of the cutoff: merges', () => {
  const accepted = (...ls: LinkRow[]) => ({ links: ls, linkDecisions: ls.map((x) => dec(x.id, 'accept', OLD, x.id)) });
  it('merge decisions join people transitively and the canonical key is applied to every member', () => {
    const c1 = cand('profile:10', 'profile:2', OLD, 1), c2 = cand('named:bob', 'profile:10', OLD, 2);
    const m = build({
      ...accepted(link('v1', 'profile:10', undefined, OLD, 1), link('v2', 'named:bob', 'exact_name_match', OLD, 2), link('v3', 'profile:2', undefined, OLD, 3), link('v4', 'profile:99', undefined, OLD, 4)),
      candidates: [c1, c2], mergeDecisions: [mdec(1, 'merge', OLD, 1), mdec(2, 'merge', OLD, 2)],
    });
    expect(m.get('v1')).toBe('profile:2');     // profile:2 beats profile:10 numerically
    expect(m.get('v2')).toBe('profile:2');
    expect(m.get('v3')).toBe('profile:2');
    expect(m.get('v4')).toBe('profile:99');    // not in any merge
  });
  it('only the LATEST merge decision counts: keep_separate and revert undo a merge', () => {
    const base = { ...accepted(link('v1', 'profile:1', undefined, OLD, 1), link('v2', 'profile:2', undefined, OLD, 2)), candidates: [cand('profile:1', 'profile:2', OLD, 1)] };
    expect(build({ ...base, mergeDecisions: [mdec(1, 'merge', OLD, 1)] }).get('v2')).toBe('profile:1');
    expect(build({ ...base, mergeDecisions: [mdec(1, 'merge', OLD, 1), mdec(1, 'revert', OLD, 2)] }).get('v2')).toBe('profile:2');
    expect(build({ ...base, mergeDecisions: [mdec(1, 'merge', OLD, 1), mdec(1, 'keep_separate', OLD, 2)] }).get('v2')).toBe('profile:2');
    expect(build({ ...base, mergeDecisions: [mdec(1, 'keep_separate', OLD, 1)] }).get('v2')).toBe('profile:2');
  });
  it('merge decisions and candidates created at or after the cutoff are ignored', () => {
    const base = accepted(link('v1', 'profile:1', undefined, OLD, 1), link('v2', 'profile:2', undefined, OLD, 2));
    expect(build({ ...base, candidates: [cand('profile:1', 'profile:2', OLD, 1)], mergeDecisions: [mdec(1, 'merge', NEW, 1)] }).get('v2')).toBe('profile:2');
    expect(build({ ...base, candidates: [cand('profile:1', 'profile:2', NEW, 1)], mergeDecisions: [mdec(1, 'merge', OLD, 1)] }).get('v2')).toBe('profile:2');
    // an earlier merge stays even if it was reversed after the cutoff
    expect(build({ ...base, candidates: [cand('profile:1', 'profile:2', OLD, 1)], mergeDecisions: [mdec(1, 'merge', OLD, 1), mdec(1, 'revert', NEW, 2)] }).get('v2')).toBe('profile:1');
  });
});

describe('canonical key preference (bt_person_canonical)', () => {
  it('profile: over named: over anon:', () => {
    expect(canonicalKeys([['anon:v', 'named:z']]).get('anon:v')).toBe('named:z');
    expect(canonicalKeys([['named:a', 'profile:5']]).get('named:a')).toBe('profile:5');
    expect(canonicalKeys([['anon:v', 'profile:5'], ['anon:v', 'named:a']]).get('named:a')).toBe('profile:5');
  });
  it('lowest NUMERIC profile id: profile:9 beats profile:100 (not lexicographic)', () => {
    expect(canonicalKeys([['profile:100', 'profile:9']]).get('profile:100')).toBe('profile:9');
    expect([ 'profile:100', 'profile:9', 'profile:20'].sort(compareCanonical)[0]).toBe('profile:9');
    expect(compareCanonical('profile:007', 'profile:7')).toBeLessThan(0);   // equal value: then lexicographic
    expect(compareCanonical('profile:12345678901234567890', 'profile:9')).toBeGreaterThan(0);   // beyond 2^53
  });
  it('non-numeric profile keys sort after numeric ones, then lexicographically; named ties are lexicographic', () => {
    expect(canonicalKeys([['profile:abc', 'profile:3']]).get('profile:abc')).toBe('profile:3');
    expect(canonicalKeys([['profile:b', 'profile:a']]).get('profile:b')).toBe('profile:a');
    expect(canonicalKeys([['named:zed', 'named:amy']]).get('named:zed')).toBe('named:amy');
  });
  it('components are transitive and independent', () => {
    const c = canonicalKeys([['profile:5', 'profile:6'], ['profile:6', 'profile:7'], ['named:x', 'named:y']]);
    expect(c.get('profile:7')).toBe('profile:5');
    expect(c.get('named:y')).toBe('named:x');
    expect(c.has('profile:9')).toBe(false);
  });
});

describe('comparing the rebuilt map with the live view', () => {
  it('counts videos that differ in either direction', () => {
    const a = new Map([['v1', 'p1'], ['v2', 'p2'], ['v3', 'p3']]);
    const b = new Map([['v1', 'p1'], ['v2', 'pX'], ['v4', 'p4']]);
    expect(compareMaps(a, b)).toEqual({ rebuilt: 3, live: 3, differing: 3, onlyInRebuilt: 1, onlyInLive: 1, differentKey: 1 });
    expect(compareMaps(a, new Map(a)).differing).toBe(0);
  });
});
