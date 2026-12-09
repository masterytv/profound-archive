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
  applyContra, applyMap, applyParts, applyPropose, applyCode, buildSide, buildUnits, composeRows, contraRequests, newChainPair, parseAlignV3, parseContra, parseMap, parsePropose,
  partsRequests, proposeRequests, reviewItemsStored, type MapPart, type Outcome, type Prov, type V3PairData, type V3Side,
} from '../s4/v3-logic';

const map = loadStagePrompt('map', 'v1'), align = loadStagePrompt('align', 'v3'), match = loadStagePrompt('match', 'v1'), contra = loadStagePrompt('contra', 'v1');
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
      align: { pairs: [{ a_id: 'A1', b_id: 'B1', change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' }], others: [{ id: 'A2', kind: 'aside', earlier_id: null }] },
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
  it('max_tokens per step are the §13 values, and no align-v3 code file names a model id', () => {
    expect(Object.fromEntries(Object.entries(S4V3.steps).map(([k, v]) => [k, v.maxTokens]))).toEqual({ map: 16000, parts: 8000, contra1: 8000, propose: 16000, code: 8000, contra2: 8000 });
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
  const doc = (pairs: unknown[], others: unknown[] = []) => JSON.stringify({ pairs, others });
  const p = (a: string, b: string, code = 'CONSISTENT', sub: string | null = null) => ({ a_id: a, b_id: b, change_code: code, similar_subtype: sub });
  it('step 2: drops unknown ids, a wrong subtype and a detail used twice, and counts each', () => {
    const r = parseAlignV3(doc([p('A1', 'B1'), p('A9', 'B2'), p('A2', 'B2', 'SIMILAR', null), p('A1', 'B3'), p('A3', 'B3', 'CONTRADICTORY')]), align.schema, [a1, a2, a3], [b1, b2, b3], { allowOthers: true });
    if (r.kind !== 'ok') throw new Error(r.error);
    expect(r.pairs.map((x) => `${x.a.label}-${x.b.label}`)).toEqual(['A1-B1', 'A3-B3']);
    expect(r.dropped).toEqual({ pair_unknown_id: 1, pair_subtype_mismatch: 1, pair_reuses_detail: 1 });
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
  });
  it('propose: unknown ids and a detail proposed twice in one answer are dropped; contra: the subtype goes with similar only', () => {
    const r = parsePropose(JSON.stringify({ proposals: [{ id: 'A1', candidate_id: 'B1' }, { id: 'A1', candidate_id: 'B2' }, { id: 'A7', candidate_id: 'B2' }] }), match.schema, [a1], [b1, b2]);
    expect(r.kind === 'ok' && [r.proposals.length, r.dropped]).toEqual([1, { proposal_reuses_detail: 1, proposal_unknown_id: 1 }]);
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
  const parts = (cp: ReturnType<typeof mk>, text: string | null) => new Map(partsRequests(cp, align.schema).map((r) => [r.key, text === null ? { ok: false, error: 'json_parse_error', prov: prov(2, 'al') } as Outcome : ok(text, 2, 'al')]));
  it('codes unpaired details from step 1 coverage; a step-2 pair stays; every detail gets exactly one row', () => {
    const cp = mk();
    expect(partsRequests(cp, align.schema).map((r) => r.key)).toEqual(['p0-u0']);        // part "two" has details on one side only: no request
    applyParts(cp, parts(cp, JSON.stringify({ pairs: [{ a_id: 'A1', b_id: 'B1', change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' }], others: [{ id: 'A3', kind: 'repeat', earlier_id: 'A2' }] })), align.schema);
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
    applyParts(cp, parts(cp, JSON.stringify({ pairs: [{ a_id: 'A1', b_id: 'B1', change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' }], others: [] })), align.schema);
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
    applyParts(cp2, parts(cp2, JSON.stringify({ pairs: [], others: [{ id: 'A2', kind: 'correction', earlier_id: 'B1' }] })), align.schema);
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
    applyParts(cp, parts(cp, JSON.stringify({ pairs: [{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], others: [] })), align.schema);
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
    applyParts(cp2, parts(cp2, JSON.stringify({ pairs: [{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], others: [] })), align.schema);
    applyContra(cp2, 'parts', new Map([['p0-c0', { ok: false, error: 'retry_allowance_exhausted', prov: prov(7) } as Outcome]]), contra.schema);
    expect([...cp2.pairs.values()].map((x) => [x.code, x.contra])).toEqual([['CONTRADICTORY', 'failed']]);
    // a recode by step 4 is a second opinion: the row stays CONTRADICTORY until the owner rules
    const cp3 = mk();
    applyParts(cp3, parts(cp3, JSON.stringify({ pairs: [{ a_id: 'A1', b_id: 'B1', change_code: 'CONTRADICTORY', similar_subtype: null }], others: [] })), align.schema);
    applyContra(cp3, 'parts', new Map([['p0-c0', ok(JSON.stringify({ answer: 'consistent', similar_subtype: null, reason: 'x' }), 8)]]), contra.schema);
    expect(composeRows(cp3).find((r) => r.detail_id_a === 1)).toMatchObject({ change_code: 'CONTRADICTORY', valid: true });
  });
  it('a failed propose or code request flags the pair, which keeps its step-2 rows', () => {
    const cp = mk();
    applyParts(cp, parts(cp, JSON.stringify({ pairs: [{ a_id: 'A1', b_id: 'B1', change_code: 'CONSISTENT', similar_subtype: null }], others: [] })), align.schema);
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

void ({} as JsonSchema);
