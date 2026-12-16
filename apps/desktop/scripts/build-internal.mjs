import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openTempKeychain, removeBuildLeftovers } from './keychain.mjs';
import { needsApiKeyFile, signingPlan, withApiKeyFile, writeApiKey } from './signing.mjs';
import { verifyBundle } from './verify-bundle.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
const deliverSignals = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The programs buildInternal uses; the test (build-internal.test.mjs) passes fakes.
 * @typedef {{
 *   openTempKeychain: (env: NodeJS.ProcessEnv) => { path: string, close: () => void },
 *   writeApiKey: (p8: string) => { path: string, remove: () => void },
 *   run: (command: string, args: string[], options: object) => { status: number | null, stdout?: string, stderr?: string },
 *   verifyBundle: (app: string, options: { developerId: boolean }) => Promise<string[]>,
 *   exists: (path: string) => boolean,
 *   on: (signal: string, handler: () => void) => void,
 *   off: (signal: string, handler: () => void) => void,
 *   removeLeftovers: () => void,
 *   log: (line: string) => void,
 *   error: (line: string) => void,
 * }} Deps
 */
export const realDeps = {
  openTempKeychain,
  writeApiKey: (p8) => writeApiKey(p8),
  run: spawnSync,
  verifyBundle,
  exists: existsSync,
  on: (signal, handler) => process.on(signal, handler),
  off: (signal, handler) => process.off(signal, handler),
  removeLeftovers: removeBuildLeftovers,
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

export async function buildInternal(argv, env, deps = realDeps) {
  if (argv.some((arg) => arg === '--debug' || arg === '-d')) {
    deps.error('[build:internal] 只打包正式版（release build），不接受 --debug。');
    return 1;
  }
  const guarded = needsApiKeyFile(env) || signingPlan(env, () => false).sign;
  if (guarded) deps.removeLeftovers();
  /** @type {string | null} */
  let interrupted = null;
  const hold = (signal) => {
    interrupted ??= signal;
  };
  if (guarded) for (const signal of signals) deps.on(signal, hold);
  let plan;
  let status;
  try {
    const apiKey = needsApiKeyFile(env) ? deps.writeApiKey(env.APP_STORE_CONNECT_API_KEY_P8 ?? '') : null;
    try {
      plan = signingPlan(apiKey ? withApiKeyFile(env, apiKey.path) : env, (path) => path !== '' && (path === apiKey?.path || deps.exists(path)));
      for (const line of plan.lines) deps.log('[build:internal] ' + line);
      const args = ['tauri.config.mjs', 'build', '--config', 'src-tauri/tauri.internal.conf.json', '--bundles', 'app,dmg'];
      if (plan.config) args.push('--config', JSON.stringify(plan.config));
      const keychain = plan.sign ? deps.openTempKeychain(env) : null;
      try {
        const childEnv = keychain ? { ...plan.childEnv, BRAIN_RIPPLE_SIGN_KEYCHAIN: keychain.path } : plan.childEnv;
        status = deps.run(process.execPath, args, { cwd: root, env: childEnv, stdio: 'inherit' }).status;
      } finally {
        keychain?.close();
      }
    } finally {
      apiKey?.remove();
    }
  } finally {
    if (guarded) {
      await deliverSignals();
      for (const signal of signals) deps.off(signal, hold);
    }
  }
  if (interrupted) {
    deps.error('[build:internal] 建置被 ' + interrupted + ' 中斷：暫存鑰匙圈和金鑰檔已刪，沒有產出 App。');
    return status === 0 || status == null ? 1 : status;
  }
  if (status !== 0) return status ?? 1;

  const app = join(root, 'src-tauri/target/release/bundle/macos/Brain Ripple.app');
  const problems = await deps.verifyBundle(app, { developerId: plan.sign });
  if (plan.notarize) {
    for (const [name, command, commandArgs] of [
      ['stapler validate', '/usr/bin/xcrun', ['stapler', 'validate', app]],
      ['spctl -a -vv', '/usr/sbin/spctl', ['-a', '-vv', '-t', 'exec', app]],
    ]) {
      const check = deps.run(command, commandArgs, { encoding: 'utf8' });
      deps.log('[build:internal] ' + name + ': ' + ((check.stdout ?? '') + (check.stderr ?? '')).trim().split('\n').join(' | '));
      if (check.status !== 0) problems.push(name + ' failed');
    }
  }
  for (const problem of problems) deps.error('[build:internal] ' + problem);
  if (problems.length > 0) {
    deps.error('[build:internal] 這個 App 不能交給使用者：上面的檢查沒過。');
    return 1;
  }
  deps.log('[build:internal] 檢查通過：正式版、hardened runtime、沒有可注入的 entitlement、簽章完整。');
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await buildInternal(process.argv.slice(2), process.env);
}
