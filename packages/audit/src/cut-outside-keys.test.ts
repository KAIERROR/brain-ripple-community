// Copyright (c) 2026 貝爾科技有限公司
// cutting a text without cutting through a key. Fake keys only, built at run time so no file holds a whole credential.
import { cutText } from '@brain-ripple/contracts/text';
import { expect, test } from 'vitest';
import { cutOutsideKeys, partOutsideKeys } from './cut-outside-keys.ts';
import { maskSecrets, maskedText } from './secret-mask.ts';

const repeat = (text: string, length: number) => text.repeat(Math.ceil(length / text.length)).slice(0, length);
const alnum = (length: number) => repeat('a1B2c3D4e5F6g7H8', length);
const akia = 'AKIA' + repeat('ABCDEFGHIJ0123456789', 16);
const begins = '-----BEGIN ' + 'PRIVATE KEY-----';
const ends = '-----END ' + 'PRIVATE KEY-----';
const options = { bridgeToken: 'fakeBridge0' + alnum(32), serverSecrets: ['made-up server secret 0123456789'] };

const keys: [name: string, key: string][] = [
  ['a key of one word', akia],
  ['a key with a hidden character in it', akia.slice(0, 9) + '\u200b' + akia.slice(9)],
  ['a token of three parts', 'eyJ' + alnum(30) + '.eyJ' + alnum(40) + '.' + alnum(43)],
  ['a key behind a word', 'Bearer ' + alnum(40)],
  ['a name and a password in base64', 'Basic ' + 'dXNlcjpwYXNzd29yZA=='],
  ['the password of an address', 'https://user:' + 'fake-pass-123' + '@host.test/path'],
  ['a key in the password of an address', 'https://user:' + 'fake' + '-' + akia + '-123' + '@host.test/path'],
  ['a private key', begins + '\nMIIB' + alnum(60) + '\n' + ends],
  ['a PuTTY key file', 'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPublic-Lines: 1\nAAAA' + alnum(40)
    + '\nPrivate-Lines: 1\n' + alnum(48) + '\nPrivate-MAC: ' + repeat('0123456789abcdef', 64)],
  ['the token of the Bridge', options.bridgeToken],
  ['a secret of the server', options.serverSecrets[0] ?? ''],
];
const before = '前面的字 ';
const masked = (text: string) => maskSecrets(text, options).value;

test.each(keys)('wherever a text is cut, %s in it is masked whole or left out', (_name, key) => {
  const text = before + key + ' 後面的字';
  const whole = masked(text);
  expect(whole).toContain(maskedText);
  for (let max = 0; max <= text.length; max += 1) {
    const cut = cutOutsideKeys(text, max, options);
    expect(text.startsWith(cut), 'cut at ' + String(max)).toBe(true);
    expect(cut.length, 'cut at ' + String(max)).toBeLessThanOrEqual(max);
    // No more is left out than the key.
    expect(cut.length, 'cut at ' + String(max)).toBeGreaterThanOrEqual(Math.min(max, before.length));
    if (max >= before.length + key.length) expect(cut.length, 'cut at ' + String(max)).toBe(max);
    expect(whole.startsWith(masked(cut)), 'cut at ' + String(max) + ': ' + masked(cut)).toBe(true);
  }
});

test.each(keys)('wherever a part of a text starts, %s in it is masked whole or left out', (_name, key) => {
  const text = before + key + ' 後面的字';
  const whole = masked(text);
  for (const max of [1, 12, 50, text.length]) {
    for (let start = 0; start <= text.length; start += 1) {
      const { from, to } = partOutsideKeys(text, start, max, options);
      const label = 'from ' + String(start) + ', at most ' + String(max);
      expect(to - from, label).toBeLessThanOrEqual(max);
      expect(from, label).toBeGreaterThanOrEqual(start);
      expect(from, label).toBeLessThanOrEqual(Math.max(start, before.length + key.length));
      const part = masked(text.slice(from, to));
      expect(whole.includes(part), label + ': ' + part).toBe(true);
    }
  }
});

test('a part that would start in a private key without an end starts at its first line, however far up that is', () => {
  for (const lines of [3, 3000]) {
    const text = before + begins + '\n' + repeat(alnum(64) + '\n', 65 * lines);
    const { from, to } = partOutsideKeys(text, text.length - 100, 80);
    expect([from, to], String(lines) + ' lines').toEqual([before.length, before.length + 80]);
    expect(maskSecrets(text.slice(from, to)).value).toBe(maskedText);
  }
  // Its end is there, but further down than the text is read.
  const long = before + begins + '\n' + repeat(alnum(64) + '\n', 65 * 3000) + ends;
  const part = partOutsideKeys(long, 1000, 500);
  expect(maskSecrets(long.slice(part.from, part.to)).value).toBe(maskedText);
});

test('a part that would start in a private key starts at its first line, also with a long explanation in front of the key', () => {
  const text = before + begins + '\n' + '這把金鑰的用途說明。'.repeat(120) + '\n' + repeat(alnum(64) + '\n', 65 * 20);
  const { from, to } = partOutsideKeys(text, text.length - 300, 200);
  expect([from, to]).toEqual([before.length, before.length + 200]);
});

test('a part behind a first line that is only mentioned starts where it was asked to', () => {
  const text = '檔案的第一行是 ' + begins + '，' + '接著說明怎麼換掉它。'.repeat(20);
  const start = text.indexOf('接著');
  expect(partOutsideKeys(text, start, 40)).toEqual({ from: start, to: start + 40 });
});

test('a part behind a very long key ends in front of the next key', () => {
  const long = 'Bearer ' + alnum(66_000);
  const text = long + ' ' + '字'.repeat(989) + akia + '字'.repeat(50);
  // The next key is further down than the text was read for the part that was asked for.
  expect(partOutsideKeys(text, 100, 1000)).toEqual({ from: long.length, to: long.length + 990 });
});

test('a text without a key is cut as cutText does, and one that is short enough stays as it is', () => {
  const text = '今天的會議記錄 👩‍💻 Basic JavaScript 教學 https://docs.test/a?b=c ' + '😀'.repeat(8);
  for (let max = 0; max <= text.length + 1; max += 1) expect(cutOutsideKeys(text, max, options), String(max)).toBe(cutText(text, max));
  expect(cutOutsideKeys(text, -1)).toBe('');
  expect(cutOutsideKeys(before + akia, before.length + akia.length)).toBe(before + akia);
  // Nobody can tell a value that no rule knows from a word.
  const secret = before + (options.serverSecrets[0] ?? '');
  expect(cutOutsideKeys(secret, 20)).toBe(secret.slice(0, 20));
  expect(cutOutsideKeys(secret, 20, options)).toBe(before);
});

const cpuMs = () => { const used = process.cpuUsage(); return (used.user + used.system) / 1000; };

test('a part behind a document full of first lines is found in less than a second of CPU time', () => {
  const asked = '提問的字在這一段。';
  // A document has at most 1 MB (kbMaxFileBytes). The short one comes first, so a slow search fails there, not at the time limit.
  for (const size of [256 * 1024, 1024 * 1024]) {
    const text = repeat(begins + '\n', size) + '\n' + asked;
    const start = text.length - asked.length;
    let best = Infinity;
    for (let run = 0; run < 2 && best >= 1000; run += 1) {
      const started = cpuMs();
      expect(partOutsideKeys(text, start, 1200)).toEqual({ from: start, to: text.length });
      best = cpuMs() - started;
    }
    console.info('a part behind ' + String(size) + ' characters of first lines, ms of CPU time: ' + String(Math.round(best)));
    expect(best, String(size) + ' characters').toBeLessThan(1000);
  }
}, 120_000);

test('a file of 10 MB is cut to 200 000 characters in less than a second of CPU time', () => {
  const took: Record<string, number> = {};
  for (const [name, seed] of Object.entries({ words: '會議記錄 the minutes of the meeting. ', letters: 'a', keys: akia + ' ',
    'first lines': begins + '\n', addresses: 'a://u:', tokens: 'eyJa.' })) {
    const text = repeat(seed, 10 * 1024 * 1024);
    let best = Infinity;
    for (let run = 0; run < 3; run += 1) {
      const started = cpuMs();
      cutOutsideKeys(text, 200_000, options);
      best = Math.min(best, cpuMs() - started);
    }
    took[name] = Math.round(best);
  }
  console.info('cut 10 MB to 200 000 characters, ms of CPU time: ' + JSON.stringify(took));
  expect(Object.entries(took).filter(([, ms]) => ms >= 1000)).toEqual([]);
}, 120_000);
