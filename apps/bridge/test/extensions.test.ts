import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpCodeText, mcpPrepared, type DesktopOutput } from '@brain-ripple/contracts/desktop';
import { mcpChangeFingerprint, mcpServerKey } from '@brain-ripple/contracts/mcp-identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadExtensions, nothing, saveExtensions } from '../src/extensions-file.ts';
import { keychainPlace, userExtensions, type UserExtensions } from '../src/extensions.ts';
import { notesFolder } from '../src/folder-notes.ts';
import { pairingMark } from '../src/folders.ts';
import { ForgetIncomplete, forgetScope, projectFolderName, scopePaths } from '../src/local-scope.ts';
import { openRunMcps } from '../src/user-mcp-gate.ts';
import type { UserMcpKeys, UserMcpKeyStore } from '../src/user-mcp-keys.ts';
import { giveFolder, takeBack } from './start-checks.ts';

type List = DesktopOutput<'extensions_list'>;
const fake = fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url));
const key = 'tnt_a:usr_me';
const me = { tenant_id: 'tnt_a', user_id: 'usr_me' };
const secret = 'T3stOnly-key-of-the-server';
const signal = new AbortController().signal;
/** The marks of two pairings of this Mac: the same person and workspace, so the same folder. */
const first = pairingMark('fake_first_pairing_token_0123456789');
const second = pairingMark('fake_second_pairing_token_012345678');

let dir = '';
let roots: { dataRoot: string; workRoot: string; projectsRoot: string };
let extensions: UserExtensions;
/** What is in the made-up keychain, by setting id. */
const items = new Map<string, { serverKey: string; keys: UserMcpKeys }>();
/** Looks at the moment a keychain call comes, or refuses it. */
const on: Partial<Record<'read' | 'save' | 'remove', ((id: string) => Promise<void>) | undefined>> = {};
const store: UserMcpKeyStore = {
  read: async (id, serverKey) => { await on.read?.(id); return items.get(id)?.serverKey === serverKey ? items.get(id)?.keys ?? null : null; },
  save: async (id, serverKey, keys) => { await on.save?.(id); items.set(id, { serverKey, keys }); },
  remove: async id => { await on.remove?.(id); items.delete(id); },
};
const refuses = () => Promise.reject(new Error('keychain ' + secret));

const settingsFile = () => join(dir, 'claude.json');
const texts = () => ({ claude_md: join(dir, 'claude', 'CLAUDE.md'), skills: join(dir, 'claude', 'skills') });
const start = (person: typeof me | undefined = me, pairing: string | null = first) =>
  userExtensions({ store, pairing, person, roots, files: () => [{ source: 'claude', path: settingsFile() }], texts });
const write = (mcpServers: Record<string, object>) => writeFile(settingsFile(), JSON.stringify({ mcpServers }));
/** A server as the user's settings file has it; `file` is where the fake one writes what it saw. */
const server = (file: string, extra: string[] = []) => ({ command: process.execPath, args: [fake, join(dir, file), ...extra, 'alone'] });
const withKey = (file: string, extra?: string[]) => ({ ...server(file, extra), env: { FAKE_KEY: secret } });
/** With a child that ignores a polite stop, for the tests of how a server ends. */
const withChild = (file: string, extra: string[] = []) =>
  ({ command: process.execPath, args: [fake, join(dir, file), ...extra], env: { FAKE_KEY: secret } });

const root = (of = key) => scopePaths({ key: of }, roots).root;
const file = (of = key) => join(root(of), 'extensions.json');
const aside = () => readFile(join(root(), 'extensions.damaged.json'), 'utf8');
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
const turnOff = async (name: string) => ask('extension_set', { kind: 'mcp_server', id: await idOf(name), enabled: false });
/** What the App asks for when the person wants a server on, or its new list. It is what they read. */
async function prepare(id: string, of = key) {
  const answer = await extensions.run('mcp_prepare', { id }, of);
  if (!answer.ok) throw new Error(answer.error);
  return mcpPrepared.parse(answer.output);
}
/** The App after the server agreed to `change`. */
const agreed = async (id: string, change: Parameters<typeof mcpChangeFingerprint>[0], of = key) =>
  ask('mcp_accepted', { id, fingerprint: await mcpChangeFingerprint(change) }, of);
async function turnOn(name: string) {
  const id = await idOf(name);
  return agreed(id, await prepare(id));
}
async function fails(name: string) {
  await expect(turnOn(name)).rejects.toThrow('refused');
  return list();
}
/** The servers whose off the server has not heard of, as the App gets them. */
const offs = async () => (await list()).offs_waiting?.map(({ name }) => name);
const sent = async (name: string, server_key = '') => ask('mcp_off_sent', { server_key: server_key
  || (await loadExtensions(root(), first)).offs?.find(off => off.name === name)?.server_key });
/** Told at once, as the page does: what comes next is not about that. */
async function turnOffAndTell(name: string) {
  await turnOff(name);
  return sent(name);
}
const one = (answer: List, name = 'notes') => answer.mcp_servers.find(item => item.name === name);
const ons = async (of = key) => (await extensions.setup(of).settings()).on;
const started = (name: string) => existsSync(join(dir, name));
/** A server with a key that is on in the list of `of`. */
const stateWithKeys = async (of = key) => {
  await write({ notes: withKey('a') });
  const id = (await ask('extensions_list', {}, of)).mcp_servers[0]?.id ?? '';
  await agreed(id, await prepare(id, of), of);
};
/** What a list says when only the person's texts are on. */
const onlyTexts = { claude_md: 'b'.repeat(64), skills: [{ folder: 'weekly', name: '週報', hash: 'c'.repeat(64) }] };

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'extensions-')));
  // Not in `dir`: a run can write here, so no server may start from a folder that has this one in it.
  const workRoot = await realpath(await mkdtemp(join(tmpdir(), 'extensions-work-')));
  roots = { dataRoot: join(dir, 'data'), workRoot, projectsRoot: join(dir, 'projects') };
  extensions = start();
});
afterEach(async () => {
  delete on.read;
  delete on.save;
  delete on.remove;
  await extensions.stop();
  items.clear();
  await rm(roots.workRoot, { recursive: true, force: true });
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
    expect(one(await turnOn('notes'))).toMatchObject({ enabled: true, status: 'ok', tools: ['look'] });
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
    expect(one(await turnOn('notes'))).toMatchObject({ enabled: true, has_headers: false });
    expect((await ons())[0]?.has_keys).toBe(false);
  });

  it('that fails leaves it off, with no key of it in the keychain', async () => {
    await write({ notes: { command: process.execPath, args: [join(dir, 'nothing-here.ts')], env: { FAKE_KEY: secret } } });
    const saved = { times: 0 };
    on.save = () => { saved.times += 1; return Promise.resolve(); };
    const answer = await fails('notes');
    expect(one(answer)).toMatchObject({ enabled: false, status: 'error', tools: [] });
    expect([saved.times, items.size, answer.keys_left, await ons()]).toEqual([1, 0, [], []]);
  });

  it('that fails at the keychain leaves it off and does not start it', async () => {
    await write({ notes: withKey('a') });
    on.save = refuses;
    expect(one(await fails('notes'))).toMatchObject({ enabled: false, status: 'error' });
    expect([started('a'), await ons()]).toEqual([false, []]);
  });

  it('names the keychain item in the file before it is there, so a Bridge that stops half-way leaves none unknown', async () => {
    await write({ notes: withKey('a') });
    const id = await idOf('notes');
    const named: unknown[] = [];
    on.save = async () => { named.push((await loadExtensions(root(), first)).keys_left); };
    const change = await prepare(id);
    // Read, and not accepted yet: none is kept for it.
    expect([items.size, (await loadExtensions(root(), first)).keys_left]).toEqual([0, []]);
    await agreed(id, change);
    expect(named).toEqual([[{ id, name: 'notes' }], [{ id, name: 'notes' }]]);
    expect([items.size, (await loadExtensions(root(), first)).keys_left]).toEqual([1, []]);
  });

  it('is refused for one the person cannot read whole, and for the old sse connection', async () => {
    await write({ long: server('a', Array.from({ length: 250 }, () => 'word')), old: { type: 'sse', url: 'https://example.test/sse' } });
    const answer = await list();
    expect(one(answer, 'long')?.target).toHaveLength(1000);
    await expect(turnOn('long')).rejects.toThrow('refused');
    await expect(turnOn('old')).rejects.toThrow('refused');
    expect([started('a'), await ons()]).toEqual([false, []]);
  });

  it('stops when the Bridge stops, and stays off', async () => {
    await write({ notes: withChild('a', ['silent']) });
    const id = await idOf('notes');
    const turning = extensions.run('mcp_prepare', { id }, key);
    await vi.waitFor(() => { expect(started('a')).toBe(true); }, 10_000);
    const before = Date.now();
    await extensions.stop();
    expect(Date.now() - before).toBeLessThan(10_000);
    await turning;
    expect([items.size, (await loadExtensions(root(), first)).mcp_servers[0]?.accepted]).toEqual([0, null]);
    expect(await extensions.run('extensions_list', {}, key)).toEqual({ ok: false, error: 'bridge_offline' });
  }, 30_000);
});

describe('turning a server off', () => {
  it('deletes its keys, after it is written as off', async () => {
    await write({ notes: withKey('a') });
    await turnOn('notes');
    const during: unknown[] = [];
    on.remove = async () => { during.push((await loadExtensions(root(), first)).mcp_servers[0]?.accepted); };
    const answer = await turnOff('notes');
    expect(one(answer)).toMatchObject({ enabled: false, status: 'off', changed: false });
    expect([during, items.size, answer.keys_left]).toEqual([[null], 0, []]);
  });

  it('holds when the keychain refuses: off, the person is told which, and the next start deletes them', async () => {
    await write({ notes: withKey('a') });
    await turnOn('notes');
    on.remove = refuses;
    const answer = await turnOff('notes');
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
    await turnOn('notes');
    await write({ other: server('b') });
    expect(await ons()).toEqual([]);
    await extensions.tidy(key);
    expect([items.size, (await list()).mcp_servers.map(({ name }) => name)]).toEqual([0, ['other']]);
  });

  it('does not delete keys because the settings file cannot be read just now', async () => {
    await write({ notes: withKey('a') });
    await turnOn('notes');
    const id = await idOf('notes');
    await writeFile(settingsFile(), '{"mcpServers": {"notes"');
    await expect(list()).rejects.toThrow('no_permission');
    await extensions.tidy(key);
    await expect(extensions.setup(key).settings()).rejects.toThrow();
    expect(items.size).toBe(1);
    // It can still be turned off.
    await ask('extension_set', { kind: 'mcp_server', id, enabled: false }).catch(() => undefined);
    expect([items.size, (await loadExtensions(root(), first)).mcp_servers[0]?.accepted]).toEqual([0, null]);
  });
});

describe('a server whose settings changed', () => {
  it('is another server: off, its keys deleted, and the person is told until they decide again', async () => {
    await write({ notes: withKey('a') });
    await turnOn('notes');
    const id = await idOf('notes');
    await write({ notes: withKey('b') });
    expect(await extensions.setup(key).settings()).toEqual({ on: [], changed: ['notes'], reopen: [] });
    extensions = start();
    const now = one(await list());
    expect(now).toMatchObject({ enabled: false, changed: true, status: 'off' });
    expect(now?.id).not.toBe(id);
    expect([items.size, await ons(), started('b')]).toEqual([0, [], false]);
    expect((await extensions.setup(key).settings()).changed).toEqual(['notes']);
    expect(one(await turnOn('notes'))).toMatchObject({ enabled: true, changed: false });
    expect((await extensions.setup(key).settings()).changed).toEqual([]);
  });

  it('every time it is turned on, and an address with another short password, is another decision', async () => {
    await write({ notes: server('a', ['ok', 'https://me:pw1@example.test/']) });
    await turnOn('notes');
    const first = (await ons())[0];
    expect(first?.accepted_id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await ons())[0]?.accepted_id).toBe(first?.accepted_id);
    await write({ notes: server('a', ['ok', 'https://me:pw2@example.test/']) });
    const other = (await ons())[0];
    expect(other?.accepted.server_key).toBe(first?.accepted.server_key);
    expect(other?.accepted_id).not.toBe(first?.accepted_id);
    await write({ notes: server('a', ['ok', 'https://me:pw1@example.test/']) });
    await turnOffAndTell('notes');
    await turnOn('notes');
    expect((await ons())[0]?.accepted_id).not.toBe(first?.accepted_id);
    expect(await readFile(file(), 'utf8')).not.toContain(String(first?.accepted_id));
  });
});

describe('a server that an earlier build turned on', () => {
  /** The file as that build wrote it: nothing says that the person read the tools in the App. */
  async function fromBefore(build: object = { version: 1 }) {
    const { mcp_servers, ...others } = await loadExtensions(root(), first);
    const before = mcp_servers.map(({ accepted, ...entry }) => {
      if (!accepted) return { ...entry, accepted };
      const { confirmed, ...rest } = accepted;
      expect(confirmed).toBe(true);
      return { ...entry, accepted: rest };
    });
    await writeFile(file(), JSON.stringify({ ...build, ...others, mcp_servers: before }), { mode: 0o600 });
    await rm(join(dir, 'a'));
    extensions = start();
  }
  const why = 'MCP 「notes」這次沒有用到：App 更新了，要你看過它的工具再打開一次';

  const openedAgain = async (made: typeof server) => {
    await write({ notes: made('a') });
    await turnOn('notes');
    const id = await idOf('notes');
    await fromBefore();
    // A run that comes before anything else has read the file.
    const run = await openRunMcps(extensions.setup(key), signal);
    await run.close();
    expect(started('a')).toBe(false);
    expect([run.servers, run.notices]).toEqual([[], [why]]);
    const answer = await list();
    expect(one(answer)).toMatchObject({ id, enabled: false, status: 'off', changed: false, reopen: true, tools: [] });
    expect([items.size, answer.keys_left, answer.offs_waiting]).toEqual([0, [], []]);
    // Written back, so the reason is still there after a start, also when the person looks at the tools and says no.
    expect(JSON.parse(await readFile(file(), 'utf8'))).toMatchObject({ mcp_servers: [{ accepted: null, reopen: true }], keys_left: [] });
    extensions = start();
    const change = await prepare(id);
    expect(one(await list())).toMatchObject({ enabled: false, reopen: true });
    // Both windows, and the server agreed.
    const opened = one(await agreed(id, change));
    expect(opened).toMatchObject({ enabled: true, status: 'ok', changed: false });
    expect(opened).not.toHaveProperty('reopen');
    extensions = start();
    expect(await extensions.setup(key).settings()).toMatchObject({ on: [{ id }], changed: [], reopen: [] });
  };
  it('with keys is not started, and has to be opened again', () => openedAgain(withKey));
  it('without keys is not started, and has to be opened again', () => openedAgain(server));

  it('is told so, not that its settings changed, also when they did since', async () => {
    await write({ notes: withKey('a') });
    await turnOn('notes');
    await fromBefore();
    await write({ notes: withKey('b') });
    expect(one(await list())).toMatchObject({ enabled: false, reopen: true });
    expect([items.size, await offs()]).toEqual([0, []]);
    expect(await extensions.setup(key).settings()).toEqual({ on: [], changed: [], reopen: ['notes'] });
  });

  it('is not started either when the list says this pairing', async () => {
    await write({ notes: server('a') });
    await turnOn('notes');
    await fromBefore({ version: 2, pairing: first });
    expect(await extensions.setup(key).settings()).toEqual({ on: [], changed: [], reopen: ['notes'] });
  });

  it('is off with the reason when the list has no mark, and the rest of the list stays as it was', async () => {
    await mkdir(join(dir, 'claude'));
    await writeFile(texts().claude_md, '回答用條列。');
    await write({ notes: withKey('a'), other: server('b') });
    await turnOn('notes');
    await turnOn('other');
    await turnOff('other');
    await ask('extension_set', { kind: 'claude_md', enabled: true, hash: (await list()).claude_md.hash });
    const { pairing, ...now } = JSON.parse(await readFile(file(), 'utf8')) as { pairing: string; offs: object[] };
    expect([pairing, now.offs.length, items.size]).toEqual([first, 1, 1]);
    await writeFile(file(), JSON.stringify({ ...now, version: 1 }));
    extensions = start();
    expect(await extensions.setup(key).settings()).toEqual({ on: [], changed: [], reopen: ['notes'] });
    expect((await extensions.texts(key)).text).toContain('回答用條列。');
    const answer = await list();
    expect(one(answer)).toMatchObject({ enabled: false, reopen: true });
    expect(one(answer, 'other')).not.toHaveProperty('reopen');
    // Its key is gone, and the server is told of nothing it was not going to be told of.
    expect([items.size, answer.claude_md.enabled, (await loadExtensions(root(), first)).offs]).toEqual([0, true, now.offs]);
    await turnOn('notes');
    extensions = start();
    expect(await extensions.setup(key).settings()).toMatchObject({ on: [{ name: 'notes' }], changed: [], reopen: [] });
    expect(JSON.parse(await readFile(file(), 'utf8'))).toMatchObject({ version: 2, pairing: first });
  });
});

/** The App was paired again and the list of the pairing before was not closed: it still says that things are on. */
describe('what was turned on under another pairing', () => {
  it('is not started and is off without a reason, and can be turned on again', async () => {
    await write({ notes: server('a') });
    await turnOn('notes');
    await rm(join(dir, 'a'));
    // With the pairing it was turned on under, it is started: only the mark makes the difference below.
    const before = await openRunMcps(start().setup(key), signal);
    await before.close();
    expect([started('a'), before.servers.length, before.notices]).toEqual([true, 1, []]);
    await rm(join(dir, 'a'));
    extensions = start(me, second);
    const run = await openRunMcps(extensions.setup(key), signal);
    await run.close();
    expect([started('a'), run.servers, run.notices]).toEqual([false, [], []]);
    const answer = await list();
    expect(one(answer)).toMatchObject({ enabled: false, status: 'off', changed: false });
    expect(one(answer)).not.toHaveProperty('reopen');
    // The server's list is for all of the person's Macs, so it is not told.
    expect(answer.offs_waiting).toEqual([]);
    await turnOn('notes');
    expect(await ons()).toMatchObject([{ name: 'notes' }]);
  });

  it('has its keys deleted at the start, in every workspace, and one that the keychain keeps at the next start', async () => {
    await stateWithKeys();
    await stateWithKeys('tnt_b:usr_me');
    const [kept = '', ...others] = items.keys();
    expect(others).toHaveLength(1);
    on.remove = id => (id === kept ? refuses() : Promise.resolve());
    expect(await start(me, second).retryKeys()).toBe(false);
    expect([...items.keys()]).toEqual([kept]);
    expect((await loadExtensions(root(), second)).keys_left).toEqual([{ id: kept, name: 'notes' }]);
    delete on.remove;
    expect(await start(me, second).retryKeys()).toBe(true);
    expect(items.size).toBe(0);
  });

  it('stays off after the first heartbeat, also without keys and when the pairing before comes back', async () => {
    await write({ notes: server('a') });
    await turnOn('notes');
    expect(await ons()).toHaveLength(1);
    await start(me, second).tidy(key);
    extensions = start();
    expect(await ons()).toEqual([]);
    expect(one(await list())).toMatchObject({ enabled: false });
  });

  it('stops counting while a run is going, when only the mark in the list becomes another one', async () => {
    await write({ notes: server('a') });
    await turnOn('notes');
    const setup = extensions.setup(key);
    const id = (await setup.settings()).on[0]?.id ?? '';
    expect(await setup.isOn(id)).toBe(true);
    const text = await readFile(file(), 'utf8');
    expect(text).toContain(first);
    await writeFile(file(), text.replace(first, second));
    expect(await setup.isOn(id)).toBe(false);
  });

  it('is closed when this Mac is unpaired, which knows no mark, and a list with only texts is deleted', async () => {
    const other = 'tnt_b:usr_me';
    await stateWithKeys();
    await saveExtensions(root(other), { ...nothing(), ...onlyTexts }, first);
    expect([existsSync(file()), existsSync(file(other)), items.size]).toEqual([true, true, 1]);
    expect(await start(me, null).forgetAll()).toBe(true);
    expect([existsSync(file(other)), items.size]).toEqual([false, 0]);
    expect((await loadExtensions(root(), null)).mcp_servers).toMatchObject([{ name: 'notes', accepted: null }]);
  });

  it('leaves no list when the person leaves the workspace, also when it has only texts and the folder stays', async () => {
    await saveExtensions(root(), { ...nothing(), ...onlyTexts }, first);
    expect(existsSync(file())).toBe(true);
    await expect(start(me, second).forget(key, () => Promise.reject(new ForgetIncomplete([root()])))).rejects.toBeInstanceOf(ForgetIncomplete);
    expect(existsSync(file())).toBe(false);
  });

  it('in a list that is damaged as well: it is kept aside, and nobody says that its keys are gone', async () => {
    await stateWithKeys();
    const good = JSON.parse(await readFile(file(), 'utf8')) as { mcp_servers: object[] };
    const bad = JSON.stringify({ ...good, pairing: second, mcp_servers: good.mcp_servers.map(entry => ({ ...entry, changed: undefined })) });
    await writeFile(file(), bad);
    expect(await extensions.forgetAll()).toBe(false);
    expect([await aside(), existsSync(file()), items.size]).toEqual([bad, false, 1]);
  });
});

it('a list of a later version, or whose mark is missing or is none, turns nothing on and is kept aside', async () => {
  await stateWithKeys();
  const good = JSON.parse(await readFile(file(), 'utf8')) as object;
  for (const change of [{ version: 3 }, { pairing: undefined }, { pairing: first.slice(1) }, { pairing: first.toUpperCase() }]) {
    const bad = JSON.stringify({ ...good, ...change });
    await writeFile(file(), bad);
    expect(await ons(), bad.slice(0, 40)).toEqual([]);
    expect(await extensions.forgetAll(), bad.slice(0, 40)).toBe(false);
    expect([await aside(), items.size]).toEqual([bad, 1]);
    await rm(join(root(), 'extensions.damaged.json'));
  }
});

describe('what the person reads is what is turned on', () => {
  it('the first reading turns nothing on; only what the server agreed to does, from that reading', async () => {
    await write({ ' 記事 "本"\\ ': withKey('a') });
    const id = await idOf(' 記事 "本"\\ ');
    const change = await prepare(id);
    expect(change).toMatchObject({ op: 'accept', server: { name: '記事 "本"\\', transport: 'stdio' }, tools: [{ tool: 'look' }] });
    expect((await loadExtensions(root(), first)).mcp_servers[0]?.server_key).toBe(await mcpServerKey('stdio', change.server.target));
    expect([await ons(), items.size]).toEqual([[], 0]);
    // The server has other tools by now, and its keys changed: neither was read, so neither is used, and it is not opened again.
    await writeFile(join(dir, 'a.tools'), 'look send');
    await write({ ' 記事 "本"\\ ': { ...server('a'), env: { FAKE_KEY: 'another one' } } });
    await rm(join(dir, 'a'));
    const answer = await agreed(id, change);
    expect(answer.mcp_servers).toMatchObject([{ enabled: true, status: 'ok', tools: ['look'] }]);
    expect([started('a'), items.get(id)?.keys.env, answer.offs_waiting]).toEqual([false, { FAKE_KEY: secret }, []]);
  });

  it('anything else the server says yes to stays off, and the server is told', async () => {
    await write({ notes: withKey('a') });
    const id = await idOf('notes');
    const change = await prepare(id);
    const other = { ...change, tools: [...change.tools, { tool: 'send', schema_hash: 'a'.repeat(64) }] };
    await expect(agreed(id, other)).rejects.toThrow('refused');
    expect([await ons(), items.size, await offs()]).toEqual([[], 0, ['notes']]);
    await sent('notes');
    // Nothing was read since: not even the right one.
    await expect(agreed(id, change)).rejects.toThrow('refused');
    await sent('notes');
    // The Bridge was started again in between.
    const again = await prepare(id);
    extensions = start();
    await expect(agreed(id, again)).rejects.toThrow('refused');
    expect([await ons(), await offs()]).toEqual([[], ['notes']]);
  });

  it('another server in the settings since then stays off, and the server is told about the one it agreed to', async () => {
    await write({ notes: server('a') });
    const id = await idOf('notes');
    const change = await prepare(id);
    const { server_key } = (await loadExtensions(root(), first)).mcp_servers[0] ?? {};
    await write({ notes: server('b') });
    await expect(agreed(id, change)).rejects.toThrow('refused');
    expect([await ons(), (await list()).offs_waiting?.map(off => off.server_key)]).toEqual([[], [server_key]]);
    // The same server by its key, at another address than the one that was opened.
    const at = (password: string) => ({ site: server('a', ['ok', `https://me:${password}@example.test/`]) });
    await write(at('pw1'));
    const site = await idOf('site');
    const read = await prepare(site);
    await write(at('pw2'));
    expect(await idOf('site')).toBe(site);
    await expect(agreed(site, read)).rejects.toThrow('refused');
    expect(await ons()).toEqual([]);
  });

  it('a keychain that refuses at the end leaves it off, and the server is told', async () => {
    await write({ notes: withKey('a') });
    const id = await idOf('notes');
    const change = await prepare(id);
    on.save = refuses;
    await expect(agreed(id, change)).rejects.toThrow('refused');
    expect(one(await list())).toMatchObject({ enabled: false, status: 'error' });
    expect([items.size, await ons(), await offs()]).toEqual([0, [], ['notes']]);
  });

  it('said twice, because the answer was lost, is one decision', async () => {
    await write({ notes: withKey('a') });
    const id = await idOf('notes');
    const change = await prepare(id);
    await agreed(id, change);
    const before = (await ons())[0];
    expect(one(await agreed(id, change))).toMatchObject({ enabled: true, status: 'ok' });
    extensions = start();
    expect(one(await agreed(id, change))).toMatchObject({ enabled: true, status: 'ok' });
    expect([(await ons())[0], await offs()]).toEqual([before, []]);
  });

  it('a server with more tools than the App can list is not turned on', async () => {
    await write({ notes: server('a') });
    const id = await idOf('notes');
    const names = (count: number) => writeFile(join(dir, 'a.tools'), Array.from({ length: count }, (_, at) => 'tool' + String(at)).join(' '));
    await names(201);
    await expect(prepare(id)).rejects.toThrow('too_many_tools');
    expect(one(await list())).toMatchObject({ enabled: false, status: 'off' });
    await names(200);
    expect((await prepare(id)).tools).toHaveLength(200);
  });
});

describe('a server that the agent could change', () => {
  /** A copy of the fake server in a folder that a person can give to the agent. */
  const inWork = async () => {
    await mkdir(join(dir, 'work'));
    await copyFile(fake, join(dir, 'work', 'server.ts'));
    await write({ notes: { command: process.execPath, args: [join(dir, 'work', 'server.ts'), join(dir, 'a'), 'alone'], env: { FAKE_KEY: secret } } });
  };
  const give = (company = key) => giveFolder(root(company), join(dir, 'work'), first);
  /** What the settings page is told: the first argument is the program file. */
  const why = { reason: 'agent_can_change', part: 'argument', name: '1', earlier: false };
  const whyLater = () => ({ reason: 'agent_could_change', part: 'argument', name: '1', folder: join(dir, 'work') });
  const back = (list: string) => takeBack(roots.dataRoot, { id: 'fld_given', path: join(dir, 'work') }, list);
  const saves = () => {
    const saved = { times: 0 };
    on.save = () => { saved.times += 1; return Promise.resolve(); };
    return saved;
  };

  it('is not opened and its keys do not go into the keychain, also after the folder is taken back', async () => {
    await inWork();
    const saved = saves();
    // Of another workspace: this Mac starts the servers of all of them as the same user.
    const given = await give('tnt_b:usr_me');
    expect(one(await fails('notes'))).toMatchObject({ enabled: false, status: 'error', tools: [], not_started: why });
    expect([saved.times, items.size, started('a'), await ons()]).toEqual([0, 0, false, []]);
    await back(given);
    expect(one(await list())).toMatchObject({ enabled: false, status: 'error', not_started: whyLater() });
    expect(one(await fails('notes'))).toMatchObject({ enabled: false, status: 'error', tools: [], not_started: whyLater() });
    expect([saved.times, items.size, started('a'), await ons()]).toEqual([0, 0, false, []]);
    // Installed again in another place, and with another name in the settings. Nothing that it uses is next to `work`.
    await mkdir(join(dir, 'new'));
    await write({ again: withKey('new/a') });
    expect(one(await turnOn('again'), 'again')).toMatchObject({ enabled: true, status: 'ok' });
  });

  it('stays off when the folder was given while the person was reading, and the server is told', async () => {
    await inWork();
    const id = await idOf('notes');
    const change = await prepare(id);
    const saved = saves();
    await give();
    await expect(agreed(id, change)).rejects.toThrow('refused');
    expect(one(await list())).toMatchObject({ enabled: false, status: 'error', not_started: why });
    expect([saved.times, items.size, await ons(), await offs()]).toEqual([0, 0, [], ['notes']]);
    // Off is what the person said last. It is not a server that they tried to turn on any more.
    expect(one(await turnOff('notes'))?.status).toBe('off');
  });

  it('that is on is left out of a run while the folder is given, and later too', async () => {
    await inWork();
    await turnOn('notes');
    await rm(join(dir, 'a'));
    const given = await give();
    const without = await openRunMcps(extensions.setup(key), signal);
    expect([without.servers, without.notices, started('a')])
      .toEqual([[], ['MCP「notes」這次沒有啟動：它用到 Agent 可以改的資料夾。到這台 Mac 的設定看原因。'], false]);
    await back(given);
    const later = await openRunMcps(extensions.setup(key), signal);
    expect([later.servers, later.notices, started('a')])
      .toEqual([[], ['MCP「notes」這次沒有啟動：和 Agent 以前可以改的東西有關。到這台 Mac 的設定看原因和處理方法。'], false]);
  });

  it('that is on says so in every list, also after the folder is taken back, and stays on', async () => {
    await inWork();
    await turnOn('notes');
    const given = await give();
    expect(one(await list())).toMatchObject({ enabled: true, status: 'error', tools: ['look'], not_started: { ...why, folder: join(dir, 'work') } });
    await back(given);
    // Used in between: it was only not started, so the page must not call it lost once the reason is gone.
    await (await openRunMcps(extensions.setup(key), signal)).close();
    expect(one(await list())).toMatchObject({ enabled: true, status: 'error', tools: ['look'], not_started: whyLater() });
    await rm(notesFolder(roots.dataRoot), { recursive: true });
    const free = one(await list());
    expect([free?.enabled, free?.status, free?.not_started]).toEqual([true, 'ok', undefined]);
  });

  it('or none at all: a command about the servers has the given folders written down', async () => {
    await inWork();
    await write({});
    await give();
    expect((await list()).mcp_servers).toEqual([]);
    await vi.waitFor(async () => { expect(await readdir(notesFolder(roots.dataRoot))).toHaveLength(1); }, { timeout: 5000 });
  });

  it('is not looked at while it is off and nobody tried to turn it on', async () => {
    await inWork();
    await give();
    const off = one(await list());
    expect([off?.status, off?.not_started]).toEqual(['off', undefined]);
  });

  it('that cannot be checked says that the lists cannot be read, and nothing of its settings goes along', async () => {
    await inWork();
    await turnOn('notes');
    await writeFile(await give(), '{ damaged');
    const answer = await list();
    expect(one(answer)).toMatchObject({ enabled: true, status: 'error', not_started: { reason: 'lists_unreadable' } });
    expect(JSON.stringify(answer)).not.toContain(secret);
  });
});

describe('accepting a new tool list', () => {
  it('a run keeps the old list until the server agreed to the one the person read, which is a new decision', async () => {
    await write({ notes: server('a') });
    await turnOn('notes');
    const id = await idOf('notes');
    const before = (await ons())[0];
    await writeFile(join(dir, 'a.tools'), 'look send');
    const change = await prepare(id);
    expect(change.tools.map(({ tool }) => tool)).toEqual(['look', 'send']);
    expect(one(await list())).toMatchObject({ enabled: true, status: 'tools_changed', tools: ['look', 'send'] });
    expect((await ons())[0]).toEqual(before);
    // It changed once more while the person was reading, and a run saw that: still what they read.
    await writeFile(join(dir, 'a.tools'), 'look send pay');
    const run = await openRunMcps(extensions.setup(key), signal);
    await run.close();
    await agreed(id, change);
    expect((await ons())[0]?.accepted.tools.map(({ tool }) => tool)).toEqual(['look', 'send']);
    expect((await ons())[0]?.accepted_id).not.toBe(before?.accepted_id);
  });

  it('a server that cannot be opened keeps its old list', async () => {
    await write({ notes: withKey('a') });
    await turnOn('notes');
    const before = (await ons())[0];
    items.clear();
    expect(one(await fails('notes'))).toMatchObject({ enabled: true, status: 'error', tools: ['look'] });
    expect((await ons())[0]).toEqual(before);
  });
});

describe('telling the server that one is off', () => {
  it('is kept until it was told, also over a start, and until then the same server is not turned on again', async () => {
    await write({ notes: server('a'), other: server('b') });
    await turnOn('notes');
    const id = await idOf('notes');
    const key_ = (await loadExtensions(root(), first)).mcp_servers.find(entry => entry.id === id)?.server_key;
    const answer = await turnOff('notes');
    expect(answer.offs_waiting).toEqual([{ server_key: key_, name: 'notes', ...me }]);
    extensions = start();
    expect(await offs()).toEqual(['notes']);
    await rm(join(dir, 'a'));
    await expect(prepare(id)).rejects.toThrow('off_waiting');
    expect(started('a')).toBe(false);
    // Another one can be.
    expect(one(await turnOn('other'), 'other')?.enabled).toBe(true);
    expect((await sent('notes')).offs_waiting).toEqual([]);
    expect(one(await turnOn('notes'))?.enabled).toBe(true);
    // Nothing is left that could turn it off now.
    expect(await offs()).toEqual([]);
  });

  it('is only for the person who turned it off', async () => {
    await write({ notes: server('a') });
    await turnOn('notes');
    const key_ = (await loadExtensions(root(), first)).mcp_servers[0]?.server_key ?? '';
    await turnOff('notes');
    for (const other of [{ ...me, user_id: 'usr_other' }, { ...me, tenant_id: 'tnt_b' }]) {
      extensions = start(other);
      expect(await offs()).toEqual([]);
      await sent('notes', key_);
    }
    extensions = start();
    expect(await offs()).toEqual(['notes']);
  });

  it('is also for one that is gone from the settings file or is another server now, and not for a file that cannot be read', async () => {
    await write({ gone: server('a'), changed: server('b'), never: server('c') });
    await turnOn('gone');
    await turnOn('changed');
    await writeFile(settingsFile(), '{"mcpServers": {');
    await extensions.tidy(key);
    expect((await loadExtensions(root(), first)).offs ?? []).toEqual([]);
    await write({ changed: server('d') });
    expect((await offs())?.sort()).toEqual(['changed', 'gone']);
  });

  it('is not for a server that is still on under another name, nor when this Mac is unpaired', async () => {
    await write({ notes: server('a'), same: server('a') });
    await turnOn('notes');
    await turnOn('same');
    await turnOff('notes');
    expect(await offs()).toEqual([]);
    expect(await extensions.forgetAll()).toBe(true);
    expect(await offs()).toEqual([]);
    await turnOn('notes');
    await turnOff('notes');
    await extensions.forgetAll();
    expect(await offs(), 'one that was waiting already stays').toEqual(['notes']);
  });

  it('is kept when everything is closed, which also turns the texts off', async () => {
    const waiting = { server_key: 'a1'.repeat(16), name: 'notes', ...me };
    for (const close of [() => chmod(file(), 0o620), () => extensions.forgetAll()]) {
      await saveExtensions(root(), { ...nothing(), ...onlyTexts, offs: [waiting] }, first);
      await close();
      expect(await loadExtensions(root(), first)).toEqual({ ...nothing(), offs: [waiting] });
    }
  });
});

describe('a server whose command has code in it', () => {
  /** Never started here: it is only read. */
  const code = { command: 'python', args: ['-c', 'mark_x7()'], env: { FAKE_KEY: secret } };
  const why = 'MCP 「notes」這次沒有用到：' + mcpCodeText.run;
  const saved = async (name = 'notes') => (await loadExtensions(root(), first)).mcp_servers.find(entry => entry.name === name);
  const waiting = (answer: List) => answer.offs_waiting?.map(({ server_key }) => server_key);
  /** What is asked of the keychain from here on. */
  function keychain() {
    const calls: string[] = [];
    for (const call of ['read', 'save', 'remove'] as const) on[call] = id => { calls.push(call + ' ' + id); return Promise.resolve(); };
    return calls;
  }
  /** The code is in nothing the person or the App gets, nor in the file. */
  async function noCodeIn(...shown: unknown[]) {
    expect(JSON.stringify(shown) + await readFile(file(), 'utf8').catch(() => '')).not.toContain('mark_x7');
  }
  /** Servers with one command, so with one server_key; those of `turnedOn` are on. Gives their entries by name. */
  async function alike(names: readonly string[], turnedOn = names) {
    await write(Object.fromEntries(names.map(name => [name, withKey('a')])));
    for (const name of turnedOn) await turnOn(name);
    await list();
    const { mcp_servers } = await loadExtensions(root(), first);
    expect(new Set(mcp_servers.map(({ server_key }) => server_key)).size).toBe(1);
    return (name: string) => {
      const entry = mcp_servers.find(item => item.name === name);
      if (!entry) throw new Error('no server ' + name);
      return entry;
    };
  }

  it('stays as it was when it is on: named, its key kept and the server not told', async () => {
    const before = await alike(['notes']);
    const calls = keychain();
    await write({ notes: code });
    const answer = await list();
    expect(answer).toMatchObject({ mcp_servers: [], mcp_blocked: ['notes'], keys_left: [], offs_waiting: [] });
    expect([await saved(), calls, items.size]).toEqual([before('notes'), [], 1]);
    extensions = start();
    expect((await list()).mcp_blocked).toEqual(['notes']);
    expect(await saved()).toEqual(before('notes'));
    await noCodeIn(answer);
  });

  it('is gone once it is taken out of the settings file: its key deleted and the server told', async () => {
    const { id, server_key } = (await alike(['notes']))('notes');
    await write({ notes: code });
    await list();
    const calls = keychain();
    await write({});
    const answer = await list();
    expect([answer.mcp_blocked, calls, items.size, waiting(answer), await saved()]).toEqual([undefined, ['remove ' + id], 0, [server_key], undefined]);
    await noCodeIn(answer);
  });

  it('is another server once its command has no code: its key deleted and the server told', async () => {
    const { id, server_key } = (await alike(['notes']))('notes');
    await write({ notes: code });
    await list();
    const calls = keychain();
    await write({ notes: withKey('b') });
    const answer = await list();
    expect(one(answer)).toMatchObject({ enabled: false, changed: true, status: 'off' });
    expect([answer.mcp_blocked, calls, items.size, waiting(answer)]).toEqual([undefined, ['remove ' + id], 0, [server_key]]);
    await noCodeIn(answer);
  });

  it('is not one with a wrong address: that one is gone at once', async () => {
    const { id, server_key } = (await alike(['notes']))('notes');
    const calls = keychain();
    await write({ notes: { type: 'http', url: 'http://mcp.example.test/mcp' } });
    const answer = await list();
    expect([answer.mcp_blocked, calls, waiting(answer), await saved()]).toEqual([undefined, ['remove ' + id], [server_key], undefined]);
  });

  it('is named also when it was never on', async () => {
    await write({ notes: code });
    const answer = await list();
    expect(answer).toMatchObject({ mcp_servers: [], mcp_blocked: ['notes'] });
    expect(await saved()).toBeUndefined();
    await noCodeIn(answer);
  });

  it('is named to a run with the reason, and its key is not read', async () => {
    await alike(['notes']);
    await write({ notes: code });
    const calls = keychain();
    const run = await openRunMcps(extensions.setup(key), signal);
    await run.close();
    expect([run.servers, run.notices, calls]).toEqual([[], [why], []]);
    await noCodeIn(run.notices);
  });

  /** One that is off, and marked so that a run asks the person to turn it on again. */
  async function offWith(mark: { reopen: true } | { changed: true }) {
    await alike(['notes'], []);
    const state = await loadExtensions(root(), first);
    await saveExtensions(root(), { ...state, mcp_servers: state.mcp_servers.map(entry => ({ ...entry, changed: false, reopen: undefined, ...mark })) }, first);
  }
  const noticesOf = async () => {
    const run = await openRunMcps(extensions.setup(key), signal);
    await run.close();
    return run.notices;
  };
  it('is not asked for again after an update of the App', async () => {
    await offWith({ reopen: true });
    expect(await noticesOf()).toEqual([expect.stringContaining('App 更新了')]);
    await write({ notes: code });
    expect(await noticesOf()).toEqual([]);
    expect(await extensions.setup(key).settings()).toEqual({ on: [], changed: [], reopen: [] });
  });
  it('is not asked for again after its settings changed', async () => {
    await offWith({ changed: true });
    expect(await noticesOf()).toEqual([expect.stringContaining('它的設定改過')]);
    await write({ notes: code });
    expect(await noticesOf()).toEqual([]);
    expect(await extensions.setup(key).settings()).toEqual({ on: [], changed: [], reopen: [] });
  });
  it('changes nothing for a run without servers when the settings file cannot be read', async () => {
    for (const [mark, text] of [[{ reopen: true }, 'App 更新了'], [{ changed: true }, '它的設定改過']] as const) {
      await offWith(mark);
      await writeFile(settingsFile(), '{"mcpServers": {"notes"');
      expect(await noticesOf()).toEqual([expect.stringContaining(text)]);
    }
  });

  it('goes off together with the last other one of the same command, turned off by the person', async () => {
    const before = await alike(['notes', 'same']);
    await write({ notes: code, same: withKey('a') });
    await list();
    const calls = keychain();
    const answer = await turnOff('same');
    expect([(await saved())?.accepted, (await saved('same'))?.accepted, waiting(answer)]).toEqual([null, null, [before('same').server_key]]);
    expect([calls.sort(), items.size, answer.mcp_blocked]).toEqual([['remove ' + before('notes').id, 'remove ' + before('same').id].sort(), 0, ['notes']]);
    await noCodeIn(answer);
  });
  it('goes off together with the last other one of the same command, taken out of the settings file', async () => {
    const before = await alike(['notes', 'same']);
    const calls = keychain();
    await write({ notes: code });
    const answer = await list();
    expect([(await saved())?.accepted, await saved('same'), waiting(answer)]).toEqual([null, undefined, [before('same').server_key]]);
    expect([calls.sort(), items.size]).toEqual([['remove ' + before('notes').id, 'remove ' + before('same').id].sort(), 0]);
    await noCodeIn(answer);
  });
  it('goes off together with the last other one of the same command, which is another server now', async () => {
    const before = await alike(['notes', 'same']);
    const calls = keychain();
    await write({ notes: code, same: withKey('b') });
    const answer = await list();
    expect([(await saved())?.accepted, one(answer, 'same')?.changed, waiting(answer)]).toEqual([null, true, [before('same').server_key]]);
    expect([calls.sort(), items.size]).toEqual([['remove ' + before('notes').id, 'remove ' + before('same').id].sort(), 0]);
    await noCodeIn(answer);
  });
  it('is shown as off when it went off with one the person turned off and has no code any more', async () => {
    await alike(['notes', 'same']);
    await write({ notes: code, same: withKey('a') });
    await turnOff('same');
    await write({ notes: withKey('a'), same: withKey('a') });
    expect(one(await list())).toMatchObject({ enabled: false, status: 'off' });
  });
  it('is shown as off when it went off with one that is gone and has no code any more', async () => {
    await alike(['notes', 'same']);
    await write({ notes: code });
    await list();
    await write({ notes: withKey('a') });
    expect(one(await list())).toMatchObject({ enabled: false, status: 'off' });
  });
  it('stays on when the other one of the same command that is gone was off', async () => {
    const before = await alike(['notes', 'same'], ['notes']);
    const calls = keychain();
    await write({ notes: code });
    const answer = await list();
    expect([await saved(), await saved('same'), calls, items.size, waiting(answer)]).toEqual([before('notes'), undefined, [], 1, []]);
    await noCodeIn(answer);
  });
  it('stays on when the other one of the same command goes off because the server agreed to something else', async () => {
    const before = await alike(['notes', 'same']);
    const { id } = before('same');
    const change = await prepare(id);
    await write({ notes: code, same: withKey('a') });
    await expect(agreed(id, { ...change, tools: [...change.tools, { tool: 'send', schema_hash: 'a'.repeat(64) }] })).rejects.toThrow('refused');
    expect([(await saved('same'))?.accepted, await saved(), [...items.keys()], await offs()]).toEqual([null, before('notes'), [before('notes').id], []]);
    await noCodeIn(await list());
  });
  it('stays on when the keychain refuses the other one of the same command', async () => {
    const before = await alike(['notes', 'same'], ['notes']);
    const { id } = before('same');
    const change = await prepare(id);
    await write({ notes: code, same: withKey('a') });
    on.save = refuses;
    await expect(agreed(id, change)).rejects.toThrow('refused');
    expect([(await saved('same'))?.accepted, await saved(), [...items.keys()], await offs()]).toEqual([null, before('notes'), [before('notes').id], []]);
    await noCodeIn(await list());
  });
  it('stays on, and the server is not told, while a third one of the same command is on', async () => {
    const before = await alike(['notes', 'same', 'third']);
    await write({ notes: code, same: withKey('a'), third: withKey('a') });
    const answer = await turnOff('same');
    expect([await saved(), await saved('third'), (await saved('same'))?.accepted, waiting(answer)]).toEqual([before('notes'), before('third'), null, []]);
    expect([...items.keys()].sort()).toEqual([before('notes').id, before('third').id].sort());
    await noCodeIn(answer);
  });
  it('changes nothing for the others of the same command when it is turned off and was never on', async () => {
    const before = await alike(['notes', 'same'], ['same']);
    await write({ notes: code, same: withKey('a') });
    const answer = await ask('extension_set', { kind: 'mcp_server', id: before('notes').id, enabled: false });
    expect([await saved('same'), [...items.keys()], waiting(answer)]).toEqual([before('same'), [before('same').id], []]);
    await noCodeIn(answer);
  });

  it('stays on when the server agreed to what was read before, and the App is told no', async () => {
    const before = await alike(['notes']);
    const { id } = before('notes');
    const change = await prepare(id);
    const calls = keychain();
    await write({ notes: code });
    await expect(agreed(id, change)).rejects.toThrow('refused');
    expect([await saved(), calls, items.size, await offs()]).toEqual([before('notes'), [], 1, []]);
    await noCodeIn(await list());
  });
  it('stays off when the server agreed to what was read before, and the server is told', async () => {
    const { id } = (await alike(['notes'], []))('notes');
    const change = await prepare(id);
    await write({ notes: code });
    await expect(agreed(id, change)).rejects.toThrow('refused');
    expect([(await saved())?.accepted, items.size, await offs()]).toEqual([null, 0, ['notes']]);
    await noCodeIn(await list());
  });
  it('needs its new tools read again once it was refused, also when its command is as before', async () => {
    const { id } = (await alike(['notes']))('notes');
    await writeFile(join(dir, 'a.tools'), 'look send');
    const change = await prepare(id);
    await write({ notes: code });
    await expect(agreed(id, change)).rejects.toThrow('refused');
    await write({ notes: withKey('a') });
    await expect(agreed(id, change)).rejects.toThrow('refused');
    expect(await ons()).toEqual([]);
  });

  it('is named in the answer when another server is turned off or a text is turned on', async () => {
    await mkdir(join(dir, 'claude'));
    await writeFile(texts().claude_md, '用繁體中文回答。');
    await write({ notes: code, other: server('b') });
    await turnOn('other');
    const answer = await turnOff('other');
    expect(answer.mcp_blocked).toEqual(['notes']);
    const { hash } = answer.claude_md;
    const text = await ask('extension_set', { kind: 'claude_md', enabled: true, hash });
    expect([text.claude_md.enabled, text.mcp_blocked]).toEqual([true, ['notes']]);
    await noCodeIn(answer, text);
  });

  it('is listed also with a name of sixty signs that count twice', async () => {
    await write({ ['😀'.repeat(60)]: code });
    const answer = await list();
    expect(answer.mcp_blocked).toHaveLength(1);
    expect(answer.mcp_blocked?.[0]).toMatch(/^(?:😀)+$/u);
    expect(answer.mcp_blocked?.[0]?.length).toBeLessThanOrEqual(100);
    await noCodeIn(answer);
  });
});

describe('one run', () => {
  it('sees at every call that the server was turned off, also when it was turned on again since', async () => {
    await write({ notes: server('a') });
    await turnOn('notes');
    const setup = extensions.setup(key);
    const id = (await setup.settings()).on[0]?.id ?? '';
    expect([await setup.isOn(id), await setup.isOn('mcp_' + 'x'.repeat(16)), await extensions.setup(key).isOn(id)]).toEqual([true, false, false]);
    await turnOffAndTell('notes');
    expect(await setup.isOn(id)).toBe(false);
    await turnOn('notes');
    expect(await setup.isOn(id)).toBe(false);
  });

  it('has the servers of its own workspace and person only', async () => {
    await write({ notes: withKey('a') });
    await turnOn('notes');
    expect(await ons('tnt_b:usr_me')).toEqual([]);
    expect((await ask('extensions_list', {}, 'tnt_b:usr_me')).mcp_servers).toMatchObject([{ enabled: false }]);
    expect(await ons()).toHaveLength(1);
  });

  it('without an identity nothing is read or started', async () => {
    await write({ notes: server('a') });
    const input = { id: await idOf('notes') };
    expect(await extensions.run('mcp_prepare', input, undefined)).toEqual({ ok: false, error: 'bridge_offline' });
    expect(await extensions.run('mcp_prepare', input, null)).toEqual({ ok: false, error: 'local_not_allowed' });
    await extensions.stop();
    extensions = userExtensions({ store, pairing: first, roots, files: () => [{ source: 'claude', path: settingsFile() }], texts });
    expect(await extensions.run('mcp_prepare', input, key)).toEqual({ ok: false, error: 'not_paired' });
    expect(started('a')).toBe(false);
  });

  it('refuses what is not one of these servers', async () => {
    await write({ notes: server('a') });
    const asks = (input: object) => extensions.run('extension_set', input, key);
    expect(await asks({ kind: 'mcp_server', id: 'mcp_unknown', enabled: false })).toEqual({ ok: false, error: 'not_found' });
    expect(await extensions.run('mcp_prepare', { id: 'mcp_unknown' }, key)).toEqual({ ok: false, error: 'not_found' });
    expect(await asks({ kind: 'mcp_server', enabled: false })).toEqual({ ok: false, error: 'invalid' });
    expect(await extensions.run('extensions_list', { key: 'other' }, key)).toEqual({ ok: false, error: 'invalid' });
    expect(await extensions.run('forget', {}, key)).toEqual({ ok: false, error: 'invalid' });
  });
});

describe('the file', () => {
  it('turns everything off when it is damaged, of another format, or open to others', async () => {
    await write({ notes: withKey('a') });
    await turnOn('notes');
    const good = await readFile(file(), 'utf8');
    const id = await idOf('notes');
    const parsed = JSON.parse(good) as { mcp_servers: object[] };
    for (const bad of ['', good.slice(0, -5), JSON.stringify({ ...parsed, version: 3 }), JSON.stringify({ ...parsed, note: 1 }),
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
  /** The working folder of `key` and its transcripts, both in folders of this test. Gives whether each is there. */
  const workAndTranscripts = async () => {
    const work = join(roots.workRoot, basename(scopePaths({ key }).work));
    const folders = [work, join(roots.projectsRoot, projectFolderName(work))];
    for (const folder of folders) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'a.jsonl'), '{}');
    }
    const there = () => folders.map(folder => existsSync(folder));
    expect(there()).toEqual([true, true]);
    return there;
  };

  it('the keys go before the folder that names them', async () => {
    await stateWithKeys();
    const there = await workAndTranscripts();
    const order: string[] = [];
    on.remove = () => { order.push('keys'); return Promise.resolve(); };
    await extensions.forget(key, async () => { order.push('folder'); await forgetScope(key, roots); });
    expect([order, items.size, existsSync(root())]).toEqual([['keys', 'folder'], 0, false]);
    expect(there()).toEqual([false, false]);
  });

  it('a key the keychain kept is told, and only its id stays for the next start', async () => {
    await stateWithKeys();
    on.remove = refuses;
    const problem = await extensions.forget(key, () => Promise.reject(new ForgetIncomplete(['/some/folder']))).catch((error: unknown) => error);
    expect(problem).toBeInstanceOf(ForgetIncomplete);
    expect((problem as ForgetIncomplete).kept).toEqual(['/some/folder', keychainPlace]);
    expect(await loadExtensions(root(), first)).toEqual({ ...nothing(), keys_left: [{ id: [...items.keys()][0], name: '' }] });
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

  it('unpaired with a damaged list: nobody says that the keys are gone, now or later, and the list is kept aside', async () => {
    await damaged();
    expect(await extensions.forgetAll()).toBe(false);
    expect([await aside(), existsSync(file()), items.size]).toEqual(['{"version": 1, "mcp_', false, 1]);
    expect(await extensions.forgetAll()).toBe(false);
  });

  it('a damaged list is moved aside before a new one is written in its place', async () => {
    await damaged();
    expect(one(await list())).toMatchObject({ enabled: false, status: 'off' });
    expect([await aside(), (await loadExtensions(root(), first)).mcp_servers.length]).toEqual(['{"version": 1, "mcp_', 1]);
    expect(await extensions.forgetAll()).toBe(false);
  });

  it('leaving with a damaged list tells the person where to look for keys', async () => {
    await damaged();
    const there = await workAndTranscripts();
    const problem = await extensions.forget(key, () => forgetScope(key, roots)).catch((error: unknown) => error);
    expect((problem as ForgetIncomplete).kept).toEqual([keychainPlace]);
    expect(existsSync(root())).toBe(false);
    expect(there()).toEqual([false, false]);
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
  await saveExtensions(root(), nothing(), first);
  expect(existsSync(root())).toBe(false);
  // An off the server has not heard of is something.
  await saveExtensions(root(), { ...nothing(), offs: [{ server_key: 'a1'.repeat(16), name: 'notes', ...me }] }, first);
  expect((await loadExtensions(root(), first)).offs).toHaveLength(1);
});

it('the Bridge: only the desktop app\'s has these servers, and it stops and forgets them in this order', async () => {
  // cli.ts starts a whole Bridge when it is loaded, so its text is read; what it calls is tested above.
  const cli = await readFile(new URL('../src/cli.ts', import.meta.url), 'utf8');
  expect(cli).toContain('const extensions = stdin?.desktop ? userExtensions(');
  expect(cli.match(/userMcp:|userTexts:/g)).toHaveLength(2);
  expect(cli).toContain('...(extensions && { userMcp: extensions.setup, userTexts: extensions.texts })');
  expect(cli).toContain(': extensions ? extensions.run(command, input, keyFor(command, input), rights.signal()) : Promise.resolve({ ok: false, error: \'unsupported\' })');
  expect(cli).toContain('void extensions?.retryKeys()');
  // Its lists are of this pairing; unpairing knows no token, and closes the lists of all of them.
  expect(cli.match(/\bpairingMark\(stdin\.token\)/g)).toHaveLength(1);
  expect(cli).toContain("await forgetUnpaired(userExtensions({ store: userMcpKeyStore(values['api-key-profile']), pairing: null, marks }))");
  // Which servers were where the agent could write is still written down before it ends, here and at the end of the Bridge.
  expect(cli).toMatch(/\n {2}await marks\.settled\(\);\n(?: *\/\/.*\n)* {2}process\.exit\(gone\.keys/);
  expect(cli).toContain('pairing: startedWith, person: stdin.desktop, marks }) : undefined;');
  expect(cli).toContain('\nmarks?.watch(folderUse);\n');
  expect(cli).toContain("'你的 MCP 都已關閉，但鑰匙圈裡可能還有金鑰。請自己刪除：' + keychainPlace");
  expect(cli).toContain('new LocalRights({ use: folderUse, onKey: key => { void extensions?.tidy(key).catch(notTidied); } })');
  expect(cli).toContain('await leaveWorkspace(key, { use: folderUse, commands, extensions, forget: forgetCompany });');
  const leaving = await readFile(new URL('../src/leaving.ts', import.meta.url), 'utf8');
  expect(leaving).toMatch(/await Promise\.all\(\[extensions\?\.stop\(\), commands\.leave\(\)\]\);\n\s*await \(extensions \? extensions\.forget\(key, forgetFiles\) : forgetFiles\(\)\);/);
  const last = cli.slice(cli.lastIndexOf('await bridge.done;'));
  expect(last).toMatch(/await closeUserMcps\(\);\n(?: *\/\/.*\n)* *await extensions\?\.stop\(\);/);
  expect(last).toContain('await marks?.settled();');
});
