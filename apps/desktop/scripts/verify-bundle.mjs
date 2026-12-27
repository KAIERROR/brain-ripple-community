import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { entitlementProblems, helperApp, helperBinary, helperId, profileProblems, readDict } from './vault-helper.mjs';

export const forbiddenEntitlements = [
  'com.apple.security.cs.allow-dyld-environment-variables',
  'com.apple.security.cs.disable-library-validation',
  'com.apple.security.get-task-allow',
];

/** The executables inside Brain Ripple.app that must pass, relative to Contents/. */
export const executables = ['MacOS/brain-ripple-desktop', 'Resources/node/node', 'Resources/cua-driver', 'Resources/codex/codex', helperBinary];

export const ourTeam = '6NJPF28Y92';
export const foreignTeams = { 'Resources/codex/codex': '2DC432GLL2', 'Resources/cua-driver': 'YCK386LBJ7' };
export const teamFor = (relative) => foreignTeams[relative] ?? ourTeam;
export const developerIdRequirement = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
  + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "' + ourTeam + '"';

/**
 * Problems with one executable's `codesign -dvv` output in a Developer ID build: a Developer ID Application leaf
 * certificate, its Team ID and a secure timestamp.
 */
export function developerIdProblems(name, details, team) {
  const problems = [];
  // `-dvv` lists the chain leaf first: the first Authority= line is the signing certificate.
  const leaf = /^Authority=(.+)$/m.exec(details)?.[1]?.trim();
  if (!leaf?.startsWith('Developer ID Application: ')) {
    problems.push(name + ': signed by ' + (leaf ?? 'no certificate') + ', expected a Developer ID Application certificate');
  }
  const found = /^TeamIdentifier=(.+)$/m.exec(details)?.[1]?.trim();
  if (found !== team) problems.push(name + ': Team ID ' + (found ?? 'none') + ', expected ' + team);
  // A secure timestamp shows as `Timestamp=`; `Signed Time=` is only the signer's clock.
  if (!/^Timestamp=/m.test(details)) problems.push(name + ': no secure timestamp');
  return problems;
}

/** The SHA-256 pins in cua_host.rs CUA_DRIVER_PINS. */
export function cuaDriverPins(rustSource) {
  const block = /CUA_DRIVER_PINS[^=]*=([^;]*);/.exec(rustSource)?.[1] ?? '';
  return [...block.matchAll(/"([0-9a-f]{64})"/g)].map((match) => match[1]);
}

/** The cua-driver problem in a Developer ID build: its whole-file SHA-256 must be one of CUA_DRIVER_PINS. */
export function cuaDriverProblems(driverBytes, rustSource) {
  const driver = createHash('sha256').update(driverBytes).digest('hex');
  return cuaDriverPins(rustSource).includes(driver) ? [] : ['Resources/cua-driver: SHA-256 is not in CUA_DRIVER_PINS (re-signed?)'];
}

export function profileOf(bytes) {
  const text = Buffer.from(bytes).toString('latin1');
  const release = text.includes('brain-ripple-build-profile:release');
  const debug = text.includes('brain-ripple-build-profile:debug');
  if (release && !debug) return 'release';
  if (debug && !release) return 'debug';
  return 'unknown';
}

/**
 * Words only a debug build may hold: the way it keeps the pairing token in the login keychain when it has no signed
 * helper (src-tauri/src/keys.rs dev_store). A release build has no such code, so none of its words.
 */
export const debugOnlyWords = ['development build without a signed helper'];

/** The app binary's problems if it still holds code only a debug build may have. */
export function debugOnlyProblems(bytes) {
  const text = Buffer.from(bytes).toString('latin1');
  return debugOnlyWords.filter((words) => text.includes(words))
    .map((words) => 'the app binary has debug-only code ("' + words + '")');
}

/** Problems with one executable's `codesign -dv` output (stderr) and entitlements (XML). */
export function signatureProblems(name, details, entitlementsXml) {
  const problems = [];
  const flags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(details)?.[1] ?? '';
  if (!flags.split(',').includes('runtime')) problems.push(name + ': no hardened runtime');
  for (const key of forbiddenEntitlements) {
    if (entitlementsXml.includes('<key>' + key + '</key>')) problems.push(name + ': has ' + key);
  }
  return problems;
}

/**
 * problems with the Agent browser helper beyond those of every executable. The bundle id counts twice: macOS
 * and the deny lists read it from Info.plist, the keychain from the signature.
 * @param {{ details: string, entitlements: string, info: string, profile: Buffer | null }} helper
 * @param {{ developerId: boolean, now: number }} options
 */
export function helperProblems({ details, entitlements, info, profile }, { developerId, now }) {
  const problems = entitlementProblems(entitlements, developerId);
  const signedAs = /^Identifier=(.+)$/m.exec(details)?.[1]?.trim();
  if (signedAs !== helperId) problems.push('signed as ' + (signedAs ?? 'nothing') + ', expected ' + helperId);
  const named = readDict(info)?.CFBundleIdentifier;
  if (named !== helperId) problems.push('its Info.plist says ' + String(named) + ', expected ' + helperId);
  if (developerId) problems.push(...(profile ? profileProblems(profile, now).map((problem) => 'its provisioning profile ' + problem) : ['has no provisioning profile']));
  return problems.map((problem) => helperApp + ': ' + problem);
}

/**
 * The programs verifyBundle uses; the test passes fakes.
 * @typedef {{
 *   codesign: (args: string[]) => { status: number | null, stdout: string, stderr: string },
 *   read: (path: string) => Promise<Buffer>,
 *   cuaSource: () => Promise<string>,
 * }} Tools
 */
/** @type {Tools} */
export const realTools = {
  codesign: (args) => spawnSync('/usr/bin/codesign', args, { encoding: 'utf8' }),
  read: (path) => readFile(path),
  cuaSource: () => readFile(fileURLToPath(new URL('../src-tauri/src/cua_host.rs', import.meta.url)), 'utf8'),
};

/**
 * @param {string} app
 * @param {{ developerId?: boolean }} [options] developerId: a Developer ID build (scripts/signing.mjs plan.sign)
 * @param {Tools} [tools]
 */
export async function verifyBundle(app, { developerId = false } = {}, tools = realTools) {
  const problems = [];
  const binary = join(app, 'Contents/MacOS/brain-ripple-desktop');
  const program = await tools.read(binary);
  const profile = profileOf(program);
  if (profile !== 'release') problems.push('the app binary is not a release build (' + profile + ')');
  problems.push(...debugOnlyProblems(program));
  for (const relative of executables) {
    const file = join(app, 'Contents', relative);
    const details = tools.codesign(['-dvv', file]);
    if (details.status !== 0) {
      problems.push(relative + ': not signed or missing');
      continue;
    }
    const entitlements = tools.codesign(['-d', '--entitlements', '-', '--xml', file]).stdout;
    problems.push(...signatureProblems(relative, details.stderr, entitlements));
    if (developerId) problems.push(...developerIdProblems(relative, details.stderr, teamFor(relative)));
    if (relative === helperBinary) {
      const inside = (name) => tools.read(join(app, 'Contents', helperApp, 'Contents', name)).catch(() => null);
      const info = (await inside('Info.plist'))?.toString('utf8') ?? '';
      problems.push(...helperProblems({ details: details.stderr, entitlements, info, profile: await inside('embedded.provisionprofile') }, { developerId, now: Date.now() }));
    }
  }
  if (developerId) {
    problems.push(...cuaDriverProblems(await tools.read(join(app, 'Contents/Resources/cua-driver')), await tools.cuaSource()));
  }
  if (tools.codesign(['--verify', '--deep', '--strict', app]).status !== 0) {
    problems.push('codesign --verify --deep --strict failed for the app');
  }
  if (developerId && tools.codesign(['--verify', '--strict', '-R', '=' + developerIdRequirement, app]).status !== 0) {
    problems.push('codesign --verify -R (Developer ID, team ' + ourTeam + ') failed for the app');
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = process.argv[2];
  if (!app) throw new Error('usage: verify-bundle.mjs "<path>/Brain Ripple.app" [--developer-id]');
  const problems = await verifyBundle(app, { developerId: process.argv.includes('--developer-id') });
  for (const problem of problems) console.error('[verify-bundle] ' + problem);
  if (problems.length > 0) process.exit(1);
  console.log('[verify-bundle] release build without debug-only code; hardened runtime and no injection entitlements on ' + executables.join(', ') + '; signature verifies');
}
