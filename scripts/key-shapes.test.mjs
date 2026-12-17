import { expect, test } from 'vitest';

const { credentialRules } = await import('../packages/audit/src/credentials.ts');
const { keyShapes, looksLikeKey } = await import('../apps/web/src/composer/key-shapes.ts');

test('the boxes refuse the same key shapes that the server masks', () => {
  expect(keyShapes).toEqual([...credentialRules.map(rule => rule.mask ?? rule.source), String.raw`lk_[0-9a-f]{32}`]);
});

test('a key is recognised inside a sentence, ordinary text is not', () => {
  // Made up here, in pieces, so that no scanner takes them for real keys.
  const keys = ['sk-' + 'ant-api03-' + 'a1B2'.repeat(6), 'AKIA' + 'ABCD'.repeat(4), 'ghp_' + 'a1B2'.repeat(9), 'AIza' + 'a1B2c'.repeat(7),
    'lk_' + '0a'.repeat(16), 'postgres://app:' + 'not-a-real-one' + '@db.example/app'];
  for (const key of keys) expect(looksLikeKey(`我的金鑰是 ${key}，幫我設定`), key.slice(0, 5)).toBe(true);
  for (const text of ['幫我整理三點', 'sk-learn 怎麼安裝？', 'Basic authentication 是什麼', 'https://example.com/a:b?c=d@e', '@[產品經理](agt_product_01) 看一下']) {
    expect(looksLikeKey(text), text).toBe(false);
  }
});
