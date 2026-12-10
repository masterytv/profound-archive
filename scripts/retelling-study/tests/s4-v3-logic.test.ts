/**
 * S4 align-v3, the pure core (s4/v3-logic.ts) and its prompts: map parsing and part assignment, the split of large parts, the answers of
 * steps 2 to 4 with every way they can be wrong, the conflict rule of step 3, and the composed rows with the failure rules and blinding.
 */
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { S4V3 } from '../lib/config';
import { prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, validateSchema, type JsonSchema } from '../lib/rt-prompts';
import {
  applyContra, applyMap, applyParts, applyPropose, applyCode, buildSide, buildUnits, checkAlignV3, codeUserMessage, composeRows, contraRequests, DETAIL_UNACCOUNTED, newChainPair, parseAlignV3, parseContra, parseMap, parsePropose,
  partsRequests, proposeRequests, reviewItemsStored, type MapPart, type Outcome, type Prov, type V3PairData, type V3Side,
  codeRequests, contextAt, flagsOf, labelLeaks, MAP_LABEL_LEAK, MAP_START_UNVERIFIED, type StoredReviewItem, placeStart, mapRulesOf, COVERAGE_UNKNOWN,
} from '../s4/v3-logic';
import { withContradictions, assertComposedIfV3, reviewTargetId, v3ReviewOf } from '../s4/v3-review';
import { buildView } from '../s6/text-view';
import { checkRow } from './rt-checks';

const map = loadStagePrompt('map', 'v2'), map1 = loadStagePrompt('map', 'v1'), align = loadStagePrompt('align', 'v3'), match = loadStagePrompt('match', 'v1'), contra = loadStagePrompt('contra', 'v1');
const tok = (i: number) => `w${i}`;
/** A telling of `n` distinct words; details are given as [first word, id]; quotes are 5 words long. */
function side(label: 'A' | 'B', n: number, details: Array<[number, number]>, video = label === 'A' ? 'va' : 'vb'): V3Side {
  const text = Array.from({ length: n }, (_, i) => tok(i)).join(' ');
  const nt = prepareTranscript(text);
  return buildSide(label, video, nt, [{ start: 0, endExcl: nt.normalized.length }], text,
    details.map(([w, id]) => ({ id, part: w < n / 2 ? 'BACKSTORY' : 'NDE', text: `detail ${id}`, quote: [0, 1, 2, 3, 4].map((k) => tok(w + k)).join(' ') })));
}
const q = (w: number) => [0, 1, 2, 3, 4].map((k) => tok(w + k)).join(' ');
const prov = (rawId: number, promptHash = 'h'): Prov => ({ rawId, promptHash, model: 'm', modelVersion: null });
const ok = (text: string, rawId = 1, h = 'h'): Outcome => ({ ok: true, text, prov: prov(rawId, h) });
const pairData = (A: V3Side, B: V3Side, swapped = false): V3PairData => ({ pair: { idx: 0, pair_id: 'P0001:va:vb', person_code: 'P0001', kind: 'consecutive', a: 'va', b: 'vb' }, swapped, A, B, shownA: '', shownB: '' });
const mapDoc = (parts: Array<{ label: string; a: number | null; b: number | null }>, same = 'yes') => JSON.stringify({
  same_event: same, event_quote_a: q(0), event_quote_b: q(0), parts: parts.map((p) => ({ label: p.label, start_quote_a: p.a === null ? null : q(p.a), start_quote_b: p.b === null ? null : q(p.b) })),
});

describe('align-v3 prompts and schemas', () => {
  const all = [map, align, match, contra];
  it('load with static system text, and their schemas take a good answer and refuse a missing or extra key', () => {
    const good: Record<string, unknown> = {
      map: JSON.parse(mapDoc([{ label: 'x', a: 0, b: null }])),
      align: { pairs: [{ a_id: 'A1', b_id: 'B1', change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' }], others: [{ id: 'A2', kind: 'aside', earlier_id: null }], unmatched: ['B2'] },
      match: { proposals: [{ id: 'A1', candidate_id: 'B2' }] },
      contra: { answer: 'similar', similar_subtype: 'LESS_SPECIFIC', reason: 'x' },
    };
    for (const p of all) {
      expect(p.system).toBe(p.template);
      expect(p.schema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(validateSchema(p.schema, good[p.name])).toEqual([]);
      expect(validateSchema(p.schema, { ...(good[p.name] as object), surprise: 1 }).length).toBeGreaterThan(0);
      const missing = { ...(good[p.name] as Record<string, unknown>) };
      delete missing[Object.keys(missing)[0]];
      expect(validateSchema(p.schema, missing).length).toBeGreaterThan(0);
    }
    expect(new Set(all.map((p) => p.sha256)).size).toBe(4);
  });
  it('no schema puts an enum beside a type list (the API rejects it)', () => {
    const offenders: string[] = [];
    const walk = (o: any, at: string) => { if (!o || typeof o !== 'object') return; if (Array.isArray(o.enum) && Array.isArray(o.type)) offenders.push(at); for (const [k, v] of Object.entries(o)) walk(v, `${at}.${k}`); };
    for (const p of all) walk(p.schema, p.name);
    expect(offenders).toEqual([]);
  });
  it('carry the PROTOCOL code definitions word for word and never say which telling is earlier', () => {
    for (const p of [align, contra]) {
      expect(p.template).toContain('CONSISTENT: Nearly the same detail, in different words or the same');
      expect(p.template).toContain('SIMILAR: Clearly the same detail, but changed in degree ("furious" against "annoyed"). Subtypes: MORE_SPECIFIC, LESS_SPECIFIC, OTHER_SHIFT');
      expect(p.template).toContain('CONTRADICTORY: The two versions cannot both be true');
    }
    expect(align.template).toContain('OTHER: Repetitions, self-corrections and asides (AI-CONS "other")');
    for (const p of all) {
      expect(p.template).toContain('carry no meaning about the order');
      // the map prompt names forbidden labels as examples ("first telling", "later version", ...): that one sentence is left out here
      expect(p.template.replace(/\("first telling".*?are not allowed\)/, '')).not.toMatch(/earlier telling|later telling|first telling|second telling/i);
    }
    expect(map.template).toMatch(/never names or hints at the order, the date or the age of a telling/);
  });
  it('map-v2 adds the quoting rules to map-v1 (kept unchanged for its run), and new chains use map-v2', () => {
    expect(S4V3.steps.map.promptVersion).toBe('v2');
    expect(map.schema).toEqual(map1.schema);
    for (const rule of ['including filler words such as "uh", "um", "like", "so" and "you know"', 'Never begin a quote with a word that is not there', 'never fewer than 5, never more than 15', "start_quote_a from telling A, start_quote_b from telling B"]) {
      expect(map.template).toContain(rule);
      expect(map1.template).not.toContain(rule);
    }
    expect(map1.sha256).not.toBe(map.sha256);
  });
  it('max_tokens per step are the §13 values, and no align-v3 code file names a model id', () => {
    // first-attempt values (review of 2026-12-09); a retry after a truncation doubles them (the engine's raisedMaxTokens)
    expect(Object.fromEntries(Object.entries(S4V3.steps).map(([k, v]) => [k, v.maxTokens]))).toEqual({ map: 32000, parts: 16000, contra1: 8000, propose: 16000, code: 16000, contra2: 8000, code2: 16000, contra3: 8000 });
    expect(new Set(Object.values(S4V3.steps).map((x) => x.passTag)).size).toBe(8);
    // code2 and contra3 repeat code and contra-2: the same prompt, model variable and max_tokens
    for (const [x, of] of [['code2', 'code'], ['contra3', 'contra2']] as const) {
      const a = S4V3.steps[x], b = S4V3.steps[of];
      expect([a.promptName, a.promptVersion, a.modelEnv, a.maxTokens]).toEqual([b.promptName, b.promptVersion, b.modelEnv, b.maxTokens]);
    }
    expect(S4V3.steps.contra1.modelEnv).toBe('RT_MODEL_CONTRA');
    const dir = path.join(__dirname, '..', 's4');
    for (const f of readdirSync(dir).filter((x) => x.startsWith('v3-') || x === 'align-v3.ts')) expect(readFileSync(path.join(dir, f), 'utf8')).not.toMatch(/claude-(haiku|sonnet|opus|fable)/);
  });
});

describe('map: same-event verdict, parts and their start quotes', () => {
  const A = side('A', 100, [[10, 1], [40, 2], [70, 3]]), B = side('B', 100, [[12, 11], [72, 13]]);
  it('refuses bad JSON, a schema break, unverified evidence, no parts, too many parts, an empty label and no verified start', () => {
    expect(parseMap('x', map.schema, A, B)).toMatchObject({ kind: 'bad', error: 'json_parse_error' });
    expect(parseMap('{"same_event":"maybe"}', map.schema, A, B)).toMatchObject({ kind: 'bad' });
    expect(parseMap(JSON.stringify({ same_event: 'yes', event_quote_a: 'never said these words here', event_quote_b: q(0), parts: [] }), map.schema, A, B)).toMatchObject({ kind: 'bad', error: 'same_event_evidence_unverified' });
    expect(parseMap(mapDoc([]), map.schema, A, B)).toMatchObject({ kind: 'bad', error: 'map_no_parts' });
    expect(parseMap(mapDoc(Array.from({ length: 26 }, (_, i) => ({ label: `p${i}`, a: 0, b: 0 }))), map.schema, A, B)).toMatchObject({ kind: 'bad', error: 'map_too_many_parts' });
    expect(parseMap(mapDoc([{ label: '  ', a: 0, b: 0 }]), map.schema, A, B)).toMatchObject({ kind: 'bad', error: 'map_empty_label' });
    expect(parseMap(mapDoc([{ label: 'x', a: 0, b: null }]), map.schema, A, B)).toMatchObject({ kind: 'bad', error: 'map_no_verified_start' });
    expect(parseMap(mapDoc([], 'no'), map.schema, A, B)).toMatchObject({ kind: 'ok', parts: [] });
  });
  it('assigns each detail to the part whose start comes last before its quote; a detail before every start goes to the first', () => {
    const r = parseMap(mapDoc([{ label: 'one', a: 30, b: 0 }, { label: 'two', a: 60, b: 50 }, { label: 'only A', a: 90, b: null }]), map.schema, A, B);
    if (r.kind !== 'ok') throw new Error(r.error);
    const u = buildUnits(r.parts, A, B);
    expect(u.units.map((x) => [x.label, x.a.map((d) => d.id), x.b.map((d) => d.id)])).toEqual([['one', [1, 2], [11]], ['two', [3], [13]]]);
    expect(u.units[0].coversB && u.units[1].coversB).toBe(true);
  });
  it('splits a part with more than 40 details on one side into units at quote offsets, both sides into as many units', () => {
    const big = side('A', 600, Array.from({ length: 90 }, (_, i) => [i * 6, i + 1] as [number, number]));
    const small = side('B', 600, Array.from({ length: 30 }, (_, i) => [i * 6, 100 + i] as [number, number]));
    const parts: MapPart[] = [{ k: 0, label: 'all', coversA: true, coversB: true, startA: 0, startB: 0 }];
    const u = buildUnits(parts, big, small);
    expect(u.splitParts).toBe(1);
    expect(u.units.map((x) => [x.a.length, x.b.length])).toEqual([[30, 10], [30, 10], [30, 10]]);
    expect(u.units.every((x) => x.a.length <= S4V3.maxDetailsPerUnit && x.label === 'all')).toBe(true);
    // in quote order: the first unit holds the earliest details of both tellings
    expect(u.units[0].a[0].label).toBe('A1');
    expect(u.units[2].b[9].label).toBe('B30');
  });
});

describe('answers of steps 2, 3 and 4', () => {
  const A = side('A', 100, [[10, 1], [20, 2], [30, 3]]), B = side('B', 100, [[10, 11], [20, 12], [30, 13]]);
  const [a1, a2, a3] = A.details, [b1, b2, b3] = B.details;
  const doc = (pairs: unknown[], others: unknown[] = [], unmatched: string[] = []) => JSON.stringify({ pairs, others, unmatched });
  const p = (a: string, b: string, code = 'CONSISTENT', sub: string | null = null) => ({ a_id: a, b_id: b, change_code: code, similar_subtype: sub });
  it('step 2: drops unknown ids, a wrong subtype and a detail used twice, and counts each', () => {
    const r = parseAlignV3(doc([p('A1', 'B1'), p('A9', 'B2'), p('A2', 'B2', 'SIMILAR', null), p('A1', 'B3'), p('A3', 'B3', 'CONTRADICTORY')]), align.schema, [a1, a2, a3], [b1, b2, b3], { allowOthers: true });
    if (r.kind !== 'ok') throw new Error(r.error);
    expect(r.pairs.map((x) => `${x.a.label}-${x.b.label}`)).toEqual(['A1-B1', 'A3-B3']);
    expect(r.dropped).toEqual({ pair_unknown_id: 1, pair_subtype_mismatch: 1, pair_reuses_detail: 1 });
    // A2 and B2 are in no list: the answer is bad (asked again within the allowance)
    expect(r.unaccounted.map((d) => d.label)).toEqual(['A2', 'B2']);
    expect(checkAlignV3(r)).toEqual({ ok: false, error: DETAIL_UNACCOUNTED });
  });
  it('unmatched: every detail must be in pairs, others or unmatched; unknown, repeated and already coded ids there are dropped and counted', () => {
    const r = parseAlignV3(doc([p('A1', 'B1')], [{ id: 'A3', kind: 'aside', earlier_id: null }], ['A2', 'B2', 'B3', 'B3', 'A1', 'A9']), align.schema, [a1, a2, a3], [b1, b2, b3], { allowOthers: true });
    if (r.kind !== 'ok') throw new Error(r.error);
    expect(r.unmatched.map((d) => d.label)).toEqual(['A2', 'B2', 'B3']);
    expect(r.dropped).toEqual({ unmatched_repeated: 1, unmatched_also_coded: 1, unmatched_unknown_id: 1 });
    expect(checkAlignV3(r)).toEqual({ ok: true });
    expect(parseAlignV3(JSON.stringify({ pairs: [], others: [] }), align.schema, [a1], [b1], { allowOthers: true })).toMatchObject({ kind: 'bad', error: 'schema: $.unmatched: required property missing' });
  });
  it('OTHER: repeat and correction need an earlier detail of the same telling; aside has none; invalid ones are kept with their reason', () => {
    const r = parseAlignV3(doc([p('A1', 'B1')], [
      { id: 'A3', kind: 'repeat', earlier_id: 'A2' },          // valid
      { id: 'B3', kind: 'correction', earlier_id: 'A2' },      // other telling
      { id: 'B2', kind: 'repeat', earlier_id: 'B3' },          // not earlier
      { id: 'A2', kind: 'aside', earlier_id: 'A1' },           // aside with an id
      { id: 'A1', kind: 'aside', earlier_id: null },           // a paired detail: dropped
    ]), align.schema, [a1, a2, a3], [b1, b2, b3], { allowOthers: true });
    if (r.kind !== 'ok') throw new Error(r.error);
    expect(r.others.map((o) => [o.d.label, o.error])).toEqual([['A3', null], ['B3', 'other_invalid_earlier_other_telling'], ['B2', 'other_invalid_earlier_not_earlier'], ['A2', 'other_invalid_aside_with_id']]);
    expect(r.dropped).toEqual({ other_on_paired_detail: 1 });
    const none = parseAlignV3(doc([], [{ id: 'A3', kind: 'repeat', earlier_id: null }, { id: 'A2', kind: 'repeat', earlier_id: 'A9' }]), align.schema, [a1, a2, a3], [b1, b2, b3], { allowOthers: true });
    expect(none.kind === 'ok' && none.others.map((o) => o.error)).toEqual(['other_invalid_no_earlier_id', 'other_invalid_unknown_earlier_id']);
  });
  it('code step: only proposed pairs count, and OTHER is not taken there', () => {
    const r = parseAlignV3(doc([p('A1', 'B1'), p('A2', 'B3')], [{ id: 'A3', kind: 'aside', earlier_id: null }]), align.schema, [a1, a2], [b1, b3], { allowed: new Set(['A1|B1']), allowOthers: false });
    expect(r.kind === 'ok' && [r.pairs.length, r.dropped]).toEqual([1, { pair_not_proposed: 1, other_in_code_step: 1 }]);
    // a proposal not decided (A2, B3 in no list) makes the answer bad
    expect(r.kind === 'ok' && checkAlignV3(r)).toEqual({ ok: false, error: DETAIL_UNACCOUNTED });
    // the code step lists the proposals one by one, so the model decides each
    const user = codeUserMessage([a1, a2], [b1, b3], [{ a: a1, b: b1 }, { a: a2, b: b3 }]);
    expect(user).toContain('- A1 and B1\n- A2 and B3');
    expect(align.template).toContain('decide each named pair on its own');
  });
  it('propose: unknown ids are dropped (conflicts are left to the one rule of applyPropose); contra: the subtype goes with similar only', () => {
    const r = parsePropose(JSON.stringify({ proposals: [{ id: 'A1', candidate_id: 'B1' }, { id: 'A1', candidate_id: 'B2' }, { id: 'A7', candidate_id: 'B2' }] }), match.schema, [a1], [b1, b2]);
    expect(r.kind === 'ok' && [r.proposals.length, r.dropped]).toEqual([2, { proposal_unknown_id: 1 }]);
    expect(parseContra(JSON.stringify({ answer: 'keep', similar_subtype: 'MORE_SPECIFIC', reason: 'x' }), contra.schema)).toMatchObject({ kind: 'bad', error: 'contra_subtype_mismatch' });
    expect(parseContra(JSON.stringify({ answer: 'similar', similar_subtype: 'MORE_SPECIFIC', reason: 'x' }), contra.schema)).toMatchObject({ kind: 'ok', answer: 'similar' });
    expect(parseContra('nope', contra.schema)).toMatchObject({ kind: 'bad', error: 'json_parse_error' });
  });
});

describe('the chain of one pair and its composed rows', () => {
  // A: 4 details, B: 3; part "one" covered by both, part "two" by A only
  const mk = (swapped = false) => {
    const A = side('A', 200, [[10, 1], [20, 2], [30, 3], [150, 4]]), B = side('B', 200, [[10, 11], [20, 12], [30, 13]]);
    const cp = newChainPair(pairData(A, B, swapped));
    applyMap(cp, ok(mapDoc([{ label: 'one', a: 0, b: 0 }, { label: 'two', a: 120, b: null }]), 1, 'map'), map.schema);
    return cp;
  };
  /** a parts answer for unit "one" (A1-A3, B1-B3): every detail not paired or under others is listed under unmatched */
  const ans = (pairs: Array<{ a_id: string; b_id: string } & Record<string, unknown>>, others: Array<{ id: string } & Record<string, unknown>> = []) => {
    const used = new Set([...pairs.flatMap((x) => [x.a_id, x.b_id]), ...others.map((o) => o.id)]);
    return JSON.stringify({ pairs, others, unmatched: ['A1', 'A2', 'A3', 'B1', 'B2', 'B3'].filter((x) => !used.has(x)) });
  };
  const parts = (cp: ReturnType<typeof mk>, text: string | null) => new Map(partsRequests(cp, align.schema).map((r) => [r.key, text === null ? { ok: false, error: 'json_parse_error', prov: prov(2, 'al') } as Outcome : ok(text, 2, 'al')]));
  it('codes unpaired details from step 1 coverage; a step-2 pair stays; every detail gets exactly one row', () => {
    const cp = mk();
    expect(partsRequests(cp, align.schema).map((r) => r.key)).toEqual(['p0-u0']);        // part "two" has details on one side only: no request
    applyParts(cp, parts(cp, ans([{ a_id: 'A1', b_id: 'B1', change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' }], [{ id: 'A3', kind: 'repeat', earlier_id: 'A2' }])), align.schema);
    applyContra(cp, 'parts', new Map(), contra.schema);
    // A4 (part "two", A only) is checked against the unpaired B details of the neighbouring part "one"
    expect(proposeRequests(cp, match.schema).map((r) => r.key)).toEqual(['p0-a0-0', 'p0-a1-0', 'p0-b0-0']);
    applyPropose(cp, new Map(proposeRequests(cp, match.schema).map((r) => [r.key, ok(JSON.stringify({ proposals: [] }), 3)])), match.schema);
    applyCode(cp, new Map(), align.schema);
    const rows = composeRows(cp);
    expect(rows[0]).toMatchObject({ error: 'same_event_yes', valid: false });
    const by = (id: number) => rows.find((r) => r.detail_id_a === id || r.detail_id_b === id)!;
    expect(by(1)).toMatchObject({ detail_id_b: 11, change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC', story_part: 'one', valid: true });
    expect(by(3)).toMatchObject({ change_code: 'OTHER', covered: true, valid: true });
    expect(by(2)).toMatchObject({ change_code: 'OMITTED', covered: true, valid: true, prov: { promptHash: 'map' } });   // B covers part "one"
    expect(by(12)).toMatchObject({ change_code: 'NEW', detail_id_a: null });
    expect(by(4)).toMatchObject({ change_code: 'NOT_COVERED', covered: false, story_part: 'two' });                       // B does not cover part "two"
    expect(rows).toHaveLength(1 + 6);
    expect(rows.slice(1).every((r) => r.quote_a_verified || r.quote_b_verified)).toBe(true);
  });
  it('blinding: with the coin swapped, model A is the later telling and every row is stored the other way round', () => {
    const cp = mk(true);
    applyParts(cp, parts(cp, ans([{ a_id: 'A1', b_id: 'B1', change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' }], [])), align.schema);
    const rows = composeRows(cp);
    const pairRow = rows.find((r) => r.change_code === 'SIMILAR')!;
    expect(pairRow).toMatchObject({ detail_id_a: 11, detail_id_b: 1, similar_subtype: 'LESS_SPECIFIC' });
    expect(rows.find((r) => r.detail_id_b === 2)).toMatchObject({ change_code: 'NEW' });        // model A's unpaired detail is in the LATER telling
    expect(rows.find((r) => r.detail_id_a === 12)).toMatchObject({ change_code: 'OMITTED' });
  });
  it('a failed parts request makes its details invalid detail_not_aligned rows; an invalid OTHER is an invalid row with its reason', () => {
    const cp = mk();
    applyParts(cp, parts(cp, null), align.schema);
    const rows = composeRows(cp);
    expect(rows.filter((r) => r.error === 'detail_not_aligned')).toHaveLength(6);
    expect(rows.filter((r) => r.valid).map((r) => r.change_code)).toEqual(['NOT_COVERED']);
    expect(cp.counts['parts.failed.json_parse_error']).toBe(1);
    const cp2 = mk();
    applyParts(cp2, parts(cp2, ans([], [{ id: 'A2', kind: 'correction', earlier_id: 'B1' }])), align.schema);
    expect(composeRows(cp2).find((r) => r.detail_id_a === 2)).toMatchObject({ valid: false, error: 'other_invalid_earlier_other_telling', change_code: null, story_part: 'one' });
  });
  it('a failed map step leaves the judgement row only, with its error', () => {
    const cp = newChainPair(pairData(side('A', 50, [[10, 1]]), side('B', 50, [[10, 2]])));
    applyMap(cp, { ok: false, error: 'map_no_verified_start', prov: prov(9) }, map.schema);
    expect(composeRows(cp)).toMatchObject([{ error: 'map_no_verified_start', valid: false }]);
    const un = newChainPair(pairData(side('A', 50, [[10, 1]]), side('B', 50, [[10, 2]])));
    applyMap(un, { ok: false, error: 'same_event_evidence_unverified', prov: prov(9) }, map.schema);
    expect(un.verdict).toBe('unverified');
    expect(composeRows(un)).toHaveLength(1);
  });
  it('step 4: not_same unpairs and keeps the item for review; step 3 may not pair it again; conflicting proposals are all dropped', () => {
    const cp = mk();
    applyParts(cp, parts(cp, ans([{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], [])), align.schema);
    expect(contraRequests(cp, 'parts', contra.schema).map((r) => r.key)).toEqual(['p0-c0']);
    applyContra(cp, 'parts', new Map([['p0-c0', ok(JSON.stringify({ answer: 'not_same', similar_subtype: null, reason: 'x' }), 5)]]), contra.schema);
    expect(cp.pairs.size).toBe(0);
    expect(reviewItemsStored(cp)).toMatchObject([{ detail_id_a: 1, detail_id_b: 11, source: 'parts', contra: 'not_same' }]);
    const reqs = proposeRequests(cp, match.schema);
    // A side proposes A1-B1 (rejected by step 4) and A2-B2; B side proposes B3-A2: A2 now has two partners, so both of its proposals go
    applyPropose(cp, new Map(reqs.map((r) => [r.key, ok(JSON.stringify({ proposals: r.key.includes('-a') ? [{ id: 'A1', candidate_id: 'B1' }, { id: 'A2', candidate_id: 'B2' }, { id: 'A3', candidate_id: 'B3' }] : [{ id: 'B3', candidate_id: 'A2' }] }), 6)])), match.schema);
    expect(cp.proposals).toEqual([]);
    expect(cp.counts).toMatchObject({ 'propose.dropped.rejected_by_contra': 1, 'propose.dropped.conflict': 3 });
    // a failed step-4 request keeps the CONTRADICTORY (for review)
    const cp2 = mk();
    applyParts(cp2, parts(cp2, ans([{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], [])), align.schema);
    applyContra(cp2, 'parts', new Map([['p0-c0', { ok: false, error: 'retry_allowance_exhausted', prov: prov(7) } as Outcome]]), contra.schema);
    expect([...cp2.pairs.values()].map((x) => [x.code, x.contra])).toEqual([['CONTRADICTORY', 'failed']]);
    expect(reviewItemsStored(cp2)).toMatchObject([{ contra: 'failed', result: 'CONTRADICTORY' }]);
    // step 4 RECODES (§13 row): consistent -> CONSISTENT, similar -> SIMILAR with its subtype; the item still goes to review, with the result
    const cp3 = mk();
    applyParts(cp3, parts(cp3, ans([{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], [])), align.schema);
    applyContra(cp3, 'parts', new Map([['p0-c0', ok(JSON.stringify({ answer: 'consistent', similar_subtype: null, reason: 'x' }), 8, 'contra')]]), contra.schema);
    expect(composeRows(cp3).find((r) => r.detail_id_a === 1)).toMatchObject({ change_code: 'CONSISTENT', similar_subtype: null, valid: true, prov: { rawId: 8, promptHash: 'contra' } });
    expect(reviewItemsStored(cp3)).toMatchObject([{ detail_id_a: 1, detail_id_b: 11, contra: 'consistent', result: 'CONSISTENT', result_subtype: null }]);
    for (const swapped of [false, true]) {
      const cp4 = mk(swapped);
      applyParts(cp4, parts(cp4, ans([{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], [])), align.schema);
      applyContra(cp4, 'parts', new Map([['p0-c0', ok(JSON.stringify({ answer: 'similar', similar_subtype: 'MORE_SPECIFIC', reason: 'x' }), 9)]]), contra.schema);
      // stored subtypes are "later relative to earlier": with the coin swapped, model B is the earlier telling
      const sub = swapped ? 'LESS_SPECIFIC' : 'MORE_SPECIFIC';
      expect(composeRows(cp4).find((r) => r.change_code === 'SIMILAR')).toMatchObject({ similar_subtype: sub, valid: true });
      expect(reviewItemsStored(cp4)).toMatchObject([{ contra: 'similar', contra_subtype: sub, result: 'SIMILAR', result_subtype: sub }]);
    }
    // keep leaves it CONTRADICTORY, with the step-2 answer as its source
    const cp5 = mk();
    applyParts(cp5, parts(cp5, ans([{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], [])), align.schema);
    applyContra(cp5, 'parts', new Map([['p0-c0', ok(JSON.stringify({ answer: 'keep', similar_subtype: null, reason: 'x' }), 10)]]), contra.schema);
    expect(composeRows(cp5).find((r) => r.detail_id_a === 1)).toMatchObject({ change_code: 'CONTRADICTORY', prov: { rawId: 2 } });
    // not_same: both details coded by coverage (OMITTED / NEW), and the item is in review as UNPAIRED
    expect(composeRows(cp).filter((r) => r.detail_id_a === 1 || r.detail_id_b === 11).map((r) => r.change_code).sort()).toEqual(['NEW', 'OMITTED']);
    expect(reviewItemsStored(cp)[0]).toMatchObject({ result: 'UNPAIRED' });
  });
  it('a failed propose or code request flags the pair, which keeps its step-2 rows', () => {
    const cp = mk();
    applyParts(cp, parts(cp, ans([{ a_id: 'A1', b_id: 'B1', change_code: 'CONSISTENT', similar_subtype: null }], [])), align.schema);
    applyPropose(cp, new Map(proposeRequests(cp, match.schema).map((r) => [r.key, { ok: false, error: 'truncated', prov: prov(4) } as Outcome])), match.schema);
    applyCode(cp, new Map(), align.schema);
    expect(cp.step3Failed).toBe(true);
    expect(cp.counts['step3.flagged_pairs']).toBe(1);
    expect(composeRows(cp).filter((r) => r.valid).map((r) => r.change_code).sort()).toEqual(['CONSISTENT', 'NEW', 'NEW', 'NOT_COVERED', 'OMITTED', 'OMITTED']);
  });
  it('every context is the experiencer-only text around the quote', () => {
    const s = side('A', 300, [[150, 1]]);
    expect(s.details[0].before.split(' ')).toHaveLength(50);
    expect(s.details[0].before.endsWith('w149')).toBe(true);
    expect(s.details[0].after.startsWith('w155')).toBe(true);
  });
});

describe('review fixes of 2026-12-09', () => {
  const ans = (pairs: Array<Record<string, unknown>>, others: Array<Record<string, unknown>>, unmatched: string[]) => JSON.stringify({ pairs, others, unmatched });
  const mk = (swapped = false) => {
    const A = side('A', 200, [[10, 1], [20, 2], [30, 3], [150, 4]]), B = side('B', 200, [[10, 11], [20, 12], [30, 13]]);
    return newChainPair(pairData(A, B, swapped));
  };
  it('S1 (map-v1 rules, kept for map-v1 runs): a start quote that does not verify makes the map answer bad; the last answer after the retries is used with that part not covered', () => {
    const doc = JSON.stringify({ same_event: 'yes', event_quote_a: q(0), event_quote_b: q(0), parts: [
      { label: 'one', start_quote_a: q(0), start_quote_b: q(0) }, { label: 'two', start_quote_a: q(120), start_quote_b: 'not in this telling at all' }] });
    const cp = mk();
    expect(parseMap(doc, map1.schema, cp.data.A, cp.data.B, { rules: 'v1' })).toMatchObject({ kind: 'bad', error: MAP_START_UNVERIFIED });
    expect(parseMap(doc, map1.schema, cp.data.A, cp.data.B, { acceptUnverifiedStarts: true, rules: 'v1' })).toMatchObject({ kind: 'ok', startsUnverified: { a: 0, b: 1 } });
    // the engine's "not retried" marker carries the last answer's text and its cause
    applyMap(cp, { ok: false, error: 'retry_allowance_exhausted', cause: MAP_START_UNVERIFIED, text: doc, prov: prov(1, 'map') }, map1.schema, 'v1');
    expect(cp.verdict).toBe('yes');
    expect(cp.startUnverified).toBe(true);
    expect(cp.units.find((u) => u.label === 'two')).toMatchObject({ coversA: true, coversB: false });
    applyParts(cp, new Map([['p0-u0', ok(ans([], [], ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']), 2)]]), align.schema);
    expect(composeRows(cp).find((r) => r.detail_id_a === 4)).toMatchObject({ change_code: 'NOT_COVERED', covered: false, story_part: 'two' });
    expect(flagsOf([cp])).toEqual({ step3_failed: [], start_unverified: ['P0001:va:vb'], start_tolerant: [], context_unlocated: [] });
    // any other failure of the map step excludes the pair
    const cp2 = mk();
    applyMap(cp2, { ok: false, error: 'retry_allowance_exhausted', cause: 'map_no_parts', text: doc, prov: prov(1) }, map1.schema, 'v1');
    expect(cp2.verdict).toBe('failed');
  });
  it('nit: a part label naming a year or the order of the tellings makes the map answer bad', () => {
    expect(labelLeaks('the 1998 accident')).toBe(true);
    expect(labelLeaks('what the first telling adds')).toBe(true);
    expect(labelLeaks('Later version only')).toBe(true);
    expect(labelLeaks('the first light')).toBe(false);
    expect(labelLeaks('heart and tunnel')).toBe(false);
    const cp = mk();
    const doc = JSON.stringify({ same_event: 'yes', event_quote_a: q(0), event_quote_b: q(0), parts: [{ label: 'the earlier telling', start_quote_a: q(0), start_quote_b: q(0) }] });
    expect(parseMap(doc, map.schema, cp.data.A, cp.data.B)).toMatchObject({ kind: 'bad', error: MAP_LABEL_LEAK });
  });
  it('S3: a last answer that leaves details out gives invalid detail_not_accounted rows, never a change code; other failures fail the unit', () => {
    const doc = JSON.stringify({ same_event: 'yes', event_quote_a: q(0), event_quote_b: q(0), parts: [{ label: 'one', start_quote_a: q(0), start_quote_b: q(0) }, { label: 'two', start_quote_a: q(120), start_quote_b: null }] });
    const cp = mk();
    applyMap(cp, ok(doc, 1, 'map'), map.schema);
    const partial = ans([{ a_id: 'A1', b_id: 'B1', change_code: 'CONSISTENT', similar_subtype: null }], [], ['A2', 'B2']);
    expect(partsRequests(cp, align.schema)[0].check(partial)).toEqual({ ok: false, error: DETAIL_UNACCOUNTED });
    applyParts(cp, new Map([['p0-u0', { ok: false, error: 'retry_allowance_exhausted', cause: DETAIL_UNACCOUNTED, text: partial, prov: prov(3, 'al') } as Outcome]]), align.schema);
    const rows = composeRows(cp);
    expect(rows.filter((r) => r.error === 'detail_not_accounted').map((r) => r.detail_id_a ?? r.detail_id_b).sort((x, y) => Number(x) - Number(y))).toEqual([3, 13]);
    expect(rows.filter((r) => r.error === 'detail_not_accounted').every((r) => r.valid === false && r.change_code === null && r.prov.rawId === 3)).toBe(true);
    expect(rows.find((r) => r.detail_id_a === 1)).toMatchObject({ change_code: 'CONSISTENT', valid: true });
    expect(cp.counts).toMatchObject({ 'parts.last_answer_with_unaccounted': 1, 'parts.unaccounted_details': 2 });
    // a detail left unaccounted is not offered to step 3
    expect(proposeRequests(cp, match.schema).flatMap((r) => [...r.user.matchAll(/"id":"([AB]\d+)"/g)].map((m) => m[1]))).not.toContain('A3');
    // the same failure for another cause: the unit's details are detail_not_aligned
    const cp2 = mk();
    applyMap(cp2, ok(doc, 1, 'map'), map.schema);
    applyParts(cp2, new Map([['p0-u0', { ok: false, error: 'retry_allowance_exhausted', cause: 'json_parse_error', text: 'x', prov: prov(3) } as Outcome]]), align.schema);
    expect(composeRows(cp2).filter((r) => r.error === 'detail_not_aligned')).toHaveLength(6);
  });
  it('S6: the context is taken at the detail\'s own occurrence of a repeated quote; a quote not in the shown text has none (counted, flagged)', () => {
    // the words w0..w4 appear twice: positions 0 and 100
    const words = Array.from({ length: 200 }, (_, i) => tok(i >= 100 && i < 105 ? i - 100 : i));
    const text = words.join(' ');
    const nt = prepareTranscript(text);
    const spans = [{ start: 0, endExcl: nt.normalized.length }];
    const second = nt.normalized.indexOf(' w0 w1 w2 w3 w4', 10) + 1;
    const s = buildSide('A', 'va', nt, spans, text, [{ id: 1, part: 'NDE', text: 'd', quote: q(0), offsetHint: second }, { id: 2, part: 'NDE', text: 'd', quote: q(0), offsetHint: 0 }]);
    const byId = new Map(s.details.map((d) => [d.id, d]));
    expect(byId.get(1)!.offset).toBe(second);
    expect(byId.get(1)!.before.endsWith('w99')).toBe(true);
    expect(byId.get(2)!.before).toBe('');
    expect(byId.get(2)!.after.startsWith('w5')).toBe(true);
    // the shown (experiencer-only) text lacks the quote: no context
    expect(contextAt(buildView('other words only'), q(0), 0, nt, spans)).toEqual({ before: '', after: '', contextLocated: false });
    const lost = buildSide('A', 'va', nt, spans, 'other words only', [{ id: 3, part: 'NDE', text: 'd', quote: q(0), offsetHint: 0 }]);
    const cp = newChainPair(pairData(lost, side('B', 50, [[10, 11]])));
    expect(cp.contextUnlocated).toBe(1);
    expect(cp.counts['context.unlocated']).toBe(1);
    expect(flagsOf([cp]).context_unlocated).toEqual(['P0001:va:vb']);
  });
  it('a pair found by step 3 takes the story part of the EARLIER telling\'s detail, with the coin either way', () => {
    for (const swapped of [false, true]) {
      // A4 sits in part "two" (A only); B3 in part "one"
      const doc = JSON.stringify({ same_event: 'yes', event_quote_a: q(0), event_quote_b: q(0), parts: [{ label: 'one', start_quote_a: q(0), start_quote_b: q(0) }, { label: 'two', start_quote_a: q(120), start_quote_b: null }] });
      const cp = mk(swapped);
      applyMap(cp, ok(doc, 1, 'map'), map.schema);
      applyParts(cp, new Map([['p0-u0', ok(ans([], [], ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']), 2)]]), align.schema);
      applyContra(cp, 'parts', new Map(), contra.schema);
      applyPropose(cp, new Map(proposeRequests(cp, match.schema).map((r) => [r.key, ok(JSON.stringify({ proposals: r.key.includes('-a1') ? [{ id: 'A4', candidate_id: 'B3' }] : [] }), 4)])), match.schema);
      expect(codeRequests(cp, align.schema).map((r) => r.key)).toEqual(['p0-q0']);
      applyCode(cp, new Map([['p0-q0', ok(ans([{ a_id: 'A4', b_id: 'B3', change_code: 'CONSISTENT', similar_subtype: null }], [], []), 5)]]), align.schema);
      const row = composeRows(cp).find((r) => r.change_code === 'CONSISTENT')!;
      // not swapped: model A (A4, part "two") is the earlier telling; swapped: model B (B3, part "one") is
      expect(row.story_part).toBe(swapped ? 'one' : 'two');
    }
  });
  it('every composed row kind passes the migration\'s CHECK constraints (valid_complete, not_covered_flag, subtype, code_shape, quotes_present, verified_has_offset)', () => {
    const doc = JSON.stringify({ same_event: 'yes', event_quote_a: q(0), event_quote_b: q(0), parts: [{ label: 'one', start_quote_a: q(0), start_quote_b: q(0) }, { label: 'two', start_quote_a: q(120), start_quote_b: null }] });
    const all: Array<ReturnType<typeof composeRows>[number] & { swapped: boolean }> = [];
    for (const swapped of [false, true]) {
      const push = (rs: ReturnType<typeof composeRows>) => all.push(...rs.map((r) => ({ ...r, swapped })));
      // pairs of each code, OTHER valid and invalid, unpaired by coverage, not covered, unaccounted
      const cp = mk(swapped);
      applyMap(cp, ok(doc, 1, 'map'), map.schema);
      applyParts(cp, new Map([['p0-u0', { ok: false, error: 'retry_allowance_exhausted', cause: DETAIL_UNACCOUNTED, prov: prov(2), text: ans([{ a_id: 'A1', b_id: 'B1', change_code: 'SIMILAR', similar_subtype: 'OTHER_SHIFT' }], [{ id: 'A3', kind: 'repeat', earlier_id: 'A2' }, { id: 'B2', kind: 'repeat', earlier_id: 'B3' }], []) } as Outcome]]), align.schema);
      push(composeRows(cp));
      for (const [code, sub] of [['CONSISTENT', null], ['CONTRADICTORY', null]] as const) {
        const c2 = mk(swapped);
        applyMap(c2, ok(doc, 1, 'map'), map.schema);
        applyParts(c2, new Map([['p0-u0', ok(ans([{ a_id: 'A1', b_id: 'B1', change_code: code, similar_subtype: sub }], [], ['A2', 'A3', 'B2', 'B3']), 2)]]), align.schema);
        push(composeRows(c2));
      }
      const failed = mk(swapped);
      applyMap(failed, ok(doc, 1, 'map'), map.schema);
      applyParts(failed, new Map([['p0-u0', { ok: false, error: 'truncated', prov: prov(2) } as Outcome]]), align.schema);
      push(composeRows(failed));
      const none = mk(swapped);
      applyMap(none, { ok: false, error: 'same_event_evidence_unverified', prov: prov(1) }, map.schema);
      push(composeRows(none));
    }
    const kinds = new Set(all.map((r) => (r.valid ? String(r.change_code) : `invalid:${r.error}`)));
    for (const k of ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'NOT_COVERED', 'OTHER', 'invalid:detail_not_accounted', 'invalid:detail_not_aligned', 'invalid:other_invalid_earlier_not_earlier', 'invalid:same_event_yes', 'invalid:same_event_evidence_unverified']) expect(kinds).toContain(k);
    // model telling A holds details 1-4: the earlier telling 'va', or the later 'vb' when the coin is swapped
    const tablesOf = (sw: boolean) => ({ rt_prompts: [{ sha256: 'h' }], rt_snapshot: [{ run_id: 's', video_id: 'va' }, { run_id: 's', video_id: 'vb' }], rt_details: [1, 2, 3, 4].map((id) => ({ id, video_id: sw ? 'vb' : 'va' })).concat([11, 12, 13].map((id) => ({ id, video_id: sw ? 'va' : 'vb' }))) });
    for (const r of all) {
      const { prov: p, swapped: sw, ...rest } = r;
      const tables = tablesOf(sw);
      const row = { ...rest, run_id: 'x', snapshot_run_id: 's', check_role: 'primary', pair_id: 'P0001:va:vb', person_code: 'P0001', pair_kind: 'consecutive', video_id_a: 'va', video_id_b: 'vb', attempt: 1, model: p.model, prompt_hash: 'h' };
      expect(checkRow('rt_alignments', row, tables)).toBeNull();
    }
  });
});

describe('align-v3 for the readers (s4/v3-review.ts)', () => {
  const item = (a: number, b: number, result: StoredReviewItem['result']): StoredReviewItem => ({ pair_id: 'P1:va:vb', detail_id_a: a, detail_id_b: b, source: 'parts', contra: 'not_same', contra_subtype: null, result, result_subtype: null, story_part: 'x' });
  const row = (id: number, a: number | null, b: number | null, code: string) => ({ id, pair_id: 'P1:va:vb', detail_id_a: a, detail_id_b: b, change_code: code, valid: true, similar_subtype: code === 'SIMILAR' ? 'OTHER_SHIFT' : null, covered: true });
  it('withContradictions recodes a recoded pair, rejoins an unpaired one, and leaves one whose detail is now in another pair', () => {
    const rows = [row(1, 1, 11, 'SIMILAR'), row(2, 2, null, 'OMITTED'), row(3, null, 12, 'NEW'), row(4, 3, 14, 'CONSISTENT'), row(5, null, 13, 'NEW'), row(6, 5, 15, 'CONTRADICTORY')];
    const items = [item(1, 11, 'SIMILAR'), item(2, 12, 'UNPAIRED'), item(3, 13, 'UNPAIRED'), item(5, 15, 'CONTRADICTORY')];
    const w = withContradictions(rows, items, () => true);
    expect([w.recoded, w.rejoined, w.notApplicable.length]).toEqual([1, 1, 1]);
    expect(w.rows.filter((r) => r.change_code === 'CONTRADICTORY').map((r) => [r.id, r.detail_id_a, r.detail_id_b, r.similar_subtype])).toEqual([[1, 1, 11, null], [6, 5, 15, null], [-2, 2, 12, null]]);
    expect(w.rows).toHaveLength(5);
    expect(rows[0].change_code).toBe('SIMILAR');           // the input is not changed
    expect(withContradictions(rows, items, () => false).rows).toEqual(rows);
  });
  it('the review target is the detail pair (no person code); a step run is refused, an older run has no v3 review', () => {
    expect(reviewTargetId(12, 345)).toBe('v3cx:12:345');
    expect(() => assertComposedIfV3({ id: 'b-parts', params: { v3: { step: 'parts' } } }, 's7')).toThrow(/step run/);
    expect(v3ReviewOf({ id: 'old', params: {} })).toBeNull();
    expect(() => v3ReviewOf({ id: 'b-c1', params: { v3: { step: 'compose' } } })).toThrow(/records no review items/);
  });
});

void ({} as JsonSchema);

describe('map-v2 (build note 25): tolerant start quotes, unknown coverage, the 20% gate', () => {
  /** A telling from free text, one experiencer span over all of it; details as [quote, id]. */
  const told = (label: 'A' | 'B', text: string, details: Array<[string, number]> = []): V3Side => {
    const nt = prepareTranscript(text);
    return buildSide(label, label === 'A' ? 'va' : 'vb', nt, [{ start: 0, endExcl: nt.normalized.length }], text, details.map(([quote, id]) => ({ id, part: 'NDE', text: `detail ${id}`, quote })));
  };
  const fill = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ');
  const textA = [
    fill('a', 20), 'i was uh sad very sad for a few days after the crash happened', fill('b', 20),
    'well for me the lights went out all at once that night in the ward', fill('c', 20),
    'the next thing i knew i was above my body looking down at the bed', fill('d', 20),
    'we walked to the river and sat down by the big old willow tree', fill('e', 20),
  ].join(' ');
  const textB = [fill('p', 20), 'my grandmother stood at the gate and waved for me to come over', fill('q', 20), 'the car hit the tree and then everything went very quiet around me', fill('r', 20)].join(' ');
  const A = told('A', textA), B = told('B', textB);
  const at = (side: V3Side, phrase: string) => side.nt.normalized.indexOf(phrase);

  it('places by exact match first, then by the tolerant rule for a dropped filler, a changed first word and one swapped word', () => {
    expect(placeStart('we walked to the river and sat down', A, B)).toEqual({ at: at(A, 'we walked to the river'), how: 'exact' });
    // filler left out ("uh")
    expect(placeStart('i was sad very sad for a few days after the crash', A, B)).toEqual({ at: at(A, 'i was uh sad'), how: 'tolerant' });
    // the first word changed ("and" for "well")
    expect(placeStart('and for me the lights went out all at once that night', A, B)).toMatchObject({ how: 'tolerant' });
    expect(placeStart('and for me the lights went out all at once that night', A, B).at).toBeGreaterThanOrEqual(at(A, 'well for me'));
    expect(placeStart('and for me the lights went out all at once that night', A, B).at).toBeLessThanOrEqual(at(A, 'for me the lights'));
    // one word swapped ("know" for "knew")
    expect(placeStart('the next thing i know i was above my body looking down', A, B)).toEqual({ at: at(A, 'the next thing i knew'), how: 'tolerant' });
  });
  it('leaves unplaced a rewrite, a quote under 8 words, a quote from the other telling and a quote with two equally close places', () => {
    // three words changed in ten
    expect(placeStart('the following moment i floated far above my own body looking', A, B)).toMatchObject({ at: null, how: 'unknown' });
    // 7 words, one changed: too short for the tolerant rule
    expect(placeStart('the next thing i know i was', A, B)).toMatchObject({ at: null, how: 'unknown' });
    // exact in the other telling: never placed in this one, even when it is one word away here
    const Ax = told('A', `${fill('a', 20)} the car hit the tree and then everything went so quiet around me ${fill('b', 20)}`);
    expect(placeStart('the car hit the tree and then everything went very quiet around me', Ax, B)).toMatchObject({ at: null, how: 'unknown' });
    // two places one word away each: not one place
    const Ad = told('A', `${fill('a', 20)} we drove down to the lake every summer with the kids ${fill('b', 20)} we drove down to the lake every winter with the kids ${fill('c', 20)}`);
    expect(placeStart('we drove down to the lake every spring with the kids', Ad, B)).toMatchObject({ at: null, how: 'unknown' });
    // filler words do not count toward the 5 words left after dropping them
    expect(placeStart('so uh like um just then now the crash', A, B)).toMatchObject({ at: null, how: 'unknown' });
  });
  it('an answer is bad only when more than 20% of the starts it gives stay unplaced; the last answer after the retries is used', () => {
    const doc = (bad: number) => JSON.stringify({ same_event: 'yes', event_quote_a: 'we walked to the river and sat down', event_quote_b: 'my grandmother stood at the gate', parts: [
      { label: 'sad days', start_quote_a: 'i was uh sad very sad for a few', start_quote_b: null },
      { label: 'lights out', start_quote_a: bad >= 1 ? 'nothing like this was ever said by anyone here' : 'well for me the lights went out', start_quote_b: 'my grandmother stood at the gate and waved' },
      { label: 'above the body', start_quote_a: bad >= 2 ? 'nor was this sentence ever said in the telling' : 'the next thing i knew i was above', start_quote_b: null },
      { label: 'the crash', start_quote_a: 'we walked to the river and sat down', start_quote_b: 'the car hit the tree and then everything' },
    ] });
    // 1 of 6 starts (17%): fine; 2 of 6 (33%): bad, unless it is the last answer after the retries
    expect(parseMap(doc(1), map.schema, A, B)).toMatchObject({ kind: 'ok', startsUnverified: { a: 1, b: 0 }, startsGiven: { a: 4, b: 2 } });
    expect(parseMap(doc(2), map.schema, A, B)).toMatchObject({ kind: 'bad', error: MAP_START_UNVERIFIED });
    expect(parseMap(doc(2), map.schema, A, B, { acceptUnverifiedStarts: true })).toMatchObject({ kind: 'ok', startsUnverified: { a: 2, b: 0 } });
    // map-v1 rules on the same answer: one unverified start is enough to make it bad
    expect(parseMap(doc(1), map1.schema, A, B, { rules: 'v1' })).toMatchObject({ kind: 'bad', error: MAP_START_UNVERIFIED });
    // and a start that only the tolerant rule places is unverified under map-v1
    const tol = JSON.stringify({ same_event: 'yes', event_quote_a: 'we walked to the river and sat down', event_quote_b: 'my grandmother stood at the gate', parts: [
      { label: 'x', start_quote_a: 'the next thing i know i was above my body looking down', start_quote_b: 'my grandmother stood at the gate and waved' },
      { label: 'y', start_quote_a: 'we walked to the river and sat down', start_quote_b: null }] });
    expect(parseMap(tol, map.schema, A, B)).toMatchObject({ kind: 'ok', startsTolerant: { a: 1, b: 0 }, startsUnverified: { a: 0, b: 0 } });
    expect(parseMap(tol, map1.schema, A, B, { rules: 'v1' })).toMatchObject({ kind: 'bad', error: MAP_START_UNVERIFIED });
    expect(mapRulesOf('v1')).toBe('v1');
    expect(mapRulesOf('v2')).toBe('v2');
  });
  it('a start not placed is UNKNOWN: its details fall in the part before, the other telling\'s unpaired details there are invalid coverage_unknown rows', () => {
    const A2 = told('A', textA, [['i was uh sad very sad', 1], ['the lights went out all at once', 2], ['i was above my body looking down', 3], ['sat down by the big old willow', 4]]);
    const B2 = told('B', textB, [['stood at the gate and waved', 11], ['everything went very quiet around me', 12]]);
    const cp = newChainPair(pairData(A2, B2));
    const doc = JSON.stringify({ same_event: 'yes', event_quote_a: 'we walked to the river and sat down', event_quote_b: 'my grandmother stood at the gate', parts: [
      { label: 'sad days', start_quote_a: 'i was uh sad very sad for a few', start_quote_b: null },
      { label: 'lights out', start_quote_a: 'well for me the lights went out', start_quote_b: 'my grandmother stood at the gate and waved' },
      { label: 'above the body', start_quote_a: 'nothing like this was ever said by anyone here', start_quote_b: null },
      { label: 'the crash', start_quote_a: 'we walked to the river and sat down', start_quote_b: 'the car hit the tree and then everything' },
    ] });
    applyMap(cp, ok(doc, 1, 'map'), map.schema, 'v2');
    expect(cp.verdict).toBe('yes');
    expect(cp.startUnverified).toBe(true);
    const unitOf = (id: number) => cp.units.find((u) => [...u.a, ...u.b].some((d) => d.id === id))!.label;
    // A3 ("above my body") has no part of its own in A: it falls in the part before
    expect(unitOf(3)).toBe('lights out');
    expect(cp.units.find((u) => u.label === 'lights out')).toMatchObject({ unknownA: false, unknownB: false, coversA: true, coversB: true });
    expect(flagsOf([cp])).toMatchObject({ start_unverified: ['P0001:va:vb'], start_tolerant: [] });
    // B's unpaired details: "lights out" is covered by A (OMITTED / NEW as usual); nothing in B lands in "above the body", so make one that does
    const doc2 = JSON.stringify({ same_event: 'yes', event_quote_a: 'we walked to the river and sat down', event_quote_b: 'my grandmother stood at the gate', parts: [
      { label: 'gate', start_quote_a: 'nothing like this was ever said by anyone here', start_quote_b: 'my grandmother stood at the gate and waved' },
      { label: 'the crash', start_quote_a: 'we walked to the river and sat down', start_quote_b: 'the car hit the tree and then everything' },
    ] });
    const cp2 = newChainPair(pairData(A2, B2));
    applyMap(cp2, { ok: false, error: 'retry_allowance_exhausted', cause: MAP_START_UNVERIFIED, text: doc2, prov: prov(1, 'map') }, map.schema, 'v2');
    expect(cp2.verdict).toBe('yes');
    // A's first part with a start given is unknown: it begins at the telling's start, so A1 to A3 land in it, not in the crash
    expect(cp2.units.find((u) => u.label === 'gate')).toMatchObject({ unknownA: true, coversA: false, coversB: true });
    expect(cp2.units.find((u) => u.label === 'gate')!.a.map((d) => d.id)).toEqual([1, 2, 3]);
    const units = cp2.units.filter((u) => u.a.length > 0 && u.b.length > 0);
    applyParts(cp2, new Map(units.map((u) => [`p0-u${u.u}`, ok(JSON.stringify({ pairs: [], others: [], unmatched: [...u.a, ...u.b].map((d) => d.label) }), 2)])), align.schema);
    const rows = composeRows(cp2);
    // B1 (gate) unpaired, A's coverage of "gate" unknown: invalid coverage_unknown, never NOT_COVERED or a change code
    const b1 = rows.find((r) => r.detail_id_b === 11)!;
    expect(b1).toMatchObject({ valid: false, error: COVERAGE_UNKNOWN, change_code: null, covered: null, story_part: 'gate' });
    // A's unpaired details in "gate": B covers it, so they are coded as usual (valid, covered)
    expect(rows.filter((r) => [1, 2, 3].includes(Number(r.detail_id_a))).every((r) => r.valid && r.covered === true)).toBe(true);
    // every composed row, coverage_unknown included, passes the migration's CHECK constraints
    const tables = { rt_prompts: [{ sha256: 'h' }], rt_snapshot: [{ run_id: 's', video_id: 'va' }, { run_id: 's', video_id: 'vb' }], rt_details: [1, 2, 3, 4].map((id) => ({ id, video_id: 'va' })).concat([11, 12].map((id) => ({ id, video_id: 'vb' }))) };
    for (const r of rows) {
      const { prov: p, ...rest } = r;
      const row = { ...rest, run_id: 'x', snapshot_run_id: 's', check_role: 'primary', pair_id: 'P0001:va:vb', person_code: 'P0001', pair_kind: 'consecutive', video_id_a: 'va', video_id_b: 'vb', attempt: 1, model: p.model, prompt_hash: 'h' };
      expect(checkRow('rt_alignments', row, tables)).toBeNull();
    }
  });
});

describe('propose rule v2 (build note 26): two-request winners and swapped ids, on top of v1', () => {
  const ans = (pairs: Array<Record<string, unknown>>, unmatched: string[]) => JSON.stringify({ pairs, others: [], unmatched });
  /** unit "one" (A1-A3, B1-B3) with nothing paired by step 2; unit "two" holds A4 only */
  const ready = () => {
    const A = side('A', 200, [[10, 1], [20, 2], [30, 3], [150, 4]]), B = side('B', 200, [[10, 11], [20, 12], [30, 13]]);
    const cp = newChainPair(pairData(A, B));
    applyMap(cp, ok(mapDoc([{ label: 'one', a: 0, b: 0 }, { label: 'two', a: 120, b: null }]), 1, 'map'), map.schema);
    applyParts(cp, new Map([['p0-u0', ok(ans([], ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']), 2)]]), align.schema);
    applyContra(cp, 'parts', new Map(), contra.schema);
    return cp;
  };
  /** the propose answers by request: 'a0' (A1-A3 against B1-B3), 'a1' (A4 against B1-B3), 'b0' (B1-B3 against A1-A4) */
  const propose = (cp: ReturnType<typeof ready>, by: Record<string, Array<{ id: string; candidate_id: string }>>, rule: 'v1' | 'v2') => {
    const reqs = proposeRequests(cp, match.schema);
    expect(reqs.map((r) => r.key)).toEqual(['p0-a0-0', 'p0-a1-0', 'p0-b0-0']);
    applyPropose(cp, new Map(reqs.map((r) => [r.key, ok(JSON.stringify({ proposals: by[r.key.slice(3, 5)] ?? [] }), 3)])), match.schema, rule);
  };
  const labels = (xs: Array<{ a: { label: string }; b: { label: string } }>) => xs.map((p) => `${p.a.label}-${p.b.label}`);
  // A1-B1 by both requests and alone (v1 keeps it); A2-B2 by both requests, but A4-B2 by one: v1 drops both, v2 keeps A2-B2;
  // a0 swaps the ids of A3-B3 (v1: unknown id; v2: read back, and alone)
  const by = {
    a0: [{ id: 'A1', candidate_id: 'B1' }, { id: 'A2', candidate_id: 'B2' }, { id: 'B3', candidate_id: 'A3' }],
    a1: [{ id: 'A4', candidate_id: 'B2' }],
    b0: [{ id: 'B1', candidate_id: 'A1' }, { id: 'B2', candidate_id: 'A2' }],
  };
  it('v1 is unchanged: any conflict drops every proposal of the detail, swapped ids are unknown, and there is no second list', () => {
    const cp = ready();
    propose(cp, by, 'v1');
    expect(labels(cp.proposals)).toEqual(['A1-B1']);
    expect(cp.proposals2).toEqual([]);
    expect(cp.counts).toMatchObject({ 'propose.dropped.conflict': 2, 'propose.dropped.proposal_unknown_id': 1, 'propose.duplicate': 2, 'propose.kept': 1 });
    expect(Object.keys(cp.counts).some((k) => k.startsWith('propose.v2.'))).toBe(false);
  });
  it('v2 keeps v1\'s proposals and adds the two-request winner and the swapped pair read back; a one-request rival stays dropped', () => {
    const cp = ready();
    propose(cp, by, 'v2');
    expect(labels(cp.proposals)).toEqual(['A1-B1']);
    expect(labels(cp.proposals2)).toEqual(['A2-B2', 'A3-B3']);
    expect(cp.counts).toMatchObject({
      'propose.kept': 1, 'propose.v2.added': 2, 'propose.v2.added.both_requests': 1, 'propose.v2.added.swapped_read_back': 1,
      'propose.v2.dropped.one_request_in_conflict': 1, 'propose.v2.swapped_read_back': 1,
    });
    // the code run decides v1's proposals, the code2 run only v2's additions: each chunks its own list, so the keys never shift
    expect(codeRequests(cp, align.schema).map((r) => r.key)).toEqual(['p0-q0']);
    expect(codeRequests(cp, align.schema)[0].user).toMatch(/- A1 and B1\n/);
    const c2 = codeRequests(cp, align.schema, 2);
    expect(c2.map((r) => r.key)).toEqual(['p0-q0']);
    expect(c2[0].user).toMatch(/- A2 and B2\n- A3 and B3\n/);
    expect(c2[0].user).not.toMatch(/A1 and B1/);
  });
  it('v2 drops a detail with two two-request partners, a split detail, a pair step 4 called not_same, and a read-back pair touching a v1 proposal', () => {
    // A1 proposed with B1 and with B2, each by both requests
    const two = ready();
    propose(two, { a0: [{ id: 'A1', candidate_id: 'B1' }, { id: 'A1', candidate_id: 'B2' }], b0: [{ id: 'B1', candidate_id: 'A1' }, { id: 'B2', candidate_id: 'A1' }] }, 'v2');
    expect(two.proposals).toEqual([]);
    expect(two.proposals2).toEqual([]);
    expect(two.counts['propose.v2.dropped.both_requests_but_another']).toBe(2);
    // split: A2 with B2 by one request, with B3 by the other
    const split = ready();
    propose(split, { a0: [{ id: 'A2', candidate_id: 'B2' }], b0: [{ id: 'B3', candidate_id: 'A2' }] }, 'v2');
    expect(split.proposals2).toEqual([]);
    expect(split.counts['propose.v2.dropped.one_request_in_conflict']).toBe(2);
    // a pair step 4 called not_same is never proposed again, whoever proposed it
    const no = ready();
    no.rejected.add('A1|B1');
    propose(no, { a0: [{ id: 'A1', candidate_id: 'B1' }, { id: 'A1', candidate_id: 'B2' }], b0: [{ id: 'B1', candidate_id: 'A1' }] }, 'v2');
    // A1-B1 (both requests) is rejected; A1-B2 is then A1's only partner: v1 keeps it, and v2 adds nothing
    expect(labels(no.proposals)).toEqual(['A1-B2']);
    expect(no.proposals2).toEqual([]);
    expect(no.counts['propose.dropped.rejected_by_contra']).toBe(1);
    // touching: v1 keeps A1-B1; b0 also gives A1-B2 with swapped ids
    const touch = ready();
    propose(touch, { a0: [{ id: 'A1', candidate_id: 'B1' }], b0: [{ id: 'B1', candidate_id: 'A1' }, { id: 'A1', candidate_id: 'B2' }] }, 'v2');
    expect(labels(touch.proposals)).toEqual(['A1-B1']);
    expect(touch.proposals2).toEqual([]);
    expect(touch.counts['propose.v2.dropped.touches_v1_proposal']).toBe(1);
  });
  it('code2 pairs only its own proposals (round 2), contra3 checks only their CONTRADICTORY, and the composed rows and review take both rounds', () => {
    const cp = ready();
    propose(cp, by, 'v2');
    applyCode(cp, new Map([['p0-q0', ok(ans([{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], []), 5)]]), align.schema);
    expect(contraRequests(cp, 'code', contra.schema).map((r) => r.key)).toEqual(['p0-c0']);
    applyContra(cp, 'code', new Map([['p0-c0', ok(JSON.stringify({ answer: 'keep', similar_subtype: null, reason: 'x' }), 6)]]), contra.schema);
    expect(contraRequests(cp, 'code', contra.schema, 2)).toEqual([]);
    applyCode(cp, new Map([['p0-q0', ok(ans([{ a_id: 'A2', b_id: 'B2', change_code: 'CONTRADICTORY', similar_subtype: null }], ['A3', 'B3']), 7)]]), align.schema, 2);
    // contra3 sees code2's CONTRADICTORY only (A1-B1 of round 1 was checked by contra-2)
    const c3 = contraRequests(cp, 'code', contra.schema, 2);
    expect(c3.map((r) => r.key)).toEqual(['p0-c0']);
    expect(c3[0].user).toContain('A2');
    applyContra(cp, 'code', new Map([['p0-c0', ok(JSON.stringify({ answer: 'similar', similar_subtype: 'MORE_SPECIFIC', reason: 'x' }), 8)]]), contra.schema, 2);
    expect(cp.counts).toMatchObject({ 'code.pair.CONTRADICTORY': 1, 'code2.pair.CONTRADICTORY': 1, 'code2.requests': 1, 'contra2.answer.keep.BACKSTORY': 1, 'contra3.answer.similar.BACKSTORY': 1 });
    const rows = composeRows(cp);
    expect(rows.find((r) => r.detail_id_a === 1)).toMatchObject({ change_code: 'CONTRADICTORY', valid: true });
    expect(rows.find((r) => r.detail_id_a === 2)).toMatchObject({ change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC', valid: true, prov: { rawId: 8 } });
    expect(rows.filter((r) => r.detail_id_a === 3 || r.detail_id_b === 13).every((r) => r.valid && r.change_code !== 'CONSISTENT')).toBe(true);
    expect(reviewItemsStored(cp).map((x) => `${x.detail_id_a}:${x.source}:${x.contra}:${x.result}`)).toEqual(['1:code:keep:CONTRADICTORY', '2:code:similar:SIMILAR']);
    // every composed row of both rounds passes the migration's CHECK constraints
    const tables = { rt_prompts: [{ sha256: 'h' }], rt_snapshot: [{ run_id: 's', video_id: 'va' }, { run_id: 's', video_id: 'vb' }], rt_details: [1, 2, 3, 4].map((id) => ({ id, video_id: 'va' })).concat([11, 12, 13].map((id) => ({ id, video_id: 'vb' }))) };
    for (const r of rows) {
      const { prov: p, ...rest } = r;
      const row = { ...rest, run_id: 'x', snapshot_run_id: 's', check_role: 'primary', pair_id: 'P0001:va:vb', person_code: 'P0001', pair_kind: 'consecutive', video_id_a: 'va', video_id_b: 'vb', attempt: 1, model: p.model, prompt_hash: 'h' };
      expect(checkRow('rt_alignments', row, tables)).toBeNull();
    }
    // a failed code2 request flags the pair, and its proposals stay unpaired
    const f = ready();
    propose(f, by, 'v2');
    applyCode(f, new Map([['p0-q0', ok(ans([], ['A1', 'B1']), 5)]]), align.schema);
    applyCode(f, new Map([['p0-q0', { ok: false, error: 'retry_allowance_exhausted', prov: prov(9) } as Outcome]]), align.schema, 2);
    expect(f.step3Failed).toBe(true);
    expect(f.counts['code2.failed.retry_allowance_exhausted']).toBe(1);
    expect(flagsOf([f]).step3_failed).toEqual(['P0001:va:vb']);
  });
});
