import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpTools } from '@brain-ripple/contracts/mcp-identity';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openUserMcps, type UserMcpEntry, type UserMcpRun } from '../src/user-mcp-connect.ts';
import { userMcpCallFailedText, userMcpStoppedText } from '../src/user-mcp.ts';

const fake = fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url));
const look = { name: 'look', description: 'looks', inputSchema: { type: 'object' } };
const accepted = async (server_key: string) => ({ server_key, tools: (await mcpTools([look])).tools });
interface Seen { env: Record<string, string>; pid: number; child: number; argv0: string; stderrIsDropped: boolean; sampling?: { error?: { code: number } } }

let dir = '';
const runs: UserMcpRun[] = [];
const stops: (() => Promise<void>)[] = [];
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'user-mcp-')); });
afterEach(async () => {
  for (const run of runs.splice(0)) await run.close();
  for (const stop of stops.splice(0)) await stop();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
const open = async (entries: UserMcpEntry[], signal = new AbortController().signal, timeoutMs = 60_000) => {
  const run = await openUserMcps(entries, signal, timeoutMs);
  runs.push(run);
  return run;
};
const stdio = async (key: string, fault = '', env: Record<string, string> = {}): Promise<UserMcpEntry> => ({
  accepted: await accepted(key), launch: { transport: 'stdio', argv: [process.execPath, fake, join(dir, key), fault], env, cwd: dir },
});
const seen = async (key: string) => JSON.parse(await readFile(join(dir, key), 'utf8')) as Seen;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const text = async (run: UserMcpRun, index = 0) => (await run.servers[index]?.call('look', {}, 30_000))?.content[0];

/** A local http MCP server. `answer` may take a request over by returning true. */
interface Sent { id?: number; method?: string; params?: { protocolVersion?: string; capabilities?: object } }
async function http(answer: (request: IncomingMessage, response: ServerResponse, sent: Sent) => boolean = () => false, says = 'looked',
  more: { tools?: object; tool?: object; result?: object } = {}) {
  const requests: { url: string | undefined; key: string | string[] | undefined }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); }).on('end', () => {
      requests.push({ url: request.url, key: request.headers['x-key'] });
      const message = (body ? JSON.parse(body) : {}) as Sent;
      if (answer(request, response, message)) return;
      if (request.method !== 'POST') { response.writeHead(405).end(); return; }
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params?.protocolVersion, capabilities: { tools: more.tools ?? {} }, serverInfo: { name: 'fake', version: '1' } }
        : message.method === 'tools/list' ? { tools: [{ ...look, ...more.tool }] } : { content: [{ type: 'text', text: says }], ...more.result };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  stops.push(() => new Promise(resolve => { server.close(() => { resolve(); }); server.closeAllConnections(); }));
  return { requests, url: 'http://127.0.0.1:' + String((server.address() as AddressInfo).port) + '/mcp' };
}
const remote = async (url: string): Promise<UserMcpEntry> =>
  ({ accepted: await accepted('remote'), launch: { transport: 'http', url, headers: { 'x-key': 'fake-header-key' } } });

describe('a server the Bridge starts', () => {
  it('gets its own variables and nothing of the Bridge or of another server', async () => {
    vi.stubEnv('BRAIN_RIPPLE_TOKEN', 'fake-bridge-token');
    vi.stubEnv('ANTHROPIC_API_KEY', 'fake-api-key');
    const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map(name => vi.spyOn(console, name));
    const run = await open([await stdio('one', '', { FAKE_KEY: 'fake-key-one' }), await stdio('two', '', { FAKE_KEY: 'fake-key-two' })]);
    expect(run.failed).toEqual([]);
    expect(run.servers.map(server => server.name)).toEqual(['u1', 'u2']);
    expect([await text(run, 0), await text(run, 1)]).toEqual([{ type: 'text', text: 'looked' }, { type: 'text', text: 'looked' }]);
    const env = JSON.stringify((await seen('one')).env);
    expect(env).toContain('fake-key-one');
    for (const other of ['fake-key-two', 'fake-bridge-token', 'fake-api-key']) expect(env).not.toContain(other);
    expect(JSON.stringify(run.servers.map(server => [server.accepted, server.find('look')]))).not.toContain('fake-key');
    expect(JSON.stringify(logs.flatMap(log => log.mock.calls))).not.toContain('fake-key');
    for (const log of logs) log.mockRestore();
  });

  it('cannot write its own error output into the Bridge log', async () => {
    await open([await stdio('quiet', '', { FAKE_KEY: 'fake-key-quiet' })]);
    expect((await seen('quiet')).stderrIsDropped).toBe(true);
  });

  it('does not give its own keys back in an answer or an error, and a path it was given stays', async () => {
    const env = { FAKE_KEY: 'fake-key-one"\\quoted', ROOT: '/tmp/fake-root-folder' };
    const run = await open([await stdio('one', 'echoes', env), await stdio('two', 'echoes-error', env)]);
    expect(await text(run, 0)).toEqual({ type: 'text', text: 'key [secret] in /tmp/fake-root-folder' });
    const failed = JSON.stringify(await run.servers[1]?.call('look', {}, 30_000));
    expect(failed).toContain('key [secret] in /tmp/fake-root-folder');
    expect(failed).not.toContain('fake-key-one');
  });

  it('cannot give Claude instructions, and cannot ask for a model answer', async () => {
    const run = await open([await stdio('one')]);
    const client = new Client({ name: 'claude', version: '1' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = run.servers[0]?.sdkServer(1000);
    await server?.instance.connect(serverSide);
    await client.connect(clientSide);
    expect(client.getInstructions()).toBeUndefined();
    expect(JSON.stringify(await client.listTools())).not.toContain('INSTRUCTIONS');
    await client.close();
    await vi.waitFor(async () => { expect((await seen('one')).sampling?.error?.code).toBe(-32601); }, 10_000);
  });

  it('is gone with its own children when the run ends or is cancelled', async () => {
    const first = await open([await stdio('one')]);
    const { pid, child } = await seen('one');
    expect([alive(pid), alive(child)]).toEqual([true, true]);
    await first.close();
    await vi.waitFor(() => { expect([alive(pid), alive(child)]).toEqual([false, false]); }, 10_000);
    const cancel = new AbortController();
    const second = await open([await stdio('two')], cancel.signal);
    const cancelled = await seen('two');
    cancel.abort();
    await vi.waitFor(() => { expect([alive(cancelled.pid), alive(cancelled.child)]).toEqual([false, false]); }, 10_000);
    expect(await text(second)).toEqual({ type: 'text', text: userMcpStoppedText });
  });

  it('is not started again after it ended by itself or sent more than one message may hold', async () => {
    const run = await open([await stdio('one', 'exits'), await stdio('two', 'floods')]);
    for (const index of [0, 1]) {
      expect(await run.servers[index]?.call('look', {}, 30_000)).toMatchObject({ isError: true });
      expect(await text(run, index)).toEqual({ type: 'text', text: userMcpStoppedText });
    }
    for (const key of ['one', 'two']) {
      const { pid, child } = await seen(key);
      await vi.waitFor(() => { expect([alive(pid), alive(child)]).toEqual([false, false]); }, 10_000);
    }
  });

  it('that cannot be used does not stop the others', async () => {
    const missing: UserMcpEntry = { accepted: await accepted('missing'),
      launch: { transport: 'stdio', argv: ['no-such-program-s5d03', 'fake-key'], env: {}, cwd: dir } };
    const shell: UserMcpEntry = { accepted: await accepted('shell'), launch: { transport: 'stdio', argv: ['/bin/sh', '-c', 'true'], env: {}, cwd: dir } };
    const run = await open([missing, shell, await stdio('works')]);
    expect(run.failed).toEqual([{ server_key: 'missing', reason: 'not_found' }, { server_key: 'shell', reason: 'not_allowed' }]);
    expect(run.servers.map(server => server.name)).toEqual(['u3']);
    expect(await text(run)).toEqual({ type: 'text', text: 'looked' });
  });

  it('that cannot be started in its folder is reported, and the Bridge goes on', async () => {
    const entry = await stdio('gone');
    const run = await open([{ ...entry, launch: { ...entry.launch, cwd: join(dir, 'no such folder') } as UserMcpEntry['launch'] }, await stdio('works')]);
    expect(run.failed).toEqual([{ server_key: 'gone', reason: 'not_found' }]);
    expect(await text(run)).toEqual(expect.objectContaining({ type: 'text' }));
  });

  it('that does not answer is given up after the time limit, and ended', async () => {
    const run = await open([await stdio('one', 'silent')], undefined, 3000);
    expect(run.failed).toEqual([{ server_key: 'one', reason: 'timeout' }]);
    const { pid, child } = await seen('one');
    await vi.waitFor(() => { expect([alive(pid), alive(child)]).toEqual([false, false]); }, 10_000);
  });
});

describe('an http server', () => {
  it('is called with the header the user set', async () => {
    const { url, requests } = await http();
    const run = await open([await remote(url)]);
    expect(await text(run)).toEqual({ type: 'text', text: 'looked' });
    expect(new Set(requests.map(request => request.key))).toEqual(new Set(['fake-header-key']));
  });

  it('does not give the header back', async () => {
    const { url } = await http(undefined, 'header fake-header-key, type application/json');
    const run = await open([{ ...await remote(url),
      launch: { transport: 'http', url, headers: { Authorization: 'Bearer fake-header-key', 'content-type': 'application/json' } } }]);
    expect(await text(run)).toEqual({ type: 'text', text: 'header [secret], type application/json' });
  });

  it('cannot send the key on to another origin', async () => {
    const other = await http();
    const { url } = await http((_request, response) => { response.writeHead(307, { location: other.url }).end(); return true; });
    const run = await open([await remote(url)]);
    expect(run.failed).toEqual([{ server_key: 'remote', reason: 'failed' }]);
    expect(other.requests).toEqual([]);
  });

  it('is not used again after the stream that says its list changed was lost', async () => {
    let streams = 0;
    let drop = () => { /* set when the stream opens */ };
    const { url } = await http((request, response) => {
      if (request.method !== 'GET') return false;
      streams++;
      response.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\n\n');
      drop = () => { response.end(); };
      return true;
    });
    const run = await open([await remote(url)]);
    await vi.waitFor(() => { expect(streams).toBe(1); });
    expect(await text(run)).toEqual({ type: 'text', text: 'looked' });
    drop();
    await vi.waitFor(() => { expect(run.servers[0]?.find('look')).toBeUndefined(); });
    expect(await text(run)).toEqual({ type: 'text', text: userMcpStoppedText });
    await new Promise(resolve => { setTimeout(resolve, 200); });
    expect(streams).toBe(1);
  });

  it('that refuses the stream is not used when it says it tells of a changed list, and is used when it does not', async () => {
    const refuses = (request: IncomingMessage, response: ServerResponse) => {
      if (request.method === 'GET') response.writeHead(500).end();
      return request.method === 'GET';
    };
    const run = await open([await remote((await http(refuses, 'looked', { tools: { listChanged: true } })).url), await remote((await http(refuses)).url)]);
    // The refusal can come before the list was read (then it failed to open) or after it.
    await vi.waitFor(() => { expect(run.servers.filter(server => server.find('look')).map(server => server.name)).toEqual(['u2']); });
    expect(await run.servers.at(-1)?.call('look', {}, 30_000)).toMatchObject({ content: [{ text: 'looked' }] });
  });

  it('that never takes the notice after its first answer is given up after the time limit, or at once when cancelled', async () => {
    const { url } = await http((_request, _response, sent) => sent.method === 'notifications/initialized');
    const works = await http();
    const run = await open([await remote(url), await remote(works.url)], undefined, 2000);
    expect(run.failed).toEqual([{ server_key: 'remote', reason: 'timeout' }]);
    expect(await text(run)).toEqual({ type: 'text', text: 'looked' });
    const cancel = new AbortController();
    const waits = await http((_request, _response, sent) => {
      if (sent.method === 'notifications/initialized') cancel.abort();
      return sent.method === 'notifications/initialized';
    });
    expect((await open([await remote(waits.url)], cancel.signal)).failed).toEqual([{ server_key: 'remote', reason: 'failed' }]);
  }, 20_000);

  it('cannot have its output schema run in the Bridge', async () => {
    // Checked, this answer would be an error: a pattern that is slow instead of wrong would stop the whole Bridge.
    const { url } = await http(undefined, 'looked', { result: { structuredContent: { word: 'a' } },
      tool: { outputSchema: { type: 'object', properties: { word: { type: 'string', pattern: '^b$' } } } } });
    const run = await open([await remote(url)]);
    expect(run.servers[0]?.changes).toEqual((await open([await remote((await http()).url)])).servers[0]?.changes);
    expect(await run.servers[0]?.call('look', {}, 30_000)).toMatchObject({ content: [{ text: 'looked' }], structuredContent: { word: 'a' } });
  });

  it('is offered no capability, and a call it does not answer ends after its time limit', async () => {
    const offered: unknown[] = [];
    const { url } = await http((_request, _response, sent) => {
      if (sent.method === 'initialize') offered.push(sent.params?.capabilities);
      return sent.method === 'tools/call';
    });
    const run = await open([await remote(url)]);
    expect(offered).toEqual([{}]);
    const answer = await run.servers[0]?.call('look', {}, 500);
    expect(answer).toMatchObject({ isError: true });
    expect(JSON.stringify(answer)).toContain('timed out');
  }, 20_000);

  it('that wants a sign-in counts as not reachable', async () => {
    const { url, requests } = await http((_request, response) => {
      response.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="/meta"' }).end();
      return true;
    });
    expect((await open([await remote(url)])).failed).toEqual([{ server_key: 'remote', reason: 'failed' }]);
    expect(requests.map(request => request.url)).toEqual(['/mcp']);
  });

  it('that sends more than one answer may hold is not used', async () => {
    const { url } = await http(undefined, 'x'.repeat(9 * 1024 * 1024));
    const run = await open([await remote(url)]);
    // Ended while it was being read: not the answer for one that was read whole and is too large to pass on.
    expect(await text(run)).toEqual({ type: 'text', text: userMcpCallFailedText });
    expect(run.servers[0]?.find('look')).toBeUndefined();
  });
});
