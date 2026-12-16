import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

import { buildInternal, realDeps } from './build-internal.mjs';
import { removeBuildLeftovers } from './keychain.mjs';

const fake = 'not-a-real-value-' + 'x'.repeat(12);
const signing = { APPLE_CERTIFICATE: 'ZmFrZQ==', APPLE_CERTIFICATE_PASSWORD: fake, APPLE_SIGNING_IDENTITY: 'Developer ID Application: Someone (6NJPF28Y92)' };

/** Fake programs that record what happens, in order. */
function fakeDeps({ buildStatus = 0, problems = [], openFails = false, signal = null } = {}) {
  const events = [];
  const handlers = new Map();
  return {
    events,
    handlers,
    deps: {
      openTempKeychain: () => {
        events.push('open (handlers ' + handlers.size + ')');
        if (openFails) throw new Error('temporary keychain: security exited 1');
        return { path: '/t/brain-ripple-sign-x/build.keychain-db', close: () => events.push('close') };
      },
      writeApiKey: (p8) => {
        events.push('key ' + (p8 === fake ? 'written' : 'WRONG') + ' (handlers ' + handlers.size + ')');
        return { path: '/t/brain-ripple-notary-x/AuthKey.p8', remove: () => events.push('key removed') };
      },
      run: (command, args, options) => {
        if (args[0] === 'tauri.config.mjs') {
          const vault = Object.keys(options.env).filter((name) => name.startsWith('APP_STORE_CONNECT_'));
          events.push('build ' + (options.env.BRAIN_RIPPLE_SIGN_KEYCHAIN ?? 'no keychain')
            + (options.env.APPLE_API_KEY_PATH ? ' key ' + options.env.APPLE_API_KEY_PATH : '') + (vault.length ? ' VAULT ' + vault.join(',') : ''));
          if (signal) handlers.get(signal)?.(signal);
          return { status: buildStatus };
        }
        events.push('run ' + command);
        return { status: 0, stdout: '', stderr: '' };
      },
      verifyBundle: async (app, options) => {
        events.push('verify developerId=' + options.developerId);
        return [...problems];
      },
      exists: () => false,
      removeLeftovers: () => events.push('leftovers removed (handlers ' + handlers.size + ')'),
      on: (signal, handler) => handlers.set(signal, handler),
      off: (signal, handler) => {
        if (handlers.get(signal) === handler) handlers.delete(signal);
      },
      log: () => undefined,
      error: () => undefined,
    },
  };
}

test('a Developer ID build signs from the temporary keychain, closes it, then runs the Developer ID checks', async () => {
  const { deps, events, handlers } = fakeDeps();
  assert.equal(await buildInternal([], signing, deps), 0);
  assert.deepEqual(events, ['leftovers removed (handlers 0)', 'open (handlers 4)', 'build /t/brain-ripple-sign-x/build.keychain-db', 'close', 'verify developerId=true']);
  assert.equal(handlers.size, 0);
});

test('an ad-hoc build opens no keychain and skips the Developer ID checks', async () => {
  const { deps, events, handlers } = fakeDeps();
  assert.equal(await buildInternal([], {}, deps), 0);
  assert.deepEqual(events, ['build no keychain', 'verify developerId=false']);
  assert.equal(handlers.size, 0);
});

test('a failed or interrupted build still closes the keychain and gives no app', async () => {
  const { deps, events, handlers } = fakeDeps({ buildStatus: 130 });
  assert.equal(await buildInternal([], signing, deps), 130);
  assert.deepEqual(events, ['leftovers removed (handlers 0)', 'open (handlers 4)', 'build /t/brain-ripple-sign-x/build.keychain-db', 'close']);
  assert.equal(handlers.size, 0);

  const failed = fakeDeps({ openFails: true });
  await assert.rejects(buildInternal([], signing, failed.deps), /security exited 1/);
  assert.equal(failed.handlers.size, 0);
});

test('a Developer ID check that fails stops the app from being handed out', async () => {
  const { deps } = fakeDeps({ problems: ['Resources/cua-driver: SHA-256 is not in CUA_DRIVER_PINS (re-signed?)'] });
  assert.equal(await buildInternal([], signing, deps), 1);
  const debug = fakeDeps();
  assert.equal(await buildInternal(['--debug'], signing, debug.deps), 1);
  assert.deepEqual(debug.events, []);
});

const vault = { APP_STORE_CONNECT_API_KEY_P8: fake, APP_STORE_CONNECT_KEY_ID: 'KEYID12345', APP_STORE_CONNECT_ISSUER_ID: 'issuer-fake' };

test('the App Store Connect key from the Vault reaches the build only as a file, deleted afterwards, in every mode', async () => {
  const notarized = fakeDeps();
  assert.equal(await buildInternal([], { ...signing, ...vault }, notarized.deps), 0);
  assert.deepEqual(notarized.events, ['leftovers removed (handlers 0)', 'key written (handlers 4)', 'open (handlers 4)',
    'build /t/brain-ripple-sign-x/build.keychain-db key /t/brain-ripple-notary-x/AuthKey.p8', 'close', 'key removed',
    'verify developerId=true', 'run /usr/bin/xcrun', 'run /usr/sbin/spctl']);
  assert.equal(notarized.handlers.size, 0);

  // Unsigned: nothing can be notarized, and the key still never reaches the build.
  const unsigned = fakeDeps();
  assert.equal(await buildInternal([], vault, unsigned.deps), 0);
  assert.deepEqual(unsigned.events, ['leftovers removed (handlers 0)', 'key written (handlers 4)', 'build no keychain', 'key removed', 'verify developerId=false']);

  // A key file given by path is not overwritten (here it does not exist, so no notarization); the Vault names are
  // still dropped.
  const given = fakeDeps();
  assert.equal(await buildInternal([], { ...signing, ...vault, APPLE_API_KEY_PATH: '/keys/AuthKey.p8' }, given.deps), 0);
  assert.deepEqual(given.events, ['leftovers removed (handlers 0)', 'open (handlers 4)', 'build /t/brain-ripple-sign-x/build.keychain-db', 'close', 'verify developerId=true']);
});

test('a failed build or keychain still deletes the key file', async () => {
  const failed = fakeDeps({ buildStatus: 1 });
  assert.equal(await buildInternal([], { ...signing, ...vault }, failed.deps), 1);
  assert.deepEqual(failed.events.slice(-2), ['close', 'key removed']);

  const noKeychain = fakeDeps({ openFails: true });
  await assert.rejects(buildInternal([], { ...signing, ...vault }, noKeychain.deps), /security exited 1/);
  assert.deepEqual(noKeychain.events.at(-1), 'key removed');
  assert.equal(noKeychain.handlers.size, 0);
});

test('a build interrupted by a signal fails even when the build exits 0', async () => {
  const { deps, events, handlers } = fakeDeps({ signal: 'SIGTERM' });
  assert.equal(await buildInternal([], { ...signing, ...vault }, deps), 1);
  assert.deepEqual(events.slice(-2), ['close', 'key removed']);
  assert.equal(events.some((event) => event.startsWith('verify')), false);
  assert.equal(handlers.size, 0);
});

const script = `
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { buildInternal } from ${JSON.stringify(fileURLToPath(new URL('./build-internal.mjs', import.meta.url)))};
const env = ${JSON.stringify(signing)};
const code = await buildInternal([], env, {
  openTempKeychain: () => ({ path: '/t/k', close: () => writeSync(1, 'closed\\n') }),
  writeApiKey: () => { throw new Error('no key in this test'); },
  run: (command, args) => {
    if (args[0] !== 'tauri.config.mjs') return { status: 0, stdout: '', stderr: '' };
    writeSync(1, 'building\\n');
    return spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 1500)']);
  },
  verifyBundle: async () => { writeSync(1, 'verified\\n'); return []; },
  exists: () => false,
  removeLeftovers: () => undefined,
  on: (signal, handler) => process.on(signal, handler),
  off: (signal, handler) => process.off(signal, handler),
  log: () => undefined,
  error: () => undefined,
});
writeSync(1, 'code ' + code + '\\n');
process.exit(code);
`;

for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGQUIT']) {
  test('a real signal during the build makes build:internal fail after cleaning up: ' + signal, async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('building') && child.signalCode === null && !child.killed) child.kill(signal);
    });
    const [code] = await once(child, 'exit');
    assert.equal(out, 'building\nclosed\ncode 1\n');
    assert.equal(code, 1);
  }, 20_000);
}

test('the real wiring deletes the leftovers of killed builds with the real security', () => {
  // A no-op here left every fake-deps test green while a real build never cleaned up.
  assert.equal(realDeps.removeLeftovers, removeBuildLeftovers);
});
