import { describe, expect, it } from 'vitest';
import { dupTokens, tokensOf } from '../lib/text';

// The duplicate rule itself is tested in dup-rule.test.ts. This file covers the two tokenisers.
describe('tokensOf (book-tally normaliser, used by the English check and SET_PIECE)', () => {
  it('ignores case, punctuation and apostrophes', () => {
    expect(tokensOf("I didn't, I DON'T; know the thing.")).toEqual(['i', 'didnt', 'i', 'dont', 'know', 'the', 'thing']);
  });
  it('keeps non-ASCII letters (unlike the duplicate-rule tokenizer)', () => {
    expect(tokensOf('¿Qué pasó?')).toEqual(['que', 'paso']);
    expect(dupTokens('中文 word')).toEqual(['word']);
    expect(tokensOf('中文 word')).toEqual(['中文', 'word']);
  });
  it('differs from dupTokens on apostrophes: dupTokens keeps them inside the token', () => {
    expect(dupTokens("didn't")).toEqual(["didn't"]);
    expect(tokensOf("didn't")).toEqual(['didnt']);
  });
});
