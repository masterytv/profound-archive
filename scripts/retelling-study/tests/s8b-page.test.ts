import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkFields, CODEBOOK, BLIND_CODES, REVIEW_OWNER_CODES, REVIEW_VERDICTS, blindCodesFor, ORIGIN_CHOICES, YES_NO, type ShownSides } from '../s6/pilot-config';
import { SEGMENT_SPEAKERS, SEGMENT_TYPES } from '../s2/logic';
import { SIMILAR_SUBTYPES } from '../s4/logic';
import { AFTER_BLIND_KINDS, AUDIT_ORIGIN_CHOICES, BLIND_KINDS, COLLECTION, KINDS, auditCheckFields } from '../s8b/audit-config';
import { buildAudit } from '../s8b/build-audit';
import { RUNS, makeFullWorld } from './s8b-world';

const S8B = path.join(__dirname, '..', 's8b');
const html = readFileSync(path.join(S8B, 'audit-marking.html'), 'utf8');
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
  blindCodesFor(shown: string): string[]; ORIGINS: string[]; fmt(t: number): string;
  findMatches(text: string, q: string): Array<[number, number, string]>;
  SPEAKERS: string[]; TYPES: string[]; SUBTYPES: string[]; YN: string[]; BLIND_CODES: string[]; REVIEW_CODES: string[]; VERDICTS: string[]; KINDS: string[]; BLIND_KINDS: string[]; AFTER_KINDS: string[];
}
const page = new Function(`${pure}\nreturn {fieldsError,isComplete,setField,applyAnswer,choiceFields,choiceOf,blindCodesFor,ORIGINS,fmt,findMatches,itemsFor,markKey,blindProgress,canUnlock,sectionLocked,blindEditable,SPEAKERS,TYPES,SUBTYPES,YN,BLIND_CODES,REVIEW_CODES,VERDICTS,KINDS,BLIND_KINDS,AFTER_KINDS};`)() as Page;

describe('the page is code only and well formed', () => {
  it('the script parses, and the page holds no data: no ids, transcripts, quotes or keys', () => {
    expect(() => new Function(script.replace(/^\{/, '').replace(/\}\s*$/, ''))).not.toThrow();
    expect(html).not.toMatch(/\bP\d{4}\b|rt-s[234]-|vid\d|"change_code"|rt-audit8b/);
    expect(html).toContain("fetch('items.json')");
    expect(html).toContain("fetch('transcripts.json')");
    expect(html).toContain('S.DATA.after_blind.file');
    expect(html.length).toBeLessThan(100_000);
  });
  it('saves through the claude db and user capabilities (collection from the data, marks8b) with a local fallback and a copy backup; roles and a name field', () => {
    expect(COLLECTION).toBe('marks8b');
    expect(html).toContain("window.claude?.use?.('db')");
    expect(html).toContain("window.claude?.use?.('user')");
    expect(html).toContain('S.db.collection(S.DATA.collection)');
    expect(html).toContain('localStorage');
    expect(html).toContain('marks8b.');
    expect(html).not.toContain('marks8a');
    expect(html).toContain('id="copy"');
    expect(html).toContain('value="owner"');
    expect(html).toContain('value="second_checker"');
    expect(html).toContain('id="who"');
    expect(html).toContain('S.uid+\'__\'+docKey');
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
  it('uses the same vocabularies as the config', () => {
    expect(page.SPEAKERS).toEqual([...SEGMENT_SPEAKERS]);
    expect(page.ORIGINS).toEqual([...AUDIT_ORIGIN_CHOICES]);
    expect(AUDIT_ORIGIN_CHOICES).toEqual([...ORIGIN_CHOICES, 'MIXED']);
    for (const sh of ['ab', 'a', 'b', ''] as ShownSides[]) expect(page.blindCodesFor(sh)).toEqual([...blindCodesFor(sh)]);
    expect(page.TYPES).toEqual([...SEGMENT_TYPES]);
    expect(page.SUBTYPES).toEqual([...SIMILAR_SUBTYPES]);
    expect(page.YN).toEqual([...YES_NO]);
    expect(page.BLIND_CODES).toEqual([...BLIND_CODES]);
    expect(page.REVIEW_CODES).toEqual([...REVIEW_OWNER_CODES]);
    expect(page.VERDICTS).toEqual([...REVIEW_VERDICTS]);
    expect(page.KINDS).toEqual([...KINDS]);
    expect(page.BLIND_KINDS).toEqual([...BLIND_KINDS]);
    expect(page.AFTER_KINDS).toEqual([...AFTER_BLIND_KINDS]);
  });
  it('agrees with auditCheckFields on every combination of answers (including missing and bogus values)', () => {
    const yn = [undefined, 'yes', 'no', 'cannot_tell', 'maybe'];
    let n = 0;
    const same = (kind: string, f: Record<string, unknown>) => { n++; expect(page.fieldsError(kind, f) === null, `${kind} ${JSON.stringify(f)}`).toBe(auditCheckFields(kind, f).ok); };
    for (const a of yn) for (const b of yn) for (const c of yn) for (const o of [undefined, null, 'VOLUNTEERED', 'SPECIFIC_Q', 'INTERVIEWER', 'OTHER_PERSON', 'MIXED', 'UNCLEAR', 'EXPERIENCER']) same('audit_detail', { quote_real: a, speaker_right: b, one_detail: c, correct_origin: o });
    const sub = [undefined, null, 'MORE_SPECIFIC', 'x'];
    for (const code of [undefined, ...BLIND_CODES, 'ONLY_C']) for (const s of sub) same('audit_change', { code, subtype: s });
    for (const v of [undefined, 'agree', 'disagree', 'cannot_tell', 'x']) for (const code of [undefined, null, ...BLIND_CODES, 'x']) for (const s of sub) same('s4_contradiction_review', { verdict: v, code, subtype: s });
    expect(n).toBeGreaterThan(1000);
    expect(page.fieldsError('audit_detail', null)).toBe('no fields');
    expect(page.fieldsError('s2_span', { speaker_right: 'yes' })).toBe('unknown kind');          // the audit has no segment section and no recall rulings
    expect(page.fieldsError('recall_ruling', { ruling: 'recall_right' })).toBe('unknown kind');
    // the change codes and the review are exactly the pilot's checks
    for (const code of BLIND_CODES) for (const s of sub) expect(page.fieldsError('audit_change', { code, subtype: s }) === null).toBe(checkFields('s4_change_blind', { code, subtype: s }).ok);
  });
  it('"who is talking" on a detail card: the AI\'s own label is right; any other choice is a No with the correct label; more than one person is a No; can\'t tell is its own answer', () => {
    const item = { ai: { origin: 'VOLUNTEERED' } };
    let f = page.applyAnswer('audit_detail', {}, 'origin_choice', 'VOLUNTEERED', item);
    expect(f).toEqual({ speaker_right: 'yes' });
    f = page.applyAnswer('audit_detail', f, 'origin_choice', 'SPECIFIC_Q', item);
    expect(f).toEqual({ speaker_right: 'no', correct_origin: 'SPECIFIC_Q' });
    f = page.applyAnswer('audit_detail', f, 'origin_choice', 'MIXED', item);
    expect(f).toEqual({ speaker_right: 'no', correct_origin: 'MIXED' });
    f = page.applyAnswer('audit_detail', f, 'origin_choice', 'cannot_tell', item);
    expect(f).toEqual({ speaker_right: 'cannot_tell' });
    expect(page.applyAnswer('audit_detail', {}, 'origin_choice', 'INTERVIEWER', { ai: { origin: 'UNCLEAR' } })).toEqual({ speaker_right: 'no', correct_origin: 'INTERVIEWER' });
    for (const choice of [...AUDIT_ORIGIN_CHOICES, 'cannot_tell']) {
      const g = { quote_real: 'yes', one_detail: 'yes', ...page.applyAnswer('audit_detail', {}, 'origin_choice', choice, item) };
      expect(page.isComplete('audit_detail', g), choice).toBe(true);
      expect(auditCheckFields('audit_detail', g).ok, choice).toBe(true);
    }
    expect(page.choiceOf({ speaker_right: 'yes' }, 'SPECIFIC_Q', 'speaker_right', 'correct_origin')).toBe('SPECIFIC_Q');
    expect(page.choiceOf({ speaker_right: 'no', correct_origin: 'MIXED' }, 'SPECIFIC_Q', 'speaker_right', 'correct_origin')).toBe('MIXED');
    expect(page.choiceOf({}, 'SPECIFIC_Q', 'speaker_right', 'correct_origin')).toBeUndefined();
    // the other questions go through setField
    expect(page.applyAnswer('audit_detail', { quote_real: 'yes' }, 'one_detail', 'no', item)).toEqual({ quote_real: 'yes', one_detail: 'no' });
  });
  it('changing an answer removes the answers that depended on the old one', () => {
    let g = page.setField('audit_change', {}, 'code', 'SIMILAR');
    g = page.setField('audit_change', g, 'subtype', 'OTHER_SHIFT');
    expect(page.isComplete('audit_change', g)).toBe(true);
    g = page.setField('audit_change', g, 'code', 'MISSED_MATCH');
    expect(g).toEqual({ code: 'MISSED_MATCH' });
    let h = page.setField('s4_contradiction_review', {}, 'verdict', 'disagree');
    h = page.setField('s4_contradiction_review', h, 'code', 'SIMILAR');
    h = page.setField('s4_contradiction_review', h, 'subtype', 'MORE_SPECIFIC');
    expect(page.isComplete('s4_contradiction_review', h)).toBe(true);
    h = page.setField('s4_contradiction_review', h, 'verdict', 'agree');
    expect(h).toEqual({ verdict: 'agree' });
  });
});

describe('how the sections lock', () => {
  const item = (kind: string, ref: string, second = false) => ({ kind, ref, second_checker: second });
  const items = [item('audit_change', 'b1', true), item('audit_change', 'b2'), item('audit_change', 'b3', true), item('audit_detail', 'd1')];
  const m = (role: string, ref: string, complete: boolean) => [page.markKey(role, ref), { complete }] as const;
  it('the contradiction section is locked until unlocked, and cannot be unlocked before the marker\'s blind items are all answered', () => {
    expect(page.sectionLocked('s4_contradiction_review', false)).toBe(true);
    expect(page.sectionLocked('s4_contradiction_review', true)).toBe(false);
    for (const k of ['audit_detail', 'audit_change']) expect(page.sectionLocked(k, false)).toBe(false);
    expect(page.blindProgress(items, {}, 'owner')).toEqual({ done: 0, total: 3 });
    expect(page.canUnlock(items, {}, 'owner')).toBe(false);
    expect(page.canUnlock(items, Object.fromEntries([m('owner', 'b1', true), m('owner', 'b2', true), m('owner', 'b3', false)]), 'owner')).toBe(false);
    expect(page.canUnlock(items, Object.fromEntries([m('owner', 'b1', true), m('owner', 'b2', true), m('owner', 'b3', true)]), 'owner')).toBe(true);
  });
  it('a second checker needs only the blind items given to them; after the unlock the blind answers are read-only', () => {
    expect(page.blindProgress(items, {}, 'second_checker')).toEqual({ done: 0, total: 2 });
    expect(page.itemsFor(items, 'second_checker')).toHaveLength(2);
    expect(page.blindEditable('audit_change', false)).toBe(true);
    expect(page.blindEditable('audit_change', true)).toBe(false);
    expect(page.blindEditable('audit_detail', true)).toBe(true);
  });
});

describe('the words on the page are plain', () => {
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
    const shown = script.replace(/\/\*PURE-BEGIN[\s\S]*?PURE-END\*\//, '');
    for (const raw of literals(shown)) {
      const t = raw.replace(/<[^>]*>/g, ' ');
      for (const a of raw.matchAll(/(?:aria-label|placeholder|title)="([^"]*)"/g)) out.push(a[1]);
      if (/[A-Za-z]{3,} [A-Za-z]{2,}/.test(t)) out.push(t);
    }
    return out;
  };
  const FORBIDDEN = /\b(span|spans|ref|refs|build|origin|segment_type|S[2348]b?|kind|kinds|rt_\w+)\b/i;
  it('never says span, ref, build, origin, segment_type, S2/S3/S4/S8 or kind where a person reads it', () => {
    expect(visibleMarkup).not.toMatch(FORBIDDEN);
    const bad = proseOfScript().filter((t) => FORBIDDEN.test(t));
    expect(bad).toEqual([]);
    expect(proseOfScript().length).toBeGreaterThan(40);
    expect(proseOfScript().join('\n')).toContain('Show the full transcript of');
    for (const e of CODEBOOK) for (const t of [e.label, e.definition, ...(e.subtypes ?? []).flatMap((x) => [x.label, x.definition])]) expect(t, t).not.toMatch(FORBIDDEN);
  });
  it('defines every word it makes up, in a glossary at the top that is open on a first visit and can be closed (including the upload date)', () => {
    expect(html).toMatch(/<details class="gloss" id="gloss" open><summary>Words used on this page<\/summary>/);
    for (const w of ['Telling', 'Telling A and Telling B', 'Detail', 'Quote', 'Experiencer', 'Interviewer or host', 'Someone else', 'Story part', 'Change code', 'Time code', 'Upload date', 'AI', 'Transcript']) expect(html, w).toContain(`<dt>${w}</dt>`);
    expect(html).not.toContain('<dt>Segment</dt>');
    const gloss = /<dl>([\s\S]*?)<\/dl>/.exec(html)![1];
    expect(gloss).toMatch(/You are not told which one came first/);
    expect(gloss).toMatch(/In section 2 please do not look at it/);
    expect(gloss).toMatch(/When it says "about", the exact words were not found in YouTube's captions/);
    expect(gloss).toMatch(/<b>NDE<\/b>: the experience itself, from the first unusual perception to the return/);
    expect(gloss).toMatch(/<b>BACKSTORY<\/b>: the medical or physical circumstances: the illness or accident, treatment, hospital, people present/);
    expect(script).toContain('marks8b.gloss');
  });
  it('every section opens with "What you do here" in numbered steps and a made-up example labelled as such; the three sections are numbered 1 to 3', () => {
    expect(script).toContain('<h2>What you do here: ${sec.what}</h2><ol class="steps">');
    expect(script).toContain('Example (made up, not part of the marking)');
    expect(script).toMatch(/audit_detail:\{title:'1\. Details',label:'Detail',what:'Check each detail',\n  steps:\[/);
    expect(script).toMatch(/audit_change:\{title:'2\. Compare two tellings \(blind\)',label:'Match',what:'[^']+',\n  steps:\[/);
    expect(script).toMatch(/s4_contradiction_review:\{title:'3\. Contradictions',label:'Pair',what:'[^']+',\n  steps:\[/);
    for (const k of KINDS) expect(script).toMatch(new RegExp(`\\n ${k}:\\[\\s*\\{item:\\{kind:'${k}'`));
    expect(script).toContain('Same person, two videos:');
    expect(script).toContain('You do <b>not</b> see the AI');
    expect(script).toContain('Only the pairs you agree with are counted in the study');
    expect(script).toContain('Open section 3 and lock section 2');
  });
  it('asks the questions in plain words, and "who is talking" is a who-is-talking question with the four choices and more than one person', () => {
    for (const q of [
      'Who is talking in the highlighted words?', 'This is about <b>who</b> is talking, not about spelling',
      'Are the highlighted words in the video, and do they back up the detail as the AI wrote it?', 'Is this one single fact (not two or more facts bundled together)?',
      'How do these two details compare?', 'How does B differ from A?', 'The AI found no matching detail in', 'One-sided match.',
      'Do you agree that these two details cannot both be true?', 'No time codes for this video: use the transcript below.', 'Find in this transcript', 'Next match',
    ]) expect(script, q).toContain(q);
    for (const v of ['The experiencer, without being asked', 'The experiencer, answering a specific question', 'The interviewer or host', 'Someone else', 'More than one person']) expect(script, v).toContain(v);
    expect(script).toContain('data-f="origin_choice"');
    expect(script).not.toContain('Is the AI right about who said it');
  });
  it('shows a time code and a Listen link on every card, "about" for an approximate one, and the "Please don\'t look at the upload date" note on every blind card', () => {
    expect(script).toContain("${s.t_approx?'about ':''}${fmt(s.listen_t)}");
    expect(script).toContain('(approximate: the exact words were not found in the captions, so the link starts a little before them)');
    expect(script).toContain("'Listen ▶'");
    expect(script).toContain('class="tcl"');
    expect(script).toContain('S.DATA.blind_links');
    expect(script).toContain("The YouTube page shows each video's upload date. Please don't look at the upload date: it would tell you which telling came first.");
    expect(script).toContain('No time codes for this video: use the transcript below.');
    expect(html).not.toContain('Open on YouTube');
  });
});

describe('the page, run against a stand-in for the browser, on items built from the synthetic world', () => {
  type El = { innerHTML: string; textContent: string; value: string; open: boolean; style: Record<string, string>; listeners: Record<string, Array<(e: unknown) => unknown>> };
  function run(items: unknown, after: unknown, stored: Record<string, string> = {}) {
    const els: Record<string, El> = {};
    const mkEl = (): El & Record<string, unknown> => ({
      innerHTML: '', textContent: '', value: '', open: true, style: {}, dataset: {}, listeners: {},
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      addEventListener(this: El, ev: string, fn: (e: unknown) => unknown) { (this.listeners[ev] ??= []).push(fn); }, setAttribute() {}, focus() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
    });
    const document = { querySelector: (s: string) => (els[s] ??= mkEl()), querySelectorAll: () => [], getElementById: () => null, createElement: () => ({ set innerHTML(_v: string) {}, content: { firstElementChild: null } }) };
    const store: Record<string, string> = { ...stored };
    const localStorage = { getItem: (k: string) => (k in store ? store[k] : null), setItem: (k: string, v: string) => { store[k] = v; } };
    const fetched: string[] = [];
    const fetch = async (url: string) => { fetched.push(url); if (url === 'items.json') return { json: async () => items }; if (url === 'items-after.json') return { json: async () => after }; throw new Error('no ' + url); };
    const window = { claude: undefined, scrollTo() {}, confirm: () => true };
    new Function('document', 'window', 'localStorage', 'fetch', 'CSS', script)(document, window, localStorage, fetch, { escape: (s: string) => s });
    const settle = () => new Promise((r) => setTimeout(r, 30));
    const open = async (kind: string) => { await settle(); els['#tabs'].listeners.click[0]({ target: { closest: () => ({ dataset: { k: kind } }) } }); await settle(); return els['#list'].innerHTML; };
    return { els, fetched, open, settle };
  }
  let built: Awaited<ReturnType<typeof buildAudit>>;
  beforeAll(async () => { built = await buildAudit(makeFullWorld().f.db, { s3RunId: RUNS.s3, s4RunId: RUNS.s4, sizes: { details: 6, changes: 8 } }); });

  it('section 1: every detail card has the time code with a Listen link, the who-is-talking question and the three yes/no questions', async () => {
    const p = run(built.items, built.itemsAfter);
    const list = await p.open('audit_detail');
    expect(p.els['#list'].innerHTML.match(/class="card/g)).toHaveLength(6);
    expect(list.match(/Listen ▶/g)).toHaveLength(6);
    expect(list.match(/<span class="at">at \d+:\d\d<\/span>/g)).toHaveLength(6);
    expect(list.match(/Who is talking in the highlighted words\?/g)).toHaveLength(6);
    expect(list.match(/More than one person/g)).toHaveLength(6);
    expect(list).toContain('The experiencer, without being asked');
    expect(list).toContain('The interviewer or host');
    expect(list).toContain('Someone else');
    expect(list).toContain('href="https://www.youtube.com/watch?v=vid');
    expect(p.els['#intro'].innerHTML).toContain('What you do here: Check each detail');
    expect(p.els['#intro'].innerHTML).toContain('Example (made up, not part of the marking)');
  });
  it('section 2 (blind): time codes and Listen on every present side, the upload-date note on every card, and nothing that gives the AI answer, the title, the date or the story part away', async () => {
    const p = run(built.items, built.itemsAfter);
    const list = await p.open('audit_change');
    const cards = list.split('<article ').slice(1);
    expect(cards).toHaveLength(8);
    for (const c of cards) {
      expect(c).toContain("Please don't look at the upload date");
      expect(c).toMatch(/Listen ▶/);
      expect(c).not.toMatch(/The AI says/);
      expect(c).not.toMatch(/Title of vid|Some Channel|2020-0|story part \d|aria-pressed="true"/);
      expect(c).not.toMatch(/Part of the story/);
    }
    expect(list.match(/<span class="at">at \d+:\d\d<\/span>/g)!.length).toBeGreaterThanOrEqual(8);
    expect(p.els['#intro'].innerHTML).toContain('What you do here: Compare a detail from Telling A with Telling B');
    expect(p.fetched).not.toContain('items-after.json');                         // the contradictions are not even fetched yet
  });
  it('section 3 is locked until every blind card is answered; after the unlock it shows every contradictory pair with time codes, and fetches the data only then', async () => {
    const locked = run(built.items, built.itemsAfter);
    const lockedList = await locked.open('s4_contradiction_review');
    expect(lockedList).toContain('stays closed until section 2 is finished');
    expect(lockedList).toContain('Section 2: 0 of 8 answered');
    expect(lockedList).not.toContain('id="unlock"');
    const blind = (built.items.items as Array<{ kind: string; ref: string }>).filter((i) => i.kind === 'audit_change');
    const build = (built.items as { build_id: string }).build_id;
    const marks = Object.fromEntries(blind.map((i) => [`owner__${i.ref}`, { complete: true, fields: { code: 'CANNOT_TELL' } }]));
    const ready = run(built.items, built.itemsAfter, { [`marks8b.${build}.marks`]: JSON.stringify(marks) });
    const readyList = await ready.open('s4_contradiction_review');
    expect(readyList).toContain('id="unlock"');
    expect(readyList).toContain('Open section 3 and lock section 2');
    const unlocked = run(built.items, built.itemsAfter, { [`marks8b.${build}.marks`]: JSON.stringify(marks), [`marks8b.${build}.unlocks`]: JSON.stringify({ owner: { marker_role: 'owner' } }) });
    const list = await unlocked.open('s4_contradiction_review');
    const n = (built.itemsAfter.items as unknown[]).length;
    expect(n).toBeGreaterThan(3);
    expect(list.match(/<article /g)).toHaveLength(n);
    expect(list.match(/The AI says: <b>these two details cannot both be true\.<\/b>/g)).toHaveLength(n);
    expect(list.match(/Listen ▶/g)!.length).toBeGreaterThanOrEqual(n * 2);
    expect(list.match(/Do you agree that these two details cannot both be true\?/g)).toHaveLength(n);
    expect(unlocked.fetched).toContain('items-after.json');
    // the blind answers are read-only now
    expect((await unlocked.open('audit_change')).match(/\(locked\)/g)).toHaveLength(8);
  });
  it('the three sections show their counts on the tabs, and a made-up example of the right kind is in every section\'s help', async () => {
    const p = run(built.items, built.itemsAfter);
    await p.open('audit_detail');
    expect(p.els['#tabs'].innerHTML).toMatch(/1\. Details <small>0\/6<\/small>/);
    expect(p.els['#tabs'].innerHTML).toMatch(/2\. Compare two tellings \(blind\) <small>0\/8<\/small>/);
    expect(p.els['#tabs'].innerHTML).toMatch(/3\. Contradictions <small>locked<\/small>/);
    for (const [k, w] of [['audit_detail', 'tunnel'], ['audit_change', 'sixty miles an hour'], ['s4_contradiction_review', 'out of town']] as const) {
      await p.open(k);
      expect(p.els['#intro'].innerHTML).toContain(w);
    }
  });
  it('a video without caption times shows the plain message instead of a time; an approximate time says "about"', async () => {
    const none = await buildAudit(makeFullWorld({ noCaptionsFor: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }).f.db, { s3RunId: RUNS.s3, s4RunId: RUNS.s4, sizes: { details: 6, changes: 8 } });
    const list = await run(none.items, none.itemsAfter).open('audit_detail');
    expect(list).toContain('No time codes for this video: use the transcript below.');
    expect(list).not.toContain('Listen ▶');
    const approx = await buildAudit(makeFullWorld({ garbleEvery: 2 }).f.db, { s3RunId: RUNS.s3, s4RunId: RUNS.s4, sizes: { details: 60, changes: 8 } });
    const l2 = await run(approx.items, approx.itemsAfter).open('audit_detail');
    expect(l2).toMatch(/<span class="at">at about \d+:\d\d<\/span>/);
    expect(l2).toContain('(approximate: the exact words were not found in the captions, so the link starts a little before them)');
  });
});

describe('the s8b folder', () => {
  const files = readdirSync(S8B);
  it('holds code and the page only: no data, key, transcript or json', () => {
    expect(files.filter((f) => !/\.(ts|html)$/.test(f))).toEqual([]);
    expect([...files].sort()).toEqual(['audit-config.ts', 'audit-marking.html', 'build-audit.ts', 'import-audit-marks.ts', 'score-audit.ts']);
  });
  it('never uses the words the study avoids, in the code, the page or the tests', () => {
    const banned = [['cred', 'ible'], ['embel', 'lished'], ['inconsistent', ' witness']].map((p) => new RegExp(p.join(''), 'i'));
    const tests = readdirSync(path.join(__dirname)).filter((f) => f.startsWith('s8b-'));
    for (const f of [...files.map((x) => path.join(S8B, x)), ...tests.map((x) => path.join(__dirname, x))]) {
      const t = readFileSync(f, 'utf8');
      for (const re of banned) expect(re.test(t), `${path.basename(f)} ${re}`).toBe(false);
    }
  });
  it('never writes to the database itself: no insert / update / upsert / delete / rpc call, no client of its own; the only write is the pilot importer\'s single rtInsert, which the audit importer calls', () => {
    for (const f of files.filter((x) => x.endsWith('.ts'))) {
      const code = readFileSync(path.join(S8B, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, f).not.toMatch(/\.(?:insert|update|upsert|delete|rpc)\s*\(|createClient\s*\(|rtUpdateRun|rtInsert/);
    }
    const imp = readFileSync(path.join(S8B, 'import-audit-marks.ts'), 'utf8');
    expect(imp).toContain('runImport');
  });
  it('has no Anthropic client or API call and never reads an API key', () => {
    for (const f of files.filter((x) => x.endsWith('.ts'))) expect(readFileSync(path.join(S8B, f), 'utf8'), f).not.toMatch(/@anthropic-ai|createAnthropicClient|messages\.create|batches\.|ANTHROPIC_API_KEY|RT_MODEL/);
  });
  it('the files that hold data are under out/, which is gitignored', () => {
    const ignore = readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
    expect(ignore).toMatch(/^out\/$/m);
    expect(readFileSync(path.join(S8B, 'build-audit.ts'), 'utf8')).toMatch(/AUDIT_DIR = path\.join\(RT_OUT_DIR, 'audit-8b'\)/);
  });
});
