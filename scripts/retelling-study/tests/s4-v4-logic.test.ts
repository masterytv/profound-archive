/**
 * S4 align-v4, the pure parts (research/retelling-study/S4-LOOKUP-DESIGN.md): the enrich-v1 and lookup-v1 prompts and schemas (and that their
 * made-up examples share nothing with the pilot lines), the enrich answer and its heads, where a look-up quote lands, the look-up answer
 * head by head, the raw head comparison of the recall check, S7's distinct counting and the repeats-as-OTHER reading, the owner ruling of a
 * head applied to its repeats, the exact McNemar test of arm E, and the worst-case formula the spend gate prices a v4 step with.
 * The whole chain (reconcile, the code prompt, compose, the readers) is covered end to end in s4-v4-pipeline.test.ts.
 */
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { MAX_TOKENS_CAP, RETRY_SHARE_MAX, RT_MAX_ATTEMPTS, S4V4 } from '../lib/config';
import { estimateItems } from '../lib/estimate';
import { priceFor, requestCostUsd } from '../lib/model';
import { normalize, prepareTranscript } from '../lib/quotes';
import { loadStagePrompt, validateSchema } from '../lib/rt-prompts';
import { buildSide, type Outcome, type V3Side } from '../s4/v3-logic';
import { headPair, withContradictionsV4 } from '../s4/v3-review';
import type { StoredReviewItem } from '../s4/v3-logic';
import {
  applyEnrich, checkLookup, compareLookup, enrichChunks, enrichKey, headsOf, isHead, LOOKUP_FAILED, LOOKUP_FAILED_SHARE, LOOKUP_QUOTE_UNVERIFIED, parseEnrich, parseLookup, placePassage, type HeadAnswerRow,
} from '../s4/v4-logic';
import { mcnemarExact } from '../s6/score-pilot';
import { repeatsAsOther, tallyPair, type AlignedRow } from '../s7/model';

const enrich = loadStagePrompt('enrich', 'v1'), lookup = loadStagePrompt('lookup', 'v1');
const ok = (text: string): Outcome => ({ ok: true, text, prov: { rawId: 1, promptHash: 'h', model: 'm', modelVersion: null } });
const e = (id: string, kind = 'fact', same_as: string | null = null, corrects: string | null = null, line = `line ${id}`) => ({ id, line, kind, corrects, same_as });
const enrichDoc = (details: unknown[]) => JSON.stringify({ details });

describe('align-v4 prompts and schemas', () => {
  it('load with static system text; the schemas take a good answer and refuse an extra or missing key; no enum beside a type list', () => {
    const good: Record<string, unknown> = {
      enrich: { details: [e('D1'), e('D2', 'fact', 'D1'), e('D3', 'correction', null, 'D2'), e('D4', 'aside')] },
      lookup: { answers: [{ id: 'D1', answer: 'changed', subtype: 'OTHER_SHIFT', quote: 'x', b_line: 'y' }, { id: 'D2', answer: 'not_reached', subtype: null, quote: null, b_line: null }] },
    };
    for (const p of [enrich, lookup]) {
      expect(p.system).toBe(p.template);
      expect(validateSchema(p.schema, good[p.name])).toEqual([]);
      expect(validateSchema(p.schema, { ...(good[p.name] as object), surprise: 1 }).length).toBeGreaterThan(0);
      expect(validateSchema(p.schema, {}).length).toBeGreaterThan(0);
      const offenders: string[] = [];
      const walk = (o: any, at: string) => { if (!o || typeof o !== 'object') return; if (Array.isArray(o.enum) && Array.isArray(o.type)) offenders.push(at); for (const [k, v] of Object.entries(o)) walk(v, `${at}.${k}`); };
      walk(p.schema, p.name);
      expect(offenders).toEqual([]);
    }
    expect(validateSchema(lookup.schema, { answers: [{ id: 'D1', answer: 'maybe', subtype: null, quote: null, b_line: null }] }).length).toBeGreaterThan(0);
    expect(enrich.sha256).not.toBe(lookup.sha256);
  });
  it('never name a story part label or the order of the tellings (the study\'s own name, NDE, is in the shared introduction)', () => {
    for (const p of [enrich, lookup]) expect(p.template).not.toMatch(/BACKSTORY|story part|earlier telling|later telling|upload/i);
  });
});

// ---- the examples are made up (same corpus and rules as extract-v2.test.ts) ---------------------------------------------------------

const OUT = path.join(__dirname, '..', 'out');
const PILOT_FILES = ['pilot-marking-v1-f0ee8eac971ea9c9', 'pilot-marking', 'pilot-marking-v3'].map((d) => path.join(OUT, d, 'items.json')).filter(existsSync);
if (PILOT_FILES.length === 0) console.warn('align-v4 prompt contamination check SKIPPED: no out/pilot-marking*/items.json (private, gitignored) on this machine');
function pilotS3Strings(files: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n === null || typeof n !== 'object') return;
    const o = n as Record<string, unknown>;
    if (o.kind === 's3_detail') {
      if (typeof o.detail_text === 'string') out.push(o.detail_text);
      const q = (o.ctx as { quote?: unknown } | undefined)?.quote;
      if (typeof q === 'string') out.push(q);
      return;
    }
    Object.values(o).forEach(walk);
  };
  for (const f of files) walk(JSON.parse(readFileSync(f, 'utf8')));
  return out;
}
const words = (s: string): string[] => normalize(s).split(' ').filter(Boolean);
const longestShared = (a: string, b: string, plain?: ReadonlySet<string>): number => {
  const x = words(a), y = words(b);
  let best = 0;
  for (let i = 0; i < x.length; i++) for (let j = 0; j < y.length; j++) {
    let k = 0, content = false;
    while (i + k < x.length && j + k < y.length && x[i + k] === y[j + k]) {
      if (!plain || !plain.has(x[i + k])) content = true;
      k++;
      if (content) best = Math.max(best, k);
    }
  }
  return best;
};
/** extract-v2.test.ts's list, plus everyday words of the v4 rules ("kind of" is the hedge the rule keeps; "mentioned", "there", "best", "usually"). */
const SHARED_OK = new Set(['could', 'very', 'now', 'him', 'them', 'they', 'told', 'because', 'then', 'like', 'big', 'soon', 'really', 'starting', 'last', 'felt', 'the', 'a', 'an', 'and', 'to', 'of', 'in', 'was', 'were', 'that', 'she', 'he', 'it', 'her', 'his', 'for', 'at', 'on', 'did', 'not', 'up', 'one', 'by', 'had', 'with', 'i', 'we', 'my', 'our', 'us', 'as', 'is', 'are', 'be', 'about', 'off', 'out', 'from', 'but', 'so', 'who', 'what',
  'kind', 'mentioned', 'there', 'best', 'usually']);

describe.each([['enrich-v1', enrich], ['lookup-v1', lookup]] as const)('align-v4: the examples of %s are made up, not the pilot lines', (_name, p) => {
  const quoted = [...p.template.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  it('has examples', () => expect(quoted.length).toBeGreaterThanOrEqual(6));
  it.skipIf(PILOT_FILES.length === 0)('no example shares 3 consecutive words, or a topic word, with any pilot S3 detail line or quote (needs out/pilot-marking*/items.json)', () => {
    const corpus = pilotS3Strings(PILOT_FILES);
    expect(corpus.length).toBeGreaterThanOrEqual(100);
    const corpusWords = new Set(corpus.flatMap(words));
    for (const ex of quoted) {
      for (const c of corpus) expect(longestShared(ex, c, SHARED_OK), `example "${ex}" shares a run of 3+ words with a pilot line`).toBeLessThan(3);
      expect(words(ex).filter((w) => corpusWords.has(w) && !SHARED_OK.has(w)), `example "${ex}" shares topic words with the pilot lines`).toEqual([]);
    }
  });
});

// ---- enrich ---------------------------------------------------------------------------------------------------------------------------

describe('align-v4 enrich', () => {
  it('chunks of 80, keys per telling', () => {
    expect(enrichChunks(0)).toEqual([]);
    expect(enrichChunks(170).map((c) => [c[0], c.length])).toEqual([[1, 80], [81, 80], [161, 10]]);
    expect(enrichKey('vid', 2)).toBe('vid-e2');
  });
  it('an answer names every chunk id once and links only to an earlier detail; a correction names what it corrects', () => {
    const p = (details: unknown[], chunk = [1, 2, 3]) => parseEnrich(enrichDoc(details), enrich.schema, chunk);
    const good = p([e('D1'), e('D2', 'fact', 'D1'), e('D3', 'correction', null, 'D2')]);
    expect(good.kind).toBe('ok');
    expect(p([e('D1'), e('D2')]).kind === 'bad' && (p([e('D1'), e('D2')]) as { error: string }).error).toBe('enrich_missing_id');
    const err = (details: unknown[], chunk?: number[]) => { const r = p(details, chunk); return r.kind === 'bad' ? r.error : null; };
    expect(err([e('D1'), e('D2'), e('D3'), e('D4')])).toBe('enrich_unknown_id');
    expect(err([e('D1'), e('D1'), e('D2'), e('D3')])).toBe('enrich_duplicate_id');
    expect(err([e('D1'), e('D2', 'fact', 'D2'), e('D3')])).toBe('enrich_link_not_earlier');
    expect(err([e('D1'), e('D2', 'fact', 'D3'), e('D3')])).toBe('enrich_link_not_earlier');
    expect(err([e('D1'), e('D2', 'correction'), e('D3')])).toBe('enrich_correction_without_target');
    expect(err([e('D1'), e('D2', 'fact', null, 'D1'), e('D3')])).toBe('enrich_corrects_on_non_correction');
    expect(err([e('D1')], [1]) ?? 'ok').toBe('ok');
    expect(parseEnrich('not json', enrich.schema, [1]).kind).toBe('bad');
    // same_as on an aside is dropped and counted, not a failure
    const aside = p([e('D1'), e('D2', 'aside', 'D1'), e('D3')]);
    expect(aside.kind === 'ok' && aside.entries.get(2)!.sameAs).toBeNull();
    expect(aside.kind === 'ok' && aside.dropped.same_as_on_non_fact).toBe(1);
  });
  it('heads: a repeat chain resolves to its first fact; a link to a correction or a failed detail leaves the detail its own head', () => {
    const outs = new Map([[enrichKey('v', 0), ok(enrichDoc([e('D1'), e('D2', 'fact', 'D1'), e('D3', 'fact', 'D2'), e('D4', 'correction', null, 'D1'), e('D5', 'fact', 'D4'), e('D6', 'aside')]))]]);
    const te = applyEnrich('v', 6, outs, enrich.schema);
    expect([...te.head]).toEqual([[1, 1], [2, 1], [3, 1], [5, 5]]);
    expect(headsOf(te)).toEqual([1, 5]);
    expect(isHead(te, 3)).toBe(false);
    expect(te.counts).toMatchObject({ 'enrich.heads': 2, 'enrich.repeats': 2, 'enrich.link_to_failed_or_non_fact': 1, 'enrich.kind.correction': 1, 'enrich.kind.aside': 1 });
    // a long line is counted, not refused
    const long = applyEnrich('v', 1, new Map([[enrichKey('v', 0), ok(enrichDoc([e('D1', 'fact', null, null, Array.from({ length: 30 }, () => 'w').join(' '))]))]]), enrich.schema);
    expect(long.info.get(1)!.long).toBe(true);
    expect(long.counts['enrich.line_over_max_words']).toBe(1);
  });
  it('a failed chunk makes its details failed (no head); a telling the run did not enrich is failed throughout', () => {
    const failed = applyEnrich('v', 2, new Map([[enrichKey('v', 0), { ok: false, error: 'json_parse_error', text: 'x', prov: null } as unknown as Outcome]]), enrich.schema);
    expect([...failed.failed.keys()]).toEqual([1, 2]);
    expect(headsOf(failed)).toEqual([]);
    const none = applyEnrich('v', 2, null, enrich.schema);
    expect(none.counts['enrich.failed.not_enriched']).toBe(1);
    expect(() => applyEnrich('v', 2, new Map(), enrich.schema)).toThrow(/no answer for v-e0/);
  });
});

// ---- look-up --------------------------------------------------------------------------------------------------------------------------

const tok = (i: number) => `w${i}`;
/** A telling of n distinct words (w0 ... w<n-1>), with `repeat` appended once more at the end; experiencer spans: the whole text or `spans`. */
function telling(n: number, o: { repeat?: string; spans?: Array<[number, number]> } = {}): V3Side {
  const text = [...Array.from({ length: n }, (_, i) => tok(i)), ...(o.repeat ? [o.repeat] : [])].join(' ');
  const nt = prepareTranscript(text);
  const spans = (o.spans ?? [[0, nt.normalized.length]]).map(([start, endExcl]) => ({ start, endExcl }));
  return buildSide('B', 'vb', nt, spans, text, []);
}
const words5 = (w: number, k = 5) => Array.from({ length: k }, (_, i) => tok(w + i)).join(' ');
const a = (id: string, answer: string, quote: string | null, subtype: string | null = null, b_line: string | null = 'b line') => ({ id, answer, subtype, quote, b_line });

describe('align-v4 look-up', () => {
  it('a quote lands exactly (flagged when it occurs twice), within tolerance (stored as the transcript\'s words), or nowhere', () => {
    const t = telling(40);
    expect(placePassage(words5(3), t)).toMatchObject({ how: 'exact', multi: false, quote: words5(3) });
    const twice = telling(40, { repeat: words5(3) });
    expect(placePassage(words5(3), twice)).toMatchObject({ how: 'exact', multi: true });
    // ten words with one changed: the tolerant rule (max 10% different), stored as what the transcript says there
    const changed = [...words5(10, 10).split(' ').slice(0, 9), 'zzz'].join(' ');
    expect(placePassage(changed, t)).toMatchObject({ how: 'tolerant', quote: normalize(words5(10, 10)) });
    expect(placePassage('nothing like this is in it at all', t)).toBeNull();
    // outside the experiencer's spans: not placed
    const narrow = telling(40, { spans: [[0, 20]] });
    expect(placePassage(words5(30), narrow)).toBeNull();
  });
  it('fails heads one by one; not_said needs a placed quote (never not_said without one); more than 20% failed makes the answer bad', () => {
    const t = telling(40);
    const doc = JSON.stringify({ answers: [
      a('D1', 'same', words5(0)), a('D2', 'changed', words5(5), 'MORE_SPECIFIC'), a('D3', 'not_said', words5(10), null, null), a('D4', 'not_reached', null, null, null),
      a('D5', 'same', 'not in the text anywhere here'), a('D6', 'not_said', null, null, null), a('D7', 'changed', words5(15)), a('D8', 'same', words5(20), null, null),
      a('D9', 'contradicts', words5(25)), a('D9', 'same', words5(25)), a('D99', 'same', words5(30)),
    ] });
    const r = parseLookup(doc, lookup.schema, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], t);
    if (r.kind !== 'ok') throw new Error('expected ok');
    const h = (n: number) => r.heads.get(n)!;
    expect(h(1)).toMatchObject({ ok: true, answer: 'same' });
    expect(h(2)).toMatchObject({ ok: true, answer: 'changed', subtype: 'MORE_SPECIFIC' });
    expect(h(3)).toMatchObject({ ok: true, answer: 'not_said', bLine: null });
    expect(h(4)).toMatchObject({ ok: true, answer: 'not_reached', passage: null });
    expect(h(5)).toMatchObject({ ok: false, tag: LOOKUP_QUOTE_UNVERIFIED, why: 'quote_not_placed' });
    expect(h(6)).toMatchObject({ ok: false, tag: LOOKUP_QUOTE_UNVERIFIED, why: 'quote_missing' });
    expect(h(7)).toMatchObject({ ok: false, tag: LOOKUP_FAILED, why: 'subtype_mismatch' });
    expect(h(8)).toMatchObject({ ok: false, tag: LOOKUP_FAILED, why: 'b_line_missing' });
    expect(h(9)).toMatchObject({ ok: false, tag: LOOKUP_FAILED, why: 'duplicate_id' });
    expect(h(10)).toMatchObject({ ok: false, tag: LOOKUP_FAILED, why: 'missing_id' });
    expect(r.failed).toBe(6);
    expect(r.dropped.unknown_id).toBe(1);
    expect(checkLookup(r, 10)).toEqual({ ok: false, error: LOOKUP_FAILED_SHARE });
    // 2 of 10 failed is 20%: not more than the share, so the answer is used
    const two = parseLookup(JSON.stringify({ answers: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => a(`D${n}`, 'same', words5(n))) }), lookup.schema, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], t);
    expect(two.kind === 'ok' && two.failed).toBe(2);
    expect(checkLookup(two, 10)).toEqual({ ok: true });
    expect(checkLookup(parseLookup('{', lookup.schema, [1], t), 1)).toEqual({ ok: false, error: 'json_parse_error' });
  });
});

// ---- recall: raw head answers --------------------------------------------------------------------------------------------------------

describe('align-v4 recall comparison', () => {
  it('compares the raw head answers of the recall pairs; lists every head where exactly one run said contradicts', () => {
    const row = (pair: string, head: number, answer: HeadAnswerRow['answer']): HeadAnswerRow => ({ pair_id: pair, head_id: head, telling: 'earlier', answer });
    const primary = [row('p1', 1, 'same'), row('p1', 2, 'contradicts'), row('p1', 3, 'not_said'), row('p1', 4, 'same'), row('p9', 1, 'same')];
    const recall = [row('p1', 1, 'same'), row('p1', 2, 'changed'), row('p1', 3, 'contradicts'), row('p1', 5, 'failed')];
    const c = compareLookup(primary, recall);
    expect(c).toMatchObject({ heads: 3, agree: 1, onlyPrimary: 1, onlyRecall: 1 });       // p9 is not a recall pair
    expect(c.matrix).toEqual({ same: { same: 1 }, contradicts: { changed: 1 }, not_said: { contradicts: 1 } });
    expect(c.contradictsDiscordant.map((x) => [x.head_id, x.primary, x.recall])).toEqual([[2, 'contradicts', 'changed'], [3, 'not_said', 'contradicts']]);
  });
});

// ---- S7 and the owner's rulings -------------------------------------------------------------------------------------------------------

const ar = (code: AlignedRow['code'], idA: number | null, idB: number | null, repeat: 'a' | 'b' | null = null, origin = 'VOLUNTEERED'): AlignedRow => ({
  code, hasA: idA !== null, hasB: idB !== null, part: 'NDE', originA: idA !== null ? origin : null, originB: idB !== null ? origin : null, ruling: null,
  v4: { idA, idB, repeat, supplementary: false },
});

describe('align-v4 in S7', () => {
  it('counts each distinct detail once per code (a repeat names its head\'s partner again); align-v1 to v3 rows are counted per row as before', () => {
    // A1 ~ B1, and A2 repeats A1 (same partner B1): 3 distinct details, not 4
    const rows = [ar('CONSISTENT', 1, 11), ar('CONSISTENT', 2, 11, 'a')];
    const t = tallyPair(rows, ['NDE']);
    expect(t.details).toBe(3);
    expect(t.byKey.CONSISTENT).toBe(3);
    const old = rows.map(({ v4: _v4, ...r }) => r);
    expect(tallyPair(old, ['NDE']).details).toBe(4);
    // a supplementary side is origin UNCLEAR: the row leaves the volunteered-only score and is counted as such
    expect(tallyPair([ar('CONSISTENT', 1, 99, null, 'UNCLEAR')], ['NDE'])).toMatchObject({ details: 0, rowsNotVolunteered: 1 });
  });
  it('the sensitivity reading makes a repeat OTHER on its own side only', () => {
    const rows = repeatsAsOther([ar('CONSISTENT', 1, 11), ar('CONSISTENT', 2, 11, 'a'), ar('NEW', null, 12, 'b')]);
    expect(rows[0]).toMatchObject({ code: 'CONSISTENT', hasA: true, hasB: true });
    expect(rows[1]).toMatchObject({ code: 'OTHER', hasA: true, hasB: false, originB: null, v4: { idA: 2, idB: null } });
    expect(rows[2]).toMatchObject({ code: 'OTHER', hasA: false, hasB: true, v4: { idA: null, idB: 12 } });
    const t = tallyPair(rows, ['NDE']);
    expect(t.byKey).toMatchObject({ CONSISTENT: 2, OTHER: 2 });
  });
  it('one owner ruling per head: a confirmed contradiction recodes the repeats of its heads with the same partner', () => {
    const r = (id: number, a: number | null, b: number | null, code: string) => ({ id, pair_id: 'p', valid: true, detail_id_a: a, detail_id_b: b, change_code: code, similar_subtype: null, covered: true });
    const rows = [r(1, 1, 11, 'SIMILAR'), r(2, 2, 11, 'SIMILAR'), r(3, 3, null, 'OMITTED')];
    const item = { pair_id: 'p', detail_id_a: 1, detail_id_b: 11, story_part: 'v4', source: 'lookup', contra: 'similar', contra_subtype: null, result: 'SIMILAR', result_subtype: null } as unknown as StoredReviewItem;
    const heads = new Map([[2, 1], [3, 1]]);
    const w = withContradictionsV4(rows, [item], () => true, heads);
    expect(w.rows.map((x) => [x.detail_id_a, x.detail_id_b, x.change_code])).toEqual([[1, 11, 'CONTRADICTORY'], [2, 11, 'CONTRADICTORY'], [3, 11, 'CONTRADICTORY']]);
    // not chosen: nothing changes
    expect(withContradictionsV4(rows, [item], () => false, heads).rows).toEqual(rows);
    expect(headPair(2, 11, heads)).toEqual([1, 11]);
    expect(headPair(null, 11, heads)).toEqual([null, 11]);
    expect(headPair(2, 11, null)).toEqual([2, 11]);
  });
});

// ---- arm E: exact McNemar --------------------------------------------------------------------------------------------------------------

describe('arm E scoring', () => {
  it('exact two-sided McNemar on the discordant items', () => {
    expect(mcnemarExact(0, 0)).toBeNull();
    expect(mcnemarExact(3, 3)).toBe(1);
    expect(mcnemarExact(0, 5)).toBeCloseTo(2 / 32, 12);
    expect(mcnemarExact(1, 9)).toBeCloseTo((2 * 11) / 1024, 12);
    expect(mcnemarExact(9, 1)).toBeCloseTo(mcnemarExact(1, 9)!, 12);
  });
});

// ---- the worst case the spend gate prices a v4 step with --------------------------------------------------------------------------------

describe('align-v4 worst case (design section 4)', () => {
  it('every request at its step max_tokens, plus 10% of requests retried twice at doubled max_tokens (at most 64,000), the input paid again', () => {
    const haiku = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-haiku-5-5'))!;
    const sonnet = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-sonnet-5-5'))!;
    const steps: Array<[string, string, number]> = [
      ['enrich', haiku, S4V4.steps.enrich.maxTokens], ['lookup', haiku, S4V4.steps.lookup.maxTokens], ['code', haiku, S4V4.steps.code.maxTokens],
      ['contra', sonnet, S4V4.steps.contra.maxTokens], ['recall lookup', sonnet, S4V4.recallLookupMaxTokens],
    ];
    expect(steps.map(([, , m]) => m)).toEqual([16_000, 16_000, 16_000, 8_000, 12_000]);
    for (const [, model, maxTokens] of steps) {
      const prompts = Array.from({ length: 23 }, (_, i) => 5_000 + 250 * i);
      const est = estimateItems(model, prompts.map((p, i) => ({ key: `k${i}`, person_code: 'x', promptTokens: p, outputTokens: 1_000, maxTokens, words: 0 })), maxTokens);
      const price = priceFor(model);
      const cost = (inp: number, out: number) => requestCostUsd(price, { inputTokens: inp, outputTokens: out });
      const first = prompts.reduce((s, p) => s + cost(p, maxTokens), 0);
      const retriesOf = (p: number) => { let m = maxTokens, s = 0; for (let k = 1; k < RT_MAX_ATTEMPTS; k++) { m = Math.min(MAX_TOKENS_CAP, m * 2); s += cost(p, m); } return s; };
      const allowance = Math.ceil(prompts.length * RETRY_SHARE_MAX);
      const retries = prompts.map(retriesOf).sort((x, y) => y - x).slice(0, allowance).reduce((s, x) => s + x, 0);
      expect(est.retryAllowanceRequests).toBe(3);
      expect(est.firstAttemptWorstUsd).toBeCloseTo(first, 9);
      expect(est.totalWorstUsd).toBeCloseTo(first + retries, 9);
      expect(est.totalWorstUsd).toBeGreaterThan(est.expectedUsd);
    }
  });
});
