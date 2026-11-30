import { describe, expect, it } from 'vitest';
import { bookRows, EXCLUDED_CHANNELS, EXPECTED } from '../job3/book-rollup';
import type { TallyInputRow } from '../job3/tally';

const row = (id: number, video_id: string): TallyInputRow => ({
  id, video_id, item_key: 'q1', kind: 'yn', attempt: 1, addressed: true, stance: 'yes', quote_verified: true, choices: null, valid: true,
});

describe('book rollup', () => {
  it('keeps rows of mapped videos and drops excluded-channel and unmapped videos', () => {
    const personOf = new Map([['a', 'p1'], ['b', 'p2'], ['gone', 'p3']]);
    const kept = bookRows([row(1, 'a'), row(2, 'b'), row(3, 'gone'), row(4, 'nobody')], personOf, new Set(['gone']));
    expect(kept.map((r) => r.video_id)).toEqual(['a', 'b']);
  });

  it('handles more rows than a spread could take', () => {
    const many = Array.from({ length: 300_000 }, (_, i) => row(i, 'a'));
    expect(bookRows(many, new Map([['a', 'p1']]), new Set()).length).toBe(300_000);
  });

  it('pins the book totals and the deleted channel', () => {
    expect(EXPECTED).toEqual({ people: 3229, videos: 5523 });
    expect(EXCLUDED_CHANNELS).toContain('Life After Life NDE');
  });
});
