import { describe, expect, it } from 'vitest';
import { checkQuote, complement, dropFillers, prepare, tileSpans, type Span } from '../lib/quotes';

// Made-up text, not from any video.
const HOST = 'welcome back to the show today my guest is going to tell us about the night she nearly drowned in the lake behind her house ';
const GUEST = 'it was the summer of nineteen eighty seven and I was swimming alone when a cramp pulled me under the dark green water and I saw my grandmother standing on a wooden dock holding a blue lantern ';
const HOST2 = 'thank you so much that was amazing and now our second guest will tell us about his heart attack at the airport ';
const GUEST2 = 'I collapsed at gate twelve while waiting for a flight to Denver and a nurse who happened to be there started compressions on the carpet ';
const TEXT = HOST + GUEST + HOST2 + GUEST2;

const p = prepare(TEXT);
const at = (s: string) => p.nt.normalized.indexOf(s);
const guestSpan: Span = { start: at('it was the summer'), endExcl: at('thank you so much') };

describe('checkQuote', () => {
  it('exact inside the span', () => {
    const c = checkQuote('a cramp pulled me under the dark green water', p, [guestSpan]);
    expect(c.match).toBe('exact');
    expect(c.wordEdits).toBe(0);
  });

  it('exact but only in the host intro is outside_span', () => {
    const c = checkQuote('tell us about the night she nearly drowned in the lake', p, [guestSpan]);
    expect(c.match).toBe('outside_span');
  });

  it('one word different in a long quote is tolerant, with the edits recorded', () => {
    const c = checkQuote('I saw my grandmother standing on a wooden pier holding a blue lantern', p, [guestSpan]);
    expect(c.match).toBe('tolerant');
    expect(c.wordEdits).toBe(1);
    expect(c.offset).toBe(at('i saw my grandmother'));
  });

  it('fillers are ignored on both sides', () => {
    const c = checkQuote('um I saw my grandmother uh standing on a wooden dock you know holding a blue lantern', p, [guestSpan]);
    expect(['exact', 'tolerant']).toContain(c.match);
    expect(c.wordEdits).toBe(0);
  });

  it('too many differences fail', () => {
    const c = checkQuote('I saw my aunt sitting on a stone bridge holding a red lantern', p, [guestSpan]);
    expect(c.match).toBe('failed');
  });

  it('fewer than 8 words never matches tolerantly', () => {
    const c = checkQuote('a cramp pulled me below the dark', p, [guestSpan]);
    expect(c.match).toBe('failed');
  });

  it('a near-copy of the host intro is outside_span, never tolerant', () => {
    const c = checkQuote('tell us about the night she almost drowned in the lake', p, [guestSpan]);
    expect(c.match).toBe('outside_span');
  });

  it('empty and null fail', () => {
    expect(checkQuote(null, p, [guestSpan]).match).toBe('failed');
    expect(checkQuote('  ', p, [guestSpan]).reason).toBe('empty');
  });

  it('two equally good places in the span are not unique', () => {
    const rep = prepare('one two three four five six seven eight nine ten alpha one two three four five six seven eight nine ten');
    const all = [{ start: 0, endExcl: rep.nt.normalized.length }];
    const c = checkQuote('one two three four five six seven eight nine eleven', rep, all);
    expect(c.match).toBe('failed');
    expect(c.reason).toBe('not_unique');
  });
});

describe('spans', () => {
  it('complement covers the rest', () => {
    expect(complement([{ start: 5, endExcl: 10 }], 20)).toEqual([{ start: 0, endExcl: 5 }, { start: 10, endExcl: 20 }]);
  });

  it('tiles from start quotes; the host intro before the first start is in no span', () => {
    const { spans } = tileSpans([
      { speakerIdx: 0, quote: 'it was the summer of nineteen eighty seven and I was swimming' },
      { speakerIdx: 1, quote: 'I collapsed at gate twelve while waiting for a flight' },
    ], p);
    expect(spans.get(0)).toEqual({ start: at('it was the summer'), endExcl: at('i collapsed at gate') });
    expect(spans.get(1)!.endExcl).toBe(p.nt.normalized.length);
  });

  it('an unplaceable start gets no span', () => {
    const { spans, placements } = tileSpans([{ speakerIdx: 0, quote: 'words that are nowhere in this transcript at all today' }], p);
    expect(spans.get(0)).toBeNull();
    expect(placements[0].how).toBe('failed');
  });

  it('dropFillers drops pairs and singles', () => {
    expect(dropFillers(['you', 'know', 'it', 'um', 'was'].map((t) => ({ t }))).map((x) => x.t)).toEqual(['it', 'was']);
  });
});
