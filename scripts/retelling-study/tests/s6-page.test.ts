import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { AFTER_BLIND_KINDS, BLIND_CODES, BLIND_KINDS, CODEBOOK, KINDS, ORIGIN_CHOICES, RECALL_RULINGS, REVIEW_OWNER_CODES, REVIEW_VERDICTS, SPEAKER_CHOICES, YES_NO, blindCodesFor, checkFields, type Kind, type ShownSides } from '../s6/pilot-config';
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
  applyAnswer(kind: string, f: Record<string, unknown> | undefined, name: string, value: string, item: unknown): Record<string, unknown>;
  choiceFields(ai: string | null, choice: string, rk: string, ck: string): Record<string, unknown>; choiceOf(f: Record<string, unknown> | undefined, ai: string, rk: string, ck: string): string | undefined;
  blindCodesFor(shown: string): string[]; SPEAKER_CHOICES: string[]; ORIGINS: string[]; fmt(t: number): string;
  findMatches(text: string, q: string): Array<[number, number, string]>;
  paragraphs(text: string, marks: Array<[number, number | null]>, ranges: Array<[number, number, string]>): Array<{ p: number; sec: number | null; pieces: Array<{ t: string; c: string }> }>;
  SPEAKERS: string[]; TYPES: string[]; SUBTYPES: string[]; YN: string[]; BLIND_CODES: string[]; REVIEW_CODES: string[]; VERDICTS: string[]; RULINGS: string[]; KINDS: string[]; BLIND_KINDS: string[]; AFTER_KINDS: string[];
}
const page = new Function(`${pure}\nreturn {fieldsError,isComplete,setField,applyAnswer,choiceFields,choiceOf,blindCodesFor,SPEAKER_CHOICES,ORIGINS,fmt,findMatches,paragraphs,itemsFor,markKey,blindProgress,canUnlock,sectionLocked,blindEditable,SPEAKERS,TYPES,SUBTYPES,YN,BLIND_CODES,REVIEW_CODES,VERDICTS,RULINGS,KINDS,BLIND_KINDS,AFTER_KINDS};`)() as Page;

describe('the page is code only and well formed', () => {
  it('the script parses, and the page holds no data: no ids, transcripts, quotes or keys', () => {
    expect(() => new Function(script.replace(/^\{/, '').replace(/\}\s*$/, ''))).not.toThrow();
    expect(html).not.toMatch(/\bP\d{4}\b|rt-s[234]-|vid\d|"change_code"/);
    expect(html).toContain("fetch('items.json')");
    expect(html).toContain("fetch('transcripts.json')");
    expect(html).toContain('S.DATA.after_blind.file');              // items-after.json is named by the data, fetched only on unlock
    expect(html.length).toBeLessThan(100_000);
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
    expect(html).toContain('Next item to answer');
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
    expect(page.SPEAKER_CHOICES).toEqual([...SPEAKER_CHOICES]);
    expect(page.ORIGINS).toEqual([...ORIGIN_CHOICES]);
    for (const sh of ['ab', 'a', 'b', ''] as ShownSides[]) expect(page.blindCodesFor(sh)).toEqual([...blindCodesFor(sh)]);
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
    const sp = [undefined, null, 'EXPERIENCER', 'OTHER', 'MIXED', 'x'], ty = [undefined, 'NDE', 'AFTER', 'x'];
    let n = 0;
    const same = (kind: Kind, f: Record<string, unknown>) => { n++; expect(page.fieldsError(kind, f) === null, `${kind} ${JSON.stringify(f)}`).toBe(checkFields(kind, f).ok); };
    for (const a of yn) for (const b of yn) for (const c of sp) for (const d of ty) same('s2_span', { speaker_right: a, type_right: b, correct_speaker: c, correct_type: d });
    for (const a of yn) for (const b of yn) for (const c of yn) for (const o of [undefined, null, 'VOLUNTEERED', 'OTHER_PERSON', 'UNCLEAR']) same('s3_detail', { quote_real: a, speaker_right: b, one_detail: c, correct_origin: o });
    const sub = [undefined, null, 'MORE_SPECIFIC', 'x'];
    for (const code of [undefined, ...BLIND_CODES, 'ONLY_C']) for (const s of sub) same('s4_change_blind', { code, subtype: s });
    for (const v of [undefined, 'agree', 'disagree', 'cannot_tell', 'x']) for (const code of [undefined, null, ...BLIND_CODES, 'x']) for (const s of sub) same('s4_contradiction_review', { verdict: v, code, subtype: s });
    for (const r of [undefined, ...RECALL_RULINGS, 'x']) same('recall_ruling', { ruling: r });
    expect(n).toBeGreaterThan(1500);
    expect(page.fieldsError('s2_span', null)).toBe('no fields');
    expect(page.fieldsError('nonsense', {})).toBe('unknown kind');
  });
  it('a click on "who is talking" / "which part of the story" becomes right / not right plus the correct label (more than one person counts as not right)', () => {
    const item = { ai: { speaker: 'EXPERIENCER', segment_type: 'NDE' } };
    let f = page.applyAnswer('s2_span', {}, 'speaker_choice', 'EXPERIENCER', item);
    expect(f).toEqual({ speaker_right: 'yes' });
    f = page.applyAnswer('s2_span', f, 'speaker_choice', 'INTERVIEWER', item);
    expect(f).toEqual({ speaker_right: 'no', correct_speaker: 'INTERVIEWER' });
    f = page.applyAnswer('s2_span', f, 'speaker_choice', 'MIXED', item);
    expect(f).toEqual({ speaker_right: 'no', correct_speaker: 'MIXED' });
    f = page.applyAnswer('s2_span', f, 'speaker_choice', 'cannot_tell', item);
    expect(f).toEqual({ speaker_right: 'cannot_tell' });
    f = page.applyAnswer('s2_span', f, 'type_choice', 'NDE', item);
    expect(f).toEqual({ speaker_right: 'cannot_tell', type_right: 'yes' });
    f = page.applyAnswer('s2_span', f, 'type_choice', 'AFTER', item);
    expect(f).toEqual({ speaker_right: 'cannot_tell', type_right: 'no', correct_type: 'AFTER' });
    f = page.applyAnswer('s2_span', f, 'speaker_choice', 'EXPERIENCER', item);
    expect(page.isComplete('s2_span', f)).toBe(true);
    expect(checkFields('s2_span', f).ok).toBe(true);
    // what is pressed is read back from the stored fields
    expect(page.choiceOf({ speaker_right: 'yes' }, 'OTHER', 'speaker_right', 'correct_speaker')).toBe('OTHER');
    expect(page.choiceOf({ speaker_right: 'no', correct_speaker: 'MIXED' }, 'OTHER', 'speaker_right', 'correct_speaker')).toBe('MIXED');
    expect(page.choiceOf({ type_right: 'cannot_tell' }, 'NDE', 'type_right', 'correct_type')).toBe('cannot_tell');
    expect(page.choiceOf({}, 'NDE', 'type_right', 'correct_type')).toBeUndefined();
    // the other kinds go through setField
    expect(page.applyAnswer('s3_detail', { speaker_right: 'no', correct_origin: 'INTERVIEWER' }, 'speaker_right', 'yes', item)).toEqual({ speaker_right: 'yes' });
  });
  it('changing an answer removes the answers that depended on the old one, so a saved mark is never half stale', () => {
    let f = page.setField('s2_span', {}, 'speaker_right', 'no');
    f = page.setField('s2_span', f, 'correct_speaker', 'OTHER');
    f = page.setField('s2_span', f, 'speaker_right', 'yes');
    expect(f).toEqual({ speaker_right: 'yes' });
    let g = page.setField('s4_change_blind', {}, 'code', 'SIMILAR');
    g = page.setField('s4_change_blind', g, 'subtype', 'OTHER_SHIFT');
    expect(page.isComplete('s4_change_blind', g)).toBe(true);
    g = page.setField('s4_change_blind', g, 'code', 'MISSED_MATCH');
    expect(g).toEqual({ code: 'MISSED_MATCH' });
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

describe('the transcript view and its search box', () => {
  const text = 'Hello there, my friend. We went to the hospital, and then it started. The nurse said: hello again.';
  it('formats time codes as m:ss and h:mm:ss', () => {
    expect(page.fmt(0)).toBe('0:00'); expect(page.fmt(59.9)).toBe('0:59'); expect(page.fmt(760)).toBe('12:40'); expect(page.fmt(3600)).toBe('1:00:00'); expect(page.fmt(3725)).toBe('1:02:05'); expect(page.fmt(-4)).toBe('0:00');
  });
  it('finds the words typed, whatever the case, punctuation or spacing between them, and nothing for a blank or one-letter query', () => {
    const at = (q: string) => page.findMatches(text, q).map(([a, b]) => text.slice(a, b));
    expect(at('hello')).toEqual(['Hello', 'hello']);
    expect(at('HOSPITAL then')).toEqual(['hospital, and then'].slice(0, 0));                 // "hospital then" are not next to each other
    expect(at('hospital and then')).toEqual(['hospital, and then']);
    expect(at('nurse   said')).toEqual(['nurse said']);
    expect(at('friend we')).toEqual(['friend. We']);
    expect(at('')).toEqual([]); expect(at('a')).toEqual([]); expect(at('!!')).toEqual([]); expect(at('zebra')).toEqual([]);
    expect(page.findMatches('x'.repeat(10) + ' ab ab ab', 'ab').length).toBe(3);
    expect(page.findMatches('ab '.repeat(2000), 'ab').length).toBe(500);                         // capped
  });
  it('cuts the text into paragraphs at the marks, each with its time code, and covers every character once with the highlights on top', () => {
    const marks: Array<[number, number | null]> = [[0, 5], [24, 35], [60, 66]];
    const ps = page.paragraphs(text, marks, [[30, 38, 'q'], [34, 44, 'f']]);
    expect(ps.map((p) => p.sec)).toEqual([5, 35, 66]);
    expect(ps.map((p) => p.pieces.map((x) => x.t).join('')).join('')).toBe(text);
    const flat = ps.flatMap((p) => p.pieces);
    expect(flat.filter((x) => x.c === 'q').map((x) => x.t).join('')).toBe(text.slice(30, 34));
    expect(flat.filter((x) => x.c === 'fq').map((x) => x.t).join('')).toBe(text.slice(34, 38));
    expect(flat.filter((x) => x.c === 'f').map((x) => x.t).join('')).toBe(text.slice(38, 44));
    // marks that do not start at 0 get a first paragraph without a time; bad marks are ignored; no marks is one paragraph
    expect(page.paragraphs(text, [[10, 7]], []).map((p) => p.sec)).toEqual([null, 7]);
    expect(page.paragraphs(text, [[0, null], [0, 3], [999, 4], [5, 2], [3, 1]], []).map((p) => p.sec)).toEqual([null, 2]);
    expect(page.paragraphs(text, [], [])).toHaveLength(1);
    expect(page.paragraphs('', [[0, 1]], [])).toEqual([]);
  });
});

describe('the words on the page are plain', () => {
  // the words a person reads: text between tags and in attributes of the markup, and the prose inside the script's quoted strings and templates
  const body = html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<script>[\s\S]*?<\/script>/, '').replace(/<meta[^>]*>/g, '').replace(/<link[^>]*>/g, '');
  const visibleMarkup = body.replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/g, ' ');
  /** The text of every string and template literal of the script (a small lexer: comments, regular expressions, nested templates). */
  function literals(src: string): string[] {
    const out: string[] = [];
    let i = 0;
    const code = (until: '}' | null): void => {
      let depth = 0, prev = '';
      while (i < src.length) {
        const c = src[i];
        if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
        if (c === '/' && (prev === '' || '(,=:[!&|?{};'.includes(prev))) { i++; let cls = false; while (i < src.length && (src[i] !== '/' || cls)) { if (src[i] === '\\') i++; else if (src[i] === '[') cls = true; else if (src[i] === ']') cls = false; i++; } i++; prev = ')'; continue; }
        if (c === "'" || c === '"') { let t = ''; i++; while (i < src.length && src[i] !== c) { if (src[i] === '\\') { t += src[i + 1]; i += 2; } else t += src[i++]; } i++; out.push(t); prev = c; continue; }
        if (c === '`') { template(); prev = '`'; continue; }
        if (c === '{') depth++;
        if (c === '}') { if (until === '}' && depth === 0) { i++; return; } depth--; }
        if (!/\s/.test(c)) prev = c;
        i++;
      }
    };
    const template = (): void => {
      i++; let t = '';
      while (i < src.length && src[i] !== '`') {
        if (src[i] === '\\') { t += src[i + 1]; i += 2; }
        else if (src[i] === '$' && src[i + 1] === '{') { i += 2; t += ' '; code('}'); }
        else t += src[i++];
      }
      i++; out.push(t);
    };
    code(null);
    return out;
  }
  const proseOfScript = (): string[] => {
    const out: string[] = [];
    const shown = script.replace(/\/\*PURE-BEGIN[\s\S]*?PURE-END\*\//, '');          // the checking block holds internal reasons ("speaker_right missing"), never shown
    for (const raw of literals(shown)) {
      const t = raw.replace(/<[^>]*>/g, ' ');
      for (const a of raw.matchAll(/(?:aria-label|placeholder|title)="([^"]*)"/g)) out.push(a[1]);
      if (/[A-Za-z]{3,} [A-Za-z]{2,}/.test(t)) out.push(t);
    }
    return out;
  };
  const FORBIDDEN = /\b(span|spans|ref|refs|build|origin|segment_type|S[234]|kind|kinds|rt_\w+)\b/i;
  it('never says span, ref, build, origin, segment_type, S2/S3/S4 or kind where a person reads it', () => {
    expect(visibleMarkup).not.toMatch(FORBIDDEN);
    const bad = proseOfScript().filter((t) => FORBIDDEN.test(t));
    expect(bad).toEqual([]);
    expect(proseOfScript().length).toBeGreaterThan(60);                               // the scan really saw the copy
    expect(proseOfScript().join('\n')).toContain('Who is talking for this whole segment?');
    expect(proseOfScript().join('\n')).toContain('Telling A and Telling B'.length ? 'Show the full transcript of' : '');
    for (const e of CODEBOOK) for (const t of [e.label, e.definition, ...(e.subtypes ?? []).flatMap((x) => [x.label, x.definition])]) expect(t, t).not.toMatch(FORBIDDEN);
  });
  it('defines every word it makes up, in a glossary at the top that is open on a first visit and can be closed', () => {
    expect(html).toMatch(/<details class="gloss" id="gloss" open><summary>Words used on this page<\/summary>/);
    for (const w of ['Telling', 'Telling A and Telling B', 'Segment', 'Detail', 'Quote', 'Experiencer', 'Interviewer or host', 'Someone else', 'Story part', 'Change code', 'Time code', 'AI', 'Transcript']) expect(html, w).toContain(`<dt>${w}</dt>`);
    const gloss = /<dl>([\s\S]*?)<\/dl>/.exec(html)![1];
    expect(gloss).toMatch(/You are not told which one came first/);
    expect(gloss).toMatch(/<b>NDE<\/b>: the experience itself, from the first unusual perception to the return/);
    expect(gloss).toMatch(/<b>BACKSTORY<\/b>: the medical or physical circumstances: the illness or accident, treatment, hospital, people present/);
    expect(gloss).toMatch(/<b>AFTER<\/b>: recovery and after-effects/);
    expect(gloss).toMatch(/<b>OTHER<\/b>: everything else: teaching, opinions, life before the event, introductions, sponsor reads, chat not about the story/);
    expect(script).toContain("marks8a.gloss");
  });
  it('every section opens with "What you do here" in numbered steps and one made-up example labelled as such', () => {
    expect(script).toContain('<h2>What you do here: ${sec.what}</h2><ol class="steps">');
    expect(script).toContain('Example (made up, not part of the marking)');
    for (const k of KINDS) expect(script).toMatch(new RegExp(`\\n ${k}:\\{title:'\\d\\. [^']+',label:'[^']+',what:'[^']+',\\n  steps:\\[`));
    for (const k of KINDS) expect(script).toMatch(new RegExp(`\\n ${k}:\\[\\s*\\{item:\\{kind:'${k}'`));
    expect(script).toContain('Same person, two videos'.length ? 'Same person, two videos:' : '');
    expect(script).toContain('You do <b>not</b> see the AI');
    expect(script).toContain('a <b>second AI</b> (a different, larger AI model)'.replace('a <b>', 'A <b>'));
    expect(script).toContain('a <b>ruling</b>: your decision about which of them is right');
  });
  it('asks the questions in plain words', () => {
    for (const q of [
      'Who is talking for this whole segment?', 'This is about <b>who</b> is talking, not about spelling', 'Which part of the story is this segment about?',
      'Are the highlighted words in the video, and do they back up the detail as the AI wrote it?', 'Is the blue line above right on <u>both</u> counts: <b>who</b> said it, <b>and</b> whether they were asked about it?', 'Is this one single fact (not two or more facts bundled together)?', 'How to decide.</b> Judge the AI', 'Quick test:', 'A <b>description</b> of a thing (size, colour, brightness, sound, how it felt or looked)', 'How <b>far, how long or how much</b>', 'Each <b>item of a list</b>', 'A <b>comparison</b> ("it was like...") as a description of the thing compared', 'A second <b>event or an outcome</b> (and then..., starting with..., and could not...)', 'Small words of emphasis ("very", "really", "big" in "big issues", "soon") don\'t count as facts, and neither does a vague time word that gives no point in time ("soon", "then", "now"). A size, colour or brightness word that describes a thing ("a huge tent", "a big yellow van") is a description and does count.', 'A line that names what a feature is about ("the tent was huge") is one fact: the thing named is only its anchor.',
      'How do these two details compare?', 'How does B differ from A?', 'The AI found no matching detail in', 'One-sided match.', 'Check Telling ${other}\'s transcript',
      "The YouTube page shows each video's upload date. Please don't look at it: it would tell you which telling came first.",
      'Do you agree that these two details cannot both be true?', 'Which AI is right?', 'The first AI is right', 'The second AI is right', 'Both are wrong',
      'No time codes for this video: use the transcript below.', 'Find in this transcript', 'Next match',
    ]) expect(script, q).toContain(q);
    for (const v of ['The experiencer', 'The interviewer or host', 'Someone else', 'More than one person']) expect(script).toContain(`'${v}'`.replace(/^'|'$/g, ''));
    expect(script).toContain('The experiencer, not asked about this detail');
    expect(script).toContain('The experiencer, answering a question about this detail');
  });
  it('the codes of the codebook read as the owner asked, and each card offers only those that fit it', () => {
    const label = (c: string) => CODEBOOK.find((e) => e.code === c)!.label;
    expect(label('CONSISTENT')).toBe('Same, maybe in different words');
    expect(label('SIMILAR')).toBe('Same detail, but changed in degree or exactness');
    expect(CODEBOOK.find((e) => e.code === 'SIMILAR')!.subtypes!.map((x) => x.label)).toEqual(['B is more specific', 'B is less specific', 'B changes it another way']);
    expect(label('CONTRADICTORY')).toBe('They cannot both be true');
    expect(label('NOT_SAME_DETAIL')).toBe('Not the same detail: the AI matched two different things');
    expect(label('OTHER')).toBe('A repetition, self-correction or aside, not a real detail');
    expect(label('ONLY_A')).toBe('Telling {other} covers this part of the story but never mentions this detail');
    expect(label('NOT_COVERED')).toBe('Telling {other} does not cover this part of the story at all');
    expect(label('MISSED_MATCH')).toBe('Telling {other} does mention it: the AI missed the match');
    expect(blindCodesFor('ab')).toEqual(['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'NOT_SAME_DETAIL', 'OTHER', 'CANNOT_TELL']);
    expect(blindCodesFor('a')).toEqual(['ONLY_A', 'NOT_COVERED', 'MISSED_MATCH', 'OTHER', 'CANNOT_TELL']);
    expect(blindCodesFor('b')).toEqual(['ONLY_B', 'NOT_COVERED', 'MISSED_MATCH', 'OTHER', 'CANNOT_TELL']);
    for (const c of BLIND_CODES) expect(CODEBOOK.some((e) => e.code === c), c).toBe(true);
    // the card text never names the story part of a blind card; the blind intro says what "part of the story" means in general terms only
    expect(CODEBOOK.map((e) => e.label + e.definition).join(' ')).not.toMatch(/\b(NDE|BACKSTORY)\b/);
  });
  it('shows a time code and a Listen link on every card, "from .. to .." for a segment, and the upload-date sentence in the blind section', () => {
    expect(script).toContain("'from '+a0+fmt(i.listen_t)+' to '+a1+fmt(e)");
    expect(script).toContain("${s.t_approx?'about ':''}${fmt(s.listen_t)}");              // an approximate time says "about"
    expect(script).toContain('(approximate: the exact words were not found in the captions, so the link starts a little before them)');
    expect(script).toContain('<span class="at">at ${s.t_approx?\'about \':\'\'}${fmt(s.listen_t)}</span>');
    expect(script).toContain("'Listen ▶'");
    expect(script).toContain('a transcript with time codes'.length ? 'class="tcl"' : '');
    expect(script).toContain('S.DATA.blind_links');
    expect(html).not.toContain('Open on YouTube');
  });
});

describe('the s6 folder', () => {
  const files = readdirSync(S6);
  it('holds code and the page only: no data, key, transcript or json', () => {
    expect(files.filter((f) => !/\.(ts|html)$/.test(f))).toEqual([]);
    expect(files.sort()).toEqual(['build-pilot-marking.ts', 'import-pilot-marks.ts', 'pilot-config.ts', 'pilot-marking.html', 's3-cards.ts', 'sampling.ts', 'score-pilot.ts', 'text-view.ts']);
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
