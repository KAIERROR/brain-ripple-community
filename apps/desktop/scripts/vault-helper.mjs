import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { signingIdentity, signingKeychain } from './fetch-node.mjs';

const team = '6NJPF28Y92';
export const helperId = 'com.belltech.brainripple.vault';
export const helperAccessGroup = team + '.com.belltech.brainripple.shared';
/** Relative to Contents/ of Brain Ripple.app. */
export const helperApp = 'Helpers/Brain Ripple Vault.app';
export const helperName = 'brain-ripple-vault';
export const helperBinary = helperApp + '/Contents/MacOS/' + helperName;

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const sources = path('../vault-helper/');
export const entitlements = path('../src-tauri/vault-helper.entitlements');
/** Who may start the helper: only our app, signed by our team. macOS itself refuses any other parent. */
export const parentConstraint = path('../src-tauri/vault-helper-parent.plist');
const out = path('../src-tauri/resources/vault-helper/');

/** The helper's Info.plist: no Dock icon. The vault window is its only window. */
export function infoPlist(version, minimumSystem) {
  const strings = {
    CFBundleDevelopmentRegion: 'en',
    CFBundleExecutable: helperName,
    CFBundleIdentifier: helperId,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: 'Brain Ripple Vault',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: minimumSystem,
  };
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    + '<plist version="1.0">\n<dict>\n'
    + Object.entries(strings).map(([key, value]) => '  <key>' + key + '</key>\n  <string>' + value + '</string>\n').join('')
    + '  <key>LSUIElement</key>\n  <true/>\n</dict>\n</plist>\n';
}

/**
 * A flat plist dictionary (strings, booleans, arrays of strings) as an object; null when anything else is in it, so
 * what this cannot read never passes as "nothing there".
 */
export function readDict(xml) {
  const body = /^\s*(?:<\?xml[^>]*\?>)?\s*(?:<!DOCTYPE[^>]*>)?\s*<plist[^>]*>\s*(?:<dict\/>|<dict>([\s\S]*)<\/dict>)\s*<\/plist>\s*$/.exec(xml);
  if (!body) return null;
  const found = {};
  const rest = (body[1] ?? '').replace(
    /<key>([^<]*)<\/key>\s*(?:<string>([^<]*)<\/string>|<(true|false)\/>|<array>((?:\s*<string>[^<]*<\/string>)*)\s*<\/array>)/g,
    (_, key, string, flag, array) => {
      found[key] = string ?? (flag === undefined ? [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((item) => item[1]) : flag === 'true');
      return '';
    },
  );
  return rest.trim() === '' ? found : null;
}

/** Exactly what the helper may carry: our group in a Developer ID build, nothing in an unsigned one. */
export const allowedEntitlements = (developerId) => (developerId
  ? {
      'com.apple.application-identifier': team + '.' + helperId,
      'com.apple.developer.team-identifier': team,
      'keychain-access-groups': [helperAccessGroup],
    }
  : {});

/** What is wrong with the helper's entitlements (the XML from codesign; empty when it has none). */
export function entitlementProblems(xml, developerId) {
  const found = xml.trim() === '' ? {} : readDict(xml);
  if (!found) return ['its entitlements cannot be read'];
  const allowed = allowedEntitlements(developerId);
  const problems = [];
  for (const key of new Set([...Object.keys(allowed), ...Object.keys(found)])) {
    if (!(key in found)) problems.push('has no ' + key);
    else if (!(key in allowed)) problems.push('has ' + key + ', which it may not have');
    else if (JSON.stringify(found[key]) !== JSON.stringify(allowed[key])) problems.push(key + ' is ' + JSON.stringify(found[key]));
  }
  return problems;
}

/**
 * What is wrong with a provisioning profile for the helper. Apple's signature around it is not checked here: macOS does
 * that when the helper starts (main() starts it once), and refuses it then.
 * @param {Buffer} bytes
 * @param {number} now
 */
export function profileProblems(bytes, now) {
  const text = bytes.toString('latin1');
  const plist = /<plist[\s\S]*?<\/plist>/.exec(text)?.[0] ?? '';
  const granted = /<key>Entitlements<\/key>\s*(<dict>[\s\S]*?<\/dict>)/.exec(plist)?.[1];
  const rights = granted ? readDict('<plist>' + granted + '</plist>') : null;
  if (!rights) return ['is not a provisioning profile'];
  const problems = [];
  const id = rights['com.apple.application-identifier'];
  if (id !== team + '.' + helperId) problems.push('is for ' + String(id) + ', not for ' + helperId);
  const groups = rights['keychain-access-groups'];
  if (!Array.isArray(groups) || !groups.some((group) => group === team + '.*' || group === helperAccessGroup)) {
    problems.push('does not allow ' + helperAccessGroup);
  }
  // A Developer ID profile is for every Mac; a development one names the Macs it runs on.
  if (!/<key>ProvisionsAllDevices<\/key>\s*<true\/>/.test(plist)) problems.push('is not a Developer ID profile');
  const expires = Date.parse(/<key>ExpirationDate<\/key>\s*<date>([^<]*)<\/date>/.exec(plist)?.[1] ?? '');
  if (!(expires > now)) problems.push('has expired or has no end date');
  return problems;
}

/** How this build signs the helper: the profile to put in, or null for an unsigned build. Throws when it cannot. */
export function helperSigning(env, read = readFileSync, now = Date.now()) {
  const identity = signingIdentity(env);
  const keychain = signingKeychain(env, identity);
  if (identity === '-') return { identity, keychain, profile: null };
  const file = (env.BRAIN_RIPPLE_VAULT_PROFILE ?? '').trim();
  if (file === '') throw new Error('簽章版要有 Agent 瀏覽器元件的描述檔：缺少 BRAIN_RIPPLE_VAULT_PROFILE（檔案路徑）。');
  const profile = read(file);
  const problems = profileProblems(profile, now);
  if (problems.length > 0) throw new Error('BRAIN_RIPPLE_VAULT_PROFILE 的描述檔不能用：' + problems.join('; '));
  return { identity, keychain, profile };
}

/**
 * codesign arguments (exported for the test). Only a Developer ID signature carries the keychain group. `parent`: with
 * the rule on who may start it, which every signature that is shipped carries.
 */
export function signArgs({ identity, keychain }, app, parent = true) {
  const args = ['--force', '--sign', identity, '--options', 'runtime'];
  if (identity !== '-') {
    args.push('--entitlements', entitlements, '--timestamp', '--keychain', keychain);
    if (parent) args.push('--launch-constraint-parent', parentConstraint);
  }
  return [...args, app];
}

/** What is wrong with how the signed helper started here, where its parent is not our app. */
export function startProblem({ signal, stdout }, constrained) {
  if (!constrained) return stdout === '{"error":"setup"}\n' ? null : 'does not start';
  return signal === 'SIGKILL' && stdout === '' ? null : 'starts for a program that is not our app';
}

/** The Swift files of the helper, without its tests. */
export const sourceFiles = (names) => [...names.filter((name) => name.endsWith('.swift') && !name.endsWith('Tests.swift')).sort(), 'helper/main.swift'];

function main() {
  if (process.platform !== 'darwin') throw new Error('the Agent browser helper is for macOS builds');
  const signing = helperSigning(process.env);
  const config = JSON.parse(readFileSync(path('../src-tauri/tauri.conf.json'), 'utf8'));
  const minimum = config.bundle.macOS.minimumSystemVersion;
  rmSync(out, { recursive: true, force: true });
  const app = join(out, 'Brain Ripple Vault.app');
  const contents = join(app, 'Contents');
  const binary = join(contents, 'MacOS', helperName);
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  // Relative names from the source folder: no path of the build machine ends up in the program.
  execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-O', '-target', 'arm64-apple-macos' + minimum,
    ...sourceFiles(readdirSync(sources)), '-o', binary], { cwd: sources, stdio: 'inherit' });
  writeFileSync(join(contents, 'Info.plist'), infoPlist(config.version, minimum));
  if (signing.profile) writeFileSync(join(contents, 'embedded.provisionprofile'), signing.profile);
  const sign = (parent) => {
    execFileSync('/usr/bin/codesign', signArgs(signing, app, parent), { stdio: ['ignore', 'ignore', 'inherit'] });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', app], { stdio: 'inherit' });
    const started = spawnSync(binary, [], { input: '', encoding: 'utf8', env: {}, timeout: 30_000 });
    const problem = startProblem(started, parent);
    if (problem) throw new Error('the signed helper ' + problem + ' (' + (started.signal ?? 'exit ' + started.status) + ')');
  };
  // Starts, and says no to an empty setup. No browser, no keychain: both come after a setup line. macOS kills a program
  // whose entitlements its profile does not cover, so this also proves the profile and the certificate fit.
  sign(false);
  // Then as it is shipped: this script is not our app, so macOS must refuse to start the same program now.
  if (signing.profile) sign(true);
  console.log('Agent browser helper (' + (signing.profile ? 'Developer ID, can fill' : 'ad-hoc, browses but cannot fill') + ') → src-tauri/resources/vault-helper/');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
