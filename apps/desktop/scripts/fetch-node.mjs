import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const release = {
  version: 'v22.23.5',
  asset: 'node-v22.23.5-darwin-arm64.tar.xz',
  folder: 'node-v22.23.5-darwin-arm64',
  /** The archive, as in https://nodejs.org/dist/v22.23.5/SHASUMS256.txt. */
  archiveSha256: 'd0c68c321161bb2c6483efea9a343010dea8e5e7f60d73c6a7eba140016d662f',
  /** bin/node inside, as the Node.js Foundation signed it (before our re-signing). */
  binarySha256: 'ff9365ccf73e95b7ac69867418124973addde63043650c0db96bd6a722c53cd8',
  teamId: 'HX7739G8FX',
};

/** What the re-signed node may do: V8's executable memory, nothing else (no get-task-allow, no foreign libraries). */
export const entitlements = fileURLToPath(new URL('../src-tauri/node.entitlements', import.meta.url));

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const out = fileURLToPath(new URL('../src-tauri/resources/node/', import.meta.url));
const stamp = join(out, '.upstream-sha256');

/** The identity to sign with: the Developer ID of a signed build, else ad-hoc. Never printed. */
export function signingIdentity(env) {
  const identity = (env.APPLE_SIGNING_IDENTITY ?? '').trim();
  return identity === '' ? '-' : identity;
}

export function signingKeychain(env, identity) {
  if (identity === '-') return undefined;
  const keychain = (env.BRAIN_RIPPLE_SIGN_KEYCHAIN ?? '').trim();
  if (!keychain.startsWith('/')) throw new Error('a Developer ID signature needs the temporary keychain from build:internal (BRAIN_RIPPLE_SIGN_KEYCHAIN)');
  return keychain;
}

/** codesign arguments for the re-signing (exported for the test). */
export function signArgs(identity, file, keychain) {
  const args = ['--force', '--sign', identity, '--options', 'runtime', '--entitlements', entitlements];
  if (identity !== '-') args.push('--timestamp', '--keychain', keychain ?? signingKeychain({}, identity));
  return [...args, file];
}

function teamOf(file) {
  // codesign -dv writes to stderr.
  const info = spawnSync('/usr/bin/codesign', ['-dv', file], { encoding: 'utf8' }).stderr;
  return /^TeamIdentifier=(.+)$/m.exec(info)?.[1];
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('the bundled Node is for macOS builds');
  const binary = join(out, 'node');
  const identity = signingIdentity(process.env);
  const keychain = signingKeychain(process.env, identity);
  try {
    // Already fetched from the pinned archive and re-signed the same way: keep it.
    const previous = (await readFile(stamp, 'utf8')).trim();
    if (previous === release.binarySha256 + ' ' + (identity === '-' ? 'adhoc' : 'identity')) {
      execFileSync('/usr/bin/codesign', ['--verify', '--strict', binary]);
      console.log('node ' + release.version + ' already in place');
      return;
    }
  } catch {
    // Not there, or not valid: fetch again.
  }
  const work = await mkdtemp(join(tmpdir(), 'brain-ripple-node-'));
  try {
    const url = `https://nodejs.org/dist/${release.version}/${release.asset}`;
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) throw new Error('download failed: ' + String(response.status));
    const archive = Buffer.from(await response.arrayBuffer());
    if (sha256(archive) !== release.archiveSha256) throw new Error('Node archive SHA-256 does not match the pin');
    await writeFile(join(work, release.asset), archive);
    // Only the files we ship, by exact name.
    const members = ['bin/node', 'LICENSE'].map((name) => release.folder + '/' + name);
    execFileSync('/usr/bin/tar', ['-xJf', join(work, release.asset), '-C', work, ...members], { stdio: 'inherit' });
    const extracted = join(work, release.folder);
    if (sha256(await readFile(join(extracted, 'bin/node'))) !== release.binarySha256) throw new Error('node SHA-256 does not match the pin');
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(extracted, 'bin/node')], { stdio: 'inherit' });
    if (teamOf(join(extracted, 'bin/node')) !== release.teamId) throw new Error('node is not signed by the Node.js Foundation (' + release.teamId + ')');

    await rm(out, { recursive: true, force: true });
    await mkdir(out, { recursive: true });
    await copyFile(join(extracted, 'bin/node'), binary);
    await chmod(binary, 0o755);
    execFileSync('/usr/bin/codesign', signArgs(identity, binary, keychain), { stdio: ['ignore', 'ignore', 'inherit'] });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', binary], { stdio: 'inherit' });
    const granted = execFileSync('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', binary], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (granted.includes('get-task-allow') || granted.includes('disable-library-validation')) throw new Error('re-signed node kept a debugging entitlement');
    const version = execFileSync(binary, ['--version'], { encoding: 'utf8', env: {} }).trim();
    if (version !== release.version) throw new Error('re-signed node does not run: ' + version);
    await copyFile(join(extracted, 'LICENSE'), join(out, 'LICENSE'));
    await writeFile(stamp, release.binarySha256 + ' ' + (identity === '-' ? 'adhoc' : 'identity') + '\n');
    console.log('node ' + release.version + ' (re-signed ' + (identity === '-' ? 'ad-hoc' : 'with the signing identity') + ') → src-tauri/resources/node/');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
