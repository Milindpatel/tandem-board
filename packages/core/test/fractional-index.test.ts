import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FractionalIndexError, isValidKey, keyBetween, keyForIndex } from '../src/fractional-index.js';

describe('keyBetween', () => {
  it('generates keys at the open ends and between neighbours', () => {
    const mid = keyBetween(null, null);
    const before = keyBetween(null, mid);
    const after = keyBetween(mid, null);
    expect(before < mid && mid < after).toBe(true);
    const between = keyBetween(before, mid);
    expect(before < between && between < mid).toBe(true);
  });

  it('rejects invalid or out-of-order input', () => {
    expect(() => keyBetween('b', 'a')).toThrow(FractionalIndexError);
    expect(() => keyBetween('a', 'a')).toThrow(FractionalIndexError);
    expect(() => keyBetween('a0', null)).toThrow(FractionalIndexError);
    expect(() => keyBetween('a!', null)).toThrow(FractionalIndexError);
  });

  it('keeps a list strictly ordered under any sequence of random inserts (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.nat(), { minLength: 1, maxLength: 120 }), (choices) => {
        const keys: string[] = [];
        for (const choice of choices) {
          const index = choice % (keys.length + 1);
          const key = keyBetween(keys[index - 1] ?? null, keys[index] ?? null);
          expect(isValidKey(key)).toBe(true);
          keys.splice(index, 0, key);
        }
        for (let i = 1; i < keys.length; i++) expect((keys[i - 1] as string) < (keys[i] as string)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('stays short when appending repeatedly', () => {
    let last: string | null = null;
    for (let i = 0; i < 500; i++) last = keyBetween(last, null);
    expect((last as string).length).toBeLessThanOrEqual(10);
  });

  it('stays short and ordered when prepending repeatedly', () => {
    let first: string | null = null;
    for (let i = 0; i < 500; i++) {
      const next = keyBetween(null, first);
      expect(isValidKey(next)).toBe(true);
      if (first !== null) expect(next < first).toBe(true);
      first = next;
    }
    expect((first as string).length).toBeLessThanOrEqual(12);
  });
});

describe('keyForIndex', () => {
  it('skips equal neighbours produced by concurrent inserts', () => {
    const k = keyBetween(null, null);
    const sorted = [k, k, keyBetween(k, null)];
    const key = keyForIndex(sorted, 1);
    expect(key > k).toBe(true);
    expect(key < (sorted[2] as string)).toBe(true);
  });

  it('clamps out-of-range indices', () => {
    const a = keyBetween(null, null);
    expect(keyForIndex([a], 99) > a).toBe(true);
    expect(keyForIndex([a], -5) < a).toBe(true);
  });
});
