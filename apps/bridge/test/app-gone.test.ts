import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type List = DesktopOutput<'extensions_list'>;
interface Reply { id: string; ok: boolean; output?: List }

const token = 'fake_pairing_token_0123456789abcdef';
// Fake identity: a made-up 43-character key, not a real one.
const identity = JSON.stringify({ desktop_public_key: 'k'.repeat(43), bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me' });
let dir = '';
let service: Server;
let bridge: ChildProcessWithoutNullStreams | undefined;
/** The stand-in service refuses the token at this time after the first request; null: it never does, and there is no work. */
let refusesAfter: number | null = null;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'app-gone-')));
  await mkdir(join(dir, 'tmp'));
  refusesAfter = null;
  service = createServer((request, response) => {
    request.resume();
    if (refusesAfter !== null) {
      setTimeout(() => {
        response.writeHead(401, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'x', retryable: false } }));
      }, refusesAfter);
    } else if (request.url?.endsWith('/heartbeat')) {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ cancel_task_ids: [], approvals: [], local_key: 'lk_' + '1'.repeat(32) }));
    } // Any other request waits for work that never comes.
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
});
afterEach(async () => {
  bridge?.kill('SIGKILL');
  service.closeAllConnections();
  await new Promise(resolve => service.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

/** A whole Bridge, started as the desktop app starts it. Without `desktop`: as a terminal does, with the token on stdin. */
function start(desktop = true) {
  const at = 'http://127.0.0.1:' + String((service.address() as AddressInfo).port);
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '..', 'src', 'cli.ts'),
    '--api', at, '--web', at, '--token-stdin', ...(desktop ? ['--desktop-status'] : []), '--fake-engines', ''],
  { env: { PATH: process.env['PATH'] ?? '', HOME: dir, TMPDIR: join(dir, 'tmp') }, stdio: 'pipe' });
  bridge = child;
  child.stdin.on('error', () => undefined);
  child.stderr.resume();
  const replies: Reply[] = [];
  let text = '';
  child.stdout.on('data', chunk => {
    text += String(chunk);
    const lines = text.split('\n');
    text = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('BRIDGE_REPLY ')) replies.push(JSON.parse(line.slice('BRIDGE_REPLY '.length)) as Reply);
  });
  const ended = new Promise<number | null>(resolve => { child.once('exit', resolve); });
  child.stdin.write(token + '\n' + (desktop ? identity + '\n\n' : ''));
  let asked = 0;
  const ask = (command: string, input: unknown = {}) => {
    asked += 1;
    const id = 'r' + String(asked);
    child.stdin.write(JSON.stringify({ id, command, input }) + '\n');
    return () => replies.find(reply => reply.id === id);
  };
  /** The answer once the Bridge has heard from the service; before that every answer is a no. */
  const list = () => vi.waitFor(async () => {
    const answer = ask('extensions_list');
    const reply = await vi.waitFor(() => { const found = answer(); if (!found) throw new Error('no answer yet'); return found; }, 10_000);
    if (!reply.output) throw new Error('not yet');
    return reply.output;
  }, { timeout: 20_000, interval: 100 });
  return { child, ended, ask, list };
}
const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };

it('a Bridge whose app is gone ends, and the MCP server that it runs ends with it', async () => {
  // It never answers, so the Bridge would wait 15 seconds for it. Its child ignores a polite stop.
  await writeFile(join(dir, '.claude.json'), JSON.stringify({ mcpServers: { notes: { command: process.execPath,
    args: [fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url)), join(dir, 'seen'), 'silent'] } } }));
  const { child, ask, list } = start();
  const id = (await list()).mcp_servers[0]?.id;
  const answer = ask('mcp_prepare', { id });
  const { pid, child: own } = await vi.waitFor(async () => {
    expect(answer()).toBeUndefined(); // an answer this early is a refusal: the server was not started
    return JSON.parse(await readFile(join(dir, 'seen'), 'utf8')) as { pid: number; child: number };
  }, 10_000);
  expect([alive(pid), alive(own)]).toEqual([true, true]);
  child.stdin.end();
  await vi.waitFor(() => { expect(child.exitCode).toBe(0); }, 20_000);
  await vi.waitFor(() => { expect([alive(pid), alive(own)]).toEqual([false, false]); }, 2_000);
}, 40_000);

it('a Bridge ends too when the app no longer reads what it says', async () => {
  const { child, ended, ask, list } = start();
  await list();
  child.stdout.destroy();
  ask('extensions_list');
  expect(await ended).toBe(0);
}, 40_000);

it('a Bridge that was started in a terminal goes on when its stdin ends', async () => {
  refusesAfter = 1500;
  const { child, ended } = start(false);
  child.stdin.end();
  // It ends when the service refuses its token, not before that: that is code 1.
  expect(await ended).toBe(1);
}, 40_000);
