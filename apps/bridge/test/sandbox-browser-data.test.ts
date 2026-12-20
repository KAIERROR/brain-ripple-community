import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isCredentialPath, sandboxSettings } from '../src/sandbox.ts';

let dir: string;
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'br-sandbox-browser-data-')));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('browser data in the command sandbox', () => {
  it('CuaDriver browser profiles are credential paths and denied by the sandbox', async () => {
    const home = join(dir, 'cua-home');
    const support = join(home, 'Library', 'Application Support');
    const cuaDriver = join(support, 'CuaDriver');
    const profile = join(cuaDriver, 'BrowserProfiles', 'test-profile');
    const loginData = join(profile, 'Default', 'Login Data');
    const devToolsPort = join(profile, 'DevToolsActivePort');
    const neighbour = join(support, 'CuaDriverNotes', 'example.txt');
    const [loginDenied, portDenied, neighbourDenied, settings] = await Promise.all([
      isCredentialPath(loginData, home),
      isCredentialPath(devToolsPort, home),
      isCredentialPath(neighbour, home),
      sandboxSettings({ writable: [join(dir, 'cua-work')], probe: { available: true, reason: '' }, home }),
    ]);

    expect(loginDenied, loginData).toBe(true);
    expect(portDenied, devToolsPort).toBe(true);
    expect(neighbourDenied, neighbour).toBe(false);
    expect(settings.filesystem?.denyRead).toContain(cuaDriver);
    expect(settings.filesystem?.denyWrite).toContain(cuaDriver);
  }, 30_000);
});
