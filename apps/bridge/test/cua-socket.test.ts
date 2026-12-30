
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bridgeStdinCua } from '@brain-ripple/contracts/desktop';
import { connectCua, cuaConnection, cuaProxyServer, SocketTransport, type CuaTools } from '../src/cua-socket.ts';

const token = 'a1'.repeat(32);
let dir = '';
let socket = '';
let app: Server;
let served = 0;

/** The fake cua-driver behind the socket: one tool. */
function fakeDriver() {
  const driver = new McpServer({ name: 'cua-driver', version: '0' });
  driver.registerTool('click', { inputSchema: { x: z.number() } }, ({ x }) => ({ content: [{ type: 'text', text: 'clicked:' + String(x) }] }));
  return driver;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'br-cua-'));
  socket = join(dir, 'cua.sock');
  app = createServer((connection: Socket) => {
    let seen = Buffer.alloc(0);
    const first = (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      const end = seen.indexOf('\n');
      if (end < 0) return;
      connection.off('data', first);
      if (seen.subarray(0, end).toString() !== token) { connection.destroy(); return; }
      served += 1;
      connection.unshift(seen.subarray(end + 1));
      void fakeDriver().connect(new SocketTransport(connection));
    };
    connection.on('data', first);
  });
  await new Promise<void>(resolve => app.listen(socket, resolve));
});
afterAll(async () => {
  await new Promise(resolve => app.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

describe('the app\'s cua-driver socket', () => {
  it('only a socket path and a 64-hex token are accepted from stdin line 3', () => {
    expect(bridgeStdinCua.parse({ socket, token })).toEqual({ socket, token });
    for (const line of [{ socket: 'cua.sock', token }, { socket, token: token.toUpperCase() }, { socket, token: token.slice(2) },
      { socket: '/x/' + 'a'.repeat(101), token }, { socket, token, extra: 1 }]) {
      expect(bridgeStdinCua.safeParse(line).success).toBe(false);
    }
  });

  it('connects with the token and Claude Code sees cua-driver\'s tools through the proxy', async () => {
    const client = await connectCua({ socket, token });
    const proxy = cuaProxyServer(client);
    expect(proxy).toMatchObject({ type: 'sdk', name: 'computer_use' });
    const [toProxy, toClaude] = InMemoryTransport.createLinkedPair();
    await proxy.instance.connect(toProxy);
    const claude = new Client({ name: 'claude-code', version: '0' });
    await claude.connect(toClaude);
    expect(claude.getInstructions()).toContain('先用 get_window_state 讀那個視窗並帶 tree_format "both"');
    expect((await claude.listTools()).tools.map(tool => tool.name)).toEqual(['click']);
    expect(await claude.callTool({ name: 'click', arguments: { x: 3 } })).toMatchObject({ content: [{ type: 'text', text: 'clicked:3' }] });
    await claude.close();
    await client.close();
  });

  it('a wrong token is closed and gets nothing', async () => {
    const before = served;
    await expect(connectCua({ socket, token: 'f'.repeat(64) })).rejects.toThrow();
    await expect(connectCua({ socket: join(dir, 'missing.sock'), token })).rejects.toThrow();
    expect(served).toBe(before);
  });

  it('connects once for the Bridge\'s life, and a failure is not retried', async () => {
    let tries = 0;
    const tools = { listTools: () => Promise.resolve({ tools: [] }) } as unknown as CuaTools;
    const once = cuaConnection({ socket, token }, () => { tries += 1; return Promise.resolve(tools as never); });
    expect(await once()).toBe(tools);
    expect(await once()).toBe(tools);
    expect(tries).toBe(1);
    const failing = cuaConnection({ socket, token }, () => { tries += 1; return Promise.reject(new Error('no app')); });
    expect(await failing()).toBeUndefined();
    expect(await failing()).toBeUndefined();
    expect(tries).toBe(2);
  });
});
