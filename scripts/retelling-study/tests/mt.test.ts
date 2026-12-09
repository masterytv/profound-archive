import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { normalize } from '../lib/quotes';
import { ARMS, MT_SOURCE_BUILD, buildPage, estimate, marksOf, setMarksOf, ownerS3Refs, parseAnswer, passagesOf, score, systemPrompt, unitRuleOf, userMessage, wilson, type Arm, type Passage, type Raw } from '../mt/core';
import { main } from '../mt/run';

const V2 = readFileSync(path.join(__dirname, '..', 'prompts', 'extract-v2.md'), 'utf8');
const PAGE = readFileSync(path.join(__dirname, '..', 'mt', 'model-test-marking.html'), 'utf8');
const MODELS: Record<Arm, string> = { anthropic: 'claude-haiku-5-5', openai: 'gpt-5.4-nano', gemini: 'gemini-3.1-flash-lite', gemini_b: 'gemini-3.5-flash-lite' };
const ENV = { MT_MODEL_ANTHROPIC: MODELS.anthropic, MT_MODEL_OPENAI: MODELS.openai, MT_MODEL_GEMINI: MODELS.gemini, MT_MODEL_GEMINI_B: MODELS.gemini_b } as unknown as NodeJS.ProcessEnv;
// made-up passages (not from any transcript)
const P: Passage[] = [
  { ref: 's3-1', video_id: 'v1', before: 'and after the storm', quote: 'the cat napped eight metres from the stove', after: 'and then it rained' },
  { ref: 's3-2', video_id: 'v2', before: 'later that week', quote: 'the plumber promised to come soon', after: 'which he did' },
];
const ans = (...ls: Array<[string, string]>) => JSON.stringify({ details: ls.map(([detail_text, quote]) => ({ detail_text, quote })) });
const raw = (arm: Arm, ref: string, text: string, extra: Partial<Raw> = {}): Raw => ({ ref, arm, model: MODELS[arm], prompt_sha256: 'x', text, input_tokens: 10, output_tokens: 10, cost_usd: 0.001, ...extra });

describe('the prompt reuses extract-v2 word for word', () => {
  it('takes the detail_text rule and the whole unit rule with its examples, and nothing about origins or segments', () => {
    const { detailText, unit } = unitRuleOf(V2);
    expect(V2).toContain(detailText);
    expect(V2).toContain(unit);
    expect(unit.startsWith('Make one detail for one piece of information.')).toBe(true);
    expect(unit.endsWith('than this rule gives.')).toBe(true);
    const sys = systemPrompt(V2);
    expect(sys).toContain(unit);
    expect(sys).not.toMatch(/SPECIFIC_Q|VOLUNTEERED|segment_seq|telling-level/);
  });
  it('refuses a prompt without the markers', () => expect(() => unitRuleOf('nothing here')).toThrow(/no longer has/));
  it('the user message marks the words', () => expect(userMessage(P[0])).toContain('MARKED WORDS:\nthe cat napped'));
});

describe('passages', () => {
  it('come from the owner\'s complete S3 marks on the source build only', () => {
    const d = (x: Record<string, unknown>) => ({ data: { kind: 's3_detail', build_id: MT_SOURCE_BUILD, marker_role: 'owner', complete: true, ...x } });
    expect(ownerS3Refs([d({ ref: 'b' }), d({ ref: 'a' }), d({ ref: 'c', complete: false }), d({ ref: 'e', build_id: 'old' }), d({ ref: 'f', kind: 's2_span' }), d({ ref: 'g', marker_role: 'second_checker' }), d({ ref: 'a' })])).toEqual(['a', 'b']);
  });
  it('take the words the card showed, and refuse another build or an unlocated card', () => {
    const items = { build_id: MT_SOURCE_BUILD, items: [{ ref: 'a', kind: 's3_detail', video_id: 'v', ctx: { before: 'x', quote: 'y z', after: 'w', located: true } }, { ref: 'b', kind: 's3_detail', video_id: 'v', ctx: { located: false } }] };
    expect(passagesOf(items, ['a'])).toEqual([{ ref: 'a', video_id: 'v', before: 'x', quote: 'y z', after: 'w' }]);
    expect(() => passagesOf(items, ['b'])).toThrow(/not located/);
    expect(() => passagesOf({ ...items, build_id: 'other' }, ['a'])).toThrow(/not b93/);
  });
});

describe('answers', () => {
  it('parse JSON (with or without a code fence) and check each quote against the marked words', () => {
    const a = parseAnswer('```json\n' + ans(['The cat napped by the stove', 'the cat napped'], ['It rained', 'and then it rained']) + '\n```', P[0]);
    expect(a.ok && a.lines.map((l) => l.quote_valid)).toEqual([true, false]);
    expect(parseAnswer('nope', P[0])).toEqual({ ok: false, error: 'not JSON' });
    expect(parseAnswer('{"x":1}', P[0])).toEqual({ ok: false, error: 'no details list' });
    expect(parseAnswer(ans(['', 'the cat']), P[0]).ok).toBe(false);
  });
  it('a quote matches whole words only', () => {
    const a = parseAnswer(ans(['x', 'at napped']), P[0]);
    expect(a.ok && a.lines[0].quote_valid).toBe(false);
  });
});

describe('the marking page data', () => {
  const raws = [
    raw('anthropic', 's3-1', ans(['The cat napped by the stove', 'the cat napped'], ['The cat was eight metres from the stove', 'eight metres from the stove'])),
    raw('openai', 's3-1', ans(['the cat napped by the stove', 'the cat napped by'])),
    raw('gemini', 's3-1', 'garbage'),
    raw('anthropic', 's3-2', ans(['The plumber promised to come', 'the plumber promised to come soon'])),
    raw('openai', 's3-2', ans(['The plumber promised to come', 'the plumber promised'])),
    raw('gemini', 's3-2', '', { error: 'timeout' }),
  ];
  const b = buildPage(P, raws, MODELS);
  const items = b.items.items as Array<{ ref: string; lines: Array<{ id: string; text: string }> }>;
  const key = b.key as { lines: Record<string, { arms: Arm[]; quote_valid: Record<string, boolean> }>; passages: Record<string, string> };
  it('lines that read the same are shown once and count for every arm that gave them; the page names no arm, model or ref', () => {
    expect(items.flatMap((i) => i.lines)).toHaveLength(3);
    const shared = Object.values(key.lines).find((l) => l.arms.length === 2)!;
    expect(shared.arms.sort()).toEqual(['anthropic', 'openai']);
    expect(shared.quote_valid).toEqual({ anthropic: true, openai: false });
    const text = JSON.stringify(b.items);
    for (const w of ['anthropic', 'openai', 'gemini', 'claude', 'gpt', 's3-1', 's3-2', 'arms']) expect(text).not.toContain(w);
  });
  it('reports answers that could not be used, and is the same on every build', () => {
    expect(b.report[0]).toMatch(/gemini s3-1: not JSON.*gemini s3-2: no answer/);
    expect(JSON.stringify(buildPage(P, [...raws].reverse(), MODELS))).toBe(JSON.stringify(b));
  });
  it('each model that answered gets a set of its lines per passage, unlabelled and in a seeded order; the set ids are not in the build id', () => {
    const it1 = (b.items.items as Array<{ ref: string; sets: Array<{ id: string; label: string; lines: string[] }> }>)[0];
    const ks = (b.key as { sets: Record<string, Arm[]> }).sets;
    for (const it of b.items.items as Array<{ sets: Array<{ id: string; label: string }> }>) expect(it.sets.map((x) => x.label)).toEqual(['A', 'B'].slice(0, it.sets.length));
    expect(Object.values(ks).flat().sort()).toEqual(['anthropic', 'anthropic', 'openai', 'openai']);
    expect(it1.sets.every((x) => x.lines.length > 0)).toBe(true);
    expect(JSON.stringify(b.items)).not.toMatch(/anthropic|openai|gemini/);
    // two models that gave the very same lines share one set
    const same = buildPage(P, [raw('anthropic', 's3-1', ans(['A cat napped', 'the cat napped'])), raw('openai', 's3-1', ans(['a cat napped', 'the cat napped']))], MODELS);
    expect(Object.values((same.key as { sets: Record<string, Arm[]> }).sets)).toEqual([['anthropic', 'openai']]);
  });
  it('scores "leaves out nothing" per model from the set answers ("can\'t tell" is not complete)', () => {
    const ks = (b.key as { sets: Record<string, Arm[]> }).sets;
    const ids = Object.keys(ks);
    const anthro = ids.filter((id) => ks[id].includes('anthropic'));
    const mk = (set_id: string, missed: string, at = '2026-12-10T10:00:00Z') => ({ data: { build_id: b.key.build_id, set_id, missed, updated_at: at } });
    const sm = setMarksOf([mk(anthro[0], 'yes', '2026-12-10T09:00:00Z'), mk(anthro[0], 'no'), mk(anthro[1], 'cannot_tell'), mk('x', 'bogus'), { data: { build_id: 'old', set_id: anthro[0], missed: 'yes', updated_at: 'z' } }], b.key.build_id as string);
    expect(sm).toHaveLength(2);
    const a = score(b.key as never, [], raws, sm).find((x) => x.arm === 'anthropic')!;
    expect([a.complete.yes, a.complete.n]).toEqual([1, 2]);
  });
  it('scores each arm; "can\'t tell" is not yes', () => {
    const ids = Object.keys(key.lines);
    const shared = ids.find((id) => key.lines[id].arms.length === 2)!;
    const others = ids.filter((id) => id !== shared);
    const mk = (line_id: string, one_fact: string, stated: string) => ({ data: { build_id: b.key.build_id, line_id, one_fact, stated, updated_at: '2026-12-10T10:00:00Z', marker_uid: 'u' } });
    const marks = marksOf([mk(shared, 'no', 'yes'), mk(shared, 'yes', 'yes'), ...others.map((id) => mk(id, 'cannot_tell', 'yes')), { data: { build_id: 'other', line_id: shared, one_fact: 'yes', stated: 'yes', updated_at: 'z' } }], b.key.build_id as string);
    const s = score(b.key as never, marks, raws);
    const a = s.find((x) => x.arm === 'anthropic')!;
    expect(a.lines).toBe(3);
    expect(a.oneFact.yes).toBe(1);
    expect(a.stated.yes).toBe(3);
    expect(s.find((x) => x.arm === 'gemini')!.lines).toBe(0);
  });
});

describe('the CLI', () => {
  const setup = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-'));
    writeFileSync(path.join(dir, 'passages.json'), JSON.stringify(P));
    return dir;
  };
  const fake = (fail?: Arm) => Object.fromEntries(ARMS.map((a) => [a, async () => { if (a === fail) throw new Error('boom'); return { text: ans(['x', 'the cat']), input_tokens: 1000, output_tokens: 500 }; }])) as never;
  it('refuses when the worst case exceeds the cap, and sends nothing', async () => {
    const dir = setup();
    let called = 0;
    const callers = Object.fromEntries(ARMS.map((a) => [a, async () => { called++; return { text: '{}', input_tokens: 0, output_tokens: 0 }; }])) as never;
    await expect(main(['run', '--dir', dir, '--budget-usd', '0.01'], { env: ENV, callers, log: () => {} })).rejects.toThrow(/exceeds the cap/);
    expect(called).toBe(0);
    expect(existsSync(path.join(dir, 'raw.jsonl'))).toBe(false);
  });
  it('runs, records usage and cost, keeps errors, and on a second run asks again only for what failed', async () => {
    const dir = setup();
    await main(['run', '--dir', dir, '--budget-usd', '1'], { env: ENV, callers: fake('gemini'), log: () => {} });
    let rows = readFileSync(path.join(dir, 'raw.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Raw);
    expect(rows).toHaveLength(8);
    expect(rows.filter((r) => r.error)).toHaveLength(2);
    expect(rows.find((r) => r.arm === 'openai')!.cost_usd).toBeCloseTo((1000 * 0.20 + 500 * 1.25) / 1e6, 10);
    let asked = 0;
    const counting = Object.fromEntries(ARMS.map((a) => [a, async () => { asked++; return { text: ans(['x', 'the cat']), input_tokens: 1, output_tokens: 1 }; }])) as never;
    await main(['run', '--dir', dir, '--budget-usd', '1'], { env: ENV, callers: counting, log: () => {} });
    expect(asked).toBe(2);
    rows = readFileSync(path.join(dir, 'raw.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Raw);
    expect(rows).toHaveLength(10);
  });
  it('needs every model id from env, with a price row', async () => {
    const dir = setup();
    await expect(main(['estimate', '--dir', dir, '--budget-usd', '1'], { env: {} as NodeJS.ProcessEnv, log: () => {} })).rejects.toThrow(/MT_MODEL_ANTHROPIC/);
    await expect(main(['estimate', '--dir', dir, '--budget-usd', '1'], { env: { ...ENV, MT_MODEL_OPENAI: 'unknown-model' } as NodeJS.ProcessEnv, log: () => {} })).rejects.toThrow(/no price row/);
  });
  it('estimates expected and worst case per arm', () => {
    const e = estimate('system', P, MODELS, () => true);
    expect(e.requests).toBe(8);
    expect(e.worstUsd).toBeGreaterThan(e.expectedUsd);
  });
  it('builds a page whose script parses once the rules box is put in, and the key stays out of the page folder', async () => {
    const dir = setup();
    await main(['run', '--dir', dir, '--budget-usd', '1'], { env: ENV, callers: fake(), log: () => {} });
    await main(['build-page', '--dir', dir], { env: ENV, log: () => {} });
    expect(readdirSync(path.join(dir, 'page')).sort()).toEqual(['index.html', 'items.json']);
    const html = readFileSync(path.join(dir, 'page', 'index.html'), 'utf8');
    expect(html).not.toContain('/*ONE_FACT_RULES*/');
    expect(html).toContain('Quick test:');
    const script = /<script>\s*([\s\S]*?)<\/script>/.exec(html)![1];
    expect(() => new Function(script)).not.toThrow();
  });
});

describe('the page and the folder', () => {
  it('names no program or model, and has a placeholder for the rules box', () => {
    expect(PAGE).toContain('/*ONE_FACT_RULES*/``');
    const visible = PAGE.replace(/window\.claude|name="claude:search"/g, '');
    for (const w of [/haiku/i, /claude/i, /gpt/i, /gemini/i, /openai/i, /anthropic/i]) expect(visible).not.toMatch(w);
  });
  it('has 44px targets, focus outlines, light and dark, reduced motion', () => {
    expect(PAGE).toMatch(/min-height:44px/);
    expect(PAGE).toMatch(/focus-visible/);
    expect(PAGE).toMatch(/light-dark\(/);
    expect(PAGE).toMatch(/prefers-reduced-motion/);
  });
  it('the mt code has no model id (prices come from the shared table)', () => {
    for (const f of ['core.ts', 'run.ts', 'providers.ts']) {
      const t = readFileSync(path.join(__dirname, '..', 'mt', f), 'utf8');
      expect(t, f).not.toMatch(/claude-(haiku|sonnet|opus)|gpt-\d|gemini-\d/);
    }
  });
  const v2Items = path.join(__dirname, '..', 'out', 'pilot-marking', 'items.json');
  it.skipIf(!existsSync(v2Items))('the page\'s made-up example shares no topic word with the pilot S3 lines', () => {
    const items = JSON.parse(readFileSync(v2Items, 'utf8')) as { items: Array<{ kind: string; detail_text?: string; ctx?: { quote?: string } }> };
    const corpus = new Set(items.items.filter((i) => i.kind === 's3_detail').flatMap((i) => normalize(`${i.detail_text ?? ''} ${i.ctx?.quote ?? ''}`).split(' ')));
    const OK = new Set(['speaker', 'i', 'my', 'and', 'the', 'a', 'was', 'from', 'is', 'one', 'not', 'but', 'said', 'there', 'line', 'fact', 'single', 'and', 'it', 'of']);
    for (const ex of ['the cat napped eight metres from the stove', 'The cat was eight metres from the stove', 'The cat was hungry', 'my aunt and I fed the geese', 'The speaker fed the geese']) {
      expect(PAGE).toContain(ex);
      expect(normalize(ex).split(' ').filter((w) => corpus.has(w) && !OK.has(w)), ex).toEqual([]);
    }
  });
});

it('wilson matches the textbook values', () => {
  const [lo, hi] = wilson(5, 10);
  expect(lo).toBeCloseTo(0.237, 3);
  expect(hi).toBeCloseTo(0.763, 3);
});
