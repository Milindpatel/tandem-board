/**
 * Fractional indexing for ordered lists in a CRDT.
 *
 * Every item carries a position key; the list order is the lexicographic order
 * of keys (ties broken by item id). Inserting between two neighbours only needs
 * a new key strictly between theirs, so a move is a single field write and
 * concurrent moves never require renumbering the whole list.
 *
 * Keys are base-62 strings that never end in the smallest digit, which
 * guarantees there is always room to generate a key before any other key.
 * Based on David Greenspan's "Implementing Fractional Indexing".
 */

export const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const SMALLEST = DIGITS[0] as string;
export const MAX_KEY_LENGTH = 64;

export class FractionalIndexError extends Error {
  override readonly name = 'FractionalIndexError';
}

export function isValidKey(key: string): boolean {
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) return false;
  if (key.endsWith(SMALLEST)) return false;
  for (const ch of key) if (!DIGITS.includes(ch)) return false;
  return true;
}

function digitValue(ch: string | undefined, fallback: number): number {
  return ch === undefined ? fallback : DIGITS.indexOf(ch);
}

/** Midpoint of a and b, where a < b, "" means -infinity and null means +infinity. */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? SMALLEST) === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = digitValue(a[0], 0);
  const digitB = b !== null ? digitValue(b[0], DIGITS.length) : DIGITS.length;
  if (digitB - digitA > 1) {
    return DIGITS[Math.round((digitA + digitB) / 2)] as string;
  }
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return (DIGITS[digitA] as string) + midpoint(a.slice(1), null);
}

/** Smallest-effort key strictly greater than `key`. */
function increment(key: string): string {
  const d = DIGITS.indexOf(key[0] as string);
  if (d < DIGITS.length - 1) return DIGITS[d + 1] as string;
  const rest = key.slice(1);
  return (key[0] as string) + (rest ? increment(rest) : (DIGITS[1] as string));
}

/** Smallest-effort key strictly less than `key` (never ending in the smallest digit). */
function decrement(key: string): string {
  const d = DIGITS.indexOf(key[0] as string);
  if (d > 1) return DIGITS[d - 1] as string;
  if (d === 1) return SMALLEST + (DIGITS[DIGITS.length - 1] as string);
  // Leading smallest digit: a valid key never ends in it, so `rest` is non-empty.
  return SMALLEST + decrement(key.slice(1));
}

/**
 * Generate a key strictly between `before` and `after`.
 * Pass null for an open end (start or end of the list).
 */
export function keyBetween(before: string | null, after: string | null): string {
  if (before !== null && !isValidKey(before)) throw new FractionalIndexError(`invalid key: ${before}`);
  if (after !== null && !isValidKey(after)) throw new FractionalIndexError(`invalid key: ${after}`);
  if (before !== null && after !== null && before >= after) {
    throw new FractionalIndexError(`keys out of order: ${before} >= ${after}`);
  }
  // Appends and prepends are by far the most common inserts on a board, so they
  // step one digit instead of bisecting; keys then grow by ~1 char per 60 ops.
  const key =
    after === null && before !== null
      ? increment(before)
      : before === null && after !== null
        ? decrement(after)
        : midpoint(before ?? '', after);
  if (key.length > MAX_KEY_LENGTH) {
    throw new FractionalIndexError('key space exhausted between neighbours; rebalance required');
  }
  return key;
}

/**
 * Key for inserting at `index` into a list whose positions are already sorted.
 * Neighbours with identical keys (possible after concurrent inserts) are
 * skipped so the result is always strictly ordered against its neighbours.
 */
export function keyForIndex(sortedKeys: readonly string[], index: number): string {
  const clamped = Math.max(0, Math.min(index, sortedKeys.length));
  const before = clamped > 0 ? (sortedKeys[clamped - 1] as string) : null;
  let afterIdx = clamped;
  while (afterIdx < sortedKeys.length && before !== null && (sortedKeys[afterIdx] as string) <= before) {
    afterIdx++;
  }
  const after = afterIdx < sortedKeys.length ? (sortedKeys[afterIdx] as string) : null;
  return keyBetween(before, after);
}
