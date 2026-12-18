import { expect, test } from 'vitest';

const { credentialRules } = await import('../packages/audit/src/credentials.ts');
const { basicCredential: serverBasic, maskSecrets } = await import('../packages/audit/src/secret-mask.ts');
const { basicCredential, keyShapes, looksLikeKey } = await import('../apps/web/src/composer/key-shapes.ts');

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

// Made up here: a 「Basic」 token that decodes to user:password, the shape the server masks.
const fakeBasic = 'Basic ' + btoa('demo' + ':' + 'not-a-real-one');
const basicSentences = ['Basic JavaScript 教學', 'Basic TypeScript 怎麼學', 'BASIC PROGRAMMING', '請幫我看 basic HTML/CSS'];

test('a sentence with 「Basic」 in it is sent, a 「Basic」 user and password is not, wherever it stands', () => {
  for (const text of basicSentences) expect(looksLikeKey(text), text).toBe(false);
  for (const text of [`登入用 ${fakeBasic}`, `請幫我看 basic HTML/CSS，登入用 ${fakeBasic}`, `Basic JavaScript 教學 ${fakeBasic}`]) {
    expect(looksLikeKey(text), text).toBe(true);
  }
});

test('a key right after 「Basic 」 is not sent when the 「Basic」 part is not a password', () => {
  // 「Basic AKIA…」 is read as a 「Basic」 token first; it does not decode to user:password, so the search goes on
  // from the next letter and finds the key that starts right after the space.
  const key = 'AKIA' + 'ABCD'.repeat(4);
  expect(basicCredential(`Basic ${key}`)).toBe(false);
  for (const text of [`Basic ${key}`, `登入用 basic ${key}`]) expect(looksLikeKey(text), text).toBe(true);
});

// `echo user:password | base64` adds a line break before encoding: \n, or \r\n on Windows.
const demo = 'demo' + ':' + 'not-a-real-one';

test('a 「Basic」 user and password that ends in one or more line breaks is not sent', () => {
  for (const end of ['\n', '\n\n', '\n\n\n']) expect(looksLikeKey(`登入用 Basic ${btoa(demo + end)}`), JSON.stringify(end)).toBe(true);
});

test('a 「Basic」 user and password that ends in a Windows line break is not sent', () => {
  for (const end of ['\r\n', '\r\n\r\n']) expect(looksLikeKey(`登入用 Basic ${btoa(demo + end)}`), JSON.stringify(end)).toBe(true);
});

test('a 「Basic」 user and password with a tab in the password is not sent', () => {
  expect(looksLikeKey(`登入用 Basic ${btoa('demo' + ':' + 'not-a\treal-one')}`)).toBe(true);
});

test('a 「Basic」 token with a line break in the middle, or other control characters, is sent', () => {
  for (const plain of ['demo' + ':' + 'not-a\nreal-one', 'demo\r\n:' + 'not-a-real-one', demo + '\u0001', demo + '\n\u0001']) {
    expect(basicCredential('Basic ' + btoa(plain)), JSON.stringify(plain)).toBe(false);
    expect(looksLikeKey(`登入用 Basic ${btoa(plain)}`), JSON.stringify(plain)).toBe(false);
  }
});

test('a 「Basic」 user and password after a 「Basic」 that is not one is still not sent', () => {
  for (const end of ['\n', '\r\n']) expect(looksLikeKey(`請幫我看 basic HTML/CSS，登入用 Basic ${btoa(demo + end)}`), JSON.stringify(end)).toBe(true);
});

test('a 「Basic」 token with a long run of line breaks before its last letter is read in under a second', () => {
  const started = performance.now();
  expect(basicCredential('Basic ' + btoa('\n'.repeat(200_000) + 'x'))).toBe(false);
  expect(performance.now() - started).toBeLessThan(1000);
});

test('the boxes take the second look at 「Basic」 the way the server does', () => {
  const tokens = [...basicSentences, fakeBasic, 'basic ' + btoa('demo' + ':' + 'x').replace(/=+$/, ''), 'Basic ' + btoa('ab'),
    'Basic ' + btoa('a:'), 'Basic ' + btoa('x:\u0001y'), 'Basic Zm9vYmFyYmF6', 'Basic abcdefghi',
    'Basic ' + btoa('demo:x\n'), 'Basic ' + btoa('demo:x\r\n'), 'Basic ' + btoa('demo:x\n\n'), 'Basic ' + btoa('demo:x\r\n\r\n'),
    'Basic ' + btoa('de\tmo:x'), 'Basic ' + btoa('demo:x\ny'), 'Basic ' + btoa('demo:x\n\u0001')];
  for (const token of tokens) expect(basicCredential(token), token).toBe(serverBasic(token));
  // The whole text too: what the server would mask, the boxes refuse.
  for (const text of [...basicSentences, `請幫我看 basic HTML/CSS，登入用 ${fakeBasic}`, 'Basic authentication 是什麼', '幫我整理三點']) {
    expect(looksLikeKey(text), text).toBe(maskSecrets(text).value !== text);
  }
});
