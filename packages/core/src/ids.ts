const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** URL-safe random id using the platform CSPRNG (works in browsers and Node 20+). */
export function randomId(length = 12): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  // 62 * 4 = 248, so rejecting bytes >= 248 keeps the distribution uniform.
  for (let i = 0; i < bytes.length; i++) {
    let b = bytes[i] as number;
    while (b >= 248) {
      const retry = new Uint8Array(1);
      globalThis.crypto.getRandomValues(retry);
      b = retry[0] as number;
    }
    out += ALPHABET[b % 62];
  }
  return out;
}
