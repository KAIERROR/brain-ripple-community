import assert from 'node:assert/strict';
import { test } from 'vitest';

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { needsApiKeyFile, notarizeNames, signingNames, signingPlan, vaultKeyNames, notaryPrefix, withApiKeyFile, writeApiKey } from './signing.mjs';

const secret = 'not-a-real-value-' + 'x'.repeat(12);
const all = Object.fromEntries([...signingNames, ...notarizeNames].map((name) => [name, secret]));
all.APPLE_API_KEY_PATH = '/keys/AuthKey.p8';
const exists = (path) => path === '/keys/AuthKey.p8';

test('nothing set: ad-hoc signature, no notarization, names of what is missing only', () => {
  const plan = signingPlan({ PATH: '/usr/bin' }, exists);
  assert.equal(plan.sign, false);
  assert.equal(plan.notarize, false);
  assert.deepEqual(plan.config, { bundle: { macOS: { signingIdentity: '-' } } });
  assert.match(plan.lines[0], /APPLE_CERTIFICATE、APPLE_CERTIFICATE_PASSWORD、APPLE_SIGNING_IDENTITY/);
  assert.equal(plan.childEnv.CI, 'true');
});

test('everything set: Developer ID signing and notarization, values passed on but never printed', () => {
  const plan = signingPlan({ ...all, PATH: '/usr/bin' }, exists);
  assert.equal(plan.sign, true);
  assert.equal(plan.notarize, true);
  assert.equal(plan.config, null);
  assert.equal(plan.childEnv.APPLE_CERTIFICATE, secret);
  assert.equal(plan.lines.join('\n').includes(secret), false);
});

test('a partial set never half-signs: missing pieces are dropped from the child environment', () => {
  const partial = signingPlan({ APPLE_CERTIFICATE: secret, APPLE_API_ISSUER: secret }, exists);
  assert.equal(partial.sign, false);
  assert.equal('APPLE_CERTIFICATE' in partial.childEnv, false);
  assert.equal('APPLE_API_ISSUER' in partial.childEnv, false);
  // Signed but the .p8 file is missing: sign, skip notarization.
  const noKeyFile = signingPlan({ ...all, APPLE_API_KEY_PATH: '/missing.p8' }, exists);
  assert.equal(noKeyFile.sign, true);
  assert.equal(noKeyFile.notarize, false);
  assert.equal('APPLE_API_KEY' in noKeyFile.childEnv, false);
  assert.match(noKeyFile.lines[1], /檔案不存在/);
});

test('Apple ID notarization is never passed on', () => {
  const plan = signingPlan({ ...all, APPLE_ID: 'someone@example.test', APPLE_PASSWORD: secret }, exists);
  assert.equal('APPLE_ID' in plan.childEnv, false);
  assert.equal('APPLE_PASSWORD' in plan.childEnv, false);
});

test('App Store Connect values from the Vault are dropped in unsigned, sign-only and notarized builds', () => {
  const vault = Object.fromEntries(vaultKeyNames.map((name) => [name, secret]));
  const signOnly = Object.fromEntries(signingNames.map((name) => [name, secret]));
  for (const [mode, env, sign, notarize] of [['unsigned', {}, false, false], ['sign-only', signOnly, true, false], ['notarized', all, true, true]]) {
    const plan = signingPlan({ ...env, ...vault, APP_STORE_CONNECT_OTHER: secret }, exists);
    assert.deepEqual([plan.sign, plan.notarize], [sign, notarize], mode);
    assert.deepEqual(Object.keys(plan.childEnv).filter((name) => name.startsWith('APP_STORE_CONNECT_')), [], mode);
    assert.equal(Object.values(plan.childEnv).filter((value) => value === secret).length, notarize ? 5 : sign ? 3 : 0, mode); // 3 signing + issuer and key id; the path is not the secret
  }
});

test('the Vault key becomes a 0600 file with Tauri names, and only when no key file was given', () => {
  assert.equal(needsApiKeyFile({ APP_STORE_CONNECT_API_KEY_P8: secret }), true);
  assert.equal(needsApiKeyFile({ APP_STORE_CONNECT_API_KEY_P8: secret, APPLE_API_KEY_PATH: '/keys/AuthKey.p8' }), false);
  assert.equal(needsApiKeyFile({}), false);
  assert.deepEqual(withApiKeyFile({ APP_STORE_CONNECT_KEY_ID: 'K', APP_STORE_CONNECT_ISSUER_ID: 'I' }, '/t/AuthKey.p8'),
    { APP_STORE_CONNECT_KEY_ID: 'K', APP_STORE_CONNECT_ISSUER_ID: 'I', APPLE_API_KEY_PATH: '/t/AuthKey.p8', APPLE_API_KEY: 'K', APPLE_API_ISSUER: 'I' });

  const dir = mkdtempSync(join(tmpdir(), 'signing-test-'));
  try {
    const key = writeApiKey('-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n', dir);
    assert.equal(statSync(key.path).mode & 0o777, 0o600);
    assert.equal(statSync(join(key.path, '..')).mode & 0o777, 0o700);
    assert.match(readFileSync(key.path, 'utf8'), /FAKE/);
    assert.equal(readFileSync(join(key.path, '..', 'pid'), 'utf8'), String(process.pid));
    assert.ok(basename(join(key.path, '..')).startsWith(notaryPrefix));
    key.remove();
    assert.equal(existsSync(join(key.path, '..')), false);
    assert.throws(() => writeApiKey(/** @type {any} */ (undefined), dir));
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
