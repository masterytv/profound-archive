import { describe, expect, it } from 'vitest';
import { prepareTranscript, quoteEnd, verifyQuote, verifyQuoteInRange } from '../lib/quotes';

const T = "So the accident happened on a rainy night in March, and I was taken to the hospital. The doctors said my heart stopped - “flat line,” they said. Then I floated above my body. The doctors said my heart stopped again later.";
const nt = prepareTranscript(T);

describe('quote verification (book-tally rule, reused)', () => {
  it('ignores case, punctuation, curly quotes, dashes and whitespace', () => {
    for (const q of [
      'the DOCTORS said my heart stopped',
      'the   doctors\nsaid my heart,  stopped!',
      'heart stopped - "flat line," they said',
      'heart stopped — “flat line” they said',
    ]) expect(verifyQuote(q, nt).verified, q).toBe(true);
  });
  it('requires whole tokens in order and at least 5 of them; no fuzzy matching', () => {
    expect(verifyQuote('the doctors said my', nt)).toMatchObject({ verified: false, reason: 'too_short' });
    expect(verifyQuote('doctor said my heart stopped', nt)).toMatchObject({ verified: false, reason: 'not_found' });
    expect(verifyQuote('the doctors said my heart stopped on the table', nt).verified).toBe(false);
    expect(verifyQuote('ctors said my heart stopped', nt).verified).toBe(false);          // starts mid-word
    expect(verifyQuote('', nt)).toMatchObject({ verified: false, reason: 'empty' });
    expect(verifyQuote(null, nt)).toMatchObject({ verified: false, reason: 'empty' });
  });
  it('apostrophes are deleted so "didn\'t" stays one token', () => {
    const t = prepareTranscript("I didn’t know that they couldn't find a pulse for ten minutes");
    expect(verifyQuote("i didn't know that they couldn't find", t).verified).toBe(true);
  });
});

describe('verifyQuoteInRange: where a quote that occurs twice is located', () => {
  const q = 'the doctors said my heart stopped';
  it('with the default range it is the first occurrence (same offset as verifyQuote)', () => {
    const a = verifyQuote(q, nt);
    const b = verifyQuoteInRange(q, nt);
    expect(b.offset).toBe(a.offset);
  });
  it('finds the second occurrence when the search starts after the first', () => {
    const first = verifyQuote(q, nt);
    const second = verifyQuoteInRange(q, nt, quoteEnd(first));
    expect(second.verified).toBe(true);
    expect(second.offset!).toBeGreaterThan(first.offset!);
    expect(nt.normalized.slice(second.offset!, quoteEnd(second))).toBe(first.normalizedQuote);
  });
  it('refuses a quote that is real but outside the range', () => {
    const first = verifyQuote(q, nt);
    expect(verifyQuoteInRange(q, nt, 0, first.offset! + 5)).toMatchObject({ verified: false, reason: 'not_found', offset: null });
    expect(verifyQuoteInRange(q, nt, quoteEnd(first) + 200).verified).toBe(false);
  });
  it('a quote ending exactly at the range end is inside; one character more is outside', () => {
    const first = verifyQuote(q, nt);
    expect(verifyQuoteInRange(q, nt, 0, quoteEnd(first)).verified).toBe(true);
    expect(verifyQuoteInRange(q, nt, 0, quoteEnd(first) - 1).verified).toBe(false);
  });
  it('quoteEnd needs a verified quote', () => {
    expect(() => quoteEnd(verifyQuote('nothing like it at all here', nt))).toThrow(/not verified/);
  });
});
