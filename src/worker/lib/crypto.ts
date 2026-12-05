const SALT_BYTES = 16;
const DERIVED_BITS = 256;
const PBKDF2_ITERATIONS = 100_000;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const byteLen = hex.length / 2;
  const out = new Uint8Array(new ArrayBuffer(byteLen));
  for (let i = 0; i < byteLen; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomHex(byteLen: number): string {
  const buf = new Uint8Array(new ArrayBuffer(byteLen));
  crypto.getRandomValues(buf);
  return toHex(buf);
}

/**
 * Matches legacy `_legacy/functions/_auth.js` PBKDF2-SHA256 parameters exactly
 * (16-byte salt, 100,000 iterations, 256-bit output, lowercase hex encoding)
 * so existing production accounts log in seamlessly without password resets.
 */
export async function hashPassword(
  password: string,
  saltHex?: string
): Promise<{ saltHex: string; hashHex: string }> {
  let salt: Uint8Array<ArrayBuffer>;
  if (saltHex !== undefined) {
    if (!saltHex || saltHex.length % 2 !== 0 || !HEX_PATTERN.test(saltHex)) {
      throw new Error('Invalid password salt format');
    }
    salt = fromHex(saltHex);
  } else {
    salt = new Uint8Array(new ArrayBuffer(SALT_BYTES));
    crypto.getRandomValues(salt);
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    DERIVED_BITS
  );

  return {
    saltHex: toHex(salt),
    hashHex: toHex(new Uint8Array(bits)),
  };
}

export async function verifyPassword(password: string, saltHex: string, storedHash: string): Promise<boolean> {
  if (!storedHash) return false;
  try {
    const { hashHex } = await hashPassword(password, saltHex);
    const encoder = new TextEncoder();
    const [computed, stored] = await Promise.all([
      crypto.subtle.digest('SHA-256', encoder.encode(hashHex)),
      crypto.subtle.digest('SHA-256', encoder.encode(storedHash)),
    ]);
    return crypto.subtle.timingSafeEqual(computed, stored);
  } catch {
    // A damaged legacy salt must produce the same login response as an incorrect password.
    return false;
  }
}
