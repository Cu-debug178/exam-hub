const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** 排除容易混淆的字符，拒绝不完整的最后一组，避免取模偏差。 */
export function randomKeyPart(length: number): string {
  let result = '';
  const limit = 256 - (256 % ALPHABET.length);
  while (result.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) {
      if (b < limit) result += ALPHABET[b % ALPHABET.length];
      if (result.length === length) break;
    }
  }
  return result;
}

export function parseLimitedKey(key: string) {
  const compact = key.toUpperCase().replace(/[\s-]/g, '');
  if (!/^OTK[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{15}$/.test(compact)) return null;
  return { id: compact.slice(3, 8), secret: compact.slice(8) };
}
