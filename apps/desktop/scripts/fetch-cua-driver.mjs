// put the pinned cua-driver release (trycua/cua libs/cua-driver, MIT) where the internal build bundles
// it: src-tauri/resources/cua-driver/ (git-ignored), shipped as Contents/Resources/cua-driver.
// - The file is the release binary unchanged (Developer ID "Cua AI, Inc." YCK386LBJ7, hardened runtime): the app does
//   not re-sign Resources, so its SHA-256 stays the one pinned in apps/desktop/src-tauri/src/cua_host.rs (CUA_DRIVER_PINS;
//   the app starts cua-driver itself).
// - Checked twice: the archive against its pinned SHA-256, then the binary against the Bridge's pin. Any mismatch
//   stops the build. A new version means a new pin in both places (and a review).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const release = {
  tag: 'cua-driver-rs-v0.73.1',
  asset: 'cua-driver-rs-0.73.1-darwin-arm64.tar.gz',
  folder: 'cua-driver-rs-0.73.1-darwin-arm64',
  /** The archive, as in the release's SHA256SUMS. */
  archiveSha256: '6db2841131e8d922dab3b0d8060c3473f3a91021d95949c92867a27675065253',
  /** The universal (arm64 + x86_64) `cua-driver` inside; the same value as CUA_DRIVER_PINS. */
  binarySha256: 'ac9a2dbf156066231f611a7f5f994b2d3681e3fd9c5e8ef2dac3f57485356998',
  teamId: 'YCK386LBJ7',
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const out = fileURLToPath(new URL('../src-tauri/resources/cua-driver/', import.meta.url));

async function have(file, expected) {
  try {
    return sha256(await readFile(file)) === expected;
  } catch {
    return false;
  }
}

/** The app refuses any build it has no pin for; keep the two in step. */
async function checkPin() {
  const host = await readFile(fileURLToPath(new URL('../src-tauri/src/cua_host.rs', import.meta.url)), 'utf8');
  if (!host.includes(`"${release.binarySha256}"`)) {
    throw new Error('apps/desktop/src-tauri/src/cua_host.rs CUA_DRIVER_PINS does not pin ' + release.binarySha256);
  }
}

async function main() {
  await checkPin();
  const binary = join(out, 'cua-driver');
  if (await have(binary, release.binarySha256)) {
    console.log('cua-driver ' + release.tag + ' already in place');
    return;
  }
  const work = await mkdtemp(join(tmpdir(), 'cua-driver-'));
  try {
    const url = `https://github.com/trycua/cua/releases/download/${release.tag}/${release.asset}`;
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) throw new Error('download failed: ' + String(response.status));
    const archive = Buffer.from(await response.arrayBuffer());
    if (sha256(archive) !== release.archiveSha256) throw new Error('cua-driver archive SHA-256 does not match the pin');
    await writeFile(join(work, release.asset), archive);
    // Only the files we ship are extracted, by exact name.
    const members = ['cua-driver', 'LICENSE', 'THIRD_PARTY_NOTICES.md'].map((name) => release.folder + '/' + name);
    execFileSync('/usr/bin/tar', ['-xzf', join(work, release.asset), '-C', work, ...members], { stdio: 'inherit' });
    const extracted = join(work, release.folder);
    if (!(await have(join(extracted, 'cua-driver'), release.binarySha256))) throw new Error('cua-driver SHA-256 does not match the pin');
    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(extracted, 'cua-driver')], { stdio: 'inherit' });
      // codesign -dv writes to stderr.
      const info = spawnSync('/usr/bin/codesign', ['-dv', join(extracted, 'cua-driver')], { encoding: 'utf8' }).stderr;
      if (!info.includes('TeamIdentifier=' + release.teamId)) throw new Error('cua-driver is not signed by Cua AI, Inc. (' + release.teamId + ')');
    }
    await rm(out, { recursive: true, force: true });
    await mkdir(out, { recursive: true });
    await copyFile(join(extracted, 'cua-driver'), binary);
    await chmod(binary, 0o755);
    await copyFile(join(extracted, 'LICENSE'), join(out, 'LICENSE'));
    await copyFile(join(extracted, 'THIRD_PARTY_NOTICES.md'), join(out, 'THIRD_PARTY_NOTICES.md'));
    console.log('cua-driver ' + release.tag + ' → src-tauri/resources/cua-driver/');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
