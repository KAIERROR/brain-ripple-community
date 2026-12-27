import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { mcpServerKey, mcpTargetNorm, mcpTools } from '@brain-ripple/contracts/mcp-identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serveDesktop, type ChannelLine } from '../src/desktop-channel.ts';
import { engineEnv } from '../src/engine.ts';
import { openUserMcps } from '../src/user-mcp-connect.ts';
import { appKeyStore, keysDeletedByApp, keysPrefix, noKeyStore, userMcpEntries, type UserMcpSetting } from '../src/user-mcp-keys.ts';

/** The desktop app as keys.rs answers: one value a setting, given only to the setting and the server it names. */
const app = {
  items: new Map<string, string>(), lines: [] as string[],
  /** failed: every answer is "failed". silent: no answer comes. A function: this answer line for this id. */
  mode: 'normal' as 'normal' | 'failed' | 'silent' | ((id: string) => string),
  /** What the app keeps in place of the value it was given. */
  stores: (value: string) => value,
};
// Fake line key (stdin line 4): keys.rs answers nothing without it.
const lineKey = 'ab'.repeat(16);
const named = (value: string) => JSON.parse(Buffer.from(value, 'base64').toString()) as { setting?: unknown; server_key?: unknown };
function answerOf(line: string) {
  expect(line.startsWith(keysPrefix) && line.endsWith('\n')).toBe(true);
  const asked = JSON.parse(line.slice(keysPrefix.length)) as Record<string, string>;
  const { id = '', op, setting = '', server_key } = asked;
  if (asked['line_key'] !== lineKey) return undefined;
  const reply = (answer: string, value?: string) => JSON.stringify({ keys: id, answer, ...(value !== undefined && { value }) });
  if (app.mode === 'silent') return undefined;
  if (typeof app.mode === 'function') return app.mode(id);
  if (app.mode === 'failed') return reply('failed');
  const kept = app.items.get(setting);
  if (op === 'read') {
    if (kept === undefined) return reply('none');
    try {
      const of = named(kept);
      return of.setting === setting && of.server_key === server_key ? reply('ok', kept) : reply('none');
    } catch {
      return reply('none');
    }
  }
  if (op === 'store') {
    const of = named(asked['value'] ?? '');
    if (of.setting !== setting || of.server_key !== server_key) return reply('failed');
    app.items.set(setting, app.stores(asked['value'] ?? ''));
    return reply('ok');
  }
  app.items.delete(setting);
  return reply('ok');
}
/** The Bridge's store with the app on the other end; `waitMs` short so a silent app ends a test quickly. */
const appStore = (waitMs = 200) => {
  const keys = appKeyStore(line => {
    app.lines.push(line);
    const answer = answerOf(line);
    if (answer !== undefined) setTimeout(() => { keys.answer(answer); }, 1);
  }, lineKey, waitMs);
  return keys;
};
/** How each of `waits` ended, or "still waiting" when one has not by the next turn of the event loop. */
const ended = (waits: Promise<unknown>[]) =>
  Promise.race([Promise.allSettled(waits), new Promise(done => { setImmediate(() => { done('still waiting'); }); })]);

const fake = fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url));
const tools = async () => (await mcpTools([{ name: 'look', description: 'looks', inputSchema: { type: 'object' } }])).tools;
const secret = 'T3stOnly "quoted" \\ 金鑰 $HOME';
const none = { env: {}, headers: {} };
const one = 'account-1';
const two = 'account-2';
const server = 'a'.repeat(32);

/** How many keys requests the app answers at once, from its own source. */
const takesAtOnce = Number(/^const KEYS_IN_FLIGHT: usize = (\d+);$/m.exec(
  readFileSync(new URL('../../desktop/src-tauri/src/bridge.rs', import.meta.url), 'utf8'))?.[1]);

let dir = '';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'user-mcp-keys-'));
});
afterEach(async () => {
  Object.assign(app, { mode: 'normal', stores: (value: string) => value });
  app.items.clear();
  app.lines.length = 0;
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
const asked = () => app.lines.map(line => JSON.parse(line.slice(keysPrefix.length)) as Record<string, string>);

describe('the keys of one server, kept by the desktop app', () => {
  it('gives back what was saved, replaces it and removes it', async () => {
    const { store } = appStore();
    expect(await store.read(one, server)).toBeNull();
    await store.save(one, server, { env: { API: secret }, headers: { Authorization: 'Bearer ' + 'x'.repeat(40) } });
    await store.save(one, server, { env: { API: secret }, headers: {} });
    expect(await store.read(one, server)).toEqual({ env: { API: secret }, headers: {} });
    await store.remove(one);
    expect(await store.read(one, server)).toBeNull();
    await store.remove(one); // nothing there is also gone
  });

  it('asks one whole line each, and only a store line holds the keys', async () => {
    const { store } = appStore();
    await store.save(one, server, { env: { API: secret }, headers: {} });
    await store.read(one, server);
    await store.remove(one);
    expect(app.lines.every(line => line.indexOf('\n') === line.length - 1)).toBe(true);
    const [saved, read, removed] = asked();
    expect(Object.keys(saved ?? {}).sort()).toEqual(['id', 'line_key', 'op', 'server_key', 'setting', 'value']);
    expect(saved).toMatchObject({ line_key: lineKey, op: 'store', setting: one, server_key: server });
    expect(JSON.parse(Buffer.from(saved?.['value'] ?? '', 'base64').toString()))
      .toEqual({ setting: one, server_key: server, env: { API: secret }, headers: {} });
    // Every request carries this start's line key (keys.rs bridge_answer answers nothing without it).
    expect(read).toEqual({ id: read?.['id'], line_key: lineKey, op: 'read', setting: one, server_key: server });
    expect(removed).toEqual({ id: removed?.['id'], line_key: lineKey, op: 'delete', setting: one });
    // The app takes letters, digits and "-" for an id, and each request has its own.
    expect(new Set(asked().map(({ id }) => id)).size).toBe(3);
    for (const { id } of asked()) expect(id).toMatch(/^[A-Za-z0-9-]{1,128}$/);
    for (const line of app.lines.slice(1)) expect(line).not.toContain('T3stOnly');
    expect(app.lines.join('')).not.toContain('T3stOnly'); // the value is base64 only
  });

  it('refuses keys longer than the app keeps for one setting, before asking', async () => {
    const { store } = appStore();
    await store.save(one, server, { env: { API: 'x'.repeat(2700) }, headers: {} });
    expect(await problem(store.save(one, server, { env: { API: 'x'.repeat(3000) }, headers: {} }))).toContain('too_big');
    expect(app.lines).toHaveLength(1);
    for (const value of app.items.values()) expect(value.length).toBeLessThanOrEqual(4000);
  });

  it('refuses names and values that cannot be a variable or a header', async () => {
    const { store } = appStore();
    for (const keys of [{ env: { 'A=B': 'x' }, headers: {} }, { env: { A: 'x\0y' }, headers: {} },
      { env: {}, headers: { 'X Key': 'x' } }, { env: {}, headers: { 'X-Key': 'T3stOnly\r\nHost: other' } }]) {
      const shown = await problem(store.save(one, server, keys));
      expect(shown).toContain('bad_keys');
      expect(shown).not.toContain('T3stOnly');
    }
    expect(app.lines).toEqual([]);
  });

  it('refuses a setting or server_key the app would not take, before asking', async () => {
    const { store } = appStore();
    for (const id of ['', 'x -w y', 'a.b', one + '\nhelp', 'x'.repeat(65)]) {
      await expect(store.read(id, server)).rejects.toThrow('Invalid');
      await expect(store.remove(id)).rejects.toThrow('Invalid');
    }
    for (const key of ['', 'A'.repeat(32), server + '\nhelp', 'a'.repeat(31)]) {
      await expect(store.save(one, key, none)).rejects.toThrow('Invalid');
      await expect(store.read(one, key)).rejects.toThrow('Invalid');
    }
    expect(app.lines).toEqual([]);
  });

  it('no error repeats a key, and an answer that is not one is "could not be read"', async () => {
    const { store } = appStore();
    const keys = { env: { API: secret }, headers: {} };
    await store.save(one, server, keys);
    const kept = app.items.get(one) ?? '';
    const answers: ((id: string) => string)[] = [
      id => JSON.stringify({ keys: id, answer: 'failed' }),
      id => JSON.stringify({ keys: id, answer: 'ok', value: kept, more: 'T3stOnly' }),
      id => JSON.stringify({ keys: id, answer: 'maybe' }),
      id => JSON.stringify({ keys: id, answer: 'none', value: kept }),
      id => JSON.stringify({ keys: id, answer: 'ok', value: 7 }),
    ];
    for (const mode of ['failed', 'silent', ...answers] as const) {
      app.mode = mode;
      for (const work of [() => store.save(one, server, keys), () => store.read(one, server), () => store.remove(one)]) {
        const shown = await problem(work());
        expect(shown).toContain('keychain');
        expect(shown).not.toContain('T3stOnly');
      }
    }
    // What the app gave back is damaged: the parser's own error would quote it.
    for (const text of ['T3stOnly', '{"env":"T3stOnly"}', JSON.stringify({ setting: one, server_key: server, env: { A: 'T3stOnly' } })]) {
      app.mode = id => JSON.stringify({ keys: id, answer: 'ok', value: Buffer.from(text).toString('base64') });
      expect(await problem(store.read(one, server))).not.toContain('T3stOnly');
    }
  });

  it('a store or delete is done only when the app says "ok"', async () => {
    const { store } = appStore();
    app.mode = id => JSON.stringify({ keys: id, answer: 'none' });
    expect(await problem(store.save(one, server, none))).toContain('keychain');
    expect(await problem(store.remove(one))).toContain('keychain');
    app.mode = id => JSON.stringify({ keys: id, answer: 'ok', value: 'eA==' });
    expect(await problem(store.save(one, server, none))).toContain('keychain');
    expect(await problem(store.remove(one))).toContain('keychain');
  });

  it('keys the app gives for another setting or another server are not used', async () => {
    const { store } = appStore();
    for (const [owner, key] of [[two, server], [one, 'b'.repeat(32)]] as const) {
      const value = Buffer.from(JSON.stringify({ setting: owner, server_key: key, ...none })).toString('base64');
      app.mode = id => JSON.stringify({ keys: id, answer: 'ok', value });
      await expect(store.read(one, server)).rejects.toThrow('鑰匙圈');
    }
  });

  it('one setting cannot read the keys of another', async () => {
    const { store } = appStore();
    await store.save(one, server, { env: { API: secret }, headers: {} });
    expect(await store.read(two, server)).toBeNull();
    // Also when the item itself was copied under the name of the other setting: the app sees that it names another.
    app.items.set(two, app.items.get(one) ?? '');
    expect(await store.read(two, server)).toBeNull();
  });

  it('a setting that now names another server does not give it the old keys', async () => {
    const { store } = appStore();
    await store.save(one, server, { env: { API: secret }, headers: {} });
    expect(await store.read(one, 'b'.repeat(32))).toBeNull();
    await store.save(one, 'b'.repeat(32), none);
    expect(await store.read(one, server)).toBeNull(); // one item a setting: nothing is left of the old server
    expect(app.items.size).toBe(1);
  });

  it('takes only the app\'s answers off the channel: late ones too, never a command', async () => {
    const keys = appStore(20);
    app.mode = 'silent';
    await expect(keys.store.read(one, server)).rejects.toThrow('鑰匙圈');
    const [{ id = '' } = {}] = asked();
    // Its wait ended: the answer is taken and does nothing.
    expect(keys.answer(JSON.stringify({ keys: id, answer: 'ok', value: 'eA==' }))).toBe(true);
    expect(keys.answer(JSON.stringify({ keys: 'some-other', answer: 'none' }))).toBe(true);
    expect(keys.answer(JSON.stringify({ keys: 7 }))).toBe(true);
    for (const line of [JSON.stringify({ id: 'r1', command: 'extensions_list' }), 'not json', '7', 'null', '[]', { oversize: true } as const]) {
      expect(keys.answer(line)).toBe(false);
    }
  });

  it('ends every wait when the channel ends, and asks no more', async () => {
    const keys = appStore(60_000);
    app.mode = 'silent';
    const waits = [keys.store.read(one, server), keys.store.remove(one)];
    keys.close();
    expect(await ended(waits)).not.toBe('still waiting');
    for (const wait of waits) await expect(wait).rejects.toThrow('鑰匙圈');
    await expect(keys.store.save(one, server, none)).rejects.toThrow('鑰匙圈');
    expect(app.lines).toHaveLength(2);
  });

  it('ends the requests still in the queue too when the channel ends, and sends none of them', async () => {
    const keys = appStore(60_000);
    app.mode = 'silent';
    const waits = Array.from({ length: takesAtOnce + 3 }, (_, index) => keys.store.read('account-' + String(index), server));
    expect(app.lines).toHaveLength(takesAtOnce);
    keys.close();
    expect(await ended(waits)).not.toBe('still waiting');
    for (const wait of waits) await expect(wait).rejects.toThrow('鑰匙圈');
    expect(app.lines).toHaveLength(takesAtOnce);
  });

  it('counts the wait for an answer from the moment a request is sent, not from when it was queued', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const keys = appKeyStore(line => { app.lines.push(line); }, lineKey, 1_000);
      const stuck = Promise.allSettled(Array.from({ length: takesAtOnce }, () => keys.store.read(two, server)));
      const last = keys.store.read(one, server).then(() => 'read', () => 'given up');
      await vi.advanceTimersByTimeAsync(999);
      expect(asked().map(({ setting: of }) => of)).toEqual(Array.from({ length: takesAtOnce }, () => two));
      await vi.advanceTimersByTimeAsync(1);
      expect((await stuck).every(({ status }) => status === 'rejected')).toBe(true);
      expect(asked().at(-1)).toMatchObject({ op: 'read', setting: one });
      await vi.advanceTimersByTimeAsync(999);
      expect(keys.answer(JSON.stringify({ keys: asked().at(-1)?.['id'], answer: 'none' }))).toBe(true);
      expect(await last).toBe('read');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the app\'s answers on the folder channel reach the store, and get no reply of their own', async () => {
    const keys = appKeyStore(line => { app.lines.push(line); }, lineKey, 60_000);
    const replies: string[] = [];
    const read = keys.store.read(one, server);
    const [{ id = '' } = {}] = asked();
    const value = Buffer.from(JSON.stringify({ setting: one, server_key: server, env: { API: secret }, headers: {} })).toString('base64');
    const lines: ChannelLine[] = [JSON.stringify({ keys: id, answer: 'ok', value }), JSON.stringify({ id: 'r1', command: 'extensions_list' })];
    const each = lines[Symbol.iterator]();
    await serveDesktop({ next: () => Promise.resolve(each.next()) }, {
      run: () => Promise.resolve({ ok: false, error: 'unsupported' }), write: line => { replies.push(line); }, secrets: () => [],
      keysAnswer: keys.answer,
    });
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain('"id":"r1"');
    expect(replies.join('')).not.toContain('T3stOnly');
    expect(await ended([read])).toEqual([{ status: 'fulfilled', value: { env: { API: secret }, headers: {} } }]);
  });

  it('without the app nothing is read or kept; unpairing leaves the deleting to the app', async () => {
    for (const work of [noKeyStore.read(one, server), noKeyStore.save(one, server, none), noKeyStore.remove(one),
      keysDeletedByApp.read(one, server), keysDeletedByApp.save(one, server, none)]) {
      expect(await problem(work)).toContain('keychain');
    }
    await keysDeletedByApp.remove(one);
  });
});

describe('starting the servers with their keys', () => {
  it('more servers than the app answers at once all get their keys, also when two runs start together', async () => {
    let out = 0;
    let most = 0;
    const keys = appKeyStore(line => {
      // As bridge.rs does: one more than it takes is answered "failed" right away.
      const { id } = JSON.parse(line.slice(keysPrefix.length)) as { id: string };
      if (out >= takesAtOnce) { setImmediate(() => { keys.answer(JSON.stringify({ keys: id, answer: 'failed' })); }); return; }
      out += 1;
      most = Math.max(most, out);
      const answer = answerOf(line);
      setTimeout(() => { out -= 1; keys.answer(answer ?? ''); }, 5);
    }, lineKey, 60_000);
    const servers = await Promise.all(Array.from({ length: takesAtOnce * 2 + 1 }, (_, index) => web(`https://mcp-${String(index)}.example.test/mcp`)));
    const headers = (index: number) => ({ 'X-Key': 'T3stOnly-' + String(index) });
    for (const [index, { id, accepted: { server_key } }] of servers.entries()) {
      app.items.set(id, Buffer.from(JSON.stringify({ setting: id, server_key, env: {}, headers: headers(index) })).toString('base64'));
    }
    for (const { entries, failed } of await Promise.all([userMcpEntries(servers, keys.store), userMcpEntries(servers, keys.store)])) {
      expect(failed).toEqual([]);
      expect(entries.map(({ launch }) => launch)).toEqual(servers.map(({ address }, index) => ({ ...address, headers: headers(index) })));
    }
    expect(most).toBe(takesAtOnce);
  });

  it('each server gets its own keys, and Claude Code gets none', async () => {
    const { store } = appStore();
    const [first, second] = [await stdio('first'), await stdio('second')];
    await store.save(first.id, first.accepted.server_key, { env: { FAKE_KEY: 'T3stOnly-first', LANG: 'T3stOnly-lang' }, headers: {} });
    await store.save(second.id, second.accepted.server_key, { env: { OTHER_KEY: 'T3stOnly-second' }, headers: {} });
    const { entries, failed } = await userMcpEntries([first, second], store);
    expect(failed).toEqual([]);
    const run = await openUserMcps(entries, new AbortController().signal, 60_000);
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

  it('a header goes to the http server it was saved for', async () => {
    const { store } = appStore();
    const server = await web('https://mcp.example.test/mcp');
    await store.save(server.id, server.accepted.server_key, { env: {}, headers: { 'X-Key': secret } });
    expect((await userMcpEntries([server], store)).entries)
      .toEqual([{ accepted: server.accepted, launch: { transport: 'http', url: 'https://mcp.example.test/mcp', headers: { 'X-Key': secret } } }]);
  });

  it('an address that is not the accepted one gets no keys', async () => {
    const { store } = appStore();
    const server = await web('https://mcp.example.test/mcp');
    await store.save(server.id, server.accepted.server_key, { env: {}, headers: { 'X-Key': secret } });
    for (const address of [{ transport: 'http' as const, url: 'https://other.example.test/mcp' }, { transport: 'http' as const, url: 'not a url' },
      { transport: 'stdio' as const, argv: ['/bin/other'], cwd: dir }]) {
      expect(await userMcpEntries([{ ...server, address }], store))
        .toEqual({ entries: [], failed: [{ server_key: server.accepted.server_key, reason: 'changed' }] });
    }
  });

  it('a keychain that cannot be read leaves that server out, with no other source', async () => {
    const { store } = appStore();
    const [locked, open] = [await stdio('locked'), await stdio('open', false)];
    await store.save(locked.id, locked.accepted.server_key, { env: { FAKE_KEY: secret }, headers: {} });
    // The settings file the server came from, with the same key in it.
    await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { locked: { command: 'x', env: { FAKE_KEY: secret } } } }));
    for (const mode of ['failed', 'silent'] as const) { // refused or locked, or no answer in time
      app.mode = mode;
      const { entries, failed } = await userMcpEntries([locked, open], store);
      expect(failed).toEqual([{ server_key: locked.accepted.server_key, reason: 'keys_unreadable' }]);
      expect(entries).toEqual([{ accepted: open.accepted, launch: { ...open.address, env: {} } }]);
    }
  });

  it('a server whose keys were never saved is not started without them', async () => {
    const server = await stdio('missing');
    expect(await userMcpEntries([server], appStore().store))
      .toEqual({ entries: [], failed: [{ server_key: server.accepted.server_key, reason: 'keys_missing' }] });
  });

  describe.each([
    ['stdio', () => stdio('accounts'), () => stdio('accounts')],
    ['http, with addresses that differ in the query only', () => web('https://mcp.example.test/mcp?account=A'), () => web('https://mcp.example.test/mcp?account=B')],
  ])('two accounts of one server (%s)', (_name, makeA, makeB) => {
    const keysOf = (value: string) => ({ env: { FAKE_KEY: value }, headers: { 'X-Key': value } });
    const both = async () => {
      const { store } = appStore();
      const [a, b] = [await makeA(), await makeB()];
      expect(b.accepted.server_key).toBe(a.accepted.server_key);
      await store.save(a.id, a.accepted.server_key, keysOf('T3stOnly-A'));
      await store.save(b.id, b.accepted.server_key, keysOf('T3stOnly-B'));
      return { store, a, b };
    };

    it('each one alone is started with its own keys, also after the other was saved later', async () => {
      const { store, a, b } = await both();
      for (const [mine, value, others] of [[a, 'T3stOnly-A', 'T3stOnly-B'], [b, 'T3stOnly-B', 'T3stOnly-A']] as const) {
        const { entries, failed } = await userMcpEntries([mine], store);
        expect(failed).toEqual([]);
        expect(JSON.stringify(entries)).toContain(value);
        expect(JSON.stringify(entries)).not.toContain(others);
      }
    });

    it('removing one leaves the keys of the other', async () => {
      const { store, a, b } = await both();
      await store.remove(b.id);
      expect(JSON.stringify((await userMcpEntries([a], store)).entries)).toContain('T3stOnly-A');
      expect((await userMcpEntries([b], store)).failed).toEqual([{ server_key: b.accepted.server_key, reason: 'keys_missing' }]);
    });

    it('both at once: neither is started, as a call could not be told from one for the other account', async () => {
      const { store, a, b } = await both();
      expect(await userMcpEntries([a, b], store)).toEqual({ entries: [], failed: [
        { server_key: a.accepted.server_key, reason: 'same_server' }, { server_key: b.accepted.server_key, reason: 'same_server' }] });
    });
  });

  it('two accounts told apart only by the address, with no keys saved, are not started at once', async () => {
    const [a, b] = [await web('https://mcp.example.test/mcp?api_key=A', false), await web('https://mcp.example.test/mcp?api_key=B', false)];
    expect(a.accepted.server_key).toBe(b.accepted.server_key);
    expect((await userMcpEntries([a, b], appStore().store)).failed.map(({ reason }) => reason)).toEqual(['same_server', 'same_server']);
    expect((await userMcpEntries([a], appStore().store)).failed).toEqual([]);
  });

  it('a server without keys does not open the keychain', async () => {
    const server = await stdio('plain', false);
    expect((await userMcpEntries([server], appStore().store)).failed).toEqual([]);
    expect(app.lines).toEqual([]);
  });
});
