import assert from 'node:assert/strict';
import { test } from 'vitest';

import { release } from './fetch-codex.mjs';

test('the bundled Codex is a pinned stable release signed by OpenAI', () => {
  assert.match(release.tag, /^rust-v\d+\.\d+\.\d+$/);
  assert.equal(release.tag, 'rust-v' + release.version);
  assert.equal(release.asset, release.member + '.tar.gz');
  for (const pin of [release.archiveSha256, release.binarySha256, release.licenseSha256, release.noticeSha256]) {
    assert.match(pin, /^[0-9a-f]{64}$/);
  }
  assert.equal(release.teamId, '2DC432GLL2');
});
