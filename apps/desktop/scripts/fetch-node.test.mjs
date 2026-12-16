import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';

import { entitlements, release, signArgs, signingIdentity, signingKeychain } from './fetch-node.mjs';

test('the bundled Node is a pinned Node 22 release', () => {
  assert.match(release.version, /^v22\.\d+\.\d+$/);
  assert.equal(release.asset, release.folder + '.tar.xz');
  assert.ok(release.folder.endsWith('-darwin-arm64'));
  assert.match(release.archiveSha256, /^[0-9a-f]{64}$/);
  assert.match(release.binarySha256, /^[0-9a-f]{64}$/);
  assert.equal(release.teamId, 'HX7739G8FX');
});

test('it is re-signed with the hardened runtime and only V8 entitlements', async () => {
  const plist = await readFile(entitlements, 'utf8');
  const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]);
  assert.deepEqual(keys.sort(), ['com.apple.security.cs.allow-unsigned-executable-memory', 'com.apple.security.cs.disable-executable-page-protection']);
  assert.deepEqual(signArgs('-', 'f').slice(0, 5), ['--force', '--sign', '-', '--options', 'runtime']);
  assert.ok(!signArgs('-', 'f').includes('--timestamp'));
  const id = 'Developer ID Application: X (T)';
  const signed = signArgs(id, 'f', '/tmp/k/build.keychain-db');
  assert.ok(signed.includes('--timestamp'));
  assert.equal(signed[signed.indexOf('--keychain') + 1], '/tmp/k/build.keychain-db');
  assert.equal(signed.at(-1), 'f');
  assert.equal(signingIdentity({}), '-');
  assert.equal(signingIdentity({ APPLE_SIGNING_IDENTITY: '  ' }), '-');
  assert.equal(signingIdentity({ APPLE_SIGNING_IDENTITY: 'Developer ID Application: X (T)' }), 'Developer ID Application: X (T)');
});

test('a Developer ID signature uses only the temporary keychain, never the person\'s keychains', () => {
  const id = 'Developer ID Application: X (T)';
  assert.equal(signingKeychain({}, '-'), undefined);
  assert.throws(() => signingKeychain({}, id), /BRAIN_RIPPLE_SIGN_KEYCHAIN/);
  assert.throws(() => signingKeychain({ BRAIN_RIPPLE_SIGN_KEYCHAIN: 'login.keychain-db' }, id), /temporary keychain/);
  assert.throws(() => signArgs(id, 'f'), /temporary keychain/);
  assert.equal(signingKeychain({ BRAIN_RIPPLE_SIGN_KEYCHAIN: '/tmp/k/build.keychain-db' }, id), '/tmp/k/build.keychain-db');
});
