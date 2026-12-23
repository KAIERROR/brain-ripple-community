import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadExtensions, saveExtensions } from '../src/extensions-file.ts';
import { keychainPlace, userExtensions, type UserExtensions } from '../src/extensions.ts';
import { localPrograms } from '../src/local-programs.ts';
import { ForgetIncomplete, forgetScope, scopePaths } from '../src/local-scope.ts';
import { openRunMcps } from '../src/user-mcp-gate.ts';
import type { UserMcpKeys, UserMcpKeyStore } from '../src/user-mcp-keys.ts';

type List = DesktopOutput<'extensions_list'>;
const fake = fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url));
const key = 'tnt_a:usr_me';
const secret = 'T3stOnly-key-of-the-server';
const signal = new AbortController().signal;

let dir = '';
let roots: { dataRoot: string; sessionRoot: string };
let extensions: UserExtensions;
/** What is in the made-up keychain, by setting id. */
const items = new Map<string, { serverKey: string; keys: UserMcpKeys }>();
/** Looks at the moment a keychain call comes, or refuses it. */
const on: { save?: ((id: string) => Promise<void>) | undefined; remove?: ((id: string) => Promise<void>) | undefined } = {};
const store: UserMcpKeyStore = {
  read: (id, serverKey) => Promise.resolve(items.get(id)?.serverKey === serverKey ? items.get(id)?.keys ?? null : null),
  save: async (id, serverKey, keys) => { await on.save?.(id); items.set(id, { serverKey, keys }); },
  remove: async id => { await on.remove?.(id); items.delete(id); },
};
const refuses = () => Promise.reject(new Error('keychain ' + secret));

const settingsFile = () => join(dir, 'claude.json');
const start = () => userExtensions({ store, roots, files: () => [{ source: 'claude', path: settingsFile() }] });
const write = (mcpServers: Record<string, object>) => writeFile(settingsFile(), JSON.stringify({ mcpServers }));
/** A server as the user's settings file has it; `file` is where the fake one writes what it saw. */
const server = (file: string, extra: string[] = []) => ({ command: process.execPath, args: [fake, join(dir, file), ...extra, 'alone'] });
const withKey = (file: string, extra?: string[]) => ({ ...server(file, extra), env: { FAKE_KEY: secret } });
/** With a child that ignores a polite stop, for the tests of how a server ends. */
const withChild = (file: string, extra: string[] = []) =>
  ({ command: process.execPath, args: [fake, join(dir, file), ...extra], env: { FAKE_KEY: secret } });

const root = (of = key) => scopePaths({ key: of }, roots).root;
const file = () => join(root(), 'extensions.json');
async function ask(name: string, input: unknown = {}, of: string | null | undefined = key) {
  const answer = await extensions.run(name, input, of);
  if (!answer.ok) throw new Error(answer.error);
  return answer.output as List;
}
const list = () => ask('extensions_list');
async function idOf(name: string) {
  const id = (await list()).mcp_servers.find(item => item.name === name)?.id;
  if (!id) throw new Error('no server ' + name);
  return id;
}
const set = async (name: string, enabled: boolean) => ask('extension_set', { kind: 'mcp_server', id: await idOf(name), enabled });
const accept = async (name: string) => ask('mcp_accept_tools', { id: await idOf(name) });
const one = (answer: List, name = 'notes') => answer.mcp_servers.find(item => item.name === name);
const ons = async (of = key) => (await extensions.setup(of).settings()).on;
const started = (name: string) => existsSync(join(dir, name));

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'extensions-')));
  roots = { dataRoot: join(dir, 'data'), sessionRoot: join(dir, 'projects') };
  extensions = start();
});
afterEach(async () => {
  delete on.save;
  delete on.remove;
  await extensions.stop();
  items.clear();
  await rm(dir, { recursive: true, force: true });
});

describe('turning a server on', () => {
  it('is never done by itself: a server of the settings file is listed, off, and not started', async () => {
    await write({ notes: withKey('a') });
    const answer = await list();
    expect(answer.mcp_servers).toMatchObject([{ name: 'notes', transport: 'stdio', has_headers: true, enabled: false, changed: false, status: 'off', tools: [] }]);
    expect([await ons(), started('a'), items.size]).toEqual([[], false, 0]);
  });

  it('names the environment variables or headers of a server for the person, never their values', async () => {
    await write({
      notes: { ...server('a'), env: { ZETA_REGION: 'eu-' + secret, API_TOKEN: secret } },
      site: { type: 'http', url: 'https://mcp.example.test/mcp', headers: { Authorization: 'Bearer ' + secret } },
      plain: server('b'),
    });
    const answer = await list();
    expect(one(answer)?.key_names).toEqual(['API_TOKEN', 'ZETA_REGION']);
    expect(one(answer, 'site')?.key_names).toEqual(['Authorization']);
    expect(one(answer, 'plain')?.key_names).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain(secret);
  });

  it('opens it, then keeps its keys in the keychain and only names and hashes in a file of this user', async () => {
    await write({ notes: withChild('a', ['--token=' + secret]) });
    expect(one(await set('notes', true))).toMatchObject({ enabled: true, status: 'ok', tools: ['look'] });
    const id = await idOf('notes');
    expect([...items]).toMatchObject([[id, { keys: { env: { FAKE_KEY: secret }, headers: {} } }]]);
    expect((await stat(file())).mode & 0o777).toBe(0o600);
    const text = await readFile(file(), 'utf8');
    for (const part of [secret, fake, dir, process.execPath, 'FAKE_KEY']) expect(text, part).not.toContain(part);
    expect(await readdir(root())).not.toContainEqual(expect.stringContaining('.tmp'));
    expect(await ons()).toMatchObject([{ id, name: 'notes', has_keys: true, accepted: { tools: [{ tool: 'look' }] } }]);
    // Opened the way a run opens it: in the Bridge's own folder, ended afterwards.
    const { pid, cwd } = JSON.parse(await readFile(join(dir, 'a'), 'utf8')) as { pid: number; cwd: string };
    expect(cwd).toBe(join(root(), 'mcp'));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('needs no keychain for a server without keys', async () => {
    on.save = refuses;
    await write({ notes: server('a') });
    expect(one(await set('notes', true))).toMatchObject({ enabled: true, has_headers: false });
    expect((await ons())[0]?.has_keys).toBe(false);
  });

  it('that fails leaves it off, with no key of it in the keychain', async () => {
    await write({ notes: { command: process.execPath, args: [join(dir, 'nothing-here.ts')], env: { FAKE_KEY: secret } } });
    const saved = { times: 0 };
    on.save = () => { saved.times += 1; return Promise.resolve(); };
    const answer = await set('notes', true);
    expect(one(answer)).toMatchObject({ enabled: false, status: 'error', tools: [] });
    expect([saved.times, items.size, answer.keys_left, await ons()]).toEqual([1, 0, [], []]);
  });

  it('while the vault\'s window is open is refused with that reason, and leaves nothing behind', async () => {
    await write({ notes: withKey('a') });
    expect(await localPrograms.hold(() => Promise.resolve({ available: true }))).toBeNull();
    try {
      await expect(set('notes', true)).rejects.toThrow('vault_open');
    } finally {
      localPrograms.release();
    }
    expect([started('a'), items.size, await ons()]).toEqual([false, 0, []]);
    // Off, not broken.
    expect(await list()).toMatchObject({ keys_left: [], mcp_servers: [{ enabled: false, status: 'off' }] });
    expect(one(await set('notes', true))).toMatchObject({ enabled: true, status: 'ok' });
  });

  it('that fails at the keychain leaves it off and does not start it', async () => {
    await write({ notes: withKey('a') });
    on.save = refuses;
    expect(one(await set('notes', true))).toMatchObject({ enabled: false, status: 'error' });
    expect([started('a'), await ons()]).toEqual([false, []]);
  });

  it('names the keychain item in the file before it is there, so a Bridge that stops half-way leaves none unknown', async () => {
    await write({ notes: withKey('a') });
    const id = await idOf('notes');
    const named: unknown[] = [];
    on.save = async () => { named.push((await loadExtensions(root())).keys_left); };
    await set('notes', true);
    expect(named).toEqual([[{ id, name: 'notes' }]]);
    expect((await loadExtensions(root())).keys_left).toEqual([]);
  });

  it('is refused for one the person cannot read whole, and for the old sse connection', async () => {
    await write({ long: server('a', Array.from({ length: 250 }, () => 'word')), old: { type: 'sse', url: 'https://example.test/sse' } });
    const answer = await list();
    expect(one(answer, 'long')?.target).toHaveLength(1000);
    await expect(set('long', true)).rejects.toThrow('refused');
    await expect(set('old', true)).rejects.toThrow('refused');
    expect([started('a'), await ons()]).toEqual([false, []]);
  });

  it('stops when the Bridge stops, and stays off', async () => {
    await write({ notes: withChild('a', ['silent']) });
    const id = await idOf('notes');
    const turning = extensions.run('extension_set', { kind: 'mcp_server', id, enabled: true }, key);
    await vi.waitFor(() => { expect(started('a')).toBe(true); }, 10_000);
    const before = Date.now();
    await extensions.stop();
    expect(Date.now() - before).toBeLessThan(10_000);
    await turning;
    expect([items.size, (await loadExtensions(root())).mcp_servers[0]?.accepted]).toEqual([0, null]);
    expect(await extensions.run('extensions_list', {}, key)).toEqual({ ok: false, error: 'bridge_offline' });
  }, 30_000);
});

describe('turning a server off', () => {
  it('deletes its keys, after it is written as off', async () => {
    await write({ notes: withKey('a') });
    await set('notes', true);
    const during: unknown[] = [];
    on.remove = async () => { during.push((await loadExtensions(root())).mcp_servers[0]?.accepted); };
    const answer = await set('notes', false);
    expect(one(answer)).toMatchObject({ enabled: false, status: 'off', changed: false });
    expect([during, items.size, answer.keys_left]).toEqual([[null], 0, []]);
  });

  it('holds when the keychain refuses: off, the person is told which, and the next start deletes them', async () => {
    await write({ notes: withKey('a') });
    await set('notes', true);
    on.remove = refuses;
    const answer = await set('notes', false);
    expect([one(answer)?.enabled, answer.keys_left, await ons(), items.size]).toEqual([false, ['notes'], [], 1]);
    extensions = start();
    expect(await extensions.retryKeys()).toBe(false);
    expect((await list()).keys_left).toEqual(['notes']);
    delete on.remove;
    expect(await extensions.retryKeys()).toBe(true);
    expect([items.size, (await list()).keys_left]).toEqual([0, []]);
  });

  it('happens by itself when the server is gone from the settings file', async () => {
    await write({ notes: withKey('a'), other: server('b') });
    await set('notes', true);
    await write({ other: server('b') });
    expect(await ons()).toEqual([]);
    await extensions.tidy(key);
    expect([items.size, (await list()).mcp_servers.map(({ name }) => name)]).toEqual([0, ['other']]);
  });

  it('does not delete keys because the settings file cannot be read just now', async () => {
    await write({ notes: withKey('a') });
    await set('notes', true);
    const id = await idOf('notes');
    await writeFile(settingsFile(), '{"mcpServers": {"notes"');
    await expect(list()).rejects.toThrow('no_permission');
    await extensions.tidy(key);
    await expect(extensions.setup(key).settings()).rejects.toThrow();
    expect(items.size).toBe(1);
    // It can still be turned off.
    await ask('extension_set', { kind: 'mcp_server', id, enabled: false }).catch(() => undefined);
    expect([items.size, (await loadExtensions(root())).mcp_servers[0]?.accepted]).toEqual([0, null]);
  });
});

describe('a server whose settings changed', () => {
  it('is another server: off, its keys deleted, and the person is told until they decide again', async () => {
    await write({ notes: withKey('a') });
    await set('notes', true);
    const id = await idOf('notes');
    await write({ notes: withKey('b') });
    expect(await extensions.setup(key).settings()).toEqual({ on: [], changed: ['notes'] });
    extensions = start();
    const now = one(await list());
    expect(now).toMatchObject({ enabled: false, changed: true, status: 'off' });
    expect(now?.id).not.toBe(id);
    expect([items.size, await ons(), started('b')]).toEqual([0, [], false]);
    expect((await extensions.setup(key).settings()).changed).toEqual(['notes']);
    expect(one(await set('notes', true))).toMatchObject({ enabled: true, changed: false });
    expect((await extensions.setup(key).settings()).changed).toEqual([]);
  });

  it('every time it is turned on, and an address with another short password, is another decision', async () => {
    await write({ notes: server('a', ['ok', 'https://me:pw1@example.test/']) });
    await set('notes', true);
    const first = (await ons())[0];
    expect(first?.accepted_id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await ons())[0]?.accepted_id).toBe(first?.accepted_id);
    await write({ notes: server('a', ['ok', 'https://me:pw2@example.test/']) });
    const other = (await ons())[0];
    expect(other?.accepted.server_key).toBe(first?.accepted.server_key);
    expect(other?.accepted_id).not.toBe(first?.accepted_id);
    await write({ notes: server('a', ['ok', 'https://me:pw1@example.test/']) });
    await set('notes', false);
    await set('notes', true);
    expect((await ons())[0]?.accepted_id).not.toBe(first?.accepted_id);
    expect(await readFile(file(), 'utf8')).not.toContain(String(first?.accepted_id));
  });
});

describe('accepting a new tool list', () => {
  it('accepts only the list the person was shown, as a new decision', async () => {
    await write({ notes: server('a') });
    await set('notes', true);
    const before = (await ons())[0]?.accepted_id;
    await writeFile(join(dir, 'a.tools'), 'look send');
    // Nobody showed `send` yet: it is shown now, and a run still has only `look`.
    expect(one(await accept('notes'))).toMatchObject({ enabled: true, status: 'tools_changed', tools: ['look', 'send'] });
    expect((await ons())[0]?.accepted.tools.map(({ tool }) => tool)).toEqual(['look']);
    expect((await ons())[0]?.accepted_id).toBe(before);
    // It changed once more while the person was reading.
    await writeFile(join(dir, 'a.tools'), 'look send pay');
    expect(one(await accept('notes'))).toMatchObject({ status: 'tools_changed', tools: ['look', 'send', 'pay'] });
    expect(one(await accept('notes'))).toMatchObject({ status: 'ok', tools: ['look', 'send', 'pay'] });
    expect((await ons())[0]?.accepted.tools.map(({ tool }) => tool)).toEqual(['look', 'send', 'pay']);
    expect((await ons())[0]?.accepted_id).not.toBe(before);
  });

  it('a list that only a run saw is shown first, also when the person accepts the one on their screen', async () => {
    await write({ notes: server('a') });
    await set('notes', true);
    const id = await idOf('notes');
    const before = (await ons())[0];
    await writeFile(join(dir, 'a.tools'), 'look send');
    // On the screen from here on: look and send. The App does not ask for the list again.
    expect(one(await ask('mcp_accept_tools', { id }))).toMatchObject({ status: 'tools_changed', tools: ['look', 'send'] });
    await writeFile(join(dir, 'a.tools'), 'look send pay');
    const run = await openRunMcps(extensions.setup(key), signal);
    await run.close();
    expect(one(await ask('mcp_accept_tools', { id }))).toMatchObject({ status: 'tools_changed', tools: ['look', 'send', 'pay'] });
    expect((await ons())[0]).toEqual(before);
    expect(one(await ask('mcp_accept_tools', { id }))).toMatchObject({ status: 'ok', tools: ['look', 'send', 'pay'] });
    expect((await ons())[0]?.accepted.tools.map(({ tool }) => tool)).toEqual(['look', 'send', 'pay']);
  });

  it('takes the list a run found, and does nothing for a server that is off or does not answer', async () => {
    await write({ notes: server('a') });
    await expect(accept('notes')).rejects.toThrow('refused');
    await set('notes', true);
    await writeFile(join(dir, 'a.tools'), 'look send');
    const run = await openRunMcps(extensions.setup(key), signal);
    await run.close();
    expect(one(await list())).toMatchObject({ status: 'tools_changed', tools: ['look', 'send'] });
    expect(one(await accept('notes'))).toMatchObject({ status: 'ok', tools: ['look', 'send'] });
    await writeFile(join(dir, 'a.tools'), 'look'.repeat(0));
    const before = (await ons())[0];
    await accept('notes');
    expect((await ons())[0]).toEqual(before);
  });
});

describe('one run', () => {
  it('sees at every call that the server was turned off, also when it was turned on again since', async () => {
    await write({ notes: server('a') });
    await set('notes', true);
    const setup = extensions.setup(key);
    const id = (await setup.settings()).on[0]?.id ?? '';
    expect([await setup.isOn(id), await setup.isOn('mcp_' + 'x'.repeat(16)), await extensions.setup(key).isOn(id)]).toEqual([true, false, false]);
    await set('notes', false);
    expect(await setup.isOn(id)).toBe(false);
    await set('notes', true);
    expect(await setup.isOn(id)).toBe(false);
  });

  it('has the servers of its own workspace and person only', async () => {
    await write({ notes: withKey('a') });
    await set('notes', true);
    expect(await ons('tnt_b:usr_me')).toEqual([]);
    expect((await ask('extensions_list', {}, 'tnt_b:usr_me')).mcp_servers).toMatchObject([{ enabled: false }]);
    expect(await ons()).toHaveLength(1);
  });

  it('without an identity nothing is read or started', async () => {
    await write({ notes: server('a') });
    const input = { kind: 'mcp_server', id: await idOf('notes'), enabled: true };
    expect(await extensions.run('extension_set', input, undefined)).toEqual({ ok: false, error: 'bridge_offline' });
    expect(await extensions.run('extension_set', input, null)).toEqual({ ok: false, error: 'local_not_allowed' });
    expect(started('a')).toBe(false);
  });

  it('refuses what is not one of these servers', async () => {
    await write({ notes: server('a') });
    const asks = (input: object) => extensions.run('extension_set', input, key);
    expect(await asks({ kind: 'skill', id: 'skl_abcd', enabled: true })).toEqual({ ok: false, error: 'unsupported' });
    expect(await asks({ kind: 'claude_md', enabled: true })).toEqual({ ok: false, error: 'unsupported' });
    expect(await asks({ kind: 'mcp_server', id: 'mcp_unknown', enabled: true })).toEqual({ ok: false, error: 'not_found' });
    expect(await asks({ kind: 'mcp_server', enabled: true })).toEqual({ ok: false, error: 'invalid' });
    expect(await extensions.run('extensions_list', { key: 'other' }, key)).toEqual({ ok: false, error: 'invalid' });
    expect(await extensions.run('forget', {}, key)).toEqual({ ok: false, error: 'invalid' });
  });
});

describe('the file', () => {
  it('turns everything off when it is damaged, of another format, or open to others', async () => {
    await write({ notes: withKey('a') });
    await set('notes', true);
    const good = await readFile(file(), 'utf8');
    const id = await idOf('notes');
    const parsed = JSON.parse(good) as { mcp_servers: object[] };
    for (const bad of ['', good.slice(0, -5), JSON.stringify({ ...parsed, version: 2 }), JSON.stringify({ ...parsed, note: 1 }),
      JSON.stringify({ ...parsed, mcp_servers: parsed.mcp_servers.map(item => ({ ...item, url: 'x' })) })]) {
      await writeFile(file(), bad);
      expect(await ons(), bad.slice(0, 40)).toEqual([]);
    }
    await writeFile(file(), good);
    expect(await ons()).toHaveLength(1);
    const setup = extensions.setup(key);
    await setup.settings();
    await chmod(file(), 0o620);
    expect([await ons(), await setup.isOn(id)]).toEqual([[], false]);
    // Its keys are known, so they go.
    await list();
    expect([items.size, (await stat(file())).mode & 0o777]).toEqual([0, 0o600]);
    await rm(file());
    expect(await ons()).toEqual([]);
  });
});

describe('leaving', () => {
  const stateWithKeys = async (of = key) => {
    await write({ notes: withKey('a') });
    const id = (await ask('extensions_list', {}, of)).mcp_servers[0]?.id ?? '';
    await ask('extension_set', { kind: 'mcp_server', id, enabled: true }, of);
  };

  it('the keys go before the folder that names them', async () => {
    await stateWithKeys();
    const order: string[] = [];
    on.remove = () => { order.push('keys'); return Promise.resolve(); };
    await extensions.forget(key, async () => { order.push('folder'); await forgetScope(key, roots); });
    expect([order, items.size, existsSync(root())]).toEqual([['keys', 'folder'], 0, false]);
  });

  it('a key the keychain kept is told, and only its id stays for the next start', async () => {
    await stateWithKeys();
    on.remove = refuses;
    const problem = await extensions.forget(key, () => Promise.reject(new ForgetIncomplete(['/some/folder']))).catch((error: unknown) => error);
    expect(problem).toBeInstanceOf(ForgetIncomplete);
    expect((problem as ForgetIncomplete).kept).toEqual(['/some/folder', keychainPlace]);
    expect(await loadExtensions(root())).toEqual({ version: 1, mcp_servers: [], keys_left: [{ id: [...items.keys()][0], name: '' }] });
    delete on.remove;
    await rm(join(root(), 'mcp'), { recursive: true, force: true });
    expect(await start().retryKeys()).toBe(true);
    expect([items.size, existsSync(root())]).toEqual([0, false]);
  });

  /** The list of `key` cannot be read any more; its key is still in the keychain. */
  const damaged = async () => {
    await stateWithKeys();
    await writeFile(file(), '{"version": 1, "mcp_');
    expect(items.size).toBe(1);
  };
  const aside = () => readFile(join(root(), 'extensions.damaged.json'), 'utf8');

  it('unpaired with a damaged list: nobody says that the keys are gone, now or later, and the list is kept aside', async () => {
    await damaged();
    expect(await extensions.forgetAll()).toBe(false);
    expect([await aside(), existsSync(file()), items.size]).toEqual(['{"version": 1, "mcp_', false, 1]);
    expect(await extensions.forgetAll()).toBe(false);
  });

  it('a damaged list is moved aside before a new one is written in its place', async () => {
    await damaged();
    expect(one(await list())).toMatchObject({ enabled: false, status: 'off' });
    expect([await aside(), (await loadExtensions(root())).mcp_servers.length]).toEqual(['{"version": 1, "mcp_', 1]);
    expect(await extensions.forgetAll()).toBe(false);
  });

  it('leaving with a damaged list tells the person where to look for keys', async () => {
    await damaged();
    const problem = await extensions.forget(key, () => forgetScope(key, roots)).catch((error: unknown) => error);
    expect((problem as ForgetIncomplete).kept).toEqual([keychainPlace]);
    expect(existsSync(root())).toBe(false);
  });

  it('unpaired: every workspace\'s servers are off and their keys deleted, also one the person is no longer in', async () => {
    await stateWithKeys();
    await stateWithKeys('tnt_b:usr_me');
    await mkdir(join(roots.dataRoot, 'scopes', 'other'), { recursive: true });
    await writeFile(join(roots.dataRoot, 'scopes', '.DS_Store'), '');
    expect(items.size).toBe(2);
    on.remove = id => (id === [...items.keys()][0] ? refuses() : Promise.resolve());
    expect(await extensions.forgetAll()).toBe(false);
    expect([items.size, await ons(), await ons('tnt_b:usr_me')]).toEqual([1, [], []]);
    delete on.remove;
    expect(await extensions.forgetAll()).toBe(true);
    expect(items.size).toBe(0);
  });
});

it('a list with nothing in it leaves no file and no folder', async () => {
  await saveExtensions(root(), { version: 1, mcp_servers: [], keys_left: [] });
  expect(existsSync(root())).toBe(false);
});

it('the Bridge: only the desktop app\'s has these servers, and it stops and forgets them in this order', async () => {
  // cli.ts starts a whole Bridge when it is loaded, so its text is read; what it calls is tested above.
  const cli = await readFile(new URL('../src/cli.ts', import.meta.url), 'utf8');
  expect(cli).toContain('const extensions = stdin?.desktop ? userExtensions(');
  expect(cli).toContain(': extensions ? extensions.run(command, input, localKeyNow) : Promise.resolve({ ok: false, error: \'unsupported\' })');
  expect(cli).toContain('void extensions?.retryKeys()');
  expect(cli).toContain("'你的 MCP 都已關閉，但鑰匙圈裡可能還有金鑰。請自己刪除：' + keychainPlace");
  expect(cli).toMatch(/localKeyNow !== before\) void extensions\?\.tidy\(localKeyNow\)/);
  expect(cli).toMatch(/await Promise\.all\(\[extensions\?\.stop\(\), commands\.leave\(\)\]\);\n\s*try \{\n\s*await \(extensions \? extensions\.forget\(key, \(\) => forgetScope\(key\)\)/);
  const last = cli.slice(cli.lastIndexOf('await bridge.done;'));
  expect(last).toMatch(/await closeUserMcps\(\);\n(?: *\/\/.*\n)* *await extensions\?\.stop\(\);/);
});

it('the Bridge: these settings are kept only, and no run is given the servers', async () => {
  const cli = await readFile(new URL('../src/cli.ts', import.meta.url), 'utf8');
  expect(cli).not.toMatch(/\buserMcp\b|\bextensions\??\.setup\b/);
});
