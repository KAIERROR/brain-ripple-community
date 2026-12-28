// (security D-2, D-4): the Agent's own browser. A sandboxed command can neither read nor change its folder
// (cookies; the settings that keep passwords out of it), nor reach the socket the signed helper listens on.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { engineEnv } from '../src/engine.ts';
import { isCredentialPath, sandboxSettings } from '../src/sandbox.ts';

// As in apps/desktop/vault-helper/AgentLaunch.swift; AgentLaunchTests.swift checks it there.
const folder = 'Library/Application Support/Brain Ripple/AgentBrowser';
const cookie = 'canary-agent-cookie';
let dir = '';
let home = '';
let work = '';

beforeAll(async () => {
  // Not tmpdir(): a socket's path has at most 103 characters on macOS.
  dir = await mkdtemp('/tmp/br-ab-');
  home = join(dir, 'home');
  work = join(dir, 'work');
  await mkdir(work);
  await mkdir(join(home, folder, 'Default/Sessions'), { recursive: true });
  for (const file of ['Cookies', 'Login Data', 'Web Data', 'Preferences']) await writeFile(join(home, folder, 'Default', file), cookie);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const settings = () => sandboxSettings({ writable: [work], probe: { available: true, reason: '' }, home });

describe('the Agent browser’s folder and the command sandbox', () => {
  it('is closed to reading and writing as a whole, for commands and for file tools', async () => {
    const { filesystem } = await settings();
    for (const file of ['', 'Default/Cookies', 'Default/Login Data', 'Default/Web Data', 'Default/Preferences', 'Default/Sessions/Tabs_1', 'New Profile/x']) {
      const path = join(home, folder, file);
      for (const list of [filesystem?.denyRead ?? [], filesystem?.denyWrite ?? []]) {
        expect(list.some((root) => path === root || path.startsWith(root + sep)), file).toBe(true);
      }
      expect(await isCredentialPath(path, home), file).toBe(true);
    }
  });

  // The real sandbox (macOS only; no keychain, no window), as in secrets-files.test.ts.
  it.runIf(process.platform === 'darwin' && SandboxManager.isSupportedPlatform() && process.env['BR_SANDBOX_CANARY'] === '1')(
    'a sandboxed command cannot read it, change it, or connect to the helper', async () => {
      // The real path of the temporary folder. A path a command may not reach is tried by its real path and as written.
      const real = await realpath(dir);
      const both = (path: string) => [join(real, relative(dir, path)), path];
      const path = join(home, 'Library/Application Support/Brain Ripple/a.sock');
      const open = join(work, 'a.sock');
      let connections = 0;
      const servers = await Promise.all([path, open].map((at) => new Promise<Server>((resolve, reject) => {
        const server = createServer((socket) => { connections += 1; socket.end('canary-helper'); });
        server.once('error', reject).listen(at, () => { resolve(server); });
      })));
      const { filesystem } = await settings();
      const profile = join(home, folder, 'Default');
      const command = [...both(profile).flatMap((at) => [`cat '${at}/Cookies'`, `ls '${at}'`, `echo changed > '${at}/Preferences'`, `touch '${at}/Sessions/x'`]),
        ...both(join(home, folder)).map((at) => `mv '${at}' '${join(real, 'work', 'moved')}'`),
        ...[path, open].flatMap(both).map((at) => `/usr/bin/nc -U -w 2 '${at}' < /dev/null`), `echo written > '${join(real, 'work', 'plain.txt')}'`, 'echo done'].join('; ');
      // Outside the sandbox the same command reaches both sockets, so a silent failure of `nc` is not taken for a closed door.
      const free = await promisify(execFile)('/bin/bash', ['-c', `/usr/bin/nc -U -w 2 '${path}' < /dev/null`], { env: engineEnv() });
      expect([free.stdout, connections]).toEqual(['canary-helper', 1]);
      await SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
        filesystem: { denyRead: filesystem?.denyRead ?? [], allowRead: filesystem?.allowRead ?? [],
          allowWrite: filesystem?.allowWrite ?? [], denyWrite: filesystem?.denyWrite ?? [] },
      });
      try {
        const { stdout } = await promisify(execFile)('/bin/bash', ['-c', await SandboxManager.wrapWithSandbox(command)], { env: engineEnv() });
        expect(stdout).toBe('done\n');
        expect(connections).toBe(1);
        expect(await readFile(join(work, 'plain.txt'), 'utf8')).toBe('written\n');
        expect(await readFile(join(profile, 'Preferences'), 'utf8')).toBe(cookie);
        expect(await readdir(join(profile, 'Sessions'))).toEqual([]);
      } finally {
        await SandboxManager.reset();
        for (const server of servers) server.close();
      }
    }, 60_000);
});
