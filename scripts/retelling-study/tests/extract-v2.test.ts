/**
 * extract-v2 (owner decision 2026-12-09): the unit rule (PROTOCOL 6a, one piece of information, features counting separately).
 * File-level checks only: no API, no database. The made-up examples must not be taken from the AI detail lines the owner marked in the
 * pilot (the v2 run is re-evaluated on the same pilot tellings), so the lines below are repeated here only to check the prompt against them.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { computePromptHash } from '../../book-tally/lib/prompts';
import { PROMPT_VERSION, S3_PROMPT_VERSION, STAGE_SETTINGS } from '../lib/config';
import { loadStagePrompt, validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { normalize } from '../lib/quotes';

const DIR = path.join(__dirname, '..', 'prompts');
const PROTOCOL = readFileSync(path.join(__dirname, '..', '..', '..', 'research', 'retelling-study', 'PROTOCOL.md'), 'utf8');

/** The AI detail lines of the pilot marking that the v2 prompt must not reuse. */
const PILOT_AI_LINES = [
  'Saw a gigantic light brighter than the sun that did not hurt eyes',
  'Was told to go back soon because she needed to care for her son',
  'Cottage had a new front door installed months earlier',
  'Coat caught in closing doors and could not be pulled free',
  'Arm went through up to the elbows',
  'Felt everything shutting down one by one, starting with organs',
  'Felt intense heat like fire around the chest',
  'Learned biology, biophysics and biochemistry',
  'She compared the excitement to a child waiting for a water slide',
];
const words = (s: string): string[] => normalize(s).split(' ').filter(Boolean);
const STOP = new Set(['because', 'starting', 'felt', 'told', 'like', 'saw', 'could', 'down', 'back', 'soon', 'went', 'was', 'a', 'an', 'the', 'to', 'of', 'in', 'and', 'was', 'were', 'that', 'she', 'he', 'it', 'her', 'his', 'for', 'at', 'on', 'did', 'not', 'up', 'one', 'by', 'had', 'with']);
/** Longest run of consecutive words two texts share (after the library's normalization). */
const longestShared = (a: string, b: string): number => {
  const x = words(a), y = words(b);
  let best = 0;
  for (let i = 0; i < x.length; i++) for (let j = 0; j < y.length; j++) {
    let k = 0;
    while (i + k < x.length && j + k < y.length && x[i + k] === y[j + k]) k++;
    best = Math.max(best, k);
  }
  return best;
};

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
    ['description', /a description: size, colour, brightness/],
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
    expect(flat).toMatch(/Words of emphasis \("very", "really", "big", "soon"\) are not details on their own and are not split off/);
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

describe('extract-v2: the examples are made up, not the pilot lines', () => {
  const t = loadStagePrompt('extract', 'v2').template;
  const examples = t.split('\n').filter((l) => /^- "/.test(l));
  it('has the made-up example list', () => expect(examples.length).toBeGreaterThanOrEqual(10));
  it.each(PILOT_AI_LINES)('no example (and no part of the prompt) repeats "%s"', (line) => {
    for (const e of examples) {
      expect(longestShared(e, line), `${e} vs ${line}`).toBeLessThan(4);
      // no shared content-word run either: 3 consecutive shared words, none of them a function word, would be a copied phrase
    }
    expect(longestShared(t, line), 'the whole prompt shares a run of 6 or more words with this line').toBeLessThan(6);
    // and no example shares a content word that carries the line's subject matter
    const lineContent = new Set(words(line).filter((w) => !STOP.has(w) && w.length > 3));
    for (const e of examples) {
      const quoted = (/^- "([^"]*)"/.exec(e) ?? [])[1] ?? '';
      const shared = words(quoted).filter((w) => lineContent.has(w));
      expect(shared, `${quoted} vs ${line}`).toEqual([]);
    }
  });
});
