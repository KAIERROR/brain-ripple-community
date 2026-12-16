import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'src-tauri/target/tcc-self-test');
const name = 'Brain Ripple TCC Test';

export const config = {
  productName: name,
  identifier: 'com.belltech.brainripple.tcctest',
  build: {
    beforeBuildCommand:
      'pnpm --filter @brain-ripple/web build && pnpm --filter @brain-ripple/desktop fetch:cua-driver && pnpm --filter @brain-ripple/desktop fetch:node && pnpm --filter @brain-ripple/desktop fetch:codex',
  },
  bundle: {
    resources: {
      'resources/node/node': 'node/node',
      'resources/node/LICENSE': 'node-licenses/LICENSE',
      'resources/codex/codex': 'codex/codex',
      'resources/codex/LICENSE': 'codex-licenses/LICENSE',
      'resources/codex/NOTICE': 'codex-licenses/NOTICE',
      'resources/cua-driver/cua-driver': 'cua-driver',
      'resources/cua-driver/LICENSE': 'cua-driver-licenses/LICENSE',
      'resources/cua-driver/THIRD_PARTY_NOTICES.md': 'cua-driver-licenses/THIRD_PARTY_NOTICES.md',
    },
    // Ad-hoc signed as a whole, like an unsigned build:internal, so macOS sees the same kind of app.
    macOS: { signingIdentity: '-' },
  },
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: target,
    // build.rs needs a server address for a release build; the self-test never contacts it.
    BRAIN_RIPPLE_API: process.env.BRAIN_RIPPLE_API ?? 'http://localhost:4310',
    BRAIN_RIPPLE_WEB: process.env.BRAIN_RIPPLE_WEB ?? 'http://localhost:5173',
  };
  delete env.APPLE_SIGNING_IDENTITY;
  const args = ['tauri.config.mjs', 'build', '--features', 'tcc-self-test', '--bundles', 'app', '--config', JSON.stringify(config)];
  const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
  const app = join(target, 'release/bundle/macos', name + '.app');
  const out = process.argv[2];
  if (out) {
    rmSync(join(out, name + '.app'), { recursive: true, force: true });
    spawnSync('/usr/bin/ditto', [app, join(out, name + '.app')], { stdio: 'inherit' });
    console.log('[tcc-self-test] ' + join(out, name + '.app'));
  } else {
    console.log('[tcc-self-test] ' + app);
  }
}
