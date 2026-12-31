import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.sql')) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts') && !specifier.endsWith('.ts')) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.sql')) {
      const text = readFileSync(fileURLToPath(url), 'utf8');
      return {
        format: 'module',
        source: `export default ${JSON.stringify(text)};`,
        shortCircuit: true,
      };
    }
    return next(url, context);
  },
});

const { defaultGovernanceConfig, sanitizeGovernanceConfig } = await import('../src/worker/lib/governance.ts');
const { scanSensitiveWords, stripExternalMedia } = await import('../src/worker/lib/moderation.ts');
const { validateSharedBankPayload, SHARED_MAX_QUESTIONS } = await import('../src/worker/lib/shared-banks-store.ts');
const { validFenluPayload } = await import('../src/shared/fenlu.ts');

test('敏感词筛查：归一化变体拦截 + 学术白名单保护毛概与CS术语', () => {
  const cfg = defaultGovernanceConfig();
  assert.equal(scanSensitiveWords(['操作系统中的死锁和杀死进程概念'], cfg).ok, true);
  assert.equal(scanSensitiveWords(['毛泽东思想与新民主主义革命的统一战线'], cfg).ok, true);
  assert.equal(scanSensitiveWords(['暴力破解与木马攻击漏洞分析'], cfg).ok, true);

  assert.equal(scanSensitiveWords(['加微信领取内部资料'], cfg).ok, false);
  assert.equal(scanSensitiveWords(['加·微\u200b信·领·取'], cfg).ok, false);

  const custom = sanitizeGovernanceConfig({ customSensitiveWords: ['测试禁词'] });
  assert.equal(scanSensitiveWords(['这是测 试 禁 词'], custom).ok, false);
});

test('外链媒体清洗：屏蔽远程 http(s) 图片与 javascript: 协议', () => {
  const dirty = '正文 ![tracker](https://evil.example/a.png) javascript:alert(1) ![local](/img/ok.png)';
  const clean = stripExternalMedia(dirty);
  assert.ok(!clean.includes('https://evil.example'));
  assert.ok(!clean.toLowerCase().includes('javascript:'));
  assert.ok(clean.includes('/img/ok.png'));
});

test('共享题库校验：保留分录题并执行 1,000 题上限', () => {
  const fenluStem = ['补全代码', '```java', 'String a = ______1______;', 'int b = ______2______;', '```'].join('\n');
  const ok = validateSharedBankPayload({
    sharedTitle: 'JavaWeb 分录自测整理',
    subjectId: 'javaee',
    placement: 'subject',
    questions: [
      { id: 'f1', type: 'fenlu', stem: fenluStem, correctAnswer: ['"hi"', '1'] },
    ],
  });
  assert.equal(ok.ok, true);
  assert.equal(validFenluPayload('other', { type: 'fenlu', stem: fenluStem, correctAnswer: ['"hi"', '1'] }), false);
  assert.equal(
    validFenluPayload('local', { type: 'fenlu', stem: fenluStem, correctAnswer: ['"hi"', '1'] }, { allowAnySubject: true }),
    true
  );

  const tooMany = Array.from({ length: SHARED_MAX_QUESTIONS + 1 }, (_, i) => ({
    id: `q-${i}`,
    type: 'judge',
    stem: `题目 ${i}`,
    correctAnswer: 'T',
  }));
  const rejected = validateSharedBankPayload({
    sharedTitle: '超大共享题库',
    questions: tooMany,
  });
  assert.equal(rejected.ok, false);
});
