import type { BankManifest } from './types';

export interface ManifestSignature {
  alg: 'Ed25519';
  keyId: string;
  value: string;
}

export function canonicalManifestPayload(manifest: BankManifest): Uint8Array<ArrayBuffer> {
  const { schema, generatedAt, catalogVersion } = manifest;
  // 用数组保留按 ID 排定的顺序，避免纯数字 ID 被 JSON 对象按整数键重排。
  const banks = Object.values(manifest.banks)
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(({ id, file, source = 'static', sha256, bytes, questionCount, version }) =>
      ({ id, file, source, sha256: sha256.toLowerCase(), bytes, questionCount, version }));
  const text = 'exam-hub:banks-manifest:v1\n' + JSON.stringify({ schema, generatedAt, catalogVersion, banks });
  // Worker 的类型声明未区分 TextEncoder 的缓冲区，实际返回的一定是 ArrayBuffer。
  return new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
}

/** signature 单独校验，这里只检查参与签名和更新计划的字段。 */
export function isBankManifest(value: unknown): value is BankManifest {
  const m = value as BankManifest | null | undefined;
  return m?.schema === 1 && typeof m.generatedAt === 'string' && Number.isFinite(Date.parse(m.generatedAt)) &&
    typeof m.catalogVersion === 'string' && !!m.banks && typeof m.banks === 'object' && !Array.isArray(m.banks) &&
    Object.entries(m.banks).every(([id, e]) =>
      /^[a-zA-Z0-9_-]{1,64}$/.test(id) && id.toLowerCase() !== 'local-manifest' && e?.id === id &&
      typeof e.file === 'string' && (e.source === undefined || e.source === 'static' || e.source === 'override') &&
      typeof e.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(e.sha256) &&
      Number.isSafeInteger(e.bytes) && e.bytes > 0 && Number.isSafeInteger(e.questionCount) && e.questionCount >= 0 &&
      typeof e.version === 'string');
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64Url(value: string, expectedBytes?: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || /[^A-Za-z0-9_-]/.test(value) || value.length % 4 === 1 ||
      (expectedBytes !== undefined && value.length !== Math.ceil(expectedBytes * 4 / 3))) {
    throw new Error('base64url 格式或长度无效');
  }
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  // atob 会忽略尾部未使用的位，重编码确保每段字节只有一种表示。
  if (encodeBase64Url(bytes) !== value) throw new Error('base64url 编码不规范');
  return bytes;
}

export async function deriveManifestKeyId(rawPublicKey: Uint8Array<ArrayBuffer>): Promise<string> {
  if (rawPublicKey.length !== 32) throw new Error('Ed25519 公钥必须为 32 字节');
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', rawPublicKey))).slice(0, 16);
}

// RFC 8032 §5.1。这里只处理公开数据的验签，私钥操作始终由宿主加密库完成。
const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const SQRT_MINUS_ONE = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;
const Y_MASK = (1n << 255n) - 1n;

const mod = (x: bigint) => ((x % P) + P) % P;

function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  for (; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) result = mod(result * base);
    base = mod(base * base);
  }
  return result;
}

function littleEndian(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

// 扩展坐标 (X, Y, Z, T) 让点加法和标量乘法无需逐步求逆。
interface Point { x: bigint; y: bigint; z: bigint; t: bigint }
const affine = (x: bigint, y: bigint): Point => ({ x, y, z: 1n, t: mod(x * y) });
const IDENTITY = affine(0n, 1n);
const BASE = affine(
  15112221349535400772501151409588531511454012693041857206046113283949847762202n,
  46316835694926478169428394003475163141307993866256225615783033603165251855960n,
);

function add(p: Point, q: Point): Point {
  const a = mod((p.y - p.x) * (q.y - q.x));
  const b = mod((p.y + p.x) * (q.y + q.x));
  const c = mod(2n * D * p.t * q.t);
  const d = mod(2n * p.z * q.z);
  return { x: mod((b - a) * (d - c)), y: mod((d + c) * (b + a)), z: mod((d - c) * (d + c)), t: mod((b - a) * (b + a)) };
}

function multiply(point: Point, scalar: bigint): Point {
  let sum = IDENTITY;
  for (; scalar > 0n; scalar >>= 1n) {
    if (scalar & 1n) sum = add(sum, point);
    point = add(point, point);
  }
  return sum;
}

function equal(a: Point, b: Point): boolean {
  return mod(a.x * b.z - b.x * a.z) === 0n && mod(a.y * b.z - b.y * a.z) === 0n;
}

function decodePoint(bytes: Uint8Array): Point | null {
  const n = littleEndian(bytes);
  const sign = n >> 255n;
  const y = n & Y_MASK;
  if (y >= P) return null;
  const yy = mod(y * y);
  const u = mod(yy - 1n);
  const v = mod(D * yy + 1n);
  // 计算 u/v 的平方根并复核曲线方程，拒绝未编码曲线点的输入。
  const v3 = mod(v * v * v);
  let x = mod(u * v3 * pow(mod(u * v3 * v3 * v), (P - 5n) / 8n));
  if (mod(v * x * x - u) !== 0n) x = mod(x * SQRT_MINUS_ONE);
  if (mod(v * x * x - u) !== 0n || (x === 0n && sign === 1n)) return null;
  if ((x & 1n) !== sign) x = P - x;
  const point = affine(x, y);
  return equal(multiply(point, 8n), IDENTITY) ? null : point;
}

type VerifyOptions = { forcePureTs?: boolean };

/** @internal RFC 8032 向量与清单使用同一验签入口。 */
export async function verifyEd25519(
  payload: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>, publicKey: Uint8Array<ArrayBuffer>,
  options: VerifyOptions = {},
): Promise<boolean> {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  const s = littleEndian(signature.subarray(32));
  if (s >= L) return false;
  const rBytes = signature.subarray(0, 32);
  // 旧宿主对非规范编码的接受范围可能不同，两条路径先共用严格的点和标量检查。
  const r = decodePoint(rBytes);
  const a = decodePoint(publicKey);
  if (!r || !a) return false;

  if (!options.forcePureTs) {
    try {
      const key = await crypto.subtle.importKey('raw', publicKey, { name: 'Ed25519' }, false, ['verify']);
      return await crypto.subtle.verify('Ed25519', key, signature, payload);
    } catch {
      // 缺少 Ed25519 的 WebView 仍可用宿主的 SHA-512，验签返回 false 时无需重试。
    }
  }

  const digestInput = new Uint8Array(64 + payload.length);
  digestInput.set(rBytes);
  digestInput.set(publicKey, 32);
  digestInput.set(payload, 64);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', digestInput));
  const k = littleEndian(digest) % L;
  return equal(multiply(BASE, s), add(r, multiply(a, k)));
}

export async function verifyManifestSignature(
  manifest: BankManifest, keyring: Record<string, string>, options?: VerifyOptions,
): Promise<'valid' | 'invalid' | 'unsigned' | 'unknown-key'> {
  const sig = manifest.signature;
  if (sig === undefined) return 'unsigned';
  if (sig?.alg !== 'Ed25519' || typeof sig.keyId !== 'string' || !sig.keyId) return 'invalid';
  try {
    const signature = decodeBase64Url(sig.value, 64);
    if (!Object.hasOwn(keyring, sig.keyId)) return 'unknown-key';
    if (!isBankManifest(manifest)) return 'invalid';
    const publicKey = decodeBase64Url(keyring[sig.keyId], 32);
    return await verifyEd25519(canonicalManifestPayload(manifest), signature, publicKey, options) ? 'valid' : 'invalid';
  } catch {
    return 'invalid';
  }
}
