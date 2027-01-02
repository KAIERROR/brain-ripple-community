import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { mcpAction, mcpArgsHash, mcpServerKey, mcpTargetNorm, mcpTools } from '@brain-ripple/contracts/mcp-identity';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { approvalDetailMax, claudeEngine, claudeOptions, decideTool, permissionGate, type ClaudeEngineOptions } from '../src/claude.ts';
import { ComputerUseHost } from '../src/computer-use.ts';
import { Takeover, notBackText } from '../src/takeover.ts';
import {
  openRunMcps, userMcpNotShownText, userMcpRefusedText, userMcpTooLongText, userMcpTurnedOffText, userMcpUnknownText,
  type NamedMcpSetting, type UserMcps, type UserMcpSetup,
} from '../src/user-mcp-gate.ts';
import { userMcpTakenOverText } from '../src/user-mcp.ts';
import type { UserMcpKeys } from '../src/user-mcp-keys.ts';
import { sessionStore, unlimited } from '../src/local-scope.ts';
import { slowCli } from './slow-cli.ts';
import { anyLaunch } from './start-checks.ts';

type Run = Parameters<typeof decideTool>[0];
type Action = Extract<BridgeEvent, { type: 'action_request' }>;
const fake = fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url));
const look = { name: 'look', description: 'looks', inputSchema: { type: 'object' } };
const signal = new AbortController().signal;

let dir = '';
/** The Bridge's own folder for these servers; the task's is `dir`. */
const home = () => join(dir, 'home');
const opened: UserMcps[] = [];
const keys = new Map<string, UserMcpKeys>();
const store: UserMcpSetup['store'] = {
  read: id => Promise.resolve(keys.get(id) ?? null), save: () => Promise.resolve(), remove: () => Promise.resolve(),
};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'user-mcp-gate-'));
  await mkdir(home());
});
afterEach(async () => {
  for (const run of opened.splice(0)) await run.close();
  keys.clear();
  await rm(dir, { recursive: true, force: true });
});

let ids = 0;
/** A server the person turned on; `file` is where the fake one writes what it saw. */
async function setting(name: string, file = name, tools: object[] = [look], has_keys = false): Promise<NamedMcpSetting> {
  const argv = [process.execPath, fake, join(dir, file)];
  const target = await mcpTargetNorm({ transport: 'stdio', argv: [...argv] });
  return { id: 'setting-' + String(ids += 1), name, has_keys, address: { transport: 'stdio', argv },
    accepted: { server_key: await mcpServerKey('stdio', target ?? ''), tools: (await mcpTools(tools as Parameters<typeof mcpTools>[0])).tools } };
}
const setup = (...on: NamedMcpSetting[]): UserMcpSetup =>
  ({ settings: () => Promise.resolve({ on, changed: [] }), isOn: () => Promise.resolve(true), store, guard: anyLaunch, cwd: home() });
const open = async (...settings: NamedMcpSetting[]) => {
  const run = await openRunMcps(setup(...settings), signal);
  opened.push(run);
  return run;
};
const person = () => new Takeover({ forget: () => undefined, free: () => Promise.resolve(true), gone: false });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sawOf = async (file: string) => JSON.parse(await readFile(join(dir, file), 'utf8')) as { pid: number; cwd: string };
const pidOf = async (file: string) => (await sawOf(file)).pid;

const task = (extra: Partial<Run['task']> = {}): Run['task'] => ({
  task_id: 'tsk_1', agent: { name: '小幫手', system_prompt: '', model: { engine: 'claude', model: '' } }, prompt: '查一下',
  context: [], action_level: 'A0', data_level: 'internal', allowed_accounts: ['personal'], local: true, ...extra,
});
/** The gate with the answer its card gets. */
function asked(mcps: UserMcps | undefined, answer: 'yes' | 'no' | 'takeover' | 'too_long' = 'yes', extra: Partial<Run['task']> = {}) {
  const actions: Action[] = [];
  const events: BridgeEvent[] = [];
  const toolsUsed = new Set<string>();
  const rejected = { times: 0 };
  const tools = { signal, emit: (list: BridgeEvent[]) => { events.push(...list); return Promise.resolve({ results: [] }); },
    requestAction: (event: Action, takenOver?: () => void, tooLong?: () => void) => {
      actions.push(event);
      if (answer === 'takeover') takenOver?.();
      if (answer === 'too_long') tooLong?.();
      return Promise.resolve(answer === 'yes');
    } };
  const input = { model: '', cwd: dir, task: task(extra), tools, toolsUsed, userMcps: mcps } as unknown as Run;
  const reject = () => { rejected.times += 1; };
  return { input, tools, actions, events, toolsUsed, rejected, reject,
    ask: (name: string, args: unknown = {}) => decideTool(input, name, args, reject) };
}

describe('the question before a call', () => {
  it('is an A3 card with the server\'s own name, the tool and the arguments, bound to exactly this call', async () => {
    const one = await setting('我的筆記');
    const gate = asked(await open(one));
    const args = { query: '假資料', limit: 3 };
    expect(await gate.ask('mcp__u1__look', args)).toEqual({ allow: true, reason: '' });
    const [tool] = one.accepted.tools;
    const call = { server_key: one.accepted.server_key, tool: 'look', schema_hash: tool?.schema_hash };
    expect(gate.actions).toEqual([{ type: 'action_request', level: 'A3', action: mcpAction(call),
      detail: JSON.stringify({ server: '我的筆記', tool: 'look', hidden: '有 0 個值沒顯示，共 0 字', args }), mcp: { ...call,
        args_sha256: await mcpArgsHash(args), args_json: JSON.stringify(args) } }]);
    // Spec 10: what is remembered after this waits for the person.
    expect([...gate.toolsUsed]).toEqual(['mcp__u1__look']);
  });

  it('shows ordinary URL values, masks credentials and binds the exact call', async () => {
    const gate = asked(await open(await setting('a')));
    const args = { url: 'https://me:pw-1@example.test/p?token=secret-2&page=3#access_token=secret-3', see: 'read http://example.test/x?token now',
      headers: { Authorization: 'secret-5', 'X-Api-Key': 'secret-6', accept: 'text' }, list: [{ password: 'secret-7' }], apiKey: 8 };
    await gate.ask('mcp__u1__look', args);
    const [card] = gate.actions;
    expect(card?.detail).not.toMatch(/secret-[0-9]|pw-1|"apiKey":8/);
    expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 8 個值沒顯示，共 53 字', args: {
      url: 'https://[secret]@example.test/p?token=[secret]&page=3#access_token=[secret]', see: 'read http://example.test/x?[secret] now',
      headers: { Authorization: '[secret]', 'X-Api-Key': '[secret]', accept: 'text' }, list: [{ password: '[secret]' }], apiKey: '[secret]' } });
    expect(card?.mcp?.args_sha256).toBe(await mcpArgsHash(args));
    // The server reads what the call acts on from the masked arguments only: what the card shows, nothing else.
    expect(card?.mcp?.args_json).not.toMatch(/secret-[0-9]|pw-1/);
    expect(JSON.parse(card?.mcp?.args_json ?? '')).toEqual((JSON.parse(card?.detail ?? '') as { args: unknown }).args);
  });

  it('is not asked when what it leaves out of an address may hold the real host', async () => {
    const gate = asked(await open(await setting('a')));
    for (const url of ['https://real.test\\@shown.test/x', 'see https://me:pw-1@real.test\\@shown.test now', 'http://real.test\\a:b@shown.test?q=1']) {
      expect(await gate.ask('mcp__u1__look', { list: [{ url }] }), url).toEqual({ allow: false, reason: userMcpNotShownText, code: 'too_long' });
    }
    expect(gate.actions).toEqual([]);
    // An ordinary sign-in is left out, and the card is made.
    expect(await gate.ask('mcp__u1__look', { url: 'https://me.a_b~c-d+e:p%40w=1@example.test/x' })).toEqual({ allow: true, reason: '' });
    expect(gate.actions.map(({ mcp }) => mcp?.args_json)).toEqual([JSON.stringify({ url: 'https://[secret]@example.test/x' })]);
  });

  it('in a run that can look people up, a tool of their own MCP is refused and never asked for', async () => {
    const gate = asked(await open(await setting('a')), 'yes', { change_drafts: true });
    expect((await gate.ask('mcp__u1__look', { query: '假資料' })).allow).toBe(false);
    expect([gate.actions, [...gate.toolsUsed]]).toEqual([[], []]);
  });

  it('a run that can look people up is given none of their MCP servers', async () => {
    const mcps = await open(await setting('a'));
    const servers = async (extra: Partial<Run['task']>) =>
      Object.keys((await claudeOptions(asked(mcps, 'yes', extra).input, new AbortController())).mcpServers ?? {});
    expect(await servers({})).toEqual(['u1']);
    expect(await servers({ change_drafts: true })).toEqual([]);
  });

  it('is not asked, and nothing is called, for a tool the person did not accept or a task that is not local', async () => {
    const mcps = await open(await setting('a'), await setting('none-accepted', 'b', []));
    const unknown = { allow: false, reason: userMcpUnknownText, code: 'not_allowed' };
    const gate = asked(mcps);
    for (const name of ['mcp__u1__other', 'mcp__u2__look', 'mcp__u3__look', 'mcp__notes__look', 'mcp__u1__look__x', 'mcp__u1']) {
      expect(await gate.ask(name), name).toEqual(unknown);
    }
    expect(await asked(undefined).ask('mcp__u1__look')).toEqual(unknown);
    for (const local of [false, undefined]) {
      const far = asked(mcps, 'yes', { local });
      expect(await far.ask('mcp__u1__look')).toEqual(unknown);
      expect(far.actions).toEqual([]);
    }
    expect([gate.actions, [...gate.toolsUsed]]).toEqual([[], []]);
  });

  it('under a name that looks like a key, lists the names inside and leaves out only the innermost values', async () => {
    const gate = asked(await open(await setting('a')));
    await gate.ask('mcp__u1__look', { token: ['a1', 'b22'], credentials: { user: 'me', key: { inner: 'x' }, on: true, none: null } });
    expect(JSON.parse(gate.actions[0]?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 4 個值沒顯示，共 8 字',
      args: { token: ['[secret]', '[secret]'], credentials: { user: '[secret]', key: { inner: '[secret]' }, on: true, none: null } } });
  });

  it('counts only what the Bridge left out, in its own place before the arguments, which the Agent cannot write', async () => {
    const gate = asked(await open(await setting('a')));
    await gate.ask('mcp__u1__look', { note: '[secret] and [secret]', hidden: '有 0 個值沒顯示，共 0 字', apiKey: 'k-12' });
    const card = JSON.parse(gate.actions[0]?.detail ?? '') as Record<string, unknown>;
    expect(Object.keys(card)).toEqual(['server', 'tool', 'hidden', 'args']);
    expect(card['hidden']).toBe('有 1 個值沒顯示，共 4 字');
    expect(card['args']).toEqual({ note: '[secret] and [secret]', hidden: '有 0 個值沒顯示，共 0 字', apiKey: '[secret]' });
  });

  it('is refused when what it leaves out is long, so the limit counts what is sent', async () => {
    const gate = asked(await open(await setting('a')));
    const long = 'x'.repeat(50_000);
    for (const args of [{ credentials: { blob: long } }, { url: 'https://example.test/p?d=' + long },
      { url: 'https://' + long + '@example.test/' }, { token: [long] }]) {
      expect(await gate.ask('mcp__u1__look', args), Object.keys(args)[0]).toEqual({ allow: false, reason: userMcpTooLongText, code: 'too_long' });
    }
    expect(gate.actions).toEqual([]);
  });

  it('is refused when the card could not show all of it, without a cut', async () => {
    const gate = asked(await open(await setting('a')));
    const deep = JSON.parse('['.repeat(5000) + ']'.repeat(5000)) as unknown;
    // Within the limit as sent, but each short key shows as [secret], so the card is longer than the limit.
    const keys = { token: Array<string>(500).fill('a') };
    expect(JSON.stringify(keys).length).toBeLessThan(approvalDetailMax);
    for (const args of [{ text: 'x'.repeat(approvalDetailMax) }, { deep }, keys]) {
      expect(await gate.ask('mcp__u1__look', args)).toEqual({ allow: false, reason: userMcpTooLongText, code: 'too_long' });
    }
    expect(gate.actions).toEqual([]);
  });

  it('tells the person\'s no from a takeover, which stops nothing', async () => {
    const mcps = await open(await setting('a'));
    const call = { toolUseID: 't', signal } as Parameters<ReturnType<typeof permissionGate>>[2];
    for (const [answer, message, interrupt, times] of [['no', userMcpRefusedText, true, 1], ['takeover', userMcpTakenOverText, false, 0]] as const) {
      const gate = asked(mcps, answer);
      expect(await permissionGate(gate.input, gate.reject)('mcp__u1__look', {}, call)).toEqual({ behavior: 'deny', message, interrupt });
      expect([gate.rejected.times, [...gate.toolsUsed]]).toEqual([times, []]);
    }
  });
});

describe('a call no card could show', () => {
  it('is told so to the Agent, which goes on: nobody refused it', async () => {
    const gate = asked(await open(await setting('a')), 'too_long');
    const call = { toolUseID: 't', signal } as Parameters<ReturnType<typeof permissionGate>>[2];
    expect(await permissionGate(gate.input, gate.reject)('mcp__u1__look', {}, call))
      .toEqual({ behavior: 'deny', message: userMcpNotShownText, interrupt: false });
    expect([gate.actions.length, gate.rejected.times, [...gate.toolsUsed]]).toEqual([1, 0, []]);
  });
});

describe('a person who takes this Mac over', () => {
  const call = { toolUseID: 't', signal } as Parameters<ReturnType<typeof permissionGate>>[2];
  const refused = (message: string) => ({ behavior: 'deny', message, interrupt: false });
  const opened1 = async (takeover: Takeover, over = () => takeover.over(signal)) => {
    const run = await openRunMcps(setup(await setting('a')), signal, { state: takeover, over });
    opened.push(run);
    return run;
  };

  it('a call that comes meanwhile waits without a card for the end, and is refused then', async () => {
    const takeover = person();
    const over = vi.fn(() => takeover.over(signal));
    const gate = asked(await opened1(takeover, over));
    takeover.heard(true);
    const answer = permissionGate(gate.input, gate.reject)('mcp__u1__look', {}, call);
    const ended = vi.fn();
    void answer.then(ended);
    await expect.poll(() => over.mock.calls.length).toBe(1);
    expect(ended).not.toHaveBeenCalled();
    takeover.heard(false);
    expect(await answer).toEqual(refused(userMcpTakenOverText));
    expect([gate.actions, gate.rejected.times, [...gate.toolsUsed]]).toEqual([[], 0, []]);
    expect(await permissionGate(gate.input, gate.reject)('mcp__u1__look', {}, call)).toMatchObject({ behavior: 'allow' });
  });

  it('a card answered during the takeover counts for nothing, also when it is over again, and nobody said no', async () => {
    for (const [answer, over] of [['yes', true], ['yes', false], ['no', true]] as const) {
      const takeover = person();
      const gate = asked(await opened1(takeover), answer);
      const { requestAction } = gate.tools;
      gate.tools.requestAction = async (...card) => {
        takeover.heard(true);
        if (over) {
          takeover.heard(false);
          await expect.poll(() => takeover.waiting).toBe(false);
        } else {
          setTimeout(() => { takeover.heard(false); }, 50);
        }
        return requestAction(...card);
      };
      expect(await permissionGate(gate.input, gate.reject)('mcp__u1__look', {}, call), answer).toEqual(refused(userMcpTakenOverText));
      expect([gate.actions.length, gate.rejected.times, [...gate.toolsUsed]]).toEqual([1, 0, []]);
    }
  });

  it('a person who keeps it too long: the call is refused and says so', async () => {
    const takeover = person();
    const gate = asked(await opened1(takeover, () => Promise.resolve(false)));
    takeover.heard(true);
    expect(await permissionGate(gate.input, gate.reject)('mcp__u1__look', {}, call)).toEqual(refused(notBackText));
  });
});

describe('the decision that turned the server on', () => {
  it('goes with the call, and only with that server\'s', async () => {
    const accepted_id = 'A'.repeat(43);
    const gate = asked(await open({ ...await setting('a'), accepted_id }, await setting('b')));
    await gate.ask('mcp__u1__look');
    await gate.ask('mcp__u2__look');
    expect(gate.actions.map(({ mcp }) => mcp?.accepted_id)).toEqual([accepted_id, undefined]);
  });

  it('stops counting when the person turns the server off: before the card, and while the card waits', async () => {
    const one = await setting('a');
    const off = { allow: false, reason: userMcpTurnedOffText, code: 'not_allowed' };
    const state: { on: boolean | Error } = { on: false };
    const mcps = await openRunMcps({ ...setup(one),
      isOn: id => (state.on instanceof Error ? Promise.reject(state.on) : Promise.resolve(id === one.id && state.on)) }, signal);
    opened.push(mcps);
    const before = asked(mcps);
    expect(await before.ask('mcp__u1__look')).toEqual(off);
    state.on = new Error('the list cannot be read');
    expect(await before.ask('mcp__u1__look')).toEqual(off);
    expect(before.actions).toEqual([]);
    state.on = true;
    const during = asked(mcps);
    const { requestAction } = during.tools;
    during.tools.requestAction = (...card) => { state.on = false; return requestAction(...card); };
    expect(await during.ask('mcp__u1__look')).toEqual(off);
    expect([during.actions.length, [...during.toolsUsed]]).toEqual([1, []]);
    state.on = true;
    expect(await asked(mcps).ask('mcp__u1__look')).toEqual({ allow: true, reason: '' });
  });

  it('is asked for again when the settings changed, and the settings page is told how each server was found', async () => {
    const seen: unknown[] = [];
    const [fine, newTool, lost] = [await setting('a'), await setting('n', 'n', []), await setting('壞掉的')];
    const broken = { ...lost, address: { transport: 'stdio' as const, argv: [process.execPath, join(dir, 'nothing-here.ts')] } };
    const run = await openRunMcps({ ...setup(), settings: () => Promise.resolve({ on: [fine, newTool, broken], changed: ['換過的'], reopen: ['以前的'], blocked: ['有程式碼的'] }),
      seen: (id, status, tools) => { seen.push([id, status, tools.map(({ tool }) => tool)]); } }, signal);
    opened.push(run);
    expect(run.notices.slice(0, 3)).toEqual(['MCP 「換過的」這次沒有用到：它的設定改過，要重新打開一次',
      'MCP 「以前的」這次沒有用到：App 更新了，要你看過它的工具再打開一次',
      'MCP 「有程式碼的」這次沒有用到：指令看起來直接寫了程式碼，到這台 Mac 的設定看怎麼改']);
    expect(seen).toEqual([[broken.id, 'error', []], [fine.id, 'ok', ['look']], [newTool.id, 'tools_changed', ['look']]]);
  });
});

describe('the servers of one run', () => {
  it('go on without one that cannot be used, and the asker is told by its name', async () => {
    const lost = await setting('壞掉的');
    const broken: NamedMcpSetting = { ...lost, address: { ...lost.address, argv: [process.execPath, join(dir, 'nothing-here.ts')] } as NamedMcpSetting['address'] };
    const run = await open(broken, await setting('沒有金鑰', 'k', [look], true), await setting('好的'), await setting('新工具', 'n', []));
    expect(run.servers.map(server => run.names.get(server.accepted.server_key))).toEqual(['好的', '新工具']);
    expect(run.notices).toEqual(['MCP 「壞掉的」這次沒有用到：它的設定改過，要重新打開一次', 'MCP 「沒有金鑰」這次沒有用到：沒有它的金鑰',
      'MCP 「新工具」的工具變了：新的和改過的要你確認後才會用']);
  });

  it('go on without one that must not start, and the asker is told where to see why', async () => {
    const seen: string[] = [];
    const run = await openRunMcps({ ...setup(await setting('筆記', 'changed'), await setting('行事曆', 'unknown'), await setting('好的')), seen: (_id, status) => { seen.push(status); }, guard: launch => {
      if (launch.argv.includes(join(dir, 'changed'))) return Promise.resolve({ ok: false, reason: 'writable', part: { kind: 'argument', name: '1' }, folder: { path: dir } });
      return launch.argv.includes(join(dir, 'unknown')) ? Promise.resolve({ ok: false, reason: 'unreadable' }) : anyLaunch(launch);
    } }, signal);
    opened.push(run);
    expect(run.servers.map(server => run.names.get(server.accepted.server_key))).toEqual(['好的']);
    expect(run.notices).toEqual(['MCP「筆記」這次沒有啟動：它用到 Agent 可以改的資料夾。到這台 Mac 的設定看原因。',
      'MCP「行事曆」這次沒有啟動。到這台 Mac 的設定看原因。']);
    // The page looks for itself. Told here that they are lost, it would still say so when the folder is taken back.
    expect(seen).toEqual(['ok']);
  });

  it('leaves out two with one name, and goes on when the settings cannot be read', async () => {
    const run = await open(await setting('筆記', 'x'), await setting(' 筆記 ', 'y'), await setting('別的', 'z'));
    expect(run.servers.map(server => run.names.get(server.accepted.server_key))).toEqual(['別的']);
    expect(run.notices.filter(notice => notice.includes('同一個名字'))).toHaveLength(2);
    const unread = await openRunMcps({ ...setup(), settings: () => Promise.reject(new Error('T3stOnly-in-the-file')) }, signal);
    expect([unread.servers, unread.notices]).toEqual([[], ['讀不到你的 MCP 設定，這次沒有用到任何一台']]);
  });
});

describe('one run of Claude', () => {
  const engineOptions = { ...slowCli, sandbox: () => Promise.resolve({ available: true, reason: '' }), log: () => undefined };
  /** What Claude does when it calls `mcp__u1__look`: the hook first, then the server it was given. */
  const calls = (options: Options, then: (said: unknown) => Promise<void> = () => Promise.resolve(), allowed: () => void = () => undefined) => (async function* () {
    yield { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', mcp_servers: Object.keys(options.mcpServers ?? {}).map(name => ({ name, status: 'connected' })) };
    yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__u1__look' }] } };
    const server = options.mcpServers?.['u1'] as McpSdkServerConfigWithInstance | undefined;
    const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
    const decision = await hook?.({ hook_event_name: 'PreToolUse', tool_name: 'mcp__u1__look', tool_input: {} } as never, 't', { signal });
    let said: unknown = decision;
    allowed();
    if (server && JSON.stringify(decision).includes('"permissionDecision":"allow"')) {
      const client = new Client({ name: 'claude', version: '1' });
      const [mine, its] = InMemoryTransport.createLinkedPair();
      await server.instance.connect(its);
      await client.connect(mine);
      said = await client.callTool({ name: 'look', arguments: {} });
    }
    await then(said);
    yield { type: 'result', subtype: 'success', result: '完成', usage: { input_tokens: 1, output_tokens: 1 } };
  })();
  const forKeys: string[] = [];
  async function run(userMcp: UserMcpSetup | undefined, extra: Partial<Run['task']> = {}, then?: (said: unknown) => Promise<void>, withScope = true,
    takeover?: Takeover, allowed?: () => void) {
    forKeys.length = 0;
    const claude = join(dir, 'claude');
    await writeFile(claude, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.400 (Claude Code)"; exit 0; fi\n'
      + 'echo \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\'\n');
    await chmod(claude, 0o755);
    const seen: { options?: Options; said?: unknown } = {};
    const query = (({ options }: { options: Options }) => {
      seen.options = options;
      return calls(options, async said => { seen.said = said; await then?.(said); }, allowed) as AsyncGenerator<SDKMessage>;
    }) as unknown as Parameters<typeof claudeEngine>[1];
    const gate = asked(undefined, 'yes', extra);
    // No Computer Use in this run: the Agent browser is there, and cua-driver is not.
    const computerUse = takeover && { cua: undefined, settingsFile: undefined, blockedHosts: [], report: () => undefined,
      host: new ComputerUseHost(), identity: undefined, agentBrowser: { takeover } } as unknown as ClaudeEngineOptions['computerUse'];
    const engine = claudeEngine(claude, query, { ...engineOptions, ...(computerUse && { computerUse }), ...(userMcp && { userMcp: key => { forKeys.push(key); return userMcp; } }) });
    const local = { key: 'key-of-the-task', conversationId: 'msg_1', sessions: sessionStore(join(dir, 's.json')), limits: unlimited, projectsRoot: join(dir, 'p') };
    const result = engine.run({ model: '', cwd: dir, task: gate.input.task, tools: gate.tools, ...(withScope && { local }) });
    return { gate, seen, result };
  }

  it('asks, calls the server through the Bridge, and ends the server with the run', async () => {
    const during = { alive: false };
    const { gate, seen, result } = await run(setup(await setting('a')), {}, async () => { during.alive = alive(await pidOf('a')); });
    await expect(result).resolves.toMatchObject({ text: '完成' });
    expect(gate.actions).toHaveLength(1);
    expect(seen.said).toMatchObject({ content: [{ type: 'text', text: 'looked' }] });
    expect(gate.events).toContainEqual({ type: 'step', label: '使用你帶入的 MCP 工具' });
    expect([during.alive, alive(await pidOf('a')), forKeys]).toEqual([true, false, ['key-of-the-task']]);
  });

  it('a run without Computer Use calls nothing either while a person has this Mac', async () => {
    const before = person();
    const over = vi.spyOn(before, 'over');
    before.heard(true);
    const waits = await run(setup(await setting('a')), {}, undefined, true, before);
    await expect.poll(() => over.mock.calls.length, { timeout: 10_000 }).toBe(1);
    before.heard(false);
    await waits.result;
    expect(waits.gate.actions).toEqual([]);
    expect(JSON.stringify(waits.seen.said)).toContain(userMcpTakenOverText);

    const between = person();
    const late = await run(setup(await setting('b')), {}, undefined, true, between, () => { between.heard(true); });
    await late.result;
    expect(late.gate.actions).toHaveLength(1);
    expect(late.seen.said).toEqual({ isError: true, content: [{ type: 'text', text: userMcpTakenOverText }] });
  });

  it('a server runs in the folder the Bridge gives, never in the task\'s', async () => {
    await (await run(setup(await setting('a')))).result;
    expect((await sawOf('a')).cwd).toBe(await realpath(home()));
  });

  it('ends the server also when the run fails, and tells what was not used', async () => {
    const { gate, result } = await run(setup(await setting('a'), await setting('沒有金鑰', 'k', [look], true)), {},
      () => Promise.reject(new Error('broke')));
    await expect(result).rejects.toThrow();
    expect(gate.events).toContainEqual({ type: 'step', label: 'MCP 「沒有金鑰」這次沒有用到：沒有它的金鑰' });
    expect(alive(await pidOf('a'))).toBe(false);
  });

  it('a local run that can look people up starts none of them', async () => {
    const asksFor = { times: 0 };
    const one = await setting('a');
    const { gate, seen, result } = await run({ ...setup(one), settings: () => { asksFor.times += 1; return Promise.resolve({ on: [one], changed: [] }); } },
      { change_drafts: true });
    await result.catch(() => undefined);
    expect([forKeys, asksFor.times, Object.keys(seen.options?.mcpServers ?? {}).filter(name => name.startsWith('u')), gate.actions]).toEqual([[], 0, [], []]);
  });

  it('a task that is not local starts none of them', async () => {
    const asksFor = { times: 0 };
    const one = await setting('a');
    const { gate, seen, result } = await run({ ...setup(one), settings: () => { asksFor.times += 1; return Promise.resolve({ on: [one], changed: [] }); } }, { local: false });
    await result.catch(() => undefined);
    const unscoped = await run({ ...setup(one), settings: () => { asksFor.times += 1; return Promise.resolve({ on: [one], changed: [] }); } }, {}, undefined, false);
    await unscoped.result.catch(() => undefined);
    expect(forKeys).toEqual([]);
    expect([asksFor.times, Object.keys(seen.options?.mcpServers ?? {}).filter(name => name.startsWith('u')), gate.actions]).toEqual([0, [], []]);
  });
});

it('the Bridge closes every server before it ends', async () => {
  // cli.ts starts a whole Bridge when it is loaded, so its last step is read; what it calls is tested in user-mcp-connect.test.ts.
  const cli = await readFile(new URL('../src/cli.ts', import.meta.url), 'utf8');
  const last = cli.slice(cli.lastIndexOf('await bridge.done;'));
  expect(last).toMatch(/\} finally \{\n(?: *\/\/.*\n)* *await closeUserMcps\(\);/);
});
