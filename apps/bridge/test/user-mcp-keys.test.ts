import type * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { mcpServerKey, mcpTargetNorm, mcpTools } from '@brain-ripple/contracts/mcp-identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { engineEnv } from '../src/engine.ts';
import type { LaunchGuard } from '../src/launch-guard.ts';
import { openUserMcps } from '../src/user-mcp-connect.ts';
import { userMcpEntries, userMcpKeyService, userMcpKeyStore, type UserMcpSetting } from '../src/user-mcp-keys.ts';
import { anyLaunch } from './start-checks.ts';

const keychain = vi.hoisted(() => ({
  items: new Map<string, string>(), argv: [] as string[][], lines: [] as string[], options: [] as object[],
  /** Set: every command ends with this code. */
  code: undefined as number | null | undefined,
  /** What `security default-keychain` prints. */
  defaultKeychain: '',
  /** What reaches the keychain in place of the password. */
  stores: (text: string) => text,
}));
vi.mock('node:child_process', async original => {
  const real = await original<typeof childProcess>();
  /** The commands the Bridge uses, with the real exit code for "no such item". */
  const security = (words: string[]): [number, string] => {
    const value = (name: string) => words[words.indexOf(name) + 1] ?? '';
    const name = value('-s') + '/' + value('-a');
    if (words[0] === 'default-keychain') return [0, keychain.defaultKeychain];
    if (words[0] === 'add-generic-password') { keychain.items.set(name, keychain.stores(value('-w'))); return [0, '']; }
    const found = keychain.items.get(name);
    if (found === undefined) return [44, ''];
    if (words[0] === 'delete-generic-password') { keychain.items.delete(name); return [0, '']; }
    return [0, words.includes('-w') ? found + '\n' : ''];
  };
  return {
    ...real,
    spawn: (file: string, args: string[], options: object) => {
      if (file !== '/usr/bin/security') return real.spawn(file, args, options);
      keychain.argv.push(args);
      keychain.options.push(options);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stdin: Object.assign(new EventEmitter(), {
        end: (line: string) => {
          if (line) keychain.lines.push(line);
          const [code, out] = keychain.code === undefined ? security(args[0] === '-i' ? line.trim().split(' ') : args) : [keychain.code, ''];
          queueMicrotask(() => { if (out) child.stdout.emit('data', Buffer.from(out)); child.emit('close', code); });
        },
      }) });
      return child;
    },
  };
});

const fake = fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url));
const tools = async () => (await mcpTools([{ name: 'look', description: 'looks', inputSchema: { type: 'object' } }])).tools;
const secret = 'T3stOnly "quoted" \\ 金鑰 $HOME';
const none = { env: {}, headers: {} };
const one = 'account-1';
const two = 'account-2';
const server = 'a'.repeat(32);

let dir = '';
/** A home folder of this test, with a file where macOS keeps the login keychain. */
const keychains = () => join(dir, 'home', 'Library', 'Keychains');
const printed = (path: string) => `    "${path}"\n`;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'user-mcp-keys-'));
  await mkdir(keychains(), { recursive: true });
  await writeFile(join(keychains(), 'login.keychain-db'), '');
  vi.stubEnv('HOME', join(dir, 'home'));
  keychain.defaultKeychain = printed(join(keychains(), 'login.keychain-db'));
});
afterEach(async () => {
  Object.assign(keychain, { code: undefined, stores: (text: string) => text });
  keychain.items.clear();
  for (const list of [keychain.argv, keychain.lines, keychain.options]) list.length = 0;
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

let ids = 0;
const setting = async (address: UserMcpSetting['address'], has_keys = true): Promise<UserMcpSetting> => {
  const target = await mcpTargetNorm(address.transport === 'http' ? address : { transport: 'stdio', argv: [...address.argv] });
  return { accepted: { server_key: await mcpServerKey(address.transport, target ?? ''), tools: await tools() }, address, has_keys, id: 'setting-' + String(ids += 1) };
};
const stdio = (name: string, has_keys = true) =>
  setting({ transport: 'stdio', argv: [process.execPath, fake, join(dir, name)], cwd: dir }, has_keys);
const web = (url: string, has_keys = true) => setting({ transport: 'http', url }, has_keys);
/** Everything an error could show in a log. */
const problem = async (work: Promise<unknown>) => {
  const error = await work.then(() => null, (thrown: unknown) => thrown);
  expect(error).not.toBeNull();
  return inspect(error, { depth: 9, showHidden: true }) + JSON.stringify(error);
};

describe('the keychain item of one server', () => {
  it('gives back what was saved, replaces it and removes it', async () => {
    const store = userMcpKeyStore();
    expect(await store.read(one, server)).toBeNull();
    await store.save(one, server, { env: { API: secret }, headers: { Authorization: 'Bearer ' + 'x'.repeat(40) } });
    await store.save(one, server, { env: { API: secret }, headers: {} });
    expect(await store.read(one, server)).toEqual({ env: { API: secret }, headers: {} });
    await store.remove(one);
    expect(await store.read(one, server)).toBeNull();
    await store.remove(one); // nothing there is also gone
  });

  it('puts the keys on no command line', async () => {
    const store = userMcpKeyStore();
    await store.save(one, server, { env: { API: secret }, headers: {} });
    await store.read(one, server);
    await store.remove(one);
    const encoded = [...keychain.lines.join('').matchAll(/-w (\S+)/g)].map(match => match[1] ?? '');
    expect(encoded).toHaveLength(1); // it did go in, over stdin
    for (const word of keychain.argv.flat()) for (const form of ['T3stOnly', ...encoded]) expect(word).not.toContain(form);
  });

  it('drops what security writes to stderr, and does not wait for it without end', async () => {
    await userMcpKeyStore().save(one, server, none);
    for (const options of keychain.options) expect(options).toMatchObject({ stdio: ['pipe', 'pipe', 'ignore'], timeout: 4000 });
  });

  it('refuses keys too long for one line, which security would run as a second command', async () => {
    const store = userMcpKeyStore();
    await store.save(one, server, { env: { API: 'x'.repeat(2700) }, headers: {} });
    expect(await problem(store.save(one, server, { env: { API: 'x'.repeat(3000) }, headers: {} }))).toContain('too_big');
    for (const line of keychain.lines) expect(Buffer.byteLength(line)).toBeLessThan(4096);
  });

  it('refuses names and values that cannot be a variable or a header', async () => {
    const store = userMcpKeyStore();
    for (const keys of [{ env: { 'A=B': 'x' }, headers: {} }, { env: { A: 'x\0y' }, headers: {} },
      { env: {}, headers: { 'X Key': 'x' } }, { env: {}, headers: { 'X-Key': 'T3stOnly\r\nHost: other' } }]) {
      const shown = await problem(store.save(one, server, keys));
      expect(shown).toContain('bad_keys');
      expect(shown).not.toContain('T3stOnly');
    }
    expect(keychain.argv).toEqual([]);
  });

  it('refuses a setting, server_key or profile that would add to the command', async () => {
    expect(() => userMcpKeyStore('a b')).toThrow('Invalid');
    for (const id of ['', 'x -w y', 'a.b', one + '\nhelp']) await expect(userMcpKeyStore().read(id, server)).rejects.toThrow('Invalid');
    for (const key of ['', 'x -w y', server + '\nhelp']) await expect(userMcpKeyStore().save(one, key, none)).rejects.toThrow('Invalid');
    expect(keychain.argv).toEqual([]);
  });

  it('no error repeats a key', async () => {
    const store = userMcpKeyStore();
    const keys = { env: { API: secret }, headers: {} };
    await store.save(one, server, keys);
    for (const code of [1, 36, 51, null]) {
      keychain.code = code;
      for (const work of [() => store.save(one, server, keys), () => store.read(one, server), () => store.remove(one)]) {
        const shown = await problem(work());
        expect(shown).toContain('keychain');
        expect(shown).not.toContain('T3stOnly');
      }
    }
    // An item that is damaged: the parser's own error would quote it.
    keychain.code = undefined;
    for (const text of ['T3stOnly', '{"env":"T3stOnly"}', JSON.stringify({ setting: one, server_key: server, env: { A: 'T3stOnly' } })]) {
      keychain.items.set(userMcpKeyService + '/default.' + one, Buffer.from(text).toString('base64'));
      expect(await problem(store.read(one, server))).not.toContain('T3stOnly');
    }
  });

  it('does not say it saved keys the keychain did not keep', async () => {
    keychain.stores = text => text.slice(0, 20);
    expect(await problem(userMcpKeyStore().save(one, server, { env: { API: secret }, headers: {} }))).toContain('keychain');
  });

  describe('is saved only in the folder that the sandbox keeps commands out of', () => {
    const saves = () => userMcpKeyStore().save(one, server, { env: { API: secret }, headers: {} });
    const refused = async () => {
      const shown = await problem(saves());
      expect(shown).toContain("reason: 'keychain'");
      expect(shown).not.toContain(dir);
      // Nothing was sent to the keychain: the question where it is was the only command.
      expect([keychain.argv, keychain.lines, keychain.items.size]).toEqual([[['default-keychain']], [], 0]);
    };

    it('a default keychain in ~/Library/Keychains gets it', async () => {
      await saves();
      expect(keychain.items.size).toBe(1);
    });

    it('a default keychain in another folder does not', async () => {
      const elsewhere = join(dir, 'home', 'Library', 'Keychains-old');
      await mkdir(elsewhere);
      await writeFile(join(elsewhere, 'login.keychain-db'), '');
      keychain.defaultKeychain = printed(join(elsewhere, 'login.keychain-db'));
      await refused();
    });

    it('nor does a link in ~/Library/Keychains to a file that is somewhere else', async () => {
      await writeFile(join(dir, 'work.keychain-db'), '');
      await symlink(join(dir, 'work.keychain-db'), join(keychains(), 'work.keychain-db'));
      keychain.defaultKeychain = printed(join(keychains(), 'work.keychain-db'));
      await refused();
    });

    it.each([
      ['nothing', () => ''],
      ['something else', () => 'security: no default keychain'],
      ['a file that is not there', () => printed(join(keychains(), 'gone.keychain-db'))],
      ['two files', () => printed(join(keychains(), 'login.keychain-db')) + printed(join(dir, 'other.keychain-db'))],
    ])('nor does it when macOS answers with %s', async (_name, answer) => {
      keychain.defaultKeychain = answer();
      await refused();
    });

    it('nor does it when macOS does not answer', async () => {
      for (const code of [1, null]) {
        keychain.argv.length = 0;
        keychain.code = code;
        await refused();
      }
    });
  });

  it('one setting cannot read the keys of another, nor one profile those of another', async () => {
    const store = userMcpKeyStore();
    await store.save(one, server, { env: { API: secret }, headers: {} });
    expect(await store.read(two, server)).toBeNull();
    expect(await userMcpKeyStore('second').read(one, server)).toBeNull();
    // Also when the item itself was copied under the name of the other setting.
    keychain.items.set(userMcpKeyService + '/default.' + two, keychain.items.get(userMcpKeyService + '/default.' + one) ?? '');
    await expect(store.read(two, server)).rejects.toThrow('鑰匙圈');
  });

  it('a setting that now names another server does not give it the old keys', async () => {
    const store = userMcpKeyStore();
    await store.save(one, server, { env: { API: secret }, headers: {} });
    expect(await store.read(one, 'b'.repeat(32))).toBeNull();
    await store.save(one, 'b'.repeat(32), none);
    expect(await store.read(one, server)).toBeNull(); // one item a setting: nothing is left of the old server
    expect(keychain.items.size).toBe(1);
  });
});

describe('starting the servers with their keys', () => {
  it('each server gets its own keys, and Claude Code gets none', async () => {
    const store = userMcpKeyStore();
    const [first, second] = [await stdio('first'), await stdio('second')];
    await store.save(first.id, first.accepted.server_key, { env: { FAKE_KEY: 'T3stOnly-first', LANG: 'T3stOnly-lang' }, headers: {} });
    await store.save(second.id, second.accepted.server_key, { env: { OTHER_KEY: 'T3stOnly-second' }, headers: {} });
    const { entries, failed } = await userMcpEntries([first, second], store, anyLaunch);
    expect(failed).toEqual([]);
    const run = await openUserMcps(entries, anyLaunch, new AbortController().signal, 60_000);
    try {
      expect(run.failed).toEqual([]);
      const given = async (name: string) => (JSON.parse(await readFile(join(dir, name), 'utf8')) as { env: Record<string, string> }).env;
      expect(await given('first')).toMatchObject({ FAKE_KEY: 'T3stOnly-first' });
      expect(await given('second')).toMatchObject({ OTHER_KEY: 'T3stOnly-second' });
      expect(JSON.stringify(await given('first'))).not.toContain('T3stOnly-second');
      expect(JSON.stringify(await given('second'))).not.toContain('T3stOnly-first');
    } finally {
      await run.close();
    }
    for (const env of [engineEnv(), process.env]) expect(JSON.stringify(env)).not.toContain('T3stOnly');
  });

  it('a server that must not start is out before its keys are read, and the check gets none of them', async () => {
    const store = userMcpKeyStore();
    const [changed, unknown, remote] = [await stdio('changed'), await stdio('unknown'), await web('https://mcp.example.test/mcp', false)];
    for (const { id, accepted } of [changed, unknown]) await store.save(id, accepted.server_key, { env: { FAKE_KEY: secret }, headers: {} });
    keychain.argv.length = 0;
    const guard = vi.fn<LaunchGuard>(launch => Promise.resolve(launch.argv.includes(join(dir, 'changed'))
      ? { ok: false, reason: 'writable', part: { kind: 'program', name: '' }, folder: { path: dir } } : { ok: false, reason: 'unreadable' }));
    const { entries, failed } = await userMcpEntries([changed, unknown, remote], store, guard);
    expect(failed).toEqual([{ server_key: changed.accepted.server_key, reason: 'agent_can_change' }, { server_key: unknown.accepted.server_key, reason: 'cannot_check' }]);
    expect(entries.map(({ launch }) => launch.transport)).toEqual(['http']);
    // The servers are looked at side by side: which one comes first is not fixed.
    expect(guard).toHaveBeenCalledTimes(2);
    for (const { address } of [changed, unknown]) expect(guard).toHaveBeenCalledWith({ ...address, env: {} });
    expect(keychain.argv).toEqual([]);
  });

  it('a header goes to the http server it was saved for', async () => {
    const store = userMcpKeyStore();
    const server = await web('https://mcp.example.test/mcp');
    await store.save(server.id, server.accepted.server_key, { env: {}, headers: { 'X-Key': secret } });
    expect((await userMcpEntries([server], store, anyLaunch)).entries)
      .toEqual([{ accepted: server.accepted, launch: { transport: 'http', url: 'https://mcp.example.test/mcp', headers: { 'X-Key': secret } } }]);
  });

  it('an address that is not the accepted one gets no keys', async () => {
    const store = userMcpKeyStore();
    const server = await web('https://mcp.example.test/mcp');
    await store.save(server.id, server.accepted.server_key, { env: {}, headers: { 'X-Key': secret } });
    for (const address of [{ transport: 'http' as const, url: 'https://other.example.test/mcp' }, { transport: 'http' as const, url: 'not a url' },
      { transport: 'stdio' as const, argv: ['/bin/other'], cwd: dir }]) {
      expect(await userMcpEntries([{ ...server, address }], store, anyLaunch))
        .toEqual({ entries: [], failed: [{ server_key: server.accepted.server_key, reason: 'changed' }] });
    }
  });

  it('a command with code in it is told apart from a changed one, and the keychain is not asked', async () => {
    const store = userMcpKeyStore();
    const server = await stdio('coded');
    await store.save(server.id, server.accepted.server_key, { env: { FAKE_KEY: secret }, headers: {} });
    keychain.argv.length = 0;
    for (const [argv, reason] of [[['python', '-c', 'mark_x7()'], 'code_in_command'], [['python', 'other.py'], 'changed']] as const) {
      expect(await userMcpEntries([{ ...server, address: { transport: 'stdio', argv, cwd: dir } }], store, anyLaunch))
        .toEqual({ entries: [], failed: [{ server_key: server.accepted.server_key, reason }] });
      expect(keychain.argv).toEqual([]);
    }
  });

  it('a keychain that cannot be read leaves that server out, with no other source', async () => {
    const store = userMcpKeyStore();
    const [locked, open] = [await stdio('locked'), await stdio('open', false)];
    await store.save(locked.id, locked.accepted.server_key, { env: { FAKE_KEY: secret }, headers: {} });
    // The settings file the server came from, with the same key in it.
    await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { locked: { command: 'x', env: { FAKE_KEY: secret } } } }));
    for (const code of [51, 1, null]) { // access refused, any other failure, ended by the time limit
      keychain.code = code;
      const { entries, failed } = await userMcpEntries([locked, open], store, anyLaunch);
      expect(failed).toEqual([{ server_key: locked.accepted.server_key, reason: 'keys_unreadable' }]);
      expect(entries).toEqual([{ accepted: open.accepted, launch: { ...open.address, env: {} } }]);
    }
  });

  it('a server whose keys were never saved is not started without them', async () => {
    const server = await stdio('missing');
    expect(await userMcpEntries([server], userMcpKeyStore(), anyLaunch))
      .toEqual({ entries: [], failed: [{ server_key: server.accepted.server_key, reason: 'keys_missing' }] });
  });

  describe.each([
    ['stdio', () => stdio('accounts'), () => stdio('accounts')],
    ['http, with addresses that differ in the query only', () => web('https://mcp.example.test/mcp?account=A'), () => web('https://mcp.example.test/mcp?account=B')],
  ])('two accounts of one server (%s)', (_name, makeA, makeB) => {
    const keysOf = (value: string) => ({ env: { FAKE_KEY: value }, headers: { 'X-Key': value } });
    const both = async () => {
      const store = userMcpKeyStore();
      const [a, b] = [await makeA(), await makeB()];
      expect(b.accepted.server_key).toBe(a.accepted.server_key);
      await store.save(a.id, a.accepted.server_key, keysOf('T3stOnly-A'));
      await store.save(b.id, b.accepted.server_key, keysOf('T3stOnly-B'));
      return { store, a, b };
    };

    it('each one alone is started with its own keys, also after the other was saved later', async () => {
      const { store, a, b } = await both();
      for (const [mine, value, others] of [[a, 'T3stOnly-A', 'T3stOnly-B'], [b, 'T3stOnly-B', 'T3stOnly-A']] as const) {
        const { entries, failed } = await userMcpEntries([mine], store, anyLaunch);
        expect(failed).toEqual([]);
        expect(JSON.stringify(entries)).toContain(value);
        expect(JSON.stringify(entries)).not.toContain(others);
      }
    });

    it('removing one leaves the keys of the other', async () => {
      const { store, a, b } = await both();
      await store.remove(b.id);
      expect(JSON.stringify((await userMcpEntries([a], store, anyLaunch)).entries)).toContain('T3stOnly-A');
      expect((await userMcpEntries([b], store, anyLaunch)).failed).toEqual([{ server_key: b.accepted.server_key, reason: 'keys_missing' }]);
    });

    it('both at once: neither is started, as a call could not be told from one for the other account', async () => {
      const { store, a, b } = await both();
      expect(await userMcpEntries([a, b], store, anyLaunch)).toEqual({ entries: [], failed: [
        { server_key: a.accepted.server_key, reason: 'same_server' }, { server_key: b.accepted.server_key, reason: 'same_server' }] });
    });
  });

  it('two accounts told apart only by the address, with no keys saved, are not started at once', async () => {
    const [a, b] = [await web('https://mcp.example.test/mcp?api_key=A', false), await web('https://mcp.example.test/mcp?api_key=B', false)];
    expect(a.accepted.server_key).toBe(b.accepted.server_key);
    expect((await userMcpEntries([a, b], userMcpKeyStore(), anyLaunch)).failed.map(({ reason }) => reason)).toEqual(['same_server', 'same_server']);
    expect((await userMcpEntries([a], userMcpKeyStore(), anyLaunch)).failed).toEqual([]);
  });

  it('a server without keys does not open the keychain', async () => {
    const server = await stdio('plain', false);
    expect((await userMcpEntries([server], userMcpKeyStore(), anyLaunch)).failed).toEqual([]);
    expect(keychain.argv).toEqual([]);
  });
});
