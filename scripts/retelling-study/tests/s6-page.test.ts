import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { AFTER_BLIND_KINDS, BLIND_CODES, BLIND_KINDS, KINDS, RECALL_RULINGS, REVIEW_OWNER_CODES, REVIEW_VERDICTS, YES_NO, checkFields, type Kind } from '../s6/pilot-config';
import { SEGMENT_SPEAKERS, SEGMENT_TYPES } from '../s2/logic';
import { SIMILAR_SUBTYPES } from '../s4/logic';

const S6 = path.join(__dirname, '..', 's6');
const html = readFileSync(path.join(S6, 'pilot-marking.html'), 'utf8');
const script = /<script>\n([\s\S]*?)<\/script>/.exec(html)![1];
const pure = /\/\*PURE-BEGIN[^*]*\*\/([\s\S]*?)\/\*PURE-END\*\//.exec(script)![1];

interface Page {
  fieldsError(kind: string, f: unknown): string | null; isComplete(kind: string, f: unknown): boolean;
  setField(kind: string, f: Record<string, unknown> | undefined, name: string, value: string): Record<string, unknown>;
  itemsFor(items: Array<{ second_checker?: boolean }>, role: string): unknown[]; markKey(role: string, ref: string): string;
  blindProgress(items: unknown[], marks: Record<string, unknown>, role: string): { done: number; total: number };
  canUnlock(items: unknown[], marks: Record<string, unknown>, role: string): boolean;
  sectionLocked(kind: string, unlocked: boolean): boolean; blindEditable(kind: string, unlocked: boolean): boolean;
  SPEAKERS: string[]; TYPES: string[]; SUBTYPES: string[]; YN: string[]; BLIND_CODES: string[]; REVIEW_CODES: string[]; VERDICTS: string[]; RULINGS: string[]; KINDS: string[]; BLIND_KINDS: string[]; AFTER_KINDS: string[];
}
const page = new Function(`${pure}\nreturn {fieldsError,isComplete,setField,itemsFor,markKey,blindProgress,canUnlock,sectionLocked,blindEditable,SPEAKERS,TYPES,SUBTYPES,YN,BLIND_CODES,REVIEW_CODES,VERDICTS,RULINGS,KINDS,BLIND_KINDS,AFTER_KINDS};`)() as Page;

describe('the page is code only and well formed', () => {
  it('the script parses, and the page holds no data: no ids, transcripts, quotes or keys', () => {
    expect(() => new Function(script.replace(/^\{/, '').replace(/\}\s*$/, ''))).not.toThrow();
    expect(html).not.toMatch(/\bP\d{4}\b|rt-s[234]-|vid\d|"change_code"/);
    expect(html).toContain("fetch('items.json')");
    expect(html).toContain("fetch('transcripts.json')");
    expect(html).toContain('S.DATA.after_blind.file');              // items-after.json is named by the data, fetched only on unlock
    expect(html.length).toBeLessThan(60_000);
  });
  it('saves through the claude db and user capabilities with a local fallback and a copy backup; roles and a name field', () => {
    expect(html).toContain("window.claude?.use?.('db')");
    expect(html).toContain("window.claude?.use?.('user')");
    expect(html).toContain('localStorage');
    expect(html).toContain('id="copy"');
    expect(html).toContain('value="owner"');
    expect(html).toContain('value="second_checker"');
    expect(html).toContain('id="who"');
    expect(html).toContain('S.uid+\'__\'+docKey');                  // doc id = uid + '__' + role + '__' + ref
    expect(html).toContain("markKey(role.value,i.ref)");
    expect(html).toContain('Next unmarked');
  });
  it('is accessible and themed: 44px targets, focus outlines, light and dark, reduced motion, labelled controls', () => {
    expect(html).toMatch(/button\{[^}]*min-height:44px/);
    expect(html).toMatch(/select,input\[type=text\],textarea\{[^}]*min-height:44px/);
    expect(html).toContain(':focus-visible{outline:3px solid');
    expect(html).toContain('color-scheme:light dark');
    expect(html).toContain('light-dark(');
    expect(html).toContain('prefers-reduced-motion');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('role="tablist"');
    expect(html).toMatch(/aria-pressed/);
  });
  it('keeps the design-intent comment block', () => {
    expect(html).toMatch(/\/\* Design intent\./);
    expect(html).toMatch(/VOICE:[\s\S]*IDEA:[\s\S]*PICTURE:[\s\S]*COLOUR and TYPE:[\s\S]*LAYOUT:/);
  });
});

describe('the page logic equals the importer\'s checks', () => {
  it('uses the same vocabularies as pilot-config.ts', () => {
    expect(page.SPEAKERS).toEqual([...SEGMENT_SPEAKERS]);
    expect(page.TYPES).toEqual([...SEGMENT_TYPES]);
    expect(page.SUBTYPES).toEqual([...SIMILAR_SUBTYPES]);
    expect(page.YN).toEqual([...YES_NO]);
    expect(page.BLIND_CODES).toEqual([...BLIND_CODES]);
    expect(page.REVIEW_CODES).toEqual([...REVIEW_OWNER_CODES]);
    expect(page.VERDICTS).toEqual([...REVIEW_VERDICTS]);
    expect(page.RULINGS).toEqual([...RECALL_RULINGS]);
    expect(page.KINDS).toEqual([...KINDS]);
    expect(page.BLIND_KINDS).toEqual([...BLIND_KINDS]);
    expect(page.AFTER_KINDS).toEqual([...AFTER_BLIND_KINDS]);
  });
  it('agrees with checkFields on every combination of answers (including missing and bogus values)', () => {
    const yn = [undefined, 'yes', 'no', 'cannot_tell', 'maybe'];
    const sp = [undefined, null, 'EXPERIENCER', 'OTHER', 'x'], ty = [undefined, 'NDE', 'AFTER', 'x'];
    let n = 0;
    const same = (kind: Kind, f: Record<string, unknown>) => { n++; expect(page.fieldsError(kind, f) === null, `${kind} ${JSON.stringify(f)}`).toBe(checkFields(kind, f).ok); };
    for (const a of yn) for (const b of yn) for (const c of sp) for (const d of ty) same('s2_span', { speaker_right: a, type_right: b, correct_speaker: c, correct_type: d });
    for (const a of yn) for (const b of yn) for (const c of yn) same('s3_detail', { quote_real: a, speaker_right: b, one_detail: c });
    const sub = [undefined, null, 'MORE_SPECIFIC', 'x'];
    for (const code of [undefined, ...BLIND_CODES, 'ONLY_C']) for (const s of sub) same('s4_change_blind', { code, subtype: s });
    for (const v of [undefined, 'agree', 'disagree', 'cannot_tell', 'x']) for (const code of [undefined, null, ...BLIND_CODES, 'x']) for (const s of sub) same('s4_contradiction_review', { verdict: v, code, subtype: s });
    for (const r of [undefined, ...RECALL_RULINGS, 'x']) same('recall_ruling', { ruling: r });
    expect(n).toBeGreaterThan(900);
    expect(page.fieldsError('s2_span', null)).toBe('no fields');
    expect(page.fieldsError('nonsense', {})).toBe('unknown kind');
  });
  it('changing an answer removes the answers that depended on the old one, so a saved mark is never half stale', () => {
    let f = page.setField('s2_span', {}, 'speaker_right', 'no');
    f = page.setField('s2_span', f, 'correct_speaker', 'OTHER');
    f = page.setField('s2_span', f, 'speaker_right', 'yes');
    expect(f).toEqual({ speaker_right: 'yes' });
    let g = page.setField('s4_change_blind', {}, 'code', 'SIMILAR');
    g = page.setField('s4_change_blind', g, 'subtype', 'OTHER_SHIFT');
    expect(page.isComplete('s4_change_blind', g)).toBe(true);
    g = page.setField('s4_change_blind', g, 'code', 'ONLY_A');
    expect(g).toEqual({ code: 'ONLY_A' });
    expect(page.isComplete('s4_change_blind', g)).toBe(true);
    let h = page.setField('s4_contradiction_review', {}, 'verdict', 'disagree');
    h = page.setField('s4_contradiction_review', h, 'code', 'SIMILAR');
    h = page.setField('s4_contradiction_review', h, 'subtype', 'MORE_SPECIFIC');
    expect(page.isComplete('s4_contradiction_review', h)).toBe(true);
    h = page.setField('s4_contradiction_review', h, 'verdict', 'agree');
    expect(h).toEqual({ verdict: 'agree' });
    expect(page.isComplete('s4_contradiction_review', h)).toBe(true);
  });
});

describe('how the sections lock', () => {
  const item = (kind: string, ref: string, second = false) => ({ kind, ref, second_checker: second });
  const items = [item('s4_change_blind', 'b1', true), item('s4_change_blind', 'b2'), item('s4_change_blind', 'b3', true), item('s2_span', 's1')];
  const m = (role: string, ref: string, complete: boolean) => [page.markKey(role, ref), { complete }] as const;
  it('the sections that show AI answers are locked until unlocked, and cannot be unlocked before the marker\'s blind items are all answered', () => {
    expect(page.sectionLocked('s4_contradiction_review', false)).toBe(true);
    expect(page.sectionLocked('recall_ruling', false)).toBe(true);
    expect(page.sectionLocked('recall_ruling', true)).toBe(false);
    for (const k of ['s2_span', 's3_detail', 's4_change_blind']) expect(page.sectionLocked(k, false)).toBe(false);
    const none = {};
    expect(page.blindProgress(items, none, 'owner')).toEqual({ done: 0, total: 3 });
    expect(page.canUnlock(items, none, 'owner')).toBe(false);
    const two = Object.fromEntries([m('owner', 'b1', true), m('owner', 'b2', true), m('owner', 'b3', false)]);
    expect(page.canUnlock(items, two, 'owner')).toBe(false);                      // an unfinished draft does not count
    const all = Object.fromEntries([m('owner', 'b1', true), m('owner', 'b2', true), m('owner', 'b3', true)]);
    expect(page.canUnlock(items, all, 'owner')).toBe(true);
  });
  it('a second checker needs only the blind items given to them, and the other role\'s marks do not count', () => {
    expect(page.blindProgress(items, {}, 'second_checker')).toEqual({ done: 0, total: 2 });
    const marks = Object.fromEntries([m('owner', 'b1', true), m('owner', 'b3', true), m('second_checker', 'b1', true)]);
    expect(page.canUnlock(items, marks, 'second_checker')).toBe(false);
    expect(page.canUnlock(items, { ...marks, ...Object.fromEntries([m('second_checker', 'b3', true)]) }, 'second_checker')).toBe(true);
    expect(page.itemsFor(items, "second_checker")).toHaveLength(2);
  });
  it('after the unlock the blind answers are read-only; before it they can be changed', () => {
    expect(page.blindEditable('s4_change_blind', false)).toBe(true);
    expect(page.blindEditable('s4_change_blind', true)).toBe(false);
    expect(page.blindEditable('s2_span', true)).toBe(true);
    expect(page.blindEditable('recall_ruling', true)).toBe(true);
  });
});

describe('the s6 folder', () => {
  const files = readdirSync(S6);
  it('holds code and the page only: no data, key, transcript or json', () => {
    expect(files.filter((f) => !/\.(ts|html)$/.test(f))).toEqual([]);
    expect(files.sort()).toEqual(['build-pilot-marking.ts', 'import-pilot-marks.ts', 'pilot-config.ts', 'pilot-marking.html', 'sampling.ts', 'score-pilot.ts', 'text-view.ts']);
  });
  it('never uses the words the study avoids, in the code, the page or the tests', () => {
    const banned = [['cred', 'ible'], ['embel', 'lished'], ['inconsistent', ' witness']].map((p) => new RegExp(p.join(''), 'i'));
    const tests = readdirSync(path.join(__dirname)).filter((f) => f.startsWith('s6-'));
    for (const f of [...files.map((x) => path.join(S6, x)), ...tests.map((x) => path.join(__dirname, x))]) {
      const t = readFileSync(f, 'utf8');
      for (const re of banned) expect(re.test(t), `${path.basename(f)} ${re}`).toBe(false);
    }
  });
  it('never writes to the database except the one insert of the importer (through rtInsert); the build and the score only select', () => {
    for (const f of files.filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(path.join(S6, f), 'utf8');
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, f).not.toMatch(/\.(?:insert|update|upsert|delete|rpc)\s*\(|createClient\s*\(|rtUpdateRun|rtInsertReturning/);
      if (f !== 'import-pilot-marks.ts') expect(code, f).not.toMatch(/rtInsert/);
    }
    const imp = readFileSync(path.join(S6, 'import-pilot-marks.ts'), 'utf8');
    expect((imp.match(/await rtInsert\(/g) ?? []).length).toBe(1);
  });
  it('has no Anthropic client or API call', () => {
    for (const f of files.filter((x) => x.endsWith('.ts'))) expect(readFileSync(path.join(S6, f), 'utf8'), f).not.toMatch(/@anthropic-ai|createAnthropicClient|messages\.create|batches\./);
  });
  it('the files that hold data are under out/, which is gitignored', () => {
    const ignore = readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
    expect(ignore).toMatch(/^out\/$/m);
    expect(readFileSync(path.join(S6, 'build-pilot-marking.ts'), 'utf8')).toMatch(/PILOT_MARKING_DIR = path\.join\(RT_OUT_DIR, 'pilot-marking'\)/);
  });
});
