import { describe, expect, it } from 'vitest';

import { credentialRules } from '../packages/audit/src/credentials.ts';
import { maskArgv } from '../packages/contracts/src/mcp-identity.ts';

const A = 'FAKEfake1234'.repeat(4); // 48 characters
const samples = {
  sk: ['sk-proj-' + A],
  jwt: ['eyJ' + A + '.' + A + '.' + A, 'eyJa.b.c'],
  bearer: ['Bearer ' + A, 'bearer\t' + A],
  basic: ['Basic ZmFrZTpmYWtl', 'basic ' + A + '=='],
  akia: ['AKIAFAKEFAKEFAKE1234', 'ASIAFAKEFAKEFAKE1234'],
  github: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'].map(start => start + A),
  gitlab: ['glpat-' + A],
  huggingface: ['hf_' + A],
  npm: ['npm_' + A],
  stripe: ['sk_live_' + A, 'sk_test_' + A, 'rk_live_' + A, 'rk_test_' + A, 'whsec_' + A],
  slack: ['xoxb-' + A, 'xoxp-' + A, 'xapp-' + A],
  sendgrid: ['SG.' + A.slice(0, 22) + '.' + A.slice(0, 43)],
  pem: ['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED '].map(kind => '-----BEGIN ' + kind + 'PRIVATE KEY-----\\n' + A),
  google: ['ya29.' + A, 'AIza' + A.slice(0, 35), 'GOCSPX-' + A],
  url_password: ['postgresql://me:' + A + '@db.example.test/main'],
};

describe('MCP identity masks at least what the audit log refuses', () => {
  it('has a made-up value for every audit rule, and for nothing else', () => {
    expect(Object.keys(samples).sort()).toEqual(credentialRules.map(rule => rule.code).sort());
  });
  it.each(credentialRules.map(rule => [rule.code, rule]))('masks %s', async (code, rule) => {
    // `mask` is the rule for text people read; without it the guard's own rule counts.
    const shape = new RegExp('mask' in rule ? rule.mask : rule.source);
    for (const sample of samples[code]) {
      expect(shape.test(sample), sample).toBe(true);
      // Also in the middle of a word, where the audit rule finds it there, and after a space, where no 32-character
      // pass code rule sees it.
      for (const text of [sample, 'x' + sample, 'VALUE=' + sample, 'say ' + sample, '{"a":"' + sample + '"}'].filter(value => shape.test(value))) {
        const [masked] = await maskArgv([text]);
        expect(shape.test(masked), masked).toBe(false);
        expect(masked).not.toMatch(/FAKEfake|FAKEFAKE|ZmFr|eyJa/);
        const [, , command] = await maskArgv(['sh', '-c', 'run ' + text + ' x']);
        expect(shape.test(command), command).toBe(false);
        expect(command).not.toMatch(/FAKEfake|FAKEFAKE|ZmFr|eyJa/);
      }
    }
  });
});
