/**
 * extract-v2 (owner decision 2026-12-09): the unit rule (PROTOCOL 6a, one piece of information, features counting separately).
 * File-level checks only: no API, no database. The made-up examples must not be taken from the AI detail lines the owner marked in the
 * pilot (the v2 run is re-evaluated on the same pilot tellings). The pilot data is private and is NOT in this repository: the contamination
 * check reads out/pilot-marking/items.json (gitignored) when it exists on this machine and is skipped, with a message, when it does not.
 */
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { computePromptHash } from '../../book-tally/lib/prompts';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { MAX_TOKENS_CAP, OUTPUT_ASSUMPTION, PROMPT_VERSION, S3_LEGACY_OUTPUT_MODEL, S3_PROMPT_VERSION, S3_V2_OUTPUT_MODEL, STAGE_SETTINGS, outputModelOfRun, recordedOutputModel, s3ExpectedOutputTokens, s3OutputModelFor } from '../lib/config';
import { estimateItems } from '../lib/estimate';
import { loadStagePrompt, validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { normalize } from '../lib/quotes';

const DIR = path.join(__dirname, '..', 'prompts');
const PROTOCOL = readFileSync(path.join(__dirname, '..', '..', '..', 'research', 'retelling-study', 'PROTOCOL.md'), 'utf8');
const PAGE = readFileSync(path.join(__dirname, '..', 's6', 'pilot-marking.html'), 'utf8');
const BOX = /const ONE_FACT_RULES=`([\s\S]*?)`;/.exec(PAGE)![1];
/**
 * The pilot sample the v2 rule text was written against: the first marking build (v1 details), kept under out/ after the page was rebuilt
 * from the v2 runs. The v2 sample (out/pilot-marking) was produced by the v2 prompt itself, after its examples were written, so only
 * examples added after it was drawn (LATE_EXAMPLES) are checked against it too.
 */
const ITEMS = path.join(__dirname, '..', 'out', 'pilot-marking-v1-f0ee8eac971ea9c9', 'items.json');
const ITEMS_NOW = path.join(__dirname, '..', 'out', 'pilot-marking', 'items.json');
const HAVE_PILOT = existsSync(ITEMS);
const HAVE_NOW = existsSync(ITEMS_NOW);
if (!HAVE_PILOT) console.warn('extract-v2 contamination check SKIPPED: out/pilot-marking-v1-f0ee8eac971ea9c9/items.json (private, gitignored) not found on this machine');
/** Page-box examples written after the v2 sample was drawn (the owner had seen v2 cards). */
const LATE_EXAMPLES = ['The cat napped eight metres from the stove', 'the cat napped by the stove', 'The cat was eight metres from the stove'];

/** Every s3_detail line (the AI's detail_text) and highlighted quote of the pilot marking items; nothing else, nothing printed. */
function pilotS3Strings(file: string = ITEMS): string[] {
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
  walk(JSON.parse(readFileSync(file, 'utf8')));
  return out;
}
const words = (s: string): string[] => normalize(s).split(' ').filter(Boolean);
/**
 * Longest run of consecutive words two texts share (after the library's normalization). With `plain`, only runs that contain at least one
 * word outside that set count (a run such as "and then the" is the rule's own vocabulary, not a copied phrase).
 */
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
/** Words an example may share with the pilot lines: the rule's own vocabulary and a few everyday words. Anything else shared is a copied topic. */
const SHARED_OK = new Set(['could', 'very', 'now', 'him', 'them', 'they', 'told', 'because', 'then', 'like', 'big', 'soon', 'really', 'starting', 'last', 'felt', 'the', 'a', 'an', 'and', 'to', 'of', 'in', 'was', 'were', 'that', 'she', 'he', 'it', 'her', 'his', 'for', 'at', 'on', 'did', 'not', 'up', 'one', 'by', 'had', 'with', 'i', 'we', 'my', 'our', 'us', 'as', 'is', 'are', 'be', 'about', 'off', 'out', 'from', 'but', 'so', 'who', 'what']);

describe('extract-v2: selection and registration', () => {
  it('new S3 runs use v2; everything else (S2, S4, the default for a run that recorded no version) stays v1', () => {
    expect(S3_PROMPT_VERSION).toBe('v2');
    expect(PROMPT_VERSION).toBe('v1');
    expect(STAGE_SETTINGS.S3.promptName).toBe('extract');
    expect(loadStagePrompt('segment').version).toBe('v1');
    expect(loadStagePrompt('align').version).toBe('v1');
    expect(loadStagePrompt('extract').version).toBe('v1');              // the loader's default is unchanged: only planS3 asks for v2 (tests/detail-rule.test.ts)
    expect(loadStagePrompt('extract', S3_PROMPT_VERSION).version).toBe('v2');
  });
  it('v1 files are byte-for-byte what was registered: extract-v1 is untouched and its hash is stable', () => {
    const v1 = loadStagePrompt('extract', 'v1');
    const bytes = readFileSync(path.join(DIR, 'extract-v1.md'));
    expect(v1.sha256).toBe(computePromptHash({ templateBytes: bytes, outputSchema: v1.schema }));
  });
  it('v2 hash is the book-tally hash of its own bytes and schema, differs from v1, is stable, and the system text is the template', () => {
    const v1 = loadStagePrompt('extract', 'v1'), v2 = loadStagePrompt('extract', 'v2');
    expect(v2.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(v2.sha256).toBe(computePromptHash({ templateBytes: readFileSync(path.join(DIR, 'extract-v2.md')), outputSchema: v2.schema }));
    expect(v2.sha256).not.toBe(v1.sha256);
    expect(loadStagePrompt('extract', 'v2').sha256).toBe(v2.sha256);
    expect(v2.system).toBe(v2.template);
    expect(v2.system).not.toMatch(/\{\{|\}\}/);
  });
  it('schema parity: extract-v2.schema.json is byte-identical to extract-v1.schema.json, so S3 parsing, S4 and the S6/S7 code need no change', () => {
    expect(readFileSync(path.join(DIR, 'extract-v2.schema.json'), 'utf8')).toBe(readFileSync(path.join(DIR, 'extract-v1.schema.json'), 'utf8'));
    expect(loadStagePrompt('extract', 'v2').schema).toEqual(loadStagePrompt('extract', 'v1').schema);
    const ok = { details: [{ segment_seq: 0, origin: 'VOLUNTEERED', detail_text: 'x', quote: 'a b c d e' }], telling_codes: [] };
    expect(validateSchema(loadStagePrompt('extract', 'v2').schema as JsonSchema, ok)).toEqual([]);
  });
  it('the prompt contains no model id', () => {
    expect(loadStagePrompt('extract', 'v2').template).not.toMatch(/claude-|haiku|sonnet|opus/i);
  });
});

describe('extract-v2: what the prompt says', () => {
  const t = loadStagePrompt('extract', 'v2').template;
  const flat = t.replace(/\s+/g, ' ');
  it('states the event rule: who did it, the action, to whom or what, and what was said are one detail', () => {
    expect(flat).toMatch(/One event is one detail/);
    for (const w of ['Who did it', 'the action', 'who or what it was done to', 'what was said']) expect(flat).toContain(w);
  });
  it.each([
    ['description', /a description of a thing: size, colour, brightness, sound/],
    ['time', /a time: /],
    ['reason', /a reason: "because\.\.\.", "so that\.\.\."/],
    ['place added on top', /a place added on top of the event/],
    ['extent', /how far, how long or how much/],
    ['feeling or thought', /a feeling or thought about it/],
    ['second event or outcome', /a second event or an outcome: "and then\.\.\.", "starting with\.\.\.", "and could not\.\.\."/],
    ['list item', /each item of a list/],
    ['comparison', /a comparison \("it was like\.\.\."\), taken as a description of the thing compared/],
  ])('lists %s as a separate detail', (_name, re) => expect(flat).toMatch(re));
  it('says features have their own quote (quotes may overlap), emphasis words are not split off, and gives the quick test', () => {
    expect(flat).toMatch(/each of the following is a separate detail, with its own quote \(the quotes may overlap/i);
    expect(flat).toContain('A word that says what a thing was like (its size, colour, brightness or sound: "a huge tent", "a big yellow van") is a description and is a separate detail.');
    expect(flat).toContain('A word that only adds weight or vagueness and says nothing you could check about the thing ("very", "really", "so", "big" in "big issues", "soon" in "come soon") is emphasis: it is not a detail and is not split off.');
    expect(flat).toContain('A vague time word that gives no point in time ("soon", "then", "now") is emphasis, not a time.');
    expect(flat).toContain('When you split a sentence into details, do not also list the whole sentence as a detail.');
    expect(flat).toContain('a place that only says where it happened is a separate detail; a place that is the destination or the object of the action ("was driven to the garage") belongs to the event');
    expect(flat).toContain('only the detail the question asked about is SPECIFIC_Q; the other details in that answer are VOLUNTEERED.');
    expect(flat).not.toContain('only the first is SPECIFIC_Q');
    expect(flat).toMatch(/Quick test: take the extra part away\. If a complete event is still left, the extra part is a separate detail/);
    expect(flat).toMatch(/Do not list the same piece of information twice unless it is truly said twice/);
    expect(flat).toMatch(/Do not lean toward listing more or fewer details/);
  });
  it('keeps the v1 definition, quote rules, segment types, origin and telling codes', () => {
    expect(t).toContain('one piece of information');
    expect(t).toMatch(/verbatim quote/i);
    expect(t).toContain('copied exactly, character for character, as one contiguous span of the transcript inside that segment: at least 5 words and preferably 8 to 40 words');
    for (const c of ['NDE:', 'BACKSTORY:', 'VOLUNTEERED:', 'SPECIFIC_Q:', 'INTERVIEWER:', 'UNCLEAR:', 'MEANING:', 'CERTAINTY:', 'TEMPLATE_TERM:', 'SET_PIECE']) expect(t).toContain(c);
    // the PROTOCOL 6c rows are still word for word
    for (const m of PROTOCOL.slice(PROTOCOL.indexOf('### 6c.')).split('\n### 6d.')[0].matchAll(/^\| `([A-Z_]+)` \| (.*) \|$/gm)) {
      expect(t).toContain(`${m[1]}: ${m[2].replace(/\*\*|`/g, '')}`);
    }
  });
  it('clarifies "asked" as asked about this detail: an open question gives VOLUNTEERED, a specific or leading one SPECIFIC_Q', () => {
    expect(flat).toMatch(/"Asked" always means asked about this detail/);
    expect(flat).toMatch(/open or broad question \("tell us what happened"[^)]*\) is not a question about the detail, so what the experiencer says in answer to it is VOLUNTEERED/);
    expect(flat).toMatch(/specific or leading question that names or points at the detail \("was there a tunnel\?"\) makes that detail SPECIFIC_Q/);
  });
  it('changes only what the unit rule needs: every v1 line outside the origin note, detail_text and unit paragraphs survives unchanged', () => {
    const v1 = readFileSync(path.join(DIR, 'extract-v1.md'), 'utf8').split('\n');
    const v2 = new Set(readFileSync(path.join(DIR, 'extract-v2.md'), 'utf8').split('\n'));
    const missing = v1.filter((l) => !v2.has(l));
    const changed = ['  Judge the origin from the words just before the quote.', '- detail_text: one plain line of at most 15 words', 'Make one detail for one piece of information.'];
    expect(missing).toHaveLength(changed.length);
    changed.forEach((prefix, k) => expect(missing[k].startsWith(prefix), missing[k]).toBe(true));
  });
});

describe('extract-v2: the examples are anchored, self-standing lines (the prompt obeys its own detail_text rule)', () => {
  const t = loadStagePrompt('extract', 'v2').template;
  const examples = t.split('\n').filter((l) => /^- "/.test(l));
  it('has the made-up example list, with the 3-way and emphasis cases', () => {
    expect(examples.length).toBeGreaterThanOrEqual(14);
    expect(t).toContain('"We crossed a huge grey bridge." is three: we crossed a bridge; the bridge was huge; the bridge was grey.');
    expect(t).toContain('"big" only adds weight');
  });
  it('every split example names the part it is about: no bare fragments such as "last autumn" or "about ten miles" on their own', () => {
    for (const e of examples) {
      const m = /^- "[^"]*" is (two|three)[^:]*: (.*)$/.exec(e);
      if (!m) continue;
      const parts = m[2].replace(/\.$/, '').split(';').map((s) => s.trim());
      expect(parts.length, e).toBe(m[1] === 'two' ? 2 : 3);
      for (const part of parts.slice(1)) expect(part.split(/\s+/).length, `${part} in ${e}`).toBeGreaterThanOrEqual(3);      // the first part is the event; the features are anchored lines
    }
    for (const bare of ['last autumn;', 'last autumn.', 'outside the library.', 'about ten miles.', 'bread.']) expect(t, bare).not.toContain(`; ${bare}`);
    expect(t).toContain('the fence repair was last autumn');
    expect(t).toContain('the greeting was outside the library');
    expect(t).toContain('the hike was about ten miles');
    expect(t).toContain('the bridge was closed');
    expect(t).toContain('bread prices rose first');
    expect(t).not.toMatch(/call us/);
  });
});

describe.each([['prompt', () => loadStagePrompt('extract', 'v2').template], ['page box', () => BOX]] as const)('extract-v2: the examples are made up, not the pilot lines (%s)', (_label, get) => {
  const text = get();
  // the part written for v2: the unit section of the prompt (from "The unit rule" to the end of the examples), the whole page box
  const section = _label === 'prompt' ? text.slice(text.indexOf('The unit rule'), text.indexOf('Do not lean toward listing more or fewer details than this rule gives')) : text.replace(/<[^>]+>/g, ' ');
  // every quoted string in it: the examples, the emphasis phrases, the anchor line and the one-fact examples
  const quoted = [...section.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  it('has examples', () => expect(quoted.length).toBeGreaterThanOrEqual(_label === 'prompt' ? 20 : 12));
  it.skipIf(!HAVE_PILOT)('no example shares 3 consecutive words, or a topic word, with ANY pilot S3 detail line or quote (needs out/pilot-marking/items.json; skipped on machines without it)', () => {
    const corpus = pilotS3Strings();
    expect(corpus.length).toBeGreaterThanOrEqual(100);
    const corpusWords = new Set(corpus.flatMap(words));
    for (const e of quoted) {
      for (const c of corpus) expect(longestShared(e, c, SHARED_OK), `example "${e}" shares a run of 3+ words with a pilot line`).toBeLessThan(3);
      const shared = words(e).filter((w) => corpusWords.has(w) && !SHARED_OK.has(w));
      expect(shared, `example "${e}" shares topic words with the pilot lines`).toEqual([]);
    }
    // the whole v2 section too: no run of 3 or more words in common with any pilot line or quote
    for (const c of corpus) expect(longestShared(section, c, SHARED_OK), 'the v2 section shares a run of 3+ words with a pilot line').toBeLessThan(3);
  });
});

describe('extract-v2: page-box examples added after the v2 sample was drawn are made up too', () => {
  const quoted = [...BOX.replace(/<[^>]+>/g, ' ').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  it('are in the box', () => { for (const e of LATE_EXAMPLES) expect(quoted).toContain(e); });
  it.skipIf(!HAVE_NOW)('share no run of 3 words, and no topic word, with any line or quote of the current (v2) sample', () => {
    const corpus = pilotS3Strings(ITEMS_NOW);
    expect(corpus.length).toBeGreaterThanOrEqual(100);
    const corpusWords = new Set(corpus.flatMap(words));
    for (const e of LATE_EXAMPLES) {
      for (const c of corpus) expect(longestShared(e, c, SHARED_OK), `example "${e}" shares a run of 3+ words with a v2 pilot line`).toBeLessThan(3);
      expect(words(e).filter((w) => corpusWords.has(w) && !SHARED_OK.has(w)), `example "${e}" shares topic words with the v2 pilot lines`).toEqual([]);
    }
  });
});

describe('extract-v2: the marking page box and the prompt state the same rule', () => {
  const prompt = loadStagePrompt('extract', 'v2').template.replace(/\s+/g, ' ');
  const box = BOX.replace(/\s+/g, ' ');
  const CATEGORIES: Array<[string, RegExp, RegExp]> = [
    ['description', /a description of a thing: size, colour, brightness, sound, or how something felt or looked/, /<b>description<\/b> of a thing \(size, colour, brightness, sound, how it felt or looked\)/],
    ['time', /a time: "yesterday", "last spring", "at night"/, /<b>time<\/b> \(yesterday, months earlier, at night\)/],
    ['reason', /a reason: "because\.\.\.", "so that\.\.\."/, /<b>reason<\/b> \(because\.\.\., so that\.\.\.\)/],
    ['place', /a place added on top of the event: a place that only says where it happened is a separate detail; a place that is the destination or the object of the action/, /<b>place<\/b> added on top \(a place that only says where it happened; a place someone went to or was taken to belongs to the event\)/],
    ['extent', /how far, how long or how much/, /<b>far, how long or how much<\/b>/],
    ['feeling or thought', /a feeling or thought about it/, /<b>feeling or thought<\/b> about it/],
    ['second event or outcome', /a second event or an outcome: "and then\.\.\.", "starting with\.\.\.", "and could not\.\.\."/, /second <b>event or an outcome<\/b> \(and then\.\.\., starting with\.\.\., and could not\.\.\.\)/],
    ['list item', /each item of a list/, /Each <b>item of a list<\/b>/],
    ['comparison', /a comparison \("it was like\.\.\."\), taken as a description of the thing compared/, /<b>comparison<\/b> \("it was like\.\.\."\) as a description of the thing compared/],
  ];
  it.each(CATEGORIES)('both list %s as a separate detail', (_n, inPrompt, inBox) => {
    expect(prompt).toMatch(inPrompt);
    expect(box).toMatch(inBox);
  });
  it('both have exactly the same number of separate-detail categories (the page table rows = the prompt bullets)', () => {
    const bullets = (/Each of the following is a separate detail[^\n]*\n((?:- [^\n]*\n)+)/.exec(loadStagePrompt('extract', 'v2').template)![1]).trim().split('\n').length;
    const rows = (box.match(/<tr><td>/g) ?? []).length;
    expect(bullets).toBe(CATEGORIES.length);
    expect(rows).toBe(CATEGORIES.length);
  });
  it('both say the event stays together, give the quick test, treat emphasis the same way, and keep a named feature as one fact', () => {
    expect(prompt).toContain('who or what it was done to, and what was said');
    expect(box).toContain('who or what it was done to, and what was said');
    for (const s of [prompt, box]) {
      expect(s).toMatch(/Quick test/i);
      for (const w of ['"very"', '"really"', '"big" in "big issues"', '"soon"', '"a huge tent"', '"a big yellow van"']) expect(s, w).toContain(w);
    }
    expect(box).toContain('the thing named is only its anchor');
    expect(prompt).toContain('names what it is about');
  });
});

describe('extract-v2: S3 output model (estimates for runs planned with extract-v2)', () => {
  it('v1 keeps OUTPUT_ASSUMPTION.S3 (id s3-length-v1, one detail per 20 words); v2 has its own model (id s3-length-v2, one per 8 words) with the same thinking and per-detail tokens', () => {
    expect(s3OutputModelFor('v1')).toEqual({ id: 's3-length-v1', model: { thinking: 2500, perUnit: 70, wordsPerUnit: 20 } });
    expect(s3OutputModelFor('v1').model).toEqual({ ...OUTPUT_ASSUMPTION.S3 });
    expect(s3OutputModelFor('v2')).toEqual({ id: 's3-length-v2', model: { thinking: 2500, perUnit: 70, wordsPerUnit: 8 } });
    expect(S3_V2_OUTPUT_MODEL.wordsPerUnit * 2.5).toBe(S3_LEGACY_OUTPUT_MODEL.wordsPerUnit);
    expect(s3OutputModelFor(S3_PROMPT_VERSION).id).toBe('s3-length-v2');
    expect(() => { (S3_V2_OUTPUT_MODEL as { perUnit: number }).perUnit = 1; }).toThrow();            // frozen
    expect(recordedOutputModel(s3OutputModelFor('v2').model, s3OutputModelFor('v2').id)).toEqual({ id: 's3-length-v2', thinking: 2500, perUnit: 70, wordsPerUnit: 8 });
  });
  it('a recorded model is used as recorded (an old run is unchanged); a run with none is the frozen v1 legacy model', () => {
    expect(outputModelOfRun({ output_model: recordedOutputModel(s3OutputModelFor('v2').model, 's3-length-v2') }, S3_LEGACY_OUTPUT_MODEL)).toEqual({ thinking: 2500, perUnit: 70, wordsPerUnit: 8 });
    expect(outputModelOfRun({ output_model: { id: 's3-length-v1', thinking: 2500, perUnit: 70, wordsPerUnit: 20 } }, S3_LEGACY_OUTPUT_MODEL)).toEqual({ thinking: 2500, perUnit: 70, wordsPerUnit: 20 });
    expect(outputModelOfRun({}, S3_LEGACY_OUTPUT_MODEL)).toEqual({ thinking: 2500, perUnit: 70, wordsPerUnit: 20 });
  });
  it('v2 expects about 2.5 times the details, so a long telling that fits under v1 is expected above the per-request cap under v2 and --estimate flags it', () => {
    const chars = (w: number) => w * 6;
    const v1 = s3OutputModelFor('v1').model, v2 = s3OutputModelFor('v2').model;
    expect(s3ExpectedOutputTokens(chars(1000), v1)).toBe(2500 + 50 * 70);
    expect(s3ExpectedOutputTokens(chars(1000), v2)).toBe(2500 + 125 * 70);
    // 8,000 words of NDE / BACKSTORY text: within the cap under v1, over it under v2
    expect(s3ExpectedOutputTokens(chars(8000), v1)).toBeLessThan(MAX_TOKENS_CAP);
    expect(s3ExpectedOutputTokens(chars(8000), v2)).toBeGreaterThan(MAX_TOKENS_CAP);
    const model = Object.keys(MODEL_PRICES).find((k) => k.startsWith('claude-haiku-5-5'))!;
    const item = (key: string, w: number, m: typeof v1) => ({ key, person_code: 'P1', promptTokens: 20_000, outputTokens: s3ExpectedOutputTokens(chars(w), m), maxTokens: MAX_TOKENS_CAP, words: w });
    expect(estimateItems(model, [item('short', 1000, v2), item('long', 8000, v2)], STAGE_SETTINGS.S3.maxTokens).overCap).toEqual(['long']);
    expect(estimateItems(model, [item('short', 1000, v1), item('long', 8000, v1)], STAGE_SETTINGS.S3.maxTokens).overCap).toEqual([]);
  });
});
