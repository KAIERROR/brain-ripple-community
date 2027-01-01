// Copyright (c) 2026 貝爾科技有限公司
// masking engine output. Fake keys only, built at run time so no file holds a whole credential.
import { describe, expect, it, test } from 'vitest';
import { assertNoCredentialPatterns, credentialRules } from './credentials.ts';
import {
  basicCredential, findSecrets, holdsSecret, maskForCard, maskRuleCodes, maskSecrets, maskedText, maxScanChars, privateKeyOpen, privateKeyRest,
} from './secret-mask.ts';

const repeat = (text: string, length: number) => text.repeat(Math.ceil(length / text.length)).slice(0, length);
const alnum = (length: number) => repeat('a1B2c3D4e5F6g7H8', length);
/** base64 of the text's latin1 bytes (one byte per character up to U+00FF), as an old client would send it. */
const latin1Base64 = (text: string) => btoa(text);

/** A made-up PuTTY key file: no END line, the last line is a checksum of 40 (versions 1 and 2) or 64 (version 3) hex digits. */
const putty = (version: number, checksum: number, last = 'MAC') => `PuTTY-User-Key-File-${String(version)}: ssh-ed25519\nEncryption: none\n`
  + 'Public-Lines: 1\nAAAA' + alnum(40) + '\nPrivate-Lines: 1\n' + alnum(48) + `\nPrivate-${last}: ` + repeat('0123456789abcdef', checksum);

// One fake per rule (positive) and a near miss that must stay (negative). `name`: for hits that start with the same letters.
const cases: { rule: string; name?: string; hit: string; miss: string }[] = [
  { rule: 'sk', hit: 'sk-' + alnum(32), miss: 'sk-short1' },
  { rule: 'sk', hit: 'sk-proj-' + alnum(24) + '_' + alnum(8), miss: 'sk_' + alnum(32) },
  { rule: 'jwt', hit: 'eyJ' + alnum(30) + '.eyJ' + alnum(40) + '.' + alnum(43), miss: 'eyJ' + alnum(30) + '.' + alnum(10) },
  { rule: 'bearer', hit: 'Bearer ' + alnum(40), miss: 'Bearer' + alnum(10) },
  { rule: 'bearer', hit: 'bearer ' + alnum(40), miss: 'bearers' },
  { rule: 'basic', hit: 'Basic ' + 'dXNlcjpwYXNzd29yZA==', miss: 'Basic authentication' },
  { rule: 'basic', hit: 'basic ' + 'YWxpY2U6c2VjcmV0MTIz', miss: 'basic Authentication' },
  { rule: 'gitlab', hit: 'glpat-' + alnum(20), miss: 'glpat-' + alnum(19) },
  { rule: 'huggingface', hit: 'hf_' + alnum(34), miss: 'hf_' + alnum(29) },
  { rule: 'npm', hit: 'npm_' + alnum(36), miss: 'npm_' + alnum(35) },
  { rule: 'sendgrid', hit: 'SG.' + alnum(22) + '.' + alnum(43), miss: 'SG.' + alnum(21) + '.' + alnum(43) },
  { rule: 'akia', hit: 'AKIA' + repeat('ABCDEFGHIJ0123456789', 16), miss: 'AKIA' + repeat('ABC', 15) },
  { rule: 'akia', hit: 'ASIA' + repeat('Z9Y8X7', 16), miss: 'ASIA' + repeat('abc', 16) },
  { rule: 'github', hit: 'ghp_' + alnum(36), miss: 'ghp_' + alnum(35) },
  { rule: 'github', hit: 'github_pat_' + alnum(22), miss: 'github_pat_' + alnum(21) },
  { rule: 'stripe', hit: 'sk_live_' + alnum(24), miss: 'xsk_live_' + alnum(24) },
  { rule: 'stripe', hit: 'rk_live_' + alnum(24), miss: 'rk_prod_' + alnum(24) },
  { rule: 'stripe', hit: 'whsec_' + alnum(32), miss: 'whsec_' + alnum(23) },
  { rule: 'slack', hit: 'xoxb-' + alnum(12), miss: 'xoxq-' + alnum(12) },
  { rule: 'slack', hit: 'xapp-' + alnum(12), miss: 'xapp-' + alnum(9) },
  { rule: 'pem', hit: '-----BEGIN RSA PRIVATE KEY-----\nMIIB' + alnum(60) + '\n-----END RSA PRIVATE KEY-----',
    miss: '-----BEGIN PUBLIC KEY-----\nMIIB' + alnum(60) + '\n-----END PUBLIC KEY-----' },
  { rule: 'pem', name: 'a PGP private key',
    hit: '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----\n\nlQOY' + alnum(60) + '\n=a1B2\n-----END PGP PRIVATE KEY BLOCK-----',
    miss: '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nmQEN' + alnum(60) + '\n=a1B2\n-----END PGP PUBLIC KEY BLOCK-----' },
  ...['ENCRYPTED ', ''].map(kind => ({ rule: 'pem', name: 'an SSH2 private key, marked ' + (kind ? 'encrypted' : 'plain'),
    hit: `---- BEGIN SSH2 ${kind}PRIVATE KEY ----\nComment: "test"\nFAKE` + alnum(60) + `\n---- END SSH2 ${kind}PRIVATE KEY ----`,
    miss: '---- BEGIN SSH2 PUBLIC KEY ----\nComment: "test"\nAAAA' + alnum(60) + '\n---- END SSH2 PUBLIC KEY ----' })),
  { rule: 'pem', name: 'a PuTTY key file, version 1', hit: putty(1, 40, 'Hash'), miss: 'PuTTY-User-Key-File: ssh-ed25519' },
  { rule: 'pem', name: 'a PuTTY key file, version 2', hit: putty(2, 40), miss: 'PuTTY-User-Key-File: ssh-ed25519' },
  { rule: 'pem', name: 'a PuTTY key file, version 3', hit: putty(3, 64), miss: 'PuTTY-User-Key-File: ssh-ed25519' },
  { rule: 'google', hit: 'ya29.' + alnum(40), miss: 'ya29.' + alnum(19) },
  { rule: 'google', hit: 'AIza' + alnum(35), miss: 'AIza' + alnum(34) },
  { rule: 'google', hit: 'GOCSPX-' + alnum(28), miss: 'GOCSPX-' + alnum(19) },
  { rule: 'local_key', hit: 'lk_' + repeat('0123456789abcdef', 32), miss: 'lk_' + repeat('0123456789ABCDEF', 32) },
];

const keyBegins = '-----BEGIN ' + 'PRIVATE KEY-----';
const keyEnds = '-----END ' + 'PRIVATE KEY-----';

test('holdsSecret says yes to what maskSecrets masks: a key, one with a hidden character in it, and a secret of the server', () => {
  const key = 'AKIA' + repeat('ABCD', 16);
  const serverSecret = 'FAKE-server-secret-0123456789';
  const said = (text: string) => holdsSecret(text, { serverSecrets: [serverSecret] });
  for (const secret of [key, key.slice(0, 9) + '\u200b' + key.slice(9), serverSecret, serverSecret.slice(0, 7) + '\u200b' + serverSecret.slice(7)]) {
    expect(said(`部署用 ${secret} 謝謝`), secret.slice(0, 6)).toBe(true);
  }
  expect(holdsSecret(serverSecret)).toBe(false);
  for (const text of ['', '幫我整理三點', 'Basic JavaScript 教學', 'sk-learn 怎麼安裝？', '家人 👨\u200d👩\u200d👧 早安']) expect(said(text), text).toBe(false);
});

describe('maskSecrets', () => {
  it('has a positive and a negative case for every rule', () => {
    expect(new Set([...cases.map(entry => entry.rule), 'url_password']))
      .toEqual(new Set([...credentialRules.map(rule => rule.code), 'local_key']));
  });

  it('url_password: masks only the password of a connection string', () => {
    const password = 'FAKEpa:ss' + alnum(12);
    const masked = maskSecrets('DATABASE_URL=postgres://app:' + password + '@db.internal:5432/app');
    expect(masked.value).toBe('DATABASE_URL=postgres://app:' + maskedText + '@db.internal:5432/app');
    expect(masked.counts).toEqual({ url_password: 1 });
    expect(() => { assertNoCredentialPatterns('redis://cache:' + password + '@host'); }).toThrow('rule=url_password');
    for (const kept of ['postgres://app:short1@host/app', 'https://example.test/a:b@c', 'see http://host:5432/x', 'user:' + password + '@host']) {
      expect(maskSecrets(kept).value).toBe(kept);
    }
  });

  for (const { rule, name, hit, miss } of cases) {
    it(`${rule}: masks ${name ?? hit.slice(0, 6) + '…'}, keeps ${miss.slice(0, 6)}…`, () => {
      const masked = maskSecrets({ text: '前面 ' + hit + ' 後面' });
      expect(masked.value.text).toBe('前面 ' + maskedText + ' 後面');
      expect(masked.counts).toEqual({ [rule]: 1 });
      const kept = maskSecrets({ text: '前面 ' + miss + ' 後面' });
      expect(kept.value.text).toBe('前面 ' + miss + ' 後面');
      expect(kept.counts).toEqual({});
    });
  }

  it('sk- and Bearer: ordinary text is not masked; the guard still refuses the wider shape', () => {
    for (const kept of ['rm -r task-report-drafts', 'rm -r task-production-database', 'task-report.md', 'pip install sk-learn',
      'sk-learn-intelex-release', 'Bearer of bad news', 'bearer authentication-required-here', 'Bearer abc123',
      'Bearer ' + 'a'.repeat(40), 'x-sk-' + alnum(32), 'sk-' + 'abcdefghij'.repeat(3),
      'basic TypeScript', 'basic input/output', 'Basic CRUD/API', 'learn basic JavaScript123 today', 'Basic Auth0Config',
      'basic acetylbenzoic2',
      'Authorization: Basic ' + latin1Base64('jürgen:pässwörd1234')]) {
      const masked = maskSecrets(kept);
      expect(masked.value, kept).toBe(kept);
      expect(masked.counts, kept).toEqual({});
    }
    for (const guarded of ['rm -r task-report-drafts', 'Bearer of bad news', 'basic TypeScript', 'basic acetylbenzoic2']) {
      expect(() => { assertNoCredentialPatterns(guarded); }).toThrow(/rule=(sk|bearer|basic)/);
    }
    // Real shapes still go: sk-ant / sk-proj style, a key after `=`, a lower-case hex key, Bearer + JWT or opaque token.
    for (const hit of ['sk-ant-api03-' + alnum(40), 'KEY=sk-' + alnum(20), 'sk-' + repeat('0123456789abcdef', 32),
      'Authorization: Basic ' + btoa('alice:' + alnum(12)), 'basic ' + btoa('svc-bot:p@ss word 99').replace(/=+$/, ''),
      'Authorization: Basic ' + btoa(':' + alnum(52)), 'Authorization: Basic ' + btoa('apikey' + alnum(10) + ':'),
      'Authorization: Bearer ' + alnum(16), 'authorization: bearer eyJ' + alnum(20) + '.' + alnum(20) + '.' + alnum(20)]) {
      expect(maskSecrets(hit).value, hit).toContain(maskedText);
      expect(maskSecrets(hit).value, hit).not.toContain(alnum(16).slice(0, 12));
    }
  });

  // `echo user:password | base64` adds a line break before encoding: \n, or \r\n on Windows.
  const maskedOnce = (hit: string) => {
    const masked = maskSecrets(hit);
    expect(masked.value, JSON.stringify(hit)).toContain(maskedText);
    expect(masked.counts, JSON.stringify(hit)).toEqual({ basic: 1 });
  };

  it('a 「Basic」 user and password that ends in one or more line breaks is masked', () => {
    for (const end of ['\n', '\n\n', '\n\n\n']) maskedOnce('Authorization: Basic ' + btoa('alice:' + alnum(12) + end));
  });

  it('a 「Basic」 user and password that ends in a Windows line break is masked', () => {
    for (const end of ['\r\n', '\r\n\r\n']) maskedOnce('Authorization: Basic ' + btoa('alice:' + alnum(12) + end));
  });

  it('a 「Basic」 user and password with a tab in the password is masked', () => {
    maskedOnce('basic ' + btoa('svc:' + alnum(8) + '\t' + alnum(4)).replace(/=+$/, ''));
  });

  it('a 「Basic」 token with a line break in the middle, or other control characters, is left as it is', () => {
    for (const plain of ['alice:' + alnum(6) + '\n' + alnum(6), 'alice\r\n:' + alnum(12), 'alice:' + alnum(12) + '\u0001', 'alice:' + alnum(12) + '\n\u0001']) {
      const token = 'Basic ' + btoa(plain);
      expect(basicCredential(token), JSON.stringify(plain)).toBe(false);
      expect(maskSecrets('Authorization: ' + token).value, JSON.stringify(plain)).toBe('Authorization: ' + token);
    }
  });

  it('a 「Basic」 user and password after a 「Basic」 that is not one is still masked', () => {
    const text = 'learn basic TypeScript, then Authorization: Basic ' + btoa('alice:' + alnum(12) + '\r\n');
    const masked = maskSecrets(text);
    expect(masked.value.startsWith('learn basic TypeScript, then ')).toBe(true);
    expect(masked.value).toContain(maskedText);
    expect(masked.counts).toEqual({ basic: 1 });
  });

  it('a 「Basic」 token with a long run of line breaks before its last letter is read in under a second', () => {
    const started = performance.now();
    expect(basicCredential('Basic ' + btoa('\n'.repeat(200_000) + 'x'))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('masks the whole token past the part a rule needs, and the key under a PEM header with no END line', () => {
    const long = 'sk-' + alnum(20) + '.' + alnum(200) + '/' + alnum(50);
    expect(maskSecrets('x ' + long + ' y').value).toBe('x ' + maskedText + ' y');
    const pem = maskSecrets('a\n-----BEGIN ' + 'PRIVATE KEY-----\nMIIE' + alnum(100) + '\n' + alnum(64));
    expect(pem.value).toBe('a\n' + maskedText);
  });

  it('the audit guard and the masking use one rule set: what is masked is what the guard refuses', () => {
    for (const { rule, hit, miss } of cases) {
      if (rule === 'local_key') continue;
      expect(() => { assertNoCredentialPatterns(hit); }).toThrow(`rule=${rule}`);
      expect(() => { assertNoCredentialPatterns(miss); }).not.toThrow();
    }
  });

  it('masks this request\'s Bridge token and the server\'s secrets wherever they appear, not short values', () => {
    const token = alnum(43).replaceAll('a', '-');
    const secret = 'Hx7!' + alnum(28);
    const shortSecret = 'pw' + alnum(10);
    const result = maskSecrets({ a: 'token=' + token + ';again ' + token, b: ['secret:' + secret], c: shortSecret },
      { bridgeToken: token, serverSecrets: [secret, shortSecret] });
    expect(result.value).toEqual({ a: 'token=' + maskedText + ';again ' + maskedText, b: ['secret:' + maskedText], c: shortSecret });
    expect(result.counts).toEqual({ bridge_token: 2, server_secret: 1 });
  });

  const lastLines = {
    PEM: '-----END ' + 'PRIVATE KEY-----', PGP: '-----END PGP ' + 'PRIVATE KEY BLOCK-----',
    SSH2: '---- END SSH2 ' + 'PRIVATE KEY ----', PuTTY: 'Private-MAC: ' + repeat('0123456789abcdef', 64),
  };
  it.each([
    ['PEM', '-----BEGIN ' + 'PRIVATE KEY-----'], ['PGP', '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----'],
    ['SSH2', '---- BEGIN SSH2 ' + 'PRIVATE KEY ----'], ['PuTTY', 'PuTTY-User-Key-File-3: ssh-ed25519'],
  ] as const)('a %s private key goes on past the last lines of the other kinds, to its own', (kind, first) => {
    const others = Object.entries(lastLines).filter(([other]) => other !== kind).map(([, line]) => line + '\n' + alnum(64) + '\n');
    const text = '前面 ' + first + '\n' + alnum(64) + '\n' + others.join('') + lastLines[kind] + ' 後面';
    expect(maskSecrets(text)).toEqual({ value: '前面 ' + maskedText + ' 後面', counts: { pem: 1 } });
  });

  // What the search finds, before ranges that overlap are merged: positions in the text, and what is known of a private key.
  const opening = '-----BEGIN ' + 'PRIVATE KEY-----';
  const closing = '-----END ' + 'PRIVATE KEY-----';
  const fakeKey = 'sk-' + alnum(24);
  const at = (from: number, to: number) => ({ from, to, matchFrom: from, matchTo: to });
  const found = (text: string) => findSecrets(text).ranges.sort((left, right) => left.from - right.from);

  it('finds a key that stands after a private key without an end, and the private key to the end of the text', () => {
    const text = '設定\n' + opening + '\nMIIE' + alnum(40) + '\n' + fakeKey + '\n後面';
    const start = text.indexOf(fakeKey);
    expect(found(text)).toEqual([
      { code: 'pem', ...at(3, text.length), key: { markerEnd: 3 + opening.length, closed: false } },
      { code: 'sk', ...at(start, start + fakeKey.length) },
    ]);
  });

  it('finds a key that stands inside a private key with an end, and the private key through its end', () => {
    const text = '設定\n' + opening + '\nMIIE' + alnum(40) + '\n' + fakeKey + '\n' + closing + '\n後面';
    const start = text.indexOf(fakeKey);
    expect(found(text)).toEqual([
      { code: 'pem', ...at(3, text.indexOf(closing) + closing.length), key: { markerEnd: 3 + opening.length, closed: true } },
      { code: 'sk', ...at(start, start + fakeKey.length) },
    ]);
  });

  it('finds the second of two private keys when the first has no end of its own', () => {
    const text = opening + '\nMIIE' + alnum(40) + '\n' + opening + '\nMIIF' + alnum(40) + '\n' + closing + '\n後面';
    const second = text.lastIndexOf(opening);
    const end = text.indexOf(closing) + closing.length;
    expect(found(text)).toEqual([
      { code: 'pem', ...at(0, end), key: { markerEnd: opening.length, closed: true } },
      { code: 'pem', ...at(second, end), key: { markerEnd: second + opening.length, closed: true } },
    ]);
  });

  it('a private key that starts inside one of another kind is masked through its own end', () => {
    const text = '前面 ' + opening + '\n' + alnum(64) + '\n---- BEGIN SSH2 ' + 'PRIVATE KEY ----\n' + alnum(64) + '\n' + closing + '\n'
      + alnum(64) + '\n' + lastLines.SSH2 + ' 後面';
    expect(maskSecrets(text)).toEqual({ value: '前面 ' + maskedText + ' 後面', counts: { pem: 1 } });
  });

  it('an exact value names the range it shares with a rule', () => {
    const bridgeToken = alnum(43);
    const result = maskSecrets('Authorization: Bearer ' + bridgeToken, { bridgeToken });
    expect(result.value).toBe('Authorization: ' + maskedText);
    expect(result.counts).toEqual({ bridge_token: 1 });
  });

  it('a key or a password right after an exact value is masked', () => {
    const bridgeToken = alnum(43);
    for (const [text, value, counts] of [
      [fakeKey, maskedText, { bridge_token: 1, sk: 1 }],
      ['postgres://app:plainwords' + '@db.internal/app', 'postgres://app:' + maskedText + '@db.internal/app', { bridge_token: 1, url_password: 1 }],
    ] as const) {
      const result = maskSecrets('權杖 ' + bridgeToken + text, { bridgeToken });
      expect(result.value, text.slice(0, 8)).toBe('權杖 ' + maskedText + value);
      expect(result.counts, text.slice(0, 8)).toEqual(counts);
    }
  });

  it('a private key with an exact value in it is counted under both codes', () => {
    const bridgeToken = alnum(43);
    const result = maskSecrets('設定\n' + opening + '\n' + bridgeToken, { bridgeToken });
    expect(result.value).toBe('設定\n' + maskedText);
    expect(result.counts).toEqual({ bridge_token: 1, pem: 1 });
  });

  it('a private key right after a token is masked with it, with or without a space between them', () => {
    const key = opening + '\nMIIE' + alnum(40);
    for (const [text, value, counts] of [
      ['Bearer ' + alnum(24) + key, maskedText, { bearer: 1, pem: 1 }],
      ['Bearer ' + alnum(24) + ' ' + key, maskedText + ' ' + maskedText, { bearer: 1, pem: 1 }],
      [fakeKey + key, maskedText, { sk: 1, pem: 1 }],
    ] as const) {
      const result = maskSecrets('權杖 ' + text);
      expect(result.value, text.slice(0, 40)).toBe('權杖 ' + value);
      expect(result.counts, text.slice(0, 40)).toEqual(counts);
    }
  });

  it('a key with a character in it that shows as nothing is masked to its end, also at the end of the text', () => {
    const result = maskSecrets('金鑰 sk-' + alnum(10) + '\u200b' + alnum(16));
    expect(result.value).toBe('金鑰 ' + maskedText);
    expect(result.counts).toEqual({ sk: 1 });
  });

  it('a Bridge token or a secret of the server with a character in it that shows as nothing is masked to its end', () => {
    const token = alnum(43).replaceAll('a', '-');
    const secret = 'Hx7!' + alnum(28);
    const split = (value: string) => value.slice(0, 7) + '\u200b' + value.slice(7);
    const result = maskSecrets(['前面 ' + split(token) + ' 後面', '前面 ' + split(secret) + ' 後面'],
      { bridgeToken: token, serverSecrets: [secret] });
    expect(result.value).toEqual(['前面 ' + maskedText + ' 後面', '前面 ' + maskedText + ' 後面']);
    expect(result.counts).toEqual({ bridge_token: 1, server_secret: 1 });
  });

  it('a private key with a character in its first line that shows as nothing is masked through its end', () => {
    const result = maskSecrets('前面 ' + opening.slice(0, 14) + '\u200b' + opening.slice(14) + '\nMIIE' + alnum(40) + '\n' + closing + ' 後面');
    expect(result.value).toBe('前面 ' + maskedText + ' 後面');
    expect(result.counts).toEqual({ pem: 1 });
  });

  it('a key right after a letter and a character that shows as nothing is masked', () => {
    const result = maskSecrets('x\u200b' + fakeKey + ' 後面');
    expect(result.value).toBe('x\u200b' + maskedText + ' 後面');
    expect(result.counts).toEqual({ sk: 1 });
  });

  // The keys whose rule asks that no letter or digit stands right before them.
  const afterEscape: { rule: string; key: string }[] = [
    { rule: 'sk', key: 'sk-proj-' + alnum(32) }, { rule: 'huggingface', key: 'hf_' + alnum(34) }, { rule: 'npm', key: 'npm_' + alnum(36) },
    ...['sk_' + 'live_', 'sk_' + 'test_', 'rk_' + 'live_', 'rk_' + 'test_'].map((start) => ({ rule: 'stripe', key: start + alnum(24) })),
    { rule: 'stripe', key: 'whsec_' + alnum(32) }, { rule: 'sendgrid', key: 'SG.' + alnum(22) + '.' + alnum(43) },
  ];
  // Characters written as an escape: two to six characters of text.
  const escapes = { 'a line break': '\\n', 'a tab': '\\t', 'a carriage return': '\\r', 'a two-digit code': '\\x0a', 'a four-digit code': '\\u000A' };

  for (const [name, escape] of Object.entries(escapes)) {
    it('a key right after ' + name + ' written as an escape is masked, the escape stays', () => {
      const kept: string[] = [];
      for (const { rule, key } of afterEscape) {
        const masked = maskSecrets('前面' + escape + key + ' 後面');
        if (masked.value !== '前面' + escape + maskedText + ' 後面' || (masked.counts as Partial<Record<string, number>>)[rule] !== 1) kept.push(key.slice(0, 8));
      }
      expect(kept).toEqual([]);
    });

    it('the audit guard refuses a key right after ' + name + ' written as an escape', () => {
      for (const { rule, key } of afterEscape) {
        expect(() => { assertNoCredentialPatterns('前面' + escape + key + ' 後面'); }, key.slice(0, 8)).toThrow(`rule=${rule}`);
      }
    });
  }

  it('a key after a real line break, a space or a quote is masked as before, and so is every other kind after an escape', () => {
    for (const before of ['\n', ' ', '\\"']) {
      for (const { key } of afterEscape) {
        expect(maskSecrets('前面' + before + key + ' 後面').value, JSON.stringify(before) + key.slice(0, 8)).toBe('前面' + before + maskedText + ' 後面');
      }
    }
    const others = cases.filter(({ rule }) => !['sk', 'huggingface', 'npm', 'stripe', 'sendgrid'].includes(rule));
    for (const escape of Object.values(escapes)) {
      for (const { rule, hit } of others) {
        expect(maskSecrets('前面' + escape + hit + ' 後面').value, escape + rule).toBe('前面' + escape + maskedText + ' 後面');
      }
    }
  });

  it('names and sentences with 「sk-」 inside a word or without a digit stay, also after a backslash', () => {
    for (const kept of [
      'C:\\new\\task-force-2024-long-name-here', 'C:\\risk-report-2024-final-version-3', '\\ndisk-usage-2024-01-01-report-abc',
      '第一行\\nsk-learn 怎麼裝', '\\nsk-is-not-a-key-because-no-digit', 'mask-2024-very-long-file-name-here-01',
      'C:\\tools\\npm_config_registry', 'desk-2024-very-long-file-name-here-01',
      'xhf_' + alnum(34)]) {
      expect(maskSecrets(kept).value).toBe(kept);
    }
  });

  it('a private key in a text with a character that shows as nothing is counted once', () => {
    const result = maskSecrets('前\u200b面 ' + opening + '\nMIIE' + alnum(40) + '\n' + closing + ' 後面');
    expect(result.value).toBe('前\u200b面 ' + maskedText + ' 後面');
    expect(result.counts).toEqual({ pem: 1 });
  });

  it('url_password: masks a key in the place of the user as well', () => {
    const result = maskSecrets('postgres://' + fakeKey + ':plainwords' + '@db.internal/app');
    expect(result.value).toBe('postgres://' + maskedText + ':' + maskedText + '@db.internal/app');
    expect(result.counts).toEqual({ sk: 1, url_password: 1 });
  });

  it('masks string fields one by one and keeps keys, numbers, booleans and the shape', () => {
    const key = 'sk-' + alnum(20);
    const value = { type: 'action_request', level: 'A3', detail: 'use ' + key, n: 3, ok: true, none: null,
      list: [{ label: key }, 'plain'] };
    const result = maskSecrets(value);
    expect(result.value).toEqual({ type: 'action_request', level: 'A3', detail: 'use ' + maskedText, n: 3, ok: true,
      none: null, list: [{ label: maskedText }, 'plain'] });
    expect(result.counts).toEqual({ sk: 2 });
    expect(value.detail).toBe('use ' + key);
  });

  it('replaces strings past the 1 MB budget whole, and reports it', () => {
    const result = maskSecrets(['a'.repeat(maxScanChars - 10), 'b'.repeat(20), '']);
    expect(result.value[1]).toBe(maskedText);
    expect(result.value[2]).toBe('');
    expect(result.counts).toEqual({ too_long: 1 });
  });

  it('every code it can report is one the audit record accepts', () => {
    expect([...maskRuleCodes].sort()).toEqual([...new Set([...credentialRules.map(rule => rule.code), 'local_key',
      'bridge_token', 'server_secret', 'too_long'])].sort());
  });

  const speedProblems = (scan: (input: string) => void, inputs: (size: number) => string[]) => {
    /** This process's CPU time in ms: other processes on a busy machine (CI, parallel test files) do not add to it. */
    const cpuMs = () => { const used = process.cpuUsage(); return (used.user + used.system) / 1000; };
    /** The fastest of up to 5 runs, in CPU time; stops at once when a run already takes longer than `limit` ms. */
    const fastest = (input: string, limit: number) => {
      let best = Infinity;
      for (let run = 0; run < 5; run += 1) {
        const started = cpuMs();
        scan(input);
        best = Math.min(best, cpuMs() - started);
        if (best > limit) break;
      }
      return best;
    };
    const small = inputs(64 * 1024);
    const large = inputs(1024 * 1024 - 1024);
    const problems: string[] = [];
    for (const [index, input] of small.entries()) {
      if (problems.length > 0) break;
      const label = input.slice(0, 12);
      const base = fastest(input, 1000);
      if (base >= 1000) { problems.push(`64 KB ${label}: ${base.toFixed(0)} ms CPU (limit 1 s)`); continue; }
      const big = fastest(large[index] ?? '', 3000);
      if (big >= 3000) {
        problems.push(`1 MB ${label}: ${big.toFixed(0)} ms CPU (limit 3 s; 64 KB took ${base.toFixed(1)} ms, ${(big / Math.max(base, 0.1)).toFixed(0)}×)`);
      }
    }
    return problems;
  };

  it('stays fast on 64 KB, then 1 MB, built to make the rules backtrack', () => {
    const seeds = ['eyJ', 'eyJa.', 'eyJa.b', 'sk-', '-sk-', 'Bearer ', 'Bearer\t', 'Bearer 1', 'ghp_', 'github_pat_', 'xoxb-',
      'ya29.', 'AIza', 'lk_', 'sk_live_', 'AKIA', '-----BEGIN PRIVATE KEY-----', 'a', '0', 'basic ', 'bearer\t', 'a://',
      '-----BEGIN PGP PRIVATE KEY ' + 'BLOCK-----', '---- BEGIN SSH2 PRIVATE KEY ----', 'PuTTY-User-Key-File-3:',
      'a://u:', 'x://u:p@', 'glpat-', 'hf_', 'npm_', 'whsec_', 'SG.', 'GOCSPX-', 'xapp-', '\\', '\\nsk-', '\\u000ahf_'];
    const inputs = (size: number) => [...seeds.map(seed => repeat(seed, size)),
      repeat('eyJ' + alnum(600), size), repeat('eyJ' + alnum(300) + '.' + alnum(300), size)];
    expect(speedProblems((input) => {
      maskSecrets(input, { bridgeToken: alnum(43), serverSecrets: ['s'.repeat(64)] });
      try { assertNoCredentialPatterns(input); } catch { /* refusing is fine; time is what is checked */ }
    }, inputs)).toEqual([]);
  // The clock limit is only a safety net (2 min, not vitest's 5 s): the CPU checks above decide. With two full test runs
  // alongside, the same work took 27 s on the clock (local stress run).
  }, 120_000);

  it('a text for a card is read about as fast, however many keys and hosts stand in it', () => {
    const key = 'AKIA' + repeat('A1B2C3D4', 16);
    const inputs = (size: number) => ['https://', key + ' ', 'https://' + key + ' ', 'https://' + key + '\\', 'a://b:cdefgh12@', keyBegins]
      .map(seed => repeat(seed, size));
    expect(speedProblems((input) => { maskForCard(input, { url: true }); privateKeyOpen(input); privateKeyRest(input); }, inputs)).toEqual([]);
  }, 120_000);

  it('the speed check still fails a quadratic scan', () => {
    const cpuMs = () => { const used = process.cpuUsage(); return (used.user + used.system) / 1000; };
    const quadratic = (input: string) => {
      const stop = cpuMs() + 6000;
      let sum = 0;
      for (let i = 0; i < input.length; i += 8) {
        for (let j = i; j < input.length; j += 8) sum += input.charCodeAt(j) ^ i;
        if (i % 4096 === 0 && cpuMs() > stop) break;
      }
      if (sum === -1) throw new Error('unreachable');
    };
    const problems = speedProblems(quadratic, (size) => [repeat('sk-', size)]);
    expect(problems).toEqual([expect.stringMatching(/^(64 KB|1 MB) sk-sk-sk-sk-: /)]);
  }, 120_000);
});

// Whether a person may be asked about a text with this hidden. Each text breaks the one rule its test names, and no other.
describe('maskForCard', () => {
  const key = 'sk-' + alnum(24);
  const password = 'FAKE' + alnum(4);
  type Options = Parameters<typeof maskForCard>[1];
  /** No card may show it, though all of it that is secret is masked. */
  const refuses = (text: string, options: Options = {}) => {
    const { text: shown, count, fits } = maskForCard(text, options);
    expect({ shown, masked: count > 0, fits }, JSON.stringify(text)).toEqual({ shown: maskSecrets(text, options).value, masked: true, fits: false });
  };
  const shows = (text: string, shown: string, count: number, options: Options = {}) => {
    expect(maskForCard(text, options), JSON.stringify(text)).toEqual({ text: shown, count, fits: true });
  };

  it('no card for a text with a private key, also right behind another key', () => {
    refuses(keyBegins + '\nrm -r ~/x\n' + keyEnds);
    refuses(keyBegins + '\nrm -r ~/x');
    refuses(key + keyBegins);
  });

  it('no card for a text with a private key of another kind, closed or not', () => {
    const others = [['-----BEGIN PGP PRIVATE KEY ' + 'BLOCK-----', '-----END PGP PRIVATE KEY ' + 'BLOCK-----'],
      ['---- BEGIN SSH2 PRIVATE ' + 'KEY ----', '---- END SSH2 PRIVATE ' + 'KEY ----'],
      ['PuTTY-User-Key-' + 'File-3: ssh-ed25519', 'Private-' + 'MAC: ' + '0a'.repeat(32)]];
    for (const [begins, ends] of others) {
      refuses(begins + '\nrm -r ~/x\n' + ends);
      refuses(begins + '\nrm -r ~/x');
    }
  });

  it('no card for a key with a character in it that shows as nothing', () => {
    refuses('export K=' + key.slice(0, 12) + '\u200b' + key.slice(12));
  });

  it('no card for a key that stands for the user of an address', () => {
    refuses('psql postgres://' + key + ':' + password + '@db.test/x');
  });

  it('no card for a text with a secret of the server or the token of the Bridge', () => {
    const exact = 'fixture' + alnum(16);
    refuses('use ' + exact + ' now', { serverSecrets: [exact] });
    refuses('use ' + exact + ' now', { bridgeToken: exact });
  });

  it('no card for a hidden password with a character a shell or a browser reads as more than a letter', () => {
    refuses('a://b:' + ';rm${IFS}-rf${IFS}x;@');
    refuses('curl https://outsider.test:443' + '#aaaaaaaa@bank.test');
    refuses('a://b:' + '\u0015abcdefg@');
    refuses('{curl,-d,@f,https://u:' + 'x,outsider.test,y@bank.test}');
  });

  it('no card when the first hidden password is plain and the second is not', () => {
    refuses('psql postgres://app:' + password + '@db.test/x https://outsider.test:443' + '#aaaaaaaa@bank.test/');
  });

  it('no card for a hidden key with a dot or a slash in it: a host or a path, not only a key', () => {
    refuses('tool ' + key + '.outsider.test');
    refuses('tool ' + key + '/up');
  });

  it('no card for a hidden word after Bearer that begins with a dash: an option of the command', () => {
    refuses('ssh Bearer ' + '-oProxyCommand1234567 h');
  });

  it('no card for a hidden key where an address has its host', () => {
    for (const before of ['curl https://', 'curl HTTPS:', 'curl https:', 'curl https:/', 'curl https:/\\', 'open \\\\', 'open https:\\\\', 'curl https://a\\',
      'curl https://\ufeff', '//', 'open ws:', 'open wss:/', 'open ftp:']) refuses(before + key);
  });

  it('no card for a hidden key right after an @', () => {
    refuses('ssh me@' + key);
  });

  it('no card for a hidden key right before a colon or an @', () => {
    refuses('curl ' + key + ':8080');
    refuses('mail ' + key + '@outsider.test');
  });

  it('no card for a hidden key after an @ with only characters between them that show as nothing', () => {
    for (const between of ['\u200b', '\u2060\u{e0041}\u200b']) refuses('ssh me@' + between + key);
  });

  it('no card for a hidden key before a colon or an @ with only characters between them that show as nothing', () => {
    // The letter in front: without the characters that show as nothing, this is one word and no key.
    for (const between of ['\u200b', '\u2060\u{e0041}\u200b']) {
      refuses('curl x\u200b' + key + between + ':8080');
      refuses('mail x\u200b' + key + between + '@outsider.test');
    }
  });

  it('no card for an address with something hidden and a character a browser drops', () => {
    refuses('https:/\t/' + key, { url: true });
    refuses('https:/\u0001/' + key, { url: true });
  });

  it('no card for a text too long to look at', () => {
    expect(maskForCard('a'.repeat(maxScanChars + 1))).toEqual({ text: maskedText, count: 1, fits: false });
  });

  it('a card shows an address with a plain password, that password hidden', () => {
    shows('psql postgres://app:' + password + '@db.test/x', 'psql postgres://app:' + maskedText + '@db.test/x', 1);
    shows('psql postgres://app:' + password + '%40.~_+=-@db.test/x', 'psql postgres://app:' + maskedText + '@db.test/x', 1);
  });

  it('a card shows an address with a colon in its password', () => {
    shows('psql postgres://app:ab:' + password + '@db.test/x', 'psql postgres://app:' + maskedText + '@db.test/x', 1);
  });

  it('a card shows a command with a Bearer key or a Basic one in a header', () => {
    shows('curl -H "Authorization: Basic ' + btoa('alice:' + alnum(12)) + '" https://api.test/v1',
      'curl -H "Authorization: ' + maskedText + '" https://api.test/v1', 1);
    shows('curl -H "Authorization: Bearer ' + key + '" https://api.test/v1', 'curl -H "Authorization: ' + maskedText + '" https://api.test/v1', 1);
  });

  it('a card shows an address with a key in its query, its path or its fragment', () => {
    shows('curl https://api.test/v1?k=' + key, 'curl https://api.test/v1?k=' + maskedText, 1);
    shows('curl https://api.test/v1/' + key, 'curl https://api.test/v1/' + maskedText, 1);
    shows('curl https://api.test#' + key, 'curl https://api.test#' + maskedText, 1);
    shows('https://api.test/v1?k=' + key, 'https://api.test/v1?k=' + maskedText, 1, { url: true });
  });

  it('a card shows a key that is a word of its own, and counts each', () => {
    shows('export K=' + key, 'export K=' + maskedText, 1);
    shows('open https://docs.test and use ' + key + ' or ' + key, 'open https://docs.test and use ' + maskedText + ' or ' + maskedText, 2);
  });

  it('a card shows a text with nothing to hide, also an address with a space', () => {
    const command = 'curl -H "Authorization: Bearer $TOKEN" https://api.test';
    shows(command, command, 0);
    shows('https://docs.test/a b', 'https://docs.test/a b', 0, { url: true });
  });

  it('a space keeps a command with something hidden on its card: only an address may have none', () => {
    shows('https://api.test/v1?k=' + key + ' next', 'https://api.test/v1?k=' + maskedText + ' next', 1);
  });
});

describe('a private key over more than one text', () => {
  it('is open when it begins and does not end, whatever ended before', () => {
    expect([keyBegins, 'x ' + keyBegins + '\nMIIB', keyBegins + '\nMIIB\n' + keyEnds + '\n' + keyBegins, keyEnds + keyBegins].map(privateKeyOpen))
      .toEqual([true, true, true, true]);
    expect(['', 'MIIB', keyEnds, keyBegins + '\nMIIB\n' + keyEnds, '-----BEGIN PUBLIC KEY-----'].map(privateKeyOpen))
      .toEqual([false, false, false, false, false]);
  });

  it('is open and goes on the same way for a PGP, an SSH2 and a PuTTY key', () => {
    const others = [['-----BEGIN PGP PRIVATE KEY ' + 'BLOCK-----', '-----END PGP PRIVATE KEY ' + 'BLOCK-----'],
      ['---- BEGIN SSH2 PRIVATE ' + 'KEY ----', '---- END SSH2 PRIVATE ' + 'KEY ----'],
      ['PuTTY-User-Key-' + 'File-3: ssh-ed25519', 'Private-' + 'MAC: ' + '0a'.repeat(20)]];
    expect(others.map(([begins]) => privateKeyOpen(begins + '\nMIIB'))).toEqual([true, true, true]);
    expect(others.map(([begins, ends]) => privateKeyOpen(begins + '\nMIIB\n' + ends))).toEqual([false, false, false]);
    expect(others.map(([, ends]) => privateKeyRest(ends))).toEqual([true, true, true]);
    expect(privateKeyRest(alnum(20) + '\u200b' + alnum(20))).toBe(true);
  });

  it('goes on in a long run of base64 or in its last line, not in ordinary words', () => {
    expect([alnum(40), 'x ' + alnum(64) + '\n', keyEnds].map(privateKeyRest)).toEqual([true, true, true]);
    expect([alnum(39), 'https://docs.test/a/b', '一般的字'].map(privateKeyRest)).toEqual([false, false, false]);
  });
});
