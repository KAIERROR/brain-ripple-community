// The internal build ships OpenAI's
// native Codex CLI (openai/codex, Apache-2.0) as Contents/Resources/codex/codex. The Bridge of a release build runs
// that file directly, never a `codex` from PATH (which is a JavaScript launcher run by `node`). Output:
// src-tauri/resources/codex/ (git-ignored).
// - Pinned: the release archive's SHA-256 (the release's own digest), the binary inside it, and OpenAI's Developer ID
//   (Team ID 2DC432GLL2). Any mismatch stops the build. LICENSE and NOTICE come from the same tag, also pinned.
// - Shipped unchanged, like cua-driver: OpenAI's signature already has the hardened runtime and only allow-jit and
//   allow-unsigned-executable-memory (no get-task-allow, no disable-library-validation, no DYLD variables), so there is
//   nothing to strip, and keeping it lets the Bridge check OpenAI's signature before every run.
// - Sign-in stays the person's own ChatGPT sign-in in ~/.codex; the app never reads or stores it.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const release = {
  tag: 'rust-v0.174.0',
  version: '0.174.0',
  asset: 'codex-aarch64-apple-darwin.tar.gz',
  member: 'codex-aarch64-apple-darwin',
  /** The archive, as the release lists it (sha256 digest). */
  archiveSha256: '129aec211a2fcaffc7292fca4b7d9a413daa87b1cb562b83b31ed3058bb222d0',
  /** The native `codex` inside, as OpenAI signed it; the Bridge does not run anything else. */
  binarySha256: '5a636cfee64f3f39399a37ba9808fdeb737c6d90c5534dfa90deab7b8b9126c7',
  teamId: '2DC432GLL2',
  /** LICENSE (Apache-2.0) and NOTICE at the same tag. */
  licenseSha256: 'd17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc',
  noticeSha256: '9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915',
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const out = fileURLToPath(new URL('../src-tauri/resources/codex/', import.meta.url));

async function have(file, expected) {
  try {
    return sha256(await readFile(file)) === expected;
  } catch {
    return false;
  }
}

async function download(url, expected, what) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(what + ' download failed: ' + String(response.status));
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== expected) throw new Error(what + ' SHA-256 does not match the pin');
  return bytes;
}

function teamOf(file) {
  const info = spawnSync('/usr/bin/codesign', ['-dv', file], { encoding: 'utf8' }).stderr;
  return /^TeamIdentifier=(.+)$/m.exec(info)?.[1];
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('the bundled Codex is for macOS builds');
  const binary = join(out, 'codex');
  if (await have(binary, release.binarySha256) && await have(join(out, 'LICENSE'), release.licenseSha256)
    && await have(join(out, 'NOTICE'), release.noticeSha256)) {
    console.log('codex ' + release.tag + ' already in place');
    return;
  }
  const work = await mkdtemp(join(tmpdir(), 'brain-ripple-codex-'));
  try {
    const base = 'https://github.com/openai/codex';
    const archive = await download(`${base}/releases/download/${release.tag}/${release.asset}`, release.archiveSha256, 'Codex archive');
    const license = await download(`https://raw.githubusercontent.com/openai/codex/${release.tag}/LICENSE`, release.licenseSha256, 'Codex LICENSE');
    const notice = await download(`https://raw.githubusercontent.com/openai/codex/${release.tag}/NOTICE`, release.noticeSha256, 'Codex NOTICE');
    await writeFile(join(work, release.asset), archive);
    execFileSync('/usr/bin/tar', ['-xzf', join(work, release.asset), '-C', work, release.member], { stdio: 'inherit' });
    const extracted = join(work, release.member);
    if (!(await have(extracted, release.binarySha256))) throw new Error('codex SHA-256 does not match the pin');
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', extracted], { stdio: 'inherit' });
    if (teamOf(extracted) !== release.teamId) throw new Error('codex is not signed by OpenAI (' + release.teamId + ')');
    await rm(out, { recursive: true, force: true });
    await mkdir(out, { recursive: true });
    await copyFile(extracted, binary);
    await chmod(binary, 0o755);
    await writeFile(join(out, 'LICENSE'), license);
    await writeFile(join(out, 'NOTICE'), notice);
    console.log('codex ' + release.tag + ' (unchanged, OpenAI ' + release.teamId + ') → src-tauri/resources/codex/');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
