import {
  canonicalManifestPayload, decodeBase64Url, deriveManifestKeyId, encodeBase64Url,
} from '../../shared/manifest-signature';
import type { BankManifest } from '../../shared/types';
import type { WorkerBindings } from '../types';

let cached: { secret: string; signingKey: Promise<{ key: CryptoKey; keyId: string }> } | undefined;

async function importSigningKey(secret: string) {
  const key = await crypto.subtle.importKey('pkcs8', decodeBase64Url(secret), { name: 'Ed25519' }, true, ['sign']);
  const { x } = await crypto.subtle.exportKey('jwk', key) as JsonWebKey;
  if (!x) throw new Error('Ed25519 私钥缺少对应的公钥');
  return { key, keyId: await deriveManifestKeyId(decodeBase64Url(x, 32)) };
}

export async function signBanksManifest(manifest: BankManifest, env: WorkerBindings): Promise<BankManifest> {
  const secret = env.MANIFEST_SIGNING_KEY;
  if (secret === undefined) return manifest;
  // 按 secret 缓存导入结果，并发请求可共用。配置错误应由路由返回 503，避免降级成未签名清单。
  if (cached?.secret !== secret) cached = { secret, signingKey: importSigningKey(secret) };
  const { key, keyId } = await cached.signingKey;
  const signed = await crypto.subtle.sign('Ed25519', key, canonicalManifestPayload(manifest));
  return { ...manifest, signature: { alg: 'Ed25519', keyId, value: encodeBase64Url(new Uint8Array(signed)) } };
}
