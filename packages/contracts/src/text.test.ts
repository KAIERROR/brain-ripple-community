import { describe, expect, test } from 'vitest';
import { cutForSending, cutText } from './text.ts';

describe('cutText (br/cut-text)', () => {
  test('keeps at most max UTF-16 units', () => {
    expect(cutText('abcdef', 3)).toBe('abc');
    expect(cutText('abc', 10)).toBe('abc');
    expect(cutText('abc', 0)).toBe('');
  });

  test('never ends on half an emoji', () => {
    // '😀' is two units: a cut at 3 would keep its first half.
    expect(cutText('ab😀c', 3)).toBe('ab');
    expect(cutText('ab😀c', 4)).toBe('ab😀');
    expect(JSON.stringify(cutText('😀'.repeat(5), 5))).toBe(JSON.stringify('😀😀'));
  });

  test('a negative cap keeps nothing instead of cutting from the end', () => {
    expect(cutText('abcdef', -2)).toBe('');
  });
});

describe('cutForSending', () => {
  // A fake GitHub token: 「ghp_」 and 36 letters and digits, as the API's rule wants it whole.
  const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

  test('text that fits is kept whole, so the API can mask the whole key', () => {
    const text = 'x'.repeat(400) + ' ' + token;
    expect(cutForSending(text, 500)).toBe(text);
  });

  test('a key cut anywhere leaves none of its start', () => {
    for (let at = 1; at <= token.length; at += 1) {
      const text = 'y'.repeat(100) + ' ' + token + ' and more words after it';
      const cut = cutForSending(text, 101 + at);
      expect(cut.length).toBeLessThanOrEqual(101 + at);
      expect(cut).not.toContain('ghp_');
      expect(cut).not.toContain(token.slice(4, 10));
      expect(cut.endsWith('…')).toBe(true);
    }
  });

  test('a key glued to text without a space before it goes with that text', () => {
    expect(cutForSending('我的金鑰是token=' + token + ' 請收好', 20)).toBe('我的金鑰是…');
  });

  test('a PEM block cut before its end is left out from its BEGIN line', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n'.repeat(20) + '-----END PRIVATE KEY-----';
    expect(cutForSending('看這把：\n' + pem, 200)).toBe('看這把：\n…');
  });

  test('never longer than max, never half an emoji, nothing for a cap of 0', () => {
    expect(cutForSending('句子 😀😀😀 結尾', 6)).toBe('句子 😀…');
    expect(cutForSending('abc def', 0)).toBe('');
  });
});
