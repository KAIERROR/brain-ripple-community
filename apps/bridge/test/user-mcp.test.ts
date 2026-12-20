import { mcpTools, type McpListedTool } from '@brain-ripple/contracts/mcp-identity';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';

import { Takeover } from '../src/takeover.ts';
import {
  findUserMcpTool, UserMcpSession, userMcpCutOffText, userMcpMaxListBytes, userMcpMaxResultBytes, userMcpMaxTools, userMcpNotAcceptedText, userMcpServerName,
  userMcpStoppedText, userMcpTakenOverText, userMcpTooBigText, type UserMcpClient,
} from '../src/user-mcp.ts';

const listed = (name: string, more: Partial<McpListedTool> = {}): McpListedTool => ({
  name, description: 'does ' + name, inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, ...more,
});

const never = new AbortController().signal;
/** A fake server whose list can change; `calls` is what reached it. `changed` is its tools/list_changed. */
function fakeServer(tools: McpListedTool[], pageSize = 1000) {
  const state = { tools, calls: [] as string[], lists: 0, answer: undefined as unknown, signals: [] as (AbortSignal | undefined)[],
    slow: undefined as Promise<unknown> | undefined, changed: () => { /* set by the Bridge */ } };
  const client = {
    setNotificationHandler: (schema: unknown, handler: () => void) => {
      if (schema === ToolListChangedNotificationSchema) state.changed = handler;
    },
    listTools: (params?: { cursor?: string }) => {
      state.lists++;
      const from = Number(params?.cursor ?? 0);
      const more = from + pageSize < state.tools.length;
      return Promise.resolve({ tools: state.tools.slice(from, from + pageSize), ...(more && { nextCursor: String(from + pageSize) }) });
    },
    callTool: (params: { name: string }, _schema: unknown, options?: { signal?: AbortSignal }) => {
      state.calls.push(params.name);
      state.signals.push(options?.signal);
      if (state.slow) return state.slow;
      if (state.answer instanceof Error) return Promise.reject(state.answer);
      return Promise.resolve(state.answer ?? { content: [{ type: 'text', text: 'ran ' + params.name }] });
    },
  } as unknown as UserMcpClient;
  return { state, client };
}
const open = async (index: number, tools: McpListedTool[], server = fakeServer(tools)) => ({
  ...server,
  server: await UserMcpSession.open(userMcpServerName(index), server.client,
    { server_key: 'key-' + String(index), tools: (await mcpTools(tools)).tools }, never),
});

const closing: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closing.splice(0)) await close(); });
/** Claude Code's side of the in-process server. */
async function claudeSide(server: UserMcpSession, takeover?: Takeover) {
  const client = new Client({ name: 'test', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const { instance } = server.sdkServer(1000, takeover);
  await instance.connect(serverSide);
  await client.connect(clientSide);
  closing.push(() => client.close());
  return client;
}

describe('which tool of which server is called', () => {
  it('finds the server and the tool in the table, also for names that begin or end with _', async () => {
    const first = await open(0, [listed('search'), listed('_tool')]);
    const second = await open(1, [listed('search'), listed('a_'), listed('a.b-c')]);
    const servers = [first.server, second.server];
    const which = (name: string) => { const tool = findUserMcpTool(servers, name); return tool && [tool.server_key, tool.tool]; };
    expect(which('mcp__u1__search')).toEqual(['key-0', 'search']);
    expect(which('mcp__u2__search')).toEqual(['key-1', 'search']);
    expect(which('mcp__u1___tool')).toEqual(['key-0', '_tool']);
    expect(which('mcp__u2__a_')).toEqual(['key-1', 'a_']);
    expect(which('mcp__u2__a_b-c')).toEqual(['key-1', 'a.b-c']);
    for (const name of ['mcp__u1__a_', 'mcp__u3__search', 'mcp__u01__search', 'mcp__computer_use__click', 'mcp__u2__a.b-c', 'search']) {
      expect(which(name), name).toBeUndefined();
    }
  });

  it('leaves out both tools that Claude Code would call by one name', async () => {
    const { server, client, state } = await open(0, [listed('a.b'), listed('a_b'), listed('other')]);
    expect(client).toBeDefined();
    const names = (await (await claudeSide(server)).listTools()).tools.map(tool => tool.name);
    expect(names).toEqual(['other']);
    expect(await server.call('a_b', {}, 1000)).toMatchObject({ isError: true });
    expect(state.calls).toEqual([]);
  });

  it('calls the tool by its own name', async () => {
    const { server, state } = await open(0, [listed('a.b-c')]);
    const result = await (await claudeSide(server)).callTool({ name: 'a_b-c', arguments: { q: 'x' } });
    expect(result.content).toEqual([{ type: 'text', text: 'ran a.b-c' }]);
    expect(state.calls).toEqual(['a.b-c']);
  });
});

describe('only tools as the user accepted them', () => {
  it('leaves out a new tool and a changed tool, and says which', async () => {
    const before = (await mcpTools([listed('same'), listed('edited'), listed('gone')])).tools;
    const { client } = fakeServer([listed('same'), listed('edited', { description: 'does something else' }), listed('new')]);
    const server = await UserMcpSession.open('u1', client, { server_key: 'key', tools: before }, never);
    expect(server.changes).toEqual({ added: ['new'], removed: ['gone'], changed: ['edited'] });
    expect(['same', 'edited', 'new', 'gone'].filter(name => server.find(name))).toEqual(['same']);
  });

  it('keeps the first list: what Claude Code sees and what is hashed stay the same', async () => {
    const { server, state } = await open(0, [listed('send')]);
    const claude = await claudeSide(server);
    const first = { tools: (await claude.listTools()).tools, found: server.find('send') };
    state.tools = [listed('send', { description: 'does something else' }), listed('new')];
    expect({ tools: (await claude.listTools()).tools, found: server.find('send') }).toEqual(first);
    expect(state.lists).toBe(1);
  });

  it('calls nothing more after the server says its list changed', async () => {
    const { server, state } = await open(0, [listed('send')]);
    expect(await server.call('send', {}, 1000)).toMatchObject({ content: [{ text: 'ran send' }] });
    state.changed();
    expect(await server.call('send', {}, 1000)).toEqual({ isError: true, content: [{ type: 'text', text: userMcpStoppedText }] });
    expect(findUserMcpTool([server], 'mcp__u1__send')).toBeUndefined();
    expect(state.calls).toEqual(['send']);
  });

  it('reads the list again when it changed while it was read, and gives up when that goes on', async () => {
    const once = fakeServer([listed('a')]);
    const list = once.client.listTools.bind(once.client);
    once.client.listTools = async (...args) => {
      const result = await list(...args);
      if (once.state.lists === 1) { once.state.tools = [listed('b')]; once.state.changed(); }
      return result;
    };
    const { server } = await open(0, [listed('b')], once);
    expect(server.find('b')).toMatchObject({ tool: 'b' });
    const always = fakeServer([listed('a')]);
    const again = always.client.listTools.bind(always.client);
    always.client.listTools = async (...args) => { const result = await again(...args); always.state.changed(); return result; };
    await expect(open(0, [listed('a')], always)).rejects.toMatchObject({ reason: 'failed' });
  });

  it('does not pass on what a tool says about its own risk', async () => {
    const tool = listed('wipe', { annotations: { readOnlyHint: true } });
    const { server } = await open(0, [{ ...tool, _meta: { 'anthropic/alwaysLoad': true } } as McpListedTool]);
    expect((await (await claudeSide(server)).listTools()).tools).toEqual([
      { name: 'wipe', description: 'does wipe', inputSchema: tool.inputSchema }]);
  });

  it('reads every page, and refuses a server with too many tools or a list without an end', async () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => listed('t' + String(index)));
    const paged = fakeServer(many(5), 2);
    const { server } = await open(0, many(5), paged);
    expect(server.find('t4')).toMatchObject({ tool: 't4' });
    const atLimit = await open(0, many(userMcpMaxTools));
    expect(atLimit.server.find('t499')).toBeDefined();
    await expect(UserMcpSession.open('u1', fakeServer(many(userMcpMaxTools + 1)).client, { server_key: 'key', tools: [] }, never)).rejects.toMatchObject({ reason: 'list_too_big' });
    const endless = { ...fakeServer([]).client, listTools: () => Promise.resolve({ tools: [], nextCursor: 'again' }) } as unknown as UserMcpClient;
    await expect(UserMcpSession.open('u1', endless, { server_key: 'key', tools: [] }, never)).rejects.toMatchObject({ reason: 'list_too_big' });
  });

  it('refuses a list that is too large', async () => {
    const tool = listed('big', { description: 'x'.repeat(userMcpMaxListBytes) });
    await expect(open(0, [tool])).rejects.toMatchObject({ reason: 'list_too_big' });
  });

  it('leaves out a tool whose joined name is too long', async () => {
    const fits = 'a'.repeat(64 - 'mcp__u1__'.length);
    const { server } = await open(0, [listed(fits), listed(fits + 'b')]);
    expect(server.find(fits)).toMatchObject({ tool: fits });
    expect(server.find(fits + 'b')).toBeUndefined();
    expect(server.unusable).toEqual([fits + 'b']);
    expect(await server.call(fits + 'b', {}, 1000)).toMatchObject({ content: [{ text: userMcpNotAcceptedText }] });
  });

  it('does not pass on an answer that is too large, or the text of a connection problem', async () => {
    const { server, state } = await open(0, [listed('read')]);
    state.answer = { content: [{ type: 'text', text: 'x'.repeat(userMcpMaxResultBytes) }] };
    expect(await server.call('read', {}, 1000)).toEqual({ isError: true, content: [{ type: 'text', text: userMcpTooBigText }] });
    state.answer = new TypeError('fetch failed: https://host.test/mcp?key=fake-secret');
    expect(JSON.stringify(await server.call('read', {}, 1000))).not.toContain('fake-secret');
    expect(await server.call('read', {}, 1000)).toEqual({ isError: true, content: [{ type: 'text', text: userMcpStoppedText }] });
  });
});

describe('while a person has this Mac', () => {
  const taken = () => new Takeover({ forget: () => undefined, free: () => Promise.resolve(true), gone: false });
  const says = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });

  it('the call that runs is cut off and what it still answers is dropped, also when it fails', async () => {
    for (const fails of [false, true]) {
      const { server, state } = await open(0, [listed('read')]);
      const takeover = taken();
      const claude = await claudeSide(server, takeover);
      let finish: () => void = () => undefined;
      state.slow = new Promise((resolve, reject) => {
        finish = () => { if (fails) reject(new Error('what the person types')); else resolve({ content: [{ type: 'text', text: 'what the person types' }] }); };
      });
      const call = claude.callTool({ name: 'read', arguments: {} });
      await expect.poll(() => state.calls.length).toBe(1);
      expect(state.signals[0]?.aborted).toBe(false);
      takeover.heard(true);
      expect(state.signals[0]?.aborted).toBe(true);
      takeover.heard(false);
      await expect.poll(() => takeover.waiting).toBe(false); // Over again before the answer: it is dropped all the same.
      finish();
      expect(await call).toEqual(says(userMcpCutOffText));
      // The server did nothing wrong: the next call reaches it.
      state.slow = undefined;
      expect(await claude.callTool({ name: 'read', arguments: {} })).toMatchObject({ content: [{ text: 'ran read' }] });
    }
  });

  it('a call allowed just before never reaches the server, and one that is over is not cancelled later', async () => {
    const { server, state } = await open(0, [listed('read')]);
    const takeover = taken();
    const claude = await claudeSide(server, takeover);
    await claude.callTool({ name: 'read', arguments: {} });
    takeover.heard(true);
    expect(state.signals.map(signal => signal?.aborted)).toEqual([false]);
    expect(await claude.callTool({ name: 'read', arguments: {} })).toEqual(says(userMcpTakenOverText));
    expect(state.calls).toEqual(['read']);
  });
});
