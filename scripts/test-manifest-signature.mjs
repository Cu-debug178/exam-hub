import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  canonicalManifestPayload, decodeBase64Url, deriveManifestKeyId, encodeBase64Url,
  verifyEd25519, verifyManifestSignature,
} from '../src/shared/manifest-signature.ts';

const bank = (id) => ({
  id, file: '/banks/' + id + '.json', sha256: 'ab'.repeat(32), bytes: 66, questionCount: 2, version: 'ab'.repeat(6),
});
const manifest = {
  schema: 1, generatedAt: '2026-01-10T00:00:00.000Z', catalogVersion: 'ab'.repeat(6),
  banks: { b: bank('b'), a: bank('a') },
};

function changeBank(field, value) {
  return { ...manifest, banks: { ...manifest.banks, a: { ...manifest.banks.a, [field]: value } } };
}

const changedManifests = [
  { ...manifest, schema: 2 },
  { ...manifest, generatedAt: '2026-01-11T00:00:00.000Z' },
  { ...manifest, catalogVersion: 'ba'.repeat(6) },
  { ...manifest, banks: { a: bank('a') } },
  { ...manifest, banks: { b: bank('b'), c: { ...bank('a'), id: 'c' } } },
  changeBank('file', '/banks/other.json'),
  changeBank('source', 'override'),
  changeBank('sha256', 'ff'.repeat(32)),
  changeBank('bytes', 67),
  changeBank('questionCount', 3),
  changeBank('version', 'ba'.repeat(6)),
];

test('UTF-8 规范载荷固定字段、排序及等价写法，签名字段不参与', () => {
  const expectedBanks = ['a', 'b'].map((id) => ({ id, file: '/banks/' + id + '.json', source: 'static',
    sha256: 'ab'.repeat(32), bytes: 66, questionCount: 2, version: 'ab'.repeat(6) }));
  const expected = 'exam-hub:banks-manifest:v1\n' + JSON.stringify({
    schema: 1, generatedAt: manifest.generatedAt, catalogVersion: manifest.catalogVersion, banks: expectedBanks,
  });
  const original = canonicalManifestPayload(manifest);
  assert.equal(new TextDecoder().decode(original), expected);
  const reordered = { banks: {
    a: Object.fromEntries(Object.entries({ ...manifest.banks.a, source: 'static', sha256: 'AB'.repeat(32) }).reverse()),
    b: manifest.banks.b,
  }, catalogVersion: manifest.catalogVersion, generatedAt: manifest.generatedAt, schema: 1, signature: {} };
  assert.deepEqual(canonicalManifestPayload(reordered), original);
  for (const changed of changedManifests) assert.notDeepEqual(canonicalManifestPayload(changed), original);
  const numeric = { ...manifest, banks: { 2: bank('2'), 10: bank('10') } };
  const [, json] = new TextDecoder().decode(canonicalManifestPayload(numeric)).split('\n');
  assert.deepEqual(JSON.parse(json).banks.map(({ id }) => id), ['10', '2']);
});

// RFC 8032 §7.1 TEST 1 与 TEST 2。仅使用标准公开的验签向量，不保存向量私钥。
const vectors = [
  ['d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', '',
    'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155' +
    '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'],
  ['3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c', '72',
    '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da' +
    '085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00'],
].map((vector) => vector.map((hex) => Uint8Array.from(Buffer.from(hex, 'hex'))));

test('两组 RFC 8032 向量通过 WebCrypto 与纯 TS', async (t) => {
  const verify = t.mock.method(crypto.subtle, 'verify');
  for (const [key, payload, signature] of vectors) {
    assert.equal(await verifyEd25519(payload, signature, key, { forcePureTs: true }), true);
    assert.equal(await verifyEd25519(payload, signature, key), true);
  }
  assert.equal(verify.mock.callCount(), vectors.length);
  assert.ok(verify.mock.calls.every(({ result }) => result instanceof Promise));
  assert.deepEqual(await Promise.all(verify.mock.calls.map(({ result }) => result)), [true, true]);
});

test('WebCrypto 不支持 Ed25519 时自动回退，明确拒签时直接返回', async (t) => {
  const [key, payload, signature] = vectors[0];
  await t.test('importKey 不支持', async (t) => {
    t.mock.method(crypto.subtle, 'importKey', async () => { throw new DOMException('', 'NotSupportedError'); });
    assert.equal(await verifyEd25519(payload, signature, key), true);
    assert.equal(await verifyEd25519(Uint8Array.of(1), signature, key), false);
  });
  await t.test('verify 返回 false', async (t) => {
    t.mock.method(crypto.subtle, 'verify', async () => false);
    assert.equal(await verifyEd25519(payload, signature, key), false);
  });
});

test('完整清单签名、篡改、未知或无签名和不规范格式', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { x } = publicKey.export({ format: 'jwk' });
  const keyId = await deriveManifestKeyId(decodeBase64Url(x, 32));
  const keyring = { [keyId]: x };
  const signed = { ...manifest, signature: { alg: 'Ed25519', keyId,
    value: sign(null, canonicalManifestPayload(manifest), privateKey).toString('base64url') } };
  const sig = signed.signature;
  const damaged = decodeBase64Url(sig.value, 64);
  damaged[32] ^= 1;
  for (const forcePureTs of [false, true]) {
    const verify = (m, keys = keyring) => verifyManifestSignature(m, keys, { forcePureTs });
    assert.equal(await verify(signed), 'valid');
    for (const changed of changedManifests) assert.equal(await verify({ ...changed, signature: sig }), 'invalid');
    assert.equal(await verify(manifest), 'unsigned');
    assert.equal(await verify(signed, {}), 'unknown-key');
    assert.equal(await verify({ ...manifest, signature: { ...sig, keyId: 'constructor' } }), 'unknown-key');
    for (const signature of [null, {}, { ...sig, alg: 'other' }, { ...sig, value: sig.value + '=' },
      { ...sig, value: sig.value.slice(1) }, { ...sig, value: encodeBase64Url(damaged) }]) {
      assert.equal(await verify({ ...manifest, signature }), 'invalid');
    }
    assert.equal(await verify(signed, { [keyId]: 'AA' }), 'invalid');
  }
});

test('两条路径都拒绝 S >= L、小阶点与非规范点编码', async () => {
  const [key, payload, signature] = vectors[0];
  const scalarL = Buffer.from('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010', 'hex');
  const identity = new Uint8Array(32);
  identity[0] = 1;
  const negativeZero = identity.slice();
  negativeZero[31] = 128;
  const nonCanonicalY = new Uint8Array(32).fill(255);
  nonCanonicalY[0] = 237;
  nonCanonicalY[31] = 127;
  const badS = signature.slice();
  badS.set(scalarL, 32);
  const pointOfOrderFour = new Uint8Array(32);
  for (const forcePureTs of [false, true]) {
    const verify = (sig, pub = key) => verifyEd25519(payload, sig, pub, { forcePureTs });
    assert.equal(await verify(badS), false);
    for (const invalid of [identity, negativeZero, nonCanonicalY, pointOfOrderFour]) {
      assert.equal(await verify(signature, invalid), false);
      const badR = signature.slice();
      badR.set(invalid, 0);
      assert.equal(await verify(badR), false);
    }
  }
});

test('base64url 严格检查字符、长度和尾部填充位', () => {
  assert.equal(encodeBase64Url(Uint8Array.of(251, 255)), '-_8');
  assert.deepEqual(decodeBase64Url('-_8', 2), Uint8Array.of(251, 255));
  for (const text of ['+/8', '-_8=', '-_8\n', '-_9', '-']) assert.throws(() => decodeBase64Url(text));
  assert.throws(() => decodeBase64Url('-_8', 3));
});

test('生成脚本的 PKCS8 与公钥匹配，keyId 与共享派生一致', async (t) => {
  // 仅在内存捕获脚本输出，避免让测试日志留下生成的密钥。
  const lines = [];
  const log = t.mock.method(console, 'log', (line) => lines.push(line));
  try { await import('./gen-manifest-key.mjs'); } finally { log.mock.restore(); }
  const [, keyId, publicKey] = /^\s*"([\w-]{16})": "([\w-]{43})",$/.exec(lines.at(-1)) ?? [];
  assert.ok(keyId && publicKey, '脚本应生成可粘贴的公钥条目');
  const secret = createPrivateKey({ key: decodeBase64Url(lines[1]), format: 'der', type: 'pkcs8' });
  assert.ok(createPublicKey(secret).export({ format: 'jwk' }).x === publicKey);
  assert.equal(await deriveManifestKeyId(decodeBase64Url(publicKey, 32)), keyId);
});
