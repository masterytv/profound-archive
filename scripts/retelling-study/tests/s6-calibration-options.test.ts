import { describe, expect, it } from 'vitest';
import { sizesOf } from '../s6/build-pilot-marking';
import { SAMPLE_SIZES } from '../s6/pilot-config';

describe('s6 build: sample-size options for a calibration build', () => {
  it('defaults to the PROTOCOL 8a sizes', () => {
    expect(sizesOf({})).toEqual({ s2: SAMPLE_SIZES.s2, s3: SAMPLE_SIZES.s3, s4: SAMPLE_SIZES.s4 });
  });
  it('takes whole numbers, including 0', () => {
    expect(sizesOf({ 's2-size': '0', 's3-size': '0', 's4-size': '100' })).toEqual({ s2: 0, s3: 0, s4: 100 });
  });
  it('refuses anything else', () => {
    expect(() => sizesOf({ 's4-size': '-1' })).toThrow(/whole number/);
    expect(() => sizesOf({ 's4-size': '1.5' })).toThrow(/whole number/);
    expect(() => sizesOf({ 's2-size': 'ten' })).toThrow(/whole number/);
  });
});
