import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { ELEMENTS as ELEMENTS_SETTINGS } from '../lib/config';
import { loadStagePrompt } from '../lib/rt-prompts';
import { CAUSES, ELEMENT_CODES, ELEMENTS, NDE_ELEMENT_CODES, buildPromptText, buildSchema, codesOfGroup, groupOf } from '../el/checklist';
import { committedMatches, generatedFiles, main as buildPromptMain, writePromptFiles } from '../el/build-prompt';

const DESIGN = readFileSync(path.join(__dirname, '..', '..', '..', 'research', 'retelling-study', 'ELEMENTS-DESIGN.md'), 'utf8');
const BANNED = /credible|embellish|inconsistent witness/i;

describe('the checklist constant', () => {
  it('has the design groups: G01-G16, X01-X13, D01-D04, F01-F04', () => {
    expect(ELEMENT_CODES).toHaveLength(37);
    expect(new Set(ELEMENT_CODES).size).toBe(37);
    expect(codesOfGroup('greyson')).toEqual(Array.from({ length: 16 }, (_, i) => `G${String(i + 1).padStart(2, '0')}`));
    expect(codesOfGroup('other')).toHaveLength(13);
    expect(codesOfGroup('distressing')).toHaveLength(4);
    expect(codesOfGroup('frame')).toEqual(['F01', 'F02', 'F03', 'F04']);
    expect(NDE_ELEMENT_CODES).toHaveLength(33);
    expect(groupOf('X09')).toBe('other');
    expect(() => groupOf('Z99')).toThrow();
  });
  it('matches the code and the name of every row of the design document section 2', () => {
    const rows = DESIGN.split('\n').map((l) => /^\| ([GXDF][0-9]{2}) \| ([^|]+) \|/.exec(l)).filter((m): m is RegExpExecArray => m !== null);
    expect(rows.map((m) => m[1])).toEqual([...ELEMENT_CODES]);
    for (const m of rows) expect(ELEMENTS.find((e) => e.code === m[1])!.label, m[1]).toBe(m[2].trim());
  });
});

describe('the generated prompt and schema', () => {
  const text = buildPromptText();
  it('are exactly the committed files (regenerate with a NEW version when the checklist changes)', () => {
    const g = generatedFiles();
    expect(ELEMENTS_SETTINGS.promptVersion).toBe('v2');
    expect(readFileSync(path.join(__dirname, '..', 'prompts', 'elements-v2.md'), 'utf8')).toBe(g.md);
    expect(readFileSync(path.join(__dirname, '..', 'prompts', 'elements-v2.schema.json'), 'utf8')).toBe(g.schema);
    expect(committedMatches('v2')).toBe(true);
  });
  it('keeps v1 (the pilots that ran on it) unchanged beside v2, with the same schema', () => {
    const dir = path.join(__dirname, '..', 'prompts');
    const v1 = readFileSync(path.join(dir, 'elements-v1.md'), 'utf8');
    expect(v1).not.toBe(buildPromptText());
    expect(v1).toContain('copied character for character');
    expect(readFileSync(path.join(dir, 'elements-v1.schema.json'), 'utf8')).toBe(readFileSync(path.join(dir, 'elements-v2.schema.json'), 'utf8'));
  });
  it('v2 carries the pilot fixes: fillers copied, during-the-experience rule, cause order, confirmed host statement, more than one experience', () => {
    expect(text).toMatch(/including fillers and repeats/);
    expect(text).toMatch(/during the experience itself/);
    expect(text).toMatch(/in this order: suicide attempt, childbirth, surgery or anaesthesia, drowning, accident, cardiac arrest, illness, other/);
    expect(text).toMatch(/the experiencer confirms it/);
    expect(text).toMatch(/more than one near-death experience/);
    expect(text).not.toMatch(/\b(CRITICAL|MUST|NEVER|EXPECTED)\b/);
  });
  it('names every item once as a code, has no placeholder, no banned word, no model id', () => {
    for (const code of ELEMENT_CODES) expect(text.match(new RegExp(`\\b${code}\\b`, 'g'))!.length, code).toBeGreaterThanOrEqual(1);
    expect(text).not.toMatch(/\{\{|\}\}/);
    expect(text).not.toMatch(BANNED);
    expect(text).not.toMatch(/claude-|\b(haiku|sonnet|opus)\b/i);
    for (const c of CAUSES) expect(text).toContain(c);
  });
  it('loads like the other stage prompts and the schema lists every code', () => {
    const p = loadStagePrompt(ELEMENTS_SETTINGS.promptName, ELEMENTS_SETTINGS.promptVersion);
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p.system).toBe(p.template);
    expect(JSON.stringify(p.schema)).toBe(JSON.stringify(buildSchema()));
    for (const code of ELEMENT_CODES) expect(JSON.stringify(p.schema)).toContain(code);
  });
});

describe('build-prompt never edits a prompt in place', () => {
  it('writes a new version, is idempotent, and refuses to overwrite a different file', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rt-el-prompts-'));
    expect(writePromptFiles('v7', dir)).toBe('written');
    expect(writePromptFiles('v7', dir)).toBe('unchanged');
    expect(committedMatches('v7', dir)).toBe(true);
    writeFileSync(path.join(dir, 'elements-v7.md'), 'edited by hand');
    expect(() => writePromptFiles('v7', dir)).toThrow(/never edited in place/);
    expect(committedMatches('v7', dir)).toBe(false);
    expect(() => writePromptFiles('7', dir)).toThrow(/invalid prompt version/);
  });
  it('--check reports and fails for out-of-date files', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rt-el-prompts-'));
    const logs: string[] = [];
    await expect(buildPromptMain(['--check', '--version', 'v3'], { dir, log: (l) => logs.push(l) })).rejects.toThrow(/out of date/);
    await buildPromptMain(['--version', 'v3'], { dir, log: (l) => logs.push(l) });
    await buildPromptMain(['--check', '--version', 'v3'], { dir, log: (l) => logs.push(l) });
    expect(logs.at(-1)).toMatch(/equal what el\/checklist.ts generates/);
  });
});
