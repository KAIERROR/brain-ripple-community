import assert from 'node:assert/strict';
import { test } from 'vitest';

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { release as cuaRelease } from './fetch-cua-driver.mjs';
import {
  cuaDriverPins,
  cuaDriverProblems,
  debugOnlyProblems,
  debugOnlyWords,
  developerIdProblems,
  developerIdRequirement,
  executables,
  profileOf,
  signatureProblems,
  teamFor,
  verifyBundle,
} from './verify-bundle.mjs';
import { helperAccessGroup, helperApp, helperBinary, helperId, infoPlist } from './vault-helper.mjs';

test('only a binary marked release passes', () => {
  assert.equal(profileOf(Buffer.from('xx brain-ripple-build-profile:release yy')), 'release');
  assert.equal(profileOf(Buffer.from('xx brain-ripple-build-profile:debug   yy')), 'debug');
  assert.equal(profileOf(Buffer.from('nothing')), 'unknown');
});

test('a release binary holding the keychain fallback of a debug build is refused', async () => {
  // The words are the ones the debug-only code prints, inside its #[cfg(debug_assertions)] function.
  const keys = await readFile(new URL('../src-tauri/src/keys.rs', import.meta.url), 'utf8');
  for (const words of debugOnlyWords) {
    const at = keys.indexOf(words);
    assert.ok(at > 0, words);
    const fn = keys.lastIndexOf('\npub fn ', at);
    assert.match(keys.slice(keys.lastIndexOf('\n\n', fn), fn), /#\[cfg\(debug_assertions\)\]$/);
  }
  assert.deepEqual(debugOnlyProblems(Buffer.from('x brain-ripple-build-profile:release x')), []);
  const withDebugWords = 'x brain-ripple-build-profile:release x brain-ripple: ' + debugOnlyWords[0] + ': the pairing token stays';
  assert.deepEqual(debugOnlyProblems(Buffer.from(withDebugWords)), ['the app binary has debug-only code ("' + debugOnlyWords[0] + '")']);
  assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', { developerId: true }, fakeApp({ program: withDebugWords }).tools),
    ['the app binary has debug-only code ("' + debugOnlyWords[0] + '")']);
  assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', { developerId: true }, fakeApp().tools), []);
});

test('hardened runtime is required and injection entitlements are refused', () => {
  const runtime = 'CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1+7 location=embedded';
  const plain = 'CodeDirectory v=20500 size=1 flags=0x2(adhoc) hashes=1+7 location=embedded';
  const xml = (...keys) => '<plist><dict>' + keys.map((key) => '<key>' + key + '</key><true/>').join('') + '</dict></plist>';
  assert.deepEqual(signatureProblems('node', runtime, xml('com.apple.security.cs.allow-unsigned-executable-memory')), []);
  assert.deepEqual(signatureProblems('app', plain, ''), ['app: no hardened runtime']);
  assert.deepEqual(
    signatureProblems('node', runtime, xml('com.apple.security.get-task-allow', 'com.apple.security.cs.disable-library-validation')),
    ['node: has com.apple.security.cs.disable-library-validation', 'node: has com.apple.security.get-task-allow'],
  );
  assert.deepEqual(signatureProblems('x', runtime, xml('com.apple.security.cs.allow-dyld-environment-variables')),
    ['x: has com.apple.security.cs.allow-dyld-environment-variables']);
});

const signed = (team, time = 'Timestamp=Dec 11, 2026 at 10:00:00') =>
  ['Executable=/x', 'Authority=Developer ID Application: Someone (' + team + ')', 'TeamIdentifier=' + team, time].join('\n');

test('each executable carries its expected Team ID and a secure timestamp', () => {
  assert.deepEqual(executables.map(teamFor), ['6NJPF28Y92', '6NJPF28Y92', 'YCK386LBJ7', '2DC432GLL2', '6NJPF28Y92']);
  assert.deepEqual(developerIdProblems('app', signed('6NJPF28Y92'), '6NJPF28Y92'), []);
  assert.deepEqual(developerIdProblems('node', signed('ABCDE12345'), '6NJPF28Y92'), ['node: Team ID ABCDE12345, expected 6NJPF28Y92']);
  // A re-signed cua-driver or Codex carries our Team ID instead of theirs.
  assert.deepEqual(developerIdProblems('Resources/cua-driver', signed('6NJPF28Y92'), teamFor('Resources/cua-driver')),
    ['Resources/cua-driver: Team ID 6NJPF28Y92, expected YCK386LBJ7']);
  const adhoc = 'Executable=/x\nSignature=adhoc\nTeamIdentifier=not set';
  assert.deepEqual(developerIdProblems('app', adhoc, '6NJPF28Y92'), [
    'app: signed by no certificate, expected a Developer ID Application certificate',
    'app: Team ID not set, expected 6NJPF28Y92',
    'app: no secure timestamp',
  ]);
  assert.deepEqual(developerIdProblems('app', signed('6NJPF28Y92', 'Signed Time=Dec 11, 2026 at 10:00:00'), '6NJPF28Y92'),
    ['app: no secure timestamp']);
});

test('the cua-driver pins are read from cua_host.rs and include the fetched release', async () => {
  const source = await readFile(new URL('../src-tauri/src/cua_host.rs', import.meta.url), 'utf8');
  const pins = cuaDriverPins(source);
  assert.ok(pins.length >= 1);
  assert.ok(pins.includes(cuaRelease.binarySha256));
  assert.deepEqual(cuaDriverPins('pub const CUA_DRIVER_PINS: &[&str] = &["' + 'a'.repeat(64) + '", "' + 'b'.repeat(64) + '"];'),
    ['a'.repeat(64), 'b'.repeat(64)]);
  assert.deepEqual(cuaDriverPins('const OTHER: &str = "' + 'a'.repeat(64) + '";'), []);
});

test('only a Developer ID Application leaf certificate passes, not another certificate of the same team', () => {
  const development = signed('6NJPF28Y92').replace('Developer ID Application:', 'Apple Development:');
  assert.deepEqual(developerIdProblems('app', development, '6NJPF28Y92'),
    ['app: signed by Apple Development: Someone (6NJPF28Y92), expected a Developer ID Application certificate']);
  // The leaf is the first Authority= line; the CA lines after it do not count.
  const chain = signed('6NJPF28Y92').replace('Authority=Developer ID Application: Someone (6NJPF28Y92)',
    'Authority=Apple Distribution: Someone (6NJPF28Y92)\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA');
  assert.equal(developerIdProblems('app', chain, '6NJPF28Y92').length, 1);
});

test('a cua-driver whose SHA-256 is not pinned is refused', () => {
  const bytes = Buffer.from('the cua-driver Cua AI signed');
  const pinned = 'const CUA_DRIVER_PINS: &[&str] = &["' + createHash('sha256').update(bytes).digest('hex') + '"];';
  assert.deepEqual(cuaDriverProblems(bytes, pinned), []);
  assert.deepEqual(cuaDriverProblems(Buffer.from('the same cua-driver, re-signed'), pinned),
    ['Resources/cua-driver: SHA-256 is not in CUA_DRIVER_PINS (re-signed?)']);
  assert.equal(cuaDriverProblems(bytes, 'const OTHER: &str = "";').length, 1);
});

const string = (key, value) => '<key>' + key + '</key><string>' + value + '</string>';
const helperRights = (more = '') => '<plist version="1.0"><dict>' + string('com.apple.application-identifier', '6NJPF28Y92.' + helperId)
  + string('com.apple.developer.team-identifier', '6NJPF28Y92') + '<key>keychain-access-groups</key><array><string>' + helperAccessGroup + '</string></array>'
  + more + '</dict></plist>';
const helperProfile = 'x<plist version="1.0"><dict><key>Entitlements</key>' + /<dict>.*<\/dict>/.exec(helperRights())[0]
  + '<key>ProvisionsAllDevices</key><true/><key>ExpirationDate</key><date>2999-01-01T00:00:00Z</date></dict></plist>x';
/**
 * A fake finished .app for verifyBundle: every executable signed with the given details (by Contents/ path), the
 * app binary marked release, cua-driver bytes against the given cua_host.rs, and the Agent browser helper as a
 * Developer ID build (`developerId`) or an unsigned one leaves it.
 */
function fakeApp({ program = 'x brain-ripple-build-profile:release x', details = {}, driver = 'cua', pins = 'cua', verify = 0, requirement = 0, developerId = true, missing = [], helper = {} } = {}) {
  const inside = { rights: developerId ? helperRights() : '', id: helperId, info: infoPlist('0.1.0', '13.3'), profile: developerId ? helperProfile : null, ...helper };
  const runtime = 'CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1+7 location=embedded';
  const calls = [];
  const sha = (text) => createHash('sha256').update(Buffer.from(text)).digest('hex');
  return {
    calls,
    tools: {
      codesign: (args) => {
        calls.push(args);
        if (args[0] === '--verify') return { status: args.includes('-R') ? requirement : verify, stdout: '', stderr: '' };
        const relative = args.at(-1).replace('/b/Brain Ripple.app/Contents/', '');
        if (missing.includes(relative)) return { status: 1, stdout: '', stderr: relative + ': No such file or directory' };
        if (args[0] === '-d') return { status: 0, stdout: relative === helperBinary ? inside.rights : '<plist><dict></dict></plist>', stderr: '' };
        return { status: 0, stdout: '', stderr: 'Identifier=' + (relative === helperBinary ? inside.id : 'x') + '\n' + runtime + '\n' + (details[relative] ?? signed(teamFor(relative))) };
      },
      read: async (path) => {
        const name = path.split('/' + helperApp + '/Contents/')[1];
        if (name === 'Info.plist') return Buffer.from(inside.info);
        if (name === 'embedded.provisionprofile') {
          if (inside.profile === null) throw new Error('ENOENT');
          return Buffer.from(inside.profile);
        }
        return Buffer.from(path.endsWith('brain-ripple-desktop') ? program : driver);
      },
      cuaSource: async () => 'pub const CUA_DRIVER_PINS: &[&str] = &["' + sha(pins) + '"];',
    },
  };
}

test('verifyBundle runs the Developer ID checks on every executable, and only for a Developer ID build', async () => {
  const good = fakeApp();
  assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', { developerId: true }, good.tools), []);
  // -dvv: the Authority lines are only in the more verbose output.
  assert.deepEqual(good.calls.filter((args) => args[0].startsWith('-dv')).map((args) => args[0]), ['-dvv', '-dvv', '-dvv', '-dvv', '-dvv']);
  assert.deepEqual(good.calls.at(-2), ['--verify', '--deep', '--strict', '/b/Brain Ripple.app']);
  assert.deepEqual(good.calls.at(-1), ['--verify', '--strict', '-R', '=' + developerIdRequirement, '/b/Brain Ripple.app']);
  assert.equal(developerIdRequirement, 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
    + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "6NJPF28Y92"');

  for (const relative of executables) {
    const bad = fakeApp({ details: { [relative]: signed('ABCDE12345', 'Signed Time=Dec 11, 2026') } });
    const problems = await verifyBundle('/b/Brain Ripple.app', { developerId: true }, bad.tools);
    assert.deepEqual(problems, [relative + ': Team ID ABCDE12345, expected ' + teamFor(relative), relative + ': no secure timestamp']);
    const unsigned = fakeApp({ developerId: false, details: { [relative]: signed('ABCDE12345', 'Signed Time=Dec 11, 2026') } });
    assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', {}, unsigned.tools), []);
  }

  const resigned = fakeApp({ driver: 'cua re-signed' });
  assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', { developerId: true }, resigned.tools),
    ['Resources/cua-driver: SHA-256 is not in CUA_DRIVER_PINS (re-signed?)']);
  assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', { developerId: false }, fakeApp({ developerId: false, driver: 'cua re-signed' }).tools), []);

  const unsealed = fakeApp({ developerId: false, verify: 1 });
  assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', {}, unsealed.tools), ['codesign --verify --deep --strict failed for the app']);

  const otherAnchor = fakeApp({ requirement: 3 });
  assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', { developerId: true }, otherAnchor.tools),
    ['codesign --verify -R (Developer ID, team 6NJPF28Y92) failed for the app']);
  assert.deepEqual(await verifyBundle('/b/Brain Ripple.app', {}, fakeApp({ developerId: false, requirement: 3 }).tools), []);
});

// the Agent browser helper inside the app.
const verifyHelper = (options) => verifyBundle('/b/Brain Ripple.app', { developerId: options.developerId ?? true }, fakeApp(options).tools);

test('an app without the Agent browser helper is refused, signed or not', async () => {
  for (const developerId of [true, false]) {
    assert.deepEqual(await verifyHelper({ developerId, missing: [helperBinary] }), [helperBinary + ': not signed or missing']);
  }
});

test('the helper must be signed as and say it is com.belltech.brainripple.vault', async () => {
  for (const developerId of [true, false]) {
    assert.deepEqual(await verifyHelper({ developerId }), []);
    assert.deepEqual(await verifyHelper({ developerId, helper: { id: 'com.belltech.brainripple' } }),
      [helperApp + ': signed as com.belltech.brainripple, expected com.belltech.brainripple.vault']);
    assert.deepEqual(await verifyHelper({ developerId, helper: { info: infoPlist('0.1.0', '13.3').replace(helperId, 'com.example.other') } }),
      [helperApp + ': its Info.plist says com.example.other, expected com.belltech.brainripple.vault']);
  }
});

test('the helper carries its own entitlements and no other, and none in an unsigned build', async () => {
  const camera = helperRights('<key>com.apple.security.device.camera</key><true/>');
  assert.deepEqual(await verifyHelper({ helper: { rights: camera } }), [helperApp + ': has com.apple.security.device.camera, which it may not have']);
  assert.equal((await verifyHelper({ developerId: false, helper: { rights: helperRights() } })).length, 3);
  assert.equal((await verifyHelper({ helper: { rights: '' } })).length, 3);
});

test('a Developer ID helper has the profile its entitlements need', async () => {
  assert.deepEqual(await verifyHelper({ helper: { profile: null } }), [helperApp + ': has no provisioning profile']);
  assert.deepEqual(await verifyHelper({ helper: { profile: helperProfile.replace('2999', '2001') } }),
    [helperApp + ': its provisioning profile has expired or has no end date']);
});
