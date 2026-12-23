
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { JsonSchemaValidator, jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import { maskArgv } from '@brain-ripple/contracts/mcp-identity';
import { blockedUrl } from './computer-use.ts';
import { engineEnv } from './engine.ts';
import { locateExecutable, spawnPiped, type PipedChild } from './exec.ts';
import { localPrograms } from './local-programs.ts';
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
/** After SIGTERM, before SIGKILL; and the longest wait for a killed process to be gone. */
const killGraceMs = 2000;

/** The process groups that still run. A Bridge that exits (process.exit, an error nobody caught) has no time to wait. */
const groups = new Set<number>();
const killGroups = () => {
  for (const pid of groups) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
  }
};

/** Ends the whole process group and waits until it is gone. False: it is still there. */
async function endGroup(pid: number) {
  const signal = (name: NodeJS.Signals | 0) => {
    try {
      return process.kill(-pid, name);
    } catch (problem) {
      return (problem as NodeJS.ErrnoException).code !== 'ESRCH'; // any other answer: it is still there
    }
  };
  for (const name of ['SIGTERM', 'SIGKILL'] as const) {
    if (!signal(name)) return true;
    for (let waited = 0; waited < killGraceMs; waited += 50) {
      await sleep(50);
      if (!signal(0)) return true;
    }
  }
  return false;
}

/** MCP over a child's stdin and stdout. Not the SDK's StdioClientTransport: that one leaves the child's own children. */
class ChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer({ maxBufferSize: maxMessageBytes });
  private readonly child: PipedChild;
  private readonly spawned: Promise<void>;
  private readonly gone: () => void;
  private ended: Promise<void> | undefined;

  /** `gone` gives its place in localPrograms back. */
  constructor(program: string, argv: readonly string[], env: Record<string, string>, cwd: string, gone: () => void) {
    // Its own process group, so its children end with it. argv0: a Python venv and version managers look at the name
    // they were started by, and `program` is the real path behind it.
    this.child = spawnPiped(program, argv.slice(1), { argv0: argv[0], cwd, env });
    // Listening from here, not from start(): an 'error' that nobody listens to would end the Bridge.
    this.spawned = new Promise((resolve, reject) => {
      this.child.once('spawn', resolve);
      this.child.on('error', () => { reject(new UserMcpFailure('not_found')); });
    });
    this.spawned.catch(() => { /* start() passes it on */ });
    this.gone = gone;
    if (this.child.pid === undefined) {
      gone();
      return;
    }
    if (!process.listeners('exit').includes(killGroups)) process.once('exit', killGroups);
    groups.add(this.child.pid);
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
      if (this.child.pid === undefined) return;
      if (!await endGroup(this.child.pid)) return; // it keeps its place
      groups.delete(this.child.pid);
      this.gone();
    })();
  }
}

/**
 * The SDK's http transport opens a lost stream again by itself; in between it would miss that the list changed. With no
 * tries left it only reports the loss, and here that ends the connection, as does a call whose connection broke. A server may have no such stream (405). One
 * that does not open for any other reason ends the connection only when `needsStream`.
 */
class HttpTransport extends StreamableHTTPClientTransport {
  private readonly needsStream: () => boolean;
  private readonly gone: () => void;
  /** It broke off: not closed by this side, refused, sent elsewhere or over the limit of one answer. */
  broke = false;
  private over = false;

  /** `gone`: as for a child, once this side is closed. */
  constructor(url: string, headers: Readonly<Record<string, string>>, needsStream: () => boolean, gone: () => void) {
    super(new URL(url), {
      requestInit: { headers }, fetch: streamFetch, redirectPolicy: 'same-origin',
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    });
    this.needsStream = needsStream;
    this.gone = gone;
  }

  override start() {
    const report = this.onerror;
    this.onerror = error => {
      report?.(error);
      const notOpened = error instanceof StreamNotOpened
        || (error instanceof StreamableHTTPError && error.message.includes('Failed to open SSE stream'));
      if (error.message.endsWith(tooLargeText) || (notOpened && this.needsStream())) this.end(false);
      else if (error.message.startsWith('Maximum reconnection attempts')) this.end(true);
    };
    return super.start();
  }

  override async send(...message: Parameters<StreamableHTTPClientTransport['send']>) {
    try {
      await super.send(...message);
    } catch (error) {
      if (error instanceof TypeError) this.end(true); // fetch: no connection, or cut before the whole answer was there
      throw error;
    }
  }

  override async close() {
    this.over = true;
    await super.close();
    this.gone();
  }

  private end(broke: boolean) {
    if (this.over) return; // the first reason counts, and the end is told once
    this.broke = broke;
    void this.close();
  }
}

const tooLargeText = 'the answer is too large';
/** fetch, with a limit on how much one answer may hold. */
const limitedFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (!response.body) return response;
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxMessageBytes) controller.error(new Error(tooLargeText));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(body, response);
};

class StreamNotOpened extends Error {}
/** The SDK asks for the stream with its only GET. A cut connection and an answer with no body say so here: the SDK's own
 * error for the first is also that of a failed call, and the second gives none. */
const streamFetch: typeof fetch = async (input, init) => {
  if (init?.method !== 'GET') return limitedFetch(input, init);
  const response = await limitedFetch(input, init).catch((error: unknown) => {
    throw init.signal?.aborted ? error : new StreamNotOpened(); // aborted: this side closed it
  });
  if (response.ok && !response.body) throw new StreamNotOpened();
  return response;
};

/** A loopback address (localhost, 127.x.x.x, ::1): that server is on this Mac, outside the command sandbox too. */
const onThisMac = (address: URL) => blockedUrl(address.href, []);

async function transportFor(launch: UserMcpLaunch, needsStream: () => boolean, limit: AbortSignal): Promise<HttpTransport | ChildTransport> {
  if (launch.transport === 'http') {
    const gone = onThisMac(new URL(launch.url)) ? localPrograms.start() : () => { /* it had no place */ };
    if (!gone) throw new UserMcpFailure('vault_open');
    return new HttpTransport(launch.url, launch.headers, needsStream, gone);
  }
  const env = { ...engineEnv(), ...launch.env } as Record<string, string>;
  const program = await locateExecutable(launch.argv[0] ?? '', env['PATH']);
  if (program === null) throw new UserMcpFailure('not_found');
  limit.throwIfAborted(); // closeUserMcps() waits only for what has started
  const gone = localPrograms.start();
  if (!gone) throw new UserMcpFailure('vault_open');
  try {
    return new ChildTransport(program, launch.argv, env, launch.cwd, gone);
  } catch {
    gone();
    throw new UserMcpFailure('not_allowed'); // exec.ts: a shell or env as the program
  }
}

/** A shorter value is left: it would be found in ordinary text. */
const minKeyLength = 8;
/** Headers that never hold a key. Any other one can. */
const plainHeader = /^(?:accept|content-type|user-agent)$/i;
/** A path (one with + or = is more likely base64). */
const path = /^(?:(?:~|\.{1,2})?\/|[A-Za-z]:[\\/])[^+=]*$/;
/** Words as in production, Asia/Taipei or db.example.com:5432: a setting. Taken out of a tool's schema, it would not work. */
const plainWords = /^[A-Z]?[a-z]{0,19}(?:[-_./ ][A-Z]?[a-z]{0,19})*(?::\d{1,5})?$/;
/** jdbc:postgresql://… too. */
const url = /^(?:[A-Za-z][A-Za-z0-9+.-]*:){1,3}\/\/(?=\S+$)/;

/** What maskArgv took out of `word`: the text between what it left. */
function maskedPart(word: string, masked: string) {
  const parts: string[] = [];
  let at = 0;
  const left = masked.split(/\[secret(?::[0-9a-f]{12})?\]/);
  for (const [index, kept] of left.entries()) {
    const found = index > 0 && index === left.length - 1 ? word.lastIndexOf(kept) : word.indexOf(kept, at);
    if (found < at) return [word];
    if (index > 0) parts.push(word.slice(at, found));
    at = found + kept.length;
  }
  return parts;
}

/**
 * The keys in one value the user set. With a name that says so (`secret`), all of it and each part. With any other
 * name too, unless it reads as a setting: a path, plain words, a URL (of which only the sign-in, the parameters and
 * long codes count). A server may give back one part alone, such as the token in {"Authorization":"Bearer …"}.
 */
async function keysIn(value: string, secret: boolean): Promise<string[]> {
  const text = value.trim();
  if (text.length < minKeyLength) return [];
  let json: unknown;
  try { json = /^[[{]/.test(text) ? JSON.parse(text) : undefined; } catch { /* not JSON: read as text */ }
  if (json !== undefined) return keysInJson(json, secret);
  const after = text.replace(url, '');
  if (after !== text) {
    const [where = '', ...query] = after.split(/[?&#]/);
    const codes = where.split('/').filter((part, index) => (index > 0 && part.length >= 16) || part.includes('='));
    const user = /^([^:/]*)(?::[^/]*)?@/.exec(where)?.[1] ?? '';
    const found = await Promise.all([user, ...codes, ...query].map(part => keysIn(part, secret)));
    return [...(secret ? [text] : []), ...passwordsBeforeAt(after), ...found.flat()];
  }
  if (!secret && (path.test(text) || plainWords.test(text))) return [];
  const [, name, rest = ''] = /^([\w.-]{1,64})=([^\s;,=][^\s;,]*)$/.exec(text) ?? [];
  if (name !== undefined) {
    return [...(secret ? [text] : []), ...await keysIn(rest, secret || await isSecretName(name))];
  }
  // The words of a header or of a DSN (host=… password=…).
  const words = text.split(/[\s;,]+/).filter(word => word !== text);
  const found = await Promise.all(words.map(part => keysIn(part, secret)));
  return [text, ...passwordsBeforeAt(text), ...found.flat()];
}
/** user:password@host, also with a / or an @ in the password: it ends at the first @, the last one before a /, or the last. */
function passwordsBeforeAt(text: string) {
  const rest = /^[^\s:@/]*:(\S*@)/.exec(text)?.[1] ?? '';
  return [rest.indexOf('@'), rest.split('/', 1).join().lastIndexOf('@'), rest.lastIndexOf('@')].map(end => rest.slice(0, Math.max(end, 0)));
}
async function keysInJson(value: unknown, secret: boolean): Promise<string[]> {
  if (typeof value === 'string' || typeof value === 'number') return keysIn(String(value), secret);
  if (typeof value !== 'object' || value === null) return [];
  const found = await Promise.all(Object.entries(value).map(async ([name, item]) => keysInJson(item, secret || await isSecretName(name))));
  return found.flat();
}
const isMasked = async (word: string) => (await maskArgv([word]))[0] !== word;
const isSecretName = (name: string) => isMasked(name + '=x');
/** All of a value with a key in it, also when the key alone is too short to look for: an error often quotes all of it. */
const whole = (value: string) => [value, value.trim()];

/** The keys the user gave this server, longest first, each also as it is written in a URL and in JSON text. */
async function keysOf(launch: UserMcpLaunch) {
  const keys: string[] = [];
  if (launch.transport === 'http') {
    keys.push(...await keysIn(launch.url, false));
    for (const [name, value] of Object.entries(launch.headers)) {
      if (!plainHeader.test(name)) keys.push(...whole(value), ...await keysIn(value, true));
    }
  } else {
    for (const [name, value] of Object.entries(launch.env)) {
      if (await isMasked(name + '=' + value)) keys.push(...whole(value));
      keys.push(...await keysIn(value, await isSecretName(name)));
    }
    // An argument is a key when the user is shown it as one: its place says what it is, and most are names.
    const masked = await maskArgv(launch.argv);
    for (const [index, word] of launch.argv.entries()) {
      for (const part of maskedPart(word, masked[index] ?? '')) keys.push(...await keysIn(part, true));
    }
  }
  const written = keys.flatMap(key => {
    const tried = (change: () => string) => { try { return change(); } catch { return key; } };
    const plain = tried(() => decodeURIComponent(key.replaceAll('+', ' ')));
    return [key, plain, tried(() => encodeURIComponent(key)), tried(() => encodeURIComponent(plain))].flatMap(text => [text, JSON.stringify(text).slice(1, -1)]);
  });
  return [...new Set(written)].filter(key => key.length >= minKeyLength).sort((a, b) => b.length - a.length);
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
    this.inner.onmessage = (message, extra) => this.onmessage?.(this.without(message) as JSONRPCMessage, extra);
    return this.inner.start();
  }

  send(message: JSONRPCMessage, options?: TransportSendOptions) { return this.inner.send(message, options); }
  close() { return this.inner.close(); }
  setProtocolVersion(version: string) { this.inner.setProtocolVersion?.(version); }

  /** In the names of fields too. */
  private without(value: unknown): unknown {
    if (typeof value === 'string') return this.keys.reduce((text, key) => text.replaceAll(key, '[secret]'), value);
    if (Array.isArray(value)) return value.map(item => this.without(item));
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [this.without(name), this.without(item)]));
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

/** The Bridge stops: nothing opens any more. */
const stopping = new AbortController();
/** Of every run, and of a server that is still being opened. */
const live = new Set<Open['close']>();
/** For the Bridge's own stop, before it exits: closes every connection and returns when the servers' processes are gone. */
export async function closeUserMcps() {
  stopping.abort();
  await Promise.all([...live].map(close => close()));
}

async function openOne(name: string, { accepted, launch }: UserMcpEntry, signal: AbortSignal, timeoutMs: number): Promise<Open> {
  const closed = new AbortController();
  let inner: HttpTransport | ChildTransport | undefined;
  let transport: Transport | undefined;
  const close = async () => {
    closed.abort(); // nothing opens again
    await transport?.close();
    live.delete(close);
  };
  live.add(close);
  const end = () => { void close(); };
  /** Connects, and reads with the new connection, in the time one opening has. A failure closes this server for good. */
  const connect = async <T>(read: (client: Client, limit: AbortSignal) => Promise<T>): Promise<T> => {
    const late = AbortSignal.timeout(timeoutMs);
    const limit = AbortSignal.any([signal, late, stopping.signal, closed.signal]);
    // The SDK's connect() uses the signal for its first request only, not for the notice after it: that one ends with
    // the connection.
    limit.addEventListener('abort', end, { once: true });
    try {
      limit.throwIfAborted();
      const keys = await keysOf(launch); // first: nothing may fail between the child's start and `transport`
      const client = new Client({ name: 'brain-ripple-bridge', version: '1' }, { jsonSchemaValidator: noOutputCheck });
      const tellsChanges = () => client.getServerCapabilities()?.tools?.listChanged === true;
      inner = await transportFor(launch, tellsChanges, limit);
      transport = new KeylessTransport(inner, keys);
      limit.throwIfAborted();
      await client.connect(transport, { signal: limit });
      return await read(client, limit);
    } catch (problem) {
      await close();
      throw problem instanceof UserMcpFailure ? problem : new UserMcpFailure(late.aborted ? 'timeout' : 'failed');
    } finally {
      limit.removeEventListener('abort', end);
    }
  };
  const again = launch.transport === 'http' ? { connect, broke: () => inner instanceof HttpTransport && inner.broke } : undefined;
  return { server: await connect((client, limit) => UserMcpSession.open(name, client, accepted, limit, again)), close };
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
