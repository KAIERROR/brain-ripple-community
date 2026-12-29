// Copyright (c) 2026 貝爾科技有限公司
// masking engine output. Fake keys only, built at run time so no file holds a whole credential.
import { describe, expect, it } from 'vitest';
import { assertNoCredentialPatterns, credentialRules } from './credentials.ts';
import {
  basicCredential, maskForCard, maskRuleCodes, maskSecrets, maskedText, maxScanChars, privateKeyOpen, privateKeyRest,
} from './secret-mask.ts';

const repeat = (text: string, length: number) => text.repeat(Math.ceil(length / text.length)).slice(0, length);
const alnum = (length: number) => repeat('a1B2c3D4e5F6g7H8', length);
/** base64 of the text's latin1 bytes (one byte per character up to U+00FF), as an old client would send it. */
const latin1Base64 = (text: string) => btoa(text);

// One fake per rule (positive) and a near miss that must stay (negative).
const cases: { rule: string; hit: string; miss: string }[] = [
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
  { rule: 'google', hit: 'ya29.' + alnum(40), miss: 'ya29.' + alnum(19) },
  { rule: 'google', hit: 'AIza' + alnum(35), miss: 'AIza' + alnum(34) },
  { rule: 'google', hit: 'GOCSPX-' + alnum(28), miss: 'GOCSPX-' + alnum(19) },
  { rule: 'local_key', hit: 'lk_' + repeat('0123456789abcdef', 32), miss: 'lk_' + repeat('0123456789ABCDEF', 32) },
];

const keyBegins = '-----BEGIN ' + 'PRIVATE KEY-----';
const keyEnds = '-----END ' + 'PRIVATE KEY-----';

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

  for (const { rule, hit, miss } of cases) {
    it(`${rule}: masks ${hit.slice(0, 6)}…, keeps ${miss.slice(0, 6)}…`, () => {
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
    const pem = maskSecrets('a\n-----BEGIN PRIVATE KEY-----\nMIIE' + alnum(100) + '\n' + alnum(64));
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
      'a://u:', 'x://u:p@', 'glpat-', 'hf_', 'npm_', 'whsec_', 'SG.', 'GOCSPX-', 'xapp-'];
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

  it('goes on in a long run of base64 or in its last line, not in ordinary words', () => {
    expect([alnum(40), 'x ' + alnum(64) + '\n', keyEnds].map(privateKeyRest)).toEqual([true, true, true]);
    expect([alnum(39), 'https://docs.test/a/b', '一般的字'].map(privateKeyRest)).toEqual([false, false, false]);
  });
});
