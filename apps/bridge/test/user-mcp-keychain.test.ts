import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { execPath as run } from '../src/exec.ts';
import { userMcpKeyStore } from '../src/user-mcp-keys.ts';

describe.runIf(process.env['BR_KEYCHAIN_TEST'] === '1' && process.platform === 'darwin')('the keychain on this Mac (only with BR_KEYCHAIN_TEST=1)', () => {
  it('saves, reads, replaces and removes the keys of one server', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'user-mcp-keychain-'));
    const keychain = join(dir, 'user-mcp-test.keychain-db');
    const [one, two, server] = ['account-1', 'account-2', 'a'.repeat(32)];
    await run('/usr/bin/security', ['create-keychain', '-p', 'user-mcp-test', keychain]);
    try {
      await run('/usr/bin/security', ['unlock-keychain', '-p', 'user-mcp-test', keychain]);
      const store = userMcpKeyStore('test', keychain);
      expect(await store.read(one, server)).toBeNull();
      for (const value of ['T3stOnly "quoted" \\ 金鑰 $HOME', 'x'.repeat(2700)]) {
        await store.save(one, server, { env: { API: value }, headers: {} });
        expect(await store.read(one, server)).toEqual({ env: { API: value }, headers: {} });
      }
      expect(await store.read(two, server)).toBeNull();
      await store.remove(one);
      expect(await store.read(one, server)).toBeNull();
    } finally {
      await run('/usr/bin/security', ['delete-keychain', keychain]).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
