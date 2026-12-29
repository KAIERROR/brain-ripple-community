import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookCallback, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { startBridge } from '@brain-ripple/bridge-mock/transport';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startFakeService } from '../../bridge-mock/test/fake-service.ts';
import { askToolId } from '../src/ask-tools.ts';
import { approvalDetailMax, claudeEngine, claudeOptions, decideTool, permissionGate, stepDone } from '../src/claude.ts';
import type { ComputerUseRun } from '../src/claude.ts';
import { codexEngine } from '../src/codex.ts';
import { ComputerUseHost, newCuaState } from '../src/computer-use.ts';
import { executeWithEngines } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import type { ComputerUseSettings } from '../src/computer-use.ts';
import { cuaProxyServer, type CuaTools } from '../src/cua-socket.ts';
import type { AgentBrowser } from '../src/agent-browser.ts';
import { StepStates } from '../src/step-states.ts';
import type { UserMcps } from '../src/user-mcp-gate.ts';
import { slowCli } from './slow-cli.ts';

type Run = Parameters<typeof decideTool>[0];
type RequestAction = Run['tools']['requestAction'];
type Answer = 'yes' | 'no' | 'takeover' | 'ended' | 'too_long';

const task = (extra: Partial<Run['task']> = {}): Run['task'] => ({
  task_id: 'tsk_1', agent: { name: '小幫手', system_prompt: '', model: { engine: 'claude', model: '' } }, prompt: '整理',
  context: [], action_level: 'A3', data_level: 'internal', allowed_accounts: ['personal'], ...extra,
});

let dir = '';
let fakeClaude = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-steps-'));
  fakeClaude = join(dir, 'claude');
  await writeFile(fakeClaude, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.400 (Claude Code)"; exit 0; fi\n'
    + 'echo \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\'\n');
  await chmod(fakeClaude, 0o755);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** The events of a run, and a card that opens as apr_1 and gets this answer. `too_long`: the service makes no card of it. */
function world(answer: Answer = 'yes') {
  const events: BridgeEvent[] = [];
  const emit = (list: BridgeEvent[]) => { events.push(...list); return Promise.resolve({ results: [] }); };
  const requestAction: RequestAction = (_event, takenOver, tooLong, card) => {
    if (answer === 'too_long') {
      tooLong?.();
      return Promise.resolve(false);
    }
    card?.waiting?.('apr_1');
    if (answer === 'takeover') takenOver?.();
    if (answer === 'no') card?.rejected?.();
    return Promise.resolve(answer === 'yes');
  };
  return { events, tools: { signal: new AbortController().signal, emit, requestAction }, steps: new StepStates(emit, () => undefined) };
}
/** The same, but a state takes its time to be sent: only a run that waits for it has it before its answer. */
function slowWorld() {
  const { events, tools } = world();
  const emit = async (list: BridgeEvent[]) => {
    if (list.some(event => event.type === 'step_state')) await new Promise(resolve => setTimeout(resolve, 30));
    return tools.emit(list);
  };
  return { events, tools: { ...tools, emit } };
}
/** The states among the events, without the number of the step: there is one step in these tests. */
const states = (events: BridgeEvent[]) => events.flatMap(event => {
  if (event.type !== 'step_state') return [];
  const { state, reason, waiting_for, approval_id } = event;
  return [{ state, ...(reason && { reason }), ...(waiting_for && { waiting_for }), ...(approval_id && { approval_id }) }];
});
const waiting = { state: 'waiting', waiting_for: 'approval', approval_id: 'apr_1' };

describe('the steps of one run', () => {
  const label = '執行指令';

  it('whoever hears of a call first makes its step, and there is one', async () => {
    const { events, steps } = world();
    await steps.open('toolu_1', { label });
    steps.change('toolu_1', { state: 'done' });
    await steps.open('toolu_1', { label: '使用工具' });
    await steps.flush();
    const [step] = events;
    const id = step?.type === 'step' ? step.step_id : undefined;
    expect(id).toMatch(/^stp_[0-9a-f]{16}$/);
    expect(events).toEqual([{ type: 'step', label, step_id: id }, { type: 'step_state', step_id: id, state: 'done' }]);
  });

  it('a state never leaves before its step, however long sending takes', async () => {
    const sent: string[] = [];
    const free: (() => void)[] = [];
    const steps = new StepStates(list => new Promise(resolve => {
      sent.push(...list.map(event => event.type));
      free.push(() => { resolve(undefined); });
    }));
    void steps.open('a', { label });
    steps.change('a', { state: 'done' });
    void steps.open('b', { label });
    const next = async () => { free.shift()?.(); await new Promise(resolve => setTimeout(resolve, 5)); };
    await next();
    expect(sent).toEqual(['step']);
    await next();
    expect(sent).toEqual(['step', 'step_state']);
    await next();
    expect(sent).toEqual(['step', 'step_state', 'step']);
    await next();
  });

  it('a state said twice and a state after the end are not sent', async () => {
    const { events, steps } = world();
    await steps.open('a', { label });
    steps.change('a', { state: 'running' });
    steps.change('a', { state: 'waiting', waiting_for: 'decision' });
    steps.change('a', { state: 'waiting', waiting_for: 'decision' });
    steps.change('a', { state: 'denied', reason: 'rejected' });
    steps.change('a', { state: 'failed', reason: 'tool_error' });
    steps.change('a', { state: 'running' });
    await steps.flush();
    expect(states(events)).toEqual([{ state: 'waiting', waiting_for: 'decision' }, { state: 'denied', reason: 'rejected' }]);
  });

  it('a state that cannot be sent stops nothing after it, and the log says only that', async () => {
    const events: BridgeEvent[] = [];
    const lines: string[] = [];
    const steps = new StepStates(list => {
      if (list.some(event => event.type === 'step_state' && event.state === 'failed')) return Promise.reject(new Error('https://host.test/secret'));
      events.push(...list);
      return Promise.resolve();
    }, line => { lines.push(line); });
    await steps.open('a', { label });
    steps.change('a', { state: 'failed', reason: 'tool_error' });
    await steps.open('b', { label }).catch(() => undefined);
    steps.change('b', { state: 'done' });
    await steps.flush().catch(() => undefined);
    expect(events.map(event => event.type)).toEqual(['step', 'step', 'step_state']);
    expect(lines).toEqual(['[bridge] a step state was not sent']);
  });

  it('a step that could not be sent is reported as before, and has no state', async () => {
    const sent: string[] = [];
    const steps = new StepStates(list => { sent.push(...list.map(event => event.type)); return Promise.reject(new Error('gone')); }, () => undefined);
    await expect(steps.open('a', { label })).rejects.toThrow('gone');
    steps.change('a', { state: 'done' });
    await steps.flush();
    expect(sent).toEqual(['step']);
  });

  it('the end of a run waits for the last state, but not for ever', async () => {
    const events: BridgeEvent[] = [];
    const slow = new StepStates(list => new Promise(resolve => { setTimeout(() => { events.push(...list); resolve(undefined); }, 20); }));
    void slow.open('a', { label });
    slow.change('a', { state: 'done' });
    await slow.flush();
    expect(events.map(event => event.type)).toEqual(['step', 'step_state']);
    const stuck = new StepStates(() => new Promise(() => undefined));
    void stuck.open('a', { label });
    await expect(Promise.race([stuck.flush(20).then(() => 'ended'), new Promise(resolve => { setTimeout(() => { resolve('waits'); }, 2000); })]))
      .resolves.toBe('ended');
  });

  it('a call without a number has its step and no state', async () => {
    const { events, steps } = world();
    await steps.open(undefined, { label });
    steps.change(undefined, { state: 'done' });
    await steps.flush();
    expect(events).toEqual([{ type: 'step', label }]);
  });
});

const settings: ComputerUseSettings = {
  status: { screen_recording: 'granted', accessibility: 'granted', enabled: true, browser: 'agent_profile', supported: true }, apps: [],
};
const fakeTools = { listTools: () => Promise.resolve({ tools: [] }), callTool: () => Promise.resolve({ content: [] }) } as unknown as CuaTools;
const computer = (extra: Partial<ComputerUseRun> = {}): ComputerUseRun => ({
  settings, blockedHosts: [], state: newCuaState(), appOf: () => Promise.resolve({ bundle_id: 'com.apple.TextEdit', name: '文字編輯' }),
  installed: () => Promise.resolve(undefined), server: () => cuaProxyServer(fakeTools), report: () => undefined,
  host: Object.assign(new ComputerUseHost(), { acknowledged: true, desktopKeyMatches: true }), reread: () => Promise.resolve(settings), ...extra,
});
/** The Agent's browser on one page; `taken`: a person has it now. */
const browser = (taken = false) => ({
  gone: false, takeover: { waiting: taken, round: 0, over: () => Promise.resolve(true) }, pids: () => Promise.resolve(new Set()),
  address: () => 'https://shop.example.com/login', allows: () => true,
}) as unknown as AgentBrowser;
const mcps = (on = true) => ({
  servers: [{ name: 'u1', find: (tool: string) => (tool === 'look' ? { server_key: 'a'.repeat(64), tool, schema_hash: 'b'.repeat(64) } : undefined) }],
  names: new Map(), acceptedIds: new Map(), isOn: () => Promise.resolve(on), notices: [], failed: [], close: () => Promise.resolve(),
}) as unknown as UserMcps;

/** What one call says of itself, from the check before it runs. */
async function checked(toolName: string, toolInput: unknown, answer: Answer = 'yes', extra: Partial<Run> = {}) {
  const { events, tools, steps } = world(answer);
  const input: Run = { model: '', cwd: dir, task: task({ local: true }), tools, steps, ...extra };
  const { allow } = await decideTool(input, toolName, toolInput, () => undefined, 'toolu_1');
  await steps.flush();
  expect(events.filter(event => event.type === 'step')).toHaveLength(1);
  return { allow, events, states: states(events) };
}
const click = ['mcp__computer_use__click', { pid: 15, x: 1, y: 1 }] as const;
const denied = (reason: string) => ({ state: 'denied', reason });
/** This Mac, as the app gives it to the Bridge: without it there is no card for a Computer Use step. */
const desktop = {
  desktop_public_key: generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x ?? '',
  bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me',
};

describe('Claude: what the check before a call says', () => {
  it('a card that gets a yes: the call waits for it, then runs', async () => {
    expect(await checked('Bash', { command: 'ls' })).toMatchObject({ allow: true, states: [waiting, { state: 'running' }] });
    expect((await checked(...click, 'yes', { computerUse: computer() })).states).toEqual([waiting, { state: 'running' }]);
    expect((await checked('mcp__u1__look', {}, 'yes', { userMcps: mcps() })).states).toEqual([waiting, { state: 'running' }]);
  });

  it('a command: a plain no is rejected, a card that ended without an answer is not', async () => {
    expect((await checked('Bash', { command: 'ls' }, 'no')).states).toEqual([waiting, denied('rejected')]);
    expect((await checked('Bash', { command: 'ls' }, 'ended')).states).toEqual([waiting, denied('not_allowed')]);
  });

  it('a Computer Use step: rejected, taken over and ended are three things', async () => {
    const cu = () => ({ computerUse: computer() });
    expect((await checked(...click, 'no', cu())).states).toEqual([waiting, denied('rejected')]);
    expect((await checked(...click, 'takeover', cu())).states).toEqual([waiting, { state: 'interrupted', reason: 'taken_over' }]);
    expect((await checked(...click, 'ended', cu())).states).toEqual([waiting, denied('not_allowed')]);
  });

  it('a tool of the user\'s own server: rejected, taken over and ended are three things', async () => {
    const own = () => ({ userMcps: mcps() });
    expect((await checked('mcp__u1__look', {}, 'no', own())).states).toEqual([waiting, denied('rejected')]);
    expect((await checked('mcp__u1__look', {}, 'takeover', own())).states).toEqual([waiting, { state: 'interrupted', reason: 'taken_over' }]);
    expect((await checked('mcp__u1__look', {}, 'ended', own())).states).toEqual([waiting, denied('not_allowed')]);
  });

  it('a step that comes while a person has the browser is interrupted, with no card', async () => {
    expect((await checked(...click, 'yes', { computerUse: computer({ agentBrowser: browser(true) }) })).states)
      .toEqual([{ state: 'interrupted', reason: 'taken_over' }]);
  });

  it('every other no is not_allowed, with no card', async () => {
    const low = { task: task({ action_level: 'A1', local: true }) };
    for (const [name, input, extra] of [
      ['Bash', { command: 'ls' }, low], ['Read', { file_path: '/etc/hosts' }, {}], ['mcp__tables__table_update', {}, low],
      ['mcp__tables__other', {}, {}], [askToolId, {}, {}], ['mcp__u1__other', {}, { userMcps: mcps() }],
      ['mcp__u1__look', {}, { userMcps: mcps(false) }], [...click, {}], ['mcp__computer_use__other', {}, { computerUse: computer() }],
      ['Unknown', {}, {}],
    ] as const) {
      expect(await checked(name, input, 'yes', extra), name).toMatchObject({ allow: false, states: [denied('not_allowed')] });
    }
  });

  it('a call too long for its card says so, on each of the three ways', async () => {
    const long = 'x'.repeat(approvalDetailMax);
    expect((await checked('Bash', { command: long })).states).toEqual([denied('too_long')]);
    expect((await checked('mcp__computer_use__get_window_state', { pid: 15, window_id: 1, query: long }, 'yes', { computerUse: computer() })).states)
      .toEqual([denied('too_long')]);
    expect((await checked('mcp__u1__look', { text: long }, 'yes', { userMcps: mcps() })).states).toEqual([denied('too_long')]);
  });

  it('a command the service makes no card of, as none could show it, is too_long: nobody waited and nobody said no', async () => {
    expect((await checked('Bash', { command: 'ls' }, 'too_long')).states).toEqual([denied('too_long')]);
  });

  it('a Computer Use step the service makes no card of is too_long as well', async () => {
    expect((await checked(...click, 'too_long', { computerUse: computer() })).states).toEqual([denied('too_long')]);
  });

  it("a call of the user's own server the service makes no card of is too_long as well", async () => {
    expect((await checked('mcp__u1__look', {}, 'too_long', { userMcps: mcps() })).states).toEqual([denied('too_long')]);
  });

  it('a call whose card would hide the real host of an address is too_long, with no card', async () => {
    expect((await checked('mcp__u1__look', { url: 'https://files.example\\@docs.example/' }, 'yes', { userMcps: mcps() })).states)
      .toEqual([denied('too_long')]);
  });

  it('a question to the asker and a handover wait for a person as soon as they run', async () => {
    expect((await checked('mcp__task__request_decision', { question: '哪一個' })).states).toEqual([{ state: 'waiting', waiting_for: 'decision' }]);
    expect(await checked('mcp__agent_browser__request_takeover', { tab_id: 'T1', reason: 'verification_code', note: '請輸入驗證碼' }, 'yes',
      { computerUse: computer({ agentBrowser: browser() }) })).toMatchObject({ allow: true, states: [{ state: 'waiting', waiting_for: 'takeover' }] });
  });

  it('a call that needs no card says nothing before it ends', async () => {
    expect(await checked('mcp__memory__search', { query: 'x' })).toMatchObject({ allow: true, states: [] });
  });

  it('a path Claude Code itself blocks is not_allowed too', async () => {
    const { events, tools, steps } = world();
    await steps.open('toolu_1', { label: '讀取檔案' });
    const gate = permissionGate({ model: '', cwd: dir, task: task(), tools, steps });
    await gate('Read', {}, { signal: new AbortController().signal, toolUseID: 'toolu_1', blockedPath: '/etc/passwd' } as unknown as Parameters<typeof gate>[2]);
    await steps.flush();
    expect(states(events)).toEqual([denied('not_allowed')]);
  });

  it('a check that goes wrong interrupts its step and passes the same error on, and says nothing about it', async () => {
    const error = new Error('SECRET https://host.test/path');
    const lines: string[] = [];
    for (const opened of [false, true]) {
      const { events, tools } = world();
      const steps = new StepStates(tools.emit, line => { lines.push(line); });
      const requestAction: RequestAction = (_event, _takenOver, _tooLong, card) => {
        if (opened) card?.waiting?.('apr_1');
        return Promise.reject(error);
      };
      await expect(decideTool({ model: '', cwd: dir, task: task(), tools: { ...tools, requestAction }, steps }, 'Bash', { command: 'ls' },
        () => undefined, 'toolu_1')).rejects.toBe(error);
      await steps.flush();
      expect(states(events)).toEqual([...(opened ? [waiting] : []), { state: 'interrupted' }]);
      expect(JSON.stringify(events)).not.toContain('SECRET');
    }
    expect(lines).toEqual([]);
  });

  /** What a call says when its card gets this no from the service: the whole way from the heartbeat to the state of the step. */
  async function answered(toolName: string, toolInput: unknown, extra: () => Partial<Run> = () => ({})) {
    const fake = await startFakeService();
    fake.stepStates.service = 'on';
    const bridge = startBridge({
      apiUrl: fake.url, token: fake.token, heartbeatMs: 50, accounts: [], backoff: () => Promise.resolve(), desktop,
      execute: async (given, tools) => {
        const steps = new StepStates(tools.emit, () => undefined);
        await decideTool({ model: '', cwd: dir, task: given, tools, steps, ...extra() }, toolName, toolInput, () => undefined, 'toolu_1');
        await steps.flush();
        return { status: 'succeeded', text: 'ok', summary: '', engine: 'mock', account: 'personal', model_used: '' };
      },
    });
    const says = async (id: string, more: { delivery_refused?: true }) => {
      fake.push({ task_id: id, prompt: 'x', action_level: 'A3', local: true });
      await fake.waitFor(() => fake.cards.has(id));
      const approval_id = fake.cards.get(id)?.at(-1)?.approval_id ?? '';
      fake.decide(id, 'reject', { approval_id, ...more });
      await fake.waitFor(() => fake.completions.has(id));
      return states(fake.events.get(id) ?? []).map(state => (state.approval_id === approval_id ? { ...state, approval_id: 'apr_1' } : state));
    };
    try {
      await fake.waitFor(() => fake.heartbeats.length >= 3); // the Bridge has heard that this service takes states
      const result = { lapsed: await says('tsk_lapsed', { delivery_refused: true }), no: await says('tsk_no', {}) };
      expect(fake.violations).toEqual([]);
      return result;
    } finally {
      await bridge.stop();
      await fake.close();
    }
  }

  it('an approval that lapsed on its way is not_allowed; only the no of the person is rejected', async () => {
    expect(await answered('Bash', { command: 'ls' })).toEqual({ lapsed: [waiting, denied('not_allowed')], no: [waiting, denied('rejected')] });
  });

  it('the card of a Computer Use step tells the two apart as well: lapsed is not_allowed, a no is rejected', async () => {
    expect(await answered(...click, () => ({ computerUse: computer() })))
      .toEqual({ lapsed: [waiting, denied('not_allowed')], no: [waiting, denied('rejected')] });
  });

  it('nothing the tool was given goes out with the step or its states', async () => {
    const { events } = await checked('Bash', { command: 'cat /Users/me/SECRET-PATH' }, 'no');
    expect(events.map(event => Object.keys(event).sort())).toEqual([
      ['label', 'step_id', 'type'], ['approval_id', 'state', 'step_id', 'type', 'waiting_for'], ['reason', 'state', 'step_id', 'type'],
    ]);
    expect(JSON.stringify(events)).not.toContain('SECRET-PATH');
  });
});

const heard = (hook: HookCallback | undefined, event: 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure', extra: object, id = 'toolu_1') =>
  hook?.({ hook_event_name: event, tool_name: 'Read', tool_input: {}, tool_use_id: id, ...extra } as unknown as Parameters<HookCallback>[0],
    id, { signal: new AbortController().signal });

it('an engine hears of its card also through the list of engines', async () => {
  const heardOf: string[] = [];
  const asks: LocalEngine = { id: 'claude', detect: () => Promise.resolve({ engine: 'claude', account: 'personal', models: ['sonnet'] }),
    run: async ({ tools }) => {
      await tools.requestAction({ type: 'action_request', level: 'A3', action: 'claude.Bash', detail: '{}' }, undefined, undefined,
        { waiting: approvalId => { heardOf.push('waiting ' + (approvalId ?? '')); }, rejected: () => { heardOf.push('rejected'); } });
      return { text: '好', model: 'sonnet' };
    } };
  await executeWithEngines([asks])(task(), world('no').tools);
  expect(heardOf).toEqual(['waiting apr_1', 'rejected']);
});

describe('Claude: how a call ended', () => {
  async function ended(event: 'PostToolUse' | 'PostToolUseFailure', extra: object) {
    const { events, steps } = world();
    await steps.open('toolu_1', { label: '讀取檔案' });
    await heard(stepDone(steps), event, extra);
    await steps.flush();
    expect(JSON.stringify(events)).not.toContain('SECRET');
    return states(events);
  }

  it('done, failed and interrupted come from the event alone, never from what the tool said', async () => {
    expect(await ended('PostToolUse', { tool_response: 'Error: SECRET failed' })).toEqual([{ state: 'done' }]);
    expect(await ended('PostToolUseFailure', { error: 'SECRET: rejected by the user' })).toEqual([{ state: 'failed', reason: 'tool_error' }]);
    expect(await ended('PostToolUseFailure', { error: 'SECRET', is_interrupt: true })).toEqual([{ state: 'interrupted' }]);
  });

  it('is heard also in a run without Computer Use', async () => {
    const { tools, steps } = world();
    const options = await claudeOptions({ model: '', cwd: dir, task: task(), tools, steps }, new AbortController());
    expect(options.hooks?.PostToolUse?.[0]?.hooks).toHaveLength(1);
    expect(options.hooks?.PostToolUseFailure?.[0]?.hooks).toHaveLength(1);
  });

  it('a whole run: one step for each call, its states after it, and all of them before the answer', async () => {
    const { events, tools } = slowWorld();
    const query = (({ options }: { options: Awaited<ReturnType<typeof claudeOptions>> }) => (async function* () {
      const said = (id: string, name: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: {} }] } }) as unknown as SDKMessage;
      yield { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' } as unknown as SDKMessage;
      // The check runs before the message for the first call, after it for the second.
      await heard(options.hooks?.PreToolUse?.[0]?.hooks[0], 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
      yield said('toolu_1', 'Bash');
      await heard(options.hooks?.PostToolUse?.[0]?.hooks[0], 'PostToolUse', { tool_name: 'Bash', tool_response: 'x' });
      yield said('toolu_2', 'Read');
      await heard(options.hooks?.PostToolUseFailure?.[0]?.hooks[0], 'PostToolUseFailure', { error: 'x' }, 'toolu_2');
      yield { type: 'result', subtype: 'success', result: '完成', usage: { input_tokens: 1, output_tokens: 1 } } as unknown as SDKMessage;
    })()) as unknown as Parameters<typeof claudeEngine>[1];
    const engine = claudeEngine(fakeClaude, query, { ...slowCli, sandbox: () => Promise.resolve({ available: true, reason: '' }), log: () => undefined });
    await engine.run({ model: '', cwd: dir, task: task(), tools });
    const ids = events.flatMap(event => (event.type === 'step' ? [event.step_id] : []));
    expect(new Set(ids).size).toBe(2);
    const [bash, read] = ids;
    expect(events).toEqual([
      { type: 'step', label: '執行指令', step_id: bash }, { type: 'step_state', step_id: bash, ...waiting }, { type: 'step_state', step_id: bash, state: 'running' },
      { type: 'step_state', step_id: bash, state: 'done' }, { type: 'step', label: '讀取檔案', step_id: read },
      { type: 'step_state', step_id: read, state: 'failed', reason: 'tool_error' }, { type: 'text', text: '完成' }, { type: 'usage', tokens: 2 },
    ]);
  });

  it('a run that fails waits for a state still on its way', async () => {
    const { events, tools } = slowWorld();
    const sent: ReturnType<typeof states>[] = [];
    const query = (({ options }: { options: Awaited<ReturnType<typeof claudeOptions>> }) => (async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] } } as unknown as SDKMessage;
      await heard(options.hooks?.PostToolUse?.[0]?.hooks[0], 'PostToolUse', { tool_response: 'x' });
      sent.push(states(events));
      throw new Error('the engine stopped');
    })()) as unknown as Parameters<typeof claudeEngine>[1];
    const engine = claudeEngine(fakeClaude, query, { ...slowCli, sandbox: () => Promise.resolve({ available: true, reason: '' }), log: () => undefined });
    const problem = await engine.run({ model: '', cwd: dir, task: task(), tools }).catch((error: unknown) => { sent.push(states(events)); return error; });
    expect(problem).toMatchObject({ message: 'the engine stopped' });
    // Not sent yet when the turn failed, sent when the run did.
    expect(sent).toEqual([[], [{ state: 'done' }]]);
    expect(events.map(event => event.type)).toEqual(['step', 'step_state']);
  });
});

describe('Codex: how an item ended', () => {
  /** The events of a run in which Codex writes these items before its answer. */
  async function ran(name: string, items: object[]) {
    const file = join(dir, name + '.jsonl');
    await writeFile(file, [...items, { type: 'item.completed', item: { type: 'agent_message', text: '好了' } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }].map(line => JSON.stringify(line)).join('\n') + '\n');
    const bin = join(dir, name);
    await writeFile(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi\n'
      + 'if [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\ncat >/dev/null\ncat ' + JSON.stringify(file) + '\n');
    await chmod(bin, 0o755);
    const { events, tools } = slowWorld();
    await codexEngine(bin, slowCli).run({ model: '', cwd: dir, task: task({ action_level: 'A2' }), tools });
    return events;
  }
  const item = (type: string, end: object, more: object = {}) => [
    { type: 'item.started', item: { id: 'item_1', type, status: 'in_progress', ...more } }, { type: 'item.completed', item: { id: 'item_1', type, ...more, ...end } }];

  it('completed, failed and declined have their states, and a web search is done without a status', async () => {
    const events = await ran('codex-done', item('command_execution', { status: 'completed' }));
    expect(events.map(event => event.type)).toEqual(['step', 'step_state', 'text', 'usage']);
    expect(states(events)).toEqual([{ state: 'done' }]);
    expect(states(await ran('codex-failed', item('file_change', { status: 'failed' })))).toEqual([{ state: 'failed', reason: 'tool_error' }]);
    expect(states(await ran('codex-declined', item('command_execution', { status: 'declined' })))).toEqual([denied('not_allowed')]);
    expect(states(await ran('codex-search', [{ type: 'item.started', item: { id: 'item_1', type: 'web_search' } },
      { type: 'item.completed', item: { id: 'item_1', type: 'web_search' } }]))).toEqual([{ state: 'done' }]);
  });

  it('a status it does not know, or none, says nothing: the step is not called done', async () => {
    const events = await ran('codex-unknown', item('command_execution', { status: 'paused' }));
    expect(events.map(event => event.type)).toEqual(['step', 'text', 'usage']);
    expect(states(await ran('codex-none', [{ type: 'item.started', item: { id: 'item_1', type: 'command_execution' } },
      { type: 'item.completed', item: { id: 'item_1', type: 'command_execution' } }]))).toEqual([]);
  });

  it('an id or a status of another type costs the state, never the step', async () => {
    const events = await ran('codex-types', [{ type: 'item.started', item: { id: 7, type: 'command_execution', status: { code: 1 } } },
      { type: 'item.completed', item: { id: 7, type: 'command_execution', status: { code: 1 } } }]);
    expect(events.map(event => event.type)).toEqual(['step', 'text', 'usage']);
    expect(events[0]).not.toHaveProperty('step_id');
  });

  it('nothing of the command, its output or a query goes out', async () => {
    const events = await ran('codex-quiet', item('command_execution', { status: 'failed', exit_code: 1 },
      { command: 'cat SECRET', aggregated_output: 'SECRET', query: 'SECRET', error: { message: 'SECRET' } }));
    expect(states(events)).toEqual([{ state: 'failed', reason: 'tool_error' }]);
    expect(JSON.stringify(events)).not.toContain('SECRET');
  });
});
