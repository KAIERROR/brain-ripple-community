
import { connect as netConnect, type Socket } from 'node:net';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { BridgeStdinCua } from '@brain-ripple/contracts/desktop';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { cuaServerName } from './computer-use.ts';

/** How long one cua-driver call may take (a slow app or page); the MCP default is 60 s. */
export const cuaCallTimeoutMs = 5 * 60_000;

/** MCP's stdio framing (one JSON message per line) over the app's socket. */
export class SocketTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();
  private readonly socket: Socket;
  constructor(socket: Socket) { this.socket = socket; }

  start() {
    this.socket.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      try {
        for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      }
    });
    this.socket.on('error', error => this.onerror?.(error));
    this.socket.on('close', () => this.onclose?.());
    return Promise.resolve();
  }

  send(message: JSONRPCMessage) {
    return new Promise<void>((resolve, reject) => {
      this.socket.write(serializeMessage(message), error => { if (error) reject(error); else resolve(); });
    });
  }

  close() {
    this.socket.destroy();
    return Promise.resolve();
  }
}

/** What the proxy needs from the cua-driver client. */
export type CuaTools = Pick<Client, 'listTools' | 'callTool'>;

/** Connects to the app's cua-driver: the token as the first line, then MCP. Rejects when the app is not there or the
 *  driver does not answer MCP's initialize (a wrong token is closed by the app). */
export async function connectCua(line: BridgeStdinCua, connect: (path: string) => Socket = netConnect): Promise<Client> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const socket = connect(line.socket);
    socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
    socket.once('error', reject);
  });
  socket.write(line.token + '\n');
  const client = new Client({ name: 'brain-ripple-bridge', version: '1' });
  try {
    await client.connect(new SocketTransport(socket));
  } catch (error) {
    socket.destroy();
    throw error;
  }
  return client;
}

/** One connection for the Bridge's life (the app accepts one): made on the first run offered Computer Use. A failed
 *  connection is not retried; Computer Use stays off until the Bridge restarts. */
export function cuaConnection(line: BridgeStdinCua, connect = (cua: BridgeStdinCua) => connectCua(cua)) {
  let client: Promise<CuaTools | undefined> | undefined;
  return () => client ??= connect(line).catch(() => {
    console.warn('[bridge] Computer Use 不啟動：連不到 App 的 cua-driver。');
    return undefined;
  });
}

/** Claude Code's computer_use server for one run: in-process, forwarding tools/list and tools/call to cua-driver. */
export function cuaProxyServer(tools: CuaTools): McpSdkServerConfigWithInstance {
  const server = new McpServer({ name: cuaServerName, version: '1' }, { capabilities: { tools: {} } });
  server.server.setRequestHandler(ListToolsRequestSchema, request => tools.listTools(request.params));
  server.server.setRequestHandler(CallToolRequestSchema, async request =>
    (await tools.callTool(request.params, undefined, { timeout: cuaCallTimeoutMs })) as never);
  return { type: 'sdk', name: cuaServerName, instance: server };
}
