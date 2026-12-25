// Turning an own MCP server on and off: what is asked of the App and of the server, in which order, and what is said when
// it stops half-way. The App and the server are FAKE here.
import type { DesktopCommand, DesktopInput, DesktopOutput } from '@brain-ripple/contracts/desktop';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { ApiFailure } from '../api.ts';
import { type DesktopApi, DesktopFailure } from './desktop-api.ts';
import { createMockMcp, McpNotOn, type McpServerApi, mockMe, notReceivedText, noServerText, offNotSentText, sendOffs, serverMcp, turnOnMcp } from './mcp-switch.ts';
import { createMockDesktop } from './mock-desktop.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const notion = 'mcp_mock_notion';
const files = 'mcp_mock_files';

/** The App and the server, with every call written down. `fails` makes one step fail once. */
function setUp(me = mockMe) {
  const calls: string[] = [];
  const fails = new Map<string, Error>();
  const step = (name: string, detail = '') => {
    calls.push(detail ? `${name} ${detail}` : name);
    const problem = fails.get(name);
    fails.delete(name);
    if (problem) throw problem;
  };
  const app = createMockDesktop();
  const desktop: DesktopApi = {
    async call<C extends DesktopCommand>(command: C, input: DesktopInput<C>): Promise<DesktopOutput<C>> {
      if (command !== 'extensions_list') step(command);
      return app.call(command, input);
    },
  };
  const agreed = createMockMcp();
  const sent: unknown[] = [];
  const server: McpServerApi = {
    me: () => Promise.resolve().then(() => { step('me'); return me; }),
    change: content => Promise.resolve().then(() => { step('change'); sent.push(content); return agreed.change(content); }),
    confirm: (id, proof) => Promise.resolve().then(() => { step('confirm'); return agreed.confirm(id, proof); }),
    off: key => Promise.resolve().then(() => { step('off'); return agreed.off(key); }),
  };
  const state = async (id: string) => (await app.call('extensions_list', {})).mcp_servers.find(one => one.id === id);
  const offs = async () => (await app.call('extensions_list', {})).offs_waiting ?? [];
  const turnOff = (id: string) => app.call('extension_set', { kind: 'mcp_server', id, enabled: false });
  return { app, calls, desktop, fails, offs, sent, server, state, turnOff };
}

const problemOf = (work: Promise<unknown>): Promise<unknown> => work.then(() => undefined, (problem: unknown) => problem);

describe('turning a server on', () => {
  test('the App asks, the server keeps it, the App signs it, the server agrees, and only then it is on', async () => {
    const { app, calls, desktop, sent, server } = setUp();
    const found = await turnOnMcp(desktop, server, notion);
    expect(calls).toEqual(['me', 'mcp_change_ask', 'change', 'mcp_change_sign', 'confirm', 'mcp_change_done']);
    expect(found.mcp_servers.find(one => one.id === notion)).toMatchObject({ enabled: true, status: 'ok' });
    // What the App gave is what is sent, as it is.
    expect(sent).toEqual([await app.call('mcp_change_ask', { id: notion, ...mockMe })]);
  });

  test('a no in the App sends nothing', async () => {
    const { calls, desktop, fails, server, state } = setUp();
    fails.set('mcp_change_ask', new DesktopFailure('refused'));
    const problem = await problemOf(turnOnMcp(desktop, server, notion));
    expect(problem).toBeInstanceOf(DesktopFailure);
    expect(problem).not.toBeInstanceOf(McpNotOn);
    expect(calls).toEqual(['me', 'mcp_change_ask']);
    expect((await state(notion))?.enabled).toBe(false);
  });

  test.each([
    ['change', 'no answer', new TypeError('Failed to fetch'), notReceivedText],
    ['change', 'the server failed', new ApiFailure(503), notReceivedText],
    ['confirm', 'no answer', new TypeError('Failed to fetch'), notReceivedText],
    ['confirm', 'used already', new ApiFailure(409, { 409: '這項變更已經用過或過期，請重新操作。' }), '這項變更已經用過或過期，請重新操作。'],
    ['mcp_change_sign', 'Computer Use runs', new DesktopFailure('computer_use_running'), new DesktopFailure('computer_use_running').message],
    ['mcp_change_sign', 'Touch ID not passed', new DesktopFailure('not_mouse'), '沒有通過 Touch ID 或密碼確認，沒有改。'],
    ['mcp_change_done', 'the Bridge is gone', new DesktopFailure('bridge_offline'), new DesktopFailure('bridge_offline').message],
  ])('stopped at %s (%s): it stays off, says so, and the same again turns it on', async (at, _case, why, text) => {
    const { calls, desktop, fails, server, state } = setUp();
    fails.set(at, why);
    const problem = await problemOf(turnOnMcp(desktop, server, notion));
    expect(problem).toBeInstanceOf(McpNotOn);
    expect((problem as Error).message).toBe(text);
    expect(calls.at(-1)).toBe(at);
    expect((await state(notion))?.enabled).toBe(false);
    await turnOnMcp(desktop, server, notion);
    expect((await state(notion))?.enabled).toBe(true);
  });

  test('with no server to ask who this is, the App asks nothing', async () => {
    const { calls, desktop, fails, server } = setUp();
    fails.set('me', new TypeError('Failed to fetch'));
    expect(await problemOf(turnOnMcp(desktop, server, notion))).toEqual(new Error(noServerText));
    expect(calls).toEqual(['me']);
  });
});

describe('turning a server off', () => {
  test('the server is told, and then the App stops keeping it', async () => {
    const { calls, desktop, offs, server, turnOff } = setUp();
    await turnOff(files);
    expect(await offs()).toHaveLength(1);
    expect((await sendOffs(desktop, server)).offs_waiting).toBeUndefined();
    expect(calls).toEqual(['me', 'off', 'mcp_off_sent']);
  });

  test('not told: the App keeps it, and turning the server on again stops before anything is asked', async () => {
    const { calls, desktop, fails, offs, server, state, turnOff } = setUp();
    await turnOff(files);
    fails.set('off', new TypeError('Failed to fetch'));
    expect(await problemOf(turnOnMcp(desktop, server, files))).toEqual(new Error(offNotSentText));
    expect(calls).toEqual(['me', 'off']);
    expect(await offs()).toHaveLength(1);
    expect((await state(files))?.enabled).toBe(false);
  });

  test('opening the server again sends the last off first, and never after', async () => {
    const { calls, desktop, server, turnOff } = setUp();
    await turnOff(files);
    const found = await turnOnMcp(desktop, server, files);
    expect(calls).toEqual(['me', 'off', 'mcp_off_sent', 'mcp_change_ask', 'change', 'mcp_change_sign', 'confirm', 'mcp_change_done']);
    expect(found.offs_waiting).toBeUndefined();
    await sendOffs(desktop, server);
    expect(calls.filter(one => one === 'off')).toHaveLength(1);
  });

  test('an off on its way is waited for before the server is opened again', async () => {
    const { calls, desktop, server, turnOff } = setUp();
    await turnOff(files);
    let arrived: () => void = () => undefined;
    const slow: McpServerApi = { ...server, off: key => new Promise<void>(done => { arrived = done; }).then(() => server.off(key)) };
    const sending = sendOffs(desktop, slow);
    const opening = turnOnMcp(desktop, server, files);
    await vi.waitFor(() => { expect(calls).toEqual(['me']); });
    await new Promise(resolve => { setTimeout(resolve, 20); });
    expect(calls).toEqual(['me']);
    arrived();
    await Promise.all([sending, opening]);
    expect(calls.indexOf('off')).toBeLessThan(calls.indexOf('change'));
    expect(calls.filter(one => one === 'off')).toHaveLength(1);
  });

  test('signed in as someone else, the off of the person before is not sent', async () => {
    for (const other of [{ ...mockMe, user_id: 'usr_mock_other' }, { ...mockMe, tenant_id: 'tnt_other' }]) {
      const { calls, desktop, offs, server, turnOff } = setUp(other);
      await turnOff(files);
      expect(await problemOf(sendOffs(desktop, server))).toEqual(new DesktopFailure('other_account'));
      expect(calls).toEqual(['me']);
      expect(await offs()).toHaveLength(1);
    }
  });
});

test('the server is asked at the paths of the contract, with the App\'s content and proof as they are', async () => {
  const calls: [string, string, unknown][] = [];
  const key = 'a1'.repeat(16);
  const record = { id: 'mcc_1', op: 'accept', server_key: key };
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    calls.push([init?.method ?? 'GET', url, typeof init?.body === 'string' ? JSON.parse(init.body) : undefined]);
    if (url === '/api/me') return Promise.resolve(Response.json({ user_id: 'usr_a', tenant_id: 'tnt_a', tenant_role: 'member' }));
    if (url.endsWith('/off')) return Promise.resolve(Response.json({ server_key: key, enabled: false }));
    if (url.endsWith('/confirm')) return Promise.resolve(Response.json(record));
    return Promise.resolve(Response.json({ ...record, summary: 's', issued_at: '2026-12-18T00:00:00.000Z', expires_at: '2026-12-18T00:05:00.000Z' }, { status: 201 }));
  }));
  const content = { op: 'accept' as const, server: { name: 'crm', transport: 'stdio' as const, target: 'npx crm' }, tools: [{ tool: 'find', schema_hash: '0'.repeat(64) }] };
  expect(await serverMcp.me()).toEqual({ user_id: 'usr_a', tenant_id: 'tnt_a' });
  expect(await serverMcp.change(content)).toEqual({ id: 'mcc_1', issued_at: '2026-12-18T00:00:00.000Z' });
  await serverMcp.confirm('mcc_1', 'P'.repeat(86));
  await serverMcp.off(key);
  expect(calls).toEqual([
    ['GET', '/api/me', undefined],
    ['POST', '/api/mcp/changes', content],
    ['POST', '/api/mcp/changes/mcc_1/confirm', { desktop_proof: 'P'.repeat(86) }],
    ['POST', `/api/mcp/servers/${key}/off`, undefined],
  ]);
});
