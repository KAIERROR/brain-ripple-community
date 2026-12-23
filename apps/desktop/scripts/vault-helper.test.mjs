// Run by the root `vitest run` (project scripts, vitest.config.ts), like verify-bundle.test.mjs.
// How the Agent browser helper is packed and signed. Nothing is compiled or signed here and no real
// certificate, profile or keychain is read: the profiles are made up in this file.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

import {
  allowedEntitlements,
  entitlementProblems,
  entitlements,
  helperAccessGroup,
  helperApp,
  helperBinary,
  helperId,
  helperName,
  helperSigning,
  infoPlist,
  parentConstraint,
  profileProblems,
  readDict,
  signArgs,
  sourceFiles,
  startProblem,
} from './vault-helper.mjs';

const now = Date.parse('2026-12-16T00:00:00Z');
const keychain = '/t/brain-ripple-sign-x/build.keychain-db';
const signed = { APPLE_SIGNING_IDENTITY: 'Developer ID Application: Someone (6NJPF28Y92)', BRAIN_RIPPLE_SIGN_KEYCHAIN: keychain };
const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');
const plist = (body) => '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>' + body + '</dict></plist>';

/** A made-up profile: the plist between bytes that stand in for Apple's signature. */
function profile({ id = '6NJPF28Y92.' + helperId, group = '6NJPF28Y92.*', everyMac = '<key>ProvisionsAllDevices</key><true/>', expires = '2044-12-06T00:00:00Z' } = {}) {
  return Buffer.concat([Buffer.from([0x30, 0x82, 0xff, 0x00]), Buffer.from(plist('<key>DeveloperCertificates</key><array><data>AAAA</data></array>'
    + '<key>Entitlements</key><dict><key>com.apple.application-identifier</key><string>' + id + '</string>'
    + '<key>keychain-access-groups</key><array><string>' + group + '</string></array></dict>'
    + everyMac + '<key>ExpirationDate</key><date>' + expires + '</date>')), Buffer.from([0xa0, 0x82, 0xfe])]);
}

test('the bundle id, the access group and the place in the app are the registered ones, and match the build config', () => {
  assert.equal(helperId, 'com.belltech.brainripple.vault');
  assert.equal(helperAccessGroup, '6NJPF28Y92.com.belltech.brainripple.shared');
  const config = JSON.parse(read('../src-tauri/tauri.internal.conf.json'));
  assert.deepEqual(config.bundle.macOS.files, { [helperApp]: 'resources/vault-helper/Brain Ripple Vault.app' });
  // First: a signed build without a profile stops before anything else is built.
  assert.ok(config.build.beforeBuildCommand.startsWith('pnpm --filter @brain-ripple/desktop build:vault-helper && '));
  assert.equal(JSON.parse(read('../package.json')).scripts['build:vault-helper'], 'node scripts/vault-helper.mjs');
  assert.equal(helperBinary, helperApp + '/Contents/MacOS/' + helperName);
});

test('the Info.plist names the helper, its program and the oldest macOS, and keeps it out of the Dock', () => {
  const info = readDict(infoPlist('0.1.0', '13.3'));
  assert.equal(info.CFBundleIdentifier, helperId);
  assert.equal(info.CFBundleExecutable, helperName);
  assert.equal(info.CFBundleShortVersionString, '0.1.0');
  assert.equal(info.LSMinimumSystemVersion, '13.3');
  assert.equal(info.LSUIElement, true);
  // A background-only program may not show the vault window.
  assert.equal(info.LSBackgroundOnly, undefined);
});

test('the helper is built from every source file and no test', () => {
  assert.deepEqual(sourceFiles(['VaultFill.swift', 'VaultFillTests.swift', 'AgentApp.swift', 'test.sh', 'helper']), ['AgentApp.swift', 'VaultFill.swift', 'helper/main.swift']);
});

test('an unsigned build asks for no keychain group, also when a profile is named', () => {
  const plan = helperSigning({ BRAIN_RIPPLE_VAULT_PROFILE: '/x.provisionprofile' }, () => assert.fail('read a profile'), now);
  assert.deepEqual(plan, { identity: '-', keychain: undefined, profile: null });
  assert.deepEqual(signArgs(plan, '/h.app'), ['--force', '--sign', '-', '--options', 'runtime', '/h.app']);
});

test('a Developer ID build signs from the temporary keychain with the group and a secure timestamp', () => {
  const bytes = profile();
  const plan = helperSigning({ ...signed, BRAIN_RIPPLE_VAULT_PROFILE: '/x.provisionprofile' }, (file) => (file === '/x.provisionprofile' ? bytes : assert.fail(file)), now);
  assert.equal(plan.profile, bytes);
  assert.deepEqual(signArgs(plan, '/h.app'), ['--force', '--sign', signed.APPLE_SIGNING_IDENTITY, '--options', 'runtime',
    '--entitlements', entitlements, '--timestamp', '--keychain', keychain, '--launch-constraint-parent', parentConstraint, '/h.app']);
  assert.throws(() => helperSigning({ ...signed, BRAIN_RIPPLE_SIGN_KEYCHAIN: '', BRAIN_RIPPLE_VAULT_PROFILE: '/x' }, () => bytes, now), /temporary keychain/);
});

test('macOS lets only our app start the signed helper, and the build proves it', () => {
  const app = JSON.parse(read('../src-tauri/tauri.conf.json')).identifier;
  assert.deepEqual(readDict(readFileSync(parentConstraint, 'utf8')), { 'signing-identifier': app, 'team-identifier': '6NJPF28Y92' });
  const answers = { status: 1, signal: null, stdout: '{"error":"setup"}\n' };
  const killed = { status: null, signal: 'SIGKILL', stdout: '' };
  assert.equal(startProblem(answers, false), null);
  assert.equal(startProblem(killed, false), 'does not start');
  assert.equal(startProblem(killed, true), null);
  assert.equal(startProblem(answers, true), 'starts for a program that is not our app');
  // A program that hangs is not one that macOS refused.
  assert.equal(startProblem({ status: null, signal: 'SIGTERM', stdout: '' }, true), 'starts for a program that is not our app');
});

test('a Developer ID build stops without a profile that fits', () => {
  assert.throws(() => helperSigning(signed, () => assert.fail('read a profile'), now), /BRAIN_RIPPLE_VAULT_PROFILE/);
  const withProfile = (bytes) => () => helperSigning({ ...signed, BRAIN_RIPPLE_VAULT_PROFILE: '/x' }, () => bytes, now);
  assert.throws(withProfile(profile({ id: '6NJPF28Y92.com.belltech.brainripple' })), /is for 6NJPF28Y92\.com\.belltech\.brainripple, not for/);
});

test('a profile must be for the helper, the group, every Mac, and not be over', () => {
  assert.deepEqual(profileProblems(profile(), now), []);
  assert.deepEqual(profileProblems(profile({ group: helperAccessGroup }), now), []);
  assert.deepEqual(profileProblems(profile({ id: '6NJPF28Y92.*' }), now), ['is for 6NJPF28Y92.*, not for ' + helperId]);
  assert.deepEqual(profileProblems(profile({ group: 'ABCDE12345.*' }), now), ['does not allow ' + helperAccessGroup]);
  assert.deepEqual(profileProblems(profile({ everyMac: '<key>ProvisionedDevices</key><array/>' }), now), ['is not a Developer ID profile']);
  assert.deepEqual(profileProblems(profile({ expires: '2026-12-15T00:00:00Z' }), now), ['has expired or has no end date']);
  assert.deepEqual(profileProblems(profile({ expires: '' }), now), ['has expired or has no end date']);
  assert.deepEqual(profileProblems(Buffer.from('not a profile'), now), ['is not a provisioning profile']);
});

test('the entitlements file holds exactly what a Developer ID helper may carry', () => {
  assert.deepEqual(readDict(read('../src-tauri/vault-helper.entitlements')), allowedEntitlements(true));
  assert.deepEqual(allowedEntitlements(true)['keychain-access-groups'], [helperAccessGroup]);
  assert.deepEqual(allowedEntitlements(false), {});
});

test('one entitlement too many, one too few or another value is a problem', () => {
  const own = '<key>com.apple.application-identifier</key><string>6NJPF28Y92.' + helperId + '</string>'
    + '<key>com.apple.developer.team-identifier</key><string>6NJPF28Y92</string>';
  const group = (...names) => '<key>keychain-access-groups</key><array>' + names.map((name) => '<string>' + name + '</string>').join('') + '</array>';
  assert.deepEqual(entitlementProblems(plist(own + group(helperAccessGroup)), true), []);
  const second = '6NJPF28Y92.other';
  const two = [helperAccessGroup, second];
  const camera = '<key>com.apple.security.device.camera</key><true/>';
  assert.deepEqual(entitlementProblems(plist(own + group(helperAccessGroup) + camera), true), ['has com.apple.security.device.camera, which it may not have']);
  assert.deepEqual(entitlementProblems(plist(own + group(...two)), true),
    ['keychain-access-groups is ' + JSON.stringify(two)]);
  assert.deepEqual(entitlementProblems(plist(own), true), ['has no keychain-access-groups']);
  // Unsigned: none at all. codesign prints nothing then.
  assert.deepEqual(entitlementProblems('', false), []);
  assert.deepEqual(entitlementProblems(plist(group(helperAccessGroup)), false), ['has keychain-access-groups, which it may not have']);
  // Something this cannot read is not "nothing there".
  assert.deepEqual(entitlementProblems(plist('<key>a</key><dict><key>b</key><true/></dict>'), false), ['its entitlements cannot be read']);
  assert.deepEqual(entitlementProblems('garbage', false), ['its entitlements cannot be read']);
});
