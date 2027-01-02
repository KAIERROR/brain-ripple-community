
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { compareMcpTools, mcpTools, type McpListedTool, type McpTool } from '@brain-ripple/contracts/mcp-identity';
import { cutText } from '@brain-ripple/contracts/text';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema, ListToolsRequestSchema, McpError, ToolListChangedNotificationSchema, type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { Takeover } from './takeover.ts';

export const userMcpMaxTools = 500;
/** The whole list as JSON: all of it goes into the model's input. */
export const userMcpMaxListBytes = 1024 * 1024;
/** One answer of a tool as JSON, pictures included. */
export const userMcpMaxResultBytes = 4 * 1024 * 1024;
/** The joined name: the API takes 64 signs of every model. A longer one is left out, never shortened. */
export const userMcpMaxName = 64;
const maxPages = 20;
/** A list that changes while it is being read is read again, this many times. */
const maxReads = 3;
/** An http connection that ended by itself is opened again this many times a run: waiting for an approval can outlast it. */
const maxReopens = 3;

/** The Bridge did not start it: the agent can change something it runs (agent_can_change), or could before
 *  (agent_could_change), or it is not known whether it can (cannot_check). */
export type NotStarted = 'agent_can_change' | 'agent_could_change' | 'cannot_check';
/** Why a server cannot be used in this run. A reason only: the problem itself may quote a key, so it is dropped. */
export type UserMcpReason = NotStarted | 'not_found' | 'not_allowed' | 'timeout' | 'list_too_big' | 'failed';
export class UserMcpFailure extends Error {
  readonly reason: UserMcpReason;
  constructor(reason: UserMcpReason) {
    super('user MCP server: ' + reason);
    this.reason = reason;
  }
}

/** What is needed of the connection to one of the user's servers. */
export type UserMcpClient = Pick<Client, 'listTools' | 'callTool' | 'setNotificationHandler' | 'onclose'>;
/** http only: how a connection that ended by itself is opened again. */
export interface UserMcpAgain {
  /** The last connection broke off. Not: closed by the Bridge, refused, sent elsewhere or too large an answer. */
  broke: () => boolean;
  /** Connects to the same address with the same headers and limits, and `read`s, all in the time one opening has. */
  connect: (read: (client: UserMcpClient, signal: AbortSignal) => Promise<void>) => Promise<void>;
}

/** A server the user turned on, with the tools as they were when the user accepted them. */
export interface AcceptedMcpServer { server_key: string; tools: readonly McpTool[] }
/** The identity of one call: what an approval, a grant and the audit name. Never the target. */
export interface UserMcpTool extends McpTool { server_key: string }

interface Offered { tool: McpTool; listed: McpListedTool }
interface UserMcpTools {
  /** By the name Claude Code uses. Only tools that are the same as when the user accepted them. */
  offered: ReadonlyMap<string, Offered>;
  /** Not empty: the list has to be accepted again. Tools in none of the three lists go on working. */
  changes: ReturnType<typeof compareMcpTools>;
  /** Accepted, but the joined name is too long or is also another tool's. */
  unusable: string[];
  /** The server's tools as they are now, also those the user has not accepted. */
  current: readonly McpTool[];
  /** All of the server's tools, also those that are not offered: equal only when nothing differs. */
  identity: string;
}

/** The name Claude Code makes of a tool's name. */
const sdkToolName = (tool: string) => tool.replace(/[^A-Za-z0-9_-]/g, '_');
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

async function listAll(client: UserMcpClient, signal: AbortSignal): Promise<McpListedTool[]> {
  const listed: McpListedTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await client.listTools(cursor === undefined ? {} : { cursor }, { signal });
    listed.push(...result.tools);
    if (listed.length > userMcpMaxTools || jsonBytes(listed) > userMcpMaxListBytes) break;
    cursor = result.nextCursor;
    if (cursor === undefined) return listed;
  }
  throw new UserMcpFailure('list_too_big');
}

/** The server's tools next to what the user accepted. Two tools that Claude Code would call by one name are both left out. */
async function toolTable(server: string, listed: McpListedTool[], accepted: readonly McpTool[]): Promise<UserMcpTools> {
  const { tools, refused: bad } = await mcpTools(listed);
  const changes = compareMcpTools(accepted, tools);
  const refused = new Set([...changes.added, ...changes.changed]);
  const uses = new Map<string, number>();
  for (const { tool } of tools) uses.set(sdkToolName(tool), (uses.get(sdkToolName(tool)) ?? 0) + 1);
  const offered = new Map<string, Offered>();
  const unusable: string[] = [];
  for (const tool of tools) {
    const name = sdkToolName(tool.tool);
    const item = listed.find(entry => entry.name === tool.tool);
    if (!item || refused.has(tool.tool)) continue;
    if (uses.get(name) === 1 && ('mcp__' + server + '__' + name).length <= userMcpMaxName) offered.set(name, { tool, listed: item });
    else unusable.push(tool.tool);
  }
  return { offered, changes, unusable, current: tools, identity: JSON.stringify([tools, bad]) };
}

const refusal = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });
export const userMcpNotAcceptedText = 'The user has not accepted this tool, so it was not called. Tell the user; do not try another way.';
export const userMcpStoppedText = 'This MCP server changed its tools or its connection ended, so it is not used again in this task. '
  + 'Tell the user; do not try another way.';
export const userMcpTooBigText = 'The tool ran, but its answer is too large to pass on. Do not call it again for the same thing.';
export const userMcpTakenOverText = 'The person was busy with another card while this call waited, so it was not made. Ask again if it is still needed.';
export const userMcpCutOffText = 'The person took over this Mac during this call, so its answer was dropped; it may be done in part. '
  + 'Check what was done before you call it again.';
export const userMcpCallFailedText = 'The MCP server did not answer properly. The tool may have run. Tell the user.';

/** One of the user's servers in one run. */
export class UserMcpSession {
  readonly name: string;
  readonly accepted: AcceptedMcpServer;
  readonly changes: UserMcpTools['changes'];
  readonly unusable: readonly string[];
  readonly current: readonly McpTool[];
  private readonly offered: UserMcpTools['offered'];
  private readonly identity: string;
  private readonly again: UserMcpAgain | undefined;
  private client: UserMcpClient;
  /** broken: the next call opens the connection again. stopped: not used again in this run. */
  private state: 'open' | 'broken' | 'stopped' = 'open';
  private reopens = 0;
  private reopening: Promise<void> | undefined;

  private constructor(name: string, client: UserMcpClient, accepted: AcceptedMcpServer, tools: UserMcpTools, again?: UserMcpAgain) {
    this.name = name;
    this.client = client;
    this.identity = tools.identity;
    this.again = again;
    this.accepted = accepted;
    this.offered = tools.offered;
    this.changes = tools.changes;
    this.unusable = tools.unusable;
    this.current = tools.current;
  }

  /**
   * Reads the list, once. From then on a changed list ends this server for the run, and so does a lost connection,
   * unless `again` can open it and finds the same list.
   */
  static async open(name: string, client: UserMcpClient, accepted: AcceptedMcpServer, signal: AbortSignal, again?: UserMcpAgain) {
    // Listening before the first read, so no change falls between the read and the listening.
    const seen = { changes: 0, closed: false };
    let server: UserMcpSession | undefined;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { seen.changes++; if (server) server.state = 'stopped'; });
    client.onclose = () => { seen.closed = true; seen.changes++; if (server?.client === client) server.ended(); };
    for (let read = 0; read < maxReads && !seen.closed; read++) {
      const before = seen.changes;
      const tools = await toolTable(name, await listAll(client, signal), accepted.tools);
      if (seen.changes !== before) continue;
      server = new UserMcpSession(name, client, accepted, tools, again);
      return server;
    }
    throw new UserMcpFailure('failed');
  }

  /** The connection in use is gone. */
  private ended() {
    this.state = this.state === 'open' && this.reopens < maxReopens && this.again?.broke() ? 'broken' : 'stopped';
  }

  /** One try for every time the connection broke. Anything but the very same list ends this server for the run. */
  private async reopen() {
    this.reopens++;
    try {
      await this.again?.connect(async (client, signal) => {
        const seen = { ended: false };
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => { seen.ended = true; this.state = 'stopped'; });
        client.onclose = () => { seen.ended = true; if (this.client === client) this.ended(); };
        const { identity } = await toolTable(this.name, await listAll(client, signal), this.accepted.tools);
        if (seen.ended || identity !== this.identity) throw new UserMcpFailure('failed');
        this.client = client;
        this.state = 'open';
      });
    } catch {
      this.state = 'stopped'; // the problem may quote the URL: dropped
    }
  }

  /** `name`: the part of Claude Code's tool name after mcp__<server>__. Undefined too once the server was stopped. */
  find(name: string): UserMcpTool | undefined {
    const tool = this.state === 'stopped' ? undefined : this.offered.get(name)?.tool;
    return tool && { server_key: this.accepted.server_key, ...tool };
  }

  /** `takeover` aborts when a person takes this Mac over: no call is made then, and one under way is cut off. */
  async call(name: string, args: Record<string, unknown> | undefined, timeout: number, takeover?: AbortSignal): Promise<CallToolResult> {
    const tool = this.find(name);
    if (!tool) return refusal(this.state === 'stopped' ? userMcpStoppedText : userMcpNotAcceptedText);
    if (this.state === 'broken') {
      this.reopening ??= this.reopen().finally(() => { this.reopening = undefined; });
      await this.reopening;
      if (!this.find(name)) return refusal(userMcpStoppedText);
    }
    if (takeover?.aborted) return refusal(userMcpTakenOverText);
    const client = this.client;
    // One of its own for every call: the server is not told later to cancel a call that is over.
    const cut = new AbortController();
    const cutOff = () => { cut.abort(); };
    takeover?.addEventListener('abort', cutOff, { once: true });
    try {
      const result = await client.callTool({ name: tool.tool, arguments: args }, undefined, { timeout, signal: cut.signal }) as CallToolResult;
      if (cut.signal.aborted) return refusal(userMcpCutOffText);
      return jsonBytes(result) > userMcpMaxResultBytes ? refusal(userMcpTooBigText) : result;
    } catch (problem) {
      if (cut.signal.aborted) return refusal(userMcpCutOffText); // not the server's fault: it is used again after it
      // An McpError is the server's own answer or a timeout. Anything else is the connection, and its text can hold
      // the URL: not passed on, and the server is not used again, unless the connection broke (ended()).
      if (problem instanceof McpError) return refusal(userMcpCallFailedText + '\n' + cutText(problem.message, 2000));
      if (client === this.client && this.state === 'open') this.state = 'stopped';
      return refusal(userMcpCallFailedText);
    } finally {
      takeover?.removeEventListener('abort', cutOff);
    }
  }

  /**
   * For Claude Code. Name, description and parameters only: not the server's instructions, and not a tool's own word
   * that it only reads.
   */
  sdkServer(timeout: number, takeover?: Pick<Takeover, 'signal'>): McpSdkServerConfigWithInstance {
    const server = new McpServer({ name: this.name, version: '1' }, { capabilities: { tools: {} } });
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [...this.offered].map(([name, { listed }]) => ({
        name, inputSchema: listed.inputSchema as { type: 'object' },
        ...(typeof listed.description === 'string' && { description: listed.description }),
      })),
    }));
    server.server.setRequestHandler(CallToolRequestSchema, ({ params }) => this.call(params.name, params.arguments, timeout, takeover?.signal));
    return { type: 'sdk', name: this.name, instance: server };
  }
}

/** The run's servers by the Bridge's own short names; `name` from the user's settings is for display only. */
export const userMcpServerName = (index: number) => 'u' + String(index + 1);

/** Which tool of which server Claude Code means. Undefined: not one of the user's accepted tools; never guessed. */
export function findUserMcpTool(servers: readonly UserMcpSession[], toolName: string): UserMcpTool | undefined {
  const [, server, tool] = /^mcp__(u[1-9][0-9]*)__(.+)$/.exec(toolName) ?? [];
  return tool === undefined ? undefined : servers.find(item => item.name === server)?.find(tool);
}
