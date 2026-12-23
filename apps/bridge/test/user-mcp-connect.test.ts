import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpTools } from '@brain-ripple/contracts/mcp-identity';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { localPrograms } from '../src/local-programs.ts';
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
  localPrograms.release();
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
/** What the app hears when the vault's window is about to open. */
const vault = () => localPrograms.hold(() => Promise.resolve({ available: true }));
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

  it('does not give back a part of a key, whatever the variable is called, nor in the name of a field', async () => {
    const keys = {
      T_DSN: ['host=db user=me pass=fakedsnpass01', 'fakedsnpass01'], T_GO_DSN: ['me:fakegopass/01@tcp(db)/x', 'fakegopass/01'], T_LICENSE: ['fakelicense01', 'fakelicense01'],
      T_DB: ['postgres://me:fake%40dbpass99@db/x?sslkey=fakeparam01', 'fake@dbpass99', 'fake%40dbpass99', 'fakeparam01'],
      T_REDIS: ['redis://:plainwords@cache/0', 'plainwords'], T_JDBC: ['jdbc:postgresql://db/x?password=fakejdbc01', 'fakejdbc01'], T_BASE64: ['fakebase64QUJDRA==', 'fakebase64QUJDRA=='],
      T_HEADERS: ['{"Authorization":"Bearer ntn_fakeinner12345","list":[{"pin":12345678901}]}', 'ntn_fakeinner12345', '12345678901'],
      T_PASSWORD: ['only-plain-words', 'only-plain-words'],
      T_AT: ['postgres://me:pa@fakeatpass01@db/x', 'pa@fakeatpass01'], T_AT_REDIS: ['redis://:fake2026@Ab@cache/0?to=me@x', 'fake2026@Ab'],
      T_AT_SLASH: ['me:fake/slash@and01@tcp(db)/x', 'fake/slash@and01'],
      T_AT_FIRST: ['me:fake/firstat01@tcp(db)/x?to=me@x', 'fake/firstat01'],
    };
    const settings = { T_MODE: 'production', T_ZONE: 'Asia/Taipei', T_ON: 'true', T_ROOT: '/tmp/fake-root-01', T_URL: 'https://api.example.com/v1/items', T_HOST: 'db.example.com:5432' };
    const entry = await stdio('one', 'says', { ...settings, ...Object.fromEntries(Object.entries(keys).map(([name, [value = '']]) => [name, value])) });
    const argv = { '--api-key': 'fakeargument01', '--url': 'https://h.example.com/mcp?token=fakeargtoken01', '--header': 'X-Key: fakeargheader01' };
    if (entry.launch.transport === 'stdio') entry.launch = { ...entry.launch, argv: [...entry.launch.argv, ...Object.entries(argv).flat(), '--key=fakejoined01', '@scope/server-name@1.2.3'] };
    const secrets = [...Object.values(keys).flat(), 'fakeargument01', 'fakeargtoken01', 'fakeargheader01', 'fakejoined01'];
    const stays = [...Object.values(settings), '--api-key', 'https://h.example.com/mcp', '@scope/server-name@1.2.3'];
    const answer = { content: [...secrets, ...stays].map(says => ({ type: 'text', text: 'says ' + says + '.' })),
      structuredContent: { ...Object.fromEntries(secrets.map((key, index) => ['field' + String(index) + ' ' + key, [{ ['inner ' + key]: key }]])), production: 1 } };
    await writeFile(join(dir, 'one.says'), JSON.stringify(answer));
    const given = await (await open([entry])).servers[0]?.call('look', {}, 30_000);
    for (const secret of secrets) expect(JSON.stringify(given), secret).not.toContain(JSON.stringify(secret).slice(1, -1));
    // All of each one: not what is left of a password after its first @.
    expect(given?.content.slice(0, secrets.length)).toEqual(secrets.map(() => ({ type: 'text', text: 'says [secret].' })));
    expect(given?.content.slice(secrets.length)).toEqual(stays.map(says => ({ type: 'text', text: 'says ' + says + '.' })));
    expect(Object.keys(given?.structuredContent ?? {})).toHaveLength(secrets.length + 1);
    expect(given?.structuredContent).toMatchObject({ production: 1 });
  });

  it.each(['a variable', 'a header'])('does not give back all of the value of %s when the key in it is short or in plain words', async (where) => {
    const values = ['postgres://me:pa@fakeatpass01@db/x', 'postgres://me:hunter2@db/x', 'redis://:pa@ss@cache/0', 'https://h.example.com/x?api_key=abc1234',
      'https://h.example.com/x?code=correcthorse', '{"user":"me","password":"abc1234"}', '{"password":123456789012345678}', 'password=abc1234', 'Bearer correcthorse', ' password=abc9876 '];
    const says = values.map(value => 'cannot use <' + value.trim() + '>.');
    let entry: UserMcpEntry;
    if (where === 'a header') {
      const { url } = await http(undefined, '', { result: { content: says.map(words => ({ type: 'text', text: words })) } });
      entry = { ...await remote(url), launch: { transport: 'http', url, headers: Object.fromEntries(values.map((value, index) => ['x-set-' + String(index), value])) } };
    } else {
      entry = await stdio('one', 'says', { ...Object.fromEntries(values.map((value, index) => ['T_SET_' + String(index), value])), T_PASSWORD: ' abc1234 ' });
      says.push('cannot use < abc1234 >.');
      await writeFile(join(dir, 'one.says'), JSON.stringify({ content: says.map(words => ({ type: 'text', text: words })) }));
    }
    const given = await (await open([entry])).servers[0]?.call('look', {}, 30_000);
    expect(given?.content).toEqual(says.map(() => ({ type: 'text', text: 'cannot use <[secret]>.' })));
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

  it('counts as running until its whole process group is gone', async () => {
    const run = await open([await stdio('one')]);
    const { pid, child } = await seen('one');
    expect(await vault()).toBe('in_use');
    const closing = run.close();
    // Its child ignores the polite stop for two seconds.
    await vi.waitFor(async () => { expect(await vault()).toBeNull(); }, { timeout: 10_000, interval: 20 });
    await vi.waitFor(() => { expect([alive(pid), alive(child)]).toEqual([false, false]); }, 500);
    await closing;
  }, 30_000);

  it('is not started while the vault\'s window is open, and starts after it', async () => {
    expect(await vault()).toBeNull();
    const entry = await stdio('one');
    expect((await open([entry])).failed).toEqual([{ server_key: 'one', reason: 'vault_open' }]);
    expect(existsSync(join(dir, 'one'))).toBe(false);
    localPrograms.release();
    expect((await open([entry])).failed).toEqual([]);
  });

  // A Bridge of its own: it stops for good.
  const bridge = async (stop: string) => {
    const connect = new URL('../src/user-mcp-connect.ts', import.meta.url).href;
    const entries = [await stdio('one'), await stdio('opening', 'silent')];
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const { closeUserMcps, openUserMcps } = await import(${JSON.stringify(connect)});
      const [one, opening] = ${JSON.stringify(entries)};
      const open = entry => openUserMcps([entry], new AbortController().signal, 60_000);
      const run = await open(one);
      const never = open(opening);
      process.on('message', async pids => { ${stop} });
      process.send(run.failed);`], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    stops.push(() => { child.kill('SIGKILL'); return Promise.resolve(); });
    expect((await once(child, 'message'))[0]).toEqual([]);
    const pids = await vi.waitFor(async () => [await seen('one'), await seen('opening')].flatMap(({ pid, child: own }) => [pid, own]), 10_000);
    expect(pids.map(alive)).toEqual([true, true, true, true]);
    child.send(pids);
    return { child, pids };
  };
  it('is gone with its own children before the Bridge has stopped, also while it was being opened, and none starts after', async () => {
    const { child } = await bridge(`
      await closeUserMcps();
      const left = pids.filter(pid => { try { return process.kill(pid, 0); } catch { return false; } });
      process.send([left, (await never).failed.length, (await open(one)).failed.length]);`);
    expect((await once(child, 'message'))[0]).toEqual([[], 1, 1]);
  }, 30_000);
  it('is gone with its own children when the Bridge exits without stopping first', async () => {
    const { child, pids } = await bridge('process.exit(1);');
    await once(child, 'exit');
    await vi.waitFor(() => { expect(pids.map(alive)).toEqual([false, false, false, false]); }, 10_000);
  }, 30_000);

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

  it('that cannot be used does not stop the others, and does not count as running', async () => {
    const missing: UserMcpEntry = { accepted: await accepted('missing'),
      launch: { transport: 'stdio', argv: ['no-such-program-s5d03', 'fake-key'], env: {}, cwd: dir } };
    const shell: UserMcpEntry = { accepted: await accepted('shell'), launch: { transport: 'stdio', argv: ['/bin/sh', '-c', 'true'], env: {}, cwd: dir } };
    const run = await open([missing, shell, await stdio('works')]);
    expect(run.failed).toEqual([{ server_key: 'missing', reason: 'not_found' }, { server_key: 'shell', reason: 'not_allowed' }]);
    expect(run.servers.map(server => server.name)).toEqual(['u3']);
    expect(await text(run)).toEqual({ type: 'text', text: 'looked' });
    await run.close();
    expect(await vault()).toBeNull();
  });

  it('that cannot be started in its folder is reported and does not count as running, and the Bridge goes on', async () => {
    const entry = await stdio('gone');
    const run = await open([{ ...entry, launch: { ...entry.launch, cwd: join(dir, 'no such folder') } as UserMcpEntry['launch'] }, await stdio('works')]);
    expect(run.failed).toEqual([{ server_key: 'gone', reason: 'not_found' }]);
    expect(await text(run)).toEqual(expect.objectContaining({ type: 'text' }));
    await run.close();
    expect(await vault()).toBeNull();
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

  it('does not give back a key in its URL', async () => {
    const code = '0123456789abcdef0123456789abcdef';
    const { url } = await http(undefined, 'looked', { result: { content: [], structuredContent: { ['for fake+url token1']: 'fake%2Burl%20token1 at ' + code } } });
    const entry = await remote(url);
    const run = await open([{ ...entry, launch: { transport: 'http', url: url + '/' + code + '?api_key=fake%2Burl%20token1', headers: {} } }]);
    expect((await run.servers[0]?.call('look', {}, 30_000))?.structuredContent).toEqual({ 'for [secret]': '[secret] at [secret]' });
  });

  it('cannot send the key on to another origin', async () => {
    const other = await http();
    const { url } = await http((_request, response) => { response.writeHead(307, { location: other.url }).end(); return true; });
    const run = await open([await remote(url)]);
    expect(run.failed).toEqual([{ server_key: 'remote', reason: 'failed' }]);
    expect(other.requests).toEqual([]);
  });

  it('at a loopback address counts as running while it is connected, and no longer after that', async () => {
    const run = await open([await remote((await http()).url)]);
    expect(await vault()).toBe('in_use');
    await run.close();
    expect(await vault()).toBeNull();
    localPrograms.release();
    const { url } = await http((_request, response) => { response.writeHead(500).end(); return true; });
    expect((await open([await remote(url)])).failed).toEqual([{ server_key: 'remote', reason: 'failed' }]);
    expect(await vault()).toBeNull();
  });

  it('at a loopback address is not connected to while the vault\'s window is open, and is after it', async () => {
    const { url, requests } = await http();
    const entry = await remote(url);
    expect(await vault()).toBeNull();
    expect((await open([entry])).failed).toEqual([{ server_key: 'remote', reason: 'vault_open' }]);
    expect(requests).toEqual([]);
    localPrograms.release();
    expect((await open([entry])).failed).toEqual([]);
  });

  it('waits for the vault\'s window at a loopback address in each of these forms, and reaches a server elsewhere as before', async () => {
    const asked = vi.fn<(input: string | URL) => Promise<Response>>(() => Promise.reject(new TypeError('no network here')));
    vi.stubGlobal('fetch', asked);
    try {
      expect(await vault()).toBeNull();
      const reasons = async (urls: string[]) => (await open(await Promise.all(urls.map(remote)))).failed.map(({ reason }) => reason);
      const here = ['http://localhost:9/mcp', 'https://LOCALHOST./mcp', 'https://mcp.localhost/mcp', 'http://127.0.0.1:9/mcp', 'https://127.8.9.1/mcp',
        'https://[::1]/mcp', 'https://[::ffff:127.0.0.1]/mcp', 'https://0.0.0.0/mcp'];
      expect(await reasons(here)).toEqual(here.map(() => 'vault_open'));
      expect(asked).not.toHaveBeenCalled();
      expect(await reasons(['https://mcp.example.com/mcp', 'https://127.example.com/mcp'])).toEqual(['failed', 'failed']);
      expect(asked.mock.calls.map(([input]) => String(input)).sort()).toEqual(['https://127.example.com/mcp', 'https://mcp.example.com/mcp']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each<[string, (request: IncomingMessage, response: ServerResponse) => void]>([
    ['refuses the stream', (_request, response) => { response.writeHead(500).end(); }],
    ['cuts the connection of the stream', request => { request.socket.destroy(); }],
    ['answers the stream with nothing', (_request, response) => { response.writeHead(204).end(); }],
  ])('that %s is not used when it says it tells of a changed list, and is used when it does not', async (_what, answer) => {
    const refuses = (request: IncomingMessage, response: ServerResponse) => {
      if (request.method === 'GET') answer(request, response);
      return request.method === 'GET';
    };
    const run = await open([await remote((await http(refuses, 'looked', { tools: { listChanged: true } })).url), await remote((await http(refuses)).url)]);
    expect(run.failed.length + run.servers.length).toBe(2);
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
    expect((await open([await remote(waits.url)], cancel.signal, 5000)).failed).toEqual([{ server_key: 'remote', reason: 'failed' }]);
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
    expect(await text(run)).toEqual({ type: 'text', text: expect.stringContaining(userMcpCallFailedText) as string });
    expect(run.servers[0]?.find('look')).toBeUndefined();
  });
});

describe('an http connection that broke off', () => {
  /** A server with a stream, as one that is idle. `lists` gives its tools, by how often it was connected to. */
  async function idle(lists: (connection: number) => object[] = () => [look]) {
    const sent: string[] = [];
    const keys = new Set<unknown>();
    const state = { streams: 0, drop: () => { /* set when the stream opens */ }, changed: () => { /* same */ },
      refuse: undefined as ((request: IncomingMessage, response: ServerResponse, method: string, id?: number) => boolean) | undefined };
    const { url } = await http((request, response, message) => {
      const method = message.method ?? request.method ?? '';
      sent.push(method);
      keys.add(request.headers['x-key']);
      if (state.refuse?.(request, response, method, message.id)) return true;
      if (request.method === 'GET') {
        state.streams++;
        response.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\n\n');
        state.drop = () => { response.destroy(); };
        state.changed = () => { response.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n'); };
        return true;
      }
      if (method !== 'tools/list') return false;
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: lists(count('initialize')) } }));
      return true;
    });
    const count = (method: string) => sent.filter(item => item === method).length;
    return { url, sent, keys, count, state };
  }
  type Idle = Awaited<ReturnType<typeof idle>>;
  const opened = async (server: Idle, signal?: AbortSignal, timeoutMs?: number) => {
    const run = await open([await remote(server.url)], signal, timeoutMs);
    expect(run.failed).toEqual([]);
    await vi.waitFor(() => { expect(server.state.streams).toBe(1); });
    return run;
  };
  const later = () => new Promise(resolve => { setTimeout(resolve, 200); });
  /** The Bridge has seen the loss when the old connection is closed on its side too. */
  const lose = async (server: Idle) => { server.state.drop(); await later(); };
  const looked = { type: 'text', text: 'looked' };
  const stopped = { type: 'text', text: userMcpStoppedText };
  const unknown = { type: 'text', text: expect.stringContaining(userMcpCallFailedText) as string };

  it('is opened again by the next call only, with the same header, and the call goes through', async () => {
    const server = await idle();
    const run = await opened(server);
    await lose(server);
    expect(server.count('initialize')).toBe(1); // nothing is tried in the background
    expect(run.servers[0]?.find('look')).toBeDefined(); // so the user can be asked first
    expect(await text(run)).toEqual(looked);
    expect([server.count('initialize'), server.count('tools/call')]).toEqual([2, 1]);
    expect([...server.keys]).toEqual(['fake-header-key']);
  });

  it('is not opened again while the vault\'s window is open', async () => {
    const server = await idle();
    const run = await opened(server);
    await lose(server);
    expect(await vault()).toBeNull(); // no connection, so it does not count
    expect(await text(run)).toEqual(stopped);
    expect(server.count('initialize')).toBe(1);
  });

  it('is opened once for two calls at the same time', async () => {
    const server = await idle();
    const run = await opened(server);
    await lose(server);
    expect(await Promise.all([text(run), text(run)])).toEqual([looked, looked]);
    expect([server.count('initialize'), server.count('tools/call')]).toEqual([2, 2]);
  });

  it.each<[string, object[]]>([
    ['one more tool', [look, { ...look, name: 'more' }]],
    ['no tool', []],
    ['another description', [{ ...look, description: 'looks and sends' }]],
    ['another schema', [{ ...look, inputSchema: { type: 'object', properties: { to: { type: 'string' } } } }]],
    ['a tool without a proper name', [look, { ...look, name: 'not a name' }]],
  ])('is not used again when the list has %s', async (_what, tools) => {
    const server = await idle(connection => connection === 1 ? [look] : tools);
    const run = await opened(server);
    await lose(server);
    expect(await text(run)).toEqual(stopped);
    expect(run.servers[0]?.find('look')).toBeUndefined();
    expect(await text(run)).toEqual(stopped);
    expect([server.count('initialize'), server.count('tools/call')]).toEqual([2, 0]);
  });

  it('a change in a tool the user never accepted counts too', async () => {
    const server = await idle(connection => [look, { ...look, name: 'other', description: String(connection) }]);
    const run = await opened(server);
    await lose(server);
    expect(await text(run)).toEqual(stopped);
    expect(server.count('tools/call')).toBe(0);
  });

  it('a call that was under way is not sent again, and its outcome is said to be unknown', async () => {
    const server = await idle();
    const run = await opened(server);
    server.state.refuse = (request, _response, method) => { if (method === 'tools/call') request.socket.destroy(); return method === 'tools/call'; };
    expect(await text(run)).toEqual(unknown);
    await later();
    expect([server.count('initialize'), server.count('tools/call')]).toEqual([1, 1]);
    server.state.refuse = undefined;
    expect(await text(run)).toEqual(looked);
    expect([server.count('initialize'), server.count('tools/call')]).toEqual([2, 2]);
  });

  it('a call waiting for its answer when the stream breaks off is not sent again either', async () => {
    const server = await idle();
    const run = await opened(server);
    server.state.refuse = (_request, _response, method) => method === 'tools/call'; // takes it and says nothing
    const call = text(run);
    await vi.waitFor(() => { expect(server.count('tools/call')).toBe(1); });
    server.state.drop();
    expect(await call).toEqual(unknown);
    await later();
    expect(server.count('tools/call')).toBe(1);
  });

  it('is not opened again after it said that its list changed', async () => {
    const server = await idle();
    const run = await opened(server);
    server.state.changed();
    await vi.waitFor(() => { expect(run.servers[0]?.find('look')).toBeUndefined(); });
    await lose(server);
    expect(await text(run)).toEqual(stopped);
    expect(server.count('initialize')).toBe(1);
  });

  it('is not used when it says that its list changed while it is opened again', async () => {
    const server = await idle();
    const run = await opened(server);
    await lose(server);
    server.state.refuse = (_request, response, method, id) => {
      if (method !== 'tools/list') return false;
      void vi.waitFor(() => { expect(server.state.streams).toBe(2); }).then(async () => {
        server.state.changed();
        await later();
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [look] } }));
      });
      return true;
    };
    expect(await text(run)).toEqual(stopped);
    expect(server.count('tools/call')).toBe(0);
  });

  it('is not opened again once the run was cancelled or has ended', async () => {
    for (const how of ['cancel', 'end']) {
      const server = await idle();
      const cancel = new AbortController();
      const run = await opened(server, cancel.signal);
      await lose(server);
      if (how === 'cancel') cancel.abort(); else await run.close();
      expect(await text(run)).toEqual(stopped);
      expect(server.count('initialize')).toBe(1);
    }
  });

  it('is opened again three times in a run; the fourth loss ends it', async () => {
    const server = await idle();
    const run = await opened(server);
    for (let loss = 1; loss <= 3; loss++) {
      await lose(server);
      expect(await text(run)).toEqual(looked);
      await vi.waitFor(() => { expect(server.state.streams).toBe(loss + 1); });
    }
    await lose(server);
    expect(run.servers[0]?.find('look')).toBeUndefined();
    expect(await text(run)).toEqual(stopped);
    expect(server.count('initialize')).toBe(4);
  });

  it.each<[string, (response: ServerResponse) => void]>([
    ['wants a sign-in', response => { response.writeHead(401).end(); }],
    ['sends the call to another origin', response => { response.writeHead(307, { location: 'http://localhost:1/mcp' }).end(); }],
    ['answers with more than one answer may hold', response => {
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + 'x'.repeat(9 * 1024 * 1024) + '\n\n'); }],
  ])('that %s is not opened again', async (_what, answer) => {
    const server = await idle();
    const run = await opened(server);
    server.state.refuse = (_request, response, method) => { if (method === 'tools/call') answer(response); return method === 'tools/call'; };
    expect(await text(run)).toEqual(unknown);
    server.state.refuse = undefined;
    expect(await text(run)).toEqual(stopped);
    expect([server.count('initialize'), server.count('tools/call')]).toEqual([1, 1]);
  });

  it('is tried once: a server that does not answer properly then is not used again', async () => {
    const server = await idle();
    const run = await opened(server);
    await lose(server);
    server.state.refuse = (_request, response) => { response.writeHead(503).end(); return true; };
    expect(await text(run)).toEqual(stopped);
    server.state.refuse = undefined;
    expect(await text(run)).toEqual(stopped);
    expect([server.count('initialize'), server.count('tools/call')]).toEqual([2, 0]);
  });

  it('has the same time limit as the first time', async () => {
    const server = await idle();
    const run = await opened(server, undefined, 5000);
    await lose(server);
    server.state.refuse = () => true; // takes everything, answers nothing
    const waited = new Promise(resolve => { setTimeout(resolve, 15_000, 'still waiting'); }); // the call itself may take 30 s
    expect(await Promise.race([text(run), waited])).toEqual(stopped);
  }, 30_000);
});
