import type { AccessCodeKind } from './types';

const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export const ACCESS_CODE_PREFIXES: Record<AccessCodeKind, 'INV' | 'PRV'> = {
  invite: 'INV',
  privilege: 'PRV',
};
export const ACCESS_CODE_ID_LENGTH = 5;
export const ACCESS_CODE_SECRET_LENGTH = 10;

export interface ParsedAccessCode {
  kind: AccessCodeKind;
  prefix: 'INV' | 'PRV';
  id: string;
  secret: string;
}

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

export function normalizeAccessCodeInput(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '');
}

export function parseAccessCode(input: string): ParsedAccessCode | null {
  const compact = normalizeAccessCodeInput(input);
  const match = /^(INV|PRV)([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{5})([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{10})$/.exec(compact);
  if (!match) return null;
  const prefix = match[1] as 'INV' | 'PRV';
  return {
    kind: prefix === 'INV' ? 'invite' : 'privilege',
    prefix,
    id: match[2],
    secret: match[3],
  };
}

export function formatAccessCode(kind: AccessCodeKind, id: string, secret: string): string {
  return `${ACCESS_CODE_PREFIXES[kind]}-${id.toUpperCase()}-${secret.toUpperCase()}`;
}
