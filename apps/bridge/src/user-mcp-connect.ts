
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { JsonSchemaValidator, jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import { maskArgv } from '@brain-ripple/contracts/mcp-identity';
import { engineEnv } from './engine.ts';
import { locateExecutable, spawnPiped, type PipedChild } from './exec.ts';
import { UserMcpFailure, UserMcpSession, userMcpServerName, type AcceptedMcpServer, type UserMcpReason } from './user-mcp.ts';

/** How to reach a server, keys included. Only the Bridge has this. */
export type UserMcpLaunch =
  | { transport: 'stdio'; argv: readonly string[]; env: Readonly<Record<string, string>>; cwd: string }
  | { transport: 'http'; url: string; headers: Readonly<Record<string, string>> };
export interface UserMcpEntry { accepted: AcceptedMcpServer; launch: UserMcpLaunch }

/** Connecting and reading the whole tool list, together. */
export const userMcpOpenTimeoutMs = 15_000;
/** One message of a server, or one http answer. Past this the connection ends. */
const maxMessageBytes = 8 * 1024 * 1024;
/** After SIGTERM, before SIGKILL. */
const killGraceMs = 2000;

/** Ends the whole process group and waits until it is gone. */
async function endGroup(pid: number) {
  const signal = (name: NodeJS.Signals | 0) => {
    try { return process.kill(-pid, name); } catch { return false; }
  };
  if (!signal('SIGTERM')) return;
  for (let waited = 0; waited < killGraceMs; waited += 50) {
    await sleep(50);
    if (!signal(0)) return;
  }
  signal('SIGKILL');
}

/** MCP over a child's stdin and stdout. Not the SDK's StdioClientTransport: that one leaves the child's own children. */
class ChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer({ maxBufferSize: maxMessageBytes });
  private readonly child: PipedChild;
  private readonly spawned: Promise<void>;
  private ended: Promise<void> | undefined;

  constructor(program: string, argv: readonly string[], env: Record<string, string>, cwd: string) {
    // Its own process group, so its children end with it. argv0: a Python venv and version managers look at the name
    // they were started by, and `program` is the real path behind it.
    this.child = spawnPiped(program, argv.slice(1), { argv0: argv[0], cwd, env });
    // Listening from here, not from start(): an 'error' that nobody listens to would end the Bridge.
    this.spawned = new Promise((resolve, reject) => {
      this.child.once('spawn', resolve);
      this.child.on('error', () => { reject(new UserMcpFailure('not_found')); });
    });
    this.spawned.catch(() => { /* start() passes it on */ });
  }

  start() {
    this.child.stdin.on('error', () => { /* it stopped reading: 'exit' follows, or the call times out */ });
    this.child.stdout.on('data', (chunk: Buffer) => {
      try {
        this.buffer.append(chunk);
        for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message);
      } catch {
        void this.close(); // not MCP, or past the limit
      }
    });
    this.child.once('exit', () => { void this.close(); });
    return this.spawned;
  }

  send(message: JSONRPCMessage) {
    return new Promise<void>((resolve, reject) => {
      this.child.stdin.write(serializeMessage(message), error => { if (error) reject(error); else resolve(); });
    });
  }

  close() {
    return this.ended ??= (async () => {
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.onclose?.();
      if (this.child.pid !== undefined) await endGroup(this.child.pid);
    })();
  }
}

/**
 * The SDK's http transport opens a lost stream again by itself; in between it would miss that the list changed. With no
 * tries left it only reports the loss, and here that ends the connection. A server may have no such stream (405), or
 * refuse it: that ends the connection only when `needsStream`.
 */
class HttpTransport extends StreamableHTTPClientTransport {
  private readonly needsStream: () => boolean;

  constructor(url: string, headers: Readonly<Record<string, string>>, needsStream: () => boolean) {
    super(new URL(url), {
      requestInit: { headers }, fetch: limitedFetch, redirectPolicy: 'same-origin',
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    });
    this.needsStream = needsStream;
  }

  override start() {
    const report = this.onerror;
    this.onerror = error => {
      report?.(error);
      const refused = error instanceof StreamableHTTPError && error.message.includes('Failed to open SSE stream');
      if (error.message.startsWith('Maximum reconnection attempts') || (refused && this.needsStream())) void this.close();
    };
    return super.start();
  }
}

/** fetch, with a limit on how much one answer may hold. */
const limitedFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (!response.body) return response;
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxMessageBytes) controller.error(new UserMcpFailure('failed'));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(body, response);
};

async function transportFor(launch: UserMcpLaunch, needsStream: () => boolean): Promise<Transport> {
  if (launch.transport === 'http') {
    return new HttpTransport(launch.url, launch.headers, needsStream);
  }
  const env = { ...engineEnv(), ...launch.env } as Record<string, string>;
  const program = await locateExecutable(launch.argv[0] ?? '', env['PATH']);
  if (program === null) throw new UserMcpFailure('not_found');
  try {
    return new ChildTransport(program, launch.argv, env, launch.cwd);
  } catch {
    throw new UserMcpFailure('not_allowed'); // exec.ts: a shell or env as the program
  }
}

/** A shorter value is left: it would be found in ordinary text. */
const minKeyLength = 8;
/** Headers that never hold a key. Any other one can. */
const plainHeader = /^(?:accept|content-type|user-agent)$/i;

/** The keys the user gave this server, longest first. Of the environment, only what maskArgv takes for a key: a path stays. */
async function keysOf(launch: UserMcpLaunch) {
  const keys: string[] = [];
  if (launch.transport === 'http') {
    for (const [name, value] of Object.entries(launch.headers)) if (!plainHeader.test(name)) keys.push(value, ...value.split(/\s+/));
  } else {
    for (const [name, value] of Object.entries(launch.env)) {
      const word = name + '=' + value;
      if ((await maskArgv([word]))[0] !== word) keys.push(value);
    }
  }
  return keys.filter(key => key.length >= minKeyLength).sort((a, b) => b.length - a.length);
}

/** What a server says never gives its own keys back: some quote them in an error or have a tool that prints them. */
class KeylessTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: NonNullable<Transport['onmessage']>;
  private readonly inner: Transport;
  private readonly keys: readonly string[];

  constructor(inner: Transport, keys: readonly string[]) {
    this.inner = inner;
    this.keys = keys;
  }

  start() {
    this.inner.onclose = () => this.onclose?.();
    this.inner.onerror = error => this.onerror?.(error);
    this.inner.onmessage = (message, extra) => this.onmessage?.(this.without(message), extra);
    return this.inner.start();
  }

  send(message: JSONRPCMessage, options?: TransportSendOptions) { return this.inner.send(message, options); }
  close() { return this.inner.close(); }
  setProtocolVersion(version: string) { this.inner.setProtocolVersion?.(version); }

  private without(message: JSONRPCMessage) {
    if (!this.keys.length) return message;
    return JSON.parse(JSON.stringify(message), (_name, value: unknown) =>
      typeof value === 'string' ? this.keys.reduce((text, key) => text.replaceAll(key, '[secret]'), value) : value) as JSONRPCMessage;
  }
}

/**
 * The SDK would check an answer against the tool's outputSchema, on the Bridge's one thread: a server's slow pattern
 * stops every run, and no time limit or cancel gets through. Claude is not given that schema, so nothing is checked.
 */
const noOutputCheck: jsonSchemaValidator = {
  getValidator: <T>(): JsonSchemaValidator<T> => data => ({ valid: true, data: data as T, errorMessage: undefined }),
};

interface Open { server: UserMcpSession; close: () => Promise<void> }

async function openOne(name: string, { accepted, launch }: UserMcpEntry, signal: AbortSignal, timeoutMs: number): Promise<Open> {
  const late = AbortSignal.timeout(timeoutMs);
  const limit = AbortSignal.any([signal, late]);
  let transport: Transport | undefined;
  const close = async () => { await transport?.close(); };
  // The SDK's connect() uses the signal for its first request only, not for the notice after it: that one ends with
  // the connection.
  const end = () => { void close(); };
  limit.addEventListener('abort', end, { once: true });
  try {
    const keys = await keysOf(launch); // first: nothing may fail between the child's start and `transport`
    const client = new Client({ name: 'brain-ripple-bridge', version: '1' }, { jsonSchemaValidator: noOutputCheck });
    const tellsChanges = () => client.getServerCapabilities()?.tools?.listChanged === true;
    transport = new KeylessTransport(await transportFor(launch, tellsChanges), keys);
    limit.throwIfAborted();
    await client.connect(transport, { signal: limit });
    return { server: await UserMcpSession.open(name, client, accepted, limit), close };
  } catch (problem) {
    await close();
    throw problem instanceof UserMcpFailure ? problem : new UserMcpFailure(late.aborted ? 'timeout' : 'failed');
  } finally {
    limit.removeEventListener('abort', end);
  }
}

export interface UserMcpRun {
  servers: UserMcpSession[];
  /** The run goes on without these; the user is told. */
  failed: { server_key: string; reason: UserMcpReason }[];
  /** Call it whenever the run ends. An aborted `signal` does the same at once. */
  close: () => Promise<void>;
}

/** Opens the servers the user turned on, for one run. One that cannot be reached does not stop the others. */
export async function openUserMcps(entries: readonly UserMcpEntry[], signal: AbortSignal, timeoutMs = userMcpOpenTimeoutMs): Promise<UserMcpRun> {
  const opened = await Promise.allSettled(entries.map((entry, index) => openOne(userMcpServerName(index), entry, signal, timeoutMs)));
  const closes: Open['close'][] = [];
  const run: UserMcpRun = { servers: [], failed: [], close: async () => { await Promise.all(closes.map(close => close())); } };
  for (const [index, result] of opened.entries()) {
    if (result.status === 'fulfilled') {
      run.servers.push(result.value.server);
      closes.push(result.value.close);
    } else {
      const reason = result.reason instanceof UserMcpFailure ? result.reason.reason : 'failed';
      run.failed.push({ server_key: entries[index]?.accepted.server_key ?? '', reason });
    }
  }
  if (signal.aborted) await run.close();
  else signal.addEventListener('abort', () => { void run.close(); }, { once: true });
  return run;
}
