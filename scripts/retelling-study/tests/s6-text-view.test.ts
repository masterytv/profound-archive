import { describe, expect, it } from 'vitest';
import { normalize } from '../lib/quotes';
import { buildView, captionIndex, listenSeconds, quoteContext, spanText, tokenIndexAt } from '../s6/text-view';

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
