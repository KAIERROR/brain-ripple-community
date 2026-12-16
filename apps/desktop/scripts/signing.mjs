import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Developer ID signing: the .p12 (base64), its password, and the identity name. */
export const signingNames = ['APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD', 'APPLE_SIGNING_IDENTITY'];
/** Notarization with an App Store Connect API key (no Apple ID password). */
export const notarizeNames = ['APPLE_API_ISSUER', 'APPLE_API_KEY', 'APPLE_API_KEY_PATH'];
/** Apple ID notarization is not used (apple-signing-inputs.md): never passed on. */
const appleIdNames = ['APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID'];

export const vaultKeyNames = ['APP_STORE_CONNECT_API_KEY_P8', 'APP_STORE_CONNECT_KEY_ID', 'APP_STORE_CONNECT_ISSUER_ID'];
const isVaultName = (name) => name.startsWith('APP_STORE_CONNECT_');

const present = (env, name) => typeof env[name] === 'string' && env[name].trim() !== '';

/**
 * @param {Record<string, string | undefined>} env
 * @param {(path: string) => boolean} fileExists
 */
export function signingPlan(env, fileExists) {
  const missingSigning = signingNames.filter((name) => !present(env, name));
  const sign = missingSigning.length === 0;
  const missingNotarize = notarizeNames.filter((name) => !present(env, name));
  if (missingNotarize.length === 0 && !fileExists(env.APPLE_API_KEY_PATH ?? '')) missingNotarize.push('APPLE_API_KEY_PATH（檔案不存在）');
  const notarize = sign && missingNotarize.length === 0;

  const dropped = new Set([...appleIdNames, ...(sign ? [] : signingNames), ...(notarize ? [] : notarizeNames)]);
  const childEnv = { ...Object.fromEntries(Object.entries(env).filter(([name]) => !dropped.has(name) && !isVaultName(name))), CI: 'true' };

  const lines = [
    sign ? '簽章：使用 Developer ID 簽章。' : `簽章：跳過，改用臨時簽章（ad-hoc）。缺少：${missingSigning.join('、')}。`,
    notarize ? '公證：會送 Apple 公證。'
      : sign ? `公證：跳過。缺少：${missingNotarize.join('、')}。`
        : '公證：跳過（沒有簽章就不能公證）。',
  ];
  // Unsigned: an ad-hoc signature so the app still runs on Apple silicon.
  const config = sign ? null : { bundle: { macOS: { signingIdentity: '-' } } };
  return { sign, notarize, childEnv, lines, config };
}

/** True when build:internal should write the Vault's private key to a file (no key file was given). */
export const needsApiKeyFile = (env) => present(env, 'APP_STORE_CONNECT_API_KEY_P8') && !present(env, 'APPLE_API_KEY_PATH');

/**
 * The environment with the Vault's key file and names in Tauri's names (apple-signing-inputs.md).
 * @param {Record<string, string | undefined>} env
 * @param {string} keyPath the file writeApiKey wrote
 */
export function withApiKeyFile(env, keyPath) {
  return {
    ...env,
    APPLE_API_KEY_PATH: keyPath,
    APPLE_API_KEY: present(env, 'APP_STORE_CONNECT_KEY_ID') ? env.APP_STORE_CONNECT_KEY_ID : env.APPLE_API_KEY,
    APPLE_API_ISSUER: present(env, 'APP_STORE_CONNECT_ISSUER_ID') ? env.APP_STORE_CONNECT_ISSUER_ID : env.APPLE_API_ISSUER,
  };
}

export const notaryPrefix = 'brain-ripple-notary-';

/**
 * Writes the private key to a new 0700 folder as a 0600 file; remove() deletes the folder. The folder records this
 * process's pid first, so a build killed before remove() leaves a folder the next build's removeLeftovers deletes.
 * @param {string} p8
 * @param {string} [dir]
 */
export function writeApiKey(p8, dir = tmpdir()) {
  const folder = mkdtempSync(join(dir, notaryPrefix));
  const remove = () => rmSync(folder, { recursive: true, force: true });
  const path = join(folder, 'AuthKey.p8');
  try {
    writeFileSync(join(folder, 'pid'), String(process.pid), { mode: 0o600, flag: 'wx' });
    writeFileSync(path, p8, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    remove();
    throw error;
  }
  return { path, remove };
}
