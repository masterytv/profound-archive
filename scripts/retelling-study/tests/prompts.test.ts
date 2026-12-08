import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { computePromptHash } from '../../book-tally/lib/prompts';
import { PROMPT_VERSION, STAGE_SETTINGS } from '../lib/config';
import { ensureStagePrompt, loadStagePrompt, promptRow, validateSchema, type JsonSchema } from '../lib/rt-prompts';
import { fakeDb } from './fakes';
import { checkRow } from './rt-checks';

const PROTOCOL = readFileSync(path.join(__dirname, '..', '..', '..', 'research', 'retelling-study', 'PROTOCOL.md'), 'utf8');
/** '| `CODE` | meaning |' -> 'CODE: meaning' (the prompts list the codes as '- CODE: meaning', without markdown emphasis). */
const asPromptLine = (row: string): string => {
  const m = /^\| `([A-Z_]+)` \| (.*) \|$/.exec(row);
  if (!m) throw new Error(`not a table row: ${row}`);
  // the only edit besides markup: the protocol's own cross-reference "(§7, stage S4)" is left out of the prompt
  return `${m[1]}: ${m[2].replace(/\*\*|`/g, '').replace(/ \(§[^)]*\)/g, '')}`;
};
const section = (title: string): string[] => {
  const start = PROTOCOL.indexOf(title);
  const rest = PROTOCOL.slice(start + title.length);
  const end = rest.search(/\n#{2,3} /);
  return rest.slice(0, end < 0 ? undefined : end).split('\n').filter((l) => /^\| `/.test(l));
};

describe('prompt files and their hashes', () => {
  const names = ['segment', 'extract', 'align'] as const;
  it.each(names)('%s-v1 loads, hashes like book-tally, and the system text is the template unchanged', (name) => {
    const p = loadStagePrompt(name);
    expect(p.version).toBe(PROMPT_VERSION);
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    const bytes = readFileSync(path.join(__dirname, '..', 'prompts', `${name}-v1.md`));
    expect(p.sha256).toBe(computePromptHash({ templateBytes: bytes, outputSchema: p.schema }));
    expect(p.system).toBe(p.template);           // no placeholders: the hash covers exactly what is sent
    expect(p.system).not.toMatch(/\{\{|\}\}/);
    expect(p.schema).toMatchObject({ type: 'object', additionalProperties: false });
  });
  it('the three hashes differ and are stable across loads', () => {
    const h = names.map((n) => loadStagePrompt(n).sha256);
    expect(new Set(h).size).toBe(3);
    expect(names.map((n) => loadStagePrompt(n).sha256)).toEqual(h);
  });
  it('changing one byte of the template, or one key of the schema, changes the hash', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rt-prompt-'));
    const src = path.join(__dirname, '..', 'prompts');
    const copy = (name: string, tweak: (t: string, s: string) => [string, string]) => {
      const [t, s] = tweak(readFileSync(path.join(src, `${name}-v1.md`), 'utf8'), readFileSync(path.join(src, `${name}-v1.schema.json`), 'utf8'));
      writeFileSync(path.join(dir, `${name}-v1.md`), t);
      writeFileSync(path.join(dir, `${name}-v1.schema.json`), s);
      return loadStagePrompt(name, 'v1', dir).sha256;
    };
    const orig = loadStagePrompt('segment').sha256;
    expect(copy('segment', (t, s) => [t, s])).toBe(orig);
    expect(copy('segment', (t, s) => [`${t} `, s])).not.toBe(orig);
    expect(copy('segment', (t, s) => [t, s.replace('"type": "object"', '"type": "object", "description": "x"')])).not.toBe(orig);
    expect(copy('segment', (t, s) => [t, JSON.stringify(JSON.parse(s))])).toBe(orig);      // key order / whitespace of the schema file does not matter
  });
  it('the stage table names the same prompts', () => {
    expect(Object.values(STAGE_SETTINGS).map((s) => s.promptName)).toEqual(['segment', 'extract', 'align']);
  });
  it('an invalid version is refused', () => expect(() => loadStagePrompt('segment', '1')).toThrow(/invalid prompt version/));
});

describe('PROTOCOL code definitions appear in the prompts word for word', () => {
  it.each([
    ['segment', '### 6b. Segment type for every detail'],
    ['extract', '### 6c. Who said it, and how it came up'],
    ['align', '### 6d. Change codes for each aligned pair (AI-CONS)'],
  ])('%s carries every row of %s', (name, title) => {
    const rows = section(title);
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const text = loadStagePrompt(name).template;
    // align: OMITTED and NEW say "the earlier telling" / "the later telling", which the blinded prompt must not (PROTOCOL 13,
    // 2026-12-07 decision 2); they appear as ONLY_A / ONLY_B below and code maps them back. Every other row is word for word.
    const blinded = name === 'align' ? (r: string) => /^\| `(OMITTED|NEW)` /.test(r) : () => false;
    for (const row of rows.filter((r) => !blinded(r))) expect(text, row).toContain(asPromptLine(row));
    if (name === 'align') expect(rows.filter(blinded)).toHaveLength(2);
  });
  it('align carries the blinded counterparts of OMITTED and NEW, the same-event step, and never says which telling is earlier', () => {
    const text = loadStagePrompt('align').template;
    expect(text).toContain('ONLY_A: In telling A, not in telling B. Only counted when telling B covered that part of the story; otherwise it is coded NOT_COVERED and left out of the rates');
    expect(text).toContain('ONLY_B: In telling B, not in telling A, under the same coverage rule');
    for (const w of ['same_event', 'yes', 'no', 'unclear', 'event_quote_a', 'event_quote_b']) expect(text).toContain(w);
    expect(text).not.toMatch(/\b(earlier|later|BACKSTORY)\b|NDE or/);
    expect(text).not.toMatch(/\bOMITTED\b|\bNEW\b/);
  });
  it('segment is told the experiencer name comes first in the message', () => {
    expect(loadStagePrompt('segment').template).toMatch(/starts with the experiencer's name/);
  });
  it('extract carries the §6e rows for MEANING, CERTAINTY and TEMPLATE_TERM, and says SET_PIECE is by code', () => {
    const rows = section('### 6e. Telling-level codes for meaning');
    const text = loadStagePrompt('extract').template;
    for (const row of rows.filter((r) => !r.startsWith('| `SET_PIECE`'))) expect(text, row).toContain(asPromptLine(row));
    expect(text).toMatch(/SET_PIECE/);
    expect(text).toMatch(/do not code it|by code|not by AI/i);
  });
  it('extract carries the §6a definition of a detail', () => {
    expect(loadStagePrompt('extract').template).toContain('one piece of information');
    expect(loadStagePrompt('extract').template).toMatch(/verbatim quote/i);
  });
});

describe('schemas', () => {
  const ok = {
    segment: { narrated_reading: false, target_person_confident: true, segments: [{ speaker: 'EXPERIENCER', segment_type: 'NDE', event_id: null, start_quote: 'a b c d e', end_quote: 'f g h i j' }] },
    extract: { details: [{ segment_seq: 0, origin: 'VOLUNTEERED', detail_text: 'x', quote: 'a b c d e' }], telling_codes: [] },
    align: { same_event: 'yes', event_quote_a: 'a b c d e', event_quote_b: 'a b c d e', alignments: [{ a_id: 'A1', b_id: 'B1', story_part: 'x', covered: true, change_code: 'CONSISTENT', similar_subtype: null, quote_a: 'a b c d e', quote_b: 'a b c d e' }] },
  } as const;
  it.each(Object.keys(ok) as Array<keyof typeof ok>)('%s: a good document validates, a missing key, extra key and wrong enum do not', (name) => {
    const schema = loadStagePrompt(name).schema as JsonSchema;
    expect(validateSchema(schema, ok[name])).toEqual([]);
    const top = Object.keys(ok[name])[0];
    const { [top]: _drop, ...missing } = ok[name] as Record<string, unknown>;
    expect(validateSchema(schema, missing).length).toBeGreaterThan(0);
    expect(validateSchema(schema, { ...ok[name], surprise: 1 }).length).toBeGreaterThan(0);
    expect(validateSchema(schema, 'text')).not.toEqual([]);
  });
  it('no schema puts an enum beside a type list (the API rejects it: 400 "Enum value does not match declared type", 2026-12-08)', () => {
    const offenders: string[] = [];
    const walk = (n: unknown, at: string): void => {
      if (Array.isArray(n)) { n.forEach((v, i) => walk(v, `${at}/${i}`)); return; }
      if (n === null || typeof n !== 'object') return;
      const o = n as Record<string, unknown>;
      if (Array.isArray(o.enum) && Array.isArray(o.type)) offenders.push(at);
      for (const [k, v] of Object.entries(o)) walk(v, `${at}/${k}`);
    };
    for (const name of ['segment', 'extract', 'align'] as const) walk(loadStagePrompt(name).schema, name);
    expect(offenders).toEqual([]);
    const sub = { similar_subtype: null };
    const item = (loadStagePrompt('align').schema as any).properties.alignments.items.properties.similar_subtype;
    expect(validateSchema(item, sub.similar_subtype)).toEqual([]);
    expect(validateSchema(item, 'MORE_SPECIFIC')).toEqual([]);
    expect(validateSchema(item, 'BIGGER')).not.toEqual([]);
  });
  it('enums match the protocol codes', () => {
    const seg = JSON.stringify(loadStagePrompt('segment').schema);
    for (const c of ['NDE', 'BACKSTORY', 'AFTER', 'OTHER', 'EXPERIENCER', 'INTERVIEWER']) expect(seg).toContain(`"${c}"`);
    const al = JSON.stringify(loadStagePrompt('align').schema);
    for (const c of ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'ONLY_A', 'ONLY_B', 'OTHER', 'NOT_COVERED', 'MORE_SPECIFIC', 'LESS_SPECIFIC', 'OTHER_SHIFT', 'yes', 'no', 'unclear']) expect(al).toContain(`"${c}"`);
    expect(al).not.toContain('"OMITTED"');
    const ex = JSON.stringify(loadStagePrompt('extract').schema);
    for (const c of ['VOLUNTEERED', 'SPECIFIC_Q', 'INTERVIEWER', 'UNCLEAR', 'MEANING', 'CERTAINTY', 'TEMPLATE_TERM']) expect(ex).toContain(`"${c}"`);
    expect(ex).not.toContain('"SET_PIECE"');           // the model never codes it
  });
});

describe('rt_prompts registration (rt_prompts shape, append-only, never edited in place)', () => {
  it('inserts once, is idempotent, and its row fits the table constraints', async () => {
    const f = fakeDb({ rt_prompts: [] }, { validate: checkRow });
    const db = f.db;
    const p = loadStagePrompt('segment');
    expect(await ensureStagePrompt(db, p)).toBe('inserted');
    expect(await ensureStagePrompt(db, p)).toBe('present');
    expect(f.tables.rt_prompts).toHaveLength(1);
    expect(f.ops.filter((o) => o.op === 'insert')).toHaveLength(1);
    const row = promptRow(p);
    expect(row).toMatchObject({ sha256: p.sha256, name: 'segment', version: 'v1' });
    expect(createHash('sha256').update(row.template).digest('hex')).toMatch(/^[0-9a-f]{64}$/);
  });
  it('refuses to register a different hash under the same name and version', async () => {
    const db = fakeDb({ rt_prompts: [{ sha256: 'f'.repeat(64), name: 'segment', version: 'v1', template: 'old', output_schema: {} }] }, { validate: checkRow }).db;
    await expect(ensureStagePrompt(db, loadStagePrompt('segment'))).rejects.toThrow(/never edited in place/);
  });
});
