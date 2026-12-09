import { describe, expect, it } from 'vitest';
import { normalize } from '../lib/quotes';
import { approxEndSeconds, approxStartSeconds, buildView, captionAnchors, captionIndex, captionsEnd, listenEndSeconds, listenSeconds, quoteContext, spanText, tokenIndexAt, transcriptMarks } from '../s6/text-view';

const TEXT = "So I was in the car, and it didn't stop. The doctor said: well-known risk! Then I floated up above the bed and looked down at my own body lying there.";

describe('readable view', () => {
  it('maps normalised offsets back onto the original words, punctuation kept', () => {
    const v = buildView(TEXT);
    expect(v.form).toBe('readable');
    expect(v.tokens.join(' ')).toBe(normalize(TEXT));
    expect(v.chunks[0]).toBe('So');
    const off = normalize(TEXT).indexOf('floated up above');
    const t = tokenIndexAt(v, off);
    expect(v.tokStart[t]).toBe(off);
    const q = quoteContext(v, 'Floated up above the bed', off, 10);
    expect(q.located).toBe(true);
    expect(q.quote).toBe('floated up above the bed');
    expect(q.before.endsWith('Then I')).toBe(true);
  });
  it('a word that normalises to two tokens (hyphen) or none is handled', () => {
    const v = buildView('alpha well-known beta -- gamma');
    expect(v.tokens).toEqual(['alpha', 'well', 'known', 'beta', 'gamma']);
    expect(v.form).toBe('readable');
    const off = normalize('alpha well-known beta -- gamma').indexOf('known beta');
    const q = quoteContext(v, 'known beta gamma delta epsilon', off, 6);
    expect(q.located).toBe(false);                   // not in the transcript: kept as given, no context
    expect(q.quote).toBe('known beta gamma delta epsilon');
  });
  it('trusts the stored offset only when the quote really sits there; otherwise looks it up', () => {
    const v = buildView(TEXT);
    const real = normalize(TEXT).indexOf('looked down at my own body');
    const good = quoteContext(v, 'looked down at my own body', real, 12);
    const wrongHint = quoteContext(v, 'looked down at my own body', 3, 12);
    expect(wrongHint.located).toBe(true);
    expect(wrongHint.quote).toBe(good.quote);
    expect(wrongHint.tokFrom).toBe(good.tokFrom);
    expect(quoteContext(v, '', null).located).toBe(false);
  });
  it('a long span keeps its beginning and end with the size of the gap', () => {
    const words = Array.from({ length: 400 }, (_, i) => `w${i}`);
    const v = buildView(words.join(' '));
    const start = v.tokStart[100], end = v.tokStart[350];
    const s = spanText(v, start, end, { maxWords: 100, headWords: 40, tailWords: 30, contextWords: 5 });
    expect(s.words).toBe(250);
    expect(s.head.split(' ')).toHaveLength(40);
    expect(s.head.startsWith('w100 ')).toBe(true);
    expect(s.tail.split(' ')).toHaveLength(30);
    expect(s.tail.endsWith('w349')).toBe(true);
    expect(s.gapWords).toBe(180);
    expect(s.before).toBe('w95 w96 w97 w98 w99');
    expect(s.after).toBe('w350 w351 w352 w353 w354');
    const short = spanText(v, v.tokStart[10], v.tokStart[20], { contextWords: 3 });
    expect(short.gapWords).toBe(0);
    expect(short.tail).toBe('');
    expect(short.head.split(' ')).toHaveLength(10);
  });
  it('falls back to the normalised words when the original cannot be mapped one to one', () => {
    const odd = 'one two​three four'; // a zero-width space inside a word: normalisation differs by chunk
    const v = buildView(odd);
    expect(v.tokens.join(' ')).toBe(normalize(odd));
  });
});

describe('listen times', () => {
  const words = Array.from({ length: 80 }, (_, i) => `w${i}`);
  const lines = (from: number) => Array.from({ length: 10 }, (_, k) => ({ start: 10 * k + from, duration: 10, text: words.slice(k * 8, k * 8 + 8).join(' ') }));
  const idx = captionIndex(lines(0));
  it('gives the start of the caption line holding the first words, minus 3 seconds', () => {
    // w24 starts line 3 (start 30)
    expect(listenSeconds(idx, ['w24', 'w25', 'w26', 'w27', 'w28', 'w29'], 24, 80)).toBe(27);
    // inside a line: w27 is in line 3 as well
    expect(listenSeconds(idx, ['w27', 'w28', 'w29', 'w30', 'w31', 'w32'], 27, 80)).toBe(27);
    expect(listenSeconds(captionIndex(lines(2)), ['w0', 'w1', 'w2', 'w3', 'w4', 'w5'], 0, 80)).toBe(0);        // never below 0
  });
  it('picks the occurrence nearest to where the passage sits when the words repeat', () => {
    const rep = captionIndex([
      { start: 0, duration: 5, text: 'a b c d e f g h' }, { start: 100, duration: 5, text: 'x y z' }, { start: 200, duration: 5, text: 'a b c d e f g h' },
    ]);
    // 8 + 3 + 8 = 19 tokens; the second "a b c d e f" starts at token 11
    expect(listenSeconds(rep, ['a', 'b', 'c', 'd', 'e', 'f'], 0, 19)).toBe(0);
    expect(listenSeconds(rep, ['a', 'b', 'c', 'd', 'e', 'f'], 11, 19)).toBe(197);
  });
  it('no time when captions are missing, the prefix is too short, or the words are not there', () => {
    expect(listenSeconds(null, ['a', 'b', 'c', 'd'], 0, 10)).toBeNull();
    expect(listenSeconds(idx, ['w1', 'w2'], 1, 80)).toBeNull();
    expect(listenSeconds(idx, ['zz', 'yy', 'xx', 'ww', 'vv'], 1, 80)).toBeNull();
    expect(captionIndex([])).toBeNull();
    expect(captionIndex([{ start: NaN, duration: 1, text: 'a b c' }] as never)).toBeNull();
  });
});

describe('end times and the paragraph marks of the transcript view', () => {
  const words = Array.from({ length: 400 }, (_, i) => `w${i}`);
  // 50 caption lines of 8 words, 5 seconds each, starting at second 100
  const lines = Array.from({ length: 50 }, (_, k) => ({ start: 100 + 5 * k, duration: 5, text: words.slice(k * 8, k * 8 + 8).join(' ') }));
  const text = words.map((w, i) => (i % 9 === 8 ? `${w}.` : w)).join(' ');
  const v = buildView(text);
  const idx = captionIndex(lines);
  it('the caption index holds the end second of each line (start + duration)', () => {
    expect(idx!.end.slice(0, 9)).toEqual([105, 105, 105, 105, 105, 105, 105, 105, 110]);
    expect(captionIndex([{ start: 3, duration: NaN, text: 'a b c' }] as never)!.end).toEqual([3, 3, 3]);
  });
  it('a passage ends where the caption line holding its last words ends', () => {
    // tokens 16..39 are lines 2..4 (starts 110, 115, 120); the last words w34..w39 are in line 4, which ends at 125
    expect(listenEndSeconds(idx, v, 16, 24)).toBe(125);
    expect(listenSeconds(idx, v.tokens.slice(16, 22), 16, 400)).toBe(107);          // starts 3 seconds before line 2
    expect(listenEndSeconds(idx, v, 0, 8)).toBe(105);
    expect(listenEndSeconds(idx, v, 392, 8)).toBe(350);
  });
  it('no end time without captions, for a passage too short to match, outside the text, or when the words are not in the captions', () => {
    expect(listenEndSeconds(null, v, 0, 20)).toBeNull();
    expect(listenEndSeconds(idx, v, 0, 3)).toBeNull();
    expect(listenEndSeconds(idx, v, 395, 20)).toBeNull();
    expect(listenEndSeconds(idx, buildView('zz yy xx ww vv uu tt ss'), 0, 8)).toBeNull();
  });
  it('marks a paragraph about every 30 seconds, each at the start of the matching text with its time, never going backwards', () => {
    const marks = transcriptMarks(idx, v);
    expect(marks[0]).toEqual([0, 100]);
    const secs = marks.map((m) => m[1] as number);
    expect(secs.slice(0, 4)).toEqual([100, 130, 160, 190]);
    expect(marks.length).toBe(Math.ceil(250 / 30));
    const joined = v.chunks.join(' ');
    for (let k = 1; k < marks.length; k++) {
      expect(marks[k][0]).toBeGreaterThan(marks[k - 1][0]);
      // the paragraph begins with the word of the caption line that starts at that second
      const lineStart = lines.find((l) => l.start === secs[k])!;
      expect(joined.slice(marks[k][0]).startsWith(lineStart.text.split(' ')[0])).toBe(true);
    }
  });
  it('a caption line whose words are not in the transcript is skipped, so no time code is guessed', () => {
    const odd = lines.map((l, k) => (k === 6 ? { ...l, text: 'q1 q2 q3 q4 q5 q6 q7 q8' } : l));    // the line at 130 does not match
    const marks = transcriptMarks(captionIndex(odd), v);
    const secs = marks.map((m) => m[1]);
    expect(secs).not.toContain(130);
    expect(secs).toContain(135);                                                       // the next line takes over
  });
  it('text before the first matched line has no time; without captions the text is cut every 100 words with no time', () => {
    const late = lines.slice(3);                                                       // captions start at word 24
    const m = transcriptMarks(captionIndex(late), v);
    expect(m[0]).toEqual([0, null]);
    expect(m[1][1]).toBe(115);
    const plain = transcriptMarks(null, v);
    expect(plain.map((x) => x[1])).toEqual([null, null, null, null]);
    expect(plain[0][0]).toBe(0);
    expect(plain[1][0]).toBe(v.chunks.slice(0, 100).join(' ').length + 1);
    expect(transcriptMarks(null, buildView(''))).toEqual([]);
  });
});

describe('the fallback for a passage whose words are not found in the captions', () => {
  const words = Array.from({ length: 400 }, (_, i) => `w${i}`);
  const mk = (garble: (k: number) => boolean) => Array.from({ length: 50 }, (_, k) => ({ start: 100 + 5 * k, duration: 5, text: garble(k) ? words.slice(k * 8, k * 8 + 8).map((w) => `q${w}`).join(' ') : words.slice(k * 8, k * 8 + 8).join(' ') }));
  const v = buildView(words.join(' '));
  const trueStart = (tok: number) => 100 + 5 * Math.floor(tok / 8);
  it('anchors are matched caption lines about every 30 seconds, each at the token where the line starts', () => {
    const a = captionAnchors(captionIndex(mk(() => false)), v);
    expect(a.slice(0, 4)).toEqual([{ tok: 0, sec: 100 }, { tok: 48, sec: 130 }, { tok: 96, sec: 160 }, { tok: 144, sec: 190 }]);
    expect(captionAnchors(null, v)).toEqual([]);
    expect(captionAnchors(captionIndex(mk(() => false)), buildView(''))).toEqual([]);
  });
  it('an approximate start is the nearest anchor at or before the passage, minus 3 seconds: never after the passage, at most one anchor gap before it, never going backwards', () => {
    const a = captionAnchors(captionIndex(mk(() => false)), v);
    expect(approxStartSeconds(a, 60)).toBe(127);                                    // anchor at token 48, second 130
    expect(approxStartSeconds(a, 47)).toBe(97);                                     // still the anchor at token 0
    expect(approxStartSeconds(a, 48)).toBe(127);
    expect(approxStartSeconds(a, -1)).toBeNull();
    expect(approxStartSeconds([], 5)).toBeNull();
    expect(approxStartSeconds([{ tok: 40, sec: 50 }], 10)).toBe(0);                 // before the first anchor: the start of the video
    expect(approxStartSeconds([{ tok: 0, sec: 10 }, { tok: 20, sec: 300 }, { tok: 40, sec: 200 }], 25)).toBeNull(); // anchors out of order: no time code
    expect(approxStartSeconds([{ tok: 0, sec: 10 }, { tok: 20, sec: 300 }, { tok: 40, sec: 200 }], 45)).toBe(197);  // the last anchor has no later one to disagree with
    let prev = -1;
    for (let tok = 0; tok < 400; tok++) {
      const t = approxStartSeconds(a, tok)!;
      expect(t).toBeGreaterThanOrEqual(prev); prev = t;                             // monotonic
      expect(t).toBeLessThanOrEqual(trueStart(tok));                                // never after the passage starts
      expect(trueStart(tok) - t).toBeLessThanOrEqual(30 + 5 + 3);                   // anchor gap (30 s, up to one line more) and the lead-in
    }
  });
  it('when caption lines are not found the nearest preceding matched anchor is used, so the gap grows only by the skipped lines', () => {
    const garbled = mk((k) => k % 4 === 2);                                          // every 4th line (20 s) is not the transcript's words
    const a = captionAnchors(captionIndex(garbled), v);
    expect(a.length).toBeGreaterThan(5);
    for (let k = 1; k < a.length; k++) { expect(a[k].tok).toBeGreaterThan(a[k - 1].tok); expect(a[k].sec).toBeGreaterThan(a[k - 1].sec); }
    for (const x of a) expect(trueStart(x.tok)).toBe(x.sec);                        // an anchor is always an exactly matched line
    let worst = 0, prev = -1;
    for (let tok = 0; tok < 400; tok++) {
      const t = approxStartSeconds(a, tok)!;
      expect(t).toBeGreaterThanOrEqual(prev); prev = t;
      expect(t).toBeLessThanOrEqual(trueStart(tok));
      worst = Math.max(worst, trueStart(tok) - t);
    }
    expect(worst).toBeLessThanOrEqual(30 + 15 + 3);
  });
  it('an approximate end is the start of the first anchor after the passage, else the end of the captions: never before the true end', () => {
    const idx = captionIndex(mk(() => false))!;
    const a = captionAnchors(idx, v);
    expect(approxEndSeconds(a, 50, captionsEnd(idx))).toBe(160);                    // next anchor after token 50 is at token 96
    expect(approxEndSeconds(a, 399, captionsEnd(idx))).toBe(350);                   // after the last anchor: the end of the last caption line
    expect(approxEndSeconds(a, 399, null)).toBeNull();
    for (let tok = 0; tok < 400; tok++) expect(approxEndSeconds(a, tok, captionsEnd(idx))!).toBeGreaterThanOrEqual(trueStart(tok));
    expect(captionsEnd(null)).toBeNull();
  });
});
