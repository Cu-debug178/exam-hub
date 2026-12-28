#!/usr/bin/env node
import { createHash, generateKeyPairSync } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const secret = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
const { x } = publicKey.export({ format: 'jwk' });
// 必须与 src/shared/manifest-signature.ts 一致，避免 App 找不到 Worker 使用的密钥 ID。
const keyId = createHash('sha256').update(Buffer.from(x, 'base64url')).digest('base64url').slice(0, 16);

console.log('【私钥警告】本次私钥只显示一次。请立即存入 Workers secret，勿入库，勿截图、外传或写入日志。');
console.log(secret);
console.log('\n请运行 npx wrangler secret put MANIFEST_SIGNING_KEY，按提示粘贴上面的私钥。');
console.log('\n将以下公钥条目粘贴到 src/client/lib/manifest-keys.ts 的 MANIFEST_PUBLIC_KEYS 对象中。');
console.log('  ' + JSON.stringify(keyId) + ': ' + JSON.stringify(x) + ',');
