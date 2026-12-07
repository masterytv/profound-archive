import { describe, expect, it } from 'vitest';
import { extractStatedDate } from '../lib/dates';
import { BOOK_REGEX, careerMention, offeringsNonEmpty, profileTexts, SPEAKING_REGEX } from '../lib/profile';
import { findSetPieces } from '../lib/setpiece';
import { words } from './fakes';

describe('SET_PIECE: 12+ words repeated near-verbatim across tellings', () => {
  const passage = 'I felt myself rising out of my body and floating up toward the ceiling of the room'; // 17 words
  it('finds a repeated passage in both tellings, with the other telling listed', () => {
    const r = findSetPieces([
      { id: 't1', text: `${words('a', 30)} ${passage} ${words('b', 30)}` },
      { id: 't2', text: `${words('c', 10)} ${passage} ${words('d', 10)}` },
    ]);
    expect(r[0].runs).toHaveLength(1);
    expect(r[0].runs[0]).toMatchObject({ start: 30, length: 17, matchedIn: ['t2'] });
    expect(r[1].runs[0]).toMatchObject({ start: 10, length: 17, matchedIn: ['t1'] });
    expect(r[0].coveredTokens).toBe(17);
    expect(r[0].share).toBeCloseTo(17 / 77, 12);
  });
  it('ignores case, punctuation and apostrophes', () => {
    const a = "I couldn't believe what was happening, so I just watched them work on my body from above!";
    const b = 'i couldnt believe what was happening so i just watched them work on my body from above';
    const r = findSetPieces([{ id: 'a', text: a }, { id: 'b', text: b }]);
    expect(r[0].runs).toHaveLength(1);
    expect(r[0].runs[0].length).toBeGreaterThanOrEqual(12);
  });
  it('a repeat shorter than 12 words does not count (11 words)', () => {
    const eleven = words('k', 11);
    const r = findSetPieces([{ id: 'a', text: `${words('x', 20)} ${eleven}` }, { id: 'b', text: `${eleven} ${words('y', 20)}` }]);
    expect(r[0].runs).toEqual([]);
    expect(r[1].coveredTokens).toBe(0);
    // exactly 12 words does
    const twelve = words('k', 12);
    const r2 = findSetPieces([{ id: 'a', text: `${words('x', 20)} ${twelve}` }, { id: 'b', text: `${twelve} ${words('y', 20)}` }]);
    expect(r2[0].runs[0].length).toBe(12);
  });
  it('one changed word breaks the run into pieces that are too short', () => {
    const p = words('m', 20).split(' ');
    const changed = [...p]; changed[10] = 'ZZZ';
    const r = findSetPieces([{ id: 'a', text: p.join(' ') }, { id: 'b', text: changed.join(' ') }]);
    // two stretches of 10 and 9 words: neither reaches 12
    expect(r[0].runs).toEqual([]);
  });
  it('a phrase repeated inside ONE telling only is not a set piece (needs a second telling)', () => {
    const r = findSetPieces([{ id: 'a', text: `${words('q', 15)} ${words('r', 5)} ${words('q', 15)}` }, { id: 'b', text: words('z', 40) }]);
    expect(r[0].runs).toEqual([]);
  });
  it('three tellings: matchedIn lists every other telling that shares the passage', () => {
    const r = findSetPieces([
      { id: 'a', text: `${passage} ${words('a', 5)}` },
      { id: 'b', text: `${words('b', 5)} ${passage}` },
      { id: 'c', text: `${words('c', 5)} ${passage} ${words('d', 5)}` },
    ]);
    expect(r[0].runs[0].matchedIn).toEqual(['b', 'c']);
  });
  it('empty input gives a zero share, not NaN', () => {
    const r = findSetPieces([{ id: 'a', text: '' }, { id: 'b', text: '' }]);
    expect(r.map((x) => x.share)).toEqual([0, 0]);
  });
});

describe('stated recording date by regex', () => {
  const up = '2021-05-01T00:00:00Z';
  it('cue + full date in the description', () => {
    expect(extractStatedDate('Interview', 'This was recorded on March 5, 2019 at home.', up)).toEqual({ date: '2019-03-05', precision: 'day', source: 'description', cue: 'recorded', kind: 'stated' });
  });
  it('ISO date, day-month-year, month-year and bare year after a cue', () => {
    expect(extractStatedDate(null, 'Filmed 2018-11-02 in Denver', up)?.date).toBe('2018-11-02');
    expect(extractStatedDate(null, 'Interviewed on 14 July 2017.', up)).toMatchObject({ date: '2017-07-14', precision: 'day' });
    expect(extractStatedDate(null, 'Recorded in September 2016', up)).toMatchObject({ date: '2016-09', precision: 'month' });
    expect(extractStatedDate(null, 'Originally aired 2012', up)).toMatchObject({ date: '2012', precision: 'year', kind: 'stated' });
  });
  it('slash dates: unambiguous when one number exceeds 12, otherwise year only', () => {
    expect(extractStatedDate(null, 'recorded 25/03/2015', up)).toMatchObject({ date: '2015-03-25', precision: 'day' });
    expect(extractStatedDate(null, 'recorded 03/25/2015', up)).toMatchObject({ date: '2015-03-25', precision: 'day' });
    expect(extractStatedDate(null, 'recorded 04/05/2015', up)).toMatchObject({ date: '2015', precision: 'year' });
  });
  it('a bare year without a cue is NOT a stated date (it may be the year of the NDE)', () => {
    expect(extractStatedDate('My NDE in 1998', 'It happened in 1998 when I was 12.', up)).toBeNull();
  });
  it('a bracketed year in the title is only an inferred candidate', () => {
    expect(extractStatedDate('Near death story (2019)', null, up)).toEqual({ date: '2019', precision: 'year', source: 'title', cue: 'bracket', kind: 'inferred' });
  });
  it('rejects a date after the upload date and implausibly old years', () => {
    expect(extractStatedDate(null, 'Recorded on June 3, 2023', up)).toBeNull();
    expect(extractStatedDate(null, 'Recorded in 1931', up)).toBeNull();
    // a day of slack for time zones
    expect(extractStatedDate(null, 'Recorded on 2021-05-01', up)?.date).toBe('2021-05-01');
  });
  it('the date must be within 40 characters of the cue', () => {
    expect(extractStatedDate(null, `Recorded ${'x'.repeat(60)} 2019`, up)).toBeNull();
    expect(extractStatedDate(null, 'Recorded last week at the studio, 2019', up)).toMatchObject({ date: '2019' });
  });
  it('title is checked before description; missing text is null', () => {
    expect(extractStatedDate('Recorded in 2015', 'Recorded in 2016', up)).toMatchObject({ date: '2015', source: 'title' });
    expect(extractStatedDate(null, null, up)).toBeNull();
  });
});

describe('teller profile regex', () => {
  it('matches book and speaking-career phrases', () => {
    expect(BOOK_REGEX.test('Her new book is out now')).toBe(true);
    expect(BOOK_REGEX.test('Jane is the author of Light Returns')).toBe(true);
    expect(BOOK_REGEX.test('He is a best-selling author')).toBe(true);
    expect(BOOK_REGEX.test('Order my book at example.com')).toBe(true);
    expect(SPEAKING_REGEX.test('Available as a keynote speaker')).toBe(true);
    expect(SPEAKING_REGEX.test('She speaks at conferences around the world')).toBe(true);
  });
  it('does not match ordinary uses of the words', () => {
    expect(BOOK_REGEX.test('I read a book about it and then went to the book store')).toBe(false);
    expect(BOOK_REGEX.test('The doctor booked a room')).toBe(false);
    expect(SPEAKING_REGEX.test('I was speaking with my mother')).toBe(false);
  });
  it('careerMention reports each flag separately and ignores empty text', () => {
    expect(careerMention([null, undefined, '', 'My new book is out'])).toEqual({ book: true, speaking: false });
    expect(careerMention(['Keynote speaker'])).toEqual({ book: false, speaking: true });
    expect(careerMention([])).toEqual({ book: false, speaking: false });
  });
  it('profile text includes bio, summary and serialised offerings; empty offerings add nothing', () => {
    expect(profileTexts({ bio: 'b', summary: 's', offerings: [{ type: 'book', title: 'T' }] })).toEqual(['b', 's', '[{"type":"book","title":"T"}]']);
    expect(profileTexts({ bio: null, summary: null, offerings: [] })).toEqual([]);
    expect(offeringsNonEmpty([])).toBe(false);
    expect(offeringsNonEmpty({})).toBe(false);
    expect(offeringsNonEmpty(null)).toBe(false);
    expect(offeringsNonEmpty([{ a: 1 }])).toBe(true);
  });
});
