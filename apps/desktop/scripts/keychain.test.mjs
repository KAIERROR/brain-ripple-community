import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'vitest';

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { intermediate, keychainCommands, maxBuildAge, openTempKeychain, parseKeychainList, removeLeftovers, samePath } from './keychain.mjs';
import { notaryPrefix } from './signing.mjs';

const fake = 'not-a-real-value-' + 'x'.repeat(12);
const env = { APPLE_CERTIFICATE: Buffer.from('fake p12 bytes').toString('base64'), APPLE_CERTIFICATE_PASSWORD: fake };
const login = '/Users/someone/Library/Keychains/login.keychain-db';
/** Each test's own temporary folder, so no real leftover folder is looked at. */
const own = () => ({ tmp: mkdtempSync(join(tmpdir(), 'kc-test-')), alive: () => true, warn: () => undefined });
/**
 * A fake `security`: records each command and keeps a user search list (the login keychain at first) that
 * `list-keychains -d user -s` sets, `list-keychains -d user` prints and `delete-keychain` takes an entry off.
 */
function fakeSecurity(seen, extra = () => undefined, list = [login]) {
  const run = (args) => {
    seen.push(args);
    extra(args, run);
    if (args[0] === 'list-keychains' && args.length === 3) return run.list.map((entry) => '    "' + entry + '"\n').join('');
    if (args[0] === 'list-keychains') run.list = args.slice(4);
    if (args[0] === 'delete-keychain') run.list = run.list.filter((entry) => !samePath(entry, args[1]));
    return '';
  };
  run.list = [...list];
  return run;
}
const names = (seen) => seen.map((args) => args[0] + (args[0] === 'list-keychains' ? (args.includes('-s') ? ' -s' : ' read') : ''));

test('its own keychain file only, the key for codesign only, so nothing asks', () => {
  const commands = keychainCommands('/t/build.keychain-db', 'pw', '/t/certificate.p12', 'p12pw');
  assert.deepEqual(commands.map((args) => args[0]), ['create-keychain', 'set-keychain-settings', 'unlock-keychain', 'import', 'import', 'set-key-partition-list']);
  for (const args of commands) assert.ok(args.includes('/t/build.keychain-db'), args[0] + ' names the temporary keychain');
  const imported = commands[3];
  assert.equal(imported[imported.indexOf('-T') + 1], '/usr/bin/codesign');
  assert.deepEqual(commands[4].slice(0, 2), ['import', intermediate.path]);
  assert.ok(commands.flat().every((arg) => !/login\.keychain|default-keychain|list-keychains/.test(arg)));
});

test('the Developer ID G2 intermediate is the pinned public Apple certificate', () => {
  assert.equal(createHash('sha256').update(readFileSync(intermediate.path)).digest('hex'), intermediate.sha256);
  const other = join(mkdtempSync(join(tmpdir(), 'kc-test-')), 'other.cer');
  writeFileSync(other, 'not the certificate');
  assert.throws(() => openTempKeychain(env, () => '', { path: other, sha256: intermediate.sha256 }, existsSync, own()), /SHA-256 pin/);
});

test('the search list gets the temporary keychain first, and close takes only that entry off', () => {
  assert.deepEqual(parseKeychainList('    "/a/login.keychain-db"\n    "/b/x.keychain-db"\n'), ['/a/login.keychain-db', '/b/x.keychain-db']);
  assert.ok(samePath('/private/var/folders/a/T/x', '/var/folders/a/T/x') && !samePath('/private/x', '/x'));
  const seen = [];
  const run = fakeSecurity(seen);
  const keychain = openTempKeychain(env, run, intermediate, existsSync, own());
  assert.deepEqual(run.list, [keychain.path, login]);
  // Another program (or a second build) adds its keychain during this build: it must still be there after close.
  const added = '/Users/someone/Library/Keychains/added-meanwhile.keychain-db';
  run.list = ['/private' + keychain.path, added, login];
  keychain.close();
  assert.deepEqual(run.list, [added, login]);
  // Taken off the list itself, before delete-keychain (which may fail and also takes it off on a real Mac).
  const writes = seen.filter((args) => args[0] === 'list-keychains' && args.includes('-s'));
  assert.deepEqual(writes.at(-1), ['list-keychains', '-d', 'user', '-s', added, login]);
  assert.ok(seen.flat().every((arg) => !/default-keychain/.test(arg)));
});

test('two builds that overlap each leave the other one listed', () => {
  const seen = [];
  const run = fakeSecurity(seen);
  // The fake `security` makes no keychain files: both count as present.
  const first = openTempKeychain(env, run, intermediate, () => true, own());
  const second = openTempKeychain(env, run, intermediate, () => true, own());
  assert.deepEqual(run.list, [second.path, first.path, login]);
  first.close();
  assert.deepEqual(run.list, [second.path, login]);
  second.close();
  assert.deepEqual(run.list, [login]);
});

test('a listed temporary keychain whose file is gone is dropped from the list', () => {
  const stale = '/private/var/folders/x/T/brain-ripple-sign-old123/build.keychain-db';
  const seen = [];
  const run = fakeSecurity(seen, undefined, [stale, login]);
  const keychain = openTempKeychain(env, run, intermediate, (path) => path !== stale, own());
  assert.deepEqual(run.list, [keychain.path, login]);
  keychain.close();
  assert.deepEqual(run.list, [login]);
});

test('the leftover keychain of a killed build is deleted with its private key, a running build is left alone', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kc-test-'));
  const folder = (name, pid) => {
    const path = join(tmp, 'brain-ripple-sign-' + name);
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(path, 'build.keychain-db'), 'fake keychain');
    if (pid !== undefined) writeFileSync(join(path, 'pid'), String(pid));
    return path;
  };
  const dead = folder('dead', 111);
  const running = folder('running', 222);
  const noPidOld = folder('nopid-old');
  const noPidNew = folder('nopid-new');
  const other = join(tmp, 'something-else');
  mkdirSync(other);
  const seen = [];
  const run = fakeSecurity(seen, undefined, [join(dead, 'build.keychain-db'), join(running, 'build.keychain-db'), login]);
  const now = statSync(noPidNew).mtimeMs + 1000;
  // No pid file and made more than a minute ago: a build killed between making the folder and writing its pid.
  const old = (path) => (path === noPidOld ? now - 120_000 : now);
  removeLeftovers(run, { tmp, alive: (pid) => pid === 222, now, mtime: old });
  assert.ok(!existsSync(dead) && !existsSync(noPidOld));
  assert.ok(existsSync(running) && existsSync(noPidNew) && existsSync(other));
  assert.deepEqual(seen.filter((args) => args[0] === 'delete-keychain').map((args) => args[1]).sort(), [join(dead, 'build.keychain-db'), join(noPidOld, 'build.keychain-db')].sort());
  assert.deepEqual(run.list, [join(running, 'build.keychain-db'), login]);

  // openTempKeychain does this first, and its own folder records this process.
  const fresh = fakeSecurity([]);
  const again = folder('dead-again', 333);
  const keychain = openTempKeychain(env, fresh, intermediate, existsSync, { tmp, alive: () => false, warn: () => undefined });
  assert.ok(!existsSync(again));
  assert.equal(readFileSync(join(dirname(keychain.path), 'pid'), 'utf8'), String(process.pid));
  keychain.close();
});

test('a leftover older than a day goes even when its pid runs again; links and other users\' folders stay', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kc-test-'));
  const outside = mkdtempSync(join(tmpdir(), 'kc-outside-'));
  writeFileSync(join(outside, 'build.keychain-db'), 'not ours');
  const folder = (name) => {
    const path = join(tmp, 'brain-ripple-sign-' + name);
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(path, 'pid'), '222');
    return path;
  };
  const reused = folder('reused');
  writeFileSync(join(reused, 'build.keychain-db'), 'fake keychain');
  const young = folder('young');
  writeFileSync(join(young, 'build.keychain-db'), 'fake keychain');
  const linkedFolder = join(tmp, 'brain-ripple-sign-link');
  symlinkSync(outside, linkedFolder);
  const linkedKeychain = folder('linked-keychain');
  symlinkSync(join(outside, 'build.keychain-db'), join(linkedKeychain, 'build.keychain-db'));
  const seen = [];
  const now = Date.now();
  const age = (path) => (path === young ? now - 1000 : now - maxBuildAge - 1000);
  // pid 222 runs (another program now); every folder but `young` is older than a day.
  removeLeftovers(fakeSecurity(seen), { tmp, alive: () => true, now, mtime: age });
  assert.ok(!existsSync(reused));
  assert.ok(existsSync(young));
  assert.ok(existsSync(linkedFolder) && existsSync(linkedKeychain) && existsSync(join(outside, 'build.keychain-db')));
  assert.deepEqual(seen.map((args) => args[1]), [join(reused, 'build.keychain-db')]);
  // A folder of another user (here: a uid that is not this one) is never touched.
  const theirs = folder('theirs');
  removeLeftovers(fakeSecurity([]), { tmp, alive: () => false, now, mtime: age, uid: (process.getuid?.() ?? 0) + 1 });
  assert.ok(existsSync(theirs) && existsSync(young));
});

test('a killed build\'s notary key folder goes too, with no security call; a running build\'s and a linked key stay', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kc-test-'));
  const outside = mkdtempSync(join(tmpdir(), 'kc-outside-'));
  writeFileSync(join(outside, 'AuthKey.p8'), 'not ours');
  const folder = (name, pid) => {
    const path = join(tmp, notaryPrefix + name);
    mkdirSync(path, { mode: 0o700 });
    if (pid !== undefined) writeFileSync(join(path, 'pid'), String(pid));
    return path;
  };
  const dead = folder('dead', 111);
  writeFileSync(join(dead, 'AuthKey.p8'), 'FAKE KEY');
  const running = folder('running', 222);
  writeFileSync(join(running, 'AuthKey.p8'), 'FAKE KEY');
  const noPidOld = folder('nopid-old');
  writeFileSync(join(noPidOld, 'AuthKey.p8'), 'FAKE KEY');
  const linked = folder('linked', 111);
  symlinkSync(join(outside, 'AuthKey.p8'), join(linked, 'AuthKey.p8'));
  const seen = [];
  const now = Date.now();
  removeLeftovers(fakeSecurity(seen), { tmp, alive: (pid) => pid === 222, now, mtime: (path) => (path === noPidOld ? now - 120_000 : now) });
  assert.ok(!existsSync(dead) && !existsSync(noPidOld));
  assert.ok(existsSync(running) && existsSync(linked) && existsSync(join(outside, 'AuthKey.p8')));
  assert.deepEqual(seen, []);
});

test('the .p12 exists 0600 only during the import, and everything is deleted on close', () => {
  const seen = [];
  const keychain = openTempKeychain(env, fakeSecurity(seen, (args) => {
    if (args[0] === 'import' && args.includes('pkcs12')) {
      assert.equal(statSync(args[1]).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(args[1])).mode & 0o777, 0o700);
    }
  }), intermediate, existsSync, own());
  assert.ok(!existsSync(join(dirname(keychain.path), 'certificate.p12')));
  keychain.close();
  assert.deepEqual(names(seen), ['create-keychain', 'set-keychain-settings', 'unlock-keychain', 'import', 'import', 'set-key-partition-list', 'list-keychains read', 'list-keychains -s', 'list-keychains read', 'list-keychains -s', 'delete-keychain']);
  // Locks after 2 hours only, not on sleep (-l): a long build on a laptop keeps signing.
  assert.deepEqual(seen[1], ['set-keychain-settings', '-ut', '7200', keychain.path]);
  assert.ok(!existsSync(dirname(keychain.path)));
});

test('a failed step deletes the keychain and says nothing secret', () => {
  let folder = '';
  const seen = [];
  assert.throws(
    () => openTempKeychain(env, (args) => {
      seen.push(args[0]);
      if (args[0] === 'import' && args.includes('pkcs12')) {
        folder = dirname(args[1]);
        throw Object.assign(new Error('security import ' + args.join(' ')), { status: 1 });
      }
    }, intermediate, existsSync, own()),
    (error) => error.message === 'temporary keychain: security import exited 1' && !error.message.includes(fake),
  );
  assert.deepEqual(seen, ['create-keychain', 'set-keychain-settings', 'unlock-keychain', 'import', 'delete-keychain']);
  assert.ok(folder !== '' && !existsSync(folder));
  assert.throws(() => openTempKeychain({}, () => undefined, intermediate, existsSync, own()), /APPLE_CERTIFICATE is not set/);
});

/** `security` as execFileSync reports it when a command fails: its exit code, and what it said on stderr. */
const failed = (args, stderr, status = 1) => Object.assign(new Error('Command failed: security ' + args.join(' ')), { status, stderr });
/** What macOS says for errSecDuplicateItem (`security error -25299`). */
const duplicate = 'security: SecKeychainItemImport: The specified item already exists in the keychain.\n';

test('a .p12 that already brought Apple\'s intermediate is fine: the build goes on', () => {
  const seen = [];
  const keychain = openTempKeychain(env, fakeSecurity(seen, (args) => {
    if (args[0] === 'import' && args[1] === intermediate.path) throw failed(args, duplicate);
  }), intermediate, existsSync, own());
  assert.deepEqual(names(seen), ['create-keychain', 'set-keychain-settings', 'unlock-keychain', 'import', 'import', 'set-key-partition-list', 'list-keychains read', 'list-keychains -s']);
  keychain.close();
  assert.ok(!existsSync(dirname(keychain.path)));
});

test('any other failure stops the build, also "already exists" for something else, and names the step only', () => {
  const isIntermediate = (args) => args[0] === 'import' && args[1] === intermediate.path;
  for (const [what, fails, stderr, status, message] of [
    ['the intermediate for another reason', isIntermediate, 'security: SecKeychainItemImport: Unknown format in import.\n', 1, 'import exited 1'],
    ['the intermediate, and nothing said', isIntermediate, undefined, 1, 'import exited 1'],
    ['the intermediate, another exit code', isIntermediate, duplicate, 161, 'import exited 161'],
    ['the .p12 exists already', (args) => args[0] === 'import' && args.includes('pkcs12'), duplicate, 1, 'import exited 1'],
    ['the keychain exists already', (args) => args[0] === 'create-keychain', duplicate, 1, 'create-keychain exited 1'],
    ['the partition list', (args) => args[0] === 'set-key-partition-list', duplicate, 1, 'set-key-partition-list exited 1'],
    ['the search list', (args) => args[0] === 'list-keychains', 'security: ' + fake, 1, 'list-keychains exited 1'],
  ]) {
    const seen = [];
    let folder = '';
    assert.throws(() => openTempKeychain(env, fakeSecurity(seen, (args) => {
      if (args[0] === 'create-keychain') folder = dirname(args.at(-1));
      if (fails(args)) throw failed(args, stderr, status);
    }), intermediate, existsSync, own()), { message: 'temporary keychain: security ' + message }, what);
    assert.ok(folder !== '' && !existsSync(folder), what + ': nothing is left');
  }
});
