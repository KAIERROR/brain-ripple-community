import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const security = '/usr/bin/security';
/** Apple's Developer ID Certification Authority (G2) intermediate: public, pinned by SHA-256. */
export const intermediate = {
  path: join(dirname(fileURLToPath(import.meta.url)), '..', 'signing', 'DeveloperIDG2CA.cer'),
  sha256: 'f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a',
};

/** Parses `security list-keychains -d user` output into paths. */
export function parseKeychainList(output) {
  return output
    .split('\n')
    .map((line) => line.trim().replace(/^"|"$/g, ''))
    .filter((line) => line !== '');
}

/** The `security` commands that make the keychain and import the certificate, in order (exported for the test). */
export function keychainCommands(keychain, password, p12, p12Password, ca = intermediate.path) {
  return [
    ['create-keychain', '-p', password, keychain],
    ['set-keychain-settings', '-ut', '7200', keychain],
    ['unlock-keychain', '-p', password, keychain],
    ['import', p12, '-k', keychain, '-f', 'pkcs12', '-P', p12Password, '-T', '/usr/bin/codesign'],
    ['import', ca, '-k', keychain, '-t', 'cert'],
    ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, keychain],
  ];
}

/** Apple's intermediate is in the keychain already: a .p12 exported with its chain brings it along (a real one does). */
const alreadyThere = (args, ca, error) => args[0] === 'import' && args[1] === ca && error?.status === 1
  && String(error.stderr ?? '').includes('already exists in the keychain');

/** /var/… and /private/var/… are the same folder on macOS; the search list may show either. */
export const samePath = (a, b) => a.replace(/^\/private(?=\/(var|tmp)\/)/, '') === b.replace(/^\/private(?=\/(var|tmp)\/)/, '');

/** Whether process `pid` is running (EPERM: running, as another user). */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

const prefix = 'brain-ripple-sign-';
/** signing.mjs writeApiKey's folders (the App Store Connect private key, AuthKey.p8); same name as notaryPrefix there. */
const notaryPrefix = 'brain-ripple-notary-';
/** The file each kind of folder holds: a real file of this user, or none yet; anything else (a link) stays. */
const heldFile = { [prefix]: 'build.keychain-db', [notaryPrefix]: 'AuthKey.p8' };
/** No build runs this long: an older folder is a leftover whatever its pid says now. */
export const maxBuildAge = 24 * 3600_000;
/** This user's id (none on Windows, where nothing is signed). */
const ownUid = () => process.getuid?.() ?? -1;

export const removeBuildLeftovers = () =>
  removeLeftovers((args) => execFileSync(security, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));

export function removeLeftovers(
  run,
  { tmp = tmpdir(), alive = pidAlive, now = Date.now(), mtime = (path) => statSync(path).mtimeMs, uid = ownUid() } = {},
) {
  /** A real file or folder (not a link) of this user. */
  const mine = (path, folder) => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat !== undefined && (folder ? stat.isDirectory() : stat.isFile()) && stat.uid === uid;
  };
  let names;
  try {
    names = readdirSync(tmp).filter((name) => name.startsWith(prefix) || name.startsWith(notaryPrefix));
  } catch {
    return;
  }
  /** Whether the folder is a killed build's: too old, its pid gone, or no pid a minute after it was made. */
  const leftover = (folder) => {
    try {
      const age = now - mtime(folder);
      if (age > maxBuildAge) return true;
      let pid = Number.NaN;
      try {
        pid = Number(readFileSync(join(folder, 'pid'), { encoding: 'utf8', flag: 'r' }).trim());
      } catch {
        // Killed between making the folder and writing its pid, or still writing it.
      }
      return Number.isInteger(pid) && pid > 0 ? !alive(pid) : age >= 60_000;
    } catch {
      return false;
    }
  };
  for (const name of names) {
    const folder = join(tmp, name);
    const sign = name.startsWith(prefix);
    const held = join(folder, heldFile[sign ? prefix : notaryPrefix]);
    if (!mine(folder, true)) continue;
    if (lstatSync(held, { throwIfNoEntry: false }) !== undefined && !mine(held, false)) continue;
    if (!leftover(folder)) continue;
    // A notary folder only holds files; a keychain is also taken off the search list.
    if (sign && existsSync(held)) {
      try {
        run(['delete-keychain', held]);
      } catch {
        // Its file is removed with the folder; openTempKeychain drops a listed entry whose file is gone.
      }
    }
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Makes the temporary keychain from APPLE_CERTIFICATE and APPLE_CERTIFICATE_PASSWORD.
 * @param {Record<string, string | undefined>} env
 * @param {(args: string[]) => string | void} [run] runs one `security` command and returns its output (the test passes a fake)
 * @param {{ path: string, sha256: string }} [ca] the pinned intermediate (the test passes its own)
 * @param {(path: string) => boolean} [exists] whether a listed keychain file is still there (the test passes a fake)
 * @param {{ tmp?: string, alive?: (pid: number) => boolean, warn?: (line: string) => void }} [options] the test's own
 *   temporary folder and pid check
 * @returns {{ path: string, close: () => void }}
 */
export function openTempKeychain(
  env,
  run = (args) => execFileSync(security, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  ca = intermediate,
  exists = existsSync,
  { tmp = tmpdir(), alive = pidAlive, warn = (line) => console.error(line) } = {},
) {
  const certificate = (env.APPLE_CERTIFICATE ?? '').trim();
  const p12Password = env.APPLE_CERTIFICATE_PASSWORD ?? '';
  if (certificate === '') throw new Error('APPLE_CERTIFICATE is not set');
  if (createHash('sha256').update(readFileSync(ca.path)).digest('hex') !== ca.sha256) {
    throw new Error('Developer ID intermediate certificate does not match its SHA-256 pin');
  }
  removeLeftovers(run, { tmp, alive });
  const folder = mkdtempSync(join(tmp, prefix));
  writeFileSync(join(folder, 'pid'), String(process.pid), { mode: 0o600 });
  const path = join(folder, 'build.keychain-db');
  let created = false;
  let listed = false;
  // The security command that runs now, by its name only (create-keychain, import, …), for the error below.
  let step = '';
  const close = () => {
    if (listed) {
      listed = false;
      try {
        const now = parseKeychainList(String(run(['list-keychains', '-d', 'user']) ?? ''));
        const rest = now.filter((entry) => !samePath(entry, path));
        if (rest.length !== now.length) run(['list-keychains', '-d', 'user', '-s', ...rest]);
      } catch {
        // delete-keychain below takes it off the list too; a listed entry for a deleted file is ignored by macOS.
        warn('[keychain] could not take the temporary keychain off the search list (security list-keychains failed)');
      }
    }
    if (created) {
      try {
        run(['delete-keychain', path]);
      } catch {
        // Already gone.
      }
    }
    rmSync(folder, { recursive: true, force: true });
  };
  try {
    const p12 = join(folder, 'certificate.p12');
    writeFileSync(p12, Buffer.from(certificate, 'base64'), { mode: 0o600 });
    const password = randomBytes(24).toString('hex');
    for (const args of keychainCommands(path, password, p12, p12Password, ca.path)) {
      step = args[0];
      try {
        run(args);
      } catch (error) {
        if (!alreadyThere(args, ca.path, error)) throw error;
      }
      if (args[0] === 'create-keychain') created = true;
    }
    rmSync(p12, { force: true });
    step = 'list-keychains';
    // A temporary keychain of an earlier build whose file is gone may still be listed: it is left out.
    const before = parseKeychainList(String(run(['list-keychains', '-d', 'user']) ?? '')).filter(
      (entry) => !(entry.includes('/' + prefix) && !exists(entry)),
    );
    listed = true;
    run(['list-keychains', '-d', 'user', '-s', path, ...before.filter((entry) => !samePath(entry, path))]);
  } catch (error) {
    close();
    // Only which step failed: the caught error's message holds the command line, with passwords, so it is not kept.
    // eslint-disable-next-line preserve-caught-error
    throw new Error('temporary keychain: ' + (error instanceof Error && 'status' in error ? 'security ' + step + ' exited ' + String(error.status) : 'failed'));
  }
  return { path, close };
}
