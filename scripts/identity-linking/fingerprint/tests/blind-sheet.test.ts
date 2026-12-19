import { describe, expect, it } from 'vitest';
import { chunkDocs, siblingLine } from '../blind-sheet';

describe('blind sheet', () => {
  it('names the other fingerprints of the same person', () => {
    expect(siblingLine([{ nde_label: 'a' }], 0)).toBe('**Fingerprints of this person in this video:** 1 (this is number 1).');
    expect(siblingLine([{ nde_label: 'a' }, { nde_label: 'b' }, { nde_label: 'c' }], 1))
      .toBe('**Fingerprints of this person in this video:** 3 (this is number 2; the others: a, c).');
    expect(siblingLine([{ nde_label: 'a' }, {}], 0)).toBe('**Fingerprints of this person in this video:** 2 (this is number 1; the other: ?).');
  });
  it('chunks items into sheets', () => {
    expect(chunkDocs(['1', '2', '3'], 2)).toEqual(['1\n\n2', '3']);
    expect(chunkDocs([], 2)).toEqual([]);
  });
});
