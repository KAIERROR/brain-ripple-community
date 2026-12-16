import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';

import { release } from './fetch-cua-driver.mjs';

test('the bundled cua-driver is pinned in the app, and only release files are fetched', async () => {
  const host = await readFile(new URL('../src-tauri/src/cua_host.rs', import.meta.url), 'utf8');
  assert.ok(host.includes(`"${release.binarySha256}"`));
  assert.match(release.archiveSha256, /^[0-9a-f]{64}$/);
  assert.match(release.tag, /^cua-driver-rs-v\d+\.\d+\.\d+$/); // a release, never a nightly
  assert.ok(release.asset.startsWith(release.folder));
});
